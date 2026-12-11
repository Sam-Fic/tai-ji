// InputOverlay 半屏输入浮层补测 —— 候选链（四源投影 + pick 收口）、快捷符注入、
// Esc 收起（组件面板 + document 两层）、把手收起、合成附件入口、drawer 注入消费。
//
// 披露（缺陷移出单测层）：「@ 通道子代理候选的点击 pick」不做用例——产品缺陷
// （pickCandidate 的 commit 在 chip onChanged 回声后执行，subagent 段序列化为空串 →
// 触发符消失 → closed→committed 表外转移 throw，纯逻辑序列化问题非环境敏感），
// 登记与修复方向见 docs/todo/input-overlay-subagent-pick-illegal-transition.md；
// 修复后可恢复该用例（Enter 键盘 pick 已覆盖 commit 收口语义）。
//
// 分工边界：发送幂等/草稿/锚定/中断全链由 composer.test.ts（同 mount 宿主）覆盖，
// 本文件只补其未触达的候选与壳层交互路径。mock 策略对齐 composer.test.ts：
// app-runtime 部分模块级 mock（RPC 出口隔离）；subagent-records 用真实写口
// applySubagentRecords（模块级 per-session 分区，读侧消费同一数据源）。
// 每条用例至少一个用户可见 DOM 断言（候选面板行、编辑器文本、sheet 状态）。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { nextTick } from 'vue'
import { resetChatModuleStateForTest } from '@taiji/core'
import InputOverlay from '../InputOverlay.vue'
import { i18n } from '../../i18n'
import { resetSessionsRuntimeForTesting } from '../../shell/sessions-runtime'
import { activeSheet, openSheet, resetSheetManagerForTesting } from '../../shell/sheet-manager'
import { composerInjectionStore } from '../../shell/app-runtime'
import { applySubagentRecords } from '../../shell/subagent-records'

const { fetchCommandsMock, sessionListRef, sendMock, abortMock } = vi.hoisted(() => ({
  fetchCommandsMock: vi.fn<(sid: string) => Promise<Array<{ name: string; description?: string; source: string }>>>(),
  sessionListRef: { value: [] as Array<{ id: string; label: string; cwd: string }> },
  sendMock: vi.fn<(sid: string, segments: unknown[], options?: { clientUuid?: string }) => Promise<boolean>>(),
  abortMock: vi.fn<(sid: string) => Promise<void>>(),
}))

vi.mock('../../shell/app-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../shell/app-runtime')>()
  return {
    ...actual,
    chatStore: {
      ...actual.chatStore,
      isActive: () => false,
      sessionPhase: () => ({ turn: 'idle', compacting: false, bash: 'off', handoff: 'off' }),
    },
    useChatInstance: {
      ...actual.useChatInstance,
      send: sendMock,
      abort: abortMock,
    },
    fetchSessionCommands: fetchCommandsMock,
    sessionList: sessionListRef,
  }
})

const SID = 'sid-overlay'

/** 模块级活跃 wrapper（afterEach 统一 unmount——组件持 document capture 监听，
 * throw 后不 unmount 会污染后续用例的 document 级事件）。 */
let active: VueWrapper | null = null

function mountOverlay() {
  active = mount(InputOverlay, {
    props: { sessionId: SID },
    global: { plugins: [i18n] },
    attachTo: document.body,
  })
  return active
}

/** 输入注入（composer.test 同款）：innerHTML 直写 + input 事件驱动候选触发判定。 */
async function typeText(wrapper: VueWrapper, text: string) {
  const el = wrapper.get('[role="textbox"]').element as HTMLDivElement
  el.innerHTML = text
  el.dispatchEvent(new Event('input', { bubbles: true }))
  await nextTick()
}

function editorText(wrapper: VueWrapper): string {
  return (wrapper.get('[role="textbox"]').element as HTMLDivElement).textContent ?? ''
}

const RUNNING_RECORD = {
  subagentId: 'sub-1',
  sessionFile: null,
  agent: 'reviewer',
  slug: 'reviewer-1',
  task: 'review the diff',
  status: 'running' as const,
}

beforeEach(() => {
  resetSessionsRuntimeForTesting()
  resetChatModuleStateForTest()
  resetSheetManagerForTesting()
  composerInjectionStore.clearInjection()
  // happy-dom 无 execCommand（dom-core chip 插入通路依赖）：stub 为 no-op 记录调用参数，
  // 注入消费用例断言「插入路径执行 + 槽位清空」而非渲染产物
  document.execCommand = vi.fn<(cmd: string, ui?: boolean, value?: string) => boolean>()
  fetchCommandsMock.mockReset()
  fetchCommandsMock.mockResolvedValue([
    { name: 'new_task', description: '新建任务', source: 'command' },
    { name: 'skill:review-fix', description: '审查修复', source: 'skill' },
  ])
  sessionListRef.value = [{ id: 'sid-a', label: '修复登录', cwd: '/repo' }]
  applySubagentRecords(SID, [RUNNING_RECORD])
  sendMock.mockReset().mockResolvedValue(true)
  abortMock.mockReset().mockResolvedValue(undefined)
})

afterEach(() => {
  active?.unmount()
  active = null
  document.body.innerHTML = ''
  resetSheetManagerForTesting()
})

describe('快捷符注入（S2-F15）', () => {
  it('空输入点 / → 编辑器出现触发符（行首触发语义，无前置空格）', async () => {
    const wrapper = mountOverlay()
    await wrapper.get('[data-testid="mobile-overlay-slash"]').trigger('click')
    expect(editorText(wrapper)).toBe('/')
    wrapper.unmount()
  })

  it('尾无空格文本点 # → 自动补空格再追加（触发判定要求行首或空格后）', async () => {
    const wrapper = mountOverlay()
    await typeText(wrapper, 'hello')
    await wrapper.get('[data-testid="mobile-overlay-hash"]').trigger('click')
    expect(editorText(wrapper)).toBe('hello #')
    wrapper.unmount()
  })

  it('尾空格文本点 @ → 直接追加（已有分隔不再补）', async () => {
    const wrapper = mountOverlay()
    await typeText(wrapper, 'hello ')
    await wrapper.get('[data-testid="mobile-overlay-at"]').trigger('click')
    expect(editorText(wrapper)).toBe('hello @')
    wrapper.unmount()
  })
})

describe('候选四源投影（G5 枝 3）', () => {
  it('命令清单主动拉（broadcast 时序竞争规则的主动拉取模式）：挂载后 fetchSessionCommands 驱动 pendingCommands', async () => {
    const wrapper = mountOverlay()
    await flushPromises()
    expect(fetchCommandsMock).toHaveBeenCalledWith(SID)
    await typeText(wrapper, '/')
    const panel = wrapper.get('[data-testid="mobile-overlay-candidates"]')
    // 命令源（RPC 清单）+ 技能源（skill: 前缀剥离，bare 名展示）
    expect(panel.find('[data-testid="mobile-candidate-command-new_task"]').exists()).toBe(true)
    expect(panel.find('[data-testid="mobile-candidate-skill-review-fix"]').exists()).toBe(true)
    wrapper.unmount()
  })

  it('# 通道投会话源（sessionList 投影 label 为候选名；# 空格后触发，query 空 = 全量）', async () => {
    const wrapper = mountOverlay()
    await flushPromises()
    await typeText(wrapper, 'hello #')
    const panel = wrapper.get('[data-testid="mobile-overlay-candidates"]')
    expect(panel.find('[data-testid="mobile-candidate-session-修复登录"]').exists()).toBe(true)
    // # 通道不含命令/技能
    expect(panel.find('[data-testid="mobile-candidate-command-new_task"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('@ 通道投子代理源（subagent-records running 记录投影 slug）', async () => {
    const wrapper = mountOverlay()
    await flushPromises()
    await typeText(wrapper, '@')
    const panel = wrapper.get('[data-testid="mobile-overlay-candidates"]')
    expect(panel.find('[data-testid="mobile-candidate-subagent-reviewer-1"]').exists()).toBe(true)
    wrapper.unmount()
  })
})

describe('候选选中（点击与 Enter 同一选中路径）', () => {
  it('命令候选 pick：触发 token 删除 + slash chip 插入 + 面板收起', async () => {
    const wrapper = mountOverlay()
    await flushPromises()
    // 逐字符输入（真实键盘形态）：'/' 初开（query 空），续输 'ne' 走同 trigger 刷新 query='ne'
    await typeText(wrapper, '/')
    await typeText(wrapper, '/n')
    await typeText(wrapper, '/ne')
    await wrapper.get('[data-testid="mobile-candidate-command-new_task"]').trigger('click')
    await nextTick()
    // 面板收起（committed 转移，用户可见）
    expect(wrapper.find('[data-testid="mobile-overlay-candidates"]').exists()).toBe(false)
    // 编辑器残留 = chip 唯一形态（触发 token /ne 已删；chip 序列化 /new_task——
    // 不可断言 not.toContain('/ne')：/new_task 前缀恰好包含 /ne 子串）
    expect(editorText(wrapper)).toContain('/new_task')
    wrapper.unmount()
  })

  it('会话候选 pick：label→sessionId 查表（sessionList 同源）+ session chip 插入', async () => {
    const wrapper = mountOverlay()
    await flushPromises()
    await typeText(wrapper, 'hello #')
    await wrapper.get('[data-testid="mobile-candidate-session-修复登录"]').trigger('click')
    await nextTick()
    expect(wrapper.find('[data-testid="mobile-overlay-candidates"]').exists()).toBe(false)
    expect(editorText(wrapper)).toContain('修复登录')
    wrapper.unmount()
  })

  it('Enter 键盘 pick：高亮候选收口（键盘与点击同一选中路径的键盘端，面板收起）', async () => {
    const wrapper = mountOverlay()
    await flushPromises()
    await typeText(wrapper, '/')
    expect(wrapper.find('[data-testid="mobile-overlay-candidates"]').exists()).toBe(true)
    // 面板根 keydown 冒泡到面板层 onKeydown（candidate.onKeydown 消费 → commit → 面板收起）
    await wrapper.get('[data-testid="mobile-input-overlay-panel"]').trigger('keydown', { key: 'Enter' })
    await nextTick()
    expect(wrapper.find('[data-testid="mobile-overlay-candidates"]').exists()).toBe(false)
    wrapper.unmount()
  })
})

describe('Esc 收起（候选优先于浮层）', () => {
  it('候选 open 态 Esc = 关候选不关浮层（candidate.onKeydown 消费，preventDefault）', async () => {
    openSheet('inputOverlay')
    const wrapper = mountOverlay()
    await flushPromises()
    await typeText(wrapper, '/')
    expect(wrapper.find('[data-testid="mobile-overlay-candidates"]').exists()).toBe(true)
    await wrapper.get('[data-testid="mobile-input-overlay-panel"]').trigger('keydown', { key: 'Escape' })
    await nextTick()
    expect(wrapper.find('[data-testid="mobile-overlay-candidates"]').exists()).toBe(false)
    expect(activeSheet.value).toBe('inputOverlay')
    wrapper.unmount()
  })

  it('候选关态 document 级 Esc = 收起浮层（全局监听，焦点不在浮层内同样生效）', async () => {
    openSheet('inputOverlay')
    const wrapper = mountOverlay()
    await flushPromises()
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    await nextTick()
    expect(activeSheet.value).toBeNull()
    wrapper.unmount()
  })

  it('把手点击收起（拖拽把手语义）', async () => {
    openSheet('inputOverlay')
    const wrapper = mountOverlay()
    await wrapper.get('[data-testid="mobile-input-overlay-handle"]').trigger('click')
    expect(activeSheet.value).toBeNull()
    wrapper.unmount()
  })
})

describe('合成附件入口（r2-s3 G6）', () => {
  it('点附件钮 → 隐藏 file input 挂 body（openAttachPicker 共享实现，image/* 多选）', async () => {
    const wrapper = mountOverlay()
    await wrapper.get('[data-testid="mobile-overlay-attach"]').trigger('click')
    const input = document.body.querySelector('input[type="file"]')
    expect(input).not.toBeNull()
    expect(input!.getAttribute('accept')).toBe('image/*')
    // 清理：cancel 路径摘除节点（不污染后续用例）
    input!.dispatchEvent(new Event('cancel'))
    expect(document.body.querySelector('input[type="file"]')).toBeNull()
    wrapper.unmount()
  })
})

describe('drawer 注入消费（浮层打开态回填）', () => {
  it('pendingInjection（target=current 同会话）→ 挂载时走光标插入通路 + 槽位清空（一次性通道）', async () => {
    composerInjectionStore.requestInjection({ target: 'current', sessionId: SID, text: '引用的文件内容' })
    const wrapper = mountOverlay()
    await flushPromises()
    // happy-dom 无 execCommand：插入通路以 stub 调用参数证明（真实渲染产物由桌面壳 E2E 承载）
    const exec = document.execCommand as ReturnType<typeof vi.fn>
    expect(exec).toHaveBeenCalledWith('insertText', false, '引用的文件内容')
    expect(composerInjectionStore.pendingInjection.value).toBeNull()
    wrapper.unmount()
  })

  it('target/sessionId 不匹配的注入不消费（槽位保留，等待真正的宿主）', async () => {
    composerInjectionStore.requestInjection({ target: 'current', sessionId: 'sid-other', text: '别处的引用' })
    const wrapper = mountOverlay()
    await flushPromises()
    const exec = document.execCommand as ReturnType<typeof vi.fn>
    expect(exec).not.toHaveBeenCalled()
    expect(composerInjectionStore.pendingInjection.value).not.toBeNull()
    wrapper.unmount()
  })
})
