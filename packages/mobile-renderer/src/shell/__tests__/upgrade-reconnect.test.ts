import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { nextTick, ref } from 'vue'
import type { ConnectionState } from '@taiji/core'
import {
  RECONNECT_BASE_DELAY_MS,
  RECONNECT_MAX_DELAY_MS,
  armUpgradeInFlight,
  disarmUpgradeInFlight,
  reconnectAttempts,
  resetUpgradeReconnectForTest,
  setupUpgradeReconnect,
  upgradeInFlight,
} from '../upgrade-reconnect'

const { mockGetState } = vi.hoisted(() => ({
  mockGetState: vi.fn(),
}))

vi.mock('@taiji/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@taiji/core')>()
  return {
    ...actual,
    getState: mockGetState,
  }
})

const coreState = ref<ConnectionState>('connected')
mockGetState.mockImplementation(() => coreState)

const retryConnection = vi.fn(async () => {})

setupUpgradeReconnect({ retryConnection })

async function toCoreState(s: ConnectionState): Promise<void> {
  coreState.value = s
  await nextTick()
  await nextTick()
}

describe('upgrade-reconnect 退避重连循环', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    resetUpgradeReconnectForTest({ retryConnection })
    coreState.value = 'connected'
    retryConnection.mockClear()
  })

  afterEach(() => {
    disarmUpgradeInFlight()
    vi.useRealTimers()
  })

  it('改位在场断线进循环：间隔按 1s→2s→4s→8s 序列尝试且 8s 封顶持续', async () => {
    armUpgradeInFlight()
    await toCoreState('failed')
    await vi.advanceTimersByTimeAsync(RECONNECT_BASE_DELAY_MS - 1)
    expect(reconnectAttempts.value).toBe(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(reconnectAttempts.value).toBe(1)
    expect(retryConnection).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(1999)
    expect(reconnectAttempts.value).toBe(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(reconnectAttempts.value).toBe(2)

    await vi.advanceTimersByTimeAsync(3999)
    expect(reconnectAttempts.value).toBe(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(reconnectAttempts.value).toBe(3)

    await vi.advanceTimersByTimeAsync(RECONNECT_MAX_DELAY_MS - 1)
    expect(reconnectAttempts.value).toBe(3)
    await vi.advanceTimersByTimeAsync(1)
    expect(reconnectAttempts.value).toBe(4)

    await vi.advanceTimersByTimeAsync(RECONNECT_MAX_DELAY_MS)
    expect(reconnectAttempts.value).toBe(5)
    expect(retryConnection).toHaveBeenCalledTimes(5)
  })

  it('connected 到达清位并停循环（不再发起尝试）', async () => {
    armUpgradeInFlight()
    await toCoreState('failed')
    await vi.advanceTimersByTimeAsync(RECONNECT_BASE_DELAY_MS)
    expect(reconnectAttempts.value).toBe(1)
    await toCoreState('connected')
    expect(upgradeInFlight.value).toBe(false)
    await vi.advanceTimersByTimeAsync(60000)
    expect(reconnectAttempts.value).toBe(1)
    expect(retryConnection).toHaveBeenCalledTimes(1)
  })

  it('改位不在场断线不进循环', async () => {
    expect(upgradeInFlight.value).toBe(false)
    await toCoreState('failed')
    await vi.advanceTimersByTimeAsync(60000)
    expect(reconnectAttempts.value).toBe(0)
    expect(retryConnection).not.toHaveBeenCalled()
  })

  it('离开设置页 disarm 后循环停止', async () => {
    armUpgradeInFlight()
    await toCoreState('failed')
    await vi.advanceTimersByTimeAsync(RECONNECT_BASE_DELAY_MS)
    expect(reconnectAttempts.value).toBe(1)
    disarmUpgradeInFlight()
    await vi.advanceTimersByTimeAsync(60000)
    expect(reconnectAttempts.value).toBe(1)
    expect(retryConnection).toHaveBeenCalledTimes(1)
  })

  it('retryConnection 抛错循环继续下一拍', async () => {
    retryConnection.mockRejectedValueOnce(new Error('orchestration failed'))
    armUpgradeInFlight()
    await toCoreState('failed')
    await vi.advanceTimersByTimeAsync(RECONNECT_BASE_DELAY_MS)
    expect(reconnectAttempts.value).toBe(1)
    await vi.advanceTimersByTimeAsync(2000)
    expect(reconnectAttempts.value).toBe(2)
    expect(retryConnection).toHaveBeenCalledTimes(2)
  })
})
