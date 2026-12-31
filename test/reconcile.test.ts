import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { reconcileRelayResources, resolveProjectRoot } from "../src/reconcile.ts";
import { cleanupTempDirs, makeTempDir } from "./fakes.ts";

const RELAY_TEXT = "# Relay shared guidance\nPackaged body v1.\n";
const SKILLS: Record<string, string> = {
  "relay-tasking/SKILL.md": "---\nname: relay-tasking\ndescription: Task.\n---\nTasking v1.\n",
  "relay-staffing/SKILL.md": "---\nname: relay-staffing\ndescription: Staffing.\n---\nStaffing v1.\n",
};

function reconcile(
  cwd: string,
  overrides: {
    trusted?: boolean;
    relayAgentsText?: string;
    leadSkillFiles?: Record<string, string>;
    version?: string;
  } = {},
) {
  return reconcileRelayResources({
    cwd,
    trusted: overrides.trusted ?? true,
    relayAgentsText: overrides.relayAgentsText ?? RELAY_TEXT,
    leadSkillFiles: overrides.leadSkillFiles ?? SKILLS,
    ...(overrides.version !== undefined ? { version: overrides.version } : {}),
  });
}

afterEach(() => {
  cleanupTempDirs();
});

describe("reconcileRelayResources", () => {
  test("trusted project creates managed instructions and lead skills; second run is unchanged", () => {
    const cwd = makeTempDir();
    const first = reconcile(cwd);
    expect(first.instructions.outcome).toBe("created");
    expect(first.instructions.source).toBe("managed");
    expect(first.leadSkills).toEqual(
      expect.arrayContaining([
        { skill: "relay-staffing", outcome: "created" },
        { skill: "relay-tasking", outcome: "created" },
      ]),
    );

    const instructionsPath = join(cwd, ".agents", "RELAY-AGENTS.md");
    expect(readFileSync(instructionsPath, "utf8")).toBe(RELAY_TEXT);
    const sidecar = JSON.parse(
      readFileSync(join(cwd, ".agents", ".RELAY-AGENTS.pi-bolt-relay-managed.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(sidecar.name).toBe("pi-bolt-relay:relay-agents");
    expect(typeof sidecar.sourceHash).toBe("string");

    const skillPath = join(cwd, ".agents", "lead", "skills", "relay-tasking", "SKILL.md");
    expect(readFileSync(skillPath, "utf8")).toContain("Tasking v1.");
    const marker = JSON.parse(
      readFileSync(
        join(cwd, ".agents", "lead", "skills", "relay-tasking", ".pi-bolt-relay-managed.json"),
        "utf8",
      ),
    ) as Record<string, unknown>;
    expect(marker.name).toBe("relay-tasking");
    expect(marker.schema).toBe(2);

    const second = reconcile(cwd);
    expect(second.instructions.outcome).toBe("unchanged");
    expect(second.leadSkills.every((s) => s.outcome === "unchanged")).toBe(true);
  });

  test("version bump updates owned files to the new packaged content", () => {
    const cwd = makeTempDir();
    reconcile(cwd, { version: "0.1.0" });
    const updated = reconcile(cwd, {
      version: "0.2.0",
      relayAgentsText: "# Relay shared guidance\nPackaged body v2.\n",
      leadSkillFiles: {
        "relay-tasking/SKILL.md": "---\nname: relay-tasking\ndescription: Task.\n---\nTasking v2.\n",
      },
    });
    expect(updated.instructions.outcome).toBe("updated");
    expect(readFileSync(join(cwd, ".agents", "RELAY-AGENTS.md"), "utf8")).toContain("v2");
    expect(
      readFileSync(join(cwd, ".agents", "lead", "skills", "relay-tasking", "SKILL.md"), "utf8"),
    ).toContain("Tasking v2.");
  });

  test("foreign instructions file is preserved and packaged text is used in memory", () => {
    const cwd = makeTempDir();
    const agentsDir = join(cwd, ".agents");
    mkdirSync(agentsDir, { recursive: true });
    writeFileSync(join(agentsDir, "RELAY-AGENTS.md"), "FOREIGN RULES\n", "utf8");

    const result = reconcile(cwd);
    expect(result.instructions.outcome).toBe("foreign-preserved");
    expect(result.instructions.source).toBe("packaged");
    expect(result.instructions.text).toBe(RELAY_TEXT);
    expect(readFileSync(join(agentsDir, "RELAY-AGENTS.md"), "utf8")).toBe("FOREIGN RULES\n");
  });

  test("foreign lead skill directory is preserved while siblings reconcile", () => {
    const cwd = makeTempDir();
    const skillDir = join(cwd, ".agents", "lead", "skills", "relay-tasking");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, "SKILL.md"), "CUSTOM TASKING\n", "utf8");

    const result = reconcile(cwd);
    const tasking = result.leadSkills.find((s) => s.skill === "relay-tasking");
    expect(tasking?.outcome).toBe("foreign-preserved");
    expect(readFileSync(join(skillDir, "SKILL.md"), "utf8")).toBe("CUSTOM TASKING\n");
    expect(existsSync(join(cwd, ".agents", "lead", "skills", "relay-staffing", "SKILL.md"))).toBe(true);
  });

  test("drift in an owned skill is reset to packaged content", () => {
    const cwd = makeTempDir();
    reconcile(cwd);
    const skillPath = join(cwd, ".agents", "lead", "skills", "relay-tasking", "SKILL.md");
    writeFileSync(skillPath, "LOCAL EDIT\n", "utf8");

    const result = reconcile(cwd);
    const tasking = result.leadSkills.find((s) => s.skill === "relay-tasking");
    expect(tasking?.outcome).toBe("reset");
    expect(readFileSync(skillPath, "utf8")).toContain("Tasking v1.");
  });

  test("project lead persona file is never touched by skill reconciliation", () => {
    const cwd = makeTempDir();
    const leadDir = join(cwd, ".agents", "lead");
    mkdirSync(leadDir, { recursive: true });
    writeFileSync(join(leadDir, "AGENTS.md"), "CUSTOM LEAD PERSONA\n", "utf8");

    reconcile(cwd);
    expect(readFileSync(join(leadDir, "AGENTS.md"), "utf8")).toBe("CUSTOM LEAD PERSONA\n");
  });

  test("untrusted projects write nothing and fall back to packaged text", () => {
    const cwd = makeTempDir();
    const result = reconcile(cwd, { trusted: false });
    expect(result.instructions).toMatchObject({ source: "packaged", outcome: "packaged-fallback" });
    expect(result.instructions.text).toBe(RELAY_TEXT);
    expect(result.leadSkills.every((s) => s.outcome === "skipped-untrusted")).toBe(true);
    expect(existsSync(join(cwd, ".agents"))).toBe(false);
  });

  test("symlinked .agents directory is preserved unsafe with zero writes through it", () => {
    const cwd = makeTempDir();
    const target = makeTempDir("pi-bolt-relay-link-target-");
    symlinkSync(target, join(cwd, ".agents"), process.platform === "win32" ? "junction" : "dir");

    const warnings: string[] = [];
    const result = reconcileRelayResources({
      cwd,
      trusted: true,
      relayAgentsText: RELAY_TEXT,
      leadSkillFiles: SKILLS,
      warn: (message) => warnings.push(message),
    });
    expect(result.instructions.outcome).toBe("unsafe-preserved");
    expect(result.leadSkills.every((s) => s.outcome === "unsafe-preserved")).toBe(true);
    expect(existsSync(join(target, "RELAY-AGENTS.md"))).toBe(false);
    expect(existsSync(join(target, "lead"))).toBe(false);
    expect(warnings.length).toBeGreaterThan(0);
  });
});

describe("resolveProjectRoot home guard (F2)", () => {
  test("never adopts the injected home directory for a nested non-git folder", () => {
    const home = makeTempDir("pi-bolt-relay-home-");
    mkdirSync(join(home, ".agents"), { recursive: true });
    const cwd = join(home, "sub", "deep");
    mkdirSync(cwd, { recursive: true });
    expect(resolveProjectRoot(cwd, home)).toBe(cwd);

    const result = reconcileRelayResources({
      cwd,
      trusted: true,
      relayAgentsText: RELAY_TEXT,
      leadSkillFiles: SKILLS,
      homeDir: home,
    });
    expect(result.projectRoot).toBe(cwd);
    expect(existsSync(join(cwd, ".agents", "RELAY-AGENTS.md"))).toBe(true);
    expect(existsSync(join(home, ".agents", "RELAY-AGENTS.md"))).toBe(false);
  });

  test("still finds a real project root below home via .git", () => {
    const home = makeTempDir("pi-bolt-relay-home-");
    mkdirSync(join(home, ".agents"), { recursive: true });
    const project = join(home, "proj");
    mkdirSync(join(project, ".git"), { recursive: true });
    const cwd = join(project, "src", "deep");
    mkdirSync(cwd, { recursive: true });
    expect(resolveProjectRoot(cwd, home)).toBe(project);
  });

  test("canonicalizes home path comparison across case/alias differences", () => {
    const home = makeTempDir("pi-bolt-relay-home-case-");
    mkdirSync(join(home, ".agents"), { recursive: true });
    const cwd = join(home, "standalone");
    mkdirSync(cwd, { recursive: true });
    const altHome = process.platform === "win32" ? home.toUpperCase() : home;
    expect(resolveProjectRoot(cwd, altHome)).toBe(cwd);
  });
});
