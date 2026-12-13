---
"@zhushanwen/pi-provider-live-sync": minor
"@zhushanwen/pi-llm-shared": major
---

Remove the catalog-overlay injection so models.json custom models on built-in providers stay visible.

pi's extension layer replaces a provider's model list (`applyExtension` maps `config.models`), so injecting the taiji catalog cache made every custom model the user added to the same built-in provider disappear from `set_model` — and the on-demand refresh could not heal it because the reloaded `models.json` was replaced again. pi already merges the pi.dev catalog into built-in providers (`withRemoteCatalog`, refreshed in the background on RPC startup and persisted in `models-store.json`), so the injection was a duplicate channel.

`@zhushanwen/pi-provider-live-sync`: the catalog bridge and its reconcile/hook machinery are removed; the extension keeps the session-start / on-demand snapshot refresh and the provider-instance registration bridge. Instance model lists now come from pi's built-in snapshot.

`@zhushanwen/pi-llm-shared`: the `catalog-overlay` module and its exports (`getTaijiOverlayCachePath` / `getPiStorePath` / `getCatalogOverlayState` / `getCatalogGeneratedAt` / `mergeEntriesNewerWins` / `parseOverlayCache` / `computeInjectionSet` and their types) are removed; the runtime keeps its own equivalent read model for the settings-page catalog view.
