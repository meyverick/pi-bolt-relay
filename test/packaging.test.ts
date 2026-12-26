import { afterEach, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  expectedBinaryName,
  SUPPORTED_TARGETS,
  stageSupervisorPackage,
} from "../scripts/stage-supervisor-package.ts";
import { cleanupTempDirs, makeTempDir } from "./fakes.ts";

const packageRoot = join(import.meta.dir, "..");

afterEach(() => {
  cleanupTempDirs();
});

describe("release packaging manifests and notices", () => {
  test("root package defines build:js, prepack, prepublishOnly, and required files", () => {
    const manifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as {
      version: string;
      files: string[];
      scripts: Record<string, string>;
      dependencies: Record<string, string>;
      peerDependencies: Record<string, string>;
      optionalDependencies: Record<string, string>;
      pi?: { extensions?: string[]; messages?: string };
    };
    expect(manifest.dependencies.typebox).toBeUndefined();
    expect(manifest.dependencies.yaml).toBeTruthy();
    expect(manifest.peerDependencies["@earendil-works/pi-coding-agent"]).toBe("*");
    expect(manifest.peerDependencies["@earendil-works/pi-tui"]).toBe("*");
    expect(manifest.peerDependencies.typebox).toBe("*");
    expect(manifest.scripts["build:js"]).toContain("tsc -p tsconfig.build.json");
    expect(manifest.scripts.prepack).toContain("build:js");
    expect(manifest.scripts.prepublishOnly).toContain("prepack");
    expect(manifest.pi?.messages).toBe("read-only");
    expect(manifest.files).toContain("dist");
    expect(manifest.files).toContain("notices");
    expect(manifest.files).toContain("CHANGELOG.md");
    expect(existsSync(join(packageRoot, "CHANGELOG.md"))).toBe(true);
    expect(existsSync(join(packageRoot, "notices", "THIRD_PARTY_NOTICES.txt"))).toBe(true);

    const optKeys = Object.keys(manifest.optionalDependencies).sort();
    const expectedKeys = SUPPORTED_TARGETS.map((t) => `@meyverick/pi-bolt-relay-supervisor-${t}`).sort();
    expect(optKeys).toEqual(expectedKeys);
    for (const key of expectedKeys) {
      expect(manifest.optionalDependencies[key]).toBe(manifest.version);
    }
  });

  test("packages/ matches the four Pi-Bolt targets with synced manifests, LICENSE, and notices", () => {
    const rootManifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as {
      version: string;
    };
    const dirs = readdirSync(join(packageRoot, "packages"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    expect(dirs).toEqual([...SUPPORTED_TARGETS].sort());

    const rootNotices = readFileSync(join(packageRoot, "notices", "THIRD_PARTY_NOTICES.txt"), "utf8");
    const rootLicense = readFileSync(join(packageRoot, "LICENSE"), "utf8");
    for (const target of SUPPORTED_TARGETS) {
      const targetDir = join(packageRoot, "packages", target);
      const manifest = JSON.parse(readFileSync(join(targetDir, "package.json"), "utf8")) as {
        name: string;
        version: string;
        files: string[];
        publishConfig?: { access?: string };
      };
      expect(manifest.name).toBe(`@meyverick/pi-bolt-relay-supervisor-${target}`);
      expect(manifest.version).toBe(rootManifest.version);
      expect(manifest.publishConfig?.access).toBe("public");
      expect(manifest.files).toContain(expectedBinaryName(target));
      expect(manifest.files).toContain("LICENSE");
      expect(manifest.files).toContain("THIRD_PARTY_NOTICES.txt");
      expect(readFileSync(join(targetDir, "LICENSE"), "utf8")).toBe(rootLicense);
      expect(readFileSync(join(targetDir, "THIRD_PARTY_NOTICES.txt"), "utf8")).toBe(rootNotices);
    }
  });

  test("THIRD_PARTY_NOTICES.txt lists every external crate locked in supervisor/Cargo.lock", () => {
    const lock = readFileSync(join(packageRoot, "supervisor", "Cargo.lock"), "utf8");
    const notices = readFileSync(join(packageRoot, "notices", "THIRD_PARTY_NOTICES.txt"), "utf8");
    const crates: { name: string; version: string }[] = [];
    for (const match of lock.matchAll(/\[\[package\]\]\r?\nname = "([^"]+)"\r?\nversion = "([^"]+)"/g)) {
      const name = match[1];
      const version = match[2];
      if (name && version && name !== "pi-bolt-relay-supervisor") {
        crates.push({ name, version });
      }
    }
    expect(crates.length).toBeGreaterThan(0);
    for (const crate of crates) {
      expect(notices).toContain(crate.name);
      expect(notices).toContain(crate.version);
    }
  });

  test("stageSupervisorPackage stages binary cleanly and rejects version drift or missing binary", () => {
    const sandbox = makeTempDir("pi-bolt-relay-stage-");
    cpSync(join(packageRoot, "package.json"), join(sandbox, "package.json"));
    cpSync(join(packageRoot, "packages"), join(sandbox, "packages"), { recursive: true });
    mkdirSync(join(sandbox, "bin"), { recursive: true });
    const fakeBin = join(sandbox, "bin", "pi-bolt-relay-supervisor.exe");
    writeFileSync(fakeBin, "MZ-fake-binary", "utf8");

    const staged = stageSupervisorPackage({
      packageRoot: sandbox,
      target: "win32-x64",
      binaryPath: fakeBin,
    });
    expect(existsSync(staged.stagedBinary)).toBe(true);
    expect(readFileSync(staged.stagedBinary, "utf8")).toBe("MZ-fake-binary");

    expect(() =>
      stageSupervisorPackage({
        packageRoot: sandbox,
        target: "linux-x64",
        binaryPath: join(sandbox, "bin", "does-not-exist"),
      }),
    ).toThrow(/not found/);

    const driftedManifestPath = join(sandbox, "packages", "linux-x64", "package.json");
    const drifted = JSON.parse(readFileSync(driftedManifestPath, "utf8")) as Record<string, unknown>;
    drifted.version = "9.9.9";
    writeFileSync(driftedManifestPath, JSON.stringify(drifted, null, 2), "utf8");
    expect(() =>
      stageSupervisorPackage({
        packageRoot: sandbox,
        target: "linux-x64",
        binaryPath: fakeBin,
      }),
    ).toThrow(/Version mismatch/);
  });
});
