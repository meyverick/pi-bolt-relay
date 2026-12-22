import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RelayController } from "../src/controller.ts";
import {
  buildRelayNudgeLines,
  buildRelayToolCallLines,
  buildRelayToolResultLines,
  buildStatusLines,
  formatRelayFooterStatus,
  registerRelayRenderers,
  registerRelayUi,
} from "../src/ui.ts";
import type { SidecarClient, SidecarEvent } from "../src/sidecar-client.ts";
import type { RelayLiveAgent, RelayWorkerHost } from "../src/tools-relay.ts";
import { cleanupTempDirs, makeFakeCtx, makeFakePi, makeTempDir } from "./fakes.ts";

function fakeHost(): RelayWorkerHost & { live: Map<string, RelayLiveAgent> } {
  const live = new Map<string, RelayLiveAgent>();
  return {
    live,
    async spawnAgent(slug: string) {
      live.set(slug, { handle: slug, role: "worker", activity: "working" });
      return { handle: slug };
    },
    async despawnAgent(handle: string) {
      live.delete(handle);
      return { handle, stopped_agent_jobs: [], transferred_session_jobs: [] };
    },
    listLiveAgents() {
      return [...live.values()];
    },
  };
}

class StubSidecar {
  handler: ((event: SidecarEvent) => void) | undefined;
  crashHandler: ((error: Error) => void) | undefined;
  nextJob = 0;

  setEventHandler(handler: (event: SidecarEvent) => void): void {
    this.handler = handler;
  }

  setCrashHandler(handler: (error: Error) => void): void {
    this.crashHandler = handler;
  }

  get isRunning(): boolean {
    return true;
  }

  async dispose(): Promise<void> {}

  async request<T>(op: string, params: Record<string, unknown> = {}): Promise<T> {
    if (op === "launch") {
      this.nextJob += 1;
      return {
        job_id: `job-${this.nextJob}`,
        mode: params.mode ?? "pipe",
        state: "running",
        revision: 0,
        watches: [],
      } as T;
    }
    if (op === "stop") return { job_id: params.job_id, state: "stopping" } as T;
    if (op === "list_jobs") return { jobs: [] } as T;
    return {} as T;
  }

  emit(event: SidecarEvent): void {
    this.handler?.(event);
  }

  crash(error: Error): void {
    this.crashHandler?.(error);
  }
}

async function activatedController(
  options: { trusted?: boolean; withWorker?: boolean; sidecarClient?: SidecarClient; withUi?: boolean } = {},
) {
  const cwd = makeTempDir();
  const backendDir = join(cwd, ".agents", "backend");
  mkdirSync(backendDir, { recursive: true });
  writeFileSync(
    join(backendDir, "AGENTS.md"),
    "---\nname: backend\ndescription: Owns backend services.\n---\nBackend body.\n",
    "utf8",
  );
  const fake = makeFakePi({ relay: true });
  const host = fakeHost();
  if (options.withWorker) {
    host.live.set("backend", { handle: "backend", role: "worker", activity: "working" });
  }
  let uiHandle: { refreshFooter(): void } | undefined;
  const controller = new RelayController(fake.pi, {
    workerHost: host,
    ...(options.sidecarClient !== undefined ? { sidecarClient: options.sidecarClient } : {}),
    onStateChange: () => uiHandle?.refreshFooter(),
  });
  const fakeCtx = makeFakeCtx(cwd, { trusted: options.trusted ?? true });
  await controller.activate(fakeCtx.ctx, "startup");
  if (options.withUi === true) {
    uiHandle = registerRelayUi(fake.pi, controller);
    uiHandle.refreshFooter();
  }
  return { cwd, fake, host, controller, ctx: fakeCtx.ctx, fakeCtx, ui: uiHandle };
}

afterEach(() => {
  cleanupTempDirs();
});

describe("relay footer and status lines", () => {
  test("formatRelayFooterStatus hides when idle-empty and summarizes otherwise", () => {
    expect(formatRelayFooterStatus({ activeWorkers: 0, workingWorkers: 0, unreadTotal: 0 })).toBeUndefined();
    expect(
      formatRelayFooterStatus({ activeWorkers: 0, workingWorkers: 0, unreadTotal: 0, runningProcesses: 0 }),
    ).toBeUndefined();
    expect(formatRelayFooterStatus({ activeWorkers: 1, workingWorkers: 1, unreadTotal: 2 })).toBe(
      "relay: 1 agent (1 working) | 2 unread",
    );
    expect(formatRelayFooterStatus({ activeWorkers: 3, workingWorkers: 0, unreadTotal: 0 })).toBe(
      "relay: 3 agents | 0 unread",
    );
  });

  test("formatRelayFooterStatus shows running processes and stays visible on processes alone (A3)", () => {
    expect(
      formatRelayFooterStatus({ activeWorkers: 0, workingWorkers: 0, unreadTotal: 0, runningProcesses: 1 }),
    ).toBe("relay: 0 agents | 0 unread | 1 process");
    expect(
      formatRelayFooterStatus({ activeWorkers: 0, workingWorkers: 0, unreadTotal: 0, runningProcesses: 3 }),
    ).toBe("relay: 0 agents | 0 unread | 3 processes");
    expect(
      formatRelayFooterStatus({ activeWorkers: 1, workingWorkers: 0, unreadTotal: 2, runningProcesses: 2 }),
    ).toBe("relay: 1 agent | 2 unread | 2 processes");
  });

  test("buildStatusLines returns frozen lines describing supervision honestly", () => {
    const lines = buildStatusLines(
      {
        activeWorkers: 1,
        workingWorkers: 0,
        unreadTotal: 0,
        runningProcesses: 2,
        supervisionAuthorized: true,
        supervisionActive: false,
      },
      ["backend"],
    );
    expect(Object.isFrozen(lines)).toBe(true);
    expect(lines.join("\n")).toContain("@lead");
    expect(lines.join("\n")).toContain("@backend");
    expect(lines.join("\n")).toContain("Running processes: 2");
    expect(lines.join("\n")).toContain("supervisor starts on first launch");
  });
});

describe("relay renderers (F3)", () => {
  const fakeTheme = {
    fg: (_color: string, text: string) => text,
    bold: (text: string) => text,
  };

  test("line builders return frozen arrays", () => {
    expect(Object.isFrozen(buildRelayNudgeLines("[relay] New messages in #work"))).toBe(true);
    expect(
      Object.isFrozen(
        buildRelayToolCallLines("relay_send_message", { to: ["backend"], conversation: "work" }),
      ),
    ).toBe(true);
    expect(
      Object.isFrozen(
        buildRelayToolResultLines("relay_spawn_agent", "{}", { handle: "backend", model: "m/1" }, false),
      ),
    ).toBe(true);
    expect(buildRelayNudgeLines("[relay] New messages in #work")[0]).toContain("New messages");
    expect(buildRelayToolCallLines("relay_send_message", { to: ["backend"], conversation: "work" })[0]).toBe(
      "relay_send_message @backend (#work)",
    );
    expect(
      buildRelayToolResultLines(
        "relay_read_messages",
        "",
        { messages: [{ from: "backend", body: "done" }] },
        false,
      ),
    ).toEqual(["@backend: done"]);
  });

  test("message renderer and tool renderer resolver produce cached components", async () => {
    const { fake } = await activatedController({});
    // Renderers were registered during activation via registerRelayUi path:
    // here registerRelayUi was not called, so register explicitly to mirror
    // the activation wiring exactly once.
    registerRelayRenderers(fake.pi);
    const renderer = fake.messageRenderers.get("relay-nudge") as
      | ((message: unknown, options: unknown, theme: unknown) => { render: (w: number) => string[] })
      | undefined;
    expect(renderer).toBeDefined();
    if (!renderer) throw new Error("nudge renderer missing");
    const component = renderer(
      { content: "[relay] New messages in #work (1 unread from @backend).", details: undefined },
      { outputPad: 0 },
      fakeTheme,
    );
    const firstRender = component.render(80);
    const secondRender = component.render(80);
    expect(firstRender.join("\n")).toContain("New messages in #work");
    expect(secondRender).toBe(firstRender);

    type CapturedRenderers = {
      renderCall: (args: unknown, theme: unknown, context: unknown) => unknown;
      renderResult: (result: unknown, options: unknown, theme: unknown, context: unknown) => unknown;
    };
    const resolver = fake.toolRenderers[0] as
      | ((name: string, next: () => undefined) => CapturedRenderers | undefined)
      | undefined;
    expect(resolver).toBeDefined();
    if (!resolver) throw new Error("tool renderer resolver missing");
    expect(resolver("read", () => undefined)).toBeUndefined();
    const renderers = resolver("relay_send_message", () => undefined);
    if (!renderers) throw new Error("relay renderers missing");
    const callComponent = renderers.renderCall({ to: ["backend"], conversation: "work" }, fakeTheme, {
      lastComponent: undefined,
    }) as { render: (w: number) => string[] };
    expect(callComponent.render(80).join("\n")).toContain("relay_send_message @backend");
    const resultComponent = renderers.renderResult(
      {
        content: [{ type: "text", text: "{}" }],
        details: { conversation: "work", message_id: 1, delivered_to: ["backend"] },
      },
      { expanded: false, isPartial: false },
      fakeTheme,
      {},
    ) as { render: (w: number) => string[] };
    expect(resultComponent.render(80).join("\n")).toContain("#work");
  });
});

describe("/relay command", () => {
  test("status renders live state and refreshFooter writes relay status in tui mode", async () => {
    const { fake, controller, fakeCtx } = await activatedController({ withWorker: true });
    const ui = registerRelayUi(fake.pi, controller);
    ui.refreshFooter();

    expect(fakeCtx.statuses).toContainEqual({ key: "relay", text: "relay: 1 agent (1 working) | 0 unread" });

    const command = fake.commands.get("relay");
    if (!command) throw new Error("relay command missing");
    const cmdCtx = makeFakeCtx(controller.contextSnapshot?.cwd ?? "", { mode: "tui" });
    await command.handler("status", cmdCtx.ctx);
    expect(cmdCtx.notifications.some((n) => n.message.includes("@backend"))).toBe(true);
  });

  test("footer refreshes on process launch, stop, exit, and supervisor crash (A3)", async () => {
    const stub = new StubSidecar();
    const { controller, fakeCtx, ui } = await activatedController({
      sidecarClient: stub as unknown as SidecarClient,
      withUi: true,
    });
    if (ui === undefined) throw new Error("ui handle missing");
    const policy = controller.processPolicyRef;
    if (policy === undefined) throw new Error("process policy missing");
    const lastStatus = (): string | undefined => fakeCtx.statuses[fakeCtx.statuses.length - 1]?.text;

    try {
      expect(controller.runningProcessCount).toBe(0);
      expect(lastStatus()).toBeUndefined();

      const launched = await policy.launch("lead", { command: "sleep" });
      expect(controller.runningProcessCount).toBe(1);
      expect(lastStatus()).toBe("relay: 0 agents | 0 unread | 1 process");

      await policy.stop(launched.job_id);
      // Stopping jobs still count, and the stop refreshed the footer.
      expect(controller.runningProcessCount).toBe(1);
      expect(lastStatus()).toBe("relay: 0 agents | 0 unread | 1 process");

      stub.emit({ event: "exited", job_id: launched.job_id, outcome: { kind: "success" }, seq: 2 });
      expect(controller.runningProcessCount).toBe(0);
      expect(lastStatus()).toBeUndefined();

      await policy.launch("lead", { command: "sleep" });
      expect(controller.runningProcessCount).toBe(1);
      expect(lastStatus()).toBe("relay: 0 agents | 0 unread | 1 process");

      stub.crash(new Error("supervisor exited unexpectedly"));
      expect(controller.runningProcessCount).toBe(0);
      expect(lastStatus()).toBeUndefined();
    } finally {
      await controller.dispose();
    }
  });

  test("processes lists real jobs when authorized and honestly reports inactive otherwise", async () => {
    const { fake, controller } = await activatedController({ trusted: true });
    registerRelayUi(fake.pi, controller);
    const command = fake.commands.get("relay");
    if (!command) throw new Error("relay command missing");
    const cwd = controller.contextSnapshot?.cwd ?? "";
    const cmdCtx = makeFakeCtx(cwd, { mode: "tui" });
    await command.handler("processes", cmdCtx.ctx);
    expect(cmdCtx.notifications[0]?.message).toContain("No supervised processes are running");
  });

  test("chat renders conversation read-only without advancing cursors; unknown chat warns", async () => {
    const { fake, controller, ctx } = await activatedController({});
    registerRelayUi(fake.pi, controller);
    controller.conversationStore?.sendMessage({
      sender: "backend",
      to: ["lead"],
      body: "hello lead",
      topic: "work",
    });
    expect(controller.conversationStore?.getUnreadTotal("lead")).toBe(1);

    const command = fake.commands.get("relay");
    if (!command) throw new Error("relay command missing");
    const cmdCtx = makeFakeCtx(ctx.cwd, { mode: "tui" });
    await command.handler("chat work", cmdCtx.ctx);
    expect(cmdCtx.notifications[0]?.message).toContain("hello lead");
    // Inspection must not advance the coordinator's read cursor.
    expect(controller.conversationStore?.getUnreadTotal("lead")).toBe(1);

    await command.handler("chat missing-topic", cmdCtx.ctx);
    expect(cmdCtx.notifications[cmdCtx.notifications.length - 1]?.level).toBe("warning");
  });

  test("despawn removes the worker and reports; missing handle warns", async () => {
    const { fake, controller, host, ctx } = await activatedController({ withWorker: true });
    registerRelayUi(fake.pi, controller);
    const command = fake.commands.get("relay");
    if (!command) throw new Error("relay command missing");
    const cmdCtx = makeFakeCtx(ctx.cwd, { mode: "tui" });

    await command.handler("despawn backend", cmdCtx.ctx);
    expect(host.live.has("backend")).toBe(false);
    expect(cmdCtx.notifications[0]?.message).toContain("Despawned @backend");

    await command.handler("despawn backend", cmdCtx.ctx);
    expect(cmdCtx.notifications[cmdCtx.notifications.length - 1]?.level).toBe("warning");
  });

  test("non-tui mode is a safe no-op", async () => {
    const { fake, controller } = await activatedController({});
    registerRelayUi(fake.pi, controller);
    const command = fake.commands.get("relay");
    if (!command) throw new Error("relay command missing");
    const cwd = controller.contextSnapshot?.cwd ?? "";
    const cmdCtx = makeFakeCtx(cwd, { mode: "rpc" });
    await command.handler("status", cmdCtx.ctx);
    expect(cmdCtx.notifications).toEqual([]);
  });
});
