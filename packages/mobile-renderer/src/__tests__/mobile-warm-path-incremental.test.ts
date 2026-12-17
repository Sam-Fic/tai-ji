// mobile-renderer 温路径增量优化单测（frontend-incremental-impl W2-G3：M3–M7 + E5 驱逐挂接）。
//
// 五组锚定：
// - M3 createChangesetMarkdownEnv：流式 delta 帧序列 O(1) 快路径（fileChanges 访问计数探针
//   证明零全扫）+ per-message 提取缓存 + 源引用序列不变时集合引用恒等；
// - M4 turnObservationOf：多 assistant 回合增量工具计数——已吸收 settled 前缀不再重扫
//   （toolCalls 访问计数探针），unsettled 中段不漏计其后消息，与 turn-timer 纯函数逐帧等价；
// - M5 subagent-records：createKeyedShallowMap 单键隔离——A 会话更新时 B 读口 computed
//   重算 0 次，B 自身更新正常唤醒；
// - M6 sessionExcerptOf：同末条消息重复求摘录命中缓存（content 访问计数探针证明零正则压平
//   重算）+ sessionById 索引读口；
// - M7 ChatScreen：summary 经 sessionById O(1)（页头标题）、statusLine/turnError 末条依赖
//   行为正确、onRetryTurn 倒序查找末条 user（editAndResend 收到末条而非首条 user）；
// - E5 MobileMessageStream：registerSessionEviction 挂接（挂载注册 / 驱逐触发不抛错且缓存
//   惰性重建后渲染正确 / 卸载反注册）。
//
// mock 策略（对齐 run-settings-sheet.test 先例）：app-runtime 全模块 fake（chatStore
// isActive/getMessages 为用例受控源）；RunBand/QueueStrip/Composer 为 h() 桩（与断言面无关，
// 免拖真实输入区依赖链）；input-compactness 桩（测量面无关）；virtua 全量渲染 stub（对齐
// mobile-message-stream-incremental 同款）；use-session-scoped-state 透传 + 驱逐注册记账。
// timer：观察实例挂载 1s setInterval（TIMER_TICK_MS 产品功能定时）——用例结束 unmount 清理。
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { computed, defineComponent, h, nextTick, ref } from 'vue'
import type { DeriveStatusChat } from '@taiji/core'
import { triggerSessionEvictions } from '@taiji/core/foundation/use-session-scoped-state'
import type { Message, SessionSummary, SubagentRecord, ToolCall } from '@taiji/shared'
import { i18n } from '../i18n'
import ChatScreen from '../screens/ChatScreen.vue'
import MobileMessageStream from '../views/MobileMessageStream.vue'
import { createChangesetMarkdownEnv } from '../features/changeset-markdown-env'
import { useTurnObservation, turnObservationOf, __testing as turnObservationTesting } from '../features/turn-observation'
import { countCompletedToolCalls, countTurnToolCalls } from '../features/turn-timer'
import {
  applySubagentRecords,
  hasRunningSubagents,
  runningSubagentRecordsOf,
  __testing as subagentRecordsTesting,
} from '../shell/subagent-records'
import { sessionById, sessionExcerptOf } from '../shell/sessions-runtime'
import { resetSheetManagerForTesting } from '../shell/sheet-manager'

// ── 受控源 holder（vi.hoisted：mock 工厂与用例共享）───────────────────────────

const holder = vi.hoisted(() => ({
  activeRef: undefined as unknown as { value: Record<string, boolean> },
  messagesRef: undefined as unknown as { value: Message[] },
  sessionListRef: undefined as unknown as { value: SessionSummary[] },
  editAndResend: undefined as unknown as ReturnType<typeof vi.fn>,
  evictionLog: undefined as unknown as { registered: number; unregistered: number },
}))

vi.mock('../shell/app-runtime', async () => {
  const { ref } = await import('vue')
  const activeRef = ref<Record<string, boolean>>({})
  const messagesRef = ref<Message[]>([])
  const sessionListRef = ref<SessionSummary[]>([])
  holder.activeRef = activeRef
  holder.messagesRef = messagesRef
  holder.sessionListRef = sessionListRef
  const editAndResend = vi.fn(async () => true)
  holder.editAndResend = editAndResend
  return {
    chatStore: {
      isActive: (sid: string) => activeRef.value[sid] ?? false,
      isGenerating: (sid: string) => activeRef.value[sid] ?? false,
      isHandingOff: () => false,
      isPendingSend: () => false,
      isHydrated: () => true,
      getChangeSetStatus: () => undefined,
      getHistoryWindow: () => undefined,
      getMessages: (_sid: string) => messagesRef.value,
    },
    appendActionNotice: vi.fn(),
    sessionList: sessionListRef,
    activeSessionId: ref(null),
    deleteSession: vi.fn(async () => {}),
    useChatInstance: {
      editAndResend,
      abortBash: vi.fn(async () => undefined),
      revokeMessage: vi.fn(async () => undefined),
    },
    createTurnExpansion: () => ({ isExpanded: () => false, toggle: () => {}, reset: () => {} }),
  }
})

vi.mock('../features/RunBand.vue', async () => {
  const { defineComponent: dc, h: hh } = await import('vue')
  return { default: dc({ name: 'StubRunBand', setup: () => () => hh('div', { 'data-testid': 'stub-run-band' }) }) }
})
vi.mock('../features/QueueStrip.vue', async () => {
  const { defineComponent: dc, h: hh } = await import('vue')
  return { default: dc({ name: 'StubQueueStrip', setup: () => () => hh('div', { 'data-testid': 'stub-queue-strip' }) }) }
})
vi.mock('../features/Composer.vue', async () => {
  const { defineComponent: dc, h: hh } = await import('vue')
  return { default: dc({ name: 'StubComposer', setup: () => () => hh('div', { 'data-testid': 'stub-composer' }) }) }
})
vi.mock('../shell/input-compactness', async () => {
  const { ref: vueRef } = await import('vue')
  return { useInputCompactness: () => vueRef(false), useInputCompactnessMeasurement: () => {} }
})

// happy-dom 无真实布局，Virtualizer viewportSize=0 不窗口化——全量渲染 stub（对齐
// mobile-message-stream-incremental.test.ts 同款）
vi.mock('virtua/vue', async () => {
  const { defineComponent: dc, h: hh } = await import('vue')
  return {
    Virtualizer: dc({
      name: 'MockVirtualizer',
      props: {
        data: { type: Array, default: () => [] },
        scrollRef: { type: Object, default: null },
        keepMounted: { type: Array, default: () => [] },
      },
      setup(_, { expose }) {
        expose({
          scrollSize: 600,
          scrollOffset: 0,
          viewportSize: 400,
          cache: {},
          scrollToIndex: () => {},
          getItemOffset: () => 0,
          getItemSize: () => 200,
          findItemIndex: () => 0,
          scrollTo: () => {},
          scrollToItem: () => {},
          scrollBy: () => {},
        })
        return {}
      },
      render(ctx: { data: unknown[]; $slots: { default?: (args: { item: unknown; index: number }) => unknown[] } }) {
        return hh(
          'div',
          { class: 'mock-virtualizer' },
          (ctx.data.map((item, index) => (ctx.$slots.default?.({ item, index }) ?? [])) as unknown[]) as never,
        )
      },
    }),
  }
})

// use-session-scoped-state 透传 + 驱逐注册记账（E5：挂载注册 / 卸载反注册可观测）
vi.mock('@taiji/core/foundation/use-session-scoped-state', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@taiji/core/foundation/use-session-scoped-state')>()
  const log = { registered: 0, unregistered: 0 }
  holder.evictionLog = log
  return {
    ...actual,
    registerSessionEviction: (fn: (sid: string) => void) => {
      log.registered += 1
      const unregister = actual.registerSessionEviction(fn)
      return () => {
        log.unregistered += 1
        unregister()
      }
    },
  }
})

// ── fixtures ────────────────────────────────────────────────────────────────

const T0 = 1_700_000_000_000
let seq = 0

function userMsg(id: string, text = '提问'): Message {
  return { id, role: 'user', content: [{ type: 'text', text }], status: 'complete', timestamp: T0 }
}

function toolCall(status: ToolCall['status']): ToolCall {
  seq += 1
  return { id: `tc-${seq}`, toolName: 'bash', input: { command: 'sleep' }, status, startTime: T0, endTime: T0 + 10 }
}

function assistantMsg(id: string, content: string, status: Message['status'], toolCalls?: ToolCall[]): Message {
  return { id, role: 'assistant', content, status, timestamp: T0, toolCalls }
}

/** 带变更集 assistant（M3 fixture） */
function assistantWithChanges(id: string, files: string[]): Message {
  return {
    id,
    role: 'assistant',
    content: '改了几个文件',
    status: 'complete',
    timestamp: T0,
    fileChanges: files.map((filePath) => ({ filePath, status: 'modified' as const })),
  }
}

function summary(id: string, label: string): SessionSummary {
  return { id, label, cwd: '/tmp', status: 'idle', lastActiveAt: T0 }
}

function subagentRecord(overrides: Partial<SubagentRecord> & { subagentId: string }): SubagentRecord {
  return {
    sessionFile: null,
    agent: 'general-purpose',
    slug: '',
    task: 'demo task',
    status: 'idle',
    ...overrides,
  }
}

/** 流式 delta 帧：仅末条换新引用，历史消息引用恒等（store 契约形态） */
function deltaFrame(msgs: Message[], content: string): Message[] {
  const last = msgs[msgs.length - 1]
  return [...msgs.slice(0, -1), { ...last, content } as Message]
}

// ── 公共生命周期 ────────────────────────────────────────────────────────────

let observers: VueWrapper[] = []

function mountObserver(sid: string): VueWrapper {
  const Harness = defineComponent({
    setup() {
      useTurnObservation(computed(() => sid))
      return () => h('div')
    },
  })
  const w = mount(Harness)
  observers.push(w)
  return w
}

beforeEach(() => {
  turnObservationTesting.resetTurnObservationForTest()
  subagentRecordsTesting.resetSubagentPartitionsForTest()
  resetSheetManagerForTesting()
  holder.activeRef.value = {}
  holder.messagesRef.value = []
  holder.sessionListRef.value = []
  holder.editAndResend.mockClear()
})

afterEach(() => {
  for (const w of observers) w.unmount()
  observers = []
})

// ── M3：changeset-markdown-env 增量键 ───────────────────────────────────────

describe('M3：createChangesetMarkdownEnv 增量键（流式 delta O(1) 快路径 + per-message 提取缓存）', () => {
  it('流式 100 帧：末条换新引用且无变更集时零重扫全消息（fileChanges 访问计数探针），env 引用稳定', () => {
    let histChangesReads = 0
    const histFiles = [{ filePath: 'src/app.ts', status: 'modified' as const }, { filePath: 'README.md', status: 'added' as const }]
    const hist: Message = { id: 'm3-hist', role: 'assistant', content: '', status: 'complete', timestamp: T0 }
    Object.defineProperty(hist, 'fileChanges', {
      get: () => {
        histChangesReads += 1
        return histFiles
      },
      enumerable: true,
    })

    const tail0 = assistantMsg('m3-tail', '', 'streaming')
    const messagesRef = ref<Message[]>([hist, tail0])
    const env = createChangesetMarkdownEnv(messagesRef)

    // 首次求值：全扫（读一次 fileChanges）+ 键计算 → 集合内容正确
    const first = env.value
    expect([...first.filePaths].sort()).toEqual(['README.md', 'src/app.ts'])
    expect([...first.localFiles].sort()).toEqual(['README.md', 'app.ts'])
    const readsAfterFirstScan = histChangesReads
    expect(readsAfterFirstScan).toBeGreaterThan(0)

    // 流式 100 帧：末条 streaming assistant 换新引用（无变更集）——快路径 O(1) 命中
    let msgs: Message[] = [hist, tail0]
    for (let frame = 1; frame <= 100; frame++) {
      msgs = deltaFrame(msgs, `帧${frame}`)
      messagesRef.value = msgs
      const cur = env.value
      // env 两集合引用恒等（零重建）且内容不变
      expect(cur.filePaths).toBe(first.filePaths)
      expect(cur.localFiles).toBe(first.localFiles)
    }
    // 零重扫：首扫之后历史消息的 fileChanges 访问计数不再增长
    expect(histChangesReads).toBe(readsAfterFirstScan)
  })

  it('末条获得变更集 → 全扫重建（历史 per-message 缓存命中，零重提取）；引用序列不变时跳过排序与序列化', () => {
    const hist = assistantWithChanges('m3-hist2', ['src/a.ts'])
    const tail0 = assistantMsg('m3-tail2', '', 'streaming')
    const messagesRef = ref<Message[]>([hist, tail0])
    const env = createChangesetMarkdownEnv(messagesRef)
    expect([...env.value.filePaths]).toEqual(['src/a.ts'])

    // 流式若干帧后末条获得变更集（accumulating 帧）→ 集合更新为两文件
    let msgs: Message[] = [hist, tail0]
    for (let f = 0; f < 5; f++) msgs = deltaFrame(msgs, `流${f}`)
    const tailWithChanges: Message = {
      ...msgs[msgs.length - 1],
      fileChanges: [{ filePath: 'src/b.ts', status: 'modified' }],
    }
    msgs = [...msgs.slice(0, -1), tailWithChanges]
    messagesRef.value = msgs
    expect([...env.value.filePaths].sort()).toEqual(['src/a.ts', 'src/b.ts'])
    expect([...env.value.localFiles].sort()).toEqual(['a.ts', 'b.ts'])

    // delta 帧（变更集数组引用 spread 复制不变）→ 快路径：集合引用恒等
    const stable = env.value
    msgs = deltaFrame(msgs, '继续流')
    messagesRef.value = msgs
    expect(env.value.filePaths).toBe(stable.filePaths)
    expect(env.value.localFiles).toBe(stable.localFiles)

    // 重放形态：换新引用但路径集合相同（串键命中）→ 集合引用仍恒等（值恒等记忆语义保留）
    const replayHist = assistantWithChanges('m3-hist3', ['src/a.ts'])
    const replayTail: Message = { ...tailWithChanges, id: 'm3-tail3' }
    messagesRef.value = [replayHist, replayTail]
    expect(env.value.filePaths).toBe(stable.filePaths)
    expect(env.value.localFiles).toBe(stable.localFiles)
  })

  it('空消息与空变更集：两个空 Set（与桌面空 env 形态一致），消息清空后集合正确回落', () => {
    const messagesRef = ref<Message[]>([assistantWithChanges('m3-x', ['a.ts'])])
    const env = createChangesetMarkdownEnv(messagesRef)
    expect(env.value.filePaths.size).toBe(1)
    messagesRef.value = []
    expect(env.value.filePaths.size).toBe(0)
    expect(env.value.localFiles.size).toBe(0)
    const empty = env.value
    messagesRef.value = [userMsg('m3-u')]
    expect(env.value.filePaths).toBe(empty.filePaths)
  })
})

// ── M4：turn-observation 增量工具计数 ──────────────────────────────────────

describe('M4：turnObservationOf 多 assistant 回合增量工具计数', () => {
  it('settled 前缀吸收后流式 delta 帧不重扫已定稿 assistant（toolCalls 访问计数探针），计数与全扫逐帧等价', async () => {
    const SID = 'sid-m4'
    // 已定稿 assistant：toolCalls 访问计数探针（吸收后不再被读取）
    let a1ToolReads = 0
    const a1: Message = { id: 'm4-a1', role: 'assistant', content: '', status: 'complete', timestamp: T0 }
    Object.defineProperty(a1, 'toolCalls', {
      get: () => {
        a1ToolReads += 1
        return [toolCall('completed'), toolCall('completed')]
      },
      enumerable: true,
    })

    holder.messagesRef.value = [userMsg('m4-u1'), a1]
    holder.activeRef.value = { [SID]: true }
    mountObserver(SID)
    await nextTick()

    // 上升沿：锚点 = 末条下标（a1），轮次 1；窗口 [a1] 计 2/2
    expect(turnObservationOf(SID)).toMatchObject({ observedRound: 1, completedSteps: 2, totalSteps: 2 })
    const readsAfterFirstWindow = a1ToolReads

    // 追加 streaming a2 → a1 变为非末条 settled，下帧并入前缀
    const a2 = assistantMsg('m4-a2', '', 'streaming')
    holder.messagesRef.value = [userMsg('m4-u1'), a1, a2]
    let msgs = holder.messagesRef.value
    expect(turnObservationOf(SID)).toMatchObject({ completedSteps: 2, totalSteps: 2 })

    // 流式 100 帧：仅末条换新引用——计数保持 2/2（探针期不跑 oracle：oracle 全扫会读 a1，
    // 污染访问计数探针）
    for (let frame = 1; frame <= 100; frame++) {
      msgs = deltaFrame(msgs, `帧${frame}`)
      holder.messagesRef.value = msgs
      const obs = turnObservationOf(SID)
      expect(obs?.completedSteps).toBe(2)
      expect(obs?.totalSteps).toBe(2)
    }
    // 增量路径探针：a1 读取次数 = 首窗计数 1 + 吸收时 settled 判定 1，此后零访问
    expect(a1ToolReads).toBe(readsAfterFirstWindow + 2)
    // 全扫等价（oracle 放探针断言之后，末帧抽验）
    expect(turnObservationOf(SID)?.completedSteps).toBe(countCompletedToolCalls(msgs, 1))
    expect(turnObservationOf(SID)?.totalSteps).toBe(countTurnToolCalls(msgs, 1))

    // 末条获得 completed 工具 → 3/3；再获得 running 工具 → 3/4
    const a2Done: Message = { ...msgs[msgs.length - 1], toolCalls: [toolCall('completed')] }
    msgs = [...msgs.slice(0, -1), a2Done]
    holder.messagesRef.value = msgs
    expect(turnObservationOf(SID)).toMatchObject({ completedSteps: 3, totalSteps: 3 })

    const a2Running: Message = { ...a2Done, toolCalls: [toolCall('completed'), toolCall('running')] }
    msgs = [...msgs.slice(0, -1), a2Running]
    holder.messagesRef.value = msgs
    expect(turnObservationOf(SID)).toMatchObject({ completedSteps: 3, totalSteps: 4 })

    // unsettled 中段阻塞吸收但不漏计：追加 settled a3 → a2(running) 之后的消息照常计数
    const a3 = assistantMsg('m4-a3', '', 'complete', [toolCall('completed')])
    msgs = [...msgs, a3]
    holder.messagesRef.value = msgs
    const blocked = turnObservationOf(SID)
    expect(blocked?.completedSteps).toBe(4)
    expect(blocked?.totalSteps).toBe(5)
    expect(blocked?.completedSteps).toBe(countCompletedToolCalls(msgs, 1))
    expect(blocked?.totalSteps).toBe(countTurnToolCalls(msgs, 1))

    // a2 工具翻转完成（新引用）→ 下帧 a2'' 并入前缀，全量收敛 5/5
    const a2Settled: Message = { ...a2Running, toolCalls: [toolCall('completed'), toolCall('completed')] }
    msgs = [...msgs.slice(0, -2), a2Settled, a3]
    holder.messagesRef.value = msgs
    const settled = turnObservationOf(SID)
    expect(settled?.completedSteps).toBe(5)
    expect(settled?.totalSteps).toBe(5)
    expect(settled?.completedSteps).toBe(countCompletedToolCalls(msgs, 1))

    // 下降沿：endedSteps 定格（全扫路径）值与增量窗口一致
    holder.activeRef.value = {}
    await nextTick()
    const ended = turnObservationOf(SID)
    expect(ended?.observedStartAt).toBeNull()
    expect(ended?.endedDurationMs).not.toBeNull()
    expect(ended?.completedSteps).toBe(5)
    expect(ended?.totalSteps).toBe(5)

    // 新回合上升沿：锚点推进 → 缓存按 turnStartIndex 变化全量重计（归零新窗口），轮次 2
    holder.messagesRef.value = [...msgs, userMsg('m4-u2', '第二问')]
    holder.activeRef.value = { [SID]: true }
    await nextTick()
    const next = turnObservationOf(SID)
    expect(next?.observedRound).toBe(2)
    expect(next?.completedSteps).toBe(0)
    expect(next?.totalSteps).toBe(0)
  })
})

// ── M5：subagent-records 单键隔离 ──────────────────────────────────────────

describe('M5：subagent-records createKeyedShallowMap 单键隔离', () => {
  it('A 会话更新时 B 读口 computed 重算 0 次；B 自身更新正常唤醒（读口签名与语义不变）', () => {
    applySubagentRecords('sid-a', [subagentRecord({ subagentId: 'bg-a1', status: 'running' })])
    // B 分区在场（已收到过推送的会话——生产常态）
    applySubagentRecords('sid-b', [subagentRecord({ subagentId: 'bg-b0', status: 'idle', stopReason: 'completed' })])

    let bListReads = 0
    const bRunning = computed(() => {
      bListReads += 1
      return runningSubagentRecordsOf('sid-b')
    })
    let bHasReads = 0
    const bHas = computed(() => {
      bHasReads += 1
      return hasRunningSubagents('sid-b')
    })
    expect(bRunning.value).toEqual([])
    expect(bHas.value).toBe(false)
    expect(bListReads).toBe(1)
    expect(bHasReads).toBe(1)

    // A 两次整值更新（含清空）：读回缓存值后确认 B 两读口零重算（computed 惰性——读才是重算时机）
    applySubagentRecords('sid-a', [subagentRecord({ subagentId: 'bg-a2', status: 'running' })])
    applySubagentRecords('sid-a', [])
    expect(bRunning.value).toEqual([])
    expect(bListReads).toBe(1)
    expect(bHas.value).toBe(false)
    expect(bHasReads).toBe(1)

    // B 自身更新：单键唤醒（读口语义不变——running 过滤 + 占用判据）
    applySubagentRecords('sid-b', [subagentRecord({ subagentId: 'bg-b1', status: 'running' })])
    expect(bRunning.value.map((r) => r.subagentId)).toEqual(['bg-b1'])
    expect(bListReads).toBe(2)
    expect(bHas.value).toBe(true)
    expect(bHasReads).toBe(2)
  })

  it('A 有分区在场时更新 A，未写过分区的 C 读口不受 A 槽位写触发（同 key set 不推进键集版本号）', () => {
    applySubagentRecords('sid-a5', [subagentRecord({ subagentId: 'bg-x', status: 'idle' })])
    applySubagentRecords('sid-a5', [subagentRecord({ subagentId: 'bg-y', status: 'idle' })])
    let cReads = 0
    const cView = computed(() => {
      cReads += 1
      return runningSubagentRecordsOf('sid-c5')
    })
    expect(cView.value).toEqual([])
    applySubagentRecords('sid-a5', [])
    expect(cReads).toBe(1)
  })
})

// ── M6：sessions-runtime 摘录缓存 + sessionById ────────────────────────────

describe('M6：sessionExcerptOf 末条引用缓存 + sessionById 索引', () => {
  function fakeChat(msgs: Message[]): DeriveStatusChat {
    return { getMessages: () => msgs, isGenerating: () => false }
  }

  it('同末条消息重复求摘录命中缓存（content 访问计数探针——零正则压平重算）；末条换引用才重算', () => {
    let contentReads = 0
    const longText = '列表屏重算期间末条长消息摘录应命中缓存零压平。'.repeat(50)
    const last: Message = { id: 'm6-last', role: 'assistant', content: '', status: 'complete', timestamp: T0 }
    Object.defineProperty(last, 'content', {
      get: () => {
        contentReads += 1
        return longText
      },
      enumerable: true,
    })
    const chat = fakeChat([userMsg('m6-u'), last])
    const SID = 'sid-m6'

    const first = sessionExcerptOf(SID, chat)
    expect(first.length).toBeLessThanOrEqual(64)
    expect(first.length).toBeGreaterThan(0)
    expect(contentReads).toBe(1)

    // 重复求值（列表重算形态）：命中缓存，content 零再读
    expect(sessionExcerptOf(SID, chat)).toBe(first)
    expect(sessionExcerptOf(SID, chat)).toBe(first)
    expect(contentReads).toBe(1)

    // 末条换新引用（流式后定稿/新消息）：重算一次并更新（全新对象，不展开旧消息——
    // spread 会误触旧 content getter，污染访问计数探针）
    const next: Message = { id: 'm6-last2', role: 'assistant', content: '新的末条', status: 'complete', timestamp: T0 }
    const chat2 = fakeChat([userMsg('m6-u'), next])
    expect(sessionExcerptOf(SID, chat2)).toBe('新的末条')
    expect(contentReads).toBe(1) // 旧消息不再被读

    // 空分区与空文本边界语义不变
    expect(sessionExcerptOf('sid-m6-empty', fakeChat([]))).toBe('')
    const blank: Message = { id: 'm6-blank', role: 'assistant', content: '', status: 'complete', timestamp: T0 }
    expect(sessionExcerptOf(SID, fakeChat([blank]))).toBe('')
  })

  it('sessionById 索引：sessionList 变化时 O(1) get 跟随（M7 summary 消费源）', () => {
    holder.sessionListRef.value = [summary('sid-idx-a', '索引会话甲')]
    expect(sessionById.value.get('sid-idx-a')?.label).toBe('索引会话甲')
    expect(sessionById.value.get('sid-idx-b')).toBeUndefined()
    holder.sessionListRef.value = [summary('sid-idx-a', '改名后'), summary('sid-idx-b', '索引会话乙')]
    expect(sessionById.value.get('sid-idx-a')?.label).toBe('改名后')
    expect(sessionById.value.get('sid-idx-b')?.label).toBe('索引会话乙')
  })
})

// ── M7：ChatScreen summary / statusLine / onRetryTurn ──────────────────────

function mountChatScreen(sessionId: string, props: Partial<{ askPending: boolean; formPending: boolean; permissionPending: boolean }> = {}): VueWrapper {
  return mount(ChatScreen, {
    props: { sessionId, askPending: false, formPending: false, permissionPending: false, ...props },
    global: { plugins: [i18n] },
  })
}

describe('M7：ChatScreen summary O(1) / statusLine 依赖收窄 / onRetryTurn 倒序查找', () => {
  it('summary 经 sessionById 读索引：页头标题来自会话 summary（无 summary 回落未命名）', async () => {
    holder.sessionListRef.value = [summary('sid-m7', '索引会话标题')]
    const w = mountChatScreen('sid-m7')
    await nextTick()
    expect(w.find('[data-testid="chat-title"]').text()).toBe('索引会话标题')

    // 索引随 sessionList 更新（O(1) get 跟随）
    holder.sessionListRef.value = [summary('sid-m7', '改名后的标题')]
    await nextTick()
    expect(w.find('[data-testid="chat-title"]').text()).toBe('改名后的标题')
    w.unmount()

    const w2 = mountChatScreen('sid-m7-none')
    await nextTick()
    expect(w2.find('[data-testid="chat-title"]').text()).not.toBe('')
    w2.unmount()
  })

  it('statusLine 三态跟随末条依赖收窄后的读口：空闲无历史不渲染 / 有历史已停止 / 生成中分段', async () => {
    const SID = 'sid-m7-status'
    holder.messagesRef.value = []
    const w = mountChatScreen(SID)
    await nextTick()
    // 空闲会话（无活动无历史）不渲染状态行
    expect(w.find('[data-testid="chat-status-line"]').exists()).toBe(false)

    // 有历史 ∧ 非活跃 → 已停止
    holder.messagesRef.value = [userMsg('m7-u'), assistantMsg('m7-a', '一答', 'complete')]
    await nextTick()
    const line = w.find('[data-testid="chat-status-line"]')
    expect(line.exists()).toBe(true)
    expect(line.text()).not.toBe('')
    expect(w.find('[data-testid="chat-status-running"]').exists()).toBe(false)

    // 生成中（上升沿观察实例建分区）→ 分段渲染运行态
    holder.activeRef.value = { [SID]: true }
    await nextTick()
    await flushPromises()
    expect(w.find('[data-testid="chat-status-running"]').exists()).toBe(true)

    // 中段消息换引用（工具状态翻转形态：末条不变）→ 状态行不回退、无异常
    const msgs = holder.messagesRef.value
    holder.messagesRef.value = [...msgs.slice(0, 1), { ...msgs[1], content: '一答-改' }]
    await nextTick()
    expect(w.find('[data-testid="chat-status-running"]').exists()).toBe(true)

    holder.activeRef.value = {}
    await nextTick()
    expect(w.find('[data-testid="chat-status-running"]').exists()).toBe(false)
    w.unmount()
  })

  it('onRetryTurn 倒序查找末条 user：editAndResend 收到末条 user（而非首条），成功后插动作通知', async () => {
    const SID = 'sid-m7-retry'
    holder.messagesRef.value = [
      userMsg('m7-u1', '第一问'),
      assistantMsg('m7-a-ok', '一答', 'complete'),
      { ...userMsg('m7-u2', '第二问'), id: 'm7-u2' },
      { ...assistantMsg('m7-a-err', '', 'error'), error: '回合失败：模型 500' },
    ]
    const w = mountChatScreen(SID)
    await nextTick()
    // 出错条在场（末条 assistant error ∧ 非活跃），文本为错误内容
    expect(w.find('[data-testid="chat-turn-error-bar"]').exists()).toBe(true)
    expect(w.find('[data-testid="chat-turn-error-text"]').text()).toContain('回合失败')

    await w.find('[data-testid="chat-turn-retry"]').trigger('click')
    await flushPromises()

    expect(holder.editAndResend).toHaveBeenCalledTimes(1)
    const [sid, targetId, segments] = holder.editAndResend.mock.calls[0] as [string, string, unknown]
    expect(sid).toBe(SID)
    expect(targetId).toBe('m7-u2') // 倒序查找到的末条 user（正向 find 会误取 m7-u1）
    expect(segments).toEqual([{ type: 'text', text: '第二问' }])
    w.unmount()
  })

  it('turnError 只在末条为 error assistant ∧ 非活跃时在场：生成中与正常历史不出错条', async () => {
    const SID = 'sid-m7-errgate'
    holder.messagesRef.value = [userMsg('m7-eu'), assistantMsg('m7-ea', '', 'complete')]
    const w = mountChatScreen(SID)
    await nextTick()
    expect(w.find('[data-testid="chat-turn-error-bar"]').exists()).toBe(false)

    // 生成中即便末条 error（attempt 重试窗口）不出错条
    holder.messagesRef.value = [
      userMsg('m7-eu'),
      { ...assistantMsg('m7-ea', '', 'error'), error: 'x' },
    ]
    holder.activeRef.value = { [SID]: true }
    await nextTick()
    expect(w.find('[data-testid="chat-turn-error-bar"]').exists()).toBe(false)

    holder.activeRef.value = {}
    await nextTick()
    expect(w.find('[data-testid="chat-turn-error-bar"]').exists()).toBe(true)
    w.unmount()
  })
})

// ── E5：MobileMessageStream 驱逐挂接 ───────────────────────────────────────

describe('E5：MobileMessageStream registerSessionEviction 挂接', () => {
  function mountStream(sessionId: string): VueWrapper {
    return mount(MobileMessageStream, {
      props: { sessionId },
      global: { plugins: [i18n] },
    })
  }

  it('挂载注册驱逐回调；triggerSessionEvictions 触发后缓存惰性重建渲染仍正确；卸载反注册', async () => {
    const SID = 'sid-e5'
    holder.messagesRef.value = [userMsg('e5-u'), assistantMsg('e5-a', '第一轮回答', 'complete')]
    const registeredBefore = holder.evictionLog.registered
    const unregisteredBefore = holder.evictionLog.unregistered
    const w = mountStream(SID)
    await flushPromises()
    expect(w.text()).toContain('第一轮回答')

    // 挂载注册（registerSessionCleanup 之外新增 registerSessionEviction）
    expect(holder.evictionLog.registered).toBeGreaterThan(registeredBefore)

    // 流式 delta 帧照常（缓存命中路径；markdown 增量渲染链异步段较长——双 flushPromises）
    let msgs = holder.messagesRef.value
    msgs = deltaFrame(msgs, '第一轮回答-续')
    holder.messagesRef.value = msgs
    await flushPromises()
    await flushPromises()
    expect(w.text()).toContain('第一轮回答-续')

    // 驱逐触发（LRU 驻留边界回收）：回调执行不抛错，缓存惰性重建后渲染正确
    expect(() => triggerSessionEvictions(SID)).not.toThrow()
    msgs = deltaFrame(msgs, '第一轮回答-驱逐后')
    holder.messagesRef.value = msgs
    await flushPromises()
    await flushPromises()
    expect(w.text()).toContain('第一轮回答-驱逐后')

    // 卸载反注册（onBeforeUnmount 一并反注册）
    w.unmount()
    expect(holder.evictionLog.unregistered).toBeGreaterThan(unregisteredBefore)
  })
})
