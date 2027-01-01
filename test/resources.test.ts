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

  test("lead persona and skills carry no managed-folder rules (reserved slugs stay)", () => {
    const texts = [
      LEAD_PERSONA_TEXT,
      LEAD_SKILL_FILES["relay-apply/SKILL.md"] ?? "",
      LEAD_SKILL_FILES["relay-authoring/SKILL.md"] ?? "",
      LEAD_SKILL_FILES["relay-authoring/references/agent-blueprint.md"] ?? "",
      LEAD_SKILL_FILES["relay-staffing/SKILL.md"] ?? "",
    ];
    for (const text of texts) {
      expect(text).not.toContain(".pi-bolt-relay-managed.json");
      expect(text).not.toContain("package-managed");
      expect(text).not.toContain("Managed Folders Read-Only");
      expect(text).not.toContain("managed-folder");
    }
    // The reserved-slug rules survive: lead/main/skills cannot be spawned.
    const authoring = LEAD_SKILL_FILES["relay-authoring/SKILL.md"] ?? "";
    expect(authoring).toContain("Reserved Slugs");
    expect(authoring).toContain("`lead` (the packaged foreground coordinator persona)");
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

  test("lead skills describe the roster tools and model rules as implemented", () => {
    const authoring = LEAD_SKILL_FILES["relay-authoring/SKILL.md"] ?? "";
    const staffing = LEAD_SKILL_FILES["relay-staffing/SKILL.md"] ?? "";
    for (const text of [authoring, staffing]) {
      expect(text).not.toContain("`launch`");
      expect(text).toContain("relay_list_live_agents()");
    }
    expect(authoring).not.toContain("Bare Model Name Without Provider");
    expect(authoring).toContain("VERDICT: PASS | FAIL | INCOMPLETE");
    expect(authoring).toContain("create `verifier` despite higher overlap");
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
    expect(tasking).toContain("unread_only: true");
    expect(tasking).toContain("edit no repository files");
    expect(tasking).toContain("one that is `online`");
    expect(tasking).toContain("run the project's workspace checks yourself once before reporting completion");
    expect(tasking).toContain("`activity` with `relay_list_live_agents()`");
    expect(LEAD_PERSONA_TEXT).toContain("unread_only: true");
    expect(LEAD_PERSONA_TEXT).toContain("A verifier is available when it is online.");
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
    expect(apply).toContain("fresh subagent");
    expect(apply).toContain("no inherited conversation");
    expect(apply).toContain("no model override");
    expect(apply).toContain("told to edit nothing");
    expect(apply).toContain("Without a subagent tool (an optional plugin), perform the final audit yourself");
    expect(apply).toContain("do not audit the same diff twice");
    expect(apply).toContain("one shared 10-round counter");
    expect(apply).toContain(
      "counts every fix round raised by the verifier, by the final audit, and by the lead's own pre-commit check run",
    );
    expect(apply).toContain("audit the whole change per `openspec-verify-change`");
    expect(apply).toContain("Completeness, Correctness, and Coherence against the artifacts");
    expect(apply).toContain("VERDICT: PASS | FAIL | INCOMPLETE");
    expect(apply).toContain("NOT VERIFIED: <criterion, or none>");
    expect(apply).toContain("edit no repository files");
    expect(apply).toContain("a wave brief covers only that wave's tasks and their requirements");
    expect(apply).toContain("accept a `PASS` without re-running them");
    expect(apply).toContain("unless it implements any part of the change");
    expect(apply).toContain("unread_only: true");
    expect(apply).toContain("`git status` for partial edits");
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
    expect(phase5).toContain("give the same verification brief to a fresh subagent (not a `relay_*` worker)");
    expect(phase6).toContain("enters Phase 5 at Step 4");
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
