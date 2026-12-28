# @zhushanwen/pi-provider-live-sync

## 0.7.7

### Patch Changes

- 10005e2974: 实例注册桥支持将实例 `discoveredModels`（官网模型端点直拉落盘的实例增量模型）并入注册清单与 `refreshModels` 钩子返回值（同 id 时 base 定义优先）；内部刷新命令 `__taiji_refresh_models__` 在零网络模型快照刷新前先执行实例 reconcile，使运行中的 pi 会话在收到宿主通知后即可用上新拉取的实例模型，无需重开会话。

## 0.7.6

### Patch Changes

- 7c92303b1b: Cap the output token budget of deepseek-family model templates at 32k (down from 128k). Oversized 128k budgets let slow providers stream a single response for over an hour until the connection drops; the templates now match the 32k tier already used by glm/hy4/kimi/mimo.

## 0.7.5

### Patch Changes

- e606d75e52: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@3.0.0 → @zhushanwen/extension-protocol@3.1.0)

## 0.7.4

### Patch Changes

- a4ddf23092: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@2.0.0 → @zhushanwen/extension-protocol@3.0.0, @zhushanwen/pi-extension-logger@0.7.3 → @zhushanwen/pi-extension-logger@0.8.0)

## 0.7.3

### Patch Changes

- a5be546086: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@1.0.2 → @zhushanwen/extension-protocol@2.0.0)

## 0.7.2

### Patch Changes

- da666f63d7: chore: republish under npm trusted publisher (OIDC provenance verification)

## 0.7.1

### Patch Changes

- 512cfc8e81: chore: republish under npm trusted publisher (OIDC) to validate the publishing setup

## 0.7.0

### Minor Changes

- 31bf5fee3: Remove the catalog-overlay injection so models.json custom models on built-in providers stay visible.

  pi's extension layer replaces a provider's model list (`applyExtension` maps `config.models`), so injecting the taiji catalog cache made every custom model the user added to the same built-in provider disappear from `set_model` — and the on-demand refresh could not heal it because the reloaded `models.json` was replaced again. pi already merges the pi.dev catalog into built-in providers (`withRemoteCatalog`, refreshed in the background on RPC startup and persisted in `models-store.json`), so the injection was a duplicate channel.

  `@zhushanwen/pi-provider-live-sync`: the catalog bridge and its reconcile/hook machinery are removed; the extension keeps the session-start / on-demand snapshot refresh and the provider-instance registration bridge. Instance model lists now follow pi's registration shape: same-id instances inherit the base provider's composed definition (built-in plus the pi.dev catalog), suffixed instances carry pi's built-in snapshot, and taiji-extra instances carry the template snapshot plus remote metadata.

  `@zhushanwen/pi-llm-shared`: the `catalog-overlay` module and its exports (`getTaijiOverlayCachePath` / `getPiStorePath` / `getCatalogOverlayState` / `getCatalogGeneratedAt` / `mergeEntriesNewerWins` / `parseOverlayCache` / `computeInjectionSet` and their types) are removed; the runtime keeps its own equivalent read model for the settings-page catalog view.

## 0.6.1

### Patch Changes

- ff2ac33ae: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.35.0 → @zhushanwen/extension-protocol@0.36.0)

## 0.6.0

### Minor Changes

- 32780386e: Model switches that hit a stale engine snapshot no longer require reopening the session: when `set_model` fails on a running pi engine, the host now triggers an on-demand, zero-network reload of the model snapshot through the new internal command `__taiji_refresh_models__` (handler awaits completion before the host retries), and the session-load channel was refactored to share the same sync chain (`registerProvider` reconcile → models.json-missing guard → refresh) so both channels keep identical ordering and guard contracts.

## 0.5.0

### Minor Changes

- 68771ad47: Register taiji provider instances (provider-instances.json) as real pi providers at extension-factory time: same-id instances inherit the base dynamic model set (credential/endpoint override only), suffixed multi-account instances carry the base's current model set plus a refreshModels hook, session_start reconcile applies file diffs (add/remove/disable/rebuild), and corrupt-file/invalid-entry failures skip gracefully with visible logs.

  Factory-time registrations are provisional: pi only queues them at load time, so the session-start reconcile confirms each one after bind and retries the ones pi rejected. Suffixed instances also carry the base's image/classifier models and its classify/generateImages implementations. An instance `baseUrl` gateway is applied per model (suffixed and taijiExtra instances rewrite their explicit model list; a same-id first instance rewrites the catalog-overlay list through the catalog bridge). Command-form (`!` prefix) credentials found in the file are refused on read: the instance is not registered and an error log names the fix.

- 68771ad47: 附加段（taijiExtra）provider 的实例支持：`instanceOf` 指向 taiji 模板（如 opendesign，pi 内置 catalog 无此 provider）的实例，模型清单 = 模板快照 ⊕ 远程配置域 provider-model-metadata 补丁，由实例桥在 pi 进程工厂期显式注册并挂 refreshModels 钩子（域缓存读失败时不发布新清单，保留注册期清单）。模板镜像 `src/taiji-extra-templates.ts` 由 `scripts/gen-taiji-extra-templates.mjs` 从编译期快照生成，`--check` 漂移即红。实例 `baseUrl` 作为网关逐模型生效。

## 0.4.1

### Patch Changes

- 2cffda2dc: chore: refresh dependency range (triggered by @zhushanwen/pi-llm-shared@0.13.0 → @zhushanwen/pi-llm-shared@0.13.1)

## 0.4.0

### Minor Changes

- ada38ebfc: 模型快照的运行中 2 秒轮询热同步退役，改为会话加载（session_start）时一次性零网络刷新：会话开着修改 provider 配置在下次会话加载时生效；目录缓存对账随 session_start 执行（`CatalogOverlayBridge` 移除 `watcher` 字段、`createOverlayCacheWatcher` 导出删除），并新增 models.json 缺失时跳过刷新的护栏（避免把一次坏写放大成自定义 provider 真正丢失）。

## 0.3.1

### Patch Changes

- d2b945a20: chore: refresh dependency range (triggered by @zhushanwen/pi-llm-shared@0.12.0 → @zhushanwen/pi-llm-shared@0.12.1)

## 0.3.0

### Minor Changes

- df839883b: 新增目录投喂职责：taiji 模型目录缓存（provider-catalog-overlay.json）经 pi.registerProvider 在扩展工厂体内注入运行中注册表，并作为第三个监视条目（mtime 比较）挂进既有 2s 轮询——上游目录新增模型在 pi 执行侧实时可见，修复 rename 静默跳过 / set_model 报 ENGINE_MODEL_MISSING / spawn --model 近似回退等 8 个同根因症状。

## 0.2.1

### Patch Changes

- 802af968f: Pin the pi peer dependency range to ^1.0.0 (smart-context also pins typebox; stale pi implementation anchors in comments refreshed to 1.0.0). No behavior change.

## 0.2.0

### Minor Changes

- 43a50ae2e: New package: live model-state sync for running pi processes. Polls the running pi process's provider/model snapshot every 2 seconds (content comparison, no network calls) and refreshes the host-side registry via `modelRegistry.refresh({allowNetwork:false})`, so model switches made inside a live session show up in the host UI in near real time — no session restart or manual refresh needed.
