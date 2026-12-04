---
"@zhushanwen/pi-structured-output": minor
---

Workflow `structured_output` deliveries are now gated on background task facts: if the process still has active background tasks (running/killing) or ended tasks whose results were never collected (via notification, `bash_output`, or explicit `bash_kill` abandon), the delivery is rejected as an `isError` result with convergence guidance instead of allowing conclusions built on results the model never saw. The workflow tool declares `executionMode: "sequential"` so a same-batch background bash spawn cannot slip past the gate through the parallel scheduling window. When the base-tool-enhance slot is absent (independent installs), the gate passes through — no delivery is blocked without registered tasks.
