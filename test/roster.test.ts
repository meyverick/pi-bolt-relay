import { afterEach, describe, expect, test } from "bun:test";
import { loadSkills } from "@earendil-works/pi-coding-agent";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { findPackageRoot, resolvePackagedLeadSkillsDir } from "../src/package-root.ts";
import {
  discoverAgentSkillSummaries,
  isValidAgentSlug,
  resolveAgentResult,
  resolveProjectLeadSkills,
  scanRelayRoster,
} from "../src/roster.ts";
import { cleanupTempDirs, makeTempDir } from "./fakes.ts";

const PRIVATE_BODY = "PRIVATE_PERSONA_BODY_SENTINEL";

function writePersona(cwd: string, slug: string, content: string): void {
  const dir = join(cwd, ".agents", slug);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "AGENTS.md"), content, "utf8");
}

function validPersona(extraMetadata: readonly string[] = []): string {
  return [
    "---",
    "name: backend",
    "description: Owns backend services and data.",
    ...(extraMetadata.length > 0 ? ["metadata:", ...extraMetadata] : []),
    "---",
    "",
    PRIVATE_BODY,
    "",
  ].join("\n");
}

afterEach(() => {
  cleanupTempDirs();
});

describe("roster discovery", () => {
  test("discovers valid specialists with metadata and skills, without private bodies", () => {
    const cwd = makeTempDir();
    writePersona(
      cwd,
      "backend",
      validPersona([
        "  model: anthropic/claude-sonnet-4-5",
        "  excludeExtensions: [legacy-ext]",
        "  tools:",
        "    - read",
      ]),
    );
    const skillsDir = join(cwd, ".agents", "backend", "skills", "db-migrate");
    mkdirSync(skillsDir, { recursive: true });
    writeFileSync(
      join(skillsDir, "SKILL.md"),
      "---\nname: db-migrate\ndescription: Run schema migrations.\n---\nSkill body.\n",
      "utf8",
    );

    const scan = scanRelayRoster(cwd);
    expect(scan.diagnostics).toEqual([]);
    expect(scan.agents).toHaveLength(1);
    const entry = scan.agents[0];
    expect(entry?.slug).toBe("backend");
    expect(entry?.name).toBe("backend");
    expect(entry?.metadata.model).toBe("anthropic/claude-sonnet-4-5");
    expect(entry?.metadata.excludeExtensions).toEqual(["legacy-ext"]);
    expect(entry?.metadata.tools).toEqual(["read"]);
    expect(entry?.skills).toEqual([{ name: "db-migrate", description: "Run schema migrations." }]);
    expect(JSON.stringify(scan)).not.toContain(PRIVATE_BODY);

    const resolved = resolveAgentResult(cwd, "backend");
    expect(resolved.ok).toBe(true);
    if (resolved.ok) expect(resolved.persona.body).toContain(PRIVATE_BODY);
  });

  test("reserved slugs main, lead, and skills cannot be resolved as specialists", () => {
    const cwd = makeTempDir();
    writePersona(cwd, "lead", "---\nname: lead\ndescription: Coordinator.\n---\nLead body.\n");
    writePersona(cwd, "skills", "---\nname: skills\ndescription: Not a persona.\n---\nBody.\n");
    writePersona(cwd, "main", "---\nname: main\ndescription: Not a persona.\n---\nBody.\n");

    for (const slug of ["main", "lead", "skills"]) {
      const result = resolveAgentResult(cwd, slug);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).toBe("reserved");
        expect(result.errors.join("; ")).toContain("reserved");
        if (slug === "skills") {
          expect(result.errors.join("; ")).toContain("shared skills directory");
        } else {
          expect(result.errors.join("; ")).toContain("coordinator");
        }
      }
      expect(isValidAgentSlug(slug)).toBe(false);
    }

    const scan = scanRelayRoster(cwd);
    expect(scan.agents).toEqual([]);
    // Only the stray main persona is diagnosed; lead/skills are legitimate dirs.
    expect(scan.diagnostics).toHaveLength(1);
    expect(scan.diagnostics[0]?.slug).toBe("main");
  });

  test("user lead skill paths: folders, flat files and nested groups; marked folders at any depth and escaping symlinks excluded", () => {
    const cwd = makeTempDir();
    const skillsRoot = join(cwd, ".agents", "lead", "skills");
    const writeSkill = (rel: string, name: string, description?: string) => {
      const path = join(skillsRoot, rel);
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(
        path,
        `---\nname: ${name}\n${description ? `description: ${description}\n` : ""}---\nBody.\n`,
        "utf8",
      );
    };
    writeSkill(join("custom-lead-skill", "SKILL.md"), "custom-lead-skill", "Custom folder skill.");
    writeSkill("flat-lead-skill.md", "flat-lead-skill", "Custom flat skill.");
    writeSkill(join("group", "nested-skill", "SKILL.md"), "nested-skill", "Nested group skill.");
    writeSkill(join("group", "deep-group", "deep-skill", "SKILL.md"), "deep-skill", "Deep skill.");
    // Name collisions are Pi's call now: the path is still handed over.
    writeSkill(join("relay-apply", "SKILL.md"), "relay-apply", "User copy of a packaged skill.");
    // Marked folders never load, at the top level or nested.
    writeSkill(join("old-managed", "SKILL.md"), "old-managed", "Edited old managed copy.");
    writeFileSync(join(skillsRoot, "old-managed", ".pi-bolt-relay-managed.json"), "{}\n", "utf8");
    writeSkill(join("group", "nested-managed", "SKILL.md"), "nested-managed", "Marked nested copy.");
    writeFileSync(join(skillsRoot, "group", "nested-managed", ".pi-bolt-relay-managed.json"), "{}\n", "utf8");
    writeSkill(join("marked-group", "hidden-skill", "SKILL.md"), "hidden-skill", "Under a marked group.");
    writeFileSync(join(skillsRoot, "marked-group", ".pi-bolt-relay-managed.json"), "{}\n", "utf8");

    const resolved = resolveProjectLeadSkills(cwd);

    expect(resolved.skillsDir).toBe(skillsRoot);
    expect(resolved.paths).toEqual([
      join(skillsRoot, "custom-lead-skill"),
      join(skillsRoot, "flat-lead-skill.md"),
      join(skillsRoot, "group", "deep-group", "deep-skill"),
      join(skillsRoot, "group", "nested-skill"),
      join(skillsRoot, "relay-apply"),
    ]);
  });

  test("paths handed to Pi's real loader yield exactly the skills Pi loads", async () => {
    const cwd = makeTempDir();
    const skillsRoot = join(cwd, ".agents", "lead", "skills");
    const writeSkillFile = (rel: string, content: string) => {
      const path = join(skillsRoot, rel);
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, content, "utf8");
    };
    const fm = (name: string | undefined, description: string) =>
      `---\n${name ? `name: ${name}\n` : ""}description: ${description}\n---\nBody.\n`;
    writeSkillFile(join("custom-lead-skill", "SKILL.md"), fm("custom-lead-skill", "Custom folder skill."));
    writeSkillFile(join("group", "nested-skill", "SKILL.md"), fm("nested-skill", "Nested group skill."));
    // This folder's own .gitignore excludes its SKILL.md in Pi; with
    // the whole folder handed over, Pi also does not load its flat
    // sibling (flat files count only at the contributed root).
    writeSkillFile(join("ignored-skill", "SKILL.md"), fm("ignored-skill", "Ignored skill."));
    writeSkillFile(join("ignored-skill", "other.md"), fm("other-skill", "Other file skill."));
    writeFileSync(join(skillsRoot, "ignored-skill", ".gitignore"), "/SKILL.md\n", "utf8");
    // Two nameless flat files: Pi names both after the parent folder.
    writeSkillFile("aaa-first.md", fm(undefined, "First nameless flat skill."));
    writeSkillFile("bbb-second.md", fm(undefined, "Second nameless flat skill."));
    // A user skill colliding with a packaged name: packaged must win.
    writeSkillFile(join("relay-tasking", "SKILL.md"), fm("relay-tasking", "User copy."));

    const resolved = resolveProjectLeadSkills(cwd);
    const packagedDir = resolvePackagedLeadSkillsDir();
    if (!packagedDir) throw new Error("packaged lead skills dir must resolve in tests");
    const loaded = loadSkills({
      cwd,
      agentDir: makeTempDir("pi-bolt-relay-empty-agent-"),
      skillPaths: [packagedDir, ...resolved.paths],
      includeDefaults: false,
    });

    expect(loaded.skills.map((s) => s.name).sort()).toEqual([
      "custom-lead-skill",
      "nested-skill",
      "relay-apply",
      "relay-authoring",
      "relay-staffing",
      "relay-tasking",
      "skills",
    ]);
    const byName = new Map(loaded.skills.map((s) => [s.name, s]));
    // The nameless-flat winner is the first file, named after the folder.
    expect(byName.get("skills")?.filePath).toBe(join(skillsRoot, "aaa-first.md"));
    // The ignore-excluded folder contributes nothing under whole-folder handoff.
    expect(byName.has("ignored-skill")).toBe(false);
    expect(byName.has("other-skill")).toBe(false);
    // Packaged wins the name clash.
    expect(byName.get("relay-tasking")?.filePath.startsWith(packagedDir)).toBe(true);
  });

  test("clean skills folder is handed to Pi whole so its root ignore file applies (real loader)", () => {
    const cwd = makeTempDir();
    const skillsRoot = join(cwd, ".agents", "lead", "skills");
    const writeSkill = (rel: string, name: string) => {
      const path = join(skillsRoot, rel);
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, `---\nname: ${name}\ndescription: ${name} skill.\n---\nBody.\n`, "utf8");
    };
    writeSkill(join("excluded-skill", "SKILL.md"), "excluded-skill");
    writeSkill(join("included-skill", "SKILL.md"), "included-skill");
    writeSkill(join("group", "nested-skill", "SKILL.md"), "nested-skill");
    // Root ignore file excludes one skill folder's SKILL.md.
    writeFileSync(join(skillsRoot, ".gitignore"), "/excluded-skill/SKILL.md\n", "utf8");

    const warnings: string[] = [];
    const resolved = resolveProjectLeadSkills(cwd, { warn: (m) => warnings.push(m) });
    expect(resolved.paths).toEqual([skillsRoot]);
    expect(warnings).toEqual([]);

    const packagedDir = resolvePackagedLeadSkillsDir();
    if (!packagedDir) throw new Error("packaged lead skills dir must resolve in tests");
    const loaded = loadSkills({
      cwd,
      agentDir: makeTempDir("pi-bolt-relay-empty-agent-"),
      skillPaths: [packagedDir, ...resolved.paths],
      includeDefaults: false,
    });
    expect(loaded.skills.map((s) => s.name).sort()).toEqual([
      "included-skill",
      "nested-skill",
      "relay-apply",
      "relay-authoring",
      "relay-staffing",
      "relay-tasking",
    ]);
  });

  test("marked folder forces per-path handoff with a root-ignore warning; real loader loads the rest (real loader)", () => {
    const cwd = makeTempDir();
    const skillsRoot = join(cwd, ".agents", "lead", "skills");
    const writeSkill = (rel: string, name: string) => {
      const path = join(skillsRoot, rel);
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, `---\nname: ${name}\ndescription: ${name} skill.\n---\nBody.\n`, "utf8");
    };
    writeSkill(join("always-loaded", "SKILL.md"), "always-loaded");
    writeSkill(join("marked-skill", "SKILL.md"), "marked-skill");
    writeFileSync(join(skillsRoot, "marked-skill", ".pi-bolt-relay-managed.json"), "{}\n", "utf8");
    // This root ignore file would exclude always-loaded if the whole
    // folder were handed over; per-path handoff means it does not apply.
    writeFileSync(join(skillsRoot, ".gitignore"), "/always-loaded/SKILL.md\n", "utf8");

    const warnings: string[] = [];
    const resolved = resolveProjectLeadSkills(cwd, { warn: (m) => warnings.push(m) });
    expect(resolved.paths).toEqual([join(skillsRoot, "always-loaded")]);
    // One warning for the root ignore file, one for the marked folder.
    expect(warnings).toHaveLength(2);
    expect(
      warnings.some((w) => w.includes(join(skillsRoot, ".gitignore")) && w.includes("will not be applied")),
    ).toBe(true);
    expect(
      warnings.some((w) => w.includes(join(skillsRoot, "marked-skill")) && w.includes("not loaded")),
    ).toBe(true);

    const packagedDir = resolvePackagedLeadSkillsDir();
    if (!packagedDir) throw new Error("packaged lead skills dir must resolve in tests");
    const loaded = loadSkills({
      cwd,
      agentDir: makeTempDir("pi-bolt-relay-empty-agent-"),
      skillPaths: [packagedDir, ...resolved.paths],
      includeDefaults: false,
    });
    expect(loaded.skills.map((s) => s.name).sort()).toEqual([
      "always-loaded",
      "relay-apply",
      "relay-authoring",
      "relay-staffing",
      "relay-tasking",
    ]);
  });

  test("renamed marked copies warn once (incl. nested); packaged-name marked copies stay silent; deleting the marker loads it", () => {
    const cwd = makeTempDir();
    const skillsRoot = join(cwd, ".agents", "lead", "skills");
    const writeMarked = (rel: string, name: string) => {
      const dir = join(skillsRoot, rel);
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, "SKILL.md"),
        `---\nname: ${name}\ndescription: ${name} skill.\n---\nBody.\n`,
        "utf8",
      );
      writeFileSync(join(dir, ".pi-bolt-relay-managed.json"), "{}\n", "utf8");
      return dir;
    };
    const renamedDir = writeMarked("my-apply", "my-apply");
    const nestedDir = writeMarked(join("group", "my-nested"), "my-nested");
    // Packaged-name marked copies (unchanged or edited) get no extra warning.
    writeMarked("relay-apply", "relay-apply");
    const editedPackagedDir = writeMarked("relay-tasking", "relay-tasking");
    writeFileSync(join(editedPackagedDir, "SKILL.md"), "EDITED BODY\n", "utf8");

    const warnings: string[] = [];
    const resolved = resolveProjectLeadSkills(cwd, { warn: (m) => warnings.push(m) });
    expect(resolved.paths.some((p) => p.includes("my-apply"))).toBe(false);
    expect(warnings).toHaveLength(2);
    expect(warnings.some((w) => w.includes(renamedDir) && w.includes("not loaded"))).toBe(true);
    expect(warnings.some((w) => w.includes(nestedDir) && w.includes("not loaded"))).toBe(true);
    expect(warnings.some((w) => w.includes("relay-apply"))).toBe(false);
    expect(warnings.some((w) => w.includes("relay-tasking"))).toBe(false);

    // Deleting the copied marker makes the renamed skill the user's own: it loads.
    rmSync(join(renamedDir, ".pi-bolt-relay-managed.json"));
    const packagedDir = resolvePackagedLeadSkillsDir();
    if (!packagedDir) throw new Error("packaged lead skills dir must resolve in tests");
    const after = resolveProjectLeadSkills(cwd, { warn: (m) => warnings.push(m) });
    const loaded = loadSkills({
      cwd,
      agentDir: makeTempDir("pi-bolt-relay-empty-agent-"),
      skillPaths: [packagedDir, ...after.paths],
      includeDefaults: false,
    });
    expect(loaded.skills.map((s) => s.name)).toContain("my-apply");
  });

  test("symlinked .agents is refused for user lead skills with a warning", () => {
    const cwd = makeTempDir();
    const outside = makeTempDir();
    const outsideAgents = join(outside, "agentsroot");
    const evilDir = join(outsideAgents, "lead", "skills", "evil-skill");
    mkdirSync(evilDir, { recursive: true });
    writeFileSync(
      join(evilDir, "SKILL.md"),
      "---\nname: evil-skill\ndescription: Escaped skill.\n---\nBody.\n",
      "utf8",
    );
    symlinkSync(outsideAgents, join(cwd, ".agents"), process.platform === "win32" ? "junction" : "dir");

    const warnings: string[] = [];
    const resolved = resolveProjectLeadSkills(cwd, { warn: (m) => warnings.push(m) });

    expect(resolved.paths).toEqual([]);
    expect(warnings.some((w) => w.includes(join(cwd, ".agents")) && w.includes("symbolic link"))).toBe(true);
  });

  test("lead skill symlink escaping .agents/ is refused", () => {
    const cwd = makeTempDir();
    const outside = makeTempDir();
    const evilDir = join(outside, "evil-skill");
    mkdirSync(evilDir, { recursive: true });
    writeFileSync(
      join(evilDir, "SKILL.md"),
      "---\nname: evil-skill\ndescription: Escaped skill.\n---\nBody.\n",
      "utf8",
    );
    mkdirSync(join(cwd, ".agents", "lead", "skills"), { recursive: true });
    symlinkSync(
      evilDir,
      join(cwd, ".agents", "lead", "skills", "evil-skill"),
      process.platform === "win32" ? "junction" : "dir",
    );

    const resolved = resolveProjectLeadSkills(cwd);
    expect(resolved.paths).toEqual([]);
  });

  test("malformed personas produce diagnostics and are excluded from agents", () => {
    const cwd = makeTempDir();
    writePersona(cwd, "broken", "---\nname: broken\n---\n# Missing description\n");
    writePersona(cwd, "backend", validPersona());

    const scan = scanRelayRoster(cwd);
    expect(scan.agents.map((a) => a.slug)).toEqual(["backend"]);
    expect(scan.diagnostics).toHaveLength(1);
    expect(scan.diagnostics[0]?.slug).toBe("broken");
    expect(scan.diagnostics[0]?.errors.join("; ")).toContain("description");

    const resolved = resolveAgentResult(cwd, "broken");
    expect(resolved.ok).toBe(false);
    if (!resolved.ok) expect(resolved.reason).toBe("invalid_frontmatter");
  });

  test("unknown and invalid slugs fail cleanly", () => {
    const cwd = makeTempDir();
    const unknown = resolveAgentResult(cwd, "qa");
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) {
      expect(unknown.reason).toBe("not_found");
      expect(unknown.errors.join("; ")).toContain("Unknown project agent 'qa'");
    }

    const invalid = resolveAgentResult(cwd, "Bad_Slug!");
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) expect(invalid.reason).toBe("invalid_slug");
  });

  test("directories with invalid slug names are silently skipped by scans", () => {
    const cwd = makeTempDir();
    writePersona(cwd, "UPPER", validPersona());
    writePersona(cwd, "backend", validPersona());
    const scan = scanRelayRoster(cwd);
    expect(scan.agents.map((a) => a.slug)).toEqual(["backend"]);
    expect(scan.diagnostics).toEqual([]);
  });

  test("scan of a project without .agents returns empty results", () => {
    const cwd = makeTempDir();
    expect(scanRelayRoster(cwd)).toEqual({ agents: [], diagnostics: [] });
  });

  test("subdirectory launch discovers repo-root roster and user lead skills", () => {
    const repo = makeTempDir();
    mkdirSync(join(repo, ".git"), { recursive: true });
    writePersona(repo, "backend", validPersona());
    const repoSkillDir = join(repo, ".agents", "lead", "skills", "repo-skill");
    mkdirSync(repoSkillDir, { recursive: true });
    writeFileSync(
      join(repoSkillDir, "SKILL.md"),
      "---\nname: repo-skill\ndescription: Repo custom lead skill.\n---\nBody.\n",
      "utf8",
    );
    const sub = join(repo, "packages", "app");
    mkdirSync(sub, { recursive: true });

    expect(scanRelayRoster(sub).agents.map((a) => a.slug)).toEqual(["backend"]);
    const backend = resolveAgentResult(sub, "backend");
    expect(backend.ok).toBe(true);
    const leadSkills = resolveProjectLeadSkills(sub);
    expect(leadSkills.skillsDir).toBe(join(repo, ".agents", "lead", "skills"));
    // No marked or escaping entries: the whole folder is handed to Pi.
    expect(leadSkills.paths).toEqual([join(repo, ".agents", "lead", "skills")]);
  });

  test("resolveProjectLeadSkills rejects a skills symlink escaping .agents/", () => {
    const repo = makeTempDir();
    const outside = makeTempDir();
    mkdirSync(join(repo, ".agents", "lead"), { recursive: true });
    mkdirSync(join(outside, "evil"), { recursive: true });
    writeFileSync(
      join(outside, "evil", "SKILL.md"),
      "---\nname: evil\ndescription: Escaped skill.\n---\nBody.\n",
      "utf8",
    );
    const linkPath = join(repo, ".agents", "lead", "skills");
    symlinkSync(outside, linkPath, process.platform === "win32" ? "junction" : "dir");

    expect(resolveProjectLeadSkills(repo).skillsDir).toBeUndefined();
    expect(resolveProjectLeadSkills(repo).paths).toEqual([]);
  });

  test("roster and lead skills never adopt home directory .agents/", () => {
    const fakeHome = makeTempDir();
    writePersona(fakeHome, "backend", validPersona());
    const homeLeadSkills = join(fakeHome, ".agents", "lead", "skills", "home-skill");
    mkdirSync(homeLeadSkills, { recursive: true });
    writeFileSync(
      join(homeLeadSkills, "SKILL.md"),
      "---\nname: home-skill\ndescription: Home skill.\n---\nBody.\n",
      "utf8",
    );
    const standalone = join(fakeHome, "projects", "standalone");
    mkdirSync(standalone, { recursive: true });

    expect(resolveProjectLeadSkills(standalone, { homeDir: fakeHome }).paths).toEqual([]);
    expect(scanRelayRoster(standalone, fakeHome)).toEqual({ agents: [], diagnostics: [] });
    const resolved = resolveAgentResult(standalone, "backend", fakeHome);
    expect(resolved.ok).toBe(false);
  });

  test("package-root locator finds all four packaged lead skills and handles missing dir", () => {
    const pkgRoot = findPackageRoot();
    expect(pkgRoot.length).toBeGreaterThan(0);
    const packagedDir = resolvePackagedLeadSkillsDir();
    expect(packagedDir).toBe(join(pkgRoot, "resources", "personas", "lead", "skills"));
    expect(discoverAgentSkillSummaries(packagedDir).map((s) => s.name)).toEqual([
      "relay-apply",
      "relay-authoring",
      "relay-staffing",
      "relay-tasking",
    ]);
    expect(resolvePackagedLeadSkillsDir(pathToFileURL(join(makeTempDir(), "index.js")).href)).toBeUndefined();
  });
});
