/**
 * rl:* IPC 注册与 send-decorator 装配单测。
 *
 * 覆盖：registerRemoteLinkHandlers（controller 注入时 7 通道注册 + 校验拒绝 + hosts
 * CRUD 委托；未注入时零注册——存量装配零影响）、attachRuntimePortSnapshotDecorator
 * （local 直通 / remote 装饰 / 非快照载荷不触碰 / 装饰函数按次取用即时生效）。
 *
 * Mock 策略：mock electron（ipcMain.handle 捕获 handler，对齐 remote-access-handlers
 * 测试形态）；数据目录 mkdtemp tmp 自建自删。
 *
 * 运行：cd apps/electron/main && npx vitest run test/remote-link-handlers.test.ts
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// electron mock：ipcMain.handle 捕获 handler（形态对齐 remote-access-handlers.test.ts）
const handlers = new Map<string, (...args: unknown[]) => unknown>()
vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, fn: (...args: unknown[]) => unknown) => {
      handlers.set(channel, fn)
    }),
  },
}))

import {
  RL_GET_STATUS, RL_CONNECT, RL_DISCONNECT, RL_RESTART_RUNTIME,
  RL_HOSTS_LIST, RL_HOSTS_SAVE, RL_HOSTS_REMOVE,
  RUNTIME_PORT, RL_STATUS_UPDATED,
} from '@taiji/shared'
import type { RemoteLinkStatus, RuntimeTargetSnapshot } from '@taiji/shared'
import { registerRemoteLinkHandlers } from '../gateway/remote-link-handlers.js'
import { RemoteLinkController } from '../remote-link/controller.js'
import { RemoteHostStore } from '../remote-link/host-store.js'
import { attachRuntimePortSnapshotDecorator } from '../remote-link/send-decorator.js'
import { fakeSafeStorage } from './fake-remote-runtime.js'

const TOKEN = 'a'.repeat(64)

describe('registerRemoteLinkHandlers', () => {
  let dataDir: string

  beforeEach(() => {
    handlers.clear()
    dataDir = mkdtempSync(join(tmpdir(), 'remote-link-handlers-'))
  })

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  function makeDeps(remoteLink: RemoteLinkController | undefined) {
    return { remoteLink } as unknown as Parameters<typeof registerRemoteLinkHandlers>[0]
  }

  function makeController(): RemoteLinkController {
    return new RemoteLinkController({
      hosts: new RemoteHostStore({ safeStorage: fakeSafeStorage, dataDir }),
      getLocalSnapshot: () => null,
      restartLocalRuntime: async () => {},
      broadcast: () => {},
    })
  }

  it('controller 注入时注册 7 条 rl:* 通道', () => {
    registerRemoteLinkHandlers(makeDeps(makeController()))
    for (const channel of [RL_GET_STATUS, RL_CONNECT, RL_DISCONNECT, RL_RESTART_RUNTIME, RL_HOSTS_LIST, RL_HOSTS_SAVE, RL_HOSTS_REMOVE]) {
      expect(handlers.has(channel)).toBe(true)
    }
  })

  it('controller 未注入时零注册（存量装配零影响）', () => {
    registerRemoteLinkHandlers(makeDeps(undefined))
    expect(handlers.size).toBe(0)
  })

  it('rl:get-status 返回 idle 快照；hosts CRUD 委托 store（View 永不携带 token）', async () => {
    registerRemoteLinkHandlers(makeDeps(makeController()))
    const status = await handlers.get(RL_GET_STATUS)!() as RemoteLinkStatus
    expect(status.phase).toBe('idle')

    const saved = await handlers.get(RL_HOSTS_SAVE)!(null, { name: 'n', host: 'h', port: 5760, token: TOKEN }) as Record<string, unknown>
    expect(saved).toMatchObject({ name: 'n', host: 'h', port: 5760 })
    expect('token' in saved).toBe(false)

    const list = await handlers.get(RL_HOSTS_LIST)!() as Array<Record<string, unknown>>
    expect(list).toHaveLength(1)
    expect('token' in list[0]!).toBe(false)

    await handlers.get(RL_HOSTS_REMOVE)!(null, { id: saved.id })
    expect((await handlers.get(RL_HOSTS_LIST)!()) as unknown[]).toHaveLength(0)
  })

  it('rl:connect 畸形 payload throw（invoke rejection，renderer 编程错误显形）', async () => {
    registerRemoteLinkHandlers(makeDeps(makeController()))
    expect(() => handlers.get(RL_CONNECT)!(null, { host: 'bad host', port: 1 })).toThrow('rl:connect')
    expect(() => handlers.get(RL_CONNECT)!(null, 'connect')).toThrow('rl:connect')
    expect(() => handlers.get(RL_HOSTS_SAVE)!(null, { name: 'n' })).toThrow('rl:hosts:save')
    expect(() => handlers.get(RL_HOSTS_REMOVE)!(null, { id: '' })).toThrow('rl:hosts:remove')
  })

  it('rl:connect 合法直连（无监听端口）→ 结构化 {ok:false}（语义失败不 throw）', async () => {
    registerRemoteLinkHandlers(makeDeps(makeController()))
    const outcome = await handlers.get(RL_CONNECT)!(null, { host: '127.0.0.1', port: 1, token: TOKEN }) as { ok: boolean; failure?: string }
    expect(outcome.ok).toBe(false)
    expect(outcome.failure).toBe('closed')
  })

  it('rl:disconnect / rl:restart-runtime idle 态委托本机重启', async () => {
    let restartCalls = 0
    const controller = new RemoteLinkController({
      hosts: new RemoteHostStore({ safeStorage: fakeSafeStorage, dataDir }),
      getLocalSnapshot: () => null,
      restartLocalRuntime: async () => { restartCalls += 1 },
      broadcast: () => {},
    })
    registerRemoteLinkHandlers(makeDeps(controller))
    await expect(handlers.get(RL_DISCONNECT)!()).resolves.toBeUndefined()
    expect(await handlers.get(RL_RESTART_RUNTIME)!()).toEqual({ ok: true })
    expect(restartCalls).toBe(1)
  })
})

describe('attachRuntimePortSnapshotDecorator', () => {
  const localSnapshot: RuntimeTargetSnapshot = { seq: 2, runtimeId: 'rt', port: 45001, token: TOKEN }
  const decoratedSnapshot: RuntimeTargetSnapshot = { ...localSnapshot, port: 55555, mode: 'remote-proxy' }

  function makeSend(): { sent: Array<{ channel: string; args: unknown[] }>; wc: { send: (channel: string, ...args: unknown[]) => void } } {
    const sent: Array<{ channel: string; args: unknown[] }> = []
    const wc = {
      send: (channel: string, ...args: unknown[]) => { sent.push({ channel, args }) },
    }
    return { sent, wc }
  }

  it('local（decorator null）→ 载荷原样直通（零变化红线）', () => {
    const { sent, wc } = makeSend()
    attachRuntimePortSnapshotDecorator(wc, () => null)
    wc.send(RUNTIME_PORT, localSnapshot)
    wc.send('runtime-error', { message: 'x' })
    expect(sent[0]).toEqual({ channel: RUNTIME_PORT, args: [localSnapshot] })
    expect(sent[0]!.args[0]).toBe(localSnapshot)
    expect(sent[1]).toEqual({ channel: 'runtime-error', args: [{ message: 'x' }] })
  })

  it('remote（decorator 返回函数）→ RUNTIME_PORT 快照载荷被装饰；其他通道不触碰', () => {
    const { sent, wc } = makeSend()
    attachRuntimePortSnapshotDecorator(wc, () => (snap) => decoratedSnapshot)
    wc.send(RUNTIME_PORT, localSnapshot)
    wc.send(RL_STATUS_UPDATED, { phase: 'connected' })
    expect(sent[0]!.args[0]).toBe(decoratedSnapshot)
    expect(sent[1]!.args[0]).toEqual({ phase: 'connected' })
  })

  it('装饰函数按次取用：模式关闭后同一窗口即时回到直通', () => {
    const { sent, wc } = makeSend()
    let active = true
    attachRuntimePortSnapshotDecorator(wc, () => (active ? (snap) => decoratedSnapshot : null))
    wc.send(RUNTIME_PORT, localSnapshot)
    active = false
    wc.send(RUNTIME_PORT, localSnapshot)
    expect(sent[0]!.args[0]).toBe(decoratedSnapshot)
    expect(sent[1]!.args[0]).toBe(localSnapshot)
  })

  it('非快照形态载荷（防御性判据外）不装饰', () => {
    const { sent, wc } = makeSend()
    attachRuntimePortSnapshotDecorator(wc, () => (snap) => decoratedSnapshot)
    wc.send(RUNTIME_PORT, 'legacy-bare-port')
    expect(sent[0]!.args[0]).toBe('legacy-bare-port')
  })
})
