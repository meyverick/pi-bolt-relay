# Getting started

## Prerequisites

- pi-bolt (Pi 1.10.0 or compatible). Pi-Bolt Relay targets pi-bolt only; it is not a stock Node-based Pi extension.
- Bun for building from source, and the Rust toolchain (`cargo`) if you build the supervisor sidecar from this repository.

## Install and compile in

Install the package, then compile it into your pi-bolt binary so it loads with zero measurable startup cost:

```bash
pi-bolt install npm:@meyverick/pi-bolt-relay   # or your team's usual install path
pi-bolt compile
```

Compiling in is what the package is optimized for: split ESM modules well under the ahead-of-time size cap, read-only message handling so pi-bolt keeps its request cache on long sessions, and no top-level SDK value imports (the SDK module itself is lazy-imported only when a worker first spawns).

## Your first relay session

```bash
cd your-project
pi-bolt --relay
```

What happens on a trusted start:

1. The foreground session becomes `@lead` (also reachable as `@main`) and gains the relay tool suite plus the `/relay` command.
2. Shared guidance is reconciled to `.agents/RELAY-AGENTS.md` and the packaged lead workflow skills to `.agents/lead/skills/` — both are package-managed (see [Agents and skills](agents-and-skills.md)); foreign files are never overwritten.
3. A valid project `.agents/lead/AGENTS.md` overrides the packaged coordinator persona. An invalid one fails startup with its validation errors.
4. Background process supervision is authorized for this session only (explicit `--relay` plus trusted project). The supervisor binary itself starts lazily on the first process launch.

Without `--relay`, and without a remembered relay persona in the session, nothing activates: no tools, no files, no sidecar. Resuming a relay session without `--relay` restores coordination (persona, roster, Messenger) but never process supervision.

## Try the starter team

The `examples/delivery-team/` folder contains copy-ready `@backend` and `@frontend` personas plus a shared `relay-propose` planning skill. Copy its `.agents/` folder into a project and start `pi-bolt --relay` there to try the staffing → authoring → tasking loop with the packaged lead skills.

## Building from source

```bash
cd modules/pi-bolt-relay
bun install
bun run check
```

`bun run check` runs formatting, lint (including Rust clippy), the full TypeScript test suite (including real-SDK integration tests and real-sidecar tests), Rust tests, the TypeScript build, the Cargo build, and a smoke script that loads the built entrypoint and proves dormancy, activation, a real worker spawn, and a supervised launch. See [Verification](verification.md) for exactly what is covered.
