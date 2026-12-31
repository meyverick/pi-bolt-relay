---
name: relay-staffing
description: Read-only specialist staffing and capability audit for a clarified request. Use when deciding which ./.agents/ specialists can fulfill the request, which need persona, metadata, or skill upgrades, and which missing durable specialist roles should be added. Do NOT use to edit agent files directly (hand off approved roster changes to relay-authoring), plan or specify the work itself, or spawn/message specialists (use relay-tasking).
---

# Team Staffing Audit (`relay-staffing`)

Read-only analysis run by the lead that maps a clarified request onto the project's current `./.agents/` specialist library and shared skills, producing an actionable staffing report.

**Read-Only Boundary**: Never create, edit, or delete files inside `./.agents/` or project source directories during this skill. Route any approved specialist creation or upgrade to `relay-authoring`.

---

## Workflow

1. **Confirm Request Scope**
   - Summarize the goal, required domains (for example domain/service logic, client UI, testing/QA, release/ops, documentation), and constraints gathered while clarifying the request.
   - Treat independent verification as a needed capability of any delivery that changes files: someone other than the implementer must be able to check the finished work.
   - If major scope remains ambiguous, ask one focused clarifying question before auditing.

2. **Inspect the Specialist Library and Shared Skills**
   - Call `relay_list_agents()` to retrieve the foreground session plus every valid `./.agents/<slug>/` specialist (`slug`, `name`, `role`, `skills`, `status`, `is_self`, and `model` / `thinking` when set) and any `diagnostics` for invalid `AGENTS.md` files. Live `activity` comes from `relay_list_live_agents()`.
   - Call `relay_get_agent_profile({ slug })` on each candidate specialist to inspect their full `role`, `model`, `thinking`, `excludeExtensions` and `tools` when set, and agent-only `skills` summaries (`{ name, description }`).
   - Inspect shared `./.agents/skills/` headers (if present) so you do not flag a missing skill that is already available to all specialists.

3. **Classify Every Needed Capability**
   - **Ready**: An existing `@<slug>` already owns the domain and has suitable metadata plus agent-only or shared skills. For verification capacity, an existing specialist whose role already covers independent verification of the change is **Ready** for that capability — use that specialist and create no additional verifier.
   - **Needs Upgrade**: An existing user-owned `@<slug>` owns the domain, but needs tighter `AGENTS.md` boundaries, updated `metadata.{model,thinking}`, a frontmatter fix flagged in `diagnostics`, or a new skill. Never classify a package-managed folder carrying `.pi-bolt-relay-managed.json` (or anything inside it) as `Needs Upgrade`.
   - **Missing Role**: No existing specialist covers this domain without creating excessive overlap. Apply the **Durable Role** check: propose only durable workspace, technology, or module roles (never one-off task personas naming a single deliverable); propose a kebab-case `<slug>`, target `role` summary, optional `metadata`, and starter skills. Route one-off work to an existing broader specialist or trivial coordination to `@lead`.
   - **Missing verifier**: When a delivery changes files and no existing specialist covers independent verification, list the durable role `verifier` (slug `verifier`) as a **Missing Role** in the staffing report; `relay-authoring` authors it under its verifier contract. A specialist that implements any part of a change does not cover independent verification for that change — then staff `verifier`. In an unattended delivery already authorized to create roles, hand off to `relay-authoring` without pausing.
   - **Foreground coordinator is not spawnable capacity**: The active foreground coordinator annotated with `foreground: true` (such as `@lead`, started via `pi-bolt --relay`) is never counted as a specialist that can be spawned and tasked.

4. **Output the Staffing Report**
   Present a concise structured report with:
   - **Roster Health**: Any `diagnostics` reported by `relay_list_agents()`.
   - **Staffing Matrix**: Table of `Capability | Status (Ready / Needs Upgrade / Missing Role) | Specialist (@slug) | Notes`.
   - **Recommended Next Step**:
     - If any **Needs Upgrade** or **Missing Role** items exist, ask the user whether to apply them via `relay-authoring` before scoping and delegating work (unless an active unattended orchestrating workflow already authorized non-destructive roster updates, in which case hand off directly to `relay-authoring`).
     - If all needed roles are **Ready**, say so and proceed to scoping and delegation with `relay-tasking`.

---

## Gotchas

- **Stale diagnostics in conversation history**: `relay_list_agents()` scans disk fresh on every call, so an earlier tool output in conversation history goes stale after external `relay-authoring` repairs. *Remedy*: call `relay_list_agents()` again after approved repairs instead of trusting earlier diagnostics.
- **Duplicate skill names across agents**: Two specialists may each own a skill with the same name; summaries are per agent. *Remedy*: qualify every agent-only skill with its owner (`@backend:db-migrate`) in the report.
- **`not_spawned` mistaken for missing**: `status: "not_spawned"` means the persona exists but no worker is running. *Remedy*: classify by `role` and `skills`, not live status; spawn only when work is dispatched.
- **Skill omitted without a `description`**: A `SKILL.md` with no frontmatter description is silently omitted from `relay_get_agent_profile({ slug })`. *Remedy*: report it as a **Needs Upgrade** item to fix under `relay-authoring`.
