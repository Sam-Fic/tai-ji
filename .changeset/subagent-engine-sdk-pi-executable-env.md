---
"@zhushanwen/subagent-engine-sdk": minor
---

Engine child env gains the L0 infra key `TAIJI_AGENT_PI_EXECUTABLE` plus a matching optional `piExecutable` option on `EngineChildEnvOptions` (injected via `injectL0InfraKeys`, deliberately not deny-listed so nested pi inherits the same anchor), letting engines pin nested pi invocations to the runtime-provisioned binary instead of falling back to a PATH lookup.
