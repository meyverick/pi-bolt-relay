/**
 * Relay session controller: owns the activation lifecycle for one
 * foreground session — `--relay` gating, trust-gated reconciliation,
 * coordinator persona resolution, context stacking, wakeup wiring, and
 * native tool registration. This module is loaded lazily by the
 * entrypoint only when a session actually activates relay mode, so
 * dormant sessions never pay for it.
 *
 * Workers run through the real {@link WorkerManager} (in-process
 * `createAgentSession` sessions) unless a test injects a host or SDK
 * bundle. Process supervision is armed here only for an explicit
 * `--relay` start in a trusted project; the sidecar itself spawns lazily
 * on the first process launch.
 */
import type {
  BeforeAgentStartEvent,
  BeforeAgentStartEventResult,
  ExtensionAPI,
  ExtensionContext,
  ResourcesDiscoverResult,
  SessionBoundaryDraft,
  SessionStartEvent,
  ToolExecutionEndEvent,
  ToolExecutionStartEvent,
} from "@earendil-works/pi-coding-agent";
import { ActionLogStore } from "./action-log.js";
import { ConversationStore } from "./conversations.js";
import { LEAD_PERSONA_TEXT, LEAD_SKILL_FILES, RELAY_AGENTS_TEXT } from "./embedded-resources.generated.js";
import { parseAndValidateAgentFrontmatter, parseSkillFrontmatterSummary } from "./frontmatter.js";
import {
  reconcileRelayResources,
  RELAY_INSTRUCTIONS_FILE,
  RELAY_INSTRUCTIONS_LABEL,
  resolveProjectRoot,
} from "./reconcile.js";
import {
  type AgentPersona,
  type AgentSkillSummary,
  FOREGROUND_HANDLE,
  resolveProjectLeadSkills,
} from "./roster.js";
import { resolvePackagedLeadSkillsDir } from "./package-root.js";
import { RELAY_FLAG, RELAY_PERSONA_ENTRY_TYPE, readRememberedPersonaSlug } from "./index.js";
import {
  type RelayDespawnResult,
  type RelayWorkerHost,
  type TypeboxType,
  registerRelayTools,
} from "./tools-relay.js";
import { type RelayWorkerBundle, WorkerManager } from "./workers.js";
import { ProcessPolicy, type PendingProcessEvent } from "./process-policy.js";
import { SidecarClient } from "./sidecar-client.js";
import { registerProcessTools } from "./tools-process.js";
import { RELAY_NUDGE_CUSTOM_TYPE, WakeupCoordinator } from "./wakeups.js";
import { lstatSync, realpathSync } from "node:fs";
import { join, resolve, sep } from "node:path";

export const PACKAGED_LEAD_LABEL = "pi-bolt-relay:personas/lead/AGENTS.md";

export type RelayControllerDeps = {
  readonly env?: NodeJS.ProcessEnv;
  /** Test seam: replace the whole worker host. Defaults to the real WorkerManager. */
  readonly workerHost?: RelayWorkerHost;
  /** Test seam: prebuilt shared SDK bundle for the real WorkerManager. */
  readonly workerBundle?: RelayWorkerBundle;
  /** Test seam: prebuilt sidecar client (binary chosen by the caller). */
  readonly sidecarClient?: SidecarClient;
  /** Host-provided TypeBox `Type` builder injected from `index.ts`. */
  readonly typebox?: TypeboxType;
  /** Test seam: override the packaged `resources/personas/lead/skills` directory. */
  readonly packagedLeadSkillsDir?: string;
  readonly onStateChange?: () => void;
  readonly writeStderr?: (text: string) => void;
};

type ResolvedLeadSkills = {
  readonly packagedDir?: string;
  readonly projectSkillsDir?: string;
  readonly userPaths: readonly string[];
};

/** Foreground info with mutable skills: replaced from Pi's loaded skills at before_agent_start. */
type MutableForegroundInfo = {
  handle: string;
  name: string;
  role: string;
  model?: string;
  thinking?: string;
  skills: AgentSkillSummary[];
};

function canonicalLeadPath(path: string): string {
  let canonical = path;
  try {
    canonical = typeof realpathSync.native === "function" ? realpathSync.native(path) : realpathSync(path);
  } catch {
    canonical = resolve(path);
  }
  return process.platform === "win32" ? canonical.toLowerCase() : canonical;
}

function isUnderLeadRoot(root: string, filePath: string): boolean {
  const canonicalRoot = canonicalLeadPath(root);
  const canonicalFile = canonicalLeadPath(filePath);
  if (canonicalFile === canonicalRoot || canonicalFile.startsWith(`${canonicalRoot}${sep}`)) return true;
  // Also accept the path as Pi reports it (unresolved): a skill linked
  // INTO the lead folder from elsewhere inside .agents/ loads in Pi
  // under its contributed lexical path. Escaping links stay refused
  // at contribution time, so they never reach the loaded set.
  const lexical = (p: string): string => {
    const resolvedPath = resolve(p).split("/").join(sep);
    return process.platform === "win32" ? resolvedPath.toLowerCase() : resolvedPath;
  };
  const lexicalRoot = lexical(root);
  const lexicalFile = lexical(filePath);
  return lexicalFile === lexicalRoot || lexicalFile.startsWith(`${lexicalRoot}${sep}`);
}

function loadPackagedLeadPersona(): AgentPersona | undefined {
  const parsed = parseAndValidateAgentFrontmatter(LEAD_PERSONA_TEXT);
  if (!parsed.ok) return undefined;
  return {
    slug: FOREGROUND_HANDLE,
    name: parsed.frontmatter.name,
    role: parsed.frontmatter.description,
    metadata: parsed.frontmatter.metadata,
    agentsFile: PACKAGED_LEAD_LABEL,
    body: parsed.body,
  };
}

function embeddedLeadSkillSummaries(): AgentSkillSummary[] {
  const summaries: AgentSkillSummary[] = [];
  for (const [rel, content] of Object.entries(LEAD_SKILL_FILES)) {
    if (!/^[^/]+\/SKILL\.md$/u.test(rel)) continue;
    const parsed = parseSkillFrontmatterSummary(content);
    if (!parsed.description) continue;
    const fallbackName = rel.slice(0, rel.indexOf("/"));
    summaries.push({ name: parsed.name ?? fallbackName, description: parsed.description });
  }
  return summaries.sort((a, b) => a.name.localeCompare(b.name));
}

export class RelayController {
  private readonly pi: ExtensionAPI;
  private readonly env: NodeJS.ProcessEnv;
  private readonly deps: RelayControllerDeps;
  private readonly writeStderr: (text: string) => void;

  private activeFlag = false;
  private processSupervisionAuthorizedFlag = false;
  private conversations: ConversationStore | undefined;
  private actionLog: ActionLogStore | undefined;
  private wakeups: WakeupCoordinator | undefined;
  private workers: WorkerManager | undefined;
  private workerHostRef: RelayWorkerHost | undefined;
  private sidecarClient: SidecarClient | undefined;
  private processPolicy: ProcessPolicy | undefined;
  private persona: AgentPersona | undefined;
  private leadSkills: ResolvedLeadSkills | undefined;
  private foregroundInfo: MutableForegroundInfo | undefined;
  private lastCtx: ExtensionContext | undefined;
  private activity: "idle" | "working" = "idle";

  constructor(pi: ExtensionAPI, deps: RelayControllerDeps = {}) {
    this.pi = pi;
    this.deps = deps;
    this.env = deps.env ?? process.env;
    this.writeStderr = deps.writeStderr ?? ((text) => process.stderr.write(text));
  }

  private emitStateChange(): void {
    this.deps.onStateChange?.();
  }

  get isActive(): boolean {
    return this.activeFlag;
  }

  /** True only for an explicit `--relay` start in a trusted project (process-tools gate). */
  get processSupervisionAuthorized(): boolean {
    return this.processSupervisionAuthorizedFlag;
  }

  /**
   * Whether process supervision is armed for this session (explicit
   * `--relay` + trusted): the policy exists and process tools are
   * registered. The sidecar itself still spawns lazily on first launch.
   */
  get processSupervisionActive(): boolean {
    return this.processPolicy !== undefined;
  }

  get processPolicyRef(): ProcessPolicy | undefined {
    return this.processPolicy;
  }

  /** Running + stopping supervised jobs, for the `/relay` footer. */
  get runningProcessCount(): number {
    return this.processPolicy?.runningProcessCount() ?? 0;
  }

  async listProcessJobs(): Promise<Record<string, unknown>[]> {
    if (!this.processPolicy) return [];
    return this.processPolicy.listJobs();
  }

  private isLiveParticipant(handle: string): boolean {
    if (handle === FOREGROUND_HANDLE) return true;
    return this.workerHostRef?.listLiveAgents().some((agent) => agent.handle === handle) ?? false;
  }

  private routeProcessEvent(item: PendingProcessEvent): void {
    this.emitStateChange();
    const external = {
      id: item.id,
      content: item.text,
      details: item.details,
      onDelivered: (id: string) => this.processPolicy?.ackPending(item.agent, id),
    };
    if (item.agent === FOREGROUND_HANDLE) {
      const isIdle = this.lastCtx ? this.lastCtx.isIdle() : true;
      this.wakeups?.enqueueExternal(external, { isIdle });
      return;
    }
    this.workers?.enqueueExternalFor(item.agent, external);
  }

  /** Latest bound coordinator context, for footer/UI refresh outside event handlers. */
  get contextSnapshot(): ExtensionContext | undefined {
    return this.lastCtx;
  }

  listLiveAgents(): readonly import("./tools-relay.js").RelayLiveAgent[] {
    return this.workerHostRef?.listLiveAgents() ?? [];
  }

  /** Despawn a worker by handle (used by `/relay despawn`); records the lifecycle action. */
  async despawnWorker(rawHandle: string): Promise<RelayDespawnResult> {
    const handle = rawHandle.trim().replace(/^@+/, "");
    if (handle === FOREGROUND_HANDLE || handle === "main") {
      throw new Error("The foreground coordinator cannot be despawned.");
    }
    const host = this.workerHostRef;
    if (!this.activeFlag || !host) {
      throw new Error("Relay coordination is not active in this session.");
    }
    if (!host.listLiveAgents().some((agent) => agent.handle === handle)) {
      throw new Error(`@${handle} is not online; nothing to despawn.`);
    }
    const despawned = await host.despawnAgent(handle);
    this.actionLog?.recordWorker({ agent: despawned.handle, action: "despawned" });
    this.emitStateChange();
    return despawned;
  }

  get foregroundHandle(): string {
    return FOREGROUND_HANDLE;
  }

  get conversationStore(): ConversationStore | undefined {
    return this.conversations;
  }

  get actionLogStore(): ActionLogStore | undefined {
    return this.actionLog;
  }

  /**
   * Activate relay mode when the session started with `--relay` or
   * carries a remembered relay persona. Returns false (and registers
   * nothing) for ordinary dormant sessions.
   */
  async activate(ctx: ExtensionContext, _reason?: SessionStartEvent["reason"]): Promise<boolean> {
    if (this.activeFlag) return true;
    this.lastCtx = ctx;

    let explicit = false;
    try {
      explicit = this.pi.getFlag(RELAY_FLAG) === true;
    } catch {
      explicit = false;
    }

    const branchEntries = ctx.sessionManager.getBranch?.() as
      | readonly { readonly type?: unknown; readonly customType?: unknown; readonly data?: unknown }[]
      | undefined;
    const remembered = readRememberedPersonaSlug(branchEntries);

    if (!explicit && !remembered) {
      this.lastCtx = undefined;
      return false;
    }
    if (remembered !== undefined && remembered !== FOREGROUND_HANDLE) {
      this.warn(
        ctx,
        `Persisted relay persona "@${remembered}" is unavailable; running without relay coordination.`,
      );
      this.lastCtx = undefined;
      return false;
    }

    const trusted = ctx.isProjectTrusted();

    if (trusted) {
      try {
        reconcileRelayResources({
          cwd: ctx.cwd,
          trusted: true,
          relayAgentsText: RELAY_AGENTS_TEXT,
          leadSkillFiles: LEAD_SKILL_FILES,
          warn: (message) => this.warn(ctx, message),
        });
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        this.warn(ctx, `Project cleanup of old relay copies failed: ${detail}`);
      }
    }

    const persona = this.resolveCoordinatorPersona(ctx, trusted);
    if (!persona) {
      this.lastCtx = undefined;
      return false;
    }
    this.persona = persona;

    if (explicit) {
      this.recordPersonaSlug(ctx);
    } else {
      this.warn(
        ctx,
        "Relay coordination restored from a remembered lead persona. Background process supervision requires an explicit --relay start.",
      );
    }

    this.processSupervisionAuthorizedFlag = explicit && trusted;
    this.conversations = new ConversationStore(FOREGROUND_HANDLE);
    this.actionLog = new ActionLogStore();
    this.wakeups = new WakeupCoordinator({
      conversations: this.conversations,
      selfHandle: FOREGROUND_HANDLE,
      env: this.env,
      enqueueIdleWake: (content, details) => {
        this.pi.sendMessage(
          { customType: RELAY_NUDGE_CUSTOM_TYPE, content, display: true, details },
          { triggerTurn: true, deliverAs: "followUp" },
        );
      },
      onWakeupCapReached: () => {
        const currentCtx = this.lastCtx;
        if (currentCtx?.hasUI && currentCtx.mode === "tui") {
          currentCtx.ui.notify(
            "Autonomous relay wakeup cap reached. Send a prompt to resume automatic wakeups.",
            "warning",
          );
        }
      },
      onBusyMessage: (items) => {
        const currentCtx = this.lastCtx;
        if (currentCtx?.hasUI && currentCtx.mode === "tui") {
          for (const item of items) {
            currentCtx.ui.notify(
              `New message in #${item.conversation} from ${item.senders.map((s) => `@${s}`).join(", ")}`,
              "info",
            );
          }
        }
      },
    });

    this.leadSkills = this.resolveLeadSkills(ctx, trusted);
    // Preliminary summaries are the packaged subset; at the first
    // before_agent_start they are replaced by the skills Pi actually
    // loaded for this session (see updateLeadSkillSummaries).
    const foreground: MutableForegroundInfo = {
      handle: FOREGROUND_HANDLE,
      name: persona.name,
      role: persona.role,
      ...(persona.metadata.model !== undefined ? { model: persona.metadata.model } : {}),
      ...(persona.metadata.thinking !== undefined ? { thinking: persona.metadata.thinking } : {}),
      skills: embeddedLeadSkillSummaries(),
    };
    this.foregroundInfo = foreground;

    // Process supervision is armed only on an explicit --relay start in a
    // trusted project. The sidecar itself stays lazy (first launch spawns
    // it); resumed/untrusted sessions get no policy and no process tools.
    if (this.processSupervisionAuthorizedFlag) {
      this.sidecarClient =
        this.deps.sidecarClient ??
        new SidecarClient({
          env: this.env,
          onCrash: (error) => {
            this.writeStderr(`pi-bolt-relay: supervisor crashed: ${error.message}\n`);
          },
        });
      this.processPolicy = new ProcessPolicy({
        client: this.sidecarClient,
        foregroundHandle: FOREGROUND_HANDLE,
        isAuthorized: () =>
          this.processSupervisionAuthorizedFlag && (this.lastCtx?.isProjectTrusted() ?? false),
        isLiveParticipant: (handle) => this.isLiveParticipant(handle),
        onProcessEvent: (item) => this.routeProcessEvent(item),
        onStateChange: () => this.emitStateChange(),
      });
    }

    if (this.deps.workerHost) {
      this.workerHostRef = this.deps.workerHost;
    } else {
      this.workers = new WorkerManager({
        getContext: () => this.lastCtx,
        conversations: this.conversations,
        actionLog: this.actionLog,
        foreground,
        onMessageDelivered: (info) => this.handleMessageDelivered(info),
        onStateChange: () => this.emitStateChange(),
        coordinatorActivity: () => this.activity,
        ...(this.processPolicy
          ? {
              processPolicy: this.processPolicy,
              processGateOpen: () =>
                this.processSupervisionAuthorizedFlag && (this.lastCtx?.isProjectTrusted() ?? false),
              onWorkerGone: (handle: string) =>
                this.processPolicy?.handleWorkerGone(handle) ??
                Promise.resolve({ stopped_agent_jobs: [], transferred_session_jobs: [] }),
            }
          : {}),
        ...(this.deps.workerBundle !== undefined ? { bundle: this.deps.workerBundle } : {}),
        ...(this.deps.typebox !== undefined ? { typebox: this.deps.typebox } : {}),
        env: this.env,
        writeStderr: this.writeStderr,
      });
      this.workerHostRef = this.workers;
    }
    const baseHost = this.workerHostRef;
    const wrappedHost: RelayWorkerHost = {
      spawnAgent: async (slug) => {
        const spawned = await baseHost.spawnAgent(slug);
        this.emitStateChange();
        return spawned;
      },
      despawnAgent: async (handle) => {
        const despawned = await baseHost.despawnAgent(handle);
        this.emitStateChange();
        return despawned;
      },
      listLiveAgents: () => baseHost.listLiveAgents(),
    };

    registerRelayTools(this.pi, {
      caller: { handle: FOREGROUND_HANDLE, role: "coordinator" },
      foreground,
      conversations: this.conversations,
      actionLog: this.actionLog,
      workerHost: wrappedHost,
      ...(this.deps.typebox !== undefined ? { typebox: this.deps.typebox } : {}),
      coordinatorActivity: () => this.activity,
      onMessageDelivered: (info) => this.handleMessageDelivered(info),
    });

    if (this.processPolicy) {
      registerProcessTools(this.pi, {
        caller: { handle: FOREGROUND_HANDLE, role: "coordinator" },
        policy: this.processPolicy,
        foregroundHandle: FOREGROUND_HANDLE,
        isLiveParticipant: (handle) => this.isLiveParticipant(handle),
        ...(this.deps.typebox !== undefined ? { typebox: this.deps.typebox } : {}),
      });
    }

    this.activeFlag = true;
    this.emitStateChange();
    return true;
  }

  private handleMessageDelivered(info: {
    readonly sender: string;
    readonly recipients: readonly string[];
    readonly conversation: string;
    readonly messageId: number;
  }): void {
    if (!this.activeFlag || !this.actionLog || !this.wakeups) return;
    this.actionLog.recordMessage({
      sender: info.sender,
      recipients: info.recipients,
      conversation: info.conversation,
      messageId: info.messageId,
    });
    if (info.recipients.includes(FOREGROUND_HANDLE)) {
      const ctx = this.lastCtx;
      const isIdle = ctx ? ctx.isIdle() : true;
      this.wakeups.handleNewMessage({ isIdle });
    }
    this.workers?.handleMessageDelivered(info);
    this.emitStateChange();
  }

  private resolveCoordinatorPersona(ctx: ExtensionContext, trusted: boolean): AgentPersona | undefined {
    const packaged = loadPackagedLeadPersona();
    if (!packaged) {
      this.failStartup(ctx, "pi-bolt-relay: packaged lead persona is unavailable.\n");
      return undefined;
    }
    if (trusted) {
      const projectPersonaPath = join(resolveProjectRoot(ctx.cwd), ".agents", FOREGROUND_HANDLE, "AGENTS.md");
      let present = true;
      try {
        lstatSync(projectPersonaPath);
      } catch {
        present = false;
      }
      if (present) {
        this.warn(
          ctx,
          `Project lead persona at ${projectPersonaPath} is ignored; the packaged lead persona is used instead.`,
        );
      }
    }
    return packaged;
  }

  private failStartup(ctx: ExtensionContext, message: string): void {
    this.writeStderr(message);
    process.exitCode = 1;
    ctx.shutdown?.();
  }

  private warn(ctx: ExtensionContext, message: string): void {
    if (ctx.hasUI) {
      ctx.ui.notify?.(message, "warning");
    } else {
      this.writeStderr(`pi-bolt-relay: ${message}\n`);
    }
  }

  private recordPersonaSlug(ctx: ExtensionContext): void {
    try {
      const sessionFile = ctx.sessionManager.getSessionFile?.();
      if (!sessionFile) return;
      const branchEntries = ctx.sessionManager.getBranch?.() as
        | readonly { readonly type?: unknown; readonly customType?: unknown; readonly data?: unknown }[]
        | undefined;
      if (readRememberedPersonaSlug(branchEntries) === FOREGROUND_HANDLE) return;
      this.pi.appendEntry(RELAY_PERSONA_ENTRY_TYPE, { slug: FOREGROUND_HANDLE });
    } catch {
      // Best-effort session memory; a failed record must not fail the launch.
    }
  }

  private resolveLeadSkills(ctx: ExtensionContext, trusted: boolean): ResolvedLeadSkills {
    const packagedDir = this.deps.packagedLeadSkillsDir ?? resolvePackagedLeadSkillsDir();
    let userPaths: readonly string[] = [];
    let projectSkillsDir: string | undefined;
    if (trusted) {
      const resolved = resolveProjectLeadSkills(ctx.cwd, {
        warn: (message) => this.warn(ctx, message),
      });
      userPaths = resolved.paths;
      projectSkillsDir = resolved.skillsDir;
    }
    return {
      ...(packagedDir !== undefined ? { packagedDir } : {}),
      ...(projectSkillsDir !== undefined ? { projectSkillsDir } : {}),
      userPaths,
    };
  }

  /**
   * Replace the roster's lead skills with what Pi actually loaded
   * (systemPromptOptions.skills at before_agent_start — complete even
   * for disable-model-invocation skills and when skill commands are
   * disabled), filtered to the packaged and project lead folders.
   * Runs before the first model turn, so the roster is already right
   * when the lead or a worker first calls the relay tools.
   */
  private updateLeadSkillSummaries(
    loadedSkills: readonly { name: string; description: string; filePath: string }[] | undefined,
  ): void {
    if (!this.foregroundInfo || !this.leadSkills || !Array.isArray(loadedSkills)) return;
    const roots = [this.leadSkills.packagedDir, this.leadSkills.projectSkillsDir].filter(
      (dir): dir is string => dir !== undefined,
    );
    const byName = new Map<string, AgentSkillSummary>();
    for (const skill of loadedSkills) {
      const { name, description, filePath } = skill;
      if (
        typeof name !== "string" ||
        name === "" ||
        typeof description !== "string" ||
        description === "" ||
        typeof filePath !== "string" ||
        filePath === "" ||
        !roots.some((root) => isUnderLeadRoot(root, filePath))
      ) {
        continue;
      }
      if (!byName.has(name)) byName.set(name, { name, description });
    }
    this.foregroundInfo.skills = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  onResourcesDiscover(ctx: ExtensionContext): ResourcesDiscoverResult | undefined {
    if (!this.activeFlag || !this.leadSkills) return undefined;
    const skillPaths: string[] = [];
    if (this.leadSkills.packagedDir !== undefined) skillPaths.push(this.leadSkills.packagedDir);
    if (ctx.isProjectTrusted()) skillPaths.push(...this.leadSkills.userPaths);
    return skillPaths.length > 0 ? { skillPaths } : undefined;
  }

  onBeforeAgentStart(
    event: BeforeAgentStartEvent,
    ctx: ExtensionContext,
  ): BeforeAgentStartEventResult | undefined {
    this.lastCtx = ctx;
    if (!this.activeFlag) return undefined;
    this.updateLeadSkillSummaries(event.systemPromptOptions?.skills);
    if (event.messageType === "user") {
      this.wakeups?.resetAutoTurns();
    }
    this.activity = "working";
    this.stackContextFiles(event.systemPromptOptions.contextFiles);
    return this.augmentReplacedPrompt(event);
  }

  /**
   * When an extension loaded before the relay already replaced the
   * whole system prompt (`forceSystemPrompt` set), Pi ignores the
   * context files stacked above, so the shared instructions and the
   * lead persona would never reach the model. Append whichever of
   * the two files is not already in the replaced prompt, rendered
   * exactly as Pi renders context files, and return the augmented
   * prompt. When the prompt was not replaced, return nothing and
   * let the stacked context files ride as usual.
   */
  private augmentReplacedPrompt(event: BeforeAgentStartEvent): BeforeAgentStartEventResult | undefined {
    const forced = event.systemPromptOptions?.forceSystemPrompt;
    if (forced === undefined) return undefined;
    const base = typeof event.systemPrompt === "string" ? event.systemPrompt : forced;
    const files: readonly { readonly path: string; readonly content: string }[] = [
      { path: RELAY_INSTRUCTIONS_LABEL, content: RELAY_AGENTS_TEXT },
      ...(this.persona ? [{ path: this.persona.agentsFile, content: this.persona.body }] : []),
    ];
    const missing = files.filter((file) => !base.includes(`<project_instructions path="${file.path}">`));
    if (missing.length === 0) return undefined;
    const suffix = missing
      .map((file) => `<project_instructions path="${file.path}">\n${file.content}\n</project_instructions>`)
      .join("\n\n");
    return { systemPrompt: base.length > 0 ? `${base}\n\n${suffix}` : suffix };
  }

  private stackContextFiles(contextFiles: { path: string; content: string }[]): void {
    const sharedPaths = new Set<string>([RELAY_INSTRUCTIONS_LABEL]);
    const cwd = this.lastCtx?.cwd;
    if (cwd !== undefined) {
      sharedPaths.add(join(resolveProjectRoot(cwd), ".agents", RELAY_INSTRUCTIONS_FILE));
    }
    for (let i = contextFiles.length - 1; i >= 0; i -= 1) {
      if (sharedPaths.has(contextFiles[i]?.path as string)) contextFiles.splice(i, 1);
    }

    const persona = this.persona;
    let insertAt = contextFiles.length;
    if (persona) {
      const personaIndex = contextFiles.findIndex((file) => file.path === persona.agentsFile);
      if (personaIndex >= 0) insertAt = personaIndex;
    }
    contextFiles.splice(insertAt, 0, { path: RELAY_INSTRUCTIONS_LABEL, content: RELAY_AGENTS_TEXT });

    if (persona && !contextFiles.some((file) => file.path === persona.agentsFile)) {
      contextFiles.push({ path: persona.agentsFile, content: persona.body });
    }
  }

  onAgentBeforeSettle(
    entries: readonly SessionBoundaryDraft[],
  ): { entries: SessionBoundaryDraft[]; continue: true } | undefined {
    if (!this.activeFlag) return undefined;
    return this.wakeups?.onAgentBeforeSettle(entries);
  }

  onAgentSettled(aborted: boolean, ctx: ExtensionContext): void {
    this.lastCtx = ctx;
    if (!this.activeFlag) return;
    this.activity = "idle";
    this.wakeups?.onAgentSettled(aborted);
    this.emitStateChange();
  }

  onHumanInput(): void {
    if (!this.activeFlag) return;
    this.wakeups?.resetAutoTurns();
  }

  onToolExecutionStart(event: ToolExecutionStartEvent): void {
    if (!this.activeFlag) return;
    this.actionLog?.recordToolStart({
      agent: FOREGROUND_HANDLE,
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      args: event.args,
    });
  }

  onToolExecutionEnd(event: ToolExecutionEndEvent): void {
    if (!this.activeFlag) return;
    this.actionLog?.recordToolEnd({
      agent: FOREGROUND_HANDLE,
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      isError: event.isError,
      durationMs: event.durationMs,
    });
    this.emitStateChange();
  }

  async dispose(): Promise<void> {
    await this.workers?.disposeAll();
    this.workers = undefined;
    this.workerHostRef = undefined;
    await this.processPolicy?.dispose();
    this.processPolicy = undefined;
    this.sidecarClient = undefined;
    this.wakeups?.dispose();
    this.wakeups = undefined;
    this.conversations = undefined;
    this.actionLog = undefined;
    this.persona = undefined;
    this.leadSkills = undefined;
    this.foregroundInfo = undefined;
    this.lastCtx = undefined;
    this.activity = "idle";
    this.activeFlag = false;
    this.processSupervisionAuthorizedFlag = false;
  }
}
