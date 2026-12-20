/**
 * ClaimLedger 单测 —— 传输映射形态（message-domain L5）。
 *
 * 覆盖：arm 幂等门 / 派发位与 settle 兑现门 / 投递失败回滚 / watch 三路由（wait ·
 * 素材即答 · 死亡 catch-up）/ settle 批与迟到 watch / abort 父维度过滤 / 死亡批与
 * catch-up 消费 / respond 回执处置 / 父死亡摘除 / clearSession / hasClaimsOf 短路。
 *
 * 材料形态：零 I/O 纯映射（__tests__/helpers/notify-claims-harness.ts）；无时钟依赖。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ClaimLedger, RespondTarget } from './notify-claims.js'
import { createClaimLedger } from './notify-claims.js'
import { createLedgerHarness, P, S } from './__tests__/helpers/notify-claims-harness.js'

const h = createLedgerHarness()
const { makeLedger } = h

beforeEach(() => {
  h.reset()
})

afterEach(() => {
  h.disposeAll()
  vi.restoreAllMocks()
})

function armClaim(l: ClaimLedger, notifyId: string, opts?: { parent?: string; session?: string; kind?: 'claim' | 'lifetime' }): void {
  expect(
    l.arm({
      parentSid: opts?.parent ?? P,
      notifyId,
      kind: opts?.kind ?? 'claim',
      sessionId: opts?.session ?? S,
    }),
  ).toEqual({ ok: true })
}

/** 单目标素材提取（targets 恒单条的用例形态）。 */
function oneTarget(targets: RespondTarget[]): RespondTarget {
  expect(targets).toHaveLength(1)
  return targets[0]!
}

// ─── arm / 派发位 / 回滚 ──────────────────────────────────────────────────────

describe('arm 与幂等门', () => {
  it('同键重复 arm 拒绝；死亡 catch-up 键占用同门', () => {
    const l = makeLedger()
    armClaim(l, 'n1')
    expect(l.arm({ parentSid: P, notifyId: 'n1', kind: 'claim', sessionId: S })).toEqual({
      ok: false,
      reason: 'duplicate',
    })
    // 死亡（无 watch）→ catch-up 键占用 → 同键 arm 拒绝
    l.onSessionDeath(S, 'exit')
    expect(l.arm({ parentSid: P, notifyId: 'n1', kind: 'claim', sessionId: S })).toEqual({
      ok: false,
      reason: 'duplicate',
    })
  })

  it('markInjected = 派发位：未在册 / 重复置位返回 false；settle 只兑现 dispatched', () => {
    const l = makeLedger()
    expect(l.markInjected(P, 'n1')).toBe(false) // 未在册
    armClaim(l, 'n1')
    expect(l.markInjected(P, 'n1')).toBe(true)
    expect(l.markInjected(P, 'n1')).toBe(false) // 已置位
    // 未派发的 claim 不兑现（U5 门：受理与注入之间 settled 边沿不兑现）
    armClaim(l, 'n2')
    const batch = l.settle(S, 'done')
    expect(batch.fulfilled.map((v) => v.notifyId)).toEqual(['n1'])
    // lifetime 永不参与 settle
    armClaim(l, 'lt', { kind: 'lifetime' })
    expect(l.settle(S, 'done').fulfilled.map((v) => v.notifyId)).toEqual(['n1']) // 仅 settled 素材重试腿；lifetime/n2 不入
  })

  it('disarmDeliveryFailed 摘除映射（受理失败原子回滚）', () => {
    const l = makeLedger()
    armClaim(l, 'n1')
    expect(l.disarmDeliveryFailed(P, 'n1')).toBe(true)
    expect(l.getClaim(P, 'n1')).toBeUndefined()
    expect(l.disarmDeliveryFailed(P, 'n1')).toBe(false)
  })
})

// ─── watch 路由 ───────────────────────────────────────────────────────────────

describe('watch 三路由', () => {
  it('无记录无 catch-up → fail-closed', () => {
    const l = makeLedger()
    expect(l.openWatch(P, 'ghost', 'w1')).toEqual({ action: 'fail-closed' })
  })

  it('armed 记录 → wait（单 watch 槽覆盖带 coveredWatchId）；settled 素材在册 → 即答', () => {
    const l = makeLedger()
    armClaim(l, 'n1')
    expect(l.openWatch(P, 'n1', 'w1')).toEqual({ action: 'wait' })
    expect(l.openWatch(P, 'n1', 'w2')).toEqual({ action: 'wait', coveredWatchId: 'w1' })
    expect(l.getClaim(P, 'n1')?.watchId).toBe('w2')

    // 派发 → settle 登记素材 → 新 watch 即答同素材
    l.markInjected(P, 'n1')
    const batch = l.settle(S, 'done')
    expect(batch.settleSeq).toBe(1)
    expect(oneTarget(batch.targets).payload).toEqual({ type: 'settled', outcome: 'done', settleSeq: 1, fulfills: 1 })
    const late = l.openWatch(P, 'n1', 'w3')
    expect(late.action).toBe('respond')
    if (late.action === 'respond') {
      expect(late.target.payload).toEqual({ type: 'settled', outcome: 'done', settleSeq: 1, fulfills: 1 })
      expect(late.target.watchId).toBe('w3')
    }
  })

  it('死亡 catch-up：无 watch 死亡后迟到 watch 拿真实死亡原因；成功回执消费', () => {
    const l = makeLedger()
    armClaim(l, 'n1')
    const death = l.onSessionDeath(S, 'delete')
    expect(death.deathSeq).toBe(1)
    expect(death.targets).toHaveLength(0)
    expect(death.terminated).toHaveLength(1)

    const late = l.openWatch(P, 'n1', 'w1')
    expect(late.action).toBe('respond')
    if (late.action === 'respond') {
      expect(late.target.payload).toEqual({ type: 'death', cause: 'delete', deathSeq: 1, fulfills: 1 })
      expect(late.target.sessionId).toBe(S)
    }
    // 回执成功 → catch-up 消费；再开表 → fail-closed
    expect(l.onRespond(P, 'n1', true)).toBe('deleted')
    expect(l.openWatch(P, 'n1', 'w2')).toEqual({ action: 'fail-closed' })
  })
})

// ─── settle / abort / death 批 ────────────────────────────────────────────────

describe('settle / abort / death 批', () => {
  it('settle 空批不占号；多 claim 同批共享 seq 与 fulfills', () => {
    const l = makeLedger()
    expect(l.settle(S, 'done')).toEqual({ settleSeq: 0, fulfilled: [], targets: [] })
    armClaim(l, 'a')
    armClaim(l, 'b')
    l.markInjected(P, 'a')
    l.markInjected(P, 'b')
    l.openWatch(P, 'b', 'w1') // 只有挂 watch 的记录产 respond 素材
    const batch = l.settle(S, 'error')
    expect(batch.settleSeq).toBe(1)
    expect(batch.fulfilled).toHaveLength(2)
    const t = oneTarget(batch.targets)
    expect(t.payload).toEqual({ type: 'settled', outcome: 'error', settleSeq: 1, fulfills: 2 })
    expect(t.notifyId).toBe('b')
    // 素材已登记 → hasClaimsOf 短路（card-07-5：重读零兑现不触发）
    expect(l.hasClaimsOf(S)).toBe(false)
    // 再 settle：settled 素材重试腿重入（respond 失败重试通道；回执成功即删无重复）
    expect(l.settle(S, 'done').fulfilled.map((v) => v.notifyId)).toEqual(['a', 'b'])
  })

  it('abortClaims 只清发起方自己的 claim（card-08-1）；有 watch 登记素材、无 watch 即摘', () => {
    const l = makeLedger()
    armClaim(l, 'mine', { parent: P })
    armClaim(l, 'other', { parent: 'parent-b' })
    armClaim(l, 'lt', { kind: 'lifetime' })
    const batch = l.abortClaims(S, P)
    expect(batch.aborted.map((v) => v.notifyId)).toEqual(['mine'])
    expect(batch.targets).toHaveLength(0) // 无 watch → 当场摘除
    expect(l.getClaim(P, 'mine')).toBeUndefined()
    expect(l.getClaim('parent-b', 'other')).toBeDefined()
    expect(l.getClaim(P, 'lt')).toBeDefined()

    // 有 watch → 素材在册待回执
    armClaim(l, 'watched')
    l.openWatch(P, 'watched', 'w1')
    const b2 = l.abortClaims(S, P)
    expect(oneTarget(b2.targets).payload).toEqual({ type: 'aborted' })
    expect(l.getClaim(P, 'watched')?.state).toBe('aborted')
    // 迟到 watch 即答 aborted
    expect(l.openWatch(P, 'watched', 'w2').action).toBe('respond')
  })

  it('onSessionDeath：有 watch 即答 + 摘除；无 watch 入 catch-up；fulfills 只计 claim；空批不占号', () => {
    const l = makeLedger()
    expect(l.onSessionDeath(S, 'exit')).toEqual({ deathSeq: 0, fulfills: 0, terminated: [], targets: [] })
    armClaim(l, 'c1')
    armClaim(l, 'lt', { kind: 'lifetime' })
    l.openWatch(P, 'c1', 'w1')
    const death = l.onSessionDeath(S, 'exit')
    expect(death.deathSeq).toBe(1)
    expect(death.fulfills).toBe(1) // lifetime 不计
    expect(death.terminated).toHaveLength(2)
    const t = oneTarget(death.targets)
    expect(t.payload).toEqual({ type: 'death', cause: 'exit', deathSeq: 1, fulfills: 1 })
    expect(l.getClaim(P, 'c1')).toBeUndefined()
    expect(l.getClaim(P, 'lt')).toBeUndefined()
    expect(l.count()).toBe(1) // lifetime 无 watch → catch-up 键占用
    expect(l.clearSession(S)).toBe(0) // 死亡收尾链不动目标侧 catch-up（card-03-1：迟到 watch 消费）
    expect(l.count()).toBe(1) // catch-up 存活
  })

  it('clearSession：清映射 + 计数器 + 本 id 作为父键的 catch-up（card-08-2）；目标侧 catch-up 存活到迟到 watch 消费（card-03-1）', () => {
    const l = makeLedger()
    armClaim(l, 'n1')
    l.onSessionDeath(S, 'exit') // n1 无 watch → catch-up
    expect(l.clearSession(S)).toBe(0) // 死亡收尾链（onSessionDeath → clearSession）不动目标侧 catch-up
    expect(l.openWatch(P, 'n1', 'w1').action).toBe('respond') // catch-up 仍在，迟到 watch 拿真实死亡原因
    // 本 id 作为父键：parent=S 的死亡 catch-up 项随父删除一并回收（card-08-2）
    l.arm({ parentSid: S, notifyId: 'x', kind: 'claim', sessionId: 'grandchild' })
    l.onSessionDeath('grandchild', 'exit')
    expect(l.count()).toBe(2) // n1 目标侧 + x 父键侧两项 catch-up
    expect(l.clearSession(S)).toBe(0) // 'x' 记录目标为 grandchild，不随 S 的目标清理摘除；父键侧 catch-up 回收
    expect(l.count()).toBe(1)
    expect(l.openWatch(S, 'x', 'w1')).toEqual({ action: 'fail-closed' }) // 父键侧已回收
  })
})

// ─── respond 回执 / 父死亡 ────────────────────────────────────────────────────

describe('respond 回执与父死亡', () => {
  it('onRespond：true 删除 / false 保留待重试 / absent 空转；catch-up 同语义', () => {
    const l = makeLedger()
    armClaim(l, 'n1')
    l.markInjected(P, 'n1')
    l.settle(S, 'done')
    expect(l.onRespond(P, 'n1', false)).toBe('kept') // 发起方不可达 → 保留重试
    expect(l.getClaim(P, 'n1')).toBeDefined()
    expect(l.onRespond(P, 'n1', true)).toBe('deleted')
    expect(l.onRespond(P, 'n1', true)).toBe('absent')

    armClaim(l, 'n2')
    l.onSessionDeath(S, 'exit') // catch-up（无 watch）
    expect(l.onRespond(P, 'n2', false)).toBe('kept')
    expect(l.onRespond(P, 'n2', true)).toBe('deleted')
  })

  it('orphanByParent：只摘该父的记录，返回 warn 素材，不 respond', () => {
    const l = makeLedger()
    armClaim(l, 'a', { parent: P })
    armClaim(l, 'b', { parent: 'parent-b' })
    const batch = l.orphanByParent(P)
    expect(batch.orphaned.map((v) => v.notifyId)).toEqual(['a'])
    expect(batch.orphaned[0]!.state).toBe('armed')
    expect(l.getClaim(P, 'a')).toBeUndefined()
    expect(l.getClaim('parent-b', 'b')).toBeDefined()
    expect(l.count()).toBe(1)
  })
})

// ─── hasClaimsOf / count ──────────────────────────────────────────────────────

describe('hasClaimsOf 与 count', () => {
  it('hasClaimsOf：已派发未登记素材 = true；未派发 / 已登记素材 / lifetime = false', () => {
    const l = makeLedger()
    armClaim(l, 'n1')
    expect(l.hasClaimsOf(S)).toBe(false) // 未派发
    l.markInjected(P, 'n1')
    expect(l.hasClaimsOf(S)).toBe(true)
    l.settle(S, 'done')
    expect(l.hasClaimsOf(S)).toBe(false) // 素材已登记（card-07-5）
    armClaim(l, 'lt', { kind: 'lifetime' })
    l.markInjected(P, 'lt')
    expect(l.hasClaimsOf(S)).toBe(false) // lifetime 不参与
  })

  it('count = 主账 + catch-up；dispose 空转', () => {
    const l = makeLedger()
    armClaim(l, 'n1')
    armClaim(l, 'n2')
    l.onSessionDeath(S, 'exit') // 两键入 catch-up（无 watch）
    expect(l.count()).toBe(2)
    expect(() => l.dispose()).not.toThrow()
  })
})
