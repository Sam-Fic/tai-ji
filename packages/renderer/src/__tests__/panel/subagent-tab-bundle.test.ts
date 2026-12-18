/**
 * SubagentTab 集成域合并产物（round 6 renderer 测试压缩）：两文件同产物。
 *
 * 并入来源（基名）：
 *  - subagent-tab（E-4 接入 + zcode 终态 + status watch，32 例；原文件即 chat-stream-mount
 *    壳装配形态，节结构保持）
 *  - subagent-composer-lane（composer 通道 subagentAction 派发，5 例）
 *
 * mock 注册与互斥核查（两源归一）：
 *  - session domain：subagent-tab 五成员与 lane 五成员 → 统一 lane 形态
 *    （getSubagents 返回 {subagents, oversize, found} 对象形态 = stores/subagent.ts
 *    解构消费面；subagentAction 统一 mockResolvedValue(undefined)——tab 节无返回值
 *    依赖）；getSubagentHistory 统一 mockResolvedValue([])；getSubagentStreamState
 *    两源逐字相同。
 *  - '@/api'（importActual spread + session 指回）：两源逐字相同。
 *  - transport/api {on 族}（tab 独占，lane 节经 events 不触达）+ virtua/vue（tab 独占）。
 *
 * 运行：cd packages/renderer && TAIJI_TEST_DOMAIN=subagent TAIJI_SKIP_REAL_PI=1 npx vitest run src/__tests__/panel/subagent-tab-bundle.test.ts（本文件登记在 domain-map.json subagent 域，默认档被排除）
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import '@/__tests__/helpers/message-stream-shell-mount'
import { virtuaVueMockModule } from '@/__tests__/helpers/chat-stream-mount'
import { mount, flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { computed, defineComponent, h, ref } from 'vue'
import { useChatStore } from '@/stores/chat'
import { useSubagentStore, subagentVirtualId } from '@/stores/subagent'
import { useWorkflowStore } from '@/stores/workflow'
import { usePanelStore, ROOT_PANEL_ID } from '@/stores/panel'
import { agentCallVirtualId } from '@taiji/shared'
import { openSubagent, bindDrawerSessionId, _resetDrawerForTest } from '@taiji/core/domain/drawer'
import SubagentTab from '@/components/panel/SubagentTab.vue'
import type { Message, SubagentRecord, WorkflowAgentCall } from '@taiji/shared'
import * as events from '@taiji/core/transport/api'
import { useSubagentComposerLane } from '@/composables/panel/subagent-composer-lane'
import { useToast } from '@/composables/useToast'
import { clearToasts } from '../helpers/toast-queue'
import { subagentAction } from '@taiji/core/transport/api/domains/session'
import * as sessionApi from '@taiji/core/transport/api/domains/session'

vi.mock('virtua/vue', () => virtuaVueMockModule())

vi.mock('@taiji/core/transport/api/domains/session', () => ({
  subagentAction: vi.fn().mockResolvedValue(undefined),
  getSubagents: vi.fn().mockResolvedValue({ subagents: [], oversize: false, found: false }),
  getSubagentHistory: vi.fn().mockResolvedValue([]),
  getAgentCallHistory: vi.fn().mockResolvedValue([]),
  getSubagentStreamState: vi.fn().mockResolvedValue({ found: false, msgSeq: 0, lastDeltaSeq: 0, lines: [] }),
}))
vi.mock('@/api', async (importActual) => {
  const actual = await importActual<typeof import('@/api')>()
  const session = await import('@taiji/core/transport/api/domains/session')
  return { ...actual, session }
})
vi.mock('@taiji/core/transport/api', () => ({
  on: vi.fn(() => vi.fn()),
  off: vi.fn(),
  dispatch: vi.fn(),
  dispatchSession: vi.fn(),
  dispatchGlobal: vi.fn(),
  onGlobal: vi.fn(() => vi.fn()),
  onGlobalType: vi.fn(() => vi.fn()),
  onCrossSession: vi.fn(() => vi.fn()),
  dispatchCrossSession: vi.fn(),
}))

// ═══════════ 来源节：subagent-tab ═══════════

describe('subagent-tab', () => {
// happy-dom 不提供真实 ResizeObserver 布局测量
class NoopResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

/**
 * Turn stub：透出对话流内容（黑盒断言范围——MessageStream 渲染树末端的消息文本）。
 * template 表达式受限于 stub 形态，用 computed 归一 user/assistant 文本。
 */
const globalStubs = {
  Turn: defineComponent({
    name: 'Turn',
    props: { turn: { type: Object, required: true } },
    setup(props) {
      const text = () => {
        const t = props.turn as { user?: { content: unknown }; assistants?: Array<{ content: unknown }> }
        const asText = (c: unknown): string => (typeof c === 'string' ? c : JSON.stringify(c))
        return [
          asText(t.user?.content),
          ...(t.assistants ?? []).map((a) => asText(a.content)),
        ].join('|')
      }
      return () => h('div', { 'data-testid': 'turn-stub' }, text())
    },
  }),
  SystemNotice: { name: 'SystemNotice', template: '<div />' },
  BashOutputBlock: { name: 'BashOutputBlock', template: '<div />' },
  ForkNotice: { name: 'ForkNotice', template: '<div />' },
  Button: { name: 'Button', template: '<button><slot /></button>' },
  // composer 通道行为有专属单测（subagent-composer-lane.test.ts）——本文件只断言
  // SubagentTab 的挂载门（chatCapable），壳体 stub 掉避免拖入 composer 全依赖树。
  Composer: { name: 'Composer', template: '<div data-testid="composer-stub" />' },
}

const MAIN_SID = 's-tab-main'
const SUB_ID = 'sub-tab-1'
const VIRTUAL_ID = subagentVirtualId(MAIN_SID, SUB_ID)

function makeRecord(overrides: Partial<SubagentRecord> = {}): SubagentRecord {
  return {
    subagentId: SUB_ID,
    sessionFile: null,
    agent: 'general-purpose',
    slug: 'worker',
    task: 'do something',
    status: 'running',
    ...overrides,
  }
}

function mountTab() {
  const wrapper = mount(SubagentTab, {
    global: { stubs: globalStubs },
    attachTo: document.body,
  })
  return wrapper
}

/** 等待 fetchAndInject（async watch immediate → RPC microtask → setMessages）落地到渲染 */
async function settle(wrapper: Awaited<ReturnType<typeof mountTab>>) {
  await flushPromises()
  await wrapper.vm.$nextTick()
  await wrapper.vm.$nextTick()
}

describe('SubagentTab E-4 接入（entry 帧 + 恒订阅）', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    _resetDrawerForTest()
    // drawer control 是 per-session 分区（sidRef 绑定驱动）：绑定固定 sid 才能让 openSubagent
    // 的写入与 SubagentTab 的 useDrawerControl 读到同一分区（renderer 由 useSideDrawer 顶层
    // 绑 focusedSessionId，测试直连 core 域同款手法——panel-container-drawer-mode.test.ts 先例）
    bindDrawerSessionId(ref(MAIN_SID))
    // [subagent-detail-tabs] drawer 二级 tab 分区键 = focusedSessionId（SubagentTab 消费）——
    // 与 drawer 选中态分区同 sid 对齐（panel store loadSession 即真实 app 的 useSideDrawer 绑定侧）
    usePanelStore().loadSession(ROOT_PANEL_ID, MAIN_SID)
    vi.stubGlobal('ResizeObserver', NoopResizeObserver)
    HTMLElement.prototype.scrollTo = vi.fn()
    // records 预置（subagentMeta 标题栏读分区；不依赖 session.subagents 推送）
    useSubagentStore().applyRecords(MAIN_SID, [makeRecord()])
  })

  it('帧先于打开 → 打开即完整：entry 帧写分区 + 快照替换后 DOM 渲染完整对话流', async () => {
    // ① 帧先于 drawer 打开到达（routeInbound 兜底链 → chatStore.applySubagentEntries）
    const chat = useChatStore()
    chat.applySubagentEntries(VIRTUAL_ID, [
      {
        type: 'message',
        parentId: null,
        timestamp: '2026-08-25T00:00:00.000Z',
        message: { role: 'user', content: [{ type: 'text', text: '分析这个仓库' }], timestamp: 1000 },
      },
      {
        type: 'message',
        parentId: null,
        timestamp: '2026-08-25T00:00:01.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: '第一段产出' }], timestamp: 2000 },
      },
    ])
    expect(chat.getMessages(VIRTUAL_ID)).toHaveLength(2)

    // ② drawer 打开：fetchAndInject 快照（文件直读全量）替换分区
    vi.mocked(sessionApi.getSubagentHistory).mockResolvedValue([
      { id: 'uuid-u1', role: 'user', content: '分析这个仓库', status: 'complete', timestamp: 1000 },
      { id: 'uuid-a1', role: 'assistant', content: '第一段产出', status: 'complete', timestamp: 2000 },
    ] as Message[])
    openSubagent({ virtualId: VIRTUAL_ID })

    const wrapper = mountTab()
    await settle(wrapper)

    // 黑盒 DOM：打开即完整（快照内容全量可见）
    const turns = wrapper.findAll('[data-testid="turn-stub"]')
    expect(turns.length).toBeGreaterThanOrEqual(1)
    expect(turns[0]?.text()).toContain('分析这个仓库')
    expect(turns[0]?.text()).toContain('第一段产出')

    // ③ 新 entry 帧继续到达（帧路由链）→ DOM 增量出现新消息（同 turn 追加 assistant：
    // message-turns 的 D11 分组 = user 起点到下一 user 之前，第二条 assistant 并入同 turn）
    chat.applySubagentEntries(VIRTUAL_ID, [
      {
        type: 'message',
        parentId: null,
        timestamp: '2026-08-25T00:00:02.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: '第二段产出' }], timestamp: 4000 },
      },
    ])
    await settle(wrapper)
    const turnsAfter = wrapper.findAll('[data-testid="turn-stub"]')
    expect(turnsAfter.length).toBe(1)
    expect(turnsAfter[0]?.text()).toContain('第一段产出')
    expect(turnsAfter[0]?.text()).toContain('第二段产出')

    wrapper.unmount()
  })

  it('恒订阅（R3 消解）：非 running record 打开也注册 stream_delta 双键订阅', async () => {
    // 非 running（done）record：旧逻辑 isRunning=false 不订阅；E-4 恒订阅
    useSubagentStore().applyRecords(MAIN_SID, [makeRecord({ status: 'done' })])
    vi.mocked(sessionApi.getSubagentHistory).mockResolvedValue([])
    openSubagent({ virtualId: VIRTUAL_ID })

    const wrapper = mountTab()
    await settle(wrapper)

    // 快照路径确实走了 mock（而非 VITE_MOCK 的 mockApi 挂起实现），恒订阅才有执行机会
    expect(sessionApi.getSubagentHistory).toHaveBeenCalledWith(MAIN_SID, SUB_ID)
    // 双键订阅（主 sid + 虚拟分区 id，tee 帧 payload.sessionId 归属差异适配）
    expect(events.on).toHaveBeenCalledWith(MAIN_SID, expect.any(Function))
    expect(events.on).toHaveBeenCalledWith(VIRTUAL_ID, expect.any(Function))
    // [B2 §4.3 触发点①反例] done record 无进行中流 → 不发起接入拉取（稳态冗余 RPC 不发）
    expect(sessionApi.getSubagentStreamState).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  // ── [B2 u-renderer §4.3] 拉取触发接线端到端（帧 → handler 分派 → chat 分区/DOM）──

  /**
   * 取 subscribeStream 挂在虚拟分区键上的 WS handler（events mock 的注册调用记录）。
   * findLast：虚拟分区键在本组件树有多个订阅注册点（MessageStream 链先注册一次 + 本用例
   * subscribeStream 双键），最后注册 = subagent store 单 scope 的现役订阅（同 token 覆盖语义）。
   */
  function streamHandler(): (msg: { type?: string; payload?: unknown }) => void {
    const call = vi.mocked(events.on).mock.calls.findLast(([key]) => key === VIRTUAL_ID)
    expect(call).toBeDefined()
    return call![1] as (msg: { type?: string; payload?: unknown }) => void
  }

  it('接入拉取（触发点①）：running record 打开 → 订阅建立后主动 getSubagentStreamState，详情页正常在场', async () => {
    vi.mocked(sessionApi.getSubagentHistory).mockResolvedValue([])
    openSubagent({ virtualId: VIRTUAL_ID })
    const wrapper = mountTab()
    try {
      await settle(wrapper)

      // 订阅建立完成后对运行中 record 主动拉取（recordId 口径与 tee 帧一致 = subagentId）
      expect(sessionApi.getSubagentStreamState).toHaveBeenCalledWith(MAIN_SID, SUB_ID)
      // DOM：拉取响应 found:false（工厂默认）→ 不动作，详情页正常渲染无错误态
      expect(wrapper.find('[data-testid="drawer-subagent-tab"]').exists()).toBe(true)
      expect(wrapper.find('[data-testid="drawer-subagent-error"]').exists()).toBe(false)
    } finally {
      wrapper.unmount() // 断言失败也卸载（组件树 / mock 计数跨用例隔离）
    }
  })

  it('chunk 帧分派（触发点②③端到端）：干净起步零拉取；跳号触发失步拉取，响应水位收敛后 DOM 无重复文本', async () => {
    // done record：无接入拉取（触发点①不触发，拉取计数零基线、在途去重槽无占用——
    // running record 的接入拉取在途期间会去重掉并发失步拉取，属 §4.3 既定行为，不在本用例混排）
    useSubagentStore().applyRecords(MAIN_SID, [makeRecord({ status: 'done' })])
    vi.mocked(sessionApi.getSubagentHistory).mockResolvedValue([])
    openSubagent({ virtualId: VIRTUAL_ID })
    const wrapper = mountTab()
    try {
      await settle(wrapper)

      const handler = streamHandler()
      const pulled = () => vi.mocked(sessionApi.getSubagentStreamState).mock.calls.length
      expect(pulled()).toBe(0) // done record：接入拉取零调用基线

      // 干净起步（无状态机 + deltaSeq=0）：直接建状态机追加，不拉取（触发点②反例端到端）
      handler({ type: 'subagent.stream_chunk', payload: { sessionId: VIRTUAL_ID, recordId: SUB_ID, msgSeq: 1, deltaSeq: 0, delta: '首段' } })
      await settle(wrapper)
      expect(pulled()).toBe(0)
      handler({ type: 'subagent.stream_chunk', payload: { sessionId: VIRTUAL_ID, recordId: SUB_ID, msgSeq: 1, deltaSeq: 1, delta: '+次段' } })
      await settle(wrapper)
      expect(pulled()).toBe(0)

      // 跳号（deltaSeq=3 跳过 2）：失步 → 拉取（触发点③）；响应水位 3 覆盖缓冲 chunk
      vi.mocked(sessionApi.getSubagentStreamState).mockResolvedValueOnce({
        found: true, msgSeq: 1, lastDeltaSeq: 3, lines: ['首段+次段', '晚到补齐'],
      })
      handler({ type: 'subagent.stream_chunk', payload: { sessionId: VIRTUAL_ID, recordId: SUB_ID, msgSeq: 1, deltaSeq: 3, delta: '晚到补齐' } })
      await settle(wrapper)
      expect(pulled()).toBe(1)
      expect(sessionApi.getSubagentStreamState).toHaveBeenLastCalledWith(MAIN_SID, SUB_ID)

      // 黑盒 DOM：拉取全文 + 顺序 chunk 内容在消息流可见；缓冲 deltaSeq=3 ≤ 水位丢弃 → 无重复
      const text = wrapper.findAll('[data-testid="turn-stub"]').map((t) => t.text()).join('|')
      expect(text).toContain('首段+次段')
      expect(text).toContain('晚到补齐')
      expect(text).not.toContain('晚到补齐晚到补齐')
    } finally {
      wrapper.unmount()
    }
  })

  it('清除帧 msgSeq 定稿水位：清除帧落水位后，同消息的失步拉取响应不复活定稿内容', async () => {
    useSubagentStore().applyRecords(MAIN_SID, [makeRecord({ status: 'done' })]) // done：零接入拉取基线
    vi.mocked(sessionApi.getSubagentHistory).mockResolvedValue([])
    openSubagent({ virtualId: VIRTUAL_ID })
    const wrapper = mountTab()
    try {
      await settle(wrapper)

      const handler = streamHandler()
      // chunk 追加 → 清除帧（R 路径携带 msgSeq=1）：置 sealedMsgSeq + finalize
      handler({ type: 'subagent.stream_chunk', payload: { sessionId: VIRTUAL_ID, recordId: SUB_ID, msgSeq: 1, deltaSeq: 0, delta: '定稿正文' } })
      await settle(wrapper)
      handler({ type: 'subagent.stream_delta', payload: { sessionId: VIRTUAL_ID, recordId: SUB_ID, lines: undefined, msgSeq: 1 } })
      await settle(wrapper)
      expect(wrapper.text()).toContain('定稿正文')

      // 定稿后同 msgSeq 的失步 chunk 触发拉取 → 响应 msgSeq ≤ 水位 → 丢弃（不复活定稿消息）
      vi.mocked(sessionApi.getSubagentStreamState).mockResolvedValueOnce({
        found: true, msgSeq: 1, lastDeltaSeq: 9, lines: ['stale-不应上屏'],
      })
      handler({ type: 'subagent.stream_chunk', payload: { sessionId: VIRTUAL_ID, recordId: SUB_ID, msgSeq: 1, deltaSeq: 5, delta: 'late' } })
      await settle(wrapper)
      expect(sessionApi.getSubagentStreamState).toHaveBeenCalledTimes(1) // 仅本次失步（无接入拉取）
      const text = wrapper.findAll('[data-testid="turn-stub"]').map((t) => t.text()).join('|')
      expect(text).toContain('定稿正文')
      expect(text).not.toContain('stale-不应上屏')
    } finally {
      wrapper.unmount()
    }
  })

  it('W 路径全量形态兼容：stream_delta 带 lines 全量替换上屏；清除帧无 msgSeq 不触发拉取', async () => {
    // done record：接入拉取零调用基线，W 清除帧后仍为零（不进 chunk 状态机）
    useSubagentStore().applyRecords(MAIN_SID, [makeRecord({ status: 'done' })])
    vi.mocked(sessionApi.getSubagentHistory).mockResolvedValue([])
    openSubagent({ virtualId: VIRTUAL_ID })
    const wrapper = mountTab()
    try {
      await settle(wrapper)

      const handler = streamHandler()
      handler({ type: 'subagent.stream_delta', payload: { sessionId: MAIN_SID, recordId: SUB_ID, lines: ['w-全量文本'] } })
      await settle(wrapper)
      expect(wrapper.findAll('[data-testid="turn-stub"]').map((t) => t.text()).join('|')).toContain('w-全量文本')

      handler({ type: 'subagent.stream_delta', payload: { sessionId: MAIN_SID, recordId: SUB_ID, lines: undefined } })
      await settle(wrapper)
      expect(sessionApi.getSubagentStreamState).not.toHaveBeenCalled()
    } finally {
      wrapper.unmount()
    }
  })

  it('DC-8 降级推送：session.subagentStreamDegraded 帧（主 sid 路由）→ 降级提示条立即可见；recordId 过滤', async () => {
    // done record：无接入拉取（避免拉取响应 found:false 把降级位覆盖回 false——拉取快照是权威源）
    useSubagentStore().applyRecords(MAIN_SID, [makeRecord({ status: 'done' })])
    vi.mocked(sessionApi.getSubagentHistory).mockResolvedValue([])
    openSubagent({ virtualId: VIRTUAL_ID })
    const wrapper = mountTab()
    try {
      await settle(wrapper)

      // 生产路由按 payload.sessionId = 主 sid 走主键订阅；双键共用同一 handler 函数对象——
      // 断言主键注册点与虚拟分区键是同一函数（接线不漂移），经 handler 直接驱动。
      const handler = streamHandler()
      const mainCall = vi.mocked(events.on).mock.calls.findLast(([key]) => key === MAIN_SID)
      expect(mainCall?.[1]).toBe(handler)

      const bar = () => wrapper.find('[data-testid="subagent-stream-degraded"]')
      expect(bar().exists()).toBe(false)

      // recordId 过滤：非本 record 的降级帧不分派（降级位保持 false）
      handler({ type: 'session.subagentStreamDegraded', payload: { sessionId: MAIN_SID, recordId: 'sub-other' } })
      await settle(wrapper)
      expect(bar().exists()).toBe(false)

      // 命中本 record：一次性信号直写降级位 → 提示条可见（无任何 chunk/拉取参与）。
      // 本文件用真实 i18n（非 key 回显桩）——断言 zh-CN 实文（i18n key 锚见 SubagentTab.degraded.test.ts）
      handler({ type: 'session.subagentStreamDegraded', payload: { sessionId: MAIN_SID, recordId: SUB_ID } })
      await settle(wrapper)
      expect(bar().exists()).toBe(true)
      expect(bar().text()).toContain('实时流已降级')
    } finally {
      wrapper.unmount()
    }
  })

  it('无重复面板头（G9/F18）：不渲染引擎徽标；只读行身份带引擎缺省 pi', async () => {
    useSubagentStore().applyRecords(MAIN_SID, [makeRecord({ engine: undefined })])
    vi.mocked(sessionApi.getSubagentHistory).mockResolvedValue([])
    openSubagent({ virtualId: VIRTUAL_ID })
    const wrapper = mountTab()
    await settle(wrapper)
    expect(wrapper.find('[data-testid="subagent-engine-badge"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="drawer-subagent-head-agent"]').exists()).toBe(false)
    const readonly = wrapper.find('[data-testid="drawer-subagent-readonly-text"]')
    expect(readonly.exists()).toBe(true)
    expect(readonly.text()).toContain('pi')
    expect(readonly.text()).toContain('general-purpose')
    wrapper.unmount()
  })

  it('无重复面板头：engine=zcode → 只读行身份显示 zcode（头部 badge 已删）', async () => {
    useSubagentStore().applyRecords(MAIN_SID, [makeRecord({ engine: 'zcode' })])
    vi.mocked(sessionApi.getSubagentHistory).mockResolvedValue([])
    openSubagent({ virtualId: VIRTUAL_ID })
    const wrapper = mountTab()
    await settle(wrapper)
    expect(wrapper.find('[data-testid="subagent-engine-badge"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="drawer-subagent-readonly-text"]').text()).toContain('zcode')
    wrapper.unmount()
  })

  // ── 停因词展示（永久会话模型 §3.2.8 U8b：详情面板 stopReason 原文 kebab-case，对齐 U8a TUI 决策）──

  it('停因词：idle + stopReason → 标题栏渲染原文 kebab-case（为什么停一句话解释）', async () => {
    useSubagentStore().applyRecords(MAIN_SID, [
      makeRecord({ status: 'idle', stopReason: 'interrupted-by-restart' }),
    ])
    vi.mocked(sessionApi.getSubagentHistory).mockResolvedValue([])
    openSubagent({ virtualId: VIRTUAL_ID })
    const wrapper = mountTab()
    await settle(wrapper)
    const reason = wrapper.find('[data-testid="subagent-stop-reason"]')
    expect(reason.exists()).toBe(true)
    expect(reason.text()).toBe('interrupted-by-restart')
    wrapper.unmount()
  })

  it('停因词：轮收条已写的轮终（running + stopReason=failed，迁移期回落值）→ 有值即渲染', async () => {
    useSubagentStore().applyRecords(MAIN_SID, [
      makeRecord({
        status: 'running',
        stopReason: 'failed',
        result: 'round did not complete: boom',
      }),
    ])
    vi.mocked(sessionApi.getSubagentHistory).mockResolvedValue([])
    openSubagent({ virtualId: VIRTUAL_ID })
    const wrapper = mountTab()
    await settle(wrapper)
    const reason = wrapper.find('[data-testid="subagent-stop-reason"]')
    expect(reason.exists()).toBe(true)
    expect(reason.text()).toBe('failed')
    wrapper.unmount()
  })

  it('停因词：running（在途轮次无停因）与无 stopReason 的 record → 不渲染停因元素', async () => {
    useSubagentStore().applyRecords(MAIN_SID, [makeRecord({ status: 'running' })])
    vi.mocked(sessionApi.getSubagentHistory).mockResolvedValue([])
    openSubagent({ virtualId: VIRTUAL_ID })
    const wrapper = mountTab()
    await settle(wrapper)
    expect(wrapper.find('[data-testid="subagent-stop-reason"]').exists()).toBe(false)

    // idle 但无停因（从未收尾 / 存量数据）→ 同样不渲染
    useSubagentStore().applyRecords(MAIN_SID, [makeRecord({ status: 'idle' })])
    await settle(wrapper)
    expect(wrapper.find('[data-testid="subagent-stop-reason"]').exists()).toBe(false)
    wrapper.unmount()
  })

  // ── 轮收条事实展示（subagent-observability §3.4 u8：lastRound.failure + 被接管标注）──

  it('轮收条失败分类：lastRound.failure 在场 → 标题栏渲染 class.kind 点拼（danger 色档）', async () => {
    useSubagentStore().applyRecords(MAIN_SID, [
      makeRecord({
        status: 'idle',
        lastRound: {
          engineStopReason: 'error',
          failure: { class: 'provider', kind: 'rate_limited', retryable: 'conditional', raw: 'rpm 101/100' },
        },
      }),
    ])
    vi.mocked(sessionApi.getSubagentHistory).mockResolvedValue([])
    openSubagent({ virtualId: VIRTUAL_ID })
    const wrapper = mountTab()
    await settle(wrapper)
    const failure = wrapper.find('[data-testid="subagent-lastround-failure"]')
    expect(failure.exists()).toBe(true)
    expect(failure.text()).toBe('provider.rate_limited')
    expect(failure.classes()).toContain('text-danger')
    wrapper.unmount()
  })

  it('轮收条失败分类：user.cancelled → 渲染但落中性档（用户主动中止非失败）', async () => {
    useSubagentStore().applyRecords(MAIN_SID, [
      makeRecord({
        status: 'idle',
        lastRound: {
          engineStopReason: 'aborted',
          failure: { class: 'user', kind: 'cancelled', retryable: false, raw: 'user aborted' },
        },
      }),
    ])
    vi.mocked(sessionApi.getSubagentHistory).mockResolvedValue([])
    openSubagent({ virtualId: VIRTUAL_ID })
    const wrapper = mountTab()
    await settle(wrapper)
    const failure = wrapper.find('[data-testid="subagent-lastround-failure"]')
    expect(failure.exists()).toBe(true)
    expect(failure.classes()).toContain('text-neutral-dim')
    expect(failure.classes()).not.toContain('text-danger')
    wrapper.unmount()
  })

  it('被接管（promptDisposition=handled）→ handled 标注渲染；lastRound 缺省 → 两元素均不渲染', async () => {
    useSubagentStore().applyRecords(MAIN_SID, [
      makeRecord({ status: 'idle', lastRound: { promptDisposition: 'handled' } }),
    ])
    vi.mocked(sessionApi.getSubagentHistory).mockResolvedValue([])
    openSubagent({ virtualId: VIRTUAL_ID })
    const wrapper = mountTab()
    await settle(wrapper)
    expect(wrapper.find('[data-testid="subagent-lastround-handled"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="subagent-lastround-failure"]').exists()).toBe(false)
    wrapper.unmount()

    // lastRound 通道缺省（u3 runtime 产出前恒 undefined）→ 均不占位
    const wrapper2 = mountTab()
    useSubagentStore().applyRecords(MAIN_SID, [makeRecord({ status: 'idle' })])
    await settle(wrapper2)
    expect(wrapper2.find('[data-testid="subagent-lastround-handled"]').exists()).toBe(false)
    expect(wrapper2.find('[data-testid="subagent-lastround-failure"]').exists()).toBe(false)
    wrapper2.unmount()
  })

  it('空态：未选中 subagent 时渲染空态占位（首屏冒烟）', () => {
    const wrapper = mountTab()
    expect(wrapper.find('[data-testid="drawer-subagent-empty"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="drawer-subagent-tab"]').exists()).toBe(true)
    wrapper.unmount()
  })
})

describe('SubagentTab U4：zcode 终态渲染 + 运行中 coarse 提示', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    _resetDrawerForTest()
    bindDrawerSessionId(ref(MAIN_SID))
    // [subagent-detail-tabs] tab 分区键 = focusedSessionId（与 drawer 选中态分区同 sid）
    usePanelStore().loadSession(ROOT_PANEL_ID, MAIN_SID)
    vi.stubGlobal('ResizeObserver', NoopResizeObserver)
    HTMLElement.prototype.scrollTo = vi.fn()
    useSubagentStore().applyRecords(MAIN_SID, [makeRecord()])
  })

  it('running + engine=zcode → coarse 提示条渲染（文案含引擎名与「不支持实时流」）', async () => {
    useSubagentStore().applyRecords(MAIN_SID, [makeRecord({ engine: 'zcode' })])
    vi.mocked(sessionApi.getSubagentHistory).mockResolvedValue([])
    openSubagent({ virtualId: VIRTUAL_ID })
    const wrapper = mountTab()
    await settle(wrapper)
    const hint = wrapper.find('[data-testid="subagent-coarse-hint"]')
    expect(hint.exists()).toBe(true)
    expect(hint.text()).toContain('zcode')
    expect(hint.text()).toContain('不支持实时流')
    wrapper.unmount()
  })

  it('running + 无 engine（pi）→ 无提示条，恒订阅流式行为不变', async () => {
    // makeRecord 默认 status running（pi 真在跑场景）
    vi.mocked(sessionApi.getSubagentHistory).mockResolvedValue([])
    openSubagent({ virtualId: VIRTUAL_ID })
    const wrapper = mountTab()
    await settle(wrapper)
    expect(wrapper.find('[data-testid="subagent-coarse-hint"]').exists()).toBe(false)
    // pi 流式通路照旧：stream_delta 双键订阅已注册
    expect(events.on).toHaveBeenCalledWith(MAIN_SID, expect.any(Function))
    expect(events.on).toHaveBeenCalledWith(VIRTUAL_ID, expect.any(Function))
    wrapper.unmount()
  })

  it('sessionFile=null + engine=zcode → 仍发起 getSubagentHistory RPC，无空态短路', async () => {
    useSubagentStore().applyRecords(MAIN_SID, [
      makeRecord({ engine: 'zcode', sessionFile: null, status: 'done', endedAt: 2000 }),
    ])
    vi.mocked(sessionApi.getSubagentHistory).mockResolvedValue([])
    openSubagent({ virtualId: VIRTUAL_ID })
    const wrapper = mountTab()
    await settle(wrapper)
    expect(sessionApi.getSubagentHistory).toHaveBeenCalledWith(MAIN_SID, SUB_ID)
    // 选中态下不显示「未选中」空态，也无加载错误
    expect(wrapper.find('[data-testid="drawer-subagent-empty"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="drawer-subagent-error"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('历史返回 zcode Message[]（含 toolCalls 的 assistant turn）→ 正常渲染消息列表', async () => {
    useSubagentStore().applyRecords(MAIN_SID, [makeRecord({ engine: 'zcode', status: 'done' })])
    vi.mocked(sessionApi.getSubagentHistory).mockResolvedValue([
      { id: 'zc-u1', role: 'user', content: '分析仓库', status: 'complete', timestamp: 1000 },
      {
        id: 'zc-a1',
        role: 'assistant',
        content: '已完成分析',
        status: 'complete',
        timestamp: 2000,
        toolCalls: [
          {
            id: 'zc-tc1',
            toolName: 'Read',
            input: { path: 'a.ts' },
            output: 'file content',
            status: 'completed',
            startTime: 1500,
            endTime: 1600,
          },
        ],
      },
    ] as Message[])
    openSubagent({ virtualId: VIRTUAL_ID })
    const wrapper = mountTab()
    await settle(wrapper)
    const turns = wrapper.findAll('[data-testid="turn-stub"]')
    expect(turns.length).toBeGreaterThanOrEqual(1)
    expect(turns[0]?.text()).toContain('分析仓库')
    expect(turns[0]?.text()).toContain('已完成分析')
    wrapper.unmount()
  })

  it('RPC 失败 + engine=zcode 有 result → 错误面板内展示 outcome 摘要（不白屏）', async () => {
    useSubagentStore().applyRecords(MAIN_SID, [
      makeRecord({ engine: 'zcode', status: 'done', result: '最终结论：一切正常', endedAt: 2000 }),
    ])
    vi.mocked(sessionApi.getSubagentHistory).mockRejectedValue(new Error('rpc timeout'))
    openSubagent({ virtualId: VIRTUAL_ID })
    const wrapper = mountTab()
    await settle(wrapper)
    expect(wrapper.find('[data-testid="drawer-subagent-error"]').exists()).toBe(true)
    const summary = wrapper.find('[data-testid="subagent-outcome-summary"]')
    expect(summary.exists()).toBe(true)
    expect(summary.text()).toContain('最终结论：一切正常')
    wrapper.unmount()
  })

  it('RPC 返回空结果 + engine=zcode 有 result → 客户端 outcome 兜底派生视图渲染（不白屏）', async () => {
    useSubagentStore().applyRecords(MAIN_SID, [
      makeRecord({ engine: 'zcode', status: 'done', result: '兜底摘要文本', endedAt: 2000 }),
    ])
    vi.mocked(sessionApi.getSubagentHistory).mockResolvedValue([])
    openSubagent({ virtualId: VIRTUAL_ID })
    const wrapper = mountTab()
    await settle(wrapper)
    const turns = wrapper.findAll('[data-testid="turn-stub"]')
    expect(turns.length).toBeGreaterThanOrEqual(1)
    expect(turns[0]?.text()).toContain('do something')
    expect(turns[0]?.text()).toContain('兜底摘要文本')
    expect(wrapper.find('[data-testid="drawer-subagent-error"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('RPC 返回空结果 + pi record → seed task 用户气泡（1 turn），不注入兜底派生视图', async () => {
    // drawer-blank-fix T5 预期翻转（旧断言：0 turn「行为不变」）：u2 seed 生效后，pi 空历史
    // 种入 record.task 用户气泡（分区 1 turn），杜绝首开白屏；pi 仍不走 outcome 兜底派生视图。
    useSubagentStore().applyRecords(MAIN_SID, [makeRecord({ status: 'done', result: 'pi 轮终结果' })])
    vi.mocked(sessionApi.getSubagentHistory).mockResolvedValue([])
    openSubagent({ virtualId: VIRTUAL_ID })
    const wrapper = mountTab()
    await settle(wrapper)
    const turns = wrapper.findAll('[data-testid="turn-stub"]')
    expect(turns.length).toBe(1)
    expect(turns[0]?.text()).toContain('do something')
    expect(wrapper.find('[data-testid="subagent-outcome-summary"]').exists()).toBe(false)
    wrapper.unmount()
  })
})

/**
 * 非 pi 终态回填桥（status watch，D2）：运行中打开的 tab 在 record 跨越 running→终态 时经 loadSubagentData 重新拉取一次，
 * 对话流自动收敛到完整内容。四检查反例（pi 零变化 / vid 切换 / 已终态不二拉）同组守护。
 */
describe('SubagentTab 非 pi 终态回填（status watch，D2）', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    _resetDrawerForTest()
    bindDrawerSessionId(ref(MAIN_SID))
    // [subagent-detail-tabs] tab 分区键 = focusedSessionId（与 drawer 选中态分区同 sid）
    usePanelStore().loadSession(ROOT_PANEL_ID, MAIN_SID)
    vi.stubGlobal('ResizeObserver', NoopResizeObserver)
    HTMLElement.prototype.scrollTo = vi.fn()
    useSubagentStore().applyRecords(MAIN_SID, [makeRecord({ engine: 'zcode' })])
  })

  it('非 pi running→done 推送 → fetchAndInject 第 2 次拉取 + coarse hint 消失 + 终态内容出现', async () => {
    vi.mocked(sessionApi.getSubagentHistory)
      // 首次拉取：运行中空历史（窗口 B 形态，task seed 兜底）
      .mockResolvedValueOnce([])
      // 回填拉取：终态完整对话
      .mockResolvedValueOnce([
        { id: 'ref-u1', role: 'user', content: 'do something', status: 'complete', timestamp: 1000 },
        { id: 'ref-a1', role: 'assistant', content: '终态完整产出', status: 'complete', timestamp: 2000 },
      ] as Message[])
    openSubagent({ virtualId: VIRTUAL_ID })
    const wrapper = mountTab()
    await settle(wrapper)

    // 运行中形态：coarse hint 在场，首次拉取 1 次
    expect(wrapper.find('[data-testid="subagent-coarse-hint"]').exists()).toBe(true)
    expect(sessionApi.getSubagentHistory).toHaveBeenCalledTimes(1)

    // 终态推送（applyRecords → currentRecord status 跨越 running→done）
    useSubagentStore().applyRecords(MAIN_SID, [
      makeRecord({ engine: 'zcode', status: 'done', result: '终态完整产出', endedAt: 2000 }),
    ])
    await settle(wrapper)

    // 回填拉取触发第 2 次（同参数）
    expect(sessionApi.getSubagentHistory).toHaveBeenCalledTimes(2)
    expect(sessionApi.getSubagentHistory).toHaveBeenLastCalledWith(MAIN_SID, SUB_ID)
    // 黑盒 DOM：coarse hint 消失 + 终态内容出现在消息流
    expect(wrapper.find('[data-testid="subagent-coarse-hint"]').exists()).toBe(false)
    const turns = wrapper.findAll('[data-testid="turn-stub"]')
    expect(turns.length).toBeGreaterThanOrEqual(1)
    expect(turns[0]?.text()).toContain('do something')
    expect(turns[0]?.text()).toContain('终态完整产出')
    wrapper.unmount()
  })

  it('pi record（engine 缺省）同样推送 running→done → fetchAndInject 仍 1 次（零变化守护）', async () => {
    useSubagentStore().applyRecords(MAIN_SID, [makeRecord({ engine: undefined })])
    vi.mocked(sessionApi.getSubagentHistory).mockResolvedValue([])
    openSubagent({ virtualId: VIRTUAL_ID })
    const wrapper = mountTab()
    await settle(wrapper)
    expect(sessionApi.getSubagentHistory).toHaveBeenCalledTimes(1)

    useSubagentStore().applyRecords(MAIN_SID, [
      makeRecord({ engine: undefined, status: 'done', result: 'pi 结果', endedAt: 2000 }),
    ])
    await settle(wrapper)
    expect(sessionApi.getSubagentHistory).toHaveBeenCalledTimes(1)
    wrapper.unmount()
  })

  it('vid 切换：停留 B 期间推 A 终态 → 不为 A 触发加载；切回 A → vid watch 首次拉取兜底', async () => {
    const SUB_ID_B = 'sub-tab-2'
    const VIRTUAL_ID_B = subagentVirtualId(MAIN_SID, SUB_ID_B)
    const recordA = makeRecord({ engine: 'zcode' })
    useSubagentStore().applyRecords(MAIN_SID, [
      recordA,
      makeRecord({ subagentId: SUB_ID_B, engine: 'zcode' }),
    ])
    vi.mocked(sessionApi.getSubagentHistory).mockResolvedValue([])
    openSubagent({ virtualId: VIRTUAL_ID })
    const wrapper = mountTab()
    await settle(wrapper)
    expect(sessionApi.getSubagentHistory).toHaveBeenCalledTimes(1)

    // 切到 B：vid watch 首次拉取 B（第 2 次，参数 B）
    openSubagent({ virtualId: VIRTUAL_ID_B })
    await settle(wrapper)
    expect(sessionApi.getSubagentHistory).toHaveBeenCalledTimes(2)
    expect(sessionApi.getSubagentHistory).toHaveBeenLastCalledWith(MAIN_SID, SUB_ID_B)

    // 停留 B 期间 A 终态推送：status watch 的 vid 检查跳过（A 非 current vid，源变化即切换检查拦截）
    useSubagentStore().applyRecords(MAIN_SID, [
      makeRecord({ engine: 'zcode', status: 'done', result: 'A 结果', endedAt: 3000 }),
      makeRecord({ subagentId: SUB_ID_B, engine: 'zcode' }),
    ])
    await settle(wrapper)
    expect(sessionApi.getSubagentHistory).toHaveBeenCalledTimes(2)

    // 切回 A：vid watch 首次拉取兜底（非 status watch）
    openSubagent({ virtualId: VIRTUAL_ID })
    await settle(wrapper)
    expect(sessionApi.getSubagentHistory).toHaveBeenCalledTimes(3)
    expect(sessionApi.getSubagentHistory).toHaveBeenLastCalledWith(MAIN_SID, SUB_ID)
    wrapper.unmount()
  })

  it('打开时已终态 → 首次拉取后推 records（status 不变 done→done）→ 不二次加载', async () => {
    useSubagentStore().applyRecords(MAIN_SID, [
      makeRecord({ engine: 'zcode', status: 'done', result: '结果', endedAt: 2000 }),
    ])
    vi.mocked(sessionApi.getSubagentHistory).mockResolvedValue([])
    openSubagent({ virtualId: VIRTUAL_ID })
    const wrapper = mountTab()
    await settle(wrapper)
    expect(sessionApi.getSubagentHistory).toHaveBeenCalledTimes(1)

    // runtime 全量帧重推（status 无跨越）
    useSubagentStore().applyRecords(MAIN_SID, [
      makeRecord({ engine: 'zcode', status: 'done', result: '结果', endedAt: 2000 }),
    ])
    await settle(wrapper)
    expect(sessionApi.getSubagentHistory).toHaveBeenCalledTimes(1)
    wrapper.unmount()
  })
})

// ── [W0/V8] agentcall 标题 meta 锚定（findAgentCall 消费合并派生视图；显式预期变化：无值 → 有值）──
// mock 输入按 D2-R3 契约形状（id/agent/slug/status/startedAt/sessionId、phase 可 undefined）；
// U2 合并派生视图落地后由主 agent 复核真实形状。

describe('SubagentTab [W0/V8] agentcall 标题 meta（findAgentCall 命中合并派生视图行）', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    _resetDrawerForTest()
    bindDrawerSessionId(ref(MAIN_SID))
    // [subagent-detail-tabs] tab 分区键 = focusedSessionId（与 drawer 选中态分区同 sid）
    usePanelStore().loadSession(ROOT_PANEL_ID, MAIN_SID)
    vi.stubGlobal('ResizeObserver', NoopResizeObserver)
    HTMLElement.prototype.scrollTo = vi.fn()
    // findAgentCall 读 panelStore.focusedSessionId（agentcall 两段式虚拟 id 不含 mainSid）
    usePanelStore().loadSession(ROOT_PANEL_ID, MAIN_SID)
    useSubagentStore().applyRecords(MAIN_SID, [makeRecord()])
  })

  /** 种 workflow 分区（applyRecords 已私有化，直写分区 ref——不可变替换触发响应性） */
  function seedWorkflowRecords(agentCalls: WorkflowAgentCall[]): void {
    const workflowStore = useWorkflowStore()
    workflowStore.recordsBySession = new Map(workflowStore.recordsBySession).set(MAIN_SID, [
      {
        runId: 'wf-v8',
        scriptName: 'review-fix-loop',
        status: 'running',
        startedAt: new Date().toISOString(),
        agentCalls,
        stateFilePath: '',
      },
    ])
  }

  it('盲区窗口 record-only 行已可命中：标题 meta 显示 agent 名（旧形态 agentCalls 空 → 「subagent」兜底）', async () => {
    seedWorkflowRecords([
      { id: 0, agent: 'reviewer-1', status: 'running', startedAt: new Date().toISOString(), sessionId: 'acs-v8-1' },
      { id: 1, agent: 'reviewer-2', status: 'running', startedAt: new Date().toISOString(), sessionId: 'acs-v8-2' },
    ])
    vi.mocked(sessionApi.getAgentCallHistory).mockResolvedValue([])
    openSubagent({ virtualId: agentCallVirtualId('acs-v8-1') })

    const wrapper = mountTab()
    await settle(wrapper)
    // 标题栏 agent 名来自 findAgentCall（合并派生视图 record-only 行携带 sessionId + agent）
    expect(wrapper.text()).toContain('reviewer-1')
    // 返回按钮已随 drawer workflow tab 删除移除（[2026-10-19]）
    expect(wrapper.find('[data-testid="drawer-subagent-back"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('无值形态对照：agentCalls 空（盲区旧形态）→ 标题回退「subagent」兜底，不炸', async () => {
    seedWorkflowRecords([])
    vi.mocked(sessionApi.getAgentCallHistory).mockResolvedValue([])
    openSubagent({ virtualId: agentCallVirtualId('acs-v8-none') })

    const wrapper = mountTab()
    await settle(wrapper)
    expect(wrapper.find('[data-testid="drawer-subagent-tab"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('subagent')
    expect(wrapper.text()).not.toContain('reviewer-1')
    wrapper.unmount()
  })
})

describe('subagent composer 挂载门（chatCapable，subagent-composer 2026-10-18）', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    _resetDrawerForTest()
    bindDrawerSessionId(ref(MAIN_SID))
    usePanelStore().loadSession(ROOT_PANEL_ID, MAIN_SID)
    vi.stubGlobal('ResizeObserver', NoopResizeObserver)
    HTMLElement.prototype.scrollTo = vi.fn()
    vi.mocked(sessionApi.getSubagentHistory).mockResolvedValue([])
  })

  it('chatCapable=true：挂 composer 带（.composer-band 同壳）+ 只读提示行消失', async () => {
    useSubagentStore().applyRecords(MAIN_SID, [makeRecord({ status: 'idle', chatCapable: true })])
    openSubagent({ virtualId: VIRTUAL_ID })
    const wrapper = mountTab()
    await settle(wrapper)
    const band = wrapper.find('[data-testid="drawer-subagent-composer-band"]')
    expect(band.exists()).toBe(true)
    expect(band.classes()).toContain('composer-band')
    expect(wrapper.find('[data-testid="composer-stub"]').exists()).toBe(true)
    // 未停止实例不渲染已停诊断行（G9/F21：仅已停 chatCapable 实例可见）
    expect(wrapper.find('[data-testid="drawer-subagent-stopped-diagnostics"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('chatCapable 缺省（未刷新旧帧语义 = 不支持）：不挂带，回退只读提示', async () => {
    useSubagentStore().applyRecords(MAIN_SID, [makeRecord({ status: 'idle' })])
    openSubagent({ virtualId: VIRTUAL_ID })
    const wrapper = mountTab()
    await settle(wrapper)
    expect(wrapper.find('[data-testid="drawer-subagent-composer-band"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('chatCapable=false（引擎声明不支持）：不挂带', async () => {
    useSubagentStore().applyRecords(MAIN_SID, [makeRecord({ status: 'idle', chatCapable: false })])
    openSubagent({ virtualId: VIRTUAL_ID })
    const wrapper = mountTab()
    await settle(wrapper)
    expect(wrapper.find('[data-testid="drawer-subagent-composer-band"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('已停止实例（F21）：仍挂 composer 带（发送门在 lane.send 拒绝并弹 err toast「该子代理已停止」）', async () => {
    useSubagentStore().applyRecords(MAIN_SID, [
      makeRecord({ status: 'idle', chatCapable: true, stopReason: 'cancelled' }),
    ])
    openSubagent({ virtualId: VIRTUAL_ID })
    const wrapper = mountTab()
    await settle(wrapper)
    expect(wrapper.find('[data-testid="drawer-subagent-composer-band"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="drawer-subagent-readonly-text"]').exists()).toBe(false)
    // 已停诊断行（composer 带上方，诊断只读行 v-else 分支不可达时的承接面）：已停文案 + 停因词同源可见
    const stoppedRow = wrapper.find('[data-testid="drawer-subagent-stopped-diagnostics"]')
    expect(stoppedRow.exists()).toBe(true)
    expect(stoppedRow.text()).toContain('该子代理已停止')
    expect(stoppedRow.find('[data-testid="subagent-stop-reason"]').text()).toBe('cancelled')
    wrapper.unmount()
  })
})
})

// ═══════════ 来源节：subagent-composer-lane ═══════════

describe('subagent-composer-lane', () => {
const MAIN_SID = 's-lane-main'
const SUB_ID = 'sub-lane-1'
const VID = subagentVirtualId(MAIN_SID, SUB_ID)

function makeRecord(overrides: Partial<SubagentRecord> = {}): SubagentRecord {
  return {
    subagentId: SUB_ID,
    sessionFile: null,
    agent: 'general-purpose',
    slug: 'worker',
    task: 'do something',
    status: 'idle',
    ...overrides,
  }
}

describe('subagent composer 通道', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    clearToasts()
    vi.mocked(subagentAction).mockResolvedValue(undefined)
  })

  it('发送：vid 解构为 mainSid + subagentId 走 subagentAction(message)，受理返回 true', async () => {
    useSubagentStore().applyRecords(MAIN_SID, [makeRecord()])
    const lane = useSubagentComposerLane(computed(() => VID))
    expect(lane.isLane.value).toBe(true)

    const accepted = await lane.send([{ type: 'text', text: '换个角度查 Z' }])
    expect(accepted).toBe(true)
    expect(subagentAction).toHaveBeenCalledWith(MAIN_SID, 'message', {
      subagentId: SUB_ID,
      text: '换个角度查 Z',
    })
  })

  it('发送失败：返回 false（R2-A5 契约——调用方恢复草稿），不向上抛', async () => {
    useSubagentStore().applyRecords(MAIN_SID, [makeRecord()])
    vi.mocked(subagentAction).mockRejectedValue(new Error('Session not active'))
    const lane = useSubagentComposerLane(computed(() => VID))

    await expect(lane.send([{ type: 'text', text: 'x' }])).resolves.toBe(false)
  })

  it('已停止实例（F21）：发送被拒 → err toast「该子代理已停止」且不触达 RPC', async () => {
    useSubagentStore().applyRecords(MAIN_SID, [
      makeRecord({ status: 'idle', chatCapable: true, stopReason: 'cancelled' }),
    ])
    const lane = useSubagentComposerLane(computed(() => VID))
    await expect(lane.send([{ type: 'text', text: 'x' }])).resolves.toBe(false)
    expect(subagentAction).not.toHaveBeenCalled()
    const errorToast = useToast().toasts.value.find((toast) => toast.type === 'error')
    expect(errorToast).toBeDefined()
    expect(errorToast?.message).toContain('该子代理已停止')
  })

  it('非虚拟 id：isLane=false，send 不触达 RPC', async () => {
    const lane = useSubagentComposerLane(computed(() => 'real-session-id'))
    expect(lane.isLane.value).toBe(false)
    await expect(lane.send([{ type: 'text', text: 'x' }])).resolves.toBe(false)
    expect(subagentAction).not.toHaveBeenCalled()
  })

  it('isStreaming：record 在途（running 且无轮终）= true；中止走 cancel 通道', async () => {
    const store = useSubagentStore()
    store.applyRecords(MAIN_SID, [makeRecord({ status: 'running' })])
    const lane = useSubagentComposerLane(computed(() => VID))
    expect(lane.isStreaming.value).toBe(true)

    await lane.abort()
    expect(subagentAction).toHaveBeenCalledWith(MAIN_SID, 'cancel', { subagentId: SUB_ID })
    // 乐观翻边（cancelSubagent store 语义）：中止后 stop 态即退
    expect(lane.isStreaming.value).toBe(false)
  })

  it('ref 响应性：sessionId 切入虚拟 id 即进入通道（切 tab 场景）', () => {
    const sid = ref<string | null>('real-session-id')
    const lane = useSubagentComposerLane(computed(() => sid.value))
    expect(lane.isLane.value).toBe(false)
    sid.value = VID
    expect(lane.isLane.value).toBe(true)
  })
})
})

