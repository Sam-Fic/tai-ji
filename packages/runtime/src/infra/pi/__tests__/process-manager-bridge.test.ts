/**
 * ProcessManager Host Bridge 接线与 callPiBridge 文件级补测（分支新增面）：
 * hooks（onClientStarted / onClientDestroyed ×3 路径 + 异常容错）+ callPiBridge 五分支。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChannelRpcError } from '@zhushanwen/extension-protocol/host-bridge'

// ── RpcClient fake（ProcessManager 直接 new RpcClient 并 start/onExit/kill）──
const fakeClients: Array<{ onExitCbs: Array<(code: number | null, stderr: string) => void>; killed: boolean }> = []

vi.mock('../rpc-client.js', () => {
  class FakeRpcClient {
    opts: unknown
    onExitCbs: Array<(code: number | null, stderr: string) => void> = []
    killed = false
    constructor(opts: unknown) {
      this.opts = opts
      fakeClients.push(this)
    }
    async start(): Promise<void> {}
    onExit(cb: (code: number | null, stderr: string) => void): () => void {
      this.onExitCbs.push(cb)
      return () => {}
    }
    async kill(): Promise<void> { this.killed = true }
    exited = false
  }
  return { RpcClient: FakeRpcClient }
})

vi.mock('../find-pi-executable.js', () => ({ findPiExecutable: () => 'pi' }))
vi.mock('../holder-process.js', () => ({
  findHolderInstance: () => undefined,
  holderMode: () => 'direct',
  listHolderInstances: () => [],
}))
vi.mock('../pi-settings-store.js', () => ({ getSettingsCorruption: () => ({ corrupted: false }) }))
vi.mock('../session-attach-assert.js', () => ({ assertPiSessionFile: () => {} }))
vi.mock('../discovery-store.js', () => ({ getDiscoveryAgentDirsSpawnEnv: () => ({}) }))
vi.mock('../../subagent-control/control-server.js', () => ({ getControlSpawnEnv: () => ({}) }))
vi.mock('../../../services/session/engine-roots.js', () => ({
  ensureRuntimeEngineRootsEnv: () => {},
  getEngineRootsSpawnEnv: () => ({}),
}))
vi.mock('../../../utils/runtime-env.js', () => ({ isPackaged: () => false }))

import { ProcessManager } from '../process-manager.js'
import { setHostBridgeRuntime } from '../../host-bridge/dispatch.js'
import type { HostBridgeRuntime } from '../../host-bridge/wiring.js'

const SESSION = 's-1'

afterEach(() => {
  setHostBridgeRuntime(undefined)
  fakeClients.length = 0
})

describe('ProcessManager hooks', () => {
  it('createSession → onClientStarted 调用（传 client）；hook 抛错不阻断 spawn（warn 留痕）', async () => {
    const started: unknown[] = []
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const pm = new ProcessManager('/w', { onClientStarted: (c) => { started.push(c); throw new Error('hook boom') } })
    try {
      await pm.createSession(SESSION, '/cwd')
      expect(started).toHaveLength(1)
      expect(pm.hasClient(SESSION)).toBe(true)
      expect(warn).toHaveBeenCalledWith(
        '[process-manager] onClientStarted hook failed:',
        'hook boom',
      )
    } finally {
      warn.mockRestore()
    }
  })

  it('destroySession → onClientDestroyed 调用；hook 抛错不阻断 kill 链（warn 留痕 + kill 照旧）', async () => {
    const destroyed: unknown[] = []
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const pm = new ProcessManager('/w', { onClientDestroyed: (c) => { destroyed.push(c); throw new Error('destroy boom') } })
    try {
      await pm.createSession(SESSION, '/cwd')
      const client = fakeClients[0]
      await pm.destroySession(SESSION)
      expect(destroyed).toHaveLength(1)
      expect(client.killed).toBe(true)
      expect(pm.hasClient(SESSION)).toBe(false)
      expect(warn).toHaveBeenCalledWith(
        '[process-manager] onClientDestroyed hook failed:',
        'destroy boom',
      )
    } finally {
      warn.mockRestore()
    }
  })

  it('意外退出（client.onExit 回调）→ onClientDestroyed 触发；hook 抛错不阻断后续 exitCallbacks 多播', async () => {
    const destroyed: unknown[] = []
    const exitNotified: string[] = []
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const pm = new ProcessManager('/w', { onClientDestroyed: (c) => { destroyed.push(c); throw new Error('exit hook boom') } })
      pm.onSessionExit((sid) => exitNotified.push(sid))
      await pm.createSession(SESSION, '/cwd')
      const client = fakeClients[0]
      for (const cb of client.onExitCbs) cb(1, 'crash stderr')
      expect(destroyed).toHaveLength(1)
      expect(exitNotified).toEqual([SESSION])
      expect(pm.hasClient(SESSION)).toBe(false)
      expect(warn).toHaveBeenCalledWith(
        '[process-manager] onClientDestroyed hook failed on unexpected exit:',
        'exit hook boom',
      )
    } finally {
      warn.mockRestore()
    }
  })
})

describe('ProcessManager.callPiBridge', () => {
  function makeRuntime(overrides: Partial<HostBridgeRuntime> = {}): HostBridgeRuntime {
    return {
      mainProcessInstanceIdForSession: () => 'pi-1',
      callPiForSession: vi.fn(async () => ({ ok: 1 })),
      ...overrides,
    } as unknown as HostBridgeRuntime
  }

  it('runtime 未装配 → {ok:false}', async () => {
    const pm = new ProcessManager('/w')
    expect(await pm.callPiBridge(SESSION, 'host/whatever')).toEqual({ ok: false })
  })

  it('会话无主 pi 连接（pid undefined）→ {ok:false}（pre-send 合法窗口）', async () => {
    const pm = new ProcessManager('/w')
    const rt = makeRuntime({ mainProcessInstanceIdForSession: () => undefined })
    setHostBridgeRuntime(rt)
    expect(await pm.callPiBridge(SESSION, 'm')).toEqual({ ok: false })
  })

  it('成功路径 → {ok:true, value}', async () => {
    const pm = new ProcessManager('/w')
    const callPiForSession = vi.fn(async () => ({ content: 'x' }))
    setHostBridgeRuntime(makeRuntime({ callPiForSession }))
    expect(await pm.callPiBridge(SESSION, 'm', { a: 1 })).toEqual({ ok: true, value: { content: 'x' } })
    expect(callPiForSession).toHaveBeenCalledWith(SESSION, 'm', { a: 1 })
  })

  it('ChannelRpcError outcome=not_sent → {ok:false}（未发帧安全回退 legacy）', async () => {
    const pm = new ProcessManager('/w')
    const err = new ChannelRpcError({
      code: 'no_connection',
      message: 'not sent',
      method: 'm',
      requestId: 'r',
      outcome: 'not_sent',
    })
    setHostBridgeRuntime(makeRuntime({ callPiForSession: vi.fn(async () => { throw err }) }))
    expect(await pm.callPiBridge(SESSION, 'm')).toEqual({ ok: false })
  })

  it('ChannelRpcError 非 not_sent（已发帧后失败）→ 原样上抛（明确失败不回退双发）', async () => {
    const pm = new ProcessManager('/w')
    const err = new ChannelRpcError({
      code: 'timeout',
      message: 'frame sent then failed',
      method: 'm',
      requestId: 'r',
      outcome: 'unknown',
    })
    setHostBridgeRuntime(makeRuntime({ callPiForSession: vi.fn(async () => { throw err }) }))
    await expect(pm.callPiBridge(SESSION, 'm')).rejects.toThrow('frame sent then failed')
  })
})
