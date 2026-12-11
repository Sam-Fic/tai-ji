/**
 * remote-access 连接信息 IPC 单测（bridge-handlers 域）。
 *
 * 覆盖：
 * - get-remote-access-info：配置 + LAN 候选（端口来自 supervisor 既有端口发现；null → 空列表）
 * - rotate-remote-access-token：轮换重写文件，返回新 token
 * - set-remote-access-enabled（M2 A2 免重启换绑）：写文件后经回环控制连接发换绑帧等 ack
 *   （帧链路 mock 在 loopback-control 模块，handler 侧断言委托调用、回写与返回形态）
 *   - 开关状态变化且 runtime 在跑（目标快照在场）→ 发帧（port/token/enabled 透传），
 *     不再触发 restartForConfigChange（E13：重启路径已删）
 *   - 失败四分派（R3/R4/DR-1/DR-2，面板跟事实走）：ack ok → 返回最新连接信息；ok:false
 *     携 in-flight / reverted-to 标记 → 文件恢复点击前开关值（token 不动）+ 上抛原始
 *     detail；无标记 fatal 与帧不可达（transport throw）→ 回查 /health 绑定面再落盘
 *     （自报开态写开 / 仅 status 写关 / 不可读写最严态并标注不可知）+ 上抛原始 detail
 *   - ack 超时且 /health 自报开态 → 文件跟 server 事实写开启（C2-F2：未知先回查事实再落盘）
 *   - 文件值与点击值相同但 /health 与文件不一致 → 发帧对齐；一致 → 不发帧（DR-9）
 *   - 同向点击但 /health 不可读（null）→ 显式抛「监听态不可知」，不发帧（NF-02）
 *   - 不可知态（/health null）→ 仍按最严态落盘，但错误文案不把超时说成「不可达」（NF-02）
 *   - 回滚只恢复开关值：等待窗内 token 被轮换时不覆盖新 token；回滚写失败仍上抛原始错误（NF-03）
 *   - 开关状态不变且 /health 与文件一致 → 不发帧（幂等；不一致走 DR-9 同向对齐发帧）
 *   - runtime 未跑（目标快照 null，mock 模式）→ 只落盘不发帧，下次启动自然生效
 *   - 非 boolean 输入 → 拒绝（isValidRemoteAccessEnabled guard）
 *
 * Mock 策略：mock electron（ipcMain.handle 捕获 handler + BrowserWindow.getAllWindows
 * 广播断言）+ node:os.networkInterfaces（LAN 枚举确定性）；loopback-control 模块 mock
 * （sendRuntimeRemoteAccessFrame）；/health 反查用 node:http 起本地伪 server（随机端口，
 * 真连接形态）；数据目录经 TAIJI_AGENT_DATA_DIR 注入 mkdtemp tmp 自建自删（红线：禁触
 * 真实数据目录）。
 *
 * 运行：cd apps/electron && pnpm run test:main（fs-pool 门控集成池，TAIJI_TEST_INTEGRATION=1 真跑）
 */
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest'
import { execSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, chmodSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { REMOTE_ACCESS_FILENAME } from '@taiji/shared'
import { readRemoteAccessConfig, writeRemoteAccessConfig } from '../remote-access/store.js'

// loopback-control mock：帧链路归 E11 模块自身单测，此处只断言 handler 的委托与回写语义
const sendFrameMock = vi.hoisted(() => vi.fn<(port: number, token: string, enabled: boolean) => Promise<{ ok: boolean; bound: 'lan' | 'loopback'; detail?: string }>>())
vi.mock('../remote-link/loopback-control.js', () => ({
  sendRuntimeRemoteAccessFrame: sendFrameMock,
}))

// electron mock：ipcMain.handle 捕获 handler 供直接调用；getAllWindows 可控；
// app 三元组供 mobileDistReady 探测（AM1）——getAppPath 可控指向临时 dist 根
const handlers = new Map<string, (...args: unknown[]) => unknown>()
// 返回类型放宽为 unknown[]：广播归 supervisor 单点后本文件无窗口桩注入，仅为
// mock 形态与 start-concurrency 测试一致保留（getAllWindows 保持可 mock）
const getAllWindowsMock = vi.hoisted(() => vi.fn((): unknown[] => []))
const getAppPathMock = vi.hoisted(() => vi.fn((): string => '/mock-repo/apps/electron'))

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, fn: (...args: unknown[]) => unknown) => {
      handlers.set(channel, fn)
    }),
  },
  BrowserWindow: Object.assign(vi.fn(), { getAllWindows: getAllWindowsMock }),
  app: { isPackaged: false, getAppPath: getAppPathMock },
}))

// networkInterfaces mock（LAN 枚举确定性；homedir 等保留真实实现）
vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:os')>()),
  networkInterfaces: vi.fn(() => ({
    en0: [
      {
        address: '192.168.1.5',
        netmask: '255.255.255.0',
        family: 'IPv4',
        mac: '00:00:00:00:00:00',
        internal: false,
        cidr: '192.168.1.5/24',
      },
    ],
  })),
}))

import { registerBridgeHandlers } from '../gateway/bridge-handlers.js'
import type { IpcHandlerDeps } from '../interfaces.js'

const TMP_DATA_DIR = mkdtempSync(join(tmpdir(), 'remote-access-handlers-'))
const CONFIG_PATH = join(TMP_DATA_DIR, REMOTE_ACCESS_FILENAME)

function seedConfig(enabled: boolean, token = 'a'.repeat(64)): void {
  writeFileSync(
    CONFIG_PATH,
    JSON.stringify({ enabled, token, createdAt: '2026-01-01T00:00:00.000Z' }),
    'utf-8',
  )
}

function readConfigRaw(): string {
  return readFileSync(CONFIG_PATH, 'utf-8')
}

/**
 * 本地 /health 伪 server（随机 127.0.0.1 端口）：真 http 形态回放 runtime 的自报载荷
 *（开态含 app:'taiji'，关态恰 {status, uptime}），用来驱动 handler 的事实回查。
 * 用真 server 而非 fetch 替身：探针走的是 node:http 真连接，替身测不到连接/超时/解析段。
 */
const healthServers: Server[] = []

async function startHealthServer(payload: unknown): Promise<number> {
  const server = createServer((_req, res) => {
    // connection: close 让探针的一次性连接随响应结束，测试收尾不被 keep-alive 挂住
    res.writeHead(200, { 'content-type': 'application/json', connection: 'close' })
    res.end(JSON.stringify(payload))
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  healthServers.push(server)
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('health 伪 server 未拿到端口')
  return address.port
}

async function closeHealthServers(): Promise<void> {
  await Promise.all(
    healthServers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections()
          server.close(() => resolve())
        }),
    ),
  )
}

/**
 * 取一个「当前无人监听」的端口：临时 server 起停一次后复用。
 * 用于构造 /health 读不到事实的形态（连接被拒 → readServerLanBound 返回 null）。
 */
async function closedPort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('临时 server 未拿到端口')
  const port = address.port
  await new Promise<void>((resolve) => server.close(() => resolve()))
  return port
}

/** 构造 IpcHandlerDeps（只实现 remote-access 域触达面；其余为 no-op 桩）。 */
function makeDeps(overrides: { port?: number | null; snapshotToken?: string } = {}): IpcHandlerDeps {
  const port = overrides.port ?? null
  return {
    getMainWindow: () => null,
    isDev: true,
    createWindow: (async () => {
      throw new Error('not used')
    }) as unknown as IpcHandlerDeps['createWindow'],
    windowManager: {
      generateId: () => 'win-test',
      register: () => {},
      unregister: () => {},
      get: () => undefined,
      getAll: () => [],
      focus: () => {},
      close: () => {},
      setOnWindowListChanged: () => {},
      windowCount: 0,
    },
    browserViewManager: {} as IpcHandlerDeps['browserViewManager'],
    runtime: {
      port,
      token: 'spawn-token',
      portOffset: 0,
      start: vi.fn(async () => 43111),
      stop: vi.fn(async () => undefined),
      restartRuntime: vi.fn(async () => undefined),
      restartForConfigChange: vi.fn(async () => 43111),
      startAndNotify: vi.fn(async () => 43111),
      // 目标快照（port/token 并置）：runtime 在跑判据（null = 未跑，handler 只落盘）
      targetSnapshot: port === null ? null : { seq: 1, runtimeId: 'rid-test', port, token: overrides.snapshotToken ?? 'spawn-token' },
    } as unknown as IpcHandlerDeps['runtime'],
  }
}

async function loadHandlers(deps: IpcHandlerDeps = makeDeps()): Promise<void> {
  // 动态注册：确保 vi.mock 工厂与 TAIJI_AGENT_DATA_DIR 前置生效后重复注册 handler；
  // handler 闭包捕获传入的 deps——用例须传入自己的 deps 才能断言 supervisor 交互
  registerBridgeHandlers(deps)
}

describe('remote-access 连接信息 IPC', () => {
  beforeEach(async () => {
    // 数据目录钉 env（store 经 getDataDir() 读）；文件在每用例前重写/清除
    process.env.TAIJI_AGENT_DATA_DIR = TMP_DATA_DIR
    rmSync(CONFIG_PATH, { force: true })
    handlers.clear()
    sendFrameMock.mockReset()
    // 缺省成功应答：只关心「是否被调」的用例不必各自配置（个别用例自配 ok:false / reject）
    sendFrameMock.mockResolvedValue({ ok: true, bound: 'lan' })
    getAllWindowsMock.mockReturnValue([])
  })

  afterEach(async () => {
    delete process.env.TAIJI_AGENT_DATA_DIR
    await closeHealthServers()
  })

  afterAll(() => {
    rmSync(TMP_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('get-remote-access-info：返回配置 + LAN 候选（端口来自 supervisor）', async () => {
    seedConfig(true, 'c'.repeat(64))
    const deps = makeDeps({ port: 3310 })
    await loadHandlers(deps)

    const info = (await handlers.get('get-remote-access-info')!()) as {
      enabled: boolean
      token: string
      createdAt: string
      urls: { url: string; kind: 'tailscale' | 'lan' }[]
    }

    expect(info.enabled).toBe(true)
    expect(info.token).toBe('c'.repeat(64))
    expect(info.createdAt).toBe('2026-01-01T00:00:00.000Z')
    expect(info.urls).toEqual([{ url: 'http://192.168.1.5:3310', kind: 'lan' }])
  })

  it('get-remote-access-info：runtime 未启动（port=null）→ urls 空列表', async () => {
    seedConfig(true)
    await loadHandlers(makeDeps({ port: null }))

    const info = (await handlers.get('get-remote-access-info')!()) as { urls: unknown[] }
    expect(info.urls).toEqual([])
  })

  it('rotate-remote-access-token：重写文件返回新 token，enabled 保留', async () => {
    seedConfig(true, 'd'.repeat(64))
    await loadHandlers(makeDeps({ port: 3310 }))

    const info = (await handlers.get('rotate-remote-access-token')!()) as { token: string; enabled: boolean }

    expect(info.enabled).toBe(true)
    expect(info.token).toMatch(/^[0-9a-f]{64}$/)
    expect(info.token).not.toBe('d'.repeat(64))
    // 落盘与新 token 一致（runtime 下次握手热读生效）
    expect(JSON.parse(readConfigRaw()).token).toBe(info.token)
  })

  it('set-remote-access-enabled：开且 runtime 在跑 → 发换绑帧（port/token/enabled 透传），不再重启', async () => {
    seedConfig(false)
    const deps = makeDeps({ port: 3310 })
    await loadHandlers(deps)
    sendFrameMock.mockResolvedValue({ ok: true, bound: 'lan' })

    const result = (await handlers.get('set-remote-access-enabled')!(undefined, true)) as {
      enabled: boolean
      urls: unknown[]
    }

    expect(result.enabled).toBe(true)
    // 帧透传：回环端口 + spawn token + 目标态（E11 委托）
    expect(sendFrameMock).toHaveBeenCalledTimes(1)
    expect(sendFrameMock).toHaveBeenCalledWith(3310, 'spawn-token', true)
    // E13：重启路径已删——开关切换不再触发 restartForConfigChange
    expect(deps.runtime.restartForConfigChange).not.toHaveBeenCalled()
    expect(deps.runtime.stop).not.toHaveBeenCalled()
    expect(deps.runtime.start).not.toHaveBeenCalled()
    // 落盘生效；返回无 restarted 字段（E27 信封删除）
    expect(JSON.parse(readConfigRaw()).enabled).toBe(true)
    expect('restarted' in result).toBe(false)
  })

  it('set-remote-access-enabled：关且 runtime 在跑 → 同样发帧（换绑回纯回环）', async () => {
    seedConfig(true)
    const deps = makeDeps({ port: 3310 })
    await loadHandlers(deps)
    sendFrameMock.mockResolvedValue({ ok: true, bound: 'loopback' })

    const result = (await handlers.get('set-remote-access-enabled')!(undefined, false)) as { enabled: boolean }

    expect(result.enabled).toBe(false)
    expect(sendFrameMock).toHaveBeenCalledWith(3310, 'spawn-token', false)
    expect(deps.runtime.restartForConfigChange).not.toHaveBeenCalled()
  })

  it('set-remote-access-enabled：ack ok:false 无标记 → 分派面 d 回查 /health（本用例不可读）→ 最严态落盘关 + 上抛携 detail（R4）', async () => {
    seedConfig(false)
    const deps = makeDeps({ port: 3310 })
    await loadHandlers(deps)
    sendFrameMock.mockResolvedValue({ ok: false, bound: 'lan', detail: 'listen failed: boom' })

    await expect(handlers.get('set-remote-access-enabled')!(undefined, true)).rejects.toThrow('listen failed: boom')
    // 面板跟事实走：/health 不可读 → 未知按最严态落盘为关（不保留「实际未生效」的开启态）
    expect(JSON.parse(readConfigRaw()).enabled).toBe(false)
  })

  it('set-remote-access-enabled：in-flight 冲突 → 文件恢复点击前值 + 上抛可重试错误，不写关态（DR-1）', async () => {
    // seed 开态 + 点关：点击前文件值 = enabled true——in-flight 被拒后必须恢复它
    //（若误走回写关态分支，文件=关而 server=先到帧终态，正是 DR-1 的漂移形态）
    seedConfig(true)
    const deps = makeDeps({ port: 3310 })
    await loadHandlers(deps)
    sendFrameMock.mockResolvedValue({ ok: false, bound: 'lan', detail: 'rebind in-flight' })

    await expect(handlers.get('set-remote-access-enabled')!(undefined, false)).rejects.toThrow('操作冲突')
    const restored = JSON.parse(readConfigRaw()) as { enabled: boolean; token: string }
    expect(restored.enabled).toBe(true)
    expect(restored.token).toBe('a'.repeat(64))
  })

  it('set-remote-access-enabled：reverted-to 标记 → 文件恢复点击前值（server 已回滚原绑定面，该值即实际态）（DR-2）', async () => {
    seedConfig(true)
    const deps = makeDeps({ port: 3310 })
    await loadHandlers(deps)
    sendFrameMock.mockResolvedValue({
      ok: false,
      bound: 'lan',
      detail: 'listen EADDRINUSE (rebind failed; listener rolled back to 0.0.0.0:3310, reverted-to:0.0.0.0)',
    })

    await expect(handlers.get('set-remote-access-enabled')!(undefined, false)).rejects.toThrow('reverted-to:0.0.0.0')
    expect((JSON.parse(readConfigRaw()) as { enabled: boolean }).enabled).toBe(true)
  })

  it('set-remote-access-enabled：无标记 fatal（回滚也失败）→ 分派面 d 回查 /health，不可读 → 最严态落盘关（DR-1/DR-2 失败分派）', async () => {
    seedConfig(true)
    const deps = makeDeps({ port: 3310 })
    await loadHandlers(deps)
    sendFrameMock.mockResolvedValue({
      ok: false,
      bound: 'lan',
      detail: 'listen EADDRINUSE (rebind failed; rollback to 0.0.0.0 also failed — listener down, restart runtime to recover)',
    })

    await expect(handlers.get('set-remote-access-enabled')!(undefined, false)).rejects.toThrow('rollback to 0.0.0.0 also failed')
    expect((JSON.parse(readConfigRaw()) as { enabled: boolean }).enabled).toBe(false)
  })

  it('set-remote-access-enabled：帧不可达（transport throw）→ 分派面 d 回查 /health，不可读 → 最严态落盘关 + 上抛（R3）', async () => {
    seedConfig(false)
    const deps = makeDeps({ port: 3310 })
    await loadHandlers(deps)
    sendFrameMock.mockRejectedValue(new Error('换绑回执超时：本机 runtime 未回应 ack'))

    await expect(handlers.get('set-remote-access-enabled')!(undefined, true)).rejects.toThrow('换绑回执超时')
    expect(JSON.parse(readConfigRaw()).enabled).toBe(false)
  })

  it('set-remote-access-enabled：ack 失败且回滚写也失败（dataDir 只读）→ 原始错误照常上抛 + 回滚失败响亮日志（C5-4 可归因）', async () => {
    seedConfig(false)
    const deps = makeDeps({ port: 3310 })
    await loadHandlers(deps)
    // chmod 时序：sendFrame mock 被调即首写已完成——此刻才把 dataDir 变只读，让 catch
    // 块内的回滚写必败（handler 首写仍在 try 外，先 chmod 会卡死首写而非回滚）
    sendFrameMock.mockImplementation(async () => {
      chmodSync(TMP_DATA_DIR, 0o500)
      return { ok: false, bound: 'lan', detail: 'listen failed: boom' }
    })
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await expect(handlers.get('set-remote-access-enabled')!(undefined, true)).rejects.toThrow('listen failed: boom')
      expect(errorSpy.mock.calls.map(String).join('\n')).toContain('状态回写也失败')
    } finally {
      chmodSync(TMP_DATA_DIR, 0o700)
      errorSpy.mockRestore()
    }
  })

  it('set-remote-access-enabled：状态不变（false→false）且 /health 与文件一致 → 不发帧（幂等无操作）', async () => {
    // DR-9 同向分支先问 /health 事实：服务端必须可达且自报关态（/health 不可读时按不可知
    // 显式失败，不再静默返回文件值）
    const port = await startHealthServer({ status: 'ok', uptime: 1 })
    seedConfig(false)
    const deps = makeDeps({ port })
    await loadHandlers(deps)

    await handlers.get('set-remote-access-enabled')!(undefined, false)

    expect(sendFrameMock).not.toHaveBeenCalled()
    expect(deps.runtime.restartForConfigChange).not.toHaveBeenCalled()
  })

  // ── NF-03 回滚写保护（只恢复开关值，不碰 token）──────────────────────
  it('set-remote-access-enabled：in-flight 回滚写失败 → 原始「操作冲突」错误照常上抛 + 回滚失败响亮日志（NF-03）', async () => {
    seedConfig(true)
    const deps = makeDeps({ port: 3310 })
    await loadHandlers(deps)
    // chmod 时序同 (d) 分支 C5-4 用例：sendFrame 被调即首写已完成，此刻才收回目录写权限，
    // 让 catch 块内的回滚写必败（handler 首写仍在 try 外，先 chmod 会卡死首写）
    sendFrameMock.mockImplementation(async () => {
      chmodSync(TMP_DATA_DIR, 0o500)
      return { ok: false, bound: 'lan', detail: 'rebind in-flight' }
    })
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await expect(handlers.get('set-remote-access-enabled')!(undefined, false)).rejects.toThrow('操作冲突')
      expect(errorSpy.mock.calls.map(String).join('\n')).toContain('状态回滚也失败')
    } finally {
      chmodSync(TMP_DATA_DIR, 0o700)
      errorSpy.mockRestore()
    }
  })

  it('set-remote-access-enabled：等待窗内 token 被另一写方轮换 → 回滚只恢复开关值，不把 token 改回旧值（NF-03）', async () => {
    const oldToken = 'a'.repeat(64)
    const rotatedToken = 'b'.repeat(64)
    seedConfig(true, oldToken)
    const deps = makeDeps({ port: 3310 })
    await loadHandlers(deps)
    // 等待窗内另一写方改写文件（设置页轮换 token）：整份快照写回会把新 token 覆盖回旧值
    sendFrameMock.mockImplementation(async () => {
      seedConfig(false, rotatedToken)
      return { ok: false, bound: 'lan', detail: 'rebind in-flight' }
    })

    await expect(handlers.get('set-remote-access-enabled')!(undefined, false)).rejects.toThrow('操作冲突')
    const restored = JSON.parse(readConfigRaw()) as { enabled: boolean; token: string }
    // 开关值回到点击前事实
    expect(restored.enabled).toBe(true)
    // token 不被回滚触碰：仍是等待窗内轮换后的新值
    expect(restored.token).toBe(rotatedToken)
  })

  it('set-remote-access-enabled：runtime 未跑（目标快照 null）→ 只落盘不发帧', async () => {
    seedConfig(false)
    const deps = makeDeps({ port: null })
    await loadHandlers(deps)

    const result = (await handlers.get('set-remote-access-enabled')!(undefined, true)) as { enabled: boolean }

    expect(result.enabled).toBe(true)
    expect(sendFrameMock).not.toHaveBeenCalled()
    expect(deps.runtime.restartForConfigChange).not.toHaveBeenCalled()
    expect(JSON.parse(readConfigRaw()).enabled).toBe(true)
  })

  it('set-remote-access-enabled：非 boolean 输入 → 抛错且不发帧不落盘', async () => {
    seedConfig(false)
    const deps = makeDeps({ port: 3310 })
    await loadHandlers(deps)

    await expect(handlers.get('set-remote-access-enabled')!(undefined, 'true')).rejects.toThrow('must be a boolean')
    await expect(handlers.get('set-remote-access-enabled')!(undefined, 1)).rejects.toThrow('must be a boolean')
    expect(sendFrameMock).not.toHaveBeenCalled()
    expect(deps.runtime.restartForConfigChange).not.toHaveBeenCalled()
    // 缺文件场景未落盘（guard 在写之前拒绝）
    expect(existsSync(CONFIG_PATH)).toBe(true) // seed 过，未被改写
    expect(JSON.parse(readConfigRaw()).enabled).toBe(false)
  })

  // ── C2-F2 未知态回查 / DR-9 同向对齐 ─────────────────────────────
  // ack 超时不是「失败」，是「未知」（server 可能已换绑、ack 回程丢），所以错误路径
  // 回查 /health 自报的绑定面（开态才含 app:'taiji'）后再落盘，不猜。
  describe('C2-F2 / DR-9（/health 反查绑定面）', () => {
    it('ack 超时且 /health 自报 app=taiji（server 已换绑）→ 文件同步为开启 + 错误说明按事实同步', async () => {
      const port = await startHealthServer({ status: 'ok', uptime: 1, app: 'taiji', hostname: 'h', appVersion: '0.0.0', protocolVersion: 1 })
      seedConfig(false)
      const deps = makeDeps({ port })
      await loadHandlers(deps)
      sendFrameMock.mockRejectedValue(new Error('换绑回执超时：本机 runtime 未回应 ack'))

      await expect(handlers.get('set-remote-access-enabled')!(undefined, true)).rejects.toThrow('已按 runtime 实际状态同步为开启')
      // 文件跟 server 事实走：未知态不得写成确定关态（ADR-0122 ⑨）
      expect((JSON.parse(readConfigRaw()) as { enabled: boolean }).enabled).toBe(true)
    })

    it('点「关」但 ack 超时且 /health 自报开态 → 文件按事实回写开启（未知先回查事实，不直接写关）', async () => {
      // 与上一条的区别：请求值 = 关（先把文件写成 false），而 server 实际已换绑到 LAN。
      // 这一支才能钉住「纠偏写」本身——只断言「文件为 true」时，若请求值本来就是 true，
      // 首次写入就能让断言变绿，删掉纠偏写也照样通过。
      const port = await startHealthServer({ status: 'ok', uptime: 1, app: 'taiji', hostname: 'h', appVersion: '0.0.0', protocolVersion: 1 })
      seedConfig(true)
      const deps = makeDeps({ port })
      await loadHandlers(deps)
      sendFrameMock.mockRejectedValue(new Error('换绑回执超时：本机 runtime 未回应 ack'))

      await expect(handlers.get('set-remote-access-enabled')!(undefined, false)).rejects.toThrow('已按 runtime 实际状态同步为开启')
      // 请求值是 false，文件仍必须是 true —— 只有纠偏写能产生这个结果
      expect((JSON.parse(readConfigRaw()) as { enabled: boolean }).enabled).toBe(true)
    })

    it('ack 超时且 /health 无关态（server 确实在回环）→ 文件落关态，错误标注已确认', async () => {
      const port = await startHealthServer({ status: 'ok', uptime: 1 })
      seedConfig(true)
      const deps = makeDeps({ port })
      await loadHandlers(deps)
      sendFrameMock.mockRejectedValue(new Error('换绑回执超时：本机 runtime 未回应 ack'))

      await expect(handlers.get('set-remote-access-enabled')!(undefined, false)).rejects.toThrow('已确认 runtime 处于关态')
      expect((JSON.parse(readConfigRaw()) as { enabled: boolean }).enabled).toBe(false)
    })

    it('文件值与点击值相同但 /health 与文件不一致 → 真的发帧对齐（DR-9）', async () => {
      // 上一次超时残留：文件=关，server 实际 LAN 开。同向点「关」必须能把 server 拉回回环
      const port = await startHealthServer({ status: 'ok', uptime: 1, app: 'taiji', hostname: 'h', appVersion: '0.0.0', protocolVersion: 1 })
      seedConfig(false)
      const deps = makeDeps({ port })
      await loadHandlers(deps)

      const result = (await handlers.get('set-remote-access-enabled')!(undefined, false)) as { enabled: boolean }

      expect(sendFrameMock).toHaveBeenCalledTimes(1)
      expect(sendFrameMock).toHaveBeenCalledWith(port, 'spawn-token', false)
      expect(result.enabled).toBe(false)
    })

    it('文件值与点击值相同且 /health 一致 → 不发帧（幂等，无谓换绑会造成监听瞬断）', async () => {
      const port = await startHealthServer({ status: 'ok', uptime: 1 })
      seedConfig(false)
      const deps = makeDeps({ port })
      await loadHandlers(deps)

      await handlers.get('set-remote-access-enabled')!(undefined, false)

      expect(sendFrameMock).not.toHaveBeenCalled()
    })

    it('同向点击但 /health 不可读（null）→ 显式抛「监听态不可知」、不发帧（NF-02/DR-9）', async () => {
      const port = await closedPort()
      seedConfig(false)
      const deps = makeDeps({ port })
      await loadHandlers(deps)

      // 不可知不是「一致」的证据：不静默返回文件值（那会把漂移藏起来），也不发帧
      await expect(handlers.get('set-remote-access-enabled')!(undefined, false)).rejects.toThrow(
        'runtime 监听态不可知（/health 不可读），未发换绑帧，请稍后重试',
      )
      expect(sendFrameMock).not.toHaveBeenCalled()
      expect((JSON.parse(readConfigRaw()) as { enabled: boolean }).enabled).toBe(false)
    })

    it('ack 超时且 /health 不可读（null）→ 仍按最严态落盘，但错误标注「监听态不可知」而非「runtime 不可达」（NF-02）', async () => {
      const port = await closedPort()
      seedConfig(true)
      const deps = makeDeps({ port })
      await loadHandlers(deps)
      sendFrameMock.mockRejectedValue(new Error('换绑回执超时：本机 runtime 未回应 ack'))

      let message = ''
      try {
        await handlers.get('set-remote-access-enabled')!(undefined, false)
        throw new Error('expected the handler to reject')
      } catch (error) {
        message = error instanceof Error ? error.message : String(error)
      }
      // 文案不得把「/health 读不到」断言成「runtime 不可达」这个事实
      expect(message).toContain('runtime 监听态不可知（/health 不可读），已按最严态落盘')
      expect(message).not.toContain('runtime 不可达，已按最严态落盘')
      // fail-closed 不变：不可知仍写最严态（关）
      expect((JSON.parse(readConfigRaw()) as { enabled: boolean }).enabled).toBe(false)
    })
  })

  // ── mobileDistReady 探测（AM1：E5 显形，bridge 面板读时点测）──────────────
  // getAppPath 指向临时根 <DIST_ROOT>/apps/electron → resolveMobileDistPath
  // 解析为 <DIST_ROOT>/packages/mobile-renderer/dist，目录存在性完全由测试控制。
  describe('mobileDistReady 探测', () => {
    const DIST_ROOT = mkdtempSync(join(tmpdir(), 'remote-access-dist-'))
    const MOBILE_DIST = join(DIST_ROOT, 'packages', 'mobile-renderer', 'dist')

    afterAll(() => {
      rmSync(DIST_ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
      getAppPathMock.mockReturnValue('/mock-repo/apps/electron')
    })

    it('dist 目录存在 → mobileDistReady=true', async () => {
      mkdirSync(MOBILE_DIST, { recursive: true })
      getAppPathMock.mockReturnValue(join(DIST_ROOT, 'apps', 'electron'))
      seedConfig(true)
      await loadHandlers()

      const info = (await handlers.get('get-remote-access-info')!()) as { mobileDistReady: boolean }
      expect(info.mobileDistReady).toBe(true)
    })

    it('dist 目录缺失 → mobileDistReady=false（statSync ENOENT 降级 false，不抛错）', async () => {
      rmSync(MOBILE_DIST, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
      getAppPathMock.mockReturnValue(join(DIST_ROOT, 'apps', 'electron'))
      seedConfig(true)
      await loadHandlers()

      const info = (await handlers.get('get-remote-access-info')!()) as { mobileDistReady: boolean }
      expect(info.mobileDistReady).toBe(false)
    })
  })
})

// ── remote-access store 读路径防线单测（C5-1 lstat 前置 / C5-3 stripBom；原独立文件并入——test-growth files 棘轮，真文件系统 fixture 形态同族，test-guard/integration-fs-pool 登记随并归入本文件）──
const VALID_TOKEN = 'a'.repeat(64)

/** 建 FIFO fixture（Node fs 无 mkfifoSync，经系统 mkfifo 命令；tmp 树内自建自删）。 */
function makeFifo(path: string): void {
  execSync(`mkfifo ${JSON.stringify(path)}`)
}

describe('remote-access store 读路径防线（C5-1 lstat 前置 / C5-3 stripBom）', () => {
  let dataDir: string
  let errorSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'remote-access-store-read-'))
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    errorSpy.mockRestore()
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('FIFO 置换：不打开文件立即降级（关态空 token + 响亮告警）——main 读路径不因特殊 inode 挂起', () => {
    const fifoPath = join(dataDir, REMOTE_ACCESS_FILENAME)
    makeFifo(fifoPath)
    const config = readRemoteAccessConfig(dataDir)
    expect(config.enabled).toBe(false)
    expect(config.token).toBe('')
    expect(errorSpy.mock.calls.join('\n')).toContain('不是常规文件')
    // 原文件未被改动（仍是 FIFO，不是被重建写回的常规文件）
    expect(readRemoteAccessConfig(dataDir).token).toBe('')
  })

  it('目录置换：lstat isFile 不命中，同型降级（不触发 EISDIR 读失败路径的差异文案）', () => {
    mkdirSync(join(dataDir, REMOTE_ACCESS_FILENAME))
    const config = readRemoteAccessConfig(dataDir)
    expect(config.enabled).toBe(false)
    expect(config.token).toBe('')
    expect(errorSpy.mock.calls.join('\n')).toContain('不是常规文件')
  })

  it('UTF-8 with BOM 的合法存档：stripBom 后正常载入（不触发 E10 静默轮换 token）', () => {
    const config = { enabled: true, token: VALID_TOKEN, createdAt: '2026-12-10T00:00:00.000Z' }
    writeFileSync(join(dataDir, REMOTE_ACCESS_FILENAME), '\uFEFF' + JSON.stringify(config), 'utf-8')
    const loaded = readRemoteAccessConfig(dataDir)
    expect(loaded.enabled).toBe(true)
    expect(loaded.token).toBe(VALID_TOKEN)
    // 无 E10 重建告警（BOM 形态不是损坏）
    expect(errorSpy.mock.calls.join('\n')).not.toContain('内容损坏')
    // 未被重建写回（token 未轮换）
    expect(readFileSync(join(dataDir, REMOTE_ACCESS_FILENAME), 'utf-8').charCodeAt(0)).toBe(0xfeff)
  })

  it('BOM + 真损坏内容：仍走既有 E10 重建（stripBom 不放宽损坏判据，新 token 写回）', () => {
    writeFileSync(join(dataDir, REMOTE_ACCESS_FILENAME), '\uFEFF{not json', 'utf-8')
    const rebuilt = readRemoteAccessConfig(dataDir)
    expect(rebuilt.enabled).toBe(false)
    expect(rebuilt.token).not.toBe('')
    expect(rebuilt.token).toMatch(/^[0-9a-f]{64}$/)
    expect(errorSpy.mock.calls.join('\n')).toContain('内容损坏')
  })

  it('常规文件既有行为不回归：合法存档照常载入（lstat 前置零影响）', () => {
    const config = { enabled: true, token: VALID_TOKEN, createdAt: '2026-12-10T00:00:00.000Z' }
    writeRemoteAccessConfig(config, dataDir)
    const loaded = readRemoteAccessConfig(dataDir)
    expect(loaded).toEqual(config)
    expect(errorSpy).not.toHaveBeenCalled()
  })
})
