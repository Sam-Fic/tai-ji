# 设计文档（四件事，一件不多）

## 背景与目标

对话流左上角的套餐额度浮层当前只有四条刷新触发：挂载首查、配置变更清缓存、10 分钟定时 tick、hover。高频使用时两次刷新之间最多隔 10 分钟，额度数据陈旧；本任务把刷新触发改为「按 provider 实际调用量驱动」——每 N 次调用刷一次（N 缺省 50，settings 可配）。计数信号 renderer 已经全量收到（主会话 `message.message_end`、subagent/workflow 的 `session.subagentEntriesAppended`），缺的只有 provider 归属与阈值触发点。用户 = 使用 coding-plan 额度浮层的 taiji 用户；现在做是因为第 2 轮用户明确要求 workflow/subagent 调用也要计入，且给出了归因与阈值的裁决。

| 编号 | 目标 | 来源原句（逐字） | 限定词落点 | case/落点 | 验收锚 |
|---|---|---|---|---|---|
| G1 | 高频调用的 provider 每 N 次调用触发一次额度查询更新（N 缺省 50，settings 可配） | 「如果某个 provider 被频繁调用，那么每 50 次调用provider，就进行一次额度查询更新，看看这个能否实现？」 | 机制：renderer monitor 计 assistant `message.message_end`，距上次刷新计数达到阈值即调 `fetchProviderQuota`；「触发还是可以经过的」= 复用 hover 既有链（pending 并发保护、10s 节流、unauthorized 续链表全部继承） | T1,T5 | 需求记录（主持方运行目录，未入库）第一节（来源原句）第 1 轮） |
| G2 | workflow 与 subagent 里的调用也计数 | 「需要注意，workflow 和 subagent 里面的调用也算」 | 机制：`session.subagentEntriesAppended` 帧 additive `model` + monitor 第二入口 `recordEngineCall`；挂既有镜像通路，不新增帧类型 | T3 | 需求记录（主持方运行目录，未入库）第一节（来源原句）第 2 轮） |
| G3 | 引擎调用归因到引擎自身生效模型，禁止归因到主 agent 当前模型 | 「默认 model 为什么不计？直接用当前主 agent 的 model 不行吗？」（用户问句）；裁决③ 裁定「禁止『归因到当前主 agent 模型』的方案（语义错：孙进程默认模型 ≠ 主 agent 当前模型，用户切模型后更错）」 | 机制：get_state 握手提取 + setModel 热切回读更新，数据源 = 孙进程自报生效模型；「归因到主 agent 模型」与「pi extension 转发 model」两案进方案对比表（后者按裁决③ 要求评估，不预设结论）。pi 路由 spawn 恒带 `--model`（三层解析：显式 > agent frontmatter > 主 agent 当时模型），「引擎缺省」是非 pi 引擎语义——get_state 提取的价值 = ① pi pattern 解析可能静默换同族条目（先例 session-model-control.ts readEffectiveModelId）② setModel 热切回读更新 stamp ③ 对宿主/引擎解析链的前向兼容防御 | T4,B2 | 需求记录（主持方运行目录，未入库）第三节裁决③（来源原句见该文件） |
| G4 | 阈值在 settings 可配、实际读某个文件，且计数随配置值变化正确过渡 | 「阈值可以在 settings 进行配置，实际是读某个文件」；「计数随配置值变化正确过渡（如从 50 改到 20 时已计 30 次的行为要有定义）」 | 机制：独立 JSON `quota-call-refresh.json`（照 terminal.json 范式：reply/broadcast 同 payload + renderer store + lifecycle 订阅）+ UsagePage 输入框；过渡语义定义见下方「计数口径」节 | T5,T6,B5 | 需求记录（主持方运行目录，未入库）第三节裁决④（来源原句见该文件） |
| G5 | 主监控 renderer 即可实现，不经底层 runtime 新增帧 | 「这个监控应该renderer 就可以实现，不用到底层 runtime 吧？」 | 简化实现+代价：主路径 renderer-only 成立；引擎路径按裁决① 接受三处 additive 小改（raw-mirror `m` + runtime mirror/tee 透传 + protocol additive 字段），runtime 仍零新增帧类型、零计数状态 | B4 | 来源原句 + 需求记录（主持方运行目录，未入库）第一节裁决① |
| G6 | 改动与派发链解耦 | 「这条通路能不能让这些改动解耦」 | 机制：extension 派发/执行/记录零改动（禁改路径 `extensions/` 机器看护）；引擎执行逻辑零改动（raw-mirror 是纯 IO 通道加字段）；计数与阈值判定 100% renderer | B4 | 需求记录（主持方运行目录，未入库）第一节（来源原句）第 2 轮） |

### 计数口径（契约定义）

- **主路径**：一条 assistant `message.message_end` = 一次 provider 调用计数单位（含 aborted/error 轮——它们确实打了 provider）。归属 provider = 帧到达时会话 live state `modelId` 的 `/` 前段。切换时刻在途回合收尾的 message_end 按帧到达口径归入新模型（assistant entry 不自带 model，无自归因数据源）；错配只影响刷新归属 provider，不产生错误刷新，10 分钟定时兜底。
- **引擎路径**：tee 帧 `entries` 中 `type==='message' && message.role==='assistant'` 的条数，每条 = 一次 provider 调用。归属 = 帧 `model` 字段的 `/` 前段；`model` 缺席或形态非法（非字符串、无 `/` 段）→ 跳过该帧计数（少计方向安全，10 分钟定时兜底）。
- **回放计数口径**：renderer 重载/重连后，ring 回放的历史帧计入全新计数器（计数器随重载清零；去重集合为模块级按会话分区，重载同样清零——跨重载不回放拦载，可能立即触发一次刷新，属可接受方向）——可能立即触发一次刷新，属可接受方向（刷新尽力而为，10 分钟定时兜底）；同一 JS 上下文内的重复投递由 messageId 去重集合拦截（单测覆盖，acceptance 不构造该路径——gap reconcile 不可从探针稳定构造）。
- **累计与触发**：计数器按 provider 维度维护「距上次刷新以来的调用数」；`count += 本次条数`，`count >= threshold` 即触发一次 `fetchProviderQuota(pid)` 并把计数归零；单帧批量超出阈值的余量丢弃，不进下一周期（刷新是尽力而为，不做历史追补——面向未来的契约：当前 translator 每帧至多 1 条 assistant entry，tee handleLine 一行一事件、consumeEvent 每事件恰 1 条 message entry）。归零时机 = markPending 返回 true 时（触发被接受才消费计数）；pending 复用返回 false 时计数保留，在途查询落定后的下一个计数事件重新触发（触发只由计数事件驱动，无紧循环）；节流窗（runtime 10s）内重复触发只刷新一次、计数已归零——继承 hover 链既有语义。
- **messageId 边缘**：XXX 仅当 interpreter 持有 currentMessageId（message_start 已见）时 assistant 帧才带 messageId；缺席帧按「无可去重键」处理（连续缺席帧共享同键 `${sid}:undefined`，自第 2 帧起全部被拦——少计 N-1，方向安全；生产缺席帧可达性≈0）。live state 未播种（会话 modelId 尚未写入派生缓存）→ 归属 provider 缺席 → 跳过该帧计数（monitor:143-146，少计方向安全，下一帧自愈）。
- **阈值热变更过渡语义**（裁决④ 要求的定义）：新阈值对**下一次计数事件**生效，配置变更本身不发起 provider 请求。阈值 50→20 且已计 30：下一次计数事件到达即触发并归零（30 已满足 20）。阈值 20→100 且已计 30：继续累积至 100 触发。计数器纯内存，不跨重启。
- **契约累计字段前后对比**：quota 端点命中次数（mock-http 计数）在 acceptance T1/T5 中取同一对象前后值（后 > 前），不只断言标记位。

### 适用性表

| 问 | 答 | 证据 |
|---|---|---|
| ① 交付物有没有破坏性操作（删除、覆盖、提交调用方既有的对象）？ | 有——`setQuotaCallRefresh` 整文件原子写覆盖用户既有阈值配置；阈值命中会发起真实 HTTP 查询（网络出口，只读远端额度端点） | `packages/runtime/src/services/terminal-config-helper.ts` setTerminalConfig atomicWrite；需求记录（主持方运行目录，未入库）第三节裁决④（来源原句见该文件） |
| ② 有没有并发或共享状态？ | 有——模块级计数 Map 多会话共享；`fetchProviderQuota` pending 复用；去重集合有界 FIFO；并发会话 / 并发帧（同一 provider 多会话同时计数，或连续帧跨越 fetch 在途期） | `useQuotaQuery.ts` markPending；`.run/tree-plant/quota-call-refresh/analysis-v2.md` §5 |
| ③ 有没有不可信输入或外部进程输出？ | 有——raw mirror wire 帧 `m` 字段（孙进程 stdout 镜像）、get_state 应答 `data`（孙进程自报）、阈值配置文件（用户可手改，可损坏/越界） | `packages/pi-subagent-cli/src/raw-mirror.ts`；`control-responses.ts` extractPiStateSnapshot；terminal-config-helper corrupted 分支 |

### 用户可见结果清单

| 可见结果 | 形态 | case/人工验收点 |
|---|---|---|
| 套餐浮层额度在高频调用中自动更新（无需 hover，展开即新数据） | 浮层 DOM（PlanQuotaItem 数据/lastFetchAt 变化）+ mock 端点计数，双通道断言 | T1 |
| 设置页用量区新增「额度刷新阈值」输入框，修改即生效 | UsagePage DOM 输入框 | T6 |
| 阈值配置落盘 `quota-call-refresh.json`，重连后仍生效 | 磁盘文件 + renderer 重载后生效 | T6,B5 |

### 方案对比

| 候选方案 | 核心机制 | 保护范围来源 | 取舍 |
|---|---|---|---|
| A. 镜像通路 additive model + renderer monitor（采用） | get_state 握手提取孙进程生效模型 → per-record stamp → raw-mirror 帧 `m` → runtime mirror/tee 透传 → 帧 `model` → monitor 双入口计数 | 计数口径由 shared protocol 类型（编译期锁定帧形状）+ 容错解析规则 + monitor 单测承载；vp/mock-http 探针只驱动真实进程观察外部可观察事实（端点计数、DOM、磁盘），改写不了协议类型与解析规则 | 采用：唯一非 renderer 改动 = 三处 additive 透传（裁决① 已接受）；归因准确且无竞态（引擎 run 启动即持有生效模型，不等 runtime 扫描派生）；「引擎缺省」场景生产不可达（pi 路由恒带 model，非 pi 引擎不写 raw mirror 不在计数面），get_state 提取的价值 = pi pattern 静默换同族条目的防御 + setModel 热切回写 stamp + 解析链前向兼容；zcode 不覆盖（裁决②） |
| B. pi extension 在孙进程侧转发 model | 孙进程装载扩展读 `getModel()`，经隐藏 custom message 回传，runtime 诊断成帧 | 扩展装载面 = 主进程 `--extension` 受管三根白名单 − denylist（`extensions/universal/subagent-workflow/src/host/pi-host.ts`）；该集合可被启动参数/env 改写——mock-http 装配本身就在写实例 agent 目录的模型清单改变孙进程行为面 | 不采用：① 要改派发链核心（白名单/denylist 归属 host/pi-host.ts）；② 转发通道 = 新自定义消息 + runtime 新解析面（host-internals `taiji:model-select` 先例可仿，仍是新协议面）；③ pi 不发射「初始模型」事件（`_emitModelSelect` 同模型 early-return，session_start 拿不到默认模型），只能每轮 `getModel()` 转发（每轮一条自定义消息的噪音）或漏掉初始值；④ 与 get_state 方案对比：B 动白名单 + 建新转发通道 + 每轮转发，A 零新 round-trip、零白名单改动、零新消息类型——成本全面更低 |
| C. runtime 新帧 `session.providerCall` | runtime 从 record 扫描派生 model 后发新帧，renderer 消费新帧 | 同 A（protocol 类型） | 不采用：新帧类型 + 新消费者契约；record 的 model 是扫描派生缓存，tee 发帧时可能未扫到 → 竞态少计；信息与 tee 帧重复 |
| D. 归因到主 agent 当前模型 | 帧到达时读主会话 live state modelId | 归属来源 = live state，可被 `model.switch`/用户切模型随时改写——实验命令（vp `model.switch`）即可改写归属 | 不采用：裁决③ 明文禁止。孙进程生效模型在 spawn 时冻结（= 派发时三层解析产物，无显式声明时即主 agent 当时模型），用户事后切主 agent 即错配——按帧到达时会话 live state 归因在切换后把 A 的调用计到 B 上（verified-findings E1） |

### 开关与状态转移

| 对象 | 状态 | 动作 | 通道 | 会话边界 | 保护 | 处置 |
|---|---|---|---|---|---|---|
| 阈值配置 | 缺省 50（文件不存在） | 计数达到 50 触发刷新 | 自动路径 | 同会话 | 是 | T1 |
| 阈值配置 | 用户改为 3（RPC 已写盘） | 第 3 次调用触发刷新 | 自动路径 | 同会话 | 是 | T5 |
| 阈值配置 | 用户改为 100（当前已计 30） | 继续累积不触发 | 自动路径 | 同会话 | 是 | T5 |
| 阈值配置 | 50→3 热变更且已计 30 | 下一次计数事件触发并归零 | 命令通道（setQuotaCallRefresh） | 同会话 | 是 | T5 |
| 阈值配置 | 文件被外部进程改写（手改为 7） | renderer 重连/重载后拉取生效 | 文件通道 | 跨会话（重连后） | 是 | B5 |
| 阈值配置 | 文件损坏（非法 JSON/越界值） | 回落缺省 50 + corrupted 标记，不写盘破坏 | 文件通道 | 跨会话 | 是 | B5 |
| 计数去重集合 | 已含某 `${sid}:${messageId}` | 同 messageId 帧再次到达（ring 回放） | 自动路径 | 同会话 | 是 | T7 phase A（同上下文回放去重；跨重载计数口径见「计数口径」节） |
| fetchProviderQuota pending | 该 provider 查询在途 | 第二触发点到达（并发会话 / 并发帧跨越在途期） | 自动路径 | 同会话 | 是 | B3；markPending 返回 false 时计数保留，在途落定后下一个计数事件重新触发 |
| quota.enabled 过滤 | provider 未启用额度 | 计数达到阈值 | 自动路径 | 同会话 | 是 | T2（零触发、store 无失败态） |
| 引擎帧 model 字段 | 缺席或形态非法 | 该帧计数 | 自动路径 | 同会话 | 否 | 登记：孙进程生效模型 stamp 的容错过滤——坏形态帧跳过计数（少计方向安全，10 分钟定时兜底），不虚构归属也不回退主 agent 模型（裁决③）；合法 model 的计数由 B2 覆盖，缺席/非法跳过由 monitor 单测覆盖 |

## 验收是什么

本次验收重点 = 触发正确性（主路径/引擎路径/阈值过渡）、归因正确性（裁决③：孙进程生效模型而非主 agent 模型）、回放不双计；全部 case 驱动真实 dev 实例（mock-http 零 token 通道 + CDP + 磁盘证据），真机形态不可退让。验收判据 = acceptance.md 的实机 case 全绿。

## 树形拆分

任务根：
- packages/shared/src/
- packages/core/src/
- packages/runtime/src/
- packages/pi-subagent-cli/src/
- packages/renderer/src/
- packages/ui/src/locale/ 设置页文案的 i18n 键落点（项目 i18n 约定，renderer 设置文案在 ui 包 locale）
- scripts/
- docs/

禁改路径：
- extensions/（裁决①③：pi 扩展派发/执行链零改动——解耦承诺的机器看护）
- e2e/（不新增 playwright spec；真机验收走 verify-taiji 探针）
- .githooks/（不加豁免）
- apps/electron/（无打包面改动）

| 枝名 | 目标 | 依赖 | case |
|---|---|---|---|
| trunk | 主路径端到端（第一条真实宿主路径）：core ROUTE_TABLE 新增 `message.message_end` 条目（payloadGuard = assistant message entry）+ `InboundEffects.onAssistantMessageEnd`；`useQuotaQuery` 抽出模块级 `fetchProviderQuota(pid)`；新模块 `quota-call-monitor.ts`（计数 Map + 有界去重集合 + quota.enabled 过滤 + 阈值判定 + 主入口）；`useMessageEffects` 接线主路径 effect；阈值配置读写通路（runtime helper + `config.quotaCallRefresh` RPC 三用 + settings store 字段 + lifecycle 订阅，**无 UI**——T1/T2/T7 靠探针直写配置文件设小阈值）；探针最小集（main-path / main-path-disabled-provider / replay-dedup 三 scenario） | — | T1,T2,T7 |
| leaf-mirror | 引擎路径归因：`session.subagentEntriesAppended` payload additive `model?: string` + effect 第 4 可选参；`get-state-handshake` 扩展提取 model（复用 control-responses 提取规则，双写播种）；spawn 握手结果与 setModel 回读写 per-record stamp；`raw-mirror` 帧加 `m?: string`（每帧带 stamp 当前值）；runtime `mirror.ts` 容错解析 + last-seen model；`subagent-tee.ts` publish payload 加 `model`（opts getModel thunk）；monitor 第二入口 `recordEngineCall`；探针 engine-path / engine-attribution / engine-hot-switch-attribution 三 scenario | trunk | T3,T4,B2 |
| leaf-monitor | 并发边界：同 provider 多会话同时过阈值的 pending 复用 + 连续帧跨越 fetch 在途期不重查；monitor 单测覆盖 VITE_MOCK 不发帧分支（真机不可构造）；探针 concurrent-dedup scenario | trunk | B3 |
| leaf-config | 阈值配置 UI 面与过渡场景：UsagePage 阈值输入（`v-model` 绑 store，写路径 `config.setQuotaCallRefresh`）+ i18n 双侧 key；helper/RPC/store 读写通路已在 trunk 交付，本枝只补设置页；探针 threshold-transition / threshold-persistence / threshold-file-edit 三 scenario | trunk | T5,T6,B5 |
| leaf-probes | 收尾探针与阴性扫描：aggregation-skip scenario（聚合虚拟键跳过）+ `scripts/check-quota-call-refresh-static.mjs`（runtime 无新增帧类型 / protocol 仅 additive / 禁改路径零改动 / 探针已登记 e2e-map） | leaf-mirror,leaf-config,leaf-monitor | B1,B4 |

顺序：契约新面与高风险枝在前——trunk（主路径 + 协议主路径挂点）→ leaf-mirror（引擎 additive 归因）→ leaf-config（阈值配置）→ leaf-monitor（并发边界）→ leaf-probes（收尾）。

配套义务（不占枝）：
- 新增 monitor 单测文件按 TEST-STRATEGY 登记义务导航登记 `docs/testing/domain-slices/` owner 域；
- 两个新探针脚本落在 e2e-map 现行看护根 `scripts/` 下，须在 `docs/testing/e2e-map.json` 登记为 asset（新增 rule 或并入既有 usage/quota rule，先例 E2E-MODELS-02 / E2E-SCHED-01）——否则 pre-commit 的 select-affected-e2e --staged 红灯；
- 文档同步（C-proc-10）：`docs/architecture/data-source-registry.md` #72 触发点补「调用计数触发沿」+ monitor 模块登记；`docs/architecture/v3-specs/coding-plan-quota/design.md` 补一节调用计数刷新设计；
- 不需要 changeset（`@taiji/*` private，产品功能语义走 Electron 发布线）。

## 非功能设计

| 项 | 类别 | 不做会怎样 | 预计多久出问题 |
|---|---|---|---|
| 去重集合有界（按会话分区，每会话 1024 条 FIFO——≥ MessageBus ring 容量 1000，回放不双计；D4-2 分区防跨会话噪声挤键） | 容量 | 无界集合随帧数线性增长，renderer 内存泄漏；容量不足则回放双计伪触发 | 数天高频使用即出 |
| 去重分区 Map 无会话级清理（模块级簿记无 renderer 生命周期 scope，不挂 registerSessionCleanup） | 容量 | 全局上界 = 进程内有过去重活动的会话数 × 1024 条；不清理则长跑进程随会话数单调增 | 数百个会话后才见常驻增长（每条键为短字符串，量级 KB/会话），远小于 ring 回放本身的内存代价 |
| wire `m` 字段与 get_state data 容错解析（非字符串/空/无 `/` 段 → 视为缺席） | 可靠性 | 坏形状帧令 tee 或 renderer effect 链抛错 → 镜像通路 degraded、计数链断 | 首次遇到非规范孙进程输出即出 |
| 阈值配置越界校验（正整数 1–10000，越界拒写不落盘）+ 损坏回落缺省 + corrupted 标记 | 可靠性 | 手改坏文件令阈值取 NaN → 计数永不触发或每次都触发 | 用户首次手改即出 |
| monitor 触发失败统一走 `fetchProviderQuota` 失败态契约（store setError 保留旧 data），不另建 try/catch 第二套口径 | 可靠性 | 两套失败口径 → store error 形态漂移、浮层与容量卡展示不一致 | 首次触发失败即出 |
| 计数 Map 按 provider 维度（非全局单计数） | 业务安全 | 全局计数会把低调用 provider 的额度也刷掉 → 无效 HTTP 与失败态污染 | 首次多 provider 使用即出 |
| 阈值读取每次计数事件现读 store（无缓存副本） | 可靠性 | 缓存副本使热变更过渡语义与定义漂移 | 首次改阈值即出 |
| 阈值配置文件的格式演进（v1 仅 `threshold` 单字段） | 兼容性 | 不迁移：读侧缺字段/类型不符/损坏一律回落缺省 50 + corrupted 标记（照 terminal 范式），代价 = 未来增字段时旧版文件按缺省生效、需用户在设置页重存一次（v1 无存量旧版，零迁移成本） | 用户首次手改文件或未来增字段时 |

### 显式不做

| 项 | 理由 | 题目提及 | 重审触发 |
|---|---|---|---|
| zcode 引擎的 subagent/workflow 调用计数 | 裁决② 明确不做；zcode-subagent-cli 不写 raw mirror（verified-findings B8），补镜像属另一个任务 | 是 | zcode-subagent-cli 增加 raw mirror，或用户要求覆盖 zcode 引擎 |
| btw 线会话的完整覆盖 | surface `'btw'` 不在侧栏列表，仅 drawer 打开时订阅（verified-findings A8）；少计方向安全，10 分钟定时兜底 | 否 | 用户投诉 btw 线会话额度不更新 |
| 聚合路由成员展开（虚拟键 `aggregation/<routeId>` 跳过） | settings 中无该 provider 条目，quota.enabled 过滤自然跳过；v1 不展开路由成员 | 否 | 用户配置路由且投诉路由会话额度不刷新 |
| rename-session 等扩展自带 LLM 调用计数 | 该类调用是否发 `message.message_end` 未核实（analysis-v2 §9.5 待核实行） | 否 | D2 核实后发现该类调用量大 |
| 仅计带 usage 的轮次（口径取全部 assistant 消息） | aborted/error 轮同样打了 provider；统一口径更简单，见「计数口径」节 | 否 | 用户要求按计费轮次对齐 |
| 收起态跳过触发（与 10 分钟定时「收起跳过」对齐） | 收起也触发：代价至多每 N 次调用一次 HTTP，收益是展开即新数据 | 否 | 浮层收起态仍收到刷新请求造成干扰 |
| 计数跨重启/HMR 持久化 | 纯内存计数器，重载清零后由挂载首查兜底 | 否 | 用户要求重启后立即按历史量触发 |
| 阈值做 pi ext-config 化（与 network-proxy 等同文件） | 题目要求 settings + 读某个文件；ext-config 是第二套配置面，不做 | 否 | 用户要求阈值与其它扩展配置同文件管理 |
| card-01/任务线索：provider 删除后计数器残留 | 计数 Map 无 reset 钩子（不引入测试专用导出面）；残留键 = 出现过的 provider id 小整数，provider 重建后自然复用 | 否 | 用户要求会话删除后立即释放全部计数态 |
| card-02/任务线索：fetch 双 RPC 不传 AbortSignal | ADR-0190 禁取消语义的时间化改造；用户停止会话后在途 RPC 落定写 store 由「在途关闭额度」守卫（F01-1 修复）兜底误显示 | 否 | ADR-0190 白名单调整或用户要求停止即取消在途查询 |
| card-03/判别判据：两进程并发 set 的终态语义 | 单用户单窗口场景不可达（实测后写覆盖 last-writer-wins，值与任一写入方一致） | 否 | 多窗口/多实例并发编辑阈值成为真实场景 |
| card-04/重点：remote-config 缓存 envelope 伪造 fetcher | envelope 经 isQuotaFetchersRemoteConfig 强校验（version===1 + 逐 fetcher guard）；伪造缓存 = 已持本机写权限的攻击者自伤场景 | 否 | 威胁模型扩展到「本机不可信写方」 |
| card-05/4a：依据建立后被合法通道改写 | 本任务的「安全依据」= 阈值配置（非开关/非锁）；读取-判定在单次计数事件内同步完成，无「依据建立→动作」跨窗口；唯一跨窗口形态 = 阈值热变更，由「新阈值对下一次计数事件生效」契约覆盖（T5） | 否 | 计数判定被拆成跨帧的多步依据链 |
| card-05/5：路径别名形态矩阵 | 本任务无「路径参与键推导/去重」的形态（键 = providerId + sessionId + messageId 拼接，均非文件路径）；存储路径由 getConfigDir() 单点推导，无别名参与 | 否 | 计数键引入文件路径分量 |
| card-05/6：存储根锚定环境变量的重定向后果 | getDataDir() 缺省 ~/.taiji-dev、prod 仅 PACKAGED 显式触达（C-proc-26）；vitest guard 固定 tmp | 否 | 数据目录布局再变更（新 C-proc 条目） |

### 编号对照

| 编号 | 含义 |
|---|---|
| card-01 | 流程内部「开关在途」清单：共享状态在途处置的必查项 |
| card-03 | 流程内部「竞态」清单：并发竞态处置的必查项 |
| card-04 | 流程内部「注入与伪造」清单：不可信输入处置的必查项 |
