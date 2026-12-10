// SessionsScreen 组件单测（remote-use-mobile-v2 u-sessions 三视角；验收条款 1/2/4 的
// 使用者可见面 + 首屏冒烟观察者面）：
// - 双源分组渲染（未订阅 active → 「进行中」组、done/dead → 「最近」组，dead 显「已退出」）；
// - 未读点亮（config.sessions diff 帧）→ 点入即清 + lastVisitedAt 落 storage（§6.3）；
// - 搜索过滤与搜索空态（EmptyState 三要素 + 清空搜索行动）；
// - 长按 480ms 打开动作 Sheet / 移动 >8px 取消（fake timers 确定性驱动）；
// - 删除二次确认态（文案含不可逆声明与影响范围）→ 确认执行级联（Sheet 关闭）。
//
// mock 策略（对齐 shell/__tests__/app-runtime.test.ts）：仅 transport 出口（session.list /
// switchSession / remove / chat.getHistory / streamSubscribe）模块级 vi.mock 隔离 WS，
// app-runtime 组装与 store/分组谓词保持全真实——列表播种走真实 loadSessions（list RPC 替身
// 返回 fixture），广播帧走 dispatchGlobal（core events 真实现）。
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { nextTick } from 'vue'
import { dispatchGlobal } from '@taiji/core/transport/api'
import { providePlatform, __resetPlatformForTesting } from '@taiji/core'
import type { KVStorage } from '@taiji/core'
import type { SessionGroup, SessionSummary, ServerMessage } from '@taiji/shared'
import SessionsScreen from '../SessionsScreen.vue'
import { i18n } from '../../i18n'
import { activeSessionId, sessionStore } from '../../shell/app-runtime'
import { isSessionUnread, resetSessionsRuntimeForTesting } from '../../shell/sessions-runtime'
import { armMidnightRollover, refreshTodayStart } from '../../shell/grouping'
import { activeSheet, resetSheetManagerForTesting } from '../../shell/sheet-manager'
import { resetRouteForTesting, shellRoute } from '../../shell/route'

const mocks = vi.hoisted(() => ({
  command: vi.fn(() => Promise.resolve({ sessionId: 'sessions-screen-sid' })),
  list: vi.fn(),
  switchSession: vi.fn(() => Promise.resolve()),
  remove: vi.fn(() => Promise.resolve()),
  getHistory: vi.fn(() =>
    Promise.resolve({ messages: [], truncated: false, loadedTurns: 0, totalTurnsEstimate: 0 }),
  ),
  streamSubscribe: vi.fn(() => vi.fn()),
}))

vi.mock('@taiji/core/transport/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@taiji/core/transport/api')>()
  // dispatchGlobal（本文件的广播帧驱动入口）保持真实现，仅 command 出口替换
  return { ...actual, command: mocks.command }
})
vi.mock('@taiji/core/transport/api/domains/session', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@taiji/core/transport/api/domains/session')>()
  return { ...actual, list: mocks.list, switchSession: mocks.switchSession, remove: mocks.remove }
})
vi.mock('@taiji/core/transport/api/domains/chat', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@taiji/core/transport/api/domains/chat')>()
  return { ...actual, getHistory: mocks.getHistory, streamSubscribe: mocks.streamSubscribe }
})

/** 内存 KVStorage（PlatformPort.storage 注入替身；lastVisitedAt 断言走同一实例） */
function memoryStorage(): KVStorage & { map: Map<string, string> } {
  const map = new Map<string, string>()
  return {
    map,
    async get(key: string) {
      return map.get(key) ?? null
    },
    async set(key: string, value: string) {
      map.set(key, value)
    },
    async remove(key: string) {
      map.delete(key)
    },
  }
}

let storage: ReturnType<typeof memoryStorage>

// 钉死时钟（midnight 翻转防线）：fixture 的 lastActiveAt 全部由 NOW 偏移构造，time 模式
// 按日历日分桶——NOW 取真实墙钟时，午夜后运行 NOW−2h 的行落昨日桶，「today 组含
// s-done」随运行时刻翻转。全文件钉在固定日中时刻，偏移族（−30s/−2h/−26h/+1s）恒落
// today/yesterday 桶，分桶只依赖常量。时间读取点全覆盖：① NOW 本身（钉后取值）；
// ② grouping.todayStart 是模块级日界事实源、在 import 期捕获，fake timers 够不到——
// 经其唯一写通道 refreshTodayStart() 重锚 + armMidnightRollover() 在 fake 时钟下重排
// 零点闹钟（grouping.test.ts 同款手法）；③ SessionRow 行内时钟与 lastVisitedAt 落盘
// 均为 mount/调用期读 Date.now()，全在 fake Date 下。长按 describe 自带的
// useFakeTimers/useRealTimers 对不动：重复 install 以当前 mock 时钟重装（vitest 4），
// 块内断言只消费推进量，不读绝对时刻。
const FROZEN_NOW = new Date(2026, 5, 15, 12, 0, 0).getTime() // 2026-06-15 12:00 本地
vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
vi.setSystemTime(FROZEN_NOW)
refreshTodayStart()
armMidnightRollover()

// 固定时刻基准（相对时间断言与 lastActiveAt 播种共用；断言词面而非具体数值——
// 以 FROZEN_NOW 偏移构造，恒不随墙钟漂移）
const NOW = Date.now() // === FROZEN_NOW

function summary(overrides: Partial<SessionSummary> & Pick<SessionSummary, 'id' | 'status' | 'lastActiveAt'>): SessionSummary {
  return { label: `会话-${overrides.id}`, cwd: '/tmp/project', ...overrides }
}

const FIXTURE_GROUPS: SessionGroup[] = [
  {
    cwd: '/tmp/billing',
    sessions: [summary({ id: 's-active', status: 'active', lastActiveAt: NOW - 30_000, label: '记账 API 重构', cwd: '/tmp/billing' })],
  },
  {
    cwd: '/tmp/report',
    sessions: [
      summary({ id: 's-done', status: 'done', lastActiveAt: NOW - 2 * 3_600_000, label: '写周报', cwd: '/tmp/report' }),
      summary({ id: 's-dead', status: 'dead', lastActiveAt: NOW - 26 * 3_600_000, label: '挂掉的进程', cwd: '/tmp/dead' }),
    ],
  },
]

function sessionsFrame(groups: SessionGroup[]): ServerMessage<'config.sessions'> {
  return { type: 'config.sessions', payload: { groups } } as ServerMessage<'config.sessions'>
}

async function mountScreen() {
  const wrapper = mount(SessionsScreen, { global: { plugins: [i18n] } })
  await flushPromises()
  await nextTick()
  return wrapper
}

function row(wrapper: ReturnType<typeof mount>, id: string) {
  return wrapper.find(`[data-testid="session-row-${id}"]`)
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.list.mockResolvedValue(FIXTURE_GROUPS)
  __resetPlatformForTesting()
  storage = memoryStorage()
  providePlatform({
    kind: 'mobile',
    storage,
    webSocket: { create: () => {
      throw new Error('not used in sessions screen tests')
    } },
  })
  resetSessionsRuntimeForTesting()
  resetSheetManagerForTesting()
  resetRouteForTesting()
  // 屏的前置路由态（App 挂载形态下 SessionsScreen 仅在 sessions 态可见；行点击的
  // navigateRoute('chat') 转移表要求来源为目的域）
  shellRoute.value = 'sessions'
  activeSessionId.value = null
  // 列表播种走 store 快照（真实消费形态：App connected 边沿 watch 调 loadSessions 是
  // 列表拉取唯一入口——屏不重复拉取，connected-reconcile 契约锁定边沿恰一次）
  sessionStore.applySnapshot({ groups: FIXTURE_GROUPS })
  // 文案断言定死 zh-CN（默认跟随 navigator.language，测试环境不定——显式锁定断言面）
  i18n.global.locale.value = 'zh-CN'
})

afterEach(() => {
  __resetPlatformForTesting()
  resetRouteForTesting()
})

describe('SessionsScreen（使用者视角 DOM 断言）', () => {
  it('首屏冒烟：屏头/搜索/分组结构元素在场，未订阅 active 行归「进行中」组；Wave-B 屏头形态（标题 22px/700、文字标签分组、容器钮设置、44px 搜索框）', async () => {
    const wrapper = await mountScreen()
    expect(wrapper.find('[data-testid="sessions-screen"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="sessions-search"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="sessions-new-task"]').exists()).toBe(true)
    // 屏级标题形态（spec §13.2 L979：--m-text-display 22px / 700——Wave-B 形态断言）
    const title = wrapper.find('h1')
    expect(title.classes()).toContain('font-bold')
    expect(title.classes().join(' ')).toContain('m-text-display')
    // 设置入口容器钮形态（原型 10px 圆角 + --surface 底 + 1px --border；图标 16px ≥16px）
    const settingsBtn = wrapper.find('[data-testid="sessions-settings"]')
    expect(settingsBtn.classes().join(' ')).toContain('rounded-[10px]')
    expect(settingsBtn.classes()).toContain('bg-surface')
    expect(settingsBtn.classes()).toContain('border')
    expect(settingsBtn.find('svg').classes()).toContain('size-4')
    // 搜索框形态（高 44px / radius 12px / 左侧 --dim 18px 放大镜；占位字号 --m-text-callout）
    const searchInput = wrapper.find('[data-testid="sessions-search"]')
    expect(searchInput.classes().join(' ')).toContain('h-[44px]')
    expect(searchInput.classes().join(' ')).toContain('rounded-lg')
    expect(searchInput.classes().join(' ')).toContain('m-text-callout')
    const searchIcon = wrapper.find('[data-testid="sessions-search-icon"]')
    expect(searchIcon.exists()).toBe(true)
    expect(searchIcon.classes()).toContain('text-neutral-dim')
    // 分组三段切换默认在场（r2-s3 G1；默认 time 模式）+ 文字标签形态（spec §9.1.2-3 L303/L350）
    expect(wrapper.find('[data-testid="sessions-group-switch"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="sessions-group-time"]').attributes('aria-pressed')).toBe('true')
    expect(wrapper.find('[data-testid="sessions-group-time"]').text()).toBe('按时间')
    expect(wrapper.find('[data-testid="sessions-group-project"]').text()).toBe('按项目')
    expect(wrapper.find('[data-testid="sessions-group-status"]').text()).toBe('按状态')
    // 双源分组语义保持：未订阅 active 行与 done 行同落「today」组（time 模式日界桶），active 置顶
    const todayGroup = wrapper.find('[data-testid="sessions-group-today"]')
    expect(todayGroup.exists()).toBe(true)
    expect(todayGroup.find('[data-testid="session-row-s-active"]').exists()).toBe(true)
    expect(todayGroup.find('[data-testid="session-row-s-done"]').exists()).toBe(true)
    // 文字 pill「运行中」（spec §9.1.3：运行族文字 pill 编码，active 摘要态入运行族）
    expect(row(wrapper, 's-active').find('[data-testid="session-row-status"]').text()).toBe('运行中')
    wrapper.unmount()
  })

  it('status 模式切换：运行行归「运行中」组、dead 行归「已停止」组；组头用词与聊天页头统一；dead 行无 pill（D7 边界）', async () => {
    const wrapper = await mountScreen()
    await wrapper.find('[data-testid="sessions-group-status"]').trigger('click')
    const runningGroup = wrapper.find('[data-testid="sessions-group-running"]')
    const settledGroup = wrapper.find('[data-testid="sessions-group-settled"]')
    expect(runningGroup.exists()).toBe(true)
    expect(settledGroup.exists()).toBe(true)
    // 组头用词（spec §9.1.2-4 L312：按状态 = 运行中 / 待回答 / 已停止——与聊天页头同词表）
    expect(settledGroup.find('h2').text()).toBe('已停止 · 2')
    expect(runningGroup.find('h2').text()).toBe('运行中 · 1')
    expect(runningGroup.find('[data-testid="session-row-s-active"]').exists()).toBe(true)
    expect(settledGroup.find('[data-testid="session-row-s-done"]').exists()).toBe(true)
    expect(settledGroup.find('[data-testid="session-row-s-dead"]').exists()).toBe(true)
    expect(settledGroup.find('[data-testid="session-row-s-active"]').exists()).toBe(false)
    // dead 行无 pill（spec §9.1.3：仅运行/待回答两类编码——dead 普通行，StatusDot 已删）
    expect(row(wrapper, 's-dead').find('[data-testid="session-row-status"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('时间列双态与摘要行呈现（运行族走表 / 非运行挂钟；未订阅行摘要 = cwd 尾段）', async () => {
    const wrapper = await mountScreen()
    // s-active 运行族 → 「运行 MM:SS」走表（spec §9.1.3）；摘要 = /tmp/billing 尾段
    expect(row(wrapper, 's-active').find('[data-testid="session-row-time"]').text()).toMatch(/^运行 \d{2}:\d{2}$/)
    expect(row(wrapper, 's-active').find('[data-testid="session-row-excerpt"]').text()).toBe('billing')
    // s-done 非运行 → 挂钟时间（今天 HH:MM 形态，spec §11.2 冻结语义）
    // fixture lastActiveAt 可能跨天（M/D 形态）——断言挂钟族形态（HH:MM 或 M/D）
    expect(row(wrapper, 's-done').find('[data-testid="session-row-time"]').text()).toMatch(/^(\d{2}:\d{2}|\d{1,2}\/\d{1,2})$/)
    // 项目 / 分支行（spec §9.1.3 12px）
    expect(row(wrapper, 's-active').find('[data-testid="session-row-project"]').exists()).toBe(true)
    wrapper.unmount()
  })

  it('空列表：三要素空态（图标/说明/新建行动）', async () => {
    // 进列表重拉（B9）会以 mocks.list 结果替换快照——本用例钉定拉取返回空，确保空态可达
    mocks.list.mockResolvedValue([])
    sessionStore.applySnapshot({ groups: [] })
    const wrapper = await mountScreen()
    expect(wrapper.find('[data-testid="empty-state"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="empty-state-title"]').text()).not.toBe('')
    expect(wrapper.find('[data-testid="sessions-empty-new-task"]').exists()).toBe(true)
    wrapper.unmount()
  })

  it('首拉进行中且列表空 → 骨架行在场（§9.1.4/AC-20：不显示假数据）', async () => {
    // 挂起的 list RPC（永不 resolve）+ 清空快照：首拉未完成且列表空 → 骨架停留
    mocks.list.mockReturnValue(new Promise(() => {}))
    sessionStore.applySnapshot({ groups: [] })
    const pending = await mountScreen()
    expect(pending.find('[data-testid="sessions-skeleton"]').exists()).toBe(true)
    expect(pending.findAll('[data-testid="sessions-skeleton-row"]').length).toBeGreaterThan(0)
    pending.unmount()
  })

  it('列表已播种（App 边沿先到）→ 不出骨架直接渲染列表（§9.1.4）', async () => {
    const seeded = await mountScreen()
    expect(seeded.find('[data-testid="sessions-skeleton"]').exists()).toBe(false)
    expect(row(seeded, 's-done').exists()).toBe(true)
    seeded.unmount()
  })

  it('进列表挂载即主动重拉（B9：loadSessions 列表页入口，挂载恰一次）', async () => {
    const wrapper = await mountScreen()
    // beforeEach 只走 applySnapshot 播种（不调 list）；屏挂载 onMounted 重拉恰一次
    expect(mocks.list).toHaveBeenCalledOnce()
    wrapper.unmount()
  })

  it('列表滚到顶触摸下拉超阈值 → 触发一次重拉 + 刷新指示行（B9；纯事件驱动）', async () => {
    // 可控 deferred：拉取 pending 期间指示行稳定在场（mockResolvedValue 微任务级完成
    // 会让 isRefreshing 窗口在渲染前关阀——真实网络延迟 ≥数十 ms，指示行可见）
    let releaseRefresh!: (v: SessionGroup[]) => void
    const wrapper = await mountScreen()
    const callsBefore = mocks.list.mock.calls.length
    const listBody = wrapper.find('.overflow-y-auto')
    await listBody.trigger('touchstart', { touches: [{ clientY: 100 }] })
    await listBody.trigger('touchmove', { touches: [{ clientY: 100 + 20 }] })
    // 未达阈值（72px）：不触发
    expect(mocks.list.mock.calls.length).toBe(callsBefore)
    mocks.list.mockReturnValueOnce(new Promise<SessionGroup[]>((resolve) => { releaseRefresh = resolve }))
    await listBody.trigger('touchmove', { touches: [{ clientY: 100 + 80 }] })
    await nextTick()
    // 超阈值：重拉 + 刷新指示行随拉取在场
    expect(mocks.list.mock.calls.length).toBe(callsBefore + 1)
    expect(wrapper.find('[data-testid="sessions-refreshing"]').exists()).toBe(true)
    releaseRefresh(FIXTURE_GROUPS)
    await flushPromises()
    expect(wrapper.find('[data-testid="sessions-refreshing"]').exists()).toBe(false)
    // 同一触摸序列内不再重复触发
    await listBody.trigger('touchmove', { touches: [{ clientY: 100 + 160 }] })
    await flushPromises()
    expect(mocks.list.mock.calls.length).toBe(callsBefore + 1)
    wrapper.unmount()
  })

  it('列表未滚到顶时下拉不触发刷新（防滚动冲突）', async () => {
    const wrapper = await mountScreen()
    const callsBefore = mocks.list.mock.calls.length
    const listBody = wrapper.find('.overflow-y-auto')
    ;(listBody.element as HTMLElement).scrollTop = 200
    await listBody.trigger('touchstart', { touches: [{ clientY: 100 }] })
    await listBody.trigger('touchmove', { touches: [{ clientY: 100 + 200 }] })
    await flushPromises()
    expect(mocks.list.mock.calls.length).toBe(callsBefore)
    wrapper.unmount()
  })

  it('搜索过滤 + 搜索空态（清空搜索行动恢复全表）', async () => {
    const wrapper = await mountScreen()
    await wrapper.find('[data-testid="sessions-search"]').setValue('周报')
    expect(row(wrapper, 's-done').exists()).toBe(true)
    expect(row(wrapper, 's-active').exists()).toBe(false)
    expect(row(wrapper, 's-dead').exists()).toBe(false)

    await wrapper.find('[data-testid="sessions-search"]').setValue('不存在')
    expect(wrapper.find('[data-testid="empty-state"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="sessions-clear-search"]').exists()).toBe(true)
    await wrapper.find('[data-testid="sessions-clear-search"]').trigger('click')
    expect(row(wrapper, 's-active').exists()).toBe(true)
    wrapper.unmount()
  })

  it('新建入口上抛 new-task 事件（NewTaskSheet 挂载归 App）', async () => {
    const wrapper = await mountScreen()
    await wrapper.find('[data-testid="sessions-new-task"]').trigger('click')
    expect(wrapper.emitted('new-task')).toHaveLength(1)
    wrapper.unmount()
  })

  it('搜索词与滚动位置跨挂载保持（§6.7：搜索 → 点入会话 → 返回列表，上下文不丢）', async () => {
    // 第一次挂载：写入搜索词 + 模拟滚动列表体
    const first = await mountScreen()
    await first.find('[data-testid="sessions-search"]').setValue('周报')
    const listBody = first.find('.overflow-y-auto').element as HTMLElement
    listBody.scrollTop = 321
    // 点入会话 → App 路由 v-if 卸载屏
    first.unmount()
    await nextTick()

    // 返回列表：重挂载（同 App.vue v-if 路由形态，无 KeepAlive）
    const second = await mountScreen()
    const searchInput = second.find('[data-testid="sessions-search"]').element as HTMLInputElement
    expect(searchInput.value).toBe('周报')
    // 过滤结果与搜索词一致（s-done 命中「周报」，s-active 被滤除）
    expect(row(second, 's-done').exists()).toBe(true)
    expect(row(second, 's-active').exists()).toBe(false)
    // 滚动位置回填（卸载前记录 → 挂载时恢复）
    expect((second.find('.overflow-y-auto').element as HTMLElement).scrollTop).toBe(321)
    second.unmount()
  })
})

describe('未读点亮与点入即清（§6.3，使用者可见）', () => {
  it('config.sessions diff 帧 → 行内未读点点亮；点入行 → 未读点消失 + lastVisitedAt 落盘', async () => {
    const wrapper = await mountScreen()
    // 首帧播种（不点亮）
    dispatchGlobal(sessionsFrame(FIXTURE_GROUPS))
    await nextTick()
    expect(row(wrapper, 's-active').find('[data-testid="session-row-unread"]').exists()).toBe(false)

    // 第二帧：s-active lastActiveAt 推进（桌面发了新指令）→ 未读点点亮
    const advanced: SessionGroup[] = [
      {
        cwd: '/tmp/billing',
        sessions: [summary({ id: 's-active', status: 'active', lastActiveAt: NOW + 1_000, label: '记账 API 重构' })],
      },
      FIXTURE_GROUPS[1]!,
    ]
    dispatchGlobal(sessionsFrame(advanced))
    await nextTick()
    expect(row(wrapper, 's-active').find('[data-testid="session-row-unread"]').exists()).toBe(true)

    // 点入即清：点击行 → 未读点消失 + lastVisitedAt 条目写入
    await row(wrapper, 's-active').trigger('click')
    await flushPromises()
    expect(isSessionUnread('s-active')).toBe(false)
    expect(row(wrapper, 's-active').find('[data-testid="session-row-unread"]').exists()).toBe(false)
    expect(storage.map.has('taiji.mobile.lastVisited.s-active')).toBe(true)
    wrapper.unmount()
  })
})

describe('长按手势与动作 Sheet（使用者可见；fake timers 确定性驱动）', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  async function mountAndSeed() {
    const wrapper = await mountScreen()
    return wrapper
  }

  it('长按 480ms 打开动作 Sheet（验收条款 4 前半）', async () => {
    const wrapper = await mountAndSeed()
    await row(wrapper, 's-done').trigger('pointerdown', { clientX: 10, clientY: 10 })
    // 未达窗口：Sheet 未打开
    await vi.advanceTimersByTimeAsync(479)
    await nextTick()
    expect(document.querySelector('[data-testid="session-actions-list"]')).toBeNull()
    // 达 480ms：打开
    await vi.advanceTimersByTimeAsync(1)
    await nextTick()
    expect(document.querySelector('[data-testid="session-actions-list"]')).not.toBeNull()
    expect(activeSheet.value).toBe('sessionActions')
    wrapper.unmount()
  })

  it('contextmenu / Shift+F10 打开同一动作 Sheet（§9.1.5/AC-31 长按替代路径）', async () => {
    const wrapper = await mountAndSeed()
    // 右键路径：同一槽位（sessionActions）同一目标行
    await row(wrapper, 's-done').trigger('contextmenu')
    await nextTick()
    expect(activeSheet.value).toBe('sessionActions')
    expect(document.querySelector('[data-testid="session-actions-list"]')).not.toBeNull()
    // 键盘路径：Shift+F10 同入口（openSheet 同槽位幂等，Sheet 保持）
    await row(wrapper, 's-done').trigger('keydown.shift.f10')
    await nextTick()
    expect(activeSheet.value).toBe('sessionActions')
    expect(document.querySelector('[data-testid="session-actions-list"]')).not.toBeNull()
    wrapper.unmount()
  })

  it('移动 >8px 取消长按（验收条款 4 前半的取消分支）', async () => {
    const wrapper = await mountAndSeed()
    await row(wrapper, 's-done').trigger('pointerdown', { clientX: 10, clientY: 10 })
    await row(wrapper, 's-done').trigger('pointermove', { clientX: 10, clientY: 30 })
    await vi.advanceTimersByTimeAsync(600)
    await nextTick()
    expect(document.querySelector('[data-testid="session-actions-list"]')).toBeNull()
    expect(activeSheet.value).toBeNull()
    wrapper.unmount()
  })

  it('删除二次确认态：文案含不可逆声明与影响范围，确认前不删除（验收条款 4 后半 + A9/A10）', async () => {
    const wrapper = await mountAndSeed()
    await row(wrapper, 's-done').trigger('pointerdown', { clientX: 10, clientY: 10 })
    await vi.advanceTimersByTimeAsync(480)
    await nextTick()

    await document.querySelector<HTMLElement>('[data-testid="session-action-delete"]')!.click()
    // click 触发的是原生事件不经 vue test-utils 的 nextTick 等待——手动等待渲染
    await nextTick()
    await nextTick()
    const confirmZone = document.querySelector('[data-testid="session-delete-confirm"]')
    expect(confirmZone).not.toBeNull()
    const text = document.body.textContent ?? ''
    // 不可逆声明 + 影响范围（对话记录与本地草稿）+ 目标标题
    expect(text).toContain('不可恢复')
    expect(text).toContain('草稿')
    expect(text).toContain('写周报')
    // 确认前不删除
    expect(mocks.remove).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('确认删除执行级联：remove RPC 命中 + 活动 Sheet 关闭（§7.1 关闭相关 Sheet）', async () => {
    const wrapper = await mountAndSeed()
    await row(wrapper, 's-done').trigger('pointerdown', { clientX: 10, clientY: 10 })
    await vi.advanceTimersByTimeAsync(480)
    await nextTick()
    await document.querySelector<HTMLElement>('[data-testid="session-action-delete"]')!.click()
    await nextTick()
    await nextTick()

    await document.querySelector<HTMLElement>('[data-testid="session-delete-confirm"] [data-testid="session-delete-confirm-button"]')!.click()
    await flushPromises()
    await nextTick()

    expect(mocks.remove).toHaveBeenCalledWith('s-done')
    expect(activeSheet.value).toBeNull()
    expect(document.querySelector('[data-testid="session-actions-list"]')).toBeNull()
    wrapper.unmount()
  })
})
