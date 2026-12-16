# taiji 移动端壳现状侦查（为「远程目录浏览器」移动端 demo 提供设计输入）

只读侦查 · 工作树：feat-remote-host-open-cwd（基线 = main，分支本身尚无相关提交）· 所有结论精确到 文件:行。路径前缀省略 `packages/`。

---

## 0. 一句话结论

移动端壳 = `packages/mobile-renderer`（Vue 3.5 + Tailwind v3 + `@taiji/ui` 共享原语 + vue-i18n，无 pinia、无 vue-router），由 **runtime 进程同源静态托管**（HTTP + WS 同端口），**WS 直连 runtime、无网关/中继**。目录选择现状 = `NewTaskSheet` 里的「项目 chip（只读派生 cwd）+ 自由文本 `Input`（手输绝对路径）」，**没有任何目录浏览能力**；runtime 协议也**没有目录列举 RPC**（`file.tree` 是 sessionId 绑定的 git 树，不是父目录导航）。移动端唯一浮层范式 = `@taiji/ui` 的 `Sheet`（底部抽屉，reka Dialog 族，单槽互斥），全屏页走四态路由状态机。demo 应当：**一个 `Sheet` 槽位**（或 `--m-sheet-max` 90% 近全屏 Sheet），复用 `Button`/`Input`/`SegmentedControl`/`Skeleton`/`EmptyState` 原语，行高 ≥ `--m-row-h` 64px、热区 ≥ `--m-tap` 44px，字号走 `--m-text-*`，颜色只用 `tokens.css` 既有变量。

---

## 1. 移动端壳在哪 / 技术栈 / 入口 / 路由 / 构建

### 1.1 位置与依赖

| 项 | 事实 | 出处 |
|---|---|---|
| 包 | `@taiji/mobile-renderer` 0.10.0，private | `mobile-renderer/package.json` |
| 运行时依赖 | `vue ^3.5`、`vue-i18n ^10`、`@taiji/ui`、`@taiji/core`、`@taiji/dom-core`、`@taiji/shared`、`@zhushanwen/extension-protocol`、`@lucide/vue`、`virtua` | 同上 |
| 构建依赖 | vite 8、`@vitejs/plugin-vue`、tailwindcss 3.4、vue-tsc、vitest 4（happy-dom） | 同上 devDependencies |
| **无 pinia**（M-18 清退，零 store） | `createApp(App).use(i18n).mount('#app')` | `mobile-renderer/src/bootstrap.ts:138`；`MIGRATION-RECONCILIATION.md` M-18 |
| **无 vue-router** | 四态路由状态机（模块级 ref + history.pushState/popstate） | `mobile-renderer/src/shell/route.ts:46-51`、`:135` |
| 源码规模 | src 约 25.9k 行（含测试）；`App.vue` 463 行、`app-runtime.ts` 837 行 | `wc -l` |
| 包拓扑定位 | 「移动壳（功能壳：连接装配 + 手机聊天 UI，经 runtime 同源静态托管服务）」；壳之间禁互相 import，共享只能经 core/ui 下沉 | `docs/architecture/renderer-package-topology.md:31-32`、`:5` |

### 1.2 入口与启动序列

- HTML 入口 `mobile-renderer/index.html`：`lang="zh-CN"`，CSP `default-src 'self'; script-src 'self'; worker-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' ws:`（`:14`）；viewport `width=device-width, initial-scale=1.0, viewport-fit=cover, interactive-widget=resizes-content`（`:22`）；挂载点 `<div id="app">`（`:25`）。
- `index.html:1-13` 头注释说明：**无 `local-file:`（无 Electron 自定义协议）**，connect-src 加裸 `ws:` 是为 iOS Safari 兜底；shiki 无 WASM（JS regex 引擎）。
- 样式入口 `src/main.ts:6-15`：import 顺序 = `styles/tokens.css`（Tailwind 三指令 + 颜色 token 镜像）→ `@taiji/ui/mobile-tokens.css`（`--m-*` 尺度层）→ `styles/shell.css`（浮层过渡，桌面 style.css 镜像）→ `styles/base.css`（焦点环 / 文档色链 / reduced-motion）。
- `bootstrap()` 序列（`src/bootstrap.ts:130-186`）：① `providePlatform(createMobilePlatformAdapter())` → ② **先挂载** `createApp(App).use(i18n).mount('#app')`（首屏任意时点 #app 非空） → ③ `createConnectionProfilePort` + `setupConnectionView` → ④ `setConnectionPorts`（visibility/env/profile/effects/t） → ⑤ `initConnection()` → `restoreSessions()` → ⑥ `setupRouteHistory()`。
- 全局错误留痕：`window` error / unhandledrejection 写 console.error（`main.ts:25-32`）；bootstrap 失败落裸 HTML 兜底页（`main.ts:37-41`、`:46-58`）。

### 1.3 路由形态（四态状态机 + history）

`src/shell/route.ts`：

- 四态：`'sessions' | 'settings' | 'chat' | 'connect'`（`:37`）；唯一目的域 = `sessions`（`:41`）。
- 转移表（`:57-64` + 头注释 `:17-30`）：任意→connect 合法；connect→sessions 合法；sessions→chat / sessions→settings 合法（`history.pushState({ shellRoute: to })`，`:83`）；**chat/settings → \* 一律表外 throw**（退出只能走 `history.back()` / popstate / 系统侧滑 / Android 返回键）。
- `navigateRoute` 唯一编程入口，表外转移 `throw new Error('[route] 表外转移被拒绝…')`（`:70-73`）。
- `goBackFromDetail()` = `history.back()`（`:94-97`）；popstate 按当前态配对消费（`:100-116`）。
- **无底部导航**（r2-s1 删除）；页面切换靠页头按钮与返回路径（`App.vue:5-6`）。
- **对 demo 的含义**：目录浏览器不应新开路由态（新增 ShellRoute 要改转移表 + 页面层级图），走 `sheet-manager` 单槽即可。

### 1.4 构建 / 预览方式

- `vite.config.ts`：`base: './'`（相对路径，便于 runtime 静态托管在任意路径下）；dev server `port: 1421, strictPort: true`（与桌面 1420 错开，`:17-22`）；`build.target 'esnext'`，`outDir dist`（`:23-26`）；`define.__APP_VERSION__` 从 `apps/electron/package.json` 读（`:11-15`）。
- `package.json` scripts：`dev: vite`、`build: vue-tsc --noEmit && vite build`、`typecheck`、`test: vitest run --pool=threads`。
- 产物去向：`apps/electron/package.json:26,32` `build:mobile` = `pnpm --filter @taiji/mobile-renderer run build`；`apps/electron/electron-builder.yml:134-141` 把 `packages/mobile-renderer/dist` 打包到 `<Resources>/mobile-dist`。
- 本地预览：`cd packages/mobile-renderer && pnpm dev`（纯前端，WS 会打到 vite 同源 1421 —— 无 runtime 则落 connect 态/token 输入视图）；真机联调走 `pnpm dev` 起桌面实例 → 设置 → 远程连接 → 手机访问 LAN 地址（或 Tailscale）。

---

## 2. 移动端怎么连 runtime（拓扑）

### 2.1 结论：WS 直连 runtime，同源 HTTP 托管，无网关/中继

```
手机浏览器 ──HTTP GET /──▶ runtime httpServer（静态托管 mobile-dist）
手机浏览器 ──WS ws(s)://<location.host>──▶ 同一个 httpServer 的 upgrade ▶ WebSocketServer
                                           └─ auth 握手：token ∈ {spawn token} ∪ {remote token}
```

| 环节 | 事实 | 出处 |
|---|---|---|
| WS URL 派生 | `wsUrlFromHost(host, protocol)` = `${http: ? 'ws' : 'wss'}://${host}`，页面同源 | `mobile-renderer/src/platform/connection-profile.ts:53-55`；bootstrap 注入 `location.host/protocol/search`（`bootstrap.ts:143-152`） |
| 凭据三分支（D4） | `?token=` query 优先 → storage（`taiji.remote-access.token`）→ 皆无则不带凭据发起，runtime fail-closed 拒绝 → token 输入视图 | `connection-profile.ts:16-17`、`:31-41`、`:104-125` |
| 验身成功落盘 + 抹地址栏 | `handleAuthSuccess`：query/manual 来源写 storage + `history.replaceState` 剥 query | `connection-profile.ts:127-136` |
| 平台端口 | `PlatformPort { kind:'mobile', storage: localStorage 桥接, webSocket: 原生 WebSocket 适配壳 }`；**ipc 不在 Port（mobile 无 electron 主进程）** | `mobile-renderer/src/platform/mobile-platform-adapter.ts:15-19`、`:108-113` |
| runtime 监听 | 同一个 `createServer` 承载 HTTP + `new WebSocketServer({ server: this.httpServer })`；默认 `127.0.0.1`，远程访问开态 `0.0.0.0` | `packages/runtime/src/transport/connection-manager.ts:98`、`:100`、`:321`、`:335`、`:351` |
| 静态托管 | `--mobile-dist` 在场即建 handler（与 `--remote-access` 开关解耦）；白名单 Content-Type html/js/css/ttf/woff/woff2；目录请求回退 index.html；防穿越；访问日志剥 query（防 token 落盘） | `packages/runtime/src/infra/mobile-static.ts:1-20`、`:41-49` |
| Electron spawn 参数 | `--mobile-dist=<Resources>/mobile-dist` 恒传；`--remote-access` 按开关传 | `apps/electron/main/supervisor/process-control.ts:275-294` |
| runtime argv 解析 | `--remote-access` 布尔 flag、`--mobile-dist=<path>` | `packages/runtime/src/utils/runtime-args.ts:52-88` |
| 鉴权 token 形态 | 64 位 hex 小写（`REMOTE_TOKEN_HEX64`），`remote-access.json` 每次握手热读，轮换免重启 | `packages/runtime/src/infra/remote-access.ts:113-123`、`:127-134` |
| 心跳保活 | server 侧协议层 ping，连续 2 次无 pong terminate（ADR-0190 白名单⑥） | `connection-manager.ts:6-38` 头注释 |
| 开关换绑 | `runtime.remoteAccess` 帧：关态先 close(1008) 非回环连接，再 close 监听 socket → 重 listen | `connection-manager.ts:22-30` |

### 2.2 与「桌面互连远程主机」是两条不同拓扑

本分支名 `feat-remote-host-open-cwd` 所属的上下文：`docs/remote-connect/design.md` 记录 **desktop-remote-connect M1**——**桌面端 Electron main 作 WS 客户端**连另一台 Mac 的 runtime（RuntimeLink 双 target、main 统一网关、renderer 只连本机代理 `ws://localhost:<代理端口>`，`design.md:1-14`、目标 1 `:23`）。**移动壳不在这条链上**：手机是直连 server 端 runtime 的 WS 客户端，没有 main 代理层。两者共享的是 server 端（同一 `connection-manager`）与 core 协议（`file.*`/`workspace.*` 等 RPC 全集透传）。

对目录浏览器的含义：**同一组新 RPC（如目录列举）在 server 端 runtime 实现一次，桌面远程模式经代理透传（`.tmp/remote-connect-routing-report.md:171`「WS 帧无白/黑名单，全部透传」）、移动端直连——两端消费同一协议**。

### 2.3 相关文档

- `docs/architecture/renderer-package-topology.md:31-32`（包定位）、`:138-144`（§4.3 挂载点：移动壳只注册 message-stream / slash / companion）、`:172-182`（§6 PlatformPort）、`:91-101`（§2.4 连接发现策略可插拔、profile 分支）。
- `docs/remote-connect/design.md`、`api.md`、`delivery.md`（桌面互连 M1）；`docs/remote-connect/m2-remote-server-settings.md`（M2 服务端设置面）。
- `.tmp/remote-connect-routing-report.md:131-134`（§2.4 本机文件系统直读清单）、`:222-236`（§5「远程连接下误用客户端本机资源」候选清单——第 4 条 `pick-directory`/`pick-file` 走客户端原生对话框，正是远程 cwd 需要自绘浏览器的根因）。
- `docs/DESIGN.md:465-494`（§4.9 移动尺度层登记）、`:845`（mobile-renderer plugin 子集说明，其中「底部 tab/抽屉式」描述已过时——底部导航已删除，以代码为准）。

---

## 3. 页面盘点（移动壳全部 4 屏 + 11 个 Sheet 槽）

### 3.1 四个路由屏

| 路由态 | 组件 | 职责 | 关键行 |
|---|---|---|---|
| `connect` | `screens/ConnectScreen.vue` | 三态：connecting 骨架 + 连接中 / token 输入（`shell/TokenInputView.vue`）/ failed 指引 | `ConnectScreen.vue:3-12`；挂载 `App.vue:320` |
| `sessions` | `screens/SessionsScreen.vue` | 页头（设置入口 `icon-36`、分组切换、新建 `icon-44`、搜索框）+ 分组列表（virtua 虚拟滚）+ 首拉骨架 + 空态；**长按 480ms / 位移 >8px 取消** → `sessionActions` Sheet | `SessionsScreen.vue:121-122`、`:143`、`:273-309`；挂载 `App.vue:322-328` |
| `settings` | `screens/SettingsScreen.vue` | 外观（主题 dark/light SegmentedControl、字号三档）+ 连接信息（host / lan·tailscale / 已连接时长）+ 能力边界说明 + 关于（版本） | `SettingsScreen.vue` 模板整体；`app-runtime.ts:609-613` MobilePrefs、`:665-668` applyMobilePrefs |
| `chat` | `screens/ChatScreen.vue` | 页头（返回 `size-11` / 标题+状态行 / 更多 `size-11` → `runSettings`）+ RunBand + `MobileMessageStream`（density=mobile）+ 输入区（QueueStrip / 待回答条 / 待授权条 / 出错条 / Composer） | `ChatScreen.vue:217-261`；挂载 `App.vue:337-348`；无激活会话空态 `App.vue:352-362` |

### 3.2 新建会话（landing/composer 对应物）

- **没有独立 landing 页**。新建 = `openSheet('newTask')`（`App.vue:327` SessionsScreen 上抛；`App.vue:360` 聊天空态入口），Sheet 关闭后 `navigateRoute('chat')`（`App.vue:236-240` `onTaskCreated`）。
- `features/NewTaskSheet.vue`（227 行）结构：**项目 chip 横滑行**（`:153-176`，每 chip 是 `Button` `min-h-[var(--m-tap)]`，显示项目名 / 「N 个会话」/ 派生 cwd 等宽截断 220px）→ 「手动输入路径」逃生口（`:179-181`）→ **cwd 字段**（chip 选中 = 只读 `<p class="… font-mono …" data-testid="new-task-cwd-derived">` `:193-197`；手输 = `<Input v-model="cwd">` `:186-191`）→ 首条消息 `Textarea`（`:202-207`）→ 错误行 → footer「取消 / 创建」（`:213-226`）。
- chip 数据：`features/project-chips.ts:17-27` `ProjectChip { projectId, name, lastActiveAt, cwd?, sessionCount }`；cwd = 该项目最近会话的 `SessionSummary.cwd`（`:31-33`），**无会话项目 cwd 缺 → 手输兜底**（`NewTaskSheet.vue:54` `manualMode`）。
- 校验：`cwd.trim()===''` 即报 `mobile.newTask.required`（`NewTaskSheet.vue:110-113`）；提交走 `createMobileTask({ cwd, firstMessage, clientUuid, projectId })`（`:115-121`）。
- i18n：`locales/zh-CN.ts:104-111`（`cwdLabel: '项目路径'`、`cwdPlaceholder: '输入项目绝对路径'`、`switchToManual: '手动输入路径'`）。
- **ChatScreen 内没有 cwd chip**（模型 chip 已移 Composer meta 行，`ChatScreen.vue:243-244` 注释）。

### 3.3 目录选择现状判定

**没有目录浏览器、没有 DirSelectPopover 对应物、没有目录列举 RPC。**

| 对比项 | 桌面 | 移动 |
|---|---|---|
| 选目录 UI | `@taiji/ui` `features/new-task/DirSelectPopover.vue`（320px popover：搜索 + 已固定/最近工作区 + 默认会话 + 「打开文件夹」→ OS 原生对话框）；编排 `core/src/domain/new-task-search/dir-select.ts` | `NewTaskSheet` 项目 chip + 自由文本 Input |
| 「打开文件夹」 | `directoryPicker.pickDirectory` → Electron `dialog.showOpenDialog`（客户端本机磁盘） | **无**（无 ipc，`mobile-platform-adapter.ts:15-19`） |
| 最近工作区 | `workspace.listRecent` / `workspace.record` / `workspace.setPinned` RPC（`shared/src/protocol.ts:357`、`:1606-1610`） | **未消费**（移动壳只调 `project.load`，`NewTaskSheet.vue:21`） |
| 文件系统 RPC | `file.read {path, sessionId?}`、`file.tree {sessionId}`、`file.tree.expand {sessionId, path}`、`file.search.cwd {cwd}`（递归、深度 8、上限 5000）（`protocol.ts:1584-1592`） | 同协议可用，但**没有「列某目录下的子目录」RPC**——`file.tree` 绑定 session 的 git 树，`file.search.cwd` 是递归文件搜索 |

→ demo 的数据面需要**新增一个 runtime RPC**（如 `fs.listDirs { path }` → 子目录清单 + 可读性 + 是否存在），这是本分支要补的协议面；UI 面在移动端只能挂在 `NewTaskSheet` 的 cwd 字段旁（新增一个「浏览」入口 → 开目录浏览器 Sheet，选中后回填 `cwd`）。

---

## 4. 样式体系与组件库

### 4.1 Token 来源（三层叠加）

| 层 | 文件 | 内容 | 同步纪律 |
|---|---|---|---|
| 颜色/圆角/阴影/动效（桌面同源） | `mobile-renderer/src/styles/tokens.css` `:root`（`:22-212`）+ `[data-theme="light"]`（`:215-281`） | `--bg-stage/--bg/--surface/--surface-2/--bg-elevated/--bg-input/--bg-card`、`--neutral-fg/fg-2/mid/dim/faint/ico`、`--border/--border-strong/--hairline`、`--accent`（#7fb89c）/`--link-c`/`--code-c`、`--success/--warn/--danger/--info/--reasoning` 及 `-soft`、`--radius-xs 4/sm 6/8/lg 12`、`--space-1..16`、`--shadow-1/2/3`、`--scrim`、`--z-*`、`--ease/--duration-*`、shadcn 别名 `--primary/--secondary/--destructive/--popover/--input/--ring/--focus-ring`、`--safe-area-top/right/bottom/left`（`:206-209`） | **桌面 `packages/renderer/src/style.css` 的手工镜像副本**（`:17-22`），改动须同步两处；真值源 = `docs/DESIGN.md §4` |
| 移动尺度层 | `packages/ui/src/styles/mobile-tokens.css`（经 `@taiji/ui/mobile-tokens.css` 子路径出口，`ui/package.json` exports） | `--m-font-scale`（`data-font-size` small 0.94 / medium 1 / large 1.08）、六档字号 `--m-text-display 22 / title 17 / body 16 / callout 15 / sub 13 / cap 12`、行高 `--m-leading-tight 1.32 / body 1.62 / ui 1.4`、`--m-gutter 16`、**`--m-tap 44`**、**`--m-row-h 64`**、`--m-nav-h 56`、`--m-radius-sheet 16`、`--m-sheet-max 90%`、`--m-scrim`、`--z-sheet 1000`、`--m-scroll-expand 220`、`--m-motion-enter 220 / exit 160 / sheet 300ms`、`--m-ease-enter / exit` | 登记于 `docs/DESIGN.md:465-494`；**只新增尺度不新增颜色** |
| 旧字号别名桥 | `tokens.css:118-124` | `--text-xs/sm/base/md` → `--m-text-*`（ui 共享 chat 组件仍消费桌面词表） | 禁新增旧名消费 |

- Tailwind：`mobile-renderer/tailwind.config.ts` 用 `presets: [sharedPreset]`（`@taiji/shared/tailwind-preset`，与桌面 renderer 单一 SSOT），`darkMode: 'class'`，`content` 含 `../ui/src/**`；包级只补 `neutral.fg-3` 别名与三组 keyframes。
- `styles/base.css`：`:focus-visible` 2px accent 环；`html, body, #app { color: var(--neutral-fg) }`（防 ui ghost 图标落 UA 黑）；`::placeholder` mid 色；`:where(button) { color: var(--neutral-ico) }`；`prefers-reduced-motion` 全局压到 0.01ms。
- `styles/shell.css`：reka dialog 居中过渡（桌面 style.css 镜像，**缺它 Dialog 会钉在视口中心向右下延展**）。

### 4.2 主题机制

- 偏好：`MobilePrefs { theme: 'dark' | 'light'; fontSize: 'small' | 'medium' | 'large' }`，默认 `{ dark, medium }`（`app-runtime.ts:609-613`）；持久化 localStorage 单键 `taiji.mobile.prefs`（`:616`）；读写经 `PlatformPort.storage`（`:630-663`）。
- 应用：`document.documentElement.dataset.theme / dataset.fontSize`（`:665-668`）→ `[data-theme="light"]` 块 + `:root[data-font-size]` 三档选择器即时生效。
- 设置页入口：`SettingsScreen.vue` 两枚 `SegmentedControl`（`:131-147`）。
- **无 system/auto 跟随**（只 dark/light 二选一）。

### 4.3 组件库：直接用 `@taiji/ui`，无移动自有原语层

移动壳非测试代码从 `@taiji/ui` 实际 import 的符号（grep 统计）：`Button`×19、`Sheet`×10、`Input`×6、`Textarea`×3、`SegmentedControl`×2、`Skeleton`、`EmptyState`、`ComposerInput`、`ChatViewDepsKey`、`Turn`/`SystemNotice`/`BashOutputBlock`/`TruncatedHistoryBar`/`DiffView`、`renderMarkdownSegments`、`useCopy`、locale `zhCN/enUS`。

**未使用**（在 ui 存在但移动壳零消费）：`Select`/`SelectTrigger`（32px 桌面规格）、`Popover`/`PopoverContent`（min-w 240，`--z-dialog` 层）、`Dialog`/`ConfirmDialog`（居中 modal）、`Tooltip`、`HoverCard`、`Checkbox`、`Label`、`StatusDot`、`StatusPill`、`InlineNotice`。

### 4.4 可直接复用的原语清单（含移动适配状态）

| 原语 | 文件 | 移动适配 | 备注 |
|---|---|---|---|
| `Sheet` | `ui/src/primitives/sheet/Sheet.vue` | ✅ 专属移动形态 | props `open/title/description?/hideTitle?/class?`；emits `update:open`/`closeAutoFocus`；slots default + `footer`；拖拽关闭阈值 96px / 0.6px·ms（24px 门槛）（`:63-65`）；顶圆角 16、`max-h 90%`、`min-h 148px`（`:102`）；grip 26px（`:111`）；footer 内 `[&_button]:flex-1`；无 footer 时滚动体自带 `env(safe-area-inset-bottom)` |
| `Button` | `ui/src/primitives/button/` | ✅ 变体 `quiet`/`destructive`、尺寸 `icon-44`/`icon-36` 为移动新增 | variants `default/secondary/ghost/quiet/danger/danger-solid/destructive`；sizes `default h-9 / dense h-8 / sm h-9 / icon 40 / icon-44 / icon-36` |
| `Input` | `ui/src/primitives/input/Input.vue` | ⚠ **32px 高，低于 44px 热区** | 移动壳现用于 NewTaskSheet cwd / 搜索 / 重命名；demo 若用作路径输入，需 `class="h-[var(--m-tap)]"` 抬高 |
| `Textarea` | `ui/src/primitives/textarea/` | — | NewTaskSheet 首条消息 |
| `SegmentedControl` | `ui/src/primitives/segmented-control/SegmentedControl.vue` | ✅ 每段 `min-h-[var(--m-tap)]`（`:50`） | `role=tablist`；适合「快捷跳转 / 最近」分段切换 |
| `Skeleton` | `ui/src/primitives/skeleton/` | 尺寸归消费方 | ConnectScreen 骨架行 `min-h-[var(--m-row-h)]` |
| `EmptyState` | `ui/src/primitives/empty-state/` | ✅ | SessionsScreen 空态 |
| `Select` | `ui/src/primitives/select/` | ⚠ 32px、桌面规格、移动零消费 | 不建议 demo 用 |
| `Popover` 族 | `ui/src/primitives/popover/` | ⚠ 桌面 hover/锚点范式、移动零消费 | **不建议**（移动端浮层统一 Sheet） |
| `Dialog`/`ConfirmDialog` | `ui/src/primitives/dialog/` | ⚠ 居中 modal、移动零消费（shell.css 仍保留其过渡） | 需二次确认时移动壳既有做法 = Sheet 内切换视图态（`SessionActionsSheet` 的 deleteConfirm 态） |
| `Tooltip`/`HoverCard` | — | ❌ 触屏不可见 | M-9「hover 族 no-op」 |

### 4.5 既有交互范式

| 范式 | 实例 | 细节 |
|---|---|---|
| **底部 Sheet 单槽互斥** | `shell/sheet-manager.ts` | 11 槽名：`newTask / sessionActions / form / permission / model / inputOverlay / queue / subagentList / runSettings / toolDetail / diffReview`（`:88-100`）；`openSheet` 打开新的即替换旧的（单槽覆盖，`:151-166`）；带载荷槽判别联合 `SheetPayloadMap`（`:73-78`）；焦点起点记忆 + `handleSheetCloseAutoFocus` 三分支守卫（`:187-201`）；**路由离开 chat 关全部 Sheet**（`App.vue:228-230`）；切会话关会话上下文槽（`App.vue:250-257`） |
| 近全屏 Sheet（列表态→详情态同槽推进） | `SubagentSheet`（列表/详情）、`ToolDetailSheet`、`DiffReviewSheet`、`QueueSheet` | 槽位只占一个名，内部视图态推进（`sheet-manager.ts:29-31`）——**目录浏览器「列表 → 子目录」同槽推进是既有范式** |
| **长按上下文菜单** | `SessionsScreen.vue:118-160` | 480ms 触发 / 位移 >8px 取消 / 伴生 click 抑制；`contextmenu`/Shift+F10 同入口 |
| 半屏输入浮层 | `features/InputOverlay.vue:291-296` | `fixed inset-0 z-40`，下 45dvh 面板 + 上 55dvh `pointer-events-none`（对话流保持可滚），点流收起 |
| 页头按钮 + 系统返回 | `ChatScreen.vue:222-230`、`SettingsScreen.vue` | 返回 = `goBackFromDetail()` → `history.back()`；热区 `size-11`（44px）或 `icon-44`；低频入口 `icon-36` |
| 行内条（待回答 / 待授权 / 出错） | `ChatScreen.vue:296-345` | `min-h-11`、点击开 Sheet、`role=button tabindex=0` |
| 动作列表 Sheet | `SessionActionsSheet.vue` | `Button variant="ghost" class="justify-start"` 竖排 + 图标 `size-4`；破坏动作用 `destructive`；二次确认同 Sheet 内切视图 |
| Toast | `views/ShellToast.vue` + `shell/toast.ts` | 低风险成功反馈 |
| 骨架首拉 | `SessionsScreen.vue`、`ConnectScreen.vue` | `Skeleton` 胶囊行 `min-h-[var(--m-row-h)]`，不显假数据 |

---

## 5. Dialog / Picker / Popover 与触摸适配

### 5.1 触摸适配约定

| 项 | 约定 | 出处 |
|---|---|---|
| viewport meta | `viewport-fit=cover` + `interactive-widget=resizes-content` | `index.html:22` |
| 安全区 | 壳根统一吃四向 `--safe-area-*`（`pt-[var(--safe-area-top)] …`），各屏内容区**不再扣顶部** | `App.vue:294`；`SettingsScreen.vue:5-6`（P3-6 双扣修复） |
| 安全区变量 | `env(safe-area-inset-*, 0px)`，组件经 `pt-[var(--safe-area-top)]` 消费，不直写 env() | `tokens.css:206-209` |
| 可视区高度 | `useVisualViewport()` 把 `visualViewport.height` 写入 `--shell-viewport-h`，壳根 `height: var(--shell-viewport-h, 100dvh)`（键盘弹起贴底） | `App.vue:295`、`shell/use-visual-viewport.ts:30-44` |
| 触控热区 | `--m-tap` 44px：`Button size="icon-44"`、`SegmentedControl` 段、chip `min-h-[var(--m-tap)]`；页头图标钮 `size-11` | `mobile-tokens.css:36`；`button-variants.ts:50-54` |
| 列表行高 | `--m-row-h` 64px 最小 | `mobile-tokens.css:37` |
| 页边距 | `--m-gutter` 16px | `mobile-tokens.css:35` |
| 滚动 | Sheet 滚动体 `overscroll-contain`；列表 virtua 虚拟滚 | `Sheet.vue:135` |
| 拖拽 | Sheet grip `touch-none` + pointer capture；下拉 >96px 或速度 >0.6 关闭 | `Sheet.vue:66-98`、`:111-120` |
| 焦点 | 键盘 Tab 可见环；触控不触发 `:focus-visible`；Sheet 关闭后焦点归起点（`preventScroll`） | `base.css:5-8`；`sheet-manager.ts:187-201` |
| 遮罩 | 壳级覆盖 `--m-scrim: rgba(0,0,0,0.66)`（原语 color-mix 在旧 WebView 不支持时兜底） | `App.vue:459-462` |
| reduced-motion | 全局 0.01ms + Sheet 自带 `@media` | `base.css:47-58`；`Sheet.vue:175-185` |

### 5.2 Picker 类结论

移动壳**没有** Picker 组件；`Sheet` 即 picker 容器（`ModelSheet`/`RunSettingsSheet`/`QueueSheet` 都是 Sheet 内列表选择）。日期/文件等系统 picker 无对应物。

---

## 6. html 预览 / markdown 渲染现状

### 6.1 markdown 管线：**共享**（构造性同源）

- `@taiji/ui` `features/chat/markdown.ts` 内含分通道净化（`markdown-sanitize.ts`，DOMPurify 两级白名单 + 可信段 nonce 哨兵），`renderMarkdownSegments` 经 `markdown-incremental.ts:43` 导出；移动壳 `MobileMessageStream.vue:24` 直接 import，并在 `ChatViewDeps.renderMarkdown / renderMarkdownIncremental` 注入（`:133-138`）。
- 相对资源：移动壳提供 `sessionCwdOf`（`:111`）+ 变更集 env（`changeset-markdown-env.ts`）；`resourceBaseDir` 走 MarkdownEnv 同通道。
- 差异：`renderMermaid` = 占位文案（`mermaid-placeholder.ts`，`:139-142`），不渲染 mermaid；CSP 无 WASM（shiki 用 JS regex 引擎，`index.html:9-10`）；worker 同源加载（`worker-src 'self'`）。
- katex 样式：`markdown.ts:45` `import 'katex/dist/katex.min.css'`，字体同源文件（`mobile-static.ts:41-49` 白名单含 ttf/woff/woff2）。

### 6.2 html-preview 内联容器：组件共享，**移动端实际不可用**

- 组件 `ui/src/features/chat/HtmlPreviewInline.vue`（由 `MarkdownRenderer.vue:47-61` 对 `seg.type === 'html-preview'` 挂载），两壳同一组件。
- 预检/读源经 `ChatViewDeps.probeArtifact / readArtifact`（`chat-view-deps.ts:82-97`，桌面注入 = 主进程 `localFile:servable` / `localFile:read`）。**移动壳 deps 未 provide 这两项**（`MobileMessageStream.vue:77-140` 无此键）→ 容器走 `skipped`（`HtmlPreviewInline.vue:338`、`:343`、`:357`），不显示大小、「源码」按钮隐藏。
- iframe src = `buildLocalFileUrl` → `local-file:///<编码路径>?r=n`（`html-preview-path.ts:69-71`）。移动端是浏览器：**没有 `local-file:` 协议 handler**（`index.html:4`「无 local-file:（无 Electron 自定义协议）」），且 CSP `default-src 'self'` 不放行 → **iframe 加载失败，呈现白底空框**（`class="bg-white"`）。无降级提示（skipped 态不产生 degrade 文案）。
- 结论：html-preview 在移动端是「组件在、通道断」状态；与目录浏览器无直接关系，但说明**任何依赖 Electron 自定义协议/IPC 的桌面能力在移动端都需要 WS 通道等价物**——目录浏览同理。

---

## 7. 对 demo 设计的既有约束汇总（「应该长什么样、用什么范式」）

1. **容器**：`Sheet`（底部抽屉）。目录列表可撑到 `--m-sheet-max` 90%；面包屑 + 路径输入放 Sheet 正文顶部（`hideTitle` 可省可见标题但读屏仍播）；底部固定「取消 / 选择此目录」走 `#footer` 槽（自带安全区）。不用 Popover/Dialog/Select（移动零消费、桌面规格）。
2. **接入点**：`NewTaskSheet` cwd 字段旁加「浏览」入口 → `openSheet('dirBrowser', payload?)`。新增槽名须扩 `SheetName`（`sheet-manager.ts:88-100`）与（若带载荷）`SheetPayloadMap`（`:73-78`），再在 `App.vue` Sheet 族挂载段挂组件；单槽互斥意味着打开浏览器会替换 `newTask`——**回填路径需经模块级 ref 或把浏览器做成 NewTaskSheet 内嵌视图态**（`SessionActionsSheet`/`SubagentSheet` 的同槽视图态推进先例，`sheet-manager.ts:29-31`）。
3. **路由不动**：不新增 `ShellRoute`（转移表 + 页面层级图 + popstate 配对都要改，`route.ts:17-30`）。
4. **数据面**：新增 runtime RPC（目录列举：子目录名 + 是否可进入 + 隐藏文件过滤），server 端一次实现两端共享（§2.2）；`workspace.listRecent` 可作「快捷跳转」数据源（协议已在，移动端尚未消费，`protocol.ts:357`）；`workspace.defaultSessionDir` 可作固定入口（`:1609`）。
5. **尺寸/字号/颜色**：行 `min-h-[var(--m-row-h)]`（64）或至少 `--m-tap`（44）；字号 `--m-text-body`（列表主行）/ `--m-text-sub`（路径、次要）/ `--m-text-title`（Sheet 标题）；等宽路径用 `font-mono` + `break-all`/`truncate`；颜色只用 `tokens.css` 变量（`--surface-2` 分组头、`--accent-soft`+`--accent` 选中态、`--neutral-mid/dim` 次要文字、`--bg-input` 输入底）；不新增色值（DESIGN §4.9）。
6. **输入**：`Input` 默认 32px，路径输入框需 `class="h-[var(--m-tap)]"`；壳已有 visualViewport 接管，键盘弹起 Sheet 滚动体自然让位（`App.vue:295`）。
7. **手势**：返回上一级 = 页头/grip 下 ChevronLeft（`ChatScreen` 页头先例 `size-11`）；长按（480ms/8px）可复用为目录行「设为默认 / 固定」上下文入口；Sheet 下拉关闭已内建。
8. **状态呈现**：加载用 `Skeleton`（行高 64）；空目录 / 无权限 / 不存在 用 `EmptyState` 或 Sheet 内 `role="alert"` 错误行（`SessionActionsSheet` 先例）；失败显因可重试，禁静默。
9. **i18n**：`locales/zh-CN.ts` + `en-US.ts` 双侧 key 集合必须相等（`__tests__/mobile-package-and-delivery.test.ts:119`「mobile 壳自有 locale 双侧结构一致」机器检查）；新键放 `mobile.dirBrowser.*` 命名空间。
10. **主题**：组件只用 token 变量即自动跟随 `data-theme`；无需额外暗色分支。`--m-scrim` 遮罩已壳级覆盖。

---

## 附：关键文件索引

| 文件 | 行 |
|---|---|
| `packages/mobile-renderer/index.html` | :1-26（CSP :14 / viewport :22） |
| `packages/mobile-renderer/src/main.ts` | :6-15 样式入口；:25-41 错误留痕 |
| `packages/mobile-renderer/src/bootstrap.ts` | :130-186 启动序列 |
| `packages/mobile-renderer/src/App.vue` | :228-257 Sheet 关闭挂点；:274-275 viewport；:294-296 壳根；:320-362 四屏；:365-455 Sheet 族；:459-462 遮罩 |
| `packages/mobile-renderer/src/shell/route.ts` | :37-41 四态；:57-64 转移表；:70-73 fail-fast；:94-97 返回 |
| `packages/mobile-renderer/src/shell/sheet-manager.ts` | :73-78 载荷表；:88-100 槽名；:151-166 openSheet；:187-201 焦点守卫 |
| `packages/mobile-renderer/src/shell/app-runtime.ts` | :609-668 偏好；:668-683 网络形态判定 |
| `packages/mobile-renderer/src/platform/connection-profile.ts` | :16-17 三分支；:53-55 wsUrl；:104-125 resolve |
| `packages/mobile-renderer/src/platform/mobile-platform-adapter.ts` | :15-19 无 ipc；:108-113 Port 实装 |
| `packages/mobile-renderer/src/features/NewTaskSheet.vue` | :54 manualMode；:63-72 选 chip / 切手输；:153-197 chip 行 + cwd 字段 |
| `packages/mobile-renderer/src/features/project-chips.ts` | :17-27 ProjectChip；:31-33 cwd 派生 |
| `packages/mobile-renderer/src/screens/SessionsScreen.vue` | :121-122 长按常量；:143 开 sessionActions |
| `packages/mobile-renderer/src/screens/ChatScreen.vue` | :217-261 页头 |
| `packages/mobile-renderer/src/screens/SettingsScreen.vue` | 模板（SegmentedControl 主题/字号） |
| `packages/mobile-renderer/src/features/InputOverlay.vue` | :291-296 半屏浮层 |
| `packages/mobile-renderer/src/views/MobileMessageStream.vue` | :77-140 ChatViewDeps（无 probeArtifact/readArtifact） |
| `packages/mobile-renderer/src/styles/tokens.css` | :17-22 镜像纪律；:22-212 :root；:118-124 字号别名；:206-209 安全区；:215-281 light |
| `packages/mobile-renderer/src/styles/base.css` | :5-8 焦点环；:14-21 文档色链；:47-58 reduced-motion |
| `packages/ui/src/styles/mobile-tokens.css` | :19-51 全部 --m-* |
| `packages/ui/src/primitives/sheet/Sheet.vue` | :63-65 拖拽阈值；:102-135 模板 |
| `packages/ui/src/primitives/button/button-variants.ts` | :24-54 变体与尺寸 |
| `packages/ui/src/primitives/input/Input.vue` | :37（h-32px） |
| `packages/ui/src/features/new-task/DirSelectPopover.vue` | :1-30 头注释（桌面选目录形态） |
| `packages/ui/src/features/chat/HtmlPreviewInline.vue` | :1-31 头注释；:338/:343/:357 probe skipped；`html-preview-path.ts:69-71` local-file URL |
| `packages/core/src/domain/new-task-search/dir-select.ts` | :99-125 openDirDialog（OS 对话框） |
| `packages/shared/src/protocol.ts` | :353-357 file.*/workspace.* 命令；:1584-1592 参数 |
| `packages/runtime/src/transport/connection-manager.ts` | :98/:100 监听地址；:321 httpServer；:335 WSS；:351 start |
| `packages/runtime/src/infra/mobile-static.ts` | :1-20 职责；:41-49 Content-Type |
| `packages/runtime/src/infra/remote-access.ts` | :113-123 token 契约 |
| `apps/electron/main/supervisor/process-control.ts` | :275-294 spawn 参数 |
| `apps/electron/electron-builder.yml` | :134-141 mobile-dist 打包 |
| `docs/DESIGN.md` | :465-494 §4.9 |
| `docs/architecture/renderer-package-topology.md` | :5 / :31-32 / :91-101 / :138-144 / :172-182 |
| `docs/remote-connect/design.md` | :1-14 / :23 目标 1 |
| `.tmp/remote-connect-routing-report.md` | :131-134 / :171 / :222-236 |
