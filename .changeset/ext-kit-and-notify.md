---
"@zhushanwen/pi-ext-kit": minor
"@zhushanwen/pi-notify": minor
---

extensions: consolidate shared libraries into `@zhushanwen/pi-ext-kit` (guards / logger / file-lock / llm / config subpath exports) and merge pending-notifications + delivery-port into `@zhushanwen/pi-notify` (delivery port now assembled by pi-notify on session_start). Tool names, slot keys, customType literals and log channels unchanged.
