import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  LEAD_PERSONA_TEXT,
  LEAD_SKILL_FILES,
  RELAY_AGENTS_TEXT,
} from "../src/embedded-resources.generated.ts";
import { parseAndValidateAgentFrontmatter, parseSkillFrontmatterSummary } from "../src/frontmatter.ts";
import { scanRelayRoster } from "../src/roster.ts";

const packageRoot = join(import.meta.dir, "..");

function collectMarkdown(dir: string): { rel: string; content: string }[] {
  const out: { rel: string; content: string }[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectMarkdown(full));
    else if (entry.isFile() && entry.name.endsWith(".md")) {
      out.push({
        rel: full
          .slice(packageRoot.length + 1)
          .split("\\")
          .join("/"),
        content: readFileSync(full, "utf8"),
      });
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

  test("relay-staffing treats independent verification as a needed capability", () => {
    const staffing = LEAD_SKILL_FILES["relay-staffing/SKILL.md"] ?? "";
    expect(staffing).toContain("independent verification as a needed capability");
    expect(staffing).toContain("already covers independent verification");
    expect(staffing).toContain("create no additional verifier");
    expect(staffing).toContain("list the durable role `verifier`");
    expect(staffing).toContain("Missing Role");
    expect(staffing).toContain("does not cover independent verification for that change");
    expect(staffing).toContain("hand off to `relay-authoring` without pausing");
    expect(staffing).not.toContain("create it without pausing");
  });

  test("relay-authoring verifier sample frontmatter passes the validator", () => {
    const authoring = LEAD_SKILL_FILES["relay-authoring/SKILL.md"] ?? "";
    expect(authoring).toContain("forbid editing repository files and task lists");
    expect(authoring).toContain("committing, pushing, archiving, and spawning agents");
    expect(authoring).toContain("running checks and the built program");
    expect(authoring).toContain("temporary locations");
    expect(authoring).toContain("no pinned model");
    const match = authoring.match(/```yaml\n([\s\S]*?)\n\s*```/);
    expect(match).not.toBeNull();
    const sample = (match?.[1] ?? "").replace(/^ {1,6}/gm, "");
    const result = parseAndValidateAgentFrontmatter(sample);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.frontmatter.name).toBe("verifier");
      expect(result.frontmatter.metadata.model).toBeUndefined();
      expect(result.frontmatter.metadata.tools).toEqual(["-edit", "-write"]);
    }
  });

  test("lead persona and relay-tasking delegate verification to a verifier", () => {
    expect(LEAD_PERSONA_TEXT).toContain("A question that starts no delivery is answered directly.");
    expect(LEAD_PERSONA_TEXT).toContain(
      "An implementer's report is never proof; a passing verifier report is.",
    );
    expect(LEAD_PERSONA_TEXT).toContain("exactly one verification brief per wave");
    expect(LEAD_PERSONA_TEXT).toContain("must not verify work it implemented");
    expect(LEAD_PERSONA_TEXT).toContain("inspect only what the report cites");
    expect(LEAD_PERSONA_TEXT).toContain("If no verifier is available, verify the work yourself as before");
    expect(LEAD_PERSONA_TEXT).toContain("do not write or run your own probe scripts");
    expect(LEAD_PERSONA_TEXT).not.toContain(
      "re-run workspace checks yourself, and inspect the diff before reporting",
    );
    expect(LEAD_PERSONA_TEXT).not.toContain(
      "Never mark work complete without workspace checks passing and diff review",
    );

    const tasking = LEAD_SKILL_FILES["relay-tasking/SKILL.md"] ?? "";
    expect(tasking).not.toContain("OpenSpec");
    expect(tasking).toContain("never proof; a passing verifier report is");
    expect(tasking).toContain("without pasted diffs or logs");
    expect(tasking).toContain("file:line");
    expect(tasking).toContain("must not verify work it implemented");
    expect(tasking).toContain("If no verifier is available, the lead verifies the work itself as before");
    expect(tasking).toContain("The verifier gets its own conversation");
    expect(tasking).not.toContain("The specialist's report alone is not proof");
    expect(tasking).not.toContain("Once the specialist reports completion, re-run");
  });

  test("relay-apply routes verification through the lead with a fresh final audit", () => {
    const apply = LEAD_SKILL_FILES["relay-apply/SKILL.md"] ?? "";
    expect(apply).not.toContain("PI_RELAY_MAX_AUTO_TURNS");
    expect(apply).toContain("default 150");
    expect(apply).toContain("the user's prompt resumed the delivery");
    expect(apply).toContain("run `/compact`");
    expect(apply).toContain("without waiting for an answer");
    expect(apply).toContain("list the durable `verifier` as a `Missing Role`");
    expect(apply).toContain("exactly one verification brief per wave");
    expect(apply).toContain(
      "only partly reported, end your turn without dispatching the verifier or inspecting",
    );
    expect(apply).toContain("without re-running checks, re-reading the diff, or reading the action log");
    expect(apply).toContain("an incomplete verdict names the criterion that could not be checked");
    expect(apply).toContain("an incomplete reply names the unchecked criterion");
    expect(apply).toContain("fresh subagent");
    expect(apply).toContain("no inherited conversation");
    expect(apply).toContain("no model override");
    expect(apply).toContain("told to edit nothing");
    expect(apply).toContain("without one, perform the final audit yourself");
    expect(apply).toContain("one shared 10-round counter");
    expect(apply).toContain(
      "counts every fix round raised by the verifier, by the final audit, and by the lead's own pre-commit check run",
    );
    expect(apply).toContain("audit per `openspec-verify-change`");
    expect(apply).toContain("Completeness, Correctness, and Coherence against the artifacts");
    expect(apply).toContain("`CRITICAL` / `WARNING` / `SUGGESTION` plus anything `Not verified`");
    expect(apply).toContain("Spawn the verifier if it is not online");
    expect(apply).toContain(
      "Workspace checks pass cleanly with no out-of-scope edits (as reported by the verifier, or by your own run in the fallback)",
    );
    const phase6 = apply.slice(apply.indexOf("## Phase 6"), apply.indexOf("## Gotchas"));
    expect(phase6.indexOf("pre-commit check run (first)")).toBeGreaterThanOrEqual(0);
    expect(phase6.indexOf("pre-commit check run (first)")).toBeLessThan(
      phase6.indexOf("If `lifecycle.completed` was present"),
    );
    expect(apply).toContain("run the project's workspace checks yourself once");
    expect(apply).toContain("including the verifier");
    const phase5 = apply.slice(apply.indexOf("## Phase 5"), apply.indexOf("## Phase 6"));
    expect(phase5).toContain("The brief requires the same short report as the verifier's");
    expect(phase5).toContain("anything `Not verified`, and no pasted diffs or logs");
    expect(phase5).toContain("Once the implementers report, loop back to Step 1, which briefs the verifier");
    expect(apply).not.toContain("The verifier re-verifies the updated work");
    const wiki = readFileSync(join(packageRoot, "wiki", "agents-and-skills.md"), "utf8");
    expect(wiki).toContain("## Delivery verification flow");
    expect(wiki).toContain("fresh subagent");
    expect(apply).not.toContain("Verify as `@lead`");
    expect(apply).not.toContain("Independently re-run workspace checks and inspect the diff");
    expect(apply).not.toContain("Only after independent checks and diff review pass");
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
