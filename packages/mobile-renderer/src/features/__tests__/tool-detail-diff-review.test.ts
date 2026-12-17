// ToolDetailSheet / DiffReviewSheet 组件级单测（mobile-v3 P0 枝 2/3；acceptance D2 / D3-1..3 /
// R3-1 的单测承载层）。
//
// 锁定行为（用例名按探针 tool-detail-named-tests / diff-review-named-tests 关键字钉住：
// truncated / unavailable / 状态 / clipboard / deps / reject + stale / unmerged / relative /
// fold / rail / session / basename / 恒等；density 用例在 ui 包 chat-density.test.ts——
// ChangeSetCard 所有权归 ui）：
// ① ToolDetailSheet：四状态词表（含 end_not_received 不冒称失败）+ running → completed
//    实时翻转同一节点；outputTruncated 防御性标注分支；输出 8KB 折叠按 code unit；空态；
//    复制入口仅安全上下文渲染；deps 能力声明 + openDrawer toolCall/detail 分流。
// ② DiffReviewSheet：loader 状态机（stale 守卫 / unmerged 直读 / reject 兜底链 / session
//    跨会话残留）；git-path 相对化；rail 反查与徽标；fold 400 行边界；预览 truncated 标注。
// ③ changeset-markdown-env：双集合（basename）+ Set 引用恒等记忆（增量缓存不失稳）。
//
// mock 策略（对齐 command-sheet.test 先例）：app-runtime 全模块 fake（零真 store / 零连接
// ——chatStore.getMessages 为用例受控源；sessionList 为受控 cwd 源）；markdown 渲染两子路径
// fake（highlightCode 同文件 fake——DiffView 高亮降级为 mock 产物，shiki 不进本文件模块图）；
// core git/file 域 RPC fake（loader 生产装配桩——用例受控回包/拒绝）。Sheet 原语走真实 reka。
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { nextTick, ref } from 'vue'
import type { Message, ToolCall, SessionSummary, FileChange } from '@taiji/shared'
import ToolDetailSheet from '../ToolDetailSheet.vue'
import DiffReviewSheet from '../DiffReviewSheet.vue'
import MobileMessageStream from '../../views/MobileMessageStream.vue'
import { i18n } from '../../i18n'
import { foldOutputText, OUTPUT_FOLD_CHARS } from '../tool-detail-sheet-constants'
import { createDiffReviewLoader } from '../diff-review-loader'
import { relativeToCwd, isChangesetPathIn } from '../git-path'
import { createChangesetMarkdownEnv } from '../changeset-markdown-env'
import { ChatViewDepsKey } from '@taiji/ui'
import {
  closeSheet,
  resetSheetManagerForTesting,
  sheetState,
} from '../../shell/sheet-manager'

// ── app-runtime 全模块 fake（零真 store；getMessages 为用例受控源——ref 载体，
// 现查 computed 的响应式依赖与真 store 同构）

const holder = vi.hoisted(() => ({
  messagesRef: undefined as unknown as { value: Message[] },
  sessionsRef: undefined as unknown as { value: SessionSummary[] },
}))

vi.mock('../../shell/app-runtime', async () => {
  const { ref } = await import('vue')
  const messagesRef = ref<Message[]>([])
  holder.messagesRef = messagesRef
  const sessionsRef = ref<SessionSummary[]>([])
  holder.sessionsRef = sessionsRef
  return {
    chatStore: {
      getMessages: () => messagesRef.value,
      getHistoryWindow: () => undefined,
      getChangeSetStatus: () => undefined,
      // P3-5 空态门槛信号：本 fake 未 hydrate（hydrate 语义不在本文件用例射程）
      isHydrated: () => false,
      // [W1-G5 M1] renderItems 增量接线的 turnInFlight 相位源：本 fake 用例无流式会话，恒 false
      isGenerating: () => false,
    },
    sessionList: sessionsRef,
    createTurnExpansion: () => ({ isExpanded: () => false, toggle: () => {} }),
    useChatInstance: {
      abortBash: vi.fn(),
      revokeMessage: vi.fn(),
      loadMoreHistory: vi.fn(async () => false),
    },
  }
})

// core git/file 域 RPC fake（DiffReviewSheet 生产装配桩——用例受控回包/拒绝）
const rpc = vi.hoisted(() => ({
  getDiff: (async () => ({ patch: '', binary: false })) as (sid: string, path: string) => Promise<{ patch: string; binary: boolean }>,
  readFile: (async () => ({ content: '', truncated: false })) as (path: string, sid: string) => Promise<{ content: string; truncated: boolean }>,
}))
vi.mock('@taiji/core/transport/api/domains/git', () => ({
  getDiff: (sid: string, path: string) => rpc.getDiff(sid, path),
}))
vi.mock('@taiji/core/transport/api/domains/file', () => ({
  read: (path: string, sid: string) => rpc.readFile(path, sid),
}))

// markdown 渲染两子路径 fake（deps 桥接在空消息下不被调用；highlightCode 同文件 fake——
// DiffView 模块导入经相对路径解析到同一文件，高亮降级为 mock 产物，shiki 不进本文件模块图）
vi.mock('@taiji/ui/features/chat/markdown', () => ({
  renderMarkdownSegments: () => [],
  highlightCode: async (code: string) => `<b>${code}</b>`,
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

/** assistant 消息 + 变更集条目（DiffReviewSheet rail 反查受控源） */
function assistantWithChangeset(fileChanges: FileChange[]): Message {
  seq += 1
  return { id: `m-${seq}`, role: 'assistant', content: '', status: 'complete', fileChanges, timestamp: 1_000 }
}

function setCwd(cwd: string): void {
  holder.sessionsRef.value = [{ id: 'sid-review', label: 'r', cwd, status: 'idle', lastActiveAt: 1 }]
}

type DiffReviewProps = InstanceType<typeof DiffReviewSheet>['$props']

async function mountDiffReview(props: Partial<DiffReviewProps> = {}): Promise<VueWrapper> {
  const wrapper = mount(DiffReviewSheet, {
    props: { open: true, sessionId: 'sid-review', ...props },
    global: { plugins: [i18n] },
    attachTo: document.body,
  })
  await flushPromises()
  return wrapper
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
  holder.sessionsRef.value = []
  rpc.getDiff = vi.fn(async () => ({ patch: '', binary: false }))
  rpc.readFile = vi.fn(async () => ({ content: '', truncated: false }))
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

  it('重定位：同 id 携新兄弟表（同名幂等更新载荷 / 开着时撤回兄弟行）游标按新表重定位——不沿用旧游标指邻位（card-01-1）', async () => {
    await setMessages([
      assistantWith(
        toolCall({ id: 'tc-a', toolName: 'read' }),
        toolCall({ id: 'tc-b', toolName: 'bash' }),
        toolCall({ id: 'tc-c', toolName: 'write', input: { path: '/tmp/p/x.ts', content: 'hi' } }),
      ),
    ])
    wrapper = await mountSheet({ toolCallId: 'tc-b', toolCallSiblingIds: ['tc-a', 'tc-b', 'tc-c'] })
    expect(bodyEl('tool-detail-count')?.textContent?.trim()).toBe('2 / 3')
    expect(bodyEl('sheet-title')?.textContent).toContain('bash')
    // 撤回 tc-a：兄弟表变 [tc-b, tc-c]，载荷 id 不变（同名幂等更新）——游标必须重定位到
    // 新表内的载荷位（旧形态只观测 id 不触发，游标沿用 1 → currentId 钳位指向 tc-c）
    await wrapper!.setProps({ toolCallSiblingIds: ['tc-b', 'tc-c'] })
    await flushPromises()
    expect(bodyEl('tool-detail-count')?.textContent?.trim()).toBe('1 / 2')
    expect(bodyEl('sheet-title')?.textContent).toContain('bash')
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

// ── ⑥ git-path 相对化与白名单匹配（R3-1「relative」单测承载，G8 / R-03）────────────

describe('git-path（diff RPC 前置相对化）', () => {
  it('relative：relativeToCwd cwd 内绝对→相对 / 相对原样 / cwd 外原样不产 .. 穿越；symlink 形态不抛错', () => {
    // cwd 内绝对 → 相对
    expect(relativeToCwd('/tmp/proj', '/tmp/proj/src/app.ts')).toBe('src/app.ts')
    // 相对原样
    expect(relativeToCwd('/tmp/proj', 'src/app.ts')).toBe('src/app.ts')
    // cwd 外原样返回（不产 `..` 穿越）——交由 runtime 守门 reject → file.read 兜底
    expect(relativeToCwd('/tmp/proj', '/etc/hosts')).toBe('/etc/hosts')
    expect(relativeToCwd('/tmp/proj', '/tmp/proj-other/x.ts')).toBe('/tmp/proj-other/x.ts')
    // macOS tmpdir symlink 形态（/private/var vs /var）词法不命中 → 原样，不抛错不产穿越
    expect(relativeToCwd('/var/folders/abc/T/proj', '/private/var/folders/abc/T/proj/src/a.ts')).toBe('/private/var/folders/abc/T/proj/src/a.ts')
    // 空串防御
    expect(relativeToCwd('', 'src/a.ts')).toBe('src/a.ts')
  })

  it('relative：isChangesetPathIn 白名单匹配——相对与绝对（经 cwd 相对化）均命中，变更集外不命中', () => {
    const paths = ['src/app.ts', 'README.md']
    expect(isChangesetPathIn('/tmp/proj', 'src/app.ts', paths)).toBe(true)
    expect(isChangesetPathIn('/tmp/proj', '/tmp/proj/src/app.ts', paths)).toBe(true)
    expect(isChangesetPathIn('/tmp/proj', 'package.json', paths)).toBe(false)
    expect(isChangesetPathIn('/tmp/proj', '/etc/hosts', paths)).toBe(false)
  })
})

// ── ⑦ diff-review-loader 状态机（R3-1 stale / unmerged / reject / session 单测承载）──

describe('diff-review-loader（状态机 + stale 守卫）', () => {
  function makeLoader(overrides: { cwd?: string } = {}) {
    const calls: Array<{ api: 'diff' | 'read'; path: string }> = []
    const loader = createDiffReviewLoader(
      {
        getDiff: async (_sid, path) => {
          calls.push({ api: 'diff', path })
          return rpc.getDiff(_sid, path)
        },
        readFile: async (path, _sid) => {
          calls.push({ api: 'read', path })
          return rpc.readFile(path, _sid)
        },
        cwdOf: () => overrides.cwd ?? '/tmp/proj',
      },
      'sid-review',
    )
    return { loader, calls }
  }

  it('stale：文件 A 加载中切到 B，B 先回包、A 后回包 → state 恒为 B（序号守卫丢弃旧回包）', async () => {
    setCwd('/tmp/proj')
    let resolveA!: (v: { patch: string; binary: boolean }) => void
    rpc.getDiff = vi.fn((_sid: string, path: string): Promise<{ patch: string; binary: boolean }> => {
      if (path === 'a.ts') return new Promise((resolve) => { resolveA = resolve })
      return Promise.resolve({ patch: '@@ -1,1 +1,1 @@\n-b\n+b2\n', binary: false })
    })
    const { loader } = makeLoader()
    loader.load('/tmp/proj/a.ts')
    loader.load('/tmp/proj/b.ts')
    await flushPromises()
    // B 先回包落位
    expect(loader.state.value.kind).toBe('diff')
    expect(loader.state.value.kind === 'diff' ? loader.state.value.path : '').toBe('/tmp/proj/b.ts')
    // A 的回包后到 → 丢弃（不回写）
    resolveA({ patch: '@@ -1,1 +1,1 @@\n-x\n+a\n', binary: false })
    await flushPromises()
    expect(loader.state.value.kind === 'diff' ? loader.state.value.path : '').toBe('/tmp/proj/b.ts')
    expect(loader.state.value.kind === 'diff' ? loader.state.value.patch : '').toContain('b2')
  })

  it('stale reject：过期目标的 getDiff reject 不发起兑底 file.read（catch 分支先比对 seq——零多余 RPC，card-01-2/08-2）', async () => {
    setCwd('/tmp/proj')
    let rejectA!: (e: Error) => void
    rpc.getDiff = vi.fn((_sid: string, path: string): Promise<{ patch: string; binary: boolean }> => {
      if (path === 'a.ts') return new Promise((_resolve, rej) => { rejectA = rej })
      return Promise.resolve({ patch: '@@ -1,1 +1,1 @@\n-b\n+b2\n', binary: false })
    })
    rpc.readFile = vi.fn(async () => ({ content: 'should-not-be-read', truncated: false }))
    const { loader, calls } = makeLoader()
    loader.load('/tmp/proj/a.ts')
    loader.load('/tmp/proj/b.ts')
    await flushPromises()
    expect(loader.state.value.kind).toBe('diff')
    // A 迟到 reject（已过期）：catch 分支先比对 seq，不再对已切走的目标发起兑底读
    rejectA(new Error('path_not_allowed'))
    await flushPromises()
    expect(calls.filter((c) => c.api === 'read')).toHaveLength(0)
    expect(loader.state.value.kind).toBe('diff')
    expect(loader.state.value.kind === 'diff' ? loader.state.value.path : '').toBe('/tmp/proj/b.ts')
  })

  it('error 分类（card-05-3）：code 提取——FileError 联合字面量 / Node errno（EISDIR）映射；白名单外 code 缺省透传原文', async () => {
    setCwd('/tmp/proj')
    const mkErr = (msg: string, code?: string) => Object.assign(new Error(msg), code === undefined ? {} : { code })
    // FileError（runtime 文件域）：permission_denied → 映射
    rpc.getDiff = vi.fn(async () => { throw mkErr('permission_denied', 'permission_denied') })
    rpc.readFile = vi.fn(async () => { throw mkErr('permission_denied', 'permission_denied') })
    const first = makeLoader()
    first.loader.load('/tmp/proj/a.ts')
    await flushPromises()
    const s1 = first.loader.state.value
    expect(s1.kind).toBe('error')
    expect(s1.kind === 'error' ? s1.code : undefined).toBe('permission_denied')
    // Node errno：EISDIR → is_directory（目录占位形态不再透传英文 errno 原文）
    const eisdir = mkErr('EISDIR: illegal operation on a directory, read', 'EISDIR')
    rpc.getDiff = vi.fn(async () => { throw eisdir })
    rpc.readFile = vi.fn(async () => { throw eisdir })
    const second = makeLoader()
    second.loader.load('/tmp/proj/a.ts')
    await flushPromises()
    const s2 = second.loader.state.value
    expect(s2.kind).toBe('error')
    expect(s2.kind === 'error' ? s2.code : undefined).toBe('is_directory')
    // 白名单外（无 code）→ code 缺省，message 透传原文（不产假归类）
    rpc.getDiff = vi.fn(async () => { throw mkErr('some raw failure') })
    rpc.readFile = vi.fn(async () => { throw mkErr('some raw failure') })
    const third = makeLoader()
    third.loader.load('/tmp/proj/a.ts')
    await flushPromises()
    const s3 = third.loader.state.value
    expect(s3.kind).toBe('error')
    expect(s3.kind === 'error' ? s3.code : undefined).toBeUndefined()
    expect(s3.kind === 'error' ? s3.message : '').toBe('some raw failure')
  })

  it('unmerged：load(p, "unmerged") 不调 getDiff 直读预览（防御性死分支，A52）', async () => {
    setCwd('/tmp/proj')
    rpc.readFile = vi.fn(async () => ({ content: 'merged-content', truncated: false }))
    const { loader, calls } = makeLoader()
    loader.load('/tmp/proj/x.ts', 'unmerged')
    await flushPromises()
    const s = loader.state.value
    expect(s.kind).toBe('preview')
    expect(s.kind === 'preview' ? s.reason : '').toBe('unmerged')
    expect(s.kind === 'preview' ? s.content : '').toBe('merged-content')
    // 零 git.diff 调用（直读分支不查询 diff）
    expect(calls.filter((c) => c.api === 'diff')).toHaveLength(0)
  })

  it('reject：getDiff reject → file.read 预览 git-error；readFile 再 reject → error 态透传 message（零 unhandled rejection）', async () => {
    setCwd('/tmp/proj')
    // 兜底链：diff reject → read 成功 → preview git-error
    rpc.getDiff = vi.fn(async () => { throw new Error('path_not_allowed') })
    rpc.readFile = vi.fn(async () => ({ content: 'fallback-body', truncated: false }))
    const first = makeLoader()
    first.loader.load('/tmp/proj/a.ts')
    await flushPromises()
    const s1 = first.loader.state.value
    expect(s1.kind).toBe('preview')
    expect(s1.kind === 'preview' ? s1.reason : '').toBe('git-error')
    expect(s1.kind === 'preview' ? s1.content : '').toBe('fallback-body')
    // git 错因摘要随 preview 一并携带（诚实降级，M1）：catch 绑定的 message 不丢失
    expect(s1.kind === 'preview' ? s1.gitError : '').toBe('path_not_allowed')
    // 相对化后调用：绝对 input.path 以相对形态达 RPC（R-03 symlink 误拒规避）
    expect(first.calls.every((c) => c.path === 'a.ts')).toBe(true)

    // 双 reject → error 态（message 透传，不空白面板）
    rpc.readFile = vi.fn(async () => { throw new Error('out_of_cwd') })
    const second = makeLoader()
    second.loader.load('/tmp/proj/a.ts')
    await flushPromises()
    const s2 = second.loader.state.value
    expect(s2.kind).toBe('error')
    expect(s2.kind === 'error' ? s2.message : '').toBe('out_of_cwd')
  })

  it('session：S1 加载完成后以 S2 打开另一文件 → 同帧 loading（loader 按会话独立，seq 不串扰）', async () => {
    setCwd('/tmp/proj')
    rpc.getDiff = vi.fn(async () => ({ patch: '@@ -1,1 +1,1 @@\n-a\n+b\n', binary: false }))
    const { loader } = makeLoader()
    loader.load('/tmp/proj/a.ts')
    await flushPromises()
    expect(loader.state.value.kind).toBe('diff')
    // 打开 S2（新 loader 实例——sheet 按 sessionId 重建）：同帧同步落 loading
    const s2 = createDiffReviewLoader(
      { getDiff: async () => ({ patch: '', binary: false }), readFile: async () => ({ content: '', truncated: false }), cwdOf: () => '/tmp/proj-2' },
      'sid-2',
    )
    s2.load('/tmp/proj-2/b.ts')
    expect(s2.state.value.kind).toBe('loading')
    expect(s2.state.value.kind === 'loading' ? s2.state.value.path : '').toBe('/tmp/proj-2/b.ts')
    await flushPromises()
    // S1 的 loader state 不被 S2 触达
    expect(loader.state.value.kind).toBe('diff')
  })
})

// ── ⑧ DiffReviewSheet 渲染（R3-1 rail / fold / truncated / session-DOM 单测承载）────

describe('DiffReviewSheet（rail 反查 / fold 边界 / 预览标注 / 会话切换）', () => {
  function patchOfLines(n: number): string {
    const lines = Array.from({ length: n }, (_, i) => `+line-${i + 1}`)
    return `@@ -1,${n} +1,${n} @@\n${lines.join('\n')}`
  }

  it('rail：反查 messages 含当前文件的最近 assistant——[t1{a,b},t2{a,c}] 打开 a → chips{a,c}、pressed a、徽标取 t2；不在任何 fileChanges → 恰 1 chip 无徽标', async () => {
    setCwd('/tmp/proj')
    holder.messagesRef.value = [
      assistantWithChangeset([
        { filePath: 'a.ts', status: 'modified', addLines: 1, delLines: 1 },
        { filePath: 'b.ts', status: 'added' },
      ]),
      assistantWithChangeset([
        { filePath: 'a.ts', status: 'modified', addLines: 2, delLines: 0 },
        { filePath: 'c.ts', status: 'deleted', delLines: 3 },
      ]),
    ]
    rpc.getDiff = vi.fn(async () => ({ patch: patchOfLines(2), binary: false }))
    wrapper = await mountDiffReview({ filePath: '/tmp/proj/a.ts' })
    // 反查命中 t2（最近含 a 的消息）→ rail = t2 的 fileChanges
    const chips = allBody('diff-review-rail')[0]?.querySelectorAll('button')
    expect(chips?.length).toBe(2)
    expect(bodyEl('diff-review-file-a.ts')?.getAttribute('aria-pressed')).toBe('true')
    expect(bodyEl('diff-review-file-c.ts')).not.toBeNull()
    // 徽标取 t2：a 的 +2 −0、c 的 −3（文件头行数同源）
    expect(bodyEl('diff-review-file-a.ts')?.textContent).toContain('M')
    // 关闭钮 emit close（footer 仅关闭）
    const closeBtn = bodyEl('diff-review-close')
    expect(closeBtn).not.toBeNull()
    closeBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushPromises()
    expect(wrapper!.emitted('close')).toHaveLength(1)

    // 不在任何 fileChanges → 恰 1 chip 无徽标（反查 miss 形态）
    wrapper!.unmount()
    document.body.innerHTML = ''
    rpc.getDiff = vi.fn(async () => ({ patch: patchOfLines(1), binary: false }))
    wrapper = await mountDiffReview({ filePath: '/tmp/proj/orphan.ts' })
    const single = allBody('diff-review-rail')[0]?.querySelectorAll('button')
    expect(single?.length).toBe(1)
    expect(bodyEl('diff-review-badge')).toBeNull()
  })

  it('fold：DIFF_FOLD_LINES=400 边界——400 行不折叠、401 行折叠、展开后全量', async () => {
    setCwd('/tmp/proj')
    holder.messagesRef.value = []
    // 400 行（hunk 头 + 399 行体）：不折叠
    rpc.getDiff = vi.fn(async () => ({ patch: patchOfLines(399), binary: false }))
    wrapper = await mountDiffReview({ filePath: 'a.ts' })
    expect(bodyEl('diff-review-expand')).toBeNull()
    const lines400 = document.body.querySelectorAll('.diff-view [data-line]').length
    expect(lines400).toBe(400)
    wrapper!.unmount()
    document.body.innerHTML = ''

    // 401 行：折叠（渲染行 ≤ 400）+ 展开全部 → 全量
    rpc.getDiff = vi.fn(async () => ({ patch: patchOfLines(400), binary: false }))
    wrapper = await mountDiffReview({ filePath: 'a.ts' })
    expect(bodyEl('diff-review-expand')).not.toBeNull()
    const linesFolded = document.body.querySelectorAll('.diff-view [data-line]').length
    expect(linesFolded).toBeLessThanOrEqual(400)
    await clickTestid('diff-review-expand')
    const linesFull = document.body.querySelectorAll('.diff-view [data-line]').length
    expect(linesFull).toBe(401)
    expect(bodyEl('diff-review-expand')).toBeNull()
  })

  it('truncated：预览态 truncated=true 渲染「内容已截断」标注；false 不渲染', async () => {
    setCwd('/tmp/proj')
    rpc.getDiff = vi.fn(async () => ({ patch: '', binary: false }))
    rpc.readFile = vi.fn(async () => ({ content: 'body-line', truncated: true }))
    wrapper = await mountDiffReview({ filePath: 'a.ts' })
    expect(bodyEl('diff-review-preview')?.textContent).toContain('body-line')
    expect(bodyEl('diff-review-truncated')?.textContent).toContain('内容已截断')
    // 中性预览文案（G8：不冒称「新文件」）
    expect(bodyEl('diff-review-state')?.textContent).toContain('无差异 · 显示文件内容')
    wrapper!.unmount()
    document.body.innerHTML = ''
    rpc.readFile = vi.fn(async () => ({ content: 'body-line', truncated: false }))
    wrapper = await mountDiffReview({ filePath: 'a.ts' })
    expect(bodyEl('diff-review-truncated')).toBeNull()
  })

  it('unmerged：变更集 unmerged 条目 U 徽标 aria-label = locale 键（防御性分支词表在场）', async () => {
    setCwd('/tmp/proj')
    holder.messagesRef.value = [assistantWithChangeset([{ filePath: 'conflict.ts', status: 'unmerged' }])]
    rpc.readFile = vi.fn(async () => ({ content: 'conflict-body', truncated: false }))
    wrapper = await mountDiffReview({ filePath: 'conflict.ts' })
    const badge = bodyEl('diff-review-badge')
    expect(badge).not.toBeNull()
    expect(badge!.getAttribute('aria-label')).toBe('未合并冲突')
    expect(badge!.textContent).toBe('U')
    // 直读预览态（不调 getDiff——A52 防御性死分支）
    expect(bodyEl('diff-review-preview')).not.toBeNull()
  })

  it('git-error 诚实降级（M1）：getDiff reject → 状态行出 gitErrorFallback 文案（非「无差异」）+ 错因摘要小字', async () => {
    setCwd('/tmp/proj')
    rpc.getDiff = vi.fn(async () => { throw new Error('path_not_allowed: outside session cwd') })
    rpc.readFile = vi.fn(async () => ({ content: 'fallback-body', truncated: false }))
    wrapper = await mountDiffReview({ filePath: 'a.ts' })
    const stateText = bodyEl('diff-review-state')?.textContent ?? ''
    expect(stateText).toContain('差异读取失败 · 显示文件内容')
    // 不冒称「无差异」（假断言修复点：git 错因整链可追溯）
    expect(stateText).not.toContain('无差异 · 显示文件内容')
    // 错因摘要小字（只读无动作，与状态行同帧呈现）
    expect(bodyEl('diff-review-git-error')?.textContent).toContain('path_not_allowed')
    // empty-diff 成因不受影响：仍出 previewNoDiff 原文案，无错因小字
    rpc.getDiff = vi.fn(async () => ({ patch: '', binary: false }))
    rpc.readFile = vi.fn(async () => ({ content: 'empty-body', truncated: false }))
    wrapper!.unmount()
    document.body.innerHTML = ''
    wrapper = await mountDiffReview({ filePath: 'a.ts' })
    expect(bodyEl('diff-review-state')?.textContent).toContain('无差异 · 显示文件内容')
    expect(bodyEl('diff-review-git-error')).toBeNull()
  })

  it('session：跨会话切换同帧收敛——DOM 不含上一会话路径与 rail 内容', async () => {
    setCwd('/tmp/proj')
    holder.messagesRef.value = [assistantWithChangeset([{ filePath: 'old-a.ts', status: 'modified' }])]
    rpc.getDiff = vi.fn(async () => ({ patch: patchOfLines(1), binary: false }))
    wrapper = await mountDiffReview({ sessionId: 'sid-s1', filePath: 'old-a.ts' })
    expect(bodyEl('diff-review-sheet')?.textContent).toContain('old-a.ts')
    // 切到 S2：messages 换分区 + 载荷换文件 → 同一 flush 内 loading，DOM 无 S1 路径
    holder.messagesRef.value = [assistantWithChangeset([{ filePath: 'new-b.ts', status: 'modified' }])]
    rpc.getDiff = vi.fn((): Promise<{ patch: string; binary: boolean }> => new Promise(() => {})) // S2 挂起（loading 态钉住）
    wrapper!.setProps({ sessionId: 'sid-s2', filePath: 'new-b.ts' })
    await nextTick()
    await flushPromises()
    const text = bodyEl('diff-review-sheet')?.textContent ?? ''
    expect(text).not.toContain('old-a.ts')
    expect(bodyEl('diff-review-file-new-b.ts')).not.toBeNull()
  })

  it('binary：git.diff binary → 二进制态（diff 行零渲染），切出再切回仍 binary', async () => {
    setCwd('/tmp/proj')
    holder.messagesRef.value = [assistantWithChangeset([
      { filePath: 'logo.png', status: 'modified' },
      { filePath: 'a.ts', status: 'modified' },
    ])]
    rpc.getDiff = vi.fn(async (_sid: string, path: string) =>
      path === 'logo.png' ? { patch: 'Binary files differ', binary: true } : { patch: patchOfLines(1), binary: false })
    wrapper = await mountDiffReview({ filePath: 'logo.png' })
    expect(bodyEl('diff-review-binary')?.textContent).toContain('二进制文件')
    expect(document.body.querySelector('.diff-view')).toBeNull()
    // 切到 a.ts（diff 态）再切回（binary 随文件重算）
    await clickTestid('diff-review-file-a.ts')
    expect(document.body.querySelector('.diff-view')).not.toBeNull()
    await clickTestid('diff-review-file-logo.png')
    expect(bodyEl('diff-review-binary')).not.toBeNull()
    expect(document.body.querySelector('.diff-view')).toBeNull()
  })

  it('重开复位（card-08-1）：展开态随关闭复位——关闭重开同一路径回折叠初值（防护不被重开路径绕过）', async () => {
    setCwd('/tmp/proj')
    holder.messagesRef.value = []
    rpc.getDiff = vi.fn(async () => ({ patch: patchOfLines(400), binary: false }))
    wrapper = await mountDiffReview({ filePath: 'a.ts' })
    expect(bodyEl('diff-review-expand')).not.toBeNull() // 首开：折叠 + 展开全部
    await clickTestid('diff-review-expand')
    expect(bodyEl('diff-review-expand')).toBeNull() // 正对照：展开后按钮消失
    // App.vue 常驻挂载关闭序列：载荷清空（open=false / sessionId='' / filePath=undefined）→ 重开同一路径
    await wrapper!.setProps({ open: false, sessionId: '', filePath: undefined })
    await flushPromises()
    await wrapper!.setProps({ open: true, sessionId: 'sid-review', filePath: 'a.ts' })
    await flushPromises(); await nextTick(); await flushPromises()
    // currentPath 未变（同路径重开）——复位由关闭边沿（watch open=false）承载
    expect(bodyEl('diff-review-expand')).not.toBeNull() // 回到折叠初值
    expect(document.body.querySelectorAll('.diff-view [data-line]').length).toBeLessThanOrEqual(400)
  })

  it('错误回执三段（card-05-3）：现象前缀 + code 映射原因 + 动作指引——errno 原文不直达用户', async () => {
    setCwd('/tmp/proj')
    holder.messagesRef.value = []
    const eisdir = Object.assign(new Error('EISDIR: illegal operation on a directory, read'), { code: 'EISDIR' })
    rpc.getDiff = vi.fn(async () => { throw eisdir })
    rpc.readFile = vi.fn(async () => { throw eisdir })
    wrapper = await mountDiffReview({ filePath: 'a.ts' })
    const err = bodyEl('diff-review-error')
    expect(err).not.toBeNull()
    expect(err?.textContent).toContain('无法加载差异') // 现象段
    expect(err?.textContent).toContain('路径是目录') // 原因段（code 映射）
    expect(err?.textContent).not.toContain('EISDIR') // errno 原文不直达用户
    expect(err?.textContent).toContain('可关闭后重试') // 动作段（页内关闭钮指引）
  })
})

// ── ⑨ changeset-markdown-env（R3-1 basename / 恒等 单测承载，G10 / R-②-1）──────────

describe('changeset-markdown-env（双集合 + Set 引用记忆）', () => {
  function envOf(messages: Message[]) {
    const source = ref<Message[]>(messages)
    return createChangesetMarkdownEnv(source)
  }

  it('basename：双集合——含 / 路径入 filePaths、根级变更文件 basename 入 localFiles；空变更集两空集', () => {
    const env = envOf([
      assistantWithChangeset([
        { filePath: 'src/app.ts', status: 'modified' },
        { filePath: 'README.md', status: 'modified' },
      ]),
    ])
    expect([...env.value.filePaths].sort()).toEqual(['README.md', 'src/app.ts'])
    expect([...env.value.localFiles].sort()).toEqual(['README.md', 'app.ts'])

    // 空变更集：两空 Set（collectPathHits 对空集关闭识别——与空 env 形态逐字相等）
    const empty = envOf([{ id: 'm-x', role: 'assistant', content: '', status: 'complete', timestamp: 1 }])
    expect(empty.value.filePaths.size).toBe(0)
    expect(empty.value.localFiles.size).toBe(0)
  })

  it('恒等：同 messages 引用两读 toBe；流式 delta 重建数组仍 toBe；新增文件 not.toBe 且旧 Set 不被原地改', async () => {
    const source = ref<Message[]>([assistantWithChangeset([{ filePath: 'src/app.ts', status: 'modified' }])])
    const env = createChangesetMarkdownEnv(source)
    const first = env.value
    expect(env.value).toBe(first) // computed 缓存
    expect(env.value.filePaths).toBe(first.filePaths)
    // 流式 delta：messages 数组重建但 fileChanges 内容不变 → Set 引用恒等（isCacheStable 不失稳）
    source.value = [...source.value]
    expect(env.value.filePaths).toBe(first.filePaths)
    expect(env.value.localFiles).toBe(first.localFiles)
    // 变更集新增文件 → 新 Set 引用；旧 Set 不被原地改
    const oldFilePaths = first.filePaths
    source.value = [assistantWithChangeset([{ filePath: 'src/app.ts', status: 'modified' }, { filePath: 'README.md', status: 'modified' }])]
    const second = env.value
    expect(second.filePaths).not.toBe(oldFilePaths)
    expect([...oldFilePaths]).toEqual(['src/app.ts'])
    // 引用恒等 = 增量缓存不失稳的机理层保证：isCacheStable（markdown-incremental，模块
    // 私有）按 env 三项引用比较（c.envFilePaths !== env?.filePaths …）——Set 引用不变 →
    // 比较恒假 → 前缀缓存保留、前缀段引用跨帧不变；Set 换引用 → 判定失稳就地重置。
    // 本层锁「env 引用恒等」，比较器行为由 ui 包 markdown-incremental 测试承载。
  })

  it('键无碰撞（card-03-2）：含换行路径与两普通路径映射不同键——集合实际已变时不得复用旧 Set', () => {
    // 旧键形 [..].sort().join('\n') 使 [a, b] 与 ["a\nb"] 同键——白名单口径与变更集不符
    const source = ref<Message[]>([
      assistantWithChangeset([{ filePath: 'a', status: 'modified' }, { filePath: 'b', status: 'modified' }]),
    ])
    const env = createChangesetMarkdownEnv(source)
    const first = env.value
    // 变更集变为单条含换行路径（POSIX 合法文件名）：键必须变化，重喆集合
    source.value = [assistantWithChangeset([{ filePath: 'a\nb', status: 'modified' }])]
    const second = env.value
    expect(second.filePaths).not.toBe(first.filePaths)
    expect([...second.filePaths]).toEqual(['a\nb'])
    expect([...second.localFiles]).toEqual(['a\nb']) // basename 无 / 即原样
    // 正向：同集合重建数组仍复用（JSON 键不改恒等语义）
    source.value = [...source.value]
    expect(env.value.filePaths).toBe(second.filePaths)
  })
})

// ── ⑩ deps detail 路由与 loadFileCandidates（R3-1 deps 半；G7 / G10 / R-②-1）───────

describe('MobileMessageStream deps（detail 路由与变更集候选）', () => {
  function depsOf(wrapper: VueWrapper): {
    openDrawer: (tab: string, opts?: { toolCallId?: string; toolCallSiblingIds?: readonly string[]; filePath?: string }) => void
    loadFileCandidates: (sid: string, basename?: string) => Array<{ path: string; name: string; type: string }>
  } {
    const instance = (wrapper.vm as unknown as { $: { provides: Record<symbol, unknown> } }).$
    return instance.provides[ChatViewDepsKey as symbol] as never
  }

  it('deps：openDrawer("detail") 变更集白名单——命中开 diffReview（相对与绝对均命中）；不命中不开（不造空 Sheet）', () => {
    setCwd('/tmp/proj')
    holder.messagesRef.value = [assistantWithChangeset([{ filePath: 'src/app.ts', status: 'modified' }])]
    wrapper = mount(MobileMessageStream, {
      props: { sessionId: 'sid-review' },
      global: { plugins: [i18n] },
      attachTo: document.body,
    })
    const deps = depsOf(wrapper)
    // 相对形态（变更集卡文件行 / 卡头 / .md-filepath）
    deps.openDrawer('detail', { filePath: 'src/app.ts' })
    expect(sheetState.value?.name).toBe('diffReview')
    expect(sheetState.value?.name === 'diffReview' ? sheetState.value.payload : null).toEqual({ sessionId: 'sid-review', filePath: 'src/app.ts' })
    closeSheet()
    // 绝对形态（Markdown ④路相对 href 经 resolveHrefPath）——cwd 相对化后命中
    deps.openDrawer('detail', { filePath: '/tmp/proj/src/app.ts' })
    expect(sheetState.value?.name).toBe('diffReview')
    closeSheet()
    // 不命中：不开（spec §10.10 不造空 Sheet）
    deps.openDrawer('detail', { filePath: 'package.json' })
    deps.openDrawer('detail', { filePath: '/etc/hosts' })
    deps.openDrawer('detail', {})
    expect(sheetState.value).toBeNull()
  })

  it('deps：loadFileCandidates 从当前变更集返回候选——basename 匹配 / 无 basename 全量（R-②-1）', () => {
    holder.messagesRef.value = [assistantWithChangeset([
      { filePath: 'src/app.ts', status: 'modified' },
      { filePath: 'README.md', status: 'modified' },
    ])]
    wrapper = mount(MobileMessageStream, {
      props: { sessionId: 'sid-review' },
      global: { plugins: [i18n] },
      attachTo: document.body,
    })
    const deps = depsOf(wrapper)
    // 裸 basename 命中根级变更文件（歧义浮层候选源）
    const readme = deps.loadFileCandidates('sid-review', 'README.md')
    expect(readme).toEqual([{ path: 'README.md', name: 'README.md', type: 'file' }])
    // 无 basename = 全量
    const all = deps.loadFileCandidates('sid-review')
    expect(all.map((c) => c.path).sort()).toEqual(['README.md', 'src/app.ts'])
    // 不在变更集的 basename → 空候选（不造假入口）
    expect(deps.loadFileCandidates('sid-review', 'package.json')).toEqual([])
  })
})
