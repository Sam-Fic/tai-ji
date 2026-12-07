/**
 * QuotaWatchService 编排 mkdtemp 单测（mock 子进程 + 真 fs 状态目录；真进程链路走
 * run-arm.mjs / run-detect.mjs 真机探针——见 e2e-map 登记）。覆盖面（coverage-gate
 * 增量面的编排半边——决策纯函数半边在 quota-watch.test.ts）：
 *  - arm 全链成功：名额占位 → 目标解析 → quota/fetcher 解析 → 凭据 → 执行器 →
 *    spawn + stdin 帧 → watch.json running → 成功回执（字段口径）
 *  - 各解析失败短路：quota 缺失（no-fetcher）/ 凭据缺失（no-credential）/
 *    CLI 产物缺失（未构建）——零进程启动
 *  - 单名额 fail-closed：corrupt 状态在场 → 拒绝启动（card-05-7）
 *  - 退出边沿：child exit → 无结果文件 → failed 收口 + 唤醒消息投递（G4/L8 mock 半边）
 *  - stop：终态写 + pid 身份核验（已死按已结束收尾，L4 mock 半边）
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'

import { getProviderExtrasPath, getQuotaWatchStatePath } from '@zhushanwen/extension-protocol/provider-store-paths'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { QUOTA_WATCH_FINISHED_CUSTOM_TYPE } from '../quota-watch/deliver.ts'
import { QuotaWatchService } from '../quota-watch/arm.ts'

// spawn 全 mock（编排测试不发真进程）；执行器走本进程 node（assertLaunchCommandAvailable
// 对绝对路径做 X_OK 探测，process.execPath 恒过）。
const fakeChild = new EventEmitter() as EventEmitter & {
  pid: number
  stdin: { on: (event: string, cb: (chunk: unknown) => void) => void, write: ReturnType<typeof vi.fn>, end: () => void, unref?: () => void }
  kill: (signal?: string) => boolean
  unref: () => void
  exitCode: number | null
  signalCode: string | null
  stdout: { on: (event: string, cb: (chunk: unknown) => void) => void }
  stderr: { on: (event: string, cb: (chunk: unknown) => void) => void }
}
Object.assign(fakeChild, {
  pid: 424242,
  stdin: { on: vi.fn(), write: vi.fn(), end: vi.fn(), unref: vi.fn() },
  kill: vi.fn(() => true),
  unref: vi.fn(),
  exitCode: null,
  signalCode: null,
  stdout: { on: vi.fn() },
  stderr: { on: vi.fn() },
})
const spawnMock = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return { ...actual, spawn: spawnMock }
})
/** 投递端口默认无绑定（走 pi.sendMessage 直发兜底）；port 用例内覆写。 */
const deliveryPortMock = vi.hoisted(() => vi.fn(() => undefined))
vi.mock('@zhushanwen/pi-delivery-port', () => ({
  getDeliveryPort: deliveryPortMock,
}))
vi.mock('../quota-watch/cli-path.ts', () => ({
  resolveQuotaWatchCliPath: vi.fn(() => '/fake/staged/quota-watch-cli.js'),
}))
vi.mock('@zhushanwen/subagent-engine-sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@zhushanwen/subagent-engine-sdk')>()
  return {
    ...actual,
    resolveEngineNodeLaunch: vi.fn(async () => ({ command: process.execPath, args: ['fake-cli-entry.js'], electronRunAsNode: false })),
  }
})

const SESSION = 'arm-unit-sess'
const PROVIDER = 'prov-a'

let dataDir = ''
let agentDir = ''
const sentMessages: Array<{ customType: string }> = []

/** 编排 mock pi（与 hot-reload-quota-bundle 同鸭子形状；sendMessage 捕获投递）。 */
function makePi() {
  return {
    registerVirtualModel: vi.fn(),
    unregisterVirtualModel: vi.fn(),
    on: vi.fn(),
    appendEntry: vi.fn(),
    registerCommand: vi.fn(),
    registerTool: vi.fn(),
    sendMessage: vi.fn((message: { customType: string }) => { sentMessages.push(message) }),
    getSettings: vi.fn(() => ({ retry: { enabled: true, maxRetries: 3, baseDelayMs: 2000 } })),
  }
}

function makeService(pi = makePi()): { service: QuotaWatchService, pi: ReturnType<typeof makePi> } {
  const service = new QuotaWatchService(pi as never, {
    getRouteView: () => undefined,
    readFreshQuotaSnapshots: () => new Map(),
  })
  return { service, pi }
}

/** arm 全链 fixture：providers.json（exclusive key）+ 专属 Key 文件 + fetcher 覆盖信封。 */
function seedWatchSurface(): void {
  mkdirSync(join(agentDir, 'config'), { recursive: true })
  writeFileSync(getProviderExtrasPath(agentDir), JSON.stringify({
    version: 1,
    providers: { [PROVIDER]: { quota: { enabled: true, fetcher: 'test-fetcher', credentialSource: 'exclusive', apiKeySet: true } } },
  }), 'utf8')
  mkdirSync(join(dataDir, 'secrets'), { recursive: true })
  writeFileSync(join(dataDir, 'secrets', `${PROVIDER}-apikey.txt`), 'sk-test\n', 'utf8')
  mkdirSync(join(dataDir, 'remote-config'), { recursive: true })
  writeFileSync(join(dataDir, 'remote-config', 'quota-fetchers.json'), JSON.stringify({
    version: 1, checkedAt: Date.now(), source: 'test', etags: {},
    data: { version: 1, fetchers: { 'test-fetcher': {
      label: 'Test', auth: ['api-key'], credential: 'bearer',
      requests: [{ name: 'main', url: 'http://127.0.0.1:9/quota' }],
      windows: [{ slot: 'fiveHour', pct: { path: 'data.pct', via: 'direct' }, resetSec: { path: 'data.resetMs', mode: 'relativeMs' } }],
    } } },
  }), 'utf8')
}

function armInput(untilMs: number | null = 60_000): { sessionId: string, explicitProviderId: string | null, untilMs: number | null, ctx: never } {
  return { sessionId: SESSION, explicitProviderId: PROVIDER, untilMs, ctx: {} as never }
}

/** spawn mock 装配：同步返回 fake child，微任务后 emit spawn（awaitSpawn 解锁）。 */
function arrangeSpawnSuccess(): void {
  fakeChild.removeAllListeners()
  fakeChild.exitCode = null
  fakeChild.signalCode = null
  fakeChild.pid = 424242
  spawnMock.mockImplementation(() => {
    queueMicrotask(() => fakeChild.emit('spawn'))
    return fakeChild
  })
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'quota-watch-arm-unit-data-'))
  agentDir = mkdtempSync(join(tmpdir(), 'quota-watch-arm-unit-agent-'))
  process.env.TAIJI_AGENT_DATA_DIR = dataDir
  process.env.PI_CODING_AGENT_DIR = agentDir
  sentMessages.length = 0
  arrangeSpawnSuccess()
})

afterEach(() => {
  delete process.env.TAIJI_AGENT_DATA_DIR
  delete process.env.PI_CODING_AGENT_DIR
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  rmSync(agentDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  spawnMock.mockReset()
  arrangeSpawnSuccess()
})

describe('QuotaWatchService.arm：全链成功（编排 mock 半边）', () => {
  it('spawn + stdin 帧 + watch.json running + 成功回执', async () => {
    seedWatchSurface()
    const { service } = makeService()
    const receipt = await service.arm(armInput())
    expect(receipt.level).toBe('info')
    expect(receipt.providerId).toBe(PROVIDER)
    expect(receipt.untilMs).toBe(60_000)
    expect(receipt.alreadyRunning).toBe(false)

    // spawn 命令面：注入执行器 + fake cliPath；env 契约 TAIJI_AGENT_DATA_DIR 同值
    expect(spawnMock).toHaveBeenCalledTimes(1)
    const [command, args, options] = spawnMock.mock.calls[0] as [string, string[], { env: Record<string, string>, detached: boolean }]
    expect(command).toBe(process.execPath)
    expect(args).toContain('fake-cli-entry.js')
    expect(options.env['TAIJI_AGENT_DATA_DIR']).toBe(dataDir)
    expect(options.detached).toBe(true)

    // stdin 帧：首行 JSON（sessionId/providerId 回写）
    const stdinWrite = fakeChild.stdin.write as ReturnType<typeof vi.fn>
    expect(stdinWrite).toHaveBeenCalledTimes(1)
    const frame = JSON.parse((stdinWrite.mock.calls[0] as [string])[0])
    expect(frame.sessionId).toBe(SESSION)
    expect(frame.providerId).toBe(PROVIDER)

    // 状态落盘：running + providerId + target explicit
    const state = JSON.parse(readFileSync(getQuotaWatchStatePath(dataDir, SESSION), 'utf8'))
    expect(state.status).toBe('running')
    expect(state.providerId).toBe(PROVIDER)
    expect(state.pid).toBe(424242)
    expect(state.target).toEqual({ kind: 'explicit' })
  })

  it('CLI 产物缺失 → error 回执零进程启动（resolveQuotaWatchCliPath null 短路）', async () => {
    seedWatchSurface()
    const cliPathModule = await import('../quota-watch/cli-path.ts')
    vi.mocked(cliPathModule.resolveQuotaWatchCliPath).mockReturnValueOnce(null)
    const { service } = makeService()
    const receipt = await service.arm(armInput())
    expect(receipt.level).toBe('error')
    expect(receipt.text).toContain('守望 CLI 未构建')
    expect(spawnMock).not.toHaveBeenCalled()
  })

  it('quota 配置缺失 → no-fetcher 回执零进程启动', async () => {
    // 不写 providers.json：readProviderQuotaConfig null
    const { service } = makeService()
    const receipt = await service.arm(armInput())
    expect(receipt.level).toBe('error')
    expect(spawnMock).not.toHaveBeenCalled()
  })

  it('凭据缺失（exclusive 且 Key 文件缺）→ no-credential 回执零进程启动', async () => {
    mkdirSync(join(agentDir, 'config'), { recursive: true })
    writeFileSync(getProviderExtrasPath(agentDir), JSON.stringify({
      version: 1,
      providers: { [PROVIDER]: { quota: { enabled: true, fetcher: 'test-fetcher', credentialSource: 'exclusive', apiKeySet: true } } },
    }), 'utf8')
    const { service } = makeService()
    const receipt = await service.arm(armInput())
    expect(receipt.level).toBe('error')
    expect(receipt.text).toContain('无可用凭据')
    expect(spawnMock).not.toHaveBeenCalled()
  })

  it('凭据读盘异常（Key 路径是目录）→ credential-unavailable 分支短路零进程启动', async () => {
    seedWatchSurface()
    // 专属 Key 路径换成目录：readFileSync EISDIR 上抛 → 链捕获分流 unavailable（arm 侧出口统一文案）
    rmSync(join(dataDir, 'secrets', `${PROVIDER}-apikey.txt`))
    mkdirSync(join(dataDir, 'secrets', `${PROVIDER}-apikey.txt`))
    const { service } = makeService()
    const receipt = await service.arm(armInput())
    expect(receipt.level).toBe('error')
    expect(receipt.text).toContain('无额度查询配置或无可用凭据')
    expect(spawnMock).not.toHaveBeenCalled()
  })

  it('quota 配置已停用（enabled=false）→ no-fetcher 分支短路零进程启动', async () => {
    mkdirSync(join(agentDir, 'config'), { recursive: true })
    writeFileSync(getProviderExtrasPath(agentDir), JSON.stringify({
      version: 1,
      providers: { [PROVIDER]: { quota: { enabled: false, fetcher: 'test-fetcher' } } },
    }), 'utf8')
    const { service } = makeService()
    const receipt = await service.arm(armInput())
    expect(receipt.level).toBe('error')
    expect(receipt.text).toContain('无额度查询配置或无可用凭据')
    expect(spawnMock).not.toHaveBeenCalled()
  })

  it('单名额 fail-closed：corrupt 状态在场 → 拒绝启动（card-05-7）', async () => {
    seedWatchSurface()
    mkdirSync(join(dataDir, 'ext-sessions', SESSION, 'quota-watch'), { recursive: true })
    const statePath = getQuotaWatchStatePath(dataDir, SESSION)
    writeFileSync(`${statePath}.corrupt-marker`, '', 'utf8')
    const { service } = makeService()
    const receipt = await service.arm(armInput())
    expect(receipt.level).toBe('error')
    expect(receipt.text).toContain('拒绝启动')
    expect(spawnMock).not.toHaveBeenCalled()
  })

  it('旧结果清理失败（result.json 是目录）→ error 回执零进程启动', async () => {
    seedWatchSurface()
    const watchDir = join(dataDir, 'ext-sessions', SESSION, 'quota-watch')
    mkdirSync(watchDir, { recursive: true })
    mkdirSync(join(watchDir, 'result.json'))
    const { service } = makeService()
    const receipt = await service.arm(armInput())
    expect(receipt.level).toBe('error')
    expect(receipt.text).toContain('旧守望结果文件清理失败')
    expect(spawnMock).not.toHaveBeenCalled()
  })

  it('日志句柄打开失败（watch.log 是目录）→ error 回执零进程启动', async () => {
    seedWatchSurface()
    const watchDir = join(dataDir, 'ext-sessions', SESSION, 'quota-watch')
    mkdirSync(join(watchDir, 'watch.log'), { recursive: true })
    const { service } = makeService()
    const receipt = await service.arm(armInput())
    expect(receipt.level).toBe('error')
    expect(receipt.text).toContain('守望日志打开失败')
    expect(spawnMock).not.toHaveBeenCalled()
  })

  it('spawn 抛错 → error 回执 + 日志句柄收口零进程启动', async () => {
    seedWatchSurface()
    spawnMock.mockImplementationOnce(() => { throw new Error('boom') })
    const { service } = makeService()
    const receipt = await service.arm(armInput())
    expect(receipt.level).toBe('error')
    expect(receipt.text).toContain('守望子进程启动失败')
  })

  it('边沿竞态兜底：spawn 返回时子进程已退出 → 补收尾（watch.json failed）', async () => {
    seedWatchSurface()
    spawnMock.mockImplementation(() => {
      fakeChild.exitCode = 1
      queueMicrotask(() => fakeChild.emit('spawn'))
      return fakeChild
    })
    const { service } = makeService()
    await service.arm(armInput())
    const statePath = getQuotaWatchStatePath(dataDir, SESSION)
    for (let i = 0; i < 50; i++) {
      await flushMicrotasks()
      if (existsSync(statePath) && JSON.parse(readFileSync(statePath, 'utf8')).status === 'failed') break
    }
    expect(JSON.parse(readFileSync(statePath, 'utf8')).status).toBe('failed')
  })
})

describe('QuotaWatchService：退出边沿与 stop（编排 mock 半边）', () => {
  it('child exit 无结果文件 → failed 收口 + 唤醒消息投递（no-result mock 半边）', async () => {
    seedWatchSurface()
    const { service } = makeService()
    await service.arm(armInput())
    fakeChild.emit('exit', 0)
    // 投递链异步收敛（handleChildExit → finalizeTerminal → deliverWatchFinished）
    const statePath = getQuotaWatchStatePath(dataDir, SESSION)
    for (let i = 0; i < 50; i++) {
      await flushMicrotasks()
      if (existsSync(statePath) && JSON.parse(readFileSync(statePath, 'utf8')).status === 'failed') break
    }
    const state = JSON.parse(readFileSync(statePath, 'utf8'))
    expect(state.status).toBe('failed')
    expect(state.delivered).toBe(true)
    expect(sentMessages.map((m) => m.customType)).toContain(QUOTA_WATCH_FINISHED_CUSTOM_TYPE)
  })

  it('投递端口在场 → deliver accepted 收口（delivered true + 端口 id）', async () => {
    seedWatchSurface()
    const portDeliver = vi.fn(() => ({ kind: 'accepted', id: 'port-delivery-1' }))
    deliveryPortMock.mockReturnValueOnce({ deliver: portDeliver })
    const { service } = makeService()
    await service.arm(armInput())
    fakeChild.emit('exit', 0)
    const statePath = getQuotaWatchStatePath(dataDir, SESSION)
    for (let i = 0; i < 50; i++) {
      await flushMicrotasks()
      if (existsSync(statePath) && JSON.parse(readFileSync(statePath, 'utf8')).status === 'failed') break
    }
    const state = JSON.parse(readFileSync(statePath, 'utf8'))
    expect(state.status).toBe('failed')
    expect(state.delivered).toBe(true)
    expect(state.deliveryId).toBe('port-delivery-1')
    expect(portDeliver).toHaveBeenCalledTimes(1)
    expect(sentMessages).toHaveLength(0)
  })

  it('投递端口 rejected → delivered=false 留待对账补投', async () => {
    seedWatchSurface()
    deliveryPortMock.mockReturnValueOnce({ deliver: vi.fn(() => ({ kind: 'rejected', reason: 'session-busy' })) })
    const { service } = makeService()
    await service.arm(armInput())
    fakeChild.emit('exit', 0)
    const statePath = getQuotaWatchStatePath(dataDir, SESSION)
    for (let i = 0; i < 50; i++) {
      await flushMicrotasks()
      if (existsSync(statePath) && JSON.parse(readFileSync(statePath, 'utf8')).status === 'failed') break
    }
    const state = JSON.parse(readFileSync(statePath, 'utf8'))
    expect(state.status).toBe('failed')
    expect(state.delivered).toBe(false)
    expect(state.deliveryId).toBeUndefined()
  })

  it('stop：running → 终态写 stopped + 死 pid 按已结束收尾回执', async () => {
    seedWatchSurface()
    const { service } = makeService()
    await service.arm(armInput())
    const receipt = await service.stop(SESSION)
    expect(receipt.level).toBe('info')
    const state = JSON.parse(readFileSync(getQuotaWatchStatePath(dataDir, SESSION), 'utf8'))
    expect(state.status).toBe('stopped')
  })

  it('stop：终态写失败（状态目录只读）→ 信号仍发 + 回执带原因（card-05-2）', async () => {
    seedWatchSurface()
    // 本进程 pid：alive + startSec 匹配 → identity alive-matching → 信号段执行
    fakeChild.pid = process.pid
    const { service } = makeService()
    await service.arm(armInput())
    // 状态目录收紧为只读：writeWatchState 抛 → terminalWriteError 路径
    const { chmodSync } = await import('node:fs')
    chmodSync(join(dataDir, 'ext-sessions', SESSION, 'quota-watch'), 0o555)
    const receipt = await service.stop(SESSION)
    expect(receipt.level).toBe('error')
    expect(receipt.text).toContain('守望终态写入失败')
    expect(fakeChild.kill).toHaveBeenCalledWith('SIGTERM')
    chmodSync(join(dataDir, 'ext-sessions', SESSION, 'quota-watch'), 0o700)
  })
})
