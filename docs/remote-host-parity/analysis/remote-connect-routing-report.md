# 远程连接模式请求路由全景图（desktop-remote-connect）

只读侦查报告 · 基线 commit：feat-remote-host-open-cwd 工作树当前态 · 所有结论精确到 文件:行号。

## 0. 一句话结论（先读这个）

**分流不是「按 RPC 方法查白名单」，而是「按连接目标端口装饰」**：renderer 的 WS 永远连快照里给的 `ws://localhost:<port>`——local 模式该端口 = 本机 runtime 的 WS server；remote 模式该端口 = Electron main 里的本地代理（LocalProxyServer，127.0.0.1 临时端口），代理把帧**原样透传**给 RuntimeLink 持有的远程上游连接。因此：

- **所有 runtime WS RPC**（`CLIENT_MESSAGE_TYPES` 全集，packages/shared/src/protocol.ts:515-648）在 remote 模式下**全部打到远程 runtime**，无方法级白/黑名单；
- **所有 Electron IPC**（`ipcMain.handle`，108 个注册点）**恒定打在客户端本机 main**，永不进隧道；
- 分流的全部决策点只有三处代码：快照装饰器（main）、快照消费连接（renderer core）、重启路由双通道（main controller）。

```
local 模式:
  renderer ──ws://localhost:<runtimePort>──────────────▶ 本机 runtime WS server (packages/runtime)

remote 模式:
  renderer ──ws://localhost:<proxyPort>─▶ LocalProxyServer(main 内, 127.0.0.1)
                                            │ 透传(authed 下游⇄上游, 双向 JSON 帧)
                                            ▼
                              RuntimeLink 上游 WS(controller 持有, token 不出 main)
                                            ▼
                              远程主机 runtime WS server (packages/runtime, 0.0.0.0/127.0.0.1)

  renderer ──ipcRenderer.invoke──▶ Electron main ipcMain.handle（两条模式相同，恒本机）
```

---

## 1. Q1：gateway 如何决定转发给本地 runtime 还是远程 RuntimeLink

### 1.1 决策的唯一切换点 = 快照装饰（main 侧）

**决策谓词**：`RemoteLinkController.isRemoteActive()`（apps/electron/main/remote-link/controller.ts:202-210）——相位处于 `resolving/connecting/authenticating/loading/connected/reconnecting` 六态即视为「remote 活跃」；`idle/failed` 不活跃。

**装饰函数**：`decorateSnapshot()`（controller.ts:218-229）：

```ts
decorateSnapshot(snapshot: RuntimeTargetSnapshot | null): RuntimeTargetSnapshot | null {
  if (snapshot === null || !this.isRemoteActive() || this.proxyPort === null) return snapshot
  return {
    ...snapshot,
    port: this.proxyPort,            // ← 唯一的路由改写：换成代理端口
    mode: 'remote-proxy',
    hostInfo: this.hostInfo ?? undefined,
    linkStatus: this.getStatus(),
  }
}
```

`seq/runtimeId/token` **原样透传**（不伪造）——注意 `token` 仍是**本机 spawn token**，remote token 永不出 main。

**装饰注入的两条通道**：

| 通道 | 注入点 | 代码 |
|------|--------|------|
| ① 拉取：`get-runtime-target-snapshot` IPC | gateway 读口 | apps/electron/main/gateway/bridge-handlers.ts:200 `ipcMain.handle(GET_RUNTIME_TARGET_SNAPSHOT, () => deps.remoteLink?.decorateSnapshot(deps.runtime.targetSnapshot) ?? ...)` |
| ② 推送：`RUNTIME_PORT` 广播 | main→renderer 唯一出口 `webContents.send` 按通道拦截 | apps/electron/main/remote-link/send-decorator.ts:47-62 `attachRuntimePortSnapshotDecorator`（只对形似快照的载荷装饰，local 态装饰器为 null 逐字节直通）；每窗口安装于 apps/electron/main/main.ts:351 |

**控制器构造与接线**：main.ts:324-347（hosts 存档 + getLocalSnapshot + restartLocalRuntime + broadcast + `onTargetMigration` 全窗口 reload——local↔remote 端口迁移以重载承载，因 core 快照仲裁以 supervisor seq 为幂等基准，同 seq 迁移广播会被跳过）；main.ts:349-353 `createWindowFn` 建窗时装 send 装饰器；main.ts:359-374 `registerIpcHandlers({ ..., remoteLink })`；main.ts:605 before-quit `remoteLink.dispose()`。

### 1.2 renderer 侧的「决策」= 无条件消费快照端口

core 连接控制器（packages/core/src/transport/use-connection.ts）拿到快照后不做 local/remote 判断，直接连快照端口：

- URL 单点拼接：`localRuntimeUrl(port)` = `'ws://localhost:' + port`（use-connection.ts:63-67，注释明确「新增连接发起路径一律经连接控制器的快照分支取得连接目标」）；
- 快照裁决入口：`applyTargetSnapshot()`（use-connection.ts:296-313）——seq 幂等裁决后 `disconnect()` + `connectWs(localRuntimeUrl(snapshot.port), { auth: 'token', token: snapshot.token })`（:308）；拉取路径 `pullSnapshotQuietly`（:316-326）、`ensureConnectedToTarget`（:331-341）同锚点（:338）。

即：**renderer 完全不知道远程存在**——它连的「localhost 端口」由 main 决定，remote token/上游地址全在 main 内。

### 1.3 remote 模式帧路径（代理本体）

LocalProxyServer（apps/electron/main/remote-link/proxy-server.ts，方案 B main 统一网关）：

- 启动：`start()` 绑 `127.0.0.1` 临时端口（proxy-server.ts:178-202）；生命周期归 controller——`doConnect` 第 3 步起代理（controller.ts:262-296，起代理在 :291-300 一带）、teardown 时 `stop()`（proxy-server.ts:207-226）。
- 下游 auth：复刻 runtime 握手，判据 = **本机 spawn token**（热读 `getSpawnAuth`，controller.ts 注入于 doConnect 内 ：302-308；校验在 proxy-server.ts:353-385），回执 `{ok:true, runtimeId}` 与 runtime 逐字段同形，**刻意不回 hostInfo**（:380-383 注释：防 renderer 把远端 runtimeId 当本机实例核对锚）。
- 透传闸门：`forwardWhenUpstreamReady()`（proxy-server.ts:338-351）——`upstreamReady && upstream.readyState===OPEN` 才转发；未就绪窗口带 id 的 RPC 回 `upstream_unavailable` error envelope（id 原样回填，:353-351/:387-395），无 id 帧静默丢弃。
- 上游挂接：`attachUpstream()`（proxy-server.ts:228-262）——上游帧广播给全部 authed 下游；上游断开**不关下游**（断线策略，:246-254），下游重连目标稳定。
- 订阅意图登记与恢复：`trackSubscriptionIntent` / `getSubscribedSessionIds` / `restoreSubscribedSessions`（proxy-server.ts:142-166 + trackSubscriptionIntent 约 :320-336）——上游重连挂接时按并集代发 `session.subscribe` 补建远端订阅（远端 `onDisconnect → unsubscribeAll` 清过旧订阅，proxy-server.ts:228-262 注释）。
- 上游握手与重连：`handshakeOnce`（apps/electron/main/remote-link/handshake.ts）+ controller 退避重连 1s/2s/4s/8s 封顶（controller.ts:606-660，attemptReconnect :640；重连拨号目标每次从存档热取三元组 :694-712）。

### 1.4 local 模式帧路径

renderer WS 直连本机 runtime 进程的 WS server（不经过 main）：packages/runtime/src/transport/connection-manager.ts:374-400 `handleConnection`（127.0.0.1 或 LAN 绑定，start() :362-381）。main 在 local 模式不持有任何 socket/timer（controller 零变化红线，controller.ts:25-27）。

### 1.5 重启请求的双通道分流（唯一的「按模式路由」点）

| renderer 动作 | IPC 通道 | main 处理 | 远程模式下的实际落点 |
|---|---|---|---|
| 错误屏「重试」（core use-connection.retryRuntime） | `runtime-restart`（preload.ts:381 → bridge-handlers.ts:219-222） | `deps.runtime.restartRuntime()` = **本机 supervisor** | **本机 runtime**（无模式判断——remote 会话中触发即重启客户端本机 runtime，见 §5 审计项） |
| 远程状态条/设置页「重启远程 runtime」 | `rl:restart-runtime`（preload.ts:508 → remote-link-handlers.ts:53） | `controller.restartRuntime()`（controller.ts:403-433） | **remote 活跃** → `runtime.restart` 帧经 `proxy.sendUpstream`（:421）等 ack 后进 reconnecting；**remote 未活跃** → 回落本机 `restartLocalRuntime()`（:411-417） |

远端受理：connection-manager.ts:430-434 拦截 `runtime.restart`（传输层拦截、不进业务路由）→ `handleRuntimeRestart`（:640-666）回 ack 后延迟受控退出（退出码 `REMOTE_RESTART_EXIT_CODE=193`，packages/shared/src/remote-link.ts:36-44），server 侧 supervisor 按退出码分类重新拉起。

### 1.6 remote-access 换绑帧（另一条 main→runtime 控制通道）

设置页开关 `set-remote-access-enabled`（bridge-handlers.ts:248-264）→ 落盘 remote-access.json → 经回环控制连接 `sendRuntimeRemoteAccessFrame`（apps/electron/main/remote-link/loopback-control.ts:64-119）对**本机 runtime** 发 `runtime.remoteAccess` 帧 → 远端 connection-manager.ts:436-440 拦截 → `handleRuntimeRemoteAccess`（:669-711）close→listen 换绑 0.0.0.0/127.0.0.1。这条通道控制的是**客户端本机 runtime 是否对局域网开放**（即本机作为 server 的角色），与「客户端连远程」是两个独立方向。

---

## 2. Q2：始终走本机 Electron main 的能力清单（不经 runtime、不进隧道）

依据：全部 `ipcMain.handle` 注册点（`rg "ipcMain.handle" apps/electron/main` = 108 处，含测试豁免）。这些通道由 preload 白名单暴露（apps/electron/preload/preload.ts），renderer 直调 `@/lib/ipc` 包装（packages/renderer/src/lib/ipc.ts）。

### 2.1 特权 OS 能力（gateway/privileged-handlers.ts）

| IPC channel | main handler | 本机资源 |
|---|---|---|
| `open-external` | privileged-handlers.ts:43-56 | `shell.openExternal`（客户端默认浏览器） |
| `reveal-in-folder` | privileged-handlers.ts:61-72 | `shell.showItemInFolder`（客户端文件管理器） |
| `pick-directory` | privileged-handlers.ts:83-117 | `dialog.showOpenDialog`（客户端原生目录选择器） |
| `pick-file` | privileged-handlers.ts:120-148 | `dialog.showOpenDialog`（客户端原生文件选择器） |
| `window-minimize` / `window-toggle-maximize` / `window-toggle-fullscreen` / `window-is-fullscreen` / `window-close` | privileged-handlers.ts:151-183 | `BrowserWindow.fromWebContents(event.sender)`（客户端窗口） |
| `terminal-focus-changed` | privileged-handlers.ts:175-179 | main 内 window/terminal-focus 状态 |

### 2.2 桥接/状态类（gateway/bridge-handlers.ts）

| IPC channel | main handler | 说明 |
|---|---|---|
| `get-runtime-target-snapshot` | bridge-handlers.ts:200 | 唯一带 remote 装饰的读口（§1.1） |
| `get-runtime-start-error` | bridge-handlers.ts:204 | 本机 supervisor.startError |
| `get-data-dir` | bridge-handlers.ts:209-217 | **客户端**数据目录展示 |
| `runtime-restart` | bridge-handlers.ts:219-222 | 本机 supervisor 重启（见 §1.5 双通道） |
| `get-remote-access-info` / `rotate-remote-access-token` / `set-remote-access-enabled` | bridge-handlers.ts:226 / :230 / :248-264 | **客户端**本机 remote-access.json + 对本机 runtime 发换绑帧（§1.6） |
| `create-window` / `get-windows` / `focus-window` | bridge-handlers.ts:266-281 | 客户端窗口管理 |

### 2.3 browser drawer（gateway/browser-handlers.ts）

`browser:create/navigate/hide/show/focus/set-rect/destroy/back/forward/set-zoom/get-zoom/get-selection/overlay-state/shields/forward-keys`（browser-handlers.ts:98-190）——全部操作客户端 main 内的 `WebContentsView`（BrowserViewManager，main.ts:310-317）。浮层浏览器是客户端 UI 资产，网页内容在客户端渲染。

### 2.4 文件系统直读/直写（客户端磁盘）

| IPC channel | main handler | 本机资源 |
|---|---|---|
| `localFile:servable` / `localFile:read` | gateway/local-file-handlers.ts:110 / :133 | 客户端源码文件读取（chat html 支持）；另有 `local-file://` 协议 handler（main.ts:114 起，路径白名单 `getAllowedLocalFilePrefixes` 同模块） |
| `font:read-bytes` | gateway/font-handlers.ts:167-171 | 客户端字体文件字节读取 |
| `image-cache:write` | images/image-cache-ipc.ts:47-67 | 客户端 `<dataDir>/ext-sessions/<sid>/image-cache/` 落盘（toolResult 图片缓存） |
| `session:export-jsonl` | sessions/session-export-ipc.ts:113-159 | 源路径**客户端三树校验** + `dialog.showSaveDialog`（:100-111）+ 客户端 `copyFile` |
| `diagnostics:export-bundle` | diagnostics/diagnostics-export-ipc.ts:93+ | 客户端保存对话框 + 诊断包落盘 |
| `debug:run-log-retention` | logs/log-retention-ipc.ts:33 | 客户端日志清理触发 |
| `renderer-log` | logs/renderer-log-handler.ts:90 | 客户端 main.jsonl |
| `diagnostics:heap-sample` | diagnostics/heap-sample-ipc.ts:36 | 客户端堆采样登记 |

### 2.5 应用级功能（客户端体验）

| IPC channel | main handler | 本机资源 |
|---|---|---|
| `update:check/download/install`、`update:getPreloaded`、`update:getLaunchResult`、`update:getProxyConfig/setProxyConfig/testProxy`、`update:getPending/getSettings/setSettings`、`update:getCompatibleRestartCapability` | gateway/update-handlers.ts:535 / :574 / :582 / :702 / :774 / :723 / :728 / :750 / :757 / :767 / :779 / :762 | 客户端自动升级 + 客户端网络代理配置 |
| `update:openManualDir` | update-handlers.ts:806-813 | `shell.openPath`（客户端目录） |
| `pi:getGuidance` / `pi:retrySetup` | update-handlers.ts:487 / :488-502 | 客户端 pi 安装状态（getDataDir 读）+ `restartRuntimeOntoCachedPi` |
| `sound:list` / `sound:play` | gateway/sound-handlers.ts:263 / :267 | 客户端系统提示音播放 |
| `quota:refresh-cookie` | quota/quota-cookie-ipc.ts:56-60 | 客户端隐藏窗口加载平台页刷 cookie |
| `shortcut`（main→renderer 推送） | shortcuts/shortcut-registry.ts:45-56 | `globalShortcut` 注册在客户端 |

### 2.6 远程互连管理面本身（gateway/remote-link-handlers.ts:41-78）

`rl:get-status` / `rl:connect` / `rl:disconnect` / `rl:restart-runtime` / `rl:discover` / `rl:hosts:list` / `rl:hosts:save` / `rl:hosts:remove`——连接的发起/状态/主机存档管理。存档 token 经 safeStorage 加密落客户端磁盘（main.ts:324 `RemoteHostStore({ safeStorage })`；RemoteHostView 剥 token，packages/shared/src/remote-link.ts:196-215）。`rl:discover` 局域网扫描在客户端 main 执行（controller.ts:478-495 + remote-link/lan-discovery.ts）。

### 2.7 renderer 内自足（无 main handler，天然客户端）

剪贴板：`navigator.clipboard` 直接在 renderer 用（packages/renderer/src/composables/useCopy.ts:35 等 10+ 调用点）——复制的是**客户端剪贴板**，无 IPC 通道。

---

## 3. Q3：哪些 RPC 被代理到远程 runtime，哪些仍打在本地

### 3.1 结论：WS 帧无白/黑名单，全部透传

代理透传逻辑（proxy-server.ts:338-351）对 authed 下游的**任意** JSON 帧原样 `sendUpstream`，`parseFrameHead` 只抽 `{type,id,sessionId}` 用于 error envelope 回填与订阅意图登记，**不做方法过滤**（proxy-server.ts:66-91 注释「最小帧解析……不做协议校验」；模块头 :17-18「双向透传 JSON 帧（text 原样转发，不做协议理解）」）。

因此 remote 模式下，`CLIENT_MESSAGE_TYPES` 全集（protocol.ts:515-648）——包括 config.*（约 90 个配置读写）、session.*（约 60 个会话操作）、file.*、git.*、terminal.*、workspace.*、mcp.*、extension.*、plugin.*、model.*、quota.*、delivery.*、message.send/abort 等——**全部在远程主机执行**：读写远程的 `~/.pi`、远程文件系统、远程 git 仓库、远程终端。业务路由分发在 runtime server：connection-manager.ts:440 `callbacks.onMessage` → server.ts:576-628 `handleMessage`（routes 表 + settingsHandler 兜底）。

**协议级例外（2 个，传输层拦截、不进业务路由）**——它们在 **server 侧**（即 remote 模式下= 远程主机）执行：

| 帧类型 | 拦截点 | server 侧行为 |
|---|---|---|
| `runtime.restart` | connection-manager.ts:430-434 | handleRuntimeRestart（:640-666）：回 ack → 受控退出（码 193）→ server supervisor 重新拉起 |
| `runtime.remoteAccess` | connection-manager.ts:436-440 | handleRuntimeRemoteAccess（:669-711）：踢非回环 + close→listen 换绑 + ack（ok/bound/detail） |

客户端 main 是这两个帧的**唯一合法发送方**（renderer 不直接发）：`runtime.restart` 由 controller 重启路由发（controller.ts:421）；`runtime.remoteAccess` 由 loopback-control 发给**本机** runtime（loopback-control.ts:64-119）。

### 3.2 「仍打在本地」的完整边界

remote 模式下打在本地的 = §2 全表（Electron IPC 面）+ 客户端剪贴板。没有「部分 WS RPC 留本地」的机制——分流粒度是**整条 WS 连接**，不是单条 RPC。

### 3.3 凭据边界（与分流互补）

- 下游 auth 用本机 spawn token（快照透传），remote token 不出 main（proxy-server.ts:376-383；remote-link.ts:14-16 契约声明）；
- 远端 runtime 的准入 token 集合 = {spawn token} ∪ {remote token 热读}（connection-manager.ts:518-523 `isAcceptedToken`）——本机 renderer/控制连接与远程客户端走同一准入面，无通道级 capability（:510-516 注释；明文凭据 `config.revealProviderApiKey` 的远程可达性裁决登记见 ADR-0144）。

---

## 4. Q4：renderer 如何感知「当前连接的是远程主机」

### 4.1 主通道：rl:* 状态族（唯一 UI 感知面）

| 环节 | 代码 |
|---|---|
| main 状态推送 | controller `pushStatus()` → `RL_STATUS_UPDATED` 广播（controller.ts:546-550；相位变化即时推，纯 RTT 节流 5s :552-556）；`getStatus()` 同形载荷（:177-190） |
| preload 暴露 | preload.ts:499-518（rlGetStatus/rlOnStatusUpdated/rlConnect/rlDisconnect/rlRestartRuntime/rlDiscover/rlOnDiscoverResult/rlHostsList/rlHostsSave/rlHostsRemove） |
| renderer 拉取+订阅装配 | stores/remote-link.ts:127-137 `ensureSubscribed()`（先拉 `rl:get-status` 快照再订阅推送——对齐「Runtime broadcast 时序竞争」规则） |
| 状态落点 | stores/remote-link.ts:66 `status = ref<RemoteLinkStatus>({phase:'idle'})`；:78-96 `applyStatus`（status 写入 + hostInfo 推算基准维护） |
| 派生连接态 | stores/remote-link.ts:64-65 `isConnected = phase==='connected' \|\| 'reconnecting'` |
| composable 封装 | composables/useRemoteLink.ts:27-101（status/isConnected/hostInfoReceivedAt/discovery + connect/disconnect/restartRuntime/hosts CRUD/discover 薄层） |
| UI 挂载 | sidebar/Sidebar.vue:33 `<RemoteLinkStatusBar v-if="remoteLinkIsConnected" />`（:466-467 数据源）；components/remote-link/RemoteLinkStatusBar.vue:101/:113-141（主文案 hostInfo.hostname，uptime 本端推算）；RemoteLinkDialog.vue:136-148（连接确认页 hostInfo 详情）；RemoteHostGroup.vue:52；设置页 settings/remote-connection/ClientSection.vue + RemoteConnectionPage.vue:9 |

`RemoteLinkStatus` 契约（packages/shared/src/remote-link.ts:171-186）：`phase / target{host,port} / hostInfo / rttMs / reconnectAttempt / failure{kind,detail}`。

### 4.2 辅通道：快照装饰字段（契约已立，renderer 当前零消费者）

`RuntimeTargetSnapshot` 契约含 `mode?: 'local' | 'remote-proxy'`、`hostInfo?`、`linkStatus?`（packages/shared/src/protocol.ts:663-670）。**grep 证实 renderer/core 目前无任何 `mode === 'remote-proxy'` 消费点**（全仓仅 protocol.ts 定义 + controller.ts:223 生产）。即 renderer 判「在远程」只看 rl:* 状态；快照的 mode/hostInfo/linkStatus 是给未来消费者/调试预留的装饰载荷——快照对 renderer 的**功能性意义只有 port**（连哪）与 token（本机 spawn token，喂代理 auth）与 runtimeId（auth 核对锚，见下）。

### 4.3 runtimeId 的双重语义（易混淆点）

| 标识 | 来源 | 用途 |
|---|---|---|
| `snapshot.runtimeId` | 本机 spawn 签发（透传，remote 模式不变） | renderer auth 核对锚：`auth.result.runtimeId ≠ expected.runtimeId` → fail-fast（use-connection.ts:398-406 `installLocalAuthVerification`，连续 2 次不一致置 failed :226-241）。remote 模式下代理回执的本机 runtimeId（proxy-server.ts:383）与本锚一致，核对恒过 |
| `hostInfo.runtimeId` | 远端 auth ack（controller 握手学得，controller.ts:315） | 远端实例标识：远程重启感知 = 值变化（remote-link.ts:103-118 字段注释「重启感知锚：值变化 = 远端 runtime 已换实例」）；随 `RL_STATUS_UPDATED` 推给 store（:78-96） |

---

## 5. 为后续排查预留：「远程连接下误用客户端本机资源」的候选清单

按本报告的分流边界，以下 UI 操作在 remote 会话中**命中客户端本机资源**，是后续审计的直接入口：

1. **`runtime-restart` IPC 无模式判断**：core `retryRuntime` → `runtime-restart` → 本机 supervisor（bridge-handlers.ts:219）。remote 会话中若触发（如 renderer 错误屏），重启的是客户端本机 runtime 而非远端——两条重启通道（§1.5）并存且语义不同。
2. **remote-access 设置分区恒本机**：`get/rotate/set-remote-access-*`（bridge-handlers.ts:226-264）控制**客户端**本机 runtime 的 LAN 绑定——remote 会话中设置页该分区操作的是客户端自身的 server 角色。
3. **`get-data-dir`**（bridge-handlers.ts:209）：展示客户端数据目录；配置类页面若混用它与 WS `config.*`（远程配置），会出现「路径显示本机、内容读远端」的错位。
4. **文件选择/导出族**：`pick-directory` / `pick-file` / `session:export-jsonl` / `diagnostics:export-bundle`（§2.1/§2.4）——选择器与保存目标都在客户端；被导出的会话 JSONL 源路径校验按**客户端三树**（session-export-ipc.ts:121-127）——remote 会话的 session 文件在远端磁盘，客户端校验必拒（该入口在 remote 下天然不可用，需确认 UI 是否已禁用）。
5. **`image-cache:write`**：toolResult 图片落**客户端** ext-sessions 树——remote 会话的图片缓存分离于远端（属设计内还是误用，待裁决）。
6. **`local-file://` 协议与 `localFile:read`**：对话流内 markdown 相对资源按 session cwd 解析（markdown-sanitize 通道）——remote 会话的 cwd 是远端路径，客户端协议白名单（computeLocalFileReadPrefixes）能否命中待查。
7. **浮层浏览器 `browser:*`**：网页在客户端渲染（含 `browser:get-selection` 回填）——对「远端打开的链接」是客户端侧消费，属设计内。
8. **剪贴板**：`taiji-connect://` 连接串粘贴复制均走客户端剪贴板（RemoteLinkDialog.vue:382）——连接串含 token 明文进客户端剪贴板，设计文档已裁决（轮换兜底，remote-link.ts:126-128）。

---

## 附：关键文件行号索引

| 文件 | 关键行 |
|---|---|
| apps/electron/main/main.ts | :324 controller 构造 · :337 onTargetMigration(reload) · :351 send 装饰器安装 · :359-374 registerIpcHandlers · :605 dispose |
| apps/electron/main/remote-link/controller.ts | :177 getStatus · :202 isRemoteActive · :218 decorateSnapshot · :233 snapshotDecorator · :262 doConnect · :403/:409 restart 路由 · :478 discover · :558 broadcastRuntimePort · :567 attachUpstream · :606 enterReconnecting · :640 attemptReconnect · :694-712 重连目标热取 |
| apps/electron/main/remote-link/proxy-server.ts | :142-166 订阅登记/恢复 · :178 start(127.0.0.1) · :207 stop · :228 attachUpstream(含断线策略) · :287 sendUpstream · :338-351 透传闸门 · :353-385 下游 auth(本机 spawn token, 不回 hostInfo) · :387-395 upstream_unavailable |
| apps/electron/main/remote-link/send-decorator.ts | :47-62 RUNTIME_PORT 载荷装饰 |
| apps/electron/main/remote-link/loopback-control.ts | :64-119 本机换绑帧（runtime.remoteAccess） |
| apps/electron/main/remote-link/server-binding.ts | :54+ /health 绑定面反查 |
| apps/electron/main/gateway/bridge-handlers.ts | :200 快照读口（装饰注入点①） · :219 runtime-restart(本机) · :226-264 remote-access 三通道 · :266-281 窗口 |
| apps/electron/main/gateway/remote-link-handlers.ts | :41-78 rl:* 全族 |
| apps/electron/main/gateway/privileged-handlers.ts | :43-183 特权 OS 面（openExternal/reveal/dialog/窗口控制） |
| packages/shared/src/protocol.ts | :515-648 CLIENT_MESSAGE_TYPES 全集 · :663-670 快照装饰字段契约 |
| packages/shared/src/remote-link.ts | :36-44 重启退出码 · :77-95 RemoteLinkPhase · :97-116 FailureKind · :118-133 RemoteLinkStatus · :171-186 契约 · :217-268 连接串 · :103-118 hostInfo 契约 |
| packages/core/src/transport/use-connection.ts | :63-67 localRuntimeUrl 单点 · :296-313 applyTargetSnapshot(连接目标裁决) · :398+ auth 实例核对 |
| packages/core/src/transport/ws-client.ts | 连接状态机（disconnected/connecting/connected/restarting/failed/waiting-runtime；断连无自动重连） |
| packages/runtime/src/transport/connection-manager.ts | :362-381 start(绑定面) · :374 handleConnection · :402 handleRawMessage · :430/:436 两帧拦截 · :458 handleUnauthedMessage(auth+hostInfo 回执 :491-500) · :518-523 token 集合校验 · :541-556 /health 载荷 · :607 心跳 · :640-666 restart 受理 · :669-711 remoteAccess 受理 · :784-801 踢非回环 |
| packages/runtime/src/transport/server.ts | :576-628 handleMessage 业务路由分发 |
| packages/renderer/src/stores/remote-link.ts | :66 status · :64-65 isConnected · :78-96 applyStatus · :127-137 ensureSubscribed |
| packages/renderer/src/composables/useRemoteLink.ts | :27-101 rl 消费薄层 |
| packages/renderer/src/components/sidebar/Sidebar.vue | :33 状态条挂载 · :466-467 数据源 |
| apps/electron/preload/preload.ts | :370-545 IPC 白名单面（:381 runtime-restart / :387 快照 / :499-518 rl:*） |
