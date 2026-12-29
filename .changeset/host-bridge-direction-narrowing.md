---
"@zhushanwen/extension-protocol": minor
---

host-bridge: narrow the method vocabulary to implemented directions and make `MethodPolicy.direction` required (`pi-to-runtime` | `runtime-to-pi`; runtime router refuses to register runtime-to-pi methods and now enforces negotiated `feature` via `method_unavailable`). Removed vocabulary with zero implementations and zero callers: `subagent.cancel`, `subagent.message`, `subagent.start`, `subagent_log.report`, `ui.notify`, `gui.widget_set`; removed the unused `delivery` feature. `workflow.control` is corrected to runtime-to-pi (runtime calls pi's deferred provider). `BridgeCallContext` gains a required `features` field.
