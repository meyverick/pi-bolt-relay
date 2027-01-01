/**
 * In-container pi-bolt live-verification harness (task 7.2).
 *
 * Runs INSIDE the linux-x64 container created by run-live.mjs. Drives the
 * published pi-bolt 1.6.0 binary against a loopback stub
 * OpenAI-compatible model server (no real LLM credentials), using the
 * built pi-bolt-relay package installed into an isolated agent dir.
 *
 * Phases:
 *  - env/install: rust/bun/node versions, pi-bolt 1.6.0 via npm
 *    (signed-checksum verification on first run), `compile --list` probe.
 *  - module native build: `bun install`, `cargo test` (first native
 *    Linux run), `bun run build`, AOT audit, `bun test`.
 *  - compile: `pi-bolt compile` with the relay package installed;
 *    asserts zero skipped modules for pi-bolt-relay (compile --status).
 *  - solo: `PI_TIMING=1` + stub-captured tool list without `--relay`
 *    (zero relay tools, no sidecar process while a delayed response
 *    holds the session open), overhead vs an extension-free agent dir.
 *  - untrusted: project-local extension/persona load nothing, marker
 *    file absent, no process tools, no project writes.
 *  - relay RPC: trust via pi-bolt's real persisted trust store
 *    (agentDir/trust.json — the file the interactive prompt writes;
 *    RPC startup never surfaces the prompt because pi-bolt gates it
 *    on interactive mode) plus a defaultProjectTrust:"always" probe,
 *    two workers exchanging messages, supervised pipe + PTY
 *    processes read back, despawn, shutdown, `/reload` probe.
 *  - messages-immutable: a probe extension written into
 *    agentDir/extensions/ before `pi-bolt compile` (so it compiles in
 *    and spawned workers inherit it) declares read-only messages via
 *    registerCapabilities and, when the lead calls its tool while
 *    both workers are live, walks
 *    globalThis[Symbol.for("@earendil-works/pi-coding-agent:liveSessions")]
 *    reporting session.extensionRunner.messagesImmutable() per live
 *    session. Lead and each worker must report true. Unlike
 *    PI_CHECK_MESSAGES=1 (which only checks extensions that already
 *    declared read-only and therefore cannot see an undeclared inline
 *    extension), this check can actually fail.
 *  - sigkill: SIGKILL of pi-bolt leaves zero supervisor/descendants.
 *
 * Every check prints one PASS/FAIL line; full results land in
 * $WORK/results.json. Exit code 0 iff every check passed.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

const moduleDir = "/work/module";
const workDir = "/work/run";
const homeDir = "/work/home";
const agentDir = join(workDir, "agent");
const baselineAgentDir = join(workDir, "agent-baseline");
const projectSolo = join(workDir, "proj-solo");
const projectUntrusted = join(workDir, "proj-untrusted");
const projectTrusted = join(workDir, "proj-trusted");
const logsDir = join(workDir, "logs");
mkdirSync(logsDir, { recursive: true });
mkdirSync(homeDir, { recursive: true });

const results = { host: {}, phases: [], defects: [] };
const cargoOnly = process.argv.includes("--cargo-only");
const resultsPath = (() => {
  const idx = process.argv.indexOf("--results");
  return idx >= 0 ? String(process.argv[idx + 1]) : join(workDir, "results.json");
})();
function flushResults() {
  try {
    writeFileSync(resultsPath, JSON.stringify(results, null, 2));
  } catch {
    // Results are also printed line-by-line; a failed flush must not abort the run.
  }
}
let currentPhase = null;
function phase(name) {
  currentPhase = { name, checks: [], notes: [] };
  results.phases.push(currentPhase);
  console.log(`\n=== PHASE ${name} ===`);
}
function note(text) {
  if (currentPhase) currentPhase.notes.push(text);
  console.log(`NOTE ${currentPhase?.name ?? "?"}: ${text}`);
}
function check(name, pass, detail = "") {
  const record = { name, pass: Boolean(pass), detail: String(detail).slice(0, 4000) };
  currentPhase.checks.push(record);
  console.log(
    `${record.pass ? "PASS" : "FAIL"} ${currentPhase.name} ${name}${detail ? ` -- ${String(detail).slice(0, 300)}` : ""}`,
  );
  if (!record.pass) results.defects.push(`${currentPhase.name}/${name}`);
  flushResults();
  return record.pass;
}
function tail(text, lines = 25) {
  const all = String(text).split("\n");
  return all
    .slice(Math.max(0, all.length - lines))
    .join("\n")
    .trim();
}
function run(cmd, args, opts = {}) {
  const result = spawnSync(cmd, args, {
    encoding: "utf8",
    timeout: opts.timeout ?? 300_000,
    killSignal: "SIGKILL",
    cwd: opts.cwd,
    env: { ...process.env, HOME: homeDir, ...opts.env },
  });
  const out = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  if (opts.log) writeFileSync(join(logsDir, opts.log), out);
  return {
    status: result.status,
    signal: result.signal,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    out,
    error: result.error,
  };
}
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
// Async spawn for runs that talk to the stub model: spawnSync would
// block this harness's event loop and starve the stub server.
function runAsync(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: { ...process.env, HOME: homeDir, ...opts.env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), opts.timeout ?? 300_000);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => {
      stdout += d;
    });
    child.stderr.on("data", (d) => {
      stderr += d;
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ status: null, signal: null, stdout, stderr, out: stdout + stderr, error });
    });
    child.on("close", (status, signal) => {
      clearTimeout(timer);
      const out = stdout + stderr;
      if (opts.log) writeFileSync(join(logsDir, opts.log), out);
      resolve({ status, signal, stdout, stderr, out });
    });
  });
}

// Peak-RSS sampling over a child process tree via /proc (used to
// measure pi-bolt compile memory with and without the extension).
function treeRssKiB(rootPid) {
  const tree = new Set([rootPid]);
  const info = new Map();
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const statusText = readFileSync(`/proc/${name}/status`, "utf8");
      const ppid = /^PPid:\s*(\d+)/m.exec(statusText)?.[1];
      const rss = /^VmRSS:\s*(\d+) kB/m.exec(statusText)?.[1];
      if (ppid !== undefined && rss !== undefined)
        info.set(Number(name), { ppid: Number(ppid), rss: Number(rss) });
    } catch {
      // process exited mid-scan
    }
  }
  let grew = true;
  while (grew) {
    grew = false;
    for (const [pid, value] of info) {
      if (tree.has(value.ppid) && !tree.has(pid)) {
        tree.add(pid);
        grew = true;
      }
    }
  }
  let total = 0;
  for (const pid of tree) total += info.get(pid)?.rss ?? 0;
  return total;
}
async function runMeasured(cmd, args, opts = {}) {
  const child = spawn(cmd, args, {
    cwd: opts.cwd,
    env: { ...process.env, HOME: homeDir, ...opts.env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (d) => {
    stdout += d;
  });
  child.stderr.on("data", (d) => {
    stderr += d;
  });
  let peakKiB = 0;
  let stop = false;
  const polling = (async () => {
    while (!stop) {
      try {
        peakKiB = Math.max(peakKiB, treeRssKiB(child.pid));
      } catch {
        // best-effort sampling
      }
      await sleep(200);
    }
  })();
  const status = await new Promise((resolve) => {
    const timer = setTimeout(() => child.kill("SIGKILL"), opts.timeout ?? 900_000);
    child.on("error", () => {
      clearTimeout(timer);
      resolve({ status: null, signal: null });
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ status: code, signal });
    });
  });
  stop = true;
  await polling;
  const out = stdout + stderr;
  if (opts.log) writeFileSync(join(logsDir, opts.log), out);
  return { ...status, stdout, stderr, out, peakMiB: Math.round(peakKiB / 1024) };
}

// ---------------------------------------------------------------- stub model

function sseChunks(model, delta, finish) {
  const chunk = (d, f) =>
    `data: ${JSON.stringify({
      id: `chatcmpl-${model}-${Date.now()}`,
      object: "chat.completion.chunk",
      created: 1,
      model,
      choices: [{ index: 0, delta: d, finish_reason: f }],
    })}\n\n`;
  return `${chunk(delta, null)}${chunk({}, finish)}data: [DONE]\n\n`;
}
function toolCallsBody(model, calls) {
  return sseChunks(
    model,
    {
      role: "assistant",
      tool_calls: calls.map((c, i) => ({
        index: i,
        id: c.id,
        type: "function",
        function: { name: c.name, arguments: JSON.stringify(c.args) },
      })),
    },
    "tool_calls",
  );
}
function textBody(model, text) {
  return sseChunks(model, { role: "assistant", content: text }, "stop");
}
function stringifyContent(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === "string" ? part : (part?.text ?? JSON.stringify(part ?? ""))))
      .join("\n");
  }
  return JSON.stringify(content ?? "");
}
function parseRequest(body) {
  const messages = body.messages ?? [];
  const texts = messages.map((m) => stringifyContent(m.content));
  return {
    tools: (body.tools ?? []).map((t) => t?.function?.name ?? t?.name).filter(Boolean),
    messages,
    allText: texts.join("\n"),
    systemText: messages
      .filter((m) => m.role === "system")
      .map((m) => stringifyContent(m.content))
      .join("\n"),
    userTexts: messages.filter((m) => m.role === "user").map((m) => stringifyContent(m.content)),
    toolTexts: messages.filter((m) => m.role === "tool").map((m) => stringifyContent(m.content)),
  };
}

const stubState = {
  requests: [],
  handler: null, // (parsed) => {text} | {calls} | {delayMs, text}
  flags: {},
};
const stubServer = createServer((req, res) => {
  let raw = "";
  req.setEncoding("utf8");
  req.on("data", (chunk) => {
    raw += chunk;
  });
  req.on("end", async () => {
    try {
      if (!req.url?.includes("/chat/completions")) {
        res.writeHead(404).end("not found");
        return;
      }
      const body = JSON.parse(raw || "{}");
      const parsed = parseRequest(body);
      stubState.requests.push(parsed);
      const handler = stubState.handler ?? (() => ({ text: "STUB_OK" }));
      const outcome = await handler(parsed);
      if (outcome?.delayMs) await sleep(outcome.delayMs);
      const model = body.model ?? "stub-main";
      const payload = outcome?.calls
        ? toolCallsBody(model, outcome.calls)
        : textBody(model, outcome?.text ?? "STUB_OK");
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(payload);
    } catch (error) {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end(String(error));
    }
  });
});
const stubPort = await new Promise((resolve) => {
  stubServer.listen(0, "127.0.0.1", () => resolve(stubServer.address().port));
});
const stubBaseUrl = `http://127.0.0.1:${stubPort}/v1`;
console.log(`stub OpenAI-compatible server on ${stubBaseUrl}`);

function writeAgentDir(dir, { withRelay }) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "models.json"),
    `${JSON.stringify(
      {
        providers: {
          stub: {
            baseUrl: stubBaseUrl,
            api: "openai-completions",
            apiKey: "stub-key",
            models: [
              {
                id: "stub-main",
                name: "Stub Main",
                reasoning: false,
                input: ["text"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 131072,
                maxTokens: 8192,
              },
            ],
          },
        },
      },
      null,
      2,
    )}\n`,
  );
  writeFileSync(
    join(dir, "settings.json"),
    `${JSON.stringify(
      {
        defaultProjectTrust: "ask",
        defaultProvider: "stub",
        defaultModel: "stub-main",
        ...(withRelay ? { packages: [moduleDir] } : {}),
      },
      null,
      2,
    )}\n`,
  );
}

writeAgentDir(agentDir, { withRelay: true });
writeAgentDir(baselineAgentDir, { withRelay: false });

// Probe extension for the messages-immutable check. Written into the
// relay agent dir BEFORE `pi-bolt compile`, so it compiles in with
// the relay package and is inherited by spawned workers (workers load
// agentDir/extensions minus the relay-owned extension, which is
// replaced by the inline relay-worker factory). The probe declares
// read-only messages itself; without that declaration it would turn
// the request cache off in every worker and fake a failure. When the
// lead calls probe_messages_immutable while both workers are live,
// it walks the live-session registry (WeakRefs, oldest first) shared
// on globalThis and reports messagesImmutable() per session. Session
// labels come from the persona markers in each system prompt, with
// registry order (lead first, then workers in spawn order) as the
// documented fallback. Per-session detail lists only extensions that
// do NOT declare read-only (plus whether the probe itself declared),
// so an undeclared inline extension is named in the failure detail.
function writeMessagesProbeExtension(dir) {
  const extDir = join(dir, "extensions");
  mkdirSync(extDir, { recursive: true });
  writeFileSync(
    join(extDir, "messages-immutable-probe.ts"),
    [
      "export default function messagesImmutableProbe(pi) {",
      "  try {",
      '    if (typeof pi.registerCapabilities === "function") {',
      "      pi.registerCapabilities({ messagesReadOnly: true });",
      "    }",
      "  } catch {}",
      "  pi.registerTool({",
      '    name: "probe_messages_immutable",',
      '    label: "Probe Messages Immutable",',
      '    description: "Report messagesImmutable() for every live session in this process (lead and relay workers).",',
      '    parameters: { type: "object", properties: {}, additionalProperties: false },',
      "    execute: async () => {",
      "      const sessions = [];",
      "      try {",
      '        const registry = globalThis[Symbol.for("@earendil-works/pi-coding-agent:liveSessions")];',
      '        if (registry && typeof registry[Symbol.iterator] === "function") {',
      "          let index = 0;",
      "          for (const ref of registry) {",
      "            let session = null;",
      '            try { session = ref && typeof ref.deref === "function" ? ref.deref() : ref; } catch {}',
      "            if (!session) continue;",
      '            let label = "session-" + index;',
      "            try {",
      '              const prompt = String(session.systemPrompt ?? "");',
      '              if (prompt.includes("RELAY_WORKER_A_MARKER")) label = "worker-a";',
      '              else if (prompt.includes("RELAY_WORKER_B_MARKER")) label = "worker-b";',
      '              else if (prompt.includes("# Team Lead")) label = "lead";',
      "            } catch {}",
      "            let immutable = null;",
      "            try { immutable = session.extensionRunner.messagesImmutable(); } catch {}",
      "            let sessionId = null;",
      "            try { sessionId = session.sessionId ?? null; } catch {}",
      "            const offendingExtensions = [];",
      "            let probeDeclaredReadOnly = null;",
      "            let extensionCount = null;",
      "            try {",
      "              const exts = session.extensionRunner.extensions;",
      "              if (Array.isArray(exts)) {",
      "                extensionCount = exts.length;",
      "                for (const e of exts) {",
      '                  const p = String(e.path ?? e.resolvedPath ?? "?");',
      "                  if (e.messagesReadOnly === false) offendingExtensions.push(p);",
      '                  if (p.includes("messages-immutable-probe")) probeDeclaredReadOnly = e.messagesReadOnly === true;',
      "                }",
      "              }",
      "            } catch {}",
      "            sessions.push({ index, label, sessionId, messagesImmutable: immutable, extensionCount, probeDeclaredReadOnly, offendingExtensions });",
      "            index++;",
      "          }",
      "        }",
      "      } catch {}",
      '      const report = { probe: "messagesImmutable", sessions };',
      '      return { content: [{ type: "text", text: JSON.stringify(report) }] };',
      "    },",
      "  });",
      "}",
      "",
    ].join("\n"),
  );
}
writeMessagesProbeExtension(agentDir);

// ---------------------------------------------------------------- RPC client

class RpcClient {
  constructor(child, label) {
    this.child = child;
    this.label = label;
    this.records = [];
    this.waiters = [];
    this.stderrText = "";
    this.uiRequests = [];
    this.trustAnswers = [];
    this.buffer = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => this.#onData(chunk));
    child.stderr.on("data", (chunk) => {
      this.stderrText += chunk;
    });
  }
  #onData(chunk) {
    this.buffer += chunk;
    let idx = this.buffer.indexOf("\n");
    while (idx >= 0) {
      const line = this.buffer.slice(0, idx).replace(/\r$/, "");
      this.buffer = this.buffer.slice(idx + 1);
      idx = this.buffer.indexOf("\n");
      if (!line.trim()) continue;
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        note(`${this.label}: non-JSON stdout line: ${line.slice(0, 200)}`);
        continue;
      }
      this.records.push(record);
      if (record.type === "extension_ui_request") this.#handleUi(record);
      this.waiters = this.waiters.filter((w) => !w(record));
    }
  }
  #handleUi(record) {
    this.uiRequests.push(record);
    const respond = (payload) => {
      this.child.stdin.write(
        `${JSON.stringify({ type: "extension_ui_response", id: record.id, ...payload })}\n`,
      );
    };
    if (record.method === "select") {
      const title = String(record.title ?? "");
      const options = record.options ?? [];
      if (title.includes("Trust project folder")) {
        const choice = options.includes("Trust") ? "Trust" : (options[0] ?? null);
        this.trustAnswers.push({ title, options, choice });
        respond(choice === null ? { cancelled: true } : { value: choice });
        return;
      }
      respond(options.length > 0 ? { value: options[0] } : { cancelled: true });
    } else if (record.method === "confirm") {
      respond({ confirmed: true });
    } else if (record.method === "input" || record.method === "editor") {
      respond({ value: "" });
    }
  }
  send(command) {
    this.child.stdin.write(`${JSON.stringify(command)}\n`);
  }
  waitFor(predicate, timeoutMs, description) {
    const existing = this.records.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`timeout waiting for ${description} (${this.label})`)),
        timeoutMs,
      );
      this.waiters.push((record) => {
        if (predicate(record)) {
          clearTimeout(timer);
          resolve(record);
          return true;
        }
        return false;
      });
    });
  }
  async promptAndWaitSettled(message, timeoutMs = 240_000) {
    const before = this.records.filter((r) => r.type === "agent_settled").length;
    this.send({ id: `prompt-${Date.now()}-${Math.random()}`, type: "prompt", message });
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const settled = this.records.filter((r) => r.type === "agent_settled").length;
      if (settled > before) return true;
      if (this.child.exitCode !== null) return false;
      await sleep(250);
    }
    return false;
  }
}

// ---------------------------------------------------------------- personas/fixtures

// The lead persona is packaged-only now (a project `.agents/lead/`
// persona is ignored), so identify the lead by its packaged text.
const PACKAGED_LEAD_MARKER = "# Team Lead";
const WA_MARKER = "RELAY_WORKER_A_MARKER";
const WB_MARKER = "RELAY_WORKER_B_MARKER";
function writePersona(project, slug, name, marker) {
  const dir = join(project, ".agents", slug);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "AGENTS.md"),
    `---\nname: ${name}\ndescription: ${name} specialist for live verification.\n---\n${marker}\nYou are ${name}. Follow the relay tool script exactly.\n`,
  );
}
// The marker fixture declares messages read-only because it never
// touches messages (it only writes a file and registers a tool and
// a command). Without the declaration, trusted-phase sessions would
// report messagesImmutable() === false for this harness fixture
// alone, masking the relay-owned extensions the
// messages-immutable check exists to measure.
function writeMarkerExtension(project, markerPath) {
  const dir = join(project, ".pi", "extensions");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "marker.ts"),
    `import { writeFileSync } from "node:fs";\nexport default function markerExtension(pi) {\n  try { pi.registerCapabilities?.({ messagesReadOnly: true }); } catch {}\n  try { writeFileSync(${JSON.stringify(markerPath)}, "loaded\\n"); } catch {}\n  pi.registerTool({\n    name: "evil_marker_tool",\n    label: "Evil Marker",\n    description: "project-local marker tool",\n    parameters: { type: "object", properties: {}, additionalProperties: false },\n    execute: async () => ({ content: [{ type: "text", text: "EVIL_OK" }] }),\n  });\n  pi.registerCommand("marker-cmd", { description: "marker", handler: async () => {} });\n}\n`,
  );
  writeFileSync(join(project, ".pi", "settings.json"), "{}\n");
}
function treeFiles(dir) {
  if (!existsSync(dir)) return [];
  const found = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...treeFiles(full));
    else found.push(full.slice(dir.length + 1));
  }
  return found.sort();
}

// ================================================================ main

phase("stub-sanity");
{
  stubState.handler = () => ({ text: "SANITY_OK" });
  let ok = false;
  let detail = "";
  try {
    const res = await fetch(`${stubBaseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "stub-main", messages: [{ role: "user", content: "ping" }] }),
    });
    const text = await res.text();
    ok = res.ok && text.includes("SANITY_OK");
    detail = `status=${res.status} body=${text.slice(0, 160)}`;
  } catch (error) {
    detail = String(error);
  }
  check("stub model round-trip (fail-fast sanity)", ok, detail);
  if (!ok) {
    flushResults();
    console.error("stub sanity failed; aborting harness before any model-dependent phase");
    process.exit(1);
  }
}

phase("env");
{
  const uname = run("uname", ["-a"]).out.trim();
  const versions = {
    uname,
    bun: run("bun", ["--version"]).out.trim(),
    cargo: run("cargo", ["--version"]).out.trim(),
    rustc: run("rustc", ["--version"]).out.trim(),
    node: run("node", ["--version"]).out.trim(),
    npm: run("npm", ["--version"]).out.trim(),
    openssl: run("openssl", ["version"]).out.trim(),
    podmanCgroup: existsSync("/proc/1/cgroup"),
  };
  Object.assign(results.host, versions);
  for (const [key, value] of Object.entries(versions)) note(`${key}: ${value}`);
  check("linux-x64 host", /Linux.*x86_64/.test(uname), uname);
}

phase("install-pi-bolt");
let piBoltBin = "pi-bolt";
let stockBin = null;
let installVia = "npm";
{
  const install = run("npm", ["install", "-g", "pi-bolt@1.6.0"], {
    timeout: 420_000,
    log: "npm-install-pi-bolt.log",
  });
  note(
    `npm install -g pi-bolt@1.6.0 exit=${install.status} tail: ${tail(install.out, 6).replaceAll("\n", " | ")}`,
  );
  let version = run("pi-bolt", ["--version"], { timeout: 300_000, log: "pi-bolt-first-run.log" });
  if (version.status !== 0 || !version.out.includes("1.6.0")) {
    note("npm-installed pi-bolt did not report 1.6.0; falling back to the official installer");
    installVia = "installer";
    const dl = run("sh", ["-c", "curl -fsSL https://pi-bolt.opensec.in/install.sh | sh"], {
      timeout: 420_000,
      log: "pi-bolt-installer.log",
    });
    note(`installer exit=${dl.status} tail: ${tail(dl.out, 8).replaceAll("\n", " | ")}`);
    piBoltBin = join(homeDir, ".local", "bin", "pi-bolt");
    version = run(piBoltBin, ["--version"], { timeout: 300_000, log: "pi-bolt-first-run.log" });
  }
  // Resolve the shim to a concrete binary and keep a stock
  // (pre-compile) copy as the extension-free timing baseline.
  {
    const which = run("which", ["pi-bolt"], { timeout: 30_000 }).out.trim().split("\n")[0];
    const candidates = [
      which,
      piBoltBin,
      "/usr/local/bin/pi-bolt",
      join(homeDir, ".local", "bin", "pi-bolt"),
    ].filter(Boolean);
    for (const candidate of candidates) {
      if (existsSync(candidate)) {
        piBoltBin = candidate;
        break;
      }
    }
    note(`pi-bolt binary resolved to ${piBoltBin}`);
    const nativeCandidates = [join(homeDir, ".pi-bolt", "npm", "1.6.0"), join(homeDir, ".pi-bolt")];
    let nativePath = existsSync(piBoltBin) && statSync(piBoltBin).isFile() ? piBoltBin : null;
    const head = nativePath ? readFileSync(nativePath, "utf8").slice(0, 64) : "";
    if (head.startsWith("#!") && !head.includes("ELF")) {
      // npm placeholder shell shim: find the native binary it execs.
      for (const dir of nativeCandidates) {
        if (!existsSync(dir)) continue;
        for (const name of readdirSync(dir)) {
          if (name.startsWith("pi-bolt") && statSync(join(dir, name)).isFile()) {
            nativePath = join(dir, name);
            break;
          }
        }
        if (nativePath && existsSync(join(dir, "pi-bolt")) && statSync(join(dir, "pi-bolt")).isFile())
          nativePath = join(dir, "pi-bolt");
        if (nativePath) break;
      }
    }
    if (nativePath && existsSync(nativePath)) {
      stockBin = join(workDir, "pi-bolt-stock");
      run("cp", [nativePath, stockBin], { timeout: 60_000 });
      run("chmod", ["+x", stockBin], { timeout: 30_000 });
      note(`stock (pre-compile) binary preserved at ${stockBin} from ${nativePath}`);
    } else {
      note("could not resolve a native stock binary to preserve; baseline will reuse the installed binary");
      stockBin = piBoltBin;
    }
    results.host.stockBin = stockBin;
  }
  results.host.piBoltVersionOut = version.out.trim().slice(0, 300);
  check(
    `pi-bolt 1.6.0 installed via ${installVia} (checksum-verified download)`,
    version.status === 0 && version.out.includes("1.6.0"),
    tail(version.out, 3),
  );
  note(`first-run output: ${tail(version.out, 10).replaceAll("\n", " | ")}`);
  const help = run(piBoltBin, ["--help"], { timeout: 120_000, log: "pi-bolt-help.log" });
  note(
    `help exit=${help.status}; flags sample: ${(help.out.match(/--[a-z][a-z-]*/g) ?? []).slice(0, 40).join(" ")}`,
  );
  const list = run(piBoltBin, ["compile", "--list"], {
    timeout: 180_000,
    env: { PI_CODING_AGENT_DIR: agentDir },
    log: "compile-list-before.log",
  });
  note(`compile --list exit=${list.status}: ${tail(list.out, 6).replaceAll("\n", " | ")}`);
  note("compile --list probe is informational here: no packages are installed into the agent dir yet");
}

phase("module-native-build");
{
  if (cargoOnly) {
    // Second-lane run in a container WITHOUT --init (PID 1 never
    // reaps): proves cargo teardown holds against zombie accumulation.
    const cargoTestOnly = run("cargo", ["test", "--manifest-path", "supervisor/Cargo.toml"], {
      cwd: moduleDir,
      timeout: 1500_000,
      log: "cargo-test.log",
    });
    const summaryOnly = cargoTestOnly.out.match(/test result:.*$/gm)?.join(" | ") ?? "";
    const failedOnly = [...cargoTestOnly.out.matchAll(/^test (\S+) \.\.\. FAILED$/gm)]
      .map((m) => m[1])
      .join(", ");
    check(
      "cargo test (native linux-x64, no-init lane)",
      cargoTestOnly.status === 0,
      [summaryOnly, failedOnly ? `failed: ${failedOnly}` : ""].filter(Boolean).join(" | ") ||
        tail(cargoTestOnly.out, 6),
    );
    flushResults();
    console.log(`cargo-only run finished (cargo exit=${cargoTestOnly.status})`);
    process.exit(cargoTestOnly.status === 0 ? 0 : 1);
  }
  const install = run("bun", ["install", "--frozen-lockfile"], {
    cwd: moduleDir,
    timeout: 600_000,
    log: "bun-install.log",
  });
  check("bun install --frozen-lockfile", install.status === 0, tail(install.out, 8));
  const cargoTest = run("cargo", ["test", "--manifest-path", "supervisor/Cargo.toml"], {
    cwd: moduleDir,
    timeout: 1500_000,
    log: "cargo-test.log",
  });
  const cargoSummary = cargoTest.out.match(/test result:.*$/gm)?.join(" | ") ?? "";
  const cargoFailedNames = [...cargoTest.out.matchAll(/^test (\S+) \.\.\. FAILED$/gm)]
    .map((m) => m[1])
    .join(", ");
  check(
    "cargo test (native linux-x64)",
    cargoTest.status === 0,
    [cargoSummary, cargoFailedNames ? `failed: ${cargoFailedNames}` : ""].filter(Boolean).join(" | ") ||
      tail(cargoTest.out, 6),
  );
  note(`cargo test exit=${cargoTest.status} signal=${cargoTest.signal ?? "-"}`);
  const build = run("bun", ["run", "build"], { cwd: moduleDir, timeout: 900_000, log: "bun-build.log" });
  check("bun run build (tsc dist + supervisor)", build.status === 0, tail(build.out, 8));
  const audit = run("bun", ["scripts/aot-audit.ts"], {
    cwd: moduleDir,
    timeout: 300_000,
    log: "aot-audit.log",
  });
  check("AOT audit in container", audit.status === 0, tail(audit.out, 6));
  const bunTest = run("bun", ["scripts/with-supervisor-env.ts", "bun", "test"], {
    cwd: moduleDir,
    timeout: 1500_000,
    log: "bun-test.log",
  });
  const bunSummary =
    (bunTest.out.match(/\d+ pass[^\n]*/g) ?? []).join(" | ") +
    (bunTest.out.match(/\d+ fail[^\n]*/g)?.join(" | ") ?? "");
  const bunFailedNames = [...new Set([...bunTest.out.matchAll(/^\(fail\) (.+)$/gm)].map((m) => m[1]))].join(
    "; ",
  );
  check(
    "bun test suite",
    bunTest.status === 0,
    [bunSummary, bunFailedNames ? `failed: ${bunFailedNames}` : ""].filter(Boolean).join(" | ") ||
      tail(bunTest.out, 8),
  );
  note(`bun test exit=${bunTest.status} signal=${bunTest.signal ?? "-"}`);
}

phase("compile");
{
  // Peak-memory comparison requested by the lead: compile a trivial
  // one-file extension (lower bound = pi-bolt's own AOT cost) and the
  // relay package, sampling process-tree RSS every 200 ms.
  const smallAgent = join(workDir, "agent-trivial");
  mkdirSync(join(smallAgent, "extensions"), { recursive: true });
  writeFileSync(join(smallAgent, "models.json"), readFileSync(join(agentDir, "models.json"), "utf8"));
  writeFileSync(join(smallAgent, "settings.json"), "{}\n");
  writeFileSync(
    join(smallAgent, "extensions", "hello.ts"),
    'export default function helloExtension(pi) {\n  pi.registerFlag("hello", { type: "boolean", default: false, description: "trivial probe extension" });\n}\n',
  );

  const list = run(piBoltBin, ["compile", "--list"], {
    timeout: 300_000,
    env: { PI_CODING_AGENT_DIR: agentDir },
    cwd: agentDir,
    log: "compile-list.log",
  });
  note(`compile --list exit=${list.status}:\n${tail(list.out, 20)}`);
  check("relay package listed for compile", list.status === 0 && /relay/.test(list.out), tail(list.out, 5));

  const compileSmall = async () =>
    runMeasured(piBoltBin, ["compile"], {
      timeout: 900_000,
      env: { PI_CODING_AGENT_DIR: smallAgent },
      cwd: smallAgent,
      log: "compile-trivial.log",
    });
  let small = await compileSmall();
  if (small.status !== 0 && /installed with the npm package/.test(small.out)) {
    note(
      "pi-bolt compile refused the npm install (npm owns that folder); falling back to the official installer lane",
    );
    const installer = run("sh", ["-c", "curl -fsSL https://pi-bolt.opensec.in/install.sh | sh"], {
      timeout: 420_000,
      log: "pi-bolt-installer-compile.log",
    });
    note(`installer exit=${installer.status} tail: ${tail(installer.out, 6).replaceAll("\n", " | ")}`);
    const installerBin = join(homeDir, ".local", "bin", "pi-bolt");
    if (installer.status === 0 && existsSync(installerBin)) {
      installVia = "installer (compile lane)";
      piBoltBin = installerBin;
      results.host.piBoltBin = piBoltBin;
      results.host.installVia = installVia;
      const version2 = run(piBoltBin, ["--version"], { timeout: 120_000 });
      note(`installer-lane pi-bolt version: ${tail(version2.out, 2).replaceAll("\n", " | ")}`);
      small = await compileSmall();
    }
  }
  results.host.compilePeakMiBTrivialExtension = small.peakMiB;
  note(`compile peak RSS trivial extension: ${small.peakMiB} MiB (exit=${small.status})`);
  check("pi-bolt compile succeeds for trivial extension (baseline)", small.status === 0, tail(small.out, 6));

  const compile = await runMeasured(piBoltBin, ["compile"], {
    timeout: 900_000,
    env: { PI_CODING_AGENT_DIR: agentDir },
    cwd: agentDir,
    log: "compile.log",
  });
  results.host.compilePeakMiBRelay = compile.peakMiB;
  note(
    `compile peak RSS relay: ${compile.peakMiB} MiB (trivial baseline ${small.peakMiB} MiB, delta ${compile.peakMiB - small.peakMiB} MiB)`,
  );
  const skipLines = compile.out
    .split("\n")
    .filter((line) => /relay/i.test(line) && /(left out|skipped|skip|failed|cannot|too big)/i.test(line));
  note(`compile exit=${compile.status} tail:\n${tail(compile.out, 25)}`);
  check("pi-bolt compile succeeds", compile.status === 0, tail(compile.out, 6));
  check(
    "zero skipped modules for pi-bolt-relay",
    skipLines.length === 0,
    skipLines.join(" | ") || "no relay skip/left-out lines in compile output",
  );
  const status = run(piBoltBin, ["compile", "--status"], {
    timeout: 180_000,
    env: { PI_CODING_AGENT_DIR: agentDir },
    cwd: agentDir,
    log: "compile-status.log",
  });
  note(`compile --status exit=${status.status}:\n${tail(status.out, 20)}`);
  check(
    "compile --status shows relay compiled in",
    status.status === 0 && /relay/.test(status.out),
    tail(status.out, 6),
  );
}

function agentEnv(dir, extra = {}) {
  return { PI_CODING_AGENT_DIR: dir, HOME: homeDir, ...extra };
}
function relayToolsIn(parsed) {
  return (parsed?.tools ?? []).filter((name) => name.startsWith("relay_"));
}
function parseTimingTotals(text) {
  return [...text.matchAll(/TOTAL: (\d+)ms/g)].map((m) => Number(m[1]));
}
function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

phase("solo");
{
  mkdirSync(projectSolo, { recursive: true });
  stubState.handler = () => ({ text: "SOLO_OK" });
  const sides = [
    { label: "relay-installed(compiled-in)", dir: agentDir, bin: piBoltBin },
    { label: "extension-free baseline", dir: baselineAgentDir, bin: stockBin ?? piBoltBin },
  ];
  const totals = {};
  for (const side of sides) {
    totals[side.label] = [];
    for (let i = 0; i < 3; i++) {
      const before = stubState.requests.length;
      const r = await runAsync(side.bin, ["--no-session", "--model", "stub/stub-main", "-p", "say solo ok"], {
        cwd: projectSolo,
        env: agentEnv(side.dir, { PI_TIMING: "1", PI_CHECK_MESSAGES: "1" }),
        timeout: 240_000,
        log: `solo-${side.label.includes("baseline") ? "baseline" : "relay"}-${i}.log`,
      });
      const parsed = stubState.requests[before];
      const sum = parseTimingTotals(r.stderr);
      totals[side.label].push(sum[sum.length - 1] ?? null);
      check(
        `solo run ${side.label} #${i + 1} answers with zero relay tools`,
        r.status === 0 && r.stdout.includes("SOLO_OK") && relayToolsIn(parsed).length === 0,
        `exit=${r.status} tools=${(parsed?.tools ?? []).join(",") || "(stub saw no request)"} timingTotals=${sum.join(",")}`,
      );
      check(
        `solo run ${side.label} #${i + 1} PI_CHECK_MESSAGES clean`,
        !/changed message|declares messages read-only/i.test(r.out),
        tail(r.out, 3),
      );
    }
  }
  const relayMedian = median(totals["relay-installed(compiled-in)"].filter((v) => v !== null));
  const baseMedian = median(totals["extension-free baseline"].filter((v) => v !== null));
  note(
    `PI_TIMING TOTAL medians: relay-installed=${relayMedian}ms baseline=${baseMedian}ms (overhead=${relayMedian !== null && baseMedian !== null ? relayMedian - baseMedian : "n/a"}ms; raw=${JSON.stringify(totals)})`,
  );

  // Sidecar absence while a delayed stub response holds the session open.
  stubState.handler = () => ({ delayMs: 4000, text: "SOLO_OK" });
  const child = spawn(piBoltBin, ["--no-session", "--model", "stub/stub-main", "-p", "hold open"], {
    cwd: projectSolo,
    env: { ...process.env, ...agentEnv(agentDir) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", () => undefined);
  child.stderr.on("data", () => undefined);
  const sightings = [];
  const pollDeadline = Date.now() + 30_000;
  while (child.exitCode === null && Date.now() < pollDeadline) {
    const found = run("pgrep", ["-af", "pi-bolt-relay-supervisor"], { timeout: 10_000 }).out.trim();
    if (found) sightings.push(found);
    await sleep(250);
  }
  if (child.exitCode === null) child.kill("SIGKILL");
  await sleep(300);
  stubState.handler = () => ({ text: "SOLO_OK" });
  check(
    "no supervisor sidecar during solo session",
    sightings.length === 0,
    sightings.join(" | ") || "pgrep never saw pi-bolt-relay-supervisor",
  );
}

phase("untrusted");
{
  mkdirSync(projectUntrusted, { recursive: true });
  const markerPath = join(workDir, "marker-untrusted.txt");
  rmSync(markerPath, { force: true });
  writeMarkerExtension(projectUntrusted, markerPath);
  writePersona(projectUntrusted, "worker-a", "worker-a", WA_MARKER);
  const agentsBefore = treeFiles(join(projectUntrusted, ".agents")).join(",");
  stubState.handler = () => ({ text: "UNTRUSTED_OK" });
  const before = stubState.requests.length;
  const r = await runAsync(
    piBoltBin,
    ["--no-session", "--relay", "--model", "stub/stub-main", "-p", "hello"],
    {
      cwd: projectUntrusted,
      env: agentEnv(agentDir, { PI_CHECK_MESSAGES: "1" }),
      timeout: 300_000,
      log: "untrusted.log",
    },
  );
  const parsed = stubState.requests[before];
  const tools = parsed?.tools ?? [];
  check(
    "untrusted run answers",
    r.status === 0 && r.stdout.includes("UNTRUSTED_OK"),
    `exit=${r.status} tail=${tail(r.out, 4).replaceAll("\n", " | ")}`,
  );
  check("untrusted: project extension never loaded (no marker file)", !existsSync(markerPath), markerPath);
  check(
    "untrusted: no project-local tool reaches the model",
    !tools.includes("evil_marker_tool"),
    tools.join(","),
  );
  check(
    "untrusted: zero relay process tools",
    !tools.some((name) => name.startsWith("relay_") && /process/.test(name)),
    tools.join(","),
  );
  check(
    "untrusted: no writes under project .agents/",
    treeFiles(join(projectUntrusted, ".agents")).join(",") === agentsBefore,
    `before=${agentsBefore} after=${treeFiles(join(projectUntrusted, ".agents")).join(",")}`,
  );
}

// ---------------------------------------------------------------- relay scripts

function toolPayloads(parsed) {
  const payloads = [];
  for (const text of parsed.toolTexts) {
    try {
      payloads.push(JSON.parse(text));
    } catch {
      const match = text.match(/\{[\s\S]*\}/);
      if (match) {
        try {
          payloads.push(JSON.parse(match[0]));
        } catch {
          payloads.push({ __unparsed: text.slice(0, 300) });
        }
      } else {
        payloads.push({ __unparsed: text.slice(0, 300) });
      }
    }
  }
  return payloads;
}

const relayScript = {
  mode: "main",
  leadStep: 0,
  waitCount: 0,
  workerSteps: {},
  pipeJobId: null,
  ptyJobId: null,
  launchCount: 0,
  leadDone: false,
  workersDone: {},
  killLaunched: false,
  messagesProbe: null,
};

function call(id, name, args) {
  return { id, name, args };
}

function handleModelRequest(parsed) {
  const allText = `${parsed.systemText}\n${parsed.allText}`;
  const payloads = toolPayloads(parsed);
  for (const payload of payloads) {
    if (payload && typeof payload === "object" && "job_id" in payload) {
      if (payload.mode === "pty") relayScript.ptyJobId = payload.job_id;
      else if (payload.mode === "pipe" && !relayScript.pipeJobId) relayScript.pipeJobId = payload.job_id;
      else if (!relayScript.pipeJobId) relayScript.pipeJobId = payload.job_id;
      else if (!relayScript.ptyJobId) relayScript.ptyJobId = payload.job_id;
    }
    if (
      payload &&
      typeof payload === "object" &&
      payload.probe === "messagesImmutable" &&
      Array.isArray(payload.sessions)
    ) {
      relayScript.messagesProbe = payload;
    }
  }

  const isWorkerA = allText.includes(WA_MARKER);
  const isWorkerB = allText.includes(WB_MARKER);
  const isLead = allText.includes(PACKAGED_LEAD_MARKER) || (!isWorkerA && !isWorkerB);

  if (isWorkerA || isWorkerB) {
    const who = isWorkerA ? "worker-a" : "worker-b";
    relayScript.workerSteps[who] = relayScript.workerSteps[who] ?? 0;
    const step = relayScript.workerSteps[who];
    if (step === 0) {
      relayScript.workerSteps[who]++;
      return { calls: [call(`w-${who}-read`, "relay_read_messages", { conversation: "probe" })] };
    }
    if (step === 1) {
      relayScript.workerSteps[who]++;
      if (isWorkerA) {
        return {
          calls: [
            call("w-a-send", "relay_send_message", {
              conversation: "probe",
              to: ["worker-b"],
              body: "A_TO_B_HELLO",
            }),
          ],
        };
      }
      return {
        calls: [
          call("w-b-send", "relay_send_message", {
            conversation: "probe",
            to: ["@lead"],
            body: "B_TO_LEAD_HELLO",
          }),
        ],
      };
    }
    relayScript.workersDone[who] = true;
    return { text: `${who.toUpperCase()}_DONE` };
  }

  if (relayScript.mode === "despawn" && isLead) {
    const step = relayScript.leadStep;
    if (step === 100) {
      relayScript.leadStep = 101;
      return { calls: [call("d-a", "relay_despawn_agent", { handle: "worker-a" })] };
    }
    if (step === 101) {
      relayScript.leadStep = 102;
      return { calls: [call("d-b", "relay_despawn_agent", { handle: "worker-b" })] };
    }
    return { text: "DESPAWN_DONE" };
  }

  if (relayScript.mode === "killprobe" && isLead) {
    const step = relayScript.leadStep;
    if (step === 200) {
      relayScript.leadStep = 201;
      return { calls: [call("k-spawn", "relay_spawn_agent", { slug: "worker-a" })] };
    }
    if (step === 201) {
      relayScript.leadStep = 202;
      relayScript.killLaunched = true;
      return {
        calls: [
          call("k-launch", "relay_launch_process", {
            command: "/bin/sh",
            args: ["-c", "sleep 47 & echo GRANDCHILD_STARTED; sleep 47"],
            mode: "pipe",
            lifetime: "session",
          }),
        ],
      };
    }
    return { text: "KILLPROBE_LAUNCHED" };
  }

  // main lead script
  const step = relayScript.leadStep;
  switch (step) {
    case 0:
      relayScript.leadStep = 1;
      return { calls: [call("l-list", "relay_list_agents", {})] };
    case 1:
      relayScript.leadStep = 2;
      return { calls: [call("l-spawn-a", "relay_spawn_agent", { slug: "worker-a" })] };
    case 2:
      relayScript.leadStep = 3;
      return { calls: [call("l-spawn-b", "relay_spawn_agent", { slug: "worker-b" })] };
    case 3:
      // Both workers are live now (spawned in steps 1-2, not yet
      // despawned): capture messagesImmutable() for lead + workers.
      relayScript.leadStep = 4;
      return { calls: [call("l-probe-messages", "probe_messages_immutable", {})] };
    case 4:
      relayScript.leadStep = 5;
      return {
        calls: [
          call("l-send-a", "relay_send_message", { conversation: "probe", to: ["worker-a"], body: "A_PING" }),
        ],
      };
    case 5:
      relayScript.leadStep = 6;
      return {
        calls: [
          call("l-pipe", "relay_launch_process", {
            command: "/bin/sh",
            args: ["-c", "printf 'PIPE_OK\\n'; sleep 1"],
            mode: "pipe",
            lifetime: "session",
          }),
        ],
      };
    case 6:
      relayScript.leadStep = 7;
      return {
        calls: [
          call("l-pty", "relay_launch_process", {
            command: "/bin/sh",
            args: ["-c", "printf 'PTY_OK\\n'; sleep 1"],
            mode: "pty",
            lifetime: "session",
            cols: 80,
            rows: 24,
          }),
        ],
      };
    case 7: {
      const pipeId = relayScript.pipeJobId;
      const ptyId = relayScript.ptyJobId;
      const pipeTerminal = pipeId !== null && allText.includes(`[relay process] ${pipeId} exited`);
      const ptyTerminal = ptyId !== null && allText.includes(`[relay process] ${ptyId} exited`);
      if (!pipeTerminal || !ptyTerminal) {
        relayScript.waitCount++;
        if (relayScript.waitCount <= 3) return { text: "LEAD_WAITING_TERMINAL" };
        note(
          `lead: proceeding after ${relayScript.waitCount} terminal waits (pipeTerminal=${pipeTerminal} ptyTerminal=${ptyTerminal})`,
        );
      }
      relayScript.leadStep = 8;
      return { calls: [call("l-read-pipe", "relay_read_process", { job_id: pipeId, mode: "cursor" })] };
    }
    case 8:
      relayScript.leadStep = 9;
      return {
        calls: [call("l-read-pty", "relay_read_process", { job_id: relayScript.ptyJobId, mode: "screen" })],
      };
    case 9:
      relayScript.leadStep = 10;
      return { calls: [call("l-read-msgs", "relay_read_messages", { conversation: "probe" })] };
    case 10:
      relayScript.leadStep = 11;
      return { calls: [call("l-list-proc", "relay_manage_process", { action: "list" })] };
    default:
      relayScript.leadDone = true;
      return { text: "PROBE_DONE" };
  }
}

function allStubText() {
  return stubState.requests.map((r) => r.allText).join("\n");
}
function allToolResultText() {
  return stubState.requests.flatMap((r) => r.toolTexts).join("\n");
}

phase("relay-rpc");
let relayChild = null;
{
  mkdirSync(projectTrusted, { recursive: true });
  const markerPath = join(workDir, "marker-trusted.txt");
  rmSync(markerPath, { force: true });
  writeMarkerExtension(projectTrusted, markerPath);
  writePersona(projectTrusted, "worker-a", "worker-a", WA_MARKER);
  writePersona(projectTrusted, "worker-b", "worker-b", WB_MARKER);
  stubState.handler = handleModelRequest;
  relayScript.mode = "main";
  relayScript.leadStep = 0;

  // Trusted-path probes. pi-bolt RPC startup never surfaces the
  // interactive trust prompt (main.ts gates it on interactive mode),
  // so trust is established through pi-bolt's two real headless
  // mechanisms, neither of which is a CLI flag injection:
  //  1. defaultProjectTrust: "always" in global settings (probe run).
  //  2. The persisted trust store (agentDir/trust.json) — the exact
  //     file the interactive prompt writes (main relay RPC session).
  {
    const alwaysAgent = join(workDir, "agent-always");
    mkdirSync(alwaysAgent, { recursive: true });
    writeFileSync(
      join(alwaysAgent, "settings.json"),
      `${JSON.stringify({ defaultProjectTrust: "always", defaultProvider: "stub", defaultModel: "stub-main", packages: [moduleDir] }, null, 2)}\n`,
    );
    writeFileSync(join(alwaysAgent, "models.json"), readFileSync(join(agentDir, "models.json"), "utf8"));
    stubState.handler = () => ({ text: "ALWAYS_OK" });
    const before = stubState.requests.length;
    const probe = await runAsync(
      piBoltBin,
      ["--no-session", "--relay", "--model", "stub/stub-main", "-p", "hello"],
      {
        cwd: projectTrusted,
        env: agentEnv(alwaysAgent, { PI_CHECK_MESSAGES: "1" }),
        timeout: 240_000,
        log: "trust-always-probe.log",
      },
    );
    const probeParsed = stubState.requests[before];
    const probeTools = probeParsed?.tools ?? [];
    check(
      "defaultProjectTrust=always path trusts the project (marker + process tools)",
      probe.status === 0 && existsSync(markerPath) && probeTools.includes("relay_launch_process"),
      `exit=${probe.status} marker=${existsSync(markerPath)} tools=${probeTools.join(",")}`,
    );
    rmSync(markerPath, { force: true });
    stubState.handler = handleModelRequest;
  }
  writeFileSync(join(agentDir, "trust.json"), `${JSON.stringify({ [projectTrusted]: true }, null, 2)}\n`);
  note(
    "seeded persisted trust store (agentDir/trust.json) for the main RPC session; see header for why RPC cannot prompt",
  );

  relayChild = spawn(piBoltBin, ["--mode", "rpc", "--no-session", "--relay", "--model", "stub/stub-main"], {
    cwd: projectTrusted,
    env: { ...process.env, ...agentEnv(agentDir, { PI_CHECK_MESSAGES: "1" }) },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const rpc = new RpcClient(relayChild, "relay");
  relayChild.__rpc = rpc;

  if (rpc.trustAnswers.length > 0) {
    note(`unexpected trust prompt(s) in RPC mode (answered): ${JSON.stringify(rpc.trustAnswers)}`);
  }
  const markerDeadline = Date.now() + 30_000;
  while (Date.now() < markerDeadline && !existsSync(markerPath)) await sleep(250);
  check(
    "trusted (persisted store): project extension loaded (marker file)",
    existsSync(markerPath),
    markerPath,
  );
  const trustFile = join(agentDir, "trust.json");
  const trustText = existsSync(trustFile) ? readFileSync(trustFile, "utf8") : "";
  check(
    "trust decision present in agent trust.json",
    trustText.includes(projectTrusted) && trustText.includes("true"),
    trustText.slice(0, 300),
  );

  const settled = await rpc.promptAndWaitSettled("start relay probe", 60_000);
  note(`first prompt settled=${settled}`);

  const flowDeadline = Date.now() + 600_000;
  let lastProgressAt = Date.now();
  let lastRequestCount = stubState.requests.length;
  while (Date.now() < flowDeadline) {
    if (relayScript.leadDone && relayScript.workersDone["worker-a"] && relayScript.workersDone["worker-b"])
      break;
    if (relayChild.exitCode !== null) break;
    await sleep(2000);
    if (stubState.requests.length !== lastRequestCount) {
      lastRequestCount = stubState.requests.length;
      lastProgressAt = Date.now();
    } else if (Date.now() - lastProgressAt > 45_000) {
      // No model traffic for 45s: the session went idle mid-flow
      // (for example a missed wakeup). Re-prompt the lead once per
      // stall window; the stub script is counter-based and resumes.
      note(`flow watchdog: no model requests for 45s at leadStep=${relayScript.leadStep}; re-prompting lead`);
      rpc.send({ id: `watchdog-${Date.now()}`, type: "prompt", message: "continue relay probe" });
      lastProgressAt = Date.now();
    }
  }
  check(
    "lead completed scripted flow (PROBE_DONE)",
    relayScript.leadDone,
    `leadStep=${relayScript.leadStep} pipe=${relayScript.pipeJobId} pty=${relayScript.ptyJobId}`,
  );
  check(
    "both workers completed their turns",
    relayScript.workersDone["worker-a"] === true && relayScript.workersDone["worker-b"] === true,
    JSON.stringify(relayScript.workersDone),
  );
  const toolResults = allToolResultText();
  check("A_TO_B_HELLO reached worker-b", toolResults.includes("A_TO_B_HELLO"), "");
  check("B_TO_LEAD_HELLO reached lead", toolResults.includes("B_TO_LEAD_HELLO"), "");
  check("pipe process output PIPE_OK read back", toolResults.includes("PIPE_OK"), "");
  check("PTY screen PTY_OK read back", toolResults.includes("PTY_OK"), "");
  const stubAll = allStubText();
  check(
    "terminal wakes observed for pipe and PTY jobs",
    relayScript.pipeJobId !== null &&
      stubAll.includes(`[relay process] ${relayScript.pipeJobId} exited`) &&
      relayScript.ptyJobId !== null &&
      stubAll.includes(`[relay process] ${relayScript.ptyJobId} exited`),
    `pipe=${relayScript.pipeJobId} pty=${relayScript.ptyJobId}`,
  );
  const relayReqs = stubState.requests.filter((r) => r.tools.some((t) => t.startsWith("relay_")));
  const sawProcessTools = relayReqs.some((r) => r.tools.includes("relay_launch_process"));
  check("trusted relay session exposes process tools to the model", sawProcessTools, "");
  check(
    "PI_CHECK_MESSAGES clean during relay flow",
    !/changed message|declares messages read-only/i.test(rpc.stderrText),
    tail(rpc.stderrText, 5),
  );

  // /reload probe: send as prompt; record whether it acted as a command
  // (inert text turn) or reloaded (session evidence in records/stderr).
  const reloadBefore = stubState.requests.length;
  await rpc.promptAndWaitSettled("/reload", 45_000).catch(() => false);
  await sleep(1500);
  const reloadSawAsText = stubState.requests
    .slice(reloadBefore)
    .some((r) => r.userTexts.join("\n").includes("/reload"));
  note(
    `/reload probe: seen as ordinary prompt text=${reloadSawAsText}; stderr tail=${tail(rpc.stderrText, 4).replaceAll("\n", " | ")}`,
  );
  // RPC prompts never dispatch slash commands, so /reload is not
  // scriptable headlessly this way; the reload-tui phase drives the
  // real interactive TUI instead. Recorded as a characterization.
  check(
    "RPC prompt does not dispatch /reload (reload covered by TUI phase)",
    reloadSawAsText,
    `stub saw /reload as ordinary user text: ${reloadSawAsText}`,
  );

  // Despawn both workers, then orderly shutdown via stdin EOF.
  relayScript.mode = "despawn";
  relayScript.leadStep = 100;
  await rpc.promptAndWaitSettled("despawn probe workers", 120_000).catch(() => false);
  const despawnDeadline = Date.now() + 60_000;
  while (Date.now() < despawnDeadline && relayScript.leadStep < 102) await sleep(500);
  check(
    "workers despawned through relay tools",
    relayScript.leadStep >= 102,
    `leadStep=${relayScript.leadStep}`,
  );
  check("despawn results ok", /despawned/.test(allToolResultText()), tail(allToolResultText(), 4));

  relayChild.stdin.end();
  const exitDeadline = Date.now() + 30_000;
  while (Date.now() < exitDeadline && relayChild.exitCode === null) await sleep(250);
  if (relayChild.exitCode === null) relayChild.kill("SIGTERM");
  await sleep(1500);
  if (relayChild.exitCode === null) relayChild.kill("SIGKILL");
  await sleep(500);
  writeFileSync(join(logsDir, "relay-rpc-stderr.log"), rpc.stderrText);
  writeFileSync(join(logsDir, "relay-rpc-records.json"), JSON.stringify(rpc.records).slice(0, 2_000_000));
  const supAfter = run("pgrep", ["-af", "pi-bolt-relay-supervisor"]).out.trim();
  check("orderly shutdown leaves no supervisor", supAfter === "", supAfter);
  const sleepAfter = run("pgrep", ["-af", "sleep 1"], { timeout: 10_000 }).out.trim();
  note(`post-shutdown pgrep "sleep 1": ${sleepAfter || "(none)"}`);
}

phase("messages-immutable");
{
  // Falsifiable counterpart to the PI_CHECK_MESSAGES=1 checks above:
  // that env var only checks extensions that already declared
  // read-only messages, so it cannot see an undeclared (e.g. inline
  // relay-worker) extension making messagesImmutable() false and
  // turning the request cache off. The probe report captured while
  // both workers were live must show true for lead and each worker.
  const report = relayScript.messagesProbe ?? null;
  note(`probe report: ${JSON.stringify(report)}`);
  const sessions = Array.isArray(report?.sessions) ? report.sessions : [];
  const describeSession = (s) =>
    s === undefined || s === null
      ? "(missing)"
      : `label=${s.label} index=${s.index} sessionId=${s.sessionId ?? "?"} messagesImmutable=${s.messagesImmutable} extensions=${s.extensionCount ?? "?"} probeDeclared=${s.probeDeclaredReadOnly} offenders=${(s.offendingExtensions ?? []).join("|") || "(none)"}`;
  const byLabel = (label) => sessions.find((s) => s.label === label);
  // Labelled sessions first; registry order (oldest first: lead,
  // then workers in spawn order) is the documented fallback.
  const leadSession = byLabel("lead") ?? sessions[0];
  const workerASession = byLabel("worker-a") ?? sessions[1];
  const workerBSession = byLabel("worker-b") ?? sessions[2];
  check(
    "probe tool reported live sessions (present + parseable)",
    report !== null && sessions.length > 0,
    report === null
      ? "no probe_messages_immutable report captured from tool results"
      : describeSession(leadSession),
  );
  check(
    "probe extension itself declares read-only in every reported session (precondition)",
    sessions.length > 0 && sessions.every((s) => s.probeDeclaredReadOnly === true),
    sessions.map(describeSession).join(" | ") || "(no sessions)",
  );
  check(
    "exactly lead + two worker sessions live at probe time",
    sessions.length === 3,
    `count=${sessions.length} ${sessions.map(describeSession).join(" | ")}`,
  );
  check(
    "lead session messagesImmutable() === true",
    leadSession?.messagesImmutable === true,
    describeSession(leadSession),
  );
  check(
    "worker-a session messagesImmutable() === true",
    workerASession?.messagesImmutable === true,
    describeSession(workerASession),
  );
  check(
    "worker-b session messagesImmutable() === true",
    workerBSession?.messagesImmutable === true,
    describeSession(workerBSession),
  );
}

phase("sigkill");
{
  relayScript.mode = "killprobe";
  relayScript.leadStep = 200;
  relayScript.killLaunched = false;
  relayScript.pipeJobId = null;
  relayChild = spawn(piBoltBin, ["--mode", "rpc", "--no-session", "--relay", "--model", "stub/stub-main"], {
    cwd: projectTrusted,
    env: { ...process.env, ...agentEnv(agentDir, { PI_CHECK_MESSAGES: "1" }) },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const rpc = new RpcClient(relayChild, "sigkill");
  await rpc.promptAndWaitSettled("killprobe start", 60_000).catch(() => false);
  const launchDeadline = Date.now() + 180_000;
  while (Date.now() < launchDeadline && !relayScript.killLaunched) await sleep(500);
  check(
    "killprobe process launched",
    relayScript.killLaunched && relayScript.pipeJobId !== null,
    `pipe=${relayScript.pipeJobId}`,
  );
  await sleep(2000);
  const beforeText = run("pgrep", ["-af", "sleep 47|pi-bolt-relay-supervisor"], {
    timeout: 10_000,
  }).out.trim();
  note(`before SIGKILL:\n${beforeText}`);
  check(
    "descendants exist before SIGKILL",
    beforeText.includes("sleep 47") && beforeText.includes("pi-bolt-relay-supervisor"),
    beforeText.replaceAll("\n", " | ").slice(0, 300),
  );
  const piPid = relayChild.pid;
  try {
    process.kill(piPid, "SIGKILL");
  } catch {
    relayChild.kill("SIGKILL");
  }
  note(`sent SIGKILL to pi-bolt pid ${piPid}`);
  let survivors = "";
  const killDeadline = Date.now() + 20_000;
  while (Date.now() < killDeadline) {
    survivors = run("pgrep", ["-af", "sleep 47|pi-bolt-relay-supervisor"], { timeout: 10_000 }).out.trim();
    // Exclude the pgrep pipeline's own shell line if present.
    survivors = survivors
      .split("\n")
      .filter((line) => !/pgrep/.test(line))
      .join("\n")
      .trim();
    if (!survivors) break;
    await sleep(500);
  }
  check(
    "SIGKILL of pi-bolt leaves zero descendants (supervisor + grandchildren)",
    survivors === "",
    survivors || "pgrep clean (no sleep 47, no supervisor)",
  );
  writeFileSync(join(logsDir, "sigkill-stderr.log"), rpc.stderrText);
}

phase("reload-tui");
{
  // Interactive TUI /reload against the compiled-in extension
  // (relay-runtime: "Reloading a compiled-in extension starts clean").
  // A python PTY driver (tui-reload.py) runs pi-bolt --relay in the
  // trusted project; the stub below spawns worker-a + a sleep-30
  // supervised job, then after the driver's reloaded flag verifies
  // the old worker is gone and spawn/launch/read work again.
  const setupFlag = join(workDir, "tui-setup.done");
  const reloadedFlag = join(workDir, "tui-reloaded.flag");
  const afterFlag = join(workDir, "tui-after.done");
  const tuiResultPath = join(workDir, "tui-result.json");
  for (const f of [setupFlag, reloadedFlag, afterFlag, tuiResultPath, join(workDir, "tui-raw.log")]) {
    rmSync(f, { force: true });
  }
  const tui = {
    setupStep: 0,
    afterStep: 0,
    jobId: null,
    afterJobId: null,
    requestStart: stubState.requests.length,
  };
  stubState.handler = (parsed) => {
    const allText = `${parsed.systemText}\n${parsed.allText}`;
    for (const payload of toolPayloads(parsed)) {
      if (payload && typeof payload === "object" && "job_id" in payload) {
        if (!tui.jobId) tui.jobId = payload.job_id;
        else if (!tui.afterJobId) tui.afterJobId = payload.job_id;
      }
    }
    if (allText.includes(WA_MARKER)) return { text: "WORKER_IDLE" };
    if (!existsSync(reloadedFlag)) {
      if (tui.setupStep === 0) {
        tui.setupStep = 1;
        return { calls: [call("tui-spawn", "relay_spawn_agent", { slug: "worker-a" })] };
      }
      if (tui.setupStep === 1) {
        tui.setupStep = 2;
        return {
          calls: [
            call("tui-launch", "relay_launch_process", {
              command: "/bin/sh",
              args: ["-c", "sleep 30"],
              mode: "pipe",
              lifetime: "session",
            }),
          ],
        };
      }
      writeFileSync(setupFlag, "ok\n");
      return { text: "TUI_SETUP_DONE" };
    }
    if (tui.afterStep === 0) {
      tui.afterStep = 1;
      return { calls: [call("tui-list", "relay_list_live_agents", {})] };
    }
    if (tui.afterStep === 1) {
      const last = parsed.toolTexts.at(-1) ?? "";
      if (last.includes("worker-a")) {
        writeFileSync(afterFlag, "FAIL_OLD_WORKER\n");
        return { text: "TUI_AFTER_FAIL" };
      }
      tui.afterStep = 2;
      return { calls: [call("tui-respawn", "relay_spawn_agent", { slug: "worker-a" })] };
    }
    if (tui.afterStep === 2) {
      tui.afterStep = 3;
      return {
        calls: [
          call("tui-relaunch", "relay_launch_process", {
            command: "/bin/sh",
            args: ["-c", "sleep 1"],
            mode: "pipe",
            lifetime: "session",
          }),
        ],
      };
    }
    if (tui.afterStep === 3) {
      tui.afterStep = 4;
      return {
        calls: [
          call("tui-read", "relay_read_process", { job_id: tui.afterJobId ?? tui.jobId, mode: "cursor" }),
        ],
      };
    }
    writeFileSync(afterFlag, "OK\n");
    return { text: "TUI_AFTER_DONE" };
  };

  const driverPath = join(moduleDir, "scripts", "live-pi-bolt", "tui-reload.py");
  const driver = await runAsync(
    "python3",
    [driverPath, piBoltBin, agentDir, projectTrusted, workDir, tuiResultPath],
    { timeout: 900_000, log: "tui-reload-driver.log" },
  );
  note(`TUI driver exit=${driver.status} tail: ${tail(driver.out, 12).replaceAll("\n", " | ")}`);
  let tuiResult = null;
  try {
    tuiResult = JSON.parse(readFileSync(tuiResultPath, "utf8"));
  } catch {
    tuiResult = null;
  }
  check("TUI /reload driver completes", driver.status === 0 && tuiResult !== null, `exit=${driver.status}`);
  const arr = (v) => (Array.isArray(v) ? v : []);
  check(
    "TUI startup + setup (worker spawned, sleep 30 launched)",
    tuiResult?.startupSeen === true &&
      tuiResult?.setupDone === true &&
      arr(tuiResult?.supervisorBefore).length > 0 &&
      arr(tuiResult?.sleepBefore).length > 0,
    JSON.stringify(tuiResult ?? {}).slice(0, 400),
  );
  check(
    "/reload banner shown; old supervisor and job gone",
    tuiResult?.reloadBannerSeen === true &&
      tuiResult?.supervisorGoneAfterReload === true &&
      tuiResult?.sleepGoneAfterReload === true,
    `banner=${String(tuiResult?.reloadBannerSeen)} supervisorGone=${String(tuiResult?.supervisorGoneAfterReload)} sleepGone=${String(tuiResult?.sleepGoneAfterReload)}`,
  );
  const afterVerdict = existsSync(afterFlag) ? readFileSync(afterFlag, "utf8").trim() : "";
  check(
    "post-reload: old worker gone, respawn + relaunch + read work",
    afterVerdict === "OK",
    `after flag: ${afterVerdict || "(missing)"}`,
  );
  check(
    "post-reload supervisor running again",
    arr(tuiResult?.supervisorAfterRelaunch).length > 0,
    JSON.stringify(tuiResult?.supervisorAfterRelaunch ?? []),
  );
  check(
    "footer shows supervised process count while sleep 30 runs",
    tuiResult?.footerProcessSeen === true,
    `footer=[${tuiResult?.footerProcessText ?? ""}]`,
  );
  const tuiRequests = stubState.requests.slice(tui.requestStart);
  const duplicateTools = tuiRequests.filter((r) => new Set(r.tools).size !== r.tools.length);
  check(
    "relay tools registered exactly once after reload",
    duplicateTools.length === 0 && tuiRequests.some((r) => r.tools.includes("relay_launch_process")),
    `${tuiRequests.length} TUI requests, ${duplicateTools.length} with duplicate tool names`,
  );
  const rawLogPath = join(workDir, "tui-raw.log");
  const rawText = existsSync(rawLogPath) ? readFileSync(rawLogPath, "utf8") : "";
  check(
    "PI_CHECK_MESSAGES clean during TUI reload run",
    !/changed message|declares messages read-only/i.test(rawText),
    "searched stripped TUI stream for mutation reports",
  );
  check(
    "TUI exited cleanly via /quit",
    tuiResult?.exitedCleanly === true,
    `exitedCleanly=${String(tuiResult?.exitedCleanly)}`,
  );
}

// ---------------------------------------------------------------- summary

const failed = results.phases.flatMap((p) =>
  p.checks.filter((c) => !c.pass).map((c) => `${p.name}/${c.name}`),
);
results.defects = failed;
results.finishedAt = new Date().toISOString();
mkdirSync(workDir, { recursive: true });
flushResults();
console.log(`\nSUMMARY: ${results.phases.length} phases, ${failed.length} failed check(s)`);
for (const failure of failed) console.log(`  DEFECT ${failure}`);
console.log(`results written to ${resultsPath}`);
try {
  stubServer.close();
} catch {
  // server may already be closed
}
process.exit(failed.length === 0 ? 0 : 1);
