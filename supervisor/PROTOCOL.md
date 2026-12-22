# pi-bolt-relay-supervisor — Wire Protocol v1 (`v: 1`)

Field-level contract between the TypeScript host (`pi-bolt --relay`) and the
single lazy Rust sidecar binary `pi-bolt-relay-supervisor`. The TypeScript
client and tool schemas are built from this document; it must match the Rust
code exactly.

Transport: process **stdin/stdout NDJSON** (one UTF-8 JSON object per line,
`\n`-terminated), inherited pipes only. The sidecar never writes anything else
to stdout. Stderr of the sidecar process is reserved for fatal diagnostics and
MUST be ignored by the host. All `*_ms` timestamps are Unix epoch milliseconds
(`u64`). All byte offsets are absolute, half-open `[start, end)` ranges within
a named stream's total written history (never within the retained window).

## Ownership neutrality (read this first)

The sidecar is **owner-neutral**. It has no notion of agents, handles,
lifetimes (`session` vs `agent`), per-agent read cursors, watch subscribers,
or file-path authorization. All of that lives in the TypeScript host
(`ProcessPolicy`), which:

- owns job → launcher/owner mapping, lifetime teardown and handoff,
- keeps one read cursor per agent (it passes explicit `offset`s here),
- scopes watches per agent (it records which agent registered each
  `watch_id` and routes `watch_triggered` events only to that agent),
- authorizes file-watch paths and `cwd`s before sending them here.

Consequences for the protocol: every job is equally visible/controllable,
watch events carry only `job_id` + `watch_id` (no subscriber), and the
sidecar never stops a job because an agent departed — the host sends `stop`
and/or `dispose_job`. Tool parameters from design Decision 3 that are
host-side only (`lifetime`, `to_handle`, per-agent `mode: "cursor"`) are
translated by the host into the ops below; everything else is expressible:
`command/args/cwd/env/mode/cols/rows/timeout_ms/notify_mode/watches` (launch),
offset reads + `tail_bytes` + `max_lines` + search params (read/search),
`kind/data/keys/expected_revision` (input), watch specs (watch ops).

## Framing and message envelopes

Requests (host → sidecar), one per line:

```json
{ "id": 1, "v": 1, "op": "launch", ...op-fields }
```

- `id` — host-chosen `u64` echoed verbatim in the response. Requests are
  processed and answered **in order**; `id` exists for correlation/logging,
  not pipelining.
- `v` — protocol version; MUST be `1` when present (absent is accepted as 1).
- `op` — one of the ops below.

Success response:

```json
{ "id": 1, "ok": true, "result": { ...op-result } }
```

Error response (protocol-level failures only; per-op soft failures such as
stale input revision are successes with a `status` field):

```json
{ "id": 1, "ok": false, "error": { "stage": "spawn", "code": "executable_not_found", "message": "…" } }
```

- `stage` ∈ `validation | spawn | pty | unknown_job | watch | io | internal`.
- `code` — stable machine code (catalogue at the end of this document).
- `message` — bounded human-readable diagnostic, safe to show to a user.
  It may contain the requested command name but never environment values,
  secrets, or file contents.

A malformed line (invalid JSON, missing/non-string `op`, line > 4 MiB) yields
`{ "id": 0, "ok": false, "error": { "stage": "validation", "code": "malformed_request", … } }`
and the server stays alive. Unknown `op` → code `unknown_op` (id echoed when
parseable). Unknown extra fields in a request are ignored.

Async events (sidecar → host, no `id`), each with a strictly increasing
`seq` (`u64`, starting at 1) and `at_ms`:

```json
{ "v": 1, "event": "exited", "job_id": "job-3", "seq": 41, "at_ms": 1730000000000, ... }
```

## Common shapes

IDs are opaque strings: `job_id` = `job-<n>`, `watch_id` = `watch-<n>`
(per-sidecar monotonically increasing decimal counters, never reused).

```jsonc
// ProcessMode: "pipe" | "pty"
// Stream: "stdout" | "stderr" | "merged"   (pipe jobs have all three stores;
//                                            pty jobs only "merged")
// NotifyMode: "silent" | "lifecycle" | "custom" | "adaptive"
```

`Outcome` (exactly one terminal outcome per job, recorded once):

```jsonc
{ "kind": "success", "exit_code": 0 }
{ "kind": "failure", "termination": "exit_code", "exit_code": 5 }
{ "kind": "failure", "termination": "signal", "signal": "SIGKILL" }   // POSIX signal name
{ "kind": "failure", "termination": "exit_code", "exit_code": 1, "diagnostic": "…" } // Windows forced termination reports here
{ "kind": "spawn_failure", "diagnostic": "…" }
{ "kind": "timeout", "timeout_ms": 30000 }
{ "kind": "stopped", "reason": "requested" | "hub_shutdown" }
```

`Cleanup`: `{ "status": "complete" }` or
`{ "status": "incomplete", "diagnostic": "…" }` — reported honestly when any
known descendant survives in the containment group, or when an output
stream is still held open after the group is gone (see Containment
limits for the undetectable fully-detached case). Already-dead zombie
members awaiting reaping by their parent (which, under a non-reaping
PID 1 such as `sleep infinity` containers, may never reap) are not
live survivors and do not make cleanup incomplete; live members are
still detected (Linux: /proc state scan, never reaping other
processes' children).

`Revision`: `u64`, starts at `0` at launch, increments on every accepted
output chunk appended, every PTY screen-fingerprint change, every accepted
input, and every resize. It is the `expected_revision` guard currency for
`send_input` and rides on `snapshot`/`possible_input` events.

### WatchSpec

Both launch-time `watches` and `watch_add` use:

```jsonc
{ "condition": { … }, "recurrence": "once" | "recurring" }   // recurrence default "once"
```

Conditions (discriminated by `kind`):

| kind | fields | notes |
|---|---|---|
| `output` | `query` (string), `match?` `"literal"\|"pattern"` (default `"literal"`), `stream?` | streaming match over chunk-spanning bytes; pipe defaults to both stdout+stderr unless `stream` set; PTY requires `stream:"merged"` (or omitted) |
| `screen` | `query`, `match?` | PTY only; evaluated on every screen change, bounded 100×240 text |
| `http` | `url`, `deadline_ms` (1..120000) | loopback only (`localhost`, `127.0.0.0/8`, `::1` as literals; no DNS, no credentials, `http://` only — `https://` is refused `unsupported_scheme`). Redirects are never followed (3xx ⇒ `redirect_refused` watch_error). 2xx = ready; deadline without ever becoming ready ⇒ `watch_error/probe_timeout` and the watch is removed (both recurrences) |
| `tcp` | `host`, `port` (1..65535), `deadline_ms` | literal loopback host only (`localhost` pinned to `127.0.0.1`); connect success = ready; deadline without ever becoming ready ⇒ `watch_error/probe_timeout` and the watch is removed (both recurrences) |
| `file` | `path`, `change`: `"created"\|"modified"` | polled every 250 ms via `stat`; path authorization is the host's job (see neutrality) |
| `elapsed` | `duration_ms` (1..2147483647) | fires once per interval after registration; recurring re-arms |
| `inactivity` | `duration_ms` | fires after `duration_ms` with no output bytes on the job; any output resets; recurring re-arms from fire time |
| `terminal` | — | fires exactly once when the job finalizes (or immediately if it already has) |

`query` constraints: 1..1024 chars, non-blank, no NUL. `match:"pattern"` is
the Rust `regex` crate (linear-time, compiled-size bounded to 1 MiB);
invalid patterns are a validation error at registration time.

## Ops

### `hello` — `{}` →
```jsonc
{ "protocol": 1, "pid": 12345, "platform": "macos",          // target_os
  "containment": "posix_process_group" | "windows_job_object",
  "limits": { "hot_bytes_per_job": 262144, "job_bytes": 8388608,
              "session_bytes": 67108864, "active_jobs": 16, "retained_jobs": 128,
              "watches_per_job": 32, "watches_per_session": 256,
              "input_queue_per_job": 32, "max_read_bytes": 1048576,
              "max_line_bytes": 4194304 } }
```

The three byte quotas are **configurable via the sidecar process
environment** (read once at startup; no protocol change for the host):

| variable | default | bounds | meaning |
|---|---|---|---|
| `PI_RELAY_SUPERVISOR_HOT_BYTES_PER_JOB` | 262144 (256 KiB) | 4096..268435456 | RAM-held bytes per job before spilling |
| `PI_RELAY_SUPERVISOR_JOB_BYTES` | 8388608 (8 MiB) | 65536..1073741824 | retained bytes per job (RAM + spill) |
| `PI_RELAY_SUPERVISOR_SESSION_BYTES` | 67108864 (64 MiB) | 65536..8589934592 | retained bytes across all jobs in the session |

Values are decimal bytes. Invalid (unparseable) or out-of-bounds values
safely fall back to that variable's default. Consistency is then
clamped: effective hot ≤ job, and effective session ≥ job. `hello`
reports the **effective** values actually in force.

### `launch` →
Request fields:

| field | type | req | meaning |
|---|---|---|---|
| `command` | string | ✔ | literal executable: bare name (effective-PATH lookup), relative path with separator (cwd-anchored), or absolute. Never a shell |
| `args` | string[] | | default `[]`; each ≤8192 chars, ≤128 entries, no NUL; passed verbatim as `argv[1..]` (`argv[0]` is `command` as given) |
| `cwd` | string | | default: sidecar's cwd. Must be an existing directory |
| `env` | object<string,string> | | when present, the **complete** child environment (after sanitization below); when absent, the sidecar's sanitized inherited environment. Keys non-empty, no `=`/NUL; values no NUL |
| `mode` | `"pipe"\|"pty"` | | default `"pipe"` |
| `cols`,`rows` | int | | PTY only; defaults 80×24; ranges 1..240 / 1..100 |
| `timeout_ms` | int | | 1..2147483647; job stops with outcome `timeout` at the deadline |
| `notify_mode` | NotifyMode | | default `"adaptive"` for PTY, `"custom"` for pipe. Only `"adaptive"` enables `possible_input` prompt events; stored & echoed in `status` otherwise |
| `label` | string | | ≤256 chars, stored & echoed in `status` |
| `watches` | WatchSpec[] | | default `[]`; validated as a batch **before** spawn — any failure aborts the launch starting nothing |

Environment sanitization: request env and inherited env both have these keys
removed case-insensitively before use: `PI_TEAM_HUB_URL`, `PI_TEAM_TOKEN`,
`PI_TEAM_AGENT`, `PI_TEAM_SESSION_ID`, `PI_RELAY_HUB_URL`, `PI_RELAY_TOKEN`,
`PI_RELAY_AGENT`, `PI_RELAY_SESSION_ID`. Executable resolution uses the
effective env's `PATH`/`PATHEXT`; if the effective env has no `PATH`, the
host (sidecar) parent env supplies `PATH` *for resolution only* (executed env
unchanged). Resolution rules (bare-name search order, cwd-first on Windows,
PATHEXT probing, POSIX default `/bin:/usr/bin` when PATH unset) mirror
`modules/team/src/process-executable.ts`.

Result:
```jsonc
{ "job_id":"job-1", "mode":"pipe", "state":"running", "pid": 5150,
  "revision": 0, "started_at_ms": 1730000000000,
  "notify_mode": "custom",
  "containment_note": "…" ,          // POSIX only; see Containment limits
  "watches": [ { "watch_id": "watch-1" }, … ] }  // omitted when none
```
Errors: `validation/*` (bad fields, bad watch batch, `screen` watch or
`stream:"merged"` mismatch on a pipe job, non-loopback probe, bad pattern),
`spawn/executable_not_found | not_executable | interpreter_required | cwd_not_found | cwd_not_directory | fork_failed`,
`pty/pty_init_failed` (PTY allocation failed; **no child was started and
there is no pipe fallback** — pipe launches keep working),
`validation/job_quota_exceeded` ≥16 active jobs, `watch/watch_quota_exceeded`.

A command that exits before the response is written still resolves normally:
its `job_id` reaches exactly one terminal `Outcome` (see `exited`/`status`).

### `send_input` →
`{ job_id, kind: "text"|"line"|"key"|"eof", data?, keys?, expected_revision? }`

- `text`: `data` (required, may be `""`) written verbatim as UTF-8.
- `line`: `data` + terminator — `"\n"` in pipe mode, `"\r"` in PTY mode.
- `key`: PTY only. `keys` (1..64 key names) wins over `data` (single key
  name). Vocabulary: `Up Down Left Right Enter Escape Tab Backspace Delete
  Home End PageUp PageDown` and `Ctrl+A`…`Ctrl+Z`
  (byte = letter − 64). Encoded as one atomic write.
- `eof`: pipe — closes child stdin after all queued input is written;
  subsequent writes ⇒ `closed`. PTY — sends one `0x04` (Ctrl+D) byte and
  does **not** close.

Writes are serialized per job through a bounded queue (32 pending; accepted
writes never interleave). Result is always a success envelope with soft
status (unknown job is a protocol error `unknown_job`):

```jsonc
{ "status": "ok" | "stale" | "closed" | "busy" | "unsupported",
  "revision": <current revision after this op> }
```
`stale` = `expected_revision` mismatch (**no bytes sent**); `closed` = EOF
already sent or job exited; `busy` = input queue full; `unsupported` = `key`
on a pipe job, or any unknown key name (nothing sent). Any accepted input
rearms adaptive prompt detection.

### `read` →
`{ job_id, stream?, offset?, tail_bytes?, max_bytes?, max_lines? }`
Defaults: stream = `stdout` (pipe) / `merged` (PTY); `max_bytes` 32768
(range 1..1048576); `max_lines` range 1..1000.
Start selection: `offset` (absolute) wins; else `tail_bytes` ⇒
`written − tail_bytes`; else `retained_from` (head of retained window).
`max_lines` keeps at most that many lines from the window start (cut after
the Nth `\n` when present). Explicit `stdout`/`stderr` on a PTY job (or
`merged` semantics mismatches) → `validation/stream_mode_mismatch`.

Result:
```jsonc
{ "job_id", "stream", "start", "end",          // returned byte range [start,end)
  "written", "retained_from",                   // stream totals
  "text": "…",                                  // lossy UTF-8 of the returned bytes
  "bytes_b64": "…",                             // base64 of the exact returned bytes
  "truncated": bool,                            // true iff eviction cut the requested window OR max_bytes/max_lines cut short of `written`
  "gaps": [ { "stream", "start", "end" }, … ] } // evicted ranges intersecting the request
```
Reads never move any cursor — there are none here; the host owns cursors.
A head read (no `offset`, no `tail_bytes`) requests from offset 0, so
after eviction it reports the evicted `[0, retained_from)` range in
`gaps` with `truncated: true`. `truncated` is true whenever the
returned range ends before `written` because `max_bytes`/`max_lines`
cut it, or the requested window was cut by eviction.

### `search` →
`{ job_id, query, match?, stream?, offset?, limit?, max_bytes?, context_lines? }`
Defaults: `stream` absent ⇒ all streams of the job (pipe: stdout+stderr —
never the duplicate `merged` store; PTY: merged); `offset` default 0
(clamped up to `retained_from`, with the evicted range reported in `gaps`);
`limit` default 100 (1..1000); `max_bytes` default 32768 (1..1048576) total
text budget; `context_lines` default 0 (0..20). `match:"pattern"` uses the
Rust `regex` (bytes) engine compiled multi-line with CRLF tolerance
(`^`/`$` anchor at line boundaries in LF and CRLF streams alike — the
same line-oriented semantics apply to pattern output/screen watches);
matches never span an eviction gap.

Result:
```jsonc
{ "matches": [ { "stream", "start", "end", "text", "before": [lines], "after": [lines] } ],
  "returned_count": n, "truncated": bool,
  "gaps": [ … ],                       // ≤100 ranges; overflow ⇒ truncated=true
  "next_offsets": { "stdout": 123, … },// per searched stream
  "continuation": bool }               // more matches may exist beyond this page
```
`text` may be truncated to the remaining byte budget (range `end` still
names the full match). Search never changes any read position.

### `snapshot` → PTY only (else `validation/unsupported_mode`)
`{ job_id }` →
```jsonc
{ "job_id", "revision", "text", "truncated", "cols", "rows",
  "cursor": [row, col], "alternate_screen": bool }
```
Plain text, ≤100 rows × 240 cols, no ANSI. `truncated` is true when the
underlying screen exceeded those bounds. Works after exit (final frame)
until `dispose_job`.

### `resize` → PTY only
`{ job_id, cols (1..240), rows (1..100) }` → `{ "job_id", "cols", "rows", "revision" }`.

### `watch_add` / `watch_remove` / `watch_list`
- `watch_add { job_id, watch: WatchSpec }` → `{ "watch_id", "watch": <normalized WatchSpec with defaults filled> }`.
  Initial evaluation: `output` watches scan the retained window
  (last 32 KiB) immediately; `screen` watches evaluate the current screen;
  `terminal` on an already-finalized job fires immediately. Errors as in
  `launch` watches.
- `watch_remove { job_id, watch_id }` → `{ "removed": bool }` (false if unknown).
- `watch_list { job_id }` → `{ "watches": [ { "watch_id", "condition", "recurrence", "created_at_ms" } ] }`.
Quotas: ≤32 watches/job, ≤256/session (`watch/watch_quota_exceeded`).

### `stop` →
`{ job_id, grace_ms? }` (default 2000, 0..2147483647) → `{ "job_id", "state": "stopping" | "exited" }`.
SIGTERM-equivalent to the containment unit now, SIGKILL-equivalent after
`grace_ms`. Idempotent: stopping an exited job returns `state:"exited"`.
The terminal `exited` event carries the outcome (`stopped/requested`, or
`timeout` when the deadline fired first).

### `dispose_job` →
`{ job_id, grace_ms? }` (default 2000) →
`{ "job_id", "disposed": true, "state": "disposed" | "disposing" }`.
Deletes retained output, screen, watches and spill files. On a running job
it initiates the same stop sequence and purges once finalized
(`state:"disposing"`; poll `status` — it becomes `unknown_job` when purged,
and the `exited` event still fires). Unknown job → error `unknown_job`.

### `status` → (addition beyond the Decision-5 core list; the host needs it)
`{ job_id }` →
```jsonc
{ "job_id", "mode", "label"?, "state": "starting"|"running"|"stopping"|"exited",
  "pid"?, "started_at_ms", "ended_at_ms"?, "duration_ms"?,   // last two when exited
  "outcome"?, "cleanup"?,                                   // when exited
  "revision", "notify_mode", "timeout_ms"?,
  "written": { "stdout": n, "stderr": n, "merged": n },      // PTY: only merged present
  "retained_from": { …same keys… },
  "watches": <count of live watches> }
```

### `list_jobs` →
`{}` → `{ "jobs": [ …status objects as above, lite… ] }` — full `status`
objects for every retained job (running and retained-exited), oldest first.

### `shutdown` →
`{}` → `{ "farewell": { "jobs_stopped": n } }`, then the sidecar stops every
job (SIGTERM→SIGKILL escalation), deletes all spill storage, flushes the
response, and exits `0`. The same teardown runs on clean control-pipe EOF.

## Events

| event | extra fields | when |
|---|---|---|
| `exited` | `outcome`, `cleanup`, `duration_ms`, `final_excerpt?` (last ≤2048 bytes of merged/stdout, lossy) | once, at finalization (after output drain ≤1 s and cleanup resolution) |
| `watch_triggered` | `watch_id`, `kind` (condition kind, or `"ready"` for http/tcp), `count`, `excerpt?` (≤2048 bytes; first match text), `stream?`, `terminal?` (for terminal watches: `{outcome, cleanup, duration_ms}`) | watch fires; `once` watches auto-remove |
| `watch_error` | `watch_id`, `code`, `message` | probe redirect (`redirect_refused`), or a probe reaching `deadline_ms` without ever becoming ready (`probe_timeout`; the watch is removed, both recurrences). Codes: `redirect_refused`, `probe_timeout` |
| `possible_input` | `kind`: `"confirmation"\|"prompt"\|"menu"`, `excerpt`, `fingerprint` (`"<epoch>:<kind>:<normalized line>"`), `revision` | adaptive prompts only; deduplicated per epoch+fingerprint, rearmed by accepted input; **never sends input** |

Prompt heuristics (ported from `modules/team/src/process-prompt.ts`,
trailing 8 KiB scan): confirmation = `[y/N]`, `[yes/no]`, `(y/n)`, or a line
ending in `continue|proceed|overwrite|replace|delete|discard?`; menu =
trailing block of ≥2 `^\s*\d{1,3}[.)]\s+\S` lines (header line is the
identity when it is itself a prompt); prompt = last line ending `": "`.
PTY jobs evaluate on screen settle (per output chunk); pipe jobs evaluate
when a chunk does not end with `"\n"`. Only when the job's `notify_mode`
is `"adaptive"` (default for PTY, opt-in for pipe).

Recurrence dedup: recurring `output` watches fire per chunk with the count
of new matches; recurring `screen` watches fire only when the match-set
fingerprint changes (absence rearms); recurring probes fire only on
transitions into ready; recurring `file`/`elapsed`/`inactivity` re-arm as
described per kind. All watchers are cancelled when their job is disposed
or the sidecar tears down.

## Storage, quotas, eviction

Per job: ≤256 KiB of output held in RAM by default (oldest bytes spill
to per-job segment files in a private temp directory — `0700` dir on
POSIX, under the OS temp dir, **outside** the project). Retained total
per job ≤8 MiB by default across all its stream stores (pipe:
stdout+stderr+merged copies count together); per session ≤64 MiB by
default. All three limits are overridable via the environment variables
documented under `hello`; `hello.limits` always reports the effective
values in force. Eviction drops the oldest bytes, records an explicit
gap range per stream, deletes spill segments, and is reported via `gaps` /
`truncated` — never silently. Draining is continuous on dedicated reader
threads: a child writing far past quota never blocks on pipe backpressure
from us, and bulk output never crosses this control pipe unsolicited
(only `read`/`search` results, bounded as above, do).

Retained exited jobs: ≤128 per session; beyond that the oldest exited job
is auto-disposed (spill deleted). Active jobs: ≤16.

## Containment

- **POSIX** (`posix_process_group`): `pipe2(O_CLOEXEC)` on Linux; on macOS
  there is no `pipe2` binding, so `pipe()` + `FD_CLOEXEC` is used under a
  process-wide spawn lock held across fd creation → `fork` → exec
  confirmation (error-pipe EOF), which makes the non-atomic pair safe: no
  concurrent launch can fork inside the window, so descriptors cannot leak
  between launches. PTY pairs come from `openpty` (not `posix_openpty`)
  with `FD_CLOEXEC` set on both ends. Then `fork` → child
  `chdir`/`setsid` (+ `TIOCSCTTY` on the PTY slave) → `dup2` onto 0/1/2 →
  `execve` with the resolved executable, literal `argv`, sanitized env.
  O_CLOEXEC on every created fd means concurrent launches cannot leak
  descriptors into each other or inherit the control pipes. Termination: `kill(-pgid, SIGTERM)` → grace → `kill(-pgid, SIGKILL)`.
  **Known OS limit, reported honestly:** a descendant that itself calls
  `setsid()` leaves the process group and cannot be terminated by us.
  It also cannot be detected reliably: if it keeps an inherited output
  stream open, finalization reports `cleanup: incomplete` (a reader
  still blocked after the drain window is the signal); if it closes its
  inherited streams, it is undetectable and cleanup may be reported
  `complete` while it still runs. `launch` therefore returns
  `containment_note: "POSIX process-group containment: descendants calling setsid() leave the process group and cannot be terminated or detected reliably; if such a descendant keeps an inherited output stream open, cleanup is reported incomplete, otherwise cleanup may be reported complete while it still runs"`.
  Cleanup is `complete` only when the group is empty **and** every output
  reader reached EOF.
- **Windows** (`windows_job_object`): `CreateJobObjectW` with
  `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` (no breakaway flags) →
  `CreateProcessW(CREATE_SUSPENDED | EXTENDED_STARTUPINFO_PRESENT)` with
  `PROC_THREAD_ATTRIBUTE_HANDLE_LIST` (plus `PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE`
  for PTY — direct ConPTY, no `portable-pty`) → `AssignProcessToJobObject` →
  verify `IsProcessInJob` → `ResumeThread`. Any setup failure terminates the
  suspended process and starts nothing. Graceful stop on Windows is
  terminate-main-process first, then `TerminateJobObject` after the grace
  period; forced termination exit codes are indistinguishable from ordinary
  `exit_code` failures and reported as such. `.bat/.cmd/.ps1` resolutions
  are refused (`interpreter_required`) rather than run through a shell.

## Lifecycle / teardown

One sidecar per host session, spawned lazily by the host. On control-pipe
EOF (including abrupt host death/`SIGKILL`) the sidecar stops every managed
tree (TERM→KILL escalation), deletes all spill files, and exits. Job
records therefore never outlive their host session inside the sidecar;
retention across host restarts is impossible by construction.

## Error catalogue

`stage=validation`: `malformed_request`, `unknown_op`, `missing_field`,
`invalid_field`, `invalid_value`, `command_blank`, `argument_too_long`,
`too_many_arguments`, `env_invalid`, `unsupported_mode`,
`stream_mode_mismatch`, `unsupported_key` (PTY key outside the vocabulary — also returned as soft `status:"unsupported"` by `send_input`), `invalid_pattern`, `unbounded_pattern` (n/a v1 —
reserved), `cols_out_of_range`, `rows_out_of_range`, `invalid_query`,
`invalid_duration`, `invalid_url`, `unsupported_scheme` (https probes),
`credentials_in_url`, `non_loopback_target`, `invalid_port`,
`invalid_watch`, `job_quota_exceeded`.
`stage=spawn`: `executable_not_found`, `not_executable`,
`interpreter_required`, `cwd_not_found`, `cwd_not_directory`, `spawn_failed`.
`stage=pty`: `pty_init_failed`.
`stage=unknown_job`: `unknown_job`.
`stage=watch`: `watch_quota_exceeded`, `watch_not_found`.
`stage=io`: `io_error`.
`stage=internal`: `internal`.
