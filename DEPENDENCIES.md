# Dependencies

Direct dependencies of `@meyverick/pi-bolt-relay`. The lockfiles (`bun.lock`, `supervisor/Cargo.lock`) are the authoritative resolved graphs.

## Extension, runtime

| Package | Role | License |
| --- | --- | --- |
| `yaml` | `AGENTS.md` frontmatter parsing | ISC |

`@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui` and `typebox` are peer dependencies provided by the host.

## Supervisor, compiled into the binary

| Crate | Role | License |
| --- | --- | --- |
| `serde`, `serde_json` | Control-pipe messages | MIT OR Apache-2.0 |
| `regex` | Output search and watches | MIT OR Apache-2.0 |
| `memchr` | Literal search | Unlicense OR MIT |
| `vt100` | Terminal screen emulation | MIT |
| `libc` | POSIX process control | MIT OR Apache-2.0 |
| `windows-sys` | Windows process control | MIT OR Apache-2.0 |

The full locked crate inventory (including transitive crates and license notices) is shipped in `notices/THIRD_PARTY_NOTICES.txt` and copied into every `@meyverick/pi-bolt-relay-supervisor-<target>` binary package.
