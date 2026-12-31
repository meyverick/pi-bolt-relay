# Coordination Norms (`references/coordination-norms.md`)

Guidance for crafting unambiguous peer-routing `description` fields, choosing `metadata` profiles, and embedding native `relay_*` collaboration norms into specialist agents.

---

## 1. Crafting High-Signal `description` (`role`) Contracts

The lead and peer workers calling `relay_list_agents()` or `relay_get_agent_profile({ slug })` **never** see the `AGENTS.md` body—they only see `slug`, `name`, `role` (your `description`), `model` / `thinking` when set, `status`, `foreground` (on the active foreground persona), and `skills` summaries (the profile adds `excludeExtensions` and `tools`).

Write every specialist's `description` with three components inside `<= 1,024` characters (zero XML tags; quote the scalar if it contains `: ` or leading YAML punctuation):

1. **Positive Ownership**: Concrete domains, artifacts, or module boundaries this specialist owns (*"Owns core domain logic, persistence schemas, and public service contracts."*).
2. **Collaboration Interfaces**: Primary handoff surfaces (*"Coordinates contract changes with @interface and reports verification results to @lead."*).
3. **Negative Delegation Boundaries**: Near-miss responsibilities explicitly routed elsewhere (*"Do NOT assign user-facing presentation, build packaging, or release automation."*).

### Role Description Anti-Patterns

| Weak Description | Problem | Stronger Rewrite |
| ----- | ----- | ----- |
| `"Helps with core development."` | Too vague; the lead cannot tell who owns domain logic vs. data storage vs. build tooling. | `"Owns core business logic, persistence schemas, and public service contracts. Do NOT assign presentation layers or deployment configuration."` |
| `"Generalist doing everything."` | Overlaps with every specialist and breaks deterministic routing. | Split into distinct specialist personas with non-overlapping domains and explicit negative boundaries. |
| `"Owns [core] and <storage> layers."` | Angle brackets look like XML tags and are rejected by `pi-bolt-relay`'s strict validator. | `"Owns core domain and storage layers."` |
| `"Implements the payments webhook change."` | Names one deliverable; the persona expires when that work lands. | `"Owns payments integrations and their public contracts. Do NOT assign unrelated billing UI."` |

---

## 2. Choosing `metadata` Profiles (`model`, `thinking`, `excludeExtensions`, `tools`)

* **Omit `metadata.model` by default**: Shared repositories run across different contributor provider setups. Omitting `model` lets each spawned worker inherit Pi's configured default model safely. Pin `metadata.model` (in `<provider>/<model>` or `<provider>/<org>/<model>` format) only when a role explicitly requires a specific model.
* **Pin `metadata.thinking` intentionally**: Omit `thinking` for routine implementation roles to inherit the user's default; set `high` or `xhigh` for specialists doing deep architecture, security/performance auditing, or tricky concurrency work, and `low` or `minimal` for fast mechanical tasks.
* **Omit `metadata.excludeExtensions` and `metadata.tools` by default**: Workers inherit every installed user extension and all built-in tools (allow-all). Set `metadata.excludeExtensions` (extension names or paths) only to opt a role out of specific extensions with which it must not run, and `metadata.tools` only to deliberately narrow a role's tool surface, in one of two forms never mixed: a plain allowlist of built-in tool names (`relay_*` tools are always retained so the worker can reply), or modifiers only (`+name` / `-name`, applied to the default tools). Both accept block or flow YAML sequences.

---

## 3. Native Lifecycle & Messaging Norms

`pi-bolt-relay` exposes native `relay_*` tools with role-scoped visibility (caller identity always comes from the bound session, never from tool arguments):

* **Discovery (All Sessions)**:
  * `relay_list_agents()` — Inspect the foreground session (`@lead` or `@main`, annotated with its coordinator alias and `foreground: true` when running as `lead`) plus every valid `./.agents/<slug>/` specialist (`slug`, `name`, `role`, `skills`, `model` / `thinking` when set, `status: "online" | "not_spawned"`, `is_self`) and any `diagnostics`.
  * `relay_list_live_agents()` — List live participants with `activity: "idle" | "working"`.
  * `relay_get_agent_profile({ slug })` — Read one specialist's detailed skill descriptions and metadata without exposing its `AGENTS.md` body. Both `main` and `lead` resolve to the foreground session.
* **Lifecycle (Lead Only)**:
  * `relay_spawn_agent({ slug })` — Launch a specialist worker (at most one active instance per slug) using its `AGENTS.md` `metadata` (`model`, `thinking`, `excludeExtensions`, `tools`). Only the coordinator may use `relay_spawn_agent` and `relay_despawn_agent`; workers that call them are refused.
  * `relay_despawn_agent({ handle })` — Stop and remove a running worker once its assigned work is complete.
* **Lean Async Messaging (All Sessions)**:
  * `relay_send_message({ conversation?, to, body })` — Send an async message to one or more **online** handles (`@lead` / `@main` or currently spawned peers). `conversation` is normalized to lowercase kebab-case (`<= 64` chars); omitting `conversation` derives the conversation name from the sorted participants. Non-participants cannot post into an existing conversation (`FORBIDDEN`), while existing participants can add online recipients via `to`. Messaging an unspawned specialist fails fast.
  * `relay_read_messages({ conversation, unread_only?, after_id?, limit? })` — Read paginated messages from one conversation you participate in (default `limit` 20, max 100; follow `has_more` and `next_after_id`) and advance your own read cursor. Use `unread_only: true` to continue from your cursor. Use `relay_list_conversations()` to list your conversations with unread counts without advancing any cursor.
* **Action History (All Sessions)**:
  * `relay_read_action_log({ handle?, category?, after_seq?, limit? })` — Read-only chronological log of timestamped tool executions, worker lifecycle transitions, team messages, and process outcomes for the current session (backed by a bounded 1,000-entry in-memory ring buffer; self-excluded from recording). Pass `handle` (accepts `@handle` and `main`/`lead` aliases) to filter to one member, `category` (`tool`, `worker`, `message`, `process`) for one kind, and `after_seq` to paginate forward (default `limit` 50, max 200; follow `has_more` and `next_after_seq`).
* **Async Turn-Yield & Wakeup Cap**: `relay_send_message` returns immediately and does not wait for a reply. After sending, end your turn (never poll `relay_read_messages`, `relay_list_agents`, or `relay_read_action_log`, or sleep); `pi-bolt-relay` automatically wakes idle recipients with a [relay] nudge (bounded by the autonomous wakeup cap, default 150 consecutive turns).
* **Session Ephemerality**: Spawned workers, conversations, and the action log live in memory for the current Pi session only and do not persist across session restarts.
* **Anti-Chatter Rule**: Never send empty acknowledgment messages (*"thanks"*, *"got it"*, *"sounds good"*) when no action, answer, or status change is required.

---

## 4. Refreshing Running Workers After Roster Edits

* Before renaming, editing, or retiring a specialist slug, call `relay_list_agents()` to check whether `@<slug>` currently has `status: "online"`.
* If an online specialist's `AGENTS.md` frontmatter (`metadata.model`, `metadata.thinking`, `description`), body, or `skills/` were updated, the lead applies the update cleanly by calling `relay_despawn_agent({ handle: "<slug>" })` followed by `relay_spawn_agent({ slug: "<slug>" })` when ready.
