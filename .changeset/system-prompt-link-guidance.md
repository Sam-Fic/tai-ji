---
'@zhushanwen/pi-system-prompt': patch
---

Updates the TaiJi capabilities section of the system prompt to match the new markdown link rendering: cite file line ranges with `#L…` anchors (e.g. `[name](src/index.ts#L24-L30)`), wrap paths containing spaces in angle brackets, and link external pages with standard Markdown links (bare URLs still render as links).
