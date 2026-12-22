/**
 * Composer 集成测试共享 mock 骨架（范式同 sidebar-mount.ts / chat-stream-mount.ts）。
 *
 * 用法契约：vi.mock 注册留在测试文件（mock 是文件作用域），测试文件以
 * `vi.mock(mod, () => composerXxxModule())` 顶层转发本 helper 导出——同 sidebar-mount.ts
 * 先例。工厂每次调用返回新对象；composerChatModule 的 api 对象在工厂体内创建一次
 * （vi.mock factory 每模块图只执行一次）：测试经 `import { useChat }` 拿到与组件同一
 * 实例的 spy 做断言（每调用新建 = 断言空转假绿）。
 *
 * 现役消费文件与形态（两侧清单并集）：
 * - composer-fork-mode：useChat 委托 composerChatModule + composerChildStubs
 * - composer-slash-injection / composer-file-injection / composer-session-injection /
 *   force-quit-draft-recovery-dom：stores/chat + stores/session 委托工厂或仅
 *   composerChildStubs，mock 段各自内联（见下方差异化清单）
 * - composer-bar-density-wiring / composer-smoke：session mock / 子组件 stub /
 *   ComposerInput 共用部分复用
 * - composer-history-cache：已并入 panel/composer-fork-mode.test.ts（源文件已删除，见其「来源：composer-history-cache.test.ts」段注）
 *
 * 另供两类变体工厂：makeComposerChatApiMock（useChat 的 spy 对象——断言需直接引用
 * send/steer/followUp 的文件持有单例后自建 vi.mock 包装）；makeFocusableComposerInputMock
 * （emits 增 focus/blur 的 ComposerInput 变体——聚焦行为测试用，expose 面与基型一致）。
 *
 * spy 单例族（bash-mode / compact-queue / dispatch-route / btw-button 四文件的装配形态，
 * useChat / flow / session 注册统一走 composer-shell-mount.ts 副作用模块）：
 * composerChatApiSpy（makeComposerChatApiMock 的单例形态——@/api 工厂执行期就要解引用
 * 它（chat 组转发），本地 const 彼时 TDZ，故必须单例驻本文件）；composerChatSpyModule
 * （useChat 工厂转发单例 + resetChatModuleState 超集键）；composerApiModuleWithChat
 * （@/api 加 chat 组 = spy 转发 + streamSubscribe）；composerApiModuleWithChatAndBtw
 * （再加 getHistory 回放路径 + composerBtwApiSpy 组）。
 *
 * W4：useNewTaskFlow 的 currentCwd 必须是真实 Vue ref（Composer 的
 * useProjectSkills(flow.currentCwd) 对它 watch，裸 { value } 对象触发 Vue warn）——
 * composerFlowModule 与各文件内联 flow mock 的 currentCwd 都必须给真 ref。
 *
 * vitest 按测试文件隔离模块图：本 helper 导出在每个测试文件内是独立实例（文件内 mock
 * 工厂与断言共享同一批 vi.fn）。
 *
 * 差异化部分（有意不收敛，各测试文件自留）：
 * - ComposerInput mock：expose 的 spy 面不同者自留（insertFileChip / insertSessionChip /
 *   insertSlashChip+insertSkillChip / 完整 expose 面带 insertTextAtCursor）；
 *   density-wiring 与 smoke 的共用部分（clear/setText/insertSlashChip/getSegments +
 *   input 事件捕获）收敛为 makeComposerInputMock 工厂
 * - composer-session-injection：sessionStore 需可变 active（vi.hoisted sessionState），
 *   保留本地；本 helper 只提供静态 active: undefined 版
 * - composer-file-injection：flow mock 带 pendingPreset（landing 态 launchConfigView
 *   解析消费），相对 composerFlowModule 为超集，内联自足
 */
import { ref } from 'vue'
import { beforeEach, expect, vi } from 'vitest'
import { defineComponent } from 'vue'
import type { SessionGroup } from '@taiji/shared'
import type { Component, ComponentObjectPropsOptions, Ref } from 'vue'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { textToSegments } from '@taiji/shared'
import { triggerEnterForkMode } from '@/composables/panel/useForkModeChannel'

/** '@/composables/features/chat/useChat' mock 工厂（Composer 消费方 7 键全量）。
 *  api 对象在工厂内创建一次（vi.mock factory 每模块图只执行一次）：测试经
 *  `import { useChat }` 拿到与组件同一实例的 spy 做断言（每调用新建 = 断言空转假绿）。 */
export function composerChatModule() {
  const api = {
    send: vi.fn(),
    steer: vi.fn(),
    followUp: vi.fn(),
    abort: vi.fn(),
    compact: vi.fn(),
    editAndResend: vi.fn(),
    hydrateHistory: vi.fn(),
  }
  return { useChat: () => api }
}

/**
 * useChat 的 spy 对象工厂（断言需直接引用 send/steer/followUp 的文件用）：
 * 七个动作方法带 resolve 基线（Composer 内部若 await 链路不悬空）；sendBash/abortBash
 * 是 bash 路文件（send-button-states / smoke 等）的消费方，对其余文件为无害多余键。
 * 持有方式：
 *   const chatApiMock = makeComposerChatApiMock()
 *   vi.mock('@/composables/features/chat/useChat', () => ({ useChat: () => chatApiMock }))
 * （工厂外层闭包不立即解引用 chatApiMock，vi.mock hoisting 下安全——useChat() 在
 * mount 时才求值，彼时模块体已执行。）
 */
export function makeComposerChatApiMock() {
  return {
    send: vi.fn(() => Promise.resolve()),
    steer: vi.fn(() => Promise.resolve()),
    followUp: vi.fn(() => Promise.resolve()),
    abort: vi.fn(() => Promise.resolve()),
    compact: vi.fn(() => Promise.resolve()),
    editAndResend: vi.fn(),
    hydrateHistory: vi.fn(),
    sendBash: vi.fn(() => Promise.resolve()),
    abortBash: vi.fn(() => Promise.resolve()),
  }
}

/**
 * useChat spy 单例（shell-mount 装配链的文件内共享锚点）：useChat 工厂、@/api 的 chat 组
 * 转发、测试断言三方引用同一批 vi.fn——与原各文件 vi.hoisted chatApiMock 语义一致。
 * 必须驻本文件做模块级单例（不能由测试文件持本地 const 再传入工厂）：@/api mock 工厂
 * 执行期（import 链上）就要解引用它，本地 const 彼时处于 TDZ。
 */
export const composerChatApiSpy = makeComposerChatApiMock()

/**
 * '@/composables/features/chat/useChat' mock 工厂（spy 单例转发形态，注册走
 * composer-shell-mount.ts）：resetChatModuleState 是 queue 链路文件的消费方，
 * 对 bash / btw 文件为无害多余键（超集）。
 */
export function composerChatSpyModule() {
  return {
    useChat: () => composerChatApiSpy,
    resetChatModuleState: vi.fn(),
  }
}

/** @/api 的 chat 组（spy 转发 + streamSubscribe 订阅退订形）——flush 链路共用段。 */
function composerChatApiGroup() {
  const chatApi = composerChatApiSpy
  return {
    send: chatApi.send,
    steer: chatApi.steer,
    streamSubscribe: vi.fn(() => () => {}),
  }
}

/**
 * '@/api' mock 工厂（chat 组增量形态）：compact-queue / dispatch-route 等走真实
 * flush 链路的文件用——queue.flush 内部经 api.chat.send 提交，与 useChat mock 的
 * send 是同一 vi.fn（断言范围不分裂）。
 */
export function composerApiModuleWithChat() {
  return {
    ...composerApiModule(),
    chat: composerChatApiGroup(),
  }
}

/** btw 域 api spy 单例（btw-button：beforeEach 重播种 + 用例内 mockResolvedValue 驱动）。 */
export const composerBtwApiSpy = { list: vi.fn(), create: vi.fn(), remove: vi.fn() }

/**
 * btw 面 api spy 单例（importActual 合并形态的断言锚点）：btw 面 4 文件（btw-panel /
 * btw-overlay-routing / btw-panel-contract-invisible / composer-band-alignment）经
 * composerApiModuleActualWithBtw 注册后，用本单例播种 list 返回值 / 断言调用。
 *
 * W4b：`list` 成员现挂在 **session.listSessions** 上（btw 线进通用列表，btw.list 退役）——
 * spy 单例名保留（多文件断言锚点），入参从 mainSid 变为 { surface:'btw', mainSessionId }、
 * 返回值从 BtwThreadInfo[] 变为 SessionGroup[]（见 btwLineGroups 构造器）。
 */
export const composerBtwApiMock = { list: vi.fn(), create: vi.fn(), remove: vi.fn() }

/** W4b 线列表 reply 构造：session.list {surface:'btw'} → SessionGroup[]（单 cwd 组） */
export function btwLineGroups(...lines: Array<{ id: string; label?: string }>): SessionGroup[] {
  return [{
    cwd: '/repo/main',
    sessions: lines.map((l, i) => ({
      id: l.id,
      label: l.label ?? `btw-${i + 1}`,
      cwd: '/repo/main',
      status: 'idle' as const,
      lastActiveAt: 0,
      surface: 'btw' as const,
    })),
  }]
}

/**
 * '@/api' mock 工厂（importActual 合并形态）：btw 域替换为 composerBtwApiMock，
 * 线列表经 session.listSessions 接线（W4b），门面其余域保真。
 * 注册形态 `vi.mock('@/api', composerApiModuleActualWithBtw)`。
 */
export async function composerApiModuleActualWithBtw(
  importActual: <T = unknown>() => Promise<T>,
) {
  const actual = await importActual<Record<string, object>>() as { session?: object }
  return {
    ...actual,
    btw: composerBtwApiMock,
    session: { ...actual.session, listSessions: composerBtwApiMock.list },
  }
}

/**
 * '@/api' mock 工厂（chat + btw 组增量形态，btw-button 专用）：chat 组加 getHistory
 * 回放路径（空快照即可，drawer 选中线不走失败告警路径）；**W4b 起 badge 数据源 =
 * session.listSessions**（btw 线进通用列表，btw.list 退役——spy 单例名保留，接线改
 * session 域）。
 */
export function composerApiModuleWithChatAndBtw() {
  return {
    ...composerApiModule(),
    chat: {
      ...composerChatApiGroup(),
      getHistory: vi.fn().mockResolvedValue({ messages: [], truncated: false, loadedTurns: 0, totalTurnsEstimate: 0 }),
    },
    session: { setThinkingLevel: vi.fn(async (sessionId: string, level: string) => ({ sessionId, level })), listSessions: composerBtwApiSpy.list },
    btw: { create: composerBtwApiSpy.create, remove: composerBtwApiSpy.remove },
  }
}

/**
 * '@/composables/features/new-task/useNewTaskFlow' mock 工厂（四文件消费方并集超集，
 * 多余键为无害 vi.fn / ref）。W4：currentCwd 统一真 ref 形态（见文件头注释）。
 */
export function composerFlowModule() {
  return {
    useNewTaskFlow: () => ({
      startFlow: vi.fn(),
      submitFirstMessage: vi.fn(),
      currentModel: ref<string | null>(null),
      setPendingModel: vi.fn(),
      pendingPreset: ref(null),
      state: ref('idle'),
      currentSessionId: ref<string | null>(null),
      currentCwd: ref<string | null>(null),
    }),
    resetNewTaskFlow: vi.fn(),
  }
}

/** '@/api' mock 工厂（project/model/session/composer/config 五组；config 供 W4 skill 加载）。 */
export function composerApiModule() {
  return {
    project: {
      load: vi.fn().mockResolvedValue({ projects: [], activeProjectId: '' }),
    },
    model: { switchModel: vi.fn() },
    // W4b：session.listSessions 进公共 session 组（useBtwTabData badge 数据源——btw 线进
    // 通用列表；缺省空列表 = 无名下线，mount Composer 的文件不再踩「未 mock 方法」降级路径）
    session: { setThinkingLevel: vi.fn(async (sessionId: string, level: string) => ({ sessionId, level })), listSessions: vi.fn().mockResolvedValue([]) },
    composer: {
      getMentionCandidates: vi.fn().mockResolvedValue([]),
      getFileCandidates: vi.fn().mockResolvedValue([]),
    },
    config: {
      // W4：useGlobalSkills/useProjectSkills 调用
      getGlobalSkills: vi.fn().mockResolvedValue([]),
      getProjectSkills: vi.fn().mockResolvedValue([]),
      onSkillCacheInvalidated: () => () => {},
      // model-tiers 档位徽标订阅（useModelTiers，wave-2 composer 档位入口）
      onModelTiers: () => () => {},
    },
  }
}

/** '@/composables/features/settings/useProjectSkills' mock 工厂（landing skill 双钩子空表态）。 */
export function composerProjectSkillsModule() {
  return {
    useProjectSkills: () => ({ projectSkills: [] }),
    useGlobalSkills: () => ({ globalSkills: [] }),
  }
}

/** useSidebar fork 编排断言锚点（fork 发送链路的 spy 单例，文件内直接 import 断言）。 */
export const composerForkSessionAskSpy = vi.fn(() => Promise.resolve())

/**
 * '@/composables/features/sidebar/useSidebar' mock 工厂（fork 模式族文件共用）：
 * forkSessionAsk 走 composerForkSessionAskSpy 单例——测试文件 import 该 spy 直接
 * 断言「fork 发送走了 ask 编排」。
 */
export function composerSidebarForkModule() {
  return {
    useSidebar: () => ({ forkSessionAsk: composerForkSessionAskSpy, forkSession: vi.fn() }),
  }
}

/**
 * fork 模式信号进入 + flush（真实信号链装配样板单源）：triggerEnterForkMode 写
 * channel signal → Composer 内 watch → staging.enter，一次 nextTick flush 后 banner
 * 形态可断言。fork-mode / staging-banner / fast-fork 等文件的
 * 「trigger + nextTick」样板收敛于此，调用点 `await enterForkMode(wrapper, sid)`。
 */
export async function enterForkMode(
  wrapper: { vm: { $nextTick: () => Promise<void> } },
  sessionId: string,
  modeId = 'm1',
): Promise<void> {
  triggerEnterForkMode(sessionId, modeId)
  await wrapper.vm.$nextTick()
}

/**
 * '@/stores/chat' mock 工厂（Composer 构造期读取不报错的最小 stub）。
 * isActive（合并态）驱动停止按钮/steer guard，恒 false（非活跃）。
 */
export function composerChatStoreModule() {
  return {
    useChatStore: () => ({
      isStreaming: ref(false),
      isActive: () => false,
      getRetryState: () => undefined,
      isCompacting: () => false,
      // [u6b] 发送位四态渲染即读 occupancy 派生视图（sendButtonState ← effectivePhase），mock 需提供
      sessionPhase: () => ({ turn: 'idle', compacting: false, bash: false }),
      getMessages: () => [],
      getOccupancy: () => ({ turn: 'idle', compacting: false, bash: false }),
      // useLoadMoreHistory 的 watch getter 读 store（core createChatStore 成员）：
      // tick=0 让基线前置 watch 恒不置位
      getBaselinePrependTick: () => 0,
    }),
  }
}

/** '@/stores/session' mock 工厂（静态无活跃态；applySnapshot 供 features/useModel 回执写）。 */
export function composerSessionStoreModule() {
  return {
    useSessionStore: () => ({ active: undefined, list: [], applySnapshot: vi.fn() }),
  }
}

const SIMPLE = defineComponent({ name: 'SimpleStub', template: '<div />' })

/** Composer 兄弟子组件空 stub（四文件逐字相同；CommandPopover 需透传 slot）。
 *  ContextCapacityPopover 平铺触发器带 useContextUsage 恢复路径（getContext RPC），
 *  stub 防止 RPC 依赖泄进 Composer mount 族用例（组件行为归各自组件级测试）。 */
export const composerChildStubs = {
  CommandPopover: defineComponent({ name: 'CommandPopover', template: '<div><slot /></div>' }),
  AddMenuPopover: SIMPLE,
  ContextChipsBar: SIMPLE,
  ContextCapacityPopover: SIMPLE,
  ModelSelectPopover: SIMPLE,
  ThinkingLevelPopover: SIMPLE,
  RetryIndicator: SIMPLE,
  QueueBubble: SIMPLE,
}

/** Composer mount 测试的 beforeEach 状态复位：pinia 重建 + mock 调用清零 + 输入捕获清空。 */
export function resetComposerMountState(lastInputText: Ref<string>) {
  setActivePinia(createPinia())
  vi.clearAllMocks()
  lastInputText.value = ''
}

/**
 * 基础族装配（bash-mode 形态，hook 注册式——同 app-update-mount 的
 * setupAppUpdateLifecycle 先例）：ComposerInput mock + 壳 stub 组合 + 逐用例重置
 * （resetComposerMountState）一并装配，测试文件不再自写 beforeEach 块——装配段
 * 行数压到 fallow 克隆阈值以下（族内文件脚手架趋同时不构成克隆组）。
 */
export function setupComposerBaseHarness() {
  const { lastInputText, ComposerInputMock } = makeComposerInputMock()
  const otherStubs = { ComposerInput: ComposerInputMock, ...composerChildStubs }
  beforeEach(() => {
    resetComposerMountState(lastInputText)
  })
  return { ComposerInputMock, otherStubs }
}

/** mountComposer 工厂：固定 props 形 + 全局 stubs 注入（各文件 stubs 差异经参数承接）。 */
export function mountComposerWithStubs(
  composer: Component,
  stubs: Record<string, Component>,
): (props: { sessionId: string | null; variant?: 'panel' | 'landing' }) => ReturnType<typeof mount> {
  return (props) => mount(composer, { props, global: { stubs } })
}

/**
 * 「输入文本 + Enter 发送」交互驱动工厂：emit input 设 draft + emit keydown Enter 触发
 * onSend，双 nextTick flush（onSend 是 async 链）。bash-mode / compact-queue 的键路
 * 交互单源——文件持各自 harness 的 ComposerInputMock 后一行建驱动，调用点签名
 * typeAndEnter(wrapper, text) 不变。
 */
export function makeTypeAndEnter(ComposerInputMock: Component) {
  return async (wrapper: ReturnType<typeof mount>, text: string): Promise<void> => {
    wrapper.findComponent(ComposerInputMock).vm.$emit('input', text)
    await wrapper.vm.$nextTick()
    wrapper.findComponent(ComposerInputMock).vm.$emit('keydown', new KeyboardEvent('keydown', { key: 'Enter' }))
    await wrapper.vm.$nextTick()
    await wrapper.vm.$nextTick() // onSend 是 async，需 flush
  }
}

/**
 * ComposerInput mock 工厂（density-wiring / smoke / bash-mode / compact-queue /
 * dispatch-route / btw-button 共用 expose 面）：input 事件捕获进 lastInputText 供
 * getSegments 读段；testid 锚点供冒烟断言。beforeEach 重置 lastInputText.value = ''
 * 即可复用于下一用例。lastSetText 记录 setText 收到的值（孤儿草稿恢复类用例的落值观察点）。
 * extraEmits 供变体追加事件声明（makeFocusableComposerInputMock
 * 的 focus/blur 即经此注入）。expose 含 getText（Composer.vue 切 session 存草稿读它），
 * setup 返回 clear/setText 供 wrapper.vm 直取断言（bash/queue/dispatch 的 vm.clear 面）。
 */
function buildComposerInputMock(
  extraEmits: Record<string, null> = {},
  opts: { props?: ComponentObjectPropsOptions; extendExpose?: (lastInputText: Ref<string>) => Record<string, unknown> } = {},
) {
  const lastInputText = ref('')
  const lastSetText = ref<string | null>(null)
  const ComposerInputMock = defineComponent({
    name: 'ComposerInput',
    // 与真实 ui ComposerInput 的最小 props 面：disabled 是声明 prop（非根 div attr 透传）——
    // 不声明时 `:disabled="false"` 会渲染成 `disabled="false"` 字符串 attr，使 disabled 断言失真
    props: { disabled: { type: Boolean, default: false }, ...opts.props },
    emits: { input: (val: string) => { lastInputText.value = val; return true }, keydown: null, 'slash-trigger': null, 'file-trigger': null, ...extraEmits },
    setup(_, { expose }) {
      const clear = vi.fn()
      const setText = vi.fn((text: string) => { lastSetText.value = text })
      expose({ clear, setText, insertSlashChip: vi.fn(), getSegments: () => textToSegments(lastInputText.value), getText: () => lastInputText.value, ...opts.extendExpose?.(lastInputText) })
      return { clear, setText }
    },
    template: '<div data-testid="composer-input" />',
  })
  return { lastInputText, lastSetText, ComposerInputMock }
}

export function makeComposerInputMock() {
  return buildComposerInputMock()
}

/**
 * ComposerInput mock 的聚焦行为变体：emits 声明增 focus/blur（聚焦测试经
 * vm.$emit('focus'/'blur') 驱动 Composer 的 @focus/@blur 监听），expose 面与
 * 基型一致（聚焦测试只发事件，不读 expose 方法）。
 */
export function makeFocusableComposerInputMock() {
  return buildComposerInputMock({ focus: null, blur: null })
}

/**
 * ComposerInput mock 的键盘交互变体：声明 placeholder/disabled props（用例断言
 * input.props('placeholder') 透传，未声明则沦为 attr 读不到）+ expose 补
 * moveCaretVertical（composer-shell inputRef 契约成员，方向键处理消费）。
 */
export function makeKeyboardComposerInputMock() {
  return buildComposerInputMock({}, {
    props: { placeholder: { type: String, default: '' }, disabled: { type: Boolean, default: false } },
    extendExpose: () => ({ moveCaretVertical: () => 'edge' }),
  })
}

/**
 * landing shell 冒烟断言（AGENTS.md MANDATORY 渲染 gate 单源）：composer-box /
 * composer-input testid 在 DOM——防「单测全绿但 Landing 态无 composer 输入区」事故重演。
 */
export function expectLandingShellDom(wrapper: { find: (s: string) => { exists: () => boolean } }) {
  // composer-box：Composer.vue:32 的 testid（01-chat-panel-composer spec（demo） §2（Composer）§3 文档入口 testid）
  expect(wrapper.find('[data-testid="composer-box"]').exists()).toBe(true)
  // composer-input：AGENTS.md 首屏冒烟模板断言项（事故复现点：曾全绿但此处 DOM 缺失）
  expect(wrapper.find('[data-testid="composer-input"]').exists()).toBe(true)
}

/** fork 模式视觉断言单源：banner 在场 + composer-box 无 fork-mode 染色（[HISTORICAL] 整框染色档已退役，banner 图标是唯一 accent 染色点）。 */
export function expectForkModeVisual(wrapper: { find: (s: string) => { exists: () => boolean; classes: () => string[] } }) {
  const box = wrapper.find('[data-testid="composer-box"]')
  expect(box.classes()).not.toContain('fork-mode')
  // staging banner DOM 存在（模式标识载体）
  expect(wrapper.find('[data-testid="composer-mode-banner"]').exists()).toBe(true)
  return box
}

/** staging banner 显隐断言单源（visible=true 在场 / false 消失——模式退出语义的用户可见形态）。 */
export function expectBannerVisible(wrapper: { find: (s: string) => { exists: () => boolean } }, visible: boolean) {
  expect(wrapper.find('[data-testid="composer-mode-banner"]').exists()).toBe(visible)
}

