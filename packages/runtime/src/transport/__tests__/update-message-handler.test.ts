/**
 * UpdateMessageHandler 单测（默认档纯 mock：mock orchestrator + stub messaging，零真实
 * WS、零真实磁盘、零真实墙钟等待——docs/TEST-STRATEGY.md mock 层判据）。
 *
 * 覆盖（C-B1-1 RPC 分发正反 + 统一升级域 l2-update-rpc 门面契约）：
 * - update.status：getSnapshot 直读回 reply
 * - update.check：成功回 error:null 快照；失败回 error envelope（errorCode 透传）
 * - update.download：受理即返（accepted 凭据先于下载完成回执；受理预检挡住无目标/忙态，
 *   零凭据发放）；受理后失败经 error envelope 补达发起连接
 * - update.install：受理即返（同上）；同步拒绝（B1 通道不可用等）经 catch 补达
 * - 未 attach（facility null）：四类请求各回 UPDATE_UNWIRED 可操作错误，不落 unknown_type
 * - 未知 update 方法名：分发表内不认领即静默返回，不抛不崩
 */
import { describe, expect, it, vi } from 'vitest'
import type { WebSocket as WsType } from 'ws'
import type { ClientMessage, ServerMessage, UpdateStatusSnapshot } from '@taiji/shared'
import { UpdateMessageHandler } from '../update-message-handler.js'
import type { InstallSettlement, UpdateOrchestratorApi } from '../../services/update/orchestrator.js'

const TEST_WS = {} as never

const RELEASE = {
  version: '2.0.0',
  tagName: 'v2.0.0',
  releaseNotes: '',
  publishedAt: '2026-01-01T00:00:00Z',
  htmlUrl: 'https://example.test/release',
  assets: {},
}

function snapshotOf(phase: UpdateStatusSnapshot['phase'], overrides: Partial<UpdateStatusSnapshot> = {}): UpdateStatusSnapshot {
  const base = {
    currentVersion: '1.0.0',
    latestRelease: RELEASE,
    preloadedVersion: null,
    rateLimited: false,
  }
  if (phase === 'downloading') {
    return { ...base, phase, progress: { percent: 10 }, error: null, ...overrides } as UpdateStatusSnapshot
  }
  if (phase === 'error') {
    return { ...base, latestRelease: null, phase, error: { message: 'boom' }, ...overrides } as UpdateStatusSnapshot
  }
  return { ...base, phase, error: null, ...overrides } as UpdateStatusSnapshot
}

function makeEnv(snapshot: UpdateStatusSnapshot, overrides: Partial<UpdateOrchestratorApi> = {}) {
  const replies: ServerMessage[] = []
  const errors: Array<{ code: string; message: string; id: string | undefined }> = []
  const ctx = {
    send: vi.fn(),
    sendError: vi.fn((_ws: unknown, code: string, message: string, id?: string) => {
      errors.push({ code, message, id })
    }),
    reply: vi.fn((_ws: unknown, id: string | undefined, type: ServerMessage['type'], payload: unknown) => {
      replies.push({ type, id, payload } as unknown as ServerMessage)
    }),
  }
  const orchestrator = {
    getSnapshot: vi.fn(() => snapshot),
    refreshFromDisk: vi.fn(async () => {}),
    checkOutcome: vi.fn(async () => ({ latestRelease: snapshot.latestRelease, rateLimited: false })),
    check: vi.fn(async () => ({ latestRelease: snapshot.latestRelease, rateLimited: false })),
    download: vi.fn(async () => {}),
    silentDownload: vi.fn(async () => {}),
    install: vi.fn(async () => ({ kind: 'receipt', outcome: 'success', resultRef: null })),
    ...overrides,
  }
  const handler = new UpdateMessageHandler(ctx as never)
  handler.attachOrchestrator(orchestrator as UpdateOrchestratorApi)
  return { handler, ctx, replies, errors, orchestrator: orchestrator as UpdateOrchestratorApi }
}

function msgOf(type: ClientMessage['type'], id = 'm1'): ClientMessage {
  return { type, id, payload: {} } as unknown as ClientMessage
}

describe('UpdateMessageHandler 分发（统一升级域 l2 RPC 门面）', () => {
  it('update.status 直读快照回 reply', async () => {
    const snap = snapshotOf('idle')
    const { handler, ctx, replies, orchestrator } = makeEnv(snap)
    await handler.handleUpdateMessage(msgOf('update.status'), TEST_WS)
    expect(orchestrator.getSnapshot).toHaveBeenCalledTimes(1)
    expect(ctx.reply).toHaveBeenCalledTimes(1)
    expect(replies).toHaveLength(1)
    expect(replies[0]).toMatchObject({ type: 'update.status', id: 'm1', payload: snap })
  })

  it('update.check 成功：check 调用后回当前快照', async () => {
    const snap = snapshotOf('available')
    const { handler, replies, errors, orchestrator } = makeEnv(snap)
    await handler.handleUpdateMessage(msgOf('update.check'), TEST_WS)
    expect(orchestrator.check).toHaveBeenCalledTimes(1)
    expect(errors).toHaveLength(0)
    expect(replies).toHaveLength(1)
    expect(replies[0]).toMatchObject({ type: 'update.check', id: 'm1', payload: snap })
  })

  it('update.check 失败：error envelope 透传 errorCode，零 reply', async () => {
    const busy = Object.assign(new Error('update check not allowed from phase downloading'), { errorCode: 'UPDATE_CHECK_BUSY' })
    const { handler, replies, errors, orchestrator } = makeEnv(snapshotOf('idle'), {
      check: vi.fn(async () => {
        throw busy
      }),
    })
    await handler.handleUpdateMessage(msgOf('update.check'), TEST_WS)
    expect(orchestrator.check).toHaveBeenCalledTimes(1)
    expect(replies).toHaveLength(0)
    expect(errors).toEqual([{ code: 'UPDATE_CHECK_BUSY', message: 'update check not allowed from phase downloading', id: 'm1' }])
  })

  it('update.check payload force 透传 orchestrator.check', async () => {
    const { handler, orchestrator } = makeEnv(snapshotOf('idle'))
    await handler.handleUpdateMessage({ type: 'update.check', id: 'm1', payload: { force: true } } as unknown as ClientMessage, TEST_WS)
    expect(orchestrator.check).toHaveBeenCalledWith({ force: true })
  })

  it('update.check 乱形态 payload force 按缺省处理', async () => {
    const { handler, orchestrator } = makeEnv(snapshotOf('idle'))
    await handler.handleUpdateMessage({ type: 'update.check', id: 'm1', payload: { force: 'yes' } } as unknown as ClientMessage, TEST_WS)
    expect(orchestrator.check).toHaveBeenCalledWith(undefined)
  })

  it('update.download 受理即返：accepted 凭据先于下载完成，version 取快照目标', async () => {
    const snap = snapshotOf('available')
    let resolveDownload: () => void = () => {}
    const { handler, replies, errors, orchestrator } = makeEnv(snap, {
      download: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            resolveDownload = resolve
          }),
      ),
    })
    await handler.handleUpdateMessage(msgOf('update.download'), TEST_WS)
    expect(orchestrator.download).toHaveBeenCalledTimes(1)
    expect(errors).toHaveLength(0)
    expect(replies).toEqual([{ type: 'update.download', id: 'm1', payload: { accepted: true, version: '2.0.0' } }])
    resolveDownload()
    await new Promise((r) => setTimeout(r, 0))
    expect(replies).toHaveLength(1)
    expect(errors).toHaveLength(0)
  })

  it('update.download 无已检查 release：UPDATE_CHECK_REQUIRED envelope，零凭据零调用', async () => {
    const snap = snapshotOf('idle', { latestRelease: null })
    const { handler, replies, errors, orchestrator } = makeEnv(snap)
    await handler.handleUpdateMessage(msgOf('update.download'), TEST_WS)
    expect(orchestrator.download).not.toHaveBeenCalled()
    expect(replies).toHaveLength(0)
    expect(errors).toEqual([{ code: 'UPDATE_CHECK_REQUIRED', message: 'no checked release available, run update check first', id: 'm1' }])
  })

  it('update.download 忙态（downloading）：转移表拒绝 envelope，零凭据零调用', async () => {
    const snap = snapshotOf('downloading')
    const { handler, replies, errors, orchestrator } = makeEnv(snap)
    await handler.handleUpdateMessage(msgOf('update.download'), TEST_WS)
    expect(orchestrator.download).not.toHaveBeenCalled()
    expect(replies).toHaveLength(0)
    expect(errors).toEqual([{ code: 'UPDATE_DOWNLOAD_BUSY', message: 'download not allowed from phase downloading', id: 'm1' }])
  })

  it('update.download 受理后失败：error envelope 补达发起连接', async () => {
    const snap = snapshotOf('available')
    const { handler, replies, errors } = makeEnv(snap, {
      download: vi.fn(async () => {
        throw Object.assign(new Error('download failed mid-stream'), { errorCode: 'UPDATE_DOWNLOAD_FAILED' })
      }),
    })
    await handler.handleUpdateMessage(msgOf('update.download'), TEST_WS)
    expect(replies).toEqual([{ type: 'update.download', id: 'm1', payload: { accepted: true, version: '2.0.0' } }])
    await new Promise((r) => setTimeout(r, 0))
    expect(errors).toEqual([{ code: 'UPDATE_DOWNLOAD_FAILED', message: 'download failed mid-stream', id: 'm1' }])
  })

  it('update.install 受理即返：accepted 凭据 + install 调用（downloaded 态）', async () => {
    const snap = snapshotOf('downloaded')
    const { handler, replies, errors, orchestrator } = makeEnv(snap)
    await handler.handleUpdateMessage(msgOf('update.install'), TEST_WS)
    expect(orchestrator.install).toHaveBeenCalledTimes(1)
    expect(errors).toHaveLength(0)
    expect(replies).toEqual([{ type: 'update.install', id: 'm1', payload: { accepted: true, version: '2.0.0' } }])
  })

  it('update.install 收终回执广播：receipt success 附 piOnly，受理 reply 不变', async () => {
    const snap = snapshotOf('downloaded')
    const { replies, orchestrator } = makeEnv(snap)
    const broadcasts: unknown[] = []
    ;(orchestrator as unknown as { install: unknown }).install = vi.fn(async () => ({ kind: 'receipt', outcome: 'success', resultRef: null, piOnly: true }))
    const handler = new UpdateMessageHandler({ send: vi.fn(), sendError: vi.fn(), reply: (_ws: unknown, id: string | undefined, type: never, payload: unknown) => { replies.push({ type, id, payload } as never) } } as never)
    handler.attachOrchestrator(orchestrator as UpdateOrchestratorApi, (payload) => broadcasts.push(payload))
    await handler.handleUpdateMessage(msgOf('update.install'), TEST_WS)
    expect(replies).toEqual([{ type: 'update.install', id: 'm1', payload: { accepted: true, version: '2.0.0' } }])
    await new Promise((r) => setTimeout(r, 0))
    expect(broadcasts).toEqual([{ accepted: true, version: '2.0.0', piOnly: true }])
  })

  it('update.install 收终 failure / disconnected：不广播 install 回执（error 帧走 update.error）', async () => {
    const snap = snapshotOf('downloaded')
    const { orchestrator } = makeEnv(snap, {
      install: vi.fn(async (): Promise<InstallSettlement> => ({ kind: 'receipt', outcome: 'failure', error: { message: 'swap failed' } })),
    })
    const broadcasts: unknown[] = []
    const handler = new UpdateMessageHandler({ send: vi.fn(), sendError: vi.fn(), reply: vi.fn() } as never)
    handler.attachOrchestrator(orchestrator as UpdateOrchestratorApi, (payload) => broadcasts.push(payload))
    await handler.handleUpdateMessage(msgOf('update.install'), TEST_WS)
    await new Promise((r) => setTimeout(r, 0))
    expect(broadcasts).toHaveLength(0)
  })

  it('update.install 忙态（idle）：UPDATE_INSTALL_BUSY envelope，零凭据零调用', async () => {
    const snap = snapshotOf('idle')
    const { handler, replies, errors, orchestrator } = makeEnv(snap)
    await handler.handleUpdateMessage(msgOf('update.install'), TEST_WS)
    expect(orchestrator.install).not.toHaveBeenCalled()
    expect(replies).toHaveLength(0)
    expect(errors).toEqual([{ code: 'UPDATE_INSTALL_BUSY', message: 'install not allowed from phase idle', id: 'm1' }])
  })

  it('update.install 同步拒绝（B1 通道不可用）：accepted 后 error envelope 补达', async () => {
    const snap = snapshotOf('downloaded')
    const { handler, replies, errors } = makeEnv(snap, {
      install: vi.fn(async () => {
        throw Object.assign(new Error('B1 IPC channel unavailable (runtime not spawned with ipc stdio)'), {
          errorCode: 'UPDATE_B1_CHANNEL_UNAVAILABLE',
        })
      }),
    })
    await handler.handleUpdateMessage(msgOf('update.install'), TEST_WS)
    expect(replies).toEqual([{ type: 'update.install', id: 'm1', payload: { accepted: true, version: '2.0.0' } }])
    await new Promise((r) => setTimeout(r, 0))
    expect(errors).toEqual([
      { code: 'UPDATE_B1_CHANNEL_UNAVAILABLE', message: 'B1 IPC channel unavailable (runtime not spawned with ipc stdio)', id: 'm1' },
    ])
  })

  it('未 attach orchestrator：四类请求各回 UPDATE_UNWIRED，不落 unknown_type 不崩', async () => {
    const ctx = {
      send: vi.fn(),
      sendError: vi.fn(),
      reply: vi.fn(),
    }
    const handler = new UpdateMessageHandler(ctx as never)
    for (const type of ['update.status', 'update.check', 'update.download', 'update.install'] as const) {
      await handler.handleUpdateMessage(msgOf(type, `id-${type}`), TEST_WS)
    }
    expect(ctx.reply).not.toHaveBeenCalled()
    expect(ctx.sendError).toHaveBeenCalledTimes(4)
    for (const call of ctx.sendError.mock.calls) {
      expect(call[1]).toBe('UPDATE_UNWIRED')
    }
  })

  it('未知 update 方法名：分发表外静默返回，不抛不回帧', async () => {
    const { handler, replies, errors } = makeEnv(snapshotOf('idle'))
    await expect(handler.handleUpdateMessage(msgOf('update.unknown' as ClientMessage['type']), TEST_WS)).resolves.toBeUndefined()
    expect(replies).toHaveLength(0)
    expect(errors).toHaveLength(0)
  })
})
