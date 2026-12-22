import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  LEAD_PERSONA_TEXT,
  LEAD_SKILL_FILES,
  RELAY_AGENTS_TEXT,
} from "../src/embedded-resources.generated.ts";
import { parseSkillFrontmatterSummary } from "../src/frontmatter.ts";
import { scanRelayRoster } from "../src/roster.ts";

const packageRoot = join(import.meta.dir, "..");

function collectMarkdown(dir: string): { rel: string; content: string }[] {
  const out: { rel: string; content: string }[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectMarkdown(full));
    else if (entry.isFile() && entry.name.endsWith(".md")) {
      out.push({ rel: full.slice(packageRoot.length + 1), content: readFileSync(full, "utf8") });
    }
  }
  return out;
}

describe("packaged resources", () => {
  test("embedded resources match the resources tree on disk", () => {
    expect(RELAY_AGENTS_TEXT).toBe(readFileSync(join(packageRoot, "resources", "RELAY-AGENTS.md"), "utf8"));
    expect(LEAD_PERSONA_TEXT).toBe(
      readFileSync(join(packageRoot, "resources", "personas", "lead", "AGENTS.md"), "utf8"),
    );

    const skillsRoot = join(packageRoot, "resources", "personas", "lead", "skills");
    const diskFiles = collectMarkdown(skillsRoot).map((f) =>
      f.rel.slice("resources/personas/lead/skills/".length),
    );
    expect(Object.keys(LEAD_SKILL_FILES).sort()).toEqual(diskFiles.sort());
    for (const [rel, content] of Object.entries(LEAD_SKILL_FILES)) {
      expect(content).toBe(readFileSync(join(skillsRoot, rel), "utf8"));
    }
  });

  test("lead persona is at most 150 lines with valid frontmatter", () => {
    const lines = LEAD_PERSONA_TEXT.split("\n").length;
    expect(lines).toBeLessThanOrEqual(150);
    expect(parseSkillFrontmatterSummary(LEAD_PERSONA_TEXT)).toMatchObject({
      name: "lead",
    });
    expect(parseSkillFrontmatterSummary(LEAD_PERSONA_TEXT).description).toBeTruthy();
  });

  test("every packaged skill has valid name/description frontmatter", () => {
    const skillFiles = Object.entries(LEAD_SKILL_FILES).filter(([rel]) => rel.endsWith("/SKILL.md"));
    expect(skillFiles.map(([rel]) => rel).sort()).toEqual([
      "relay-apply/SKILL.md",
      "relay-authoring/SKILL.md",
      "relay-staffing/SKILL.md",
      "relay-tasking/SKILL.md",
    ]);
    for (const [rel, content] of skillFiles) {
      const summary = parseSkillFrontmatterSummary(content);
      expect(summary.name, rel).toBe(rel.slice(0, rel.indexOf("/")));
      expect(summary.description, rel).toBeTruthy();
    }
  });

  test("no legacy mcp__team__ references remain in resources or examples", () => {
    const files = [
      ...collectMarkdown(join(packageRoot, "resources")),
      ...collectMarkdown(join(packageRoot, "examples")),
    ];
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      expect(file.content.includes("mcp__team__"), file.rel).toBe(false);
      expect(file.content.includes(".pi-team-managed.json"), file.rel).toBe(false);
      expect(file.content.includes("TEAM-AGENTS.md"), file.rel).toBe(false);
    }
  });

  test("RELAY-AGENTS.md documents the native relay_* tools", () => {
    for (const tool of [
      "relay_list_agents",
      "relay_send_message",
      "relay_read_messages",
      "relay_read_action_log",
      "relay_launch_process",
      "relay_read_process",
      "relay_send_process_input",
      "relay_watch_process",
      "relay_manage_process",
      "--relay",
    ]) {
      expect(RELAY_AGENTS_TEXT).toContain(tool);
    }
  });

  test("starter team example scans clean with backend and frontend specialists", () => {
    const exampleRoot = join(packageRoot, "examples", "delivery-team");
    const scan = scanRelayRoster(exampleRoot);
    expect(scan.diagnostics).toEqual([]);
    expect(scan.agents.map((a) => a.slug)).toEqual(["backend", "frontend"]);

    const propose = readFileSync(join(exampleRoot, ".agents", "skills", "relay-propose", "SKILL.md"), "utf8");
    expect(parseSkillFrontmatterSummary(propose).name).toBe("relay-propose");
  });
});
