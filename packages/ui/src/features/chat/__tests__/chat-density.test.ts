/**
 * ChatView density 维度测试（remote-use-mobile-v2 §6.2，全项目 P0 红线的机器证明）。
 *
 * 覆盖：
 * 1. 桌面快照断言（additive-only 红线）：density 缺省（deps 不含 density 字段 = desktop）
 *    时 chat 组件产出类名与现状逐字一致——对比基线 =
 *    __fixtures__/chat-desktop-default.html（改动前捕获，normalized：模板注释剥离 +
 *    标签间纯空白折叠，两步变换零渲染语义）。
 * 2. 移动档（§6.2 五项）：正文 16px/1.62、用户气泡 82% + 右下角 6px、思考块收起一行、
 *    工具行 13px（trace 容器档）、展开输出 220px 内滚（BlockScrollBox）。
 *
 * 三视角：构建者 = deps 契约字段；使用者 = 桌面/移动两档的类名 DOM 断言（类名即
 * 用户可见样式载体）；观察者 = 桌面快照整树形态。
 *
 * 运行：cd packages/ui && npx vitest run src/features/chat/__tests__/chat-density.test.ts
 */
import { describe, it, expect, vi } from 'vitest'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { mount } from '@vue/test-utils'
import { ChatView, ChatViewDepsKey } from '@taiji/ui'
import type { Message } from '@taiji/shared'
import { mockChatProvide } from './helpers'
import ThinkingRow from '../ThinkingRow.vue'
import BlockScrollBox from '../BlockScrollBox.vue'
import ChangeSetCard from '../ChangeSetCard.vue'
import AggregateSummaryRow from '../process-aggregate/AggregateSummaryRow.vue'
import AggregateTape from '../process-aggregate/AggregateTape.vue'
import SegmentToolRow from '../process-aggregate/SegmentToolRow.vue'
import TurnMeta from '../TurnMeta.vue'
import type { FlatBlock, MessageTurn, ProcessSegment } from '@taiji/core/domain/chat'
import type { ChangeSetStatus, ToolCall } from '@taiji/shared'

const FIXTURE_DIR = join(__dirname, '__fixtures__')

/** user + assistant（thinking + bash 工具 + 正文）代表样本：覆盖 §6.2 点名的四类组件 */
function sampleMessages(): Message[] {
  return [
    { id: 'u1', role: 'user', content: '帮我看下这个仓库的结构', status: 'complete', timestamp: 1700000000000 } as unknown as Message,
    {
      id: 'a1',
      role: 'assistant',
      content: '仓库结构如下',
      status: 'complete',
      timestamp: 1700000001000,
      thinking: [{ id: 'th1', content: '用户想了解仓库结构，我先看一下目录。', collapsed: true }],
      toolCalls: [{ id: 'tc1', toolName: 'bash', input: { command: 'ls -la' }, status: 'completed', startTime: 1700000000500, endTime: 1700000000900, output: 'src\nREADME.md' }],
    } as unknown as Message,
  ]
}

function mountChatView(density?: 'desktop' | 'mobile') {
  return mount(ChatView, {
    props: { messages: sampleMessages(), sessionId: 's1', turnInFlight: false },
    global: { provide: mockChatProvide(density ? { density } : {}) },
  })
}

/** 与基线同口径的归一化：模板注释剥离（零渲染语义）+ 标签间纯空白折叠 */
function normalizeRenderedHtml(html: string): string {
  return html
    .replace(/<!--.*?-->/gs, '')
    .replace(/>\s+</g, '><')
}

describe('ChatView density（remote-use-mobile-v2 §6.2）', () => {
  // 快照重录开关：实现变更后 UPDATE_SNAPSHOT=1 npx vitest run chat-density 重录基线
  // （金标准 fixture = 现状快照，重录 diff 须人工过目后随实现变更同 commit 提交）
  const maybeUpdate = (wrapper: { html(): string }) => {
    if (process.env.UPDATE_SNAPSHOT) {
      writeFileSync(join(FIXTURE_DIR, 'chat-desktop-default.html'), normalizeRenderedHtml(wrapper.html()))
    }
  }

  it('桌面快照：density 缺省（不传 = desktop）时产出与现状基线逐字一致（additive-only 红线）', () => {
    const wrapper = mountChatView()
    maybeUpdate(wrapper)
    const baseline = readFileSync(join(FIXTURE_DIR, 'chat-desktop-default.html'), 'utf-8')
    expect(normalizeRenderedHtml(wrapper.html())).toBe(baseline)
  })

  it('桌面快照：显式 density=desktop 与缺省产出一致（显式值不引入第二形态）', () => {
    const wrapper = mountChatView('desktop')
    const baseline = readFileSync(join(FIXTURE_DIR, 'chat-desktop-default.html'), 'utf-8')
    expect(normalizeRenderedHtml(wrapper.html())).toBe(baseline)
  })

  it('移动档：trace 容器行主体字号 13px（--m-text-sub 工具行密度档），desktop 维持 --text-md', () => {
    const desktop = mountChatView()
    const mobile = mountChatView('mobile')
    const desktopTrace = desktop.find('[data-testid="turn-1"] .trace')
    const mobileTrace = mobile.find('[data-testid="turn-1"] .trace')
    expect(desktopTrace.classes()).toContain('text-[length:var(--text-md)]')
    expect(desktopTrace.classes()).not.toContain('text-[length:var(--m-text-sub)]')
    expect(mobileTrace.classes()).toContain('text-[length:var(--m-text-sub)]')
    expect(mobileTrace.classes()).not.toContain('text-[length:var(--text-md)]')
  })

  it('移动档：正文块 16px/1.62（--m-text-body / --m-leading-body），desktop 维持 --text-md/1.8', () => {
    const desktop = mountChatView()
    const mobile = mountChatView('mobile')
    const desktopText = desktop.find('[data-testid="block-text"]')
    const mobileText = mobile.find('[data-testid="block-text"]')
    expect(desktopText.classes()).toContain('text-[length:var(--text-md)]')
    expect(desktopText.classes()).toContain('leading-[1.8]')
    expect(mobileText.classes()).toContain('text-[length:var(--m-text-body)]')
    expect(mobileText.classes()).toContain('leading-[var(--m-leading-body)]')
    expect(mobileText.classes()).not.toContain('text-[length:var(--text-md)]')
  })

  it('移动档：用户气泡最大宽 82% + 右下角 6px（rounded-br-sm），desktop 维持 min(72%,64ch)', () => {
    const desktop = mountChatView()
    const mobile = mountChatView('mobile')
    const desktopBubble = desktop.find('.user-bubble-md')
    const mobileBubble = mobile.find('.user-bubble-md')
    expect(desktopBubble.exists()).toBe(true)
    expect(desktopBubble.classes()).toContain('max-w-[min(72%,64ch)]')
    expect(desktopBubble.classes()).not.toContain('rounded-br-sm')
    expect(mobileBubble.exists()).toBe(true)
    expect(mobileBubble.classes()).toContain('max-w-[82%]')
    expect(mobileBubble.classes()).toContain('rounded-br-sm')
    expect(mobileBubble.classes()).not.toContain('max-w-[min(72%,64ch)]')
  })

  it('移动档：思考块 working 态恒收起一行（不进尾行视口），desktop 维持尾行视口', () => {
    const content = `${'A'.repeat(70)}\nTAILMARKER-LINE`
    const desktop = mount(ThinkingRow, {
      props: { content, working: true, thinkingId: 'th-d' },
      global: { provide: mockChatProvide() },
    })
    const mobile = mount(ThinkingRow, {
      props: { content, working: true, thinkingId: 'th-m' },
      global: { provide: mockChatProvide({ density: 'mobile' }) },
    })
    // desktop：working 态渲染单行尾行视口（h-[1lh] 唯一载体），60 字符预览分支不渲染
    expect(desktop.find('[class*="h-[1lh]"]').exists()).toBe(true)
    expect(desktop.find('span.truncate').exists()).toBe(false)
    // mobile：无尾行视口，回到 60 字符头部预览（思考块默认收起一行，§5.1「思考块收起为一行」）
    expect(mobile.find('[class*="h-[1lh]"]').exists()).toBe(false)
    const preview = mobile.find('span.truncate')
    expect(preview.exists()).toBe(true)
    expect(preview.text()).toContain('…')
    expect(preview.text()).not.toContain('TAILMARKER-LINE')
  })

  it('移动档：展开输出限高 220px（--m-scroll-expand），desktop 维持 --block-scroll-max-height', () => {
    const desktop = mount(BlockScrollBox, { global: { provide: mockChatProvide() } })
    const mobile = mount(BlockScrollBox, { global: { provide: mockChatProvide({ density: 'mobile' }) } })
    expect(desktop.find('[data-testid="block-scroll-viewport"]').attributes('style')).toContain('var(--block-scroll-max-height)')
    expect(mobile.find('[data-testid="block-scroll-viewport"]').attributes('style')).toContain('var(--m-scroll-expand)')
  })
})

// ── ChangeSetCard 双密度（mobile-v3 P0 枝 3，R3-1「density」单测承载：G7 / G17）──────
// 桌面分支字节不变由上方快照承载；本组锁双密度行为分流：桌面 = 初值收起 / 卡头 = 折叠
// 开关（openDrawer 零调用）/ 无折叠 chevron；移动 = 初值收起 / 卡头 = 打开首文件 diff /
// chevron 展开/折叠且零 openDrawer、aria-label 随折叠态翻转（@click.stop 不冒泡）。

describe('ChangeSetCard density（变更集卡双密度行为分流）', () => {
  const fileChanges = [
    { filePath: 'src/app.ts', status: 'modified' as const, addLines: 2, delLines: 1 },
    { filePath: 'README.md', status: 'added' as const },
  ]

  function mountCard(density: 'desktop' | 'mobile') {
    const openDrawer = vi.fn()
    const wrapper = mount(ChangeSetCard, {
      props: { fileChanges, sessionId: 's1' },
      global: { provide: { [ChatViewDepsKey as symbol]: { openDrawer, ...(density === 'mobile' ? { density } : {}) } } },
    })
    return { wrapper, openDrawer }
  }

  it('density：桌面初值收起、卡头 = 折叠开关（openDrawer 零调用）、无 change-set-toggle 节点', async () => {
    const { wrapper, openDrawer } = mountCard('desktop')
    expect(wrapper.find('[data-testid="change-set-file"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="change-set-toggle"]').exists()).toBe(false)
    await wrapper.find('[data-testid="change-set-header"]').trigger('click')
    expect(wrapper.find('[data-testid="change-set-file"]').exists()).toBe(true)
    expect(openDrawer).not.toHaveBeenCalled()
    // 再点：折叠回去（开关语义）
    await wrapper.find('[data-testid="change-set-header"]').trigger('click')
    expect(wrapper.find('[data-testid="change-set-file"]').exists()).toBe(false)
    expect(openDrawer).not.toHaveBeenCalled()
  })

  it('density：移动初值收起、卡头点击打开首文件 diff（保持收起）、toggle 展开/折叠且零 openDrawer、aria-label 翻转', async () => {
    const { wrapper, openDrawer } = mountCard('mobile')
    expect(wrapper.find('[data-testid="change-set-file"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="change-set-toggle"]').attributes('aria-label')).toBe('common.expand')
    // 卡头点击 = 打开首文件（不触发展开）
    await wrapper.find('[data-testid="change-set-header"]').trigger('click')
    expect(openDrawer).toHaveBeenCalledTimes(1)
    expect(openDrawer).toHaveBeenCalledWith('detail', { filePath: 'src/app.ts' })
    expect(wrapper.find('[data-testid="change-set-file"]').exists()).toBe(false)
    // chevron 只展开 / 折叠不打开 diff；aria-label 随折叠态翻转
    const toggle = wrapper.find('[data-testid="change-set-toggle"]')
    await toggle.trigger('click')
    expect(wrapper.find('[data-testid="change-set-file"]').exists()).toBe(true)
    expect(openDrawer).toHaveBeenCalledTimes(1)
    expect(wrapper.find('[data-testid="change-set-toggle"]').attributes('aria-label')).toBe('common.collapse')
    await wrapper.find('[data-testid="change-set-toggle"]').trigger('click')
    expect(wrapper.find('[data-testid="change-set-file"]').exists()).toBe(false)
    expect(openDrawer).toHaveBeenCalledTimes(1)
  })

  it('density：fileChanges 为空卡不渲染（两密度一致）', () => {
    const desktop = mount(ChangeSetCard, { props: { fileChanges: [], sessionId: 's1' }, global: { provide: { [ChatViewDepsKey as symbol]: { openDrawer: vi.fn() } } } })
    expect(wrapperExists(desktop)).toBe(false)
    const mobile = mount(ChangeSetCard, { props: { fileChanges: [], sessionId: 's1' }, global: { provide: { [ChatViewDepsKey as symbol]: { openDrawer: vi.fn(), density: 'mobile' } } } })
    expect(wrapperExists(mobile)).toBe(false)
  })

  function wrapperExists(wrapper: ReturnType<typeof mount>): boolean {
    return wrapper.find('[data-testid="change-set-card"]').exists()
  }
})

// ── Wave-D mobile 密度新形态（mobile-ui-next 视觉 parity：卡面方向反转 / 增删比例条 /
// 过程卡 44/46px 行高回归 / 成员行结果摘要 / 聚合头「本轮过程 · N 步 · 时长」/ TurnMeta
// 工具 chip 收敛）────────────────────────────
// 桌面分支字节不变由上方快照承载（fixture 逐字比对）；本组锁 mobile 新形态 + desktop
// 旧形态双断言。文案断言用全局 key-echo mock（t 返回 key + 命名参数替换），
// 「aggProcessLabel」是「aggProcessLabelMobile」的前缀子串——desktop 侧用不含 Mobile 后缀
// 做负向断言。

const NOW_MS = 1700000000000

/** Wave-D 双密度组共用 deps provide（openDrawer spy 供行为对账） */
function mountWithDensity(component: Parameters<typeof mount>[0], props: Record<string, unknown>, density?: 'mobile') {
  return mount(component, {
    props: props as never,
    global: { provide: mockChatProvide(density ? { density } : {}) },
  })
}

/** 最小 ProcessSegment（契约字段齐备；counts 为测试作者写定的事实声明，切段口径归 core 单测） */
function makeSegment(over: Partial<ProcessSegment> = {}): ProcessSegment {
  return {
    id: 'seg:0',
    members: [],
    groups: [],
    units: [],
    counts: { categoryCounts: { explore: 0, edit: 0, exec: 0 }, thinkingCount: 0, totalDurationMs: 0, failedCount: 0, retryCount: 0 },
    followedByText: true,
    ...over,
  }
}

/** FlatBlock 手工构造（countText 只读 block.kind；ref 形态不影响本组断言） */
function flatMember(kind: 'thinking' | 'tool', i: number): FlatBlock {
  return { assistantId: 'a1', assistantStatus: 'complete', block: { kind, ref: {} }, flatIndex: i } as unknown as FlatBlock
}

/** ToolCall fixture（grep 非命令类 → 显示工具名；bash 才是 exec 命令类） */
function makeTool(over: Partial<ToolCall> = {}): ToolCall {
  return {
    id: 'tc-w1',
    toolName: 'grep',
    input: { pattern: 'parity' },
    status: 'completed',
    startTime: NOW_MS,
    endTime: NOW_MS + 48,
    output: 'first hit\nsecond hit',
    ...over,
  } as ToolCall
}

function makeTurnMetaTurn(): MessageTurn {
  return {
    index: 1,
    user: { id: 'u1', role: 'user', content: 'hi', status: 'complete', timestamp: NOW_MS },
    assistants: [{ id: 'a1', role: 'assistant', content: 'done', status: 'complete', timestamp: NOW_MS }],
    isStreaming: false,
    hasFoldable: true,
  } as unknown as MessageTurn
}

function mountTurnMeta(density?: 'mobile') {
  return mountWithDensity(TurnMeta, {
    turn: makeTurnMetaTurn(),
    isWorkingTurn: false,
    isStreaming: false,
    thinkCount: 1,
    toolCount: 3,
    elapsed: '5s',
    turnIndex: 1,
    turnKey: 'tk-1',
    sessionId: 's1',
    startedAt: NOW_MS,
    endedAt: NOW_MS + 5000,
    isLive: false,
  }, density)
}

describe('Wave-D ChangeSetCard mobile 形态（比例条 / pill 中性字 / chevron 收敛 / 卡面描边）', () => {
  /** 本组独立 mount（上方 describe 的 mountCard 不跨作用域）；fixture 同源：modified(+2/−1) + added(无行数) */
  const csFileChanges = [
    { filePath: 'src/app.ts', status: 'modified' as const, addLines: 2, delLines: 1 },
    { filePath: 'README.md', status: 'added' as const },
  ]

  function mountCs(density: 'desktop' | 'mobile', status?: ChangeSetStatus) {
    const openDrawer = vi.fn()
    return mount(ChangeSetCard, {
      props: { fileChanges: csFileChanges, sessionId: 's1', ...(status ? { status } : {}) },
      global: { provide: { [ChatViewDepsKey as symbol]: { openDrawer, ...(density === 'mobile' ? { density } : {}) } } },
    })
  }

  it('移动密度：卡头下 4px 增删比例条（added/deleted 双色段宽按 addLines/delLines 占比）', () => {
    const wrapper = mountCs('mobile')
    const bar = wrapper.find('[data-testid="change-set-bar"]')
    expect(bar.exists()).toBe(true)
    // fixture：modified(+2/−1) + added(无行数) → totalAdd=2 totalDel=1 → 66.7% / 33.3%
    expect(bar.find('[data-testid="change-set-bar-add"]').attributes('style')).toContain('width: 66.7%')
    expect(bar.find('[data-testid="change-set-bar-del"]').attributes('style')).toContain('width: 33.3%')
    expect(bar.classes()).toContain('h-[4px]')
  })

  it('桌面密度：无比例条节点（占比信息由行数汇总文本承载，桌面分支零新增 DOM）', () => {
    const wrapper = mountCs('desktop')
    expect(wrapper.find('[data-testid="change-set-bar"]').exists()).toBe(false)
  })

  it('移动密度：全零行数（两文件均无 addLines/delLines）不渲染空比例条', () => {
    const openDrawer = vi.fn()
    const wrapper = mount(ChangeSetCard, {
      props: { fileChanges: [{ filePath: 'a.ts', status: 'modified' as const }, { filePath: 'b.ts', status: 'added' as const }], sessionId: 's1' },
      global: { provide: { [ChatViewDepsKey as symbol]: { openDrawer, density: 'mobile' } } },
    })
    expect(wrapper.find('[data-testid="change-set-bar"]').exists()).toBe(false)
  })

  it('待审阅 pill：mobile 转 --mid 中性字无底色（--info 青蓝底违反 §13.1 不新增色相），desktop 维持 info 底', () => {
    const mountWithStatus = (density: 'desktop' | 'mobile') => {
      const openDrawer = vi.fn()
      return mount(ChangeSetCard, {
        props: { fileChanges: csFileChanges, sessionId: 's1', status: 'ready' as const },
        global: { provide: { [ChatViewDepsKey as symbol]: { openDrawer, ...(density === 'mobile' ? { density } : {}) } } },
      })
    }
    const statusPill = (wrapper: ReturnType<typeof mount>) =>
      wrapper.findAll('[data-testid="change-set-header"] span')
        .filter((w) => w.classes().includes('rounded-sm') && !w.classes().includes('bg-surface'))
        .at(0)
    const desktopPill = statusPill(mountWithStatus('desktop'))
    expect(desktopPill?.classes()).toContain('bg-info-soft')
    expect(desktopPill?.classes()).toContain('text-info')
    const mobilePill = statusPill(mountWithStatus('mobile'))
    expect(mobilePill?.classes()).toContain('text-neutral-mid')
    expect(mobilePill?.classes()).not.toContain('bg-info-soft')
  })

  it('双 chevron 收敛：mobile 只留折叠 toggle chevron（行首 chevron 删），desktop 维持行首唯一', () => {
    const desktop = mountCs('desktop')
    expect(desktop.find('[data-testid="change-set-header"] .transition-transform').exists()).toBe(true)
    expect(desktop.find('[data-testid="change-set-toggle"]').exists()).toBe(false)
    const mobile = mountCs('mobile')
    expect(mobile.find('[data-testid="change-set-header"] .transition-transform').exists()).toBe(false)
    expect(mobile.find('[data-testid="change-set-toggle"] .size-3').exists()).toBe(true)
  })

  it('逐文件 +/-（spec §9.2.3）：mobile 默认收起，手动展开后文件行可见 +N/−N 计数', async () => {
    const wrapper = mountCs('mobile')
    expect(wrapper.findAll('[data-testid="change-set-file"]')).toHaveLength(0)
    await wrapper.find('[data-testid="change-set-toggle"]').trigger('click')
    const firstFile = wrapper.findAll('[data-testid="change-set-file"]').at(0)
    expect(firstFile?.text()).toContain('+2')
    expect(firstFile?.text()).toContain('-1')
  })

  it('卡面描边（原型 .changeset-card）：mobile 卡面补 1px --border，desktop 卡面类串不变', () => {
    const desktop = mountCs('desktop')
    expect(desktop.find('[data-testid="change-set-card"]').classes()).toEqual(['change-set-card', 'bg-surface', 'rounded-card'])
    const mobile = mountCs('mobile')
    expect(mobile.find('[data-testid="change-set-card"]').classes()).toContain('border')
    expect(mobile.find('[data-testid="change-set-card"]').classes()).toContain('border-[var(--border)]')
  })
})

describe('Wave-D 过程卡 mobile 密度（卡面方向反转 / 44px 卡头 / 聚合头文案 + 时长 / 46px 成员行 + 结果摘要）', () => {
  const twoStepsOneThinking = makeSegment({
    members: [flatMember('tool', 0), flatMember('thinking', 1), flatMember('tool', 2)],
    counts: { categoryCounts: { explore: 2, edit: 0, exec: 0 }, thinkingCount: 1, totalDurationMs: 1200, failedCount: 0, retryCount: 0 },
  })

  it('卡面方向反转（§13.4 卡片必须比页底亮）：mobile = --bg-card 亮底 + 1px --border + radius 12；desktop 维持 --bg-input 凹陷档', () => {
    const desktop = mountWithDensity(AggregateTape, { segment: twoStepsOneThinking, live: false, open: false })
    const desktopTape = desktop.find('[data-testid="agg-tape"]')
    expect(desktopTape.classes()).toContain('bg-[color:var(--bg-input)]')
    expect(desktopTape.classes()).toContain('rounded-[var(--radius)]')
    expect(desktopTape.classes()).not.toContain('bg-surface')
    expect(desktopTape.classes()).not.toContain('border')
    const mobile = mountWithDensity(AggregateTape, { segment: twoStepsOneThinking, live: false, open: false }, 'mobile')
    const mobileTape = mobile.find('[data-testid="agg-tape"]')
    expect(mobileTape.classes()).toContain('bg-bg-card')
    expect(mobileTape.classes()).toContain('border')
    expect(mobileTape.classes()).toContain('border-[var(--border)]')
    expect(mobileTape.classes()).toContain('rounded-[var(--radius-card)]')
    expect(mobileTape.classes()).not.toContain('bg-[color:var(--bg-input)]')
  })

  it('卡头 44px 热区（§13.3）：mobile 根行/按钮换 min-h-[44px]（固定 24px 行高退场），desktop 维持 --proc-tape-row-h', () => {
    const desktop = mountWithDensity(AggregateSummaryRow, { segment: twoStepsOneThinking, expanded: false, live: false })
    expect(desktop.find('[data-testid="agg-summary-row"]').classes()).toContain('h-[length:var(--proc-tape-row-h)]')
    expect(desktop.find('[data-testid="agg-summary-row"]').classes()).not.toContain('min-h-[44px]')
    const mobile = mountWithDensity(AggregateSummaryRow, { segment: twoStepsOneThinking, expanded: false, live: false }, 'mobile')
    expect(mobile.find('[data-testid="agg-summary-row"]').classes()).toContain('min-h-[44px]')
    expect(mobile.find('[data-testid="agg-summary-row"]').classes()).not.toContain('h-[length:var(--proc-tape-row-h)]')
  })

  it('聚合头文案（spec §9.2.3「本轮过程 · N 步 · 时长」）：mobile 主词另立键 + countText 只拼步数 + 落成态段总时长；desktop 维持「过程 N 步 · 思考 M」无时长', () => {
    const desktop = mountWithDensity(AggregateSummaryRow, { segment: twoStepsOneThinking, expanded: false, live: false })
    const desktopText = desktop.text()
    expect(desktopText).toContain('panel.message.aggProcessLabel')
    expect(desktopText).not.toContain('aggProcessLabelMobile')
    expect(desktopText).toContain('panel.message.runGroupSteps 2')
    expect(desktopText).toContain('panel.message.procThinkCount 1')
    expect(desktop.find('[data-testid="agg-summary-duration"]').exists()).toBe(false)
    const mobile = mountWithDensity(AggregateSummaryRow, { segment: twoStepsOneThinking, expanded: false, live: false }, 'mobile')
    const mobileText = mobile.text()
    expect(mobileText).toContain('aggProcessLabelMobile')
    expect(mobileText).toContain('panel.message.runGroupSteps 2')
    expect(mobileText).not.toContain('panel.message.procThinkCount')
    // totalDurationMs=1200 → formatDuration → '1s'；只落成态显示
    const duration = mobile.find('[data-testid="agg-summary-duration"]')
    expect(duration.exists()).toBe(true)
    expect(duration.text()).toBe('1s')
    const mobileLive = mountWithDensity(AggregateSummaryRow, { segment: twoStepsOneThinking, expanded: false, live: true }, 'mobile')
    expect(mobileLive.find('[data-testid="agg-summary-duration"]').exists()).toBe(false)
  })

  it('成员行 46px 热区 + 两行主体 + 结果摘要（原型 .tool-row/.tool-main）：mobile 生效，desktop 单行旧形态', () => {
    const desktop = mountWithDensity(SegmentToolRow, { tool: makeTool() })
    const desktopRow = desktop.find('[data-testid="agg-tool-row"]')
    expect(desktopRow.classes()).toContain('h-[length:var(--proc-tape-row-h)]')
    expect(desktopRow.classes()).not.toContain('min-h-[46px]')
    expect(desktopRow.classes()).toContain('cursor-pointer')
    expect(desktop.find('[data-testid="agg-tool-main-md"]').exists()).toBe(false)
    expect(desktop.find('[data-testid="agg-tool-result"]').exists()).toBe(false)

    const mobile = mountWithDensity(SegmentToolRow, { tool: makeTool() }, 'mobile')
    const mobileRow = mobile.find('[data-testid="agg-tool-row"]')
    expect(mobileRow.classes()).toContain('min-h-[46px]')
    expect(mobileRow.classes()).not.toContain('h-[length:var(--proc-tape-row-h)]')
    // 两行主体：上行工具名+参数（agg-tool-param 仍在），下行结果摘要 = output 首个非空行
    expect(mobile.find('[data-testid="agg-tool-main-md"]').exists()).toBe(true)
    expect(mobile.find('[data-testid="agg-tool-param"]').exists()).toBe(true)
    const result = mobile.find('[data-testid="agg-tool-result"]')
    expect(result.exists()).toBe(true)
    expect(result.text()).toBe('first hit')
    // 耗时（行尾已有字段）：48ms
    expect(mobileRow.text()).toContain('48ms')
  })

  it('结果摘要状态分流：error / running 不产摘要行（失败/进行中信号已有专门承载）', () => {
    const errored = mountWithDensity(SegmentToolRow, { tool: makeTool({ status: 'error', output: undefined, endTime: undefined }) }, 'mobile')
    expect(errored.find('[data-testid="agg-tool-result"]').exists()).toBe(false)
    expect(errored.find('[data-testid="agg-tool-failed"]').exists()).toBe(true)
    const running = mountWithDensity(SegmentToolRow, { tool: makeTool({ status: 'running', endTime: undefined, output: 'booting\n' }) }, 'mobile')
    expect(running.find('[data-testid="agg-tool-result"]').exists()).toBe(false)
  })
})

describe('Wave-D TurnMeta 工具计数 chip 收敛（聚合头「本轮过程 · N 步」单点承载，双写即漂移源）', () => {
  it('mobile：badge-tool 不渲染（思考 chip 保留——聚合头 mobile 不拼思考分句，信息仅此一处）', () => {
    const mobile = mountTurnMeta('mobile')
    expect(mobile.find('[data-testid="turn-meta-1"] .badge-tool').exists()).toBe(false)
    expect(mobile.find('.badge-think').exists()).toBe(true)
  })

  it('desktop：badge-tool 维持（现状字节不变，快照 fixture 含该节点）', () => {
    const desktop = mountTurnMeta()
    expect(desktop.find('[data-testid="turn-meta-1"] .badge-tool').exists()).toBe(true)
  })
})
