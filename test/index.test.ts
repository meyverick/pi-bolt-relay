import { afterEach, describe, expect, test } from "bun:test";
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
import relayExtension from "../src/index.ts";
import { RELAY_PERSONA_ENTRY_TYPE } from "../src/index.ts";
import { resolvePackagedLeadSkillsDir } from "../src/package-root.ts";
import { cleanupTempDirs, fireHandlers, makeFakeCtx, makeFakePi, makeTempDir } from "./fakes.ts";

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
  test("--relay trusted start registers the 14 tools (9 coordination + 5 process), records the persona, and reconciles files", async () => {
    const cwd = makeTempDir();
    writeBackendPersona(cwd);
    const fake = makeFakePi({ relay: true });
    relayExtension(fake.pi);
    const { ctx } = makeFakeCtx(cwd, { trusted: true });

    await fireHandlers(fake, "session_start", { type: "session_start", reason: "startup" }, ctx);

    expect([...fake.tools.keys()].sort()).toEqual([...EXPECTED_TOOLS, ...EXPECTED_PROCESS_TOOLS].sort());
    expect(fake.appended).toEqual([{ customType: RELAY_PERSONA_ENTRY_TYPE, data: { slug: "lead" } }]);
    expect(existsSync(join(cwd, ".agents", "RELAY-AGENTS.md"))).toBe(true);
    expect(existsSync(join(cwd, ".agents", "lead", "skills", "relay-tasking", "SKILL.md"))).toBe(true);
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

  test("trusted project without .agents/lead/AGENTS.md discovers reconciled lead skills", async () => {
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
    expect(discovered).toEqual([{ skillPaths: [join(cwd, ".agents", "lead", "skills")] }]);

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

  test("trusted project with custom lead AGENTS.md and custom lead skill discovers both", async () => {
    const cwd = makeTempDir();
    const leadDir = join(cwd, ".agents", "lead");
    const customSkillDir = join(leadDir, "skills", "custom-lead-skill");
    mkdirSync(customSkillDir, { recursive: true });
    writeFileSync(
      join(leadDir, "AGENTS.md"),
      "---\nname: lead\ndescription: Custom lead.\n---\nCustom lead body.\n",
      "utf8",
    );
    writeFileSync(
      join(customSkillDir, "SKILL.md"),
      "---\nname: custom-lead-skill\ndescription: Project custom lead workflow.\n---\nBody.\n",
      "utf8",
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
    expect(discovered).toEqual([{ skillPaths: [join(cwd, ".agents", "lead", "skills")] }]);

    const listAgents = fake.tools.get("relay_list_agents");
    const result = await listAgents?.execute("t1", {} as never, undefined, undefined, ctx);
    const payload = result?.details as { agents: { slug: string; skills: { name: string }[] }[] };
    const lead = payload.agents.find((a) => a.slug === "lead");
    expect(lead?.skills.map((s) => s.name)).toContain("custom-lead-skill");
    expect(lead?.skills.map((s) => s.name)).toContain("relay-apply");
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
    expect(discovered).toEqual([{ skillPaths: [join(repo, ".agents", "lead", "skills")] }]);

    const listAgents = fake.tools.get("relay_list_agents");
    const result = await listAgents?.execute("t1", {} as never, undefined, undefined, ctx);
    const payload = result?.details as { agents: { slug: string }[] };
    expect(payload.agents.map((a) => a.slug)).toEqual(["lead", "backend"]);
  });
});
