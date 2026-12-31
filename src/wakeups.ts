/**
 * Async turn-lifecycle wakeup coordination for one relay participant.
 *
 * Busy participants coalesce unread messages at `agent_before_settle`
 * (one nudge entry, `continue: true`); idle participants wake immediately
 * via a follow-up custom message. Senders are never self-nudged (the
 * conversation store excludes own messages from pending nudges).
 * Consecutive autonomous wakeups are capped (`PI_RELAY_MAX_AUTO_TURNS`,
 * default 150), reset on human input, and an aborted run pauses automatic
 * continuation until a newer message or human prompt arrives.
 *
 * The coordinator is transport-agnostic: the host injects how to enqueue
 * an idle wakeup (coordinator: `pi.sendMessage`, worker:
 * `session.sendCustomMessage`) so unit tests drive it with a fake enqueue.
 */
import type { SessionBoundaryDraft } from "@earendil-works/pi-coding-agent";
import type { ConversationStore, PendingNudgeItem } from "./conversations.js";

export const RELAY_NUDGE_CUSTOM_TYPE = "relay-nudge";
export const ENV_MAX_AUTO_TURNS = "PI_RELAY_MAX_AUTO_TURNS";
export const DEFAULT_MAX_AUTO_TURNS = 150;

export type RelayNudgeDetails = {
  readonly conversations: readonly {
    readonly conversation: string;
    readonly unreadCount: number;
    readonly latestMessageId: number;
    readonly senders: readonly string[];
  }[];
  readonly unreadTotal: number;
  /** Process-supervision events coalesced into this nudge, when any. */
  readonly external?: readonly {
    readonly id: string;
    readonly content: string;
    readonly details?: unknown;
  }[];
};

/** A process-supervision (or other external) event awaiting wakeup delivery. */
export type ExternalWakeupItem = {
  readonly id: string;
  readonly content: string;
  readonly details?: unknown;
  /** Called exactly once when the item is included in a delivered nudge. */
  readonly onDelivered?: (id: string) => void;
};

export type WakeupCoordinatorDeps = {
  readonly conversations: ConversationStore;
  /** This participant's own handle (already alias-resolved). */
  readonly selfHandle: string;
  /** Enqueue an idle wakeup nudge for this participant. */
  readonly enqueueIdleWake: (content: string, details: RelayNudgeDetails) => void;
  /** Optional cap on consecutive autonomous wakeups; default from env. */
  readonly maxAutoTurns?: number;
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Called once per cap episode when the cap first blocks a wakeup. */
  readonly onWakeupCapReached?: () => void;
  /** Called when a message arrives while busy (UI arrival notice). */
  readonly onBusyMessage?: (items: readonly PendingNudgeItem[]) => void;
};

export type AgentBeforeSettleResult = {
  readonly entries: SessionBoundaryDraft[];
  readonly continue: true;
};

/** Parse `PI_RELAY_MAX_AUTO_TURNS`; invalid or negative values fall back to the default. */
export function resolveMaxAutoTurns(
  env: Readonly<Record<string, string | undefined>> = process.env,
  override?: number,
): number {
  if (override !== undefined) {
    return Number.isInteger(override) && override >= 0 ? override : DEFAULT_MAX_AUTO_TURNS;
  }
  const raw = env[ENV_MAX_AUTO_TURNS];
  if (raw === undefined || raw.trim() === "") return DEFAULT_MAX_AUTO_TURNS;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0) return DEFAULT_MAX_AUTO_TURNS;
  return parsed;
}

export function formatRelayNudgeText(items: readonly PendingNudgeItem[]): string {
  const summary = items
    .map((item) => {
      const senders = item.senders.map((s) => `@${s}`).join(", ");
      return `#${item.conversation} (${item.unreadCount} unread from ${senders})`;
    })
    .join("; ");
  return `[relay] New messages in ${summary}. Use relay_read_messages to read and respond if needed.`;
}

function toDetails(items: readonly PendingNudgeItem[], unreadTotal: number): RelayNudgeDetails {
  return {
    conversations: items.map((item) => ({
      conversation: item.conversation,
      unreadCount: item.unreadCount,
      latestMessageId: item.latestMessageId,
      senders: [...item.senders],
    })),
    unreadTotal,
  };
}

export class WakeupCoordinator {
  private readonly deps: WakeupCoordinatorDeps;
  private readonly maxAutoTurns: number;
  private autonomousCount = 0;
  private abortedPaused = false;
  private capWarned = false;
  private disposed = false;
  private readonly externalQueue: ExternalWakeupItem[] = [];

  constructor(deps: WakeupCoordinatorDeps) {
    this.deps = deps;
    this.maxAutoTurns = resolveMaxAutoTurns(deps.env ?? process.env, deps.maxAutoTurns);
  }

  get maxAutoTurnsValue(): number {
    return this.maxAutoTurns;
  }

  get autonomousWakeups(): number {
    return this.autonomousCount;
  }

  get isAbortedPaused(): boolean {
    return this.abortedPaused;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  private capReached(): boolean {
    return this.autonomousCount >= this.maxAutoTurns;
  }

  private notifyCapOnce(): void {
    if (this.capWarned) return;
    this.capWarned = true;
    this.deps.onWakeupCapReached?.();
  }

  /**
   * A new chat message was delivered to this participant's conversations.
   * Idle participants wake now; busy participants defer to the settle
   * sweep. A newer message also clears an abort pause.
   */
  handleNewMessage(options: { readonly isIdle: boolean }): boolean {
    if (this.disposed) return false;
    this.abortedPaused = false;
    const pending = this.deps.conversations.getPendingNudges(this.deps.selfHandle);
    if (pending.items.length === 0 && this.externalQueue.length === 0) return false;
    if (!options.isIdle) {
      if (pending.items.length > 0) this.deps.onBusyMessage?.(pending.items);
      return false;
    }
    return this.deliverIdle(pending.items, pending.unreadTotal);
  }

  /**
   * Queue an external (process-supervision) event for this participant.
   * Idle participants wake immediately with the event coalesced into one
   * nudge; busy participants receive it at the next settle. A newer
   * external event also clears an abort pause. Returns true when an idle
   * wakeup was delivered now.
   */
  enqueueExternal(item: ExternalWakeupItem, options: { readonly isIdle: boolean }): boolean {
    if (this.disposed) return false;
    this.abortedPaused = false;
    if (!this.externalQueue.some((queued) => queued.id === item.id)) {
      this.externalQueue.push(item);
    }
    if (!options.isIdle) return false;
    const pending = this.deps.conversations.getPendingNudges(this.deps.selfHandle);
    return this.deliverIdle(pending.items, pending.unreadTotal);
  }

  get pendingExternalCount(): number {
    return this.externalQueue.length;
  }

  /**
   * Idle sweep used after settlement and on reconnect-style hints.
   * Respects the abort pause and the autonomous cap exactly like
   * {@link handleNewMessage}.
   */
  sweepIdle(): boolean {
    if (this.disposed || this.abortedPaused) return false;
    const pending = this.deps.conversations.getPendingNudges(this.deps.selfHandle);
    if (pending.items.length === 0 && this.externalQueue.length === 0) return false;
    return this.deliverIdle(pending.items, pending.unreadTotal);
  }

  private buildCombinedNudge(
    chatItems: readonly PendingNudgeItem[],
    unreadTotal: number,
  ): { content: string; details: RelayNudgeDetails; external: ExternalWakeupItem[] } {
    const external = [...this.externalQueue];
    const parts: string[] = [];
    if (chatItems.length > 0) parts.push(formatRelayNudgeText(chatItems));
    for (const item of external) parts.push(item.content);
    const base = toDetails(chatItems, unreadTotal);
    const details: RelayNudgeDetails =
      external.length > 0
        ? {
            ...base,
            external: external.map((item) => ({
              id: item.id,
              content: item.content,
              ...(item.details !== undefined ? { details: item.details } : {}),
            })),
          }
        : base;
    return { content: parts.join("\n"), details, external };
  }

  private ackExternal(items: readonly ExternalWakeupItem[]): void {
    if (items.length === 0) return;
    const deliveredIds = new Set(items.map((item) => item.id));
    for (let i = this.externalQueue.length - 1; i >= 0; i -= 1) {
      const queued = this.externalQueue[i] as ExternalWakeupItem;
      if (deliveredIds.has(queued.id)) this.externalQueue.splice(i, 1);
    }
    for (const item of items) item.onDelivered?.(item.id);
  }

  /**
   * `agent_before_settle` hook: inject one coalesced nudge for everything
   * past the notified cursor and continue the turn.
   */
  onAgentBeforeSettle(entries: readonly SessionBoundaryDraft[]): AgentBeforeSettleResult | undefined {
    if (this.disposed || this.abortedPaused) return undefined;
    if (this.capReached()) {
      this.notifyCapOnce();
      return undefined;
    }
    const pending = this.deps.conversations.getPendingNudges(this.deps.selfHandle);
    if (pending.items.length === 0 && this.externalQueue.length === 0) return undefined;

    const { content, details, external } = this.buildCombinedNudge(pending.items, pending.unreadTotal);
    this.deps.conversations.ackNotified(
      this.deps.selfHandle,
      pending.items.map((item) => ({
        conversation: item.conversation,
        latestMessageId: item.latestMessageId,
      })),
    );
    this.ackExternal(external);
    this.autonomousCount += 1;

    return {
      entries: [
        ...entries,
        {
          type: "custom_message",
          customType: RELAY_NUDGE_CUSTOM_TYPE,
          content,
          display: true,
          details,
        },
      ],
      continue: true,
    };
  }

  /**
   * `agent_settled` hook: an aborted run pauses automatic continuation
   * until a newer message or human prompt arrives. A clean settle sweeps
   * any still-pending nudges to an idle wakeup.
   */
  onAgentSettled(aborted: boolean): void {
    if (this.disposed) return;
    if (aborted) {
      this.abortedPaused = true;
      return;
    }
    this.sweepIdle();
  }

  /** Human input (or a user-originated run) resets the autonomous counter and any pause. */
  resetAutoTurns(): void {
    this.autonomousCount = 0;
    this.abortedPaused = false;
    this.capWarned = false;
  }

  dispose(): void {
    this.disposed = true;
    this.autonomousCount = 0;
    this.abortedPaused = false;
    this.capWarned = false;
    this.externalQueue.length = 0;
  }

  private deliverIdle(items: readonly PendingNudgeItem[], unreadTotal: number): boolean {
    if (this.capReached()) {
      this.notifyCapOnce();
      return false;
    }
    const { content, details, external } = this.buildCombinedNudge(items, unreadTotal);
    this.deps.enqueueIdleWake(content, details);
    this.deps.conversations.ackNotified(
      this.deps.selfHandle,
      items.map((item) => ({
        conversation: item.conversation,
        latestMessageId: item.latestMessageId,
      })),
    );
    this.ackExternal(external);
    this.autonomousCount += 1;
    return true;
  }
}
