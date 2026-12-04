---
"@zhushanwen/pi-pending-notifications": patch
---

`collect_results` now resolves workflow member ids to their workflow run id: `pending:register` entries accept an optional `collectRootId` (persisted, normalized on read, and only honored as a non-empty string), and both explicit ids and the default wait set merge current-session subagent members onto their workflow run — so collecting a member id returns the run's aggregated result instead of missing it. Ids whose root is missing, cross-session, not a workflow, or already unregistered-but-first-seen keep conservative behavior (member id passed through unchanged).
