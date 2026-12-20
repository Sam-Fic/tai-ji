/**
 * ClaimLedger —— session-manager 通知债权的传输映射（message-domain L5 缩减形态）。
 *
 * 职责边界（缩减后）：
 * - **传输映射，不是状态机**：只保留三类映射事实——notifyId → (parentSid, sessionId,
 *   kind, watchId) 的寻址映射、notifyId → respond 素材（settled/aborted 终态载荷与死亡
 *   catch-up）的写回映射、per-session seq 批身份计数器。原 armed/injected/fulfilled/
 *   orphaned/aborted 五态机与 undelivered 内存计数桶已删除。
 * - **终态来源**：settle（agent_settled 边沿）/ abort（handleAbort）/ death（speakSessionDeath
 *   汇聚点）三类边沿在映射上登记 respond 素材；记录只经「respond 成功回执 / 投递失败
 *   回滚 / clearSession / 父死亡摘除」离场，无中间态迁移表。
 * - **undelivered 计数不在本模块**：改由 session JSONL 投递日志派生（outbox 意图条目 −
 *   ack/送达终局），读侧实装 = session-manager-notify-bridge 的
 *   countUndeliveredFromDeliveryLog，经 handler 的 readUndelivered 选项接线。内存计数桶
 *   随重启即丢的已知代价由持久日志根治。
 * - **零 I/O**：不发日志、不执行 respond、不碰文件系统；respond/warn 组装归 u-bridge。
 * - **架构约束（并行度复审 F3 裁定）**：本模块禁 import 扩展协议包——内部态与 payload
 *   素材 runtime 自持（词汇 = session_end outcome 等 runtime 既有词形）；state→协议
 *   reason/payload 的词形映射归 u-bridge。
 * - **调用序约定**：session 死亡汇聚点必须先 `onSessionDeath(...)` 取 respond 素材、后
 *   `clearSession(sessionId)`——该序列的唯一实装 = settleClaimsOnDeath（组合根
 *   speakSessionDeath 消费）；shutdown warn 在 `dispose()` 前读 `count()`。
 *
 * 派发门（v13.1 D3 语义保留，p-uds-delivery D3 探针锁定）：markInjected = 执行派发事实
 * （registry onDispatchAccepted）置位的 dispatched 位，settle 只兑现 dispatched 的 claim
 * ——受理（arm）与注入之间目标 session 的 settled 边沿不得兑现（排队未注入的消息兑现
 * 即「completed」谎报）。这是映射上的一个事实位，不是状态机态。
 *
 * 关键语义裁决：
 * - **respond 失败保留映射**（原 orphaned 吸收态退役后的替代）：respond 写回失败 = 发起方
 *   pi 不可达，记录留在映射上，后续同键边沿（settle 重试 / 死亡 / register 重开后
 *   openWatch）携同素材重试 respond；不另设吸收态、不计 undelivered（投递日志口径：
 *   respond 未达 = 扩展侧无意图条目，结构性不计）。
 * - **死亡 catch-up（card-03-1）保留**：onSessionDeath 时无 watch 的记录即时摘除，真实
 *   终态素材按键留 catch-up 表，迟到 watch 应答真实死亡原因而非 fail-closed cancelled。
 * - **lifetime 豁免 settle 与 abort**：只随 session 生灭（死亡边沿终结），armed 是健康稳态。
 * - **seq 计数器**：settleSeq/deathSeq per-session 递增，仅非空批递增（seq 即批次身份）；
 *   sessionId 不复用 + 空批不产号 ⇒ clearSession 清零安全。
 */

// ─── 词表（runtime 自持，非协议词形）────────────────────────────────────────

/**
 * 记录派生视图状态（非迁移机：由 pendingRespond 素材派生——无素材 = armed，
 * settled/aborted 素材在册 = 同名态；记录离场即删除，无 orphaned）。
 */
export type ClaimState = 'armed' | 'settled' | 'aborted'

/** 记录种类：claim = 单笔请求债权（create+prompt / send）；lifetime = 每 session 一条的终身死亡通知载体。 */
export type ClaimKind = 'claim' | 'lifetime'

/** session_end 终态原始 outcome（词形 = completion-backflow 既有 getSessionOutcome 口径；映射归 bridge）。 */
export type SettleOutcome = 'done' | 'error' | 'stopped' | null

/** 死亡事件成因（事件词形；bridge 映射为 respond reason 时产出对应词）。 */
export type DeathCause = 'exit' | 'delete'

/** 对外只读记录视图（拷贝，防调用方改写内部态）。 */
export interface ClaimView {
  parentSid: string
  notifyId: string
  kind: ClaimKind
  sessionId: string
  state: ClaimState
  /** 执行派发事实位（settle 兑现门；仅 claim 有意义）。 */
  dispatched?: boolean
  watchId?: string
}

// ─── respond 素材（bridge 消费后做词形映射）─────────────────────────────────

/**
 * respond 载荷素材：discriminated by `type`。bridge 按 type 映射协议 reason
 * （settled→outcome 映射、aborted→cancelled、death→exited/deleted）。
 * 原 orphaned 变体随 orphaned 态退役删除（父死亡 = 映射摘除 + warn，不 respond）。
 */
export type RespondPayload =
  | { type: 'settled'; outcome: SettleOutcome; settleSeq: number; fulfills: number }
  | { type: 'aborted' }
  | { type: 'death'; cause: DeathCause; deathSeq: number; fulfills: number }

/** 一条待 respond：watch 已挂（单键寻址，bridge 以 watchId 回包）。 */
export interface RespondTarget {
  parentSid: string
  notifyId: string
  watchId: string
  sessionId: string
  kind: ClaimKind
  payload: RespondPayload
}

/** arm 结果：同键（parentSid, notifyId）重复 arm 拒绝（幂等不变量的执行点）。 */
export type ArmResult = { ok: true } | { ok: false; reason: 'duplicate' }

/**
 * watch 开表路由：
 * - `fail-closed`：查无映射且无死亡 catch-up → bridge 立即 respond 结束语（防长挂 select 泄漏）
 * - `wait`：无在册 respond 素材 → 挂等；单 watch 槽，新 watch 覆盖旧（被覆盖的旧 watch
 *   永不 respond，悬 promise 已知无害），`coveredWatchId` 供观测/测试
 * - `respond`：已登记 respond 素材（settled/aborted）或死亡 catch-up → 立即 respond 素材
 */
export type WatchRouting =
  | { action: 'fail-closed' }
  | { action: 'wait'; coveredWatchId?: string }
  | { action: 'respond'; target: RespondTarget }

/** settle 批次结果。 */
export interface SettleBatch {
  /** 本批 seq（无兑现时 = 计数器现值，未递增） */
  settleSeq: number
  /** 本批登记 settled 素材的记录（含无 watch 者——素材留映射待迟到 watch） */
  fulfilled: ClaimView[]
  /** 其中 watch 已挂者 → respond 素材 */
  targets: RespondTarget[]
}

/** 死亡批量结果（同 deathSeq 同批终结）。 */
export interface DeathBatch {
  deathSeq: number
  /** 本批终结的 kind=claim 笔数（fulfills N = 同 deathSeq 的 claim 数） */
  fulfills: number
  /** 本批终结的全部记录快照（含无 watch 者——已即时摘除） */
  terminated: ClaimView[]
  /** 其中 watch 已挂者 → respond 素材 */
  targets: RespondTarget[]
}

/** 主 abort 结果（abort 动作成功后调用；父维度过滤；lifetime 不受 abort 影响）。 */
export interface AbortBatch {
  /** 受影响的全部 claim（含当场摘除的无 watch 记录——快照） */
  aborted: ClaimView[]
  /** watch 已挂者 → respond 素材（bridge 映射 aborted → 结束语）；无 watch 者当场摘除 */
  targets: RespondTarget[]
}

/** 父死亡批量摘除结果（只 warn 不 respond——父进程已死，respond 无意义）。 */
export interface OrphanBatch {
  /** 摘除的记录（view 供 warn 素材：notifyId/sessionId/state） */
  orphaned: ClaimView[]
}

/** onRespond 回执处置（供 bridge 观测/测试断言）。 */
export type RespondDisposition = 'deleted' | 'kept' | 'absent'

// ─── 工厂 ──────────────────────────────────────────────────────────────────

export interface ClaimLedger {
  /** 受理点建债（send/create 至多各一笔 + create 自动 lifetime 一笔）。同键重复 → 拒绝。 */
  arm(p: { parentSid: string; notifyId: string; kind: ClaimKind; sessionId: string }): ArmResult
  /**
   * 执行派发事实位（v13.1 D3 语义保留：registry onDispatchAccepted——send/create 两路径
   * 统一；受理不置位）。settle 只兑现 dispatched 的 claim（受理与注入之间目标 settled
   * 边沿不兑现——排队未注入即兑现 = completed 谎报，U5 根因）。返回键是否在册且未置位。
   */
  markInjected(parentSid: string, notifyId: string): boolean
  /** 投递失败路径（受理/直投 throw 的原子回滚）：摘除映射记录，失败不留幽灵。 */
  disarmDeliveryFailed(parentSid: string, notifyId: string): boolean
  /** watch 开表（单键寻址 (parentSid, notifyId)；单 watch 槽覆盖语义见 WatchRouting）。 */
  openWatch(parentSid: string, notifyId: string, watchId: string): WatchRouting
  /**
   * agent_settled 兑现：dispatched 的 kind=claim 全部登记 settled 素材（含上一批 respond
   * 失败的 retried——素材重登记同 seq 递增）；armed（未派发）与 lifetime 不动。
   * outcome = session_end 原始词形（bridge 读取后传入）。
   */
  settle(sessionId: string, outcome: SettleOutcome): SettleBatch
  /**
   * 主 abort（handleAbort 在 abort 动作成功后调用，card-01-2：副作用后置）。只清 kind=claim
   * 且**只清发起方自己的**（card-08-1：parentSid 维度过滤——他父在册债权留给真实收尾链
   * 结算：abort 只中止目标当前回合、进程保留，他父债权经 agent_settled → settle(X,'stopped')
   * 兑现；第三方 abort 不得静默作废他人 willNotify 承诺）。
   */
  abortClaims(sessionId: string, parentSid: string): AbortBatch
  /**
   * 终局死亡（delete/forceQuit 汇聚点，先于杀进程）。有 watch 的记录：即时摘除并返回
   * respond 素材（同 deathSeq）；无 watch 的记录：摘除 + 死亡 catch-up 按键暂存真实终态
   * （card-03-1，迟到 watch 应答真实死亡原因）。respawn 链静默 = bridge 不调用本方法。
   */
  onSessionDeath(sessionId: string, cause: DeathCause): DeathBatch
  /** 父死亡批量摘除（触发器②）：该父全部记录摘除，返回 warn 素材（不 respond）。 */
  orphanByParent(parentSid: string): OrphanBatch
  /**
   * respond 结果回执（bridge 从 sendExtensionUiResponse boolean 传导）。每条 RespondTarget /
   * WatchRouting.respond 必回一次：true → 删除映射（catch-up 键同消费）；false → 保留
   * （发起方不可达，后续同键边沿携同素材重试）；无记录无 catch-up → absent 空转。
   */
  onRespond(parentSid: string, notifyId: string, ok: boolean): RespondDisposition
  /**
   * session 删除清理：清该 session 作为子会话的全部映射 + seq 计数器；另回收该 id
   * 作为父键的死亡 catch-up 项（card-08-2）。作为死亡目标（catch-up 的 cu.sessionId）
   * 的 catch-up 不在清理面——死亡收尾序列（onSessionDeath → clearSession）里它必须
   * 存活到迟到 watch 消费（card-03-1），只有 respond 成功消费或父键清理能摘除它。
   */
  clearSession(sessionId: string): number
  /** 查记录（watch/回执路径的存在性校验入口）。 */
  getClaim(parentSid: string, notifyId: string): ClaimView | undefined
  /** 在册记录总数（D7b：runtime 退出时非零 → bridge warn 含计数）。 */
  count(): number
  /**
   * 该会话是否有待兑现的在途 claim（kind=claim、已派发、尚无 respond 素材）；settle 提取
   * 裁决的短路判据。已登记素材（settled/aborted）的记录不触发重读（card-07-5）。
   */
  hasClaimsOf(sessionId: string): boolean
  /** 生命周期收尾钩子（空实装——无内部定时器；shutdown warn 顺序见文件头）。 */
  dispose(): void
}

/** 传输映射记录（唯一 live 形态；离场即删除）。 */
interface ClaimRecord {
  parentSid: string
  notifyId: string
  kind: ClaimKind
  sessionId: string
  /** 执行派发事实位（settle 兑现门）。 */
  dispatched: boolean
  watchId?: string
  /** 在册 respond 素材（settled/aborted 终态登记；respond 成功后随记录删除）。 */
  pendingRespond?: RespondPayload
}

/** 死亡 catch-up 保留项（card-03-1）：死亡结算时点登记的真实终态素材，键 = 主账键同源。 */
interface DeathCatchUpEntry {
  sessionId: string
  kind: ClaimKind
  payload: RespondPayload
}

const keyOf = (parentSid: string, notifyId: string): string => `${parentSid}\u0000${notifyId}`

type LedgerState = {
  records: Map<string, ClaimRecord>
  bySession: Map<string, Set<string>>
  byParent: Map<string, Set<string>>
  settleSeqBySession: Map<string, number>
  deathSeqBySession: Map<string, number>
  /** 死亡 catch-up 保留表（card-03-1）：键 = keyOf(parentSid, notifyId)。 */
  deathCatchUp: Map<string, DeathCatchUpEntry>
}

function stateOf(r: ClaimRecord): ClaimState {
  if (r.pendingRespond === undefined) return 'armed'
  return r.pendingRespond.type === 'settled' ? 'settled' : 'aborted'
}

function viewOf(r: ClaimRecord): ClaimView {
  return {
    parentSid: r.parentSid,
    notifyId: r.notifyId,
    kind: r.kind,
    sessionId: r.sessionId,
    state: stateOf(r),
    ...(r.dispatched ? { dispatched: true } : {}),
    ...(r.watchId !== undefined ? { watchId: r.watchId } : {}),
  }
}

/** 单条 respond 素材组装（watchId 由调用方给）。 */
function targetOf(r: ClaimRecord, watchId: string, payload: RespondPayload): RespondTarget {
  return {
    parentSid: r.parentSid,
    notifyId: r.notifyId,
    watchId,
    sessionId: r.sessionId,
    kind: r.kind,
    payload,
  }
}

function linkRecord(s: LedgerState, r: ClaimRecord): void {
  const key = keyOf(r.parentSid, r.notifyId)
  let sess = s.bySession.get(r.sessionId)
  if (!sess) s.bySession.set(r.sessionId, (sess = new Set()))
  sess.add(key)
  let par = s.byParent.get(r.parentSid)
  if (!par) s.byParent.set(r.parentSid, (par = new Set()))
  par.add(key)
}

function unlinkRecord(s: LedgerState, r: ClaimRecord): void {
  const key = keyOf(r.parentSid, r.notifyId)
  s.records.delete(key)
  const sess = s.bySession.get(r.sessionId)
  sess?.delete(key)
  if (sess && sess.size === 0) s.bySession.delete(r.sessionId)
  const par = s.byParent.get(r.parentSid)
  par?.delete(key)
  if (par && par.size === 0) s.byParent.delete(r.parentSid)
}

function recordsOfSession(s: LedgerState, sessionId: string): ClaimRecord[] {
  const keys = s.bySession.get(sessionId)
  if (!keys) return []
  const out: ClaimRecord[] = []
  for (const key of keys) {
    const r = s.records.get(key)
    if (r) out.push(r)
  }
  return out
}

/** card-08-2：该 id 作为父键的死亡 catch-up 项随父删除一并回收。 */
function reclaimDeathCatchUpForParent(s: LedgerState, sessionId: string): void {
  const parentPrefix = `${sessionId}\u0000`
  for (const key of [...s.deathCatchUp.keys()]) {
    if (key.startsWith(parentPrefix)) s.deathCatchUp.delete(key)
  }
}

export function createClaimLedger(): ClaimLedger {
  const state: LedgerState = {
    records: new Map(),
    bySession: new Map(),
    byParent: new Map(),
    settleSeqBySession: new Map(),
    deathSeqBySession: new Map(),
    deathCatchUp: new Map(),
  }

  const getRecord = (parentSid: string, notifyId: string): ClaimRecord | undefined =>
    state.records.get(keyOf(parentSid, notifyId))

  // ─── arm / 派发位 / 投递失败回滚 ────────────────────────────────────────

  function arm(p: { parentSid: string; notifyId: string; kind: ClaimKind; sessionId: string }): ArmResult {
    const key = keyOf(p.parentSid, p.notifyId)
    // card-03-1：死亡 catch-up 键与主账键同源同界——键占用直到 catch-up 消费，防迟到
    // watch 命中上一条通知的死亡素材（notifyId 单生命周期语义）。
    if (state.records.has(key) || state.deathCatchUp.has(key)) return { ok: false, reason: 'duplicate' }
    const r: ClaimRecord = {
      parentSid: p.parentSid,
      notifyId: p.notifyId,
      kind: p.kind,
      sessionId: p.sessionId,
      dispatched: false,
    }
    state.records.set(key, r)
    linkRecord(state, r)
    return { ok: true }
  }

  function markInjected(parentSid: string, notifyId: string): boolean {
    const r = getRecord(parentSid, notifyId)
    if (!r || r.dispatched) return false
    r.dispatched = true
    return true
  }

  function disarmDeliveryFailed(parentSid: string, notifyId: string): boolean {
    const r = getRecord(parentSid, notifyId)
    if (!r) return false
    unlinkRecord(state, r)
    return true
  }

  // ─── watch 开表 ─────────────────────────────────────────────────────────

  function openWatch(parentSid: string, notifyId: string, watchId: string): WatchRouting {
    const key = keyOf(parentSid, notifyId)
    const r = getRecord(parentSid, notifyId)
    if (!r) {
      // card-03-1：主账查无但死亡结算保留过真实终态 → catch-up 应答死亡素材（非 fail-closed）。
      const cu = state.deathCatchUp.get(key)
      if (cu) {
        return {
          action: 'respond',
          target: {
            parentSid,
            notifyId,
            watchId,
            sessionId: cu.sessionId,
            kind: cu.kind,
            payload: cu.payload,
          },
        }
      }
      return { action: 'fail-closed' }
    }
    const covered = r.watchId !== undefined && r.watchId !== watchId ? r.watchId : undefined
    r.watchId = watchId // 单 watch 槽：新覆盖旧
    if (r.pendingRespond !== undefined) {
      return { action: 'respond', target: targetOf(r, watchId, r.pendingRespond) }
    }
    return covered !== undefined ? { action: 'wait', coveredWatchId: covered } : { action: 'wait' }
  }

  // ─── settle 兑现 ────────────────────────────────────────────────────────

  function settle(sessionId: string, outcome: SettleOutcome): SettleBatch {
    const candidates = recordsOfSession(state, sessionId).filter(
      (r) => r.kind === 'claim' && r.dispatched &&
        (r.pendingRespond === undefined || r.pendingRespond.type === 'settled'),
    )
    const current = state.settleSeqBySession.get(sessionId) ?? 0
    if (candidates.length === 0) {
      return { settleSeq: current, fulfilled: [], targets: [] }
    }
    const settleSeq = current + 1
    state.settleSeqBySession.set(sessionId, settleSeq)
    const payload: RespondPayload = { type: 'settled', outcome, settleSeq, fulfills: candidates.length }
    const targets: RespondTarget[] = []
    for (const r of candidates) {
      r.pendingRespond = payload
      if (r.watchId !== undefined) targets.push(targetOf(r, r.watchId, payload))
    }
    return {
      settleSeq,
      fulfilled: candidates.map(viewOf),
      targets,
    }
  }

  // ─── 主 abort（card-01-2 副作用后置；card-08-1 父维度过滤）─────────────────

  function abortClaims(sessionId: string, parentSid: string): AbortBatch {
    const candidates = recordsOfSession(state, sessionId).filter(
      (r) => r.kind === 'claim' && r.parentSid === parentSid && r.pendingRespond?.type !== 'aborted',
    )
    const aborted: ClaimView[] = []
    const targets: RespondTarget[] = []
    for (const r of candidates) {
      aborted.push(viewOf(r))
      if (r.watchId !== undefined) {
        r.pendingRespond = { type: 'aborted' }
        targets.push(targetOf(r, r.watchId, r.pendingRespond))
      } else {
        unlinkRecord(state, r)
      }
    }
    return { aborted, targets }
  }

  // ─── 终局死亡（汇聚点）─────────────────────────────────────────────────

  function onSessionDeath(sessionId: string, cause: DeathCause): DeathBatch {
    const candidates = recordsOfSession(state, sessionId)
    const current = state.deathSeqBySession.get(sessionId) ?? 0
    if (candidates.length === 0) {
      return { deathSeq: current, fulfills: 0, terminated: [], targets: [] }
    }
    const deathSeq = current + 1
    state.deathSeqBySession.set(sessionId, deathSeq)
    const fulfills = candidates.filter((r) => r.kind === 'claim').length
    const payload: RespondPayload = { type: 'death', cause, deathSeq, fulfills }
    const targets: RespondTarget[] = []
    const terminated: ClaimView[] = []
    for (const r of candidates) {
      terminated.push(viewOf(r))
      if (r.watchId !== undefined) {
        targets.push(targetOf(r, r.watchId, payload))
      } else {
        // card-03-1：无 watch → 真实终态素材按键留 catch-up 表（迟到 watch 应答真实死亡
        // 原因）；键占用直到 catch-up 消费（arm 幂等门覆盖）。
        state.deathCatchUp.set(keyOf(r.parentSid, r.notifyId), {
          sessionId,
          kind: r.kind,
          payload,
        })
      }
      unlinkRecord(state, r)
    }
    return { deathSeq, fulfills, terminated, targets }
  }

  // ─── 父死亡批量摘除（触发器②）─────────────────────────────────────────

  function orphanByParent(parentSid: string): OrphanBatch {
    const keys = state.byParent.get(parentSid)
    if (!keys) return { orphaned: [] }
    const orphaned: ClaimView[] = []
    for (const key of [...keys]) {
      const r = state.records.get(key)
      if (!r) continue
      orphaned.push(viewOf(r))
      unlinkRecord(state, r)
    }
    return { orphaned }
  }

  // ─── respond 回执（触发器①）────────────────────────────────────────────

  function onRespond(parentSid: string, notifyId: string, ok: boolean): RespondDisposition {
    const key = keyOf(parentSid, notifyId)
    if (state.deathCatchUp.has(key)) {
      // catch-up：成功即消费；失败保留（发起方可重试 watch）。
      if (!ok) return 'kept'
      state.deathCatchUp.delete(key)
      return 'deleted'
    }
    const r = getRecord(parentSid, notifyId)
    if (!r) return 'absent'
    if (ok) {
      unlinkRecord(state, r)
      return 'deleted'
    }
    // respond 失败：保留映射（发起方不可达；后续同键边沿携同素材重试）。
    return 'kept'
  }

  // ─── 清理 / 查询 ──────────────────────────────────────────────────────

  function clearSession(sessionId: string): number {
    const removed = recordsOfSession(state, sessionId)
    for (const r of removed) unlinkRecord(state, r)
    state.bySession.delete(sessionId)
    state.settleSeqBySession.delete(sessionId)
    state.deathSeqBySession.delete(sessionId)
    reclaimDeathCatchUpForParent(state, sessionId)
    return removed.length
  }

  function getClaim(parentSid: string, notifyId: string): ClaimView | undefined {
    const r = getRecord(parentSid, notifyId)
    return r ? viewOf(r) : undefined
  }

  return {
    arm,
    markInjected,
    disarmDeliveryFailed,
    openWatch,
    settle,
    abortClaims,
    onSessionDeath,
    orphanByParent,
    onRespond,
    clearSession,
    getClaim,
    count: () => state.records.size + state.deathCatchUp.size,
    hasClaimsOf: (sessionId) => {
      const keys = state.bySession.get(sessionId)
      if (!keys) return false
      for (const key of keys) {
        const r = state.records.get(key)
        // 待兑现 = 已派发、尚无 respond 素材的 claim；已登记素材的记录不触发重读
        //（card-07-5：重读 outcome 零兑现，防每回合白读盘）。
        if (r && r.kind === 'claim' && r.dispatched && r.pendingRespond === undefined) return true
      }
      return false
    },
    dispose: () => {},
  }
}
