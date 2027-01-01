---
okf_version: "0.2"
type: WikiPage
title: Agents and skills
tier: practitioner
status: draft
---

# Agents and skills

## The roster

Specialists live at `./.agents/<slug>/AGENTS.md`. The roster scan is read-only and runs fresh on every `relay_list_agents` call, so repairs are visible immediately. Three slugs are reserved and can never be spawned as specialists:

- `main` and `lead` — the foreground coordinator (aliases of each other);
- `skills` — the shared-skills directory.

Malformed personas are skipped with diagnostics on `relay_list_agents`; valid personas expose only public projections (name, role description, metadata, skill summaries, live status). Private persona bodies are never returned by roster or profile tools — they are stacked into the worker's own system prompt only when that specialist spawns. Symlinks escaping `./.agents/` are ignored.

## Frontmatter contract

Every persona must open with YAML frontmatter containing:

| Field | Rules |
| --- | --- |
| `name` | required; 1–64 chars, lowercase letters/digits/hyphens, no leading/trailing/double hyphens, no XML tags |
| `description` | required; 1–1024 chars, no XML tags; this is the routing contract peers see |
| `metadata.model` | optional `<provider>/<model>` or bare `<modelId>`; an unresolvable configured model fails the spawn instead of silently falling back |
| `metadata.thinking` | optional `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` |
| `metadata.excludeExtensions` | optional list of extension names/paths to strip for this worker (see below) |
| `metadata.tools` | optional tool allowlist, or a modifiers-only `+name`/`-name` list — never mixed |

Parsing uses the `yaml` package (the same parser long-standing personas were written against) with duplicate keys rejected. Quoted scalars, multi-line values, block scalars, and anchors behave exactly as in standard YAML.

### `excludeExtensions` matching

Each entry matches a loaded extension by exact path, inline extension name, package source (`npm:<package>`), package name from `node_modules` (including `@scope/pkg`), extension folder name, or extension file stem — plus segment-boundary relative paths such as `evil/index.ts`. Matching is by whole token only: `tools` never excludes `mytools`. Omit the field for the allow-all default.

### `metadata.tools`

A plain list is an allowlist over all tools, but all `relay_*` coordination and process tools are always retained, so a worker restricted to `tools: [read]` can still reply. A list consisting only of `+name`/`-name` modifiers is passed to the SDK untouched and modifies the default tool set instead.

## Skills

Skills stack in three tiers, loaded only in trusted projects for project-local tiers:

1. Global skills from the user agent directory (always);
2. Shared project skills under `./.agents/skills/` (trusted only);
3. The persona's own `./.agents/<slug>/skills/` (trusted only, and only for that persona — other workers never see them).

The coordinator likewise stacks global, workspace, shared `RELAY-AGENTS.md`, and persona context once per turn, and loads the packaged lead skills plus the user's own skills from `./.agents/lead/skills/` in trusted projects. Flat lead skills — a lone `*.md` file directly in that folder — need a unique frontmatter `name:`: Pi names nameless flat files after their parent folder, so only the first one loads.

## Packaged lead resources and old copies

The lead persona, the four lead skills and the shared `RELAY-AGENTS.md` instructions come from the installed package only, in trusted and untrusted projects alike. Nothing of them is written into the project, so an upgrade takes effect on the next start with no project changes.

Earlier versions wrote copies into the project, each carrying an ownership marker (identity, version, content hash): `.agents/RELAY-AGENTS.md` with its sidecar, and `.agents/lead/skills/<skill>/` directories. On a trusted start, copies whose marker is valid and whose content still matches it are deleted (a CRLF-only difference counts as unchanged), and folders left empty are removed. Edited copies are kept with a warning saying they are no longer used, and they do not load. Unmarked, foreign or linked files are never deleted, and untrusted projects are left completely untouched.

A project `.agents/lead/AGENTS.md` no longer replaces the packaged persona: it is ignored with a warning that names the file, and left unchanged — put project rules in the workspace `AGENTS.md` instead. The user's own skills under `.agents/lead/skills/` (folders with a `SKILL.md`, or flat `*.md` files) still load for the lead beside the packaged ones in trusted projects. Folders carrying the ownership marker never load from the project, and a user skill named like a packaged one is skipped with a warning so the packaged skill stays in use.

Project-root discovery walks up to the nearest `.git` or `.agents` ancestor, but never adopts the home directory itself (a common `~/.agents` would otherwise capture every folder below home); it falls back to the working directory instead.

## Durable personas

The packaged `relay-authoring` skill governs roster changes: personas must describe standing functions (workspace, technology, or module roles), never a single deliverable; `description` must carry positive ownership, collaboration interfaces, and negative delegation boundaries, because that string is all peers ever see. Route custom lead-only workflows to `./.agents/lead/skills/` and shared workflows to differently named skills under `./.agents/skills/` instead.

## Delivery verification flow

Implementers report to the lead, and the lead hands completed work to an independent verifier — one brief per wave, never the implementer verifying its own work, so a specialist that implements part of a change does not verify it. Deliveries that change files staff this capacity: a durable `verifier` specialist (edit and write tools removed, no pinned model) is created when no existing specialist covers independent verification. Reports stay short: a verdict, findings as `file:line` references, and the checks run, without pasted diffs or logs. A passing verifier report counts as proof — an implementer's own report does not — so the lead accepts it without re-running checks; on a failed or incomplete report the lead inspects only what the report cites. Once the verifier reports zero findings, a fresh subagent with an empty context and no edits audits the change (the lead audits itself when the session has no subagent tool). Fixes loop through the verifier and a new fresh audit under one shared limit of 10 rounds, and before committing or reporting a delivery complete (single tasks included) the lead runs the project's workspace checks itself once and does not complete the delivery if they fail.
