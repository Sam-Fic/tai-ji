---
"@zhushanwen/subagent-engine-sdk": minor
---

Rename five public types to the `Engine*` family and keep the old names as deprecated aliases for one release cycle.

The generic-word disambiguation pass renamed `RunContext` → `EngineRunContext` (port-contract) and `RunParams` → `EngineRunParams`, `RunResult` → `EngineRunWireResult`, `CancelParams` → `EngineCancelParams`, `ReadParams` → `EngineReadParams` (protocol/methods) without a version bump. This changeset restores the five old names as `@deprecated` type aliases pointing at the new types, so third-party engines keep compiling; remove the aliases at the next major. Wire shapes are unchanged.
