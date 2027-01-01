---
okf_version: "0.2"
type: WikiPage
title: Getting started
tier: beginner
status: draft
---

# Getting started

## Prerequisites

- pi-bolt 1.6.0 (Pi 1.10.0) or newer. Pi-Bolt Relay targets pi-bolt only; it is not a stock Node-based Pi extension.
- For source installs only: Bun and a stable Rust toolchain (`cargo`).

## Install from npm

```bash
pi-bolt install npm:@meyverick/pi-bolt-relay
```

Installing from npm pulls the matching platform supervisor package (`@meyverick/pi-bolt-relay-supervisor-<platform>-<arch>`) automatically for `linux-x64`, `linux-arm64`, `darwin-arm64`, and `win32-x64` — no local Rust toolchain is required.

## Install from source

```bash
git clone https://github.com/meyverick/pi-bolt-relay.git
cd pi-bolt-relay
bun install
bun run build
pi-bolt install "$PWD"
```

Keep the checkout: pi-bolt loads the extension from it and finds the supervisor under `supervisor/target/`. `bun run build` produces a debug supervisor; `bun scripts/build-supervisor.ts --release` produces the optimized one.

## Compile it in (optional)

```bash
pi-bolt compile
```

Compiling in avoids loading the extension from its files at every start. It depends on how pi-bolt was installed:

- **Linux and Apple silicon, installed with the pi-bolt installer:** works. It needs roughly 4 GB of free memory, which is pi-bolt's own requirement; the compiler was killed on a 3.8 GB machine.
- **Installed with the npm package:** pi-bolt refuses to compile.
- **Windows:** `pi-bolt compile` does not work with an installed pi-bolt; compiling in requires building pi-bolt from its source checkout. Without it the extension loads at run time.

## Your first relay session

```bash
cd your-project
pi-bolt --relay
```

What happens on a trusted start:

1. The foreground session becomes `@lead` (also reachable as `@main`) and gains the relay tool suite plus the `/relay` command.
2. The shared guidance, lead persona and lead workflow skills come from the installed package — nothing is written into your project (see [Agents and skills](agents-and-skills.md)). Unchanged copies written by earlier versions are deleted once; edited or foreign files are kept.
3. A project `.agents/lead/AGENTS.md` is ignored with a warning (the packaged coordinator persona is used); put project rules in the workspace `AGENTS.md`. Your own skills under `.agents/lead/skills/` still load beside the packaged ones.
4. Background process supervision is authorized for this session only (explicit `--relay` plus trusted project). The supervisor binary itself starts lazily on the first process launch.

Without `--relay`, and without a remembered relay persona in the session, nothing activates: no tools, no files, no sidecar. Resuming a relay session without `--relay` restores coordination (persona, roster, Messenger) but never process supervision.

## Try the starter team

The `examples/delivery-team/` folder contains copy-ready `@backend` and `@frontend` personas plus a shared `relay-propose` planning skill. Copy its `.agents/` folder into a project and start `pi-bolt --relay` there to try the staffing → authoring → tasking loop with the packaged lead skills.

## Building from source

```bash
cd packages/pi-bolt-relay
bun install
bun run check
```

`bun run check` runs formatting, lint (including Rust clippy), the full TypeScript test suite (including real-SDK integration tests and real-sidecar tests), Rust tests, the TypeScript build, the Cargo build, and a smoke script that loads the built entrypoint and proves dormancy, activation, a real worker spawn, and a supervised launch. See [Verification](verification.md) for exactly what is covered.
