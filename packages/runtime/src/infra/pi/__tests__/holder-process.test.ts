/**
 * holder-process 单测（spawnViaHolder / resumeViaHolder / HolderChildProcess 帧编排 /
 * holderMode / findHolderInstance）。
 *
 * 被测缺口：connectHolder / spawnViaHolder / resumeViaHolder 全链路、HolderChildProcess
 * 的 stderr / exit / paused / resumed / 跨实例帧过滤 / stdin end / relabel / resume 转发 /
 * kill 失败分支此前零覆盖（rpc-client-lf-framing 仅覆盖 frames→stdout 与 ack 路径）。
 *
 * 形态：同进程 fake holder server（UDS 回环，helpers/fake-holder-server.ts）走真实 socket，
 * 事件断言、无 sleep 盲等。
 *
 * 运行：cd packages/runtime && npx vitest run src/infra/pi/__tests__/holder-process.test.ts
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  HolderChildProcess,
  findHolderInstance,
  holderMode,
  resumeViaHolder,
  spawnViaHolder,
  type HolderInstanceInfo,
  type HolderSpawnRequest,
} from '../holder-process.js'
import { setHolderFatalHandler } from '../holder-socket.js'
import { holderInstance, startFakeHolder, waitFor, type FakeHolderServer } from './helpers/fake-holder-server.js'

let server: FakeHolderServer | null = null

afterEach(async () => {
  await server?.close()
  server = null
  vi.unstubAllEnvs()
  setHolderFatalHandler(undefined)
})

async function startedServer(instances?: Array<Record<string, unknown>>): Promise<FakeHolderServer> {
  const s = await startFakeHolder({ instances })
  server = s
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
    server = s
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
    s.push(0, { type: 'frames', instanceId: 999, from: 0, to: 3, lines: ['alien', ''] })
    await new Promise((r) => setTimeout(r, 25)) // 一拍事件循环：给误投递留暴露窗口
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
    await new Promise((r) => setTimeout(r, 25))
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
    await new Promise((r) => setTimeout(r, 25)) // 一拍事件循环：给误发 checkpoint 留暴露窗口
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
