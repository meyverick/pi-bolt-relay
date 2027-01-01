import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { RelayController } from "../src/controller.ts";
import relayExtension from "../src/index.ts";
import { RELAY_PERSONA_ENTRY_TYPE } from "../src/index.ts";
import { resolvePackagedLeadSkillsDir } from "../src/package-root.ts";
import {
  registerRelayTools,
  type RelayLiveAgent,
  type RelayMessageDeliveredInfo,
  type RelayWorkerHost,
} from "../src/tools-relay.ts";
import {
  cleanupTempDirs,
  executeTool,
  fireHandlers,
  makeFakeCtx,
  makeFakePi,
  makeTempDir,
  payloadOf,
} from "./fakes.ts";

const EXPECTED_PROCESS_TOOLS = [
  "relay_launch_process",
  "relay_manage_process",
  "relay_read_process",
  "relay_send_process_input",
  "relay_watch_process",
];

const EXPECTED_TOOLS = [
  "relay_despawn_agent",
  "relay_get_agent_profile",
  "relay_list_agents",
  "relay_list_conversations",
  "relay_list_live_agents",
  "relay_read_action_log",
  "relay_read_messages",
  "relay_send_message",
  "relay_spawn_agent",
];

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

/** Seed old managed copies exactly as earlier versions wrote them. */
function seedOldManagedCopies(cwd: string, edited: boolean): void {
  const agentsDir = join(cwd, ".agents");
  mkdirSync(agentsDir, { recursive: true });
  const instructionsBody = "# Relay shared guidance\nPackaged body v1.\n";
  writeFileSync(
    join(agentsDir, "RELAY-AGENTS.md"),
    edited ? "EDITED INSTRUCTIONS\n" : instructionsBody,
    "utf8",
  );
  writeFileSync(
    join(agentsDir, ".RELAY-AGENTS.pi-bolt-relay-managed.json"),
    `${JSON.stringify({ schema: 1, name: "pi-bolt-relay:relay-agents", version: "0.1.0", sourceHash: hashText(instructionsBody) }, null, 2)}\n`,
    "utf8",
  );
  const skillContent = "---\nname: relay-tasking\ndescription: Task.\n---\nTasking v1.\n";
  const skillDir = join(agentsDir, "lead", "skills", "relay-tasking");
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(join(skillDir, "SKILL.md"), edited ? "EDITED SKILL\n" : skillContent, "utf8");
  writeFileSync(
    join(skillDir, ".pi-bolt-relay-managed.json"),
    `${JSON.stringify({ schema: 2, name: "relay-tasking", version: "0.1.0", sourceHash: hashTree({ "SKILL.md": skillContent }) }, null, 2)}\n`,
    "utf8",
  );
}

/** A skill entry shaped like the ones Pi passes in systemPromptOptions at before_agent_start. */
function loadedSkill(filePath: string, name: string, disableModelInvocation = false) {
  return {
    name,
    description: `${name} description.`,
    filePath,
    baseDir: join(filePath, ".."),
    sourceInfo: { path: filePath },
    disableModelInvocation,
  };
}

function writeBackendPersona(cwd: string): void {
  const dir = join(cwd, ".agents", "backend");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "AGENTS.md"),
    "---\nname: backend\ndescription: Owns backend services.\n---\nBackend body.\n",
    "utf8",
  );
}

afterEach(() => {
  cleanupTempDirs();
});

describe("extension factory dormancy", () => {
  test("registers only the --relay flag, capabilities, and listeners at factory time", () => {
    const fake = makeFakePi();
    let timerCalls = 0;
    const originalSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
      timerCalls += 1;
      return originalSetTimeout(...args);
    }) as typeof setTimeout;
    try {
      relayExtension(fake.pi);
    } finally {
      globalThis.setTimeout = originalSetTimeout;
    }

    expect(timerCalls).toBe(0);
    expect(fake.flags.get("relay")).toMatchObject({ type: "boolean", default: false });
    expect(fake.capabilities).toEqual([{ messagesReadOnly: true }]);
    expect(fake.tools.size).toBe(0);
    expect(fake.handlers.get("session_start")).toHaveLength(1);
  });

  test("solo session_start without --relay stays dormant: no tools, no writes, no entries", async () => {
    const cwd = makeTempDir();
    writeBackendPersona(cwd);
    const fake = makeFakePi();
    relayExtension(fake.pi);
    const { ctx } = makeFakeCtx(cwd);

    await fireHandlers(fake, "session_start", { type: "session_start", reason: "startup" }, ctx);

    expect(fake.tools.size).toBe(0);
    expect(fake.appended).toEqual([]);
    expect(existsSync(join(cwd, ".agents", "RELAY-AGENTS.md"))).toBe(false);
    expect(existsSync(join(cwd, ".agents", "lead"))).toBe(false);
  });

  test("no top-level value imports from @earendil-works/pi-coding-agent in src", () => {
    const srcDir = join(import.meta.dir, "..", "src");
    const files = readdirSync(srcDir).filter(
      (name) => name.endsWith(".ts") && !name.endsWith(".generated.ts"),
    );
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const content = readFileSync(join(srcDir, file), "utf8");
      const staticValueImports = content.match(
        /import\s+(?!type\b)[^;]*?from\s*"@earendil-works\/pi-coding-agent"/gs,
      );
      expect(staticValueImports, file).toBeNull();
      const dynamicImports = content.match(/import\(\s*"@earendil-works\/pi-coding-agent"\s*\)/g);
      // The lazy dynamic SDK import is sanctioned only in workers.ts
      // (first-spawn WorkerManager load); every other module stays clean.
      if (file === "workers.ts") {
        expect(dynamicImports, file).not.toBeNull();
      } else {
        expect(dynamicImports, file).toBeNull();
      }
      // The entrypoint must not statically pull the controller/UI modules:
      // dormant sessions load no relay module beyond index.js itself.
      if (file === "index.ts") {
        expect(/import\s+(?!type\b)[^;]*?from\s*"\.\/controller\.js"/s.test(content)).toBe(false);
        expect(/import\s+(?!type\b)[^;]*?from\s*"\.\/ui\.js"/s.test(content)).toBe(false);
        expect(/import\s+(?!type\b)[^;]*?from\s*"\.\/workers\.js"/s.test(content)).toBe(false);
      }
      expect(statSync(join(srcDir, file)).size, file).toBeLessThan(256 * 1024);
    }
  });
});

describe("extension activation", () => {
  test("--relay trusted start registers the 14 tools, records the persona, and writes nothing", async () => {
    const cwd = makeTempDir();
    writeBackendPersona(cwd);
    const fake = makeFakePi({ relay: true });
    relayExtension(fake.pi);
    const { ctx } = makeFakeCtx(cwd, { trusted: true });

    await fireHandlers(fake, "session_start", { type: "session_start", reason: "startup" }, ctx);

    expect([...fake.tools.keys()].sort()).toEqual([...EXPECTED_TOOLS, ...EXPECTED_PROCESS_TOOLS].sort());
    expect(fake.appended).toEqual([{ customType: RELAY_PERSONA_ENTRY_TYPE, data: { slug: "lead" } }]);
    expect(existsSync(join(cwd, ".agents", "RELAY-AGENTS.md"))).toBe(false);
    expect(existsSync(join(cwd, ".agents", "lead"))).toBe(false);
  });

  test("trusted start with no .agents/ folder creates no file or folder", async () => {
    const cwd = makeTempDir();
    const fake = makeFakePi({ relay: true });
    relayExtension(fake.pi);
    const { ctx } = makeFakeCtx(cwd, { trusted: true });
    await fireHandlers(fake, "session_start", { type: "session_start", reason: "startup" }, ctx);

    expect([...fake.tools.keys()].sort()).toContain("relay_list_agents");
    expect(existsSync(join(cwd, ".agents"))).toBe(false);
  });

  test("unchanged old managed copies are removed on trusted start; packaged resources are used", async () => {
    const cwd = makeTempDir();
    seedOldManagedCopies(cwd, false);
    const fake = makeFakePi({ relay: true });
    relayExtension(fake.pi);
    const { ctx } = makeFakeCtx(cwd, { trusted: true });
    await fireHandlers(fake, "session_start", { type: "session_start", reason: "startup" }, ctx);

    expect(existsSync(join(cwd, ".agents", "RELAY-AGENTS.md"))).toBe(false);
    expect(existsSync(join(cwd, ".agents", "lead"))).toBe(false);
    const discovered = await fireHandlers(
      fake,
      "resources_discover",
      { type: "resources_discover", cwd, reason: "startup" },
      ctx,
    );
    expect(discovered).toEqual([{ skillPaths: [resolvePackagedLeadSkillsDir()] }]);
  });

  test("edited old managed copies are kept on trusted start and do not load", async () => {
    const cwd = makeTempDir();
    seedOldManagedCopies(cwd, true);
    const fake = makeFakePi({ relay: true });
    relayExtension(fake.pi);
    const { ctx, notifications } = makeFakeCtx(cwd, { trusted: true });
    await fireHandlers(fake, "session_start", { type: "session_start", reason: "startup" }, ctx);

    // Cleanup warnings reach the UI through warn(), without a doubled prefix.
    expect(
      notifications.some((n) => n.message.includes("RELAY-AGENTS.md") && n.message.includes("edited")),
    ).toBe(true);
    expect(
      notifications.some((n) => n.message.includes("relay-tasking") && n.message.includes("edited")),
    ).toBe(true);
    expect(notifications.every((n) => !n.message.startsWith("pi-bolt-relay:"))).toBe(true);
    expect(readFileSync(join(cwd, ".agents", "RELAY-AGENTS.md"), "utf8")).toBe("EDITED INSTRUCTIONS\n");
    expect(readFileSync(join(cwd, ".agents", "lead", "skills", "relay-tasking", "SKILL.md"), "utf8")).toBe(
      "EDITED SKILL\n",
    );
    const discovered = await fireHandlers(
      fake,
      "resources_discover",
      { type: "resources_discover", cwd, reason: "startup" },
      ctx,
    );
    expect(discovered).toEqual([{ skillPaths: [resolvePackagedLeadSkillsDir()] }]);

    const listAgents = fake.tools.get("relay_list_agents");
    const result = await listAgents?.execute("t1", {} as never, undefined, undefined, ctx);
    const payload = result?.details as { agents: { slug: string; skills: { name: string }[] }[] };
    const lead = payload.agents.find((a) => a.slug === "lead");
    expect(lead?.skills.map((s) => s.name)).toEqual([
      "relay-apply",
      "relay-authoring",
      "relay-staffing",
      "relay-tasking",
    ]);
  });

  test("resume with a remembered persona restores coordination without --relay", async () => {
    const cwd = makeTempDir();
    writeBackendPersona(cwd);
    const fake = makeFakePi();
    relayExtension(fake.pi);
    const { ctx, notifications } = makeFakeCtx(cwd, {
      trusted: true,
      branch: [{ type: "custom", customType: RELAY_PERSONA_ENTRY_TYPE, data: { slug: "lead" } }],
    });

    await fireHandlers(fake, "session_start", { type: "session_start", reason: "resume" }, ctx);

    expect([...fake.tools.keys()].sort()).toEqual(EXPECTED_TOOLS);
    expect(notifications.some((n) => n.message.includes("explicit --relay"))).toBe(true);
    // Persona is already recorded; no duplicate entry is appended.
    expect(fake.appended).toEqual([]);
  });

  test("untrusted --relay start uses packaged persona in memory and writes nothing", async () => {
    const cwd = makeTempDir();
    const fake = makeFakePi({ relay: true });
    relayExtension(fake.pi);
    const { ctx } = makeFakeCtx(cwd, { trusted: false });

    await fireHandlers(fake, "session_start", { type: "session_start", reason: "startup" }, ctx);

    expect([...fake.tools.keys()].sort()).toEqual(EXPECTED_TOOLS);
    expect(existsSync(join(cwd, ".agents"))).toBe(false);
  });

  test("before_agent_start stacks relay instructions and persona exactly once", async () => {
    const cwd = makeTempDir();
    const fake = makeFakePi({ relay: true });
    relayExtension(fake.pi);
    const { ctx } = makeFakeCtx(cwd, { trusted: false });
    await fireHandlers(fake, "session_start", { type: "session_start", reason: "startup" }, ctx);

    const contextFiles = [{ path: "global/AGENTS.md", content: "GLOBAL" }];
    const event = { messageType: "user", systemPromptOptions: { contextFiles } };
    await fireHandlers(fake, "before_agent_start", event, ctx);
    await fireHandlers(fake, "before_agent_start", event, ctx);

    expect(contextFiles.map((f) => f.path)).toEqual([
      "global/AGENTS.md",
      "pi-bolt-relay:resources/RELAY-AGENTS.md",
      "pi-bolt-relay:personas/lead/AGENTS.md",
    ]);
    expect(contextFiles[1]?.content).toContain("Relay Coordination");
    expect(contextFiles[2]?.content).toContain("Team Lead");
  });

  test("dormant handlers are inert before activation", async () => {
    const cwd = makeTempDir();
    const fake = makeFakePi();
    relayExtension(fake.pi);
    const { ctx } = makeFakeCtx(cwd);

    const contextFiles = [{ path: "global/AGENTS.md", content: "GLOBAL" }];
    await fireHandlers(
      fake,
      "before_agent_start",
      { messageType: "user", systemPromptOptions: { contextFiles } },
      ctx,
    );
    const settleResults = await fireHandlers(fake, "agent_before_settle", { entries: [] }, ctx);
    await fireHandlers(fake, "agent_settled", { aborted: false }, ctx);

    expect(contextFiles).toEqual([{ path: "global/AGENTS.md", content: "GLOBAL" }]);
    expect(settleResults).toEqual([undefined]);
  });

  test("dormant session returns undefined from resources_discover", async () => {
    const cwd = makeTempDir();
    const fake = makeFakePi();
    relayExtension(fake.pi);
    const { ctx } = makeFakeCtx(cwd, { trusted: true });
    await fireHandlers(fake, "session_start", { type: "session_start", reason: "startup" }, ctx);

    const discovered = await fireHandlers(
      fake,
      "resources_discover",
      { type: "resources_discover", cwd, reason: "startup" },
      ctx,
    );
    expect(discovered).toEqual([undefined]);
  });

  test("trusted project without .agents/lead/AGENTS.md discovers packaged lead skills", async () => {
    const cwd = makeTempDir();
    const fake = makeFakePi({ relay: true });
    relayExtension(fake.pi);
    const { ctx } = makeFakeCtx(cwd, { trusted: true });
    await fireHandlers(fake, "session_start", { type: "session_start", reason: "startup" }, ctx);

    const discovered = await fireHandlers(
      fake,
      "resources_discover",
      { type: "resources_discover", cwd, reason: "startup" },
      ctx,
    );
    expect(discovered).toEqual([{ skillPaths: [resolvePackagedLeadSkillsDir()] }]);

    const listAgents = fake.tools.get("relay_list_agents");
    const result = await listAgents?.execute("t1", {} as never, undefined, undefined, ctx);
    const payload = result?.details as { agents: { slug: string; skills: { name: string }[] }[] };
    const lead = payload.agents.find((a) => a.slug === "lead");
    expect(lead?.skills.map((s) => s.name)).toEqual([
      "relay-apply",
      "relay-authoring",
      "relay-staffing",
      "relay-tasking",
    ]);
  });

  test("project lead persona is ignored with a warning; custom folder and flat skills load beside packaged ones", async () => {
    const cwd = makeTempDir();
    const leadDir = join(cwd, ".agents", "lead");
    const customSkillDir = join(leadDir, "skills", "custom-lead-skill");
    mkdirSync(customSkillDir, { recursive: true });
    const personaPath = join(leadDir, "AGENTS.md");
    const personaText = "---\nname: lead\ndescription: Custom lead.\n---\nCustom lead body.\n";
    writeFileSync(personaPath, personaText, "utf8");
    writeFileSync(
      join(customSkillDir, "SKILL.md"),
      "---\nname: custom-lead-skill\ndescription: Project custom lead workflow.\n---\nBody.\n",
      "utf8",
    );
    const flatSkillPath = join(leadDir, "skills", "flat-lead-skill.md");
    writeFileSync(
      flatSkillPath,
      "---\nname: flat-lead-skill\ndescription: Project flat lead workflow.\n---\nBody.\n",
      "utf8",
    );
    const fake = makeFakePi({ relay: true });
    relayExtension(fake.pi);
    const { ctx, notifications } = makeFakeCtx(cwd, { trusted: true });
    await fireHandlers(fake, "session_start", { type: "session_start", reason: "startup" }, ctx);

    // The project persona is ignored with a warning and left unchanged.
    expect(notifications.some((n) => n.message.includes(personaPath) && n.message.includes("ignored"))).toBe(
      true,
    );
    expect(readFileSync(personaPath, "utf8")).toBe(personaText);

    // The packaged persona is the one stacked for the coordinator.
    const contextFiles = [{ path: "global/AGENTS.md", content: "GLOBAL" }];
    const packagedDir = resolvePackagedLeadSkillsDir() as string;
    await fireHandlers(
      fake,
      "before_agent_start",
      {
        messageType: "user",
        systemPromptOptions: {
          contextFiles,
          skills: [
            ...["relay-apply", "relay-authoring", "relay-staffing", "relay-tasking"].map((name) =>
              loadedSkill(join(packagedDir, name, "SKILL.md"), name),
            ),
            loadedSkill(join(customSkillDir, "SKILL.md"), "custom-lead-skill"),
            loadedSkill(flatSkillPath, "flat-lead-skill"),
          ],
        },
      },
      ctx,
    );
    const personaFile = contextFiles.find((f) => f.path === "pi-bolt-relay:personas/lead/AGENTS.md");
    expect(personaFile?.content).toContain("Team Lead");
    expect(personaFile?.content).not.toContain("Custom lead body.");

    const discovered = await fireHandlers(
      fake,
      "resources_discover",
      { type: "resources_discover", cwd, reason: "startup" },
      ctx,
    );
    expect(discovered).toEqual([
      // Clean folder (no marked/escaping entries): handed to Pi whole.
      { skillPaths: [resolvePackagedLeadSkillsDir(), join(leadDir, "skills")] },
    ]);

    const listAgents = fake.tools.get("relay_list_agents");
    const result = await listAgents?.execute("t1", {} as never, undefined, undefined, ctx);
    const payload = result?.details as {
      agents: { slug: string; role: string; skills: { name: string }[] }[];
    };
    const lead = payload.agents.find((a) => a.slug === "lead");
    expect(lead?.role).not.toBe("Custom lead.");
    expect(lead?.skills.map((s) => s.name)).toEqual([
      "custom-lead-skill",
      "flat-lead-skill",
      "relay-apply",
      "relay-authoring",
      "relay-staffing",
      "relay-tasking",
    ]);
  });

  test("invalid project lead persona is also ignored (startup does not fail)", async () => {
    const cwd = makeTempDir();
    const leadDir = join(cwd, ".agents", "lead");
    mkdirSync(leadDir, { recursive: true });
    writeFileSync(join(leadDir, "AGENTS.md"), "---\nname: lead\n---\nNo description.\n", "utf8");
    const fake = makeFakePi({ relay: true });
    relayExtension(fake.pi);
    const { ctx, notifications } = makeFakeCtx(cwd, { trusted: true });
    await fireHandlers(fake, "session_start", { type: "session_start", reason: "startup" }, ctx);

    expect([...fake.tools.keys()].sort()).toContain("relay_list_agents");
    expect(notifications.some((n) => n.message.includes("is ignored"))).toBe(true);
  });

  test("user lead skills named like packaged skills are handed to Pi; packaged wins the loaded roster", async () => {
    const cwd = makeTempDir();
    const skillsRoot = join(cwd, ".agents", "lead", "skills");
    mkdirSync(join(skillsRoot, "relay-apply"), { recursive: true });
    writeFileSync(
      join(skillsRoot, "relay-apply", "SKILL.md"),
      "---\nname: relay-apply\ndescription: User copy.\n---\nBody.\n",
      "utf8",
    );
    writeFileSync(
      join(skillsRoot, "relay-tasking.md"),
      "---\nname: relay-tasking\ndescription: User flat copy.\n---\nBody.\n",
      "utf8",
    );
    const fake = makeFakePi({ relay: true });
    relayExtension(fake.pi);
    const { ctx } = makeFakeCtx(cwd, { trusted: true });
    await fireHandlers(fake, "session_start", { type: "session_start", reason: "startup" }, ctx);

    // Packaged first: Pi's loader keeps the packaged copy on a name clash
    // (its collision diagnostic is the user's warning).
    const packagedDir = resolvePackagedLeadSkillsDir() as string;
    const discovered = await fireHandlers(
      fake,
      "resources_discover",
      { type: "resources_discover", cwd, reason: "startup" },
      ctx,
    );
    expect(discovered).toEqual([
      {
        skillPaths: [packagedDir, skillsRoot],
      },
    ]);
    // The user's files are kept on disk.
    expect(existsSync(join(skillsRoot, "relay-apply", "SKILL.md"))).toBe(true);
    expect(existsSync(join(skillsRoot, "relay-tasking.md"))).toBe(true);

    // Pi loaded only the packaged winners; the roster reflects that set.
    await fireHandlers(
      fake,
      "before_agent_start",
      {
        messageType: "user",
        systemPromptOptions: {
          contextFiles: [],
          skills: ["relay-apply", "relay-authoring", "relay-staffing", "relay-tasking"].map((name) =>
            loadedSkill(join(packagedDir, name, "SKILL.md"), name),
          ),
        },
      },
      ctx,
    );

    const listAgents = fake.tools.get("relay_list_agents");
    const result = await listAgents?.execute("t1", {} as never, undefined, undefined, ctx);
    const payload = result?.details as { agents: { slug: string; skills: { name: string }[] }[] };
    const lead = payload.agents.find((a) => a.slug === "lead");
    expect(lead?.skills.map((s) => s.name)).toEqual([
      "relay-apply",
      "relay-authoring",
      "relay-staffing",
      "relay-tasking",
    ]);
  });

  test("lead roster skills come from Pi's actually-loaded set, filtered to lead folders", async () => {
    const cwd = makeTempDir();
    const skillsRoot = join(cwd, ".agents", "lead", "skills");
    const customDir = join(skillsRoot, "custom-lead-skill");
    mkdirSync(customDir, { recursive: true });
    writeFileSync(
      join(customDir, "SKILL.md"),
      "---\nname: custom-lead-skill\ndescription: Custom lead workflow.\n---\nBody.\n",
      "utf8",
    );
    const fake = makeFakePi({ relay: true });
    relayExtension(fake.pi);
    const { ctx } = makeFakeCtx(cwd, { trusted: true });
    await fireHandlers(fake, "session_start", { type: "session_start", reason: "startup" }, ctx);

    const packagedDir = resolvePackagedLeadSkillsDir() as string;
    const elsewhere = makeTempDir("pi-bolt-relay-elsewhere-");
    await fireHandlers(
      fake,
      "before_agent_start",
      {
        messageType: "user",
        systemPromptOptions: {
          contextFiles: [],
          skills: [
            loadedSkill(join(packagedDir, "relay-apply", "SKILL.md"), "relay-apply"),
            // disable-model-invocation skills are still in Pi's loaded set.
            loadedSkill(join(customDir, "SKILL.md"), "custom-lead-skill", true),
            // Outside the lead folders: never listed under @lead.
            loadedSkill(join(cwd, ".agents", "skills", "shared-skill", "SKILL.md"), "shared-skill"),
            loadedSkill(join(elsewhere, "global-skill", "SKILL.md"), "global-skill"),
          ],
        },
      },
      ctx,
    );

    const listAgents = fake.tools.get("relay_list_agents");
    const result = await listAgents?.execute("t1", {} as never, undefined, undefined, ctx);
    const payload = result?.details as { agents: { slug: string; skills: { name: string }[] }[] };
    const lead = payload.agents.find((a) => a.slug === "lead");
    expect(lead?.skills.map((s) => s.name)).toEqual(["custom-lead-skill", "relay-apply"]);
  });

  test("skill linked into .agents/lead/skills/ from elsewhere in .agents/ is contributed and rostered", async () => {
    const cwd = makeTempDir();
    const skillsRoot = join(cwd, ".agents", "lead", "skills");
    const targetDir = join(cwd, ".agents", "shared", "linked-target");
    mkdirSync(targetDir, { recursive: true });
    writeFileSync(
      join(targetDir, "SKILL.md"),
      "---\nname: linked-skill\ndescription: Linked in skill.\n---\nBody.\n",
      "utf8",
    );
    mkdirSync(skillsRoot, { recursive: true });
    symlinkSync(
      targetDir,
      join(skillsRoot, "linked-skill"),
      process.platform === "win32" ? "junction" : "dir",
    );
    const fake = makeFakePi({ relay: true });
    relayExtension(fake.pi);
    const { ctx } = makeFakeCtx(cwd, { trusted: true });
    await fireHandlers(fake, "session_start", { type: "session_start", reason: "startup" }, ctx);

    const discovered = await fireHandlers(
      fake,
      "resources_discover",
      { type: "resources_discover", cwd, reason: "startup" },
      ctx,
    );
    expect(discovered).toEqual([
      // The linked-in skill is inside .agents/, so the folder is clean
      // and handed over whole (Pi follows the internal link).
      { skillPaths: [resolvePackagedLeadSkillsDir(), skillsRoot] },
    ]);

    // Pi reports the loaded file under its contributed lexical path.
    await fireHandlers(
      fake,
      "before_agent_start",
      {
        messageType: "user",
        systemPromptOptions: {
          contextFiles: [],
          skills: [loadedSkill(join(skillsRoot, "linked-skill", "SKILL.md"), "linked-skill")],
        },
      },
      ctx,
    );
    const listAgents = fake.tools.get("relay_list_agents");
    const result = await listAgents?.execute("t1", {} as never, undefined, undefined, ctx);
    const payload = result?.details as { agents: { slug: string; skills: { name: string }[] }[] };
    const lead = payload.agents.find((a) => a.slug === "lead");
    expect(lead?.skills.map((s) => s.name)).toEqual(["linked-skill"]);
  });

  test("renamed marked lead skill copy warns through the UI warning path naming the folder", async () => {
    const cwd = makeTempDir();
    const renamedDir = join(cwd, ".agents", "lead", "skills", "my-apply");
    mkdirSync(renamedDir, { recursive: true });
    writeFileSync(
      join(renamedDir, "SKILL.md"),
      "---\nname: my-apply\ndescription: Renamed copy.\n---\nBody.\n",
      "utf8",
    );
    writeFileSync(join(renamedDir, ".pi-bolt-relay-managed.json"), "{}\n", "utf8");
    const fake = makeFakePi({ relay: true });
    relayExtension(fake.pi);
    const { ctx, notifications } = makeFakeCtx(cwd, { trusted: true });
    await fireHandlers(fake, "session_start", { type: "session_start", reason: "startup" }, ctx);

    expect(
      notifications.some((n) => n.message.includes(renamedDir) && n.message.includes("not loaded")),
    ).toBe(true);
    expect(notifications.filter((n) => n.message.includes(renamedDir))).toHaveLength(1);
  });

  test("escaping symlink at .agents/lead/skills falls back to packaged lead skills", async () => {
    const cwd = makeTempDir();
    const outside = makeTempDir();
    mkdirSync(join(cwd, ".agents", "lead"), { recursive: true });
    symlinkSync(
      outside,
      join(cwd, ".agents", "lead", "skills"),
      process.platform === "win32" ? "junction" : "dir",
    );
    const fake = makeFakePi({ relay: true });
    relayExtension(fake.pi);
    const { ctx } = makeFakeCtx(cwd, { trusted: true });
    await fireHandlers(fake, "session_start", { type: "session_start", reason: "startup" }, ctx);

    const discovered = await fireHandlers(
      fake,
      "resources_discover",
      { type: "resources_discover", cwd, reason: "startup" },
      ctx,
    );
    expect(discovered).toEqual([{ skillPaths: [resolvePackagedLeadSkillsDir()] }]);
  });

  test("untrusted project writes nothing and exposes only packaged lead skills", async () => {
    const cwd = makeTempDir();
    const localSkillDir = join(cwd, ".agents", "lead", "skills", "repo-skill");
    mkdirSync(localSkillDir, { recursive: true });
    writeFileSync(
      join(localSkillDir, "SKILL.md"),
      "---\nname: repo-skill\ndescription: Untrusted repo skill.\n---\nBody.\n",
      "utf8",
    );
    const fake = makeFakePi({ relay: true });
    relayExtension(fake.pi);
    const { ctx } = makeFakeCtx(cwd, { trusted: false });
    await fireHandlers(fake, "session_start", { type: "session_start", reason: "startup" }, ctx);

    const discovered = await fireHandlers(
      fake,
      "resources_discover",
      { type: "resources_discover", cwd, reason: "startup" },
      ctx,
    );
    expect(discovered).toEqual([{ skillPaths: [resolvePackagedLeadSkillsDir()] }]);
    expect(existsSync(join(cwd, ".agents", "RELAY-AGENTS.md"))).toBe(false);
    expect(existsSync(join(cwd, ".agents", "lead", "skills", "relay-apply"))).toBe(false);
  });

  test("subdirectory launch discovers repo-root lead skills and specialist roster", async () => {
    const repo = makeTempDir();
    mkdirSync(join(repo, ".git"), { recursive: true });
    writeBackendPersona(repo);
    const repoSkillDir = join(repo, ".agents", "lead", "skills", "repo-skill");
    mkdirSync(repoSkillDir, { recursive: true });
    writeFileSync(
      join(repoSkillDir, "SKILL.md"),
      "---\nname: repo-skill\ndescription: Repo custom lead skill.\n---\nBody.\n",
      "utf8",
    );
    const sub = join(repo, "packages", "app");
    mkdirSync(sub, { recursive: true });
    const fake = makeFakePi({ relay: true });
    relayExtension(fake.pi);
    const { ctx } = makeFakeCtx(sub, { trusted: true });
    await fireHandlers(fake, "session_start", { type: "session_start", reason: "startup" }, ctx);

    const discovered = await fireHandlers(
      fake,
      "resources_discover",
      { type: "resources_discover", cwd: sub, reason: "startup" },
      ctx,
    );
    expect(discovered).toEqual([
      { skillPaths: [resolvePackagedLeadSkillsDir(), join(repo, ".agents", "lead", "skills")] },
    ]);

    const listAgents = fake.tools.get("relay_list_agents");
    const result = await listAgents?.execute("t1", {} as never, undefined, undefined, ctx);
    const payload = result?.details as { agents: { slug: string }[] };
    expect(payload.agents.map((a) => a.slug)).toEqual(["lead", "backend"]);
  });

  test("without .agents/lead/ the lead is listed, readable as lead/main, and receives a worker message", async () => {
    const cwd = makeTempDir();
    writeBackendPersona(cwd);
    expect(existsSync(join(cwd, ".agents", "lead"))).toBe(false);

    const live = new Map<string, RelayLiveAgent>();
    const host: RelayWorkerHost = {
      async spawnAgent(slug: string) {
        live.set(slug, { handle: slug, role: "worker", activity: "idle" });
        return { handle: slug, sessionFile: `/tmp/${slug}.jsonl` };
      },
      async despawnAgent(handle: string) {
        live.delete(handle);
        return { handle, stopped_agent_jobs: [], transferred_session_jobs: [] };
      },
      listLiveAgents() {
        return [...live.values()];
      },
    };

    const fake = makeFakePi({ relay: true });
    const { ctx } = makeFakeCtx(cwd, { trusted: true });
    const controller = new RelayController(fake.pi, {
      workerHost: host,
      writeStderr: () => undefined,
    });
    try {
      expect(await controller.activate(ctx, "startup")).toBe(true);

      const listPayload = payloadOf(await executeTool(fake, "relay_list_agents", {}, ctx));
      const agents = listPayload.agents as {
        slug: string;
        role: string;
        foreground?: boolean;
        skills: { name: string; description: string }[];
      }[];
      const lead = agents.find((a) => a.slug === "lead");
      expect(lead?.foreground).toBe(true);
      expect(lead?.role).toContain("coordinator");
      expect(lead?.skills.map((s) => s.name)).toEqual([
        "relay-apply",
        "relay-authoring",
        "relay-staffing",
        "relay-tasking",
      ]);

      for (const slug of ["lead", "main", "@lead"]) {
        const profile = payloadOf(await executeTool(fake, "relay_get_agent_profile", { slug }, ctx));
        expect(profile.slug).toBe("lead");
        expect(profile.role).toBe(lead?.role);
        expect((profile.skills as { name: string }[]).map((s) => s.name)).toEqual([
          "relay-apply",
          "relay-authoring",
          "relay-staffing",
          "relay-tasking",
        ]);
      }

      const spawned = payloadOf(await executeTool(fake, "relay_spawn_agent", { slug: "backend" }, ctx));
      expect(spawned.handle).toBe("backend");

      const store = controller.conversationStore;
      const actionLog = controller.actionLogStore;
      if (!store || !actionLog) throw new Error("controller stores must exist after activation");
      const delivered: RelayMessageDeliveredInfo[] = [];
      const workerFake = makeFakePi();
      registerRelayTools(workerFake.pi, {
        caller: { handle: "backend", role: "worker" },
        foreground: {
          handle: "lead",
          name: "lead",
          role: lead?.role ?? "coordinator",
          skills: lead?.skills ?? [],
        },
        conversations: store,
        actionLog,
        workerHost: host,
        onMessageDelivered: (info) => delivered.push(info),
      });

      const sent = payloadOf(
        await executeTool(
          workerFake,
          "relay_send_message",
          { conversation: "task-two-one", to: ["@lead"], body: "Worker report body." },
          ctx,
        ),
      );
      expect(sent.delivered_to).toEqual(["lead"]);
      expect(delivered).toEqual([
        expect.objectContaining({ sender: "backend", recipients: ["lead"], conversation: "task-two-one" }),
      ]);

      const read = payloadOf(
        await executeTool(
          fake,
          "relay_read_messages",
          { conversation: "task-two-one", unread_only: true },
          ctx,
        ),
      );
      expect(JSON.stringify(read)).toContain("Worker report body.");
      expect(JSON.stringify(read)).toContain("backend");
    } finally {
      await controller.dispose();
    }
  });
});
