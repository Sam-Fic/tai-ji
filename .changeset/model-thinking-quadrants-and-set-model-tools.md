---
"@zhushanwen/subagent-core": minor
"@zhushanwen/pi-session-manager": minor
"@zhushanwen/pi-subagent-workflow": minor
"@zhushanwen/extension-protocol": minor
---

Model and thinking-level resolution now follows one rule table across session creation, subagent dispatch, and the two new model-switch tools; two tools change visibility.

- Rule table: model + thinkingLevel → both applied (an unknown model fails before anything starts, an unsupported thinking level falls back to that model's highest available level); thinkingLevel alone → rejected (a level with no explicit model has no model to belong to; an agent `.md` frontmatter model counts as explicit); model alone → that model's highest available level; neither → inherit the calling session's model AND thinking level (session creation) or the main agent's current model and level (subagent dispatch).
- `create_managed_session` gains a `thinkingLevel` parameter and no longer falls back to the global default model when neither parameter is given — it inherits the calling session's model and thinking level.
- New tool `set_session_model` (session-manager): changes the model and thinking level of a session (the calling session by default). A session that is not running is activated first. The result carries the values read back from the engine.
- New tool `subagent_set_model` (subagent-workflow): changes a subagent record's or a whole workflow run's model and thinking depth. Running subagents switch the model immediately while the thinking level is recorded for the next run; the reply states which case applies.
- Exposure: `send_to_session`, `read_session_history` and `subagent_message` are now declared to the model on every request (no tool search needed), alongside the two new tools.
