# 远程连接下「打开文件夹」弹出客户端目录选择器 —— 只读侦查报告

分支 feat-remote-host-open-cwd（工作区 /Users/zhushanwen/Code/tai-ji-workspace/feat-remote-host-open-cwd），只读侦查，未改任何代码。

## 1. 完整调用链（每跳 文件:行）

### 1.1 UI 入口（landing 页 = composer 卡片 meta-row 上的目录 chip）

「打开文件夹」只有一个物理入口：landing 页 composer 卡片（variant=landing）顶部 meta-row 的目录 chip → DirSelectPopover 面板内的「打开文件夹」动作行。panel（会话内）态不挂该 slot（Composer.vue:94 注释「landing 态 slot（directory/branch/模式选择 chip），panel 态不传 slot 即空」），会话内 cwd 创建时锁定。

1. `packages/renderer/src/components/new-task/Landing.vue:331-337` — `chip-directory` 按钮（`<Folder>` 图标 + 目录名）作 PopoverTrigger；`:339-356` PopoverContent 内挂 `DirSelectPopover`，`:354` `@open-dir-dialog="onOpenDirDialog"`。
2. `packages/ui/src/features/new-task/DirSelectPopover.vue:296-303` — 「打开文件夹」动作行（`PopoverActionItem`，文案 `newTask.dirSelect.openFolder`，zh-CN = 打开文件夹），`@click="openFolder"`；`:153-155` `function openFolder(): void { emit('open-dir-dialog') }`（键盘 activate 路径 `:189` 同出口）。
3. `packages/renderer/src/components/new-task/Landing.vue:99-103` — `onOpenDirDialog()` → `flow.openDirDialog().catch(...)`（toast 显错）。

### 1.2 flow 编排（core，平台无关）

4. `packages/core/src/domain/new-task-search/flow.ts:788` — flow 导出 `openDirDialog: dirSelect.openDirDialog`。
5. `packages/core/src/domain/new-task-search/dir-select.ts:145-167` — `openDirDialog()`：`transition('dir-dialog')` 后调 `directoryPicker.pickDirectory({ defaultPath: currentCwd() ?? undefined })`（`:150-152`）；取消落回 dir-popover，选中 `pendingCwd.value = result.path`（`:154`）+ `workspaceState.record(result.path)`（`:159`，写最近工作区）。

### 1.3 DirectoryPickerPort 装配（renderer 壳）

6. `packages/renderer/src/composables/features/new-task/useNewTaskFlow.ts:203-205` — `directoryPicker: { pickDirectory: (p) => pickDirectory(p) }`（import 自 `@/lib/ipc`，`:49`）。
   （ui 包侧同款适配：`packages/ui/src/features/new-task/new-task-deps.ts:48-49` 经 NewTaskDeps inject 注入 `pickDirectory`。）

### 1.4 通道：renderer → Electron main IPC（不是 RPC）

7. `packages/renderer/src/lib/ipc.ts:87-92` — `pickDirectory(options)` → `api.pickDirectory(options)`（electronAPI preload 桥；web/mock 无 preload → 返回 canceled）。
8. `apps/electron/preload/preload.ts:398-399` — `pickDirectory: (options) => ipcRenderer.invoke(PICK_DIRECTORY, options)`；通道常量 `PICK_DIRECTORY = 'pick-directory'`（`packages/shared/src/ipc-channels.ts:194`）。

### 1.5 Electron main：native dialog 弹在客户端

9. `apps/electron/main/gateway/privileged-handlers.ts:80-107` — `ipcMain.handle(PICK_DIRECTORY, ...)`：
   - `:88` `BrowserWindow.getFocusedWindow()`（无聚焦窗口 → canceled）；
   - `:90-92` defaultPath 的 `existsSync` 检查（客户端 fs；不存在回退 `homedir()`——客户端 home）；
   - `:93-97` `dialog.showOpenDialog(focusedWin, { properties: ['openDirectory'], title: '选择项目目录', defaultPath })`。

**这就是根因所在**：`dialog.showOpenDialog` 由客户端 Electron main 进程调用，native 对话框只能浏览**客户端机器**的文件系统。Electron main 对「当前 WS 连的是本机 runtime 还是远程 runtime」零感知——该 handler 是纯本地特权能力，与连接模式完全解耦。

### 1.6 选出路径的后续用途：发到远程 runtime

10. `pendingCwd`（客户端路径）在首发提交时进 create 参数：`packages/core/src/domain/new-task-search/flow.ts:396` `cwd: pendingCwd.value`（CreateSessionFlowInput）。
11. `packages/core/src/domain/session/create-session-flow.ts:190-220` — step 4 `createSessionRecord` → `ctx.api.create(cwd, ...)`（`:207-216`）；step 5 `notifyCwdFallback`（`:227-232`）：`actualCwd !== reqCwd` 即回调壳层 toast（「目录不存在已回退主目录」）。
12. 壳装配：`packages/renderer/src/composables/features/new-task/useNewTaskFlow.ts:124-152`（`defaultCwd: workspaceStore.defaultCwd`、`onCwdFallback` toast）。
13. `packages/core/src/transport/api/domains/session.ts:82-97` — `create(cwd, ...)` 组 payload（`:89` `payload.cwd = cwd`）→ `:96` `command('session.create', payload)`。
14. `packages/core/src/transport/api/request.ts:58-69` — `command()` → `send({...})` → WS 帧（`packages/core/src/transport/ws-client.ts:318 / :584` `ws.send(JSON.stringify(msg))`）。

### 1.7 远程模式的 WS 拓扑（帧确实到达远程 runtime）

- remote 模式下 main 的 `RemoteLinkController` 持有 LocalProxyServer + 上游 WS：`apps/electron/main/remote-link/controller.ts:1-24`（头注释「renderer 永远连 ws://localhost:<proxyPort>」）。
- 快照注入：`controller.ts:218-235` `decorateSnapshot` 把 `getRuntimeTargetSnapshot`/`RUNTIME_PORT` 载荷装饰为 `{port: 代理端口, mode:'remote-proxy', hostInfo, linkStatus}`（`controller.ts:561` 广播同装饰）。
- renderer 连接目标：`packages/core/src/transport/use-connection.ts:296-313` `applyTargetSnapshot` → `:308` `connectWs(localRuntimeUrl(snapshot.port), ...)`——remote 模式下连的就是本地代理端口。
- 代理透传：`apps/electron/main/remote-link/proxy-server.ts:338-342` `forwardWhenUpstreamReady` → `:287-291` `sendUpstream`——**JSON 帧原样转发，不做协议理解**。`session.create` 因此整体到达远程 runtime。

### 1.8 远程 runtime 侧对客户端路径的处理

15. `packages/runtime/src/transport/session-message-handler.ts:526` 路由 → `:708-729` `handleSessionCreate` → `:711` `this.ctx.sessionService.create(msg.payload.cwd, ...)`。
16. `packages/runtime/src/services/session/session-lifecycle.ts:636-641` `create` → `:645-647` `createNew` → `resolveCreateCwd(cwd)`。
17. `session-lifecycle.ts:242-247` — `resolveCreateCwd`：**在远程主机上** `existsSync(requestedCwd)`：
    - 路径在远程不存在（Linux 远程 + macOS 风格客户端路径几乎必不命中）→ **静默回退远程 homedir**，前端经 step 5 比对 toast「目录不存在，已回退主目录」；
    - 路径在远程**碰巧同名存在**（客户端与远程同为 macOS 且同名用户/同名目录，或 `/tmp` 这类公共路径）→ **不回退，session 建在远程一个同名但完全无关的目录**——静默换目录，比 toast 更糟。

### 1.9 同族受影响面（同一 IPC 通道的其他消费者）

- `packages/renderer/src/composables/features/sidebar/useImportSession.ts:375-383` — 导入会话「选择其他目录」：`pickDirectory`（客户端目录）→ `rootDir` → `session.importCandidates` RPC（远程扫描该路径，必空/报错）。
- `CreateWorktreeModal.vue`（ui features/new-task）经 deps `pickDirectory` 选「独立目录」位置——同样弹客户端目录。
- 设置页两处 `chooseDirectory`（`packages/renderer/src/api/domains/settings.ts:133-135`，消费方 SettingsResourcePage.vue / ExtensionPage.vue）——本机配置语义，远程模式无碍（天然该选客户端路径）。

## 2. 根因结论

**单一根因**：「打开文件夹」的通道是 renderer → preload → Electron main IPC `pick-directory`（privileged-handlers.ts:93 `dialog.showOpenDialog`），native 目录选择器**构造上**只能列出**客户端进程所在机器**的文件系统。整条链（UI → core flow → IPC）**没有任何一处消费远程模式信号**：

- core `use-connection.ts` 只消费快照的 `seq/port/token`，`RuntimeTargetSnapshot.mode: 'remote-proxy'`（`packages/shared/src/protocol.ts:666`）与 `hostInfo` 装饰进来后**无人读取**（全仓 grep 无 renderer/core 消费点）；
- `packages/core/src/domain/new-task-search/*`、`Landing.vue`、`workspace.ts` store 全部 grep 无 remote 分支；
- remote-link store 有 `isConnected`（`packages/renderer/src/stores/remote-link.ts:43`），new-task 链零消费。

远程后果分两态：客户端路径在远程不存在 → runtime 静默回退远程 homedir + 前端 toast（用户看到「选了目录却建在家目录」）；同名碰巧存在 → session 静默建在远程无关目录。附带污染：`workspaceState.record(客户端路径)` 会把客户端路径写进**远程主机**的最近工作区 store（该 RPC 也走代理），反向地 popover 的最近列表/默认会话目录在 remote 模式下来自**远程 runtime**（`workspace.listRecent`/`workspace.defaultSessionDir`，stores/workspace.ts:14-16）——即列表是远程的、按钮却是客户端的，双重错位。

## 3. 远程侧可复用能力清单（均为 WS RPC，remote 模式下自动透传到远程 runtime）

| 能力 | 协议帧 | runtime 落点 | 语义 | 可复用度 |
|------|--------|-------------|------|---------|
| 按 cwd 递归搜索文件/目录 | `file.search.cwd { cwd }` | `file-message-handler.ts:65/:109` → `FileService.searchFilesInCwd`（`file-service.ts:315`，`~` 展开+resolve 归一、stat 准入、深度 8、DoS 5000 截断、ignore、并发 16） | 任意绝对 cwd，**无需 session**；返回扁平 `FileNode[]` + truncated | 高（唯一的「无 session 任意 cwd」fs 读 RPC），但它是**递归搜索**非逐级浏览，做目录浏览器语义错位、大目录开销大 |
| 文件树（两级） | `file.tree { sessionId }` | `file-message-handler.ts:52` → `FileService.listTree` | session-scoped（requireCwd），仅顶层+一级 | 低——选目录发生在 session 创建前，无 sessionId |
| 目录展开 | `file.tree.expand { sessionId, path }` | `:60` → `expandDir`，path resolve 后必须落在 session cwd 下（isUnderOrEqual 守门） | session-scoped + 越界守门 | 低（同上，且不能越出 session cwd） |
| 文件读 | `file.read { path, sessionId? }` | `:71` → `readFileFromWhitelist`（BC-3 白名单）/session 路径 | 白名单或 session 域 | 低 |
| git 仓库模式检测 | `workspace.detect { cwd }` | workspace service | 任意 cwd 存在性+git 模式三态 | 间接可复用（存在性探测，非列举） |
| git 分支列举 | `worktree.listBranches { cwd }` | worktree service | 任意 cwd 跑 git | 无关 |
| 最近工作区 CRUD | `workspace.listRecent/record/setPinned/defaultSessionDir` | workspace service | 记录存 runtime 侧（远程模式=远程记录） | 配套（远程模式的候选列表已天然远程化） |
| 目录列举**基础设施原语** | 无协议面 | `packages/runtime/src/infra/fs-executor.ts:35` `listDir(path, opts)`（readdir withFileTypes，symlink 不 follow，坏 entry 容错跳过） | runtime 内部已有单层列举实现，只差一个 WS RPC 暴露 | **缺口即此**：加一个 `file.listDir { path }`（或扩展 file.search.cwd 族）即可支撑远程目录浏览器 |
| 会话导入候选扫描 | `session.importCandidates` | `session-message-handler.ts:1765` | 专用途（扫 pi session 文件） | 无关 |

## 4. 修复方向候选

**前提事实**：远程主机跑的是 headless Node runtime（packages/runtime，无 Electron 无 GUI），macOS/Linux 远程主机可能根本没有桌面会话——「在远程弹 native dialog」不可行，业界与本项目架构下唯一正路是 **renderer 自绘目录浏览器 + 远程 fs RPC 供数**。

候选 A（推荐，补协议缺口）：新增 `file.listDir { path }`（或 `file.browse`）单层目录列举 RPC，runtime 侧直接复用 `fs-executor.listDir`（fs-executor.ts:35，symlink/坏 entry 语义已备）；renderer 侧 remote 态的「打开文件夹」改为自绘 Dialog 目录浏览器（逐级进入 + 快捷跳 home/默认会话目录/最近列表）。落地锚点：DirSelectPopover 的 `open-dir-dialog` 出口按模式分流；模式判据建议经 useConnection 暴露 `RuntimeTargetSnapshot.mode`（字段已在协议里，只缺读口），或消费 remote-link store `isConnected`。

候选 B（过渡，零协议改动）：remote 态复用 `file.search.cwd` 做目录候选搜索（输入框搜目录名 → 选中），不用逐级浏览。缺点：语义错位（递归文件搜索当浏览器）、大仓库 5000 截断、目录名重名消歧差。仅适合热修复档位。

候选 C（止血闸门）：remote 态禁用「打开文件夹」动作行（保留最近列表 + 默认会话目录两个远程来源入口），toast 引导。最小改动但功能缺失。

配套必改（无论 A/B/C）：
1. `workspaceState.record()` 与 CreateWorktreeModal 的 pickDirectory、useImportSession.chooseRootDir 同步按模式分流，否则客户端路径继续写进远程最近工作区 store；
2. `session.create` 的 INV-7 静默回退（session-lifecycle.ts:242）在跨机场景会把同名碰巧存在的目录静默当 cwd——远程模式的 create 前置校验（remote 侧 existsSync 后显式报错而非回退）值得在同一变更里裁决；
3. macOS/Linux 差异集中在：路径分隔与 home 推导（runtime 侧已有 expandHome/resolvePath 归一，file-service.ts:321-322 同款可直接复用于新 RPC）、Linux 远程无 GUI 的不可弹窗事实（候选 A 天然覆盖）、远程 macOS 与客户端同名路径的静默错目录风险（配套必改 2）。

## 5. 关键文件索引

- 入口 UI：packages/ui/src/features/new-task/DirSelectPopover.vue（:153-155 openFolder、:296-303 动作行）
- 壳接线：packages/renderer/src/components/new-task/Landing.vue（:99-103、:331-356）、composables/features/new-task/useNewTaskFlow.ts（:203-205、:124-152）、useNewTaskDeps.ts:48
- core 编排：packages/core/src/domain/new-task-search/dir-select.ts（:145-167）、flow.ts（:396、:788）、domain/session/create-session-flow.ts（:190-232）
- IPC 通道：renderer lib/ipc.ts:87 → preload/preload.ts:398 → shared ipc-channels.ts:194 → main gateway/privileged-handlers.ts:80-107（dialog.showOpenDialog :93）
- session.create：core transport/api/domains/session.ts:82-97 → request.ts:58 → ws-client.ts:318/584 → runtime transport/session-message-handler.ts:526/708 → services/session/session-lifecycle.ts:636/645/242
- 远程拓扑：main remote-link/controller.ts（:7、:218-235、:561）、proxy-server.ts（:287-291、:338-342）、core transport/use-connection.ts（:296-313）
- 协议：packages/shared/src/protocol.ts（:652-670 RuntimeTargetSnapshot.mode、:1584-1594 file.* 帧）
- 可复用 fs：runtime transport/file-message-handler.ts（:65/:109）、services/file-service.ts（:315 searchFilesInCwd）、infra/fs-executor.ts（:35 listDir）
