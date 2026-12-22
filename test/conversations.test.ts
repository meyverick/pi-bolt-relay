import { describe, expect, test } from "bun:test";
import { ConversationStore, ConversationStoreError } from "../src/conversations.ts";

describe("ConversationStore", () => {
  test("sends and reads with monotonic per-conversation IDs", () => {
    const store = new ConversationStore();
    const first = store.sendMessage({ sender: "lead", to: ["backend"], body: "hello", topic: "api-fix" });
    const second = store.sendMessage({ sender: "backend", to: ["lead"], body: "hi", topic: "api-fix" });
    expect(first.message.id).toBe(1);
    expect(second.message.id).toBe(2);
    expect(first.conversation).toBe("api-fix");

    const read = store.readConversation("lead", "api-fix");
    expect(read.messages.map((m) => [m.id, m.sender])).toEqual([
      [1, "lead"],
      [2, "backend"],
    ]);
  });

  test("resolves @main/@lead aliases to the foreground handle", () => {
    const store = new ConversationStore();
    const sent = store.sendMessage({ sender: "backend", to: ["@main"], body: "topic?", topic: "q" });
    expect(sent.participants).toContain("lead");
    expect(sent.participants).not.toContain("main");
  });

  test("sending only to your own alias is rejected", () => {
    const store = new ConversationStore();
    expect(() => store.sendMessage({ sender: "lead", to: ["@main", "lead"], body: "self-talk" })).toThrow(
      ConversationStoreError,
    );
  });

  test("conversation topic normalization strips leading # and punctuation", () => {
    const store = new ConversationStore();
    const sent = store.sendMessage({ sender: "lead", to: ["backend"], body: "x", topic: "#Api Fix!!" });
    expect(sent.conversation).toBe("api-fix");
    expect(store.isParticipant("lead", "#api-fix")).toBe(true);
  });

  test("private conversations stay isolated from non-participants", () => {
    const store = new ConversationStore();
    store.sendMessage({ sender: "lead", to: ["backend"], body: "secret plan", topic: "api-fix" });

    expect(store.listConversations("frontend")).toEqual([]);
    expect(() => store.readConversation("frontend", "api-fix")).toThrow(
      expect.objectContaining({ code: "FORBIDDEN" }),
    );
    expect(() =>
      store.sendMessage({ sender: "frontend", to: ["lead"], body: "intrude", topic: "api-fix" }),
    ).toThrow(expect.objectContaining({ code: "FORBIDDEN" }));
  });

  test("per-participant read cursors are independent", () => {
    const store = new ConversationStore();
    store.sendMessage({ sender: "lead", to: ["backend", "qa"], body: "one", topic: "trio" });
    store.sendMessage({ sender: "backend", to: ["lead", "qa"], body: "two", topic: "trio" });

    store.readConversation("lead", "trio");
    const summaries = store.listConversations("lead");
    expect(summaries[0]?.unreadCount).toBe(0);
    const qaSummaries = store.listConversations("qa");
    expect(qaSummaries[0]?.unreadCount).toBe(2);
    expect(store.getUnreadTotal("qa")).toBe(2);
    expect(store.getUnreadTotal("@main")).toBe(0);
  });

  test("unread_only continues from the caller's cursor", () => {
    const store = new ConversationStore();
    store.sendMessage({ sender: "backend", to: ["lead"], body: "m1", topic: "inbox" });
    store.sendMessage({ sender: "backend", to: ["lead"], body: "m2", topic: "inbox" });
    store.sendMessage({ sender: "backend", to: ["lead"], body: "m3", topic: "inbox" });

    const firstPage = store.readConversation("lead", "inbox", { limit: 2 });
    expect(firstPage.messages.map((m) => m.id)).toEqual([1, 2]);
    expect(firstPage.hasMore).toBe(true);
    expect(firstPage.nextAfterId).toBe(2);

    const unread = store.readConversation("lead", "inbox", { unreadOnly: true });
    expect(unread.messages.map((m) => m.id)).toEqual([3]);
    expect(unread.hasMore).toBe(false);

    const reread = store.readConversation("lead", "inbox", { afterId: 0, limit: 1 });
    expect(reread.messages.map((m) => m.id)).toEqual([1]);
  });

  test("pagination bounds limit to 100 and defaults to 20", () => {
    const store = new ConversationStore();
    for (let i = 0; i < 25; i += 1) {
      store.sendMessage({ sender: "backend", to: ["lead"], body: `m${i}`, topic: "many" });
    }
    const page = store.readConversation("lead", "many");
    expect(page.messages).toHaveLength(20);
    expect(page.hasMore).toBe(true);
    const rest = store.readConversation("lead", "many", { afterId: page.nextAfterId, limit: 500 });
    expect(rest.messages).toHaveLength(5);
  });

  test("pending nudges exclude own messages and ack advances the notified cursor", () => {
    const store = new ConversationStore();
    store.sendMessage({ sender: "lead", to: ["backend"], body: "task", topic: "work" });
    expect(store.getPendingNudges("lead").items).toEqual([]);
    expect(store.getPendingNudges("backend").items).toHaveLength(1);

    store.ackNotified("backend", [{ conversation: "work", latestMessageId: 1 }]);
    expect(store.getPendingNudges("backend").items).toEqual([]);
    // Reading is independent from notification acknowledgement.
    expect(store.getUnreadTotal("backend")).toBe(1);
  });

  test("unknown conversations and empty bodies fail with typed errors", () => {
    const store = new ConversationStore();
    expect(() => store.readConversation("lead", "nope")).toThrow(
      expect.objectContaining({ code: "NOT_FOUND" }),
    );
    expect(() => store.sendMessage({ sender: "lead", to: ["backend"], body: "  " })).toThrow(
      expect.objectContaining({ code: "INVALID_INPUT" }),
    );
    expect(() => store.sendMessage({ sender: "lead", to: [], body: "x" })).toThrow(
      expect.objectContaining({ code: "INVALID_INPUT" }),
    );
  });

  test("participants can add online recipients to an existing conversation", () => {
    const store = new ConversationStore();
    store.sendMessage({ sender: "lead", to: ["backend"], body: "start", topic: "shared" });
    const joined = store.sendMessage({ sender: "backend", to: ["qa"], body: "looping qa", topic: "shared" });
    expect(joined.participants).toEqual(expect.arrayContaining(["lead", "backend", "qa"]));
    expect(store.isParticipant("qa", "shared")).toBe(true);
  });
});
