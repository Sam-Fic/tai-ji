/**
 * v2 subagent-record 合并仲裁纯函数族（自 events-projection 拆出——max-lines 上限
 * 顶满，同文件 run-line 拆分先例）：事件 fold 胜出 / 窗外终态条目兜底的字段级仲裁
 * 与 projectV2Subagent 派生视图装配。纯函数零 IO。
 */
import type { Subagent } from '@taiji/shared'
import {
  type SubagentCreatedEvent,
  type SubagentEventFoldState,
  type SubagentRegisteredEntryData,
  type SubagentSettledEntryData,
} from '@zhushanwen/subagent-core'
import { resolveSubagentLastTurn } from './events-projection-last-turn.js'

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
 * status 是两态判据不是终局吸收位判据：轮终回执（subagent-turn-ended，v1 权威词
 * idle 同源）与 reopened（CAS 只接受 idle、不翻 running）都映射 idle；不能用
 * turnReceipt 在场判 idle（turn-started 不清 turnReceipt），以 lastEvent.type 判。
 * fold 在场（含事件文件）时由 fold 定态；窗外无 fold 时终态条目兜底。
 */
function resolveSubagentStatus(
  fold: SubagentEventFoldState | undefined,
  settledEntry: SubagentSettledEntryData | undefined,
): Subagent['status'] {
  if (fold === undefined) {
    return settledEntry !== undefined ? 'idle' : 'running'
  }
  const lastType = fold.lastEvent?.type
  if (fold.settled !== undefined || lastType === 'subagent-turn-ended' || lastType === 'subagent-reopened') {
    return 'idle'
  }
  return 'running'
}

/**
 * [projectV2Subagent 拆分] 停因供源（随 status 判据同构分流，v1 写侧语义延续）：
 * settled 终局停因 → 轮终回执停因（lastEvent 为 turn-ended 时 turnReceipt 即最新回执）
 * → reopened 窗口展示词（事件词表 subagent-reopened 无停因载荷，由 lastEvent.type 映射
 * ——对齐 v1 markReopenedImpl 写 stopReason='reopened'）；在飞（turn-started /
 * created）轮始清点无停因——turnReceipt/settledEntry 的旧值不得透传（v1
 * startTurnImpl 上轮停因随轮始清点 + isOccupied 的 stopReason 子句依赖；
 * F2-1：第二轮 running + 「completed」矛盾组合即旧值透传所致）。
 */
function resolveSubagentStopReason(
  fold: SubagentEventFoldState | undefined,
  settled: SubagentEventFoldState['settled'],
  turnReceipt: SubagentEventFoldState['turnReceipt'],
  settledEntry: SubagentSettledEntryData | undefined,
): string | undefined {
  if (fold === undefined) return settledEntry?.stopReason
  if (settled !== undefined) return settled.stopReason
  const lastType = fold.lastEvent?.type
  if (lastType === 'subagent-turn-ended') return turnReceipt?.stopReason
  if (lastType === 'subagent-reopened') return 'reopened'
  return undefined
}

/**
 * [projectV2Subagent 拆分] error 供源（与 stopReason 分流同构，W1 终态同步 F2-2
 * 裁决）：settled 终局原文 → 轮终失败回执（turn-started 后 lastEvent 非
 * turn-ended，上轮失败原文随轮始清点语义不透传——对齐 v1 startTurnImpl
 * 清残留死因）→ 条目面兜底（fold 缺席 = 事件流未接线的旧实体）。
 */
function resolveSubagentError(
  fold: SubagentEventFoldState | undefined,
  settled: SubagentEventFoldState['settled'],
  turnReceipt: SubagentEventFoldState['turnReceipt'],
  settledEntry: SubagentSettledEntryData | undefined,
): string | undefined {
  if (fold === undefined) return settledEntry?.error
  if (settled !== undefined) return settled.error
  if (fold.lastEvent?.type === 'subagent-turn-ended') return turnReceipt?.error
  return undefined
}

/**
 * [projectV2Subagent 拆分] result 供源（W1 轮终粒度裁决：subagent-turn-ended 携带
 * result 摘要锚，承接 v1 U8b 轮终 result 显示信号）：轮终回执晚于终局面（settled
 * 已被 reopened / turn-started 清除，或 turnReceipt.seq 更新）时轮终摘要胜出——
 * 否则终局面优先（v2 终态条目全文是 D1 唯一全文落点，摘要锚兜底）。
 */
function resolveSubagentResult(
  settled: SubagentEventFoldState['settled'],
  turnReceipt: SubagentEventFoldState['turnReceipt'],
  settledEntry: SubagentSettledEntryData | undefined,
): string | undefined {
  if (turnReceipt !== undefined && (settled === undefined || turnReceipt.seq > settled.seq)) {
    return turnReceipt.resultSummary ?? settledEntry?.result ?? settled?.resultSummary
  }
  return settledEntry?.result ?? settled?.resultSummary
}

/**
 * [projectV2Subagent 拆分] 统计字段归并：settled 终局 → 轮终回执（turnReceipt）→
 * 条目面兜底（事件 fold 缺席 = 事件流未接线的旧实体）。
 */
function resolveSubagentStats(
  settled: SubagentEventFoldState['settled'],
  turnReceipt: SubagentEventFoldState['turnReceipt'],
  settledEntry: SubagentSettledEntryData | undefined,
): { turns: number | undefined; totalTokens: number | undefined } {
  return {
    turns: settled?.turns ?? turnReceipt?.turns ?? settledEntry?.turns,
    totalTokens:
      settled?.totalTokens ?? turnReceipt?.totalTokens ?? settledEntry?.totalTokens,
  }
}

/**
 * [projectV2Subagent 拆分] 绑定半边归并：引擎锚（fold.anchor——created / turn-ended /
 * settled 锚字段归并，旧 bound 事件读侧折算同槽位）优先，条目面兜底；sessionFile 同构
 *（锚携带则胜出，null 为契约缺省）。engineHandle 两侧同形（结构化 sessionRef 整体
 * 透传）——投影出口剥 poolKey（[Batch C-8] 池抽象退役后的死键：存量旧事件/旧条目
 * 可能残留，wire 契约已删字段，透传即脏出站）。
 */
function resolveSubagentBinding(
  anchor: SubagentEventFoldState['anchor'],
  settledEntry: SubagentSettledEntryData | undefined,
) {
  const handle = anchor?.engineHandle ?? settledEntry?.engineHandle
  return {
    sessionFile: anchor?.sessionFile ?? settledEntry?.sessionFile ?? null,
    engine: anchor?.engine ?? settledEntry?.engine,
    engineHandle:
      handle === undefined
        ? undefined
        : { sessionRef: handle.sessionRef },
  }
}

/**
 * [projectV2Subagent 拆分] 模型与派发期来源标注归并：settled 条目盖章值优先，回落
 * created 事件留痕 / 注册条目（创建期已知）；全缺（存量子代理）= undefined。
 */
function resolveSubagentModelFields(
  registered: SubagentRegisteredEntryData | undefined,
  settledEntry: SubagentSettledEntryData | undefined,
  fold: SubagentEventFoldState | undefined,
) {
  return {
    // 模型：settled 条目盖章值优先；running 期回落 created 事件留痕（创建期已知——
    // [subagent-detail-model-info] 运行中详情也能展示实际模型）。两者皆缺 = 未指定。
    model: settledEntry?.model ?? fold?.identity?.model,
    // 派发期模型来源（subagent-detail-model-info 2026-10-15）：三源同值取先，
    // 全缺（存量子代理）= undefined，读侧不展示来源标注。
    modelSource: settledEntry?.modelSource ?? fold?.identity?.modelSource ?? registered?.modelSource,
  }
}

/**
 * v2 subagent 实体的合并投影（事件源胜出仲裁的核心）。
 *
 * - 身份域：事件 fold 的 subagent-created（事实源）优先，注册条目兜底（事件源
 *   被清理的窗外实体）；两者皆缺（无身份锚点）返回 null——正常流注册条目先于
 *   终态条目落盘，终态单独在场属半写残形态。
 * - 运行态（status/stopReason/统计/engine 绑定）：事件 fold 优先；事件 fold 缺席
 *   （窗外）时终态条目兜底。
 * - 仅条目有的字段（result 全文）：条目填充——事件文件只存 result 摘要锚（D3），
 *   全文唯一落点是 v2 终态条目。model / thinkingLevel 终态条目盖章值优先、回落
 *   created 事件留痕（运行期即可展示）。
 */
export function projectV2Subagent(
  registered: SubagentRegisteredEntryData | undefined,
  settledEntry: SubagentSettledEntryData | undefined,
  fold: SubagentEventFoldState | undefined,
): Subagent | null {
  const identity: SubagentCreatedEvent | SubagentRegisteredEntryData | undefined =
    fold?.identity ?? registered
  if (identity === undefined) return null
  const settled = fold?.settled
  const turnReceipt = fold?.turnReceipt
  const startedAt = identity.startedAt
  const endedAt = settled?.endedAt ?? settledEntry?.endedAt
  const stats = resolveSubagentStats(settled, turnReceipt, settledEntry)
  const binding = resolveSubagentBinding(fold?.anchor, settledEntry)
  const modelFields = resolveSubagentModelFields(registered, settledEntry, fold)
  return {
    subagentId: identity.id,
    sessionFile: binding.sessionFile,
    agent: identity.agent,
    slug: identity.slug,
    task: identity.task,
    status: resolveSubagentStatus(fold, settledEntry),
    stopReason: resolveSubagentStopReason(fold, settled, turnReceipt, settledEntry),
    turns: stats.turns,
    totalTokens: stats.totalTokens,
    model: modelFields.model,
    modelSource: modelFields.modelSource,
    // 思考档位：与 model 同口径——settled 条目盖章值优先，running 期回落 created
    // 事件留痕（created 事件携带，注册条目不带该字段）。
    thinkingLevel: settledEntry?.thinkingLevel ?? fold?.identity?.thinkingLevel,
    startedAt,
    endedAt,
    elapsedSeconds: deriveElapsedSeconds(startedAt, endedAt),
    error: resolveSubagentError(fold, settled, turnReceipt, settledEntry),
    origin: identity.origin,
    parentRunId: identity.parentRunId,
    stepIndex: identity.stepIndex,
    // [M1] 组身份随 fold 投影透出（身份域 = created 事件；entry-only 兜底路径 fold 缺席 →
    // undefined = 不成组，旧语义零迁移）。
    groupId: fold?.identity?.groupId,
    engine: binding.engine,
    engineHandle: binding.engineHandle,
    result: resolveSubagentResult(settled, turnReceipt, settledEntry),
    // [subagent-observability u3 F4] 轮回执事实 wire 透传（缺字段则红点判据走迁移期回落）。
    lastTurn: resolveSubagentLastTurn(turnReceipt),
  }
}


/** 投影双源持有态（entry 源 + 事件源两域；v1 全量快照兼容层已删，登记 §3.3）。 */
