/**
 * TS-to-sidecar integration tests against the real Rust binary.
 * The binary MUST exist (scripts/build-supervisor.ts runs before
 * `bun test` in the test lane); a missing binary fails these tests
 * instead of skipping.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProcessPolicy, type PendingProcessEvent } from "../src/process-policy.ts";
import { resolveSupervisorBinary, SidecarClient } from "../src/sidecar-client.ts";
import { cleanupTempDirs, makeTempDir } from "./fakes.ts";

const TEST_TIMEOUT_MS = 60_000;
const clients: SidecarClient[] = [];
const policies: ProcessPolicy[] = [];
const hostProcesses: ChildProcess[] = [];

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  // A zombie still answers signal 0 but is dead. On Linux hosts whose
  // PID 1 does not reap (containers), killed descendants linger as
  // zombies — count state Z as dead, keep every live state strict.
  if (existsSync(`/proc/${pid}/stat`)) {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const state = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0];
      return state !== "Z";
    } catch {
      return false;
    }
  }
  try {
    const out = execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).trim();
    return !out.startsWith("Z");
  } catch {
    return false;
  }
}

async function waitForCondition(label: string, condition: () => boolean, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`timed out waiting for: ${label}`);
}

function makePolicy(routed: PendingProcessEvent[]): ProcessPolicy {
  const client = new SidecarClient({});
  clients.push(client);
  const policy = new ProcessPolicy({
    client,
    foregroundHandle: "lead",
    isAuthorized: () => true,
    isLiveParticipant: (handle) => handle === "lead" || handle === "backend" || handle === "qa",
    onProcessEvent: (item) => {
      routed.push(item);
    },
  });
  policies.push(policy);
  return policy;
}

afterEach(async () => {
  for (const host of hostProcesses.splice(0)) {
    try {
      host.kill("SIGKILL");
    } catch {
      // already gone
    }
  }
  for (const policy of policies.splice(0)) {
    await policy.dispose().catch(() => undefined);
  }
  for (const client of clients.splice(0)) {
    await client.dispose().catch(() => undefined);
  }
  cleanupTempDirs();
});

describe("real supervisor binary", () => {
  test("binary resolves to the pinned freshly-built debug binary (fail, never skip)", () => {
    const pinned = process.env.PI_RELAY_SUPERVISOR_BIN;
    expect(pinned, "PI_RELAY_SUPERVISOR_BIN must be pinned by scripts/with-supervisor-env.ts").toBeDefined();
    expect(pinned).toContain(join("supervisor", "target", "debug"));
    expect(existsSync(pinned as string)).toBe(true);
    expect(resolveSupervisorBinary({})).toBe(pinned);
  });
});

describe("pipe jobs through the policy", () => {
  test(
    "launch echo job: cursor reads split streams, search finds text, stop finalizes",
    async () => {
      const routed: PendingProcessEvent[] = [];
      const policy = makePolicy(routed);
      const launched = await policy.launch("lead", {
        command: process.execPath,
        args: ["-e", "console.log('out-one'); console.error('err-one'); console.log('out-two');"],
      });
      expect(launched.job_id).toMatch(/^job-/);

      let combined = "";
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        const read = await policy.readProcess("lead", launched.job_id, { mode: "cursor", stream: "stdout" });
        combined += String(read.out_text ?? read.text ?? "");
        const status = await policy.status(launched.job_id);
        if (status.state === "exited") break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(combined).toContain("out-one");
      expect(combined).toContain("out-two");

      const stderr = await policy.readProcess("qa", launched.job_id, { mode: "cursor", stream: "stderr" });
      expect(String(stderr.text ?? "")).toContain("err-one");

      const search = await policy.readProcess("qa", launched.job_id, { mode: "search", pattern: "out-two" });
      expect(search.returned_count).toBeGreaterThanOrEqual(1);

      const exited = routed.filter((item) => item.text.includes("exited"));
      expect(exited.length).toBeGreaterThanOrEqual(1);
      expect(exited[0]?.agent).toBe("lead");
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "interactive pipe echo: line input round-trips and EOF closes stdin cleanly",
    async () => {
      const routed: PendingProcessEvent[] = [];
      const policy = makePolicy(routed);
      const dir = makeTempDir("pi-bolt-relay-echo-");
      const script = join(dir, "echo.mjs");
      writeFileSync(
        script,
        [
          'console.log("ready");',
          'process.stdin.setEncoding("utf8");',
          "let buf = '';",
          "process.stdin.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); console.log('got:' + line); } });",
          "process.stdin.on('end', () => { console.log('bye'); process.exit(0); });",
          "setInterval(() => {}, 1000);",
          "",
        ].join("\n"),
        "utf8",
      );
      const launched = await policy.launch("backend", { command: process.execPath, args: [script] });

      const sent = await policy.sendInput("backend", launched.job_id, {
        kind: "line",
        data: "hello-sidecar",
      });
      expect(sent.status).toBe("ok");

      let combined = "";
      const echoDeadline = Date.now() + 15_000;
      while (!combined.includes("got:hello-sidecar") && Date.now() < echoDeadline) {
        const read = await policy.readProcess("backend", launched.job_id, { mode: "cursor" });
        combined += String(read.text ?? "");
        if (!combined.includes("got:hello-sidecar")) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      }
      expect(combined).toContain("got:hello-sidecar");

      const eof = await policy.sendInput("backend", launched.job_id, { kind: "eof" });
      expect(eof.status).toBe("ok");
      const afterEof = await policy.sendInput("backend", launched.job_id, { kind: "text", data: "late" });
      expect(afterEof.status).toBe("closed");

      await waitForCondition(
        "job exited after EOF",
        () => policy.getJob(launched.job_id)?.state === "exited",
      );
    },
    TEST_TIMEOUT_MS,
  );
});

describe("PTY jobs through the policy", () => {
  test(
    "menu script: snapshot shows lines, Down+Enter keys register, snapshot stays clean text",
    async () => {
      const routed: PendingProcessEvent[] = [];
      const policy = makePolicy(routed);
      const dir = makeTempDir("pi-bolt-relay-pty-");
      const script = join(dir, "menu.mjs");
      writeFileSync(
        script,
        [
          "process.stdout.write('1. One\\n2. Two\\n');",
          "let downs = 0;",
          "process.stdin.on('data', (d) => {",
          "  const s = d.toString();",
          "  downs += (s.match(/\\x1b\\[B/g) || []).length;",
          "  if (s.includes('\\r') || s.includes('\\n')) {",
          "    process.stdout.write('COUNT=' + downs + '\\n');",
          "    process.exit(0);",
          "  }",
          "});",
          "setInterval(() => {}, 1000);",
          "",
        ].join("\n"),
        "utf8",
      );
      const launched = await policy.launch("lead", {
        command: process.execPath,
        args: [script],
        mode: "pty",
        cols: 40,
        rows: 10,
      });

      let snapshotText = "";
      const menuDeadline = Date.now() + 15_000;
      while (!snapshotText.includes("1. One") && Date.now() < menuDeadline) {
        const snap = await policy.readProcess("lead", launched.job_id, { mode: "screen" });
        snapshotText = String(snap.text ?? "");
        if (!snapshotText.includes("1. One")) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      }
      const first = await policy.readProcess("lead", launched.job_id, { mode: "screen" });
      expect(snapshotText).toContain("1. One");
      expect(snapshotText).toContain("2. Two");
      expect(first.truncated).toBe(false);

      const down = await policy.sendInput("lead", launched.job_id, { kind: "key", data: "Down" });
      expect(down.status).toBe("ok");
      const enter = await policy.sendInput("lead", launched.job_id, { kind: "key", data: "Enter" });
      expect(enter.status).toBe("ok");

      let merged = "";
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline && !merged.includes("COUNT=1")) {
        const read = await policy.readProcess("lead", launched.job_id, { mode: "cursor", stream: "merged" });
        merged += String(read.text ?? "");
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(merged).toContain("COUNT=1");
    },
    TEST_TIMEOUT_MS,
  );
});

describe("host SIGKILL descendant cleanup", () => {
  test(
    "SIGKILLing the TS host leaves no surviving descendants (TERM-ignoring grandchild group)",
    async () => {
      const dir = makeTempDir("pi-bolt-relay-sigkill-");
      const grandchildPidFile = join(dir, "grandchild.pid");
      const childPidFile = join(dir, "child.pid");

      const grandchildScript = join(dir, "grandchild.mjs");
      writeFileSync(
        grandchildScript,
        [
          'import { spawn } from "node:child_process";',
          'import { writeFileSync } from "node:fs";',
          `writeFileSync(${JSON.stringify(grandchildPidFile)}, String(process.pid));`,
          "const childCode = \"process.on('SIGTERM', () => {}); const fs = require('fs'); fs.writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000);\";",
          `const child = spawn(process.execPath, ["-e", childCode, ${JSON.stringify(childPidFile)}], { stdio: "ignore" });`,
          "process.on('SIGTERM', () => {});",
          "setTimeout(() => {}, 60000);",
          "",
        ].join("\n"),
        "utf8",
      );

      const clientModuleUrl = new URL("../src/sidecar-client.ts", import.meta.url).href;
      const hostScript = join(dir, "host.ts");
      writeFileSync(
        hostScript,
        [
          `import { SidecarClient } from ${JSON.stringify(clientModuleUrl)};`,
          "const client = new SidecarClient({});",
          "await client.start();",
          `const launched = await client.request("launch", { command: process.execPath, args: [${JSON.stringify(grandchildScript)}] });`,
          'console.log("READY " + String(client.pid ?? -1) + " " + String(launched.job_id));',
          "await new Promise(() => {});",
          "",
        ].join("\n"),
        "utf8",
      );

      const host = spawn("bun", [hostScript], { stdio: ["ignore", "pipe", "inherit"] });
      hostProcesses.push(host);
      let hostOutput = "";
      host.stdout?.setEncoding("utf8");
      host.stdout?.on("data", (chunk: string) => {
        hostOutput += chunk;
      });

      await waitForCondition(
        "host launched the grandchild job",
        () => hostOutput.includes("READY") && existsSync(grandchildPidFile) && existsSync(childPidFile),
      );
      const readyParts = hostOutput.trim().split(/\s+/);
      const sidecarPid = Number(readyParts[1]);
      const grandchildPid = Number(readFileSync(grandchildPidFile, "utf8").trim());
      const childPid = Number(readFileSync(childPidFile, "utf8").trim());
      expect(Number.isInteger(sidecarPid) && sidecarPid > 0).toBe(true);
      expect(pidAlive(grandchildPid)).toBe(true);
      expect(pidAlive(childPid)).toBe(true);
      expect(pidAlive(sidecarPid)).toBe(true);

      host.kill("SIGKILL");

      await waitForCondition(
        "no descendants survive the SIGKILLed host",
        () => !pidAlive(childPid) && !pidAlive(grandchildPid) && !pidAlive(sidecarPid),
        20_000,
      );
      expect(pidAlive(childPid)).toBe(false);
      expect(pidAlive(grandchildPid)).toBe(false);
      expect(pidAlive(sidecarPid)).toBe(false);

      // The killed sidecar cannot remove its own spill root; clean it up.
      for (const entry of readdirSync(tmpdir())) {
        if (entry.startsWith(`pi-bolt-relay-supervisor-${sidecarPid}-`)) {
          rmSync(join(tmpdir(), entry), { recursive: true, force: true });
        }
      }
    },
    TEST_TIMEOUT_MS,
  );
});
