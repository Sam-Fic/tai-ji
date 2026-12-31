---
'@zhushanwen/pi-ext-kit': patch
'@zhushanwen/pi-base-tools': patch
'@zhushanwen/pi-permission': patch
'@zhushanwen/pi-goal': patch
'@zhushanwen/pi-provider': patch
'@zhushanwen/pi-session': patch
'@zhushanwen/pi-subagent-workflow': patch
---

Aligns the extension runtime with Pi 1.12.0 and with Pi-Bolt compiled bundles. Resource paths (wasm, plan templates, foreground wrapper, quota-watch CLI, subagent workflows/agents, session-reader bundle URL) now resolve from the `TAIJI_EXTENSIONS_ROOT` environment variable first and fall back to the package-relative lookup when it is unset or incomplete, so the same code works from staged packages and from an AOT-compiled bundle. `pi-ext-kit` exports `EXTENSIONS_ROOT_ENV`, `getExtensionsRootEnv()` and `extensionPackageDirFromEnv()` as the shared helpers.
