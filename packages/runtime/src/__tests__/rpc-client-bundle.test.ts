import { tmpdir } from 'node:os';
import { KillSignalError } from '@zhushanwen/pi-rpc';
import { clearExitHandlers, emitPiLine, emitProcError, emitProcExit, lastWrittenJson, makeKillFail, resetRpcClientMock } from '../../test/helpers/rpc-client-mock';
import { RpcClient, type PiMessage } from '../infra/pi/rpc-client.js';
import { fanOutSettled } from '../services/session/agent-settled-fanout.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。

// RT-2#6 piSessionLog.end 断言需要拿到 mock 实例：单例 mock 对象（helper 的工厂每次
// 调用新建对象，测试侧拿不到引用）。logger 工厂取各成员并集面（createPiSessionLog 单例 +
// writePiCrashLog / migratePiSessionLogTree / captureMemorySnapshot / isPiCrashLogEnabled /
// EPHEMERAL_SESSION_ID_PREFIX / removeEphemeralSessionTree，覆盖 rpc-client 与
// process-manager 的 import 面）——全文件唯一 logger mock，各成员源文件的分节声明已并入此处。
const piSessionLogMock = vi.hoisted(() => ({ write: vi.fn(), end: vi.fn() }))
vi.mock('../infra/logger.js', () => ({
  createPiSessionLog: () => piSessionLogMock,
  migratePiSessionLogTree: () => {},
  writePiCrashLog: vi.fn(),
  captureMemorySnapshot: () => ({ rss: 1, heapUsed: 2, heapTotal: 3, external: 4 }),
  isPiCrashLogEnabled: () => false,
  EPHEMERAL_SESSION_ID_PREFIX: 'ephemeral-',
  removeEphemeralSessionTree: () => {},
}))

// ======================================================================
// ← src/__tests__/rpc-client.test.ts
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

  // ── Mocks（工厂单源在 test/helpers/rpc-client-mock.ts，vi.mock 声明留本文件——路径按本文件解析）──

  vi.mock('node:child_process', async () =>
    (await import('../../test/helpers/rpc-client-mock')).childProcessModule())

  // D10 后 stdout 分帧走 rpc-client 自实现的 LF-only 读取器（同模块直调，无法从模块边界 mock）。
  // 测试在 fake stdout 上桥接 'data' handler，emitPiLine 直投「整行 + \n」由读取器分帧；
  // LF-only 分帧行为由 rpc-client-lf-framing.test.ts 专项覆盖。

  vi.mock('@taiji/shared', async () =>
    // U3 起 rpc-client 经 infra/spawn-env 门面消费 shared 的 buildOutboundChildEnv；
    // mock 需保留真实导出（否则构建器为 undefined），仅收窄白名单前缀获得可控基座
    (await import('../../test/helpers/rpc-client-mock')).sharedModule())

  vi.mock('@taiji/shared/paths', async () =>
    (await import('../../test/helpers/rpc-client-mock')).sharedPathsModule())

  vi.mock('node:os', async () =>
    (await import('../../test/helpers/rpc-client-mock')).osModule())

  vi.mock('../infra/pi/pi-paths.js', async () =>
    (await import('../../test/helpers/rpc-client-mock')).piPathsModule())

  vi.mock('../infra/pi/pi-provider-store.js', async () =>
    (await import('../../test/helpers/rpc-client-mock')).piProviderStoreModule())

  // 本 bundle 只测 direct spawn 形态（mock 拦的是直接 spawn pi）：宿主注入的 holder socket
  // env 会把带 sessionId 的 spawn 引到 holder 形态（tee/mkdir 真盘写入，mock 覆盖不到）——
  // 强制 holderMode()='direct'，测试语义与 env 注入解耦。
  vi.mock('../infra/pi/holder-process.js', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../infra/pi/holder-process.js')>()),
    holderMode: () => 'direct' as const,
  }))

  // logger mock 已并入文件顶的并集工厂（本节原 loggerModule() 声明移除，避免分节重复）

  // ── Tests ────────────────────────────────────────────────────────

  describe('RpcClient bash/abortBash 透传', () => {
    let client: RpcClient

    beforeEach(async () => {
      resetRpcClientMock()

      const { RpcClient } = await import('../infra/pi/rpc-client.js')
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

  // ── Mocks（工厂单源在 test/helpers/rpc-client-mock.ts，vi.mock 声明留本文件——路径按本文件解析）──

  vi.mock('node:child_process', async () =>
    (await import('../../test/helpers/rpc-client-mock')).childProcessModule())

  // D10 后 stdout 分帧走 rpc-client 自实现的 LF-only 读取器（同模块直调，无法从模块边界 mock）。
  // 测试在 fake stdout 上桥接 'data' handler，emitPiLine 直投「整行 + \n」由读取器分帧；
  // LF-only 分帧行为由 rpc-client-lf-framing.test.ts 专项覆盖。

  vi.mock('@taiji/shared', async () =>
    // U3 起 rpc-client 经 infra/spawn-env 门面消费 shared 的 buildOutboundChildEnv；
    // mock 需保留真实导出（否则构建器为 undefined），仅收窄白名单前缀获得可控基座
    (await import('../../test/helpers/rpc-client-mock')).sharedModule())

  vi.mock('@taiji/shared/paths', async () =>
    (await import('../../test/helpers/rpc-client-mock')).sharedPathsModule())

  vi.mock('node:os', async () =>
    (await import('../../test/helpers/rpc-client-mock')).osModule())

  vi.mock('../infra/pi/pi-paths.js', async () =>
    (await import('../../test/helpers/rpc-client-mock')).piPathsModule())

  vi.mock('../infra/pi/pi-provider-store.js', async () =>
    (await import('../../test/helpers/rpc-client-mock')).piProviderStoreModule())

  // 本 bundle 只测 direct spawn 形态（mock 拦的是直接 spawn pi）：宿主注入的 holder socket
  // env 会把带 sessionId 的 spawn 引到 holder 形态（tee/mkdir 真盘写入，mock 覆盖不到）——
  // 强制 holderMode()='direct'，测试语义与 env 注入解耦。
  vi.mock('../infra/pi/holder-process.js', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../infra/pi/holder-process.js')>()),
    holderMode: () => 'direct' as const,
  }))

  // logger mock 已并入文件顶的并集工厂（本节原 loggerModule() 声明移除，避免分节重复）

  /** 等一个 macrotask，让 promise 的 settle 状态可观测（不用 fake timers——无 timer 断言需求） */
  async function nextMacrotask(): Promise<void> {
    await new Promise((r) => setTimeout(r, 0))
  }

  // ── Tests ────────────────────────────────────────────────────────

  describe('RpcClient handleMessage resolve 检查（type === "response"）', () => {
    let client: RpcClient

    beforeEach(async () => {
      resetRpcClientMock()

      const { RpcClient } = await import('../infra/pi/rpc-client.js')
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
      const { RpcClient } = await import('../infra/pi/rpc-client.js')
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
      const { ProcessManager } = await import('../infra/pi/process-manager.js')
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
      const { RpcClient } = await import('../infra/pi/rpc-client.js')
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
      const { RpcClient } = await import('../infra/pi/rpc-client.js')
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
      const { RpcClient } = await import('../infra/pi/rpc-client.js')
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
    const { RpcClient } = await import('../infra/pi/rpc-client.js')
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
