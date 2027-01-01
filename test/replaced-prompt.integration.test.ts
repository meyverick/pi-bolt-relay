/**
 * Regression tests for `keep-lead-context-with-replaced-prompts`:
 * an extension that replaces the whole system prompt from
 * `before_agent_start` (as pi-memory does, returning
 * `{ systemPrompt: event.systemPrompt + ... }`) must not make Pi
 * drop the packed relay context files. Real SDK sessions driven by
 * faux providers; assertions run on the system prompt the provider
 * actually receives.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import {
  createAgentSessionFromServices,
  createAgentSessionServices,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ActionLogStore } from "../src/action-log.ts";
import { LEAD_PERSONA_TEXT } from "../src/embedded-resources.generated.ts";
import { parseAndValidateAgentFrontmatter } from "../src/frontmatter.ts";
import { ConversationStore } from "../src/conversations.ts";
import relayExtension from "../src/index.ts";
import { WorkerManager, type RelayWorkerBundle } from "../src/workers.ts";
import { cleanupTempDirs, makeFakeCtx, makeTempDir } from "./fakes.ts";

const TEST_TIMEOUT_MS = 60_000;
const STANDIN_MARKER = "STANDIN_REPLACED_PROMPT_MARKER";
const PERSONA_TAG = '<project_instructions path="pi-bolt-relay:personas/lead/AGENTS.md">';
const RELAY_TAG = '<project_instructions path="pi-bolt-relay:resources/RELAY-AGENTS.md">';
const PERSONA_MARKER = "You are the project's team coordinator.";
const RELAY_MARKER = "# Relay Coordination and Process Supervision";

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

/** pi-memory-style stand-in: replaces the prompt, built from the current one. */
function standinExtension(pi: ExtensionAPI): void {
  pi.on("before_agent_start", (event) => ({
    systemPrompt: `${event.systemPrompt}\n${STANDIN_MARKER}`,
  }));
}

function packagedPersonaBody(): string {
  const parsed = parseAndValidateAgentFrontmatter(LEAD_PERSONA_TEXT);
  if (!parsed.ok) throw new Error("packaged lead persona must parse");
  return parsed.body;
}

/** Stand-in loaded first whose replacement prompt merely quotes the persona body. */
function quotingExtension(pi: ExtensionAPI): void {
  pi.on("before_agent_start", (event) => ({
    systemPrompt: `${event.systemPrompt}\n${STANDIN_MARKER}\nQUOTED_PERSONA_BODY:\n${packagedPersonaBody()}`,
  }));
}

type CapturedSystem = {
  readonly text: string;
  /** True when the provider received structured sections (prompt not replaced). */
  readonly structured: boolean;
};

/** Mirror of pi-ai's getSystemMessageText over a captured provider context. */
function captureSystem(context: unknown): CapturedSystem {
  const ctx = context as { systemPrompt?: unknown; messages?: unknown[] };
  if (typeof ctx.systemPrompt === "string" && ctx.systemPrompt.length > 0) {
    return { text: ctx.systemPrompt, structured: false };
  }
  const sys = (ctx.messages ?? []).find(
    (m) => typeof m === "object" && m !== null && (m as { role?: unknown }).role === "system",
  ) as { content?: unknown; sections?: Record<string, string | null> } | undefined;
  if (!sys) return { text: "", structured: false };
  const parts: string[] = [];
  const content = sys.content;
  if (typeof content === "string") {
    if (content.length > 0) parts.push(content);
  } else if (Array.isArray(content)) {
    for (const block of content) {
      const text = (block as { text?: unknown } | null)?.text;
      if (typeof text === "string") parts.push(text);
    }
  }
  let structured = false;
  for (const [name, text] of Object.entries(sys.sections ?? {})) {
    if (text !== null && text !== undefined) {
      structured = true;
      if (name === "preamble" && typeof text === "string") parts.push(text);
      else parts.push(String(text));
    }
  }
  return { text: parts.join("\n\n"), structured };
}

function countOccurrences(text: string, needle: string): number {
  let count = 0;
  let index = text.indexOf(needle);
  while (index >= 0) {
    count += 1;
    index = text.indexOf(needle, index + needle.length);
  }
  return count;
}

async function waitForCondition(label: string, condition: () => boolean, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`timed out waiting for: ${label}`);
}

const savedEnv: Record<string, string | undefined> = {};
const savedEnvKeys = ["PI_CODING_AGENT_DIR", "HOME", "USERPROFILE"] as const;

function setFakeEnv(agentDir: string, homeDir: string): void {
  for (const key of savedEnvKeys) {
    if (!(key in savedEnv)) savedEnv[key] = process.env[key];
  }
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.HOME = homeDir;
  process.env.USERPROFILE = homeDir;
}

function restoreEnv(): void {
  for (const key of savedEnvKeys) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
    delete savedEnv[key];
  }
}

afterEach(() => {
  restoreEnv();
  cleanupTempDirs();
});

function expectLeadContext(captured: CapturedSystem, standinExpected: boolean): void {
  expect(captured.text).toContain(PERSONA_MARKER);
  expect(captured.text).toContain(RELAY_MARKER);
  expect(countOccurrences(captured.text, PERSONA_TAG)).toBe(1);
  expect(countOccurrences(captured.text, RELAY_TAG)).toBe(1);
  expect(countOccurrences(captured.text, STANDIN_MARKER)).toBe(standinExpected ? 1 : 0);
}

async function runCoordinatorPrompt(
  order: "before" | "after" | "none",
  standin: (pi: ExtensionAPI) => void = standinExtension,
): Promise<{ captured: CapturedSystem[] }> {
  const project = makeTempDir("pi-bolt-relay-replaced-project-");
  const agentDir = makeTempDir("pi-bolt-relay-replaced-agent-");
  const homeDir = makeTempDir("pi-bolt-relay-replaced-home-");
  const sessionDir = makeTempDir("pi-bolt-relay-replaced-sessions-");
  writeFauxAgentDir(agentDir, [{ id: "faux-coord", api: "replaced-coord-api" }]);
  setFakeEnv(agentDir, homeDir);

  const coordFaux = registerFauxProvider({
    api: "replaced-coord-api",
    provider: "faux-coord",
    models: [{ id: "faux-1", reasoning: false }],
  });
  const captured: CapturedSystem[] = [];
  coordFaux.setResponses([
    (context: unknown) => {
      captured.push(captureSystem(context));
      return fauxAssistantMessage("hello");
    },
  ]);

  const factories =
    order === "before"
      ? [standin, relayExtension]
      : order === "after"
        ? [relayExtension, standin]
        : [relayExtension];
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
      extensionFactories: factories,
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
    await session.waitForIdle();
  } finally {
    session.dispose();
    coordFaux.unregister();
  }
  return { captured };
}

describe("lead context alongside a prompt-replacing extension", () => {
  test(
    "extension loaded before the relay replaces the prompt",
    async () => {
      const before = await runCoordinatorPrompt("before");
      expect(before.captured).toHaveLength(1);
      expectLeadContext(before.captured[0] as CapturedSystem, true);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "extension loaded after the relay replaces the prompt built from the current one",
    async () => {
      const after = await runCoordinatorPrompt("after");
      expect(after.captured).toHaveLength(1);
      expectLeadContext(after.captured[0] as CapturedSystem, true);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "replacer quoting the persona body still gets the tagged persona block",
    async () => {
      const { captured } = await runCoordinatorPrompt("before", quotingExtension);
      expect(captured).toHaveLength(1);
      expectLeadContext(captured[0] as CapturedSystem, true);
      // The raw quote stays, and the relay adds exactly one tagged copy.
      expect(countOccurrences((captured[0] as CapturedSystem).text, packagedPersonaBody())).toBe(2);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "no stand-in: persona and instructions ride as context files, prompt not replaced",
    async () => {
      const { captured } = await runCoordinatorPrompt("none");
      expect(captured).toHaveLength(1);
      expectLeadContext(captured[0] as CapturedSystem, false);
      expect((captured[0] as CapturedSystem).structured).toBe(true);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a wake-up turn started by a worker's relay message keeps the lead context",
    async () => {
      const project = makeTempDir("pi-bolt-relay-wake-project-");
      const agentDir = makeTempDir("pi-bolt-relay-wake-agent-");
      const homeDir = makeTempDir("pi-bolt-relay-wake-home-");
      const sessionDir = makeTempDir("pi-bolt-relay-wake-sessions-");
      writeFauxAgentDir(agentDir, [
        { id: "faux-coord", api: "wake-coord-api" },
        { id: "faux-worker", api: "wake-worker-api" },
      ]);
      setFakeEnv(agentDir, homeDir);
      writePersona(
        project,
        "backend",
        ["  model: faux-worker/faux-1", "  thinking: off"],
        "BACKEND_PERSONA_BODY_MARKER",
      );

      const coordFaux = registerFauxProvider({
        api: "wake-coord-api",
        provider: "faux-coord",
        models: [{ id: "faux-1", reasoning: false }],
      });
      const workerFaux = registerFauxProvider({
        api: "wake-worker-api",
        provider: "faux-worker",
        models: [{ id: "faux-1", reasoning: false }],
      });
      const capturedCoord: CapturedSystem[] = [];
      const captureCoord = (
        context: unknown,
        response: ReturnType<typeof fauxAssistantMessage>,
      ): ReturnType<typeof fauxAssistantMessage> => {
        capturedCoord.push(captureSystem(context));
        return response;
      };
      coordFaux.setResponses([
        (context: unknown) =>
          captureCoord(
            context,
            fauxAssistantMessage([fauxToolCall("relay_spawn_agent", { slug: "backend" })]),
          ),
        (context: unknown) =>
          captureCoord(
            context,
            fauxAssistantMessage([
              fauxToolCall("relay_send_message", {
                conversation: "work",
                to: ["backend"],
                body: "task: reply",
              }),
            ]),
          ),
        (context: unknown) => captureCoord(context, fauxAssistantMessage("dispatched")),
        (context: unknown) =>
          captureCoord(
            context,
            fauxAssistantMessage([fauxToolCall("relay_read_messages", { conversation: "work" })]),
          ),
        (context: unknown) => captureCoord(context, fauxAssistantMessage("verified")),
      ]);
      workerFaux.setResponses([
        fauxAssistantMessage([fauxToolCall("relay_read_messages", { conversation: "work" })]),
        fauxAssistantMessage([
          fauxToolCall("relay_send_message", { conversation: "work", to: ["lead"], body: "worker done" }),
        ]),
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
          // Stand-in first: the load order that replaced the lead prompt.
          extensionFactories: [standinExtension, relayExtension],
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
          "queues drained",
          () => workerFaux.getPendingResponseCount() === 0 && coordFaux.getPendingResponseCount() === 0,
        );
        await session.waitForIdle();

        // Responses 1-3 are the user turn; 4-5 are the relay wake-up turn.
        expect(capturedCoord.length).toBeGreaterThanOrEqual(4);
        expectLeadContext(capturedCoord[0] as CapturedSystem, true);
        expectLeadContext(capturedCoord[3] as CapturedSystem, true);
      } finally {
        session.dispose();
        coordFaux.unregister();
        workerFaux.unregister();
      }
    },
    TEST_TIMEOUT_MS,
  );
});

describe("spawned workers alongside a prompt-replacing extension", () => {
  test(
    "worker keeps its persona and the shared instructions",
    async () => {
      const project = makeTempDir("pi-bolt-relay-worker-project-");
      const agentDir = makeTempDir("pi-bolt-relay-worker-agent-");
      const homeDir = makeTempDir("pi-bolt-relay-worker-home-");
      const sessionDir = makeTempDir("pi-bolt-relay-worker-sessions-");
      writeFauxAgentDir(agentDir, [{ id: "faux-worker", api: "wake-worker-api" }]);
      setFakeEnv(agentDir, homeDir);
      writePersona(
        project,
        "backend",
        ["  model: faux-worker/faux-1", "  thinking: off"],
        "BACKEND_PERSONA_BODY_MARKER",
      );
      const standinDir = join(agentDir, "extensions", "standin");
      mkdirSync(standinDir, { recursive: true });
      writeFileSync(
        join(standinDir, "index.ts"),
        [
          "export default function standinExtension(pi) {",
          '  pi.on("before_agent_start", (event) => ({',
          `    systemPrompt: event.systemPrompt + "\\n${STANDIN_MARKER}",`,
          "  }));",
          "}",
          "",
        ].join("\n"),
        "utf8",
      );

      const workerFaux = registerFauxProvider({
        api: "wake-worker-api",
        provider: "faux-worker",
        models: [{ id: "faux-1", reasoning: false }],
      });
      const captured: CapturedSystem[] = [];
      workerFaux.setResponses([
        (context: unknown) => {
          captured.push(captureSystem(context));
          return fauxAssistantMessage("backend hello");
        },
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
        model: modelRuntime.getModel("faux-worker", "faux-1"),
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
        conversations.sendMessage({ sender: "lead", to: ["backend"], body: "hi backend", topic: "work" });
        manager.handleMessageDelivered({
          sender: "lead",
          recipients: ["backend"],
          conversation: "work",
          messageId: 1,
        });
        await waitForCondition("worker turn done", () => captured.length >= 1);
        const text = (captured[0] as CapturedSystem).text;
        expect(text).toContain("BACKEND_PERSONA_BODY_MARKER");
        expect(text).toContain(RELAY_MARKER);
        expect(text).toContain(STANDIN_MARKER);
      } finally {
        await manager.disposeAll();
        workerFaux.unregister();
      }
    },
    TEST_TIMEOUT_MS,
  );
});
