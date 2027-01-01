/**
 * Smoke verification for the built dist entrypoint against a fake host.
 *
 * 1. Dormant: without `--relay` the factory registers only the flag,
 *    capabilities, and listeners; session_start exposes zero tools and
 *    writes nothing.
 * 2. Relay activation: with `--relay` in a trusted project with a
 *    backend persona, session_start registers the nine relay_* tools,
 *    records the lead persona entry, writes no relay files into the
 *    project (packaged resources are used in memory), lists the
 *    backend specialist without leaking its body, and refuses to
 *    message it before spawn.
 * 3. Real worker spawn: relay_spawn_agent creates a real in-process SDK
 *    worker session (faux provider via temp agentDir models/auth), the
 *    worker wakes on the coordinator message and reads it, and despawn
 *    leaves no live agents behind.
 * 4. Supervised launch: relay_launch_process against the real Rust
 *    sidecar binary (built by the build/test lanes), cursor read, list,
 *    and stop through relay_manage_process.
 *
 * Exits non-zero on the first failed assertion.
 */
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

type ToolDef = {
  name: string;
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal: undefined,
    onUpdate: undefined,
    ctx: unknown,
  ) => Promise<{ content: { type: string; text: string }[]; isError?: boolean }>;
};

type Handler = (...args: unknown[]) => unknown;

function fail(message: string): never {
  console.error(`SMOKE FAIL: ${message}`);
  process.exit(1);
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) fail(message);
}

const packageRoot = join(import.meta.dir, "..");
const distEntry = join(packageRoot, "dist", "index.js");
if (!existsSync(distEntry)) {
  fail(`built entrypoint missing at ${distEntry}; run bun run build first`);
}

const mod = (await import(pathToFileURL(distEntry).href)) as { default: (pi: unknown) => void };
if (typeof mod.default !== "function") fail("dist entrypoint has no default factory export");

function makeFakePi(flagValues: Record<string, boolean> = {}) {
  const tools = new Map<string, ToolDef>();
  const handlers = new Map<string, Handler[]>();
  const flags: string[] = [];
  const capabilities: Record<string, unknown>[] = [];
  const appended: { customType: string; data?: unknown }[] = [];
  const commands = new Map<string, unknown>();
  const pi = {
    registerFlag(name: string): void {
      flags.push(name);
    },
    getFlag(name: string): boolean | undefined {
      return flagValues[name];
    },
    registerCapabilities(caps: Record<string, unknown>): void {
      capabilities.push(caps);
    },
    registerTool(tool: ToolDef): void {
      tools.set(tool.name, tool);
    },
    registerCommand(name: string): void {
      commands.set(name, true);
    },
    registerMessageRenderer(): void {
      // no-op fake
    },
    registerToolRenderer(): void {
      // no-op fake
    },
    on(event: string, handler: Handler): () => void {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => undefined;
    },
    appendEntry(customType: string, data?: unknown): void {
      appended.push({ customType, data });
    },
    sendMessage(): void {
      // no-op fake
    },
  };
  return { pi, tools, handlers, flags, capabilities, appended, commands };
}

function makeCtx(cwd: string, trusted: boolean) {
  return {
    cwd,
    mode: "tui",
    hasUI: true,
    ui: {
      notify(): void {
        // no-op fake
      },
      setStatus(): void {
        // no-op fake
      },
    },
    isProjectTrusted: () => trusted,
    isIdle: () => true,
    shutdown(): void {
      // no-op fake
    },
    sessionManager: {
      getBranch: () => [],
      getSessionFile: () => join(cwd, "session.jsonl"),
      getSessionDir: () => join(cwd, "sessions"),
    },
  };
}

async function fireSessionStart(fake: ReturnType<typeof makeFakePi>, ctx: unknown): Promise<void> {
  for (const handler of fake.handlers.get("session_start") ?? []) {
    await handler({ type: "session_start", reason: "startup" }, ctx);
  }
}

async function callTool(
  fake: ReturnType<typeof makeFakePi>,
  name: string,
  params: Record<string, unknown>,
  ctx: unknown,
): Promise<{ payload: Record<string, unknown>; isError?: boolean }> {
  const tool = fake.tools.get(name);
  assert(tool, `${name} is not registered`);
  const result = await tool.execute("smoke-1", params, undefined, undefined, ctx);
  const text = result.content[0]?.text ?? "";
  return { payload: JSON.parse(text) as Record<string, unknown>, isError: result.isError };
}

const root = mkdtempSync(join(tmpdir(), "pi-bolt-relay-smoke-"));
try {
  // Phase 1: dormant without --relay.
  {
    const project = join(root, "dormant");
    mkdirSync(join(project, ".agents", "backend"), { recursive: true });
    writeFileSync(
      join(project, ".agents", "backend", "AGENTS.md"),
      "---\nname: backend\ndescription: Owns backend services.\n---\nBACKEND_PRIVATE_BODY\n",
      "utf8",
    );
    const fake = makeFakePi();
    mod.default(fake.pi);
    assert(fake.flags.includes("relay"), "factory must register the relay flag");
    assert(
      fake.capabilities.some((c) => c.messagesReadOnly === true),
      "factory must declare messagesReadOnly capability",
    );
    assert(fake.tools.size === 0, "factory must not register tools before activation");
    await fireSessionStart(fake, makeCtx(project, true));
    assert(fake.tools.size === 0, "dormant session must expose zero relay tools");
    assert(fake.appended.length === 0, "dormant session must not append persona entries");
    assert(!existsSync(join(project, ".agents", "RELAY-AGENTS.md")), "dormant session must write nothing");
    console.log("smoke: dormant phase OK (flag + capabilities only, zero tools, zero writes)");
  }

  // Phase 2: relay activation in a trusted project.
  {
    const project = join(root, "relay");
    mkdirSync(join(project, ".agents", "backend"), { recursive: true });
    writeFileSync(
      join(project, ".agents", "backend", "AGENTS.md"),
      "---\nname: backend\ndescription: Owns backend services.\nmetadata:\n  model: faux-worker/faux-1\n  thinking: off\n---\nBACKEND_PRIVATE_BODY\n",
      "utf8",
    );
    const fake = makeFakePi({ relay: true });
    mod.default(fake.pi);
    const ctx = makeCtx(project, true);
    await fireSessionStart(fake, ctx);

    const expected = [
      "relay_despawn_agent",
      "relay_get_agent_profile",
      "relay_launch_process",
      "relay_list_agents",
      "relay_list_conversations",
      "relay_list_live_agents",
      "relay_manage_process",
      "relay_read_action_log",
      "relay_read_messages",
      "relay_read_process",
      "relay_send_message",
      "relay_send_process_input",
      "relay_spawn_agent",
      "relay_watch_process",
    ];
    assert(
      JSON.stringify([...fake.tools.keys()].sort()) === JSON.stringify(expected),
      `relay activation must register exactly the fourteen tools (9 coordination + 5 process) (got ${[...fake.tools.keys()].join(", ")})`,
    );
    assert(
      fake.appended.some((a) => a.customType === "pi-bolt-relay.persona"),
      "activation must record the lead persona entry",
    );
    assert(
      !existsSync(join(project, ".agents", "RELAY-AGENTS.md")),
      "trusted activation must write no RELAY-AGENTS.md into the project",
    );
    assert(
      !existsSync(join(project, ".agents", "lead")),
      "trusted activation must write no lead skills into the project",
    );

    const listed = await callTool(fake, "relay_list_agents", {}, ctx);
    const listedText = JSON.stringify(listed.payload);
    assert(listedText.includes('"backend"'), "relay_list_agents must include the backend specialist");
    assert(!listedText.includes("BACKEND_PRIVATE_BODY"), "relay_list_agents must not leak persona bodies");

    const profile = await callTool(fake, "relay_get_agent_profile", { slug: "backend" }, ctx);
    assert(!JSON.stringify(profile.payload).includes("BACKEND_PRIVATE_BODY"), "profile must not leak bodies");

    const offline = await callTool(
      fake,
      "relay_send_message",
      { conversation: "work", to: ["backend"], body: "hello" },
      ctx,
    );
    assert(offline.isError === true, "messaging an unspawned specialist must fail");
    assert(
      String(offline.payload.error).includes("spawn it first"),
      "offline send error must explain the specialist must be spawned first",
    );

    assert(fake.commands.has("relay"), "activation must register the /relay command");

    const contextFiles = [{ path: "global/AGENTS.md", content: "GLOBAL" }];
    for (const handler of fake.handlers.get("before_agent_start") ?? []) {
      await handler({ messageType: "user", systemPromptOptions: { contextFiles } }, ctx);
    }
    const stackedRelay = contextFiles.find((f) => f.path === "pi-bolt-relay:resources/RELAY-AGENTS.md");
    assert(
      stackedRelay?.content.includes("relay_send_message"),
      "stacked packaged relay instructions must document relay tools",
    );
    const stackedPersona = contextFiles.find((f) => f.path === "pi-bolt-relay:personas/lead/AGENTS.md");
    assert(stackedPersona?.content.includes("Team Lead"), "stacked packaged lead persona must be used");
    console.log(
      "smoke: relay activation phase OK (14 tools, persona recorded, roster private, /relay registered)",
    );

    // Phase 3: real in-process worker spawn against the faux provider.
    const agentDir = join(root, "agent");
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(
      join(agentDir, "auth.json"),
      JSON.stringify({ "faux-worker": { type: "api_key", key: "faux-key" } }),
      "utf8",
    );
    writeFileSync(
      join(agentDir, "models.json"),
      JSON.stringify({
        providers: {
          "faux-worker": {
            baseUrl: "http://localhost:0",
            api: "faux-worker-api",
            models: [{ id: "faux-1", reasoning: false }],
          },
        },
      }),
      "utf8",
    );
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    const faux = registerFauxProvider({
      api: "faux-worker-api",
      provider: "faux-worker",
      models: [{ id: "faux-1", reasoning: false }],
    });
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("relay_read_messages", { conversation: "work" })]),
      fauxAssistantMessage("worker done"),
    ]);
    try {
      const spawn = await callTool(fake, "relay_spawn_agent", { slug: "backend" }, ctx);
      assert(
        spawn.isError !== true,
        `spawn must succeed against the faux provider (got ${JSON.stringify(spawn.payload)})`,
      );
      assert(spawn.payload.handle === "backend", "spawn result must name the backend handle");

      const sent = await callTool(
        fake,
        "relay_send_message",
        { conversation: "work", to: ["backend"], body: "smoke task" },
        ctx,
      );
      assert(sent.isError !== true, "coordinator must be able to message the spawned worker");

      const deadline = Date.now() + 20_000;
      while (faux.getPendingResponseCount() > 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert(faux.getPendingResponseCount() === 0, "worker must wake and consume its scripted responses");

      const sessionFile = spawn.payload.sessionFile;
      assert(
        typeof sessionFile === "string" && existsSync(sessionFile),
        "worker must persist a linked session file",
      );
      const header = JSON.parse(readFileSync(sessionFile, "utf8").split("\n")[0] as string) as Record<
        string,
        unknown
      >;
      assert(
        header.parentSession === join(project, "session.jsonl"),
        "worker session header must link to the coordinator session file",
      );

      const despawned = await callTool(fake, "relay_despawn_agent", { handle: "backend" }, ctx);
      assert(despawned.isError !== true, "despawn must succeed");
      const live = await callTool(fake, "relay_list_live_agents", {}, ctx);
      const liveAgents = live.payload.agents as { handle: string }[];
      assert(
        JSON.stringify(liveAgents.map((a) => a.handle)) === JSON.stringify(["lead"]),
        "despawn must leave no live workers behind",
      );
      console.log("smoke: real worker spawn phase OK (linked session, wake+read, clean despawn)");
    } finally {
      faux.unregister();
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    }

    // Phase 4: one supervised launch through the real process tools + sidecar.
    // Pin the freshly built debug binary so a stale release build can never
    // silently stand in (lookup otherwise prefers release).
    const pinnedBinary = join(
      packageRoot,
      "supervisor",
      "target",
      "debug",
      process.platform === "win32" ? "pi-bolt-relay-supervisor.exe" : "pi-bolt-relay-supervisor",
    );
    assert(
      existsSync(pinnedBinary),
      `freshly built supervisor missing at ${pinnedBinary}; run bun run build first`,
    );
    process.env.PI_RELAY_SUPERVISOR_BIN = pinnedBinary;
    const launched = await callTool(
      fake,
      "relay_launch_process",
      { command: "node", args: ["-e", "console.log('smoke-job')"] },
      ctx,
    );
    assert(
      launched.isError !== true,
      `supervised launch must succeed against the real sidecar (got ${JSON.stringify(launched.payload)})`,
    );
    const jobId = String(launched.payload.job_id ?? "");
    assert(jobId.startsWith("job-"), "supervised launch must return a job id");

    let output = "";
    const deadline = Date.now() + 15_000;
    while (!output.includes("smoke-job") && Date.now() < deadline) {
      const read = await callTool(fake, "relay_read_process", { job_id: jobId, mode: "cursor" }, ctx);
      output += String(read.payload.text ?? "");
      if (!output.includes("smoke-job")) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    assert(output.includes("smoke-job"), "supervised job output must contain the smoke marker");

    const managedList = await callTool(fake, "relay_manage_process", { action: "list" }, ctx);
    const jobs = managedList.payload.jobs as { job_id: string }[];
    assert(
      jobs.some((job) => job.job_id === jobId),
      "relay_manage_process list must include the smoke job",
    );

    const stopped = await callTool(fake, "relay_manage_process", { action: "stop", job_id: jobId }, ctx);
    assert(stopped.isError !== true, "supervised stop must succeed");
    console.log("smoke: supervised launch phase OK (launch, cursor read, list, stop)");

    // Shut the session down so workers and the sidecar dispose instead of
    // holding this smoke process open.
    for (const handler of fake.handlers.get("session_shutdown") ?? []) {
      await handler({ type: "session_shutdown", reason: "quit" }, ctx);
    }
  }

  console.log("smoke: OK");
} finally {
  rmSync(root, { recursive: true, force: true });
}
