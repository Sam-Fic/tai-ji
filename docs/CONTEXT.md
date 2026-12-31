# taiji 领域术语表（统一语言）

> **关系模型 SSOT**：Project – Session 直接关联（跨目录逻辑分组，cwd 仅展示聚合）见
> [project-session-model.md](project-session-model.md)（D14 语义修正，2026-08-04）。
>
> 2026-09-13：根目录 CONTEXT.md（design workflow 精简统一语言）合并进本文件——isActive / Task / 新建任务词条来自该版，其余过时词条（旧 Session 路径、Human Confirm、streamingMessage 现行态）按本文件既有词条为准。

## 核心概念

### Session
一个与 pi 引擎的对话实例。taiji 不存在脱离 pi 的纯本地 session。每个 session 始终绑定一个 pi 进程（活跃时可实时通信，休眠时从 `.jsonl` 文件恢复历史）。持久化在 `<dataDir>/agent/sessions/<encodeCwd>/` 下（pi 按 cwd 自动分子目录，文件名形态 `<ISO时间戳>_<uuid>.jsonl`；路径唯一来源 `packages/shared/src/paths.ts` 的 `getPiSessionsDir`，dev 实例 dataDir 可为 `~/.taiji-dev/instances/<worktree>/`）。

**归属**：session 创建时归属当前 activeProject（`projectId`，与 cwd 无关；无值 = 未归类，展示层归入默认项目）。持久化在 `<sessionFile>.project.json` sidecar。详见 [project-session-model.md](project-session-model.md)。

**生命周期**: create → active/idle → compact → restore → delete

### Panel
Session 的视口。每个 Panel 最多绑定一个 Session，每个 Session 同一时刻全局只能绑定到一个 Panel（跨窗口唯一）。空 Panel（sessionId=null）等待用户选择或创建 session。

**代码映射**: 已统一为 `Panel` / `PanelLeaf` / `PanelTree`（2026-06 完成 Pane→Panel 重命名，见 terminology R2）

### Task（任务）
**「任务」是「会话」的产品化措辞，1:1 同义。** 对用户暴露的概念叫"任务"（更贴近工作意图），系统/代码层统一叫"session"。不存在"一个任务跨多 session"的聚合实体。

### isActive（执行态 SSOT）
用户视角的「session 在忙」信号。定义：`isGenerating ∨ pendingSend`。UI 层（圆点/状态点/Composer/Panel 检查）统一消费此信号，不直接用 isGenerating。isCompacting 是独立互斥态（compact 期间不可 steer/abort），不合并进 isActive，但 deriveStatus 第 4 参数 isCompacting=true 时也返回 running（视觉态属 running）。实现：`packages/core/src/domain/chat/derive-status.ts`。

### 新建任务（New Task Flow）
用户从「无活跃会话」进入「准备开聊」的业务动作。终点是 session 发出第一条消息。用户流程 5 步：落地空态 → 选目录 popover → 选分支 popover → 系统原生目录选择器 → 创建分支 modal；对应状态机 8 态（`idle/landing/dir-popover/branch-popover/dir-dialog/branch-modal/completed/cancelled`，`useNewTaskFlow.ts`）。**directory / branch** 是 session 的元信息，非任务本体，显示为 composer 顶部 chip，可随时改。

### 模式（Mode）
**启动预设（launch preset）的用户可见名**：一组 pi 启动参数（工具范围 + 扩展范围 + 提示词配置）的命名集合，用户可创建/编辑/删除，内置四项（全工具 / Orchestrator / 只读 / 调度）。**代码与协议保留 `preset` 标识**（RPC `preset.*`、类型 `PiLaunchPreset`、**会话绑定字段 `SessionSummary.launchPresetId`**、sidecar `<sessionFile>.preset.json`）——改名只落在用户可见文案层（设置页菜单、landing chip、命令面板、chip tooltip）。

**锁定语义 = 锁模式 id，不锁模式定义**：模式 id 在会话创建时确定、生命周期内不可更换（无任何 UI 路径可切）；模式定义（提示词文本 / 工具范围 / 扩展范围）以设置页为唯一可信源（活定义），用户编辑后该模式的全部会话（含已建）在**下次进程启动**（restore / fork / respawn）采用新定义。会话 = 对模式 id 的引用，不是创建时快照。

**可见性**：landing 首行第三 chip（可选，三档退化：模式名 → 短名 → 纯图标）+ 对话态 `#meta-row` 只读 chip（**仅非默认模式渲染**，判据 `launchPresetId !== (defaultPresetId || 'builtin:full')`——**用 `||` 不用 `??`**：store 未加载时 `defaultPresetId === ''`，`??` 会让空串穿透，把任意会话误判为非默认）+ 非默认模式在消息流顶部一条派生**模式声明行**（零新 entry 类型，不进 transcript、不进 LLM 上下文）。

### 模式提示词（Mode Prompt）
模式的可选提示词配置（`PiLaunchPreset.prompt`）：`replace` 段顶掉 pi 核心系统提示词、`append` 段追加在 pi 基础之后，两段各自启用；**单段与两段合计均 ≤ 16000 字符**。校验双语义：写路（保存 / 导入）整条拒绝、读路（磁盘加载）段级折叠（超限优先丢 `append`）。注入通道 = pi 原生两条 argv（`--system-prompt` / `--append-system-prompt`），**不新增 env、扩展零改动**；替换优先级 = **模式 > 全局 > pi 默认**。链序与 `\n` 前缀构造性区分（构造性 = 由结构本身保证、无需额外验证；防 pi 把文案当文件路径）见 [pi-launch-presets.md §2.6](architecture/pi-launch-presets.md)。

### 调度模式（Session Dispatch Mode）
内置模式 `builtin:session-dispatch`（显示序第 4）：主 agent 只做拆解与派发、执行由独立会话完成。工具范围 = `allowlist`（`read/grep/find/ls` + 六个 session 管理工具 + `ask_user/todo`），扩展范围 = `denylist` 屏蔽 `@zhushanwen/pi-subagent-workflow`（派发不经 subagent，直接开会话），提示词配置 = 预置可编辑 `append` 纪律文案。子会话经 `create_managed_session` 创建，**服务端继承父会话 projectId**（不新增工具参数），在侧栏命名 project 视图与父会话同屏。

### no-ask／全托管模式

用户经 `/no-ask on|off` 进入/退出的托管形态（[ADR-0215](adr/decisions.md)）：进入后 agent 不向人提问——ask-user 类拦截点返回固定文案（单源 `NO_ASK_INTERCEPT_TEXT`）由 agent 自决推进，permission 审批出口自动 approve（四档），plan 评审自动批准，canvas / `delete_session` / `schedule` 入口拦截。**生效谓词**单源 = `deriveNoAskEffective`（goal status `active` 且 noAsk 显式 true；goal 转 paused/blocked/终态托管自动熄灭，字段缺席按未托管）。**激活态两源**（slot 与 env 不共存于同一进程，统一入口 `isNoAskActive()`，禁自读 slot/env）：主进程 = goal 扩展安装的 slot（闭包读内存态）；孙进程 = goal 不加载（slot 恒缺席），spawn 时刻 env 快照 `TAIJI_AGENT_NO_ASK` 携带派发时刻激活值（仅 `TAIJI_AGENT_SUBAGENT=1` 进程读，快照不回写）。**必停清单**：全托管构成 Git 授权但九条 git 破坏类仍不允许（`NO_ASK_DENY_RULES`：reset --hard / checkout·restore·switch 丢改动 / clean -f / 删分支 / 删 worktree / update-ref 删改 ref / 别名定义通道，permission 闸门与 goal 注入段单源派生），确需用户输入或触清单时说明后停止。_Avoid_：绕过 `isNoAskActive()` 直读 slot/env；「免打扰模式」混称。

**代码映射**: `packages/extension-protocol/src/extensions/no-ask.ts`（谓词 + 拦截文案 + 必停登记表）+ `no-ask-git.ts`（git 命令归一化判定）；孙进程快照经 subagent 协议 `ctx.noAsk` 上 wire（pi 引擎 buildChildEnv 写键，zcode 引擎不消费该键 = 声明的 fail-safe 缺省档）。

### 通知债权（claim / lifetime / notifyId）

跨会话完成通知的判据模型（[ADR-0087](adr/decisions.md) / [ADR-0214](adr/decisions.md)）：一笔债权 = 发起 session 一次「等待目标会话结果」的请求（任意顶层会话（侧栏会话）可发起，含用户创建的会话），携带唯一 `notifyId`（幂等键，`sm-` 前缀形态）；请求被消费的回合结束时关闭债权并经 B-ledger 通知一次，无债权的完成一律静默。两种记录：**claim**（随单笔请求生灭——create+prompt / send 成功产生，settle 兑现 / exit·deleted 终结 / 发起方 abort 抹除）与 **lifetime**（随 session 生灭——create 时 runtime 自动 arm，非 respawn 链终局死亡时发声，携带 runtime 生成的 `lifetimeNotifyId`，与 claim 键独立杜绝撞幂等键）。claim 状态机 = `armed → injected → fulfilled → 删除`，吸收/终态 `orphaned` / `aborted`；唯一键 `(parentSessionId, notifyId)`（parentSessionId = 发起方，取路由上下文），重复 arm 拒绝。**不变量**：债权只在 session-manager 通道产生与消灭，UI 续聊/插话、scheduler、孙会话回流一律不触碰（「插话仍通知」「只通知第一次」均由不变量推导，无需特判 flag）。

**代码映射**: `packages/runtime/src/services/session/notify-claims.ts`（ClaimLedger 纯状态机）。

### watch 桥

session-manager extension 与 taiji runtime 之间的长挂应答事件通道（[ADR-0087](adr/decisions.md)）：extension 以 `{action:'watch', params:{notifyId}}` **单键寻址** fire-and-forget 挂起 select（不传 timeout，前提 = marker select 长挂语义探针实测），runtime 按（调用方 parentSid, notifyId）反查 claim 后 deferred respond——查无 fail-closed 立即 'cancelled'、已兑现 catch-up 快照、未兑现挂等、已终结回终结 reason；每 claim 单 watch 槽新覆盖旧（被覆盖的旧 watch 悬置为已知无害）。respond payload 回带 `sessionId` + `deathSeq`/`settleSeq`/`fulfills N`/`exitCode`/`stderrTail`/`sessionFilePath`，extension 据此 unregister + `recordManagedNotify` → `port.deliver`（id=notifyId，managed-session-notify 外部通道逐条；两例外：cancelled·orphaned 静默、死亡新闻槽 (sessionId, deathSeq) 去重）。它把「生命周期观测者在 runtime、注册者在父 pi 进程内」的跨进程缝桥起来，是 managed session 纳入 pending-notifications 注册范围与 delivery-port 送达面的唯一事件通路（投递通道形态见 [统一投递](#统一投递unified-delivery-v3)）。与 [Marker RPC](#marker-rpcselectmarker-通道原语2026-09-14) 的区别 = 挂起等待状态迁移，而非即问即答。

### pending type 'session'

`pending_notifications` 查询范围的注册类型之一：managed session 债权在挂期间以三键 `{id: notifyId, type: 'session', name}` 注册（P4 既有 emit 契约零改动；lifetime 同类——每子会话 1 条 register，随终局死亡 unregister，写侧每 session 共 2 行 entry）。词表真身 = `extensions/universal/notify/src/state.ts`（`PendingType` 扩值 + `normalizePendingType` 放行，否则写侧归一成 'workflow' 展示错标）；`reconcile-sweep` 按 raw type 分流时对 `session` 跳过（不入 workflow run-state 判据，防误销活跃 claim）；注销 reason 经 `mapReasonToStatus` 族映射（stopped→aborted、exited/deleted/orphaned→cancelled），**不扩共享词表**——精确状态由通知正文与 `get_session_status` 承载。消费方 `countActiveFromEntries()` 不传 type 过滤，managed session 计入活跃集 = 有意为之（goal continuation 检查在子会话未收尾时不误判「已干完」）。

**代码映射**: `extensions/universal/notify/src/state.ts`（词表）；`packages/extension-protocol/src/pending-entries.ts`（族映射）；`packages/subagent-core/src/execution/round-supervisor/reconcile-sweep.ts`（skip 分支）。

### Session 切入链
用户在侧栏点选一个 session 后，前端按固定顺序执行的 13 步动作序列：`cancelActiveFlow → switchSession RPC → setActiveId → clearUnread → ensureStreamSubscription → touchRecency → syncSessionToPanel → navigation.push → getHistory（hydrate/reconcile）→ preloadFileTree → touchRecency(panel 绑定 session) → evictLru → refreshLiveState`。其中步 9 的 getHistory 已不串行等待：selectSession 在步 2 switchSession **之前并行发出**（索引窗口读取不依赖 pi 执行进程——turn-boundary-index 终态，session-history 按 `history-index/turns.json` 索引直接读窗、索引缺失时本次请求完成首次边界扫描后返回，无后台补齐与第二次精化；session-cold-switch-perf §3.3-4 最小切口的并行发出结构保留），链内步 9 仅 await 同一 promise——两种到达顺序收敛到同一终态；switchSession 失败时后续步骤全部短路（现状失败语义），并行发出的 getHistory 不受短路影响、reply 独立写入 store。

**代码映射**（renderer-deepening D3/D4，2026-09-03 u5.1/u5.2 落地）：链的唯一载体 = `packages/core/src/domain/session/use-session.ts` 的 `selectSession`（13 步顺序有接口级断言，改时序只改这一处）；跨域步骤（取消新建任务流 / 清未读 / 流订阅 / chat LRU / 文件树预加载）经 `SessionEntryPort` 端口束注入（全成员可选、缺省 no-op），桌面壳 `useSidebar.selectSession` 为一行代理 + 端口接线（原 `useSidebarNew` 已于 2026-08-31 改名回 `useSidebar`、旧链路删除——chat-stream-perf §3.3 D-D3；现桌面壳编排 = `packages/renderer/src/composables/features/sidebar/useSidebar.ts`），headless 未接线环境零新增步骤执行完整链；移动壳已接线 sessionEntry（remote-use D2，`packages/mobile-renderer/src/shell/app-runtime.ts`）。时序采 panel-first（panel/导航先于历史回填，链尾两步保护 panel 绑定 session 不被 LRU 驱逐——[lru-panel-exempt-fix]）；「订阅先于 panel 载入」前提（C-W3-4，2026-07-29 handoff 回复丢失事故）由链本体步 5→7 顺序保证，不再依赖注释跨文件同步。

### 导入源（Import Source）
session 导入统一入口的多 coding-agent 抽象：一个导入源负责「定位外部会话 → 校验 → 转换为合法 pi session JSONL」，实现 runtime 的 SessionImportSource SPI（`listCandidates` + `prepareImport`）；公共编排（互斥/去重/原子落盘/sidecar）由 ImportService 统一承担，导入完成广播由 handler 层在 reply 后发出。现役源：pi（外部 pi JSONL 原样复制）、zcode（宿主 SQLite 库转换）。导入产物落太极 sessions 目录后完全复用现有会话消费链（渲染/续聊/搜索），导入后续聊由 pi 引擎接管。**幂等键 = 产物 header.id**；**文件名不变量**：文件名剥 `.jsonl` 后最后 `_` 尾段 === header.id（源 id 含 `_` 须归一化）。扩展指南（新增源的步骤清单与不变量全集）：[docs/architecture/session-import-sources.md](architecture/session-import-sources.md)。

### 消息派生视图（Message Projection）
源 coding-agent 对单条消息「给谁看」的裁决，与 `role` 是**两个正交维度**：`role` 只表达角色（user/assistant），不表达这条消息是真人输入还是运行时注入。zcode 用四字段（`semantics` / `visibility` / `source` / `synthetic`）联合判定出六种派生视图策略（`realUserInput` / `visibleAssistant` / `compactSummary` / `providerContextOnly` / `hiddenSynthetic` / `timelineOnly`），导入转换器按策略映射到 pi entry 类型。**教训**：只按 `role` 分派会让源系统的合成消息（提醒/通知/引用回放）冒充用户消息——zcode 全库 user 消息 67% 是合成。完整判据与闭集枚举：[session-import-sources.md §6.1](architecture/session-import-sources.md)。

### 消息撤回（Message Revoke）
撤回 = 把一条已发出的 user 消息（连同其引发的回复与派生）从模型上下文移出，原文回草稿。机制 = pi `navigateTree` **树内回退**（被撤内容移出活跃路径，非删除——session 文件保留完整历史），LabelEntry（label `taiji:revoked`）落文件尾 = 持久化锚（重启/空闲回收后回退不复活）。**派生侧口径二分准则**：未来状态随树回退（plan/todo/goal/scheduler/模型绑定——经 session_tree 重建或失效信号重建），已发生事实照实保留（subagent/workflow run 记录、usage 消耗）。撤回 ≠ 抹除：tee 日志、provider 侧已收请求、工具副作用均如实保留，UI 按此表述。机制裁决与重审触发：[decisions.md ADR-0076](adr/decisions.md)。

### 会话读取基座（session-core / zcode-session-source）
session「发现 → 读取 → 归一化 → 序列化」的零依赖共享实现，两层：`packages/session-core/`（canonical 原语——`NormalizedSession` 归一化模型 `{header, entries, degradations}`、JSONL parse/serialize、首行读取、session/zcode sa-id 工具）与 `packages/zcode-session-source/`（zcode 宿主 SQLite 库只读访问层——sqlite 驱动双形态适配、**四级恢复阶梯**（L1 直开 → L2 immutable 逃逸 → L3 快照 → L4 SqliteUnreadableError）、transcript 转换）。两个消费方：`@zhushanwen/pi-session`（session_read 的 zcode 读链，经 `@zhushanwen/session-core/port` 端口）与 runtime zcode 导入源——同一套实现，禁止各自复制副本。`degradations` 承载无法保真的内容（显式登记，禁止伪造）；sa-id → zcode 会话的路由经 manifest/entry 锚双键（`engine: 'zcode'` + sessionRef）判别，db 路径白名单闸放行。

### Agent Runtime
taiji 的后端服务进程（Node.js）。职责：托管 pi 子进程的生命周期、协议翻译（pi stdin/stdout JSON RPC ↔ WebSocket）、session CRUD、配置持久化（provider/skill/agent）、model 查询。是 taiji 唯一的后端，所有业务逻辑和数据持久化都在这里。前端不直接和 pi 通信，前端不做业务决策。

**对应目录**: `packages/runtime/`（2026-06 完成 sidecar→runtime 重命名，见 terminology R1）

**内部分层**（单进程，transport / services / infra 三层，`packages/runtime/src/` 实际目录）:

```
Agent Runtime（一个 Node.js 进程）
├── transport/   WS 消息侧：server.ts 入口 + 按域拆分的 message handler
│                （session/config/extension/plugin/git/file/terminal/... 各一）
│                + message-broker（统一广播）。只做连接管理与消息路由，不含业务逻辑。
├── services/    业务服务：session/（生命周期、历史、compaction、restore、fork）、
│                config-service、model-service、plugin-service/、extension-service、
│                model-capability、git/、terminal/、quota/ 等；跨服务接口契约
│                在 interfaces.ts，pi 引擎接口唯一权威在 services/ports/pi-engine.ts。
└── infra/       基础设施与外部系统适配：pi/（rpc-client、process-manager、
                 event-adapter、message-converter、session-store 等 pi 协议适配族）、
                 subagent-control/、git、fs、spawn-env、watchdog 等。
```

设计原则：变化隔离——pi 升级改 infra/pi，业务能力改 services，WS 契约改 transport，不同速率的变化不交叉。

**内部模块与现行落点**:

| 模块 | 职责 | 对外接口 |
|------|------|----------|
| Transport (`transport/server.ts`) | WS 连接管理 + 消息分发 | 无（内部消费 Service） |
| SessionService (`services/session/session-service.ts`) | Session 生命周期、历史、compaction、restore | `ISessionService` |
| ConfigService (`services/config-service.ts`) | Provider/Skill/Agent CRUD 编排 | `IConfigService` |
| ModelService (`services/model-service.ts`) | 模型聚合 + API 发现 | `IModelService` |
| RpcClient (`infra/pi/rpc-client.ts`) | pi 子进程通信（JSON-RPC） | 实现 `IPiEngine`（`IRpcClient` 为兼容别名） |
| EventAdapter (`infra/pi/event-adapter.ts`) | pi 事件 → ServerMessage 翻译 | `IEventAdapter` |
| ProcessManager (`infra/pi/process-manager.ts`) | pi 进程 spawn/kill/lookup | 实现 `IProcessManager` |
| MessageConverter (`infra/pi/message-converter.ts`) | pi 历史格式 → 前端 Message[] | 纯函数 |
| MessageBroker (`transport/message-broker.ts`) | 统一 WS 广播 | `IMessageBroker` |


**依赖方向**: Transport → Service → ports → infra。Service 经 `services/ports/` 定义的 port 接口消费 pi 能力（`IPiEngine` / `IProcessManager` 由 `infra/pi/rpc-client.ts` + `process-manager.ts` 实现，收敛于 D24），不直接碰 pi 协议；Transport 不包含业务逻辑。

### IPC 通道名 SSOT（ipc-channels.ts）

preload 与 main 两侧全部 Electron IPC 通道名的唯一常量登记处（`packages/shared/src/ipc-channels.ts`，payload 类型伴生 `ipc-payloads.ts`）；renderer 经 preload `electronAPI` 方法间接消费，不持通道名。_Avoid_：通道名内联字面量 / preload 本地副本。

### 原子写助手（atomicWriteJsonFile）

main 侧 JSON 落盘的单一实现（`apps/electron/main/utils/atomic-write-json.ts`：同目录 tmp（pid+seq 命名）+ rename + 失败清理 + 可选 fsync/mode 档），各 JSON 写方 import 使用，禁止保留本地副本。_Avoid_：手搓 tmp+rename / 裸 writeFileSync 直写主文件。

### 语义吸收层（pi-boundary-reliability，2026-08-28）

taiji 与 pi 之间对 pi 私有语义的统一适配层（[ADR-0064](../adr/decisions.md)）：对 pi 语义的推断与跨边界承诺只在边界一次吸收，域内只剩确定性；EventAdapter 只适配传输格式，语义适配归本层，散布在各处的本地推断即「影子推断」。四支柱（能力注册表 / 生效回执 / 确认式送达 / 漂移检查）的权威词条落 [extensions glossary 的 pi 边界可靠性段](../extensions/glossary.md)，设计全文见 [docs/architecture/pi-boundary-reliability.md](../architecture/pi-boundary-reliability.md)。

### Subagent

> **术语演进（2026-09）**：旧「树形引擎 / TaskNode / TaskTree」词条随树形引擎退役消亡（旧实现 = subagent-workflow 单包三层，已迁 `packages/subagent-core` + 引擎协议化，历史见 [subagents/architecture.md §7](../extensions/subagents/architecture.md)）。本词条描述现行体系。

taiji subagent 体系的子任务执行单元：由引擎进程派生子进程（pi 引擎 spawn pi 子进程；zcode 引擎走 app-server RPC）执行子任务，宿主与引擎经 engine-protocol v1（NDJSON stdio）通信。体系由 5 类包协作：shell（`extensions/universal/subagent-workflow`）→ host core（`packages/subagent-core`）→ engine（`packages/pi-subagent-cli` / `packages/zcode-subagent-cli`）→ contract（`packages/subagent-engine-sdk`）。结构导航 SSOT：[docs/extensions/subagents/architecture.md](../extensions/subagents/architecture.md)。

### review-fix-loop 状态机 severity 词表

review-fix-loop workflow（`packages/subagent-core/workflows/review-fix-loop.js`，审查-修复循环）问题清单状态机中 issue 条目 `severity` 字段的四值词表：`critical | major | minor | unknown`。前三值 = 聚合 must-fix 条目的裁决等级（normalizeSeverity 单点归一，畸形值回退 major）；`unknown` = 对账通道无 severity 数据的诚实缺省——reviewer 的 reconciliation 只报 prev_id 不带等级，对账新建条目写 major 会伪造裁决，消费侧按「无等级数据」承接（注入段 `[unknown]` 显示、终态汇总 `|| "unknown"`），不参与 critical/major/minor 的等级比较。词表登记处：`packages/subagent-core/workflows/review-fix-loop-utils.cjs`（reconcileIssues 注释块）。

### 问题清单（issue ledger）

review-fix-loop workflow 跨回合追踪审查问题的条目表（`state.issues`，键 = 清单键）：条目状态机 open → fix-attempted → fixed/regressed →（deferred/disputed），附 fixAttempts / openStreak / history 字段。_Avoid_：「issues 表」「追踪表」混用。

### 延续条目（carry-over entry）

R2+ 聚合重报命中问题清单已追踪条目的形态：title 缺失侧从本回合重报回填、severity 采信本回合标注（f5c7f1506 定名并实装，[ADR-0138](adr/decisions.md)）。_Avoid_：「重报条目」；英文 carry-forward（commit message）与 carryover（函数名 inheritCarryoverFields）并存，新文统一 carryover。

### dormant 条目

聚合裁决降级（downgraded/unverified）暂存的问题条目（`state.dormant`）：恒为 pending 单形态（已复活条目在复活点迁出，[ADR-0139](adr/decisions.md)），不占修复队列，经活跃重报复活。

### 身份对齐三级（L1/L2/L3）

跨回合表格号不稳定下的条目同一性判定：L1 编号+标题双核、L2 归一标题唯一命中、L3 占号避让（`review-fix-loop-utils.cjs` resolveIssueIdentity）。_Avoid_：「编号对齐」「标题匹配」单称。

### Group / 组追加聚合（group）

2+ 独立任务并行派发、结果合并为一份产物 + 单条组通知的编排形态。唯一通道 = `subagent_start` 的 `group` 参数（≤35 字符，`[A-Za-z0-9._-]`）：同 `group` 值的多次 start 追加到同一组（首次使用即建组，`GROUP_MAX_MEMBERS` 20 超限派发前 throw），全部成员落定即自动交付——产物文件（成员节按行范围索引、全文不截断）+ 组通知（`collectKey = group:<groupId>`，collect_results 可按组 id 批量收取；组成员零成员级通知）。再追加成员或续聊成员产生下一次交付（模型可继续追加，无需 seal）；任一成员失败或被取消组仍交付（该成员以 error 节呈现）；崩溃恢复经 `session_start` 对账一次（不重不漏）。组只含 tool 来源（workflow 域调用方不传 groupId，双收 fail-fast）。成员清单查询 = `subagent_manage {"action":"list","listParam":{"group":"<组名>"}}`。机制落点：[subagents/architecture.md §4 组追加聚合行](../extensions/subagents/architecture.md)。`subagent_batch` 批量 tool（原批量通道，handler 转译 `runWorkflow("batch")` 走 batch 专用模板）已随 subagent-domain-redesign M3 整体退役；tool 名保留在 `WORKFLOW_TOOL_NAMES` 仅供历史会话 toolCall 渲染。

**与单数派发的边界**：`subagent_start` 不传 `group` = 无组派发，完成通知逐条送达；并行任务的正确形态 = 多次 start 传同一 `group` 值（成员各自派发、天然并行；成员 task 仍须自包含，成员看不到主对话）。

**跳交付成员（不产组交付的唯一形态）**：成员停因 = `interrupted-by-parent`（父会话 fork/new 拆树）时跳过该成员不触发交付——拆树后组的事件流随源会话分裂，fork/new 侧没有该组的消费方（pending 不继承、collect 入口不可达），交付无处送达；restart 族（`interrupted-by-restart`）与用户 cancel（`interrupted`）不跳——重启后必须显式上报（事实驱动⑧），取消后组仍交付（文件含该成员错误节）。判据单源 = `isSkipStopReason`（`packages/subagent-core/src/execution/domain/group-types.ts`）。

### fork 一次性提示（fork-notice）

fork 会话的首个 run 注入一条一次性的模型上下文提示（customType `subagent-fork-notice`，registry agent 行，`display:false` 不进对话流）：告知模型「你是 fork 会话；此前派发的 subagent 任务运行在主会话中；fork 不会收到它们的结果；不用关心（不要等待、不要找）」。为什么需要：taiji fork 是两个 pi 进程，主会话在跑的 record 归主进程所有，fork 侧永远收不到完成通知（组交付的 `interrupted-by-parent` 跳交付只管「不产交付」，不告诉 fork 侧模型「别等」）——没有提示时模型会按「通知还在路上」的错误前提行动。通道 = `before_agent_start` 返回 `message`（禁 `systemPrompt`——那是本轮整段替换语义，C-pi-09）；fork 判据 = session header 的 `parentSession` / `forkEntryId` 存在性（只判存在不解析；禁 `session_start.reason`——taiji fork 走 switch_session，reason 恒 resume 与普通 resume 不可区分）；「只注入一次」的标记 = 注入消息自身落盘的 custom_message entry（消息即标记，无第二份 marker 写点——双写在崩溃窗会分叉成永久静默），判重按 `details.sessionId` 作用域过滤（fork 链继承源 session entries，挡继承误判）；永不清（append-only）。机制落点：`extensions/universal/subagent-workflow/src/injectors/fork-notice.ts`。

### Resume 锚点（锚）

subagent 跨 run 续聊时定位既有会话的凭据（引擎中立形态 `ResumeAnchor`，`packages/subagent-engine-sdk/src/protocol/contract-types.ts`）：引擎自选载体——zcode 锚 = `sessionRef {sessionId, dbPath}`（隔离库定位），pi 锚 = `{subagentId?, sessionFile?}`（JSONL 定位）。经 `run.params.resume` 协议消息携带；锚判活 = 引擎侧载体存在性（库条目/文件在），失效走世代推进（reopen，同 id 带历史重开）。衍生用语：「锚稳定」（续回合 sessionId 不变）、「锚换钉」（锚被替换为新会话锚，历史连续性切断的降级形态）、「锚生命周期」（锚的确立/复刻/清空时点义务）。契约义务权威：[docs/extensions/subagents/engine-development-guide.md](../extensions/subagents/engine-development-guide.md) §5/§7/§10。

### Subagent

实体名 `Subagent`（`packages/shared/src/subagent.ts` 跨进程契约；core 只读视图 `SubagentView`、内存状态载体 `SubagentState`、持久化写入口 `SubagentStore`）。

subagent 运行状态的内存单源（`packages/subagent-core/src/execution/persistence/subagent-execution.ts` + `subagent-store.ts`）：事实源 = record 事件文件（W1 介质归位，[ADR-0094](adr/decisions.md)），恢复 = v2 注册条目定界 + 事件文件 fold（v1 全量快照兼容层已整体删除，2026-09-30）；状态词表三维正交（见下文 [run/record 状态词表](#runrecord-状态词表w2-收敛adr-0080)），对外呈现两态（`active` / `idle`，ended 随终态概念删除），回合落定由 `subagent-settled` / `subagent-turn-ended` 事件承载（事件流是唯一事实源），manifest 为落盘汇总（不用重放事件流就能直接读）。


### Subagent 流式通道（subagent.stream_chunk / session.getSubagentStreamState）

运行中 subagent 的实时输出通道（drawer 打字机唯一实时数据源），协议 = 增量推送 + 按需拉取（ADR-0128，对标 Kubernetes ListAndWatch：接入拉全量 → 推送增量 → 失步重新拉全量）：

- **subagent.stream_chunk 消息型**：唯一的内容推送通道。runtime 对子代理的每个文本增量发一条 `{ sessionId, subagentId, msgSeq, deltaSeq, delta }`，`delta` 是真增量片段（非累积全文）。transient 主题（不分配 seq、不入 ring、不写快照，断连即丢、无回放），推送允许丢失，正确性由拉取收敛兜底。
- **msgSeq / deltaSeq 双序号**：`msgSeq` = 每个子代理独立的 assistant 消息序号，表达消息边界（产生端从 1 开始——首条 assistant 消息 = 1，message_start 递进；消费端状态机初始 0）；`deltaSeq` = per-message 从 0 递增。消费端按双序号拼合：边界推进（msgSeq 前向变化）开新消息并重置 deltaSeq 期望值；msgSeq 回退（陈旧 chunk）丢弃不推进；序号连续即追加；跳号即失步。
- **session.getSubagentStreamState RPC**：拉取某 record 当前流状态的只读快照（`SubagentTee` 既有内存状态的派生视图，不新增保留状态）。入参 `{ sessionId, subagentId }`；出参 `{ found, msgSeq, lastDeltaSeq, lines, degraded? }`。`found: false` = 该 record 无进行中流（未开始或已定稿，合法回执非错误）；`found: true` 时 `lines` = 当前消息累积全文（消费端复用现有全量替换入口），`lastDeltaSeq` = 这份全文包含到第几条 delta；`degraded: true`（additive，缺省不出现）= tee 放弃态（连续翻译失败），live 视图已停止更新、reload 不受影响（seq 空洞改走 resync 收敛，不置本字段）。失败走统一 error envelope，无独立错误码词表。
- **水位（watermark，记录已处理到哪的位置标记）**：`lastDeltaSeq` 在消费端的用法——拉取响应携带的 `lastDeltaSeq` 标记这份全文覆盖到哪条 delta，`<= 水位` 的在途/缓冲 chunk 丢弃，`> 水位` 的按序回放；跨通道（RPC 应答 × 广播）拼接正确性靠水位 + 缓冲回放保证。
- **sealedMsgSeq**：消费端状态机的定稿水位——已定稿到的最高消息序号，单调推进、从不重置（清除消息按其携带的 msgSeq 置位）。用于丢弃「定稿后同消息序号的晚到拉取响应」，防止已定稿消息被复活。

收敛分工：chunk 推送是性能提示；接入（订阅建立/晚订阅/刷新）与失步（跳号）触发拉取；定稿由清除消息 + entry 权威链（`session.subagentEntriesAppended`）收敛——拉为主、推补充（[ADR-0097](adr/decisions.md)）。

**代码映射**: 协议类型 `packages/shared/src/protocol.ts`（ServerMessageMapBase 的 `subagent.stream_chunk` / `session.getSubagentStreamState` 条目）；产生端 `packages/runtime/src/infra/subagent-control/subagent-tee.ts`（数据源 = 引擎 fd3 raw mirror）；消费端状态机 `packages/core/src/domain/chat/streaming-state-machine.ts`。

### 引擎控制通道（control channel）

托管态（runtime 存活）下 extension 与 runtime 之间的 typed socket 通道，承载 control 消息（`hello` / `hello_ok` / `hello_reject` / `engine_open` / `engine_opened` / `engine_open_failed` / `engine_frame` / `engine_close` / `engine_closed` / `error`；词表与版本 SSOT = SDK `protocol/control-protocol.ts`，`SUBAGENT_CONTROL_PROTOCOL_VERSION=1`）。选择谓词单源 = `isControlEnvActive`（`TAIJI_SUBAGENT_CONTROL_SOCKET` 非空 → runtime transport；空串/缺失 → local transport）。连接死亡 = `engine_transport_lost` fan-out，不自动重连；通道终局（`engine_closed`）与连接死亡两分，`unknown_channel` 原 code 透传。**代码映射**：runtime `infra/subagent-control/control-server.ts`、core `execution/engine/client/transport/control-client.ts`、SDK `protocol/control-protocol.ts` + `control-env.ts`。

### control server

runtime 侧的 control 通道服务端（`SubagentControlServer`，`packages/runtime/src/infra/subagent-control/control-server.ts`）：socket 权限（`run/` 0700 + socket 0600）与跨代扫描、`hello` 握手、`engine_open`（校验归属根/在册引擎/绝对路径，spawn 引擎并回 `engine_opened`）、`engine_frame` 双向路由、`engine_close` 有界等待后按进程组终止、`engine_closed` 通知、channel 注册表、pid 文件/启动 sweep、raw mirror 读取。runtime listen 后同步初始化，失败即 fatal（托管态下 control 通道是引擎 spawn 的唯一权威，不静默回落 local）。

### EngineTransport

extension ↔ engine 接缝的传输契约（`EngineTransport`，`packages/subagent-core/src/execution/engine/client/transport/types.ts`）：`open` / `writeFrame` / `onFrame` / `onExit` / `close`，另有只读 `mainSessionId` 与可选 `onTransportError`。它只负责消息搬运与通道生死；engine-protocol 语义（initialize 握手 / 请求-应答关联 / 反向路由 / 崩溃重建）留在 `EngineClient`，送达回执留在引擎 run 生命周期。两实现 = `LocalEngineTransport` / `RuntimeEngineTransport`，选择谓词单源 = SDK `isControlEnvActive`；`TAIJI_SUBAGENT_TRANSPORT=local` 是显式逃生舱（强制 local，不改变 control env 注入范围）。

### LocalEngineTransport

standalone（无 control env）下的 `EngineTransport` 实现（`packages/subagent-core/src/execution/engine/client/transport/local.ts`）：extension 进程直接 spawn 引擎 CLI，stdio 接线、pidfile 与孤儿 reaper 仅该模式注册；进程面错误由 `onExit` + `writeFrame` 回执表达，无 `onTransportError`。

### RuntimeEngineTransport

托管态（control env 非空）下的 `EngineTransport` 实现（`packages/subagent-core/src/execution/engine/client/transport/runtime.ts`）：经 `RuntimeControlClient` 连 control socket，`open` = `hello` + `engine_open`（收到 `engine_opened` 才 resolve），`writeFrame` 包进 `engine_frame` 信封，`engine_closed` 映射 `onExit`（含 `stderrTail`/`reason`），连接死亡经 `onTransportError` 报 `engine_transport_lost`。共享客户端按 `(socketPath, mainSessionId)` 复用（引用计数归零 dispose）——一条连接只服务一个根，首个 `engine_open` 定根，异根拒绝；无 run 上下文的探针用 spawn 期 temp 根独立成连接。

### 引擎通道（engine channel）

control 连接上的一次引擎进程生命周期单元（`channelId`）：`engine_open` 创建、`engine_close` / `engine_closed` 终结；一个 channel 可服务多次 run（引擎进程级），一个连接可承载多个 channel（通道数上限 256）。channel 树按 `mainSessionId` / `parentSubagentId` / `depth` 维护嵌套关系；当前 `engine_open` 未携带 `subagentId`，递归收割为机制预留，实际收割 = 同组进程杀 + 连接 close fan-out。

### raw mirror（原始 stdout 镜像）

引擎侧 fd3 原始 stdout 字节镜像：runtime 注入 `TAIJI_ENGINE_RAW_MIRROR=1` 后，引擎在 `child.stdout` 上于 `setEncoding` 前 tap 原始 Buffer、按字节层行切分，写 `{v, subagentId, seq, b64}` NDJSON 到 fd3；runtime `SubagentMirrorHub` 解码并按 `(mainSessionId, subagentId)` 索引 `SubagentTee`，同批落盘 `pi-subagent-<date>-<subagentId>.jsonl`。tee 是权威数据（pi session / 运行日志）的派生视图，不是第二权威；`TAIJI_ENGINE_RAW_MIRROR` 在引擎构建 task pi env 时由 `buildChildEnv` 显式 delete 承重（`task-pi-env-shape` 测试锁定）；shared 出站 deny 只覆盖 shared builder 消费方。**代码映射**：`packages/pi-subagent-cli/src/raw-mirror.ts` + runtime `infra/subagent-control/mirror.ts`。

### degraded（live 流降级）

tee 放弃态标注（additive）：写侧 seq 按 `subagentId` 进程级单调、首条必须为 0；首条非 0 或后续前向跳号（seq 空洞）→ runtime 复位 tee（resync）并发 `session.subagentStreamResync` 帧，前端清 chunk 中间态 + 重拉历史补齐空洞（不降级）；重复/倒退帧警告并丢弃。`degraded:true` 仅表示 tee 放弃（连续翻译失败，恒 50 次）：停止发布 live 视图，`session.getSubagentStreamState` 响应带 `degraded`，磁盘镜像与 reload 不受影响；放弃态无 UI 呈现（仅 runtime warn + 快照字段）。**代码映射**：`packages/runtime/src/infra/subagent-control/{mirror,subagent-tee}.ts`、core `streaming-state-machine.ts`。

### prompt 送达回执（prompt delivery receipt）

引擎 run 生命周期内的送达判定（M2）：pi 对 `prompt` 命令的 response 是唯一成功回执；stdout 活性只用于取消「prompt 写入后 30s 完全零输出」计时器（不是第二回执、不是 pending 状态）。完全零输出 → `engine_prompt_not_delivered`；`success:false` → `engine_prompt_rejected`；stdin 不可用 / EPIPE → 立即失败；迟到 response 不重复 settle；**不加重试**（prompt 可能已产生副作用）。**代码映射**：`packages/pi-subagent-cli/src/prompt-ack.ts` + `spawn-runner.ts`。pi 语义锚点 = PS-81（[pi-semantics.json](pi-semantics.json)；探针 `pi-semantics-prompt-response.test.ts`，pi 升级时由版本门禁复验）。

### 模型覆盖（modelOverride）

用户对执行中/已中断的 subagent 或 workflow run 实时下达的模型意图，作用域 = 该会话/run 的剩余执行（含中断后 resume 与进程重启后重开），优先级最高（用户覆盖赢，压过 agent frontmatter 与脚本显式参数）。载体 = record 事件文件 `subagent-model-override` 事件（chat 域）/ run log `model-override` 事件（workflow 域），fold 取最新、替换不叠加（至多一个生效覆盖值）。配套术语：**生效模型** = pi 子进程当前实际使用的模型（审计权威 = pi session `model_change` 条目，热切后可与本回合盖章值不同）；**覆盖记录** = 覆盖意图的持久化半场（管未派发步骤/resume/重开），与**热切**半场（管在跑成员立即生效）构成同一意图的两半——只热切不记录会被下一回合 spawn 的旧 `--model` argv 压回。resume 生效模型三档回落：resume 显式参数 > 持久化覆盖记录 > run 创建时模型。**模型意图 / 历史事实（持久化二分）**：切换只写「意图」类载体（override 事件），永不修改「历史事实」类持久化（record.model 盖章、run-created.model、pi session model_change 条目）。机制 SSOT：[ADR-0129](adr/decisions.md)；用户通道 = 面板模型选择器 / `/subagent-model` 命令（runtime 经 prompt 斜杠命令出站点触达 pi extension，检查 `.githooks/check_prompt_outposts.py` 白名单）。

### 派发模型档位（model tier）

用户把「模型 + 思考等级」组合起的具名引用（如 `fast` / `deep`），派发工具（subagent_start / workflow_run / create_managed_session / set_session_model 等）按名传，spawn 边界**展开**（expansion）为 `provider/id:level` 词形（展开前露具体模型串则原样透传）。**档位表**（model tiers table）两级：全局默认表 `<agentDir>/config/model-tiers.json`、会话覆盖表 `<dataDir>/ext-sessions/<sid>/model-tiers.json`（ext-sessions 树域 13，删会话随整树回收），读侧三态 ok / empty / invalid（invalid 不回落另一张表），会话覆盖取代全局默认；run 发布快照后一个 run 内解析不随文件变化（run 级快照），下一条消息起新表生效。失败语义全部 fail-fast 派发数 0：空表传档位名 = `no_tiers`、未定义名 = `tier_not_found`（含可用档位清单）、损坏 = `tier_table_invalid`（含路径与原因）、目标模型不可用 = 现有分类化错误含档位名与配置值。与 [模型覆盖（modelOverride）](#模型覆盖modeloverride) 的边界：modelOverride 管具体模型/思考等级的运行中覆盖意图（压过一切），档位管派发时的具名引用展开；四象限解析规则表共用（[ADR-0218](adr/decisions.md)）。机制 SSOT：`packages/subagent-core/src/execution/assembly/model-tiers.ts` + `model-config-service.ts`；协议 = `packages/shared/src/protocol.ts` 档位域五 RPC（config 两 + session 三，view `ModelTiersView`）。

### ToolCall

pi 引擎单次工具调用的记录。是数据模型的最小单位（bash、read、edit、write、subagent 等）。挂在 Message.toolCalls[] 上。

**Subagent 调用与 ToolCall 的关系**: `toolName` 属 subagent/workflow 族的 ToolCall（`SUBAGENT_TOOL_NAMES` / `WORKFLOW_TOOL_NAMES`，定义于 `packages/shared/src/constants.ts`，判定函数 `isAgentgraphToolName` 在 `packages/core/src/domain/chat/message-turns.ts`）在对话流中渲染为 agentgraph 块（`OrderedBlock` 的 `kind: 'agentgraph'` → `packages/ui/src/features/chat/SubagentRow.vue` 单行折叠块，只展示发起参数：agent · slug · model · thinking）。点击整行经 `openSubagent`（`packages/core/src/domain/drawer/`）打开 DrawerPanel 的 subagent tab（抽屉容器 `packages/ui/src/features/drawer/DrawerPanel.vue`——原 SideDrawer.vue 已退役，跨端共享容器部分迁 ui 包更名 DrawerPanel）——嵌套只读 MessageStream，虚拟 id 形如 `subagent:<mainSid>:<subId>`（`subagentVirtualId`，`packages/shared/src/virtual-session-id.ts`）。ToolCall 是底层数据，agentgraph 块是 UI 层的折叠视图，完整执行记录在 Subagent / subagent session。

### Provider
用户自定义的模型提供商配置。一个 Provider = 一组 (baseUrl + apiKey)。同一真实厂商（如 OpenAI）可以有多个 Provider（如官方端点 + Azure 端点）。Provider 之间完全独立。

### Model
具体的模型实例（如 gpt-4o、claude-sonnet-4-20250514）。附属于唯一一个 Provider。不存在跨 Provider 共享的 Model。

### 羊毛 provider
把用户已登录 AI IDE 的内置模型额度接入为可选模型的 provider 形态（产品名沿用用户称呼，设置页首用即有释义文案）。_Avoid_：「白嫖 provider」「2api」。

### provider 扩展
经 pi custom provider 扩展机制（registerProvider/streamSimple/refreshModels/oauth）实装 provider 来源的 pi 扩展包。_Avoid_：「网关」「插件服务」「服务型插件」。

### 羊毛扩展
本设计交付的三个 provider 扩展包（@zhushanwen/pi-wool-*）的统称。

### 家族
一个 IDE 厂商的接入预设（现役三家：workbuddy / trae / qoder），承载为一个个羊毛扩展包。_Avoid_：「渠道」「源」。

### 凭据来源
家族接入时登录态的取得方式，两值：`ide-extract` / `oauth`。_Avoid_：「导入」「抓取」。

**代码映射**: 双产物独立仓 tai-ji-plugin——taiji 插件 `packages/plugin-wool-{qoder,trae,workbuddy}/`（管理动作：授权/提取/状态/目录刷新/签到）+ pi 扩展成员 `packages/pi-wool-{qoder,trae,workbuddy}/`（对话链：协议/凭据/模型目录在 pi 会话进程内实装）+ 共享库 `packages/wool-shared/`（脚手架/管理指令协议/账号状态；仓库迁移见 ADR-0165）；taiji 宿主侧 = `providers.write/delete/credential` 受控代理（`packages/runtime/src/services/provider-write-proxy.ts`）+ pi 扩展安装编排（`wool-extension-installer.ts`）+ Provider 页「插件 Provider」来源（家族卡/挂载位容器），管理域与界面已迁插件侧（ADR-0166 D6/D7）；决策登记 [ADR-0164](adr/decisions.md)～[ADR-0166](adr/decisions.md)。

### Skill
无状态的 prompt 模板。本质是一段提示词，注入到主 Agent 的上下文中使用。不产生独立进程、不拥有独立上下文。

### Agent
有状态的执行实体，配置形态 = `.md` 文件（frontmatter 元数据：name、description、tools 等 + body：systemPrompt）。taiji 强制目录 `<dataDir>/agents/`（ADR-0021），CRUD 经 runtime ConfigService（`services/agent-config-helper.ts` + `infra/pi/agent-crud.ts`）；subagent/workflow 派生子任务时按 agent 名选用，拥有独立的对话流和生命周期。pi 侧同名概念（user/project 级 agents 目录发现）见 [extensions glossary](../extensions/glossary.md)。

**Skill vs Agent**: Skill 是提示词片段，Agent 是独立执行单元。

### Compaction
上下文窗口管理动作。当 session 的 token 使用量接近上限时，压缩历史消息以腾出空间。压缩后 session 继续，不新建。是 session 级操作，非破坏性的。

### Context Window
session 的 token 预算。由底层模型决定上限（如 200K tokens），composer 指标聚合按钮的 hover 聚合页展示用量（容量卡 `ContextCapacityCard`，session 通道订阅 `context.update`）。Compaction 的触发条件就是 Context Window 接近满。

### Session Context
session 的语义内容——对话历史、项目知识（AGENTS.md 等）、skill/agent 注入的提示词。是 agent 能感知到的全部信息。Session Context 的 token 占用量受 Context Window 上限约束。

### SystemNotice
前端本地生成/派生的系统提示行，不出自 pi 的对话消息。渲染流转过程的元信息：压缩摘要（compactionSummary）、分支摘要（branchSummary）、pi 崩溃恢复提示条（RespawnNoticeBar 分支）、`@` 定向气泡（subagent directive）。不是 pi 消息的一部分，不参与 Context Window 计算。

**代码映射**: 现行符号 `SystemNotice`（`packages/ui/src/features/chat/SystemNotice.vue` 唯一渲染点；core 写入点 `appendSystemNotice` / `appendSubagentDirective`，`packages/core/src/domain/chat/store.ts`）。

> **术语演进**：历史名 `SystemNotification`（terminology R3 统一产物）已随 v3 重构消亡，现行符号为 `SystemNotice`，内联系统提示行已重新落地聊天流。

### HTML 预览块
info string 为 `html-preview` 的 fenced code block，内容是被预览 HTML 文件的路径（单行）。agent 交付 HTML 产物的引用语法（fence 首词匹配，尾随 token 忽略；空 / 多行 → 降级态「路径非法」）。

**代码映射**: 段切分 `packages/renderer/src/composables/logic/markdown-incremental.ts`（`'html-preview'` 段类型）→ 分发 `packages/ui/src/features/chat/MarkdownRenderer.vue` → 内联预览容器 `HtmlPreviewInline.vue`（v16）。

### 预览卡片（v16 后：内联预览容器的降级占位存续形态）
HTML 预览块在对话流中的渲染载体为**内联预览容器**（v16，ADR-0119）：头部条（文件名/大小 + 源码-预览切换 + 刷新 + 收起/展开 + 全屏 + 在浏览器打开）+ sandbox iframe 原位嵌入消息流，脚本可执行、原位渲染、免点击跳转；全屏 = Dialog 内同源 iframe（单实例，打开期间内联卸载），在浏览器打开 = `localFile:open-in-browser`（主进程白名单 + 真实目标 HTML 扩展名闸后交系统默认程序）。「卡片」概念（v16 前形态：消息内单按钮卡片，点击后抽屉渲染）仅存续于降级占位——预检不过时容器退化为降级占位（文件名 + 原因两行，无操作区）。走 Vue 段组件产出 DOM，不经 v-html / DOMPurify 通道（用户 HTML 白名单契约不受影响）。

**代码映射**: `packages/ui/src/features/chat/HtmlPreviewInline.vue` + `HtmlPreviewFullscreenDialog.vue`；预检能力经 `chat-view-deps.ts` 的 `probeArtifact?` 注入（未 provide → 跳过预检、不显示大小）；源码态读取经 `readArtifact?`（`localFile:read` 通道）；在浏览器打开经 `openArtifactInBrowser?`（`localFile:open-in-browser` 通道）。

### 渲染态（v16 退役词条）
DetailPane 对 HTML 文件的 iframe 预览形态（v16 前与「源码态」相对、可切换）——v16 已退役（ADR-0119）：DetailPane 对 `.html` 恢复 shiki 源码高亮，机制规格（`sandbox="allow-scripts"` iframe、无 `allow-same-origin` 落 opaque origin、servable 预检、URL 百分号编码、`?r=n` 刷新）整体平移至内联预览容器承载。现役「源码态」= 容器头部切换（iframe 卸载、内容经 `localFile:read` 读取走 shiki 高亮）与 DetailPane 源码高亮。

### session 存储树（ext-sessions）
taiji 自有全部 session 维度衍生数据的统一落点：`<dataDir>/ext-sessions/<sessionId>/<domain>/`——一个 session 一棵树，树内按 domain 分层（attachments / artifacts / image-cache / plugin-data.json / background-tasks / session-view.md / btw / canvases / logs / subagents / workflow）。会话删除 = 整树进废纸篓。树结构 SSOT = `packages/shared/src/paths.ts`（`getSessionStoreDir` + 各域具名推导函数，sessionId 过 `isPiSessionId` 同域校验）；新域接入规约与豁免清单见项目 AGENTS.md「数据目录布局」条目，决策登记 ADR-0151。

**代码映射**: `packages/shared/src/paths.ts` 的 `getSessionStoreDir`（树根）与 `PI_SESSION_TREE_SEGMENTS`（pi 宿主四树段 sessions/subagents/btw/archive + 存储树根段 ext-sessions）；旧推导函数 `getAttachmentsDir` / `getImageCacheDir` / `getSessionArtifactsDir` 返回新布局。

### 分区键
目录布局中承载「这条数据属于哪个会话」的那一级目录名的取值来源。session 存储树的分区键 = sessionId（一级目录名即会话 id）；btw / subagent / workflow 三个域反转前按 encodeCwd（工作目录编码名，按项目聚合）分区、会话关联只在记录字段里——反转后分区键统一为 mainSessionId（record / run 创建记录 / 主会话 id），「同项目记录聚一起」的目录语义由字段级过滤承接（跨会话按项目盘点 = 按 mainSessionId 字段全根遍历过滤，ADR-0151）。

### 整树软删
会话删除时把该会话的整棵存储树 `<root>/<sessionId>/` 单点移入系统废纸篓的回收动作（`packages/runtime/src/infra/system/trash.ts` 的 `trashDirectory`：mac 走 trash CLI → Finder，非 mac 降级递归硬删）——误删可从废纸篓恢复整树。删除编排四段中的第三段（收殓 → tombstone 登记 → 整树软删 → pi 树内本体清理）；保留期清理（孤儿缓存 / 过期日志）仍走硬删，只有「会话删除」走软删。决策登记 ADR-0151 D5。

### 会话产物目录
`<dataDir>/ext-sessions/<sessionId>/artifacts/`（session 存储树域 2）——HTML 产物落点。它在 local-file 白名单内（`<dataDir>` 前缀成员），因此预览无需任何白名单放宽。随会话删除整树软删回收（唯一回收通道，ADR-0118 / ADR-0133 / ADR-0151）；外部删除主会话文件场景的残留按裁决接受。

**代码映射**: `packages/shared/src/paths.ts` 的 `getSessionArtifactsDir`（公式单点，含 sessionId 穿越校验）；system-prompt 扩展侧以镜像推导（不 import shared——包边界 + 运行时门禁）。

### 归档（archive）
session 的可恢复中间存储态：把闲置 session 的主文件与旁挂、附件三目录整体搬入归档目录并做 zstd 压缩（实测省 70%-94%），名称与摘要明文存[簿记文件](#簿记文件archivejson)供免解压查看，恢复时解压回原路径、project 归属随旁挂自动还原——补齐「在场 ↔ 销毁」之间缺的「退场但可回」一档。归档是**文件位置派生态**：文件移出 sessions/ 扫描根即从侧边栏构造性消失，不进 SessionStatus 词表（不产生列表条目的枚举死值）；一等载体是簿记 status 字段与 ArchiveSummary。用户入口 = 侧边栏悬停归档钮（两段确认，Archive 归档箱图标——归档域同族四处：侧栏入口钮 / 悬停归档钮 / 归档列表与主区空态；与「标记完成」的对勾系 CircleCheck 图标是两个语义：做完了 vs 收起来，图标区分文案不共用）；agent 入口 = session-manager 扩展 `archive_session` 工具主动归档任意顶层会话（侧栏会话）（仅 archive，恢复 / 彻底删除归用户）+ session_read 命中归档 session 只见摘要且显式标注「已归档」。语义边界：与 [Compaction](#compaction) 互补——compaction 压的是 LLM 上下文、JSONL 文件只增不减，归档压的是文件本身。机制与决策登记 [ADR-0153](adr/decisions.md)；领域登记见 [domain-model.md](domain-model.md) session 存储归档域。

**代码映射**: runtime `packages/runtime/src/services/archive/`（ArchiveService 三操作 archive/unarchive/purgeArchive + 自愈 + 状态机）；RPC 挂 session 域（`session.archive` / `session.unarchive` / `session.purgeArchive`）+ session-manager select 通道 `archive` action（agent 工具 `archive_session`，`packages/runtime/src/transport/session-manager-handler.ts` handleArchive → 同一 ArchiveService，仅开放 archive 一操作）；renderer `packages/renderer/src/components/archive/`（主区摘要视图宿主 + 摘要视图）+ `packages/renderer/src/components/sidebar/ArchiveListView.vue`（归档列表视图）+ sidebar 归档入口；`@zhushanwen/pi-session`（reader 子上下文，`extensions/universal/session/src/reader/`）第五扫描根（簿记收集器）。

### 归档单元（ArchiveEntry）
一个已归档 session 的全部归档物构成的聚合：主文件压缩体（staging 期为明文）+ 六类旁挂文件（原样明文随迁）+ 附件三目录（`assets/<sessionId>/{attachments,artifacts,image-cache}`，源 = session 存储树三域，显式映射搬入）+ [簿记文件](#簿记文件archivejson)。聚合根 = 簿记文件——簿记在即归档单元在（列表条目存在、purge 可重试），簿记消失即单元消亡（恢复或彻底删除完成）。物理落位镜像 sessions 布局：`<agentDir>/archive/<encodeCwd>/<原主文件名>…`。聚合自带显式状态机（staging / archived / restoring 三态 + compress_done / unarchive / restore_done / 双回滚 / purge 六事件，`@zhushanwen/state-machine` 声明），状态判定唯一权威 = 读磁盘（无簿记 = 无单元；status 字段 = staging/archived；`.restoring` 后缀 = restoring）；不变量五条（互斥存在 / 压缩体消费前校验 / 列表派生 / 扫描范围互斥 / held 不得当空闲归档）登记见 [domain-model.md](domain-model.md)。

**代码映射**: 状态机声明 `packages/runtime/src/services/archive/archive-entry-machine.ts`；路径派生与簿记扫描 `archive-paths.ts`；共享契约 `packages/shared/src/archive.ts`。

### 簿记文件（.archive.json）
归档单元的元数据载体与聚合根：每个归档单元一份，明文 JSON（名称/摘要免解压读取的前提），文件名 = `<原主文件名>.archive.json`，与主文件压缩体同目录。两段式写入——归档 reply 前写骨架（status: staging，含名称，不含 summary），后台压缩任务完成后原子重写终态（status: archived，补 summary / sha256 / compressedBytes）。恢复中标记 = 同名 rename 为 `.restoring` 后缀（移出列表扫描范围，崩溃后可识别）。归档列表 = 扫描 `archive/**/*.archive.json` 派生，不建独立索引（目录即事实源，杜绝索引与目录漂移）；project 归属不冗余进簿记（权威源 = 随迁的 `.project.json` 旁挂，列表渲染时读旁挂回填）。

**代码映射**: schema SSOT `packages/shared/src/archive.ts`（`ArchiveLedger` 判别联合 + `parseArchiveLedger` 解析校验）；写读 = runtime `archive-service.ts` / `archive-paths.ts`；extension 侧消费 = session-reader 簿记收集器。

### Thinking
模型的内部推理过程，在回答生成前产生。属于单条 Message（挂在 `Message.thinking[]` 上），不属于整个 Session。UI 中默认折叠展示。

### Marker RPC（select+marker 通道原语，2026-09-14）

extension 与 taiji runtime 之间的请求-回包通道原语（`packages/extension-protocol/src/core/select-rpc.ts` 的 `callMarkerRpc`）：extension 侧以 `ctx.ui.select(MARKER, [payload])` 发起（payload 为已序列化字符串），runtime 侧对应 handler 响应同一 marker。回包是判别联合 `MarkerRpcResult`——`{ok:true, value}`（value 恒 raw string，JSON 合法性由原语检测但 parse 消费留调用方）或 `{ok:false, reason}` 四态失败（`cancelled` / `timeout` / `channel-error` / `non-json`，由 `signal.aborted` 反推区分）。mode 门控（裸 TUI 下不发）留在调用方。现役消费方：`@zhushanwen/pi-session`（manager 子上下文）/ subagent-workflow inflight-reporter / ui-form（统一表单协议，见下节）；错误回包形状单源为 `ChannelErrorResult`。

### 统一表单协议（ui-form，2026-09-19）


ask-user / scheduler / plan 三个 extension 提问交互的统一协议：问题即数据（类型化问题集），GUI 链路一个入口一个渲染器——多问 = 多 tab，单问 = 单视图（planReview 审批条与 permission 等 band 流程对话框不属提问表单，不在统一范围）。协议 SSOT = `packages/extension-protocol/src/extensions/ui-form/`：


- **问题集 `FormQuestion` 判别联合**：`choice`（选项题：`options`（label 即选中值，无独立 value 字段）/ `multi` 多选 / `allowOther`，默认 true）/ `text`（纯自由文本）/ `schedule`（时间输入整表单，`initial` 预填 `ScheduleDraft`）。answers key = `header ?? question`。
- **回传 `FormAnswers = Record<string, string>`**：choice 单选 = label、多选 = `JSON.stringify(labels[])`、Other 文本独立键 `${key}__other`、text 键位 `${key}__other`（与纯 Other 形态同键位）、schedule value = `JSON.stringify(ScheduleFormResult)`。choice/text 部分与 `AskUserAnswers` 逐字兼容——`getAskUserAnswer` / `getAskUserOther` 解码零改动。
- **wire 通道**：extension 侧统一入口 `uiFormInteract(ctx, form, opts?)`（传输核复用 [Marker RPC](#marker-rpcselectmarker-通道原语2026-09-14) 的 `callMarkerRpc`）以 `UI_FORM_MARKER = '\x00TAIJI_UI_FORM'` 为 select title、`options[0]` 携 `{ formQuestions, allowCancel }` JSON；runtime event-adapter 按 marker 翻译为 `extension.ui_request` 消息（`form: true` + `formQuestions`，逐项 `isFormQuestion` 检查过滤，全不合法降级普通 select 落 band）；renderer `FormOverlay`（`packages/renderer/src/components/extension/form/`）Panel 内联覆盖 composer 渲染，按问题 type 分派渲染器（ChoiceQuestion / TextQuestion / ScheduleForm）。回包四态判别（`cancelled` / `timeout` / `channel-error` / `non-json`），channel-error 含 **echo 检测**——收包等于发送 payload 时报「宿主过旧需升级」（旧 taiji × 新扩展组合的确定性识别）。
- **TUI 契约**：`uiFormInteract` 在 TUI 误调抛错——formQuestions 在 TUI 无呈现语义，各 extension 自行渲染（ask-user AskUserComponent / scheduler ScheduleCreateComponent / plan 原生 select），属有意取舍。
- **turn 预期声明 `expectTurn`**（2026-09-22，ADR-0073）：opts 可选布尔，扩展作者声明「表单提交后是否有 turn 跟随」——缺省 true（桥接 message_start 照旧，存量全兼容）；显式 `false`（command handler 内 select 的源，如 scheduler /schedule）经 event-adapter 条件落键（仅显式 false 落入消息）→ respond 严格双条件 `result≠null && expectTurn===false` 即时清 pendingSend（真机 91ms/48ms 两回合实测），不再命中 30s 兜底。
- **版本偏斜窗口**：旧 ask-user 消息（`askUser` + `askUserQuestions`）/ 旧 scheduler 消息（`scheduleCreate` + `scheduleDraft`）由 runtime event-adapter 的 ASK_USER / SCHEDULE_CREATE marker 分支直接归一为 `form: true` 统一表单消息（askUser 源含 type 推断映射，renderer 只消费 view-ready 消息）。退役窗口终局（新 marker 版三包 npm 发布 + 一个大版本后独立 PR）：event-adapter 的 ASK_USER / SCHEDULE_CREATE legacy 分支、两旧 marker 常量、payload 旧字段（shared/core wire 类型同批）、ask-user channel 旧名注册（`ask_user`）一并清理。

**代码映射**: `packages/extension-protocol/src/extensions/ui-form/`（types/marker/helpers/guards）；消费方 `extensions/universal/{ask-user, scheduler, plan}/src/`；渲染范围 `packages/renderer/src/components/extension/form/`。

### form 通道

form / planReview 类 ui-request 请求的双壳消费通道：C4 富交互放行清单 + per-session 挂起分区 + 快照对账 + 作答回传的合称；与 dialog 通道（CompanionBand 简单对话）、permission 通道（审批弹窗）并列 extension-host 三通道。通道算法（分区容器 / 快照对账 / 作答编码）单点在 `packages/ui/src/extension-host/`（form-request-channel.ts / form-protocol.ts，[ADR-0140](adr/decisions.md)），壳只留策略回调。_Avoid_：「extensionUI 链」「表单链」等泛称。

### Schedule Create（schedule 创建表单 / 触发反转，2026-09-20）


调度任务的创建入口两路：**人侧 `/schedule` 命令打开创建表单**（无参 = 空草稿、带参 `<schedule> <prompt>` = 预填；命令 handler 异步打开、立即返回，填表时长不受 prompt RPC 60s 窗口约束），**模型侧 `schedule` tool 直建**（不再弹确认表单；参数不完整时要求模型先经 ask-user / 对话澄清）。交互入口收敛[统一表单协议](#统一表单协议ui-form2026-09-19)：extension 侧 `uiFormInteract` 携 `ScheduleQuestion` 单问整表单（预填草稿经 `initial` 直传），GUI 由 FormOverlay 的 ScheduleForm 渲染器呈现，回包 `FormAnswers` envelope 解出 `ScheduleFormResult` 经 `isScheduleFormResult` 判别（判别职责在 scheduler 包内）；TUI 走 `ctx.ui.custom` 挂 `ScheduleCreateComponent`；`json` / `print` 模式无交互通道，带参直建、无参/失败一律 `throw`（stderr 是唯一可见通道）。scheduler-create 模块为共享资产层：草稿 `ScheduleDraft`（表单预填值，含 `models` 列表注入）与回传 `ScheduleFormResult`（`action: 'create'`；取消不走此形状——select resolve undefined）契约类型 + `isScheduleDraft` / `isScheduleFormResult` 形状检查 + 时间折叠单点 `dateToOnceCron` / `onceCronToDate`（一次性时刻 ↔ 一次性 cron（5 段 `分 时 日 月 *`）互转，GUI/TUI 共用禁止双实现）。


### 计划模式（Plan Mode）

pi-goal 合并包 plan 子扩展提供的只读规划态：用户输入 `/plan <需求> [--skills a,b]` 或 `/plan <需求> --template <path>` 进入，agent 限只读工具集（read/bash/grep/find/ls/plan/ask_user，D10——ask_user 供探索期结构化提问），按挂载技能（AI 自行 read 技能 SKILL.md）或模板流程产出计划文档——模板三源发现（内置 5 + 用户级 `~/.agents/plans/` + 项目级 `.agents/plans/`，同名项目 > 用户 > 内置 last-writer-wins），进入计划态时清单以 `<available-plans>` 段随提示词一次性注入（name + location，模型自选，无查询 action），`select-template` 返回 content 携带胜者文件全文、错名报错自带可用清单；`--template` 直传任意外部 md（与 `--skills` 互斥 fail-fast）时提示词内嵌该文件全文且不注入清单段。文档就绪后 `submit-review`（必带 selfReview 自审结论，见词条「selfReview（自审结论）」）挂审阅，用户三键裁决（approve 确认执行 / revise 提交评论并要求修订 / dismiss 搁置——非破坏协议级决策，见词条「dismiss（搁置）」；选择框被解散非批准），approve/abort 退出并恢复工具集；approve 后调 `complete` 时弹出执行方式选择（统一表单协议单 choice 问题；**无 plan-exec 技能时不弹表单，直通 execute**，D7②）：≤2 个检测到的 plan-exec skill 档（`Execute via skill: <name>`，`plan-exec: true` frontmatter 四根扫描检测，同构 pi loadSkillsFromDir，root 序前 2 个）+ Execute 档（goal 跟踪已整合：可用时先建 goal 跟踪，再按复杂度派发 subagent / 本会话直执）+ 暂不执行（Not now，留在 plan mode）。修订后重写文档须重调 `register-doc`（version+1）。taiji 形态的挂载信号 = `TAIJI_AGENT_EXT_LOG=1`（runtime 对托管 pi 恒注入；marker 交互另需 `ctx.mode === 'rpc'`，env 泄漏到 TUI 等非 rpc 形态回落文本软门）。

**代码映射**: `extensions/universal/goal/src/plan/`（command.ts 命令与 --skills/--template 解析 / tool.ts 六 action（enter / select-template / register-doc / submit-review / complete / abort）/ state.ts 状态 / prompts.ts 提示词五段（产物纪律 / Phase C.5 自审清单 / 只读纪律 / 模板流程含三源清单注入与直传全文内嵌）/ index.ts hooks）。

### plan-state entry


计划模式在 session JSONL 中的持久化状态条目（customType 字面量 `"plan-state"`，session 内取最后一条为当前态）。字段 = 现状四字段 `isActive` / `planFilePath` / `requirement` / `templateName` + 旧 entry 可缺省字段 `templateProvidedPath`（`--template` 直传标记：直传进入时为展开后模板绝对路径，select-template 防御判据；模板流程缺失）/ `skills`（挂载技能名）/ `docs`（产物清单 `PlanDocMeta[]`：fileName + absPath + sourceSkill + version）/ `state`（生命周期八值，D1/D2 取代式——每次转移落盘，见词条「计划生命周期状态机」）/ `selfReview`（上次 submit-review 的自审结论，≤4KB 写侧截断：E3 重挂回传源 + 防照抄比较基线，见词条「selfReview（自审结论）」）/ `resumeHint`（降级等待原因 `resubmit`：会话重启待重提交，仅描述当前降级等待、submit-review 重挂起点清空，不跨回合残留）/ `lastSubmitReviewDocsFingerprint`（submit-review 重提交指纹快照）。旧键 `reviewState` / `reviewStateSource` **已停写**（取代式演进），仅作重建映射输入（reviewState：awaiting→reviewing / revising→revising / 无→planning|idle 按 isActive；reviewStateSource:'resubmit'→resumeHint:'resubmit'）。旧 entry（无新字段）逐字段降级读 + 映射读。runtime 派生视图链按同字面量派生扫描，前端消费与冷启动首次拉取共用同一份派生代码。


**代码映射**: `extensions/universal/goal/src/plan/state.ts`（schema + 重建/落盘唯一入口）；`packages/extension-protocol/src/core/types.ts` 的 `PlanDocMeta`（产物元数据契约）。

### 计划生命周期状态机（Plan Lifecycle State Machine）

plan 模式流程的单一显式状态契约（状态散落三处 → 任意两者漂移即产「僵尸/谎言」UI 的根因修复）。8 存储态 `idle / planning / reviewing / revising / approved / dispatching / completed / exited`（`idle` = 无 plan 缺省；终态两值 `completed`（批准并派发执行）/ `exited`（主动退出）共享全部终态规则，仅留诊断/审计区分）+ `transition(state, event)` 纯函数转移表（校验集中一处；非法转移返回 `{ ok: false }` 由调用方降级，不 throw 炸 turn；副作用不进返回值）+ `derivePhase` 呈现映射（8 存储态 → 5 个呈现阶段：规划中 = planning|revising / 待审批 = reviewing / 已批准 = approved|dispatching / 终态 = completed|exited 同映 / 无 plan = idle——用户口述四主态是呈现层，不是存储）。状态写全走转移函数；挂起事实唯一权威 = runtime pending 注册表，entry 不镜像挂起。

**代码映射**: `packages/extension-protocol/src/extensions/plan/state-machine.ts`（契约 SSOT，全边表 19 合法边 / 53 非法格）；消费方清单与勾销锚 = 同目录 `consumers.md`。

### plan 状态机事件（Plan Lifecycle Event）

状态机边的名字（9 值闭集）：`enter`（进入/新一回合，idle|终态 → planning）/ `submit`（submit-review 重挂，planning|revising → reviewing）/ `revise`（用户评论修订，reviewing → revising）/ `dismiss`（用户搁置——非破坏协议级决策，reviewing → planning，被搁置的审批不复活）/ `review_aborted`（挂起期外部解散，如 turn abort：reviewing → planning；dispatching → approved，批准事实保留不倒退）/ `approve`（确认执行意向——reviewing|approved → dispatching 进入执行方式选择；含「批准后重调 complete 重新选执行方式」，事件命名裁决见 state-machine.ts 模块头）/ `exec_chosen`（选定执行方式并派发，dispatching → completed）/ `later`（用户显式「暂不执行」，dispatching → approved，不是解散不进解散文案桶）/ `exit`（退出 plan 模式，任何非终态 → exited）。统一判定入口按 `via: 'later' | 'dissolved'` 判别选择 `later` / `review_aborted` 边，不从 result/details 反推。

**代码映射**: `packages/extension-protocol/src/extensions/plan/state-machine.ts`（`PlanLifecycleEvent` + 边表）。

### selfReview（自审结论）

agent 提交计划审批（submit-review）前的自审摘要，审批交互的硬门参数（D9）：每次 submit-review 必带非空 selfReview（**无豁免**，含修订后重挂——自审对象是新版本文档），缺失/空被拒收并附纠偏指令。门语义三层边界：存在性（非空必填）= 结构保证；防照抄（文档已变而 selfReview 与上次逐字节相同 → 拒收）= 启发式；语义级新鲜度（自审是否真的对着新文档做了）= 提示词纪律（Phase C.5 自审清单），机器不可判。单字段双角色：E3 会话重启重挂的回传源（仅独立 pi/TUI 形态——该形态自动重挂是唯一恢复路径，steer 携带上回合全文，指示原样回传不重新思考，豁免只在「自审内容」、过门义务不豁免；taiji GUI 宿主 E3 不自动重挂，恢复走 renderer degraded 按钮由用户触发重提，重提时正常过门）+ 防照抄比较基线。有界 4KB（写侧单点截断，UTF-8 码点界安全）。呈现范围止于审批请求消息（`PlanReviewRequest.selfReview` → `extension.ui_request`）：不进 `PlanStateView` / `session.planState` 状态广播；entry 持久字段 = `plan-state.selfReview`。

**代码映射**: `packages/extension-protocol/src/extensions/plan/review-contract.ts`（截断/上限权威）+ `core/types.ts`（`PlanReviewRequest.selfReview`）；消费方勾销锚 = 同目录 `consumers.md`。

### dismiss（搁置）

plan 审批的第三键裁决（D3）：`PlanReviewResponse` 判别联合 `{ decision: 'dismiss' }`，用户「暂不审阅本次提交」的**非破坏**协议级决策（不杀 turn、不丢状态，无需确认 Popover）——取代旧「忽略 = message.abort 杀整个 turn」的副作用实现（F1/F2/F3 根因构造性消除）。语义：转移 `reviewing --dismiss--> planning` 落盘，plan 模式保持、文档与进度不变，**被搁置的审批不复活**（重开 session 不卷土重来）；tool result 指示 agent 简短告知用户已搁置并询问下一步（继续完善/等待指示），**不实施改动**。与「退出」（exit，退出整个模式）语义距离三层；值域检查 canonical = `review-contract.ts`（未知 decision 值域降级为「宿主/扩展版本不匹配」指引，**不再引导重挂**——防再入循环）。

**代码映射**: `packages/extension-protocol/src/core/types.ts`（`PlanReviewDecision` 三键值域）+ `extensions/plan/review-contract.ts`（值域检查）；消费方勾销锚 = 同目录 `consumers.md`。

### PLAN_REVIEW_MARKER

plan 审阅请求的 select title marker（`\x00TAIJI_PLAN_REVIEW:`，与 `UI_FORM_MARKER` / `GUI_WIDGET_MARKER` 同族 select 通道 marker）：pi-goal（plan 子扩展）的 `submit-review` 挂审批时以此 marker 为 title 发 `ctx.ui.select`（options[0] = `PlanReviewRequest` JSON：`{ docs, selfReview }`），runtime event-adapter 按 marker 检测后广播 `extension_ui_request`（planReview 标记，与 form 消息同构分流），前端审批条渲染三键审批（提交修订/确认执行/搁置）而非原始 dialog——marker 控制符 title 落入通用 dialog 会渲染成乱码。回传 `PlanReviewResponse` 判别联合（approve 无评论 / revise 必带 `{ quote, comment }[]` / dismiss 无评论）。

**代码映射**: `packages/extension-protocol/src/core/markers.ts`（常量）+ `core/types.ts`（payload/decision/comment 契约 SSOT）。

### record 派生视图链

会话持久派生态到前端 stateSnapshot 的统一通道（subagent/workflow 现役，plan-state 为第三员——plan-mode-redesign 方案 A）。链路：custom entry append → event-adapter `handleEntryAppended` 白名单 → interpreter record 联合类型 + 失效透传 → `SessionRecords.invalidateRecordEntries` 派生扫描（冷启动读盘与 live 更新共用同一份派生代码，live ≡ reload 构造性成立）→ publish 走 diff 基线 → message-bus `TOPIC_TABLE` / `STATE_TYPE_KEY_MAP` 分发 → 前端 store 订阅 + 切换/冷启动 RPC 首次拉取。三道运行时 customType 门 + 冷启动首次拉取全部要过，缺一则静默失效（三道门均为字符串判定，编译器不保护——加员时逐点核对）。

**代码映射**: `packages/runtime/src/infra/pi/event-adapter.ts` / `packages/runtime/src/services/session/session-records.ts` / `packages/runtime/src/services/message-bus/message-bus.ts`。

### Tool Approval
工具权限审批。Agent 执行危险操作（如写入文件、运行命令）前请求用户许可。用户回复是三选一：Allow（本次允许）/ Deny（拒绝）/ Always Allow（永久允许该工具）。

### Ask User（ask_user）

> **术语演进（2026-09 核对）**：原词条「Human Confirm」的代码符号已消亡，任务级用户确认统一到 ask_user 概念（主对话的 ask-user 工具与子代理的反向 UI 通道是同一交互侧）。

agent（主对话或子代理 run）在执行中请求用户输入/确认的交互。子代理场景的链路：引擎进程的 dialog/UI 请求经 engine-protocol v1 的 `host/askUser` 反向通道到达宿主（`packages/subagent-core/src/execution/ui/ui-request-handler-factory.ts`，dialog 类经 `dialog-queue.ts` 跨子进程串行），GUI 模式透传进宿主 UI 通道，以 extension UI 请求呈现给用户（富交互形态 = [统一表单协议](#统一表单协议ui-form2026-09-19)的 FormOverlay：选项/多选/Other/自由文本）。ask-user 包的 channel-handler 以 `ui_form` / `ask_user` 双通道名注册并双读 `formQuestions ?? questions` 入参（孙进程版本不可控的兼容范围）。用户回复不是简单的 allow/deny，可以是自由文本、修正指令或附加信息。

**Tool Approval vs Ask User**: Tool Approval 是权限控制（binary + always allow），Ask User 是任务级沟通（开放式输入）。

### Generating State
Session 级状态，表示 pi 进程正在工作（从用户发送消息到 agent_end）。由两个标志共同描述：
- `isGenerating` — pi 是否在处理中。发送消息时立即置 true，agent_end 时置 false。
- `streamingMessage` — 当前正在逐字输出的消息。由 pi 的 text_delta/thinking_start 等事件驱动创建。

两者可能不同步：isGenerating=true 但 streamingMessage=null 表示 pi 已收到请求但尚未开始输出内容。

> **术语演进（2026-09）**：`streamingMessage` 实体已消亡——流式态 = 末位消息 `status:'streaming'` + turn 级 `isStreaming` 派生；UI 活跃态 SSOT 是 `isActive`（含 pendingSend 空窗期，`packages/core/src/domain/chat/derive-status.ts` W1）。

### 统一投递（unified delivery，v3）

全部消息发送的统一投递服务：**一个内核 + 两个薄适配 + 唯一队列在 pi**。内核 = `packages/session-delivery/`（出站通道原语：lane / 受理出站 / 送达凭据申报 / 失败留队，零 pi 依赖零 fs 知识）；两个薄适配 = runtime 适配（`packages/runtime/src/services/session/session-delivery-registry.ts`，文本投递路径：submit 受理 + outbox 两态持久 + 撤销/编辑编排 + GUI 状态源）与 pi 内投递端口 DeliveryPort（`extensions/universal/notify/src/delivery-port/`，custom 通知投递路径唯一执行者：通知提交 + 投递日志 + 送达凭据 + 启动差集重放）。文本消息域持久态 = **outbox 两态**（未送达 pending / 已 delivered 无副本，见「outbox 单槽」词条）；通知域持久态 = 投递日志 session entry。**唯一队列 = pi 原生 steer / followUp 队列**（每 session 一份）——文本 `prompt(streamingBehavior)` 与通知 `sendMessage(deliverAs)` 同队 FIFO，忙时入队不拒；两档注入时机由 pi 队列原生出队承载，taiji 侧零时机代码。renderer 交互能力 = 提交（`delivery.submit`）、编辑预填只读取回（`delivery.peek`，返回条目全文 + segments 快照——队列行 preview 是截断文本，禁止当全文消费）、锚定原位编辑（`delivery.edit`，替换条目内容且排队位置保持不变）与渲染（`session.delivery` 状态广播），不做投递判定。

**投递方式判定（lane，runtime 单点）**：每条消息的投递路径判定 = runtime `laneOf`（session-delivery-registry.ts），判定源 = occupancy 派生——「回合进行中」（turn ∈ `ACTIVE_TURN_PHASES` = dispatching / generating / settling，shared 单点常量）→ steer；持有期 → queued（持有结束后自动投出），其中压缩窗口（occupancy.compacting）与交接在途（occupancy.handingOff）来自 occupancy 派生，撤回编排走 registry 私有 revoking 标志（session-delivery-registry.ts `currentHold`，不进 occupancy 派生视图通道）、同归 queued 非 occupancy 派生；其余空闲 → direct（立即成为对话流气泡）。settling（收尾中）纳入「回合进行中」由探针 P1 实测背书（pi settling 窗口 steer 受理正确）——回合结束瞬间的追问与生成中的行为一致，进队列区。

**envelope（投递信封）**：投递请求统一包装——payload（判别联合 text / custom）+ timing + 幂等键 id + 提交选项（送达凭据申报 receiptAnchor / onFailure 失败处置 / 通知域另有 collectKey 收取关联键）。机制统一、差异只在提交选项缺省值（text 缺省 = marker 凭据 + 失败留队；custom 缺省 = details-id 凭据 + 投递日志留痕）与端点能力（cancel / drain 管控面仅 runtime 端点）。失败处置词表收敛单值 `retain`（首败留队 + 显式上报，重试 = 用户重发同 id / 启动校验缺失重发，无自动重试循环）。

**期望注入时机（timing）**：提交方声明的注入档位，两档——`steer`（下一个回合边界：当前回合工具执行完、下一回合模型请求前）/ `followUp`（run 将停处延展同一 run）；agent 空闲时两档都立即起一回合。API 字段名 `timing`；内核包内零 pi 词汇词形（`interrupt-at-turn-boundary` / `after-run`），facade 层翻译。缺省 steer（2026-10-16 用户裁决）。

**实际注入时机（actualTiming）**：与 timing 对偶的实际发生形态——immediate（立即注入/入队）/ at-boundary（回合边界出队）/ at-run-end（运行结束出队），唯一例外 compaction-wait（压缩窗 pi 硬拒绝期间的提交侧等待，compaction_end 边沿重发同 id）。

**条目状态（wire 四态派生）**：内核持久两态（outbox 有记录 = 未送达 / 无记录且 pi 文件有 = delivered）+ attempted / lastError 字段派生 wire 四态——queued（未交通道）/ delivering（已交通道）/ delivered（送达回执命中）/ failed（lastError 在，首败留队上报面）。唯一状态源 = `@zhushanwen/session-core` facet 的 `projectDeliveryState` + `factsFrom*` 转移（主会话 outbox 与子代理 chat 承诺队列共用同一台机；`session.delivery` 状态广播是派生视图，`toFrameEntry` 单点调用共享投影）：pending 全量 + delivered 最近 50 条，撤销不进该派生视图（全文经 `delivery.cancel` reply 回草稿）。attempted 一经 true 单调不回退（收回重投也不清）。

**message_end 即 delivered**：送达判定 = `message_end(user)` 文本尾 marker 提取命中 outbox pending 记录 → removePending + lastDelivered 单槽换槽，即转 delivered（零 get_entries 逐条确认，用户裁决 2026-12-20）；通知路径 = `message_end` 命中 `details.deliveryId`。受理 = submit reply（runtime 签发 messageId + 初始 lane/state），受理 ≠ 送达——未送达事实由 outbox pending 承载，崩溃恢复归启动单槽校验。

**送达凭据申报（receiptAnchor）**：判定「送达了」的证据来源，提交方申报——`marker`（文本投递恒此档：出站文本尾 marker，message_end 命中即 delivered）/ `details-id`（通知：port 注入前把条目 id 统一写入消息 `details.deliveryId`，批形态逐项展平）/ `acceptance`（无回执锚点 agent 通路的受理即算保守档）。SSOT 在 [decisions.md ADR-0074](adr/decisions.md)。

**条目编辑通道（entry edit）**：队列区条目的原位编辑原语（chat-flow-consistency D6）——`delivery.peek` 只读取回（条目全文 + segments 快照，编辑预填；`found=false` = 条目已不在内核活跃集，放弃本次编辑并解除锚定）+ `delivery.edit` 原位替换（语义 = 替换指定条目内容且**排队位置保持不变**，条目 id 不变；收回-全部-保序重投是 runtime 编排内部细节，上层不可依赖）。协议形状锚 `protocol.ts` delivery.peek / delivery.edit 消息注释。

**unconfirmed 回执值**：`delivery.edit` 失败回执（`edited=false` 六值 reason 词表 `delivered` / `unconfirmed` / `cancelled` / `not-found` / `busy` / `persist-failed`）中的「投递状态未确认」——编辑竞态的注入悬空窗口（改草稿期间条目正被注入）、runtime 无权威证据等形态归此值，回执如实化「既未编辑成功也未确定送达」。前端失败处置同构：修改内容按普通新消息发出不丢（内容降级为普通发送），仅 toast 分型。协议形状锚 `protocol.ts` DeliveryEditReply 注释。

**marker 单形态（投递身份）**：文本投递路径身份唯一载体——runtime 出站时在文本尾追加单形态 ` <!--taiji:msg:<裸 uuid>-->`（空格分隔，保护 /skill: 首空格解析；`shared message-identity` 单源构造/提取/剥离，messageId 由 runtime 签发）；会话文件谁都不剥，LLM 视野由 context 过滤钩子剥（PS-118），显示层 shared stripMarkers 单源；旧 `u-<uuid>` / 换行形态只读兼容（提取/剥除面宽容，新写恒单形态）。出站尾附锚口径见 [decisions.md ADR-0077](adr/decisions.md)。

**启动单槽校验（verifyOutboxOnStartup）**：文本投递路径唯一恢复通道——读 outbox（pending + lastDelivered 单槽）按 messageId 查 pi entries / 会话文件：命中 → 删记录 / 清槽；缺失 → 重发同 id；查不到定论（pi 存活且忙）→ 推迟到下一 agent_settled 边沿重查（无时间窗，ADR-0190）。运行中残余不一致的边沿通道 = compaction_end（deferred 条目重发）与 agent_settled（deferred 校验重查），事件驱动非定时器。

**差集重放（replay，通知域）**：重启后按投递日志差集把未送达通知重新注入的恢复机制（通知域专有；文本路径恢复 = 启动单槽校验）——DeliveryPort 的 session_start 差集扫描（投递日志未终局条目重放）+ notify-reconcile 单遍驱动器（意图 entry 由扩展在 handleRespond 写、写序 = 意图→注销；`port.recover()` 差集补投，事件驱动非定时器）。切回边沿的跨域转发 = `extensions/universal/notify/src/delivery-port/reconcile-edge.ts`（共同依赖包内进程级注册槽）。

**投递日志（delivery log）**：通知投递路径耐久侧 = 待投记录 / 已投回执两列 session entry（port 经 appendEntry 写，schema v2 + v1 记录集存量兼容读）；持久化承诺先于投递尝试（受理前落盘）。

**持久化存储端口（DeliveryStore）**：内核磁盘端口——`persist / ack / loadUndelivered / loadTerminalIds / hasTerminal`（JSONL 追加行族）。现行服务对象 = 子代理 chat 承诺域（subagent-workflow 写侧，崩溃后 core 启动重放补投）+ 旧 `delivery-records/*.jsonl` 目录只读兼容；文本消息域持久态已改 outbox.json（两态，不经本端口）；通知域持久态 = session entry 投递日志（port 半区，落盘由提交层 appendEntry 前置兑现防双写）。

**compaction 状态标记**：port 提交放行判定——`session_before_compact` 置位 / `session_compact`、`session_compact_failed` 复位三事件维护；标记为真保留记录等待、边沿唤醒重投，为假 sendMessage 直达唯一队列（run 活跃入队不拒 / 空闲起回合）。文本侧 compaction 持有判定在 runtime 侧（既有机制）。

**collect 批量收取（phase 2，result-collect）**：agent 主动选择的一种消费模式——调 `collect_results` 工具（pending-notifications 扩展）阻塞等待一批后台任务终态并一次性收取结果，与 push（单条通知唤醒）相对；避免写「拉取」（与 ADR-0097 拉管义混淆）。`executionMode: sequential` 保证单在途 collect，timeout_ms 缺省 3_600_000，AbortSignal 中断捕获为正常返回（非抛错，返回值保留入历史）。

**收取关联键（collectKey）**：生产方在 `deliver` 提交时申报的稳定操作 id 集合（`DeliveryDeliverOptions.collectKey: string[]`）——单债权条目 = 其 pending:register 的 id（单元素）；managed 合批条目 = 批内全部债权键。挂起判定（键集与等待集相交）与收取（逐键展开）的匹配键集。

**债权键**：managed session 域概念——带 prompt 的 send_to_session / create_session 排队时登记的「完成通知义务」身份键（`sm-` 前缀 UUID）。两类：send 债权（消息完成即兑现）与 lifetime 死亡债权（create 恒返回、仅 session exited/deleted 时兑现、存活期恒活跃）；注册侧申报 kind 标记区分，collect 缺省等待集排除 lifetime 类。

**合批条目（managed 域）**：managed session 完成通知的生产侧合批形态——同一 (sessionId, reason) 且同批身份（settleSeq/deathSeq）的多笔债权折叠为一次 deliver：载荷幂等键 = 批内首个债权键、fulfills = 批内笔数，其余成员仅注销 pending。多键单终局：收取写一次 collected 终局、逐键展开共享。

**collect 挂起**：条目已落投递日志但暂缓进投递内核，留在端口挂起缓冲（deliver 入口按「键集 ∩ 等待集 ≠ ∅」分流）等收取或释放；纯内存态、无独立持久化——日志记录受理前已落盘，任何时点崩溃重启按未投递重放（挂起不丢）。

**收取（consume）**：collect 等待器取走挂起条目的载荷并写 collected 终局；命中条目按条目键集全量逐键展开、终局按日志条目写一次；收取过的条目构造性不可再投递（收取唯一性——recover 差集排除）。时序契约：生产方 deliver 可先于注销 entry 落盘（如 managed 合批的 flushBatch 顺序），到达回调在 deliver 调用栈内同步触发——consume 时点 type/outcome 允许 undefined，消费方须以等待结束后的最终回填为准（诚实缺省，不虚构终态）。

**collected 终局**：投递日志 ack outcome 新枚举值（结果已随 collect 返回到达 agent），差集重放视同已完结；collectRelease 解散等待集时未收挂起条目直通内核 flush（边沿即投——攒批窗已删）恢复 push。

**设计内等待（designed-in deferral）**：`port.send` 显式拒绝中表示「条目未被注入、等投递端下一边沿重提」的受理形态，载体 = SendReceipt 判别联合的 `{ accepted: false, deferred: DeliveryDeferReason }` 分支（词表内核单源导出：`merge-commit-hold` / `compaction-wait`）。_Avoid_：把这类拒绝称「失败」或「重试」——首败即停语义（ADR-0122）不适用于它；禁以裸字符串 reason 表达（判别联合是唯一合法形态）。

**未知键（unknown key，collect 域）**：活跃集 ∪ 投递日志键集 ∪ 曾注册集的补集——collect 的不可等待输入：不进等待集、不伪装 waiting，按 errors 逐条返回（CollectSnapshotEntry 第五态 `"unknown"`）。_Avoid_：用 waiting 态遮蔽未知键。

### Side Drawer（原 Side Inspector）

> **术语演进**：原 `Side Inspector`（terminology R4 计划改 `SideInspector`）在 v3 重构中收敛为 **Side Drawer**。v3 版更通用：不再限于运行时状态面板，而是 header 多 tab 通用容器。

Panel 联动的浮层抽屉。一个 header + 多 tab 容器，tab 承载不同实体：git（变更集）/ doc（命令文档）/ detail（文件详情）/ subagent（子代理只读对话流）/ bashTask（后台命令详情）/ plan（计划文档）/ btw（旁路线）/ workflow（workflow agent call 列表，回落载体——主入口浮层）。tab 枚举与状态 SSOT = `packages/core/src/domain/drawer/types.ts`。与 Panel 数据强耦合，从触发它的 Panel 内浮起，固定挂该 Panel，v1 不跨 Panel 覆盖对侧。

**容器归属规则**：内容按形状分家——竖长阅读型归右抽屉、横宽输出流归 Bottom Drawer（底抽屉）、全画布内容（网页 / workflow 图）归 Overlay（内容浮层）；归属声明唯一权威 = 容器注册表（`packages/core/src/domain/drawer/registry.ts`）。

**与旧 Side Inspector 的差异**：旧版三 Tab 是运行时状态面板；v3 版是通用容器，旧三 Tab 的运行时状态能力由 subagent/workflow tab + Flow-3 进度聚合承接。

### Bottom Drawer（底抽屉）

split 行（对话区 + 右抽屉）之下的全宽横向容器，横宽内容的家。唯一内容 = terminal（终端；终端面板内**多实例**——实例切换条可新建/切换/关闭，实例编号形如 `term:<会话id>:<序号>`，会话内序号单调递增且不复用。多实例是**终端面板内部维度**，容器仍不预设 tab 枚举——第二种横向内容出现时才加维度）。开关双入口：`` ⌃` ``（before-input-event 窗口级）+ PanelHeader 顶栏终端按钮，终端面板头部另有收起按钮（收起语义非销毁，实例保留）；默认高 35%、拖上沿可调（clamp 15%–70%）。开合态按会话分区不持久化，高度为全局布局值单键持久化。域模块 = `packages/core/src/domain/bottom-drawer/`，内容归属同读容器注册表。

### 终端实例（Terminal Instance）

一个会话内可并行运行的多个终端（各自独立 PTY 与输出缓冲）。标识 = **实例编号** `term:<会话id>:<序号>`：序号由后台（runtime）按会话维度分配、单调递增、实例关闭后**不复用**（防旧输出串进新终端）；枚举/归属校验一律取**精确前缀 `term:<sid>:` + 序号段数字校验（`^\d+$`）**，禁按冒号切分取段；由编号反解 sid / 序号则取最后一个冒号前的余段 + 数字校验（sid 域不含冒号由格式保证）。实例注册表与序号分配的**唯一事实源 = runtime**（重键后的 `ptyMap` 派生视图 + 会话级计数器），界面经 `terminal.list` 在三个触发点（⌘R 刷新 / 会话激活 / 世代变更重连）对账恢复。生命周期：主动关闭与自然退出（exit/崩溃）同语义（切换条移除 + 输出分区/写队列/模块级订阅三路径清理）；最后实例的关闭按钮为 UI 供养规则（可自然退出归零至空态）；会话删除与 runtime shutdown 均级联全量杀链。

**世代变更**：runtime 重启即注册表清空、序号从 1 重算（「全新世界」作用域 = runtime 进程生命周期）。界面判据 = **auth token 是否变化**（端口值不可靠——重启常落回原端口）；世代变更时终端域显式失效重置（清输出分区与切换条、清写队列状态机、模块级订阅先退订再清空），**同世代 WS 闪断不重置**。

### Overlay（内容浮层）

盖住全窗口的内容浮层，全画布内容的家（网页、workflow 图）。统一壳 = OverlayShell（AppShell 层挂载、`--z-modal`，88%×92% 圆角面板 + 遮罩 + 点遮罩/按钮两通道关闭；Esc 不在壳内——由键盘栈序编排器统一路由）。双内容 = browser（网页）/ workflow（工作流图），单例换内容（开新内容替换旧内容，不并开）；workflow 另在右抽屉保留回落 tab（固定家 + 显式双入口）。开合态 SSOT = `packages/core/src/domain/overlay/`（单例 `{ kind, payload }`）。

### Session Tree
pi session 文件（JSONL）中通过 `parentId` 构建的逻辑树结构。同一文件内可存在多个分支（fork 点），唯一的可变状态是内存中的 `leafId` 指针。taiji 通过 runtime 直接读取 JSONL 文件构建树，不依赖 pi RPC。

**术语映射**:
- Entry — JSONL 文件中每行一个 JSON 对象（message/branch_summary/label 等）
- leafId — pi 进程内存中指向当前活跃分支末端的指针，不在 JSONL 文件中持久化
- Navigate — 在同一文件内移动 leafId 到历史某个 entry（不创建新文件）
- Fork — 从历史某个 entry 创建新 session 文件，复制 root→entry 的路径
- Clone — Fork 的特例，在当前 leaf 位置复制完整路径

### ~~Panel Grid~~（v3 已废弃）

> **废弃说明**：v3 重构后窗口内最多双 Panel（主从模式），不再需要“全局 panel 缩略图网格”。鸟瞰形态已随 Overview 视图整体移除而消亡（见 [ADR-0084](adr/decisions.md)），会话统筹由 Sidebar Session List 承担。旧 `overviewVisible`/`toggleOverview` 等代码引用待清理。

~~全局面板网格视图。展示所有 Panel 的缩略图，类似 macOS Mission Control / Windows Task View。用于快速定位和跳转 Panel。~~

### Window
操作系统级 Electron BrowserWindow。v3 拓扑：窗口 (bg-base 平铺) 内含 `.app-shell`（flex + p-3），由持久 **Sidebar**（透明融合）+ 可切换的 **main** 区（float-panel 浮起）组成。main 区在 chat / settings 两 view 间互斥切换。支持多窗口。

**命名约定**: "Panel" 统一指 Session 的视口（即代码中的 `Panel` / `PanelLeaf` / `PanelTree`，`packages/renderer/src/stores/panel.ts`），不用于其他含义。

### 远程访问（Remote Access）
手机浏览器经局域网直连 runtime 的可选能力，默认关闭（纯回环监听，与既有形态一致）。开启后 runtime 绑定 `0.0.0.0`，同一端口同源托管移动壳构建产物（HTTP 静态范围 + WS）；WS 鉴权集合 = {per-spawn token} ∪ {remote token}（`remoteTokenProvider` 双态恒装配，每次握手热读文件）。配置侧 = 设置 →「远程连接」单页的服务端卡（开关 / token 轮换 / LAN 地址+二维码 / Tailscale 指引；同页客户端卡见「远程连接」词条），配置持久化 `<dataDir>/remote-access.json`（0600，main 原子写，关态留存）。**监听面切换 = 运行期热换绑，不重启 runtime**：开关由 main 落盘后经回环控制连接发 `runtime.remoteAccess` 帧（见「换绑」词条）；关态只踢非回环已认证连接（close 1008），回环连接保留。spawn 期初始绑定面 = argv `--remote-access`（无 env 通道，脚本直跑 / e2e 池等非 supervisor 路径不传 flag 即天然关态）；`--mobile-dist=<path>` 恒传（开 / 关都传，移动壳 dist 唯一来源，main 按运行环境解析：dev 仓库 dist / prod 打包资源）。**代码映射**：runtime `packages/runtime/src/transport/connection-manager.ts`（绑定地址 / 换绑受理 / token 集合 / 静态托管白名单）、组合根 `packages/runtime/src/index.ts`、main 配置侧 `apps/electron/main/remote-access/`、supervisor 拼参 `apps/electron/main/supervisor/process-control.ts`、面板 `packages/renderer/src/components/settings/remote-connection/`（`RemoteConnectionPage` = `ServerSection` + `ClientSection`）、契约 `packages/shared/src/remote-access.ts` + `packages/shared/src/remote-link.ts`。

### 远程连接（Remote Connection）
设置页的单页形态（导航项 id = `remote-access`，labelKey `settings.menu.remoteConnection`）：原「远程访问」「远程主机」两页合并为一页，server / client 的实现层语义不再进导航。页结构 = 服务端卡 + 客户端卡 + 页尾一行警示：服务端卡承载远程访问开关 / token 轮换 / LAN 地址与二维码 / Tailscale 指引（数据与机制见「远程访问」词条）；客户端卡承载远程主机存档、连接串与局域网扫描（见「局域网扫描」「连接串」词条；连接状态条挂侧栏、连接中才渲染，不在此卡）。载体 = `packages/renderer/src/components/settings/remote-connection/RemoteConnectionPage.vue`（`ServerSection` + `ClientSection`），挂载点 = `SettingsModal.vue` 的 `view === 'remote-access'` 分支。

### 换绑（runtime.remoteAccess）
远程访问开关的运行期监听面切换：main 先把开关权威值写入 `remote-access.json`，再经回环控制连接向 runtime 发 `runtime.remoteAccess` 帧（`{enabled}`，类型常量 `REMOTE_REMOTE_ACCESS_FRAME_TYPE`）；runtime 在 `connection-manager` 内 close 当前监听 socket → 按 enabled 重 listen（`0.0.0.0` / `127.0.0.1`），已升级 WS 连接全部存活，结果以 `runtime.remoteAccess.ack`（`{ok, bound:'lan'|'loopback', detail?}`）回执。失败分派（main 侧，`apps/electron/main/gateway/bridge-handlers.ts`）：detail 含 `in-flight`（另一帧在途，本帧未受理、监听态未变）或 `reverted-to:`（runtime 已回滚原绑定面）→ 恢复点击前开关值；其余（回滚也失败的 fatal / 帧不可达）→ 回查 `/health` 绑定面（开态才自报 `app:'taiji'`）后按事实落盘；不可知（null）→ 按最严态（关）落盘并显式标注「监听态不可知」。换绑有在途串行化（并发第二帧直接拒），listen 失败立即回绑原绑定面，不留无监听残态；token 不从点击前快照回写（等待窗内可能已轮换）。

### 局域网扫描（LAN discovery）
设置 → 远程连接页的扫描行：用户触发一次性 `/health` 探针发现同网段 taiji 主机（无周期轮询、无后台常驻）。执行方 = main（`apps/electron/main/remote-link/lan-discovery.ts` + gateway 的 `rl:discover` 处理器），renderer 不出网；探测目标 = 本机网卡 IPv4 × netmask 推得的地址集，单探超时 300ms（远程网络调用超时，ADR-0190 白名单①）、并发上限 256，判定只采信 `app === 'taiji'`（局域网响应不可信：伪造只造成误标，无权限提升——后续连接仍需 token 鉴权）。相位三态：`idle`（未扫）/ `running`（一次在途，重复触发被拒）/ `done`（终态）。结果行（`DiscoveredHost`）经 renderer `useRemoteLinkStore` 的 `discovery` 分区消费（running 期逐台渐进追加、done 用 invoke 终态快照整表替换），点击一键带入连接表单（token 仍需手填/粘贴）；本机命中标 `isSelf` 不可连。扫描结果不落盘（重扫秒级，缓存属补偿性猜测，ADR-0122 ②）。

### 连接串（connection string）
`taiji-connect://<host>:<port>/<token>` 形态的远程 runtime 连接凭据串，内嵌 token 明文（权衡 = 一次传输、可撤销：server 端轮换 token 令旧串即刻失效）。解析/生成纯函数单点 = `packages/shared/src/remote-link.ts` 的 `parseConnectionString` / `formatConnectionString`：任一段不合法整体返回 null（不部分放行）；host 从宽（非空、≤ `REMOTE_HOST_MAX_LENGTH`、不含空白与 `/`，支持 `.local` mDNS 名；IPv6 括号形式不支持）、port 必须 1-65535、token 复用 `REMOTE_TOKEN_HEX64`（与 server 生成判据同源，防「能保存、连不上」）。入口三条：连接对话框粘贴框、设置页客户端卡粘贴框、扫描结果行「连接」带入（粘贴非唯一入口）。粘贴解析后直接进连接表单且地址锁定只读（换主机须重新粘贴，M2 E26②）；保存无勾选恒自动——连接成功即存档为远程主机（`<dataDir>/remote-hosts.json`，token 经 safeStorage 信封，不可用时明文兑底 + 响亮告警）。

### 移动壳（mobile shell）
`@taiji/mobile-renderer` 构建出的手机 web 客户端（浏览器运行、触控交互），与桌面 renderer 并列的双壳成员（拓扑见 [renderer-package-topology.md](architecture/renderer-package-topology.md)）。连接装配：WS URL 从 `location.host` 同源派生、凭据经 PlatformPort.storage（localStorage）持久、storage/webSocket 为真实实现；bootstrap 先挂载后连接（首屏任意时点非空，三态 = 骨架/验身入口/失败指引）。UI 主体 = 三目的域（会话/进行中/设置，BottomNav 切换）+ 聊天详情页（路由状态机五态驱动 + popstate 系统返回接管，不引 vue-router）+ Sheet 族浮层（FormSheet/PermissionSheet/NewTaskSheet/ModelSheet/CommandSheet/SubagentSheet/SessionActionsSheet，sheet-manager 单例互斥）；业务逻辑复用 core 业务域，展示复用 ui 共享组件（markdown 渲染链模块、移动尺度层 mobile-tokens 与被 ui 组件消费的 locale 域文件已下沉 ui 包，双壳共享单源；ChatView 族经 density 注入呈现移动形态，桌面路径不变）。能力边界：plugin view 全集 / terminal / 文件树 / git 面板不在移动壳；图片粘贴降级为文本占位（`[图片粘贴：需桌面环境]`）、mermaid 图表占位呈现、hover 类消息操作不可用（触屏不可见，F13 重试走独立失败条）。壳间禁止互相 import。

### 目的域（purpose domain）
移动壳信息架构的一级分区：**会话**（列表/搜索/分组/未读）、**进行中**（回合面板/待办聚合/子代理/队列）、**设置**（偏好/连接信息）三域，BottomNav 承载互斥切换；聊天详情页不占目的域（全屏 + 顶部返回，popstate 回来源域）。载体 = `packages/mobile-renderer/src/shell/route.ts` 五态路由状态机（connect/sessions/activity/settings/chat，转移表显式、表外 fail-fast）。

### 进行中（Activity Screen）
移动壳「进行中」目的域的聚合屏（`packages/mobile-renderer/src/screens/ActivityScreen.vue`）：当前回合面板（计时/步数/子代理数，客户端派生 §6.21）+「需要你处理」（全部会话的可归属待办 + 无归属全局区，聚合口径 = 回合主体只看活跃会话、待办与导航计数聚合全部会话）+ 运行中子代理行（点击直落详情）+ 排队消息 + 四空态。底部导航计数角标与聚合区消费同一 computed（同源构造性一致）。

### Sheet（移动壳浮层原语）
`@taiji/ui` 的移动端浮层原语（底部滑出面板），移动壳全部浮层的唯一出口——禁止手写 `fixed inset-0 z-*` 浮层（L0 grep 机器检查）。壳侧经 sheet-manager 单例互斥消费（同一时刻至多一个活动 Sheet，打开新的先关旧的；八名封闭词表：form/permission/newTask/model/command/subagentList/subagentDetail/sessionActions）。聚焦管理与退场动画由原语承载。

### resume 世代（resumed 申报键；[Batch C-6] 原申报键 reviveEpoch，磁盘旧键读侧回落一代）

pending:register entry 的可选布尔申报键（ADR-0202）：写侧自述「本条是该 id 的**复活登记**」——终态翻活续跑（subagent record 冷查复活 / message 续聊翻边 / workflow 同名成员复用 / run resume）复用同一 id 重新进入运行态时的第二次及以后登记。差集判据据此分两档：申报条目按世代抵消（世号 = 该 id 第 n 条 register；注销上界 = 注销落盘时点已登记世数；覆盖 = 上界 ≥ 世号），未申报条目保持历史全局抵消逐字兼容。为什么需要：注册表早年按「id 全局唯一 ⇒ register 只出现一次」建设，复活登记被去重门吞掉 + 早先注销全局抵消 ⇒ 差集漏计运行中实体，goal 的 agent_end 防线据此放行 continuation（「有空闲就催、催了停不下来」死循环）。规则本体单点 = `packages/extension-protocol/src/pending-entries.ts`（落盘契约 + 世代判据）；写侧申报点 = `packages/subagent-core`（回合开始 startRound / workflow 成员复用 / run resume；close 与 model-switch 冷查**不申报**——不跑回合无配对注销）；listener 落盘透传 + 「id 仍活跃时申报视为同世重复广播」守卫 = `extensions/universal/notify/src/index.ts`。

### 待回答条（pending form bar）
聊天输入区上方的待办入口条（remote-use-mobile-v2 §6.5/§7.1 输入区固定顺序之一）：form/planReview/dialog 三型请求任一在场时呈现（黄色提示色），点击打开 FormSheet 作答；ask-user 表单在场时 Composer 隐藏（互斥面仅 ask-user，planReview/dialog 与 Composer 并存）。数据源与「进行中」页聚合区、底部导航计数消费同一份待办状态（sessions-runtime 待回答覆盖读口 + companion-bridge 分区，同源构造性一致）；作答回传通道与桌面一致（extension.ui_response / dialog queue 双源路由）。

### remote token
远程访问的持久凭据：64 位 hex 小写字符串（32 字节随机值的 hex 编码）。main 生成与轮换——重写 `remote-access.json` 即生效（runtime 每次 WS auth 握手热读文件，轮换不重启 runtime、不中断在途 turn）；文件缺失/损坏 → remote 集合为空退化为仅 spawn token（fail-closed）。存量已认证连接不随轮换踢除（auth 只门禁握手）——「怀疑泄漏」的完整处置 = 面板轮换（断新接入）+ 关闭远程访问开关（踢非回环已认证连接，close 1008；回环连接保留）。移动壳侧 token 经验身成功才写 localStorage（key `taiji.remote-access.token`）；URL query 携带的 token 验身失败**不动**既有 storage（坏链接不毁好凭据），storage 来源验身失败才清空（落 token 输入视图重扫恢复）。

### profile 连接策略（connection profile）
连接发现三分支中的远程形态，形态判定收敛在 `packages/core/src/transport/use-connection.ts` 的 resolveConnectionMode() 薄谓词（init 首连 / HMR 重连 / retryRuntime 三处消费；连接目标解析留在各分支原地）：**本地 = IPC** 端口发现（electronAPI 有值）、**远程 = profile**（移动壳）、**mock = VITE_MOCK**。profile 的注入实现 = `packages/mobile-renderer/src/platform/connection-profile.ts`：凭据采纳顺序 = URL query `?token=`（显式携带的新凭据 = 用户新意图，验身成功落 storage 并 `history.replaceState` 抹地址栏）→ storage（验身过的持久凭据，跨 runtime 重启免重扫）→ 皆无（不带凭据发起连接，runtime fail-closed 拒绝 → `onAuthRejected` 信号 → token 输入视图）。auth 被拒时移动壳抑制全部自动重连触发点（退避重连 + visibility 切前台主动重连）；连接失败（非凭据失败）维持重连等待态，不落 token 视图。

### Run record 事件流（workflow 域）
workflow run 的唯一持久化：`<dataDir>/ext-sessions/<mainSessionId>/workflow/runs/<runId>.record.jsonl`（分区键 = run 创建记录的 mainSessionId 字段，session 存储树域 10，ADR-0151），append-only JSONL 逐行记录 run 生命周期事件（[ADR-0082](adr/decisions.md) 对齐 pi 后 9 事件：`run-created / phase-started / agent-started / agent-retrying / agent-settled / phase-settled / run-interrupted / run-resumed / run-settled`，事件行携带单调 seq；`run-created` 带 scriptSource 全文、`agent-settled` 带 result 全文与 sessionFile）。`agent-started` 载荷携带 `phase?`（call 归属快照——fold 推导无需回溯转移事件）与 `memberSubagentId?`（[D6] 绑定字段——同名续写路由）；阶段 0（ADR-0213）起另携带 `callSite`/`dispatchChain`（worker 事件捕获的脚本相对 (line,col)，DAG 挂接唯一事实源）与 `agentRef`（= opts.agent，模板名显示）；`phase-started`/`phase-settled` 是 phase 状态机转移事件（[D3]——worker 模板 `phase()` 经 postMessage 写入 record，异步丢失窗口由 fold 自愈规则承接）。run 生命周期四态 + interrupted 暂停态（`created → running → settling → terminal`；`running/settling → interrupted → resume → running`）——interrupted 非终局（`run-interrupted` 转移事件，可续跑）；终局 outcome 四值 `done/failed/cancelled/time_limited`。manifest（`<runId>.json`）降格为 run-settled 终局事件的派生缓存。判读 = record fold 唯一权威（注册表派生视图 / 终局诊断引用 / resume 资格全部折叠）。由显式状态机单点写入（terminal-actions.ts 的 dispatchRunTrigger 单写者链），引擎不直接写。无主 run 的磁盘清理走对账清理（裁决点 7：引用集三代解析 + 宽限窗——run 数据生命周期跟随 session 归属）。

### run/record 状态词表（W2 收敛 + 生命周期重构，[ADR-0080](adr/decisions.md) / [ADR-0082](adr/decisions.md)）
run 与 record 两域状态词表的单源口径，消费方按维取值、禁止跨维混用：

- **run 域两维正交**：lifecycle 维 = `RunLifecycle` 四态 + `interrupted` 暂停态（`created/running/settling/terminal` + `interrupted`——dispatched 已并入 running（两态行为相同且零消费方，[ADR-0082] D2）；`packages/subagent-core/src/orchestration/run-events.ts` 的 `RUN_MACHINE` 机器声明（@zhushanwen/state-machine，[ADR-0152]）唯一裁决，表外转移 fail-fast）；outcome 维 = `RunOutcome` 五值（`done/failed/cancelled/time_limited/partially_succeeded`，`ALL_RUN_OUTCOMES` 单源，[ADR-0159]——partially_succeeded = run 终局吸收成员交付：存在失败成员且存在非失败成员、或无失败但产物契约部分满足；run 级终局 budget_limited/time_limited/cancelled 优先于成员集合派生），outcome 仅 terminal 出现。`interrupted` 不是终局——是「执行中断、无活体」的 lifecycle 暂停态（running/settling → interrupted：崩溃收编 / terminate 被动失联（resume 来源 run，[ADR-0082] D11）；interrupted → running：resume），自动终局化写入方已随 abandon 移除消失（[ADR-0082] D9），中断来源细分由 `run-interrupted` 事件 errorCode 承载（`crashed` / `terminated` / `startup-sweep`；历史成员 `interrupted_abandoned` / `idle-evicted` 保留只读解析）；`cancelled` 保留「用户主动取消」语义，显示侧「已取消」（主动）与「已中断」（被动）禁混用。旧 `RunStatus` 两态机（running|done + `state.status`/`state.reason` 快照字段）降级 v1 兼容层（W4 sunset——退役版本：给兼容旧格式的代码预先定下的删除时点），禁止作活体终局判据或载荷源。
- **record 域三维正交**：lifecycle 维 = `SubagentStatus`（running|idle）× 停因维 = `StopReason`（上一回合落定语义，由 `subagent-settled` / `subagent-turn-ended` 事件承载，展示排障 + 占用资格判定）× 结果维 = outcome（回合结束参数 `TurnOutcome` 为独立实体字面量 `completed/failed/cancelled`——原 `Exclude<RunOutcome,"interrupted">` 派生别名随 interrupted 移出 RunOutcome 取消，[ADR-0082] 实施期裁决：execution/subagent-record 域写入值不变）。停因维自 [subagent-observability]（[ADR-0158](adr/decisions.md)）起**只存事实不存推断**，三层词表：引擎原值 `stop/error/aborted`（回合结束写入值域 `TURN_TERMINAL_STOP_REASONS`——settleTurn 存引擎停因原值）+ 宿主中断族 `interrupted/interrupted-by-restart/interrupted-by-parent/reopened`（宿主打断时引擎没机会报停因的事实词，失联清点补写复用 `interrupted-by-restart`）+ 迁移期旧值 `completed/failed`（旧推断值存储位退役中——历史事件解析按解析词表纪律放行，「没报错 = completed」写入判据已废除）；「正常收尾」是派生展示词（引擎停因 = stop 且无失败分类），不再独立存储独立写入。全枚举 `STOP_REASONS` 共 16 值（归档族 `ClosedReason` 可写 6 值 + disconnected（读侧兜底）+ 前三层（引擎原值 3 + 宿主中断族 4 + 迁移期旧值 2））。翻边判定收进 `packages/subagent-core/src/execution/domain/subagent-status-machine.ts` 的 `permanentSessionStatusMachine` 机器声明（@zhushanwen/state-machine，[ADR-0152]），意图原语族仍是唯一写入口（C-data-20），表外拒绝经原语转 return false（两态 CAS 语义保形）。
- **派生视图相 ≠ 状态**：注册表派生视图 = record fold 四相（missing/active/terminal/interrupted，`run-registry.ts` 的 `RunRegistryPhase`）——interrupted 相是派生视图判读（`run-interrupted` 转移事件已写入 record，或事件流停止且活体未命中的 host-died 判读），对应 lifecycle 暂停态而非终局（[ADR-0082] 后派生视图相与 lifecycle 同构，interrupted 相可流转回 active）。manifest 的派生视图持久化格式（record 终局事件的派生缓存，单一生产者）不计入消费方状态词表口径。

### 介质归位（run/record 运行态持久化，W1）
run 与 record 的运行态数据持久化形态（[ADR-0094](adr/decisions.md) / [ADR-0082](adr/decisions.md) D1）：**事件流是唯一事实源**——run 侧 = record 事件流（`<runId>.record.jsonl`，[ADR-0082] D1 由旧事件流更名并升格：全文入事件、state 快照删除），record 侧 = 事件文件 `<recordsDir>/<sa-id>.events`（无 .jsonl 后缀，既有 .jsonl 扫描器结构性忽略；首行 `{"type":"subagent-events"}` 头行自描述）。子术语：

- **注册条目 / 终态条目**：主 session JSONL 里每实体只写的两条小 entry（v:2，kind 判别 registered/settled，customType 不变）——注册条记身份与锚点（诞生时写；workflow-record 族携带 recordPath 锚点），终态条记终局与摘要（结束时写，含 result 全文与 engineHandle 双键）。旧读者按版本门跳过 v2。
- **落盘键的旧词裁决（已完成）**：事件流升格前的旧词在代码符号与落盘键里的残留已全部改成现行词，不做迁移、不留兼容读——项目未上线，不存在需要兼容的 v1 数据。三处落盘键现状：事件文件头行 = `{"type":"subagent-events"}`（`SUBAGENT_EVENTS_HEADER_TYPE`，`subagent-events.ts`；旧头行 `record-events` 与三代旧事件名 `record-*` 读侧兼容识别、写侧只写新名——[Batch D] 事件词根改名兼容读，映射归 `LEGACY_SUBAGENT_EVENT_TYPE_ALIAS_MAP`）；engineHandle 落盘键 = `engineHandle.sessionRef`（SDK `EngineHandleData`/`ResumeAnchor` wire 契约与 core record/manifest/entry 形状同源；[引擎事件流水退役] `eventsPath` 已删，存量记录的该键读侧结构化忽略）；workflow-record 注册条目锚点键 = `recordPath`（record 流路径，D16③ 后锚点语义 = `<runId>.record.jsonl`）。
- **落盘汇总 / 索引**：折叠结果的落盘副本（record 侧 manifest、run 侧 manifest、`.binding`、`sessions-index.json`）。三条硬性质（可删 / 带水位 / 无独有字段）与逐项现状见 [落盘汇总（不用重放事件流就能直接读）与索引](#落盘汇总（不用重放事件流就能直接读）与索引)。`.alive` 是操作租约，不计事实源。
- **事件流增量读**：从上次读到的位置（offset）继续读新增事件行的增量读取方式（`packages/subagent-core/src/execution/persistence/event-tail.ts`，run 与 record 两域共用）——runtime 内存派生视图的增量喂入源之一（另一源 = pi entry 游标）。
- **收编**：把「有注册记录、无终态记录」的实体判定为中断并补齐记录的动作（本域领域词）——run 侧 = 落 `run-interrupted` 转移事件转 interrupted 暂停态（[ADR-0082] D15：壳侧 recoverCrashedRuns 与 runtime startupSweep 两链经终局编排单一入口），record 侧 = 幂等追加终态事件；事件流重放后幂等追加。`recoverCrashedRuns`（崩溃孤儿收编链）与 `rebuildRunFromRecord`（resume 正常路径的聚合重建侧——fold 判 resume 资格、重建供 worker 接管的完整聚合）均经调用链甄别为现役机制非补偿残留，保留。
- **惰性兼容读（run 侧存量）**：run 侧旧格式两件套（`.events.jsonl` + `<runId>.jsonl` 快照）无兼容读——不读、不写、不主动删（[ADR-0082] D1 历史数据处置，随裁决点 7 清理自然消亡）；subagent-record 的 v1 全量快照兼容层已整体删除（无 v1 数据）。
- **保留窗口**：事件流的显式保留期限（默认 30 天）——窗口内全保留，窗口外的终态实体由统一保留维护回合清理（折叠终态资格判据；cap=50 已废除）。

### 事件流（唯一事实源）

run 与 record 的状态变化唯一落盘形态：append-only 文本流，逐行一个事件，行带单调 `seq`。

- record 侧 = `<recordsDir>/<sa-id>.events`（首行 `{"type":"subagent-events"}` 自描述；六类事件 `subagent-created` / `subagent-turn-started` / `subagent-turn-ended` / `subagent-settled` / `subagent-reopened` / `subagent-model-override`；旧名 `record-*` 三代兼容读，写侧只写新名；[bound 事件退役 2026-12-20] 原 `subagent-bound` 退役——锚字段并入 `subagent-created`（创建即知：sessionFile / engine / engineHandle）与 `subagent-turn-ended` / `subagent-settled`（晚知），存量旧文件里的 `subagent-bound` / `record-bound` 行第四代兼容读折算进锚槽位）；
- run 侧 = `<dataDir>/ext-sessions/<mainSessionId>/workflow/runs/<runId>.record.jsonl`（九类事件，见 [Run record 事件流](#run-record-事件流workflow-域)）；
- **单一写者**：状态变化只能追加事件，其它模块禁止直写盘上派生视图（写侧检查 `scripts/check-record-write-surface.mjs`）；
- **崩溃安全**：只追加、不原地改，尾部损坏按 [事件流损坏形态](#事件流损坏形态半写--坏行--截断)处理，不需要跨文件事务。

**遗留符号改名（已完成）**：事件层的历史符号已全部改成现行词——`JsonlEventStream`（`shared/jsonl-event-stream.ts`）/ `SubagentEventsWriteFace` / `SubagentEventFoldState` / `event-tail.ts` / `SessionEventProjection`（runtime `events-projection.ts`）；引擎事件流水写侧接线模块已随引擎事件流水退役删除。同族收尾批（record 域与 runtime 派生视图）已完成：record 域事件词族现行词 = `SubagentEvent` / `SubagentEventInput` / `SubagentEventHeader`，流式读口 = `SubagentEventStream` / `createSubagentEventStream`（接口对齐 run 侧单写者纪律，基座仍是 `JsonlEventStream`）；runtime 派生视图现行符号词 = `EventProjectionSources` / `initialEventProjectionSources` / `mergeEventProjection` / `onEventProjectionChange` / `eventTailerRecheckMs`。事件文件首行头行的 type 判别值 = `subagent-events`（`SUBAGENT_EVENTS_HEADER_TYPE`，落盘格式）。

### 折叠（fold）

按 `seq` 顺序重放事件流、得到实体当前状态的动作。它是「事件流 → 状态」的唯一推导方式，也是判读权威——注册表派生视图、终局诊断引用、resume 资格、保留窗口资格都由折叠结果裁决。

**唯一实现原则**：折叠与状态词表只有一份实现，runtime 内存派生视图、core 查询范围、扩展与 session-reader 一律复用它，禁止各自再写一份「从事件算状态」的代码。

### 落盘汇总与索引

落盘汇总 = 把折叠结果写到盘上、免去每次重算的文件（不用重放事件流就能直接读）。判断它是**索引（缓存）**还是**第二份事实源**，用三条硬性质：

1. **可删**：整目录删掉后行为不变，只有性能下降；
2. **带水位**：自带「派生自事件流的哪个 seq / 内容摘要」，读时对不上就回落事件流重建；
3. **无独有字段**：它有的字段，事件流必须有。

| 载体 | ① 可删 | ② 带水位 | ③ 无独有字段 | 现状 |
|---|---|---|---|---|
| `sessions-index.json` | 是 | **是**（每条带该 jsonl 的 mtime+size，消费点 `subagent-store.ts` 逐条比对，不匹配即重探测） | 是 | **三性质齐备**——唯一的纯索引 |
| manifest（`<sa-id>.json`） | 是（惰性通道 + boot 回合双重建） | **是**（`eventsStamp` = 派生自 `<id>.events` 的 mtime+size，写点先事件后派生视图构造性新鲜；读侧不匹配即跳过回落重建） | 是（`stopReason` / `turns` / `totalTokens` 已随读侧换源由 `subagent-settled` / `subagent-turn-ended` 事件承载） | **三性质齐备的落盘汇总（不用重放事件流就能直接读）**；跨包读侧（session-reader 只认它）是整体退场的挂起点 |
| ~~`.state` 落定~~ | — | — | — | **已删除**：落定由 `subagent-settled` / `subagent-turn-ended` 事件承载（写侧、读侧、戳与常量全部退场；快路径走索引落定，重建路径走折叠） |
| `.binding` | 写点退场后可达 | 戳（写侧覆盖写变 mtime，缓存键职责） | 是（身份域 + 统计域已全部入事件载荷） | **读侧已全部换源事件流折叠**（身份 = `identityFromFold`、统计 = `receiptStatisticsFromFold`、resume 基线 = `baselineStatisticsFromFold`）——binding 只剩写侧（spawn 回填 / settle 快照 / reopen merge）与负缓存击穿戳；写点退场 = 后续批次 |

**终态目标**：只有索引存在，且三性质齐备；其余载体删除。

**`.state` 退场已完成**（记录于此以免后人重复排查）：写函数族 / 读函数 / `statStateStamp` / 三个后缀常量与 `SidecarStat` 已从 `state-marker.ts` 删除；`markResumed` 不再清理旧终态文件（磁盘终态由事件流决定，重开由 `subagent-reopened` 事件表达）；12 处测试 fixture 迁到事件播种（helper `execution/__tests__/helpers/seed-terminal-subagent.ts`），纯旧兼容用例随其被测对象一并删除。

**索引承载终态落定的裁决**（换源时不可回避）：终态域（`stopReason` / `turns` / `totalTokens`）换源到折叠后，索引快路径**不能**去读每条记录的事件文件——那正好废掉索引存在的理由（冷启动零内容读取）。因此索引条目必须自己承载终态落定，且它的水位要覆盖**事件文件**的 stat（今天只盖 jsonl 的 mtime+size：回合落定写在 jsonl 末次写入之后，只比 jsonl 会漏掉落定变化）。两条路径：① 索引条目加终态字段；② 水位扩到 `jsonl + <id>.events` 两个 stat。**两条路径均已落地**：索引条目自承落定（`receipt` = stopReason + endedAt；v3 起再加 `turns` / `totalTokens`——统计域随读侧换源由折叠承载，索引自承后快路径零内容读取即可回答「为什么停/何时停/停时多少量」），`INDEX_VERSION` 升到 3；round 不入索引（既有缺口，消费侧登记，下回合戳变化重探补齐）。

第 ② 条路径的改动范围（动手前先看这里，别低估）：事件戳属于缓存键，而缓存新鲜度判定是中心面——连带影响 `isFreshCache`、负缓存条目、以及索引派生视图 `projectIndexEntries` 的正/负两类条目。**已完成**：`FileStamps` 去掉 state 维（现为 `jsonl` + `binding`），事件戳落在 `FileCacheEntry.events` 并由 `isFreshCache` 作为第四维比对；索引条目承载事件戳（`eventsMtimeMs` / `eventsSize`）与终态落定（`receipt`），`INDEX_VERSION` 升到 2。

### 身份绑定（`.binding`）与写权（`epoch`）

`.binding` = 每子会话一个 sidecar（`<sessionFile>.binding`），记 subagent id ↔ 会话文件映射。旧名 `.record-binding`（[Batch D] 改名前存量）由读侧回落兼容读（不迁移不改写），删除级联名单新旧两名并收。**读侧已全部换源事件流折叠**（[② 读侧换源]：身份 = `identityFromFold`、统计 = `receiptStatisticsFromFold`、resume 基线 = `baselineStatisticsFromFold`，`.binding` 读函数零生产读路径）——binding 只剩写侧（spawn 回填 / settle 快照 / reopen merge-or-create，best-effort）与缓存键戳职责（写侧覆盖写变 mtime，负缓存击穿）。写点退场 = 后续批次，退场后该文件删除。

`epoch` = 写权世代计数，随写权取得递增，用于判定过期写者（`acquireWriteLease` 一族）。

### 记录谱系字段（origin / mainSessionId / parentSubagentId / depth）

判读 record 归属与嵌套深度的四件套：`mainSessionId` = 根会话（跨 tree 归属判据）、`parentSubagentId` = 直接父 record、`depth` = 嵌套层数（`MAX_FORK_DEPTH` 上限判据）、`origin` = 诞生来源（工具调用 / workflow 成员 / resume 等）。查询范围按 `mainSessionId` 过滤，禁止跨 tree 混读。

### 回合（turn）与回合事件

record 的执行单位：一次「派发 → 回收」= 一回合。`subagent-turn-started` 记回合起、`subagent-turn-ended` 记回合结束（带 `stopReason` / `endedAt` 与晚知引擎锚字段）。引擎会话锚（`sessionFile` / `engine` / `engineHandle`）随 `subagent-created`（创建即知）与 `subagent-turn-ended` / `subagent-settled`（晚知——fork 运行中发现 / zcode 回合末回填）落盘（原 `subagent-bound` 事件已退役，旧文件读侧折算）。回合是终局进度与统计（`turns` / `totalTokens`）的聚合单位。

### 回合落定（lastTurn）

一回合结束后留下的执行事实快照（`Subagent.lastTurn`，wire 载荷形状 `SubagentLastTurn`，`packages/shared/src/subagent.ts`；写点 = `subagent-store-turns.ts` settleTurn 经 `subagent-turn-ended` 事件承载）：`engineStopReason`（引擎停因原值 stop/error/aborted）+ `failure`（失败分类，成功回合/被接管回合不写）+ `result`（结果摘要锚，≤200 字；空串 = 无文本输出非异常——轮终展示摘要通道，全文只经 `Subagent.result` 的 v2 终态条目）+ `turns` / `usage`（最终尝试值，失败尝试不计入——经 `retryAttempts` 计数与 auto_retry 事件可查）+ `promptDisposition`（被接管标注）+ `observations`（观察性事实数组，如「结构化输出未调用」）。回合落定**只存事实，推断词只派生不存储**（[ADR-0158](adr/decisions.md)）：查询入口（`subagent_manage list`）、回合应答通知、renderer 失败红点判据（红 = `lastTurn.failure` 非空且非 `user.cancelled`，SSOT `packages/renderer/src/lib/subagent-bucket.ts`）全部读回合落定事实字段；占用判据 = `running && stopReason === undefined`（回合落定已写 = 本回合不在途的等价信号）。运行时行为断言先验证红线：任何「回合落定会写 X」的声称以 `subagent-store-turns.ts` 实装为准。

### 结果（Subagent.result）

子代理会话的最终结果全文（`Subagent.result`，wire 字段）：唯一来源 = v2 终态条目 `result`（**末 user 后窗口**规则，与 `session_read {action:"result"}` 及冷重建 `reconstructFromFile` 同源——`@zhushanwen/session-core` facet `readResultWindow(foldTranscript(entries))` 是唯一实现）。轮终 200 字 `resultSummary` **不冒充** `result`（轮终未 settled 时 `result` 为 undefined，摘要只经 `Subagent.lastTurn.result`）。多轮续聊只含末轮正文；无 user 时窗口起点 0（取全部 assistant）。

### 失败分类（FailureCause）

回合失败时的结构化死因（`packages/subagent-engine-sdk/src/protocol/contract-types.ts`，引擎协议词表家址——原位替换 `AgentFailureKind` 三值分诊词表，后者保留为 `@deprecated` 历史解析兼容）：五维正交 `class`（`provider / harness / agent / engine / user`）× `kind`（封闭登记词表：`provider.rate_limited` / `provider.protocol_unsupported` / `agent.no_deliverable` / `harness.turn_budget_exhausted` / `user.cancelled` / `engine.*` 透传族）× `retryable` 三态（`true` = 等待后重发可恢复 / `false` = 重发必然同样失败 / `"conditional"` = 条件恢复——等限额重置窗口或人/账户先动作）+ 可选 `retryAfterMs` + `raw` 原文。由引擎收尾边沿一次产出写入回合落定，下游只读不可替换；cause 优先级严格递减 provider 事实 > harness 预算/契约 > agent 行为 > engine 崩溃。分类输入是结构化字段（pi 事件 `diagnostics` / `rawStopReason` 保留 + openai 兼容层 status 前缀与 body 业务码机读主通道），文案子串匹配退役为兜底；`retryable` 必须由 provider 业务码层裁决，禁止仅按 HTTP 状态码判可重试（429 不全可重试——欠费/套餐到期同样走 429）。

### 债权结清（SettlementReason）

subagent 回合等待债权的结清状态词表（封闭五值 `completed/failed/cancelled/lost/no_result`，`packages/extension-protocol/src/pending-entries.ts` 的 `SETTLEMENT_REASONS` + `packages/subagent-core/src/shared/run-vocabulary.ts` 的 `ALL_SETTLEMENT_REASONS` 双处对齐，值域语义同源）：`completed` = 回合正常收尾兑现 / `failed` = 回合失败结清（含预算耗尽） / `cancelled` = 回合中止、run 取消、编排性收尾打断 / `lost` = 失联清点（宿主重启代际 + pid 探活事实） / `no_result` = 无果（退出无 settle 无结果、清理扫描无事实可依、回合被扩展接管——细因经回合落定 `promptDisposition` 披露）。词表外 reason 解析缺省 `unknown`（fail-visible，「遇未知按成功」的 fail-open 方向已整体废除）；历史 reason 经 `resolveSettlementReason` 解析表放行（旧值 expired → no_result、time_limited → failed、aborted → cancelled、其余同名），双通道以新写入方为权威。

### 失联清点（lost settlement）

宿主重启后对「回合在途」record 的失联处理（三事实通路，无独立清点扫描）：① 磁盘重建 = `persistence/subagent-store-rebuild.ts` 重建单规则（一律 `idle` + 停因单源，无轮回执时停因回落 `interrupted-by-restart`）；② v2 孤儿收编 = `subagent-store.ts` `adoptInterruptedRecord`（幂等补 `subagent-settled` 事件 + 终态条目 + manifest 投影，停因缺省 `interrupted-by-restart`）；③ pending 债结清 `lost` = `registry-reconcile/sweep-binding.ts` `lostSettlementOf`（session_start 对账 sweep 判宿主重启打断停因）。record 会话本体保留——续聊即重建（resume 锚点）。不做持续监控、不加定时器、无时间窗猜测（判定全锚事实）。

### 被接管回合（handled turn；prompt disposition = handled）

回合结束第三形态：派发 prompt 被扩展接管（pi `prompt` 应答 disposition=handled——「本条 prompt 未启动任何 run」），引擎从未执行。回合落定记事实：`engineStopReason` 无值（无停因可言）+ `promptDisposition: "handled"` + 结果正文空 + 不写 FailureCause（无失败发生）——不进成功/失败二元。回执层成功（派发送达 + stdin EOF 收割退出码 0）；判定判据 = `get_state` RPC 应答的 `isStreaming` 同步查询（事件位仅作零成本预筛）：`isStreaming=false` 立即回合结束不挂起、`true` 继续等 settled、无应答不判定。消费面：回合应答文案「被扩展接管，引擎未执行」、债结清 `no_result` + promptDisposition 细因、resume 划分按有无 agent-settled 事件落重派集（任务从未执行，无双跑风险）。接线点 = `packages/pi-subagent-cli/src/prompt-ack.ts` 的 onHandled 回调。

### 事件流损坏形态（半写 / 坏行 / 截断）

- **半写**：进程在写入途中被杀，末尾留下不完整 JSON 行；
- **坏行**：行能解析成 JSON 但不满足事件形状（缺 `seq` / 未知 type）；
- **截断**：读到的文件短于上次记录的 offset（外部清理或轮转）。

处置纪律：尾部半写与截断行可丢弃（保留已确认前缀）；坏行跳过并计数/告警。**禁止把跳过做成无声**——静默跳过会把数据损坏伪装成「什么都没发生过」。

### 三级降级读取链（引擎历史）

非 pi 引擎的 record 详情读取顺序：① 引擎原生读取（zcode 隔离会话库 / 协议 `read`）→ ② 宿主事件文件重放 → ③ outcome-only（record 字段派生视图摘要）。逐级降级并留痕；pi record 不走该链（直接读取会话文件）。**身份已知才允许降级**——「有会话锚却没有 engine」是数据损坏，必须显式失败，不能按 pi 链读。

### 模型引用与三元组（`{provider, id, thinkingLevel}`）

模型引用在人类输入与磁盘格式里是字符串 `provider/id[:thinkingLevel]`（后缀 = 该模型的思考档位，spawn 时拼成 `--model provider/id:level` 交给 pi）。内部表示目标是**三元组** `{provider, id, thinkingLevel?}`：

- 字符串只在**入口**解析一次——工具参数 / agent `.md` frontmatter / 配置 / GUI 选择器 / runtime IPC / 扩展 `ctx` / CLI 参数；
- core、runtime、SDK、引擎协议、renderer 之间只传结构体；
- 解析单点 = `parseModelSelector`（无损，连档位一起返回）；禁止各处再按 `/` 或 `:` 自行切分；
- thinking 档位词表现存三份副本，收敛为单一事实源后删比对脚本。

### 武装回执（armed，workflow 域）
schema 强制链的引擎确认信号：native 引擎在启动期武装断言通过 + 孙进程 spawn 成功后上报一次 `armed` 事件（载荷 = env 变量名 + 必备扩展包名）。宿主是独立信号源（监控不与施控同源），等待窗内未收到即 fail-fast。仅 native 引擎、仅 schema 任务；emulated 引擎恒不上报。契约义务见 [engine-development-guide](extensions/subagents/engine-development-guide.md) §6。

### 终局必达通知
workflow run 的结果语义通知纪律：成功/失败/取消一律出终局通知，走确认式送达（持久记录集 + 幂等键，at-least-once）。是 C-ext-19 确认式送达在 workflow 域的细化（C-ext-26），终局内容由 run 状态机统一裁决，禁止旁路第二通知侧。

### 模型目录（pi 引擎域）
pi 引擎的可用模型集合及其能力（思考档位等）。能力判定只在 `packages/runtime/src/services/model-capability.ts` 一点进入（ADR-0064 能力注册表），离线快照由 builtin provider 快照承载（`scripts/check-model-references.mjs` 检查漂移）。workflow 派发按全路径形态引用模型：裸名不解析、解析失败为期望行为（C-ext-24）。
### 窗口外壳（window chrome）
窗口的标题栏区装饰总和：关闭/最小化/最大化按钮、边框圆角、拖拽区、默认尺寸行为。本项目的平台分叉：mac 由系统绘制（`titleBarStyle: hidden`，原生红黄绿圆点）；win/linux 由应用自绘（`frame: false` + renderer 的 TrafficLight 圆点 + `-webkit-app-region` 拖拽条带）。

---

## Settings 域

### Code Mode（codemode / 脚本模式）
pi 1.0 内置扩展（builtin extension）提供的能力：模型编写 JavaScript 脚本调用工具，脚本内可并行调用多个工具、过滤过大的结果、生成图片，QuickJS 沙箱执行。taiji 侧常驻默认启用（零配置可用），设置页「系统」提供全局开关（SystemCodemodeSection，经 `config.getCodemodeEnabled` / `config.setCodemodeEnabled` 命令对）。激活判定 = settings.json `defaultTools` 解析出的激活工具集含 `codemode`（`isCodemodeActive`）；配置随新启动的会话读取。例外：会话以显式工具白名单启动时（launch preset `--tools` 或 subagent agentTools），pi 语义是白名单整体覆盖 `defaultTools`，该类会话 codemode 不激活。与 MCP 管理的职责边界：本词条域管 codemode 全局默认启用（settings.json `defaultTools`）；per-server 暴露档位（exposure）与 mcp.json 的 `autoEnableCodemode` 字段归 [MCP 服务器条目](#mcp-服务器条目mcp-server-entry)词条。

**代码映射**: `packages/runtime/src/infra/pi/pi-codemode-settings.ts`（解析/迁移/开关写入唯一写点）；渲染范围 `packages/renderer/src/components/settings/system/SystemCodemodeSection.vue`。

### MCP 服务器条目（MCP Server Entry）
mcp.json 里一条具名配置：传输参数 + 启停（`enabled`）+ 暴露档位（`exposure`）+ 描述（`description`）。名称是聚合唯一键：全局唯一，仅含字母、数字、下划线、连字符（连字符与下划线归并同名，pi 比对前把连字符替换为下划线）；编辑态锁定名称——改名 = 删除后重建，不做原地改名。传输类型两种：stdio（本地子进程：`command`/`args`/`env`/`cwd`）或 http（远程流式 HTTP：`url`/`headers`），由传输字段有无表达、不落 `type` 键。管理入口 = 设置页 MCP 分区（清单、表单/代码双模式表单、启停/删除确认、连接测试）。

**代码映射**: `packages/runtime/src/infra/pi/pi-mcp-store.ts`（读写与保存校验唯一入口）；渲染范围 `packages/renderer/src/components/settings/mcp/`。

### mcp.json
pi 内置 MCP 扩展的用户级配置文件（`<agentDir>/mcp.json`，taiji 隔离部署下 = `<数据目录>/agent/mcp.json`，路径经 `getMcpConfigPath()` 动态推导；与 settings.json 的 [defaultTools](#defaulttools) 分属两个文件、两套字段域）。**生效语义 = 新会话读取**：会话启动时由 spawn 白名单装载的 `--extension builtin:mcp` 扩展读取并后台连接全部启用的服务器，运行中会话不感知配置变化——与扩展启停同属「写文件、新会话生效」模型，页头固定说明该语义。taiji 侧唯一读写层 = `packages/runtime/src/infra/pi/pi-mcp-store.ts`（跨进程磁盘锁内重读合并写入 + 保存校验 fail-fast + 文件损坏拒入不覆盖外部手编内容）；pi 官方写路径（`editMcpServers` / 终端 `pi mcp` 命令）与用户手编并存且无锁，锁协议与外部并发窗口登记见 [data-source-registry §6](architecture/data-source-registry.md)。项目级 `<会话cwd>/.pi/mcp.json` 在该会话中同名整条覆盖用户级——设置页清单只反映用户级文件（覆盖偏差由设置页页头说明声明）。`mcpServers` 之外的顶层键（如 `autoEnableCodemode`）taiji 写回时原样保留（丢顶层键会静默改变 codemode 激活行为）。

### 暴露档位（exposure）
服务器工具到达模型的方式（mcp.json 条目的 `exposure` 字段，pi 定义四档）：codemode（**默认**——工具不直接声明给模型，只供 [Code Mode](#code-modecodemode--脚本模式) 脚本调用）/ deferred（经工具检索加载后直接调用）/ direct（像内置工具一样直接声明给模型）/ hidden（注册但不可达）。默认 codemode 意味着「配置成功但工具不可直接调用」——不使用 codemode 的用户应选 direct 或 deferred（表单档位释义引导此选择）。与 [Code Mode](#code-modecodemode--脚本模式) 词条的职责边界：codemode 全局启用开关（settings.json `defaultTools`）归彼处，per-server 档位归本词条。

### agent 目录（agent directory）
pi 运行时读配置与存数据的目录（系统 pi = `~/.pi/agent`；taiji 隔离部署下 = `<数据目录>/agent/`，路径唯一来源 `getPiAgentDir()` 动态推导——spawn pi 子进程〔会话与 `pi mcp list --json` 连接测试〕经 `PI_CODING_AGENT_DIR` 注入同源值）。承载 pi 侧用户级配置与运行数据：settings.json / mcp.json / subagents/ / auth.json 等；与 taiji 自身的 extension 存储目录（`<dataDir>/extensions/`）完全分离（ADR-0009 隔离，见 [Extension Data Directory](#extension-data-directory)）。不采用别名：pi 目录。

**代码映射**: `packages/runtime/src/infra/pi/pi-paths.ts`（`getPiAgentDir()`）。

### defaultTools
pi settings.json 的默认工具集字段（数组，settings-manager 解析后决定新会话启动时激活哪些工具）：pi 侧两层合并（global/project）经 `mergeDefaultTools`、激活集解析经 `resolveDefaultTools`；字段缺失时 pi 会话层回落 `DEFAULT_TOOL_NAMES`（read/bash/edit/write）。taiji 读侧解析同构实现 = `resolveDefaultToolSet`（开关显示判定），对字段缺失/非数组坏值统一解析为空激活集（codemode 不在默认集，与 pi 侧「不激活」判定等价）。字段归属 = settings.json tools 字段域（[data-source-registry §6](architecture/data-source-registry.md)），写方全集 = taiji 启动迁移 + 设置页 Code Mode 开关，用户手工编辑始终被尊重（taiji 不把用户移除的条目写回）。

### 工具增量条目（`+name` / `-name` 语法）
`defaultTools` 数组条目的增量修饰语法：`+name` 追加工具、`-name` 移除工具，按条目顺序应用；纯名条目（无修饰符）= 整体替换默认工具集。解析规则（pi `getDefaultTools` 读侧 + `resolveDefaultTools` 同构——非字符串元素的丢弃发生在 `getDefaultTools` 读侧 filter，`resolveDefaultTools` 本身不剥非字符串，与 PS-70 登记归属一致）：数组内任一纯名出现 → 激活集 = 全部纯名（增量条目在其上继续应用）；仅增量条目 → 激活集从 `DEFAULT_TOOL_NAMES` 起步；空数组 → 空激活集；非字符串元素解析前被丢弃。taiji 用 `+codemode` 表达默认启用、`-codemode` 表达关闭占位（负条目占位 = 字段保留 + codemode 关闭跨重启持久 + 不写回用户默认工具集的唯一同时满足形态）。

**代码映射**: `packages/runtime/src/infra/pi/pi-codemode-settings.ts` 的 `resolveDefaultToolSet`（语义表驱动单测 `__tests__/pi-codemode-settings.test.ts`；pi 语义门禁登记 docs/pi-semantics.json PS-70）。

### deferred（extension 工具可达性分级）

extension 工具注册定义（`registerTool`）的 `exposure` 字段取 `deferred` 档（pi `ToolExposure` 五档 `direct / model-only / codemode / deferred / hidden` 之一）时的行为：该工具**不声明给模型**（不进每回合请求的 tools 数组），被 pi 内置 [tool_search](#tool_searchpi-内置工具检索) 检索命中后加入激活集，下一回合起模型可直接调用。跨进程边界：fork/resume 后先前激活的 deferred 工具退场（pi 构造期激活恢复分支不可达），再次需要时重新检索一次即恢复。taiji 现状分级（下述名单限 tool-declaration-slimming（ADR-0136）重划射程内的工具；射程外存量 canvas 六件 canvas_enter、canvas_edit、canvas_read、canvas_review、canvas_export、canvas_list 注册即 deferred，不入名单）：低频工具（session_read、rename_session、bash_output、bash_kill、subagent_manage、message_manage、workflow_control、session-manager 五件套）为 deferred，主流程节点与写操作（bash、todo、ask_user、pending_notifications、structured-output、subagent_start、subagent_message、subagent_set_model、workflow_run、workflow-script、plan、goal_control、schedule、schedule_control、compact_context、create_managed_session、send_to_session、read_session_history、set_session_model）保持 direct（2026-12 暴露重划见 ADR-0136 补记：send/read/subagent_message 三个链上节点转常驻 + 两个改模型工具为 direct）。direct 例外一条（ADR-0136 分级规则的登记例外）：provider-aggregation 的 quota_wait_arm（守望额度恢复）为低频但保持 direct——它的调用时机由 quota-watch 提醒触发，必须在提醒被读到的那次请求就可调用；deferred 要先经 tool_search 检索激活（多一跳，「读到提醒后起守望」更难成立），且子进程会话模板不装载 tool_search（见 [tool_search](#tool_searchpi-内置工具检索) 词条）在那里调不到。与 [暴露档位（exposure）](#暴露档位exposure) 词条的边界：彼处管 MCP 服务器工具的 per-server 档位（mcp.json 条目字段），本词条管 taiji extension 工具注册定义的 exposure——两处档位语义同源（pi 同一 `ToolExposure` 类型）但载体与配置入口不同。defer 名单归属与启用机制决策：[ADR-0136](adr/decisions.md)；能力分级：[FEATURE-PRIORITIES.md](FEATURE-PRIORITIES.md)「工具延迟加载」条目（P2）。

**代码映射**: defer 名单各工具的注册定义（`extensions/universal/*/src/`）。

### tool_search（pi 内置工具检索）

pi 内置扩展提供的工具检索工具：BM25 排序（Okapi BM25），检索文本覆盖工具 name、description、schema 字段说明与参数名、namespace 描述。模型调用 `tool_search {"query": "..."}` 命中 [deferred](#deferredextension-工具可达性分级) 工具时该工具加入激活集、下一回合可用，返回结果列出已加载的工具；无命中返回空结果（模型自然回落 bash 等在场工具，行为与无检索工具时一致）。启用形态 = settings.json `defaultTools` 的 `+tool_search` 条目（[工具增量条目](#工具增量条目name---name-语法)语法），经启动迁移默认启用（复用 codemode 迁移通道：幂等追加、`-tool_search` 视为已含即用户永久关闭；写入单点 `packages/runtime/src/infra/pi/pi-codemode-settings.ts`）。settings.json 全 pi 进程共享，但孙进程模板不装载 `builtin:tool-search`（pi-subagent-cli spawn-args 恒带 `--no-extensions` + 显式 extension 白名单；pi-rpc 子代理模板只带 `builtin:codemode`）——tool_search 在孙进程未注册，`+tool_search` 条目无消费方（pi 语义：defaultTools 只能激活已注册工具），零声明零成本（[ADR-0136](adr/decisions.md) 终态：零波及；回归锚 `packages/pi-rpc/src/__tests__/spawn-args.test.ts` 的 not.toContain('builtin:tool-search') 断言）。

**代码映射**: pi builtin extension（实装 `dist/extensions/tool-search/`）；taiji 侧迁移写点 `packages/runtime/src/infra/pi/pi-codemode-settings.ts`。

### 乐观更新协议
「乐观写本地 → await 持久化 → 失败回滚后 rethrow」的唯一实现（`packages/core/src/foundation/optimistic-update.ts`，提供 `runOptimisticUpdate`/`optimisticUpdate`/`refCell` 三形态）；错误映射到既有错误范围（toast / actionError / saveError 标志）由调用方或字段 module 承接。RPC 设置项字段编排（`setting-field` module）与 settings 域全部乐观写现场均归并到该协议。**Avoid**：手写 prev/rollback 快照样板、组件内 try/catch 回滚、置标志式失败语义。

### 动作错误来源标签（ActionErrorSource）
provider-edit 域动作错误的归属判定机制：每条动作错误带 source 标签（save/headers/discover/models），清除与归属按 source 判定。**Avoid**：比对错误展示文案判定归属（i18n 运行时值不稳定，locale 切换后失效——曾致旧错误滞留的真 bug）。

### 组级 load 归并（loadError）
字段组（`setting-field` 的 `SettingFieldGroup`）任一字段 loader 失败即整组置 loadError：控件禁用 + 常驻提示 + 重试，加载失败时默认值明确标注为默认而非已存值（RD-4#8 契约），全部 loader 成功后复位。**Avoid**：逐字段独立 try/catch 后按默认值静默渲染、console.warn 冒充已存值。

### 目录投喂（catalog overlay）【已退役】
[HISTORICAL] 2026-12-13 前的机制：runtime 把 catalog 模型清单刷进目录缓存文件（`<数据目录>/provider-catalog-overlay.json`），provider-live-sync 扩展在 pi 进程内 `registerProvider` 注入，补投「上游目录有、pi 内置快照没有」的模型。**已删除**：pi 自身的内置 provider 由 `withRemoteCatalog` 合并 pi.dev 目录（RPC 模式启动后台刷新并落盘 `models-store.json`），补投是重复实现；而 pi 的 extension 层是映射替换语义（注入集 = 该 provider 最终可见集合），注入会把用户在 `models.json` 给同一内置 provider 手写的自定义模型整体挤出，且刷新重读 `models.json` 后仍被替换（表现为运行中会话切新模型报 `Model not found`）。

现行形态：目录缓存文件仍由 runtime 维护，但**只服务设置页展示**（模型列表的目录段 = 编译期快照 ⊕ 自刷缓存 ⊕ pi 已刷的 `models-store.json`，按 `lastModified` 新者胜）；pi 执行侧完全由 pi 自己决定（内置快照 ⊕ pi.dev 目录 ⊕ `models.json`），taiji 不再注入。**Avoid**：把「目录缓存」当成执行侧可见性的事实源（它只是展示侧数据）。

**代码映射**: 展示侧合并视图 `packages/runtime/src/services/provider-catalog.ts`；缓存刷新写点 `packages/runtime/src/services/provider-catalog-refresh.ts`。原注入实现已删（git 可追溯）。

### 播种（seeding，投喂域）
验收/测试场景里往目录缓存文件写入一条投喂条目的准备动作（如给 xiaomi 名下加一个内置目录不存在的模型 id），使「[overlay-only 模型](#overlay-only-模型)」在真机数据条件下成立。**Avoid**：叫「mock」（形态是真实缓存文件的真实条目；只影响设置页合并视图，pi 执行侧由 pi 自己组合（内置快照 ⊕ pi.dev 目录 ⊕ `models.json`），taiji 不注入）。

### catalog provider
pi 内置模型目录内的 provider（pi-ai 编译期目录快照；`getBuiltinProviders` 列全集——注意三个目录导出在 pi-ai 的 `providers/all` 子路径、主入口不导出，pi 语义门禁登记 docs/pi-semantics.json PS-85）。执行侧的模型集 = pi 内置快照 ⊕ pi.dev 目录（`withRemoteCatalog`）⊕ `models.json`（`applyModelsJson` 追加 / 同 id 覆盖）——三层都由 pi 自己组合，taiji 不注入（[目录投喂](#目录投喂catalog-overlay已退役)已退役）。

**代码映射**: 目录合并视图 `packages/runtime/src/services/provider-catalog.ts`；pi 实装锚 `dist/providers/all.js`。

### overlay-only 模型
只在 taiji 目录缓存、pi 内置目录没有的模型（如远端目录比内置快照先出的新模型）。**设置页可见性按行型分两种**：该 provider 无同 id 实例时经 base 行合并视图可见（合并视图含目录缓存）；存在同 id 实例行时 base 行被实例行取代，实例行按 pi 可执行集展示——pi store 尚未刷新到该条目的领先窗口内**不可见**（恢复 = pi 下一次目录刷新 / 重开会话，taiji 侧无需动作；同口径见 [provider-instances/api.md](provider-instances/api.md) 差额段）。执行侧可见性归 pi：pi 启动时后台刷新 pi.dev 目录并落盘 `models-store.json`，之后随其自身刷新出现在执行侧（不再由 taiji 注入）。所属条目过期（[三态判据](#三态判据)判 expired）或缓存文件被清即从展示视图消失。

### 三态判据
对目录缓存条目相对 pi 内置快照的三态判定（`CatalogOverlayState`，**展示侧 / base provider 路径判据**）：**fresh**（有条目且 `lastModified` 晚于快照时刻，或条目缺 `lastModified` 字段——旧格式 legacy 不过滤、pi 旧格式条目照旧并入）→ 条目模型进合并视图；**expired**（有条目但 `lastModified` 有值且不晚于快照时刻，含远端 404/501 落盘的 `lastModified: 0` 否定信号）→ 不进合并视图；**never-seen**（无条目：缓存文件缺失/损坏、该 provider 从未出现、条目缺 `models` 数组）→ 不进合并视图。快照时刻锚 = 快照 `catalogGeneratedAt`（构建期 manifest 值，非运行时钟；`getCatalogGeneratedAt()` 缺该字段时回落 0 取保守档——此时仅 `lastModified: 0` 命中否定信号、不进合并视图）。「缺 `lastModified` → fresh」只属展示侧 legacy 口径（判据实装 `overlayStateOf`：唯一 expired 条件是 `lastModified !== undefined && lastModified <= 快照时刻`），执行侧对同类条目恒不并入（见下段）。

执行侧（同 id 实例的 pi 可执行集，`ExecutableOverlayState`）用 pi 自己的判据，两侧口径不同：**fresh** 并入；**stale** 不并入（`lastModified` 缺失——pi `isNewer` 对 undefined 恒 false，或 `lastModified` 不晚于快照时刻）；**unavailable**（pi store 缺失 / 损坏 / 无该 provider 条目）→ 无从判定，默认模型裁定 pass-through 不改写 settings，交 pi 执行侧显式报错。

**代码映射**: `packages/runtime/src/services/provider-catalog-refresh.ts`（`getCatalogOverlayState`）；原扩展侧实现随目录投喂删除（git 可追溯）。

### 注册表注入白名单
pi 注册表写入点的约束命名（原词条名「模型可见性投喂」，随目录投喂删除改名）：`registerProvider` / `registerNativeProvider` / `registerVirtualModel` 的调用点只允许 provider-live-sync（实例桥：凭据 / 实例 id / 模型启停）与 provider-aggregation（路由虚拟模型）。新开注入点 = 制造第二写入方；且 pi extension 层的 `models` 是映射替换语义（注入集即最终可见集合），会覆盖 `models.json` 的同名 provider 定义。约束登记 [C-ext-32](constraints.json)；守则章节 extension-conventions「注册表注入白名单 [MANDATORY]」；机器执行点 = `check_register_allowlist.py`。与 [目录投喂](#目录投喂catalog-overlay已退役) 的关系：目录投喂（该白名单最初的承载者）已删除，白名单保留给实例桥。

## v3 UI 结构术语（2026-06 重构）

> 以下术语由 v3-demo 设计稿确立。原规范源 `docs/page-design/archive/v3/architecture-and-terminology.html` 已随 v3 视觉稿于 2026-08-02 被 v6 取代删除（归档说明见 `docs/architecture/v3-specs/README.md`，其指认本章节为术语/拓扑定义载体）；当前视觉 SSOT = `docs/DESIGN.md`。

### Sidebar（侧栏）
L0/L1。持久容器（非单列表），所有 view 共用。顶部 Logo + 主操作区 → segmented tab（会话|文件|Plugins）互斥切换 → 子视图列表 → 底部设置/用户。透明融合于 base（无 background）。折叠态。

### Workspace（工作区）
L1 Region。main 区在 `view=chat` 时的容器。承载双 Panel 主从模式（单 Panel = 默认态，开第二 session 才 split）。

### Panel（面板）的 5 zone
L2 Module。一个 Panel 内部固定 5 个 zone 自上而下：① panel-header（per-session 元信息）② message-stream（消息流 + 回合折叠）③ progress-zone（单 Session 进度，内嵌 composer 上方）④ composer（输入区 + 工具区）⑤ git-zone（暂存/提交/Diff 入口）。

### Search Modal（搜索浮层）
L1 Overlay。⌘K 全局搜索浮层，归 Overlay 层（非 Sidebar 子组件）。Sidebar 仅保留触发入口。

### Extension
pi 引擎的扩展模块，通过 `ExtensionAPI` 注册工具、监听事件、注册命令。taiji 通过 RPC 透出 pi extension 的能力到 GUI 层。Extension 运行在 pi 子进程内，taiji 不负责加载/执行 extension 代码，只负责 UI 交互桥接和生命周期管理。

**避免使用**: "插件"（Plugin）——Plugin 指 taiji 自己的插件系统（见下方 Plugin 词条），与 pi Extension 是不同概念。

### Extension UI Bridge
taiji 将 pi extension 的 `ctx.ui.select/confirm/input/notify` 请求映射到 GUI 对话框/通知的机制。使用独立的 WS 事件通道（`extension.ui_request` / `extension.ui_response`），与 Tool Approval 通道完全隔离。

### Extension Data Directory
taiji 管理的 extension 存储目录（`<dataDir>/extensions/`，本地/Git 安装副本 + discovery 扫描根；npm 安装在 `<dataDir>/npm/`，路径唯一来源 `packages/shared/src/paths.ts`）。与内嵌 pi 的 agent 目录（`<dataDir>/agent/`，≙ 系统 pi 的 `~/.pi/agent`）完全分离——taiji 的 extension/skill/config 存储不混入 pi agent 目录，反之亦然（ADR-0009 隔离）。

### Extension Service
runtime 侧服务模块（`packages/runtime/src/services/extension-service.ts`，接口 `IExtensionService`），管理 pi extension 生命周期：发现扫描（用户安装目录 `<dataDir>/extensions/`、npm 目录 `<dataDir>/npm/`）、settings.json `packages[]` 与 `disabled-packages.json` 启停管理、npm / 本地目录 / Git 三种安装来源、将 extension 路径注入 pi 进程启动参数。builtin pi-extensions 的打包内置清单 SSOT = `packages/shared/src/mandatory-extensions.json`（infrastructure 组不可禁、feature 组可禁）。

### Plugin
taiji 自己的插件系统，由 PluginService 统一管理（`packages/runtime/src/services/plugin-service/`，接口 `IPluginService`）。宿主双轨：trusted 插件共享 Worker Thread（≤10 插件/Worker，`plugin-host.ts`），sandbox 插件独占 fork 子进程（`plugin-host-process.ts`，`ELECTRON_RUN_AS_NODE=1`）。使用 agentAPI（非 pi ExtensionAPI）。数据（storage KV、权限授予）存储在 `<dataDir>/plugins/` 下。与 pi Extension 是完全不同的概念。插件工具接入 pi 的通路暂缺。

**避免使用**: "扩展"（Extension）——Extension 指 pi 的扩展，Plugin 指 taiji 的插件。

### sessionData
Plugin 的 per-session KV 存储 API（`api.sessionData`）。由 runtime 侧 `SessionDataStore` 承载（`packages/runtime/src/services/plugin-service/session-data-store.ts`）：内存 write-back 缓存（500ms debounce flush）+ 退出前 `flushAll` 落盘，持久化在 `<dataDir>/session-data/` 下按 sessionId 分区，单 session 容量上限 10MB。与 PluginStorage（global/workspace scope，`<dataDir>/plugins/<pluginId>/` 下的 `globalState.json` / `workspace-<cwdHash>.json`）不同。

### Built-in Plugin
随 taiji 打包分发的插件（`source: 'built-in'`，现役实例：`resources/plugins/scheduler-manager`）。打包产物落 app resources 的 `plugins/` 目录（electron-builder `to: resources/plugins`），运行时经 `--builtin-plugins-dir` 注入扫描目录（`plugin-registry.ts`，防 cwd 探测被冒充）。自动 trusted（`resolveTrustLevel`：built-in → trusted）、免权限审批（`plugin-permission.ts`）、不参与热重载 watch（`plugin-activator.ts`）。

### Plugin Source
插件的来源分类（`packages/runtime/src/services/plugin-service/plugin-types/descriptor-types.ts` 的 `PluginSource`）：`built-in`（随 app 打包）、`external`（用户安装），仅此两值。

### Plugin Dependency
插件间依赖关系，通过 manifest 的 `extensionDependencies: string[]` 声明（依赖 pluginId 列表）。激活前拓扑排序（Kahn 算法，`plugin-deps.ts`）并检测循环依赖（`detectCycle`）与缺失依赖（`plugin-activator.ts`）。

### 宿主元数据键 `"taiji"`（package.json 顶层）
pi extension 包与 subagent engine 包的 package.json 顶层命名空间键（键 = 平台命名空间，对齐 pi 的 `pi.agents` 先例）。两种现役形态：extension 包 `{"taiji": {"role": "taiji" | "universal"}}`（目录分组声明，`scripts/check-extension-dependencies.mjs` 校验 role 与所在目录组一致）；engine 包 `{"taiji": {"subagentEngine": {...}}}`（引擎协议声明，消费方 `scripts/bundle-extensions.mjs` / `validate-runtime-bundle.sh` / `postbuild-validate.sh`）。仅宿主消费，随包发布但对独立 pi 用户无影响。

### 插件清单键 `taijiPlugin`（plugin-sdk 契约）
taiji Plugin 的 package.json 清单键（`packages/plugin-sdk` 类型契约）：`"taijiPlugin": { manifestVersion, main, activationEvents, trustLevel, source, permissions, engines? }`，其中 `engines: { 'taiji': <版本> }` 声明兼容的宿主。字段细则见 [built-in-plugin-guide.md](plugins/built-in-plugin-guide.md)。**近形防混淆**：与上一条「宿主元数据键 `"taiji"`」是两个不同契约层面——裸 `"taiji"` 键（extension/engine 包宿主元数据）≠ `taijiPlugin` 键（Plugin 系统插件清单）；脚手架入口 `packages/create-taiji-plugin`。

### Composer 工具条
composer（Panel zone ④）内底部的展示型工具带（`packages/renderer/src/components/panel/Composer.vue`）：指标聚合按钮（`ComposerMetricsAggregate`，hover 弹聚合页——容量（`ContextCapacityCard`，`context.update` 通道）+ 速度 t/s + 缓存命中率 + TTFT 首字延迟（首字延迟 = 请求发出 → 首个输出 token 到达）；速度与 TTFT 两卡的窗口口径 = **五量分布矩阵**（平均 / P50 / P99 / 最大 / 最小 × 今日 / 7 天 / 30 天，逐请求样本聚合，`GenStatsDistribution`），「本次」为单样本单列不参与分布）、模型切换（`ModelSelectPopover`）、思考档位（`ThinkingLevelPopover`）、发送位四态（send/stop/queue/spinner）。renderer 内置组件。

> **命中率归因降噪（2026-09-19）**：缓存命中率 `current` 是「本会话最近一次 LLM 请求」的单样本口径，任何一次 total miss 都会显示 0%。已知成因的 0%（会话首请求 `cold-start` / 空闲超 5min provider TTL `idle-expiry` / compaction 后前缀重建 `context-rewrite`）改为渲染成因文案（`cacheRatio.currentMiss`，中性色 + 浮层说明行），未知成因的 0%（如服务端淘汰）**保留原值三档色**——降噪只覆盖预期内 miss，不吞真信号；provider 从未上报 cache 字段时命中率为「无数据」（null，显示「—」）而非 0%。

### 任务托盘（Widget Tray）
composer 工具条左簇的常驻观察入口（`packages/renderer/src/components/panel/tray/`，`ComposerTray.vue`）：条目 = built-in 四件（后台命令 / 子代理 / 工作流 / **子会话**，固定序）+ 协议 widget 区（extension 经 `setWidgetDual` 推送的 todo/goal 等「给 agent 看的工作记忆」，icon/badge/状态色由 `WidgetMeta` 驱动）。hover icon 弹出该条目的面板（计数与行集同源，可就地 kill/cancel/abort、点行开 drawer 详情，子会话行点开即跳该会话），点击 icon 可 pin。三态：该类有进行中 → accent 计数 + 呼吸点；仅历史 → dim 常驻；全无记录 → 不渲染（归零不虚噪）。底栏密度状态机实测放不下时（fit L1）整托盘 + 插件 toolbar 聚合为**单图标**聚合按钮（角标 = 运行数数字）单入口，点击弹出全部图标列表；托盘全无条目且插件零贡献时不渲染（无死入口）。**协议 widget 行交互（2026-11-03 tray-panel-interact 交付）**：行点击导航（subagent 行开 drawer / workflow 行开全屏可视化浮层并定位 runId），行尾操作按钮仅 pin 态（workflow 行：中止两段式确认 / interrupted 续跑；subagent 行：running 取消两段式确认 / failed 重试无确认——重派发天然可恢复，仅 record 含可重派发任务原文时渲染；经宿主薄命令 taiji.workflowAbort/Resume、subagentCancel/subagentRetry 直转 RPC），悬停 title 恢复（ADR-0186），断连告知由壳层过渡屏承担（ADR-0187）。设计文档已删除（git 可追溯）。

> **术语演进（2026-09 核对）**：原「WidgetArea」（对话流内的单行 pill 状态带，`@taiji/ui` 组件）已退役——widget 消费端收敛为上述托盘（2026-09-16，设计 D11：对话流回归纯内容，入口唯一化）。子会话第 4 件为模式体系设计 D7 新增（u7 已落地，面板 `TraySessionPanel.vue` 为扁平列表而非分桶槽）。

### 语音朗读（TTS）
taiji 的 assistant 回复朗读能力（ai-voice-tts 设计，P2 辅助功能）。链路：朗读按钮（TurnSummary `speak-btn`，三态 idle/loading/playing + 生成中置灰）→ `useTtsPlayer` 全局单例（ADR-0049 例外清单，窗口级唯一播放任务态）→ core 域 `tts.speak` → runtime `TtsService` 八步编排（现读配置 → 清洗复核 → 缓存键 → 分句 → 逐段合成 → WAV 封装 → 原子写 + FIFO 封顶 → reply `filePath`）→ local-file 音频播放。三家 provider：MiniMax `t2a_v2` / StepFun `audio/speech` / MiMo 借壳 `chat/completions`，配置入口 = 设置页「语音」菜单（表单派生视图驱动，用户不接触 JSON）。

### 语音朗读总开关
设置页「启用语音朗读」开关（`use-tts-enabled.ts`，localStorage key `taiji.tts.enabled`，data-source-registry #47）：只拦 idle 新朗读（关闭时点朗读 → 「语音服务未配置」toast 不发 RPC）；非 idle 停止与设置页「保存并测试」不受拦。默认开启（键缺失/读失败同默认开）。

### settings-tts-test（伪 id）
设置页「保存并测试」的播放通道：走与朗读按钮完全相同的 `useTtsPlayer.speak`，但用固定伪 messageId（`SETTINGS_TTS_TEST_MESSAGE_ID`）驱动，与对话朗读天然双向互斥（同一全局单例任务态）。

## 画布域（Problem-Solve Canvas）

tech-design-wf 之前的方向规划层：一张人机共编的分层论证图画布——agent 经结构化工具生长（growth），用户在 overlay 画布上裁决（选定 / 否决 / 评论 / 改判据）并回推 agent 响应，反向对抗式审查迭代到 must-fix（必修项）清零即规划收敛，收敛后的执行叶子经需求卡（requirement card）派发给 tech-design-wf。领域结构（两聚合 + 不变量 + 状态机）的登记 SSOT = [domain-model.md](domain-model.md)；本节承载统一语言词条。状态权威 = runtime CanvasService 唯一入口 `mutate`，画布按归属落盘 session 存储树域 8：`<dataDir>/ext-sessions/<ownerSessionId>/canvases/<canvasId>/`（归属定义见下「归属 session」词条）。

**代码映射**: 领域核心 `packages/runtime/src/services/canvas/`（聚合根 + 不变量 + 落盘 + 重建）；契约（action 词表 / actor 权限矩阵 / marker）`packages/extension-protocol/src/extensions/canvas/`；agent 工具 `extensions/taiji/canvas/`（6 工具全 deferred）；GUI `packages/renderer/src/stores/canvas.ts` + `packages/renderer/src/components/canvas/`；wire 登记 `packages/shared/src/protocol.ts`（`canvas.updated` 等）。

### 归属 session（owner session）
画布与 session 的归属关系：一张画布恒归属创建它的 session（`ownerSessionId` 字段），归属即路径——画布落盘在归属 session 的存储树内（`<dataDir>/ext-sessions/<ownerSessionId>/canvases/<canvasId>/`），一个 session 可有多个画布（1:N）。画布的创建与访问都校验归属：GUI 清单与 agent 工具 canvas_list 按归属过滤，跨会话访问返回 `forbidden` 结构化拒绝；session 删除级联删除其全部画布（随整树回收）。领域规则 SSOT = [domain-model.md](domain-model.md) 画布域不变量 12，决策登记 [ADR-0151](adr/decisions.md) 条目 3。**Avoid**: 不叫「所属会话」「拥有者」。

### 画布（canvas）
承载一个问题域完整规划的聚合根：一张图 + 配置 + 历史。**Avoid**: 不叫「白板」「文档」。

### 主干（trunk）
由分解边与解边构成的层级结构，画布的骨架，无环、唯一根。**Avoid**: 不叫「树干」「大纲」。

### 问题节点（question）
主干上待解决的子问题实体。**Avoid**: 不叫「任务」「节点」（裸称）。

### 方案节点（option）
某问题的候选解法实体；候选可并存，至多一个被选定。**Avoid**: 不叫「答案」「行动」。

### 论据（argument）
对任意图元素的论证实体，带极性（支持 / 反对）与素材性（事实 / 主张）。**Avoid**: 不叫「证据」「反对」（两类型已合并为论据的两个字段）。

### 约束（constraint）
声明作用范围内须满足的限制条件实体（成本 / 时间 / 风险）。**Avoid**: 不叫「规则」「前提」。

### 评论（comment）
锚定在节点或边上的批注附件，非图成员；用户添加评论 = 注入议题，agent 必须响应（采纳落实或反驳留理由）后才可转已响应。**Avoid**: 不叫「留言」「消息」。

### 分解边（decompose）
主干边：父元素（问题或方案）的完成由子问题集的解决构成。**Avoid**: 不叫「拆分」「父子关系」。

### 解边（resolve）
主干边：问题指向其候选方案；至多一条被选定。**Avoid**: 不叫「实现边」。

### 论证边（argue）
附属边：论据指向被论证的图元素，带极性。**Avoid**: 不叫「支撑边」（与支撑度撞义）。

### 反驳边（rebut）
附属边：论据指向论据，论证互驳；对抗式审查的核心动作。**Avoid**: 不叫「攻击边」。

### 约束作用边（constrain）
附属边：约束指向子树锚点，作用于锚点可达的主干子树。**Avoid**: 不叫「影响边」。

### 引用边（reference）
附属边：任意元素间的复用指针，无论证语义。**Avoid**: 不叫「链接」。

### 支撑度（support rating）
主干边上的评价值对象：充分 / 有缺口（附清单）/ 不成立；只评价主干边（分解边 / 解边），论证边不评级。**Avoid**: 不叫「评分」「置信度」。

### 叶子（leaf）
无分解出边的选定方案（结构派生，非标记）。**Avoid**: 不叫「末端」。

### 执行叶子（dispatchable leaf）
被显式标记可派发的叶子；画布的原子交付单元。**Avoid**: 不叫「任务节点」。

### 派发（dispatch）
执行叶子 → 下游（tech-design-wf）的移交动作，登记产物指针；用户拍板动作（agent 工具不持有）。**Avoid**: 不叫「发布」「移交」。

### 需求卡（requirement card）
执行叶子的导出翻译格式（目标 / 上溯链 / 已排除方案 / 论据核实态 / 生效约束五要素），对接 tech-design-wf T1 的防腐层。**Avoid**: 不叫「工单」。

### 否决记录（rejection record）
rejected 节点携带的否决理由与复活条件，不可删除——防 agent 重复提出已否决项。**Avoid**: 不叫「备注」。

### 生长（growth）
图的构建推进（分解或聚合两个方向；MVP 为自顶向下分解）。**Avoid**: 不叫「编辑」「更新」。

### 规划收敛（planning converged）
画布终态：至少一个执行叶子（防空集收敛）+ 执行叶子全部 passed/dispatched + must-fix 清零 + 待重审集合为空。**Avoid**: 不叫「完成」（执行完成归下游）。

### 就绪（ready）
节点规划态的收敛判定（自底向上递归）：问题有选定方案且其子树就绪、或其分解子问题全部就绪——两路并存须同时成立（或判定范围外，即 rejected/shelved）；方案无未决分解子问题。**Avoid**: 不叫「完成」（执行完成归下游）。

## 对话流过程聚合域（chat 渲染 trace 区）

回合 trace 区「正文块 + 聚合块」两型单元与聚合块内部结构的统一语言。

### 聚合块（aggregate block）
回合 trace 区的聚合单元：两条正文块之间的全部过程块收进一个自维护三态的容器——进行中显示固定高度双窗、完成收成一行摘要（分类步数 + 思考数 + 总耗时 + 失败计数）、展开按真实发生顺序平铺（无第二层折叠）。展开/收起是组件本地交互态（不落 store、不持久化）。折叠回合显示全部聚合块摘要行 + 末位正文。进行中聚合窗内的单元列表称**聚合条**（运行中条目高亮 + 流光，失败即时标注「含 N 次失败」）；摘要行 / 组头 / 聚合条三处失败计数同口径（段级单一口径，chat-flow-process-aggregate D3）。

**代码映射**: `packages/ui/src/features/chat/ProcessAggregateBlock.vue`（组件族 `packages/ui/src/features/chat/process-aggregate/`）；数据源 = 过程段（ProcessSegment）。**Avoid**: 不叫「折叠块」「分组块」。

### 过程段（ProcessSegment）
两条正文块之间的过程块集合，聚合块的 core 域数据契约：切段纯函数 `splitProcessSegments` 按 text 边界切段——text 恒为段边界、永不入段，段成员数 ≥ 1（空段不存在），assistant 边界不是段边界。段 id 形态 `seg:<段首块 flatIndex>`，派生源只有段首位置，流式全程稳定（禁止派生自消息 id / 成员集合 / 组内序号）。段完成的结构信号 = `followedByText`（段后出现 text 块）∨ 回合工作态落下（回合落下时段内全部未完成段同时完成）。

**代码映射**: 类型族与契约条文 `packages/core/src/domain/chat/process-segment.ts`；切段实现在 `packages/core/src/domain/chat/trace-window.ts`。

### 过程块
回合内 agent 产出的非正文块：thinking（思考）/ tool（工具调用）/ agentgraph（子代理派发）三类，与正文块（text）相对；过程段的成员资格类型（拍平块 `FlatBlock` 经 `OrderedBlock` 承载的 kind：`'thinking'|'tool'|'text'|'agentgraph'`）。

### 窗口（聚合块双窗）
聚合块进行中态的两个固定高度显示窗：思考窗 92px + 聚合窗 116px（视口 ≤420px 降档 78/96）。可见性纯派生、无空态占位：段内已有思考步骤才出现思考窗，首个工具步骤（含 agentgraph）开始才挂载聚合窗，纯思考段聚合窗全程不出现。

**代码映射**: `packages/ui/src/features/chat/process-aggregate/AggregateLiveWindows.vue`。与已退役的旧「trace 窗口切片」（`computeTraceWindow` 的 visible/compacted 可见性口径，四层折叠编排时代）不同义——旧切片消费路径已随聚合块形态退役。

### run 组
连续同类型工具块的归组。类型判定源 = `RUN_GROUP_TOOLS` 类型表（探索 explore = read/grep/find/ls、改动 edit = edit/write、执行命令 exec = bash），组资格只看工具类型、不看状态（running 也入组）；类型表外工具与 agentgraph 不入组、原样成行。现行形态 = 段内工具组（`ProcessToolGroup`），渲染在聚合块展开态内；旧形态独立组块组件 RunGroupBlock 已随四层折叠编排退役，`groupToolRuns` 的类型表口径被段内组分组复用（同一判定源）。

**代码映射**: `packages/core/src/domain/chat/trace-window.ts`（类型表与组分组）。与 workflow 域的 run（Run record 事件流）不同义。

### sound-or-multi（phase 确定性 sound-or-multi）
DAG 解析器对派发点 phase 归属的唯一判定口径：能静态证明唯一 phase → `single`（产边、直挂）；证不了唯一但候选集合非空 → `multi`（候选集如实呈现，每分区一副本）；phase 依赖运行时值 → `dynamic`；全无 phase 上下文 → `unphase`。不产 default 猜测（ADR-0213）。节点字段 `phaseCertainty` + `possiblePhases`。

### 端点模型（D-P，workflow-viz DAG）
DAG 连线与卡片边缘的锚定模型：每边侧 3 端点（偏移 11/22/33，中点 22）+ 顶边第 4 端点（104）；端点单向（入或出，不双用）；同向多线各占端点或提前汇入干线；超容量走 C2 汇流总线。推论：自环两端口间不得走线（自环走布法 C：右缘 11 出绕卡顶从顶边 104 入）；同列前向边在同一卡用两个端点（22 入 / 33 出）。

### 产物（artifact）
有内容、有版本、可预览、可锚定的对象：`ArtifactKey { sessionId, providerId, artifactId }` 三元组贯穿全链；`ArtifactRef` 增 kind / format / target / title / revision。revision = 内容派生摘要（影响锚定与渲染的内容版本，不依赖 mtime），loadId = 每次导航生成的代次 id。

### 评审台（artifact review bench）
产物浮层承载位（`OverlayContentKind = 'artifact'`，workspace L1 `'artifact'`）的三槽壳：渲染器槽 / 评论面板槽 / 工具栏槽；`ArtifactPane` 以 ArtifactKey 为 key，渲染器不可用或 key 无效时仍挂评论面板（tombstone 形态）。**Avoid**: 不叫「预览面板」「设计面板」。

### 评审线程（comment thread）
用户对产物锚点的评论实体：四态 open / applying / needs_review / resolved；投递两阶段（accepted → delivered/rejected/cancelled）；`activeDeliveryId` 指向当前响应周期的投递；`ThreadView` 是跨进程最小投影（badgeKey / pendingResponse / turnEndedAfterDelivery / actions）。**Avoid**: 不把「孤儿」叫线程状态（孤儿只是面板 UI 分组）。

### 产物桥（artifact bridge）
产物 iframe（sandbox 单权限 allow-scripts）与宿主之间的 postMessage 协议：notify / request / command 三类语义 + hello 能力协商；信封带 artifactId / revision / loadId；仅 `bridge=1` 请求的响应 HTML 经内存注入桥脚本（磁盘字节不变），写操作全部宿主侧发起。
