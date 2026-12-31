---
'@zhushanwen/pi-ext-guards': patch
'@zhushanwen/pi-base-tool-enhance': patch
'@zhushanwen/pi-permission': patch
'@zhushanwen/pi-plan': patch
'@zhushanwen/pi-provider-aggregation': patch
'@zhushanwen/pi-provider-live-sync': patch
'@zhushanwen/pi-session-reader': patch
'@zhushanwen/pi-subagent-workflow': patch
---

Aligns the extension runtime with Pi 1.12.0 and with Pi-Bolt compiled bundles. Resource paths (wasm, plan templates, foreground wrapper, quota-watch CLI, subagent workflows/agents, session-reader bundle URL) now resolve from the `TAIJI_EXTENSIONS_ROOT` environment variable first and fall back to the package-relative lookup when it is unset or incomplete, so the same code works from staged packages and from an AOT-compiled bundle. `pi-ext-guards` exports `EXTENSIONS_ROOT_ENV`, `getExtensionsRootEnv()` and `extensionPackageDirFromEnv()` as the shared helpers.
