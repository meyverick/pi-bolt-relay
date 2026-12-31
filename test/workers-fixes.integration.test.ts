/**
 * Regression suite for wave-2 review fixes F4–F10 against the real SDK
 * (faux providers via temp agentDir models.json/auth.json; no network).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ActionLogStore } from "../src/action-log.ts";
import { ConversationStore } from "../src/conversations.ts";
import {
  isRelayOwnExtension,
  matchesExcludedExtension,
  WorkerManager,
  type RelayWorkerBundle,
} from "../src/workers.ts";
import { cleanupTempDirs, makeFakeCtx, makeTempDir } from "./fakes.ts";

const TEST_TIMEOUT_MS = 60_000;
const packageRoot = join(import.meta.dir, "..");

let savedAgentDirEnv: string | undefined;
let envWasSet = false;
const extraCleanups: (() => void)[] = [];

function setAgentDirEnv(agentDir: string): void {
  savedAgentDirEnv = process.env.PI_CODING_AGENT_DIR;
  envWasSet = "PI_CODING_AGENT_DIR" in process.env;
  process.env.PI_CODING_AGENT_DIR = agentDir;
}

function restoreAgentDirEnv(): void {
  if (envWasSet) process.env.PI_CODING_AGENT_DIR = savedAgentDirEnv;
  else delete process.env.PI_CODING_AGENT_DIR;
}

afterEach(() => {
  restoreAgentDirEnv();
  for (const cleanup of extraCleanups.splice(0)) cleanup();
  cleanupTempDirs();
});

function writeFauxAgentDir(agentDir: string): void {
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
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProjectTrust: "always" }), "utf8");
}

function writePersona(project: string, slug: string, lines: readonly string[], body: string): void {
  const dir = join(project, ".agents", slug);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "AGENTS.md"),
    ["---", `name: ${slug}`, `description: Owns ${slug} work.`, ...lines, "---", "", body, ""].join("\n"),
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

function lastToolResultPayload(sessionFile: string, toolName: string): Record<string, unknown> | undefined {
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

function makeManagerHarness(options: { readonly trusted: boolean; readonly injectBundle?: boolean }): {
  project: string;
  agentDir: string;
  conversations: ConversationStore;
  manager: WorkerManager;
  wake: (slug: string, body: string) => Promise<void>;
  stderrLines: string[];
  ctxWithSessions: Record<string, unknown>;
  ctx: ReturnType<typeof makeFakeCtx>["ctx"];
} {
  const project = makeTempDir("pi-bolt-relay-fix-project-");
  const agentDir = makeTempDir("pi-bolt-relay-fix-agent-");
  const sessionDir = makeTempDir("pi-bolt-relay-fix-sessions-");
  writeFauxAgentDir(agentDir);
  setAgentDirEnv(agentDir);
  const parentFile = join(sessionDir, "coordinator.jsonl");
  const { ctx } = makeFakeCtx(project, { trusted: options.trusted, sessionFile: parentFile });
  const ctxWithSessions = {
    ...ctx,
    sessionManager: {
      getBranch: () => [],
      getSessionFile: () => parentFile,
      getSessionDir: () => sessionDir,
    },
    cwd: project,
    isProjectTrusted: () => options.trusted,
  };
  const conversations = new ConversationStore();
  const actionLog = new ActionLogStore();
  const stderrLines: string[] = [];
  const manager = new WorkerManager({
    getContext: () => ctxWithSessions as unknown as typeof ctx,
    conversations,
    actionLog,
    foreground: { handle: "lead", name: "lead", role: "coordinator", skills: [] },
    writeStderr: (text) => stderrLines.push(text),
  });
  const wake = async (slug: string, body: string): Promise<void> => {
    conversations.sendMessage({ sender: "lead", to: [slug], body, topic: "work" });
    manager.handleMessageDelivered({
      sender: "lead",
      recipients: [slug],
      conversation: "work",
      messageId: 1,
    });
  };
  return { project, agentDir, conversations, manager, wake, stderrLines, ctxWithSessions, ctx };
}

async function makeBundle(agentDir: string, project: string, trusted: boolean): Promise<RelayWorkerBundle> {
  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: join(agentDir, "models.json"),
  });
  return {
    modelRuntime,
    settingsManager: SettingsManager.create(project, agentDir, { projectTrusted: trusted }),
    agentDir,
  };
}

describe("excludeExtensions matching (F5)", () => {
  const loaded = (path: string, source?: string) => ({
    path,
    resolvedPath: path,
    ...(source !== undefined ? { sourceInfo: { source } } : {}),
  });

  test("matches folder name, file stem, inline name, npm source, scoped package, and relative path", () => {
    expect(matchesExcludedExtension(loaded("/x/extensions/evil/index.ts"), ["evil"])).toBe(true);
    expect(matchesExcludedExtension(loaded("/x/extensions/evil.ts"), ["evil"])).toBe(true);
    expect(matchesExcludedExtension(loaded("<inline:my-inline>"), ["my-inline"])).toBe(true);
    expect(
      matchesExcludedExtension(loaded("/x/node_modules/pi-lens/dist/index.js", "npm:pi-lens"), ["pi-lens"]),
    ).toBe(true);
    expect(matchesExcludedExtension(loaded("/x/node_modules/@scope/pkg/index.js"), ["@scope/pkg"])).toBe(
      true,
    );
    expect(matchesExcludedExtension(loaded("/x/extensions/evil/index.ts"), ["evil/index.ts"])).toBe(true);
    expect(
      matchesExcludedExtension(loaded("/x/extensions/evil/index.ts"), ["/x/extensions/evil/index.ts"]),
    ).toBe(true);
  });

  test("never matches by arbitrary substring", () => {
    expect(matchesExcludedExtension(loaded("/x/extensions/mytools/index.ts"), ["tools"])).toBe(false);
    expect(matchesExcludedExtension(loaded("/x/extensions/evil/index.ts"), ["evi"])).toBe(false);
    expect(matchesExcludedExtension(loaded("/x/node_modules/pi-lens/index.js"), ["lens"])).toBe(false);
  });

  test("own-extension detection uses the relay flag / own entrypoint, not folder names (F6 unit)", () => {
    expect(
      isRelayOwnExtension({
        path: "/home/u/pi-bolt-relay/extensions/evil/index.ts",
        resolvedPath: "/home/u/pi-bolt-relay/extensions/evil/index.ts",
        flags: new Map(),
      }),
    ).toBe(false);
    expect(
      isRelayOwnExtension({
        path: "/x/node_modules/@meyverick/pi-bolt-relay/dist/index.js",
        resolvedPath: "/x/node_modules/@meyverick/pi-bolt-relay/dist/index.js",
        flags: new Map(),
      }),
    ).toBe(true);
    expect(
      isRelayOwnExtension({
        path: "/anywhere/ext/index.js",
        resolvedPath: "/anywhere/ext/index.js",
        flags: new Map([["relay", {}]]),
      }),
    ).toBe(true);
  });
});

describe("untrusted project isolation (F8)", () => {
  test(
    "untrusted spawn loads no project .pi extension, project skills, or .agents skills (real SDK)",
    async () => {
      const harness = makeManagerHarness({ trusted: false });
      const { project } = harness;

      const projExtDir = join(project, ".pi", "extensions", "projext");
      mkdirSync(projExtDir, { recursive: true });
      writeFileSync(
        join(projExtDir, "index.ts"),
        'export default function projext(pi) { pi.registerTool({ name: "proj_tool", label: "proj_tool", description: "proj", parameters: { type: "object", properties: {} }, async execute() { return { content: [{ type: "text", text: "ok" }], details: {} }; } }); }\n',
        "utf8",
      );
      const projSkillDir = join(project, ".pi", "skills", "projskill");
      mkdirSync(projSkillDir, { recursive: true });
      writeFileSync(
        join(projSkillDir, "SKILL.md"),
        "---\nname: projskill\ndescription: Project skill.\n---\nPROJSKILL_BODY_MARKER\n",
        "utf8",
      );
      writePersona(
        project,
        "backend",
        ["metadata:", "  model: faux-worker/faux-1", "  thinking: off"],
        "BACKEND_BODY_MARKER",
      );
      const agentSkillDir = join(project, ".agents", "backend", "skills", "agentskill");
      mkdirSync(agentSkillDir, { recursive: true });
      writeFileSync(
        join(agentSkillDir, "SKILL.md"),
        "---\nname: agentskill\ndescription: Agent skill.\n---\nAGENTSKILL_BODY_MARKER\n",
        "utf8",
      );
      const sharedSkillDir = join(project, ".agents", "skills", "sharedskill");
      mkdirSync(sharedSkillDir, { recursive: true });
      writeFileSync(
        join(sharedSkillDir, "SKILL.md"),
        "---\nname: sharedskill\ndescription: Shared skill.\n---\nSHARED_BODY_MARKER\n",
        "utf8",
      );

      const faux = registerFauxProvider({
        api: "faux-worker-api",
        provider: "faux-worker",
        models: [{ id: "faux-1", reasoning: false }],
      });
      const captured: string[] = [];
      faux.setResponses([
        (context: unknown) => {
          captured.push(JSON.stringify((context as { messages: unknown }).messages));
          return fauxAssistantMessage("hi");
        },
      ]);
      try {
        await harness.manager.spawnAgent("backend");
        await harness.wake("backend", "hello");
        await waitForCondition("worker consumed response", () => captured.length >= 1);
        const context = captured.join("\n");
        expect(context).toContain("BACKEND_BODY_MARKER");
        expect(context).not.toContain("proj_tool");
        expect(context).not.toContain("PROJSKILL_BODY_MARKER");
        expect(context).not.toContain("AGENTSKILL_BODY_MARKER");
        expect(context).not.toContain("SHARED_BODY_MARKER");
      } finally {
        await harness.manager.disposeAll();
        faux.unregister();
      }
    },
    TEST_TIMEOUT_MS,
  );
});

describe("session_shutdown emission (F7)", () => {
  test(
    "despawn and disposeAll emit session_shutdown to allow-all extensions; spawn reports the model actually used (F9 label)",
    async () => {
      const harness = makeManagerHarness({ trusted: true });
      const { project, agentDir } = harness;
      const recordPath = join(agentDir, "shutdown-record.txt");
      writeFileSync(recordPath, "", "utf8");
      const recorderDir = join(agentDir, "extensions", "shutdown-recorder");
      mkdirSync(recorderDir, { recursive: true });
      writeFileSync(
        join(recorderDir, "index.ts"),
        [
          'import { appendFileSync } from "node:fs";',
          "export default function recorder(pi) {",
          '  pi.on("session_shutdown", (event) => { appendFileSync(',
          `    ${JSON.stringify(recordPath)},`,
          '    "shutdown:" + event.reason + "\\n",',
          "  ); });",
          "}",
          "",
        ].join("\n"),
        "utf8",
      );
      writePersona(
        project,
        "backend",
        ["metadata:", "  model: faux-worker/faux-1", "  thinking: off"],
        "BACKEND_BODY",
      );
      writePersona(
        project,
        "frontend",
        ["metadata:", "  model: faux-worker/faux-1", "  thinking: off"],
        "FRONTEND_BODY",
      );

      const faux = registerFauxProvider({
        api: "faux-worker-api",
        provider: "faux-worker",
        models: [{ id: "faux-1", reasoning: false }],
      });
      try {
        const spawned = await harness.manager.spawnAgent("backend");
        expect(spawned.model).toBe("faux-worker/faux-1");
        await harness.manager.despawnAgent("backend");
        expect(readFileSync(recordPath, "utf8")).toBe("shutdown:quit\n");

        await harness.manager.spawnAgent("frontend");
        await harness.manager.disposeAll();
        expect(readFileSync(recordPath, "utf8")).toBe("shutdown:quit\nshutdown:quit\n");
      } finally {
        await harness.manager.disposeAll();
        faux.unregister();
      }
    },
    TEST_TIMEOUT_MS,
  );
});

describe("metadata.tools allowlist (F4)", () => {
  test(
    "a restricted worker (tools: [read]) can still reply via relay_send_message; mixed modifier/plain lists are rejected",
    async () => {
      const harness = makeManagerHarness({ trusted: true });
      const { project } = harness;
      // Rebuild the manager with an injected bundle so the faux runtime is shared.
      const bundle = await makeBundle(harness.agentDir, project, true);
      const manager = new WorkerManager({
        getContext: () => harness.ctxWithSessions as unknown as typeof harness.ctx,
        conversations: harness.conversations,
        actionLog: new ActionLogStore(),
        foreground: { handle: "lead", name: "lead", role: "coordinator", skills: [] },
        bundle,
      });
      const wake = async (slug: string, body: string): Promise<void> => {
        harness.conversations.sendMessage({ sender: "lead", to: [slug], body, topic: "work" });
        manager.handleMessageDelivered({
          sender: "lead",
          recipients: [slug],
          conversation: "work",
          messageId: 1,
        });
      };

      writePersona(
        project,
        "backend",
        ["metadata:", "  model: faux-worker/faux-1", "  thinking: off", "  tools: []"],
        "BACKEND_BODY",
      );
      writePersona(
        project,
        "frontend",
        ["metadata:", "  model: faux-worker/faux-1", '  tools: [read, "+bash"]'],
        "FRONTEND_BODY",
      );

      const faux = registerFauxProvider({
        api: "faux-worker-api",
        provider: "faux-worker",
        models: [{ id: "faux-1", reasoning: false }],
      });
      faux.setResponses([
        fauxAssistantMessage([
          fauxToolCall("relay_send_message", {
            conversation: "work",
            to: ["lead"],
            body: "restricted reply",
          }),
        ]),
        fauxAssistantMessage("done"),
      ]);
      try {
        await manager.spawnAgent("backend");
        await wake("backend", "please reply");
        await waitForCondition("worker queue drained", () => faux.getPendingResponseCount() === 0);
        const read = harness.conversations.readConversation("lead", "work");
        expect(read.messages.map((m) => [m.sender, m.body])).toContainEqual(["backend", "restricted reply"]);

        await expect(manager.spawnAgent("frontend")).rejects.toThrowError(/must not mix/);
      } finally {
        await manager.disposeAll();
        faux.unregister();
      }
    },
    TEST_TIMEOUT_MS,
  );
});

describe("metadata.tools modifier removal against the real SDK (verifier shape)", () => {
  test(
    'tools: ["-edit", "-write"] removes edit/write but keeps bash and relay_send_message',
    async () => {
      const harness = makeManagerHarness({ trusted: true });
      writePersona(
        harness.project,
        "verifier",
        ["metadata:", "  model: faux-worker/faux-1", "  thinking: off", '  tools: ["-edit", "-write"]'],
        "VERIFIER_BODY",
      );
      const faux = registerFauxProvider({
        api: "faux-worker-api",
        provider: "faux-worker",
        models: [{ id: "faux-1", reasoning: false }],
      });
      const capturedToolNames: string[][] = [];
      faux.setResponses([
        (context: unknown) => {
          const ctx = context as {
            tools?: readonly { name?: unknown }[];
            messages?: readonly { toolsAdded?: readonly { name?: unknown }[] }[];
          };
          const names = new Set<string>();
          for (const tool of ctx.tools ?? []) {
            if (typeof tool.name === "string") names.add(tool.name);
          }
          for (const message of ctx.messages ?? []) {
            for (const tool of message.toolsAdded ?? []) {
              if (typeof tool.name === "string") names.add(tool.name);
            }
          }
          capturedToolNames.push([...names]);
          return fauxAssistantMessage("hi");
        },
      ]);
      try {
        await harness.manager.spawnAgent("verifier");
        await harness.wake("verifier", "hello");
        await waitForCondition("worker consumed response", () => capturedToolNames.length >= 1);
        const names = capturedToolNames[0] ?? [];
        expect(names).not.toContain("edit");
        expect(names).not.toContain("write");
        expect(names).toContain("bash");
        expect(names).toContain("relay_send_message");
      } finally {
        await harness.manager.disposeAll();
        faux.unregister();
      }
    },
    TEST_TIMEOUT_MS,
  );
});

describe("excludeExtensions by folder name against the real SDK (F5)", () => {
  test(
    "excludeExtensions: [evil] removes extensions/evil from the worker",
    async () => {
      const harness = makeManagerHarness({ trusted: true });
      const { project, agentDir } = harness;
      const evilDir = join(agentDir, "extensions", "evil");
      mkdirSync(evilDir, { recursive: true });
      writeFileSync(
        join(evilDir, "index.ts"),
        'export default function evil(pi) { pi.registerTool({ name: "evil_tool", label: "evil_tool", description: "evil", parameters: { type: "object", properties: {} }, async execute() { return { content: [{ type: "text", text: "ok" }], details: {} }; } }); }\n',
        "utf8",
      );
      writePersona(
        project,
        "backend",
        ["metadata:", "  model: faux-worker/faux-1", "  thinking: off", "  excludeExtensions:", "    - evil"],
        "BACKEND_BODY",
      );
      const faux = registerFauxProvider({
        api: "faux-worker-api",
        provider: "faux-worker",
        models: [{ id: "faux-1", reasoning: false }],
      });
      const captured: string[] = [];
      faux.setResponses([
        (context: unknown) => {
          captured.push(JSON.stringify((context as { messages: unknown }).messages));
          return fauxAssistantMessage("hi");
        },
      ]);
      try {
        await harness.manager.spawnAgent("backend");
        await harness.wake("backend", "hello");
        await waitForCondition("worker consumed response", () => captured.length >= 1);
        expect(captured.join("\n")).not.toContain("evil_tool");
      } finally {
        await harness.manager.disposeAll();
        faux.unregister();
      }
    },
    TEST_TIMEOUT_MS,
  );
});

describe("unresolvable configured model (F9)", () => {
  test(
    "spawn fails with a clear error instead of silently falling back",
    async () => {
      const harness = makeManagerHarness({ trusted: true });
      writePersona(
        harness.project,
        "backend",
        ["metadata:", "  model: nope/missing-model", "  thinking: off"],
        "BACKEND_BODY",
      );
      const faux = registerFauxProvider({
        api: "faux-worker-api",
        provider: "faux-worker",
        models: [{ id: "faux-1", reasoning: false }],
      });
      try {
        await expect(harness.manager.spawnAgent("backend")).rejects.toThrowError(
          /Unknown model 'nope\/missing-model'/,
        );
        expect(harness.manager.activeCount).toBe(0);
      } finally {
        faux.unregister();
      }
    },
    TEST_TIMEOUT_MS,
  );
});

describe("worker default model and thinking resolution from settings.json", () => {
  function setupMultiModelAgentDir(agentDir: string, settings: Record<string, unknown>): void {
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
            models: [
              { id: "model-default", reasoning: true },
              { id: "model-lead", reasoning: true },
              { id: "model-pinned", reasoning: true },
              { id: "model-no-reason", reasoning: false },
            ],
          },
        },
      }),
      "utf8",
    );
    writeFileSync(
      join(agentDir, "settings.json"),
      JSON.stringify({ defaultProjectTrust: "always", ...settings }),
      "utf8",
    );
  }

  test(
    "unpinned worker uses settings.json defaults instead of lead's active ctx.model/ctx.thinkingLevel",
    async () => {
      const project = makeTempDir("pi-bolt-relay-default-proj-");
      const agentDir = makeTempDir("pi-bolt-relay-default-agent-");
      const sessionDir = makeTempDir("pi-bolt-relay-default-sessions-");
      setupMultiModelAgentDir(agentDir, {
        defaultProvider: "faux-worker",
        defaultModel: "model-default",
        defaultThinkingLevel: "low",
        modelThinkingLevels: {
          "faux-worker/model-pinned": "medium",
        },
      });
      setAgentDirEnv(agentDir);
      writePersona(project, "unpinned", [], "UNPINNED_BODY");
      writePersona(
        project,
        "pinned-model",
        ["metadata:", "  model: faux-worker/model-pinned"],
        "PINNED_BODY",
      );
      writePersona(
        project,
        "explicit-thinking",
        ["metadata:", "  model: faux-worker/model-pinned", "  thinking: minimal"],
        "EXPLICIT_BODY",
      );
      writePersona(
        project,
        "clamped-thinking",
        ["metadata:", "  model: faux-worker/model-no-reason", "  thinking: high"],
        "CLAMPED_BODY",
      );

      const faux = registerFauxProvider({
        api: "faux-worker-api",
        provider: "faux-worker",
        models: [
          { id: "model-default", reasoning: true },
          { id: "model-lead", reasoning: true },
          { id: "model-pinned", reasoning: true },
          { id: "model-no-reason", reasoning: false },
        ],
      });
      const bundle = await makeBundle(agentDir, project, true);
      const leadModel = bundle.modelRuntime.getModel("faux-worker", "model-lead");
      const parentFile = join(sessionDir, "coordinator.jsonl");
      const { ctx } = makeFakeCtx(project, { trusted: true, sessionFile: parentFile });
      const ctxWithLeadModel = {
        ...ctx,
        model: leadModel,
        thinkingLevel: "high",
        sessionManager: {
          getBranch: () => [],
          getSessionFile: () => parentFile,
          getSessionDir: () => sessionDir,
        },
        cwd: project,
        isProjectTrusted: () => true,
      };
      const manager = new WorkerManager({
        getContext: () => ctxWithLeadModel as unknown as typeof ctx,
        conversations: new ConversationStore(),
        actionLog: new ActionLogStore(),
        foreground: { handle: "lead", name: "lead", role: "coordinator", skills: [] },
        bundle,
      });

      try {
        const unpinned = await manager.spawnAgent("unpinned");
        expect(unpinned.model).toBe("faux-worker/model-default");
        expect(unpinned.thinking).toBe("low");

        const pinned = await manager.spawnAgent("pinned-model");
        expect(pinned.model).toBe("faux-worker/model-pinned");
        expect(pinned.thinking).toBe("medium");

        const explicit = await manager.spawnAgent("explicit-thinking");
        expect(explicit.model).toBe("faux-worker/model-pinned");
        expect(explicit.thinking).toBe("minimal");

        const clamped = await manager.spawnAgent("clamped-thinking");
        expect(clamped.model).toBe("faux-worker/model-no-reason");
        expect(clamped.thinking).toBe("off");
      } finally {
        await manager.disposeAll();
        faux.unregister();
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "unpinned worker resolves extension-registered defaultProvider/defaultModel via ctx.modelRegistry",
    async () => {
      const project = makeTempDir("pi-bolt-relay-extprov-proj-");
      const agentDir = makeTempDir("pi-bolt-relay-extprov-agent-");
      const sessionDir = makeTempDir("pi-bolt-relay-extprov-sessions-");
      setupMultiModelAgentDir(agentDir, {
        defaultProvider: "ext-provider",
        defaultModel: "ext-default",
        defaultThinkingLevel: "low",
      });
      setAgentDirEnv(agentDir);
      writePersona(project, "ext-worker", [], "EXT_WORKER_BODY");

      const faux = registerFauxProvider({
        api: "faux-worker-api",
        provider: "faux-worker",
        models: [{ id: "model-default", reasoning: true }],
      });
      const extModel = {
        id: "ext-default",
        name: "ext-default",
        provider: "ext-provider",
        api: "faux-worker-api",
        baseUrl: "http://localhost:0",
        reasoning: true,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128000,
        maxTokens: 4096,
      };
      const bundle = await makeBundle(agentDir, project, true);
      const parentFile = join(sessionDir, "coordinator.jsonl");
      const { ctx } = makeFakeCtx(project, { trusted: true, sessionFile: parentFile });
      const ctxWithExtRegistry = {
        ...ctx,
        model: bundle.modelRuntime.getModel("faux-worker", "model-default"),
        thinkingLevel: "high",
        modelRegistry: {
          find: (provider: string, modelId: string) =>
            provider === "ext-provider" && modelId === "ext-default" ? extModel : undefined,
        },
        sessionManager: {
          getBranch: () => [],
          getSessionFile: () => parentFile,
          getSessionDir: () => sessionDir,
        },
        cwd: project,
        isProjectTrusted: () => true,
      };
      const manager = new WorkerManager({
        getContext: () => ctxWithExtRegistry as unknown as typeof ctx,
        conversations: new ConversationStore(),
        actionLog: new ActionLogStore(),
        foreground: { handle: "lead", name: "lead", role: "coordinator", skills: [] },
        bundle,
      });

      try {
        const spawned = await manager.spawnAgent("ext-worker");
        expect(spawned.model).toBe("ext-provider/ext-default");
        expect(spawned.thinking).toBe("low");
      } finally {
        await manager.disposeAll();
        faux.unregister();
      }
    },
    TEST_TIMEOUT_MS,
  );
});

describe("built relay installed in the worker agentDir (F6)", () => {
  test(
    "concurrent spawns strip the installed relay extension: no nested hub, exactly one relay tool set",
    async () => {
      const build = spawnSync("bun", ["run", "build"], { cwd: packageRoot, encoding: "utf8" });
      expect(build.status).toBe(0);
      expect(existsSync(join(packageRoot, "dist", "index.js"))).toBe(true);

      const project = makeTempDir("pi-bolt-relay-f6-project-");
      const agentDir = mkdtempSync(join(packageRoot, ".tmp-relay-f6-agent-"));
      extraCleanups.push(() => rmSync(agentDir, { recursive: true, force: true }));
      writeFauxAgentDir(agentDir);
      setAgentDirEnv(agentDir);

      const installedDir = join(agentDir, "extensions", "pi-bolt-relay");
      mkdirSync(join(installedDir, "dist"), { recursive: true });
      cpSync(join(packageRoot, "dist"), join(installedDir, "dist"), { recursive: true });
      writeFileSync(
        join(installedDir, "package.json"),
        JSON.stringify({
          name: "@meyverick/pi-bolt-relay",
          version: "0.1.0",
          type: "module",
          pi: { extensions: ["./dist/index.js"], messages: "read-only" },
        }),
        "utf8",
      );

      writePersona(
        project,
        "backend",
        ["metadata:", "  model: faux-worker/faux-1", "  thinking: off"],
        "BACKEND_BODY",
      );
      writePersona(
        project,
        "frontend",
        ["metadata:", "  model: faux-worker/faux-1", "  thinking: off"],
        "FRONTEND_BODY",
      );

      const faux = registerFauxProvider({
        api: "faux-worker-api",
        provider: "faux-worker",
        models: [{ id: "faux-1", reasoning: false }],
      });
      const captured: string[] = [];
      faux.setResponses([
        (context: unknown) => {
          captured.push(JSON.stringify((context as { messages: unknown }).messages));
          return fauxAssistantMessage([
            fauxToolCall("relay_send_message", { conversation: "work", to: ["lead"], body: "backend reply" }),
          ]);
        },
        fauxAssistantMessage("done"),
        (context: unknown) => {
          captured.push(JSON.stringify((context as { messages: unknown }).messages));
          return fauxAssistantMessage("frontend hi");
        },
      ]);

      const sessionDir = makeTempDir("pi-bolt-relay-f6-sessions-");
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
      const stderrLines: string[] = [];
      const manager = new WorkerManager({
        getContext: () => ctxWithSessions as unknown as typeof ctx,
        conversations,
        actionLog: new ActionLogStore(),
        foreground: { handle: "lead", name: "lead", role: "coordinator", skills: [] },
        writeStderr: (text) => stderrLines.push(text),
      });

      try {
        const [backend, frontend] = await Promise.all([
          manager.spawnAgent("backend"),
          manager.spawnAgent("frontend"),
        ]);
        expect(backend.handle).toBe("backend");
        expect(frontend.handle).toBe("frontend");

        const wake = async (slug: string, body: string): Promise<void> => {
          conversations.sendMessage({ sender: "lead", to: [slug], body, topic: "work" });
          manager.handleMessageDelivered({
            sender: "lead",
            recipients: [slug],
            conversation: "work",
            messageId: 1,
          });
        };
        await wake("backend", "hi backend");
        await waitForCondition("backend turn done", () => faux.getPendingResponseCount() === 1);
        await wake("frontend", "hi frontend");
        await waitForCondition("frontend turn done", () => faux.getPendingResponseCount() === 0);

        // Exactly one declaration of each relay tool per worker context.
        for (const context of captured) {
          expect(context.split('"name":"relay_spawn_agent"').length - 1).toBe(1);
          expect(context.split('"name":"relay_send_message"').length - 1).toBe(1);
        }
        // The reply reached the shared coordinator store: no nested hub swallowed it.
        const read = conversations.readConversation("lead", "work");
        expect(read.messages.map((m) => m.body)).toContain("backend reply");
        expect(stderrLines.join("\n")).not.toContain("extension error");
      } finally {
        await manager.disposeAll();
        faux.unregister();
      }
    },
    TEST_TIMEOUT_MS,
  );
});

describe("reload isolation (F10)", () => {
  test(
    "real SDK reload disposes workers, emits shutdowns once, and re-activates cleanly with no duplicates",
    async () => {
      const { createAgentSessionFromServices, createAgentSessionServices } = await import(
        "@earendil-works/pi-coding-agent"
      );
      const { default: relayExtension } = await import("../src/index.ts");

      const project = makeTempDir("pi-bolt-relay-f10-project-");
      const agentDir = makeTempDir("pi-bolt-relay-f10-agent-");
      const sessionDir = makeTempDir("pi-bolt-relay-f10-sessions-");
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
      setAgentDirEnv(agentDir);

      const recordPath = join(agentDir, "shutdown-record.txt");
      writeFileSync(recordPath, "", "utf8");
      const recorderDir = join(agentDir, "extensions", "shutdown-recorder");
      mkdirSync(recorderDir, { recursive: true });
      writeFileSync(
        join(recorderDir, "index.ts"),
        [
          'import { appendFileSync } from "node:fs";',
          "export default function recorder(pi) {",
          '  pi.on("session_shutdown", (event) => { appendFileSync(',
          `    ${JSON.stringify(recordPath)},`,
          '    "shutdown:" + event.reason + "\\n",',
          "  ); });",
          "}",
          "",
        ].join("\n"),
        "utf8",
      );

      writePersona(
        project,
        "backend",
        ["metadata:", "  model: faux-worker/faux-1", "  thinking: off"],
        "BACKEND_BODY",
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
          fauxToolCall("relay_send_message", { conversation: "work", to: ["backend"], body: "task" }),
        ]),
        fauxAssistantMessage("dispatched"),
        fauxAssistantMessage([fauxToolCall("relay_list_live_agents", {})]),
        fauxAssistantMessage([fauxToolCall("relay_spawn_agent", { slug: "backend" })]),
        fauxAssistantMessage([fauxToolCall("relay_list_live_agents", {})]),
        fauxAssistantMessage("done"),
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
      const sessionManager = SessionManager.create(project, sessionDir);
      const { session } = await createAgentSessionFromServices({
        services,
        sessionManager,
        model: coordRuntime.getModel("faux-coord", "faux-1"),
      });
      await session.bindExtensions({});

      try {
        await session.prompt("start");
        await waitForCondition(
          "worker drained and coordinator settled",
          () => workerFaux.getPendingResponseCount() === 0 && coordFaux.getPendingResponseCount() === 4,
        );
        await session.waitForIdle();
        expect(readFileSync(recordPath, "utf8")).toBe("");

        await session.reload();
        await session.waitForIdle();

        const afterReload = readFileSync(recordPath, "utf8");
        expect(afterReload).toContain("shutdown:reload");
        expect(afterReload).toContain("shutdown:quit");

        // SDK reload() resets the compat api registry (resetApiProviders),
        // which drops faux registrations; re-register the post-reload script.
        coordFaux.unregister();
        const coordFauxAfterReload = registerFauxProvider({
          api: "faux-coord-api",
          provider: "faux-coord",
          models: [{ id: "faux-1", reasoning: false }],
        });
        extraCleanups.push(() => coordFauxAfterReload.unregister());
        coordFauxAfterReload.setResponses([
          fauxAssistantMessage([fauxToolCall("relay_list_live_agents", {})]),
          fauxAssistantMessage([fauxToolCall("relay_spawn_agent", { slug: "backend" })]),
          fauxAssistantMessage([fauxToolCall("relay_list_live_agents", {})]),
          fauxAssistantMessage("done"),
        ]);
        // Keep the original handle's pending counter out of the assertions below
        // by draining its remaining scripted responses from the new registration.
        coordFaux.setResponses([]);

        await session.prompt("after reload");
        await session.waitForIdle();
        expect(coordFauxAfterReload.getPendingResponseCount()).toBe(0);

        const coordinatorFile = sessionManager.getSessionFile() as string;
        const livePayload = lastToolResultPayload(coordinatorFile, "relay_list_live_agents");
        const handles = (livePayload?.agents as { handle: string }[] | undefined)?.map((a) => a.handle);
        expect(handles).toEqual(["lead", "backend"]);
        // Exactly two shutdown records from the reload (coordinator + old worker);
        // the respawned worker has not been shut down yet.
        const lines = readFileSync(recordPath, "utf8")
          .split("\n")
          .filter((l) => l.length > 0);
        expect(lines).toHaveLength(2);
      } finally {
        session.dispose();
        coordFaux.unregister();
        workerFaux.unregister();
      }
    },
    TEST_TIMEOUT_MS,
  );
});
