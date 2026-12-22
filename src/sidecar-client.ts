/**
 * Lazy NDJSON client for the `pi-bolt-relay-supervisor` Rust sidecar
 * (wire contract: supervisor/PROTOCOL.md, protocol v1).
 *
 * The sidecar is spawned only on the first process launch, never at
 * activation. Binary lookup precedence: explicit dep override →
 * `PI_RELAY_SUPERVISOR_BIN` → installed platform optional dependency →
 * local Cargo `supervisor/target/{release,debug}` in source checkouts.
 * When no binary resolves, process launches fail with an explicit
 * missing-binary diagnostic; the sidecar is never silently bypassed by
 * running children uncontained.
 *
 * Crash behaviour: an unexpected exit rejects every pending request and
 * reports through `onCrash`; the next request transparently respawns a
 * fresh sidecar (jobs from the dead incarnation are gone with it — the
 * policy layer reconciles its mirror from `exited` events it already
 * received and treats unknown jobs by their sidecar errors).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { arch, platform } from "node:os";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

export type SidecarErrorInfo = {
  readonly stage: string;
  readonly code: string;
  readonly message: string;
};

export class SidecarRequestError extends Error {
  readonly stage: string;
  readonly code: string;

  constructor(info: SidecarErrorInfo) {
    super(info.message);
    this.name = "SidecarRequestError";
    this.stage = info.stage;
    this.code = info.code;
  }
}

export class MissingSupervisorBinaryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MissingSupervisorBinaryError";
  }
}

/** Async sidecar event envelope (no `id`); shape varies by `event`. */
export type SidecarEvent = {
  readonly event: string;
  readonly seq?: number;
  readonly at_ms?: number;
  readonly job_id?: string;
  readonly [key: string]: unknown;
};

export type SidecarHello = {
  readonly protocol: number;
  readonly pid: number;
  readonly platform: string;
  readonly containment: string;
  readonly limits?: Record<string, number>;
  readonly [key: string]: unknown;
};

export type SidecarClientDeps = {
  readonly env?: NodeJS.ProcessEnv;
  /** Highest-precedence binary override (tests). */
  readonly binaryPath?: string;
  readonly onEvent?: (event: SidecarEvent) => void;
  readonly onCrash?: (error: Error) => void;
};

type PendingRequest = {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
};

export function supervisorPlatformKey(): string {
  return `${platform()}-${arch()}`;
}

function supervisorBinaryFileName(): string {
  return platform() === "win32" ? "pi-bolt-relay-supervisor.exe" : "pi-bolt-relay-supervisor";
}

function findPackageRoot(moduleUrl: string): string {
  let dir = dirname(fileURLToPath(moduleUrl));
  while (true) {
    try {
      const parsed = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name?: unknown };
      if (parsed.name === "@meyverick/pi-bolt-relay") return dir;
    } catch {
      // keep walking
    }
    const parent = dirname(dir);
    if (parent === dir) return dirname(fileURLToPath(moduleUrl));
    dir = parent;
  }
}

function optionalDependencyBinary(): string | undefined {
  const packageName = `@meyverick/pi-bolt-relay-supervisor-${supervisorPlatformKey()}`;
  try {
    const require = createRequire(import.meta.url);
    const manifestPath = require.resolve(`${packageName}/package.json`);
    const dir = dirname(manifestPath);
    for (const candidate of [
      join(dir, supervisorBinaryFileName()),
      join(dir, "pi-bolt-relay-supervisor"),
      join(dir, "pi-bolt-relay-supervisor.exe"),
    ]) {
      if (existsSync(candidate)) return candidate;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function localCargoBinary(packageRoot: string, env: NodeJS.ProcessEnv): string | undefined {
  const file = supervisorBinaryFileName();
  const targetRoots: string[] = [];
  if (env.CARGO_TARGET_DIR) targetRoots.push(env.CARGO_TARGET_DIR);
  targetRoots.push(join(packageRoot, "supervisor", "target"));
  for (const root of targetRoots) {
    for (const profile of ["release", "debug"] as const) {
      const candidate = join(root, profile, file);
      if (existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}

/**
 * Resolve the supervisor binary path without spawning anything.
 * Returns undefined when no candidate exists (missing-binary case).
 */
export function resolveSupervisorBinary(deps: SidecarClientDeps = {}): string | undefined {
  if (deps.binaryPath) return deps.binaryPath;
  const env = deps.env ?? process.env;
  const fromEnv = env.PI_RELAY_SUPERVISOR_BIN;
  if (fromEnv && fromEnv.trim().length > 0) return fromEnv;
  const optional = optionalDependencyBinary();
  if (optional) return optional;
  return localCargoBinary(findPackageRoot(import.meta.url), env);
}

export class SidecarClient {
  private readonly deps: SidecarClientDeps;
  private proc: ChildProcess | undefined;
  private startPromise: Promise<SidecarHello> | undefined;
  private helloInfo: SidecarHello | undefined;
  private buffer = "";
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private eventHandler: ((event: SidecarEvent) => void) | undefined;
  private disposing = false;

  constructor(deps: SidecarClientDeps = {}) {
    this.deps = deps;
    this.eventHandler = deps.onEvent;
  }

  get isRunning(): boolean {
    return this.proc !== undefined && this.helloInfo !== undefined && this.proc.exitCode === null;
  }

  get pid(): number | undefined {
    return this.proc?.pid ?? this.helloInfo?.pid;
  }

  get hello(): SidecarHello | undefined {
    return this.helloInfo;
  }

  setEventHandler(handler: (event: SidecarEvent) => void): void {
    this.eventHandler = handler;
  }

  private crashHandler: ((error: Error) => void) | undefined;

  /** Register a crash handler chained after the constructor `onCrash`. */
  setCrashHandler(handler: (error: Error) => void): void {
    this.crashHandler = handler;
  }

  async start(): Promise<SidecarHello> {
    if (this.helloInfo && this.proc) return this.helloInfo;
    this.startPromise ??= this.spawnAndHello().finally(() => {
      this.startPromise = undefined;
    });
    return this.startPromise;
  }

  private async spawnAndHello(): Promise<SidecarHello> {
    const binary = resolveSupervisorBinary(this.deps);
    if (!binary) {
      throw new MissingSupervisorBinaryError(
        `pi-bolt-relay supervisor binary not found (looked for PI_RELAY_SUPERVISOR_BIN, the ` +
          `@meyverick/pi-bolt-relay-supervisor-${supervisorPlatformKey()} optional dependency, and ` +
          `supervisor/target/{release,debug}); process supervision is unavailable on this host`,
      );
    }
    const env = this.deps.env ?? process.env;
    let proc: ChildProcess;
    try {
      proc = spawn(binary, [], { stdio: ["pipe", "pipe", "inherit"], env });
    } catch (error) {
      throw new MissingSupervisorBinaryError(
        `failed to spawn supervisor binary at ${binary}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    this.proc = proc;
    this.buffer = "";
    proc.stdout?.on("data", (chunk: Buffer) => this.onStdout(chunk));
    proc.on("error", (error) => {
      this.handleUnexpectedExit(new Error(`supervisor process error: ${error.message}`));
    });
    proc.on("exit", (code, signal) => {
      if (!this.disposing) {
        this.handleUnexpectedExit(
          new Error(`supervisor exited unexpectedly (code=${String(code)}, signal=${String(signal)})`),
        );
      }
    });

    const hello = await this.request<SidecarHello>("hello", {}, { skipStart: true });
    this.helloInfo = hello;
    return hello;
  }

  private handleUnexpectedExit(error: Error): void {
    if (!this.proc) return;
    this.proc = undefined;
    this.helloInfo = undefined;
    this.startPromise = undefined;
    for (const pending of this.pending.values()) {
      pending.reject(error);
    }
    this.pending.clear();
    if (!this.disposing) {
      try {
        this.deps.onCrash?.(error);
      } catch {
        // Crash handlers must not break exit handling.
      }
      try {
        this.crashHandler?.(error);
      } catch {
        // Crash handlers must not break exit handling.
      }
    }
  }

  private onStdout(chunk: Buffer): void {
    this.buffer += chunk.toString("utf8");
    let newlineIndex = this.buffer.indexOf("\n");
    while (newlineIndex >= 0) {
      const line = this.buffer.slice(0, newlineIndex).trim();
      this.buffer = this.buffer.slice(newlineIndex + 1);
      if (line.length > 0) this.handleLine(line);
      newlineIndex = this.buffer.indexOf("\n");
    }
  }

  private handleLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line) as unknown;
    } catch {
      return;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
    const record = parsed as Record<string, unknown>;
    const id = typeof record.id === "number" ? record.id : undefined;
    if (id !== undefined && id > 0 && this.pending.has(id)) {
      const pending = this.pending.get(id) as PendingRequest;
      this.pending.delete(id);
      if (record.ok === true) {
        pending.resolve(record.result);
      } else {
        const info = record.error as Partial<SidecarErrorInfo> | undefined;
        pending.reject(
          new SidecarRequestError({
            stage: typeof info?.stage === "string" ? info.stage : "internal",
            code: typeof info?.code === "string" ? info.code : "internal",
            message: typeof info?.message === "string" ? info.message : "supervisor request failed",
          }),
        );
      }
      return;
    }
    if (typeof record.event === "string") {
      try {
        this.eventHandler?.(record as SidecarEvent);
      } catch {
        // Event consumer failures must not break framing.
      }
    }
  }

  async request<T>(
    op: string,
    params: Record<string, unknown> = {},
    options?: { skipStart?: boolean },
  ): Promise<T> {
    if (!options?.skipStart) {
      await this.start();
    }
    const proc = this.proc;
    if (!proc?.stdin) {
      throw new SidecarRequestError({
        stage: "internal",
        code: "internal",
        message: "supervisor is not running",
      });
    }
    const id = this.nextId++;
    const line = `${JSON.stringify({ id, v: 1, op, ...params })}\n`;
    const result = new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
    });
    proc.stdin.write(line, (error) => {
      if (error) {
        const pending = this.pending.get(id);
        if (pending) {
          this.pending.delete(id);
          pending.reject(new SidecarRequestError({ stage: "io", code: "io_error", message: error.message }));
        }
      }
    });
    return result as Promise<T>;
  }

  /**
   * Graceful shutdown: ask the sidecar to stop every job and exit, close
   * stdin (its EOF teardown is the backstop), and escalate to kill if it
   * lingers. Idempotent.
   */
  async dispose(): Promise<void> {
    const proc = this.proc;
    if (!proc) {
      this.startPromise = undefined;
      return;
    }
    this.disposing = true;
    try {
      if (this.helloInfo) {
        await Promise.race([
          this.request("shutdown", {}, { skipStart: true }).catch(() => undefined),
          new Promise((resolve) => setTimeout(resolve, 1500)),
        ]);
      }
    } catch {
      // fall through to stdin close / kill escalation
    }
    try {
      proc.stdin?.end();
    } catch {
      // ignore
    }
    const exited = await Promise.race([
      new Promise<boolean>((resolve) => proc.once("exit", () => resolve(true))),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 2000)),
    ]);
    if (!exited) {
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    for (const pending of this.pending.values()) {
      pending.reject(new Error("supervisor client disposed"));
    }
    this.pending.clear();
    this.proc = undefined;
    this.helloInfo = undefined;
    this.startPromise = undefined;
    this.disposing = false;
  }
}
