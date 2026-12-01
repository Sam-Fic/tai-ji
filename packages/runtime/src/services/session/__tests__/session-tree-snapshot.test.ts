/**
 * session-tree-snapshot 纯函数单测（edit-resend 设计表 1 A-rt-class：搬家后的共享模块
 * 契约锁定）。覆盖面 = 搬家前 revoke-orchestrator 内联实现的既有语义：读侧防御、uuid 双
 * 形态分派（locateTarget 通道 a/b + pi entryId 直用）、occupancy 四维空闲判定、复核三判定
 * 纯函数五裁决（含 target-on-chain 不对称）。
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
function customEntry(id: string, parentId: string | null, customType: string, data: unknown): unknown {
  return { type: 'custom', id, parentId, customType, data }
}

const UUID_A = 'u-11111111-1111-4111-8111-111111111111'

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

describe('locateTarget（targetId 双形态分派）', () => {
  const tree = () => ({
    byId: new Map([
      ['e1', { id: 'e1', parentId: null }],
      ['e2', { id: 'e2', parentId: 'e1' }],
      ['e3', { id: 'e3', parentId: 'e2' }],
    ] as [string, { id: string; parentId: string | null; type?: unknown; message?: unknown; customType?: unknown; data?: unknown }][]),
    leafId: 'e3',
  })

  it('通道 a：u- 形态经 msg-id-mapper custom entry 映射（富消息主导形态；映射 entry 携末尾锚）', () => {
    const snap = tree()
    snap.byId.set('m1', { id: 'm1', parentId: 'e3', customType: 'taiji.client-msg-id', data: { clientUuid: UUID_A, userEntryId: 'e2' } })
    // 真实形态：内核统一尾附投递标记（endsWithMarkerFor 注释），映射 entry 文本以标记结尾
    snap.byId.set('e2', { id: 'e2', parentId: 'e1', type: 'message', message: { role: 'user', content: `原文\n<!--taiji:msg:${UUID_A}-->` } })
    const located = locateTarget(snap as never, UUID_A)
    expect(located?.entryId).toBe('e2')
    expect(located?.content).toBe(`原文\n<!--taiji:msg:${UUID_A}-->`)
  })

  it('通道 a 末尾锚校验（P-04-02）：映射 entry 无末尾标记 → 通道失败落通道 b（真目标在通道 b 命中）', () => {
    const snap = tree()
    // 伪造形态：mapper 把 UUID_A 指向 e3，但 e3 文本不以 UUID_A 的标记结尾（正文内嵌 /
    // 无标记均同判）——映射不可信，通道 a 放弃
    snap.byId.set('m1', { id: 'm1', parentId: 'e3', customType: 'taiji.client-msg-id', data: { clientUuid: UUID_A, userEntryId: 'e3' } })
    snap.byId.set('e3', { id: 'e3', parentId: 'e2', type: 'message', message: { role: 'user', content: `正文内嵌 <!--taiji:msg:${UUID_A}--> 而后缀是别人的` } })
    // 真目标 e1：文本以 UUID_A 标记结尾（文件序在 e3 之前）
    snap.byId.set('e1', { id: 'e1', parentId: null, type: 'message', message: { role: 'user', content: `first\n<!--taiji:msg:${UUID_A}-->` } })
    const located = locateTarget(snap as never, UUID_A)
    expect(located?.entryId).toBe('e1')
  })

  it('通道 a 末尾锚校验（P-04-02）：伪造映射 + 全文件无真尾锚 → 通道 a 拒绝且通道 b miss → null（不落伪造 entry）', () => {
    const snap = tree()
    // 判别形态（守卫拒绝面）：mapper 把 UUID_A 指向 e3（正文内嵌标记，非尾锚），且全文件
    // 没有任何 entry 以 UUID_A 标记结尾——守卫（target.id === lastMarkedEntryId）在位时通道 a
    // 拒绝伪造映射、通道 b 末尾锚也 miss → null（调用方回 no-mapping，零树操作）；守卫弱化
    //（只查 target 在场不比末尾锚）时通道 a 直接采信伪造映射返回 e3——回退点被改写到攻击者
    // 选定的 entry（P-04-02 攻击面本体）。
    snap.byId.set('m1', { id: 'm1', parentId: 'e3', customType: 'taiji.client-msg-id', data: { clientUuid: UUID_A, userEntryId: 'e3' } })
    snap.byId.set('e3', { id: 'e3', parentId: 'e2', type: 'message', message: { role: 'user', content: `正文内嵌 <!--taiji:msg:${UUID_A}--> 而后缀是别人的` } })
    expect(locateTarget(snap as never, UUID_A)).toBeNull()
  })

  it('通道 a 末尾锚校验（P-04-02）：同 id 双尾锚取文件序末次（末次语义由守卫行唯一承载，通道 b 首次不可替代）', () => {
    const snap = tree()
    // 判别形态（机器变异锚定，删行 = 通道 a 恒拒绝落通道 b）：同一 clientUuid 的投递标记在
    // 两个 user entry 尾部出现（重试 / 重放双落盘形态），映射指向文件序末次 e2。通道 a 的
    // lastMarkedEntryId 取末次命中 → 守卫命中返回 e2（末次语义，ADR-0076 末尾锚）；通道 b
    // 只扫描首个尾锚（返回 e1）。该行被删时通道 a 恒拒绝 → 通道 b 返回 e1 → 本断言翻红。
    snap.byId.set('e1', { id: 'e1', parentId: null, type: 'message', message: { role: 'user', content: `第一段\n<!--taiji:msg:${UUID_A}-->` } })
    snap.byId.set('e2', { id: 'e2', parentId: 'e1', type: 'message', message: { role: 'user', content: `第二段\n<!--taiji:msg:${UUID_A}-->` } })
    snap.byId.set('m1', { id: 'm1', parentId: 'e3', customType: 'taiji.client-msg-id', data: { clientUuid: UUID_A, userEntryId: 'e2' } })
    const located = locateTarget(snap as never, UUID_A)
    expect(located?.entryId).toBe('e2')
    expect(located?.content).toBe(`第二段\n<!--taiji:msg:${UUID_A}-->`)
  })

  it('通道 a 末尾锚校验：映射 entry 非 user 角色（数据损坏形态）→ 通道失败落通道 b', () => {
    const snap = tree()
    // mapper 把 UUID_A 指向 assistant entry e3（真标记只尾附 user 投递消息，映射到非 user
    // entry = 数据损坏/伪造）——末次尾锚集合里没有它，通道 a 放弃；真目标 e1 经通道 b 命中
    snap.byId.set('m1', { id: 'm1', parentId: 'e3', customType: 'taiji.client-msg-id', data: { clientUuid: UUID_A, userEntryId: 'e3' } })
    snap.byId.set('e3', { id: 'e3', parentId: 'e2', type: 'message', message: { role: 'assistant', content: `reply\n<!--taiji:msg:${UUID_A}-->` } })
    snap.byId.set('e1', { id: 'e1', parentId: null, type: 'message', message: { role: 'user', content: `first\n<!--taiji:msg:${UUID_A}-->` } })
    expect(locateTarget(snap as never, UUID_A)?.entryId).toBe('e1')
  })

  it('通道 b：u- 形态经 user entry 文本裸标记末尾锚（纯文本无映射 entry 形态）', () => {
    const snap = tree()
    snap.byId.set('e2', { id: 'e2', parentId: 'e1', type: 'message', message: { role: 'user', content: `帮我写个排序\n<!--taiji:msg:${UUID_A}-->` } })
    const located = locateTarget(snap as never, UUID_A)
    expect(located?.entryId).toBe('e2')
  })

  it('裸 uuid 子形态（U8 保留原 id）仅走通道 b（mapper 只写 u- 形态）', () => {
    const snap = tree()
    const bare = '11111111-1111-4111-8111-111111111111'
    snap.byId.set('e2', { id: 'e2', parentId: 'e1', type: 'message', message: { role: 'user', content: `q\n<!--taiji:msg:${bare}-->` } })
    expect(locateTarget(snap as never, bare)?.entryId).toBe('e2')
  })

  it('内嵌标记不在末尾 → 不命中（恒尾附构造，防内嵌误命中）', () => {
    const snap = tree()
    snap.byId.set('e2', { id: 'e2', parentId: 'e1', type: 'message', message: { role: 'user', content: `<!--taiji:msg:${UUID_A}--> 中间的标记` } })
    expect(locateTarget(snap as never, UUID_A)).toBeNull()
  })

  it('pi entryId（8 位 hex）直用：全文件存在取 content，不存在回 null 外的空 content 形态', () => {
    const snap = tree()
    snap.byId.set('e2', { id: 'e2', parentId: 'e1', type: 'message', message: { role: 'user', content: '原文' } })
    expect(locateTarget(snap as never, 'e2')?.entryId).toBe('e2')
    // 不在全文件（基线 stale）：entryId 原样带回 + content 空串——④ 活跃路径校验兜 no-mapping
    expect(locateTarget(snap as never, 'zz99')).toEqual({ entryId: 'zz99', content: '' })
  })

  it('u- 形态双通道均 miss → null（调用方回 no-mapping）', () => {
    expect(locateTarget(tree() as never, 'u-22222222-2222-4222-8222-222222222222')).toBeNull()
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
