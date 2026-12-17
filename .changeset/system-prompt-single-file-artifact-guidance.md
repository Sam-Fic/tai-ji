---
'@zhushanwen/pi-system-prompt': minor
---

HTML artifacts are now requested as one self-contained file: the system prompt tells the agent to inline all scripts, styles and images (or encode them as `data:` URIs) in the artifact itself instead of referencing sibling files, so the preview renders identically on every viewing surface.
