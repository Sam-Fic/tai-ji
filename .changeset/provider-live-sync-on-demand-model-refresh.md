---
"@zhushanwen/pi-provider-live-sync": minor
---

Model switches that hit a stale engine snapshot no longer require reopening the session: when `set_model` fails on a running pi engine, the host now triggers an on-demand, zero-network reload of the model snapshot through the new internal command `__taiji_refresh_models__` (handler awaits completion before the host retries), and the session-load channel was refactored to share the same sync chain (`registerProvider` reconcile → models.json-missing guard → refresh) so both channels keep identical ordering and guard contracts.
