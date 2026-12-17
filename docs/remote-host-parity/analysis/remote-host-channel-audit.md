# 远程连接通道作用机器审计（只读侦查）

项目根：`<workspace>/feat-remote-host-open-cwd`（taiji）。审计对象：gateway 全部 RPC/事件 channel 在远程连接（renderer → 本机 gateway → RuntimeLink WS → 远程 runtime）时的作用机器。

## 0. 转发架构（审计基准）

- remote-link = **透明 WS 代理**：renderer 永远连 `ws://localhost:<proxyPort>`，代理把本机 renderer 与远程 runtime 双向透传 JSON 帧，不做协议理解（`apps/electron/main/remote-link/proxy-server.ts:1-17`；`apps/electron/main/remote-link/controller.ts:1-17`）。
- 推论：**全部 ClientMessageType/ServerMessageType 帧（protocol.ts 全量清单）在远程 runtime 执行**。runtime 侧 30 个 `*-message-handler.ts` + `server.ts` 路由是 handler 注册基座；传输层拦截例外仅 `auth` / `runtime.restart` / `runtime.remoteAccess`（`packages/runtime/src/transport/connection-manager.ts:430,436`）。
- 因此错位面收敛为：**不走 WS 代理的通道**——Electron IPC（gateway/*-handlers.ts）、local-file 协议 handler、渲染进程内 URL 构造。这些全部作用于**客户端**。

## 1. 底表 A：WS 通道域 → 远程 runtime

| 域（代表 channel） | 作用机器 | 证据 |
|---|---|---|
| session.*（history/list/subscribe/import/archive/fork/handoff/trace/plan/subagents/workflows/logDump/compact/writeImage/migrateImage/writeSegments/removeAttachment） | 远程 | `packages/runtime/src/transport/session-message-handler.ts`（2232 行域 handler）；`session-service.ts:1895` writeImage→attachmentStore（远程 ext-sessions 树） |
| message.* / delivery.*（send/abort/submit/cancel/drain/peek/edit/bash） | 远程 | 投递内核在 runtime（`session-delivery-topic.ts` / `session-manager-handler.ts`） |
| body.subscribe / notice.append / client.ack | 远程 | `session-message-handler.ts`（chat-log 方案 A 记录集在 runtime） |
| file.*（read/tree/tree.expand/search/search.cwd/write.create/rename/delete） | 远程 | `file-message-handler.ts:42-58`；`file-service.ts:218-259`（cwd 守门 + skill 白名单在 runtime 宿主磁盘） |
| git.*（status/diff/stage/commit/checkout/createBranch） | 远程 | `git-message-handler.ts` + `services/git-service.ts` |
| worktree.*（create/list/listBranches）+ config.setWorktreeRootDir/SetupScript/Timeout/DefaultBaseBranch | 远程 | `worktree-message-handler.ts`（185 行）；git 操作落 runtime 宿主 |
| terminal.*（spawn/write/resize/kill/attach/list） | 远程（PTY 在远程宿主） | `terminal-message-handler.ts` |
| config.* provider 族（getProviders/setProvider/toggleProviderEnabled/providerInstances.*/discoverModels/refreshProviderCatalogs/oauth*/hasOAuth/revealProviderApiKey/checkEnvVars/preview·applyImportProviders/listBuiltinProviders/listQuotaPresets） | 远程（写远程 models.json / auth.json；远程网络） | `provider-message-handler.ts:74,387`；`services/auth/` |
| config.* 资源族（scanSkills/setSkill/scanAgents/scanSessionSkills/setSkillDirs/AgentDirs/ExtensionDirs/getSystemPrompt） | 远程 | `resources-message-handler.ts`（139 行） |
| config.* 配置族（retryConfig/retryRules/networkProxy*/terminalConfig/quotaCallRefresh/rename*/smartContext*/codemode*/timeout/setupScript/uiLocale） | 远程（写远程 dataDir 配置文件） | `settings-message-handler.ts`、`retry-rules-config-message-handler.ts`、`network-proxy-config-message-handler.ts`、`config-preferences-message-handler.ts:57-60`（uiLocale 写 `<dataDir>/ui-preferences.json`） |
| config.setToolPermissions / config.setDefaultModel / setScopedModels / aggregation.* | 远程 | `tool-permissions-message-handler.ts`、`aggregation-message-handler.ts` |
| model.list / model.switch / session.setThinkingLevel / subagent.setModel | 远程 | `model-message-handler.ts`、`subagent-message-handler.ts` |
| extension.*（list/toggle/install/uninstall/upgrade/installGit/recommended/pendingRequests/ui_response） | 远程（装到远程 pi 目录） | `extension-message-handler.ts` + `extension-service.ts:158-164,729-752`。**installDir 入参路径来源=客户端 pickDirectory → 远程 readdir 必败（见错位 #8）** |
| plugin.*（list/install/catalog/prepareInstall/config.get·set/uiEvent/invoke…） | 远程（PluginService Worker 在 runtime 宿主；npm 下载走远程网络） | `plugin-message-handler.ts`（334 行）+ `services/plugin-service/` |
| preset.* | 远程 | `preset-message-handler.ts` |
| project.*（load/createProject/rename/remove/setActive） | 远程 | `project-message-handler.ts` |
| quota.*（fetch/getCached/configure/refresh） | 远程执行 fetcher + 读远程 secrets | `quota-message-handler.ts` + `quota-service.ts:180`（secretsDir=远程 dataDir）+ `quota-providers/index.ts:33`。**cookie 刷新入口在客户端（错位 #6）** |
| usage.*（getStats/getAnalysis/clearLedger） | 远程 | `usage-message-handler.ts` |
| workspace.*（listRecent/record/detect/setPinned/defaultSessionDir） | 远程 | `workspace-message-handler.ts` |
| mcp.*（七 RPC） | 远程（pi 用户级 mcp.json 在远程） | `mcp-message-handler.ts` |
| canvas.*（list/get/mutate） | 远程 | `canvas-message-handler.ts` |
| btw.create/remove | 远程 | `btw-message-handler.ts` |
| session-view.md 导出 / history-index（turns.json） | 远程（runtime 侧落盘） | `services/session/session-content-cascade.ts:34-35`；`services/session/turn-index-store.ts` |
| tts.*（getConfig/configure/speak/getCapabilities） | 远程合成，落**远程** `<dataDir>/tts-cache` | `tts-message-handler.ts` + `tts-service.ts:296-297`。**播放错位（见 #4）** |
| remote-config 拉取（configs/remote 两域） | 远程（runtime fetch + 远程磁盘缓存） | `services/remote-config/remote-config-fetch.ts:20,37` |
| runtime.readiness / auth 握手 | 远程 | `connection-manager.ts`（传输层） |
| runtime.restart / runtime.remoteAccess | 远程（已确认，占位） | `connection-manager.ts:430,436` 传输层拦截；客户端入口 `remote-link-handlers.ts:53`（rl:restart-runtime 按 local/remote 路由） |
| **已知①** 打开文件夹（pick-directory） | 客户端弹窗（已确认，占位） | `privileged-handlers.ts:83-108` |
| **已知②** 模型/设置数据源 | 待对齐（已确认，占位） | — |

## 2. 底表 B：Electron IPC 通道 → 客户端 main

| IPC 通道 | 作用机器 | 证据 |
|---|---|---|
| pick-directory / pick-file | 客户端弹窗 | `gateway/privileged-handlers.ts:83-108,120-146` |
| open-external | 客户端浏览器 | `privileged-handlers.ts:43-53` |
| reveal-in-folder | 客户端 Finder（`shell.showItemInFolder`，对不存在文件静默 no-op） | `privileged-handlers.ts:61-71` |
| window 控制族（minimize/maximize/fullscreen/close/focus） | 客户端 | `privileged-handlers.ts:151-180`；`bridge-handlers.ts:238-247` |
| get-runtime-target-snapshot（remote 期装饰为代理端口+mode:'remote-proxy'）/ get-runtime-start-error / runtime-restart（**本地 supervisor 重启**）/ windows | 客户端 | `bridge-handlers.ts:166,176,185-188,238-247` |
| remote-access 三件（get-info/rotate-token/set-enabled） | 客户端（写客户端 remote-access.json + 回环帧到本地 runtime；本机作为被连方的配置，设计如此） | `bridge-handlers.ts:191-217` |
| get-data-dir | 客户端 dataDir | `bridge-handlers.ts:186-196` |
| local-file 协议 handler（`protocol.handle('local-file')`，图片/iframe 服务） | 客户端磁盘白名单 | `main.ts` 注册；白名单 `utils/local-file-prefixes.ts:19-46`（客户端 dataDir/appPath/tmpdir/~/Documents·Desktop·Downloads + 客户端 sessions 目录派生的 `.tmp/` 子树） |
| localFile:servable / localFile:read | 客户端磁盘（收窄=客户端现存会话 artifacts 子树 + 客户端 `.tmp/` 子树） | `gateway/local-file-handlers.ts:107-142` |
| image-cache:write | 客户端落盘 `<client dataDir>/ext-sessions/<sid>/image-cache/` | `images/image-cache-ipc.ts:52-70` |
| session:export-jsonl | 客户端（getPiAgentDir 三树校验 + `fs.copyFile` 直复制客户端磁盘） | `sessions/session-export-ipc.ts:60-77,93+` |
| quota:refresh-cookie | 客户端（隐藏窗口加载平台页刷 cookie → 写**客户端** `<dataDir>/secrets/<providerId>-cookie.txt`） | `quota/quota-cookie-ipc.ts:56+` |
| font:read-bytes | 客户端（纯客户端字体渲染，`document.fonts.add()`，无远程消费方） | `gateway/font-handlers.ts:167` |
| sound:list / sound:play | 客户端（纯客户端提示音） | `gateway/sound-handlers.ts:263,267` |
| update:*（自动升级 + 升级代理配置） | 客户端 | `gateway/update-handlers.ts` |
| diagnostics:export / debug:run-log-retention / heap-sample | 客户端（客户端日志/堆） | `diagnostics/diagnostics-export-ipc.ts:93`、`logs/log-retention-ipc.ts:33` |
| browser:*（内嵌浏览器抽屉 BrowserView） | 客户端 | `gateway/browser-handlers.ts:98-190` |
| rl:*（connect/disconnect/status/hosts/discover/restart-runtime） | 客户端连接管理（设计如此） | `gateway/remote-link-handlers.ts:41-74` |
| renderer-log / renderer-heap | 客户端 | `logs/renderer-log-handler.ts` |

## 3. 底表 C：渲染进程直接行为（无通道，进程内）

| 行为 | 发生位置 | 证据 |
|---|---|---|
| markdown 相对资源解析（img src → `resolveResourcePath(resourceBaseDir)` → `local-file://`） | **渲染进程解析**（resourceBaseDir=远程 session cwd）+ **客户端 main 服务**（白名单拦截） | `packages/ui/src/features/chat/markdown-sanitize.ts:136-151,210-212,235`；装配 `useChatViewDeps.ts:196-207` |
| 用户贴图回显（image segment path → local-file://，失败降级 badge） | 客户端加载 | `packages/ui/src/features/chat/ImageThumb.vue:35,51-54` |
| toolResult 图片（base64 经 WS 到达 → 客户端 image-cache 落盘 → local-file:// 显示） | 客户端缓存+加载 | `packages/core/src/domain/chat/image-cache.ts`（编排）+ `ToolResultImages.vue:12-16` |
| composer 附件 chip 缩略图（path → local-file://，失败回退图标） | 客户端加载 | `ContextChipsBar.vue:30-42` |
| DetailPane 图片预览 / 文本预览（先 localFileRead，失败回落 file.read WS） | 客户端加载 + WS 回落 | `DetailPane.vue:268,391-407`；`useDetailPane.ts:116,144-145` |
| html-preview 内联容器（probeArtifact=localFileServable、源码=localFileRead） | 客户端预检/读盘 | `useChatViewDeps.ts:267-278`；`html-preview-path.ts` |
| TTS 播放（tts.speak 回的 filePath → local-file:// `<audio>`） | 客户端加载 | `useTtsPlayer.ts:77-80,161` |
| 粘贴/拖拽图片（FileReader 读客户端剪贴板/文件 → base64 → session.writeImage WS） | 客户端读内容（内容搬运，正确） | `useImageAttachment.ts` |
| OAuth 授权 URL 打开（`window.open`） | 客户端浏览器 | `packages/ui/src/features/settings/provider/OAuthDialog.vue:192` |

## 4. 疑似错位清单

| # | 场景 | 当前行为 | 期望行为 | 置信度 |
|---|---|---|---|---|
| 1 | **对话流图片族**：markdown 相对资源（按远程 session cwd 解析）、用户贴图回显（writeImage 回执=远程路径）、附件 chip 缩略、DetailPane 图片预览 | renderer 把**远程绝对路径**拼成 `local-file://` → 客户端 main 白名单（不含任何远程路径）403 → 全部降级占位/badge（有优雅降级，功能可用但图片不可见） | 相对/产物类资源经远程 runtime 读取回传（如 file.read 二进制通道或 base64 内联），或远程路径资源代理服务 | 高 |
| 2 | **html-preview 内联容器**（chat-html-support）：artifacts 预检 localFile:servable、源码 localFile:read、`.tmp/` 子树准入 | 白名单=**客户端**现存会话 artifacts 子树 + **客户端** sessions 目录派生的 `.tmp/` 集；远程会话产物在远程磁盘 → 预检失败、源码读失败、`.tmp` 越界拒绝 | artifacts 读取走 WS（远程 ext-sessions 树）；准入集从远程会话派生 | 高 |
| 3 | **会话 JSONL 导出**（侧栏右键） | `SESSION_EXPORT_JSONL` IPC：客户端 main 按客户端 `getPiAgentDir()` 三树校验 + `copyFile`；远程会话的 sessionFile 是远程路径 → EPATH 拒绝，菜单点了必错 | 导出走 WS：远程 runtime 读远程 JSONL 流式回传字节，落盘对话框仍在客户端 | 高 |
| 4 | **TTS 朗读** | `tts.speak` 在远程合成，WAV 落**远程** tts-cache，reply 回远程路径；renderer 拼本地 `local-file://` 播放 → 403 无声 | 音频字节经 WS 回传（base64/二进制），客户端临时落盘或 data URL 播放 | 高 |
| 5 | **OAuth callback flow（anthropic 固定端口 53692 / openrouter 动态端口）** | 回调 server 起**远程** runtime 宿主 127.0.0.1；authUrl 经 `auth.authUrl` 帧到 renderer 用客户端浏览器打开 → provider 回跳 `http://localhost:53692/callback` 打在**客户端**回环，无人监听 → 登录卡死 | 回调服务迁客户端 main（凭据再经安全通道交给目标 runtime），或远程模式禁用 callback 系 provider 只留 device flow | 高 |
| 6 | **quota cookie 登录态刷新**（设置页入口） | 客户端 main 隐藏窗口刷 cookie 写**客户端** secrets；quota fetcher 在远程执行、读**远程** `<dataDir>/secrets/` → 刷新了也读不到 | cookie 刷新产物经 WS 上报目标 runtime 写远程 secrets（或 fetcher 留客户端执行） | 高 |
| 7 | **+ 菜单附件/图片选择**（pickFile） | 客户端弹窗选中客户端路径，image chip 直接以原 path 入消息、file chip「pi 收到裸 path 自己 read」→ 远程 pi 读不到（已知①同族但独立入口） | 选中后读内容上传（writeImage 同路）或远程可达的路径选择 | 高 |
| 8 | **extension 本地目录安装** | 设置页 `chooseDirectory`（客户端弹窗）→ `extension.installDir(path)` WS → 远程 `readdirSync` 该客户端路径 → 必败（已知①同族） | 目录内容打包上传，或明确降级提示 | 高 |
| 9 | **导入 pi 会话**（useImportSession） | 客户端 pickDirectory 选根 → `session.importCandidates { rootDir }` WS → 远程扫描客户端路径 → 必败（同族） | 同 #7/#8 | 高 |
| 10 | **reveal-in-folder**（TraceInspector 损坏行「打开所在目录」、CommandDocPanel） | 客户端 `shell.showItemInFolder(远程路径)` → 静默 no-op，用户无反馈 | 远程模式禁用/改提示，或经远程读回后本地落地再 reveal | 中 |
| 11 | **设置页数据目录/强制目录展示**（SettingsResourcePage/ExtensionPage） | `GET_DATA_DIR` IPC 回**客户端** dataDir；而 skills/agents/extensions 清单经 WS 来自**远程** → 页面并列展示两台机器的路径，误导 | 目录展示随连接目标走（远程模式展示远程路径或标注主机） | 中 |
| 12 | **迁移/导入 provider（detectSources / previewImportProviders / applyImportProviders）** | 在**远程**宿主 home 扫 `~/.claude`、`~/.codex` 等；功能意图是迁「用户本机」其他 agent 配置 → 远程模式扫错机器 | 明确语义：迁客户端机器配置需在客户端扫后经 WS 上传 | 中 |
| 13 | **连接失败「重试」按钮**（App.vue onRetry → retryRuntime） | 桌面端 `resolveConnectionMode` 只看 `ports.ipc` 有无（不看 snapshot.mode='remote-proxy'）→ remote 模式仍判 'local' → 重启**本地 supervisor** 而非远程（rl:restart-runtime 的远程路由未被该入口走） | 形态裁决感知 remote-proxy；remote 态重试走 rl:restart-runtime | 中（remote 态 failed 面较窄：代理对下游不掉线） |
| 14 | **toolResult 图片客户端 image-cache**（形态性记录） | base64 经 WS 到达 → 客户端落盘缓存 → 显示可用；属「本地缓存被远程会话消费」，另远程宿主自身 image-cache 与之并存双写 | 如需对齐可改为远程缓存路径引用 + WS 取回；现状功能不坏 | 低（信息项） |
| 15 | **诊断包导出**（diagnostics:export） | 只收客户端 main/renderer 日志；远程连接排障时关键证据（runtime 日志、pi stdout tee）在远程 | 提示覆盖范围或经 WS 拉远程日志段 | 低 |
| 16 | **preset（提问预设）等用户内容按主机分片** | 预设/usage/workspace 记录全落远程 dataDir，换主机即「空」 | 设计取舍问题：用户创作类内容是否应随账号/客户端走 | 低 |

## 5. 对齐确认（核查过、无机器错位）

- **会话数据读取链**：session.history / subscribe / getMessageCount / getState / trace / plan / subagents / workflows 全部 WS → 远程读远程 jsonl/ext-sessions 树（唯一例外=图片显示，见 #1）。
- **附件写入链**：粘贴/拖拽 = 客户端读内容（ inherent）→ base64 → `session.writeImage` WS → 远程 attachments；landing tmpdir 降级与 migrateImage 同在远程。链路一致（显示侧除外）。
- **session-view.md / history-index / btw / handoff**：全部 runtime 侧（远程）。
- **文件树 / 文件搜索 / 文本预览 / git / worktree / 终端**（PTY 远程）：WS → 远程。
- **通知**：无 OS 级通知通道；`extension:notify` WS 帧 → renderer 应用内 toast（帧经代理可达客户端）→ 对齐。scheduler 定时在远程 pi（执行体在远程，属对齐；离线期照常触发，回连拉取收敛）。
- **canvas / plugin / mcp / preset / usage / workspace / project / aggregation / smart-context / retry-rules / network-proxy / terminal·quotaCallRefresh·rename 等 config**：写远程 dataDir、消费方也在远程（pi/插件），对齐。
- **config.setUiLocale**：写远程 ui-preferences.json——消费方是远程 pi 扩展（plan/scheduler/llm-shared 的输出语言），属对齐而非错位。
- **remote-config / quota-fetchers 执行**：均在远程 runtime（fetch、缓存、执行）；cookie 刷新除外（#6）。
- **纯客户端项**（不算差异）：字体导入、提示音、窗口管理、自动升级、诊断/日志清理调试、内嵌浏览器抽屉（用户侧 UI）、rl:* 连接管理、remote-access 面板（本机作为被连方）。

## 6. 附注

- runtime.restart / remote-access 已确认走远程（`connection-manager.ts:430,436` 传输层拦截 + supervisor 退出码 193 单次拉起），本表仅占位。
- 已知①（打开文件夹弹在客户端）与已知②（模型/设置数据源）按要求占位不展开；#7/#8/#9 与①同族但为独立入口/独立后果（远程 pi 读不到路径），单列。
- 客户端 main 在 remote 活跃期仍持有本地 runtime 进程（代理下游 auth 用本地 spawn token，`controller.ts` getSpawnAuth），本地资源读写通道（image-cache、export、cookie、白名单）全部锚在客户端磁盘——这是上表错位项的共同根因。
