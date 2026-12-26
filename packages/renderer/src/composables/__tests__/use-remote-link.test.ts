// @vitest-environment node
/**
 * useRemoteLink / remote-link store 单测（desktop-remote-connect M1 renderer 流）。
 *
 * 覆盖：订阅装配（初拉 + 推送写入）、isConnected 派生（connected / reconnecting /
 * 其他相位）、对话框开合与预填派发、connect / hosts CRUD 对 lib/ipc 的透传。
 * 局域网扫描（B 期）：渐进推送逐台追加 / 终态快照整表对账（推送丢失与乱序的收敛点）/
 * done 后迟到推送忽略 / 进行中重复触发本地拒绝 / 通道异常回 idle 不留假进行中。
 * lib/ipc 整体 mock（renderer 唯一 IPC 适配点，单测不进真 preload 链路）。
 *
 * 运行：cd packages/renderer && npx vitest run src/composables/__tests__/use-remote-link.test.ts
 */
import { setActivePinia, createPinia } from 'pinia'
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest'

const ipc = vi.hoisted(() => ({
  rlGetStatus: vi.fn(),
  rlOnStatusUpdated: vi.fn(),
  rlDiscover: vi.fn(),
  rlOnDiscoverResult: vi.fn(),
  rlConnect: vi.fn(),
  rlDisconnect: vi.fn(),
  rlRestartRuntime: vi.fn(),
  rlHostsList: vi.fn(),
  rlHostsSave: vi.fn(),
  rlHostsRemove: vi.fn(),
}))
vi.mock('@/lib/ipc', () => ipc)

import { useRemoteLink } from '@/composables/useRemoteLink'
import type { DiscoveredHost, RemoteHostView, RemoteLinkStatus } from '@taiji/shared'

const IDLE: RemoteLinkStatus = { phase: 'idle' }

function makeHost(overrides: Partial<RemoteHostView> = {}): RemoteHostView {
  return {
    id: 'host-1',
    name: 'mac-mini',
    host: '192.168.1.20',
    port: 8718,
    createdAt: 1700000000000,
    ...overrides,
  }
}

let statusListener: ((s: RemoteLinkStatus) => void) | null = null

beforeEach(() => {
  setActivePinia(createPinia())
  statusListener = null
  for (const fn of Object.values(ipc)) (fn as Mock).mockReset()
  // 默认桩：订阅捕获监听器；初拉返回 idle
  ipc.rlOnStatusUpdated.mockImplementation((cb: (s: RemoteLinkStatus) => void) => {
    statusListener = cb
    return () => {}
  })
  ipc.rlGetStatus.mockResolvedValue(IDLE)
})

describe('订阅装配（ensureSubscribed）', () => {
  it('初拉快照写入 status；重复调用只装一份订阅', async () => {
    ipc.rlGetStatus.mockResolvedValue({ phase: 'connected', target: { host: 'h', port: 1 } })
    const { ensureSubscribed, status } = useRemoteLink()
    ensureSubscribed()
    ensureSubscribed()
    await vi.waitFor(() => {
      expect(status.value.phase).toBe('connected')
    })
    expect(ipc.rlGetStatus).toHaveBeenCalledTimes(1)
    expect(ipc.rlOnStatusUpdated).toHaveBeenCalledTimes(1)
  })

  it('推送更新 status', () => {
    const { ensureSubscribed, status } = useRemoteLink()
    ensureSubscribed()
    statusListener?.({ phase: 'authenticating' })
    expect(status.value.phase).toBe('authenticating')
  })

  it('未订阅（无组件挂载触发装配）时 status 恒初始 idle，不产假状态', () => {
    // 不调 ensureSubscribed：未订阅即从未消费任何快照
    const { status, isConnected } = useRemoteLink()
    expect(status.value).toEqual({ phase: 'idle' })
    expect(isConnected.value).toBe(false)
    expect(ipc.rlOnStatusUpdated).not.toHaveBeenCalled()
  })
})

describe('isConnected 派生', () => {
  it('connected / reconnecting = true，其他相位 = false', () => {
    const { ensureSubscribed, isConnected } = useRemoteLink()
    ensureSubscribed()
    expect(isConnected.value).toBe(false)
    statusListener?.({ phase: 'reconnecting', reconnectAttempt: 2 })
    expect(isConnected.value).toBe(true)
    statusListener?.({ phase: 'connected' })
    expect(isConnected.value).toBe(true)
    statusListener?.({ phase: 'failed', failure: { kind: 'timeout', detail: 'x' } })
    expect(isConnected.value).toBe(false)
  })
})

describe('连接对话框开合与预填', () => {
  it('openConnectDialog 写入 preset 与 open；closeDialog 双清', () => {
    const { openConnectDialog, closeConnectDialog, dialogOpen, dialogPreset } = useRemoteLink()
    const record = makeHost()
    openConnectDialog({ record })
    expect(dialogOpen.value).toBe(true)
    expect(dialogPreset.value?.record?.id).toBe('host-1')
    closeConnectDialog()
    expect(dialogOpen.value).toBe(false)
    expect(dialogPreset.value).toBeNull()
  })
})

describe('动作透传（lib/ipc 单点消费）', () => {
  it('connect 透传 payload 并原样返回回执', async () => {
    ipc.rlConnect.mockResolvedValue({ ok: false, failure: 'auth-rejected', detail: 'bad token' })
    const { connect } = useRemoteLink()
    const payload = { host: '192.168.1.20', port: 8718, token: 'a'.repeat(64) }
    const result = await connect(payload)
    expect(result).toEqual({ ok: false, failure: 'auth-rejected', detail: 'bad token' })
    expect(ipc.rlConnect).toHaveBeenCalledWith(payload)
  })

  it('disconnect / restartRuntime 透传', async () => {
    ipc.rlRestartRuntime.mockResolvedValue({ ok: true })
    const { disconnect, restartRuntime } = useRemoteLink()
    await disconnect()
    expect(ipc.rlDisconnect).toHaveBeenCalledTimes(1)
    expect(await restartRuntime()).toEqual({ ok: true })
  })

  it('hosts CRUD 透传（save 带 id = 编辑；remove 按 id 定位）', async () => {
    ipc.rlHostsList.mockResolvedValue([makeHost()])
    ipc.rlHostsSave.mockResolvedValue(makeHost({ name: 'renamed' }))
    ipc.rlHostsRemove.mockResolvedValue(undefined)
    const { listHosts, saveHost, removeHost } = useRemoteLink()
    expect(await listHosts()).toHaveLength(1)
    await saveHost({ id: 'host-1', name: 'renamed', host: '192.168.1.20', port: 8718 })
    expect(ipc.rlHostsSave).toHaveBeenCalledWith({ id: 'host-1', name: 'renamed', host: '192.168.1.20', port: 8718 })
    await removeHost('host-1')
    expect(ipc.rlHostsRemove).toHaveBeenCalledWith({ id: 'host-1' })
  })
})

describe('局域网扫描 discover（desktop-remote-connect M2 B 期）', () => {
  const HOST_A: DiscoveredHost = { host: '192.168.1.20', port: 3210, hostname: 'self', appVersion: '0.13.12', protocolVersion: 1, isSelf: true }
  const HOST_B: DiscoveredHost = { host: '192.168.1.23', port: 3212, hostname: 'peer', appVersion: '0.13.12', protocolVersion: 1, isSelf: false }

  let discoverListener: ((h: DiscoveredHost) => void) | null = null

  beforeEach(() => {
    discoverListener = null
    ipc.rlOnDiscoverResult.mockImplementation((cb: (h: DiscoveredHost) => void) => {
      discoverListener = cb
      return () => {}
    })
  })

  /** rlDiscover 悬挂桩（模拟扫描在途），返回终态放行句柄 */
  function hangDiscover(): { settle: (r: unknown) => void } {
    const handle = { settle: (_r: unknown): void => {} }
    ipc.rlDiscover.mockImplementation(() => new Promise((resolve) => { handle.settle = resolve }))
    return handle
  }

  it('一次性语义：进行中重复触发被本地拒绝（不并发第二扫描，S3）', async () => {
    const handle = hangDiscover()
    const { discover, discovery, ensureSubscribed } = useRemoteLink()
    ensureSubscribed()
    const first = discover()
    expect(discovery.value.phase).toBe('running')
    const second = await discover()
    expect(second).toEqual({ ok: false, reason: 'in-flight' })
    expect(ipc.rlDiscover).toHaveBeenCalledTimes(1)
    handle.settle({ ok: true, hosts: [], durationMs: 0 })
    await first
    expect(discovery.value.phase).toBe('done')
  })

  it('终态快照对账：整表替换推送累积集；done 后迟到推送忽略（快照权威）', async () => {
    const handle = hangDiscover()
    const { discover, discovery, ensureSubscribed } = useRemoteLink()
    ensureSubscribed()
    const pending = discover()
    expect(discovery.value.phase).toBe('running')
    discoverListener?.(HOST_A)
    expect(discovery.value.hosts).toEqual([HOST_A])
    // 推送乱序重复（A 晚到）：快照对账后不残留
    discoverListener?.(HOST_B)
    handle.settle({ ok: true, hosts: [HOST_B, HOST_A], durationMs: 900 })
    const result = await pending
    expect(result).toEqual({ ok: true, hosts: [HOST_B, HOST_A], durationMs: 900 })
    expect(discovery.value).toEqual({ phase: 'done', hosts: [HOST_B, HOST_A], durationMs: 900 })
    // done 后迟到的推送帧不再追加（无扫描在途）
    discoverListener?.(HOST_A)
    expect(discovery.value.hosts).toEqual([HOST_B, HOST_A])
  })

  it('通道异常：phase 回 idle 不留假进行中，错误上抛由调用方显形', async () => {
    ipc.rlDiscover.mockRejectedValue(new Error('channel broken'))
    const { discover, discovery, ensureSubscribed } = useRemoteLink()
    ensureSubscribed()
    await expect(discover()).rejects.toThrow('channel broken')
    expect(discovery.value.phase).toBe('idle')
    expect(discovery.value.hosts).toEqual([])
    // 恢复后可重新发起
    ipc.rlDiscover.mockResolvedValue({ ok: true, hosts: [], durationMs: 1 })
    await expect(discover()).resolves.toEqual({ ok: true, hosts: [], durationMs: 1 })
    expect(discovery.value.phase).toBe('done')
  })
})
