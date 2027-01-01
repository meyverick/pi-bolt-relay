# Delivery Team Example (backend + frontend coordinated by @lead)

Copy-ready .agents/ starter library demonstrating the delivery workflow powered by pi-bolt-relay and OpenSpec from a single pi-bolt session started with the relay flag (foreground @lead, also reachable as @main).

## Layout

- Spawnable specialists (.agents/SLUG/AGENTS.md):
  - @backend (.agents/backend/AGENTS.md) — Language-agnostic server/domain/persistence specialist (illustrates optional metadata.thinking: high).
  - @frontend (.agents/frontend/AGENTS.md) — Language-agnostic client/UI/interaction specialist.
- Shared example skill (.agents/skills/):
  - relay-propose — Planning-only multi-change OpenSpec generator creating one validated change per required specialist with Owner, Depends on, and shared interface contracts.
- Coordinator suite (provided by the installed pi-bolt-relay package; nothing is written into the project):
  - The lead persona — Coordinator identity that runs the discover, staff, task, verify, and despawn loop.
  - relay-authoring — Approval-gated roster authoring and upgrades.
  - relay-staffing — Read-only roster audit producing Ready / Needs Upgrade / Missing Role.
  - relay-tasking — Delegates one bounded task to one online specialist, then verifies completion.
  - relay-apply — Delivers an already-planned OpenSpec change in dependency waves with a bounded verify-fix loop.

## Quick start

Ensure the target repository has OpenSpec initialized and the OpenSpec skills available in your pi-bolt environment. Copy the .agents/ folder from this example into your project (or run pi-bolt from inside this folder to try it), then start a relay session with this extension installed and compiled in:

pi-bolt --relay

The packaged lead persona, lead skills and shared instructions come from the installed package and are never written into the project. On the first trusted relay start after upgrading, unchanged copies written by earlier versions are removed; edited or foreign files are always preserved. Your own skills under ./.agents/lead/skills/ load beside the packaged ones.

## Delivery workflow

1. Clarify requirements and constraints with the customer (openspec-explore).
2. Audit the roster with relay-staffing; if approved, run relay-authoring to add or upgrade specialists first.
3. Generate one validated OpenSpec change per specialist with relay-propose (proposal, specs, design, tasks).
4. Let @lead spawn @backend and @frontend, assign each specialist its openspec-apply-change task, coordinate replies through relay conversations, verify independently, and despawn workers once verified (relay-tasking / relay-apply).
