---
"@zhushanwen/pi-session-manager": minor
---

`create_managed_session` and `set_session_model` accept model tier ids: a tier id listed in `<available_model_tiers>` is expanded to the configured model + thinking level before validation, with a `tier "<id>" → "<model>"` trail line prepended when the downstream step fails.
