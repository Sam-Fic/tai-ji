// @vitest-environment node
import type { ConnectionCredentialController } from '../platform/connection-profile';
import type { ConnectionState, UseChatDeps } from '@taiji/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick, ref } from 'vue';
// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。

// ======================================================================
// ← connection-view.test.ts
// ======================================================================

// vi.hoisted：mock 工厂被 hoist 到 import 前，工厂内引用的变量须经 vi.hoisted 创建
const { mockGetState, mockDisconnect, mockInitConnection, mockResetSuppression, mockOnGoingAway, mockGetLastCloseCode } =
  vi.hoisted(() => ({
    mockGetState: vi.fn(),
    mockDisconnect: vi.fn(),
    mockInitConnection: vi.fn(),
    mockResetSuppression: vi.fn(),
    mockOnGoingAway: vi.fn(),
    mockGetLastCloseCode: vi.fn((): number | null => null),
  }))

// 簇内并集 mock（connection-view 连接编排出口 + new-task 创建流出口同表覆写；
// spread actual —— 其余 core 导出保持真实）。
vi.mock('@taiji/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@taiji/core')>()
  return {
    ...actual,
    getState: mockGetState,
    disconnect: mockDisconnect,
    initConnection: mockInitConnection,
    resetAuthRejectionSuppression: mockResetSuppression,
    onGoingAway: mockOnGoingAway,
    // failed 页提示行分流的关闭事实读取面（failed 迁移沿快照消费）
    getLastCloseCode: mockGetLastCloseCode,
    createSessionFlow: mockCreateSessionFlow,
    createUseChat: (deps: UseChatDeps) => ({ ...actual.createUseChat(deps), send: mockSend }),
  }
})

import { connectionBannerI18nKey, failedHintI18nKey, hasConnectedOnce, notifyAuthRejected, notifyTokenInputRequired, retryConnection, retryInFlight, runtimeRestarting, setupConnectionView, shellConnectionState, submitRemoteToken, tokenSubmit, } from '../shell/connection-view';
// 本地可写连接态（readonly 形态差异不影响 watch：两者都按 .value 替换触发）
const coreState = ref<ConnectionState>('disconnected')
mockGetState.mockImplementation(() => coreState)

// satisfies：校验满足 controller 契约的同时保留 vi.fn 的 Mock 类型（断言用 mockClear）
const controller = {
  handleAuthSuccess: vi.fn(),
  handleAuthFailure: vi.fn(),
  adoptManualToken: vi.fn(),
} satisfies ConnectionCredentialController
setupConnectionView(controller)

async function toCoreState(s: ConnectionState): Promise<void> {
  coreState.value = s
  await nextTick()
}

describe('connection-view 转移优先级（三信号不变量）', () => {
  beforeEach(() => {
    shellConnectionState.value = 'connecting'
    hasConnectedOnce.value = false
    tokenSubmit.value = { submitting: false, error: null }
    coreState.value = 'disconnected'
    controller.handleAuthSuccess.mockClear()
  })

  it('connected：切 connected + 置 hasConnectedOnce + 收尾 submitting + 触发凭据处置', async () => {
    tokenSubmit.value = { submitting: true, error: null }
    await toCoreState('connected')
    expect(shellConnectionState.value).toBe('connected')
    expect(hasConnectedOnce.value).toBe(true)
    expect(tokenSubmit.value.submitting).toBe(false)
    expect(controller.handleAuthSuccess).toHaveBeenCalledTimes(1)
  })

  it('token-input 粘滞：中间态（connecting/failed）不覆盖，connected 才切出', async () => {
    notifyTokenInputRequired()
    expect(shellConnectionState.value).toBe('token-input')

    await toCoreState('connecting')
    expect(shellConnectionState.value).toBe('token-input')
    // 粘滞优先级高于 failed：token 输入视图是恢复入口，失败终态的指引不抢走它
    await toCoreState('failed')
    expect(shellConnectionState.value).toBe('token-input')

    await toCoreState('connected')
    expect(shellConnectionState.value).toBe('connected')
  })

  it('failed 终态（非 token-input 前提）：core failed → 视图 failed', async () => {
    await toCoreState('failed')
    expect(shellConnectionState.value).toBe('failed')
  })

  it('hasConnectedOnce 断连不复位：connected 后掉回 connecting，锚点保持（BM5 布局粘滞根）', async () => {
    await toCoreState('connected')
    await toCoreState('connecting')
    expect(shellConnectionState.value).toBe('connecting')
    expect(hasConnectedOnce.value).toBe(true)
  })

  it('onAuthRejected 仅提交中的拒绝写 error=invalid；非提交路径拒绝不误报', () => {
    notifyAuthRejected()
    expect(tokenSubmit.value).toEqual({ submitting: false, error: null })

    tokenSubmit.value = { submitting: true, error: null }
    notifyAuthRejected()
    expect(tokenSubmit.value).toEqual({ submitting: false, error: 'invalid' })
  })
})

describe('D8 重启感知：close 1001 → 重启文案分流（不升级 failed 全屏）', () => {
  // setupConnectionView（文件顶层）注册的 onGoingAway 回调（mock 捕获）——模拟 ws-client
  // onclose 读到 close 1001（runtime 计划内关停）时的信号触发
  function triggerGoingAway(): void {
    expect(mockOnGoingAway).toHaveBeenCalledTimes(1)
    const cb = mockOnGoingAway.mock.calls[0]?.[0]
    expect(typeof cb).toBe('function')
    ;(cb as () => void)()
  }

  beforeEach(() => {
    shellConnectionState.value = 'connecting'
    hasConnectedOnce.value = false
    runtimeRestarting.value = false
    coreState.value = 'disconnected'
  })

  it('close 1001：runtimeRestarting 置位 + 文案切 restarting；重连中间态不升级 failed', async () => {
    // 断线初态：现状文案（reconnecting）
    expect(runtimeRestarting.value).toBe(false)
    expect(connectionBannerI18nKey.value).toBe('mobile.reconnecting')

    triggerGoingAway()
    expect(runtimeRestarting.value).toBe(true)
    expect(connectionBannerI18nKey.value).toBe('mobile.restarting')

    // close 终态（failed）落在重启窗口内：视图分流 failed（断线恢复已无自动重连，
    // failed 全屏即用户手动重试入口），重启文案保持
    await toCoreState('failed')
    expect(shellConnectionState.value).toBe('failed')
    expect(connectionBannerI18nKey.value).toBe('mobile.restarting')
  })

  it('非 1001 断线（onGoingAway 未触发）：文案维持现状 reconnecting 不变', async () => {
    await toCoreState('connected')
    // 网络断（close code 非 1001，无 goingAway 信号）→ failed 终态
    await toCoreState('failed')
    expect(runtimeRestarting.value).toBe(false)
    expect(shellConnectionState.value).toBe('failed')
    expect(connectionBannerI18nKey.value).toBe('mobile.reconnecting')
  })

  it('重启完成重连成功（connected）：runtimeRestarting 复位，文案回现状', async () => {
    triggerGoingAway()
    expect(connectionBannerI18nKey.value).toBe('mobile.restarting')

    await toCoreState('connected')
    expect(runtimeRestarting.value).toBe(false)
    expect(connectionBannerI18nKey.value).toBe('mobile.reconnecting')
  })
})

describe('submitRemoteToken 提交编排（TokenInputView 提交路径，含 catch 失败分支）', () => {
  beforeEach(() => {
    tokenSubmit.value = { submitting: false, error: null }
    controller.adoptManualToken.mockClear()
    mockResetSuppression.mockClear()
    mockDisconnect.mockClear()
    mockInitConnection.mockReset()
    mockInitConnection.mockResolvedValue(undefined)
  })

  it('提交通道抛错：error=failed 且 submitting 复位（TokenInputView 可见错误态）；编排各步仍按序执行', async () => {
    mockInitConnection.mockRejectedValueOnce(new Error('connect refused'))

    await submitRemoteToken('tok-retry')

    expect(tokenSubmit.value).toEqual({ submitting: false, error: 'failed' })
    // catch 不跳过前置编排步骤：采纳凭据 → 解除抑制位 → 清残态 → 重连
    expect(controller.adoptManualToken).toHaveBeenCalledWith('tok-retry')
    expect(mockResetSuppression).toHaveBeenCalledTimes(1)
    expect(mockDisconnect).toHaveBeenCalledTimes(1)
    expect(mockInitConnection).toHaveBeenCalledTimes(1)
  })

  it('失败后可重试：再次提交走成功路径，submitting 置位且 error 清空（收尾留给 auth 结果）', async () => {
    mockInitConnection.mockRejectedValueOnce(new Error('connect refused'))
    await submitRemoteToken('tok-retry')
    expect(tokenSubmit.value.error).toBe('failed')

    await submitRemoteToken('tok-retry')
    // 编排提交成功 ≠ 提交中收尾：auth 结果（connected / 拒绝）异步落地时才收尾
    expect(tokenSubmit.value).toEqual({ submitting: true, error: null })
  })
})

describe('retryConnection 编排（shell-failed-retry 与 submitRemoteToken 共用骨架）', () => {
  beforeEach(() => {
    retryInFlight.value = false
    mockResetSuppression.mockClear()
    mockDisconnect.mockClear()
    mockInitConnection.mockReset()
    mockInitConnection.mockResolvedValue(undefined)
  })

  it('编排序：抑制位复位 → disconnect → initConnection；完成归位 retryInFlight=false', async () => {
    const order: string[] = []
    mockResetSuppression.mockImplementation(() => {
      order.push('reset')
    })
    mockDisconnect.mockImplementation(() => {
      order.push('disconnect')
    })
    mockInitConnection.mockImplementation(async () => {
      order.push('init')
    })

    await retryConnection()

    expect(order).toEqual(['reset', 'disconnect', 'init'])
    expect(retryInFlight.value).toBe(false)
  })

  it('防连点：编排进行中（initConnection 未决）重复调用 no-op，initConnection 只调一次', async () => {
    let resolveInit!: () => void
    mockInitConnection.mockImplementation(
      () => new Promise<void>((resolve) => {
        resolveInit = resolve
      }),
    )

    const first = retryConnection()
    expect(retryInFlight.value).toBe(true)
    await retryConnection() // in-flight → no-op

    resolveInit()
    await first
    expect(mockInitConnection).toHaveBeenCalledTimes(1)
    expect(retryInFlight.value).toBe(false)
  })

  it('initConnection 抛错：向调用方传播（token 路径转 error / 按钮路径 catch），retryInFlight 复位', async () => {
    mockInitConnection.mockRejectedValueOnce(new Error('resolve failed'))
    await expect(retryConnection()).rejects.toThrow('resolve failed')
    expect(retryInFlight.value).toBe(false)
  })
})

describe('failed 页提示行分流（failedHintI18nKey，close code 迁移沿快照）', () => {
  beforeEach(() => {
    coreState.value = 'disconnected'
    mockGetLastCloseCode.mockReset()
    mockGetLastCloseCode.mockReturnValue(null)
  })

  it('无关闭事实（网络断 1006 / mock 桩无事件）：failed → 通用指引文案', async () => {
    await toCoreState('failed')
    expect(failedHintI18nKey.value).toBe('mobile.connectionFailedHint')
  })

  it('1001（计划内关停）→ restarting 语义文案；connected 归位后再 failed 重新快照', async () => {
    mockGetLastCloseCode.mockReturnValue(1001)
    await toCoreState('failed')
    expect(failedHintI18nKey.value).toBe('mobile.failedRestarting')

    // connected 收尾清快照；再次 failed 时按当时模块事实重新快照（生产侧 connect 已清零，
    // mock 保持 1001 模拟「又一次 1001 关闭」）
    await toCoreState('connected')
    mockGetLastCloseCode.mockReturnValue(null)
    await toCoreState('failed')
    expect(failedHintI18nKey.value).toBe('mobile.connectionFailedHint')
  })

  it('1008（策略性关闭：主机关闭远程访问 / 凭据失效）→ 专用文案', async () => {
    mockGetLastCloseCode.mockReturnValue(1008)
    await toCoreState('failed')
    expect(failedHintI18nKey.value).toBe('mobile.failedHostClosed')
  })
})

// ======================================================================
// ← mobile-new-task.spec.ts

// vi.hoisted：mock 工厂被 hoist 到 import 前，工厂内引用的变量须经 vi.hoisted 创建
const { mockCreateSessionFlow, mockSend } = vi.hoisted(() => ({
  mockCreateSessionFlow: vi.fn(),
  mockSend: vi.fn<(sid: string, segments: unknown[]) => Promise<void>>(),
}))

// createSessionFlow 整体替换（隔离 WS）；createUseChat 包真实工厂只换 send：
// app-runtime 的 createMobileTask 编排（创建 → 激活 → 自动发首条消息）保持全真实，
// 仅发送出口可观测（编排落在 app-runtime 生产代码，mock 组件层会变成断言 mock 自身）
// @taiji/core 并集 mock 见簇首（connection-view 节顶部）：本节覆盖项已并入同一工厂。


