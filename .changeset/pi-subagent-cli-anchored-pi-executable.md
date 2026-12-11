---
"@zhushanwen/pi-subagent-cli": patch
---

Fix silent hijacking of the packaged subagent pi launch: `getPiInvocation` adds a highest-priority env-anchored branch keyed on `TAIJI_AGENT_PI_EXECUTABLE` (runtime L0 injection, qualified by pi-binary basename whitelist + on-disk existence), so a same-named global `pi` on the user's PATH can no longer shadow the anchored binary and crash subagents at startup (2026-12-07 undici incident); absent env keeps the previous fallback chain unchanged.
