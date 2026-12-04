// ToolDetailSheet 组件级单测（mobile-v3 P0 枝 2；acceptance D2 / D3-1..3 的单测承载层）。
//
// 锁定四组行为（用例名按探针 tool-detail-named-tests 关键字钉住：truncated / unavailable /
// 状态 / clipboard / deps；reject 用例在 ui 包 chat-view-suite.test.ts——useCopy 所有权归 ui）：
// ① 四状态词表（含 end_not_received 不冒称失败）+ running → completed 实时翻转同一节点；
// ② outputTruncated 防御性标注分支（真机恒 false，A77——pi 内置工具 50KB 自截 < entry
//    64KB 阈值、store 4KB 层只追加文本 marker 不置 flag）；输出 8KB 折叠按 code unit
//    不切坏代理对；③ 空态（工具不存在可关闭，不空白面板）；④ 复制入口仅安全上下文渲染；
// ⑤ MobileMessageStream provide 的 deps：能力声明 + openDrawer('toolCall') → toolDetail
//    载荷路由（负面：未知 tab 不开 Sheet）。
//
// mock 策略（对齐 command-sheet.test 先例）：app-runtime 全模块 fake（零真 store / 零连接
// ——chatStore.getMessages 为用例受控源）；markdown 渲染两子路径 fake（MobileMessageStream
// deps 桥接在空消息下不被调用，只断链路导入零重库）。Sheet 原语走真实 reka（焦点链语义
// 不在本文件断言面，归 sheet-manager.test / 真机 T1b）。
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { nextTick } from 'vue'
import type { Message, ToolCall } from '@taiji/shared'
import ToolDetailSheet from '../ToolDetailSheet.vue'
import MobileMessageStream from '../../views/MobileMessageStream.vue'
import { i18n } from '../../i18n'
import { foldOutputText, OUTPUT_FOLD_CHARS } from '../tool-detail-sheet-constants'
import { ChatViewDepsKey } from '@taiji/ui'
import {
  closeSheet,
  resetSheetManagerForTesting,
  sheetState,
} from '../../shell/sheet-manager'

// ── app-runtime 全模块 fake（零真 store；getMessages 为用例受控源——ref 载体，
// 现查 computed 的响应式依赖与真 store 同构）

const holder = vi.hoisted(() => ({ messagesRef: undefined as unknown as { value: Message[] } }))

vi.mock('../../shell/app-runtime', async () => {
  const { ref } = await import('vue')
  const messagesRef = ref<Message[]>([])
  holder.messagesRef = messagesRef
  return {
    chatStore: {
      getMessages: () => messagesRef.value,
      getHistoryWindow: () => undefined,
    },
    createTurnExpansion: () => ({ isExpanded: () => false, toggle: () => {} }),
    useChatInstance: {
      abortBash: vi.fn(),
      revokeMessage: vi.fn(),
      loadMoreHistory: vi.fn(async () => false),
    },
  }
})

// markdown 渲染两子路径 fake（deps 桥接在空消息下不被调用；只让 MobileMessageStream
// 的模块导入零重库——katex / markdown-it / shiki 不进本文件模块图）
vi.mock('@taiji/ui/features/chat/markdown', () => ({
  renderMarkdownSegments: () => [],
}))
vi.mock('@taiji/ui/features/chat/markdown-incremental', () => ({
  createIncrementalRenderCache: () => ({ boundary: 0, prefixText: '', prefixSegments: [], nextSegId: 0 }),
  renderIncremental: async () => ({
    prefixSegments: [],
    tailSegments: [],
    stableBoundary: 0,
    mode: 'full',
    cache: { boundary: 0, prefixText: '', prefixSegments: [], nextSegId: 0 },
  }),
}))
vi.mock('../../shell/mermaid-placeholder', () => ({
  renderMermaidPlaceholder: () => ({ svg: '' }),
}))

// ── fixtures ────────────────────────────────────────────────────────────────

let seq = 0
function toolCall(overrides: Partial<ToolCall> = {}): ToolCall {
  seq += 1
  return {
    id: `tc-${seq}`,
    toolName: 'read',
    input: { path: '/tmp/proj/src/app.ts' },
    output: 'const a = 1\n',
    status: 'completed',
    startTime: 1_000,
    endTime: 1_250,
    ...overrides,
  }
}

function assistantWith(...toolCalls: ToolCall[]): Message {
  seq += 1
  return { id: `m-${seq}`, role: 'assistant', content: '', status: 'complete', toolCalls, timestamp: 1_000 }
}

function bodyEl(testid: string): HTMLElement | null {
  return document.body.querySelector(`[data-testid="${testid}"]`)
}

function allBody(testid: string): NodeListOf<HTMLElement> {
  return document.body.querySelectorAll(`[data-testid="${testid}"]`)
}

type SheetProps = InstanceType<typeof ToolDetailSheet>['$props']

async function mountSheet(props: Partial<SheetProps> = {}): Promise<VueWrapper> {
  const wrapper = mount(ToolDetailSheet, {
    props: {
      open: true,
      sessionId: 'sid-detail',
      toolCallId: 'tc-1',
      toolCallSiblingIds: ['tc-1'],
      ...props,
    },
    global: { plugins: [i18n] },
    attachTo: document.body,
  })
  await flushPromises()
  return wrapper
}

/** store 受控源切换 + 让现查 computed 重估（不重挂载——翻转同一节点的行为判据） */
async function setMessages(messages: Message[]): Promise<void> {
  holder.messagesRef.value = messages
  await nextTick()
  await flushPromises()
}

let wrapper: VueWrapper | null = null

beforeEach(() => {
  resetSheetManagerForTesting()
  holder.messagesRef.value = []
  // 断言词表锚 zh-CN（与真机 T1 locale 同侧；happy-dom navigator.language 为 en）
  ;(i18n.global.locale as unknown as { value: string }).value = 'zh-CN'
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  document.body.innerHTML = ''
  resetSheetManagerForTesting()
  ;(i18n.global.locale as unknown as { value: string }).value = 'en-US'
  vi.restoreAllMocks()
})

/** Sheet 内容经 DialogPortal teleport 到 body——点击走 body 元素（wrapper.find 不可达） */
async function clickTestid(testid: string): Promise<void> {
  bodyEl(testid)?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  await flushPromises()
  await nextTick()
}

// ── ① 四状态词表（D3-1 单测承载）────────────────────────────────────────────

describe('ToolDetailSheet 状态词表（四态无落空；end_not_received 不冒称失败）', () => {
  it('状态：四状态文案各一态呈现（running/completed/error/end_not_received），error 独立 alert 条', async () => {
    // running → completed 实时翻转（同一 Sheet 节点，store 现查跟随——不快照化）
    const running = toolCall({ id: 'tc-1', status: 'running', endTime: undefined })
    await setMessages([assistantWith(running)])
    wrapper = await mountSheet({ toolCallId: 'tc-1' })
    expect(bodyEl('tool-detail-meta-status')?.textContent).toContain('运行中')
    // endTime 缺失不渲 NaN：概览无「耗时」格
    expect(bodyEl('tool-detail-meta-duration')).toBeNull()

    const done = { ...running, status: 'completed' as const, endTime: 1_250, output: 'done-body' }
    await setMessages([assistantWith(done)])
    expect(bodyEl('tool-detail-meta-status')?.textContent).toContain('已完成')
    expect(bodyEl('tool-detail-meta-duration')?.textContent).toContain('250ms')
    // 同一 Sheet 未重挂载（翻转不重挂载——载荷与挂载态不变）
    expect(bodyEl('tool-detail-sheet')).not.toBeNull()

    // error 态：独立 alert 条 + error 文本
    const failed = toolCall({ id: 'tc-1', status: 'error', error: 'boom-detail', output: 'partial' })
    await setMessages([assistantWith(failed)])
    expect(bodyEl('tool-detail-meta-status')?.textContent).toContain('失败')
    const errorRow = bodyEl('tool-detail-error')
    expect(errorRow).not.toBeNull()
    expect(errorRow!.getAttribute('role')).toBe('alert')
    expect(errorRow!.textContent).toContain('boom-detail')
  })

  it('状态：end_not_received 呈现「未收到结果」且不渲染 tool-detail-error（未确认 ≠ 失败）', async () => {
    const aborted = toolCall({ id: 'tc-1', status: 'end_not_received', endTime: undefined, output: undefined })
    await setMessages([assistantWith(aborted)])
    wrapper = await mountSheet({ toolCallId: 'tc-1' })
    expect(bodyEl('tool-detail-meta-status')?.textContent).toContain('未收到结果')
    expect(bodyEl('tool-detail-error')).toBeNull()
  })
})

// ── ② outputTruncated 防御性分支 + 折叠（D2 / D3-3 单测承载）────────────────────

describe('ToolDetailSheet 输出截断标注与折叠', () => {
  it('truncated：outputTruncated=true 渲染「已截断」标注（防御性分支，A77 单测承载）；false 不渲染', async () => {
    const flagged = toolCall({ id: 'tc-1', outputTruncated: true })
    await setMessages([assistantWith(flagged)])
    wrapper = await mountSheet({ toolCallId: 'tc-1' })
    // 切输出标签
    await clickTestid('tool-detail-tab-output')
    expect(bodyEl('tool-detail-output-truncated')?.textContent).toContain('已截断')

    const clean = toolCall({ id: 'tc-1', outputTruncated: undefined })
    await setMessages([assistantWith(clean)])
    expect(bodyEl('tool-detail-output-truncated')).toBeNull()
    // store 4KB 层文本 marker 原样随文本渲染（marker 是 output 文本的一部分）
    expect(bodyEl('tool-detail-output')?.textContent).toContain('const a = 1')
  })

  it('折叠：超阈值输出折叠 + 展开全部（code unit 截断不切坏代理对，无 U+FFFD）', async () => {
    // 第 OUTPUT_FOLD_CHARS 个 code unit 落在 emoji 代理对中间（奇数偏移 ASCII + 4 字节 emoji）
    const emoji = '😀' // U+1F600 = 高低代理对
    const long = 'x'.repeat(OUTPUT_FOLD_CHARS - 1) + emoji + emoji + 'tail'
    const folded = foldOutputText(long, OUTPUT_FOLD_CHARS)
    expect(folded.folded).toBe(true)
    expect(folded.text.includes('\uFFFD')).toBe(false)
    expect(folded.text.length).toBe(OUTPUT_FOLD_CHARS - 1) // 回退一位保代理对完整

    const big = toolCall({ id: 'tc-1', output: long })
    await setMessages([assistantWith(big)])
    wrapper = await mountSheet({ toolCallId: 'tc-1' })
    await clickTestid('tool-detail-tab-output')
    const outBefore = bodyEl('tool-detail-output')
    expect(outBefore).not.toBeNull()
    expect(outBefore!.textContent!.length).toBeLessThanOrEqual(OUTPUT_FOLD_CHARS)
    expect(outBefore!.textContent!.includes('\uFFFD')).toBe(false)
    expect(bodyEl('tool-detail-output-expand')).not.toBeNull()

    await clickTestid('tool-detail-output-expand')
    expect(bodyEl('tool-detail-output')?.textContent).toContain('tail')
    expect(bodyEl('tool-detail-output-expand')).toBeNull()
  })
})

// ── ③ 空态（G5）+ 步进（G3）─────────────────────────────────────────────────

describe('ToolDetailSheet 空态与兄弟步进', () => {
  it('unavailable：工具不存在（撤回/窗口外）→ 空态文案 + 关闭钮，点关 emit close（非空白面板）', async () => {
    await setMessages([assistantWith(toolCall({ id: 'tc-other' }))])
    wrapper = await mountSheet({ toolCallId: 'tc-1' })
    const empty = bodyEl('tool-detail-unavailable')
    expect(empty).not.toBeNull()
    expect(empty!.textContent).toContain('该工具调用已不可用')
    expect(bodyEl('tool-detail-close')).not.toBeNull()
    // 空态仍可关闭（死局防锚）+ 无假 diff 入口
    expect(bodyEl('tool-detail-open-diff')).toBeNull()
    await clickTestid('tool-detail-close')
    expect(wrapper.emitted('close')).toHaveLength(1)
  })

  it('步进：‹ › 首尾禁用不回绕、序号 i / n 同步、兄弟序切换目标工具（本地 index，不重挂载）', async () => {
    const ids = ['tc-a', 'tc-b', 'tc-c']
    await setMessages([
      assistantWith(toolCall({ id: 'tc-a', toolName: 'read' }), toolCall({ id: 'tc-b', toolName: 'bash' }), toolCall({ id: 'tc-c', toolName: 'write', input: { path: '/tmp/p/x.ts', content: 'hi' } })),
    ])
    wrapper = await mountSheet({ toolCallId: 'tc-a', toolCallSiblingIds: ids })
    expect(bodyEl('tool-detail-count')?.textContent?.trim()).toBe('1 / 3')
    expect((bodyEl('tool-detail-prev') as HTMLButtonElement).disabled).toBe(true)

    await clickTestid('tool-detail-next')
    expect(bodyEl('tool-detail-count')?.textContent?.trim()).toBe('2 / 3')
    expect(bodyEl('sheet-title')?.textContent).toContain('bash')
    expect((bodyEl('tool-detail-prev') as HTMLButtonElement).disabled).toBe(false)

    await clickTestid('tool-detail-next')
    expect(bodyEl('tool-detail-count')?.textContent?.trim()).toBe('3 / 3')
    expect((bodyEl('tool-detail-next') as HTMLButtonElement).disabled).toBe(true)
    // 尾步不回绕：disabled 态点击（强制触发）不改变序号
    await clickTestid('tool-detail-next')
    expect(bodyEl('tool-detail-count')?.textContent?.trim()).toBe('3 / 3')
    // 全程同一 Sheet 节点（步进 = 本地 index，不替换槽位）
    expect(allBody('tool-detail-sheet')).toHaveLength(1)
  })

  it('查看差异谓词：write/edit 且 input.path 非空才渲染入口；bash/read 无假入口（G6）', async () => {
    const tools = [
      toolCall({ id: 'tc-a', toolName: 'bash', input: { command: 'echo hi' } }),
      toolCall({ id: 'tc-b', toolName: 'write', input: { path: '/tmp/p/new.ts', content: 'x' } }),
    ]
    await setMessages([assistantWith(...tools)])
    wrapper = await mountSheet({ toolCallId: 'tc-a', toolCallSiblingIds: ['tc-a', 'tc-b'] })
    expect(bodyEl('tool-detail-open-diff')).toBeNull()

    await clickTestid('tool-detail-next')
    const diffBtn = bodyEl('tool-detail-open-diff')
    expect(diffBtn).not.toBeNull()
    await diffBtn!.click()
    // emit openDiff 携带 input.path（App 侧据此 openSheet('diffReview')）
    expect(wrapper.emitted('openDiff')?.[0]).toEqual(['/tmp/p/new.ts'])
  })

  it('查看差异谓词反面：write 缺 path（工具校验失败）不渲染入口（谓词同含 toolName 与 path 判定）', async () => {
    const noPath = toolCall({ id: 'tc-1', toolName: 'write', status: 'error', input: { content: 'only-content' }, error: 'invalid args' })
    await setMessages([assistantWith(noPath)])
    wrapper = await mountSheet({ toolCallId: 'tc-1' })
    expect(bodyEl('tool-detail-open-diff')).toBeNull()
    expect(bodyEl('tool-detail-error')).not.toBeNull()
  })
})

// ── ④ 复制入口（Q4=A；clipboard 能力判定）────────────────────────────────────

describe('ToolDetailSheet 复制参数入口', () => {
  const clipboardOwner = Object.getOwnPropertyDescriptor(window.navigator, 'clipboard')

  afterEach(() => {
    if (clipboardOwner !== undefined) Object.defineProperty(window.navigator, 'clipboard', clipboardOwner)
    else delete (window.navigator as { clipboard?: unknown }).clipboard
  })

  it('clipboard：navigator.clipboard 缺席（LAN http 非安全上下文）不渲染复制入口（Q4=A）；参数/输出两段仍可读', async () => {
    Object.defineProperty(window.navigator, 'clipboard', { configurable: true, value: undefined })
    await setMessages([assistantWith(toolCall({ id: 'tc-1' }))])
    wrapper = await mountSheet({ toolCallId: 'tc-1' })
    expect(bodyEl('tool-detail-copy-params')).toBeNull()
    await clickTestid('tool-detail-tab-params')
    expect(bodyEl('tool-detail-params-code')?.textContent).toContain('"path"')
    await clickTestid('tool-detail-tab-output')
    expect(bodyEl('tool-detail-output')?.textContent).toContain('const a = 1')
    // 零 pageerror 级异常：clipboard 缺席判定不抛（同步 TypeError 防锚——组件用存在性判定）
    expect(wrapper.vm).toBeDefined()
  })

  it('复制入口在安全上下文渲染：点击走 ui useCopy（Sheet 侧无第二份剪贴板写入——reject 行为证明归 ui 包 reject 用例）', async () => {
    const writeText = vi.fn<(t: string) => Promise<void>>().mockResolvedValue(undefined)
    Object.defineProperty(window.navigator, 'clipboard', { configurable: true, value: { writeText } })
    await setMessages([assistantWith(toolCall({ id: 'tc-1', input: { path: '/tmp/a.ts' } }))])
    wrapper = await mountSheet({ toolCallId: 'tc-1' })
    await clickTestid('tool-detail-tab-params')
    await clickTestid('tool-detail-copy-params')
    await Promise.resolve()
    await Promise.resolve()
    // 写入参数 JSON（以 writeText 实参为证——Sheet 不另行剪贴板写入）
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining('/tmp/a.ts'))
  })
})

// ── ⑤ deps 路由（D3-3「deps」单测承载：能力声明 + openDrawer toolCall 分流）──────

describe('MobileMessageStream deps（能力声明与 openDrawer 路由）', () => {
  function mountStream(): VueWrapper {
    return mount(MobileMessageStream, {
      props: { sessionId: 'sid-deps' },
      global: { plugins: [i18n] },
      attachTo: document.body,
    })
  }

  it('deps：provide 的 ChatViewDeps 声明 supportsToolDetail=true 与 density=mobile（成员行恢复可点）', () => {
    wrapper = mountStream()
    const instance = (wrapper.vm as unknown as { $: { provides: Record<symbol, unknown> } }).$
    const deps = instance.provides[ChatViewDepsKey as symbol] as
      | { supportsToolDetail?: boolean; density?: string; openDrawer: (tab: string, opts?: { toolCallId?: string; toolCallSiblingIds?: readonly string[] }) => void }
      | undefined
    expect(deps).toBeDefined()
    expect(deps!.supportsToolDetail).toBe(true)
    expect(deps!.density).toBe('mobile')
  })

  it('deps：openDrawer("toolCall") → toolDetail 槽位载荷（sessionId/toolCallId/兄弟序 ?? []）；未知 tab 不开', () => {
    wrapper = mountStream()
    const instance = (wrapper.vm as unknown as { $: { provides: Record<symbol, unknown> } }).$
    const deps = instance.provides[ChatViewDepsKey as symbol] as {
      openDrawer: (tab: string, opts?: { toolCallId?: string; toolCallSiblingIds?: readonly string[]; filePath?: string }) => void
    }

    deps.openDrawer('toolCall', { toolCallId: 'tc-9', toolCallSiblingIds: ['tc-8', 'tc-9'] })
    expect(sheetState.value?.name).toBe('toolDetail')
    expect(sheetState.value?.name === 'toolDetail' ? sheetState.value.payload : null).toEqual({
      sessionId: 'sid-deps',
      toolCallId: 'tc-9',
      toolCallSiblingIds: ['tc-8', 'tc-9'],
    })

    // 兄弟序缺省兜底：未传 siblingIds → ?? []（步进序空表 → 单元素兜底不崩）
    closeSheet()
    deps.openDrawer('toolCall', { toolCallId: 'tc-solo' })
    expect(sheetState.value?.name === 'toolDetail' ? sheetState.value.payload.toolCallSiblingIds : null).toEqual([])

    // 负面：未知 tab（doc 等）不开 Sheet——移动壳不造空 Sheet（spec §10.10）
    closeSheet()
    deps.openDrawer('doc', { filePath: '/tmp/x.ts' })
    expect(sheetState.value).toBeNull()
  })
})
