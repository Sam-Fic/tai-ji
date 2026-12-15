// ConnectScreen failed 分支单测（F 连接失败恢复）：重试按钮渲染/点击 + 提示行按关闭码分流。
//
// 装配形态：真实 connection-view 模块（watch / 快照 / computed 全真实），@taiji/core 联合
// mock（连接编排出口可观测；WS 关闭码常量走 actual）。failed 视图驱动 = shellConnectionState
// 直置（渲染形态断言，同 mobile-shell.spec BM5 操纵形态）+ coreState → failed 走真实 watch
// （分流断言）。
//
// 已知坑：Vue invoker 防重放守卫（runtime-dom createInvoker 读事件 _vts 毫秒）——mount 与
// dispatch 同毫秒时 click 会被静默丢弃，预置 e._vts = Date.now() + 1 绕开（见
// features/__tests__/form-sheet.test.ts 同款处理）。
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils'
import { nextTick, ref } from 'vue'
import type { ConnectionCredentialController } from '../../platform/connection-profile'
import type { ConnectionState, UseChatDeps } from '@taiji/core'
import ConnectScreen from '../../screens/ConnectScreen.vue'
import { i18n } from '../../i18n'
import { retryInFlight, shellConnectionState } from '../../shell/connection-view'

const { mockGetState, mockDisconnect, mockInitConnection, mockResetSuppression, mockOnGoingAway, mockGetLastCloseCode } =
  vi.hoisted(() => ({
    mockGetState: vi.fn(),
    mockDisconnect: vi.fn(),
    mockInitConnection: vi.fn(),
    mockResetSuppression: vi.fn(),
    mockOnGoingAway: vi.fn(),
    mockGetLastCloseCode: vi.fn((): number | null => null),
  }))

vi.mock('@taiji/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@taiji/core')>()
  return {
    ...actual,
    getState: mockGetState,
    disconnect: mockDisconnect,
    initConnection: mockInitConnection,
    resetAuthRejectionSuppression: mockResetSuppression,
    onGoingAway: mockOnGoingAway,
    getLastCloseCode: mockGetLastCloseCode,
    // ConnectScreen 链路不触达会话流工厂（connection-view 不消费）；占位保 import 面完整
    createSessionFlow: vi.fn(),
    createUseChat: (deps: UseChatDeps) => ({ ...actual.createUseChat(deps) }),
  }
})

import { failedHintI18nKey, setupConnectionView } from '../../shell/connection-view'

const coreState = ref<ConnectionState>('disconnected')
mockGetState.mockImplementation(() => coreState)

const controller = {
  handleAuthSuccess: vi.fn(),
  handleAuthFailure: vi.fn(),
  adoptManualToken: vi.fn(),
} satisfies ConnectionCredentialController
setupConnectionView(controller)

let wrapper: VueWrapper | null = null

function mountScreen(): VueWrapper {
  return mount(ConnectScreen, { global: { plugins: [i18n] } })
}

/** 预置 _vts 的 click（绕开 Vue invoker 同毫秒守卫，见文件头注） */
function clickWithVts(el: Element): void {
  const e = new MouseEvent('click', { bubbles: true }) as MouseEvent & { _vts?: number }
  e._vts = Date.now() + 1
  el.dispatchEvent(e)
}

describe('ConnectScreen failed 分支（shell-failed-retry + 提示行分流）', () => {
  beforeEach(() => {
    shellConnectionState.value = 'connecting'
    retryInFlight.value = false
    coreState.value = 'disconnected'
    mockGetLastCloseCode.mockReturnValue(null)
    mockResetSuppression.mockClear()
    mockDisconnect.mockClear()
    mockInitConnection.mockReset()
    mockInitConnection.mockResolvedValue(undefined)
  })

  afterEach(() => {
    wrapper?.unmount()
    wrapper = null
    shellConnectionState.value = 'connecting'
    coreState.value = 'disconnected'
  })

  it('failed 渲染：标题 + 提示行（通用文案缺省）+ 重试按钮在场且可点', () => {
    shellConnectionState.value = 'failed'
    wrapper = mountScreen()

    expect(wrapper.find('[data-testid="shell-failed-screen"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="shell-failed"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="shell-failed-hint"]').exists()).toBe(true)
    const retry = wrapper.find('[data-testid="shell-failed-retry"]')
    expect(retry.exists()).toBe(true)
    expect(retry.attributes('disabled')).toBeUndefined()
    // 提示行缺省 = 通用指引（无关闭码快照）
    expect(wrapper.find('[data-testid="shell-failed-hint"]').text()).toBe(
      i18n.global.t('mobile.connectionFailedHint'),
    )
    expect(retry.text()).toBe(i18n.global.t('mobile.retryConnection'))
  })

  it('点击重试：走 retryConnection 编排（复位抑制位 → disconnect → initConnection），编排中按钮禁用防连点', async () => {
    shellConnectionState.value = 'failed'
    wrapper = mountScreen()

    let resolveInit!: () => void
    mockInitConnection.mockImplementation(
      () => new Promise<void>((resolve) => {
        resolveInit = resolve
      }),
    )

    clickWithVts(wrapper.find('[data-testid="shell-failed-retry"]').element)
    // 编排提交中：in-flight 标志置位 + 编排三步已按序发出 + 按钮禁用
    expect(mockResetSuppression).toHaveBeenCalledTimes(1)
    expect(mockDisconnect).toHaveBeenCalledTimes(1)
    expect(mockInitConnection).toHaveBeenCalledTimes(1)
    expect(retryInFlight.value).toBe(true)
    await nextTick()
    expect(wrapper.find('[data-testid="shell-failed-retry"]').attributes('disabled')).toBeDefined()

    // 连点被防抖（in-flight no-op）：第二次点击不触发第二轮编排
    clickWithVts(wrapper.find('[data-testid="shell-failed-retry"]').element)
    expect(mockInitConnection).toHaveBeenCalledTimes(1)

    resolveInit()
    // finally（retryInFlight 复位）与响应式 flush 都在微任务队列，flushPromises 排空后再断言
    await flushPromises()
    await nextTick()
    expect(retryInFlight.value).toBe(false)
    expect(wrapper.find('[data-testid="shell-failed-retry"]').attributes('disabled')).toBeUndefined()
  })

  it('提示行分流渲染：1001 关闭码 → restarting 文案（failed 迁移沿快照 → DOM）', async () => {
    mockGetLastCloseCode.mockReturnValue(1001)
    wrapper = mountScreen()
    coreState.value = 'failed'
    await nextTick()
    expect(shellConnectionState.value).toBe('failed')
    expect(failedHintI18nKey.value).toBe('mobile.failedRestarting')
    expect(wrapper.find('[data-testid="shell-failed-hint"]').text()).toBe(
      i18n.global.t('mobile.failedRestarting'),
    )
  })
})
