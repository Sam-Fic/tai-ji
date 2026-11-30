---
'@zhushanwen/pi-subagent-workflow': patch
---

Subagent engine-change notice restored to the chat flow and rebuilt as a registry user row: the visible line collapses from the old three-line English message to the bounded phrase `Subagent engine changed: <from> → <to>`, with the facts (`source: "engine-change"`, `from`, `to`) moved into structured details. Visibility is now decided by the extension-protocol system-notice registry (the notice was previously mis-registered as an invisible agent row and never reached the chat flow). The model-list guidance the old body carried is not lost — the same handler already renders the `<current_subagent_engine>` / `<available_<engine>_models>` sections into the system prompt.
