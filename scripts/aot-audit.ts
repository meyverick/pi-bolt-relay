/**
 * AOT-readiness audit for pi-bolt compile (task 7.1).
 *
 * Confirms, against the built `dist/` output and the TypeScript sources:
 * 1. Zero top-level value imports of `@earendil-works/pi-coding-agent`
 *    (type-only imports are erased; the one lazy dynamic import inside
 *    the worker manager is allowed and reported).
 * 2. Every `dist/*.js` module is below pi-bolt compile's 256 KB
 *    per-module cap (source size is the local proxy for bytecode size).
 * 3. Host messages are never mutated: a static scan bans assignments
 *    and mutating calls on `messages`/`entries` host structures, and a
 *    runtime probe drives the built extension against a fake host with
 *    deep-frozen message/entry objects (any mutation attempt throws in
 *    strict-mode ESM and is caught as a failure). The probe covers the
 *    coordinator path and the inline `relay-worker` path (capability
 *    declaration during factory execution, frozen entries through
 *    `agent_before_settle`, frozen tool args through tool logging).
 *    The authoritative
 *    in-vivo proof is the live `PI_CHECK_MESSAGES=1` pi-bolt run (7.2);
 *    this audit is the fast regression gate inside `bun run check`.
 *
 * Documented exception: `event.systemPromptOptions.contextFiles` is
 * the one pi-bolt-sanctioned mutable surface (`before_agent_start`
 * stacking of RELAY-AGENTS.md + persona). It carries context files,
 * not host messages, so the mutation scan deliberately ignores it.
 *
 * Exits non-zero on the first failing category after reporting all
 * violations found in that run.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";

const TARGET = "@earendil-works/pi-coding-agent";
const SIZE_CAP_BYTES = 256 * 1024;
const MUTATING_METHODS: ReadonlySet<string> = new Set([
  "copyWithin",
  "fill",
  "pop",
  "push",
  "reverse",
  "shift",
  "sort",
  "splice",
  "unshift",
]);
const HOST_ROOTS: ReadonlySet<string> = new Set(["context", "ctx", "event", "evt"]);
const MESSAGE_FIELD_NAMES: ReadonlySet<string> = new Set(["content", "role", "text", "timestamp"]);
const MESSAGE_ROOTS: ReadonlySet<string> = new Set(["message", "msg"]);
const ASSIGNMENT_OPERATORS: ReadonlySet<ts.SyntaxKind> = new Set([
  ts.SyntaxKind.EqualsToken,
  ts.SyntaxKind.PlusEqualsToken,
  ts.SyntaxKind.MinusEqualsToken,
  ts.SyntaxKind.AsteriskEqualsToken,
  ts.SyntaxKind.SlashEqualsToken,
  ts.SyntaxKind.PercentEqualsToken,
  ts.SyntaxKind.AsteriskAsteriskEqualsToken,
  ts.SyntaxKind.LessThanLessThanEqualsToken,
  ts.SyntaxKind.GreaterThanGreaterThanEqualsToken,
  ts.SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken,
  ts.SyntaxKind.AmpersandEqualsToken,
  ts.SyntaxKind.BarEqualsToken,
  ts.SyntaxKind.CaretEqualsToken,
]);

const packageRoot = join(import.meta.dir, "..");
const violations: string[] = [];
const notes: string[] = [];

function isTargetSpecifier(specifier: string): boolean {
  return specifier === TARGET || specifier.startsWith(`${TARGET}/`);
}

function rootIdentifierName(node: ts.Node): string | undefined {
  let current: ts.Node = node;
  while (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current)) {
    current = current.expression;
  }
  return ts.isIdentifier(current) ? current.text : undefined;
}

function describeNode(source: ts.SourceFile, node: ts.Node): string {
  const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source));
  return `${line + 1}:${character + 1}`;
}

function isFunctionLike(node: ts.Node): boolean {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node)
  );
}

function checkImportClause(
  source: ts.SourceFile,
  file: string,
  clause: ts.ImportClause | undefined,
  isTypeOnlyDeclaration: boolean,
  node: ts.Node,
): void {
  if (clause === undefined) {
    violations.push(
      `${file}:${describeNode(source, node)}: side-effect import of ${TARGET} loads the host at startup`,
    );
    return;
  }
  if (isTypeOnlyDeclaration || clause.isTypeOnly) return;
  const bindings = clause.namedBindings;
  if (bindings === undefined) return;
  if (ts.isNamespaceImport(bindings)) {
    violations.push(
      `${file}:${describeNode(source, node)}: namespace value import of ${TARGET} (use import type)`,
    );
    return;
  }
  const valueSpecifiers = bindings.elements
    .filter((element) => !element.isTypeOnly)
    .map((element) => element.name.text);
  if (clause.name !== undefined) valueSpecifiers.unshift(clause.name.text);
  if (valueSpecifiers.length > 0) {
    violations.push(
      `${file}:${describeNode(source, node)}: top-level value import(s) of ${TARGET}: ${valueSpecifiers.join(", ")} (use import type, or a lazy dynamic import inside a function)`,
    );
  }
}

function checkSourceFile(file: string): void {
  const text = readFileSync(file, "utf8");
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

  const hostArrayParamsOf = (node: ts.Node, inherited: ReadonlySet<string>): ReadonlySet<string> => {
    if (!isFunctionLike(node)) return inherited;
    const params = (node as ts.FunctionLikeDeclaration).parameters;
    const added: string[] = [];
    for (const param of params) {
      if (ts.isIdentifier(param.name) && (param.name.text === "messages" || param.name.text === "entries")) {
        added.push(param.name.text);
      } else if (ts.isObjectBindingPattern(param.name)) {
        for (const element of param.name.elements) {
          const nameNode = element.name;
          if (!ts.isIdentifier(nameNode)) continue;
          const propName = element.propertyName;
          const localName =
            propName !== undefined && ts.isIdentifier(propName) ? propName.text : nameNode.text;
          if (localName === "messages" || localName === "entries") added.push(localName);
        }
      }
    }
    return added.length === 0 ? inherited : new Set([...inherited, ...added]);
  };

  const visit = (node: ts.Node, insideFunction: boolean, hostArrayParams: ReadonlySet<string>): void => {
    const childInsideFunction = insideFunction || isFunctionLike(node);
    const childHostArrayParams = hostArrayParamsOf(node, hostArrayParams);

    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      if (isTargetSpecifier(node.moduleSpecifier.text)) {
        checkImportClause(source, file, node.importClause, node.importClause?.isTypeOnly ?? false, node);
      }
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      isTargetSpecifier(node.moduleSpecifier.text) &&
      !node.isTypeOnly
    ) {
      const clause = node.exportClause;
      const reExportsValues =
        clause === undefined ||
        !ts.isNamedExports(clause) ||
        clause.elements.some((element) => !element.isTypeOnly);
      if (reExportsValues) {
        violations.push(
          `${file}:${describeNode(source, node)}: value re-export from ${TARGET} loads the host`,
        );
      }
    } else if (ts.isCallExpression(node)) {
      const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequireCall = ts.isIdentifier(node.expression) && node.expression.text === "require";
      const firstArg = node.arguments[0];
      if (
        (isDynamicImport || isRequireCall) &&
        firstArg !== undefined &&
        ts.isStringLiteral(firstArg) &&
        isTargetSpecifier(firstArg.text)
      ) {
        if (isRequireCall) {
          violations.push(
            `${file}:${describeNode(source, node)}: require() of ${TARGET} is not AOT-safe; use a lazy dynamic import inside a function`,
          );
        } else if (!insideFunction) {
          violations.push(
            `${file}:${describeNode(source, node)}: top-level dynamic import of ${TARGET} loads the host at module evaluation`,
          );
        } else {
          notes.push(`${file}:${describeNode(source, node)}: lazy dynamic import of ${TARGET} (allowed)`);
        }
      }
      if (ts.isPropertyAccessExpression(node.expression) && MUTATING_METHODS.has(node.expression.name.text)) {
        const receiver = node.expression.expression;
        const method = node.expression.name.text;
        if (ts.isIdentifier(receiver) && hostArrayParams.has(receiver.text)) {
          violations.push(
            `${file}:${describeNode(source, node)}: mutating call .${method}() on parameter "${receiver.text}" (host message/entry array)`,
          );
        } else if (
          ts.isPropertyAccessExpression(receiver) &&
          (receiver.name.text === "messages" || receiver.name.text === "entries")
        ) {
          const root = rootIdentifierName(receiver);
          if (root !== undefined && HOST_ROOTS.has(root)) {
            violations.push(
              `${file}:${describeNode(source, node)}: mutating call .${method}() on host "${receiver.name.text}" via "${root}"`,
            );
          }
        }
      }
    } else if (ts.isBinaryExpression(node) && ASSIGNMENT_OPERATORS.has(node.operatorToken.kind)) {
      const left = node.left;
      if (ts.isPropertyAccessExpression(left)) {
        const name = left.name.text;
        if (name === "messages" || name === "entries") {
          violations.push(
            `${file}:${describeNode(source, node)}: assignment to ".${name}" (host message/entry structure)`,
          );
        } else if (MESSAGE_FIELD_NAMES.has(name)) {
          const root = rootIdentifierName(left);
          if (root !== undefined && MESSAGE_ROOTS.has(root)) {
            violations.push(
              `${file}:${describeNode(source, node)}: assignment to message field ".${name}" on "${root}"`,
            );
          }
        }
      } else if (ts.isElementAccessExpression(left)) {
        const base = left.expression;
        const baseName = ts.isIdentifier(base)
          ? base.text
          : ts.isPropertyAccessExpression(base)
            ? base.name.text
            : undefined;
        if (baseName === "messages" || baseName === "entries") {
          violations.push(
            `${file}:${describeNode(source, node)}: index assignment on "${baseName}" (host message/entry array)`,
          );
        }
      }
    } else if (ts.isDeleteExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const name = node.expression.name.text;
      if (name === "messages" || name === "entries" || MESSAGE_FIELD_NAMES.has(name)) {
        violations.push(`${file}:${describeNode(source, node)}: delete of host message field ".${name}"`);
      }
    }

    node.forEachChild((child) => visit(child, childInsideFunction, childHostArrayParams));
  };

  visit(source, false, new Set<string>());
}

function listFilesRecursive(dir: string, suffix: string): string[] {
  if (!existsSync(dir)) return [];
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...listFilesRecursive(full, suffix));
    else if (entry.isFile() && entry.name.endsWith(suffix)) found.push(full);
  }
  return found.sort();
}

function deepFreeze(value: unknown): void {
  if (typeof value !== "object" || value === null) return;
  for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  Object.freeze(value);
}

type ProbeTool = {
  name: string;
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal: undefined,
    onUpdate: undefined,
    ctx: unknown,
  ) => Promise<unknown>;
};

type ProbeHandler = (...args: unknown[]) => unknown;

async function runMutationProbe(distEntry: string): Promise<void> {
  const loaded = (await import(pathToFileURL(distEntry).href)) as { default?: unknown };
  if (typeof loaded.default !== "function") {
    violations.push("mutation probe: dist entrypoint has no default factory export");
    return;
  }
  const factory = loaded.default as (pi: unknown) => void;

  const tools = new Map<string, ProbeTool>();
  const handlers = new Map<string, ProbeHandler[]>();
  const fakePi: Record<string, unknown> = {
    registerFlag: () => undefined,
    getFlag: (name: string) => name === "relay",
    registerCapabilities: () => undefined,
    registerTool: (tool: ProbeTool) => {
      tools.set(tool.name, tool);
    },
    registerCommand: () => undefined,
    registerMessageRenderer: () => undefined,
    registerToolRenderer: () => undefined,
    appendEntry: () => undefined,
    sendMessage: () => undefined,
    on: (event: string, handler: ProbeHandler) => {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => undefined;
    },
  };

  const project = mkdtempSync(join(tmpdir(), "pi-bolt-relay-aot-probe-"));
  try {
    mkdirSync(join(project, ".agents"), { recursive: true });
    writeFileSync(join(project, ".agents", ".keep"), "", "utf8");
    const ctx: Record<string, unknown> = {
      cwd: project,
      mode: "tui",
      hasUI: true,
      ui: {
        notify: () => undefined,
        setStatus: () => undefined,
        setWidget: () => undefined,
      },
      isProjectTrusted: () => true,
      isIdle: () => true,
      shutdown: () => undefined,
      sessionManager: {
        getBranch: () => [],
        getSessionFile: () => join(project, "session.jsonl"),
        getSessionDir: () => join(project, "sessions"),
      },
    };

    factory(fakePi);
    for (const handler of handlers.get("session_start") ?? []) {
      await handler({ type: "session_start", reason: "startup" }, ctx);
    }
    if (tools.size === 0) {
      violations.push(
        "mutation probe: relay activation registered no tools against the fake host; probe inconclusive",
      );
      return;
    }

    const frozenMessages = [
      { role: "user", content: [{ type: "text", text: "probe message" }], timestamp: 1 },
      { role: "assistant", content: [{ type: "text", text: "probe reply" }], timestamp: 2 },
    ];
    deepFreeze(frozenMessages);
    const messagesSnapshot = JSON.stringify(frozenMessages);
    const contextFiles = [{ path: join(project, "AGENTS.md"), content: "ROOT" }];
    const beforeStartEvent: Record<string, unknown> = {
      messageType: "user",
      prompt: "probe",
      systemPrompt: "",
      systemPromptOptions: { contextFiles },
      messages: frozenMessages,
    };
    try {
      for (const handler of handlers.get("before_agent_start") ?? []) {
        await handler(beforeStartEvent, ctx);
      }
    } catch (error) {
      violations.push(
        `mutation probe: before_agent_start threw against deep-frozen host messages: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (JSON.stringify(frozenMessages) !== messagesSnapshot) {
      violations.push("mutation probe: before_agent_start mutated host messages");
    }
    if (contextFiles.length < 2) {
      violations.push(
        "mutation probe: before_agent_start no longer stacks context files (expected relay stacking)",
      );
    } else {
      notes.push(
        "mutation probe: before_agent_start left frozen host messages untouched and still stacks context files",
      );
    }

    const frozenEntries = [
      { type: "message", id: "probe-entry", message: { role: "user", content: "probe", timestamp: 3 } },
    ];
    deepFreeze(frozenEntries);
    const entriesSnapshot = JSON.stringify(frozenEntries);
    try {
      for (const handler of handlers.get("agent_before_settle") ?? []) {
        const result = await handler({ entries: frozenEntries }, ctx);
        if (
          result !== undefined &&
          typeof result === "object" &&
          result !== null &&
          "entries" in result &&
          (result as { entries: unknown }).entries === frozenEntries
        ) {
          violations.push(
            "mutation probe: agent_before_settle returned the host entries array itself (must copy)",
          );
        }
      }
    } catch (error) {
      violations.push(
        `mutation probe: agent_before_settle threw against deep-frozen entries: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (JSON.stringify(frozenEntries) !== entriesSnapshot) {
      violations.push("mutation probe: agent_before_settle mutated host entries");
    }
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

type WorkerManagerProbeInstance = {
  registerWorkerExtension: (pi: unknown, record: unknown, host: unknown) => void;
};

type WorkerManagerProbeCtor = new (deps: Record<string, unknown>) => WorkerManagerProbeInstance;

/**
 * Worker-path probe: instantiate the built WorkerManager, run the inline
 * `relay-worker` factory exactly as a pi-bolt-style loader would (capability
 * calls after the factory returns throw), then drive its handlers with
 * deep-frozen entries/tool args. The worker extension declares
 * messages-read-only, so pi-bolt will actually check it in worker sessions;
 * this proves the declaration and that its handlers copy instead of mutate.
 */
async function runWorkerMutationProbe(distDir: string): Promise<void> {
  const workersModule = (await import(pathToFileURL(join(distDir, "workers.js")).href)) as {
    WorkerManager?: WorkerManagerProbeCtor;
  };
  const conversationsModule = (await import(pathToFileURL(join(distDir, "conversations.js")).href)) as {
    ConversationStore?: new () => { sendMessage: (input: Record<string, unknown>) => unknown };
  };
  const actionLogModule = (await import(pathToFileURL(join(distDir, "action-log.js")).href)) as {
    ActionLogStore?: new () => unknown;
  };
  if (
    typeof workersModule.WorkerManager !== "function" ||
    typeof conversationsModule.ConversationStore !== "function" ||
    typeof actionLogModule.ActionLogStore !== "function"
  ) {
    violations.push(
      "worker mutation probe: dist modules missing WorkerManager/ConversationStore/ActionLogStore",
    );
    return;
  }
  const conversations = new conversationsModule.ConversationStore();
  conversations.sendMessage({ sender: "lead", to: ["backend"], body: "probe task", topic: "work" });

  const handlers = new Map<string, ProbeHandler[]>();
  const workerTools = new Map<string, unknown>();
  const capabilityCalls: { caps: unknown; duringFactory: boolean }[] = [];
  let factoryActive = false;
  const fakeWorkerPi: Record<string, unknown> = {
    registerCapabilities: (caps: unknown) => {
      if (!factoryActive) {
        throw new Error("registerCapabilities() called after the worker factory returned");
      }
      capabilityCalls.push({ caps, duringFactory: true });
    },
    registerTool: (tool: { name: string }) => {
      workerTools.set(tool.name, tool);
    },
    on: (event: string, handler: ProbeHandler) => {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => undefined;
    },
  };

  const manager = new workersModule.WorkerManager({
    getContext: () => undefined,
    conversations,
    actionLog: new actionLogModule.ActionLogStore(),
    foreground: { handle: "lead", name: "lead", role: "coordinator", skills: [] },
    coordinatorActivity: () => "idle",
    writeStderr: () => undefined,
  });
  if (typeof manager.registerWorkerExtension !== "function") {
    violations.push(
      "worker mutation probe: WorkerManager.registerWorkerExtension missing in dist/workers.js",
    );
    return;
  }
  const record: Record<string, unknown> = {
    handle: "backend",
    session: { isIdle: true, sendCustomMessage: async () => undefined },
    coordinator: undefined,
  };
  const workerHost: Record<string, unknown> = {
    spawnAgent: async () => {
      throw new Error("workers cannot spawn");
    },
    despawnAgent: async () => {
      throw new Error("workers cannot despawn");
    },
    listLiveAgents: () => [],
  };

  factoryActive = true;
  try {
    manager.registerWorkerExtension(fakeWorkerPi, record, workerHost);
  } catch (error) {
    violations.push(
      `worker mutation probe: relay-worker factory threw: ${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    factoryActive = false;
  }
  const declared = capabilityCalls[0];
  if (
    capabilityCalls.length !== 1 ||
    declared === undefined ||
    declared.duringFactory !== true ||
    JSON.stringify(declared.caps) !== JSON.stringify({ messagesReadOnly: true })
  ) {
    violations.push(
      "worker mutation probe: relay-worker factory did not declare messagesReadOnly during factory execution",
    );
  }

  for (const handler of handlers.get("session_start") ?? []) {
    await handler({ type: "session_start", reason: "startup" }, {});
  }
  if (workerTools.size === 0) {
    violations.push("worker mutation probe: session_start registered no worker tools; probe inconclusive");
    return;
  }

  const frozenEntries = [
    { type: "message", id: "worker-probe-entry", message: { role: "user", content: "probe", timestamp: 4 } },
  ];
  deepFreeze(frozenEntries);
  const entriesSnapshot = JSON.stringify(frozenEntries);
  let settleThrew = false;
  try {
    for (const handler of handlers.get("agent_before_settle") ?? []) {
      const result = await handler({ entries: frozenEntries }, {});
      if (
        result !== undefined &&
        typeof result === "object" &&
        result !== null &&
        "entries" in result &&
        (result as { entries: unknown }).entries === frozenEntries
      ) {
        violations.push(
          "worker mutation probe: agent_before_settle returned the host entries array itself (must copy)",
        );
      }
    }
  } catch (error) {
    settleThrew = true;
    violations.push(
      `worker mutation probe: agent_before_settle threw against deep-frozen entries: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (JSON.stringify(frozenEntries) !== entriesSnapshot) {
    violations.push("worker mutation probe: agent_before_settle mutated host entries");
  } else if (!settleThrew) {
    notes.push("worker mutation probe: frozen entries unchanged through worker agent_before_settle");
  }

  const frozenArgs: Record<string, unknown> = { command: "probe" };
  deepFreeze(frozenArgs);
  const argsSnapshot = JSON.stringify(frozenArgs);
  try {
    for (const handler of handlers.get("tool_execution_start") ?? []) {
      await handler({ toolCallId: "worker-probe-1", toolName: "bash", args: frozenArgs }, {});
    }
  } catch (error) {
    violations.push(
      `worker mutation probe: tool_execution_start threw against frozen args: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (JSON.stringify(frozenArgs) !== argsSnapshot) {
    violations.push("worker mutation probe: tool_execution_start mutated tool args");
  }

  for (const handler of handlers.get("session_shutdown") ?? []) {
    await handler({ type: "session_shutdown", reason: "quit" }, {});
  }
}

async function main(): Promise<void> {
  const failures: string[] = [];
  const report = (label: string, ok: boolean, detail: string): void => {
    console.log(`${ok ? "PASS" : "FAIL"} ${label}: ${detail}`);
    if (!ok) failures.push(label);
  };

  // Package contract: read-only messages + dist entrypoint.
  const manifestPath = join(packageRoot, "package.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    pi?: { extensions?: unknown; messages?: unknown };
  };
  const piField = manifest.pi ?? {};
  report(
    "package contract",
    piField.messages === "read-only" &&
      Array.isArray(piField.extensions) &&
      piField.extensions.includes("./dist/index.js"),
    `"messages"=${String(piField.messages)}, extensions=${JSON.stringify(piField.extensions ?? null)}`,
  );

  // Dist module sizes under the 256 KB AOT cap.
  const distDir = join(packageRoot, "dist");
  const distFiles = listFilesRecursive(distDir, ".js");
  if (distFiles.length === 0) {
    report("dist sizes", false, `no dist/*.js modules under ${distDir}; run bun run build first`);
  } else {
    const sized = distFiles
      .map((file) => ({ file, size: statSync(file).size }))
      .sort((a, b) => b.size - a.size);
    const oversized = sized.filter((entry) => entry.size >= SIZE_CAP_BYTES);
    const largest = sized[0];
    report(
      "dist sizes",
      oversized.length === 0,
      oversized.length === 0
        ? `${sized.length} modules, largest ${largest ? basename(largest.file) : "?"} at ${largest?.size ?? 0} bytes (< ${SIZE_CAP_BYTES})`
        : `oversized modules: ${oversized.map((entry) => `${entry.file} (${entry.size} bytes)`).join(", ")}`,
    );
    for (const entry of sized.slice(0, 3)) {
      notes.push(`dist size: ${entry.file.slice(packageRoot.length + 1)} = ${entry.size} bytes`);
    }

    // Built output must contain no static host import (type imports are erased).
    const staticHostImport = new RegExp(
      `(?:from\\s+|import\\s+)["']${TARGET.replace("/", "\\/")}(?:\\/[^"']*)?["']|require\\(\\s*["']${TARGET.replace("/", "\\/")}`,
    );
    const dynamicHostImport = new RegExp(`import\\(\\s*["']${TARGET.replace("/", "\\/")}`);
    for (const entry of sized) {
      const text = readFileSync(entry.file, "utf8");
      if (staticHostImport.test(text)) {
        violations.push(`${entry.file}: static import/require of ${TARGET} in built output`);
      } else if (dynamicHostImport.test(text)) {
        notes.push(`${entry.file.slice(packageRoot.length + 1)}: dynamic host import (lazy, allowed)`);
      }
    }
  }

  // Source scan: top-level value imports + host-message mutation patterns.
  const srcFiles = listFilesRecursive(join(packageRoot, "src"), ".ts");
  for (const file of srcFiles) checkSourceFile(file);
  const sourceViolations = violations.filter((violation) => /(?:^|[/\\])src[/\\]/.test(violation));
  report(
    "source imports & mutation scan",
    sourceViolations.length === 0,
    sourceViolations.length === 0
      ? `${srcFiles.length} source files clean (type-only host imports; lazy dynamic import only inside functions; no host message/entry mutation patterns)`
      : `${sourceViolations.length} violation(s) listed below`,
  );

  // Runtime frozen-message probes against the built entrypoint and worker.
  const distEntry = join(distDir, "index.js");
  if (existsSync(distEntry)) {
    const before = violations.length;
    await runMutationProbe(distEntry);
    await runWorkerMutationProbe(distDir);
    const probeViolations = violations.slice(before);
    report(
      "runtime mutation probe",
      probeViolations.length === 0,
      probeViolations.length === 0
        ? "deep-frozen host messages/entries unchanged through coordinator and worker handlers; relay-worker declares messagesReadOnly during factory execution"
        : `${probeViolations.length} violation(s) listed below`,
    );
  } else {
    report("runtime mutation probe", false, `missing ${distEntry}; run bun run build first`);
  }

  for (const note of notes) console.log(`NOTE ${note}`);
  const ownViolations = failures.length > 0 || violations.length > 0;
  if (violations.length > 0) {
    console.error("AOT audit violations:");
    for (const violation of violations) console.error(`  - ${violation}`);
  }
  if (ownViolations) {
    console.error("AOT audit FAILED");
    process.exit(1);
  }
  console.log("AOT audit passed");
}

await main();
