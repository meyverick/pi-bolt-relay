import { describe, expect, test } from "bun:test";
import { ConversationStore } from "../src/conversations.ts";
import { resolveMaxAutoTurns, WakeupCoordinator } from "../src/wakeups.ts";

type Enqueue = { readonly content: string; readonly details: unknown };

function makeCoordinator(options: { readonly maxAutoTurns?: number } = {}) {
  const conversations = new ConversationStore();
  const enqueued: Enqueue[] = [];
  let capNotifications = 0;
  const busyItems: unknown[] = [];
  const coordinator = new WakeupCoordinator({
    conversations,
    selfHandle: "lead",
    maxAutoTurns: options.maxAutoTurns,
    enqueueIdleWake: (content, details) => {
      enqueued.push({ content, details });
    },
    onWakeupCapReached: () => {
      capNotifications += 1;
    },
    onBusyMessage: (items) => {
      busyItems.push(items);
    },
  });
  return { conversations, coordinator, enqueued, capCount: () => capNotifications, busyItems };
}

function sendTwo(conversations: ConversationStore): void {
  conversations.sendMessage({ sender: "backend", to: ["lead"], body: "one", topic: "work" });
  conversations.sendMessage({ sender: "backend", to: ["lead"], body: "two", topic: "work" });
}

describe("WakeupCoordinator", () => {
  test("busy participant coalesces unread messages once at agent_before_settle", () => {
    const { conversations, coordinator, enqueued } = makeCoordinator();
    sendTwo(conversations);

    const result = coordinator.onAgentBeforeSettle([]);
    expect(result?.continue).toBe(true);
    expect(result?.entries).toHaveLength(1);
    const entry = result?.entries[0];
    expect(entry?.type).toBe("custom_message");
    if (entry?.type === "custom_message") {
      expect(entry.customType).toBe("relay-nudge");
      expect(entry.display).toBe(true);
      expect(entry.content).toContain("#work");
      expect(entry.content).toContain("2 unread");
    }
    expect(enqueued).toHaveLength(0);

    // The notified cursor advanced: a second settle injects nothing.
    expect(coordinator.onAgentBeforeSettle([])).toBeUndefined();
    expect(coordinator.autonomousWakeups).toBe(1);
  });

  test("idle participant wakes immediately via follow-up enqueue, once", () => {
    const { conversations, coordinator, enqueued } = makeCoordinator();
    conversations.sendMessage({ sender: "backend", to: ["lead"], body: "ping", topic: "work" });

    expect(coordinator.handleNewMessage({ isIdle: true })).toBe(true);
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]?.content).toContain("[relay]");

    // Already notified: a repeat hint does not wake again.
    expect(coordinator.handleNewMessage({ isIdle: true })).toBe(false);
    expect(enqueued).toHaveLength(1);
  });

  test("busy arrival defers to settle and reports via onBusyMessage", () => {
    const { conversations, coordinator, enqueued, busyItems } = makeCoordinator();
    conversations.sendMessage({ sender: "backend", to: ["lead"], body: "ping", topic: "work" });

    expect(coordinator.handleNewMessage({ isIdle: false })).toBe(false);
    expect(enqueued).toHaveLength(0);
    expect(busyItems).toHaveLength(1);

    const settled = coordinator.onAgentBeforeSettle([]);
    expect(settled?.continue).toBe(true);
  });

  test("senders are never self-nudged", () => {
    const { conversations, coordinator, enqueued } = makeCoordinator();
    conversations.sendMessage({ sender: "lead", to: ["backend"], body: "task", topic: "work" });
    expect(coordinator.handleNewMessage({ isIdle: true })).toBe(false);
    expect(coordinator.onAgentBeforeSettle([])).toBeUndefined();
    expect(enqueued).toHaveLength(0);
  });

  test("autonomous cap halts wakeups, notifies once, and resets on human input", () => {
    const { conversations, coordinator, enqueued, capCount } = makeCoordinator({ maxAutoTurns: 1 });
    conversations.sendMessage({ sender: "backend", to: ["lead"], body: "one", topic: "work" });
    expect(coordinator.handleNewMessage({ isIdle: true })).toBe(true);

    conversations.sendMessage({ sender: "backend", to: ["lead"], body: "two", topic: "work" });
    expect(coordinator.handleNewMessage({ isIdle: true })).toBe(false);
    expect(coordinator.onAgentBeforeSettle([])).toBeUndefined();
    expect(capCount()).toBe(1);
    expect(enqueued).toHaveLength(1);

    coordinator.resetAutoTurns();
    expect(coordinator.handleNewMessage({ isIdle: true })).toBe(true);
    expect(enqueued).toHaveLength(2);
  });

  test("aborted settle pauses until a newer message or human input arrives", () => {
    const { conversations, coordinator, enqueued } = makeCoordinator();
    conversations.sendMessage({ sender: "backend", to: ["lead"], body: "one", topic: "work" });
    coordinator.onAgentSettled(true);
    expect(coordinator.isAbortedPaused).toBe(true);
    expect(coordinator.handleNewMessage({ isIdle: true })).toBe(true);

    // Pause again via abort, then resume through human input.
    coordinator.onAgentSettled(true);
    expect(coordinator.sweepIdle()).toBe(false);
    coordinator.resetAutoTurns();
    expect(coordinator.isAbortedPaused).toBe(false);

    conversations.sendMessage({ sender: "backend", to: ["lead"], body: "three", topic: "work" });
    expect(coordinator.sweepIdle()).toBe(true);
    expect(enqueued.length).toBeGreaterThanOrEqual(2);
  });

  test("clean settle sweeps pending nudges to an idle wakeup", () => {
    const { conversations, coordinator, enqueued } = makeCoordinator();
    conversations.sendMessage({ sender: "backend", to: ["lead"], body: "one", topic: "work" });
    coordinator.onAgentSettled(false);
    expect(enqueued).toHaveLength(1);
  });

  test("dispose makes every wakeup path a no-op", () => {
    const { conversations, coordinator, enqueued } = makeCoordinator();
    conversations.sendMessage({ sender: "backend", to: ["lead"], body: "one", topic: "work" });
    coordinator.dispose();
    expect(coordinator.handleNewMessage({ isIdle: true })).toBe(false);
    expect(coordinator.onAgentBeforeSettle([])).toBeUndefined();
    expect(enqueued).toHaveLength(0);
  });
});

describe("resolveMaxAutoTurns", () => {
  test("defaults to 150, parses valid values, and rejects invalid input", () => {
    expect(resolveMaxAutoTurns({})).toBe(150);
    expect(resolveMaxAutoTurns({ PI_RELAY_MAX_AUTO_TURNS: "7" })).toBe(7);
    expect(resolveMaxAutoTurns({ PI_RELAY_MAX_AUTO_TURNS: "0" })).toBe(0);
    expect(resolveMaxAutoTurns({ PI_RELAY_MAX_AUTO_TURNS: "" })).toBe(150);
    expect(resolveMaxAutoTurns({ PI_RELAY_MAX_AUTO_TURNS: "   " })).toBe(150);
    expect(resolveMaxAutoTurns({ PI_RELAY_MAX_AUTO_TURNS: "nope" })).toBe(150);
    expect(resolveMaxAutoTurns({ PI_RELAY_MAX_AUTO_TURNS: "-3" })).toBe(150);
    expect(resolveMaxAutoTurns({ PI_RELAY_MAX_AUTO_TURNS: "2.5" })).toBe(150);
    expect(resolveMaxAutoTurns({}, 3)).toBe(3);
    expect(resolveMaxAutoTurns({}, -1)).toBe(150);
  });
});
