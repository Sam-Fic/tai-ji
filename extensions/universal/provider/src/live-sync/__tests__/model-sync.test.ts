/**
 * provider-live-sync 单元测试 —— session_start 加载时同步。
 *
 * 被测对象 = 扩展入口的 session_start handler（真实文件系统 fixture + fake
 * modelRegistry）。getAgentDir mock 指向真实 tmp fixture。
 *
 * 覆盖：
 * - models.json 在场 → refresh({ allowNetwork: false }) 恰一次（加载时同步主路径）
 * - models.json 缺失（ENOENT）→ 跳过刷新（防空配置重建可用集合的护栏；
 *   catalog-only 安装常态无损失——spawn 快照本就无自定义 provider）
 * - models.json 非 ENOENT 读错误（EISDIR）→ 按存在处理，刷新照常（刷新无害）
 * - 引擎拒绝配置 → logger.error 落 pi.appendEntry（坏配置的唯一机器证据）
 * - 同步链异常不冒泡（session_start handler 不阻断会话启动）
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { installDeferredMethods } from '@zhushanwen/extension-protocol/host-bridge'
import providerLiveSync from '../index.ts'
import { startWithRegistryCtx, refreshCommandHandler } from './session-sync-harness.ts'

// mock pi 宿主模块的 getAgentDir 指向真实 tmp fixture。
const piMocks = vi.hoisted(() => ({ agentDir: '' }))

vi.mock('@earendil-works/pi-coding-agent', () => ({
  getAgentDir: () => piMocks.agentDir,
}))

describe('session_start 加载时同步', () => {
  let agentDir: string

  beforeEach(() => {
    agentDir = mkdtempSync(join(tmpdir(), 'provider-live-sync-sync-'))
    piMocks.agentDir = agentDir
  })

  afterEach(() => {
    rmSync(agentDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  /** 经 harness 启动扩展（pi 宿主面 = appendEntry spy）。 */
  async function start(): Promise<{ refresh: ReturnType<typeof vi.fn>; appendEntry: ReturnType<typeof vi.fn> }> {
    const appendEntry = vi.fn()
    const { refresh } = await startWithRegistryCtx({ appendEntry })
    return { refresh, appendEntry }
  }

  it('models.json 在场 → refresh({ allowNetwork: false }) 恰一次（加载时同步主路径）', async () => {
    writeFileSync(join(agentDir, 'models.json'), '{"providers":{}}')
    writeFileSync(join(agentDir, 'auth.json'), '{"a":"x"}')

    const { refresh } = await start()

    expect(refresh).toHaveBeenCalledTimes(1)
    expect(refresh).toHaveBeenCalledWith({ allowNetwork: false })
  })

  it('models.json 缺失（ENOENT）→ 跳过刷新（防空配置重建护栏；auth.json 在场也不刷）', async () => {
    writeFileSync(join(agentDir, 'auth.json'), '{"a":"x"}')

    const { refresh } = await start()

    expect(refresh).not.toHaveBeenCalled()
  })

  it('models.json 读出非 ENOENT 错误（EISDIR 目录位）→ 按存在处理，刷新照常', async () => {
    mkdirSync(join(agentDir, 'models.json'))

    const { refresh } = await start()

    expect(refresh).toHaveBeenCalledTimes(1)
    expect(refresh).toHaveBeenCalledWith({ allowNetwork: false })
  })

  /**
   * 日志通道回归：error 级日志必须落 pi.appendEntry（session JSONL custom entry，
   * 持久化、不依赖 pi 不捕获的 extension stderr）。驱动 `getError()` 非空分支——
   * 引擎拒绝配置是「坏配置的唯一机器证据」，其可见性不能寄望 stderr。
   */
  it('引擎拒绝配置 → logger.error 落 pi.appendEntry（provider-live-sync:log）', async () => {
    writeFileSync(join(agentDir, 'models.json'), '{"providers":{}}')
    const appendEntry = vi.fn()
    const refresh = vi.fn(async () => ({ aborted: false, errors: new Map() }))
    const getError = vi.fn(() => 'Invalid models.json schema: - providers')
    const on = vi.fn()
    providerLiveSync({ on, appendEntry, registerCommand: vi.fn() } as unknown as ExtensionAPI)
    const handler = on.mock.calls.find((call) => call[0] === 'session_start')?.[1] as
      | ((event: unknown, sessionCtx: unknown) => Promise<void> | void)
      | undefined
    await handler?.({ type: 'session_start' }, { modelRegistry: { refresh, getError } })

    expect(refresh).toHaveBeenCalledTimes(1)
    expect(appendEntry).toHaveBeenCalledWith('provider-live-sync:log', expect.objectContaining({
      level: 'error',
      message: expect.stringContaining('[provider-live-sync] model config rejected by the engine'),
    }))
  })

  it('同步链异常（modelRegistry.refresh 抛错）→ 不冒泡，session_start 正常返回', async () => {
    writeFileSync(join(agentDir, 'models.json'), '{"providers":{}}')
    const appendEntry = vi.fn()
    const refresh = vi.fn(async () => {
      throw new Error('registry disposed')
    })
    const on = vi.fn()
    providerLiveSync({ on, appendEntry, registerCommand: vi.fn() } as unknown as ExtensionAPI)
    const handler = on.mock.calls.find((call) => call[0] === 'session_start')?.[1] as
      | ((event: unknown, sessionCtx: unknown) => Promise<void> | void)
      | undefined

    await expect(handler?.({ type: 'session_start' }, { modelRegistry: { refresh, getError: () => null } })).resolves.toBeUndefined()
    expect(appendEntry).toHaveBeenCalledWith('provider-live-sync:log', expect.objectContaining({
      level: 'error',
      message: expect.stringContaining('session-start sync failed'),
    }))
  })
})

/**
 * 按需刷新内部命令（REFRESH_MODELS_COMMAND）：runtime 在 `set_model` 失败后发一次并等完成回执。
 *
 * 契约核心 = **handler 必须真正 await 刷新完成**（`prompt` RPC 的回执在 handler 返回后才发出，
 * 是 runtime 侧「刷新已完成」的唯一信号源）。因此这里断言的是「执行序」而非仅「被调用」：
 * refresh 的 promise 未 resolve 前 handler 不得 resolve。
 */
describe('按需刷新内部命令', () => {
  let agentDir: string

  beforeEach(() => {
    agentDir = mkdtempSync(join(tmpdir(), 'provider-live-sync-cmd-'))
    piMocks.agentDir = agentDir
    writeFileSync(join(agentDir, 'models.json'), '{"providers":{}}')
  })

  afterEach(() => {
    rmSync(agentDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  /** 启动扩展（不触发 session_start，只取 registerCommand 捕获的 handler）。 */
  function start(): ReturnType<typeof vi.fn> {
    const registerCommand = vi.fn()
    providerLiveSync({ on: vi.fn(), appendEntry: vi.fn(), registerCommand } as unknown as ExtensionAPI)
    return registerCommand
  }

  it('注册了内部命令（命令名与 runtime 侧单源常量一致）', () => {
    const registerCommand = start()
    const names = registerCommand.mock.calls.map((c) => c[0])
    expect(names).toContain('__taiji_refresh_models__')
  })

  it('触发即刷新一次（allowNetwork:false，零网络）', async () => {
    const registerCommand = start()
    const refresh = vi.fn(async () => ({ aborted: false, errors: new Map() }))
    const handler = refreshCommandHandler(registerCommand)

    await handler('', { modelRegistry: { refresh, getError: () => null } })

    expect(refresh).toHaveBeenCalledTimes(1)
    expect(refresh).toHaveBeenCalledWith({ allowNetwork: false })
  })

  it('handler 真正 await 刷新完成（执行序：refresh 未结束则 handler 不结束）', async () => {
    const registerCommand = start()
    let releaseRefresh: (() => void) | undefined
    const refresh = vi.fn(() => new Promise<{ aborted: boolean; errors: Map<string, Error> }>((resolve) => {
      releaseRefresh = () => resolve({ aborted: false, errors: new Map() })
    }))
    const handler = refreshCommandHandler(registerCommand)

    const order: string[] = []
    const running = handler('', { modelRegistry: { refresh, getError: () => null } }).then(() => {
      order.push('handler-done')
    })

    // handler 尚未结束：refresh 的 promise 还悬着
    await Promise.resolve()
    expect(order).toEqual([])
    // refresh 尚未被调用是正常的（models.json 存在性检查是真实 fs 读，先于 refresh），
    // 用条件轮询等它真正开始——而不是盲等固定时长。
    await vi.waitFor(() => expect(releaseRefresh).toBeTypeOf('function'))
    expect(order).toEqual([])

    releaseRefresh?.()
    await running
    expect(order).toEqual(['handler-done'])
  })

  it('models.json 缺失 → 与 session_start 同一护栏，刷新照旧跳过', async () => {
    rmSync(join(agentDir, 'models.json'), { force: true })
    const registerCommand = start()
    const refresh = vi.fn(async () => ({ aborted: false, errors: new Map() }))
    const handler = refreshCommandHandler(registerCommand)

    await handler('', { modelRegistry: { refresh, getError: () => null } })

    expect(refresh).not.toHaveBeenCalled()
  })

  it('与 session_start 同一同步链：引擎拒绝配置时落同一 error 日志', async () => {
    const registerCommand = vi.fn()
    const appendEntry = vi.fn()
    providerLiveSync({ on: vi.fn(), appendEntry, registerCommand } as unknown as ExtensionAPI)
    const refresh = vi.fn(async () => ({ aborted: false, errors: new Map() }))
    const handler = refreshCommandHandler(registerCommand)

    await handler('', {
      modelRegistry: { refresh, getError: () => 'Invalid models.json schema: - providers' },
    })

    expect(appendEntry).toHaveBeenCalledWith('provider-live-sync:log', expect.objectContaining({
      level: 'error',
      message: expect.stringContaining('[provider-live-sync] model config rejected by the engine'),
    }))
  })

  it('handler 内部抛错（refresh reject）→ 收容不冒泡，落扩展自身 error 日志', async () => {
    // pi 对 handler 抛错仍判 handled 照发回执（agent-session.js _tryExecuteExtensionCommand
    // catch → emitError → return true），若不自行收容，异常只落 pi error 事件、扩展日志无痕。
    const registerCommand = vi.fn()
    const appendEntry = vi.fn()
    providerLiveSync({ on: vi.fn(), appendEntry, registerCommand } as unknown as ExtensionAPI)
    const refresh = vi.fn(async () => {
      throw new Error('registry disposed')
    })
    const handler = refreshCommandHandler(registerCommand)

    await expect(
      handler('', { modelRegistry: { refresh, getError: () => null } }),
    ).resolves.toBeUndefined()

    expect(appendEntry).toHaveBeenCalledWith('provider-live-sync:log', expect.objectContaining({
      level: 'error',
      message: expect.stringContaining('host-triggered refresh failed'),
    }))
  })
})

// ── Host Bridge `models.refresh` 延迟方法（runtime 桥接直调的 pi 侧提供者）──
// 契约 = 与 `__taiji_refresh_models__` 内部命令同一执行体（runHostTriggeredRefresh——
// 同步链 + 失败收容逐字一致，禁止第二套逻辑）；桥接 RPC 等 handler 返回才回帧，runtime
// 侧「handler 已返回 = 刷新已落定」的先后序与命令通道等价。ctx 来源 = 最近一次
// session_start（延迟 handler 无 ctx 入参，harness 的 session_start 即注入点）。
describe('Host Bridge models.refresh 延迟方法（与内部命令同执行体）', () => {
  let bridgeAgentDir: string

  beforeEach(() => {
    bridgeAgentDir = mkdtempSync(join(tmpdir(), 'provider-live-sync-bridge-'))
    piMocks.agentDir = bridgeAgentDir
  })

  afterEach(() => {
    rmSync(bridgeAgentDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  /** 从 fake channel 取出延迟 handler（host-bridge installDeferredMethods 同款消费面）。 */
  function flushDeferred(): (params: unknown, signal: AbortSignal) => Promise<unknown> {
    const registerMethod = vi.fn(() => () => {})
    installDeferredMethods({ registerMethod } as never)
    const call = registerMethod.mock.calls.find((entry) => entry[1] === 'models.refresh')
    expect(call, 'models.refresh deferred method must be registered').toBeDefined()
    return call?.[2] as (params: unknown, signal: AbortSignal) => Promise<unknown>
  }

  it('bridge 直调同一条同步链（models.json 在场 → refresh({ allowNetwork: false })，ctx 随 session_start 就绪）', async () => {
    writeFileSync(join(bridgeAgentDir, 'models.json'), '{"providers":{}}')
    const { refresh } = await startWithRegistryCtx({ appendEntry: vi.fn() })
    const handler = flushDeferred()

    const result = await handler({}, new AbortController().signal)

    expect(result).toEqual({ refreshed: true })
    expect(refresh).toHaveBeenCalledTimes(2) // session_start 1 次 + 桥接 1 次
    expect(refresh).toHaveBeenLastCalledWith({ allowNetwork: false })
  })

  it('bridge 直调遵守 models.json 缺失护栏（缺失 → 跳过刷新，handler 正常返回不抛）', async () => {
    const { refresh } = await startWithRegistryCtx({ appendEntry: vi.fn() })
    const handler = flushDeferred()

    const result = await handler({}, new AbortController().signal)

    expect(result).toEqual({ refreshed: true })
    expect(refresh).not.toHaveBeenCalled() // session_start 与桥接两通道均被缺失护栏跳过（同一条链）
  })
})
