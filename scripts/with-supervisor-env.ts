/**
 * Runs a command with PI_RELAY_SUPERVISOR_BIN pinned to the freshly
 * built debug sidecar binary, so test/smoke lanes can never silently
 * execute a stale release binary left over from an older build
 * (binary lookup otherwise prefers release over debug).
 *
 * Usage: bun scripts/with-supervisor-env.ts <command> [args...]
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

const [command, ...args] = process.argv.slice(2);
if (!command) {
  console.error("with-supervisor-env: usage: bun scripts/with-supervisor-env.ts <command> [args...]");
  process.exit(2);
}

const packageRoot = join(import.meta.dir, "..");
const binaryName = process.platform === "win32" ? "pi-bolt-relay-supervisor.exe" : "pi-bolt-relay-supervisor";
const binaryPath = join(packageRoot, "supervisor", "target", "debug", binaryName);
if (!existsSync(binaryPath)) {
  console.error(
    `with-supervisor-env: freshly built supervisor missing at ${binaryPath}; run bun scripts/build-supervisor.ts first`,
  );
  process.exit(1);
}

const result = spawnSync(command, args, {
  cwd: packageRoot,
  stdio: "inherit",
  env: { ...process.env, PI_RELAY_SUPERVISOR_BIN: binaryPath },
});
if (result.error) {
  console.error(`with-supervisor-env: failed to run ${command}: ${result.error.message}`);
  process.exit(1);
}
process.exit(result.status ?? 1);
