/**
 * session-tree-snapshot 纯函数单测（edit-resend 设计表 1 A-rt-class：搬家后的共享模块
 * 契约锁定）。覆盖面：读侧防御、locateTarget 形态二分（messageId 裸 uuid → 标记末尾锚；
 * 其余 targetId → entryId 直用）、occupancy 四维空闲判定、复核三判定纯函数五裁决
 * （含 target-on-chain 不对称）。
 */
import { describe, expect, it, vi } from 'vitest'
import { readTreeSnapshot, walkActiveChain, locateTarget, isOccupiedForTreeRewind, verifyTreeRewind } from '../session-tree-snapshot.js'
import type { IPiEngine } from '../../ports/pi-engine.js'
import type { IManagedSessionView } from '../types.js'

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
