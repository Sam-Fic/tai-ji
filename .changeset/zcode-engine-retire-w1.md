---
"@zhushanwen/subagent-core": major
"@zhushanwen/pi-subagent-workflow": major
---

Retire the zcode subagent engine (W1 pure-deletion wave of the subagent-engine collapse). Removes the `@zhushanwen/zcode-subagent-cli` package (unpublished from the release surface), the `registerZcodeEngine` / zcode-model-ref exports from `@zhushanwen/subagent-core`, the `taiji.subagentEngines` zcode entry, the pi→zcode provider mirror sync chain and its four trigger points, the usage zcode source and UI column, the `EngineZcodeIcon`, the zcode workflow templates, the rfl-parity guard, and the dev-merge-gates workflow entirely. Session-import from zcode remains available. Breaking for `@zhushanwen/pi-subagent-workflow`: removes the `engine` parameter from the workflow tool and collapses subagent execution to the single built-in pi engine (multi-engine selection and engine switching are gone).
