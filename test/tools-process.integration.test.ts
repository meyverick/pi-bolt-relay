/**
 * Tool-level integration tests for the five relay_*_process tools
 * through their registered `execute` functions against the real Rust
 * sidecar (binary pinned by scripts/with-supervisor-env.ts), plus the
 * spec's readiness/exit wakeup scenario against a real AgentSession.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import {
  createAgentSessionFromServices,
  createAgentSessionServices,
  ModelRuntime,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { createServer } from "node:net";
import { mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RelayController } from "../src/controller.ts";
import relayExtension from "../src/index.ts";
import { ProcessPolicy, type PendingProcessEvent } from "../src/process-policy.ts";
import { SidecarClient } from "../src/sidecar-client.ts";
import type { RelayWorkerHost } from "../src/tools-relay.ts";
import { resolveWorkerToolsOption } from "../src/workers.ts";
import { cleanupTempDirs, executeTool, makeFakeCtx, makeFakePi, makeTempDir, payloadOf } from "./fakes.ts";

const TEST_TIMEOUT_MS = 60_000;

function fakeHost(): RelayWorkerHost & { live: Map<string, unknown> } {
  const live = new Map<string, { handle: string; role: "worker"; activity: "idle" }>([
    ["qa", { handle: "qa", role: "worker", activity: "idle" }],
    ["backend", { handle: "backend", role: "worker", activity: "idle" }],
  ]);
  return {
    live,
    async spawnAgent(slug: string) {
      return { handle: slug };
    },
    async despawnAgent(handle: string) {
      live.delete(handle);
      return { handle, stopped_agent_jobs: [], transferred_session_jobs: [] };
    },
    listLiveAgents() {
      return [...live.values()];
    },
  } as RelayWorkerHost & { live: Map<string, unknown> };
}

async function setupTools() {
  const project = makeTempDir("pi-bolt-relay-tools-project-");
  mkdirSync(join(project, ".agents", "backend"), { recursive: true });
  writeFileSync(
    join(project, ".agents", "backend", "AGENTS.md"),
    "---\nname: backend\ndescription: Owns backend services.\n---\nBackend body.\n",
    "utf8",
  );
  const fake = makeFakePi({ relay: true });
  const host = fakeHost();
  const controller = new RelayController(fake.pi, { workerHost: host });
  const { ctx } = makeFakeCtx(project, { trusted: true });
  await controller.activate(ctx, "startup");
  return { project, fake, host, controller, ctx };
}

async function waitFor(
  label: string,
  condition: () => boolean | Promise<boolean>,
  timeoutMs = 20_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`timed out waiting for: ${label}`);
}

afterEach(async () => {
  cleanupTempDirs();
});

describe("binary pinning (F21)", () => {
  test("PI_RELAY_SUPERVISOR_BIN is pinned to the freshly built debug binary", () => {
    expect(process.env.PI_RELAY_SUPERVISOR_BIN).toBeDefined();
    expect(process.env.PI_RELAY_SUPERVISOR_BIN).toContain(join("supervisor", "target", "debug"));
  });
});

describe("metadata.tools empty allowlist (F22)", () => {
  test("tools: [] still retains every relay_* tool", () => {
    const resolved = resolveWorkerToolsOption([]);
    expect(resolved).toContain("relay_send_message");
    expect(resolved).toContain("relay_launch_process");
    expect(resolveWorkerToolsOption(["read"])).toContain("read");
    expect(resolveWorkerToolsOption(["+bash"])).toEqual(["+bash"]);
    expect(() => resolveWorkerToolsOption(["read", "+bash"])).toThrowError(/must not mix/);
  });
});

describe("process tools against the real sidecar (F20)", () => {
  test(
    "launch/read/search/input/watch/manage flow through registered execute",
    async () => {
      const { project, fake, controller, ctx } = await setupTools();
      try {
        const dir = project;
        const echoScript = join(dir, "echo.mjs");
        writeFileSync(
          echoScript,
          [
            'console.log("ready");',
            "process.stdin.setEncoding('utf8');",
            "let buf = '';",
            "process.stdin.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); console.log('got:' + line); } });",
            "setInterval(() => {}, 1000);",
            "",
          ].join("\n"),
          "utf8",
        );

        const launchedResult = await executeTool(
          fake,
          "relay_launch_process",
          { command: process.execPath, args: [echoScript], lifetime: "session" },
          ctx,
        );
        expect(launchedResult.isError).toBeUndefined();
        const launched = payloadOf(launchedResult);
        const jobId = String(launched.job_id);
        expect(jobId).toMatch(/^job-/);
        expect(launched.owner).toBe("lead");

        const sent = await executeTool(
          fake,
          "relay_send_process_input",
          { job_id: jobId, kind: "line", data: "hello-tools" },
          ctx,
        );
        expect(payloadOf(sent).status).toBe("ok");

        let combined = "";
        await waitFor("echo reply via tool read", async () => {
          const read = await executeTool(fake, "relay_read_process", { job_id: jobId, mode: "cursor" }, ctx);
          combined += String(payloadOf(read).text ?? "");
          return combined.includes("got:hello-tools");
        });
        expect(
          JSON.stringify(
            payloadOf(await executeTool(fake, "relay_read_process", { job_id: jobId, mode: "cursor" }, ctx)),
          ),
        ).not.toContain("bytes_b64");

        const watched = await executeTool(
          fake,
          "relay_watch_process",
          { job_id: jobId, action: "add", watch: { condition: { kind: "terminal" }, recurrence: "once" } },
          ctx,
        );
        const watchId = String(payloadOf(watched).watch_id);
        expect(watchId).toMatch(/^watch-/);

        const listedWatches = payloadOf(
          await executeTool(fake, "relay_watch_process", { job_id: jobId, action: "list" }, ctx),
        );
        const watches = listedWatches.watches as Record<string, unknown>[];
        expect(watches.some((w) => w.watch_id === watchId)).toBe(true);

        const outputWatch = await executeTool(
          fake,
          "relay_watch_process",
          {
            job_id: jobId,
            action: "add",
            watch: { condition: { kind: "output", query: "got:" }, recurrence: "once" },
          },
          ctx,
        );
        expect(payloadOf(outputWatch).watch_id).toBeDefined();

        const managed = payloadOf(await executeTool(fake, "relay_manage_process", { action: "list" }, ctx));
        const jobs = managed.jobs as Record<string, unknown>[];
        expect(jobs.some((j) => j.job_id === jobId && j.owner === "lead")).toBe(true);

        const status = payloadOf(
          await executeTool(fake, "relay_manage_process", { action: "status", job_id: jobId }, ctx),
        );
        expect(status.state).toBe("running");
        expect(status.owner).toBe("lead");

        const transferred = payloadOf(
          await executeTool(
            fake,
            "relay_manage_process",
            { action: "transfer", job_id: jobId, to_handle: "@qa" },
            ctx,
          ),
        );
        expect(transferred.owner).toBe("qa");

        const stopped = payloadOf(
          await executeTool(fake, "relay_manage_process", { action: "stop", job_id: jobId }, ctx),
        );
        expect(stopped.job_id).toBe(jobId);
        await waitFor("job exited after stop", async () => {
          const after = payloadOf(
            await executeTool(fake, "relay_manage_process", { action: "status", job_id: jobId }, ctx),
          );
          return after.state === "exited";
        });
      } finally {
        await controller.dispose();
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "PTY via tools: snapshot, keys, and default-stream cursor read (F11/F13)",
    async () => {
      const { project, fake, controller, ctx } = await setupTools();
      try {
        const script = join(project, "menu.mjs");
        writeFileSync(
          script,
          [
            "process.stdout.write('1. One\\n2. Two\\n');",
            "let downs = 0;",
            "process.stdin.on('data', (d) => {",
            "  const s = d.toString();",
            "  downs += (s.match(/\\x1b\\[B/g) || []).length;",
            "  if (s.includes('\\r') || s.includes('\\n')) { process.stdout.write('COUNT=' + downs + '\\n'); process.exit(0); }",
            "});",
            "setInterval(() => {}, 1000);",
            "",
          ].join("\n"),
          "utf8",
        );
        const launched = payloadOf(
          await executeTool(
            fake,
            "relay_launch_process",
            { command: process.execPath, args: [script], mode: "pty", cols: 40, rows: 10 },
            ctx,
          ),
        );
        const jobId = String(launched.job_id);

        let screen = "";
        await waitFor("menu in snapshot", async () => {
          const snap = payloadOf(
            await executeTool(fake, "relay_read_process", { job_id: jobId, mode: "screen" }, ctx),
          );
          screen = String(snap.text ?? "");
          return screen.includes("1. One");
        });
        expect(screen).toContain("2. Two");

        const down = payloadOf(
          await executeTool(
            fake,
            "relay_send_process_input",
            { job_id: jobId, kind: "key", data: "Down" },
            ctx,
          ),
        );
        expect(down.status).toBe("ok");
        const enter = payloadOf(
          await executeTool(
            fake,
            "relay_send_process_input",
            { job_id: jobId, kind: "key", data: "Enter" },
            ctx,
          ),
        );
        expect(enter.status).toBe("ok");

        let merged = "";
        await waitFor("COUNT=1 via default-stream cursor read", async () => {
          const read = await executeTool(fake, "relay_read_process", { job_id: jobId, mode: "cursor" }, ctx);
          const payload = payloadOf(read);
          expect(JSON.stringify(payload)).not.toContain("bytes_b64");
          merged += String(payload.text ?? "");
          return merged.includes("COUNT=1");
        });
      } finally {
        await controller.dispose();
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "tail returns the actual tail window ending at stream end (F12) and env merges (F15) and cwd resolves (F16)",
    async () => {
      const { project, fake, controller, ctx } = await setupTools();
      try {
        mkdirSync(join(project, "sub"), { recursive: true });
        const writer = join(project, "writer.mjs");
        // Synchronous fd writes: Bun's async stdout can reorder a large
        // write behind a later console.log (marker at 65537 under Bun,
        // at the true end under Node) — writeSync(1, ...) is ordered.
        writeFileSync(
          writer,
          [
            'import { writeSync } from "node:fs";',
            "writeSync(1, 'x'.repeat(300000));",
            "writeSync(1, '\\nENDMARKER\\n');",
            "",
          ].join("\n"),
          "utf8",
        );
        const launched = payloadOf(
          await executeTool(
            fake,
            "relay_launch_process",
            { command: process.execPath, args: [writer], cwd: "sub", env: { FOO: "from-env" } },
            ctx,
          ),
        );
        const jobId = String(launched.job_id);
        await waitFor("writer exited", async () => {
          const status = payloadOf(
            await executeTool(fake, "relay_manage_process", { action: "status", job_id: jobId }, ctx),
          );
          return status.state === "exited";
        });

        const tail = payloadOf(
          await executeTool(
            fake,
            "relay_read_process",
            { job_id: jobId, mode: "tail", max_bytes: 100_000 },
            ctx,
          ),
        );
        const text = String(tail.text ?? "");
        expect(text.length).toBe(100_000);
        expect(Number(tail.end)).toBeGreaterThanOrEqual(300_000);
        expect(Number(tail.start)).toBe(Number(tail.end) - 100_000);
        expect(text.endsWith("ENDMARKER\n")).toBe(true);
        expect(Number(tail.end)).toBe(Number(tail.written));

        const envJob = payloadOf(
          await executeTool(
            fake,
            "relay_launch_process",
            {
              command: process.execPath,
              args: [
                "-e",
                "console.log('FOO=' + (process.env.FOO ?? 'missing')); console.log('PATH=' + (process.env.PATH ? 'present' : 'missing')); console.log('CWD=' + process.cwd());",
              ],
              cwd: "sub",
              env: { FOO: "from-env" },
            },
            ctx,
          ),
        );
        const envJobId = String(envJob.job_id);
        let envOut = "";
        await waitFor("env job output", async () => {
          const read = await executeTool(
            fake,
            "relay_read_process",
            { job_id: envJobId, mode: "cursor" },
            ctx,
          );
          envOut += String(payloadOf(read).text ?? "");
          return envOut.includes("FOO=from-env");
        });
        expect(envOut).toContain("PATH=present");
        expect(envOut).toContain(`CWD=${realpathSync(join(project, "sub"))}`);
      } finally {
        await controller.dispose();
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "file-watch authorization (F17) and silent notify mode (F14) through tools",
    async () => {
      const { project, fake, controller, ctx } = await setupTools();
      try {
        const echoScript = join(project, "echo.mjs");
        writeFileSync(echoScript, "setInterval(() => {}, 1000);\n", "utf8");
        const launched = payloadOf(
          await executeTool(
            fake,
            "relay_launch_process",
            { command: process.execPath, args: [echoScript] },
            ctx,
          ),
        );
        const jobId = String(launched.job_id);

        const denied = await executeTool(
          fake,
          "relay_watch_process",
          {
            job_id: jobId,
            action: "add",
            watch: { condition: { kind: "file", path: "/etc/hosts", change: "modified" } },
          },
          ctx,
        );
        expect(denied.isError).toBe(true);
        expect(String(payloadOf(denied).error)).toContain("outside the project root");

        const watchedFile = join(project, "watched.txt");
        writeFileSync(watchedFile, "one\n", "utf8");
        const allowed = await executeTool(
          fake,
          "relay_watch_process",
          {
            job_id: jobId,
            action: "add",
            watch: {
              condition: { kind: "file", path: "watched.txt", change: "modified" },
              recurrence: "once",
            },
          },
          ctx,
        );
        expect(allowed.isError).toBeUndefined();

        const wakesBefore = fake.sentMessages.length;
        let writeCount = 0;
        await waitFor("file watch wakeup delivered", () => {
          if (fake.sentMessages.length > wakesBefore) return true;
          writeCount += 1;
          writeFileSync(watchedFile, `two-${writeCount}\n`, "utf8");
          return false;
        });

        const silent = payloadOf(
          await executeTool(
            fake,
            "relay_launch_process",
            {
              command: process.execPath,
              args: ["-e", "console.log('silent-job')"],
              notify_mode: "silent",
            },
            ctx,
          ),
        );
        const silentId = String(silent.job_id);
        await waitFor("silent job exited", async () => {
          const status = payloadOf(
            await executeTool(fake, "relay_manage_process", { action: "status", job_id: silentId }, ctx),
          );
          return status.state === "exited";
        });
        await new Promise((resolve) => setTimeout(resolve, 300));
        const policy = controller.processPolicyRef;
        expect(policy?.pendingCount("lead") ?? 0).toBe(0);
      } finally {
        await controller.dispose();
      }
    },
    TEST_TIMEOUT_MS,
  );
});

describe("real-SDK readiness scenario (spec): HTTP ready wake, then distinct exit wake, no polling", () => {
  test(
    "worker-launched server: one readiness wakeup and one failure-exit wakeup reach the worker session",
    async () => {
      const project = makeTempDir("pi-bolt-relay-scenario-project-");
      const agentDir = makeTempDir("pi-bolt-relay-scenario-agent-");
      const sessionDir = makeTempDir("pi-bolt-relay-scenario-sessions-");
      const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
      process.env.PI_CODING_AGENT_DIR = agentDir;
      const restoreEnv = (): void => {
        if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      };

      mkdirSync(agentDir, { recursive: true });
      writeFileSync(
        join(agentDir, "auth.json"),
        JSON.stringify({
          "faux-coord": { type: "api_key", key: "coord-key" },
          "faux-worker": { type: "api_key", key: "worker-key" },
        }),
        "utf8",
      );
      writeFileSync(
        join(agentDir, "models.json"),
        JSON.stringify({
          providers: {
            "faux-coord": {
              baseUrl: "http://localhost:0",
              api: "faux-coord-api",
              models: [{ id: "faux-1", reasoning: false }],
            },
            "faux-worker": {
              baseUrl: "http://localhost:0",
              api: "faux-worker-api",
              models: [{ id: "faux-1", reasoning: false }],
            },
          },
        }),
        "utf8",
      );
      writeFileSync(
        join(agentDir, "settings.json"),
        JSON.stringify({ defaultProjectTrust: "always" }),
        "utf8",
      );

      const port = await new Promise<number>((resolvePort, rejectPort) => {
        const server = createServer();
        server.on("error", rejectPort);
        server.listen(0, "127.0.0.1", () => {
          const address = server.address();
          const found = typeof address === "object" && address !== null ? address.port : 0;
          server.close(() => resolvePort(found));
        });
      });
      expect(port).toBeGreaterThan(0);

      const serverScript = join(project, "server.mjs");
      writeFileSync(
        serverScript,
        [
          'import { createServer } from "node:http";',
          `const server = createServer((req, res) => { res.end("ok"); });`,
          `server.listen(${port}, "127.0.0.1", () => { setTimeout(() => process.exit(3), 1500); });`,
          "",
        ].join("\n"),
        "utf8",
      );

      const backendDir = join(project, ".agents", "backend");
      mkdirSync(backendDir, { recursive: true });
      writeFileSync(
        join(backendDir, "AGENTS.md"),
        "---\nname: backend\ndescription: Owns backend services.\nmetadata:\n  model: faux-worker/faux-1\n  thinking: off\n---\nBackend body.\n",
        "utf8",
      );

      const coordFaux = registerFauxProvider({
        api: "faux-coord-api",
        provider: "faux-coord",
        models: [{ id: "faux-1", reasoning: false }],
      });
      const workerFaux = registerFauxProvider({
        api: "faux-worker-api",
        provider: "faux-worker",
        models: [{ id: "faux-1", reasoning: false }],
      });
      coordFaux.setResponses([
        fauxAssistantMessage([fauxToolCall("relay_spawn_agent", { slug: "backend" })]),
        fauxAssistantMessage([
          fauxToolCall("relay_send_message", {
            conversation: "work",
            to: ["backend"],
            body: "launch the server with a readiness watch and report back by yielding",
          }),
        ]),
        fauxAssistantMessage("dispatched"),
      ]);
      workerFaux.setResponses([
        fauxAssistantMessage([
          fauxToolCall("relay_launch_process", {
            command: process.execPath,
            args: [serverScript],
            lifetime: "session",
            watches: [
              {
                condition: { kind: "http", url: `http://127.0.0.1:${port}/`, deadline_ms: 10_000 },
                recurrence: "once",
              },
            ],
          }),
        ]),
        fauxAssistantMessage("launched"),
        fauxAssistantMessage("ready noted"),
        fauxAssistantMessage("exit noted"),
      ]);

      const coordRuntime = await ModelRuntime.create({
        authPath: join(agentDir, "auth.json"),
        modelsPath: join(agentDir, "models.json"),
      });
      const services = await createAgentSessionServices({
        cwd: project,
        agentDir,
        modelRuntime: coordRuntime,
        extensionFlagValues: new Map([["relay", true]]),
        resourceLoaderOptions: {
          extensionFactories: [relayExtension],
          noPromptTemplates: true,
          noThemes: true,
        },
      });
      const sessionManager = SessionManager.create(project, sessionDir);
      const { session } = await createAgentSessionFromServices({
        services,
        sessionManager,
        model: coordRuntime.getModel("faux-coord", "faux-1"),
      });
      await session.bindExtensions({});

      try {
        await session.prompt("start the server scenario");
        await waitFor(
          "both queues drained after readiness + exit wakes",
          () =>
            coordFaux.getPendingResponseCount() === 0 &&
            workerFaux.getPendingResponseCount() === 0 &&
            workerFaux.state.callCount >= 4,
        );
        await session.waitForIdle();
        await new Promise((resolve) => setTimeout(resolve, 400));

        expect(coordFaux.state.callCount).toBe(3);
        expect(workerFaux.state.callCount).toBe(4);

        const coordinatorFile = sessionManager.getSessionFile() as string;
        const workerFiles = readdirSync(sessionDir).filter(
          (name) => name.endsWith(".jsonl") && join(sessionDir, name) !== coordinatorFile,
        );
        expect(workerFiles).toHaveLength(1);
        const entries = readFileSync(join(sessionDir, workerFiles[0] as string), "utf8")
          .split("\n")
          .filter((line) => line.trim().length > 0)
          .map((line) => JSON.parse(line) as Record<string, unknown>);
        const nudges = entries.filter((entry) => entry.type === "custom_message");
        // chat task wake + readiness wake + exit wake
        expect(nudges).toHaveLength(3);
        const nudgeText = nudges.map((n) => JSON.stringify(n)).join("\n");
        expect(nudgeText).toContain("ready");
        expect(nudgeText).toContain("exited");
      } finally {
        try {
          await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
        } catch {
          // dispose below still runs
        }
        session.dispose();
        coordFaux.unregister();
        workerFaux.unregister();
        restoreEnv();
      }
    },
    TEST_TIMEOUT_MS,
  );
});

function makeRealPolicy() {
  const routed: PendingProcessEvent[] = [];
  const client = new SidecarClient({ env: process.env });
  const policy = new ProcessPolicy({
    client,
    foregroundHandle: "lead",
    isAuthorized: () => true,
    isLiveParticipant: (handle) => handle === "lead" || handle === "qa" || handle === "backend",
    onProcessEvent: (item) => {
      routed.push(item);
    },
  });
  return { policy, routed };
}

function busyWait(ms: number): number {
  const end = Date.now() + ms;
  let spins = 0;
  while (Date.now() < end) spins += 1;
  return spins;
}

describe("early sidecar events against the real sidecar (A4)", () => {
  test(
    "(a) busy host: fast-exit launches still route exited to the owner and leave no stuck running jobs",
    async () => {
      const project = makeTempDir("pi-bolt-relay-a4-project-");
      const sleeper = join(project, "sleeper.mjs");
      writeFileSync(sleeper, "setInterval(() => {}, 1000);\n", "utf8");
      const { policy, routed } = makeRealPolicy();
      try {
        // Warm the sidecar (hello) with a long-running job.
        const warm = await policy.launch("lead", { command: process.execPath, args: [sleeper] });
        const launchedIds: string[] = [];
        for (let i = 0; i < 12; i += 1) {
          const pending = policy.launch("qa", { command: "true" });
          // Let the request reach the sidecar, then block the host event
          // loop so reply/event lines queue in the pipe (lead repro a).
          await new Promise<void>((resolve) => setImmediate(() => resolve()));
          expect(busyWait(60)).toBeGreaterThan(0);
          const launched = await pending;
          launchedIds.push(launched.job_id);
        }
        await waitFor("qa routed exited for every fast-exit job", () => {
          const exits = routed.filter(
            (r) =>
              r.agent === "qa" &&
              r.details.event === "exited" &&
              launchedIds.includes(String(r.details.job_id)),
          );
          return exits.length === 12;
        });
        for (const jobId of launchedIds) {
          expect(policy.getJob(jobId)?.state).toBe("exited");
        }
        // Only the warm sleeper remains running.
        expect(policy.runningProcessCount()).toBe(1);
        await policy.stop(warm.job_id);
        await waitFor("warm job exited", () => policy.runningProcessCount() === 0);
      } finally {
        await policy.dispose();
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "(b) watch_add output hit that already happened routes to the watcher, not the job owner",
    async () => {
      const project = makeTempDir("pi-bolt-relay-a4-project-");
      const script = join(project, "ready.mjs");
      writeFileSync(script, 'console.log("ready");\nsetInterval(() => {}, 1000);\n', "utf8");
      const { policy, routed } = makeRealPolicy();
      try {
        const launched = await policy.launch("lead", { command: process.execPath, args: [script] });
        const jobId = launched.job_id;
        await waitFor("ready printed", async () => {
          const read = await policy.readProcess("lead", jobId, { mode: "cursor" });
          return String(read.text ?? "").includes("ready");
        });
        const added = await policy.watchAdd("qa", jobId, { condition: { kind: "output", query: "ready" } });
        expect(added.watch_id).toMatch(/^watch-/);
        await waitFor("qa watch_triggered routed", () =>
          routed.some((r) => r.agent === "qa" && r.details.event === "watch_triggered"),
        );
        expect(routed.some((r) => r.agent === "lead" && r.details.event === "watch_triggered")).toBe(false);
        await policy.stop(jobId);
      } finally {
        await policy.dispose();
      }
    },
    TEST_TIMEOUT_MS,
  );
});
