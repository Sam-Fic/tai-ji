---
"@zhushanwen/pi-ext-kit": patch
"@zhushanwen/pi-subagent-workflow": patch
"@zhushanwen/subagent-core": patch
---

Isolate node executor child env from Electron host markers and annotate the causedBy single-slot causal store boundary. ext-kit's node executor now decides electronRunAsNode from the private `TAIJI_AGENT_NODE_EXEC_RUN_AS_NODE` marker (legacy `ELECTRON_RUN_AS_NODE==='1'` still honored) instead of trusting a host-leaked env var; runtime spawn paths strip `ELECTRON_RUN_AS_NODE` outright in both runtime forms. workflow effect env stripping removes the private marker from child envs and the default node-bin dir excludes marker-driven directories. No behavior change for plain Node hosts.
