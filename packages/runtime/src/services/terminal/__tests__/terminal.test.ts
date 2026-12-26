import { disposeTerminalPtysStep } from '../dispose-terminal-ptys-step.js';
import type { ServerMessage } from '@taiji/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 机械合并产物（源文件见各节横幅）。

// ======================================================================
// ← src/services/terminal/__tests__/dispose-terminal-ptys-step.test.ts
// ======================================================================

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('dispose-terminal-ptys-step', () => {
describe('disposeTerminalPtysStep（shutdown 链 dispose-terminal-ptys 步骤本体）', () => {
  it('destroyAllPties 被调用（步骤本体 = 全量杀终端 PTY）', () => {
    const destroyAllPties = vi.fn()
    disposeTerminalPtysStep({ destroyAllPties })
    expect(destroyAllPties).toHaveBeenCalledExactlyOnceWith()
  })

  it('destroyAllPties 抛错不在此层吞（shutdown 外层 catch 统一记日志，错误路径语义不变）', () => {
    const destroyAllPties = vi.fn(() => { throw new Error('boom') })
    expect(() => disposeTerminalPtysStep({ destroyAllPties })).toThrow('boom')
  })
});
});

// ======================================================================
// ← src/services/terminal/__tests__/terminal-service-env.test.ts
// ======================================================================

const { spawnMock, mockPtys, createMockPty } = vi.hoisted(() => {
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
  return { spawnMock: vi.fn(), mockPtys, createMockPty }
})

vi.mock('node-pty', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node-pty')>()
  return { ...actual, spawn: spawnMock, }
})


// import 必须在 vi.mock 之后
const { TerminalService } = await import('../terminal-service.js')


/** 收集 publish 消息（TerminalService 契约：publish-only 通道）。 */
function createPublishCollector() {
  const messages: ServerMessage[] = []
  return { messages, publish: (_sid: string, msg: ServerMessage): void => { messages.push(msg) } }
}


/** 固定 shell 注入，跳过 dscl 登录 shell 探测（测试确定性）。 */
function createService(publish: (_sid: string, msg: ServerMessage) => void = () => {}): InstanceType<typeof TerminalService> {
  return new TerminalService({
    publish,
    configService: {
      getTerminalConfig: () => ({ config: { shell: '/bin/echo', shellArgs: [] }, corrupted: false }),
    },
  })
}


/** 最小 IPty stub：onData/onExit 注册即弃。 */
function stubPty(): void {
  spawnMock.mockImplementation(() => ({
    pid: 4242,
    onData: () => ({ dispose: () => undefined }),
    onExit: () => ({ dispose: () => undefined }),
    write: () => undefined,
    resize: () => undefined,
    kill: () => undefined,
  }))
}


/** 多实例用例的 pty 工厂：每次 spawn 新建 mock pty 并登记（供 __emitData/__emitExit 驱动）。 */
function useInstanceMockState(): void {
  beforeEach(() => {
    mockPtys.length = 0
    vi.clearAllMocks()
    spawnMock.mockImplementation(() => {
      const pty = createMockPty()
      pty.write = vi.fn()
      pty.resize = vi.fn()
      pty.kill = vi.fn()
      mockPtys.push(pty)
      return pty
    })
  })
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('terminal-service-env', () => {
describe('TerminalService buildEnv 出站接线（U4-B7/D5）', () => {
  afterEach(() => {
    spawnMock.mockReset()
    vi.unstubAllEnvs()
  })

  it('TERM 在输出中保持原值', async () => {
    vi.stubEnv('TERM', 'xterm-custom')
    stubPty()
    const { publish } = createPublishCollector()
    await createService(publish).spawn('sid-term', '/tmp', 80, 24)

    expect(spawnMock).toHaveBeenCalledTimes(1)
    const opts = spawnMock.mock.calls[0][2] as Record<string, unknown>
    const env = opts.env as Record<string, string>
    // 验收检查点：TERM 保持（用户终端渲染依赖）
    expect(env.TERM).toBe('xterm-custom')
  })

  it('TERM 缺省时 fallback xterm-256color（原 || 语义不变）', async () => {
    vi.stubEnv('TERM', '')
    stubPty()
    const { publish } = createPublishCollector()
    await createService(publish).spawn('sid-fallback', '/tmp', 80, 24)

    const env = (spawnMock.mock.calls[0][2] as Record<string, unknown>).env as Record<string, string>
    expect(env.TERM).toBe('xterm-256color')
  })

  it('PR #105 三项 ELECTRON_* 删除保留 + deny 两键剔除 + 拷贝拓扑保持任意用户键', async () => {
    vi.stubEnv('ELECTRON_RUN_AS_NODE', '1')
    vi.stubEnv('ELECTRON_NO_ASAR', '1')
    vi.stubEnv('ELECTRON_OVERRIDE_DIST_PATH', '/fake/dist')
    vi.stubEnv('TAIJI_AGENT_PACKAGED', '1')
    vi.stubEnv('TAIJI_RUNTIME_TOKEN', 'secret-token')
    // 非白名单普通用户变量：D5 跟随最小剥离 → 必须仍出现在输出（拷贝拓扑不变的证据）
    vi.stubEnv('MY_OWN_SHELL_SETTING', 'keep-me')

    stubPty()
    const { publish } = createPublishCollector()
    await createService(publish).spawn('sid-polluted', '/tmp', 80, 24)

    const env = (spawnMock.mock.calls[0][2] as Record<string, unknown>).env as Record<string, string>
    expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined()
    expect(env.ELECTRON_NO_ASAR).toBeUndefined()
    expect(env.ELECTRON_OVERRIDE_DIST_PATH).toBeUndefined()
    expect(env.TAIJI_AGENT_PACKAGED).toBeUndefined()
    expect(env.TAIJI_RUNTIME_TOKEN).toBeUndefined()
    expect(env.MY_OWN_SHELL_SETTING).toBe('keep-me')
  })
})
});

// ======================================================================
// ← src/services/terminal/__tests__/terminal-service-instances.test.ts
// ======================================================================

describe('TerminalService 多实例编号', () => {
  useInstanceMockState()

  it('MI-1: 同会话两次新建得 term:<sid>:1 / term:<sid>:2', async () => {
    const svc = createService()
    const first = await svc.spawn('sess-a', undefined, 80, 24)
    const second = await svc.spawn('sess-a', undefined, 80, 24)
    expect(first).toBe('term:sess-a:1')
    expect(second).toBe('term:sess-a:2')
    // 会话间独立计数
    const other = await svc.spawn('sess-b', undefined, 80, 24)
    expect(other).toBe('term:sess-b:1')
  })

  it('MI-2: 关闭其中一个后再新建不复用已用序号（实例死绝也不回落）', async () => {
    const svc = createService()
    await svc.spawn('sess-a', undefined, 80, 24)
    await svc.spawn('sess-a', undefined, 80, 24)
    // 关闭 :2（onExit 自然退出）
    mockPtys[1]!.__emitExit(0)
    // 死绝后新建得到 :3
    const third = await svc.spawn('sess-a', undefined, 80, 24)
    expect(third).toBe('term:sess-a:3')
    // 关闭剩余的 :1 与 :3，死绝后再新建继续递增（不回落 1）
    mockPtys[0]!.__emitExit(0)
    mockPtys[2]!.__emitExit(0)
    const fourth = await svc.spawn('sess-a', undefined, 80, 24)
    expect(fourth).toBe('term:sess-a:4')
  })
})

describe('TerminalService 交叉校验（独立码）', () => {
  useInstanceMockState()

  it('MI-3: 会话段不一致 → terminal_id_session_mismatch；不存在实例 → unknown_terminal_id（两码不同）', async () => {
    const svc = createService()
    const id = await svc.spawn('sess-a', undefined, 80, 24)

    // 两个拒绝码必须不同（同码会让 renderer 误把存活实例判为幽灵并回收）
    expect('terminal_id_session_mismatch').not.toBe('unknown_terminal_id')

    // 触发条件 1：他会话的存活实例编号 + 本会话 id → 交叉校验拒绝（不触发注册表回收）
    let mismatch: unknown
    try {
      svc.write('sess-b', id, 'x')
    } catch (e) {
      mismatch = e
    }
    expect(mismatch).toMatchObject({ code: 'terminal_id_session_mismatch' })

    // 触发条件 2：会话段一致但实例不在注册表 → unknown_terminal_id
    let unknown: unknown
    try {
      svc.write('sess-a', 'term:sess-a:999', 'x')
    } catch (e) {
      unknown = e
    }
    expect(unknown).toMatchObject({ code: 'unknown_terminal_id' })
  })

  it('MI-4: spawn 指定形态——存活幂等 no-op；不存在 unknown_terminal_id；会话段不一致 mismatch', async () => {
    const svc = createService()
    const id = await svc.spawn('sess-a', undefined, 80, 24)
    const { spawn } = await import('node-pty')

    const again = await svc.spawn('sess-a', undefined, 80, 24, id)
    expect(again).toBe(id)
    expect(spawn).toHaveBeenCalledTimes(1) // 存活 → 不新建

    await expect(svc.spawn('sess-a', undefined, 80, 24, 'term:sess-a:999')).rejects.toMatchObject({
      code: 'unknown_terminal_id',
    })
    await expect(svc.spawn('sess-a', undefined, 80, 24, 'term:sess-b:1')).rejects.toMatchObject({
      code: 'terminal_id_session_mismatch',
    })
    // 失败路径未误建
    expect(spawn).toHaveBeenCalledTimes(1)
  })
})

describe('TerminalService.listInstances（范围固定为被查询会话）', () => {
  useInstanceMockState()

  it('MI-5: 只返回被查询会话实例（含存活态）；他会话实例不参与', async () => {
    const svc = createService()
    const a1 = await svc.spawn('sess-a', undefined, 80, 24)
    const a2 = await svc.spawn('sess-a', undefined, 80, 24)
    const b1 = await svc.spawn('sess-b', undefined, 80, 24)

    expect(svc.listInstances('sess-a')).toEqual([
      { terminalId: a1, alive: true },
      { terminalId: a2, alive: true },
    ])
    expect(svc.listInstances('sess-b')).toEqual([{ terminalId: b1, alive: true }])
    expect(svc.listInstances('sess-none')).toEqual([])

    // 退出后从清单消失（派生视图）
    mockPtys[0]!.__emitExit(0)
    expect(svc.listInstances('sess-a')).toEqual([{ terminalId: a2, alive: true }])
  })

  it('MI-6: 含冒号 sid 形态不误匹配（精确前缀负例）', async () => {
    const svc = createService()
    const plain = await svc.spawn('a', undefined, 80, 24) // term:a:1
    const colon = await svc.spawn('a:1', undefined, 80, 24) // term:a:1:1

    // 负例断言：查询 sid 'a:1' 不得命中外层 sid 'a' 的实例键 term:a:1
    expect(svc.listInstances('a:1')).toEqual([{ terminalId: colon, alive: true }])
    expect(svc.listInstances('a:1').map((i) => i.terminalId)).not.toContain(plain)

    // 负例断言：查询 sid 'a'（外层）不得命中 sid 'a:1' 的内层实例键 term:a:1:1
    //（序号段 `1:1` 非纯数字——仅做 startsWith(prefix) 会误纳，此处为口径检查的核心断言）
    expect(svc.listInstances('a').map((i) => i.terminalId)).not.toContain(colon)
    // 正向：sid 'a' 的清单恰好只有自己的实例（正反合并为精确断言）
    expect(svc.listInstances('a')).toEqual([{ terminalId: plain, alive: true }])
  })

  it('MI-6b: destroySessionPties 同口径——含冒号 sid 不误杀他会话实例', async () => {
    const svc = createService()
    await svc.spawn('a', undefined, 80, 24) // term:a:1
    await svc.spawn('a:1', undefined, 80, 24) // term:a:1:1
    const [plainPty, colonPty] = mockPtys

    svc.destroySessionPties('a')

    expect(plainPty!.kill).toHaveBeenCalled()
    // 前缀开关会误杀 term:a:1:1，序号段校验后不误杀
    expect(colonPty!.kill).not.toHaveBeenCalled()
    expect(svc.listInstances('a')).toEqual([])
    expect(svc.listInstances('a:1')).toEqual([{ terminalId: 'term:a:1:1', alive: true }])
  })

  it('MI-6c: 交叉校验同口径——sid `a` 持有 sid `a:1` 的键 `term:a:1:1` 判 mismatch（不误路由写入）', async () => {
    const svc = createService()
    await svc.spawn('a', undefined, 80, 24) // term:a:1
    await svc.spawn('a:1', undefined, 80, 24) // term:a:1:1
    const [, colonPty] = mockPtys

    // 裸 startsWith(`term:a:`) 会放行本帧、在注册表命中 sid `a:1` 的存活实例并写入；
    // 交叉校验改走「前缀 + 序号段」后必须拒绝（序号段 `1:1` 非纯数字）
    let mismatch: unknown
    try {
      svc.write('a', 'term:a:1:1', 'x')
    } catch (e) {
      mismatch = e
    }
    expect(mismatch).toMatchObject({ code: 'terminal_id_session_mismatch' })
    expect(colonPty!.write).not.toHaveBeenCalled()

    // 正向：键归属会话正确时仍可达（口径收紧不影响合法路由）
    svc.write('a:1', 'term:a:1:1', 'ok')
    expect(colonPty!.write).toHaveBeenCalledWith('ok')

    // spawn 指定形态走同一交叉校验路径：同样拒绝且不误判 unknown
    await expect(svc.spawn('a', undefined, 80, 24, 'term:a:1:1')).rejects.toMatchObject({
      code: 'terminal_id_session_mismatch',
    })
  })
})

describe('TerminalService 生命周期回收 API', () => {
  useInstanceMockState()

  it('MI-7: destroySessionPties 杀掉该会话全部实例，不动他会话实例', async () => {
    const svc = createService()
    await svc.spawn('sess-a', undefined, 80, 24)
    await svc.spawn('sess-a', undefined, 80, 24)
    await svc.spawn('sess-b', undefined, 80, 24)
    const [aPty1, aPty2, bPty] = mockPtys

    svc.destroySessionPties('sess-a')

    expect(aPty1!.kill).toHaveBeenCalled()
    expect(aPty2!.kill).toHaveBeenCalled()
    expect(bPty!.kill).not.toHaveBeenCalled()
    expect(svc.listInstances('sess-a')).toEqual([])
    expect(svc.listInstances('sess-b')).toHaveLength(1)
  })

  it('MI-8: destroyAllPties 全量杀', async () => {
    const svc = createService()
    await svc.spawn('sess-a', undefined, 80, 24)
    await svc.spawn('sess-b', undefined, 80, 24)
    const [aPty, bPty] = mockPtys

    svc.destroyAllPties()

    expect(aPty!.kill).toHaveBeenCalled()
    expect(bPty!.kill).toHaveBeenCalled()
    expect(svc.listInstances('sess-a')).toEqual([])
    expect(svc.listInstances('sess-b')).toEqual([])
    // 幂等：无实例时再次调用不抛
    expect(() => svc.destroyAllPties()).not.toThrow()
  })
})
