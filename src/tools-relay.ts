/**
 * Native `relay_*` coordination tools (roster, worker lifecycle seam,
 * Messenger, action log), registered through `pi.registerTool()` with
 * TypeBox schemas. Caller identity `{ handle, role }` always comes from
 * the lexical closure captured at registration — never from tool
 * arguments — so a worker cannot spoof another participant.
 *
 * Worker spawning itself lands with the in-process worker runtime; this
 * module depends on the injected {@link RelayWorkerHost} seam. The
 * coordinator controller supplies an honest unavailable host until that
 * runtime exists, so spawn/despawn fail explicitly instead of pretending.
 */
import { createRequire } from "node:module";
import type { AgentToolResult, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ActionLogStore } from "./action-log.js";
import { ConversationStoreError, type ConversationStore } from "./conversations.js";
import {
  type AgentSkillSummary,
  discoverAgentSkillSummaries,
  isCoordinatorAlias,
  resolveAgentResult,
  resolveHandle,
  scanRelayRoster,
} from "./roster.js";

export type RelayCallerRole = "coordinator" | "worker";

export type RelayCaller = {
  readonly handle: string;
  readonly role: RelayCallerRole;
};

export type RelayLiveAgent = {
  readonly handle: string;
  readonly role: RelayCallerRole;
  readonly activity: "idle" | "working";
  readonly sessionFile?: string;
};

export type RelaySpawnResult = {
  readonly handle: string;
  readonly sessionFile?: string;
  readonly model?: string;
  readonly thinking?: string;
};

export type RelayDespawnResult = {
  readonly handle: string;
  readonly stopped_agent_jobs: readonly string[];
  readonly transferred_session_jobs: readonly string[];
};

export type RelayWorkerHost = {
  spawnAgent(slug: string): Promise<RelaySpawnResult>;
  despawnAgent(handle: string): Promise<RelayDespawnResult>;
  listLiveAgents(): readonly RelayLiveAgent[];
};

export type RelayForegroundInfo = {
  readonly handle: string;
  readonly name: string;
  readonly role: string;
  readonly model?: string;
  readonly thinking?: string;
  readonly skills: readonly AgentSkillSummary[];
};

export type RelayMessageDeliveredInfo = {
  readonly sender: string;
  readonly recipients: readonly string[];
  readonly conversation: string;
  readonly messageId: number;
};

export type TypeboxType = typeof import("typebox").Type;

const localRequire = createRequire(import.meta.url);

/**
 * Use the host-injected TypeBox module passed from `index.ts` (so Pi-Bolt's
 * native ESM loader never tries to resolve `typebox` from disk when the
 * package omits it from `dependencies`), falling back to `createRequire` for
 * direct unit tests and standalone imports.
 */
export function resolveTypebox(provided?: TypeboxType): TypeboxType {
  if (provided !== undefined) return provided;
  return (localRequire("typebox") as { readonly Type: TypeboxType }).Type;
}

export type RelayToolsDeps = {
  readonly caller: RelayCaller;
  readonly foreground: RelayForegroundInfo;
  readonly conversations: ConversationStore;
  readonly actionLog: ActionLogStore;
  readonly workerHost: RelayWorkerHost;
  readonly typebox?: TypeboxType;
  readonly coordinatorActivity?: () => "idle" | "working";
  readonly onMessageDelivered?: (info: RelayMessageDeliveredInfo) => void;
};

const COORDINATOR_ONLY_ERROR = "Only the coordinator may spawn or despawn specialists.";

/** Coordination tool names workers must always keep, even under a persona tool allowlist. */
export const RELAY_COORDINATION_TOOL_NAMES: readonly string[] = [
  "relay_list_agents",
  "relay_get_agent_profile",
  "relay_list_live_agents",
  "relay_spawn_agent",
  "relay_despawn_agent",
  "relay_send_message",
  "relay_read_messages",
  "relay_list_conversations",
  "relay_read_action_log",
];

/** Process supervision tool names (registered under the same relay gate by tools-process). */
export const RELAY_PROCESS_TOOL_NAMES: readonly string[] = [
  "relay_launch_process",
  "relay_read_process",
  "relay_send_process_input",
  "relay_watch_process",
  "relay_manage_process",
];

/** Every relay_* tool name a worker may need; allowlists must retain these. */
export const ALL_RELAY_TOOL_NAMES: readonly string[] = [
  ...RELAY_COORDINATION_TOOL_NAMES,
  ...RELAY_PROCESS_TOOL_NAMES,
];

function ok(payload: Record<string, unknown>): AgentToolResult<Record<string, unknown>> {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    details: payload,
  };
}

function err(message: string): AgentToolResult<Record<string, unknown>> {
  const payload: Record<string, unknown> = { error: message };
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    details: payload,
    isError: true,
  };
}

/** Success result carrying a JSON payload for tools-relay and tools-process. */
export { err as relayToolError, ok as relayToolOk };

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function stripHandlePrefix(raw: string): string {
  return raw.trim().replace(/^@+/, "");
}

type RosterAgentView = {
  slug: string;
  name: string;
  role: string;
  status: "online" | "not_spawned";
  is_self: boolean;
  alias?: string;
  foreground?: boolean;
  model?: string;
  thinking?: string;
  skills: readonly AgentSkillSummary[];
};

function buildForegroundView(deps: RelayToolsDeps): RosterAgentView {
  const view: RosterAgentView = {
    slug: deps.foreground.handle,
    name: deps.foreground.name,
    role: deps.foreground.role,
    status: "online",
    is_self: deps.caller.handle === deps.foreground.handle,
    foreground: true,
    skills: deps.foreground.skills,
  };
  if (!view.is_self) view.alias = `@${deps.foreground.handle}`;
  return {
    ...view,
    ...(deps.foreground.model !== undefined ? { model: deps.foreground.model } : {}),
    ...(deps.foreground.thinking !== undefined ? { thinking: deps.foreground.thinking } : {}),
  };
}

function liveHandleSet(deps: RelayToolsDeps): Set<string> {
  return new Set(deps.workerHost.listLiveAgents().map((agent) => agent.handle));
}

function isOnline(deps: RelayToolsDeps, handle: string): boolean {
  return handle === deps.foreground.handle || liveHandleSet(deps).has(handle);
}

/**
 * Register the nine relay coordination tools for one bound caller
 * (coordinator foreground or a spawned worker).
 */
export function registerRelayTools(pi: ExtensionAPI, deps: RelayToolsDeps): void {
  const Type = resolveTypebox(deps.typebox);
  const isCoordinator = (): boolean =>
    deps.caller.role === "coordinator" && deps.caller.handle === deps.foreground.handle;

  pi.registerTool({
    name: "relay_list_agents",
    label: "Relay List Agents",
    description:
      "List the foreground coordinator and every valid ./.agents/ specialist with public metadata (name, role, model, thinking, skills) and live status. Never returns private persona bodies. Includes diagnostics for personas with invalid frontmatter.",
    parameters: Type.Object({}, { additionalProperties: false }),
    annotations: { readOnlyHint: true },
    async execute(_toolCallId, _params, _signal, _onUpdate, ctx: ExtensionContext) {
      const scan = scanRelayRoster(ctx.cwd);
      const live = liveHandleSet(deps);
      const agents: RosterAgentView[] = [
        buildForegroundView(deps),
        ...scan.agents.map((agent) => ({
          slug: agent.slug,
          name: agent.name,
          role: agent.role,
          status: (live.has(agent.slug) ? "online" : "not_spawned") as "online" | "not_spawned",
          is_self: deps.caller.handle === agent.slug,
          ...(agent.metadata.model !== undefined ? { model: agent.metadata.model } : {}),
          ...(agent.metadata.thinking !== undefined ? { thinking: agent.metadata.thinking } : {}),
          skills: agent.skills,
        })),
      ];
      return ok({ agents, diagnostics: scan.diagnostics });
    },
  });

  pi.registerTool({
    name: "relay_get_agent_profile",
    label: "Relay Get Agent Profile",
    description:
      "Read one specialist's public profile (role, metadata, skill summaries, live status) without exposing its private AGENTS.md body. Slugs 'main' and 'lead' resolve to the foreground coordinator.",
    parameters: Type.Object(
      { slug: Type.String({ minLength: 1, description: "Specialist slug, with or without a leading '@'" }) },
      { additionalProperties: false },
    ),
    annotations: { readOnlyHint: true },
    async execute(_toolCallId, params, _signal, _onUpdate, ctx: ExtensionContext) {
      const slug = stripHandlePrefix(params.slug);
      const foregroundHandle = resolveHandle(deps.foreground.handle, slug);
      if (foregroundHandle === deps.foreground.handle && isCoordinatorAlias(slug)) {
        return ok({
          slug: deps.foreground.handle,
          name: deps.foreground.name,
          role: deps.foreground.role,
          status: "online",
          is_self: deps.caller.handle === deps.foreground.handle,
          foreground: true,
          ...(deps.foreground.model !== undefined ? { model: deps.foreground.model } : {}),
          ...(deps.foreground.thinking !== undefined ? { thinking: deps.foreground.thinking } : {}),
          skills: deps.foreground.skills,
        });
      }
      const resolved = resolveAgentResult(ctx.cwd, slug);
      if (!resolved.ok) {
        return err(resolved.errors.join("; "));
      }
      const live = liveHandleSet(deps);
      const persona = resolved.persona;
      return ok({
        slug: persona.slug,
        name: persona.name,
        role: persona.role,
        status: live.has(persona.slug) ? "online" : "not_spawned",
        is_self: deps.caller.handle === persona.slug,
        ...(persona.metadata.model !== undefined ? { model: persona.metadata.model } : {}),
        ...(persona.metadata.thinking !== undefined ? { thinking: persona.metadata.thinking } : {}),
        ...(persona.metadata.excludeExtensions !== undefined
          ? { excludeExtensions: persona.metadata.excludeExtensions }
          : {}),
        ...(persona.metadata.tools !== undefined ? { tools: persona.metadata.tools } : {}),
        skills: discoverAgentSkillSummaries(persona.skillsDir),
      });
    },
  });

  pi.registerTool({
    name: "relay_list_live_agents",
    label: "Relay List Live Agents",
    description:
      "List currently live participants: the foreground coordinator and every spawned worker with idle/working activity and linked session file when available.",
    parameters: Type.Object({}, { additionalProperties: false }),
    annotations: { readOnlyHint: true },
    async execute(_toolCallId, _params, _signal, _onUpdate, ctx: ExtensionContext) {
      const sessionFile = ctx.sessionManager.getSessionFile?.();
      const agents: RelayLiveAgent[] = [
        {
          handle: deps.foreground.handle,
          role: "coordinator",
          activity: deps.coordinatorActivity?.() ?? "idle",
          ...(sessionFile !== undefined ? { sessionFile } : {}),
        },
        ...deps.workerHost.listLiveAgents(),
      ];
      return ok({ agents });
    },
  });

  pi.registerTool({
    name: "relay_spawn_agent",
    label: "Relay Spawn Agent",
    description:
      "Spawn a specialist worker for a valid ./.agents/<slug>/ persona. Coordinator only. Fails cleanly for reserved slugs (main, lead, skills), unknown or invalid personas, and specialists that are already online.",
    parameters: Type.Object(
      { slug: Type.String({ minLength: 1, description: "Specialist slug to spawn" }) },
      { additionalProperties: false },
    ),
    executionMode: "sequential",
    async execute(_toolCallId, params, _signal, _onUpdate, ctx: ExtensionContext) {
      if (!isCoordinator()) {
        return err(COORDINATOR_ONLY_ERROR);
      }
      const resolved = resolveAgentResult(ctx.cwd, params.slug);
      if (!resolved.ok) {
        return err(resolved.errors.join("; "));
      }
      const slug = resolved.persona.slug;
      if (liveHandleSet(deps).has(slug)) {
        return err(`@${slug} is already online; refusing to spawn a duplicate worker.`);
      }
      try {
        const spawned = await deps.workerHost.spawnAgent(slug);
        deps.actionLog.recordWorker({ agent: spawned.handle, action: "online" });
        return ok({
          handle: spawned.handle,
          status: "online",
          ...(spawned.sessionFile !== undefined ? { sessionFile: spawned.sessionFile } : {}),
          ...(spawned.model !== undefined ? { model: spawned.model } : {}),
          ...(spawned.thinking !== undefined ? { thinking: spawned.thinking } : {}),
        });
      } catch (error) {
        return err(errorMessage(error));
      }
    },
  });

  pi.registerTool({
    name: "relay_despawn_agent",
    label: "Relay Despawn Agent",
    description:
      "Despawn a running specialist worker. Coordinator only. Session-scoped processes survive under the coordinator; agent-scoped processes are stopped. The foreground coordinator cannot be despawned.",
    parameters: Type.Object(
      { handle: Type.String({ minLength: 1, description: "Handle of the online worker to despawn" }) },
      { additionalProperties: false },
    ),
    executionMode: "sequential",
    async execute(_toolCallId, params, _signal, _onUpdate, _ctx: ExtensionContext) {
      if (!isCoordinator()) {
        return err(COORDINATOR_ONLY_ERROR);
      }
      const handle = stripHandlePrefix(params.handle);
      if (isCoordinatorAlias(handle)) {
        return err("The foreground coordinator cannot be despawned.");
      }
      if (!liveHandleSet(deps).has(handle)) {
        return err(`@${handle} is not online; nothing to despawn.`);
      }
      try {
        const despawned = await deps.workerHost.despawnAgent(handle);
        deps.actionLog.recordWorker({ agent: despawned.handle, action: "despawned" });
        return ok({
          handle: despawned.handle,
          status: "despawned",
          stopped_agent_jobs: [...despawned.stopped_agent_jobs],
          transferred_session_jobs: [...despawned.transferred_session_jobs],
        });
      } catch (error) {
        return err(errorMessage(error));
      }
    },
  });

  pi.registerTool({
    name: "relay_send_message",
    label: "Relay Send Message",
    description:
      "Send an async message to one or more online participants in one conversation. The sender is always your bound session identity. '@main'/'@lead' address the foreground coordinator. Recipients must be spawned first; unknown or offline recipients fail with an actionable error. The recipient is woken automatically — end your turn and wait instead of polling.",
    parameters: Type.Object(
      {
        conversation: Type.Optional(
          Type.String({ description: "Conversation topic; derived from participants when omitted" }),
        ),
        to: Type.Array(Type.String({ minLength: 1 }), {
          minItems: 1,
          description: "Recipient handles (online specialists or @lead/@main)",
        }),
        body: Type.String({ minLength: 1, description: "Message body" }),
      },
      { additionalProperties: false },
    ),
    executionMode: "sequential",
    async execute(_toolCallId, params, _signal, _onUpdate, _ctx: ExtensionContext) {
      const recipients = [
        ...new Set(params.to.map((h) => deps.conversations.resolveHandle(h)).filter((h) => h.length > 0)),
      ].filter((h) => h !== deps.caller.handle);
      if (recipients.length === 0) {
        return err("At least one recipient handle other than yourself is required.");
      }
      for (const recipient of recipients) {
        if (!isOnline(deps, recipient)) {
          return err(
            `@${recipient} is not online; spawn it first with relay_spawn_agent before messaging it.`,
          );
        }
      }
      try {
        const sent = deps.conversations.sendMessage({
          sender: deps.caller.handle,
          to: recipients,
          body: params.body,
          ...(params.conversation !== undefined ? { topic: params.conversation } : {}),
        });
        deps.onMessageDelivered?.({
          sender: deps.caller.handle,
          recipients,
          conversation: sent.conversation,
          messageId: sent.message.id,
        });
        return ok({
          conversation: sent.conversation,
          message_id: sent.message.id,
          participants: [...sent.participants],
          delivered_to: recipients,
        });
      } catch (error) {
        if (error instanceof ConversationStoreError) {
          return err(error.message);
        }
        return err(errorMessage(error));
      }
    },
  });

  pi.registerTool({
    name: "relay_read_messages",
    label: "Relay Read Messages",
    description:
      "Read paginated messages from one conversation you participate in, advancing only your own read cursor. Use unread_only to continue from your cursor; follow has_more/next_after_id to paginate. Non-participants cannot read a conversation.",
    parameters: Type.Object(
      {
        conversation: Type.String({ minLength: 1, description: "Conversation name" }),
        unread_only: Type.Optional(Type.Boolean({ description: "Only messages past your read cursor" })),
        after_id: Type.Optional(
          Type.Integer({ minimum: 0, description: "Return messages with id greater than this" }),
        ),
        limit: Type.Optional(
          Type.Integer({ minimum: 1, maximum: 100, description: "Page size (default 20, max 100)" }),
        ),
      },
      { additionalProperties: false },
    ),
    annotations: { readOnlyHint: true },
    async execute(_toolCallId, params, _signal, _onUpdate, _ctx: ExtensionContext) {
      try {
        const result = deps.conversations.readConversation(deps.caller.handle, params.conversation, {
          ...(params.after_id !== undefined ? { afterId: params.after_id } : {}),
          ...(params.limit !== undefined ? { limit: params.limit } : {}),
          ...(params.unread_only !== undefined ? { unreadOnly: params.unread_only } : {}),
        });
        return ok({
          conversation: result.conversation,
          messages: result.messages.map((m) => ({
            id: m.id,
            from: m.sender,
            body: m.body,
            timestamp: m.timestamp,
          })),
          has_more: result.hasMore,
          ...(result.hasMore ? { next_after_id: result.nextAfterId } : {}),
        });
      } catch (error) {
        if (error instanceof ConversationStoreError) {
          return err(error.message);
        }
        return err(errorMessage(error));
      }
    },
  });

  pi.registerTool({
    name: "relay_list_conversations",
    label: "Relay List Conversations",
    description:
      "List only the conversations you participate in, with participants, latest message id, and your unread count per conversation. Never advances any cursor.",
    parameters: Type.Object({}, { additionalProperties: false }),
    annotations: { readOnlyHint: true },
    async execute(_toolCallId, _params, _signal, _onUpdate, _ctx: ExtensionContext) {
      const conversations = deps.conversations.listConversations(deps.caller.handle).map((c) => ({
        name: c.conversation,
        participants: [...c.participants],
        latest_message_id: c.messageCount,
        unread_count: c.unreadCount,
      }));
      return ok({ conversations });
    },
  });

  pi.registerTool({
    name: "relay_read_action_log",
    label: "Relay Read Action Log",
    description:
      "Read bounded, paginated entries from this session's in-memory action log (tool executions, worker lifecycle, messages, process outcomes). Filter by handle (accepts @handle and main/lead aliases) and category (tool, worker, message, process); paginate forward with after_seq (default limit 50, max 200).",
    parameters: Type.Object(
      {
        handle: Type.Optional(Type.String({ description: "Only entries for this agent handle" })),
        category: Type.Optional(
          Type.Union(
            [Type.Literal("tool"), Type.Literal("worker"), Type.Literal("message"), Type.Literal("process")],
            {
              description: "Only entries of this category",
            },
          ),
        ),
        after_seq: Type.Optional(
          Type.Integer({ minimum: 0, description: "Return entries with seq greater than this" }),
        ),
        limit: Type.Optional(
          Type.Integer({ minimum: 1, maximum: 200, description: "Page size (default 50, max 200)" }),
        ),
      },
      { additionalProperties: false },
    ),
    annotations: { readOnlyHint: true },
    async execute(_toolCallId, params, _signal, _onUpdate, _ctx: ExtensionContext) {
      const result = deps.actionLog.query({
        ...(params.handle !== undefined
          ? { handle: deps.conversations.resolveHandle(stripHandlePrefix(params.handle)) }
          : {}),
        ...(params.category !== undefined ? { category: params.category } : {}),
        ...(params.after_seq !== undefined ? { afterSeq: params.after_seq } : {}),
        ...(params.limit !== undefined ? { limit: params.limit } : {}),
      });
      return ok({
        entries: result.entries.map((entry) => ({ ...entry })),
        has_more: result.hasMore,
        ...(result.nextAfterSeq !== undefined ? { next_after_seq: result.nextAfterSeq } : {}),
        truncated: result.truncated,
      });
    },
  });
}
