// AC5 结构断言测试套件（W2 建立；remote-use U1.4c 多视图重排改写 TC-1/TC-2；
// remote-use-mobile-v2 §6.6/§6.7 壳重排再改写——五路由消费（connect/sessions/settings/chat）+
// 无底部导航（r2-s1 IA 骨架恒无，负向断言兜底）+ BM5 断连不换视图语义保留；v1 两 tab 形态断言已随壳重写退役，
// v1 组件已清退，老能力映射逐条对账结论落包根 MIGRATION-RECONCILIATION.md。
//
// 覆盖（TC-6 构建验收由 cw test gate 的 build 步骤单独跑）：
//   TC-1: mount(App) 五路由结构断言（connect 骨架/验身入口/connected 三目的域/settings/chat）
//   TC-4: createMobilePlatformAdapter 满足 core PlatformPort 契约（IF2）
//   TC-5: providePlatform/getPlatform 注入链路通（经 bootstrap；§6.6 先挂载后连接）
//   BM5:  断线重连中保持路由布局 + 顶部断线条（failed/首连走验身页全屏）
//   TC-8: Tailwind 样式入口防回归
//
// 从 vitest 导入（禁 node:test / tsx --test）。运行：npx vitest run。
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { disconnect, getPlatform, useConnection, __resetPlatformForTesting } from '@taiji/core'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import App from '../App.vue'
import { i18n } from '../i18n'
import { Sheet } from '@taiji/ui'
import { sessionStore } from '../shell/app-runtime'
import { createMobilePlatformAdapter } from '../platform/mobile-platform-adapter'
import { bootstrap } from '../bootstrap'
// 连接视图态（W6 起本体在 shell/connection-view；直改 ref 驱动视图断言的操纵形态不变）
import { hasConnectedOnce, shellConnectionState } from '../shell/connection-view'
import { navigateRoute, resetRouteForTesting, shellRoute } from '../shell/route'
import {
  activeSheet,
  closeSheet,
  openSheet,
  resetSheetManagerForTesting,
  sheetFocusAnchor,
  type ToolDetailSheetPayload,
} from '../shell/sheet-manager'
import type { SessionGroup, SessionSummary } from '@taiji/shared'

// vitest 运行时 cwd 即包根（vitest.config.ts 所在目录）
const pkgRoot = process.cwd()

// TC-5 用：原生 WebSocket 替身（U1.3 起 bootstrap 含连接编排序列，经 adapter 工厂创建
// 原生 WebSocket 实例——替身阻断真实连接尝试；adapter/webSocket 的契约断言在 TC-4）
class StubWebSocket {
  readyState = 0
  onopen: unknown = null
  onclose: unknown = null
  onmessage: unknown = null
  onerror: unknown = null
  send(): void {}
  close(): void {}
}

function mountApp() {
  return mount(App, { global: { plugins: [i18n] } })
}

describe('TC-1: AC5 五路由结构断言（remote-use-mobile-v2 §6.6/§6.7 壳重排）', () => {
  let wrapper: ReturnType<typeof mountApp> | null = null

  beforeEach(() => {
    resetRouteForTesting()
    shellConnectionState.value = 'connecting'
    hasConnectedOnce.value = false
    sessionStore.setActiveId(null)
  })

  afterEach(() => {
    wrapper?.unmount()
    wrapper = null
    resetRouteForTesting()
    shellConnectionState.value = 'connecting'
    hasConnectedOnce.value = false
    sessionStore.setActiveId(null)
  })

  it('connect 态（首连 connecting）渲染验身页骨架 + 连接中（无底部导航——全壳恒无）', () => {
    wrapper = mountApp()
    expect(wrapper.find('[data-testid="connect-screen"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="shell-boot-skeleton"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="shell-connecting-label"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="bottom-nav"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="shell-reconnecting-banner"]').exists()).toBe(false)
  })

  it('token-input 态渲染 token 表单（token-input-view testid）', () => {
    shellConnectionState.value = 'token-input'
    wrapper = mountApp()
    expect(wrapper.find('[data-testid="connect-screen"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="token-input-view"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="token-input"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="token-submit"]').exists()).toBe(true)
  })

  it('connected 首目的域渲染 sessions 屏（无底部导航 + 页头设置入口在场）', async () => {
    // 直接置态复现 connection-view watch 的置位序（connected 蕴含 hasConnectedOnce，BM5 分支锚点）
    hasConnectedOnce.value = true
    shellConnectionState.value = 'connected'
    wrapper = mountApp()
    await nextTick()
    expect(wrapper.find('[data-testid="screen-sessions"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="bottom-nav"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="sessions-settings"]').exists()).toBe(true)
  })

  it('settings 路由渲染设置屏（无底部导航 + 关闭出口在场）', async () => {
    hasConnectedOnce.value = true
    shellConnectionState.value = 'connected'
    wrapper = mountApp()
    await nextTick()
    navigateRoute('settings')
    await nextTick()
    expect(wrapper.find('[data-testid="settings-screen"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="bottom-nav"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="settings-close"]').exists()).toBe(true)
  })

  it('chat 路由渲染聊天屏（返回出口在场 + 无底部导航）', async () => {
    hasConnectedOnce.value = true
    shellConnectionState.value = 'connected'
    // 播种活跃会话（无 summary 的 sid 合法——标题回落「未命名会话」兜底）→ ChatScreen 全量挂载
    sessionStore.setActiveId('sess-chat-shell-spec')
    wrapper = mountApp()
    await nextTick()
    navigateRoute('chat')
    await nextTick()
    expect(wrapper.find('[data-testid="chat-screen"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="chat-back"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="bottom-nav"]').exists()).toBe(false)
  })

  it('chat 路由无活跃会话 → 空态（新建入口在场，不挂 ChatScreen）', async () => {
    hasConnectedOnce.value = true
    shellConnectionState.value = 'connected'
    wrapper = mountApp()
    await nextTick()
    navigateRoute('chat')
    await nextTick()
    expect(wrapper.find('[data-testid="screen-chat"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="mobile-chat-empty-new"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="chat-screen"]').exists()).toBe(false)
  })
})

describe('TC-4: AC5 createMobilePlatformAdapter 满足 core PlatformPort 契约', () => {
  it('kind === "mobile" 且两端口字段存在（storage/webSocket；ipc 已从契约删除）', () => {
    const adapter = createMobilePlatformAdapter()
    expect(adapter.kind).toBe('mobile')
    expect(adapter.storage).toBeDefined()
    expect(adapter.webSocket).toBeDefined()
    expect('ipc' in adapter).toBe(false)
  })

  // U1.3 真实化：stub（InMemoryStorage）→ localStorage 桥接，锁真实持久化语义
  it('storage 经 localStorage 真实持久化（adapter 写 → localStorage 可读；localStorage 写 → adapter 可读）', async () => {
    localStorage.clear()
    const adapter = createMobilePlatformAdapter()
    await adapter.storage.set('persist-k', 'persist-v')
    expect(localStorage.getItem('persist-k')).toBe('persist-v')
    localStorage.setItem('persist-k2', 'direct-v')
    expect(await adapter.storage.get('persist-k2')).toBe('direct-v')
    await adapter.storage.remove('persist-k')
    expect(localStorage.getItem('persist-k')).toBeNull()
  })

  // U1.3 真实化：stub（readyState 恒 CLOSED=3）→ 原生 WebSocket 包装，锁真实建连形态
  it('webSocket.create 返回原生 WebSocket 形态（CONNECTING 初态，回调字段可赋值）', () => {
    const adapter = createMobilePlatformAdapter()
    const ws = adapter.webSocket.create('ws://localhost/test')
    expect(ws.readyState).toBe(0) // WS_READY_STATE.CONNECTING —— 原生实例；stub 恒 CLOSED(3)
    expect(ws.onopen).toBeNull()
    expect(ws.onmessage).toBeNull()
    ws.close()
  })
})

describe('TC-5: AC5 providePlatform/getPlatform 注入链路通（经 bootstrap）', () => {
  beforeEach(() => {
    __resetPlatformForTesting()
    // U1.3 起 bootstrap 含连接编排序列（经 adapter 工厂创建原生 WebSocket）——
    // 替身阻断真实连接尝试（测试禁触网络）；连接编排残留态经 teardown 复位（afterEach）
    vi.stubGlobal('WebSocket', StubWebSocket)
    // bootstrap 挂载 #app，happy-dom 需显式提供该节点
    const app = document.createElement('div')
    app.id = 'app'
    document.body.appendChild(app)
  })

  afterEach(() => {
    // 复位 bootstrap 经 setConnectionPorts/init 建立的 core 模块级单例态（连接编排/监听器/WS）
    useConnection().teardown()
    disconnect()
    __resetPlatformForTesting()
    // bootstrap createApp(App).mount('#app') 的 Vue 实例必须 unmount——只 remove 节点会留下
    // 存活 App（sheet-manager 模块单例变化时它仍 teleport 渲染到 body，污染后续用例；
    // mobile-v3 P0 枝 3 的 diffReview 内容焦点断言因此误命中幽灵实例）。根元素上的
    // __vue_app__ 是 createApp().mount() 落的实例句柄（Vue 运行时约定）。
    const appEl = document.getElementById('app') as (HTMLElement & { __vue_app__?: { unmount(): void } }) | null
    appEl?.__vue_app__?.unmount()
    appEl?.remove()
    vi.unstubAllGlobals()
  })

  it('bootstrap 前 getPlatform() 抛错（platform 未注入）', () => {
    expect(() => getPlatform()).toThrow(/platform port not injected/)
  })

  it('bootstrap() 后 getPlatform().kind === "mobile"（adapter 经 providePlatform 注入 core）', async () => {
    await bootstrap()
    expect(getPlatform().kind).toBe('mobile')
  })
})

// BM5 瞬时断连不换视图：connected 后掉回 connecting 时当前路由布局保持挂载（v2 五路由
// 消费形态——视图保持 = 草稿/滚动保留，u-chat 交付后随 ChatScreen 落位），仅壳顶部插轻量
// 断线条；failed / token-input 经路由回验身页全屏接管；首连（从未 connected）也是验身页
// 骨架态（§6.6 首屏三态：任意时点 #app 非空）。
describe('BM5: 断线重连中保持路由布局 + 壳顶部断线条', () => {
  let wrapper: ReturnType<typeof mountApp> | null = null

  beforeEach(() => {
    resetRouteForTesting()
    shellConnectionState.value = 'connecting'
    hasConnectedOnce.value = false
    sessionStore.setActiveId(null)
  })

  afterEach(() => {
    wrapper?.unmount()
    wrapper = null
    resetRouteForTesting()
    shellConnectionState.value = 'connecting'
    hasConnectedOnce.value = false
    sessionStore.setActiveId(null)
  })

  it('连接成功后掉回 connecting：目的域布局仍在场 + shell-reconnecting-banner 在场（无全屏验身页）', async () => {
    shellConnectionState.value = 'connected'
    hasConnectedOnce.value = true
    sessionStore.setActiveId('sid-bm5')
    wrapper = mountApp()
    await nextTick()
    expect(wrapper.find('[data-testid="screen-sessions"]').exists()).toBe(true)

    // 瞬时断连：connected → connecting（connection-view watch 同款状态流转）
    shellConnectionState.value = 'connecting'
    await nextTick()

    expect(wrapper.find('[data-testid="shell-reconnecting-banner"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="screen-sessions"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="bottom-nav"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="connect-screen"]').exists()).toBe(false)
  })

  it('failed 连接异常关闭终态：路由回验身页全屏接管（shell-failed + 重试按钮在场，无断线条/无目的域/无 bottom-nav）', async () => {
    shellConnectionState.value = 'failed'
    hasConnectedOnce.value = true
    sessionStore.setActiveId('sid-bm5-failed')
    wrapper = mountApp()
    await nextTick()

    expect(wrapper.find('[data-testid="shell-failed"]').exists()).toBe(true)
    // failed 全屏容器独立 testid（不复用首连分支的 shell-boot-skeleton）：负向断言防「failed 态
    // 误渲染连接中视图」回归
    expect(wrapper.find('[data-testid="shell-failed-screen"]').exists()).toBe(true)
    // F 连接失败恢复：failed 全屏必须给可行动恢复入口（重试按钮）+ 提示行分流容器
    expect(wrapper.find('[data-testid="shell-failed-retry"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="shell-failed-hint"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="shell-boot-skeleton"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="shell-reconnecting-banner"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="screen-sessions"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="bottom-nav"]').exists()).toBe(false)
  })

  it('首连未 connected：验身页骨架态（无断线条）——§6.6 首屏任意时点 #app 非空', () => {
    shellConnectionState.value = 'connecting'
    hasConnectedOnce.value = false
    wrapper = mountApp()

    expect(wrapper.find('[data-testid="connect-screen"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="shell-boot-skeleton"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="shell-reconnecting-banner"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="screen-sessions"]').exists()).toBe(false)
  })
})

// U1.6 P0 缺陷防回归：src/ 无 @tailwind 指令落点 → tailwindcss postcss 插件零生成工具类，
// 产物 CSS 裸奔（happy-dom 组件测试不验视觉，拦不住该缺陷）。此处机械锚定样式入口与
// content 扫描范围两条前提，缺任一即红。
describe('TC-8: AC5 Tailwind 样式入口（U1.6 P0 防回归）', () => {
  it('样式入口 tokens.css 含 @tailwind 三指令（base/components/utilities）', () => {
    const css = readFileSync(resolve(pkgRoot, 'src/styles/tokens.css'), 'utf-8')
    expect(css).toMatch(/^@tailwind base;/m)
    expect(css).toMatch(/^@tailwind components;/m)
    expect(css).toMatch(/^@tailwind utilities;/m)
  })

  it('main.ts import 样式入口（Tailwind 产物进构建图）', () => {
    const mainSrc = readFileSync(resolve(pkgRoot, 'src/main.ts'), 'utf-8')
    expect(mainSrc).toMatch(/import '\.\/styles\/tokens\.css'/)
  })

  it('main.ts import shell.css（浮层进出场过渡进构建图，缺失时弹窗出视口）', () => {
    const mainSrc = readFileSync(resolve(pkgRoot, 'src/main.ts'), 'utf-8')
    expect(mainSrc).toMatch(/import '\.\/styles\/shell\.css'/)
  })

  it('main.ts import base.css（壳基础层进构建图：焦点可见性 / reduced-motion 降级）', () => {
    const mainSrc = readFileSync(resolve(pkgRoot, 'src/main.ts'), 'utf-8')
    expect(mainSrc).toMatch(/import '\.\/styles\/base\.css'/)
  })

  it("main.ts import @taiji/ui/mobile-tokens.css（--m-* 尺度层进构建图：Sheet 原语/chat density 移动档/触控 44px 的变量源，缺失时全量 var(--m- 失效）", () => {
    const mainSrc = readFileSync(resolve(pkgRoot, 'src/main.ts'), 'utf-8')
    expect(mainSrc).toMatch(/import '@taiji\/ui\/mobile-tokens\.css'/)
  })

  it('tailwind.config.ts content 覆盖壳源码与 ui 组件（防扫描范围缩窄致工具类缺失）', () => {
    const config = readFileSync(resolve(pkgRoot, 'tailwind.config.ts'), 'utf-8')
    expect(config).toContain("./src/**/*.{vue,ts,tsx}")
    expect(config).toContain("../ui/src/**/*.{vue,ts}")
  })
})

// ── mobile-v3 P0 枝 1（sheet-manager-typed）：App 级挂载 + 焦点守卫 + 消费方关闭 ──────
// 管理器自身契约（判别联合/单槽/起点/守卫三分支纯逻辑）归 sheet-manager.test.ts；此处锁
// 壳级接线：占位 Sheet 挂载单槽驱动、close-auto-focus 绑定（实例 emit → 守卫同一函数）、
// 消费方关闭两挂点（路由离开 popstate 同源 / config.sessions 成员资格——T1b 真机焦点与
// 系统返回链路归后续真机枝，本套件单测层等价断言）。
describe('mobile-v3 P0 枝 1：toolDetail/diffReview 挂载 + 焦点守卫 + 消费方关闭', () => {
  const toolPayload: ToolDetailSheetPayload = { sessionId: 'sid-branch1', toolCallId: 'tc-1', toolCallSiblingIds: ['tc-1'] }

  function summary(id: string, status: SessionSummary['status']): SessionSummary {
    return { id, label: `会话-${id}`, cwd: '/tmp/project', status, lastActiveAt: 1 }
  }

  function groupOf(...sessions: SessionSummary[]): SessionGroup[] {
    return sessions.map((s) => ({ cwd: s.cwd, sessions: [s] }))
  }

  /** 占位 Sheet 组件实例（class prop 区分——Sheet 族多实例共存，按槽定位） */
  function placeholderSheet(wrapper: ReturnType<typeof mountApp>, slot: 'tool-detail' | 'diff-review') {
    const found = wrapper.findAllComponents(Sheet).filter((w) => w.props().class === `mobile-sheet-${slot}`)
    expect(found).toHaveLength(1)
    return found[0]!
  }

  /** Portal 内容在 body（Sheet teleport 到 body，不在 wrapper 内）——统一 body 查询 */
  function bodyEl(testid: string): Element | null {
    return document.body.querySelector(`[data-testid="${testid}"]`)
  }

  /** 推进 reka Presence 退场收尾（happy-dom 无真实动画事件，closed 态元素滞留待 animationend） */
  async function finishSheetExit(): Promise<void> {
    await nextTick()
    for (const el of document.body.querySelectorAll('[data-state="closed"]')) {
      el.dispatchEvent(new Event('animationend'))
    }
    await nextTick()
  }

  let wrapper: ReturnType<typeof mountApp> | null = null
  let focusButtons: HTMLButtonElement[] = []

  beforeEach(() => {
    resetRouteForTesting()
    resetSheetManagerForTesting()
    shellConnectionState.value = 'connected'
    hasConnectedOnce.value = true
    sessionStore.applySnapshot({ groups: [] })
    sessionStore.setActiveId(null)
  })

  afterEach(() => {
    wrapper?.unmount()
    wrapper = null
    // 手动 append 的焦点按钮摘除（不整体清 body——动画中 Portal 元素被外部清空会打崩
    // 未完成的 Vue patch；unmount 自己负责 teleport 清理）
    for (const b of focusButtons) b.remove()
    focusButtons = []
    resetRouteForTesting()
    resetSheetManagerForTesting()
    shellConnectionState.value = 'connecting'
    hasConnectedOnce.value = false
    sessionStore.applySnapshot({ groups: [] })
    sessionStore.setActiveId(null)
  })

  it('toolDetail / diffReview Sheet 挂载：单槽驱动开合（载荷槽即普通槽——同一互斥面）', async () => {
    wrapper = mountApp()
    await nextTick()
    expect(bodyEl('tool-detail-sheet')).toBeNull()

    openSheet('toolDetail', toolPayload)
    await nextTick()
    // 枝 2 真实组件替换占位：内容节点 = tool-detail-sheet（载荷 id 不在 store → 空态分支）
    expect(bodyEl('tool-detail-sheet')).not.toBeNull()
    expect(bodyEl('sheet-title')?.textContent).toBe('Tool call · tc-1')

    // 单槽覆盖：diffReview 顶掉 toolDetail（同一互斥面，不叠层；枝 3 真实组件替换占位——
    // 开槽即 loading 态，未连 WS 时 command 未送达 reject 收敛 error 态，root testid 在场）
    openSheet('diffReview', { sessionId: 'sid-branch1', filePath: 'src/app.ts' })
    await finishSheetExit()
    expect(bodyEl('tool-detail-sheet')).toBeNull()
    expect(bodyEl('diff-review-sheet')).not.toBeNull()
    expect(activeSheet.value).toBe('diffReview')

    closeSheet()
    await finishSheetExit()
    expect(bodyEl('diff-review-sheet')).toBeNull()
  })

  it('closeAutoFocus 三分支守卫绑定：占位实例 emit → sheet-manager 同一守卫函数（分支①/②/③）', async () => {
    wrapper = mountApp()
    await nextTick()
    const trigger = document.createElement('button')
    const other = document.createElement('button')
    document.body.append(trigger, other)
    focusButtons = [trigger, other]

    // 分支①：槽位已被新 Sheet 占据（被顶掉槽的关闭波）→ 只拦不聚焦，起点留给新槽关闭波；
    // 焦点由新 Sheet 的 openAutoFocus 接管（面板自动聚焦）
    trigger.focus()
    openSheet('toolDetail', toolPayload)
    openSheet('diffReview', { sessionId: 'sid-branch1', filePath: 'src/app.ts' })
    await nextTick()
    const evt1 = new Event('closeAutoFocus', { cancelable: true })
    const pd1 = vi.spyOn(evt1, 'preventDefault')
    placeholderSheet(wrapper, 'tool-detail').vm.$emit('closeAutoFocus', evt1)
    expect(pd1).toHaveBeenCalledTimes(1)
    expect(sheetFocusAnchor.value).toBe(trigger) // 起点未消费，留给新槽关闭波
    // 新 Sheet openAutoFocus 接管（焦点在 diffReview 内容内），守卫未抢焦点（枝 3 真实组件
    // 替换占位：首个可聚焦 = rail chip）。遍历断言——TC-4/5 bootstrap 修复前曾以存活实例
    // 污染 body（双 sheet-content），遍历形态对残余副本鲁棒；守卫单源证明 = sheet-manager.test。
    const reviewContents = [...document.body.querySelectorAll('[data-testid="diff-review-sheet"]')]
    expect(reviewContents.some((n) => n.contains(document.activeElement))).toBe(true)

    // 分支②：全关且起点存活 → preventDefault + 手动归还起点（显式 other.focus() 占住当前
    // 焦点，证明归还目标 = 起点（trigger）而非保持当前焦点）
    closeSheet()
    other.focus()
    await nextTick()
    const evt2 = new Event('closeAutoFocus', { cancelable: true })
    const pd2 = vi.spyOn(evt2, 'preventDefault')
    placeholderSheet(wrapper, 'diff-review').vm.$emit('closeAutoFocus', evt2)
    expect(pd2).toHaveBeenCalledTimes(1)
    expect(document.activeElement).toBe(trigger)

    // 分支③：无起点（已归还消费）→ 不拦
    const evt3 = new Event('closeAutoFocus', { cancelable: true })
    const pd3 = vi.spyOn(evt3, 'preventDefault')
    placeholderSheet(wrapper, 'diff-review').vm.$emit('closeAutoFocus', evt3)
    expect(pd3).not.toHaveBeenCalled()
  })

  it('消费方关闭 · 路由离开 chat（popstate 返回与验身失效同源 shellRoute watch）：会话上下文槽关闭，无载荷槽不受影响', async () => {
    sessionStore.setActiveId('sid-branch1')
    wrapper = mountApp()
    await nextTick()
    navigateRoute('chat')
    await nextTick()
    openSheet('toolDetail', toolPayload)
    await nextTick()
    expect(bodyEl('tool-detail-sheet')).not.toBeNull()

    // 离开 chat（popstate 真链路收敛于同一 shellRoute 状态源；直接置态等价驱动）
    shellRoute.value = 'sessions'
    await finishSheetExit()
    expect(bodyEl('tool-detail-sheet')).toBeNull()
    expect(activeSheet.value).toBeNull()

    // 负向：无载荷槽（form）不随路由关闭（既有 Sheet 行为零变化；置非法态模拟非 chat 消费点）
    openSheet('form')
    await nextTick()
    shellRoute.value = 'settings'
    await nextTick()
    expect(activeSheet.value).toBe('form')
  })

  it('消费方关闭 · config.sessions 成员资格：载荷会话被外部删除（列表不含）即关闭；在册不动', async () => {
    sessionStore.applySnapshot({ groups: groupOf(summary('sid-branch1', 'idle')) })
    wrapper = mountApp()
    await nextTick()
    openSheet('toolDetail', toolPayload)
    await nextTick()
    expect(bodyEl('tool-detail-sheet')).not.toBeNull()

    // 在册（列表仍含载荷 sid）：不关
    sessionStore.applySnapshot({ groups: groupOf(summary('sid-branch1', 'idle'), summary('sid-other', 'done')) })
    await nextTick()
    expect(activeSheet.value).toBe('toolDetail')

    // 外部删除（列表广播不含载荷 sid）：关
    sessionStore.applySnapshot({ groups: groupOf(summary('sid-other', 'done')) })
    await finishSheetExit()
    expect(activeSheet.value).toBeNull()
    expect(bodyEl('tool-detail-sheet')).toBeNull()
  })
})
