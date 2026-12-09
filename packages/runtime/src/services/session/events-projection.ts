/**
 * 事件投影（event-push-channel：runtime 读侧实时性载体 = journal 写入方推送，
 * 文件只做恢复读——ADR-0122「活状态走订阅推送、存储只做恢复源」）。
 *
 * 双源单点合并（设计 w1-run-record-journal-authority §3.1 环节 B / §3.3 D6）：
 * - entry 源：主 session 条目（v2 注册/终态两条小条目）——
 *   活跃会话经既有 get_entries 游标通道喂入（applyEntryBatch），冷会话经
 *   scanRecordFamilyEntriesFromSessionFile 流式扫描喂入（同一入口）；
 * - 事件源：record 事件文件（`<recordsDir>/<sa-id>.events`）与 run journal
 *   （`<root>/<sid>/workflow/runs/<runId>.record.jsonl`，[session-store-layout-
 *   inversion D2/D3] 分区键 = 当前 sid，后缀常量 RUN_EVENTS_SUFFIX 单源）
 *   ——两条喂入路径：
 *   ① 推送（实时路径）：journal 写入方（subagent-core，pi 扩展进程内）在落盘
 *      提交点经 select marker 通道推报告（SubagentJournalReport），经 event-adapter
 *      旁路 → journal-report-router → applyJournalReport 喂入。per 文件持两个水位
 *      （字节偏移 = 补读起点、已折叠最大 seq = 去重判据——域 fold 的 seq 单调守卫
 *      构造性幂等）；报告内最小带 seq 事件 > 水位 + 1 = 缺口 → 以 readEventTail 从
 *      字节偏移本地补读到文件尾（拉取通道，ADR-0122 保留白名单「事件驱动的对账与
 *      拉取通道」）；无 seq 存量行不参与缺口判定（设计 §3.3 兼容条款）。run 域 fold
 *      自 [W2 D7] 起单源 core run-events foldRunEventCheckpoint（状态机检查点 +
 *      投影骨架 created/asks/runSettled 一体产出），runtime 不再自建 fold。
 *   ② 冷读（恢复路径）：attach() 全目录扫读（从当前字节偏移，首次 = 从 0）——
 *      投影创建 / 断连重开（pi 进程死亡 → 推送通道终结 → 重开 session）的收敛读。
 *   ③ 查询核对（[U1 续读化] 拉取通道）：reconcileEventSources 在查询轮内对两域做
 *      双向对账（正向 = readdir 逐文件 size/游标比对，size 不变零读零重算 / size 变
 *      续读；反向 = 派生态在册而清单无该文件 → 删档降级 entry-source-only）——事件
 *      域核对独立于主文件信号，「只动事件目录不动主文件」的跨实例写盘由此捕获。
 *
 * 终局一致性（设计 §3.3 唯一显式丢失收敛点）：终态条目（entry 通道，独立于推送
 * 通道的第二通道）在场而事件 fold 缺终局事件行、且条目时点晚于 fold 末事件 ts =
 * 「fold 落后于条目通道」的确定性信号 → 触发一次该文件的 journal 补读（事件驱动
 * 拉取，非定时器、非推送补偿；同一条目时点只触发一次——attempted 水位防重复）。
 *
 * 仲裁规则（事件源胜出 / 窗外条目兜底）：同实体两源都有数据时 事件流 事件
 * 胜出（事实源）；事件源被保留通道清理（窗外终态实体）后 entry 终态条目是
 * 唯一来源。v1 全量快照兼容层已随「项目未上线、无 v1 数据」整体删除（登记 §3.3，
 * 2026-09-30）——投影只认 v2 条目 + 事件 fold，不再有「v1 冻结定界优先」的实体级
 * 拦截（那正是「投影遮蔽事件流」的方向性缺陷本体）。
 *
 * 与 W0 的衔接（水位/合并喂入退役）：步骤视图合并（mergeWorkflowStepRecords
 * 纯函数保留）的输入从「entry 通道派生缓存」换成本投影的合并快照——冷热两路
 * 在本模块单点收敛，session-records 不再各自喂入。
 *
 * 流式读上界（32MB 预检退役为旧格式兼容路径专属的对应面）：新路径的会话文件
 * 流式扫描（session-file-extraction.ts 的 scanRecordFamilyEntriesFromSessionFile，
 * 按块读 + 行预过滤，扫描字节上界 = READ_PRECHECK_MAX_BYTES）；事件文件按
 * tail 原语只读完整行边界。
 */

import { readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { PLAN_STATE_CUSTOM_TYPE, type SubagentJournalReport } from '@zhushanwen/extension-protocol'
import type { SubagentRecord, WorkflowRunRecord } from '@taiji/shared'
import { isEnoent } from '../../utils/errors.js'
import {
  foldRunEventCheckpoint, INITIAL_RUN_EVENT_FOLD, RUN_EVENTS_SUFFIX,
  SUBAGENT_RECORD_CUSTOM_TYPE, WORKFLOW_RECORD_CUSTOM_TYPE,
  classifySubagentRecordEntryData, classifyWorkflowRecordEntryData, foldRecordEvents,
  INITIAL_RECORD_EVENT_FOLD_STATE, parseRecordEventFileLine, isRecordEventHeaderLine, readEventTail, RECORD_EVENTS_SUFFIX,
  type RecordCreatedEvent, type RecordEvent, type RecordEventFoldState, type RunEventFoldCheckpoint,
  type SubagentRecordRegisteredEntryData, type SubagentRecordSettledEntryData,
  type WorkflowRecordRegisteredEntryData, type WorkflowRecordSettledEntryData, type WorkflowRunEvent,
} from '@zhushanwen/subagent-core'
// [events-projection 拆分] run 行解析器移驻 sibling（max-lines 上限顶满，last-round
// 同款先例）；经本文件 re-export 维持原导出路径（model-override-query /
// workflow-run-events-reader / 测试的 import 零改动）
import { parseWorkflowRunEventFileLine } from './events-projection-run-line.js'
export { parseWorkflowRunEventFileLine } from './events-projection-run-line.js'

import { mergeWorkflowStepRecords } from './workflow-step-merge.js'
// [subagent-observability u3 F4] lastRound wire 产出单点（独立模块——本文件行数上限顶满）。
import { resolveSubagentLastRound } from './events-projection-last-round.js'
import { projectV2Workflow } from "./workflow-record-projection.js"
// [U3 异步整建通道] 分片扫描生成器（entry 源分片节奏单源，见 session-file-extraction.ts）
import { scanRecordFamilyInSegments } from './session-file-extraction.js'

// ── run journal fold（[W2 D7] 单源删除）───────────────────────
//
// run 域 journal fold 收敛到 core 原语：core run-events foldRunEventCheckpoint
// 的产出（RunEventFoldCheckpoint = 状态机检查点 state/lastSeq + 投影骨架
// created/asks/runSettled）即本投影的 run 骨架数据源——runtime 不再自建第二套
// fold（词表/骨架语义随 core 单源演进，双实现漂移病因消灭）。tailer 增量批次
// 经 checkpoint 传参接续（见 applyRunEvents），投影合成读骨架半边
// （projectV2Workflow）。

// ── v2 条目载荷守卫（classify 只判 v/kind，字段形状归本层）─────
//
// kind 判别联合的成员访问已由 classify 的 entry 载荷窄化承载；此处仅补 classify
// 不校验的最小运行时键守卫（id/runId/recordPath 的 typeof 检查——防御截断半写
// 形态），不再重复形状校验。

/** v2 条目族扫描结果（entry 源的 v2 半边）。 */
export interface V2EntryScan { // oe-exempt:20260929:framework:workflow/record 协议契约类型——ports 类型契约先行、单实现常态（dev-0.10.5 已验收代码 merge 带入）
  subagentRegistered: Map<string, SubagentRecordRegisteredEntryData>
  subagentSettled: Map<string, SubagentRecordSettledEntryData>
  workflowRegistered: Map<string, WorkflowRecordRegisteredEntryData>
  workflowSettled: Map<string, WorkflowRecordSettledEntryData>
}

/** [scanV2RecordEntries 拆分] subagent 域 v2 条目收编（classify 单源判 v/kind，id 键守卫归本层）。 */
function scanSubagentV2Entry(data: unknown, result: V2EntryScan): void {
  const classification = classifySubagentRecordEntryData(data)
  if (!classification.ok) return
  const v2 = classification.entry
  if (v2.kind === 'registered' && typeof v2.id === 'string') {
    result.subagentRegistered.set(v2.id, v2)
  } else if (v2.kind === 'settled' && typeof v2.id === 'string') {
    result.subagentSettled.set(v2.id, v2)
  }
}

/** [scanV2RecordEntries 拆分] workflow 域 v2 条目收编（runId/recordPath 键守卫归本层）。 */
function scanWorkflowV2Entry(data: unknown, result: V2EntryScan): void {
  const classification = classifyWorkflowRecordEntryData(data)
  if (classification.ok || classification.reason !== 'v2') return
  const v2 = classification.entry
  if (
    v2.kind === 'registered' &&
    typeof v2.runId === 'string' &&
    typeof v2.recordPath === 'string'
  ) {
    result.workflowRegistered.set(v2.runId, v2)
  } else if (v2.kind === 'settled' && typeof v2.runId === 'string') {
    result.workflowSettled.set(v2.runId, v2)
  }
}

/**
 * entry 批 → v2 注册/终态条目（classify 单源判 v/kind，字段守卫归本层）。
 *
 * 同 id 后到覆盖（append-only 语义：注册条目恰一条、终态条目收编补写同形态）。
 * 词表外形态（future-v / unknown-kind）静默跳过——坏行宽容，不炸投影。
 */
export function scanV2RecordEntries(entries: readonly unknown[]): V2EntryScan {
  const result: V2EntryScan = {
    subagentRegistered: new Map(),
    subagentSettled: new Map(),
    workflowRegistered: new Map(),
    workflowSettled: new Map(),
  }
  for (const entry of entries) {
    if (typeof entry !== 'object' || entry === null) continue
    const e = entry as { type?: unknown; customType?: unknown; data?: unknown }
    if (e.type !== 'custom') continue
    if (e.customType === SUBAGENT_RECORD_CUSTOM_TYPE) {
      scanSubagentV2Entry(e.data, result)
    } else if (e.customType === WORKFLOW_RECORD_CUSTOM_TYPE) {
      scanWorkflowV2Entry(e.data, result)
    }
  }
  return result
}

// ── 合并仲裁纯函数（事件源胜出 / 窗外条目兜底）─────


/** 秒→ms 换算常数（elapsedSeconds 秒契约 ← startedAt/endedAt ms 差值）。 */
const MS_PER_SECOND = 1000

function deriveElapsedSeconds(
  startedAt: number | undefined,
  endedAt: number | undefined,
): number | undefined {
  return startedAt !== undefined && endedAt !== undefined && endedAt >= startedAt
    ? Math.round((endedAt - startedAt) / MS_PER_SECOND)
    : undefined
}

/**
 * [projectV2Subagent 拆分] status 两态判据（事件源胜出仲裁的字段级子函数）。
 *
 * status 是两态判据不是终局吸收位判据：轮终收条（record-execution-idle，v1 权威词
 * idle 同源）与 reopened（CAS 只接受 idle、不翻 running）都映射 idle；不能用
 * roundIdle 在场判 idle（round-started 不清 roundIdle），以 lastEvent.type 判。
 * fold 在场（含事件文件）时由 fold 定态；窗外无 fold 时终态条目兜底。
 */
function resolveSubagentStatus(
  fold: RecordEventFoldState | undefined,
  settledEntry: SubagentRecordSettledEntryData | undefined,
): SubagentRecord['status'] {
  if (fold === undefined) {
    return settledEntry !== undefined ? 'idle' : 'running'
  }
  const lastType = fold.lastEvent?.type
  if (fold.settled !== undefined || lastType === 'record-execution-idle' || lastType === 'record-reopened') {
    return 'idle'
  }
  return 'running'
}

/**
 * [projectV2Subagent 拆分] 停因供源（随 status 判据同构分流，v1 写侧语义延续）：
 * settled 终局停因 → 轮终收条停因（lastEvent 为 round-idle 时 roundIdle 即最新收条）
 * → reopened 窗口展示词（事件词表 record-reopened 无停因载荷，由 lastEvent.type 映射
 * ——对齐 v1 markReopenedImpl 写 stopReason='reopened'）；在飞（round-started /
 * created / bound）轮始清点无停因——roundIdle/settledEntry 的旧值不得透传（v1
 * markRoundStartedImpl 上轮停因随轮始清点 + isOccupied 的 stopReason 子句依赖；
 * F2-1：第二轮 running + 「completed」矛盾组合即旧值透传所致）。
 */
function resolveSubagentStopReason(
  fold: RecordEventFoldState | undefined,
  settled: RecordEventFoldState['settled'],
  roundIdle: RecordEventFoldState['roundIdle'],
  settledEntry: SubagentRecordSettledEntryData | undefined,
): string | undefined {
  if (fold === undefined) return settledEntry?.stopReason
  if (settled !== undefined) return settled.stopReason
  const lastType = fold.lastEvent?.type
  if (lastType === 'record-execution-idle') return roundIdle?.stopReason
  if (lastType === 'record-reopened') return 'reopened'
  return undefined
}

/**
 * [projectV2Subagent 拆分] error 供源（与 stopReason 分流同构，W1 终态同步 F2-2
 * 裁决）：settled 终局原文 → 轮终失败收条（round-started 后 lastEvent 非
 * round-idle，上轮失败原文随轮始清点语义不透传——对齐 v1 markRoundStartedImpl
 * 清残留死因）→ 条目面兜底（fold 缺席 = 事件流未接线的旧实体）。
 */
function resolveSubagentError(
  fold: RecordEventFoldState | undefined,
  settled: RecordEventFoldState['settled'],
  roundIdle: RecordEventFoldState['roundIdle'],
  settledEntry: SubagentRecordSettledEntryData | undefined,
): string | undefined {
  if (fold === undefined) return settledEntry?.error
  if (settled !== undefined) return settled.error
  if (fold.lastEvent?.type === 'record-execution-idle') return roundIdle?.error
  return undefined
}

/**
 * [projectV2Subagent 拆分] result 供源（W1 轮终粒度裁决：record-execution-idle 携带
 * result 摘要锚，承接 v1 U8b 轮终 result 显示信号）：轮终收条晚于终局面（settled
 * 已被 reopened / round-started 清除，或 roundIdle.seq 更新）时轮终摘要胜出——
 * 否则终局面优先（v2 终态条目全文是 D1 唯一全文落点，摘要锚兜底）。
 */
function resolveSubagentResult(
  settled: RecordEventFoldState['settled'],
  roundIdle: RecordEventFoldState['roundIdle'],
  settledEntry: SubagentRecordSettledEntryData | undefined,
): string | undefined {
  if (roundIdle !== undefined && (settled === undefined || roundIdle.seq > settled.seq)) {
    return roundIdle.resultSummary ?? settledEntry?.result ?? settled?.resultSummary
  }
  return settledEntry?.result ?? settled?.resultSummary
}

/**
 * [projectV2Subagent 拆分] 统计字段归并：settled 终局 → 轮终收条（roundIdle）→
 * 条目面兜底（事件 fold 缺席 = 事件流未接线的旧实体）。
 */
function resolveSubagentStats(
  settled: RecordEventFoldState['settled'],
  roundIdle: RecordEventFoldState['roundIdle'],
  settledEntry: SubagentRecordSettledEntryData | undefined,
): { turns: number | undefined; totalTokens: number | undefined } {
  return {
    turns: settled?.turns ?? roundIdle?.turns ?? settledEntry?.turns,
    totalTokens:
      settled?.totalTokens ?? roundIdle?.totalTokens ?? settledEntry?.totalTokens,
  }
}

/**
 * [projectV2Subagent 拆分] 绑定半边归并：engine 绑定（record-bound 事件）优先，
 * 条目面兜底；sessionFile 同构（bound 携带则胜出，null 为契约缺省）。engineHandle
 * 两侧形态不同（bound = 结构化 sessionRef 整体透传，entry = 同形字符串）——返回
 * 类型按原组装表达式自然推导（union），不在此窄化。
 */
function resolveSubagentBinding(
  bound: RecordEventFoldState['bound'],
  settledEntry: SubagentRecordSettledEntryData | undefined,
) {
  return {
    sessionFile: bound?.sessionFile ?? settledEntry?.sessionFile ?? null,
    engine: bound?.engine ?? settledEntry?.engine,
    engineHandle: bound?.engineHandle ?? settledEntry?.engineHandle,
  }
}

/**
 * [projectV2Subagent 拆分] 模型与派发期来源标注归并：settled 条目盖章值优先，回落
 * created 帧留痕 / 注册条目（创建期已知）；全缺（存量 record）= undefined。
 */
function resolveSubagentModelFields(
  registered: SubagentRecordRegisteredEntryData | undefined,
  settledEntry: SubagentRecordSettledEntryData | undefined,
  fold: RecordEventFoldState | undefined,
) {
  return {
    // 模型：settled 条目盖章值优先；running 期回落 created 帧留痕（创建期已知——
    // [subagent-detail-model-info] 运行中详情也能展示实际模型）。两者皆缺 = 未指定。
    model: settledEntry?.model ?? fold?.identity?.model,
    // 派发期模型来源（subagent-detail-model-info 2026-10-15）：三源同值取先，
    // 全缺（存量 record）= undefined，读侧不展示来源标注。
    modelSource: settledEntry?.modelSource ?? fold?.identity?.modelSource ?? registered?.modelSource,
  }
}

/**
 * v2 subagent 实体的合并投影（事件源胜出仲裁的核心）。
 *
 * - 身份域：事件 fold 的 record-created（事实源）优先，注册条目兜底（事件源
 *   被清理的窗外实体）；两者皆缺（无身份锚点）返回 null——正常流注册条目先于
 *   终态条目落盘，终态单独在场属半写残形态。
 * - 运行态（status/stopReason/统计/engine 绑定）：事件 fold 优先；事件 fold 缺席
 *   （窗外）时终态条目兜底。
 * - 仅条目有的字段（model/thinkingLevel/result 全文）：条目填充——事件文件只存
 *   result 摘要锚（D3），全文唯一落点是 v2 终态条目。
 */
export function projectV2Subagent(
  registered: SubagentRecordRegisteredEntryData | undefined,
  settledEntry: SubagentRecordSettledEntryData | undefined,
  fold: RecordEventFoldState | undefined,
): SubagentRecord | null {
  const identity: RecordCreatedEvent | SubagentRecordRegisteredEntryData | undefined =
    fold?.identity ?? registered
  if (identity === undefined) return null
  const settled = fold?.settled
  const roundIdle = fold?.roundIdle
  const startedAt = identity.startedAt
  const endedAt = settled?.endedAt ?? settledEntry?.endedAt
  const stats = resolveSubagentStats(settled, roundIdle, settledEntry)
  const binding = resolveSubagentBinding(fold?.bound, settledEntry)
  const modelFields = resolveSubagentModelFields(registered, settledEntry, fold)
  return {
    subagentId: identity.id,
    sessionFile: binding.sessionFile,
    agent: identity.agent,
    slug: identity.slug,
    task: identity.task,
    status: resolveSubagentStatus(fold, settledEntry),
    stopReason: resolveSubagentStopReason(fold, settled, roundIdle, settledEntry),
    turns: stats.turns,
    totalTokens: stats.totalTokens,
    model: modelFields.model,
    modelSource: modelFields.modelSource,
    thinkingLevel: settledEntry?.thinkingLevel,
    startedAt,
    endedAt,
    elapsedSeconds: deriveElapsedSeconds(startedAt, endedAt),
    error: resolveSubagentError(fold, settled, roundIdle, settledEntry),
    origin: identity.origin,
    parentRunId: identity.parentRunId,
    stepIndex: identity.stepIndex,
    engine: binding.engine,
    engineHandle: binding.engineHandle,
    result: resolveSubagentResult(settled, roundIdle, settledEntry),
    // [subagent-observability u3 F4] 轮收条事实 wire 透传（缺字段则红点判据走迁移期回落）。
    lastRound: resolveSubagentLastRound(roundIdle),
  }
}


/** 投影双源持有态（entry 源 + 事件源两域；v1 全量快照兼容层已删，登记 §3.3）。 */
export interface EventProjectionSources { // oe-exempt:20260929:framework:workflow/record 协议契约类型——ports 类型契约先行、单实现常态（dev-0.10.5 已验收代码 merge 带入）
  v2SubagentRegistered: Map<string, SubagentRecordRegisteredEntryData>
  v2SubagentSettled: Map<string, SubagentRecordSettledEntryData>
  v2WorkflowRegistered: Map<string, WorkflowRecordRegisteredEntryData>
  v2WorkflowSettled: Map<string, WorkflowRecordSettledEntryData>
  /** record 事件文件 fold（sa-id → 当前态）。 */
  recordFolds: Map<string, RecordEventFoldState>
  /** run journal fold（runId → core fold 检查点：状态半边 + 投影骨架半边，[W2 D7] 单源）。 */
  runFolds: Map<string, RunEventFoldCheckpoint>
}

export function initialEventProjectionSources(): EventProjectionSources {
  return {
    v2SubagentRegistered: new Map(),
    v2SubagentSettled: new Map(),
    v2WorkflowRegistered: new Map(),
    v2WorkflowSettled: new Map(),
    recordFolds: new Map(),
    runFolds: new Map(),
  }
}

/**
 * 双源单点合并（纯函数）：sources → 合并快照。
 *
 * - v2 subagent：事件 fold 的 record-created.rootSessionId === sessionId 才进
 *   投影（records 目录按 rootSessionId 分区——布局反转后每会话独立子目录，
 *   rootSessionId 是 record 域 session 归属权威）；v2 注册条目在 applyEntryBatch
 *   摄入侧按 rootSessionId 过滤（目录级隔离之外的防串会话双保险，保留）；终态条目
 *   与 事件 fold 的会话归属分别信任 append-only 文件同源性（注册先行）与
 *   record-created.rootSessionId 合并侧过滤（终态条目不携 rootSessionId）；
 * - v2 workflow：注册/终态条目在场（run 域定界）即投影，事件 fold 按同 runId
 *   合并（事件源胜出）；
 * - 步骤视图合并（W0 输入换源）：合并快照上跑 mergeWorkflowStepRecords 纯函数。
 */
export function mergeEventProjection(
  sources: EventProjectionSources,
  sessionId: string,
): { subagents: Map<string, SubagentRecord>; workflows: Map<string, WorkflowRunRecord> } {
  const subagents = mergeSubagentHalf(sources, sessionId)
  const workflows = mergeWorkflowHalf(sources)

  // W0 输入换源：合并快照上做步骤视图合并（① run 骨架 × ② record 状态）
  const mergedWorkflows = mergeWorkflowStepRecords(
    Array.from(workflows.values()),
    Array.from(subagents.values()),
  )
  for (const record of mergedWorkflows) {
    workflows.set(record.runId, record)
  }
  return { subagents, workflows }
}

/** [mergeEventProjection 拆分] subagent 半边：v2 三源 id 并集投影（v1 冻结层已删）。 */
function mergeSubagentHalf(
  sources: EventProjectionSources,
  sessionId: string,
): Map<string, SubagentRecord> {
  const subagents = new Map<string, SubagentRecord>()
  const v2Ids = new Set<string>()
  for (const id of sources.v2SubagentRegistered.keys()) v2Ids.add(id)
  for (const id of sources.v2SubagentSettled.keys()) v2Ids.add(id)
  sources.recordFolds.forEach((fold, id) => { if (fold.identity !== undefined) v2Ids.add(id) })
  for (const id of v2Ids) {
    const fold = sources.recordFolds.get(id)
    // 事件源的 session 归属过滤：fold 有身份但 rootSessionId 非本会话 → 排除
    if (fold?.identity !== undefined && fold.identity.rootSessionId !== sessionId) {
      continue
    }
    const record = projectV2Subagent(
      sources.v2SubagentRegistered.get(id),
      sources.v2SubagentSettled.get(id),
      fold,
    )
    if (record !== null) subagents.set(id, record)
  }
  return subagents
}

/** [mergeEventProjection 拆分] workflow 半边：v2 条目定界 × 事件 fold 合并（v1 冻结层已删）。 */
function mergeWorkflowHalf(sources: EventProjectionSources): Map<string, WorkflowRunRecord> {
  const workflows = new Map<string, WorkflowRunRecord>()
  const v2RunIds = new Set<string>()
  for (const runId of sources.v2WorkflowRegistered.keys()) v2RunIds.add(runId)
  for (const runId of sources.v2WorkflowSettled.keys()) v2RunIds.add(runId)
  for (const runId of v2RunIds) {
    const record = projectV2Workflow(
      sources.v2WorkflowRegistered.get(runId),
      sources.v2WorkflowSettled.get(runId),
      sources.runFolds.get(runId),
    )
    if (record !== null) workflows.set(runId, record)
  }
  return workflows
}

// ── 有状态投影（推送喂入 + 冷读 + 单点合并）────────────────────

function recordIdOfFilename(filename: string): string {
  return filename.endsWith(RECORD_EVENTS_SUFFIX)
    ? filename.slice(0, -RECORD_EVENTS_SUFFIX.length)
    : filename
}

/** 删档降级的逐键清理（dropDomainState 三处同构循环收敛）：删全部 stale 键，返回是否有删除。 */
function deleteStaleKeys<K>(map: Map<K, unknown>, stale: (key: K) => boolean): boolean {
  let deleted = false
  for (const key of [...map.keys()]) {
    if (stale(key)) {
      map.delete(key)
      deleted = true
    }
  }
  return deleted
}

function runIdOfFilename(filename: string): string {
  return filename.endsWith(RUN_EVENTS_SUFFIX)
    ? filename.slice(0, -RUN_EVENTS_SUFFIX.length)
    : filename
}

export interface SessionEventProjectionOptions { // oe-exempt:20260929:framework:workflow/record 协议契约类型——ports 类型契约先行、单实现常态（dev-0.10.5 已验收代码 merge 带入）
  /** 本会话 id（record 域 rootSessionId 过滤的归属键）。 */
  sessionId: string
  /** record 事件文件目录（`<root>/<sessionId>/subagents/records/`，推导源 = getSubagentRecordsDir / shared getSessionSubagentRecordsDir，rootSessionId 分区）；undefined = 无 事件源（entry-only 降级形态）。 */
  recordsDir: string | undefined
  /** run journal 目录（`<root>/<sessionId>/workflow/runs/`，推导源 = resolvePiWorkflowRunsDir / shared getSessionWorkflowRunsDir）；undefined = 无 事件源。 */
  runJournalDir: string | undefined
  /** 投影变更回调（事件源驱动的发布腿；entry 批路径由调用方统一发布，本回调被抑制）。 */
  onProjectionChange: () => void
}

/**
 * 每会话 事件投影：entry 源（applyEntryBatch）与 事件源（推送喂入 + 冷读）双源
 * 喂入，单点合并成 subagents/workflows 快照。
 *
 * 冷启动协议：构造后调用方先 applyEntryBatch（会话文件流式扫描或 get_entries
 * 全量）再 attach()（全目录冷读）——两源幂等，次序不敏感。事件源目录缺席
 * （会话 meta 不可得，如 pi 延迟写入窗口）→ 无事件源的 entry-only 降级投影，
 * 行为退化为 entry 通道单源。
 *
 * 推送喂入（applyJournalReport）的水位与去重（设计 §3.3）：per 文件持两个水位
 * ——字节偏移（只经实际文件读取推进 = 补读起点）+ 域 fold 内置的 seq 单调守卫
 * （已折叠最大 seq = 去重判据）。报告只携带事件本体，重复投递构造性幂等。
 */
export class SessionEventProjection {
  readonly sources: EventProjectionSources = initialEventProjectionSources()
  /** 合并快照（每次重算整体替换；读请求唯一数据源）。 */
  subagents: Map<string, SubagentRecord> = new Map()
  workflows: Map<string, WorkflowRunRecord> = new Map()

  private readonly sessionId: string
  private recordsDir: string | undefined
  private runJournalDir: string | undefined
  private readonly onProjectionChange: () => void
  private disposed = false
  /** entry 批应用期间的回调抑制（发布归调用方统一执行）。 */
  private applyingEntryBatch = false
  /**
   * [U3 异步整建通道] 旁路构建期的回调抑制（与 applyingEntryBatch 同款门语义）：
   * 异步整建任务构建新实例期间实例不在 cache 上（无发布观察者），attach 冷读的
   * fireChange 全程静默——切换后的首次发布由调用方原子切换路径统一执行（信号恰
   * 一次的载体，V4/RL3）。
   */
  private buildingSilently = false

  /** 补读起点水位：fileKey → 字节偏移（只落在完整行边界；只经 readEventTail 推进）。 */
  private readonly recordOffsets = new Map<string, number>()
  private readonly runOffsets = new Map<string, number>()
  /** fold 末事件 ts 水位：fileKey → 已应用事件的最大 ts（终局条目补读触发的判据半边）。 */
  private readonly recordLastEventTs = new Map<string, number>()
  private readonly runLastEventTs = new Map<string, number>()
  /** 终局条目补读的 attempted 水位：fileKey → 已触发补读时的条目时点（同值只触发一次）。 */
  private readonly finalCatchupAttempted = new Map<string, number>()

  constructor(opts: SessionEventProjectionOptions) {
    this.sessionId = opts.sessionId
    this.recordsDir = opts.recordsDir
    this.runJournalDir = opts.runJournalDir
    this.onProjectionChange = opts.onProjectionChange
  }

  // ── U1-lite 批加载（设计 §7.3 / D10：冷读与增量补读期间抑制发布、批末一次）────
  //
  // 与既有 applyingEntryBatch 同款标志形态（D10 原文；嵌套补读——recompute →
  // checkFinalEntryCatchup → readFromOffset → applyEvents → fireChange——天然被
  // 同一标志覆盖）：批内 fireChange 只记账不发，批末有记账才补发一次——冷读 N 个
  // 事件文件从 N 次发布合为 1 次（A4「推送帧数 = 1」的机器面）。过渡期机制：随
  // 重写 M5 旧派生视图退场而删除（§3.4 M1 / §6.10）。
  private batchLoading = false
  private pendingChangeInBatch = false

  /**
   * 「批进行中」标志读取口（D10 additive 协议字段的数据源；getSubagents 等读 RPC /
   * 推送帧构造点消费）。同步单线程下读点在批外恒 false；语义完整性保留（未来冷读
   * 分片化后批窗口跨越 await，读点即可见 true）。
   */
  isBatchLoading(): boolean {
    return this.batchLoading
  }

  /** 开批：置位抑制标志（幂等，嵌套开批不重置记账）。 */
  private beginBatch(): void {
    this.batchLoading = true
  }

  /** 闭批：批内有被抑制的变更 → 补发一次发布（批末一次全量快照语义）。 */
  private endBatch(): void {
    this.batchLoading = false
    if (this.pendingChangeInBatch) {
      this.pendingChangeInBatch = false
      this.fireChange()
    }
  }
  /**
   * entry 批应用（v2 条目分类 → 源持有态；fullRebuild = 游标全量重拉，entry 源
   * 整体重置为新基线，事件源不动——事件流 是事实源，不随 entry 游标自愈重置）。
   *
   * v2 注册条目按 rootSessionId 定界摄入（records 目录按 rootSessionId 分区——
   * 布局反转后每会话独立子目录，注册条目是本会话实体登记簿；摄入过滤保留为
   * 防串会话双保险）；终态条目/快照不携 rootSessionId，信任 append-only 文件
   * 归属（同文件内注册先行）。
   */
  applyEntryBatch(entries: readonly unknown[], opts?: { fullRebuild?: boolean }): void {
    if (this.disposed) return
    const fullRebuild = opts?.fullRebuild === true
    this.applyingEntryBatch = true
    try {
      if (fullRebuild) {
        this.sources.v2SubagentRegistered.clear()
        this.sources.v2SubagentSettled.clear()
        this.sources.v2WorkflowRegistered.clear()
        this.sources.v2WorkflowSettled.clear()
      }
      const v2 = scanV2RecordEntries(entries)
      v2.subagentRegistered.forEach((reg, id) => {
        if (reg.rootSessionId === this.sessionId) this.sources.v2SubagentRegistered.set(id, reg)
      })
      v2.subagentSettled.forEach((s, id) => this.sources.v2SubagentSettled.set(id, s))
      v2.workflowRegistered.forEach((reg, runId) => this.sources.v2WorkflowRegistered.set(runId, reg))
      v2.workflowSettled.forEach((s, runId) => this.sources.v2WorkflowSettled.set(runId, s))
      this.recompute()
    } finally {
      this.applyingEntryBatch = false
    }
  }

  /**
   * 事件源冷启动 / 手动收敛入口（幂等）：全目录扫读（首次 = 从 0 全量冷读，此后
   * 从各文件字节偏移续读）。推送通道断连（pi 进程死亡 → 重开 session）后的收敛
   * 路径——journal 是磁盘上的事实源，冷读即恢复读。
   *
   * [U1-lite] 冷读全程批加载（beginBatch/endBatch）：批内逐文件 fold 的发布被抑制，
   * 批末一次补发——冷读期推送量 O(N) → O(1)。
   */
  attach(): void {
    this.beginBatch()
    try {
      this.coldReadDomain('record')
      this.coldReadDomain('run')
    } finally {
      this.endBatch()
    }
  }

  /**
   * [U1 续读化 D1/D2] 查询通道事件域核对（双向对账；查询核对入口在 session-records
   * reconcileProjectionOnQuery，主文件 size/游标核对与事件域核对在查询轮内同批执行——
   * 事件目录核对独立于主文件信号，「只动事件目录不动主文件」的跨实例写盘形态由此捕获）。
   *
   * 正向：readdir 在册文件逐文件 size/游标比对——size === 游标零读零重算（稳态零成本，
   * 目录级单次 stat 检不出既有事件文件被追加，核对粒度必须落到逐文件，D2）；size 变化
   * 交 readFromOffset（增大续读增量段；变小由 readEventTail truncated 分支从 0 全量
   * 重读 + fold 重置）；无游标的新文件（另一实例新建）全量冷读。
   *
   * 反向（删档形态，保留维护轮 / 主会话级联删除编排中途崩溃窗口 / btw 线删除等已裁
   * 语义）：游标/fold 在册而 readdir 成功且清单无该文件 = 判定事件文件被删除或裁撤
   * → 该记录派生降级 entry-source-only：游标与 fold 状态失效清理（v2 条目属 entry 源
   * 保留），不重建整表、删档记录不发生派生态无限滞留。
   *
   * 缺席判定读错分通道（D2）：readdir 抛错不判删档——目录级 ENOENT（目录整体缺席）
   * 对派生态在册的记录按全部事件文件缺席落反向分支（级联删除崩溃窗口的承接形态），
   * EACCES/EIO 等 IO 真故障 warn 留痕、跳过本轮反向比对（下轮查询重试）。冷读路径
   * coldReadDomain 的目录缺席静默空读是首建缺省语义，不沿用为反向分支判定形态。
   */
  reconcileEventSources(): void {
    if (this.disposed) return
    this.reconcileDomain('record')
    this.reconcileDomain('run')
  }

  /** 事件源是否已完整接线（两域目录均非 undefined）——降级投影升级腿的判定面。
   *  [session-store-layout-inversion 回归修复] recordsDir 换根后不依赖 meta（无条件
   *  注入），降级投影唯一缺席域 = runJournalDir（meta 缺席窗口）；原「任一目录非
   *  undefined」判据在此形态下恒真 → 升级腿恒早退，run 域 fold 通道终身死亡（即
   *  降级闩死修复要防的形态）。判据收紧为两域齐备，缺席域由升级腿补接线。 */
  hasEventSources(): boolean {
    return this.recordsDir !== undefined && this.runJournalDir !== undefined
  }

  /**
   * [降级闩死修复 2026-10-02] 迟到事件源补接线（幂等，disposed 安全）：meta 缺席时
   * 建出的 entry-only 降级投影，meta 可得后由升级腿补目录并重跑 attach 冷读（seq
   * 守卫去重，entry 批与 fold 状态原位保留）；已接线 = 零成本早退。
   */
  attachEventSources(dirs: { recordsDir?: string; runJournalDir?: string }): void {
    if (this.disposed) return
    if (this.recordsDir === undefined) this.recordsDir = dirs.recordsDir
    if (this.runJournalDir === undefined) this.runJournalDir = dirs.runJournalDir
    this.attach()
  }

  dispose(): void {
    this.disposed = true
  }

  /**
   * 推送喂入入口（event-push-channel 实时路径）：journal 写入方经 marker 通道推
   * 报告 → 本方法。流程（设计 §3.3）：
   * 1. 报告事件经域行解析器校验（与文件冷读同一解析器——喂入源换轨后判定面单源，
   *    坏事件跳过不炸投影）；
   * 2. 缺口判定：报告内最小带 seq 事件 > 已折叠最大 seq + 1 → 本地补读（从字节
   *    偏移 readEventTail 到文件尾——补读覆盖报告事件本体，fold seq 守卫去重）；
   * 3. 无缺口 → 报告事件直接 fold（重复投递幂等）。
   *
   * 返回是否应用（供 adapter 生效回执判定）：事件源目录缺席（entry-only 降级）=
   * 无法应用 → false（不 ack，写侧失败折叠）。
   */
  applyJournalReport(report: SubagentJournalReport): boolean {
    if (this.disposed) return false
    const domain = report.domain
    const id = report.fileKey
    if ((domain === 'record' ? this.recordsDir : this.runJournalDir) === undefined) return false
    const events = this.validateReportEvents<RecordEvent | WorkflowRunEvent>(report, domain === 'record' ? parseRecordEventFileLine : parseWorkflowRunEventFileLine)
    if (events.length === 0) return true // 坏事件帧：消费但零应用（写侧已获 ack，无丢失面）
    // 缺口判定（无 seq 事件不参与——报告全为无 seq 存量行时直接 fold，状态机幂等）
    const seqs = events.map((e) => (e as { seq?: unknown }).seq).filter((s): s is number => typeof s === 'number')
    const watermark = domain === 'record' ? (this.sources.recordFolds.get(id)?.lastSeq ?? 0) : (this.sources.runFolds.get(id)?.lastSeq ?? 0)
    const minSeq = seqs.length > 0 ? Math.min(...seqs) : undefined
    if (minSeq !== undefined && minSeq > watermark + 1) {
      // 缺口：从字节偏移补读到文件尾（覆盖报告事件——它们已在盘上），fold 去重。
      // [U1-lite] 增量补读同批加载语义（D10「冷读/增量补读期间抑制发布、批末一次」）：
      // 补读链内 recompute → checkFinalEntryCatchup → readFromOffset 的嵌套发布
      // 被同一标志覆盖，批末一次补发。
      this.beginBatch()
      try {
        this.readFromOffset(domain, id)
      } finally {
        this.endBatch()
      }
    } else {
      this.applyEvents(domain, id, events)
    }
    return true
  }

  /** 报告事件逐条过域行解析器（JSON.stringify 后与文件行走同一解析——判定面单源）。 */
  private validateReportEvents<T>(
    report: SubagentJournalReport,
    parseLine: (line: string) => T | undefined,
  ): T[] {
    const events: T[] = []
    let skipped = 0
    for (const event of report.events) {
      const parsed = parseLine(JSON.stringify(event))
      if (parsed === undefined) skipped += 1
      else events.push(parsed)
    }
    if (skipped > 0) {
      console.warn(`[events-projection] journal report skipped ${skipped} invalid events: ${report.domain}/${report.fileKey}`)
    }
    return events
  }

  /** 单域全目录冷读（attach 的实现半边；目录缺失 = 静默空读——事件源未落盘的缺省语义。
   *  注意：该缺省只服务首建冷读，查询核对的反向分支（删档判定）不沿用此形态——
   *  分通道语义见 reconcileDomain。 */
  private coldReadDomain(domain: 'record' | 'run'): void {
    const dir = domain === 'record' ? this.recordsDir : this.runJournalDir
    if (dir === undefined || this.disposed) return
    const suffix = domain === 'record' ? RECORD_EVENTS_SUFFIX : RUN_EVENTS_SUFFIX
    let entries: string[]
    try {
      entries = readdirSync(dir)
    } catch {
      return // 目录未创建（尚无任何 journal）——推送到达时按缺口补读路径冷起
    }
    for (const name of entries) {
      if (!name.endsWith(suffix)) continue
      this.readFromOffset(domain, domain === 'record' ? recordIdOfFilename(name) : runIdOfFilename(name))
    }
  }

  /** reconcileDomain 的单域实现半边（正向逐文件 size/游标比对 + 反向删档分支，见 reconcileEventSources）。 */
  private reconcileDomain(domain: 'record' | 'run'): void {
    const dir = domain === 'record' ? this.recordsDir : this.runJournalDir
    if (dir === undefined || this.disposed) return
    const suffix = domain === 'record' ? RECORD_EVENTS_SUFFIX : RUN_EVENTS_SUFFIX
    let names: string[]
    try {
      names = readdirSync(dir)
    } catch (e) {
      if (isEnoent(e)) {
        // 目录整体缺席 ∧ 派生态在册 → 全部在册事件文件缺席 = 删档降级（级联删除崩溃窗口承接）
        this.dropDomainState(domain, new Set<string>())
        return
      }
      // EIO/EACCES 等 IO 真故障：不判删档（D2 分通道语义），warn 留痕、下轮查询重试
      console.warn(
        `[events-projection] ${domain} domain reconcile readdir failed, kept fold state (not a deletion signal; retries on next query): ` +
        `${e instanceof Error ? e.message : String(e)}`,
      )
      return
    }
    const offsets = domain === 'record' ? this.recordOffsets : this.runOffsets
    const seen = new Set<string>()
    for (const name of names) {
      if (!name.endsWith(suffix)) continue
      const id = domain === 'record' ? recordIdOfFilename(name) : runIdOfFilename(name)
      seen.add(id)
      if (offsets.has(id)) {
        let size: number
        try {
          size = statSync(join(dir, name)).size
        } catch {
          continue // stat 失败：本轮跳过该文件（下轮重试；不判删档不重建）
        }
        if (size === offsets.get(id)) continue // 零重算零读（稳态零成本）
      }
      // 新文件全量冷读 / size 变化续读增量（截断由 readEventTail truncated 分支全量重读 + fold 重置）
      this.readFromOffset(domain, id)
    }
    this.dropDomainState(domain, seen)
  }

  /**
   * [U1 反向分支] 游标/fold 在册而核对清单无该文件 → 删档降级：游标与 fold（含
   * lastEventTs / 终局条目补读 attempted 水位）失效清理。v2 条目（entry 源）保留 =
   * entry-source-only 降级投影（列表按 entry 末态构建，projectV2Subagent 的
   * fold === undefined 分支）。有清理才重算发变更（零删档稳态零帧）。
   */
  private dropDomainState(domain: 'record' | 'run', seen: ReadonlySet<string>): void {
    if (this.disposed) return
    const offsets = domain === 'record' ? this.recordOffsets : this.runOffsets
    const folds = domain === 'record' ? this.sources.recordFolds : this.sources.runFolds
    const lastTs = domain === 'record' ? this.recordLastEventTs : this.runLastEventTs
    const prefix = domain === 'record' ? 'record:' : 'run:'
    const stale = (id: string): boolean => !seen.has(id)
    // offsets/folds 删除才算 changed（lastTs 是派生水位，单独清理不计入——
    // 零删档稳态零帧语义以 offsets/folds 为判据）。三者都必须执行（不可短路——
    // offsets 有删除时 folds/lastTs 的清理仍要发生）
    const offsetsChanged = deleteStaleKeys(offsets, stale)
    const foldsChanged = deleteStaleKeys(folds, stale)
    const changed = offsetsChanged || foldsChanged
    deleteStaleKeys(lastTs, stale)
    for (const key of [...this.finalCatchupAttempted.keys()]) {
      if (key.startsWith(prefix) && stale(key.slice(prefix.length))) this.finalCatchupAttempted.delete(key)
    }
    if (!changed) return
    this.recompute()
    this.fireChange()
  }

  /**
   * 从字节偏移续读单文件到文件尾并 fold（冷读与缺口补读共用的唯一文件读入口）。
   * 文件变短（截断/重建）→ readEventTail 从 0 全量重读（truncated 语义）+ fold
   * 重置——重复行去重归域 fold。
   */
  private readFromOffset(domain: 'record' | 'run', id: string): void {
    const dir = domain === 'record' ? this.recordsDir : this.runJournalDir
    if (dir === undefined || this.disposed) return
    const suffix = domain === 'record' ? RECORD_EVENTS_SUFFIX : RUN_EVENTS_SUFFIX
    const filePath = join(dir, id + suffix)
    const offsets = domain === 'record' ? this.recordOffsets : this.runOffsets
    const chunk =
      domain === 'record'
        ? readEventTail(filePath, offsets.get(id) ?? 0, parseRecordEventFileLine, isRecordEventHeaderLine)
        : readEventTail(filePath, offsets.get(id) ?? 0, parseWorkflowRunEventFileLine)
    offsets.set(id, chunk.nextOffset)
    // 截断/重建：fold 全量重放（域 fold seq 守卫下不重建也幂等——重建走保守路径）
    if (chunk.truncated) {
      if (domain === 'record') this.sources.recordFolds.delete(id)
      else this.sources.runFolds.delete(id)
    }
    if (chunk.skippedLines > 0) {
      // skippedLines 单通道含合法头行（每文件每生命周期至多 1 次，event-tail.ts
      // EventTailChunk 注释登记）——文案不写成纯 bad lines，防冷读大会话逐文件
      // 误报「坏行」稀释真坏行告警敏感度。
      console.warn(
        `[events-projection] ${domain} events skipped ${chunk.skippedLines} line(s) (header and/or bad lines): ${filePath}`,
      )
    }
    if (chunk.events.length > 0) this.applyEvents(domain, id, chunk.events)
  }

  private applyRecordEvents(id: string, events: readonly RecordEvent[]): void {
    if (this.disposed || events.length === 0) return
    const current = this.sources.recordFolds.get(id) ?? INITIAL_RECORD_EVENT_FOLD_STATE
    this.sources.recordFolds.set(id, foldRecordEvents([...events], current))
    this.advanceLastEventTs(this.recordLastEventTs, id, events)
    this.recompute()
    this.fireChange()
  }

  private applyRunEvents(id: string, events: readonly WorkflowRunEvent[]): void {
    if (this.disposed || events.length === 0) return
    // [W2 D7] fold 单源：core foldRunEventCheckpoint 增量接续（既有 checkpoint 为
    // 初值；seq 守卫去重 + 坏帧保守停帧归 core 单点）。坏帧出声（warn 归消费方
    // 注入——停帧后骨架停在最近一致态，截断重建走 truncated 清 fold 全量重放）。
    const current = this.sources.runFolds.get(id) ?? INITIAL_RUN_EVENT_FOLD
    const warnBroken = (err: unknown, lastType: string): void => {
      console.warn(`[events-projection] run journal fold stopped at a broken frame (runId=${id}, lastType=${lastType}): ${err instanceof Error ? err.message : String(err)}`)
    }
    this.sources.runFolds.set(id, foldRunEventCheckpoint(events, warnBroken, current))
    this.advanceLastEventTs(this.runLastEventTs, id, events)
    this.recompute()
    this.fireChange()
  }

  private applyEvents(domain: 'record' | 'run', id: string, events: readonly (RecordEvent | WorkflowRunEvent)[]): void {
    if (domain === 'record') this.applyRecordEvents(id, events as readonly RecordEvent[])
    else this.applyRunEvents(id, events as readonly WorkflowRunEvent[])
  }

  /** fold 末事件 ts 水位推进（事件批内最大 ts——终局条目补读触发的判据半边）。 */
  private advanceLastEventTs(
    target: Map<string, number>,
    id: string,
    events: readonly { ts?: unknown }[],
  ): void {
    let max = target.get(id) ?? 0
    for (const event of events) if (typeof event.ts === 'number' && event.ts > max) max = event.ts
    target.set(id, max)
  }

  /**
   * 终局条目补读触发（设计 §3.3 终局一致性，D6）：终态条目（entry 通道）在场而
   * 事件 fold 缺终局事件行、且条目时点晚于 fold 末事件 ts → 触发一次该文件补读。
   * 判定单点 = recompute（entry 源与事件源两半都在场后才有意义）；同一条目时点
   * 只触发一次（attempted 水位——补读后条件仍在 = journal 确实无后续事件，防读循环）。
   */
  private checkFinalEntryCatchup(): void {
    // run 域：done 条目 → 缺 run-settled 帧；interrupted 条目 → 缺 run-interrupted 帧
    this.sources.v2WorkflowSettled.forEach((entry, runId) => {
      const fold = this.sources.runFolds.get(runId)
      if (fold === undefined || this.runJournalDir === undefined) return
      const terminalFolded =
          entry.status === 'done' ? fold.runSettled !== undefined
            : entry.status === 'interrupted' ? fold.state.lifecycle === 'interrupted'
              : true // 未知 status：不触发（条目词表外形态交仲裁层兜底）
      if (terminalFolded || this.finalCatchupAttempted.get(`run:${runId}`) === entry.settledAt) return
      if ((this.runLastEventTs.get(runId) ?? 0) >= entry.settledAt) return
      this.finalCatchupAttempted.set(`run:${runId}`, entry.settledAt)
      this.readFromOffset('run', runId)
    })
    // record 域：终态条目在场而 fold 缺 record-settled 帧（record 域同构判据）
    this.sources.v2SubagentSettled.forEach((entry, id) => {
      const fold = this.sources.recordFolds.get(id)
      if (fold === undefined || this.recordsDir === undefined) return
      if (fold.settled !== undefined || this.finalCatchupAttempted.get(`record:${id}`) === entry.endedAt) return
      if ((this.recordLastEventTs.get(id) ?? 0) >= entry.endedAt) return
      this.finalCatchupAttempted.set(`record:${id}`, entry.endedAt)
      this.readFromOffset('record', id)
    })
  }

  /** 单点合并重算（合并快照整体替换）+ 终局条目补读判定（两源都在场后判定）。 */
  private recompute(): void {
    const merged = mergeEventProjection(this.sources, this.sessionId)
    this.subagents = merged.subagents
    this.workflows = merged.workflows
    this.checkFinalEntryCatchup()
  }

  private fireChange(): void {
    // [合并裁决] 两侧发布静默门组合：buildingSilently = theirs（U3 异步整建通道）构建期
    // 静默；batchLoading/pendingChangeInBatch = ours（U1-lite）批加载窗口记账批末一次补发
    //（beginBatch/endBatch）。两个窗口互不重叠、各自机制字段在合并文件内齐备，条件叠加。
    if (this.applyingEntryBatch || this.buildingSilently || this.disposed) return
    // [U1-lite] 批加载窗口内的发布记账不发（批末一次补发，见 beginBatch/endBatch）。
    if (this.batchLoading) {
      this.pendingChangeInBatch = true
      return
    }
    this.onProjectionChange()
  }

  /**
   * [U3 异步整建通道] 旁路分片构建一个全新实例（截断重建后台化的实现半边；调度与
   * 原子切换在 session-records 的异步读入任务）。
   *
   * - entry 源：从 0 起按片续扫（每片 ≤ segmentBudgetBytes，片间 setTimeout(0) 让出
   *   事件循环——单片同步块有界，分片节奏单源 = scanRecordFamilyInSegments）；每片
   *   applyEntryBatch 即时并入（applyingEntryBatch 门天然静默，V4 全程无半态的载体：
   *   实例不在 cache 上，中间态无观察者）。
   * - 事件源：attach() 单块冷读（两域事件文件全量 fold；观测分布内 ≤ 14ms——D8
   *   真实存储树分布实测，成本大头在主文件 entry 源的分片侧）。构建期 buildingSilently
   *   门抑制 fireChange。
   * - 返回 promise：resolve = 构建完成（entryOffset = 游标；主文件超界 null = oversize
   *   回落语义，与 buildProjection 一致；planEntries = 扫描产出内的 plan-state 条目收集
   *   ——[U5 plan 冷路径归一 D6] 截断重写后 plan 派生的喂数：重写文件 = pi 内存条目全集，
   *   派生消费方在 session-records 原子切换点，实例本体不持 plan（plan 家族不进派生视图）），
   *   实例未接线发布——调用方核对缓存身份后原子切换；reject = 构建期读失败（游标未动、
   *   旧实例未动——调用方 warn 一条，恢复由下一次查询触发的核对重新调度，零重试定时器，
   *   ADR-0122）。
   */
  static buildInSegments(opts: {
    sessionId: string
    recordsDir?: string
    runJournalDir?: string
    /** 主会话文件路径（entry 源冷读素材；缺省 = meta 缺席降级形态，entry-only 构建） */
    sessionFilePath?: string
    segmentBudgetBytes: number
    /** 正式发布回调（构建期静默；原子切换后生效） */
    onProjectionChange: () => void
  }): { promise: Promise<{ projection: SessionEventProjection; entryOffset: number | null; planEntries: unknown[] }> } {
    const projection = new SessionEventProjection({
      sessionId: opts.sessionId,
      recordsDir: opts.recordsDir,
      runJournalDir: opts.runJournalDir,
      onProjectionChange: opts.onProjectionChange,
    })
    const promise = (async (): Promise<{ projection: SessionEventProjection; entryOffset: number | null; planEntries: unknown[] }> => {
      projection.buildingSilently = true
      try {
        let entryOffset: number | null
        const planEntries: unknown[] = []
        if (opts.sessionFilePath !== undefined) {
          let offset: number | null = 0
          for await (const scan of scanRecordFamilyInSegments(opts.sessionFilePath, 0, opts.segmentBudgetBytes)) {
            if (scan === null) {
              // 扫描字节上界外（oversize 回落）：游标 null（未读语义），与 buildProjection 同形；
              // 已应用的前片内容幂等留存，下一轮从 0 续读补齐
              offset = null
              break
            }
            projection.applyEntryBatch(scan.entries)
            collectPlanStateEntries(scan.entries, planEntries)
            offset = scan.nextOffset
            if (scan.truncated || !scan.hasMore) break
          }
          entryOffset = offset
        } else {
          entryOffset = null
        }
        projection.attach()
        return { projection, entryOffset, planEntries }
      } finally {
        projection.buildingSilently = false
      }
    })()
    return { promise }
  }
}

/**
 * [U5 plan 冷路径归一 D6] 扫描产出内 plan-state 条目的宽松收集（customType 粗滤，解析
 * 后的严格判定与派生归 scanPlanStateEntries 单源）：plan 家族不进派生视图（applyEntryBatch
 * 对未知 customType 零处理），收集仅为把续读链扫描产出上浮给 session-records 的 plan 派生
 * 挂点（首建/截断整建两处全量语义喂数）。
 */
function collectPlanStateEntries(entries: readonly unknown[], into: unknown[]): void {
  for (const entry of entries) {
    if (typeof entry === 'object' && entry !== null && (entry as { customType?: unknown }).customType === PLAN_STATE_CUSTOM_TYPE) {
      into.push(entry)
    }
  }
}
