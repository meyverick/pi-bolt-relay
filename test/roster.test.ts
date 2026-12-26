import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { findPackageRoot, resolvePackagedLeadSkillsDir } from "../src/package-root.ts";
import {
  discoverAgentSkillSummaries,
  isValidAgentSlug,
  resolveAgentResult,
  resolveProjectLeadPersona,
  resolveProjectLeadSkillsDir,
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

  test("project lead persona resolves through the dedicated foreground path", () => {
    const cwd = makeTempDir();
    writePersona(cwd, "lead", "---\nname: lead\ndescription: Project coordinator.\n---\nCustom lead body.\n");
    const result = resolveProjectLeadPersona(cwd);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.persona.slug).toBe("lead");
      expect(result.persona.body).toBe("Custom lead body.");
    }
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

  test("subdirectory launch discovers repo-root roster, lead persona, and lead skills", () => {
    const repo = makeTempDir();
    mkdirSync(join(repo, ".git"), { recursive: true });
    writePersona(repo, "backend", validPersona());
    writePersona(repo, "lead", "---\nname: lead\ndescription: Coordinator.\n---\nLead body.\n");
    const leadSkillsDir = join(repo, ".agents", "lead", "skills", "relay-apply");
    mkdirSync(leadSkillsDir, { recursive: true });
    writeFileSync(
      join(leadSkillsDir, "SKILL.md"),
      "---\nname: relay-apply\ndescription: Apply change.\n---\nBody.\n",
      "utf8",
    );
    const sub = join(repo, "packages", "app");
    mkdirSync(sub, { recursive: true });

    expect(scanRelayRoster(sub).agents.map((a) => a.slug)).toEqual(["backend"]);
    const backend = resolveAgentResult(sub, "backend");
    expect(backend.ok).toBe(true);
    const lead = resolveProjectLeadPersona(sub);
    expect(lead.ok).toBe(true);
    expect(resolveProjectLeadSkillsDir(sub)).toBe(join(repo, ".agents", "lead", "skills"));
  });

  test("resolveProjectLeadSkillsDir rejects symlinks escaping .agents/", () => {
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

    expect(resolveProjectLeadSkillsDir(repo)).toBeUndefined();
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

    expect(resolveProjectLeadSkillsDir(standalone, fakeHome)).toBeUndefined();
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
