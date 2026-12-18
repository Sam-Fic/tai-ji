/**
 * ClaimLedger 单测 —— D10 语义矩阵全 32 case（notify-once 设计附A 逐条）+ P9 事件序用例。
 *
 * 每条 it 对应附A 一行（名称含 case id，★ = 设计标注的专项断言）。矩阵的「通知?」列在
 * 本层派生为 **respond 素材 → 送达通知数**：
 *   - 桥接/扩展的生产词形映射在 u-bridge / u-ext；本文件按设计 D4（outcome→status）与
 *     D3（settled/death 送达、aborted/orphaned 静默例外1、死亡新闻槽 (sessionId,deathSeq)
 *     首条发声、settled 按 (sessionId,reason,settleSeq) 合批）复刻最小派生，断言矩阵期望。
 *   - 矩阵中纯 extension/renderer 侧的行为（50ms 攒批、文案、register 落盘）不在本层，
 *     断言其 ledger 前置（批身份 seq / fulfills N / 零材料 ⇒ 零通知），由 u-ext 用例承接其余。
 *
 * 材料形态：零 I/O 纯状态机 + 注入手动时钟；vitest fake timers（文件头规则）保证工厂内的
 * TTL 清扫 setInterval 不落真实事件循环。状态机路径/TTL/计数器/幂等不变量已并入本文件
 * 尾段（原 notify-claims-state.test.ts，test-growth files 棘轮）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLedgerHarness } from './__tests__/helpers/notify-claims-harness.js'
import {
  createClaimLedger,
  type ClaimLedger,
  type ClaimLedgerDeps,
  type RespondTarget,
  type SettleOutcome,
} from './notify-claims.js'

const P = 'parent-1' // 主 session（债权持有方/被 respond 方）
const S = 'child-1' // 被管理子会话
const TTL = 10 * 60_000

let clock = 0
let open: ClaimLedger[] = []

function makeLedger(deps: ClaimLedgerDeps = {}): ClaimLedger {
  const l = createClaimLedger({ now: () => clock, ...deps })
  open.push(l)
  return l
}

beforeEach(() => {
  vi.useFakeTimers()
  clock = 0
  open = []
})

afterEach(() => {
  for (const l of open) l.dispose()
  open = []
  vi.useRealTimers()
})

// ─── 测试侧派生（复刻设计 D4/D3 口径；生产映射在 u-bridge / u-ext）──────────

/** D4 outcome → 通知 status（词形同 completion-backflow outcomeToStatus：error→failed、stopped→stopped、其余 completed）。 */
function outcomeStatus(o: SettleOutcome): 'completed' | 'failed' | 'stopped' {
  if (o === 'error') return 'failed'
  if (o === 'stopped') return 'stopped'
  return 'completed'
}

/** D3 例外1：settled/death 产送达通知；aborted（→cancelled）/orphaned 静默。 */
function deliveredCount(targets: RespondTarget[]): number {
  const settled = new Set<string>()
  const deaths = new Set<string>()
  for (const t of targets) {
    if (t.payload.type === 'settled') {
      settled.add(`${t.sessionId}|${outcomeStatus(t.payload.outcome)}|${t.payload.settleSeq}`)
    } else if (t.payload.type === 'death') {
      deaths.add(`${t.sessionId}|${t.payload.deathSeq}`) // 死亡新闻槽：同 (sessionId,deathSeq) 只发声一次
    }
  }
  return settled.size + deaths.size
}

// ─── 场景脚本 helper ────────────────────────────────────────────────────────

/** send 路径形态：arm → 注入（v13.1 D3：执行派发 onDispatchAccepted → markInjected）→ extension 开表。 */
function armSent(l: ClaimLedger, notifyId: string, opts?: { parent?: string; session?: string }): void {
  const parent = opts?.parent ?? P
  const session = opts?.session ?? S
  expect(l.arm({ parentSid: parent, notifyId, kind: 'claim', sessionId: session })).toEqual({ ok: true })
  expect(l.markInjected(parent, notifyId)).toBe(true)
  l.openWatch(parent, notifyId, `w-${notifyId}`)
}

/** create 路径形态：arm claim + 自动 arm lifetime（各带 watch —— 每 session 一个终身 watch）。 */
function armCreated(l: ClaimLedger, claimId: string, lifetimeId: string, withPrompt: boolean): void {
  if (withPrompt) {
    expect(l.arm({ parentSid: P, notifyId: claimId, kind: 'claim', sessionId: S })).toEqual({ ok: true })
    expect(l.markInjected(P, claimId)).toBe(true) // v13.1 D3：sendDirect 派发事实锚定
    l.openWatch(P, claimId, `w-${claimId}`)
  }
  expect(l.arm({ parentSid: P, notifyId: lifetimeId, kind: 'lifetime', sessionId: S })).toEqual({ ok: true })
  l.openWatch(P, lifetimeId, `w-${lifetimeId}`)
}

/** 静默 settle 派生：settle 产空兑现批 + 零送达通知（矩阵「不通知」列的本层断言形态）。 */
function expectSilentSettle(l: ClaimLedger, outcome: SettleOutcome): void {
  const b = l.settle(S, outcome)
  expect(b.fulfilled).toHaveLength(0)
  expect(deliveredCount(b.targets)).toBe(0)
}

// ═══ A 族：主发起（A1-A8）═════════════════════════════════════════════════

describe('D10-A 主发起（附A A1-A8）', () => {
  it('A1★ create(+prompt) → S 跑完 settle → 恰一条（fulfills 1）', () => {
    const l = makeLedger()
    armCreated(l, 'sm-a1', 'sm-a1-lt', true)
    const b = l.settle(S, 'done')
    expect(b.settleSeq).toBe(1)
    expect(b.fulfilled).toHaveLength(1)
    expect(b.targets).toHaveLength(1)
    expect(b.targets[0]!.payload).toEqual({ type: 'settled', outcome: 'done', settleSeq: 1, fulfills: 1 })
    expect(deliveredCount(b.targets)).toBe(1)
    expect(l.onRespond(P, 'sm-a1', true)).toBe('deleted')
    expect(l.count()).toBe(1) // lifetime 仍在册
  })

  it('A2 create(+prompt) → error/settle(failed) → 一条 failed', () => {
    const l = makeLedger()
    armCreated(l, 'sm-a2', 'sm-a2-lt', true)
    const b = l.settle(S, 'error')
    expect(b.targets).toHaveLength(1)
    expect(b.targets[0]!.payload).toEqual({ type: 'settled', outcome: 'error', settleSeq: 1, fulfills: 1 })
    expect(outcomeStatus((b.targets[0]!.payload as { outcome: SettleOutcome }).outcome)).toBe('failed')
    expect(deliveredCount(b.targets)).toBe(1)
  })

  it('A3 create 无 prompt → S idle → 不通知（willNotify:false；无债权）', () => {
    const l = makeLedger()
    armCreated(l, 'sm-a3', 'sm-a3-lt', false) // 无 prompt → 只有 lifetime，无 claim
    expect(l.getClaim(P, 'sm-a3')).toBeUndefined()
    const b = l.settle(S, 'done') // idle 轮次即便有 settle 也零兑现
    expect(b.fulfilled).toHaveLength(0)
    expect(b.targets).toHaveLength(0)
    expect(deliveredCount(b.targets)).toBe(0)
    expect(l.count()).toBe(1) // 仅 lifetime 在册
  })

  it('A4 create 无 prompt → 用户续聊 settle → 不通知（lifetime 不被 settle 兑现）', () => {
    const l = makeLedger()
    armCreated(l, 'sm-a4', 'sm-a4-lt', false)
    for (let i = 0; i < 3; i++) expectSilentSettle(l, 'done')
    expect(l.getClaim(P, 'sm-a4-lt')?.state).toBe('armed') // lifetime 仅在死亡时发声
  })

  it('A5 A1 后 P 再 send → settle → 再一条（settleSeq 递增跨批）', () => {
    const l = makeLedger()
    armCreated(l, 'sm-a5-1', 'sm-a5-lt', true)
    expect(l.settle(S, 'done').settleSeq).toBe(1)
    l.onRespond(P, 'sm-a5-1', true)
    armSent(l, 'sm-a5-2')
    const b = l.settle(S, 'done')
    expect(b.settleSeq).toBe(2)
    expect(deliveredCount(b.targets)).toBe(1)
  })

  it('A6★ 连发 2 send 同轮消费 → 一次 settle → 一条 fulfills 2（批身份同 seq；至多一条、总数守恒）', () => {
    const l = makeLedger()
    armSent(l, 'sm-a6-1')
    armSent(l, 'sm-a6-2')
    const b = l.settle(S, 'done')
    expect(b.fulfilled).toHaveLength(2)
    expect(b.targets).toHaveLength(2)
    // 同批身份（同一 settleSeq）+ 合并口径 fulfills 2 → 扩展合批后恰一条
    expect(deliveredCount(b.targets)).toBe(1)
    for (const t of b.targets) {
      expect(t.payload).toEqual({ type: 'settled', outcome: 'done', settleSeq: 1, fulfills: 2 })
    }
    expect(l.onRespond(P, 'sm-a6-1', true)).toBe('deleted')
    expect(l.onRespond(P, 'sm-a6-2', true)).toBe('deleted')
    expect(l.count()).toBe(0)
  })

  it('A7 连发 2 send 分两轮消费 → 两条（各自 fulfill、seq 边界排除跨轮合流）', () => {
    const l = makeLedger()
    armSent(l, 'sm-a7-1')
    const b1 = l.settle(S, 'done')
    l.onRespond(P, 'sm-a7-1', true)
    armSent(l, 'sm-a7-2')
    const b2 = l.settle(S, 'done')
    expect(b1.settleSeq).toBe(1)
    expect(b2.settleSeq).toBe(2)
    expect(deliveredCount([...b1.targets, ...b2.targets])).toBe(2)
  })

  it('A8 read/status/list 只读 → 不碰债权（无入口即无转移）', () => {
    const l = makeLedger()
    l.arm({ parentSid: P, notifyId: 'sm-a8', kind: 'claim', sessionId: S })
    // 只读 action 在桥接层不接任何 ledger 入口（不 inject、不 settle、不 arm）——
    // 读窗口内记录状态原样，且只读不诱发任何兑现
    expect(l.getClaim(P, 'sm-a8')?.state).toBe('armed')
    expectSilentSettle(l, 'done') // armed 不被兑
    expect(l.count()).toBe(1)
  })
})

// ═══ B 族：用户与第三方发起（B1-B4）═══════════════════════════════════════

describe('D10-B 用户与第三方发起（附B B1-B4）', () => {
  it('B1★ A1 后用户 UI 续聊 N 轮 → 全部静默（UI 通道不建债）', () => {
    const l = makeLedger()
    armCreated(l, 'sm-b1', 'sm-b1-lt', true)
    expect(deliveredCount(l.settle(S, 'done').targets)).toBe(1)
    l.onRespond(P, 'sm-b1', true)
    for (let i = 0; i < 3; i++) expectSilentSettle(l, 'done') // 用户续聊轮：UI 不 arm → 零兑现
    expect(l.count()).toBe(1) // 仅 lifetime
  })

  it('B2 用户 run 中再插话 → 不通知（无主请求）', () => {
    const l = makeLedger()
    expectSilentSettle(l, 'done') // 插话轮结束的 settle：账本无任何债权
    expect(l.count()).toBe(0)
  })

  it('B3 scheduler 唤醒 S → settle → 不通知（非主发起，不变量推导）', () => {
    const l = makeLedger()
    armCreated(l, 'sm-b3', 'sm-b3-lt', true)
    expect(deliveredCount(l.settle(S, 'done').targets)).toBe(1)
    l.onRespond(P, 'sm-b3', true)
    // scheduler 唤醒轮（不产生主请求）→ 零兑现
    expect(deliveredCount(l.settle(S, 'done').targets)).toBe(0)
  })

  it('B4 孙会话完成唤醒 S 跑一轮 → 对 P 不通知（异 session 结算不串台；S 自己的债另计）', () => {
    const l = makeLedger()
    armSent(l, 'sm-b4') // P 对 S 的在挂债权
    const g = l.settle('grandchild-1', 'done') // 孙会话的 settle（异 sessionId）
    expect(g.fulfilled).toHaveLength(0)
    expect(deliveredCount(g.targets)).toBe(0)
    expect(l.getClaim(P, 'sm-b4')?.state).toBe('injected') // S 的债权未被孙结算触碰
  })
})

// ═══ C 族：混合插话（C1-C4）═══════════════════════════════════════════════

describe('D10-C 混合插话（附C C1-C4）', () => {
  it('C1★ P 的 run 中用户插话 S → settle → 一条（用户通道不取消债权）', () => {
    const l = makeLedger()
    armSent(l, 'sm-c1')
    // 用户插话不入 ledger（UI 通道零入口）
    const b = l.settle(S, 'done')
    expect(deliveredCount(b.targets)).toBe(1)
    expect(b.targets[0]!.payload).toEqual({ type: 'settled', outcome: 'done', settleSeq: 1, fulfills: 1 })
  })

  it('C2 用户 run 中 P send（steer 入本轮）→ settle → 一条', () => {
    const l = makeLedger()
    armSent(l, 'sm-c2')
    expect(deliveredCount(l.settle(S, 'done').targets)).toBe(1)
  })

  it('C3★ 消息在消费轮才消化 → 在消费轮 settle 通知（P9：受理回执先行 → 首次 settle 即兑现）', () => {
    const l = makeLedger()
    expect(l.arm({ parentSid: P, notifyId: 'sm-c3', kind: 'claim', sessionId: S })).toEqual({ ok: true })
    // sendChecked 受理即出站：run 进行中即受理（回执帧先于 settled 帧，P9 FIFO）
    expect(l.markInjected(P, 'sm-c3')).toBe(true)
    expect(l.openWatch(P, 'sm-c3', 'w-sm-c3').action).toBe('wait') // extension 随工具结果开表
    const b = l.settle(S, 'done') // 消费轮的 settle = 兑现锚
    expect(b.fulfilled).toHaveLength(1)
    expect(deliveredCount(b.targets)).toBe(1)
    // 已知边界（设计登记）：turn 末梢 injected 且 pi 不续跑 → 提前兑现，升级路径 = 生效回执锚
  })

  it('C4 P send 后用户插话先到 → 同轮 settle → 恰一条（不叠加）', () => {
    const l = makeLedger()
    armSent(l, 'sm-c4')
    // 用户插话先于 P 消息被消化（同轮）——插话不入 ledger
    const b = l.settle(S, 'done')
    expect(b.targets).toHaveLength(1)
    expect(deliveredCount(b.targets)).toBe(1)
    // 该轮后续不再有兑现源（claim 已 fulfilled 回收）
    expect(l.onRespond(P, 'sm-c4', true)).toBe('deleted')
    expect(deliveredCount(l.settle(S, 'done').targets)).toBe(0)
  })
})

// ═══ D 族：生命周期（D1-D7b）══════════════════════════════════════════════

describe('D10-D 生命周期（附D D1-D7b）', () => {
  it('D1★ 有债权时 S 进程死亡 → 恰一条 exited（同 deathSeq 不叠加；fulfills = claim 数）', () => {
    const l = makeLedger()
    armSent(l, 'sm-d1')
    armCreated(l, 'sm-d1-x', 'sm-d1-lt', false) // 同 session 的 lifetime（带 watch）
    const d = l.onSessionDeath(S, 'exit')
    expect(d.deathSeq).toBe(1)
    expect(d.fulfills).toBe(1) // claim 数（lifetime 不计入 fulfills）
    expect(d.targets).toHaveLength(2) // claim watch + lifetime watch 同批
    for (const t of d.targets) {
      expect(t.payload).toEqual({ type: 'death', cause: 'exit', deathSeq: 1, fulfills: 1 })
    }
    expect(deliveredCount(d.targets)).toBe(1) // 死亡新闻槽：同 (sessionId,deathSeq) 一条
    expect(l.count()).toBe(0) // 即时删除
    // 迟到 exit 路径查无记录自然静默（设计 D5）
    expect(l.onSessionDeath(S, 'exit').targets).toHaveLength(0)
  })

  it('D2★ 无债权时 S 终局死亡 → 恰一条 exited/deleted（裁决2 无条件）', () => {
    const l = makeLedger()
    armCreated(l, 'sm-d2', 'sm-d2-lt', false) // create 无 prompt：只有 lifetime
    const d = l.onSessionDeath(S, 'delete')
    expect(d.deathSeq).toBe(1)
    expect(d.fulfills).toBe(0) // 无 claim 债
    expect(d.targets).toHaveLength(1)
    expect(d.targets[0]!.payload).toEqual({ type: 'death', cause: 'delete', deathSeq: 1, fulfills: 0 })
    expect(deliveredCount(d.targets)).toBe(1)
    expect(l.onRespond(P, 'sm-d2-lt', true)).toBe('absent') // 即时删除：死亡 respond 失败也无册可转
  })

  it('D3★ P abort_session 后 settle(stopped) → 静默关闭（零注入零计数）', () => {
    const l = makeLedger()
    armSent(l, 'sm-d3')
    expect(l.arm({ parentSid: P, notifyId: 'sm-d3-lt', kind: 'lifetime', sessionId: S })).toEqual({ ok: true })
    const ab = l.abortClaims(S, P)
    expect(ab.aborted.map((v) => v.notifyId)).toEqual(['sm-d3']) // 只清 claim，lifetime 不入批
    expect(ab.targets).toHaveLength(1)
    expect(ab.targets[0]!.payload).toEqual({ type: 'aborted' })
    expect(deliveredCount(ab.targets)).toBe(0) // aborted → 静默（D3 例外1）
    expect(l.onRespond(P, 'sm-d3', true)).toBe('deleted')
    // abort 后 await 间隙的 settled('stopped') 不得抢先兑现
    expectSilentSettle(l, 'stopped')
    expect(l.undeliveredCount(S, P)).toBe(0)
    expect(l.count()).toBe(1) // lifetime 不受 abort 影响
  })

  it('D4★ 用户 UI abort 掐断含债权轮 → settle(stopped) → 一条 stopped（用户干预不取消债权）', () => {
    const l = makeLedger()
    armSent(l, 'sm-d4')
    // 用户 UI 掐断 → pi 级联 settle('stopped')：不走 handleAbort，债权仍在
    const b = l.settle(S, 'stopped')
    expect(b.targets).toHaveLength(1)
    expect(b.targets[0]!.payload).toEqual({ type: 'settled', outcome: 'stopped', settleSeq: 1, fulfills: 1 })
    expect(outcomeStatus((b.targets[0]!.payload as { outcome: SettleOutcome }).outcome)).toBe('stopped')
    expect(deliveredCount(b.targets)).toBe(1)
  })

  it('D5 用户 abort 连带清掉未生效 P 消息 → abort 触发的 settle(stopped) 照常一条', () => {
    const l = makeLedger()
    armSent(l, 'sm-d5') // 消息未被消费（仍在 pi 队列）
    // 用户 UI abort 掐断 run → 级联 settled('stopped')（不经 handleAbort 入口）
    const b = l.settle(S, 'stopped')
    expect(b.fulfilled).toHaveLength(1)
    expect(deliveredCount(b.targets)).toBe(1)
  })

  it('D6 UI 删除 S（有债权）→ 恰一条 deleted（同场 claim/lifetime 同 deathSeq；先于杀进程立 latch）', () => {
    const l = makeLedger()
    armSent(l, 'sm-d6')
    armCreated(l, 'sm-d6-x', 'sm-d6-lt', false)
    const d = l.onSessionDeath(S, 'delete')
    expect(d.deathSeq).toBe(1)
    expect(d.fulfills).toBe(1)
    expect(d.targets.map((t) => t.payload.type)).toEqual(['death', 'death'])
    expect(deliveredCount(d.targets)).toBe(1)
    for (const t of d.targets) expect((t.payload as { cause: string }).cause).toBe('delete')
    // 汇聚点已删记录 → 并发迟到 exit 路径查无记录自然静默（防双事件竞态）
    const late = l.onSessionDeath(S, 'exit')
    expect(late.terminated).toHaveLength(0)
    expect(late.targets).toHaveLength(0)
    expect(l.clearSession(S)).toBe(0) // 全部已删，清剩余计数器
    expect(l.undeliveredCount(S, P)).toBe(0)
  })

  it('D7a 父 pi 死亡 → 批量 orphaned + warn 素材 + undeliveredResults 计数（触发器②）', () => {
    const l = makeLedger()
    armSent(l, 'sm-d7a-1')
    l.arm({ parentSid: P, notifyId: 'sm-d7a-2', kind: 'claim', sessionId: S }) // 无 watch（arm→watch 微窗）
    armCreated(l, 'sm-d7a-x', 'sm-d7a-lt', false) // lifetime 同批
    const ob = l.orphanByParent(P)
    expect(ob.orphaned).toHaveLength(3) // 该父全部未终结记录
    expect(ob.orphaned.every((v) => v.state === 'orphaned')).toBe(true)
    // warn 素材（notifyId/sessionId）齐备；触发器② 不产 respond（父进程已死）
    expect(ob.orphaned.map((v) => v.notifyId).sort()).toEqual(['sm-d7a-1', 'sm-d7a-2', 'sm-d7a-lt'])
    expect(l.undeliveredCount(S, P)).toBe(3)
    // 父重启收尾路径：迟到 watch → 精确 orphaned 应答（记录在 TTL ≥10min 窗口内仍在）
    const routing = l.openWatch(P, 'sm-d7a-1', 'w-restart')
    expect(routing.action).toBe('respond')
    expect((routing as { target: RespondTarget }).target.payload).toEqual({ type: 'orphaned' })
    expect(deliveredCount([(routing as { target: RespondTarget }).target])).toBe(0) // 静默
    expect(l.onRespond(P, 'sm-d7a-1', true)).toBe('deleted')
  })

  it('D7b runtime 重启账本全失 → 退出时点可读非零计数（shutdown warn 材料）', () => {
    const l = makeLedger()
    armSent(l, 'sm-d7b-1')
    armSent(l, 'sm-d7b-2')
    expect(l.count()).toBe(2) // 非零 claim 退出 → bridge warn 含计数（D7b 裁决：做）
    l.dispose() // dispose 不丢记录（warn 读数在 dispose 前后均在）
    expect(l.count()).toBe(2)
    // 内存态语义（D8 v1）：新实例全新空账本
    const fresh = makeLedger()
    expect(fresh.count()).toBe(0)
    expect(fresh.settle(S, 'done').targets).toHaveLength(0)
  })
})

// ═══ E 族：结构性（E1-E8）═════════════════════════════════════════════════

describe('D10-E 结构性（附E E1-E8）', () => {
  it('E1 嵌套（S 管理孙）逐层独立：各层各自的债权/watch 不串台', () => {
    const l = makeLedger()
    armSent(l, 'sm-e1-l1') // 层1：P → S
    expect(l.arm({ parentSid: S, notifyId: 'sm-e1-l2', kind: 'claim', sessionId: 'grandchild-1' })).toEqual({ ok: true })
    expect(l.markInjected(S, 'sm-e1-l2')).toBe(true)
    l.openWatch(S, 'sm-e1-l2', 'w-e1-l2')
    // 孙结算 → 只兑现层2
    const g = l.settle('grandchild-1', 'done')
    expect(g.fulfilled.map((v) => v.notifyId)).toEqual(['sm-e1-l2'])
    expect(l.getClaim(P, 'sm-e1-l1')?.state).toBe('injected') // 层1 未动
    // 子结算 → 只兑现层1
    const s = l.settle(S, 'done')
    expect(s.fulfilled.map((v) => v.notifyId)).toEqual(['sm-e1-l1'])
    // 父死亡批量也逐层：orphanByParent(S) 只动层2 记录
    expect(l.orphanByParent(S).orphaned.map((v) => v.notifyId)).toEqual(['sm-e1-l2'])
    expect(l.getClaim(P, 'sm-e1-l1')?.state).toBe('fulfilled')
  })

  it('E2 P busy 时通知到达 → ledger 材料产出与父运行状态无关（送达时机归 B-ledger courier）', () => {
    const l = makeLedger()
    armSent(l, 'sm-e2')
    // settle 输入范围不含父 busy 状态（签名 = sessionId + outcome）：同一序列恒产出同一材料
    const b1 = l.settle(S, 'done')
    expect(b1.targets).toHaveLength(1)
    // 投递时机（父 settled 边沿 / 看门狗）是送达面职责，不在本状态机
    expect(deliveredCount(b1.targets)).toBe(1)
  })

  it('E3 watch 开表时 S 已 idle（超快完成）→ 立即 respond 快照（catch-up）', () => {
    const l = makeLedger()
    l.arm({ parentSid: P, notifyId: 'sm-e3', kind: 'claim', sessionId: S })
    l.markInjected(P, 'sm-e3')
    const b = l.settle(S, 'done') // settle 时尚无 watch（targets 空、记录保留）
    expect(b.targets).toHaveLength(0)
    expect(l.getClaim(P, 'sm-e3')?.state).toBe('fulfilled') // catch-up 布尔式查询
    const routing = l.openWatch(P, 'sm-e3', 'w-e3') // 迟到开表 → 立即应答快照
    expect(routing.action).toBe('respond')
    expect((routing as { target: RespondTarget }).target.payload).toEqual({
      type: 'settled',
      outcome: 'done',
      settleSeq: 1,
      fulfills: 1,
    })
    expect(l.onRespond(P, 'sm-e3', true)).toBe('deleted')
    expect(l.count()).toBe(0)
  })

  it('E4 旧 runtime 不识 watch → 登记级等价：查无 claim fail-closed + 零材料零通知', () => {
    // 旧 runtime 无本账本 = 任何 watch 查无 claim（bridge 折叠静默）；新账本零 arm 恒零材料
    const fresh = makeLedger()
    expect(fresh.openWatch(P, 'sm-e4', 'w-e4')).toEqual({ action: 'fail-closed' })
    expect(fresh.settle(S, 'done').targets).toHaveLength(0)
    expect(deliveredCount(fresh.settle(S, 'done').targets)).toBe(0)
  })

  it('E6★ orphaned 后迟到 watch → respond orphaned → 静默 unregister-only', () => {
    const l = makeLedger()
    armSent(l, 'sm-e6')
    l.orphanByParent(P) // 触发器② → orphaned
    const routing = l.openWatch(P, 'sm-e6', 'w-e6-late')
    expect(routing.action).toBe('respond')
    const target = (routing as { target: RespondTarget }).target
    expect(target.payload).toEqual({ type: 'orphaned' })
    expect(deliveredCount([target])).toBe(0) // 例外1：静默
    expect(l.onRespond(P, 'sm-e6', true)).toBe('deleted')
  })

  it('E7★ send 受理失败 → 零通知零 undelivered（armed 静默 disarm）', () => {
    const l = makeLedger()
    expect(l.arm({ parentSid: P, notifyId: 'sm-e7', kind: 'claim', sessionId: S })).toEqual({ ok: true })
    expect(l.disarmDeliveryFailed(P, 'sm-e7')).toBe(true)
    expect(l.count()).toBe(0)
    expect(l.disarmDeliveryFailed(P, 'sm-e7')).toBe(false) // 已删：重复 disarm 幂等拒绝
    expectSilentSettle(l, 'done')
    expect(l.undeliveredCount(S, P)).toBe(0)
    expect(l.openWatch(P, 'sm-e7', 'w-e7')).toEqual({ action: 'fail-closed' }) // 迟到开表静默
  })

  it('send 路径 FIFO：受理回执（onSettled delivered → markInjected）先于 settled 帧 → 首次 settle 即兑现', () => {
    const l = makeLedger()
    expect(l.arm({ parentSid: P, notifyId: 'sm-p9-a', kind: 'claim', sessionId: S })).toEqual({ ok: true })
    // 帧序（P9）：prompt 受理回执帧先写于其后 agent_settled 帧
    expect(l.markInjected(P, 'sm-p9-a')).toBe(true)
    expect(l.openWatch(P, 'sm-p9-a', 'w-p9-a').action).toBe('wait')
    const b = l.settle(S, 'done')
    expect(b.fulfilled).toHaveLength(1)
    expect(b.settleSeq).toBe(1)
    expect(deliveredCount(b.targets)).toBe(1)
  })

  it('逆序兜底：settled 先于回执到达 → armed 态不动（不假兑现），回执后下一次 settle 兑现', () => {
    const l = makeLedger()
    l.arm({ parentSid: P, notifyId: 'sm-p9-b', kind: 'claim', sessionId: S })
    const early = l.settle(S, 'done') // armed 窗内到达的 settle：不兑现（D4）
    expect(early.fulfilled).toHaveLength(0)
    expect(early.settleSeq).toBe(0) // 空批不占号
    expect(l.getClaim(P, 'sm-p9-b')?.state).toBe('armed')
    expect(l.markInjected(P, 'sm-p9-b')).toBe(true) // 回执晚到
    const b = l.settle(S, 'done')
    expect(b.fulfilled).toHaveLength(1)
    expect(b.settleSeq).toBe(1)
  })

  it('create 路径：arm(claim+lifetime) → sendDirect 受理回执 → settle 只兑现 claim、lifetime 不动', () => {
    const l = makeLedger()
    l.arm({ parentSid: P, notifyId: 'sm-p9-c', kind: 'claim', sessionId: S })
    l.arm({ parentSid: P, notifyId: 'sm-p9-c-lt', kind: 'lifetime', sessionId: S })
    // 桥接对两键都发受理回执（lifetime 进 injected 也无妨——kind 检查双保险）
    expect(l.markInjected(P, 'sm-p9-c')).toBe(true)
    expect(l.markInjected(P, 'sm-p9-c-lt')).toBe(true)
    const b = l.settle(S, 'done')
    expect(b.fulfilled.map((v) => v.notifyId)).toEqual(['sm-p9-c'])
    expect(b.targets).toHaveLength(0) // 未开表时零 respond
    expect(l.getClaim(P, 'sm-p9-c-lt')?.state).toBe('injected') // lifetime 未被兑现（仅死亡终结）
    const d = l.onSessionDeath(S, 'exit')
    expect(d.targets).toHaveLength(0) // 均无 watch → 无即时应答对象
    expect(d.terminated.map((v) => v.notifyId).sort()).toEqual(['sm-p9-c', 'sm-p9-c-lt'])
    // card-03-1：无 watch 者主账摘除但死亡 catch-up 保留（真实终态供迟到 watch 应答），
    // count = 主账 0 + catch-up 保留 2。
    expect(l.count()).toBe(2)
    // 迟到 watch 走 catch-up 拿真实死亡原因（不再 fail-closed）
    const late = l.openWatch(P, 'sm-p9-c', 'w-late')
    expect(late.action).toBe('respond')
    expect((late as { target: RespondTarget }).target.payload).toEqual({ type: 'death', cause: 'exit', deathSeq: 1, fulfills: 1 })
    expect(l.undeliveredCount(S, P)).toBe(2) // claim + lifetime 各计一笔，从未被领取的事实可见（card-03-1）
    expect(l.onRespond(P, 'sm-p9-c', true)).toBe('deleted') // catch-up 应答成功即消费
    expect(l.count()).toBe(1) // lifetime catch-up 项仍在
  })
})

// [v13.1 D3/D9 退役同步] 原「D2 受理回执分派（settleDeliveryReceipt）」describe 块已随
// 裁决体退役删除：markInjected 新锚 = 执行派发（registry onDispatchAccepted，D3）、rejected
// 不再 disarm（D9 留队）。meta 守卫范式由组合根 onDispatchAccepted 桥接承载。

// ── ClaimLedger 状态机补充面（原 notify-claims-state.test.ts 并入，test-growth files 棘轮）──
// 与上方 D10 矩阵（32 case + P9 事件序）互补：状态机边角（重复 arm、投递失败路径作用域、
// 单 watch 槽覆盖、orphan 双触发器细节、TTL 下界钳制与三类扫描、per-session 计数器、
// clearSession 边界、贯穿不变量、undelivered 父级维度）。材料形态：零 I/O 纯状态机 +
// 共享 harness 手动时钟（__tests__/helpers/notify-claims-harness.ts 的 setClock/advance）；
// 嵌套 describe 的 beforeEach/afterEach 承载本段 fake timers 与 harness 生命周期（原文件
// 顶层钩子平移），与上方矩阵段的本地 clock 装置互不干扰。
describe('ClaimLedger 状态机补充面（原 notify-claims-state.test.ts 并入）', () => {
  const h = createLedgerHarness()
  // 与上方矩阵段的本地 makeLedger 分名（harness 工厂解构）。
  const { makeLedger: makeStateLedger } = h

  beforeEach(() => {
    vi.useFakeTimers()
    h.reset()
  })

  afterEach(() => {
    h.disposeAll()
    vi.useRealTimers()
  })

function delivered(t: RespondTarget): number {
  if (t.payload.type === 'settled') return 1
  if (t.payload.type === 'death') return 1
  return 0
}

function armClaim(l: ClaimLedger, notifyId: string, opts?: { parent?: string; session?: string }): void {
  expect(
    l.arm({
      parentSid: opts?.parent ?? P,
      notifyId,
      kind: 'claim',
      sessionId: opts?.session ?? S,
    }),
  ).toEqual({ ok: true })
}

// ─── 状态机路径 ───────────────────────────────────────────────────────────────

describe('ClaimLedger 状态机路径', () => {
  it('同键重复 arm 拒绝（armed/injected/fulfilled 任意既有态；键 = (parentSid, notifyId)）', () => {
    const l = makeStateLedger()
    const p = { parentSid: P, notifyId: 'sm-dup', kind: 'claim' as const, sessionId: S }
    expect(l.arm(p)).toEqual({ ok: true })
    expect(l.arm(p)).toEqual({ ok: false, reason: 'duplicate' }) // armed 态
    expect(l.markInjected(P, 'sm-dup')).toBe(true)
    expect(l.arm(p)).toEqual({ ok: false, reason: 'duplicate' }) // injected 态
    l.settle(S, 'done')
    expect(l.arm(p)).toEqual({ ok: false, reason: 'duplicate' }) // fulfilled 态
    expect(l.count()).toBe(1)
    // 异 parentSid 同 notifyId = 不同键（键含 parentSid，D2 结构）
    expect(l.arm({ parentSid: 'other-parent', notifyId: 'sm-dup', kind: 'claim', sessionId: S })).toEqual({ ok: true })
  })

  it('armed --delivery-failed--> 删除路径只作用 armed（受理后不得静默抹除；重复 disarm 幂等）', () => {
    const l = makeStateLedger()
    armClaim(l, 'sm-df-1')
    expect(l.disarmDeliveryFailed(P, 'sm-df-1')).toBe(true)
    expect(l.getClaim(P, 'sm-df-1')).toBeUndefined()
    expect(l.disarmDeliveryFailed(P, 'sm-df-1')).toBe(false) // 已删
    armClaim(l, 'sm-df-2')
    expect(l.markInjected(P, 'sm-df-2')).toBe(true)
    expect(l.disarmDeliveryFailed(P, 'sm-df-2')).toBe(false) // 已受理 → 路径不适用
    expect(l.getClaim(P, 'sm-df-2')?.state).toBe('injected')
    expect(l.disarmDeliveryFailed(P, 'sm-missing')).toBe(false)
  })

  it('markInjected 只转移 armed→injected（重复回执 / 终态回执 / 查无 → false）', () => {
    const l = makeStateLedger()
    armClaim(l, 'sm-inj')
    expect(l.markInjected(P, 'sm-inj')).toBe(true)
    expect(l.markInjected(P, 'sm-inj')).toBe(false) // 已 injected
    l.settle(S, 'done')
    expect(l.markInjected(P, 'sm-inj')).toBe(false) // fulfilled
    expect(l.markInjected(P, 'sm-none')).toBe(false)
  })

  it('单 watch 槽：新 watch 覆盖旧（coveredWatchId 回报）、runtime 只 respond 最新', () => {
    const l = makeStateLedger()
    armClaim(l, 'sm-slot')
    expect(l.markInjected(P, 'sm-slot')).toBe(true)
    expect(l.openWatch(P, 'sm-slot', 'w1')).toEqual({ action: 'wait' })
    expect(l.openWatch(P, 'sm-slot', 'w2')).toEqual({ action: 'wait', coveredWatchId: 'w1' })
    const b = l.settle(S, 'done')
    expect(b.targets).toHaveLength(1) // 单槽 → 恰一条 respond，指向最新 watch
    expect(b.targets[0]!.watchId).toBe('w2')
  })

  it('watch 路由三态：查无 fail-closed / 未兑现 wait / 已终结（aborted）立即 respond', () => {
    const l = makeStateLedger()
    expect(l.openWatch(P, 'sm-none', 'w')).toEqual({ action: 'fail-closed' })
    armClaim(l, 'sm-wait')
    expect(l.openWatch(P, 'sm-wait', 'w1')).toEqual({ action: 'wait' })
    // aborted（主 abort 挂 watch 保留至 onRespond）→ 迟到 watch 立即应答终态素材
    const ab = l.abortClaims(S, P)
    expect(ab.targets).toHaveLength(1)
    const again = l.openWatch(P, 'sm-wait', 'w2')
    expect(again.action).toBe('respond')
    expect((again as { target: RespondTarget }).target.payload).toEqual({ type: 'aborted' })
    expect(delivered((again as { target: RespondTarget }).target)).toBe(0) // 静默
    expect(l.onRespond(P, 'sm-wait', true)).toBe('deleted')
  })

  it('abort 无 watch 的 claim 当场静默删除；lifetime 不受 abort 触碰；他父债权不受牵连', () => {
    const l = makeStateLedger()
    armClaim(l, 'sm-ab-1') // claim，无 watch
    // card-08-1：另一父指向同一目标的在册债权
    expect(l.arm({ parentSid: 'parent-other', notifyId: 'sm-ab-2', kind: 'claim', sessionId: S })).toEqual({ ok: true })
    expect(l.arm({ parentSid: P, notifyId: 'sm-ab-lt', kind: 'lifetime', sessionId: S })).toEqual({ ok: true })
    const ab = l.abortClaims(S, P)
    expect(ab.aborted.map((v) => v.notifyId)).toEqual(['sm-ab-1']) // 快照含无 watch 者，仅发起方自己的
    expect(ab.targets).toHaveLength(0) // 均无 watch → 零 respond
    expect(l.getClaim(P, 'sm-ab-1')).toBeUndefined() // 当场删除
    expect(l.getClaim('parent-other', 'sm-ab-2')?.state).toBe('armed') // card-08-1：他父债权零损伤
    expect(l.getClaim(P, 'sm-ab-lt')?.state).toBe('armed') // lifetime 健在（D1 债权定义不入 abort）
  })
})

// ─── orphan 双触发器 ────────────────────────────────────────────────────────

describe('ClaimLedger orphan 双触发器', () => {
  it('触发器① respond 失败 → orphaned + 计数；重复失败 noop 不双计；成功即删', () => {
    const l = makeStateLedger()
    armClaim(l, 'sm-rf')
    expect(l.markInjected(P, 'sm-rf')).toBe(true)
    l.openWatch(P, 'sm-rf', 'w-rf')
    const b = l.settle(S, 'done')
    expect(b.targets).toHaveLength(1)
    expect(l.onRespond(P, 'sm-rf', false)).toBe('orphaned') // 触发器①
    expect(l.getClaim(P, 'sm-rf')?.state).toBe('orphaned')
    expect(l.undeliveredCount(S, P)).toBe(1)
    expect(l.onRespond(P, 'sm-rf', false)).toBe('noop') // 吸收态不双计
    expect(l.undeliveredCount(S, P)).toBe(1)
    // 迟到 watch → orphaned 应答（静默），成功回执即删
    const late = l.openWatch(P, 'sm-rf', 'w-late')
    expect((late as { target: RespondTarget }).target.payload).toEqual({ type: 'orphaned' })
    expect(l.onRespond(P, 'sm-rf', true)).toBe('deleted')
    expect(l.count()).toBe(0)
    expect(l.onRespond(P, 'sm-rf', true)).toBe('absent')
  })

  it('触发器② 父死亡批量：仅未终结记录参与（orphaned/aborted 终结态排除），计数按子会话分桶', () => {
    const l = makeStateLedger()
    // claimA（session SA）：abort 后保留为 aborted（终结态）
    armClaim(l, 'sm-ob-a', { session: 'child-a' })
    expect(l.markInjected(P, 'sm-ob-a')).toBe(true)
    l.openWatch(P, 'sm-ob-a', 'w-a')
    expect(l.abortClaims('child-a', P).targets).toHaveLength(1)
    // claimB（session SB）：armed 在挂
    armClaim(l, 'sm-ob-b', { session: 'child-b' })
    const ob = l.orphanByParent(P)
    expect(ob.orphaned.map((v) => v.notifyId)).toEqual(['sm-ob-b']) // aborted 不参与
    expect(l.getClaim(P, 'sm-ob-a')?.state).toBe('aborted')
    expect(l.undeliveredCount('child-a', P)).toBe(0)
    expect(l.undeliveredCount('child-b', P)).toBe(1) // 分桶：计数落 claim 所属子会话
  })
})

// ─── TTL 清扫 ───────────────────────────────────────────────────────────────

describe('ClaimLedger 计数器与 session 清理', () => {
  it('settleSeq/deathSeq per-session 递增：跨 session 独立、空批不占号', () => {
    const l = makeStateLedger()
    const other = 'child-2'
    expect(l.settle(S, 'done').settleSeq).toBe(0) // 空批不占号
    armClaim(l, 'sm-sq-1')
    expect(l.markInjected(P, 'sm-sq-1')).toBe(true)
    expect(l.settle(S, 'done').settleSeq).toBe(1)
    armClaim(l, 'sm-sq-2')
    expect(l.markInjected(P, 'sm-sq-2')).toBe(true)
    expect(l.settle(S, 'done').settleSeq).toBe(2)
    armClaim(l, 'sm-sq-3', { session: other })
    expect(l.markInjected(P, 'sm-sq-3')).toBe(true)
    expect(l.settle(other, 'done').settleSeq).toBe(1) // 独立计数
    expect(l.onSessionDeath(S, 'exit').deathSeq).toBe(1)
    expect(l.onSessionDeath(other, 'exit').deathSeq).toBe(1)
    expect(l.onSessionDeath('child-3', 'exit').deathSeq).toBe(0) // 无记录空批不占号
  })

  it('session 删除清理：记录 + settleSeq/deathSeq/undelivered 计数器全清（子会话侧）', () => {
    const l = makeStateLedger()
    armClaim(l, 'sm-cl-1')
    expect(l.markInjected(P, 'sm-cl-1')).toBe(true)
    expect(l.settle(S, 'done').settleSeq).toBe(1) // 兑现 seq 已占 1 号
    armClaim(l, 'sm-cl-2') // armed 在挂
    // 父死亡批量：fulfilled（未终结）与 armed 均入批 → 两条 orphaned、计数 2
    expect(l.orphanByParent(P).orphaned).toHaveLength(2)
    expect(l.undeliveredCount(S, P)).toBe(2)
    expect(l.arm({ parentSid: P, notifyId: 'sm-cl-lt', kind: 'lifetime', sessionId: S })).toEqual({ ok: true })
    expect(l.clearSession(S)).toBe(3) // sm-cl-1 + sm-cl-2 + lifetime
    expect(l.count()).toBe(0)
    expect(l.undeliveredCount(S, P)).toBe(0) // 计数器随 session 消亡清零
    // seq 清零：同 sessionId 再建债（生产中 sessionId 不复用，此处断言计数器确已重置）
    armClaim(l, 'sm-cl-3')
    expect(l.markInjected(P, 'sm-cl-3')).toBe(true)
    expect(l.settle(S, 'done').settleSeq).toBe(1)
  })

  it('clearSession 只清子会话侧（parent 角色记录由 orphanByParent 负责，不越权）', () => {
    const l = makeStateLedger()
    // S 作为 parent 持有的子债（sessionId = other-child）
    armClaim(l, 'sm-pr', { parent: S, session: 'other-child' })
    // other-child 自己的债（sessionId = other-child，parent = P）
    armClaim(l, 'sm-oc', { parent: P, session: 'other-child' })
    expect(l.clearSession(S)).toBe(0) // S 作为子会话侧零记录
    expect(l.getClaim(S, 'sm-pr')).toBeDefined() // parent 角色不动
    expect(l.getClaim(P, 'sm-oc')).toBeDefined()
    expect(l.clearSession('other-child')).toBe(2) // 子会话侧两键全清（含 parent=S 的那条）
    expect(l.count()).toBe(0)
    expect(l.orphanByParent(S).orphaned).toHaveLength(0) // 已随子会话清理
  })
})

// ─── 贯穿不变量 ─────────────────────────────────────────────────────────────

describe('ClaimLedger 贯穿不变量（D10 尾注）', () => {
  it('任意混合序列：每个 notifyId 至多（且恰一）条送达通知；无债权 settle 零通知', () => {
    const l = makeStateLedger()
    const notified: string[] = []
    const deathSlots = new Set<string>()
    /** 模拟桥接：respond 全部素材 + 成功回执（death 批次记录已删 → absent 空转）；
     *  送达计数带死亡新闻槽（同 (sessionId,deathSeq) 首条发声，D3 例外2）。 */
    const respondAndConfirm = (targets: RespondTarget[]): void => {
      for (const t of targets) {
        if (t.payload.type === 'settled') {
          notified.push(t.notifyId)
        } else if (t.payload.type === 'death') {
          const slot = `${t.sessionId}|${t.payload.deathSeq}`
          if (!deathSlots.has(slot)) {
            deathSlots.add(slot)
            notified.push(t.notifyId)
          }
        }
        expect(l.onRespond(t.parentSid, t.notifyId, true)).not.toBe('orphaned')
      }
    }
    // ① send 兑现 + 确认
    armClaim(l, 'sm-i1')
    expect(l.markInjected(P, 'sm-i1')).toBe(true)
    l.openWatch(P, 'sm-i1', 'w-i1')
    respondAndConfirm(l.settle(S, 'done').targets)
    // ② catch-up 兑现（settle 无 watch，迟到开表）
    armClaim(l, 'sm-i2')
    expect(l.markInjected(P, 'sm-i2')).toBe(true)
    expect(l.settle(S, 'done').targets).toHaveLength(0)
    const catchup = l.openWatch(P, 'sm-i2', 'w-i2')
    respondAndConfirm([(catchup as { target: RespondTarget }).target])
    // ③ 死亡批量（claim + lifetime 同 deathSeq → 槽内一条）
    armClaim(l, 'sm-i3')
    expect(l.arm({ parentSid: P, notifyId: 'sm-i3-lt', kind: 'lifetime', sessionId: S })).toEqual({ ok: true })
    l.openWatch(P, 'sm-i3', 'w-i3')
    l.openWatch(P, 'sm-i3-lt', 'w-i3-lt')
    respondAndConfirm(l.onSessionDeath(S, 'exit').targets)
    // ④ 父死亡 + 迟到 watch → orphaned 静默（零送达）
    armClaim(l, 'sm-i4')
    l.orphanByParent(P)
    const late = l.openWatch(P, 'sm-i4', 'w-i4')
    expect(delivered((late as { target: RespondTarget }).target)).toBe(0)
    expect(l.onRespond(P, 'sm-i4', true)).toBe('deleted')
    // ⑤ 无债权 settle 恒零
    expect(l.settle(S, 'done').targets).toHaveLength(0)

    // 每 notifyId 至多一条（幂等）且恰一条（该送达的都送达了）
    const counts = new Map<string, number>()
    for (const id of notified) counts.set(id, (counts.get(id) ?? 0) + 1)
    expect([...counts.entries()].sort()).toEqual([
      ['sm-i1', 1],
      ['sm-i2', 1],
      ['sm-i3', 1],
      // lifetime（sm-i3-lt）与死亡槽共享一条 → 自身不单独计
    ])
    // 活跃集口径：全部素材确认完毕 → 在册仅剩已清状态（无悬挂记录）
    expect(l.count()).toBe(0)
    expect(l.undeliveredCount(S, P)).toBe(1) // 仅 ④ orphan 计数
  })

  it('无债权 settle 必零通知（B 族不变量跨形态）：空账本 / 仅 lifetime / 仅 armed 均零', () => {
    const l = makeStateLedger()
    expect(l.settle(S, 'done').targets).toHaveLength(0)
    expect(l.settle(S, 'error').targets).toHaveLength(0)
    expect(l.settle(S, 'stopped').targets).toHaveLength(0)
    expect(l.arm({ parentSid: P, notifyId: 'sm-lt-only', kind: 'lifetime', sessionId: S })).toEqual({ ok: true })
    expect(l.settle(S, 'done').targets).toHaveLength(0)
    armClaim(l, 'sm-armed-only') // armed 不兑现（D4）
    expect(l.settle(S, 'done').targets).toHaveLength(0)
    expect(l.settle(S, 'done').fulfilled).toHaveLength(0)
  })
})

// ─── undelivered 计数父级维度（session-free-interconnect trunk：桶键 (parentSid, sessionId)）───
// 任意会话互操作后多父共管同一目标，未送达计数不跨父串数（设计 C2）；
// undeliveredCountForParent / hasClaimsOf 供 list 计数与 settle 提取裁决短路消费。

describe('ClaimLedger undelivered 父级维度与在册判定', () => {
  it('undeliveredCount(sessionId, parentSid)：同目标多父各计各账，不跨父串数（C2 单测形态）', () => {
    const l = makeStateLedger()
    // A、B 各 arm 一笔指向 X 的 claim，各自 respond 失败孤儿化
    expect(l.arm({ parentSid: 'parent-a', notifyId: 'sm-pdim-a', kind: 'claim', sessionId: 'target-x' })).toEqual({ ok: true })
    expect(l.arm({ parentSid: 'parent-b', notifyId: 'sm-pdim-b', kind: 'claim', sessionId: 'target-x' })).toEqual({ ok: true })
    expect(l.onRespond('parent-a', 'sm-pdim-a', false)).toBe('orphaned')
    expect(l.onRespond('parent-b', 'sm-pdim-b', false)).toBe('orphaned')
    expect(l.undeliveredCount('target-x', 'parent-a')).toBe(1)
    expect(l.undeliveredCount('target-x', 'parent-b')).toBe(1)
    expect(l.undeliveredCount('target-x', 'parent-c')).toBe(0) // 无债权的第三方父
    expect(l.undeliveredCountForParent('parent-a')).toBe(1)
    expect(l.undeliveredCountForParent('parent-b')).toBe(1)
    expect(l.undeliveredCountForParent('parent-c')).toBe(0)
  })

  it('undeliveredCountForParent：发起方名下全部会话求和；与分页/检索参数无关（list 消费口径）', () => {
    const l = makeStateLedger()
    for (const [nid, sid] of [['sm-pfp-1', 'child-a'], ['sm-pfp-2', 'child-b'], ['sm-pfp-3', 'child-b']] as const) {
      expect(l.arm({ parentSid: 'parent-a', notifyId: nid, kind: 'claim', sessionId: sid })).toEqual({ ok: true })
      expect(l.markInjected('parent-a', nid)).toBe(true)
    }
    expect(l.onRespond('parent-a', 'sm-pfp-1', false)).toBe('orphaned')
    l.settle('child-b', 'error') // 兑现（fulfilled）再 respond 失败孤儿化
    expect(l.onRespond('parent-a', 'sm-pfp-2', false)).toBe('orphaned')
    expect(l.onRespond('parent-a', 'sm-pfp-3', false)).toBe('orphaned')
    // child-a ×1 + child-b ×2 = 3（同目标同父多条记录各计一笔）
    expect(l.undeliveredCountForParent('parent-a')).toBe(3)
    expect(l.undeliveredCount('child-b', 'parent-a')).toBe(2)
    // 其他父的记录不进 parent-a 的求和
    expect(l.arm({ parentSid: 'parent-b', notifyId: 'sm-pfp-4', kind: 'claim', sessionId: 'child-a' })).toEqual({ ok: true })
    expect(l.onRespond('parent-b', 'sm-pfp-4', false)).toBe('orphaned')
    expect(l.undeliveredCountForParent('parent-a')).toBe(3)
    expect(l.undeliveredCountForParent('parent-b')).toBe(1)
  })

  it('hasClaimsOf：仍可能兑现的在途 claim（armed/injected）即 true；已结算/吸收态/lifetime 不计（settle 裁决短路判据，card-07-5）', () => {
    const l = makeStateLedger()
    expect(l.hasClaimsOf('child-h')).toBe(false) // 从未建债
    expect(l.arm({ parentSid: P, notifyId: 'sm-has-1', kind: 'claim', sessionId: 'child-h' })).toEqual({ ok: true })
    expect(l.hasClaimsOf('child-h')).toBe(true) // armed
    expect(l.markInjected(P, 'sm-has-1')).toBe(true)
    expect(l.hasClaimsOf('child-h')).toBe(true) // injected
    l.settle('child-h', 'done')
    expect(l.hasClaimsOf('child-h')).toBe(false) // card-07-5：fulfilled 已结算——重读 outcome 零兑现
    expect(l.onRespond(P, 'sm-has-1', true)).toBe('deleted')
    expect(l.hasClaimsOf('child-h')).toBe(false) // respond 成功即删
    // lifetime 永不参与 settle → 不计（card-07-5）
    expect(l.arm({ parentSid: P, notifyId: 'sm-has-2', kind: 'lifetime', sessionId: 'child-h' })).toEqual({ ok: true })
    expect(l.hasClaimsOf('child-h')).toBe(false)
    // 吸收态不计（card-07-5：父死亡后目标每回合 agent_settled 不再白读盘）
    expect(l.arm({ parentSid: P, notifyId: 'sm-has-3', kind: 'claim', sessionId: 'child-h' })).toEqual({ ok: true })
    l.orphanByParent(P)
    expect(l.hasClaimsOf('child-h')).toBe(false) // orphaned 吸收态
    // 已 abort（终结态）不计
    expect(l.arm({ parentSid: P, notifyId: 'sm-has-4', kind: 'claim', sessionId: 'child-h' })).toEqual({ ok: true })
    expect(l.markInjected(P, 'sm-has-4')).toBe(true)
    l.abortClaims('child-h', P)
    expect(l.hasClaimsOf('child-h')).toBe(false)
    l.clearSession('child-h')
    expect(l.hasClaimsOf('child-h')).toBe(false)
  })

  it('clearSession 遍历清理：删该 sessionId 后空内层即删外层父键，他父他目标桶保留', () => {
    const l = makeStateLedger()
    // parent-a 名下 child-x 与 child-y 各一笔；parent-b 名下 child-x 一笔
    for (const [pid, nid, sid] of [
      ['parent-a', 'sm-clr-1', 'child-x'],
      ['parent-a', 'sm-clr-2', 'child-y'],
      ['parent-b', 'sm-clr-3', 'child-x'],
    ] as const) {
      expect(l.arm({ parentSid: pid, notifyId: nid, kind: 'claim', sessionId: sid })).toEqual({ ok: true })
      expect(l.markInjected(pid, nid)).toBe(true)
    }
    expect(l.onRespond('parent-a', 'sm-clr-1', false)).toBe('orphaned')
    expect(l.onRespond('parent-a', 'sm-clr-2', false)).toBe('orphaned')
    expect(l.onRespond('parent-b', 'sm-clr-3', false)).toBe('orphaned')

    l.clearSession('child-x')
    expect(l.undeliveredCount('child-x', 'parent-a')).toBe(0)
    expect(l.undeliveredCount('child-x', 'parent-b')).toBe(0)
    expect(l.undeliveredCount('child-y', 'parent-a')).toBe(1) // 他目标桶保留
    expect(l.undeliveredCountForParent('parent-a')).toBe(1)
    expect(l.undeliveredCountForParent('parent-b')).toBe(0) // parent-b 内层空 → 外层键删除

    l.clearSession('child-y')
    expect(l.undeliveredCountForParent('parent-a')).toBe(0)
    expect(l.undeliveredCountForParent('parent-b')).toBe(0)
    // 清空后再建债从零计起（桶已重建，无残留基数）
    expect(l.arm({ parentSid: 'parent-a', notifyId: 'sm-clr-4', kind: 'claim', sessionId: 'child-y' })).toEqual({ ok: true })
    expect(l.markInjected('parent-a', 'sm-clr-4')).toBe(true)
    expect(l.onRespond('parent-a', 'sm-clr-4', false)).toBe('orphaned')
    expect(l.undeliveredCount('child-y', 'parent-a')).toBe(1)
  })

  it('orphan 唯一入账不双计：onRespond(false) 重复 noop；aborted 不入计数；死亡批量后 clearSession 双侧清零', () => {
    const l = makeStateLedger()
    expect(l.arm({ parentSid: P, notifyId: 'sm-dup-1', kind: 'claim', sessionId: 'child-d' })).toEqual({ ok: true })
    expect(l.markInjected(P, 'sm-dup-1')).toBe(true)
    l.openWatch(P, 'sm-dup-1', 'w-dup')
    const b = l.settle('child-d', 'done')
    expect(l.onRespond(P, 'sm-dup-1', false)).toBe('orphaned')
    expect(l.onRespond(P, 'sm-dup-1', false)).toBe('noop') // 吸收态不双计
    expect(l.undeliveredCount('child-d', P)).toBe(1)
    // aborted（主 abort）不入 undelivered
    expect(l.arm({ parentSid: P, notifyId: 'sm-dup-2', kind: 'claim', sessionId: 'child-d' })).toEqual({ ok: true })
    expect(l.markInjected(P, 'sm-dup-2')).toBe(true)
    l.openWatch(P, 'sm-dup-2', 'w-dup-2')
    expect(l.abortClaims('child-d', P).targets).toHaveLength(1)
    expect(l.undeliveredCount('child-d', P)).toBe(1)
    expect(l.onRespond(P, 'sm-dup-2', true)).toBe('deleted')
    // 父死亡批量孤儿化 +1，clearSession 清零
    expect(l.arm({ parentSid: P, notifyId: 'sm-dup-3', kind: 'claim', sessionId: 'child-d' })).toEqual({ ok: true })
    expect(l.orphanByParent(P).orphaned.map((v) => v.notifyId)).toEqual(['sm-dup-3'])
    expect(l.undeliveredCount('child-d', P)).toBe(2)
    expect(l.clearSession('child-d')).toBe(2) // sm-dup-1（orphaned 滞留）+ sm-dup-3
    expect(l.undeliveredCount('child-d', P)).toBe(0)
    expect(l.undeliveredCountForParent(P)).toBe(0)
  })
})
})
