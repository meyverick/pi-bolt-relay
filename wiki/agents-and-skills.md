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

The coordinator likewise stacks global, workspace, shared `RELAY-AGENTS.md`, and persona context once per turn, and discovers the project lead persona's skills in trusted projects.

## Package-managed files

Two things are package-owned and carry ownership markers (identity, version, content hash):

- `.agents/RELAY-AGENTS.md` with sidecar `.agents/.RELAY-AGENTS.pi-bolt-relay-managed.json`;
- `.agents/lead/skills/<skill>/` directories, each with its own `.pi-bolt-relay-managed.json` marker.

Reconciliation happens only on trusted relay starts, is idempotent, upgrades untouched copies, and restores drift with a warning. Files without a valid marker are foreign and are never overwritten — the packaged text is used in memory instead. Symlinked or otherwise unsafe managed paths are preserved untouched with a packaged fallback. Your own `.agents/lead/AGENTS.md` persona is never managed: valid project leads override the packaged coordinator.

Project-root discovery walks up to the nearest `.git` or `.agents` ancestor, but never adopts the home directory itself (a common `~/.agents` would otherwise capture every folder below home); it falls back to the working directory instead.

## Durable personas

The packaged `relay-authoring` skill governs roster changes: personas must describe standing functions (workspace, technology, or module roles), never a single deliverable; `description` must carry positive ownership, collaboration interfaces, and negative delegation boundaries, because that string is all peers ever see. Managed folders (anything carrying `.pi-bolt-relay-managed.json`) are read-only — route custom workflows to differently named shared skills instead.
