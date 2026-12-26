/**
 * The five native `relay_*_process` tools over the Rust supervisor
 * sidecar, via the host-side {@link ProcessPolicy}.
 *
 * Registration is gated by the caller (controller/worker extension):
 * these tools exist only when the session started with explicit
 * `--relay` in a trusted project, and every launch rechecks that gate
 * in the policy. Caller identity `{ handle, role }` comes from the
 * bound session closure, never from arguments. There are no per-job
 * privacy modes, grants, or leases: any live participant may inspect,
 * watch, send input to, and stop any job in the session.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ProcessPolicy } from "./process-policy.js";
import {
  relayToolError,
  relayToolOk,
  resolveTypebox,
  type RelayCaller,
  type TypeboxType,
} from "./tools-relay.js";

export type RelayProcessToolsDeps = {
  readonly caller: RelayCaller;
  readonly policy: ProcessPolicy;
  readonly foregroundHandle: string;
  readonly isLiveParticipant: (handle: string) => boolean;
  readonly typebox?: TypeboxType;
};

function buildWatchSpecSchema(Type: TypeboxType) {
  return Type.Object(
    {
      condition: Type.Record(Type.String(), Type.Unknown(), {
        description: "Watch condition by kind (output/screen/http/tcp/file/elapsed/inactivity/terminal)",
      }),
      recurrence: Type.Optional(Type.Union([Type.Literal("once"), Type.Literal("recurring")])),
    },
    { additionalProperties: false },
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Register the five process tools for one bound caller. Callers must
 * only invoke this when the explicit-`--relay` + trusted gate is open.
 */
export function registerProcessTools(pi: ExtensionAPI, deps: RelayProcessToolsDeps): void {
  const { caller, policy } = deps;
  const Type = resolveTypebox(deps.typebox);
  const WatchSpecSchema = buildWatchSpecSchema(Type);

  pi.registerTool({
    name: "relay_launch_process",
    label: "Relay Launch Process",
    description:
      "Launch a long-running or interactive command under the supervised sidecar and return its job ID immediately. Literal argv, never a shell. Defaults: pipe mode, session lifetime, custom notifications (adaptive for PTY). Job ownership governs notification routing and agent-lifetime teardown only; every live participant can inspect and control the job.",
    parameters: Type.Object(
      {
        command: Type.String({
          minLength: 1,
          description: "Executable: bare name (PATH lookup), relative or absolute path",
        }),
        args: Type.Optional(Type.Array(Type.String(), { description: "Literal arguments passed verbatim" })),
        cwd: Type.Optional(Type.String({ description: "Working directory (must exist)" })),
        env: Type.Optional(
          Type.Record(Type.String(), Type.String(), {
            description: "Complete child environment when present",
          }),
        ),
        mode: Type.Optional(
          Type.Union([Type.Literal("pipe"), Type.Literal("pty")], { description: "Default pipe" }),
        ),
        cols: Type.Optional(Type.Integer({ minimum: 1, maximum: 240 })),
        rows: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
        lifetime: Type.Optional(
          Type.Union([Type.Literal("session"), Type.Literal("agent")], {
            description:
              "session (default) survives launcher departure; agent stops when the launcher leaves",
          }),
        ),
        timeout_ms: Type.Optional(Type.Integer({ minimum: 1 })),
        notify_mode: Type.Optional(
          Type.Union([
            Type.Literal("silent"),
            Type.Literal("lifecycle"),
            Type.Literal("custom"),
            Type.Literal("adaptive"),
          ]),
        ),
        label: Type.Optional(Type.String({ maxLength: 256 })),
        watches: Type.Optional(
          Type.Array(WatchSpecSchema, {
            description: "Personal watches for the launcher, validated before spawn",
          }),
        ),
      },
      { additionalProperties: false },
    ),
    executionMode: "sequential",
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      try {
        const launched = await policy.launch(
          caller.handle,
          {
            command: params.command,
            ...(params.args !== undefined ? { args: params.args } : {}),
            ...(params.cwd !== undefined ? { cwd: params.cwd } : {}),
            ...(params.env !== undefined ? { env: params.env } : {}),
            ...(params.mode !== undefined ? { mode: params.mode } : {}),
            ...(params.cols !== undefined ? { cols: params.cols } : {}),
            ...(params.rows !== undefined ? { rows: params.rows } : {}),
            ...(params.lifetime !== undefined ? { lifetime: params.lifetime } : {}),
            ...(params.timeout_ms !== undefined ? { timeout_ms: params.timeout_ms } : {}),
            ...(params.notify_mode !== undefined ? { notify_mode: params.notify_mode } : {}),
            ...(params.label !== undefined ? { label: params.label } : {}),
            ...(params.watches !== undefined ? { watches: params.watches } : {}),
          },
          ctx.cwd,
        );
        return relayToolOk({ ...launched });
      } catch (error) {
        return relayToolError(errorMessage(error));
      }
    },
  });

  pi.registerTool({
    name: "relay_read_process",
    label: "Relay Read Process",
    description:
      "Read supervised job output with an independent per-agent cursor (default), head, tail, PTY screen snapshot, or pattern search. Results are bounded and report truncated/gap metadata explicitly; reads never move any other agent's cursor.",
    parameters: Type.Object(
      {
        job_id: Type.String({ minLength: 1 }),
        mode: Type.Optional(
          Type.Union(
            [
              Type.Literal("cursor"),
              Type.Literal("head"),
              Type.Literal("tail"),
              Type.Literal("screen"),
              Type.Literal("search"),
            ],
            { description: "Default cursor" },
          ),
        ),
        stream: Type.Optional(
          Type.Union([Type.Literal("stdout"), Type.Literal("stderr"), Type.Literal("merged")]),
        ),
        max_bytes: Type.Optional(Type.Integer({ minimum: 1, maximum: 1_048_576 })),
        max_lines: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000 })),
        pattern: Type.Optional(Type.String({ description: "Search query for mode=search" })),
        is_regex: Type.Optional(Type.Boolean({ description: "Treat pattern as a regex (search only)" })),
        context_lines: Type.Optional(Type.Integer({ minimum: 0, maximum: 20 })),
        max_matches: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000 })),
        offset: Type.Optional(Type.Integer({ minimum: 0 })),
      },
      { additionalProperties: false },
    ),
    annotations: { readOnlyHint: true },
    async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
      try {
        const result = await policy.readProcess(caller.handle, params.job_id, {
          mode: params.mode ?? "cursor",
          ...(params.stream !== undefined ? { stream: params.stream } : {}),
          ...(params.max_bytes !== undefined ? { max_bytes: params.max_bytes } : {}),
          ...(params.max_lines !== undefined ? { max_lines: params.max_lines } : {}),
          ...(params.pattern !== undefined ? { pattern: params.pattern } : {}),
          ...(params.is_regex !== undefined ? { is_regex: params.is_regex } : {}),
          ...(params.context_lines !== undefined ? { context_lines: params.context_lines } : {}),
          ...(params.max_matches !== undefined ? { max_matches: params.max_matches } : {}),
          ...(params.offset !== undefined ? { offset: params.offset } : {}),
        });
        return relayToolOk(result);
      } catch (error) {
        return relayToolError(errorMessage(error));
      }
    },
  });

  pi.registerTool({
    name: "relay_send_process_input",
    label: "Relay Send Process Input",
    description:
      "Send serialized input to a supervised job: text verbatim, line (text plus terminator atomically), key (PTY key names or one Ctrl chord), or eof (pipe only). expected_revision is an optional stale-state guard checked at dispatch; a stale value sends nothing. Pipe EOF closes stdin for later writes.",
    parameters: Type.Object(
      {
        job_id: Type.String({ minLength: 1 }),
        kind: Type.Union([
          Type.Literal("text"),
          Type.Literal("line"),
          Type.Literal("key"),
          Type.Literal("eof"),
        ]),
        data: Type.Optional(Type.String({ description: "Text payload, or single key name for kind=key" })),
        keys: Type.Optional(
          Type.Array(Type.String({ minLength: 1 }), {
            minItems: 1,
            maxItems: 64,
            description: "PTY key names for kind=key",
          }),
        ),
        expected_revision: Type.Optional(Type.Integer({ minimum: 0 })),
      },
      { additionalProperties: false },
    ),
    executionMode: "sequential",
    async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
      try {
        const result = await policy.sendInput(caller.handle, params.job_id, {
          kind: params.kind,
          ...(params.data !== undefined ? { data: params.data } : {}),
          ...(params.keys !== undefined ? { keys: params.keys } : {}),
          ...(params.expected_revision !== undefined ? { expected_revision: params.expected_revision } : {}),
        });
        return relayToolOk(result);
      } catch (error) {
        return relayToolError(errorMessage(error));
      }
    },
  });

  pi.registerTool({
    name: "relay_watch_process",
    label: "Relay Watch Process",
    description:
      "Add, list, or remove your own personal watches on any job in the session (output, screen, loopback HTTP/TCP, file, elapsed, inactivity, terminal). Events are delivered only to you, coalesced by the wakeup engine; subscribing never changes job ownership.",
    parameters: Type.Object(
      {
        job_id: Type.String({ minLength: 1 }),
        action: Type.Union([Type.Literal("add"), Type.Literal("remove"), Type.Literal("list")]),
        watch: Type.Optional(WatchSpecSchema),
        watch_id: Type.Optional(Type.String({ minLength: 1 })),
      },
      { additionalProperties: false },
    ),
    executionMode: "sequential",
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      try {
        if (params.action === "add") {
          if (!params.watch) return relayToolError("watch is required for action=add");
          const added = await policy.watchAdd(caller.handle, params.job_id, params.watch, ctx.cwd);
          return relayToolOk({ watch_id: added.watch_id });
        }
        if (params.action === "remove") {
          if (!params.watch_id) return relayToolError("watch_id is required for action=remove");
          const removed = await policy.watchRemove(caller.handle, params.job_id, params.watch_id);
          return relayToolOk({ removed: removed.removed, watch_id: params.watch_id });
        }
        const listed = await policy.watchList(caller.handle, params.job_id);
        return relayToolOk({ watches: listed.watches });
      } catch (error) {
        return relayToolError(errorMessage(error));
      }
    },
  });

  pi.registerTool({
    name: "relay_manage_process",
    label: "Relay Manage Process",
    description:
      "Team-wide process administration: list jobs, inspect status, bounded stop, or transfer notification ownership to another live participant. Transfer does not change visibility, watches, or agent-lifetime binding.",
    parameters: Type.Object(
      {
        action: Type.Union([
          Type.Literal("list"),
          Type.Literal("status"),
          Type.Literal("stop"),
          Type.Literal("transfer"),
        ]),
        job_id: Type.Optional(Type.String({ minLength: 1 })),
        grace_ms: Type.Optional(Type.Integer({ minimum: 0 })),
        to_handle: Type.Optional(Type.String({ minLength: 1 })),
      },
      { additionalProperties: false },
    ),
    executionMode: "sequential",
    async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
      try {
        if (params.action === "list") {
          const jobs = await policy.listJobs();
          return relayToolOk({ jobs });
        }
        if (!params.job_id) return relayToolError(`job_id is required for action=${params.action}`);
        if (params.action === "status") {
          return relayToolOk(await policy.status(params.job_id));
        }
        if (params.action === "stop") {
          return relayToolOk(await policy.stop(params.job_id, params.grace_ms));
        }
        if (!params.to_handle) return relayToolError("to_handle is required for action=transfer");
        const transferred = await policy.transfer(params.job_id, params.to_handle);
        return relayToolOk({
          job_id: transferred.job_id,
          owner: transferred.owner,
          lifetime: transferred.lifetime,
          state: transferred.state,
        });
      } catch (error) {
        return relayToolError(errorMessage(error));
      }
    },
  });
}
