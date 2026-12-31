---
name: relay-apply
description: Autonomously deliver an already-planned OpenSpec change unattended through @lead by orchestrating relay-staffing, conditional non-destructive relay-authoring, wave-based relay-tasking, and a bounded openspec-verify-change fix loop until zero findings remain. Use when an OpenSpec change has planning artifacts ready to apply across specialist agents. Do NOT use for brainstorming or planning new changes, archiving changes, pushing git history, or standalone non-OpenSpec tasking (use relay-tasking).
---

# Unattended OpenSpec Team Delivery (`relay-apply`)

Orchestrates an already-planned OpenSpec change end to end without routine user pauses: preflight the change, audit and conditionally update specialist capacity (including an independent `verifier`), apply tasks in dependency waves through specialists, verify through the verifier and a fresh final audit, loop targeted fixes until clean, run the workspace checks once before committing, despawn workers, and report results ready for archive.

---

## Autonomy and Escalation Contract

Invoking `relay-apply` authorizes `@lead` to run unattended across staffing, non-destructive authoring (`CREATE AGENT`, `UPGRADE AGENT`, `SPLIT AGENT`, `PROMOTE SKILL`), worker lifecycle (`relay_spawn_agent` / `relay_despawn_agent`), wave delegation (`relay-tasking`), verifier hand-off through the lead (one verification brief per wave), lead-only `tasks.md` tracking, one shared budget of up to **10** verify-fix rounds counting rounds raised by the verifier, the final audit, and the lead's own pre-commit check run, and lead-only explicit-path local commits at verified milestones (Phases 3 and 6).

**Hard-Stop Escalations (pause and ask the user immediately):**
- OpenSpec root is missing (`root: null`), a declared store cannot be resolved, change selection is ambiguous, `openspec validate` fails, `openspec instructions apply` reports `state: "blocked"` or `missingArtifacts`, or `lifecycleError` is present.
- Roster work requires a destructive `RETIRE / CONSOLIDATE` operation or conflicts with a package-managed folder carrying `.pi-bolt-relay-managed.json`.
- Implementation or verification reveals a spec/design contradiction, missing requirement, or scope expansion—never silently drop, narrow, or defer specified behavior.
- A specialist exits unexpectedly, stays `idle` without replying, hits the autonomous wakeup cap, repeats identical unresolved findings with no progress across consecutive verify rounds, or still has findings after the shared **10** verify-fix rounds.

**Strict Non-Goals:** Never run `openspec archive` or `git push` during `relay-apply`. Only `@lead` may run `git commit` locally at verified milestones (never spawned specialists, never `git add -A` or `git add .`, never `--no-verify` or `--amend`, and never on escalation). Never implement product code directly as `@lead` beyond trivial coordination edits (such as ticking verified checkboxes in `tasks.md`).

---

## Phase 1: OpenSpec Preflight and Context Loading

1. **Store Selection**: If the user named a registered OpenSpec store, run `openspec store list --json` to resolve `<id>` and append `--store "<id>"` to every subsequent OpenSpec CLI command that accepts it.
2. **Project Root Check**: Run `openspec list --json` (with `--store "<id>"` if selected) and inspect `root`.
   - If `root` is `null` (or a declared store error occurs), stop before writing anything and report the error or setup options without running `openspec init` or creating `openspec/` files.
3. **Select Change**: Use the supplied `<change-id>`, infer from conversation context, or auto-select when exactly one active change exists. If missing or ambiguous, list active changes and stop to ask the user. Announce `Using change: <name>`. In that first report, suggest once that the user run `/compact`, then proceed immediately without waiting for an answer.
4. **Validate and Inspect Apply State**:
   - Run `openspec status --change "<name>" --json`.
   - Run `openspec validate "<name>"`. If validation reports errors, stop and report them.
   - Run `openspec instructions apply --change "<name>" --json` and retain its `contextFiles`, `tasks`, `progress`, `state`, `context`, `operationGuidance`, `lifecycle`, and `lifecycleError`.
   - If `state` is `"blocked"`, `missingArtifacts` is non-empty, or `lifecycleError` is present, stop and report the exact blocker without mutating any files.
5. **Load Artifacts**: Read every file listed in `contextFiles` (`proposal.md`, delta `specs/`, `design.md`, `tasks.md`, or schema equivalents). Treat `context` as required project input and `operationGuidance` as advisory without copying either verbatim into code or planning artifacts and without letting them override CLI-controlled state.

---

## Phase 2: Staffing Audit (`relay-staffing`)

1. Run `relay-staffing` against the change artifacts: call `relay_list_agents()`, inspect candidates via `relay_get_agent_profile({ slug })`, and inspect shared `./.agents/skills/`.
2. Classify every domain needed by the change as `Ready`, `Needs Upgrade` (user-owned folders only; never package-managed `.pi-bolt-relay-managed.json` folders), or durable `Missing Role` (reject task-shaped personas; never count foreground `foreground: true` `@lead` as spawnable capacity). Treat independent verification as a needed capability of any change that edits files: if an existing specialist's role already covers independent verification of this change, classify it `Ready` and create no additional verifier; otherwise list the durable `verifier` as a `Missing Role`.
3. Record a concise staffing summary in the transcript (naming `verifier` as missing when it is). Because `relay-apply` explicitly authorizes unattended non-destructive roster updates, a missing `verifier` is created in Phase 3 without pausing:
   - If all needed roles are `Ready`, proceed directly to Phase 4.
   - If user-owned `Needs Upgrade` or durable `Missing Role` items exist, hand off directly to Phase 3 without pausing.

---

## Phase 3: Conditional Unattended Authoring (`relay-authoring`)

1. Invoke `relay-authoring` with explicit unattended authorization for non-destructive operations (`CREATE AGENT`, `UPGRADE AGENT`, `SPLIT AGENT`, `PROMOTE SKILL`).
2. Follow every `relay-authoring` phase and gate: run Phase 1 audit, log the concise change plan before editing, obey `Durable Role`, `Managed Folders Read-Only`, `Surgical Edits Only`, `Strict Frontmatter Contract`, and `Portability & Sanitization`, and complete Phase 4 verification (`relay_list_agents()` zero diagnostics and `relay_get_agent_profile({ slug })`). When creating the `verifier`, follow the verifier contract in `relay-authoring` (no pinned model, `metadata.tools: ["-edit", "-write"]`, no editing, committing, pushing, archiving, or spawning).
3. If `RETIRE / CONSOLIDATE` or a managed-folder conflict is encountered, stop and wait for explicit user approval.
4. If any updated specialist currently has `status: "online"`, restart it (`relay_despawn_agent({ handle })` followed by `relay_spawn_agent({ slug })`) so the worker loads the updated persona and skills.
5. **Local Roster Commit (Git Repos Only)**: If inside a git repository and Phase 3 created or updated `./.agents/` files, inspect `git status`, stage ONLY the explicit `./.agents/` paths touched in Phase 3 (never `git add -A`, `git add .`, `--no-verify`, or `--amend`), and create a dedicated local roster commit before Phase 4 waves begin so feature diffs remain free of roster noise. Skip cleanly if not inside a git repository.

---

## Phase 4: Wave-Based Apply (`openspec-apply-change` via `relay-tasking`)

If the Phase 1 apply instructions already reported `state: "all_done"`, skip directly to Phase 5 (retaining any `lifecycle.completed` from Phase 1 for Phase 6).

1. **Lifecycle Before**: If `lifecycle.before` was present in the Phase 1 apply instructions, handle it once before any edits following `lifecycle.handling`.
2. **Plan Dependency Waves**: Partition all pending tasks across owning specialists in dependency order. Batch contiguous, related tasks for the same specialist within a wave into one cohesive bounded brief rather than messaging one checkbox at a time.
3. **Spawn Needed Specialists**: Call `relay_spawn_agent({ slug })` once for each specialist needed by the upcoming wave, including the `verifier` (or the existing specialist covering verification) when one is available (skip those already `online`). Leave specialists running after each wave so warm context carries into downstream waves and Phase 5 verification.
4. **Delegate Each Wave via `relay-tasking`**:
   - Dispatch all unblocked parallel tasks in the current wave using `relay-tasking` before ending your turn; hold dependent downstream waves until upstream deliverables pass verification. Implementers report to the lead, never directly to the verifier; the lead hands completed work to the verifier.
   - Each brief MUST include:
     - Concrete goal, acceptance criteria, and exact paths to the change artifacts (`proposal.md`, delta `specs/`, `design.md`)
     - The assigned task descriptions and explicit allowed/forbidden paths
     - Required verification checks to run before reporting back
     - Short report format: a verdict, changed paths or findings as `file:line` references, and the checks run with their results, without pasted diffs or logs. A failed verdict lists each finding with its `file:line` reference or failing check; an incomplete verdict names the criterion that could not be checked
     - Explicit prohibitions: do NOT edit `tasks.md` (or other OpenSpec tracking files), run `openspec archive`, commit, or push
   - End your turn after dispatching the wave (never poll or sleep) and await the automatic [relay] wakeup nudge.
5. **Handle Replies, Verify, and Tick Tasks**:
   - Read replies with `relay_read_messages({ conversation })`, following `has_more` and `next_after_id` pagination.
   - Answer clarifying questions autonomously when the change artifacts clearly settle them; hard-stop and escalate if a question exposes a genuine spec/design ambiguity or contradiction.
   - An implementer's report is never proof; a passing verifier report is. When every implementer of a wave has reported completion, send the verifier exactly one verification brief per wave covering all of the wave's completed work. While a wave is only partly reported, end your turn without dispatching the verifier or inspecting the delivered work yourself. A specialist must not verify work it implemented.
   - On a passing verifier report (pass, nothing unchecked, every required check listed with its result), accept the work and move to the next wave without re-running checks, re-reading the diff, or reading the action log. On a failed or incomplete report, limit your own inspection to what the report cites, then brief the owning implementer with the cited findings. If no verifier is available, verify the work yourself as before (re-run checks and inspect the diff).
   - If an implementer reports a blocker or stops without reporting, apply the existing escalation rules and do not treat that task as complete. If verification fails after its bounded fix round (a second-pass verification failure), inspect only the cited cause: a clear implementation gap is re-briefed once or carried into Phase 5; a hard blocker, crash, or stall escalates immediately.
   - **Lead-Exclusive Checkbox Ownership**: Only after a passing verification report (or, with no verifier available, your own verification) passes, confirm each completed task's exact `sourcePath` and `line` still matches its description, update `- [ ]` to `- [x]`, and rerun `openspec instructions apply --change "<name>" --json` (ignoring `lifecycle` and `lifecycleError` on reruns) to verify progress. Repeat waves until `state: "all_done"`.

---

## Phase 5: Bounded Verify-Fix Loop (`openspec-verify-change`, Max 10 Rounds)

Initialize `round = 0`: one shared 10-round counter counts every fix round raised by the verifier, by the final audit, and by the lead's own pre-commit check run. Track the set of unresolved findings from each pass to detect stagnation, and keep the clean criteria, stagnation guard, and escalation rules below unchanged.

1. **Verify through the verifier**: Spawn the verifier if it is not online (Phase 4 may have been skipped when the change was already `all_done`; leave it running through Phase 6). Send the verifier one brief covering the full change (artifacts, completed tasks, required checks) telling it to audit per `openspec-verify-change` — Completeness, Correctness, and Coherence against the artifacts — run the required checks, and inspect the diff. It replies with a short verdict reporting findings as `CRITICAL` / `WARNING` / `SUGGESTION` plus anything `Not verified`, each with its `file:line` reference or failing check; an incomplete reply names the unchecked criterion. If no verifier is available, verify the work yourself as before. An implementer's report never counts as this verification, and a specialist must not verify work it implemented.
2. **Final audit by a fresh subagent**: Only once the verifier reports zero findings (or your Step 1 fallback verification reports zero findings), have the final audit done by a fresh subagent that starts with an empty context (no inherited conversation), has no model override, and is told to edit nothing. The brief requires the same short report as the verifier's: a verdict, findings as `CRITICAL` / `WARNING` / `SUGGESTION` with `file:line` references, anything `Not verified`, and no pasted diffs or logs. It audits Completeness, Correctness, and Coherence against the artifacts (`openspec-verify-change` criteria). Use this only when the session has a subagent tool (an optional plugin); without one, perform the final audit yourself. The change counts as clean only when such an audit reports zero findings. Any audit finding goes to Step 4; after the fix is re-verified by the verifier, another fresh subagent audits before the change can count as clean.
3. **Check Clean Exit Criteria**: Break the loop as **clean** ONLY when ALL conditions hold:
   - The verifier reports zero findings and the final audit reports zero findings (`CRITICAL == 0`, `WARNING == 0`, and `SUGGESTION == 0`)
   - Zero applicable checks are `Not verified` (checks marked `Not applicable` for intentionally skipped or schema-omitted artifacts remain clean)
   - Tracked tasks report `state: "all_done"`
   - Workspace checks pass cleanly with no out-of-scope edits (as reported by the verifier, or by your own run in the fallback)
4. **Enforce Hard Bounds and Stagnation Guard**:
   - If any finding exposes a spec/design contradiction or requires altering planned scope, break and escalate to the user.
   - If `round >= 10`, break and escalate with the remaining findings; commit no incomplete work.
   - If consecutive rounds repeat the exact same unresolved finding(s) with no measurable convergence, break and escalate rather than oscillating.
5. **Delegate Targeted Fix Round**:
   - Increment the shared `round` (`1..10`) — this one increment covers verifier, final-audit, and lead check-run findings alike.
   - Group all remaining findings by owning specialist.
   - Delegate one concrete fix brief per affected specialist via `relay-tasking` (citing exact `file:line` references, spec/design clauses, and failing check output), reusing warm online workers and their existing conversations when applicable (spawning a specialist only if not yet online).
   - End your turn to await [relay] wakeups. Once the implementers report, loop back to Step 1, which briefs the verifier on the updated work; accept its passing report without re-running checks yourself, and update `tasks.md` if any task was re-opened or newly completed (a fresh final audit still follows a clean verifier report, Step 2).

---

## Phase 6: Clean Teardown and Final Report

1. **On Clean Completion**:
   - **Lead's pre-commit check run (first)**: Before handling `lifecycle.completed`, creating the local change commit — or, outside a git repository, reporting completion — run the project's workspace checks yourself once, and do NOT complete the delivery if they fail. A failure here goes back into the Phase 5 verify-fix loop as a finding consuming the next shared round (fix, verifier re-check, fresh final audit, then this check run again before committing); nothing is committed while it fails.
   - If `lifecycle.completed` was present in the Phase 1 apply instructions, handle it once following `lifecycle.handling` (only after the check run above passes).
   - **Local Change Commit (Git Repos Only)**: If inside a git repository, inspect `git status`, stage ONLY the explicit paths belonging to the verified change (implementation, tests, docs, `tasks.md`—never `git add -A`, `git add .`, `--no-verify`, or `--amend`), and create a local commit. Skip cleanly outside a git repository. If a pre-commit hook fails, either delegate a bounded fix (within the Phase 5 budget) or escalate with the working tree uncommitted.
   - Despawn every online worker via `relay_despawn_agent({ handle })`, including the verifier.
   - Output a structured final summary containing:
     - Change name and schema
     - Staffing audit outcome and any specialists created or upgraded via `relay-authoring`
     - Waves completed and task progress (`N/N` `all_done`)
     - Verify-fix rounds executed (`round/10`, one shared counter across verifier, final-audit, and lead check-run rounds) and final clean scorecard (verifier zero findings, final audit zero findings — fresh subagent or lead fallback — `0 CRITICAL`, `0 WARNING`, `0 SUGGESTION`, and the lead's own pre-commit workspace check run passing)
     - Local commit hash(es) created in Phases 3 and 6 (or note if skipped outside a git repository)
     - Confirmation that all workers were despawned, neither `openspec archive` nor `git push` was run, and the change is ready for user review and archive
2. **On Escalation or Hard-Stop**:
   - Inspect `relay_read_action_log({ handle })` for any anomalous worker as needed.
   - Despawn online workers cleanly via `relay_despawn_agent({ handle })`, including the verifier, so no idle workers remain.
   - Do NOT handle `lifecycle.completed` and do NOT commit incomplete feature work (leave the working tree inspectable so the user can fix or discard it).
   - Report completed progress, exact blocking reason or remaining verification findings, any already-committed Phase 3 roster hash, and concrete next-step options to the user.

---

## Gotchas

- **Autonomous wakeup cap (default 150)**: Every specialist reply consumes one lead wakeup. Batch contiguous tasks per specialist wave rather than messaging one checkbox at a time; if the cap pauses a delivery, state that the user's prompt resumed the delivery when the user returns.
- **Parallel `tasks.md` races**: Allowing specialists to tick checkboxes causes write collisions and premature checkoffs before verification passes. Keep `tasks.md` edits exclusively on `@lead`.
- **Cosmetic ping-pong under `SUGGESTION == 0`**: Re-verifying stylistic suggestions without checking convergence can oscillate indefinitely. Compare findings round-over-round and trigger the stagnation guard if identical findings repeat without progress.
- **Stale online workers after Phase 3 authoring**: Updating a running specialist's `AGENTS.md` or `skills/` does not reload its live session. Always despawn and respawn any modified online worker before Phase 4.
- **Pre-existing dirty edits and commit hooks**: Always check `git status` and stage only explicit paths belonging to Phase 3 or the applied change so unrelated dirty worktree edits stay untouched. If unrelated user edits overlap the same files or a pre-commit hook cannot be cleanly satisfied without bypassing hooks, stop without `--no-verify` and escalate with the uncommitted diff intact.
- **Session ephemerality on resume**: Spawned workers, conversations, and the action log live in memory only. On a resumed session, call `relay_list_agents()` first and check current OpenSpec progress before re-spawning only the specialists needed for remaining work.
