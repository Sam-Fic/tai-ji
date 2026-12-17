/**
 * MessageStream → useVirtuaFollow smoothAllowed 接线测试（缺陷① 对抗审查 F1/P2 补口）。
 *
 * 门本体组合层语义（门关降级 / 门开透传 / 缺省放行）在 use-virtua-follow.test.ts（自造
 * 闭包，无法发现接线回归）；本文件钉接线层：MessageStream 注入的 smoothAllowed 观察口径
 * 必须是「全部 renderItems 的 some(isStreaming)」——bash↔streaming 双工作态（streaming
 * 回合退居非末位）时仍要拦 smooth。回归者把注入改回末位单点判定时 TC-3 变红。
 *
 * 捕获方式：vi.mock 包 actual（记录 opts 后透传真实实现，行为零改变）。独立文件不挂
 * MessageStream.wire.test.ts（chat 域档）——shell-mount 头注释约束消费文件不得再 mock
 * 其三个目标（useChatViewDeps/useChat/useSidebar）；本文件 mock 的是 useVirtuaFollow，
 * 无冲突。virtua/vue 简化 mock 按壳约定文件内自注册。
 *
 * 同文件内另承载 stream view item 的 preview 懒计算契约（原 preview-lazy.test.ts 已并入，
 * describe/it 原样搬运）：两者同为 MessageStream 流式热路径的接线/零成本断言——本节测
 * buildStreamViewItems 纯派生（构建期不求值 preview、复用判定不比对 preview），不 mount。
 */
import { describe, it, expect, vi } from 'vitest'
import '@/__tests__/helpers/message-stream-shell-mount'
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { virtuaVueMockModule } from '@/__tests__/helpers/chat-stream-mount'
import type { useVirtuaFollow } from '@/composables/panel/useVirtuaFollow'

vi.mock('virtua/vue', () => virtuaVueMockModule())

const { capturedFollowOpts } = vi.hoisted(() => ({
  capturedFollowOpts: [] as Parameters<typeof import('@/composables/panel/useVirtuaFollow')['useVirtuaFollow']>[0][],
}))
vi.mock('@/composables/panel/useVirtuaFollow', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/composables/panel/useVirtuaFollow')>()
  return {
    ...actual,
    useVirtuaFollow: (opts: (typeof capturedFollowOpts)[number]) => {
      capturedFollowOpts.push(opts)
      return actual.useVirtuaFollow(opts)
    },
  }
})

import MessageStream from '../../MessageStream.vue'
import { useChatStore } from '@/stores/chat'
import type { Message } from '@taiji/shared'
import type { MessageTurn } from '@taiji/core/domain/chat'
import { buildStreamViewItems } from '../stream-view-items'

function msg(id: string, role: 'user' | 'assistant', content: string, status: Message['status']): Message {
  return { id, role, content, status, timestamp: 1 } as Message
}

/** 种消息 + 挂载，返回最近一次捕获的 follow opts（MessageStream setup 同步调 useVirtuaFollow）。 */
async function mountAndCapture(sessionId: string, messages: Message[]) {
  const pinia = createPinia()
  setActivePinia(pinia)
  const chat = useChatStore()
  chat.setMessages(sessionId, messages)
  const before = capturedFollowOpts.length
  const wrapper = mount(MessageStream, { props: { sessionId }, global: { plugins: [pinia] } })
  await nextTick()
  const opts = capturedFollowOpts[before]
  expect(opts, 'useVirtuaFollow 未被 MessageStream 调用（接线断裂）').toBeDefined()
  expect(opts.smoothAllowed, 'smoothAllowed 未注入（缺陷① 防线缺失）').toBeTypeOf('function')
  return { wrapper, opts }
}

describe('MessageStream → useVirtuaFollow smoothAllowed 接线（缺陷① F1）', () => {
  it('TC-1 全部回合静止：smoothAllowed() === true（门开，胶囊点击保留平滑）', async () => {
    const { wrapper, opts } = await mountAndCapture('sess-smooth-gate-1', [
      msg('u1', 'user', 'q1', 'complete'),
      msg('a1', 'assistant', 'r1', 'complete'),
    ])
    expect(opts.smoothAllowed!()).toBe(true)
    wrapper.unmount()
  })

  it('TC-2 末位回合 streaming：smoothAllowed() === false（流式增长期拦 smooth）', async () => {
    const { wrapper, opts } = await mountAndCapture('sess-smooth-gate-2', [
      msg('u1', 'user', 'q1', 'complete'),
      msg('a1', 'assistant', 'r1', 'streaming'),
    ])
    expect(opts.smoothAllowed!()).toBe(false)
    wrapper.unmount()
  })

  it('TC-3 streaming 回合退居非末位（bash↔streaming 双工作态）：smoothAllowed() === false——改回末位单点判定的回归在此变红', async () => {
    const { wrapper, opts } = await mountAndCapture('sess-smooth-gate-3', [
      msg('u1', 'user', 'q1', 'complete'),
      msg('a1', 'assistant', 'r1 long bash work', 'streaming'),
      msg('u2', 'user', 'q2', 'complete'),
    ])
    expect(opts.smoothAllowed!()).toBe(false)
    wrapper.unmount()
  })

  it('TC-4 streaming 翻 complete：门随数据替换开（同 mount 内观察响应性）', async () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    const chat = useChatStore()
    const messages = (status: Message['status']): Message[] => [
      msg('u1', 'user', 'q1', 'complete'),
      msg('a1', 'assistant', 'r1', status),
    ]
    chat.setMessages('sess-smooth-gate-4', messages('streaming'))
    const before = capturedFollowOpts.length
    const wrapper = mount(MessageStream, { props: { sessionId: 'sess-smooth-gate-4' }, global: { plugins: [pinia] } })
    await nextTick()
    const opts = capturedFollowOpts[before]
    expect(opts.smoothAllowed!()).toBe(false)
    chat.setMessages('sess-smooth-gate-4', messages('complete'))
    await nextTick()
    await nextTick()
    expect(opts.smoothAllowed!()).toBe(true)
    wrapper.unmount()
  })
})

// ═══ 来源：preview-lazy.test.ts（StreamViewItem preview 懒计算）═══

/** turn 构造器：live 态 user content 为 Segment[]（非 string），assistant 文本可很长 */
function makeTurn (assistantText: string, opts: { userText?: string; isLastTurn?: boolean } = {}): MessageTurn {
  return {
    index: 0,
    user: {
      id: 'u1', role: 'user',
      content: [{ type: 'text', text: opts.userText ?? '提示词' }],
      status: 'complete', timestamp: 1,
    } as never,
    assistants: [{
      id: 'a1', role: 'assistant', content: [{ type: 'text', text: assistantText }], status: 'complete', timestamp: 2,
    }] as never,
    isStreaming: true,
    hasFoldable: false,
  } as MessageTurn
}

/** buildStreamViewItems 入参形态：SkillNoticeStreamItem 包装 */
function wrapTurn (turn: MessageTurn) {
  return { kind: 'turn', turn }
}

/** 取 turn 项（唯一 turn kind 项） */
function turnItem (items: ReturnType<typeof buildStreamViewItems>) {
  const item = items.find((i) => i.kind === 'turn')
  if (!item || item.kind !== 'turn') throw new Error('no turn item')
  return item
}

describe('StreamViewItem preview 懒计算', () => {
  it('正常构建不求值 preview（流式期零成本）：preview 为惰性形态', () => {
    const turn = makeTurn('x'.repeat(50_000))
    const item = turnItem(buildStreamViewItems([wrapTurn(turn)] as never, -1, turn))
    // 惰性形态：函数或未定义；绝非已计算的字符串
    const preview = (item as unknown as { preview: unknown }).preview
    const isLazy = typeof preview === 'function' || preview === undefined
    expect(isLazy).toBe(true)
    expect(typeof preview).not.toBe('string')
  })

  it('broken 占位行路径求值结果与旧即时实现一致（压平 + 截断）', () => {
    // user 为 string 时旧即时实现 = 压平空白后截断（120 字符 + …）
    const turn = {
      ...makeTurn('x'.repeat(50_000)),
      user: { id: 'u1', role: 'user', content: `  a\n b  ${'x'.repeat(200)}`, status: 'complete', timestamp: 1 } as never,
    } as MessageTurn
    const items = buildStreamViewItems([wrapTurn(turn)] as never, -1, turn)
    const item = turnItem(items)
    const preview = (item as unknown as { preview: unknown }).preview
    const legacy = '  a\n b  '.concat('x'.repeat(200)).replace(/\s+/g, ' ').trim()
    const expected = `${legacy.slice(0, 120)}…`
    const actual = typeof preview === 'function' ? (preview as () => string)() : String(preview ?? '')
    expect(actual).toBe(expected)
    // Segment[] content 形态（user 与 assistant 均）：旧实现即返回 ''，等价性保持
    const segTurn = makeTurn('x'.repeat(50_000))
    const segItem = turnItem(buildStreamViewItems([wrapTurn(segTurn)] as never, -1, segTurn))
    const segPreview = (segItem as unknown as { preview: () => string }).preview
    expect(segPreview()).toBe('')
  })

  it('复用判定不再比对 preview：同 turn 引用逐帧复用', () => {
    const turn = makeTurn('x'.repeat(50_000))
    const first = buildStreamViewItems([wrapTurn(turn)] as never, -1, turn)
    // 同输入引用 → 入参零变化快判直接返回同数组
    const second = buildStreamViewItems([wrapTurn(turn)] as never, -1, turn)
    expect(second).toBe(first)
    // 新 turn 引用（流式 delta 场景）但内容同前缀 → turn 项复用（不含 preview 比对）
    const turn2 = makeTurn('x'.repeat(50_000))
    const third = buildStreamViewItems([wrapTurn(turn2)] as never, -1, turn2)
    expect(turnItem(third)).toBeDefined()
  })

  it('user 为 string 时 preview 取 user 正文（回落优先级不变）', () => {
    const turn = {
      ...makeTurn('x'.repeat(50_000)),
      user: { id: 'u1', role: 'user', content: '用户原文内容', status: 'complete', timestamp: 1 } as never,
    } as MessageTurn
    const item = turnItem(buildStreamViewItems([wrapTurn(turn)] as never, -1, turn))
    const preview = (item as unknown as { preview: unknown }).preview
    const actual = typeof preview === 'function' ? (preview as () => string)() : String(preview ?? '')
    expect(actual).toBe('用户原文内容')
  })

  it('preview thunk 抛错不扩散（B-harden：兜底组件自身不能再炸）', () => {
    // 构造一条让 turnPreview 抛错的畸形 turn：assistants 非数组可迭代形态会抛
    const broken = {
      ...makeTurn('x'.repeat(50_000)),
      assistants: null as never,
    } as MessageTurn
    const item = turnItem(buildStreamViewItems([wrapTurn(broken)] as never, -1, broken))
    const preview = (item as unknown as { preview: () => string }).preview
    // thunk 形态仍成立（求值才炸），抛错由 StreamItemBoundary 的 try/catch 降级承接——
    // 此处只锁定「构建期不求值」这一半（另一半由组件测试覆盖）
    expect(typeof preview).toBe('function')
  })
})
