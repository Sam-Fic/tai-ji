/**
 * holder 通道族合并产物（test-growth cpu/files 棘轮并簇）：runtime ← holder 的完整
 * socket 客户端层 + 进程编排 + RpcClient holder 分支 + ProcessManager 协同，四文件
 * 同产物（同目录机械合并，vi.mock 相对路径不变；原文件头注释随各节横幅保留）。
 *
 * 并入来源（基名）：
 *  - holder-socket（HolderSocket 握手/帧收发/失败路径/listHolderInstances，11 例）
 *  - holder-process（spawnViaHolder/resumeViaHolder/HolderChildProcess 帧编排/checkpoint
 *    边界契约，17 例）
 *  - rpc-client-holder（RpcClient.start() holder 分支 + relabel 转发，2 例）
 *  - process-manager-holder（primeHolderResume/resolveHeldInstance + rethrowSpawnFailure
 *    两转译分支，5 例）
 *
 * mock 注册与互斥核查：
 *  - 文件级 vi.mock 仅 process-manager-holder 原有的两条（../find-pi-executable.js 桩 +
 *    node:child_process spawn 桩 throw ENOENT）。holder 模式下 spawn 只在 rpc-client
 *    direct 分支可达（holderMode() 判据 = TAIJI_PI_HOLDER_SOCKET 在场，socket 三节全
 *    走 holder 通道），findPiExecutable 仅 process-manager.ts import（RpcClient holder
 *    分支 cmd 取 options.piCommand ?? 'pi'，不经探测）——两桩不触达其余三节行为。
 *  - find-pi-executable.test.ts 不并入本产物：它需要被测模块真身 + 自己的
 *    node:child_process execSync 工厂（与本产物 spawn 桩同模块不同工厂，vi.mock 文件级
 *    单工厂互斥），且被测域（打包态二进制查找）与 holder 通道不同族。
 *
 * 形态：同进程 fake holder server（UDS 回环，helpers/fake-holder-server.ts）走真实
 * socket，事件断言、无 sleep 盲等（waitFor 挂在 socket data/close/error/end 事件上复检，
 * 超时仅作失败兜底 deadline）。
 *
 * 运行：cd packages/runtime && npx vitest run src/infra/pi/__tests__/holder-channel.test.ts
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Server, Socket } from 'node:net'
import {
  HolderSocket,
  holderFatal,
  listHolderInstances,
  setHolderFatalHandler,
  type HolderFrame,
} from '../holder-socket.js'
import {
  HolderChildProcess,
  findHolderInstance,
  holderMode,
  resumeViaHolder,
  spawnViaHolder,
  type HolderInstanceInfo,
  type HolderSpawnRequest,
} from '../holder-process.js'
import { ProcessManager } from '../process-manager.js'
import { RpcClient } from '../rpc-client.js'
import { getSessionStoreDir } from '@taiji/shared/paths'
import { holderInstance, startFakeHolder, type FakeHolderServer } from './helpers/fake-holder-server.js'

// ── 事件驱动等待的 socket 活动源（mock node:net 给每个真实 socket 挂事件监听）──
// 同文件内 fake holder server ↔ HolderSocket/RpcClient 全走真实 UDS，双向收发的事件
// （data/close/error/end）即确定性完成信号；每批同步事件完成后经 microtask 通知等待者。
const socketActivity = vi.hoisted(() => ({ listeners: new Set<() => void>() }))

vi.mock('node:net', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:net')>()
  const notify = (): void => {
    queueMicrotask(() => {
      for (const listener of [...socketActivity.listeners]) listener()
    })
  }
  const register = (socket: Socket): void => {
    socket.on('data', notify)
    socket.on('close', notify)
    socket.on('error', notify)
    socket.on('end', notify)
  }
  const createConnection = (...args: unknown[]): Socket => {
    const socket = (actual.createConnection as (...a: unknown[]) => Socket)(...args)
    register(socket)
    return socket
  }
  const createServer = (...args: unknown[]): Server => {
    const server = (actual.createServer as (...a: unknown[]) => Server)(...args)
    server.on('connection', (socket: Socket) => register(socket))
    return server
  }
  return { ...actual, createConnection, createServer }
})

/** 等下一批 socket 活动通知（任一方向 data / close / error / end 事件后 resolve）。 */
function nextSocketActivity(): Promise<void> {
  return new Promise((resolve) => {
    const listener = (): void => {
      socketActivity.listeners.delete(listener)
      resolve()
    }
    socketActivity.listeners.add(listener)
  })
}

/**
 * 事件驱动条件等待：条件成立立即返回；未成立则挂到 socket 活动通知上（任一方向收到
 * data / close / error / end 事件后复检），满足即 resolve。超时仅作失败兜底 deadline。
 */
async function waitFor(cond: () => boolean, what = 'condition', timeoutMs = 5_000): Promise<void> {
  if (cond()) return
  await new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout>
    const check = (): void => {
      let ok = false
      try { ok = cond() } catch { ok = false }
      if (!ok) return
      clearTimeout(timer)
      socketActivity.listeners.delete(check)
      resolve()
    }
    timer = setTimeout(() => {
      socketActivity.listeners.delete(check)
      reject(new Error(`timeout waiting for ${what}`))
    }, timeoutMs)
    socketActivity.listeners.add(check)
  })
}

// ── process-manager-holder 原有文件级替身（全文件生效，见头注互斥核查）────────
// pi 路径探测桩：返回固定不存在路径（dev 转译分支的 ENOENT 失败链入口；holder 用例不 spawn）
const findPiMock = vi.hoisted(() => vi.fn((): string => '/mock-tools/pi'))
vi.mock('../find-pi-executable.js', () => ({ findPiExecutable: findPiMock }))

// spawn 桩：同步抛 ENOENT 形态错误（真实 spawn 对不存在二进制同样以 ENOENT 失败收敛）
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return {
    ...actual,
    spawn: () => {
      throw new Error('spawn /mock-tools/pi ENOENT')
    },
  }
})

// ── 四段各自的模块态夹具（原各文件的顶层 `server` 重名，按节加前缀区分）──────
let sockServer: FakeHolderServer | null = null // ← holder-socket 段
let procServer: FakeHolderServer | null = null // ← holder-process 段
let rpcServer: FakeHolderServer | null = null // ← rpc-client-holder 段
let rpcCwdDir: string | null = null
let pmServer: FakeHolderServer | null = null // ← process-manager-holder 段
let pm: ProcessManager | null = null
const pmTmpDirs: string[] = []

afterEach(async () => {
  await sockServer?.close()
  sockServer = null
  await procServer?.close()
  procServer = null
  await rpcServer?.close()
  rpcServer = null
  if (rpcCwdDir) {
    await rm(rpcCwdDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    rpcCwdDir = null
  }
  await pm?.destroyAll()
  pm = null
  await pmServer?.close()
  pmServer = null
  vi.unstubAllEnvs()
  setHolderFatalHandler(undefined)
  for (const dir of pmTmpDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  }
})

// ════════════════════════════════════════════════════════════════════════════
// ← src/infra/pi/__tests__/holder-socket.test.ts
//
// HolderSocket 单测（runtime ← holder 的 socket 客户端层）。
//
// 被测缺口：本节整个 socket 层（connect 握手 / send 前置与写路径 / next 即时匹配与
// pending 队列 / consume LF 分帧与畸形帧 / error 帧两路 / close 语义 / 意外断连 fatal /
// requiredAddress / listHolderInstances / 模块级 fatal handler）此前零覆盖。
// ════════════════════════════════════════════════════════════════════════════

function makeSocket(onFrame: (frame: HolderFrame) => void = () => {}, onFatal: (error: Error) => void = () => {}): HolderSocket {
  if (!sockServer) throw new Error('fake holder server not started')
  return new HolderSocket(sockServer.socketPath, onFrame, onFatal)
}

describe('HolderSocket.requiredAddress', () => {
  it('env 缺失 → 抛 HOLDER_SOCKET_UNAVAILABLE（带恢复指引）；env 在场 → 返回地址', () => {
    vi.stubEnv('TAIJI_PI_HOLDER_SOCKET', '')
    expect(() => HolderSocket.requiredAddress()).toThrow('HOLDER_SOCKET_UNAVAILABLE: TAIJI_PI_HOLDER_SOCKET is not set')

    vi.stubEnv('TAIJI_PI_HOLDER_SOCKET', '/tmp/holder.sock')
    expect(HolderSocket.requiredAddress()).toBe('/tmp/holder.sock')
  })
})

describe('HolderSocket connect/send/next（握手与帧收发）', () => {
  it('connect 完成 hello 握手：发 hello{runtimeId}，以 hello-ok 应答收尾', async () => {
    sockServer = await startFakeHolder()
    const holder = makeSocket()
    const hello = await holder.connect('rt-1')
    expect(hello.type).toBe('hello-ok')
    expect(hello.holderPid).toBe(31337)
    expect(hello.state).toBe('normal')
    expect(hello.instances).toEqual([])
    expect(sockServer.allFrames()[0]).toEqual({ type: 'hello', runtimeId: 'rt-1' })
    holder.close()
  })

  it('send 写帧到 holder；未连接 / close 后 send 抛 HOLDER_SOCKET_UNAVAILABLE', async () => {
    sockServer = await startFakeHolder()
    // 未连接即 send：前置检查拦截
    const cold = makeSocket()
    expect(() => cold.send({ type: 'ack', instanceId: 1, offset: 0 })).toThrow('HOLDER_SOCKET_UNAVAILABLE: holder socket is not connected')

    const holder = makeSocket()
    await holder.connect('rt-2')
    holder.send({ type: 'ack', instanceId: 1, offset: 12 })
    await waitFor(() => sockServer!.allFrames().some((f) => f.type === 'ack'))
    expect(sockServer.allFrames().find((f) => f.type === 'ack')).toEqual({ type: 'ack', instanceId: 1, offset: 12 })

    // close（intentional）后 socket 已毁：send 走 destroyed 分支抛错，且 close 不触发 fatal
    const fatalSpy = vi.fn()
    holder.onFatal = fatalSpy
    holder.close()
    expect(() => holder.send({ type: 'ack', instanceId: 1, offset: 13 })).toThrow('HOLDER_SOCKET_UNAVAILABLE')
    expect(fatalSpy).not.toHaveBeenCalled()
  })

  it('next：非匹配帧入缓冲并回调 onFrame；匹配帧即时返回；后续到达帧唤醒 pending waiter', async () => {
    sockServer = await startFakeHolder()
    const seenFrames: HolderFrame[] = []
    const holder = makeSocket((frame) => seenFrames.push(frame))
    await holder.connect('rt-3')

    // 非匹配帧（无 pending waiter）：入 frames 缓冲 + onFrame 回调
    sockServer!.push(0, { type: 'paused', instanceId: 1, bufferedBytes: 7 })
    await waitFor(() => seenFrames.length > 0)
    expect(seenFrames[0]).toMatchObject({ type: 'paused', bufferedBytes: 7 })
    // 未命中缓冲的 waiter 进 pending 队列（本用例不满足条件，保持等待即可）
    holder.next(() => false)

    // 缓冲命中：next 即时返回已缓冲帧
    const buffered = await holder.next((f) => f.type === 'paused')
    expect(buffered).toMatchObject({ type: 'paused', bufferedBytes: 7 })

    // pending 唤醒：先挂 waiter，帧后到
    const pending = holder.next((f) => f.type === 'resumed')
    sockServer!.push(0, { type: 'resumed', instanceId: 1 })
    expect(await pending).toMatchObject({ type: 'resumed' })
    holder.close()
  })

  it('帧被切在任意字节边界仍完整解析（consume 的 LF 分帧循环）', async () => {
    sockServer = await startFakeHolder({ muteHello: true })
    const holder = makeSocket()
    const connecting = holder.connect('rt-4')
    // hello 帧发出后（pending waiter 已注册）再手工推 hello-ok：先推半帧，再补齐 + 追加一帧
    await waitFor(() => sockServer!.allFrames().some((f) => f.type === 'hello'))
    const helloOk = JSON.stringify({ type: 'hello-ok', holderPid: 7, state: 'normal', instances: [] }) + '\n'
    sockServer!.pushRaw(0, helloOk.slice(0, 9))
    // 两段写入必须作为两个 chunk 到达：同步连写会被内核合并成一个 chunk，此处让出
    // 一拍事件循环（setImmediate）后再写后半段——测的是分帧重组不是时序。
    await new Promise<void>((r) => setImmediate(r))
    sockServer!.pushRaw(0, helloOk.slice(9) + JSON.stringify({ type: 'resumed', instanceId: 1 }) + '\n')
    const hello = await connecting
    expect(hello.holderPid).toBe(7)
    expect(await holder.next((f) => f.type === 'resumed')).toMatchObject({ type: 'resumed' })
    holder.close()
  })
})

describe('HolderSocket 失败路径（fatal 语义）', () => {
  it('holder 意外断连：pending waiter 被拒 + onFatal（holder socket closed）；intentional close 不触发', async () => {
    sockServer = await startFakeHolder()
    const fatalSpy = vi.fn()
    const holder = makeSocket(() => {}, fatalSpy)
    await holder.connect('rt-5')
    const pending = holder.next((f) => f.type === 'resumed')
    sockServer!.killConnection(0)
    await expect(pending).rejects.toThrow('HOLDER_SOCKET_UNAVAILABLE: holder socket closed')
    await waitFor(() => fatalSpy.mock.calls.length > 0)
    expect(String(fatalSpy.mock.calls[0]?.[0])).toContain('holder socket closed')
    holder.close()
  })

  it('畸形行（非 JSON）：fail(malformed holder frame) 上报 onFatal，不再投递后续帧', async () => {
    sockServer = await startFakeHolder()
    const fatalSpy = vi.fn()
    const holder = makeSocket(() => {}, fatalSpy)
    await holder.connect('rt-6')
    sockServer!.pushRaw(0, '{not-valid-json\n')
    await waitFor(() => fatalSpy.mock.calls.length > 0)
    expect(String(fatalSpy.mock.calls[0]?.[0])).toContain('malformed holder frame')
    holder.close()
  })

  it('error 帧：有 pending waiter → 精确 reject（code: message）；无 waiter → 走 fatal', async () => {
    sockServer = await startFakeHolder()
    // 有 waiter：pending 被 error 帧拒绝，携带 code + message
    const holderA = makeSocket()
    await holderA.connect('rt-7a')
    const pending = holderA.next((f) => f.type === 'resumed')
    sockServer!.push(0, { type: 'error', code: 'E_HOLDER', message: 'instance gone' })
    await expect(pending).rejects.toThrow('E_HOLDER: instance gone')
    holderA.close()

    // 无 waiter：error 帧进 fail → onFatal
    const fatalSpy = vi.fn()
    const holderB = makeSocket(() => {}, fatalSpy)
    await holderB.connect('rt-7b')
    sockServer!.push(1, { type: 'error', code: 'E_HOLDER', message: 'fatal path' })
    await waitFor(() => fatalSpy.mock.calls.length > 0)
    expect((fatalSpy.mock.calls[0]?.[0] as Error).message).toBe('E_HOLDER: fatal path')
    holderB.close()
  })

  it('模块级 fatal handler：holderFatal 转发 setHolderFatalHandler 注册的处理器，卸载后 no-op', () => {
    const handled: Error[] = []
    setHolderFatalHandler((error) => handled.push(error))
    holderFatal(new Error('relay-1'))
    expect(handled.map((e) => e.message)).toEqual(['relay-1'])

    setHolderFatalHandler(undefined)
    expect(() => holderFatal(new Error('relay-2'))).not.toThrow()
    expect(handled).toHaveLength(1)
  })

  it('socket 写失败：send 抛错并同步走 fail（waiter 拒绝 + onFatal）', async () => {
    sockServer = await startFakeHolder()
    const fatalSpy = vi.fn()
    const holder = makeSocket(() => {}, fatalSpy)
    await holder.connect('rt-8')
    const pending = holder.next((f) => f.type === 'resumed')
    const holderInternal = holder as unknown as { socket: Socket | null }
    const realSocket = holderInternal.socket
    holderInternal.socket = { destroyed: false, write: () => { throw new Error('EPIPE from holder') } } as unknown as Socket
    expect(() => holder.send({ type: 'ack', instanceId: 1, offset: 0 })).toThrow('EPIPE from holder')
    await expect(pending).rejects.toThrow('EPIPE from holder')
    expect(fatalSpy).toHaveBeenCalledTimes(1)
    holderInternal.socket = realSocket
    holder.close()
  })
})

describe('listHolderInstances（一次性查询通道）', () => {
  it('env 在场：连接 → hello-ok.instances；env 缺失：requiredAddress 抛错', async () => {
    sockServer = await startFakeHolder({
      instances: [{ instanceId: 3, sessionId: 's3', pid: 33, checkpoint: 0, head: 0, paused: false, attached: false }],
    })
    vi.stubEnv('TAIJI_PI_HOLDER_SOCKET', sockServer.socketPath)
    const instances = await listHolderInstances('rt-9')
    expect(instances).toHaveLength(1)
    expect(instances[0]).toMatchObject({ instanceId: 3, sessionId: 's3' })
    await waitFor(() => sockServer!.allFrames().some((f) => f.type === 'hello'))
    await sockServer!.close()
    sockServer = null

    // env 缺失（stub 空串）：查询前置即失败，不触碰 socket
    vi.stubEnv('TAIJI_PI_HOLDER_SOCKET', '')
    await expect(listHolderInstances('rt-9')).rejects.toThrow('TAIJI_PI_HOLDER_SOCKET is not set')
  })
})

// ════════════════════════════════════════════════════════════════════════════
// ← src/infra/pi/__tests__/holder-process.test.ts
//
// holder-process 单测（spawnViaHolder / resumeViaHolder / HolderChildProcess 帧编排 /
// holderMode / findHolderInstance）。
//
// 被测缺口：connectHolder / spawnViaHolder / resumeViaHolder 全链路、HolderChildProcess
// 的 stderr / exit / paused / resumed / 跨实例帧过滤 / stdin end / relabel / resume 转发 /
// kill 失败分支此前零覆盖（rpc-client-lf-framing 仅覆盖 frames→stdout 与 ack 路径）。
// ════════════════════════════════════════════════════════════════════════════

async function startedServer(instances?: Array<Record<string, unknown>>): Promise<FakeHolderServer> {
  const s = await startFakeHolder({ instances })
  procServer = s
  vi.stubEnv('TAIJI_PI_HOLDER_SOCKET', s.socketPath)
  return s
}

function spawnRequest(overrides: Partial<HolderSpawnRequest> = {}): HolderSpawnRequest {
  return {
    sessionId: 's-temp-1',
    cmd: 'pi',
    args: ['--mode', 'rpc'],
    cwd: '/project/dir',
    env: { TAIJI_TEST_KEY: 'v1' },
    sessionLogPath: '/logs/s-temp-1.jsonl',
    ...overrides,
  }
}

function instance(overrides: Partial<HolderInstanceInfo>): HolderInstanceInfo {
  return {
    instanceId: 1,
    sessionId: 's1',
    pid: 100,
    checkpoint: 0,
    head: 0,
    paused: false,
    attached: false,
    ...overrides,
  }
}

describe('holderMode / findHolderInstance（纯逻辑面）', () => {
  it('holderMode：唯一判据 = holder socket env 在场（打包态不兜底——attach 失败删 env 后直连可达）', () => {
    vi.stubEnv('TAIJI_PI_HOLDER_SOCKET', '/tmp/x.sock')
    expect(holderMode()).toBe('holder')
    vi.stubEnv('TAIJI_PI_HOLDER_SOCKET', '')
    expect(holderMode()).toBe('direct')
    // dmg-r1-5 回归：打包态 + env 缺席（main attach 失败显式删 env）必须直连，不得以
    // isPackaged 兜底判 holder——否则 spawnViaHolder 对缺地址 throw → holderFatal →
    // 首个 createSession 杀掉整个 runtime。
    vi.stubEnv('TAIJI_AGENT_PACKAGED', '1')
    expect(holderMode()).toBe('direct')
  })

  it('findHolderInstance：sessionId 命中、aliases 覆盖 relabel 窗口、attached 实例跳过、未命中 undefined', () => {
    const instances = [
      instance({ instanceId: 1, sessionId: 'real-id', attached: true }),
      instance({ instanceId: 2, sessionId: 'other', aliases: ['temp-id'] }),
      instance({ instanceId: 3, sessionId: 'match-me', attached: false }),
    ]
    expect(findHolderInstance(instances, 'match-me')?.instanceId).toBe(3)
    expect(findHolderInstance(instances, 'temp-id')?.instanceId).toBe(2)
    expect(findHolderInstance(instances, 'real-id')).toBeUndefined() // attached → 不可接管
    expect(findHolderInstance(instances, 'no-such')).toBeUndefined()
  })
})

describe('spawnViaHolder（spawn 握手 + 请求透传）', () => {
  it('spawn 帧全字段透传 holder；返回的 child 携带 holder 分配的 instanceId/pid', async () => {
    const s = await startedServer()
    const child = await spawnViaHolder(spawnRequest(), 'rt-spawn')
    expect(child.instanceId).toBe(1)
    expect(child.pid).toBe(4242)

    const spawnFrame = s.allFrames().find((f) => f.type === 'spawn')
    expect(spawnFrame).toEqual({
      type: 'spawn',
      sessionId: 's-temp-1',
      cmd: 'pi',
      args: ['--mode', 'rpc'],
      cwd: '/project/dir',
      env: { TAIJI_TEST_KEY: 'v1' },
      sessionLogPath: '/logs/s-temp-1.jsonl',
    })
    child.disconnect()
  })

  it('holder 拒绝 spawn（error 帧应答）→ 抛 `${code}: ${message}`，连接被关闭', async () => {
    const s = await startFakeHolder({ spawnReply: { type: 'error', code: 'SPAWN_DENIED', message: 'quota' } })
    procServer = s
    vi.stubEnv('TAIJI_PI_HOLDER_SOCKET', s.socketPath)
    await expect(spawnViaHolder(spawnRequest(), 'rt-spawn-deny')).rejects.toThrow('SPAWN_DENIED: quota')
  })

  it('stdin 写入 / stdin end 经 holder 转发为 stdin 帧（含 data 与 end 两种形态）', async () => {
    const s = await startedServer()
    const child = await spawnViaHolder(spawnRequest(), 'rt-stdin')
    child.stdin.write('hello pi\n')
    child.stdin.end()
    await waitFor(() => s.allFrames().filter((f) => f.type === 'stdin').length === 2)
    const stdinFrames = s.allFrames().filter((f) => f.type === 'stdin')
    expect(stdinFrames[0]).toEqual({ type: 'stdin', instanceId: 1, data: 'hello pi\n' })
    expect(stdinFrames[1]).toEqual({ type: 'stdin', instanceId: 1, end: true })
    child.disconnect()
  })
})

describe('resumeViaHolder（接管已持有实例）', () => {
  it('实例表命中 → 发 resume 帧，child.pid 取实例表快照；stdin 写入/end 经新实例通道转发', async () => {
    const s = await startedServer([holderInstance({ instanceId: 7, sessionId: 's-restore', pid: 700 })])
    const child = await resumeViaHolder(7, 'rt-resume')
    expect(child.instanceId).toBe(7)
    expect(child.pid).toBe(700)
    await waitFor(() => s.allFrames().some((f) => f.type === 'resume'))
    expect(s.allFrames().find((f) => f.type === 'resume')).toEqual({ type: 'resume', instanceId: 7 })
    // resume 通道的 stdin 转发同样指向该实例（resume 路径专属回调）
    child.stdin.write('resume-input\n')
    child.stdin.end()
    await waitFor(() => s.allFrames().filter((f) => f.type === 'stdin').length === 2)
    const stdinFrames = s.allFrames().filter((f) => f.type === 'stdin')
    expect(stdinFrames[0]).toEqual({ type: 'stdin', instanceId: 7, data: 'resume-input\n' })
    expect(stdinFrames[1]).toEqual({ type: 'stdin', instanceId: 7, end: true })
    child.disconnect()
  })

  it('实例表未命中 → 抛 HOLDER_INSTANCE_NOT_FOUND', async () => {
    await startedServer([])
    await expect(resumeViaHolder(42, 'rt-miss')).rejects.toThrow('HOLDER_INSTANCE_NOT_FOUND: 42')
  })
})

describe('HolderChildProcess 帧编排（真实 socket 通道）', () => {
  it('stderr 帧 → stderr 流；exit 帧 → exit 事件 + 流收尾（stdout end / stderr 尾巴）+ holder 关闭', async () => {
    const s = await startedServer()
    const child = await spawnViaHolder(spawnRequest(), 'rt-exit')
    const stderrChunks: string[] = []
    child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk.toString()))
    // stdout 置于 flowing（end 事件仅在流被消费后发出，paused 流 end 永不触发）
    child.stdout.on('data', () => {})
    s.push(0, { type: 'stderr', instanceId: 1, text: 'warn-line\n', truncated: false })
    await waitFor(() => stderrChunks.length > 0)
    expect(stderrChunks).toEqual(['warn-line\n'])

    const exitEvent = new Promise<[number | null, string | null]>((resolve) => child.on('exit', (code, signal) => resolve([code, signal])))
    const stdoutEnded = new Promise<void>((resolve) => child.stdout.on('end', () => resolve()))
    const stderrEnded = new Promise<void>((resolve) => child.stderr.on('end', () => resolve()))
    s.push(0, { type: 'exit', instanceId: 1, code: 0, signal: null, stderrTail: 'tail-line\n' })

    expect(await exitEvent).toEqual([0, null])
    await stdoutEnded
    await stderrEnded
    // stderr 尾巴经 end(streamTail) 写入后流才收尾：data 序列 = stderr 帧 + exit 尾巴
    expect(stderrChunks).toEqual(['warn-line\n', 'tail-line\n'])
    expect(child.exitCode).toBe(0)
    expect(child.signalCode).toBeNull()

    // 已退出：kill 幂等短路返回 false，不再向 holder 发 kill 帧
    const killFramesBefore = s.allFrames().filter((f) => f.type === 'kill').length
    expect(child.kill('SIGKILL')).toBe(false)
    expect(s.allFrames().filter((f) => f.type === 'kill')).toHaveLength(killFramesBefore)
  })

  it('跨实例帧忽略：instanceId 不匹配的 frames 帧不产 stdout、不回 ack', async () => {
    const s = await startedServer()
    const child = await spawnViaHolder(spawnRequest(), 'rt-filter')
    const stdoutChunks: string[] = []
    child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk.toString()))
    const received = nextSocketActivity()
    s.push(0, { type: 'frames', instanceId: 999, from: 0, to: 3, lines: ['alien', ''] })
    await received // 帧已到客户端（事件驱动，无定时窗）
    await new Promise<void>((r) => setImmediate(r)) // 一拍事件循环：给误投递留暴露窗口
    expect(stdoutChunks).toEqual([])
    expect(s.allFrames().filter((f) => f.type === 'ack')).toEqual([])
    expect(s.allFrames().filter((f) => f.type === 'checkpoint')).toEqual([])
    child.disconnect()
  })

  it('paused / resumed 帧映射为 holder-paused / holder-resumed 事件', async () => {
    const s = await startedServer()
    const child = await spawnViaHolder(spawnRequest(), 'rt-pause')
    const events: string[] = []
    child.on('holder-paused', () => events.push('paused'))
    child.on('holder-resumed', () => events.push('resumed'))
    s.push(0, { type: 'paused', instanceId: 1, bufferedBytes: 5 })
    s.push(0, { type: 'resumed', instanceId: 1 })
    await waitFor(() => events.length === 2)
    expect(events).toEqual(['paused', 'resumed'])
    child.disconnect()
  })

  it('kill 转发 kill 帧（SIGKILL 置 killed，exit 回执收尾）；resume / relabel 各自转发对应帧', async () => {
    const s = await startedServer()
    const child = await spawnViaHolder(spawnRequest(), 'rt-kill')
    // relabel / resume 在 kill 前发（exit 回执后 holder 已关，无法再发帧）
    child.resume()
    child.relabel('s-real-id')
    await waitFor(() => s.allFrames().some((f) => f.type === 'relabel'))
    expect(s.allFrames().find((f) => f.type === 'resume')).toEqual({ type: 'resume', instanceId: 1 })
    expect(s.allFrames().find((f) => f.type === 'relabel')).toEqual({ type: 'relabel', instanceId: 1, sessionId: 's-real-id' })

    expect(child.kill('SIGKILL')).toBe(true)
    expect(child.killed).toBe(true)
    await waitFor(() => s.allFrames().some((f) => f.type === 'kill'))
    expect(s.allFrames().find((f) => f.type === 'kill')).toEqual({ type: 'kill', instanceId: 1 })
    // kill 令的 exit 回执由 fake server 自动应答 → exit 帧编排置 signalCode + holder.close()
    await waitFor(() => child.signalCode === 'SIGKILL')
  })

  it('holder 断开后 kill：send 抛错被吸收，kill 返回 false（不误报杀令已下）', async () => {
    const s = await startedServer()
    const child = await spawnViaHolder(spawnRequest(), 'rt-kill-dead')
    child.disconnect()
    expect(child.kill('SIGKILL')).toBe(false)
    expect(child.killed).toBe(false)
    expect(s.allFrames().filter((f) => f.type === 'kill')).toEqual([])
  })

  it('stdout 写失败：不炸通道，reportStreamFailure 留痕（holder-process 前缀）', async () => {
    const s = await startedServer()
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const child = await spawnViaHolder(spawnRequest(), 'rt-writefail')
    const writeSpy = vi.spyOn(child.stdout, 'write').mockImplementation(() => {
      throw new Error('stdout consumer gone')
    })
    s.push(0, { type: 'frames', instanceId: 1, from: 0, to: 2, lines: ['line', ''] })
    await waitFor(() => errorSpy.mock.calls.some((c) => String(c[0]).includes('stdout write failed')))
    // ack 仍按帧编排回发（错误不炸通道）：等 server 收到 ack 事件再断言
    await waitFor(() => s.allFrames().some((f) => f.type === 'ack'))
    // reportStreamFailure 单参数：前缀 + 原始错误同串留痕
    expect(String(errorSpy.mock.calls.find((c) => String(c[0]).includes('stdout write failed'))?.[0])).toContain('stdout consumer gone')
    expect(s.allFrames().filter((f) => f.type === 'ack')).toHaveLength(1)
    writeSpy.mockRestore()
    errorSpy.mockRestore()
    child.disconnect()
  })

  it('holder 意外断连：child 只发一次 error（fatalNotified 幂等），并触达模块级 fatal handler', async () => {
    const s = await startedServer()
    const fatalHandled: Error[] = []
    setHolderFatalHandler((error) => fatalHandled.push(error))
    const child = await spawnViaHolder(spawnRequest(), 'rt-fatal')
    const errors: Error[] = []
    child.on('error', (error) => errors.push(error))
    s.killConnection(0)
    await waitFor(() => errors.length > 0)
    expect(errors[0]!.message).toContain('holder socket closed')
    expect(fatalHandled[0]!.message).toContain('holder socket closed')
    // 二次 fatal（socket 已死，close 事件唯一的入口已消费）不再重复通知
    await new Promise<void>((r) => setImmediate(r))
    expect(errors).toHaveLength(1)
    expect(fatalHandled).toHaveLength(1)
  })
})

describe('checkpoint 边界契约（dmg-r1-12 回归：checkpoint 必须是完整 LF 边界）', () => {
  async function startedChild() {
    const s = await startedServer()
    const child = await spawnViaHolder(spawnRequest(), 'rt-checkpoint')
    const stdoutChunks: string[] = []
    child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk.toString()))
    return { s, child, stdoutChunks }
  }

  it('partial 批（行中切片）checkpoint 回退到本批最后完整 LF 边界，不回 frame.to', async () => {
    const { s, child, stdoutChunks } = await startedChild()
    // 批字节 "ab\ncd"（to=5 是半行切片点）：checkpoint 落 LF 后（3），不是 5
    s.push(0, { type: 'frames', instanceId: 1, from: 0, to: 5, lines: ['ab', 'cd'] })
    await waitFor(() => s.allFrames().some((f) => f.type === 'checkpoint'))
    expect(s.allFrames().find((f) => f.type === 'ack')).toEqual({ type: 'ack', instanceId: 1, offset: 5 })
    expect(s.allFrames().find((f) => f.type === 'checkpoint')).toEqual({ type: 'checkpoint', instanceId: 1, offset: 3 })
    expect(stdoutChunks).toEqual(['ab\n'])

    // 尾段补全批 "ef\n"：pending 半行拼回后整段交付，checkpoint 推进到批尾（字节全消费）
    s.push(0, { type: 'frames', instanceId: 1, from: 5, to: 8, lines: ['ef', ''] })
    await waitFor(() => s.allFrames().filter((f) => f.type === 'checkpoint').length === 2)
    expect(s.allFrames().filter((f) => f.type === 'checkpoint')[1]).toEqual({ type: 'checkpoint', instanceId: 1, offset: 8 })
    expect(stdoutChunks).toEqual(['ab\n', 'cdef\n'])
    child.disconnect()
  })

  it('批内无完整行 → checkpoint 延迟不回（待完整帧再落），ack 照常推进', async () => {
    const { s, child, stdoutChunks } = await startedChild()
    s.push(0, { type: 'frames', instanceId: 1, from: 0, to: 4, lines: ['abcd'] })
    await waitFor(() => s.allFrames().some((f) => f.type === 'ack'))
    await new Promise<void>((r) => setImmediate(r)) // 一拍事件循环：给误发 checkpoint 留暴露窗口
    expect(s.allFrames().find((f) => f.type === 'ack')).toEqual({ type: 'ack', instanceId: 1, offset: 4 })
    expect(s.allFrames().filter((f) => f.type === 'checkpoint')).toEqual([])
    expect(stdoutChunks).toEqual([])

    s.push(0, { type: 'frames', instanceId: 1, from: 4, to: 6, lines: ['ef', ''] })
    await waitFor(() => s.allFrames().some((f) => f.type === 'checkpoint'))
    expect(s.allFrames().find((f) => f.type === 'checkpoint')).toEqual({ type: 'checkpoint', instanceId: 1, offset: 6 })
    expect(stdoutChunks).toEqual(['abcdef\n'])
    child.disconnect()
  })

  it('多字节 UTF-8 半行：边界按字节回扣（char 数 ≠ 字节数）', async () => {
    const { s, child, stdoutChunks } = await startedChild()
    // 批字节 = 中文(3+3) + \n(1) + 半(3) = 10；checkpoint 落 \n 后 = 7（半行「半」占 3 字节）
    s.push(0, { type: 'frames', instanceId: 1, from: 0, to: 10, lines: ['中文', '半'] })
    await waitFor(() => s.allFrames().some((f) => f.type === 'checkpoint'))
    expect(s.allFrames().find((f) => f.type === 'checkpoint')).toEqual({ type: 'checkpoint', instanceId: 1, offset: 7 })
    expect(stdoutChunks).toEqual(['中文\n'])
    child.disconnect()
  })
})

// ════════════════════════════════════════════════════════════════════════════
// ← src/infra/pi/__tests__/rpc-client-holder.test.ts
//
// RpcClient holder 启动分支单测（TAIJI_PI_HOLDER_SOCKET 在场 → spawn 走 holder 通道）。
//
// 被测缺口：start() 的 holder 分支（spawnViaHolder / resumeViaHolder 选择）、holder 会话
// 日志路径组装（holderSessionLogPath）、retargetSessionLog 的 holder relabel 转发此前零
// 覆盖（既有 rpc-client 测试全部 mock 成 direct spawn 形态）。
// ════════════════════════════════════════════════════════════════════════════

async function holderModeClient(sessionId: string): Promise<RpcClient> {
  rpcServer = await startFakeHolder()
  vi.stubEnv('TAIJI_PI_HOLDER_SOCKET', rpcServer.socketPath)
  rpcCwdDir = await mkdtemp(join(tmpdir(), 'rpc-holder-cwd-'))
  const client = new RpcClient({ sessionId, cwd: rpcCwdDir })
  await client.start()
  return client
}

describe('RpcClient.start() holder 分支', () => {
  it('spawn 请求走 holder 通道：spawn 帧携带 sessionId/cmd 与 holder 会话日志路径；start 正常完成', async () => {
    const client = await holderModeClient('temp-id-1')
    const spawnFrame = rpcServer!.allFrames().find((f) => f.type === 'spawn')
    expect(spawnFrame).toMatchObject({ type: 'spawn', sessionId: 'temp-id-1', cmd: 'pi', cwd: rpcCwdDir })
    // holder 会话日志路径：session 树 ext-sessions/<sessionId>/logs/pi-<当日>.jsonl
    const expectedDate = new Date().toISOString().slice(0, 10)
    expect(String(spawnFrame!.sessionLogPath)).toBe(`${getSessionStoreDir()}/temp-id-1/logs/pi-${expectedDate}.jsonl`)
    // start 已完成进程事件接线：出站 RPC 写入 holder stdin 通道
    const rpc = client.sendCommand('get_state')
    await waitFor(() => rpcServer!.allFrames().some((f) => f.type === 'stdin' && String((f as { data?: string }).data).includes('"type":"get_state"')))
    const stdinFrame = rpcServer!.allFrames().find((f) => f.type === 'stdin') as { data: string }
    const rpcId = (JSON.parse(stdinFrame.data) as { id: number }).id
    // holder 侧回注 RPC 响应（frames 帧承载 stdout 行）→ sendCommand 结对 resolve
    rpcServer!.push(0, { type: 'frames', instanceId: 1, from: 0, to: 33, lines: [JSON.stringify({ type: 'response', id: rpcId, success: true, data: { ok: true } }), ''] })
    expect(await rpc).toMatchObject({ type: 'response', success: true, data: { ok: true } })
    await client.kill()
    await waitFor(() => rpcServer!.allFrames().some((f) => f.type === 'kill'))
  })

  it('retargetSessionLog：holder 实例键 relabel 转发（tempId → pi 真实 id），帧携带新 tee 落点', async () => {
    const client = await holderModeClient('temp-id-2')
    client.retargetSessionLog('real-id-2')
    await waitFor(() => rpcServer!.allFrames().some((f) => f.type === 'relabel'))
    // relabel 帧携带真实 id 树新 tee 落点：holder 据此同步 rename tee 树（dmg-r1-4），
    // 否则卡死诊断证据永久滞留 tempId 树（holder 模式 runtime 侧 piSessionLog 恒 null，
    // direct 模式的 migratePiSessionLogTree 迁移通道在 holder 模式不可达）。
    const expectedDate = new Date().toISOString().slice(0, 10)
    expect(rpcServer!.allFrames().find((f) => f.type === 'relabel')).toEqual({
      type: 'relabel',
      instanceId: 1,
      sessionId: 'real-id-2',
      sessionLogPath: `${getSessionStoreDir()}/real-id-2/logs/pi-${expectedDate}.jsonl`,
    })
    await client.kill()
    await waitFor(() => rpcServer!.allFrames().some((f) => f.type === 'kill'))
  })
})

// ════════════════════════════════════════════════════════════════════════════
// ← src/infra/pi/__tests__/process-manager-holder.test.ts
//
// ProcessManager holder 协同单测。
//
// 被测缺口：primeHolderResume 登记 / resolveHeldInstance 的 holder 查询路径
// （listHolderInstances → findHolderInstance）、rethrowSpawnFailure 的 packaged 与 dev
// 两个转译分支此前零覆盖（既有 process-manager 测试只走 direct spawn 形态）。
//
// 形态：同进程 fake holder server（UDS 回环）承载 holder 查询与 resume 通道；spawn 失败
// 转译经 mock spawn（dev ENOENT 形态，文件级注册，见头注互斥核查）与 stub 打包 env +
// 不可达 socket（packaged 形态）两条确定性失败链驱动。
// ════════════════════════════════════════════════════════════════════════════

function primeInstance(overrides: Partial<HolderInstanceInfo>): HolderInstanceInfo {
  return holderInstance(overrides) as unknown as HolderInstanceInfo
}

function makeManager(): ProcessManager {
  const root = mkdtempSync(join(tmpdir(), 'pm-holder-root-'))
  pmTmpDirs.push(root)
  pm = new ProcessManager(root)
  return pm
}

describe('primeHolderResume / resolveHeldInstance（holder 实例归属解析）', () => {
  it('prime 登记 → createSession 走 resume（resume 帧指向登记实例，零 spawn）', async () => {
    // holder 实例表同样持有 42（resumeViaHolder 以 hello-ok 实例表核对待接管实例）
    const s = await startFakeHolder({ instances: [holderInstance({ instanceId: 42, sessionId: 'sess-primed', pid: 4242, attached: true })] })
    pmServer = s
    vi.stubEnv('TAIJI_PI_HOLDER_SOCKET', s.socketPath)
    const manager = makeManager()
    manager.primeHolderResume('sess-primed', primeInstance({ instanceId: 42, sessionId: 'sess-primed' }))

    const client = await manager.createSession('sess-primed', tmpdir())
    expect(client).toBeDefined()
    await waitFor(() => s.allFrames().some((f) => f.type === 'resume'))
    expect(s.allFrames().find((f) => f.type === 'resume')).toEqual({ type: 'resume', instanceId: 42 })
    expect(s.allFrames().filter((f) => f.type === 'spawn')).toEqual([])
    // 登记（先登记先消费）已被本次 createSession 消费：重复 createSession 不再复用旧登记
    expect(manager.hasClient('sess-primed')).toBe(true)
  })

  it('未 prime → holder 实例表查询命中未 attached 实例（attached 实例跳过）→ resume 该实例', async () => {
    const s = await startFakeHolder({
      instances: [
        holderInstance({ instanceId: 7, sessionId: 'sess-query', pid: 700, attached: false }),
        holderInstance({ instanceId: 9, sessionId: 'sess-query', pid: 900, attached: true }),
      ],
    })
    pmServer = s
    vi.stubEnv('TAIJI_PI_HOLDER_SOCKET', s.socketPath)
    const manager = makeManager()

    const client = await manager.createSession('sess-query', tmpdir())
    expect(client).toBeDefined()
    await waitFor(() => s.allFrames().some((f) => f.type === 'resume'))
    // listHolderInstances 独立连接查询 + resume 通道接管未 attached 的 instanceId 7
    expect(s.allFrames().find((f) => f.type === 'resume')).toEqual({ type: 'resume', instanceId: 7 })
    expect(s.allFrames().filter((f) => f.type === 'spawn')).toEqual([])
  })
})

describe('rethrowSpawnFailure（spawn 失败转译）', () => {
  it('dev 态：spawn ENOENT → 转译为带安装指引的可操作错误', async () => {
    vi.stubEnv('TAIJI_PI_HOLDER_SOCKET', '') // direct 模式（非打包测试 env 缺省即 direct，显式钉死）
    const manager = makeManager()
    await expect(manager.createSession('sess-dev-fail', tmpdir())).rejects.toThrow(
      /Failed to start pi process.*npm i -g @earendil-works\/pi-coding-agent.*Searched: PATH/s,
    )
  })

  it('打包态：holder 通道不可达（socket 不存在）→ 转译为 bundled 安装损坏指引', async () => {
    const unreachableDir = mkdtempSync(join(tmpdir(), 'pm-holder-dead-'))
    pmTmpDirs.push(unreachableDir)
    vi.stubEnv('TAIJI_AGENT_PACKAGED', '1')
    vi.stubEnv('TAIJI_PI_HOLDER_SOCKET', join(unreachableDir, 'missing.sock'))
    const manager = makeManager()
    // prime 登记跳过 holder 查询（否则查询通道自身先在不可达 socket 上 ENOENT，绕过转译链）
    manager.primeHolderResume('sess-pkg-fail', primeInstance({ instanceId: 5, sessionId: 'sess-pkg-fail' }))
    await expect(manager.createSession('sess-pkg-fail', tmpdir())).rejects.toThrow(
      /Failed to start bundled pi process.*Attempted binary: \/mock-tools\/pi.*ENOENT/s,
    )
  })

  it('非 spawn 类失败：错误原样透传，不改写文案', async () => {
    // 透传分支的确定性失败源：holder 模式（socket env 在场 = holderMode 唯一判据）+
    // prime 实例不在 holder 实例表 → HOLDER_INSTANCE_NOT_FOUND（非 spawn 类）→
    // rethrowSpawnFailure 原样透传。requiredAddress 的 not-set 分支不可作失败源——
    // holderMode 与它同源读同一 env，holder 链路内地址恒非空（打包态兜底判 holder
    // 已退役：attach 失败删 env 后直连必须可达）。
    const s = await startFakeHolder({ instances: [] })
    pmServer = s
    vi.stubEnv('TAIJI_PI_HOLDER_SOCKET', s.socketPath)
    const manager = makeManager()
    manager.primeHolderResume('sess-raw-fail', primeInstance({ instanceId: 6, sessionId: 'sess-raw-fail' }))
    await expect(manager.createSession('sess-raw-fail', tmpdir())).rejects.toThrow(
      'HOLDER_INSTANCE_NOT_FOUND: 6',
    )
  })
})
