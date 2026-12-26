---
okf_version: "0.2"
type: WikiPage
title: Process supervision
tier: advanced
status: draft
---

# Process supervision

## The gate

The five `relay_*_process` tools exist only in sessions started explicitly with `pi-bolt --relay` in a trusted project. Ordinary sessions, untrusted projects, resumed sessions started without `--relay`, and dormant sessions never register them and never spawn the supervisor. Every launch rechecks authorization. Spawned workers receive the same tools under the same gate (the hub's decision, rechecked per launch).

## Tools

| Tool | Purpose |
| --- | --- |
| `relay_launch_process` | start a command asynchronously; returns a job ID immediately |
| `relay_read_process` | cursor (per-agent), head, tail, PTY screen snapshot, or pattern search reads |
| `relay_send_process_input` | serialized `text`/`line`/`key`/`eof` input with optional `expected_revision` guard |
| `relay_watch_process` | personal one-shot/recurring watches: output, screen, loopback HTTP/TCP, file, elapsed, inactivity, terminal |
| `relay_manage_process` | list, status, bounded stop, and ownership transfer |

Launch semantics: literal `argv` (never a shell), effective-`PATH` executable lookup, authorized `cwd`, sanitized environment (hub credential variables are stripped). Pipe mode is the default with split stdout/stderr; PTY mode is explicit with merged output, key chords (`Up`, `Ctrl+C`, …), resize, and clean plain-text `vt100` snapshots bounded to 100×240. A PTY initialization failure starts nothing and never falls back to pipes. Adaptive prompt detection (`possible_input`) only hints — it never sends input automatically.

## Lifetimes and ownership

There are no per-job privacy modes, grants, or leases: every live participant can list, inspect, watch, send input to, and stop any job in the session. Ownership governs only notification routing and lifetime teardown:

- **`session` lifetime (default):** when the launching worker departs, the job keeps running and its notification ownership (plus any undelivered events) transfers to the coordinator. `relay_manage_process` with `action: "transfer"` moves ownership to any live participant.
- **`agent` lifetime:** the job stops cleanly when its launcher departs, even after an ownership transfer.
- Yielding a turn never stops either lifetime. Despawn results report `stopped_agent_jobs` and `transferred_session_jobs`; `/relay processes` lists real jobs with owners.

The coordinator footer counts running and stopping supervised jobs alongside agents and unread messages. It stays visible while any supervised process runs — even with no workers spawned and nothing unread — and refreshes on launch, exit, stop, and supervisor crash, not only on agent events.

Output storage is bounded in the sidecar (256 KiB hot RAM per job, spill to private temp storage outside the project, 8 MiB per job / 64 MiB per session quotas) with evictions reported explicitly as gaps/truncation — bulk output never crosses the control pipe unsolicited, and draining never stalls a verbose child.

## The sidecar binary

One lazy Rust binary per session, spawned on first launch over inherited NDJSON pipes (protocol `v: 1`; see `supervisor/PROTOCOL.md` in the source tree). On host exit — including `SIGKILL` — the sidecar detects control-pipe EOF, tears down every managed process tree (POSIX process groups; Windows kill-on-close Job Objects assigned while suspended), deletes spill files, and exits. Honest limit, reported in-band: a POSIX descendant that calls `setsid()` leaves its process group; if it keeps an inherited stream open, cleanup reports `incomplete`, otherwise it may be undetectable.

Binary lookup precedence in `SidecarClient`:

1. `PI_RELAY_SUPERVISOR_BIN` environment override (local development);
2. the installed platform optional dependency `@meyverick/pi-bolt-relay-supervisor-<platform>-<arch>`;
3. local Cargo output under `supervisor/target/{release,debug}/` (source checkouts), honoring `CARGO_TARGET_DIR`;
4. otherwise launches fail with an explicit missing-binary diagnostic — children are never run uncontained, and Messenger/workers keep working.

## Limits

- **If the supervisor itself crashes or is killed**, the processes it started keep running on macOS and Linux, and their temporary output files stay behind. Ending or killing pi-bolt does clean up.
- **A detached child can escape.** A process that calls `setsid()` leaves the group the supervisor terminates.
- **Readiness checks** reach this machine only, over plain HTTP or TCP. HTTPS is not supported.
- **Windows** code type-checks but has never been run.

## Publishing the platform packages

`packages/` holds one manifest per Pi-Bolt release target (`linux-x64`, `linux-arm64`, `darwin-arm64`, `win32-x64`), each declaring its `os`/`cpu`, `LICENSE`, and `THIRD_PARTY_NOTICES.txt` so package managers install only the matching binary.

`.github/workflows/publish.yml` automates the release from `meyverick/pi-bolt-relay` using npm Trusted Publishing (OIDC):

1. A four-target native runner matrix (`ubuntu-latest`, `ubuntu-24.04-arm`, `macos-latest`, `windows-latest`) runs `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, native `cargo test`, and `cargo build --release`.
2. Each target runs `bun scripts/stage-supervisor-package.ts --target <target>` to stage the release binary and verify manifest, version parity, `LICENSE`, and `THIRD_PARTY_NOTICES.txt`, then publishes `@meyverick/pi-bolt-relay-supervisor-<target>` idempotently with `--provenance`.
3. Once all four platform jobs pass, the root job runs `bun run check` (`format`, `lint`, `test`, `build`, `aot`, `smoke`) and publishes `@meyverick/pi-bolt-relay` (with `prepack` ensuring `dist/` is freshly generated).

For source checkouts without published optional dependencies, `bun install --frozen-lockfile` tolerates missing optional dependencies and `SidecarClient` falls back to `supervisor/target/{release,debug}/` or `PI_RELAY_SUPERVISOR_BIN`.
