# usage-ledger 设计（D1 扎根深评产物）

## 背景与目标

taiji 设置页统计信息（provider/模型用量）目前从 session JSONL 现扫现算（`usage.getStats`，per-file 分片缓存仅存内存），有两个结构性问题：① 会话 JSONL 被删除后对应统计随之消失，历史不可回溯；② 现有 `UsageRow` 粒度（day × provider × model × project 聚合行）装不下 R1 要的分析维度（每模型调用数、工具细分、思考长度/次数、中位数/最大最小值）。本设计给 taiji 加一个跨会话的持久用量账本（usage ledger）：事件级落盘、runtime 侧聚合、UI 只消费聚合结果。给统计页用户与后续任意统计扩展用；现在做是因为 R3/R4 已裁决要持久账本并给了硬预算（100× 规模 ≤1GB）。本运行只做设计不实施（R4「暂不实施」）。

| 编号 | 目标 | 来源原句（逐字） | 限定词落点 | case/落点 | 验收锚 |
|---|---|---|---|---|---|
| G1 | 事件级持久账本，原始数据尽量保留（五分类事件全量入账，含完整 usage/思考/工具维度） | 「可以，不过要尽量保留原始数据，方便后续进行各种其他统计计算。」 | 机制——用量记录=事件记录（预聚合桶装不下分位数，见方案对比②），usage 六字段原样保留 | B1、B10 | brief R4 原句 + brief 三节 pi JSONL 字段清单（已实测） |
| G2 | 会话 JSONL 删除后统计保留（账本独立于 session 存储树） | 「这里有个问题，就是我的会话数据是会删除的，这些统计信息是否应该单独保存？后续统计是否应该更快捷？是否要建立sqlite来存储历史信息，确保后续删除会话也可以使用？」 | 机制——账本落 `<dataDir>/usage-ledger/` 全局层（不入 ADR-0141 per-session 树），删除会话不触账本 | T3、B6 | brief R3 原句 + AGENTS.md ADR-0141 数据目录纪律 |
| G3 | 存储成本逐字段验算，100× 规模最终存储 ≤1GB（硬约束） | 「另外要计算下存储成本，以100倍当前会话的规模来作为计算标准，要求最终存储信息不超过1GB。」 | 机制——本文件「存储成本验算表」逐字段给字节 + B9 机器断言平均记录字节上限 | B9 | brief R4 原句 + brief 三节实测表（9,944 事件记录 ×100 ≈ 1,000,000 行） |
| G4 | R1 统计维度全部可出：每模型调用分析、每模型触发工具与工具细分、思考长度、思考触发次数、上述指标的中位数与最大最小值 | 「至少要支持类似：每个模型的调用情况分析，每个模型触发工具、具体工具细分的统计、模型思考长度、思考触发次数等统计、以及这些统计信息的中位数、最大最小值等。」 | 机制——事件行聚合出全部维度；分位数=精确值（nearest-rank，见设计正文「聚合口径」） | B1、B7、T1 | brief R1 原句 |
| G5 | 统计更快：增量入账 + 账本重建替代全量冷扫 | 「后续统计是否应该更快捷？」 | 机制——游标增量扫描（只解析追加字节）；100× 冷扫 ≈44.5s（445ms×100 外推）一次性消除为建账首扫 | T4、B10 | brief R3 原句 + brief 三节实测（冷全量扫描 445ms） |
| G6 | 聚合在 runtime 侧做，原始记录不出 runtime（RPC 只回传聚合结果，含按来源分组的聚合视图） | 「宿主建议：聚合在 runtime 侧做，原始记录不出 runtime（RPC 只回传聚合结果）」 | 机制——分位值数组只在 runtime 内存持有；RPC 响应仅聚合视图 | B8 | brief 二节 J6 |
| G7 | 入账时机=统计页打开时惰性入账（拉取驱动），不 watch、不轮询、不加后台任务 | 「宿主建议：入账时机 = 统计页打开时惰性入账（拉取驱动）；不 watch 文件、不轮询、不加后台任务」 | 机制——RPC 触发 ingestSync 单飞；无 watcher/interval/常驻任务（ADR-0122 合规） | B13 | brief 二节 J5 + 任务仓 AGENTS.md「ADR-0122 事实驱动」红线 |
| G8 | 用量记录隐私语义两案显式呈现，待用户裁决（默认案B：行不带 sessionId） | 「宿主建议：用量记录不带 sessionId（隐私语义：删会话不留痕），另给「清除使用统计」入口」 | 显式取舍——设计按案B出全量细节；案A 代价全列于方案对比④，用户未裁决前不锁死 | B8 | brief 二节 J3（用户未明确回应，R4「尽量保留原始数据」与本条张力须显式呈现） |
| G9 | subagent 会话与 workflow 派发出的 agent 消耗全部入账（用户裁决 2026-12-01：都要记录） | 「subagent 和 workflow，都是消耗的，都要记录」 | 机制——入账源清单三类：主会话 `getSessionsDir()` 两层 / subagent 会话 `agent/subagents/*/sessions/*.jsonl` / zcode 引擎消耗 `engines/zcode/session-db/db.sqlite` 的 turn_usage+tool_usage 表；workflow 自身不产生独立消耗，其消耗=派出的 agent 会话，归属键 `subagents 目录下的 records 记录文件` 的 rootSessionId+parentRunId | B14、B15、B16 | 用户裁决原句（brief 二节 J4 已更新） |
| G10 | 本运行只交付设计，暂不实施 | 「然后走 tree-plant 进行方案设计和审查，用 mid subagent。暂不实施」 | 显式取舍——产物=四文档（design/acceptance/api/fact-check），零代码改动 | 不可机验：文档交付物（root gate 核对四文档存在与章节完整） | brief R4 原句 + brief 六节「不做：任何代码实现」 |

### 适用性表

| 问 | 答 | 证据 |
|---|---|---|
| ① 交付物有没有破坏性操作（删除、覆盖、提交调用方既有的对象）？ | 有 | 「清除使用统计」入口物理删除 `ledger.jsonl` + `cursors.json`，已删会话的历史统计不可恢复（本文件「清除统计入口」节）；账本撕裂尾修复含 truncate 自身文件动作（「恢复语义」节） |
| ② 有没有并发或共享状态？ | 有 | WS handler 为 async，两个 `usage.getAnalysis` 可并发交错（ packages/runtime/src/transport/usage-message-handler.ts:27-35 ）→ 触发两次并发 ingest；runtime 内存账本态为共享可变态 → 单飞互斥设计（「入账链路」节） |
| ③ 有没有不可信输入或外部进程输出？ | 有 | session JSONL 是 pi 子进程落盘产物，字段类型不可信（现状已逐字段 typeof 防御： packages/runtime/src/services/usage/usage-stats-service.ts:320-433 ）；账本文件自身可被外部改写/撕裂/损坏（「恢复语义」节三通道：撕裂尾/游标损坏/世代翻新） |

三问全有 → full 流程（本运行即 full）。

### 用户可见结果清单

| 可见结果 | 形态 | case/人工验收点 |
|---|---|---|
| 统计页新增分析统计：每模型调用数、工具细分（次数/时长分位）、思考长度/次数、调用时长与 token 分位数 | 页面区块（5 tab 认可方向落位） | T1 + 人工验收点：对照 brief 四节「UI 形态参考」（交互 demo 已获用户认可的方向）核对信息结构完整性 |
| 删除会话后重新打开统计页，对应用量数字不减少 | 页面行为 | T3 |
| 「清除使用统计」入口（设置-统计页内，带确认） | 按钮 + 确认对话 | T2 + 人工验收点：确认文案须写明「已删除会话的统计将永久清除、存活会话将重新累计」 |
| 统计页数据时点标注与首次建账进度态（100× 规模首扫 ≈44.5s 期间不得白屏） | 文案/状态 | 人工验收点：种子大账本场景核对页面呈现「统计库初始化中」类状态反馈而非无响应 |
| RPC 契约、账本文件本体 | 内部（非用户可见） | T1, T2, T3, T4, B1, B8, C1 |

### 方案对比

#### ① 存储形态：JSONL append-only 账本 vs SQLite(node:sqlite)（brief J2）

| 候选方案 | 核心机制 | 保护范围来源 | 取舍 |
|---|---|---|---|
| 案A JSONL append-only 账本（**选定**） | 单文件事件行追加；游标 sidecar 记 (世代, 字节偏移, 尾哈希)；撕裂尾重建期截断；记录级去重键 k 兜底游标落后 | 保护范围来源=账本文件自身内容（append-only 追加，唯一写者=runtime 入账链路；游标可从用量记录键重建，非占位）；实验命令可改写——case 探针在 mkdtemp 夹具内自建账本自由读写以验证恢复语义（B2/B3/B4/B10），夹具隔离不触真实数据目录——**可改写（夹具内）**。游标落后窗口由记录键 k 去重兜底（B2/B4）；撕裂尾由「末尾记录无换行或 parse 失败即丢弃+截断」恢复（B3）；重建态≡增量态由等价 case 锚定（B10） | 零新依赖（打包红线：新增 npm 依赖须同步 tsup noExternal，JSONL 零风险）；人可读可手修、与仓内文本日志文化同构；复用既有 readline 流式范式（ packages/runtime/src/services/usage/usage-stats-service.ts:246 scanFile 同构）。代价=重建需全文件流式解析（1M 行估算 1.5–3s，D2 核实，论据 A2）；无随机查询能力——当前访问模式（全量顺序扫+内存聚合，实测聚合 1ms@1万行）用不到 |
| 案B SQLite(node:sqlite) | `DatabaseSync` 单库文件；`INSERT OR IGNORE` 主键去重；SQL 聚合 | 保护范围来源=单库文件的事务原子性与主键约束（SQLite journal）；实验命令可改写（临时库文件自由读写）——**可改写（夹具内）** | 优势=去重与崩溃一致性更省心、随机查询/索引能力富余。淘汰理由：① 能力富余无需求对价（J2 实测聚合 1ms，无 join/索引/随机切片需求）；② 二进制档不可读难手修，与文本日志文化相悖；③ `DatabaseSync` 为同步 API，大扫描需分片让步事件循环，异步纪律反而更繁；④ 引入内建依赖面须验证 Electron 42 打包行为（论据 A1，仅案B 需要核实）。诚实备注：若未来出现「按任意维度随机切片查询」需求，本对比反转，届时经账本 v 字段版本做导出迁移（格式演进已预留） |
| 案C 双写（JSONL 账本 + SQLite 派生索引） | 账本为真相源，SQLite 为查询索引 | 保护范围来源=账本为真相源（同案A append-only），SQLite 为纯派生索引可随时重建；实验命令可改写——**可改写（夹具内）** | 不采纳：违反单一事实源偏好（全局 AGENTS「架构偏好」），双写原子性引入新问题面，查询需求不存在时纯负担 |

结论：**确认宿主建议（brief J2），选案A**，反驳未成立——案B 的 UPSERT 去重优势被「记录键 k + 游标可从账本内容重建」设计追平（见「入账链路」节崩溃窗口分析），而案A 在依赖面、可检视性、范式复用上占优。

#### ② 用量记录粒度：事件记录 vs 预聚合桶（分位数跨桶合并的数学问题正面处理）

| 候选方案 | 核心机制 | 保护范围来源 | 取舍 |
|---|---|---|---|
| 案甲 事件记录（**选定**） | 每个计入事件一条记录（m/t/c/r/u 五型，见设计正文），聚合时对全组值数组取精确分位 | 保护范围来源=行是源事件一次提取的忠实投影（提取器共享单源），等价性由 B1/B10 锚定；实验命令可改写（夹具内自建账本与 fixture JSONL）——**可改写（夹具内）** | R1 明示「中位数、最大最小值」——中位数是序统计量，**不可跨桶分解合并**（两组值合并的中位数不是各桶中位数的任何函数），min/max 虽可合并但 median/p95 不行；要精确分位只有两条路：存值数组（=案甲换名）或近似草图（t-digest，引入不可声明误差，违背 R4「尽量保留原始数据」）。存储成本实测可承受（验算表：典型 ≈233B/行 ×1M ≈ 233MB ≤1GB） |
| 案乙 预聚合桶（day×prov×model 存 sum/count/min/max） | 聚合先行，存储省 ~20× | 保护范围来源=无独立真相源（桶=派生值，真相源仍是明细）；实验命令可改写——**可改写** | 淘汰：给不出精确中位数（上述数学问题）——要么违背 R1 要么退化成案甲；且 R4「方便后续进行各种其他统计计算」被桶粒度锁死（未预聚合的维度永远查不出） |
| 案丙 混合：事件记录 + 派生日桶缓存 | 桶=纯派生缓存，随时可重建 | 保护范围来源=事件记录为真相源，桶=纯派生缓存可重建；实验命令可改写——**可改写** | 作为读性能优化登记显式不做（重建估算 ≤3s 已够快，两套聚合态=漂移面）；重审触发见显式不做表 |

结论：**事件记录**。分位数需求是账本粒度决策的关键论据：它把粒度下界钉在「事件级」。

#### ③ 层归属：提取 / 账本 I/O / 聚合 / 类型 / UI 逐层比较

| 层 | 候选落点 | 比较 | 选定 |
|---|---|---|---|
| 明细提取（JSONL 行→五型事件） | runtime services（唯一可行） | 数据源 `getSessionsDir()` 推导与 pi 路径持有点都在 runtime（ packages/runtime/src/services/usage/usage-stats-service.ts:15 import infra/pi/pi-paths.js）；renderer/core 拿不到文件。提取器从现有 scanFile 抽出为共享单源，消费方=现有 getStats 投影 + 账本入账——禁止两套五分类判定并存（统计口径单一事实源） | runtime：`services/usage/usage-session-extractor.ts`（新），scanFile 重构为消费该提取器（行为保持，存量 fixture 全绿为锚） |
| 账本 I/O（append/rebuild/cursors 原子写） | runtime services vs main | 账本唯一写者是 runtime 入账链路（main 不写）；数据目录写权限与既有 runtime 日志同域 | runtime：`services/usage/usage-ledger-store.ts`（新） |
| 纯聚合数学（分位数 nearest-rank、分组合并、工具细分汇总——输入值数组/分组行，输出聚合视图，无 IO 无 node API） | core domain vs runtime services vs shared | runtime 已声明 `@taiji/core` workspace 依赖（ packages/runtime/package.json:17 ）→ 放 core 可被 runtime 直接消费、无新依赖边；core 是既有用量聚合的家（ packages/core/src/domain/usage/usage-aggregate.ts:1 同位分工）；shared 只放纯类型+常量不落逻辑（既有分工范式） | core：`packages/core/src/domain/usage/usage-analysis-math.ts`（新）；runtime 持有值数组并调用；core 不持有账本状态 |
| 类型与常量 SSOT | packages/shared（唯一合理） | WS 契约两端=runtime+renderer，shared 是既有单源位（usage-stats.ts 同款）；「约定落在代码里」红线=常量表+字段注释落在类型旁 | shared：`packages/shared/src/usage-ledger.ts`（新，含记录格式、记录类型常量、分位指标注册表、版本常量），经 index.ts 导出； packages/shared/src/protocol.ts 增两对消息类型 |
| UI 消费 | renderer 组件层 | core 出聚合视图模型 → renderer 渲染（与现页分工一致） | renderer：`components/settings/usage/` 内扩展 |

结论：提取与账本 I/O 归 runtime services；聚合数学归 core（runtime 已有依赖边，证据 package.json:17）；类型归 shared；与 brief J6「原始记录不出 runtime」一致——原始值数组只在 runtime 内存态存在。

#### ④ sessionId 隐私两案（brief J3，待用户裁决）

| 候选方案 | 核心机制 | 保护范围来源 | 取舍 |
|---|---|---|---|
| 案A 行带 sessionId | 用量记录加 `sid` 字段；k 键直接用 sid | 保护范围来源=账本文件 + 记录键（同案B）；实验命令可改写（夹具内）——**可改写（夹具内）** | 得=可回看（会话级下钻：哪次会话贡献多少）与按会话遗忘的定位能力。代价=① 删除会话后账本仍留 sid（删除留痕，违背「删除语义干净」）；② 「清除统计」之外还须配「按会话遗忘」入口才算隐私闭环，UI/契约面变大；③ 记录体积 +~40B/行（约 +17%）。**用户未明确回应（brief J3 状态），R4「尽量保留原始数据」与本条张力真实存在** |
| 案B 行不带 sessionId（**默认，宿主建议**） | 行无 sid；去重键 fk=源文件相对路径的 16-hex sha256 伪名；游标 sidecar 在源文件删除时同步剪除 | 保护范围来源=账本文件 + 记录键去重（与 sid 无关）；实验命令可改写（夹具内）——**可改写（夹具内）** | 得=删除语义干净（账本无会话身份字段）。代价=① 无法会话级回看；② **诚实声明弱留痕**：fk 伪名不可逆，但仍可聚类识别「同一已删会话」的事件集合；若用户要求严格无痕，「清除统计」整档删除即唯一彻底通道。记录体积不加 |

两案共同面：project basename/provider/model/toolName 仍入账——与现有 UsageRow 隐私位面一致（现有行即含 provider/model/project），无新增暴露。**本设计按案B出全量细节；裁决改案A 时为增量演进（记录格式 有 v 版本字段，新行加字段无需迁移旧账本）**。状态见「开关与状态转移」表第 9 行。

#### ⑤ subagent / workflow 消耗入账（用户裁决 2026-12-01：都要记录）

| 候选方案 | 核心机制 | 保护范围来源 | 取舍 |
|---|---|---|---|
| 案甲 三类入账源全接入（**选定，用户裁决**） | 源清单为代码常量表，三类源：① 主会话 `getSessionsDir()` 两层；② pi 引擎 subagent 会话 `agent/subagents/*/sessions/*.jsonl`（与主会话同构，复用同一提取器）；③ zcode 引擎消耗读 `engines/zcode/session-db/db.sqlite` 的 `turn_usage`+`tool_usage` 表（pi 会话文件里没有） | 保护范围来源=源清单代码常量表 + 各源客户端的读取契约（pi JSONL 流式 / zcode 只读 SQL）；实验命令可改写（改常量表即变入账范围，夹具内可造合成源）——**可改写** | 用户裁决原句「subagent 和 workflow，都是消耗的，都要记录」；实测预算：主会话 11,582 事件 / 1.4MB + subagent 42,183 事件 / 4.9MB → 合计 53,765 事件、6.3MB，100× 投影 **≈634MB ≤1GB**（余量 1.6×，瘦身记录格式后；压缩比 75×，见存储验算）。代价=两类源三种读取协议、zcode 库路径推导与只读隔离、归属维度定义 |
| 案乙 只入主会话（原二期方案） | 源清单只含主会话两层 | 同左——**可改写** | 淘汰：用户已裁决要记录；且实测证明预算可容纳（634MB），原「未实测不扩大范围」的理由已消失。代价=统计口径天然漏掉约 78% 的事件（subagent 42,183 vs 主会话 11,582） |
| 案丙 只入 pi 引擎 subagent，不读 zcode 库 | 源清单含主会话 + pi subagent | 同左——**可改写** | 淘汰：zcode 引擎派发的 subagent 消耗只在 zcode 库（`turn_usage` 表 14,089 行 / `tool_usage` 528,943 行实测），不读即漏掉该引擎全部消耗，与「都要记录」冲突 |

口径说明（G9 落点）：workflow 不单独入账——`workflow/**/runs/*.record.jsonl` 的 `agent-settled` 只有 durationMs、无 token 字段（已实测），其真实消耗全部落在它派出的 agent 会话；归属维度（mode=main/subagent、engine=pi/zcode、workflowRunId）记入记录字段，供分析页按来源分组。

### 开关与状态转移

本设计涉及：清除统计入口（一次性破坏语义）、原始记录不出 runtime（无条件保护句）、删除会话统计保留（无条件保护句）、账本完整性恢复（条件拒绝句）。逐条登记：

| 对象 | 状态 | 动作 | 通道 | 会话边界 | 保护 | 处置 |
|---|---|---|---|---|---|---|
| ledger.jsonl + cursors.json | 已含历史统计 | 执行清除统计 | 命令通道（设置页 → usage.clearLedger） | 跨会话（重启后不复活） | 否 | C1（清除后两文件不存在、内存态零、RPC 返回零态） |
| 已删会话的账本历史 | 清除完成（账本空） | 增量扫描与重建 | 自动路径 | 跨会话（重启后） | 是 | C1（存活会话重新回填后，已删会话的差值不得回填——断言删除前后总量差恒定） |
| ledger.jsonl 尾行 | 撕裂（崩溃残缺、末尾记录无换行或 parse 失败） | 重建读取与后续追加 | 自动路径 | 跨会话（重启后） | 是 | B3（撕裂记录不入统计；追加前截断至最后完整行；截断后追加恢复正常——双向覆盖） |
| cursors.json | 缺失或损坏（parse 失败） | 重建 | 自动路径 | 跨会话 | 是 | B4（视游标为空做全量回填，记录键 k 去重不双计） |
| 源 session 文件 | 被原地重写（尾哈希不匹配，如归一化迁移） | 增量扫描 | 自动路径 | 跨会话 | 是 | B5（世代 g 递增全文件重解，旧世代行不入统计不双计） |
| 已删会话的用量记录 | 源 session 文件已删除 | 增量扫描 | 自动路径 | 跨会话（重启后） | 是 | B6（用量记录保留、游标条目剪除，数字不回退） |
| usage.clearLedger | 清除进行中重复调用（并发双击） | 再次清除 | 命令通道 | 同会话 | 是 | C2（幂等：二次清除成功或 no-op，不抛未捕获错误、不删出异常） |
| usage.getAnalysis 响应 | 任意 filter 组合 | 返回聚合 | 命令通道（RPC） | 同会话 | 是 | B8（静态断言响应类型无事件记录数组、无 sid 字段——原始记录不出 runtime） |
| 用量记录 schema | 默认案B（无 sid） | 入账与读取 | 自动路径 | 跨会话 | 是 | B8（记录格式 静态断言无 sid 字段；裁决改案A 时本行与 case 随裁决修订） |

无独立启停开关（无开关本身登记于显式不做表）；无上限配额机制（1GB 为设计预算非运行时闸，同登记）。

## 设计正文

### 账本存储格式

**目录与落点**：`<dataDir>/usage-ledger/`，具名推导函数 `getUsageLedgerDir(dataDir?)` 落 packages/shared/src/paths.ts （与既有全局目录 'extensions'/'npm'/'tmp' 同款形态，锚 packages/shared/src/paths.ts:400-427 ）。全局层、跨会话持久，**不入 ADR-0141 session 存储树**（形态同 logs/ 根类全局豁免）；实施时在 ADR-0141 豁免清单同 commit 登记，并按 fact-check 环境盘点登记 docs/testing/e2e-map.json。

**文件布局**：

| 文件 | 角色 | 写法 | 原子性 |
|---|---|---|---|
| `ledger.jsonl` | 事件行，append-only，UTF-8，`\n` 分隔，一条记录对应一个事件 | appendFile | 追加语义；撕裂尾经截断恢复（见恢复语义） |
| `cursors.json` | 入账游标（per 源文件） | 全量重写 | tmp + rename 原子写 |

**记录格式（v1，字段名压缩、omit-absent）**。记录类型五类，`t` 字段区分：`m`=assistant 主桶事件、`t`=toolResult 工具事件、`c`=compaction/branch_summary 压缩事件、`r`=rename-session custom 事件、`u`=usage entry 事件（五分类判定单源= packages/runtime/src/services/usage/usage-stats-service.ts 现有五类，记录类型字母与分类一一对应）。

**归属元数据记录（g 型，2026-12-01 预算修正新增）**：provider/模型/项目/来源/引擎/run 在同一会话内几乎恒定，逐条重复在 100× 规模下占 74B/条（≈400MB）——这是 1GB 预算装不下的主因。改为「同一归属只写一条 g 型记录 + 事件记录用 `o` 引用」：

| 字段 | 说明 |
|---|---|
| `ok` | 归属键（事件记录 `o` 引用它）；归属变化（model_change 等）时追加一条新 g 记录 |
| `ts/p/m/pr/src/eng/run` | 归属内容（语义同事件行，只是一处写一次） |

事件记录（m/t/c/r/u）公共字段：`v`（版本）、`k`（去重键）、`t`（类型）、`ts`（**epoch 毫秒数字**，非 ISO——省 11B/条）、`d`（本地日）、`o`（归属引用）：

| 字段 | 型 | 来源 | 缺失语义 |
|---|---|---|---|
| v | num | 常量 LEDGER_ROW_VERSION=1 | 恒在 |
| k | str | 去重键 = `${fk}:${g}:${lineNo}`；fk=源文件相对路径 16-hex sha256；g=世代号；lineNo=源文件内 1-based 行号 | 恒在 |
| t | str | 行型 | 恒在 |
| ts | str | pi entry.timestamp 原样（ISO） | 无 timestamp 的行不入账（对齐现扫描 'skip' 语义） |
| d | str | 入账时本地时区 'YYYY-MM-DD' 冻结（D6 禁 UTC 切日，锚 packages/runtime/src/services/usage/usage-stats-service.ts toLocalDate） | 同上 |
| p | str | provider（c/r 型为虚拟桶名 'compaction'/'rename-session'） | '(unknown)' 诚实回退 |
| m | str | model（responseModel ?? model；c/r 型按现扫描权威回退规则） | 同上 |
| pr | str | session 头 cwd 的 basename（复用现扫描 cwd 提取） | '(unknown)' |

m 型独有：`du`(durationMs)、`th`(思考块字符总数)、`tc`(思考块数)、`tl`(thinkingLevel，omit-absent)、`u`(usage 六字段压缩键 i/o/cr/cw/r/c = input/output/cacheRead/cacheWrite/reasoning tokens/cost.total)、`to`(工具计数对象 `{工具名: 次数}`，来自该消息 content 的 toolCall 项)。

t 型独有：`tn`(工具名)、`du`(toolResult.durationMs)、`err`(isError，仅 true 时写)、以及**入账期配对归属的 p/m**——扫描同文件顺序流时维护 toolCallId→(provider,model) 配对表，toolResult 到达时归属；配不上（如文件截断续传）→ '(unknown)' 诚实回退。t 型入账不限 usage 有无（R1 工具时长统计需要全部 toolResult；现扫描 ② 类只计带 usage 的口径不改变，投影口径差异由各消费方声明）。

c/r/u 型：按现扫描 ③④⑤ 类对应字段入账（usage 六字段同 m 型 `u`）。

### 入账链路

**触发**：`usage.getAnalysis`（及清除后首次查询）→ `ingestSync()` 单飞互斥（in-flight promise 复用，② 并发证据的处置）；无 watch/轮询/后台任务（G7）。

**入账源清单**（代码常量表，三类；用户裁决「都要记录」）：

| 源 | 路径/读取方式 | 增量机制 | 说明 |
|---|---|---|---|
| s-main | `getSessionsDir()` 根层 + 一层 encodeCwd 子目录（ packages/runtime/src/services/usage/usage-stats-service.ts:126-152；`.tmp-migrate-*` 排除规则同源） | per-file 游标（mtimeMs/size/tailHash） | 主会话 |
| s-sub-pi | `getPiAgentDir()/subagents/*/sessions/*.jsonl`（pi 引擎派发的 subagent，与主会话同构，复用同一提取器） | per-file 游标（同上） | 归属取同目录 `subagents 目录下的 records 记录文件` 的 rootSessionId / parentRunId / origin / engine |
| s-zcode | `getDataDir()/engines/zcode/session-db/db.sqlite`（只读打开）：`turn_usage` + `tool_usage` 两表 | per-table 游标（表内自增 rowid 高水位 + 行内容指纹） | zcode 引擎的消耗不落 pi 会话文件，只能读库；库文件缺失/损坏 → 视为空源并计数（fail-visible，不崩） |

**zcode 源的记录映射**：`turn_usage` 一行 → 一条 m 型记录（session_id→fk、turn_id→记录键、started_at→ts、input/output/reasoning/cacheRead/cacheWrite 直接映射 usage、duration_ms→du、tool_call_count/tool_error_count→tc/to）；`tool_usage` 一行 → 一条 t 型记录（tool_name→tn、completed_at-started_at→du、status→err 判定）。模型/provider 取自 `dwf_actor`/`session` 关联（无关联时诚实回退 '(unknown)'）。zcode 库只读打开，绝不写——避免与 zcode 引擎竞争。

**增量判定**（游标 per fk = `{g, offset, tailHash}`）：
1. stat (mtimeMs,size) 与游标记录一致 → 跳过；
2. size 增长 → 读 offset-64 起 64 字节算哈希对比 tailHash：匹配=真追加 → 只解析 offset 之后字节；不匹配=重写嫌疑 → g+1、offset 归零全文件重解；
3. size 缩小或 mtime 变 + 上述不符 → 同 2 后半（g+1 全重解）；
4. 文件消失 → 剪游标条目（用量记录不动，G2/B6）。

**落盘顺序**：先追加用量记录，再原子写 cursors.json。崩溃窗口分析：行已追加、游标未更新 → 重启重建从用量记录键得出 per-fk 当代世代内最大 lineNo（世代 scoping：先取 per-fk max 世代 g——游标有效时以游标 g 为准，游标损坏/缺失时从用量记录键取 max g——再在该 g 内取 max lineNo；跨世代字面取 max 会把旧世代行号当跳过阈值，在「B5 重写 + 当代崩溃窗」组合下永久漏计，D2 簇3 前提2② WARN 已修订）→ 重扫按「当代 g 内行号 ≤ 已入账最大行号」跳过追加 → 不双计；行追加半截 → 撕裂尾恢复（下节）。即**游标可从账本内容重建**，两文件无强一致需求，这是案A 可靠性的根基（方案对比①）。

**重启恢复（rebuild）**：首个分析 RPC 触发——readline 流式读 ledger.jsonl，逐条 JSON.parse；重建内存聚合态 + per-fk 最大 lineNo 索引（世代 scoping 同上：当代 g 内取 max）+ 文件尾偏移；末尾记录撕裂（无 `\n` 结尾或 parse 失败）→ 丢弃并记 truncateTo，下次追加前截断。

**恢复语义汇总（对应状态转移表 3-6 行）**：撕裂尾=丢弃+截断；游标损坏/缺失=视空全量回填（k 去重不双计）；源文件重写=世代翻新；源文件删除=剪游标留用量记录。全部通道为事件驱动或拉取驱动，无任何时间判死/等待机制（ADR-0190 合规：无超时判死、无退避恢复）。

**内存态结构**：分组累加器（day×prov×model×project → 标量 metrics）+ 分位值数组（per prov×model：调用时长、思考字符、输出 token 三组；per prov×model×tool：工具时长）。值数组=明细在内存的唯一形态，只在 runtime（G6）。上界估算见非功能设计表。

### 聚合与 RPC 契约

- 新增 RPC：`usage.getAnalysis`（请求带 filter，响应=聚合视图）、`usage.clearLedger`；现有 `usage.getStats` 契约冻结不动（零行为变更， packages/shared/src/protocol.ts:1547-1548 /3357 现状锚）。两读路径合并登记显式不做（显式不做表）。
- 请求 filter（对齐 core FilterState 维度 packages/core/src/domain/usage/usage-aggregate.ts:150-157 + 新增 project/withThinking/withTools + **来源四维**）：`{ rangeDays: 7\|30\|90\|0, offProv: string[], isolate: string\|null, project: string\|null, withThinking: boolean, withTools: boolean, sources: ('main'\|'subagent'\|'workflow'\|'zcode')[] }`（默认全选；来源维度=用户可见筛选，对应「主会话 / subagent / workflow 派发 / zcode 引擎」四类消耗）。
- 响应（原始记录不出 runtime）：`{ generatedAt, ingestedAt, ingest: { files, failedFiles, skippedLines, errors: 计数 }, groups: (day,prov,model,project,src) 粒度行[标量 metrics + calls], perSource: 每来源 { calls, tokens, cost }, perModel: 每模型 { calls, tokens, thinking: { count, chars: { p50,p95,min,max,avg } }, duration: { p50,p95,min,max,avg }, tools: { [名]: { count, completed, errors, dur: { p50,p95,max } } } }, totals, perProvider, perDay }`。
- 分位数口径：nearest-rank（实现最简无歧义，字段注释写公式=约定落在代码里；仓内同口径先例 packages/runtime/src/services/session/gen-stats-store.ts percentileNearestRank）；n=0 → null（不可知，不产假 0，对齐 quota 引擎文化）。注记：仓内既有统计页 p50 为偶数双中位均值口径（gen-stats-store summarizeDistribution），跨页面同指标数值可能不同，新分析页统一 nearest-rank（D2 簇3 口径并存注记）filter 变更 → 重新 RPC（内存态重聚合，ms 级）；排序/分页由前端对聚合结果做。
- **清除统计入口**：`usage.clearLedger` → 删 ledger.jsonl + cursors.json + 内存态重置 → 返回 `{clearedAt}`。语义：已删会话的统计永久消失；存活会话下次查询全量回填重新累计——此语义必须进 UI 确认文案（用户可见结果清单第 3 行）。清除为直接 unlink + 前置确认对话（不走废纸篓，设计已定默认、可推翻）。
- 错误可见性：ingest 局部失败（stat 失败/读流失败/解析跳过行）→ 响应计数字段留痕（对齐现 failedFiles 语义 packages/runtime/src/services/usage/usage-stats-service.ts:60-68 ），RPC 不因局部失败整体失败；账本追加失败（磁盘满/权限）→ ingest 中止、错误计数 + hint 回传（fail-visible，不静默少计）。降级统一出口=ingest 与读路径共用同一 warn 入口与计数结构。

### 存储成本验算表（G3 硬约束）

**基准（2026-12-01 实测重算，三类入账源全接入）**：
- 主会话：11,582 事件（m+t），JSONL 正文 136.7MB → 投影记录 **1.4MB**（127B/条，压缩比 98×）
- subagent 会话（pi 引擎）：42,183 事件，正文 346.1MB → 投影 **4.9MB**（123B/条，压缩比 75×）
- 合计 53,765 事件 → 6.3MB；zcode 引擎侧 `turn_usage`+`tool_usage` 另按行数折算（见下）
- **100× 投影 = 634MB ≤ 1GB（余量 1.6×）**
- 实测压缩比 75–98×：正文里绝大部分是消息正文与工具输出，记录只留行为字段

逐字段字节表（本设计 schema，含新增 src/eng/run 归属字段）：

**m 型行逐字段**：

| 字段 | 典型样例 | 典型字节 | 最坏字节 | 说明 |
|---|---|---|---|---|
| 结构框架 | `{"v":1,"t":"m",` + `}` + `\n` | 16 | 16 | 版本/行型/包裹 |
| k | `"a3f9c2d1b47e5608:1:4123"` | 30 | 34 | 16hex + 世代 ≤3 位 + 行号 ≤7 位 |
| ts | 1796100000000 | 19 | 19 | **epoch 毫秒**（省 11B vs ISO 原样） |
| d | `"2026-05-12"` | 17 | 17 | 本地日冻结 |
| o | `"a3f9c2d1b47e5608:0"` | 22 | 22 | 归属引用（p/m/pr/src/eng/run 由 g 型承载） |
| tl | `"high"` | 12 | 15 | omit-absent 时 0 |
| du | 8213 | 10 | 12 | |
| th | 1042 | 10 | 13 | |
| tc | 1 | 7 | 8 | |
| u 六字段 | `{"i":1234,"o":567,"cr":89012,"cw":1024,"r":678,"c":0.0123}` | 63 | 90 | token 1e7 量级 |
| tw | `true`（仅当有工具调用） | 8 | 8 | 原 `to` 工具计数移除（工具细分由 t 型承载，重复记账 ≈130MB@100×） |
| **m 行合计** | | **≈295** | **≈514** | |

**t 型行**（公共字段同上，无 u/to/tl/th/tc，加 tn/du/err）：典型 ≈191B，最坏 ≈314B。

c/r/u 型占比小（压缩/重命名/缓存保活事件），按 m 型预算并入。

**总账**（行混合比：编码会话每次助手消息伴 1-4 工具调用，取 t ≈ 1.5×m）：

| 情形 | 平均记录字节 | 100× 事件量 | 投影总量 | 对 1GB 余量 |
|---|---|---|---|
| 典型（归属元数据化后） | **167B**（m 217 / t 128 / g 187 分摊） | 5,376,500 | **≈0.84GB** | 1.19× |
| 悲观（最坏字段长度） | **194B**（m 236 / t 157 / g 285 分摊） | 同左 | **≈0.97GB** | 1.03× |

> 注：上表为 2026-12-01 修正后的实测口径（前版逐条存 p/m/pr/src/eng/run + to 的 schema 实测 248B/条 → 1.24GB，超限作废）。

结论：**实测外推 634MB ≤ 1GB（G3 达成）**，但**余量已从 4.3× 降到 1.6×**——原「无需压缩」结论作废，改为**分级压缩策略**（用户裁决全量入账带来的必然代价）：
1. **v1 必做**：记录字段瘦身（已计入上表 124B/条：去 ts 保留 d、工具计数压缩、omit-absent）
2. **预留（触发即启用）**：账本按年切段（`ledger-2026.jsonl`），冷段可 gzip 归档（实测 1.4× 压缩率，对 JSONL 文本收益有限，作为兜底）
3. **超限预案**：达到 800MB 时按显式不做表重审信号启动「按年归档 + 只保留最近 12 个月明细 + 更早聚合」分层保留

机器把守=B9（断言实测均值 ≤160B/条，10 万条采样外推；超限红）。

## 论据清单（只登记不核实，核实=D2）

| 编号 | 论据 | 拟核实方式 |
|---|---|---|
| A1 | Electron 42 内置 Node 24.15.0 具备 DatabaseSync（仅案B 相关；案A 不依赖） | 案B 若复活时核 node:sqlite 打包行为 |
| A2 | 重建解析吞吐：1M 行 ledger（≈233MB）流式 rebuild 估算 1.5–3s | 合成账本探针实测（B9 同脚本采集 rebuild 耗时） |
| A3 | pi session 文件 append-only（追加写不回写正文） | pi 1.0.0 dist session-manager appendFile 字面量核对（node_modules 实装版为准，AGENTS.md pi 语义断言纪律） |
| A4 | 归一化迁移会原地替换文件（tailHash 防线的必要性前提） | 核 .tmp-migrate-* 产物生成方代码路径；若迁移恒走新路径则 B5 世代机制降级为可选 |
| A5 | toolResult.toolCallId 与 assistant toolCall id 配对字段恒在 | 本机真实 JSONL 抽样 10 文件复验（brief 三节已列 toolCallId 字段，已实测，此为复验） |
| A6 | 分位值数组内存上界 ~100MB@100× | B9 探针加内存采样 |
| A7 | runtime 单实例单写者（无多进程同写账本） | 确认 main spawn 单 runtime 子进程架构事实；若未来多实例同 data dir → 文件锁需求另登记 |
| A8 | getSessionsDir 两层布局不变式（无孙目录） | 沿用现扫描 §11.12 既有锚（ packages/runtime/src/services/usage/usage-stats-service.ts:126 注释），无新增核实 |
| A9 | WS 帧承载聚合响应上界：groups=(day,prov,model,project) 组合数 × ~150B，rangeDays=90 时 ≈5.4MB@100× | 100× 合成数据下响应字节数实测（B9 扩展）；超限预案=groups 分页或粒度降级（登记待 D2 定夺） |
| A10 | 现 scanFile 分片缓存 (mtimeMs,size) 双键与游标增量的行为边界兼容（size 不变 mtime 变场景罕见） | B2 fixture 覆盖该组合 |
| A11 | subagent + 主会话合计体量对 1GB 预算的影响（已裁决全量入账） | 探针实测：主会话 11,582 事件/1.4MB 投影 + subagent 42,183 事件/4.9MB 投影 = 53,765 事件/6.3MB，100× ≈634MB |
| A12 | zcode 引擎 turn_usage/tool_usage 表字段与规模可支撑统计 | sqlite3 只读核对表结构与行数（turn_usage 14,089 行、tool_usage 528,943 行）+ 归属列（session_id/turn_id/tool_name/status/started_at/completed_at） |
| A13 | pi 引擎 subagent 会话可复用主会话提取器（同构 JSONL） | 抽样核对 agent/subagents/*/sessions/*.jsonl 的消息结构与字段（assistant usage/toolCall/toolResult durationMs/isError） |
| A14 | subagent 记录与主会话归属键可用 | 核对 subagents 目录下的 records 记录文件 的 rootSessionId/parentRunId/origin/engine 字段存在性 |

## 待用户裁决清单（D1 不停等，全部登记）

| # | 裁决点 | 设计默认 | 裁决影响面 |
|---|---|---|---|
| 1 | J3 隐私两案：用量记录带/不带 sessionId | 案B（不带，记录格式 无 sid） | 记录格式 一字段 + 回看/遗忘入口有无；改案A 为增量演进无需迁移 |
| 2 | J4 subagent / workflow 消耗入账 | **已裁决（2026-12-01 用户）：都要记录** → 案甲三类源全接入；预算实测 634MB@100× ≤1GB 成立 | 三项新增论据 A12/A13/A14 待核实；zcode 库只读访问与路径推导属新增实现面 |

设计已定默认（可推翻，不阻塞）：分位数取 nearest-rank 口径；清除统计=unlink + 确认对话（不走废纸篓）；新分析 UI 落位沿 5 tab 认可方向，实现期细化的信息结构不在本设计锁死。

## 验收是什么

本次验收重点=账本数据正确性（入账不重不漏、删除保留、撕裂与游标损坏恢复、世代翻新）与 1GB 存储预算的机器断言；UI 面走真机 verify-taiji（隔离 data dir）。验收判据 = 本目录 acceptance.md 的实机 case 全绿。

## 树形拆分

实施运行（本设计运行零改动）的任务根（允许改动的目录与文件）：

- packages/shared/src/usage-ledger.ts
- packages/shared/src/paths.ts
- packages/shared/src/index.ts
- packages/shared/src/protocol.ts
- packages/runtime/src/services/usage/
- packages/runtime/src/__tests__/services/usage/
- packages/runtime/src/transport/usage-message-handler.ts
- packages/core/src/domain/usage/
- packages/core/src/domain/settings/transport.ts
- packages/core/src/testing/settings-transport-stub.ts
- packages/core/src/transport/
- packages/core/package.json
- packages/renderer/src/components/settings/usage/
- packages/renderer/src/composables/shell/settings-transport-adapter.ts
- packages/ui/src/locale/zh-CN/settings.ts
- packages/ui/src/locale/en-US/settings.ts
- scripts/usage-ledger/
- scripts/shared-module-registry.json
- scripts/check-session-hidden-surface.mjs
- eslint.config.mjs
- .githooks/check_pi_direct_write.py
- docs/architecture/data-source-registry.md
- docs/architecture/usage-ledger/
- docs/testing/domain-slices/usage.json
- docs/testing/e2e-map.json

禁改路径：
- extensions/**（pi 扩展零改动）
- apps/electron/**（main/preload/打包配置零改动）
- packages/runtime/src/infra/pi/**（既有 pi 路径推导不动；新增 getSubagentSessionsDir / getZcodeSessionDbPath 属新增而非改动）
- ~/.zcode 无任何写入（zcode 库只读打开，禁改路径含其所在目录）
### 行为约束（不是禁改路径）

- packages/runtime/src/services/usage/usage-stats-service.ts 的五分类判定语义不得变：重构仅抽提取器，文件本体在任务根内，由存量 fixture 全绿作等价锚

| 枝名 | 目标 | 依赖 | case |
|---|---|---|---|
| 契约与存储 | shared 类型/常量/paths（含 getUsageLedgerDir / getSubagentSessionsDir / getZcodeSessionDbPath）+ ledger store I/O（append/rebuild/撕裂尾/cursors 原子写） | — | B2、B3、B4、B9 |
| 提取单源 | 明细提取器抽取 + scanFile 消费重构（行为保持，存量 fixture 全绿为锚） | 契约与存储 | B1、B10 |
| 入账链路（主会话） | ingestSync 增量扫描/游标/世代/单飞/删除剪除 | 提取单源 | B5、B6、B12、B13 |
| 入账链路（subagent） | pi subagent 会话扫描（复用提取器）+ record 归属读取（rootSessionId/parentRunId/origin/engine） | 入账链路（主会话） | B14 |
| 入账链路（zcode） | zcode 库只读适配：turn_usage/tool_usage 映射 + 表级高水位游标 + 库缺失/损坏 fail-visible | 入账链路（subagent） | B15 |
| 聚合与 RPC | 分析聚合（分位数/工具细分/按来源分组 groups）+ usage.getAnalysis/clearLedger + protocol | 入账链路（zcode） | B7、B8、B16、C1、C2 |
| UI 消费 | 统计页分析区块（含来源筛选：主会话/subagent/workflow）+ 清除入口 + mock seam | 聚合与 RPC | T1、T2、T3、T4 |

## 非功能设计

| 项 | 类别 | 不做会怎样 | 预计多久出问题 |
|---|---|---|---|
| 存储预算验算 + 平均记录字节机器断言（B9，≤160B/条） | 容量 | 三源全量入账后余量仅 1.6×；无监控则重度使用 6–12 个月逼近 1GB（重建变慢、磁盘压力） | 6–12 个月（重度用户）；zcode 库为第三方增长源，不可控 |
| 撕裂尾恢复 + 游标损坏重建 | 可靠性 | 一次崩溃后半行永久腐蚀追加链、或游标落后双计 | 首次崩溃/强杀即触发 |
| 入账失败可见性（计数留痕 + hint 回传，不静默少计） | 业务安全 | 磁盘满/权限错后统计静默偏低，与「无用量」不可区分 | 首次磁盘异常即触发 |
| 存储格式演进（迁移实现出口）：行带 v=LEDGER_ROW_VERSION 版本字段；读侧兼容=未知行型/未知字段跳过并计数（不崩不假读）；跨大版本结构性变化走全量重建迁移（账本可从源 session JSONL 重建，迁移代价=一次 rebuild ≈1.2s@1M 行实测 A2） | 可靠性（格式演进） | 新增维度字段时旧账本读崩或静默丢行 | 首次 schema 演进时（新统计维度需求出现，约 3 个月内） |
| 重建等价性（重启重建态 ≡ 增量累积态） | 可靠性 | 重启后统计漂移，用户可见数字跳变 | 首次 runtime 重启后 |
| 首次建账进度反馈（100× ≈44.5s 一次性） | 性能 | 页面白屏被误判卡死 | 100× 规模用户首次打开即触发 |
| 内存上界登记（in-memory 态 ~100MB@100×，含分组累加器与分位值数组；三源合计事件量 ×2.7 后重估 ~270MB） | 容量 | 100× 用户 runtime 内存膨胀无预警；三源全接入使分位值数组规模同比放大 | 100× 规模常驻后数周内 |

### 显式不做

| 项 | 理由 | 题目提及 | 重审触发 |
|---|---|---|---|
| 事件流实时入账（watch/推送通道） | J5 已裁决拉取驱动；入账=页打开时增量，R2 的实时性疑问由宿主按「打开时计算」答复（询问非需求） | 否（R2 为询问，R4 最终范围不含实时推送） | 用户提出「统计要实时更新」诉求时 |
| 运行时容量强制与告警 | 1GB 为设计预算非运行时闸；由验算 + B9 断言把守 | 否 | ledger 实测 > 800MB 时 |
| 账本轮转/分片/压缩归档（v1） | 单文件 + 清除统计入口=释放阀；分级压缩策略已登记（触发即启用） | 否 | ledger > 800MB 或 rebuild > 5s |
| 案丙派生日桶缓存（读路径二级缓存） | 重建估算 ≤3s 已够快；两套聚合态=漂移面 | 否 | rebuild 实测 > 5s 或日趋势查询卡顿反馈 |
| getStats 读路径迁移账本（两读路径合一） | 现有 UI 行为零变更是硬约束；待分析页稳定后评估 | 否 | 分析页上线稳定一个版本后复盘 |
| 历史回填（建账前已删会话的统计恢复） | 数据源已物理消失，不可行 | 否 | 无触发可能：源文件已删除，物理不可恢复 |
| 近似分位结构（t-digest 等草图） | R1 明示中位数须精确；草图引入不可声明误差 | 否 | 分位值数组内存实测超上界（>300MB）时重评 |
| 账本加密/访问控制 | 与 session JSONL 同处数据目录既有权限模型，无新增暴露面 | 否 | 用户提出多用户/共享机器场景时 |
| 多机同步/云备份 | 未提及，单机产品形态 | 否 | 产品形态变化时 |
| 独立启停开关 | 行为=现有扫描的持久化延伸，无新增后台活动 | 否 | 用户提出隐私关闭诉求时 |

### 编号对照

| 编号 | 含义 |
|---|---|
| D1 | 扎根阶段的第 1 次任务（需求→目标清单/方案对比/设计草稿） |
| D2 | 扎根阶段的第 2 次任务（论据三分类核实） |
| R1 | 用户需求原文第 1 条（统计维度扩展） |
| R2 | 用户需求原文第 2 条（实时性与性能追问） |
| R3 | 用户需求原文第 3 条（会话删除后统计是否保留） |
| R4 | 用户需求原文第 4 条（保留原始数据 + 100× ≤1GB + 暂不实施） |
| G1–G10 | 目标清单编号 |
| A1–A14 | 论据清单编号（事实核查文档） |
| B1–B16 | 轻量验收 case 编号（探针直跑） |
| T1–T4 | 真机验收 case 编号（dev 实例 + CDP 驱动） |
| C1–C2 | 清除统计的契约 case 编号 |
| F-01…/G2-F…/G3-… | 修剪阶段发现的缺陷编号 |
