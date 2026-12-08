import { beforeEach, describe, expect, it, vi } from 'vitest'

const { loggerMock } = vi.hoisted(() => ({
  loggerMock: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))
vi.mock('@zhushanwen/pi-extension-logger', () => ({ getLogger: () => loggerMock }))

import registerExtension from '../index'
import type { ExtensionAPI, ExtensionContext, InputEvent } from '@earendil-works/pi-coding-agent'

const UUID = 'u-123e4567-e89b-12d3-a456-426614174000'
const OTHER_UUID = 'u-123e4567-e89b-12d3-a456-426614174111'
const marker = (uuid: string): string => `<!--taiji:msg:${uuid}-->`
/** 上限压测的提交数（远超实现上限即可；断言从观察到的拒新 warn 数推导，不复制上限魔数）。 */
const OVERCAP_INPUT_COUNT = 40

/** pi 持久化的 user message 形态（content 为 text 块数组；文本 = input 钩子 transform 后的提交文本）。 */
const userMessage = (text: string): { role: string; content: Array<{ type: string; text: string }> } => ({
  role: 'user',
  content: [{ type: 'text', text }],
})

interface Harness {
  input: (text: string, source?: string) => unknown
  fire: (event: string, payload?: unknown, ctx?: unknown) => unknown
  appendEntry: ReturnType<typeof vi.fn>
}

/** leafCtx：宿主只带 getLeafId 的桩形态；entriesCtx：pi 1.0.0 实装形态（对象身份反查）。 */
const leafCtx = (leafId: string | null): unknown =>
  ({ sessionManager: { getLeafId: () => leafId } }) as unknown as ExtensionContext

function createHarness(): Harness {
  const handlers = new Map<string, Array<(event: unknown, ctx?: unknown) => unknown>>()
  const appendEntry = vi.fn()
  const pi = {
    registerCommand: vi.fn(),
    appendEntry,
    on: (event: string, handler: (e: unknown, ctx?: unknown) => unknown) => {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
      return () => {}
    },
  } as unknown as ExtensionAPI
  registerExtension(pi)
  const fire = (event: string, payload: unknown = {}, ctx: unknown = leafCtx(null)): unknown => {
    let result: unknown
    for (const handler of handlers.get(event) ?? []) result = handler(payload, ctx)
    return result
  }
  return {
    input: (text: string, source = 'rpc') => fire('input', { type: 'input', text, source } satisfies InputEvent),
    fire,
    appendEntry,
  }
}

// 每个用例经 createHarness() 重建注册 = 全新闭包状态（§2.3 闭包状态隔离），无需显式重置。
beforeEach(() => {
  vi.clearAllMocks()
})

describe('msg-id-mapper U1 写入恢复', () => {
  it('input 剥离全部标记并保留最后一个 clientUuid', () => {
    const h = createHarness()
    expect(h.input(`task ${marker(UUID)}${marker(OTHER_UUID)}`)).toEqual({ action: 'transform', text: 'task' })
    h.fire('message_end', { type: 'message_end', message: userMessage('task') })
    h.fire('message_start', { type: 'message_start', message: { role: 'assistant' } }, leafCtx('user-entry'))
    expect(h.appendEntry).toHaveBeenCalledWith('taiji.client-msg-id', {
      clientUuid: OTHER_UUID,
      userEntryId: 'user-entry',
    })
  })

  it('无标记、非 rpc 与畸形标记不进入 pending', () => {
    const h = createHarness()
    expect(h.input('plain prompt')).toEqual({ action: 'continue' })
    expect(h.input(`task ${marker(UUID)}`, 'interactive')).toEqual({ action: 'continue' })
    expect(h.input(`task ${marker('u-abc')}`)).toEqual({ action: 'continue' })
    h.fire('message_end', { type: 'message_end', message: userMessage('plain prompt') })
    h.fire('message_start', { type: 'message_start', message: { role: 'assistant' } }, leafCtx('user-entry'))
    expect(h.appendEntry).not.toHaveBeenCalled()
  })

  it('pi 改写落盘文本（摘要不命中）仍按队列顺序捕获：图片提示追加形态', () => {
    const h = createHarness()
    h.input(`task ${marker(UUID)}`)
    // pi 1.0.0 在 input 钩子后给带图提示追加归一化提示（RV2-3 真机形态；PS-109 锚点 =
    // _normalizePromptImages 的 hints 尾附，提示文案形态见 formatDimensionNote）→ 落盘文本摘要 ≠ 提交摘要
    h.fire('message_end', { type: 'message_end', message: userMessage('task\n\n[Image: original 2400x2400, displayed at 2000x2000]') })
    h.fire('agent_end', { type: 'agent_end', messages: [] }, leafCtx('user-entry'))
    expect(h.appendEntry).toHaveBeenCalledTimes(1)
    expect(h.appendEntry).toHaveBeenCalledWith('taiji.client-msg-id', { clientUuid: UUID, userEntryId: 'user-entry' })
  })

  it('队列空时无标记落盘消息为 no-op（无槽可补，不写映射）', () => {
    const h = createHarness()
    expect(h.input('plain prompt')).toEqual({ action: 'continue' })
    h.fire('message_end', { type: 'message_end', message: userMessage('plain prompt') })
    h.fire('message_start', { type: 'message_start', message: { role: 'assistant' } }, leafCtx('user-entry'))
    expect(h.appendEntry).not.toHaveBeenCalled()
  })

  it('agent_end 是 abort 兜底，成功后重复钩子不重复写', () => {
    const h = createHarness()
    h.input(`task ${marker(UUID)}`)
    h.fire('message_end', { type: 'message_end', message: userMessage('task') })
    h.fire('agent_end', { type: 'agent_end', messages: [] }, leafCtx('user-entry'))
    h.fire('agent_end', { type: 'agent_end', messages: [] }, leafCtx('later-entry'))
    expect(h.appendEntry).toHaveBeenCalledTimes(1)
  })

  it('appendEntry 抛错时保留 pending，下一钩子幂等重试', () => {
    const h = createHarness()
    h.input(`task ${marker(UUID)}`)
    h.fire('message_end', { type: 'message_end', message: userMessage('task') })
    h.appendEntry.mockImplementationOnce(() => { throw new Error('append failed') })
    h.fire('message_start', { type: 'message_start', message: { role: 'assistant' } }, leafCtx('user-entry'))
    expect(loggerMock.error).toHaveBeenCalledWith('flush error', { detail: expect.stringContaining('append failed') })
    h.fire('turn_end', { type: 'turn_end' }, leafCtx('user-entry'))
    expect(h.appendEntry).toHaveBeenCalledTimes(2)
    expect(h.appendEntry).toHaveBeenLastCalledWith('taiji.client-msg-id', {
      clientUuid: UUID,
      userEntryId: 'user-entry',
    })
  })

  it('index 注册链只保留 msg-id-mapper 的 message_end/agent_end 钩子', () => {
    const on = vi.fn((_event: string) => () => {})
    const pi = {
      registerCommand: vi.fn(),
      appendEntry: vi.fn(),
      on,
    } as unknown as ExtensionAPI
    registerExtension(pi)
    expect(on.mock.calls.filter(([event]) => event === 'message_end')).toHaveLength(1)
    expect(on.mock.calls.filter(([event]) => event === 'agent_end')).toHaveLength(1)
  })

  it('流式中排队多条 prompt：按队列序各归其主（FIFO 不被末个覆盖）', () => {
    const h = createHarness()
    // pi 1.0.0 prompt()：两次 input 钩子先于任一 user entry 落盘
    h.input(`first ${marker(UUID)}`)
    h.input(`second ${marker(OTHER_UUID)}`)
    // 排队消息按序发 user message_end（提交文本各归各的落盘消息，摘要按序捕获）
    h.fire('message_end', { type: 'message_end', message: userMessage('first') })
    h.fire('message_end', { type: 'message_end', message: userMessage('second') })
    // 两次 flush（宿主无 getEntries → leaf 代理逐项消费，队列序与落盘顺序对齐）
    h.fire('message_start', { type: 'message_start' }, leafCtx('entry-A'))
    h.fire('message_start', { type: 'message_start' }, leafCtx('entry-B'))
    expect(h.appendEntry).toHaveBeenCalledTimes(2)
    expect(h.appendEntry).toHaveBeenNthCalledWith(1, 'taiji.client-msg-id', { clientUuid: UUID, userEntryId: 'entry-A' })
    expect(h.appendEntry).toHaveBeenNthCalledWith(2, 'taiji.client-msg-id', { clientUuid: OTHER_UUID, userEntryId: 'entry-B' })
  })

  it('宿主带 getEntries 时按对象身份反查精确 entry id，不再依赖 leaf 代理', () => {
    const handlers = new Map<string, Array<(event: unknown, ctx?: unknown) => unknown>>()
    const appendEntry = vi.fn()
    const pi = {
      registerCommand: vi.fn(),
      appendEntry,
      on: (event: string, handler: (e: unknown, ctx?: unknown) => unknown) => {
        const list = handlers.get(event) ?? []
        list.push(handler)
        handlers.set(event, list)
        return () => {}
      },
    } as unknown as ExtensionAPI
    registerExtension(pi)
    const fire = (event: string, payload: unknown, ctx: unknown): void => {
      for (const handler of handlers.get(event) ?? []) handler(payload, ctx)
    }
    const entryA = { id: 'real-entry-A', message: userMessage('first') }
    const entryB = { id: 'real-entry-B', message: userMessage('second') }
    // leaf 故意指向「别的东西」（pi 排队形态下 getLeafId 不可信）
    const ctx = { sessionManager: { getLeafId: () => 'some-other-entry', getEntries: () => [entryA, entryB] } }
    fire('input', { type: 'input', source: 'rpc', text: `first ${marker(UUID)}` }, ctx)
    fire('input', { type: 'input', source: 'rpc', text: `second ${marker(OTHER_UUID)}` }, ctx)
    fire('message_end', { type: 'message_end', message: entryA.message }, ctx)
    fire('message_end', { type: 'message_end', message: entryB.message }, ctx)
    fire('message_start', { type: 'message_start' }, ctx)
    fire('message_start', { type: 'message_start' }, ctx)
    expect(appendEntry).toHaveBeenCalledTimes(2)
    expect(appendEntry).toHaveBeenNthCalledWith(1, 'taiji.client-msg-id', { clientUuid: UUID, userEntryId: 'real-entry-A' })
    expect(appendEntry).toHaveBeenNthCalledWith(2, 'taiji.client-msg-id', { clientUuid: OTHER_UUID, userEntryId: 'real-entry-B' })
  })

  it('带 getEntries 但身份未命中（entry 尚未落盘）时保留队列等下一钩子，不退回 leaf', () => {
    const handlers = new Map<string, Array<(event: unknown, ctx?: unknown) => unknown>>()
    const appendEntry = vi.fn()
    const pi = {
      registerCommand: vi.fn(),
      appendEntry,
      on: (event: string, handler: (e: unknown, ctx?: unknown) => unknown) => {
        const list = handlers.get(event) ?? []
        list.push(handler)
        handlers.set(event, list)
        return () => {}
      },
    } as unknown as ExtensionAPI
    registerExtension(pi)
    const fire = (event: string, payload: unknown, ctx: unknown): void => {
      for (const handler of handlers.get(event) ?? []) handler(payload, ctx)
    }
    const message = userMessage('task')
    const emptyCtx = { sessionManager: { getLeafId: () => 'stale-leaf', getEntries: () => [] } }
    fire('input', { type: 'input', source: 'rpc', text: `task ${marker(UUID)}` }, emptyCtx)
    fire('message_end', { type: 'message_end', message }, emptyCtx)
    fire('message_start', { type: 'message_start' }, emptyCtx)
    expect(appendEntry).not.toHaveBeenCalled()
    // 落盘完成后身份命中
    const entry = { id: 'real-entry', message }
    const readyCtx = { sessionManager: { getLeafId: () => 'whatever', getEntries: () => [entry] } }
    fire('turn_end', { type: 'turn_end' }, readyCtx)
    expect(appendEntry).toHaveBeenCalledTimes(1)
    expect(appendEntry).toHaveBeenCalledWith('taiji.client-msg-id', { clientUuid: UUID, userEntryId: 'real-entry' })
  })

  it('无摘要证据的落盘消息按队列顺序捕获队头（顺序捕获为主，RV2-3）', () => {
    const h = createHarness()
    h.input(`task ${marker(UUID)}`)
    h.fire('message_end', { type: 'message_end', message: userMessage('unmarked local input') })
    h.fire('message_start', { type: 'message_start' }, leafCtx('entry-A'))
    // 顺序捕获兜底把队头绑到本条落盘消息（taiji 全量 rpc 提示均带标记，无标记落盘只出现在
    // 摘要被 pi 改写的形态；摘要无证据时按序绑定 = pre-RV3 基线行为）
    expect(h.appendEntry).toHaveBeenCalledTimes(1)
    expect(h.appendEntry).toHaveBeenCalledWith('taiji.client-msg-id', { clientUuid: UUID, userEntryId: 'entry-A' })
  })
})

describe('msg-id-mapper 幽灵防护（prune RV2-3/RV2-4 重做：惰性跳头 + 队列上限）', () => {
  it('永不落盘的队头（pi 拒绝 prompt）被更深的精确匹配证伪：跳过并清除，后继映射不错位', () => {
    const h = createHarness()
    h.input(`first ${marker(UUID)}`) // 提交后 pi 拒绝（无模型 / 无凭据）：永不落盘
    h.input(`second ${marker(OTHER_UUID)}`)
    h.fire('message_end', { type: 'message_end', message: userMessage('second') })
    h.fire('message_start', { type: 'message_start' }, leafCtx('entry-second'))
    expect(h.appendEntry).toHaveBeenCalledTimes(1)
    expect(h.appendEntry).toHaveBeenCalledWith('taiji.client-msg-id', { clientUuid: OTHER_UUID, userEntryId: 'entry-second' })
    // 幽灵清除有可观察痕迹（惰性跳头 warn 一次）
    expect(loggerMock.warn).toHaveBeenCalledTimes(1)
    expect(String(loggerMock.warn.mock.calls[0]?.[0])).toContain('purged ghost pending mappings')
    // 清除后后继落盘照常各归其主
    h.input(`third ${marker(UUID)}`)
    h.fire('message_end', { type: 'message_end', message: userMessage('third') })
    h.fire('message_start', { type: 'message_start' }, leafCtx('entry-third'))
    expect(h.appendEntry).toHaveBeenLastCalledWith('taiji.client-msg-id', { clientUuid: UUID, userEntryId: 'entry-third' })
  })

  it('撤销重投的重复条目：真实落盘消息绑到最近一条同摘要条目，重投原条目成幽灵', () => {
    const h = createHarness()
    h.input(`p2 ${marker(UUID)}`) // 排队 P2
    h.input(`p3 ${marker(OTHER_UUID)}`) // 排队 P3
    h.input(`p3 ${marker(OTHER_UUID)}`) // 撤销 P2 → clear_queue 全收 → P3 以原 id 重投 → 再次入队
    h.fire('message_end', { type: 'message_end', message: userMessage('p3') })
    h.fire('message_start', { type: 'message_start' }, leafCtx('entry-p3'))
    expect(h.appendEntry).toHaveBeenCalledTimes(1)
    expect(h.appendEntry).toHaveBeenCalledWith('taiji.client-msg-id', { clientUuid: OTHER_UUID, userEntryId: 'entry-p3' })
  })

  it('无 turn 计数清除：幽灵在无匹配证据时不随 turn 边界消失（RV2-4：合法排队项可跨 k 个边界）', () => {
    const h = createHarness()
    // one-at-a-time steering：第 3 条 steer 要跨 3 个 turn_end 才落盘——任何按边界计数的
    // 清除窗都会误清；顺序捕获 + 惰性跳头下幽灵只在更深的精确匹配出现时才清除
    h.input(`first ${marker(UUID)}`)
    h.input(`second ${marker(OTHER_UUID)}`)
    for (let boundary = 0; boundary < 6; boundary += 1) {
      h.fire('turn_end', { type: 'turn_end' })
      h.fire('agent_end', { type: 'agent_end', messages: [] })
    }
    expect(h.appendEntry).not.toHaveBeenCalled()
    expect(loggerMock.warn).not.toHaveBeenCalled()
    // 落盘后两条各归其主（无幽灵误清、无错位）
    h.fire('message_end', { type: 'message_end', message: userMessage('first') })
    h.fire('message_end', { type: 'message_end', message: userMessage('second') })
    h.fire('message_start', { type: 'message_start' }, leafCtx('entry-A'))
    h.fire('message_start', { type: 'message_start' }, leafCtx('entry-B'))
    expect(h.appendEntry).toHaveBeenNthCalledWith(1, 'taiji.client-msg-id', { clientUuid: UUID, userEntryId: 'entry-A' })
    expect(h.appendEntry).toHaveBeenNthCalledWith(2, 'taiji.client-msg-id', { clientUuid: OTHER_UUID, userEntryId: 'entry-B' })
  })

  it('队列长度上限：触顶后拒新（warn + 不入队），映射总量与拒绝数守恒', () => {
    const h = createHarness()
    const total = OVERCAP_INPUT_COUNT
    for (let index = 0; index < total; index += 1) h.input(`p${index} ${marker(UUID)}`)
    // 拒新可观察痕迹：cap warn 逐次留痕；映射写入总量 = 提交数 - 拒绝数（上限值不进断言，
    // 由实现单源决定）
    const capWarns = loggerMock.warn.mock.calls.filter((call) => String(call[0]).includes('queue at cap')).length
    expect(capWarns).toBeGreaterThan(0)
    for (let index = 0; index < total; index += 1) {
      h.fire('message_end', { type: 'message_end', message: userMessage(`p${index}`) })
      h.fire('message_start', { type: 'message_start' }, leafCtx(`entry-${index}`))
    }
    expect(h.appendEntry).toHaveBeenCalledTimes(total - capWarns)
  })
})

describe('msg-id-mapper 归属证据门槛（steer/followUp 注入与排队 prompt 交错）', () => {
  /** 排队提交的 input 事件：流式中提交（pi 只在流式时向 input 钩子传 streamingBehavior）。 */
  const queuedInput = (text: string, streamingBehavior: 'steer' | 'followUp'): InputEvent => ({
    type: 'input',
    source: 'rpc',
    text,
    streamingBehavior,
  })

  it('steer 注入先于排队 followUp prompt 落盘：注入消息不抢队头身份，排队 prompt 落盘后各归其主', () => {
    const h = createHarness()
    // 流式中排队的 RPC prompt P：入队记录投递形态（streamingBehavior = followUp）
    h.fire('input', queuedInput(`queued prompt ${marker(UUID)}`, 'followUp'))
    // extension steer 注入 S：无 taiji 标记不进队列，先于排队 prompt drain 落盘；
    // 摘要不命中时兜底③被归属证据门槛拦下（修复前此处把 P 的 clientUuid 无条件绑到 S）
    h.fire('message_end', { type: 'message_end', message: userMessage('steer injection, no marker') })
    h.fire('message_start', { type: 'message_start' }, leafCtx('entry-S'))
    expect(h.appendEntry).not.toHaveBeenCalled()
    // 排队 prompt P 随后落盘：摘要命中队头 → 正确绑定
    h.fire('message_end', { type: 'message_end', message: userMessage('queued prompt') })
    h.fire('message_start', { type: 'message_start' }, leafCtx('entry-P'))
    expect(h.appendEntry).toHaveBeenCalledTimes(1)
    expect(h.appendEntry).toHaveBeenCalledWith('taiji.client-msg-id', { clientUuid: UUID, userEntryId: 'entry-P' })
  })

  it('排队 steer 提交与注入消息跨多钩子交错：跳过绑定保留待下一钩子，自身落盘后照常捕获', () => {
    const h = createHarness()
    h.fire('input', queuedInput(`steered prompt ${marker(OTHER_UUID)}`, 'steer'))
    // 无标记注入消息先落盘（摘要不命中）：门槛跳过绑定，turn_end / agent_end flush 均 no-op
    h.fire('message_end', { type: 'message_end', message: userMessage('injected, no marker') })
    h.fire('turn_end', { type: 'turn_end' })
    h.fire('agent_end', { type: 'agent_end', messages: [] }, leafCtx('entry-S'))
    expect(h.appendEntry).not.toHaveBeenCalled()
    // 排队项保留在队列（未捕获、未清除）：自身落盘摘要命中 → 照常绑定
    h.fire('message_end', { type: 'message_end', message: userMessage('steered prompt') })
    h.fire('agent_end', { type: 'agent_end', messages: [] }, leafCtx('entry-P'))
    expect(h.appendEntry).toHaveBeenCalledTimes(1)
    expect(h.appendEntry).toHaveBeenCalledWith('taiji.client-msg-id', { clientUuid: OTHER_UUID, userEntryId: 'entry-P' })
  })

  it('多条排队 prompt 与注入消息交错：注入各次跳过，排队 prompt 仍按队列序各归其主', () => {
    const h = createHarness()
    h.fire('input', queuedInput(`p1 ${marker(UUID)}`, 'followUp'))
    h.fire('input', queuedInput(`p2 ${marker(OTHER_UUID)}`, 'steer'))
    // 两条注入消息先后落盘（均无标记、摘要不命中）：各次兜底③跳过，不写任何映射
    h.fire('message_end', { type: 'message_end', message: userMessage('inject-1') })
    h.fire('message_end', { type: 'message_end', message: userMessage('inject-2') })
    h.fire('message_start', { type: 'message_start' }, leafCtx('entry-inject'))
    expect(h.appendEntry).not.toHaveBeenCalled()
    // 排队 prompt 按队列序落盘：摘要各归其主（FIFO 保持）
    h.fire('message_end', { type: 'message_end', message: userMessage('p1') })
    h.fire('message_end', { type: 'message_end', message: userMessage('p2') })
    h.fire('message_start', { type: 'message_start' }, leafCtx('entry-p1'))
    h.fire('message_start', { type: 'message_start' }, leafCtx('entry-p2'))
    expect(h.appendEntry).toHaveBeenCalledTimes(2)
    expect(h.appendEntry).toHaveBeenNthCalledWith(1, 'taiji.client-msg-id', { clientUuid: UUID, userEntryId: 'entry-p1' })
    expect(h.appendEntry).toHaveBeenNthCalledWith(2, 'taiji.client-msg-id', { clientUuid: OTHER_UUID, userEntryId: 'entry-p2' })
  })
})
