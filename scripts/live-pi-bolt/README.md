# Live pi-bolt verification (task 7.2)

Runs the published `pi-bolt` 1.6.0 linux-x64 binary against this package
on a supported target from a disposable local container, because the
development host (Intel macOS) has no native pi-bolt binary.

```bash
cd modules/pi-bolt-relay
node scripts/live-pi-bolt/run-live.mjs [--keep]
```

The podman machine is started if needed but never stopped or
reconfigured by the harness (other lanes may share the VM).

- `run-live.mjs` (host) builds `Containerfile.live` (Rust + Bun +
  Node/npm), snapshots the current module sources (excluding
  `node_modules/`, `dist/`, `supervisor/target/`, macOS `._*`
  AppleDouble files), runs
  `in-container.mjs` in a labeled disposable container (with `--init`,
  so PID 1 reaps zombies), prints the per-check results, and removes
  exactly what it created. It never touches pre-existing containers,
  images, or volumes. A second, `--init`-less container then reruns
  only the cargo lane, proving supervisor teardown also holds when
  PID 1 never reaps.
- `in-container.mjs` (runs under Bun inside the container) starts with
  a fail-fast stub round-trip sanity check, installs
  pi-bolt 1.6.0 through the official npm package with checksum
  verification on first run (falling back to the official installer),
  builds the module and Rust sidecar natively (`cargo test` on
  linux-x64 twice: in the `--init` container and in the `--init`-less
  lane), runs the AOT audit and the pinned supervisor test lane, then verifies against
  the package installed into an isolated agent dir:
  `pi-bolt compile` with zero skipped relay modules (recording peak
  process-tree RSS for a trivial extension vs the relay package),
  `PI_TIMING=1`
  solo-session overhead and zero relay tools without `--relay`,
  `PI_CHECK_MESSAGES=1` cleanliness (which only checks extensions
  that already declared read-only messages, so it cannot see an
  undeclared inline extension), a `messages-immutable` check driven
  by a probe extension in the relay agent dir that declares read-only
  messages itself and reports `extensionRunner.messagesImmutable()`
  for the lead and both live workers (each must be `true`), an
  untrusted-project phase
  (project-local code/personas load nothing), a trusted `--relay` RPC
  phase (trust via the persisted store and `defaultProjectTrust`;
  two workers chatting,
  supervised pipe + PTY processes, despawn/shutdown),
  an interactive-TUI `/reload` phase (`tui-reload.py` drives the
  compiled TUI under a PTY with a live worker and supervised job,
  then asserts the old worker/sidecar are gone and spawn/launch work
  again with tools registered exactly once),
  and a SIGKILL phase proving zero orphaned descendants.

No real LLM credentials are used: a loopback stub OpenAI-compatible
server scripts the tool calls. Full per-phase logs and `results.json`
are written under `/work/run/` inside the container and copied back
to the scratch directory printed at the end of the run.
