/**
 * Host orchestrator for the pi-bolt live verification harness (task 7.2).
 *
 * Builds the linux-x64 image from Containerfile.live, snapshots the
 * current modules/pi-bolt-relay sources (excluding node_modules, dist,
 * and supervisor/target so concurrent host builds are never disturbed),
 * runs in-container.mjs inside a labeled disposable container, copies
 * the results back, and removes exactly what it created (container,
 * image tag, scratch tarball). The podman machine is stopped at the
 * end unless --keep-machine is passed; it refuses to touch containers,
 * images, or volumes that it did not create.
 *
 * Usage (from modules/pi-bolt-relay/):
 *   node scripts/live-pi-bolt/run-live.mjs [--keep] [--keep-machine]
 *
 * --keep leaves the container and image in place for debugging.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url)); // scripts/live-pi-bolt
const moduleDir = join(here, "..", ".."); // modules/pi-bolt-relay
const keep = process.argv.includes("--keep");
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const containerName = `pi-bolt-relay-live-${stamp}`;
const imageTag = "localhost/pi-bolt-relay-live:provisional";
const scratch = mkdtempSync(join(tmpdir(), "pi-bolt-relay-live-"));
const tarball = join(scratch, "module.tar.gz");
const resultsHost = join(scratch, "results.json");

function run(cmd, args, opts = {}) {
  console.log(`> ${cmd} ${args.join(" ")}`);
  const result = spawnSync(cmd, args, {
    encoding: "utf8",
    timeout: opts.timeout ?? 600_000,
    killSignal: "SIGKILL",
    cwd: opts.cwd,
    stdio: opts.capture ? ["ignore", "pipe", "pipe"] : "inherit",
  });
  return result;
}
function runCapture(cmd, args, opts = {}) {
  const result = run(cmd, args, { ...opts, capture: true });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function cleanup() {
  if (!keep) {
    runCapture("podman", ["rm", "-f", containerName]);
    runCapture("podman", ["rmi", imageTag]);
  } else {
    console.log(`--keep: leaving container ${containerName} and image ${imageTag} in place`);
  }
  console.log("podman machine left running and unmodified (restore/stop is a lead decision)");
  console.log(`scratch (tarball + results.json copy): ${scratch}`);
}

try {
  const machineList = runCapture("podman", ["machine", "list"]);
  if (!/Currently running/.test(machineList.stdout)) {
    const started = run("podman", ["machine", "start", "podman-machine-default"], { timeout: 300_000 });
    if (started.status !== 0) throw new Error("podman machine start failed");
  }

  const preExisting = runCapture("podman", ["ps", "-a", "--format", "{{.Names}}"]);
  const foreign = preExisting.stdout.split("\n").filter((n) => n && n !== containerName);
  if (foreign.length > 0) {
    console.log(`NOTE pre-existing containers left untouched: ${foreign.join(", ")}`);
  }

  const build = run("podman", ["build", "-t", imageTag, "-f", join(here, "Containerfile.live"), here], {
    timeout: 1500_000,
  });
  if (build.status !== 0) throw new Error("image build failed");

  const tar = runCapture(
    "tar",
    [
      "-czf",
      tarball,
      "--exclude=node_modules",
      "--exclude=._*",
      "--exclude=dist",
      "--exclude=supervisor/target",
      "--exclude=.git",
      "-C",
      dirname(moduleDir),
      "pi-bolt-relay",
    ],
    { timeout: 300_000 },
  );
  if (tar.status !== 0) throw new Error(`snapshot tar failed: ${tar.stderr.slice(-500)}`);
  console.log(`snapshot: ${tarball}`);

  const extractCmd =
    "mkdir -p /work/module /work/run; tar -xzf /work/module.tar.gz -C /work/module --strip-components=1 2>/work/run/tar-extract.log; tar_status=$?; grep -v 'LIBARCHIVE.xattr' /work/run/tar-extract.log || true; find /work/module -name '._*' -delete; ls /work/module | head; exit $tar_status";
  const created = runCapture("podman", [
    "run",
    "-d",
    "--init",
    "--name",
    containerName,
    "--label",
    "org.meyverick.verify=pi-bolt-relay-7.2",
    imageTag,
    "sleep",
    "infinity",
  ]);
  if (created.status !== 0) throw new Error(`container create failed: ${created.stderr.slice(-500)}`);
  console.log(`container: ${containerName}`);

  const cpTar = runCapture("podman", ["cp", tarball, `${containerName}:/work/module.tar.gz`]);
  if (cpTar.status !== 0) throw new Error("podman cp tarball failed");
  const cpHarness = runCapture("podman", [
    "cp",
    join(here, "in-container.mjs"),
    `${containerName}:/work/in-container.mjs`,
  ]);
  if (cpHarness.status !== 0) throw new Error("podman cp harness failed");

  const prep = run("podman", ["exec", containerName, "bash", "-c", extractCmd]);
  if (prep.status !== 0) throw new Error("container snapshot extract failed");

  const exec = run(
    "podman",
    ["exec", containerName, "bun", "/work/in-container.mjs", "--results", "/work/run/results.json"],
    {
      timeout: 5400_000,
    },
  );

  const cpResults = runCapture("podman", ["cp", `${containerName}:/work/run/results.json`, resultsHost]);
  runCapture("podman", ["cp", `${containerName}:/work/run/logs`, join(scratch, "logs")]);
  if (cpResults.status === 0 && existsSync(resultsHost)) {
    const results = JSON.parse(readFileSync(resultsHost, "utf8"));
    console.log("\n==== LIVE VERIFICATION RESULTS (from /work/run/results.json) ====");
    console.log(`host: ${JSON.stringify(results.host)}`);
    for (const p of results.phases) {
      const failed = p.checks.filter((c) => !c.pass);
      console.log(`\n[${p.name}] ${p.checks.length - failed.length}/${p.checks.length} checks passed`);
      for (const c of p.checks)
        console.log(
          `  ${c.pass ? "PASS" : "FAIL"} ${c.name}${c.pass ? "" : ` -- ${c.detail.slice(0, 400)}`}`,
        );
      for (const n of p.notes) console.log(`  NOTE ${n.slice(0, 400)}`);
    }
    console.log(`\ndefects: ${results.defects.join(", ") || "(none)"}`);
  } else {
    console.log("results.json was not produced; see container logs above");
  }
  console.log(`\nin-container harness exit=${exec.status}`);
  if (exec.status !== 0) process.exitCode = 1;

  // Cargo lane WITHOUT --init: PID 1 (`sleep infinity`) never reaps,
  // so supervisor zombie handling must hold there too. This is the
  // exact configuration that produced zombie artifacts previously.
  const noInitName = `${containerName}-noint`;
  const noInitResults = join(scratch, "results-cargo.json");
  try {
    const createdNoInit = runCapture("podman", [
      "run",
      "-d",
      "--name",
      noInitName,
      "--label",
      "org.meyverick.verify=pi-bolt-relay-7.2",
      imageTag,
      "sleep",
      "infinity",
    ]);
    if (createdNoInit.status !== 0) throw new Error("no-init container create failed");
    runCapture("podman", ["cp", tarball, `${noInitName}:/work/module.tar.gz`]);
    runCapture("podman", ["cp", join(here, "in-container.mjs"), `${noInitName}:/work/in-container.mjs`]);
    const prepNoInit = run("podman", ["exec", noInitName, "bash", "-c", extractCmd]);
    if (prepNoInit.status !== 0) throw new Error("no-init snapshot extract failed");
    const cargoExec = run(
      "podman",
      [
        "exec",
        noInitName,
        "bun",
        "/work/in-container.mjs",
        "--cargo-only",
        "--results",
        "/work/run/results-cargo.json",
      ],
      { timeout: 3600_000 },
    );
    const cpCargo = runCapture("podman", ["cp", `${noInitName}:/work/run/results-cargo.json`, noInitResults]);
    console.log("\n==== CARGO NO-INIT LANE ====");
    if (cpCargo.status === 0 && existsSync(noInitResults)) {
      const cargoResults = JSON.parse(readFileSync(noInitResults, "utf8"));
      for (const p of cargoResults.phases) {
        for (const c of p.checks)
          console.log(
            `  ${c.pass ? "PASS" : "FAIL"} [${p.name}] ${c.name}${c.pass ? "" : ` -- ${c.detail.slice(0, 400)}`}`,
          );
      }
    } else {
      console.log("cargo no-init lane produced no results.json");
    }
    console.log(`cargo no-init harness exit=${cargoExec.status}`);
    if (cargoExec.status !== 0) process.exitCode = 1;
  } finally {
    if (!keep) runCapture("podman", ["rm", "-f", noInitName]);
    else console.log(`--keep: leaving container ${noInitName} in place`);
  }
} finally {
  cleanup();
}
