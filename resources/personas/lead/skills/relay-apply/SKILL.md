---
name: relay-apply
description: Autonomously deliver an already-planned OpenSpec change unattended through @lead by orchestrating relay-staffing, conditional non-destructive relay-authoring, wave-based relay-tasking, and a bounded openspec-verify-change fix loop until zero findings remain. Use when an OpenSpec change has planning artifacts ready to apply across specialist agents. Do NOT use for brainstorming or planning new changes, archiving changes, pushing git history, or standalone non-OpenSpec tasking (use relay-tasking).
---

# Unattended OpenSpec Team Delivery (`relay-apply`)

Delivers an already-planned OpenSpec change end to end without routine user pauses: preflight, staff (including an independent `verifier`), apply in dependency waves, verify and fix until clean, commit, despawn, report.

---

## Autonomy and Escalation Contract

Invoking `relay-apply` authorizes `@lead` to run unattended: staffing, non-destructive authoring (`CREATE AGENT`, `UPGRADE AGENT`, `SPLIT AGENT`, `PROMOTE SKILL`), worker lifecycle (`relay_spawn_agent` / `relay_despawn_agent`), wave delegation (`relay-tasking`), lead-only `tasks.md` tracking, up to **10** verify-fix rounds (Phase 5), and lead-only explicit-path local commits (Phases 3 and 6).

**Hard-Stop Escalations (pause and ask the user immediately):**
- OpenSpec root is missing (`root: null`), a declared store cannot be resolved, change selection is ambiguous, `openspec validate` fails, `openspec instructions apply` reports `state: "blocked"` or `missingArtifacts`, or `lifecycleError` is present.
- Roster work requires a destructive `RETIRE / CONSOLIDATE` operation or conflicts with a package-managed folder carrying `.pi-bolt-relay-managed.json`.
- Implementation or verification reveals a spec/design contradiction, missing requirement, or scope expansion—never silently drop, narrow, or defer specified behavior.
- A specialist exits unexpectedly, stays `idle` without replying, hits the autonomous wakeup cap, repeats identical unresolved findings with no progress across consecutive verify rounds, or still has findings after **10** verify-fix rounds.

**Strict Non-Goals:** Never run `openspec archive` or `git push` during `relay-apply`. Only `@lead` may run `git commit` locally at verified milestones (never spawned specialists, never `git add -A` or `git add .`, never `--no-verify` or `--amend`, and never on escalation). Never implement product code directly as `@lead` beyond trivial coordination edits (such as ticking verified checkboxes in `tasks.md`).

---

## Reports and Verification

- **Short report**: every brief asks for a verdict, changed paths or findings as `file:line` references, and the checks run with their results, without pasted diffs or logs. A failed verdict lists each finding with its `file:line` reference or failing check; an incomplete verdict names the criterion that could not be checked.
- **Verification brief** (verifier and final audit): tell the recipient to edit no repository files (`tasks.md` included) and to reply in this form:

  ```text
  VERDICT: PASS | FAIL | INCOMPLETE
  CHECKS: <check> - <result>
  FINDINGS: CRITICAL | WARNING | SUGGESTION - <file:line or failing check> - <problem>
  NOT VERIFIED: <criterion, or none>
  ```

  `PASS` means no finding of any severity and nothing `Not verified`.
- **Scope**: a wave brief covers only that wave's tasks and their requirements, so later waves' unfinished work is not a finding. The Phase 5 and final-audit briefs audit the whole change per `openspec-verify-change` — Completeness, Correctness, and Coherence against the artifacts.
- An implementer's report is never proof; a passing verifier report is. A specialist must not verify work it implemented.
- A verifier is **available** when it is `online`; spawn it (or the specialist covering verification) before verification is due. Verify the work yourself only when none can be spawned.
- Read replies with `relay_read_messages({ conversation, unread_only: true })`; while `has_more` is true, add `after_id: next_after_id`.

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
2. Classify every domain needed by the change as `Ready`, `Needs Upgrade` (user-owned folders only; never package-managed `.pi-bolt-relay-managed.json` folders), or durable `Missing Role` (reject task-shaped personas; never count foreground `foreground: true` `@lead` as spawnable capacity). Independent verification is a needed capability of any change that edits files: an existing specialist whose role covers it is `Ready` and no additional verifier is created, unless it implements any part of the change; otherwise list the durable `verifier` as a `Missing Role`.
3. Record a concise staffing summary. Gaps, including a missing `verifier`, go straight to Phase 3 without pausing; if every role is `Ready`, go to Phase 4.

---

## Phase 3: Conditional Unattended Authoring (`relay-authoring`)

1. Invoke `relay-authoring` with explicit unattended authorization for non-destructive operations (`CREATE AGENT`, `UPGRADE AGENT`, `SPLIT AGENT`, `PROMOTE SKILL`).
2. Follow every `relay-authoring` phase and gate: run Phase 1 audit, log the concise change plan before editing, obey `Durable Role`, `Managed Folders Read-Only`, `Surgical Edits Only`, `Strict Frontmatter Contract`, and `Portability & Sanitization`, and complete Phase 4 verification (`relay_list_agents()` zero diagnostics and `relay_get_agent_profile({ slug })`). Create the `verifier` under its contract there.
3. If `RETIRE / CONSOLIDATE` or a managed-folder conflict is encountered, stop and wait for explicit user approval.
4. If any updated specialist currently has `status: "online"`, restart it (`relay_despawn_agent({ handle })` followed by `relay_spawn_agent({ slug })`) so the worker loads the updated persona and skills.
5. **Local Roster Commit (Git Repos Only)**: If inside a git repository and Phase 3 created or updated `./.agents/` files, inspect `git status`, stage ONLY the explicit `./.agents/` paths touched in Phase 3 (never `git add -A`, `git add .`, `--no-verify`, or `--amend`), and create a dedicated local roster commit before Phase 4 waves begin so feature diffs remain free of roster noise. Skip cleanly if not inside a git repository.

---

## Phase 4: Wave-Based Apply (`openspec-apply-change` via `relay-tasking`)

If the Phase 1 apply instructions already reported `state: "all_done"`, skip directly to Phase 5 (retaining any `lifecycle.completed` from Phase 1 for Phase 6).

1. **Lifecycle Before**: If `lifecycle.before` was present in the Phase 1 apply instructions, handle it once before any edits following `lifecycle.handling`.
2. **Plan Dependency Waves**: Partition all pending tasks across owning specialists in dependency order. Batch contiguous, related tasks for the same specialist within a wave into one cohesive bounded brief rather than messaging one checkbox at a time.
3. **Spawn Needed Specialists**: Call `relay_spawn_agent({ slug })` once for each specialist needed by the upcoming wave, including the verifier (skip those already `online`). Leave them running so warm context carries into later waves and Phase 5.
4. **Delegate Each Wave via `relay-tasking`**:
   - Dispatch all unblocked parallel tasks before ending your turn; hold dependent waves until upstream deliverables pass verification. Implementers report to the lead, never directly to the verifier.
   - Each brief MUST include:
     - Concrete goal, acceptance criteria, and exact paths to the change artifacts (`proposal.md`, delta `specs/`, `design.md`)
     - The assigned task descriptions and explicit allowed/forbidden paths
     - Required verification checks to run before reporting back, and the short report format
     - Explicit prohibitions: do NOT edit `tasks.md` (or other OpenSpec tracking files), run `openspec archive`, commit, or push
   - End your turn after dispatching the wave (never poll or sleep) and await the automatic [relay] wakeup nudge.
5. **Handle Replies, Verify, and Tick Tasks**:
   - Answer clarifying questions autonomously when the change artifacts clearly settle them; hard-stop and escalate if a question exposes a genuine spec/design ambiguity or contradiction.
   - When every implementer of a wave has reported completion, send the verifier exactly one verification brief per wave covering all of the wave's completed work. While a wave is only partly reported, end your turn without dispatching the verifier or inspecting the delivered work yourself.
   - On a `PASS` that lists every required check, accept the work and move on without re-running checks, re-reading the diff, or reading the action log. Otherwise limit your own inspection to what the report cites, then brief the owning implementer with the cited findings. With no verifier available, re-run checks and inspect the diff yourself.
   - If an implementer reports a blocker or stops without reporting, apply the escalation rules and do not treat that task as complete. After a second-pass verification failure, a clear implementation gap is re-briefed once or carried into Phase 5; a hard blocker, crash, or stall escalates immediately.
   - **Lead-Exclusive Checkbox Ownership**: Only after verification passes (the verifier's, or your own when none is available), confirm each completed task's exact `sourcePath` and `line` still matches its description, update `- [ ]` to `- [x]`, and rerun `openspec instructions apply --change "<name>" --json` (ignoring `lifecycle` and `lifecycleError` on reruns) to verify progress. Repeat waves until `state: "all_done"`.

---

## Phase 5: Bounded Verify-Fix Loop (`openspec-verify-change`, Max 10 Rounds)

Initialize `round = 0`: one shared 10-round counter counts every fix round raised by the verifier, by the final audit, and by the lead's own pre-commit check run. Track unresolved findings from each pass to detect stagnation.

1. **Verify the full change**: Spawn the verifier if it is not online (Phase 4 may have been skipped as `all_done`). Send it a verification brief covering the artifacts, completed tasks, and required checks, and accept a `PASS` without re-running them. With no verifier available, run `openspec-verify-change` and the workspace checks yourself.
2. **Final audit by a fresh subagent**: Once Step 1 reports zero findings, give the same verification brief to a fresh subagent (not a `relay_*` worker) with no inherited conversation and no model override, told to edit nothing. Without a subagent tool (an optional plugin), perform the final audit yourself; if Step 1 was already your own verification, it counts as that audit, so do not audit the same diff twice. The change counts as clean only when the final audit reports zero findings; after any audit finding is fixed and re-verified, a new fresh audit runs.
3. **Check Clean Exit Criteria**: Break the loop as **clean** ONLY when ALL conditions hold:
   - Verification and the final audit report zero findings (`CRITICAL == 0`, `WARNING == 0`, and `SUGGESTION == 0`)
   - Zero applicable checks are `Not verified` (checks marked `Not applicable` for intentionally skipped or schema-omitted artifacts remain clean)
   - Tracked tasks report `state: "all_done"`
   - Workspace checks pass cleanly with no out-of-scope edits (as reported by the verifier, or by your own run in the fallback)
4. **Enforce Hard Bounds and Stagnation Guard**:
   - If any finding exposes a spec/design contradiction or requires altering planned scope, break and escalate to the user.
   - If `round >= 10`, break and escalate with the remaining findings; commit no incomplete work.
   - If consecutive rounds repeat the exact same unresolved finding(s) with no measurable convergence, break and escalate rather than oscillating.
5. **Delegate Targeted Fix Round**:
   - Increment the shared `round` (`1..10`).
   - Delegate one fix brief per affected specialist via `relay-tasking` (citing exact `file:line` references, spec/design clauses, and failing check output), reusing warm online workers and their conversations.
   - End your turn to await [relay] wakeups. Once the implementers report, loop back to Step 1, which briefs the verifier on the updated work, and update `tasks.md` if any task was re-opened or newly completed.

---

## Phase 6: Clean Teardown and Final Report

1. **On Clean Completion**:
   - **Lead's pre-commit check run (first)**: Before handling `lifecycle.completed`, committing, or (outside a git repository) reporting completion, run the project's workspace checks yourself once, and do NOT complete the delivery if they fail. A failure is a finding that enters Phase 5 at Step 4, so its bounds apply and no round goes past 10. Nothing is committed while it fails.
   - If `lifecycle.completed` was present in the Phase 1 apply instructions, handle it once following `lifecycle.handling` (only after the check run above passes).
   - **Local Change Commit (Git Repos Only)**: If inside a git repository, inspect `git status`, stage ONLY the explicit paths belonging to the verified change (implementation, tests, docs, `tasks.md`—never `git add -A`, `git add .`, `--no-verify`, or `--amend`), and create a local commit. Skip cleanly outside a git repository. If a pre-commit hook fails, either delegate a bounded fix (within the Phase 5 budget) or escalate with the working tree uncommitted.
   - Despawn every online worker via `relay_despawn_agent({ handle })`, including the verifier.
   - Output a structured final summary containing:
     - Change name and schema
     - Staffing audit outcome and any specialists created or upgraded via `relay-authoring`
     - Waves completed and task progress (`N/N` `all_done`)
     - Verify-fix rounds (`round/10`), the final scorecard (`0 CRITICAL`, `0 WARNING`, `0 SUGGESTION`), who did the final audit (fresh subagent or lead), and the lead's workspace check result
     - Local commit hash(es) created in Phases 3 and 6 (or note if skipped outside a git repository)
     - Confirmation that all workers were despawned, neither `openspec archive` nor `git push` was run, and the change is ready for user review and archive
2. **On Escalation or Hard-Stop**:
   - Inspect `relay_read_action_log({ handle })` for any anomalous worker as needed.
   - Despawn online workers cleanly via `relay_despawn_agent({ handle })`, including the verifier, so no idle workers remain.
   - Do NOT handle `lifecycle.completed` and do NOT commit incomplete feature work (leave the working tree inspectable so the user can fix or discard it).
   - Report completed progress, exact blocking reason or remaining verification findings, any already-committed Phase 3 roster hash, and concrete next-step options to the user.

---

## Gotchas

- **Autonomous wakeup cap (default 150)**: Every specialist reply consumes one lead wakeup. Batch contiguous tasks per specialist wave; if the cap pauses a delivery, state that the user's prompt resumed the delivery when the user returns.
- **Parallel `tasks.md` races**: Allowing specialists to tick checkboxes causes write collisions and premature checkoffs before verification passes. Keep `tasks.md` edits exclusively on `@lead`.
- **Cosmetic ping-pong under `SUGGESTION == 0`**: Re-verifying stylistic suggestions without checking convergence can oscillate indefinitely. Compare findings round-over-round and trigger the stagnation guard if identical findings repeat without progress.
- **Stale online workers after Phase 3 authoring**: Updating a running specialist's `AGENTS.md` or `skills/` does not reload its live session. Always despawn and respawn any modified online worker before Phase 4.
- **Pre-existing dirty edits and commit hooks**: Always check `git status` and stage only explicit paths belonging to Phase 3 or the applied change so unrelated dirty worktree edits stay untouched. If unrelated user edits overlap the same files or a pre-commit hook cannot be cleanly satisfied without bypassing hooks, stop without `--no-verify` and escalate with the uncommitted diff intact.
- **Session ephemerality on resume**: Spawned workers, conversations, and the action log live in memory only. On a resumed session, call `relay_list_agents()` first, check OpenSpec progress and `git status` for partial edits left by lost workers, then re-spawn only the specialists needed for remaining work.
