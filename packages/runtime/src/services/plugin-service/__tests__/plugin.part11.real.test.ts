/** @real-impl src/interfaces.ts, src/services/plugin-service/plugin-entry-invalidation-dispatch.ts, src/services/plugin-service/plugin-rpc-server.ts, src/services/plugin-service/plugin-service.ts */
/**
 * plugin.part11.real.test.ts —— Entry 失效定向投递 + 四路清理接线 + 组合根两路注入。
 *
 * P5 落盘（bucket B48 part 11/15）；源 bundle test/domains-bundle.test.ts 保持原位不删。
 * 相对路径已按目标目录深度重算（test/ → src/services/plugin-service/__tests__/）。
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { IMessageBroker } from '../../../interfaces.js'
import { ENTRY_INVALIDATION_NOTIFY_METHOD, type EntryInvalidationDispatch } from '../plugin-entry-invalidation-dispatch.js'
import type { PluginRpcServer, WorkerPort } from '../plugin-rpc-server.js'
import { PluginService } from '../plugin-service.js'

function createMockPort_m2_m2_m2_m2_m2_m2_m2_m2(): WorkerPort & { messages: Array<Record<string, unknown>> } {
  const messages: Array<Record<string, unknown>> = []
  return {
    messages,
    postMessage(msg: unknown) {
      messages.push(msg as Record<string, unknown>)
    },
  }
}

function createMockBroker_m4(): IMessageBroker {
  return { send: vi.fn(), broadcast: vi.fn(), sendError: vi.fn() }
}

function notificationsOf(port: { messages: Array<Record<string, unknown>> }): Array<{ method: string; params: Record<string, unknown> }> {
  return port.messages
    .filter(m => m.type === 'rpc' && (m as { notification?: unknown }).notification)
    .map(m => {
      const n = (m as { notification: { method: string; params: Record<string, unknown> } }).notification
      return { method: n.method, params: n.params }
    })
}

describe('plugin-hooks-bundle', () => {
describe('plugin-entry-invalidation-dispatch', () => {
describe('PluginService.notifyEntryInvalidation 定向投递', () => {
  let tmpDir: string
  let service: PluginService
  let table: EntryInvalidationDispatch
  let portA: ReturnType<typeof createMockPort_m2_m2_m2_m2_m2_m2_m2_m2>
  let portB: ReturnType<typeof createMockPort_m2_m2_m2_m2_m2_m2_m2_m2>

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'entry-inval-'))
    const registryMock = {
      getDescriptor: vi.fn(() => ({ pluginId: 'pA', pluginPath: '/tmp/pA' })),
      getAllDescriptors: () => [],
    }
    // 会话存在性谓词走真实注入点（listPersistedSessions 扁平 id 集）——s1/s2 可注册
    const sessionServiceMock = {
      listPersistedSessions: () => [{ sessions: [{ id: 's1' }, { id: 's2' }] }],
    }
    service = new PluginService(registryMock as never, createMockBroker_m4(), {
      configDir: tmpDir,
      sessionService: sessionServiceMock as never,
    })
    const rpcServer = (service as unknown as { rpcServer: PluginRpcServer }).rpcServer
    table = (service as unknown as { entryInvalidationDispatch: EntryInvalidationDispatch }).entryInvalidationDispatch
    portA = createMockPort_m2_m2_m2_m2_m2_m2_m2_m2()
    portB = createMockPort_m2_m2_m2_m2_m2_m2_m2_m2()
    rpcServer.registerWorker('wA', portA)
    rpcServer.registerWorker('wB', portB)
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('有订阅者：notify 以正确 (workerId, 方法名, payload) 定向投递到订阅 Worker', () => {
    table.register('h1', { workerId: 'wA', pluginId: 'pA', sessionId: 's1', customType: 'task' })

    service.notifyEntryInvalidation('s1', 'task')

    expect(notificationsOf(portA)).toHaveLength(1)
    expect(notificationsOf(portA)[0]!.method).toBe(ENTRY_INVALIDATION_NOTIFY_METHOD)
    expect(notificationsOf(portA)[0]!.method).toBe('plugin.sessions.entriesInvalidated')
    expect(notificationsOf(portA)[0]!.params).toEqual({ handlerId: 'h1', sessionId: 's1', customType: 'task' })
    expect(notificationsOf(portB)).toHaveLength(0) // 非订阅 Worker 不收（定向，非广播）
  })

  it('无订阅者：零 notify 调用（零开销路径）', () => {
    service.notifyEntryInvalidation('s1', 'task')

    expect(notificationsOf(portA)).toHaveLength(0)
    expect(notificationsOf(portB)).toHaveLength(0)
  })

  it('同 (sessionId, customType) 多订阅者全部命中；事件维度错配不投递', () => {
    table.register('h1', { workerId: 'wA', pluginId: 'pA', sessionId: 's1', customType: 'task' })
    table.register('h2', { workerId: 'wB', pluginId: 'pB', sessionId: 's1', customType: 'task' })

    service.notifyEntryInvalidation('s1', 'task')

    expect(notificationsOf(portA)).toHaveLength(1)
    expect(notificationsOf(portB)).toHaveLength(1)

    service.notifyEntryInvalidation('s1', 'other-type')
    expect(notificationsOf(portA)).toHaveLength(1) // 不增长
    expect(notificationsOf(portB)).toHaveLength(1)
  })
})
// ══════════════════════════════════════════════════════════════════
// 四路清理接线（crash / session-destroyed 行为级；disable / uninstall 源码级）
// ══════════════════════════════════════════════════════════════════

describe('Entry 失效订阅四路清理接线', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'entry-inval-wire-'))
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('crash 路：Worker 崩溃回调触发后，崩溃插件的订阅被清、其他插件订阅保留', () => {
    const registryMock = {
      getDescriptor: vi.fn(() => undefined),
      getAllDescriptors: () => [],
    }
    const sessionServiceMock = {
      listPersistedSessions: () => [{ sessions: [{ id: 's1' }, { id: 's2' }] }],
    }
    const service = new PluginService(registryMock as never, createMockBroker_m4(), {
      configDir: tmpDir,
      sessionService: sessionServiceMock as never,
    })
    const table = (service as unknown as { entryInvalidationDispatch: EntryInvalidationDispatch }).entryInvalidationDispatch
    table.register('hA', { workerId: 'w1', pluginId: 'pA', sessionId: 's1', customType: 'task' })
    table.register('hB', { workerId: 'w2', pluginId: 'pB', sessionId: 's1', customType: 'task' })

    ;(service as unknown as { registerWorkerCallbacks(): void }).registerWorkerCallbacks()
    const host = (service as unknown as { host: { onCrash?: (workerId: string, pluginIds: string[], error: unknown) => void } }).host
    expect(host.onCrash).toBeTypeOf('function')
    host.onCrash!('w1', ['pA'], new Error('worker died'))

    expect(table.dispatch('s1', 'task')).toEqual([{ workerId: 'w2', handlerId: 'hB' }])
  })

  it('session-destroyed 路：销毁回调触发后该会话订阅被清，且 didDestroy 投递并存（追加式不挤占）', () => {
    const setOnSessionDestroyed = vi.fn()
    const sessionServiceMock = {
      setSendMessageHook: vi.fn(),
      setOnSessionCreated: vi.fn(),
      setOnSessionDestroyed,
      // u5a relay ③：registerSendMessageHook 现亦注册激活回调（追加式列表）——mock 跟进接口侧
      onSessionActivated: vi.fn(),
      listPersistedSessions: () => [{ sessions: [{ id: 's1' }, { id: 's2' }] }],
    }
    const registryMock = {
      getDescriptor: vi.fn(() => undefined),
      getAllDescriptors: () => [],
    }
    const service = new PluginService(registryMock as never, createMockBroker_m4(), {
      configDir: tmpDir,
      sessionService: sessionServiceMock as never,
    })
    const table = (service as unknown as { entryInvalidationDispatch: EntryInvalidationDispatch }).entryInvalidationDispatch
    table.register('h1', { workerId: 'w1', pluginId: 'pA', sessionId: 's1', customType: 'task' })
    table.register('h2', { workerId: 'w2', pluginId: 'pB', sessionId: 's2', customType: 'task' })

    ;(service as unknown as { registerSendMessageHook(): void }).registerSendMessageHook()
    expect(setOnSessionDestroyed).toHaveBeenCalledTimes(1)
    const destroyedHandler = setOnSessionDestroyed.mock.calls[0]![0] as (summary: { id: string }) => void
    destroyedHandler({ id: 's1' })

    expect(table.dispatch('s1', 'task')).toEqual([])
    expect(table.dispatch('s2', 'task')).toEqual([{ workerId: 'w2', handlerId: 'h2' }])
  })

  it('disable / uninstall 路：togglePlugin(false) 与 uninstallPlugin 各接一处 clearForPlugin（源码级检查）', () => {
    const source = readFileSync(new URL('../plugin-service.ts', import.meta.url), 'utf8')

    // crash / disable / uninstall 三路各恰好一处接线（crash 路另有行为级用例交叉验证）
    expect(source.match(/this\.entryInvalidationDispatch\.clearForPlugin\(pluginId\)/g)).toHaveLength(3)
    // disable 路：togglePlugin(false) 分支内（紧随 sessionEventDispatch 清理）
    expect(source).toMatch(/this\.sessionEventDispatch\.clearForPlugin\(pluginId\)\n\s+this\.entryInvalidationDispatch\.clearForPlugin\(pluginId\)/)
    // uninstall 路：uninstallPlugin 体内（紧随 sessionEventDispatch 清理、UI 快照清理之后、
    // broadcastPluginList 之前——三路清理集同形：session 事件 → entry 失效 → UI 快照）
    expect(source).toMatch(/this\.sessionEventDispatch\.clearForPlugin\(pluginId\)\n\s+this\.entryInvalidationDispatch\.clearForPlugin\(pluginId\)\n\s+this\.uiSnapshotStore\.clearForPlugin\(pluginId\)\n\n\s+this\.broadcastPluginList\(\)/)
    // session-destroyed 路：与 didDestroy 同址（追加式回调体内）
    expect(source).toMatch(/didDestroy\(sessionInfoFromSummary\(summary\)\)\n\s+[\s\S]*?clearForSession\(summary\.id\)/)
  })
})
// ══════════════════════════════════════════════════════════════════
// 组合根两路注入（源码级检查，index-composition-root-wiring 同范式）
// ══════════════════════════════════════════════════════════════════

describe('组合根 onRecordEntriesInvalidated 两路注入', () => {
  const source = readFileSync(new URL('../../../index.ts', import.meta.url), 'utf8')

  it('session 路径保留：invalidateRecordEntries 仍在注入体内（子代理三族行为不受扰）', () => {
    expect(source).toContain('sessionService.invalidateRecordEntries(sid, customType)')
  })

  it('plugin 路径接入：notifyEntryInvalidation 在同一回调体内（两路都收到回调）', () => {
    expect(source).toMatch(/onRecordEntriesInvalidated: \(sid, customType\) => \{\s+sessionService\.invalidateRecordEntries\(sid, customType\)\s+[\s\S]*?pluginService\.notifyEntryInvalidation\(sid, customType\)/s)
  })
})
})
});

// 源 bundle 的 plugin-extension-bus-publish 包装节用例全部落在 part12（此节仅包装行，零用例）。
