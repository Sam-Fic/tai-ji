# 02 · 面板与侧栏测试手册（文件树 / DrawerPanel / 搜索浮层 / GUI 组件 / Subagent 面板 / 后台命令）

> 合并自 04-file-tree.md + 05-side-drawer.md + 06-search-modal.md + 07-gui-components.md + 09-subagent-workflow-panel.md + 14-background-task-sidebar.md（2026-09 手册并册，原文 git 历史可查）。
>
> 公共前置（双轨制 / Playwright harness / activateSession / E2E 常见坑）见 [00-overview.md](./00-overview.md)。

---


> 覆盖：全项目文件树懒加载、过滤、git 角标、ignored 全量显示（跟踪态双色，2026-10-15）、展开态恢复
>
> 这是**测试覆盖最完整**的功能：11 个 E2E 用例已落地（`e2e/file-tree.spec.ts`）。
>
> 先读 [00-overview.md](./00-overview.md) 理解双轨制和公共前置。

## 1. 功能概述

侧栏「文件」tab 展示当前 session cwd 的完整项目文件树：

```
切到「文件」tab → 加载顶层 + 一级子目录（D-009 懒加载）
点目录展开 → 加载该目录单层（expand，缓存复用）
输入关键词 → 实时过滤节点
ignored 节点（node_modules 等）恒显（2026-10-15 全量显示裁决）：未跟踪文件名基线灰、跟踪文件名顶格白，ignored 目录维持灰斜体
点文件 → 打开 DrawerPanel detail 预览（见 02-panels-sidebar.md）
切 session 再切回 → 展开态恢复（expandedPaths 持久）
```

## 2. 组件结构概述

`Sidebar.vue` 的 SegmentedTab「文件」页签渲染 `FileView.vue`（`data-testid="file-view-root"`）。头部行（session 标签 + 分支 + `file-show-ignored-toggle` 开关）与 `file-filter-input` 过滤框固定在滚动区外；滚动区内是加载/错误/空态（`file-loading` / `file-error`+`file-retry` / `file-empty`），树体由 virtua Virtualizer 挂载扁平可见行（`projectVisibleRows` 派生视图），每行是纯行组件 `FileTreeRow.vue`（`file-tree-dir-{path}` / `file-tree-file-{path}`，文件行含 A/M/D/U git 角标）。无活跃 session 时显示 `file-view-no-session` 空态。

[W28/D-7.2] 结构要点：头部与过滤框移出滚动区是 virtua Virtualizer 的硬约束（parentElement 必须是滚动容器且前方无内容）；树形递归渲染改为「扁平可见行派生视图 + 虚拟滚动」，万级目录展开只挂载视口 ± 缓冲的行（DOM 行数 < 200）；depth/expanded/childCount/gitStatus/lineStats 全部由派生视图预计算，交互经 emit 归位 FileView 层。目录徽标（`file-tree-dir-badge-{path}`）按 demo 权威是目录即恒渲染，内容 = 可见直接子项数（childCount）。

## 3. data-testid 清单

testid 以组件 template 内 data-testid 属性为准（下表均已核实有效）。

| testid | 所在组件 | 触发/可见条件 |
|--------|---------|--------------|
| `file-view-root` | FileView.vue | 文件 tab 激活 + 有 session 时恒显 |
| `file-filter-input` | FileView.vue | 恒显（过滤输入框，滚动区外固定） |
| `file-loading` | FileView.vue | 加载中 |
| `file-error` | FileView.vue | 加载失败 |
| `file-retry` | FileView.vue | 加载失败时的「重试」按钮 |
| `file-empty` | FileView.vue | 过滤无匹配 / 树空 |
| `file-tree-dir-{path}` | FileTreeRow.vue | 目录节点（path 如 `src`、`src/utils`） |
| `file-tree-loading-{path}` | FileTreeRow.vue | 该目录展开加载中（子节点异步加载态） |
| `file-tree-error-{path}` | FileTreeRow.vue | 该目录展开加载失败（点击 = 折叠父目录，旧递归语义） |
| `file-tree-empty-{path}` | FileTreeRow.vue | 该目录已加载空（2026-10-15 起 ignored 不过滤，仅真空目录） |
| `file-tree-file-{path}` | FileTreeRow.vue | 文件节点（path 如 `README.md`、`src/index.ts`） |
| `chevron-slot` | FileTreeRow.vue | 展开/折叠箭头（每个节点都有，无 path 后缀，E2E 查询时需限定父节点） |
| `file-view-no-session` | Sidebar.vue | 无活跃 session 时 |

**testid 命名规则**：
- 节点：`file-tree-{dir|file}-{相对路径}`，路径用 `/` 分隔（如 `src/index.ts`）
- 节点态：`file-tree-{loading|error|empty}-{path}`（展开该目录时的异步态/空态）
- `chevron-slot` 是公共箭头标识，无 path 后缀，E2E 查询时用 `page.getByTestId('file-tree-dir-src').locator('.chevron-slot')` 限定到具体节点

**E2E 查询示例**（限定 chevron 到具体节点）：
```typescript
// 展开特定目录（点击其 chevron 而非整行，避免误触子节点）
await page.getByTestId('file-tree-dir-src').click()  // 整行可点
// 或精确点 chevron
await page.getByTestId('file-tree-dir-src').getByTestId('chevron-slot').click()
```

## 4. 数据流（useFileTree + fileTreeStore）

### 4.1 加载链路

```
FileView.onMounted → useFileTree.setupInvalidation(sessionId)
  ├─ watch [sessionIdRef, chatStore.messages]（deep）→ 遍历 messages 提取 fileChanges
  │    → 命中变更路径 → store.invalidate（仅标记 loaded→invalidated，下次 expand 重发，不清空 tree）
  └─ store.load(sessionId)  ← 首次加载
       └─ fileApi.tree(sessionId) → mock file.tree（返回 MOCK_TREE）
            → store.setTree(sessionId, nodes)
            → store.setGitStatus(sessionId, ...)（mock git.status 并行）
```

> 注：chatStore 无顶层 `fileChanges` 属性，fileChanges 是 per-message 字段（`message.fileChanges`）。setupInvalidation 通过 deep watch 整个 `messages` Map 后过滤出 fileChanges 路径来触发失效。

### 4.2 展开链路（D-009 懒加载）

```
点目录行 file-tree-dir-{path}
  └─ useFileTree.expandNode(path)
       ├─ 检查 store.getTree 节点是否已有子目录 → 已加载则复用缓存（防空 expand 覆盖）
       └─ 否则 fileApi.expand(sessionId, path) → mock 返回单层
            → store.setNodeState（合并子目录）
```

### 4.3 过滤链路

```
file-filter-input input → store.setFilter(query)（useFileTree 200ms 防抖提交）
  └─ [W28/D-7.2] FileView 派生视图 computed（projectVisibleRows）：顶层节点 nodeMatchesFilter
       命中判定（仅祖先链保留）+ 展开目录 DFS 展开 → 命中节点显示，不命中隐藏
       → 全无匹配 → 派生视图空 → file-empty 显示
```

### 4.4 实时刷新链路（realtime-file-refresh，`file:changed` 帧 → 展开中目录重拉）

```
外部进程写 session cwd（编辑器 / git / 构建脚本；来源不限 AI 工具）
  └─ runtime infra CwdWatcher：递归 fs.watch(cwd) → 启动期合成根事件丢弃 → 排除首段
       （node_modules / dist / build / coverage / .next / .cache / .turbo；.git 内只滤 *.lock）
       → 路径去重 + >1000 折叠 all:true → setImmediate 轮次合帧（零 timer）
       → 组合根：gitStateService.invalidateByCwd + 对 observe 了该 cwd 的每个 session publish
         `file:changed { sessionId, changes:[{type,path}], all?, reason? }`（只带 type / path）
  └─ renderer FileView（useFileTree.setupLiveInvalidation，useSessionEvents per-sid 订阅）
       → applyInvalidation：按父目录链 fileTreeStore.invalidate（文件 → 父目录；目录 → 父目录；
         顶层 → '' 根；预载一级目录无记录也登记）→ 展开中目录 + 顶层根立即重拉
       → 重拉经模块级尾随队列 createInflightDedup({ trailing: true })：1 跑 + 1 排、零 timer
         （在途期间新失效合并为一次补拉）；不翻 loading（children 原位替换，展开态 / 滚动 /
         选中不跳变）；失败落 error 态（既有 file-tree-error-<path> 占位行）
       → 顶层根重拉走 store.mergeRootTree（保已展开目录的懒加载 children，已删路径 graceful 移除）
  └─ useGitStatus：同一帧 → git.status 重拉（外部 git add 只写 .git/index 也能反映到变更集）
  └─ AI turn 边界的 message.file_changes ready 帧 → 同一入口 applyInvalidation（两路信号一处合并）
  └─ E17 补偿边沿统一入口 refreshVisibleFaces(sid)（refresh-visible-faces.ts；窗口 focus /
       visibilitychange→visible、drawer 打开·切 tab、切换 session）：对已注册可见面（树 / 预览 /
       git 面板 + overlay）各重拉一次（各面内部复用尾随重拉队列，零 timer）；可见面仅在组件挂载
       （有可见消费者）时注册、卸载即注销——非可见 session 分区不订阅不刷新（F8），切回 / 挂载
       边沿补一次；单面失败不阻断其余面
```

设计 SSOT：ADR-0219（docs/adr/decisions.md）；帧契约：`packages/shared/src/file-changed.ts`；`type` 字段仅提示不作语义（darwin 文件内容修改也报 `rename`），消费方一律按 path 裁决。

## 5. mock 数据

[`transport/mock/file.ts`](../../packages/core/src/transport/mock/file.ts) + [`transport/mock/git.ts`](../../packages/core/src/transport/mock/git.ts)：

| 数据 | 内容 |
|------|------|
| `MOCK_TREE` | 顶层：src / README.md / package.json / untracked.log / node_modules(ignored) |
| MOCK_TREE src 子项 | index.ts / new-feature.ts / existing.ts / utils/ |
| `MOCK_IGNORED` | node_modules / dist / .env（始终返回并标 ignored=true，前端全量显示、未跟踪色区分） |
| `fixtureGitStatus` | src/new-feature.ts=added(A) / README.md=modified(M) / 其他 |
| `file.read` mock | 按扩展名返回内容（.ts 含 'export function'；含 `<script>` 路径用于 XSS 测试） |
| `git.getDiff` mock | 按路径返回 patch（含 'diff --git'；含 `<script>` 用于 XSS） |

**E2E session**：`e2eTestSession`（id=`e2e-files`，label=`E2E 文件树测试`，cwd=sample-project 真实路径，构建期 Vite define 注入）。

## 6. MOCK 模式测试

### 6.1 集成测试（vitest）

文件树相关单测在 [`__tests__/stores/`](../../packages/renderer/src/__tests__/stores/)（fileTreeStore 分区/过滤/展开）。运行：

```bash
cd packages/renderer && npx vitest run src/__tests__/stores/
```

### 6.2 MOCK dev 手工测试

```bash
pnpm --filter @taiji/electron run dev:mock
```

启动后切到「文件」tab，激活 e2e-files session，可手工测试过滤/展开/角标。

## 7. 非 MOCK 模式测试

```bash
pnpm dev
```

**手工冒烟清单**：

| 步骤 | 操作 | 期望 |
|------|------|------|
| 1 | 激活真实 session，切「文件」tab | 顶层文件树加载（真实 cwd） |
| 2 | 展开真实目录 | 子目录加载（runtime `file.tree` RPC） |
| 3 | 观察 git 角标 | 与 `git status` 真实对账（A/M/D/U） |
| 4 | 输入过滤 | 真实文件名匹配 |
| 5 | 点文件 | DrawerPanel 打开真实文件内容（runtime `file.read`） |

**关键验证点**（MOCK 测不出）：
- runtime `file.tree` / `file.expand` / `file.read` 真实 RPC（字段是否与 protocol 契约一致）
- 真实 git status 解析（pi 的 git 输出格式）
- 大型项目性能（懒加载是否真的只加载一级）
- 路径检查（BC-3 白名单：file.read 允许 3 全局目录 + session.cwd 子树）

### 7.1 实时刷新（file:changed）验收口径（realtime-file-refresh，e2e-map rule E2E-FILELIVE-01 的 authority）

真机 case 经 verify-taiji 驱动（仓内薄壳 `e2e/file-live/<slug>.mjs` → `.agents/skills/verify-taiji/scenarios/rt-<slug>.mjs`），每 case 自建临时 git 仓库作 session cwd（外部写文件 / git 操作只发生在该仓库），三通道互证：

| 通道 | 观测点 |
|------|--------|
| A（UI） | `file-tree-dir-{path}` / `file-tree-file-{path}` / `file-tree-error-{path}` 行的可见性；`file-tree-dir-{path}` 的 `aria-expanded`（刷新前后恒 `true`）；滚动容器 `scrollTop` 前后差 ≤ 2px；选中行 testid 不变；行 DOM 节点身份（刷新前给可见行打标记，刷新后标记仍在 = 无整树重渲染） |
| B（协议） | 第二条 WS 连接 `session.subscribe` 后收 `file:changed` 帧：必带 `sessionId`、只带 `type` / `path`（无 content / text）、不含根 basename 合成路径；CDP `Network.webSocketFrameSent` 计 renderer 发出的 `file.tree.expand` / `file.tree` 请求（只读） |
| C（磁盘） | 临时仓库 `ls` / `git status --porcelain` 与树行对照 |

| case | 判据 |
|------|------|
| T1 外部新建出现在已展开目录 | 新行出现；`src` / `src/lib` aria-expanded 不变；`src/lib` 自动重拉恰一次、`src` 零次 |
| T2 删除 / 重命名 | 旧路径行消失、新路径行出现；对应父目录各重拉一次 |
| T3 顶层新建 / 删除 | 首层列表出现 / 消失（事件父为空串 → `file.tree` 重拉根，展开目录 children 保留） |
| T4 刷新稳定 | 三层 aria-expanded 全保持、scrollTop 差 ≤ 2px、选中行不变、行节点身份不变；刷新前 / 中 / 后三帧截屏 |
| T5 排除目录 / .git 索引 | node_modules / dist 内写入零帧零重拉；外部 `git add` → 一帧（含 `.git/index`）、git 面暂存态翻转、树不重拉 `.git/` 路径 |
| T6 checkout 风暴 | 两分支各 200 文件来回切一次：两次 checkout 各自收敛（总帧数 ≤ 40 的软上界仅作防失控哨兵，不作时序精度断言——帧数取决于 runtime 事件循环在 checkout 窗口的忙闲）；单帧路径数 ≤ 1000 或带 `all:true`（硬断言）；重拉后树与磁盘一致 |
| T7 在途尾随重拉 | 首次重拉 reply 被扣留期间连续 3 次新建 → 放行后 `file.tree.expand` 请求 = 首次 + 1；终态 = 磁盘 |
| T8 目录删除 / 权限错误 | 展开中目录被 `rm -rf` → 父目录重拉后行消失；`chmod 000` → `file-tree-error-<B>` 持久占位，点击占位行折叠、再点目录行重发 expand；`chmod 755` 后折叠再展开进 loaded；同帧其他目录照常 |
| P1 preview 就地更新 | 外部追加一行 → `detail-content` 文本 = 磁盘新内容；scrollTop 差 ≤ 2px、viewMode 仍 preview、`detail-tab` data-path 不变 count=1；B 通道重读 `file.read` 带 `ifNoneMatch`、回执新 etag |
| P2 diff 就地更新 | 外部追加一行 → `detail-diff` patch 含新行、viewMode 仍 diff、tab 身份不变；B 通道重读 `git.diff` 恰一次（diff 无 etag） |
| P3 删除错误态 | 外部删除 → `detail-error` 出现、`detail-content` 消失（旧内容不保留）；重建后下一失效边沿恢复内容态 |
| P4 etag 未变短路 | 补偿边沿（window focus）→ 两 tab 各一次 `file.read` 带 `ifNoneMatch` = 上次 etag；回执 `notModified=true` + content 空串 + etag 等于请求值；文本 / scrollTop / tab 身份不变；touch 后边沿 → 被触 tab 全量重读（新 etag ≠ 旧），未触 tab 仍 notModified |
| P5 改名错误态 | 外部 mv → 旧路径 tab 重读后 `detail-error`；不自动新建 tab（count 恒 1、data-path 不变） |
| P6 doc / plan 面板正文 | 外部改写 SKILL.md / plan.md → `command-doc-content` / `plan-docs-content` 含新标记行；期间 `command-doc-loading` / `plan-docs-loading` 不出现（静默重读，N-23）；B 通道重读带 `ifNoneMatch`、回执 etag 变化 |
| P7 图片 ?v=etag 重载 | 外部覆盖写图片 → `detail-image` 内 img 的 src 查询串 `?v=<etag>` 变化并重新加载完成（naturalWidth > 0、无失败占位）、tab 身份不变；B 通道重读带 `ifNoneMatch`、回执 etag 变化 |
| G1 git 面板自动反映 | drawer 开 git tab（前态干净无行）→ 外部修改 + 新建 + 删除各一文件 → `git-file-scroll` 行 = `git status --porcelain` 逐条（路径 + 徽标 `M` / `?` / `D`，徽标口径 = runtime `xyToGitStatus` + GitPanel `statusBadge`），全程无手动刷新点击；B 通道 `file:changed` 帧形状合法 |
| G2 树行角标刷新 | 外部修改已跟踪文件 + 新建未跟踪文件（无 turn 边界）→ 修改行角标 `M` + `bg-warn-soft text-warn`、新文件行角标 `A` + `bg-success-soft text-success`（与 `porcelain` ` M` / `??` 经 `treeBadgeForXy` 同口径）；新行出现在顶层列表 |
| G3 stage 在途外部改动 | `page.routeWebSocket` 扣留 `git.stage` 回执（renderer pending）期间外部修改另一文件 → 在途期间零竞争 `git.status` 请求；放行后操作收尾重拉使变更集包含外部修改（与 porcelain 一致）、`git.status` 请求计数 1..2（收尾 1 + 尾随 ≤1）；`git diff --cached` 含被 stage 文件且不含外部改动文件 |
| G4 commit 在途外部改动 | 填 message 点提交、扣留 `git.commit` 回执期间外部新建文件 → 零竞争 `git.status` 请求；放行后变更集显示新文件为未跟踪（`?`）；`git show --name-only HEAD` 不含新文件、commit 主题 = 填写值；`git.status` 计数 1..2 |
| G5 cwd 变非仓库降级 | `.git` 目录改名（cwd 变非仓库）后外部改文件 + 新建 → `git-unavailable` 出现（runtime `gitUnavailableReason` 含 `not_a_repo`）；`file-view-root` / `drawer-panel` 仍在、树刷新出新行（树角标保持旧值并 warn） |
| B1 输出尾部随输出增长 | 经 composer 发起后台命令（for 1..30，0.5s 间隔打印 line-i）→ 打开 bashTask tab：命令运行期间（registry 仍 running / `bash-task-kill` 仍在）输出区至少两次出现新的 line-N（事件驱动，非退出后才有）；B 通道 `backgroundTask.outputWatch` 已发、`backgroundTask:outputChanged` 帧计数 > 0 |
| B2 退出后最终输出 | 同上命令退出（registry 终态 / `backgroundTask:updated` 到达）→ 输出区末尾 = `line-30`（exit 边沿至少重拉一次呈现最终输出；含退出前最后一次写入） |
| B3 观测订阅生命周期 | 打开运行中任务 bashTask tab → `outputChanged` 帧开始增长；关闭 drawer（`drawer-close`）→ 帧计数停止增长（输出文件继续增长也不再发帧）；重开再关两次后 runtime 日志 `outputWatch` 订阅计数归零（`subscribers=0`）；任务自然退出后 runtime 自动释放订阅（`reason=task-ended`） |
| B4 运行中计时事件边沿 | 运行中命令的 `bash-task-meta-duration` 文本在两次输出到达之间递增（打开 / 切任务 / 两帧边沿重算 `now`，无独立 timer）；期间无 drawer 交互（drawer 不动） |
| B5 无订阅零帧 | drawer 从未打开过运行中任务 → 该任务期间 `backgroundTask:outputChanged` 帧数 = 0（B 通道计数 + CDP 确认 renderer 未发 `backgroundTask.outputWatch`）；`backgroundTask:updated` 仍到达（既有行为不变） |
| B6 输出文件丢失 | 运行中任务的输出日志文件被外部删除 → 下一次 `outputChanged` / `updated` 重拉后输出区显示 lost 态提示（`bash-task-output-unavailable`，既有「输出不可用」文案），不显示旧内容（`bash-task-output` 消失） |
| C1 失焦补偿 | 窗口失焦（window blur 事件驱动）期间外部新建 / 改写文件 → 重新聚焦（window focus 事件）后树行新文件出现（展开态保持）、预览 `detail-content` 含新标记行、git 面板变更集 = `git status --porcelain`；B 通道聚焦后三面各重拉恰一次（`file.tree` 1 / `file.tree.expand(docs)` 1 / `file.read` 1 带 `ifNoneMatch` / `git.status` 1） |
| C2 切走零重拉 / 切回一次重拉 | 两个 session A / B（两个临时仓库）：切到 B 后在 A 仓库外部改文件（runtime 已广播 A 的 `file:changed`）→ A 分区零重拉 RPC（按 `payload.sessionId = A` 过滤 `file.tree` / `file.tree.expand` / `file.read` / `git.status` 均 0）；切回 A 后 `git.status` 1 / `file.tree` 1 / `file.tree.expand(docs)` 1 且树行与磁盘一致、`docs` 仍展开 |
| C3 drawer 关闭期间改动重开补偿 | 预览 tab 打开后关闭 drawer（`detail-pane` 卸载 → 期间该文件零 `file.read`）→ 外部改写该文件 → 重开 drawer（同 tab）：`detail-content` = 磁盘新内容、`detail-tab` data-path 不变 count=1；重开边沿恰一次 `file.read` 带 `ifNoneMatch`、回执全量新内容 + 新 etag（notModified 非真） |
| X1 静态无 timer 扫描 | `node e2e/file-live/x1-static-no-timer.mjs`：扫描范围 = 任务根 diff 改动产品源文件等效全集（模块族目录级：runtime infra/system、services/background-task、renderer file-tree feature；并上 diff 内改动的产品单文件：组合根 index.ts、file/git service 与 handler、transport server*、fs/git executor、extension-protocol output-tail、shared file-changed/protocol、core file/background-task 域与 mock、renderer 四面消费组件/useBackgroundTasks 等，测试与 e2e 资产不扫）`setInterval(` / `setTimeout(`；允许清单仅四行（git-head-watcher 500ms debounce、useFileTree 200ms 过滤防抖、runtime/src/index.ts remote-config 启动延迟单次拉取、core mock sleep 助手），其余命中列文件与行 exit 1；pass 输出 `no-timer-ok` |
| X2 帧形状进程内探针 | `node --import tsx e2e/file-live/x2-frame-shape.mjs`：临时目录驱动真实 CwdWatcher / OutputFileWatcher 收集帧样本——每帧含 `sessionId`、`file:changed` 无 content / text、`backgroundTask:outputChanged` 仅 `sessionId` + `taskId`；哨兵裸 `fs.watch(recursive)` 收到合成 `change:<根 basename>` 后让出一个 setImmediate 轮次断言 CwdWatcher 零帧，随后写真实文件恰一帧且不含根 basename；pass 输出 `frame-shape-ok` |

## 8. Playwright E2E 测试（已落地）

### 8.1 现有 spec

[`e2e/file-tree.spec.ts`](../../e2e/file-tree.spec.ts) — **11 个用例已落地且通过**。

### 8.2 公共前置：gotoFileTree helper

```typescript
// 激活 e2e-files session 并切到文件 tab（file-tree.spec.ts 内联定义）
async function gotoFileTree(page: import('@playwright/test').Page): Promise<void> {
  // 1. 切到 sessions tab（按钮 name 含计数如「会话 6」，正则前缀匹配）
  await page.getByRole('button', { name: /^会话/ }).click()
  // 2. 等 session list 渲染（mock session.list 40ms 延迟）
  await expect(page.getByText('E2E 文件树测试')).toBeVisible({ timeout: 10_000 })
  // 3. 点 e2e-files session 激活
  await page.getByText('E2E 文件树测试').click()
  // 4. 切到「文件」tab
  await page.getByRole('button', { name: /^文件/ }).click()
  // 5. 等 FileView 加载（mock file.tree 40ms + git.status 40ms）
  await expect(page.getByTestId('file-view-root')).toBeVisible({ timeout: 10_000 })
}
```

### 8.3 测试场景与用例对照

| 用例 ID | 场景 | testid 锚点 | 期望 |
|---------|------|------------|------|
| smoke | harness 冒烟 | `page.title` | 匹配 /taiji\|taiji/i |
| E2E-1 (T1.8) | 切文件 tab → 顶层节点 | `file-tree-dir-src` / `file-tree-file-README.md` / `file-tree-file-package.json` | 三个顶层节点 DOM 可见 |
| E2E-2 (UC-1+2) | 点目录展开 + 角标 | `file-tree-file-src/index.ts` / `file-tree-file-src/new-feature.ts` | 子节点可见；new-feature.ts 含 'A' 角标 |
| E2E-3a (T6.2) | 点文件 → drawer 内容 | `detail-pane` / `detail-content` | drawer 打开，内容含 'export function' |
| ~~E2E-3b (T6.10)~~ | [已退役 2026-09-15] 改动文件 → diff + XSS 安全——已从实际 spec 删除（diff 视图改结构化 hunk 渲染，raw diff 文本断言过期，git 可追溯；spec 头注 [R3] 标注）——本行非现行用例 | — | — |
| E2E-3c (T6.12) | drawer 已开点新文件 → 新增 tab；已开仅激活（W3） | `detail-tab` count / `detail-pane` count / `data-active` | 新文件 tab count+1；已开文件再点 tab count 不变、激活态切到该 tab；`detail-pane` count 恒 1 |
| E2E-4 (AC-3.5) | 切 session 再切回 → 展开态恢复 | `file-tree-file-src/index.ts` | 切回后子节点仍可见（expandedPaths 持久） |
| T4.1 | 过滤命中 | `file-tree-file-README.md` 可见 / `file-tree-file-package.json` count=0 | 输入 'readme' 后只 README 命中 |
| T4.2 | 无匹配 → 空态 | `file-empty` | 输入 'zzz_no_match_zzz' 显示空态 |
| T4.5 | 清空 → 恢复完整树 | `file-tree-file-package.json` | 清空过滤后恢复 |
| D-020 | 全量显示 + 跟踪态双色（2026-10-15 修订） | `file-tree-dir-node_modules` | ignored 目录恒显（灰斜体不变）；未跟踪文件名基线灰、跟踪文件名 fg |

### 8.4 完整 E2E 代码（对齐 e2e/file-tree.spec.ts 现行登记；E2E-3b 为退役场景参考——可作其他功能 E2E 的参考模板）

```typescript
import { test, expect } from './fixtures/launch-app'

async function gotoFileTree(page: import('@playwright/test').Page): Promise<void> {
  await page.getByRole('button', { name: /^会话/ }).click()
  await expect(page.getByText('E2E 文件树测试')).toBeVisible({ timeout: 10_000 })
  await page.getByText('E2E 文件树测试').click()
  await page.getByRole('button', { name: /^文件/ }).click()
  await expect(page.getByTestId('file-view-root')).toBeVisible({ timeout: 10_000 })
}

test.describe('文件树 E2E', () => {
  test('harness smoke：Electron app 加载首窗口', async ({ page }) => {
    await expect(page).toHaveTitle(/taiji|taiji/i)
  })

  test('E2E-1 (T1.8): 切「文件」tab → 顶层节点 DOM 可见', async ({ page }) => {
    await gotoFileTree(page)
    await expect(page.getByTestId('file-tree-dir-src')).toBeVisible()
    await expect(page.getByTestId('file-tree-file-README.md')).toBeVisible()
    await expect(page.getByTestId('file-tree-file-package.json')).toBeVisible()
  })

  test('E2E-2 (UC-1+2): 点目录展开 → 子节点 DOM 出现 + 角标渲染', async ({ page }) => {
    await gotoFileTree(page)
    await page.getByTestId('file-tree-dir-src').click()
    await expect(page.getByTestId('file-tree-file-src/index.ts')).toBeVisible()
    await expect(page.getByTestId('file-tree-file-src/new-feature.ts')).toBeVisible()
    const newFeatureRow = page.getByTestId('file-tree-file-src/new-feature.ts')
    await expect(newFeatureRow).toContainText('A')  // added 角标
  })

  test('E2E-3a (T6.2): 点文件 → DrawerPanel detail 打开 + 显示内容', async ({ page }) => {
    await gotoFileTree(page)
    await page.getByTestId('file-tree-dir-src').click()
    await page.getByTestId('file-tree-file-src/index.ts').click()
    await expect(page.getByTestId('detail-pane')).toBeVisible({ timeout: 5_000 })
    await expect(page.getByTestId('detail-content')).toBeVisible({ timeout: 5_000 })
    await expect(page.getByTestId('detail-content')).toContainText('export function')
  })

  // [R3 退役 2026-09-15] E2E-3b 已从实际 spec 删除（diff 视图改结构化 hunk 渲染，raw diff 文本断言过期，git 可追溯）。
  // 下例保留作「点改动文件 → diff + XSS 安全」场景写法参考，实际 spec 无此用例。
  test('E2E-3b (T6.1/T6.10): 改动文件 → diff 显示 + 禁 v-html（XSS 安全）', async ({ page }) => {
    await gotoFileTree(page)
    await page.getByTestId('file-tree-dir-src').click()
    await page.getByTestId('file-tree-file-src/new-feature.ts').click()
    await expect(page.getByTestId('detail-pane')).toBeVisible({ timeout: 5_000 })
    await expect(page.getByTestId('detail-content')).toContainText('diff --git')
    // XSS 安全：禁 v-html，<script> 不执行
    const scriptCount = await page.locator('detail-content script').count()
    expect(scriptCount).toBe(0)
  })

  test('T4.1: 输入关键词 → 节点过滤', async ({ page }) => {
    await gotoFileTree(page)
    await page.getByTestId('file-filter-input').fill('readme')
    await expect(page.getByTestId('file-tree-file-README.md')).toBeVisible()
    await expect(page.getByTestId('file-tree-file-package.json')).toHaveCount(0)
  })

  test('T4.2: 无匹配 → 空态', async ({ page }) => {
    await gotoFileTree(page)
    await page.getByTestId('file-filter-input').fill('zzz_no_match_zzz')
    await expect(page.getByTestId('file-empty')).toBeVisible()
  })

  test('D-020 修订（2026-10-15 全量显示）: ignored 节点恒显 + 未跟踪文件名非 fg（跟踪态双色）', async ({ page }) => {
    await gotoFileTree(page)
    // 全量显示：ignored 目录 node_modules 无需开关直接可见
    await expect(page.getByTestId('file-tree-dir-node_modules')).toBeVisible({ timeout: 5_000 })
    // 未跟踪文件 untracked.log → 文件名无 fg；跟踪态文件 README.md → 文件名 fg
    await expect(page.getByTestId('file-tree-file-untracked.log').locator('.fname')).not.toHaveClass(/text-neutral-fg/)
    await expect(page.getByTestId('file-tree-file-README.md').locator('.fname')).toHaveClass(/text-neutral-fg/)
  })

  // ... 完整 10 用例见 e2e/file-tree.spec.ts
})
```

### 8.5 每步期望输入输出（E2E-2 展开+角标）

| 步骤 | 输入 | 输出 |
|------|------|------|
| 1. gotoFileTree | （helper） | sessions tab → 点 e2e-files → files tab → file-view-root 可见 |
| 2. 点 src | `getByTestId('file-tree-dir-src').click()` | `useFileTree.expandNode('src')` |
| 3. 缓存检查 | （内部） | store.getTree src 节点已有子目录（首加载含一级子）→ 复用缓存，不发 expand |
| 4. 展开渲染 | （DOM） | `file-tree-file-src/index.ts` 等（派生视图产出可见行，virtua 挂载）→ 可见 |
| 5. 角标渲染 | （DOM） | `file-tree-file-src/new-feature.ts` 含 'A'（fixtureGitStatus added） |
| 6. 断言 | （验证） | 子节点 visible + 角标文本 contains 'A' |

## 9. 约束与盲区

| 约束 | 说明 |
|------|------|
| ✅ testid 完整 | FileView/FileTreeRow 有完整 testid，E2E 稳定 |
| ✅ 大数据量渲染 | [W28] FileView-virtua.test.ts 用真实 virtua 覆盖万级目录（10000 文件 → DOM 行数 < 200） |
| ⚠️ 真实大项目性能 | mock 树小（约 10 节点），真实项目可能数千节点。懒加载/滚动体验只能非 MOCK 测 |
| ❌ 真实 git status | mock fixtureGitStatus 是静态的，真实 git 输出格式（rename/copy 等）只能非 MOCK 测 |
| ❌ 路径检查 | BC-3 白名单（file.read 允许 3 全局目录 + cwd 子树）只能非 MOCK 测（mock 不校验） |

## 10. 相关文档

- 组件源码：[`components/sidebar/FileView.vue`](../../packages/renderer/src/components/sidebar/FileView.vue) / [`FileTreeRow.vue`](../../packages/renderer/src/components/sidebar/FileTreeRow.vue)
- composable：[`composables/features/file-tree/useFileTree.ts`](../../packages/renderer/src/composables/features/file-tree/useFileTree.ts)
- E2E spec：[`e2e/file-tree.spec.ts`](../../e2e/file-tree.spec.ts)（10 用例）
- ADR：[ADR-0025 文件视图完整项目树](../adr/decisions.md) / [ADR-0026 懒加载](../adr/decisions.md) / [ADR-0027 FileService 三层](../adr/decisions.md)
- DrawerPanel detail：[02-panels-sidebar.md](./02-panels-sidebar.md)（点文件 → drawer 预览）

---


> 覆盖：SideDrawer 抽屉（终态 8 tab：git/doc/detail/subagent/workflow/bashTask/plan/btw——display-containers §7.1：terminal 迁底抽屉、browser 走浮层，枚举以 DrawerPanel 实装为准）、文件预览（detail tab，diff/preview 切换）、git 面板
>
> 先读 [00-overview.md](./00-overview.md) 理解双轨制和公共前置。

## 1. 功能概述

DrawerPanel 是 workspace-body 级的右侧抽屉，终态 8 个 tab（本表为 GUI 族历史焦点视图，仅列 5 行——全量枚举见 §3 data-testid 清单「终态 8 员」行）：

| tab | 内容 | 数据来源 |
|-----|------|---------|
| `terminal` | **[已迁底抽屉 display-containers §7.3 W1]** 终端 widget 由底抽屉承载（顶栏终端按钮 / ⌃` 触达），右抽屉无 terminal tab | —— |
| `browser` | 浏览器内容已迁浮层（display-containers §7.4：点 localhost 链接 → openBrowser → 浮层 BrowserPane）——右抽屉无 browser tab | openBrowser(url, sessionId) URL 注入链 |
| `git` | 全量 git 状态 + 暂存/提交（GitPanel） | provide/inject GIT_STATUS_KEY |
| `doc` | 命令/skill 详细文档（CommandDocPanel） | commandStore + skills |
| `detail` | 文件预览（DetailPane，多文件 tab + diff/preview 切换，禁 v-html） | fileTreeStore.selectFile 注入 tab + useDetailPane 拉起加载 |

**detail tab** 是文件树点文件的落点（见 [02-panels-sidebar.md](./02-panels-sidebar.md) E2E-3）：点文件 → `fileTreeStore.selectFile` → DrawerPanel `open('detail')` → DetailPane 挂载 → useDetailPane 加载内容。

## 2. 组件结构概述

`PanelContainer.vue` 挂载抽屉容器（现为 `packages/ui/src/features/drawer/DrawerPanel.vue`，props: isOpen/activeTab/sessionId）。header 含 tab 栏（全枚举见首行覆盖节，含新增 btw；`drawer-tab-{key}` testid）、关闭按钮（`drawer-close`）；[display-containers §6.6③ W0] docked 死状态删除，钉住按钮（`drawer-pin`）已移除。content 按 activeTab 切换（terminal/browser 已迁出右抽屉）；git tab 挂 `GitPanel.vue`（git 全量状态）；doc tab 挂 `CommandDocPanel.vue`；detail tab 挂 `DetailPane.vue`（文件预览，容器 testid=`detail-pane`，[display-containers W3] 顶部实例层多文件 tab 条 `detail-tab-strip`/`detail-tab`（`data-path`/`data-active`）/`detail-tab-close`，含 diff/preview 切换 `detail-view-toggle`、加载/错误/空/二进制/截断态与 `detail-content` 内容区）；btw tab 挂 `BtwPanel.vue`（2026-09-22 btw-question 新增：面板根 `drawer-btw-tab`、线列表 `btw-thread-list`、新建 `btw-new-thread`、空态 `btw-empty`/`btw-empty-new`、错误 `btw-create-error`/`btw-load-error`+`btw-load-retry`、挂起点 `btw-thread-pending`、fork pill 随创建态）。

## 3. data-testid 清单

testid 以组件 template 内 data-testid 属性为准（下表均已核实有效）。

| testid | 所在组件 | 触发/可见条件 |
|--------|---------|--------------|
| `detail-pane` | DetailPane.vue | detail tab 激活时恒显 |
| `detail-view-toggle` | DetailPane.vue | **仅有 git 改动时**显示（diff/preview 切换） |
| `detail-loading` | DetailPane.vue | 加载中 |
| `detail-error` | DetailPane.vue | 加载失败 |
| `detail-empty` | DetailPane.vue | 空内容 |
| `detail-binary` | DetailPane.vue | 二进制文件 |
| `detail-content` | DetailPane.vue | 内容区（恒显，加载完成后） |
| `detail-truncated` | DetailPane.vue | 文件 >1MB 截断 |
| `command-doc-content` | CommandDocPanel.vue | skill 文档正文（MarkdownRenderer；realtime-file-refresh F16 随枝新增，P6 断言锚） |
| `drawer-tab-{key}` | DrawerPanel.vue | tab 栏按钮（终态 8 员：git/doc/detail/subagent/workflow/bashTask/plan/btw；terminal 迁底抽屉、browser 走浮层） |
| `drawer-panel` / `drawer-close` | DrawerPanel.vue | 抽屉容器 / 关闭（`drawer-pin` 已随 docked 死状态删除，display-containers §6.6③） |

> GitPanel testid：`git-inject-file`（行内注入钮）、`git-file-scroll`（变更集滚动容器，行 = `li > span(statusBadge) + span(path)`）、`git-unavailable`（git 不可用 / cwd 变非仓库的错误态区块，realtime-file-refresh G5 断言锚）；其余内容查询靠内部元素文本（四态 pill / 行徽标）。CommandDocPanel 正文 testid = `command-doc-content`（其余沿用既有四态锚点 `command-doc-loading` / `command-doc-load-failed`）。bashTask tab（后台命令详情）的完整 testid 清单见 [02-panels-sidebar.md](./02-panels-sidebar.md)。

## 4. detail tab 数据流（useDetailPane）

[`composables/features/file-tree/useDetailPane.ts`](../../packages/renderer/src/composables/features/file-tree/useDetailPane.ts)：

```
fileTreeStore.selectFile(sid, path)（点文件触发，同步注入 tab 实例）
  └─ fileTreeStore.detailTabs[sid]：{ tabs（开序）, activePath }
       └─ useDetailPane 拉起 idle 实例（watchEffect / ensureLoaded）→ startLoad
            ├─ store.getGitStatus(sid, path)?.status  ← 查 gitOverlay
            ├─ hasGitChange = !!gitStatus
            ├─ 默认 viewMode：forceDiff（变更集卡/消息链接）→ 'diff'；有改动 → 'diff'；无 → 'preview'
            ├─ if viewMode === 'diff':
            │    gitApi.getDiff(sid, path) → mock 返回 patch
            └─ else:
                 fileApi.read(path, sid) → mock 返回内容（cwd 守门，sessionId 路径）
            → updateDetailTab：tab.content = 结果；tab.status = 'content'
```

**多文件 tab（display-containers W3 §6.3）**：注入语义 = 未开新增并激活 / 已开仅激活（不重载）/ 不设上限；实例状态 per-tab 保持（内容/viewMode/滚动锚点 scrollTop——滚动即存、切 tab 恢复）；关闭激活 tab 激活右邻（无则左邻），全关显空态。展示态 per-session 分区（切回恢复文件详情，消除旧全局 selectedPath 串线与单实例清空）。

**viewMode 切换**（detail-view-toggle）：`detail-view-toggle` 仅在 `hasGitChange=true` 时渲染。点击切换 viewMode 并**重新拉数据**（diff→preview 调 `fileApi.read`，preview→diff 调 `gitApi.getDiff`，设 `status:'loading'`）。检查仅检查 `viewMode !== mode`，不额外校验「可读/可 diff」——无 git 改动的文件切 diff 会调 getDiff，若返回空则显空内容（不崩）。

**XSS 安全**（约束登记 C-state-13，见 [docs/constraints.json](../constraints.json)）：DetailPane **禁用 v-html**，内容用 `<pre>{{ state.content }}</pre>` 文本插值。mock file.read / git.getDiff 含 `<script>` 路径用于验证 XSS 防护。

## 5. mock 数据

| 数据 | 内容 |
|------|------|
| `file.read(path, sid)` mock | 按扩展名返回内容（.ts 含 'export function'；含 `<script>` 路径用于 XSS 测试） |
| `git.getDiff(sid, path)` mock | 按路径返回 patch（含 'diff --git'；含 `<script>` 用于 XSS；二进制返回空 patch） |

## 6. MOCK 模式测试

### 6.1 MOCK dev 手工测试

```bash
pnpm --filter @taiji/electron run dev:mock
```

| 步骤 | 操作 | 期望 |
|------|------|------|
| 1 | 激活 e2e-files session，切文件 tab | 文件树加载 |
| 2 | 点 src/index.ts（未改动） | drawer 打开 detail tab，显示 file.read 内容（含 'export function'） |
| 3 | 点 src/new-feature.ts（git added） | drawer 切到该文件，显示 git.getDiff patch（含 'diff --git'），detail-view-toggle 可见 |
| 4 | 点 detail-view-toggle | diff ↔ preview 切换 |
| 5 | 切到 git tab | GitPanel 显示（mock git 状态） |
| 6 | ~~切到 terminal tab~~ **[已退役 display-containers W1：terminal 迁底抽屉]** | 底抽屉 terminal 由顶栏终端按钮 / ⌃` 触达 |

### 6.2 集成测试

DetailPane / useDetailPane 的单测在 [`__tests__/`](../../packages/renderer/src/__tests__)（搜索 detail/useDetailPane）。

## 7. 非 MOCK 模式测试

```bash
pnpm dev
```

**手工冒烟清单**：

| 步骤 | 操作 | 期望 |
|------|------|------|
| 1 | 激活真实 session，点文件 | drawer 打开，runtime `file.read` 真实内容 |
| 2 | 点 git 改动文件 | runtime `git.getDiff` 真实 patch |
| 3 | 切 git tab | GitPanel 显示真实 `git status` + 暂存/提交 |
| 4 | 大文件（>1MB） | detail-truncated 显示 |
| 5 | 二进制文件（图片） | detail-binary 显示 |

**关键验证点**（MOCK 测不出）：
- runtime `file.read` / `git.getDiff` 真实 RPC（含 BC-3 路径检查：read 允许 3 全局目录 + cwd 子树）
- 真实 git diff 格式（binary/rename/copy）
- 大文件截断逻辑（>1MB）
- GitPanel 真实 git status + 暂存/提交流程

## 8. Playwright E2E 测试（detail tab 已落地）

### 8.1 现有覆盖

detail tab 的 E2E 已在 [`e2e/file-tree.spec.ts`](../../e2e/file-tree.spec.ts) 落地（E2E-3a/3c；E2E-3b 已退役，git 可追溯，见 §8.3）。复用 gotoFileTree helper。

### 8.2 测试场景

> 编号说明：E2E-SD-N 为本手册示意编号，非 `e2e/file-tree.spec.ts` 实际登记（实际登记见 spec 头注释）。对应关系：E2E-SD-1 ≈ 实际 E2E-3a；E2E-SD-3 ≈ 实际 E2E-3c；E2E-SD-2 对应已退役的 E2E-3b（见文件树章 §8.3 对照表）；E2E-SD-4 / E2E-SD-5（view-toggle 切换 / git tab 渲染）未落地为实际用例。

| 场景 | testid 锚点 | 期望 |
|------|------------|------|
| E2E-SD-1：点未改动文件 → 内容预览 | `detail-pane` / `detail-content` | 内容含 'export function' |
| E2E-SD-2：点改动文件 → diff + XSS 安全 | `detail-content` | 含 'diff --git'；`detail-content script` count=0 |
| E2E-SD-3：drawer 已开点新文件 → 切换 | `detail-pane` count | 切换前后 count 不变 |
| E2E-SD-4：detail-view-toggle 切换 | `detail-view-toggle` | 有 git 改动时可见，点击切换 diff/preview |
| E2E-SD-5：切其他 tab 再回 detail | tab 文本按钮 | detail 内容恢复 |

### 8.3 完整 E2E 示例代码（含 tab 切换）

> 注意：本块为示意范例代码——describe「DrawerPanel E2E」与 E2E-SD-N 编号均非实际登记（实际 spec 的 describe 为「文件树 E2E」，见 §8.2 编号说明）；tab 切换部分（git/doc/terminal）是**范例模板**，detail 部分已落地在 file-tree.spec.ts（E2E-3a/3c）。

```typescript
import { test, expect } from './fixtures/launch-app'

async function gotoFileTree(page: import('@playwright/test').Page): Promise<void> {
  await page.getByRole('button', { name: /^会话/ }).click()
  await expect(page.getByText('E2E 文件树测试')).toBeVisible({ timeout: 10_000 })
  await page.getByText('E2E 文件树测试').click()
  await page.getByRole('button', { name: /^文件/ }).click()
  await expect(page.getByTestId('file-view-root')).toBeVisible({ timeout: 10_000 })
}

test.describe('DrawerPanel E2E', () => {
  test('E2E-SD-1: 点未改动文件 → 内容预览', async ({ page }) => {
    await gotoFileTree(page)
    await page.getByTestId('file-tree-dir-src').click()
    await page.getByTestId('file-tree-file-src/index.ts').click()
    await expect(page.getByTestId('detail-pane')).toBeVisible({ timeout: 5_000 })
    await expect(page.getByTestId('detail-content')).toBeVisible({ timeout: 5_000 })
    await expect(page.getByTestId('detail-content')).toContainText('export function')
    // 未改动文件 → 无 detail-view-toggle
    await expect(page.getByTestId('detail-view-toggle')).toHaveCount(0)
  })

  test('E2E-SD-2: 点改动文件 → diff + XSS 安全', async ({ page }) => {
    await gotoFileTree(page)
    await page.getByTestId('file-tree-dir-src').click()
    await page.getByTestId('file-tree-file-src/new-feature.ts').click()
    await expect(page.getByTestId('detail-pane')).toBeVisible({ timeout: 5_000 })
    // 改动文件 → 默认 diff，有 detail-view-toggle
    await expect(page.getByTestId('detail-view-toggle')).toBeVisible()
    await expect(page.getByTestId('detail-content')).toContainText('diff --git')
    // XSS 安全：<script> 不执行（禁 v-html）
    const scriptCount = await page.locator('detail-content script').count()
    expect(scriptCount).toBe(0)
  })

  test('E2E-SD-3: drawer 已开点新文件 → 切换非新开', async ({ page }) => {
    await gotoFileTree(page)
    await page.getByTestId('file-tree-dir-src').click()
    await page.getByTestId('file-tree-file-src/index.ts').click()
    await expect(page.getByTestId('detail-pane')).toBeVisible({ timeout: 5_000 })
    const countBefore = await page.getByTestId('detail-pane').count()
    // 点第二个文件（切换）
    await page.getByTestId('file-tree-file-src/existing.ts').click()
    await expect(page.getByTestId('detail-pane')).toBeVisible({ timeout: 5_000 })
    const countAfter = await page.getByTestId('detail-pane').count()
    expect(countAfter).toBe(countBefore)  // 仍 1 个（切换非新开）
  })

  test('E2E-SD-4: detail-view-toggle 切换 diff/preview', async ({ page }) => {
    await gotoFileTree(page)
    await page.getByTestId('file-tree-dir-src').click()
    await page.getByTestId('file-tree-file-src/new-feature.ts').click()
    await expect(page.getByTestId('detail-pane')).toBeVisible({ timeout: 5_000 })
    // 默认 diff
    await expect(page.getByTestId('detail-content')).toContainText('diff --git')
    // 点 toggle 切到 preview
    await page.getByTestId('detail-view-toggle').click()
    await expect(page.getByTestId('detail-content')).toBeVisible({ timeout: 5_000 })
    // 切回 diff
    await page.getByTestId('detail-view-toggle').click()
    // toggleView 切换时先设 status='loading'（useDetailPane），detail-content（v-else
    // 非_loading）短暂从 DOM 消失显 detail-loading。需先等 toBeVisible 再断文本，避免 flaky。
    await expect(page.getByTestId('detail-content')).toBeVisible({ timeout: 5_000 })
    await expect(page.getByTestId('detail-content')).toContainText('diff --git')
  })

  test('E2E-SD-5: 切 git tab → GitPanel 渲染全量状态', async ({ page }) => {
    // 入口选择：DrawerPanel 的 git tab 按钮与 PanelHeader 的 git 按钮都含 "Git" 文本，
    // getByRole(button, name:/git/i) 会双匹配。改用 PanelHeader git 按钮（title 更具体
    // 「Git 状态 · 打开侧栏」），点击触发 openGit → openDrawer('git')
    // → drawer 切到 git tab → GitPanel 挂载。
    await gotoFileTree(page)
    await page.getByTestId('file-tree-dir-src').click()
    await page.getByTestId('file-tree-file-src/index.ts').click()
    await expect(page.getByTestId('detail-pane')).toBeVisible({ timeout: 5_000 })
    // 点 PanelHeader git 按钮（唯一匹配，title 含「Git 状态」）
    await page.getByTitle('Git 状态 · 打开侧栏').click()
    // GitPanel 渲染（数据来自 inject GIT_STATUS_KEY → useGitStatus →
    // gitApi.status → mock fixtureGitStatus）。内容区无 testid，用稳定文本断言：
    //   - 分支名 main（mock git branch:'main'）
    await expect(page.getByText('main').first()).toBeVisible({ timeout: 5_000 })
    //   - stats +42 −7（mock git stats:{add:42,del:7}）
    await expect(page.getByText('+42').first()).toBeVisible()
    await expect(page.getByText('−7').first()).toBeVisible()
    //   - 文件列表含 mock fixture 路径
    await expect(page.getByText('src/new-feature.ts').first()).toBeVisible()
  })
})
```

### 8.4 每步期望输入输出（E2E-SD-1 内容预览）

| 步骤 | 输入 | 输出 |
|------|------|------|
| 1. gotoFileTree | （helper） | 文件树可见 |
| 2. 展开 src | 点 `file-tree-dir-src` | 子节点可见 |
| 3. 点 index.ts | 点 `file-tree-file-src/index.ts` | `fileTreeStore.selectFile('src/index.ts')` → DrawerPanel `open('detail')` |
| 4. DetailPane 挂载 | （DOM） | `detail-pane` 可见 |
| 5. useDetailPane watch | （内部） | `openPreview('e2e-files', 'src/index.ts')` |
| 6. 查 gitStatus | （内部） | `store.getGitStatus` 无记录 → hasGitChange=false → viewMode='preview' |
| 7. file.read | （mock） | `fileApi.read('src/index.ts', 'e2e-files')` → 返回 .ts 内容（含 'export function'） |
| 8. 渲染 | （DOM） | `detail-content` 含 'export function'；无 `detail-view-toggle` |
| 9. 断言 | （验证） | detail-content 文本匹配 + view-toggle count=0 |

## 9. 覆盖缺口（漏测 backlog）

当前 E2E（E2E-3a/3c）覆盖 detail tab 主路径；git tab 渲染暂无 E2E 覆盖（示意编号 E2E-SD-1~5 与实际登记的对应见 §8.2 编号说明）。以下场景待补：

| 缺口 | 场景 | 测试方式 | 优先级 |
|------|------|---------|--------|
| ~~钉住（dock）~~ | [已退役] docked 死状态已随 ADR-0111 删除、drawer-pin testid 已移除（见 §2 组件结构与本文 :331/:348 登记）——本行非待补项，不可立项 | — | — |
| ~~terminal tab widget~~ | [已退役] 双重失效：右抽屉 terminal tab 已迁底抽屉（display-containers §7.6）+ widget 消费端已于 2026-09-16 迁托盘（见同文件 gui 渲染管线文档「渲染路径概述」路径 A 退役注记）——本行非待补项 | — | — |
| ~~browser tab widget~~ | [已退役] 同上：右抽屉 browser tab 已删除（能力在浮层壳），widget 消费端已迁托盘——本行非待补项 | — | — |
| doc tab | slash 命令 chip 点击 → doc tab 展示 CommandDocPanel | E2E（需补 CommandDocPanel testid） | 中 |
| git tab 暂存/提交交互 | stage/unstage/commit 操作（只读渲染亦无 E2E 覆盖——示意编号 E2E-SD-5 场景未落地实际用例） | E2E（需补操作按钮 testid） | 中 |
| 大文件截断 | file.read >1MB → detail-truncated 显示 | 非 MOCK（mock file.read 恒小文本） | 低 |
| 二进制文件 | 图片等 → detail-binary 显示 | 非 MOCK（mock 不返回二进制标记） | 低 |
| diff/preview 切换 | 点 detail-view-toggle 在 diff/preview 间切换（每次切换重新拉数据；示意编号 E2E-SD-4 场景未落地实际用例，E2E 无现行覆盖） | E2E（需补） | 中 |

> ⚠️ **viewMode 不持久（已知限制，非 backlog）**：`useDetailPane.state` 是组件级 `ref`，`DetailPane` 在抽屉容器内是条件挂载——切走（切到 git/doc tab）即 unmount，state 销毁；切回重新 `useDetailPane()` → `initialState()` → viewMode 复位为 `'preview'`。**无 store/localStorage 持久化**。如需「切走再切回记忆 viewMode」是功能增强需求，需改造成 store 或 module 级缓存，当前不作为测试 backlog（测了也是验证缺陷）。

## 10. 约束与盲区

| 约束 | 说明 |
|------|------|
| ⚠️ GitPanel/CommandDocPanel testid 覆盖薄 | GitPanel 仅有 `git-inject-file`；CommandDocPanel 无 testid。git/doc tab 内容查询靠内部元素文本（脆弱） |
| ✅ DetailPane testid 完整 | detail tab 有完整 testid（detail-pane/content/loading/error/empty/binary/truncated/toggle），E2E 稳定 |
| ✅ DrawerPanel testid 已落地 | tab 栏 `drawer-tab-{key}` + 容器/关闭均有 testid（钉住已随 docked 删除，`drawer-pin` 已移除） |
| ❌ mock 不模拟大文件/二进制 | detail-truncated（>1MB）/ detail-binary 只能非 MOCK 测（mock file.read 恒小文本） |
| ❌ 真实 git diff 格式 | mock getDiff 返回固定 patch，真实 git（binary/rename）只能非 MOCK 测 |
| ❌ widget 订阅 | terminal/browser tab 走 extension.onWidget，mock 推送有限，真实 widget 内容只能非 MOCK 测 |

## 11. 相关文档

- 组件源码：抽屉容器 [`features/drawer/DrawerPanel.vue`](../../packages/ui/src/features/drawer/DrawerPanel.vue)（原 SideDrawer，已迁 ui 包）/ [`DetailPane.vue`](../../packages/renderer/src/components/panel/DetailPane.vue)
- composable：[`composables/features/file-tree/useDetailPane.ts`](../../packages/renderer/src/composables/features/file-tree/useDetailPane.ts) / [`composables/features/drawer/useSideDrawer.ts`](../../packages/renderer/src/composables/features/drawer/useSideDrawer.ts)
- E2E（detail tab）：[`e2e/file-tree.spec.ts`](../../e2e/file-tree.spec.ts) E2E-3a/3c（E2E-3b 已退役）
- 文件树入口：[02-panels-sidebar.md](./02-panels-sidebar.md)（点文件 → drawer detail）
- XSS 安全约束：C-state-13（[docs/constraints.json](../constraints.json)）

---


> 覆盖：⌘K 全局搜索浮层（SearchModal）—— 唤起 / 空查询 recents / 四类分组查询 / 键盘导航 / Tab 切类 / 选中跳转 / loading·error 态 / WS 超时容错
>
> 先读 [00-overview.md](./00-overview.md) 理解双轨制和公共前置。
>
> **迁移说明（2026-09-11）**：本功能实现已迁至 `packages/core/src/domain/new-task-search/`，浮层组件为 `packages/ui/src/overlays/SearchModal.vue`。renderer 侧同名 composable（`useSearch` / `useSearchJump` / `useRecents` / `useCommandRegistry`）是迁移后的历史死代码，已于 2026-09-11 随 renderer 过度设计清理删除。本文档中的实现路径与测试路径均按迁移后的 core/ui 位置书写；行为场景（唤起 / 空查询 recents / 四类分组 / 键盘导航 / Tab 切类 / 选中跳转 / loading·error / WS 超时）与设计约束不变。

## 1. 功能概述

SearchModal 是 ⌘K 唤起的跨项目全局搜索浮层，四类分组（命令/文件/符号/会话）：

```
⌘K 唤起 → 空查询显 recents（localStorage）+ 建议命令
输入查询（debounce 120ms）→ useSearch 编排 4 源（命令内存/file WS/session WS/recents）
  → matchFilter 子串过滤 → 四类分组渲染（符号占位 D-001）
↑↓ 键盘导航 / Tab 切类（P2）/ Enter 选中 → useSearchJump 跳转（命令执行/文件预览/会话切换）
跳转成功关浮层 + 写 recents；失败 toast + 浮层保持打开（AC-6.7）
Esc / 再按⌘K / 点遮罩关闭
```

**架构分层**（D-026：编排归 composable，非 domain；2026-09-11 起实现在 core `new-task-search` 域）：
- `packages/core/src/domain/new-task-search/match-engine.ts`（纯函数：matchFilter 过滤 + segments 高亮）
- `packages/core/src/domain/new-task-search/search.ts`（`useSearch`：编排 4 源 + loadSeq 检查 + WS 超时 race #17）
- `packages/core/src/domain/new-task-search/search-jump.ts`（`useSearchJump`：跳转 type switch 分发）
- `packages/core/src/domain/new-task-search/recents.ts`（`useRecents`：localStorage + FIFO）
- `packages/core/src/domain/new-task-search/command-registry.ts` + `command-store.ts`（`useCommandRegistry` 应用命令 + slash 聚合 / pendingSlash 通道）
- `packages/ui/src/overlays/SearchModal.vue`（UI 交互 + 键盘导航 + 渲染；SearchDeps 端口注入，壳组装在 `packages/renderer/src/composables/features/search/useSearchModalDeps.ts`）

## 2. 组件结构概述

`SearchModal.vue`（`packages/ui/src/overlays/`，容器 `data-testid="search-modal-root"`，reka-ui Dialog portal 到 body）分输入区与结果区。输入区为 `search-input`（v-model=query + keydown 导航）；结果区按状态切换：loading 态（`search-loading`，查询 >200ms 才显示，AC-8.1 防闪烁）、分组渲染（`search-section-{label}` 内 `search-item-{idx}`，item 带 role=option + aria-selected，含类型图标、title + `<mark>` 高亮（segments 命中段）、sub 副文本、Clock 图标仅空查询 recents 项）、空态（`search-empty`，分「recents 库空」与「查询无结果」两种文案）。

## 3. data-testid 清单

testid 以组件 template 内 data-testid 属性为准（均在 `packages/ui/src/overlays/SearchModal.vue`，已核实有效）。

| testid | 触发/可见条件 |
|--------|--------------|
| `search-modal-root` | 恒显（open=true 时，Dialog portal 到 body） |
| `search-modal-overlay` | 恒显（遮罩层） |
| `search-input` | open=true 时（Dialog 默认聚焦） |
| `search-loading` | 查询耗时 >200ms 时（AC-8.1 防闪烁） |
| `search-section-{label}` | 分组渲染时（label=命令/文件/符号/会话/最近/建议命令） |
| `search-item-{idx}` | 分组项渲染时（idx=跨组扁平序号） |
| `search-empty` | total=0 时（recents 库空 或 查询无结果） |

> **Portal 注意**：reka-ui Dialog 通过 `DialogPortal` teleport 到 `<body>`，脱离 Sidebar 的 stacking context。E2E/集成测试查询不要限定在 Sidebar 容器内，用 `document.body.querySelector` 或 `new DOMWrapper(document.body)`（参考 [00 §6.4](./00-overview.md)）。

## 4. 调用链

### 唤起 + 空查询（功能1）
```
Sidebar keydown ⌘K → searchOpen toggle（AC-7.1）
  → SearchModal watch(open=true) → loadResults('') → useSearch.query('', ctx)
    → useRecents.read()（localStorage 'taiji:search-recents'）
    → useCommandRegistry.list()（应用命令 + slash）
    → 返回 [最近, 建议命令] 分组
  → 渲染 segments(title, '')（空查询不高亮，Clock 图标标 recents）
```

### 查询四类分组（功能2，核心编排）
```
Input 输入 → watch(query) debounce 120ms（AC-7.15）→ loadResults(q)
  → useSearch.query(q, ctx)
    → seq = ++loadSeq（BC-9 检查）
    → Promise.allSettled([
        queryCommandSource(),          // 内存：useCommandRegistry.list()
        queryFileSource(sid),          // WS：缓存优先，未命中 composer.getFileCandidates + #17 超时 race
        querySessionSource(),          // WS：session.list + #17 超时 race
      ])
    → seq !== loadSeq → 丢弃旧响应（BC-9）
    → matchFilter(合并候选, q) → groupByType（符号占位 D-001）
  → 渲染 segments(title, q)（命中段 <mark> 高亮）
```

### 选中跳转（功能3）
```
Enter / click → confirmSel → useSearchJump.confirm(item, ctx)
  → type switch:
      command → AppCommand.action() 或 injectSlash（slash 注入 composer）
      file → fileApi.read（AC-6.9 直调不经吞错层）→ 成功后 fileTreeStore.selectFile 触发 useDetailPane watch
      session → sessionApi.list 反查 id → useSidebar.selectSession
      symbol → 占位不跳转（D-001）
  → 成功：{ok:true} → 关浮层 + useRecents.write
  → 失败：{ok:false} → toast + 浮层保持打开（AC-6.7）
```

### 生命周期 + 并发检查（功能4）
```
watch(open=false) → 清 query/selIdx/errorMsg + clearTimeout(debounce/loading)（AC-7.14, MR-7.1 孤儿查询检查）
close 触发 query='' → watch(query) debounce → loadResults，但 open flag 已 false → 实际不发 WS（useSearch 内 loadSeq 检查 + SearchModal 已卸载）
组件卸载 → onUnmounted clearTimeout（AC-8.4）
```

## 5. MOCK 模式测试（vitest 集成）

**运行命令**（分包运行，cwd 敏感）：
```bash
cd packages/ui && npx vitest run src/overlays/__tests__/search-modal.test.ts   # 浮层集成（mount SearchModal，mock SearchDeps）
cd packages/core && npx vitest run src/domain/new-task-search/__tests__        # 搜索域单测（search/search-jump/recents/command-registry/command-store/file-match/match-engine）
cd packages/renderer && npx vitest run src/__tests__/lib/match-engine.test.ts  # renderer 侧仍保留：core 纯函数导出契约（import from @taiji/core）
```

### 测试矩阵（47 条，对应 execution-plan 验收清单）

**单元测试（composable/lib/store，mock 依赖）**：

| 用例 | 文件 | 测试执行层 | 覆盖点 |
|------|------|----------|--------|
| T1.8/T1.9/T1.16/T1.17/T1.18 | `packages/core/src/domain/new-task-search/__tests__/port.test.ts`（8 测）| unit | recents 空库/持久化/脏数据降级/配额满/FIFO |
| T2.4/T2.5 | `packages/core/src/domain/new-task-search/__tests__/port.test.ts`（4 测）+ `command-store.test.ts`（8 测）| unit | 命令注册表聚合/物理隔离/同名不撞/无 session |
| AC-1.1~1.4 | `packages/core/src/domain/new-task-search/__tests__/match-engine.test.ts`（10 测）| unit | matchFilter/segments 纯函数 + 边界 |
| T1.10/T1.12/T2.1/T3.1~3.5/T3.9/T4.1/T4.2/T4.4~4.9/T5.1/T5.2 | `packages/core/src/domain/new-task-search/__tests__/port.test.ts`（16 测）| unit | 编排/loadSeq/缓存/WS 超时 race/DTO 映射 |
| T2.2/T2.3/T2.6/T2.7/T3.4/T3.6/T4.3/T4.6/T4.7/T5.3 | `packages/core/src/domain/new-task-search/__tests__/port.test.ts`（13 测）| unit | 跳转分发/异常恢复/AC-6.9 直调 |

**集成测试（mount SearchModal，mock composable，查 document.body）**：

| 用例 | 文件 | 覆盖点 |
|------|------|--------|
| T1.15 | `packages/ui/src/overlays/__tests__/search-modal.test.ts`（25 测）| 首屏冒烟（渲染 gate DoD）|
| T1.1/T1.2/T1.3/T1.4 | | 唤起/空查询/↑↓导航/选中态 |
| T1.6/T1.7/T1.11 | | 关闭/mark 高亮/未找到 |
| T1.13/T1.14/T3.7/T3.8/T5.4 | | open/close 竞态/孤儿检查/loading 防闪烁/容错 |
| T1.5 | | Tab 切类（AC-9.1~9.4，P2）|

**live 等价覆盖合计 84 测**（8 + 12 + 10 + 16 + 13 + 25）；原 execution-plan 基线 86 测为迁移前 renderer 口径，已随实现迁移失效。**口径注**：84 仅合计上表矩阵映射的文件；搜索域另有 `file-match.test.ts`（12 测，TC-9 系列，见 TEST-STRATEGY 基线行）与 renderer 侧 `__tests__/lib/match-engine.test.ts`（15 测，core 纯函数导出契约测试，见上方运行命令）不在本合计内。

> 测数为 2026-09-11 各 live 文件实测 `it()` 计数（`packages/core/test-results/vitest-junit.xml` / `packages/ui` vitest 输出）。用例 ID（T#/AC-#）沿用 2026-06-30 execution-plan 编号作为验收追溯锚点；迁移后 core 侧按 `TC-#` 组织，ID 与 TC 编号的逐条映射未重建。

### 关键测试桩（高风险用例）

- **T4.8 WS 断连超时 race**：mock `composer.getFileCandidates` 返回 `new Promise(()=>{})`（永不 settle，模拟 WS 断连 pending），`vi.useFakeTimers()` + `vi.advanceTimersByTimeAsync(10001)` 推进 10s → withWsTimeout 触发 reject → allSettled settle → 不永久挂死。**禁止用立即 reject mock**（掩盖永不 settle 路径）
- **T1.12 loadSeq 检查**：第一次 query 慢（永不 resolve），第二次快速 query → 第一次旧结果不覆盖
- **T3.9 stale cache**：断言 useSearch 初始化时 `useFileSearch().setupInvalidation` 被调用（AC-4.10 自绑失效）
- **T3.7/T3.8 loading 防闪烁**：fake timers 控制查询延迟 >200ms / <200ms

### 三视角覆盖核验

| 视角 | 覆盖 | 用例 |
|------|------|------|
| 构建者（白盒）| composable 单测验 API 契约/状态机 | useSearch/useSearchJump/useRecents 全部 |
| 使用者（黑盒）| mount SearchModal 验用户旅程 DOM | search-modal 集成测（T1.1~T1.15）|
| 观察者（形态）| 首屏冒烟 + 渲染断言 | T1.15（search-modal-root/input 存在）|

## 6. 非 MOCK 模式测试（手工冒烟）

> **铁律**：MOCK 层测试全绿 ≠ 功能可用。search 改了 SearchModal + 新增 5 个 composable/lib/store，必须手工 `pnpm run dev` 确认模块加载健康（[00 §1.3](./00-overview.md) dev 冒烟门禁）。

```bash
pnpm dev    # 非 MOCK 层，起 runtime + pi
```

手工冒烟清单（dev 启动后）：
1. ⌘K 唤起浮层 → 输入框聚焦，显 recents（首次为空显引导文案）
2. 输入查询（如 'session'）→ 显四类分组，命中段高亮
3. ↑↓ 键盘导航 → 选中态转移
4. Enter 选中文件 → DetailPane 打开预览（验证 fileApi.read + selectFile 接线）
5. Enter 选中会话 → active session 切换（验证 sessionApi.list 反查 + selectSession）
6. Esc 关闭 → 浮层消失
7. 再按 ⌘K → toggle 关闭（AC-7.1 变更项）
8. **模块加载健康**：dev console 无 `node:path.relative` 类错误（test-strategy §1.1 MOCK 盲区）

## 7. Playwright E2E

**当前状态**：已落地 [`e2e/search-modal.spec.ts`](../../e2e/search-modal.spec.ts)（覆盖 ⌘K 唤起 / 空查询 recents / 四类分组 / 键盘导航 / slash 注入等，以 spec 实际内容为准）。

**E2E 价值**（test-strategy 双轨制要求）：验证「⌘K 唤起 → 输入 → 选中 → 跳转」全链路用户旅程，覆盖 composable 间接线完整性（useSearch→useSearchJump→useSidebar/selectFile）。

实现要点：search 是浮层（portal 到 body），查询不限定 Sidebar 容器；跳转验证依赖 DetailPane/DrawerPanel 的 testid（见 [02-panels-sidebar.md](./02-panels-sidebar.md)）。

## 8. 已知缺口（非阻断）

| 缺口 | 影响 | 缓解 | 优先级 |
|------|------|------|--------|
| `registerApp` 无调用方 | 应用命令区运行时为空，搜索「命令」分组只显 slash 命令 | 测试用 mock 覆盖；功能不崩溃；slash 命令源工作 | P3（需产品决策命令清单）|
| AC-10.1 未完全通用化 | Sidebar keydown 用本地 keymap 数组（未走 useCommandRegistry）| 硬编码 if/else 字面消除；⌘K toggle 已落地 | P3（需独立 keymap 注册表 + shortcut DSL）|
| dev 冒烟门禁待建 | MOCK 全绿≠可用（模块加载盲区）| 手工 `pnpm run dev` 冒烟（见 §6）| 待 scripts/dev-smoke.mjs |
| useSearch 单测 onScopeDispose warn | 测试输出不干净（harness 缺陷）| 生产无 warn（SearchModal setup 提供 scope）；测试全绿 | 低（测试 harness 优化）|

## 9. 设计文档溯源

- 完整设计：`.taiji-harness/2026-06-30-search-modal/`（6 阶段：requirements→architecture→issues→nfr→code-arch→execution）
- 执行计划：`.taiji-harness/2026-06-30-search-modal/execution-plan.md`（5 Wave + 47 条验收清单）
- 决策账本：`.taiji-harness/2026-06-30-search-modal/decisions.md`（D-001~D-027）

---


> extension 通过 GUI 渲染协议推送结构化内容块（`GuiComponent`），前端 `GuiComponentRenderer` 按 `type` 路由到对应 Vue 组件渲染。本手册覆盖 7 种 block type 的单测 + 两条渲染路径的 E2E 验证。
>
> 协议定义见 `packages/extension-protocol/src/core/types.ts`，helper 见 `helpers.ts`。
>
> **[已退役/迁移 2026-09-16]** 本节「路径 A（SideDrawer widget）」消费端描述与 E2E-GUI-3/4 用例已退役：widgetGui 渲染消费端由 SideDrawer 迁至 **composer 任务托盘 widget 区**（`packages/renderer/src/components/panel/tray/`，`TrayWidgetButton`/`TrayWidgetPanel`；SideDrawer 内 `gui-stats-line`/`gui-list-tree` testid 已不存在）。widgetGui 端到端断言归宿 = 真实进程层 `e2e/tasks-drawer-real.spec.ts` R2（mock 层不可达 crossSession 分发链，缺口见 `e2e/gui-components.spec.ts` 头注与 impl-plan 残留风险 5）。路径 B（对话流内联块）现行不变。另：「7 种 block type」= 有专测的 7 原语口径，协议 BUILTIN_MAP 共 8 类（Group 无独立专测文件），两处口径并存时以协议文档为准。

## 1. 组件与 testid 清单

所有 GUI 组件位于 `packages/ui/src/rendering-protocol/`：路由器 `GuiComponentRenderer.vue` + `primitives/` 下按 type 路由的纯展示组件。testid 以组件 template 内 data-testid 属性为准（下表均已核实有效）。

| testid | 组件 | 所在文件 |
|---|---|---|
| `gui-component-renderer` | GuiComponentRenderer（路由器外壳） | `rendering-protocol/GuiComponentRenderer.vue` |
| `ansi-text` | AnsiText | `rendering-protocol/primitives/AnsiText.vue` |
| `gui-progress-bar` | ProgressBar | `rendering-protocol/primitives/ProgressBar.vue` |
| `gui-stats-line` | StatsLine | `rendering-protocol/primitives/StatsLine.vue` |
| `gui-tab-bar` | TabBar | `rendering-protocol/primitives/TabBar.vue` |
| `gui-card` | Card | `rendering-protocol/primitives/Card.vue` |
| `gui-columns` | Columns | `rendering-protocol/primitives/Columns.vue` |
| `gui-list-tree` | ListTree | `rendering-protocol/primitives/ListTree.vue` |
| `tool-block-header` | Tool tool 块 header（点击展开；对话流主链过程段已收进聚合块——chat-flow-process-aggregate D1 后对话流不再渲染 ToolRow：ChangeSetCard 不经 ToolRow，ToolRow 生产链零消费、组件休眠，本 testid 仅组件级测试可达） | `features/chat/ToolRow.vue` |
| `drawer-tab-{key}` | DrawerPanel tab 按钮（终态 8 员，key=git/doc/detail/subagent/bashTask/plan/btw/workflow——terminal 迁底抽屉、browser 删除；与同文件「组件结构概述」及首份文档覆盖节枚举同源，避免双处枚举漂移） | `features/drawer/DrawerPanel.vue` |

## 2. 渲染路径概述

两条渲染路径都收敛到 `GuiComponentRenderer` 按 `BUILTIN_MAP[type]` 路由到具体 primitive 组件：

- **路径 B（消息流）**：extension tool 返回 `details.__gui__` → runtime event-adapter 随 `message.tool_call_end` 下发 → 前端把 details 存入 toolCall → 对话流过程段收进聚合块，右抽屉 toolCall tab 面板 `packages/renderer/src/components/panel/ToolCallDetailPanel.vue` 经 GuiComponentRenderer 富渲染（chat-flow-process-aggregate D4，`Block.vue` 已退役删除）；`ToolRow.vue` 已无活跃消费方（休眠：生产链零 import，对话流仅经聚合块路径富渲染，无 ToolRow 渲染分支）。
- **路径 A（SideDrawer widget）[已退役 2026-09-16]**：extension 调 `ctx.ui.setWidget(key, [NUL_MARKER + JSON])` → runtime event-adapter 检测 marker、JSON.parse 并 isGuiComponent 校验 → 以 `extension:widgetGui` 帧下发 → 前端 dispatchSession 后由抽屉容器消费，按 widgetKey 挂到对应 tab → GuiComponentRenderer 渲染。**消费端已迁 composer 任务托盘 widget 区**（现行 = `TrayWidgetButton`/`TrayWidgetPanel` 经 ViewHostStore `getViewIds`/`getView` 消费；SideDrawer 不再挂 widget，上述抽屉消费形态为历史描述，git 可追溯）。

Mock 模式跳过 runtime event-adapter：`run-send-stream.ts` 直接 `pushSession` 推已解码的 `extension:widgetGui`。

## 3. MOCK 测试（vitest 单测）

单测统一在 `packages/ui/src/rendering-protocol/__tests__/`（GuiComponentRenderer + 各 primitive + PrimitiveRouter），覆盖 7 种 type 的组件级渲染 + 边界条件（递归/嵌套/depth/status 映射/降级）。以目录内实际测试文件为准。

运行：`cd packages/ui && npx vitest run src/rendering-protocol/__tests__/`

## 4. Playwright E2E 测试

**Spec 文件**：`e2e/gui-components.spec.ts`（已落地）

### 4.1 公共前置

- Mock 层：`VITE_MOCK=true` + `TAIJI_MOCK=1`（launch-app fixture 自动设置）
- 使用 `e2e-files` session（有文件树 + 可发消息）
- mock `run-send-stream` 推送序列含 `tool_call_end(details.__gui__)` + `extension:widgetGui × 2`

### 4.2 用例

| ID | 场景 | 关键断言 |
|---|---|---|
| E2E-GUI-1 | harness smoke | app 加载首窗口 + sidebar 会话按钮可见 |
| E2E-GUI-2 | 路径 B: tool result `__gui__` → card 嵌套渲染 | `gui-card` + `gui-progress-bar` + `gui-stats-line` 可见，含 'CI Pipeline'/'build'/'7'/'8'/'turns'/'15' |
| E2E-GUI-3 | ~~路径 A: widgetGui stats-line → terminal tab~~ **[已退役 2026-09-16]** | SideDrawer 内 `gui-stats-line` testid 已不存在（消费端迁托盘 widget 区）；widgetGui 端到端断言归宿 = 真实进程层 `e2e/tasks-drawer-real.spec.ts` R2（mock 层不可达 crossSession 链） |
| E2E-GUI-4 | ~~路径 A: widgetGui list-tree → browser tab~~ **[已退役 2026-09-16]** | SideDrawer 内 `gui-list-tree` testid 已不存在；归宿同 E2E-GUI-3 |

### 4.3 每步期望输入输出

#### E2E-GUI-2: 路径 B（tool result __gui__）

| 步骤 | 操作 | 期望 |
|---|---|---|
| 1 | 激活 s3 session（'API 性能优化'） | `composer-box` 可见 |
| 2 | 输入 'GUI 测试' + Enter | stop-btn 出现 → 消失（流式完成） |
| 3 | 点击 `agg-summary-row`（首行） | 聚合条展开（`agg-expanded` 可见；chat-flow-process-aggregate D1 后回合落成收摘要行，旧「点 `.turn-meta` 展开 trace → 点 `tool-block-header`」四层折叠链已退役） |
| 4 | 点击 `agg-tool-row`（首行） | 工具详情抽屉 `tool-detail-drawer` 打开（D4 富渲染通道） |
| 5 | 断言 `gui-card`（抽屉内富渲染） | 可见，含 'CI Pipeline' |
| 6 | 断言 `gui-progress-bar` | 可见，含 'build' '7' '8' |
| 7 | 断言 `gui-stats-line` | 可见，含 'turns' '15' |

#### E2E-GUI-3: 路径 A（widgetGui stats-line）

> **[已退役 2026-09-16]** 断言对象（SideDrawer 内 `gui-stats-line`）已随消费端迁移不存在，以下步骤为历史记录（git 可追溯）；现行端到端断言见 `e2e/tasks-drawer-real.spec.ts` R2。

| 步骤 | 操作 | 期望 |
|---|---|---|
| 1-2 | 同 E2E-GUI-2 | 流式完成 |
| 3 | 点 `drawer-toggle` | SideDrawer 打开（默认 git tab——display-containers W1 裁决） |
| 4 | 断言 SideDrawer 内 `gui-stats-line` | 可见，含 'turns' 'tokens' 'duration' |

#### E2E-GUI-4: 路径 A（widgetGui list-tree）

> **[已退役 2026-09-16]** 断言对象（SideDrawer 内 `gui-list-tree`）已随消费端迁移不存在，以下步骤为历史记录（git 可追溯）；现行端到端断言见 `e2e/tasks-drawer-real.spec.ts` R2。

| 步骤 | 操作 | 期望 |
|---|---|---|
| 1-2 | 同 E2E-GUI-2 | 流式完成 |
| 3 | 点 `drawer-toggle` | SideDrawer 打开 |
| 4 | 点 `drawer-tab-browser` | 切到 browser tab |
| 5 | 断言 SideDrawer 内 `gui-list-tree` | 可见，含 'Deploy' 'VPC' 'RDS' 'Redis' |

### 4.4 运行命令

```bash
pnpm run build:e2e                              # 构建 E2E 产物
npx playwright test e2e/gui-components.spec.ts # 只跑 GUI 组件 E2E
npx playwright test                            # 跑全部 E2E
```

## 5. 已知约束

- **DrawerPanel 打开方式**：通过 PanelHeader 的 `drawer-toggle` 按钮打开（always-visible，不依赖 git 仓库）。默认显示 git tab（display-containers §7.1 W1 裁决：terminal 迁底抽屉后首项改高频 git）。
- **widgetGui 是瞬态的**：不持久化到 message store，session 切换 / 组件卸载后清除。只有 tool result `__gui__` 在历史重放后仍存在。
- **Card/Columns 递归**：通过 `<GuiComponentRenderer v-for :component>` 中转递归，不自己处理 type 路由。
- **ListTree 自递归**：`<ListTree :items="children" :depth="depth+1">` Vue 组件自递归渲染子节点，depth 自动 +1 传递缩进。

---


> 覆盖范围（**已退役，2026-09-16**）：本节记录的是侧边栏 Agents/Flows 两个任务 tab（[HISTORICAL] 侧栏收敛三 tab 后两枚 tab 与列表组件整体退役，观察入口迁 composer 任务托盘）。**现行对照**：runtime 侧数据链路（`session.getSubagents` / `session.getSubagentHistory` / subagent-extractor）与本节 §4 的 extractor 后备查找规则仍然现行；UI 面现行承载 = 托盘 subagent 面板（`packages/renderer/src/components/panel/tray/TrayNativePanel.vue`，测试 `packages/renderer/src/__tests__/panel/tray/`）、drawer subagent 详情 tab（保留不变）。
>
> 先读 [00 总览](00-overview.md) 了解双轨制和三视角模型。执行计划原见 test-plan-subagent-workflow.md（已退役，git 历史 `eb884da68` 前版本可查）。

## §1 功能概述

### 主流程概述

数据链路（现行）：托盘挂载 / 切 session 时前端经 `session.getSubagents` WS RPC 请求 runtime；runtime 读取主 session JSONL，提取 subagent 工具调用/结果/bg-notify 组装 `Subagent[]` 返回，托盘 subagent 面板渲染行集与计数。点击 subagent 行（原卡片）后，前端保存原 session id，经 `session.getSubagentHistory` 拉取 subagent JSONL 转为 `Message[]`，hydrate 到 `subagent:<id>` 虚拟 session 并切换 Panel 渲染对话流；点击返回则恢复原 session。

Flows tab 与 workflow 空态占位已随退役删除（workflow 观察入口 = 托盘 workflow 面板）。

### 架构分层

| 层 | 文件 | 职责 |
|---|---|---|
| 展示组件（**已退役删除**）| `components/sidebar/SubagentList.vue` | 原渲染 Subagent[] 卡片，点击 emit select；现行形态 = 托盘 subagent 面板行 |
| 展示组件 | `components/sidebar/SegmentedTab.vue` | tab 条（**现为 3 tab**：会话/文件/Plugins） |
| Store | `stores/subagent.ts` | subagent 视图状态（原 useSubagentView composable 已并入 store 层） |
| Store | `stores/sidebar.ts` | `activeTab` 状态（`'sessions'\|'files'\|'plugins'`，任务 tab 已退役） |
| Mock domain | `packages/core/src/transport/mock/index.ts` | 返回空数组（mock 无真实 subagent 数据） |
| Runtime extractor | `services/session/subagent-extractor.ts` | 解析主 session JSONL → Subagent[] |
| Runtime service | `packages/runtime/src/services/session/` | getSubagents/getSubagentHistory |

## §2 组件结构概述

`Sidebar.vue` 的 SegmentedTab 现为 3 个等宽 tab（会话/文件/Plugins；原 Agents/Flows 两枚任务 tab 与各自 badge 已退役）。subagent 列的现行宿主 = composer 任务托盘：托盘 icon 计数（三态：进行中亮计数 / 仅历史 dim / 全无隐藏）+ hover 面板行集（分桶 tab `进行中/已结束` 两桶——判据 = `isRunningProjection` 及其取反；原「已收起」第三桶已随 2026-09-16 裁决随 intent 位删除退役，行内两段式取消）；原 `subagent-list` / `subagent-card` / `subagent-list-empty` 等容器随组件退役删除。

Panel 层：进入 subagent 视图时 PanelHeader 显示返回入口 + subagent label（`${record.agent} · ${subagentId 前缀}`），MessageStream 以 `subagent:<id>` 虚拟 sessionId 透明复用，无需特殊处理。

## §3 data-testid 清单（**已退役，2026-09-16 —— 所属组件已删除，仅作历史对照**）

testid 以组件 template 内 data-testid 属性为准。下列 testid 随 Agents/Flows tab 与列表组件退役全部消失；现行 subagent 观察入口 testid = 托盘组件的 `tray-*` 族（`tray-native-panel` / `tray-panel-tab-*` / `tray-subagent-row` / `tray-subagent-cancel[-confirm]` 等，以下表所属现行组件为准：`packages/renderer/src/components/panel/tray/TrayNativePanel.vue`）。

| testid | 原所在组件 | 原触发/可见条件 |
|--------|---------|--------------|
| `subagent-list` | SubagentList.vue（已删除） | Agents tab 激活时（恒定，容器） |
| `subagent-card` | SubagentList.vue（已删除） | `subagents.length > 0`，每条记录一个 |
| `subagent-card-spinner` | SubagentList.vue（已删除） | `record.status === 'running'` |
| `subagent-list-empty` | SubagentList.vue（已删除） | `subagents.length === 0` |
| `subagent-list-loading` / `subagent-list-error` / `subagent-list-retry` | SubagentList.vue（已删除） | 加载中 / 加载失败 / 重试按钮 |
| `workflow-list-empty` | Sidebar.vue（已删除分支） | workflows tab 激活时（恒定） |
| `file-view-no-session` | Sidebar.vue（现行） | files tab + 无 active session |

> 注：PanelHeader 现无 `subagent-back-btn` / `panel-session-spinner` testid（v6 重构后已移除），返回入口与加载态需用文本/角色锚点。

**状态点 CSS 类**（非 testid，但测试可检查）：
- `bg-success` — done 状态（绿色圆点）
- `bg-danger` — failed 状态（红色圆点）
- `bg-accent` — running 或未知（accent 色）
- `bg-subtle opacity-50` — cancelled（灰色）

## §4 关键链路概述

- **加载列表**：托盘挂载 / 切 session 时（原触发点 = Sidebar watch activeTab + activeId）经 `session.getSubagents` RPC → runtime 定位 session 文件 → extractor 解析 JSONL（提取 toolCalls / toolResults / bgNotifies / listItems）组装 `Subagent[]` 回包 → 前端更新托盘行集与计数（计数恒由行集长度派生）。WS 重连路径仍归 `useSidebar.onConnected` 重新拉取。
- **选中 subagent**：托盘行点击 → 记录原 session id → 经 `session.getSubagentHistory` 拉取 subagent JSONL 转 `Message[]` → `chatStore.hydrate('subagent:<id>', messages)` → Panel 切到虚拟 session 渲染（原卡片 emit select 同链）。
- **返回主 session**：恢复原 sessionId，Panel header 与消息流还原。

### sessionFile 后备查找（background 模式）

background 模式 subagent 的 sessionFile 可能为 null（bg-notify 不带 sessionFile，listResponse 可能缺失）。extractor 的后备优先级：

1. `listItem.sessionFile`（listResponse.items 中匹配的）
2. `toolResult.sessionFile`（bgResponse 返回的，通常 null）
3. `findSubagentSessionFile(mainCwd, startedAt)`：扫描 getSubagentSessionDir 下的 sessions/*.jsonl，从文件名解析时间戳，匹配 startedAt ±60s 窗口内最近的文件

## §5 MOCK 模式测试（vitest 集成）

mock 层 `getSubagents` 返回空数组，故 mock 层只能测空态。已有 vitest 单测覆盖组件交互逻辑。

**运行命令**（cwd 敏感）：

```bash
cd packages/renderer && npx vitest run src/__tests__/sidebar/SegmentedTab.spec.ts
cd packages/renderer && npx vitest run src/__tests__/panel/tray/
cd packages/runtime && npx vitest run test/subagent-extractor.test.ts
cd packages/runtime && npx vitest run test/subagent-service.test.ts
```

**测试矩阵**（原 `SubagentList.spec.ts` 四行随组件退役删除；现行 subagent 列表交互断言 = 托盘组件测试）：

| 用例 | 文件 | 层 | 覆盖点 |
|------|------|---|--------|
| SegmentedTab 三 tab 渲染 | `SegmentedTab.spec.ts` | 集成 | 会话/文件/Plugins 三枚 Button 存在 + label/title |
| 计数显示 | `SegmentedTab.spec.ts` | 集成 | count > 0 显示数字 |
| badge 蓝点已移除 / Agents·Flows 两枚 tab 不存在 | `SegmentedTab.spec.ts` | 集成 | 数字为唯一计数手段；任务观察入口已迁 composer 任务托盘 |
| 点击 tab 触发 | `SegmentedTab.spec.ts` | 集成 | emit update:modelValue |
| encodeCwd 各平台 | `subagent-extractor.test.ts` | 单元 | mac/win/linux 路径编码 |
| 同步提取 | `subagent-extractor.test.ts` | 单元 | syncResponse → status/turns/tokens |
| 后台提取 + bg-notify | `subagent-extractor.test.ts` | 单元 | bgResponse + bg-notify 合并 |
| sessionFile 后备查找 | `subagent-extractor.test.ts` | 单元 | null → 扫描目录匹配时间戳 |
| 空文件/不存在 | `subagent-extractor.test.ts` | 单元 | 返回 [] |
| 托盘 subagent 行渲染 / 空态 / 点击开 drawer / 运行态 spinner | `__tests__/panel/tray/tray-native-panel.test.ts` | 集成 | `tray-subagent-row` 等托盘 testid（原卡片断言等价面） |

### 三视角覆盖核验

| 视角 | 覆盖用例 |
|------|---------|
| 构建者（白盒） | encodeCwd / extractor 数据组装 / service 路由 |
| 使用者（黑盒 DOM） | 托盘行渲染 / 空态渲染 / 行点击 / 返回按钮 |
| 观察者（首屏冒烟） | SegmentedTab 三 tab 存在 / 托盘 subagent 条目存在 |

## §6 非 MOCK 模式测试（real-track 手工 E2E）

**铁律：MOCK 全绿 ≠ 功能可用。** mock 层 subagent 返回空数组，必须连真实 runtime 验证。

### 测试通道

```
pnpm dev → Electron (--remote-debugging-port=9222)
  → browser-automation pw.js connectOverCDP
  → Playwright 操作 renderer
```

### 手工冒烟清单

| 步骤 | 操作 | 期望 |
|------|------|------|
| R-1 | 启动 `pnpm dev`，等 Electron 窗口渲染 | CDP 9222 可连，首窗加载 session 列表 |
| R-2 | 点 sessions tab → 选 chat_project cwd 的 session | session 激活，panel 显示对话流 |
| R-3 | hover composer 工具条的 subagent 托盘 icon（原：点 Agents tab） | 面板打开，出现 subagent 行集（进行中/已结束两桶分桶 tab，2026-09-16 裁决后无第三桶） |
| R-4 | 检查行内容 | agent=general-purpose，status=done（绿点），task 描述可见 |
| R-5 | 点 subagent 行 | panel 切换到对话流，header 显示返回按钮 + subagent label |
| R-6 | 点返回按钮 | panel 恢复原 session |
| R-7 | 检查托盘 workflow icon | 有 run 时亮计数、面板打开可见行集（原 Flows tab 空态占位已退役） |
| R-8 | 切到无 subagent 的 session | 托盘 subagent icon 不渲染（全无记录）或 dim 常驻（仅有历史）；面板空态可行动 |
| R-9 | devtools console 无报错 | 无 `Cannot read property` / `WebSocket` 类错误 |

### 详细执行步骤

详细执行计划原见 test-plan-subagent-workflow.md（已退役，git 历史 `eb884da68` 前版本可查，含完整命令和断言）。

## §7 Playwright E2E（real-track CDP）

**当前状态：⚠️ 手工执行（非 spec 脚本自动化）**

mock 层的 Playwright E2E（`e2e/*.spec.ts`）无法覆盖本功能——mock 层返回空数组。real-track 的 Playwright 自动化需要连真实 runtime，现有 `launch-app-real.ts` fixture 仅用于 workspace 持久化测试，不包含 subagent 场景的 session 数据准备。

**手工 E2E 价值**：验证完整数据链路（runtime JSONL 解析 → WS RPC → 前端渲染 → 用户交互），是 mock 单测不可替代的。

**执行方法**：通过 browser-automation skill 的 `pw.js` 连接 dev app CDP 端口，逐用例操作 + 断言。具体命令见 test-plan 文档。

### 未来 spec 自动化方向

若要做成 `npx playwright test` 自动化 spec，需要：
1. 准备一个含 subagent 工具调用的 fixture session JSONL 文件
2. real-track fixture 启动时把 fixture 拷入临时数据目录
3. spec 中 activateSession → 打开托盘条目 → 断言

当前因 dev 数据目录已有真实数据且数据准备复杂度高，优先用手工 CDP 验证。

## §8 已知缺口

| 缺口 | 影响 | 缓解 | 优先级 |
|------|------|------|--------|
| mock getSubagents 返回空数组 | mock E2E 无法测列表渲染 | 手工 real-track CDP 测试 | P2 |
| 无自动化 real-track spec | CI 不跑 subagent E2E | 手工冒烟清单 + vitest 单测保底 | P2 |
| （已关）原「workflow tab 无后端逻辑」 | — | workflow 观察入口现为托盘 workflow 面板（有后端链路），空态占位已退役 | — |
| （已关）原「subagent badge 只按 count 判断」 | — | 计数口径现由 `useTrayCounts` 按 SSOT 谓词派生（`isRunningProjection` + origin 过滤） | — |
| 实时流式未接入 | 后台 subagent 完成不会实时更新列表 | 现行推送链 = subagent 广播 + 托盘挂载/切 session 首次拉取兜底（原「刷新 tab 重新拉取」已退役） | P2 |

## §9 设计文档溯源

- 类型定义：`packages/shared/src/subagent.ts`
- 协议扩展：`packages/shared/src/protocol.ts`（session.getSubagents/session.getSubagentHistory）
- 路径推导：`packages/runtime/src/infra/pi/pi-paths.ts`（encodeCwd/getSubagentSessionDir）
- 提取逻辑：`packages/runtime/src/services/session/subagent-extractor.ts`
- 历史 DRY：`packages/runtime/src/services/session-history.ts`（getHistoryFromFilePath）

---


> 覆盖：drawer bashTask tab（BackgroundTaskDetailPanel：元信息 / 输出跟随 / 终止）——**现行**；plugin 区「后台命令」L2 列表视图（BackgroundTaskListView：三桶筛选 + 两行式 item + 行内两段式终止）**已于 2026-09-16 随任务观察入口唯一化退役**，其列表形态迁 composer 任务托盘的 bash 面板（本节下方相关 testid 表已标退役，现行列表侧 testid 以托盘组件为准）。
>
> 设计：[background-task-sidebar-view.md](../architecture/background-task-sidebar-view.md)（§3.1 终态 / D4-D7 / D10；含视图侧退役说明）+ [composer-task-tray.md](../design/composer-task-tray.md)。先读 [00 总览](00-overview.md)。

## §1 功能概述

AI 把 bash 命令转后台执行后，任务落在 per-session registry.json。本功能提供用户可见可控面：

- **列表**（现行 = composer 任务托盘的 bash 面板；原 = Sidebar plugins tab →「后台命令」L2 tab，已退役）：两桶筛选（运行中/已结束 + 计数，默认运行中；无「全部」桶）、两行式 item（状态 icon + 命令 + 耗时 / pid · exit）、running 行行内两段式终止（✕ → ✓）、点击行开 drawer；
- **drawer 详情**（bashTask tab，第 8 tab）：命令全文（可复制）、元信息行（taskId · pid · 开始 · 时长 · exit · reason）、输出尾部（事件驱动跟随：outputWatch 订阅 + outputChanged / updated 帧边沿重拉）、两段式终止按钮 + 回执分支 toast。

数据链路：runtime `BackgroundTaskService` 直读 registry（拉取 RPC + 变更广播）+ 输出观测订阅（`backgroundTask.outputWatch` / `outputUnwatch` → infra `OutputFileWatcher` fs.watch → `backgroundTask:outputChanged` 提示帧）；renderer `useBackgroundTasks` per-session 分区 + 模块级输出订阅 refCount。测试框架（vitest 用例，均在默认档执行）：drawer 侧 `packages/renderer/src/__tests__/components/background-task-detail-panel.test.ts` + 输出订阅/帧边沿 `packages/renderer/src/composables/features/sidebar/__tests__/use-background-task-output.test.ts`；runtime 侧 `packages/runtime/src/infra/system/__tests__/system.test.ts` + 输出订阅 refCount/生命周期 `packages/runtime/src/services/background-task/__tests__/background-task.test.ts`（outputWatch 段，原独立文件已并簇）；列表侧原组件测试文件（background-task-list-view.test.ts，renderer 组件测试目录下）已随视图退役删除，现行列表/计数断言 = `packages/renderer/src/__tests__/panel/tray/`（tray-native-panel / useTrayCounts）。

## §2 组件结构概述

列表侧（**已退役，2026-09-16**）：原由 `PluginViewContainer.vue`（NATIVE_VIEWS 路由，viewId='background-tasks'）挂 `BackgroundTaskListView.vue`（容器 `background-task-list`），含全量空态、三桶筛选槽、两行式任务行与行内两段式终止、损坏/断连横幅。该路由表、视图组件与筛选分区 composable 均已删除；同一形态（两桶筛选槽 + 两行式 item + 行内两段式终止 + 可行动空态）现由 composer 任务托盘的 bash 面板承载（`packages/renderer/src/components/panel/tray/TrayNativePanel.vue`，testid `tray-bash-*` / `tray-panel-*`）：托盘为运行中/已结束两桶（无「全部」桶），面板内恒渲染筛选槽与单一空态（默认桶空 → 「查看已结束 (N)」显式切桶），无原「全量空态不渲染筛选条」分支（全量无记录时托盘条目整体不渲染，面板不可达）；分桶判据仍是同一 SSOT（`packages/renderer/src/lib/background-task-bucket.ts`）。

Drawer 侧（现行）：`DrawerPanel.vue` tab 栏 bashTask 值（`drawer-tab-bashTask`，复用既有 `drawer-tab-{key}` 模板），`PanelContainer.vue` v-if 分支挂 `BackgroundTaskDetailPanel.vue`（容器 `bash-task-detail`）：命令全文 `bash-task-command` + 复制按钮 `bash-task-copy`、元信息行 `bash-task-meta`（状态色点 `bash-task-status-dot` + taskid/pid/started/duration/exit/reason 各 span）、输出区三态互斥（`bash-task-output` 有内容（outputChanged / updated 帧边沿重拉） / `bash-task-output-unavailable` 文件已清理（lost）/ `bash-task-output-empty` loaded 且空）、running 时的两段式终止按钮 `bash-task-kill`（`data-armed="true"` 为确认态）。

## §3 data-testid 清单

testid 以组件 template 内 data-testid 属性为准（drawer 表已核实有效；列表表为已退役组件的历史对照）。

### 列表（BackgroundTaskListView.vue —— 已退役删除，下表仅作历史对照）

> 所属组件已随 L2 视图退役（2026-09-16），下列 testid 不再存在。现行列表侧 testid 见托盘组件（`TrayNativePanel.vue`）：`tray-native-panel`（`data-kind="bash"`）、`tray-panel-tabs` / `tray-panel-tab-{running|ended}` / `tray-panel-tab-count-*`、`tray-bash-row`、`tray-bash-icon`、`tray-bash-meta`、`tray-bash-kill` 与确认态 `tray-bash-kill-confirm`、`tray-bash-corrupt-banner` / `tray-bash-disconnect-banner`、`tray-panel-error` / `tray-panel-retry` / `tray-panel-loading`。

| 原 testid | 原触发/可见条件（历史） |
|--------|--------------|
| `background-task-list` | 视图挂载时恒显（容器） |
| `bg-task-empty` | 全量空态（loaded 且 0 条；此时不渲染筛选条） |
| `bg-task-filterbar` | 有任务时恒显（三桶筛选槽） |
| `bg-task-filter-active` / `bg-task-filter-ended` / `bg-task-filter-all` | 同 filterbar；`data-active` 标当前桶 |
| `bg-task-bucket-empty` | 「运行中」桶空（含 bg-task-view-all） |
| `bg-task-view-all` | 同上，点击跳「全部」桶 |
| `bg-task-bucket-empty-ended` | 「已结束」桶空（仅文案） |
| `bg-task-item` | 每条任务一个；@click 开 drawer bashTask tab |
| `bg-task-group-divider` | 仅「全部」桶 active/ended 段边界处 |
| `bg-task-icon` | 恒显；running 时内部为旋转环，其余为色点 |
| `bg-task-meta` | 恒显（第二行 pid · exit） |
| `bg-task-kill` / `bg-task-kill-confirm` | 仅 running 行 hover 显现；首击变 confirm（常显红底），再击发 kill RPC |
| `bg-task-corrupt-banner` / `bg-task-disconnect-banner` | registry 损坏 / 数据源断连横幅 |

### Drawer 详情（BackgroundTaskDetailPanel.vue）

| testid | 触发/可见条件 |
|--------|--------------|
| `drawer-tab-bashTask` | drawer 打开时 tab 栏内（`drawer-tab-{key}` 模板新值） |
| `bash-task-detail` | 选中任务后（未选中走 DrawerPanel 空态文案） |
| `bash-task-command` | 恒显（命令全文） |
| `bash-task-copy` | 恒显（title 随 copied 态换文案） |
| `bash-task-meta` | 恒显（元信息行容器） |
| `bash-task-status-dot` | 恒显；class 随 bucket SSOT tone |
| `bash-task-meta-taskid` / `-pid` / `-started` / `-duration` | 恒显（duration 文案随 running/终态切换） |
| `bash-task-meta-exit` | 仅 exitCode 非 undefined |
| `bash-task-meta-reason` | 仅终态（orphaned 或 exited+reason） |
| `bash-task-output` | output 拉到且非空（outputChanged / updated 帧边沿重拉） |
| `bash-task-output-unavailable` | output 文件丢失/清理（lost） |
| `bash-task-output-empty` | output loaded 但为空 |
| `bash-task-kill` | 仅 running（killing/终态无按钮）；`data-armed="true"` = 确认态 |

### 测试注意

- running 计时：drawer 侧不建独立 timer（打开 / 切任务 / 两帧边沿重算 `now`）；列表/托盘 bash 面板行 1s tick 保持既有；
- 输出跟随：事件驱动（订阅 RPC + 提示帧），drawer 输出跟随不再有 2s interval；单测用 fake timers 锁定「时间推进不触发拉取」；
- 杀进程是 mock RPC，不会真杀——行内终止断言两段式状态机（testid 切换）而非进程消失；
- i18n key：drawer 侧见 `packages/renderer/src/i18n/locales/{zh-CN,en-US}/panel.ts`（`panel.sideDrawer.bashTask*`）；列表/计数侧见 `tray.ts`（`panel.tray.*`，聚合器展开并入 panel 命名空间）——原 `sidebar.backgroundTaskList.*` 20 键（filter 3 + 直属字符串 9 + status 6 + 横幅 2）已随 L2 视图退役删除。文案断言用 override `t(key)` 注入而非依赖 locale 文件（组件测试既有形态）。

## §4 相关文档

- 设计文档：[background-task-sidebar-view.md](../architecture/background-task-sidebar-view.md)（终态 §3.1 / 筛选 D10 / kill 矩阵 D6 / 输出跟随 D7；含 2026-09-16 视图侧退役说明）+ [composer-task-tray.md](../design/composer-task-tray.md)（现行列表/计数入口）
- DrawerPanel 宿主：bashTask tab 为第 8 tab（drawer 4 点接线见 background-task-sidebar-view.md D5）
- 列表侧范式：composer 任务托盘 bash 面板（分桶槽/两行式 item/行内两段式终止；原 Agents tab 同构先例已随侧栏任务 tab 退役）
- 组件测试：`packages/renderer/src/__tests__/components/background-task-detail-panel.test.ts`（默认档执行，25 用例）；列表/计数侧 = `packages/renderer/src/__tests__/panel/tray/`（原 background-task-list-view.test.ts 已随视图退役删除）

---

# 02g · 侧栏会话列表 testid 增删登记（模式体系 u11）

> 覆盖决策：模式体系设计 D9（侧栏不聚合 + 父条目中性计数徽标，含 ForkGroup 退役与两项独家能力处置）。组件：`packages/renderer/src/components/sidebar/SessionList.vue`（扁平列表 + 计数派生）、`packages/renderer/src/components/sidebar/session-item/SessionItemDisplay.vue`（行渲染）、`packages/renderer/src/components/sidebar/session-item/SessionItemContextMenu.vue`（行菜单）。

## §1 退役（testid 已删，源码零命中）

ForkGroup（当前会话的「本会话的分支」折叠区）已整体退役——子会话与 fork 分支都按**一般 session** 展示（不聚合）。

> **第三项能力（新 fork 分支入场高亮 `fresh`）的处置**：同批退役，属**已接受代价**——它只是聚合容器内的一次性入场提示（`FRESH_FADE_MS` + 定时清除），容器删除后不再有承载语义，非可独立消费的信号；因此 D9「两项独家能力」的清单指「可迁移的独立能力」，fresh 不在其中，其用例已随死元素删除并在 `packages/renderer/src/__tests__/panel/fast-fork-e2e-journeys.test.ts` 注释段说明。

| testid | 原所在组件 | 处置 |
|--------|-----------|------|
| `fork-group-*` 全族（`fork-group` / `fork-group-header` / `fork-group-item` 等，此前以 `[data-testid^="fork-group"]` 概括断言） | `ForkGroup.vue`（已删除） | 侧栏退役不聚合；回归断言改为**反向断言零命中**：`wrapper.find('[data-testid^="fork-group"]').exists() === false`（见 `packages/renderer/src/__tests__/sidebar/sidebar-session-bundle.test.ts` 的 fork-group 节与 `packages/renderer/src/__tests__/panel/fast-fork-e2e-journeys.test.ts`） |

**退役不丢能力**（两项独家能力处置，均不新增平行元素）：

- **分支未读角标** → **合流进通用行既有未读点**（不新增 testid）：`SessionItemDisplay.vue` 的 `unread` computed 现为 `isUnread(id) || unreadByBranch.has(id)`（两源合流）；清除仍在既有 select → `clearUnread` 通路同点清两源。语义折叠理由：两类未读都是「这里有没看的东西」，无需求区分。
- **分支软停止入口** → **迁入通用行菜单项**：运行中行的右键菜单新增「停止」（复用既有 **`chat.abort`**，两段确认沿用；**注**：全仓无 `session.abort` 帧，实施期修正见设计 v1.9；与既有硬杀 `forceQuit` 是两项不同能力）。

## §2 新增（现行 testid）

| testid | 所在组件 | 触发/可见条件 |
|--------|---------|--------------|
| `session-child-count` | SessionItemDisplay.vue | **父条目中性计数徽标**：`childCount > 0` 才渲染（子会话数按 `parentAgentSessionId` 分组纯内存派生，零新协议）；只读、描边 chip、**不用 accent**（accent 在本产品语义是「活跃/点睛」，且已被 `[AI]` 来源徽标占用）；`title` = `sidebar.sessionItem.childCount` |
| `session-stop-item` | SessionItemContextMenu.vue | 运行中 session 的行菜单「停止」项（软停止；与硬杀态 `session-force-quit-item` 并列且语义不同——abort vs forceQuit → dead） |
| `session-unread-dot` | SessionItemDisplay.vue（既有元素，**源已扩展**） | 后台完成未读 **或** fork 分支状态变更未读（两源合流，见 §1）；点开该行后消失（两源在同一清除点被清） |
| `context-assign-label` | SessionItemContextMenu.vue | 行菜单「移动到项目」分组标签行（demo `.ctx-label`；菜单打开即渲染，随 Portal 条件） |
| `context-assign-project-option` | SessionItemContextMenu.vue | 行菜单「移动到项目」分组项目行（当前归属项行首显 Check 勾标；与 ghost Popover 的 `assign-project-option` 是两个 surface，testid 分开命名避免双命中） |
| `folder-actions` | SessionList.vue | 目录组头操作区（+ 新建恒渲染 + 批量删除两段式确认；非确认态 hover 显隐 `opacity-0 group-hover/folder:opacity-100`，确认中常显） |

> **不变项**：`session-context-menu` / `session-view-parent-item` / `session-force-quit-item` / `session-icon` / `session-agent-badge` / `session-imported-fresh` / `sidebar-session-sub` / `mark-done-btn` / `quote-to-composer-btn` / `assign-project-btn` / `assign-project-option` / `folder-new-session-btn` / `folder-delete-btn` 语义与触发条件均未变。
>
> **与夹具的关系**：`SubagentPanel` / Agents tab 的 fixture 与本节无关；子会话在侧栏与父会话同屏由服务端 `projectId` 继承（`SessionManagerHandler.handleCreate`）保证，不是展示层虚拟归属。

## §3 相关文档

- 设计文档：[composer-task-tray.md](../design/composer-task-tray.md)（托盘内置四件与子会话入口）、[pi-launch-presets.md](../architecture/pi-launch-presets.md)（模式体系）与模式体系设计 D8/D9
- 会话列表组件测试：`packages/renderer/src/__tests__/sidebar/`（含 fork-group.test.ts 的反向断言）
- 托盘侧 counterpart testid 见 [01-chat-panel-composer.md §3.1](./01-chat-panel-composer.md)

## §W workflow 可视化 overlay（workflow-viz）——两层 tab 工作区

> 浮层信息架构 = 两层 tab：L1 四段（工作流 `workflow` / 定时任务 `scheduler` / 画布 `canvas` / 产物 `artifact`，段集 = `deriveOverlayTabSegments` 注册表派生）+ 唯一关闭钮；L2 每 L1 固定列表 tab（不可关：`wf:list` / `sch:list` / `cv:list` / `art:view`）+ 可关闭 run / 画布详情 tab（`run:<runId>` / `canvas:<canvasId>`）。L1/L2 tab 态单一事实源 = core workspace（`packages/core/src/domain/overlay/workspace.ts`，关闭与回退规则在 core `closeTab`）。入口 = 托盘 workflow 行 / scheduler 快捷卡 / 托盘画布行 / 画布创建自动唤起；plugin 内容与浏览器走独立内容位（不进 workflow 壳 L1 段集）。
>
> **组件测试**：overlay 壳与 L1/L2 接线 = `overlay/__tests__/workflow-viz-overlay-bundle.test.ts`；workflow 新域列表/详情/操作条 pane = `packages/renderer/src/components/panel/workflow-next/__tests__/workflow-next-panes.test.ts`；workflow-next store + WorkflowSetModelPopover = `packages/renderer/src/__tests__/stores/stores-pure-bundle.test.ts`；派生消费 = `src/__tests__/panel/workflow-viz-overlay-derivation.test.ts`；画布 store = `packages/renderer/src/stores/canvas.test.ts`；画布 testid 全量见 [testids-canvas.md](./testids-canvas.md)。

**testid 清单**（锚 = 组件 template / test-id 透传的 data-testid 属性）：

| 区域 | testid | 说明 |
|---|---|---|
| 壳根/面板 | `overlay-root` / `overlay-panel` | 浮层根（点遮罩关）与面板容器（role=dialog + 焦点陷阱） |
| L1 一级段 | `overlay-l1-bar` / `overlay-l1-tablist` / `overlay-l1-{workflow\|scheduler\|canvas\|artifact}` / `overlay-close` | 栏高 44px（--panel-head-h）；段钮（SegmentedControl md）role=tab + aria-selected + roving tabindex（方向键/Home/End 焦点随迁）；唯一关闭钮 = tab 兄弟独立按钮 28px（--ctl-h-sm） |
| L2 二级 tab | `overlay-l2-bar` / `overlay-l2-tablist` / `overlay-l2-tab-<key>` / `overlay-l2-tab-close-<key>` / `overlay-l2-tab-dot` | ItabStrip md 密度；key = 固定列表 `wf:list` / `sch:list` / `cv:list` / `art:view`，run 实例 `run:<runId>`，画布详情 `canvas:<canvasId>`；标题消歧 `resolveRunTabTitle` + 状态点（StatusDot tone）；固定列表 tab 无关闭钮，canvas 关闭走 renderer 包装 closedByUser 打标 |
| 视图容器 | `overlay-view-{workflow\|scheduler\|canvas\|artifact}` | 四视图 body（v-show 常驻 id 锚供 aria-controls；内容按 L1 v-if 挂卸，切走即卸载） |
| workflow 列表 pane | `wf-next-list` / `wf-next-list-{loading\|error\|empty}` / `wf-next-list-retry` / `wf-next-list-rows` / `wf-next-row-<runId>`（`data-status`）/ `wf-next-row-status` / `wf-next-row-elapsed` | `WorkflowNextRunList.vue`（`workflow-next`）：loading / error（带重试钮）/ empty / 行列表互斥；行 = StatusDot + workflowName + runId + 步数 + StatusPill + 耗时；行点击 `openRunTab` 开 core workspace 的 `run:<runId>` tab |
| workflow 详情 pane | `wf-next-detail` / `wf-next-detail-back` / `wf-next-detail-name` / `wf-next-detail-elapsed` / `wf-next-owner-alive` / `wf-next-interrupted-reason` / `wf-next-run-model-control` / `wf-next-run-model` / `wf-next-run-model-override` / `wf-next-detail-steps` / `wf-next-detail-view-mode` / `wf-next-detail-view-{dag\|list}` / `wf-next-detail-dag` / `wf-next-step-<stepIndex>` / `wf-next-detail-error` / `wf-next-detail-spill` / `wf-next-conv-pane` / `wf-next-conv-name` / `wf-next-conv-status` / `wf-next-conv-model` / `wf-next-conv-close` / `wf-next-conv-waiting` / `wf-next-conv-error` / `wf-next-conv-retry` | `WorkflowNextRunDetail.vue`：有激活 run tab 时挂载（非激活 run 不挂载）；facts 行展示 owner 活性/中断原因；头部模型控件 = `WorkflowRunModelControl.vue`（生效模型 + 思考等级 + override badge，testid `wf-next-run-model*`）；body = 段控 DAG/列表切换（`wf-next-detail-view-mode` + `viewModeOptionAttrs` 透传逐项 testid；**无静态蓝图的 run（`view.dag` 缺席 = scriptSource 缺失/方言解析失败/零调用点）段控整体隐藏恒列表**——不渲染伪可点 DAG 项）：dag 分支挂 `wf-next-detail-dag` 容器内 `<WorkflowNextDag>`（见下行）；list 分支步骤列表 `wf-next-step-<stepIndex>`；点 agent 实例小卡开右半屏对话流（`WorkflowStepConversationPane.vue`：复用 `useSubagentTabData` + `MessageStream`，effect/纯脚本节点不打开对话），`view.steps` 变化后 selectedStep 失配自动回落；`wf-next-interrupted-reason` / `wf-next-detail-error` / `wf-next-detail-spill` / 对话流 pane 按条件渲染 |
| workflow 详情 DAG 视图（静态蓝图 × 实例挂接） | `wf-next-dag` / `wf-next-dag-empty` / `wf-next-dag-toolbar` / `wf-next-dag-zoom-out` / `wf-next-dag-zoom-value` / `wf-next-dag-zoom-in` / `wf-next-dag-fit` / `wf-next-dag-svg` / `wf-next-dag-viewport` / `wf-next-dag-cluster-<phase>`（含 `-title-<phase>` / `-sub-<phase>`） / `wf-next-dag-node-<nodeId>`（`data-selected`；内层卡片 `g[data-state]` = pending\|skipped） / `wf-dag-instance-<stepIndex>`（`data-state` = 步骤状态） / `wf-dag-placeholder-<nodeId>` / `wf-next-dag-edge-<edgeId>`（`data-highlighted`；bus 族主边 = 主干横段，不带箭头） / `wf-next-dag-bus-neutral-<i>`（源竖总线 + 目标竖总线 + 源支段，随高亮变色） / `wf-next-dag-bus-target-<edgeId>-<i>`（目标支段，`marker-end` 箭头 + `data-to-target="true"`） / `wf-next-dag-bus-badge-<edgeId>` / `wf-next-dag-edge-label-<edgeId>` / `wf-next-dag-back-to-fit` / `wf-next-dag-hint` / `wf-next-dag-arrow-def` | `WorkflowNextDag.vue` + `dag/`（D-1 拓扑列式布局，动静结合）：静态蓝图 = `view.dag`（scriptSource 解析产物，runtime 投影冷读时算一次）；运行实例 = steps 经 `dispatchChain` 帧坐标精确挂接（tier0），老 run 无 dispatchChain 走 phase+名称 legacy 匹配；未命中坐标的实例落 `rt-L<行>-C<列>` 派生节点（永不丢弃）。`wf-next-dag-empty` = 零调用点蓝图居中摘要。工具条 = 缩小/百分比/放大/适应窗口；`-svg` 滚轮以光标为中心缩放（只在画布内 preventDefault）+ 空白区拖拽平移（`cursor-grabbing` 态 + `lostpointercapture` 兜底）；`-viewport` = transform 视口 g、fit/free 二态（接管出 `-back-to-fit`，fit 态出 `-hint`）；点击实例/有实例节点 = 选中该实例（再点取消）、点空白取消；选中沿静态边上/下游闭包高亮（bus 族的全部段——主干/两侧竖总线/源支段/目标支段——随族边一起变色） |
| workflow 操作条与模型控件 | `wf-next-action-bar` / `wf-next-owner-unknown` / `wf-next-op-<op>` / `wf-next-op-error` / `wf-next-op-setModel` | `WorkflowNextActionBar.vue`（stop/discard/resume，按钮由 `ops` 投影驱动，排除 setModel）+ `WorkflowRunModelControl.vue`（头行展示生效模型 + 思考等级 + override badge；`ops.setModel.allowed` 时渲染 `wf-next-op-setModel` 打开全局单例改模型浮卡，terminal 退回非交互 `wf-next-run-model`）；ownerAlive unknown 显 `wf-next-owner-unknown` 提示；失败显 `wf-next-op-error` |
| scheduler 段 | `scheduler-pane` / `scheduler-pane-title` + ViewHost 原语（`view-host` / `view-host-empty` / `gui-list-tree` / `gui-list-tree-action-*` / `gui-ansi-text` / `gui-action-bar-item-*` / `gui-stats-line`） | SchedulerPane：ListPageScaffold 标题壳 + ViewHost 承载插件树（empty=placeholder 空态占位；写命令经 scope sessionId 注入） |
| canvas 列表 | `canvas-list` / `canvas-list-{loading\|error\|empty\|retry\|rows\|title}` / `canvas-list-row-<canvasId>` / `canvas-list-row-phase` / `canvas-list-row-mustfix` | CanvasListPage：三态派生（仅 in-progress 算审查中）+ 待修复计数（归零不虚亮） |
| canvas 详情 | `canvas-detail` + CanvasPane 族（`canvas-pane` / `canvas-detail-tabs` / `canvas-detail-tab-{detail\|review\|export}` 等，全量见 testids-canvas.md） | CanvasDetailHost 直挂 CanvasPane（:key 重挂不保活） |
| 产物（artifact）段 | `wfvz-overlay-artifact-pane` / `artifact-renderer-slot` / `artifact-unavailable` / `artifact-no-renderer` / `artifact-anchor-strip` / `artifact-anchor-strip-<threadId>` / `artifact-comment-panel-slot` | `@taiji/ui/features/artifact` 的 `ArtifactPane`（`overlay-view-artifact` 内挂载；单固定 L2 tab `art:view`） |
| 浮层浏览器 | `wfvz-overlay` / `wfvz-overlay-panel` / `wfvz-overlay-header` / `wfvz-overlay-close` / `browser-overlay-title` / `browser-pane` / `browser-vp` / `browser-create-error` / `browser-error` | BrowserOverlay 挂 OverlayShell（与 workflow workspace 壳 `overlay-root` 互斥）；plugin 内容浮层锚 `wfvz-overlay-plugin-pane`（`WorkflowVizOverlayHost.vue`） |
**退役锚（零残留，B16 扫描把守）**：① 旧壳 header/L2 dock 族（`wfvz-overlay-{tabs,tab-runs,tab-scheduler,tab-canvas,slug,run-pill,elapsed,error-code,model-trigger,dag-pane,dag-loading,dag-fallback,dag-error-code,unmatched*}`）与旧 dock 面板族（`wf-viz-live-panel`、panel-tabs 三层 tab、抽屉族 `wf-viz-agent-drawer-*`）已随两层 tab 重构退役；② 旧 workflow DAG/列表/实例面板（`WorkflowListPage` 的 `workflow-list` / `workflow-list-row-<id>` 族、`workflow-instance-page` / `instance-run-pill` / `instance-header` 族、`workflow-dag-pane` / `workflow-dag-*` 族、`wfvz-canvas2` / `wfvz-cycle-*` 族、`run-detail` / `run-detail-tab-*` 族、`run-model-controls` / `model-trigger` 浮层模型控件族、`wf-viz-trace-table` / `wf-viz-event-stream` / `agent-pane` 族）已随 B6 workflow 切流删旧删除，现由 `wf-next-*` pane 族取代。浏览器 OverlayShell（`wfvz-overlay` / `wfvz-overlay-panel`）与 plugin 内容锚（`wfvz-overlay-plugin-pane`）仍在役，断言时按内容 kind 区分。

**坑位**：① workflow 列表四态、详情字段条件渲染与 ops 驱动操作条由 `workflow-next-panes.test.ts` 与 `workflow-viz-overlay-bundle.test.ts` 确定性承载，不再依赖 DAG / trace / 模型弹层旧锚。② 外部按名字或 runId 反查 run 走 `workflow-viz-overlay.ts` 的 `findRun`（数据源为 workflow-next store 的 `WorkflowRunView`，`openWorkflowVizOverlay` 最终落到 workspace run tab）。③ e2e 像素对比层不覆盖 overlay（视觉验证走 L4 截图与 demo 基准）。
