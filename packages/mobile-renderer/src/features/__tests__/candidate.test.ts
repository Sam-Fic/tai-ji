// candidate 状态机单测（G5 升格：T5 真机 case 的单测层承载——触发判定/过滤/键盘导航/序列化纯函数）
import { describe, expect, it } from 'vitest'
import { detectTrigger, filterCandidates, useCandidate, type CandidateItem } from '../candidate'
import { ref } from 'vue'

const ITEMS: CandidateItem[] = [
  { name: 'compact', kind: 'command', description: '压缩上下文' },
  { name: 'goal', kind: 'command' },
  { name: 'plan-review', kind: 'skill' },
  { name: 'sid-1', kind: 'session' },
  { name: 'worker-a', kind: 'subagent' },
]

describe('detectTrigger 触发判定（spec §9.2.5/§21.2）', () => {
  it('/ 仅行首触发', () => {
    expect(detectTrigger('/')).toBe('/')
    expect(detectTrigger('/comp')).toBe('/')
    expect(detectTrigger('hello /comp')).toBeNull() // 空格后 / 不触发（§21.2 本轮不实现）
  })
  it('# @ 行首或空格后触发', () => {
    expect(detectTrigger('#sid')).toBe('#')
    expect(detectTrigger('看 @wor')).toBe('@')
    expect(detectTrigger('普通文本')).toBeNull()
  })
})

describe('filterCandidates 过滤（触发符限定分组）', () => {
  it('/ 命中命令与技能，# 命中会话，@ 命中子代理', () => {
    expect(filterCandidates(ITEMS, '/', '').map((i) => i.name)).toEqual(['compact', 'goal', 'plan-review'])
    expect(filterCandidates(ITEMS, '#', '').map((i) => i.name)).toEqual(['sid-1'])
    expect(filterCandidates(ITEMS, '@', '')).toHaveLength(1)
  })
  it('query 前缀过滤', () => {
    expect(filterCandidates(ITEMS, '/', 'co')).toEqual([ITEMS[0]])
  })
})

describe('useCandidate 状态机', () => {
  it('输入触发符 → open + 过滤；Esc → dismissed；选中 → committed', () => {
    const items = ref(ITEMS)
    const c = useCandidate(items)
    c.onInputChanged('/')
    expect(c.state.value).toBe('open')
    expect(c.filtered.value.length).toBe(3)
    c.onKeydown(new KeyboardEvent('keydown', { key: 'ArrowDown' }))
    expect(c.highlighted.value).toBe(1)
    c.onKeydown(new KeyboardEvent('keydown', { key: 'Enter' }))
    expect(c.state.value).toBe('committed')
  })
  it('open 态 Esc 消费（关候选不关浮层）；closed 态 Esc 不消费（浮层关闭路径）', () => {
    const items = ref(ITEMS)
    const c = useCandidate(items)
    expect(c.onKeydown(new KeyboardEvent('keydown', { key: 'Escape' }))).toBe(false)
    c.onInputChanged('/')
    expect(c.onKeydown(new KeyboardEvent('keydown', { key: 'Escape' }))).toBe(true)
    expect(c.state.value).toBe('dismissed')
  })
})

describe('A1 query 剥触发符（S2 修剪回归锚）', () => {
  it("'/c' 输入 → query='c' → 候选过滤非空（含触发符时恒空的回归锚）", async () => {
    const { useCandidate } = await import('../candidate')
    const items = [
      { name: 'compact', kind: 'command' as const },
      { name: 'goal', kind: 'command' as const },
      { name: 'todo', kind: 'command' as const },
    ]
    const c = useCandidate({ value: items })
    c.onInputChanged('/')
    c.onInputChanged('/c')
    expect(c.state.value).toBe('open')
    expect(c.query.value).toBe('c')
    expect(c.filtered.value.length).toBeGreaterThan(0)
    expect(c.filtered.value[0].name).toBe('compact')
  })
})
