import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveSupervisorBinary, SidecarClient, type SidecarEvent } from "../src/sidecar-client.ts";
import { cleanupTempDirs, makeTempDir } from "./fakes.ts";

const FAKE_SCRIPT = `#!/usr/bin/env node
import { appendFileSync, readFileSync, existsSync } from "node:fs";
const statePath = process.env.FAKE_STATE;
const scenario = process.env.FAKE_SCENARIO ?? "";
function spawnCount() {
  if (!statePath || !existsSync(statePath)) return 0;
  return readFileSync(statePath, "utf8").split("\\n").filter((l) => l.length > 0).length;
}
if (statePath) appendFileSync(statePath, "spawned\\n");
const mySpawn = spawnCount();
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf("\\n")) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    const req = JSON.parse(line);
    if (req.op === "hello") {
      process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { protocol: 1, pid: process.pid, platform: "test", containment: "fake", limits: {} } }) + "\\n");
    } else if (req.op === "launch") {
      if (scenario === "crash-first" && mySpawn === 1) {
        process.exit(3);
      }
      process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { job_id: "job-1", mode: "pipe", state: "running", pid: 4242, revision: 0 } }) + "\\n");
      setTimeout(() => {
        process.stdout.write(JSON.stringify({ v: 1, event: "watch_triggered", job_id: "job-1", watch_id: "watch-1", kind: "output", seq: 1, at_ms: 1 }) + "\\n");
      }, 10);
    } else if (req.op === "shutdown") {
      process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { farewell: { jobs_stopped: 0 } } }) + "\\n");
      setTimeout(() => process.exit(0), 10);
    } else {
      process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: {} }) + "\\n");
    }
  }
});
`;

function makeFakeBinary(extraEnv: Record<string, string>): { binaryPath: string; statePath: string } {
  const dir = makeTempDir("pi-bolt-relay-fake-bin-");
  const binaryPath = join(dir, "fake-supervisor.mjs");
  const statePath = join(dir, "state.txt");
  writeFileSync(binaryPath, FAKE_SCRIPT, "utf8");
  chmodSync(binaryPath, 0o755);
  void extraEnv;
  return { binaryPath, statePath };
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

afterEach(() => {
  cleanupTempDirs();
});

describe("resolveSupervisorBinary", () => {
  test("precedence: explicit dep > env override > (optional dep / cargo fallback defined)", () => {
    expect(resolveSupervisorBinary({ binaryPath: "/explicit/bin" })).toBe("/explicit/bin");
    expect(
      resolveSupervisorBinary({ binaryPath: "/explicit/bin", env: { PI_RELAY_SUPERVISOR_BIN: "/env/bin" } }),
    ).toBe("/explicit/bin");
    expect(resolveSupervisorBinary({ env: { PI_RELAY_SUPERVISOR_BIN: "/env/bin" } })).toBe("/env/bin");
  });
});

describe("SidecarClient", () => {
  test("spawns lazily on first request and correlates responses/events", async () => {
    const { binaryPath, statePath } = makeFakeBinary({});
    const events: SidecarEvent[] = [];
    const client = new SidecarClient({
      binaryPath,
      env: { ...process.env, FAKE_STATE: statePath },
      onEvent: (event) => events.push(event),
    });
    try {
      expect(existsSync(statePath)).toBe(false);
      const hello = await client.start();
      expect(hello.protocol).toBe(1);
      expect(existsSync(statePath)).toBe(true);
      expect(client.isRunning).toBe(true);

      const launched = await client.request<Record<string, unknown>>("launch", { command: "echo" });
      expect(launched.job_id).toBe("job-1");

      const deadline = Date.now() + 5000;
      while (events.length === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(events[0]?.event).toBe("watch_triggered");
      expect(events[0]?.job_id).toBe("job-1");
    } finally {
      await client.dispose();
    }
    expect(client.isRunning).toBe(false);
  });

  test("missing explicit binary fails with a clear spawn diagnostic", async () => {
    const client = new SidecarClient({ binaryPath: "/definitely/not/here/pi-bolt-relay-supervisor" });
    await expect(client.request("hello")).rejects.toThrowError(/supervisor/);
    await client.dispose();
  });

  test(
    "unexpected exit rejects pending requests, reports crash, and the next request respawns",
    { timeout: 20_000 },
    async () => {
      const { binaryPath, statePath } = makeFakeBinary({});
      const crashes: Error[] = [];
      const client = new SidecarClient({
        binaryPath,
        env: { ...process.env, FAKE_STATE: statePath, FAKE_SCENARIO: "crash-first" },
        onCrash: (error) => crashes.push(error),
      });
      try {
        await client.start();
        await expect(client.request("launch", { command: "echo" })).rejects.toThrowError(/supervisor/);
        expect(crashes.length).toBeGreaterThanOrEqual(1);

        const relaunched = await client.request<Record<string, unknown>>("launch", { command: "echo" });
        expect(relaunched.job_id).toBe("job-1");
        expect(readFileSync(statePath, "utf8").split("\n").filter(Boolean)).toHaveLength(2);
      } finally {
        await client.dispose();
      }
    },
  );

  test("dispose shuts the sidecar down and leaves no process behind", { timeout: 20_000 }, async () => {
    const { binaryPath, statePath } = makeFakeBinary({});
    const client = new SidecarClient({
      binaryPath,
      env: { ...process.env, FAKE_STATE: statePath },
    });
    const hello = await client.start();
    const pid = hello.pid;
    expect(pidAlive(pid)).toBe(true);
    await client.dispose();
    expect(client.isRunning).toBe(false);
    const deadline = Date.now() + 5000;
    while (pidAlive(pid) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(pidAlive(pid)).toBe(false);
  });
});
