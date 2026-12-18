/**
 * btw 域测试合并产物（单文件多源合并：2 个源文件同 SUT（BtwPanel.vue / btw overlay 栈）、
 * 同目录、mock 骨架零冲突——双源对 '@/api'（composerApiModuleActualWithBtw）与
 * MessageStream/Composer 占位 stub 的注册完全同形，只保留一份）。
 *
 * 为什么单文件：vitest 按测试文件隔离模块图——单文件让全部用例共享一份 BtwPanel 全树
 * 装载与环境初始化；拆文件会让每个文件各付一次装载。
 *
 * 来源文件（describe/it 块原样搬运，测试名零改动；各节外层 describe = 源文件基名，
 * 重名顶层标识符（boundSid / mountPanel / settle）因外层 describe 作用域隔离）：
 *  - btw-panel.test.ts（BtwPanel 组件：线列表 / fork pill / 焦点绑定 / 线视图激活）
 *  - btw-overlay-routing.test.ts（BtwPanel overlay 路由：线 id 确认条 / 终态机 / 草稿分键）
 *
 * mock 并集（模块图级，全节共享；单侧注册经 TEST-STRATEGY 合并判据核对无真实依赖互斥）：
 *  - 双源同形：@/api 局部替换 btw 域（门面其余域走 actual）；MessageStream/Composer 占位 stub
 *  - btw-panel 节单侧：useSidebar（refreshLiveState spy）、useChat（保真展开 +
 *    ensureStreamSubscription spy）——overlay-routing 节不消费两者的被测行为
 *  - btw-overlay-routing 节单侧：extension domain RPC（sendExtensionUIResponse /
 *    getPendingRequests 受控）、useExtensionHostBridge（getExtensionBus → mockBus，
 *    真实 InternalEventBus 语义）——btw-panel 节经 store.addRequest 直驱，不依赖真实通道
 *
 * hook 处理：各源顶层 beforeEach/afterEach 原样下沉进各自节 describe（pinia 重建 /
 * mock 复位 / drawer 重绑均为幂等操作）；enableAutoUnmount 全文件仅可注册一次（@vue/
 * test-utils 二次调用抛错），双源顶层同为该注册，合并后保留单次文件级调用。
 * [vitest 4 mockReset 语义] vi.fn(impl) 的 mockReset 回创建期实现——btw-panel 节
 * beforeEach 的 vi.resetAllMocks() 不剥 extMock / bridge 工厂依赖的实现。
 *
 * 运行：cd packages/renderer && TAIJI_TEST_DOMAIN=btw npx vitest run src/__tests__/panel/btw-bundle.test.ts（本文件登记在 domain-map.json / domain-slices btw 域，默认档被排除）
 */
// helper import 必须先于项目内模块（@/api mock factory 在模块图加载期执行，TDZ 约束同 composer-mount 各消费文件）
import { composerApiModuleActualWithBtw, composerBtwApiMock, btwLineGroups } from '../helpers/composer-mount'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mount, flushPromises, enableAutoUnmount } from '@vue/test-utils'
import { defineComponent, nextTick, ref, effectScope } from 'vue'
import type { Ref } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { InternalEventBus } from '@taiji/core'
import {
  bindDrawerSessionId,
  useBtwSelection,
  _resetDrawerForTest,
} from '@taiji/core/domain/drawer'
import {
  CompanionBand,
  createCompanionDialogAdapters,
  createUiResponseTransport,
  DIALOG_REQUEST_SOURCE_KEY,
  UI_RESPONSE_TRANSPORT_KEY,
  VIEW_HOST_SOURCE_KEY,
} from '@taiji/ui/extension-host'
import type { ServerMessageMap, SessionSummary } from '@taiji/shared'
import BtwPanel from '@/components/panel/BtwPanel.vue'
import { __testing, useExtensionUI } from '@/composables/useExtensionUI'
import { useToast } from '@/composables/useToast'
import { __resetBtwPendingBookkeepingForTest } from '@/composables/panel/useBtwTabData'
import { __resetBtwLineMembershipForTest, noteBtwLinesPulled } from '@/composables/panel/btw-line-membership'
import { __clearSessionCleanupRegistryForTest } from '@/composables/useSessionScopedState'
import { useExtensionUIStore } from '@/stores/extension-ui'
import { useChatStore } from '@/stores/chat'
import { useSessionStore } from '@/stores/session'

// ── @/api 门面局部 mock：只替换 btw 域（双源同形注册，合并后单份）──
vi.mock('@/api', (importActual) => composerApiModuleActualWithBtw(importActual))
// 断言锚点：btw 域 spy 单例（helper 持有，播种/断言经别名；双节共用同一单例）
const apiMock = composerBtwApiMock

// ── MessageStream / Composer 占位 stub（双源同形：透传占位 div；对话流渲染归既有测试族）──
vi.mock('@/components/panel/MessageStream.vue', async () => {
  const { defineComponent: dc, h: hs } = await import('vue')
  return { default: dc({ name: 'MessageStream', setup: () => () => hs('div') }) }
})
const composerFocusSpy = vi.hoisted(() => vi.fn())
vi.mock('@/components/panel/Composer.vue', async () => {
  const { defineComponent: dc, h: hs } = await import('vue')
  return {
    default: dc({
      name: 'Composer',
      setup(_props, { expose }) {
        expose({ focusInput: composerFocusSpy })
        return () => hs('div')
      },
    }),
  }
})

// ── [btw-panel 节单侧] [W2 缺陷修复] 线视图激活的两个入口 mock（断言锚点）────────
// useSidebar 只被 BtwPanel 消费（本文件模块图内无其他 import 方），整模块替换为
// refreshLiveState 单键 spy；useChat 保真展开、只替换 ensureStreamSubscription。
const refreshLiveStateSpy = vi.hoisted(() => vi.fn())
const ensureStreamSubscriptionSpy = vi.hoisted(() => vi.fn())
vi.mock('@/composables/features/sidebar/useSidebar', () => ({
  useSidebar: () => ({ refreshLiveState: refreshLiveStateSpy }),
}))
vi.mock('@/composables/features/chat/useChat', async (importActual) => {
  const actual = await importActual<typeof import('@/composables/features/chat/useChat')>()
  return { ...actual, ensureStreamSubscription: ensureStreamSubscriptionSpy }
})

// ── [btw-overlay-routing 节单侧] extension RPC domain mock（respond 送达可控；快照恒空 → retainOnly 不误清实时帧）──
const extMock = vi.hoisted(() => ({
  // 四参签名与 respond 真实调用形态一致（payload 取 calls[0][3] 断言需要元组位）
  sendExtensionUIResponse: vi.fn(
    (_sessionId: string, _requestId: string, _kind: string, _payload?: unknown): boolean => true,
  ),
  getPendingRequests: vi.fn(async (): Promise<unknown[]> => []),
  onNotify: () => () => {},
  onExtensions: vi.fn(),
}))
vi.mock('@taiji/core/transport/api/domains/extension', () => extMock)

// ── [btw-overlay-routing 节单侧] 真实 InternalEventBus（useExtensionUI.test 同款：验证 emit/on 真实语义）──
// mockBus 模块顶层初始化（对齐原 btw-panel 文件的真实 bus 单例语义——其节 beforeEach 不重建
// bus，不能是 undefined）；btw-overlay-routing 节 beforeEach 每用例换新实例；工厂闭包引用 →
// 变量必须留在模块顶层作用域
let mockBus: InternalEventBus = new InternalEventBus()
vi.mock('@/composables/shell/useExtensionHostBridge', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/composables/shell/useExtensionHostBridge')>()
  return {
    ...original,
    getExtensionBus: () => mockBus,
  }
})

// enableAutoUnmount 全文件仅可注册一次（二次调用抛错）；双源顶层同为该注册，语义不变
enableAutoUnmount(afterEach)

// ======================================================================
// ← src/__tests__/panel/btw-panel.test.ts
// ======================================================================

describe('btw-panel', () => {
/**
 * BtwPanel 组件测试（btw-question D7，M3-a）。
 *
 * 三视角（TEST-STRATEGY §3）：
 * - 构建者（白盒）：session.list {surface:'btw', mainSessionId} 拉取（W4b，btw.list 退役）
 *   + loadSeq 乱序检查回写 captured 分区；
 *   选中唯一源 = core drawer 分区 selectedBtwSessionId（setBtwView 写入，D5 豁免同源）
 * - 使用者（黑盒 DOM）：空态三要素 / 线 chip 渲染与点击切线 / 新建提问 → fork pill 三态 /
 *   切焦点会话线列表不串台 / 加载失败可见可重试 / 创建失败可见可恢复
 * - 观察者（形态）：首屏冒烟（drawer-btw-tab + 无头行 chip 条顶置 + 关键 testid 存在）；Composer 装配
 *   variant=panel + show-btw=false（防递归出 btw 入口，prop 声明归 M3-b，本处只写调用处）
 * - M3-c 行为范围：formQuestions 请求 → 内联确认条降档 DOM（问题/选项按钮/Other/text 输入/
 *   Submit 门；纯函数直测归 __tests__/composables/panel/use-btw-interaction.test.ts）
 *
 * mock 策略（TEST-STRATEGY §5）：vi.mock('@/api') 局部替换 btw 域（门面其余域走 actual）；
 * MessageStream / Composer stub 为透传 attrs 的占位 div——渲染树装配断言经 DOM 属性
 * （session-id / variant / show-btw）落使用者可见部分，对话流渲染本身归 MessageStream 既有测试族。
 * i18n 由 vitest-i18n-setup 全局 mock（t 从 zh-CN 取真实文案，断言中文文案无需另行 mock）。
 *
 * [W2 缺陷修复] 线视图激活用例另局部 mock 两个入口（断言锚点，其余成员保真）：
 * useSidebar（只取 refreshLiveState——core 状态层拉取对账入口，缓存缺失门控在 core 侧
 * live-state-pull.test.ts 锁定）与 useChat.ensureStreamSubscription（线消息帧订阅建立）。
 */

// btw 具名类型走 indexed-access（shared 包出口未挂具名，SSOT = shared protocol.ts）
type BtwForkState = ServerMessageMap['btw.create']['forkState']

const MAIN_A = 's-btw-a'
const MAIN_B = 's-btw-b'

/** 分区键绑定 ref（每用例新建；模拟 PanelContainer 绑 focusedSessionId） */
let boundSid: Ref<string | null>

function mountPanel(sessionId: string | null) {
  return mount(BtwPanel, { props: { sessionId } })
}

/** 等待 list/create promise 链 + 渲染落地（loadSeq 回写 → computed → DOM） */
async function settle(_wrapper: Awaited<ReturnType<typeof mountPanel>>) {
  await flushPromises()
  await nextTick()
  await nextTick()
}

/** 读面板内部线条目（<script setup> 的 state 经 wrapper.vm 代理可读，同
 *  model-select-popover.test.ts 范式）——cwd 无 DOM 承载，白盒断言字段值。 */
function optimisticEntry(wrapper: Awaited<ReturnType<typeof mountPanel>>): SessionSummary {
  const state = (wrapper.vm as unknown as { state: { threads: SessionSummary[] } }).state
  return state.threads[state.threads.length - 1]
}

beforeEach(() => {
  // M3-c：BtwPanel 经 useBtwInteraction → useExtensionUI 消费 extensionUIStore（pinia 必需）
  setActivePinia(createPinia())
  vi.resetAllMocks()
  boundSid = ref<string | null>(MAIN_A)
  bindDrawerSessionId(boundSid)
  _resetDrawerForTest()
})

describe('BtwPanel 首屏冒烟与线列表（观察者 + 使用者）', () => {
  it('首屏结构：drawer-btw-tab + 空态三要素 DOM 存在；无头行（r5 对齐 demo：chip 条顶置），空态入口唯一 = btw-empty-new', async () => {
    apiMock.list.mockResolvedValue([])
    const wrapper = mountPanel(MAIN_A)
    await settle(wrapper)

    expect(wrapper.find('[data-testid="drawer-btw-tab"]').exists()).toBe(true)
    expect(apiMock.list).toHaveBeenCalledWith({ surface: 'btw', mainSessionId: MAIN_A })

    const empty = wrapper.find('[data-testid="btw-empty"]')
    expect(empty.exists()).toBe(true)
    expect(empty.text()).toContain('还没有旁路线') // 说明句（空态三要素之一）
    expect(wrapper.find('[data-testid="btw-new-thread"]').exists()).toBe(false) // 头行已删：空态下无线列表右簇钮
    expect(empty.text()).toContain('点「新建提问」') // 空态指引（标题 + 说明两行）
    expect(empty.find('[data-testid="btw-empty-new"]').exists()).toBe(true) // Primary 入口
    expect(wrapper.find('[data-testid="btw-thread-list"]').exists()).toBe(false) // 无线不渲染列表
    expect(wrapper.find('[data-testid="btw-composer"]').exists()).toBe(false) // 无线程空态隐藏 composer（负向）
  })

  it('新建线程：追加并激活、聚焦输入框、toast「已新建旁路线」（不带推测 label）', async () => {
    apiMock.list.mockResolvedValue(btwLineGroups({ id: 'pi-1' }, { id: 'pi-2' }))
    apiMock.create.mockResolvedValue({ sessionId: 'pi-9', mainSid: MAIN_A, forkState: 'full' })
    const wrapper = mountPanel(MAIN_A)
    await settle(wrapper)
    composerFocusSpy.mockClear()

    await wrapper.find('[data-testid="btw-new-thread"]').trigger('click')
    await settle(wrapper)

    const chip = wrapper.find('[data-testid="btw-thread-chip"][data-session-id="pi-9"]')
    expect(chip.exists()).toBe(true)
    expect(chip.text()).toContain('btw-3')
    expect(chip.attributes('aria-selected')).toBe('true')
    expect(wrapper.find('[data-testid="btw-stream"]').attributes('session-id')).toBe('pi-9')
    expect(composerFocusSpy).toHaveBeenCalledTimes(1)
    const { toasts } = useToast()
    // toast 不带 label：乐观 label 是间隙态推测值，不进一次性文案（chip 占位 btw-3 断言在上）
    expect(toasts.value.at(-1)?.message).toBe('已新建旁路线')
  })

  it('线列表渲染 chip + 右簇新建钮恒在可视区 + 自动选中最新线 + MessageStream/Composer 装配侧（D7②）', async () => {
    apiMock.list.mockResolvedValue(btwLineGroups({ id: 'pi-1' }, { id: 'pi-2' }))
    const wrapper = mountPanel(MAIN_A)
    await settle(wrapper)

    const chips = wrapper.findAll('[data-testid="btw-thread-chip"]')
    expect(chips).toHaveLength(2)
    // W4b label 重定义（§3.4.3）：chip 标签 = 线 label（btw-<序号> 可区分形态）——
    // 旧形态全部同名 basename(cwd) 只能靠截断 sessionId 区分；session id 仍走
    // data-session-id 属性（选择器契约不变）。
    expect(chips[0].text()).toContain('btw-1')
    expect(chips[1].text()).toContain('btw-2')
    expect(chips[0].attributes('data-session-id')).toBe('pi-1')
    expect(chips[1].attributes('data-session-id')).toBe('pi-2')

    // r5 结构对齐：新建入口承载到 chip 行右簇（demo 无头行形态，入口在滚动区外恒可视）
    expect(wrapper.find('[data-testid="btw-new-thread"]').exists()).toBe(true)

    // 默认选中最新线 → 会话区装配到该线 session id
    const stream = wrapper.find('[data-testid="btw-stream"]')
    expect(stream.exists()).toBe(true)
    expect(stream.attributes('session-id')).toBe('pi-2')

    const composer = wrapper.find('[data-testid="btw-composer"]')
    expect(composer.exists()).toBe(true)
    expect(composer.attributes('session-id')).toBe('pi-2')
    expect(composer.attributes('variant')).toBe('panel')
    expect(composer.attributes('show-btw')).toBe('false') // 防递归出 btw 入口（④ 调用处）

    // 构建者：选中写入 core drawer 分区（与 getViewedVids D5 豁免同源，无第二副本）
    expect(useBtwSelection().selectedBtwSessionId.value).toBe('pi-2')
    // 列表加载完成后 loading 收尾（空态不误显）
    expect(wrapper.find('[data-testid="btw-empty"]').exists()).toBe(false)
  })

  it('对话流字号域（chat-font-scope）：composer 带挂 data-fs-scope=chat——btw 输入区跟 chat 档非 drawer chrome', async () => {
    apiMock.list.mockResolvedValue(btwLineGroups({ id: 'pi-1' }))
    const wrapper = mountPanel(MAIN_A)
    await settle(wrapper)

    // composer 带（含内联确认条）跟 chat 档：与主面板 composer（main-area chat scope 内）同语义。
    // 流根的 chat scope 归 MessageStream 组件本体（wire 测试 TC-w4-9c 已断真实组件）——
    // 本套件 MessageStream 为透传 attrs 的 stub div，组件内部属性不在断言范围。
    const band = wrapper.find('[data-testid="btw-interaction"]')
    expect(band.exists()).toBe(true)
    expect(band.attributes('data-fs-scope')).toBe('chat')
  })

  it('列表携带的线（非本运行创建）不渲染 fork pill——session.list 条目无 forkState，结构上不可回填', async () => {
    apiMock.list.mockResolvedValue(btwLineGroups({ id: 'pi-1' }, { id: 'pi-2' }))
    const wrapper = mountPanel(MAIN_A)
    await settle(wrapper)

    expect(wrapper.find('[data-testid="btw-fork-pill"]').exists()).toBe(false)
    // 切线往返后仍无 pill（进程内亦无创建记录）
    await wrapper
      .find('[data-testid="btw-thread-chip"][data-session-id="pi-1"]')
      .trigger('click')
    await nextTick()
    await wrapper
      .find('[data-testid="btw-thread-chip"][data-session-id="pi-2"]')
      .trigger('click')
    await nextTick()
    expect(wrapper.find('[data-testid="btw-fork-pill"]').exists()).toBe(false)
  })

  it('点击 chip 切线：会话区跟随 + 选中态样式（itab 胶囊型 border+surface-hover solid hover tone）+ 分区同步', async () => {
    apiMock.list.mockResolvedValue(btwLineGroups({ id: 'pi-1' }, { id: 'pi-2' }))
    const wrapper = mountPanel(MAIN_A)
    await settle(wrapper)

    const chip1 = wrapper.find('[data-testid="btw-thread-chip"][data-session-id="pi-1"]')
    expect(chip1.attributes('aria-selected')).toBe('false')
    await chip1.trigger('click')
    await nextTick()

    expect(wrapper.find('[data-testid="btw-stream"]').attributes('session-id')).toBe('pi-1')
    expect(wrapper.find('[data-testid="btw-composer"]').attributes('session-id')).toBe('pi-1')
    expect(chip1.attributes('aria-selected')).toBe('true')
    // ui-replica M5：chip 形态对齐 demo .itab 胶囊（选中 border + surface-hover 底 + fg；
    // 2026-10-14 全族迁移：旧 border-strong + bg-bg-elevated 浮层档退役，选中态 = solid hover tone）
    expect(chip1.classes()).toContain('border-border-strong')
    expect(chip1.classes()).toContain('bg-surface-hover')
    expect(chip1.classes()).toContain('text-neutral-fg')
    expect(useBtwSelection().selectedBtwSessionId.value).toBe('pi-1')
  })
})

describe('BtwPanel 新建线与 fork pill 三态（D3 口径）', () => {
  it.each<[BtwForkState, string]>([
    ['none', '无快照（未能带入主对话上下文）'],
    ['truncated', '快照截断（进行中 turn 未完整带入）'],
    ['full', '已含主对话快照'],
  ])('create reply forkState=%s → pill 文案「%s」且切到新线', async (forkState, copy) => {
    apiMock.list.mockResolvedValue([])
    apiMock.create.mockResolvedValue({ sessionId: 'pi-9', mainSid: MAIN_A, forkState })

    const wrapper = mountPanel(MAIN_A)
    await settle(wrapper)

    await wrapper.find('[data-testid="btw-empty-new"]').trigger('click')
    await settle(wrapper)

    expect(apiMock.create).toHaveBeenCalledWith(MAIN_A)
    const pill = wrapper.find('[data-testid="btw-fork-pill"]')
    expect(pill.exists()).toBe(true)
    expect(pill.text()).toContain(copy)
    expect(pill.find('span').classes()).toEqual(expect.arrayContaining(['rounded-full', 'bg-surface-hover']))
    // 新线入列表 + 会话区切到新线（create reply 即选中与 pill 的唯一数据源）
    expect(wrapper.find('[data-testid="btw-thread-chip"][data-session-id="pi-9"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="btw-stream"]').attributes('session-id')).toBe('pi-9')
    expect(useBtwSelection().selectedBtwSessionId.value).toBe('pi-9')
  })

  it('即时入列条目 cwd = 所属主会话 cwd（§5-W4b 派生规则；不写主会话 id）', async () => {
    // 主会话 summary 进 session store（侧栏列表权威持有 cwd）；线列表为空（空态新建）
    useSessionStore().appendSession({
      id: MAIN_A,
      label: 'main-a',
      cwd: '/repo/main',
      status: 'idle',
      lastActiveAt: 0,
    })
    apiMock.list.mockResolvedValue([])
    apiMock.create.mockResolvedValue({ sessionId: 'pi-9', mainSid: MAIN_A, forkState: 'none' })

    const wrapper = mountPanel(MAIN_A)
    await settle(wrapper)
    await wrapper.find('[data-testid="btw-empty-new"]').trigger('click')
    await settle(wrapper)

    const entry = optimisticEntry(wrapper)
    expect(entry.id).toBe('pi-9')
    // 设计 §5-W4b：线条目 cwd = 所属主会话 cwd（runtime toLineSummary / mock
    // buildBtwLineEntries 同口径）。主会话 id 不得落进 cwd 字段。
    expect(entry.cwd).toBe('/repo/main')
    expect(entry.cwd).not.toBe(MAIN_A)
    expect(entry.status).toBe('idle')
    expect(typeof entry.lastActiveAt).toBe('number')
  })

  it('即时入列条目 cwd 兜底取同分区已拉取线条目 cwd（session store 无主会话时）', async () => {
    // 无线列表先行拉取（其 cwd 即主会话 cwd 的权威投影）；session store 不播种主会话
    apiMock.list.mockResolvedValue(btwLineGroups({ id: 'pi-1' }))
    apiMock.create.mockResolvedValue({ sessionId: 'pi-9', mainSid: MAIN_A, forkState: 'none' })

    const wrapper = mountPanel(MAIN_A)
    await settle(wrapper)
    await wrapper.find('[data-testid="btw-new-thread"]').trigger('click')
    await settle(wrapper)

    const entry = optimisticEntry(wrapper)
    expect(entry.id).toBe('pi-9')
    expect(entry.cwd).toBe('/repo/main')
    expect(entry.cwd).not.toBe(MAIN_A)
  })

  it('创建失败：行内错误可见（含原因）+ 入口保持可用（P2 可恢复）', async () => {
    apiMock.list.mockResolvedValue([])
    apiMock.create.mockRejectedValue(new Error('fork source missing'))

    const wrapper = mountPanel(MAIN_A)
    await settle(wrapper)
    await wrapper.find('[data-testid="btw-empty-new"]').trigger('click')
    await settle(wrapper)

    const err = wrapper.find('[data-testid="btw-create-error"]')
    expect(err.exists()).toBe(true)
    expect(err.text()).toContain('创建旁路线失败')
    expect(err.text()).toContain('fork source missing')
    // 失败不锁死入口：按钮未禁用，可直接重试（失败发生在空态，chip 行右簇钮未渲染）
    expect(wrapper.find('[data-testid="btw-empty-new"]').attributes('disabled')).toBeUndefined()
    expect(wrapper.find('[data-testid="btw-new-thread"]').exists()).toBe(false)
  })
})

describe('BtwPanel 焦点绑定（D7②④）与失败路径', () => {
  it('切焦点会话 → 线列表按新 mainSid 重新拉取不串台；切回恢复（DOM 面）', async () => {
    apiMock.list.mockImplementation(async (q: { mainSessionId?: string }) =>
      q.mainSessionId === MAIN_A ? btwLineGroups({ id: 'a-1' }) : btwLineGroups({ id: 'b-1' }),
    )

    const wrapper = mountPanel(MAIN_A)
    await settle(wrapper)
    expect(wrapper.find('[data-testid="btw-thread-chip"][data-session-id="a-1"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="btw-stream"]').attributes('session-id')).toBe('a-1')

    // 切到 B（模拟焦点切换：分区键先于 props 更新——生产由 focusedSessionId/leaf 同源同帧保证）
    boundSid.value = MAIN_B
    await wrapper.setProps({ sessionId: MAIN_B })
    await settle(wrapper)
    expect(wrapper.find('[data-testid="btw-thread-chip"][data-session-id="b-1"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="btw-thread-chip"][data-session-id="a-1"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="btw-stream"]').attributes('session-id')).toBe('b-1')

    // 切回 A：重新拉取 + 恢复 A 的线（分区隔离，无 B 泄漏）
    boundSid.value = MAIN_A
    await wrapper.setProps({ sessionId: MAIN_A })
    await settle(wrapper)
    expect(wrapper.find('[data-testid="btw-thread-chip"][data-session-id="a-1"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="btw-thread-chip"][data-session-id="b-1"]').exists()).toBe(false)
    expect(apiMock.list.mock.calls.filter(([q]) => (q as { mainSessionId?: string }).mainSessionId === MAIN_A)).toHaveLength(2)
  })

  it('加载失败：行内错误 + 重试恢复（P2 可见可恢复）', async () => {
    apiMock.list.mockRejectedValueOnce(new Error('rpc timeout'))

    const wrapper = mountPanel(MAIN_A)
    await settle(wrapper)

    const err = wrapper.find('[data-testid="btw-load-error"]')
    expect(err.exists()).toBe(true)
    expect(err.text()).toContain('线列表加载失败')
    expect(err.text()).toContain('rpc timeout')
    expect(wrapper.find('[data-testid="btw-empty"]').exists()).toBe(false) // 错误态不与空态混显

    apiMock.list.mockResolvedValue(btwLineGroups({ id: 'pi-1' }))
    await wrapper.find('[data-testid="btw-load-retry"]').trigger('click')
    await settle(wrapper)

    expect(wrapper.find('[data-testid="btw-load-error"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="btw-thread-chip"][data-session-id="pi-1"]').exists()).toBe(true)
  })

  it('无焦点会话（sessionId null）：不拉列表 + 入口禁用 + 空态可见', async () => {
    const wrapper = mountPanel(null)
    await settle(wrapper)

    expect(apiMock.list).not.toHaveBeenCalled()
    expect(wrapper.find('[data-testid="btw-empty"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="btw-empty-new"]').attributes('disabled')).toBeDefined()
    // 无选中线 → 会话区不装配
    expect(wrapper.find('[data-testid="btw-stream"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="btw-composer"]').exists()).toBe(false)
  })
})

describe('BtwPanel 内联确认条表单降档（M3-c 行为范围，useBtwInteraction 消费链）', () => {
  it('formQuestions 请求 → 确认条渲染问题文本 + choice 选项按钮 + Other/text 单行输入', async () => {
    apiMock.list.mockResolvedValue(btwLineGroups({ id: 'pi-1' }))
    const wrapper = mountPanel(MAIN_A)
    await settle(wrapper)
    // 自动选中唯一线（latest = pi-1）→ 交互区挂载到该线 session id
    expect(wrapper.find('[data-testid="btw-stream"]').attributes('session-id')).toBe('pi-1')

    // 驱动侧 = 生产 bus 订阅的等价写入（store 是 pending SSOT，addRequest 与
    // useExtensionUI 订阅路径写入同一分区）；归一化纯函数群直测见
    // src/__tests__/composables/panel/use-btw-interaction.test.ts
    const store = useExtensionUIStore()
    store.addRequest('pi-1', {
      sessionId: 'pi-1',
      requestId: 'r-form-1',
      dialogKind: 'select',
      form: true,
      formQuestions: [
        {
          type: 'choice',
          header: '模型',
          question: '选哪个模型？',
          options: [{ label: 'A' }, { label: 'B', description: '更快' }, { noLabel: true }],
        },
        { type: 'text', question: '补充说明' },
        { type: 'boolean', question: '越界类型应被剔除' },
      ],
      receivedAt: Date.now(),
    })
    await settle(wrapper)

    const bar = wrapper.find('[data-testid="btw-inline-confirm"]')
    expect(bar.exists()).toBe(true)
    // 合法题渲染（choice 文本 + text 文本）；非法项（type 越界 + 缺 label 选项）被剔除不渲染
    expect(bar.text()).toContain('选哪个模型？')
    expect(bar.text()).toContain('补充说明')
    expect(bar.text()).not.toContain('越界类型应被剔除')
    const options = bar.findAll('[data-testid="btw-form-option"]')
    expect(options).toHaveLength(2)
    expect(options[0].attributes('data-value')).toBe('A')
    expect(options[1].attributes('data-value')).toBe('B')
    // choice 题降档带 Other 单行输入（allowOther 缺省 true）；text 题降档 = 单行输入
    expect(bar.find('[data-testid="btw-form-other"]').exists()).toBe(true)
    expect(bar.find('[data-testid="btw-form-text"]').exists()).toBe(true)
  // 提交门：choice/text 均未作答 → Submit 禁用（降档口径逐题可答判定）
  expect(bar.find('[data-testid="btw-form-submit"]').attributes('disabled')).toBeDefined()
  })
})

// ── [W2 缺陷修复] 线视图激活（D3 真机验收 A11 缺陷 2 的回归防线）───────────
//
// 缺陷形态：打开冷线时模型 chip 恒显占位符「…」（liveStateOf(线)=null）、全量 WS 帧
// session.getState=0 / session.subscribe 仅主会话——btw 线视图不走 selectSession 切入链
// （步 5 ensureStreamSubscription + 步 13 refreshLiveState 对线零覆盖），bindSessionStreamSync
// 也只 watch 侧栏 sessionStore.list（线 surface='btw' 不在列表内）。修复 = BtwPanel 选中线
// 激活点补两件事；本组锁定该接线（缓存缺失门控语义在 core live-state-pull.test.ts）。

describe('BtwPanel 线视图激活：状态层拉取 + 流订阅建立', () => {
  it('打开线视图（挂载即自动选中最新线）→ 对该线触发状态层拉取 + 流订阅建立', async () => {
    apiMock.list.mockResolvedValue(btwLineGroups({ id: 'pi-1' }, { id: 'pi-2' }))
    const wrapper = mountPanel(MAIN_A)
    await settle(wrapper)

    // 自动选中最新线 pi-2（D7②）→ 通道建立两件事都按该线 id 触发
    expect(wrapper.find('[data-testid="btw-stream"]').attributes('session-id')).toBe('pi-2')
    expect(ensureStreamSubscriptionSpy).toHaveBeenCalledWith('pi-2', useChatStore(), useSessionStore())
    expect(refreshLiveStateSpy).toHaveBeenCalledWith('pi-2')
  })

  it('点 chip 切线 → 通道建立跟随新选中线（订阅/拉取按线 id 逐线建立）', async () => {
    apiMock.list.mockResolvedValue(btwLineGroups({ id: 'pi-1' }, { id: 'pi-2' }))
    const wrapper = mountPanel(MAIN_A)
    await settle(wrapper)
    ensureStreamSubscriptionSpy.mockClear()
    refreshLiveStateSpy.mockClear()

    await wrapper.find('[data-testid="btw-thread-chip"][data-session-id="pi-1"]').trigger('click')
    await nextTick()

    expect(wrapper.find('[data-testid="btw-stream"]').attributes('session-id')).toBe('pi-1')
    expect(ensureStreamSubscriptionSpy).toHaveBeenCalledWith('pi-1', useChatStore(), useSessionStore())
    expect(refreshLiveStateSpy).toHaveBeenCalledWith('pi-1')
  })

  it('新建线即选中 → 通道建立覆盖创建期路径（create reply 选中新线）', async () => {
    apiMock.list.mockResolvedValue([])
    apiMock.create.mockResolvedValue({ sessionId: 'pi-9', mainSid: MAIN_A, forkState: 'none' })
    const wrapper = mountPanel(MAIN_A)
    await settle(wrapper)
    ensureStreamSubscriptionSpy.mockClear()
    refreshLiveStateSpy.mockClear()

    await wrapper.find('[data-testid="btw-empty-new"]').trigger('click')
    await settle(wrapper)

    expect(wrapper.find('[data-testid="btw-stream"]').attributes('session-id')).toBe('pi-9')
    expect(ensureStreamSubscriptionSpy).toHaveBeenCalledWith('pi-9', useChatStore(), useSessionStore())
    expect(refreshLiveStateSpy).toHaveBeenCalledWith('pi-9')
  })

  it('空态（无选中线）不触发通道建立（无线可激活）', async () => {
    apiMock.list.mockResolvedValue([])
    const wrapper = mountPanel(MAIN_A)
    await settle(wrapper)

    expect(wrapper.find('[data-testid="btw-stream"]').exists()).toBe(false)
    expect(ensureStreamSubscriptionSpy).not.toHaveBeenCalled()
    expect(refreshLiveStateSpy).not.toHaveBeenCalled()
  })
})

// P1-2：createThread 回执后用发起时 captured 分区计算 label 占位（不跟随当前 props）；
// toast 改为恒定文案不带推测 label（间隙态推测值不冻结进一次性文案）
describe('BtwPanel 跨主会话创建在途（P1-2：label 占位取 captured 分区）', () => {
  it('create 在途切主会话 A→B：toast 恒定不带 label；占位 label 取 A 的线序（btw-2 而非 btw-1）', async () => {
    useToast().toasts.value = []
    apiMock.list.mockImplementation(async (q: { mainSessionId?: string }) =>
      q.mainSessionId === MAIN_A ? btwLineGroups({ id: 'a-1' }) : [],
    )
    let resolveCreate: (v: unknown) => void = () => {}
    apiMock.create.mockImplementation(() => new Promise((resolve) => { resolveCreate = resolve }))

    const wrapper = mountPanel(MAIN_A)
    await settle(wrapper)
    expect(wrapper.find('[data-testid="btw-thread-chip"][data-session-id="a-1"]').exists()).toBe(true)

    await wrapper.find('[data-testid="btw-new-thread"]').trigger('click')
    await flushPromises()
    expect(apiMock.create).toHaveBeenCalledTimes(1)

    // 在途期间切主会话 A→B（分区键先于 props 更新——生产同帧保证）
    boundSid.value = MAIN_B
    await wrapper.setProps({ sessionId: MAIN_B })
    await settle(wrapper)

    resolveCreate({ sessionId: 'new-1', mainSid: MAIN_A, forkState: 'none' })
    await settle(wrapper)

    expect(useToast().toasts.value.at(-1)?.message).toBe('已新建旁路线')

    // 占位 label 仍按 captured 分区（A 分区 1 线 → 位置序 btw-2，不跟随当前 props 的 B 分区）：
    // 挂起权威拉取防整表覆写吃掉占位，再切回 A 断言 chip
    let resolveRelist: (v: unknown) => void = () => {}
    apiMock.list.mockImplementation(() => new Promise((resolve) => { resolveRelist = resolve }))
    boundSid.value = MAIN_A
    await wrapper.setProps({ sessionId: MAIN_A })
    await settle(wrapper)

    const placeholderChip = wrapper.find('[data-testid="btw-thread-chip"][data-session-id="new-1"]')
    expect(placeholderChip.exists()).toBe(true)
    expect(placeholderChip.text()).toContain('btw-2')

    // 收尾放行权威拉取：整表覆写吃掉一次性占位（data-source-registry #44 语义）
    resolveRelist(btwLineGroups({ id: 'a-1' }))
    await settle(wrapper)
    expect(wrapper.find('[data-testid="btw-thread-chip"][data-session-id="new-1"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="btw-thread-chip"][data-session-id="a-1"]').exists()).toBe(true)
  })
})
})

// ======================================================================
// ← src/__tests__/panel/btw-overlay-routing.test.ts
// ======================================================================

describe('btw-overlay-routing', () => {
/**
 * btw-overlay-routing —— M3-c 探针 P-overlay 单测（D8 降级路径：drawer 内联确认条）。
 *
 * 覆盖范围（设计 §3 探针 P-overlay + 验收 S9/S9b + 实施计划 M3-c 验收①-⑤）：
 * - 线 id 路由：五类请求（ask-user 富表单 / scheduler 表单 / plan 审批 / 权限审批 select /
 *   confirm 简单 dialog）按线 session id 现 drawer 内联确认条；主视图 CompanionBand（主 sid 分区）
 *   零浮出（P-overlay 正向）；三模态面既有测试族回归绿 = 反向分支（见运行证据）。
 * - 并发隔离（S9b DOM 面）：主 sid dialog band 与 btw 线确认条同屏互不抢占；btw 提交后
 *   主 band 原样保留（提交态 per-line/实例隔离）。
 * - 终态机三行：应答清 / 撤回·失效清 + 行内提示 / 未读归 useBtwTabData 既有族（本文件不
 *   重复；原第四行「回收提醒置位清」随 btw.list 退役与 renderer 半死表一并删除）；重试仅限
 *   投递失败态（未送达保持挂起）；已终结应答丢弃 + 提示失效。
 * - 状态区退役（2026-10-15 用户裁决；StatusBar 数据链随后 ADR-0141 整体退役，本文件仅余
 *   setWidget 注入可构造）：per-session 源存在也不渲染——btw 状态区恒空（原「第四面状态区」
 *   移除，扩展状态行不进旁路线面板）。
 * - 运行期错误边界：确认条子树渲染异常被 BtwPanel onErrorCaptured 收尾（行内错误 + 可重试，
 *   不外溢）。
 * - 并发排序：跨通道按 receivedAt 取最早，应答后晋升下一条。
 *
 * mock 策略（TEST-STRATEGY §5）：vi.mock('@/api') 局部替换 btw 域；extension domain RPC
 * mock（sendExtensionUIResponse / getPendingRequests）；真实 InternalEventBus（useExtensionUI
 * 同款——验证 emit/on 真实语义）；MessageStream/Composer 占位 stub。
 */

const MAIN = 's-m3c-main'
const VID = 'pi-m3c-1' // 线 session id（W4a 后 = pi 真实 id）

let boundSid: Ref<string | null>

function mountPanel(sessionId: string | null) {
  return mount(BtwPanel, { props: { sessionId } })
}

/** 主视图 CompanionBand（sessionId=main）——P-overlay「主视图零浮出」对照面 */
function mountMainBand(sessionId: string) {
  return mount(CompanionBand, {
    props: { sessionId },
    global: {
      provide: {
        [DIALOG_REQUEST_SOURCE_KEY as symbol]: createCompanionDialogAdapters(mockBus).source,
        [UI_RESPONSE_TRANSPORT_KEY as symbol]: createUiResponseTransport(),
      },
    },
  })
}

async function settle(_wrapper: Awaited<ReturnType<typeof mountPanel>>) {
  await flushPromises()
  await nextTick()
  await nextTick()
}

function emitUIRequest(sid: string, request: Record<string, unknown>): void {
  mockBus.emit({ kind: 'ui-request', sessionId: sid, request } as never)
}

function emitInvalidated(sid: string, requestIds: string[], reason = 'turn-aborted'): void {
  mockBus.emit({ kind: 'requests-invalidated', sessionId: sid, requestIds, reason } as never)
}

/** form 帧（runtime marker 分支统一产出形状，经 bridge 归一后的 bus request 形态） */
function formFrame(requestId: string, question = '要做什么？') {
  return {
    requestId,
    dialogKind: 'select',
    kind: 'select',
    pluginId: '',
    form: true,
    formQuestions: [{ type: 'text', question }],
    allowCancel: true,
  }
}

/** planReview 帧（PLAN_REVIEW_MARKER 检测形状：dialogKind select，无 title/options） */
function planFrame(requestId: string) {
  return { requestId, dialogKind: 'select', kind: 'select', pluginId: '', planReview: true }
}

/** 简单 dialog 帧（confirm / select——权限审批 ctx.ui.select 同通道；经 bridge 归一后的
 *  bus request 形态：dialogKind 判别字段 + kind 归一字段，pi method 已止点于 event-adapter） */
function dialogFrame(requestId: string, extra: Record<string, unknown> = {}) {
  return {
    requestId, pluginId: '', dialogKind: 'confirm', kind: 'confirm',
    title: '允许执行？', message: 'rm -rf /tmp/x', ...extra,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  setActivePinia(createPinia())
  mockBus = new InternalEventBus()
  boundSid = ref<string | null>(MAIN)
  bindDrawerSessionId(boundSid)
  _resetDrawerForTest()
  __clearSessionCleanupRegistryForTest()
  __testing.__resetExtensionBusSubscriptionForTesting()
  __resetBtwPendingBookkeepingForTest()
  // W4b 收编判别器播种：btw 簿记订阅壳的 ui-request/requests-invalidated 路由判据 =
  // session.list {surface:'btw'} 拉取缓存成员判别（btw-line-membership）——VID（线 session
  // id）按线预热（等价抽屉拉取产物喂入）。
  __resetBtwLineMembershipForTest()
  noteBtwLinesPulled([VID])
  extMock.sendExtensionUIResponse.mockReturnValue(true)
  // 快照镜像 store 现态（真实 runtime 缓存 pending 并在快照回填——切走切回不被僵尸修剪误伤）
  extMock.getPendingRequests.mockImplementation(async (sid?: string) =>
    sid ? useExtensionUIStore().getRequestsBySession(sid) : [],
  )
  apiMock.list.mockResolvedValue(btwLineGroups({ id: VID }))
  apiMock.create.mockReset()
  apiMock.remove.mockReset()
})

afterEach(() => {
  useExtensionUIStore().clearAllPending()
})

describe('① 线 id 路由：五类请求 drawer 内联确认条 + 主视图零浮出（P-overlay 正向）', () => {
  it('ask-user 富表单降档：text 问题现 drawer 确认条（DOM 问题文本），主 sid 不入条', async () => {
    const w = mountPanel(MAIN)
    await settle(w)
    emitUIRequest(VID, formFrame('r-form', '问题甲？'))
    await settle(w)

    const bar = w.find('[data-testid="btw-inline-confirm"]')
    expect(bar.exists()).toBe(true)
    expect(bar.text()).toContain('问题甲？')
    expect(w.find('[data-testid="btw-form-submit"]').exists()).toBe(true)

    // 主 sid 的请求不进本面板确认条（线 id 分区隔离；主 sid 渲染范围归 Panel/FormOverlay 族）
    emitUIRequest(MAIN, formFrame('r-main', '主会话问题？'))
    await settle(w)
    expect(bar.text()).toContain('问题甲？')
    expect(bar.text()).not.toContain('主会话问题？')
  })

  it('权限审批 select（ctx.ui.select 同通道）：选项按钮现 drawer；主视图 CompanionBand 零浮出', async () => {
    const w = mountPanel(MAIN)
    const band = mountMainBand(MAIN)
    await settle(w)
    emitUIRequest(VID, dialogFrame('r-perm', {
      dialogKind: 'select',
      kind: 'select',
      options: ['Approve (once)', 'Deny'],
    }))
    await settle(w)

    expect(w.find('[data-testid="btw-inline-confirm"]').exists()).toBe(true)
    expect(w.find('[data-testid="btw-dialog-option-Approve (once)"]').exists()).toBe(true)
    expect(w.find('[data-testid="btw-dialog-option-Deny"]').exists()).toBe(true)
    // P-overlay 主视图零浮出：主 sid band 不渲染（currentRequest 读 main 分区）
    expect(band.find('[data-testid="companion-band"]').exists()).toBe(false)

    // 主 sid dialog → 主 band 出现（对照：通道本身工作正常）
    emitUIRequest(MAIN, dialogFrame('r-main-dlg', { message: '主面消息' }))
    await settle(band)
    expect(band.find('[data-testid="companion-band"]').exists()).toBe(true)
    expect(band.find('[data-testid="companion-band-message"]').text()).toBe('主面消息')
    // btw 请求仍未把主 band 顶到线内容
    expect(band.find('[data-testid="companion-band-message"]').text()).not.toContain('rm -rf')
  })

  it('plan 审批降档：三键（执行/修订/搁置）现 drawer；批准回传 PlanReviewResponse JSON', async () => {
    const w = mountPanel(MAIN)
    await settle(w)
    emitUIRequest(VID, planFrame('r-plan'))
    await settle(w)

    expect(w.find('[data-testid="btw-plan-approve"]').exists()).toBe(true)
    expect(w.find('[data-testid="btw-plan-revise"]').exists()).toBe(true)
    // 协议第三键搁置在 btw 面可达（键集对齐主审批面 PlanReviewDecision 全值域）
    expect(w.find('[data-testid="btw-plan-dismiss"]').exists()).toBe(true)
    expect(w.find('[data-testid="btw-plan-revise"]').attributes('disabled')).toBeDefined() // 0 意见禁用

    await w.find('[data-testid="btw-plan-approve"]').trigger('click')
    await settle(w)
    expect(extMock.sendExtensionUIResponse).toHaveBeenCalledWith(
      VID, 'r-plan', 'select', JSON.stringify({ decision: 'approve' }),
    )
    expect(w.find('[data-testid="btw-inline-confirm"]').exists()).toBe(false) // 应答 → 撤下
  })

  it('plan 审批降档 dismiss：搁置键经 respond 同通道回传 {decision:"dismiss"}（无评论负载），应答后撤下', async () => {
    const w = mountPanel(MAIN)
    await settle(w)
    emitUIRequest(VID, planFrame('r-plan-dismiss'))
    await settle(w)

    // 搁置不依赖意见草稿（无输入可直接点）
    await w.find('[data-testid="btw-plan-dismiss"]').trigger('click')
    await settle(w)
    expect(extMock.sendExtensionUIResponse).toHaveBeenCalledWith(
      VID, 'r-plan-dismiss', 'select', JSON.stringify({ decision: 'dismiss' }),
    )
    expect(w.find('[data-testid="btw-inline-confirm"]').exists()).toBe(false) // 应答 → 撤下
  })

  it('scheduler 表单降档：schedule 题预填草稿一键确认（创建任务按钮 + envelope payload）', async () => {
    const w = mountPanel(MAIN)
    await settle(w)
    emitUIRequest(VID, {
      requestId: 'r-sched',
      dialogKind: 'select',
      kind: 'select',
      pluginId: '',
      form: true,
      formQuestions: [{
        type: 'schedule',
        question: '定时提醒',
        initial: { kind: 'once', schedule: '30 9 * * *', prompt: '提醒写日报' },
      }],
    })
    await settle(w)

    const submit = w.find('[data-testid="btw-form-submit"]')
    expect(submit.exists()).toBe(true)
    expect(submit.text()).toBe('创建任务') // 含 schedule 题 → FormOverlay 同口径
    expect(submit.attributes('disabled')).toBeUndefined() // 预填草稿视为有效 → 打开即可确认

    await submit.trigger('click')
    await settle(w)
    const payload = extMock.sendExtensionUIResponse.mock.calls[0][3] as string
    expect(JSON.parse(payload)).toEqual({
      '定时提醒': JSON.stringify({
        action: 'create', kind: 'once', schedule: '30 9 * * *', prompt: '提醒写日报',
      }),
    })
  })

  it('confirm 简单 dialog：消息 + 确认/取消现 drawer，确认回传 true', async () => {
    const w = mountPanel(MAIN)
    await settle(w)
    emitUIRequest(VID, dialogFrame('r-conf'))
    await settle(w)

    expect(w.find('[data-testid="btw-dialog-message"]').text()).toContain('rm -rf /tmp/x')
    await w.find('[data-testid="btw-dialog-confirm"]').trigger('click')
    await settle(w)
    expect(extMock.sendExtensionUIResponse).toHaveBeenCalledWith(VID, 'r-conf', 'confirm', true)
    expect(w.find('[data-testid="btw-inline-confirm"]').exists()).toBe(false)
  })
})

describe('④ 并发：同屏互不抢占 + 提交态隔离（S9b DOM 面）', () => {
  it('主 sid dialog band 与 btw 线确认条同屏并存；btw 提交后主 band 原样保留', async () => {
    const w = mountPanel(MAIN)
    const band = mountMainBand(MAIN)
    await settle(w)
    emitUIRequest(MAIN, dialogFrame('r-main-dlg', { message: '主面待决' }))
    emitUIRequest(VID, formFrame('r-line-form', '旁路问题？'))
    await settle(w)

    // 两面同屏并存、互不抢占
    expect(band.find('[data-testid="companion-band"]').exists()).toBe(true)
    expect(w.find('[data-testid="btw-inline-confirm"]').exists()).toBe(true)
    expect(w.find('[data-testid="btw-inline-confirm"]').text()).toContain('旁路问题？')

    // btw 提交（送达）→ btw 条撤下；主 band 待决不动、提交态互不丢
    await w.find('[data-testid="btw-form-text"]').setValue('ans')
    await w.find('[data-testid="btw-form-submit"]').trigger('click')
    await settle(w)
    expect(w.find('[data-testid="btw-inline-confirm"]').exists()).toBe(false)
    expect(band.find('[data-testid="companion-band"]').exists()).toBe(true)
    expect(band.find('[data-testid="companion-band-message"]').text()).toBe('主面待决')
  })
})

describe('②③ badge 待处理态 + 终态机四行（D8 SSOT 表）', () => {
  it('行1 应答：请求挂起 → 线项待处理点在；提交送达 → 点清 + 条撤下', async () => {
    const w = mountPanel(MAIN)
    await settle(w)
    emitUIRequest(VID, formFrame('r-ans', '问题？'))
    await settle(w)
    expect(w.find('[data-testid="btw-thread-pending"]').exists()).toBe(true)

    await w.find('[data-testid="btw-form-text"]').setValue('ok')
    await w.find('[data-testid="btw-form-submit"]').trigger('click')
    await settle(w)
    expect(w.find('[data-testid="btw-thread-pending"]').exists()).toBe(false)
    expect(w.find('[data-testid="btw-inline-confirm"]').exists()).toBe(false)
  })

  it('行2/3 撤回·失效（dialog 族）：requestsInvalidated → 条撤下 + 待处理清 + 行内「请求已失效」，可关闭', async () => {
    const w = mountPanel(MAIN)
    await settle(w)
    emitUIRequest(VID, dialogFrame('r-inv'))
    await settle(w)
    expect(w.find('[data-testid="btw-thread-pending"]').exists()).toBe(true)

    emitInvalidated(VID, ['r-inv'], 'turn-aborted')
    await settle(w)
    expect(w.find('[data-testid="btw-inline-confirm"]').exists()).toBe(false)
    expect(w.find('[data-testid="btw-thread-pending"]').exists()).toBe(false)
    const notice = w.find('[data-testid="btw-request-expired"]')
    expect(notice.exists()).toBe(true)
    expect(notice.text()).toContain('请求已失效')

    await w.find('[data-testid="btw-request-expired-dismiss"]').trigger('click')
    await settle(w)
    expect(w.find('[data-testid="btw-request-expired"]').exists()).toBe(false)
  })

  it('快照镜像重挂：已入快照的 store 族挂起不被修剪误伤（条与待处理保留、无失效提示）', async () => {
    const w = mountPanel(MAIN)
    await settle(w)
    emitUIRequest(VID, formFrame('r-alive', '仍在处理的问题？'))
    await settle(w)

    w.unmount() // 快照 mock 保持镜像 store 现态 = runtime 存活且认识该请求
    const w2 = mountPanel(MAIN)
    await settle(w2)

    expect(w2.find('[data-testid="btw-inline-confirm"]').exists()).toBe(true)
    expect(w2.find('[data-testid="btw-thread-pending"]').exists()).toBe(true)
    expect(w2.find('[data-testid="btw-request-expired"]').exists()).toBe(false)
  })

  it('提交回路：投递失败（未送达）保持挂起可重试；重投成功才出账', async () => {
    const w = mountPanel(MAIN)
    await settle(w)
    emitUIRequest(VID, formFrame('r-retry', '重试问题？'))
    await settle(w)

    extMock.sendExtensionUIResponse.mockReturnValue(false)
    await w.find('[data-testid="btw-form-text"]').setValue('x')
    await w.find('[data-testid="btw-form-submit"]').trigger('click')
    await settle(w)
    // 未送达 → 保持挂起（重试仅限投递失败态）：条与待处理点都在
    expect(w.find('[data-testid="btw-inline-confirm"]').exists()).toBe(true)
    expect(w.find('[data-testid="btw-thread-pending"]').exists()).toBe(true)

    extMock.sendExtensionUIResponse.mockReturnValue(true)
    await w.find('[data-testid="btw-form-submit"]').trigger('click')
    await settle(w)
    expect(w.find('[data-testid="btw-inline-confirm"]').exists()).toBe(false)
    expect(w.find('[data-testid="btw-thread-pending"]').exists()).toBe(false)
  })

  it('已终结 requestId 的应答丢弃并提示失效（toast），store 不受污染', async () => {
    const w = mountPanel(MAIN)
    await settle(w)
    emitUIRequest(VID, formFrame('r-gone', '问题？'))
    await settle(w)
    // 模拟已终结（失效链已移除 store 记录）后迟到的提交：active 已随 store 清空 →
    // 确认条不在 DOM、无按钮可点——改直调 useExtensionUI 的 respond 语义侧
    // （同 useBtwInteraction 挂载形态：线 id ref + 全放行 filter）
    useExtensionUIStore().removeRequest(VID, 'r-gone')
    await settle(w)
    expect(w.find('[data-testid="btw-inline-confirm"]').exists()).toBe(false)

    // toast 是模块级单例且 error 停留 8s（长于用例时长），先清掉前置用例遗留再断言增量
    for (const t of [...useToast().toasts.value]) useToast().remove(t.id)
    const scope = effectScope()
    const ui = scope.run(() => useExtensionUI(ref(VID), () => true))!
    const delivered = ui.respond('r-gone', '迟到的应答')
    scope.stop()

    // 应答丢弃（返回 false）+ 失效 toast 用户可见（不静默）+ store 不受污染
    expect(delivered).toBe(false)
    expect(useToast().toasts.value.map((t) => t.message)).toEqual(['请求已失效，应答已丢弃'])
    expect(useExtensionUIStore().getRequestsBySession(VID)).toHaveLength(0)
  })
})

describe('并发排序（多请求并发呈现有序，D8）', () => {
  it('跨通道按 receivedAt 取最早；先应答早者，晚者晋升', async () => {
    const w = mountPanel(MAIN)
    await settle(w)
    emitUIRequest(VID, dialogFrame('r-order-d'))
    await new Promise((r) => setTimeout(r, 8)) // 拉开 receivedAt（Date.now 精度）
    emitUIRequest(VID, formFrame('r-order-f', '后到表单'))
    await settle(w)

    // dialog 先到 → 先呈现
    expect(w.find('[data-testid="btw-dialog-message"]').exists()).toBe(true)
    await w.find('[data-testid="btw-dialog-confirm"]').trigger('click')
    await settle(w)
    // 应答后晋升：后到的 form 现确认条
    expect(w.find('[data-testid="btw-dialog-message"]').exists()).toBe(false)
    expect(w.find('[data-testid="btw-inline-confirm"]').text()).toContain('后到表单')
  })
})

describe('⑤ 状态区退役（2026-10-15 用户裁决）：extension GUI 状态不进 btw 面板', () => {
  it('setWidget 文本行存在也不渲染——状态区恒空（主面板托盘形态不受影响）', async () => {
    const viewSource = {
      getView: (_sid: string, viewId: string) =>
        viewId === 'w1'
          ? {
              viewId: 'w1',
              pluginId: '',
              guiTree: [{ type: 'ansi-text', props: { lines: ['todo: 2 done'] } }],
              updatedAt: Date.now(),
            }
          : undefined,
      getViewIds: (sid: string) => (sid === VID ? ['w1'] : []),
    }
    // 选中一条线：状态区退役的断言范围在 composer 带（btw-interaction）内，非空态非澄清命中
    apiMock.list.mockResolvedValue(btwLineGroups({ id: VID }))
    const w = mount(BtwPanel, {
      props: { sessionId: MAIN },
      global: {
        provide: {
          [VIEW_HOST_SOURCE_KEY as symbol]: viewSource,
        },
      },
    })
    await settle(w)

    // 非空澄清：composer 带已渲染（selectedVid 命中），退役断言非真空命中
    expect(w.find('[data-testid="btw-interaction"]').exists()).toBe(true)
    // 状态区三 testid 全域不存在（数据源有数据也不渲染——退役非空态）
    expect(w.find('[data-testid="btw-status-strip"]').exists()).toBe(false)
    expect(w.find('[data-testid="btw-status-item"]').exists()).toBe(false)
    expect(w.find('[data-testid="btw-widget-line"]').exists()).toBe(false)
    expect(w.text()).not.toContain('构建中 3/5')
    expect(w.text()).not.toContain('todo: 2 done')
    // 面板本身健康（装配侧不因退役受损）
    expect(w.find('[data-testid="drawer-btw-tab"]').exists()).toBe(true)
  })
})

describe('⑤ 运行期错误边界：btw 交互异常不外溢主面板', () => {
  it('Guard 子树渲染抛错 → BtwPanel ec 收尾：行内错误条 + 重试可达，面板根不倒（状态区已退役，注入点 = Guard stub）', async () => {
    const w = mount(BtwPanel, {
      props: { sessionId: MAIN },
      global: {
        stubs: {
          // 按组件名命中 BtwInteractionGuard（option name）：setup 即抛 = Guard 子树渲染异常
          // （状态区移除后，错误注入不再依赖 extension 数据源，直接模拟子树抛错）
          BtwInteractionGuard: defineComponent({
            name: 'BtwInteractionGuard',
            setup() {
              throw new Error('guard subtree render corrupt')
            },
          }),
        },
      },
    })
    await settle(w)
    await nextTick()

    // 面板根存活（不外溢到祖先/global error handler）
    expect(w.find('[data-testid="drawer-btw-tab"]').exists()).toBe(true)
    // 行内错误 + 可重试（单线失败降级行内错误）
    const err = w.find('[data-testid="btw-interaction-error"]')
    expect(err.exists()).toBe(true)
    expect(err.text()).toContain('交互区异常，已隔离')
    expect(w.find('[data-testid="btw-interaction-retry"]').exists()).toBe(true)
  })
})

describe('D7⑤ 提交态 per-vid/表单实例隔离：切走切回草稿不丢，终结即清（U2 修复）', () => {
  it('切线再切回：已填草稿仍在输入框；应答送达终结后同 requestId 重建为空', async () => {
    apiMock.list.mockResolvedValue(btwLineGroups({ id: 'd7a' }, { id: 'd7b' }))
    const w = mountPanel(MAIN)
    await settle(w)
    // 默认选中最新线 d7b → 切到 d7a（跨 vid 面）
    await w.find('[data-testid="btw-thread-chip"][data-session-id="d7a"]').trigger('click')
    await nextTick()
    emitUIRequest('d7a', formFrame('r-d7', '草稿问题？'))
    await settle(w)
    await w.find('[data-testid="btw-form-text"]').setValue('半途草稿')
    await nextTick()

    // 切走（另一条线，active 变 null/异 vid）→ 切回：草稿仍在（提交态不丢）
    await w.find('[data-testid="btw-thread-chip"][data-session-id="d7b"]').trigger('click')
    await nextTick()
    expect(w.find('[data-testid="btw-inline-confirm"]').exists()).toBe(false)
    await w.find('[data-testid="btw-thread-chip"][data-session-id="d7a"]').trigger('click')
    await nextTick()
    const back = w.find('[data-testid="btw-form-text"]')
    expect(back.exists()).toBe(true)
    expect((back.element as HTMLInputElement).value).toBe('半途草稿')

    // 终结（应答送达）→ 分键草稿清：同 requestId 重新入队时输入为空
    await w.find('[data-testid="btw-form-submit"]').trigger('click')
    await settle(w)
    expect(w.find('[data-testid="btw-inline-confirm"]').exists()).toBe(false)
    emitUIRequest('d7a', formFrame('r-d7', '草稿问题？'))
    await settle(w)
    const again = w.find('[data-testid="btw-form-text"]')
    expect(again.exists()).toBe(true)
    expect((again.element as HTMLInputElement).value).toBe('')
  })

  it('分键 vid 维度负向锚定：同 requestId 两条线各填不同草稿，切换互不串', async () => {
    apiMock.list.mockResolvedValue(btwLineGroups({ id: 'd7a' }, { id: 'd7b' }))
    const w = mountPanel(MAIN)
    await settle(w)
    // 默认选中最新线 d7b → 切到 d7a 填草稿
    await w.find('[data-testid="btw-thread-chip"][data-session-id="d7a"]').trigger('click')
    await nextTick()
    emitUIRequest('d7a', formFrame('r-vid-key', 'A 线问题？'))
    await settle(w)
    await w.find('[data-testid="btw-form-text"]').setValue('A 线草稿')
    await nextTick()

    // 切到 d7b：同 requestId 再挂一个表单，填另一份草稿
    await w.find('[data-testid="btw-thread-chip"][data-session-id="d7b"]').trigger('click')
    await nextTick()
    emitUIRequest('d7b', formFrame('r-vid-key', 'B 线问题？'))
    await settle(w)
    await w.find('[data-testid="btw-form-text"]').setValue('B 线草稿')
    await nextTick()

    // 切回 A：A 的问题 + A 的草稿原样（分键若退化为裸 requestId，B 线草稿会覆写 A → 此处红）
    await w.find('[data-testid="btw-thread-chip"][data-session-id="d7a"]').trigger('click')
    await nextTick()
    const aBar = w.find('[data-testid="btw-inline-confirm"]')
    expect(aBar.exists()).toBe(true)
    expect(aBar.text()).toContain('A 线问题？')
    const aInput = w.find('[data-testid="btw-form-text"]')
    expect((aInput.element as HTMLInputElement).value).toBe('A 线草稿')

    // 再切 B：B 的问题 + B 的草稿同样原样
    await w.find('[data-testid="btw-thread-chip"][data-session-id="d7b"]').trigger('click')
    await nextTick()
    const bBar = w.find('[data-testid="btw-inline-confirm"]')
    expect(bBar.exists()).toBe(true)
    expect(bBar.text()).toContain('B 线问题？')
    const bInput = w.find('[data-testid="btw-form-text"]')
    expect((bInput.element as HTMLInputElement).value).toBe('B 线草稿')
  })

  it('失效终结同样清草稿：切走期间 requestsInvalidated → 切回无表单、条撤下即失效反馈（store 族无行内提示）；重建为空', async () => {
    const w = mountPanel(MAIN)
    await settle(w)
    emitUIRequest(VID, formFrame('r-d7x', '将失效草稿？'))
    await settle(w)
    await w.find('[data-testid="btw-form-text"]').setValue('未提交草稿')
    await nextTick()

    // 切走期间失效（撤下 + 草稿终结清理）。store 族失效的行内反馈 = 条撤下
    // （extensionUIStore removeRequest）——失效行内提示是 dialog 族（FIFO）的失效支
    emitInvalidated(VID, ['r-d7x'], 'turn-aborted')
    await settle(w)
    expect(w.find('[data-testid="btw-inline-confirm"]').exists()).toBe(false)
    expect(w.find('[data-testid="btw-request-expired"]').exists()).toBe(false)

    // 同 requestId 重建（簿记幂等重入）→ 输入为空（终结草稿不残留）
    emitUIRequest(VID, formFrame('r-d7x', '将失效草稿？'))
    await settle(w)
    const again = w.find('[data-testid="btw-form-text"]')
    expect(again.exists()).toBe(true)
    expect((again.element as HTMLInputElement).value).toBe('')
  })
})
})
