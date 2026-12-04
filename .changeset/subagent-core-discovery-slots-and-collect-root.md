---
"@zhushanwen/subagent-core": minor
---

Resource discovery gains two settings-driven slots (`user-discovery`, `project-discovery`) that bridge taiji's subagent load-path settings into pi discovery: they are scanned before the forced `user-pi` dirs (forced dirs still shadow them), and project discovery sits after user discovery so the settings page's "project wins" ordering maps correctly onto the last-writer-wins scan. Same-name duplicates across the two new slots keep the duplicate warning (treated as user sources, not install topology).

Workflow-dispatched subagents now pass their parent run id as `collectRootId` on `pending:register`, letting the host's `collect_results` merge member ids onto the run's aggregated result, and the unregister reason emitted at record finalization carries the execution outcome instead of the lifecycle status.
