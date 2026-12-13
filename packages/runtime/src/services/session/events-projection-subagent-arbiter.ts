/**
 * v2 subagent-record 合并仲裁纯函数族（自 events-projection 拆出——max-lines 上限
 * 顶满，同文件 run-line 拆分先例）：事件 fold 胜出 / 窗外终态条目兜底的字段级仲裁
 * 与 projectV2Subagent 派生视图装配。纯函数零 IO。
 */
import type { SubagentRecord } from '@taiji/shared'
import type { WorkflowRun as Workflow2Run } from '@zhushanwen/subagent-core/workflow2'
import {
  type RecordCreatedEvent,
  type RecordEventFoldState,
  type SubagentRecordRegisteredEntryData,
  type SubagentRecordSettledEntryData,
  type WorkflowRecordRegisteredEntryData,
  type WorkflowRecordSettledEntryData,
} from '@zhushanwen/subagent-core'
import { resolveSubagentLastRound } from './events-projection-last-round.js'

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
