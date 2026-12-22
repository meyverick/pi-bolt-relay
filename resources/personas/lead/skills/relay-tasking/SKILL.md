---
name: relay-tasking
description: Delegate one bounded task to one online specialist through the native relay_* tools, yield the turn for async wakeup, and independently verify completion. Use when a task brief is clear and its owner specialist is already spawned. Do NOT use to spawn or despawn specialists (the lead owns lifecycle), sequence dependency waves, dispatch multiple tasks, author personas (use relay-authoring), or audit staffing gaps (use relay-staffing).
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
     - Reporting expectation: reply in this same conversation with a completion summary, verification results, or blockers
   - Capture the exact `conversation` slug returned by `relay_send_message` (conversation names are normalized to lowercase kebab-case and truncated to 64 characters).
   - **End your turn after dispatching** (the lead may dispatch other unblocked parallel tasks before ending its turn). Never poll `relay_read_messages`, `relay_list_agents`, `relay_read_action_log`, or sleep — `pi-bolt-relay` wakes you automatically with a [relay] nudge when a reply arrives.

4. **Verify the Result**
   - When the reply arrives, call `relay_read_messages({ conversation: "<conversation>" })`. If `has_more` is true, paginate with `after_id: next_after_id` until all messages are read.
   - If the specialist asks a clarifying question within lead authority, answer concisely in the same conversation and end your turn.
   - Once the specialist reports completion, re-run the workspace/task checks yourself and inspect the diff against the task's scope; use `relay_read_action_log({ handle: "<slug>" })` when you also need to audit which tools or checks the specialist executed. The specialist's report alone is not proof.
   - If checks or scope boundaries fail on the first verification pass, send **one** concrete failure report (exact failing output or out-of-scope files) back in the same conversation and end your turn for a single bounded fix round.
   - If a second verification pass fails, work remains incomplete, or blockers are reported, do not retry further inside `relay-tasking`: relay the state to the user by default, or return second-pass verification failure state to an active orchestrating workflow that owns its own bounded retry budget (always escalate crashes, stalls, and hard blockers).
   - Once verified complete, report the outcome and leave the specialist running. The lead despawns it once it has no further work.

---

## Gotchas

- Messaging a `not_spawned` specialist fails fast; stop and let the lead spawn it first.
- Never open a second conversation for the same task; always continue the captured `conversation` slug.
- No empty acknowledgments: reply only with a decision, blocker, or completion.
- A silent worker is not a finished worker. Check its `activity` with `relay_list_agents()`, inspect its recent activity via `relay_read_action_log({ handle: "<slug>" })`, and read the conversation; if it is still `working`, wait, and if it is stuck or `idle` without a reply, relay that to the user and leave the despawn decision to the lead. Never resend the task.
