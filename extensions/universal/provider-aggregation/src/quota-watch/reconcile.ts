/**
 * 守望对账纯核（B-lifecycle：RECONCILE 的决策表与 pid 身份判定）。
 *
 * 两层：classifyWatchProcess（「宁不杀勿误杀」的 pid 身份三分类——arm 单名额判定、
 * stop 终止前核对、对账活性判定三处共用同一语义）；planReconcile（design.md「守望
 * 状态机」RECONCILE 三行的预筛——skip / in-flight 不进状态机，deliver 两态交给
 * quotaWatchMachine.transition('running', RECONCILE, …) 终裁）。
 *
 * 挂点（api.md「挂点」表）：session_start 全面对账（mode = session-start）；agent_settled
 * 与 input 只做一件事——在途守望已有结果文件时补送（mode = settle-edge：无结果文件
 * 且进程不在时跳过，失败收口留给 session_start 对账）。ADR-0190：对账只挂事件边沿，
 * 零定时器零轮询；ADR-0122：只补投不重启守望。
 *
 * 终态未送达记录（delivered=false，deliver.ts「rejected 留待对账」的落账形态）也进
 * 补送面：盘上有身份匹配结果文件 → redeliver 计划（补投一次，幂等键同值；终态不在
 * 状态机转移表内，补投不经状态机终裁，由编排侧直达投递尾段）。唯一例外 =
 * stopped + terminated（CLI SIGTERM 收尾产物）：取消语义已由 /quota-wait stop 命令
 * 回执交付，补投「等待失败」消息会与回执自相矛盾 → mark-delivered 计划，编排侧只
 * 落盘 delivered=true 收口；stopped + recovered/deadline 的竞态唤醒补送面保留。
 */

import { pidStartMatchesRegistered } from '@zhushanwen/extension-protocol/background-task'

import {
  isWatchResultFile,
  type WatchResultFile,
  type WatchStateFile,
} from './protocol.ts'

/** 对账模式（挂点两形态：会话启动全量 / settle 边沿只补送已有结果）。 */
export type ReconcileMode = 'session-start' | 'settle-edge'

/** pid 身份三分类（watch.json 记录对当前占用该 pid 的进程的身份判定结论）。 */
export type WatchPidIdentity =
  /** 进程在且启动时刻可核验匹配（可安全信号化）。 */
  | 'alive-matching'
  /** 进程在但身份不符（疑似 pid 复用）或不可核验——一律不发信号。 */
  | 'alive-mismatched'
  /** 进程已不在。 */
  | 'dead'

/** classify 的探测输入（调用方现读现传；ps 不可用 = startSec undefined）。 */
export interface PidProbe { // oe-exempt:20261207:framework:pid 探测输入契约，单实现为设计终态
  alive: boolean
  startSec: number | undefined
}

/**
 * pid 身份判定（唯一判定点；arm.isRunningWatch / stop / reconcile 三处消费同一函数）。
 * startSec undefined（ps 不可用/输出不可解析）→ 不可核验 = mismatched（保守不信号化，
 * 与既有 isRunningWatch 的 `actual !== undefined &&` 门同语义）。
 */
export function classifyWatchPid(state: Pick<WatchStateFile, 'pid' | 'pidStartTimeSec' | 'startedAtMs'>, probe: PidProbe): WatchPidIdentity {
  if (!probe.alive || !Number.isInteger(state.pid) || state.pid <= 0) return 'dead'
  if (probe.startSec === undefined) return 'alive-mismatched'
  return pidStartMatchesRegistered(probe.startSec, state.pidStartTimeSec, state.startedAtMs)
    ? 'alive-matching'
    : 'alive-mismatched'
}

/** 对账事实面（编排侧组装：内存登记表 + 判活 + 启动时刻 + 结果文件读出值）。 */
export interface ReconcileFacts { // oe-exempt:20261207:framework:对账事实面契约，单实现为设计终态
  /** 本进程登记表持有该会话子进程句柄（exit 边沿归本进程，无需对账补投）。 */
  hasLiveHandle: boolean
  /** 结果文件读出值（无文件 / 损坏 = null）。 */
  result: WatchResultFile | null
  /** pid 探测（进程不在时 startSec 可缺省）。 */
  probe: PidProbe
}

/**
 * result.json 归属判定（api.md：sessionId / providerId / pid / startedAtMs 是「对账时的
 * 身份依据」）。四项全等才算本次守望的结果；任一不符 = 上一次守望的残留，按「无结果
 * 文件」处理（card-03-3 / card-05-3 / card-08-5）。arm 起新守望前另清理旧结果文件。
 */
export function watchResultBelongsTo(
  result: WatchResultFile,
  state: Pick<WatchStateFile, 'sessionId' | 'providerId' | 'pid' | 'startedAtMs'>,
): boolean {
  return result.sessionId === state.sessionId
    && result.providerId === state.providerId
    && result.pid === state.pid
    && result.startedAtMs === state.startedAtMs
}

/** 对账计划（skip / in-flight 不动状态机；deliver 两态 = 交状态机 RECONCILE 终裁；
 * redeliver = 终态未送达记录的补投，不经状态机，编排侧直达投递尾段；mark-delivered =
 * stopped+terminated 的落盘收口——不补投消息，编排侧只把盘上记录落 delivered=true）。 */
export type ReconcilePlan =
  | { action: 'skip'; why: string }
  | { action: 'in-flight'; why: string }
  | { action: 'deliver-finish'; result: WatchResultFile & { reason: 'recovered' | 'deadline' } }
  | { action: 'deliver-fail'; result: WatchResultFile | null }
  | { action: 'redeliver'; result: WatchResultFile }
  | { action: 'mark-delivered'; why: string }

/** 终局结果语义（finished 进入条件；watch-machine isDeliverableFinish 同判）。 */
function isDeliverableResult(result: WatchResultFile | null): result is WatchResultFile & { reason: 'recovered' | 'deadline' } {
  return isWatchResultFile(result) && (result.reason === 'recovered' || result.reason === 'deadline')
}

/** 身份匹配的盘上结果（sessionId / providerId / pid / startedAtMs 四项全等才算本次
 * 守望的）；不符 = 上一次守望的残留，按「无结果文件」处理（card-03-3 / card-05-3 /
 * card-08-5）。 */
function matchingResult(result: WatchResultFile | null, state: WatchStateFile): WatchResultFile | null {
  return result !== null && watchResultBelongsTo(result, state) ? result : null
}

/** 终态行（非 running）：已送达 → skip（幂等补送的守门员，L7）；未送达且盘上有身份
 * 匹配的结果文件 → redeliver（补投一次——deliver.ts「rejected → delivered=false 留待
 * 对账」的兑现面；无结果文件的未送达终态不补投，合成消息无盘上凭据，重复补投只会在
 * 每次对账反复投递）；组合例外 stopped + terminated：取消语义已由 /quota-wait stop
 * 命令回执交付，补投「等待失败」消息会与回执矛盾——mark-delivered 计划，编排侧落盘
 * 收口（stopped + recovered/deadline 的竞态唤醒补送面保留）。 */
function planTerminalReconcile(state: WatchStateFile, facts: ReconcileFacts): ReconcilePlan {
  if (state.delivered) return { action: 'skip', why: `terminal-${state.status}-delivered` }
  const unclaimed = matchingResult(facts.result, state)
  if (unclaimed === null) return { action: 'skip', why: `terminal-${state.status}-undelivered-no-result` }
  if (state.status === 'stopped' && unclaimed.reason === 'terminated') {
    return { action: 'mark-delivered', why: 'stop-receipt-is-the-delivery' }
  }
  return { action: 'redeliver', result: unclaimed }
}

/** 孤儿收尾行（进程不在或身份不符，记录进程实际已消失）：身份不符的盘上结果 = 残留，
 * 既不能当本次结果补送，也不能把它的内容交给失败消息。结果可读且为 recovered/deadline
 * → deliver-finish（补送唤醒，L6）；其余 → deliver-fail（失败消息；settle-edge 下无
 * 结果文件时 skip——边沿只补送，无结果收口留给 session_start 对账，L8）。
 * ps 不可核验的活守望（kill(pid,0) 判活通过但 startSec 缺失——ps 系统级故障 / 输出
 * 不可解析形态）不收口失败：失败消息一旦投出即 delivered=true 终态，守望 CLI 真完成
 * 后的退出唤醒会被 CHILD_EXIT stale 守卫丢弃且不再重试 → skip 留痕（盘上 running
 * 记录不动），留给下次 session_start 对账重试；盘上有身份匹配结果的收尾不受此降级
 * 影响（结果本身即守望的真实结论，补送不算假失败）。startSec 有值但与登记不符 = 确证
 * pid 复用，照旧孤儿收口。 */
function planOrphanReconcile(state: WatchStateFile, facts: ReconcileFacts, mode: ReconcileMode): ReconcilePlan {
  const result = matchingResult(facts.result, state)
  if (isDeliverableResult(result)) return { action: 'deliver-finish', result }
  if (mode === 'settle-edge' && result === null) return { action: 'skip', why: 'edge-requires-result' }
  if (result === null && facts.probe.alive && facts.probe.startSec === undefined) {
    return { action: 'skip', why: 'alive-unverifiable' }
  }
  return { action: 'deliver-fail', result }
}

/**
 * 对账决策表（design.md「守望状态机」RECONCILE 行的入口预筛）：
 * - 无记录 → skip；
 * - 非 running（终态）→ planTerminalReconcile（skip / redeliver / mark-delivered）；
 * - 本进程持有句柄 → in-flight（exit 边沿已挂在本进程，补投归它）；
 * - 异进程活且身份匹配 → in-flight（守望仍在途——结果未定，边沿后续补送）；
 * - 进程不在或身份不符 → planOrphanReconcile（deliver-finish / deliver-fail / skip；
 *   ps 不可核验的活守望在失败收口前降级 skip，语义见 planOrphanReconcile）。
 */
export function planReconcile(state: WatchStateFile | null, facts: ReconcileFacts, mode: ReconcileMode): ReconcilePlan {
  if (state === null) return { action: 'skip', why: 'no-watch-record' }
  if (state.status !== 'running') return planTerminalReconcile(state, facts)
  if (facts.hasLiveHandle) return { action: 'in-flight', why: 'exit-edge-owned-here' }
  const identity = classifyWatchPid(state, facts.probe)
  if (identity === 'alive-matching') return { action: 'in-flight', why: 'foreign-watch-in-flight' }
  return planOrphanReconcile(state, facts, mode)
}
