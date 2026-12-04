---
'@zhushanwen/zcode-subagent-cli': patch
---

Disposing a zcode engine over an already-finalized connection (never spawned, or already reaped by the shutdown kill-chain or a crash) no longer hangs: the shutdown runtime path short-circuits to an immediate channel dispose when the connection is not alive, instead of waiting forever on a close event that can never fire. The in-flight-turn harvest performed on dispose stays an idempotent no-op for already-reaped connections.
