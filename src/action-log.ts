/**
 * Bounded in-memory session action log (1,000-entry ring buffer).
 *
 * Records tool executions, worker lifecycle transitions, relay messages,
 * and process outcomes as compact single-line summaries. Queries filter by
 * handle/category and paginate forward with a sequence cursor. Summaries
 * never retain raw tool payloads, commands, or message bodies.
 */
export const DEFAULT_ACTION_LOG_CAPACITY = 1000;
export const MAX_ACTION_SUMMARY_LENGTH = 160;
export const DEFAULT_ACTION_LOG_LIMIT = 50;
export const MAX_ACTION_LOG_LIMIT = 200;

export type ActionLogKind = "tool" | "worker" | "message" | "process";
export type ActionLogStatus = "ok" | "error";
export type WorkerLifecycleAction = "online" | "despawned" | "exited";

export type ActionLogEntry = {
  readonly seq: number;
  readonly timestamp: string;
  readonly agent: string;
  readonly kind: ActionLogKind;
  readonly action: string;
  readonly summary: string;
  readonly status?: ActionLogStatus;
  readonly duration_ms?: number;
};

export type ActionLogQueryOptions = {
  readonly handle?: string;
  readonly category?: ActionLogKind;
  readonly afterSeq?: number;
  readonly limit?: number;
};

export type ActionLogQueryResult = {
  readonly entries: readonly ActionLogEntry[];
  readonly hasMore: boolean;
  readonly nextAfterSeq?: number;
  readonly truncated: boolean;
};

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function truncateSummary(value: string, maxLength = MAX_ACTION_SUMMARY_LENGTH): string {
  const normalized = normalizeWhitespace(value);
  if (normalized.length <= maxLength) {
    return normalized;
  }
  return `${normalized.slice(0, maxLength - 3)}...`;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function firstString(obj: Record<string, unknown> | undefined, keys: readonly string[]): string | undefined {
  if (!obj) return undefined;
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string") {
      const trimmed = normalizeWhitespace(val);
      if (trimmed.length > 0) {
        return trimmed;
      }
    }
  }
  return undefined;
}

function formatHandle(raw: string): string {
  const stripped = raw.replace(/^@+/, "");
  return `@${stripped}`;
}

const PROCESS_TOOL_NAMES = new Set([
  "relay_launch_process",
  "relay_read_process",
  "relay_send_process_input",
  "relay_watch_process",
  "relay_manage_process",
]);

export function isSelfExcludedActionLogTool(toolName: string): boolean {
  return toolName === "relay_read_action_log";
}

export function isSendMessageTool(toolName: string): boolean {
  return toolName === "relay_send_message";
}

/**
 * Produces a single-line, bounded (<= 160 char) summary of a tool call
 * without retaining raw file contents or large payloads. Process tool
 * summaries omit every private field by construction (no commands,
 * arguments, input, or output).
 */
export function summarizeToolExecution(toolName: string, args: unknown): string {
  const obj = asRecord(args);

  if (toolName === "bash" || toolName === "shell") {
    const cmd = firstString(obj, ["command", "cmd"]);
    return truncateSummary(cmd ? `bash: ${cmd}` : "bash");
  }

  if (toolName === "read" || toolName === "write" || toolName === "edit") {
    const targetPath = firstString(obj, ["path", "file_path", "filePath"]);
    return truncateSummary(targetPath ? `${toolName} ${targetPath}` : toolName);
  }

  if (toolName === "grep" || toolName === "find" || toolName === "glob" || toolName === "ls") {
    const patternOrPath = firstString(obj, ["pattern", "query", "path", "file_path", "dir"]);
    return truncateSummary(patternOrPath ? `${toolName} ${patternOrPath}` : toolName);
  }

  if (toolName.startsWith("relay_")) {
    return truncateSummary(summarizeRelayTool(toolName, obj));
  }

  if (!obj) {
    return truncateSummary(toolName);
  }

  const pairs: string[] = [];
  for (const [key, val] of Object.entries(obj)) {
    if (pairs.length >= 3) break;
    if (typeof val === "string") {
      const normalized = normalizeWhitespace(val);
      if (normalized.length > 0 && normalized.length <= 48) {
        pairs.push(`${key}=${normalized}`);
      }
    } else if (typeof val === "number" || typeof val === "boolean") {
      pairs.push(`${key}=${String(val)}`);
    }
  }

  return truncateSummary(pairs.length > 0 ? `${toolName} ${pairs.join(" ")}` : toolName);
}

function summarizeRelayTool(toolName: string, obj: Record<string, unknown> | undefined): string {
  if (PROCESS_TOOL_NAMES.has(toolName)) {
    return toolName;
  }
  switch (toolName) {
    case "relay_spawn_agent": {
      const slug = firstString(obj, ["slug"]);
      return slug ? `relay_spawn_agent ${formatHandle(slug)}` : "relay_spawn_agent";
    }
    case "relay_despawn_agent": {
      const handle = firstString(obj, ["handle"]);
      return handle ? `relay_despawn_agent ${formatHandle(handle)}` : "relay_despawn_agent";
    }
    case "relay_send_message": {
      const to = obj?.to;
      const recipients = Array.isArray(to)
        ? to.filter((v): v is string => typeof v === "string").map((v) => formatHandle(v))
        : [];
      const conversation = firstString(obj, ["conversation", "topic"]);
      const target = recipients.length > 0 ? recipients.join(", ") : "(none)";
      return conversation
        ? `relay_send_message -> ${target} (#${conversation.replace(/^#+/, "")})`
        : `relay_send_message -> ${target}`;
    }
    case "relay_read_messages": {
      const conversation = firstString(obj, ["conversation", "topic"]);
      return conversation ? `relay_read_messages #${conversation.replace(/^#+/, "")}` : "relay_read_messages";
    }
    case "relay_get_agent_profile": {
      const slug = firstString(obj, ["slug"]);
      return slug ? `relay_get_agent_profile ${formatHandle(slug)}` : "relay_get_agent_profile";
    }
    case "relay_list_agents":
      return "relay_list_agents";
    case "relay_list_live_agents":
      return "relay_list_live_agents";
    case "relay_list_conversations":
      return "relay_list_conversations";
    default:
      return toolName;
  }
}

type PendingToolCall = {
  readonly agent: string;
  readonly toolName: string;
  readonly summary: string;
};

/**
 * Bounded, in-memory session action log owned by the relay hub instance.
 */
export class ActionLogStore {
  readonly capacity: number;
  private readonly entries: ActionLogEntry[] = [];
  private readonly pendingCalls = new Map<string, PendingToolCall>();
  private readonly evictedByAgent = new Map<string, number>();
  private totalEvicted = 0;
  private nextSeq = 1;

  constructor(capacity = DEFAULT_ACTION_LOG_CAPACITY) {
    if (!Number.isInteger(capacity) || capacity < 1) {
      throw new Error(`ActionLogStore capacity must be a positive integer (received ${String(capacity)}).`);
    }
    this.capacity = capacity;
  }

  recordToolStart(input: {
    readonly agent: string;
    readonly toolCallId: string;
    readonly toolName: string;
    readonly args?: unknown;
  }): void {
    if (isSelfExcludedActionLogTool(input.toolName)) {
      return;
    }
    const key = `${input.agent}:${input.toolCallId}`;
    this.pendingCalls.set(key, {
      agent: input.agent,
      toolName: input.toolName,
      summary: summarizeToolExecution(input.toolName, input.args),
    });
  }

  recordToolEnd(input: {
    readonly agent: string;
    readonly toolCallId: string;
    readonly toolName: string;
    readonly isError: boolean;
    readonly durationMs?: number;
    readonly nowIso?: string;
  }): ActionLogEntry | undefined {
    const key = `${input.agent}:${input.toolCallId}`;
    const pending = this.pendingCalls.get(key);
    this.pendingCalls.delete(key);

    if (isSelfExcludedActionLogTool(input.toolName)) {
      return undefined;
    }

    // Successful sends are recorded once as a message entry by the send
    // path; failed sends still appear here as tool errors.
    if (isSendMessageTool(input.toolName) && !input.isError) {
      return undefined;
    }

    return this.append({
      agent: input.agent,
      kind: PROCESS_TOOL_NAMES.has(input.toolName) ? "process" : "tool",
      action: input.toolName,
      summary: pending?.summary ?? truncateSummary(input.toolName),
      status: input.isError ? "error" : "ok",
      ...(input.durationMs !== undefined && Number.isFinite(input.durationMs)
        ? { duration_ms: Math.max(0, Math.round(input.durationMs)) }
        : {}),
      nowIso: input.nowIso,
    });
  }

  recordProcessOutcome(input: {
    readonly agent: string;
    readonly action: string;
    readonly summary?: string;
    readonly status?: ActionLogStatus;
    readonly nowIso?: string;
  }): ActionLogEntry {
    return this.append({
      agent: input.agent,
      kind: "process",
      action: input.action,
      summary: truncateSummary(input.summary ?? input.action),
      ...(input.status !== undefined ? { status: input.status } : {}),
      nowIso: input.nowIso,
    });
  }

  clearPendingForAgent(agent: string): void {
    for (const [key, pending] of this.pendingCalls.entries()) {
      if (pending.agent === agent) {
        this.pendingCalls.delete(key);
      }
    }
  }

  recordWorker(input: {
    readonly agent: string;
    readonly action: WorkerLifecycleAction;
    readonly summary?: string;
    readonly nowIso?: string;
  }): ActionLogEntry {
    const defaultSummary =
      input.action === "online"
        ? `${formatHandle(input.agent)} online`
        : input.action === "despawned"
          ? `${formatHandle(input.agent)} despawned`
          : `${formatHandle(input.agent)} exited`;

    return this.append({
      agent: input.agent,
      kind: "worker",
      action: input.action,
      summary: truncateSummary(input.summary ?? defaultSummary),
      nowIso: input.nowIso,
    });
  }

  recordMessage(input: {
    readonly sender: string;
    readonly recipients: readonly string[];
    readonly conversation: string;
    readonly messageId: number;
    readonly nowIso?: string;
  }): ActionLogEntry {
    const recipientText =
      input.recipients.length > 0
        ? input.recipients.map((recipient) => formatHandle(recipient)).join(", ")
        : "(none)";
    const summary = truncateSummary(
      `relay_send_message -> ${recipientText} (#${input.conversation}, #${input.messageId})`,
    );

    return this.append({
      agent: input.sender,
      kind: "message",
      action: "relay_send_message",
      summary,
      nowIso: input.nowIso,
    });
  }

  query(options: ActionLogQueryOptions = {}): ActionLogQueryResult {
    const afterSeq = Math.max(0, options.afterSeq ?? 0);
    const limit = Math.min(MAX_ACTION_LOG_LIMIT, Math.max(1, options.limit ?? DEFAULT_ACTION_LOG_LIMIT));

    const matched = this.entries.filter((entry) => {
      if (entry.seq <= afterSeq) return false;
      if (options.handle !== undefined && entry.agent !== options.handle) return false;
      if (options.category !== undefined && entry.kind !== options.category) return false;
      return true;
    });

    const page = matched.slice(0, limit);
    const hasMore = matched.length > limit;
    const last = page[page.length - 1];

    const evictedForScope =
      options.handle !== undefined ? (this.evictedByAgent.get(options.handle) ?? 0) : this.totalEvicted;
    const truncated = hasMore || (evictedForScope > 0 && afterSeq === 0);

    return {
      entries: page,
      hasMore,
      ...(hasMore && last ? { nextAfterSeq: last.seq } : {}),
      truncated,
    };
  }

  private append(input: {
    readonly agent: string;
    readonly kind: ActionLogKind;
    readonly action: string;
    readonly summary: string;
    readonly status?: ActionLogStatus;
    readonly duration_ms?: number;
    readonly nowIso?: string;
  }): ActionLogEntry {
    const entry: ActionLogEntry = {
      seq: this.nextSeq++,
      timestamp: input.nowIso ?? new Date().toISOString(),
      agent: input.agent,
      kind: input.kind,
      action: input.action,
      summary: input.summary,
      ...(input.status !== undefined ? { status: input.status } : {}),
      ...(input.duration_ms !== undefined ? { duration_ms: input.duration_ms } : {}),
    };

    this.entries.push(entry);
    while (this.entries.length > this.capacity) {
      const evicted = this.entries.shift();
      if (evicted) {
        this.totalEvicted += 1;
        this.evictedByAgent.set(evicted.agent, (this.evictedByAgent.get(evicted.agent) ?? 0) + 1);
      }
    }

    return entry;
  }
}
