/**
 * Interactive `/relay` command and footer status for the coordinator.
 *
 * Everything here is guarded by `ctx.mode === "tui"`: non-interactive
 * runs (print, RPC, ACP) register the command but never touch widgets,
 * and the command handler itself is a safe no-op outside TUI mode.
 * Render lines are cached per distinct state and frozen, so unchanged
 * state reuses the identical immutable array.
 *
 * The `processes` subcommand lists real supervised jobs from the policy
 * when supervision is authorized, and honestly reports when it is not.
 */
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import type { RelayController } from "./controller.js";
import { FOREGROUND_HANDLE } from "./roster.js";
import { formatRelayNudgeText, RELAY_NUDGE_CUSTOM_TYPE, type RelayNudgeDetails } from "./wakeups.js";

export const RELAY_FOOTER_KEY = "relay";
export const RELAY_COMMAND = "relay";

export type RelayUiState = {
  readonly activeWorkers: number;
  readonly workingWorkers: number;
  readonly unreadTotal: number;
  /** Running + stopping supervised jobs; keeps the footer visible on its own. */
  readonly runningProcesses?: number;
  readonly supervisionAuthorized: boolean;
  readonly supervisionActive: boolean;
};

export function formatRelayFooterStatus(state: {
  readonly activeWorkers: number;
  readonly workingWorkers: number;
  readonly unreadTotal: number;
  readonly runningProcesses?: number;
}): string | undefined {
  const runningProcesses = state.runningProcesses ?? 0;
  if (state.activeWorkers === 0 && state.unreadTotal === 0 && runningProcesses === 0) {
    return undefined;
  }
  const workerLabel = `${state.activeWorkers} ${state.activeWorkers === 1 ? "agent" : "agents"}`;
  const workingPart = state.workingWorkers > 0 ? ` (${state.workingWorkers} working)` : "";
  const processPart =
    runningProcesses > 0 ? ` | ${runningProcesses} ${runningProcesses === 1 ? "process" : "processes"}` : "";
  return `relay: ${workerLabel}${workingPart} | ${state.unreadTotal} unread${processPart}`;
}

export function buildStatusLines(state: RelayUiState, workerHandles: readonly string[]): readonly string[] {
  const lines: string[] = [
    `Relay coordination active (@${FOREGROUND_HANDLE}, alias @main)`,
    supervisionLine(state),
  ];
  if (workerHandles.length === 0) {
    lines.push("Workers: none spawned");
  } else {
    lines.push(`Workers (${workerHandles.length}): ${workerHandles.map((h) => `@${h}`).join(", ")}`);
  }
  lines.push(`Unread for @${FOREGROUND_HANDLE}: ${state.unreadTotal}`);
  const runningProcesses = state.runningProcesses ?? 0;
  if (runningProcesses > 0) {
    lines.push(`Running processes: ${runningProcesses}`);
  }
  return Object.freeze(lines);
}

function supervisionLine(state: RelayUiState): string {
  if (state.supervisionActive) return "Process supervision: active";
  if (state.supervisionAuthorized) {
    return "Process supervision: authorized for this session (supervisor starts on first launch)";
  }
  return "Process supervision: inactive (requires an explicit --relay start in a trusted project)";
}

export function buildProcessesLines(state: RelayUiState): readonly string[] {
  if (state.supervisionActive || state.supervisionAuthorized) {
    return Object.freeze([
      "No supervised processes are running. Launch one with relay_launch_process; the supervisor starts lazily on first launch.",
    ]);
  }
  return Object.freeze([
    "Process supervision is not active in this session.",
    "It requires an explicit `pi-bolt --relay` start in a trusted project; resumed sessions without --relay never gain it.",
  ]);
}

export function buildProcessJobLines(jobs: readonly Record<string, unknown>[]): readonly string[] {
  return Object.freeze(
    jobs.map((job) => {
      const parts = [
        String(job.job_id ?? "job"),
        typeof job.mode === "string" ? job.mode : "",
        typeof job.state === "string" ? job.state : "",
        `owner=@${String(job.owner ?? "?")}`,
        `lifetime=${String(job.lifetime ?? "session")}`,
        typeof job.label === "string" && job.label ? `label=${job.label}` : "",
      ].filter((part) => part.length > 0);
      return parts.join(" ");
    }),
  );
}

const MAX_CHAT_LINES = 50;
const MAX_CHAT_BODY_CHARS = 200;

function notify(ctx: ExtensionCommandContext, text: string, level: "info" | "warning" = "info"): void {
  ctx.ui.notify(text, level);
}

export function registerRelayUi(pi: ExtensionAPI, controller: RelayController): { refreshFooter(): void } {
  let cachedKey: string | undefined;
  let cachedLines: readonly string[] | undefined;

  const currentState = (): { state: RelayUiState; workerHandles: string[] } => {
    const live = controller.listLiveAgents();
    const state: RelayUiState = {
      activeWorkers: live.length,
      workingWorkers: live.filter((a) => a.activity === "working").length,
      unreadTotal: controller.conversationStore?.getUnreadTotal(FOREGROUND_HANDLE) ?? 0,
      runningProcesses: controller.runningProcessCount,
      supervisionAuthorized: controller.processSupervisionAuthorized,
      supervisionActive: controller.processSupervisionActive,
    };
    return { state, workerHandles: live.map((a) => a.handle) };
  };

  const statusLines = (): readonly string[] => {
    const { state, workerHandles } = currentState();
    const key = JSON.stringify({ state, workerHandles });
    if (cachedKey === key && cachedLines !== undefined) {
      return cachedLines;
    }
    cachedKey = key;
    cachedLines = buildStatusLines(state, workerHandles);
    return cachedLines;
  };

  const refreshFooter = (): void => {
    const ctx = controller.contextSnapshot;
    if (!ctx || ctx.mode !== "tui") return;
    const { state } = currentState();
    ctx.ui.setStatus(RELAY_FOOTER_KEY, formatRelayFooterStatus(state));
  };

  registerRelayRenderers(pi);

  pi.registerCommand(RELAY_COMMAND, {
    description: "Relay status, chat, despawn, and process supervision state",
    handler: async (args, ctx) => {
      if (ctx.mode !== "tui") return;
      const [subcommandRaw, ...rest] = args
        .trim()
        .split(/\s+/)
        .filter((part) => part.length > 0);
      const subcommand = (subcommandRaw ?? "status").toLowerCase();
      const argument = rest.join(" ").trim();

      if (subcommand === "status") {
        notify(ctx, statusLines().join("\n"));
        return;
      }

      if (subcommand === "processes") {
        const state = currentState().state;
        if (!state.supervisionAuthorized) {
          notify(ctx, buildProcessesLines(state).join("\n"));
          return;
        }
        try {
          const jobs = await controller.listProcessJobs();
          notify(
            ctx,
            jobs.length === 0 ? buildProcessesLines(state).join("\n") : buildProcessJobLines(jobs).join("\n"),
          );
        } catch (error) {
          notify(ctx, error instanceof Error ? error.message : String(error), "warning");
        }
        return;
      }

      if (subcommand === "chat") {
        if (!argument) {
          notify(ctx, "Usage: /relay chat <conversation>", "warning");
          return;
        }
        const store = controller.conversationStore;
        if (!store) {
          notify(ctx, "Relay conversations are not available in this session.", "warning");
          return;
        }
        try {
          const inspected = store.inspectConversation(argument);
          const messages = inspected.messages;
          const shown = messages.slice(-MAX_CHAT_LINES);
          const lines: string[] = [
            `#${inspected.conversation} — ${messages.length} message${messages.length === 1 ? "" : "s"}` +
              (shown.length < messages.length ? ` (showing last ${shown.length})` : ""),
          ];
          for (const message of shown) {
            const body = message.body.replace(/\s+/g, " ").trim().slice(0, MAX_CHAT_BODY_CHARS);
            lines.push(`${message.id}. @${message.sender}: ${body}`);
          }
          notify(ctx, Object.freeze(lines).join("\n"));
        } catch (error) {
          notify(ctx, error instanceof Error ? error.message : String(error), "warning");
        }
        return;
      }

      if (subcommand === "despawn") {
        if (!argument) {
          notify(ctx, "Usage: /relay despawn <handle>", "warning");
          return;
        }
        try {
          const despawned = await controller.despawnWorker(argument);
          notify(ctx, `Despawned @${despawned.handle}.`);
        } catch (error) {
          notify(ctx, error instanceof Error ? error.message : String(error), "warning");
        }
        refreshFooter();
        return;
      }

      notify(
        ctx,
        `Unknown /relay subcommand "${subcommand}". Usage: /relay [status|chat <name>|despawn <handle>|processes]`,
        "warning",
      );
    },
  });

  return { refreshFooter };
}

function asUiRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function stringArg(input: Record<string, unknown>, key: string): string {
  const value = input[key];
  return typeof value === "string" ? value : "";
}

function handleArg(input: Record<string, unknown>, key: string): string {
  const raw = stringArg(input, key).replace(/^@+/, "");
  return raw ? `@${raw}` : "";
}

function truncateOneLine(text: string, maxChars: number): string {
  const compact = text.replace(/\s+/g, " ").trim();
  return compact.length > maxChars ? `${compact.slice(0, maxChars - 3)}...` : compact;
}

/** Frozen display lines for a relay nudge custom message. */
export function buildRelayNudgeLines(content: string): readonly string[] {
  return Object.freeze([content.replace(/^\[relay\]\s*/, "")]);
}

/** Frozen one-line summary of a relay tool call. */
export function buildRelayToolCallLines(toolName: string, args: unknown): readonly string[] {
  const input = asUiRecord(args);
  let line = toolName;
  if (toolName === "relay_spawn_agent") {
    line = `${toolName} ${handleArg(input, "slug")}`.trim();
  } else if (toolName === "relay_despawn_agent") {
    line = `${toolName} ${handleArg(input, "handle")}`.trim();
  } else if (toolName === "relay_send_message") {
    const toList = Array.isArray(input.to)
      ? input.to.map((entry) => `@${String(entry).replace(/^@+/, "")}`).join(", ")
      : "";
    const conversation = stringArg(input, "conversation").replace(/^#+/, "");
    line = `${toolName} ${toList || "peers"}${conversation ? ` (#${conversation})` : ""}`;
  } else if (toolName === "relay_read_messages") {
    line = `${toolName} #${stringArg(input, "conversation").replace(/^#+/, "")}`;
  } else if (toolName === "relay_get_agent_profile") {
    line = `${toolName} ${handleArg(input, "slug")}`.trim();
  } else if (toolName === "relay_read_action_log") {
    const handle = stringArg(input, "handle");
    const category = stringArg(input, "category");
    const parts = [handle ? `@${handle.replace(/^@+/, "")}` : "all", category].filter(Boolean);
    line = `${toolName} ${parts.join(" ")}`;
  } else if (typeof input.job_id === "string" && input.job_id) {
    line = `${toolName} ${input.job_id}`;
  }
  return Object.freeze([truncateOneLine(line, 160)]);
}

/** Frozen display lines for a relay tool result. */
export function buildRelayToolResultLines(
  toolName: string,
  resultText: string,
  details: unknown,
  expanded: boolean,
): readonly string[] {
  const payload = asUiRecord(details);
  if (toolName === "relay_spawn_agent") {
    const handle = typeof payload.handle === "string" ? `@${payload.handle}` : "";
    const meta = [payload.model, payload.thinking]
      .filter((v): v is string => typeof v === "string")
      .join(":");
    return Object.freeze([truncateOneLine(`Spawned ${handle}${meta ? ` [${meta}]` : ""}`, 160)]);
  }
  if (toolName === "relay_despawn_agent") {
    const handle = typeof payload.handle === "string" ? `@${payload.handle}` : "";
    return Object.freeze([truncateOneLine(`Despawned ${handle}`, 160)]);
  }
  if (toolName === "relay_send_message") {
    const conversation = typeof payload.conversation === "string" ? `#${payload.conversation}` : "";
    const delivered = Array.isArray(payload.delivered_to)
      ? payload.delivered_to.map((entry) => `@${String(entry)}`).join(", ")
      : "";
    return Object.freeze([truncateOneLine(`${conversation} ${delivered}`.trim() || resultText, 160)]);
  }
  if (toolName === "relay_read_messages" && Array.isArray(payload.messages)) {
    const messages = payload.messages as Record<string, unknown>[];
    if (messages.length === 0) return Object.freeze([truncateOneLine(resultText || "No messages.", 160)]);
    const shown = expanded ? messages : messages.slice(-4);
    const lines = shown.map((message) =>
      truncateOneLine(
        `@${String(message.from ?? "?")}: ${String(message.body ?? "")}`,
        expanded ? 1000 : 140,
      ),
    );
    if (!expanded && messages.length > shown.length) {
      lines.unshift(`... ${messages.length - shown.length} earlier`);
    }
    return Object.freeze(lines);
  }
  const rawLines = resultText.split("\n").filter((line) => line.length > 0);
  if (rawLines.length === 0) return Object.freeze(["ok"]);
  if (!expanded && rawLines.length > 5) {
    return Object.freeze([...rawLines.slice(0, 5), "..."]);
  }
  return Object.freeze(rawLines.map((line) => truncateOneLine(line, expanded ? 1000 : 200)));
}

/**
 * TUI renderers for relay nudge messages and relay_* tool calls/results.
 * Registration happens on activation (the UI module is lazy-loaded), so
 * dormant sessions never build these; rendering itself only occurs in
 * interactive TUI mode. Line builders return frozen arrays and the
 * underlying `Text` components cache their rendered lines per width.
 */
export function registerRelayRenderers(pi: ExtensionAPI): void {
  pi.registerMessageRenderer<RelayNudgeDetails>(RELAY_NUDGE_CUSTOM_TYPE, (message, _options, theme) => {
    const content =
      typeof message.content === "string"
        ? message.content
        : formatRelayNudgeText(
            (message.details?.conversations ?? []).map((item) => ({
              conversation: item.conversation,
              unreadCount: item.unreadCount,
              latestMessageId: item.latestMessageId,
              senders: item.senders,
            })),
          );
    const lines = buildRelayNudgeLines(content);
    return new Text(`${theme.fg("accent", theme.bold("relay"))} ${theme.fg("muted", lines[0] ?? "")}`, 0, 0);
  });

  pi.registerToolRenderer((toolName, next) => {
    if (!toolName.startsWith("relay_")) return next();
    return {
      renderCall(args, theme, context) {
        const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
        const lines = buildRelayToolCallLines(toolName, args);
        text.setText(theme.fg("toolTitle", theme.bold(lines[0] ?? toolName)));
        return text;
      },
      renderResult(result, options, theme, _context) {
        if (options.isPartial) {
          return new Text(theme.fg("warning", "Working..."), 0, 0);
        }
        const rawText = Array.isArray(result.content)
          ? result.content
              .filter((part) => part.type === "text")
              .map((part) => (part.type === "text" ? part.text : ""))
              .join("\n")
          : "";
        if (result.isError) {
          return new Text(theme.fg("error", rawText || "Tool error"), 0, 0);
        }
        const lines = buildRelayToolResultLines(toolName, rawText, result.details, options.expanded);
        return new Text(lines.join("\n"), 0, 0);
      },
    };
  });
}
