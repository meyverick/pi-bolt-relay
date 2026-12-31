---
okf_version: "0.2"
type: WikiPage
title: Verification
tier: master
status: draft
---

# Verification

## Check lanes

`bun run check` in `modules/pi-bolt-relay/` runs, in order:

1. **format** — Biome format check plus `cargo fmt --check` for the supervisor.
2. **lint** — embedded-resource generation, Biome lint, `tsc --noEmit`, and `cargo clippy --all-targets -- -D warnings`.
3. **test** — generation, a fresh Cargo build of the sidecar (`scripts/build-supervisor.ts`), the full Bun test suite, and `cargo test`.
4. **build** — generation, split-ESM `tsc` emit to `dist/`, the Cargo build, and the AOT-readiness audit (`scripts/aot-audit.ts`, also runnable standalone as `bun run aot`): zero top-level value imports of `@earendil-works/pi-coding-agent` (TS AST scan; the single lazy dynamic import inside the worker manager is allowed and reported), every `dist/*.js` below 256 KB, no static host import in built output, the `messages: "read-only"` package contract, and a runtime probe that drives the built extension against deep-frozen host messages/entries.
5. **smoke** — loads the built `dist` entrypoint against a fake host and proves: dormancy without `--relay` (zero tools, zero writes), activation with tools/persona/reconciliation/roster privacy, a real worker spawn/wake/despawn against a faux provider, and a supervised launch/read/list/stop against the real sidecar.

The workspace harness (`modules/scripts/check.ts`) discovers this package and runs the same `format`/`lint`/`test`/`build` scripts plus `scripts/smoke.ts`. Tests against the real sidecar fail — never skip — when the binary is missing, and the test lane builds it first so a clean clone is covered.

## What the tests exercise

- **Unit:** frontmatter/roster validation and privacy, reconciliation (trusted, foreign, drift, symlink, untrusted, home-directory guard), conversations (isolation, independent cursors), action log (ring eviction, filters, pagination), wakeups (settle coalescing, cap, abort pause/resume), tool schemas and identity non-spoofing, sidecar client (lazy spawn, lookup precedence, crash recovery) with a fake binary, process policy (cursors, watch routing, lifetimes, input serialization) with a stub client, and UI renderers (frozen line builders, cached components).
- **Real SDK integration:** actual `createAgentSession`/`DefaultResourceLoader`/`SessionManager` from `@earendil-works/pi-coding-agent` 1.10.0 with faux model providers — end-to-end coordinator↔worker messaging with linked session headers, allow-all extension inheritance, `excludeExtensions` opt-out in all naming forms, `metadata.tools` allowlists that still permit replies, untrusted-project isolation (no project extensions/skills reach workers), built-relay-installed stripping with concurrent spawns (exactly one relay tool set, no nested hub), `session_shutdown` emission to worker extensions, unknown-model spawn failure, and reload isolation (workers disposed, clean re-activation).
- **Real sidecar integration:** pipe/PTY launch through the policy (cursor reads, streams, search, line/EOF input semantics, menu key handling with clean snapshots), and a host-`SIGKILL` test proving a TERM-ignoring grandchild group and the sidecar itself do not survive.
- **Rust:** `cargo test` covers protocol framing, containment, literal argv, PTY/screen behavior, quotas/eviction reporting, watches and probes, and EOF/shutdown teardown.

Build hygiene is also enforced: every emitted `dist/*.js` module is far below pi-bolt compile's 256 KB per-module cap (largest is the embedded-resources module at ~69 KB of source), the package has zero inline lint/type suppressions, and `bun install --frozen-lockfile` from a clean copy (with the platform optional dependencies still unpublished) succeeds.

## Live pi-bolt verification (linux-x64 container)

`scripts/live-pi-bolt/run-live.mjs` runs the full task-7.2 harness against the published pi-bolt 1.6.0 on linux-x64 inside a disposable local Linux container (the development host is Intel macOS, which has no native pi-bolt binary), driving a loopback stub OpenAI-compatible model — no real LLM credentials. The harness starts with a fail-fast stub sanity round-trip, runs the main lane in a `--init` container (PID 1 reaps zombies), and reruns the cargo lane in a second `--init`-less container. Final results from current sources:

- **Install + compile:** pi-bolt 1.6.0 via the official npm package downloads the linux-x64 build with signature verification on first run. `pi-bolt compile` refuses npm-owned installs by design, so the compile lane uses the official installer; the relay package compiles in with zero skipped modules (`compile --status` confirms). Peak process-tree RSS sampled during compile: 3728 MiB for a trivial one-file extension vs 3654 MiB for the relay package (−74 MiB, i.e. within sampling noise) — the multi-GiB compile requirement is pi-bolt's own AOT cost, not relay's (which is why a ~3.8 GiB VM OOM-kills the compiler even before relay-specific work).
- **Solo hygiene:** with the compiled-in extension installed and no `--relay`, `PI_TIMING=1` startup totals are on par with an extension-free stock binary (last-group TOTAL medians: relay 3 ms vs baseline 1 ms; raw relay [3,3,2], baseline [1,1,2]), the model-visible tool list contains zero `relay_*` tools, and no supervisor sidecar process exists while a delayed stub response holds the session open.
- **Message integrity:** `PI_CHECK_MESSAGES=1` reported no host-message mutations across solo, untrusted, and full relay runs inside the compiled binary. That check proves less than it appears to: the host only checks extensions that *declare* messages read-only, so a clean report cannot show that `messagesImmutable()` is true — an undeclared extension is never checked, it simply turns the request cache off for that session. The harness therefore also runs a falsifiable `messages-immutable` phase: a probe extension (placed in the agent dir before `pi-bolt compile` and declaring read-only itself, so spawned workers inherit the declaration) walks the live-session registry while both workers are up and reports `extensionRunner.messagesImmutable()` for the lead and each worker. Against the pre-fix sources this caught exactly what `PI_CHECK_MESSAGES` could not — lead `true`, both workers `false`, with the inline relay-worker extension the sole offender. On current sources the lead and both workers report `true` with no offending extensions, and `PI_CHECK_MESSAGES=1` remains clean.
- **Trust:** an untrusted project loads no project-local extension or persona skills, exposes no process tools, and writes nothing under `.agents/`. Trusted relay was established through pi-bolt's real headless mechanisms — the persisted trust store (`trust.json`, the file the interactive prompt writes; RPC startup never surfaces the prompt) and `defaultProjectTrust: "always"` — after which two workers exchanged messages (`A_PING` → `A_TO_B_HELLO` → `B_TO_LEAD_HELLO`), supervised pipe and PTY jobs were read back (`PIPE_OK` / `PTY_OK`), terminal wakes arrived as `[relay process] <id> exited (success)`, and despawn plus orderly shutdown left no supervisor behind. SIGKILLing pi-bolt mid-job left zero supervisor or grandchild processes (20 s poll).
- **Interactive `/reload` (final):** a Python PTY driver (`scripts/live-pi-bolt/tui-reload.py`) drives the compiled TUI in a `--relay` session with a live worker and a supervised `sleep 30` job, sends `/reload`, and verifies the `Reloaded keybindings...` banner, old supervisor + job PID exit, old worker absence, and a working respawn/relaunch/read afterwards with relay tools registered exactly once, `PI_CHECK_MESSAGES=1` clean, and the `/relay` footer displaying the running supervised-process count (`relay: 1 agent | 0 unread | 1 process`) while `sleep 30` was live. (RPC prompts never dispatch slash commands — verified — so reload is only scriptable through the real TUI.)
- **Native Linux suites (final):** `cargo test` passes 53/53 (30 unit + 17 + 6 integration) **both** with `--init` and in the `--init`-less lane; the pinned Bun lane (`with-supervisor-env`) passes 178/178 including host-SIGKILL descendant cleanup. (An earlier provisional run's descendant failures were non-reaping-PID-1 zombie artifacts under `sleep infinity` as PID 1, plus a since-fixed zombie-detection weakness in the supervisor; with a reaping init — and, after the fix, without one — teardown is clean.) The AOT audit also passes in-container against the Linux-built `dist/`. Final harness verdict: 11 phases, 65 checks, 0 failures (orchestrator and cargo no-init lane both exit 0).

## Honestly unverified

- Live interactive `pi-bolt` session verification on Windows (`win32-x64`), Apple Silicon (`darwin-arm64`), and Linux ARM64 (`linux-arm64`): live `pi-bolt 1.6.0` verification ran on `linux-x64`; native Rust `cargo test` across all four targets is wired in `.github/workflows/ci.yml` and `.github/workflows/publish.yml`.
- End-to-end `pi-bolt install npm:@meyverick/pi-bolt-relay` + `pi-bolt compile` against the live npm registry (verified locally against source checkout; live npm install verification runs once v0.1.0 is published).
- Long-session memory behavior with many concurrent workers under a compiled binary.
- The 0.2.0 delivery flow (verification through a `verifier`, fresh-subagent final audit): it is instruction text whose presence is tested. No live multi-agent delivery has run with it, and the expected reduction in the lead's token cost is unmeasured.
