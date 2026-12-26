/**
 * Stages a compiled `pi-bolt-relay-supervisor` release binary into its
 * platform optional-dependency package under `packages/<target>/` and
 * validates manifest, version, license, notice, and binary integrity
 * before `npm pack` / `npm publish`.
 *
 * Usage:
 *   bun scripts/stage-supervisor-package.ts --target <target> [--binary <path>] [--check-only]
 *
 * Supported targets: linux-x64, linux-arm64, darwin-arm64, win32-x64.
 */
import { chmodSync, copyFileSync, existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

export const SUPPORTED_TARGETS = ["linux-x64", "linux-arm64", "darwin-arm64", "win32-x64"] as const;
export type SupervisorTarget = (typeof SUPPORTED_TARGETS)[number];

type PackageManifest = {
  readonly name?: unknown;
  readonly version?: unknown;
  readonly files?: unknown;
  readonly optionalDependencies?: Readonly<Record<string, unknown>>;
};

export function expectedBinaryName(target: SupervisorTarget): string {
  return target.startsWith("win32-") ? "pi-bolt-relay-supervisor.exe" : "pi-bolt-relay-supervisor";
}

export function isSupportedTarget(value: string): value is SupervisorTarget {
  return (SUPPORTED_TARGETS as readonly string[]).includes(value);
}

function readManifest(path: string): PackageManifest {
  return JSON.parse(readFileSync(path, "utf8")) as PackageManifest;
}

export function stageSupervisorPackage(options: {
  readonly packageRoot: string;
  readonly target: SupervisorTarget;
  readonly binaryPath?: string;
  readonly checkOnly?: boolean;
}): { readonly targetDir: string; readonly stagedBinary: string; readonly version: string } {
  const rootManifestPath = join(options.packageRoot, "package.json");
  const rootManifest = readManifest(rootManifestPath);
  const rootVersion = typeof rootManifest.version === "string" ? rootManifest.version : "";
  if (!rootVersion) {
    throw new Error(`Root package.json missing version at ${rootManifestPath}`);
  }

  const targetDir = join(options.packageRoot, "packages", options.target);
  const targetManifestPath = join(targetDir, "package.json");
  if (!existsSync(targetManifestPath)) {
    throw new Error(`Missing platform manifest at ${targetManifestPath}`);
  }
  const targetManifest = readManifest(targetManifestPath);
  const expectedName = `@meyverick/pi-bolt-relay-supervisor-${options.target}`;
  if (targetManifest.name !== expectedName) {
    throw new Error(`Expected package name "${expectedName}", got "${String(targetManifest.name)}"`);
  }
  if (targetManifest.version !== rootVersion) {
    throw new Error(
      `Version mismatch for ${expectedName}: target=${String(targetManifest.version)}, root=${rootVersion}`,
    );
  }
  const optionalDeps = rootManifest.optionalDependencies ?? {};
  if (optionalDeps[expectedName] !== rootVersion) {
    throw new Error(
      `Root optionalDependencies[${expectedName}]=${String(optionalDeps[expectedName])}, expected ${rootVersion}`,
    );
  }

  const binaryName = expectedBinaryName(options.target);
  const files = Array.isArray(targetManifest.files) ? targetManifest.files : [];
  for (const requiredFile of [binaryName, "LICENSE", "THIRD_PARTY_NOTICES.txt"]) {
    if (!files.includes(requiredFile)) {
      throw new Error(`${targetManifestPath} "files" must include "${requiredFile}"`);
    }
  }
  for (const noticeFile of ["LICENSE", "THIRD_PARTY_NOTICES.txt"]) {
    const noticePath = join(targetDir, noticeFile);
    if (!existsSync(noticePath) || statSync(noticePath).size === 0) {
      throw new Error(`Required notice file missing or empty at ${noticePath}`);
    }
  }

  const stagedBinary = join(targetDir, binaryName);
  if (!options.checkOnly) {
    const sourceBinary = options.binaryPath
      ? resolve(options.binaryPath)
      : join(options.packageRoot, "supervisor", "target", "release", binaryName);
    if (!existsSync(sourceBinary)) {
      throw new Error(`Supervisor binary not found at ${sourceBinary}`);
    }
    const sourceStats = statSync(sourceBinary);
    if (!sourceStats.isFile() || sourceStats.size === 0) {
      throw new Error(`Supervisor binary is not a non-empty file: ${sourceBinary}`);
    }
    copyFileSync(sourceBinary, stagedBinary);
    if (!options.target.startsWith("win32-") && process.platform !== "win32") {
      chmodSync(stagedBinary, 0o755);
    }
  }

  if (!existsSync(stagedBinary) || statSync(stagedBinary).size === 0) {
    throw new Error(`Staged binary missing or empty at ${stagedBinary}`);
  }
  return { targetDir, stagedBinary, version: rootVersion };
}

function parseCliArgs(argv: readonly string[]): {
  readonly target: SupervisorTarget;
  readonly binaryPath?: string;
  readonly checkOnly: boolean;
} {
  let targetRaw: string | undefined;
  let binaryPath: string | undefined;
  let checkOnly = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--target") {
      index += 1;
      targetRaw = argv[index];
    } else if (arg === "--binary") {
      index += 1;
      binaryPath = argv[index];
    } else if (arg === "--check-only") {
      checkOnly = true;
    }
  }
  if (!targetRaw || !isSupportedTarget(targetRaw)) {
    throw new Error(
      `--target must be one of: ${SUPPORTED_TARGETS.join(", ")} (got ${String(targetRaw ?? "(missing)")})`,
    );
  }
  return { target: targetRaw, ...(binaryPath ? { binaryPath } : {}), checkOnly };
}

if (import.meta.main) {
  try {
    const packageRoot = join(import.meta.dir, "..");
    const parsed = parseCliArgs(process.argv.slice(2));
    const result = stageSupervisorPackage({ packageRoot, ...parsed });
    const size = statSync(result.stagedBinary).size;
    console.log(
      `stage-supervisor: ${parsed.target} v${result.version} OK -> ${result.stagedBinary} (${size} bytes)`,
    );
  } catch (error) {
    console.error(`stage-supervisor FAIL: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
