// CandidatePanel 单测 —— 候选面板（G5，spec §9.2.5/§10.11）。
//
// props 驱动的纯呈现组件：四类候选分组（命令/技能/会话/子代理）+ 吸顶计数 + 高亮行 +
// 点击 pick 回传 + 空态。全部用例带用户可见 DOM 断言（分组标题、行 testid、高亮类）。
// i18n 挂真实 plugin（文案断言 = zh-CN 词表真值，与 spec 用词对齐）。
import { describe, expect, it, beforeEach } from 'vitest'
import { mount } from '@vue/test-utils'
import { i18n } from '../../i18n'
import CandidatePanel from '../CandidatePanel.vue'
import type { CandidateItem } from '../candidate'

// happy-dom navigator.language 默认 en-US：文案断言锚定 zh-CN 词表（先例：session-actions-sheet.test）
beforeEach(() => {
  i18n.global.locale.value = 'zh-CN'
})

function mountPanel(items: CandidateItem[], highlighted = -1, panelTestid?: string) {
  return mount(CandidatePanel, {
    props: { items, highlighted, ...(panelTestid ? { panelTestid } : {}) },
    global: { plugins: [i18n] },
  })
}

const COMMAND: CandidateItem = { name: 'compact_context', kind: 'command', description: '压缩上下文' }
const SKILL: CandidateItem = { name: 'review-fix-loop', kind: 'skill', description: '审查修复循环' }
const SESSION: CandidateItem = { name: '修复登录', kind: 'session', id: 'sid-1', description: '/repo' }
const SUBAGENT: CandidateItem = { name: 'reviewer-1', kind: 'subagent', id: 'sub-1' }

describe('CandidatePanel 分组渲染', () => {
  it('四类候选各归各分组，吸顶标题带类名与计数', () => {
    const wrapper = mountPanel([COMMAND, SKILL, SESSION, SUBAGENT])
    const text = wrapper.text()
    expect(text).toContain('命令 · 1')
    expect(text).toContain('技能 · 1')
    expect(text).toContain('会话 · 1')
    expect(text).toContain('子代理 · 1')
    // 每类行挂专属 testid（kind-name 形态）
    expect(wrapper.find('[data-testid="mobile-candidate-command-compact_context"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="mobile-candidate-skill-review-fix-loop"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="mobile-candidate-session-修复登录"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="mobile-candidate-subagent-reviewer-1"]').exists()).toBe(true)
  })

  it('同类多候选并入同组计数（非每组一条）', () => {
    const wrapper = mountPanel([
      COMMAND,
      { name: 'new_task', kind: 'command' },
      { name: 'another-skill', kind: 'skill' },
    ])
    expect(wrapper.text()).toContain('命令 · 2')
    expect(wrapper.text()).toContain('技能 · 1')
    expect(wrapper.text()).not.toContain('会话 ·')
    expect(wrapper.text()).not.toContain('子代理 ·')
  })

  it('空组不渲染标题（只列非空分组）', () => {
    const wrapper = mountPanel([SESSION])
    expect(wrapper.text()).toContain('会话 · 1')
    expect(wrapper.text()).not.toContain('命令 ·')
    expect(wrapper.text()).not.toContain('技能 ·')
  })

  it('skill 行带「技能」标记前缀（bare 名展示，与桌面剥前缀语义对齐）', () => {
    const wrapper = mountPanel([SKILL])
    const row = wrapper.get('[data-testid="mobile-candidate-skill-review-fix-loop"]')
    expect(row.text()).toContain('技能')
    expect(row.text()).toContain('review-fix-loop')
  })

  it('description 存在时行尾展示（截断样式位）', () => {
    const wrapper = mountPanel([SESSION])
    expect(wrapper.get('[data-testid="mobile-candidate-session-修复登录"]').text()).toContain('/repo')
  })
})

describe('CandidatePanel 高亮与交互', () => {
  it('highlighted 索引行带激活底色类（全局 ↑↓ 序，分组展示下索引跨组对齐）', () => {
    const wrapper = mountPanel([COMMAND, SESSION], 1)
    const highlighted = wrapper.get('[data-testid="mobile-candidate-session-修复登录"]')
    expect(highlighted.classes()).toContain('bg-bg-active')
    const normal = wrapper.get('[data-testid="mobile-candidate-command-compact_context"]')
    expect(normal.classes()).not.toContain('bg-bg-active')
  })

  it('点击候选行 emit pick 并回传原 item 对象（键盘与点击同一路径的点击端）', async () => {
    const wrapper = mountPanel([COMMAND, SKILL])
    await wrapper.get('[data-testid="mobile-candidate-skill-review-fix-loop"]').trigger('click')
    expect(wrapper.emitted('pick')).toHaveLength(1)
    expect(wrapper.emitted('pick')![0][0]).toEqual(SKILL)
  })

  it('空清单渲染空态行（mobile-candidate-empty + 无匹配项文案）', () => {
    const wrapper = mountPanel([])
    const empty = wrapper.get('[data-testid="mobile-candidate-empty"]')
    expect(empty.text()).toContain('无匹配项')
    // 空态下无任何候选行
    expect(wrapper.findAll('button')).toHaveLength(0)
  })

  it('panelTestid prop 覆盖面板根 testid（显式 prop 防同名透传覆盖观测点）', () => {
    const wrapper = mountPanel([COMMAND], -1, 'mobile-overlay-candidates')
    expect(wrapper.find('[data-testid="mobile-overlay-candidates"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="mobile-candidate-panel"]').exists()).toBe(false)
  })
})
