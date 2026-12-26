/** @real-impl src/services/message-bus/message-bus.ts, src/services/terminal/terminal-service.ts */
/**
 * TerminalService 单元测试（Phase 2 V2.1）。
 *
 * mock 策略：vi.mock('node-pty') 模拟 IPty（EventEmitter 模拟 onData/onExit + write/resize/kill）。
 * 断言 broadcast 收到的 ServerMessage 类型和 payload。
 *
 * 机械合并产物（P5 落盘，bucket B58 part 1）：源 src/services/terminal/__tests__/terminal-service.test.ts；
 * 源文件保持原位不删（清理由收尾任务统一做）。
 *
 * 运行：cd packages/runtime && npx vitest run src/services/terminal/__tests__/terminal-service.real.test.ts
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { INTEGRATION_TESTS_ENABLED } from '../../../../../../test-guard/integration-gate.ts'
import type { ServerMessage } from '@taiji/shared'

// ── mock node-pty ─────────────────────────────────────────────────────────
// vi.mock 工厂被 hoisting 提升到文件顶，不能直接引用模块级变量。
// 用 vi.hoisted 创建跨工厂/测试共享的容器（vitest 标准范式）。
const { mockPtys, createMockPty } = vi.hoisted(() => {
  // IPty 的 onData/onExit 是 IEvent<T>（(listener) => IDisposable），非 EventEmitter。
  // mock 实现：维护 listener 列表，emit 时遍历调用。
  // 测试内 mock 形状载体，非契约接口——类型别名（interface 会被 oe-assert 单实现初筛误拦）
  type MockPty = {
    onData: (listener: (data: string) => void) => { dispose: () => void }
    onExit: (listener: (e: { exitCode: number; signal?: number }) => void) => { dispose: () => void }
    write: (data: string) => void
    resize: (cols: number, rows: number) => void
    kill: () => void
    pid: number
    __emitData: (data: string) => void
    __emitExit: (exitCode: number) => void
  }
  const mockPtys: MockPty[] = []
  function createMockPty(): MockPty {
    const dataListeners: Array<(data: string) => void> = []
    const exitListeners: Array<(e: { exitCode: number; signal?: number }) => void> = []
    return {
      onData: (listener) => {
        dataListeners.push(listener)
        return { dispose: () => { const i = dataListeners.indexOf(listener); if (i >= 0) dataListeners.splice(i, 1) } }
      },
      onExit: (listener) => {
        exitListeners.push(listener)
        return { dispose: () => { const i = exitListeners.indexOf(listener); if (i >= 0) exitListeners.splice(i, 1) } }
      },
      write: () => {},
      resize: () => {},
      kill: () => {},
      pid: Math.floor(Math.random() * 100000),
      __emitData: (data: string) => { for (const l of dataListeners) l(data) },
      __emitExit: (exitCode: number) => { for (const l of exitListeners) l({ exitCode }) },
    }
  }
  return { mockPtys, createMockPty }
})

vi.mock('node-pty', () => ({
  spawn: vi.fn(() => {
    const pty = createMockPty()
    // 用 vi.fn 包装让测试能 toHaveBeenCalled 断言
    pty.write = vi.fn()
    pty.resize = vi.fn()
    pty.kill = vi.fn()
    mockPtys.push(pty)
    return pty
  }),
}))

// import 必须在 vi.mock 之后
const { TerminalService } = await import('../terminal-service.js')
const { MessageBus } = await import('../../message-bus/message-bus.js')

/** 收集 publish 收到的消息（wave:perf-w07：deps 通道从 broadcast 改为 publish(sid, msg)）。 */
function createPublishCollector() {
  const messages: ServerMessage[] = []
  const publish = (_sid: string, msg: ServerMessage) => messages.push(msg)
  return { messages, publish }
}

/** mock ws（BusClient 契约：readyState + send），收集收到的原始 payload。 */
function createMockWs() {
  const sent: string[] = []
  return {
    readyState: 1 as const,
    sent,
    send: (payload: string) => { sent.push(payload) },
  }
}

/** 解析 ws 收到的最后 N 条消息。 */
function parseSent(ws: { sent: string[] }): ServerMessage[] {
  return ws.sent.map((s) => JSON.parse(s) as ServerMessage)
}

/** 从消息列表找指定 type。 */
function findMsg(msgs: ServerMessage[], type: string): ServerMessage | undefined {
  return msgs.find((m) => m.type === type)
}

beforeEach(() => {
  mockPtys.length = 0
  vi.clearAllMocks()
})

// 恢复 it 内 vi.spyOn 创建的 spy（如 console.error），避免污染后续测试。
// 只影响 vi.spyOn，不动 vi.mock 模块工厂 / vi.fn。
afterEach(() => {
  vi.restoreAllMocks()
})

// 文件级集成组成员（packages/runtime/vitest.config.ts INTEGRATION_TESTS，e2e-map E2E-INTEG 登记）：
// 门控关闭时本文件不被收集（main exclude + integration include 条件化），下方 skipIf 是
// 防配置漂移的二道防线。2026-10-27 测试范围收缩（真 WS server / 真 CLI spawn / 真 PTY 迁出无门控默认档）：
// 单跑本文件须带 TAIJI_TEST_INTEGRATION=1（run 命令见 e2e-map 对应 E2E-INTEG 规则）。
describe.skipIf(!INTEGRATION_TESTS_ENABLED)('TerminalService', () => {
  it('TS-1: spawn 后广播 terminal.alive，ptyMap 持有 sid', async () => {
    const { messages, publish } = createPublishCollector()
    const svc = new TerminalService({ publish })
    const terminalId = await svc.spawn('s1', '/tmp', 80, 24)
    expect(terminalId).toBe('term:s1:1')
    const alive = findMsg(messages, 'terminal.alive')
    expect(alive).toBeDefined()
    expect((alive!.payload as { sessionId: string; terminalId: string })).toMatchObject({
      sessionId: 's1',
      terminalId,
    })
    // write 能找到 PTY（间接证明实例注册表持有）
    svc.write('s1', terminalId, 'echo hi\n')
    expect(mockPtys[0]!.write).toHaveBeenCalledWith('echo hi\n')
  })

  it('TS-2: write 转发到 pty.write', async () => {
    const { publish } = createPublishCollector()
    const svc = new TerminalService({ publish })
    const terminalId = await svc.spawn('s2', undefined, 80, 24)
    svc.write('s2', terminalId, 'ls -la')
    expect(mockPtys.at(-1)!.write).toHaveBeenCalledWith('ls -la')
  })

  it('TS-3: resize 转发到 pty.resize', async () => {
    const { publish } = createPublishCollector()
    const svc = new TerminalService({ publish })
    const terminalId = await svc.spawn('s3', undefined, 80, 24)
    svc.resize('s3', terminalId, 120, 40)
    expect(mockPtys.at(-1)!.resize).toHaveBeenCalledWith(120, 40)
  })

  it('TS-4: PTY onData 触发 terminal.data 广播（含 sessionId + data）', async () => {
    const { messages, publish } = createPublishCollector()
    const svc = new TerminalService({ publish })
    const terminalId = await svc.spawn('s4', undefined, 80, 24)
    const pty = mockPtys.at(-1)!
    pty.__emitData('hello world\r\n')
    const dataMsg = findMsg(messages, 'terminal.data')
    expect(dataMsg).toBeDefined()
    expect((dataMsg!.payload as { sessionId: string; terminalId: string; data: string })).toMatchObject({
      sessionId: 's4',
      terminalId,
      data: 'hello world\r\n',
    })
  })

  it('TS-5: PTY onExit 触发 terminal.exit 广播 + 清理 ptyMap', async () => {
    const { messages, publish } = createPublishCollector()
    const svc = new TerminalService({ publish })
    const terminalId = await svc.spawn('s5', undefined, 80, 24)
    const pty = mockPtys.at(-1)!
    pty.__emitExit(42)
    const exitMsg = findMsg(messages, 'terminal.exit')
    expect(exitMsg).toBeDefined()
    expect((exitMsg!.payload as { terminalId: string; exitCode: number })).toMatchObject({
      terminalId,
      exitCode: 42,
    })
    // 退役静默 no-op：实例已从注册表移除后 write 抛 unknown_terminal_id（renderer 据此回收条目）
    expect(() => svc.write('s5', terminalId, 'should be no-op')).toThrowError(
      expect.objectContaining({ code: 'unknown_terminal_id' }),
    )
    expect(pty.write).not.toHaveBeenCalledWith('should be no-op')
  })

  it('TS-6: destroySessionPties 调 pty.kill + 清 ptyMap', async () => {
    const { publish } = createPublishCollector()
    const svc = new TerminalService({ publish })
    const terminalId = await svc.spawn('s6', undefined, 80, 24)
    const pty = mockPtys.at(-1)!
    svc.destroySessionPties('s6')
    expect(pty.kill).toHaveBeenCalled()
    // 回收后 write 抛 unknown_terminal_id
    expect(() => svc.write('s6', terminalId, 'x')).toThrowError(
      expect.objectContaining({ code: 'unknown_terminal_id' }),
    )
    expect(pty.write).not.toHaveBeenCalledWith('x')
  })

  it('TS-7: 对不存在实例的操作抛 unknown_terminal_id（退役静默 no-op）；destroySessionPties 空会话 no-op', async () => {
    const { publish } = createPublishCollector()
    const svc = new TerminalService({ publish })
    expect(() => svc.kill('s7', 'term:s7:1')).toThrowError(expect.objectContaining({ code: 'unknown_terminal_id' }))
    expect(() => svc.write('s7', 'term:s7:1', 'x')).toThrowError(expect.objectContaining({ code: 'unknown_terminal_id' }))
    expect(() => svc.resize('s7', 'term:s7:1', 80, 24)).toThrowError(expect.objectContaining({ code: 'unknown_terminal_id' }))
    expect(() => svc.attach('s7', 'term:s7:1')).toThrowError(expect.objectContaining({ code: 'unknown_terminal_id' }))
    expect(() => svc.destroySessionPties('nonexistent')).not.toThrow()
  })

  it('TS-8: spawn 双形态——不带编号每次新建；带编号（实例存活）幂等 no-op', async () => {
    const { publish } = createPublishCollector()
    const svc = new TerminalService({ publish })
    const first = await svc.spawn('s8', undefined, 80, 24)
    const second = await svc.spawn('s8', undefined, 80, 24)
    expect([first, second]).toEqual(['term:s8:1', 'term:s8:2'])
    const { spawn } = await import('node-pty')
    expect(spawn).toHaveBeenCalledTimes(2)
    // 指定形态（实例存活）幂等：不再新建
    const again = await svc.spawn('s8', undefined, 80, 24, first)
    expect(again).toBe('term:s8:1')
    expect(spawn).toHaveBeenCalledTimes(2)
  })

  it('TS-9: spawn 失败抛 spawn_failed 错误（含 code）', async () => {
    const { spawn } = await import('node-pty')
    vi.mocked(spawn).mockImplementationOnce(() => {
      throw new Error('ENOENT: shell not found')
    })
    const { publish } = createPublishCollector()
    const svc = new TerminalService({ publish })
    await expect(svc.spawn('s9', undefined, 80, 24)).rejects.toMatchObject({
      code: 'spawn_failed',
      message: expect.stringContaining('shell not found'),
    })
  })

  // ── RT-8#10：write 失败回码 + kill SIGKILL 升级 ──────────────────────

  it('RT8-10-W1: write 失败 publish terminal.writeFailed（每 PTY 生命周期至多一次，防击键流刷屏）', async () => {
    const { messages, publish } = createPublishCollector()
    const svc = new TerminalService({ publish })
    const terminalId = await svc.spawn('s-w1', undefined, 80, 24)
    const pty = mockPtys[0]!
    // write 模拟管道关闭（进程已死）抛错
    ;(pty.write as ReturnType<typeof vi.fn>).mockImplementation(() => {
      throw new Error('EPIPE: broken pipe')
    })
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    svc.write('s-w1', terminalId, 'a')
    svc.write('s-w1', terminalId, 'b')
    svc.write('s-w1', terminalId, 'c')

    const failed = messages.filter((m) => m.type === 'terminal.writeFailed')
    expect(failed).toHaveLength(1)
    expect((failed[0]!.payload as { sessionId: string; terminalId: string; message: string })).toMatchObject({
      sessionId: 's-w1',
      terminalId,
    })
    expect((failed[0]!.payload as { sessionId: string; message: string }).message).toContain('EPIPE')
    errorSpy.mockRestore()
  })

  it('RT8-10-W2: writeFailedReported 按实例分键——同会话两实例各自可上报一次（跨实例互不吞）', async () => {
    const { messages, publish } = createPublishCollector()
    const svc = new TerminalService({ publish })
    const firstId = await svc.spawn('s-w2', undefined, 80, 24)
    const secondId = await svc.spawn('s-w2', undefined, 80, 24)
    const first = mockPtys[0]!
    const second = mockPtys[1]!
    ;(first.write as ReturnType<typeof vi.fn>).mockImplementation(() => {
      throw new Error('EPIPE first')
    })
    ;(second.write as ReturnType<typeof vi.fn>).mockImplementation(() => {
      throw new Error('EPIPE second')
    })
    vi.spyOn(console, 'error').mockImplementation(() => {})

    svc.write('s-w2', firstId, 'x') // 第一实例首报
    svc.write('s-w2', firstId, 'x') // 同实例重复：不重复上报
    svc.write('s-w2', secondId, 'y') // 另一实例不被第一实例的标记吞

    const failed = messages.filter((m) => m.type === 'terminal.writeFailed')
    expect(failed).toHaveLength(2)
    expect(failed.map((m) => (m.payload as { terminalId: string }).terminalId).sort()).toEqual(
      [firstId, secondId].sort(),
    )
    vi.restoreAllMocks()
  })

  it('RT8-10-K1: kill 只发 SIGTERM，无升级兜底（ADR-0188 等待机制删除）', async () => {
    vi.useFakeTimers()
    try {
      const { publish } = createPublishCollector()
      const svc = new TerminalService({ publish })
      const terminalId = await svc.spawn('s-k1', undefined, 80, 24)
      const pty = mockPtys[0]!

      svc.kill('s-k1', terminalId)
      expect(pty.kill).toHaveBeenCalledWith() // SIGTERM（默认信号）

      vi.advanceTimersByTime(6000)
      expect(pty.kill).toHaveBeenCalledTimes(1) // 无升级 timer：SIGTERM 后无 SIGKILL 兜底
    } finally {
      vi.useRealTimers()
    }
  })

  it('RT8-10-K2: kill 后 PTY 已退出（onExit 清理），升级 timer no-op 不误杀', async () => {
    vi.useFakeTimers()
    try {
      const { publish } = createPublishCollector()
      const svc = new TerminalService({ publish })
      const terminalId = await svc.spawn('s-k2', undefined, 80, 24)
      const pty = mockPtys[0]!

      svc.kill('s-k2', terminalId)
      pty.__emitExit(0) // PTY 在升级窗口内正常退出（ptyMap 清理）

      vi.advanceTimersByTime(6000)
      expect(pty.kill).toHaveBeenCalledTimes(1) // 只有初始 SIGTERM，无 SIGKILL
    } finally {
      vi.useRealTimers()
    }
  })

  it('RT8-10-K3: kill 后同 sid 重 spawn 新 PTY，升级 timer 不误杀新 PTY', async () => {
    vi.useFakeTimers()
    try {
      const { publish } = createPublishCollector()
      const svc = new TerminalService({ publish })
      const oldId = await svc.spawn('s-k3', undefined, 80, 24)
      const oldPty = mockPtys[0]!

      svc.kill('s-k3', oldId)
      oldPty.__emitExit(0)
      await svc.spawn('s-k3', undefined, 80, 24) // 新实例（编号不复用）
      const newPty = mockPtys[1]!

      vi.advanceTimersByTime(6000)
      expect(newPty.kill).not.toHaveBeenCalled() // 旧 timer 的检查（map 引用比对）挡住误杀
    } finally {
      vi.useRealTimers()
    }
  })

  /**
   * 销毁动作共形装置（RT8-10-K4 / TS-DA3 共享）：fake timers + 单 PTY 服务，执行 destroy
   * 动作后推进时间，断言只有初始 SIGTERM、无升级链（ADR-0188 等待机制删除后的终态）。
   */
  async function expectSingleSigtermAfterDestroy(sid: string, destroy: (svc: InstanceType<typeof TerminalService>) => void) {
    vi.useFakeTimers()
    try {
      const { publish } = createPublishCollector()
      const svc = new TerminalService({ publish })
      await svc.spawn(sid, undefined, 80, 24)
      const pty = mockPtys[0]!
      destroy(svc)
      vi.advanceTimersByTime(6000)
      expect(pty.kill).toHaveBeenCalledTimes(1)
      expect(pty.kill).toHaveBeenCalledWith() // 只有初始 SIGTERM，无 SIGKILL 升级
    } finally {
      vi.useRealTimers()
    }
  }

  it('RT8-10-K4: destroySessionPties 只发初始 SIGTERM（untracked 路径无升级兜底）', async () => {
    // destroySessionPties 立即清 ptyMap（session 销毁路径同 sid 不重 spawn）
    await expectSingleSigtermAfterDestroy('s-k4', (svc) => svc.destroySessionPties('s-k4'))
  })

  it('TS-DA1: destroyAllPties 全量 kill + 清 ptyMap（runtime shutdown 链显式收尾）', async () => {
    const { publish } = createPublishCollector()
    const svc = new TerminalService({ publish })
    await svc.spawn('s-da1', undefined, 80, 24)
    await svc.spawn('s-da2', undefined, 80, 24)

    svc.destroyAllPties()
    expect(mockPtys[0]!.kill).toHaveBeenCalledWith()
    expect(mockPtys[1]!.kill).toHaveBeenCalledWith()
    // ptyMap 清空：后续 write 按多实例路由语义 fail-fast（unknown_terminal_id），不触 pty.write
    expect(() => svc.write('s-da1', 'term:s-da1:1', 'ls\n')).toThrowError(expect.objectContaining({ code: 'unknown_terminal_id' }))
    expect(mockPtys[0]!.write).not.toHaveBeenCalled()
  })

  it('TS-DA2: destroyAllPties 幂等（空表 no-op，shutdown 双信号重入安全）', async () => {
    vi.useFakeTimers()
    try {
      const { publish } = createPublishCollector()
      const svc = new TerminalService({ publish })
      await svc.spawn('s-da2', undefined, 80, 24)
      const pty = mockPtys[0]!

      svc.destroyAllPties()
      svc.destroyAllPties() // 重入：空表 no-op，不重复 kill
      vi.advanceTimersByTime(6000)
      expect(pty.kill).toHaveBeenCalledTimes(1) // 只有 SIGTERM；重入零额外 kill（无升级链）
    } finally {
      vi.useRealTimers()
    }
  })

  it('TS-DA3: destroyAllPties 只发初始 SIGTERM（同 destroySessionPties 终态语义）', async () => {
    await expectSingleSigtermAfterDestroy('s-da3', (svc) => svc.destroyAllPties())
  })

  it('TS-11: destroySessionPties 时 kill 已抛错（进程已死竞态）：console.error 留痕 + ptyMap 清理', async () => {
    // destroyInstance 合并主体后的 catch 分支：kill 抛错不阻断调用方（unmap 照常）。
    vi.useFakeTimers()
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const { publish } = createPublishCollector()
      const svc = new TerminalService({ publish })
      await svc.spawn('s-kf', undefined, 80, 24)
      const pty = mockPtys[0]!
      pty.kill = vi.fn(() => {
        throw new Error('EPIPE: process already dead')
      })
      expect(() => svc.destroySessionPties('s-kf')).not.toThrow()
      expect(errorSpy).toHaveBeenCalledTimes(1)
      expect(String(errorSpy.mock.calls[0]![0])).toContain('[terminal] destroyInstance kill failed: terminalId=')
      // ptyMap 已清：write 按多实例路由语义 fail-fast（unknown_terminal_id），不触 pty.write
      expect(() => svc.write('s-kf', 'term:s-kf:1', 'ls\n')).toThrowError(expect.objectContaining({ code: 'unknown_terminal_id' }))
      expect(pty.write).not.toHaveBeenCalled()
      vi.advanceTimersByTime(6000)
      expect(errorSpy).toHaveBeenCalledTimes(1) // 无升级链：kill 抛错留痕恒一条
    } finally {
      vi.useRealTimers()
    }
  })

  it('TS-10: spawn 失败时 console.error 收到序列化后的 plain object（含 message/stack/code），非裸 Error 实例', async () => {
    // 回归检查：spawn catch 块用 serializeError(e) 把 Error 转成 plain object 再传给 console.error。
    // 若有人改回裸 e，Error 实例经 logger 的 JSON.stringify 会变成 {}，日志看不出真实错误。
    const { spawn } = await import('node-pty')
    // 带 code 的 Error（模拟 node 系统错误，验证 code 透出）
    const spawnErr = Object.assign(new Error('ENOENT: shell not found'), { code: 'ENOENT' })
    vi.mocked(spawn).mockImplementationOnce(() => {
      throw spawnErr
    })
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { publish } = createPublishCollector()
    const svc = new TerminalService({ publish })

    await expect(svc.spawn('s10', undefined, 80, 24)).rejects.toMatchObject({
      code: 'spawn_failed',
    })

    expect(errorSpy).toHaveBeenCalled()
    // console.error 第二个参数是 serializeError(e) 的返回值
    const serialized = errorSpy.mock.calls[0]![1]
    // 关键：不是裸 Error 实例（裸 Error 会被 logger JSON.stringify 成 {}）
    expect(serialized).not.toBeInstanceOf(Error)
    // 是含 message/stack/code 的 plain object
    expect(serialized).toMatchObject({
      message: 'ENOENT: shell not found',
      stack: expect.any(String),
      code: 'ENOENT',
    })
    // 模拟 logger 的 JSON.stringify：plain object 能正确序列化出 message（裸 Error 会变 {}）
    expect(JSON.parse(JSON.stringify(serialized)).message).toBe('ENOENT: shell not found')
  })

  // [2026-09 测试舰队审查 r2-26] TS-11（spawn env 清 ELECTRON_* 三键 + TERM 保留）已删：
  // 是 terminal-service-env.test.ts 用例 3 的真子集（那边还多 C-proc-09 deny 两键与
  // 拷贝拓扑证据键 MY_OWN_SHELL_SETTING），env 契约唯一权威在 env 文件。
})

// ── W07（D1-1 / R-05）：TerminalService × MessageBus 集成 ─────────────────
// deps.publish 注入真实 MessageBus.publish，锁定 topic 三分类语义在 terminal 三类消息上的落地：
// terminal.data=transient（订阅者收到、无 seq、不占 ring、不动 seq 计数）、
// terminal.alive/exit=stream（带 seq 入 ring，重连订阅可回放）。
describe.skipIf(!INTEGRATION_TESTS_ENABLED)('TerminalService × MessageBus（wave:perf-w07）', () => {
  it('W07-1: terminal.data publish 后订阅者收到且无 seq；ring 长度不变、seq 计数不变（transient 语义）', async () => {
    const bus = new MessageBus()
    const ws = createMockWs()
    bus.subscribe('s-terminal', ws)

    const svc = new TerminalService({ publish: (sid, msg) => bus.publish(sid, msg) })
    await svc.spawn('s-terminal', undefined, 80, 24)

    // spawn 已发一条 terminal.alive（stream，seq=1）。记录 data 前基线。
    const before = bus.subscribe('s-terminal', createMockWs())
    expect(before.lastSeq).toBe(1)
    expect(before.snapshot).toHaveLength(1) // alive

    mockPtys.at(-1)!.__emitData('chunk-1\r\n')

    // 订阅者收到 terminal.data，且消息无 seq 字段（transient 不分配）
    const msgs = parseSent(ws).filter((m) => m.type === 'terminal.data')
    expect(msgs).toHaveLength(1)
    expect((msgs[0]!.payload as { sessionId: string; data: string })).toMatchObject({
      sessionId: 's-terminal',
      data: 'chunk-1\r\n',
    })
    expect(msgs[0]!.seq).toBeUndefined()

    // 新订阅者视角：ring 未被 terminal.data 填充（长度仍 1），seq 计数未动（仍 1）
    const after = bus.subscribe('s-terminal', createMockWs())
    expect(after.snapshot).toHaveLength(1)
    expect(after.snapshot[0]!.type).toBe('terminal.alive')
    expect(after.lastSeq).toBe(1)
  })

  it('W07-2: terminal.alive / terminal.exit 入 ring（stream 语义：带 seq，重连订阅可回放）', async () => {
    const bus = new MessageBus()
    const svc = new TerminalService({ publish: (sid, msg) => bus.publish(sid, msg) })
    await svc.spawn('s-stream', undefined, 80, 24)
    mockPtys.at(-1)!.__emitExit(7)

    // 重连订阅者：从 ring 回放 alive + exit 两条，seq 单调递增
    const late = bus.subscribe('s-stream', createMockWs())
    expect(late.snapshot.map((m) => m.type)).toEqual(['terminal.alive', 'terminal.exit'])
    expect(late.snapshot[0]!.seq).toBe(1)
    expect(late.snapshot[1]!.seq).toBe(2)
    expect((late.snapshot[1]!.payload as { exitCode: number }).exitCode).toBe(7)
    expect(late.lastSeq).toBe(2)

    // 在线订阅者也实时收到带 seq 的 exit（exit 后 ptyMap 已清理，重新 spawn 拿新 PTY）
    const ws = createMockWs()
    bus.subscribe('s-stream', ws)
    const svc2 = new TerminalService({ publish: (sid, msg) => bus.publish(sid, msg) })
    await svc2.spawn('s-stream', undefined, 80, 24)
    mockPtys.at(-1)!.__emitExit(0)
    const exitMsgs = parseSent(ws).filter((m) => m.type === 'terminal.exit')
    expect(exitMsgs).toHaveLength(1)
    expect(typeof exitMsgs[0]!.seq).toBe('number')
  })
})
