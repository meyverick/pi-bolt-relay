# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.3.1] - 2027-01-01

### Fixed

- The lead persona and the shared relay instructions no longer disappear when another extension loaded before pi-bolt-relay replaces the whole system prompt (as pi-memory does): the relay now also adds its two files to such a replaced prompt, in either load order. Affected versions: 0.2.0 and 0.3.0.

## [0.3.0] - 2027-01-01

### Changed

- The lead persona, the four lead skills and the shared relay instructions now always come from the installed package. Nothing is written into the project on trusted or untrusted starts, so upgrades take effect on the next start.
- Flat lead skills placed directly in `.agents/lead/skills/` need a unique frontmatter `name:` — Pi names nameless flat files after their parent folder, so only the first one loads.
- **Breaking**: a project `.agents/lead/AGENTS.md` no longer replaces or extends the packaged lead persona. It is ignored with a warning that names the file and left unchanged; put project rules in the workspace `AGENTS.md`. The user's own skills under `.agents/lead/skills/` still load beside the packaged ones, through Pi's own skill loader (packaged paths first, so Pi's collision rules keep the packaged copy on a name clash).

### Removed

- Unchanged copies written into projects by earlier versions (`.agents/RELAY-AGENTS.md` and managed `.agents/lead/skills/` folders, including their markers) are deleted on the first trusted start after upgrading, including line-ending-only differences in either direction (CRLF checkouts, CRLF-written copies, and LF copies with CRLF-source markers); folders emptied by that removal are removed. Edited, unmarked or linked copies are kept — edited copies with a warning that they are no longer used — and never load.

## [0.2.0] - 2026-12-31

### Changed

- Lead delegation now routes verification through an independent `verifier` specialist (implementers report to the lead, the lead sends one verification brief per wave, and a passing verifier report counts as proof), staffs verification capacity for deliveries that change files, audits with a fresh subagent (lead fallback), keeps one shared 10-round verify-fix budget, and runs the workspace checks once before committing.
- The autonomous wakeup cap now defaults to 150 consecutive turns (was 40); `PI_RELAY_MAX_AUTO_TURNS` still overrides it.

### Fixed

- Lead skills: state the fields `relay_list_agents` really returns (live `activity` comes from `relay_list_live_agents`) and stop claiming bare model names fail validation.
- An empty or blank `PI_RELAY_MAX_AUTO_TURNS` now falls back to the default 150 instead of disabling autonomous wakeups (`0` still disables them).

## [0.1.4] - 2026-12-28

### Fixed

- Resolve omitted `metadata.model` and `metadata.thinking` on spawned specialist workers from Pi-Bolt's `settings.json` defaults (`defaultProvider`, `defaultModel`, `modelThinkingLevels`, `defaultThinkingLevel`) instead of inheriting the foreground coordinator's active `ctx.model` and `ctx.thinkingLevel`.
- Check `ctx.modelRegistry` when `settings.json`'s `defaultProvider`/`defaultModel` refers to an extension-registered provider not yet flushed into the worker bundle's `modelRuntime`.
- Report the actual resolved `session.model` and clamped `session.thinkingLevel` from the created worker session in `relay_spawn_agent` results.

## [0.1.3] - 2026-12-26

### Fixed

- Register `@lead` coordinator skills (`relay-apply`, `relay-authoring`, `relay-staffing`, `relay-tasking`) via `resources_discover` in trusted projects even when no custom `./.agents/lead/AGENTS.md` exists, with safe fallback to the installed package's `resources/personas/lead/skills/` directory when the project directory is missing, unsafe, or untrusted.
- Align `roster.ts` (`scanRelayRoster`, `resolveAgentResult`, `resolveProjectLeadPersona`) to `resolveProjectRoot(cwd)` so sessions started inside nested repository subdirectories discover repo-root coordinator and specialist personas/skills cleanly.
- Canonicalize home-directory path comparisons in `resolveProjectRoot()` (`realpathSync.native` + case-folding on Windows) so Windows 8.3 short paths never bypass the `$HOME/.agents/` guard.

## [0.1.2] - 2026-12-26

### Fixed

- Move `typebox` back to `peerDependencies: "*"` (alongside `@earendil-works/pi-coding-agent` and `@earendil-works/pi-tui`) to eliminate Pi-Bolt's host-provided dependency startup warning.
- Import `{ Type } from "typebox"` in `src/index.ts` and inject it into `RelayController`, `WorkerManager`, `tools-relay`, and `tools-process` (with a lazy `createRequire` fallback for direct unit tests) so Pi-Bolt binds its virtual `typebox` module cleanly on both JIT and non-JIT builds without requiring `typebox` on disk.

## [0.1.1] - 2026-12-26

### Fixed

- Declare `typebox` in `dependencies` instead of `peerDependencies` so Pi-Bolt installs it automatically alongside `@meyverick/pi-bolt-relay` (fixes `Cannot find package 'typebox'` on extension load).

## [0.1.0] - 2026-12-26

### Added

- Opt-in `--relay` multi-agent coordination for Pi-Bolt with zero startup/tool overhead when omitted (`"messages": "read-only"`, split ESM modules < 256 KB, lazy SDK loading).
- In-process specialist workers via `createAgentSession` with allow-all user extension inheritance (stripping `pi-bolt-relay` to prevent recursive hubs), per-persona `excludeExtensions` and `tools` opt-outs, linked `parentSession` transcripts, and multi-level `./.agents/<slug>/` + `skills/` stacking.
- Nine native `relay_*` coordination tools (`relay_list_agents`, `relay_get_agent_profile`, `relay_list_live_agents`, `relay_spawn_agent`, `relay_despawn_agent`, `relay_send_message`, `relay_read_messages`, `relay_list_conversations`, `relay_read_action_log`), in-memory conversations with per-participant cursors, `agent_before_settle` + idle wakeups, loop guardrails, and `/relay` TUI status/commands.
- Five trusted-only `relay_*_process` tools backed by the lazy Rust `pi-bolt-relay-supervisor` sidecar (`v: 1` NDJSON control pipe, OS process-tree containment on POSIX and Windows, pipe vs. `vt100` PTY modes, bounded ring/spill output storage, and off-thread watches/readiness/prompt heuristics).
- Prebuilt platform optional-dependency supervisor packages (`linux-x64`, `linux-arm64`, `darwin-arm64`, `win32-x64`) with bundled `LICENSE` and `THIRD_PARTY_NOTICES.txt`, plus GitHub Actions OIDC release and multi-OS CI workflows.
