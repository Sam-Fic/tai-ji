---
"@zhushanwen/pi-system-prompt": patch
---

Add a sectioned-write convention to the taiji capability section: files larger than ~8 KB must be written in multiple calls (skeleton first, then append per section) instead of one giant write, because a single oversized tool-call argument streams for minutes on slow providers and risks a dropped connection losing the whole response.
