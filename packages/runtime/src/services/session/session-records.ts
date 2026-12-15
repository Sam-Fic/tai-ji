/**
 * SessionRecords — subagent/workflow 记录域（S6/D2③ 迁出，原 Facade 两大半截合并）。
 *
 * 域内容（一个业务含义域的两半，冷热同源）：
 * - W18 派生缓存族：recordEntriesCaches + get_entries 增量重新拉取编排（entry_appended
 *   失效信号 → 防抖 → cursor 三路径拉取 → merge → 送达水位发布；plan 模式重设计 D1③④
 *   扩容第三族——record 三族 customType 早退门 + scanPlanStateEntries 派生 + session.planState
 *   publish diff；[reload-closeout D2] 发布门基线从 merge 变化信号换成已发布快照水位，
 *   检查/发布门处丢帧 = 水位滞留 → agent_settled 边沿单路径对账补发（定时路径已随
 *   ADR-0122 退役，见文件尾退役登记），稳态零帧）；
 * - 磁盘读侧/动作/引擎配置：getSubagents/getWorkflows（[W1 / D6] 读请求只读事件
 *   派生视图——entry 游标 + 事件 tail 双源单点合并，见 events-projection.ts；v1 巨文件
 *   会话 oversize 分流走旧格式惰性兼容读路径）、getPlanState（[U5 / D6] 与前两者同一
 *   续读链读 cache.planState——plan 派生挂点 = buildProjection 首建 / 续读核对 /
 *   异步续读 / 截断整建 / applyRecordEntries live entry 拉取五处，独立全文解析已退役）、
 *   getSubagentHistory/getAgentCall*（record.sessionFile 直读）、
 *   workflowAction/subagentAction（经扩展 slash command 的生命周期/定向消息操作）、
 *   U7 引擎配置方法族（engines.json/config.json 读写；D5 扩 per-engine 默认模型）。
 *
 * 订阅接线（D2③「S5/S6 后订阅者换成 record 模块自身」）：组装根（Facade 构造器）
 * 先调 subscribe(lifecycle)——注册顺序在 projection（播种）之后、reconciler 对账之前，
 * 与迁移前 Facade 订阅体内顺序逐一等价（播种 → record 注册 → reconciler）。
 * 销毁侧无事件——onSessionDisposed 由 Facade removeSessionEntry 第 12 步直调
 * （与 TraceSync/SessionStateProjection.onSessionDisposed 并列）。
 *
 * Facade 消费方：对外 9 方法 + invalidateRecordEntries 一行委托（ISessionService 契约
 * 不变，transport/index.ts 组合根经 Facade 委托到达——u-s5 同款形态）。
 */
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, statSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type {
  SubagentRecord,
  SubagentModelOverrideStatus,
  WorkflowRunRecord,
  PlanStateView,
  PlanDocMeta,
} from '@taiji/shared'
import { isSubagentRecordRunning, isWorkflowRecordRunning } from '@taiji/shared'
import { READ_PRECHECK_MAX_BYTES } from '@taiji/shared'
// subagent-record 词表收 core 单源（runtime 派生视图经 core barrel 消费；workflow-record
// 词表随 E28 读臂拆除退役，不再 import）；shared 的 subagent-record 副本仅剩 renderer 消费
import {
  SUBAGENT_RECORD_CUSTOM_TYPE,
  getSubagentRecordsDir,
  resolvePiWorkflowRunsDir,
  readGlobalConfig,
} from '@zhushanwen/subagent-core'
import { scanPlanStateEntries, INACTIVE_PLAN_STATE_VIEW } from './plan-state-extractor.js'
// 悬停详情卡消息计数（通道 2）：流式计数会话 JSONL 的用户+助手消息条数
import { countSessionMessagesInFile } from './session-message-count.js'
// PLAN_STATE_CUSTOM_TYPE canonical = extension-protocol legacy-entries（D-B4-1 从 shared
// constants 迁出——plan-state entry 契约与 legacy 读取同域单源；包依赖，与下方 engines
// 契约同引法）
import type { SubagentEngineConfigView, SubagentEnginesFile, SubagentEngineModelInfo } from '@zhushanwen/extension-protocol'
// engine-provider-unification D5 + engine-ref-translation D3：zcode 模型清单派生（u1-sync，
// 真实 provider_config.json ∪ taiji 同步副本 ∪ 内建目录 account: 直通家族，任一源不可读按空集继续）
import { deriveZcodeEngineModels, locateZcodeBuiltinCatalogSync, type ZcodeModelListPaths } from '../zcode-provider-sync.js'
import { SUBAGENTS_ENGINES_FILENAME, PLAN_STATE_CUSTOM_TYPE } from '@zhushanwen/extension-protocol'
// paths.ts 是 Node-only 模块，刻意不从 shared barrel 导出（见 shared/src/index.ts L32 注释），
// Node 端从子路径 import
import { getDataDir } from '@taiji/shared/paths'
import { isWorkflowRunId } from '@zhushanwen/subagent-core/workflow2'
// session 存储树根公式（subagent 会话 jsonl 路径穿越守卫锚；零 env 纯公式模块，
// dataDir 由本进程 getDataDir() 提供）
import { getSessionStoreDir } from '@taiji/shared/session-store-paths'
// zcode 同步副本段常量单源（SDK zcode-db-paths.ts）——与引擎读侧（zcode-subagent-cli
// preparer 解析链）同源 import；SDK 是跨包契约根，不违 C-ext-13 的「runtime 不 import
// 引擎包」红线（control-server.ts 同款先例）
import { ZCODE_PI_SYNCED_PROVIDER_CONFIG_SEGMENTS } from '@zhushanwen/subagent-engine-sdk'
import type { IProcessManager, IPiEngine } from '../ports/pi-engine.js'
import { getHistoryFromFilePath, type HistoryFileReadResult } from '../session-history.js'
import { extractSubagentsFromSessionFile } from './subagent-extractor.js'
import {
  extractRecordEngine,
  readEngineSubagentHistory,
  readPiSessionLatestModelChange,
  DEFAULT_SUBAGENT_ENGINE,
} from './subagent-engine-history.js'
import type { SessionModelChangeEntry } from './subagent-engine-history.js'
import { extractWorkflowsFromSessionFile } from './workflow-extractor.js'
import { scanRecordFamilyEntriesFromSessionFile, scanRecordFamilyInSegments } from './session-file-extraction.js'
// run 详情侧逐成员透传（覆盖状态 + 最近生效值分发到 agentCalls，subagent-model-switch §9）
import { projectSubagentModelDetailIntoRuns } from './workflow-record-projection.js'
// 覆盖查询定位锚透传形态（N+1 全目录扫描修复：调用方一次解析、链内透传）
import type { SessionMetaRef } from './model-override-query.js'
import { SessionEventProjection } from './events-projection.js'
// [event-push-channel] journal 事件推送消费方注册（constructor 内 setJournalReportSink）
import { setJournalReportSink } from './journal-report-router.js'
import type { SubagentJournalReport } from '@zhushanwen/extension-protocol'
import { WorkflowRunEventsReader } from './workflow-run-events-reader.js'
import type { WorkflowDagReply, WorkflowRunEventsReply } from '@taiji/shared'
import { getConfigDir, getPiAgentDir } from '../../infra/pi/pi-paths.js'
// [U2 路径解析单点直查 D5] 单文件直查原语：header 惰性读（parseSessionHeader 只读
// 首行）+ sessionMetaCache 按 id 反查（零 IO 内存遍历，定位消费只需要 id/cwd/path
// 三个 mtime 不变字段——不走七项元数据全提取管线，SI6 处置）
import { parseSessionHeader } from '../../infra/pi/session-file-utils.js'
import { findCachedSessionFileById } from '../../infra/pi/session-file-locator.js'
import { logger } from '../../infra/logger.js'
import { discoverAndRegisterEngines, engineConversationCapable, engineModelTranslationTable } from '@zhushanwen/subagent-core/engine/engine-discovery-scan'
import { getSubagentMessageResultsDir, translateByTableReverse } from '@zhushanwen/subagent-core'
import { isStrictlyUnder } from '../../utils/path-utils.js'
import type { ISessionStore } from '../ports/session.js'
import { toErrorMessage } from '../../utils/errors.js'
import { withFileLockSync } from '../../utils/file-lock.js'
import { atomicWrite } from '../../utils/fs-utils.js'
import { isEntryNotFoundError } from './trace-sync.js'
import { SCALAR_STATE_DEBOUNCE_MS } from './replicated-states.config.js'
import { LateBoundSkillSource, SkillInjector } from './skill-injector.js'
import { publishSkillNotices } from './skill-notice-publisher.js'
import type { IMessageBus } from '../message-bus/message-bus.js'
import type { SessionRegisteredSource } from './session-state-projection.js'

/**
 * subagent 动作结果文件（/subagents --req 回执）单次读取上限（256 KiB）：回执是
 * 小型 JSON，该上限防御写侧畸形超大条目拖垮同步消费路径（截断即解析失败 → 分型
 * 错误，不静默放大读取窗口）。
 */
const SUBAGENT_ACTION_RESULT_MAX_BYTES = 262_144

/** [U3 D3 校准锚] 预算字节换算的吞吐口径（KB/ms）：设计 D3 证据段 2026-10-31 本机成本模型实测 ~340MB/s；实施期同形态复测 ~655MB/s，按保守口径定档。 */
const QUERY_BUDGET_THROUGHPUT_KB_PER_MS = 340
/** KB → 字节换算（QUERY_SYNC_BUDGET_BYTES 的单位步进）。 */
const BYTES_PER_KB = 1024
/** [U3 D3] 查询通道核对段（主文件续读 / 截断整建）的同步预算：预算内增量
 * 续读就地完成；超预算增量与截断整建转异步执行——查询立即返回当前内存快照（AX1
 * 分级契约第③级），异步读入完成后原子切换并发一次变更信号。
 *
 * 预算初值 8ms 量级（设计 §4.1 V1：活跃 run 查询 P95 < 10ms = 同步预算 + 余量）。
 * 字节阈值 = 预算 × 事实源吞吐换算（慢盘降一个数量级时阈值内字节 ≈ 80ms）。真机
 * P95 分布校准归 A1 真机面（U4 实施期已核实）。
 *
 * 事件域核对（readdir + 逐文件 stat 探针，稳态零内容读）不受本预算约束——D3 预算
 * 对象 = 主文件增量读入与截断整建；事件域常态成本毫秒级（O(事件文件数) 探针，
 * V1 P95 预算内），其内容读增量由 journal 推送通道常态喂入。
 */
const QUERY_SYNC_BUDGET_MS = 8
const QUERY_SYNC_BUDGET_BYTES = QUERY_SYNC_BUDGET_MS * QUERY_BUDGET_THROUGHPUT_KB_PER_MS * BYTES_PER_KB

/**
 * W18：per-session record entry 派生缓存（subagent/workflow 列表的 runtime 侧 owner）。
 *
 * 三路径（父文档 §3.1 失效-重新拉取模式）：
 * - 初始态：cursor = null → 首次失效触发全量 get_entries 拉取，扫描结果整体建缓存。
 * - 增量：cursor 指向最后已拉 entryId → get_entries(since=cursor)，增量 entry 扫描结果
 *   merge 入派生 Map（自描述 entry 是完整快照，同 id 后到覆盖）。
 * - 失效自愈：游标指向的 entry 不在 pi 当前集合（"Entry not found"，session 文件被外部
 *   改写 / pi 重启）→ 丢 cursor 全量重新拉取重建（纯派生缓存可随时丢弃，正确性优先）。
 *
 * 数据写路径唯一 = 事件派生视图重算（[W1 / D6] entry 扫描与 事件 fold 在派生视图内
 * 单点合并；派生 Map 是派生视图合并快照的镜像——syncCacheFromProjection）；发布经
 * messageBus stateSnapshot（'subagents' / 'workflows' typeKey，W12 语义延续）。
 *
 * [reload-closeout D2] 送达水位：published* 三字段 = 已发布快照（发布门基线）。发布判定 =
 * 当前派生快照 vs 已发布快照（逐 record 比对，equals 语义与 merge 域 helpers 同源），
 * publish 调用完成即推进——检查失败 / bus 未注入 → publish 未发生 → 水位滞留 → 下轮
 * 触发（agent_settled 边沿）diff 非空必补发；稳态快照==水位零帧。生命周期随本
 * cache：销毁（onSessionDisposed）同批清理、重注册新建空水位首发布；fullRebuild 只重置
 * 派生 Map，**水位存续**（re-merge 后对水位比对，内容不变零帧——cursor 自愈全量重新拉取
 * 发冗余帧的旧形态就此消除）。内存与派生缓存同构 ×2（SubagentRecord KB 级 × 打开 pane
 * 数，上限 MB-10MB 级，无单调累积）——设计 D2 已裁决可接受。
 */
export interface RecordEntriesCache {
  /** 最后已拉 entryId（增量游标）。null = 从未拉过（下次全量）。 */
  cursor: string | null
  /** subagent 派生缓存（subagentId → 最新快照记录）。 */
  subagents: Map<string, SubagentRecord>
  /** workflow 派生缓存（runId → 最新快照记录）。 */
  workflows: Map<string, WorkflowRunRecord>
  /**
   * plan 状态派生缓存（最后一条 plan-state entry 的派生视图，D1④）——publish diff 基线：
   * null = 从未派生过，或全量重建发现 plan-state entry 被外部清空（收敛归 null，见
   * mergePlanState 的 isFullRebuild 分支——增量批的「本批无 plan entry」不归 null，
   * 保持既有基线，GUI 端 isActive:false 是缺省语义）。
   */
  planState: PlanStateView | null
  /** 防抖定时器（null = 未在等待）。 */
  debounceTimer: ReturnType<typeof setTimeout> | null
  /** in-flight 拉取 promise（并发失效共享一次拉取，消除重复 RPC）。 */
  inflight: Promise<void> | null
  /**
   * [message-revoke U6d] 撤回失效标记：invalidateDerivedState 置位——在途增量轮的
   * cursor 回写不得复活增量通道（check-then-act 竞态：失效落在增量 getEntries 在途时，
   * 轮末 `cursor = fetched.leafId` 会把刚丢掉的 cursor 写回去，失效静默失效）。消费点
   * 两处：fetchRecordEntriesRound 增量门（置位期间强制走全量）+ refreshRecordEntries
   * 轮末复查（在途增量轮作废重跑全量）；全量轮入口清位（失效已兑现）。
   */
  forceFullRebuild: boolean
  /**
   * [reload-closeout D2] 送达水位：已发布 subagents 快照（publish 完成后镜像派生缓存
   * id 集；引用共享安全——scan 每轮产新对象，旧引用不可变，equals 走字段级比对）。
   */
  publishedSubagents: Map<string, SubagentRecord>
  /** [reload-closeout D2] 送达水位：已发布 workflow run-state 派生视图（runId → 信号侧三字段 + 步骤数）。 */
  publishedWorkflows: Map<string, PublishedWorkflowRunState>
  /** [reload-closeout D2] 送达水位：已发布 planState view（null = 从未发布过）。 */
  publishedPlanState: PlanStateView | null
  /**
   * [W1 / D6] 事件派生视图（读请求唯一数据源）：entry 游标 + 事件 tail 双源
   * 单点合并。惰性创建（首个失效拉取 / 读 RPC / 对账触达时）；销毁随 cache。
   */
  projection: SessionEventProjection | null
  /**
   * [U1 续读化] 主会话文件 entry 源已读字节游标（scanRecordFamilyEntriesFromSessionFile
   * 的 nextOffset 登记点；append-only 前提下恒落完整行边界）。null = 主文件从未读过
   * （pi 延迟写入窗口 / 降级投影 / v1 巨文件回落）。查询通道核对判据（D1/D2 size/游标
   * 核对，替代退役的 mtime 对账）：stat size === 游标零重算；size > 游标续读增量段；
   * size < 游标截断/重写 = 唯一整体重建场景（U3 D3 后台化：快照应答 + 异步整建 +
   * 原子切换，见 projectionAsyncRead）。未激活会话无
   * journal 推送、无 entry 游标增量，磁盘事实（启动清点补写 / 旧实例跨写 / pi 侧重建
   * 写入）经查询核对续读显形（查询是真理通道，ADR-0097）。
   */
  projectionEntryOffset: number | null
  /**
   * [U3 异步读入 D3] 在途异步读入任务（超预算续读 / 截断整建；null = 无在途）。
   * 重入查询复用在途任务不重复调度（并发窗口语义：任务读到它扫描时点的文件尾为止，
   * 执行期间的新追加留给下一轮核对收敛）；完成/失败后清位——失败路径零重试定时器
   * （ADR-0122），下次查询的核对重新调度即收敛。
   */
  projectionAsyncRead: Promise<void> | null
  /**
   * [pull-push W0] 首次拉取未决标志：收到过 record 失效信号但尚未成功完成一轮拉取。
   * 置位 = invalidateRecordEntries 通过 customType 门；清除 = refreshRecordEntries 成功
   * 完成一轮 fetch→merge→publish。作用 = 纳入对账域（isInReconcileDomain）：首次拉取窗口
   * 失败（pi client 短暂不可得 / RPC 错误）后 agent_settled 路径持续重试直至成功——修复
   * R11/6c3「planState 全程零发布」持续态（修复前纯 plan session 的 planState 恒 null
   * 不在对账域，首次拉取失败后两路径全跳过、零重试、零日志）。
   */
  awaitingFirstPull: boolean
}

/**
 * [reload-closeout D2] workflow run-state 水位派生视图：workflowUpdate 信号侧（runId/status/
 * reason）+ 步骤数（GUI 步骤实时可见的 diff 维度，[步骤可见性修复 2026-09-14]——running
 * 中 trace 逐步落盘，若只比 status/reason（恒 running），GUI 详情的 agentCalls 整个 run
 * 期间收不到任何 reload 触发）。
 *
 * [W1 / D6] W0 的 settledSteps 终态计数维度退役，换步骤状态全序列：事件派生视图变更
 * （record 转态 / run 事件边沿）驱动信号后，「steps 不变但步骤行 running↔终态翻转」
 * 由 stepStatuses 序列差异承载（状态向量覆盖原终态计数的全部检测侧且更精确——计数
 * 对同 run 两步骤互换状态盲，状态序列不盲）。结构补全（phase/agent 补齐、状态不变）
 * 不独立发信号（分组 header 到达搭下一次终态信号或 drawer 重开拉取，设计已知取舍 2）。
 */
export interface PublishedWorkflowRunState {
  status: string
  reason?: string
  steps: number
  /** [W1 / D6] 步骤状态全序列（'|' 连接，位置敏感——步骤级转态的 diff 维度）。 */
  stepStatuses: string
  /**
   * [可视化 U3，设计 §3.1-4 坑③盲区①] phases 折叠序列指纹：phase 名 + 转态序列
   * （startedAt/settledAt）入 diff——纯脚本 phase 推进期间（phase-started 落盘但无
   * agent 事件）四维度全不变、无信号的盲区由此修复（phase 转态发信号，overlay
   * 重新拉取后当前 phase 高亮切换）。phases 是 last-wins 单行快照，指纹随之单行
   * 序列化（phase 名:startedAt-settledAt，未收束空尾）。
   */
  phasesFingerprint: string
}

/** get_entries RPC 响应的域内收窄（u-s4 EntriesSinceResult 同款先例，见 fetchRecordEntriesRound）。 */
type EntriesSinceResult = { data?: { entries?: unknown[]; leafId?: string | null } }

/**
 * [pull-push W0] refreshRecordEntries 的触发路径标注（发布观测事件的「原因」字段）：
 * invalidate = entry_appended 失效防抖路径；reconcile-settled = agent_settled 对账路径
 * （定时对账路径及其词表成员已随 ADR-0122 退役删除）。
 */
// [合并裁决] theirs 的 'reconcile-timer' 成员不并入：定时对账路径已随 ADR-0122 退役
// （上方注释同口径，合并文件体零使用点）；'async-reconcile' / AsyncReconcileKind 保留
//（theirs U3 异步读入任务，合并文件体 scheduleAsyncProjectionReconcile 链在用）。
type RecordRefreshTrigger = 'invalidate' | 'reconcile-settled'
/** 发布归因词表（可观测行 trigger 字段）：entry 批路径透传 refresh trigger，事件派生视图路径恒 'event-projection'；异步读入完成路径恒 'async-reconcile'。 */
type RecordPublishSource = RecordRefreshTrigger | 'event-projection' | 'async-reconcile'
/** [U3 D3] 异步读入任务形态词表（调度/完成/失败观测行的 kind 字段）。 */
type AsyncReconcileKind = 'truncate-rebuild' | 'oversize-increment'

/**
 * [RT-4#8] getSubagents/getWorkflows 的读侧结果：records + oversize 降级标志。
 * oversize=true（session 文件 >32MB 预检阈值）时 records 恒空数组——「列表不可用」
 * 与「无记录」显式分形，transport reply 透传 oversize 供 renderer 面板显示降级提示。
 *
 * found（待裁决项 4）会话存在性标志：false = 主会话文件不在册（pi 首条消息前延迟落盘
 * 窗口 / 扫描竞态）——「读不到会话」与「会话存在但列表为空」显式分形：renderer 拿到
 * found=false 保留既有分区不覆盖（空列表歧义的根治）；found=true 的空列表是真实空。
 *
 * [U1-lite D10] batchInProgress「批进行中」additive 标志：查询到达时投影批加载 /
 * entry 拉取轮仍在途 = 返回的是部分数据。呈现半边（骨架屏消费——无旧数据的会话据此
 * 显示骨架屏、不把部分数据当全量照显，SC9 消费语义）归后续波次（u-m2/SC9）接线，
 * 本字段当前仅机制半边；批末一次快照发布后重拉即得完整数据。
 * 误报（批实际已结束）与漏报（恰好批外）都只影响骨架屏时长，不影响数据正确性。
 * 过渡期机制：随重写 M5 旧派生视图退场而删除（加载态概念以登记表 schema 字段
 * 形态进重写 M0 契约，D10）。
 */
export interface OversizeAwareResult<T> {
  records: T[]
  oversize: boolean
  found: boolean
  /** [U1-lite D10] 批进行中标志（additive；详见接口注释）。 */
  batchInProgress: boolean
}

/**
 * [U2 路径解析单点直查 D5] 查询路径会话定位结果：filePath 必有（返回非 undefined 的
 * 三级都拿到了路径）；cwd 来自 header（旧 session 文件可缺，可选——消费方
 * SessionMetaRef 透传链本就按可选收窄）。
 */
interface QuerySessionRef {
  filePath: string
  cwd?: string
}

/** workflow 增量信号形状（session.workflowUpdate payload.update；status / reason / 步骤数 / stepStatuses（status@attempts）/ phasesFingerprint 任一变化一条）。 */
/** fold 证据快照（观测行 workflowFolds 载荷）：区分「没读到」与「读到但停帧」。 */
interface WorkflowFoldEvidenceView {
  fold: 'absent' | 'present'
  lastSeq?: number
  lifecycle?: string
  asks?: number
  phases?: number
  runSettled?: boolean
}

interface WorkflowUpdateSignal {
  runId: string
  status: string
  reason?: string
}

/**
 * [RT-4#9] 非 record 族 customType warn 去重表（模块级：类型字符串有限集合，无清理必要）。
 * customType 运行时字符串门共两道（D5 放宽后：第一道 = invalidateRecordEntries 的三族
 * 早退门，第二道 = entry 扫描器族；event-adapter 已放宽为任意 string 透传，不再是门）——
 * record 族新成员漏扩两道门时失效链静默断链，本 warn 是唯一显形信号。
 */
const warnedCustomTypes = new Set<string>()

function warnUnknownCustomTypeOnce(customType: string): void {
  if (warnedCustomTypes.has(customType)) return
  warnedCustomTypes.add(customType)
  console.warn(
    `[session-records] invalidateRecordEntries: non-record customType '${customType}' reached the gate, no-op —` +
    ` if this is a new record family, extend the three-family gate here + entry scanners together;` +
    ` otherwise it is a legit non-record customType (e.g. rename-session / pi-scheduler / pending-notifications entries)` +
    ` expected to pass through — no action needed`,
  )
}

/**
 * SessionRecords 装配依赖（窄注入，S5/D2 风格：deps 面构造期固定，messageBus 经
 * getter 每次调用动态读——与 Facade setter 晚期注入语义逐字等价）。
 */
export interface SessionRecordsDeps {
  /** pi 进程管理（getClient：缓存刷新 RPC + 动作命令的活跃 client 获取）。 */
  pm: IProcessManager
  /** session 存储端口（scanSessions：磁盘读侧的 session 文件路径解析）。 */
  sessionStore: ISessionStore
  /** sessions Map 存在性查询（publish 前销毁检查：已销毁不 publish，防 bus 重建已 clearSession 的 entry）。 */
  hasSession(sessionId: string): boolean
  /** MessageBus 当前值（Facade setter 晚期注入，未注入时 null → 广播 no-op）。 */
  getMessageBus(): IMessageBus | null
  /**
   * E 程序 N1（摘要投影 G1）：subagent/workflow 派生视图发布后同拍回调（计数与帧同拍，
   * UR-3 置零）。publishRecordChanges 尾部在 subagents/workflowUpdate 帧命中后调用；
   * 生产 = Facade 闭包转发 SessionSummaryPublisher.notifySessionChanged('counts')，
   * 缺省（未注入/测试装配）= no-op。
   */
  notifyCountsChanged?(sessionId: string): void
  /**
   * [W4] 冷启动引擎发现回退（engines.json 缺失/损坏时）。缺省 = core 发现器三级
   * 扫描（L1 env TAIJI_AGENT_ENGINE_ROOTS / 宿主根 / L2 node 解析 / L3 config.json），
   * 与派发同源（设计 §3.4 派生视图表「冷启动回退源单源化」）。测试注入 fake 隔离
   * 宿主 node_modules 的真实引擎包（零命中断言需要确定性空环境）。
   *
   * [W8] deprecated 死键 getExtensionPaths 已随构造点同批删除（本文件字段 +
   * session-service.ts 装配点）——W4 登记的保留期结束。
   */
  discoverEngines?(): string[]
  /**
   * engine-provider-unification D5：zcode 模型清单派生源路径（真实 provider_config.json
   * 与 taiji 同步副本——deriveZcodeEngineModels 消费）。缺省 = 真实 ~/.zcode/v2/
   * provider_config.json + <dataDir>/engines/zcode/pi-synced-provider-config.json
   * （副本段常量单源 = SDK zcode-db-paths.ts ZCODE_PI_SYNCED_PROVIDER_CONFIG_SEGMENTS，
   * 与 zcode-subagent-cli preparer 解析链同源 import——SDK 契约根，不违 C-ext-13）。
   * 测试注入隔离真实 ~/.zcode 树（缺省会读到宿主真实配置，断言不可控）。
   */
  zcodeModelListPaths?: ZcodeModelListPaths
  /**
   * [U3 同步预算 D3] 查询通道核对段的同步预算字节阈值（超阈值增量与截断整建转异步）。
   * 缺省 = QUERY_SYNC_BUDGET_BYTES（生产常量）；测试注入小阈值即可用 KB 级 fixture
   * 构造超预算形态（单测缩数据量判据——不构造 MB 级文件）。
   */
  querySyncBudgetBytes?: number
  /**
   * [A1 接线] session cwd 查询（subagentAction 的 skill 注入 project 扫描基准，
   * skill-reload-nondestructive D7）——与 SkillRegistry.getSessionCwd 同源（lifecycle
   * 视图 cwd）。可选窄接口（形态对齐 SkillRegistrySessionService.getSessionCwd 先例，
   * 供测试省略）；生产组合根恒接线，缺省时注入退化为 global-only 映射。
   */
  getSessionCwd?(sessionId: string): string | undefined
  /**
   * 详情载荷覆盖状态查询（subagent-model-switch §9 transport 行，U1 详情载荷透传）。
   * 同步形态——live 帧发布路径 publishRecordChanges 受「同步应用 = 生效回执前提」
   * 约束（applyJournalReport D7）；生产实装 = createModelOverrideQuery
   * （model-override-query.ts，SessionService 装配点注入——磁盘派生视图查询，sessionId
   * 是定位锚首参：recordsDir/journal 按 session cwd 分片，无全局 id 索引）。
   * 缺省 undefined = 载荷不带覆盖状态字段（字段缺席 = 无覆盖语义，测试窄 mock 可省）。
   * 窄接口侧 = gateway 的查询两方法（结构同形，gateway 实装天然满足）。
   */
  modelOverrideQuery?: {
    getRecordOverride(sessionId: string, recordId: string, resolved?: SessionMetaRef): SubagentModelOverrideStatus | undefined
    getRunOverride(sessionId: string, runId: string, resolved?: SessionMetaRef): SubagentModelOverrideStatus | undefined
  }
}

/** JSON 落盘缩进（全仓 JSON_INDENT = 2 约定）。 */
const JSON_INDENT = 2

/**
 * config.json 写锁参数覆盖（仅测试用）。生产保持 file-lock.ts 默认值
 * （stale 30s / 重试间隔 25ms / 预算 1s），与 pi-settings-store / rename-session-config
 * 同协议。
 *
/** config.json RMW 的统一取锁入口（引擎配置两个 setter 共用）。 */
function withConfigLock<T>(configPath: string, fn: () => T): T {
  return withFileLockSync(configPath, fn)
}

/**
 * config.json 锁内读取（引擎配置两 RMW 方法共用的读半段）：无文件 / 坏 JSON /
 * 非对象形态（合法 JSON 但标量/数组——JSON.parse 不抛错，后续属性赋值会炸）一律
 * 归 {} 新建基底——「坏 JSON → 新建」语义的完整覆盖（setSubagentDefaultEngine
 * docstring 先例；非对象形态属实现遗漏，D5 单元补齐）。
 */
function readConfigJsonForRmw(configPath: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(configPath, 'utf8'))
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

/**
 * [enhanceSubagentDetails 拆分] record 级覆盖状态判据：workflow origin 成员跳过
 * （其覆盖作用域 = 所属 run，归 run 级查询分发，见
 * projectSubagentModelDetailIntoRuns——成员级查询会错拿 chat 域作用域）。
 */
function recordModelOverride(
  sessionId: string,
  query: SessionRecordsDeps['modelOverrideQuery'],
  record: SubagentRecord,
  resolved?: SessionMetaRef,
): SubagentModelOverrideStatus | undefined {
  if (query === undefined || record.origin === 'workflow') return undefined
  return query.getRecordOverride(sessionId, record.subagentId, resolved)
}

/**
 * [enhanceSubagentDetails 拆分] 最近生效值判据：仅 pi 引擎成员派生（源 = 成员 pi
 * session 文件 model_change 尾条目，实际执行事实权威）；非 pi 成员 / 文件不存在 /
 * 无条目按无值（未发生热切 = 无分叉态，字段本无消费场景）。
 */
function recordRecentEffectiveModel(record: SubagentRecord): SessionModelChangeEntry | undefined {
  if (extractRecordEngine(record) !== DEFAULT_SUBAGENT_ENGINE || record.sessionFile === null) return undefined
  return readPiSessionLatestModelChange(record.sessionFile)
}

/**
 * [reload-closeout D2 实施期门①] 单轮对账（fetch→merge→publish）耗时红绿线：
 * ≤100ms/session/轮（u0 faux 基线 15ms，~6.7x 余量）。超限 warn = 重审触发线信号
 * （稳态单轮超线 → 重审该阈值定值，设计 D2；agent_settled 边沿单路径下该红线约束
 * 单轮耗时本身）。
 */
export const RECORD_RECONCILE_ROUND_BUDGET_MS = 100

/**
 * 定向消息文本的换行编码（composer 四符号 §3.3.3 / 探针 P3 转义协议）。
 *
 * 为什么编码：`/subagents message <id> <text>` 经 client.prompt 单行传输（pi 以首个
 * 空格拆命令名后取剩余全文，真实换行会破坏命令的单行性），故发送前把真实换行编码为
 * 字面 `\n` 两字符、原生反斜杠编码为 `\\`。
 *
 * 为什么连反斜杠一起转义：extension 侧 decodeNewlineEscapes（command-actions.ts）
 * 与本函数互逆——若只编码换行不编码反斜杠，原文里的字面反斜杠+n（如路径 `C:\new`）
 * 会被误解码成换行（歧义）。反斜杠先转义消除该歧义，两侧测试对三种原文
 * （字面 \n / 反斜杠 / 真实换行）固定为往返不变。
 */
export function encodeDirectiveText(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\n/g, '\\n')
}

/**
 * [W1 / D6] 读 RPC 的旧格式分流闸：会话文件 >32MB = v1 巨文件时代会话（v1 全量
 * 快照条目膨胀的产物形态）→ 走旧格式惰性兼容读路径（32MB 预检语义专属域）。
 * stat 失败（含 ENOENT）不分流——派生视图冷启动的流式扫描对缺文件按空条目处理
 * （pi 延迟写入窗口），错误分级由下游承载。
 */
function isSessionFileOversize(filePath: string): boolean {
  try {
    return statSync(filePath).size > READ_PRECHECK_MAX_BYTES
  } catch {
    return false
  }
}

export class SessionRecords {
  /**
   * W18（data-source-governance P3.1）：per-session record entry 派生缓存——subagent /
   * workflow 列表的唯一 runtime 数据持有（entry 扫描结果纯派生，事件 payload 永不直写）。
   * 注册点 subscribe（onSessionRegistered，与 replicatedStates 同汇聚），销毁点
   * onSessionDisposed（清防抖定时器）。
   */
  private readonly recordEntriesCaches = new Map<string, RecordEntriesCache>()

  /**
   * [U2 路径解析单点直查 D5] 查询路径会话定位登记表（id → filePath/cwd）：进程内
   * 曾定位过的会话（扫描回退命中 / sessionMetaCache 反查命中）在此登记，稳态查询
   * 经 resolveQuerySessionRef 零扫描命中（单文件 statSync + header 惰性读校验），
   * 与全目录会话数解耦（G4）。登记条目随校验失败（归档/移动/同路径换 id）自愈式
   * 删除，回退扫描重建（U2 验收：miss 回退路径不静默返回 found=false）。
   */
  private readonly querySessionRefs = new Map<string, SessionMetaRef>()

  /**
   * [可视化 U3] record 读侧派生视图服务（事件流拉取 + DAG 解析；DAG 成功缓存随本实例
   * 生命周期——与 per-session 派生缓存同寿命，进程级单实例）。
   */
  private readonly runEventsReader = new WorkflowRunEventsReader()

  constructor(
    private readonly deps: SessionRecordsDeps,
    // [A2 D-A2-1] skill 注入器：subagentAction message/start 的定向文本出站前统一
    // 处理（与 MessageDispatcher 同款「默认实例化 + 构造可替换」形态，测试注入 spy）。
    // [A1 接线] 默认源 = 晚绑定占位（SessionService 构造期 registry 尚不存在，组合根
    // 后绑；测试默认装配无标记文本不触达映射）。
    private readonly injector: SkillInjector = new SkillInjector(new LateBoundSkillSource()),
  ) {
    // [event-push-channel] journal 事件推送消费方注册：event-adapter marker 旁路经
    // journal-report-router 送达本服务 → per-session 事件派生视图（applyJournalReport）。
    // 进程级单 sink（runtime 单 SessionRecords 实例；后注册覆盖先注册）。
    setJournalReportSink({
      applyJournalReport: (sessionId, report) => this.applyJournalReport(sessionId, report),
    })
  }

  /**
   * 组装期订阅接线（D2③「换订阅者」）：向 lifecycle 注册本模块的缓存注册 handler。
   * 注册顺序在 projection（播种）之后、reconciler 对账之前——lifecycle 按订阅顺序
   * 同步直发，与迁移前 Facade 订阅体内顺序逐一等价。
   */
  subscribe(source: SessionRegisteredSource): void {
    source.onSessionRegistered((sessionId) => {
      // [U1 原地重写布防 AS1] 同 id 二次注册 = 会话重开 / 重新附着：pi 侧存在同 id
      // 原地改写形态（版本迁移重写 _rewriteFile，session-manager.js:719-724，行字节
      // 变短错位旧游标；同 id 复活整文件替换同族）。持旧游标续读会从错位字节流起读
      // ——按会话 id 失效对应派生缓存与游标，下轮查询全量重建（与「导入落地失效」
      // 同族处置；复验防线 = pi 大版本 bump 复验门禁 check-pi-semantics）。
      // 失效实现复用 invalidateProjectionAfterImport（同一失效动作单点——注册边界
      // 布防与导入落地布防是同一动作的两个触发场景）。
      this.invalidateProjectionAfterImport(sessionId)
      // W18：注册 record entry 派生缓存（不播种——首个 entry_appended 失效时全量拉取；
      // 激活后 renderer 的初始列表由 getSubagents/getWorkflows RPC 磁盘扫描承接，同 scan 函数）。
      this.ensureRecordEntriesCache(sessionId)
    })
  }

  /**
   * W18：自描述 record entry 失效信号唯一入口（interpreter 经组合根注入；entry_appended
   * 主信号 + subagent/workflow 事件兜底信号都汇于此）。
   *
   * 只做失效（防抖调度 markDirty 等价），事件 payload 不进数据缓存。防抖窗口内多次失效
   * 合并为一次增量拉取（自描述 entry append 频率 = record 状态迁移频率，防抖削峰）。
   * session 未激活（无缓存条目）时 no-op——冷启动路径由 getSubagents/getWorkflows RPC
   * 的磁盘扫描承接。
   */
  invalidateRecordEntries(sessionId: string, customType: string): void {
    // 第一道 customType 早退门（D1③）：record 三族之外一律早退。D5 放宽后 event-adapter
    // 对任意 string customType 透传（不再是门），生产侧合法非 record 族 customType
    // （rename-session / pi-scheduler / pending-notifications 等 extension entry）会到达
    // 此处预期穿透（编译器不保护）。
    // [RT-4#9] 非 record 族 customType 落 warn 显形（按类型字符串去重防刷屏）：record 族
    // 新成员漏扩本门/扫描器时失效链静默断链，无日志不可排查——此前纯早退 = 永久静默丢弃。
    if (
      customType !== SUBAGENT_RECORD_CUSTOM_TYPE &&
      customType !== PLAN_STATE_CUSTOM_TYPE
    ) {
      warnUnknownCustomTypeOnce(customType)
      return
    }
    const cache = this.recordEntriesCaches.get(sessionId)
    if (!cache) {
      // [pull-push W0] 断点显形：无缓存条目的失效信号此前静默 no-op 零日志（R11/6c3
      // 排障盲点）。可达形态 = session 注册时序窗口 / 已销毁 session 的在途信号；本条
      // 信号丢弃后无补发，后续信号与 agent_settled 路径接续（awaitingFirstPull 对账域）。
      logger.warn('[session-records] invalidate dropped: no record cache for session (not registered or already disposed)', {
        sessionId,
        customType,
      })
      return
    }
    // [pull-push W0] 首次拉取未决置位（幂等）：通过 customType 门即视为「该 session 有过
    // record 数据诉求」，在首轮拉取成功前保持对账域内（防抖合并分支也置位）。
    cache.awaitingFirstPull = true
    if (cache.debounceTimer !== null) return // 已在防抖等待中：合并
    cache.debounceTimer = setTimeout(() => {
      cache.debounceTimer = null
      void this.refreshRecordEntries(sessionId, 'invalidate')
    }, SCALAR_STATE_DEBOUNCE_MS)
  }

  /**
   * [message-revoke U6d] 撤回路径的派生态失效契约（设计 §5 U6「SessionRecords 失效契约
   * （定死）」+ D2 ④）：**丢 cursor 强制全量重建**。防抖增量通道不适用——增量批 plan 派生
   * null 显式「保持基线」（mergePlanState），被撤回合的 plan 残影清不掉；清 Map 形态破坏
   * 豁免族照实保留（subagent/workflow run 真实执行过）。全量重建时 plan 扫描接 leafId
   * 活跃路径裁剪（被撤子树 plan-state 不进派生态）、subagent/workflow 扫描不裁（照实
   * 构造性保持）。
   *
   * 三水位字段（publishedSubagents/publishedWorkflows/publishedPlanState）**同批处置 =
   * 刻意存续**（[reload-closeout D2] fullRebuild 只重置派生 Map、水位存续的既有裁决）：
   * plan 路径撤回后派生值变化由水位 diff 自然触发收敛帧（含被撤子树含唯一 plan entry →
   * 活跃路径空 → mergePlanState 全量收敛 null → 水位 null↔View 差异发缺省帧）；
   * subagent/workflow 照实族全量重派生内容不变 → 水位 diff 恒空零冗余帧——清水位反而
   * 会发整帧冗余广播。
   *
   * 同步立即触发一轮重算（fire-and-forget；与在途增量轮经 forceFullRebuild 标记 +
   * inflight 合并竞态安全，见 RecordEntriesCache.forceFullRebuild 注释）——撤回 reply 前
   * 面板残影窗口收敛到本轮拉取时延。调用方 = revoke-orchestrator（⑥ 树回退校验通过后
   * 注入窄接口 invalidateDerivedState——失效触发的重算消费调用时点的树快照，信令前调用
   * 会消费撤回前树重建出被撤残影；组合根 no-op 占位由本方法替换接线，主 agent 核销）。
   *
   * session 未激活（无缓存条目）→ no-op：冷启动路径（getSubagents/getWorkflows/
   * getPlanState 磁盘扫描）已各自接活跃路径/照实语义，无需失效。
   */
  invalidateDerivedState(sessionId: string): void {
    const cache = this.recordEntriesCaches.get(sessionId)
    if (!cache) return
    cache.cursor = null // 丢 cursor：下次拉取强制全量重建
    cache.forceFullRebuild = true
    void this.refreshRecordEntries(sessionId, 'invalidate').catch((e) => this.warnReconcileRoundFailed(sessionId, e))
  }

  /**
   * [U1 检查点·同 id 复活布防] 导入落地（外部删除后同 id 再导入的整文件替换形态）按
   * 会话 id 失效对应派生缓存与游标——与 subscribe 注册边界布防（同 id 二次注册）同族
   * 处置。形态：主文件在 runtime 不知情下被外部替换，新文件 size ≥ 已登记游标时，
   * size/游标核对会误判「有新数据」从旧游标续读、漏掉新文件头部（AX1 真值违约且不
   * 自愈）；落地即失效后，下轮查询走 buildProjection 首建全量重建。
   *
   * 定档登记（设计 U1 检查点二选一的实施期结论）：取「导入落地时按会话 id 失效派生
   * 缓存」，不取内容级次级信号（行数 + 末行摘要）——后者需在核对链每查询维护内容
   * 级校验，推翻 D2「真值判定 = 事实源状态核对（size/游标级）」的 A 级裁决本体；
   * 导入落地失效与注册边界布防同构，改动最小。会话无缓存条目（从未注册/查询）→
   * no-op（缓存不存在即无失效对象）。
   */
  invalidateProjectionAfterImport(sessionId: string): void {
    const cache = this.recordEntriesCaches.get(sessionId)
    if (cache === undefined) return
    cache.projection?.dispose()
    cache.projection = null
    cache.projectionEntryOffset = null
  }

  /**
   * [reload-closeout D2] 送达水位对账路径入口（agent_settled 触发，interpreter 经组合根
   * 注入 onRecordReconcile → Facade 委托到达）。对账没有第二实现——重跑同一条
   * fetch→merge→publish 管线（refreshRecordEntries），发布门 = 已发布快照水位：fetch
   * 空增量、merge 信号恒空时水位 diff 仍非空 → 补发（merge 信号基线对「merge 已对、
   * 发布跳丢」的事故主形态 diff 恒空的失明就此消除）。fire-and-forget；与在途防抖拉取
   * 经 inflight 合并。扫描域门（纯聊天 session 天然排除）：缓存非空（曾出现 record）
   * 才对账。⛔ 本路径不走 getSubagents 磁盘路径（全目录扫 32MB 上限，设计 D2 硬约束）。
   */
  reconcileRecordEntries(sessionId: string): void {
    const cache = this.recordEntriesCaches.get(sessionId)
    if (!cache || !isInReconcileDomain(cache)) return
    void this.refreshRecordEntries(sessionId, 'reconcile-settled').catch((e) => this.warnReconcileRoundFailed(sessionId, e))
  }

  /**
   * [B11① 尾帧收敛边沿] workflow 域 journal 事件源核对（interpreter 经组合根注入
   * onWorkflowJournalReconcile → Facade 委托到达）：workflow-result 通知与 workflow 工具
   * 结束边沿触发，对当前 session 投影跑一次 reconcileEventSources()（双向对账——推送尾帧
   * 丢失后的确定性收敛点，不等下一轮查询）。session 未激活 / 投影未建 = no-op（冷启动
   * 路径由 getWorkflows RPC 的 ensureProjection 承接）；同步读盘，零定时器零重试（
   * ADR-0122 事件驱动对账白名单）。
   */
  reconcileWorkflowJournal(sessionId: string): void {
    const cache = this.recordEntriesCaches.get(sessionId)
    const projection = cache?.projection
    if (projection === null || projection === undefined) return
    try {
      projection.reconcileEventSources()
    } catch (err) {
      // best-effort 收敛：投影核对失败不阻断记录读取主链（下一轮拉取/边沿照常收敛）
      console.warn(
        `[session-records] workflow journal reconcile failed for ${sessionId}: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  /**
   * [reload-closeout D2] 对账轮失败 warn（失效防抖路径与 agent_settled 对账路径共用，
   * 两路径恢复指引保持一致）。恢复指引（设计 §3.1 场景 B / §3.4 错误规格「日志含恢复指引」）：
   * 数据目录可读性是该路径失败的常见根因；W18 失效链全量重新拉取是既有兜底路径，指给排障者。
   */
  private warnReconcileRoundFailed(sessionId: string, e: unknown): void {
    console.warn(
      `[session-service] record reconcile round failed for ${sessionId}: ${toErrorMessage(e)}`
      + ` — recovery: check readability of the sessions/ directory under the session data dir;`
      + ` next session start re-pulls full records via the W18 invalidation chain as fallback`,
    )
  }

  /** 取/建 per-session record entry 派生缓存（subscribe 注册点调用；水位随 cache 新建为空）。 */
  private ensureRecordEntriesCache(sessionId: string): RecordEntriesCache {
    const existing = this.recordEntriesCaches.get(sessionId)
    if (existing) return existing
    const cache: RecordEntriesCache = {
      cursor: null,
      subagents: new Map(),
      workflows: new Map(),
      planState: null,
      debounceTimer: null,
      inflight: null,
      forceFullRebuild: false,
      publishedSubagents: new Map(),
      publishedWorkflows: new Map(),
      publishedPlanState: null,
      projection: null,
      projectionEntryOffset: null,
      projectionAsyncRead: null,
      awaitingFirstPull: false,
    }
    this.recordEntriesCaches.set(sessionId, cache)
    return cache
  }

  /**
   * [W1 / D6] 取/建 per-session 事件派生视图（读请求唯一数据源；惰性创建）。
   *
   * 冷启动协议（设计 D6「冷启动 = 从头流式读一次，此后全增量」）：
   * 1. entry 源就位——scanRecordFamilyEntriesFromSessionFile 流式扫描会话文件
   *    （v1 快照 + v2 注册/终态条目，32MB 扫描上界，超界返回 null 留给兼容路径）；
   * 2. 事件源 attach——两域目录全量冷读（journal 事件账本 = 恢复读；此后的实时
   *    增量由 journal 推送喂入，见 applyJournalReport）。
   * 两源幂等、次序不敏感；活跃会话的 get_entries 游标通道继续增量喂 entry 源。
   *
   * 目录派生（[session-store-layout-inversion D2/D3]）：两域分区键同为当前 sid
   * ——records = core getSubagentRecordsDir(sessionId)、run journal = core
   * resolvePiWorkflowRunsDir(sessionId)（`<root>/<sid>/workflow/runs/`，pi 壳
   * JsonlRunStore 同源布局）。读侧定档 = 按当前会话过滤（分区键即当前 sid）。
   * 旧形态「run journal = 会话文件所在目录的 workflow-state」随 cwd 分区布局退役，
   * 其 [已知限制·登记]（slug 只折叠 `/` 致 cwd 含 `:`/`\` 时源错位）一并消失。
   * 会话 meta 不可得（pi 延迟写入 / 测试窄 mock）→ 无事件源的 entry-only
   * 降级派生视图。
   */
  private ensureProjection(
    sessionId: string,
    cache: RecordEntriesCache,
    resolvedMeta?: QuerySessionRef,
  ): SessionEventProjection {
    if (cache.projection !== null) {
      // [U1 续读化 D1/D2] 查询通道 size/游标核对（mtime 对账整建退役）：调用方透传
      // 扫描 meta 才核对（getSubagents/getWorkflows 等查询通道）；journal 推送 / entry
      // 拉取通道各有自己的事实喂入链，不透传 = 跳过核对。
      this.reconcileProjectionOnQuery(sessionId, cache, resolvedMeta)
      // [降级闩死修复 2026-10-02；event-push-channel 重演] 事件源迟到升级：创建时
      // meta 不可得（pi flush 前窗口 / 磁盘扫描竞态）建出的目录缺席降级派生视图，推送
      // 对其恒拒（applyJournalReport 目录检查返回 false）——早退永久复用 = fold 通
      // 道对该 session 终身死亡（「icon 无 agent」形态）。meta 可得后升级：补源 + 续读
      // （attachEventSources 原位补目录并重跑 attach 冷读，entry 批与 fold 状态原位
      // 保留，V8 断言全程无「丢弃实例 + 从头冷读」形态）。
      this.upgradeProjectionEventSources(sessionId, cache)
      return cache.projection
    }
    const meta = resolvedMeta ?? this.deps.sessionStore
      .scanSessions({ force: true })
      .find((s) => s.id === sessionId)
    this.buildProjection(sessionId, cache, meta)
    return cache.projection!
  }

  /**
   * 投影构建单点（[U3 D3] 后 = 首建专用；截断重建走异步整建通道 buildInSegments）：
   * 换实例语义（事件源目录构造期注入）+ entry 源游标登记。首建冷扫描保持同步全量
   * （D8 裁决：冷启动全量 fold 观测分布内 ≤ 14ms、每会话重启一次，不预算化——查询
   * 必须等首建完成才有快照可返回，预算对象是「存量投影的失效收敛」非首建）。
   */
  private buildProjection(
    sessionId: string,
    cache: RecordEntriesCache,
    meta: QuerySessionRef | undefined,
  ): void {
    const projection = new SessionEventProjection({
      sessionId,
      recordsDir: getSubagentRecordsDir(sessionId, getConfigDir()),
      runJournalDir: meta !== undefined ? resolvePiWorkflowRunsDir(sessionId, getConfigDir()) : undefined,
      onProjectionChange: () => this.onEventProjectionChange(sessionId),
    })
    if (meta !== undefined) {
      const scan = scanRecordFamilyEntriesFromSessionFile(meta.filePath)
      projection.applyEntryBatch(scan !== null ? scan.entries : [])
      // 游标登记：null = 未读（v1 巨文件回落——扫描上界外，续读核对不适用该形态）
      cache.projectionEntryOffset = scan !== null ? scan.nextOffset : null
      // [U5 plan 冷路径归一 D6] 首建全量轮的 plan 派生（喂数 = 同一次扫描产出，与 record
      // 族共用同一游标推进；派生函数单源 = scanPlanStateEntries）。冷启动裁剪边界：扫描
      // 产出是行预过滤子集（对话行缺席），活跃路径裁剪的全量 parent 链构造不出来——走
      // scanPlanStateEntries 缺省分支（全集逆序取首，边界登记见 plan-state-extractor 头注释）
      mergePlanState(cache, scanPlanStateEntries(scan !== null ? scan.entries : []), true)
    } else {
      cache.projectionEntryOffset = null
    }
    // attach 前落位：冷启动 attach 的 tail 折叠即时触发 onProjectionChange →
    // onEventProjectionChange 需读到 cache.projection 才能发布首帧
    cache.projection = projection
    projection.attach()
    this.syncCacheFromProjection(cache, projection)
  }

  /**
   * [U1 续读化] 查询通道核对（D1/D2 size/游标核对；替代退役的 rebuildProjectionIfSourceChanged
   * mtime 对账整建。mtime 是文件级粗粒度信号——pi 追加任意 entry 必变，与「派生视图内容
   * 是否变化」无蕴涵关系；append-only 前提下 size 是精确信号：size 不变 = 无新数据）。
   *
   * - stat size === 游标 → 零重算；事件域仍独立核对（只动事件目录不动主文件的跨实例
   *   写盘形态由事件域 readdir 逐文件 size/游标核对捕获，RL2）
   * - size > 游标（或游标 null 而文件在册 = 首读）→ 续读：增量段在同步预算内（
   *   QUERY_SYNC_BUDGET_BYTES，[U3 D3]）就地完成——扫描器从游标起扫增量段，
   *   applyEntryBatch 增量并（同 id 后到覆盖幂等）→ 登记新游标。增量段无 record 族行时
   *   派生状态零变化（V3 稳态零重算；查询通道本就不触发布链）；超预算（巨量新增
   *   entry / 大导入）→ 转异步续读，本轮返回当前快照（快照应答）
   * - size < 游标 → 截断/重写（compaction 重写 / 外部截断）→ 唯一保留整体重建的场景：
   *   [U3 D3] 后台化——异步整建完成后原子切换（V4），本轮返回当前快照；旧实例在
   *   在途窗口内持续可读（不 dispose）
   * - 主文件 >32MB（v1 巨文件形态）→ 跳过核对（查询走 isSessionFileOversize 分流的
   *   旧格式惰性兼容读路径，oversize 路径不受游标改造影响）
   * - stat 失败（延迟写入窗口 / 删除竞态——found=false 分形由调用方 scanSessions 承接）
   *   → 本轮跳过，事实喂入链与下轮查询收敛
   */
  private reconcileProjectionOnQuery(
    sessionId: string,
    cache: RecordEntriesCache,
    meta: QuerySessionRef | undefined,
  ): void {
    if (meta === undefined || cache.projection === null) return
    let size: number
    try {
      size = statSync(meta.filePath).size
    } catch {
      return
    }
    if (size > READ_PRECHECK_MAX_BYTES) return
    const offset = cache.projectionEntryOffset
    if (offset !== null && size < offset) {
      // [U3 D3] 截断/重写：整体重建后台化——快照应答 + 异步整建 + 原子切换（V4）
      this.scheduleAsyncProjectionReconcile(sessionId, cache, meta, size, 'truncate-rebuild')
      cache.projection.reconcileEventSources()
      return
    }
    if (offset !== null && size === offset) {
      // 主文件零重算；事件域独立核对（readdir 逐文件 size/游标 + 删档反向分支）
      cache.projection.reconcileEventSources()
      return
    }
    const budgetBytes = this.deps.querySyncBudgetBytes ?? QUERY_SYNC_BUDGET_BYTES
    if (size - (offset ?? 0) > budgetBytes) {
      // [U3 D3] 超预算增量（巨量新增 entry / 大导入）：快照应答 + 异步分片续读
      this.scheduleAsyncProjectionReconcile(sessionId, cache, meta, size, 'oversize-increment')
      cache.projection.reconcileEventSources()
      return
    }
    // 预算内：同步续读增量段（offset null = 首读 / 降级投影期主文件补读：从 0 全量）
    const scan = scanRecordFamilyEntriesFromSessionFile(meta.filePath, offset ?? 0)
    if (scan === null) return // stat 与读之间增长超界（竞态防御）：游标不动，下轮再核
    if (scan.truncated) {
      // 核对窗口内文件被截断（stat 后竞态）：整体重建后台化（同截断分支）
      this.scheduleAsyncProjectionReconcile(sessionId, cache, meta, size, 'truncate-rebuild')
      cache.projection.reconcileEventSources()
      return
    }
    cache.projection.applyEntryBatch(scan.entries)
    cache.projectionEntryOffset = scan.nextOffset
    // [U5 plan 冷路径归一 D6] 增量段 plan 派生（喂数 = 同一次续读扫描产出；增量语义 =
    // mergePlanState false——本段无 plan entry 保持基线，有则覆盖，与 live 增量轮同款）
    mergePlanState(cache, scanPlanStateEntries(scan.entries), false)
    cache.projection.reconcileEventSources()
  }

  /**
   * [U3 D3] 异步读入任务调度（快照应答的登记点）：超预算增量与截断整建的唯一入口。
   * 在途任务复用（重入查询不重复调度）；调度即落快照应答观测行（RL10 分布断言的
   * 采集载体——占比 = 本行频度 / 查询总频度；分布断言本体无层兑现：A1 断言面不含
   * 占比/收敛分布项，单次测试基础设施统计不可达，挂 M1（feat-startup-foundation）
   * 遥测合入基线后履行，D4 分流补登段补 1）。任务自身恒 resolve（失败在内部转
   * warn），零重试定时器（ADR-0122）。
   */
  private scheduleAsyncProjectionReconcile(
    sessionId: string,
    cache: RecordEntriesCache,
    meta: QuerySessionRef,
    size: number,
    kind: AsyncReconcileKind,
  ): void {
    if (cache.projectionAsyncRead !== null) return // 在途复用：重入查询共享同一次读入（检查点：重入语义）
    const budgetBytes = this.deps.querySyncBudgetBytes ?? QUERY_SYNC_BUDGET_BYTES
    logger.info('[session-records] query sync budget exceeded — snapshot reply issued, async projection reconcile scheduled', {
      sessionId,
      kind,
      offset: cache.projectionEntryOffset,
      size,
      budgetBytes,
      file: meta.filePath,
    })
    const task = kind === 'truncate-rebuild'
      ? this.runAsyncRebuildTask(sessionId, cache, meta, budgetBytes)
      : this.runAsyncResumeTask(sessionId, cache, meta, budgetBytes)
    cache.projectionAsyncRead = task
    void task.then(() => {
      if (cache.projectionAsyncRead === task) cache.projectionAsyncRead = null
    })
  }

  /**
   * [U3 D3/V4] 截断整建任务：旁路分片构建全新投影实例（SessionEventProjection.
   * buildInSegments——构建期发布静默、实例不在 cache 上无观察者），完成后原子切换
   * （活实例核对 → 换实例 + 游标登记 + 派生缓存同步 → publishRecordChanges 恰一次
   * 调用——帧数由水位 diff 裁决，同内容零帧即无重复消息）。
   *
   * 切换前活实例核对（U1 布防竞态的承接）：同 id 二次注册布防 / 其他换实例路径在
   * 在途窗口内动过 cache.projection → 本任务作废（丢弃新实例，不切换）——布防语义
   * 「下轮查询全量重建」由下一轮核对重新调度兑现。
   */
  private async runAsyncRebuildTask(
    sessionId: string,
    cache: RecordEntriesCache,
    meta: QuerySessionRef,
    budgetBytes: number,
  ): Promise<void> {
    const startedAt = Date.now()
    const activeAtSchedule = cache.projection
    try {
      const { promise } = SessionEventProjection.buildInSegments({
        sessionId,
        recordsDir: getSubagentRecordsDir(sessionId, getConfigDir()),
        runJournalDir: resolvePiWorkflowRunsDir(sessionId, getConfigDir()),
        sessionFilePath: meta.filePath,
        segmentBudgetBytes: budgetBytes,
        onProjectionChange: () => this.onEventProjectionChange(sessionId),
      })
      const built = await promise
      if (this.recordEntriesCaches.get(sessionId) !== cache || cache.projection !== activeAtSchedule) {
        // 缓存已销毁重建 / 活实例已被布防或首建路径换掉：本任务作废
        built.projection.dispose()
        logger.info('[session-records] async projection rebuild discarded (cache identity changed during build)', { sessionId, kind: 'truncate-rebuild' })
        return
      }
      const previous = cache.projection
      cache.projection = built.projection
      cache.projectionEntryOffset = built.entryOffset
      previous?.dispose()
      this.syncCacheFromProjection(cache, built.projection)
      // [U5 plan 冷路径归一 D6] 截断重写后的 plan 派生（喂数 = buildInSegments 收集上浮的
      // plan-state 条目——重写文件 = pi 内存条目全集，旧基线整体作废，全量语义：重写后
      // 全集无 plan entry → 归 null 收敛（mergePlanState isFullRebuild 分支））
      mergePlanState(cache, scanPlanStateEntries(built.planEntries), true)
      if (!this.deps.hasSession(sessionId)) return // 已销毁：fold 已切换但不 publish（与 entry 路径同一检查）
      this.publishRecordChanges(cache, sessionId, 'async-reconcile')
      logger.info('[session-records] async projection rebuild completed (atomic switch)', {
        sessionId,
        kind: 'truncate-rebuild',
        convergeMs: Date.now() - startedAt,
        entryOffset: built.entryOffset,
      })
    } catch (e) {
      this.warnAsyncReconcileFailed(sessionId, 'truncate-rebuild', meta.filePath, e)
    }
  }

  /**
   * [U3 D3/RL3] 超预算续读任务：分片扫描累积（读侧切片让出事件循环，语义上仍一次
   * 增量批），完成后一次性 applyEntryBatch + 游标登记 + 事件域核对 + publishRecordChanges
   * 恰一次——「原子切换」在续读形态 = 单次批应用 + 单次发布（无中间态外露，V4 无半态）。
   *
   * 中止形态（游标不动、结果丢弃，下一轮核对重新判定）：任务执行期间文件被截断
   * （aborted-truncated → 下轮判截断调度整建）/ 读侧超扫描上界（aborted-oversize →
   * 下轮走 oversize 跳过核对门）。活实例核对同整建任务（布防/换实例 → 作废）。
   */
  private async runAsyncResumeTask(
    sessionId: string,
    cache: RecordEntriesCache,
    meta: QuerySessionRef,
    budgetBytes: number,
  ): Promise<void> {
    const startedAt = Date.now()
    const activeAtSchedule = cache.projection
    const startOffset = cache.projectionEntryOffset
    try {
      const entries: unknown[] = []
      let nextOffset = startOffset ?? 0
      let aborted: 'truncated' | 'oversize' | null = null
      for await (const scan of scanRecordFamilyInSegments(meta.filePath, nextOffset, budgetBytes)) {
        if (scan === null) { aborted = 'oversize'; break }
        for (const entry of scan.entries) entries.push(entry)
        nextOffset = scan.nextOffset
        if (scan.truncated) { aborted = 'truncated'; break }
        if (!scan.hasMore) break
      }
      if (aborted !== null) {
        logger.info('[session-records] async projection resume aborted (source shape changed during read; next reconcile re-judges)', {
          sessionId, kind: 'oversize-increment', aborted, file: meta.filePath,
        })
        return
      }
      if (this.recordEntriesCaches.get(sessionId) !== cache || cache.projection !== activeAtSchedule || cache.projectionEntryOffset !== startOffset) {
        logger.info('[session-records] async projection resume discarded (cache identity changed during read)', { sessionId, kind: 'oversize-increment' })
        return
      }
      const projection = cache.projection
      if (projection === null) return
      projection.applyEntryBatch(entries)
      cache.projectionEntryOffset = nextOffset
      // [U5 plan 冷路径归一 D6] 异步续读批的 plan 派生（增量语义，同预算内续读分支——
      // 快照应答窗口内落盘的 plan entry 在本点收敛进 cache.planState，无第二读法）
      mergePlanState(cache, scanPlanStateEntries(entries), false)
      projection.reconcileEventSources()
      this.syncCacheFromProjection(cache, projection)
      if (!this.deps.hasSession(sessionId)) return // 已销毁：fold 已应用但不 publish（与 entry 路径同一检查）
      this.publishRecordChanges(cache, sessionId, 'async-reconcile')
      logger.info('[session-records] async projection resume completed (atomic batch apply)', {
        sessionId,
        kind: 'oversize-increment',
        convergeMs: Date.now() - startedAt,
        entryOffset: nextOffset,
      })
    } catch (e) {
      this.warnAsyncReconcileFailed(sessionId, 'oversize-increment', meta.filePath, e)
    }
  }

  /**
   * [U3 D3/V6/RL6] 异步读入失败显形（一条 warn，含文件与恢复指引语义）：零重试
   * 定时器（ADR-0122 事实驱动）——游标不动、快照保留，恢复路径 = 下一次查询的
   * size/游标核对重新调度读入（收敛由事实触发，不由时间触发）。
   */
  private warnAsyncReconcileFailed(sessionId: string, kind: AsyncReconcileKind, filePath: string, e: unknown): void {
    logger.warn(
      '[session-records] async projection reconcile failed — snapshot retained, no retry timer registered; recovery: the next query re-runs the size/offset reconcile on this file and reschedules the read',
      { sessionId, kind, file: filePath, error: toErrorMessage(e) },
    )
  }

  /**
   * [降级闩死修复 2026-10-02] 降级派生视图升级路径（ensureProjection 早退分支内联调用）：
   * 事件源已接线（任一目录非 undefined）零成本早退；缺席时重扫 meta，可得则补接线
   * （attachEventSources：补目录 + 重跑 attach 冷读——seq 检查去重，entry 批与 fold
   * 状态原位保留）。meta 仍不可得 → 本轮跳过（下次读/写触点再试，不设定时器——
   * 重试由既有读触点驱动）。tailer 时代的「补建 tailer」形态随 event-push-channel
   * 退役：升级语义保留（补源 + 冷读 = 恢复读），换源落点从 tailer 工厂换成目录注入。
   */
  private upgradeProjectionEventSources(sessionId: string, cache: RecordEntriesCache): void {
    const projection = cache.projection
    if (projection === null || projection.hasEventSources()) return
    const meta = this.deps.sessionStore
      .scanSessions({ force: true })
      .find((s) => s.id === sessionId)
    if (meta === undefined) return
    projection.attachEventSources({
      recordsDir: getSubagentRecordsDir(sessionId, getConfigDir()),
      runJournalDir: resolvePiWorkflowRunsDir(sessionId, getConfigDir()),
    })
    this.syncCacheFromProjection(cache, projection)
  }

  /**
   * [event-push-channel] journal 事件推送喂入（event-adapter marker 旁路 →
   * journal-report-router → 本方法）：报告送达该 session 的事件派生视图（同步应用 =
   * 域校验 + seq 缺口判定 + 缺口补读 + fold）→ 派生缓存同步 → 水位发布。
   *
   * 派生视图未就绪（缓存/派生视图未建）→ **就地建派生视图后应用**（D3 顺带发现 5 修复——原形态
   * 丢报等待派生视图创建时的冷读收敛，收敛点全在轮边界，轮内实时事件（round-started 等）
   * 全程到不了订阅方，托盘「进行中」计数停留旧态）。会话 meta 不可得（pi 延迟写入）
   * 时 ensureProjection 落 entry-only 降级派生视图，报告应用失败仍返回 false（不回 ack，
   * 行为与原形态一致）。同步应用（fold 与补读均为同步文件读）= 生效回执（D7）的前提。
   */
  private applyJournalReport(sessionId: string, report: SubagentJournalReport): boolean {
    let cache = this.recordEntriesCaches.get(sessionId)
    if (!cache || cache.projection === null || cache.projection === undefined) {
      cache = this.ensureRecordEntriesCache(sessionId)
      this.ensureProjection(sessionId, cache)
    }
    const projection = cache.projection
    if (projection === null || projection === undefined) return false
    if (!projection.applyJournalReport(report)) return false
    this.syncCacheFromProjection(cache, projection)
    if (!this.deps.hasSession(sessionId)) return true // 已销毁：fold 已应用但不 publish（与 entry 路径同一检查）
    this.publishRecordChanges(cache, sessionId, 'event-projection')
    return true
  }

  /**
   * [W1 / D6] 事件源驱动的发布路径（信号形态不动，驱动源换派生视图变更）：事件喂入
   * → 派生视图重算 → 水位 diff → 按差异发布。与 entry 批路径（applyRecordEntries 统一
   * 发布）共用同一 publishRecordChanges 与送达水位，发布门单点。
   */
  private onEventProjectionChange(sessionId: string): void {
    const cache = this.recordEntriesCaches.get(sessionId)
    if (!cache || cache.projection === null) return
    this.syncCacheFromProjection(cache, cache.projection)
    if (!this.deps.hasSession(sessionId)) return // 已销毁：不 publish（与 entry 路径同一检查）
    this.publishRecordChanges(cache, sessionId, 'event-projection')
  }

  /** 派生缓存 ← 派生视图合并快照（cache.subagents/workflows 的数据写路径唯一 = 派生视图重算）。 */
  private syncCacheFromProjection(cache: RecordEntriesCache, projection: SessionEventProjection): void {
    cache.subagents = new Map(projection.subagents)
    cache.workflows = new Map(projection.workflows)
  }

  /**
   * W18：get_entries 拉取编排（cursor 三路径见 RecordEntriesCache 注释）。
   *
   * 拉取 → scanSubagentEntries / scanWorkflowEntries（与冷启动同一份派生代码）→ merge
   * 派生 Map → 发布门 = 送达水位（[reload-closeout D2] session.subagents 全量帧 /
   * session.workflowUpdate 增量信号 / session.planState 全量帧，水位 diff 差异集构造）。
   * 失败语义：Entry not found → 丢 cursor 就地重试一次全量自愈（两轮上限，防坏 pi 反复全量）；
   * 其他 RPC 错误 → warn 后保留 cursor（下次失效重试仍走增量），不发布（快照未变）。
   *
   * [pull-push W0] trigger 参数标注本轮触发路径（invalidate / reconcile-settled），随发布观测
   * 事件落日志（S5 排障口径「哪条路径补的帧」）；成功完成
   * 一轮后清 awaitingFirstPull（首次拉取未决解除，对账域判定回归内容域）。
   */
  private async refreshRecordEntries(sessionId: string, trigger: RecordRefreshTrigger): Promise<void> {
    const cache = this.recordEntriesCaches.get(sessionId)
    if (!cache) return
    if (cache.inflight) return cache.inflight // 并发失效共享一次拉取
    const run = async (): Promise<void> => {
      const startedAt = Date.now()
      try {
        const client = this.deps.pm.getClient(sessionId)
        if (!client) {
          // [pull-push W0] 断点显形：pi client 不可得（spawn 窗口 / 已死未清理）此前
          // 静默 return 零日志。awaitingFirstPull 保持置位——agent_settled 路径会持续重试。
          logger.warn('[session-records] refresh skipped: pi client unavailable (round not executed, awaiting reconcile retry)', {
            sessionId,
            trigger,
          })
          return // session 已死：缓存冻结（onSessionDisposed 会清），冷启动走磁盘路径
        }
        // 两轮：第 1 轮按 cursor 增量；Entry not found 丢 cursor 后第 2 轮全量自愈
        const MAX_REFRESH_ROUNDS = 2
        for (let round = 0; round < MAX_REFRESH_ROUNDS; round++) {
          let fetched: { entries: unknown[]; leafId: string | undefined; fullRebuild: boolean }
          try {
            fetched = await this.fetchRecordEntriesRound(client, cache)
          } catch (e) {
            if (cache.cursor !== null && isEntryNotFoundError(e)) {
              // 游标失效自愈：since 指向的 entry 不在 pi 当前集合 → 丢 cursor 全量重新拉取重建
              console.warn(`[session-service] record entries incremental Entry-not-found for ${sessionId}, dropping cursor and full rebuild`)
              cache.cursor = null
              continue
            }
            // 其他错误（超时 / pi 内部错误）：不发布（快照未变），cursor 保留，下次失效重试仍走增量
            console.warn(`[session-service] refresh record entries via getEntries failed for ${sessionId}: ${toErrorMessage(e)}`)
            return
          }
          this.applyRecordEntries(cache, fetched.entries, sessionId, fetched.fullRebuild, fetched.leafId, trigger, startedAt)
          if (fetched.leafId !== undefined) cache.cursor = fetched.leafId
          // [message-revoke U6d] 撤回失效在途命中：本轮是失效前捕获的增量轮（cursor 已被
          // 上方回写复活）——作废本轮结果，重跑全量（flag 在全量轮入口清除；两轮上限恰好
          // 覆盖「一轮增量竞态 + 一轮全量兑现」）
          if (cache.forceFullRebuild) continue
          // [pull-push W0] 首次拉取未决解除（拉取 + merge + 发布判定已完成一轮；发布与否随
          // 水位 diff——零帧轮同样解除，缓存路径健康即为目标状态）。
          // 发布观测统一在发布路径（publishRecordChanges：每次发布一行，含 workflowFolds
          // 证据与透传 trigger）——本拉取路径不再重复打点（W0 曾双写，一轮两行归因互相稀释）。
          cache.awaitingFirstPull = false
          return
        }
      } finally {
        // [reload-closeout D2 实施期门①] 单轮红绿线观测：fetch→merge→publish 全程计时
        // （u0 基线 15ms），超线 warn = 重审触发线信号（单轮耗时阈值重审依据）。
        const elapsedMs = Date.now() - startedAt
        if (elapsedMs > RECORD_RECONCILE_ROUND_BUDGET_MS) {
          console.warn(`[session-service] record refresh round took ${elapsedMs}ms for ${sessionId} (budget ${RECORD_RECONCILE_ROUND_BUDGET_MS}ms) — profiling red line exceeded, recalibration trigger`)
        }
      }
    }
    cache.inflight = run().finally(() => { cache.inflight = null })
    return cache.inflight
  }

  // 记录条目对账为事件边沿单路径（agent_settled 触发 reconcileRecordEntries，无定时扫描）；
  // settled 路径丢失时条目滞留至下一事件边沿。

  /**
   * W18：单轮 get_entries 拉取——按 cursor 有无分流增量/全量（fullRebuild 随返回值上浮，
   * 供 plan 收敛语义分流，见 mergePlanState）。
   * [message-revoke U6d] 增量门加 forceFullRebuild：撤回失效置位期间强制走全量（丢 cursor
   * 的失效语义不被在途增量通道绕过）；全量轮入口清位（失效已兑现，后续轮次恢复增量）。
   * 全量重建时 Map 族派生缓存整体重置（纯派生语义——全量扫描结果就是新基线）；plan 基线
   * **不**在此复位：「重建前基线」正是 entry 被外部清空时收敛发布的 diff 依据，复位会把
   * 基线抹成 null 使收敛分支失去触发条件，语义由 mergePlanState 的 isFullRebuild 分支承接。
   *
   * 响应收窄（u-s4 EntriesSinceResult 同款先例）：entries 零字段消费——整体透传
   * scanSubagentEntries / scanWorkflowEntries（unknown[] 形参）。
   */
  private async fetchRecordEntriesRound(
    client: IPiEngine,
    cache: RecordEntriesCache,
  ): Promise<{ entries: unknown[]; leafId: string | undefined; fullRebuild: boolean }> {
    if (cache.cursor !== null && !cache.forceFullRebuild) {
      const inc = await client.getEntries(cache.cursor) as EntriesSinceResult
      return { entries: inc.data?.entries ?? [], leafId: inc.data?.leafId ?? undefined, fullRebuild: false }
    }
    cache.forceFullRebuild = false
    const full = await client.getEntries() as EntriesSinceResult
    // [W1 / D6] 全量基线重置移驻派生视图（applyEntryBatch fullRebuild：entry 源两代
    // 整体重置；事件源不动——事实源不随 entry 游标自愈重置）
    return { entries: full.data?.entries ?? [], leafId: full.data?.leafId ?? undefined, fullRebuild: true }
  }

  /**
   * 扫描结果 merge 入派生缓存 + 水位发布。
   *
   * [reload-closeout D2] 发布门基线 = 送达水位（已发布快照），非 merge 变化信号——补发
   * 主形态（fetch 空增量、merge 信号恒空）下沿用 merge 信号则无帧可发，恰好复刻 v1 缺陷。
   * merge 只写派生缓存（数据写路径唯一）；检查/发布门处丢帧 = 水位滞留 → 对账路径补发。
   *
   * - subagents：派生快照 vs 已发布快照逐 record 比对（subagentRecordEquals），差异 →
   *   publish session.subagents 全量帧（payload = 派生缓存快照数组）。
   * - workflows：按水位差异 run 构造 session.workflowUpdate 增量信号（新 run / status /
   *   reason / 步骤数 / [W0 / D4] 终态计数任一变化一条）——发布序 = 派生 Map 迭代序
   *   （新 run 与扫描序一致）。
   * - plan（D1④）：单例状态（最后一条 plan-state entry 派生）与已发布 View 比对
   *   （planStateEquals），差异 publish session.planState 全量帧（shared 协议
   *   `{ sessionId, planState }`）；派生 null 的全量/增量收敛语义在 mergePlanState
   *   （增量批保持基线；全量重建基线非 null 且全集无 plan entry → 归 null 收敛发布，
   *   由水位的 null ↔ View 差异自然触发）。
   */
  private applyRecordEntries(
    cache: RecordEntriesCache,
    entries: unknown[],
    sessionId: string,
    isFullRebuild: boolean,
    leafId?: string,
    trigger: RecordRefreshTrigger = 'invalidate',
    roundStartedAt?: number,
  ): string[] {
    // [W1 / D6] entry 批换派生视图入口：v1 快照扫描 + v2 条目分类 + 事件 fold 双源
    // 单点合并（事件源胜出仲裁）全在派生视图内完成；步骤视图合并的输入源也从本处的
    // 两缓存喂入退役（派生视图合并快照内跑 mergeWorkflowStepRecords——W0 输入换源）。
    // 已销毁 session 也完成派生视图 merge，只拦发布（D3 登记卫生债，水位机制下无害：
    // publish 未发生 → 水位滞留 → session 恢复后下轮触发补发）。
    // [pull-push W0] plan 家族不进派生视图（单例状态直扫直并，见下方 mergePlanState）；
    // 返回本轮实际发布的帧类型序列（观测事件域键载荷，空数组 = 零帧轮）。
    const projection = this.ensureProjection(sessionId, cache)
    projection.applyEntryBatch(entries, { fullRebuild: isFullRebuild })
    this.syncCacheFromProjection(cache, projection)
    // [message-revoke U6d] G2 二分在此落点：plan 路径（随树）仅全量重建传 leafId 活跃路径
    // 裁剪（scanPlanStateEntries 第二参——被撤子树的 plan-state entry 不进派生态）；
    // subagent/workflow 路径（照实）刻意不裁——run 真实执行过，派生视图语义天然保持照实保留。
    // 增量轮（isFullRebuild=false）不传 leafId：delta 是活跃路径后缀切片，统一裁剪
    // 会在窗口越界误裁（U6a 调用点契约同款）。
    mergePlanState(cache, scanPlanStateEntries(entries, isFullRebuild ? leafId : undefined), isFullRebuild)

    if (!this.deps.hasSession(sessionId)) return [] // session 已销毁：不 publish（防 bus 重建已 clearSession 的 entry）
    return this.publishRecordChanges(cache, sessionId, trigger, roundStartedAt)
  }

  /**
   * [reload-closeout D2] merge 完成后的水位发布。**补发帧构造来源 = 水位 diff 差异集**
   * （subagents/planState 整帧重发；workflowUpdate 按差异 run 构造信号）；帧形态与发布
   * 顺序（subagents → workflowUpdate → planState）与水位门前逐一等价。
   *
   * 水位推进 = bus 非 null + publish 调用完成即推进（hasSession 检查在调用方；publish
   * 三条内部失败路径——序列化失败/出站检查 drop/ws.send 被吞——均不向调用方抛错，断连
   * 时消息被丢弃仍照样完成调用，u0 校准维持「调用完成即推进」，不因 bus 内部跳下移）。bus 未注入
   * → publish 短路且水位滞留（真实可观测的滞留形态），等对账路径补发。
   *
   * [pull-push W0] 返回本轮实际发布的帧类型序列（观测事件的域键载荷；空数组 = 零帧轮，
   * 调用方不落观测日志）。bus 未注入短路时 warn 显形（此前静默 return 零日志——R11
   * 排障盲点：水位滞留无痕）。
   */
  private publishRecordChanges(
    cache: RecordEntriesCache,
    sessionId: string,
    source: RecordPublishSource,
    roundStartedAt?: number,
  ): string[] {
    const bus = this.deps.getMessageBus()
    if (!bus) {
      logger.warn('[session-records] publish skipped: message bus not injected (watermark retained, reconcile leg will re-publish)', { sessionId })
      return []
    }
    const frames: string[] = []
    this.publishSubagentsFrameIfChanged(bus, cache, sessionId, frames)
    const workflowSignalRunIds = this.publishWorkflowUpdateFrames(bus, cache, sessionId, frames)
    this.publishPlanStateFrameIfChanged(bus, cache, sessionId, frames)

    // E 程序 N1（摘要投影 G1）：subagent/workflow 计数边沿与帧同拍——发布完成后
    // 立即回调（UR-3 置零：计数读口与 session.subagents / session.workflowUpdate 帧同
    // 一派生视图实例，无窗口）。publisher 内部逐字段 diff，无变化零帧。
    if (frames.includes('session.subagents') || frames.includes('session.workflowUpdate')) {
      this.deps.notifyCountsChanged?.(sessionId)
    }

    this.logRecordFramesPublished(cache, sessionId, source, frames, roundStartedAt, workflowSignalRunIds)
    return frames
  }

  /**
   * subagents 帧水位发布（与 publishedSubagents diff，无变化零帧）。帧构造、水位推进
   * 语义原样保持——实现体自 publishRecordChanges 原文搬移，出处注释随代码保留。
   */
  private publishSubagentsFrameIfChanged(
    bus: IMessageBus,
    cache: RecordEntriesCache,
    sessionId: string,
    frames: string[],
  ): void {
    if (!subagentsDifferFromPublished(cache.subagents, cache.publishedSubagents)) return
    // [U3 / D12] 发布链死扫描与无效定位锚构造已删（本帧原有一轮 sessionStore 全目录
    // 重扫 + SessionMetaRef 锚构造）——产物在 model-override-query 侧已无消费方
    // （getRecordOverride 第三参形参下划线忽略、getRunOverride 形参已删，注释明言
    // 反推链已消失）。删除后每次发布省一轮全目录扫描；覆盖查询的定位锚语义保留在
    // 查询路径（getSubagents/getWorkflows 的 target 透传，非本帧）。
    // [合并裁决] theirs 在本帧构造 resolveQuerySessionRef 锚透传的形态不并入：合并后
    // 发布体 enhanceSubagentDetails 调用（下方）不传 resolved、覆盖查询实现侧已忽略
    // 该参——锚在此处解析后无消费点（unused variable），取 dev 线删除形态。
    bus.publish(sessionId, {
      type: 'session.subagents',
      // 详情载荷增强（覆盖状态 + 最近生效值）在帧构造点施放——派生缓存（cache.subagents）
      // 保持纯派生视图产物，增强不回写缓存、不参与水位 diff（覆盖写入的 runtime 感知走
      // record 事件流 → 派生视图变化 → 水位 diff → 本帧构造时读最新值的时序）。
      // [U1-lite D10] 推送帧携带 additive「批进行中」标志（判据与 getSubagents 同源：
      // 在途 entry 拉取轮或投影批加载窗口）。批末补发点投影批标志已闭（endBatch 先清
      // 标志再补发），本帧值实际由在途轮显形。呈现半边（消费方对无旧数据会话据 true
      // 显示骨架屏、不把部分数据当全量照显）归后续波次（u-m2/SC9）接线，本模块只交
      // 机制半边。
      payload: {
        sessionId,
        subagents: this.enhanceSubagentDetails(sessionId, Array.from(cache.subagents.values())),
        batchInProgress: cache.inflight !== null || (cache.projection?.isBatchLoading() ?? false),
      },
    })
    cache.publishedSubagents = new Map(cache.subagents) // publish 完成即推进（镜像当前派生 id 集）
    frames.push('session.subagents')
  }

  /**
   * workflowUpdate 信号帧水位发布（发射前可读性门 + 逐信号 publish；无变化零帧）。
   * 返回信号涉及 run 的 runId 序列（观测载荷，与发布同轮采集）。
   */
  private publishWorkflowUpdateFrames(
    bus: IMessageBus,
    cache: RecordEntriesCache,
    sessionId: string,
    frames: string[],
  ): string[] {
    // [待裁决项 5 根治 2026-10-04] 发射前可读性门：信号构造源与读路径同一派生视图实例，
    // 现行调用图下结构性可读、常态零拦截——它是发射点的显式不变量（未来信号源与读源
    // 解耦时在此拦截，替代消费侧时间兜底）。不可读 run 不进本轮发布 = 推迟到下一轮触发。
    const workflowSignals = filterReadableWorkflowSignals(
      workflowSignalsAgainstPublished(cache.workflows, cache.publishedWorkflows),
      cache.projection?.workflows ?? null,
    )
    const workflowSignalRunIds = workflowSignals.map((s) => s.runId)
    for (const update of workflowSignals) {
      bus.publish(sessionId, {
        type: 'session.workflowUpdate',
        payload: { sessionId, update },
      })
    }
    if (workflowSignals.length > 0) {
      cache.publishedWorkflows = projectPublishedWorkflowStates(cache.workflows)
      frames.push('session.workflowUpdate')
    }
    return workflowSignalRunIds
  }

  /** planState 帧水位发布（与 publishedPlanState diff，无变化零帧）。 */
  private publishPlanStateFrameIfChanged(
    bus: IMessageBus,
    cache: RecordEntriesCache,
    sessionId: string,
    frames: string[],
  ): void {
    if (!planStateDiffersFromPublished(cache.planState, cache.publishedPlanState)) return
    bus.publish(sessionId, {
      type: 'session.planState',
      payload: { sessionId, planState: cache.planState ?? INACTIVE_PLAN_STATE_VIEW },
    })
    cache.publishedPlanState = cache.planState
    frames.push('session.planState')
  }

  /**
   * [可观测性 2026-10-02] 发布观测：水位门后有帧才落一行（稳态零帧零日志）。
   * trigger = 发布归因；elapsedMs = entry 轮耗时（事件派生视图路径缺省）；
   * workflowFolds = workflowUpdate 信号涉及 run 的 fold 证据（缺席/停帧在观测范围
   * 直接分形，空窗类事故一步定位）。
   */
  private logRecordFramesPublished(
    cache: RecordEntriesCache,
    sessionId: string,
    source: RecordPublishSource,
    frames: readonly string[],
    roundStartedAt: number | undefined,
    workflowSignalRunIds: readonly string[],
  ): void {
    if (frames.length === 0) return
    logger.info('[session-records] record frames published', {
      sessionId,
      trigger: source,
      frames: [...frames],
      ...(roundStartedAt !== undefined ? { elapsedMs: Date.now() - roundStartedAt } : {}),
      ...(workflowSignalRunIds.length > 0
        ? { workflowFolds: this.workflowFoldEvidence(cache, workflowSignalRunIds) }
        : {}),
    })
  }

  /**
   * workflowUpdate 信号涉及 run 的 fold 证据快照（runFolds 逐 run 读取，纯观测零分支）。
   * 证据语义：fold 'absent' = 派生视图从未读到该 run 的 journal；lastSeq/lifecycle 落后于
   * 磁盘 = 喂入停帧/滞后——「详情空窗」类事故据此一步区分「没读到」与「读到没发/发了没到」。
   */
  private workflowFoldEvidence(cache: RecordEntriesCache, runIds: readonly string[]): Record<string, WorkflowFoldEvidenceView> {
    const folds = cache.projection?.sources.runFolds
    const evidence: Record<string, WorkflowFoldEvidenceView> = {}
    for (const runId of runIds) {
      const fold = folds?.get(runId)
      evidence[runId] =
        fold === undefined
          ? { fold: 'absent' }
          : {
            fold: 'present',
            // [B11①] 判据换 workflow2 聚合字段（共享 reduce 产物；语义同构映射）
            lastSeq: fold.seq,
            lifecycle: fold.lifecycle,
            asks: fold.steps.size,
            phases: fold.phaseOccurrences.length,
            runSettled: fold.settlement !== undefined,
          }
    }
    return evidence
  }

  /**
   * [RT-4#8] oversize 降级每会话首见 warn：面板 retry / 切回反复拉取不刷屏（骨架
   * extractWithPrecheck 的 warn 逐调用一条，此处收敛为每会话 + 每类别一次）。类别并集
   * key（`sid:kind`）字符串量级 = 会话数 × 2，进程生命周期内无清理必要（非派生缓存）。
   */
  private readonly oversizeWarned = new Set<string>()

  /**
   * [enhanceSubagentDetails 拆分] 单 record 增强（目标值一次展开；键不冲突，
   * 与原「override 先套、recent 再套」的顺序叠加产物逐字段等价）。override/recent
   * 任一缺席不造键；chatCapable 恒造键（引擎续聊能力派生位，GUI composer 可见性
   * 消费——恒在场使 renderer 读侧免 undefined 双义：缺字段 = 未刷新的旧帧，false =
   * 引擎声明不支持，两者语义不同必须可区分）。
   */
  private enhanceOneSubagentRecord(
    sessionId: string,
    query: SessionRecordsDeps['modelOverrideQuery'],
    record: SubagentRecord,
    resolved?: SessionMetaRef,
  ): SubagentRecord {
    const override = recordModelOverride(sessionId, query, record, resolved)
    const recent = recordRecentEffectiveModel(record)
    ensureEngineRegistryForProjection()
    const chatCapable = engineConversationCapable(extractRecordEngine(record))
    return {
      ...record,
      ...(override !== undefined ? { modelOverride: override } : {}),
      ...(recent !== undefined ? { recentEffectiveModel: recent } : {}),
      chatCapable,
    }
  }

  /**
   * subagent 详情载荷增强（subagent-model-switch §9 transport 行，U1 详情载荷透传）：
   * ① 覆盖状态（modelOverride）——modelOverrideQuery 查询，无覆盖不造键（判据见
   *    recordModelOverride）；
   * ② 最近生效值（recentEffectiveModel）——仅 pi 引擎成员派生（判据见
   *    recordRecentEffectiveModel）。
   *
   * 出口 = session.subagents 两通道（getSubagents 读 RPC + publishRecordChanges live
   * 全量帧）——renderer store 分区是整帧替换语义，单通道增强会被另一通道的无增强帧
   * 冲掉，故两出口统一过本函数。同步实现（尾块文件读 + 同步查询），满足 live 发布
   * 路径的同步约束。无增强项时返回原数组引用（零拷贝快路径）。
   *
   * current 恒从原始 records[i] 出发（enhanced 的惰性 slice 只覆盖到首个命中索引
   * 之前，enhanced[i] 在本轮写入前必为空洞——曾读它当基值，命中项之后的 record
   * 被原样写 undefined / 展开丢光原字段）。同款「惰性 slice + 全索引写」模式在
   * workflow-record-projection.ts projectSubagentModelDetailIntoRuns 有第二处实装
   * （dmg-r2-1 修复同型丢 run），两处注释互引防第三份手写副本。
   *
   * resolved = 调用方一次解析的 session 定位锚（SessionMetaRef）：逐 record 的覆盖
   * 查询共用同一锚（传入则跳过查询内 scanSessions 全目录扫描），N 条详情载荷组装
   * 场景整帧只扫一次（缺省 undefined = 各查询自扫，现行为不变）。
   */
  private enhanceSubagentDetails(
    sessionId: string,
    records: SubagentRecord[],
    resolved?: SessionMetaRef,
  ): SubagentRecord[] {
    const query = this.deps.modelOverrideQuery
    let enhanced: SubagentRecord[] | null = null
    for (let i = 0; i < records.length; i++) {
      const enhancedRecord = this.enhanceOneSubagentRecord(sessionId, query, records[i]!, resolved)
      // 引用相等 = 本条无增强项；仅「惰性数组未建立」时可跳过（零拷贝快路径）——
      // enhanced 建立后每个后续索引（含未命中项）必须显式写回，跳过 = dmg-r2-1 同型
      // 丢 record（首命中项之后的索引从返回列表丢失）。
      if (enhancedRecord === records[i] && enhanced === null) continue
      if (enhanced === null) enhanced = records.slice(0, i) as SubagentRecord[]
      enhanced[i] = enhancedRecord
    }
    return enhanced ?? records
  }

  private warnOversizeOnce(sessionId: string, kind: 'subagents' | 'workflows' | 'plan'): void {
    const key = `${sessionId}:${kind}`
    if (this.oversizeWarned.has(key)) return
    this.oversizeWarned.add(key)
    // [U5 plan 冷路径归一 D6] plan 分形文案：plan 是单 View 非列表（降级形态 = inactive
    // view，与列表族的「空列表 + oversize 标志」不同构，warn 可观测性由本行承担）
    if (kind === 'plan') {
      console.warn(
        `[session-service] plan state unavailable: session file exceeds read precheck threshold (sid=${sessionId}) —` +
        ` getPlanState returns inactive view; panel shows default (inactive) plan state`,
      )
      return
    }
    console.warn(
      `[session-service] ${kind} list unavailable: session file exceeds read precheck threshold (sid=${sessionId}) —` +
      ` list RPC returns empty with oversize flag; panel shows degraded hint`,
    )
  }

  /**
   * [U2 路径解析单点直查 D5] 查询路径（getSubagents/getWorkflows/getPlanState/
   * getMessageCount/resolveWorkflowRecordPath）的会话定位单点——scanSessions({force:true})
   * 全目录扫描与七项元数据全提取从查询路径退役（G4/SI6），三级解析：
   *
   * 1. 本实例登记表命中 → 单文件直查校验（statSync 隐含在 header 读内 + header 惰性读
   *    只读首行核对 id）——文件被归档/移动（读失败）或同路径换 id（外部替换）时删条目
   *    落下一级（不静默返回 found=false，回退路径兜底）；
   * 2. sessionMetaCache 按 id 反查（零 IO 内存遍历；缓存条目由列表构建消费方的扫描
   *    管线填充）→ 同款 header 校验后登记；
   * 3. scanSessions({force:true}) 回退——唯一保留 force 的消费形态（正确性兜底：刚
   *    落盘会话在目录 TTL 窗口内必须解析到，D5「不采用」段明言路径解析正确性依赖
   *    force 旁路）；命中即登记（扫描管线产物 header 刚提取过，不重复校验），miss =
   *    found=false 正当语义（会话不存在 / 延迟落盘窗口，回退已尽力）。
   *
   * 稳态成本 = 内存查表 + 至多一次单文件首行读，与会话总数解耦；列表构建消费方
   * （侧栏）的扫描管线不受影响（force 语义只从查询路径退役，扫描层自身不变——
   * U2 验收条款②）。
   */
  private resolveQuerySessionRef(sessionId: string): QuerySessionRef | undefined {
    const registered = this.querySessionRefs.get(sessionId)
    if (registered?.filePath !== undefined) {
      const header = parseSessionHeader(registered.filePath)
      if (header !== null && header.id === sessionId) {
        return { filePath: registered.filePath, cwd: header.cwd }
      }
      // 登记 stale（归档/移动/同路径换 id）：删除后走回退，不自愈复活
      this.querySessionRefs.delete(sessionId)
    }
    const cachedFilePath = findCachedSessionFileById(sessionId)
    if (cachedFilePath !== undefined) {
      const header = parseSessionHeader(cachedFilePath)
      if (header !== null && header.id === sessionId) {
        const ref: QuerySessionRef = { filePath: cachedFilePath, cwd: header.cwd }
        this.querySessionRefs.set(sessionId, ref)
        return ref
      }
    }
    // 回退：force 扫描（正确性兜底；命中登记供下轮直查，miss = found=false 正当）
    const scanned = this.deps.sessionStore
      .scanSessions({ force: true })
      .find((s) => s.id === sessionId)
    if (scanned === undefined) return undefined
    const ref: QuerySessionRef = { filePath: scanned.filePath, cwd: scanned.cwd }
    this.querySessionRefs.set(sessionId, ref)
    return ref
  }

  /**
   * E 程序 G1/N1：后台工作运行计数（内存派生视图只读快照，与 session.subagents /
   * session.workflowUpdate 帧同源同判据——isSubagentRecordRunning /
   * isWorkflowRecordRunning）。无缓存条目（未激活/已销毁）= 全零。供
   * SessionSummaryPublisher 的 summary 投影读，不触发扫描不拉取。
   */
  getRunningCounts(sessionId: string): { runningSubagents: number; runningWorkflows: number } {
    const cache = this.recordEntriesCaches.get(sessionId)
    if (!cache) return { runningSubagents: 0, runningWorkflows: 0 }
    let runningSubagents = 0
    for (const r of cache.subagents.values()) if (isSubagentRecordRunning(r)) runningSubagents++
    let runningWorkflows = 0
    for (const w of cache.workflows.values()) if (isWorkflowRecordRunning(w)) runningWorkflows++
    return { runningSubagents, runningWorkflows }
  }

  async getSubagents(sessionId: string): Promise<OversizeAwareResult<SubagentRecord>> {
    // 找主 session 文件路径（[U2 D5] 查询定位走直查单点，扫描仅 miss 回退）。
    const target = this.resolveQuerySessionRef(sessionId)
    // [待裁决项 4] 会话不在册（延迟落盘窗口 / 扫描竞态）→ found=false 显式分形，
    // 不再与「会话存在但真空列表」共用同一空返回（renderer 据此保留分区）。
    if (!target) return { records: [], oversize: false, found: false, batchInProgress: false }
    // [W1 / D6] 读请求只读内存派生视图；oversize（>32MB = v1 巨文件时代会话）走旧格式
    // 惰性兼容读路径（32MB 预检语义退役至此专属——extractor 预检在该路径降级空列表
    // + oversize 标志 + warn，[RT-4#8] 语义原样保留）。
    if (isSessionFileOversize(target.filePath)) {
      const { records, oversize } = extractSubagentsFromSessionFile(target.filePath)
      if (oversize) this.warnOversizeOnce(sessionId, 'subagents')
      // 详情载荷增强与派生视图分支同构（分叉态重载消费不因巨文件降级缺字段）。
      // resolved 透传：target 已在手，覆盖查询不再二次全目录扫描。
      // oversize 兼容读路径是同步整文件提取，无批概念，batchInProgress 恒 false。
      return {
        records: this.enhanceSubagentDetails(
          sessionId,
          records,
          { cwd: target.cwd, filePath: target.filePath },
        ),
        oversize,
        found: true,
        batchInProgress: false,
      }
    }
    const cache = this.ensureRecordEntriesCache(sessionId)
    // target 透传 = 查询核对素材（[U1 续读化] size/游标核对，见 ensureProjection 注释）
    const projection = this.ensureProjection(sessionId, cache, target)
    // [U1-lite D10] 批进行中 = 投影批加载窗口或 entry 拉取轮在途（后者是异步窗口，
    // 查询可在 await 间隙到达拿到部分数据——SC9 骨架屏判据的数据源）。
    const batchInProgress = cache.inflight !== null || projection.isBatchLoading()
    return {
      records: this.enhanceSubagentDetails(
        sessionId,
        Array.from(projection.subagents.values()),
        { cwd: target.cwd, filePath: target.filePath },
      ),
      oversize: false,
      found: true,
      batchInProgress,
    }
  }

  /**
   * subagent 对话流历史（record.sessionFile 直读）。
   *
   * u4b（D5①）：底座 getHistoryFromFilePath 对超 READ_PRECHECK_MAX_BYTES（32MB）的
   * 巨型 subagent JSONL（高发源）走逆序分块读最近预算窗口 + truncated 标记（不拒绝）。
   */
  async getSubagentHistory(sessionId: string, subagentId: string): Promise<HistoryFileReadResult> {
    // 先从主 session 提取 subagent 列表，找到 sessionFile 路径
    // （[RT-4#8] getSubagents 返回结构化结果，此处解构 records；oversize 时 records 恒空
    // → find 落空 → 空历史返回，行为与改动前一致）
    const { records: subagents } = await this.getSubagents(sessionId)
    const record = subagents.find((s) => s.subagentId === subagentId)
    if (!record) return { messages: [], truncated: false }

    // P5 分协议路由：非 pi 引擎（record.engine 字段路由，缺省 pi）走 extractor 的
    // 三级降级读取链（①引擎原生 reader ②事件流 ③outcome-only）。pi 的现有直读链
    // 零变化（A1 守护）
    const engine = extractRecordEngine(record)
    if (engine !== DEFAULT_SUBAGENT_ENGINE) {
      return { messages: await readEngineSubagentHistory(record, getDataDir()), truncated: false }
    }

    if (!record.sessionFile) return { messages: [], truncated: false }

    // 路径穿越校验：sessionFile 必须严格落在 session 存储树（<dataDir>/ext-sessions/，
    // session-store-paths 单源公式）下。record.sessionFile 由 subagent-extractor 从 JSONL
    // 文本提取，不可信——攻击者构造的 session JSONL 可塞入任意路径（如 /etc/passwd），
    // 不校验直接读会泄露任意文件内容。守卫锚随 [session-store-layout-inversion] 布局反转
    // 迁移：子代理会话 jsonl 现行落点 = <ext-sessions>/<rootSid>/subagents/sessions/*.jsonl，
    // 旧 <dataDir>/agent/ 锚对新布局恒拒（执行记录结构性恒空缺陷根因）；锚 ext-sessions
    // 树根对树内全部分区形态放行，树外路径照拒（穿越防线语义不变）。
    if (!isStrictlyUnder(getSessionStoreDir(getDataDir()), record.sessionFile)) return { messages: [], truncated: false }

    // 直读 subagent JSONL，复用 getHistoryFromFilePath 转换链路（parseJsonl + filter + convertHistory）。
    // subagent JSONL 格式与主 session 一致（pi SessionManager._persist 写入）。
    return getHistoryFromFilePath(record.sessionFile, this.deps.sessionStore)
  }

  /**
   * [U7] 子代理引擎配置视图：engines.json（extension 权威写入的动态引擎列表）+
   * config.json defaultEngine/engineDefaults（extension ModelConfigService 读同一文件）。
   * 纯磁盘读取，Settings 冷启动（无活跃 session）也可用。
   *
   * engine-provider-unification D5 扩展：reply 增 engineModels（per-engine 可选模型
   * 清单——目前仅 zcode 有派生源，deriveZcodeEngineModels 双源回落内建：副本存在 →
   * 副本派生；副本缺失 → 回落真实 ~/.zcode/v2/provider_config.json）与 engineDefaults
   *（per-engine 默认模型偏好）。config.json 读取改经 readGlobalConfig（u5 sanitize
   * 单源——engineDefaults 条目级清洗内建；缺失/坏 JSON 缺省语义与旧手读形态一致：
   * defaultEngine 缺省 'pi'、engineDefaults 缺省空表）。
   *
   * 回退链（[W4] 冷启动回退源单源化，设计 §3.4 派生视图表）：engines.json 缺失/损坏
   * → **runtime 自身三级发现**（discoverEngines 回退，与派发同源）。不保留静态 JSON
   * 兜底（H5 后扩展包 taiji.subagentEngines 声明已废弃）：零命中返回空清单——
   * 静态声明列出的 id 无 bin 可执行，会造成「能选不能跑」，与「不可用引擎不进清单」
   * 派生视图规则冲突；GUI 按既有语义对清单外派发给 engine_not_found + 安装指引。
   */
  async getSubagentEngineConfig(): Promise<SubagentEngineConfigView> {
    const subagentsDir = join(getPiAgentDir(), 'subagents')
    let engines: string[] | undefined
    try {
      const raw = readFileSync(join(subagentsDir, SUBAGENTS_ENGINES_FILENAME), 'utf8')
      const parsed = JSON.parse(raw) as Partial<SubagentEnginesFile>
      if (Array.isArray(parsed.engines) && parsed.engines.every((e) => typeof e === 'string') && parsed.engines.length > 0) {
        engines = parsed.engines
      }
    } catch (e) {
      // 缺失/损坏 → runtime 自身发现回退
      console.warn(`[session-service] read engines.json failed, falling back to runtime discovery: ${toErrorMessage(e)}`)
    }
    if (engines === undefined) {
      engines = this.readDiscoveredEnginesFallback()
    }
    // config.json 经 readGlobalConfig 三态读取（defaultEngine/engineDefaults 同一次读取，
    // sanitize 单源）；absent（无配置文件，首次安装常态）/failed（坏 JSON，readGlobalConfig
    // 侧已落 warn）均取缺省——与旧手读 catch 容错语义一致
    const read = readGlobalConfig(getPiAgentDir())
    const defaultEngine = read.status === 'ok' && read.config.defaultEngine !== undefined
      ? read.config.defaultEngine
      : 'pi'
    const engineDefaults = read.status === 'ok' && read.config.engineDefaults !== undefined
      ? read.config.engineDefaults
      : {}
    // zcode 模型清单：每次调用现派生（拉为主，无缓存）；ZcodeEngineModelEntry 与
    // SubagentEngineModelInfo 字段一致（id/name），结构兼容直传
    const engineModels: Record<string, SubagentEngineModelInfo[]> = {
      zcode: deriveZcodeEngineModels(this.zcodeModelListPaths()),
    }
    return { engines, defaultEngine, engineModels, engineDefaults }
  }

  /**
   * zcode 模型清单派生路径（deps 注入优先，缺省同源拼装）。
   */
  private zcodeModelListPaths(): ZcodeModelListPaths {
    return this.deps.zcodeModelListPaths ?? {
      realProviderConfigPath: join(homedir(), '.zcode', 'v2', 'provider_config.json'),
      syncedCopyPath: join(getDataDir(), ...ZCODE_PI_SYNCED_PROVIDER_CONFIG_SEGMENTS),
      builtinCatalogPath: locateZcodeBuiltinCatalogSync(),
    }
  }

  /**
   * [W4] 冷启动发现回退：runtime 自身三级发现（core 发现器），清单 = 已发现且可执行
   * 的引擎 id（发现即装载进注册表——W8 宿主接线后 runtime 派发同源消费）。失败或
   * 零命中返回空清单（无静态 JSON 兜底，§3.4 派生视图表）。
   */
  private readDiscoveredEnginesFallback(): string[] {
    const discover = this.deps.discoverEngines ?? defaultRuntimeEngineDiscovery
    try {
      return discover()
    } catch (e) {
      console.warn(`[session-service] runtime engine discovery failed, returning empty engine list: ${toErrorMessage(e)}`)
      return []
    }
  }

  /**
   * [U7] 设置全局默认子代理引擎：读改写 config.json（保留其他字段）+ tmp+rename 原子写。
   * engineId 校验：engines.json 清单内才允许（防 GUI 端把未知引擎写进配置）。
   *
   * 🔒 跨进程锁（C-data-09）：config.json 与 agent bash 写（subagent-ext-config skill
   * 指导）、用户手编构成多写方——RMW 全程持 withFileLockSync（lockfile = config.json.lock，
   * 协议对齐 ext-config-rmw ext-config / settings.json 先例）。锁失败 fail-fast
   * 抛错（ELOCKED，预算 1s），经 RPC 错误通路返回 GUI。不取锁的 bash/手编写方作为
   * last-write-wins 残余风险由 data-source-registry.md §6 登记。
   */
  async setSubagentDefaultEngine(engineId: string): Promise<void> {
    const view = await this.getSubagentEngineConfig()
    if (!view.engines.includes(engineId)) {
      throw new Error(`unknown subagent engine '${engineId}' (available: ${view.engines.join(', ')})`)
    }
    const configPath = join(getPiAgentDir(), 'subagents', 'config.json')
    withConfigLock(configPath, () => {
      // 无既有配置 / 坏 JSON / 非对象 → 新建（extension 读侧对缺字段的容忍与 DEFAULT_CONFIG 对齐）
      const conf = readConfigJsonForRmw(configPath)
      if (conf['defaultEngine'] === engineId) return
      conf['defaultEngine'] = engineId
      // subagents 目录无需再建：withFileLockSync 取锁前已兜底 mkdir dirname(configPath)
      // （无锁时代这行 mkdir 承重，引入锁后成为死代码）。原子写单点走 fs-utils.atomicWrite
      // （tmp+rename）；写失败时 .tmp 残留不被清理——与 ext-config-rmw ext-config
      // 先例同款取舍，磁盘孤儿文件无害，不在此另复制一份清理逻辑
      atomicWrite(configPath, JSON.stringify(conf, null, JSON_INDENT), `${process.pid}-${Date.now()}`)
    })
  }

  /**
   * engine-provider-unification D5：设置 per-engine 默认模型偏好（config.json
   * engineDefaults 键，值 = 模型全 ref）。写入前校验 modelRef ∈ 该引擎模型清单
   * （清单派生与 reply 同源同函数——写入时点校验保证当时有效；provider 事后被删/
   * 禁的失效偏好不自动清理（D5 减法裁决），派发第四层显式报错 + 指引重选）。
   *
   * 🔒 同锁 RMW（与 setSubagentDefaultEngine 同款）：config.json.lock 全程持
   * withFileLockSync，既有 engineDefaults 条目经 readGlobalConfig 取 sanitize 后
   * 合法值（u5 sanitizeEngineDefaults 内建——坏条目剔除不连坐），未知字段原样保留。
   * 锁失败 fail-fast（ELOCKED），经 RPC 错误通路返回 GUI。
   */
  async setSubagentEngineDefaultModel(engineId: string, modelRef: string): Promise<void> {
    const view = await this.getSubagentEngineConfig()
    const models = view.engineModels?.[engineId]
    if (models === undefined) {
      throw new Error(
        `engine '${engineId}' has no selectable model list (per-engine default model applies to engines with a model list; ` +
        `recovery: check the engine and provider/model in taiji settings)`,
      )
    }
    if (!models.some((m) => m.id === modelRef)) {
      throw new Error(
        `unknown model '${modelRef}' for engine '${engineId}' (available: ${models.map((m) => m.id).join(', ')}) — ` +
        `recovery: check the provider/model in taiji settings and pick a model from the list`,
      )
    }
    const configPath = join(getPiAgentDir(), 'subagents', 'config.json')
    withConfigLock(configPath, () => {
      // 无既有配置 / 坏 JSON / 非对象 → 新建（与 setSubagentDefaultEngine 同款取舍）
      const conf = readConfigJsonForRmw(configPath)
      // 既有偏好经 readGlobalConfig sanitize 后取用（用户手编脏条目不连坐合法偏好）；
      // 其余字段原样保留（defaultEngine/maxConcurrent/未知键）
      const read = readGlobalConfig(getPiAgentDir())
      const existing = read.status === 'ok' ? read.config.engineDefaults : undefined
      const defaults: Record<string, string> = { ...(existing ?? {}) }
      if (defaults[engineId] === modelRef) return
      defaults[engineId] = modelRef
      conf['engineDefaults'] = defaults
      atomicWrite(configPath, JSON.stringify(conf, null, JSON_INDENT), `${process.pid}-${Date.now()}`)
    })
  }

  /**
   * 获取 session 派生的 workflow 列表。
   *
   * [W1 / D6] 读请求只读内存派生视图（run 骨架经 事件 fold + v2 条目定界——v1 冻结
   * 层已删，见 events-projection.ts 头注登记）；oversize（>32MB = v1 巨文件时代会话）
   * 走旧格式惰性兼容读路径（预检语义专属域，与 getSubagents 同款）。
   */
  async getWorkflows(sessionId: string): Promise<OversizeAwareResult<WorkflowRunRecord>> {
    // [U2 D5] 查询定位走直查单点（与 getSubagents 同理，扫描仅 miss 回退）。
    const target = this.resolveQuerySessionRef(sessionId)
    // [待裁决项 4] found 透传：语义同 getSubagents。
    if (!target) return { records: [], oversize: false, found: false, batchInProgress: false }
    if (isSessionFileOversize(target.filePath)) {
      const { records, oversize } = extractWorkflowsFromSessionFile(target.filePath)
      if (oversize) this.warnOversizeOnce(sessionId, 'workflows')
      // oversize 降级路径不带详情增强（v1 巨文件时代会话，无成员派生源锚；降级语义
      // 与 getSubagents 分支的「兼容读路径照常增强」不同——此处无同 session 成员派生视图
      // 可圈定，保持条目原样）；同步整文件提取无批概念。
      return { records, oversize, found: true, batchInProgress: false }
    }
    const cache = this.ensureRecordEntriesCache(sessionId)
    // target 透传 = 查询核对素材（[U1 续读化] size/游标核对，同 getSubagents，查询是真理通道）
    const projection = this.ensureProjection(sessionId, cache, target)
    // run 详情载荷增强（subagent-model-switch §9 transport 行）：run 级覆盖查询 +
    // 逐成员携带（最近生效值源 = 成员 SubagentRecord 的增强产物——先经
    // enhanceSubagentDetails 取成员派生值，再由 projectSubagentModelDetailIntoRuns
    // 按 (parentRunId, stepIndex) 圈定权威成员分发到 agentCalls；聚合范围不取单一值）。
    // resolved 透传：target 已在手，两处增强链共用同一锚（整帧一次解析，不再逐条自扫）。
    const resolved: SessionMetaRef = { cwd: target.cwd, filePath: target.filePath }
    const workflows = projectSubagentModelDetailIntoRuns(
      sessionId,
      Array.from(projection.workflows.values()),
      this.enhanceSubagentDetails(sessionId, Array.from(projection.subagents.values()), resolved),
      this.deps.modelOverrideQuery,
      resolved,
      translateEngineModelRefToDisplay,
    )
    // [U1-lite D10] 批进行中标志（语义同 getSubagents）。
    const batchInProgress = cache.inflight !== null || projection.isBatchLoading()
    return { records: workflows, oversize: false, found: true, batchInProgress }
  }

  /**
   * 获取 session 的 plan 模式状态派生视图（供 session.getPlanState RPC handler 调用；
   * u1-rpc 接线）。
   *
   * [U5 plan 冷路径归一 D6] 读路径归一：与 getSubagents/getWorkflows 完全同一条统一续读链
   * （直查定位 → oversize 分流 → ensureRecordEntriesCache → ensureProjection size/游标
   * 核对与续读），plan 状态读 cache.planState——与 live planState 同一数据源、同一派生落点
   * （mergePlanState 单源，喂数挂点见 buildProjection / reconcileProjectionOnQuery /
   * runAsyncResumeTask / runAsyncRebuildTask / applyRecordEntries——末者为 live
   * get_entries 拉取路径的喂数点，live 通道本就必须喂 plan）。冷启动查询成本 = 首建冷扫描（流式，观测
   * 分布内 ≤ 14ms，D8）+ 此后续读核对，独立全文解析已退役（V7：无全文件 readFileSync）。
   *
   * 文件不存在、无 plan-state entry 等「从未进过 plan」形态归一为「未激活」缺省 View
   * （INACTIVE_PLAN_STATE_VIEW，对齐 extension DEFAULT_PLAN_STATE——RPC reply 契约
   * planState 无 null 域，GUI 端 isActive:false 即不渲染 PlanModeBar）；oversize（>32MB
   * v1 巨文件时代会话）同归缺省 View（验收条款③降级形态，warnOversizeOnce 每会话一次）。
   */
  async getPlanState(sessionId: string): Promise<PlanStateView> {
    // [U2 D5] 查询定位走直查单点（与 getSubagents/getWorkflows 同理）。
    const target = this.resolveQuerySessionRef(sessionId)
    if (!target) return INACTIVE_PLAN_STATE_VIEW
    // oversize 分流（与 getSubagents/getWorkflows 同位）：v1 巨文件走旧格式惰性兼容读路径
    // 族，续读核对对其跳过（reconcileProjectionOnQuery 上界门）——plan 无列表语义，降级
    // 为「未激活」缺省 View 即降级形态本体（对齐退役前 extractor 的 oversize 语义）。
    if (isSessionFileOversize(target.filePath)) {
      this.warnOversizeOnce(sessionId, 'plan')
      return INACTIVE_PLAN_STATE_VIEW
    }
    const cache = this.ensureRecordEntriesCache(sessionId)
    // target 透传 = 查询核对素材（[U1 续读化] size/游标核对；plan 派生随同一次核对续读推进）
    this.ensureProjection(sessionId, cache, target)
    return cache.planState ?? INACTIVE_PLAN_STATE_VIEW
  }

  /**
   * 获取 session 的对话消息条数（悬停详情卡消息计数，
   * 供 session.getMessageCount RPC handler 调用）。
   *
   * 路径解析与 getPlanState 同款（[U2 D5] 直查单点；miss 回退扫描内刚落盘 session
   * 仍 force 旁路 TTL——窗口内不静默返回空；文件不存在 = pi 延迟写入窗口，session
   * 不在册同语义）。计数 = countSessionMessagesInFile 流式统计（大文件恒定内存），非对话
   * entry（toolResult/system/compaction/usage 等）不计入，口径证据见该模块头注释。
   */
  async getMessageCount(sessionId: string): Promise<number> {
    const target = this.resolveQuerySessionRef(sessionId)
    if (!target) return 0
    return countSessionMessagesInFile(target.filePath)
  }

  /**
   * 获取 workflow 内 agent call 的对话流历史。
   *
   * agentCallSessionId 是 trace[].sessionId。agent call 本质是 subagent（D4）：
   * trace[].sessionId 存的是 subagent record id（sa-xxx），不是 pi session uuidv7，
   * 故复用 getSubagentHistory 的 record 查找路径（subagentId → 主 session JSONL 的
   * record.sessionFile）直读，不按 header.id 扫 subagents 目录（sa-xxx 永远不匹配
   * uuidv7 header——历史上曾按目录扫描，2026-08-14 修正）。
   *
   * 找不到 record 返回 []（前端显空对话流）。
   */
  async getAgentCallHistory(sessionId: string, agentCallSessionId: string): Promise<HistoryFileReadResult> {
    return this.getSubagentHistory(sessionId, agentCallSessionId)
  }

  /**
   * [可视化 U3，设计 §3.1-4] 单 run 事件流原文拉取（session.getWorkflowRunEvents 后端）。
   * journal 路径发现 = workflow2 runs 目录（`<runId>.jsonl` 在场即新格式源）；[裁决 2=A
   * 旧格式一刀切] 仅存旧 `.record.jsonl` 的 run 显式返回 `legacy_format_unsupported`
   * （api.md「旧格式一刀切处置」——旧记录重建代价 = 未完旧运行重新发起），均不在场
   * 才落 record_not_found。读侧（坏行宽容 / 大字段截断 / 错误臂）归 WorkflowRunEventsReader。
   */
  async getWorkflowRunEvents(sessionId: string, runId: string): Promise<WorkflowRunEventsReply> {
    // [B11①] workflow2 journal 优先：`<runId>.jsonl` 在场即新格式源。
    const journalPath = this.resolveWorkflow2JournalPath(sessionId, runId)
    if (journalPath !== undefined) {
      return this.runEventsReader.readRunEvents(sessionId, runId, journalPath)
    }
    // [裁决 2=A] 旧格式一刀切（E28 收口）：同目录仅存 `.record.jsonl` 的旧 run 显式拒读。
    if (this.hasLegacyWorkflowRecord(sessionId, runId)) {
      return {
        sessionId,
        runId,
        code: 'legacy_format_unsupported',
        message: `legacy run record (.record.jsonl) is no longer readable (re-initiate unfinished legacy runs to continue): ${runId}`,
      }
    }
    return { sessionId, runId, code: 'record_not_found', message: `no workflow journal for run ${runId} in this session` }
  }

  /**
   * [可视化 U3，设计 §3.1-5] 单 run DAG 静态蓝图拉取（session.getWorkflowDag 后端）。
   * 读 journal 首帧 scriptSource → 共享骨架解析（零否决权）；错误臂闭集 + DAG 成功
   * 缓存在 reader（runId 内存缓存仅成功结果）。旧格式路由同 getWorkflowRunEvents。
   */
  async getWorkflowDag(sessionId: string, runId: string): Promise<WorkflowDagReply> {
    // [B12] workflow2 journal 优先（静态骨架经共享 parseCallSiteSkeleton）。
    const journalPath = this.resolveWorkflow2JournalPath(sessionId, runId)
    if (journalPath !== undefined) {
      return this.runEventsReader.readDag(sessionId, runId, journalPath)
    }
    if (this.hasLegacyWorkflowRecord(sessionId, runId)) {
      return {
        sessionId,
        runId,
        code: 'legacy_format_unsupported',
        message: `legacy run record (.record.jsonl) is no longer readable (re-initiate unfinished legacy runs to continue): ${runId}`,
      }
    }
    return { sessionId, runId, code: 'record_not_found', message: `no workflow journal for run ${runId} in this session` }
  }

  /**
   * [B11①] workflow2 journal 定位（`<runsDir>/<runId>.jsonl`）：runId 白名单防穿越 +
   * 文件在场判定；runsDir 推导与投影 runJournalDir 同源（resolvePiWorkflowRunsDir）。
   * 目录整体缺席（尚无 workflow run 的会话）= 不在场。
   */
  private resolveWorkflow2JournalPath(sessionId: string, runId: string): string | undefined {
    // runId 白名单判定单点 = core workflow2 isWorkflowRunId（路径穿越防线不另立第二套）
    if (!isWorkflowRunId(runId)) return undefined
    const journalPath = join(resolvePiWorkflowRunsDir(sessionId, getConfigDir()), `${runId}.jsonl`)
    try {
      statSync(journalPath)
      return journalPath
    } catch {
      return undefined
    }
  }

  /**
   * [裁决 2=A 旧格式一刀切] legacy record 在场判定（`<runsDir>/<runId>.record.jsonl`
   * statSync 存在性）：runId 白名单同 resolveWorkflow2JournalPath（路径穿越防线单源），
   * 后缀字面量 = 旧格式固定名（格式已冻结，不再单源常量——core RUN_EVENTS_SUFFIX
   * 兼容导出随 E28 拆除）。
   */
  private hasLegacyWorkflowRecord(sessionId: string, runId: string): boolean {
    if (!isWorkflowRunId(runId)) return false
    const legacyPath = join(resolvePiWorkflowRunsDir(sessionId, getConfigDir()), `${runId}.record.jsonl`)
    try {
      statSync(legacyPath)
      return true
    } catch {
      return false
    }
  }

  /**
   * 解析 agent call 对话流 JSONL 绝对路径（record.sessionFile 直查）。
   *
   * 与 getAgentCallHistory 的区别：找不到时返回空串而非 throw——这是展示型功能
   *（PanelHeader overlay 文件名），找不到路径不应阻断 UI，前端 v-if 据空串隐藏按钮。
   */
  async getAgentCallFilePath(sessionId: string, agentCallSessionId: string): Promise<string> {
    // 同 getAgentCallHistory：agent call 是 subagent，trace.sessionId 是 subagentId（sa-xxx），
    // 复用 record 查找（subagentId → record.sessionFile），不扫目录按 header.id 匹配。
    // （[RT-4#8] getSubagents 结构化返回，此处解构 records；oversize 时 find 落空 → 空串）
    const { records: subagents } = await this.getSubagents(sessionId)
    const record = subagents.find((s) => s.subagentId === agentCallSessionId)
    if (!record?.sessionFile) return ''
    // 路径穿越校验（与 getSubagentHistory 同型同锚）：sessionFile 必须严格落在 session
    // 存储树（<dataDir>/ext-sessions/）下——守卫锚随布局反转从旧 <dataDir>/agent/ 迁移，
    // 旧锚对新布局恒拒（agent call 路径解析结构性落空），树外路径照拒。
    if (!isStrictlyUnder(getSessionStoreDir(getDataDir()), record.sessionFile)) return ''
    return record.sessionFile
  }

  /**
   * 触发 workflow 生命周期操作（abort / resume；pause 已随扩展 D-2 一次性生命周期移除）。
   * 经 client.prompt("/workflows <action> <runId>") 调扩展 slash command，
   * pi 检测 / 开头直接执行 command handler（不经 LLM）。
   * 扩展侧 RPC 分支已实现（commands.ts ctx.mode==='rpc'）。
   * resume 与 abort 同款注入通道（tray-panel-interact §3.3 D4）：命令轮无模型调用；
   * resume 资格（仅 interrupted 形态可续跑）由扩展侧 lifecycle 校验，runtime 不扩语义。
   */
  async workflowAction(sessionId: string, action: 'abort' | 'resume', runId: string): Promise<void> {
    const client = this.deps.pm.getClient(sessionId)
    if (!client) throw new Error(`Session ${sessionId} not active`)
    await client.prompt(`/workflows ${action} ${runId}`)
  }

  /**
   * subagent 生命周期/定向消息操作（经扩展 slash command，不经 LLM）。
   * 对称 workflowAction 的转发模式：client.prompt("/subagents <action> ...")。
   * 扩展侧 RPC 分支解析（command-actions.ts parseSubagentRpcCommand）：
   * - cancel：<subagentId>（service.cancel → SIGTERM kill 子进程）
   * - message：<subagentId> <text>（subagent 续聊，热路径 stdin 直写 prompt）
   * - start：<slug> <task>（新 subagent——modeless 万物可续，续聊资格由引擎能力轴把关）
   * text/task 经 encodeDirectiveText 编码（换行 → 字面 \n，命令保持单行）；
   * [A2 MF-B] text/task 含 skill 标记时先经 SkillInjector 展开（encode 之前，见分支内
   * 注释），失效标记透传 + skillNotice 提示（与主链同款，不再静默）。
   *
   * 刻意直接 client.prompt 绕过 dispatcher busy 预检 / BeforeSend hook（对称
   * 维护命令直达的绕过模式）：定向消息必须「主 agent 生成中也能发」（设计 §3.3.4
   * 直达目标），且 hook 审核的是主 agent prompt，不适用于 subagent 定向文本。
   */
  async subagentAction(
    sessionId: string,
    action: 'cancel' | 'message' | 'start',
    params: { subagentId?: string; text?: string; slug?: string; task?: string },
  ): Promise<void> {
    const client = this.deps.pm.getClient(sessionId)
    if (!client) throw new Error(`Session ${sessionId} not active`)
    if (action === 'cancel') {
      // 错误指向恢复动作：字段缺失是调用方协议错误，fail-fast 让 WS error envelope 暴露
      if (!params.subagentId) throw new Error('[session-service] subagentAction cancel: subagentId is required')
      // 结果文件回执（subagent-composer 2026-10-18）：client.prompt 对命令 handler 异常
      // 不拒绝（resolve 语义），失败必须经请求作用域结果文件传回——renderer cancelSubagent
      // 依赖 rejection 回滚乐观翻边。目录单源 = core getSubagentMessageResultsDir（与
      // extension 写入侧同 enc 段）；读后即删（请求作用域生命周期，model-switch 通道同款）。
      const cancelRequestId = randomUUID()
      await client.prompt(`/subagents cancel ${params.subagentId} --req=${cancelRequestId}`)
      this.consumeSubagentActionResultFile(sessionId, cancelRequestId)
      return
    }
    if (action === 'message') {
      if (!params.subagentId || !params.text) {
        throw new Error('[session-service] subagentAction message: subagentId and text are required')
      }
      // [A2 MF-B] skill 注入（D-A2-1）：encodeDirectiveText 之前对原始 text 注入——标记在
      // 原始文本上匹配（encode 只转义 \ 与换行，先 encode 会破坏标记属性的可读性且无必要）；
      // 注入产物的真实换行由随后的 encode 编码回单行。无标记 no-op 零 RPC 原文通过；
      // cancel/workflows 内部命令不挂（设计显式跳过，检查白名单登记）。
      // [A1 接线] session cwd 作 project 扫描基准（D7）。
      const injection = await this.injector.inject(client, params.text, this.deps.getSessionCwd?.(sessionId))
      // 结果文件回执（同上）：messageHandler 同步拒绝（resurrect 守卫 / 无锚点 / 能力门）
      // 与成功派发都经文件传回，失败抛分型错误 → WS error envelope → composer 投递路径
      // toast + restoreSegments 恢复草稿（吞错会让 composer 把失败当成功，真机实测缺陷）。
      const messageRequestId = randomUUID()
      await client.prompt(`/subagents message ${params.subagentId} --req=${messageRequestId} ${encodeDirectiveText(injection.text)}`)
      this.consumeSubagentActionResultFile(sessionId, messageRequestId)
      // [D-A2-2] notice 在发送成功后发布（与 dispatcher 时机契约同款）；prompt 失败路径
      // throw 不发。定向文本无 u- 标记 → skillNotice 的 clientUuid 缺省（类型可空）。
      publishSkillNotices(this.deps.getMessageBus(), sessionId, params.text, injection.notices)
      return
    }
    if (!params.slug || !params.task) {
      throw new Error('[session-service] subagentAction start: slug and task are required')
    }
    // [A2 MF-B] 同 message 分支：start 的 task 是用户内容（composer @ 定向首发），encode 前注入。
    const injection = await this.injector.inject(client, params.task, this.deps.getSessionCwd?.(sessionId))
    await client.prompt(`/subagents start ${params.slug} ${encodeDirectiveText(injection.text)}`)
    publishSkillNotices(this.deps.getMessageBus(), sessionId, params.task, injection.notices)
  }

  /**
   * 消费 /subagents 结果文件（subagent-composer 2026-10-18，model-switch 通道读侧同款）：
   * 读一次 + 即删（请求作用域）。目录单源 = core getSubagentMessageResultsDir(sessionId)——
   * 与 extension 写入侧（resolveRootSessionId）同会话树分区键（rootSessionId）。缺失 =
   * 通道级失败（handler 崩在写文件前 /
   * 旧扩展无 --req 面）如实抛；scope:error → 抛分型错误（code 进 error envelope）。
   */
  private consumeSubagentActionResultFile(sessionId: string, requestId: string): void {
    // 分区键 = 当前会话 id（与 getSubagentRecordsDir 读侧同式；写侧 rootSessionId
    // 落到同一棵会话树——env 贯穿值与主会话 sid 同键，btw 子线共享 ROOT 树）。
    const resultsFile = join(getSubagentMessageResultsDir(sessionId, getConfigDir()), `${requestId}.json`)
    let raw: string | undefined
    try {
      if (resultsFile !== undefined && existsSync(resultsFile)) {
        raw = readFileSync(resultsFile, 'utf8').slice(0, SUBAGENT_ACTION_RESULT_MAX_BYTES)
      }
    } catch (e) {
      // 降级策略：读失败（权限 / 竞态删改）时 raw 保持 undefined，下方统一按「回执缺失」
      // 抛分型错误如实上抛（缺失语义与文件不存在的通道级失败同形）；此处只留痕底层 IO 原因。
      console.warn(`[session-service] subagent action result file read failed: ${toErrorMessage(e)}`)
    } finally {
      if (resultsFile !== undefined) {
        try {
          unlinkSync(resultsFile)
        } catch (e) {
          // best-effort 清理（读失败 / 并发读删竞态），失败不遮蔽主错误面——warn 留痕即可，
          // 条目残留由写侧下次 --req 覆盖，不影响幂等。
          console.warn(`[session-service] subagent action result file cleanup failed: ${toErrorMessage(e)}`)
        }
      }
    }
    if (raw === undefined) {
      throw new Error(
        'subagent action result missing——宿主命令回执缺失（通道失败）。恢复：重试该操作；' +
        '若持续失败确认 pi 会话进程仍活跃（重新激活会话后重试）',
      )
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw new Error('subagent action result corrupted（回执 JSON 解析失败，写读两侧同仓演化畸形）')
    }
    const file = parsed as { scope?: string; error?: { code?: string; message?: string } }
    if (file.scope === 'error') {
      const err = new Error(file.error?.message ?? 'subagent action rejected (no message)')
      ;(err as Error & { code?: string }).code = file.error?.code ?? 'subagent_action_failed'
      throw err
    }
    // scope:'ok'（或未知 scope 的宽容读：无 error 即成功——写读两侧同仓，畸形面归通道守卫）
  }

  // ── 销毁清理（Facade removeSessionEntry 第 12 步直调，与 TraceSync/SessionStateProjection.onSessionDisposed 并列）──

  /**
   * W18：销毁 record entry 派生缓存（主动删 + 进程退出汇聚点）。停防抖定时器
   * （在途 inflight 的拉取完成后 applyRecordEntries 的 hasSession 检查拦住发布，
   * 不复活已清 bus 条目）。[reload-closeout D2] 送达水位随 cache 同批清理（对账定时器
   * 已随 ADR-0122 退役，无起停需清理）。
   */
  onSessionDisposed(sessionId: string): void {
    const cache = this.recordEntriesCaches.get(sessionId)
    if (cache) {
      if (cache.debounceTimer !== null) clearTimeout(cache.debounceTimer)
      // [W1 / D6] 事件派生视图随 cache 同批销毁（停两域 tailer 的 watcher 与周期复查）
      cache.projection?.dispose()
      this.recordEntriesCaches.delete(sessionId)
    }
  }
}

// ── record 家族 merge helpers ──
//
// [W1 / D6] mergeSubagentRecords / mergeWorkflowRecords 已随读侧换源退役——数据写
// 路径唯一化为 事件派生视图（applyEntryBatch → recompute → syncCacheFromProjection），
// 「同 id 后到覆盖」语义由派生视图源持有态承载；plan 家族的 merge helper 保留在下方。

/**
 * plan 派生 merge（单例状态，D1④）：写 cache.planState 基线。
 *
 * [MF-1] 派生 null（本批/本次扫描窗口内无 plan-state entry）按 isFullRebuild 分流——
 * JSONL append-only 下 entry 不会消失，「null = entry 被清空」的收敛只对全量重建路径
 * 合法（全集扫描即新真值）；增量批（cursor delta）的 null 仅表示本批无 plan 新信息
 * （subagent/workflow record entry 触发的重新拉取批必然不含 plan entry），必须保持基线，
 * 否则活跃 plan 的 GUI（PlanModeBar/产物面板）会被无关 record 增量重新拉取静默打回未激活。
 * 派生非 null 恒写基线。发布与否由水位门判定（planStateDiffersFromPublished：基线归
 * null 的收敛 = 已发布 View ↔ null 的水位差异，自然触发缺省 View 收敛帧）。
 */
function mergePlanState(cache: RecordEntriesCache, planState: PlanStateView | null, isFullRebuild: boolean): void {
  if (planState === null) {
    // 增量批：null = 本批无 plan 新信息，保持基线。全量重建：基线非 null 且全集无
    // plan entry = entry 被外部清空 → 归 null（收敛发布由水位 diff 承接）。
    if (isFullRebuild && cache.planState !== null) {
      cache.planState = null
    }
    return
  }
  cache.planState = planState
}

// ── [reload-closeout D2] 送达水位 diff helpers（发布门基线 = 已发布快照；equals 语义
// 与 merge 域同源：subagentRecordEquals / planStateEquals / run-state 三维度）──

/**
 * subagents 水位 diff：新增 / 消失 / 任一 record 字段级不等（subagentRecordEquals）→
 * 整帧重发。size 先行判消失（advance 时镜像当前 id 集，等 size + 全量逐 record 相等
 * 即无差异）。
 */
function subagentsDifferFromPublished(current: Map<string, SubagentRecord>, published: Map<string, SubagentRecord>): boolean {
  if (current.size !== published.size) return true
  for (const [id, record] of current) {
    const prev = published.get(id)
    if (prev === undefined || !subagentRecordEquals(prev, record)) return true
  }
  return false
}

/**
 * workflows 水位 diff：按差异 run 构造增量信号（新 run / status / reason / 步骤数 /
 * stepStatuses（status@attempts 全序列）/[W1 / D6] 步骤状态 / [可视化 U3]
 * phasesFingerprint 任一变化一条——事件派生视图驱动的转态在 steps 不变时由
 * stepStatuses 序列承载信号；纯脚本 phase 转态与重试边沿由 phasesFingerprint /
 * stepStatuses 的 attempts 段承载）。run 消失（fullRebuild 后全集不再含该 run）不构造信号
 * ——信号侧无删除形态，硬造旧状态帧只会发 stale 信息；消费端由下次真实变化或主动拉取收敛。
 */
function workflowSignalsAgainstPublished(current: Map<string, WorkflowRunRecord>, published: Map<string, PublishedWorkflowRunState>): WorkflowUpdateSignal[] {
  const updates: WorkflowUpdateSignal[] = []
  for (const [runId, record] of current) {
    const prev = published.get(runId)
    if (prev === undefined || prev.status !== record.status || prev.reason !== record.reason ||
        prev.steps !== record.agentCalls.length ||
        prev.stepStatuses !== stepStatusFingerprint(record) ||
        prev.phasesFingerprint !== phasesFingerprint(record)) {
      updates.push({ runId, status: record.status, reason: record.reason })
    }
  }
  return updates
}

/**
 * [W1 / D6] 步骤状态全序列（'|' 连接，位置敏感）——步骤级转态的 diff 维度（settledSteps
 * 计数的退役替换面）。[可视化 U3，设计 §3.1-4 坑③盲区②] call 带重试记录时段串入
 * attempt 计数（`status@attempts`）——重试边沿（agent-retrying 落盘 → fold attempts
 * 累计）期间步骤 status 仍为 running、其余维度全不变的重试盲区由此修复（重试窗口内
 * 「谁在重试」随信号触发的重新拉取到达 GUI）；无重试记录（attempts 缺省）段保持
 * `status` 字面不变（既有派生视图序列逐字节兼容，且与首次重试 attempts=1 可区分）。
 * 协议 WorkflowAgentCall.status 四值词表不动——attempts 只进 runtime 内部比较串。
 */
function stepStatusFingerprint(record: WorkflowRunRecord): string {
  let fingerprint = ''
  for (let i = 0; i < record.agentCalls.length; i++) {
    if (i > 0) fingerprint += '|'
    const call = record.agentCalls[i]!
    fingerprint += call.attempts !== undefined ? `${call.status}@${call.attempts}` : call.status
  }
  return fingerprint
}

/**
 * [可视化 U3] phases 折叠序列指纹（phases 缺席 = 旧派生视图形态归一空串）：phase 名 +
 * startedAt-settledAt（未收束空尾）'|' 连接，插入序敏感（fold 首现序 = phase 分区
 * 绘制序）。phase-started 重开轮 / phase-settled 收束 / 自愈翻回都翻动本序列。
 */
function phasesFingerprint(record: WorkflowRunRecord): string {
  if (record.phases === undefined) return ''
  return record.phases.map((p) => `${p.phase}:${p.startedAt}-${p.settledAt ?? ''}`).join('|')
}

/** workflow 水位派生视图（推进时镜像当前派生 run-state：信号侧三字段 + 步骤数 + 步骤状态序列 + phases 折叠序列 diff 维度）。 */
function projectPublishedWorkflowStates(workflows: Map<string, WorkflowRunRecord>): Map<string, PublishedWorkflowRunState> {
  const projected = new Map<string, PublishedWorkflowRunState>()
  for (const [runId, record] of workflows) {
    projected.set(runId, {
      status: record.status,
      reason: record.reason,
      steps: record.agentCalls.length,
      stepStatuses: stepStatusFingerprint(record),
      phasesFingerprint: phasesFingerprint(record),
    })
  }
  return projected
}

/**
 * planState 水位 diff：null == null 无变化（从未发布且从未派生）；null ↔ View 是真变化
 * （首发 / 全量重建收敛）；View vs View 走 planStateEquals（发布帧的 null → 缺省 View
 * 归一在 publishRecordChanges 完成，水位保持 null | View 双态参与比对）。
 */
function planStateDiffersFromPublished(current: PlanStateView | null, published: PlanStateView | null): boolean {
  if (current === null || published === null) return current !== published
  return !planStateEquals(published, current)
}

/**
 * [reload-closeout D2] 对账扫描域判定：任一家族派生缓存非空（曾出现 subagent/workflow/
 * plan record）。纯聊天 session 天然排除（无 record 无可对账）；事故形态 session
 * （record 存在、run 已终态）天然包含——「仅含 running 态」门控已被设计 D2 否决
 * （事故形态下 run 已 done，门控会形成完全零触发）。
 *
 * [pull-push W0] awaitingFirstPull 纳入（R11/6c3 从根源修复）：首次拉取失败过的 session（如纯
 * plan session 的 planState 恒 null——修复前不在域内）保持对账域内，agent_settled 路径
 * 持续重试直至首轮拉取成功。代价校准：cursor=null 的重试走全量 RPC，但 getEntries 是
 * pi 内存过滤零磁盘 IO（session-manager.js:982-984 锚点），频率 = agent_settled 每
 * turn 一次，无高频放大。
 */
function isInReconcileDomain(cache: RecordEntriesCache): boolean {
  return cache.awaitingFirstPull || cache.subagents.size > 0 || cache.workflows.size > 0 || cache.planState !== null
}

/**
 * D1④：PlanStateView 逐字段相等判定（plan 派生缓存的发布 diff 基线，义务 b）。
 *
 * 漏比对会静默吞 GUI 更新（与 subagentRecordEquals 同一教训——D1 明文引用
 * subagentRecordEquals 的 diff 先例）。null 与 View 恒不等（无 entry → 有 entry 是真变化，
 * 由 applyRecordEntries 分支显式处理，本函数只管 View vs View）。
 *
 * 比对维度随 PlanStateView 字段域同步（plan 状态机显式化 D2 归一——本函数是 consumers.md
 * §二④ 登记的隐性消费方，清单漏项 U3b fix 轮 1 补登）：派生归一后 View 恒携带
 * state/resumeHint、旧字段 reviewState/reviewStateSource 恒缺——比对维度必须落在
 * state/resumeHint 上（沿用旧字段比对 = state/resumeHint 单维变化被判「无变化」抑制
 * session.planState 广播，谎言 UI 族回归）。
 * 结构固定（八维逐字段比对而非 JSON.stringify——顺序无关、无序列化抖动：四必填 +
 * state/resumeHint/skills/docs；deprecated 只读兼容位 reviewState/reviewStateSource 刻意
 * 不比对——新派生恒缺、其语义差异已由 state/resumeHint 归一等价覆盖）；optional 字段以
 * undefined === undefined 参与比对（两 View 同缺某 optional 字段 = 相等，单缺 = 不等——
 * 「无新字段区」的差异是真实显示差异，必须 publish；旧 entry 派生恒有 state，两 View
 * 同缺 resumeHint = 相等，天然兼容）；
 * skills/docs 数组逐元素比对（数组引用每轮重新派生，=== 引用比较对同值也判不等）。
 */
function planStateEquals(a: PlanStateView, b: PlanStateView): boolean {
  if (a.isActive !== b.isActive) return false
  if (a.planFilePath !== b.planFilePath) return false
  if (a.requirement !== b.requirement) return false
  if (a.templateName !== b.templateName) return false
  if (a.state !== b.state) return false
  if (a.resumeHint !== b.resumeHint) return false
  if (!stringArrayEquals(a.skills, b.skills)) return false
  return planDocListEquals(a.docs, b.docs)
}

/** string[] 逐元素相等（含 undefined 双缺语义，order-sensitive——技能清单顺序即挂载顺序）。 */
function stringArrayEquals(a: string[] | undefined, b: string[] | undefined): boolean {
  if (a === undefined || b === undefined) return a === b
  if (a.length !== b.length) return false
  return a.every((item, i) => item === b[i])
}

/** PlanDocMeta[] 逐元素字段级相等（version 翻转 / 文档增删 / 元数据修订任一变化都触发 publish）。 */
function planDocListEquals(a: PlanDocMeta[] | undefined, b: PlanDocMeta[] | undefined): boolean {
  if (a === undefined || b === undefined) return a === b
  if (a.length !== b.length) return false
  return a.every((doc, i) => {
    const other = b[i]!
    return doc.fileName === other.fileName &&
      doc.absPath === other.absPath &&
      doc.sourceSkill === other.sourceSkill &&
      doc.version === other.version
  })
}

/**
 * W18：SubagentRecord 逐字段相等判定（record entry 派生缓存的发布 diff 基线）。
 * 结构固定（shared SubagentRecord），逐字段比对而非 JSON.stringify（顺序无关、无序列化抖动）。
 * origin 在比对面（R3-1②）：活 record 的 origin 实际不变，但本函数管 publish 去重——
 * 派生视图白名单新增/演化字段时漏比对会静默吞掉 publish diff，补齐防未来字段漏更。
 * [U8 / §3.2.8] stopReason/engine 域进基线：settle 停因、zcode 续聊换锚
 * （engineHandle.sessionRef 每轮变）任一变化都必须触发 publish。[2026-09-16 裁决]
 * intent 比对位随「已收起」机制全链路删除（旧 entry 残留键被派生视图层忽略）。
 * [U8b / GUI 快修①] result 补入：轮终迁移恰翻该字段（result 写入），缺比对会把
 * 「轮终等待续聊」的显示信号静默吞掉（去重层判相等 → 不 publish → GUI 停留在旧形态）。
 * [modeless 波4] chatMode 比对维度随字段消亡删除（旧 entry 残留键被派生视图层忽略，
 * 不再构成显示信号）。
 * [U5/D4] resumable 比对位随字段退役删除——轮终翻转由 status 位天然触发。
 * [engine 域浅比较] engineHandle 是嵌套对象，applyRecordEntries 每轮
 * 重新解析 entry 派生新对象引用——=== 引用比较对同值也判不等（每轮多发 publish），
 * 故走字段级浅比较（见下方 equals helper）。zcode 续聊每轮换新 sessionId
 * （sessionRef.sessionId 变化）是真值变化，字段级比较天然触发 publish。
 * [拆分依据] 24 字段单链 && 圈复杂度 24 超 metrics-gate 门禁（≤15），按 record
 * 语义域拆四组 helper（身份锚 / 执行配置 / 统计 / 状态展示，见下方四个 equals）。
 * 各组内仍逐字段 ===，字段全集与比较语义不变；比较均为无副作用纯函数，分组与
 * 短路求值顺序不影响布尔结果（行为保持）。
 */
function subagentRecordEquals(a: SubagentRecord, b: SubagentRecord): boolean {
  return recordIdentityEquals(a, b)
    && recordRunConfigEquals(a, b)
    && recordStatsEquals(a, b)
    && recordStateEquals(a, b)
}

/** [身份锚组] subagent 身份与会话锚七字段：subagentId / sessionFile / agent / slug / task + workflow 身份域（parentRunId / stepIndex）。 */
function recordIdentityEquals(a: SubagentRecord, b: SubagentRecord): boolean {
  return a.subagentId === b.subagentId
    && a.sessionFile === b.sessionFile
    && a.agent === b.agent
    && a.slug === b.slug
    && a.task === b.task
    && a.parentRunId === b.parentRunId
    && a.stepIndex === b.stepIndex
}

/**
 * [执行配置组] 模型/思考等级标量 + engine 域两件套（engine id / handle 锚——后者
 * 经既有浅比较 helper，见上方「engine 域浅比较」注释）。
 */
function recordRunConfigEquals(a: SubagentRecord, b: SubagentRecord): boolean {
  return a.model === b.model
    && a.thinkingLevel === b.thinkingLevel
    && a.engine === b.engine
    && engineHandleEquals(a.engineHandle, b.engineHandle)
}

/** [统计组] 执行统计五标量：轮数 / token / 耗时 / 起止时间戳。 */
function recordStatsEquals(a: SubagentRecord, b: SubagentRecord): boolean {
  return a.turns === b.turns
    && a.totalTokens === b.totalTokens
    && a.elapsedSeconds === b.elapsedSeconds
    && a.startedAt === b.startedAt
    && a.endedAt === b.endedAt
}

/**
 * [状态展示组] 状态 + 终态/展示信号五字段：status / error / closedReason + 轮终
 * result + stopReason / origin——publish
 * 去重的全部「显示形态」信号集中于此组，翻任一字段即触发 publish。
 * [U5/D4] resumable 比对位已随字段退役删除——轮终翻转由 status 位天然触发
 * （U4 翻边后轮终写 idle）；[modeless 波4] chatMode 比对位随字段消亡删除（旧 entry
 * 残留键派生视图层忽略）；result 仍需显式比对（running 期覆盖写场景）；
 * [2026-09-16 裁决] intent 比对位随「已收起」机制全链路删除。
 */
function recordStateEquals(a: SubagentRecord, b: SubagentRecord): boolean {
  return a.status === b.status
    && a.error === b.error
    && a.closedReason === b.closedReason
    && a.result === b.result
    && a.stopReason === b.stopReason
    && a.origin === b.origin
    // [subagent-observability u3 F4] 轮收条事实进发布基线——lastRound 在 stopReason
    // 不翻的形态下也可能变化（被接管轮 promptDisposition 落帧：stopReason 两侧恒
    // undefined，漏比对则 wire 永不下发新轮收条）。引用快照对象整体替换（fold 派生
    // 每次重建新对象），引用不等即视为变化——语义正确性优先，多一次发布无害
    // （内容级 diff 的收益不抵双实现漂移成本）。
    && a.lastRound === b.lastRound
}

/**
 * [engine 域浅比较] string Record 键值逐一比对（键序无关——sessionRef 是引擎自定义
 * 键集合，两轮解析的键插入序不保证稳定，禁 JSON.stringify 全量比较）。
 */
function stringRecordEquals(a: Record<string, string>, b: Record<string, string>): boolean {
  const aKeys = Object.keys(a)
  if (aKeys.length !== Object.keys(b).length) return false
  return aKeys.every((key) => a[key] === b[key])
}

/**
 * [engine 域浅比较] engineHandle 字段级：sessionRef 键值逐一比对 + eventsPath /
 * poolKey 标量比对（zcode 锚 = sessionRef.{sessionId,dbPath}，sessionId 换新即真变化）。
 */
function engineHandleEquals(
  a: SubagentRecord['engineHandle'],
  b: SubagentRecord['engineHandle'],
): boolean {
  if (a === b) return true
  if (a === undefined || b === undefined) return false
  return stringRecordEquals(a.sessionRef, b.sessionRef)
    && a.eventsPath === b.eventsPath
    && a.poolKey === b.poolKey
}

/**
 * [W4] runtime 侧缺省引擎发现（SessionRecordsDeps.discoverEngines 缺省实现）：
 * core 发现器三级扫描（env 根 / 宿主根 / node 解析 / config.json engines 段），
 * hostKind = 'runtime'（EngineClient pidfile 实例维度与 pi 壳区分）、agentDir =
 * pi agentDir（L3 config.json 与 engines.json 同目录锚）、dataDir = runtime 数据根
 * （TAIJI_AGENT_DATA_DIR，与 pi 壳注入引擎的 L0 值同源）。发现即装载注册表（幂等
 * 覆盖）——W8 宿主接线后 runtime 派发路径直接消费同一批 descriptor。
 */
function defaultRuntimeEngineDiscovery(): string[] {
  const result = discoverAndRegisterEngines({
    hostKind: 'runtime',
    agentDir: getPiAgentDir(),
    dataDir: getDataDir(),
  })
  return result.discovered.map((entry) => entry.id)
}

/**
 * 投影期能力派生的注册表装载（幂等单次，subagent-composer chatCapable）：引擎注册表
 * 只在「engines.json 缺失 → 发现回退」路径被动装载——engines.json 在场（模板种子 /
 * 常态安装）时全进程零扫描，getEngineDescriptor 恒 undefined，能力派生恒保守 false。
 * 本处在首个 record 能力派生前触发一次全量扫描；env 根由 ProcessManager 构造期
 * ensureRuntimeEngineRootsEnv 补齐（先于任何发现调用点），此后扫描可命中 staged 引擎。
 * 进程生命周期内只扫一次：引擎集变更（装包/升级）经引擎包升级流程重启生效，注册表
 * same-id 覆盖语义对单次扫描内的重复发现幂等。扫描失败 warn 后按保守缺省派生（false）。
 */
let projectionEngineDiscoveryDone = false
function ensureEngineRegistryForProjection(): void {
  if (projectionEngineDiscoveryDone) return
  projectionEngineDiscoveryDone = true
  try {
    discoverAndRegisterEngines({
      hostKind: 'runtime',
      agentDir: getPiAgentDir(),
      dataDir: getDataDir(),
    })
  } catch (e) {
    // 降级策略（方法头注释契约）：扫描失败按保守缺省派生（chatCapable false），
    // 不向投影调用方传播——能力误判 true 的代价（composer 通道打开但引擎不可用）
    // 高于误判 false 的代价（用户重开面板触发重扫），此处只留痕失败原因。
    console.warn(`[session-records] engine discovery for chatCapable projection failed: ${toErrorMessage(e)}`)
  }
}

/**
 * 成员盖章模型 ref → 显示词汇翻译（run 详情增强的注入侧，workflow-record-projection
 * 消费）。[engine-ref-translation] 的反向半边：record.model 存的是派发期翻译后的引擎
 * 原生 ref（stamp 前经 EnginePort.translateModelRef——zcode 实装 zai-coding-cn/* →
 * account:bigmodel-individual-*，其余 provider 两世界 1:1 透传），而 run 级展示链
 * （下拉候选 / 覆盖意图 / 目录校验）全程 pi 词汇——显示侧按引擎 manifest
 * modelTranslation 声明表逆映射 provider 段翻回 pi 词汇（查表逻辑 = core
 * translateByTableReverse 纯函数），无翻译面（pi 引擎 / 未发现引擎）恒等透传。
 * 模型段大小写两世界拼写差（pi 行 id 小写 vs zcode 目录大写）不在此归一——归一
 * 消费 pi 清单行，属 renderer 匹配侧职责（model-picker-data canonicalize 对
 * settingsStore.models 行）。
 */
function translateEngineModelRefToDisplay(engineId: string, rawModelRef: string): string {
  ensureEngineRegistryForProjection()
  const table = engineModelTranslationTable(engineId)
  return table === undefined ? rawModelRef : translateByTableReverse(table, rawModelRef)
}

/**
 * [待裁决项 5 根治 2026-10-04] workflowUpdate 信号发射前可读性门（publishRecordChanges
 * 单点接线）。readableRunIds = 派生视图 workflows Map（信号构造源与读路径同一实例——常态
 * 零拦截的显式不变量）；null（派生视图不可得的防御读法）→ 放行：判据缺失不拦截信号。
 */
export function filterReadableWorkflowSignals(
  signals: WorkflowUpdateSignal[],
  readableRunIds: ReadonlyMap<string, unknown> | null,
): WorkflowUpdateSignal[] {
  if (readableRunIds === null) return signals
  return signals.filter((s) => readableRunIds.has(s.runId))
}
