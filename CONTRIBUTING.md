# Contributing to Pi-Bolt Relay

Thanks for helping improve `@meyverick/pi-bolt-relay`.

## Prerequisites

- Bun 1.x for building, testing and formatting.
- A stable Rust toolchain (`cargo`, `rustfmt`, `clippy`) for the supervisor.

## Set up and check

```bash
bun install
bun run check
```

`bun run check` must pass before a change is proposed. Do not add lint or type suppressions. What the checks prove, and what they do not, is described in [wiki/verification.md](wiki/verification.md).

The changes that would help most are a run of the Rust tests on Windows and builds of the supervisor for the other platforms.

## Support

Support the upstream open-source ecosystem via [thanks.dev](https://thanks.dev). Dependencies are listed in [DEPENDENCIES.md](DEPENDENCIES.md).
