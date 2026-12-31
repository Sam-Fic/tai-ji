---
'@zhushanwen/subagent-core': patch
'@zhushanwen/zcode-session-source': patch
---

Aligns the engine packages with Pi 1.12.0. The sqlite driver module id is built at runtime instead of being inlined, so bundler constant folding no longer rewrites it into a static import and the node/bun driver selection keeps working under minification. The `zcode-subagent-cli` package is retired on the integration line and is not declared here.
