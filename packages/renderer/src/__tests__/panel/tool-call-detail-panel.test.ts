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
const deps = { onFileClick: vi.fn(), sessionCwdOf: () => '/tmp/proj' }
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
  setup: (p) => () => h('div', { class: 'stub-code', 'data-content': p.content, 'data-path': p.path }),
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

  it('失败：danger 状态点 + danger-soft 提示条在场（错误正文显式在场）', async () => {
    setFixture([{ toolCalls: [tc({ status: 'error', output: undefined, error: 'Command failed with exit code 1' })] }])
    setToolCallView('tc-x', ['tc-x'])
    const wrapper = await mountPanel()
    expect(wrapper.find('[data-testid="tool-call-detail-dot"]').classes()).toContain('bg-danger')
    expect(wrapper.find('[data-testid="tool-call-detail-error"]').text()).toContain('Command failed with exit code 1')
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

  it('read .md：输出剥截断脚注后走 markdown；非 .md 走富渲染（ReadFileCode）', async () => {
    setFixture([
      { toolCalls: [tc({ id: 'md', toolName: 'read', input: { path: '/tmp/notes.md', offset: 1 }, output: '# 标题\n\n[Showing lines 1-2 of 9. Use offset=3 to continue.]' })] },
    ])
    setToolCallView('md', ['md'])
    let wrapper = await mountPanel()
    expect(wrapper.find('.stub-md').exists()).toBe(true)
    // 脚注剥干净：markdown 内容不含「Showing lines」
    expect(wrapper.find('.stub-md').attributes('data-content')).not.toContain('Showing lines')

    setFixture([{ toolCalls: [tc({ id: 'go', toolName: 'read', input: { path: '/tmp/a.go', offset: 5 }, output: 'package main' })] }])
    setToolCallView('go', ['go'])
    wrapper = await mountPanel()
    expect(wrapper.find('.stub-rich').exists()).toBe(true)
    expect(wrapper.find('.stub-md').exists()).toBe(false)
  })

  it('web_fetch：output 走 markdown 渲染通道（结果标签）', async () => {
    setFixture([{ toolCalls: [tc({ toolName: 'web_fetch', input: { url: 'https://example.com' }, output: '## Pricing\n\n- $3 / MTok' })] }])
    setToolCallView('tc-x', ['tc-x'])
    const wrapper = await mountPanel()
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
