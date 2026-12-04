---
"@zhushanwen/pi-permission": patch
---

Fix rule-editor rendering corruption with pi-tui >= 1.6.0: `Container.render()` now returns a shared cached array, and the focus-indicator injection mutated it in place, polluting subsequent renders — the render lines are copied before mutation.
