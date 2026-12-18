import enPanel from '../../../locale/en-US/panel';
import zhPanel from '../../../locale/zh-CN/panel';
import RunningBlockIcon from '../RunningBlockIcon.vue';
import { AnsiStub, GuiStub, MdStub, makeToolCall, mockChatProvide, mountToolRow } from './helpers';
import ToolRow from '../ToolRow.vue';
import ThinkingRow from '../ThinkingRow.vue';
import TextRow from '../TextRow.vue';
import DiffView from '../diff/DiffView.vue';
import { ArrowRight, BookOpen, ChevronRight, Lightbulb, Pencil, Search, SquareFunction, SquareTerminal, Users, Workflow } from '@lucide/vue';
import type { MessageStatus, ToolCall } from '@taiji/shared';
import { BLOCK_ICON_LUCIDE, RUNNING_LOADER_SVG, getBlockIcon } from '@taiji/ui';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { computed, defineComponent, h, nextTick, ref, type ComputedRef } from 'vue';
import { useLiveToolDuration } from '../composables/useLiveToolDuration';
import { computeInlineDiff, diffCharsLCS, parseDiff, type DiffHunk } from '../diff/parseDiff';
import { detectFileKind, extToLang } from '../diff/file-type';
import { buildToolCallTarget, paramKeysOf, stripReadFooter, readRangeMeta } from '../tool-call-detail-target';
// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。

// ======================================================================
// ← Block.test.ts
// ======================================================================

// [chat-flow-process-aggregate U3] Block 转发壳退役：text 分支断言直挂 TextRow（组件本体
// 保留、被 Turn.vue 正文单元直渲染与聚合块内思考行复用）。壳根 .trace-blk 类名契约归
// Turn.vue 单元 wrapper，本文件正文断言锚 TextRow 根 data-testid="block-text"。
function mountTextBlock(over: { streaming?: boolean; status?: MessageStatus; error?: string; content?: string; messageTimestamp?: number } = {}) {
  return mount(TextRow, {
    props: {
      content: 'hello',
      ...over,
    },
    global: {
      // TextRow 经 useChatViewDeps inject 消费壳依赖（密度档），直接 mount 必须注入 mock deps；
      // 渲染 content 的 stub：wrapper.text() 才能断言正文/错误文本
      provide: mockChatProvide(),
      stubs: {
        MarkdownRenderer: {
          props: ['content', 'variant'],
          template: '<div class="stub-md">{{ content }}</div>',
        },
      },
    },
  })
}

/** 正文行根元素取样单源（TextRow 根 testid；等价旧 Block 壳 `.trace-blk > div` 选择器）。 */
const TEXT_ROOT_SEL = '[data-testid="block-text"]'


/** 工具行 header 中性档断言单源（行文字恒 mid，失败色不落文字），返回 header 供补断言。 */
function expectToolHeaderNeutral(wrapper: { find: (s: string) => { classes: () => string[]; find: (s: string) => { classes: () => string[] } } }) {
  const header = wrapper.find('[data-testid="tool-block-header"]')
  expect(header.classes()).toContain('text-neutral-mid')
  expect(header.classes()).not.toContain('text-danger')
  return header
}
/** 时刻/耗时槽文本断言单源（剥掉全部空白后整串比对；selector 由调用方给）。 */
function expectTimeSlotText(wrapper: { find: (s: string) => { exists: () => boolean; text: () => string } }, selector: string, expected: string) {
  const slot = wrapper.find(selector)
  expect(slot.exists()).toBe(true)
  expect(slot.text().replace(/\s+/g, '')).toBe(expected)
}

describe('block-rendering M0 + D5: Block text 分支正文样式（TC-M0-4）', () => {
  it('text 分支统一正文级样式：text-md/leading-[1.8]（D5 正文档 15px，ui-optimize-unified 决策 7 行高 1.8），不含过程样式 text-sm/leading-relaxed', () => {
    const wrapper = mountTextBlock({})
    const textEl = wrapper.find(TEXT_ROOT_SEL)
    expect(textEl.classes()).toContain('text-[length:var(--text-md)]')
    // 行高 leading-[1.8]（决策 7：正文行高 1.7/1.75 → 1.8 双生效点同改）
    expect(textEl.classes()).toContain('leading-[1.8]')
    expect(textEl.classes()).not.toContain('text-[length:var(--text-sm)]')
    expect(textEl.classes()).not.toContain('text-[length:var(--text-base)]')
    expect(textEl.classes()).not.toContain('leading-relaxed')
  })

  it('streaming=true → text-neutral-mid（流式暗色）', () => {
    const wrapper = mountTextBlock({ streaming: true })
    expect(wrapper.find(TEXT_ROOT_SEL).classes()).toContain('text-neutral-mid')
  })

  it('streaming=false/缺省 → text-neutral-fg（完成全色）', async () => {
    const wrapper = mountTextBlock({ streaming: false })
    expect(wrapper.find(TEXT_ROOT_SEL).classes()).toContain('text-neutral-fg')
    // 缺省（undefined）同样 fallback 到 fg
    const defaultWrapper = mountTextBlock({})
    expect(defaultWrapper.find(TEXT_ROOT_SEL).classes()).toContain('text-neutral-fg')
    // streaming 布尔切换驱动颜色（单调，不随兄弟 message 翻转）
    // .vue shim 下 VTU setProps 的 $props 类型解析为 attrs-only（TextRow 自定义 props 不可见），
    // 运行时 setProps 走 Record<string, unknown>，cast 仅为满足 tsc（同 search-modal.test.ts:86 模式）。
    await wrapper.setProps({ streaming: true } as never)
    expect(wrapper.find(TEXT_ROOT_SEL).classes()).toContain('text-neutral-mid')
  })
})

/* ── error-visibility M2 [形态统一]：text 分支唯一 error 形态 = 追加形态 ──
 * 错误文本只住 msg.error，content 恒为崩溃前正文（可为空）——正文永不整条染红，
 * 错误始终渲染为独立 danger 行（纯 error 形态已随形态统一消灭）。 */
describe('error-visibility M2: Block text 分支 error 形态判定（TC1/TC3）', () => {
  it('TC1: 纯错误消息（content 空）→ 正文区空 + msg.error 独立 danger 行', () => {
    const wrapper = mountTextBlock({ content: '', status: 'error', error: '压缩失败' })
    const textEl = wrapper.find('[data-testid="block-text"]')
    // 正文容器保持正常正文色（永不因 error 整条染红）
    expect(textEl.classes()).toContain('text-neutral-fg')
    expect(textEl.classes()).not.toContain('text-danger')
    // 独立 error 行：text-danger + AlertCircle + 错误文本
    const errorRow = wrapper.find('[data-testid="block-text-error"]')
    expect(errorRow.exists()).toBe(true)
    expect(errorRow.classes()).toContain('text-danger')
    expect(errorRow.find('svg').exists()).toBe(true)
    expect(wrapper.text()).toContain('压缩失败')
  })

  it('TC3: 追加形态——正常正文（content）保持原色，msg.error 渲染独立 danger 行', () => {
    const wrapper = mountTextBlock({ content: '正常回复', status: 'error', error: '崩溃前追加的错误' })
    const textEl = wrapper.find('[data-testid="block-text"]')
    // content 正常正文不染 danger（text-neutral-fg，不误染崩溃前产出）
    expect(textEl.classes()).toContain('text-neutral-fg')
    expect(textEl.classes()).not.toContain('text-danger')
    // 独立 error 行：text-danger + AlertCircle + 错误文本
    const errorRow = wrapper.find('[data-testid="block-text-error"]')
    expect(errorRow.exists()).toBe(true)
    expect(errorRow.classes()).toContain('text-danger')
    expect(errorRow.find('svg').exists()).toBe(true) // AlertCircle 图标
    expect(wrapper.text()).toContain('崩溃前追加的错误')
    expect(wrapper.text()).toContain('正常回复')
  })

  it('TC4: error 终态缺 error 字段（漏网防御）→ 不整条染红，无 error 行（静默降级不误导）', () => {
    const wrapper = mountTextBlock({ content: '正常回复', status: 'error' })
    const textEl = wrapper.find('[data-testid="block-text"]')
    // 防御形态：正文保持原色（不因缺 error 字段误判整条 danger）
    expect(textEl.classes()).toContain('text-neutral-fg')
    expect(textEl.classes()).not.toContain('text-danger')
    expect(wrapper.find('[data-testid="block-text-error"]').exists()).toBe(false)
  })
})

/* ── error-visibility M1：failed tool header danger 色 + 终态默认展开（TC1-3）──
 * - T1: failed(error) 图标染 text-danger（行文字保持中性档，失败色不传染文字）
 * - T2: toolCollapsed 终态分化——failed(error) 初值 false（展开），其余 true（收起）
 * - CQ1: streaming 中失败不展开（mount 快照，running→error 不 remount），本测试覆盖终态挂载分支
 * stub / makeToolCall / mountToolRow 经 ./helpers 共享（与 BlockWorkflow.test.ts 公共样板提取） */

describe('error-visibility M1: failed tool header danger + 终态展开（TC1-3）', () => {
  it('TC1: failed(error) 行文字与图标都保持中性（§5.6 / §6.1：失败信号 = 失败 badge / 提示条，不染图标）', () => {
    const wrapper = mountToolRow(makeToolCall({ status: 'error', output: 'ENOENT: no such file' }))
    // 行文字保持工具行档 mid（失败色不传染文字）
    const header = expectToolHeaderNeutral(wrapper)
    // 图标不染 danger：2026-11-28 对抗审查把两处（ToolRow / SegmentToolRow）的 failed 染红
    // 一起退休——DESIGN §5.6「图标统一 --neutral-ico」+ §6.1「failed 统一不切 icon」双规范，
    // 失败语义由行尾 badge / 状态点承担（染图标在同屏多失败行时只会变成红色噪声）。
    expect(header.find('svg').classes()).not.toContain('text-danger')
  })

  it('TC2: failed(error) tool 终态挂载默认展开（错误输出可见，无需点击）', () => {
    const wrapper = mountToolRow(makeToolCall({ status: 'error', output: 'ENOENT: no such file' }))
    // toolCollapsed 初值 false → toolExpanded true → 详情区默认渲染（无需点击 header）
    expect(wrapper.find('.tool-result').exists()).toBe(true)
    // 错误输出文本可见
    expect(wrapper.text()).toContain('ENOENT: no such file')
  })

  it('TC3: unfinished(end_not_received) tool header 染 text-neutral-mid（D5 工具行档，abort/中断非失败不标红）', () => {
    const wrapper = mountToolRow(makeToolCall({ status: 'end_not_received' }))
    // unfinished 不标红（区别于 failed）
    expectToolHeaderNeutral(wrapper)
  })

  it('[tool-detail-rich] 壳注入 toolDetailRenderer + edit 有 details.diff → 展开区走富渲染分支（纯文本输出不渲染）', async () => {
    const DetailStub = {
      name: 'ToolDetailRendererStub',
      props: { tool: { type: Object, required: true }, sessionId: { type: String, default: null } },
      setup: () => () => h('div', { 'data-testid': 'tool-detail-stub' }),
    }
    const wrapper = mountToolRow(
      makeToolCall({ toolName: 'edit', input: { path: 'foo.ts' }, output: 'Successfully replaced 1 block(s)', details: { patch: '@@ -1,1 +1,2 @@\n a\n+b' } }),
      {},
      // 第三个参数：overrides 注入 toolDetailRenderer
      { toolDetailRenderer: DetailStub as never },
    )
    // 默认收起（completed 非失败），点击 header 展开
    await wrapper.find('[data-testid="tool-block-header"]').trigger('click')
    expect(wrapper.find('[data-testid="tool-detail-stub"]').exists()).toBe(true)
    // 纯文本输出区（.tool-result）被富渲染分支替换（v-else-if 链序：gui → rich → text）
    expect(wrapper.find('.tool-result').exists()).toBe(false)
    wrapper.unmount()
  })

  it('[tool-detail-rich] 壳未注入（默认 mock deps）→ read 展开维持纯文本兜底（回归保护）', async () => {
    const wrapper = mountToolRow(makeToolCall({ toolName: 'read', output: 'const a = 1' }))
    await wrapper.find('[data-testid="tool-block-header"]').trigger('click')
    expect(wrapper.find('.tool-result').exists()).toBe(true)
    wrapper.unmount()
  })
})

/* ── D5 行类型定档（M3b demo 复刻修订）：工具行 = 14px（--text-base，demo .line fs-lg）
 * × --neutral-mid（ui-signal-density §3.3 D5 明度档保留）──
 * - completed/unfinished/running tool 行文字恒染 text-neutral-mid（工具行层级明度）
 * - 状态色只落图标不落文字（M3b demo 权威：demo .tool .t-name 恒 mid，running=accent
 *   呼吸弧、failed=danger 图标）——「状态色不是层级色」原则不变，落点从行文字改为图标 */
describe('D5 行类型定档: completed tool header 染 neutral-mid', () => {
  it('completed tool header 染 text-neutral-mid（工具行档，不再是最亮 neutral-fg）', () => {
    const wrapper = mountToolRow(makeToolCall({ status: 'completed' }))
    const header = wrapper.find('[data-testid="tool-block-header"]')
    expect(header.classes()).toContain('text-neutral-mid')
    expect(header.classes()).not.toContain('text-neutral-fg')
  })

  it('running tool 行文字恒 text-neutral-mid，accent 只在专属动效图标（M3b demo 形态：状态色独占图标位）', () => {
    const wrapper = mountToolRow(makeToolCall({ status: 'running' }))
    const header = wrapper.find('[data-testid="tool-block-header"]')
    expect(header.classes()).toContain('text-neutral-mid')
    expect(header.classes()).not.toContain('text-accent')
    // 专属动效款（RunningBlockIcon）：trace 块不再用全类型共用 loader，按 toolName 路由
    // （fixture 默认 read → 纵向扫描）
    expect(header.find('[data-running-icon="tool-read"]').exists()).toBe(true)
  })
})

/* ── ui-optimize-unified N1（决策 8）：edit/write 工具行文件 basename chip ──
 * - edit/write 行 = 工具名 + basename chip（title 完整路径、点击开 drawer detail、
 *   @click.stop 防行展开、超长 CSS ellipsis）——与 UserBubble 文件 badge 同语义双通道
 * - bash/read 等其他工具行不变（read 保持 shortenForHeader 摘要）
 * - 统计段 = edit 工具 diff +N −N（ToolCall.diffStat，core parseDiffStat 数据层；write/
 *   历史会话缺省不渲染） */
describe('ui-optimize-unified N1: edit/write 工具行 basename chip（决策 8）', () => {
  const FILE_PATH = '/home/user/project/src/app.ts'
  const CHIP_SEL = '[data-testid="tool-file-chip"]'

/** file chip 断言单源（文本 = basename、title = 完整路径），返回 chip。 */
  function expectFileChip(wrapper: { find: (s: string) => { exists: () => boolean; text: () => string; attributes: (a: string) => string | undefined } }) {
    const chip = wrapper.find(CHIP_SEL)
    expect(chip.exists()).toBe(true)
    expect(chip.text()).toBe('app.ts')
    expect(chip.attributes('title')).toBe(FILE_PATH)
    return chip
  }
  const DIFFSTAT_SEL = '[data-testid="tool-file-chip-diffstat"]'

  /** mount 文件工具行 + 可引用的 deps mock（断言 onFileClick/openDrawer 双通道调用参数） */
  function makeChipWrapper(over: Partial<ToolCall> = {}) {
    const onFileClick = vi.fn()
    const openDrawer = vi.fn()
    const wrapper = mountToolRow(makeToolCall(over), {}, { onFileClick, openDrawer })
    return { wrapper, onFileClick, openDrawer }
  }

  it('edit 行渲染 chip：文本 = basename、title = 完整路径（完整路径移 title 悬停）', () => {
    const { wrapper } = makeChipWrapper({ toolName: 'edit', input: { path: FILE_PATH } })
    expectFileChip(wrapper)
    // 完整路径不再以摘要形态出现在 header（移 title）
    const header = wrapper.find('[data-testid="tool-block-header"]')
    expect(header.text()).not.toContain(FILE_PATH)
  })

  it('write 行同样渲染 chip（主参数 path；file_path 死分支已删——pi 1.0.0 edit/write 主参数是 path）', () => {
    const { wrapper } = makeChipWrapper({ toolName: 'write', input: { path: FILE_PATH } })
    expectFileChip(wrapper)
  })

  it('edit 行 diffStat 有值：统计段渲染 +N −N（diff 数据层供给，登记 docs/todo 修复）', () => {
    const { wrapper } = makeChipWrapper({ toolName: 'edit', input: { path: FILE_PATH }, diffStat: { additions: 2, deletions: 1 } })
    const stat = wrapper.find(DIFFSTAT_SEL)
    expect(stat.exists()).toBe(true)
    expect(stat.text()).toBe('+2 −1')
    // 统计段在 chip 内（basename 之后同容器），dim 灰阶（与行尾耗时槽同档）
    expect(wrapper.find(CHIP_SEL).text()).toContain('+2 −1')
    expect(stat.classes()).toContain('text-neutral-dim')
  })

  it('diffStat 缺省（write 工具 details 恒 undefined / 历史会话）不渲染统计段，形态回退现状', () => {
    const { wrapper } = makeChipWrapper({ toolName: 'write', input: { path: FILE_PATH } })
    expect(wrapper.find(DIFFSTAT_SEL).exists()).toBe(false)
    expect(wrapper.find(CHIP_SEL).text()).toBe('app.ts')
  })

  it('chip 点击：@click.stop 不触发行展开 + onFileClick/openDrawer 双通道（UserBubble badge 同语义）', async () => {
    const { wrapper, onFileClick, openDrawer } = makeChipWrapper({ toolName: 'edit', input: { path: FILE_PATH } })
    await wrapper.find(CHIP_SEL).trigger('click')
    // 双通道：selectFile（选中态落位 + 注入 detail tab 实例）+ openDrawer（切 detail tab + 开抽屉）
    expect(onFileClick).toHaveBeenCalledWith(FILE_PATH)
    expect(openDrawer).toHaveBeenCalledWith('detail', { filePath: FILE_PATH })
    // 行未展开（stop 拦截 header 的 toggleTool；.tool-result = 展开输出区锚点）
    expect(wrapper.find('.tool-result').exists()).toBe(false)
  })

  it('chip 键盘 enter/space 触发同样双通道（role=button 键盘可达）', async () => {
    const { wrapper, onFileClick, openDrawer } = makeChipWrapper({ toolName: 'write', input: { path: FILE_PATH } })
    const chip = wrapper.find(CHIP_SEL)
    expect(chip.attributes('role')).toBe('button')
    await chip.trigger('keydown.enter')
    expect(onFileClick).toHaveBeenCalledTimes(1)
    await chip.trigger('keydown.space')
    expect(onFileClick).toHaveBeenCalledTimes(2)
    expect(openDrawer).toHaveBeenCalledTimes(2)
  })

  it('超长 basename CSS ellipsis：chip 容器 truncate + 320px 上限（MF-1-24 demo .fchip 形态），内层 fchip-roll 为 hover 滚动载体（inline-block + nowrap）', () => {
    const { wrapper } = makeChipWrapper({ toolName: 'edit', input: { path: '/a/very-long-basename-that-should-truncate.ts' } })
    const chip = wrapper.find(CHIP_SEL)
    // 容器承载截断（ellipsis）与 320px 上限（demo workbench.css .fchip max-width:320px）
    expect(chip.classes()).toContain('min-w-0')
    expect(chip.classes()).toContain('truncate')
    expect(chip.classes()).toContain('max-w-[320px]')
    // 内层双 span 轻方案：fchip-roll（hover 滚到文末停，动画在 ToolRow.vue scoped）
    const name = chip.find('span')
    expect(name.classes()).toContain('fchip-roll')
    expect(name.classes()).toContain('inline-block')
    expect(name.classes()).toContain('whitespace-nowrap')
  })

  it('read 行不渲染 chip，保持 shortenForHeader 摘要形态（其他工具行不变）', () => {
    const wrapper = mountToolRow(makeToolCall({ toolName: 'read', input: { path: FILE_PATH } }))
    expect(wrapper.find(CHIP_SEL).exists()).toBe(false)
    // 摘要形态（M3b demo 复刻：去「· 」前缀，demo .tool .cmd 为裸命令文本）：shortenForHeader 缩短路径
    const header = wrapper.find('[data-testid="tool-block-header"]')
    expect(header.text()).toContain('…/src/app.ts')
  })

  it('bash 行不渲染 chip（bash/其他工具行不变）', () => {
    const wrapper = mountToolRow(makeToolCall({ toolName: 'bash', input: { command: 'pnpm build' } }))
    expect(wrapper.find(CHIP_SEL).exists()).toBe(false)
  })
})

/* ── 工具行收起态摘要（tool-flow-summary 用户裁决）：details.summary 优先 + argPath 回落 ──
 * 优先级：details.summary（extension 自报一行摘要，约定见 docs/extensions/extension-conventions.md）
 * > argPath 参数派生 > 仅工具名。
 * argPath 识别集 = command/path/pattern/query/code（file_path/tasks 死分支已删）。 */
describe('ToolRow 收起态摘要: details.summary 优先 + argPath 回落', () => {
  const SUMMARY_SEL = '[data-testid="tool-details-summary"]'

  it('details.summary 存在 → header 显示摘要文本（用户可见 DOM 断言），样式同款 mono dim', () => {
    const wrapper = mountToolRow(makeToolCall({
      toolName: 'todo',
      input: { action: 'add', texts: ['a', 'b'] },
      details: { summary: 'Added 2 todos (#1-#2)' },
    }))
    const summary = wrapper.find(SUMMARY_SEL)
    expect(summary.exists()).toBe(true)
    expect(summary.text()).toBe('Added 2 todos (#1-#2)')
    // 与 argPath 摘要同款：mono 字族 + dim 灰阶（M3b demo .tool .cmd 档）
    expect(summary.classes()).toContain('font-mono')
    expect(summary.classes()).toContain('text-neutral-dim')
  })

  it('details.summary 存在且 argPath 可派生 → summary 优先（优先级：自报摘要 > 参数派生）', () => {
    const wrapper = mountToolRow(makeToolCall({
      toolName: 'read',
      input: { path: '/tmp/foo.txt' },
      details: { summary: 'Read 120 lines' },
    }))
    expect(wrapper.find(SUMMARY_SEL).text()).toBe('Read 120 lines')
    expect(wrapper.find(SUMMARY_SEL).exists()).toBe(true)
    expect(wrapper.find('[data-testid="tool-block-header"]').text()).not.toContain('/tmp/foo.txt')
  })

  it('details.summary 缺失 → 无 summary testid，回落 argPath 摘要（既有行为不回归）', () => {
    const wrapper = mountToolRow(makeToolCall({ toolName: 'grep', input: { pattern: 'foo' } }))
    expect(wrapper.find(SUMMARY_SEL).exists()).toBe(false)
    expect(wrapper.find('[data-testid="tool-block-header"]').text()).toContain('foo')
  })

  it('details.summary 非字符串（脏 details）→ typeof 守卫不显示，回落 argPath', () => {
    const wrapper = mountToolRow(makeToolCall({
      toolName: 'grep',
      input: { pattern: 'foo' },
      details: { summary: 42 },
    }))
    expect(wrapper.find(SUMMARY_SEL).exists()).toBe(false)
    expect(wrapper.find('[data-testid="tool-block-header"]').text()).toContain('foo')
  })

  it('details 缺失（bash/read 等内置工具常态）→ 既有 argPath 摘要行为不变', () => {
    const wrapper = mountToolRow(makeToolCall({ toolName: 'bash', input: { command: 'pnpm build' } }))
    expect(wrapper.find(SUMMARY_SEL).exists()).toBe(false)
    expect(wrapper.find('[data-testid="tool-block-header"]').text()).toContain('pnpm build')
  })

  it('两者皆无 → header 只显示工具名', () => {
    const wrapper = mountToolRow(makeToolCall({ toolName: 'somecustom', input: {} }))
    const header = wrapper.find('[data-testid="tool-block-header"]')
    expect(header.text()).toContain('somecustom')
    expect(wrapper.find(SUMMARY_SEL).exists()).toBe(false)
    // 无 argPath 摘要 span（识别集外工具 header 仅工具名 + 行尾时刻槽）
    expect(header.text()).not.toContain('undefined')
  })

  it('input.query（tool_search）→ header 显示 query 值', () => {
    const wrapper = mountToolRow(makeToolCall({ toolName: 'tool_search', input: { query: 'workflow resume' } }))
    expect(wrapper.find(SUMMARY_SEL).exists()).toBe(false)
    expect(wrapper.find('[data-testid="tool-block-header"]').text()).toContain('workflow resume')
  })

  it('input.code（codemode）→ header 显示 code 值', () => {
    const wrapper = mountToolRow(makeToolCall({ toolName: 'codemode', input: { code: 'await agent("w")' } }))
    expect(wrapper.find(SUMMARY_SEL).exists()).toBe(false)
    expect(wrapper.find('[data-testid="tool-block-header"]').text()).toContain('await agent("w")')
  })
})

/* ── error-visibility M3：thinking 可收起 + 完成态回落（TC1-3）──
 * - T1: thinkingExpanded 去 props.working 短路（working 默认展开改由 collapsed 初值承担）
 *   ——working 挂载 collapsed 初值 false（展开）、非 working 挂载 true（收起，G3 骨架）
 * - T2: 删禁 toggle（working 中也可手动收起/展开）；watch working true→false 回落收起
 * - CQ1: 手动操作过（userToggled）→ working→false 不回落（显式意图优先） */
const THINK_HEADER_SEL = '.group\\/think'
const THINK_EXPANDED_SEL = '.group\\/result'

describe('error-visibility M3: thinking 可收起 + 完成态回落（TC1-3）', () => {
  function mountThinking(over: Record<string, unknown> = {}) {
    // [chat-flow-process-aggregate U3] Block 壳退役 → ThinkingRow 直挂（组件本体保留）
    return mount(ThinkingRow, {
      // collapsed 显式传 undefined（Vue Boolean prop 键缺失时缺省 false，会吃掉 `?? true` 的
      // fallback 导致误展开；显式 undefined 才等价「未提供」，`?? true` 正常生效）
      props: { content: 'deep reasoning content', thinkingId: 't-1', collapsed: undefined, ...over },
      global: {
        provide: mockChatProvide(), // 行组件 inject 壳依赖（密度档），直接 mount 必须注入
        stubs: { MarkdownRenderer: MdStub },
      },
    })
  }

  it('TC1: working=true 挂载默认折叠（60 字符预览；streaming-trace-window 验收修正：收编理念要求 thinking 折叠减体积）', () => {
    const wrapper = mountThinking({ working: true })
    // 展开内容区不渲染（折叠态，60 字符预览）
    expect(wrapper.find(THINK_EXPANDED_SEL).exists()).toBe(false)
  })

  it('TC2: 非 working 挂载默认收起（1 行摘要），点击可展开', async () => {
    const wrapper = mountThinking({})
    // 默认收起：展开内容区不渲染
    expect(wrapper.find(THINK_EXPANDED_SEL).exists()).toBe(false)
    // 点击 header 展开（toggle 对非 working 可用）
    await wrapper.find(THINK_HEADER_SEL).trigger('click')
    expect(wrapper.find(THINK_EXPANDED_SEL).exists()).toBe(true)
  })

  it('TC3: working 态折叠；手动展开后保持（用户意图优先，不因 working 变化回落）', async () => {
    // 场景 A：working=true 挂载默认折叠，working→false 仍折叠（默认折叠态不因 working 变化）
    const autoWrapper = mountThinking({ working: true })
    expect(autoWrapper.find(THINK_EXPANDED_SEL).exists()).toBe(false)
    // VTU setProps 的 $props 类型解析为 attrs-only（行组件自定义 props 不可见——
    // ThinkingRow 直挂；cast 仅为满足 tsc，同 search-modal.test.ts:86 模式）
    await autoWrapper.setProps({ working: false } as never)
    expect(autoWrapper.find(THINK_EXPANDED_SEL).exists()).toBe(false)

    // 场景 B：手动展开 → working→false 保持展开（用户意图优先）
    const manualWrapper = mountThinking({ working: true })
    await manualWrapper.find(THINK_HEADER_SEL).trigger('click') // 手动展开
    expect(manualWrapper.find(THINK_EXPANDED_SEL).exists()).toBe(true)
    await manualWrapper.setProps({ working: false } as never)
    // 保持用户意图不回滚
    expect(manualWrapper.find(THINK_EXPANDED_SEL).exists()).toBe(true)
  })
})

/* ── JSON output 格式化：cw 命令等结构化输出的可读性 ──
 * 背景：subagent（cw 递归编排）常用 bash 执行 `cw ...` 命令，stdout 是 JSON
 * （cw execute/design/review 等结构化输出）。原样 whitespace-pre-wrap 渲染时
 * 单行压缩 JSON 不可读，展开工具卡片看到一整坨。修复：检测到合法 JSON 时
 * 用 <pre> 缩进格式化 + 限高滚动；非 JSON（普通命令输出/文本）回退原样 span。
 * 通用：非 bash 工具的 JSON output 同样适用（不绑定 cw）。 */
describe('Block tool output: JSON 格式化（cw 等命令的结构化输出）', () => {
  it('JSON 对象 output 渲染为 <pre> 格式化缩进（非原样压缩单行）', async () => {
    const wrapper = mountToolRow(makeToolCall({
      toolName: 'bash',
      input: { command: 'cw execute feat-x' },
      output: '{"status":"ok","nextAction":"design","unitId":"feat-x"}',
    }))
    await wrapper.find('[data-testid="tool-block-header"]').trigger('click')
    const pre = wrapper.find('.tool-result pre')
    expect(pre.exists()).toBe(true)
    // 格式化后键值间有空格、换行缩进（原样压缩单行无换行）
    expect(pre.text()).toContain('"status": "ok"')
    expect(pre.text()).toContain('\n')
  })

  it('JSON 数组 output 同样格式化', async () => {
    const wrapper = mountToolRow(makeToolCall({
      toolName: 'bash',
      output: '[{"id":1,"name":"a"},{"id":2,"name":"b"}]',
    }))
    await wrapper.find('[data-testid="tool-block-header"]').trigger('click')
    const pre = wrapper.find('.tool-result pre')
    expect(pre.exists()).toBe(true)
    expect(pre.text()).toContain('"id": 1')
  })

  it('非 JSON output（普通命令文本）回退原样 span，无 <pre>', async () => {
    const wrapper = mountToolRow(makeToolCall({
      toolName: 'bash',
      input: { command: 'ls -la' },
      output: 'total 0\ndrwxr-xr-x  3 user staff  96',
    }))
    await wrapper.find('[data-testid="tool-block-header"]').trigger('click')
    expect(wrapper.find('.tool-result pre').exists()).toBe(false)
    expect(wrapper.find('.tool-result').text()).toContain('total 0')
  })

  it('首字符为 { 但非法 JSON 回退原样（不误判）', async () => {
    const wrapper = mountToolRow(makeToolCall({
      toolName: 'bash',
      output: '{ not valid json at all',
    }))
    await wrapper.find('[data-testid="tool-block-header"]').trigger('click')
    expect(wrapper.find('.tool-result pre').exists()).toBe(false)
    expect(wrapper.find('.tool-result').text()).toContain('{ not valid json')
  })

  it('空 output 不触发 JSON 渲染（无 <pre>，无异常）', async () => {
    const wrapper = mountToolRow(makeToolCall({ toolName: 'bash', output: '' }))
    await wrapper.find('[data-testid="tool-block-header"]').trigger('click')
    expect(wrapper.find('.tool-result pre').exists()).toBe(false)
  })

  it('非 bash 工具的 JSON output 同样格式化（通用，不限于 bash）', async () => {
    const wrapper = mountToolRow(makeToolCall({
      toolName: 'cw_planning',
      output: '{"layer":"wave","status":"created","waves":3}',
    }))
    await wrapper.find('[data-testid="tool-block-header"]').trigger('click')
    const pre = wrapper.find('.tool-result pre')
    expect(pre.exists()).toBe(true)
    expect(pre.text()).toContain('"layer": "wave"')
  })
})

/* ── W4 流式 block 双轴尾部追踪：U8-U10 ──
 * thinking/tool 折叠头在 streaming 态渲染尾部行窗口 + useTailScroll 双轴追踪。 */

// U8: thinking 双态——working 态显示 content 末行文本，非 working 显示头部 60 字符摘要
describe('W4 tail-scroll: thinking 双态（U8）', () => {
  function mountThinkingWithContent(over: Record<string, unknown> = {}) {
    // 200+ 字符多行 content，确保尾行与头部 60 字符不同
    const content = 'first line of thinking\n'.repeat(5) + 'important final conclusion here'
    return mount(ThinkingRow, {
      props: { content, thinkingId: 't-tail', collapsed: undefined, ...over },
      global: {
        provide: mockChatProvide(), // 行组件 inject 壳依赖（密度档），直接 mount 必须注入
        stubs: { MarkdownRenderer: MdStub },
      },
    })
  }

  it('working=true 折叠预览含 content 末行文本（tailLines 尾部窗口）', async () => {
    const wrapper = mountThinkingWithContent({ working: true })
    await nextTick()
    // 尾部行窗口应包含最后一行文本
    expect(wrapper.text()).toContain('important final conclusion here')
  })

  it('working=false 折叠预览含头部 60 字符摘要（previewText）', () => {
    const wrapper = mountThinkingWithContent({ working: false })
    // previewText 截取头部 60 字符 + 省略号
    const text = wrapper.text()
    expect(text).toContain('first line of thinking')
    expect(text).toContain('…')
  })

  it('两态容器 offsetHeight 相等（行高恒定，virtua 虚拟列表高度断言依赖此）', async () => {
    const wrapper = mountThinkingWithContent({ working: true })
    await nextTick()
    // jsdom 下 offsetHeight 为 0，但 DOM 结构应稳定（min-h-[1.5rem] 在父容器）
    const minHeightEl = wrapper.find('.min-h-\\[1\.5rem\\]')
    // Tailwind 类含方括号，选择器需转义；若未找到用备选方案
    const thinkHeader = minHeightEl.exists() ? minHeightEl : wrapper.find('.trace-think .flex.items-baseline')
    expect(thinkHeader.exists()).toBe(true)
    // 切换 working 态后 DOM 结构不变
    await wrapper.setProps({ working: false } as never)
    const thinkHeaderAfter = minHeightEl.exists() ? minHeightEl : wrapper.find('.trace-think .flex.items-baseline')
    expect(thinkHeaderAfter.exists()).toBe(true)
  })

  it('working 态尾行视口锁单行高度 + 横向钉右结构（2026-08 抖动修复形态检查）', async () => {
    const wrapper = mountThinkingWithContent({ working: true })
    await nextTick()
    // h-[1lh]：视口高度 = 1 行行高（CSS lh 单位），缺失即回归「多行内容撑高视口」抖动
    const viewport = wrapper.find('.h-\\[1lh\\]')
    expect(viewport.exists()).toBe(true)
    // 横向钉右 = justify-end + overflow-hidden（纯 CSS，无 scrollLeft 时序）；行容器右对齐
    expect(viewport.classes()).toContain('justify-end')
    expect(viewport.classes()).toContain('overflow-hidden')
    // leading-normal（无单位系数）必需：normal 行高下行盒高度随内容 fallback 字体变
    //（实测 system-ui 16px / PingFang 18px / emoji 21px——CJK 行被裁 2-5px）
    expect(viewport.classes()).toContain('leading-normal')
    const scroller = viewport.find('.flex-col')
    expect(scroller.exists()).toBe(true)
    expect(scroller.classes()).toContain('items-end')
    // self-start：脱离 flex cross 轴默认 stretch（否则滚动容器被拉到视口高度，
    // translateY(-50%) 变半行而非一行——sliding 新行错位，无头浏览器实测确认）
    expect(scroller.classes()).toContain('self-start')
    // mr-auto：短行左贴 label（恢复旧行为）、长行溢出时被 justify-end 钉右
    expect(scroller.classes()).toContain('mr-auto')
  })
})

// U9: tool 双态——running 态显示尾行文本（2026-10-17 方案 A 后仅非 bash 工具），completed 态显示 shortenForHeader
// rAF mock setup for U9-U10
const ANSI_OUTPUT_RAW = '\x1b[32m✓ success\x1b[0m\n\x1b[1;34m── build output ──\x1b[0m\nfinal line of output'
const ANSI_OUTPUT_CLEAN = '✓ success\n── build output ──\nfinal line of output'
const rafQueue: FrameRequestCallback[] = []
const originalRAF = globalThis.requestAnimationFrame
const originalCAF = globalThis.cancelAnimationFrame
beforeEach(() => {
  rafQueue.length = 0
  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
    rafQueue.push(cb)
    return rafQueue.length
  }) as typeof requestAnimationFrame
  globalThis.cancelAnimationFrame = (() => {}) as typeof cancelAnimationFrame
})
afterEach(() => {
  globalThis.requestAnimationFrame = originalRAF
  globalThis.cancelAnimationFrame = originalCAF
})

async function flushRaf(): Promise<void> {
  const cbs = [...rafQueue]
  rafQueue.length = 0
  for (const cb of cbs) cb(0)
  await nextTick()
}

describe('W4 tail-scroll: tool 双态（U9）', () => {
  it('非 bash running + 有 output → 尾行视口保留（方案 A 只豁免 bash），折叠头含尾行 + 扫光', async () => {
    const wrapper = mountToolRow(makeToolCall({
      toolName: 'read',
      input: { path: '/tmp/foo.txt' },
      status: 'running',
      output: ANSI_OUTPUT_CLEAN,
    }))
    await nextTick()
    await flushRaf()
    const header = wrapper.find('[data-testid="tool-block-header"]')
    // 尾行视口渲染且含最后一行（非 bash 保持既有尾行形态）
    expect(header.find('.h-\\[1lh\\]').exists()).toBe(true)
    expect(header.text()).toContain('final line of output')
    // 非 bash running 扫光现状保持：视口内层挂 text-sweep
    expect(header.find('.text-sweep').exists()).toBe(true)
  })

  it('status=completed → 折叠头回落 shortenForHeader 形态', async () => {
    const wrapper = mountToolRow(makeToolCall({
      toolName: 'bash',
      input: { command: 'pnpm build' },
      status: 'completed',
      outputRaw: ANSI_OUTPUT_RAW,
      output: ANSI_OUTPUT_CLEAN,
    }))
    await nextTick()
    const header = wrapper.find('[data-testid="tool-block-header"]')
    // completed 态回落 shortenForHeader，显示缩短后的 argPath
    expect(header.text()).toContain('pnpm build')
    // 不应显示末行文本
    expect(header.text()).not.toContain('final line of output')
  })

  it('展开态 + copyContent 仍全量（tailLines 不影响展开内容）', async () => {
    const wrapper = mountToolRow(makeToolCall({
      toolName: 'bash',
      input: { command: 'pnpm build' },
      status: 'running',
      outputRaw: ANSI_OUTPUT_RAW,
      output: ANSI_OUTPUT_CLEAN,
    }))
    // 点击展开
    await wrapper.find('[data-testid="tool-block-header"]').trigger('click')
    // 展开内容区应有完整 output
    expect(wrapper.find('.tool-result').exists()).toBe(true)
  })
})

// U10: 无输出 tool——running 但无 outputRaw/displayContent → 折叠头保持 argPath
describe('W4 tail-scroll: 无输出 tool（U10）', () => {
  it('running + 无 outputRaw/displayContent → 折叠头含 argPath 原文（非 bash 摘要扫光现状保持）', async () => {
    const wrapper = mountToolRow(makeToolCall({
      toolName: 'read',
      input: { path: '/tmp/foo.txt' },
      status: 'running',
      // 无 output、无 outputRaw
    }))
    await nextTick()
    const header = wrapper.find('[data-testid="tool-block-header"]')
    // 无流式输出 → 回落 shortenForHeader(argPath)
    expect(header.text()).toContain('/tmp/foo.txt')
    // 非 bash running 摘要扫光保持现状（text-sweep 挂摘要 span）
    expect(header.find('.text-sweep').exists()).toBe(true)
  })
})

/* ── bash-running-stream-output（U3）：bash 展开恒渲染容器 + 输出区内容检查 ──
 * D2: bash 展开容器恒渲染（含命令块），空输出不再「header 摘要消失 + 内容空白」假展开
 *（原 D3 尾行取数回退随 2026-10-17 方案 A 移除：bash running 不再进尾行视口） */
describe('bash-running-stream-output: bash 展开容器与输出检查（U3）', () => {
  async function expand(wrapper: ReturnType<typeof mountToolRow>) {
    await wrapper.find('[data-testid="tool-block-header"]').trigger('click')
  }

  it('running + 有流式输出：展开渲染命令块（argPath）+ 输出文本', async () => {
    const wrapper = mountToolRow(makeToolCall({
      toolName: 'bash',
      input: { command: 'for i in 1 2 3; do echo step-$i; done' },
      status: 'running',
      output: 'step-1\nstep-2',
    }))
    await expand(wrapper)
    // 命令块可见（bg-input 容器内 argPath 文本）
    expect(wrapper.find('.bg-bg-input').text()).toContain('for i in 1 2 3')
    // 输出文本可见（displayContent 纯文本回退路径）
    expect(wrapper.find('.tool-result').text()).toContain('step-1')
    expect(wrapper.find('.tool-result').text()).toContain('step-2')
  })

  it('running + 空输出：展开仅渲染命令块，无输出 div（无空白假展开）', async () => {
    const wrapper = mountToolRow(makeToolCall({
      toolName: 'bash',
      input: { command: 'sleep 20' },
      status: 'running',
      output: '',
    }))
    await expand(wrapper)
    // 命令块存在（header 摘要 invisible 但命令在下方显示）
    expect(wrapper.find('.bg-bg-input').text()).toContain('sleep 20')
    // 输出文本区不渲染（内容检查生效）
    expect(wrapper.find('.tool-result').exists()).toBe(false)
  })

  it('completed + 空输出：展开同样仅渲染命令块（失败模式 C）', async () => {
    const wrapper = mountToolRow(makeToolCall({
      toolName: 'bash',
      input: { command: 'cd /tmp' },
      status: 'completed',
      output: '',
    }))
    await expand(wrapper)
    expect(wrapper.find('.bg-bg-input').text()).toContain('cd /tmp')
    expect(wrapper.find('.tool-result').exists()).toBe(false)
  })

  it('completed + output undefined：展开同样仅命令块（缺省 output 同检查）', async () => {
    const wrapper = mountToolRow(makeToolCall({
      toolName: 'bash',
      input: { command: 'pwd' },
      status: 'completed',
      output: undefined,
    }))
    await expand(wrapper)
    expect(wrapper.find('.bg-bg-input').text()).toContain('pwd')
    expect(wrapper.find('.tool-result').exists()).toBe(false)
  })

  it('非 bash 工具 running 且无 output：展开行为不变（v-if 不满足不渲染）', async () => {
    const wrapper = mountToolRow(makeToolCall({
      toolName: 'read',
      input: { path: '/tmp/foo.txt' },
      status: 'running',
      // 无 output、无 outputRaw、无 guiComponent
    }))
    await expand(wrapper)
    // 展开区不渲染（isBashTool 分支不命中非 bash 工具）
    expect(wrapper.find('.tool-result').exists()).toBe(false)
    expect(wrapper.find('.group\\/content').exists()).toBe(false)
  })
})

/* ── bash running 行形态（2026-10-17 方案 A 裁决）：执行中命令字符串常显 ──
 * bash 行 running 不再被「输出尾行视口」顶替 header，也不走呼吸弧动效图标：
 * header = 完成态同款静态展开箭头（tool-cmd）+「bash」工具名扫光（base=mid 档）
 * + 命令字符串（不扫光）；进度看展开区输出。非 bash 工具行一切保持现状。 */
describe('bash running 行形态（方案 A：命令常显 + 工具名扫光，2026-10-17 裁决）', () => {
  const CMD = 'pnpm build'
  function mountRunningBash(over: Partial<ToolCall> = {}) {
    return mountToolRow(makeToolCall({ toolName: 'bash', input: { command: CMD }, status: 'running', ...over }))
  }

  it('header 命令字符串用户可见（不被尾行视口顶替）；尾行视口不渲染、尾行文本不出现', () => {
    const wrapper = mountRunningBash({ output: ANSI_OUTPUT_CLEAN, outputRaw: ANSI_OUTPUT_RAW })
    const header = wrapper.find('[data-testid="tool-block-header"]')
    // 用户可见 DOM 断言：命令字符串在 header 文本中
    expect(header.text()).toContain(CMD)
    // 尾行视口（bash 豁免）与尾行文本均不出现
    expect(header.find('.h-\\[1lh\\]').exists()).toBe(false)
    expect(header.text()).not.toContain('final line of output')
  })

  it('header 图标 = 完成态同款静态展开箭头（tool-cmd），非 RunningBlockIcon 动效款', () => {
    const runningHeader = mountRunningBash().find('[data-testid="tool-block-header"]')
    // running 不再渲染动效图标（bash 豁免 RunningBlockIcon）
    expect(runningHeader.find('[data-running-icon]').exists()).toBe(false)
    // 与 completed bash 行 svg 逐字节一致（不绑 lucide path 字面，防上游图标库漂移误报）
    const doneHeader = mountToolRow(makeToolCall({ toolName: 'bash', input: { command: CMD }, status: 'completed' }))
      .find('[data-testid="tool-block-header"]')
    expect(runningHeader.find('svg').exists()).toBe(true)
    expect(runningHeader.find('svg').html()).toBe(doneHeader.find('svg').html())
    // 颜色与完成态同档（headerIconClass 非失败分支 = BLOCK_ICON_CLASS 常态档 dim）
    expect(runningHeader.find('svg').classes()).toContain('text-neutral-dim')
    expect(runningHeader.find('svg').classes()).not.toContain('text-danger')
  })

  it('工具名「bash」span 挂 text-sweep（base=mid 档，与 ThinkingRow label 同款）；命令 span 不扫光', () => {
    const header = mountRunningBash().find('[data-testid="tool-block-header"]')
    const nameSpan = header.findAll('span').find((s) => s.text() === 'bash')
    expect(nameSpan).toBeTruthy()
    expect(nameSpan!.classes()).toContain('text-sweep')
    // base=mid 覆盖走内联 :style 声明——任意属性类挂法编译产物特异性 (0,1,0) 恒被
    // scoped 规则 (0,2,0) 压住（真机 getComputedStyle 实测确证），覆盖必须内联才生效
    expect(nameSpan!.attributes('style')).toContain('--sweep-base')
    expect(nameSpan!.attributes('style')).toContain('var(--neutral-mid)')
    // 命令 span（收起态可见，无 invisible）不带扫光——扫光只扫工具名不扫命令
    const cmdSpan = header.findAll('span').find((s) => s.text() === CMD)
    expect(cmdSpan).toBeTruthy()
    expect(cmdSpan!.classes()).not.toContain('invisible')
    expect(cmdSpan!.classes()).not.toContain('text-sweep')
  })

  it('非 running（completed）bash 行不挂任何 text-sweep（扫光只随 running）', () => {
    const wrapper = mountToolRow(makeToolCall({ toolName: 'bash', input: { command: CMD }, status: 'completed' }))
    expect(wrapper.findAll('.text-sweep').length).toBe(0)
  })
})

/* ── [chat-flow-timestamp U2 + D2 悬停化] Block 行尾时间槽 ──
 * A3 tool 块行尾 `耗时 · 时刻`：完成态耗时 = formatDuration(end - start)（从实现读：
 * formatDuration(2000) = (2000/1000).toFixed(0)+'s' = '2s'，非 '2.0s'）；endTime 缺失只显时刻；
 * running 态耗时 span 染 text-accent（实时跳动）。A4 text/thinking 块行尾只显所属 message 时刻；
 * messageTimestamp 缺失整槽不渲染（数据缺口降级语义，设计 §2.5）。
 * [D2] 三槽（tool/text/thinking）从常驻改悬停按需：DOM 恒在（messageTimestamp 有值时），
 * 可见度由 `opacity-0 + group-hover/<group>:opacity-100 + group-focus-within/<group>:opacity-100`
 * 三件套控制（悬停该行 + 键盘焦点进入该行两翼）。happy-dom 无真实 hover（PR-2 探针结论：
 * 纯 CSS 手法下 DOM 存在性无前后差异），断言形态 = 三件套类名存在性（V2/V3 的形态等价物）。
 * 期望时刻用本地 Date getter 构造（clockOf，与 formatClock 同口径；禁硬编码时区串）。 */
function clockOf(ms: number): string {
  const d = new Date(ms)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

describe('chat-flow-timestamp U2: Block 行尾时间槽（A3/A4 + D2 悬停化）', () => {
  function mountThinkingTimeBlock(over: Record<string, unknown> = {}) {
    // collapsed 显式传 undefined（同 M3 组：键缺失会吃掉 `?? true` 的 fallback）
    return mount(ThinkingRow, {
      props: { content: 'deep reasoning content', thinkingId: 't-time', collapsed: undefined, ...over },
      global: { provide: mockChatProvide(), stubs: { MarkdownRenderer: MdStub } },
    })
  }

  /** V2/V3 断言口径：槽未悬停视觉隐藏（opacity-0），悬停/键盘焦点两翼显现类在场 */
  function expectHoverVisibility(slot: { classes(): string[] }, group: string): void {
    expect(slot.classes()).toContain('opacity-0')
    expect(slot.classes()).toContain(`group-hover/${group}:opacity-100`)
    expect(slot.classes()).toContain(`group-focus-within/${group}:opacity-100`)
  }

  it('A3 tool 块 startTime=1000/endTime=3000 → 槽文本 `2s HH:MM:SS`（耗时 formatDuration(2000) + 时刻 formatClock(1000)；M3b demo 形态无 · 分隔点，行 gap 承担间距）', () => {
    const wrapper = mountToolRow(makeToolCall({ startTime: 1000, endTime: 3000 }))
    // 剥掉全部空白后整串比对：耗时 + 时刻裸相邻（demo .dur/.ts 无分隔点），顺序结构同时锁定
    expectTimeSlotText(wrapper, '[data-testid="tool-time-slot"]', `2s${clockOf(1000)}`)
  })

  it('A3 endTime 缺失 → 槽内只有时刻无耗时（数据缺口降级，设计 §2.5）', () => {
    const wrapper = mountToolRow(makeToolCall({ startTime: 1000, endTime: undefined }))
    expectTimeSlotText(wrapper, '[data-testid="tool-time-slot"]', clockOf(1000))
  })

  it('A3 startTime 缺失（旧形态快照 / 真省略形态）→ 整槽不渲染（行无耗时文本；running 与终态同口径）', () => {
    const running = mountToolRow(makeToolCall({ status: 'running', startTime: undefined, endTime: undefined }))
    expect(running.find('[data-testid="tool-time-slot"]').exists()).toBe(false)
    const completed = mountToolRow(makeToolCall({ startTime: undefined, endTime: 3000 }))
    expect(completed.find('[data-testid="tool-time-slot"]').exists()).toBe(false)
  })

  it('A3 status=running → 耗时 span 恒 text-neutral-dim（M3b demo 形态：.dur 无 accent，accent 只在呼吸弧图标）', () => {
    // endTime 显式剔除：确保断言对象是 running 耗时分支
    const wrapper = mountToolRow(makeToolCall({ status: 'running', startTime: 1000, endTime: undefined }))
    const slot = wrapper.find('[data-testid="tool-time-slot"]')
    expect(slot.exists()).toBe(true)
    // 槽内第一个 span 是耗时 span（toolDuration 非空才渲染）
    const durSpan = slot.find('span')
    expect(durSpan.exists()).toBe(true)
    expect(durSpan.classes()).toContain('text-neutral-dim')
    expect(durSpan.classes()).not.toContain('text-accent')
    expect(durSpan.text()).not.toBe('')
  })

  it('A4 text 块 messageTimestamp=1000 → text-time-slot 文本 = formatClock(1000)（本地时刻）', () => {
    const wrapper = mountTextBlock({ messageTimestamp: 1000 })
    expectTimeSlotText(wrapper, '[data-testid="text-time-slot"]', clockOf(1000))
  })

  it('A4 thinking 块 messageTimestamp=1000 → thinking-time-slot 文本 = formatClock(1000)', () => {
    const wrapper = mountThinkingTimeBlock({ messageTimestamp: 1000 })
    expectTimeSlotText(wrapper, '[data-testid="thinking-time-slot"]', clockOf(1000))
  })

  it('A4 messageTimestamp 缺失 → text/thinking 两槽均不渲染（异常降级整槽隐藏）', () => {
    const textWrapper = mountTextBlock({})
    expect(textWrapper.find('[data-testid="text-time-slot"]').exists()).toBe(false)
    const thinkWrapper = mountThinkingTimeBlock({})
    expect(thinkWrapper.find('[data-testid="thinking-time-slot"]').exists()).toBe(false)
  })

  // ── D2 悬停化形态（V2/V3 的单测等价物；PR-2 探针结论：纯 CSS 手法下断言类名三件套）──

  it('V2: text 块无常驻时刻——text-time-slot 带 opacity-0 + 悬停/键盘两翼显现类（group/text）', () => {
    const wrapper = mountTextBlock({ messageTimestamp: 1000 })
    const slot = wrapper.find('[data-testid="text-time-slot"]')
    expect(slot.exists()).toBe(true)
    expectHoverVisibility(slot, 'text')
    // w-28 固定占位列已随悬停化移除（正文行恢复满宽），改 ml-auto 钉行尾
    expect(slot.classes()).toContain('ml-auto')
    expect(slot.classes()).not.toContain('w-28')
  })

  it('V2: thinking 块无常驻时刻——thinking-time-slot 三件套（group/think 行内已有命名分组容器）', () => {
    const wrapper = mountThinkingTimeBlock({ messageTimestamp: 1000 })
    const slot = wrapper.find('[data-testid="thinking-time-slot"]')
    expect(slot.exists()).toBe(true)
    expectHoverVisibility(slot, 'think')
  })

  it('V2: tool 块耗时常驻显形（M3b demo .dur 无显隐门控），时刻段悬停三件套（demo .ts hover 显形）', () => {
    const wrapper = mountToolRow(makeToolCall({ startTime: 1000, endTime: 3000 }))
    const slot = wrapper.find('[data-testid="tool-time-slot"]')
    expect(slot.exists()).toBe(true)
    const spans = slot.findAll('span')
    // 耗时段常驻（无 opacity 门控）
    expect(spans[0]!.classes()).not.toContain('opacity-0')
    // 时刻段悬停/键盘两翼显现（group/tool）
    expectHoverVisibility(spans[1]!, 'tool')
  })

  it('V3: 三槽 group 容器在 DOM（悬停移开后回落 opacity-0 默认态 = 移开消失的结构前提）', () => {
    // 移开消失 / 不常驻的结构前提 = 显现类挂在 group 伪类上、默认态只有 opacity-0；
    // 本断言锁定三槽默认类集合不含任何恒显 opacity 类（如 opacity-100）
    const textWrapper = mountTextBlock({ messageTimestamp: 1000 })
    const textSlot = textWrapper.find('[data-testid="text-time-slot"]')
    expect(textSlot.classes()).not.toContain('opacity-100')
    const toolWrapper = mountToolRow(makeToolCall({ startTime: 1000, endTime: 3000 }))
    expect(toolWrapper.find('[data-testid="tool-time-slot"]').classes()).not.toContain('opacity-100')
    const thinkWrapper = mountThinkingTimeBlock({ messageTimestamp: 1000 })
    expect(thinkWrapper.find('[data-testid="thinking-time-slot"]').classes()).not.toContain('opacity-100')
  })
})

// ═════════════════════════════════════════════════════════════════
// ui-optimize-unified 决策 8 N6（U14）：thinking 摘要行时长
// 数据源 = ThinkingBlock.startTime/endTime（Turn.vue kindBlockProps 透传）；双有值才渲染
// thinking-duration 槽（持久化重载链路 thinking part 无时间戳 → 缺值维持现状展示 = 设计
// 「推导不出则降级」分支）；形态对齐 tool-time-slot：时长 · 时刻，悬停两翼显现（group/think）。
// i18n mock 为 key-echo 模式（vitest.setup.ts：无占位符 key 追加命名值），断言数值与结构。
// ═════════════════════════════════════════════════════════════════

describe('ui-optimize-unified U14: thinking 行时长（N6）', () => {
  function mountThinkingDurationBlock(over: Record<string, unknown> = {}) {
    // collapsed 显式传 undefined（同 M3/U2 组：键缺失会吃掉 `?? true` 的 fallback）
    return mount(ThinkingRow, {
      props: { content: 'deep reasoning content', thinkingId: 't-dur', collapsed: undefined, messageTimestamp: 5000, ...over },
      global: { provide: mockChatProvide(), stubs: { MarkdownRenderer: MdStub } },
    })
  }

  it('startTime=1000/endTime=3000 → thinking-duration 渲染，文本含 formatDuration(2000)（2s）', () => {
    const wrapper = mountThinkingDurationBlock({ thinkingStart: 1000, thinkingEnd: 3000 })
    const dur = wrapper.find('[data-testid="thinking-duration"]')
    expect(dur.exists()).toBe(true)
    expect(dur.text()).toContain('2s')
  })

  it('endTime 缺失（working 中 / 持久化重载链路）→ 不渲染（缺值维持现状展示）', () => {
    const wrapper = mountThinkingDurationBlock({ thinkingStart: 1000 })
    expect(wrapper.find('[data-testid="thinking-duration"]').exists()).toBe(false)
    // 时刻槽不受影响（两槽检查独立）
    expect(wrapper.find('[data-testid="thinking-time-slot"]').exists()).toBe(true)
  })

  it('startTime 缺失 / end<=start → 不渲染（检查与 useLiveToolDuration 终态分支同构）', () => {
    const noStart = mountThinkingDurationBlock({ thinkingEnd: 3000 })
    expect(noStart.find('[data-testid="thinking-duration"]').exists()).toBe(false)
    const inverted = mountThinkingDurationBlock({ thinkingStart: 3000, thinkingEnd: 1000 })
    expect(inverted.find('[data-testid="thinking-duration"]').exists()).toBe(false)
  })

  it('时长槽常驻显形（M3b demo 复刻：demo 思考行「· 持续了 X 秒」恒显，无悬停门控、无尾缀 ·）+ 时刻槽保留悬停三件套', () => {
    const wrapper = mountThinkingDurationBlock({ thinkingStart: 1000, thinkingEnd: 3000 })
    const dur = wrapper.find('[data-testid="thinking-duration"]')
    expect(dur.classes()).not.toContain('opacity-0')
    expect(dur.classes()).not.toContain('group-hover/think:opacity-100')
    expect(dur.text()).not.toContain('·')
    // 时刻槽（demo .ts）仍为悬停两翼显现
    const slot = wrapper.find('[data-testid="thinking-time-slot"]')
    expect(slot.classes()).toContain('opacity-0')
    expect(slot.classes()).toContain('group-hover/think:opacity-100')
    expect(slot.classes()).toContain('group-focus-within/think:opacity-100')
  })
})

describe('ui-optimize-unified 决策 10 修正: thinking 扫光生命周期（块级，随思考完结熄灭）', () => {
  function mountSweepBlock(over: Record<string, unknown> = {}) {
    return mount(ThinkingRow, {
      props: { content: 'deep reasoning content', thinkingId: 't-sweep', collapsed: undefined, messageTimestamp: 5000, ...over },
      global: { provide: mockChatProvide(), stubs: { MarkdownRenderer: MdStub } },
    })
  }

  it('思考进行中（working + 有 start 无 end）→ 状态词与预览两挂点都挂 text-sweep（整体一起闪）', () => {
    const wrapper = mountSweepBlock({ working: true, thinkingStart: 1000 })
    expect(wrapper.findAll('.text-sweep').length).toBe(2)
  })

  it('思考完结但消息仍在流式（working + start/end 双有值）→ 扫光熄灭（工具行闪时思考行不再闪）', () => {
    const wrapper = mountSweepBlock({ working: true, thinkingStart: 1000, thinkingEnd: 3000 })
    expect(wrapper.findAll('.text-sweep').length).toBe(0)
  })

  it('非 working（历史/完结块）→ 恒不扫', () => {
    const idle = mountSweepBlock()
    expect(idle.findAll('.text-sweep').length).toBe(0)
    const ended = mountSweepBlock({ thinkingStart: 1000, thinkingEnd: 3000 })
    expect(ended.findAll('.text-sweep').length).toBe(0)
  })

  it('重载链路时间戳缺失（start/end 双 undefined）→ 跟随消息级 working 扫（恢复中会话无数据可判，活性优先）', () => {
    const wrapper = mountSweepBlock({ working: true })
    expect(wrapper.findAll('.text-sweep').length).toBe(2)
  })
})

// ═════════════════════════════════════════════════════════════════
// [chat-flow-v2] 过程卡窗口内不设分组标题行：组名键（探索 / 改动 / 执行命令）随消费方退役，
// 零引用的 locale 键由 i18n 反向检查拒收；步数键由过程卡卡头计数消费，键值锁定保留如下。
// runGroupMileFirstEdit 的唯一渲染消费方（RunGroupBlock 里程碑徽标）随退役消失，键已双侧删除；
// 里程碑徽标待上游显式信号落地时随消费方一并恢复。
// ═════════════════════════════════════════════════════════════════

describe('过程卡步数键值锁定（zh / en 双侧登记，卡头计数消费）', () => {
  it('步数文案在 zh / en 两侧都登记（键缺失时生产环境会把 key 原样渲染到界面）', () => {
    expect(zhPanel.message.runGroupSteps).toBe('{count} 步')
    expect(enPanel.message.runGroupSteps).toBe('{count} steps')
  })
})

// ======================================================================
// ← block-icon.test.ts
// ======================================================================

describe('block-icon.ts', () => {
  it('getBlockIcon: running 覆盖一切（无论 toolName/isSubagent/isWorkflow）', () => {
    expect(getBlockIcon('bash', 'running', false, false)).toBe('running')
    expect(getBlockIcon('subagent', 'running', true, false)).toBe('running')
    expect(getBlockIcon('workflow', 'running', false, true)).toBe('running')
  })

  it('getBlockIcon: error 不换形（demo TurnList.vue:86-89：图标名不随失败态变，失败信号由消费方染 danger）', () => {
    expect(getBlockIcon('read', 'error', false, false)).toBe('tool-read')
    expect(getBlockIcon('bash', 'error', false, false)).toBe('tool-cmd')
    expect(getBlockIcon('subagent', 'error', true, false)).toBe('subagent')
    expect(getBlockIcon('workflow', 'error', false, true)).toBe('workflow')
  })

  it('getBlockIcon: isSubagent → subagent（非 running 时）', () => {
    expect(getBlockIcon('subagent', 'completed', true, false)).toBe('subagent')
  })

  it('getBlockIcon: isWorkflow → workflow（非 running/subagent 时）', () => {
    expect(getBlockIcon('workflow', 'completed', false, true)).toBe('workflow')
  })

  it('getBlockIcon: toolName 映射（read→tool-read, bash→tool-cmd, edit/write→tool-edit, grep/find→tool-grep）', () => {
    expect(getBlockIcon('read', 'completed', false, false)).toBe('tool-read')
    expect(getBlockIcon('bash', 'completed', false, false)).toBe('tool-cmd')
    expect(getBlockIcon('edit', 'completed', false, false)).toBe('tool-edit')
    expect(getBlockIcon('write', 'completed', false, false)).toBe('tool-edit')
    expect(getBlockIcon('grep', 'completed', false, false)).toBe('tool-grep')
    expect(getBlockIcon('find', 'completed', false, false)).toBe('tool-grep')
  })

  it('getBlockIcon: 未知 toolName → tool-other', () => {
    expect(getBlockIcon('unknown', 'completed', false, false)).toBe('tool-other')
  })

  it('getBlockIcon: end_not_received 态不触发 failed 分支（非 error，走 toolName 映射）', () => {
    expect(getBlockIcon('read', 'end_not_received', false, false)).toBe('tool-read')
  })

  it('BLOCK_ICON_LUCIDE: 图标映射（subagent=Users, thinking=Lightbulb 等；failed 已删——failed 不换形）', () => {
    expect(BLOCK_ICON_LUCIDE.subagent).toBe(Users)
    expect(BLOCK_ICON_LUCIDE.thinking).toBe(Lightbulb)
    expect(BLOCK_ICON_LUCIDE['tool-read']).toBe(BookOpen)
    expect(BLOCK_ICON_LUCIDE['tool-bash']).toBe(SquareTerminal)
    expect(BLOCK_ICON_LUCIDE['tool-cmd']).toBe(ChevronRight)
    expect(BLOCK_ICON_LUCIDE['tool-edit']).toBe(Pencil)
    expect(BLOCK_ICON_LUCIDE['tool-grep']).toBe(Search)
    expect(BLOCK_ICON_LUCIDE['tool-other']).toBe(SquareFunction)
    expect(BLOCK_ICON_LUCIDE.workflow).toBe(Workflow)
    expect(BLOCK_ICON_LUCIDE.text).toBe(ArrowRight)
    // run 组块不占独立档：组头图标 = 组类型的语义图标（SegmentToolGroup.vue RUN_GROUP_ICON：
    // 探索→tool-read / 改动→tool-edit / 执行命令→tool-bash），组内含 running 成员时
    // 图标位由渲染层 RunningBlockIcon 动效款顶替——档位数恒 11（不含 running；历批新增 =
    // tool-grep 探索档、workflow 统一到 composer Workflow 字形、tool-cmd bash 静态抽象档、
    // tool-web（web_fetch → Globe，2026-11-28 工具详情面板目标行引入））
    expect(Object.keys(BLOCK_ICON_LUCIDE)).toHaveLength(11)
  })

  it('RUNNING_LOADER_SVG: 呼吸弧 loader（浅色轨道整圈 .ld-track + accent 弧段 .ld-arc pathLength=100，r=10）', () => {
    expect(RUNNING_LOADER_SVG).not.toBe('')
    expect(RUNNING_LOADER_SVG).toContain('<svg')
    expect(RUNNING_LOADER_SVG).toContain('circle')
    // 浅色轨道整圈（stroke 16% 透明度）+ 弧段（pathLength=100 归一）。[perf:animation] 2026-11：
    // SVG 内部两条动画均已退役（ld-arc-dash 先删，ld-arc-swing 本轮收尾也删——同在 SVG 元素
    // 上不可合成）；整体旋转由消费方 HTML 容器 animate-loader-spin + translateZ(0) 承担，
    // arc 现为固定相位静态形态。
    expect(RUNNING_LOADER_SVG).toContain('class="ld-track"')
    expect(RUNNING_LOADER_SVG).toContain('opacity="0.16"')
    expect(RUNNING_LOADER_SVG).toContain('class="ld-arc"')
    expect(RUNNING_LOADER_SVG).toContain('pathLength="100"')
    expect(RUNNING_LOADER_SVG).toContain('r="10"')
    expect(RUNNING_LOADER_SVG).toContain('stroke-width="1.7"')
  })
})

// ======================================================================
// ← RunningBlockIcon.test.ts
// ======================================================================

describe('RunningBlockIcon', () => {
  it('kind 直通 data-running-icon 属性（测试/视觉回归锚点）', () => {
    for (const kind of ['thinking', 'tool-read', 'tool-bash', 'tool-edit', 'tool-grep', 'subagent', 'workflow', 'tool-other'] as const) {
      const wrapper = mount(RunningBlockIcon, { props: { kind } })
      expect(wrapper.find('[data-running-icon]').attributes('data-running-icon')).toBe(kind)
    }
  })

  it('thinking = 轨道点（无字形，核 + 双卫星）', () => {
    const wrapper = mount(RunningBlockIcon, { props: { kind: 'thinking' } })
    // 唯一无字形档：思考无实体动作，动效本体 = 轨道点
    expect(wrapper.find('svg').exists()).toBe(false)
    expect(wrapper.find('.rbi-orbit-core').exists()).toBe(true)
    expect(wrapper.findAll('.rbi-orbit-sat')).toHaveLength(2)
  })

  it('tool-read = 字形 + 扫描线（字形保留，动效 = accent 元素）', () => {
    const wrapper = mount(RunningBlockIcon, { props: { kind: 'tool-read' } })
    expect(wrapper.find('svg').exists()).toBe(true)
    expect(wrapper.find('.rbi-scan').exists()).toBe(true)
  })

  it('tool-bash = 字形内光标闪烁元素', () => {
    const wrapper = mount(RunningBlockIcon, { props: { kind: 'tool-bash' } })
    expect(wrapper.find('.rbi-blink').exists()).toBe(true)
  })

  it('tool-edit = 字形 + 描线', () => {
    const wrapper = mount(RunningBlockIcon, { props: { kind: 'tool-edit' } })
    expect(wrapper.find('.rbi-draw').exists()).toBe(true)
  })

  it('tool-grep = 字形 + 透镜扫掠', () => {
    const wrapper = mount(RunningBlockIcon, { props: { kind: 'tool-grep' } })
    expect(wrapper.find('.rbi-lens-sweep').exists()).toBe(true)
  })

  it('subagent = 字形 + 在线脉冲', () => {
    const wrapper = mount(RunningBlockIcon, { props: { kind: 'subagent' } })
    expect(wrapper.find('.rbi-presence').exists()).toBe(true)
  })

  it('workflow = 双节点字形 + 连线行进点（composer Workflow 字形同源）', () => {
    const wrapper = mount(RunningBlockIcon, { props: { kind: 'workflow' } })
    expect(wrapper.find('.rbi-wf-travel').exists()).toBe(true)
    expect(wrapper.findAll('.rbi-node')).toHaveLength(2)
    // 两 rect 节点 + 一条连线 = workflow 图标三件套（非 list-checks）
    expect(wrapper.findAll('rect')).toHaveLength(2)
  })

  it('tool-other = 字形呼吸兜底档', () => {
    const wrapper = mount(RunningBlockIcon, { props: { kind: 'tool-other' } })
    expect(wrapper.find('.rbi-breathe').exists()).toBe(true)
    expect(wrapper.find('svg').exists()).toBe(true)
  })
})

// ======================================================================
// ← DiffView.seq-guard.test.ts（diff 域：异步高亮序号检查 RD-2#2）
//   + diff 域补测（parseDiff / file-type / tool-call-detail-target / DiffView 挂载行为）
//   mobile-v3 P0 枝 3 随 DiffView 自 renderer 迁入。vi.mock 相对路径从 diff/__tests__
//   改写为 chat/__tests__ 视角（与 DiffView 内部 `../markdown` 解析到同一文件，拦截
//   语义不变）；本文件其余节不消费 markdown.ts（chat/index.ts barrel 不导出 markdown
//   渲染链），全量替换 mock 不影响既有节。
// ======================================================================

const mockHighlight = vi.hoisted(() => vi.fn())

vi.mock('../markdown', () => ({
  highlightCode: mockHighlight,
}))

/** 最小 unified diff：1 hunk = hunk 头 + context + 未配对 add（未配对行才会走 shiki 高亮）；
 *  尾部不带 \n（尾部空行会生成第 3 个有 newNo 的 context 行，干扰行号槽计数） */
function patchOf(contextLine: string, addLine: string): string {
  return `@@ -1,2 +1,3 @@\n ${contextLine}\n+${addLine}`
}

afterEach(() => {
  mockHighlight.mockReset()
  mockHighlight.mockImplementation(async (code: string) => `<b>${code}</b>`)
})

// ── DiffView 异步高亮序号检查（原 DiffView.seq-guard.test.ts）──

describe('DiffView — 异步高亮序号检查（RD-2#2）', () => {
  it('patch 切换后旧循环迟到结果不写入（seq 检查），新 patch 内容保持权威', async () => {
    let resolveOld!: (html: string) => void
    mockHighlight.mockImplementation((code: string) => {
      // 旧 patch 首行的高亮挂起（模拟慢 shiki 首调），其余立即返回
      if (code === 'const alpha = 1') {
        return new Promise<string>((resolve) => { resolveOld = resolve })
      }
      return Promise.resolve(`<b>${code}</b>`)
    })
    const wrapper = mount(DiffView, {
      props: { patch: patchOf('const alpha = 1', 'const alpha2 = 2'), path: 'a.ts' },
    })
    await flushPromises()
    // 切到新 patch：新循环全部完成落位
    await wrapper.setProps({ patch: patchOf('const beta = 1', 'const beta2 = 2') })
    await flushPromises()
    expect(wrapper.text()).toContain('const beta = 1')
    // 旧 patch 首行此时才迟到完成 → 必须被序号检查丢弃
    resolveOld('<b>STALE-ALPHA-CONTENT</b>')
    await flushPromises()
    await nextTick()
    expect(wrapper.html()).not.toContain('STALE-ALPHA-CONTENT')
    expect(wrapper.text()).toContain('const beta2 = 2')
    wrapper.unmount()
  })

  it('高亮抛错 → renderFailed 横幅显形 + 内容降级纯文本仍渲染（不静默、不炸渲染帧）', async () => {
    mockHighlight.mockRejectedValue(new Error('shiki down'))
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const wrapper = mount(DiffView, {
      props: { patch: patchOf('const alpha = 1', 'const alpha2 = 2'), path: 'a.ts' },
    })
    await flushPromises()
    expect(wrapper.find('[data-testid="diff-highlight-failed"]').exists()).toBe(true)
    // 降级分支：原始行内容仍以纯文本渲染（+/- 语义色分支不依赖高亮结果）
    expect(wrapper.text()).toContain('const alpha = 1')
    expect(wrapper.text()).toContain('const alpha2 = 2')
    expect(warnSpy).toHaveBeenCalled()
    warnSpy.mockRestore()
    wrapper.unmount()
  })

  it('失败后新 patch 正常高亮：renderFailed 复位（错误态不跨 patch 残留）', async () => {
    mockHighlight.mockRejectedValueOnce(new Error('shiki down'))
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const wrapper = mount(DiffView, {
      props: { patch: patchOf('const alpha = 1', 'const alpha2 = 2'), path: 'a.ts' },
    })
    await flushPromises()
    expect(wrapper.find('[data-testid="diff-highlight-failed"]').exists()).toBe(true)
    await wrapper.setProps({ patch: patchOf('const beta = 1', 'const beta2 = 2') })
    await flushPromises()
    expect(wrapper.find('[data-testid="diff-highlight-failed"]').exists()).toBe(false)
    expect(wrapper.html()).toContain('<b>const beta = 1</b>')
    warnSpy.mockRestore()
    wrapper.unmount()
  })
})

// ── DiffView 挂载行为（FR-5 行号注入 / 空态 / 字符级 segment 渲染）──

describe('DiffView — 行号点击注入与空态（FR-5 / 空 patch）', () => {
  it('newNo 行号点击 emit lineInject（path + newNo）；纯 del 行与 injectable=false 不可点', async () => {
    const wrapper = mount(DiffView, {
      props: { patch: patchOf('const kept = 1', 'const beta = 2'), path: 'src/a.ts' },
    })
    await flushPromises()
    // context（newNo=1）与 add（newNo=2）两行可点击；del 行（本 patch 无）不可点
    const clickable = wrapper.findAll('.cursor-pointer')
    expect(clickable.length).toBe(2)
    await clickable[0].trigger('click')
    expect(wrapper.emitted('lineInject')).toEqual([[{ path: 'src/a.ts', lineNo: 1 }]])
    await clickable[1].trigger('click')
    const emissions = wrapper.emitted('lineInject')
    expect(emissions?.[1]).toEqual([{ path: 'src/a.ts', lineNo: 2 }])
    // data-line 标记 newNo（DetailPane 选区反推行号，FR-4）
    expect(wrapper.find('[data-line="2"]').exists()).toBe(true)
    wrapper.unmount()

    // injectable=false（trace 块复用）：无点击 affordance，newNo 槽为静态 span
    const staticWrapper = mount(DiffView, {
      props: { patch: patchOf('const kept = 1', 'const beta = 2'), path: 'src/a.ts', injectable: false },
    })
    await flushPromises()
    expect(staticWrapper.findAll('.cursor-pointer').length).toBe(0)
    staticWrapper.unmount()

    // 纯 del patch：newNo undefined → 无可点槽（注入 :L<oldNo> 语义错误，指向被删行）
    const delOnly = mount(DiffView, {
      props: { patch: '@@ -1,1 +0,0 @@\n-gone', path: 'src/a.ts' },
    })
    await flushPromises()
    expect(delOnly.findAll('.cursor-pointer').length).toBe(0)
    expect(delOnly.find('[data-line=""]').exists()).toBe(true)
    delOnly.unmount()
  })

  it('无 props.path 时点击防御性不发 emit（onLineClick 兜底分支）', async () => {
    const wrapper = mount(DiffView, {
      props: { patch: patchOf('const kept = 1', 'const beta = 2') },
    })
    await flushPromises()
    const clickable = wrapper.findAll('.cursor-pointer')
    expect(clickable.length).toBeGreaterThan(0)
    await clickable[0].trigger('click')
    expect(wrapper.emitted('lineInject')).toBeUndefined()
    wrapper.unmount()
  })

  it('空 patch → 空态分支（无 diff-view 容器，占位 icon 在场）', () => {
    const wrapper = mount(DiffView, { props: { patch: '' } })
    expect(wrapper.find('.diff-view').exists()).toBe(false)
    expect(wrapper.find('svg').exists()).toBe(true)
    wrapper.unmount()
  })

  it('配对 del/add 行走字符级 segment 渲染（跳过 shiki，强背景色落在变更片段）', async () => {
    // 配对行（del 后紧跟 add）有 segments → highlightCode 不被调用；context 行仍走高亮。
    // 变更须是真替换（双方各有独占字符）——纯插入的 del 行 LCS 全覆盖无 del 段。
    mockHighlight.mockClear()
    const wrapper = mount(DiffView, {
      props: { patch: '@@ -1,3 +1,3 @@\n const kept = 1\n-const alpha = 1\n+const beta = 1', path: 'a.ts' },
    })
    await flushPromises()
    // del 行 del 段 / add 行 add 段含各自独占字符（LCS 回溯切分点不唯一，不锚精确文本：
    // 锚不变式 = 段序列拼接还原整行内容）
    const delSegs = wrapper.findAll('.bg-diff-del-strong')
    const addSegs = wrapper.findAll('.bg-diff-add-strong')
    expect(delSegs.length).toBe(1)
    expect(addSegs.length).toBe(1)
    expect(delSegs[0].text()).toMatch(/^alph/)
    expect(addSegs[0].text()).toMatch(/^bet/)
    expect(delSegs[0].element.parentElement?.textContent).toBe('const alpha = 1')
    expect(addSegs[0].element.parentElement?.textContent).toBe('const beta = 1')
    // 配对行不走 shiki：mock 只收到 context 行一次
    expect(mockHighlight).toHaveBeenCalledTimes(1)
    expect(mockHighlight.mock.calls[0][0]).toBe('const kept = 1')
    wrapper.unmount()
  })
})

// ── parseDiff 纯函数（unified diff 解析）──

describe('parseDiff — hunk/行分类与行号计数', () => {
  it('空 patch 与纯文件头（无 hunk）→ hunks 空（DiffView 渲染空态）', () => {
    expect(parseDiff('')).toEqual({ hunks: [] })
    expect(parseDiff('diff --git a/x.ts b/x.ts\nindex 123..456 100644\n--- a/x.ts\n+++ b/x.ts\n')).toEqual({ hunks: [] })
  })

  it('hunk 头解析 oldStart/newStart；行分类推进计数（context 双计数 / add 仅 newNo / del 仅 oldNo）', () => {
    const patch = '@@ -10,3 +20,3 @@\n context line\n-added line\n kept after add\n'
    const { hunks } = parseDiff(patch)
    expect(hunks.length).toBe(1)
    expect(hunks[0].oldStart).toBe(10)
    expect(hunks[0].newStart).toBe(20)
    const [hunkHead, context, del, kept] = hunks[0].lines
    expect(hunkHead.type).toBe('hunk')
    expect(hunkHead.content).toBe('@@ -10,3 +20,3 @@')
    expect(context).toMatchObject({ type: 'context', oldNo: 10, newNo: 20, content: 'context line' })
    expect(del).toMatchObject({ type: 'del', oldNo: 11, content: 'added line' })
    expect(del.newNo).toBeUndefined()
    expect(kept).toMatchObject({ type: 'context', oldNo: 12, newNo: 21, content: 'kept after add' })
  })

  it('单数 hunk 头（无逗号计数）可解析；空行视作 context（content 补空串，双计数推进）', () => {
    const { hunks } = parseDiff('@@ -1 +1 @@\n ctx\n\n+tail\n')
    expect(hunks[0].oldStart).toBe(1)
    expect(hunks[0].newStart).toBe(1)
    const [, ctx, blank, add] = hunks[0].lines
    expect(ctx).toMatchObject({ type: 'context', oldNo: 1, newNo: 1 })
    expect(blank).toMatchObject({ type: 'context', oldNo: 2, newNo: 2, content: '' })
    expect(add).toMatchObject({ type: 'add', newNo: 3 })
  })

  it('hunk 内无法识别行（\ No newline…）降级 meta 原样保留且不推进计数', () => {
    const { hunks } = parseDiff('@@ -1,2 +1,2 @@\n-kept\n\\ No newline at end of file\n+kept\n')
    const [, del, meta, add] = hunks[0].lines
    expect(meta).toMatchObject({ type: 'meta', content: '\\ No newline at end of file' })
    expect(del).toMatchObject({ type: 'del', oldNo: 1 })
    // meta 不推进计数：del 之后 add 行 newNo 从 hunk 起始计（1），oldNo 停在 2
    expect(add).toMatchObject({ type: 'add', newNo: 1 })
    expect(add.oldNo).toBeUndefined()
  })
})

describe('diffCharsLCS — 字符级 LCS 段', () => {
  it('相同串 → 单 normal 段；空串边界 → 整段 add / del', () => {
    expect(diffCharsLCS('abc', 'abc')).toEqual([{ text: 'abc', kind: 'normal' }])
    expect(diffCharsLCS('', 'new')).toEqual([{ text: 'new', kind: 'add' }])
    expect(diffCharsLCS('gone', '')).toEqual([{ text: 'gone', kind: 'del' }])
  })

  it('单字符替换 → del/add/normal 三段（相邻同类合并）；长行超阈值退化为整行级', () => {
    expect(diffCharsLCS('cat', 'bat')).toEqual([
      { text: 'c', kind: 'del' },
      { text: 'b', kind: 'add' },
      { text: 'at', kind: 'normal' },
    ])
    const a = 'x'.repeat(600)
    const b = 'y'.repeat(600)
    expect(diffCharsLCS(a, b)).toEqual([
      { text: a, kind: 'del' },
      { text: b, kind: 'add' },
    ])
  })
})

describe('computeInlineDiff — del/add 配对写回 segments', () => {
  it('等量配对：del 行视角保留 normal+del 段、add 行视角保留 normal+add 段', () => {
    const hunk: DiffHunk = {
      oldStart: 1,
      newStart: 1,
      lines: [
        { type: 'del', oldNo: 1, content: 'const ab = 1' },
        { type: 'add', newNo: 1, content: 'const ac = 1' },
      ],
    }
    computeInlineDiff(hunk)
    const delLine = hunk.lines[0]
    const addLine = hunk.lines[1]
    expect(delLine.segments?.some((s) => s.kind === 'del' && s.text === 'b')).toBe(true)
    expect(delLine.segments?.some((s) => s.kind === 'add')).toBe(false)
    expect(addLine.segments?.some((s) => s.kind === 'add' && s.text === 'c')).toBe(true)
    expect(addLine.segments?.some((s) => s.kind === 'del')).toBe(false)
  })

  it('多 del 少 add 取较小值配对（多余 del 无 segments）；纯删除不配对', () => {
    const hunk: DiffHunk = {
      oldStart: 1,
      newStart: 1,
      lines: [
        { type: 'del', oldNo: 1, content: 'aaa' },
        { type: 'del', oldNo: 2, content: 'bbb' },
        { type: 'add', newNo: 1, content: 'aac' },
      ],
    }
    computeInlineDiff(hunk)
    expect(hunk.lines[0].segments).toBeDefined()
    expect(hunk.lines[1].segments).toBeUndefined()
    expect(hunk.lines[2].segments).toBeDefined()

    const pureDel: DiffHunk = { oldStart: 1, newStart: 1, lines: [{ type: 'del', oldNo: 1, content: 'x' }] }
    computeInlineDiff(pureDel)
    expect(pureDel.lines[0].segments).toBeUndefined()
  })
})

// ── file-type 纯函数（扩展名 → 渲染类别 / shiki 语言）──

describe('detectFileKind — 扩展名 → FileKind', () => {
  it('markdown / image / code / text 四类映射（大小写归一 + 多段路径 + dotfile）', () => {
    expect(detectFileKind('README.md')).toBe('markdown')
    expect(detectFileKind('notes.markdown')).toBe('markdown')
    expect(detectFileKind('doc.mdx')).toBe('markdown')
    expect(detectFileKind('a/b/logo.PNG')).toBe('image')
    expect(detectFileKind('icon.svg')).toBe('image')
    expect(detectFileKind('photo.jpeg')).toBe('image')
    expect(detectFileKind('deep/dir/app.ts')).toBe('code')
    expect(detectFileKind('comp.vue')).toBe('code')
    expect(detectFileKind('pkg.json')).toBe('code')
    expect(detectFileKind('build.makefile')).toBe('code')
    expect(detectFileKind('no-ext')).toBe('text')
    expect(detectFileKind('Dockerfile')).toBe('text')
    expect(detectFileKind('.eslintrc')).toBe('text')
    expect(detectFileKind('.eslintrc.js')).toBe('code')
    expect(detectFileKind('unknown.rare')).toBe('text')
  })
})

describe('extToLang — 扩展名 → shiki 语言名', () => {
  it('映射命中（含多别名归一）与未覆盖 fallback typescript', () => {
    expect(extToLang('a.ts')).toBe('typescript')
    expect(extToLang('A.MTS')).toBe('typescript')
    expect(extToLang('b.mjs')).toBe('javascript')
    expect(extToLang('c.vue')).toBe('vue')
    expect(extToLang('d.py')).toBe('python')
    expect(extToLang('e.kt')).toBe('java')
    expect(extToLang('f.zsh')).toBe('bash')
    expect(extToLang('g.yml')).toBe('yaml')
    expect(extToLang('h.xml')).toBe('html')
    expect(extToLang('i.scss')).toBe('css')
    expect(extToLang('j.cc')).toBe('cpp')
    expect(extToLang('.dockerfile')).toBe('docker')
    expect(extToLang('no-ext')).toBe('typescript')
    expect(extToLang('README.md')).toBe('typescript')
    expect(extToLang('unknown.rare')).toBe('typescript')
  })
})

// ── tool-call-detail-target 纯函数（目标行 / 参数折叠 / read 行段）──

describe('buildToolCallTarget — 目标行五分支（分支序 = demo）', () => {
  it('command 优先；url 剥 scheme 切 host/rest（根路径 rest=/）', () => {
    expect(buildToolCallTarget({ command: 'ls -la', url: 'https://x.com' }, null)).toEqual({ kind: 'command', text: 'ls -la' })
    const urlFull = buildToolCallTarget({ url: 'https://api.example.com/v1/chat?x=1' }, null)
    expect(urlFull).toMatchObject({ kind: 'url', host: 'api.example.com', rest: '/v1/chat?x=1' })
    const urlRoot = buildToolCallTarget({ url: 'https://example.com' }, null)
    expect(urlRoot).toMatchObject({ kind: 'url', host: 'example.com', rest: '/' })
  })

  it('pattern 分支：带 path 时附 pathTarget（dir/base 拆分），无 path 只显 pattern', () => {
    const withPath = buildToolCallTarget({ pattern: 'pwc', path: 'src/app' }, null)
    expect(withPath?.kind).toBe('pattern')
    const patternTarget = withPath as { kind: 'pattern'; text: string; pathTarget?: { dir: string; base: string } }
    expect(patternTarget.text).toBe('pwc')
    expect(patternTarget.pathTarget?.base).toBe('app')
    expect(patternTarget.pathTarget?.dir).toContain('src')
    expect(buildToolCallTarget({ pattern: 'pwc' }, null)).toEqual({ kind: 'pattern', text: 'pwc', pathTarget: undefined })
  })

  it('path 分支（toolArgFieldText 命中 path）；text 分支（query 摘要 / string input 原样）；无摘要 → null', () => {
    const pathTarget = buildToolCallTarget({ path: 'src/app/main.ts' }, makeToolCall({ input: { path: 'src/app/main.ts' } }))
    expect(pathTarget).toMatchObject({ kind: 'path', base: 'main.ts' })
    expect(buildToolCallTarget({ query: 'router hooks' }, makeToolCall({ input: { query: 'router hooks' } }))).toEqual({ kind: 'text', text: 'router hooks' })
    expect(buildToolCallTarget({}, makeToolCall({ input: 'raw-string' }))).toEqual({ kind: 'text', text: 'raw-string' })
    expect(buildToolCallTarget({}, null)).toBeNull()
    expect(buildToolCallTarget({ custom: 'x' }, makeToolCall({ input: { custom: 'x' } }))).toBeNull()
  })
})

describe('paramKeysOf — 参数折叠键（目标行已承载键不计）', () => {
  it('command / pattern+path / query-code 承载键扣除', () => {
    expect(paramKeysOf({ command: 'ls', timeout: 5 })).toEqual(['timeout'])
    expect(paramKeysOf({ pattern: 'x', path: 'a/b.ts', ignoreCase: true })).toEqual(['ignoreCase'])
    expect(paramKeysOf({ code: 'let x', extra: 1 })).toEqual(['extra'])
    expect(paramKeysOf({ query: 'q' })).toEqual([])
    expect(paramKeysOf({})).toEqual([])
  })
})

describe('stripReadFooter / readRangeMeta — read 输出行段', () => {
  it('三种截断脚注形态剥离（footer 保留返回）；无 footer 仅清尾部换行', () => {
    const showing = stripReadFooter('line1\nline2\n[Showing lines 1-2 of 10 (2 filtered).]\n')
    expect(showing.content).toBe('line1\nline2')
    expect(showing.footer).toBe('[Showing lines 1-2 of 10 (2 filtered).]')
    const more = stripReadFooter('a\n[3 more lines in file. list truncated]')
    expect(more.content).toBe('a')
    expect(more.footer).toContain('more lines in file')
    const exceeds = stripReadFooter('x\n[Line 5 is beyond file end and exceeds max lines]')
    expect(exceeds.content).toBe('x')
    expect(exceeds.footer).toContain('exceeds')
    const plain = stripReadFooter('code\n')
    expect(plain).toEqual({ content: 'code' })
  })

  it('readRangeMeta：offset 缺省 1 / 非法值归 1 / 空内容 undefined', () => {
    expect(readRangeMeta({}, 'a\nb\nc')).toBe('L1–3')
    expect(readRangeMeta({ offset: 10 }, 'a\nb')).toBe('L10–11')
    expect(readRangeMeta({ offset: 0 }, 'a')).toBe('L1–1')
    expect(readRangeMeta({ offset: -3 }, 'a')).toBe('L1–1')
    expect(readRangeMeta({ offset: 'x' }, 'a')).toBe('L1–1')
    expect(readRangeMeta({}, '')).toBeUndefined()
  })
})

// ═════════════════════════════════════════════════════════════════
// [thinking-time-fix PF-card07-5] useLiveToolDuration 缺时间戳注入（design 全称句：
// 「任一在飞块缺时间戳时该块时长省略、不显示 0、不判进行中、不产 NaN」）。
// 行尾耗时的唯一换算点（running 实时 tick / 终态 startTime−endTime）：任何缺值形态
// 都必须返回空串（显示层 v-if 恒省略），不产 NaN、不把缺省当 0。直接驱动 composable
// 本体（不经 ToolRow 编排），证明力不依赖行组件挂载形态。
// ═════════════════════════════════════════════════════════════════

describe('PF-card07-5: useLiveToolDuration 缺时间戳 → 时长省略（空串，不显 0、不产 NaN）', () => {
  function setup(tool: ToolCall, running: boolean) {
    let duration!: ComputedRef<string>
    const toolRef = computed(() => tool)
    const runningRef = ref(running)
    const wrapper = mount(defineComponent({
      setup() {
        duration = useLiveToolDuration(toolRef, computed(() => runningRef.value))
        return () => null
      },
    }))
    return { wrapper, duration, runningRef }
  }

  it('终态缺 startTime（endTime 在场，旧快照 / 重启重载形态）→ 空串', () => {
    const { wrapper, duration } = setup(makeToolCall({ startTime: undefined, endTime: 3000 }), false)
    expect(duration.value).toBe('')
    wrapper.unmount()
  })

  it('终态缺 endTime（startTime 在场）→ 空串', () => {
    const { wrapper, duration } = setup(makeToolCall({ startTime: 1000, endTime: undefined }), false)
    expect(duration.value).toBe('')
    wrapper.unmount()
  })

  it('双缺（缺时间戳块整体）→ 空串，不含 NaN / 0s / 0ms', () => {
    const { wrapper, duration } = setup(makeToolCall({ startTime: undefined, endTime: undefined }), false)
    expect(duration.value).toBe('')
    expect(duration.value).not.toMatch(/NaN|0s|0ms/)
    wrapper.unmount()
  })

  it('running 缺 startTime → 空串（实时分支同样不产 NaN）；转终态补齐起止后才出时长（对照臂）', async () => {
    const toolRef = ref<ToolCall>(makeToolCall({ status: 'running', startTime: undefined, endTime: undefined }))
    const runningRef = ref(true)
    let duration!: ComputedRef<string>
    const wrapper = mount(defineComponent({
      setup() {
        duration = useLiveToolDuration(toolRef, computed(() => runningRef.value))
        return () => null
      },
    }))
    expect(duration.value).toBe('')
    // 同一槽位补齐起止（immutable 替换形态）→ 才出时长：证明空串是缺值分支而非 harness 失效
    runningRef.value = false
    toolRef.value = makeToolCall({ status: 'completed', startTime: 1000, endTime: 3000 })
    await nextTick()
    expect(duration.value).toBe('2s')
    wrapper.unmount()
  })

  it('终态 end < start（负耗时）→ 空串（不显示负值文本）', () => {
    const { duration } = setup(makeToolCall({ startTime: 3000, endTime: 1000 }), false)
    expect(duration.value).toBe('')
  })
})
