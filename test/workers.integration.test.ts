/**
 * Real-SDK integration tests: actual `createAgentSession`,
 * `DefaultResourceLoader`, and `SessionManager` from
 * @earendil-works/pi-coding-agent 1.10.0 driven by faux model providers
 * (registered in pi-ai's compat api registry; provider/model config and
 * credentials supplied through temp agentDir models.json/auth.json, the
 * same files the CLI loads). No network, no fake agents.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import {
  createAgentSessionFromServices,
  createAgentSessionServices,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ActionLogStore } from "../src/action-log.ts";
import { ConversationStore } from "../src/conversations.ts";
import { RelayController } from "../src/controller.ts";
import relayExtension from "../src/index.ts";
import { WorkerManager, type RelayWorkerBundle, type SdkModule } from "../src/workers.ts";
import { cleanupTempDirs, executeTool, makeFakeCtx, makeFakePi, makeTempDir, payloadOf } from "./fakes.ts";

const TEST_TIMEOUT_MS = 60_000;

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function writeFauxAgentDir(agentDir: string, providers: readonly { id: string; api: string }[]): void {
  mkdirSync(agentDir, { recursive: true });
  const auth: Record<string, unknown> = {};
  const modelsProviders: Record<string, unknown> = {};
  for (const provider of providers) {
    auth[provider.id] = { type: "api_key", key: `${provider.id}-key` };
    modelsProviders[provider.id] = {
      baseUrl: "http://localhost:0",
      api: provider.api,
      models: [{ id: "faux-1", reasoning: false }],
    };
  }
  writeJson(join(agentDir, "auth.json"), auth);
  writeJson(join(agentDir, "models.json"), { providers: modelsProviders });
  writeJson(join(agentDir, "settings.json"), { defaultProjectTrust: "always" });
}

function writePersona(project: string, slug: string, metadataLines: readonly string[], body: string): void {
  const dir = join(project, ".agents", slug);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "AGENTS.md"),
    [
      "---",
      `name: ${slug}`,
      `description: Owns ${slug} work.`,
      "metadata:",
      ...metadataLines,
      "---",
      "",
      body,
      "",
    ].join("\n"),
    "utf8",
  );
}

async function waitForCondition(label: string, condition: () => boolean, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`timed out waiting for: ${label}`);
}

function readJsonLines(path: string): Record<string, unknown>[] {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function toolResultPayload(sessionFile: string, toolName: string): Record<string, unknown> | undefined {
  let found: Record<string, unknown> | undefined;
  for (const entry of readJsonLines(sessionFile)) {
    const message = entry.message as
      | { role?: string; toolName?: string; content?: { type?: string; text?: string }[] }
      | undefined;
    if (message?.role === "toolResult" && message.toolName === toolName) {
      const text = message.content?.[0]?.text;
      if (text) found = JSON.parse(text) as Record<string, unknown>;
    }
  }
  return found;
}

let savedAgentDirEnv: string | undefined;
let envWasSet = false;

function setAgentDirEnv(agentDir: string): void {
  savedAgentDirEnv = process.env.PI_CODING_AGENT_DIR;
  envWasSet = "PI_CODING_AGENT_DIR" in process.env;
  process.env.PI_CODING_AGENT_DIR = agentDir;
}

function restoreAgentDirEnv(): void {
  if (envWasSet) {
    process.env.PI_CODING_AGENT_DIR = savedAgentDirEnv;
  } else {
    delete process.env.PI_CODING_AGENT_DIR;
  }
}

afterEach(() => {
  restoreAgentDirEnv();
  cleanupTempDirs();
});

describe("real SDK end-to-end relay flow (4.1/4.2)", () => {
  test(
    "--relay coordinator spawns a worker, they exchange messages, the worker wakes and replies, despawn leaves nothing behind",
    async () => {
      const project = makeTempDir("pi-bolt-relay-e2e-project-");
      const agentDir = makeTempDir("pi-bolt-relay-e2e-agent-");
      const sessionDir = makeTempDir("pi-bolt-relay-e2e-sessions-");
      writeFauxAgentDir(agentDir, [
        { id: "faux-coord", api: "faux-coord-api" },
        { id: "faux-worker", api: "faux-worker-api" },
      ]);
      setAgentDirEnv(agentDir);

      writePersona(
        project,
        "backend",
        ["  model: faux-worker/faux-1", "  thinking: off"],
        "BACKEND_PERSONA_BODY_MARKER",
      );
      const skillDir = join(project, ".agents", "backend", "skills", "db-migrate");
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(
        join(skillDir, "SKILL.md"),
        "---\nname: db-migrate\ndescription: Run schema migrations.\n---\nDB_MIGRATE_SKILL_BODY\n",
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

      const capturedWorkerContexts: string[] = [];
      workerFaux.setResponses([
        (context: unknown) => {
          capturedWorkerContexts.push(JSON.stringify((context as { messages: unknown }).messages));
          return fauxAssistantMessage([fauxToolCall("relay_read_messages", { conversation: "work" })]);
        },
        fauxAssistantMessage([
          fauxToolCall("relay_send_message", { conversation: "work", to: ["lead"], body: "worker done" }),
        ]),
        fauxAssistantMessage("done"),
      ]);
      coordFaux.setResponses([
        fauxAssistantMessage([fauxToolCall("relay_spawn_agent", { slug: "backend" })]),
        fauxAssistantMessage([
          fauxToolCall("relay_send_message", {
            conversation: "work",
            to: ["backend"],
            body: "task: reply when done",
          }),
        ]),
        fauxAssistantMessage("dispatched"),
        fauxAssistantMessage([fauxToolCall("relay_read_messages", { conversation: "work" })]),
        fauxAssistantMessage("verified"),
        fauxAssistantMessage([fauxToolCall("relay_despawn_agent", { handle: "backend" })]),
        fauxAssistantMessage([fauxToolCall("relay_list_live_agents", {})]),
        fauxAssistantMessage("done"),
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
        await session.prompt("start the relay flow");
        await waitForCondition(
          "worker queue drained and coordinator wake turn consumed",
          () => workerFaux.getPendingResponseCount() === 0 && coordFaux.getPendingResponseCount() === 3,
        );
        await session.waitForIdle();

        // Worker system context proves AGENTS stacking + trusted persona skills.
        const workerContext = capturedWorkerContexts.join("\n");
        expect(workerContext).toContain("BACKEND_PERSONA_BODY_MARKER");
        expect(workerContext).toContain("Relay Coordination");
        expect(workerContext).toContain("db-migrate");

        const coordinatorFile = sessionManager.getSessionFile();
        expect(coordinatorFile).toBeDefined();
        const coordFile = coordinatorFile as string;
        expect(existsSync(coordFile)).toBe(true);

        const workerFiles = readdirSync(sessionDir)
          .filter((name) => name.endsWith(".jsonl") && join(sessionDir, name) !== coordFile)
          .map((name) => join(sessionDir, name));
        expect(workerFiles).toHaveLength(1);
        const header = readJsonLines(workerFiles[0] as string)[0] as Record<string, unknown>;
        expect(header.parentSession).toBe(coordFile);

        // The coordinator read the worker reply during its wake turn.
        const readPayload = toolResultPayload(coordFile, "relay_read_messages");
        expect(JSON.stringify(readPayload)).toContain("worker done");

        await session.prompt("cleanup");
        await session.waitForIdle();
        expect(coordFaux.getPendingResponseCount()).toBe(0);

        const livePayload = toolResultPayload(coordFile, "relay_list_live_agents");
        const liveAgents = livePayload?.agents as { handle: string }[] | undefined;
        expect(liveAgents?.map((a) => a.handle)).toEqual(["lead"]);
      } finally {
        session.dispose();
        coordFaux.unregister();
        workerFaux.unregister();
      }
    },
    TEST_TIMEOUT_MS,
  );
});

describe("WorkerManager against the real SDK (4.1)", () => {
  test(
    "allow-all inheritance, excludeExtensions opt-out, concurrent duplicate spawn, linked sessions, clean disposal",
    async () => {
      const project = makeTempDir("pi-bolt-relay-workers-project-");
      const agentDir = makeTempDir("pi-bolt-relay-workers-agent-");
      const sessionDir = makeTempDir("pi-bolt-relay-workers-sessions-");
      writeFauxAgentDir(agentDir, [{ id: "faux-worker", api: "faux-worker-api" }]);
      setAgentDirEnv(agentDir);

      writePersona(project, "backend", ["  model: faux-worker/faux-1", "  thinking: off"], "BACKEND_BODY");
      writePersona(
        project,
        "frontend",
        ["  model: faux-worker/faux-1", "  thinking: off", "  excludeExtensions:", "    - evil/index.ts"],
        "FRONTEND_BODY",
      );

      const writeExtension = (name: string, toolName: string): void => {
        const dir = join(agentDir, "extensions", name);
        mkdirSync(dir, { recursive: true });
        writeFileSync(
          join(dir, "index.ts"),
          [
            `export default function ${name.replace(/-/g, "_")}Extension(pi) {`,
            "  pi.registerTool({",
            `    name: "${toolName}",`,
            `    label: "${toolName}",`,
            `    description: "test ${toolName}",`,
            '    parameters: { type: "object", properties: {} },',
            '    async execute() { return { content: [{ type: "text", text: "ok" }], details: {} }; },',
            "  });",
            "}",
            "",
          ].join("\n"),
          "utf8",
        );
      };
      writeExtension("good-ext", "good_tool");
      writeExtension("evil", "evil_tool");

      const workerFaux = registerFauxProvider({
        api: "faux-worker-api",
        provider: "faux-worker",
        models: [{ id: "faux-1", reasoning: false }],
      });
      const captured: string[] = [];
      const captureText = (context: unknown): void => {
        captured.push(JSON.stringify((context as { messages: unknown }).messages));
      };
      workerFaux.setResponses([
        (context: unknown) => {
          captureText(context);
          return fauxAssistantMessage("backend hello");
        },
        (context: unknown) => {
          captureText(context);
          return fauxAssistantMessage("frontend hello");
        },
      ]);

      const modelRuntime = await ModelRuntime.create({
        authPath: join(agentDir, "auth.json"),
        modelsPath: join(agentDir, "models.json"),
      });
      const bundle: RelayWorkerBundle = {
        modelRuntime,
        settingsManager: SettingsManager.create(project, agentDir),
        agentDir,
      };
      const parentFile = join(sessionDir, "coordinator.jsonl");
      const { ctx } = makeFakeCtx(project, { trusted: true, sessionFile: parentFile });
      // Point the fake coordinator session dir at the real temp session dir.
      const ctxWithSessions = {
        ...ctx,
        sessionManager: {
          getBranch: () => [],
          getSessionFile: () => parentFile,
          getSessionDir: () => sessionDir,
        },
        cwd: project,
        isProjectTrusted: () => true,
        model: modelRuntime.getModel("faux-worker", "faux-1"),
      };
      const conversations = new ConversationStore();
      const actionLog = new ActionLogStore();
      const stderrLines: string[] = [];
      const manager = new WorkerManager({
        getContext: () => ctxWithSessions as unknown as typeof ctx,
        conversations,
        actionLog,
        foreground: { handle: "lead", name: "lead", role: "coordinator", skills: [] },
        bundle,
        writeStderr: (text) => stderrLines.push(text),
      });

      try {
        const settled = await Promise.allSettled([
          manager.spawnAgent("backend"),
          manager.spawnAgent("backend"),
        ]);
        const fulfilled = settled.filter((s) => s.status === "fulfilled");
        const rejected = settled.filter((s) => s.status === "rejected");
        expect(fulfilled).toHaveLength(1);
        expect(rejected).toHaveLength(1);
        expect(manager.activeCount).toBe(1);

        const wake = async (slug: string, body: string): Promise<void> => {
          conversations.sendMessage({ sender: "lead", to: [slug], body, topic: "work" });
          manager.handleMessageDelivered({
            sender: "lead",
            recipients: [slug],
            conversation: "work",
            messageId: 1,
          });
          await waitForCondition(
            `${slug} consumed its faux response`,
            () => workerFaux.getPendingResponseCount() < 2,
          );
        };
        await wake("backend", "hi backend");
        await waitForCondition("backend turn done", () => captured.length >= 1);

        const frontendSpawn = await manager.spawnAgent("frontend");
        expect(frontendSpawn.handle).toBe("frontend");
        await wake("frontend", "hi frontend");
        await waitForCondition("frontend turn done", () => captured.length >= 2);

        // Allow-all: backend inherited the user extension tool; frontend opted out of evil only.
        expect(captured[0]).toContain("evil_tool");
        expect(captured[0]).toContain("good_tool");
        expect(captured[1]).not.toContain("evil_tool");
        expect(captured[1]).toContain("good_tool");

        // Worker relay tools are present in both contexts.
        expect(captured[0]).toContain("relay_read_messages");
        expect(captured[1]).toContain("relay_read_messages");

        const live = manager.listLiveAgents();
        expect(live.map((a) => a.handle).sort()).toEqual(["backend", "frontend"]);
        for (const agent of live) {
          expect(agent.sessionFile).toBeDefined();
          const header = readJsonLines(agent.sessionFile as string)[0] as Record<string, unknown>;
          expect(header.parentSession).toBe(parentFile);
        }

        const despawned = await manager.despawnAgent("backend");
        expect(despawned).toMatchObject({
          handle: "backend",
          stopped_agent_jobs: [],
          transferred_session_jobs: [],
        });
        await manager.despawnAgent("frontend");
        expect(manager.activeCount).toBe(0);
        expect(manager.listLiveAgents()).toEqual([]);
        expect(stderrLines.join("\n")).not.toContain("extension error");
      } finally {
        await manager.disposeAll();
        workerFaux.unregister();
      }
    },
    TEST_TIMEOUT_MS,
  );
});

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

describe("spec scenario: --no-session coordinator (W2a)", () => {
  test(
    "ephemeral coordinator spawns an in-memory worker and writes no session file anywhere",
    async () => {
      const project = makeTempDir("pi-bolt-relay-nosession-project-");
      const agentDir = makeTempDir("pi-bolt-relay-nosession-agent-");
      const sessionDir = makeTempDir("pi-bolt-relay-nosession-sessions-");
      writeFauxAgentDir(agentDir, [
        { id: "faux-coord", api: "faux-coord-api" },
        { id: "faux-worker", api: "faux-worker-api" },
      ]);
      setAgentDirEnv(agentDir);
      writePersona(project, "backend", ["  model: faux-worker/faux-1", "  thinking: off"], "BACKEND_BODY");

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
            body: "hello in memory",
          }),
        ]),
        fauxAssistantMessage("dispatched"),
      ]);
      workerFaux.setResponses([
        fauxAssistantMessage([fauxToolCall("relay_read_messages", { conversation: "work" })]),
        fauxAssistantMessage("done"),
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
      const sessionManager = SessionManager.inMemory(project);
      expect(sessionManager.getSessionFile()).toBeUndefined();
      const { session } = await createAgentSessionFromServices({
        services,
        sessionManager,
        model: coordRuntime.getModel("faux-coord", "faux-1"),
      });
      await session.bindExtensions({});

      try {
        await session.prompt("start in-memory");
        await waitForCondition(
          "queues drained",
          () => coordFaux.getPendingResponseCount() === 0 && workerFaux.getPendingResponseCount() === 0,
        );
        await session.waitForIdle();

        expect(walkFiles(sessionDir).filter((f) => f.endsWith(".jsonl"))).toEqual([]);
        expect(walkFiles(agentDir).filter((f) => f.endsWith(".jsonl"))).toEqual([]);
        expect(walkFiles(project).filter((f) => f.endsWith(".jsonl"))).toEqual([]);
      } finally {
        session.dispose();
        coordFaux.unregister();
        workerFaux.unregister();
      }
    },
    TEST_TIMEOUT_MS,
  );
});

describe("spec scenario: project lead persona ignored (W2b)", () => {
  test(
    "valid project lead is ignored in a real session; the packaged coordinator is used",
    async () => {
      const project = makeTempDir("pi-bolt-relay-lead-project-");
      const agentDir = makeTempDir("pi-bolt-relay-lead-agent-");
      const sessionDir = makeTempDir("pi-bolt-relay-lead-sessions-");
      writeFauxAgentDir(agentDir, [{ id: "faux-coord", api: "faux-coord-api" }]);
      setAgentDirEnv(agentDir);
      const leadDir = join(project, ".agents", "lead");
      mkdirSync(leadDir, { recursive: true });
      writeFileSync(
        join(leadDir, "AGENTS.md"),
        "---\nname: lead\ndescription: Custom project coordinator persona.\n---\nCUSTOM_LEAD_MARKER_BODY\n",
        "utf8",
      );

      const coordFaux = registerFauxProvider({
        api: "faux-coord-api",
        provider: "faux-coord",
        models: [{ id: "faux-1", reasoning: false }],
      });
      const captured: string[] = [];
      coordFaux.setResponses([
        (context: unknown) => {
          captured.push(JSON.stringify((context as { messages: unknown }).messages));
          return fauxAssistantMessage("hello");
        },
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
        await session.prompt("hi");
        await waitForCondition("coordinator responded", () => captured.length >= 1);
        expect(captured.join("\n")).not.toContain("CUSTOM_LEAD_MARKER_BODY");
        expect(captured.join("\n")).toContain("Team Lead");
        // The ignored project persona file is left unchanged on disk.
        expect(readFileSync(join(leadDir, "AGENTS.md"), "utf8")).toContain("CUSTOM_LEAD_MARKER_BODY");
      } finally {
        session.dispose();
        coordFaux.unregister();
      }
    },
    TEST_TIMEOUT_MS,
  );

  test("invalid project lead persona is ignored too; explicit --relay startup proceeds", async () => {
    const { makeFakePi: mkPi, makeFakeCtx: mkCtx, fireHandlers } = await import("./fakes.ts");
    const project = makeTempDir("pi-bolt-relay-badlead-project-");
    const leadDir = join(project, ".agents", "lead");
    mkdirSync(leadDir, { recursive: true });
    writeFileSync(join(leadDir, "AGENTS.md"), "---\nname: lead\n---\nMissing description.\n", "utf8");

    const fake = mkPi({ relay: true });
    relayExtension(fake.pi);
    const fakeCtx = mkCtx(project, { trusted: true });
    const previousExitCode = process.exitCode;
    try {
      await fireHandlers(fake, "session_start", { type: "session_start", reason: "startup" }, fakeCtx.ctx);
      expect(process.exitCode).toBe(previousExitCode);
      expect(fakeCtx.shutdownCalls()).toBe(0);
      expect([...fake.tools.keys()]).toContain("relay_list_agents");
      expect(fakeCtx.notifications.some((n) => n.message.includes("is ignored"))).toBe(true);
    } finally {
      // Assigning undefined does not clear exitCode; reset explicitly.
      process.exitCode = previousExitCode ?? 0;
    }
  });
});

describe("spec scenario: trusted skill tiers (W2c)", () => {
  test(
    "trusted worker receives global + shared + own persona skills; another worker does not see the first worker's skills",
    async () => {
      const project = makeTempDir("pi-bolt-relay-skills-project-");
      const agentDir = makeTempDir("pi-bolt-relay-skills-agent-");
      const sessionDir = makeTempDir("pi-bolt-relay-skills-sessions-");
      writeFauxAgentDir(agentDir, [{ id: "faux-worker", api: "faux-worker-api" }]);
      setAgentDirEnv(agentDir);

      const writeSkill = (rootDir: string, name: string, description: string): void => {
        const dir = join(rootDir, name);
        mkdirSync(dir, { recursive: true });
        writeFileSync(
          join(dir, "SKILL.md"),
          `---\nname: ${name}\ndescription: ${description}\n---\nBody.\n`,
          "utf8",
        );
      };
      writeSkill(join(agentDir, "skills"), "global-skill", "Global tier skill.");
      writeSkill(join(project, ".agents", "skills"), "shared-skill", "Shared project tier skill.");
      writePersona(project, "backend", ["  model: faux-worker/faux-1", "  thinking: off"], "BACKEND_BODY");
      writePersona(project, "frontend", ["  model: faux-worker/faux-1", "  thinking: off"], "FRONTEND_BODY");
      writeSkill(
        join(project, ".agents", "backend", "skills"),
        "db-migrate",
        "Backend only migration skill.",
      );

      const workerFaux = registerFauxProvider({
        api: "faux-worker-api",
        provider: "faux-worker",
        models: [{ id: "faux-1", reasoning: false }],
      });
      const captured: string[] = [];
      const capture = (context: unknown): ReturnType<typeof fauxAssistantMessage> => {
        captured.push(JSON.stringify((context as { messages: unknown }).messages));
        return fauxAssistantMessage("hi");
      };
      workerFaux.setResponses([
        (context: unknown) => capture(context),
        (context: unknown) => capture(context),
      ]);

      const modelRuntime = await ModelRuntime.create({
        authPath: join(agentDir, "auth.json"),
        modelsPath: join(agentDir, "models.json"),
      });
      const bundle: RelayWorkerBundle = {
        modelRuntime,
        settingsManager: SettingsManager.create(project, agentDir, { projectTrusted: true }),
        agentDir,
      };
      const parentFile = join(sessionDir, "coordinator.jsonl");
      const { ctx } = makeFakeCtx(project, { trusted: true, sessionFile: parentFile });
      const ctxWithSessions = {
        ...ctx,
        sessionManager: {
          getBranch: () => [],
          getSessionFile: () => parentFile,
          getSessionDir: () => sessionDir,
        },
        cwd: project,
        isProjectTrusted: () => true,
      };
      const conversations = new ConversationStore();
      const manager = new WorkerManager({
        getContext: () => ctxWithSessions as unknown as typeof ctx,
        conversations,
        actionLog: new ActionLogStore(),
        foreground: { handle: "lead", name: "lead", role: "coordinator", skills: [] },
        bundle,
      });
      const wake = async (slug: string): Promise<void> => {
        conversations.sendMessage({ sender: "lead", to: [slug], body: "hello", topic: "work" });
        manager.handleMessageDelivered({
          sender: "lead",
          recipients: [slug],
          conversation: "work",
          messageId: 1,
        });
      };

      try {
        await manager.spawnAgent("backend");
        await wake("backend");
        await waitForCondition("backend turn done", () => captured.length >= 1);
        await manager.spawnAgent("frontend");
        await wake("frontend");
        await waitForCondition("frontend turn done", () => captured.length >= 2);

        expect(captured[0]).toContain("global-skill");
        expect(captured[0]).toContain("shared-skill");
        expect(captured[0]).toContain("db-migrate");
        expect(captured[1]).toContain("global-skill");
        expect(captured[1]).toContain("shared-skill");
        expect(captured[1]).not.toContain("db-migrate");
      } finally {
        await manager.disposeAll();
        workerFaux.unregister();
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "subdirectory launch resolves repo-root specialist persona and injects its skills",
    async () => {
      const repo = makeTempDir("pi-bolt-relay-subdir-repo-");
      const sub = join(repo, "packages", "app");
      const agentDir = makeTempDir("pi-bolt-relay-subdir-agent-");
      const sessionDir = makeTempDir("pi-bolt-relay-subdir-sessions-");
      mkdirSync(join(repo, ".git"), { recursive: true });
      mkdirSync(sub, { recursive: true });
      writeFauxAgentDir(agentDir, [{ id: "faux-worker", api: "faux-worker-api" }]);
      setAgentDirEnv(agentDir);

      writePersona(repo, "backend", ["  model: faux-worker/faux-1", "  thinking: off"], "BACKEND_ROOT_BODY");
      const skillDir = join(repo, ".agents", "backend", "skills", "repo-migrate");
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(
        join(skillDir, "SKILL.md"),
        "---\nname: repo-migrate\ndescription: Repo root migration skill.\n---\nBody.\n",
        "utf8",
      );

      const workerFaux = registerFauxProvider({
        api: "faux-worker-api",
        provider: "faux-worker",
        models: [{ id: "faux-1", reasoning: false }],
      });
      const captured: string[] = [];
      workerFaux.setResponses([
        (context: unknown) => {
          captured.push(JSON.stringify((context as { messages: unknown }).messages));
          return fauxAssistantMessage("done");
        },
      ]);

      const modelRuntime = await ModelRuntime.create({
        authPath: join(agentDir, "auth.json"),
        modelsPath: join(agentDir, "models.json"),
      });
      const bundle: RelayWorkerBundle = {
        modelRuntime,
        settingsManager: SettingsManager.create(sub, agentDir, { projectTrusted: true }),
        agentDir,
      };
      const parentFile = join(sessionDir, "coordinator.jsonl");
      const { ctx } = makeFakeCtx(sub, { trusted: true, sessionFile: parentFile });
      const ctxWithSessions = {
        ...ctx,
        sessionManager: {
          getBranch: () => [],
          getSessionFile: () => parentFile,
          getSessionDir: () => sessionDir,
        },
        cwd: sub,
        isProjectTrusted: () => true,
      };
      const conversations = new ConversationStore();
      const manager = new WorkerManager({
        getContext: () => ctxWithSessions as unknown as typeof ctx,
        conversations,
        actionLog: new ActionLogStore(),
        foreground: { handle: "lead", name: "lead", role: "coordinator", skills: [] },
        bundle,
      });

      try {
        await manager.spawnAgent("backend");
        conversations.sendMessage({ sender: "lead", to: ["backend"], body: "hello", topic: "work" });
        manager.handleMessageDelivered({
          sender: "lead",
          recipients: ["backend"],
          conversation: "work",
          messageId: 1,
        });
        await waitForCondition("backend subdir turn done", () => captured.length >= 1);

        expect(captured[0]).toContain("BACKEND_ROOT_BODY");
        expect(captured[0]).toContain("repo-migrate");
      } finally {
        await manager.disposeAll();
        workerFaux.unregister();
      }
    },
    TEST_TIMEOUT_MS,
  );
});

describe("audit A1: relay-worker capability declaration", () => {
  test(
    "inline worker factory declares messagesReadOnly during factory execution",
    async () => {
      const project = makeTempDir("pi-bolt-relay-a1-project-");
      const agentDir = makeTempDir("pi-bolt-relay-a1-agent-");
      const sessionDir = makeTempDir("pi-bolt-relay-a1-sessions-");
      writePersona(project, "backend", ["  thinking: off"], "BACKEND_BODY");

      // Fake SDK loader mimicking pi-bolt's inline-extension loading:
      // registerCapabilities after the factory returns throws.
      let factoryActive = false;
      const factoryNames: string[] = [];
      const capabilityCalls: { caps: unknown; duringFactory: boolean }[] = [];
      const workerPi = {
        registerCapabilities(caps: unknown): void {
          if (!factoryActive) {
            throw new Error("registerCapabilities() called after the factory returned");
          }
          capabilityCalls.push({ caps, duringFactory: true });
        },
        on(): () => undefined {
          return () => undefined;
        },
        registerTool(): void {},
      };
      const fakeSession = {
        isIdle: true,
        model: undefined,
        bindExtensions: async (): Promise<void> => {},
        subscribe: (): (() => void) => () => undefined,
        abort: async (): Promise<void> => {},
        dispose: (): void => {},
        sendCustomMessage: async (): Promise<void> => {},
        extensionRunner: { emit: async (): Promise<void> => {} },
      };
      const fakeSessionManager = { getSessionFile: () => join(sessionDir, "backend.jsonl") };
      class FakeDefaultResourceLoader {
        private readonly options: { extensionFactories?: readonly unknown[] };

        constructor(options: { extensionFactories?: readonly unknown[] }) {
          this.options = options;
        }

        async reload(): Promise<void> {
          const factories = (this.options.extensionFactories ?? []) as readonly {
            readonly name: string;
            readonly factory: (pi: unknown) => unknown;
          }[];
          for (const entry of factories) {
            factoryNames.push(entry.name);
            factoryActive = true;
            try {
              entry.factory(workerPi);
            } finally {
              factoryActive = false;
            }
          }
        }
      }
      const fakeSdk = {
        DefaultResourceLoader: FakeDefaultResourceLoader,
        SessionManager: {
          create: () => fakeSessionManager,
          inMemory: () => fakeSessionManager,
        },
        createAgentSession: async () => ({ session: fakeSession }),
        getAgentDir: () => agentDir,
      };
      const fakeBundle = {
        modelRuntime: { getModel: () => undefined },
        settingsManager: { getDefaultProvider: () => undefined, getDefaultModel: () => undefined },
        agentDir,
      } as unknown as RelayWorkerBundle;
      const parentFile = join(sessionDir, "coordinator.jsonl");
      const { ctx } = makeFakeCtx(project, { trusted: true, sessionFile: parentFile });
      const manager = new WorkerManager({
        getContext: () => ctx,
        conversations: new ConversationStore(),
        actionLog: new ActionLogStore(),
        foreground: { handle: "lead", name: "lead", role: "coordinator", skills: [] },
        bundle: fakeBundle,
        loadSdk: async () => fakeSdk as unknown as SdkModule,
        writeStderr: () => undefined,
      });

      try {
        await manager.spawnAgent("backend");
        expect(factoryNames).toEqual(["relay-worker"]);
        expect(capabilityCalls).toEqual([{ caps: { messagesReadOnly: true }, duringFactory: true }]);
        expect(manager.activeCount).toBe(1);
      } finally {
        await manager.disposeAll();
      }
    },
    TEST_TIMEOUT_MS,
  );
});

describe("audit A2: coordinator activity reported to workers", () => {
  test(
    "worker relay_list_live_agents sees @lead working then idle through the real SDK worker path",
    async () => {
      const project = makeTempDir("pi-bolt-relay-a2-project-");
      const agentDir = makeTempDir("pi-bolt-relay-a2-agent-");
      const sessionDir = makeTempDir("pi-bolt-relay-a2-sessions-");
      writeFauxAgentDir(agentDir, [{ id: "faux-worker", api: "faux-worker-api" }]);
      setAgentDirEnv(agentDir);
      writePersona(project, "backend", ["  model: faux-worker/faux-1", "  thinking: off"], "BACKEND_BODY");

      const workerFaux = registerFauxProvider({
        api: "faux-worker-api",
        provider: "faux-worker",
        models: [{ id: "faux-1", reasoning: false }],
      });
      workerFaux.setResponses([
        fauxAssistantMessage([fauxToolCall("relay_list_live_agents", {})]),
        fauxAssistantMessage("first"),
        fauxAssistantMessage([fauxToolCall("relay_list_live_agents", {})]),
        fauxAssistantMessage("second"),
      ]);

      const modelRuntime = await ModelRuntime.create({
        authPath: join(agentDir, "auth.json"),
        modelsPath: join(agentDir, "models.json"),
      });
      const bundle: RelayWorkerBundle = {
        modelRuntime,
        settingsManager: SettingsManager.create(project, agentDir, { projectTrusted: true }),
        agentDir,
      };
      const parentFile = join(sessionDir, "coordinator.jsonl");
      const fake = makeFakePi({ relay: true });
      const { ctx } = makeFakeCtx(project, { trusted: true, sessionFile: parentFile });
      const ctxWithSessions = {
        ...ctx,
        sessionManager: {
          getBranch: () => [],
          getSessionFile: () => parentFile,
          getSessionDir: () => sessionDir,
        },
        cwd: project,
        isProjectTrusted: () => true,
        model: modelRuntime.getModel("faux-worker", "faux-1"),
      };
      const workerCtx = ctxWithSessions as unknown as typeof ctx;
      const stderrLines: string[] = [];
      const controller = new RelayController(fake.pi, {
        workerBundle: bundle,
        writeStderr: (text) => stderrLines.push(text),
      });

      const leadActivities = (sessionFile: string): string[] => {
        try {
          return readJsonLines(sessionFile).flatMap((entry) => {
            const message = entry.message as
              | { role?: string; toolName?: string; content?: { type?: string; text?: string }[] }
              | undefined;
            if (message?.role !== "toolResult" || message.toolName !== "relay_list_live_agents") return [];
            const text = message.content?.[0]?.text;
            if (!text) return [];
            const payload = JSON.parse(text) as {
              agents?: readonly { handle: string; activity: string }[];
            };
            const lead = payload.agents?.find((agent) => agent.handle === "lead");
            return lead !== undefined ? [lead.activity] : [];
          });
        } catch {
          return [];
        }
      };

      try {
        await controller.activate(workerCtx, "startup");
        expect(controller.isActive).toBe(true);

        controller.onBeforeAgentStart(
          {
            messageType: "user",
            systemPromptOptions: { contextFiles: [] },
          } as unknown as Parameters<RelayController["onBeforeAgentStart"]>[0],
          workerCtx,
        );
        const spawned = payloadOf(
          await executeTool(fake, "relay_spawn_agent", { slug: "backend" }, workerCtx),
        );
        expect(spawned.handle).toBe("backend");
        const sessionFile = spawned.sessionFile as string;
        expect(sessionFile).toBeDefined();

        await executeTool(
          fake,
          "relay_send_message",
          { conversation: "work", to: ["backend"], body: "first check" },
          workerCtx,
        );
        await waitForCondition(
          "first worker list_live_agents result",
          () => leadActivities(sessionFile).length >= 1,
        );
        expect(leadActivities(sessionFile)).toEqual(["working"]);

        controller.onAgentSettled(false, workerCtx);
        await executeTool(
          fake,
          "relay_send_message",
          { conversation: "work", to: ["backend"], body: "second check" },
          workerCtx,
        );
        await waitForCondition(
          "second worker list_live_agents result",
          () => leadActivities(sessionFile).length >= 2,
        );
        expect(leadActivities(sessionFile)).toEqual(["working", "idle"]);
        expect(stderrLines.join("\n")).not.toContain("extension error");
      } finally {
        await controller.dispose();
        workerFaux.unregister();
      }
    },
    TEST_TIMEOUT_MS,
  );
});
