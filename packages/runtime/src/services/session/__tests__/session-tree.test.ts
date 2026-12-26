/**
 * session 树回退 / turn 状态机 / notify 债权账本合并测试。
 *
 * 来源（各节横幅标注）：
 * - __tests__/session-tree-snapshot.test.ts
 * - __tests__/session-turn-machine.test.ts
 * - notify-claims-state.test.ts（原目录 ../，import 路径已重算；顶层 hook/helper 收进
 *   describe('notify-claims-state') 作用域，不外溢到同文件其他来源用例）
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ServerMessage } from '@taiji/shared'
import { generateTableTests } from '@zhushanwen/state-machine/testing'
import { readTreeSnapshot, walkActiveChain, locateTarget, isOccupiedForTreeRewind, verifyTreeRewind } from '../session-tree-snapshot.js'
import { applySessionOccupancyTransition, announceSessionOccupancy, SESSION_TURN_MACHINE } from '../event-interpreter.js'
import type { SessionOccupancy, SessionOccupancyTransition, IManagedSessionView } from '../types.js'
import type { IPiEngine } from '../../ports/pi-engine.js'
import type { ClaimLedger, RespondTarget } from '../notify-claims.js'
import { createLedgerHarness, P, S } from './helpers/notify-claims-harness.js'


function okClient(entries: unknown[], leafId: string | null): IPiEngine {
  return { getEntries: vi.fn(async () => ({ data: { entries, leafId } })) } as unknown as IPiEngine
}
function failingClient(): IPiEngine {
  return { getEntries: vi.fn(async () => { throw new Error('rpc dead') }) } as unknown as IPiEngine
}
function msgEntry(id: string, parentId: string | null, role: string, text: string): unknown {
  return { type: 'message', id, parentId, message: { role, content: text } }
}
const BARE_A = '11111111-1111-4111-8111-111111111111'
const BARE_B = '22222222-3333-4222-8444-555555555555'

describe('readTreeSnapshot（get_entries 快照防御式解析）', () => {
  it('正常形态：byId 映射 + leafId 提取（parentId 非字符串归一 null）', async () => {
    const snap = await readTreeSnapshot(okClient([
      { type: 'message', id: 'e1', parentId: null, message: { role: 'user', content: 'hi' } },
      { type: 'message', id: 'e2', parentId: 'e1', message: { role: 'assistant', content: 'yo' } },
    ], 'e2'))
    expect(snap).not.toBeNull()
    expect(snap!.leafId).toBe('e2')
    expect(snap!.byId.get('e1')?.parentId).toBeNull()
    expect(snap!.byId.get('e2')?.parentId).toBe('e1')
  })

  it('get_entries 抛错 → null（调用方按 nav-failed 处理）', async () => {
    expect(await readTreeSnapshot(failingClient())).toBeNull()
  })

  it('entries 非数组 / 条目缺 id → null 或条目被跳过（形状不符防御）', async () => {
    expect(await readTreeSnapshot(okClient('not-an-array' as unknown as unknown[], null))).toBeNull()
    const snap = await readTreeSnapshot(okClient([{ nope: true }, { type: 'message', id: 'e1', parentId: null }], 'e1'))
    expect(snap!.byId.size).toBe(1)
  })
})

describe('walkActiveChain（leafId 沿 parentId 回溯）', () => {
  it('完整链：ids 集合 + complete:true（链自然终止）', () => {
    const snap = { byId: new Map([
      ['e1', { id: 'e1', parentId: null }],
      ['e2', { id: 'e2', parentId: 'e1' }],
    ]), leafId: 'e2' }
    const chain = walkActiveChain(snap)
    expect(chain.complete).toBe(true)
    expect([...chain.ids]).toEqual(['e2', 'e1'])
  })

  it('parentId 悬空（断链）→ complete:false', () => {
    const snap = { byId: new Map([['e2', { id: 'e2', parentId: 'missing' }]]), leafId: 'e2' }
    expect(walkActiveChain(snap).complete).toBe(false)
  })

  it('parentId 环 → complete:false（数据异常）', () => {
    const snap = { byId: new Map([
      ['e1', { id: 'e1', parentId: 'e2' }],
      ['e2', { id: 'e2', parentId: 'e1' }],
    ]), leafId: 'e2' }
    expect(walkActiveChain(snap).complete).toBe(false)
  })
})

describe('locateTarget（targetId 形态二分：messageId 裸 uuid 末尾锚 / 其余 entryId 直用）', () => {
  const tree = () => ({
    byId: new Map([
      ['e1', { id: 'e1', parentId: null }],
      ['e2', { id: 'e2', parentId: 'e1' }],
      ['e3', { id: 'e3', parentId: 'e2' }],
    ] as [string, { id: string; parentId: string | null; type?: unknown; message?: unknown; customType?: unknown; data?: unknown }][]),
    leafId: 'e3',
  })

  it('messageId（裸 uuid）→ user entry 文本标记末尾锚（新单形态空格分隔）', () => {
    const snap = tree()
    snap.byId.set('e2', { id: 'e2', parentId: 'e1', type: 'message', message: { role: 'user', content: `帮我写个排序 <!--taiji:msg:${BARE_A}-->` } })
    const located = locateTarget(snap as never, BARE_A)
    expect(located?.entryId).toBe('e2')
    expect(located?.content).toBe(`帮我写个排序 <!--taiji:msg:${BARE_A}-->`)
  })

  it('legacy u- 前缀形态标记（旧会话落盘形态）同锚兼容', () => {
    const snap = tree()
    snap.byId.set('e2', { id: 'e2', parentId: 'e1', type: 'message', message: { role: 'user', content: `帮我写个排序\n<!--taiji:msg:u-${BARE_A}-->` } })
    expect(locateTarget(snap as never, BARE_A)?.entryId).toBe('e2')
  })

  it('同 id 双尾锚取文件序首个（byId 插入序 = 文件序）', () => {
    const snap = tree()
    // 同一 messageId 的标记在两个 user entry 尾部出现（重试 / 重放双落盘形态）：
    // locateViaBareMarker 按文件序首个命中返回 e1
    snap.byId.set('e1', { id: 'e1', parentId: null, type: 'message', message: { role: 'user', content: `第一段\n<!--taiji:msg:${BARE_A}-->` } })
    snap.byId.set('e2', { id: 'e2', parentId: 'e1', type: 'message', message: { role: 'user', content: `第二段\n<!--taiji:msg:${BARE_A}-->` } })
    const located = locateTarget(snap as never, BARE_A)
    expect(located?.entryId).toBe('e1')
    expect(located?.content).toBe(`第一段\n<!--taiji:msg:${BARE_A}-->`)
  })

  it('内嵌标记字面为条目末标记 → 按末标记命中（识别面超集于产生面，prune G3-P2）', () => {
    const snap = tree()
    snap.byId.set('e2', { id: 'e2', parentId: 'e1', type: 'message', message: { role: 'user', content: `<!--taiji:msg:${BARE_A}--> 中间的标记` } })
    expect(locateTarget(snap as never, BARE_A)?.entryId).toBe('e2')
  })

  it('伪造标记在真标记之前 → 按末标记取真 id，伪造 id 不命中（末命中防遮蔽，prune G2-P1）', () => {
    const snap = tree()
    snap.byId.set('e2', {
      id: 'e2',
      parentId: 'e1',
      type: 'message',
      message: { role: 'user', content: `<!--taiji:msg:${BARE_A}--> 中间的标记 <!--taiji:msg:${BARE_B}-->` },
    })
    expect(locateTarget(snap as never, BARE_A)).toBeNull()
    expect(locateTarget(snap as never, BARE_B)?.entryId).toBe('e2')
  })

  it('全文件无尾锚 → null（调用方回 no-mapping）', () => {
    expect(locateTarget(tree() as never, '22222222-2222-4222-8222-222222222222')).toBeNull()
  })

  it('pi entryId（非 uuid 形态）直用：全文件存在取 content，不存在回空 content 形态', () => {
    const snap = tree()
    snap.byId.set('e2', { id: 'e2', parentId: 'e1', type: 'message', message: { role: 'user', content: '原文' } })
    expect(locateTarget(snap as never, 'e2')?.entryId).toBe('e2')
    // 不在全文件（基线 stale）：entryId 原样带回 + content 空串——④ 活跃路径校验兜 no-mapping
    expect(locateTarget(snap as never, 'zz99')).toEqual({ entryId: 'zz99', content: '' })
  })

  it('legacy u- 形态 targetId（非裸 uuid）不走标记锚 → entryId 直用路径（miss 回空 content）', () => {
    // wire 层 messageId 契约已换裸 uuid（isMessageId 只认裸形态）：u- 前缀 targetId 落
    // entryId 直用半边，byId miss = 空 content 形态（活跃路径校验兜 no-mapping）
    expect(locateTarget(tree() as never, 'u-22222222-2222-4222-8222-222222222222'))
      .toEqual({ entryId: 'u-22222222-2222-4222-8222-222222222222', content: '' })
  })
})

describe('isOccupiedForTreeRewind（occupancy 四维空闲判定）', () => {
  const view = (occ: Partial<IManagedSessionView['occupancy']> | undefined): IManagedSessionView | undefined =>
    occ === undefined
      ? undefined
      : ({ id: 's1', occupancy: { turn: 'idle', compacting: false, bash: false, handingOff: false, ...occ } } as IManagedSessionView)

  it('全空闲 → false；任一维非空闲 → true（turn / compacting / bash / handingOff）', () => {
    expect(isOccupiedForTreeRewind(view(undefined))).toBe(false)
    expect(isOccupiedForTreeRewind(view({}))).toBe(false)
    expect(isOccupiedForTreeRewind(view({ turn: 'generating' }))).toBe(true)
    expect(isOccupiedForTreeRewind(view({ compacting: true }))).toBe(true)
    expect(isOccupiedForTreeRewind(view({ bash: true }))).toBe(true)
    expect(isOccupiedForTreeRewind(view({ handingOff: true }))).toBe(true)
  })

  it('无视图（测试/异常装配）按空闲（宽容口径，后续 ensureActive 失败可见）', () => {
    expect(isOccupiedForTreeRewind(undefined)).toBe(false)
  })
})

describe('verifyTreeRewind（复核三判定纯函数——五裁决）', () => {
  const located = { entryId: 'e2' }
  const rewoundSnap = () => ({
    byId: new Map([
      ['e1', { id: 'e1', parentId: null }],
      ['e2', { id: 'e2', parentId: 'e1' }],
      ['L', { id: 'L', parentId: 'e1' }],
    ]),
    leafId: 'L',
  })
  const onChainSnap = () => ({
    byId: new Map([
      ['e1', { id: 'e1', parentId: null }],
      ['e2', { id: 'e2', parentId: 'e1' }],
      ['e3', { id: 'e3', parentId: 'e2' }],
    ]),
    leafId: 'e3',
  })

  it('ok：目标已离链 + 父节点在链上（树回退确证）', () => {
    expect(verifyTreeRewind(rewoundSnap(), located, 'e1')).toBe('ok')
  })

  it('read-failed：post 快照 null（调用方防御性失效）', () => {
    expect(verifyTreeRewind(null, located, 'e1')).toBe('read-failed')
  })

  it('chain-broken：回溯链断裂（调用方防御性失效）', () => {
    const broken = { byId: new Map([['L', { id: 'L', parentId: 'missing' }]]), leafId: 'L' }
    expect(verifyTreeRewind(broken, located, 'e1')).toBe('chain-broken')
  })

  it('target-on-chain：目标仍在活跃链 = 树确证未回退（调用方刻意不失效）', () => {
    expect(verifyTreeRewind(onChainSnap(), located, 'e1')).toBe('target-on-chain')
  })

  it('parent-not-reached：目标已离链但父节点未到达（防御性失效）', () => {
    const snap = rewoundSnap()
    snap.byId.delete('e1')
    snap.byId.set('L', { id: 'L', parentId: 'orphan-root' })
    snap.byId.set('orphan-root', { id: 'orphan-root', parentId: null })
    snap.leafId = 'L'
    expect(verifyTreeRewind(snap, located, 'e1')).toBe('parent-not-reached')
  })

  it('expectedParentId === null（目标为根形态）：链自然终止即达成 ok', () => {
    expect(verifyTreeRewind(rewoundSnap(), located, null)).toBe('ok')
  })
})


describe('session-turn-machine', () => {
/**
 * session turn 状态机迁移测试（chat-flow-consistency §3.3 D1，A9 等价性 + 穷举 + 审计三件）。
 *
 * 覆盖映射（承接 test/session-occupancy-transition.test.ts 的原语行为断言，D1 迁移后改写）：
 * 1. generateTableTests 穷举：SESSION_TURN_MACHINE 全组合（4 状态 × 6 事件，每事件 × 每状态
 *    一行，幂等 no-op 也是行）——转移表即文档的机器级锚定；
 * 2. 原语行为：applySessionOccupancyTransition 编排（turn 机器 transition + 布尔维 patch
 *    一次合并写）、幂等去重、payload 形状（四维含 handingOff）、null-safe、未知转移抛错；
 * 3. 词表派发点静态审计（design-turn-statemachine 缺陷 6 配套）：SessionOccupancyTransition
 *    词表每项必须有派发点（src 非测试代码中 'event' 字面量出现在 applySessionOccupancyTransition
 *    调用或其回调转发链）——generateTableTests 的盲区（「事件无人派发」这类死行）在此显式补；
 * 4. 死行零残留：abort-stall-converged / abort-stall-force-kill / reject-processing /
 *    announce-idle 退出词表后 src 全域 grep 零命中（impl-plan U1 验收条款）。
 *
 * mock 策略：纯函数直测 + fs 读源码做审计，零运行时依赖 mock。
 * 运行：pnpm -C packages/runtime exec vitest run src/services/session
 */
type TransitionSession = Parameters<typeof applySessionOccupancyTransition>[0]

function makeSession(overrides: Partial<TransitionSession> = {}): TransitionSession {
  return {
    id: 's1',
    ...overrides,
  }
}

function makePublish() {
  return vi.fn<(sessionId: string, msg: ServerMessage) => void>()
}

function occupancyFrames(publish: ReturnType<typeof makePublish>): Array<SessionOccupancy & { sessionId: string }> {
  return publish.mock.calls
    .map((c) => c[1])
    .filter((m) => m.type === 'session.occupancy')
    .map((m) => m.payload as SessionOccupancy & { sessionId: string })
}

const IDLE_OCC: SessionOccupancy = { turn: 'idle', compacting: false, bash: false, handingOff: false }

// ── 1. 机器穷举（generateTableTests，全组合合法表）──────────────────────────────

generateTableTests(SESSION_TURN_MACHINE, { describeName: 'session-turn 状态机表穷举（D1 全组合合法表）' })

// ── 2. 原语编排行为 ──────────────────────────────────────────────────────────────

describe('applySessionOccupancyTransition：turn 维事件（机器编排 + 广播 payload 四维）', () => {
  it("'dispatching'：turn=dispatching（#1 语义：预检通过、prompt 已发），payload 恒带 handingOff", () => {
    const session = makeSession()
    const publish = makePublish()
    applySessionOccupancyTransition(session, { publish }, 'dispatching')
    expect(session.occupancy).toEqual({ turn: 'dispatching', compacting: false, bash: false, handingOff: false })
    expect(occupancyFrames(publish)).toEqual([
      { sessionId: 's1', turn: 'dispatching', compacting: false, bash: false, handingOff: false },
    ])
  })

  it("'generating'：绝对式幂等——settling 中再收 generating 仍写 generating（乱序合法形态保留）", () => {
    const session = makeSession({ occupancy: { turn: 'settling', compacting: false, bash: false, handingOff: false } })
    const publish = makePublish()
    applySessionOccupancyTransition(session, { publish }, 'generating')
    expect(session.occupancy?.turn).toBe('generating')
  })

  it("'idle'：turn=idle（#4 语义：agent_settled 终点），正交布尔维不被改写", () => {
    const session = makeSession({ occupancy: { turn: 'settling', compacting: true, bash: true, handingOff: true } })
    const publish = makePublish()
    applySessionOccupancyTransition(session, { publish }, 'idle')
    expect(session.occupancy).toEqual({ turn: 'idle', compacting: true, bash: true, handingOff: true })
  })

  it("'full-reset'：四维全复位（#10 语义：进程死亡 agent_settled 永不到达——机器 idle 行 + 布尔维 patch 编排）", () => {
    const session = makeSession({ occupancy: { turn: 'generating', compacting: true, bash: true, handingOff: true } })
    const publish = makePublish()
    applySessionOccupancyTransition(session, { publish }, 'full-reset')
    expect(session.occupancy).toEqual({ turn: 'idle', compacting: false, bash: false, handingOff: false })
    expect(occupancyFrames(publish)).toEqual([
      { sessionId: 's1', turn: 'idle', compacting: false, bash: false, handingOff: false },
    ])
  })
})

describe('applySessionOccupancyTransition：正交布尔维事件（机器外 patch）', () => {
  it("'compacting-start'：compacting=true，turn 维保留（正交维度不碰 turn）", () => {
    const session = makeSession({ occupancy: { turn: 'generating', compacting: false, bash: false, handingOff: false } })
    const publish = makePublish()
    applySessionOccupancyTransition(session, { publish }, 'compacting-start')
    expect(session.occupancy).toEqual({ turn: 'generating', compacting: true, bash: false, handingOff: false })
  })

  it("'bash-start' / 'bash-end'：bash 维置位复位（#7/#11 语义：与 turn 并存）", () => {
    const session = makeSession({ occupancy: { turn: 'generating', compacting: false, bash: false, handingOff: false } })
    const publish = makePublish()
    applySessionOccupancyTransition(session, { publish }, 'bash-start')
    expect(session.occupancy?.bash).toBe(true)
    applySessionOccupancyTransition(session, { publish }, 'bash-end')
    expect(session.occupancy?.bash).toBe(false)
  })

  it("'handingOff-start' / 'handingOff-end'：交接在途维置位复位（chat-flow-consistency R1，挂点 handoff-service）", () => {
    const session = makeSession({ occupancy: { turn: 'generating', compacting: false, bash: false, handingOff: false } })
    const publish = makePublish()
    applySessionOccupancyTransition(session, { publish }, 'handingOff-start')
    expect(session.occupancy?.handingOff).toBe(true)
    // handoff turn 在跑：handingOff 与 turn=generating 并存（四维正交互不替代）
    expect(session.occupancy?.turn).toBe('generating')
    applySessionOccupancyTransition(session, { publish }, 'handingOff-end')
    expect(session.occupancy?.handingOff).toBe(false)
  })
})

describe('applySessionOccupancyTransition：幂等去重 / 缺省兜底 / null-safe / 防御', () => {
  it('值未变化不重复广播（复用既有全等去重）', () => {
    const session = makeSession()
    const publish = makePublish()
    applySessionOccupancyTransition(session, { publish }, 'dispatching')
    applySessionOccupancyTransition(session, { publish }, 'dispatching') // 重复同转移
    expect(occupancyFrames(publish)).toHaveLength(1)
  })

  it('occupancy 字段缺省（undefined）按 idle 兜底合并（存量构造点零改动）', () => {
    const session = makeSession() // occupancy 未初始化
    const publish = makePublish()
    applySessionOccupancyTransition(session, { publish }, 'compacting-start')
    expect(session.occupancy).toEqual({ turn: 'idle', compacting: true, bash: false, handingOff: false })
  })

  it('publish 未注入（null/undefined）：状态照写、广播跳过（null-safe，与既有原语一致）', () => {
    const session = makeSession()
    expect(() => applySessionOccupancyTransition(session, null, 'dispatching')).not.toThrow()
    expect(session.occupancy?.turn).toBe('dispatching')
  })

  it('封闭枚举外无第五种写法：非法转移值 fail-fast（表外值两表均不覆盖即抛，不静默写脏状态）', () => {
    const session = makeSession()
    const publish = makePublish()
    expect(() =>
      applySessionOccupancyTransition(session, { publish }, 'not-a-transition' as SessionOccupancyTransition),
    ).toThrow()
    expect(publish).not.toHaveBeenCalled()
  })
})

describe('announceSessionOccupancy：宣告原语（announce-idle 退出词表后的广播层特例）', () => {
  it('对象初值即 idle：全等去重会短路广播，宣告原语必须照发（registerSession 宣告帧必达）', () => {
    const session = makeSession({ occupancy: { ...IDLE_OCC } })
    const publish = makePublish()
    announceSessionOccupancy(session, { publish })
    expect(session.occupancy).toEqual(IDLE_OCC) // 状态 no-op
    expect(occupancyFrames(publish)).toEqual([{ sessionId: 's1', ...IDLE_OCC }])
  })

  it('非 idle 派生视图同样原样强制广播（宣告的是当前派生视图，不做转移）', () => {
    const session = makeSession({ occupancy: { turn: 'generating', compacting: true, bash: false, handingOff: false } })
    const publish = makePublish()
    announceSessionOccupancy(session, { publish })
    expect(session.occupancy).toEqual({ turn: 'generating', compacting: true, bash: false, handingOff: false })
    expect(occupancyFrames(publish)).toEqual([
      { sessionId: 's1', turn: 'generating', compacting: true, bash: false, handingOff: false },
    ])
  })
})

// ── 3. 词表派发点静态审计（缺陷 6 配套：每词表项必须有派发点）─────────────────────

/** 从源码目录递归收集 .ts 文件（跳过 __tests__ 与 .test.ts）。 */
function collectSourceFiles(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    const st = statSync(full)
    if (st.isDirectory()) {
      if (name === '__tests__' || name === 'node_modules') continue
      out.push(...collectSourceFiles(full))
    } else if (name.endsWith('.ts') && !name.endsWith('.test.ts')) {
      out.push(full)
    }
  }
  return out
}

describe('转移词表派发点静态审计（design-turn-statemachine 缺陷 6 配套）', () => {
  const runtimeSrc = join(dirname(fileURLToPath(import.meta.url)), '../../../..')
  const sourceFiles = collectSourceFiles(runtimeSrc)

  it('SessionOccupancyTransition 词表每项在 src 非测试代码中至少一个派发点（零死行）', () => {
    // 词表全集 = 机器事件 ∪ 布尔维事件（与 event-interpreter.ts 的编排覆盖一致）。
    const vocab: readonly SessionOccupancyTransition[] = [
      ...SESSION_TURN_MACHINE.events,
      'compacting-start', 'compacting-end', 'bash-start', 'bash-end', 'handingOff-start', 'handingOff-end',
    ] as const
    // 派发点判据 = 调用行形态：原语调用行（applySessionOccupancyTransition(）或其回调转发行
    // （onOccupancyTransition?.(）与事件字面量同行。不判「同文件字面量同现」——词表定义文件
    // （types.ts 的 union、event-interpreter.ts 的机器 events 表）天然含全部事件字面量，文件级
    // 同现被结构性命中，审计恒绿（死行检不出，词表键漏写派发点时测试照绿）。回调转发行必须
    // 同列为证据：generating 的唯一派发形态是转发链（interpreter 内 onOccupancyTransition?(
    // 'generating') → 组合根 applySessionOccupancyTransition 接线，字面量不在接线行）。词表
    // 定义行不含调用括号形态，结构性不构成证据（无需文件黑名单）。跨行调用的字面量行不计
    // （保守方向：宁可误报逼人工核对，不漏报死行）；新增中转函数形态时把中转调用名加进本正则。
    const dispatchRe = /applySessionOccupancyTransition\s*\(|onOccupancyTransition\s*\?\.\s*\(|settleDispatching\s*\(/
    const dispatchLines = sourceFiles.flatMap((f) =>
      readFileSync(f, 'utf8')
        .split('\n')
        .filter((line) => dispatchRe.test(line)),
    )
    const missing: string[] = []
    for (const event of vocab) {
      const literal = `'${event}'`
      if (!dispatchLines.some((line) => line.includes(literal))) missing.push(event)
    }
    expect(missing).toEqual([])
  })
})

describe('死行零残留（D1 死行清理验收：删词表键后 grep 零命中）', () => {
  const runtimeSrc = join(dirname(fileURLToPath(import.meta.url)), '../../../..')
  const sourceFiles = collectSourceFiles(runtimeSrc)

  it.each([
    'abort-stall-converged',
    'abort-stall-force-kill',
    'reject-processing',
    'announce-idle',
  ])('退役词表键 %s 在 src 非测试代码零残留', (retired) => {
    // 生产代码零命中（测试 fixture 命中不算——测试可断言退役词的拒绝行为）。
    const hits = sourceFiles.filter((f) => readFileSync(f, 'utf8').includes(`'${retired}'`))
    expect(hits).toEqual([])
  })
})
})


describe('notify-claims-state', () => {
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

  function oneTarget(targets: RespondTarget[]): RespondTarget {
    expect(targets).toHaveLength(1)
    return targets[0]!
  }

  describe('arm 与幂等门', () => {
    it('同键重复 arm 拒绝；死亡 catch-up 键占用同门', () => {
      const l = makeLedger()
      armClaim(l, 'n1')
      expect(l.arm({ parentSid: P, notifyId: 'n1', kind: 'claim', sessionId: S })).toEqual({
        ok: false,
        reason: 'duplicate',
      })
      l.onSessionDeath(S, 'exit')
      expect(l.arm({ parentSid: P, notifyId: 'n1', kind: 'claim', sessionId: S })).toEqual({
        ok: false,
        reason: 'duplicate',
      })
    })

    it('markInjected = 派发位：未在册 / 重复置位返回 false；settle 只兑现 dispatched', () => {
      const l = makeLedger()
      expect(l.markInjected(P, 'n1')).toBe(false)
      armClaim(l, 'n1')
      expect(l.markInjected(P, 'n1')).toBe(true)
      expect(l.markInjected(P, 'n1')).toBe(false)
      armClaim(l, 'n2')
      const batch = l.settle(S, 'done')
      expect(batch.fulfilled.map((v) => v.notifyId)).toEqual(['n1'])
      armClaim(l, 'lt', { kind: 'lifetime' })
      expect(l.settle(S, 'done').fulfilled.map((v) => v.notifyId)).toEqual([])
    })

    it('disarmDeliveryFailed 摘除映射（受理失败原子回滚）', () => {
      const l = makeLedger()
      armClaim(l, 'n1')
      expect(l.disarmDeliveryFailed(P, 'n1')).toBe(true)
      expect(l.getClaim(P, 'n1')).toBeUndefined()
      expect(l.disarmDeliveryFailed(P, 'n1')).toBe(false)
    })
  })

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
      expect(l.onRespond(P, 'n1', true)).toBe('deleted')
      expect(l.openWatch(P, 'n1', 'w2')).toEqual({ action: 'fail-closed' })
    })
  })

  describe('settle / abort / death 批', () => {
    it('settle 空批不占号；多 claim 同批共享 seq 与 fulfills', () => {
      const l = makeLedger()
      expect(l.settle(S, 'done')).toEqual({ settleSeq: 0, fulfilled: [], targets: [] })
      armClaim(l, 'a')
      armClaim(l, 'b')
      l.markInjected(P, 'a')
      l.markInjected(P, 'b')
      l.openWatch(P, 'b', 'w1')
      const batch = l.settle(S, 'error')
      expect(batch.settleSeq).toBe(1)
      expect(batch.fulfilled).toHaveLength(2)
      const t = oneTarget(batch.targets)
      expect(t.payload).toEqual({ type: 'settled', outcome: 'error', settleSeq: 1, fulfills: 2 })
      expect(t.notifyId).toBe('b')
      // b = settled 且带 watch（respond 未回执前仍属 settle 候选）→ hasClaimsOf 与 settle 候选同源为 true
      expect(l.hasClaimsOf(S)).toBe(true)
      expect(l.settle(S, 'done').fulfilled.map((v) => v.notifyId)).toEqual(['b'])
    })

    it('abortClaims 只清发起方自己的 claim（card-08-1）；有 watch 登记素材、无 watch 即摘', () => {
      const l = makeLedger()
      armClaim(l, 'mine', { parent: P })
      armClaim(l, 'other', { parent: 'parent-b' })
      armClaim(l, 'lt', { kind: 'lifetime' })
      const batch = l.abortClaims(S, P)
      expect(batch.aborted.map((v) => v.notifyId)).toEqual(['mine'])
      expect(batch.targets).toHaveLength(0)
      expect(l.getClaim(P, 'mine')).toBeUndefined()
      expect(l.getClaim('parent-b', 'other')).toBeDefined()
      expect(l.getClaim(P, 'lt')).toBeDefined()

      armClaim(l, 'watched')
      l.openWatch(P, 'watched', 'w1')
      const b2 = l.abortClaims(S, P)
      expect(oneTarget(b2.targets).payload).toEqual({ type: 'aborted' })
      expect(l.getClaim(P, 'watched')?.state).toBe('aborted')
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
      expect(death.fulfills).toBe(1)
      expect(death.terminated).toHaveLength(2)
      const t = oneTarget(death.targets)
      expect(t.payload).toEqual({ type: 'death', cause: 'exit', deathSeq: 1, fulfills: 1 })
      expect(l.getClaim(P, 'c1')).toBeUndefined()
      expect(l.getClaim(P, 'lt')).toBeUndefined()
      expect(l.count()).toBe(1)
      expect(l.clearSession(S)).toBe(0)
      expect(l.count()).toBe(1)
    })

    it('clearSession：清映射 + 计数器 + 本 id 作为父键的 catch-up（card-08-2）；目标侧 catch-up 存活到迟到 watch 消费（card-03-1）', () => {
      const l = makeLedger()
      armClaim(l, 'n1')
      l.onSessionDeath(S, 'exit')
      expect(l.clearSession(S)).toBe(0)
      expect(l.openWatch(P, 'n1', 'w1').action).toBe('respond')
      l.arm({ parentSid: S, notifyId: 'x', kind: 'claim', sessionId: 'grandchild' })
      l.onSessionDeath('grandchild', 'exit')
      expect(l.count()).toBe(2)
      expect(l.clearSession(S)).toBe(0)
      expect(l.count()).toBe(1)
      expect(l.openWatch(S, 'x', 'w1')).toEqual({ action: 'fail-closed' })
    })
  })

  describe('respond 回执与父死亡', () => {
    it('onRespond：true 删除 / false 保留待重试 / absent 空转；catch-up 同语义', () => {
      const l = makeLedger()
      armClaim(l, 'n1')
      l.markInjected(P, 'n1')
      l.settle(S, 'done')
      expect(l.onRespond(P, 'n1', false)).toBe('kept')
      expect(l.getClaim(P, 'n1')).toBeDefined()
      expect(l.onRespond(P, 'n1', true)).toBe('deleted')
      expect(l.onRespond(P, 'n1', true)).toBe('absent')

      armClaim(l, 'n2')
      l.onSessionDeath(S, 'exit')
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

  describe('hasClaimsOf 与 count', () => {
    it('hasClaimsOf 与 settle 候选同源：已派发未登记素材 = true；settled 且带 watch（respond 失败待重试）= true；未派发 / settled 无 watch / lifetime = false', () => {
      const l = makeLedger()
      armClaim(l, 'n1')
      expect(l.hasClaimsOf(S)).toBe(false)
      l.markInjected(P, 'n1')
      expect(l.hasClaimsOf(S)).toBe(true)
      l.settle(S, 'done')
      expect(l.hasClaimsOf(S)).toBe(false)
      // settled 且 watch 已挂 = settle 重试边沿候选（respond 失败留册，必须仍被 hasClaimsOf 识别）
      l.openWatch(P, 'n1', 'w1')
      expect(l.hasClaimsOf(S)).toBe(true)
      // respond 成功回执摘除记录后回落 false
      expect(l.onRespond(P, 'n1', true)).toBe('deleted')
      expect(l.hasClaimsOf(S)).toBe(false)
      armClaim(l, 'lt', { kind: 'lifetime' })
      l.markInjected(P, 'lt')
      expect(l.hasClaimsOf(S)).toBe(false)
    })

    it('MF-3-1：首轮 error + respond false（respond 失败待重试）→ 次轮 settle 仍取到 error outcome（不是 completed）', () => {
      const l = makeLedger()
      armClaim(l, 'n1')
      l.markInjected(P, 'n1')
      l.openWatch(P, 'n1', 'w1')
      const first = l.settle(S, 'error')
      expect(oneTarget(first.targets).payload).toMatchObject({ type: 'settled', outcome: 'error' })
      expect(l.onRespond(P, 'n1', false)).toBe('kept')
      // 重试边沿：extractSettleOutcomeFor 首行 hasClaimsOf 门必须放行，否则 outcome 取 null → completed
      expect(l.hasClaimsOf(S)).toBe(true)
      const retry = l.settle(S, 'error')
      expect(oneTarget(retry.targets).payload).toMatchObject({ type: 'settled', outcome: 'error' })
      expect(l.onRespond(P, 'n1', true)).toBe('deleted')
      expect(l.hasClaimsOf(S)).toBe(false)
    })

    it('count = 主账 + catch-up；dispose 空转', () => {
      const l = makeLedger()
      armClaim(l, 'n1')
      armClaim(l, 'n2')
      l.onSessionDeath(S, 'exit')
      expect(l.count()).toBe(2)
      expect(() => l.dispose()).not.toThrow()
    })
  })

})
