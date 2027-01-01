import type { AgentToolResult, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type CapturedTool = {
  readonly name: string;
  readonly parameters: unknown;
  readonly execute: (
    toolCallId: string,
    params: never,
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    ctx: ExtensionContext,
  ) => Promise<AgentToolResult<unknown>>;
};

type Handler = (...args: never[]) => unknown;

export type FakePi = {
  readonly pi: ExtensionAPI;
  readonly tools: Map<string, CapturedTool>;
  readonly handlers: Map<string, Handler[]>;
  readonly flags: Map<string, { readonly type: string; readonly default?: unknown }>;
  readonly capabilities: Record<string, unknown>[];
  readonly appended: { readonly customType: string; readonly data?: unknown }[];
  readonly sentMessages: { readonly message: unknown; readonly options?: unknown }[];
  readonly commands: Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>;
  readonly messageRenderers: Map<string, unknown>;
  readonly toolRenderers: unknown[];
};

export function makeFakePi(flagValues: Readonly<Record<string, boolean | string>> = {}): FakePi {
  const tools = new Map<string, CapturedTool>();
  const handlers = new Map<string, Handler[]>();
  const flags = new Map<string, { readonly type: string; readonly default?: unknown }>();
  const capabilities: Record<string, unknown>[] = [];
  const appended: { customType: string; data?: unknown }[] = [];
  const sentMessages: { message: unknown; options?: unknown }[] = [];
  const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
  const messageRenderers = new Map<string, unknown>();
  const toolRenderers: unknown[] = [];

  const pi = {
    registerFlag(name: string, options: { type: string; default?: unknown }): void {
      flags.set(name, options);
    },
    getFlag(name: string): boolean | string | undefined {
      return flagValues[name];
    },
    registerCapabilities(caps: Record<string, unknown>): void {
      capabilities.push(caps);
    },
    registerTool(tool: CapturedTool): void {
      tools.set(tool.name, tool);
    },
    registerCommand(name: string, options: { handler: (args: string, ctx: unknown) => Promise<void> }): void {
      commands.set(name, options);
    },
    registerMessageRenderer(customType: string, renderer: unknown): void {
      messageRenderers.set(customType, renderer);
    },
    registerToolRenderer(resolver: unknown): void {
      toolRenderers.push(resolver);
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
    sendMessage(message: unknown, options?: unknown): void {
      sentMessages.push({ message, options });
    },
  };

  return {
    pi: pi as unknown as ExtensionAPI,
    tools,
    handlers,
    flags,
    capabilities,
    appended,
    sentMessages,
    commands,
    messageRenderers,
    toolRenderers,
  };
}

export async function fireHandlers(fake: FakePi, event: string, ...args: unknown[]): Promise<unknown[]> {
  const results: unknown[] = [];
  for (const handler of fake.handlers.get(event) ?? []) {
    results.push(await (handler as (...a: unknown[]) => unknown)(...args));
  }
  return results;
}

export type FakeCtx = {
  readonly ctx: ExtensionContext;
  readonly notifications: { readonly message: string; readonly level?: string }[];
  readonly statuses: { readonly key: string; readonly text: string | undefined }[];
  readonly shutdownCalls: () => number;
};

export function makeFakeCtx(
  cwd: string,
  options: {
    readonly trusted?: boolean;
    readonly branch?: readonly unknown[];
    readonly sessionFile?: string | undefined;
    readonly idle?: boolean;
    readonly mode?: string;
  } = {},
): FakeCtx {
  const notifications: { message: string; level?: string }[] = [];
  const statuses: { key: string; text: string | undefined }[] = [];
  let shutdownCount = 0;
  const ctx = {
    cwd,
    mode: options.mode ?? "tui",
    hasUI: true,
    ui: {
      notify(message: string, level?: string): void {
        notifications.push({ message, level });
      },
      setStatus(key: string, text: string | undefined): void {
        statuses.push({ key, text });
      },
    },
    isProjectTrusted: () => options.trusted ?? true,
    isIdle: () => options.idle ?? true,
    shutdown: () => {
      shutdownCount += 1;
    },
    sessionManager: {
      getBranch: () => options.branch ?? [],
      getSessionFile: () => options.sessionFile ?? join(cwd, "session.jsonl"),
      getSessionDir: () => join(cwd, "sessions"),
    },
  };
  return {
    ctx: ctx as unknown as ExtensionContext,
    notifications,
    statuses,
    shutdownCalls: () => shutdownCount,
  };
}

const tempDirs: string[] = [];

export function makeTempDir(prefix = "pi-bolt-relay-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  // Every temp project gets its own `.git` marker so project-root
  // resolution stops here and can never walk up to the real user
  // profile's `.agents` (temp folders sit inside the profile, and
  // with a fake HOME the home guard would not match the real one).
  mkdirSync(join(dir, ".git"), { recursive: true });
  tempDirs.push(dir);
  return dir;
}

export function cleanupTempDirs(): void {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function payloadOf(result: AgentToolResult<unknown>): Record<string, unknown> {
  const first = result.content[0];
  if (!first || first.type !== "text") {
    throw new Error("expected a text tool result");
  }
  return JSON.parse(first.text) as Record<string, unknown>;
}

export async function executeTool(
  fake: FakePi,
  name: string,
  params: Record<string, unknown>,
  ctx: ExtensionContext,
): Promise<AgentToolResult<unknown>> {
  const tool = fake.tools.get(name);
  if (!tool) throw new Error(`tool ${name} is not registered`);
  return tool.execute("call-1", params as never, undefined, undefined, ctx);
}
