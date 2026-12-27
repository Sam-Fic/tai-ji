# 远程连接下「模型数据来源与同步链路」侦查报告

项目：taiji（feat-remote-host-open-cwd worktree）· 只读侦查，未改任何代码
目标：回答「连接远程主机后，设置页 provider/模型配置与 composer 模型选择器是否完全对齐远程主机（服务端）上的模型，现在是怎么做的」。

---

## 0. 判定基准：远程模式的转发架构（决定所有链路的判定结论）

远程连接采用「本机代理 + 上游透传」方案（desktop-remote-connect 方案 B）：

- renderer 的 core ws-client **永远连 `ws://localhost:<port>`**；remote 模式下该端口是 main 持有的本机代理（绑 127.0.0.1 临时端口），代理把本机 renderer 与远程 runtime WS 双向桥接。
  - `apps/electron/main/remote-link/proxy-server.ts:1-40`（头注：下游 auth 握手复刻 runtime 同形回执；**双向透传 JSON 帧，text 原样转发，不做协议理解**；上游未就绪窗口内的 RPC 帧回 `upstream_unavailable` error envelope；上游重连后按订阅集合并集代发 `session.subscribe` 补建远端订阅）。
- remote 活跃期 main 把 runtime 目标快照装饰为 `{port: 代理端口, mode:'remote-proxy', hostInfo, linkStatus}`，经两路注入：`get-runtime-target-snapshot` 读口（IPC）与 `RUNTIME_PORT` 推送（send 装饰器）；模式迁移以**窗口重载**承载（重载后首拉快照拿到代理端口）。
  - `apps/electron/main/remote-link/controller.ts:220-231`（decorateSnapshot）、`apps/electron/main/main.ts:321-351`（装配 + `attachRuntimePortSnapshotDecorator` + `onTargetMigration` → reload）。
- 代理下游 auth 用的 spawn token 来自**本机 runtime 快照**（`controller.ts:298-301` getSpawnAuth）——remote 模式下本机 runtime 仍存活，但**只作 token 来源，不在任何数据路径上**。

**推论（本报告的总判定基准）**：WS 通道上的一切 frame（全部 RPC 请求 + 全部 broadcast 推送）100% 落在**远程 runtime 进程**；不存在按 channel 划分的「转发清单」——透传即全量。因此「哪台机器的数据」取决于远程 runtime 代码读哪个磁盘/发哪个网络请求，而远程 runtime 的全部数据文件都在远程机器的 `<dataDir>`（`~/.taiji` 树）与 `<dataDir>/agent`（taiji 内嵌 pi 隔离区）下。

---

## 1. Composer 模型选择器链路（model.list / config.providers）

### 1.1 数据流各跳（文件:行）

| 跳 | 位置 | 内容 |
|---|---|---|
| 1 | `packages/renderer/src/components/panel/model-picker-data.ts:206-253` | `useModelPickerData()`：读 `settingsStore.models`（+providers 标签投影、quotaStore 额度投影、路由视图缓存） |
| 2 | `packages/core/src/domain/settings/settings-store.ts:64`（models ref）、`:56`（providers ref） | 纯状态容器（core 域 factory） |
| 3 | `packages/core/src/domain/settings/settings-lifecycle.ts:75-79` | 常驻订阅 `transport.onProviders` / `transport.onModels`（AppShell 根 init 一次，应用生命周期不断开） |
| 4 | `packages/renderer/src/composables/shell/settings-transport-adapter.ts:32-33` | SettingsTransport adapter → `@/api` 门面 |
| 5 | `packages/core/src/transport/api/domains/config.ts:64`（config.getProviders RPC）、`domains/model.ts`（model.listModels RPC） | 请求-响应拉取口 |
| 6 | `packages/core/src/transport/api/request.ts:58` → `packages/core/src/transport/ws-client.ts` | WS command 发送 |
| 7 | `packages/runtime/src/transport/message-broker.ts:277-301`（buildProviderListMsgs）、`:384-397`（sendInitialState descriptor step `'config.providers/model.list'`）、`:337` + `packages/runtime/src/transport/server.ts:552`（broadcastProviderList） | 远程 runtime 推送两帧：`config.providers`（payload：providers / scopedModels / corrupted / instancesCorrupted / instancesCorruption）+ `model.list` |
| 8 | 装配：`packages/runtime/src/services/config-service.ts:295`（listProviders）→ `provider-config-helper.ts`（listProvidersImpl，catalog∪custom∪instance 三源聚合）；模型扁平化：`packages/runtime/src/services/model-service.ts:260-272`（aggregateModels / aggregateModelsWithScoped）；scoped 白名单：`config-service.ts:682`（getScopedModels ← providers.json extras） | ModelInfo[] 产出 |
| 9 | supportedLevels 标注：`message-broker.ts:281-285` → `services/model-capability.ts` attachSupportedLevels（piVersion = 远程 `services.appInfo.piVersion`） | 下发前能力标注 |

**listProviders 三源聚合的数据文件（全部在远程机器）**：
- catalog 源：编译期快照 `builtin-providers.json`（import 进远程 runtime bundle）⊕ 目录 overlay 合并视图 `getMergedCatalogModels`（`provider-catalog.ts:325`）⊕ builtin 模板 ⊕ taiji 远程配置模板（`provider-config-helper.ts:876-894`，见 §2.2）；
- custom 源：pi `models.json`（`<dataDir>/agent/models.json`，CRUD 在 `packages/runtime/src/infra/pi/pi-config-store.ts:57` PiConfigStore → `pi-provider-store.ts`）；
- instance 源：`<dataDir>/provider-instances.json`（`provider-instances-store.ts`）；
- extras（authMethod/quota/modelStates/scopedModels/routes）：`<dataDir>/agent/config/providers.json`（`provider-extras-store.ts:263` TaijiProviderStore，唯一读写者）；
- 凭据判定：`auth.json ∪ models.json ∪ provider-instances.json` 经 `IProviderCredentialResolver`（`services/auth/provider-credential-resolver.ts`）。

### 1.2 远程模式下数据源判定

**完全对齐远程**。步骤 7-9 全部发生在远程 runtime 进程；步骤 8 读的全部磁盘文件在远程 `<dataDir>`；客户端只是订阅/拉取投影。客户端编译快照、客户端磁盘上的任何缓存都不参与本链。（注意口径：`builtin-providers.json` 快照是**远程机器 app 版本**的编译快照，不随客户端版本走。）

### 1.3 同步触发时机（现状）

- 连接建立：远程 runtime 对新 WS 连接 `sendInitialState`（`message-broker.ts:384-397`）——自动；
- provider 任何变更（增删改/启停/实例/远程配置合并写）：`broadcastProviderList`（`server.ts:415/471/552`）→ 两帧广播——自动；
- 设置 modal 打开：`refreshProviders` RPC 主动拉（`settings-lifecycle.ts:132`；`SettingsModal.vue:345-356` open watch 触发）——手动事件；
- 连接后兜底拉取：`App.vue:223`（连接后主动拉 models 与 quota presets，防订阅时序竞态）——自动；
- 断连窗口内远程广播会丢：由重连后的 pull（modal 打开 / 连接兜底）收敛——拉为主、推补充（ADR-0097），无补偿性补丁。

### 1.4 差距

无（本链即「完全对齐服务端」的现状实现）。

### 1.5 选择动作链（切换模型，同一台远程 pi）

- UI：`packages/renderer/src/composables/features/model/useModel.ts:61-70`（switchModel；回执生效值写 live-state，U6 弃乐观写）；
- RPC：`model.switch` → `packages/runtime/src/transport/model-message-handler.ts:38,57-86` → `model-service.ts:236-241`（switchModel）→ SessionService → `services/session/session-model-control.ts`（pi `set_model` + `get_state` 回读生效值 + 失败三型分型 `ENGINE_MODEL_MISSING` 等）；
- 快照自愈链：`session-model-control.ts:112`（refreshModelSnapshot = 内部命令 `REFRESH_MODELS_COMMAND`）→ 失败后刷新 → 重试 `set_model`（`:258-270`，零定时器零墙钟，ADR-0122/0190 合规）；
- 判定：`set_model` 打到**远程 pi 进程**的 modelRegistry；刷新命令也由远程 pi 内的 provider-live-sync 扩展执行（§3）。客户端只消费回执与后续广播。**对齐**。

---

## 2. 设置页 provider / 模型 / quota 链路

### 2.1 pi catalog 快照 ⊕ 远程目录 overlay（provider-catalog / provider-catalog-refresh）

- 展示合并单点：`packages/runtime/src/services/provider-catalog.ts:325`（getMergedCatalogModels：baseline 在前、overlay 同 id 覆盖新 id 追加、`lastModified <= catalogGeneratedAt` 忽略）；
- 读源（**远程磁盘**）：自刷缓存 `<dataDir>/provider-catalog-overlay.json`（`provider-catalog-refresh.ts:113`）⊕ pi 已刷的 `<dataDir>/agent/models-store.json`（`:118`；pi binary 以 `--mode rpc` 启动时**自动刷新**并落盘——pi 跑在远程，刷新网络出口在远程）；
- 刷新入口：ProviderPage 挂载 → `packages/renderer/src/components/settings/provider/ProviderPage.vue:295-305`（onMounted refreshCatalogs）→ `useProviderCatalogsStale.ts:17-29` → `config.refreshProviderCatalogs`（`packages/core/src/transport/api/domains/config.ts:78-86`）→ `packages/runtime/src/transport/provider-message-handler.ts:138-161` → `configService.refreshProviderCatalogs` → `provider-catalog-refresh.ts:364`（对列表内 catalog provider 逐个向 pi.dev ETag 协商，304 仅更新 checkedAt，404/501 永久失效 overlay）；
- 刷新后 `broadcastProviderList()`（provider-message-handler.ts:152）→ 客户端两帧更新。

**判定：全远程**（pi.dev 网络出口、两份缓存文件、执行刷新的进程都在远程机器）。触发时机：手动（进 Provider 页）+ 自动（pi spawn 时 pi 自刷 models-store.json）。

### 2.2 taiji 远程配置（remote-config 域：免发版热更新）

- 拉取基建：`packages/runtime/src/services/remote-config/remote-config-fetch.ts`（双源并发探测 github/gitcode `:30-34`；1h 节流窗 `:47`；ETag；域 guard 整体校验；tmp+rename 落盘 `getRemoteConfigCachePath(dataDir, domain)` → **远程** `<dataDir>/remote-config-cache/`）；`refreshRemoteConfig :255` / `loadRemoteConfig :355`（纯缓存读）；
- 域 1（provider 清单 builtin-providers.json）：`remote-provider-sync.ts:74` → 同 id 覆盖 + 新 id 追加 + 不删除本地，经 `setProvider` 写路径合并写**远程** models.json；模板拼接读：`remote-provider-templates.ts:137`（listRemoteProviderTemplates，纯缓存）→ `provider-config-helper.ts:876-894`（listBuiltinProviders = 编译快照 ⊕ 远程模板）；
- 域 2（quota-fetchers）：`config-service.ts:343`；
- 域 4（retry-rules）：`remote-retry-rules.ts:146`；
- 域 5（provider-model-metadata，附加段模型元数据补丁）：`config-service.ts:350`（`remote-provider-metadata.ts`；必须在实例同步前落写）；
- builtin 存量实例模型模板同步（快照 ⊕ 域 5 补丁 → 老实例刷新，M4 起圈定 = 快照全集）：`config-service.ts:358-365`（syncBuiltinProviderModels）；
- 触发点（两处，都在**远程 runtime 进程**）：① 远程 runtime 启动 +30s 单次（`packages/runtime/src/index.ts:2032-2045`）；② 进 Provider 页（`provider-message-handler.ts:155-160`，handleRefreshProviderCatalogs 尾部追加 refreshRemoteProviders）。

**判定：全远程**（拉取网络出口与缓存都在远程机器；远程机器需能访问 GitHub raw/GitCode，客户端断网不影响）。更新有变化时 `broadcastProviderList` 推给客户端。

### 2.3 添加 / 修改 provider（写链）

- UI ProviderEdit 保存 → `config.setProvider`（`domains/config.ts:301`）→ `provider-message-handler.ts:61,163+`（handleSetProvider）→ `config-service.ts:407`（setProvider → setProviderImpl，入口快检 + 在途登记 + 落盘前实例占用裁决）；
- 写盘（**全部远程磁盘**）：
  - pi `models.json`：`infra/pi/pi-config-store.ts:57` → `pi-provider-store.ts` upsertProvider（`<dataDir>/agent/models.json`）；
  - `auth.json`：CredentialWriter（`services/auth/auth-storage.ts`）；
  - `providers.json` extras（authMethod/quota/modelStates/scopedModels/routes）：`provider-extras-store.ts:263-300` TaijiProviderStore.modify（RMW 文件锁内原子写）；
  - 附加段（taijiExtra）播种：`getTaijiExtraTemplateModels`（provider-catalog-refresh.ts）→ setProvider 播种实例条目（执行可见性不依赖 overlay 投喂链）；
  - headers 出线脱敏：`provider-header-redaction.ts`；
  - coding-plan 额度自动开启：`quota-auto-enable.ts`（新增即默认同意）；
- 写后编排：`broadcastProviderList` + `reconcileDefaultModelAfterProviderChange`（`provider-message-handler.ts:44-57`）→ `config.providers` + `config.defaults` 广播回客户端；
- provider 实例：`config.providerInstances.create/update/delete/setEnabled`（`domains/config.ts:352-368`）→ 远程 `provider-instances.json`。

**判定：写操作 100% 落远程磁盘**。「添加 provider」绝不会写到客户端 models.json。**对齐**。

### 2.4 模型发现 / 测试连接（discoverModels / test）

- `config.discoverModels`（`domains/config.ts:196`）→ `model-message-handler.ts:45` → `ModelService.discoverModelsFromApi`（`model-service.ts`，IModelSource infra 注入）——**远程 runtime 发 HTTP** 到 provider `/v1/models`（或 test 模式逐协议真实最小请求）；
- 凭据来源：`configService` resolver（远程 auth.json/models.json/instances）。
- **判定：网络出口远程**。远程机器需可达目标 endpoint；客户端网络环境无关。**对齐**。

### 2.5 quota 链

- presets：`config.listQuotaPresets`（`domains/config.ts:92`）→ `provider-message-handler.ts:163-170`（handleListQuotaPresets）→ `services/quota-providers/index.ts:45-46`（远程基线 `QUOTA_PRESETS` ⊕ 远程 remote-config 缓存整体替换）→ settingsStore.quotaPresets。客户端侧有一份编译基线仅作「RPC 空态回落」（`useQuotaQuery.ts` 注释）——极小口径的客户端兜底；
- hover 查询：`useQuotaQuery.ts`（先 `quota.getCached` 即时填充再 `quota.fetch`）→ `transport/quota-message-handler.ts:24-26,35-58` → `QuotaService.fetch/refresh` → `@taiji/quota-fetchers` 声明式引擎（**远程发请求**）；cookie/apiKey 读**远程** `<dataDir>/secrets/`（`quota-service.ts:158-180` secretsDir；`extension-protocol/provider-store-paths.ts:243` getQuotaSecretPath）；缓存写**远程** `quota-cache.json`（getQuotaCachePath）；
- quota.configure（Settings 保存额度配置）：WS → `quota-message-handler.ts` → `QuotaService.configure`（`quota-service.ts:308-378`：persist providers.json extras → secrets 物理写入远程）→ 成功后 `broadcastProviderList`；
- unauthorized 自动续期：`useQuotaQuery.ts`（inflight 去重）→ **Electron IPC `quota:refresh-cookie`（`apps/electron/main/quota/quota-cookie-ipc.ts`）→ 客户端 main 隐藏窗口刷新器（`cookie-refresher.ts`）**：种 cookie 直读 **客户端** secrets 文件（`cookie-refresher.ts:159-167`，`<client dataDir>/secrets/<providerId>-cookie.txt`）→ 登录态在客户端浏览器 partition 刷新 → 导出 cookie 串回 renderer（不落盘）→ `quota.configure`（WS）→ 远程 QuotaService 单点写远程 secrets → 强制重查一次；
- picker 行额度标注 / 路由页 chip：`model-picker-data.ts:143-152`（routeQuotaOf ← useQuotaStore.byProvider）——消费的是远程查询结果的客户端内存投影，非本地数据。

**判定**：查询/缓存/凭据读取全远程；**续期执行体（隐藏窗口浏览器 + 种 cookie 源文件）在客户端**。差距 G2（§5）。

### 2.6 OAuth（provider 凭据形态之一）

- `config.oauthLogin / oauthCancel / hasOAuth / oauthLogout`（`transport/oauth-message-handler.ts:26-48`）→ `services/auth/auth-service.ts` → `auth/oauth-flow.ts`；
- device flow：轮询与 token exchange 全在**远程 runtime**——远程模式可用；
- callback flow：本地 callback http server 绑在**远程 runtime 的 127.0.0.1**（`oauth-flow.ts:497-560`，随机路径或固定 callbackPort，如 anthropic 53692）；authUrl 经 `auth.*` 广播回客户端，`packages/ui/src/features/settings/provider/OAuthDialog.vue:192` 在**客户端**浏览器 `window.open`；provider 授权后 redirect 到**客户端** `localhost:<port>/callback`——那里没有监听者（除非远程=本机）。
- **判定：callback flow OAuth 在远程模式断裂**（G1）；device flow 对齐。

### 2.7 其余设置页读取（语义注记）

- `config.detectSources` / `config.checkEnvVars`（`provider-message-handler.ts:69-71,317-323`）：检查**远程机器**的环境变量与凭据源。pi 在远程跑，语义上「对齐服务端」是正确行为；但用户在客户端 shell 里 export 的变量不生效，UI 无远程语境提示（G3）；
- `config.revealProviderApiKey`（`:70,344+`）：读**远程** auth.json 回显；
- `supportedLevels`：标注用远程 `appInfo.piVersion`（`message-broker.ts:281-285`）；
- 环境变量引用型凭据（`$ENV` 模板）：生效判定在远程 pi/凭据 resolver——同 G3 口径。

---

## 3. provider-live-sync（pi 侧模型快照同步 + 目录投喂）

- **运行位置**：pi 进程内；pi 由远程 runtime spawn，`TAIJI_AGENT_DATA_DIR` 指向**远程** dataDir。所有文件读写在远程机器；
- 通道①（加载时）：`session_start` → `ctx.modelRegistry.refresh({allowNetwork:false})` 重读远程 `<agentDir>/models.json` + rebuildProviders（`extensions/universal/provider-live-sync/src/index.ts` 头注；零网络）；
- 通道②（按需）：runtime `set_model` 失败 → 内部命令 `REFRESH_MODELS_COMMAND`（`session-model-control.ts:112`；`MessageDispatcher.sendSystemCommand`）→ 扩展刷新（失败收容落日志）→ runtime 重试 `set_model`；
- 目录投喂：`catalog-bridge.ts`——工厂期 `pi.registerProvider` 注入「内置基线 ⊕ 有效条目」并集，数据源 = **远程** `<dataDir>/provider-catalog-overlay.json` ⊕ pi `models-store.json`（条目级新者胜）；session_start 先 `reconcile` 注册对账再刷新；expired/never-seen/损坏 fail-safe 不注入（R1-R7 全降级路径见该文件头注）；
- 实例注入：`instances-bridge.ts`——远程 `provider-instances.json`（C-ext-32 单点）；
- **客户端可见性**：刷新只改远程 pi 进程内存注册表（不写盘）；展示列表的权威是远程 runtime 的磁盘聚合（§1.1 步骤 8），两侧同读同一批远程文件。存在一个设计内窗口：已开 session 的 pi 注册表可能短暂落后于 runtime 展示列表（新 overlay 条目），首次切换走「失败 → 刷新 → 重试」自愈链收敛，无静默不一致终态。

**判定：全远程；客户端经切换回执 + provider 广播间接看到刷新结果。对齐。**

---

## 4. gateway / 转发覆盖核查（问题 4）

- **WS 层无转发清单**：代理字节级透传（`proxy-server.ts` 头注「不做协议理解」），远程连接时不存在「某模型 RPC 打在本地 runtime」的路径——本机 runtime 不在 WS 数据路径上（仅作下游 auth token 源，`controller.ts:298-301`）。
- 模型相关 ClientMessageType 全集（均唯一落远程 runtime handler）：
  - `config.getProviders / setProvider / deleteProvider / toggleProviderEnabled / removeProviderByKind / providerInstances.* / refreshProviderCatalogs / listBuiltinProviders / detectSources / checkEnvVars / revealProviderApiKey / previewImportProviders / applyImportProviders / discoverModels / setDefaultModel / setScopedModels / oauthLogin / oauthCancel / hasOAuth / oauthLogout / listQuotaPresets`（`provider-message-handler.ts:60-75` 路由表 + `oauth-message-handler.ts:26-48` + `model-message-handler.ts:35-45`）；
  - `model.list / model.switch / session.setThinkingLevel`（`model-message-handler.ts:35-45`）；
  - `quota.fetch / getCached / refresh / configure`（`quota-message-handler.ts:24-26`）；
  - `aggregation.getRouteView / saveRoute / deleteRoute`（`aggregation-message-handler.ts:46-54`；路由存远程 providers.json extras，`config-service.ts:706-711`）；
  - `plugin.*`（wool / taiji 插件域，含 wool 模型——`PluginService` 在 runtime，安装与模型写入都在远程）。
- **非 WS 通道盘点**（ipcMain.handle 全量清单核查）：唯一模型/quota 相关 IPC = `quota:refresh-cookie`（客户端本地，G2）。其余（窗口/浏览器/更新/`rl:*` 管理/`LOCAL_FILE_READ`/字体/声音）与模型无关。`GET_DATA_DIR`（`gateway/bridge-handlers.ts:209`）仅作客户端路径展示（更新卡片、资源页）——远程模式下显示客户端路径，有展示性误导（G4），不属数据链路。
- **结论：不存在「模型相关 RPC 不在转发清单里」的缺口**；所有越出 WS 的模型相关通道只有 §5 的 G1/G2 两处。

---

## 5. 结论：现状逐条 + 与「完全对齐 + 自动同步」的差距清单

### 5.1 已对齐远程（服务端）的链路

| # | 链路 | 数据源位置 | 同步触发（现状） |
|---|---|---|---|
| 1 | composer 模型选择器列表（`config.providers`+`model.list`） | 远程 runtime 磁盘聚合 | 连接建立首推（自动）+ provider 变更广播（自动）+ modal 打开/连接后兜底拉（事件） |
| 2 | 切换模型 / thinking level | 远程 pi 进程（含失败→刷新→重试自愈链） | 用户动作即时 RPC |
| 3 | provider 增删改/启停/实例写盘（models.json / auth.json / providers.json / provider-instances.json） | 远程磁盘 | 用户动作即时 RPC |
| 4 | pi 目录 overlay（pi.dev）+ pi `models-store.json` | 远程网络出口 + 远程盘 | pi spawn 自刷（自动）+ 进 Provider 页（手动事件） |
| 5 | taiji remote-config 四域（清单/ quota-fetchers/retry-rules/模型元数据） | 远程网络出口 + 远程缓存 | 远程 runtime 启动 +30s（自动）+ 进 Provider 页（手动事件） |
| 6 | quota 查询 / 缓存 / presets / 凭据读取 | 远程网络 + 远程 secrets + 远程 quota-cache.json | hover/设置页动作（事件） |
| 7 | discoverModels / 测试连接 | 远程网络出口 | 用户动作 |
| 8 | provider-live-sync 快照刷新 + 目录/实例投喂 | 远程 pi 进程 + 远程文件 | session_start（自动）+ 切换失败按需（自动） |
| 9 | 默认模型 / scopedModels / supportedLevels / 聚合路由 | 远程（settings.json / providers.json extras / 远程 piVersion） | 同 #1 触发面 |

全部事件驱动、零周期轮询、零补偿定时器（ADR-0190/ADR-0122 口径）；断连窗口丢推送靠 pull 收敛（ADR-0097）。

### 5.2 差距清单（按影响排序）

| # | 差距 | 位置 | 影响 |
|---|---|---|---|
| G1 | **OAuth callback flow 断裂**：callback http server 绑远程 127.0.0.1，客户端浏览器回调不可达 | `oauth-flow.ts:497-560`；`OAuthDialog.vue:192,275` | 远程模式添加 anthropic/openrouter 等 callback-flow provider 卡在回调步；device flow 不受影响 |
| G2 | **quota cookie 自动续期执行体在客户端**：种 cookie 源读客户端 secrets（初始 cookie 实际在远程），登录浏览器 partition 在客户端 | `quota-cookie-ipc.ts`；`cookie-refresher.ts:159-167`；`useQuotaQuery.ts` | 功能最终可用（cookie 串经 quota.configure 写回远程），但续期首跳凭据源错位（无既有登录态可种子），且要求客户端可达目标站点 |
| G3 | **环境变量类凭据/源检测判远程机器 env**（`$ENV` 模板、detectSources、checkEnvVars） | `provider-message-handler.ts:317-323`；`provider-catalog.ts` env 判据 | 语义正确（pi 在远程）但客户端设置的环境变量静默不生效，UI 无远程语境提示 |
| G4 | **客户端路径展示**：GET_DATA_DIR 等在远程模式显示客户端数据目录 | `bridge-handlers.ts:209`；`UpdateCheckCard.vue`、`SettingsResourcePage.vue` | 展示性误导（「配置在哪」），不属数据链路 |
| G5 | **断连窗口推送丢失靠 pull 收敛**：无额外 reconcile 机制（也不应有，ADR-0097） | `App.vue:223`、`settings-lifecycle.ts:132` | 若「完全自动同步」要求零用户动作的即时性，断连→重连窗口内列表可能陈旧到下一次 pull/广播 |
| G6 | **版本口径**：catalog 快照编译进远程 app，远程/客户端版本不同时以远程为准（协议握手有版本校验） | `provider-catalog.ts` builtinData import | 非数据源错位，是「对齐远程」的推论；列出防误解 |

### 5.3 一句话结论

**现状架构已经是「模型数据完全对齐远程服务端」**：WS 全量透传 + 所有模型数据的读写/网络出口/缓存都在远程 runtime 与远程 pi 上，客户端只是投影。真正的功能缺口只有两处半——OAuth callback flow（G1，功能性阻断）、quota cookie 续期首跳（G2，可用但源错位）、以及展示层误导（G4）；「自动同步」在现状 = 事件驱动（连接首推 + 变更广播 + 进页刷新 + 启动 +30s），无周期轮询，断连窗口靠 pull 收敛（G5 是与「完全自动」目标的唯一时序缝隙，且属架构裁决内的正确形态）。
