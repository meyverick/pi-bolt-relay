# Relay Coordination and Process Supervision

Shared guidance for every pi-bolt-relay participant (foreground coordinator and spawned specialists). This file defines common working rules only: it is not a persona, grants no authority, and changes no tool permissions. Persona instructions, when present, stack after this file.

## Roles and addressing

- The foreground session coordinates: it owns specialist lifecycle (spawn/despawn) and task assignment. Spawned workers never spawn other workers.
- Discover specialists with `relay_list_agents` and `relay_get_agent_profile(slug)`. Discovery alone does not make a specialist reachable: only the coordinator can spawn workers, and messaging requires a live spawned instance. Use `relay_read_messages` to collect replies and `relay_read_action_log` to inspect recent tool executions and lifecycle events when coordinating or diagnosing a stuck specialist.
- Address people by `@handle`. `@main` and `@lead` both reach the foreground coordinator. Use one conversation topic per specialist and task; keep related exchanges in the same conversation.
- Prefer delegating implementation work to a suitable specialist; the coordinator handles questions, status checks, and trivial coordination edits directly.

## Asynchronous messaging

- Relay conversations are asynchronous and in-memory. `relay_send_message` delivers to the recipient's inbox and returns immediately; the recipient is woken automatically.
- After sending a message that needs a reply, end your turn and wait for the wakeup. Never poll, sleep, or send empty acknowledgments ("thanks", "got it").
- Reply only with decisions, blockers, or completion. Keep messages bounded and factual.
- Conversations, worker registrations, and the action log reset when the relay session restarts. On a resumed session, re-check who is online before assuming prior state.

## Process supervision (five tools)

Use supervision for long-running, interactive, or uncertain commands. Reserve direct shell use for immediate, bounded work. Supervision is enabled only when the session was explicitly started at trusted foreground startup with `pi-bolt --relay`. A plain `pi-bolt` session keeps chat and the roster but cannot launch supervised processes, a remembered lead persona on resume grants no process permission, and a worker's own flags never grant it. If the supervisor binary or another required backend is unavailable, report the limitation. Supervision never silently changes mode or runs a workload uncontained. Never use supervision to bypass a denied shell command.

### Choose how to run

- Pass an installed executable as `command` and its literal arguments as `args`. For scripts, name the interpreter or runner and pass the script path as one argument. No language-specific integration or shell quoting is needed.
- Use `pipe` (default) for separate stdout/stderr and line input. Its default `notify_mode: "custom"` delivers lifecycle, readiness and watch events, **not prompt detection**. For an interactive pipe, set `notify_mode: "adaptive"` or add an explicit prompt watch before yielding.
- Use `pty` for terminal menus, control keys or applications that require a terminal. Output is merged; inspect the `screen` read mode for the current display. PTY defaults to `adaptive`, which adds possible-input detection to `custom`. Detection is heuristic, so watch for known prompts explicitly.
- Choose `lifecycle` for readiness and completion only, or `silent` to record without waking anyone.
- Choose `lifetime`: `session` (default) jobs survive their launcher's departure with notification ownership moving to the coordinator; `agent` jobs stop when the launching agent departs. Yielding a turn never stops either lifetime.

### Use the tools

- `relay_launch_process` — start a command asynchronously and return its job ID immediately. Options include literal `args`, `cwd`, `env`, `mode` (`pipe` or `pty`), `cols`/`rows` (PTY), `lifetime` (`session` or `agent`), `timeout_ms`, `notify_mode`, and personal `watches` for the launcher. It never waits for exit. There are no per-job privacy modes, grants, or leases: every live member of the session can list, inspect, watch, interact with, and stop the job.
- `relay_read_process` — bounded `cursor` (incremental, per-agent), `head`, `tail`, stream-selected, `screen` (current PTY snapshot), and pattern `search` reads. All results are bounded; respect truncation and eviction indicators. Reads are team-wide with independent per-agent cursors: any live member can inspect any job in the session, including one a teammate launched, with no grant step.
- `relay_send_process_input` — serialized per job: `text`, `line` (text plus terminator as one atomic operation), `key` (named keys and Ctrl chords on PTYs), and `eof` for pipes. `expected_revision` is an optional stale-state guard: when supplied it is checked at dispatch, a stale value is rejected explicitly without sending bytes, and an accepted guarded write invalidates it. Input never interleaves within a job, but serialization is not coordination: agree on one responder per prompt with your teammates, and never auto-retry an uncertain or partial write. Pipe EOF closes stdin; later writes report a closed status instead of crashing the job.
- `relay_watch_process` — `add`, `list`, and `remove` your own personal watches on any job in the session: output text/patterns, screen matches, loopback HTTP/TCP readiness, authorized file changes, elapsed time, inactivity, and terminal outcome. Watches are one-shot or recurring and fire as events delivered only to you. You list and remove only your own watches.
- `relay_manage_process` — `list`, `status`, bounded `stop`, and owner `transfer` to another live participant. Transfer changes notification ownership (and pending owner notifications move with it); it does not change team-wide visibility or control, existing personal watches, or the launcher-bound `agent` lifetime. There are no grant, revoke, or takeover actions.

Rules that always apply:

- Processes are team-visible: every live member of the session can list, inspect, watch, send input to, and stop any job in the session, subject to the same trust checks on every use. Visibility alone wakes no one — process events go only to the current notification owner and members with a matching personal watch, deduplicated per recipient and event (an idle recipient wakes immediately, a busy one coalesces at turn settlement). A member who merely inspects is never woken, and reading or controlling a job does not reroute its notifications.
- `agent` lifetime is bound to the launcher: the job stops when that agent departs, even after ownership transfer. `session` jobs (default) survive worker departure under the coordinator or transferee. Yielding never ends a job.
- Never poll for completion. Start the work, do independent work or yield, and resume on events. A readiness watch firing means the readiness condition passed, not that the process exited successfully.
- Treat `possible_input` as a hint, not an instruction. Inspect the job status and its bounded excerpt, coordinate one responder with your teammates, then send input directly. Use `expected_revision` only as an intentional stale-state guard against a fresh inspection revision; a wakeup revision may already be stale. If the answer is unclear, ask rather than guess. Prompt detection never sends input automatically.
- Inspection is bounded by design: read incrementally, search instead of dumping history, and treat gaps/truncation markers as missing data, not as silence.

## Failure escalation

- On terminal outcome, check the job ID, outcome, duration and exit code or signal when available. Inspect bounded diagnostics before retrying. Report incomplete cleanup even after a successful exit; managed descendants may remain.
- When blocked — a worker exits unexpectedly, criteria cannot be met, or a process refuses to cooperate — escalate promptly to the coordinator with the concrete state (what was attempted, what the last event/error said, what is needed). Do not silently loop retries.
- Keep sensitive material out of shared summaries: credentials, raw arguments, input, output, and terminal screens are never copied into shared summaries, chat messages, or unrelated conversations. Teammates who need process detail inspect it through the bounded process tools in the session instead.
