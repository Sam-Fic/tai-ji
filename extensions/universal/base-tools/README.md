# @zhushanwen/pi-base-tools

Base tooling extension for Pi — merged from `base-tool-enhance` + `structured-output` (W7).

## Sub-switches

Declared in `mandatory-extensions.json` (both default on), toggled via `npm:@zhushanwen/pi-base-tools#<featureId>`:

| Sub-switch | Subsystem | When off |
|---|---|---|
| `bashEnhance` | Same-name `bash` override (foreground delegates to pi official factory; incremental background mode), `bash_output` / `bash_kill` deferred tools, tool error audit hook, background task maintenance chain (`__taiji_bg_reconcile__`), process exit guards | No bash override, no bash_output / bash_kill, no tool error audit / background maintenance — `structured_output` alone works |
| `structuredOutputDaily` | Daily `structured_output` tool (two-parameter self-reported schema validated with Ajv) | Daily variant not registered; the workflow gate variant (`PI_WORKFLOW_SCHEMA` present) is always registered — it is a correctness gate, not a user preference |

## Companion dependency

Standalone pi installs (non-taiji-bundled) must install `@zhushanwen/pi-notify` alongside this package — the startup-time background-task reconcile (delivery-port mount + `runReconcileMaintenance`) is driven by pi-notify's `session_start`; with base-tools alone that startup reconcile never runs (the `agent_settled` edge and the `__taiji_bg_reconcile__` command still work).

## Tools

- `bash` (override, no exposure field → direct)
- `structured_output` (direct; workflow variant declares `executionMode: "sequential"`)
- `bash_output`, `bash_kill` (deferred)

## Layout

- `src/enhance/` — bash override / background task domain / tool error audit
- `src/structured-output/` — structured output tool (daily + workflow gate), delivery gate reads the in-package task store directly
- `bin/taiji-fg-wrap` — foreground-idle-to-background wrapper script
- `tests/` — structured-output contract tests
- `probe/` — background-task and delivery-gate e2e probes
