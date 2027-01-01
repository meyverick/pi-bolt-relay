---
okf_version: "0.2"
type: WikiPage
title: Architecture
tier: advanced
status: draft
---

# Architecture

## Dormancy first

The extension factory does no I/O, spawns nothing, and starts no timers. It registers only the `--relay` flag, the read-only-messages capability, and lightweight listeners. The controller and UI modules are lazy-imported inside `session_start` only when the session actually activates (explicit `--relay` or a remembered relay persona), so a solo pi-bolt session loads no relay module beyond the entrypoint itself. All mutable state lives in the factory closure, so compiled-in `/reload` starts cleanly with no leftover state; on reload or shutdown the previous controller disposes its workers (each worker session emits `session_shutdown` first, so allow-all extensions in workers clean up their servers, children, and timers) and shut down the supervisor.

## The coordinator controller

On activation the controller:

1. On trusted starts only, deletes unchanged relay-owned copies written by earlier versions (edited, unmarked or linked copies are kept; untrusted projects are untouched). Nothing is ever written into the project: persona, skills and instructions all come from the embedded packaged texts.
2. Uses the packaged coordinator persona. A project `.agents/lead/AGENTS.md`, valid or not, is ignored with a warning and left unchanged; the user's own skills under `./.agents/lead/skills/` still load beside the packaged ones in trusted projects.
3. Records the persona in the session (`pi-bolt-relay.persona` entry) so a later resume without `--relay` restores coordination — but process supervision stays gated on the explicit flag.
4. Stacks context files once per turn: global and workspace `AGENTS.md`, then shared `RELAY-AGENTS.md`, then the stripped persona body.
5. Registers the coordination tools always, and the five process tools only when authorized (explicit `--relay` and trusted; rechecked on every launch).

## Workers

`relay_spawn_agent` creates a real in-process `AgentSession` in the same working directory, sharing one lazily created model runtime, settings manager, and agent directory across all workers of the session. Each worker gets its own resource loader:

- allow-all by default: every installed user extension and built-in tool loads, except pi-bolt-relay's own main extension (stripped so workers never grow nested hubs) and any per-persona `metadata.excludeExtensions`;
- trusted projects add the persona's own `./.agents/<slug>/skills/`; untrusted projects never load project extensions, project settings, or project skills into workers (the coordinator's trust decision is passed explicitly — the SDK's settings default is trusted, which would otherwise be a pitfall);
- `RELAY-AGENTS.md` and the stripped persona body are stacked after global/workspace context;
- a persona `metadata.tools` allowlist is applied, except that all `relay_*` tools are always retained so a restricted worker can still reply (a modifiers-only `+name`/`-name` list is passed through untouched; mixing the two forms is rejected);
- persisted coordinator sessions link worker session files via `parentSession`; ephemeral coordinators (`--no-session`) get in-memory workers.

A worker extension bound lexically to its handle registers worker-scoped relay tools and its own wakeup coordinator. Despawn aborts and disposes the session and drops every reference so the host can reclaim it.

## The supervisor sidecar

Process supervision delegates to a single tiny Rust binary, `pi-bolt-relay-supervisor`, spawned lazily over inherited NDJSON pipes. The sidecar is owner-neutral: it knows jobs, streams, screens, and watches, but nothing about agents. The TypeScript `ProcessPolicy` owns launcher/owner mapping, lifetimes, per-agent cursors, watch scoping, file-path authorization, and event routing into wakeups. Because the sidecar watches its control pipe, an abrupt host death (including `SIGKILL`) still tears down every managed process tree: POSIX via process groups, Windows via a kill-on-close Job Object assigned while the child is suspended. Bulk output, screen emulation (`vt100`), and regex/watch evaluation stay off the JavaScript thread. The wire contract is `supervisor/PROTOCOL.md`.

## Module map

| Area | Code |
| --- | --- |
| Entrypoint / dormancy gate | `src/index.ts` |
| Activation lifecycle | `src/controller.ts` |
| Workers | `src/workers.ts` |
| Roster + frontmatter | `src/roster.ts`, `src/frontmatter.ts` |
| Legacy-copy cleanup + project-root resolution | `src/reconcile.ts` |
| Messenger + action log | `src/conversations.ts`, `src/action-log.ts` |
| Wakeup engine | `src/wakeups.ts` |
| Coordination tools | `src/tools-relay.ts` |
| Process policy + tools + sidecar client | `src/process-policy.ts`, `src/tools-process.ts`, `src/sidecar-client.ts` |
| `/relay` command + footer (agents, unread, running processes) + renderers | `src/ui.ts` |
| Packaged texts | `resources/`, embedded at build time by `scripts/gen-embedded-resources.ts` |

Packaged Markdown is embedded into a generated module at build time, so `tsc`, tests, and `pi-bolt compile` all see identical in-memory strings with zero runtime disk reads for packaged assets.
