import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ActionLogStore } from "../src/action-log.ts";
import { ConversationStore } from "../src/conversations.ts";
import {
  registerRelayTools,
  type RelayCaller,
  type RelayLiveAgent,
  type RelayWorkerHost,
} from "../src/tools-relay.ts";
import { cleanupTempDirs, executeTool, makeFakeCtx, makeFakePi, makeTempDir, payloadOf } from "./fakes.ts";

const PRIVATE_BODY = "PRIVATE_PERSONA_BODY_SENTINEL";

function makeFakeHost(): RelayWorkerHost & { live: Map<string, RelayLiveAgent> } {
  const live = new Map<string, RelayLiveAgent>();
  return {
    live,
    async spawnAgent(slug: string) {
      live.set(slug, { handle: slug, role: "worker", activity: "idle", sessionFile: `/tmp/${slug}.jsonl` });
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
}

function setup(caller: RelayCaller, host: RelayWorkerHost = makeFakeHost()) {
  const cwd = makeTempDir();
  for (const slug of ["backend", "frontend"]) {
    const dir = join(cwd, ".agents", slug);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "AGENTS.md"),
      `---\nname: ${slug}\ndescription: Owns ${slug} work.\n---\n${PRIVATE_BODY}\n`,
      "utf8",
    );
  }
  const conversations = new ConversationStore();
  const actionLog = new ActionLogStore();
  const fake = makeFakePi({ relay: true });
  registerRelayTools(fake.pi, {
    caller,
    foreground: {
      handle: "lead",
      name: "lead",
      role: "Project relay coordinator.",
      skills: [],
    },
    conversations,
    actionLog,
    workerHost: host,
  });
  const { ctx } = makeFakeCtx(cwd);
  return { cwd, conversations, actionLog, fake, ctx, host };
}

const leadCaller: RelayCaller = { handle: "lead", role: "coordinator" };
const backendCaller: RelayCaller = { handle: "backend", role: "worker" };

afterEach(() => {
  cleanupTempDirs();
});

describe("relay tool registration", () => {
  test("registers exactly the nine coordination tools", () => {
    const { fake } = setup(leadCaller);
    expect([...fake.tools.keys()].sort()).toEqual([
      "relay_despawn_agent",
      "relay_get_agent_profile",
      "relay_list_agents",
      "relay_list_conversations",
      "relay_list_live_agents",
      "relay_read_action_log",
      "relay_read_messages",
      "relay_send_message",
      "relay_spawn_agent",
    ]);
  });

  test("schemas expose only the designed parameters (no identity fields)", () => {
    const { fake } = setup(leadCaller);
    const send = fake.tools.get("relay_send_message");
    if (!send) throw new Error("relay_send_message missing");
    const sendProps = (send.parameters as { properties: Record<string, unknown> }).properties;
    expect(Object.keys(sendProps).sort()).toEqual(["body", "conversation", "to"]);

    const readLog = fake.tools.get("relay_read_action_log");
    if (!readLog) throw new Error("relay_read_action_log missing");
    const logProps = (readLog.parameters as { properties: Record<string, unknown> }).properties;
    expect(Object.keys(logProps).sort()).toEqual(["after_seq", "category", "handle", "limit"]);
  });
});

describe("roster tools", () => {
  test("relay_list_agents includes foreground and specialists without private bodies", async () => {
    const { fake, ctx } = setup(leadCaller);
    const result = await executeTool(fake, "relay_list_agents", {}, ctx);
    const payload = payloadOf(result);
    expect(JSON.stringify(payload)).not.toContain(PRIVATE_BODY);
    const agents = payload.agents as { slug: string; foreground?: boolean; status: string }[];
    expect(agents[0]?.slug).toBe("lead");
    expect(agents[0]?.foreground).toBe(true);
    expect(agents.map((a) => a.slug)).toContain("backend");
    expect(agents.find((a) => a.slug === "backend")?.status).toBe("not_spawned");
  });

  test("relay_get_agent_profile resolves main/lead aliases to the foreground", async () => {
    const { fake, ctx } = setup(backendCaller);
    for (const slug of ["main", "@lead", "lead"]) {
      const result = await executeTool(fake, "relay_get_agent_profile", { slug }, ctx);
      const payload = payloadOf(result);
      expect(payload.slug).toBe("lead");
      expect(result.isError).toBeUndefined();
    }
    const backend = payloadOf(await executeTool(fake, "relay_get_agent_profile", { slug: "backend" }, ctx));
    expect(backend.is_self).toBe(true);
    expect(JSON.stringify(backend)).not.toContain(PRIVATE_BODY);
  });

  test("relay_list_live_agents includes the coordinator and spawned workers", async () => {
    const host = makeFakeHost();
    const { fake, ctx } = setup(leadCaller, host);
    await executeTool(fake, "relay_spawn_agent", { slug: "backend" }, ctx);
    const payload = payloadOf(await executeTool(fake, "relay_list_live_agents", {}, ctx));
    const agents = payload.agents as { handle: string; role: string; sessionFile?: string }[];
    expect(agents.map((a) => a.handle)).toEqual(["lead", "backend"]);
    expect(agents[0]?.role).toBe("coordinator");
    expect(agents[1]?.sessionFile).toBe("/tmp/backend.jsonl");
  });
});

describe("worker lifecycle tools", () => {
  test("workers cannot spawn or despawn specialists", async () => {
    const host = makeFakeHost();
    host.live.set("backend", { handle: "backend", role: "worker", activity: "idle" });
    const { fake, ctx } = setup(backendCaller, host);

    const spawn = await executeTool(fake, "relay_spawn_agent", { slug: "frontend" }, ctx);
    expect(spawn.isError).toBe(true);
    expect(payloadOf(spawn).error).toContain("Only the coordinator");

    const despawn = await executeTool(fake, "relay_despawn_agent", { handle: "backend" }, ctx);
    expect(despawn.isError).toBe(true);
    expect(payloadOf(despawn).error).toContain("Only the coordinator");
  });

  test("coordinator spawns once, rejects duplicates, reserved slugs, and unknowns", async () => {
    const { fake, ctx } = setup(leadCaller);

    const spawned = await executeTool(fake, "relay_spawn_agent", { slug: "backend" }, ctx);
    expect(spawned.isError).toBeUndefined();
    expect(payloadOf(spawned)).toMatchObject({ handle: "backend", status: "online" });

    const duplicate = await executeTool(fake, "relay_spawn_agent", { slug: "backend" }, ctx);
    expect(duplicate.isError).toBe(true);
    expect(payloadOf(duplicate).error).toContain("already online");

    for (const slug of ["lead", "main", "skills"]) {
      const reserved = await executeTool(fake, "relay_spawn_agent", { slug }, ctx);
      expect(reserved.isError).toBe(true);
      expect(payloadOf(reserved).error).toContain("reserved");
    }

    const unknown = await executeTool(fake, "relay_spawn_agent", { slug: "qa" }, ctx);
    expect(unknown.isError).toBe(true);
    expect(payloadOf(unknown).error).toContain("Unknown project agent 'qa'");
  });

  test("despawn removes workers and refuses the coordinator or offline handles", async () => {
    const { fake, ctx } = setup(leadCaller);
    await executeTool(fake, "relay_spawn_agent", { slug: "backend" }, ctx);

    const coordinator = await executeTool(fake, "relay_despawn_agent", { handle: "@main" }, ctx);
    expect(coordinator.isError).toBe(true);

    const despawned = await executeTool(fake, "relay_despawn_agent", { handle: "backend" }, ctx);
    expect(despawned.isError).toBeUndefined();
    expect(payloadOf(despawned)).toMatchObject({
      handle: "backend",
      status: "despawned",
      stopped_agent_jobs: [],
      transferred_session_jobs: [],
    });

    const again = await executeTool(fake, "relay_despawn_agent", { handle: "backend" }, ctx);
    expect(again.isError).toBe(true);
    expect(payloadOf(again).error).toContain("not online");
  });
});

describe("messenger tools", () => {
  test("caller identity comes from the closure, never from arguments", async () => {
    const host = makeFakeHost();
    host.live.set("backend", { handle: "backend", role: "worker", activity: "idle" });
    const { fake, ctx, conversations } = setup(backendCaller, host);

    const result = await executeTool(
      fake,
      "relay_send_message",
      { conversation: "work", to: ["lead"], body: "done", from: "lead", sender: "qa" },
      ctx,
    );
    expect(result.isError).toBeUndefined();
    expect(payloadOf(result)).toMatchObject({ conversation: "work", message_id: 1, delivered_to: ["lead"] });

    const stored = conversations.readConversation("lead", "work");
    expect(stored.messages[0]?.sender).toBe("backend");
  });

  test("sending to an offline specialist fails with a spawn-first error", async () => {
    const { fake, ctx } = setup(leadCaller);
    const result = await executeTool(
      fake,
      "relay_send_message",
      { conversation: "work", to: ["backend"], body: "hello" },
      ctx,
    );
    expect(result.isError).toBe(true);
    expect(payloadOf(result).error).toContain("spawn it first");
  });

  test("aliases address the foreground coordinator", async () => {
    const host = makeFakeHost();
    host.live.set("backend", { handle: "backend", role: "worker", activity: "idle" });
    const { fake, ctx } = setup(backendCaller, host);
    const result = await executeTool(
      fake,
      "relay_send_message",
      { conversation: "work", to: ["@main"], body: "question" },
      ctx,
    );
    expect(payloadOf(result).delivered_to).toEqual(["lead"]);
  });

  test("reads are participant-isolated and list_conversations is caller-filtered", async () => {
    const host = makeFakeHost();
    host.live.set("backend", { handle: "backend", role: "worker", activity: "idle" });
    host.live.set("frontend", { handle: "frontend", role: "worker", activity: "idle" });
    const leadSetup = setup(leadCaller, host);
    await executeTool(
      leadSetup.fake,
      "relay_send_message",
      { conversation: "api-fix", to: ["backend"], body: "plan" },
      leadSetup.ctx,
    );

    // A frontend caller bound to the very same store still cannot see it.
    const sharedFake = makeFakePi({ relay: true });
    registerRelayTools(sharedFake.pi, {
      caller: { handle: "frontend", role: "worker" },
      foreground: { handle: "lead", name: "lead", role: "coordinator", skills: [] },
      conversations: leadSetup.conversations,
      actionLog: leadSetup.actionLog,
      workerHost: host,
    });

    const denied = await executeTool(
      sharedFake,
      "relay_read_messages",
      { conversation: "api-fix" },
      leadSetup.ctx,
    );
    expect(denied.isError).toBe(true);
    expect(payloadOf(denied).error).toContain("not a participant");

    const list = payloadOf(await executeTool(sharedFake, "relay_list_conversations", {}, leadSetup.ctx));
    expect(list.conversations).toEqual([]);

    const allowed = payloadOf(
      await executeTool(leadSetup.fake, "relay_read_messages", { conversation: "api-fix" }, leadSetup.ctx),
    );
    const messages = allowed.messages as { from: string; body: string }[];
    expect(messages).toEqual([expect.objectContaining({ from: "lead", body: "plan" })]);
  });

  test("relay_read_action_log filters by handle and category with pagination", async () => {
    const { fake, ctx, actionLog } = setup(leadCaller);
    actionLog.recordWorker({ agent: "backend", action: "online" });
    actionLog.recordMessage({ sender: "backend", recipients: ["lead"], conversation: "work", messageId: 1 });
    actionLog.recordWorker({ agent: "qa", action: "online" });

    const filtered = payloadOf(
      await executeTool(fake, "relay_read_action_log", { handle: "@backend", limit: 20 }, ctx),
    );
    const entries = filtered.entries as { agent: string; kind: string }[];
    expect(entries.every((e) => e.agent === "backend")).toBe(true);
    expect(entries).toHaveLength(2);

    const messagesOnly = payloadOf(
      await executeTool(fake, "relay_read_action_log", { category: "message" }, ctx),
    );
    expect((messagesOnly.entries as unknown[]).length).toBe(1);

    const page1 = payloadOf(await executeTool(fake, "relay_read_action_log", { limit: 2 }, ctx));
    expect(page1.has_more).toBe(true);
    const page2 = payloadOf(
      await executeTool(fake, "relay_read_action_log", { limit: 2, after_seq: page1.next_after_seq }, ctx),
    );
    expect(page2.has_more).toBe(false);
  });
});
