/** @real-impl src/services/message-bus/message-bus.ts, src/services/ports/pi-engine.ts, src/services/session/engine-roots.ts, src/services/session/message-dispatcher.ts, src/services/session/session-internal.ts, src/services/session/types.ts, src/services/workspace/workspace-service.ts */
// 机械合并产物（跨目录合并，相对路径已重算）；源文件见各节横幅。
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ServerMessage } from '@taiji/shared'
import { ENGINE_NODE_ENV, ENGINE_ROOTS_ENV, getEngineRootsSpawnEnv, getStagedEnginesDir } from '../engine-roots.js'
import { MessageDispatcher } from '../message-dispatcher.js'
import type { IMessageBus } from '../../message-bus/message-bus.js'
import type { IPiEngine, IProcessManager } from '../../ports/pi-engine.js'
import type { IDispatcherSessionOps } from '../session-internal.js'
import type { IManagedSessionView } from '../types.js'
import type { WorkspaceService } from '../../workspace/workspace-service.js'

// ======================================================================
// ← src/__tests__/message-dispatcher-force-quit.test.ts（wiring-bundle 内嵌节）
// ======================================================================

describe('wiring-bundle', () => {
describe('message-dispatcher-bus', () => {
describe('message-dispatcher-force-quit', () => {
/**
 * MessageDispatcher.forceQuit / 强杀收敛编排测试（sidebar 强制退出入口）。
 *
 * 锁定：
 * - FQ1: forceQuit 活跃 session → 按序 detach → destroy → persist stopped('User forced quit') →
 *        广播 session.exited{code:null, reason:用户指引文案} → removeEntry（与 abort 超时路径同构）
 * - FQ2: forceQuit 不在活跃进程表（pm.getClient 返回 undefined）→ 幂等成功：
 *        不调 destroy/persist/removeEntry、不广播（竞态兜底，菜单渲染后 session 恰好退出）
 * - FQ3: [ADR-0122 退役] abort RPC 超时三级阶梯（W7，含真冻结判据）已随 RPC 墙钟整体
 *        删除，对应用例退役
 * - FQ4（code-harden RT-4#1）: 编排中段抛错 → 终态三步（full-reset / session.exited /
 *        removeEntry）finally 必达，异常不上抛
 * - FQ5/FQ6（code-harden RT-4#1）: 无活跃进程分支按 occupancy 分型——≠idle 继续完整
 *        收敛（不再「幂等成功」假成功）；=idle 保持幂等成功竞态兜底
 *
 * mock 模式参考 message-dispatcher-bash.test.ts 的 makeMocks_m3_m3_m3_m3。
 *
 * 运行：cd packages/runtime && npx vitest run src/__tests__/message-dispatcher-force-quit.test.ts
 */
type SessionExitedMsg = ServerMessage<'session.exited'>
function findSessionExited(b: ServerMessage[]): SessionExitedMsg | undefined {
  return b.find((m) => m.type === 'session.exited') as SessionExitedMsg | undefined
}

function makeMockSession_m3_m3_m3_m3(): IManagedSessionView {
  return {
    id: 's1',
    cwd: '/test',
    label: 'test',
    modelId: 'm1',
    createdAt: 1,
    lastActiveAt: 1,
    tokenCount: 0,
    inputTokens: 0,
        bashRunToken: undefined,
  }
}

interface MockOpts_m2_m2_m2_m2 { // oe-exempt:20261027:test:测试夹具接口（合并产物内多节共用的 mock 形状契约）
  /** pm.getClient 返回值；undefined 模拟 session 不在活跃进程表 */
  active?: boolean
}

interface ForceQuitMocks { // oe-exempt:20261027:test:测试夹具接口（合并产物内多节共用的 mock 形状契约）
  dispatcher: MessageDispatcher
  destroySessionFn: ReturnType<typeof vi.fn>
  detachSessionFn: ReturnType<typeof vi.fn>
  persistOutcomeFn: ReturnType<typeof vi.fn>
  removeEntryFn: ReturnType<typeof vi.fn>
  /** svc.getSession（FQ5/FQ6 注入 occupancy 用） */
  svcGetSession: ReturnType<typeof vi.fn>
  broadcasts: ServerMessage[]
  callOrder: string[]
}

function makeMocks_m3_m3_m3_m3(opts: MockOpts_m2_m2_m2_m2 = {}): ForceQuitMocks {
  const client = { abort: vi.fn(async () => ({}) as Awaited<ReturnType<IPiEngine['abort']>>) }

  const broadcasts: ServerMessage[] = []
  const bus = { publish: vi.fn((_sid: string, m: ServerMessage) => { broadcasts.push(m) }) } as unknown as IMessageBus

  // 编排顺序断言：detach → destroy → persist → removeEntry 必须按此相对顺序
  const callOrder: string[] = []
  const detachSessionFn = vi.fn(() => { callOrder.push('detach') })
  const destroySessionFn = vi.fn(async () => { callOrder.push('destroy') })
  const persistOutcomeFn = vi.fn(() => { callOrder.push('persist') })
  const removeEntryFn = vi.fn(() => { callOrder.push('remove') })

  // S2 ISP 化：结构性满足 dispatcher 窄接口（7 方法 = 消费方实际用到的全部），无强转。
  // ensureActive/getSession 不在 forceQuit/abort 收敛路径上，空 mock 即可。
  const svcGetSession = vi.fn()
  const svc: IDispatcherSessionOps = {
    getSessionByClient: vi.fn(() => makeMockSession_m3_m3_m3_m3()),
    detachSession: detachSessionFn,
    persistSessionOutcome: persistOutcomeFn,
    clearSessionOutcome: vi.fn(),
    removeSessionEntry: removeEntryFn,
    ensureActive: vi.fn(),
    getSession: svcGetSession,
  }

  const pm = {
    getClient: vi.fn(() => (opts.active === false ? undefined : client)),
    destroySession: destroySessionFn,
  } as unknown as IProcessManager

  const workspace = { record: vi.fn() } as unknown as WorkspaceService
  const dispatcher = new MessageDispatcher(svc, pm, workspace, bus)
  return { dispatcher, destroySessionFn, detachSessionFn, persistOutcomeFn, removeEntryFn, svcGetSession, broadcasts, callOrder }
}

describe('MessageDispatcher forceQuit —— sidebar 强制退出', () => {
  it('FQ1: 活跃 session → detach→destroy→persist(stopped,User forced quit)→广播 session.exited(code:null)→removeEntry，按序执行', async () => {
    const m = makeMocks_m3_m3_m3_m3({ active: true })

    await m.dispatcher.forceQuit('s1')

    // 编排顺序：destroy 是 async 但必须在 detach 之后、persist 之前完成
    expect(m.callOrder).toEqual(['detach', 'destroy', 'persist', 'remove'])
    expect(m.persistOutcomeFn).toHaveBeenCalledWith('s1', 'stopped', 'User forced quit')
    const exited = findSessionExited(m.broadcasts)
    expect(exited).toBeDefined()
    expect(exited!.payload).toMatchObject({ sessionId: 's1', code: null })
    // exitReason 面向用户可操作：含恢复指引（重开/历史完整）
    expect(exited!.payload.reason).toContain('强制退出')
    expect(exited!.payload.reason).toContain('恢复')
  })

  it('FQ2: 不在活跃进程表 → 幂等成功：不 destroy/persist/remove、不广播', async () => {
    const m = makeMocks_m3_m3_m3_m3({ active: false })

    await expect(m.dispatcher.forceQuit('s1')).resolves.toBeUndefined()

    expect(m.destroySessionFn).not.toHaveBeenCalled()
    expect(m.persistOutcomeFn).not.toHaveBeenCalled()
    expect(m.removeEntryFn).not.toHaveBeenCalled()
    expect(m.broadcasts).toHaveLength(0)
  })

  it('FQ4: 编排中段抛错（destroy throw）→ 终态三步仍完成（full-reset + session.exited + removeEntry），不沿调用链上抛', async () => {
    const m = makeMocks_m3_m3_m3_m3({ active: true })
    ;(m.destroySessionFn as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('kill exploded'))
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    try {
      // [code-harden RT-4#1] destroy 失败只降级日志：full-reset / session.exited / removeEntry
      // 在 finally 中必达，异常不再上抛成 uncaughtException 连坐全 runtime。
      await expect(m.dispatcher.forceQuit('s1')).resolves.toBeUndefined()

      expect(m.removeEntryFn).toHaveBeenCalledTimes(1)
      const exited = findSessionExited(m.broadcasts)
      expect(exited).toBeDefined()
      expect(exited!.payload).toMatchObject({ sessionId: 's1', code: null })
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('forceQuitSession pre-terminal steps failed'), expect.any(Error))
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('FQ5: 无活跃进程但 occupancy≠idle（条目还在、turn 卡 generating）→ 继续完整收敛而非「幂等成功」假成功', async () => {
    // [code-harden RT-4#1] 旧行为：无 client 一律「幂等成功」返回——占用态卡死且事件源
    // 已断（无进程可产生 agent_settled）时，isGenerating/turn 派生视图永久滞留。改为继续收敛。
    const m = makeMocks_m3_m3_m3_m3({ active: false })
    const stuckSession = { ...makeMockSession_m3_m3_m3_m3(), occupancy: { turn: 'generating', compacting: false, bash: false, handingOff: false } }
    ;(m.svcGetSession as ReturnType<typeof vi.fn>).mockReturnValue(stuckSession)
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    try {
      await m.dispatcher.forceQuit('s1')

      // 完整收敛链：stopped 终态 + session.exited 广播 + removeEntry。
      //（destroySession 仍被调用——生产侧对无进程条目幂等 no-op，编排统一走同一条链。）
      expect(m.detachSessionFn).toHaveBeenCalledTimes(1)
      expect(m.persistOutcomeFn).toHaveBeenCalledWith('s1', 'stopped', 'User forced quit')
      expect(m.removeEntryFn).toHaveBeenCalledTimes(1)
      expect(findSessionExited(m.broadcasts)).toBeDefined()
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('occupancy not idle'))
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('FQ6: 无活跃进程且占用已复位（occupancy=idle）→ 保持幂等成功（真实竞态兜底不受影响）', async () => {
    const m = makeMocks_m3_m3_m3_m3({ active: false })
    const idleSession = { ...makeMockSession_m3_m3_m3_m3(), occupancy: { turn: 'idle', compacting: false, bash: false, handingOff: false } }
    ;(m.svcGetSession as ReturnType<typeof vi.fn>).mockReturnValue(idleSession)

    await expect(m.dispatcher.forceQuit('s1')).resolves.toBeUndefined()

    expect(m.persistOutcomeFn).not.toHaveBeenCalled()
    expect(m.removeEntryFn).not.toHaveBeenCalled()
    expect(m.broadcasts).toHaveLength(0)
  })
})
})
})
})

// ======================================================================
// ← src/__tests__/engine-roots.test.ts（wiring-bundle 内嵌节）
// ======================================================================

let tmpRoot: string


let savedEnv: Record<string, string | undefined>

describe('process-manager-bundle', () => {
describe('engine-roots', () => {
beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'engine-roots-test-'))
  savedEnv = {
    TAIJI_AGENT_PACKAGED: process.env.TAIJI_AGENT_PACKAGED,
    [ENGINE_ROOTS_ENV]: process.env[ENGINE_ROOTS_ENV],
  }
  delete process.env.TAIJI_AGENT_PACKAGED
  delete process.env[ENGINE_ROOTS_ENV]
})
afterEach(() => {
  rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})
describe('getStagedEnginesDir（dev/打包双形态）', () => {
  it('dev：projectRoot/resources/engines 存在 → 返回绝对路径', () => {
    const staged = join(tmpRoot, 'resources', 'engines')
    mkdirSync(staged, { recursive: true })
    expect(getStagedEnginesDir(tmpRoot)).toBe(staged)
  })

  it('dev：目录不存在 → undefined（不注入，发现回落 L2/L3）', () => {
    expect(getStagedEnginesDir(tmpRoot)).toBeUndefined()
  })

  it('打包：<cwd>/engines 推导与 projectRoot 无关（不真实创建 cwd 目录——fs-guard 纪律）', () => {
    process.env.TAIJI_AGENT_PACKAGED = '1'
    // cwd = packages/runtime（vitest 运行处），不含 engines → undefined；
    // 关键断言：打包态不再回退 dev 形态路径（projectRoot/resources/engines 恒不返回）
    expect(getStagedEnginesDir(tmpRoot)).not.toBe(join(tmpRoot, 'resources', 'engines'))
  })
})
describe('getEngineRootsSpawnEnv（注入点矩阵）', () => {
  it('dev：staged 存在 → 只注入 ROOTS，不注入执行器两键', () => {
    const staged = join(tmpRoot, 'resources', 'engines')
    mkdirSync(staged, { recursive: true })
    expect(getEngineRootsSpawnEnv(tmpRoot)).toEqual({ [ENGINE_ROOTS_ENV]: staged })
  })

  it('dev：staged 不存在 → 空对象', () => {
    expect(getEngineRootsSpawnEnv(tmpRoot)).toEqual({})
  })

  it('打包：执行器两键恒注入（TAIJI_AGENT_ENGINE_NODE=process.execPath + RUN_AS_NODE），ROOTS 仅在 staged 存在时', () => {
    process.env.TAIJI_AGENT_PACKAGED = '1'
    // staged（<cwd>/engines）不存在：ROOTS 缺席、执行器两键仍在
    const env = getEngineRootsSpawnEnv(tmpRoot)
    expect(env[ENGINE_ROOTS_ENV]).toBeUndefined()
    expect(env[ENGINE_NODE_ENV]).toBe(process.execPath)
    expect(env.ELECTRON_RUN_AS_NODE).toBe('1')
  })
})
});
})
