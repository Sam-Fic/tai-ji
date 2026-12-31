/**  @real-impl src/__tests__/infra/subagent-control/fake-engine.ts, src/__tests__/infra/subagent-control/test-helpers.ts, src/infra/logger.ts, src/infra/subagent-control/channel-registry.ts, src/infra/subagent-control/control-server.ts, src/infra/subagent-control/down-queue.ts, src/infra/subagent-control/engine-launch-env.ts, src/infra/subagent-control/frames.ts, src/infra/subagent-control/mirror.ts, src/infra/subagent-control/paths.ts, src/infra/subagent-control/subagent-tee.ts, src/infra/subagent-control/sweep.ts, src/utils/protocol-background-task.ts, src/infra/subagent-control/late-stdout-spill.ts */
/**
 * P5 落盘：subagent-control.real 聚合分片（part1/2）——机械合并产物，各节用例逐字迁自只读源文件。
 * 来源：src/__tests__/infra/subagent-control/subagent-control-bundle.test.ts /
 *       src/__tests__/infra/subagent-control/sweep.test.ts /
 *       src/__tests__/infra/subagent-control/mirror.test.ts /
 *       src/__tests__/infra/subagent-control/channel-tree.test.ts
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, delimiter, dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import type { ServerMessage } from '@taiji/shared'
import { getSessionLogsDir } from '@taiji/shared/paths'
import { CONTROL_ENV_MAIN_SESSION_ID, CONTROL_ENV_SOCKET, ENGINE_ENV_DENY_LIST, ENGINE_ENV_L0_INFRA_KEYS, SUBAGENT_CONTROL_CLOSED_REASONS as SUBAGENT_CONTROL_CLOSED_REASONS_z2, SUBAGENT_CONTROL_FRAME_KINDS as SUBAGENT_CONTROL_FRAME_KINDS_z2, buildEngineChildEnv, buildOutboundChildEnv } from '@zhushanwen/subagent-engine-sdk'
import { INTEGRATION_TESTS_ENABLED, INTEGRATION_TESTS_SKIP_REASON } from '../../../../../../test-guard/integration-gate.ts'
import { ControlChannelRegistry, type ControlChannelInit } from '../../../infra/subagent-control/channel-registry.js'
import { SubagentControlServer, type ControlServerOptions } from '../../../infra/subagent-control/control-server.js'
import { ChannelDownQueue, type DownStdin } from '../../../infra/subagent-control/down-queue.js'
import { buildEngineLaunchEnv } from '../../../infra/subagent-control/engine-launch-env.js'
import { SUBAGENT_CONTROL_CLOSED_REASONS, SUBAGENT_CONTROL_FRAME_KINDS, SUBAGENT_CONTROL_PROTOCOL_VERSION, byteLengthOf, extractOversizeFrameHead, parseControlInboundFrame } from '../../../infra/subagent-control/frames.js'
import { getControlEnginesDir, getControlRunDir, assertSocketPathLength, CONTROL_ENGINES_DIR_NAME, getControlSocketPath, getEnginePidFilePath, getLegacyRelayChildrenDir } from '../../../infra/subagent-control/paths.js'
import { probeListenPathBeforeBind, sweepLegacyRelayChildren, sweepOrphanEnginePids, sweepStaleControlSockets } from '../../../infra/subagent-control/sweep.js'
import {
  lateStdoutHeaderSummary,
  reportLateStdout,
  spillLateStdoutLines,
} from '../../../infra/subagent-control/late-stdout-spill.js'
import { SubagentMirrorHub, isMirrorSeqContinuous, parseRawMirrorLine } from '../../../infra/subagent-control/mirror.js'
import { SubagentTee } from '../../../infra/subagent-control/subagent-tee.js'
import { _resetWarnOnceForTest } from '../../../utils/warn-once.js'
import { isPidAlive } from '../../../utils/protocol-background-task.js'
import { lastFakeEngine, resetFakeEngines, type FakeEngineChild } from '../../../__tests__/infra/subagent-control/fake-engine.js'
import { TestAgent, byeAndExpectClosed, cleanupTestServers, connectAgent, expectOpened, launchSpec, makeRegisteredTmpDir, makeServer, makeTmpDir, rmTmpDir, setupServer as setupServer_z2, waitFor } from '../../../__tests__/infra/subagent-control/test-helpers.js'

/** spawn 闸门（hoisted：vi.mock factory 与用例都要读写同一对象）。 */
const spawnGate = vi.hoisted(() => ({ real: false }))

/** socket 探活桩（sweep 组启用；enabled=false 时透传真实 connect 供 TestAgent / control server 使用）。 */
const probePlan = vi.hoisted(() => ({
  alive: new Set<string>(),
  probed: [] as string[],
  enabled: false,
}))

// 引擎进程换进程内桩（零真 spawn）；门控用例经 spawnGate.real 走真 spawn。
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  const { fakeSpawn } = await import('../../../__tests__/infra/subagent-control/fake-engine.js')
  return {
    ...actual,
    spawn: (command: string, args: readonly string[], options?: unknown) =>
      spawnGate.real
        ? actual.spawn(command, args, options as never)
        : fakeSpawn(command, args, options),
  }
})

// sweep 的 socket 探活桩（按路径注入探活结果）。
vi.mock('node:net', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:net')>()
  return {
    ...actual,
    connect: (opts: { path: string }) => {
      if (!probePlan.enabled) return actual.connect(opts as never)
      probePlan.probed.push(opts.path)
      const alive = probePlan.alive.has(opts.path)
      return {
        once: (event: string, cb: () => void): void => {
          if ((alive && event === 'connect') || (!alive && event === 'error')) queueMicrotask(cb)
        },
        destroy: (): void => {},
      }
    },
  }
})

// ════════════════════════════════════════════════════════════════════
// ← src/__tests__/infra/subagent-control/subagent-control-bundle.test.ts
// ════════════════════════════════════════════════════════════════════
describe('subagent-control-bundle', () => {
// ======================================================================
// ← src/__tests__/infra/subagent-control/channel-tree.test.ts
// ======================================================================

const VALID_LAUNCH = {
  engineId: 'fake-engine',
  entryPath: '/tmp/fake-engine.mjs',
  args: [],
  cwd: '/tmp',
  envPrefixes: [],
  mainSessionId: 'sess-1',
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('control-frames', () => {
describe('parseControlInboundFrame', () => {
  it('hello：合法帧解析；id 缺失 / 版本不匹配 / kind 不在词表 → null', () => {
    expect(parseControlInboundFrame(JSON.stringify({ v: 1, kind: 'hello', id: 'h1', hostPid: 42, hostKind: 'pi' })))
      .toEqual({ v: 1, kind: 'hello', id: 'h1', hostPid: 42, hostKind: 'pi' })
    expect(parseControlInboundFrame(JSON.stringify({ v: 1, kind: 'hello' }))).toBeNull()
    expect(parseControlInboundFrame(JSON.stringify({ v: 2, kind: 'hello', id: 'h1' }))).toBeNull()
    expect(parseControlInboundFrame(JSON.stringify({ v: 1, kind: 'nope' }))).toBeNull()
    expect(parseControlInboundFrame('not-json')).toBeNull()
    expect(parseControlInboundFrame('42')).toBeNull()
  })

  it('engine_open：launch 权威形态解析；顶层同名字段存在即覆盖（设计帧表写法兼容）', () => {
    const frame = parseControlInboundFrame(JSON.stringify({ v: 1, kind: 'engine_open', id: 3, launch: VALID_LAUNCH }))
    expect(frame).not.toBeNull()
    expect(frame?.kind).toBe('engine_open')
    if (frame?.kind === 'engine_open') {
      expect(frame.launch.engineId).toBe('fake-engine')
      expect(frame.launch.mainSessionId).toBe('sess-1')
      expect(frame.launch.parentSubagentId).toBeUndefined()
    }

    const aliased = parseControlInboundFrame(JSON.stringify({
      v: 1, kind: 'engine_open', id: 4,
      launch: { ...VALID_LAUNCH, mainSessionId: 'sess-stale' },
      mainSessionId: 'sess-authoritative',
      parentSubagentId: 'rec-parent',
      depth: 2,
      subagentId: 'rec-self',
    }))
    if (aliased?.kind === 'engine_open') {
      expect(aliased.launch.mainSessionId).toBe('sess-authoritative')
      expect(aliased.launch.parentSubagentId).toBe('rec-parent')
      expect(aliased.launch.depth).toBe(2)
      expect(aliased.launch.subagentId).toBe('rec-self')
    } else {
      expect.unreachable('aliased engine_open should parse')
    }
  })

  it('engine_open：launch 形状守卫（engineId/entryPath/cwd/mainSessionId 非空 string、args/envPrefixes 全 string）', () => {
    const base = { v: 1, kind: 'engine_open', id: 1 }
    expect(parseControlInboundFrame(JSON.stringify({ ...base, launch: { ...VALID_LAUNCH, engineId: '' } }))).toBeNull()
    expect(parseControlInboundFrame(JSON.stringify({ ...base, launch: { ...VALID_LAUNCH, entryPath: 42 } }))).toBeNull()
    expect(parseControlInboundFrame(JSON.stringify({ ...base, launch: { ...VALID_LAUNCH, args: ['ok', 1] } }))).toBeNull()
    expect(parseControlInboundFrame(JSON.stringify({ ...base, launch: { ...VALID_LAUNCH, mainSessionId: '' } }))).toBeNull()
    expect(parseControlInboundFrame(JSON.stringify({ ...base, launch: 'not-object' }))).toBeNull()
    expect(parseControlInboundFrame(JSON.stringify({ ...base }))).toBeNull()
  })

  it('engine_frame / engine_close：channelId+line（或 channelId）形状守卫', () => {
    expect(parseControlInboundFrame(JSON.stringify({ v: 1, kind: 'engine_frame', channelId: 'ch-1', line: '{}' })))
      .toEqual({ v: 1, kind: 'engine_frame', channelId: 'ch-1', line: '{}' })
    expect(parseControlInboundFrame(JSON.stringify({ v: 1, kind: 'engine_frame', channelId: '', line: '{}' }))).toBeNull()
    expect(parseControlInboundFrame(JSON.stringify({ v: 1, kind: 'engine_frame', channelId: 'ch-1' }))).toBeNull()
    expect(parseControlInboundFrame(JSON.stringify({ v: 1, kind: 'engine_close', channelId: 'ch-1' })))
      .toEqual({ v: 1, kind: 'engine_close', channelId: 'ch-1' })
    expect(parseControlInboundFrame(JSON.stringify({ v: 1, kind: 'engine_close', channelId: 7 }))).toBeNull()
  })

  it('R→C 方向的 kind 出现在 C→R → null（runtime 不接收自己的应答帧）', () => {
    expect(parseControlInboundFrame(JSON.stringify({ v: 1, kind: 'hello_ok', id: 1 }))).toBeNull()
    expect(parseControlInboundFrame(JSON.stringify({ v: 1, kind: 'engine_closed', channelId: 'ch-1', code: 0, signal: null, reason: 'engine_exit' }))).toBeNull()
  })
})
describe('extractOversizeFrameHead（D8 前 1KB 归因提取）', () => {
  it('完整 JSON 头提取 kind/channelId', () => {
    const head = extractOversizeFrameHead(JSON.stringify({ v: 1, kind: 'engine_frame', channelId: 'ch-9', line: 'x'.repeat(5000) }))
    expect(head.kind).toBe('engine_frame')
    expect(head.channelId).toBe('ch-9')
  })

  it('截断 JSON（line 载荷截断不可解析）仍能按字段名归因 kind/channelId', () => {
    const truncated = JSON.stringify({ v: 1, kind: 'engine_frame', channelId: 'ch-9', line: 'y'.repeat(5000) }).slice(0, 300)
    const head = extractOversizeFrameHead(truncated)
    // envelope 头部字段在截断窗内：正则提取不受 JSON 截断影响（D8 通道归因的关键）
    expect(head.kind).toBe('engine_frame')
    expect(head.channelId).toBe('ch-9')
  })

  it('channelId 在截断窗之外 → 不归因（关整条连接的保守分支）', () => {
    const lateChannel = JSON.stringify({ v: 1, kind: 'engine_frame', line: 'y'.repeat(2000), channelId: 'ch-late' })
    const head = extractOversizeFrameHead(lateChannel.slice(0, 50))
    expect(head.kind).toBe('engine_frame')
    expect(head.channelId).toBeUndefined()
  })
})
describe('byteLengthOf / 常量锚定', () => {
  it('UTF-8 多字节按字节计（CJK 三字节）', () => {
    expect(byteLengthOf('a')).toBe(1)
    expect(byteLengthOf('太')).toBe(3)
    expect(byteLengthOf('太极'.repeat(4))).toBe(24)
  })

  it('词表/版本与 SDK 单源同值（防手写字面量漂移）', () => {
    expect(SUBAGENT_CONTROL_PROTOCOL_VERSION).toBe(1)
    expect(SUBAGENT_CONTROL_FRAME_KINDS.engineOpen).toBe('engine_open')
    expect(SUBAGENT_CONTROL_FRAME_KINDS.helloReject).toBe('hello_reject')
  })
})
});

// ======================================================================
// ← src/__tests__/infra/subagent-control/down-write-once.test.ts
// ======================================================================

type FakeStdin = EventEmitter & {
  destroyed: boolean
  writes: string[]
  write(chunk: string): boolean
}


/** write 回执按 results 序列返回（耗尽后恒 true）；记录每次写入的完整行。 */
function makeFakeStdin(results: boolean[]): FakeStdin {
  const stdin = new EventEmitter() as FakeStdin
  let index = 0
  stdin.destroyed = false
  stdin.writes = []
  stdin.write = (chunk: string): boolean => {
    stdin.writes.push(chunk)
    const result = results[Math.min(index, results.length - 1)] ?? true
    index += 1
    return result
  }
  return stdin
}


function makeQueue(stdin: FakeStdin): {
  queue: ChannelDownQueue
  state: { connectionBytes: number; overflows: number }
} {
  const state = { connectionBytes: 0, overflows: 0 }
  const queue = new ChannelDownQueue({
    channelId: 'ch-test',
    getStdin: () => stdin,
    channelMaxBytes: 1024,
    channelMaxFrames: 16,
    getConnectionBytes: () => state.connectionBytes,
    setConnectionBytes: (bytes) => { state.connectionBytes = bytes },
    connectionMaxBytes: 4096,
    onOverflow: () => { state.overflows += 1 },
  })
  return { queue, state }
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('down-write-once', () => {
describe('down 写路径（R3-N1 每帧恰好投递一次）', () => {
  it('write 返回 true：只写一次，其后 drain 不重写', () => {
    const stdin = makeFakeStdin([true])
    const { queue, state } = makeQueue(stdin)
    queue.push('line-true')
    expect(stdin.writes).toEqual(['line-true\n'])
    // 健康写从未产生背压，drain 事件即使到达也没有可重写的帧
    stdin.emit('drain')
    expect(stdin.writes).toEqual(['line-true\n'])
    expect(state.connectionBytes).toBe(0)
    expect(state.overflows).toBe(0)
  })

  it('write 返回 false：已受理帧不入队；drain 只重写背压期入队帧且各恰好一次', () => {
    // 回执序列：first=false（已受理、不入队）；second=false（入队帧冲刷时再次背压）；
    // third=true（队列清空）
    const stdin = makeFakeStdin([false, false, true])
    const { queue, state } = makeQueue(stdin)

    queue.push('first')
    expect(stdin.writes).toEqual(['first\n'])

    // 背压期：只入队、不写（保持 FIFO，也绝不再写 first）
    queue.push('second')
    queue.push('third')
    expect(stdin.writes).toEqual(['first\n'])
    expect(state.connectionBytes).toBe(Buffer.byteLength('second\n') + Buffer.byteLength('third\n'))
    // 同一背压期只挂一个 drain 监听（旧实现每帧一个 → >10 帧触发 MaxListenersExceededWarning）
    expect(stdin.listenerCount('drain')).toBe(1)

    // 第一次 drain：second 写出（false 已被受理）→ 出队并重新等 drain；third 留队
    stdin.emit('drain')
    expect(stdin.writes).toEqual(['first\n', 'second\n'])
    expect(state.connectionBytes).toBe(Buffer.byteLength('third\n'))
    expect(stdin.listenerCount('drain')).toBe(1)

    // 第二次 drain：third 写出（true）→ 队列清空、聚合计数归零
    stdin.emit('drain')
    expect(stdin.writes).toEqual(['first\n', 'second\n', 'third\n'])
    expect(state.connectionBytes).toBe(0)
    expect(stdin.listenerCount('drain')).toBe(0)
  })

  it('背压期队列越界 → onOverflow 显式失败（不静默丢帧）', () => {
    const stdin = makeFakeStdin([false])
    const { queue, state } = makeQueue(stdin)
    queue.push('x'.repeat(2048)) // 首帧 write=false（已受理，不入队）
    expect(state.connectionBytes).toBe(0)
    queue.push('x'.repeat(2048)) // 入队即超 per-channel 上限
    expect(state.overflows).toBe(1)
    expect(state.connectionBytes).toBe(0)
  })
})
});

// ======================================================================
// ← src/__tests__/infra/subagent-control/engine-launch-env.test.ts
// ======================================================================

/** runtime 进程 env 快照（测试受控基座；注入必剥键证明 deny 链生效）。 */
const RUNTIME_ENV = {
  PATH: '/usr/bin:/bin',
  HOME: '/home/tester',
  TAIJI_RUNTIME_TOKEN: 'leak-me-not',
  TAIJI_AGENT_PACKAGED: '1',
  TERM: 'xterm-256color',
}


const BASE_OPTS = {
  runtimeEnv: RUNTIME_ENV,
  dataDir: '/tmp/dd',
  engineNode: '/usr/local/bin/node',
  electronRunAsNode: true,
  envPrefixes: ['MYENGINE_'],
  processEnv: { MYENGINE_FEATURE: 'on', LEAK_ME: 'no' },
  piAgentDir: '/tmp/dd/agent',
  piExecutable: '/opt/pi/bin/pi-darwin-arm64',
  piDir: '/opt/pi/bin',
  controlSocket: '/tmp/dd/run/subagent-1.sock',
  mainSessionId: 'sess-root-1',
  rawMirror: true,
}


/** L0 清单必需键集（runtime 宿主注入面必须全量在场）。 */
const REQUIRED_L0_KEYS = ENGINE_ENV_L0_INFRA_KEYS

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('down-queue.end() 保序 EOF（engine_close 事件驱动）', () => {
  it('无积压时立即 end stdin 一次（幂等）', () => {
    const calls: string[] = []
    const stdin: DownStdin = {
      destroyed: false,
      write: () => true,
      once: () => undefined,
      end: () => { calls.push('end') },
    }
    const q = new ChannelDownQueue({
      channelId: 'ch-eof',
      getStdin: () => stdin,
      channelMaxBytes: 1024 * 1024,
      channelMaxFrames: 100,
      getConnectionBytes: () => 0,
      setConnectionBytes: () => undefined,
      connectionMaxBytes: 1024 * 1024,
      onOverflow: () => undefined,
    })
    q.end()
    q.end()
    expect(calls).toEqual(['end'])
  })

  it('背压积压时先 flush 完全部排队帧再 end（不丢尾帧、不重写）', () => {
    const written: string[] = []
    let ended = 0
    let drainCb: (() => void) | undefined
    const stdin: DownStdin = {
      destroyed: false,
      write: (chunk: string) => {
        written.push(chunk)
        return written.length !== 1 // 首帧 write=false 制造背压，后续 true
      },
      once: (_ev: 'drain', cb: () => void) => { drainCb = cb },
      end: () => { ended += 1 },
    }
    const q = new ChannelDownQueue({
      channelId: 'ch-bp-eof',
      getStdin: () => stdin,
      channelMaxBytes: 1024 * 1024,
      channelMaxFrames: 100,
      getConnectionBytes: () => 0,
      setConnectionBytes: () => undefined,
      connectionMaxBytes: 1024 * 1024,
      onOverflow: () => undefined,
    })
    q.push('f1')
    q.push('f2')
    q.push('f3')
    q.end()
    expect(ended).toBe(0) // 队列未排空，尚未发 EOF
    expect(written).toEqual(['f1\n']) // 首帧已受理不重写
    drainCb?.()
    expect(written).toEqual(['f1\n', 'f2\n', 'f3\n'])
    expect(ended).toBe(1)
  })
})

describe('engine-launch-env', () => {
describe('buildEngineLaunchEnv 键集合（锚定 u-foundation 冻结清单）', () => {
  const env = buildEngineLaunchEnv(BASE_OPTS)

  it('L0 基础设施键全部在场', () => {
    for (const key of REQUIRED_L0_KEYS) {
      expect(env[key], `L0 key ${key} must be present`).toBeTruthy()
    }
  })

  it('piExecutable 缺省 → 锚定键不注入（引擎侧落 PATH 兜底分支，行为不变）', () => {
    const { piExecutable: _omitted, ...without } = BASE_OPTS
    const env = buildEngineLaunchEnv(without)
    expect(env.TAIJI_AGENT_PI_EXECUTABLE).toBeUndefined()
  })

  it('piExecutable 注入 → 锚定键透传完整路径（findPiExecutable 产物原样）', () => {
    expect(env.TAIJI_AGENT_PI_EXECUTABLE).toBe('/opt/pi/bin/pi-darwin-arm64')
  })

  it('deny 清单键全不在场（runtime env 注入的 TOKEN/PACKAGED 被剥）', () => {
    for (const key of ENGINE_ENV_DENY_LIST) {
      expect(env[key], `deny key ${key} must be absent`).toBeUndefined()
    }
  })

  it('L2 manifest 放行：声明前缀进、未声明前缀不出', () => {
    expect(env.MYENGINE_FEATURE).toBe('on')
    expect(env.LEAK_ME).toBeUndefined()
  })

  it('runtime 宿主补齐键：PI_CODING_AGENT_DIR / PATH 前缀 / raw mirror', () => {
    expect(env.PI_CODING_AGENT_DIR).toBe('/tmp/dd/agent')
    expect(env.PATH?.startsWith('/opt/pi/bin:')).toBe(true)
    expect(env.TAIJI_ENGINE_RAW_MIRROR).toBe('1')
  })

  it('rawMirror=false / control 缺席 → 对应键显式删除（不残留基座旧值）', () => {
    const off = buildEngineLaunchEnv({ ...BASE_OPTS, rawMirror: false, controlSocket: undefined, mainSessionId: undefined })
    expect(off.TAIJI_ENGINE_RAW_MIRROR).toBeUndefined()
    expect(off[CONTROL_ENV_SOCKET]).toBeUndefined()
    expect(off[CONTROL_ENV_MAIN_SESSION_ID]).toBeUndefined()
  })

  it('纯函数：不 mutate 入参基座（runtimeEnv 快照零副作用）', () => {
    const snapshot = { ...RUNTIME_ENV }
    buildEngineLaunchEnv(BASE_OPTS)
    expect(RUNTIME_ENV).toEqual(snapshot)
  })
})
describe('local vs runtime launch env 等价（D4 env 形状测试，验收 ⑤）', () => {
  /**
   * 两侧归一到「task pi env」（引擎出站 = SDK buildOutboundChildEnv，deny 剥除后
   * pass-all 基座）再比较关键键——设计等价语义的锚点是 task pi 链，不是引擎 env 本体。
   * local 侧 = 扩展宿主（主 pi）ambient 携带 control 两键 + PI_CODING_AGENT_DIR + pi
   * 目录 PATH（taiji 托管形态的主 pi env），经 buildEngineChildEnv（local transport
   * 既有路径）；runtime 侧 = buildEngineLaunchEnv（本单元）。
   */
  const HOST_ENV_LOCAL = {
    ...RUNTIME_ENV,
    [CONTROL_ENV_SOCKET]: '/tmp/dd/run/subagent-1.sock',
    [CONTROL_ENV_MAIN_SESSION_ID]: 'sess-root-1',
    PI_CODING_AGENT_DIR: '/tmp/dd/agent',
    PATH: '/opt/pi/bin:/usr/bin:/bin',
    // 刻意不含 TAIJI_ENGINE_RAW_MIRROR：该键是 runtime 宿主宣告（D4 矩阵 engine 行），
    // local 形态无此键——见下方差集有界断言的注释。
  }

  const localTaskEnv = buildOutboundChildEnv({
    parentEnv: buildEngineChildEnv(HOST_ENV_LOCAL, {
      dataDir: BASE_OPTS.dataDir,
      engineNode: BASE_OPTS.engineNode,
      electronRunAsNode: BASE_OPTS.electronRunAsNode,
      envPrefixes: BASE_OPTS.envPrefixes,
      processEnv: BASE_OPTS.processEnv,
    }),
  })

  const runtimeTaskEnv = buildOutboundChildEnv({
    parentEnv: buildEngineLaunchEnv(BASE_OPTS),
  })

  /** 关键键锚单（impl-plan 验收 ⑤「关键键一致」；socket/root 为链路身份键，值同源相等）。 */
  const ANCHOR_KEYS = [
    'TAIJI_AGENT_DATA_DIR',
    'TAIJI_AGENT_ENGINE_NODE',
    'ELECTRON_RUN_AS_NODE',
    'TAIJI_AGENT_SUBAGENT',
    'PI_CODING_AGENT_DIR',
    CONTROL_ENV_SOCKET,
    CONTROL_ENV_MAIN_SESSION_ID,
  ]

  it('关键键双侧在场且值一致', () => {
    for (const key of ANCHOR_KEYS) {
      expect(localTaskEnv[key], `local task env missing ${key}`).toBeTruthy()
      expect(runtimeTaskEnv[key], `runtime task env missing ${key}`).toBeTruthy()
      expect(runtimeTaskEnv[key], `value mismatch on ${key}`).toBe(localTaskEnv[key])
    }
  })

  it('PATH 双侧可达 pi 目录（值形态等价：pi 目录前缀都在）', () => {
    expect(localTaskEnv.PATH?.includes('/opt/pi/bin')).toBe(true)
    expect(runtimeTaskEnv.PATH?.includes('/opt/pi/bin')).toBe(true)
  })

  it('deny 键双侧皆无（task pi 出站基座不泄漏 TOKEN/PACKAGED）', () => {
    for (const key of ENGINE_ENV_DENY_LIST) {
      expect(localTaskEnv[key]).toBeUndefined()
      expect(runtimeTaskEnv[key]).toBeUndefined()
    }
  })

  it('键集合差集有界：runtime 侧相对 local 的新增键 = raw mirror + pi 锚定路径（raw mirror = runtime 宿主向引擎进程宣告 fd3 通道；pi 锚定 = runtime 分支 3 的 PATH 兜底被用户全局同名 pi 劫持的治本锚——2026-12-07 undici 事故。local 形态天然锚定：主 pi 进程 execPath 即 pi binary，pi-invocation 分支 ② 自引用命中，不依赖该键。task pi 侧的剥除归引擎出站构建器，不在本函数职责内）', () => {
    const localKeys = new Set(Object.keys(localTaskEnv))
    const runtimeOnly = Object.keys(runtimeTaskEnv).filter((k) => !localKeys.has(k))
    expect(new Set(runtimeOnly)).toEqual(new Set(['TAIJI_ENGINE_RAW_MIRROR', 'TAIJI_AGENT_PI_EXECUTABLE']))
  })
})
});

// ======================================================================
// ← src/__tests__/infra/subagent-control/logging-branch-coverage.test.ts
// ======================================================================

function makeDownQueue(stdin: DownStdin | null): ChannelDownQueue {
  return new ChannelDownQueue({
    channelId: 'ch-logcov',
    getStdin: () => stdin,
    channelMaxBytes: 1024,
    channelMaxFrames: 16,
    getConnectionBytes: () => 0,
    setConnectionBytes: () => {},
    connectionMaxBytes: 4096,
    onOverflow: () => {},
  })
}


/** 孤儿 pid 文件的登记形状（spawn 后原子写；owner 死 + 引擎 pid 活 + start 晚于登记）。 */
function writeReusedPidFile(pidFile: string, enginePid: number): void {
  writeFileSync(pidFile, JSON.stringify({
    pid: enginePid,
    spawnedAt: Date.now(), // 登记 = 现在；注入的 start = 2h 后 → start 晚于登记 = 已复用
    runtimePid: 999_999_999, // owner 死（不可能的 pid）
    instanceId: '999999999',
    hostKind: 'runtime-sidecar',
  }))
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('logging-branch-coverage', () => {
afterEach(async () => {
  vi.restoreAllMocks()
  await cleanupTestServers()
  resetFakeEngines()
})
describe('down-queue 降级分支', () => {
  it('stdin 不可用（null）：push 静默丢帧不抛错', () => {
    const queue = makeDownQueue(null)
    expect(() => queue.push('frame-1')).not.toThrow()
  })

  it('stdin.write 抛错（EPIPE 族）：push 吞错降级不外抛', () => {
    const throwingStdin: DownStdin = {
      destroyed: false,
      write: () => {
        throw new Error('EPIPE: broken pipe')
      },
      once: () => undefined,
    }
    const queue = makeDownQueue(throwingStdin)
    expect(() => queue.push('frame-1')).not.toThrow()
  })
})
describe('sweep 降级分支', () => {
  it('stale socket 删除失败（socket 名被目录占位）：保留不阻塞、不抛错', async () => {
    const dataDir = await makeRegisteredTmpDir('ctl-sweepfail-')
    const runDir = getControlRunDir(dataDir)
    mkdirSync(runDir, { recursive: true })
    const blockedPath = join(runDir, 'subagent-77777.sock')
    mkdirSync(blockedPath) // 目录占 socket 名 → unlinkSync 必失败（EISDIR/EPERM）

    await expect(sweepStaleControlSockets(dataDir, '')).resolves.toBeUndefined()
    expect(existsSync(blockedPath)).toBe(true) // best-effort：单项失败保留待下次扫
  })

  it('pid 文件 instanceId 与 runtimePid 不一致 → 判活告警并保守跳过', async () => {
    const dataDir = await makeRegisteredTmpDir('ctl-mirror-id-')
    const enginesDir = getControlEnginesDir(dataDir)
    mkdirSync(enginesDir, { recursive: true })
    const pidFile = join(enginesDir, 'sess-m-fake-m-ch-m.pid')
    writeFileSync(pidFile, JSON.stringify({
      pid: process.pid, // owner = 本测试进程（活）
      spawnedAt: Date.now(),
      runtimePid: process.pid,
      instanceId: 'not-my-instance-id', // 与 String(runtimePid) 不匹配
      hostKind: 'runtime-sidecar',
    }))

    await sweepOrphanEnginePids(dataDir)
    expect(existsSync(pidFile)).toBe(true) // owner 活 → 跳过（身份不可核实只告警）
  })

  it('pid 复用（start 晚于登记）→ 不杀只删', async () => {
    const dataDir = await makeRegisteredTmpDir('ctl-reuse-')
    const enginesDir = getControlEnginesDir(dataDir)
    mkdirSync(enginesDir, { recursive: true })
    const pidFile = join(enginesDir, 'sess-r-fake-r-ch-r.pid')
    // 合成 pid：判活/杀链/start time 全部经 deps 注入，无需真进程（真实探活由
    // control-server 的门控用例与 sweep.test.ts 承担）
    const enginePid = 999_000_001
    writeReusedPidFile(pidFile, enginePid)

    const killSpy = vi.fn()
    await sweepOrphanEnginePids(dataDir, {
      // 只让引擎 pid 判活（owner runtime 的 999_999_999 必须判死才会进入收割判定）
      isPidAlive: (pid) => pid === enginePid,
      killProcessTree: killSpy,
      getProcessStartTimeSec: () => Math.floor(Date.now() / 1000) + 7200, // start 晚于登记 = 已复用
    })

    expect(killSpy).not.toHaveBeenCalled() // 复用判定 → 不杀（宁不杀勿误杀）
    expect(existsSync(pidFile)).toBe(false) // 只删记录
  })

  it('pid 文件删除失败（目录只读）→ 降级保留，不抛错', async () => {
    const dataDir = await makeRegisteredTmpDir('ctl-reuse-ro-')
    const enginesDir = getControlEnginesDir(dataDir)
    mkdirSync(enginesDir, { recursive: true })
    const pidFile = join(enginesDir, 'sess-r-fake-r-ch-r.pid')
    writeReusedPidFile(pidFile, 999_000_002)
    chmodSync(enginesDir, 0o555) // 只读 → removeQuietly 的 unlink 必失败（叠加第二个降级点）
    try {
      const killSpy = vi.fn()
      await expect(sweepOrphanEnginePids(dataDir, {
        isPidAlive: (pid) => pid === 999_000_002,
        killProcessTree: killSpy,
        getProcessStartTimeSec: () => Math.floor(Date.now() / 1000) + 7200,
      })).resolves.toBeUndefined()
      expect(killSpy).not.toHaveBeenCalled() // 复用判定仍不杀
      expect(existsSync(pidFile)).toBe(true) // 删除失败 → 保留（warn 留痕）
    } finally {
      chmodSync(enginesDir, 0o755)
    }
  })
})
describe('control-server 降级分支', () => {
  it('spawn ENOENT（resolveLaunch 注入不可执行 command）→ engine process error → engine_closed(127)', async () => {
    const { agent } = await connectAgent({
      resolveLaunch: async () => ({
        command: '/nonexistent/pi-runner-for-test',
        args: ['--flag'],
        env: { PATH: process.env.PATH ?? '' },
        electronRunAsNode: false,
      }),
    })
    // spawn error 路径没有 engine_opened/engine_open_failed 回执——open 永远等不到应答，
    // 只挂 catch 防 unhandled rejection，终态断言走 engine_closed 帧（桩按 Node 同款
    // 异步 error + 无 pid 形态送达）
    void agent.open(launchSpec(), 'open-spawn-err').catch(() => {})
    const closed = await agent.waitForFrame(
      (f) => f.kind === SUBAGENT_CONTROL_FRAME_KINDS.engineClosed,
      'engine_closed(spawn error)',
    )
    // SPAWN_FAILURE_EXIT_CODE（127，command not found 惯例）
    expect(closed.code).toBe(127)
    expect(closed.reason).toBe(SUBAGENT_CONTROL_CLOSED_REASONS.engineExit)
  })

  it('hello 后畸形帧：丢弃并保持连接可用', async () => {
    const { agent } = await connectAgent()
    await agent.waitFor((f) => f.kind === SUBAGENT_CONTROL_FRAME_KINDS.helloOk, 'hello_ok')
    agent.sendRaw('not-json {{{') // 解析失败 → 丢弃、连接保持

    // 连接仍可用：合法 open 照常走通
    const { channelId } = expectOpened(await agent.open(launchSpec({ args: ['--hang'] }), 'open-after-bad'))
    expect(channelId).toBeTruthy()
  })

  it('destroy 时 socket 文件被目录占位：unlink 失败降级，关停不阻断', async () => {
    const { server } = await setupServer_z2()
    const socketPath = server.listeningSocketPath
    rmSync(socketPath)
    mkdirSync(socketPath) // 目录占位 → unlinkSync 必失败

    await expect(server.destroy()).resolves.toBeUndefined()
    expect(existsSync(socketPath)).toBe(true)
    // maxRetries+retryDelay（教训 d9ad39cb8）：teardown 递归删除与在途异步写竞争防瞬态失败
    rmSync(socketPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('引擎目录只读：pid 文件写失败降级，open 照常成功', async () => {
    const { agent, dataDir } = await connectAgent()
    const enginesDir = getControlEnginesDir(dataDir)
    mkdirSync(enginesDir, { recursive: true })
    chmodSync(enginesDir, 0o555)
    try {
      const { channelId } = expectOpened(await agent.open(launchSpec({ args: ['--hang'] }), 'open-pidfail'))
      expect(channelId).toBeTruthy() // pid 文件写失败不阻塞（退出走清理）
    } finally {
      chmodSync(enginesDir, 0o755)
    }
  })

  it('引擎目录只读 + 引擎退出：pid 文件清理失败降级，closed 照常送达', async () => {
    const { agent, dataDir } = await connectAgent()
    const { channelId } = expectOpened(
      await agent.open(launchSpec({ args: ['--exit-on', 'bye', '--exit-code', '7'] }), 'open-cleanup'),
    )
    const enginesDir = getControlEnginesDir(dataDir)
    chmodSync(enginesDir, 0o555)
    const closed = await byeAndExpectClosed(agent, channelId, 7)
    expect(closed.reason).toBe(SUBAGENT_CONTROL_CLOSED_REASONS.engineExit)
    chmodSync(enginesDir, 0o755) // 恢复写权限：降级残留的 pid 文件随 tmp 清理
  })
})
});

// ======================================================================
// ← src/__tests__/infra/subagent-control/mirror-integration.test.ts
// ======================================================================
const ROOT_SID = 'sess-root-1'

const RECORD_ID = 'rec-integration-mirror'


const tmpDirs: string[] = []

const servers: SubagentControlServer[] = []


async function setupServer_mirror(overrides: Record<string, unknown> = {}): Promise<SubagentControlServer> {
  const dataDir = await makeTmpDir()
  tmpDirs.push(dataDir)
  const server = makeServer(dataDir, { ...overrides })
  servers.push(server)
  await server.init()
  return server
}


/** 一条镜像 wire 帧（引擎侧 raw-mirror writer 的对偶形状）。 */
function mirrorFrame(subagentId: string, seq: number, line: string): Record<string, unknown> {
  return { v: 1, subagentId, seq, b64: Buffer.from(line, 'utf8').toString('base64') }
}


/** fixture 的两帧剧本：message_start + text_delta（保持 assistant 流 in-flight）。 */
function fixtureFrames(subagentId: string, gap: boolean): Array<Record<string, unknown>> {
  return [
    mirrorFrame(subagentId, 0, JSON.stringify({ type: 'message_start', message: { role: 'assistant', content: [], timestamp: 1 } })),
    mirrorFrame(subagentId, gap ? 2 : 1, JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '镜像内容' } })),
  ]
}


/**
 * 打开一个镜像引擎通道并按剧本驱动 fd3 帧。
 *
 * spawn 发生在 resolveLaunch 之后（异步链），故先等桩就位再发帧——镜帧到达后
 * `getStreamStateByRecord` 的 found/degraded 就是确定性完成信号。
 */
async function openMirrorChannel(
  agent: TestAgent,
  frames: Array<Record<string, unknown>>,
  openId: string,
): Promise<{ channelId: string; engine: FakeEngineChild }> {
  const { channelId } = expectOpened(await agent.open(launchSpec({ engineId: 'fake-engine', args: [] }), openId))
  await waitFor(() => fakeEngineReady(), 'engine stub spawned')
  const engine = lastFakeEngine()
  for (const frame of frames) engine.emitMirrorLine(frame)
  return { channelId, engine }
}


/** 桩是否已创建（open 与 spawn 之间有 resolveLaunch 异步链）。 */
function fakeEngineReady(): boolean {
  try {
    lastFakeEngine()
    return true
  } catch {
    return false
  }
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('mirror-integration', () => {
afterEach(async () => {
  for (const server of servers.splice(0)) {
    await server.destroy()
  }
  await Promise.all(tmpDirs.splice(0).map((d) => rmTmpDir(d)))
  resetFakeEngines()
})
describe('control server × fd3 raw mirror（进程内桩）', () => {
  it('镜帧到达 → tee 帧发布 + getStreamStateByRecord 可查；engine_close → 子代理释放', async () => {
    const published: Array<{ sid: string; msg: ServerMessage }> = []
    const server = await setupServer_mirror({ publish: (sid: string, msg: ServerMessage) => published.push({ sid, msg }) })

    const agent = new TestAgent(server.listeningSocketPath)
    await agent.opened
    agent.hello()
    const { channelId, engine } = await openMirrorChannel(agent, fixtureFrames(RECORD_ID, false), 'mirror-open')

    // 状态查询：message_start + text_delta（in-flight）
    await waitFor(
      () => server.getStreamStateByRecord(ROOT_SID, RECORD_ID)?.found === true,
      'mirror stream state found',
    )
    expect(server.getStreamStateByRecord(ROOT_SID, RECORD_ID)).toMatchObject({
      found: true,
      msgSeq: 1,
      lastDeltaSeq: 0,
      lines: ['镜像内容'],
    })
    // live WS 帧（chunk）经 publish 出口到达；跨 session 查询不命中
    expect(published.some((p) => p.msg.type === 'subagent.stream_chunk' && p.sid === ROOT_SID)).toBe(true)
    expect(server.getStreamStateByRecord('sess-other', RECORD_ID)).toBeUndefined()

    // 通道关闭：引擎准出 → engine_closed → 镜像子代理释放（查询 undefined）
    engine.exitWith(0)
    await agent.waitForFrame((f) => f.kind === 'engine_closed', 'engine_closed')
    await waitFor(
      () => server.getStreamStateByRecord(ROOT_SID, RECORD_ID) === undefined,
      'mirror record released on channel close',
    )
    expect(server.getChannelForTest(channelId)).toBeUndefined()
    agent.destroy()
  })

  it('seq 空洞（写侧丢弃）→ resync 帧发布且不降级；不中断该连接其它通道', async () => {
    const published: Array<{ sid: string; msg: ServerMessage }> = []
    const server = await setupServer_mirror({ publish: (sid: string, msg: ServerMessage) => published.push({ sid, msg }) })

    const agent = new TestAgent(server.listeningSocketPath)
    await agent.opened
    agent.hello()

    // 通道 A：gap 剧本（seq 0/2）→ resync 帧（空洞经客户端补读收敛，不再降级）
    const a = await openMirrorChannel(agent, fixtureFrames(RECORD_ID, true), 'gap-open')
    await waitFor(
      () => published.some((p) => p.msg.type === 'session.subagentStreamResync' && p.sid === ROOT_SID),
      'gap record resync frame',
    )
    expect(server.getStreamStateByRecord(ROOT_SID, RECORD_ID)).toMatchObject({ found: false })
    expect(published.some((p) => p.msg.type === 'session.subagentStreamDegraded')).toBe(false)
    // 空洞帧未进 live 发布面（resyncing 态跳过 delta；唯一新增帧 = resync）
    expect(published.some((p) => p.msg.type === 'subagent.stream_chunk')).toBe(false)

    // 通道 B：正常剧本（同连接，另一子代理）不受通道 A 降级影响
    const b = await openMirrorChannel(agent, fixtureFrames('rec-integration-mirror-b', false), 'ok-open')
    await waitFor(
      () => server.getStreamStateByRecord(ROOT_SID, 'rec-integration-mirror-b')?.found === true,
      'channel B stream state',
    )
    expect(server.getStreamStateByRecord(ROOT_SID, 'rec-integration-mirror-b')).toMatchObject({ found: true })
    expect(published.some((p) => p.msg.type === 'subagent.stream_chunk')).toBe(true)

    // 收尾：两通道各自准出（engine_close grace 有界）
    for (const channel of [a, b]) {
      channel.engine.exitWith(0)
      agent.send({ v: 1, kind: 'engine_close', channelId: channel.channelId })
    }
    await agent.waitForFrame((f) => f.kind === 'engine_closed', 'engine_closed')
    agent.destroy()
  })
})
});

// ======================================================================
// ← src/__tests__/infra/subagent-control/real-engine-integration.test.ts

})

// ════════════════════════════════════════════════════════════════════
// ← src/__tests__/infra/subagent-control/sweep.test.ts
// ════════════════════════════════════════════════════════════════════
describe('sweep', () => {
beforeEach(() => { probePlan.enabled = true })
afterEach(() => { probePlan.enabled = false })
const tmpDirs: string[] = []
const cleanupJobs: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const job of cleanupJobs.splice(0)) {
    await job()
  }
  await Promise.all(tmpDirs.splice(0).map((d) => rmTmpDir(d)))
})

describe('stale socket 清理（D7：扫 subagent-*.sock 全族）', () => {
  it('死文件（探活报错）删除；活文件（有监听者）保留；自身 socket 路径不探不删', async () => {
    const dataDir = await makeTmpDir('ctl-sweep-')
    tmpDirs.push(dataDir)
    const runDir = getControlRunDir(dataDir)
    mkdirSync(runDir, { recursive: true })

    const deadPath = join(runDir, 'subagent-88888.sock')
    const livePath = join(runDir, 'subagent-99999.sock')
    const selfPath = getControlSocketPath(dataDir) // 本实例即将 listen 的路径（不探不删）
    for (const p of [deadPath, livePath, selfPath]) writeFileSync(p, '')
    probePlan.alive.clear()
    probePlan.probed.length = 0
    probePlan.alive.add(livePath)

    await sweepStaleControlSockets(dataDir, selfPath)

    expect(existsSync(deadPath)).toBe(false) // 探活报错 → 死文件 → unlink
    expect(existsSync(livePath)).toBe(true) // 有监听者 → 保留（另一活实例在听，不动它）
    expect(existsSync(selfPath)).toBe(true) // 自身路径不探不删
    expect([...probePlan.probed].sort()).toEqual([deadPath, livePath].sort())
  })

  it('server init 触发同款清理：init 前放置的死残留被删，server 正常 listen', async () => {
    const dataDir = await makeTmpDir('ctl-sweep2-')
    tmpDirs.push(dataDir)
    const runDir = getControlRunDir(dataDir)
    mkdirSync(runDir, { recursive: true })
    const deadPath = join(runDir, 'subagent-77777.sock')
    writeFileSync(deadPath, '')
    probePlan.alive.clear()
    probePlan.probed.length = 0

    const server = makeServer(dataDir)
    cleanupJobs.push(() => server.destroy())
    await server.init()

    expect(existsSync(deadPath)).toBe(false)
    expect(existsSync(getControlSocketPath(dataDir))).toBe(true)
    // init 的清理只动跨代残留：本实例自身路径（skipPath）不被 sweep 探活（listen 前
    // 定向探活是另一条链，见 probeListenPathBeforeBind 用例）
    expect(probePlan.probed).not.toContain(getControlSocketPath(dataDir))
  })

  it('旧 relay socket 残片族（relay-*.sock）同款探活：死删活留（S-13）', async () => {
    const dataDir = await makeTmpDir('ctl-sweep-relay-')
    tmpDirs.push(dataDir)
    const runDir = getControlRunDir(dataDir)
    mkdirSync(runDir, { recursive: true })
    const deadRelay = join(runDir, 'relay-12345.sock')
    const liveRelay = join(runDir, 'relay-67890.sock')
    for (const p of [deadRelay, liveRelay]) writeFileSync(p, '')
    probePlan.alive.clear()
    probePlan.alive.add(liveRelay)

    await sweepStaleControlSockets(dataDir, getControlSocketPath(dataDir))

    expect(existsSync(deadRelay)).toBe(false) // 死残片 → unlink
    expect(existsSync(liveRelay)).toBe(true) // 有监听者 → 保留（不动他人）
  })
})

describe('listen 前定向探活（S-9：崩溃残片 + pid 复用 → EADDRINUSE 致命的窗口封堵）', () => {
  it('路径不存在 → no-op；死残片 → unlink；活占用 → 抛致命冲突', async () => {
    const dataDir = await makeTmpDir('ctl-probe-')
    tmpDirs.push(dataDir)
    const runDir = getControlRunDir(dataDir)
    mkdirSync(runDir, { recursive: true })
    const absentPath = join(runDir, 'subagent-1.sock')
    const deadPath = join(runDir, 'subagent-2.sock')
    const livePath = join(runDir, 'subagent-3.sock')
    writeFileSync(deadPath, '')
    writeFileSync(livePath, '')
    probePlan.alive.clear()
    probePlan.alive.add(livePath)

    await expect(probeListenPathBeforeBind(absentPath)).resolves.toBeUndefined() // 不存在 → 直接 bind
    expect(probePlan.probed).not.toContain(absentPath) // 未产生探活连接

    await probeListenPathBeforeBind(deadPath) // 死残片 → 清理后 bind
    expect(existsSync(deadPath)).toBe(false)

    await expect(probeListenPathBeforeBind(livePath)).rejects.toThrow(/occupied by a live listener/) // 活占用 → 致命冲突
    expect(existsSync(livePath)).toBe(true) // 冲突形态不删文件（占着路径的活实例不动）
  })

  it('server init 承接：本实例路径上的前代死残片被清，listen 正常（pid 复用窗口）', async () => {
    const dataDir = await makeTmpDir('ctl-probe-init-')
    tmpDirs.push(dataDir)
    const runDir = getControlRunDir(dataDir)
    mkdirSync(runDir, { recursive: true })
    // 模拟 pid 复用：本进程 pid 命名的 socket 路径上已有前代崩溃残片（死文件）
    const selfPath = getControlSocketPath(dataDir)
    writeFileSync(selfPath, '')
    probePlan.alive.clear()
    probePlan.probed.length = 0

    const server = makeServer(dataDir)
    cleanupJobs.push(() => server.destroy())
    await server.init() // sweep skipPath 不动它；listen 前定向探活判死 → 清理 → bind 成功

    expect(existsSync(selfPath)).toBe(true) // 现在的文件是本次 listen 建立的
    expect(probePlan.probed).toContain(selfPath) // 定向探活确实探过本实例路径
    expect(probePlan.alive.has(selfPath)).toBe(false) // 残片按死文件判（探活连不通）
  })
})

describe('孤儿引擎 pid 收割（owner runtime 死 → 立即组杀）', () => {
  it('owner 死 + 引擎活 → 组杀 + 删档；owner 活 → 跳过；引擎已死 → 删档不杀', async () => {
    // 确定性同步化（2026-10-22 测试整治，docs/TEST-STRATEGY.md「新写测试判据」节 1.2 节）：
    // 原形态 spawn 两个真实长驻 node 进程 + 真实探活 + waitFor 真实杀灭，杀链确认依赖
    // 真实进程状态翻转（无完成信号可等，负载下窗口被拉长）。改全桩化——探活按 pid 区分、
    // kill 桩翻转存活态（= 杀灭成功）、start time 固定同秒（身份判定通过）、确认窗 0
    // （kill 后立即复核），三个裁决分支纯同步可断言。真实组杀端到端由下方 CI-only 冒烟承接。
    const dataDir = await makeTmpDir('ctl-pid-')
    tmpDirs.push(dataDir)
    const enginesDir = getControlEnginesDir(dataDir)
    mkdirSync(enginesDir, { recursive: true })

    const deadOwnerPid = 999_999_999
    const orphanEnginePid = 424_242
    const guardedEnginePid = 424_243
    const deadEnginePid = 999_999_998
    const spawnedAt = 1_000_000 // epoch ms；秒值 1000，与下方 start time 桩同秒

    // ① 孤儿：owner runtimePid 死，引擎活
    writeFileSync(join(enginesDir, 'sess-1-fake-1-ch-1.pid'), JSON.stringify({
      pid: orphanEnginePid,
      spawnedAt,
      runtimePid: deadOwnerPid,
      instanceId: '999999999',
      hostKind: 'runtime-sidecar',
    }))
    // ② owner 活着（本测试进程）：另一活实例在管，跳过
    writeFileSync(join(enginesDir, 'sess-1-fake-2-ch-2.pid'), JSON.stringify({
      pid: guardedEnginePid,
      spawnedAt,
      runtimePid: process.pid,
      instanceId: String(process.pid),
      hostKind: 'runtime-sidecar',
    }))
    // ③ 引擎已死：只删档不杀
    writeFileSync(join(enginesDir, 'sess-1-fake-3-ch-3.pid'), JSON.stringify({
      pid: deadEnginePid,
      spawnedAt,
      runtimePid: deadOwnerPid,
    }))

    const alivePids = new Set<number>([orphanEnginePid, guardedEnginePid, process.pid])
    const killedPids: number[] = []
    await sweepOrphanEnginePids(dataDir, {
      isPidAlive: (pid) => alivePids.has(pid) && !killedPids.includes(pid),
      getProcessStartTimeSec: () => 1_000,
      killProcessTree: (pid) => {
        killedPids.push(pid)
      },
    })

    expect(killedPids).toEqual([orphanEnginePid]) // 只组杀 owner 已死的活引擎
    expect(existsSync(join(enginesDir, 'sess-1-fake-1-ch-1.pid'))).toBe(false) // 杀灭 → 删档
    expect(existsSync(join(enginesDir, 'sess-1-fake-2-ch-2.pid'))).toBe(true) // owner 活 → 保留
    expect(existsSync(join(enginesDir, 'sess-1-fake-3-ch-3.pid'))).toBe(false) // 引擎已死 → 删档
  })
})

describe('owner 判活加固（条目 65：pid + start time 二元组防 pid 复用误判）', () => {
  it('owner 死 + runtimePid 被复用（start time 不匹配）→ 不再误判 owner 活着，登记照常收割', async () => {
    const dataDir = await makeTmpDir('ctl-pid-owner-reuse-')
    tmpDirs.push(dataDir)
    const enginesDir = getControlEnginesDir(dataDir)
    mkdirSync(enginesDir, { recursive: true })

    const reusedOwnerPid = 424_260
    const orphanEnginePid = 424_261
    const pidFile = join(enginesDir, 'sess-1-fake-r-ch-1.pid')
    writeFileSync(pidFile, JSON.stringify({
      pid: orphanEnginePid,
      spawnedAt: 1_000_000, // 秒值 1000：引擎身份判定（start 桩同秒）通过
      runtimePid: reusedOwnerPid,
      runtimePidStartSec: 1_000, // 登记时原 owner 的 start time
      instanceId: String(reusedOwnerPid),
      hostKind: 'runtime-sidecar',
    }))

    const killedPids: number[] = []
    await sweepOrphanEnginePids(dataDir, {
      // owner pid 存活（被无关进程复用）+ 引擎存活；kill 桩翻转存活态（杀灭成功）
      isPidAlive: (pid) => (pid === reusedOwnerPid || pid === orphanEnginePid) && !killedPids.includes(pid),
      // owner 实际 start time 晚于登记值 = pid 复用；引擎 start 同登记秒 = 身份核实
      getProcessStartTimeSec: (pid) => (pid === reusedOwnerPid ? 2_000 : 1_000),
      killProcessTree: (pid) => {
        killedPids.push(pid)
      },
    })

    expect(killedPids).toEqual([orphanEnginePid]) // 误判消除：owner 判死 → 收割孤儿引擎
    expect(existsSync(pidFile)).toBe(false) // 杀灭确认 → 删档
  })

  it('owner 存活 + start time 匹配（新格式登记）→ 不误清（回归）', async () => {
    const dataDir = await makeTmpDir('ctl-pid-owner-live-')
    tmpDirs.push(dataDir)
    const enginesDir = getControlEnginesDir(dataDir)
    mkdirSync(enginesDir, { recursive: true })

    const liveOwnerPid = 424_262
    const enginePid = 424_263
    const pidFile = join(enginesDir, 'sess-1-fake-l-ch-2.pid')
    writeFileSync(pidFile, JSON.stringify({
      pid: enginePid,
      spawnedAt: 1_000_000,
      runtimePid: liveOwnerPid,
      runtimePidStartSec: 1_000,
      instanceId: String(liveOwnerPid),
      hostKind: 'runtime-sidecar',
    }))

    const kill = vi.fn()
    await sweepOrphanEnginePids(dataDir, {
      isPidAlive: (pid) => pid === liveOwnerPid || pid === enginePid,
      getProcessStartTimeSec: () => 1_000, // 与登记值一致 = 同一进程
      killProcessTree: kill,
    })

    expect(kill).not.toHaveBeenCalled() // owner 活 → 不碰（另一活实例在管）
    expect(existsSync(pidFile)).toBe(true) // 登记不被误清
  })

  it('登记有 start time 但 sweep 侧取不到（Windows/ps 不可用）→ 保守判活跳过', async () => {
    const dataDir = await makeTmpDir('ctl-pid-owner-nostart-')
    tmpDirs.push(dataDir)
    const enginesDir = getControlEnginesDir(dataDir)
    mkdirSync(enginesDir, { recursive: true })

    const ownerPid = 424_264
    const enginePid = 424_265
    const pidFile = join(enginesDir, 'sess-1-fake-n-ch-3.pid')
    writeFileSync(pidFile, JSON.stringify({
      pid: enginePid,
      spawnedAt: 1_000_000,
      runtimePid: ownerPid,
      runtimePidStartSec: 1_000,
      instanceId: String(ownerPid),
      hostKind: 'runtime-sidecar',
    }))

    const kill = vi.fn()
    await sweepOrphanEnginePids(dataDir, {
      isPidAlive: (pid) => pid === ownerPid || pid === enginePid,
      getProcessStartTimeSec: () => undefined, // start time 取不到（Windows/ps 失败）
      killProcessTree: kill,
    })

    expect(kill).not.toHaveBeenCalled() // 身份不可核实 → 保守判活（宁不杀勿误杀）
    expect(existsSync(pidFile)).toBe(true)
  })

  it('旧格式登记（无 runtimePidStartSec）+ pid 被复用 → 不可核实，维持现状跳过（不清存量登记）', async () => {
    const dataDir = await makeTmpDir('ctl-pid-owner-legacy-')
    tmpDirs.push(dataDir)
    const enginesDir = getControlEnginesDir(dataDir)
    mkdirSync(enginesDir, { recursive: true })

    const reusedOwnerPid = 424_266
    const enginePid = 424_267
    const pidFile = join(enginesDir, 'sess-1-fake-o-ch-4.pid')
    writeFileSync(pidFile, JSON.stringify({
      pid: enginePid,
      spawnedAt: 1_000_000,
      runtimePid: reusedOwnerPid, // 旧格式：无 runtimePidStartSec 字段
      instanceId: String(reusedOwnerPid),
      hostKind: 'runtime-sidecar',
    }))

    const kill = vi.fn()
    await sweepOrphanEnginePids(dataDir, {
      isPidAlive: (pid) => pid === reusedOwnerPid || pid === enginePid,
      getProcessStartTimeSec: (pid) => (pid === reusedOwnerPid ? 2_000 : 1_000), // 即使能探到复用
      killProcessTree: kill,
    })

    expect(kill).not.toHaveBeenCalled() // 旧登记不可核实 → 按既有语义判活跳过
    expect(existsSync(pidFile)).toBe(true) // 存量登记不被清除
  })
})

describe('pid 判据与失败语义（m-rt-3 / m-rt-4）', () => {
  it('m-rt-3：start time 不可得（Windows/ps 不可用）→ 保守跳过击杀并保留 pid 文件', async () => {
    // 确定性同步化（2026-10-22 测试整治）：原形态 spawn 真实长驻进程 + 真实探活断言，
    // 只验「start time 取不到 → 不杀」的保守分支。改全桩化——无真实进程，引擎存活与
    // 身份不可得均由注入桩表达，分支裁决同步可断言。
    const dataDir = await makeTmpDir('ctl-pid-nostart-')
    tmpDirs.push(dataDir)
    const enginesDir = getControlEnginesDir(dataDir)
    mkdirSync(enginesDir, { recursive: true })
    const enginePid = 424_244 // 无真实进程——存活与身份由注入桩表达
    const pidFile = join(enginesDir, 'sess-x-fake-x-ch-x.pid')
    writeFileSync(pidFile, JSON.stringify({
      pid: enginePid,
      spawnedAt: 1_000_000,
      runtimePid: 999_999_999,
      instanceId: '999999999',
      hostKind: 'runtime-sidecar',
    }))

    const kill = vi.fn()
    await sweepOrphanEnginePids(dataDir, {
      isPidAlive: (pid) => pid === enginePid, // 引擎活（owner 死）
      getProcessStartTimeSec: () => undefined, // start time 不可得
      killProcessTree: kill,
    })
    expect(kill).not.toHaveBeenCalled()
    expect(existsSync(pidFile)).toBe(true) // 保留 + warn（宁不杀勿误杀）
  })

  it('m-rt-4：kill 未能杀灭（权限/系统错误）→ 保留 pid 文件供下次 sweep', async () => {
    // 确定性同步化（2026-10-22 测试整治，docs/TEST-STRATEGY.md「新写测试判据」节）：
    // 原形态 spawn 真实长驻进程 + 真实探活 + 真实 30ms 确认窗，有两处时序脆弱点——
    // ① 探测 start time 用「当前秒」，与 spawnedAt 跨秒边界时 pidStartMatchesRegistered
    //   的降级判据（actual <= floor(spawnedAt/1000)）翻转成「pid 已复用」误删档；
    // ② 探活与断言之间的间隙被 CPU 抢占拉长。
    // 「kill 未杀灭」前提改由注入桩表达：owner 判死 / 引擎判活（恒真桩需按 pid 区分，
    // 否则 ownerRuntimeAlive 提前跳过）、start time 固定同秒、kill 空操作、存活恒真
    // （kill 后单次判定仍活）。决策逻辑「kill 后仍活 → 保留」纯同步可断言；
    // 真进程 kill 失败路径的端到端验收由 CI-only 冒烟承接（todo 文档 1.2 节）。
    const dataDir = await makeTmpDir('ctl-pid-killfail-')
    tmpDirs.push(dataDir)
    const enginesDir = getControlEnginesDir(dataDir)
    mkdirSync(enginesDir, { recursive: true })
    const enginePid = 424_242 // 无真实进程——存活与身份由注入桩表达
    const pidFile = join(enginesDir, 'sess-y-fake-y-ch-y.pid')
    writeFileSync(pidFile, JSON.stringify({
      pid: enginePid,
      spawnedAt: 1_000_000, // epoch ms；秒值 1000，与下方 start time 桩同秒
      runtimePid: 999_999_999, // 非真实进程 → owner 判死（桩下同语义）
      instanceId: '999999999',
    }))

    await sweepOrphanEnginePids(dataDir, {
      isPidAlive: (pid) => pid === enginePid, // owner 死 / 引擎活（kill 未杀灭前提）
      getProcessStartTimeSec: () => 1_000, // 固定同秒：通过身份判定，无跨秒翻转
      killProcessTree: () => {},
    })
    expect(existsSync(pidFile)).toBe(true) // 未能杀灭 → 保留供下次 sweep
  })

  it('不可解析 pid 文件 → 保留 + warn（不静默销账）', async () => {
    // 无真进程形态：JSON 解析失败即返回（不进入任何 pid 探活），保留 + warn 交人工核实。
    const dataDir = await makeTmpDir('ctl-pid-corrupt-')
    tmpDirs.push(dataDir)
    const enginesDir = getControlEnginesDir(dataDir)
    mkdirSync(enginesDir, { recursive: true })
    const pidFile = join(enginesDir, 'sess-z-fake-z-ch-z.pid')
    writeFileSync(pidFile, '{"pid":')
    await sweepOrphanEnginePids(dataDir)
    expect(existsSync(pidFile)).toBe(true)
  })
})

describe('.pid.tmp-* 原子写中断残片（S-13 前置 / D5 卫生项：无 owner 判活语义直接清）', () => {
  it('他人写者的 tmp 残片被清；本实例写者的在途 tmp 跳过；正常 .pid 不受影响', async () => {
    const dataDir = await makeTmpDir('ctl-pid-tmp-')
    tmpDirs.push(dataDir)
    const enginesDir = getControlEnginesDir(dataDir)
    mkdirSync(enginesDir, { recursive: true })
    const foreignTmp = join(enginesDir, 'sess-1-eng-1-ch-1.pid.tmp-99999999-a1b2c3') // 前代崩溃残片
    const ownTmp = join(enginesDir, `sess-1-eng-1-ch-2.pid.tmp-${String(process.pid)}-deadbeef`) // 本实例在途原子写
    const normalPid = join(enginesDir, 'sess-1-eng-1-ch-3.pid') // 正常 pid 文件（引擎已死 → 删档）
    writeFileSync(foreignTmp, '{"pid":')
    writeFileSync(ownTmp, '{"pid":')
    writeFileSync(normalPid, JSON.stringify({ pid: 999_999_997, spawnedAt: 1, runtimePid: 999_999_999 }))

    await sweepOrphanEnginePids(dataDir)

    expect(existsSync(foreignTmp)).toBe(false) // 残片直接清（不解析、无 owner 判定）
    expect(existsSync(ownTmp)).toBe(true) // 写者 = 本实例：sweep 与 spawn 并发窗口内不误删
    expect(existsSync(normalPid)).toBe(false) // 正常 .pid 照旧收割（引擎死 → 删档）
  })
})

describe('旧 relay-children pid 残片收割（S-13：判定链复用引擎收割，畸形直接删）', () => {
  it('pid 死 → 删档；pid 活 + 身份核实 → 组杀 + 删档；pid 复用 → 只删不杀；畸形/不可解析 → 直接删', async () => {
    const dataDir = await makeTmpDir('ctl-relay-children-')
    tmpDirs.push(dataDir)
    const childrenDir = getLegacyRelayChildrenDir(dataDir)
    mkdirSync(childrenDir, { recursive: true })
    const spawnedAt = 1_000_000 // epoch ms；秒值 1000，与下方 start time 桩同秒

    // ① pid 已死（前代 relay 代理进程退出）→ 只删档
    writeFileSync(join(childrenDir, 'rec-dead.pid'), JSON.stringify({ pid: 999_999_996, spawnedAt }))
    // ② pid 活 + 身份核实（孤儿 relay 代理进程，owner runtime 必然已死）→ 组杀 + 删档
    const orphanPid = 424_252
    writeFileSync(join(childrenDir, 'rec-orphan.pid'), JSON.stringify({ pid: orphanPid, spawnedAt }))
    // ③ pid 复用（start time 晚于登记）→ 不杀无辜进程，只删过期记录
    const reusedPid = 424_253
    writeFileSync(join(childrenDir, 'rec-reused.pid'), JSON.stringify({ pid: reusedPid, spawnedAt }))
    // ④ 不可解析（writeFileSync 直写中断的半截 JSON）→ 直接删（残片无恢复价值）
    writeFileSync(join(childrenDir, 'rec-corrupt.pid'), '{"pid":')
    // ⑤ 字段畸形（可解析但 pid 非数值）→ 直接删
    writeFileSync(join(childrenDir, 'rec-malformed.pid'), JSON.stringify({ pid: 'x', spawnedAt: 1 }))

    const alivePids = new Set<number>([orphanPid, reusedPid])
    const killedPids: number[] = []
    await sweepLegacyRelayChildren(dataDir, {
      isPidAlive: (pid) => alivePids.has(pid) && !killedPids.includes(pid),
      getProcessStartTimeSec: (pid) => (pid === reusedPid ? 2_000 : 1_000), // reused 晚于登记秒值
      killProcessTree: (pid) => {
        killedPids.push(pid)
      },
    })

    expect(killedPids).toEqual([orphanPid]) // 只杀身份核实的孤儿
    expect(existsSync(join(childrenDir, 'rec-dead.pid'))).toBe(false)
    expect(existsSync(join(childrenDir, 'rec-orphan.pid'))).toBe(false) // 杀灭 → 删档
    expect(existsSync(join(childrenDir, 'rec-reused.pid'))).toBe(false) // 复用 → 删档不杀
    expect(existsSync(join(childrenDir, 'rec-corrupt.pid'))).toBe(false) // 不可解析 → 删
    expect(existsSync(join(childrenDir, 'rec-malformed.pid'))).toBe(false) // 畸形 → 删
  })
})

/**
 * 真组杀冒烟（CI-only）：上面的收割裁决走注入桩，「kill 进程树真的杀死真实进程组 +
 * kill 后确认窗内探活翻死」是「代码 + OS」组合事实——没有完成信号可等，只能轮询观测，
 * 负载下窗口被拉长无稳定上界，不满足单测层「只测逻辑、高负载极快」定位（判据第三档）。
 * 门控 = TAIJI_TEST_INTEGRATION（SSOT = test-guard/integration-gate.ts）：本地默认跳过，
 * CI（test-runtime job 已设 env=1）与按改动范围触发时真跑。
 *
 * e2e-map 登记（待集中分配序号）：R2 / trigger=on-diff / layer=L2 / serial=true；
 * run = TAIJI_TEST_INTEGRATION=1 pnpm --filter @taiji/runtime exec vitest run
 * src/__tests__/infra/subagent-control/sweep.test.ts；scope = 本文件 import 的被测源
 * （infra/subagent-control/sweep.ts + paths.ts + control-server.ts）。
 */
describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
  `孤儿引擎真组杀冒烟（真 node 长驻进程 × 真 kill 进程树）${INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : ''}`,
  () => {
    beforeEach(() => { spawnGate.real = true })
    afterEach(() => { spawnGate.real = false })

    it('owner 死 + 真引擎进程 → 真实组杀 + 确认窗内探活翻死 → 删档', { timeout: 30_000 }, async () => {
      const dataDir = await makeTmpDir('ctl-pid-realkill-')
      tmpDirs.push(dataDir)
      const enginesDir = getControlEnginesDir(dataDir)
      mkdirSync(enginesDir, { recursive: true })
      const engine = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
      const enginePid = engine.pid
      if (enginePid === null || enginePid === undefined) throw new Error('spawn pid unavailable')
      const pidFile = join(enginesDir, 'sess-rt-fake-rt-ch-rt.pid')
      writeFileSync(pidFile, JSON.stringify({
        pid: enginePid,
        spawnedAt: Date.now(),
        runtimePid: 999_999_999,
        instanceId: '999999999',
        hostKind: 'runtime-sidecar',
      }))

      try {
        // 全缺省依赖：真实探活 + 真实 start time（ps）+ 真实 kill 进程树。
        // 终态（ADR-0188 无有界复核窗）：单次 kill 后立即探活不可靠（信号异步生效，
        // 探活几乎必然 alive）→ pidFile 保留；下一轮 sweep 对已死 pid 重杀 no-op 后
        // 探活翻死，确认 + 删档在第二轮完成。
        await sweepOrphanEnginePids(dataDir)
        await waitFor(() => !isPidAlive(enginePid), 'orphan engine reaped by real kill')
        await sweepOrphanEnginePids(dataDir)
        expect(existsSync(pidFile)).toBe(false)
      } finally {
        engine.kill('SIGKILL')
      }
    })
  },
)

describe('paths 形状门禁', () => {
  it('socket 路径跨重启稳定且不含 pid；超长路径 fail-fast（104 字节门禁）', () => {
    const p1 = getControlSocketPath('/tmp/dd')
    expect(p1).toContain('subagent-control.sock')
    expect(p1).not.toContain(`-${process.pid}.`)
    expect(getControlSocketPath('/tmp/dd')).toBe(p1)
    expect(assertSocketPathLength(p1)).toBeUndefined()

    const deep = `${'/x'.repeat(60)}/run`
    expect(() => assertSocketPathLength(getControlSocketPath(deep))).toThrow(/socket path too long/)
  })

  it('pid 文件名组件清洗（穿越/异常字符收窄为 _）+ 目录名常量', () => {
    const p = getEnginePidFilePath('../../etc', 'eng/ine', 'ch-1', '/tmp/dd')
    expect(p.startsWith(join('/tmp/dd', 'run', CONTROL_ENGINES_DIR_NAME))).toBe(true)
    // 组件清洗：路径分隔符与穿越序列收窄，文件名不含目录分隔符
    expect(basename(p)).toBe('.._.._etc-eng_ine-ch-1.pid')
  })
})

})

// ════════════════════════════════════════════════════════════════════
// ← src/__tests__/infra/subagent-control/mirror.test.ts
// ════════════════════════════════════════════════════════════════════
describe('mirror', () => {
const MAIN_SID = 'sess-mirror-main'
const REC = 'rec-mirror-1'

type Published = { sid: string; msg: ServerMessage }

type LogSpy = { chunks: Buffer[]; ended: number }

function encodeFrame(subagentId: string, seq: number, line: string, model?: string): string {
  return `${JSON.stringify({ v: 1, subagentId, seq, b64: Buffer.from(line, 'utf8').toString('base64'), ...(model !== undefined ? { m: model } : {}) })}\n`
}

function piLine(event: Record<string, unknown>): string {
  // 帧载荷 = 行内容（不含 \n；引擎 writer 按行切分、读取侧重建行界）
  return JSON.stringify(event)
}

function makeHub(overrides: Partial<ConstructorParameters<typeof SubagentMirrorHub>[0]> = {}): {
  hub: SubagentMirrorHub
  published: Published[]
  warnings: string[]
  logs: Map<string, LogSpy>
} {
  const published: Published[] = []
  const warnings: string[] = []
  const logs = new Map<string, LogSpy>()
  const hub = new SubagentMirrorHub({
    publish: (sid, msg) => published.push({ sid, msg }),
    createLog: (subagentId) => {
      const spy: LogSpy = { chunks: [], ended: 0 }
      logs.set(subagentId, spy)
      return {
        write: (bytes) => spy.chunks.push(Buffer.from(bytes)),
        end: () => {
          spy.ended += 1
        },
      }
    },
    warn: (message) => warnings.push(message),
    ...overrides,
  })
  return { hub, published, warnings, logs }
}

const tmpDirs: string[] = []

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  }
  vi.resetModules()
})

describe('mirror 帧解析与 seq 判定（纯函数）', () => {
  it('parseRawMirrorLine：合法帧取 subagentId/seq/b64；v 容错；畸形形状一律 null', () => {
    expect(parseRawMirrorLine(JSON.stringify({ v: 1, subagentId: 'r', seq: 0, b64: 'YQ==' }))).toEqual({
      subagentId: 'r',
      seq: 0,
      b64: 'YQ==',
    })
    expect(parseRawMirrorLine(JSON.stringify({ subagentId: 'r', seq: 3, b64: '' }))).toEqual({
      subagentId: 'r',
      seq: 3,
      b64: '',
    })
    expect(parseRawMirrorLine('not json')).toBeNull()
    expect(parseRawMirrorLine('[]')).toBeNull()
    expect(parseRawMirrorLine(JSON.stringify({ subagentId: '', seq: 0, b64: 'x' }))).toBeNull()
    expect(parseRawMirrorLine(JSON.stringify({ subagentId: 'r', seq: -1, b64: 'x' }))).toBeNull()
    expect(parseRawMirrorLine(JSON.stringify({ subagentId: 'r', seq: 1.5, b64: 'x' }))).toBeNull()
    expect(parseRawMirrorLine(JSON.stringify({ subagentId: 'r', seq: '0', b64: 'x' }))).toBeNull()
    expect(parseRawMirrorLine(JSON.stringify({ subagentId: 'r', seq: 0 }))).toBeNull()
  })

  it('parseRawMirrorLine：旧引擎帧键名 recordId 兼容读（新键缺席时回落）；两键皆缺/空串仍 null', () => {
    expect(parseRawMirrorLine(JSON.stringify({ v: 1, recordId: 'legacy-r', seq: 0, b64: 'YQ==' }))).toEqual({
      subagentId: 'legacy-r',
      seq: 0,
      b64: 'YQ==',
    })
    expect(parseRawMirrorLine(JSON.stringify({ subagentId: 'r', recordId: 'legacy-r', seq: 0, b64: 'YQ==' }))).toEqual({
      subagentId: 'r',
      seq: 0,
      b64: 'YQ==',
    })
    expect(parseRawMirrorLine(JSON.stringify({ recordId: '', seq: 0, b64: 'YQ==' }))).toBeNull()
    expect(parseRawMirrorLine(JSON.stringify({ v: 1, seq: 0, b64: 'YQ==' }))).toBeNull()
  })

  it('isMirrorSeqContinuous：首帧必须 seq=0（写侧从 0 起）；其后必须 +1（跳号/回退/重复均 false）', () => {
    expect(isMirrorSeqContinuous(undefined, 0)).toBe(true)
    expect(isMirrorSeqContinuous(undefined, 1)).toBe(false)
    expect(isMirrorSeqContinuous(undefined, 7)).toBe(false)
    expect(isMirrorSeqContinuous(0, 1)).toBe(true)
    expect(isMirrorSeqContinuous(0, 2)).toBe(false)
    expect(isMirrorSeqContinuous(5, 5)).toBe(false)
    expect(isMirrorSeqContinuous(5, 4)).toBe(false)
  })

  it('parseRawMirrorLine：m 超长（> RAW_MIRROR_MODEL_MAX_LEN）视为缺席——帧保留、字段丢弃（F04-2）', () => {
    const oversized = `p/${'x'.repeat(257)}`
    const frame = parseRawMirrorLine(JSON.stringify({ v: 1, subagentId: 'r', seq: 0, b64: 'YQ==', m: oversized }))
    expect(frame).not.toBeNull()
    expect('m' in (frame as object)).toBe(false)
    // 边界内（恰 256 含）仍放行
    const atBoundary = `p/${'x'.repeat(254)}`
    expect(parseRawMirrorLine(JSON.stringify({ v: 1, subagentId: 'r', seq: 0, b64: 'YQ==', m: atBoundary }))).toEqual({
      subagentId: 'r',
      seq: 0,
      b64: 'YQ==',
      m: atBoundary,
    })
  })
  // ── [quota-call-refresh §G2] wire 帧 `m` 容错解析 ──

  it('parseRawMirrorLine：合法 m 透传；畸形 m（非字符串/空串/无斜杠段）一律视为缺席（不带字段）', () => {
    expect(parseRawMirrorLine(JSON.stringify({ v: 1, subagentId: 'r', seq: 0, b64: 'YQ==', m: 'mockllm/mock-sub-a' }))).toEqual({
      subagentId: 'r',
      seq: 0,
      b64: 'YQ==',
      m: 'mockllm/mock-sub-a',
    })
    // 畸形形态：帧本体仍可用（entries 照常送达），只是不带 model
    expect(parseRawMirrorLine(JSON.stringify({ v: 1, subagentId: 'r', seq: 0, b64: 'YQ==', m: 42 }))).toEqual({
      subagentId: 'r',
      seq: 0,
      b64: 'YQ==',
    })
    expect(parseRawMirrorLine(JSON.stringify({ v: 1, subagentId: 'r', seq: 0, b64: 'YQ==', m: '' }))).toEqual({
      subagentId: 'r',
      seq: 0,
      b64: 'YQ==',
    })
    expect(parseRawMirrorLine(JSON.stringify({ v: 1, subagentId: 'r', seq: 0, b64: 'YQ==', m: 'noslash' }))).toEqual({
      subagentId: 'r',
      seq: 0,
      b64: 'YQ==',
    })
    // 缺席（旧形态帧）不带字段
    expect(parseRawMirrorLine(JSON.stringify({ v: 1, subagentId: 'r', seq: 0, b64: 'YQ==' }))).toEqual({
      subagentId: 'r',
      seq: 0,
      b64: 'YQ==',
    })
  })
})
describe('SubagentMirrorHub：连续帧 → tee 发布 + 状态查询', () => {
  it('连续帧产出 entry/chunk 帧；getStreamStateByRecord 可查（含 found:true 中间态）；跨 session 查询 undefined', () => {
    const { hub, published, logs } = makeHub()
    hub.openChannel('ch-1', MAIN_SID)

    const start = piLine({ type: 'message_start', message: { role: 'assistant', content: [], timestamp: 1 } })
    const delta = piLine({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '你好' } })
    hub.ingestBytes('ch-1', Buffer.from(encodeFrame(REC, 0, start), 'utf8'))
    hub.ingestBytes('ch-1', Buffer.from(encodeFrame(REC, 1, delta), 'utf8'))

    // 状态查询：in-flight 三元组可见 + 跨 session 不命中
    expect(hub.getStreamStateByRecord(MAIN_SID, REC)).toEqual({
      found: true,
      msgSeq: 1,
      lastDeltaSeq: 0,
      lines: ['你好'],
    })
    expect(hub.getStreamStateByRecord('sess-other', REC)).toBeUndefined()
    expect(hub.getStreamStateByRecord(MAIN_SID, 'rec-other')).toBeUndefined()

    // chunk 帧已发布（虚拟分区归属 + bus 主 sid）；entry 帧随 message_end 到达
    const chunks = published.filter((p) => p.msg.type === 'subagent.stream_chunk')
    expect(chunks).toHaveLength(1)
    expect(chunks[0].sid).toBe(MAIN_SID)

    const end = piLine({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '你好' }] } })
    hub.ingestBytes('ch-1', Buffer.from(encodeFrame(REC, 2, end), 'utf8'))
    const entries = published.filter((p) => p.msg.type === 'session.subagentEntriesAppended')
    expect(entries).toHaveLength(1)
    expect(entries[0].sid).toBe(MAIN_SID)
    expect(hub.getStreamStateByRecord(MAIN_SID, REC)).toEqual({ found: false, msgSeq: 0, lastDeltaSeq: 0, lines: [] })

    // 磁盘镜像：逐帧原始字节 + 重建行界（无丢帧路径全量落盘）
    expect(logs.get(REC)?.chunks.map((b) => b.toString('utf8'))).toEqual([`${start}\n`, `${delta}\n`, `${end}\n`])
  })

  it('[quota-call-refresh §G2] 帧 m → 每子代理 last-seen → tee entry 帧 payload 带 model', () => {
    const { hub, published } = makeHub()
    hub.openChannel('ch-1', MAIN_SID)

    const end = piLine({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } })
    // 首帧即带 m（spawn 播种值）
    hub.ingestBytes('ch-1', Buffer.from(encodeFrame(REC, 0, end, 'mockllm/mock-sub-a'), 'utf8'))
    const entries = published.filter((p) => p.msg.type === 'session.subagentEntriesAppended')
    expect(entries).toHaveLength(1)
    expect(entries[0].msg.payload).toMatchObject({ sessionId: MAIN_SID, subagentId: REC, model: 'mockllm/mock-sub-a' })
  })

  it('[quota-call-refresh §G2] m 热切后下一帧带新值；无 m 帧保持 last-known（不回退）', () => {
    const { hub, published } = makeHub()
    hub.openChannel('ch-1', MAIN_SID)

    const end = (text: string): string =>
      piLine({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }] } })
    hub.ingestBytes('ch-1', Buffer.from(encodeFrame(REC, 0, end('a'), 'prov-b/model-b'), 'utf8'))
    hub.ingestBytes('ch-1', Buffer.from(encodeFrame(REC, 1, end('b')), 'utf8')) // 无 m → 保持 prov-b
    hub.ingestBytes('ch-1', Buffer.from(encodeFrame(REC, 2, end('c'), 'prov-c/model-c'), 'utf8')) // 热切
    hub.ingestBytes('ch-1', Buffer.from(encodeFrame(REC, 3, end('d'), 'malformed-no-slash'), 'utf8')) // 畸形 m → 保持 prov-c

    const models = published
      .filter((p) => p.msg.type === 'session.subagentEntriesAppended')
      .map((p) => (p.msg.payload as { model?: string }).model)
    expect(models).toEqual(['prov-b/model-b', 'prov-b/model-b', 'prov-c/model-c', 'prov-c/model-c'])
  })

  it('[quota-call-refresh §G2] 畸形 m 不抛不错链：后续帧照常发布（单事件隔离不受影响）', () => {
    const { hub, published, warnings } = makeHub()
    hub.openChannel('ch-1', MAIN_SID)
    const end = piLine({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } })

    expect(() => {
      hub.ingestBytes('ch-1', Buffer.from(encodeFrame(REC, 0, end, 42 as unknown as string), 'utf8'))
      hub.ingestBytes('ch-1', Buffer.from(encodeFrame(REC, 1, end), 'utf8'))
    }).not.toThrow()

    const entries = published.filter((p) => p.msg.type === 'session.subagentEntriesAppended')
    expect(entries).toHaveLength(2)
    expect((entries[0].msg.payload as { model?: string }).model).toBeUndefined()
    expect((entries[1].msg.payload as { model?: string }).model).toBeUndefined()
    // 无降级、无告警（畸形 m 是容错形态不是 seq 空洞）
    expect(hub.getStreamStateByRecord(MAIN_SID, REC)).toEqual({ found: false, msgSeq: 0, lastDeltaSeq: 0, lines: [] })
    expect(warnings).toEqual([])
  })

  it('帧字节跨 ingest 边界（B64 行中间劈开）不丢不坏', () => {
    const { hub, published } = makeHub()
    hub.openChannel('ch-1', MAIN_SID)
    const frames =
      encodeFrame(REC, 0, piLine({ type: 'message_start', message: { role: 'assistant', content: [] } })) +
      encodeFrame(REC, 1, piLine({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '跨边界' } }))
    const bytes = Buffer.from(frames, 'utf8')
    for (let i = 0; i < bytes.length; i += 13) {
      hub.ingestBytes('ch-1', bytes.subarray(i, Math.min(i + 13, bytes.length)))
    }
    expect(published.filter((p) => p.msg.type === 'subagent.stream_chunk')).toHaveLength(1)
    expect(hub.getStreamStateByRecord(MAIN_SID, REC)).toMatchObject({ found: true, lines: ['跨边界'] })
  })
})

describe('SubagentMirrorHub：seq 空洞 → resync 收敛（不降级，subagent-live-stream-resync）', () => {
  it('空洞 → tee.resync + resync 帧（payload 区间正确）+ 磁盘镜像仍写 + 当前帧仍 feed（resyncing 跳过）；下一 assistant message_start 恢复 live 且 msgSeq 接续', () => {
    const { hub, published, warnings, logs } = makeHub()
    hub.openChannel('ch-1', MAIN_SID)
    hub.openChannel('ch-2', 'sess-mirror-other')

    // ch-1：seq 0/1 连续发布，随后跳号到 seq 3（写侧丢弃 seq 2）
    hub.ingestBytes('ch-1', Buffer.from(encodeFrame(REC, 0, piLine({ type: 'message_start', message: { role: 'assistant', content: [] } })), 'utf8'))
    hub.ingestBytes('ch-1', Buffer.from(encodeFrame(REC, 1, piLine({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '前' } })), 'utf8'))
    const beforeGap = published.length
    hub.ingestBytes('ch-1', Buffer.from(encodeFrame(REC, 3, piLine({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '洞后' } })), 'utf8'))

    // 空洞帧触发 resync：恰一条 resync 帧（gap 2..2），无 degraded（不 return，当前帧照常 feed）
    const resyncFrames = published.filter((p) => p.msg.type === 'session.subagentStreamResync')
    expect(resyncFrames).toHaveLength(1)
    expect(resyncFrames[0].sid).toBe(MAIN_SID)
    expect(resyncFrames[0].msg.payload).toEqual({ sessionId: MAIN_SID, subagentId: REC, gapFromSeq: 2, gapToSeq: 2 })
    expect(published.filter((p) => p.msg.type === 'session.subagentStreamDegraded')).toHaveLength(0)
    // 当前帧仍被 feed：resyncing 态跳过非边界行 → 洞后 delta 不产 live 帧（resync 帧是唯一新增）
    expect(published.slice(beforeGap)).toHaveLength(1)
    expect(warnings.some((w) => w.includes('[subagent-mirror] seq gap') && w.includes('resyncing'))).toBe(true)
    // 磁盘镜像是证据面：空洞帧照写（逐帧字节不丢）
    expect(logs.get(REC)?.chunks.map((b) => b.toString('utf8'))).toHaveLength(3)

    // live 恢复边界（review BL-2/DG-2）：assistant message_end 是自包含 entry，作为第二个
    // 退出边界——退出 resyncing、消费本 entry（入 live），并补发同区间 resync 帧
    hub.ingestBytes('ch-1', Buffer.from(encodeFrame(REC, 4, piLine({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '前' }] } })), 'utf8'))
    expect(published.filter((p) => p.msg.type === 'session.subagentEntriesAppended')).toHaveLength(1)
    const resyncAfterExit = published.filter((p) => p.msg.type === 'session.subagentStreamResync')
    expect(resyncAfterExit).toHaveLength(2)
    expect(resyncAfterExit[1].msg.payload).toEqual({ sessionId: MAIN_SID, subagentId: REC, gapFromSeq: 2, gapToSeq: 2 })
    // 已退出 resyncing：下一条 assistant message_start 正常消费（msgSeq 递进接续）→ 后续 delta 产 chunk
    hub.ingestBytes('ch-1', Buffer.from(encodeFrame(REC, 5, piLine({ type: 'message_start', message: { role: 'assistant', content: [] } })), 'utf8'))
    expect(published.filter((p) => p.msg.type === 'session.subagentStreamResync')).toHaveLength(2)
    hub.ingestBytes('ch-1', Buffer.from(encodeFrame(REC, 6, piLine({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '恢复' } })), 'utf8'))
    const chunks = published.filter((p) => p.msg.type === 'subagent.stream_chunk')
    expect(chunks).toHaveLength(2)
    expect((chunks[1].msg.payload as { msgSeq: number; delta: string })).toMatchObject({ msgSeq: 2, delta: '恢复' })
    expect(hub.getStreamStateByRecord(MAIN_SID, REC)).toEqual({ found: true, msgSeq: 2, lastDeltaSeq: 0, lines: ['恢复'] })

    // 另一 channel/子代理的连续帧不受影响（隔离边界；其 live chunk 照发）
    hub.ingestBytes('ch-2', Buffer.from(encodeFrame('rec-other', 0, piLine({ type: 'message_start', message: { role: 'assistant', content: [] } })), 'utf8'))
    hub.ingestBytes('ch-2', Buffer.from(encodeFrame('rec-other', 1, piLine({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '正常' } })), 'utf8'))
    expect(published.filter((p) => p.msg.type === 'subagent.stream_chunk')).toHaveLength(3)
    expect(hub.getStreamStateByRecord('sess-mirror-other', 'rec-other')).toEqual({
      found: true,
      msgSeq: 1,
      lastDeltaSeq: 0,
      lines: ['正常'],
    })
  })

  it('首帧 seq>0（写侧首帧被丢弃）→ resync（gapFromSeq = 0），live 不发布但磁盘镜像照写', () => {
    const { hub, published, warnings, logs } = makeHub()
    hub.openChannel('ch-1', MAIN_SID)
    const line = piLine({ type: 'message_start', message: { role: 'assistant', content: [] } })
    hub.ingestBytes('ch-1', Buffer.from(encodeFrame(REC, 1, line), 'utf8'))

    // 首帧空洞：resync 帧 gap 0..0（previous 缺省 → gapFromSeq = 0）；该帧本身是 assistant
    // message_start 复位边界 → 退出边界立即补发第二条同区间帧（无降级）
    const resyncFrames = published.filter((p) => p.msg.type === 'session.subagentStreamResync')
    expect(resyncFrames).toHaveLength(2)
    expect(resyncFrames[0].msg.payload).toEqual({ sessionId: MAIN_SID, subagentId: REC, gapFromSeq: 0, gapToSeq: 0 })
    expect(resyncFrames[1].msg.payload).toEqual({ sessionId: MAIN_SID, subagentId: REC, gapFromSeq: 0, gapToSeq: 0 })
    expect(published.filter((p) => p.msg.type === 'session.subagentStreamDegraded')).toHaveLength(0)
    // 当前帧（assistant message_start）即是复位边界：resync 后照常 feed → 退出 resyncing 消费本行
    expect(hub.getStreamStateByRecord(MAIN_SID, REC)).toEqual({ found: true, msgSeq: 1, lastDeltaSeq: -1, lines: [''] })
    expect(warnings.some((w) => w.includes('first frame seq mismatch') && w.includes(REC))).toBe(true)
    // 证据面不受影响：首达帧仍落盘
    expect(logs.get(REC)?.chunks.map((b) => b.toString('utf8'))).toEqual([`${line}\n`])
  })

  it('中段空洞后 message_end 被跳过 → 退出边界 resync 帧让前端可再次重拉补齐落盘 entry', () => {
    const { hub, published } = makeHub()
    hub.openChannel('ch-1', MAIN_SID)
    hub.ingestBytes('ch-1', Buffer.from(encodeFrame(REC, 0, piLine({ type: 'message_start', message: { role: 'assistant', content: [] } })), 'utf8'))
    hub.ingestBytes('ch-1', Buffer.from(encodeFrame(REC, 1, piLine({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '前半' } })), 'utf8'))
    // 空洞（丢 seq 2）落在 assistant 流中段：resync 帧 1 到达时前端立刻重拉，但该消息尚未落盘
    hub.ingestBytes('ch-1', Buffer.from(encodeFrame(REC, 3, piLine({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '后半' } })), 'utf8'))
    // 消息结束（pi 在 message_end 才写 JSONL）——assistant message_end 即第二个退出边界
    //（review BL-2/DG-2）：退出 resyncing + 消费该 entry（入 live）+ 补发同区间 resync 帧
    hub.ingestBytes('ch-1', Buffer.from(encodeFrame(REC, 4, piLine({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '前半后半' }] } })), 'utf8'))
    expect(published.filter((p) => p.msg.type === 'session.subagentEntriesAppended')).toHaveLength(1)
    let resyncFrames = published.filter((p) => p.msg.type === 'session.subagentStreamResync')
    expect(resyncFrames).toHaveLength(2)
    expect(resyncFrames[1].msg.payload).toEqual({ sessionId: MAIN_SID, subagentId: REC, gapFromSeq: 2, gapToSeq: 2 })
    // 已退出 resyncing：后续 assistant message_start 正常消费（msgSeq 递进）
    hub.ingestBytes('ch-1', Buffer.from(encodeFrame(REC, 5, piLine({ type: 'message_start', message: { role: 'assistant', content: [] } })), 'utf8'))
    expect(hub.getStreamStateByRecord(MAIN_SID, REC)).toEqual({ found: true, msgSeq: 2, lastDeltaSeq: -1, lines: [''] })
  })

  it('尾段空洞（末条 assistant 消息内，无后续 message_start）→ turn_end/agent_end 强制退出 resync 并补发 resync 帧', () => {
    const { hub, published } = makeHub()
    hub.openChannel('ch-1', MAIN_SID)
    hub.ingestBytes('ch-1', Buffer.from(encodeFrame(REC, 0, piLine({ type: 'message_start', message: { role: 'assistant', content: [] } })), 'utf8'))
    hub.ingestBytes('ch-1', Buffer.from(encodeFrame(REC, 1, piLine({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '前半' } })), 'utf8'))
    // 空洞（丢 seq 2）后 run 直接收尾：无 message_end、无下一条 message_start
    hub.ingestBytes('ch-1', Buffer.from(encodeFrame(REC, 3, piLine({ type: 'turn_end' })), 'utf8'))
    const resyncFrames = published.filter((p) => p.msg.type === 'session.subagentStreamResync')
    expect(resyncFrames).toHaveLength(2)
    expect(resyncFrames[1].msg.payload).toEqual({ sessionId: MAIN_SID, subagentId: REC, gapFromSeq: 2, gapToSeq: 2 })
    // 退出后不再 resyncing：agent_end 之后的下一轮 message_start 正常恢复 live（不再发 resync 帧）
    hub.ingestBytes('ch-1', Buffer.from(encodeFrame(REC, 4, piLine({ type: 'agent_end' })), 'utf8'))
    hub.ingestBytes('ch-1', Buffer.from(encodeFrame(REC, 5, piLine({ type: 'message_start', message: { role: 'assistant', content: [] } })), 'utf8'))
    expect(published.filter((p) => p.msg.type === 'session.subagentStreamResync')).toHaveLength(2)
    expect(hub.getStreamStateByRecord(MAIN_SID, REC)).toEqual({ found: true, msgSeq: 2, lastDeltaSeq: -1, lines: [''] })
  })

  it('重复/倒退 seq 帧（<= lastSeq）→ warn + 丢弃，不触发 resync；lastSeq 不回退（后续 +1 仍连续）', () => {
    const { hub, published, warnings, logs } = makeHub()
    hub.openChannel('ch-1', MAIN_SID)
    const start = piLine({ type: 'message_start', message: { role: 'assistant', content: [] } })
    const delta = piLine({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'a' } })
    hub.ingestBytes('ch-1', Buffer.from(encodeFrame(REC, 0, start), 'utf8'))
    hub.ingestBytes('ch-1', Buffer.from(encodeFrame(REC, 1, delta), 'utf8'))
    // 重复帧（seq 1 重放）与倒退帧（seq 0）——写侧 seq 单调，只可能来自读取侧重放/乱序
    hub.ingestBytes('ch-1', Buffer.from(encodeFrame(REC, 1, delta), 'utf8'))
    hub.ingestBytes('ch-1', Buffer.from(encodeFrame(REC, 0, start), 'utf8'))
    expect(published.filter((p) => p.msg.type === 'session.subagentStreamResync')).toHaveLength(0)
    expect(published.filter((p) => p.msg.type === 'subagent.stream_chunk')).toHaveLength(1) // 未重复发 chunk
    expect(logs.get(REC)?.chunks).toHaveLength(2) // 丢弃帧不落盘（仍只 2 帧）
    expect(warnings.some((w) => w.includes('stale mirror frame dropped') && w.includes('seq=1 after 1'))).toBe(true)
    // lastSeq 保持 1：下一帧 seq 2 连续（丢弃帧不被误判为空洞）
    hub.ingestBytes('ch-1', Buffer.from(encodeFrame(REC, 2, delta), 'utf8'))
    expect(published.filter((p) => p.msg.type === 'session.subagentStreamResync')).toHaveLength(0)
    expect(published.filter((p) => p.msg.type === 'subagent.stream_chunk')).toHaveLength(2)
  })

  it('tee 已放弃后遇 seq 空洞：只警告，不发 resync 帧（死流不再驱动前端反复重拉）', () => {
    const { hub, published, warnings } = makeHub()
    hub.openChannel('ch-1', MAIN_SID)
    for (let seq = 0; seq < 50; seq += 1) {
      hub.ingestBytes('ch-1', Buffer.from(encodeFrame(REC, seq, '{broken json'), 'utf8'))
    }
    expect(hub.getStreamStateByRecord(MAIN_SID, REC)).toMatchObject({ degraded: true })
    const resyncBefore = published.filter((p) => p.msg.type === 'session.subagentStreamResync').length
    hub.ingestBytes('ch-1', Buffer.from(encodeFrame(REC, 53, piLine({ type: 'message_start', message: { role: 'assistant', content: [] } })), 'utf8'))
    expect(published.filter((p) => p.msg.type === 'session.subagentStreamResync')).toHaveLength(resyncBefore)
    expect(warnings.some((w) => w.includes('seq gap after tee abandoned'))).toBe(true)
  })

  it('连续多次空洞：每次 resync + 一帧（区间随 previous 推进），degraded 帧恒零', () => {
    const { hub, published } = makeHub()
    hub.openChannel('ch-1', MAIN_SID)
    hub.ingestBytes('ch-1', Buffer.from(encodeFrame(REC, 0, piLine({ type: 'message_start', message: { role: 'assistant', content: [] } })), 'utf8'))

    // 第一次空洞（跳过 seq 1）→ gap 1..1；第二次空洞（跳过 seq 3/4）→ gap 3..4
    hub.ingestBytes('ch-1', Buffer.from(encodeFrame(REC, 2, piLine({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'x' } })), 'utf8'))
    hub.ingestBytes('ch-1', Buffer.from(encodeFrame(REC, 5, piLine({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'y' } })), 'utf8'))
    const resyncFrames = published.filter((p) => p.msg.type === 'session.subagentStreamResync')
    expect(resyncFrames.map((p) => p.msg.payload)).toEqual([
      { sessionId: MAIN_SID, subagentId: REC, gapFromSeq: 1, gapToSeq: 1 },
      { sessionId: MAIN_SID, subagentId: REC, gapFromSeq: 3, gapToSeq: 4 },
    ])
    expect(published.filter((p) => p.msg.type === 'session.subagentStreamDegraded')).toHaveLength(0)
  })

  it('畸形帧丢弃 + 计数告警（不抛出、不升连）；其后的 seq 断档按自然归因触发 resync', () => {
    const { hub, published, warnings } = makeHub()
    hub.openChannel('ch-1', MAIN_SID)
    hub.ingestBytes('ch-1', Buffer.from(encodeFrame(REC, 0, piLine({ type: 'message_start', message: { role: 'assistant', content: [] } })), 'utf8'))
    expect(() => hub.ingestBytes('ch-1', Buffer.from('{broken json\n', 'utf8'))).not.toThrow()
    expect(warnings.some((w) => w.includes('malformed mirror frame dropped'))).toBe(true)
    // 畸形帧在写侧同样消耗 seq（写侧丢弃也递增）→ 下一完整帧 seq 应为 2，对比 lastSeq 0 判空洞
    hub.ingestBytes('ch-1', Buffer.from(encodeFrame(REC, 2, piLine({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'x' } })), 'utf8'))
    const resyncFrames = published.filter((p) => p.msg.type === 'session.subagentStreamResync')
    expect(resyncFrames).toHaveLength(1)
    expect(resyncFrames[0].msg.payload).toMatchObject({ gapFromSeq: 1, gapToSeq: 1 })
    expect(published.filter((p) => p.msg.type === 'session.subagentStreamDegraded')).toHaveLength(0)
    // 空洞帧不发布：仅 message_start 无 live 帧（start 本身不产帧），chunk 帧数 0
    expect(published.filter((p) => p.msg.type === 'subagent.stream_chunk')).toHaveLength(0)
  })

  it('resyncing 期状态查询 found:false（inFlight=false 既有语义）；恢复后 found:true 且放弃态恒不出现', () => {
    const { hub, published } = makeHub()
    hub.openChannel('ch-1', MAIN_SID)
    hub.ingestBytes('ch-1', Buffer.from(encodeFrame(REC, 0, piLine({ type: 'message_start', message: { role: 'assistant', content: [] } })), 'utf8'))
    expect(hub.getStreamStateByRecord(MAIN_SID, REC)).toMatchObject({ found: true, msgSeq: 1 })
    hub.ingestBytes('ch-1', Buffer.from(encodeFrame(REC, 2, piLine({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'x' } })), 'utf8'))
    expect(hub.getStreamStateByRecord(MAIN_SID, REC)).toEqual({ found: false, msgSeq: 0, lastDeltaSeq: 0, lines: [] })
    hub.ingestBytes('ch-1', Buffer.from(encodeFrame(REC, 3, piLine({ type: 'message_start', message: { role: 'assistant', content: [] } })), 'utf8'))
    expect(hub.getStreamStateByRecord(MAIN_SID, REC)).toEqual({ found: true, msgSeq: 2, lastDeltaSeq: -1, lines: [''] })
    expect(published.filter((p) => p.msg.type === 'session.subagentStreamDegraded')).toHaveLength(0)
  })

  it('tee 放弃（连续翻译失败）→ degraded 帧恰一次 + mirror 补充 warn；后续帧不重发（幂等）', () => {
    const { hub, published, warnings } = makeHub()
    hub.openChannel('ch-1', MAIN_SID)
    // 50 个 seq 连续的坏载荷帧（tee handleLine JSON.parse 失败 → 连败计满放弃）
    for (let seq = 0; seq < 50; seq += 1) {
      hub.ingestBytes('ch-1', Buffer.from(encodeFrame(REC, seq, '{broken json'), 'utf8'))
    }
    // 放弃态：状态查询带 degraded:true（帧形状不变），degraded 帧恰一条（sid = bus 路由键 = 主 sid）
    expect(hub.getStreamStateByRecord(MAIN_SID, REC)).toEqual({ found: false, msgSeq: 0, lastDeltaSeq: 0, lines: [], degraded: true })
    const degradedFrames = published.filter((p) => p.msg.type === 'session.subagentStreamDegraded')
    expect(degradedFrames).toHaveLength(1)
    expect(degradedFrames[0].sid).toBe(MAIN_SID)
    expect(degradedFrames[0].msg.payload).toEqual({ sessionId: MAIN_SID, subagentId: REC })
    expect(warnings.some((w) => w.includes('[subagent-mirror] degraded') && w.includes('tee abandoned'))).toBe(true)

    // 幂等：放弃后到达的连续帧不重发（rec.degraded 早退；abandoned 后 feed 为 no-op）
    hub.ingestBytes('ch-1', Buffer.from(encodeFrame(REC, 50, piLine({ type: 'message_start', message: { role: 'assistant', content: [] } })), 'utf8'))
    expect(published.filter((p) => p.msg.type === 'session.subagentStreamDegraded')).toHaveLength(1)
    expect(published.filter((p) => p.msg.type === 'session.subagentStreamResync')).toHaveLength(0)
  })
})

describe('SubagentMirrorHub：通道生命周期', () => {
  it('openChannel 幂等；disposeChannel 释放子代理（查询 undefined）且 end 磁盘镜像', () => {
    const { hub, published, logs } = makeHub()
    hub.openChannel('ch-1', MAIN_SID)
    hub.openChannel('ch-1', MAIN_SID) // 幂等：不产生第二个行泵（重复帧不双发）
    hub.ingestBytes('ch-1', Buffer.from(encodeFrame(REC, 0, piLine({ type: 'message_start', message: { role: 'assistant', content: [] } })), 'utf8'))
    hub.ingestBytes('ch-1', Buffer.from(encodeFrame(REC, 1, piLine({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'once' } })), 'utf8'))
    expect(published.filter((p) => p.msg.type === 'subagent.stream_chunk')).toHaveLength(1)

    hub.disposeChannel('ch-1')
    expect(hub.getStreamStateByRecord(MAIN_SID, REC)).toBeUndefined()
    expect(hub.recordCount).toBe(0)
    expect(logs.get(REC)?.ended).toBe(1)
    // dispose 后再来帧（迟到数据）无通道可路由 → no-op，不重建子代理
    hub.ingestBytes('ch-1', Buffer.from(encodeFrame(REC, 2, piLine({ type: 'message_end', message: { role: 'assistant', content: [] } })), 'utf8'))
    expect(hub.recordCount).toBe(0)
  })

  it('[S-8] 同子代理跨通道（同 mainSessionId）：各通道独立镜像（seq 各自从 0 连续）、查询取最新、dispose 只释放本通道', () => {
    const { hub, warnings } = makeHub()
    hub.openChannel('ch-1', MAIN_SID)
    hub.ingestBytes('ch-1', Buffer.from(encodeFrame(REC, 0, piLine({ type: 'message_start', message: { role: 'assistant', content: [] } })), 'utf8'))
    hub.ingestBytes('ch-1', Buffer.from(encodeFrame(REC, 1, piLine({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'from-ch1' } })), 'utf8'))
    // 换代重连形态：ch-2 是新引擎进程，同一子代理的写侧计数器重新从 0 起——
    // 身份键含 channelId 时这是两个独立镜像（不混串、不误降级）。
    hub.openChannel('ch-2', MAIN_SID)
    hub.ingestBytes('ch-2', Buffer.from(encodeFrame(REC, 0, piLine({ type: 'message_start', message: { role: 'assistant', content: [] } })), 'utf8'))
    hub.ingestBytes('ch-2', Buffer.from(encodeFrame(REC, 1, piLine({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'from-ch2' } })), 'utf8'))
    expect(warnings).toEqual([]) // 无 seq 断裂告警（两路各自连续）
    expect(hub.recordCount).toBe(2)
    // 查询面无 channel 维度：取最近登记（ch-2 = 当前活跃流）
    expect(hub.getStreamStateByRecord(MAIN_SID, REC)).toMatchObject({ lines: ['from-ch2'] })

    hub.disposeChannel('ch-2')
    expect(hub.recordCount).toBe(1)
    // ch-1 的镜像不因 ch-2 关闭被释放，也不延后（随本通道关闭即释放）
    expect(hub.getStreamStateByRecord(MAIN_SID, REC)).toMatchObject({ lines: ['from-ch1'] })
    hub.disposeChannel('ch-1')
    expect(hub.getStreamStateByRecord(MAIN_SID, REC)).toBeUndefined()
    expect(hub.recordCount).toBe(0)
  })
})

describe('SubagentTee resync / abandoned（直构）', () => {
  const startLine = (): string => piLine({ type: 'message_start', message: { role: 'assistant', content: [] } })
  const deltaLine = (delta: string): string =>
    piLine({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta } })

  function makeTee() {
    const published: Published[] = []
    const tee = new SubagentTee({ mainSessionId: MAIN_SID, subagentId: REC, publish: (sid, msg) => published.push({ sid, msg }) })
    return { tee, published }
  }

  it('resync 后：user/toolResult message_start 不退出 resyncing（翻译层 noop），assistant message_start 退出并恢复 live', () => {
    const { tee, published } = makeTee()
    tee.feed(Buffer.from(`${startLine()}\n${deltaLine('前')}\n`, 'utf8'))
    expect(published).toHaveLength(1) // 空洞前 delta chunk

    tee.resync()
    // user / toolResult 的 message_start（翻译层产 noop）不退出 resyncing：后续 delta 仍被跳过
    tee.feed(
      Buffer.from(
        `${piLine({ type: 'message_start', message: { role: 'user', content: [] } })}\n`
          + `${piLine({ type: 'message_start', message: { role: 'toolResult', content: [] } })}\n`
          + `${deltaLine('不应上屏')}\n`,
        'utf8',
      ),
    )
    expect(published).toHaveLength(1)

    // assistant message_start 退出 resyncing：后续 delta 恢复发布（空洞后的唯一无猜测复位边界）
    tee.feed(Buffer.from(`${startLine()}\n${deltaLine('恢复')}\n`, 'utf8'))
    const chunks = published.filter((p) => p.msg.type === 'subagent.stream_chunk')
    expect(chunks).toHaveLength(2)
    expect((chunks[1].msg.payload as { delta: string }).delta).toBe('恢复')
  })

  it('resync 保留 msgSeq（前端面向序号接续，不与定稿水位碰撞）；帧状态复位 found:false', () => {
    const { tee } = makeTee()
    tee.feed(Buffer.from(`${startLine()}\n${deltaLine('a')}\n`, 'utf8'))
    expect(tee.getStreamState()).toEqual({ found: true, msgSeq: 1, lastDeltaSeq: 0, lines: ['a'] })

    tee.resync()
    // resyncing 期：inFlight=false → found:false 快照（msgSeq 面不可见）
    expect(tee.getStreamState()).toEqual({ found: false, msgSeq: 0, lastDeltaSeq: 0, lines: [] })

    // 恢复：msgSeq 从保留值接续（第二消息 = 2，不回落 1）
    tee.feed(Buffer.from(`${startLine()}\n${deltaLine('b')}\n`, 'utf8'))
    expect(tee.getStreamState()).toEqual({ found: true, msgSeq: 2, lastDeltaSeq: 0, lines: ['b'] })
  })

  it('resync() 幂等：重复调用状态稳定；恢复后可再次 resync（二次空洞）；dispose 后 no-op', () => {
    const { tee } = makeTee()
    tee.feed(Buffer.from(`${startLine()}\n${deltaLine('a')}\n`, 'utf8'))
    tee.resync()
    tee.resync() // 幂等：不抛错、状态不变
    expect(tee.getStreamState()).toEqual({ found: false, msgSeq: 0, lastDeltaSeq: 0, lines: [] })

    // 恢复后再次 resync（连续空洞形态）
    tee.feed(Buffer.from(`${startLine()}\n`, 'utf8'))
    expect(tee.getStreamState()).toMatchObject({ found: true, msgSeq: 2 })
    tee.resync()
    expect(tee.getStreamState()).toEqual({ found: false, msgSeq: 0, lastDeltaSeq: 0, lines: [] })

    // dispose 后 resync no-op（不复活）
    tee.dispose()
    tee.resync()
    expect(tee.getStreamState()).toEqual({ found: false, msgSeq: 0, lastDeltaSeq: 0, lines: [] })
  })

  it('abandoned → degraded:true（读口名不变，getStreamState().degraded 只在放弃时出现）；feed no-op；dispose 后标注保留', () => {
    const { tee, published } = makeTee()
    tee.feed(Buffer.from(`${startLine()}\n${deltaLine('a')}\n`, 'utf8'))
    expect(tee.degraded).toBe(false)

    for (let i = 0; i < 50; i += 1) tee.feed(Buffer.from('{broken json\n', 'utf8'))
    expect(tee.abandoned).toBe(true)
    expect(tee.degraded).toBe(true)
    const afterAbandon = published.length
    tee.feed(Buffer.from(`${startLine()}\n${deltaLine('b')}\n`, 'utf8'))
    expect(published.length).toBe(afterAbandon) // feed no-op
    expect(tee.getStreamState()).toEqual({ found: false, msgSeq: 0, lastDeltaSeq: 0, lines: [], degraded: true })

    tee.dispose()
    expect(tee.getStreamState()).toEqual({ found: false, msgSeq: 0, lastDeltaSeq: 0, lines: [], degraded: true })
  })
})

describe('磁盘镜像命名（logger 初始化形态）', () => {
  it('写入 <dataDir>/logs/pi-subagent-<date>-<subagentId>.jsonl（原始行 + 行界）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirror-log-'))
    tmpDirs.push(dir)
    vi.resetModules()
    const loggerMod = await import('../../../infra/logger.js')
    loggerMod.initLogger(dir)
    try {
      const { SubagentMirrorHub: FreshHub } = await import('../../../infra/subagent-control/mirror.js')
      const hub = new FreshHub()
      hub.openChannel('ch-log', MAIN_SID)
      // 帧载荷 = 行内容（不含行界；行界由读取侧重建）——与引擎 writer 的切分语义一致
      const line = JSON.stringify({ type: 'turn_start' })
      hub.ingestBytes('ch-log', Buffer.from(encodeFrame(REC, 0, line), 'utf8'))
      hub.disposeChannel('ch-log')

      // 写流异步落盘：closeLogger 结束写流并等 'close'（缓冲已 flush 落盘）——确定性等待
      await loggerMod.closeLogger()
      const logsDir = join(dir, 'logs')
      const files = readdirSync(logsDir).filter((f) => f.startsWith('pi-subagent-'))
      expect(files).toHaveLength(1)
      expect(files[0]).toMatch(new RegExp(`^pi-subagent-\\d{4}-\\d{2}-\\d{2}-${REC}\\.jsonl$`))
      expect(readFileSync(join(logsDir, files[0]), 'utf8')).toBe(`${line}\n`)
    } finally {
      await loggerMod.closeLogger()
    }
  })
})

/** 建独立 dataDir 并登记清理（外置落点在 <dataDir>/ext-sessions/<sid>/logs/）。 */
function makeSpillDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'late-stdout-'))
  tmpDirs.push(dir)
  return dir
}

describe('late-stdout-spill：迟到 stdout 行协议头摘要 / 无损外置 / reportLateStdout', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('lateStdoutHeaderSummary：字段白名单只取 id/method/channelId（字符串与数字），params 不进摘要；非 JSON / 非对象归类', () => {
    expect(lateStdoutHeaderSummary(JSON.stringify({ id: 'r1', method: 'ask_user', channelId: 'ch-1', params: { title: '敏感载荷' } })))
      .toBe(JSON.stringify({ id: 'r1', method: 'ask_user', channelId: 'ch-1' }))
    expect(lateStdoutHeaderSummary(JSON.stringify({ id: 7, method: 'm', channelId: 42 })))
      .toBe(JSON.stringify({ id: 7, method: 'm', channelId: 42 }))
    // 非白名单类型字段丢弃（对象/布尔/null）；仅保留下来的 method 仍出摘要
    expect(lateStdoutHeaderSummary(JSON.stringify({ id: { nested: true }, method: 3, channelId: null, params: { x: 1 } })))
      .toBe(JSON.stringify({ method: 3 }))
    expect(lateStdoutHeaderSummary('not json')).toBe('unparseable')
    expect(lateStdoutHeaderSummary('null')).toBe('non-object')
    expect(lateStdoutHeaderSummary('[1,2]')).toBe('non-object')
    expect(lateStdoutHeaderSummary('"str"')).toBe('non-object')
  })

  it('spillLateStdoutLines：整行追加写会话树 logs/ 域（不截断），返回路径与字节数；channelId 文件名收窄', () => {
    const dataDir = makeSpillDataDir()
    const lines = [JSON.stringify({ id: 'a', params: { title: '秘密' } }), 'not json']
    const spilled = spillLateStdoutLines(dataDir, MAIN_SID, 'ch/weird:id', lines)
    expect(spilled.path).toBe(join(getSessionLogsDir(MAIN_SID, dataDir), 'late-stdout-ch_weird_id.log'))
    const payload = `${lines.join('\n')}\n`
    expect(spilled.bytes).toBe(Buffer.byteLength(payload, 'utf8'))
    expect(readFileSync(spilled.path, 'utf8')).toBe(payload)

    // 追加语义：第二次外置接在同一文件尾部，不覆盖已有行
    const again = spillLateStdoutLines(dataDir, MAIN_SID, 'ch/weird:id', ['second'])
    expect(again.path).toBe(spilled.path)
    expect(again.bytes).toBe(Buffer.byteLength('second\n', 'utf8'))
    expect(readFileSync(spilled.path, 'utf8')).toBe(`${payload}second\n`)
  })

  it('reportLateStdout：无完整行 → 原样返回缓冲，不落盘不告警', () => {
    const dataDir = makeSpillDataDir()
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    _resetWarnOnceForTest()

    expect(reportLateStdout(dataDir, MAIN_SID, 'ch-none', 'partial-line')).toBe('partial-line')
    expect(warnSpy).not.toHaveBeenCalled()
    expect(existsSync(getSessionLogsDir(MAIN_SID, dataDir))).toBe(false)
  })

  it('reportLateStdout：切出完整行 → 无损外置 + warn-once 记路径/字节数/协议头摘要（params 不入日志），尾段返回', () => {
    const dataDir = makeSpillDataDir()
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    _resetWarnOnceForTest()
    const line1 = JSON.stringify({ id: 'ask-1', method: 'ask_user', channelId: 'ch-late', params: { title: '敏感问题文本' } })
    const line2 = 'plain-non-json'

    const rest = reportLateStdout(dataDir, MAIN_SID, 'ch-late', `${line1}\n${line2}\ntail-partial`)

    expect(rest).toBe('tail-partial')
    const spillPath = join(getSessionLogsDir(MAIN_SID, dataDir), 'late-stdout-ch-late.log')
    expect(readFileSync(spillPath, 'utf8')).toBe(`${line1}\n${line2}\n`)
    expect(warnSpy).toHaveBeenCalledTimes(1)
    const message = String(warnSpy.mock.calls[0]?.[0])
    expect(message).toContain('arrived after channel closed channelId=ch-late')
    expect(message).toContain(`spilled path=${spillPath}`)
    expect(message).toContain(`bytes=${String(Buffer.byteLength(`${line1}\n${line2}\n`, 'utf8'))}`)
    expect(message).toContain(`headers=${JSON.stringify({ id: 'ask-1', method: 'ask_user', channelId: 'ch-late' })} unparseable`)
    expect(message).not.toContain('敏感问题文本')

    // warn-once per channel：同通道再来迟到行仍外置，但主日志不重复出声
    const second = reportLateStdout(dataDir, MAIN_SID, 'ch-late', 'next-line\n')
    expect(second).toBe('')
    expect(readFileSync(spillPath, 'utf8')).toBe(`${line1}\n${line2}\nnext-line\n`)
    expect(warnSpy).toHaveBeenCalledTimes(1)
  })

  it('reportLateStdout：落盘失败（mainSessionId 非法）→ 降级 warn 摘要、不落树外、不抛错', () => {
    const dataDir = makeSpillDataDir()
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    _resetWarnOnceForTest()
    const line = JSON.stringify({ id: 'x', method: 'ask_user', channelId: 'ch-bad', params: { title: '秘密载荷' } })

    const rest = reportLateStdout(dataDir, 'bad/id', 'ch-bad', `${line}\npartial`)

    expect(rest).toBe('partial')
    expect(warnSpy).toHaveBeenCalledTimes(1)
    const message = String(warnSpy.mock.calls[0]?.[0])
    expect(message).toContain('spill failed:')
    expect(message).toContain('invalid sessionId')
    expect(message).toContain(`headers=${JSON.stringify({ id: 'x', method: 'ask_user', channelId: 'ch-bad' })}`)
    expect(message).not.toContain('秘密载荷')
    // 不落别处：树外没有任何目录被创建
    expect(existsSync(join(dataDir, 'ext-sessions'))).toBe(false)
  })
})

})

// ════════════════════════════════════════════════════════════════════
// ← src/__tests__/infra/subagent-control/channel-tree.test.ts
// ════════════════════════════════════════════════════════════════════
describe('channel-tree', () => {
afterEach(async () => {
  await cleanupTestServers()
})

/** 建一条通道登记（树遍历用例的最小输入；IO 与杀链不在本层）。 */
function registerChannel(
  registry: ControlChannelRegistry,
  overrides: Partial<ControlChannelInit> & { channelId: string },
): void {
  registry.register({
    connectionId: 'conn-1',
    engineId: 'engine',
    openKey: overrides.channelId,
    mainSessionId: 'sess-root-1',
    parentSubagentId: null,
    depth: null,
    subagentId: null,
    pidFile: `/tmp/${overrides.channelId}.pid`,
    ...overrides,
  })
}

describe('channel 树登记面：findDescendantIds 图遍历', () => {
  it('同连接父子：父通道终止 → 直接子代入列（树杀 fan-out 的枚举源）', () => {
    const registry = new ControlChannelRegistry()
    registerChannel(registry, { channelId: 'ch-a', subagentId: 'rec-A' })
    registerChannel(registry, { channelId: 'ch-b', parentSubagentId: 'rec-A', depth: 1 })

    expect(registry.findDescendantIds('ch-a')).toEqual(['ch-b'])
    expect(registry.get('ch-a')?.subagentId).toBe('rec-A')
    expect(registry.get('ch-b')?.parentSubagentId).toBe('rec-A')
  })

  it('多子共享同一父：全部子代入列（一个父通道带多个嵌套引擎）', () => {
    const registry = new ControlChannelRegistry()
    registerChannel(registry, { channelId: 'ch-a', subagentId: 'rec-A' })
    registerChannel(registry, { channelId: 'ch-b', parentSubagentId: 'rec-A', depth: 1 })
    registerChannel(registry, { channelId: 'ch-c', parentSubagentId: 'rec-A', depth: 1 })

    expect(registry.findDescendantIds('ch-a').sort()).toEqual(['ch-b', 'ch-c'])
  })

  it('跨连接父子：嵌套通道在独立连接（同 mainSessionId）仍入列', () => {
    const registry = new ControlChannelRegistry()
    // 连接 1 = 顶层扩展（父通道 A）；连接 2 = 嵌套 task pi 的扩展（B 挂 A 的树）
    registerChannel(registry, { channelId: 'ch-a', connectionId: 'conn-top', subagentId: 'rec-A' })
    registerChannel(registry, { channelId: 'ch-b', connectionId: 'conn-nested', parentSubagentId: 'rec-A', depth: 1 })

    expect(registry.findDescendantIds('ch-a')).toEqual(['ch-b'])
    // 反向：父不在册/无 subagentId 时子通道不被任何父链枚举到
    expect(registry.findDescendantIds('ch-b')).toEqual([])
  })

  it('A → B → C 链：祖父终止枚举全部间接后代（BFS 传递）', () => {
    const registry = new ControlChannelRegistry()
    registerChannel(registry, { channelId: 'ch-a', subagentId: 'rec-A' })
    registerChannel(registry, { channelId: 'ch-b', parentSubagentId: 'rec-A', subagentId: 'rec-B', depth: 1 })
    registerChannel(registry, { channelId: 'ch-c', parentSubagentId: 'rec-B', depth: 2 })

    expect(registry.findDescendantIds('ch-a')).toEqual(['ch-b', 'ch-c'])
    // 中间层终止只收割其下（不含已枚举过的上层）
    expect(registry.findDescendantIds('ch-b')).toEqual(['ch-c'])
  })

  it('环形申报不死循环：parentSubagentId/subagentId 成环时有限终止且不含自身', () => {
    const registry = new ControlChannelRegistry()
    // 三环：A 的父是 C 的子代理、B 的父是 A 的子代理、C 的父是 B 的子代理——
    // 从 A 出发沿父链走会绕回 A，visited 必须截断；自身不得入列（父链终止不杀自己）
    registerChannel(registry, { channelId: 'ch-a', subagentId: 'rec-A', parentSubagentId: 'rec-C' })
    registerChannel(registry, { channelId: 'ch-b', subagentId: 'rec-B', parentSubagentId: 'rec-A' })
    registerChannel(registry, { channelId: 'ch-c', subagentId: 'rec-C', parentSubagentId: 'rec-B' })
    // 自环：A 自申报 rec-A 且以 rec-A 为父（B 挂 rec-A）——同样不得卡死/重复杀
    registerChannel(registry, { channelId: 'ch-self', subagentId: 'rec-self', parentSubagentId: 'rec-self' })
    registerChannel(registry, { channelId: 'ch-under-self', parentSubagentId: 'rec-self' })

    expect(registry.findDescendantIds('ch-a')).toEqual(['ch-b', 'ch-c'])
    expect(registry.findDescendantIds('ch-self')).toEqual(['ch-under-self'])
  })

  it('subagentId 缺省通道无树挂点：终止不波及 parentSubagentId 申报者（结构性兜底另行保证）', () => {
    const registry = new ControlChannelRegistry()
    // A 无 subagentId 申报；B 挂 rec-X（无人在册持有）——A 终止不杀 B
    registerChannel(registry, { channelId: 'ch-a' })
    registerChannel(registry, { channelId: 'ch-b', parentSubagentId: 'rec-X', depth: 1 })

    expect(registry.findDescendantIds('ch-a')).toEqual([])
    expect(registry.findDescendantIds('ch-b')).toEqual([])
  })

  it('通道不在册 → 空枚举（无 self 可锚定）', () => {
    const registry = new ControlChannelRegistry()
    registerChannel(registry, { channelId: 'ch-a', subagentId: 'rec-A' })
    expect(registry.findDescendantIds('ch-missing')).toEqual([])
  })
})

/** 树用例前导：起 server + 连 agent（hello 由 openHangEngine 按连接 id 自带，不走默认 h1）。 */
async function connectTreeAgent(overrides: ControlServerOptions = {}): Promise<{ server: SubagentControlServer; agent: TestAgent }> {
  const { server } = await setupServer_z2(overrides)
  const agent = new TestAgent(server.listeningSocketPath)
  await agent.opened
  return { server, agent }
}

/** 关闭引擎并等其 engine_closed 帧（bye-now 走真实退出路径，不等默认宽限；label = 超时归因）。 */
async function closeEngineAndWait(agent: TestAgent, channelId: string, label: string): Promise<Record<string, unknown>> {
  agent.sendFrame(channelId, 'bye-now')
  agent.send({ v: 1, kind: SUBAGENT_CONTROL_FRAME_KINDS.engineClose, channelId })
  return agent.waitForFrame(
    (f) => f.kind === SUBAGENT_CONTROL_FRAME_KINDS.engineClosed && f.channelId === channelId,
    label,
  )
}

async function openHangEngine(agent: TestAgent, launch: Record<string, unknown>, id: string | number): Promise<{ channelId: string; pid: number }> {
  agent.hello(`h-${String(id)}`)
  // --exit-on bye-now：engine_close 前发 dispose 帧（bye-now）即退 —— 走「窗口内真实退出」
  // 路径（engine_closed reason engine_exit → finalize → 树杀），不被 3s 默认宽限拖慢
  const opened = await agent.open(launchSpec({ args: ['--exit-on', 'bye-now'], ...launch }), id)
  if (opened.channelId === undefined || opened.pid === undefined) {
    throw new Error(`engine_open failed: ${JSON.stringify(opened.failed)}`)
  }
  return { channelId: opened.channelId, pid: opened.pid }
}

/**
 * channel 树递归收割（真进程组）——判据第 ③ 档：父通道终止后子通道引擎组是否真被连带
 * 杀掉，只能观测进程存亡窗口，无完成信号可等。本地默认跳过，CI 或按改动范围触发时设
 * TAIJI_TEST_INTEGRATION=1 真跑（helper = test-guard/integration-gate.ts；登记见
 * docs/testing/e2e-map.json）。
 */
describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
  `channel 树：递归收割（真进程组）${INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : ''}`,
  () => {
    beforeEach(() => { spawnGate.real = true })
    afterEach(() => { spawnGate.real = false })

    it('同连接树杀：A（subagentId rec-A）终止 → 子通道 B（parentSubagentId rec-A）组杀（killed_by_control）', async () => {
      const { server, agent } = await connectTreeAgent()
      const a = await openHangEngine(agent, { engineId: 'engine-a', subagentId: 'rec-A' }, 1)
      const b = await openHangEngine(agent, { engineId: 'engine-b', parentSubagentId: 'rec-A', depth: 1 }, 2)
      expect(isPidAlive(a.pid)).toBe(true)
      expect(isPidAlive(b.pid)).toBe(true)
      expect(server.getChannelForTest(a.channelId)?.subagentId).toBe('rec-A')
      expect(server.getChannelForTest(b.channelId)?.parentSubagentId).toBe('rec-A')

      // 父通道 engine_close（有界等待注入足够长，走真实退出路径：fixture 见 exit 命令即退）
      await closeEngineAndWait(agent, a.channelId, 'A engine_closed')
      await waitFor(() => !isPidAlive(a.pid), 'A engine reaped')
      // 递归树杀：B 的引擎组被连带收割
      await waitFor(() => !isPidAlive(b.pid), 'B engine reaped by tree kill')
      const bClosed = await agent.waitForFrame(
        (f) => f.kind === SUBAGENT_CONTROL_FRAME_KINDS.engineClosed && f.channelId === b.channelId,
        'B engine_closed',
      )
      expect(bClosed.reason).toBe(SUBAGENT_CONTROL_CLOSED_REASONS.killedByControl)
    })

    it('跨连接树杀：嵌套通道在独立连接（同 mainSessionId）→ 父连接断开 fan-out 连带孙代', async () => {
      const { server } = await setupServer_z2()
      // 连接 1 = 顶层扩展（父通道 A，subagentId rec-A）
      const topAgent = new TestAgent(server.listeningSocketPath)
      await topAgent.opened
      const a = await openHangEngine(topAgent, { engineId: 'engine-a', subagentId: 'rec-A' }, 1)
      // 连接 2 = 嵌套 task pi 的扩展（B：parentSubagentId rec-A，挂 A 的树）
      const nestedAgent = new TestAgent(server.listeningSocketPath)
      await nestedAgent.opened
      const b = await openHangEngine(nestedAgent, {
        engineId: 'engine-b',
        mainSessionId: 'sess-root-1',
        parentSubagentId: 'rec-A',
        depth: 1,
      }, 1)
      expect(isPidAlive(b.pid)).toBe(true)

      // 顶层连接断开（主 pi 死亡形态）：A 组杀 → 树杀 B（跨连接）
      topAgent.destroy()
      await waitFor(() => !isPidAlive(a.pid), 'A reaped on disconnect')
      await waitFor(() => !isPidAlive(b.pid), 'B reaped by cross-connection tree kill')
      // 嵌套连接还活着（连接本身无恙），B 的终局帧送达该连接
      const bClosed = await nestedAgent.waitForFrame((f) => f.kind === SUBAGENT_CONTROL_FRAME_KINDS.engineClosed, 'B engine_closed')
      expect(bClosed.reason).toBe(SUBAGENT_CONTROL_CLOSED_REASONS.killedByControl)
    })
  },
)

})
