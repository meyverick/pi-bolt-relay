import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { reconcileRelayResources, resolveProjectRoot } from "../src/reconcile.ts";
import { resolveProjectLeadSkills } from "../src/roster.ts";
import { cleanupTempDirs, makeTempDir } from "./fakes.ts";

const RELAY_TEXT = "# Relay shared guidance\nPackaged body v1.\n";
const SKILLS: Record<string, string> = {
  "relay-tasking/SKILL.md": "---\nname: relay-tasking\ndescription: Task.\n---\nTasking v1.\n",
  "relay-staffing/SKILL.md": "---\nname: relay-staffing\ndescription: Staffing.\n---\nStaffing v1.\n",
};

function hashText(body: string): string {
  return createHash("sha256").update(body, "utf8").digest("hex");
}

function hashTree(files: Record<string, string>): string {
  const hash = createHash("sha256");
  for (const rel of Object.keys(files).sort()) {
    hash.update("f\0");
    hash.update(rel);
    hash.update("\0");
    hash.update(files[rel] as string);
    hash.update("\0");
  }
  return hash.digest("hex");
}

function withCrlf(text: string): string {
  return text.replace(/\n/g, "\r\n");
}

/** Seed an instructions copy exactly as the old writer left it. */
function seedManagedInstructions(cwd: string, body: string = RELAY_TEXT, crlf = false): string {
  const agentsDir = join(cwd, ".agents");
  mkdirSync(agentsDir, { recursive: true });
  const destination = join(agentsDir, "RELAY-AGENTS.md");
  writeFileSync(destination, crlf ? withCrlf(body) : body, "utf8");
  writeFileSync(
    join(agentsDir, ".RELAY-AGENTS.pi-bolt-relay-managed.json"),
    `${JSON.stringify(
      { schema: 1, name: "pi-bolt-relay:relay-agents", version: "0.1.0", sourceHash: hashText(body) },
      null,
      2,
    )}\n`,
    "utf8",
  );
  return destination;
}

/** Seed a managed lead-skill folder exactly as the old writer left it. */
function seedManagedSkill(cwd: string, skill: string, files: Record<string, string>, crlf = false): string {
  const skillDir = join(cwd, ".agents", "lead", "skills", skill);
  for (const [rel, content] of Object.entries(files)) {
    const destination = join(skillDir, rel);
    mkdirSync(dirname(destination), { recursive: true });
    writeFileSync(destination, crlf ? withCrlf(content) : content, "utf8");
  }
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(
    join(skillDir, ".pi-bolt-relay-managed.json"),
    `${JSON.stringify({ schema: 2, name: skill, version: "0.1.0", sourceHash: hashTree(files) }, null, 2)}\n`,
    "utf8",
  );
  return skillDir;
}

function reconcile(
  cwd: string,
  overrides: {
    trusted?: boolean;
    relayAgentsText?: string;
    leadSkillFiles?: Record<string, string>;
    warnings?: string[];
  } = {},
) {
  return reconcileRelayResources({
    cwd,
    trusted: overrides.trusted ?? true,
    relayAgentsText: overrides.relayAgentsText ?? RELAY_TEXT,
    leadSkillFiles: overrides.leadSkillFiles ?? SKILLS,
    ...(overrides.warnings
      ? { warn: (message: string) => (overrides.warnings as string[]).push(message) }
      : {}),
  });
}

afterEach(() => {
  cleanupTempDirs();
});

describe("reconcileRelayResources legacy-copy cleanup", () => {
  test("trusted project without old copies creates nothing and uses packaged text", () => {
    const cwd = makeTempDir();
    const result = reconcile(cwd);
    expect(result.instructions).toMatchObject({
      source: "packaged",
      outcome: "absent",
      text: RELAY_TEXT,
    });
    expect(result.leadSkills).toEqual([
      { skill: "relay-staffing", outcome: "absent" },
      { skill: "relay-tasking", outcome: "absent" },
    ]);
    expect(existsSync(join(cwd, ".agents"))).toBe(false);
  });

  test("unchanged managed copies are removed, empty folders pruned, user files stay", () => {
    const cwd = makeTempDir();
    seedManagedInstructions(cwd);
    seedManagedSkill(cwd, "relay-tasking", {
      "SKILL.md": SKILLS["relay-tasking/SKILL.md"] as string,
      "references/note.md": "Reference body.\n",
    });
    seedManagedSkill(cwd, "relay-staffing", {
      "SKILL.md": SKILLS["relay-staffing/SKILL.md"] as string,
    });
    // The user's own files beside the managed copies.
    const backendDir = join(cwd, ".agents", "backend");
    mkdirSync(backendDir, { recursive: true });
    writeFileSync(join(backendDir, "AGENTS.md"), "BACKEND\n", "utf8");
    const leadDir = join(cwd, ".agents", "lead");
    writeFileSync(join(leadDir, "AGENTS.md"), "PROJECT LEAD PERSONA\n", "utf8");
    const customDir = join(leadDir, "skills", "custom-skill");
    mkdirSync(customDir, { recursive: true });
    writeFileSync(join(customDir, "SKILL.md"), "CUSTOM\n", "utf8");

    const result = reconcile(cwd);

    expect(result.instructions.outcome).toBe("removed");
    expect(result.instructions.text).toBe(RELAY_TEXT);
    expect(result.leadSkills).toEqual(
      expect.arrayContaining([
        { skill: "relay-staffing", outcome: "removed" },
        { skill: "relay-tasking", outcome: "removed" },
      ]),
    );
    expect(existsSync(join(cwd, ".agents", "RELAY-AGENTS.md"))).toBe(false);
    expect(existsSync(join(cwd, ".agents", ".RELAY-AGENTS.pi-bolt-relay-managed.json"))).toBe(false);
    expect(existsSync(join(cwd, ".agents", "lead", "skills", "relay-tasking"))).toBe(false);
    expect(existsSync(join(cwd, ".agents", "lead", "skills", "relay-staffing"))).toBe(false);
    // User files and their folders stay.
    expect(readFileSync(join(backendDir, "AGENTS.md"), "utf8")).toBe("BACKEND\n");
    expect(readFileSync(join(leadDir, "AGENTS.md"), "utf8")).toBe("PROJECT LEAD PERSONA\n");
    expect(readFileSync(join(customDir, "SKILL.md"), "utf8")).toBe("CUSTOM\n");
    expect(existsSync(join(cwd, ".agents", "lead", "skills"))).toBe(true);
  });

  test("removing the only copies prunes the folders they were left in", () => {
    const cwd = makeTempDir();
    seedManagedInstructions(cwd);
    seedManagedSkill(cwd, "relay-tasking", {
      "SKILL.md": SKILLS["relay-tasking/SKILL.md"] as string,
    });

    const result = reconcile(cwd);

    expect(result.instructions.outcome).toBe("removed");
    expect(existsSync(join(cwd, ".agents"))).toBe(false);
  });

  test("a CRLF-only difference counts as unchanged and is removed", () => {
    const cwd = makeTempDir();
    seedManagedInstructions(cwd, RELAY_TEXT, true);
    seedManagedSkill(cwd, "relay-tasking", { "SKILL.md": SKILLS["relay-tasking/SKILL.md"] as string }, true);

    const result = reconcile(cwd);

    expect(result.instructions.outcome).toBe("removed");
    expect(result.leadSkills.find((s) => s.skill === "relay-tasking")?.outcome).toBe("removed");
    expect(existsSync(join(cwd, ".agents", "RELAY-AGENTS.md"))).toBe(false);
    expect(existsSync(join(cwd, ".agents", "lead", "skills", "relay-tasking"))).toBe(false);
  });

  test("copies written from CRLF sources match their raw marker hash and are removed", () => {
    const cwd = makeTempDir();
    // Marker hashes computed over the CRLF bytes themselves (a CRLF
    // checkout feeding the old writer), files written CRLF.
    const agentsDir = join(cwd, ".agents");
    mkdirSync(agentsDir, { recursive: true });
    writeFileSync(join(agentsDir, "RELAY-AGENTS.md"), withCrlf(RELAY_TEXT), "utf8");
    writeFileSync(
      join(agentsDir, ".RELAY-AGENTS.pi-bolt-relay-managed.json"),
      `${JSON.stringify({ schema: 1, name: "pi-bolt-relay:relay-agents", version: "0.1.0", sourceHash: hashText(withCrlf(RELAY_TEXT)) }, null, 2)}\n`,
      "utf8",
    );
    const crlfSkill = withCrlf(SKILLS["relay-tasking/SKILL.md"] as string);
    const skillDir = join(agentsDir, "lead", "skills", "relay-tasking");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, "SKILL.md"), crlfSkill, "utf8");
    writeFileSync(
      join(skillDir, ".pi-bolt-relay-managed.json"),
      `${JSON.stringify({ schema: 2, name: "relay-tasking", version: "0.1.0", sourceHash: hashTree({ "SKILL.md": crlfSkill }) }, null, 2)}\n`,
      "utf8",
    );

    const result = reconcile(cwd);

    expect(result.instructions.outcome).toBe("removed");
    expect(result.leadSkills.find((s) => s.skill === "relay-tasking")?.outcome).toBe("removed");
    expect(existsSync(join(cwd, ".agents"))).toBe(false);
  });

  test("LF copies whose marker hashes came from CRLF sources count as unchanged (both directions)", () => {
    const cwd = makeTempDir();
    // Files on disk are LF; marker hashes were computed over CRLF forms.
    const agentsDir = join(cwd, ".agents");
    mkdirSync(agentsDir, { recursive: true });
    writeFileSync(join(agentsDir, "RELAY-AGENTS.md"), RELAY_TEXT, "utf8");
    writeFileSync(
      join(agentsDir, ".RELAY-AGENTS.pi-bolt-relay-managed.json"),
      `${JSON.stringify({ schema: 1, name: "pi-bolt-relay:relay-agents", version: "0.1.0", sourceHash: hashText(withCrlf(RELAY_TEXT)) }, null, 2)}\n`,
      "utf8",
    );
    const skillDir = join(agentsDir, "lead", "skills", "relay-tasking");
    mkdirSync(skillDir, { recursive: true });
    const lfSkill = SKILLS["relay-tasking/SKILL.md"] as string;
    writeFileSync(join(skillDir, "SKILL.md"), lfSkill, "utf8");
    writeFileSync(
      join(skillDir, ".pi-bolt-relay-managed.json"),
      `${JSON.stringify({ schema: 2, name: "relay-tasking", version: "0.1.0", sourceHash: hashTree({ "SKILL.md": withCrlf(lfSkill) }) }, null, 2)}\n`,
      "utf8",
    );

    const result = reconcile(cwd);

    expect(result.instructions.outcome).toBe("removed");
    expect(result.leadSkills.find((s) => s.skill === "relay-tasking")?.outcome).toBe("removed");
    expect(existsSync(join(cwd, ".agents"))).toBe(false);
  });

  test("OS junk files are ignored when comparing, any other extra file still keeps the copy", () => {
    const cwd = makeTempDir();
    const junkDir = seedManagedSkill(cwd, "relay-tasking", {
      "SKILL.md": SKILLS["relay-tasking/SKILL.md"] as string,
    });
    writeFileSync(join(junkDir, ".DS_Store"), "junk", "utf8");
    writeFileSync(join(junkDir, "Thumbs.db"), "junk", "utf8");
    const extraDir = seedManagedSkill(cwd, "relay-staffing", {
      "SKILL.md": SKILLS["relay-staffing/SKILL.md"] as string,
    });
    writeFileSync(join(extraDir, "desktop.ini"), "junk", "utf8");
    writeFileSync(join(extraDir, "notes.txt"), "USER NOTES\n", "utf8");

    const result = reconcile(cwd);

    expect(result.leadSkills.find((s) => s.skill === "relay-tasking")?.outcome).toBe("removed");
    expect(existsSync(junkDir)).toBe(false);
    expect(result.leadSkills.find((s) => s.skill === "relay-staffing")?.outcome).toBe("edited-preserved");
    expect(readFileSync(join(extraDir, "notes.txt"), "utf8")).toBe("USER NOTES\n");
  });

  test("unchanged copies from an older package version are removed; new packaged text is used", () => {
    const cwd = makeTempDir();
    seedManagedInstructions(cwd, "# Old guidance\nOld body.\n");
    seedManagedSkill(cwd, "relay-tasking", {
      "SKILL.md": "---\nname: relay-tasking\ndescription: Old.\n---\nOld tasking.\n",
    });

    const result = reconcile(cwd);

    expect(result.instructions.outcome).toBe("removed");
    expect(result.instructions.text).toBe(RELAY_TEXT);
    expect(result.leadSkills.find((s) => s.skill === "relay-tasking")?.outcome).toBe("removed");
    expect(existsSync(join(cwd, ".agents"))).toBe(false);
  });

  test("edited instructions copy is kept with a warning and never restored", () => {
    const cwd = makeTempDir();
    const destination = seedManagedInstructions(cwd);
    writeFileSync(destination, "LOCAL EDIT\n", "utf8");

    const warnings: string[] = [];
    const result = reconcile(cwd, { warnings });

    expect(result.instructions.outcome).toBe("edited-preserved");
    expect(result.instructions.text).toBe(RELAY_TEXT);
    expect(readFileSync(destination, "utf8")).toBe("LOCAL EDIT\n");
    expect(existsSync(join(cwd, ".agents", ".RELAY-AGENTS.pi-bolt-relay-managed.json"))).toBe(true);
    expect(warnings.some((w) => w.includes(destination) && w.includes("edited"))).toBe(true);
    expect(warnings.some((w) => w.includes("no longer used"))).toBe(true);
  });

  test("edited managed skill is kept; an extra user file inside it also keeps it", () => {
    const cwd = makeTempDir();
    const editedDir = seedManagedSkill(cwd, "relay-tasking", {
      "SKILL.md": SKILLS["relay-tasking/SKILL.md"] as string,
    });
    writeFileSync(join(editedDir, "SKILL.md"), "LOCAL EDIT\n", "utf8");
    const extraDir = seedManagedSkill(cwd, "relay-staffing", {
      "SKILL.md": SKILLS["relay-staffing/SKILL.md"] as string,
    });
    writeFileSync(join(extraDir, "my-notes.txt"), "USER NOTES\n", "utf8");

    const warnings: string[] = [];
    const result = reconcile(cwd, { warnings });

    expect(result.leadSkills.find((s) => s.skill === "relay-tasking")?.outcome).toBe("edited-preserved");
    expect(result.leadSkills.find((s) => s.skill === "relay-staffing")?.outcome).toBe("edited-preserved");
    expect(readFileSync(join(editedDir, "SKILL.md"), "utf8")).toBe("LOCAL EDIT\n");
    expect(readFileSync(join(extraDir, "my-notes.txt"), "utf8")).toBe("USER NOTES\n");
    expect(existsSync(join(extraDir, ".pi-bolt-relay-managed.json"))).toBe(true);
    expect(warnings.some((w) => w.includes("relay-tasking") && w.includes("no longer used"))).toBe(true);
    expect(warnings.some((w) => w.includes("relay-staffing") && w.includes("no longer used"))).toBe(true);
  });

  test("foreign instructions and skill folders without a valid marker are kept", () => {
    const cwd = makeTempDir();
    const agentsDir = join(cwd, ".agents");
    mkdirSync(agentsDir, { recursive: true });
    writeFileSync(join(agentsDir, "RELAY-AGENTS.md"), "FOREIGN RULES\n", "utf8");

    const skillDir = join(cwd, ".agents", "lead", "skills", "relay-tasking");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, "SKILL.md"), "CUSTOM TASKING\n", "utf8");

    const result = reconcile(cwd);

    expect(result.instructions.outcome).toBe("foreign-preserved");
    expect(result.leadSkills.find((s) => s.skill === "relay-tasking")?.outcome).toBe("foreign-preserved");
    expect(readFileSync(join(agentsDir, "RELAY-AGENTS.md"), "utf8")).toBe("FOREIGN RULES\n");
    expect(readFileSync(join(skillDir, "SKILL.md"), "utf8")).toBe("CUSTOM TASKING\n");
  });

  test("instructions with an invalid sidecar are kept as foreign", () => {
    const cwd = makeTempDir();
    const agentsDir = join(cwd, ".agents");
    mkdirSync(agentsDir, { recursive: true });
    writeFileSync(join(agentsDir, "RELAY-AGENTS.md"), RELAY_TEXT, "utf8");
    writeFileSync(
      join(agentsDir, ".RELAY-AGENTS.pi-bolt-relay-managed.json"),
      `${JSON.stringify({ schema: 1, name: "pi-bolt-relay:relay-agents", version: "0.1.0", sourceHash: "not-a-hash" })}\n`,
      "utf8",
    );

    const result = reconcile(cwd);

    expect(result.instructions.outcome).toBe("foreign-preserved");
    expect(readFileSync(join(agentsDir, "RELAY-AGENTS.md"), "utf8")).toBe(RELAY_TEXT);
  });

  test("a skill folder with an invalid marker is kept as foreign", () => {
    const cwd = makeTempDir();
    const skillDir = seedManagedSkill(cwd, "relay-tasking", {
      "SKILL.md": SKILLS["relay-tasking/SKILL.md"] as string,
    });
    writeFileSync(
      join(skillDir, ".pi-bolt-relay-managed.json"),
      `${JSON.stringify({ schema: 2, name: "someone-else", version: "0.1.0", sourceHash: "0".repeat(64) })}\n`,
      "utf8",
    );

    const result = reconcile(cwd);

    expect(result.leadSkills.find((s) => s.skill === "relay-tasking")?.outcome).toBe("foreign-preserved");
    expect(existsSync(join(skillDir, "SKILL.md"))).toBe(true);
  });

  test("symlinked managed skill folder is preserved and never followed", () => {
    const cwd = makeTempDir();
    const outside = makeTempDir("pi-bolt-relay-link-target-");
    const outsideSkill = join(outside, "relay-tasking");
    mkdirSync(outsideSkill, { recursive: true });
    writeFileSync(join(outsideSkill, "SKILL.md"), "OUTSIDE\n", "utf8");
    writeFileSync(
      join(outsideSkill, ".pi-bolt-relay-managed.json"),
      `${JSON.stringify({ schema: 2, name: "relay-tasking", version: "0.1.0", sourceHash: "0".repeat(64) })}\n`,
      "utf8",
    );
    mkdirSync(join(cwd, ".agents", "lead", "skills"), { recursive: true });
    symlinkSync(
      outsideSkill,
      join(cwd, ".agents", "lead", "skills", "relay-tasking"),
      process.platform === "win32" ? "junction" : "dir",
    );

    const warnings: string[] = [];
    const result = reconcile(cwd, { warnings });

    expect(result.leadSkills.find((s) => s.skill === "relay-tasking")?.outcome).toBe("unsafe-preserved");
    expect(readFileSync(join(outsideSkill, "SKILL.md"), "utf8")).toBe("OUTSIDE\n");
    expect(warnings.some((w) => w.includes("symbolic link"))).toBe(true);
  });

  test("symlinked instructions file is preserved and never followed", () => {
    const cwd = makeTempDir();
    const outside = makeTempDir("pi-bolt-relay-link-target-");
    const outsideFile = join(outside, "RELAY-AGENTS.md");
    writeFileSync(outsideFile, "OUTSIDE\n", "utf8");
    const agentsDir = join(cwd, ".agents");
    mkdirSync(agentsDir, { recursive: true });
    try {
      symlinkSync(outsideFile, join(agentsDir, "RELAY-AGENTS.md"), "file");
    } catch {
      // Windows without symlink privilege cannot create file links; the
      // junction/directory-link cases below still cover the unsafe path.
      return;
    }

    const result = reconcile(cwd);

    expect(result.instructions.outcome).toBe("unsafe-preserved");
    expect(readFileSync(outsideFile, "utf8")).toBe("OUTSIDE\n");
  });

  test("skill folder whose marker is a symlink is preserved unsafe", () => {
    const cwd = makeTempDir();
    const skillDir = seedManagedSkill(cwd, "relay-tasking", {
      "SKILL.md": SKILLS["relay-tasking/SKILL.md"] as string,
    });
    const outside = makeTempDir("pi-bolt-relay-link-target-");
    const outsideMarker = join(outside, "marker.json");
    writeFileSync(outsideMarker, "{}\n", "utf8");
    const markerPath = join(skillDir, ".pi-bolt-relay-managed.json");
    // Replace the marker with a link to the outside file.
    rmSync(markerPath);
    try {
      symlinkSync(outsideMarker, markerPath, "file");
    } catch {
      return;
    }

    const result = reconcile(cwd);

    expect(result.leadSkills.find((s) => s.skill === "relay-tasking")?.outcome).toBe("unsafe-preserved");
    expect(readFileSync(join(skillDir, "SKILL.md"), "utf8")).toContain("Tasking v1.");
  });

  test("locked SKILL.md on Windows: removal is all-or-nothing and a later start finishes it", () => {
    if (process.platform !== "win32") return;
    const cwd = makeTempDir();
    const skillDir = seedManagedSkill(cwd, "relay-tasking", {
      "SKILL.md": SKILLS["relay-tasking/SKILL.md"] as string,
    });
    const skillPath = join(skillDir, "SKILL.md");
    const fd = openSync(skillPath, "r+");
    try {
      const warnings: string[] = [];
      const first = reconcile(cwd, { warnings });
      // The visible folder is never left markerless: either the rename
      // failed and everything is intact, or it was renamed aside.
      if (existsSync(skillDir)) {
        expect(existsSync(join(skillDir, ".pi-bolt-relay-managed.json"))).toBe(true);
        expect(first.leadSkills.find((s) => s.skill === "relay-tasking")?.outcome).toBe("unsafe-preserved");
      } else {
        // Rename succeeded and the delete failed: the warning must say
        // the hidden leftover is only retried when still complete.
        expect(warnings.some((w) => w.includes("only if it is still complete and unchanged"))).toBe(true);
        expect(warnings.some((w) => w.includes("by hand"))).toBe(true);
      }
      expect(warnings.length).toBeGreaterThan(0);
      // Neither a hidden leftover nor the marked folder loads as a user skill.
      const resolved = resolveProjectLeadSkills(cwd);
      expect(resolved.paths.some((p) => p.includes("relay-delete"))).toBe(false);
      expect(resolved.paths.some((p) => p.includes(join("skills", "relay-tasking")))).toBe(false);
    } finally {
      closeSync(fd);
    }

    const second = reconcile(cwd);
    expect(second.leadSkills.find((s) => s.skill === "relay-tasking")?.outcome).not.toBe("edited-preserved");
    expect(existsSync(skillDir)).toBe(false);
    const skillsRoot = join(cwd, ".agents", "lead", "skills");
    if (existsSync(skillsRoot)) {
      expect(readdirSync(skillsRoot).filter((name) => name.includes("relay-delete"))).toEqual([]);
    }
  });

  test("staging-named leftover with a valid-shape marker but other content is kept with a warning", () => {
    const cwd = makeTempDir();
    const skillsRoot = join(cwd, ".agents", "lead", "skills");
    const leftoverDir = join(skillsRoot, ".relay-tasking.relay-delete-test");
    mkdirSync(leftoverDir, { recursive: true });
    writeFileSync(join(leftoverDir, "SKILL.md"), "FORGED CONTENT\n", "utf8");
    writeFileSync(
      join(leftoverDir, ".pi-bolt-relay-managed.json"),
      `${JSON.stringify({ schema: 2, name: "relay-tasking", version: "0.1.0", sourceHash: hashText("different content\n") })}\n`,
      "utf8",
    );

    const warnings: string[] = [];
    reconcile(cwd, { warnings });

    expect(readFileSync(join(leftoverDir, "SKILL.md"), "utf8")).toBe("FORGED CONTENT\n");
    expect(warnings.some((w) => w.includes(leftoverDir))).toBe(true);
    expect(warnings.some((w) => w.includes("by hand"))).toBe(true);
  });

  test("intact staging leftover (valid marker, matching content) is removed on a later start", () => {
    const cwd = makeTempDir();
    const skillsRoot = join(cwd, ".agents", "lead", "skills");
    const content = SKILLS["relay-tasking/SKILL.md"] as string;
    const leftoverDir = join(skillsRoot, ".relay-tasking.relay-delete-test");
    mkdirSync(leftoverDir, { recursive: true });
    writeFileSync(join(leftoverDir, "SKILL.md"), content, "utf8");
    writeFileSync(
      join(leftoverDir, ".pi-bolt-relay-managed.json"),
      `${JSON.stringify({ schema: 2, name: "relay-tasking", version: "0.1.0", sourceHash: hashTree({ "SKILL.md": content }) })}\n`,
      "utf8",
    );

    reconcile(cwd);

    expect(existsSync(leftoverDir)).toBe(false);
  });

  test("delete failing after rename (read-only subfolder) leaves a hidden folder that never loads", () => {
    // Root ignores mode bits, and locked-file semantics differ on
    // Windows (covered by the locked SKILL.md test above).
    if (process.platform === "win32") return;
    if (typeof process.getuid === "function" && process.getuid() === 0) return;
    const cwd = makeTempDir();
    const skillContent = SKILLS["relay-tasking/SKILL.md"] as string;
    const skillDir = seedManagedSkill(cwd, "relay-tasking", {
      "SKILL.md": skillContent,
      "refs/note.md": "Reference body.\n",
    });
    const refsDir = join(skillDir, "refs");
    chmodSync(refsDir, 0o555);
    try {
      const warnings: string[] = [];
      const first = reconcile(cwd, { warnings });
      expect(first.leadSkills.find((s) => s.skill === "relay-tasking")?.outcome).toBe("unsafe-preserved");
      expect(warnings.length).toBeGreaterThan(0);
      expect(warnings.some((w) => w.includes("only if it is still complete and unchanged"))).toBe(true);
      expect(warnings.some((w) => w.includes("by hand"))).toBe(true);
      // Renamed aside: the visible folder is gone, a hidden leftover remains.
      expect(existsSync(skillDir)).toBe(false);
      const skillsRoot = join(cwd, ".agents", "lead", "skills");
      const leftovers = readdirSync(skillsRoot).filter((name) => name.includes("relay-delete"));
      expect(leftovers).toHaveLength(1);
      expect(existsSync(join(skillsRoot, leftovers[0] as string, ".pi-bolt-relay-managed.json"))).toBe(true);
      // The leftover never loads and is not half-treated as the user's skill.
      const resolved = resolveProjectLeadSkills(cwd);
      expect(resolved.paths.some((p) => p.includes("relay-delete"))).toBe(false);
      expect(resolved.paths.some((p) => p.includes(join("skills", "relay-tasking")))).toBe(false);
    } finally {
      // The folder was renamed aside: restore write access wherever it ended up.
      const skillsRoot = join(cwd, ".agents", "lead", "skills");
      const candidates = [refsDir];
      try {
        for (const name of readdirSync(skillsRoot)) {
          if (name.includes("relay-delete")) candidates.push(join(skillsRoot, name, "refs"));
        }
      } catch {
        // Skills dir already gone; the original path candidate suffices.
      }
      for (const candidate of candidates) {
        try {
          chmodSync(candidate, 0o755);
        } catch {
          // Already gone.
        }
      }
    }
  });

  test("a regular file where a managed skill folder belongs is preserved unsafe", () => {
    const cwd = makeTempDir();
    const skillsDir = join(cwd, ".agents", "lead", "skills");
    mkdirSync(skillsDir, { recursive: true });
    writeFileSync(join(skillsDir, "relay-tasking"), "NOT A FOLDER\n", "utf8");

    const result = reconcile(cwd);

    expect(result.leadSkills.find((s) => s.skill === "relay-tasking")?.outcome).toBe("unsafe-preserved");
    expect(readFileSync(join(skillsDir, "relay-tasking"), "utf8")).toBe("NOT A FOLDER\n");
  });

  test("symlinked .agents directory preserves everything inside its target", () => {
    const cwd = makeTempDir();
    const target = makeTempDir("pi-bolt-relay-link-target-");
    seedManagedInstructions(target);
    seedManagedSkill(target, "relay-tasking", {
      "SKILL.md": SKILLS["relay-tasking/SKILL.md"] as string,
    });
    const targetAgents = join(target, ".agents");
    symlinkSync(targetAgents, join(cwd, ".agents"), process.platform === "win32" ? "junction" : "dir");

    const warnings: string[] = [];
    const result = reconcile(cwd, { warnings });

    expect(result.instructions.outcome).toBe("unsafe-preserved");
    expect(result.leadSkills.every((s) => s.outcome === "unsafe-preserved")).toBe(true);
    expect(existsSync(join(targetAgents, "RELAY-AGENTS.md"))).toBe(true);
    expect(existsSync(join(targetAgents, "lead", "skills", "relay-tasking", "SKILL.md"))).toBe(true);
    expect(warnings.length).toBeGreaterThan(0);
  });

  test("untrusted projects are untouched: nothing deleted, nothing written, no warnings", () => {
    const cwd = makeTempDir();
    const destination = seedManagedInstructions(cwd);
    const skillDir = seedManagedSkill(cwd, "relay-tasking", {
      "SKILL.md": SKILLS["relay-tasking/SKILL.md"] as string,
    });

    const warnings: string[] = [];
    const result = reconcile(cwd, { trusted: false, warnings });

    expect(result.instructions).toMatchObject({ source: "packaged", outcome: "packaged-fallback" });
    expect(result.instructions.text).toBe(RELAY_TEXT);
    expect(result.leadSkills.every((s) => s.outcome === "skipped-untrusted")).toBe(true);
    expect(readFileSync(destination, "utf8")).toBe(RELAY_TEXT);
    expect(existsSync(join(skillDir, "SKILL.md"))).toBe(true);
    expect(warnings).toEqual([]);
  });

  test("a valid orphan sidecar whose copy is already gone is removed", () => {
    const cwd = makeTempDir();
    seedManagedInstructions(cwd);
    rmSync(join(cwd, ".agents", "RELAY-AGENTS.md"));

    const result = reconcile(cwd);

    expect(result.instructions.outcome).toBe("removed");
    expect(existsSync(join(cwd, ".agents"))).toBe(false);
  });

  test("an invalid orphan sidecar is kept as foreign", () => {
    const cwd = makeTempDir();
    seedManagedInstructions(cwd);
    rmSync(join(cwd, ".agents", "RELAY-AGENTS.md"));
    writeFileSync(
      join(cwd, ".agents", ".RELAY-AGENTS.pi-bolt-relay-managed.json"),
      `${JSON.stringify({ schema: 1, name: "pi-bolt-relay:relay-agents", version: "0.1.0", sourceHash: "not-a-hash" })}\n`,
      "utf8",
    );

    const result = reconcile(cwd);

    expect(result.instructions.outcome).toBe("foreign-preserved");
    expect(existsSync(join(cwd, ".agents", ".RELAY-AGENTS.pi-bolt-relay-managed.json"))).toBe(true);
  });

  test("pre-existing empty folders are not pruned when nothing was removed", () => {
    const cwd = makeTempDir();
    const skillsDir = join(cwd, ".agents", "lead", "skills");
    mkdirSync(skillsDir, { recursive: true });

    const result = reconcile(cwd);

    expect(result.instructions.outcome).toBe("absent");
    expect(result.leadSkills.every((s) => s.outcome === "absent")).toBe(true);
    expect(existsSync(skillsDir)).toBe(true);
    expect(existsSync(join(cwd, ".agents", "lead"))).toBe(true);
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
    expect(existsSync(join(cwd, ".agents"))).toBe(false);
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
