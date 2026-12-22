/**
 * Host-side process policy over the owner-neutral sidecar protocol.
 *
 * The sidecar knows jobs, not agents. This policy owns everything the
 * protocol deliberately leaves to the host: job → launcher/owner mapping,
 * session vs agent lifetimes, per-agent read cursors, per-agent watch
 * scoping and event routing, file-watch path authorization, cwd/env
 * resolution against the calling session, and serialized per-job input.
 * Every live participant may inspect, watch, send input to, and stop any
 * job in the session — there are no grants, leases, or per-job privacy
 * modes.
 *
 * Notification modes follow the established semantics: `silent` delivers
 * nothing; `lifecycle` delivers exits, readiness, and watch errors;
 * `custom` adds watch matches; `adaptive` adds possible-input prompts.
 *
 * Host-facing job/watch IDs are unique across sidecar incarnations: the
 * first incarnation keeps the sidecar's raw IDs, later incarnations are
 * suffixed (`job-9@2`). After a sidecar crash the policy clears every
 * mirror (jobs, watches, cursors, input chains, queued events), notifies
 * each affected owner that its jobs were lost, and refuses stale host IDs
 * instead of letting them alias new jobs.
 *
 * Events can beat registration: the sidecar may emit `exited`/
 * `watch_triggered` for a launch or watch_add before its reply line is
 * processed. While a launch/watch_add request is in flight, events for
 * not-yet-registered jobs/watches are buffered (bounded per bucket) and
 * replayed through the normal handler once the reply records the job/
 * watch, so they reach the correct subscribers in either wire order.
 * Unknown-watch events never fall back to the job owner; buffers are
 * discarded on registration failure, crash, and dispose, and when no
 * registration remains that could claim them.
 */
import { existsSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { resolveProjectRoot } from "./reconcile.js";
import type { SidecarClient, SidecarEvent } from "./sidecar-client.js";
import type { ExternalWakeupItem } from "./wakeups.js";

export type ProcessLifetime = "session" | "agent";
export type ProcessMode = "pipe" | "pty";
export type NotifyMode = "silent" | "lifecycle" | "custom" | "adaptive";

export type ManagedJob = {
  readonly job_id: string;
  readonly owner: string;
  readonly launcher: string;
  readonly lifetime: ProcessLifetime;
  readonly mode: ProcessMode;
  readonly notifyMode: NotifyMode;
  state: "running" | "stopping" | "exited" | "unknown";
  revision: number;
  readonly label?: string;
  pid?: number;
};

export type PendingProcessEvent = {
  readonly id: string;
  readonly agent: string;
  readonly text: string;
  readonly details: Record<string, unknown>;
};

export type ProcessPolicyDeps = {
  readonly client: SidecarClient;
  readonly foregroundHandle: string;
  /** Live authorization rechecked on every launch. */
  readonly isAuthorized: () => boolean;
  /** Whether a handle currently names a live participant. */
  readonly isLiveParticipant: (handle: string) => boolean;
  /** Route a pending event to an agent's wakeup coordinator. */
  readonly onProcessEvent: (item: PendingProcessEvent & ExternalWakeupItem) => void;
  /** Fired when the running/stopping job set changes (launch, stop, exit, crash, dispose). */
  readonly onStateChange?: () => void;
  /** Environment merged under per-launch env overrides. Defaults to process.env. */
  readonly inheritedEnv?: Readonly<Record<string, string | undefined>>;
};

export type LaunchParams = {
  readonly command: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly mode?: ProcessMode;
  readonly cols?: number;
  readonly rows?: number;
  readonly lifetime?: ProcessLifetime;
  readonly timeout_ms?: number;
  readonly notify_mode?: NotifyMode;
  readonly label?: string;
  readonly watches?: readonly Record<string, unknown>[];
};

export type ReadProcessParams = {
  readonly mode: "cursor" | "head" | "tail" | "screen" | "search";
  readonly stream?: "stdout" | "stderr" | "merged";
  readonly max_bytes?: number;
  readonly max_lines?: number;
  readonly pattern?: string;
  readonly is_regex?: boolean;
  readonly context_lines?: number;
  readonly max_matches?: number;
  readonly offset?: number;
};

export type SendInputParams = {
  readonly kind: "text" | "line" | "key" | "eof";
  readonly data?: string;
  readonly keys?: readonly string[];
  readonly expected_revision?: number;
};

type WatchRecord = {
  readonly watch_id: string;
  readonly hostWatchId: string;
  readonly job_id: string;
  readonly owner: string;
};

const DEFAULT_MAX_READ_BYTES = 32_768;
/** Max events buffered per not-yet-registered job/watch bucket (A4). */
const EARLY_EVENT_BUFFER_CAP = 128;

type PendingLaunch = { readonly caller: string };

type PendingWatchAdd = { readonly caller: string; readonly rawJobId: string };

type EarlyWatchBucket = { readonly rawJobId: string; readonly events: SidecarEvent[] };

function canonicalize(path: string): string {
  // Resolve symlinks on the existing prefix; append the nonexistent rest.
  let current = resolve(path);
  const rest: string[] = [];
  while (!existsSync(current)) {
    const parent = resolve(current, "..");
    if (parent === current) break;
    rest.unshift(current.slice(parent.length + 1));
    current = parent;
  }
  let base = current;
  try {
    base = realpathSync(current);
  } catch {
    base = current;
  }
  return rest.length > 0 ? join(base, ...rest) : base;
}

/**
 * Authorize a file-watch path: resolve relative paths against the calling
 * session's cwd, canonicalize through realpaths (symlinks followed), and
 * require containment inside the canonical project root. Returns the
 * canonical absolute path to hand to the sidecar; throws otherwise.
 */
export function authorizeFileWatchPath(rawPath: string, callerCwd: string): string {
  if (!rawPath || rawPath.includes("\0")) {
    throw new Error("file watch path is empty or invalid");
  }
  const projectRoot = canonicalize(resolveProjectRoot(callerCwd));
  const target = canonicalize(isAbsolute(rawPath) ? rawPath : resolve(callerCwd, rawPath));
  const rel = relative(projectRoot, target);
  const inside = rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
  if (!inside) {
    throw new Error(
      `file watch path '${rawPath}' is outside the project root; watching it is not authorized`,
    );
  }
  return target;
}

export class ProcessPolicy {
  private readonly deps: ProcessPolicyDeps;
  private readonly jobs = new Map<string, ManagedJob>();
  private readonly hostToRaw = new Map<string, string>();
  private readonly rawToHost = new Map<string, string>();
  private readonly cursors = new Map<string, number>();
  private readonly watches = new Map<string, WatchRecord>();
  private readonly pendingEvents = new Map<string, PendingProcessEvent[]>();
  private readonly inputChains = new Map<string, Promise<unknown>>();
  private readonly pendingLaunches = new Set<PendingLaunch>();
  private readonly earlyJobEvents = new Map<string, SidecarEvent[]>();
  private readonly pendingWatchAdds = new Set<PendingWatchAdd>();
  private readonly earlyWatchEvents = new Map<string, EarlyWatchBucket>();
  private eventSeq = 0;
  private incarnation = 1;

  constructor(deps: ProcessPolicyDeps) {
    this.deps = deps;
    this.deps.client.setEventHandler((event) => this.handleSidecarEvent(event));
    this.deps.client.setCrashHandler((error) => this.handleCrash(error));
  }

  private emitStateChange(): void {
    this.deps.onStateChange?.();
  }

  /** Jobs currently running or stopping (the footer-visible set). */
  runningProcessCount(): number {
    let count = 0;
    for (const job of this.jobs.values()) {
      if (job.state === "running" || job.state === "stopping") count += 1;
    }
    return count;
  }

  private hostJobId(rawJobId: string): string {
    return this.incarnation === 1 ? rawJobId : `${rawJobId}@${this.incarnation}`;
  }

  private hostWatchId(rawWatchId: string): string {
    return this.incarnation === 1 ? rawWatchId : `${rawWatchId}@${this.incarnation}`;
  }

  private toRawJobId(hostJobId: string): string {
    const raw = this.hostToRaw.get(hostJobId);
    if (!raw) {
      throw new Error(`unknown job '${hostJobId}' (supervisor restarted; the job was lost)`);
    }
    return raw;
  }

  private cursorKey(agent: string, hostJobId: string, stream: string): string {
    return `${agent}\n${hostJobId}\n${stream}`;
  }

  private hasPendingWatchAdd(rawJobId: string): boolean {
    for (const pending of this.pendingWatchAdds) {
      if (pending.rawJobId === rawJobId) return true;
    }
    return false;
  }

  private bufferEarlyJobEvent(rawJobId: string, event: SidecarEvent): void {
    const bucket = this.earlyJobEvents.get(rawJobId) ?? [];
    // `exited` is once-per-job and terminal; always admit it past the cap.
    if (bucket.length < EARLY_EVENT_BUFFER_CAP || event.event === "exited") {
      bucket.push(event);
    }
    this.earlyJobEvents.set(rawJobId, bucket);
  }

  private bufferEarlyWatchEvent(rawWatchId: string, rawJobId: string, event: SidecarEvent): void {
    const bucket = this.earlyWatchEvents.get(rawWatchId) ?? { rawJobId, events: [] };
    if (bucket.events.length < EARLY_EVENT_BUFFER_CAP) bucket.events.push(event);
    this.earlyWatchEvents.set(rawWatchId, bucket);
  }

  private discardEarlyWatchEventsForJob(rawJobId: string): void {
    if (this.hasPendingWatchAdd(rawJobId)) return;
    for (const [rawWatchId, bucket] of this.earlyWatchEvents) {
      if (bucket.rawJobId === rawJobId) this.earlyWatchEvents.delete(rawWatchId);
    }
  }

  /**
   * True when a registration reply lands after its caller departed
   * (despawn raced the in-flight request): the caller is not the
   * foreground coordinator and no longer names a live participant.
   */
  private callerDeparted(caller: string): boolean {
    if (caller === this.deps.foregroundHandle) return false;
    try {
      return !this.deps.isLiveParticipant(caller);
    } catch {
      return false;
    }
  }

  private replayEvents(events: readonly SidecarEvent[]): void {
    for (const event of events) {
      try {
        this.handleSidecarEvent(event);
      } catch {
        // One bad replayed event must not fail the registration that
        // already succeeded (mirrors the transport-layer isolation).
      }
    }
  }

  private authorizeWatches(
    watches: readonly Record<string, unknown>[],
    callerCwd: string,
  ): Record<string, unknown>[] {
    return watches.map((watch) => {
      const condition = watch.condition as Record<string, unknown> | undefined;
      if (condition?.kind === "file") {
        const rawPath = typeof condition.path === "string" ? condition.path : "";
        return {
          ...watch,
          condition: { ...condition, path: authorizeFileWatchPath(rawPath, callerCwd) },
        };
      }
      return watch;
    });
  }

  async launch(
    caller: string,
    params: LaunchParams,
    callerCwd: string = process.cwd(),
  ): Promise<{
    job_id: string;
    mode: ProcessMode;
    lifetime: ProcessLifetime;
    owner: string;
    state: string;
    revision: number;
  }> {
    if (!this.deps.isAuthorized()) {
      throw new Error(
        "Process supervision is not authorized in this session; it requires an explicit --relay start in a trusted project",
      );
    }
    const lifetime = params.lifetime ?? "session";
    const mode = params.mode ?? "pipe";
    const authorizedWatches = params.watches ? this.authorizeWatches(params.watches, callerCwd) : undefined;
    // Merge launch env over the inherited environment (the protocol treats
    // a present env object as the COMPLETE child environment).
    let mergedEnv: Record<string, string> | undefined;
    if (params.env !== undefined) {
      mergedEnv = {};
      const inherited = this.deps.inheritedEnv ?? process.env;
      for (const [key, value] of Object.entries(inherited)) {
        if (typeof value === "string") mergedEnv[key] = value;
      }
      Object.assign(mergedEnv, params.env);
    }
    // Register the in-flight launch before sending: sidecar events for
    // the new job (e.g. a fast exit) can arrive before the reply, and
    // are buffered by raw job id until the reply records the job (A4).
    const pendingLaunch: PendingLaunch = { caller };
    this.pendingLaunches.add(pendingLaunch);
    let result: Record<string, unknown>;
    try {
      result = await this.deps.client.request<Record<string, unknown>>("launch", {
        command: params.command,
        ...(params.args !== undefined ? { args: [...params.args] } : {}),
        cwd: resolve(callerCwd, params.cwd ?? "."),
        ...(mergedEnv !== undefined ? { env: mergedEnv } : {}),
        mode,
        ...(params.cols !== undefined ? { cols: params.cols } : {}),
        ...(params.rows !== undefined ? { rows: params.rows } : {}),
        ...(params.timeout_ms !== undefined ? { timeout_ms: params.timeout_ms } : {}),
        ...(params.notify_mode !== undefined ? { notify_mode: params.notify_mode } : {}),
        ...(params.label !== undefined ? { label: params.label } : {}),
        ...(authorizedWatches !== undefined ? { watches: authorizedWatches } : {}),
      });
    } catch (error) {
      this.pendingLaunches.delete(pendingLaunch);
      if (this.pendingLaunches.size === 0) this.earlyJobEvents.clear();
      throw error;
    }
    const rawJobId = String(result.job_id);
    const hostJobId = this.hostJobId(rawJobId);
    const notifyMode: NotifyMode =
      params.notify_mode ??
      (typeof result.notify_mode === "string"
        ? (result.notify_mode as NotifyMode)
        : mode === "pty"
          ? "adaptive"
          : "custom");
    const job: ManagedJob = {
      job_id: hostJobId,
      owner: caller,
      launcher: caller,
      lifetime,
      mode,
      notifyMode,
      state: "running",
      revision: typeof result.revision === "number" ? result.revision : 0,
      ...(params.label !== undefined ? { label: params.label } : {}),
      ...(typeof result.pid === "number" ? { pid: result.pid } : {}),
    };
    this.jobs.set(hostJobId, job);
    this.hostToRaw.set(hostJobId, rawJobId);
    this.rawToHost.set(rawJobId, hostJobId);
    if (Array.isArray(result.watches)) {
      for (const watch of result.watches as Record<string, unknown>[]) {
        const rawWatchId = typeof watch.watch_id === "string" ? watch.watch_id : undefined;
        if (rawWatchId) {
          this.watches.set(rawWatchId, {
            watch_id: rawWatchId,
            hostWatchId: this.hostWatchId(rawWatchId),
            job_id: hostJobId,
            owner: caller,
          });
        }
      }
    }
    this.pendingLaunches.delete(pendingLaunch);
    const bufferedEvents = this.earlyJobEvents.get(rawJobId);
    if (bufferedEvents !== undefined) {
      this.earlyJobEvents.delete(rawJobId);
      this.replayEvents(bufferedEvents);
    }
    if (this.pendingLaunches.size === 0) this.earlyJobEvents.clear();
    // Despawn may have raced this launch: apply the departure semantics
    // to the just-registered job instead of leaving it owned by a gone
    // participant (agent jobs stop, session jobs transfer, watches drop).
    let departedCleanup = false;
    if (this.callerDeparted(caller)) {
      departedCleanup = true;
      try {
        await this.handleWorkerGone(caller);
      } catch {
        // Registration succeeded; departure cleanup is best effort here.
      }
    }
    this.emitStateChange();
    const finalJob = this.jobs.get(hostJobId);
    return {
      job_id: hostJobId,
      mode: job.mode,
      lifetime,
      owner: finalJob?.owner ?? caller,
      state:
        finalJob !== undefined &&
        ((bufferedEvents !== undefined && bufferedEvents.length > 0) || departedCleanup)
          ? finalJob.state
          : String(result.state ?? "running"),
      revision: job.revision,
    };
  }

  async readProcess(
    caller: string,
    hostJobId: string,
    params: ReadProcessParams,
  ): Promise<Record<string, unknown>> {
    const rawJobId = this.toRawJobId(hostJobId);
    const tracked = this.jobs.get(hostJobId);
    if (params.mode === "screen") {
      const snapshot = await this.deps.client.request<Record<string, unknown>>("snapshot", {
        job_id: rawJobId,
      });
      if (typeof snapshot.revision === "number") this.touchRevision(hostJobId, snapshot.revision);
      return { job_id: hostJobId, mode: "screen", ...stripBytesB64(snapshot) };
    }
    if (params.mode === "search") {
      if (!params.pattern) throw new Error("pattern is required for search reads");
      const result = await this.deps.client.request<Record<string, unknown>>("search", {
        job_id: rawJobId,
        query: params.pattern,
        match: params.is_regex ? "pattern" : "literal",
        ...(params.stream !== undefined ? { stream: params.stream } : {}),
        ...(params.offset !== undefined ? { offset: params.offset } : {}),
        ...(params.max_matches !== undefined ? { limit: params.max_matches } : {}),
        ...(params.max_bytes !== undefined ? { max_bytes: params.max_bytes } : {}),
        ...(params.context_lines !== undefined ? { context_lines: params.context_lines } : {}),
      });
      return { job_id: hostJobId, mode: "search", ...stripBytesB64(result) };
    }

    const stream = params.stream ?? (tracked?.mode === "pty" ? "merged" : "stdout");
    const request: Record<string, unknown> = { job_id: rawJobId, stream };
    if (params.mode === "cursor") {
      const key = this.cursorKey(caller, hostJobId, stream);
      request.offset = params.offset ?? this.cursors.get(key) ?? 0;
      if (params.max_bytes !== undefined) request.max_bytes = params.max_bytes;
    } else if (params.mode === "head") {
      request.offset = params.offset ?? 0;
      if (params.max_bytes !== undefined) request.max_bytes = params.max_bytes;
    } else {
      // tail: the tail window must END at the stream end. Sending the
      // window size as max_bytes too prevents the sidecar's default cap
      // from returning only the window's first slice.
      const tailBytes = params.max_bytes ?? DEFAULT_MAX_READ_BYTES;
      request.tail_bytes = tailBytes;
      request.max_bytes = tailBytes;
    }
    if (params.max_lines !== undefined) request.max_lines = params.max_lines;

    const result = await this.deps.client.request<Record<string, unknown>>("read", request);
    if (typeof result.end === "number") {
      const key = this.cursorKey(caller, hostJobId, stream);
      const current = this.cursors.get(key) ?? 0;
      if (result.end > current) this.cursors.set(key, result.end);
    }
    return { job_id: hostJobId, mode: params.mode, cursor_stream: stream, ...stripBytesB64(result) };
  }

  private sendInputRequest(rawJobId: string, input: SendInputParams): Record<string, unknown> {
    const request: Record<string, unknown> = { job_id: rawJobId, kind: input.kind };
    if (input.data !== undefined) request.data = input.data;
    if (input.keys !== undefined) request.keys = [...input.keys];
    else if (input.kind === "key" && input.data !== undefined) request.keys = [input.data];
    if (input.expected_revision !== undefined) request.expected_revision = input.expected_revision;
    return request;
  }

  async sendInput(
    caller: string,
    hostJobId: string,
    input: SendInputParams,
  ): Promise<Record<string, unknown>> {
    void caller;
    const rawJobId = this.toRawJobId(hostJobId);
    const previous = this.inputChains.get(hostJobId) ?? Promise.resolve();
    const run = previous.then(
      () =>
        this.deps.client.request<Record<string, unknown>>(
          "send_input",
          this.sendInputRequest(rawJobId, input),
        ),
      () =>
        this.deps.client.request<Record<string, unknown>>(
          "send_input",
          this.sendInputRequest(rawJobId, input),
        ),
    );
    const tracked = run.catch(() => undefined);
    this.inputChains.set(hostJobId, tracked);
    const result = await run;
    if (typeof result.revision === "number") this.touchRevision(hostJobId, result.revision);
    return { job_id: hostJobId, ...result };
  }

  async watchAdd(
    caller: string,
    hostJobId: string,
    watch: Record<string, unknown>,
    callerCwd: string = process.cwd(),
  ): Promise<{ watch_id: string }> {
    const [authorizedWatch] = this.authorizeWatches([watch], callerCwd);
    const rawJobId = this.toRawJobId(hostJobId);
    // In-flight registration (A4): watch events the sidecar emits before
    // the watch_add reply (e.g. an immediate output-scan hit) are
    // buffered by raw watch id until the reply records the watch owner.
    const pendingWatchAdd: PendingWatchAdd = { caller, rawJobId };
    this.pendingWatchAdds.add(pendingWatchAdd);
    let result: Record<string, unknown>;
    try {
      result = await this.deps.client.request<Record<string, unknown>>("watch_add", {
        job_id: rawJobId,
        watch: authorizedWatch,
      });
    } catch (error) {
      this.pendingWatchAdds.delete(pendingWatchAdd);
      this.discardEarlyWatchEventsForJob(rawJobId);
      throw error;
    }
    const rawWatchId = String(result.watch_id);
    const hostWatchId = this.hostWatchId(rawWatchId);
    this.watches.set(rawWatchId, {
      watch_id: rawWatchId,
      hostWatchId,
      job_id: hostJobId,
      owner: caller,
    });
    this.pendingWatchAdds.delete(pendingWatchAdd);
    const buffered = this.earlyWatchEvents.get(rawWatchId);
    if (buffered !== undefined) {
      this.earlyWatchEvents.delete(rawWatchId);
      this.replayEvents(buffered.events);
    }
    this.discardEarlyWatchEventsForJob(rawJobId);
    if (this.callerDeparted(caller)) {
      try {
        await this.handleWorkerGone(caller);
      } catch {
        // Registration succeeded; departure cleanup is best effort here.
      }
    }
    return { watch_id: hostWatchId };
  }

  async watchRemove(caller: string, hostJobId: string, hostWatchId: string): Promise<{ removed: boolean }> {
    const rawWatchId = this.rawWatchIdFor(hostWatchId);
    const record = rawWatchId ? this.watches.get(rawWatchId) : undefined;
    if (!record || record.owner !== caller || record.job_id !== hostJobId) {
      return { removed: false };
    }
    const result = await this.deps.client.request<Record<string, unknown>>("watch_remove", {
      job_id: this.toRawJobId(hostJobId),
      watch_id: rawWatchId,
    });
    if (result.removed !== false) this.watches.delete(rawWatchId as string);
    return { removed: result.removed !== false };
  }

  async watchList(caller: string, hostJobId: string): Promise<{ watches: Record<string, unknown>[] }> {
    const result = await this.deps.client.request<Record<string, unknown>>("watch_list", {
      job_id: this.toRawJobId(hostJobId),
    });
    const all = (Array.isArray(result.watches) ? result.watches : []) as Record<string, unknown>[];
    return {
      watches: all
        .filter((watch) => this.watches.get(String(watch.watch_id))?.owner === caller)
        .map((watch) => ({
          ...watch,
          watch_id: this.watches.get(String(watch.watch_id))?.hostWatchId ?? String(watch.watch_id),
        })),
    };
  }

  private rawWatchIdFor(hostWatchId: string): string | undefined {
    for (const record of this.watches.values()) {
      if (record.hostWatchId === hostWatchId) return record.watch_id;
    }
    return [...this.watches.keys()].includes(hostWatchId) ? hostWatchId : undefined;
  }

  async listJobs(): Promise<Record<string, unknown>[]> {
    if (!this.deps.client.isRunning) return [];
    const result = await this.deps.client.request<Record<string, unknown>>("list_jobs", {});
    const jobs = (Array.isArray(result.jobs) ? result.jobs : []) as Record<string, unknown>[];
    return jobs.map((job) => {
      const rawId = String(job.job_id);
      const hostId = this.rawToHost.get(rawId) ?? this.hostJobId(rawId);
      const tracked = this.jobs.get(hostId);
      return {
        ...job,
        job_id: hostId,
        owner: tracked?.owner ?? this.deps.foregroundHandle,
        lifetime: tracked?.lifetime ?? "session",
      };
    });
  }

  async status(hostJobId: string): Promise<Record<string, unknown>> {
    const result = await this.deps.client.request<Record<string, unknown>>("status", {
      job_id: this.toRawJobId(hostJobId),
    });
    const tracked = this.jobs.get(hostJobId);
    return {
      ...result,
      job_id: hostJobId,
      owner: tracked?.owner ?? this.deps.foregroundHandle,
      lifetime: tracked?.lifetime ?? "session",
      launcher: tracked?.launcher ?? tracked?.owner ?? this.deps.foregroundHandle,
    };
  }

  async stop(hostJobId: string, graceMs?: number): Promise<Record<string, unknown>> {
    const result = await this.deps.client.request<Record<string, unknown>>("stop", {
      job_id: this.toRawJobId(hostJobId),
      ...(graceMs !== undefined ? { grace_ms: graceMs } : {}),
    });
    const tracked = this.jobs.get(hostJobId);
    // Never regress an exited job (its event may have beaten this reply).
    if (tracked && result.state === "stopping" && tracked.state === "running") tracked.state = "stopping";
    this.emitStateChange();
    return { ...result, job_id: hostJobId, owner: tracked?.owner };
  }

  async transfer(hostJobId: string, toHandle: string): Promise<ManagedJob> {
    const tracked = this.jobs.get(hostJobId);
    if (!tracked) throw new Error(`unknown job '${hostJobId}'`);
    const target = toHandle.trim().replace(/^@+/, "");
    if (!this.deps.isLiveParticipant(target)) {
      throw new Error(`@${target} is not a live participant; cannot transfer job ${hostJobId}`);
    }
    const updated: ManagedJob = { ...tracked, owner: target };
    this.jobs.set(hostJobId, updated);
    return updated;
  }

  getJob(hostJobId: string): ManagedJob | undefined {
    return this.jobs.get(hostJobId);
  }

  trackedJobs(): ManagedJob[] {
    return [...this.jobs.values()];
  }

  /**
   * A participant departed. Agent-lifetime jobs stop only when their
   * LAUNCHER departs. When a non-launcher owner departs, notification
   * ownership hands back to the launcher (or the coordinator if the
   * launcher is also gone); jumping straight to the coordinator would
   * steal jobs a live launcher still owns. Session jobs whose launcher
   * departed but whose owner did not are untouched.
   */
  async handleWorkerGone(
    handle: string,
  ): Promise<{ stopped_agent_jobs: string[]; transferred_session_jobs: string[] }> {
    const stopped: string[] = [];
    const transferred: string[] = [];
    const stoppedIds = new Set<string>();

    for (const job of [...this.jobs.values()]) {
      if (job.launcher === handle && job.lifetime === "agent") {
        if (job.state === "running" || job.state === "stopping") {
          try {
            await this.stop(job.job_id);
            stopped.push(job.job_id);
            stoppedIds.add(job.job_id);
          } catch {
            // Job may already be gone in the sidecar; teardown continues.
          }
        }
        continue;
      }
      if (job.owner === handle) {
        const launcherLive = job.launcher !== handle && this.deps.isLiveParticipant(job.launcher);
        const fallback = launcherLive ? job.launcher : this.deps.foregroundHandle;
        if (fallback !== job.owner) {
          this.jobs.set(job.job_id, { ...job, owner: fallback });
          if (job.lifetime === "session") transferred.push(job.job_id);
        }
      }
    }

    // Drop the departed agent's watches (sidecar copies become unroutable
    // and are removed best-effort to free quota).
    for (const record of [...this.watches.values()]) {
      if (record.owner !== handle) continue;
      this.watches.delete(record.watch_id);
      try {
        const rawJobId = this.hostToRaw.get(record.job_id);
        if (rawJobId) {
          await this.deps.client.request("watch_remove", {
            job_id: rawJobId,
            watch_id: record.watch_id,
          });
        }
      } catch {
        // best effort
      }
    }

    // Undelivered events for the departed agent move to each job's new
    // owner (or the coordinator for stopped/unknown jobs).
    const orphaned = this.pendingEvents.get(handle) ?? [];
    if (orphaned.length > 0) {
      this.pendingEvents.delete(handle);
      for (const pending of orphaned) {
        const jobId = typeof pending.details.job_id === "string" ? pending.details.job_id : undefined;
        const job = jobId ? this.jobs.get(jobId) : undefined;
        const target = job && !stoppedIds.has(job.job_id) ? job.owner : this.deps.foregroundHandle;
        const moved: PendingProcessEvent = { ...pending, agent: target, id: `${pending.id}:to-${target}` };
        const list = this.pendingEvents.get(target) ?? [];
        list.push(moved);
        this.pendingEvents.set(target, list);
        this.deps.onProcessEvent({
          ...moved,
          content: moved.text,
          onDelivered: (id) => this.ackPending(target, id),
        });
      }
    }
    return { stopped_agent_jobs: stopped, transferred_session_jobs: transferred };
  }

  ackPending(agent: string, id: string): void {
    const pending = this.pendingEvents.get(agent);
    if (!pending) return;
    const remaining = pending.filter((item) => item.id !== id);
    if (remaining.length === 0) this.pendingEvents.delete(agent);
    else this.pendingEvents.set(agent, remaining);
  }

  pendingCount(agent: string): number {
    return this.pendingEvents.get(agent)?.length ?? 0;
  }

  async dispose(): Promise<void> {
    await this.deps.client.dispose();
    this.clearMirror();
    this.emitStateChange();
  }

  private clearMirror(): void {
    this.jobs.clear();
    this.hostToRaw.clear();
    this.rawToHost.clear();
    this.watches.clear();
    this.pendingEvents.clear();
    this.cursors.clear();
    this.inputChains.clear();
    this.pendingLaunches.clear();
    this.earlyJobEvents.clear();
    this.pendingWatchAdds.clear();
    this.earlyWatchEvents.clear();
  }

  /**
   * Sidecar incarnation died: clear every mirror, bump the incarnation so
   * host IDs never collide with the next incarnation's raw IDs, and notify
   * each affected owner that its jobs were lost.
   */
  private handleCrash(error: Error): void {
    // Only jobs that were still live (running/stopping) and not silent
    // announce their loss; already-exited and silent jobs had no pending
    // expectations to break.
    const affected = [...this.jobs.values()].filter(
      (job) => (job.state === "running" || job.state === "stopping") && job.notifyMode !== "silent",
    );
    const affectedIds = new Set(affected.map((job) => job.job_id));
    const watchPairs = new Set<string>();
    for (const watch of this.watches.values()) {
      if (affectedIds.has(watch.job_id)) watchPairs.add(`${watch.owner}:${watch.job_id}`);
    }
    this.clearMirror();
    this.incarnation += 1;
    this.emitStateChange();

    const notified = new Set<string>();
    for (const job of affected) {
      this.routeEvent(job.owner, `[relay process] ${job.job_id} lost: supervisor exited (${error.message})`, {
        job_id: job.job_id,
        event: "lost",
      });
      notified.add(`${job.owner}:${job.job_id}`);
    }
    for (const pair of watchPairs) {
      const separator = pair.indexOf(":");
      const owner = pair.slice(0, separator);
      const jobId = pair.slice(separator + 1);
      if (notified.has(pair)) continue;
      this.routeEvent(owner, `[relay process] ${jobId} lost: supervisor exited (${error.message})`, {
        job_id: jobId,
        event: "lost",
      });
    }
  }

  private touchRevision(hostJobId: string, revision: number): void {
    const tracked = this.jobs.get(hostJobId);
    if (tracked) tracked.revision = revision;
  }

  private routeEvent(agent: string, text: string, details: Record<string, unknown>): void {
    const id = `process:${++this.eventSeq}`;
    const pending: PendingProcessEvent = { id, agent, text, details };
    const list = this.pendingEvents.get(agent) ?? [];
    list.push(pending);
    this.pendingEvents.set(agent, list);
    this.deps.onProcessEvent({
      ...pending,
      content: text,
      onDelivered: (deliveredId) => this.ackPending(agent, deliveredId),
    });
  }

  private notifyAllows(
    notifyMode: NotifyMode,
    category: "exited" | "ready" | "watch" | "watch_error" | "possible_input",
  ): boolean {
    switch (notifyMode) {
      case "silent":
        return false;
      case "lifecycle":
        return category === "exited" || category === "ready" || category === "watch_error";
      case "custom":
        return category !== "possible_input";
      case "adaptive":
        return true;
    }
  }

  private handleSidecarEvent(event: SidecarEvent): void {
    const rawJobId = typeof event.job_id === "string" ? event.job_id : undefined;
    if (!rawJobId) return;
    const hostJobId = this.rawToHost.get(rawJobId) ?? rawJobId;
    const tracked = this.jobs.get(hostJobId);
    if (!tracked) {
      // Job still being registered by an in-flight launch: buffer until
      // its reply records the job, then replay (A4). With no launch in
      // flight the event is stale and dropped.
      if (this.pendingLaunches.size > 0) this.bufferEarlyJobEvent(rawJobId, event);
      return;
    }
    const mode = tracked.notifyMode;

    if (event.event === "exited") {
      tracked.state = "exited";
      this.jobs.set(hostJobId, tracked);
      this.emitStateChange();
      if (!this.notifyAllows(mode, "exited")) return;
      const recipients = new Set<string>([tracked.owner]);
      for (const watch of this.watches.values()) {
        if (watch.job_id === hostJobId) recipients.add(watch.owner);
      }
      // Watchers whose watch_add is still in flight are subscribers too:
      // the exit must reach them even though their reply lands later.
      for (const pending of this.pendingWatchAdds) {
        if (pending.rawJobId === rawJobId) recipients.add(pending.caller);
      }
      const outcome = event.outcome as Record<string, unknown> | undefined;
      const text = `[relay process] ${hostJobId} exited (${outcome?.kind ?? "unknown"})`;
      for (const agent of recipients) {
        this.routeEvent(agent, text, { job_id: hostJobId, event: "exited", outcome: outcome ?? null });
      }
      return;
    }

    if (event.event === "watch_triggered" || event.event === "watch_error") {
      const rawWatchId = typeof event.watch_id === "string" ? event.watch_id : undefined;
      const record = rawWatchId ? this.watches.get(rawWatchId) : undefined;
      if (record === undefined) {
        // Never fall back to the job owner for an unregistered watch:
        // it may belong to an in-flight watch_add on this job, in which
        // case buffer it until that reply records the real owner (A4).
        if (rawWatchId !== undefined && this.hasPendingWatchAdd(rawJobId)) {
          this.bufferEarlyWatchEvent(rawWatchId, rawJobId, event);
        }
        return;
      }
      const owner = record.owner;
      const isReady = event.event === "watch_triggered" && event.kind === "ready";
      const category = event.event === "watch_error" ? "watch_error" : isReady ? "ready" : "watch";
      if (!this.notifyAllows(mode, category)) return;
      const excerpt = typeof event.excerpt === "string" ? event.excerpt : "";
      const text =
        event.event === "watch_error"
          ? `[relay watch] ${hostJobId} watch error (${String(event.code ?? "error")})`
          : `[relay watch] ${hostJobId} ${String(event.kind ?? "triggered")}${excerpt ? `: ${excerpt.slice(0, 200)}` : ""}`;
      this.routeEvent(owner, text, {
        job_id: hostJobId,
        event: event.event,
        watch_id: record.hostWatchId,
        kind: typeof event.kind === "string" ? event.kind : null,
      });
      return;
    }

    if (event.event === "possible_input") {
      if (!this.notifyAllows(mode, "possible_input")) return;
      const excerpt = typeof event.excerpt === "string" ? event.excerpt : "";
      this.routeEvent(
        tracked.owner,
        `[relay process] ${hostJobId} may be waiting for input: ${excerpt.slice(0, 200)}`,
        {
          job_id: hostJobId,
          event: "possible_input",
          kind: typeof event.kind === "string" ? event.kind : null,
          revision: typeof event.revision === "number" ? event.revision : null,
        },
      );
    }
  }
}

function stripBytesB64(result: Record<string, unknown>): Record<string, unknown> {
  if (!("bytes_b64" in result)) return result;
  const copy = { ...result };
  delete copy.bytes_b64;
  return copy;
}
