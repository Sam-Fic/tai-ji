/**
 * rpc-client 默认层单测（合并产物：rpc-client-bundle + rpc-server-bundle + process-bundle 的
 * rpc-client-streaming-behavior 节）。
 *
 * 来源（源文件只读保留，内容已并入本文件）：
 * - src/__tests__/rpc-client-bundle.test.ts（bash/response-guard/kill-failed/rt2-hardening/
 *   disposition/cross-session-custom/agent-settled-fanout）
 * - test/rpc-server-bundle.test.ts（RpcClient W1 / stdin stream error / early-frame-buffer）
 * - test/process-bundle.test.ts 节 rpc-client-streaming-behavior（prompt streamingBehavior 透传）
 *
 * 统一 mock 单源（各源文件的分节 vi.mock 声明已并入文件顶层，路径按本目录归一）：
 * - node:child_process / @taiji/shared / @taiji/shared/paths / node:os / pi-paths /
 *   pi-provider-store 走 test/helpers/rpc-client-mock 的工厂；
 * - holder-process 强制 direct 形态；
 * - logger 并集工厂（piSessionLogMock 供 RT-2#6 断言引用）；
 * - streamingBehavior 节改用共享 helper 的 emitPiLine / lastWrittenJson / resetRpcClientMock
 *   （原内联 fakeStdin / stdoutEmitter 与共享 child_process mock 互斥，语义等价：stdin 捕获
 *   + stdout data 帧投递）。
 */
import { tmpdir } from 'node:os'
import { KillSignalError } from '@zhushanwen/pi-rpc'
import {
  clearExitHandlers,
  collector,
  earlyFrame,
  earlyFrameBufferOf,
  emitPiLine,
  emitProcError,
  emitProcExit,
  emitStdinError,
  killAndDriveExit,
  killSignals,
  lastWrittenJson,
  makeKillFail,
  resetRpcClientMock,
} from '../../../../test/helpers/rpc-client-mock'
import { RpcClient, applyNodeExecSpawnEnv, NODE_EXEC_ENV_KEY, NODE_EXEC_RUN_AS_NODE_KEY, type PiMessage } from '../rpc-client.js'
import { fanOutSettled } from '../../../services/session/agent-settled-fanout.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// ── Mocks（vi.mock hoist 至文件顶层；各源分节声明已并入此处）──────────

// RT-2#6 piSessionLog.end 断言需要拿到 mock 实例：单例 mock 对象（helper 的工厂每次
// 调用新建对象，测试侧拿不到引用）。logger 工厂取各成员并集面（createPiSessionLog 单例 +
// writePiCrashLog / migratePiSessionLogTree / captureMemorySnapshot / isPiCrashLogEnabled /
// EPHEMERAL_SESSION_ID_PREFIX / removeEphemeralSessionTree，覆盖 rpc-client 与
// process-manager 的 import 面）——全文件唯一 logger mock。
describe('applyNodeExecSpawnEnv（pi 宿主 node 执行器注入）', () => {
  it('Electron 形态 runtime：注入执行器路径 + 私有形态标记键，ELECTRON_RUN_AS_NODE 即使入参携带也被删除', () => {
    const base: Record<string, string> = { PATH: '/usr/bin', ELECTRON_RUN_AS_NODE: '1' }
    const env = applyNodeExecSpawnEnv(base, { isElectronRuntime: true, execPath: '/Applications/TaiJi.app/Contents/MacOS/TaiJi' })
    expect(env[NODE_EXEC_ENV_KEY]).toBe('/Applications/TaiJi.app/Contents/MacOS/TaiJi')
    expect(env[NODE_EXEC_RUN_AS_NODE_KEY]).toBe('1')
    expect('ELECTRON_RUN_AS_NODE' in env).toBe(false)
    expect(env.PATH).toBe('/usr/bin')
    expect(base[NODE_EXEC_ENV_KEY]).toBeUndefined()
    expect(base.ELECTRON_RUN_AS_NODE).toBe('1')
  })

  it('普通 node 形态 runtime：注入 node execPath，同时剥除形态标记键与 ELECTRON_RUN_AS_NODE（覆盖 ambient 值）', () => {
    const env = applyNodeExecSpawnEnv(
      { PATH: '/usr/bin', ELECTRON_RUN_AS_NODE: '1', [NODE_EXEC_RUN_AS_NODE_KEY]: '1' },
      { isElectronRuntime: false, execPath: '/usr/local/bin/node' },
    )
    expect(env[NODE_EXEC_ENV_KEY]).toBe('/usr/local/bin/node')
    expect('ELECTRON_RUN_AS_NODE' in env).toBe(false)
    expect(NODE_EXEC_RUN_AS_NODE_KEY in env).toBe(false)
  })

  it('缺省参数取当前进程 process.execPath；ELECTRON_RUN_AS_NODE 恒删，形态标记仅 Electron 进程存在', () => {
    const env = applyNodeExecSpawnEnv({ ELECTRON_RUN_AS_NODE: '1' })
    expect(env[NODE_EXEC_ENV_KEY]).toBe(process.execPath)
    expect('ELECTRON_RUN_AS_NODE' in env).toBe(false)
    expect(NODE_EXEC_RUN_AS_NODE_KEY in env).toBe(process.versions.electron !== undefined)
  })
})

const piSessionLogMock = vi.hoisted(() => ({ write: vi.fn(), end: vi.fn() }))
vi.mock('../../logger.js', () => ({
  createPiSessionLog: () => piSessionLogMock,
  migratePiSessionLogTree: () => {},
  writePiCrashLog: vi.fn(),
  captureMemorySnapshot: () => ({ rss: 1, heapUsed: 2, heapTotal: 3, external: 4 }),
  isPiCrashLogEnabled: () => false,
  EPHEMERAL_SESSION_ID_PREFIX: 'ephemeral-',
  removeEphemeralSessionTree: () => {},
}))

vi.mock('node:child_process', async () =>
  (await import('../../../../test/helpers/rpc-client-mock')).childProcessModule())

vi.mock('@taiji/shared', async () =>
  // U3 起 rpc-client 经 infra/spawn-env 门面消费 shared 的 buildOutboundChildEnv；
  // mock 需保留真实导出（否则构建器为 undefined），仅收窄白名单前缀获得可控基座
  (await import('../../../../test/helpers/rpc-client-mock')).sharedModule())

vi.mock('@taiji/shared/paths', async () =>
  (await import('../../../../test/helpers/rpc-client-mock')).sharedPathsModule())

vi.mock('node:os', async () =>
  (await import('../../../../test/helpers/rpc-client-mock')).osModule())

vi.mock('../pi-paths.js', async () =>
  (await import('../../../../test/helpers/rpc-client-mock')).piPathsModule())

vi.mock('../pi-provider-store.js', async () =>
  (await import('../../../../test/helpers/rpc-client-mock')).piProviderStoreModule())

// 本文件只测 direct spawn 形态（mock 拦的是直接 spawn pi）：宿主注入的 holder socket
// env 会把带 sessionId 的 spawn 引到 holder 形态（tee/mkdir 真盘写入，mock 覆盖不到）——
// 强制 holderMode()='direct'，测试语义与 env 注入解耦。
vi.mock('../holder-process.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../holder-process.js')>()),
  holderMode: () => 'direct' as const,
}))

// ======================================================================
// ← src/__tests__/rpc-client-bundle.test.ts
// ======================================================================

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('rpc-client', () => {
// ════════════════ 来源: rpc-client-bash.test.ts ════════════════
describe('rpc-client-bash', () => {
  /**
   * RpcClient bash/abortBash 透传测试（composer-bash-execute W1）。
   *
   * 锁定：
   * - bash(command, excludeFromContext) → sendCommand('bash', {command[, excludeFromContext]})，
   *   excludeFromContext undefined 时不传该键（走 pi 默认），显式 true/false 时透传。
   * - 返回值归一为 PiBashResult（sendCommand 已归一 data ?? payload）。
   * - abortBash() → sendCommand('abort_bash')，无参数。
   *
   * 策略：RpcClient.sendCommand 是 protected，无法直接 spy。沿用 test/rpc-client.test.ts 的
   * mock node:child_process + readline 模式——捕获 stdin 写入的命令结构 + 投递伪造 pi response
   * 驱动 pending resolve。这样测的是真实 bash/abortBash 方法（不绕过实现）。
   *
   * 运行：npx vitest run src/__tests__/rpc-client-bash.test.ts
   */

  // ── Mocks（统一在文件顶层：vi.mock hoist 单源，见文件头）──

  // ── Tests ────────────────────────────────────────────────────────

  describe('RpcClient bash/abortBash 透传', () => {
    let client: RpcClient

    beforeEach(async () => {
      resetRpcClientMock()

      const { RpcClient } = await import('../rpc-client.js')
      client = new RpcClient({ cwd: '/project', sessionId: 's-bundle-1' })
      await client.start()
    })

    afterEach(async () => {
      try { await client.kill() } catch { /* noop */ }
      clearExitHandlers()
    })

    // T1: bash(command, false) → sendCommand('bash', {command, excludeFromContext:false})
    it('T1: bash("git status", false) → 写入 {type:"bash", command, excludeFromContext:false} + 返回值归一为 PiBashResult', async () => {
      const resultPromise = client.bash('git status', false)
      await Promise.resolve()

      const sent = lastWrittenJson()
      expect(sent.type).toBe('bash')
      expect(sent.command).toBe('git status')
      expect(sent.excludeFromContext).toBe(false)

      // pi 回 success + data（PiBashResult 结构），归一后应原样返回
      emitPiLine({
        type: 'response',
        id: sent.id,
        success: true,
        data: { output: 'nothing to commit', exitCode: 0, cancelled: false, truncated: false },
      })

      const result = await resultPromise
      expect(result).toEqual({
        output: 'nothing to commit',
        exitCode: 0,
        cancelled: false,
        truncated: false,
      })
    })

    // T2: bash(command) 不传第二参 → params 不含 excludeFromContext 键
    it('T2: bash("pwd") 不传 excludeFromContext → 写入的 params 不含 excludeFromContext 键', async () => {
      const resultPromise = client.bash('pwd')
      await Promise.resolve()

      const sent = lastWrittenJson()
      expect(sent.type).toBe('bash')
      expect(sent.command).toBe('pwd')
      // 关键：键不存在，走 pi 默认
      expect(sent).not.toHaveProperty('excludeFromContext')

      // 让 pending resolve
      emitPiLine({
        type: 'response',
        id: sent.id,
        success: true,
        data: { output: '/project', exitCode: 0, cancelled: false, truncated: false },
      })
      const result = await resultPromise
      expect(result.output).toBe('/project')
    })

    // T3: abortBash() → sendCommand('abort_bash')，无业务参数
    it('T3: abortBash() → 写入 {type:"abort_bash"}（无 command 等业务参数）', async () => {
      const resultPromise = client.abortBash()
      await Promise.resolve()

      const sent = lastWrittenJson()
      expect(sent.type).toBe('abort_bash')
      // abort_bash 无业务参数（不传 command）
      expect(sent).not.toHaveProperty('command')

      // 让 pending resolve
      emitPiLine({ type: 'response', id: sent.id, success: true, data: {} })
      await resultPromise
    })

    // T3b: bash(command, true) → excludeFromContext 透传 true（覆盖显式 true 分支）
    it('T3b: bash("ls", true) → 写入 excludeFromContext:true（显式 true 透传）', async () => {
      const resultPromise = client.bash('ls', true)
      await Promise.resolve()

      const sent = lastWrittenJson()
      expect(sent.excludeFromContext).toBe(true)

      emitPiLine({
        type: 'response',
        id: sent.id,
        success: true,
        data: { output: 'a\n', exitCode: 0, cancelled: false, truncated: false },
      })
      await resultPromise
    })
  })
});
// ════════════════ 来源: rpc-client-response-guard.test.ts ════════════════
describe('rpc-client-response-guard', () => {
  /**
   * RpcClient handleMessage resolve 检查回归测试（data-source-governance review findings #7）。
   *
   * 锁定：
   * - pi 0.84.1 新增 bash_execution_update 流事件复用发起 bash RPC 的 id 且先于 response 到达
   *   （node_modules @earendil-works/pi-coding-agent dist/core/agent-session.js:2210 executeBash
   *   onChunk 回调 `this._emit({ type: "bash_execution_update", id: options?.id, delta })`；
   *   docs/rpc.md:26「bash_execution_update events also include the id of their originating
   *   bash command」）。handleMessage 仅凭 id 命中 pending 就 resolve 会把首条 delta 误当
   *   response（真 response 到达时 pending 已删 → 真实 output 丢失，bash() shape guard 落
   *   [protocol error: malformed] fallback——`!` bash live 输出丢失事故的根因）。
   * - 检查：resolve 只认 type === 'response'（pi rpc-types.ts RpcResponse union 所有变体
   *   type:'response'）；非 response 的带 id 消息走 listener 路径（event-adapter NULL_EVENTS
   *   已登记 bash_execution_update 为 no-op）。
   *
   * 红性：删掉 handleMessage 的 type 检查后 T1 三条断言（pending 未被流事件 settle /
   * resolve 到真 response 的 output / 流事件进 listener）必红。
   *
   * 策略：与 rpc-client-bash.test.ts 同构——mock node:child_process + readline，捕获 stdin
   * 写入的命令 + emitPiLine 投递伪造 pi stdout 行，测真实 bash 方法与 handleMessage 分派。
   *
   * 运行：npx vitest run src/__tests__/rpc-client-response-guard.test.ts
   */

  // ── Mocks（统一在文件顶层：vi.mock hoist 单源，见文件头）──

  /** 等一个 macrotask，让 promise 的 settle 状态可观测（不用 fake timers——无 timer 断言需求） */
  async function nextMacrotask(): Promise<void> {
    await new Promise((r) => setTimeout(r, 0))
  }

  // ── Tests ────────────────────────────────────────────────────────

  describe('RpcClient handleMessage resolve 检查（type === "response"）', () => {
    let client: RpcClient

    beforeEach(async () => {
      resetRpcClientMock()

      const { RpcClient } = await import('../rpc-client.js')
      client = new RpcClient({ cwd: '/project', sessionId: 's-bundle-1' })
      await client.start()
    })

    afterEach(async () => {
      try { await client.kill() } catch { /* noop */ }
      clearExitHandlers()
    })

    // T1（核心红性）：带同 id 的非 response 消息（bash_execution_update）先到 + response 后到
    it('T1: bash_execution_update 先到不误 resolve；真 response 后到才 resolve，流事件进 listener', async () => {
      const events: PiMessage[] = []
      client.onEvent((e) => events.push(e))

      let settled = false
      const resultPromise = client.bash('pwd')
      void resultPromise.then(() => { settled = true })
      await Promise.resolve()

      const sent = lastWrittenJson()
      expect(sent.type).toBe('bash')

      // 1) 流事件先到（复用同一 RPC id，对齐 pi 0.84.1 agent-session.js:2210 的 emit 形态）
      emitPiLine({ type: 'bash_execution_update', id: sent.id, delta: '/Users/x\n' })
      await nextMacrotask()
      // pending 未被流事件 settle（删检查时此处红：首条 delta 已误 resolve）
      expect(settled).toBe(false)

      // 2) 真 response 后到 → resolve 到的是真 response（data.output 为真值而非 protocol error fallback）
      emitPiLine({
        type: 'response',
        command: 'bash',
        id: sent.id,
        success: true,
        data: { output: '/Users/x\n', exitCode: 0, cancelled: false, truncated: false },
      })
      const result = await resultPromise
      expect(result.output).toBe('/Users/x\n')
      expect(result.exitCode).toBe(0)

      // 3) 流事件走 listener 路径不吞（删检查时此处红：bash_execution_update 被 pending resolve 吞掉）。
      //    delta 是 pi 0.84.1 流事件顶层字段（PiMessage 宽类型未声明，运行时检查式断言）
      expect(
        events.some((e) => e.type === 'bash_execution_update' && e.id === sent.id
          && (e as { delta?: unknown }).delta === '/Users/x\n'),
      ).toBe(true)
    })

    // T2: 检查反向对照——response 消息仍走 pending resolve，不泄漏进 listener
    it('T2: response（带 pending id）resolve 后不进 onEvent listener', async () => {
      const events: PiMessage[] = []
      client.onEvent((e) => events.push(e))

      const resultPromise = client.bash('echo ok')
      await Promise.resolve()
      const sent = lastWrittenJson()

      emitPiLine({
        type: 'response',
        command: 'bash',
        id: sent.id,
        success: true,
        data: { output: 'ok\n', exitCode: 0, cancelled: false, truncated: false },
      })
      const result = await resultPromise
      expect(result.output).toBe('ok\n')
      expect(events.filter((e) => e.type === 'response')).toHaveLength(0)
    })

    // T3: 多条流事件（多次 delta）全部进 listener，pending 只被最终 response resolve
    it('T3: 多条 bash_execution_update 全部进 listener，pending 等最终 response', async () => {
      const events: PiMessage[] = []
      client.onEvent((e) => events.push(e))

      const resultPromise = client.bash('seq 1 3')
      await Promise.resolve()
      const sent = lastWrittenJson()

      emitPiLine({ type: 'bash_execution_update', id: sent.id, delta: '1\n' })
      emitPiLine({ type: 'bash_execution_update', id: sent.id, delta: '2\n' })
      emitPiLine({ type: 'bash_execution_update', id: sent.id, delta: '3\n' })
      emitPiLine({
        type: 'response',
        command: 'bash',
        id: sent.id,
        success: true,
        data: { output: '1\n2\n3\n', exitCode: 0, cancelled: false, truncated: false },
      })

      const result = await resultPromise
      expect(result.output).toBe('1\n2\n3\n')
      expect(events.filter((e) => e.type === 'bash_execution_update')).toHaveLength(3)
    })
  })
});
});

// ======================================================================
// ← src/__tests__/agent-settled-fanout.test.ts
// ======================================================================

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('agent-settled-fanout', () => {
describe('fanOutSettled', () => {
  let warnSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    // 吞掉 warn 输出防测试刷屏；断言其调用次数与内容（异常隔离的观测范围）
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    warnSpy.mockRestore()
  })

  it('全部订阅者收到同一 sessionId', () => {
    const a = vi.fn()
    const b = vi.fn()
    const listeners = new Set([a, b])

    fanOutSettled(listeners, 'sess-1')

    expect(a).toHaveBeenCalledTimes(1)
    expect(a).toHaveBeenCalledWith('sess-1')
    expect(b).toHaveBeenCalledTimes(1)
    expect(b).toHaveBeenCalledWith('sess-1')
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it('单订阅者抛错不阻断其余路径（异常隔离契约）', () => {
    const first = vi.fn(() => { throw new Error('delivery kernel exploded') })
    const second = vi.fn()
    const third = vi.fn()
    const listeners = new Set([first, second, third])

    // 不应向调用方抛出（interpret 批次不能因单个订阅者崩溃）
    expect(() => fanOutSettled(listeners, 'sess-1')).not.toThrow()

    // 抛错订阅者之后的路径照常收到分发
    expect(second).toHaveBeenCalledWith('sess-1')
    expect(third).toHaveBeenCalledWith('sess-1')
  })

  it('异常订阅者 warn 留痕（含错误对象，可观测）', () => {
    const boom = new Error('listener failed')
    const listeners = new Set([() => { throw boom }, () => {}])

    fanOutSettled(listeners, 'sess-1')

    expect(warnSpy).toHaveBeenCalledTimes(1)
    expect(warnSpy).toHaveBeenCalledWith('[runtime] agentSettled listener failed:', boom)
  })

  it('全部订阅者异常 → 每个各 warn 一次，不抛出', () => {
    const listeners = new Set([
      () => { throw new Error('a') },
      () => { throw new Error('b') },
    ])

    expect(() => fanOutSettled(listeners, 'sess-1')).not.toThrow()
    expect(warnSpy).toHaveBeenCalledTimes(2)
  })

    it('空订阅列表 → no-op 且不 warn', () => {
      fanOutSettled(new Set(), 'sess-1')
      expect(warnSpy).not.toHaveBeenCalled()
    })
  })
});

// ======================================================================
// ← src/__tests__/rpc-client-kill-failed.test.ts
// ======================================================================

describe('rpc-client-kill-failed', () => {
  /** EPERM 错误（Node 原生 kill 抛错形态）。 */
  function eperm(): Error {
    return Object.assign(new Error('kill EPERM'), { code: 'EPERM' })
  }

  /** 发起一个 pending RPC（不回响应）——pending reject 断言的挂钩。返回原始 promise：
   *  调用方不得 await 它（悬挂中），只挂断言。stdin 写是同步的，发出即可断言。 */
  function hangOnePending(client: RpcClient): Promise<unknown> {
    const pending: Promise<unknown> = client.bash('echo hi')
    expect(lastWrittenJson().type).toBe('bash')
    return pending
  }

  describe('RpcClient kill 失败语义（kill-failed 终态）', () => {
    let client: RpcClient

    beforeEach(async () => {
      resetRpcClientMock()
      const { RpcClient } = await import('../rpc-client.js')
      client = new RpcClient({ cwd: '/project', sessionId: 's-bundle-1' })
      await client.start()
    })

    afterEach(async () => {
      try { await client.kill() } catch { /* noop */ }
      clearExitHandlers()
    })

    it('kill EPERM → kill() reject（KillSignalError 诊断），pending 立即 reject 不悬挂', async () => {
      const pending = hangOnePending(client)
      // 先挂断言再触发（先例 rt2-hardening「proc error 路径 reject pending」：pending 的
      // reject 发生在 kill() 的微任务内，事后挂接会先产生 unhandled rejection）
      pending.catch(() => {}) // 预挂 rejection handler：reject 发生在 kill() 的微任务内，防 unhandled
      const pendingRejected = expect(pending).rejects.toThrow('pi process kill failed')
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      const restoreKillFail = makeKillFail(eperm())
      try {
        const killP = client.kill()
        await expect(killP).rejects.toMatchObject({ reason: 'permission-denied', errno: 'EPERM' })
        // kill-failed 转移驱动的 pending 收尾：错误文案带失败分型，与正常 kill 的
        // 'pi process killed' 可区分（设计 §3.2 要点 2）
        await expect(pending).rejects.toThrow('reason: permission-denied')
        await pendingRejected
        expect(errSpy.mock.calls.some((c) => String(c[0]).includes('kill failed'))).toBe(true)
      } finally {
        errSpy.mockRestore()
        restoreKillFail()
      }
    })

    it('kill-failed 后客户端不可用：sendCommand 出站拒绝', async () => {
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      const restoreKillFail = makeKillFail(eperm())
      try {
        await expect(client.kill()).rejects.toMatchObject({ reason: 'permission-denied' })
        // kill-failed 是终态：进程生死不可控，客户端整体不可用
        await expect(client.bash('echo again')).rejects.toThrow('pi process is not running')
      } finally {
        errSpy.mockRestore()
        restoreKillFail()
      }
    })

    it('kill-failed 后重复 kill → 幂等 no-op（吸收态入口短路，不重复 reject）', async () => {
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      const restoreKillFail = makeKillFail(eperm())
      try {
        await expect(client.kill()).rejects.toMatchObject({ reason: 'permission-denied' })
        // 第二次 kill：吸收态幂等成功返回（destroySession 与并发清理双调场景）
        await expect(client.kill()).resolves.toBeUndefined()
      } finally {
        errSpy.mockRestore()
        restoreKillFail()
      }
    })

    it('kill-failed 后迟到 exit：exitCallbacks 不通知（killed / kill-failed 终态抑制）+ 无双重收尾', async () => {
      const exits: Array<[number | null, string]> = []
      client.onExit((code, stderr) => { exits.push([code, stderr]) })
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      const restoreKillFail = makeKillFail(eperm())
      try {
        await expect(client.kill()).rejects.toMatchObject({ reason: 'permission-denied' })
        // 进程最终死亡（权限环境变化等）：exit 事件迟到到达
        emitProcExit(0)
        expect(exits).toEqual([]) // 主动杀令已下：死亡通知抑制（与 kill 成功路径同语义）
      } finally {
        errSpy.mockRestore()
        restoreKillFail()
      }
    })

    it('正常 kill 路径回归锁：成功后 exit 到达走 onExit 收尾（pending reject 文案可区分）', async () => {
      const pending = hangOnePending(client)
      // 先挂断言再触发（unhandled rejection 防护，同上）
      pending.catch(() => {}) // 预挂 rejection handler：reject 发生在 kill() 的微任务内，防 unhandled
      const pendingRejected = expect(pending).rejects.toThrow('pi process killed')
      await client.kill() // 缺省 mock「kill 即死」：微任务内 emit exit
      await pendingRejected
    })

    it('kill 成功路径：exit 收割落 killed 终态，exitCallbacks 不通知（与 kill-failed 同抑制语义）', async () => {
      const exits: Array<[number | null, string]> = []
      client.onExit((code, stderr) => { exits.push([code, stderr]) })
      await client.kill() // 缺省 mock「kill 即死」：微任务内 emit exit，killing → killed
      // 主动杀令收割的死亡不产生死亡通知（pending 收尾归 kill() 的 onExit rejectAll
      // 安全网——通知抑制判据由终态词承载：exited 只从 spawned 到达）
      expect(exits).toEqual([])
      expect(client.exited).toBe(true) // killed 是终态：客户端不可用
    })

    it('已自然退出后再 kill → 幂等 no-op（spawned→exited 的入口短路）', async () => {
      emitProcExit(1)
      expect(client.exited).toBe(true)
      await expect(client.kill()).resolves.toBeUndefined()
    })
  })

  describe('ProcessManager.destroySession kill 失败收编（PROCESS-LEAK-RISK 活路径）', () => {
    it('kill() reject（KillSignalError）→ catch 触发 LEAK-RISK warn，会话表清理完成，destroySession 正常返回', async () => {
      const { ProcessManager } = await import('../process-manager.js')
      const pm = new ProcessManager(tmpdir())
      const killErr = new KillSignalError(4321, 'permission-denied', 'EPERM', undefined)
      const fakeClient = {
        kill: vi.fn(async () => {
          throw killErr
        }),
      } as unknown as RpcClient
      // 反射注入 processes/clientToId（private 字段经 unknown 中转，runtime/test 惯例——
      // 先例 rpc-client-mock earlyFrameBufferOf）
      const internals = pm as unknown as {
        processes: Map<string, { client: RpcClient; cwd: string; createdAt: number }>
        clientToId: Map<RpcClient, string>
      }
      internals.processes.set('s-kill-failed', { client: fakeClient, cwd: '/p', createdAt: Date.now() })
      internals.clientToId.set(fakeClient, 's-kill-failed')

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        // kill 失败不炸 destroySession：会话清理照常完成，失败经 warn 上报（活路径——
        // 修复前 kill 恒 resolve，该 catch 是死代码）
        await expect(pm.destroySession('s-kill-failed')).resolves.toBeUndefined()
        expect(warnSpy.mock.calls.some((c) => String(c[0]).includes('PROCESS-LEAK-RISK'))).toBe(true)
        expect(internals.processes.size).toBe(0)
      } finally {
        warnSpy.mockRestore()
      }
    })
  })
});

// ======================================================================
// ← src/__tests__/rpc-client-rt2-hardening.test.ts
// ======================================================================

describe('rpc-client-rt2-hardening', () => {
  /** 等一个 macrotask，让 promise 的 settle 状态可观测 */
  async function nextMacrotask(): Promise<void> {
    await new Promise((r) => setTimeout(r, 0))
  }

  /** 发起 RPC 并伪造 pi 的 response 帧（resolve / reject 都经真实 sendCommand 路径） */
  async function respondWith(client: RpcClient, send: () => Promise<unknown>, frame: Record<string, unknown>): Promise<unknown> {
    const p = send()
    await Promise.resolve()
    const sent = lastWrittenJson()
    emitPiLine({ type: 'response', success: true, ...frame, id: sent.id })
    return p
  }

  describe('RpcClient RT-2 加固：listener 隔离（#3b）', () => {
    let client: RpcClient

    beforeEach(async () => {
      resetRpcClientMock()
      piSessionLogMock.end.mockClear()
      const { RpcClient } = await import('../rpc-client.js')
      client = new RpcClient({ cwd: '/project', sessionId: 's-bundle-1' })
      await client.start()
    })

    afterEach(async () => {
      try { await client.kill() } catch { /* noop */ }
      clearExitHandlers()
    })

    it('首个 listener 抛错不阻断后续 listener 收到本帧（隔离 + 留痕）', async () => {
      const received: PiMessage[] = []
      const throwing = vi.fn(() => { throw new Error('adapter boom') })
      client.onEvent(throwing)
      client.onEvent((msg) => { received.push(msg) })

      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        // 修复前：listener 抛错沿 emitPiLine 调用栈同步逃逸（本行直接 throw），后续
        // listener 丢帧且异常被 readline catch 误记「stdout parse error」
        emitPiLine({ type: 'queue_update', steering: ['a'], followUp: [] })
      } finally {
        errSpy.mockRestore()
      }

      expect(throwing).toHaveBeenCalledTimes(1)
      expect(received).toHaveLength(1)
      expect((received[0] as { type?: string }).type).toBe('queue_update')
    })

    it('隔离日志留痕（[rpc] listener threw）', async () => {
      client.onEvent(() => { throw new Error('boom-2') })
      client.onEvent(() => { /* 第二 listener 收帧即返 */ })

      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      emitPiLine({ type: 'status', status: 'idle' })
      const logged = errSpy.mock.calls.some((c) => String(c[0]).includes('listener threw'))
      errSpy.mockRestore()

      expect(logged).toBe(true)
    })
  })

  describe('RpcClient RT-2 加固：响应形状检查（#4）', () => {
    let client: RpcClient

    beforeEach(async () => {
      resetRpcClientMock()
      const { RpcClient } = await import('../rpc-client.js')
      client = new RpcClient({ cwd: '/project', sessionId: 's-bundle-1' })
      await client.start()
    })

    afterEach(async () => {
      try { await client.kill() } catch { /* noop */ }
      clearExitHandlers()
    })

    it('getCommands：data.commands 缺失 → reject malformed（不再折空数组）', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const p = client.getCommands()
      await expect(respondWith(client, () => p, { command: 'get_commands', data: {} })).rejects.toThrow(
        'getCommands: malformed response from pi (data.commands is not an array)',
      )
      warnSpy.mockRestore()
    })

    it('getCommands：data.commands 非数组 → reject malformed', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const p = client.getCommands()
      await expect(respondWith(client, () => p, { command: 'get_commands', data: { commands: 'nope' } })).rejects.toThrow(
        'getCommands: malformed response',
      )
      warnSpy.mockRestore()
    })

    it('getCommands：commands 合法空数组照常 resolve（协议异常与合法空值分流）', async () => {
      const p = client.getCommands()
      await expect(respondWith(client, () => p, { command: 'get_commands', data: { commands: [] } })).resolves.toEqual([])
    })

    it('getSessionStats：data 缺失 → reject malformed（不再折空对象）', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const p = client.getSessionStats()
      // 不带 data 键的 response（pi 协议异常形态）
      await expect(respondWith(client, () => p, { command: 'get_session_stats' })).rejects.toThrow(
        'getSessionStats: malformed response from pi (data is not an object)',
      )
      warnSpy.mockRestore()
    })

    it('getSessionStats：合法 stats 对象照常 resolve', async () => {
      const stats = { contextUsage: { tokens: null, contextWindow: 128000, percent: 0 } }
      const p = client.getSessionStats()
      await expect(respondWith(client, () => p, { command: 'get_session_stats', data: stats })).resolves.toEqual(stats)
    })

    // [C2 /compact 后台化] compact 形状检查三用例随 rpc-client.compact 退役（runtime 不再
    // 直调 pi 同步 compact RPC；压缩走内部命令 → smart-context 后台管理器）。
  })

  describe('RpcClient RT-2 加固：proc error terminate 出口（#6）', () => {
    let client: RpcClient

    beforeEach(async () => {
      resetRpcClientMock()
      piSessionLogMock.write.mockClear()
      piSessionLogMock.end.mockClear()
      const { RpcClient } = await import('../rpc-client.js')
      client = new RpcClient({ cwd: '/project', sessionId: 's-rt2-6' })
      await client.start()
    })

    afterEach(async () => {
      try { await client.kill() } catch { /* noop */ }
      clearExitHandlers()
    })

    it('proc error（spawn ENOENT 形态，无 exit）：_exited + exitCallbacks 通知 + piSessionLog.end', async () => {
      const exits: Array<[number | null, string]> = []
      client.onExit((code, stderr) => { exits.push([code, stderr]) })
      // 先写一帧 stdout，让 piSessionLog 处于「已开启」形态（end 断言有意义）
      emitPiLine({ type: 'status', status: 'idle' })
      expect(piSessionLogMock.write).toHaveBeenCalled()

      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      emitProcError(new Error('spawn pi ENOENT'))
      errSpy.mockRestore()

      // 修复前：只 rejectAll——exited 不置位、exitCallbacks 永不触发（spawn 失败无 exit
      // 事件）、piSessionLog fd 悬挂
      expect(client.exited).toBe(true)
      expect(exits).toHaveLength(1)
      expect(exits[0][0]).toBeNull() // process error 路径 code = null
      expect(piSessionLogMock.end).toHaveBeenCalled()
    })

    it('proc error 后 exit 再到场：exitCallbacks 通知恰好一次（幂等防双发）', async () => {
      const exits: Array<[number | null, string]> = []
      client.onExit((code, stderr) => { exits.push([code, stderr]) })

      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      emitProcError(new Error('spawn pi ENOENT'))
      // 运行中 error 后进程随后死亡（罕见形态）：exit 事件仍会到场
      emitProcExit(1)
      errSpy.mockRestore()

      expect(exits).toHaveLength(1) // 先到的 error 通知生效，exit 不双发
      expect(client.exited).toBe(true)
    })

    it('proc error 路径 reject pending RPC（不等超时）', async () => {
      const bashPromise = client.bash('echo hi')
      const expectation = expect(bashPromise).rejects.toThrow('pi process error: spawn pi ENOENT')
      await nextMacrotask() // sendCommand 已写 stdin、pending 已注册
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      emitProcError(new Error('spawn pi ENOENT'))
      errSpy.mockRestore()
      await expectation
    })
  })
});

// ======================================================================
// ← src/infra/pi/__tests__/rpc-client-disposition.test.ts
// ======================================================================

describe('rpc-client-disposition', () => {
  async function startClient(): Promise<RpcClient> {
    const client = new RpcClient()
    const startP = client.start()
    await vi.advanceTimersByTimeAsync(0)
    await startP
    return client
  }

  /** 注入 prompt 响应帧（id 与最后一条请求配对，形态对齐 pi rpc-mode success 构造）。 */
  function emitResponse(data: Record<string, unknown>): void {
    const { id } = lastWrittenJson()
    emitPiLine({ type: 'response', id, command: 'prompt', success: true, data })
  }

  describe('RpcClient disposition 出口挂载（B3 传递）', () => {
    beforeEach(() => {
      vi.useFakeTimers()
      resetRpcClientMock()
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      vi.spyOn(console, 'log').mockImplementation(() => {})
    })

    afterEach(() => {
      vi.useRealTimers()
      vi.restoreAllMocks()
    })

    // steer/followUp 是 sendCommand 薄包装（rpc-client 直通），与 prompt 共享同一出口挂载
    // ——参数化 (method, disposition) 单表覆盖三命令，失败消息可定位具体命令与值
    it.each<[method: 'prompt' | 'steer' | 'followUp', disposition: string]>([
      ['prompt', 'handled'],
      ['prompt', 'queued'],
      ['prompt', 'started'],
      ['steer', 'queued'],
      ['steer', 'handled'],
      ['followUp', 'queued'],
      ['followUp', 'handled'],
    ])('%s 响应 data.disposition=%s → msg.disposition（data 原样保留）', async (method, disposition) => {
      const client = await startClient()
      const p = client[method]('hello')
      emitResponse({ disposition, sessionId: 's1' })
      const msg = await p
      expect(msg.disposition).toBe(disposition)
      expect(msg.data).toEqual({ disposition, sessionId: 's1' })
      await client.kill()
    })

    it('响应无 disposition（pi 1.0.0 前 / 其余命令）：无键挂载，行为与现状一致', async () => {
      const client = await startClient()
      const p = client.prompt('hello')
      emitResponse({ sessionId: 's1' })
      const msg = await p
      expect(msg.disposition).toBeUndefined()
      expect(Object.prototype.hasOwnProperty.call(msg, 'disposition')).toBe(false)
      await client.kill()
    })

    it('非法值（协议漂移）：解析 undefined + warn，不 reject 不挂键', async () => {
      const warnSpy = vi.mocked(console.warn)
      const client = await startClient()
      const p = client.prompt('hello')
      emitResponse({ disposition: 'maybe' })
      const msg = await p
      expect(msg.disposition).toBeUndefined()
      expect(Object.prototype.hasOwnProperty.call(msg, 'disposition')).toBe(false)
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('disposition 非法值'))
      await client.kill()
    })
  })
});

// ─── card-09-2：跨会话 custom_message 内部命令桥（RPC 层帧形状 + fail-closed）───
describe('rpc-client-cross-session-custom', () => {
  let client: RpcClient

  beforeEach(async () => {
    resetRpcClientMock()
    const { RpcClient } = await import('../rpc-client.js')
    client = new RpcClient({ cwd: '/project' })
    await client.start()
  })

  afterEach(async () => {
    try { await client.kill() } catch { /* noop */ }
    clearExitHandlers()
  })

  it('命令已注册 → get_commands 探测后发 prompt 内部命令帧（base64 往返，无 streamingBehavior）', async () => {
    const payload = {
      content: 'line1\nline2',
      details: { kind: 'agent-cross-session-send', deliveryId: 'd-1' },
      deliverAs: 'steer' as const,
    }
    const p = client.sendCustomMessage(payload)
    await Promise.resolve()
    const probe = lastWrittenJson()
    expect(probe.type).toBe('get_commands')
    emitPiLine({
      type: 'response', id: probe.id, command: 'get_commands', success: true,
      data: { commands: [{ name: '__taiji_cross_session_send__', source: 'extension' }] },
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    const sent = lastWrittenJson()
    expect(sent.type).toBe('prompt')
    expect(sent.streamingBehavior).toBeUndefined()
    expect(sent.images).toBeUndefined()
    const encoded = String(sent.message).slice('/__taiji_cross_session_send__ '.length)
    expect(JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'))).toEqual(payload)
    emitPiLine({ type: 'response', id: sent.id, command: 'prompt', success: true, data: { disposition: 'handled' } })
    await expect(p).resolves.toMatchObject({ disposition: 'handled' })
  })

  it('命令未注册 → fail-closed，不发任何 prompt（绝不把 base64 当普通用户文本）', async () => {
    const p = client.sendCustomMessage({ content: 'secret', details: { deliveryId: 'd-2' } })
    await Promise.resolve()
    const probe = lastWrittenJson()
    emitPiLine({ type: 'response', id: probe.id, command: 'get_commands', success: true, data: { commands: [] } })
    await expect(p).rejects.toThrow(/fail-closed/)
    expect(lastWrittenJson().type).toBe('get_commands')
  })
})

// ======================================================================
// ← test/rpc-server-bundle.test.ts
// ======================================================================

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('rpc-client', () => {
// ════════════════ 来源: rpc-client.test.ts ════════════════
describe('rpc-client', () => {
  /**
   * RpcClient W1 单元测试（U1-U5）+ stdin stream error 处置（RT-2#1）。
   *
   * 覆盖 plan.json：
   * - U1: sendCommand 归一 payload→data
   * - U2: sendCommand 归一正常路径（data 优先，无副作用）
   * - U3: switchSession 写入 switch_session + sessionPath
   * - U4: sendExtensionUiResponse 走 sendRaw，pending 不增长
   * - U5: sendExtensionUiResponse 三种 payload 格式（cancelled/confirmed/value）
   *
   * 退役登记（ADR-0122 防御机制清查）：W3 超时语义（U8/U8b 迟到响应丢弃 / D3a
   * RpcTimeoutError 判别）随 RPC 墙钟超时机制整体删除。
   *
   * 测试策略：mock node:child_process 的 spawn，捕获 stdin 写入，并提供一个
   * emitLine 入口把伪造的 pi stdout JSONL 行投递给 RpcClient 的 line handler，
   * 从而驱动 pending resolve。这样不依赖真实 pi 进程。
   */

  // ── Mocks（2026-12-10 提至文件顶层：hoisting 要求，见文件头注释）──

  /** 读取 RpcClient 内部 pending 数（反射，仅测试用；U1 pi-rpc 收敛后经 registry 部件 pendingSize 只读侧）。 */
  function pendingSize(client: unknown): number {
    return (client as { pendingRegistry: { pendingSize: number } }).pendingRegistry.pendingSize
  }

  // ── Tests ──────────────────────────────────────────────────────────

  describe('RpcClient W1', () => {
    let client: RpcClient

    beforeEach(async () => {
      resetRpcClientMock()
      client = new RpcClient({ cwd: '/project' })
      await client.start()
    })

    afterEach(async () => {
      // kill 走 SIGTERM + 等待 exit；helper fakeProc 的 kill 即死语义微任务驱动 exit 清 pending
      try { await client.kill() } catch { /* noop */ }
      clearExitHandlers()
    })

    // ── U1: sendCommand 归一 payload→data ────────────────────────────
    it('U1: sendCommand resolves with data normalized from payload when data absent', async () => {
      // 通过 public getState 间接驱动 sendCommand('get_state')，捕获 nextId
      const statePromise = client.getState()
      // 等一拍让 sendCommand 写完 stdin 并注册 pending
      await Promise.resolve()

      // pi 回 {type:'response', id, success:true, payload:{foo:1}}（无 data）
      const sent = lastWrittenJson()
      emitPiLine({ type: 'response', id: sent.id, success: true, payload: { foo: 1 } })

      const state = await statePromise
      // 归一后 data === payload
      expect(state).toEqual({ foo: 1 })
    })

    // ── U2: sendCommand 归一正常路径（data 优先，无副作用）────────────
    it('U2: sendCommand resolves with data when both data present (data wins, no payload leak)', async () => {
      const statePromise = client.getState()
      await Promise.resolve()

      const sent = lastWrittenJson()
      // pi 回 data + payload 同时存在 → data 优先
      emitPiLine({
        type: 'response',
        id: sent.id,
        success: true,
        data: { bar: 2 },
        payload: { shouldNotWin: true },
      })

      const state = await statePromise
      expect(state).toEqual({ bar: 2 })
    })

    // ── U3: switchSession 写入 switch_session + sessionPath ───────────
    it('U3: switchSession writes {type:"switch_session", sessionPath} to stdin', async () => {
      const switchPromise = client.switchSession('/path/to/session')
      await Promise.resolve()

      const sent = lastWrittenJson()
      expect(sent.type).toBe('switch_session')
      expect(sent.sessionPath).toBe('/path/to/session')

      // 让 pi 回一个 success 让 promise resolve（switch_session 在 W1 仍走 sendCommand）
      emitPiLine({ type: 'response', id: sent.id, success: true, data: {} })
      await switchPromise
    })

    // ── U4: sendExtensionUiResponse 走 sendRaw，pending 不增长 ─────────
    it('U4: sendExtensionUiResponse writes via sendRaw (no pending entry created)', () => {
      const sizeBefore = pendingSize(client)

      client.sendExtensionUiResponse('req-1', true, 'confirm')

      const sent = lastWrittenJson()
      expect(sent.type).toBe('extension_ui_response')
      expect(sent.id).toBe('req-1')
      expect(sent.confirmed).toBe(true)

      expect(pendingSize(client)).toBe(sizeBefore)
    })

    // ── U5: sendExtensionUiResponse 三种 payload 格式 ─────────────────
    it('U5a: sendExtensionUiResponse(result=null, method=select) → {cancelled:true}', () => {
      client.sendExtensionUiResponse('r1', null, 'select')
      const sent = lastWrittenJson()
      expect(sent.id).toBe('r1')
      expect(sent.cancelled).toBe(true)
      expect(sent.confirmed).toBeUndefined()
      expect(sent.value).toBeUndefined()
    })

    it('U5b: sendExtensionUiResponse(result=true, method=confirm) → {confirmed:true}', () => {
      client.sendExtensionUiResponse('r2', true, 'confirm')
      const sent = lastWrittenJson()
      expect(sent.id).toBe('r2')
      expect(sent.confirmed).toBe(true)
      expect(sent.cancelled).toBeUndefined()
      expect(sent.value).toBeUndefined()
    })

    it('U5c: sendExtensionUiResponse(result="hello", method=input) → {value:"hello"}', () => {
      client.sendExtensionUiResponse('r3', 'hello', 'input')
      const sent = lastWrittenJson()
      expect(sent.id).toBe('r3')
      expect(sent.value).toBe('hello')
      expect(sent.confirmed).toBeUndefined()
      expect(sent.cancelled).toBeUndefined()
    })

    // [HISTORICAL] U5d「bridge 场景 {id, response} 包裹格式」用例已删除：旧 bridge 通道的
    // `{id, response}` 死分支随 bridge 重写清理（设计 bridge-rewrite-pi-0.84 §3.3-D6），
    // 唯一调用方（runtime 内部应答通道）已全改 JSON.stringify + 'select'（value 通道），该形态无
    // 生产调用方；该通道整体随 plugin-bridge 退役删除（pi1-disposition-chat-flow D7）。

    // ── U6: getSessionStats/getCommands 用归一后的 data（删 readRpcData 后仍工作） ──
    // [C2 /compact 后台化] compact 载体两用例随 rpc-client.compact 退役，data/payload 双形态
    // 归一覆盖由 U6c（getCommands，payload 形态）与 RT-2 getSessionStats 用例承载。
    it('U6a: getSessionStats returns normalized data (works without readRpcData)', async () => {
      const stats = { contextUsage: { tokens: 5, contextWindow: 128000 } }
      const p = client.getSessionStats()
      await Promise.resolve()
      const sent = lastWrittenJson()
      emitPiLine({
        type: 'response',
        id: sent.id,
        success: true,
        data: stats,
      })
      await expect(p).resolves.toEqual(stats)
    })

    it('U6b: getSessionStats returns data normalized from payload (data absent)', async () => {
      const stats = { contextUsage: { tokens: 6, contextWindow: 128000 } }
      const p = client.getSessionStats()
      await Promise.resolve()
      const sent = lastWrittenJson()
      emitPiLine({
        type: 'response',
        id: sent.id,
        success: true,
        payload: stats,
      })
      await expect(p).resolves.toEqual(stats)
    })

    it('U6c: getCommands returns normalized data.commands (含 sourceInfo 透传)', async () => {
      const p = client.getCommands()
      await Promise.resolve()
      const sent = lastWrittenJson()
      emitPiLine({
        type: 'response',
        id: sent.id,
        success: true,
        payload: {
          commands: [
            {
              name: 'cmd1',
              source: 'skill',
              sourceInfo: { path: '/proj/skills/cmd1/SKILL.md', source: 'skill', scope: 'project' },
            },
            { name: 'cmd2', source: 'builtin' },
          ],
        },
      })
      const result = await p
      expect(result).toEqual([
        {
          name: 'cmd1',
          source: 'skill',
          sourceInfo: { path: '/proj/skills/cmd1/SKILL.md', source: 'skill', scope: 'project' },
        },
        { name: 'cmd2', source: 'builtin' },
      ])
    })

    it('U6d: getSessionStats returns normalized data', async () => {
      const p = client.getSessionStats()
      await Promise.resolve()
      const sent = lastWrittenJson()
      emitPiLine({
        type: 'response',
        id: sent.id,
        success: true,
        data: { contextUsage: { tokens: 50, contextWindow: 1000, percent: 5 } },
      })
      const result = await p
      expect(result.contextUsage?.tokens).toBe(50)
    })

    // ── U7: setSessionName 写 set_session_name + name（W1 数据源治理）────
    it('U7a: setSessionName writes {type:"set_session_name", name} to stdin and resolves on success', async () => {
      const p = client.setSessionName('重构计划')
      await Promise.resolve()

      // 命令名与参数是 W1 接口契约锁定项（字面量 'set_session_name'，参数 { name }）
      const sent = lastWrittenJson()
      expect(sent.type).toBe('set_session_name')
      expect(sent.name).toBe('重构计划')

      emitPiLine({ type: 'response', id: sent.id, success: true, data: {} })
      await p
    })

    it('U7b: setSessionName rejects when pi responds success:false（success 检查对齐 sendCommand 约定）', async () => {
      const p = client.setSessionName('x')
      await Promise.resolve()
      const sent = lastWrittenJson()
      emitPiLine({ type: 'response', id: sent.id, success: false, error: 'pi internal error' })

      await expect(p).rejects.toThrow('pi internal error')
    })
  })

  // ── RT-2#1：stdin 流错误源头处置（同族 stdout/stderr 处置链）──────────

  describe('RpcClient stdin stream error 处置（RT-2#1）', () => {
    let client: RpcClient

    beforeEach(async () => {
      resetRpcClientMock()
      client = new RpcClient({ cwd: '/project' })
      await client.start()
    })

    afterEach(async () => {
      try { await client.kill() } catch { /* noop */ }
      clearExitHandlers()
    })

    it('stdin emit error → pending reject + 终态置位 + SIGKILL 自愈强杀', async () => {
      // 先注册一条 pending（挂起的 RPC，stream error 后必须被 reject 而非挂满超时）
      const commandPromise = client.sendCommand('get_state')
      await Promise.resolve()

      emitStdinError(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))

      // ① pending reject（消息含流名，可归因 stdin 而非「pi 无响应」）
      await expect(commandPromise).rejects.toThrow(/stdin stream error/)
      // ② 进程生命周期终态（后续 sendRaw / isAlive 立即可见死亡态；四态状态机的
      // exited / kill-failed 均为终态，经公开 exited getter 断言）
      expect(client.exited).toBe(true)
      // ③ 自愈强杀触发（SIGKILL 加速进程死亡，exit 为死亡通知唯一出口）
      expect(killSignals()).toContain('SIGKILL')
    })

    it('stdin error 后 sendRaw 返回 false（失败语义源头可观测，不落 uncaught-policy log-continue）', () => {
      emitStdinError(new Error('write after end'))

      expect(client.sendRaw('{"type":"ping"}')).toBe(false)
    })
  })

  // ── W3 S6：超时后迟到响应被丢弃，不当 event 广播（自 rpc-client-timeout.test.ts 并入）──
});
// ════════════════ 来源: rpc-client-early-frame-buffer.test.ts ════════════════
describe('rpc-client-early-frame-buffer', () => {
  /**
   * RpcClient 早期帧缓冲单元测试（early-frame-buffer 设计 D1-D6 / 实施计划 u-r1-frame-buffer）。
   *
   * 覆盖（验收 7 项）：
   * - R1-1 空窗帧入缓冲；首 listener 注册同步按序重放（顺序与 pi 输出序一致）；新帧随后直通
   * - R1-2 pending 命中的 response 帧不入缓冲（D2：与 listener 无关）
   * - R1-3 上限 256 drop-oldest + warn 恰好一次（不刷屏）
   * - R1-4 重放期间某帧 listener throw 单帧隔离，后续帧继续重放（D5）
   * - R1-5 缓冲一次性：关闭后 listeners 再空集（detach 形态），新帧直通丢弃、再注册不重放（r2 复审 S3）
   * - R1-6 第二个及后续 listener 注册不触发重放（现状 Set 语义）
   * - R1-7 既有直通行为回归：listeners 非空时多播 / response 优先 / timedOutIds 迟到帧丢弃，
   *   行为与改动前完全一致
   *
   * 测试策略与 rpc-client.test.ts / rpc-client-kill-sigcont.test.ts 一致：mock node:child_process
   * 的 spawn，emitPiLine 入口把伪造的 pi stdout JSONL 行投递给 RpcClient 的 stdout data
   * handler（LF-only 读取器分帧）。不依赖真实 pi 进程。mock 骨架与驱动 helpers 收敛
   * test/helpers/rpc-client-mock.ts。
   *
   * 运行：npx vitest run test/rpc-client-early-frame-buffer.test.ts
   */

  // 2026-12-10 去重：本段原带整套 vi.mock（并簇遗留），与文件顶层 mock 双注册——
  // 两套 mock factory 交错求值（importActual/动态 import 指向互相被 mock 的模块）在
  // coverage-gate 全收集形态下死锁 vitest fork（详见文件头注释）。mock 单源 = 顶层。


  // ── Helpers ────────────────────────────────────────────────────────

  /** getState 注册 pending 后以 response 帧回填并 resolve（R1-2 / R1-7b 共用装配；断言留在用例）。 */
  async function getStateAndReply(client: RpcClient, data: Record<string, unknown>): Promise<unknown> {
    const statePromise = client.getState()
    await Promise.resolve()
    const sent = lastWrittenJson()
    emitPiLine({ type: 'response', id: sent.id, success: true, data })
    return statePromise
  }

  // ── Tests ──────────────────────────────────────────────────────────

  describe('RpcClient 早期帧缓冲（early-frame-buffer D1-D6）', () => {
    let client: RpcClient
    let warnSpy: ReturnType<typeof vi.spyOn>
    let errorSpy: ReturnType<typeof vi.spyOn>

    beforeEach(async () => {
      resetRpcClientMock()
      // 缓冲溢出 warn / 重放隔离 error 走 console——spy 掉避免测试输出噪音，供次数断言
      warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

      client = new RpcClient({ cwd: '/project' })
      await client.start()
      // start 的 500ms startup 检查已结束，其注册的 exit handlers 已被 cleanup 移除
      clearExitHandlers()
    })

    afterEach(async () => {
      vi.useRealTimers()
      warnSpy.mockRestore()
      errorSpy.mockRestore()
      await killAndDriveExit(client)
    })

    // ── R1-1 空窗入缓冲 + 首注册同步按序重放（G3 全序）────────────────
    it('R1-1: 空窗帧入缓冲；首个 listener 注册时同步按序重放，之后新帧直通且不重复', () => {
      // 空窗：无 listener，pi 依次输出 3 帧（session_start → bridge:sync → bridge:event）
      const f1 = { type: 'session_start', payload: { sessionId: 's1' } }
      const f2 = { type: 'extension_ui_request', id: 'req_sync', payload: { method: 'select' } }
      const f3 = { type: 'extension_ui_request', id: 'req_event', payload: { method: 'select' } }
      emitPiLine(f1)
      emitPiLine(f2)
      emitPiLine(f3)
      expect(earlyFrameBufferOf(client).map((m) => m.type)).toEqual(['session_start', 'extension_ui_request', 'extension_ui_request'])

      // 首 listener 注册：重放发生在 onEvent 返回前（同步），顺序 = pi 输出序
      const received: PiMessage[] = []
      client.onEvent(collector(received))
      expect(received).toEqual([f1, f2, f3])

      // attach 后新帧直通（现状分支不变），不重复投递
      const f4 = { type: 'agent_start', payload: { sessionId: 's1' } }
      emitPiLine(f4)
      expect(received).toEqual([f1, f2, f3, f4])
    })

    // ── R1-2 pending 命中的 response 帧不入缓冲（D2）──────────────────
    it('R1-2: pending 命中的 response 帧走 resolve、不进缓冲（后续 listener 不收到它）', async () => {
      const state = await getStateAndReply(client, { sessionId: 'real-id' })
      expect(state).toEqual({ sessionId: 'real-id' })

      // response 帧未入缓冲：首 listener 注册后收到的重放为空
      const received: PiMessage[] = []
      client.onEvent(collector(received))
      expect(received).toHaveLength(0)
      expect(earlyFrameBufferOf(client)).toHaveLength(0)
    })

    // ── R1-3 上限 256 drop-oldest + warn 一次（D3）────────────────────
    it('R1-3: 超过 256 帧丢最旧、重放保留最近 256 帧窗口；warn 恰好一次不刷屏', () => {
      const TOTAL = 300
      for (let i = 1; i <= TOTAL; i++) emitPiLine(earlyFrame(i, true))

      // 超限丢最旧：缓冲保留最近 256 帧（f45..f300）
      expect(earlyFrameBufferOf(client)).toHaveLength(256)
      expect(earlyFrameBufferOf(client)[0]?.type).toBe('evt_45')
      expect(earlyFrameBufferOf(client)[255]?.type).toBe('evt_300')

      // warn 一次（第 257 帧首次超限时），后续 43 次 drop 静默
      expect(warnSpy).toHaveBeenCalledTimes(1)
      expect(String(warnSpy.mock.calls[0]?.[0])).toContain('256')

      // 重放 = 最近 256 帧连续窗口，序与 pi 输出序一致
      const received: PiMessage[] = []
      client.onEvent(collector(received))
      expect(received).toHaveLength(256)
      expect(received[0]?.type).toBe('evt_45')
      expect(received[255]?.type).toBe('evt_300')
    })

    // ── R1-4 重放 per-帧 throw 隔离（D5）──────────────────────────────
    it('R1-4: 重放中某帧 listener throw 不中断后续帧，也不炸到 onEvent 调用方', () => {
      emitPiLine({ type: 'session_start' })
      emitPiLine({ type: 'agent_start' })
      emitPiLine({ type: 'agent_end' })

      const received: PiMessage[] = []
      // 第 2 帧 throw：单帧隔离，重放继续、onEvent 正常返回
      expect(() => {
        client.onEvent((msg) => {
          if (msg.type === 'agent_start') throw new Error('interpret boom')
          received.push(msg)
        })
      }).not.toThrow()

      expect(received.map((m) => m.type)).toEqual(['session_start', 'agent_end'])
      expect(errorSpy).toHaveBeenCalledTimes(1)

      // 重放完成后缓冲已关闭，新帧照常直通
      emitPiLine({ type: 'turn_end' })
      expect(received.map((m) => m.type)).toEqual(['session_start', 'agent_end', 'turn_end'])
    })

    // ── R1-5 缓冲一次性：关闭后再空集不重放陈旧帧（r2 复审 S3）────────
    it('R1-5: 缓冲关闭后 listeners 再空集（detach 形态），新帧直通丢弃、再注册不重放', () => {
      emitPiLine({ type: 'session_start' })
      emitPiLine({ type: 'agent_start' })

      // 首注册：重放 2 帧 + 关闭缓冲
      const got1: PiMessage[] = []
      const off1 = client.onEvent(collector(got1))
      expect(got1.map((m) => m.type)).toEqual(['session_start', 'agent_start'])

      // detach：listeners 再空集（event-adapter detachSession 真实形态）
      off1()

      // 此刻新帧 = 直通丢弃（现状语义），不重新入缓冲
      emitPiLine({ type: 'agent_end' })
      expect(earlyFrameBufferOf(client)).toHaveLength(0)

      // 再注册（restore/fork 形态的首注册）：不重放陈旧帧（agent_end 已被丢弃，无帧可重放）
      const got2: PiMessage[] = []
      client.onEvent(collector(got2))
      expect(got2).toHaveLength(0)

      // 新 listener 只收未来帧
      emitPiLine({ type: 'turn_end' })
      expect(got2.map((m) => m.type)).toEqual(['turn_end'])
    })

    // ── R1-6 第二 listener 不重放（现状 Set 语义）─────────────────────
    it('R1-6: 第二个及后续 listener 注册不触发重放，只收注册之后的直通帧', () => {
      emitPiLine({ type: 'session_start' })
      emitPiLine({ type: 'agent_start' })

      const got1: PiMessage[] = []
      client.onEvent(collector(got1))
      // 首注册重放空窗帧
      expect(got1.map((m) => m.type)).toEqual(['session_start', 'agent_start'])

      // 第二注册：无重放（handoff-service ensureActive 到达形态）
      const got2: PiMessage[] = []
      client.onEvent(collector(got2))
      expect(got2).toHaveLength(0)

      // 直通多播：后续帧两个 listener 都收到（现状广播语义不变）
      emitPiLine({ type: 'agent_end' })
      expect(got1.map((m) => m.type)).toEqual(['session_start', 'agent_start', 'agent_end'])
      expect(got2.map((m) => m.type)).toEqual(['agent_end'])
    })

    // ── R1-7 既有直通行为回归（listeners 非空时与改动前一致）──────────
    it('R1-7a: listeners 非空时事件帧多播给全部 listener（现状语义不变）', () => {
      const got1: PiMessage[] = []
      const got2: PiMessage[] = []
      client.onEvent(collector(got1))
      client.onEvent(collector(got2))

      emitPiLine({ type: 'session_start', payload: { sessionId: 's1' } })
      emitPiLine({ type: 'extension_ui_request', id: 'req_sync', payload: { method: 'select' } })

      expect(got1).toHaveLength(2)
      expect(got2).toHaveLength(2)
      expect(got1[0]?.type).toBe('session_start')
      expect(got1[1]?.id).toBe('req_sync')
      expect(got2).toEqual(got1)
    })

    it('R1-7b: listeners 非空时 pending 命中的 response 仍优先 resolve、不广播给 listener', async () => {
      const got1: PiMessage[] = []
      client.onEvent(collector(got1))

      const state = await getStateAndReply(client, { sessionId: 'real-id' })
      expect(state).toEqual({ sessionId: 'real-id' })
      // response 帧未被当作 event 广播（改动前行为）
      expect(got1).toHaveLength(0)
    })

  })
});
});

// ======================================================================
// ← test/process-bundle.test.ts · 节 rpc-client-streaming-behavior
// ======================================================================

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('rpc-client-streaming-behavior', () => {
// ── Tests ──
describe('RpcClient.prompt streamingBehavior 透传（U1: session-delivery）', () => {
  let RpcClient: typeof import('../rpc-client.js').RpcClient

  beforeEach(async () => {
    resetRpcClientMock()
    vi.clearAllMocks()
    const mod = await import('../rpc-client.js')
    RpcClient = mod.RpcClient
  })

  /** 从 stdin.write 调用中解析最近一条 JSON 命令 */
  function lastWrittenCommand(): Record<string, unknown> {
    return lastWrittenJson()
  }

  /** 启动 client */
  async function startClient(): Promise<InstanceType<typeof RpcClient>> {
    const client = new RpcClient({ cwd: '/tmp', sessionId: 'test-sid' })
    await client.start()
    return client
  }

  /** 发 prompt 并返回 stdin.write 捕获的命令 JSON，同时自动发 RPC 响应 */
  async function promptAndCapture(
    client: InstanceType<typeof RpcClient>,
    content: string,
    images?: Array<{ data: string; mimeType: string }>,
    streamingBehavior?: 'steer' | 'followUp',
  ): Promise<Record<string, unknown>> {
    const promptPromise = client.prompt(content, images, streamingBehavior)

    const cmd = lastWrittenCommand()

    // 模拟 pi RPC 响应（D10：投给 stdout 的 LF-only 读取器 data 入口，整行 + \n）
    emitPiLine({ type: 'response', id: cmd.id, success: true })

    await promptPromise
    return cmd
  }

  it('U1: 不带 streamingBehavior 时字段不出现（非 undefined 字符串）', async () => {
    const client = await startClient()
    const cmd = await promptAndCapture(client, 'hello')

    expect(cmd.type).toBe('prompt')
    expect(cmd.message).toBe('hello')
    expect(cmd).not.toHaveProperty('streamingBehavior')
    expect(cmd).not.toHaveProperty('images')
  })

  it('U1: 带 streamingBehavior="steer" 时字段正确透传', async () => {
    const client = await startClient()
    const cmd = await promptAndCapture(client, 'steer me', undefined, 'steer')

    expect(cmd.type).toBe('prompt')
    expect(cmd.message).toBe('steer me')
    expect(cmd.streamingBehavior).toBe('steer')
    expect(cmd).not.toHaveProperty('images')
  })

  it('U1: 带 streamingBehavior="followUp" 时字段正确透传', async () => {
    const client = await startClient()
    const cmd = await promptAndCapture(client, 'follow up', undefined, 'followUp')

    expect(cmd.type).toBe('prompt')
    expect(cmd.message).toBe('follow up')
    expect(cmd.streamingBehavior).toBe('followUp')
  })

  it('U1: images + streamingBehavior 可独立组合', async () => {
    const client = await startClient()
    const images = [{ data: 'base64data', mimeType: 'image/png' }]
    const cmd = await promptAndCapture(client, 'with image', images, 'steer')

    expect(cmd.type).toBe('prompt')
    expect(cmd.message).toBe('with image')
    expect(cmd.images).toEqual([{ type: 'image', data: 'base64data', mimeType: 'image/png' }])
    expect(cmd.streamingBehavior).toBe('steer')
  })

  it('U1: 空 images 数组不传 images 字段 + streamingBehavior 仍透传', async () => {
    const client = await startClient()
    const cmd = await promptAndCapture(client, 'no images', [], 'followUp')

    expect(cmd.type).toBe('prompt')
    expect(cmd.message).toBe('no images')
    expect(cmd).not.toHaveProperty('images')
    expect(cmd.streamingBehavior).toBe('followUp')
  })

  it('U2: 端口签名 arity——prompt 接受 3 个参数（content, images?, streamingBehavior?）', () => {
    // 编译期类型测试：IPiEngine.prompt 的参数数量由 TypeScript 保证，
    // 运行期断言 RpcClient.prompt 的 length（3 = content + images + streamingBehavior）。
    // 第 4/5 参（SendCommandOptions maintenance / timeoutMs 不限时档）已随 ADR-0122
    // 防御机制清查退役（空闲回收与 RPC 墙钟整体删除），arity 由 5 回落为 3。
    const client = new RpcClient({ cwd: '/tmp', sessionId: 'arity-check' })
    expect(client.prompt.length).toBe(3)
  })

  it('U2: 端口签名 arity——只传 images 不传 streamingBehavior 时，images 透传但 streamingBehavior 不出现', async () => {
    const client = await startClient()
    const images = [{ data: 'img', mimeType: 'image/jpeg' }]
    const cmd = await promptAndCapture(client, 'image only', images)

    expect(cmd.type).toBe('prompt')
    expect(cmd.message).toBe('image only')
    expect(cmd.images).toEqual([{ type: 'image', data: 'img', mimeType: 'image/jpeg' }])
    expect(cmd).not.toHaveProperty('streamingBehavior')
  })
})
});
