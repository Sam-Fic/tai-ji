/**
 * 会话列表行谓词单源（E 程序「会话摘要投影 + 增量通道」G8，M3 裁定落点）。
 *
 * 为什么存在：移动端 SessionsScreen 与桌面侧栏对同一 SessionSummary 各自手抄
 * 「运行中 / 待回答」判据，双副本已实际漂移（subagent 运行判据桌面走
 * extension-protocol isRunningProjection、移动端 shell 内联同式手抄）。本模块把
 * 列表行三段谓词与 status 合成下沉为 shared 纯函数，双壳与 runtime publisher
 * 一律 import 此处；副本由 scripts/check-session-predicate-single-source.mjs
 * 静态拦截（判据字面跨包扫描，白名单 = 本文件 + extension-protocol 定义点 +
 * desktop subagent-bucket re-export）。
 *
 * 判据口径（用户裁决三段，封闭）：运行中 = active ∨ runningSubagents>0 ∨
 * runningWorkflows>0；待回答 = pendingUiRequests>0。列表行不消费其他维度
 * （streaming/waiting 等页头 9 态仍归点开后的 core 派生层，design F13 显式不做）。
 */
import { isRunningProjection } from '@zhushanwen/extension-protocol'
import type { SessionStatus, SessionSummary } from './session'
import type { SessionTurnPhase } from './session-occupancy'
import type { WorkflowRunRecord } from './workflow'

/** sidecar session_end outcome 词表（SessionStatus 终态子集；runtime ports/session.ts SessionOutcome 同值域的结构镜像）。 */
export type SessionListOutcome = Extract<SessionStatus, 'done' | 'error' | 'stopped'>

/**
 * 列表 status 合成（注册表路径与磁盘扫描路径同源的唯一定义点）：
 * - turn ∈ {dispatching, generating} → 'active'（生成中；settling 不算，对齐
 *   runtime isGeneratingTurn 口径）；
 * - 非生成中且 exited=true → 'dead'（M2 裁定：SessionService 退出簿记为事实源，
 *   pi 进程退出且未 restore 的会话报 dead；restore 后 exited 清除回正常投影）；
 * - 其余 → outcome ?? 'idle'（终态如实透出；无 session_end entry → idle）。
 *
 * 纯函数、合法产出（含 idle/终态）不是错误——计算器分层，裁决归各域状态机。
 */
export function deriveSessionListStatus(
  turn: SessionTurnPhase | undefined,
  outcome?: SessionListOutcome,
  exited?: boolean,
): SessionStatus {
  if (turn === 'dispatching' || turn === 'generating') return 'active'
  if (exited === true) return 'dead'
  return outcome ?? 'idle'
}

/**
 * Subagent 记录运行判据（判据本体单点 = @zhushanwen/extension-protocol
 * subagent-projection/predicates.ts isRunningProjection：`status === 'running' &&
 * stopReason === undefined`）。
 *
 * 落点说明（M3 裁定的依赖方向修正）：裁定原文是「判据本体下沉 shared、
 * extension-protocol 改 re-export」，但 extension-protocol 是 npm 发布包且在案
 * 禁止依赖 private 包 @taiji/shared（provider-store-paths.ts:150——npm 发布与
 * 独立安装失败），反向 re-export 会成环。实装取 shared → extension-protocol
 * re-export（该依赖已存在，先例 provider-store-paths）：taiji 侧消费方（runtime
 * publisher / core / 双壳）一律经本符号消费，判据字面全仓仍只此一份。
 */
export const isSubagentRecordRunning = isRunningProjection

/**
 * Workflow run 记录运行判据：`status === 'running'`（interrupted 是暂停态、
 * 事件流静止无后台工作量，不计入——与桌面 workflowStore.hasRunningWorkflow D2
 * 裁决同口径；本函数是其 runtime/双壳侧单源）。
 */
export function isWorkflowRecordRunning(w: Pick<WorkflowRunRecord, 'status'>): boolean {
  return w.status === 'running'
}

/**
 * 列表行「后台工作」谓词：后台 subagent 运行 ∨ 后台 workflow 运行（不含 active——
 * active 是回合在飞，属运行中谓词的另一半）。E13 消费方 = 9 态派生的 hasBackgroundWork
 * 输入（语义 = 主 turn 已结束但后台仍有工作量；若喂 isSessionListRunning 会让 working
 * 压过 pending 空窗态）。计数缺省按 0 处理。
 */
export function hasSessionBackgroundWork(
  s: Pick<SessionSummary, 'runningSubagents' | 'runningWorkflows'>,
): boolean {
  return (s.runningSubagents ?? 0) > 0 || (s.runningWorkflows ?? 0) > 0
}

/**
 * 列表行「运行中」谓词（用户裁决三段）：active ∨ 后台 subagent 运行 ∨ 后台
 * workflow 运行。计数缺省（旧 runtime / 磁盘扫描条目）按 0 处理。
 */
export function isSessionListRunning(
  s: Pick<SessionSummary, 'status' | 'runningSubagents' | 'runningWorkflows'>,
): boolean {
  return s.status === 'active' || hasSessionBackgroundWork(s)
}

/** 列表行「待回答」谓词：挂起 UI 请求（form/dialog/permission/planReview 口径 = runtime 挂起单表）> 0。 */
export function hasPendingUiAsk(s: Pick<SessionSummary, 'pendingUiRequests'>): boolean {
  return (s.pendingUiRequests ?? 0) > 0
}

/**
 * SessionSummary 逐字段浅比较（摘要通道投影 diff 单源）：undefined 与缺省键等价——
 * 序列化后同形；字段集封闭、SessionSummary 无嵌套对象，浅比较即全等。
 *
 * 消费方 = runtime SessionSummaryPublisher（发布去重 diff）与 core session store
 * （upsert 引用不等时的值等判定）。原 runtime summaryEquals 与 core
 * sessionSummaryEquals 双副本收编于此（2026-12 fix-mobile-ask-user 分支 dev-merge
 * suggestion：趁 2 处收编消掉第三副本温床，两侧同式测试保留作行为锁）。
 */
export function sessionSummaryEquals(a: SessionSummary, b: SessionSummary): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)])
  const left = a as unknown as Record<string, unknown>
  const right = b as unknown as Record<string, unknown>
  for (const key of keys) {
    if (left[key] !== right[key]) return false
  }
  return true
}
