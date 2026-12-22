import { describe, expect, test } from "bun:test";
import { ActionLogStore, summarizeToolExecution } from "../src/action-log.ts";

describe("ActionLogStore", () => {
  test("records tool start/end with bounded summaries and durations", () => {
    const store = new ActionLogStore();
    store.recordToolStart({
      agent: "lead",
      toolCallId: "c1",
      toolName: "read",
      args: { path: "src/index.ts" },
    });
    const entry = store.recordToolEnd({
      agent: "lead",
      toolCallId: "c1",
      toolName: "read",
      isError: false,
      durationMs: 12.6,
    });
    expect(entry?.kind).toBe("tool");
    expect(entry?.summary).toBe("read src/index.ts");
    expect(entry?.status).toBe("ok");
    expect(entry?.duration_ms).toBe(13);
    expect(entry?.seq).toBe(1);
  });

  test("self-excludes relay_read_action_log and records failed sends as tool errors", () => {
    const store = new ActionLogStore();
    store.recordToolStart({ agent: "lead", toolCallId: "c1", toolName: "relay_read_action_log", args: {} });
    expect(
      store.recordToolEnd({
        agent: "lead",
        toolCallId: "c1",
        toolName: "relay_read_action_log",
        isError: false,
      }),
    ).toBeUndefined();

    store.recordToolStart({
      agent: "backend",
      toolCallId: "c2",
      toolName: "relay_send_message",
      args: { to: ["lead"], conversation: "work" },
    });
    // Successful sends are recorded as message entries by the send path instead.
    expect(
      store.recordToolEnd({
        agent: "backend",
        toolCallId: "c2",
        toolName: "relay_send_message",
        isError: false,
      }),
    ).toBeUndefined();

    store.recordToolStart({
      agent: "backend",
      toolCallId: "c3",
      toolName: "relay_send_message",
      args: { to: ["qa"], conversation: "work" },
    });
    const failed = store.recordToolEnd({
      agent: "backend",
      toolCallId: "c3",
      toolName: "relay_send_message",
      isError: true,
    });
    expect(failed?.status).toBe("error");
    expect(failed?.kind).toBe("tool");
  });

  test("ring buffer evicts oldest entries beyond capacity and reports truncation", () => {
    const store = new ActionLogStore(3);
    for (let i = 0; i < 5; i += 1) {
      store.recordWorker({ agent: "backend", action: "online", summary: `boot ${i}` });
    }
    const all = store.query();
    expect(all.entries.map((e) => e.seq)).toEqual([3, 4, 5]);
    expect(all.truncated).toBe(true);
    expect(all.hasMore).toBe(false);

    const scoped = store.query({ handle: "backend" });
    expect(scoped.entries.map((e) => e.summary)).toEqual(["boot 2", "boot 3", "boot 4"]);
  });

  test("filters by handle and category with forward after_seq pagination", () => {
    const store = new ActionLogStore();
    store.recordWorker({ agent: "backend", action: "online" });
    store.recordMessage({ sender: "backend", recipients: ["lead"], conversation: "work", messageId: 1 });
    store.recordWorker({ agent: "qa", action: "online" });
    store.recordProcessOutcome({ agent: "backend", action: "relay_launch_process", summary: "job started" });

    const backendOnly = store.query({ handle: "backend" });
    expect(backendOnly.entries.map((e) => e.seq)).toEqual([1, 2, 4]);

    const messages = store.query({ category: "message" });
    expect(messages.entries).toHaveLength(1);
    expect(messages.entries[0]?.kind).toBe("message");

    const page1 = store.query({ limit: 2 });
    expect(page1.entries.map((e) => e.seq)).toEqual([1, 2]);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextAfterSeq).toBe(2);

    const page2 = store.query({ afterSeq: page1.nextAfterSeq, limit: 2 });
    expect(page2.entries.map((e) => e.seq)).toEqual([3, 4]);
    expect(page2.hasMore).toBe(false);
    expect(page2.nextAfterSeq).toBeUndefined();
  });

  test("default capacity is 1000 and invalid capacities throw", () => {
    expect(new ActionLogStore().capacity).toBe(1000);
    expect(() => new ActionLogStore(0)).toThrow();
    expect(() => new ActionLogStore(1.5)).toThrow();
  });
});

describe("summarizeToolExecution", () => {
  test("summarizes relay tools compactly and never leaks process payloads", () => {
    expect(summarizeToolExecution("relay_spawn_agent", { slug: "backend" })).toBe(
      "relay_spawn_agent @backend",
    );
    expect(summarizeToolExecution("relay_send_message", { to: ["lead"], conversation: "work" })).toBe(
      "relay_send_message -> @lead (#work)",
    );
    const processSummary = summarizeToolExecution("relay_launch_process", {
      command: "node",
      args: ["--token", "SECRET_TOKEN_VALUE"],
    });
    expect(processSummary).toBe("relay_launch_process");
    expect(processSummary).not.toContain("SECRET_TOKEN_VALUE");
  });

  test("bounds long summaries to 160 characters", () => {
    const summary = summarizeToolExecution("bash", { command: `echo ${"x".repeat(400)}` });
    expect(summary.length).toBeLessThanOrEqual(160);
  });
});
