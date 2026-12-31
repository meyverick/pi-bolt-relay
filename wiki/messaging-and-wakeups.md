---
okf_version: "0.2"
type: WikiPage
title: Messaging and wakeups
tier: practitioner
status: draft
---

# Messaging and wakeups

## Tools

All coordination is native in-process tools registered through pi's tool API — no HTTP, sockets, or MCP transport. Caller identity always comes from the bound session closure, never from tool arguments, so a worker cannot spoof a sender.

| Tool | Who | Purpose |
| --- | --- | --- |
| `relay_list_agents` | anyone live | roster + diagnostics + live status, no private bodies |
| `relay_get_agent_profile` | anyone live | one public profile (`main`/`lead` resolve to the coordinator) |
| `relay_list_live_agents` | anyone live | foreground + spawned workers with activity and linked session files |
| `relay_spawn_agent` | coordinator only | spawn a specialist worker (duplicate/reserved/unknown fail cleanly) |
| `relay_despawn_agent` | coordinator only | dispose a worker; returns stopped/transferred process job lists |
| `relay_send_message` | anyone live | async message to online participants (`@main`/`@lead` reach the coordinator) |
| `relay_read_messages` | participants | paginated reads advancing only the caller's cursor |
| `relay_list_conversations` | anyone live | only your own conversations, with unread counts |
| `relay_read_action_log` | anyone live | bounded session action log (tool, worker, message, process) |

Messaging an offline specialist fails with an actionable error (`spawn it first`), and non-participants can neither read nor post into a conversation.

## Conversations and cursors

Conversations are ephemeral and in-memory for the relay session, with monotonic per-conversation message IDs. Each participant has two independent cursors per conversation:

- a **read cursor**, advanced only by that participant's own `relay_read_messages` calls (`unread_only` continues from it);
- a **notified cursor**, advanced when a wakeup nudge covering the message is delivered.

Reads are bounded (default 20 messages, max 100) with `has_more`/`next_after_id` pagination. Conversation names are normalized to lowercase kebab-case; omitting `conversation` derives the name from the sorted participant set. Existing participants may add other online recipients to a conversation.

## Wakeups

Messages never interrupt a busy agent mid-turn:

- **Busy recipient:** at `agent_before_settle`, one coalesced `[relay]` nudge covering everything past the notified cursor is injected and the turn continues. Multiple arrivals collapse into a single nudge.
- **Idle recipient:** wakes immediately via a follow-up custom message (`relay-nudge`, trigger-turn). Senders are never self-nudged.
- **Guardrails:** consecutive autonomous wakeups are capped (`PI_RELAY_MAX_AUTO_TURNS`, default 150). Reaching the cap pauses automatic wakeups with a UI warning; a human prompt resets the counter. A run that settles aborted pauses continuation until a newer message or human prompt arrives.

Process events (exits, watch triggers, adaptive prompts) enter the same engine as external wakeup items, coalesced with chat nudges under the same cap and pause rules, and delivered only to the job owner and registered watch owners — never broadcast as raw output.

## Action log

A bounded in-memory ring buffer (1,000 entries, oldest evicted) records compact summaries of tool executions, worker lifecycle transitions, messages, and process outcomes. `relay_read_action_log` filters by handle and category (`tool`, `worker`, `message`, `process`) and paginates forward with `after_seq` (default limit 50, max 200). Summaries are single-line and bounded; process summaries never contain commands, arguments, input, or output. The log itself is self-excluded from recording.

## Working norms

Send a message that needs a reply, then end your turn and wait for the wakeup — never poll or sleep, and never send empty acknowledgments. Keep one conversation per specialist and task. On a resumed session, spawned workers, conversations, and the log start empty: re-check `relay_list_agents` before assuming anyone is online.
