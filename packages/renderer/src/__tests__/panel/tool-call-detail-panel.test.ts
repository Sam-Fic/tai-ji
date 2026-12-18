/**
 * ToolCallDetailPanel（右抽屉 toolCall tab 内容面板，方案 A 检视器）组件级单测。
 *
 * 覆盖：头行步进（‹ › + 序号 + 边界禁用）/ 身份条（工具名 + 状态点 + 耗时 + 「仍在执行」）/
 * 目标行（命令 ❯ / 路径可点开 detail tab 经 deps.onFileClick）/ 失败提示条 / 结果块渲染通道
 * （write .md → markdown +「渲染/源码」切换；write 非 md → 行号代码块；read .md → markdown；
 * web_fetch → markdown；edit patch → 富渲染；bash → 输出文本）/ 参数折叠 / 选中 id 未命中 → 空态。
 *
 * mock 面：@/stores/chat（按 id 现查 ToolCall 的唯一数据源）与
 * @/composables/panel/useChatViewDeps（真工厂拉全量 store/composable，本面板只消费 onFileClick
 * ——chat-view-deps helper 头注登记的容器级 mock 形态）；core drawer selection 用真模块
 * （bindDrawerSessionId + setToolCallView，测试隔离走 _resetDrawerForTest）。
 * 富渲染子件（MarkdownRenderer/ToolDetailRenderer/ReadFileCode）stub，只断言路由与入参。
 *
 * 运行：cd packages/renderer && TAIJI_TEST_DOMAIN=panel npx vitest run src/__tests__/panel/tool-call-detail-panel.test.ts
 * （本文件登记在 domain-map.json panel 域，默认档被排除）
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { defineComponent, h, ref } from 'vue'
import { mount, flushPromises } from '@vue/test-utils'
import { bindDrawerSessionId, setToolCallView, _resetDrawerForTest } from '@taiji/core/domain/drawer'
import { ChatViewDepsKey } from '@taiji/ui'
import type { ToolCall } from '@taiji/shared'
import ToolCallDetailPanel from '@/components/panel/ToolCallDetailPanel.vue'

// ── chat store mock：getMessages 按 fixture 返回 ──
let messages: Array<{ toolCalls?: ToolCall[] }> = []
vi.mock('@/stores/chat', () => ({
  useChatStore: () => ({ getMessages: (sid: string) => (sid ? messages : []) }),
}))

// ── 壳依赖 mock：面板只消费 onFileClick（路径点击 → detail tab）──
const deps = { onFileClick: vi.fn(), openBrowser: vi.fn(), sessionCwdOf: () => '/tmp/proj' }
vi.mock('@/composables/panel/useChatViewDeps', () => ({
  useChatViewDeps: () => deps,
}))

// ── 富渲染子件 stub（只断言路由与入参，不拉 shiki / markdown 管线）──
const MdStub = defineComponent({
  name: 'MarkdownRenderer',
  props: { content: { type: String, default: '' }, resourceBaseDir: { type: String, default: undefined } },
  setup: (p) => () => h('div', { class: 'stub-md', 'data-content': p.content, 'data-base': p.resourceBaseDir ?? '' }),
})
const RichStub = defineComponent({
  name: 'ToolDetailRenderer',
  props: { tool: { type: Object, required: true } },
  setup: (p) => () => h('div', { class: 'stub-rich', 'data-tool': p.tool.toolName }),
})
const CodeStub = defineComponent({
  name: 'ReadFileCode',
  props: { content: { type: String, default: '' }, path: { type: String, default: '' }, startLine: { type: Number, default: 1 } },
  setup: (p) => () => h('div', { class: 'stub-code', 'data-content': p.content, 'data-path': p.path, 'data-start-line': String(p.startLine) }),
})
const AnsiStub = defineComponent({
  name: 'AnsiText',
  props: { content: { type: String, default: '' } },
  setup: (p) => () => h('div', { class: 'stub-ansi', 'data-content': p.content }),
})

const SESSION = 'sess-tcd'

function tc(over: Partial<ToolCall>): ToolCall {
  return {
    id: 'tc-x', toolName: 'bash', input: { command: 'pnpm test' },
    status: 'completed', startTime: 1000, endTime: 5000,
    ...over,
  }
}

function setFixture(list: Array<{ toolCalls?: ToolCall[] }>): void {
  messages = list
}

async function mountPanel(): Promise<ReturnType<typeof mount>> {
  const wrapper = mount(ToolCallDetailPanel, {
    props: { sessionId: SESSION },
    global: {
      provide: { [ChatViewDepsKey as symbol]: deps },
      stubs: { MarkdownRenderer: MdStub, ToolDetailRenderer: RichStub, ReadFileCode: CodeStub, AnsiText: AnsiStub },
    },
  })
  await flushPromises()
  return wrapper
}

beforeEach(() => {
  bindDrawerSessionId(ref(SESSION))
})
afterEach(() => {
  _resetDrawerForTest()
  document.body.innerHTML = ''
  deps.onFileClick.mockClear()
  deps.openBrowser.mockClear()
})

describe('ToolCallDetailPanel：头行与身份条', () => {
  it('序号 = 选中 id 在兄弟序中的位次；‹ › 步进写回选中态，首尾禁用', async () => {
    setFixture([{ toolCalls: [tc({ id: 'a' }), tc({ id: 'b', toolName: 'read', input: { path: '/tmp/x.md' } }), tc({ id: 'c' })] }])
    setToolCallView('a', ['a', 'b', 'c'])
    const wrapper = await mountPanel()
    const count = () => wrapper.find('[data-testid="tool-call-detail-count"]').text()
    expect(count()).toBe('1 / 3')
    expect(wrapper.find('[data-testid="tool-call-detail-prev"]').attributes('disabled')).toBeDefined()
    expect(wrapper.find('[data-testid="tool-call-detail-next"]').attributes('disabled')).toBeUndefined()

    await wrapper.find('[data-testid="tool-call-detail-next"]').trigger('click')
    expect(count()).toBe('2 / 3')
    // 路径工具：目标行 = 文件名可点 → onFileClick
    await wrapper.find('[data-testid="tool-call-detail-path"]').trigger('click')
    expect(deps.onFileClick).toHaveBeenCalledWith('/tmp/x.md')

    await wrapper.find('[data-testid="tool-call-detail-prev"]').trigger('click')
    await wrapper.find('[data-testid="tool-call-detail-prev"]').trigger('click')
    expect(count()).toBe('1 / 3')
    expect(wrapper.find('[data-testid="tool-call-detail-prev"]').attributes('disabled')).toBeDefined()
  })

  it('初始选中 = 打开方传入 toolCallId（第 2 个示例显示 2 / 3）；末位 › 禁用', async () => {
    setFixture([{ toolCalls: [tc({ id: 'a' }), tc({ id: 'b', toolName: 'edit', input: { path: '/tmp/x.ts' }, details: { patch: '--- a\n+++ b\n@@ -1 +1 @@\n-a\n+b' } }), tc({ id: 'c', toolName: 'read', input: { path: '/tmp/y.ts' }, output: 'body' })] }])
    setToolCallView('b', ['a', 'b', 'c'])
    const wrapper = await mountPanel()
    expect(wrapper.find('[data-testid="tool-call-detail-count"]').text()).toBe('2 / 3')
    expect(wrapper.find('[data-testid="tool-call-detail-meta"]').text()).toContain('edit')
    expect(wrapper.find('[data-testid="tool-call-detail-prev"]').attributes('disabled')).toBeUndefined()
    expect(wrapper.find('[data-testid="tool-call-detail-next"]').attributes('disabled')).toBeUndefined()
    // 末位（第 3 个）：› 边界禁用
    await wrapper.find('[data-testid="tool-call-detail-next"]').trigger('click')
    expect(wrapper.find('[data-testid="tool-call-detail-count"]').text()).toBe('3 / 3')
    expect(wrapper.find('[data-testid="tool-call-detail-next"]').attributes('disabled')).toBeDefined()
    expect(wrapper.find('[data-testid="tool-call-detail-prev"]').attributes('disabled')).toBeUndefined()
  })

  it('phead 骨架对齐：组件头含 ‹ › 步进 + 序号 mono 12 + 复制按钮；身份条图标 16px / 工具名 14px 600', async () => {
    setFixture([{ toolCalls: [tc({ id: 'b', toolName: 'bash', input: { command: 'pnpm test' } })] }])
    setToolCallView('b', ['b'])
    const wrapper = await mountPanel()
    expect(wrapper.find('[data-testid="tool-call-detail-prev"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="tool-call-detail-next"]').exists()).toBe(true)
    const count = wrapper.find('[data-testid="tool-call-detail-count"]')
    expect(count.text()).toBe('1 / 1')
    expect(count.classes()).toContain('font-mono')
    expect(count.classes()).toContain('text-[length:var(--text-2xs)]')
    expect(wrapper.find('[data-testid="tool-call-detail-copy"]').exists()).toBe(true)
    const meta = wrapper.find('[data-testid="tool-call-detail-meta"]')
    const icon = meta.find('svg')
    expect(icon.classes()).toContain('size-[16px]')
    expect(meta.classes().join(' ')).toContain('gap-2')
    const name = meta.findAll('span').find((s) => s.text() === 'bash')
    expect(name?.classes()).toContain('text-[length:var(--text-base)]')
  })

  it('结果块（G14/F27）：diff（edit patch）与文本块均带 hairline 边框 + 圆角 + bg-input 凹槽', async () => {
    setFixture([{ toolCalls: [
      tc({ id: 'e1', toolName: 'edit', input: { path: '/tmp/a.ts' }, details: { patch: '--- a\n+++ b\n@@ -1 +1 @@\n-a\n+b' } }),
      tc({ id: 'b1', toolName: 'bash', input: { command: 'echo hi' }, output: 'hi' }),
    ] }])
    setToolCallView('e1', ['e1', 'b1'])
    const wrapper = await mountPanel()
    const diffBody = wrapper.find('[data-testid="tool-call-detail-body"]')
    expect(diffBody.classes()).toContain('border')
    expect(diffBody.classes()).toContain('border-hairline')
    expect(diffBody.classes()).toContain('rounded-[var(--radius-sm)]')
    expect(diffBody.classes()).toContain('bg-bg-input')

    setToolCallView('b1', ['e1', 'b1'])
    await flushPromises()
    const textBody = wrapper.find('[data-testid="tool-call-detail-body"]')
    expect(textBody.classes()).toContain('border')
    expect(textBody.classes()).toContain('border-hairline')
    expect(textBody.classes()).toContain('rounded-[var(--radius-sm)]')
    expect(textBody.classes()).toContain('bg-bg-input')
  })

  it('身份条：工具名 + 耗时 + ±统计降中性；完成后无状态词（异常优先）', async () => {
    setFixture([{ toolCalls: [tc({ diffStat: { additions: 12, deletions: 3 } })] }])
    setToolCallView('tc-x', ['tc-x'])
    const wrapper = await mountPanel()
    expect(wrapper.find('[data-testid="tool-call-detail-meta"]').text()).toContain('bash')
    expect(wrapper.find('[data-testid="tool-call-detail-duration"]').text()).toBe('4s')
    expect(wrapper.find('[data-testid="tool-call-detail-diffstat"]').text()).toBe('+12 −3')
    expect(wrapper.find('[data-testid="tool-call-detail-running"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="tool-call-detail-dot"]').classes()).toContain('bg-success')
  })

  it('运行中：「仍在执行」替代耗时，状态点走 accent 脉动', async () => {
    setFixture([{ toolCalls: [tc({ status: 'running', endTime: undefined })] }])
    setToolCallView('tc-x', ['tc-x'])
    const wrapper = await mountPanel()
    expect(wrapper.find('[data-testid="tool-call-detail-running"]').text()).toBe('仍在执行')
    expect(wrapper.find('[data-testid="tool-call-detail-duration"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="tool-call-detail-dot"]').classes().join(' ')).toContain('bg-accent')
  })

  it('PF-card07-5：缺时间戳（旧快照 / 重启重载形态）→ 耗时位不渲染，身份条无 0s/NaN', async () => {
    // 双缺：duration 守卫应返回空串（v-if 省略），缺省不得被当 0 计算
    setFixture([{ toolCalls: [tc({ startTime: undefined, endTime: undefined })] }])
    setToolCallView('tc-x', ['tc-x'])
    const bothMissing = await mountPanel()
    expect(bothMissing.find('[data-testid="tool-call-detail-duration"]').exists()).toBe(false)
    const bothMeta = bothMissing.find('[data-testid="tool-call-detail-meta"]').text()
    expect(bothMeta).not.toContain('NaN')
    expect(bothMeta).not.toContain('0s')
    expect(bothMeta).not.toContain('0ms')
    bothMissing.unmount()

    // 终态缺 startTime（endTime 在场）同口径：无耗时位、身份条只剩工具名与状态点
    setFixture([{ toolCalls: [tc({ startTime: undefined, endTime: 5000 })] }])
    setToolCallView('tc-x', ['tc-x'])
    const noStart = await mountPanel()
    expect(noStart.find('[data-testid="tool-call-detail-duration"]').exists()).toBe(false)
    expect(noStart.find('[data-testid="tool-call-detail-meta"]').text()).not.toMatch(/NaN|0s|0ms/)
    noStart.unmount()
  })

  it('失败：danger 状态点 + danger-soft 提示条在场（错误正文显式在场）', async () => {
    setFixture([{ toolCalls: [tc({ status: 'error', output: undefined, error: 'Command failed with exit code 1' })] }])
    setToolCallView('tc-x', ['tc-x'])
    const wrapper = await mountPanel()
    expect(wrapper.find('[data-testid="tool-call-detail-dot"]').classes()).toContain('bg-danger')
    expect(wrapper.find('[data-testid="tool-call-detail-error"]').text()).toContain('Command failed with exit code 1')
    // §5.6 通用：失败态身份条字形不切不染（信号 = danger 点 + 提示条）
    expect(wrapper.find('[data-testid="tool-call-detail-meta"] svg').classes()).not.toContain('text-danger')
  })

  it('grep：目标行 = pattern + in + 路径（路径可点）；标签「匹配」（无计数——pi 无数据管道）；pattern/path 不进参数折叠', async () => {
    setFixture([{ toolCalls: [tc({ toolName: 'grep', input: { pattern: 'open-detail', path: 'packages/ui', output_mode: 'content' }, output: 'a:1:hit\nb:2:hit' })] }])
    setToolCallView('tc-x', ['tc-x'])
    const wrapper = await mountPanel()
    expect(wrapper.find('[data-testid="tool-call-detail-target"]').text()).toContain('open-detail')
    expect(wrapper.find('[data-testid="tool-call-detail-target"]').text()).toContain('packages/ui')
    await wrapper.find('[data-testid="tool-call-detail-pattern-path"]').trigger('click')
    expect(deps.onFileClick).toHaveBeenCalledWith('packages/ui')
    expect(wrapper.find('section').text()).toContain('匹配')
    const params = wrapper.find('[data-testid="tool-call-detail-params"]').text()
    expect(params).toContain('output_mode')
    expect(params).not.toContain('open-detail')
  })
})

describe('ToolCallDetailPanel：结果块渲染通道', () => {
  it('bash：目标行 = ❯ + 命令；输出块 = 纯文本；参数折叠收纳命令外的键', async () => {
    setFixture([{ toolCalls: [tc({ input: { command: 'pnpm test', timeout: 4000 }, output: 'all green' })] }])
    setToolCallView('tc-x', ['tc-x'])
    const wrapper = await mountPanel()
    expect(wrapper.find('[data-testid="tool-call-detail-target"]').text()).toContain('pnpm test')
    expect(wrapper.find('[data-testid="tool-call-detail-output"]').text()).toContain('all green')
    // 命令在目标行承载，参数折叠只剩 timeout
    expect(wrapper.find('[data-testid="tool-call-detail-params"]').text()).toContain('timeout')
    expect(wrapper.find('[data-testid="tool-call-detail-params-json"]').text()).toContain('4000')
    expect(wrapper.find('[data-testid="tool-call-detail-params-json"]').text()).not.toContain('pnpm test')
  })

  it('write .md：markdown 渲染通道 + 「渲染/源码」切换；源码档走行号代码块（带行号，无 + 号）', async () => {
    const md = '# 标题\n\n正文一段。'
    setFixture([{ toolCalls: [tc({ toolName: 'write', input: { path: '/tmp/notes.md', content: md } })] }])
    setToolCallView('tc-x', ['tc-x'])
    const wrapper = await mountPanel()
    // 渲染档：MarkdownRenderer stub 收到全文 + 相对资源基准目录（文件所在目录）
    const stub = wrapper.find('.stub-md')
    expect(stub.exists()).toBe(true)
    expect(stub.attributes('data-content')).toBe(md)
    expect(stub.attributes('data-base')).toBe('/tmp')
    expect(wrapper.find('[data-testid="tool-call-detail-md-toggle"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="tool-call-detail-md-toggle"]').text()).toContain('渲染')

    await wrapper.find('[data-testid="tool-call-detail-md-source"]').trigger('click')
    const code = wrapper.find('.stub-code')
    expect(code.exists()).toBe(true)
    expect(code.attributes('data-content')).toBe(md)
    expect(code.attributes('data-path')).toBe('/tmp/notes.md')
  })

  it('write 非 markdown：直接行号代码块（无 markdown 通道、无切换钮）', async () => {
    setFixture([{ toolCalls: [tc({ toolName: 'write', input: { path: '/tmp/a.go', content: 'package main' } })] }])
    setToolCallView('tc-x', ['tc-x'])
    const wrapper = await mountPanel()
    expect(wrapper.find('.stub-code').exists()).toBe(true)
    expect(wrapper.find('.stub-md').exists()).toBe(false)
    expect(wrapper.find('[data-testid="tool-call-detail-md-toggle"]').exists()).toBe(false)
  })

  it('read .md：剥脚注走 markdown（脚注保留块尾、meta 标行段、源码档行号续 offset）；非 .md 走富渲染', async () => {
    setFixture([
      { toolCalls: [tc({ id: 'md', toolName: 'read', input: { path: '/tmp/notes.md', offset: 45 }, output: '# 标题\n\n[Showing lines 45-46 of 9. Use offset=47 to continue.]' })] },
    ])
    setToolCallView('md', ['md'])
    let wrapper = await mountPanel()
    expect(wrapper.find('.stub-md').exists()).toBe(true)
    expect(wrapper.find('.stub-md').attributes('data-content')).not.toContain('Showing lines')
    // meta 行段 = offset 起算；截断脚注保留在块尾（「还有更多行」信号不丢）
    expect(wrapper.find('section').text()).toContain('L45–45')
    expect(wrapper.find('[data-testid="tool-call-detail-footer"]').text()).toContain('Showing lines 45-46')

    await wrapper.find('[data-testid="tool-call-detail-md-source"]').trigger('click')
    const code = wrapper.find('.stub-code')
    expect(code.exists()).toBe(true)
    expect(code.attributes('data-start-line')).toBe('45')

    setFixture([{ toolCalls: [tc({ id: 'go', toolName: 'read', input: { path: '/tmp/a.go', offset: 5 }, output: 'package main' })] }])
    setToolCallView('go', ['go'])
    wrapper = await mountPanel()
    expect(wrapper.find('.stub-rich').exists()).toBe(true)
    expect(wrapper.find('.stub-md').exists()).toBe(false)
  })

  it('web_fetch：目标行 = URL（host + 路径，点击 → openBrowser）；结果走 markdown 渲染通道', async () => {
    setFixture([{ toolCalls: [tc({ toolName: 'web_fetch', input: { url: 'https://example.com/en/docs', prompt: 'extract pricing tiers' }, output: '## Pricing\n\n- $3 / MTok' })] }])
    setToolCallView('tc-x', ['tc-x'])
    const wrapper = await mountPanel()
    expect(wrapper.find('[data-testid="tool-call-detail-target"]').text()).toContain('example.com')
    await wrapper.find('[data-testid="tool-call-detail-url"]').trigger('click')
    expect(deps.openBrowser).toHaveBeenCalledWith('https://example.com/en/docs', SESSION)
    // url 由目标行承载：参数折叠只剩 prompt
    expect(wrapper.find('[data-testid="tool-call-detail-params"]').text()).not.toContain('url')
    expect(wrapper.find('.stub-md').exists()).toBe(true)
    // MdStub 只透出 data-content（不渲染子文本）：内容经属性断言
    expect(wrapper.find('.stub-md').attributes('data-content')).toContain('Pricing')
  })

  it('edit（details.patch）：富渲染通道，标签 = 差异', async () => {
    setFixture([{ toolCalls: [tc({ toolName: 'edit', input: { path: '/tmp/a.ts' }, details: { patch: '--- a\n+++ b\n@@ -1 +1 @@\n-a\n+b' } })] }])
    setToolCallView('tc-x', ['tc-x'])
    const wrapper = await mountPanel()
    expect(wrapper.find('.stub-rich').exists()).toBe(true)
    expect(wrapper.find('.stub-rich').attributes('data-tool')).toBe('edit')
  })

  it('markdown 正文换步骤即回「渲染」档（状态随锚定步骤，不跨步骤记忆）', async () => {
    setFixture([{ toolCalls: [
      tc({ id: 'w1', toolName: 'write', input: { path: '/tmp/a.md', content: '# A' } }),
      tc({ id: 'w2', toolName: 'write', input: { path: '/tmp/b.md', content: '# B' } }),
    ] }])
    setToolCallView('w1', ['w1', 'w2'])
    const wrapper = await mountPanel()
    await wrapper.find('[data-testid="tool-call-detail-md-source"]').trigger('click')
    expect(wrapper.find('.stub-code').exists()).toBe(true)
    await wrapper.find('[data-testid="tool-call-detail-next"]').trigger('click')
    expect(wrapper.find('.stub-md').exists()).toBe(true)
    expect(wrapper.find('.stub-code').exists()).toBe(false)
  })
})

describe('ToolCallDetailPanel：选中态未命中', () => {
  it('选中 id 不在当前 session 消息里 → 空态占位（会话重载形态），无头行无身份条', async () => {
    setFixture([{ toolCalls: [tc({ id: 'a' })] }])
    setToolCallView('ghost', ['ghost'])
    const wrapper = await mountPanel()
    expect(wrapper.find('[data-testid="tool-call-detail-missing"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="tool-call-detail"]').exists()).toBe(false)
  })

  it('选中态清空（undefined）→ 空态', async () => {
    setFixture([{ toolCalls: [tc({ id: 'a' })] }])
    setToolCallView('a', ['a'])
    const wrapper = await mountPanel()
    expect(wrapper.find('[data-testid="tool-call-detail"]').exists()).toBe(true)
    setToolCallView(undefined)
    await flushPromises()
    expect(wrapper.find('[data-testid="tool-call-detail-missing"]').exists()).toBe(true)
  })
})
