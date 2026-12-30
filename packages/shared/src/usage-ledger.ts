/**
 * 用量账本共享契约（usage-ledger 设计「账本存储格式」记录格式表 +「入账源清单」、
 * api.md 的 UsageAnalysisFilter / UsageAnalysisResult 字段表）。
 *
 * 单源职责：① 账本行格式（v1 schema 五型记录 + 记录类型/来源/引擎词表）；
 * ② 分析 RPC 的请求与响应形状。消费方 = runtime 入账链路与聚合 + renderer 分析区块，
 * 两端同源引用，禁止任一侧重声明字段名——压缩字段名两侧各写一份即漂移，漂移表现是
 * 静默读空列（数字少一半却看不出错），不是编译错。
 *
 * 两条硬约束写进形状本身（B8 的静态断言对象）：
 * - **原始记录不出 runtime**（G6）：UsageAnalysisResult 不含事件行数组、不含 sessionId，
 *   值数组只在 runtime 内存态存在（分位数需要全样本，装不进响应）；
 * - **行不带 sessionId**（G8 默认案 B）：删除会话不留痕，去重键 k 用源文件路径伪名而非 sid
 *   （改案 A 是增量加字段，v 版本字段已预留，无需迁移旧账本）。
 *
 * 行带 v 版本号的用途：读侧遇未知行型/未知字段跳过并计数（不崩不假读），格式演进
 * 不迁移旧账本——账本可从源会话重建，迁移代价 = 一次全量重扫。
 *
 * 纯类型/常量模块（零 IO、零 node 依赖），renderer barrel 安全。
 */
import type { ThinkingLevel } from './pi-preset'
import type { UsageMetrics } from './usage-stats'

// ── 行版本与词表 ─────────────────────────────────────────────────────────────

/**
 * 账本行格式版本（每行都带 `v`）。
 *
 * 为什么要逐行带版本而不是账本级 meta 行：账本 append-only 且跨版本存活，
 * 账本级版本号一升级就把「旧行按新格式读」变成默认路径；逐行版本让读侧能对混合世代
 * 的账本逐行裁决（旧行按旧格式读、未知行型跳过），无需双文件。
 */
export const LEDGER_ROW_VERSION = 1

/**
 * 读侧接受的最高行版本（= 当前版本）。
 *
 * 为什么单独一个常量而不直接复用 LEDGER_ROW_VERSION：两者语义不同——写侧永远写当前
 * 版本，读侧要表达「大于等于这个值的行我读不懂、必须跳过并计数」。未来做灰度升级
 * （写侧先升、读侧后升）时两者会分离，现在就分开声明避免后续语义被合并。
 */
export const LEDGER_ROW_MAX_VERSION = LEDGER_ROW_VERSION

/**
 * 记录类型词表（五型，行 `t` 字段取值）。
 *
 * 字母与全量扫描的五分类判定一一对应（单源 = usage-session-extractor 的 ①②③④⑤）：
 * - m：assistant 主桶事件（含 usage 与思考/工具维度）；
 * - t：toolResult 工具事件（工具细分与时长）；
 * - c：compaction / branch_summary 压缩事件；
 * - r：rename-session custom entry（taiji 自有口径）；
 * - u：pi 1.0.0 usage entry（缓存保活等非对话操作用量）；
 * - g：归属元数据记录（**不是用量事件**，见 {@link UsageLedgerOwnerRow}）——把同一会话
 *   里几乎恒定的 provider/模型/项目/来源/引擎抽出来只写一次，事件记录用 `o` 引用它。
 *   100× 规模下这一项让每条约省 74B（1.24GB → 0.65GB），否则 1GB 预算装不下。
 *
 * 字母而非单词的理由：1M 行规模下每行省下的字节是直接收益，且人读账本时单字母能
 * 对回源分类；代价是本表必须与判定单源同批维护，故类型从本元组派生（联合扩值漏改
 * 元组在编译期不可表达，不存在两处各自演化的窗口）。
 */
export const LEDGER_ROW_TYPES = ['m', 't', 'c', 'r', 'u', 'g'] as const

/** 记录类型（从 {@link LEDGER_ROW_TYPES} 派生，无独立手写联合）。 */
export type LedgerRowType = (typeof LEDGER_ROW_TYPES)[number]

/**
 * 消耗来源词表（分析页的来源筛选维度，同时决定入账源清单）。
 *
 * 四类而非三类：`workflow` 自身不产生消耗（workflow run 记录只有 durationMs，无 token
 * 字段），它的消耗全落在它派出的 agent 会话；单独成类是因为用户可见的筛选语义是
 * 「workflow 派发的消耗」，由行上的 `run` 字段归因实现，与 `subagent` 共用入账源但
 * 不共用分组键。
 *
 * 词表即筛选契约：新增来源 = 加一个值 + 各聚合器补一个分组，漏补会编译错（
 * Record<UsageSource, …> 形态的聚合视图强制穷举）。
 */
export const USAGE_SOURCES = ['main', 'subagent', 'workflow', 'zcode'] as const

/** 消耗来源（从 {@link USAGE_SOURCES} 派生）。 */
export type UsageSource = (typeof USAGE_SOURCES)[number]


/**
 * 执行引擎（账本记录来自哪种 agent 运行时）。
 *
 * 不做成常量表：引擎只有两类且不参与 UI 枚举（不像 sources 那样要遍历渲染筛选器），
 * 直接写字面量联合即可；新增引擎时编译器会在所有 `eng` 赋值点报错。
 */
export type UsageEngine = 'pi' | 'zcode'

// ── 行格式 ───────────────────────────────────────────────────────────────────

/**
 * usage 六字段压缩键（m / c / r / u 四型共用）。
 *
 * 键到 wire 长名的映射固定为 i=input / o=output / cr=cacheRead / cw=cacheWrite /
 * r=reasoning / c=cost.total（顺序即 pi usage 对象字段序）。压成短键不是
 * 「省字节」的审美偏好：1M 行规模每行省 ~60B ≈ 60MB，且这六个数是**原样保留**的
 * ——不做任何换算与舍入（分位数要用原始值，聚合期才算），落盘即 pi 记账的忠实投影。
 *
 * 为什么 reasoning 与 cost 也在内：总量口径（input+output+cacheRead+cacheWrite）不含
 * reasoning，但 R1 要的「思考长度」与费用两个视角都要能算，砍掉任一项都得回头重扫源文件。
 */
export interface UsageLedgerTokens { // oe-exempt:20261202:framework:账本契约类型（记录/RPC 形态的唯一声明处，非可替代实装）
  i: number
  o: number
  cr: number
  cw: number
  r: number
  c: number
}

/**
 * 归属键（归属元数据记录 `g` 的标识）。
 *
 * 为什么用「会话伪名 + 归属世代」而不是直接引用记录键：同一会话内 provider/模型
 * 会随 model_change 变化，归属不是会话级常量而是「会话内分段常量」；但分段边界
 * 恰好就是源文件的行，所以用 `${fk}:${ownerGen}` 表达——ownerGen 在归属变化时 +1，
 * 与源文件的世代号 g 无关（后者表「文件被重写」，前者表「归属切换」）。
 */
export type UsageLedgerOwnerKey = string

/**
 * g 型：归属元数据记录（非用量事件，聚合时只用于解析 `o` 指向的归属）。
 *
 * **不计入任何统计**：它没有 usage、时长、工具字段。读侧遇到 `g` 必须注册归属表，
 * 不得当成事件（当成事件会让「调用次数」多算一次）。
 */
export interface UsageLedgerOwnerRow { // oe-exempt:20261202:framework:账本契约类型（记录/RPC 形态的唯一声明处，非可替代实装）
  v: typeof LEDGER_ROW_VERSION
  /** 本记录自身的唯一键（同样形态 `${fk}:${g}:${lineNo}`，用于去重与截断恢复）。 */
  k: string
  t: 'g'
  /**
   * 归属键（被事件记录 `o` 引用的值）。同一归属可被多条事件引用，元数据只写一次是
   * 本行型存在的全部理由。
   */
  ok: UsageLedgerOwnerKey
  /** 归属生效起点（epoch 毫秒），用于「同键不同归属」的诊断；不参与时间窗过滤。 */
  ts: number
  p: string
  m: string
  pr: string
  src: UsageSource
  eng: UsageEngine
  run: string | null
}

/**
 * 事件记录共有的归属与定位字段。
 *
 * `k` 是账本的可靠性根基：追加账本与游标 sidecar 无强一致需求，崩溃窗口里「行已写、
 * 游标未更新」靠行键去重兜底（重扫同世代内 ≤ 已入账行号的源行直接跳过，不双计）。
 * 三段缺一都会把「重扫」误判成「新事件」：fk 缺失无法区分源文件、g 缺失无法区分
 * 「真追加」与「文件被重写」、lineNo 缺失无法定位。
 */
export interface UsageLedgerRowBase {
  /** 行格式版本（见 {@link LEDGER_ROW_VERSION}）。 */
  v: typeof LEDGER_ROW_VERSION
  /**
   * 去重键 `${fk}:${g}:${lineNo}`：
   * fk = 源文件相对路径的 16-hex sha256（案 B 无 sid 的弱留痕，不可逆但可聚类），
   * g = 世代号（源文件被原地重写时 +1，旧世代行不入统计），
   * lineNo = 源文件内 1-based 行号。
   */
  k: string
  /** 行型（本字段是记录类型判别的唯一依据，取值见 {@link LEDGER_ROW_TYPES}）。 */
  t: LedgerRowType
  /**
   * 源条目 timestamp（epoch 毫秒，**不是 ISO 串**）：时间窗过滤与「数据截至」的唯一
   * 时间事实。存数字而非 ISO 的理由 = 100× 规模下每条省 11B（ISO 31B → 数字 19B），
   * 而 ISO 形态的「原样保留」价值为零——ts 只用于比较与格式化，展示时用 `d` 即可。
   * 源行无 timestamp 时该行不入账（对齐全量扫描的 skip 语义）。
   */
  ts: number
  /**
   * 本地时区日 `YYYY-MM-DD`，入账时冻结一次。
   *
   * 为什么冻结而不是聚合时按 ts 重算：重算会让机器时区变更（出行/夏令时）改写历史
   * 统计的日归属，昨天的数字今天跳变；账本是把「当时本地日」当成事实记录下来。
   */
  d: string

  /** 消耗来源（分析页筛选维度之一）。 */
  /**
   * 归属引用（指向 `g` 型记录的 `ok`）。
   *
   * 为什么不逐条重复 p/m/pr/src/eng/run：这些字段在同一会话内几乎恒定，100× 规模下
   * 逐条重复占 74B/条（≈400MB），是 1GB 预算装不下的主因。引用形态让「同一归属只
   * 写一次」，读侧先用归属表解析再聚合。`pr`（项目）随 cwd 变化极罕见，归属切换时
   * 换一个 `ok` 即可，语义不受影响。
   */
  o: UsageLedgerOwnerKey
}

/**
 * m 型：assistant 主桶事件（行的主形态，也是体积主体）。
 *
 * 思考与工具维度只在这个形态上有：它们挂在 assistant 消息本身（思考块与 toolCall 项
 * 都在该消息 content 里），toolResult 行上取不到。
 */
export interface UsageLedgerMessageRow extends UsageLedgerRowBase { // oe-exempt:20261202:framework:账本契约类型（记录/RPC 形态的唯一声明处，非可替代实装）
  t: 'm'
  /**
   * 源条目 durationMs 原样；**缺失时省略该字段**（不是写 0）。
   *
   * 写 0 会把「不知道耗时」伪装成「耗时为零」，把时长分位数的下界拉成 0——中位数
   * 与最小值随即失真且无法与真实零点区分。缺字段 = 不可知，聚合时该样本不参与分位。
   */
  du?: number
  /**
   * 思考块字符总数。与 {@link tc} 分开存：字数喂「思考长度」分布，块数喂「思考触发
   * 次数」，任一都无法从另一个反推（一次长思考 vs 多次短思考在长度分布上不可区分）。
   */
  th: number
  /** 思考块数（「思考触发次数」口径的分子之一）。 */
  tc: number
  /**
   * thinkingLevel。**omit-absent**：并非每条主桶事件都有档位（旧会话、跨引擎转译、
   * 未开思考的调用都没有），缺字段 = 不可知。刻意不写 'off' 之类的占位值——那会把
   * 「没记录」伪装成「明确关闭」，让按档位分组的统计多出一个假桶。
   */
  tl?: ThinkingLevel
  /** usage 六字段原样（见 {@link UsageLedgerTokens}）。 */
  u: UsageLedgerTokens
  /**
   * 「该消息触发了工具调用」标记，**仅 true 时写**。
   *
   * 为什么只留一个布尔而不存 `{工具名: 次数}`：工具名的全量细分已由 t 型记录承载
   * （每条 toolResult 带工具名与归属），在 m 型再存一份计数是纯重复——100× 规模下
   * 这一项约 25B/条（≈130MB）。布尔只服务 withTools 筛选这一位判断，缺字段 =
   * 该消息无工具调用（与 false 等价，不写省字节）。
   */
  tw?: true
  /**
   * 正文 text 块字符数合计（UTF-16 `.length` 口径，与 `th` 一致）。
   *
   * 新提取器**恒写**（含 0）；缺字段 = 该记录产生于记录本字段之前、尚未经源会话
   * 回填（如源会话文件已删除）。聚合时仅凭 `tx !== undefined` 圈定观测子集做配对
   * 比值（字符/Token、思考/正文比），禁止把未观测行当 0 混进分母。
   */
  tx?: number
}

/**
 * t 型：toolResult 工具事件。
 *
 * 入账不限 usage 有无：工具时长与错误率统计需要全部 toolResult，而多数 toolResult
 * 不带 usage。既有统计页的「带 usage 的 toolResult」口径不受影响（那是另一条投影）。
 */
export interface UsageLedgerToolRow extends UsageLedgerRowBase { // oe-exempt:20261202:framework:账本契约类型（记录/RPC 形态的唯一声明处，非可替代实装）
  t: 't'
  /** 工具名（工具细分的分组键）。 */
  tn: string
  /**
   * 工具耗时 ms = completed_at - started_at 的差值；缺失时省略（同 m 型 `du` 的
   * 「不写 0」理由）。
   */
  du?: number
  /**
   * 工具报错标记。**仅 true 时写**：false 是常态，为常态写一个字段等于每行多付
   * 字节换零信息；缺字段即视为非错误（读侧按 `=== true` 判，不按 `!== false`）。
   */
  err?: true
}

/**
 * c / r / u 型：压缩、重命名、非对话操作用量事件。
 *
 * 按 m 型简化——三类都只带 usage 与归属，没有思考/工具维度（这些事件没有 assistant
 * 消息内容可提取）：`th` / `tc` / `tl` / `to` 不存在，`du` 也不存在（压缩与重命名
 * 不记时长）。保留 m 型的 `u` 形状是刻意的：用量口径必须与主桶逐字段同构，否则
 * 合计口径会出现两套。
 */
export interface UsageLedgerMetaRow extends UsageLedgerRowBase { // oe-exempt:20261202:framework:账本契约类型（记录/RPC 形态的唯一声明处，非可替代实装）
  t: Exclude<LedgerRowType, 'm' | 't' | 'g'>
  /** usage 六字段原样（与 m 型同构，见 {@link UsageLedgerTokens}）。 */
  u: UsageLedgerTokens
}

/**
 * 账本行联合（`ledger.jsonl` 的一行 ↔ 本联合的一个成员）。
 *
 * 判别式是 `t`：读侧先按 `t` 分发再读独有字段，未知 `t` 一律跳过并计数
 * （不让未来版本的行把旧读侧打崩）。
 */
export type UsageLedgerRecord =
  | UsageLedgerMessageRow
  | UsageLedgerToolRow
  | UsageLedgerMetaRow
  | UsageLedgerOwnerRow

// ── 分析 RPC 契约（usage.getAnalysis）─────────────────────────────────────

/**
 * 时间窗取值：`0` = 全部（与既有统计页 range 语义一致——0 是「不限」的哨兵，不是
 * 「零天」；故用字面量联合把哨兵值钉住，避免调用方传 1 或负数得到「空窗但有数据」的
 * 无法解释结果）。
 */
// eslint-disable-next-line no-magic-numbers -- 7/30/90 是时间窗天数领域值（周/月/季），数值即语义
export type UsageAnalysisRangeDays = 7 | 30 | 90 | 0

/**
 * 分析请求过滤条件。
 *
 * 对齐既有统计页 FilterState 的维度（range / offProv / isolate）并补 project、
 * withThinking / withTools 与来源四维：前三个是复用，后三个是 R1 新增的分析视角。
 * `sources` 默认全选（空数组 ≠ 全选——空数组 = 一个来源都不要，语义上等价于空结果，
 * 不做「空即全」的隐式兜底）。
 */
export interface UsageAnalysisFilter { // oe-exempt:20261202:framework:账本契约类型（记录/RPC 形态的唯一声明处，非可替代实装）
  /** 时间窗（0 = 全部），见 {@link UsageAnalysisRangeDays}。 */
  rangeDays: UsageAnalysisRangeDays
  /** 关闭的 provider 集合（图例取消勾选即入此集）。 */
  offProv: string[]
  /** 单看模型：复合键 `${provider}/${model}`（裸 model 会让跨 provider 同名模型互相误命中）。 */
  isolate: string | null
  /** 项目过滤（basename）；null = 不过滤。 */
  project: string | null
  /** 仅含思考事件的调用。 */
  withThinking: boolean
  /** 仅含工具调用的调用。 */
  withTools: boolean
  /** 消耗来源筛选（四类见 {@link USAGE_SOURCES}）。 */
  sources: UsageSource[]
}

/**
 * 入账可观测计数。
 *
 * 四个计数而非一个布尔：局部失败必须可见可分类——「读不出来的文件」「解析跳过的行」
 * 「账本写失败」的恢复动作不同，合成一个 failed 标志后统计偏低就与「本来就没用量」
 * 不可区分（既有统计页 failedFiles 的同款理由）。
 */
export interface UsageAnalysisIngestCounters { // oe-exempt:20260601:framework:契约类型（账本 RPC/记录形态的单一定义处，非可替代实装）
  /** 参与扫描（按游标增量或全量回填）的源文件数。 */
  files: number
  /** stat / 读流失败而数据点全缺的源文件数（其数据不在结果内，故计数须与「无用量」可区分）。 */
  failedFiles: number
  /** 解析失败跳过的行数（行级失败，不影响同文件其余行）。 */
  skippedLines: number
  /** 账本追加/游标写失败次数（非零即中止本次 ingest 并回包提示，不静默少计）。 */
  errors: number
}

/**
 * token 五维合计（不含 cost 与 messages）。
 *
 * 与 {@link UsageLedgerTokens} 的区别：那是行内压缩键（落盘形态、原样），这是聚合输出
 * （长字段名、面向 UI 与二次聚合）。两者刻意不共用类型——把落盘形态泄漏到 RPC 响应
 * 会让 renderer 依赖压缩键名，将来改落盘键就变成破坏性契约变更。
 */
export interface UsageTokenBreakdown { // oe-exempt:20260601:framework:契约类型（账本 RPC/记录形态的单一定义处，非可替代实装）
  i: number
  o: number
  cr: number
  cw: number
  r: number
}

/**
 * 一股聚合量的标量视图 = 既有 UsageMetrics + 调用次数。
 *
 * 复用 {@link UsageMetrics}（而非在此重声明一份 input/output/cacheRead/cacheWrite/
 * costUSD/messages）是为了让分析页与既有统计页的 token/cost 口径**结构性同源**：两处
 * 各写一份字段表，某天口径分叉后同一数字在两页显示不同值，且没有任何编译错提示。
 *
 * `calls` 与 `messages` 并存不是重复：messages 是「计入事件条数」（含压缩/重命名等
 * 虚拟桶事件），calls 是「模型调用次数」（m 型行的条数）——把两者合并会让压缩事件
 * 抬高调用数。
 */
export interface UsageAnalysisScalars extends UsageMetrics { // oe-exempt:20261202:framework:账本契约类型（记录/RPC 形态的唯一声明处，非可替代实装）
  /** 模型调用次数（m 型行数）。 */
  calls: number
}

/**
 * 分组行：粒度 = 日 × provider × model × project × 来源。
 *
 * 加 `src` 维度是 R1 的来源筛选与图表分组所需；日期用字符串而非 Date——WS 帧上
 * Date 会被序列化成 ISO 时刻，日归属语义（本地日冻结）会在此丢失。
 */
export interface UsageAnalysisGroupRow extends UsageAnalysisScalars { // oe-exempt:20261202:framework:账本契约类型（记录/RPC 形态的唯一声明处，非可替代实装）
  /** 本地日 `YYYY-MM-DD`（与行 `d` 同口径）。 */
  date: string
  provider: string
  model: string
  project: string
  src: UsageSource
}

/**
 * 单来源 / 单 run 的汇总（perSource 与 perRun 共用）。
 *
 * 只给标量与合计，不含分位：来源与 run 粒度上「典型值 / 最差值」没有决策价值
 * （样本量小且混合来源），分位留在模型粒度（{@link UsageModelAnalysis}）。
 */
export interface UsageAnalysisSourceTotals { // oe-exempt:20260601:framework:契约类型（账本 RPC/记录形态的单一定义处，非可替代实装）
  calls: number
  tokens: UsageTokenBreakdown
  costUSD: number
}

/**
 * 分位分布（5 量）。
 *
 * **口径 = nearest-rank（不插值）**：`rank = ceil(p/100 × n)`，rank 从 1 数（
 * 1-based），取升序样本的第 rank 个值；`n = 0` 时五量全为 null。
 *
 * 为什么必须写死口径：本仓已存在「偶数双中位均值」口径的另一处实现（gen-stats
 * 的 summarizeDistribution），两页同一指标在偶数样本下会差半个样本——不在这里声明
 * 口径，跨页面数字差异会被当成 bug 反复排查。不插值的理由：小样本插值会造出样本里
 * 不存在的数值（[100,200] 的 p95 插值成 195），读起来像实测其实是想像；代价是
 * n < 100 时 p95 必然等于 max，这是如实呈现（UI 并列显示，不掩盖）。
 *
 * 全 null 而非 0 的理由：null = 不可知（无样本），0 = 真实测量值（可为 0 的时长/
 * 字符数）；填 0 会让「没数据」在图表上显示成「很快/很短」，是假事实。
 */
export interface UsageDistribution { // oe-exempt:20260601:framework:契约类型（账本 RPC/记录形态的单一定义处，非可替代实装）
  p50: number | null
  p95: number | null
  min: number | null
  max: number | null
  avg: number | null
}

/**
 * 工具时长分布（3 量，nearest-rank 同 {@link UsageDistribution} 口径）。
 *
 * 比指标分布少 min 与 avg：工具时长的最小值恒为 0 附近（命中缓存/空输出），均值被
 * 长短工具混合拉平，两者都不构成决策输入；p50/p95/max 三量才是「典型耗时/最差耗时」
 * 的读法。
 */
export interface UsageToolDurationDistribution { // oe-exempt:20260601:framework:契约类型（账本 RPC/记录形态的单一定义处，非可替代实装）
  p50: number | null
  p95: number | null
  max: number | null
}

/**
 * 单工具细分（per-model 下按工具名分组）。
 *
 * `count` 与 `completed` 分开：count = 该模型触发了多少次，completed = 其中有多少条
 * toolResult 事件（有些调用没有结果行：被中断、崩溃退出），两者之差本身就是观测信号。
 * `errors` 同理单独给（不是 count - completed 的反面推断）。
 */
export interface UsageModelToolEntry { // oe-exempt:20261202:framework:账本契约类型（记录/RPC 形态的唯一声明处，非可替代实装）
  count: number
  completed: number
  errors: number
  /** 工具时长分位（{@link UsageToolDurationDistribution} 口径）。 */
  dur: UsageToolDurationDistribution
}

/**
 * 每模型分析（响应 perModel 的值，键 = `${provider}/${model}`）。
 *
 * `thinking.count` 与 `chars` 的关系：count = 触发思考的调用次数（思考次数口径），
 * chars = 思考长度分布（按字符数取分位）。两者必须同时给——只看平均长度看不出
 * 「这个模型经常思考但都很短」与「很少思考但一思考就很久」的区别。
 */
export interface UsageModelAnalysis { // oe-exempt:20261202:framework:账本契约类型（记录/RPC 形态的唯一声明处，非可替代实装）
  /** 模型调用次数。 */
  calls: number
  /** token 五维合计（不含 cost，见 {@link UsageModelAnalysis.costUSD}）。 */
  tokens: UsageTokenBreakdown
  /** 费用合计 USD（pi cost.total 逐条累加，不重算）。 */
  costUSD: number
  /** 思考维度：触发次数 + 字符长度分布。 */
  thinking: {
    count: number
    chars: UsageDistribution
  }
  /** 调用时长分布（m 型 du）。 */
  duration: UsageDistribution
  /** 工具细分（键 = 工具名）。 */
  tools: Record<string, UsageModelToolEntry>
}

/**
 * 工具调用计数项（`statsRows[].tools` 的元素）。
 *
 * 工具名来自不可信会话文件（任意字符串），消费方按名称渲染即可：未知工具用原名回退，
 * 不得假设词表封闭。
 */
export interface UsageStatsToolCount { // oe-exempt:20261218:framework:账本契约类型（记录/RPC 形态的唯一声明处，非可替代实装）
  name: string
  count: number
}

/**
 * 对比统计行：粒度 = 日 × provider × model × 来源（不含 project，来源维度已覆盖跨源拆分）。
 *
 * 与 {@link UsageAnalysisGroupRow} 的差异：这里带 UI 对比所需的时长/思考/工具三组字段，
 * 使前端能按任意区间与维度聚合而不必二次扫描账本；token 四维口径与 totals 同源。
 * 排序约定：date asc / provider asc / model asc / src asc（消费方可依赖稳定顺序）。
 */
export interface UsageStatsRow { // oe-exempt:20261218:framework:账本契约类型（记录/RPC 形态的唯一声明处，非可替代实装）
  /** 本地日 `YYYY-MM-DD`。 */
  date: string
  provider: string
  model: string
  src: UsageSource
  /** 模型调用次数（m 型行数）。 */
  calls: number
  /** 调用耗时合计（m 型 `du` 累加；缺失按 0 参与，不排除行）。 */
  durationMs: number
  /** 思考字符合计（m 型 `th` 累加）。 */
  thinkingChars: number
  /** 思考触发次数（m 型 `tc > 0` 的调用次数）。 */
  thinkingCount: number
  /** 工具调用次数（t 型行数）。 */
  toolCalls: number
  /** 工具名计数（按 count desc, name asc 排序）。 */
  tools: UsageStatsToolCount[]
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  costUSD: number
  /**
   * 思考特征组（全部由 m 行直接累加，口径 = `th > 0` 的非空思考回复）：
   * `thinkTurns` = `th > 0` 的回复次数（注意与 `thinkingCount`（`tc > 0` 块存在数）区分——
   * 部分端点会落空 `thinking: ''` 块，块存在不等于真思考了，故思考率分子用 `thinkTurns`；
   * 分母在 stats-behavior 侧取非 zcode 回复数 `observedCalls`，纯 zcode 无样本时给 null）；
   * `thinkingCharsSq` = m 行 `th` 的平方和（配合 `thinkingChars` 与 `thinkTurns` 可按桶
   * 精确合并均值与总体标准差 `sqrt(E[x²]-E[x]²)`，无需把原始样本数组送出 runtime）。
   */
  thinkTurns: number
  thinkingCharsSq: number
  /** 含工具调用的回复次数（m 行 `tw === true`）→ 工具使用率 = toolCallTurns / calls。 */
  toolCallTurns: number
  /** t 行报错次数（`err === true`）→ 工具错误率 = toolErrors / toolCalls。 */
  toolErrors: number
  /**
   * 输出字符/Token 观测子集四量（只统计 `tx !== undefined` 的 m 行，四者严格配对）：
   * `textCalls` = 观测回复次数，`textChars` = 其正文字符和，`textThinkChars` = 其思考字符和，
   * `textTokens` = 其 output token 和（pi 的 output 含 reasoning）。
   * 由此得：输出字符/Token = (textChars + textThinkChars) / textTokens，思考/正文比 = textThinkChars / textChars。
   * `textCalls === 0` 时消费方显示不可知（null/—），不得当 0 渲染。
   */
  textCalls: number
  textChars: number
  textThinkChars: number
  textTokens: number
  /**
   * 回复形态四象限计数（互斥且穷尽，Σ = `calls`）：每条 m 行按「是否有非空思考文本
   * （`th > 0`）」×「是否带工具调用（`tw === true`）」落入且仅落入一类——
   * `replyTextOnly` = `th <= 0` 且无工具、`replyThinkOnly` = `th > 0` 且无工具、
   * `replyToolOnly` = `th <= 0` 且带工具、`replyThinkTool` = `th > 0` 且带工具。
   * zcode 行 `th` 硬编码 0 且历史行无 `tw`，计数照常累加，但消费方（stats-behavior
   * 画像）只取非 zcode 行计数（与思考/工具比率的 `observedCalls` 分母一致），
   * 纯 zcode 模型的四象限占比为 null——历史数据不可靠就不展示，不产假构成。
   */
  replyTextOnly: number
  replyThinkOnly: number
  replyToolOnly: number
  replyThinkTool: number
}

/**
 * 每日视图行（供图表直用）。
 *
 * `total` 与该行的 provider 明细都由同一批分组行派生，故口径必然自洽；
 * 空 providers 对象 = 该日无数据（不是省略字段），消费方据「日期在序列里但无数据」
 * 画零基线而非断点。
 */
export interface UsageAnalysisDayRow { // oe-exempt:20260601:framework:契约类型（账本 RPC/记录形态的单一定义处，非可替代实装）
  /** 本地日 `YYYY-MM-DD`。 */
  date: string
  total: UsageAnalysisScalars
  providers: Record<string, UsageAnalysisScalars>
}

/**
 * 分析响应（`usage.getAnalysis` 的回包）。
 *
 * **刻意不含**：事件记录数组、行去重键、sessionId。前者会把原始记录泄出 runtime
 * （G6 违反：值数组体积与隐私面都随事件量增长），后者违反案 B「删会话不留痕」（G8）。
 * B8 静态断言直接检查本类型的字段集合，新增字段须先自问「这是聚合量还是原始记录」。
 *
 * 时点三元（generatedAt / ingestedAt / ingest）必须同框：页面要能说清「这个数字是
 * 什么时候的、有没有入账失败」，缺任一项用户无法判断看到的偏低是事实还是故障。
 */
export interface UsageAnalysisResult { // oe-exempt:20261202:framework:账本契约类型（记录/RPC 形态的唯一声明处，非可替代实装）
  /** 聚合时点（epoch ms）。 */
  generatedAt: number
  /** 最后入账完成时点（epoch ms）；入账与聚合同在本次请求内完成，故通常 ≈ generatedAt。 */
  ingestedAt: number
  /** 入账可观测计数（见 {@link UsageAnalysisIngestCounters}）。 */
  ingest: UsageAnalysisIngestCounters
  /** 日 × provider × model × project × 来源 分组行（图表与筛选后的明细面）。 */
  groups: UsageAnalysisGroupRow[]
  /** 按来源汇总；键集穷举四类（{@link USAGE_SOURCES}），未选中的来源给零值而非缺键。 */
  perSource: Record<UsageSource, UsageAnalysisSourceTotals>
  /** 按 workflow run 汇总；仅当 filter.sources 含 'workflow' 时给（否则缺省 = 无该视图）。 */
  perRun?: Record<string, UsageAnalysisSourceTotals>
  /** 每模型分析，键 = `${provider}/${model}`（复合键，见 {@link UsageAnalysisFilter.isolate}）。 */
  perModel: Record<string, UsageModelAnalysis>
  /** 全量合计（过滤后）。 */
  totals: UsageAnalysisScalars
  /** 按 provider 合计（过滤后）。 */
  perProvider: Record<string, UsageAnalysisScalars>
  /** 按日序列（过滤后，日期连续可缺数据日由 providers 空对象表达）。 */
  perDay: UsageAnalysisDayRow[]
  /** 对比统计行（日 × provider × model × 来源，供前端按任意区间/维度聚合）。 */
  statsRows: UsageStatsRow[]
}

// ── 分位口径常量（nearest-rank）───────────────────────────────────────────




