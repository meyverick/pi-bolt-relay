import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  isValidAgentSlug,
  resolveAgentResult,
  resolveProjectLeadPersona,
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
});
