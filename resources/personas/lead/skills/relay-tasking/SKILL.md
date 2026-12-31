---
name: relay-tasking
description: Delegate one bounded task to one online specialist through the native relay_* tools, yield the turn for async wakeup, and verify completion through an available verifier (the lead verifies itself only when no verifier is available). Use when a task brief is clear and its owner specialist is already spawned. Do NOT use to spawn or despawn specialists (the lead owns lifecycle), sequence dependency waves, dispatch multiple tasks, author personas (use relay-authoring), or audit staffing gaps (use relay-staffing).
---

# Team Tasking (`relay-tasking`)

Delegates one bounded task through one specialist conversation, run by the lead.

**Boundary**: The lead owns specialist lifecycle. This skill assumes the specialist is already online, handles exactly one task, and never sequences dependency waves.

---

## Workflow

1. **Confirm the Task Brief**
   - Verify the task has one clear goal, concrete acceptance criteria, explicit scope boundaries (allowed paths and forbidden actions such as commit, push, out-of-scope edits, or lead-reserved steps), and concrete verification checks.
   - If the brief is ambiguous or missing required boundaries or checks, stop and ask for clarification without sending any message.

2. **Confirm the Specialist**
   - Call `relay_list_agents()` and find `@<slug>`.
   - If it is missing or has validation diagnostics, stop and report the diagnostics.
   - If `status` is not `online`, stop and report that the lead must spawn it first.
   - Call `relay_get_agent_profile({ slug: "<slug>" })` to confirm the role and skills fit the task.

3. **Dispatch One Task Conversation and Yield Turn**
   - Call `relay_send_message({ conversation: "<task-slug>", to: ["<slug>"], body: "..." })` with:
     - The task goal, acceptance criteria, and any workflow instructions or shared contracts to follow
     - Scope boundaries: the paths the specialist may touch and the actions it must not take
     - Verification expectation: the concrete checks to run before reporting completion
     - Reporting expectation: reply in this same conversation with a short report holding a verdict, changed paths or findings as `file:line` references, and the checks run with their results, without pasted diffs or logs — or a blocker
   - Capture the exact `conversation` slug returned by `relay_send_message` (conversation names are normalized to lowercase kebab-case and truncated to 64 characters).
   - **End your turn after dispatching** (the lead may dispatch other unblocked parallel tasks before ending its turn). Never poll `relay_read_messages`, `relay_list_agents`, `relay_read_action_log`, or sleep — `pi-bolt-relay` wakes you automatically with a [relay] nudge when a reply arrives.

4. **Verify the Result**
   - When the reply arrives, call `relay_read_messages({ conversation: "<conversation>", unread_only: true })`. While `has_more` is true, add `after_id: next_after_id`.
   - If the specialist asks a clarifying question within lead authority, answer concisely in the same conversation and end your turn.
   - An implementer's report is never proof; a passing verifier report is. Once the specialist reports completion, hand the finished work to an available verifier (one that is `online`; the lead spawns it beforehand) in one verification brief per task (an orchestrating workflow covering a wave sends one per wave). A specialist must not verify work it implemented.
   - The verifier brief says: edit no repository files; reply `PASS`, `FAIL` or `INCOMPLETE` with the checks run and their results, each finding with its `file:line` reference or failing check, and any criterion that could not be checked. On a `PASS` that lists every required check, accept the work without re-running checks or re-reading the diff.
   - If no verifier is available, the lead verifies the work itself as before: re-run the workspace/task checks and inspect the diff against the task's scope.
   - Investigate defects by delegating to a specialist (the verifier or another suitable specialist); during delivery do not write or run your own probe scripts or investigate by reading through source files. On a failed or incomplete verifier report, limit your own inspection to what the report cites.
   - If checks or scope boundaries fail on the first verification pass, send **one** concrete failure report back to the owning specialist in the same conversation (the cited `file:line` findings or failing checks, and any unchecked criterion) and end your turn for a single bounded fix round.
   - If a second verification pass fails, work remains incomplete, or blockers are reported, do not retry further inside `relay-tasking`: relay the state to the user by default, or return second-pass verification failure state to an active orchestrating workflow that owns its own bounded retry budget (always escalate crashes, stalls, and hard blockers).
   - When this skill is used on its own (no orchestrating workflow that runs its own completion check), run the project's workspace checks yourself once before reporting completion, unless your fallback verification just ran them. A failure counts as a failed verification pass.
   - Once verified complete, report the outcome and leave the specialist running. The lead despawns it once it has no further work.

---

## Gotchas

- Messaging a `not_spawned` specialist fails fast; stop and let the lead spawn it first.
- Never open a second conversation for the same task with the same specialist; always continue the captured `conversation` slug. The verifier gets its own conversation — a verification brief is not a second task conversation with the implementer.
- No empty acknowledgments: reply only with a decision, blocker, or completion.
- A silent worker is not a finished worker. Check its `activity` with `relay_list_live_agents()`, inspect its recent activity via `relay_read_action_log({ handle: "<slug>" })`, and read the conversation; if it is still `working`, wait, and if it is stuck or `idle` without a reply, relay that to the user and leave the despawn decision to the lead. Never resend the task.
