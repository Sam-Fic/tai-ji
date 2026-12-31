/** @real-impl src/infra/crash-correlation.ts, src/infra/logger.ts, src/infra/pi/holder-process.ts, src/infra/pi/holder-socket.ts, src/infra/pi/pi-paths.ts, src/infra/pi/pi-provider-store.ts, src/infra/pi/process-manager.ts, src/infra/pi/rpc-client.ts, src/infra/pi/session-attach-assert.ts, src/infra/pi/session-binding-sidecar-io.ts, src/infra/pi/session-store.ts */
/**
 * pi-rpc.part2.real.test.ts（gated）— P5 落盘产物（机械合入）。
 *
 * 来源 units（四文件同目录/同深合并；import 相对路径按本目录归一）：
 * - src/infra/pi/__tests__/rpc-client-lf-framing.test.ts
 * - src/infra/pi/__tests__/rpc-client-observability-bundle.test.ts
 * - src/__tests__/infra/pi/rpc-client-activity-bundle.test.ts
 * - src/infra/pi/__tests__/holder-channel.test.ts
 *
 * mock 作用域：observability / activity 两 bundle 的 mock 骨架（spawn 假进程 / 假 paths / 假
 * logger / holderMode 强制 direct）与 holder-channel 的真 holder 通道需要互斥。统一 mock 工厂
 * 按 rpcSuiteMode 分流：缺省 'default'（真模块行为，供 lf-framing 与 holder-channel 段），
 * rpc 两 bundle 的每个 describe 在 beforeEach 进入 'rpc' 并切换 spawn 桩、afterEach 复位。
 */
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest'
import { chmodSync, closeSync, existsSync, ftruncateSync, mkdtempSync, openSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import type { Server, Socket } from 'node:net'
import { READ_PRECHECK_MAX_BYTES } from '@taiji/shared'
import { getSessionStoreDir } from '@taiji/shared/paths'
import { attachLfOnlyLineReader, type PiMessage } from '../rpc-client.js'
import { _resetAttachAssertSkipStatsForTest, assertPiSessionFile, attachAssertSkipStats, setAttachAssertExemptionForTest, type SessionFileAssertClient } from '../session-attach-assert.js'
import { _resetSidecarWarnDedupForTest, readBindingSidecar } from '../session-binding-sidecar-io.js'
import { PiSessionStore } from '../session-store.js'
import {
  HolderChildProcess,
  findHolderInstance,
  holderMode,
  resumeViaHolder,
  spawnViaHolder,
  type HolderInstanceInfo,
  type HolderSpawnRequest,
} from '../holder-process.js'
import {
  HolderSocket,
  holderFatal,
  listHolderInstances,
  setHolderFatalHandler,
  type HolderFrame,
} from '../holder-socket.js'
import { ProcessManager } from '../process-manager.js'
import { RpcClient } from '../rpc-client.js'
import { holderInstance, startFakeHolder, type FakeHolderServer } from './helpers/fake-holder-server.js'

// ── 统一 mock 状态（hoisted）────────────────────────────────────────
const rpcSuiteMode = vi.hoisted(() => ({ value: 'default' as 'default' | 'rpc' }))

/** spawn 桩分发：缺省 = holder-channel 段的 ENOENT 抛错桩；rpc 两 bundle 各自注入假进程。 */
const defaultSpawnImpl = (): never => {
  throw new Error('spawn /mock-tools/pi ENOENT')
}
const rpcSpawnMock = vi.hoisted(() => ({
  impl: null as ((...args: unknown[]) => unknown) | null,
}))
function enterRpcSuite(spawnImpl: (...args: unknown[]) => unknown): void {
  rpcSuiteMode.value = 'rpc'
  rpcSpawnMock.impl = spawnImpl
}
function leaveRpcSuite(): void {
  rpcSuiteMode.value = 'default'
  rpcSpawnMock.impl = null
}

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return {
    ...actual,
    spawn: ((...args: unknown[]) => (rpcSpawnMock.impl ?? defaultSpawnImpl)(...args)) as unknown as typeof actual.spawn,
  }
})

vi.mock('@taiji/shared', async (importOriginal) => {
  // 保留真实导出（rpc-client 经 infra/spawn-env 门面消费构建器本体），rpc suite 仅收窄白名单前缀
  const actual = await importOriginal<typeof import('@taiji/shared')>()
  return {
    ...actual,
    get ENV_WHITELIST_PREFIXES() {
      return rpcSuiteMode.value === 'rpc'
        ? ['PATH', 'HOME', 'USER', 'LANG', 'TERM']
        : actual.ENV_WHITELIST_PREFIXES
    },
  }
})

vi.mock('@taiji/shared/paths', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@taiji/shared/paths')>()
  return {
    ...actual,
    getDataDir: () => (rpcSuiteMode.value === 'rpc' ? '/mock/home/.taiji' : actual.getDataDir()),
    // holder tee 会话日志目录 = 真实可写 tmp（fail-visible 改造后 rpc-client 经此推导 tee 路径）
    getSessionLogsDir: (...a: Parameters<typeof actual.getSessionLogsDir>) =>
      rpcSuiteMode.value === 'rpc'
        ? mkdtempSync(join(tmpdir(), 'rpc-obs-mock-'))
        : actual.getSessionLogsDir(...a),
  }
})

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  return { ...actual, homedir: () => (rpcSuiteMode.value === 'rpc' ? '/mock/home' : actual.homedir()) }
})

// W0 子开关派生快照（spawn 前 fail-visible 写 <dataDir>/extension-features.json）：rpc suite 的
// 数据目录是 /mock/home 假路径（fs-guard 白名单外），真写会在 start() 内被 guard 拦截 → spawn
// 拒绝。快照文件语义有专属覆盖（extension-features-file.test.ts 真实现 + tmp 注入），本 suite
// 只锁 spawn 装配面——rpc 模式置 no-op；default 模式（holder 通道等）保持真实现（数据目录已
// 由 global-setup 落 tmp 白名单）。
vi.mock('../extension-features-file.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../extension-features-file.js')>()
  return {
    ...actual,
    writeSpawnExtensionFeaturesFile: (...args: Parameters<typeof actual.writeSpawnExtensionFeaturesFile>) =>
      rpcSuiteMode.value === 'rpc' ? undefined : actual.writeSpawnExtensionFeaturesFile(...args),
  }
})

// 本 bundle 只测 direct spawn 形态：宿主注入的 holder socket env 会把带 sessionId 的
// spawn 引到 holder 形态（tee 真盘写入），与 mock 拦截面冲突——rpc suite 强制 direct。
vi.mock('../holder-process.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../holder-process.js')>()
  return {
    ...actual,
    holderMode: () => (rpcSuiteMode.value === 'rpc' ? ('direct' as const) : actual.holderMode()),
  }
})

vi.mock('../pi-paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../pi-paths.js')>()
  return {
    ...actual,
    getSessionsDir: (...a: Parameters<typeof actual.getSessionsDir>) =>
      rpcSuiteMode.value === 'rpc' ? '/mock/home/.taiji/sessions' : actual.getSessionsDir(...a),
    getPiAgentDir: (...a: Parameters<typeof actual.getPiAgentDir>) =>
      rpcSuiteMode.value === 'rpc' ? '/mock/home/.taiji/agent' : actual.getPiAgentDir(...a),
  }
})

vi.mock('../pi-provider-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../pi-provider-store.js')>()
  return {
    ...actual,
    getDefaultModel: () =>
      rpcSuiteMode.value === 'rpc' ? null : actual.getDefaultModel(),
  }
})

vi.mock('../../logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../logger.js')>()
  return {
    ...actual,
    createPiSessionLog: (sessionId: string) =>
      rpcSuiteMode.value === 'rpc'
        ? { write: vi.fn(), end: vi.fn() }
        : actual.createPiSessionLog(sessionId),
    // 7b17e240f：retargetSessionLog（rekey 迁 tee）的 import 面同步——no-op
    migratePiSessionLogTree: (...a: Parameters<typeof actual.migratePiSessionLogTree>) =>
      rpcSuiteMode.value === 'rpc' ? undefined : actual.migratePiSessionLogTree(...a),
    // u5b D6-④：rpc-client 新增 import 的内存快照采集（mock 面随源码 import 面同步）
    captureMemorySnapshot: () =>
      rpcSuiteMode.value === 'rpc'
        ? { rss: 1, heapUsed: 2, heapTotal: 3, external: 4 }
        : actual.captureMemorySnapshot(),
    // D10：crash-correlation 采样门——rpc suite 缺省 sink 恒关（crash-correlation 真模块加载但
    // 结构性惰性，无 ps/log show 副作用）；接线验证由 crash-correlation 节置 true
    isPiCrashLogEnabled: () =>
      rpcSuiteMode.value === 'rpc' ? crashLogGate.enabled : actual.isPiCrashLogEnabled(),
    writePiCrashLog: (sessionId: string | undefined, content: string) => {
      if (rpcSuiteMode.value === 'rpc') {
        crashLogCalls.push({ sessionId, content })
        return
      }
      return actual.writePiCrashLog(sessionId, content)
    },
  }
})

vi.mock('../../crash-correlation.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../crash-correlation.js')>()
  return {
    ...actual,
    // 委托给 spy：per-test 的 mockImplementation/mockReturnValue 才能生效；
    // 快照/关联 fixture 以形态等价替身验证接线（真实现渲染在 crash-correlation.test.ts 锁定）
    captureMachinePiSnapshotSection: (...args: readonly unknown[]) =>
      rpcSuiteMode.value === 'rpc'
        ? captureSpy(...args)
        : (actual.captureMachinePiSnapshotSection as (...a: readonly unknown[]) => unknown)(...args),
    collectUnifiedLogCorrelation: (...args: readonly unknown[]) =>
      rpcSuiteMode.value === 'rpc'
        ? collectSpy(...args)
        : (actual.collectUnifiedLogCorrelation as (...a: readonly unknown[]) => unknown)(...args),
  }
})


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


// ── process-manager-holder 原有文件级替身：spawn 抛 ENOENT（真实 spawn 对不存在二进制同样以
//    ENOENT 失败收敛；统一 node:child_process 桩的缺省 impl = defaultSpawnImpl）──

// ======================================================================
// ← src/infra/pi/__tests__/rpc-client-lf-framing.test.ts
// ======================================================================

// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。


// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。


/** 收集流上的全部行（等待流 end 后断言，避免 async 断言竞态）。 */
function collectLinesViaLfReader(): { stream: PassThrough; lines: string[]; done: Promise<void> } {
  const stream = new PassThrough()
  const lines: string[] = []
  let finish: () => void
  const done = new Promise<void>((resolve) => { finish = resolve })
  const detach = attachLfOnlyLineReader(stream, (line) => lines.push(line))
  stream.on('end', () => { detach(); finish() })
  return { stream, lines, done }
}


/** readline 侧收集器（对照组与等价组用，语义 = 改造前的旧实现形态）。 */
function collectLinesViaReadline(stream: PassThrough): Promise<string[]> {
  return new Promise((resolve) => {
    const lines: string[] = []
    const rl = createInterface({ input: stream })
    rl.on('line', (line: string) => lines.push(line))
    rl.on('close', () => resolve(lines))
  })
}


/** 构造含 U+2028/U+2029 的合法单行 JSON（JSON.stringify 不转义这两个字符，原样入串）。 */
function lineWithSeparators(id: number): string {
  return JSON.stringify({
    type: 'message_update',
    id: String(id),
    payload: { delta: `段落一\u2028行内分隔\u2029段落二 ${id}` },
  })
}


describe('holder process frame adapter', () => {
  it('converts frames to stdout, acknowledges once, forwards stdin/kill and treats close as fatal', () => {
    const sent: Array<Record<string, unknown>> = []
    const holder = { send: (frame: Record<string, unknown>) => sent.push(frame), close: () => {}, onFrame: (_frame: unknown) => {}, onFatal: (_error: Error) => {} } as unknown as HolderSocket
    const child = new HolderChildProcess(holder, 7, 700, data => holder.send({ type: 'stdin', instanceId: 7, data }), () => holder.send({ type: 'stdin', instanceId: 7, end: true }))
    const lines: string[] = []
    child.stdout.on('data', chunk => lines.push(chunk.toString()))
    holder.onFrame({ type: 'frames', instanceId: 7, from: 0, to: 12, lines: ['one', 'two', ''] })
    expect(lines.join('')).toBe('one\ntwo\n')
    expect(sent.filter(frame => frame.type === 'ack')).toEqual([{ type: 'ack', instanceId: 7, offset: 12 }])
    expect(sent.filter(frame => frame.type === 'checkpoint')).toEqual([{ type: 'checkpoint', instanceId: 7, offset: 12 }])
    child.stdin.write('ping\n')
    expect(sent).toContainEqual({ type: 'stdin', instanceId: 7, data: 'ping\n' })
    expect(child.kill('SIGKILL')).toBe(true)
    expect(sent).toContainEqual({ type: 'kill', instanceId: 7 })
    let fatal = 0
    const originalFatal = holder.onFatal
    holder.onFatal = error => { fatal++; originalFatal(error) }
    const errors: Error[] = []
    child.on('error', error => errors.push(error))
    holder.onFatal(new Error('HOLDER_SOCKET_UNAVAILABLE'))
    expect(fatal).toBe(1)
    expect(errors).toHaveLength(1)
    child.disconnect()
  })

  it('reassembles a batch cut mid-line instead of emitting a false record', () => {
    const sent: Array<Record<string, unknown>> = []
    const holder = { send: (frame: Record<string, unknown>) => sent.push(frame), close: () => {}, onFrame: (_frame: unknown) => {}, onFatal: (_error: Error) => {} } as unknown as HolderSocket
    const child = new HolderChildProcess(holder, 9, 900, () => {}, () => {})
    const writes: string[] = []
    child.stdout.on('data', chunk => writes.push(chunk.toString()))
    // 一条记录被切成两半：批 1 以 partial 结束，批 2 补齐同一行。
    holder.onFrame({ type: 'frames', instanceId: 9, from: 0, to: 9, lines: ['{"a":'], partial: true })
    expect(writes.join('')).toBe('')
    holder.onFrame({ type: 'frames', instanceId: 9, from: 9, to: 15, lines: ['1}', ''], partial: false })
    expect(writes.join('')).toBe('{"a":1}\n')
  })
})

// ======================================================================
// ← session-store-oversize.test.ts
// ======================================================================

let tmpDir: string


let store: PiSessionStore


/** 稀疏大文件（size 超阈值；不写内容——预检只 statSync，不触发读取）。 */
function writeSparseOverSize(name: string, size: number): string {
  const filePath = join(tmpDir, name)
  const fd = openSync(filePath, 'w')
  try {
    ftruncateSync(fd, size)
  } finally {
    closeSync(fd)
  }
  return filePath
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('rpc-client-lf-framing', () => {
// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('rpc-client-lf-framing', () => {
describe('attachLfOnlyLineReader（D10：LF-only 分帧）', () => {
  it('① 含 U+2028/U+2029 的单行 JSON 多帧连续：不拆帧，JSON.parse 全部成功', async () => {
    const { stream, lines, done } = collectLinesViaLfReader()
    const l1 = lineWithSeparators(1)
    const l2 = lineWithSeparators(2)
    const l3 = lineWithSeparators(3)
    stream.write(l1 + '\n')
    stream.write(l2 + '\n')
    stream.write(l3 + '\n')
    stream.end()
    await done

    expect(lines).toEqual([l1, l2, l3])
    for (const line of lines) {
      const msg = JSON.parse(line) as PiMessage
      expect(msg.type).toBe('message_update')
      // U+2028/U+2029 原样保留在字符串值内（未被当分隔符吞掉）
      expect(msg.payload?.delta).toContain('\u2028')
      expect(msg.payload?.delta).toContain('\u2029')
    }
  })

  it('① 尾部无换行：流 end 时 flush 半行残留（decoder.end() 兜底交付）', async () => {
    const { stream, lines, done } = collectLinesViaLfReader()
    const trailing = lineWithSeparators(9)
    stream.write(lineWithSeparators(8) + '\n')
    stream.write(trailing) // 无 \n，直接 end
    stream.end()
    await done

    expect(lines).toEqual([lineWithSeparators(8), trailing])
    expect(() => lines.forEach((l) => JSON.parse(l))).not.toThrow()
  })

  it('① 半行到达：帧被切成任意 chunk 边界（含多字节 UTF-8 字符跨 chunk）仍完整重组', async () => {
    const { stream, lines, done } = collectLinesViaLfReader()
    const l1 = lineWithSeparators(1)
    const l2 = lineWithSeparators(2)
    const whole = l1 + '\n' + l2 + '\n'
    // 按字节逐块写入：多字节字符（中文/U+2028 均为 3 字节 UTF-8）被刻意切在中间，
    // StringDecoder 负责半字节序列挂起，不产 replacement char
    const buf = Buffer.from(whole, 'utf8')
    for (let i = 0; i < buf.length; i += 3) {
      stream.write(buf.subarray(i, Math.min(i + 3, buf.length)))
    }
    stream.end()
    await done

    expect(lines).toEqual([l1, l2])
    expect(() => lines.forEach((l) => JSON.parse(l))).not.toThrow()
  })

  it('① 行尾 \\r 剥离（CRLF 输入对齐 pi 实装行为）', async () => {
    const { stream, lines, done } = collectLinesViaLfReader()
    stream.write(JSON.stringify({ type: 'response', success: true }) + '\r\n')
    stream.end()
    await done

    expect(lines).toEqual([JSON.stringify({ type: 'response', success: true })])
  })

  it('② 对照组：同输入下 node readline 复现拆帧（隐患真实性的证据，非新实现断言）', async () => {
    const stream = new PassThrough()
    const done = collectLinesViaReadline(stream)
    stream.write(lineWithSeparators(1) + '\n')
    stream.end()
    const lines = await done

    // readline 把 U+2028/U+2029 当行分隔符：单条 JSON 被拆成 >1 行，且没有任何一行
    // 能独立通过 JSON.parse——这正是旧实现的丢消息路径（parse error 静默 skip）。
    // 本组断言 node 行为漂移哨兵：若未来 readline 改为 LF-only 分帧，此断言失败，
    // 说明隐患面消失，对照组可复核后移除。
    // [2026-11-21 哨兵触发后复核] Node v22.23.5 readline 已不再按 U+2028/U+2029 拆行
    //（实测单条 JSON 整行到达，JSON.parse 可通过）——隐患面在该 Node 版本起消失。
    // 对照组降级为条件性记录：拆帧不复现时跳过拆帧行断言（保留哨兵语义：拆帧仍复现的
    // 环境——CI 的旧 Node——照旧断言，防回退）；LF-only 读取器本身的防护由 ①③ 承担。
    if (lines.length > 1) {
      expect(
        lines.length,
        `node readline 分帧行为已变化（期望拆帧 >1 行，实际 ${lines.length} 行）——U+2028 拆帧隐患不再复现，复核后可移除本对照组`,
      ).toBeGreaterThan(1)
      for (const line of lines) {
        expect(() => JSON.parse(line)).toThrow()
      }
    } else {
      // 单行到达且可独立解析 = Node 已修：隐患不复现，对照组使命完成
      expect(lines).toHaveLength(1)
      expect(() => JSON.parse(lines[0])).not.toThrow()
    }
  })

  it('③ 普通多行 JSONL：新读取器逐行解析与 readline（旧行为）等价', async () => {
    const payloads = [
      JSON.stringify({ type: 'response', id: 'r1', success: true, data: { a: 1 } }),
      JSON.stringify({ type: 'message_start', payload: { role: 'assistant' } }),
      JSON.stringify({ type: 'agent_end' }),
      '', // 空行：读取器会 emit 空串，空行跳过语义属消费方（rpc-client line handler），两侧一致
    ]
    const input = payloads.map((p) => p + '\n').join('')

    const viaLf = collectLinesViaLfReader()
    viaLf.stream.write(input)
    viaLf.stream.end()
    const stream2 = new PassThrough()
    const viaRl = collectLinesViaReadline(stream2)
    stream2.write(input)
    stream2.end()

    const [lfLines, rlLines] = await Promise.all([viaLf.done.then(() => viaLf.lines), viaRl])
    expect(lfLines).toEqual(rlLines)
    // 空行跳过属消费方语义（rpc-client line handler 的 if (!line.trim()) return），此处只断言非空行的解析序列
    expect(
      lfLines.filter((l) => l.trim() !== '').map((l) => (JSON.parse(l) as PiMessage).type),
    ).toEqual(['response', 'message_start', 'agent_end'])
  })
})
});
// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('session-store-oversize', () => {
beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'session-store-oversize-'))
  store = new PiSessionStore()
})
afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})
describe('D5④ oversize 标记', () => {
  it('超阈值文件 → oversize 标记非 null，含实际字节数与阈值', () => {
    const overSize = READ_PRECHECK_MAX_BYTES + 1024
    const filePath = writeSparseOverSize('big.jsonl', overSize)

    const result = store.readSessionJsonlText(filePath)

    expect(result).not.toBeNull()
    expect(typeof result).not.toBe('string') // 明确不是文本（不与正常读取混淆）
    expect(result).toMatchObject({ oversize: true, bytes: overSize, maxBytes: READ_PRECHECK_MAX_BYTES })
  })

  it('文件缺失 → 仍返回 null（既有空态契约回归，规则 6）', () => {
    const result = store.readSessionJsonlText(join(tmpDir, 'not-persisted.jsonl'))
    expect(result).toBeNull()
  })

  it('阈值内文件 → 返回全文文本（行为不变）', () => {
    const filePath = join(tmpDir, 'small.jsonl')
    writeFileSync(filePath, '{"type":"session"}\n{"type":"assistant"}\n', 'utf-8')

    const result = store.readSessionJsonlText(filePath)

    expect(result).toBe('{"type":"session"}\n{"type":"assistant"}\n')
  })
})
});
});

// ======================================================================
// ← session-attach-assert.test.ts
// ======================================================================

// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。

// ======================================================================
// ← session-attach-assert.test.ts
// ======================================================================

let dir: string


let errorSpy: MockInstance<typeof console.error>


function stateClient(sessionFile: string | undefined): SessionFileAssertClient {
  return { getState: async () => (sessionFile === undefined ? {} : { sessionFile }) }
}


// ======================================================================
// ← session-binding-sidecar-io.test.ts
// ======================================================================

let dir_m2: string


let warnSpy: MockInstance<typeof console.warn>


const decode = (b: unknown): string | undefined => {
  const rec = b as Record<string, unknown> | undefined
  return rec && typeof rec.presetId === 'string' ? rec.presetId : undefined
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('session-attach-assert', () => {
// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('session-attach-assert', () => {
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'attach-assert-rt3-7-'))
  _resetAttachAssertSkipStatsForTest()
  setAttachAssertExemptionForTest(false)
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  errorSpy.mockRestore()
  setAttachAssertExemptionForTest(false)
  _resetAttachAssertSkipStatsForTest()
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})
describe('assertPiSessionFile · 跳过分支显形（RT-3#7）', () => {
  it('分支1 无 getState → 计数 noGetState + 首次 error，同类二次不重复输出', async () => {
    const noState = {} as SessionFileAssertClient

    await assertPiSessionFile(noState, join(dir, 'x.jsonl'), 'ctx-1')
    expect(attachAssertSkipStats.noGetState).toBe(1)
    const errs = errorSpy.mock.calls.map(c => String(c[0]))
    expect(errs.some(m => m.includes('client lacks getState') && m.includes('I1'))).toBe(true)

    await assertPiSessionFile(noState, join(dir, 'x.jsonl'), 'ctx-1b')
    expect(attachAssertSkipStats.noGetState).toBe(2)
    expect(errorSpy.mock.calls.filter(c => String(c[0]).includes('client lacks getState'))).toHaveLength(1)
  })

  it('分支2 get_state 无 sessionFile → 计数 noSessionFile + error', async () => {
    await assertPiSessionFile(stateClient(undefined), join(dir, 'x.jsonl'), 'ctx-2')
    expect(attachAssertSkipStats.noSessionFile).toBe(1)
    expect(errorSpy.mock.calls.some(c => String(c[0]).includes('no comparable sessionFile'))).toBe(true)
  })

  it('分支3 回报路径不在磁盘 → 计数 fileMissing + error', async () => {
    await assertPiSessionFile(stateClient(join(dir, 'ghost.jsonl')), join(dir, 'x.jsonl'), 'ctx-3')
    expect(attachAssertSkipStats.fileMissing).toBe(1)
    expect(errorSpy.mock.calls.some(c => String(c[0]).includes('does not exist on disk'))).toBe(true)
  })

  it('显式测试豁免 → 跳过返回、计数仍走、零 error（豁免意图显式声明而非形状探测）', async () => {
    setAttachAssertExemptionForTest(true)
    const noState = {} as SessionFileAssertClient

    await assertPiSessionFile(noState, join(dir, 'x.jsonl'), 'ctx-4')
    expect(attachAssertSkipStats.noGetState).toBe(1)
    expect(errorSpy).not.toHaveBeenCalled()
  })

  it('正向对照：路径一致 → 通过，零 error；mismatch → 仍 throw（主防线不变）', async () => {
    const real = join(dir, 'real.jsonl')
    writeFileSync(real, '{"type":"session"}\n', 'utf-8')
    const other = join(dir, 'other.jsonl')
    writeFileSync(other, '{"type":"session"}\n', 'utf-8')

    await assertPiSessionFile(stateClient(real), real, 'ctx-ok')
    expect(errorSpy).not.toHaveBeenCalled()

    await expect(assertPiSessionFile(stateClient(real), other, 'ctx-mismatch')).rejects.toThrow('[attach-mismatch]')
  })
})
});
// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('session-binding-sidecar-io', () => {
beforeEach(() => {
  dir_m2 = mkdtempSync(join(tmpdir(), 'sidecar-io-rt3-3-'))
  _resetSidecarWarnDedupForTest()
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  warnSpy.mockRestore()
  rmSync(dir_m2, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})
describe('readBindingSidecar · RT-3#3 读侧分流', () => {
  it('ENOENT（不存在）→ undefined 且零 warn', () => {
    const p = join(dir_m2, 'nonexistent.jsonl.preset.json')
    expect(readBindingSidecar(p, decode)).toBeUndefined()
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it('JSON 损坏 → undefined + warn（路径+原因）+ 隔离为 .corrupt- 副本', () => {
    const p = join(dir_m2, 's1.jsonl.preset.json')
    writeFileSync(p, '{not-valid-json', 'utf-8')

    expect(readBindingSidecar(p, decode)).toBeUndefined()

    const warns = warnSpy.mock.calls.map(c => String(c[0]))
    expect(warns.some(m => m.includes('sidecar JSON corrupt') && m.includes(p))).toBe(true)

    // 原文件被 rename 隔离：原位消失，同目录出现 .corrupt-<ts> 取证副本
    expect(existsSync(p)).toBe(false)
    const quarantined = readdirSync(dir_m2).filter(n => n.startsWith('s1.jsonl.preset.json.corrupt-'))
    expect(quarantined).toHaveLength(1)
    // 隔离后再读 = ENOENT 路径，安静
    expect(readBindingSidecar(p, decode)).toBeUndefined()
  })

  it('检查不过（presetId 非字符串）→ undefined + warn 一次，不隔离', () => {
    const p = join(dir_m2, 's2.jsonl.preset.json')
    writeFileSync(p, JSON.stringify({ presetId: 123 }), 'utf-8')

    expect(readBindingSidecar(p, decode)).toBeUndefined()
    expect(warnSpy.mock.calls.filter(c => String(c[0]).includes('shape rejected')).length).toBe(1)
    // 检查不过不隔离：原文件保留（旧形态可被未来版本解读）
    expect(existsSync(p)).toBe(true)

    // warn-once：第二次读同一路径不再重复出声
    expect(readBindingSidecar(p, decode)).toBeUndefined()
    expect(warnSpy.mock.calls.filter(c => String(c[0]).includes('shape rejected')).length).toBe(1)
  })

  it('读失败（非 ENOENT：EACCES）→ undefined + warn（路径+原因）', () => {
    const p = join(dir_m2, 's3.jsonl.preset.json')
    writeFileSync(p, JSON.stringify({ presetId: 'builtin:full' }), 'utf-8')
    chmodSync(p, 0o000)

    try {
      expect(readBindingSidecar(p, decode)).toBeUndefined()
      const warns = warnSpy.mock.calls.map(c => String(c[0]))
      expect(warns.some(m => m.includes('sidecar read failed') && m.includes(p))).toBe(true)
    } finally {
      chmodSync(p, 0o644)
    }
  })

  it('正常 sidecar → 解码值，零 warn（正向对照）', () => {
    const p = join(dir_m2, 's4.jsonl.preset.json')
    writeFileSync(p, JSON.stringify({ presetId: 'builtin:full', version: 1 }), 'utf-8')
    expect(readBindingSidecar(p, decode)).toBe('builtin:full')
    expect(warnSpy).not.toHaveBeenCalled()
  })
})
});
});


// ======================================================================
// ← src/infra/pi/__tests__/rpc-client-observability-bundle.test.ts
// ======================================================================

// ── Mocks（三源同构骨架）─────────────────────────────────────────

/** writePiCrashLog 调用记录（vi.hoisted：vi.mock 工厂引用的外部状态须同提升） */
interface CrashLogCall { // oe-exempt:20261203:test:测试内 vi.hoisted 捕获数组元素形状，单实现为常态
  sessionId: string | undefined
  content: string
}
const crashLogCalls = vi.hoisted((): CrashLogCall[] => [])

const captureSpy = vi.hoisted(() => vi.fn())
const collectSpy = vi.hoisted(() => vi.fn())

/** D10 crash-correlation 采样门 holder：缺省 false，crash-correlation 节 per-test 置 true */
const crashLogGate = vi.hoisted(() => ({ enabled: false }))

type DataHandler = (data: Buffer) => void
type StreamErrorHandler = (err: Error) => void

/** fake stdout/stderr stream：捕获 'data' / 'error' handler，测试可 emitData / emitError 驱动 */
function makeFakeStream() {
  const dataHandlers: DataHandler[] = []
  const errorHandlers: StreamErrorHandler[] = []
  return {
    on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      if (event === 'data') dataHandlers.push(handler as DataHandler)
      if (event === 'error') errorHandlers.push(handler as StreamErrorHandler)
    }),
    resume: vi.fn(),
    destroy: vi.fn(),
    /** 丢弃旧 client 注册的 handler（模块级单例，跨用例复用须显式清） */
    reset(): void {
      dataHandlers.length = 0
      errorHandlers.length = 0
    },
    emitData(text: string): void {
      for (const h of [...dataHandlers]) h(Buffer.from(text, 'utf8'))
    },
    emitError(err: Error): void {
      for (const h of [...errorHandlers]) h(err)
    },
  }
}

const stdoutStream = makeFakeStream()
const stderrStream = makeFakeStream()
let procExitHandlers: Array<(code: number | null) => void> = []

let capturedEnv: Record<string, string> | null = null

const obsFakeProc = {
  on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
    if (event === 'exit') procExitHandlers.push(handler as (code: number | null) => void)
    return obsFakeProc
  }),
  off: vi.fn(),
  removeListener: vi.fn(),
  once: vi.fn(),
  stdout: stdoutStream,
  stderr: stderrStream,
  stdin: {
    write: vi.fn(() => true),
    on: vi.fn(),
    once: vi.fn(),
  },
  kill: vi.fn((_signal?: NodeJS.Signals | number) => {
    // kill 即死（mock 语义）：微任务内 emit exit 短路 killPiProcess 的 grace 真实等待。
    // [HISTORICAL] 2026-09-14 审计：空 vi.fn() 永不发 exit → 每次 afterEach kill 真睡
    // DEFAULT_PI_KILL_GRACE_MS(2s)，27 用例 ≈ 68s 纯等待（runtime 测试 top10 慢因头号构成）。
    // 重复驱动由 kill-chain settled 幂等检查兜底；收敛目标 = test/helpers/rpc-client-mock.ts。
    killWithImmediateExit(_signal)
    return true
  }),
  pid: 12345,
}

/** kill 即死的实现本体（exit-multicast 节覆写 record-only 后由此恢复）。 */
function killWithImmediateExit(_signal?: NodeJS.Signals | number): boolean {
  queueMicrotask(() => {
    if (procExitHandlers.length === 0) return
    const handlers = procExitHandlers
    procExitHandlers = []
    handlers.forEach((h) => h(0))
  })
  return true
}

// ── 共享 helpers ─────────────────────────────────────────────────

/** 模拟 OS 发出 proc 'exit' 事件 */
function emitProcExit(code: number | null = null): void {
  for (const h of [...procExitHandlers]) h(code)
}

// ======================================================================
// ← src/__tests__/rpc-client-exit-multicast.test.ts
// ======================================================================

/** RpcClient spawn 捕获桩（observability bundle）：捕获 env 并返回 obsFakeProc */
const obsSpawnImpl = (...args: unknown[]): unknown => {
  const opts = args[2] as { env?: Record<string, string> } | undefined
  capturedEnv = opts?.env ?? null
  return obsFakeProc
}

describe('rpc-client-exit-multicast', () => {
  // 本节断言「kill 已调但通知未发」的中间态：kill 覆写为只记录调用不自动 emit exit
  // （exit 由测试手动 emit），节末恢复统一 kill 即死形态
  beforeEach(() => {
    enterRpcSuite(obsSpawnImpl)
    obsFakeProc.kill.mockImplementation(() => true)
  })

  afterEach(() => {
    obsFakeProc.kill.mockImplementation(killWithImmediateExit)
    leaveRpcSuite()
  })

  /** 捕获 (code, stderr) 的 exit 订阅记录器 */
  type ExitRecord = Array<[number | null, string]>

  function recordExits(client: RpcClient): ExitRecord {
    const records: ExitRecord = []
    client.onExit((code, stderr) => records.push([code, stderr]))
    return records
  }

  describe('RpcClient onExit 多播（单槽覆盖语义已废除）', () => {
    let client: RpcClient

    beforeEach(async () => {
      procExitHandlers.length = 0
      obsFakeProc.kill.mockClear()
      stdoutStream.reset()
      stderrStream.reset()
      const { RpcClient } = await import('../rpc-client.js')
      client = new RpcClient({ cwd: '/project', sessionId: 's-obs-1' })
      await client.start()
    })

    it('两个 onExit 订阅者都收到 exit 通知（含 code/stderr 载荷）', () => {
      const first: ExitRecord = []
      const second: ExitRecord = []
      client.onExit((code, stderr) => first.push([code, stderr]))
      client.onExit((code, stderr) => second.push([code, stderr]))

      emitProcExit(9)

      // stderr tail 为 ''（未收集到 stderr data）；两个订阅者载荷一致
      expect(first).toEqual([[9, '']])
      expect(second).toEqual([[9, '']])
    })

    it('unsubscribe 后该订阅者不再收，另一个仍收到', () => {
      const first: ExitRecord = []
      const second: ExitRecord = []
      const unsub = client.onExit((code, stderr) => first.push([code, stderr]))
      client.onExit((code, stderr) => second.push([code, stderr]))

      unsub()
      emitProcExit(9)

      expect(first).toEqual([])
      expect(second).toEqual([[9, '']])
    })
  })

  describe('RpcClient stream error → 原生 SIGKILL + exit 单一出口', () => {
    let client: RpcClient

    beforeEach(async () => {
      procExitHandlers.length = 0
      obsFakeProc.kill.mockClear()
      stdoutStream.reset()
      stderrStream.reset()
      const { RpcClient } = await import('../rpc-client.js')
      client = new RpcClient({ cwd: '/project', sessionId: 's-obs-1' })
      await client.start()
    })

    it('stdout error：调原生 kill("SIGKILL")（非 this.kill 的 SIGTERM），通知仅由 proc exit 恰好触发一次', () => {
      const exits = recordExits(client)

      stdoutStream.emitError(Object.assign(new Error('read EPIPE'), { code: 'EPIPE' }))

      // 加速回收：恰好一次、且是 SIGKILL（this.kill() 首个信号是 SIGTERM——若误用会被此断言证伪）
      expect(obsFakeProc.kill).toHaveBeenCalledTimes(1)
      expect(obsFakeProc.kill).toHaveBeenCalledWith('SIGKILL')
      expect(client.exited).toBe(true)

      // stream error 不是死亡通知出口：此刻尚未通知
      expect(exits).toEqual([])

      // 进程实际死亡（OS exit 事件）→ 恰好通知一次（防双通知）
      emitProcExit(null)
      expect(exits).toEqual([[null, '']])
    })

    it('stderr error：同样原生 kill("SIGKILL") + exit 单一出口', () => {
      const exits = recordExits(client)

      stderrStream.emitError(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))

      expect(obsFakeProc.kill).toHaveBeenCalledTimes(1)
      expect(obsFakeProc.kill).toHaveBeenCalledWith('SIGKILL')
      expect(exits).toEqual([])

      emitProcExit(null)
      expect(exits).toEqual([[null, '']])
    })
  })
});

// ======================================================================
// ← src/infra/pi/__tests__/rpc-client-crash-correlation.test.ts
// ======================================================================

describe('rpc-client-crash-correlation', () => {
  // 接线验证：采样门置 true（门与采集器自身行为在 crash-correlation.test.ts 锁定）
  beforeEach(() => {
    enterRpcSuite(obsSpawnImpl)
    crashLogGate.enabled = true
  })

  afterEach(() => {
    crashLogGate.enabled = false
    leaveRpcSuite()
  })

  /** 微任务 + 宏任务各让一拍：collect 的 Promise.then 链补写落地 */
  async function flushAsync(): Promise<void> {
    await new Promise<void>((resolve) => setImmediate(resolve))
    await new Promise<void>((resolve) => setImmediate(resolve))
  }

  // 模块图经静态顶层 import 装载（vi.mock hoist 语义下 mock 等价生效）——动态 import 放在
  // 用例体内会把模块图冷编译成本计入首条用例计时（用例级 junit 慢用例门禁 ≤2s，判据
  // docs/TEST-STRATEGY.md「新写测试判据」）。
  async function startClient(options: Record<string, unknown> = {}): Promise<RpcClient> {
    const client = new RpcClient({ cwd: '/project', sessionId: 'sid-cc-1', ...options })
    await client.start()
    return client
  }

  describe('RpcClient 崩溃关联取证接线（D10）', () => {
    beforeEach(() => {
      procExitHandlers.length = 0
      obsFakeProc.kill.mockClear()
      stdoutStream.reset()
      stderrStream.reset()
      crashLogCalls.length = 0
      captureSpy.mockClear()
      collectSpy.mockClear()
      captureSpy.mockImplementation(() => '[machine-pi-snapshot] capturedAt=FIXTURE selfPid=12345 aliveCount=2')
      collectSpy.mockImplementation(() => Promise.resolve('[unified-log-correlation] matched=1 truncated=false'))
    })

    it('异常退出（code=143）：crash log 照写 + 快照 section 补写 + 关联采样触发', async () => {
      const client = await startClient()
      stderrStream.emitData('line-1: boot ok\n')
      emitProcExit(143)
      await flushAsync()

      // 三段：①既有 crash log（header + stderr）②快照 section ③关联 section
      expect(crashLogCalls).toHaveLength(3)
      expect(crashLogCalls[0]!.content).toContain('pi crashed with code 143')
      expect(crashLogCalls[0]!.sessionId).toBe('sid-cc-1')
      expect(crashLogCalls[1]!.content).toContain('[machine-pi-snapshot] capturedAt=FIXTURE')
      expect(crashLogCalls[1]!.sessionId).toBe('sid-cc-1')
      expect(crashLogCalls[2]!.content).toContain('[unified-log-correlation] matched=1')
      expect(crashLogCalls[2]!.sessionId).toBe('sid-cc-1')

      // 快照以 runtime selfPid 采集（进程表归属判定锚点）
      expect(captureSpy).toHaveBeenCalledTimes(1)
      expect(captureSpy.mock.calls[0]![0]).toBe(process.pid)
      // 采样以崩溃时刻为窗心
      expect(collectSpy).toHaveBeenCalledTimes(1)
      const collectTs = collectSpy.mock.calls[0]![0] as number
      expect(Math.abs(Date.now() - collectTs)).toBeLessThan(5_000)
      void client
    })

    it('主动 kill 流程（_killing=true）：不触发任何关联取证', async () => {
      const client = await startClient()
      const killPromise = client.kill()
      emitProcExit(143)
      await killPromise
      await flushAsync()

      expect(crashLogCalls).toHaveLength(0)
      expect(captureSpy).not.toHaveBeenCalled()
      expect(collectSpy).not.toHaveBeenCalled()
    })

    it('快照采集抛错：不影响既有 crash log 与采样触发（best-effort）', async () => {
      captureSpy.mockImplementation(() => {
        throw new Error('ps exploded')
      })
      const client = await startClient()
      expect(() => emitProcExit(143)).not.toThrow()
      await flushAsync()

      // ①crash log 照写 ②快照抛错被吞（无第二次调用落盘）③采样照常触发
      expect(crashLogCalls).toHaveLength(2)
      expect(crashLogCalls[0]!.content).toContain('pi crashed with code 143')
      expect(collectSpy).toHaveBeenCalledTimes(1)
      void client
    })

    it('采样返回空串（门关闭/非 darwin）：不补写第三段', async () => {
      collectSpy.mockReturnValue(Promise.resolve(''))
      const client = await startClient()
      emitProcExit(143)
      await flushAsync()

      expect(crashLogCalls).toHaveLength(2)
      expect(collectSpy).toHaveBeenCalledTimes(1)
      void client
    })
  })
});

// ======================================================================
// ← src/infra/pi/__tests__/rpc-client-observability.test.ts
// ======================================================================

describe('rpc-client-observability', () => {
  // crash-correlation 的 spy 是文件级单例：本节门关（gate=false）语义 = 真模块惰性形态
  // （快照无 section、关联采样空串），per-test 把 crash 节残留的 fixture 实现复位为惰性，
  // 防快照 section 多写一条 crash log 干扰 toHaveLength 断言
  beforeEach(() => {
    enterRpcSuite(obsSpawnImpl)
    captureSpy.mockImplementation(() => undefined)
    collectSpy.mockImplementation(() => Promise.resolve(''))
  })

  afterEach(() => {
    leaveRpcSuite()
  })

  // 模块图经静态顶层 import 装载（vi.mock hoist 语义下 mock 等价生效）——动态 import 放在
  // 用例体内会把模块图冷编译成本计入首条用例计时（用例级 junit 慢用例门禁 ≤2s，判据
  // docs/TEST-STRATEGY.md「新写测试判据」）。
  async function startClient(options: Record<string, unknown> = {}): Promise<RpcClient> {
    const client = new RpcClient({ cwd: '/project', sessionId: 'sid-obs-1', ...options })
    await client.start()
    return client
  }

  describe('RpcClient spawn env：TAIJI_AGENT_EXT_LOG 注入（U3-3）', () => {
    beforeEach(() => {
      capturedEnv = null
      procExitHandlers.length = 0
      obsFakeProc.kill.mockClear()
      stdoutStream.reset()
      stderrStream.reset()
      crashLogCalls.length = 0
    })

    it('spawn env 恒含 TAIJI_AGENT_EXT_LOG=1（extras 通道出站）', async () => {
      await startClient()
      expect(capturedEnv).not.toBeNull()
      expect(capturedEnv!.TAIJI_AGENT_EXT_LOG).toBe('1')
    })

    it('必备注入键不受影响：PI_CODING_AGENT_DIR 在场，deny 键仍被剥除', async () => {
      vi.stubEnv('TAIJI_RUNTIME_TOKEN', 'leaked-token')
      try {
        await startClient()
        expect(capturedEnv!.PI_CODING_AGENT_DIR).toBe('/mock/home/.taiji/agent')
        expect(capturedEnv!.TAIJI_AGENT_EXT_LOG).toBe('1')
        expect(capturedEnv).not.toHaveProperty('TAIJI_RUNTIME_TOKEN')
      } finally {
        vi.unstubAllEnvs()
      }
    })
  })

  describe('RpcClient exit handler：崩溃 stderr 全量落盘（U3-4）', () => {
    beforeEach(() => {
      capturedEnv = null
      procExitHandlers.length = 0
      obsFakeProc.kill.mockClear()
      stdoutStream.reset()
      stderrStream.reset()
      crashLogCalls.length = 0
    })

    it('异常退出（code=1）：writePiCrashLog 收到 sessionId + 全量 stderr + 头部元信息', async () => {
      const client = await startClient()
      stderrStream.emitData('line-1: boot ok\n')
      stderrStream.emitData('line-2: TypeError: boom\n')
      stderrStream.emitData('line-3: at factory\n')

      emitProcExit(1)

      expect(crashLogCalls).toHaveLength(1)
      const { sessionId, content } = crashLogCalls[0]!
      expect(sessionId).toBe('sid-obs-1')
      // 全量：三行全在场（旧 50 行 ring buffer 语义下同样在场，此处锁定不回归）
      expect(content).toContain('line-1: boot ok')
      expect(content).toContain('line-2: TypeError: boom')
      expect(content).toContain('line-3: at factory')
      // 头部元信息：exit code 可归因（自包含诊断，无需交叉查主日志）
      expect(content).toContain('pi crashed with code 1')
      expect(content).not.toContain('truncated')
      void client
    })

    it('正常退出（code=0）不写 crash log', async () => {
      await startClient()
      stderrStream.emitData('some noise\n')
      emitProcExit(0)
      expect(crashLogCalls).toHaveLength(0)
    })

    it('主动 kill 流程（_killing=true）不写 crash log', async () => {
      const client = await startClient()
      stderrStream.emitData('before kill\n')
      const killPromise = client.kill()
      // kill() 置 _killing 后发信号；此处模拟进程以非零码死亡（kill 流程常态）
      emitProcExit(143)
      await killPromise
      expect(crashLogCalls).toHaveLength(0)
    })

    it('code=null（信号死亡，非主动 kill）属异常退出：照写 crash log', async () => {
      await startClient()
      stderrStream.emitData('died by signal\n')
      emitProcExit(null)
      expect(crashLogCalls).toHaveLength(1)
      expect(crashLogCalls[0]!.content).toContain('pi crashed with code null')
      expect(crashLogCalls[0]!.content).toContain('died by signal')
    })

    it('超过旧 50 行 ring buffer 容量的 stderr 全量保留（首行在场 = 截断消灭）', async () => {
      await startClient()
      for (let i = 1; i <= 60; i++) {
        stderrStream.emitData(`overflow-line-${i}\n`)
      }
      emitProcExit(1)
      expect(crashLogCalls).toHaveLength(1)
      const content = crashLogCalls[0]!.content
      expect(content).toContain('overflow-line-1')
      expect(content).toContain('overflow-line-60')
    })

    it('超 1MB 字节上限：丢最旧 + crash log 头部标注 truncated（内存防御边界）', async () => {
      await startClient()
      // 600 行 × 2KB ≈ 1.2MB > 1MB 上限：首部行被丢，truncated 标注在场
      const chunk = 'x'.repeat(2048)
      for (let i = 1; i <= 600; i++) {
        stderrStream.emitData(`${chunk}-${i}\n`)
      }
      emitProcExit(1)
      expect(crashLogCalls).toHaveLength(1)
      const { content } = crashLogCalls[0]!
      expect(content).toContain('stderr truncated')
      // 最早 50 行（~100KB）已被丢弃
      expect(content).not.toContain(`${chunk}-1\n`)
      // 尾部行仍在
      expect(content).toContain(`${chunk}-600`)
    })

    it('exitCallback 的 stderr 载荷仍为尾部（展示路径语义不变）', async () => {
      const client = await startClient()
      const exits: Array<[number | null, string]> = []
      client.onExit((code, stderr) => exits.push([code, stderr]))
      for (let i = 1; i <= 15; i++) {
        stderrStream.emitData(`tail-line-${i}\n`)
      }
      emitProcExit(1)
      expect(exits).toHaveLength(1)
      expect(exits[0]![0]).toBe(1)
      // 载荷 = 尾部 10 行（STDERR_TAIL_LINES），不含头部行
      expect(exits[0]![1]).toContain('tail-line-15')
      expect(exits[0]![1]).not.toContain('tail-line-1\n')
      expect(exits[0]![1].split('\n')).toHaveLength(10)
    })
  })
});


// ======================================================================
// ← src/__tests__/infra/pi/rpc-client-activity-bundle.test.ts

// ── Mocks（两源同构骨架，路径按本文件目录深度）──

const stdinWrites: string[] = []
let stdoutDataHandler: ((chunk: Buffer | string) => void) | null = null

const actFakeProc = {
  on: vi.fn(() => actFakeProc),
  off: vi.fn(),
  removeListener: vi.fn(),
  stdout: {
    on: vi.fn((event: string, handler: (chunk: Buffer | string) => void) => {
      if (event === 'data') stdoutDataHandler = handler
      return actFakeProc.stdout
    }),
    off: vi.fn(),
    removeListener: vi.fn(),
    resume: vi.fn(),
    destroy: vi.fn(),
  },
  stderr: { on: vi.fn() },
  stdin: {
    write: vi.fn((chunk: string) => {
      stdinWrites.push(chunk)
      return true
    }),
    on: vi.fn(),
    once: vi.fn(),
  },
  kill: vi.fn(),
  pid: 12345,
}

// ── 共享 helpers（两源同款）──────────────────────────────────────

/** fake 时钟锚点：任取固定值，各 touch 时刻的断言值全部由 setSystemTime 派生。 */
const BASE_TIME = 1_700_000_000_000

const STARTUP_WINDOW_MS = 500

function emitPiLine(obj: Record<string, unknown>): void {
  if (!stdoutDataHandler) throw new Error('stdout data handler not registered yet')
  stdoutDataHandler(JSON.stringify(obj) + '\n')
}

function lastWrittenJson(): Record<string, unknown> {
  const last = stdinWrites[stdinWrites.length - 1]
  return JSON.parse(last)
}

/** 用伪造 response settle 最后一条 sendCommand（无墙钟超时，不 settle 会真悬挂）。 */
async function settleLastCommand(p: Promise<unknown>): Promise<void> {
  const sent = lastWrittenJson()
  emitPiLine({ type: 'response', command: sent.type, id: sent.id, success: true, data: {} })
  await p
}

async function actStartClient(): Promise<RpcClient> {
  const { RpcClient: RpcClientCtor } = await import('../rpc-client.js')
  const client = new RpcClientCtor({ cwd: '/project' })
  vi.setSystemTime(BASE_TIME)
  const startPromise = client.start()
  await vi.advanceTimersByTimeAsync(STARTUP_WINDOW_MS)
  await startPromise
  return client
}

// ======================================================================
// ← src/__tests__/infra/pi/rpc-client-activity.test.ts
// ======================================================================

/** RpcClient spawn 捕获桩（activity bundle）：返回 actFakeProc */
const actSpawnImpl = (): unknown => actFakeProc

describe('rpc-client-activity', () => {
  beforeEach(() => {
    enterRpcSuite(actSpawnImpl)
  })
  afterEach(() => {
    leaveRpcSuite()
  })
  describe('RpcClient 活动时钟 lastActivityAt（观测范围）', () => {
    let client: RpcClient

    beforeEach(async () => {
      stdinWrites.length = 0
      stdoutDataHandler = null
      actFakeProc.on.mockClear()
      actFakeProc.stdin.write.mockClear()
      vi.useFakeTimers()
      // 构造兜底初值时刻先于锚点 10s：与 start() 内重置值区分，初值用例才有区分力
      // （若误删 start() 内的重置行，初值断言会得到 BASE_TIME-10_000 而红）
      vi.setSystemTime(BASE_TIME - 10_000)

      const { RpcClient: RpcClientCtor } = await import('../rpc-client.js')
      client = new RpcClientCtor({ cwd: '/project' })
      // start() 的同步段（spawn + lastActivityAt 重置）在调用时立即执行，时钟须先推到锚点
      vi.setSystemTime(BASE_TIME)
      await client.start()
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    it('初值 = spawn 时刻（start() 同步段重置，非构造时刻）', () => {
      // 区分力（审查修正）：构造兜底初值在 BASE_TIME-10_000（beforeEach 构造前时钟），
      // start() 内 spawn 后同步重置为 BASE_TIME——误删 start() 内重置行本断言红。
      expect(client.lastActivityAt).toBe(BASE_TIME)
    })

    it('出站 sendCommand 同步刷新（调用即刷新，不等 RPC 往返）', async () => {
      const T1 = BASE_TIME + 10_000
      vi.setSystemTime(T1)
      const p = client.sendCommand('get_state', {})
      // 同步断言：sendCommand 返回 Promise 的 executor 同步执行，touch 不依赖微任务
      expect(client.lastActivityAt).toBe(T1)
      await settleLastCommand(p)
    })

    it('response 回程照常刷新（入站帧均为真实活动）', async () => {
      // 出站在 T1 touch；回程 response 在 T2 到达
      const T1 = BASE_TIME + 10_000
      vi.setSystemTime(T1)
      const p = client.sendCommand('get_state', {})
      expect(client.lastActivityAt).toBe(T1)
      const T2 = BASE_TIME + 20_000
      vi.setSystemTime(T2)
      await settleLastCommand(p)
      expect(client.lastActivityAt).toBe(T2)
    })

    it('入站 handleMessage 刷新（事件帧，listener 路径）', () => {
      const T3 = BASE_TIME + 30_000
      vi.setSystemTime(T3)
      // 无 pending id 的事件帧（listeners 空窗时进早期帧缓冲，同样先经 handleMessage 入口）
      emitPiLine({ type: 'session_info_changed', payload: { label: 'x' } })
      expect(client.lastActivityAt).toBe(T3)
    })

    it('sendRaw 不刷新（内部调试旁路）', () => {
      const T3 = BASE_TIME + 30_000
      vi.setSystemTime(T3)
      emitPiLine({ type: 'session_info_changed', payload: { label: 'x' } })
      expect(client.lastActivityAt).toBe(T3)

      const T4 = BASE_TIME + 40_000
      vi.setSystemTime(T4)
      client.sendRaw(JSON.stringify({ type: 'extension_ui_response', id: 'ui_1', value: 'y' }) + '\n')
      expect(client.lastActivityAt).toBe(T3)
      // 旁路确实发出（排除「写入失败导致不刷新」的假绿）
      expect(lastWrittenJson()).toMatchObject({ type: 'extension_ui_response' })
    })
  })
});

// ======================================================================
// ← src/__tests__/infra/pi/rpc-client-sendraw-delivery.test.ts
// ======================================================================

describe('rpc-client-sendraw-delivery', () => {
  beforeEach(() => {
    enterRpcSuite(actSpawnImpl)
  })
  afterEach(() => {
    leaveRpcSuite()
  })
  describe('RpcClient sendRaw 送达契约（M1 环 2 / RT-2#8）', () => {
    let client: RpcClient
    let actErrorSpy: ReturnType<typeof vi.spyOn>

    beforeEach(async () => {
      stdinWrites.length = 0
      stdoutDataHandler = null
      actFakeProc.on.mockClear()
      actFakeProc.stdin.write.mockClear()
      vi.useFakeTimers()
      vi.setSystemTime(BASE_TIME - 10_000)
      client = await actStartClient()
      actErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    })

    afterEach(() => {
      actErrorSpy.mockRestore()
      vi.useRealTimers()
    })

    it('写成功 → 返 true 且行落 stdin', () => {
      const ok = client.sendRaw(JSON.stringify({ type: 'extension_ui_response', id: 'ui_1', value: 'y' }) + '\n')
      expect(ok).toBe(true)
      expect(stdinWrites).toHaveLength(1)
      expect(JSON.parse(stdinWrites[0]!)).toMatchObject({ type: 'extension_ui_response', id: 'ui_1' })
    })

    it('stdin.write 同步抛错 → 返 false + error 日志留痕（可感知，不静默）', () => {
      actFakeProc.stdin.write.mockImplementationOnce(() => {
        throw new Error('write EPIPE')
      })
      const ok = client.sendRaw(JSON.stringify({ type: 'extension_ui_response', id: 'ui_2' }) + '\n')
      expect(ok).toBe(false)
      expect(actErrorSpy).toHaveBeenCalledWith('[rpc] sendRaw write failed:', expect.any(Error))
      expect(stdinWrites).toHaveLength(0) // 未送达
    })

    it('进程未运行 → 返 false + error 日志留痕', async () => {
      const { RpcClient: RpcClientCtor } = await import('../rpc-client.js')
      const unstarted = new RpcClientCtor({ cwd: '/project' })
      const ok = unstarted.sendRaw('{}\n')
      expect(ok).toBe(false)
      expect(actErrorSpy).toHaveBeenCalledWith('[rpc] sendRaw failed: pi process is not running')
    })

    it('sendExtensionUiResponse 透传送达结果：失败 false / 成功 true 且 wire 形状正确', () => {
      // 失败路径：写抛错 → false（extension-message-handler 环 1 据此 sendError 终结）
      actFakeProc.stdin.write.mockImplementationOnce(() => {
        throw new Error('write after destroy')
      })
      expect(client.sendExtensionUiResponse('ui_3', true, 'confirm')).toBe(false)

      // 成功路径：confirm → {id, confirmed:true}（null > confirm > value 判别）
      expect(client.sendExtensionUiResponse('ui_4', true, 'confirm')).toBe(true)
      const last = stdinWrites[stdinWrites.length - 1]!
      expect(JSON.parse(last)).toEqual({ type: 'extension_ui_response', id: 'ui_4', confirmed: true })
    })
  })
});


// ======================================================================
// ← src/infra/pi/__tests__/holder-channel.test.ts
// ======================================================================
describe('holder-channel', () => {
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

})
