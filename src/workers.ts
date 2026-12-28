/**
 * In-process worker sessions via the real pi-coding-agent SDK.
 *
 * The SDK module is imported lazily on the first spawn (never at relay
 * activation or factory time) and one shared
 * `{ modelRuntime, settingsManager, agentDir }` bundle is cached per
 * WorkerManager across all workers. Each worker gets its own
 * `DefaultResourceLoader` (allow-all user extensions, relay's own main
 * extension and per-persona `excludeExtensions` stripped,
 * `RELAY-AGENTS.md` + persona body stacked, trusted persona skills),
 * a linked `SessionManager` for persisted coordinators (in-memory for
 * ephemeral ones), and a worker-bound relay extension whose tools wake
 * this worker through a dedicated {@link WakeupCoordinator} feeding
 * `session.sendCustomMessage(..., { triggerTurn: true, deliverAs:
 * "followUp" })`.
 *
 * Teardown is `abort()` then synchronous `dispose()` with every map and
 * listener reference dropped so the host can reclaim the worker.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ActionLogStore } from "./action-log.js";
import type { ConversationStore } from "./conversations.js";
import { RELAY_AGENTS_TEXT } from "./embedded-resources.generated.js";
import { RELAY_INSTRUCTIONS_LABEL } from "./reconcile.js";
import { type AgentPersona, resolveAgentResult } from "./roster.js";
import {
  ALL_RELAY_TOOL_NAMES,
  type RelayDespawnResult,
  type RelayForegroundInfo,
  type RelayLiveAgent,
  type RelayMessageDeliveredInfo,
  type RelaySpawnResult,
  type RelayWorkerHost,
  type TypeboxType,
  registerRelayTools,
} from "./tools-relay.js";
import type { ProcessPolicy } from "./process-policy.js";
import { registerProcessTools } from "./tools-process.js";
import { type ExternalWakeupItem, RELAY_NUDGE_CUSTOM_TYPE, WakeupCoordinator } from "./wakeups.js";
import { dirname, join } from "node:path";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

export type SdkModule = typeof import("@earendil-works/pi-coding-agent");
export type WorkerSession = Awaited<ReturnType<SdkModule["createAgentSession"]>>["session"];
export type WorkerModelRuntime = Awaited<ReturnType<SdkModule["ModelRuntime"]["create"]>>;
export type WorkerSettingsManager = ReturnType<SdkModule["SettingsManager"]["create"]>;

export type RelayWorkerBundle = {
  readonly modelRuntime: WorkerModelRuntime;
  readonly settingsManager: WorkerSettingsManager;
  readonly agentDir: string;
};

export type WorkerGoneResult = {
  readonly stopped_agent_jobs: readonly string[];
  readonly transferred_session_jobs: readonly string[];
};

export type WorkerManagerDeps = {
  /** Bound coordinator context provider (shape shared with the controller). */
  readonly getContext: () => ExtensionContext | undefined;
  readonly conversations: ConversationStore;
  readonly actionLog: ActionLogStore;
  readonly foreground: RelayForegroundInfo;
  /** Coordinator-side delivery hook (action log + coordinator wakeup). */
  readonly onMessageDelivered?: (info: RelayMessageDeliveredInfo) => void;
  /** Live coordinator activity reported to workers as @lead's activity. */
  readonly coordinatorActivity?: () => "idle" | "working";
  readonly onStateChange?: () => void;
  /** Process-policy seam: job lists for despawn results. Defaults to empty lists. */
  readonly onWorkerGone?: (handle: string) => Promise<WorkerGoneResult>;
  /** Shared process policy; worker process tools register only when the gate is open. */
  readonly processPolicy?: ProcessPolicy;
  readonly processGateOpen?: () => boolean;
  /** Prebuilt shared SDK bundle (tests). Defaults to lazy creation on first spawn. */
  readonly bundle?: RelayWorkerBundle;
  /** SDK loader seam (tests). Defaults to a dynamic import of pi-coding-agent. */
  readonly loadSdk?: () => Promise<SdkModule>;
  /** Host-provided TypeBox `Type` builder injected from `index.ts`. */
  readonly typebox?: TypeboxType;
  readonly env?: NodeJS.ProcessEnv;
  readonly writeStderr?: (text: string) => void;
};

type WorkerRecord = {
  readonly handle: string;
  readonly persona: AgentPersona;
  session: WorkerSession | undefined;
  coordinator: WakeupCoordinator | undefined;
  unsubscribe: (() => void) | undefined;
  activity: "idle" | "working";
  sessionFile: string | undefined;
};

type LoadedExtensionLike = {
  readonly path: string;
  readonly resolvedPath: string;
  readonly sourceInfo?: { readonly source?: unknown } | undefined;
  readonly flags?: ReadonlyMap<string, unknown> | undefined;
};

function ownEntrypointPaths(): ReadonlySet<string> {
  const dir = dirname(fileURLToPath(import.meta.url));
  const candidates = [join(dir, "index.js"), join(dir, "index.ts")];
  const resolved = new Set<string>();
  for (const candidate of candidates) {
    resolved.add(candidate);
    try {
      resolved.add(realpathSync(candidate));
    } catch {
      // Installed copies may not have the sibling file; string candidates still apply.
    }
  }
  return resolved;
}

const OWN_ENTRYPOINT_PATHS: ReadonlySet<string> = ownEntrypointPaths();

/**
 * True only for THIS package's own extension instance: the `relay` flag
 * it registers, this module's own entrypoint path, or an installed
 * `@meyverick/pi-bolt-relay/dist/index.js` copy. A user project folder
 * that merely shares the name never matches.
 */
export function isRelayOwnExtension(extension: LoadedExtensionLike): boolean {
  if (extension.flags?.has("relay") === true) return true;
  for (const candidate of [extension.path, extension.resolvedPath]) {
    if (OWN_ENTRYPOINT_PATHS.has(candidate)) return true;
    try {
      if (OWN_ENTRYPOINT_PATHS.has(realpathSync(candidate))) return true;
    } catch {
      // Non-file synthetic paths fall through to the suffix rule below.
    }
    const segments = candidate.split(/[\\/]/);
    const n = segments.length;
    if (
      n >= 3 &&
      segments[n - 3] === "pi-bolt-relay" &&
      segments[n - 2] === "dist" &&
      segments[n - 1] === "index.js"
    ) {
      return true;
    }
  }
  return false;
}

function extensionCandidateTokens(extension: LoadedExtensionLike): ReadonlySet<string> {
  const tokens = new Set<string>();
  const paths = [extension.path, extension.resolvedPath];
  for (const rawPath of paths) {
    const segments = rawPath.split(/[\\/]/).filter((s) => s.length > 0);
    const base = segments[segments.length - 1] ?? "";
    const parent = segments[segments.length - 2] ?? "";
    const stem = base.replace(/\.(ts|js|mts|mjs|cjs|cts)$/u, "");
    if (stem === "index") {
      if (parent) tokens.add(parent);
    } else if (stem) {
      tokens.add(stem);
    }
    if (base) tokens.add(base);
    const nodeModulesIndex = segments.lastIndexOf("node_modules");
    if (nodeModulesIndex >= 0 && nodeModulesIndex + 1 < segments.length) {
      const first = segments[nodeModulesIndex + 1] as string;
      if (first.startsWith("@") && nodeModulesIndex + 2 < segments.length) {
        tokens.add(`${first}/${segments[nodeModulesIndex + 2]}`);
      } else {
        tokens.add(first);
      }
    }
  }
  return tokens;
}

/**
 * Match one `excludeExtensions` spec against a loaded extension by, in
 * order: exact path, inline name, package source (`npm:<name>` or the
 * bare source string), package name from `node_modules`, folder/file
 * basename tokens, and finally segment-boundary relative-path suffixes
 * (specs containing `/`). Arbitrary substring/suffix matches never
 * apply: `tools` does not match `mytools`.
 */
export function matchesExcludedExtension(
  extension: LoadedExtensionLike,
  excludes: readonly string[],
): boolean {
  const tokens = extensionCandidateTokens(extension);
  for (const spec of excludes) {
    if (extension.path === spec || extension.resolvedPath === spec) return true;
    if (extension.path === `<inline:${spec}>`) return true;
    const source = extension.sourceInfo?.source;
    if (typeof source === "string" && (source === spec || source === `npm:${spec}`)) return true;
    if (tokens.has(spec)) return true;
    if (spec.includes("/") && !spec.startsWith("@")) {
      if (extension.path.endsWith(`/${spec}`) || extension.resolvedPath.endsWith(`/${spec}`)) {
        return true;
      }
    }
  }
  return false;
}

function isToolModifier(entry: string): boolean {
  return entry.startsWith("+") || entry.startsWith("-");
}

/**
 * Translate a persona `metadata.tools` list into the `tools` option for
 * createAgentSession. A plain allowlist would otherwise strip every
 * relay_* tool (the worker could not reply); relay names are always
 * retained. A modifiers-only list passes through (the SDK applies it
 * to the defaults). Mixing the two forms is a spawn error.
 */
export function resolveWorkerToolsOption(personaTools: readonly string[] | undefined): string[] | undefined {
  if (personaTools === undefined) return undefined;
  const hasModifier = personaTools.some(isToolModifier);
  const hasPlain = personaTools.some((entry) => !isToolModifier(entry));
  if (hasModifier && hasPlain) {
    throw new Error(
      "metadata.tools must not mix +name/-name modifiers with plain allowlist entries; use one form",
    );
  }
  if (hasModifier && !hasPlain) return [...personaTools];
  const merged = [...personaTools];
  for (const name of ALL_RELAY_TOOL_NAMES) {
    if (!merged.includes(name)) merged.push(name);
  }
  return merged;
}

export class WorkerManager implements RelayWorkerHost {
  private readonly deps: WorkerManagerDeps;
  private readonly workers = new Map<string, WorkerRecord>();
  private readonly spawning = new Set<string>();
  private sdkPromise: Promise<SdkModule> | undefined;
  private bundlePromise: Promise<RelayWorkerBundle> | undefined;

  constructor(deps: WorkerManagerDeps) {
    this.deps = deps;
  }

  get activeCount(): number {
    let count = 0;
    for (const record of this.workers.values()) {
      if (record.session) count += 1;
    }
    return count;
  }

  private writeStderr(text: string): void {
    if (this.deps.writeStderr) {
      this.deps.writeStderr(text);
      return;
    }
    process.stderr.write(text);
  }

  private loadSdk(): Promise<SdkModule> {
    this.sdkPromise ??= this.deps.loadSdk ? this.deps.loadSdk() : import("@earendil-works/pi-coding-agent");
    return this.sdkPromise;
  }

  private loadBundle(sdk: SdkModule, ctx: ExtensionContext): Promise<RelayWorkerBundle> {
    if (this.deps.bundle) {
      this.bundlePromise ??= Promise.resolve(this.deps.bundle);
      return this.bundlePromise;
    }
    this.bundlePromise ??= (async () => {
      const agentDir = sdk.getAgentDir();
      const modelRuntime = await sdk.ModelRuntime.create({
        authPath: join(agentDir, "auth.json"),
        modelsPath: join(agentDir, "models.json"),
      });
      // F8: project trust defaults to TRUE in SettingsManager.create; the
      // coordinator's trust decision must be passed explicitly or an
      // untrusted repo's .pi/extensions and project settings would load
      // into workers. The bundle is cached per coordinator session, whose
      // trust decision is stable for its lifetime.
      const settingsManager = sdk.SettingsManager.create(ctx.cwd, agentDir, {
        projectTrusted: ctx.isProjectTrusted(),
      });
      return { modelRuntime, settingsManager, agentDir };
    })();
    return this.bundlePromise;
  }

  private resolveWorkerModel(
    bundle: RelayWorkerBundle,
    ctx: ExtensionContext,
    persona: AgentPersona,
  ): { model: WorkerSession["model"]; label?: string } {
    const spec = persona.metadata.model;
    if (spec !== undefined) {
      const slash = spec.indexOf("/");
      let found: WorkerSession["model"];
      if (slash > 0) {
        const provider = spec.slice(0, slash);
        const modelId = spec.slice(slash + 1);
        found = bundle.modelRuntime.getModel(provider, modelId) ?? ctx.modelRegistry?.find(provider, modelId);
      } else {
        found =
          bundle.modelRuntime
            .getModels()
            .find((m) => m.id === spec && bundle.modelRuntime.hasConfiguredAuth(m.provider)) ??
          bundle.modelRuntime.getModels().find((m) => m.id === spec);
      }
      if (!found) {
        throw new Error(
          `Unknown model '${spec}' configured for @${persona.slug}; spawn aborted instead of falling back silently`,
        );
      }
      return { model: found, label: `${found.provider}/${found.id}` };
    }
    const defaultProvider = bundle.settingsManager.getDefaultProvider();
    const defaultModel = bundle.settingsManager.getDefaultModel();
    if (
      defaultProvider !== undefined &&
      defaultModel !== undefined &&
      bundle.modelRuntime.getModel(defaultProvider, defaultModel) === undefined
    ) {
      const extDefault = ctx.modelRegistry?.find(defaultProvider, defaultModel);
      if (extDefault) {
        return { model: extDefault, label: `${extDefault.provider}/${extDefault.id}` };
      }
    }
    return { model: undefined };
  }

  async spawnAgent(slug: string): Promise<RelaySpawnResult> {
    const ctx = this.deps.getContext();
    if (!ctx) {
      throw new Error("Relay coordinator context is unavailable; cannot spawn workers.");
    }
    const resolved = resolveAgentResult(ctx.cwd, slug);
    if (!resolved.ok) {
      throw new Error(resolved.errors.join("; "));
    }
    const persona = resolved.persona;
    const handle = persona.slug;
    if (this.workers.has(handle) || this.spawning.has(handle)) {
      throw new Error(`@${handle} is already online; refusing to spawn a duplicate worker.`);
    }
    this.spawning.add(handle);

    const record: WorkerRecord = {
      handle,
      persona,
      session: undefined,
      coordinator: undefined,
      unsubscribe: undefined,
      activity: "idle",
      sessionFile: undefined,
    };
    this.workers.set(handle, record);

    try {
      const sdk = await this.loadSdk();
      const bundle = await this.loadBundle(sdk, ctx);
      const trusted = ctx.isProjectTrusted();
      const parentFile = ctx.sessionManager.getSessionFile?.();
      const sessionManager = parentFile
        ? sdk.SessionManager.create(ctx.cwd, ctx.sessionManager.getSessionDir(), {
            parentSession: parentFile,
          })
        : sdk.SessionManager.inMemory(ctx.cwd);

      const workerHost: RelayWorkerHost = {
        spawnAgent: async () => {
          throw new Error("Only the coordinator may spawn or despawn specialists.");
        },
        despawnAgent: async () => {
          throw new Error("Only the coordinator may spawn or despawn specialists.");
        },
        listLiveAgents: () => this.listLiveAgents(),
      };

      const resourceLoader = new sdk.DefaultResourceLoader({
        cwd: ctx.cwd,
        agentDir: bundle.agentDir,
        settingsManager: bundle.settingsManager,
        noPromptTemplates: true,
        noThemes: true,
        additionalSkillPaths: trusted && persona.skillsDir ? [persona.skillsDir] : [],
        agentsFilesOverride: (base) => {
          const files = [...base.agentsFiles];
          if (!files.some((f) => f.path === RELAY_INSTRUCTIONS_LABEL)) {
            files.push({ path: RELAY_INSTRUCTIONS_LABEL, content: RELAY_AGENTS_TEXT });
          }
          if (!files.some((f) => f.path === persona.agentsFile)) {
            files.push({ path: persona.agentsFile, content: persona.body });
          }
          return { agentsFiles: files };
        },
        extensionsOverride: (base) => ({
          ...base,
          extensions: base.extensions.filter((extension) => {
            const loaded = extension as LoadedExtensionLike;
            if (isRelayOwnExtension(loaded)) return false;
            const excludes = persona.metadata.excludeExtensions ?? [];
            return !matchesExcludedExtension(loaded, excludes);
          }),
        }),
        extensionFactories: [
          {
            name: "relay-worker",
            factory: (pi: ExtensionAPI) => this.registerWorkerExtension(pi, record, workerHost),
          },
        ],
      });
      await resourceLoader.reload();

      const { model, label: modelLabel } = this.resolveWorkerModel(bundle, ctx, persona);
      const { session } = await sdk.createAgentSession({
        cwd: ctx.cwd,
        agentDir: bundle.agentDir,
        model,
        ...(persona.metadata.thinking !== undefined ? { thinkingLevel: persona.metadata.thinking } : {}),
        tools: resolveWorkerToolsOption(persona.metadata.tools),
        sessionManager,
        resourceLoader,
        settingsManager: bundle.settingsManager,
        modelRuntime: bundle.modelRuntime,
      });
      record.session = session;
      record.sessionFile = sessionManager.getSessionFile();
      const resolvedModel = session.model ?? model;
      const resolvedModelLabel = resolvedModel ? `${resolvedModel.provider}/${resolvedModel.id}` : modelLabel;
      const resolvedThinking = session.thinkingLevel ?? persona.metadata.thinking;

      await session.bindExtensions({
        onError: (error) => {
          const raw: unknown = error.error;
          const detail = raw instanceof Error ? raw.message : String(raw);
          this.writeStderr(
            `pi-bolt-relay: worker @${handle} extension error (${error.extensionPath}, ${error.event}): ${detail}\n`,
          );
        },
      });

      record.unsubscribe = session.subscribe((event) => {
        if (event.type === "agent_start" || event.type === "tool_execution_start") {
          record.activity = "working";
        } else if (event.type === "agent_end" || event.type === "agent_settled") {
          record.activity = "idle";
        }
        this.deps.onStateChange?.();
      });

      this.deps.onStateChange?.();
      return {
        handle,
        ...(record.sessionFile !== undefined ? { sessionFile: record.sessionFile } : {}),
        ...(resolvedModelLabel !== undefined ? { model: resolvedModelLabel } : {}),
        ...(resolvedThinking !== undefined ? { thinking: resolvedThinking } : {}),
      };
    } catch (error) {
      await this.teardownRecord(record);
      throw error instanceof Error ? error : new Error(String(error));
    } finally {
      this.spawning.delete(handle);
    }
  }

  private registerWorkerExtension(pi: ExtensionAPI, record: WorkerRecord, workerHost: RelayWorkerHost): void {
    // Declared synchronously while the factory runs, mirroring
    // src/index.ts: pi-bolt treats an inline extension as
    // messages-read-only only when it is built in or declares the
    // capability during factory execution, so without this every
    // worker session would run with the request cache off. The npm
    // 1.10.0 type surface predates the method, hence the structural
    // check. The handlers below honor the declaration: they never
    // mutate host message/entry objects (agent_before_settle returns
    // a fresh entries array; tool logging only reads args).
    const capabilitiesHost = pi as ExtensionAPI & {
      registerCapabilities?: (capabilities: { messagesReadOnly?: boolean }) => void;
    };
    capabilitiesHost.registerCapabilities?.({ messagesReadOnly: true });
    const handle = record.handle;
    pi.on("session_start", () => {
      const session = record.session;
      record.coordinator = new WakeupCoordinator({
        conversations: this.deps.conversations,
        selfHandle: handle,
        ...(this.deps.env !== undefined ? { env: this.deps.env } : {}),
        enqueueIdleWake: (content, details) => {
          if (!session) return;
          void session
            .sendCustomMessage(
              { customType: RELAY_NUDGE_CUSTOM_TYPE, content, display: true, details },
              { triggerTurn: true, deliverAs: "followUp" },
            )
            .catch((error: unknown) => {
              this.writeStderr(
                `pi-bolt-relay: failed to wake @${handle}: ${error instanceof Error ? error.message : String(error)}\n`,
              );
            });
        },
      });
      registerRelayTools(pi, {
        caller: { handle, role: "worker" },
        foreground: this.deps.foreground,
        conversations: this.deps.conversations,
        actionLog: this.deps.actionLog,
        workerHost,
        ...(this.deps.typebox !== undefined ? { typebox: this.deps.typebox } : {}),
        coordinatorActivity: () => this.deps.coordinatorActivity?.() ?? "idle",
        onMessageDelivered: (info) => this.handleWorkerMessageDelivered(record, info),
      });
      if (this.deps.processPolicy && this.deps.processGateOpen?.() === true) {
        registerProcessTools(pi, {
          caller: { handle, role: "worker" },
          policy: this.deps.processPolicy,
          foregroundHandle: this.deps.foreground.handle,
          isLiveParticipant: (candidate) =>
            candidate === this.deps.foreground.handle ||
            this.listLiveAgents().some((agent) => agent.handle === candidate),
          ...(this.deps.typebox !== undefined ? { typebox: this.deps.typebox } : {}),
        });
      }
    });

    pi.on("agent_before_settle", (event) => {
      return record.coordinator?.onAgentBeforeSettle(event.entries);
    });

    pi.on("agent_settled", (event) => {
      record.coordinator?.onAgentSettled(event.aborted);
    });

    pi.on("tool_execution_start", (event) => {
      this.deps.actionLog.recordToolStart({
        agent: handle,
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        args: event.args,
      });
    });

    pi.on("tool_execution_end", (event) => {
      this.deps.actionLog.recordToolEnd({
        agent: handle,
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        isError: event.isError,
        ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
      });
    });

    pi.on("session_shutdown", () => {
      record.coordinator?.dispose();
      record.coordinator = undefined;
    });
  }

  private handleWorkerMessageDelivered(record: WorkerRecord, info: RelayMessageDeliveredInfo): void {
    // The coordinator callback owns action-log recording for every
    // delivery (coordinator- and worker-sent alike); this hook only
    // wakes the worker recipient and forwards.
    this.deps.onMessageDelivered?.(info);
    if (info.recipients.includes(record.handle)) {
      const isIdle = record.session ? record.session.isIdle : true;
      record.coordinator?.handleNewMessage({ isIdle });
    }
    this.deps.onStateChange?.();
  }

  /** Route a process-supervision event into a worker's wakeup coordinator. */
  enqueueExternalFor(handle: string, item: ExternalWakeupItem): void {
    const record = this.workers.get(handle);
    if (!record?.session) return;
    record.coordinator?.enqueueExternal(item, { isIdle: record.session.isIdle });
  }

  /**
   * Coordinator-side delivery hook: wake a worker recipient when a new
   * message arrives for it (busy workers coalesce at their settle hook).
   */
  handleMessageDelivered(info: RelayMessageDeliveredInfo): void {
    for (const recipient of info.recipients) {
      const record = this.workers.get(recipient);
      if (!record || !record.session) continue;
      record.coordinator?.handleNewMessage({ isIdle: record.session.isIdle });
    }
  }

  async despawnAgent(handle: string): Promise<RelayDespawnResult> {
    const record = this.workers.get(handle);
    if (!record?.session) {
      throw new Error(`@${handle} is not online; nothing to despawn.`);
    }
    const gone = this.deps.onWorkerGone
      ? await this.deps.onWorkerGone(handle)
      : { stopped_agent_jobs: [] as string[], transferred_session_jobs: [] as string[] };
    await this.teardownRecord(record);
    this.deps.onStateChange?.();
    return {
      handle,
      stopped_agent_jobs: [...gone.stopped_agent_jobs],
      transferred_session_jobs: [...gone.transferred_session_jobs],
    };
  }

  listLiveAgents(): RelayLiveAgent[] {
    const agents: RelayLiveAgent[] = [];
    for (const record of this.workers.values()) {
      if (!record.session) continue;
      agents.push({
        handle: record.handle,
        role: "worker",
        activity: record.activity,
        ...(record.sessionFile !== undefined ? { sessionFile: record.sessionFile } : {}),
      });
    }
    return agents;
  }

  async disposeAll(): Promise<void> {
    const records = [...this.workers.values()];
    this.workers.clear();
    for (const record of records) {
      if (this.deps.onWorkerGone) {
        try {
          await this.deps.onWorkerGone(record.handle);
        } catch {
          // Teardown below must still run for every worker.
        }
      }
      await this.teardownRecord(record);
    }
  }

  /**
   * Abort → emit `session_shutdown` → dispose. `session.dispose()` alone
   * never emits shutdown (only the runtime teardown/reload paths do), so
   * allow-all extensions in workers would otherwise leak servers, child
   * processes, and timers on despawn, disposeAll, reload, and failed
   * spawns. Mirrors the runtime order: abort first, then emit via the
   * public `extensionRunner`, then dispose.
   */
  private async teardownRecord(record: WorkerRecord): Promise<void> {
    this.workers.delete(record.handle);
    record.unsubscribe?.();
    record.unsubscribe = undefined;
    const session = record.session;
    record.session = undefined;
    record.coordinator?.dispose();
    record.coordinator = undefined;
    if (!session) return;
    try {
      await session.abort();
    } catch {
      // Shutdown emission and dispose must still run.
    }
    try {
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    } catch {
      // Dispose below must still run.
    }
    session.dispose();
  }
}
