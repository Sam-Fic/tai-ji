---
"@zhushanwen/subagent-core": minor
---

Model tiers read side: export `readEffectiveModelTiers`, `formatModelTierList` (`<available_model_tiers>` injection renderer) and tier entry types; workflow engine dispatch now passes run-level thinking-level inheritance through a dedicated `inheritThinkingLevel` channel so tier-built-in levels no longer get overridden by run-level values.
