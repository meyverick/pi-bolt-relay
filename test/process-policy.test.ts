import { describe, expect, test } from "bun:test";
import { ProcessPolicy, type PendingProcessEvent } from "../src/process-policy.ts";
import type { SidecarClient, SidecarEvent } from "../src/sidecar-client.ts";

type StubCall = { op: string; params: Record<string, unknown> };

class StubClient {
  calls: StubCall[] = [];
  running = true;
  handler: ((event: SidecarEvent) => void) | undefined;
  readResponder: ((params: Record<string, unknown>) => Record<string, unknown>) | undefined;
  inputDelays = new Map<string, number>();
  inputEvents: string[] = [];

  crashHandler: ((error: Error) => void) | undefined;
  /** Invoked synchronously inside request() before the reply resolves (A4 races). */
  requestHook: ((op: string, params: Record<string, unknown>) => void) | undefined;
  launchError: Error | undefined;
  watchAddError: Error | undefined;

  setEventHandler(handler: (event: SidecarEvent) => void): void {
    this.handler = handler;
  }

  setCrashHandler(handler: (error: Error) => void): void {
    this.crashHandler = handler;
  }

  crash(error: Error): void {
    this.crashHandler?.(error);
  }

  get isRunning(): boolean {
    return this.running;
  }

  async dispose(): Promise<void> {
    this.running = false;
  }

  watchCounter = 8;

  async request<T>(op: string, params: Record<string, unknown> = {}): Promise<T> {
    this.calls.push({ op, params });
    this.requestHook?.(op, params);
    if (op === "launch" && this.launchError !== undefined) throw this.launchError;
    if (op === "watch_add" && this.watchAddError !== undefined) throw this.watchAddError;
    if (op === "launch") {
      return {
        job_id: "job-1",
        mode: params.mode ?? "pipe",
        state: "running",
        revision: 0,
        watches: Array.isArray(params.watches) ? [{ watch_id: "watch-1" }] : [],
      } as T;
    }
    if (op === "snapshot") return { revision: 7, text: "screen", truncated: false } as T;
    if (op === "read") {
      if (this.readResponder) return this.readResponder(params) as T;
      const offset = typeof params.offset === "number" ? params.offset : 0;
      return {
        job_id: params.job_id,
        stream: params.stream,
        start: offset,
        end: offset + 10,
        text: "x".repeat(10),
        truncated: false,
        gaps: [],
      } as T;
    }
    if (op === "send_input") {
      const label = String(params.data ?? params.kind);
      this.inputEvents.push(`${label}:start`);
      const delay = this.inputDelays.get(label) ?? 0;
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
      this.inputEvents.push(`${label}:end`);
      return { status: "ok", revision: 1 } as T;
    }
    if (op === "watch_add") return { watch_id: `watch-${++this.watchCounter}` } as T;
    if (op === "watch_list") return { watches: [{ watch_id: "watch-9" }, { watch_id: "watch-1" }] } as T;
    if (op === "watch_remove") return { removed: true } as T;
    if (op === "list_jobs") return { jobs: [] } as T;
    if (op === "stop") return { job_id: params.job_id, state: "stopping" } as T;
    if (op === "status") return { job_id: params.job_id, state: "running", revision: 3 } as T;
    return {} as T;
  }

  emit(event: SidecarEvent): void {
    this.handler?.(event);
  }
}

function makePolicy(
  options: {
    authorized?: boolean;
    live?: readonly string[];
    inheritedEnv?: Record<string, string | undefined>;
  } = {},
) {
  const client = new StubClient();
  const routed: PendingProcessEvent[] = [];
  const stateChanges: number[] = [];
  const live = new Set(options.live ?? ["lead", "backend", "qa"]);
  const policy = new ProcessPolicy({
    client: client as unknown as SidecarClient,
    foregroundHandle: "lead",
    isAuthorized: () => options.authorized ?? true,
    isLiveParticipant: (handle) => live.has(handle),
    onProcessEvent: (item) => {
      routed.push(item);
    },
    onStateChange: () => {
      stateChanges.push(1);
    },
    ...(options.inheritedEnv !== undefined ? { inheritedEnv: options.inheritedEnv } : {}),
  });
  return { client, policy, routed, stateChanges, live };
}

describe("ProcessPolicy launch gating and ownership", () => {
  test("unauthorized launch is rejected without touching the sidecar", async () => {
    const { client, policy } = makePolicy({ authorized: false });
    await expect(policy.launch("lead", { command: "echo" })).rejects.toThrowError(/not authorized/);
    expect(client.calls).toEqual([]);
  });

  test("launch registers owner, lifetime, and launch-time watches under the caller", async () => {
    const { client, policy } = makePolicy();
    const launched = await policy.launch("backend", {
      command: "node",
      lifetime: "agent",
      watches: [{ condition: { kind: "terminal" }, recurrence: "once" }],
    });
    expect(launched).toMatchObject({ job_id: "job-1", owner: "backend", lifetime: "agent", mode: "pipe" });
    expect(policy.getJob("job-1")).toMatchObject({
      owner: "backend",
      launcher: "backend",
      lifetime: "agent",
    });
    expect(client.calls[0]?.op).toBe("launch");
  });
});

describe("ProcessPolicy cursors", () => {
  test("per-agent cursors advance independently", async () => {
    const { client, policy } = makePolicy();
    await policy.launch("backend", { command: "node" });

    await policy.readProcess("backend", "job-1", { mode: "cursor" });
    await policy.readProcess("backend", "job-1", { mode: "cursor" });
    await policy.readProcess("qa", "job-1", { mode: "cursor" });

    const offsets = client.calls.filter((c) => c.op === "read").map((c) => c.params.offset);
    expect(offsets).toEqual([0, 10, 0]);
  });

  test("screen reads use snapshot and search reads use the search op", async () => {
    const { client, policy } = makePolicy();
    client.readResponder = () => ({ revision: 7, text: "screen" });
    await policy.launch("backend", { command: "node", mode: "pty" });
    const screen = await policy.readProcess("backend", "job-1", { mode: "screen" });
    expect(screen.mode).toBe("screen");
    expect(policy.getJob("job-1")?.revision).toBe(7);

    const search = await policy.readProcess("qa", "job-1", {
      mode: "search",
      pattern: "ready",
      is_regex: true,
    });
    expect(search.mode).toBe("search");
    const searchCall = client.calls.find((c) => c.op === "search");
    expect(searchCall?.params).toMatchObject({ query: "ready", match: "pattern" });
  });
});

describe("ProcessPolicy watches and event routing", () => {
  test("watch events route only to the subscribing agent; exits route to owner + watchers", async () => {
    const { client, policy, routed } = makePolicy();
    await policy.launch("backend", { command: "node" });
    await policy.watchAdd("qa", "job-1", { condition: { kind: "output", query: "ready" } });

    client.emit({ event: "watch_triggered", job_id: "job-1", watch_id: "watch-9", kind: "output", seq: 1 });
    expect(routed.map((r) => r.agent)).toEqual(["qa"]);

    client.emit({ event: "exited", job_id: "job-1", outcome: { kind: "success", exit_code: 0 }, seq: 2 });
    expect(routed.map((r) => r.agent)).toEqual(["qa", "backend", "qa"]);
    expect(routed[1]?.text).toContain("exited");
    expect(policy.getJob("job-1")?.state).toBe("exited");
  });

  test("watch removal is owner-scoped", async () => {
    const { policy } = makePolicy();
    await policy.launch("backend", { command: "node" });
    await policy.watchAdd("qa", "job-1", { condition: { kind: "terminal" } });
    await expect(policy.watchRemove("backend", "job-1", "watch-9")).resolves.toEqual({ removed: false });
    await expect(policy.watchRemove("qa", "job-1", "watch-9")).resolves.toEqual({ removed: true });
  });

  test("possible_input events route to the job owner", async () => {
    const { client, policy, routed } = makePolicy();
    await policy.launch("backend", { command: "node", mode: "pty" });
    client.emit({
      event: "possible_input",
      job_id: "job-1",
      kind: "confirmation",
      excerpt: "[y/N]",
      revision: 4,
      seq: 1,
    });
    expect(routed).toHaveLength(1);
    expect(routed[0]?.agent).toBe("backend");
    expect(routed[0]?.text).toContain("[y/N]");
  });
});

describe("ProcessPolicy lifetimes", () => {
  test("worker departure stops agent jobs, transfers session jobs and pending events to the coordinator", async () => {
    const { client, policy, routed } = makePolicy();
    // job-1: backend agent job (via launch stub always job-1; emulate a session job by direct second launch mapping)
    await policy.launch("backend", {
      command: "node",
      lifetime: "agent",
      watches: [{ condition: { kind: "output", query: "x" } }],
    });
    // Deliver an undelivered watch event for backend.
    client.emit({ event: "watch_triggered", job_id: "job-1", watch_id: "watch-1", kind: "output", seq: 1 });
    expect(policy.pendingCount("backend")).toBe(1);

    const gone = await policy.handleWorkerGone("backend");
    expect(gone.stopped_agent_jobs).toContain("job-1");
    expect(client.calls.some((c) => c.op === "stop" && c.params.job_id === "job-1")).toBe(true);
    // Pending event moved to the coordinator and re-routed there.
    expect(policy.pendingCount("backend")).toBe(0);
    expect(policy.pendingCount("lead")).toBe(1);
    expect(routed[routed.length - 1]?.agent).toBe("lead");
  });

  test("session-lifetime jobs transfer ownership instead of stopping", async () => {
    const { client, policy } = makePolicy();
    await policy.launch("backend", { command: "node", lifetime: "session" });
    const gone = await policy.handleWorkerGone("backend");
    expect(gone.transferred_session_jobs).toEqual(["job-1"]);
    expect(gone.stopped_agent_jobs).toEqual([]);
    expect(policy.getJob("job-1")?.owner).toBe("lead");
    expect(client.calls.some((c) => c.op === "stop")).toBe(false);
  });

  test("transfer requires a live target participant", async () => {
    const { policy } = makePolicy();
    await policy.launch("backend", { command: "node" });
    await expect(policy.transfer("job-1", "ghost")).rejects.toThrowError(/not a live participant/);
    const transferred = await policy.transfer("job-1", "@qa");
    expect(transferred.owner).toBe("qa");
  });

  test("listJobs without a running sidecar returns empty without spawning", async () => {
    const { client, policy } = makePolicy();
    client.running = false;
    await expect(policy.listJobs()).resolves.toEqual([]);
    expect(client.calls).toEqual([]);
  });
});

describe("ProcessPolicy input serialization", () => {
  test("concurrent inputs to one job never interleave", async () => {
    const { client, policy } = makePolicy();
    await policy.launch("qa", { command: "node" });
    client.inputDelays.set("first", 30);
    const first = policy.sendInput("qa", "job-1", { kind: "text", data: "first" });
    const second = policy.sendInput("backend", "job-1", { kind: "text", data: "second" });
    await Promise.all([first, second]);
    expect(client.inputEvents).toEqual(["first:start", "first:end", "second:start", "second:end"]);
  });
});

describe("ProcessPolicy regressions F11-F19", () => {
  test("F11 default stream follows job mode (pty reads merged without an explicit stream)", async () => {
    const { client, policy } = makePolicy();
    await policy.launch("lead", { command: "node", mode: "pty" });
    await policy.readProcess("lead", "job-1", { mode: "cursor" });
    const ptyRead = client.calls.filter((c) => c.op === "read").at(-1);
    expect(ptyRead?.params.stream).toBe("merged");
  });

  test("F12 tail sends tail_bytes AND a matching max_bytes so the window ends at the stream end", async () => {
    const { client, policy } = makePolicy();
    await policy.launch("lead", { command: "node" });
    await policy.readProcess("lead", "job-1", { mode: "tail", max_bytes: 100_000 });
    const tailRead = client.calls.filter((c) => c.op === "read").at(-1);
    expect(tailRead?.params.tail_bytes).toBe(100_000);
    expect(tailRead?.params.max_bytes).toBe(100_000);
  });

  test("F13 bytes_b64 is stripped from read and search results", async () => {
    const { client, policy } = makePolicy();
    client.readResponder = () => ({ bytes_b64: "QUJD", text: "abc", end: 3 });
    await policy.launch("lead", { command: "node" });
    const read = await policy.readProcess("lead", "job-1", { mode: "cursor" });
    expect("bytes_b64" in read).toBe(false);
    expect(read.text).toBe("abc");
  });

  test("F14 notify modes gate exited/ready/watch/watch_error/possible_input routing", async () => {
    const { client, policy, routed } = makePolicy();
    await policy.launch("backend", { command: "node", notify_mode: "silent" });
    const { watch_id: watchId } = await policy.watchAdd("backend", "job-1", {
      condition: { kind: "output", query: "x" },
    });
    client.emit({ event: "exited", job_id: "job-1", outcome: { kind: "success" }, seq: 1 });
    client.emit({ event: "watch_triggered", job_id: "job-1", watch_id: watchId, kind: "output", seq: 2 });
    expect(routed).toEqual([]);
  });

  test("F14 lifecycle delivers exits, readiness and watch errors but not output matches or prompts", async () => {
    const { client, policy, routed } = makePolicy();
    await policy.launch("backend", { command: "node", notify_mode: "lifecycle" });
    const { watch_id: watchId } = await policy.watchAdd("backend", "job-1", {
      condition: { kind: "http", url: "http://localhost:9/" },
    });
    client.emit({ event: "watch_triggered", job_id: "job-1", watch_id: watchId, kind: "output", seq: 1 });
    client.emit({ event: "possible_input", job_id: "job-1", kind: "prompt", excerpt: "?", seq: 2 });
    expect(routed).toEqual([]);
    client.emit({ event: "watch_triggered", job_id: "job-1", watch_id: watchId, kind: "ready", seq: 3 });
    client.emit({
      event: "watch_error",
      job_id: "job-1",
      watch_id: watchId,
      code: "probe_timeout",
      seq: 4,
    });
    client.emit({ event: "exited", job_id: "job-1", outcome: { kind: "failure" }, seq: 5 });
    expect(routed.map((r) => r.text)).toEqual([
      expect.stringContaining("ready"),
      expect.stringContaining("watch error"),
      expect.stringContaining("exited"),
    ]);
  });

  test("F15 launch env merges over the inherited environment", async () => {
    const { client, policy } = makePolicy({
      inheritedEnv: { PATH: "/usr/bin", HOME: "/home/x", KEEP: "parent" },
    });
    await policy.launch("lead", { command: "node", env: { FOO: "1", KEEP: "override" } });
    const launchCall = client.calls.find((c) => c.op === "launch");
    expect(launchCall?.params.env).toEqual({ PATH: "/usr/bin", HOME: "/home/x", KEEP: "override", FOO: "1" });
  });

  test("F16 default and relative cwd resolve against the caller cwd", async () => {
    const { client, policy } = makePolicy();
    await policy.launch("lead", { command: "node" }, "/work/project");
    expect(client.calls.find((c) => c.op === "launch")?.params.cwd).toBe("/work/project");
    const { client: client2, policy: policy2 } = makePolicy();
    await policy2.launch("lead", { command: "node", cwd: "sub/dir" }, "/work/project");
    expect(client2.calls.find((c) => c.op === "launch")?.params.cwd).toBe("/work/project/sub/dir");
  });

  test("F17 file watches outside the project root are rejected (launch and watch_add)", async () => {
    const { client, policy } = makePolicy();
    await expect(
      policy.watchAdd(
        "qa",
        "job-1",
        { condition: { kind: "file", path: "/etc/hosts", change: "modified" } },
        "/work/project",
      ),
    ).rejects.toThrowError(/outside the project root/);
    await expect(
      policy.launch(
        "lead",
        {
          command: "node",
          watches: [{ condition: { kind: "file", path: "../../etc/hosts", change: "modified" } }],
        },
        "/work/project",
      ),
    ).rejects.toThrowError(/outside the project root/);
    expect(client.calls.filter((c) => c.op === "launch")).toEqual([]);
  });

  test("F18a transferred session job stays with the new owner when the launcher departs", async () => {
    const { client, policy } = makePolicy();
    await policy.launch("backend", { command: "node", lifetime: "session" });
    await policy.transfer("job-1", "@qa");
    const gone = await policy.handleWorkerGone("backend");
    expect(gone).toEqual({ stopped_agent_jobs: [], transferred_session_jobs: [] });
    expect(policy.getJob("job-1")?.owner).toBe("qa");
    expect(client.calls.some((c) => c.op === "stop")).toBe(false);
  });

  test("F18b agent job binds to the launcher: non-launcher owner departure hands back, launcher departure stops", async () => {
    const { client, policy } = makePolicy();
    await policy.launch("backend", { command: "node", lifetime: "agent" });
    await policy.transfer("job-1", "@qa");

    const qaGone = await policy.handleWorkerGone("qa");
    expect(qaGone.stopped_agent_jobs).toEqual([]);
    expect(policy.getJob("job-1")?.owner).toBe("backend");

    const backendGone = await policy.handleWorkerGone("backend");
    expect(backendGone.stopped_agent_jobs).toEqual(["job-1"]);
    expect(client.calls.some((c) => c.op === "stop" && c.params.job_id === "job-1")).toBe(true);
  });

  test("F19 crash clears the mirror, notifies owners, and host ids stay unique across incarnations", async () => {
    const { client, policy, routed } = makePolicy();
    await policy.launch("backend", { command: "node" });
    await policy.readProcess("qa", "job-1", { mode: "cursor" });
    const readsBefore = client.calls.filter((c) => c.op === "read").length;

    client.crash(new Error("supervisor exited unexpectedly (code=9)"));

    expect(policy.trackedJobs()).toEqual([]);
    expect(policy.pendingCount("backend")).toBeGreaterThanOrEqual(1);
    expect(routed.some((r) => r.agent === "backend" && r.text.includes("lost"))).toBe(true);

    const relaunched = await policy.launch("lead", { command: "node" });
    expect(relaunched.job_id).toBe("job-1@2");
    await policy.readProcess("qa", relaunched.job_id, { mode: "cursor" });
    const lastRead = client.calls.filter((c) => c.op === "read").at(-1);
    expect(lastRead?.params.offset).toBe(0);
    expect(client.calls.filter((c) => c.op === "read").length).toBe(readsBefore + 1);

    await expect(policy.readProcess("qa", "job-1", { mode: "cursor" })).rejects.toThrowError(
      /unknown job 'job-1'/,
    );

    // Silent jobs announce nothing when the supervisor dies (F14/F19),
    // and neither do jobs that already exited before the crash.
    await policy.launch("backend", { command: "node", notify_mode: "silent" });
    const before = routed.length;
    client.crash(new Error("supervisor exited again"));
    expect(routed.length).toBe(before);

    const third = await policy.launch("lead", { command: "node" });
    client.emit({ event: "exited", job_id: "job-1", outcome: { kind: "success" }, seq: 9 });
    const afterExit = routed.length;
    expect(policy.getJob(third.job_id)?.state).toBe("exited");
    client.crash(new Error("supervisor exited a third time"));
    expect(routed.length).toBe(afterExit);
  });

  test("crash notifies every distinct (owner, job) watch pair exactly once", async () => {
    const { client, policy, routed } = makePolicy();
    await policy.launch("backend", { command: "node" });
    await policy.watchAdd("qa", "job-1", { condition: { kind: "output", query: "x" } });
    await policy.watchAdd("lead", "job-1", { condition: { kind: "terminal" } });
    await policy.watchAdd("qa", "job-1", { condition: { kind: "elapsed", duration_ms: 1000 } });

    client.crash(new Error("supervisor killed"));

    const lost = routed.filter((r) => r.text.includes("lost"));
    const pairs = lost.map((r) => `${r.agent}:${r.details.job_id}`);
    expect(new Set(pairs).size).toBe(pairs.length);
    expect(new Set(lost.map((r) => r.agent))).toEqual(new Set(["backend", "qa", "lead"]));
    expect(lost).toHaveLength(3);
  });
});

describe("ProcessPolicy running count and state-change notifications (A3)", () => {
  test("runningProcessCount follows launch, stop, exit, and crash; onStateChange fires at each", async () => {
    const { client, policy, stateChanges } = makePolicy();
    expect(policy.runningProcessCount()).toBe(0);
    expect(stateChanges).toHaveLength(0);

    await policy.launch("lead", { command: "node" });
    expect(policy.runningProcessCount()).toBe(1);
    const afterLaunch = stateChanges.length;
    expect(afterLaunch).toBeGreaterThan(0);

    await policy.stop("job-1");
    // Stopping jobs still count as running processes.
    expect(policy.getJob("job-1")?.state).toBe("stopping");
    expect(policy.runningProcessCount()).toBe(1);
    expect(stateChanges.length).toBeGreaterThan(afterLaunch);
    const afterStop = stateChanges.length;

    client.emit({ event: "exited", job_id: "job-1", outcome: { kind: "success" }, seq: 2 });
    expect(policy.runningProcessCount()).toBe(0);
    expect(stateChanges.length).toBeGreaterThan(afterStop);
    const afterExit = stateChanges.length;

    await policy.launch("lead", { command: "node" });
    expect(policy.runningProcessCount()).toBe(1);
    client.crash(new Error("supervisor exited unexpectedly"));
    expect(policy.runningProcessCount()).toBe(0);
    expect(stateChanges.length).toBeGreaterThan(afterExit);
  });

  test("silent exits still drop the running count and notify state change", async () => {
    const { client, policy, routed, stateChanges } = makePolicy();
    await policy.launch("lead", { command: "node", notify_mode: "silent" });
    expect(policy.runningProcessCount()).toBe(1);
    const afterLaunch = stateChanges.length;
    const routedBefore = routed.length;

    client.emit({ event: "exited", job_id: "job-1", outcome: { kind: "success" }, seq: 1 });
    expect(policy.runningProcessCount()).toBe(0);
    expect(stateChanges.length).toBeGreaterThan(afterLaunch);
    // Silent mode routes no wakeup event, but the footer-visible count changed.
    expect(routed.length).toBe(routedBefore);
  });
});

describe("ProcessPolicy early events before registration replies (A4)", () => {
  test("exited arriving before the launch reply is replayed: owner routed, count drops", async () => {
    const { client, policy, routed } = makePolicy();
    client.requestHook = (op) => {
      if (op === "launch") {
        client.emit({ event: "exited", job_id: "job-1", outcome: { kind: "success" }, seq: 1 });
      }
    };
    const launched = await policy.launch("backend", { command: "true" });
    client.requestHook = undefined;
    expect(launched.state).toBe("exited");
    expect(policy.getJob("job-1")?.state).toBe("exited");
    expect(policy.runningProcessCount()).toBe(0);
    expect(routed).toHaveLength(1);
    expect(routed[0]).toMatchObject({ agent: "backend", details: { job_id: "job-1", event: "exited" } });
  });

  test("launch-time watch and possible_input events arriving before the reply reach the caller", async () => {
    const { client, policy, routed } = makePolicy();
    client.requestHook = (op) => {
      if (op === "launch") {
        client.emit({
          event: "watch_triggered",
          job_id: "job-1",
          watch_id: "watch-1",
          kind: "terminal",
          seq: 1,
        });
        client.emit({ event: "possible_input", job_id: "job-1", kind: "prompt", excerpt: "?", seq: 2 });
        client.emit({ event: "exited", job_id: "job-1", outcome: { kind: "success" }, seq: 3 });
      }
    };
    const launched = await policy.launch("backend", {
      command: "node",
      mode: "pty",
      notify_mode: "adaptive",
      watches: [{ condition: { kind: "terminal" } }],
    });
    client.requestHook = undefined;
    expect(launched.state).toBe("exited");
    expect(policy.runningProcessCount()).toBe(0);
    const watchRoutes = routed.filter((r) => r.details.event === "watch_triggered");
    expect(watchRoutes).toHaveLength(1);
    expect(watchRoutes[0]).toMatchObject({ agent: "backend", details: { watch_id: "watch-1" } });
    expect(routed.some((r) => r.agent === "backend" && r.details.event === "possible_input")).toBe(true);
    expect(routed.some((r) => r.agent === "backend" && r.details.event === "exited")).toBe(true);
  });

  test("watch_triggered before the watch_add reply routes to the watch caller, never the job owner", async () => {
    const { client, policy, routed } = makePolicy();
    await policy.launch("lead", { command: "node" });
    routed.length = 0;
    client.requestHook = (op) => {
      if (op === "watch_add") {
        client.emit({
          event: "watch_triggered",
          job_id: "job-1",
          watch_id: "watch-9",
          kind: "output",
          excerpt: "ready",
          seq: 5,
        });
      }
    };
    const added = await policy.watchAdd("qa", "job-1", { condition: { kind: "output", query: "ready" } });
    client.requestHook = undefined;
    expect(added.watch_id).toBe("watch-9");
    const triggers = routed.filter((r) => r.details.event === "watch_triggered");
    expect(triggers).toHaveLength(1);
    expect(triggers[0]).toMatchObject({ agent: "qa", details: { job_id: "job-1", watch_id: "watch-9" } });
    expect(routed.some((r) => r.agent === "lead")).toBe(false);
  });

  test("watch_error before the watch_add reply routes to the watch caller", async () => {
    const { client, policy, routed } = makePolicy();
    await policy.launch("lead", { command: "node" });
    routed.length = 0;
    client.requestHook = (op) => {
      if (op === "watch_add") {
        client.emit({
          event: "watch_error",
          job_id: "job-1",
          watch_id: "watch-9",
          code: "probe_timeout",
          seq: 6,
        });
      }
    };
    await policy.watchAdd("qa", "job-1", { condition: { kind: "http", url: "http://localhost:9/" } });
    client.requestHook = undefined;
    expect(routed).toHaveLength(1);
    expect(routed[0]).toMatchObject({ agent: "qa", details: { watch_id: "watch-9" } });
  });

  test("exited while a watch_add is in flight also reaches the pending watcher", async () => {
    const { client, policy, routed } = makePolicy();
    await policy.launch("lead", { command: "node" });
    routed.length = 0;
    client.requestHook = (op) => {
      if (op === "watch_add") {
        client.emit({ event: "exited", job_id: "job-1", outcome: { kind: "success" }, seq: 7 });
      }
    };
    await policy.watchAdd("qa", "job-1", { condition: { kind: "terminal" } });
    client.requestHook = undefined;
    const exits = routed.filter((r) => r.details.event === "exited");
    expect(exits.map((r) => r.agent).sort()).toEqual(["lead", "qa"]);
    expect(policy.runningProcessCount()).toBe(0);
  });

  test("unknown watch event with no registration in flight is dropped, not routed to the owner", async () => {
    const { client, policy, routed } = makePolicy();
    await policy.launch("lead", { command: "node" });
    routed.length = 0;
    client.emit({ event: "watch_triggered", job_id: "job-1", watch_id: "watch-999", kind: "output", seq: 3 });
    client.emit({ event: "exited", job_id: "job-999", outcome: { kind: "success" }, seq: 4 });
    expect(routed).toHaveLength(0);
    expect(policy.runningProcessCount()).toBe(1);
  });

  test("failed launch discards buffered events; a later launch gets no stale replay", async () => {
    const { client, policy, routed } = makePolicy();
    client.requestHook = (op) => {
      if (op === "launch") {
        client.emit({ event: "exited", job_id: "job-1", outcome: { kind: "success" }, seq: 1 });
      }
    };
    client.launchError = new Error("spawn failed");
    await expect(policy.launch("backend", { command: "true" })).rejects.toThrowError(/spawn failed/);
    expect(routed).toHaveLength(0);
    expect(policy.runningProcessCount()).toBe(0);

    client.launchError = undefined;
    client.requestHook = undefined;
    const launched = await policy.launch("backend", { command: "true" });
    expect(launched.state).toBe("running");
    expect(policy.runningProcessCount()).toBe(1);
    expect(routed).toHaveLength(0);
  });

  test("failed watch_add discards buffered watch events", async () => {
    const { client, policy, routed } = makePolicy();
    await policy.launch("lead", { command: "node" });
    routed.length = 0;
    client.requestHook = (op) => {
      if (op === "watch_add") {
        client.emit({
          event: "watch_triggered",
          job_id: "job-1",
          watch_id: "watch-9",
          kind: "output",
          seq: 5,
        });
      }
    };
    client.watchAddError = new Error("watch quota exceeded");
    await expect(
      policy.watchAdd("qa", "job-1", { condition: { kind: "output", query: "x" } }),
    ).rejects.toThrowError(/quota/);
    expect(routed).toHaveLength(0);

    client.watchAddError = undefined;
    client.requestHook = undefined;
    const added = await policy.watchAdd("qa", "job-1", { condition: { kind: "output", query: "x" } });
    expect(added.watch_id).toBe("watch-9");
    expect(routed).toHaveLength(0);
  });

  test("early-event buffers are capped per pending job", async () => {
    const { client, policy, routed } = makePolicy();
    client.requestHook = (op) => {
      if (op === "launch") {
        for (let i = 0; i < 300; i += 1) {
          client.emit({ event: "possible_input", job_id: "job-1", kind: "prompt", excerpt: "?", seq: i + 1 });
        }
      }
    };
    await policy.launch("backend", { command: "node", mode: "pty", notify_mode: "adaptive" });
    client.requestHook = undefined;
    expect(routed.filter((r) => r.details.event === "possible_input")).toHaveLength(128);
    expect(policy.runningProcessCount()).toBe(1);
  });

  test("launch settling after the launcher departed transfers session ownership to the coordinator", async () => {
    const { client, policy, live } = makePolicy();
    client.requestHook = (op) => {
      if (op === "launch") live.delete("backend");
    };
    const launched = await policy.launch("backend", { command: "node" });
    client.requestHook = undefined;
    expect(launched.owner).toBe("lead");
    expect(policy.getJob("job-1")?.owner).toBe("lead");
    expect(policy.runningProcessCount()).toBe(1);
  });

  test("launch settling after the launcher departed stops agent-lifetime jobs", async () => {
    const { client, policy, live } = makePolicy();
    client.requestHook = (op) => {
      if (op === "launch") live.delete("backend");
    };
    const launched = await policy.launch("backend", { command: "node", lifetime: "agent" });
    client.requestHook = undefined;
    expect(launched.state).toBe("stopping");
    expect(policy.getJob("job-1")?.state).toBe("stopping");
    expect(client.calls.some((c) => c.op === "stop")).toBe(true);
  });

  test("watch_add settling after the watcher departed drops the new watch", async () => {
    const { client, policy, live, routed } = makePolicy();
    await policy.launch("lead", { command: "node" });
    routed.length = 0;
    client.requestHook = (op) => {
      if (op === "watch_add") {
        live.delete("qa");
        client.emit({
          event: "watch_triggered",
          job_id: "job-1",
          watch_id: "watch-9",
          kind: "output",
          seq: 5,
        });
      }
    };
    await policy.watchAdd("qa", "job-1", { condition: { kind: "output", query: "x" } });
    expect(client.calls.some((c) => c.op === "watch_remove")).toBe(true);
    const listed = await policy.watchList("qa", "job-1");
    expect(listed.watches).toEqual([]);
    // The buffered trigger was routed to qa at replay, then migrated to
    // the job owner by the departure cleanup.
    expect(routed.some((r) => r.agent === "qa" && r.details.event === "watch_triggered")).toBe(true);
    expect(routed.some((r) => r.agent === "lead" && r.details.event === "watch_triggered")).toBe(true);
  });

  test("crash discards buffered early events (nothing leaks across incarnations)", async () => {
    const { client, policy, routed } = makePolicy();
    await policy.launch("lead", { command: "node" });
    routed.length = 0;
    client.requestHook = (op) => {
      if (op === "watch_add") {
        client.emit({
          event: "watch_triggered",
          job_id: "job-1",
          watch_id: "watch-9",
          kind: "output",
          seq: 5,
        });
        client.crash(new Error("supervisor exited unexpectedly"));
      }
    };
    client.watchAddError = new Error("supervisor exited unexpectedly");
    await expect(
      policy.watchAdd("qa", "job-1", { condition: { kind: "output", query: "x" } }),
    ).rejects.toThrowError();
    client.requestHook = undefined;
    client.watchAddError = undefined;
    routed.length = 0;
    const relaunched = await policy.launch("lead", { command: "node" });
    expect(relaunched.job_id).toBe("job-1@2");
    expect(routed).toHaveLength(0);
    expect(policy.runningProcessCount()).toBe(1);
  });
});
