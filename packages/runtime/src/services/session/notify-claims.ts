
// ─── 词表（runtime 自持，非协议词形）────────────────────────────────────────

export type ClaimState = 'armed' | 'settled' | 'aborted'

/** 记录种类：claim = 单笔请求债权（create+prompt / send）；lifetime = 每 session 一条的终身死亡通知载体。 */
export type ClaimKind = 'claim' | 'lifetime'

/** session_end 终态原始 outcome（词形 = completion-backflow 既有 getSessionOutcome 口径；映射归 bridge）。 */
export type SettleOutcome = 'done' | 'error' | 'stopped' | null

/** 死亡事件成因（事件词形；bridge 映射为 respond reason 时产出对应词）。 */
export type DeathCause = 'exit' | 'delete'

export interface ClaimView {
  parentSid: string
  notifyId: string
  kind: ClaimKind
  sessionId: string
  state: ClaimState
  dispatched?: boolean
  watchId?: string
}

// ─── respond 素材（bridge 消费后做词形映射）─────────────────────────────────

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

export type ArmResult = { ok: true } | { ok: false; reason: 'duplicate' }

export type WatchRouting =
  | { action: 'fail-closed' }
  | { action: 'wait'; coveredWatchId?: string }
  | { action: 'respond'; target: RespondTarget }

export interface SettleBatch {
  /** 本批 seq（无兑现时 = 计数器现值，未递增） */
  settleSeq: number
  fulfilled: ClaimView[]
  /** 其中 watch 已挂者 → respond 素材 */
  targets: RespondTarget[]
}

export interface DeathBatch {
  deathSeq: number
  fulfills: number
  terminated: ClaimView[]
  /** 其中 watch 已挂者 → respond 素材 */
  targets: RespondTarget[]
}

export interface AbortBatch {
  aborted: ClaimView[]
  targets: RespondTarget[]
}

export interface OrphanBatch {
  orphaned: ClaimView[]
}

/** onRespond 回执处置（供 bridge 观测/测试断言）。 */
export type RespondDisposition = 'deleted' | 'kept' | 'absent'

// ─── 工厂 ──────────────────────────────────────────────────────────────────

export interface ClaimLedger {
  /** 受理点建债（send/create 至多各一笔 + create 自动 lifetime 一笔）。同键重复 → 拒绝。 */
  arm(p: { parentSid: string; notifyId: string; kind: ClaimKind; sessionId: string }): ArmResult
  markInjected(parentSid: string, notifyId: string): boolean
  disarmDeliveryFailed(parentSid: string, notifyId: string): boolean
  /** watch 开表（单键寻址 (parentSid, notifyId)；单 watch 槽覆盖语义见 WatchRouting）。 */
  openWatch(parentSid: string, notifyId: string, watchId: string): WatchRouting
  settle(sessionId: string, outcome: SettleOutcome): SettleBatch
  abortClaims(sessionId: string, parentSid: string): AbortBatch
  onSessionDeath(sessionId: string, cause: DeathCause): DeathBatch
  orphanByParent(parentSid: string): OrphanBatch
  onRespond(parentSid: string, notifyId: string, ok: boolean): RespondDisposition
  clearSession(sessionId: string): number
  getClaim(parentSid: string, notifyId: string): ClaimView | undefined
  /** 在册记录总数（D7b：runtime 退出时非零 → bridge warn 含计数）。 */
  count(): number
  hasClaimsOf(sessionId: string): boolean
  dispose(): void
}

interface ClaimRecord {
  parentSid: string
  notifyId: string
  kind: ClaimKind
  sessionId: string
  dispatched: boolean
  watchId?: string
  pendingRespond?: RespondPayload
}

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

  function arm(p: { parentSid: string; notifyId: string; kind: ClaimKind; sessionId: string }): ArmResult {
    const key = keyOf(p.parentSid, p.notifyId)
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

  function onRespond(parentSid: string, notifyId: string, ok: boolean): RespondDisposition {
    const key = keyOf(parentSid, notifyId)
    if (state.deathCatchUp.has(key)) {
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
        if (r && r.kind === 'claim' && r.dispatched && r.pendingRespond === undefined) return true
      }
      return false
    },
    dispose: () => {},
  }
}
