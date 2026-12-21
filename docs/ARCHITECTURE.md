# taiji 架构

> 本文件是**系统架构总览入口 + design 工作流入口索引**：进程拓扑、三层职责、数据流、核心约束的实质说明。逐点决策、迁移记录、子系统细节在 [`architecture/`](architecture/) 子文档中，链接见文末。（2026-09-13：根目录 ARCHITECTURE.md 速查版并入本文件，git 可追溯。）

## 一句话定位

基于 Electron + Vue 3 + Node.js Runtime 的 AI Agent 桌面工作台。引擎由 pi 提供，GUI 核心职责是「让用户高效给 agent 上下文、审查 agent 产出、介入 agent 行为」。完整定位见 [PRODUCT.md](PRODUCT.md) 与领域术语表 [CONTEXT.md](CONTEXT.md)。

## 进程架构

三个运行上下文 + 一个共享类型包，通过两层边界通信：

```
┌─────────────────────────────────────────────────────────────────┐
│  渲染进程（Electron renderer · Chromium · Vue 3）                 │
│  packages/renderer/                                          │
│  Pinia stores · @taiji/ui 组件 · event-bus · ws-client          │
└────────────┬────────────────────────────────┬───────────────────┘
             │ ① preload 桥接                │ ② WebSocket
             │   electronAPI（不走 ipcRenderer）│   JSON 协议
             ▼                                ▼
┌──────────────────────────────┐  ┌──────────────────────────────┐
│  主进程（Electron main · Node）│  │  Runtime 子进程（Node · spawn）│
│  apps/electron/main/           │  │  packages/runtime/        │
│  窗口管理 · runtime 生命周期   │──→│  transport → services → infra │
│  快捷键 · IPC/bridge gateway  │  │  → pi 子进程 RPC（主会话）      │
└──────────────────────────────┘  │  → subagent 引擎进程（④）       │
                                  └──────────────────────────────┘
                      │                          │
                      └──── @taiji/shared ───┘
                        协议类型（ClientMessage/ServerMessage/...）
                        三上下文共享，sibling npm package
```

- **① preload 边界**：渲染进程不直接用 `ipcRenderer`，通过 `window.electronAPI`（preload 注入）调主进程的 ipc/bridge/privileged handler。主进程是渲染进程访问原生能力（窗口、文件系统、Runtime spawn）的唯一通道。
- **② WebSocket 边界**：主进程用 `ELECTRON_RUN_AS_NODE=1` spawn Runtime 为独立 Node 进程，前端通过 WS 与之双向通信。ServerMessage 流式回推（pi 的 assistant 输出、工具调用、文件变更等）。Runtime 监听姿态：默认绑定 `127.0.0.1`（纯回环，唯一客户端 = 桌面 renderer）；远程访问开启后绑定 `0.0.0.0` 并在同一端口同源托管移动壳构建产物（手机浏览器接入，remote token 鉴权集合）。监听面切换是运行期热换绑：main 落盘 `remote-access.json` 后经回环控制连接发 `runtime.remoteAccess` 帧，runtime 在进程内 close→listen 换绑（已升级 WS 连接存活），ack（ok/bound/detail）为结果权威，不重启 runtime；关态只对非回环已认证连接 `close(1008)`，回环连接保留。`remoteTokenProvider` 双态恒装配（每次握手热读凭据文件），`--mobile-dist` 恒传、移动壳静态 handler 在场即建；spawn 期初始绑定面仍由 argv `--remote-access` 决定。术语与机制详见 [CONTEXT.md](CONTEXT.md)「远程访问」词条。
- **③ pi holder 与独立分发（升级解耦）**：main 以 `ELECTRON_RUN_AS_NODE=1` 派生长生命周期 `pi-holder` sidecar（不在 runtime 子树），pi 的 ppid = holder、stdin 写端归 holder；runtime 经 `<dataDir>/run/pi-holder.sock`（win32 named pipe）以 JSONL 帧收发，holder 只按 LF 透传 pi stdout 原字节、不解析 pi 协议。每实例 64MiB 字节环形缓冲 + paused 背压，接回从 checkpoint 重放恰好一次。生命线 = main 持 holder stdin 写端（EOF = main 不在）；兼容升级走渡口（`enter-ferry` 只经 stdin，新 main attach 身份比对 appVersion + piBinarySha256，ack FIFO 收尾），非兼容/平台无能力全量重启。pi 二进制不在 Electron bundle：经 `@zhushanwen/pi-binary-<platform>-<arch>` 下载到 `<dataDir>/runtime-cache/pi-<版本>/`，`find-pi-executable` packaged 链 = runtime-cache → PATH；安装器在线构建预下载 payload，离线/失败走首启引导。升级分档依据 manifest `compat`（契约 schema 包含判定）与 `piVersion`/`piAssets` 锚定。设计 SSOT = [docs/independent-update/](independent-update/)，决策 [ADR-0203](adr/decisions.md)。

- **④ subagent 引擎进程层**：托管态（runtime 存活）下引擎进程 spawn 权归 runtime（subagent control server），extension 经 control socket 发 `hello`/`engine_open` 并搬运 engine-protocol v1 帧；standalone（无 control env）由 extension local spawn——pi 引擎两层嵌套（subagent-core → `pi-subagent-cli` 引擎 CLI → pi 任务子进程）；zcode 引擎常驻 app-server 子进程（spawn env 覆写 `ZCODE_SESSION_DB_PATH`，会话库隔离 `<engineDataDir>/engines/zcode/session-db/`，不进 ZCode GUI 侧边栏）。设计见 [zcode-engine-appserver-resident.md](architecture/zcode-engine-appserver-resident.md) / [zcode-session-db-isolation.md](architecture/zcode-session-db-isolation.md)，结构导航见 [subagents 架构](extensions/subagents/architecture.md)。

**组合根与启动时序契约**：renderer 经 API Client（`renderer/src/api/`）统一门面访问两条通道，对组件屏蔽走哪条。启动时序必须显式守护：Main createWindow（先）→ runtimeManager.start()（后）→ renderer init → IPC `getRuntimeTargetSnapshot()` 拉取连接目标快照（null = runtime 未就绪，进 waiting-runtime 等待态，不连接）→ 快照到达（拉取/推送）→ connect WS（快照 port/token，auth 核对 runtimeId）→ 业务就绪。Runtime 重启经 `onRuntimePort` 推新快照触发重连（按目标比较裁决表消费，[ADR-0167](adr/decisions.md)）。

## 渲染进程（renderer）

Vue 3 + TypeScript + Pinia + Tailwind CSS v3 + @taiji/ui 组件库。设计系统为太极纯灰暗色（**视觉权威 [DESIGN.md](DESIGN.md)**；token 值真值 = [`../packages/renderer/src/style.css`](../packages/renderer/src/style.css)）。

现行形态是**多包拓扑**：平台无关内核 `packages/core`（headless，stores/domain/composables/transport）+ 跨端组件库 `packages/ui` + 桌面壳 `packages/renderer` + 移动壳 `packages/mobile-renderer`。分层铁律（单向依赖 / core 零 DOM / store 不互 import / 声明式路由表）与各层落点见 **[renderer-package-topology.md](architecture/renderer-package-topology.md)**（现行 SSOT）。

**Session 隔离**：所有涉及特定 session 的消息必须带 `sessionId`，前端三层隔离（store 分区 → 路由层分发 → 组件过滤）。详见 [CONTEXT.md](CONTEXT.md) 与 [ADR-0049](adr/decisions.md)。

## 主进程（main）

Electron 主进程，Node 环境。负责原生生命周期与跨进程编排。

| 模块 | 位置 | 职责 |
|------|------|------|
| 窗口管理 | `window/window-manager.ts` + `window-factory.ts` | 多 panel 窗口树、traffic light 安全区（[ADR-0017](adr/decisions.md)，已否谱系——现行 SSOT 见 [DESIGN.md §11](DESIGN.md)） |
| Runtime 监管 | `supervisor/runtime-supervisor.ts` | spawn/重启 Runtime 子进程、健康检查、端口发现 |
| 安全环境 | `supervisor/safe-env.ts` | 环境变量白名单过滤（[shared/constants.ts](../packages/shared/src/constants.ts) SSOT） |
| 快捷键 | `shortcuts/shortcut-registry.ts` | 全局/窗口快捷键 |
| IPC gateway | `gateway/ipc-handlers.ts` + `bridge-handlers.ts` + `privileged-handlers.ts` | 渲染进程请求的统一入口 |

## Runtime（子进程）

Node.js WebSocket 服务，三层架构（端口-适配器模式，[ADR 驱动](architecture/runtime-layering.md)）。与 pi 的唯一对接点。

| 层 | 位置 | 职责 | 铁律 |
|----|------|------|------|
| transport | `src/transport/` (21 file) | 路由 ClientMessage → service，管理 WS，广播 ServerMessage | 零业务逻辑 |
| services | `src/services/` (179 file) | 业务逻辑 + 定义 `ports/` 接口（config/session/pi-engine/model/installer/tree/workspace 七域） | **零 infra 直连**，经 ports 访问 |

> **workspace 域（2026-07-03 新增）**：`services/workspace/`（workspace-service 编排 + recent-workspaces-store LRU/去重/持久化）。pull-only RPC（`workspace.listRecent`，不做 broadcast），写入时机挂在 `session-lifecycle.create` + `message-dispatcher.sendPrompt`。详见 [ADR-0034](adr/decisions.md) / [ADR-0035](adr/decisions.md)。
| infra | `src/infra/` (50 file) | 外部系统连接器（pi RPC / npm / git / HTTP），实现 ports 接口 | 唯一与 pi/npm/git 打交道的位置 |

组合根 `index.ts` 构造 infra 实现 → 注入 services → 启动 server。依赖方向：`transport → services → ports ← infra`。

**详细设计**：
- [Runtime 三层架构设计](architecture/runtime-layering.md) — 为什么放弃四层、ports 依赖倒置原理
- Runtime 模块架构图（runtime-module-map.md，已删除，git 可追溯）— R9 后快照，各层内部模块 + 依赖铁律
- Runtime 迁移记录（runtime-migration-progress.md，已删除，git 可追溯）— R0–R9 执行（17 commit）

## 数据流模式

```
pi 子进程事件 → infra/pi/event-adapter(翻译) → ServerMessage(WS)
  → renderer ws-client(收字节) → event-bus(按 type 分发)
  → api/events.ts(第2层: 抽 payload.sessionId 路由, 无 sid 丢弃)
  → composables/features/(业务编排) → Pinia store 分区(Map<sessionId>)
  → Vue 响应式组件
```

**消息发送下行链（投递所有权内核，ADR-0074）**：composer 统一提交 `delivery.submit` RPC → runtime 受理组合点 `sessionService.sendMessage`（入口 touch + BeforeSend hook + 内核提交，hook 属受理阶段一次语义）→ 投递内核 FIFO（lane 判定 direct/steer/queued，受理回执 ≠ 送达）→ 出站交接（skill 注入 + prompt/steer）→ 送达回执（message_end 标记匹配）→ `session.delivery` 状态广播（队列区单一数据源）；滞留/断连由对账器（settled 边沿/watchdog 五触发点 + clear_queue 收回）自愈。

**跨 store 编排在 composable 层（实例）**：⌘K 全局搜索（`useSearch`）聚合 4 源——命令内存（core `command-registry`/`command-store`）+ 文件 WS（core `file-search` 缓存，未命中调 composer domain WS + 超时 race）+ session domain（WS）+ recents（localStorage）。实现位于 core `packages/core/src/domain/new-task-search/`（`search.ts`/`search-jump.ts`/`recents.ts`），2026-09-11 由 renderer 迁入。编排归 composable 非 domain（domain 严格只调 transport+pending，编排跨 store 违反铁律），见 [ADR-0028](adr/decisions.md)。

**workflow/subagent 运行态数据流（介质归位 [ADR-0094](adr/decisions.md)，record 单源 [ADR-0082](adr/decisions.md) D1）**：run 与 record 的运行态唯一事实写 = 事件流追加（run `<runId>.record.jsonl`——D1 由 `.events.jsonl` 更名、run 侧 state 快照已删，旧两件套不读不写；record `<sa-id>.events`）；主 session JSONL 每实体只写注册 + 终态两条 v2 小条目；manifest 是事件流 fold 的落盘汇总（不用重放事件流就能直接读）（可删可重建）。runtime 读请求只读内存派生视图——派生视图由「pi entry 游标 + 运行日志 tail」双增量源喂入（`packages/runtime/src/services/session/events-projection.ts`，同实体冲突 运行日志 胜出），旧格式会话走 v1 惰性兼容读。崩溃恢复统一「运行日志 重放 + 收编」（run 侧有注册无终局 → 幂等落 run-interrupted 转暂停态；record 侧有注册无终态 → 补追加终态事件）。

**历史查看读模型数据流（turn 边界索引 [ADR-0180](adr/decisions.md) 修订段）**：`session.history` 请求 → runtime session-history 按 turn 边界索引窗口读取——先 ensureFresh（size 变大从 `scannedOffset` 续扫 / stat 失配全量重建），再按 `history-index/turns.json` 的 `{entryId, byteOffset, byteLength}` 偏移读窗 + 实际边界 entryId 校验，读出字节进现有转换链（mapSessionEntries / 工具配对 / segments / 中断判定）出 Message。正常历史查看只有这一条数据路径：runtime 不等待或调用 pi 取得历史（索引缺失时本次请求完成首次边界扫描后返回），无后台全量重建、无完成通知与第二次精化合并；索引是只读派生数据（不含消息正文、永不回写 JSONL、可删可重建），落 session 存储树 `history-index/`（btw 线用线 sessionId 独立树）。

## 关键状态机

| 状态机 | 状态流 | 来源 |
|--------|--------|------|
| Session 生命周期 | `create → active/idle → compact → restore → delete`，扁平 `.jsonl` 持久化 | [CONTEXT.md](CONTEXT.md) |
| Generating | `isGenerating`（pi 处理中）+ `streamingMessage`（当前逐字输出），两者可能不同步 | [CONTEXT.md](CONTEXT.md)「Generating State」 |
| Message streaming | `message_start → text_delta×N → tool_execution_start/end → agent_end` | [STANDARDS.md](STANDARDS.md) §3.3 |
| NewTaskFlow | 8 态：`idle/landing/dir-popover/branch-popover/dir-dialog/branch-modal/completed/cancelled` | `useNewTaskFlow.ts` |
| Plugin 生命周期 | `UNLOADED → LOADING → ACTIVATING → ACTIVE → DEACTIVATING → UNLOADED`（+ CRASHED） | [CONTEXT.md](CONTEXT.md)「Plugin」词条 |
| 投递条目（delivery 内核） | `queued → in-flight → delivered/failed/cancelled`（每条目记 lane：direct/steer/queued）；delivered/cancelled 转判重 tombstone（轻量元数据，runtime 存活期）；受理 ≠ 送达两阶段，failed 可重试/撤销 | [ADR-0074](adr/decisions.md)（投递所有权内核） |
| Workflow run 生命周期 | 4 态 `created → running → settling → terminal`（lifecycle，dispatched 并入 running）+ `interrupted` 暂停态（崩溃收编 / terminate 被动失联进入，resume 流回 running——非终局）× outcome 五值 `done/failed/cancelled/time_limited/partially_succeeded`（仅 terminal 态产生、与 lifecycle 正交；interrupted 入 lifecycle 非 outcome；五值含 partially_succeeded——run 终局吸收成员交付、run 级终局优先于成员集合派生，[ADR-0159](adr/decisions.md)，口径对齐 CONTEXT.md），`RUN_MACHINE` 机器声明裁决（`@zhushanwen/state-machine`，[ADR-0152](adr/decisions.md)）、表外 fail-fast；record 事件流（`<runId>.record.jsonl`）为唯一事实源，主 session 每实体只写注册/终态两条 v2 条目（[ADR-0094](adr/decisions.md)、[ADR-0080](adr/decisions.md)、[ADR-0082](adr/decisions.md)） | `subagent-core/src/orchestration/run-events.ts`（[subagents/architecture.md](extensions/subagents/architecture.md) §4） |

**`close` 与 `archive` 语义不可互换**：`close` = 资源收尾（子代理 record 终态写点回收 worktree、释放写权，record 归已结束桶、消息仍可续聊，[ADR-0067](adr/decisions.md)）；`archive` = 物理搬移（session 主文件与旁挂、附件目录搬入归档目录并压缩，可恢复原位，[ADR-0153](adr/decisions.md)）。前者是会话生命周期动作，后者是存储层位置变更。

## 共享类型（shared）

`packages/shared/` 是独立 npm package，三上下文共享。

`message.ts`（ClientMessage/ServerMessage 协议）、`protocol.ts`、`session.ts`、`panel.ts`、`settings.ts`、`provider.ts`、`extension.ts`、`constants.ts`（`ENV_WHITELIST_PREFIXES` 等 SSOT）、`errors.ts`。依赖方向：`main/runtime/renderer → shared → 外部`，禁止反向。

## 共享状态机基建（state-machine）

`packages/state-machine`（npm `@zhushanwen/state-machine`，[ADR-0152](adr/decisions.md)）是「领域状态必须显式状态机」裁决的共享实现载体，与 shared 的分工 = shared 承载协议类型（无运行期实现），本包承载运行时机器机制：`defineStateMachine` 声明式工厂（词表 + 行式转移表 + guard + 动作引用 + 每实体错误策略）+ `transition` 纯函数内核 + `runTransition` 事务编排外壳 + `generateTableTests` 穷举单测生成。零运行时依赖；runtime / subagent-core / extension-protocol 经 workspace 依赖，pi 扩展侧（goal 等）经 npm 发布通道依赖（发布位次：基建包先行于依赖它的包进 npm）。存量五域状态机（workflow run / 画布节点 / plan / goal / permanent-session）与归档单元已迁移至本基建（领域登记见 [domain-model.md](domain-model.md)「状态机基建」节），新有状态领域一律声明即用。

## 核心架构约束

| # | 约束 | 来源 |
|---|------|------|
| 1 | emit 只传单个 payload 对象 | [AGENTS.md §关键规则](../AGENTS.md) |
| 2 | Session 隔离：消息必须带 sessionId，缺失则忽略 | ADR-0016 + 三层隔离机制 |
| 3 | pi 适配层不信任外部格式：infra/pi 是唯一适配点（防腐层） | [runtime-layering.md](architecture/runtime-layering.md) |
| 4 | 数据目录隔离：`~/.taiji/` 与 `~/.pi/agent/` 完全隔离 | [ADR-0009](adr/decisions.md) |
| 5 | 路径白名单动态化：禁止硬编码 `~/.taiji`，从 `getConfigDir()` 推导 | 安全规则 |
| 6 | Runtime services 零 infra 直连，经 ports 接口 | runtime 三层铁律 |
| 7 | Runtime broadcast 时序竞争：session 级 broadcast 若在 session 建立/激活流程内部发出，会早于 renderer 订阅而丢失——renderer 切换/创建 session 后需立即消费的 session 级状态**必须主动拉取**（`session.getCommands` RPC），不可依赖 broadcast 到达 | [AGENTS.md](../AGENTS.md)「架构约定」 |
| 8 | 错误统一走 `chatStore.markSessionError(sid, err)` 单一入口：重置 isGenerating + streamingMessage，错误作为 assistant 消息插入聊天流（非顶部 banner） | [AGENTS.md](../AGENTS.md) 关键规则 #3 |

完整规则见 [AGENTS.md](../AGENTS.md)「关键规则」「架构约定」章节。

## 详细设计文档

- [跨进程架构决策记录](architecture/design.md) — D1–D9 决策与理由（双通道/启动时序/API Client/双维度模型/横切归宿；迁移路线已删，git 可追溯）
- [领域术语表](CONTEXT.md) — Session/Panel/Runtime + v3 UI 结构术语

## 视觉与交互层

- **[DESIGN.md](DESIGN.md) — 视觉设计权威**（v6 范式 + token 登记对照 + traffic light 布局；值真值 = [`../packages/renderer/src/style.css`](../packages/renderer/src/style.css)）
- [v3 能力设计 spec](architecture/v3-specs/README.md) — v6 无对应物的功能/跨区联动设计 SSOT（quota/flow/ask-user/fast-*）
- 视觉/交互决策（ADR-0019–0023，现行状态与已否注记见 [adr/decisions.md](adr/decisions.md)）

## 架构决策（ADR）

全部现行决策与已否谱系整合在单份 [adr/decisions.md](adr/decisions.md)（2026-09-15 收尾）：编号沿用原 ADR 编号，按进程与外部依赖 / 通信与协议 / 状态管理范式 / 包拓扑与分层 / 可靠性与看护 / 前端交互结构分组；已否决策在文末「已否谱系」一行注记，防重新发现旧坑。

## 子系统架构

- [内置插件开发指南](plugins/built-in-plugin-guide.md) — plugin 系统使用指南（trusted Worker / sandbox fork 双轨）；架构与协议权威见 [renderer-package-topology.md](architecture/renderer-package-topology.md) §4 与 [extension-gui-protocol.md](architecture/extension-gui-protocol.md)
- [Subagent 子系统](extensions/subagents/architecture.md) — 5 类包拓扑（subagent-workflow extension / subagent-core / subagent-engine-sdk / pi-subagent-cli / zcode-subagent-cli）+ engine-protocol v1（NDJSON stdio，引擎外移独立 CLI 包）
- [workflow 域终态设计](architecture/workflow-domain-redesign.md) — workflow run 模型 / 状态机（status 五值）/ 7 类事件 / 操作面（stop · discard · resume · setModel）/ 归属与回放
- [workflow 域重做分批实施计划](architecture/workflow-domain-rollout-plan.md) — 批次串行 + 批内分组并行 + 批前审阅的实施方案
- **文件树子系统**（FileService + fileTreeStore）— 三层架构（[ADR-0027](adr/decisions.md)）+ 懒加载（[ADR-0026](adr/decisions.md)）。runtime FileService 编排（cwd 守门/越界校验/ignore 双模式）→ 前端 fileTreeStore（D-021 per-session 4 facet + setNodeState 原子入口）→ FileView/FileTreeRow 渲染 + DetailPane 预览（禁 v-html）。工程约束见 [constraints.json](constraints.json) `[from: 2026-06-28-sidebar-project-file-tree §子系统]`

## 演进 / 调研 / 历史

- 重构迁移计划 — 2026-06 重构期 5 阶段路线（已删除，git 可追溯） · 术语对齐 R1–R5 已落地进代码，术语以 [architecture/context.md](architecture/context.md) 为准（原 terminology.md 已删除，git 可追溯）
- 架构调研与历史归档目录已删除（2026-09-13，归档即删除策略）——被整体取代的设计文档直接删，git 可追溯

---

**目录组织规范**：见 [architecture/README.md](architecture/README.md)。**docs 总索引**：见 [README.md](README.md)。