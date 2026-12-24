---
"@zhushanwen/extension-protocol": minor
---

Add model-tiers contract module: new `./model-tiers` and `./model-ref` export subpaths with tier table schema, validation, effective-table resolution and tier-ref expansion; add `./workflow-contract` export subpath (workflow run events / control-plane command DTOs / error-code contract); add `model-config:log` log contract; fs-guard gains three-state `regularFileGate` read gate (symlink-following) alongside `isRegularFileSync`.
