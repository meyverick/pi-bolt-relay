---
okf_version: "0.2"
type: WikiPage
title: Pi-Bolt Relay Wiki
tier: beginner
status: draft
---

# Pi-Bolt Relay Wiki

Pi-Bolt Relay is an opt-in multi-agent coordination extension for pi-bolt. Ordinary pi-bolt sessions are untouched; starting with `--relay` turns the foreground session into an `@lead` coordinator that staffs specialists from `./.agents/`, spawns them as in-process workers, exchanges asynchronous messages with automatic wakeups, and supervises background processes through a single lazy Rust sidecar.

## Start here

- [Getting started](getting-started.md) — install from source, compile in, first relay session, and the starter team example.
- [Architecture](architecture.md) — dormancy, the controller, workers, and the supervisor sidecar at a glance.
- [Agents and skills](agents-and-skills.md) — persona frontmatter, roster rules, skill tiers, and managed-file reconciliation.
- [Messaging and wakeups](messaging-and-wakeups.md) — the `relay_*` coordination tools, cursors, wakeup coalescing, and the action log.
- [Process supervision](process-supervision.md) — the five process tools, lifetimes, watches, and sidecar binary resolution/publishing.
- [Verification](verification.md) — what the check lanes prove, and what is honestly still unverified.

## The short version

- No `--relay`, no relay: zero tools, zero files written, zero background work in solo sessions.
- `@lead` (also `@main`) coordinates; specialists are durable personas under `./.agents/<slug>/`, never one-off task personas.
- Workers are real in-process pi-bolt sessions sharing the coordinator's model runtime, inheriting user extensions by default, with linked session files.
- Messaging is in-memory and asynchronous: send, end your turn, and let wakeups bring replies to you.
- Background processes run only from explicit `--relay` starts in trusted projects, under a tiny Rust supervisor that cleans up process trees when the session ends, even if pi-bolt is killed. See [Limits](process-supervision.md#limits) for the exceptions.
