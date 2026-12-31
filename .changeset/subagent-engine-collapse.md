---
"@zhushanwen/subagent-core": major
---

Remove the `./engine/paths` and `./engine/engine-discovery-scan` subpath exports together with the retired multi-engine abstraction (`src/execution/engine/`): the pi runner now lives in-process under `src/execution/pi/`, so engine-related imports move to the main barrel.
