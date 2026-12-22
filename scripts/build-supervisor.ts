/**
 * Builds the Rust supervisor sidecar (`supervisor/`) with Cargo and
 * verifies the expected binary exists afterwards. Used by the test and
 * build lanes so TS-to-sidecar tests always run against a freshly built
 * binary (and fail loudly when Cargo or the crate is unavailable).
 *
 * Usage: bun scripts/build-supervisor.ts [--release]
 */
import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";

const packageRoot = join(import.meta.dir, "..");
const manifest = join(packageRoot, "supervisor", "Cargo.toml");
const release = process.argv.includes("--release");
const profile = release ? "release" : "debug";
const binaryName = process.platform === "win32" ? "pi-bolt-relay-supervisor.exe" : "pi-bolt-relay-supervisor";
const binaryPath = join(packageRoot, "supervisor", "target", profile, binaryName);

const args = ["build", "--manifest-path", manifest];
if (release) args.push("--release");
const result = spawnSync("cargo", args, { cwd: packageRoot, stdio: "inherit" });
if (result.error) {
  console.error(`build-supervisor: failed to run cargo: ${result.error.message}`);
  process.exit(1);
}
if (result.status !== 0) {
  console.error(`build-supervisor: cargo build exited with ${String(result.status)}`);
  process.exit(result.status ?? 1);
}
if (!existsSync(binaryPath)) {
  console.error(`build-supervisor: expected binary missing at ${binaryPath} after cargo build`);
  process.exit(1);
}
console.log(`build-supervisor: ${binaryPath} (${statSync(binaryPath).size} bytes, ${profile})`);
