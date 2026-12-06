---
"@zhushanwen/extension-protocol": minor
---

Export the model-snapshot refresh internal-command contract as a single-source constant pair: `REFRESH_MODELS_COMMAND` (`__taiji_refresh_models__`) and its registration-name form `REFRESH_MODELS_COMMAND_NAME`. The write side (`@zhushanwen/pi-provider-live-sync`) registers the command via `pi.registerCommand`, and the read side (runtime `SessionModelControl`) triggers it on demand to reload pi's engine model snapshot when `set_model` hits a stale snapshot; a constant shared by both sides makes name drift fail at compile time instead of silently degrading model switching (an unregistered command would be forwarded to the LLM as a plain prompt).
