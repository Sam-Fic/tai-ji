---
"@zhushanwen/subagent-core": minor
---

review-fix-loop: stop the reviewer loop by default once must-fix reaches zero; residual minor suggestions move to deferred and return in result.residualSuggestions instead of keeping the loop running. New zeroSuggestions param (default false) restores the previous termination that also clears suggestions, and the loop result gains mustFixRemaining / residualSuggestions fields on both pi and zcode platforms (maxRounds cap unchanged).
