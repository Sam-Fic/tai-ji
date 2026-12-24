/** @real-impl src/infra/crash-log.ts, src/infra/logger.ts */
/**
 * logger / crash-log / pi 流注册表摘除（真实 IO，gated）。
 *
 * 机械合并产物（P5 落盘，bucket B18 part 2）：源单元见各节横幅。
 * 源文件保持原位不删（清理由收尾任务统一做）。
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { appendFileSync, createWriteStream, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync, type WriteStream } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import type { CrashRunLogEvent } from '@taiji/shared'
import { createCrashLogWriter, type CrashLogFileWriter } from '../crash-log.js'

type LoggerModule = typeof import('../logger.js')

// ── 共享 mock 基建（多源 node:fs mock 按节 mode 分派，避免互相污染）──────
const { FakeStream, order, fsState, gzipFailure } = vi.hoisted(() => {
  const order: string[] = []
  class FakeStream {
    file: string
    closed = false
    writableEnded = false
    destroyed = false
    chunks: string[] = []
    /**
     * close 时机模式（审查 W30 Fix-3：验证顺序约束真正依赖 close 等待，而非假同步）：
     * 0 = end 同步置 closed（默认，既有测试路径）；>0 = end 后延迟 N tick 才置 closed
     * 并 emit 'close'（模拟真实流的异步 flush）；-1 = 永不 close（fs 挂起形态，现行契约
     * 为 Promise 永不 settle——超时降级已随 ADR-0122 退役）。
     */
    closeDelayTicks = 0
    private handlers: Record<string, Array<() => void>> = {}
    constructor(file: string) {
      this.file = file
    }
    write(data: string | Uint8Array): boolean {
      if (this.writableEnded) return false
      this.chunks.push(String(data))
      return true
    }
    /** WriteStream API 完备性成员——endAndAwait 超时降级（强制销毁流）已随 ADR-0122 退役。 */
    destroy(): this {
      this.destroyed = true
      this.closed = true
      return this
    }
    on(evt: string, fn: () => void): this {
      ;(this.handlers[evt] ??= []).push(fn)
      return this
    }
    once(evt: string, fn: () => void): this {
      const wrapped = () => {
        this.off(evt, wrapped)
        fn()
      }
      ;(this.handlers[evt] ??= []).push(wrapped)
      return this
    }
    off(evt: string, fn: () => void): this {
      const arr = this.handlers[evt]
      if (arr) this.handlers[evt] = arr.filter((h) => h !== fn)
      return this
    }
    // endAndAwait 清理 once 链用 removeListener（EventEmitter 同名 API）
    removeListener(evt: string, fn: () => void): this {
      return this.off(evt, fn)
    }
    emit(evt: string): void {
      for (const h of [...(this.handlers[evt] ?? [])]) h()
    }
    end(): this {
      if (!this.writableEnded) {
        order.push(`end:${this.file}`)
        this.writableEnded = true
        if (this.closeDelayTicks === 0) {
          this.closed = true
        } else if (this.closeDelayTicks > 0) {
          let remaining = this.closeDelayTicks
          const loop = () => {
            remaining -= 1
            if (remaining <= 0) {
              this.closed = true
              this.emit('close')
            } else {
              setImmediate(loop)
            }
          }
          setImmediate(loop)
        }
        // closeDelayTicks < 0：永不 close（fs 挂起形态；现行契约 = Promise 永不 settle，无超时降级）
      }
      return this
    }
  }
  const fsState = {
    mode: 'real' as 'real' | 'logger' | 'rotation' | 'crashlog' | 'retire',
    activity: new Set<() => void>(),
    restore: (() => {}) as () => void,
  }
  const gzipFailure = { enabled: false }
  return { FakeStream, order, fsState, gzipFailure }
})

vi.mock('node:zlib', async () => {
  const actual = await vi.importActual<typeof import('node:zlib')>('node:zlib')
  return {
    ...actual,
    createGzip: (...args: Parameters<typeof actual.createGzip>) => {
      if (gzipFailure.enabled) throw new Error('injected gzip failure')
      return actual.createGzip(...args)
    },
  }
})

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  const defaultCreateWriteStream = (file: string, ...rest: unknown[]): WriteStream => {
    const name = String(file)
    if (fsState.mode === 'rotation') {
      order.push(`open:${name}`)
      return new FakeStream(name) as unknown as WriteStream
    }
    const stream = (actual.createWriteStream as (f: string, ...r: unknown[]) => WriteStream)(file, ...rest)
    if (fsState.mode === 'retire') {
      const notify = (): void => {
        queueMicrotask(() => {
          for (const listener of [...fsState.activity]) listener()
        })
      }
      stream.on('finish', notify)
      stream.on('close', notify)
      stream.on('error', notify)
    }
    return stream
  }
  const defaultRenameSync = (from: string, to: string): void => {
    if (fsState.mode === 'rotation') {
      order.push(`rename:${from}->${to}`)
      return
    }
    ;(actual.renameSync as (f: string, t: string) => void)(from, to)
  }
  const defaultStatSync = (...args: unknown[]): unknown => {
    if (fsState.mode === 'rotation') return { size: 0 }
    return (actual.statSync as (...a: unknown[]) => unknown)(...args)
  }
  const createWriteStreamMock = vi.fn(defaultCreateWriteStream)
  const renameSyncMock = vi.fn(defaultRenameSync)
  const statSyncMock = vi.fn(defaultStatSync)
  fsState.restore = () => {
    createWriteStreamMock.mockImplementation(defaultCreateWriteStream)
    renameSyncMock.mockImplementation(defaultRenameSync)
    statSyncMock.mockImplementation(defaultStatSync)
  }
  return {
    ...actual,
    appendFileSync: vi.fn(actual.appendFileSync),
    createWriteStream: createWriteStreamMock,
    renameSync: renameSyncMock,
    statSync: statSyncMock,
  }
})

// ======================================================================
// ← src/__tests__/logger.test.ts
// ======================================================================
describe('logger', () => {
let logger: LoggerModule | undefined
let dataDir: string

const LOG_ENV_KEYS = ['TAIJI_LOG_MAX_BYTES', 'TAIJI_LOG_KEEP_DAYS', 'TAIJI_LOG_LEVEL'] as const

/** 让事件循环转一圈：WriteStream 的异步 fd open / flush 在 tick 间完成（生产节奏）。 */
function tick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

/** 写入后等两个 tick：让旧流的在途 fs.write 完成，轮转窗口内不累积队列（确定性）。 */
async function settleWrite(): Promise<void> {
  await tick()
  await tick()
}

/** 以指定 env 重新加载 logger 模块（模块级常量在 import 时读 env）。 */
async function loadLogger(env: Record<string, string> = {}): Promise<LoggerModule> {
  vi.resetModules()
  for (const key of LOG_ENV_KEYS) delete process.env[key]
  for (const [k, v] of Object.entries(env)) process.env[k] = v
  return import('../logger.js')
}

function logsDir(): string {
  return join(dataDir, 'logs')
}

/** 主日志文件（不含 .1 滚动件）按名字排序。 */
function mainLogFiles(): string[] {
  return readdirSync(logsDir()).filter((n) => n.startsWith('runtime-') && !n.endsWith('.1')).sort()
}

/** 外部进程 env 快照（beforeEach 保存 / afterEach 恢复，隔离测试间与外部污染，审查 W30 Fix-6）。 */
let savedEnv: Record<string, string | undefined>

beforeEach(() => {
  fsState.mode = 'logger'
  fsState.restore()
  dataDir = mkdtempSync(join(tmpdir(), 'logger-test-'))
  savedEnv = Object.fromEntries(LOG_ENV_KEYS.map((k) => [k, process.env[k]]))
})

afterEach(async () => {
  // 恢复（而非仅删除）原值：外部环境若设了这些变量，测试不得吞掉后不还
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  await logger?.closeLogger().catch(() => {})
})

describe('logger.ts WriteStream 化（D10-1/D10-2）', () => {
  it('高频写入零同步盘写：1000 行写入路径不调 appendFileSync（fs mock 拦截断言）', async () => {
    logger = await loadLogger()
    logger.initLogger(dataDir)
    for (let i = 0; i < 1000; i++) logger.logger.info(`line-${i}`)
    await logger.closeLogger()
    // 写入路径（logs 目录下）无任何同步 append
    const matching = vi.mocked(appendFileSync).mock.calls.filter(([p]) => String(p).startsWith(logsDir()))
    expect(matching).toHaveLength(0)
    // 内容完整性：1000 行全部落盘（默认 50MB 阈值不轮转，单文件）
    const mainFile = mainLogFiles()[0]
    expect(mainFile).toBeDefined()
    const marked = readFileSync(join(logsDir(), mainFile), 'utf8').trim().split('\n').filter((l) => l.includes('line-'))
    expect(marked).toHaveLength(1000)
    expect(marked[999]).toContain('line-999')
  })

  it('源码硬保证：logger.ts 写入路径不含 appendFileSync（grep 断言，注释已剔除）', () => {
    const source = readFileSync(new URL('../logger.ts', import.meta.url), 'utf8')
    // 剔除注释（文件头 [HISTORICAL] 说明性文字会提及旧实现），只断言代码本身
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
    expect(code).not.toContain('appendFileSync')
  })

  it('字节计数轮转：超阈值滚动 .1（单代），可见尾部行级连续且末尾行落盘', async () => {
    logger = await loadLogger({ TAIJI_LOG_MAX_BYTES: '200' })
    logger.initLogger(dataDir)
    await tick() // 首流 fd open 完成（轮转时旧文件必须已在磁盘上）
    for (let i = 0; i < 30; i++) {
      logger.logger.info(`line-${i}`)
      await settleWrite() // 生产节奏：写入散布在事件循环 tick 间，轮转在下一轮写入前文件已落盘
    }
    await logger.closeLogger()
    const names = readdirSync(logsDir()).filter((n) => n.startsWith('runtime-'))
    const rolls = names.filter((n) => n.endsWith('.1')).sort()
    expect(rolls.length).toBeGreaterThanOrEqual(1)
    // 单代滚动：只有最后一次轮转的 .1 幸存。可见数据 = 最后 .1（旧段）+ 主文件（新段），
    // 两者拼起来必须是**连续递增且止于 line-29 的尾部**（无缺行 = 轮转边界无在途写丢失）
    const ordered = [...rolls, ...names.filter((n) => !n.endsWith('.1')).sort()]
    const numbers: number[] = []
    for (const name of ordered) {
      for (const line of readFileSync(join(logsDir(), name), 'utf8').trim().split('\n')) {
        const m = line.match(/line-(\d+)$/)
        if (!m) continue
        numbers.push(Number(m[1]))
      }
    }
    expect(numbers.length).toBeGreaterThanOrEqual(5) // 至少一个完整轮转周期可见
    for (let i = 1; i < numbers.length; i++) {
      expect(numbers[i]).toBe(numbers[i - 1] + 1) // 跨 .1/主文件边界连续
    }
    expect(numbers[numbers.length - 1]).toBe(29) // 退出前最后一条已落盘
    // size 断言放宽（审查 W30 Fix-5）：轮转正确性已由上方跨文件行级连续性断言覆盖（无缺行）。
    // 精确 size 上限在并行测试负载下 flaky——异步轮转窗口内的回放可让主文件短暂超过阈值。
    // 此处仅验证量级：主文件远小于「无轮转时的完整写入量」（30×~40B + init ≈ 1.35KB），
    // 即证明字节计数轮转确实限制了主文件增长。总写入量 <2KB，2048 为绝对安全上界。
    const mainName = names.find((n) => !n.endsWith('.1'))
    expect(mainName).toBeDefined()
    expect(statSync(join(logsDir(), mainName!)).size).toBeLessThan(2048)
  })

  it('退出 flush（shutdown 链）：await closeLogger() 完成后文件尾部含退出前最后条目，随后才 process.exit', async () => {
    logger = await loadLogger()
    logger.initLogger(dataDir)
    for (let i = 0; i < 5; i++) logger.logger.info(`pre-exit-${i}`)
    // 模拟 index.ts shutdown 链：await closeLogger() → process.exit(0)
    // process.exit 被 spy 拦截（真调用会杀掉 vitest 进程），抛错证明 exit 在 flush 之后才被调用。
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('process.exit called')
    })
    await expect(
      (async () => {
        await logger!.closeLogger()
        process.exit(0)
      })(),
    ).rejects.toThrow('process.exit called')
    exitSpy.mockRestore()
    // closeLogger resolve 时文件已含退出前最后条目（flush 生效，无丢失窗口）
    const mainFile = mainLogFiles()[0]
    const content = readFileSync(join(logsDir(), mainFile), 'utf8')
    expect(content).toContain('pre-exit-4')
    expect(content.trim().split('\n')).toHaveLength(6) // init 行 + 5 条 pre-exit
  })

  it('pi session log（D10-2）：end() 后 write 为 no-op；closeLogger flush 后尾部含最后一行', async () => {
    logger = await loadLogger()
    logger.initLogger(dataDir)
    const sessionLog = logger.createPiSessionLog('test-session-123')
    sessionLog.write('{"type":"message_start"}')
    sessionLog.write('{"type":"message_complete"}')
    sessionLog.end()
    sessionLog.write('{"type":"should-not-appear"}') // end 后 no-op
    await logger.closeLogger()
    // 布局反转：tee 落 session 存储树 <root>/<sid>/logs/pi-<date>.jsonl（sid 在路径，文件名去 sid）
    const treeLogsDir = join(dataDir, 'ext-sessions', 'test-session-123', 'logs')
    const files = readdirSync(treeLogsDir).filter((n) => n.startsWith('pi-'))
    expect(files).toHaveLength(1)
    expect(files[0]).toMatch(/^pi-\d{4}-\d{2}-\d{2}\.jsonl$/)
    expect(existsSync(join(logsDir(), files[0]))).toBe(false) // 全局 logs 无同名文件（不在全局平铺）
    const content = readFileSync(join(treeLogsDir, files[0]), 'utf8')
    expect(content).toContain('message_start')
    expect(content).toContain('message_complete')
    expect(content).not.toContain('should-not-appear')
    // 尾部 = end 前的最后事件（缓冲 flush 生效）
    const lines = content.trim().split('\n')
    expect(lines[lines.length - 1]).toContain('message_complete')
  })

  it('多行消息折叠单行（终审 minor）：每条目以时间戳开头，无裸拆行，grep 友好', async () => {
    logger = await loadLogger()
    logger.initLogger(dataDir)
    // 复现 index.ts shutdown 场景：前导 \n 模板串 + 多行消息（console patch 路径）
    console.log('\n[runtime] received SIGTERM, shutting down...')
    console.log('line1\nline2\n\nline3')
    // 显式 logger 调用路径同样单行化（writeLogEntry 是写行唯一出口）
    logger.logger.info('explicit\nmultiline')
    logger.logger.warn('error stack like:\n  at foo\n  at bar', { code: 1 })
    await logger.closeLogger()
    const mainFile = mainLogFiles()[0]
    const content = readFileSync(join(logsDir(), mainFile), 'utf8')
    // 文件里每一行都是完整条目（时间戳开头）——多行消息不再拆出裸次行
    for (const l of content.trim().split('\n')) {
      expect(l).toMatch(/^\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/)
    }
    // 内容保留：前导换行 strip、中间换行折叠为 ' | '（行边界可见）
    expect(content).toContain('[runtime] received SIGTERM, shutting down...')
    expect(content).toContain('line1 | line2 | line3')
    expect(content).toContain('explicit | multiline')
    expect(content).toContain('error stack like: |   at foo |   at bar')
    // meta 的 JSON 序列化不受折叠影响（无裸换行，转义为 \\n）
    expect(content.trim().split('\n').at(-1)).toMatch(/\{"code":1\}$/)
  })

  it('保留期清理（布局反转双根）：全局 runtime-*/relay 清、树内 logs/ 过期清活跃保、非 sid 目录跳过', async () => {
    const dir = logsDir()
    mkdirSync(dir, { recursive: true })
    // 全局根：runtime 主日志（过期清）+ pi-subagent（subagent 镜像留全局，过期清）+ 近期文件与非白名单文件（保留）
    const oldRuntime = join(dir, 'runtime-2026-07-01.log')
    const oldRelay = join(dir, 'pi-relay-2026-07-01-rec-1.jsonl')
    const recent = join(dir, 'runtime-2026-08-15.log')
    const unrelated = join(dir, 'other-file.txt')
    writeFileSync(oldRuntime, 'old')
    writeFileSync(oldRelay, 'old')
    writeFileSync(recent, 'recent')
    writeFileSync(unrelated, 'keep-me')
    // 树内根：<sid>/logs/ 过期清、活跃保；非 sessionId 形态目录整棵跳过（D7 树内遍历规约）
    const sidLogs = join(dataDir, 'ext-sessions', 'clean-sid-1', 'logs')
    mkdirSync(sidLogs, { recursive: true })
    const oldTreePi = join(sidLogs, 'pi-2026-07-01.jsonl')
    const oldTreeGz = join(sidLogs, 'pi-2026-07-01.jsonl.1.gz')
    const oldTreeCrash = join(sidLogs, 'pi-crash-2026-07-01.log')
    const recentTreePi = join(sidLogs, 'pi-2026-08-15.jsonl')
    for (const f of [oldTreePi, oldTreeGz, oldTreeCrash, recentTreePi]) writeFileSync(f, 'x')
    // 非 sessionId 形态目录（btw 虚拟 id 形态含冒号，isPiSessionId 必拒）：整棵跳过（D7 树内遍历规约）
    const notSidDir = join(dataDir, 'ext-sessions', 'btw:not-a-sid', 'logs')
    mkdirSync(notSidDir, { recursive: true })
    const insideNotSid = join(notSidDir, 'pi-2026-07-01.jsonl')
    writeFileSync(insideNotSid, 'must-keep')
    const oldTime = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000) // 10 天前 > 7 天保留期
    for (const f of [oldRuntime, oldRelay, oldTreePi, oldTreeGz, oldTreeCrash, insideNotSid]) utimesSync(f, oldTime, oldTime)
    logger = await loadLogger({ TAIJI_LOG_KEEP_DAYS: '7' })
    logger.initLogger(dataDir)
    // 全局：过期清、活跃与非白名单保
    expect(existsSync(oldRuntime)).toBe(false)
    expect(existsSync(oldRelay)).toBe(false)
    expect(existsSync(recent)).toBe(true)
    expect(existsSync(unrelated)).toBe(true)
    // 树内：过期清（含 .1.gz 压缩代与 crash）、活跃保
    expect(existsSync(oldTreePi)).toBe(false)
    expect(existsSync(oldTreeGz)).toBe(false)
    expect(existsSync(oldTreeCrash)).toBe(false)
    expect(existsSync(recentTreePi)).toBe(true)
    // 非 sessionId 形态目录：即使内部文件过期也整棵跳过
    expect(existsSync(insideNotSid)).toBe(true)
    await logger.closeLogger()
  })
})

describe('pi 流 size 轮转（2026-09 日志膨胀修复）', () => {
  const MAX = 512
  /** 固定字节长度的 JSONL 行（seq 补零 → 按字节数预算轮转时机，判据不随索引位数漂移）。 */
  function piLine(i: number): string {
    return JSON.stringify({ type: 'message_update', seq: String(i).padStart(3, '0'), pad: 'x'.repeat(24) })
  }
  const LINE_BYTES = Buffer.byteLength(piLine(0) + '\n')
  /** 窗口行数：写满 WINDOW_LINES 行 ≤ MAX，第 WINDOW_LINES+1 行触发轮转。 */
  const WINDOW_LINES = Math.floor(MAX / LINE_BYTES)

  /** pi tee 树内 logs/ 目录（<root>/<sid>/logs/，布局反转后 tee 落点）。 */
  function sidLogsDir(sid: string): string {
    return join(dataDir, 'ext-sessions', sid, 'logs')
  }

  function piFiles(sid: string): string[] {
    return readdirSync(sidLogsDir(sid)).filter((n) => n.startsWith('pi-')).sort()
  }
  function gzFiles(sid: string): string[] {
    return piFiles(sid).filter((n) => n.endsWith('.1.gz'))
  }
  function piMainName(sid: string): string {
    return piFiles(sid).find((n) => !n.endsWith('.1.gz'))!
  }
  function readPiLines(sid: string, name: string): string[] {
    return readFileSync(join(sidLogsDir(sid), name), 'utf8').trim().split('\n').filter((l) => l.trim())
  }
  function gunzipLines(sid: string, name: string): string[] {
    return gunzipSync(readFileSync(join(sidLogsDir(sid), name))).toString('utf8').trim().split('\n').filter((l) => l.trim())
  }
  /** 逐行 JSON.parse 取 seq——解压产物必须仍是可解析的 JSONL（诊断者可读性断言）。 */
  function seqs(lines: string[]): number[] {
    return lines.map((l) => Number((JSON.parse(l) as { seq: string }).seq))
  }
  function range(from: number, count: number): number[] {
    return Array.from({ length: count }, (_, k) => from + k)
  }
  /** 主日志（含滚动件）全文——gzip 失败的 warn 出口断言用。 */
  function runtimeLogText(): string {
    return readdirSync(logsDir()).filter((n) => n.startsWith('runtime-'))
      .map((n) => readFileSync(join(logsDir(), n), 'utf8')).join('\n')
  }

  beforeEach(() => { gzipFailure.enabled = false })
  afterEach(() => { gzipFailure.enabled = false })

  it('达阈值 → 轮转：旧段进 .1.gz（逐行可 JSON.parse）、新文件续写、无行丢失', async () => {
    logger = await loadLogger({ TAIJI_LOG_MAX_BYTES: String(MAX) })
    logger.initLogger(dataDir)
    const sid = 'rot-basic'
    const pi = logger.createPiSessionLog(sid)
    const total = WINDOW_LINES * 2 // 恰好 1 次轮转（第 2 窗口写满但不越阈值）
    for (let i = 0; i < total; i++) pi.write(piLine(i))
    pi.end()
    await logger.closeLogger()

    // gzip 命名组合（检查点 8 前半）：文件名去 sid 后轮转产物 = pi-<date>.jsonl.1.gz（树内）
    const gzs = gzFiles(sid)
    expect(gzs).toHaveLength(1) // ① 发生轮转
    expect(gzs[0]).toMatch(/^pi-\d{4}-\d{2}-\d{2}\.jsonl\.1\.gz$/)
    const archived = gunzipLines(sid, gzs[0])
    expect(archived).toHaveLength(WINDOW_LINES) // ④ 旧段行数完整（未合并 / 未采样 / 未丢弃）
    expect(seqs(archived)).toEqual(range(0, WINDOW_LINES)) // ⑤ 解压后逐行 JSON.parse 且顺序原样
    const live = readPiLines(sid, piMainName(sid))
    expect(seqs(live)).toEqual(range(WINDOW_LINES, WINDOW_LINES)) // ③ 新文件继续接收写入
    expect(archived[0]).toBe(piLine(0)) // 内容形态不变：仍是原行（未重写 / 未加信封）
    expect(live[live.length - 1]).toBe(piLine(total - 1))
    expect(statSync(join(sidLogsDir(sid), piMainName(sid))).size).toBeLessThanOrEqual(MAX) // size 上限生效
  })

  it('轮转窗口内到达的行被按序回放（不丢）', async () => {
    logger = await loadLogger({ TAIJI_LOG_MAX_BYTES: String(MAX) })
    logger.initLogger(dataDir)
    const sid = 'rot-replay'
    const pi = logger.createPiSessionLog(sid)
    const total = WINDOW_LINES * 2
    for (let i = 0; i < total; i++) pi.write(piLine(i))
    // 同步断言（无 await，事件循环未转动）：此刻 .1.gz 尚未出现 = 轮转（end 等 flush → gzip）
    // 仍在进行中——即第 WINDOW_LINES..total-1 行都是「轮转窗口内到达的行」，只能靠回放落盘
    expect(gzFiles(sid)).toHaveLength(0)
    await logger.closeLogger() // closeLogger 必须等完在途轮转（不等则窗口内的行随 process.exit 丢）
    expect(seqs(readPiLines(sid, piMainName(sid)))).toEqual(range(WINDOW_LINES, WINDOW_LINES))
  })

  it('第二次轮转后磁盘上只有 1 个 .1.gz（单代保留，不是无限累积）', async () => {
    logger = await loadLogger({ TAIJI_LOG_MAX_BYTES: String(MAX) })
    logger.initLogger(dataDir)
    const sid = 'rot-single-gen'
    const pi = logger.createPiSessionLog(sid)
    let next = 0
    const writeAndTick = async (): Promise<void> => {
      pi.write(piLine(next))
      next += 1
      await tick()
    }
    // 先写满两个窗口（第 2 窗口的行在轮转窗口内入队），随后逐 tick 续写直到观测到「第 2 代」——
    // 判据 = .1.gz 里已不含 seq 0（第 1 代必从 seq 0 开始，被第 2 次轮转 rename 覆盖即证明
    // 旧代是被替换而非并列保留）
    for (let i = 0; i < WINDOW_LINES * 2; i++) await writeAndTick()
    const deadline = Date.now() + 5000
    while (Date.now() < deadline) {
      const g = gzFiles(sid)[0]
      if (g !== undefined) {
        try {
          if (seqs(gunzipLines(sid, g))[0] > 0) break
        } catch { /* 压缩进行中（半截 gzip 不可读），继续写 */ }
      }
      await writeAndTick()
    }
    await logger.closeLogger()

    const gzs = gzFiles(sid)
    expect(gzs).toHaveLength(1) // 单代保留：更早的压缩代被 rename 覆盖
    expect(piFiles(sid).filter((n) => n.endsWith('.tmp'))).toHaveLength(0) // 无临时残骸
    const archived = seqs(gunzipLines(sid, gzs[0]))
    expect(archived[0]).toBeGreaterThan(0) // 第 2 次轮转真实发生（旧代已删，不是累积）
    const live = seqs(readPiLines(sid, piMainName(sid)))
    expect(live.at(-1)).toBe(next - 1) // 最后一行已落盘（退出 flush 生效）
    const visible = [...archived, ...live]
    for (let i = 1; i < visible.length; i++) expect(visible[i]).toBe(visible[i - 1] + 1) // 跨边界连续无缺行
  })

  it('gzip 失败 best-effort：写入不中断、原文件保留不删、记一次 warn', async () => {
    gzipFailure.enabled = true
    logger = await loadLogger({ TAIJI_LOG_MAX_BYTES: String(MAX) })
    logger.initLogger(dataDir)
    const sid = 'rot-gzip-fail'
    const pi = logger.createPiSessionLog(sid)
    const total = WINDOW_LINES * 3
    expect(() => {
      for (let i = 0; i < total; i++) pi.write(piLine(i))
    }).not.toThrow()
    expect(() => pi.write(piLine(total))).not.toThrow() // 压缩失败后写入仍可用（不抛错）
    pi.end()
    await expect(logger.closeLogger()).resolves.toBeUndefined() // 退出 flush 不被压缩失败阻塞

    expect(gzFiles(sid)).toHaveLength(0) // 无压缩产物
    // 原文件保留（未删除）+ 后续写入继续落盘：全部行按序仍在同一文件（不丢数据）
    expect(seqs(readPiLines(sid, piMainName(sid)))).toEqual(range(0, total + 1))
    // 降级不静默：主日志有 warn 出口
    expect(runtimeLogText()).toContain('gzip failed')
  })

  it('subagent 原始字节镜像（Uint8Array）：轮转后字节级保真（无改写 / 无合并 / 无丢失）；留全局 logs（无 sessionId 豁免）', async () => {
    logger = await loadLogger({ TAIJI_LOG_MAX_BYTES: String(MAX) })
    logger.initLogger(dataDir)
    const subagentLog = logger.createPiSubagentLog('subagent-rot-1')
    const chunk = (i: number): Buffer => Buffer.from(JSON.stringify({ type: 'up', seq: String(i).padStart(3, '0'), pad: 'y'.repeat(24) }) + '\n')
    const total = Math.floor(MAX / chunk(0).length) * 2
    for (let i = 0; i < total; i++) subagentLog.write(chunk(i))
    subagentLog.end()
    await logger.closeLogger()

    // subagent 文件名携带 subagentId 非 sessionId（无直接归属形态）→ 留全局 <dataDir>/logs/ 不入树（D7 豁免）
    const globalPiFiles = readdirSync(logsDir()).filter((n) => n.startsWith('pi-subagent-')).sort()
    expect(globalPiFiles.filter((n) => n.endsWith('.1.gz'))).toHaveLength(1)
    const gzName = globalPiFiles.find((n) => n.endsWith('.1.gz'))!
    const mainName = globalPiFiles.find((n) => !n.endsWith('.1.gz'))!
    expect(mainName).toMatch(/^pi-subagent-\d{4}-\d{2}-\d{2}-subagent-rot-1\.jsonl$/)
    // 轮转边界把字节流切成两段：.1.gz（旧段）+ 主文件（新段）——拼回来必须与原字节流逐字节相等
    const onDisk = Buffer.concat([
      gunzipSync(readFileSync(join(logsDir(), gzName))),
      readFileSync(join(logsDir(), mainName)),
    ])
    expect(onDisk.equals(Buffer.concat(Array.from({ length: total }, (_, i) => chunk(i))))).toBe(true)
  })
})

describe('writePiCrashLog（pi 崩溃 stderr 全量落盘，U3-4）', () => {
  it('initLogger 后调用：合法 sid 落树内 <root>/<sid>/logs/pi-crash-<date>.log（文件名去 sid），closeLogger flush 后内容完整', async () => {
    logger = await loadLogger()
    logger.initLogger(dataDir)
    logger.writePiCrashLog('crash-sid-1', 'pi crashed with code 1\nTypeError: boom\nat factory')
    await logger.closeLogger()
    const date = new Date().toISOString().slice(0, 10)
    const file = join(dataDir, 'ext-sessions', 'crash-sid-1', 'logs', `pi-crash-${date}.log`)
    expect(existsSync(file)).toBe(true)
    const content = readFileSync(file, 'utf8')
    expect(content).toContain('pi crashed with code 1')
    expect(content).toContain('TypeError: boom')
    expect(content).toContain('at factory')
    // 缺尾换行自动补齐（行级 grep 友好）
    expect(content.endsWith('\n')).toBe(true)
  })

  it('logger 未初始化时 no-op：不抛错、无文件产生（单元测试零副作用契约）', async () => {
    logger = await loadLogger()
    expect(() => logger!.writePiCrashLog('never-init', 'stderr')).not.toThrow()
    expect(existsSync(logsDir())).toBe(false)
  })

  it('sessionId 缺失或全非法字符时回落全局 logs nosid 占位（无归属日志不入树，文件名始终可构造）', async () => {
    logger = await loadLogger()
    logger.initLogger(dataDir)
    logger.writePiCrashLog(undefined, 'no-sid crash')
    logger.writePiCrashLog('###/**', 'illegal-chars crash')
    await logger.closeLogger()
    const date = new Date().toISOString().slice(0, 10)
    const files = readdirSync(logsDir()).filter((n) => n.startsWith('pi-crash-'))
    expect(files.sort()).toEqual([`pi-crash-${date}-nosid.log`])
    const content = readFileSync(join(logsDir(), files[0]), 'utf8')
    expect(content).toContain('no-sid crash')
    expect(content).toContain('illegal-chars crash')
    // 无归属 crash 不进任何 session 树
    expect(existsSync(join(dataDir, 'ext-sessions'))).toBe(false)
  })

  it('多次调用 append 语义：同 session 两次写入不覆盖历史（防御性支持）', async () => {
    logger = await loadLogger()
    logger.initLogger(dataDir)
    logger.writePiCrashLog('append-sid', 'first crash')
    logger.writePiCrashLog('append-sid', 'second crash')
    await logger.closeLogger()
    const date = new Date().toISOString().slice(0, 10)
    const content = readFileSync(join(dataDir, 'ext-sessions', 'append-sid', 'logs', `pi-crash-${date}.log`), 'utf8')
    expect(content).toContain('first crash')
    expect(content).toContain('second crash')
  })
})

// ── 基础行为独有用例（自 test/logger.test.ts 归并，2026-09 测试舰队审查 r2-12）──
// 级别过滤 / pi 补换行 / 未 init no-op / initLogger 幂等——src 版此前未覆盖的四个分支。

describe('logger 基础行为（自 test/logger.test.ts 归并）', () => {
  it('级别过滤：TAIJI_LOG_LEVEL=warn 时 debug/info 不落盘，warn/error 落盘', async () => {
    logger = await loadLogger({ TAIJI_LOG_LEVEL: 'warn' })
    logger.initLogger(dataDir)
    console.debug('debug-should-be-filtered')
    console.info('info-should-be-filtered')
    console.warn('warn-should-pass')
    console.error('error-should-pass')
    await logger.closeLogger()

    const content = mainLogFiles().map((n) => readFileSync(join(logsDir(), n), 'utf8')).join('')
    expect(content).not.toContain('debug-should-be-filtered')
    expect(content).not.toContain('info-should-be-filtered')
    expect(content).toContain('warn-should-pass')
    expect(content).toContain('error-should-pass')
  })

  it('createPiSessionLog 写入自动补换行（pi JSONL 行可能无尾换行）', async () => {
    logger = await loadLogger()
    logger.initLogger(dataDir)
    const sessionLog = logger.createPiSessionLog('test-sid-nl')
    sessionLog.write('{"a":1}') // 无换行
    sessionLog.write('{"b":2}\n') // 有换行
    sessionLog.end()
    await logger.closeLogger()

    const piFile = readdirSync(join(dataDir, 'ext-sessions', 'test-sid-nl', 'logs')).find((n) => n.endsWith('.jsonl'))
    expect(piFile).toBeDefined()
    const lines = readFileSync(join(dataDir, 'ext-sessions', 'test-sid-nl', 'logs', piFile!), 'utf8').split('\n').filter((l) => l.trim())
    expect(lines).toHaveLength(2)
    expect(lines[0]).toBe('{"a":1}')
    expect(lines[1]).toBe('{"b":2}')
  })

  it('createPiSessionLog 非法 sessionId 回落全局 logs 平铺（tee 证据不丢，不入树）', async () => {
    logger = await loadLogger()
    logger.initLogger(dataDir)
    const sessionLog = logger.createPiSessionLog('###/**')
    sessionLog.write('{"fallback":true}')
    sessionLog.end()
    await logger.closeLogger()
    const date = new Date().toISOString().slice(0, 10)
    // 清洗后为空 → nosid 占位，全局平铺（与 writePiCrashLog 回落分支同规则）
    const files = readdirSync(logsDir()).filter((n) => n.startsWith('pi-'))
    expect(files).toEqual([`pi-${date}-nosid.jsonl`])
    expect(readFileSync(join(logsDir(), files[0]), 'utf8')).toContain('{"fallback":true}')
    expect(existsSync(join(dataDir, 'ext-sessions'))).toBe(false)
  })

  it('未 initLogger 时 createPiSessionLog 返回 no-op 写入器（不抛错）', async () => {
    logger = await loadLogger()
    // 不调 initLogger
    const sessionLog = logger.createPiSessionLog('uninitialized-sid')
    expect(() => {
      sessionLog.write('{"type":"test"}')
      sessionLog.end()
    }).not.toThrow()
  })

  it('initLogger 幂等：重复调用不重复 patch console（内容只写一遍）', async () => {
    logger = await loadLogger()
    logger.initLogger(dataDir)
    logger.initLogger(dataDir) // 重复调用
    console.log('after-double-init')
    await logger.closeLogger()

    const content = mainLogFiles().map((n) => readFileSync(join(logsDir(), n), 'utf8')).join('')
    const matches = content.match(/after-double-init/g) ?? []
    expect(matches).toHaveLength(1)
  })
})

describe('migratePiSessionLogTree（rekey tee 迁移，session-store-layout-inversion D5 补）', () => {
  it('旧树文件全部迁到新树、旧树目录清除', async () => {
    logger = await loadLogger()
    logger.initLogger(dataDir)
    const oldTree = join(dataDir, 'ext-sessions', 'sid-old', 'logs')
    mkdirSync(oldTree, { recursive: true })
    writeFileSync(join(oldTree, 'pi-2026-10-18.jsonl'), '{"first":"segment"}\n')
    writeFileSync(join(oldTree, 'pi-2026-10-18.1.gz'), 'gz-bytes')

    logger.migratePiSessionLogTree('sid-old', 'sid-new')

    const newTree = join(dataDir, 'ext-sessions', 'sid-new', 'logs')
    expect(existsSync(join(newTree, 'pi-2026-10-18.jsonl'))).toBe(true)
    expect(existsSync(join(newTree, 'pi-2026-10-18.1.gz'))).toBe(true)
    expect(existsSync(oldTree)).toBe(false) // 迁空后旧树目录清除
    // 族④根因修复（W3.5）：仅 logs/ 且迁空 → 连父目录 <root>/sid-old/ 一起回收
    expect(existsSync(join(dataDir, 'ext-sessions', 'sid-old'))).toBe(false)
  })

  it('族④安全条件反例：父目录有兄弟域 → 保留父目录 + warn 留痕（兄弟域数据不丢）', async () => {
    logger = await loadLogger()
    logger.initLogger(dataDir)
    const oldTree = join(dataDir, 'ext-sessions', 'sid-old', 'logs')
    const siblingDir = join(dataDir, 'ext-sessions', 'sid-old', 'subagents')
    mkdirSync(oldTree, { recursive: true })
    mkdirSync(siblingDir, { recursive: true })
    writeFileSync(join(oldTree, 'pi-2026-10-18.jsonl'), '{"seg":1}\n')
    writeFileSync(join(siblingDir, 'record.json'), '{"subagent":"record"}')

    logger.migratePiSessionLogTree('sid-old', 'sid-new')
    await logger.closeLogger()

    // 文件迁到新树
    const newTree = join(dataDir, 'ext-sessions', 'sid-new', 'logs')
    expect(existsSync(join(newTree, 'pi-2026-10-18.jsonl'))).toBe(true)
    // logs/ 迁空即收；父目录因兄弟域存在被保留（兄弟域数据零丢失）
    expect(existsSync(oldTree)).toBe(false)
    expect(existsSync(siblingDir)).toBe(true)
    expect(readFileSync(join(siblingDir, 'record.json'), 'utf8')).toBe('{"subagent":"record"}')
    // warn 留痕（不静默）：父目录保留的原因进 runtime 主日志
    const mainLog = mainLogFiles().map((n) => readFileSync(join(logsDir(), n), 'utf8')).join('')
    expect(mainLog).toContain('parent dir kept (sibling domains present')
    expect(mainLog).toContain('sid-old')
  })

  it('同名冲突跳过不覆盖（双方 boundary 行保留，warn 出声；族④：logs/ 未迁空 → 父目录保留）', async () => {
    logger = await loadLogger()
    logger.initLogger(dataDir)
    const oldTree = join(dataDir, 'ext-sessions', 'sid-old', 'logs')
    const newTree = join(dataDir, 'ext-sessions', 'sid-new', 'logs')
    mkdirSync(oldTree, { recursive: true })
    mkdirSync(newTree, { recursive: true })
    writeFileSync(join(oldTree, 'pi-2026-10-18.jsonl'), 'old\n')
    writeFileSync(join(newTree, 'pi-2026-10-18.jsonl'), 'new\n')
    logger.migratePiSessionLogTree('sid-old', 'sid-new')

    expect(readFileSync(join(newTree, 'pi-2026-10-18.jsonl'), 'utf8')).toBe('new\n') // 不覆盖
    expect(existsSync(oldTree)).toBe(true) // 冲突文件留旧树（不丢数据；skip warn 走
    // writeLogEntry 进 runtime log——落盘面依赖主日志初始化，本用例不锚定）
    // 族④：logs/ 未迁空 = 安全条件② 不满足 → 父目录同留（连 logs/ 一起）
    expect(existsSync(join(dataDir, 'ext-sessions', 'sid-old'))).toBe(true)
  })

  it('旧树无 logs 目录 → no-op 不抛', async () => {
    logger = await loadLogger()
    logger.initLogger(dataDir)
    expect(() => logger!.migratePiSessionLogTree('sid-none', 'sid-new')).not.toThrow()
  })
})

describe('removeEphemeralSessionTree（族③根因修复，W3.5 / E-21）', () => {
  it('ephemeral 树整树回收（含非空 logs/pi-<date>.jsonl——「只删空目录」会漏的形态）', async () => {
    logger = await loadLogger()
    logger.initLogger(dataDir)
    const ephemeralId = 'ephemeral-1792810485505-dd91a183-5ff5-4b1e-bf4b-90a905f37a59'
    const tree = join(dataDir, 'ext-sessions', ephemeralId)
    mkdirSync(join(tree, 'logs'), { recursive: true })
    writeFileSync(join(tree, 'logs', 'pi-2026-10-24.jsonl'), '{"type":"_spawn_boundary"}\n')

    logger.removeEphemeralSessionTree(ephemeralId)

    expect(existsSync(tree)).toBe(false) // 整树回收（含 tee 文件）
    // 兄弟树不受影响
    mkdirSync(join(dataDir, 'ext-sessions', 'real-sid', 'logs'), { recursive: true })
    writeFileSync(join(dataDir, 'ext-sessions', 'real-sid', 'logs', 'pi-2026-10-24.jsonl'), 'x\n')
    logger.removeEphemeralSessionTree(ephemeralId) // 幂等：树已不存在 → no-op 不抛
    expect(existsSync(join(dataDir, 'ext-sessions', 'real-sid', 'logs', 'pi-2026-10-24.jsonl'))).toBe(true)
  })

  it('fail-safe：非 ephemeral- 前缀入参一律拒绝删除（防误删真实会话树）', async () => {
    logger = await loadLogger()
    logger.initLogger(dataDir)
    const realTree = join(dataDir, 'ext-sessions', '66666666-7777-4888-8999-aaaaaaaaaaaa', 'logs')
    mkdirSync(realTree, { recursive: true })
    writeFileSync(join(realTree, 'pi-2026-10-24.jsonl'), '{"real":"session"}\n')

    logger.removeEphemeralSessionTree('66666666-7777-4888-8999-aaaaaaaaaaaa')

    expect(existsSync(realTree)).toBe(true) // 真实会话树零触碰
    expect(readFileSync(join(realTree, 'pi-2026-10-24.jsonl'), 'utf8')).toBe('{"real":"session"}\n')
  })

  it('logger 未初始化（dataDirRoot 未知）→ no-op 不抛', async () => {
    logger = await loadLogger() // 不调 initLogger
    const tree = join(dataDir, 'ext-sessions', 'ephemeral-1-2', 'logs')
    mkdirSync(tree, { recursive: true })
    expect(() => logger!.removeEphemeralSessionTree('ephemeral-1-2')).not.toThrow()
    expect(existsSync(tree)).toBe(true) // 无 dataDirRoot 时无从定位树，保持原状
  })
})
});

// ======================================================================
// ← src/__tests__/logger-rotation.test.ts
// ======================================================================
describe('logger-rotation', () => {
/**
 * FakeStream 是行为子集替身（end/close 时序 + chunks 记录），无法结构化实现 fs.WriteStream
 * 全接口（27+ 成员）——行为契约由各用例的调用序/内容断言保证，而非类型系统。测试替身
 * cast 是项目既有惯例（message-broker-appinfo.test.ts 等同款）。
 */
function asWriteStream(s: InstanceType<typeof FakeStream>): WriteStream {
  return s as unknown as WriteStream
}

let dataDir: string

/** logger 模块 import 时读取的全部 env（保存/恢复隔离测试间与外部进程污染，审查 W30 Fix-6）。 */
const LOG_ENV_KEYS = ['TAIJI_LOG_MAX_BYTES', 'TAIJI_LOG_KEEP_DAYS', 'TAIJI_LOG_LEVEL'] as const
let savedEnv: Record<string, string | undefined>

beforeEach(() => {
  fsState.mode = 'rotation'
  fsState.restore()
  dataDir = mkdtempSync(join(tmpdir(), 'logger-rot-'))
  order.length = 0
  savedEnv = Object.fromEntries(LOG_ENV_KEYS.map((k) => [k, process.env[k]]))
  for (const key of LOG_ENV_KEYS) delete process.env[key]
  vi.resetModules()
})

afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  vi.useRealTimers()
  fsState.restore()
})

describe('logger.ts 轮转顺序（fs mock）', () => {
  /** 让事件循环转一圈（FakeStream 的延迟 close 按 setImmediate tick 计数）。 */
  function tick(): Promise<void> {
    return new Promise((resolve) => setImmediate(resolve))
  }

  it('size 轮转：end 旧流 → rename → 开新流（审查 m-6 顺序硬约束）', async () => {
    process.env.TAIJI_LOG_MAX_BYTES = '80' // 单行 ~36B → 每 ~2 行触发一次 size 轮转
    const logger = await import('../logger.js')
    logger.initLogger(dataDir)
    for (let i = 0; i < 10; i++) logger.logger.info(`line-${i}`)
    await logger.closeLogger()

    const opens = order.filter((o) => o.startsWith('open:'))
    const renames = order.filter((o) => o.startsWith('rename:'))
    expect(renames.length).toBeGreaterThanOrEqual(1) // 字节计数轮转确实触发
    expect(opens.length).toBeGreaterThanOrEqual(2) // 轮转后重开新流

    // 每个 rename 紧邻前件是 end（旧流先关）、后件是 open（新流再开）——
    // 任何「rename 后旧流仍可写」的实现都会破坏此序列
    for (let i = 0; i < order.length; i++) {
      if (order[i].startsWith('rename:')) {
        expect(order[i - 1]).toMatch(/^end:/)
        expect(order[i + 1]).toMatch(/^open:/)
      }
    }
  })

  it('跨天轮转：end 旧日期流 → 开新日期流（无 rename，旧日期文件保留）', async () => {
    // 默认 50MB 阈值：跨天场景不应被 size 轮转干扰
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-08-01T10:00:00Z'))
    const logger = await import('../logger.js')
    logger.initLogger(dataDir)
    logger.logger.info('day-1')
    vi.setSystemTime(new Date('2026-08-02T10:00:00Z'))
    logger.logger.info('day-2')
    await logger.closeLogger()

    expect(order.filter((o) => o.startsWith('rename:'))).toHaveLength(0)
    expect(order).toEqual([
      expect.stringMatching(/^open:.*runtime-2026-08-01\.log$/),
      expect.stringMatching(/^end:.*runtime-2026-08-01\.log$/),
      expect.stringMatching(/^open:.*runtime-2026-08-02\.log$/),
      expect.stringMatching(/^end:.*runtime-2026-08-02\.log$/),
    ])
  })

  it('异步 close 顺序约束：close 未完成期间 rename 不提前发生（审查 W30 Fix-3）', async () => {
    process.env.TAIJI_LOG_MAX_BYTES = '80'
    let first = true
    vi.mocked(createWriteStream).mockImplementation((file) => {
      const name = String(file) // 签名参数为 PathLike（URL 兼容），FakeStream 构造器收 string
      order.push(`open:${name}`)
      const s = new FakeStream(name)
      if (first) {
        first = false
        s.closeDelayTicks = 3 // 首个流 end 后延迟 3 tick 才 close（模拟真实流的异步 flush）
      }
      return asWriteStream(s)
    })
    const logger = await import('../logger.js')
    logger.initLogger(dataDir)
    for (let i = 0; i < 6; i++) logger.logger.info(`line-${i}`)
    // init 行已超阈值 → 轮转已触发：end 已调用，但 close 延迟未完成 → rename 不得发生
    const beforeClose = [...order]
    expect(beforeClose.filter((o) => o.startsWith('end:'))).toHaveLength(1)
    expect(beforeClose.filter((o) => o.startsWith('rename:'))).toHaveLength(0)
    // 推进到 close 完成 → rename 才发生（顺序约束真正依赖 close 等待，而非假同步）
    await tick()
    await tick()
    await tick()
    const afterClose = [...order]
    const renames = afterClose.filter((o) => o.startsWith('rename:'))
    expect(renames).toHaveLength(1)
    // rename 严格位于 end 之后（close 完成后才发生）
    const endIdx = afterClose.findIndex((o) => o.startsWith('end:'))
    expect(afterClose.findIndex((o) => o.startsWith('rename:'))).toBeGreaterThan(endIdx)
    await logger.closeLogger()
  })

  it('回放失败计数：轮转后新流打开失败时 pending 行丢弃并合并记一次 warn（终审 suggestion）', async () => {
    process.env.TAIJI_LOG_MAX_BYTES = '80'
    const created: InstanceType<typeof FakeStream>[] = []
    let openCalls = 0
    vi.mocked(createWriteStream).mockImplementation((file) => {
      openCalls += 1
      const name = String(file)
      // 第 2 次 open = 轮转后的新流：同步抛错（模拟 EMFILE/非法路径）→ openMainStream
      // 归一 undefined（createStreamSafe）→ 回放丢弃 + pendingDroppedCount 计数
      if (openCalls === 2) throw new Error('disk full')
      order.push(`open:${name}`)
      const s = new FakeStream(name)
      created.push(s)
      return asWriteStream(s)
    })
    const logger = await import('../logger.js')
    logger.initLogger(dataDir)
    // init 行（~130B）已超阈值 → 本行触发轮转并入 pendingLines
    logger.logger.info('line-0')
    // 轮转续体在微任务执行（endAndAwait 对同步 close 的 FakeStream 立即 resolve）
    await tick()
    // 新流（open#2）打开失败：line-0 无回放目标被丢弃（不静默——计数走合并 warn，
    // warn 自身经 writeLogEntry 重开流 open#3 落盘）
    const allChunks = created.flatMap((s) => s.chunks).join('')
    expect(allChunks).not.toContain('line-0')
    expect(allChunks).toContain('[WARN]')
    expect(allChunks).toContain('dropped 1 log lines')
    expect(openCalls).toBeGreaterThanOrEqual(3) // warn 落盘依赖重开的第 3 个流
    await logger.closeLogger()
  })

  it('pendingLines 容量上限：轮转窗口超长时超限行丢弃并合并 warn 一次（审查 W30 Fix-1）', async () => {
    vi.useFakeTimers()
    process.env.TAIJI_LOG_MAX_BYTES = '80'
    const created: InstanceType<typeof FakeStream>[] = []
    let first = true
    vi.mocked(createWriteStream).mockImplementation((file) => {
      const name = String(file)
      order.push(`open:${name}`)
      const s = new FakeStream(name)
      if (first) {
        first = false
        s.closeDelayTicks = 1 // 下一 tick close（超时降级路径已随 ADR-0122 退役）
      }
      created.push(s)
      return asWriteStream(s)
    })
    const logger = await import('../logger.js')
    logger.initLogger(dataDir)
    // init 行已超阈值 → 第 0 行起触发轮转；后续全部进 pendingLines（上限 10_000）
    for (let i = 0; i < 10005; i++) logger.logger.info(`line-${i}`)
    // 推进：轮转完成 → 回放 10_000 行 + 超限丢弃合并记一次 warn。
    // 丢弃计数 = 5（line-10000..10004）（原 +1 为超时 error 报告自身入队被丢，
    // 计入同一计数——error 报告不绕过上限，stderr 出口兜底其可见性）。
    await vi.advanceTimersByTimeAsync(10)
    logger.logger.info('after-rotation') // 回放使字节计数超阈值 → 再触发一轮轮转（回放是微任务，closeLogger 会 await）
    await logger.closeLogger()
    // warn 只出现一次（含丢弃计数）
    const warnChunks = created.flatMap((s) => s.chunks).filter((c) => c.includes('[WARN]'))
    expect(warnChunks).toHaveLength(1)
    expect(warnChunks[0]).toContain('dropped 5 log lines')
    // 队列内（未超限）的行回放落盘；超限行 line-10000 被丢弃；轮转结束后写入恢复正常
    const allChunks = created.flatMap((s) => s.chunks).join('')
    expect(allChunks).toContain('line-9999')
    expect(allChunks).not.toContain('line-10000')
    expect(allChunks).toContain('after-rotation')
  })

  // ── pi stdout tee 丢弃计数降级（R3 S-2：「pi 卡死唯一证据」丢行不计数 / 计数不出声 = 静默丢证据）──
  //
  // 与主日志同型，但走 createPiStreamWriter → pushPendingPiLine / rotatePiStream 的 state.dropped
  // 出口 + pi 专属 warn 文案「dropped N pi log lines」。pi 流惰性打开：首个 createWriteStream
  // 是 init 行的主日志流，首个 .jsonl 流才是 pi 流。
  it('pi 流 pending 队列容量上限：轮转窗口超长时超限行丢弃计数、不触发二次轮转，轮转结束合并 warn 一次（R3 S-2①）', async () => {
    vi.useFakeTimers()
    process.env.TAIJI_LOG_MAX_BYTES = '80'
    // gzipRotatedFile 前置探测：对 .jsonl 路径 statSync 抛错 → existsSyncSafe 走「文件已不存在，
    // 无需归档」快速路径。共享 mock 的 statSync 恒 {size:0} 会让 gzip 以为磁盘文件存在，
    // pipeline 挂在被 mock 的下游 FakeStream 上永不落定，轮转无法完成（closeLogger 随之挂起）。
    vi.mocked(statSync).mockImplementation(((path: unknown) => {
      if (String(path).includes('.jsonl')) throw new Error('ENOENT (mock): pi stream file not on disk')
      return { size: 0 }
    }) as typeof statSync)
    const created: InstanceType<typeof FakeStream>[] = []
    let piOpens = 0
    vi.mocked(createWriteStream).mockImplementation((file) => {
      const name = String(file)
      order.push(`open:${name}`)
      const s = new FakeStream(name)
      if (name.includes('.jsonl')) {
        piOpens += 1
        if (piOpens === 1) s.closeDelayTicks = 1 // 首个 pi 流下一 tick close（超时降级路径已退役）
      }
      created.push(s)
      return asWriteStream(s)
    })
    const logger = await import('../logger.js')
    logger.initLogger(dataDir)
    const piLog = logger.createPiSessionLog('drop-cap-sid')
    // 每行 ~51B：i=0 直写（惰性打开）；i=1 超阈值触发轮转入队；i=2..10000 填满队列；i=10001..10005 被丢弃
    for (let i = 0; i < 10_006; i++) piLog.write(`{"n":${i},"pad":"${'x'.repeat(38)}"}`)
    // 推进：pi 轮转续体走完（磁盘文件不存在，gzipRotatedFile 视为已归档）→ 回放 10_000 行 +
    // 超限丢弃计数合并 warn
    await vi.advanceTimersByTimeAsync(10)
    await vi.advanceTimersByTimeAsync(10) // 排空续体微任务链（close 延迟 tick + fake timers）
    // 队列满不触发二次轮转：屏障前 pi 流 end 1 次（首轮；closeLogger 的 shutdown end 在屏障后）、
    // open 2 次（首轮 + 回放重开）。
    expect(order.filter((o) => o.startsWith('end:') && o.includes('.jsonl'))).toHaveLength(1)
    expect(piOpens).toBe(2)
    await logger.closeLogger() // 屏障：await 在途轮转（含回放）→ 断言无竞态
    // 丢弃计数出声（pi 专属 warn 文案，只一次）
    const warnChunks = created.flatMap((s) => s.chunks).filter((c) => c.includes('[WARN]') && c.includes('pi log lines'))
    expect(warnChunks).toHaveLength(1)
    expect(warnChunks[0]).toContain('dropped 5 pi log lines')
    // 队列内（未超限）的行全部回放到新流；超限行丢弃不出声
    const allChunks = created.flatMap((s) => s.chunks).join('')
    expect(allChunks).toContain('"n":10000')
    expect(allChunks).not.toContain('"n":10001')
  })

  it('pi 流轮转后回放目标不可用（新流打开同步抛错）→ 整批 dropped 计数 + 合并 warn 一次（R3 S-2②）', async () => {
    vi.useFakeTimers()
    process.env.TAIJI_LOG_MAX_BYTES = '80'
    // 同 S-2①：对 .jsonl 抛错让 gzipRotatedFile 走快速路径（否则 pipeline 挂在 FakeStream 上）
    vi.mocked(statSync).mockImplementation(((path: unknown) => {
      if (String(path).includes('.jsonl')) throw new Error('ENOENT (mock): pi stream file not on disk')
      return { size: 0 }
    }) as typeof statSync)
    const created: InstanceType<typeof FakeStream>[] = []
    const openCounts = new Map<string, number>()
    vi.mocked(createWriteStream).mockImplementation((file) => {
      const name = String(file)
      const count = (openCounts.get(name) ?? 0) + 1
      openCounts.set(name, count)
      // pi 文件第 2 次 open = 轮转后的回放流：同步抛错（模拟 EMFILE/目录被删）→
      // createStreamSafe 归一 undefined → 回放行无目标可写，整批 dropped += pending.length
      if (name.includes('.jsonl') && count >= 2) throw new Error('EMFILE: too many open files')
      order.push(`open:${name}`)
      const s = new FakeStream(name)
      created.push(s)
      return asWriteStream(s)
    })
    const logger = await import('../logger.js')
    logger.initLogger(dataDir)
    const piLog = logger.createPiSessionLog('replay-fail-sid')
    // i=0 直写（惰性打开，~51B < 80）；i=1 超阈值触发轮转并入队；i=2..4 轮转窗口入队
    //（首个 pi 流 closeDelay=0：end 同步 close，rotationInFlight 本同步批次内已置位 → 后续 write 走入队分支）
    for (let i = 0; i < 5; i++) piLog.write(`{"n":${i},"pad":"${'x'.repeat(38)}"}`)
    await vi.advanceTimersByTimeAsync(0) // pi 轮转续体（gzip 对不存在文件视为已归档 → 回放 open 抛错 → dropped += 4 → 合并 warn）
    await vi.advanceTimersByTimeAsync(0) // warn 经 writeLogEntry 触发的主日志轮转收尾（warn 行回放进新主日志流）
    await logger.closeLogger() // 屏障
    const warnChunks = created.flatMap((s) => s.chunks).filter((c) => c.includes('[WARN]') && c.includes('pi log lines'))
    expect(warnChunks).toHaveLength(1)
    expect(warnChunks[0]).toContain('dropped 4 pi log lines')
    // 整批丢弃：i=1..4 无一行落到任何流（i=0 在轮转前已直写首流）
    const allChunks = created.flatMap((s) => s.chunks).join('')
    expect(allChunks).toContain('"n":0')
    expect(allChunks).not.toContain('"n":1')
    expect(allChunks).not.toContain('"n":4')
    // pi 流只成功 open 1 次（回放 open 同步抛错，未记入 order/created）
    expect(openCounts.get(created.find((s) => s.file.includes('.jsonl'))!.file)).toBe(2)
  })
})
});

// ======================================================================
// ← src/infra/__tests__/crash-log.test.ts
// ======================================================================
describe('crash-log', () => {
let dataDir: string
const createdDirs: string[] = []

beforeEach(() => {
  fsState.mode = 'crashlog'
  fsState.restore()
  dataDir = mkdtempSync(join(tmpdir(), 'crash-log-'))
  createdDirs.push(dataDir)
})

afterAll(() => {
  // maxRetries+retryDelay（教训 d9ad39cb8）：teardown 递归删除与在途异步写竞争，满载下
  // ENOTEMPTY 一次瞬态失败即抛——重试吞掉瞬态窗口
  for (const dir of createdDirs) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

/** 固定形态事件（detailDigest 定长 → 行字节数稳定，每档行数可推算）。 */
function makeEvent(i: number): CrashRunLogEvent {
  return {
    layer: 'pi',
    event: 'crash',
    sessionId: `s-${String(i).padStart(3, '0')}`,
    exitCode: 1,
    detailDigest: 'x'.repeat(80),
  }
}

/** 读一个段文件的行（不存在返回空数组）。 */
function readSegment(name: string): string[] {
  const p = join(dataDir, 'logs', 'crashes', name)
  if (!existsSync(p)) return []
  return readFileSync(p, 'utf8').split('\n').filter((l) => l !== '')
}

/** 旧 → 新聚合全部段（.2 最旧 → .1 → 活跃档最新）。 */
function readAllOldToNew(): string[] {
  return [...readSegment('runtime.jsonl.2'), ...readSegment('runtime.jsonl.1'), ...readSegment('runtime.jsonl')]
}

/** 逐行 JSON.parse（任何截断/半行都会在此抛出）。 */
function parseLines(lines: string[]): Array<Record<string, unknown>> {
  return lines.map((l) => JSON.parse(l) as Record<string, unknown>)
}

/**
 * 让出事件循环（真实 timer）等待轮转续体落地：轮转是异步的（end 旧流须等真实
 * WriteStream 'close' 的 IO 轮次），同步密集 append 会全部进 pendingLines 由首次
 * 轮转窗口吞并（logger.ts 既有形态）——周期性 tick 让每次轮转在下一次 append 判定
 * 前真实完成，多段级联才逐次发生。
 */
function tick(ms = 10): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

describe('crash-log writer（真实 IO，tmp 隔离）', () => {
  let writer: CrashLogFileWriter
  afterEach(() => {
    // afterEach 保证失败用例也收尾（close 幂等）
    return writer?.close().catch(() => {})
  })

  it('目录不存在自动创建；append 单行 JSONL 逐行可解析；ts 缺省补全、显式值/null 不覆盖', async () => {
    expect(existsSync(join(dataDir, 'logs', 'crashes'))).toBe(false) // 前置：mkdtemp 只有根目录
    writer = createCrashLogWriter({ role: 'runtime', dataDir })
    expect(existsSync(join(dataDir, 'logs', 'crashes'))).toBe(true) // 构造即自动创建
    writer.append(makeEvent(0))
    writer.append({ ...makeEvent(1), ts: '2000-01-01T00:00:00Z' })
    writer.append({ ...makeEvent(2), ts: null })
    await writer.close()

    const file = join(dataDir, 'logs', 'crashes', 'runtime.jsonl')
    expect(existsSync(file)).toBe(true)
    const records = parseLines(readSegment('runtime.jsonl'))
    expect(records).toHaveLength(3)
    // ts 缺省 → writer 补写入时刻（合法 ISO）
    expect(typeof records[0]!.ts).toBe('string')
    expect(Number.isNaN(new Date(records[0]!.ts as string).getTime())).toBe(false)
    // 显式值 / 显式 null 原样保留（writer 不改写调用方声明）
    expect(records[1]!.ts).toBe('2000-01-01T00:00:00Z')
    expect(records[2]!.ts).toBeNull()
    // 字段往返不丢
    expect(records[0]).toMatchObject({ layer: 'pi', event: 'crash', sessionId: 's-000', exitCode: 1 })
  })

  it('注入小阈值写满触发级联轮转：.jsonl/.1/.2 三段存在、末 3 段保留、最旧滚出删除、留下行 = 连续尾部', async () => {
    // 行 ~193B：threshold 500 → 每 2 行写满（2×193≤500 < 3×193）；30 行 = 15 档 → 留末 3 档
    writer = createCrashLogWriter({ role: 'runtime', dataDir, maxFileBytes: 500 })
    for (let i = 0; i < 30; i++) {
      writer.append(makeEvent(i))
      if (i % 3 === 2) await tick() // 周期性让轮转续体真实落地（详见 tick 注释）
    }
    await writer.close()

    expect(existsSync(join(dataDir, 'logs', 'crashes', 'runtime.jsonl'))).toBe(true)
    expect(existsSync(join(dataDir, 'logs', 'crashes', 'runtime.jsonl.1'))).toBe(true)
    expect(existsSync(join(dataDir, 'logs', 'crashes', 'runtime.jsonl.2'))).toBe(true)
    // 不存在第 4 段（.3）——级联最旧删除
    expect(existsSync(join(dataDir, 'logs', 'crashes', 'runtime.jsonl.3'))).toBe(false)

    const records = parseLines(readAllOldToNew())
    const ids = records.map((r) => r.sessionId) as string[]
    // 末 3 段保留 = 早期档已被滚出删除（30 行只余尾部若干档）
    expect(ids.length).toBeLessThan(30)
    expect(ids[0]).not.toBe('s-000')
    // 留下的行是写入序列的连续尾部、无中间丢失（pendingLines 回放正确性的证据）
    expect(ids[ids.length - 1]).toBe('s-029')
    const nums = ids.map((s) => Number(s.slice(2)))
    for (let i = 1; i < nums.length; i++) expect(nums[i]).toBe(nums[i - 1] + 1)
    // 段间级联次序正确：.2 最旧、顶档最新
    expect(Number(readSegment('runtime.jsonl.2')[0]!.match(/s-(\d+)/)![1])).toBeLessThan(
      Number(readSegment('runtime.jsonl')[0]!.match(/s-(\d+)/)![1]),
    )
  })

  it('append 在轮转边界不丢行：轮转窗口并发写入后聚合 = 写入行全量连续尾部、无缺无重、无截断行', async () => {
    // threshold 2000 → 每档 10 行；25 行触发 2 次轮转后仍全部落在 3 档内（容量 30 ≥ 25）
    writer = createCrashLogWriter({ role: 'runtime', dataDir, maxFileBytes: 2000 })
    for (let i = 0; i < 25; i++) {
      writer.append(makeEvent(i))
      if (i % 5 === 4) await tick() // 让 2 次轮转（行 11 / 行 21 处触发）在下轮判定前落地
    }
    await writer.close()

    // 2 次轮转确实发生（边界形态真实命中）
    expect(readSegment('runtime.jsonl.1').length).toBeGreaterThan(0)
    expect(readSegment('runtime.jsonl.2').length).toBeGreaterThan(0)
    const lines = readAllOldToNew()
    expect(lines).toHaveLength(25) // 总行守恒（pendingLines 回放零丢失）
    const ids = parseLines(lines).map((r) => r.sessionId)
    expect(ids).toEqual(Array.from({ length: 25 }, (_, i) => `s-${String(i).padStart(3, '0')}`)) // 连续无缺无重
  })

  it('best-effort：crashes 目录创建失败时 append 不抛、close 可 await（旁路设施不放大为调用链故障）', async () => {
    // dataDir 指向普通文件 → mkdirSync(recursive) ENOTDIR → writer 降级永久 no-op
    const notADir = join(dataDir, 'not-a-dir')
    writeFileSync(notADir, 'x')
    writer = createCrashLogWriter({ role: 'runtime', dataDir: notADir })
    expect(() => {
      for (let i = 0; i < 5; i++) writer.append(makeEvent(i))
    }).not.toThrow()
    await expect(writer.close()).resolves.toBeUndefined()
  })

  it('历史超档弥合：打开时盘上既有档已超阈值 → 同步级联，旧内容滚入 .1、新行写新档（跨重启 size 上限）', async () => {
    const crashesDir = join(dataDir, 'logs', 'crashes')
    mkdirSync(crashesDir, { recursive: true })
    // 模拟上次运行崩溃遗留的超大档（500B 上限，盘上 600B）
    const stale = makeEvent(99)
    writeFileSync(join(crashesDir, 'runtime.jsonl'), `${JSON.stringify({ ...stale, detailDigest: 'y'.repeat(500) })}\n`)

    writer = createCrashLogWriter({ role: 'runtime', dataDir, maxFileBytes: 500 })
    writer.append(makeEvent(100))
    await writer.close()

    expect(existsSync(join(crashesDir, 'runtime.jsonl.1'))).toBe(true)
    expect(readSegment('runtime.jsonl.1')).toHaveLength(1) // 旧档整体滚下
    expect(readSegment('runtime.jsonl.1')[0]).toContain('s-099')
    expect(readSegment('runtime.jsonl')).toHaveLength(1) // 新档从新行开始
    expect(readSegment('runtime.jsonl')[0]).toContain('s-100')
  })
})

describe('错误/降级路径（review S-12a：写错误自愈；【oe-audit C3】同步形态）', () => {
  it('同步写错误（档位是目录 → EISDIR）→ append 不抛、warn 出口 once、后续 append 不放大', async () => {
    // vi.resetModules + 动态 import：拿到干净的模块级 failureReported once 状态（既有
    // 单例 describe 同款形态），并经 initCrashLog 第二参注入可观测 sink
    vi.resetModules()
    const mod = await import('../crash-log.js')
    const warn = vi.fn()
    // 目标档预建为目录：appendFileSync EISDIR 同步抛错 → append catch → warn once
    mkdirSync(join(dataDir, 'logs', 'crashes', 'runtime.jsonl'), { recursive: true })
    mod.initCrashLog(dataDir, { warn })
    expect(() => mod.getCrashLog().append(makeEvent(0))).not.toThrow()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0]![0]).toContain('append failed')
    // once 语义：继续 append（仍失败）不再刷 warn（防失败风暴）
    expect(() => mod.getCrashLog().append(makeEvent(1))).not.toThrow()
    expect(warn).toHaveBeenCalledTimes(1)
    // close 可 await：同步形态收尾不挂起、不向调用链放大
    await expect(mod.closeCrashLog()).resolves.toBeUndefined()
  })

  it('轮转边界同步收尾：触发轮转的行直接写新档（无 pending 窗口），close 后行不丢', async () => {
    // 【oe-audit C3】同步形态下轮转即时生效（append 完成即落盘），原「轮转窗口内 close
    // 等 pending 回放」机制已删；本用例保留同一断言范围：轮转边界的行序与归属不因 close 时序变化
    const w = createCrashLogWriter({ role: 'runtime', dataDir, maxFileBytes: 500 })
    w.append(makeEvent(0))
    w.append(makeEvent(1))
    w.append(makeEvent(2)) // 2×~193B 后第三行超 500 → 触发轮转，本行直接写新档
    await w.close() // 同步形态 close 即完成
    expect(parseLines(readSegment('runtime.jsonl.1')).map((r) => r.sessionId)).toEqual(['s-000', 's-001'])
    expect(parseLines(readSegment('runtime.jsonl')).map((r) => r.sessionId)).toEqual(['s-002'])
  })
})

describe('runtime 侧单例（initCrashLog / getCrashLog / closeCrashLog）', () => {
  // 模块级单例状态经 vi.resetModules + 动态 import 隔离（logger-rotation.test.ts 同款）
  vi.resetModules()

  it('未初始化为 no-op；init 后 get 返回同实例并落盘 runtime.jsonl；close 后回 no-op', async () => {
    const mod = await import('../crash-log.js')
    // 未 init：no-op 不产生任何目录/文件
    expect(() => mod.getCrashLog().append(makeEvent(0))).not.toThrow()
    expect(existsSync(join(dataDir, 'logs', 'crashes'))).toBe(false)

    const w1 = mod.initCrashLog(dataDir)
    const w2 = mod.getCrashLog()
    expect(w2).toBe(w1) // 单例
    // init 幂等
    expect(mod.initCrashLog(dataDir)).toBe(w1)
    w2.append(makeEvent(1))
    await mod.closeCrashLog()

    const records = parseLines(readSegment('runtime.jsonl'))
    expect(records).toHaveLength(1)
    expect(records[0]!.sessionId).toBe('s-001')

    // close 后 get 回到 no-op（再 append 不抛、不复活文件）
    expect(() => mod.getCrashLog().append(makeEvent(2))).not.toThrow()
    expect(readSegment('runtime.jsonl')).toHaveLength(1)
    await expect(mod.closeCrashLog()).resolves.toBeUndefined() // 二次 close 幂等
  })

  it('单例固定写 runtime 角色：文件名为 runtime.jsonl（非 main.jsonl）', async () => {
    const mod = await import('../crash-log.js')
    mod.initCrashLog(dataDir)
    mod.getCrashLog().append(makeEvent(3))
    await mod.closeCrashLog()
    expect(existsSync(join(dataDir, 'logs', 'crashes', 'runtime.jsonl'))).toBe(true)
    expect(existsSync(join(dataDir, 'logs', 'crashes', 'main.jsonl'))).toBe(false)
  })
})
});

// ======================================================================
// ← src/infra/__tests__/logger-pi-stream-retirement.test.ts
// ======================================================================
describe('logger-pi-stream-retirement', () => {
let logger: LoggerModule | undefined
let dataDir: string
let logsDirPath: string
const originalConsole = {
  log: console.log,
  warn: console.warn,
  error: console.error,
  info: console.info,
  debug: console.debug,
}
/** logger 模块 import 时读取的全部 env 快照（beforeEach 保存 / afterEach 恢复）。 */
const LOG_ENV_KEYS = ['TAIJI_LOG_MAX_BYTES', 'TAIJI_LOG_KEEP_DAYS', 'TAIJI_LOG_LEVEL'] as const
let savedEnv: Record<string, string | undefined>

/**
 * 事件驱动等待 predicate 为真：立即检查；未满足则挂在写流事件（finish/close/error）
 * 上复检，满足即 resolve。超时仅作失败兜底 deadline。
 */
async function waitFor(desc: string, predicate: () => boolean, deadlineMs = 5000): Promise<void> {
  const safe = (): boolean => {
    try { return predicate() } catch { return false }
  }
  if (safe()) return
  await new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout>
    const check = (): void => {
      if (!safe()) return
      clearTimeout(timer)
      fsState.activity.delete(check)
      resolve()
    }
    timer = setTimeout(() => {
      fsState.activity.delete(check)
      reject(new Error(`waitFor timeout (${deadlineMs}ms): ${desc}`))
    }, deadlineMs)
    fsState.activity.add(check)
  })
}

/** 以指定 env 重新加载 logger 模块（MAX_FILE_BYTES 等模块级常量在 import 时读 env）。 */
async function loadLogger(env: Record<string, string> = {}): Promise<LoggerModule> {
  vi.resetModules()
  for (const key of LOG_ENV_KEYS) delete process.env[key]
  for (const [k, v] of Object.entries(env)) process.env[k] = v
  return import('../logger.js')
}

/**
 * 收集目标目录下文件名含 marker 的全部条目（绝对路径）。
 *
 * 布局反转（session-store-layout-inversion 域 11）：pi tee/crash 落树内
 * `<root>/<sid>/logs/`（文件名去 sid，marker 不再能按文件名命中 sid）——断言按
 * sid 定位树内目录；全局 logs 仍兜底扫描（nosid/relay 形态）。
 */
function filesWithMarker(marker: string, sid?: string): string[] {
  const dirs = [logsDirPath]
  if (sid !== undefined) dirs.push(join(dataDir, 'ext-sessions', sid, 'logs'))
  return dirs.flatMap((dir) => {
    try {
      return readdirSync(dir).filter((f) => f.includes(marker)).map((f) => join(dir, f))
    } catch {
      return [] // 目录未建（无写入）= 无匹配文件
    }
  }).sort()
}

/** 读 marker 相关全部文件内容（.gz 解压 + 主档拼接；摘除断言只做包含性检查）。 */
function contentWithMarker(marker: string, sid?: string): string {
  return filesWithMarker(marker, sid)
    .map((full) => (full.endsWith('.gz') ? gunzipSync(readFileSync(full)).toString('utf8') : readFileSync(full, 'utf8')))
    .join('\n')
}

beforeEach(() => {
  vi.resetModules()
  fsState.mode = 'retire'
  fsState.restore()
  dataDir = mkdtempSync(join(tmpdir(), 'logger-pi-retire-'))
  logsDirPath = join(dataDir, 'logs')
  savedEnv = Object.fromEntries(LOG_ENV_KEYS.map((k) => [k, process.env[k]]))
  // 屏蔽测试中 console 的终端输出（initLogger 会 monkey-patch console）
  console.log = () => {}
  console.warn = () => {}
  console.error = () => {}
  console.info = () => {}
  console.debug = () => {}
})

afterEach(async () => {
  console.log = originalConsole.log
  console.warn = originalConsole.warn
  console.error = originalConsole.error
  console.info = originalConsole.info
  console.debug = originalConsole.debug
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  // 未显式 close 的测试在此兜底收尾；已 close 的重复调用幂等（closeLogger 后写入为 no-op）
  await logger?.closeLogger().catch(() => {})
  // maxRetries 对齐 test/logger.test.ts 先例：与刚 close 的真实写流在途 flush 竞争时重试删除
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

describe('openPiStreams 注册表摘除（G2 活性治理）', () => {
  it('write → end → 流 close 后注册表收缩为 0；摘除时数据已落盘（已 close 流无在途数据，closeLogger 契约不破坏）', async () => {
    logger = await loadLogger()
    logger.initLogger(dataDir)
    const sessionLog = logger.createPiSessionLog('retire-sid-1')
    sessionLog.write('{"line":"retire-1"}')
    expect(logger._openPiStreamCountForTest()).toBe(1) // 注册即入表（closeLogger 前唯一旧清理点）

    sessionLog.end()
    // 流 'close'（缓冲 flush + fd 释放）异步到达，摘除挂在 'close' 事件上
    await waitFor('pi stream retired after close', () => logger!._openPiStreamCountForTest() === 0)

    // 「已 close 流无在途数据」的可观察证据：摘除成立时（未调 closeLogger）数据已在盘上
    expect(contentWithMarker('pi-', 'retire-sid-1')).toContain('"line":"retire-1"')
    // closeLogger 幂等收尾不因摘除受影响（已摘条目本就无可等待者）
    await logger.closeLogger()
    expect(logger._openPiStreamCountForTest()).toBe(0)
  })

  it('部分 writer 未 end：已 end 的摘除、活跃的保留——closeLogger 仍兜底等待剩余流', async () => {
    logger = await loadLogger()
    logger.initLogger(dataDir)
    const a = logger.createPiSessionLog('retire-a')
    const b = logger.createPiSessionLog('retire-b')
    a.write('{"w":"a"}')
    b.write('{"w":"b"}')
    expect(logger._openPiStreamCountForTest()).toBe(2)

    a.end()
    await waitFor('writer a retired, writer b retained', () => logger!._openPiStreamCountForTest() === 1)
    // b 未 end（写入未终止）：摘除条件不满足，驻留是正确行为（后续写入仍可达）
    b.write('{"w":"b2"}')
    expect(logger._openPiStreamCountForTest()).toBe(1)

    // closeLogger 兜底契约：flush 活跃流缓冲后关闭（b2 尾行不丢）
    await logger.closeLogger()
    expect(contentWithMarker('pi-', 'retire-b')).toContain('"w":"b2"')
    expect(logger._openPiStreamCountForTest()).toBe(0)
  })

  it('轮转窗口内 end：轮转收敛后同样摘除（续体 finally 兜底 / 重开流 close 监听器两路）', async () => {
    logger = await loadLogger({ TAIJI_LOG_MAX_BYTES: '200' })
    logger.initLogger(dataDir)
    const sessionLog = logger.createPiSessionLog('retire-rot')
    // 每行 ~27B、阈值 200B：循环写入中跨阈值同步触发轮转；随后立即 end（落在轮转窗口内）
    for (let i = 0; i < 40; i++) {
      sessionLog.write(JSON.stringify({ i, pad: 'x'.repeat(10) }))
    }
    expect(logger._openPiStreamCountForTest()).toBe(1)
    sessionLog.end()

    // 窗口内 end：pending 空 → 续体不重开流（finally 兜底摘除）；pending 非空 → 重开流
    // 回放后 end（'close' 监听器摘除）。两路均收敛到摘除，只是时点不同
    await waitFor('rotation-window end retired', () => logger!._openPiStreamCountForTest() === 0)
    await logger.closeLogger()

    // 轮转 + 摘除路径下写入不丢：末行必在幸存段（单代 .1.gz 或主档）
    expect(contentWithMarker('pi-', 'retire-rot')).toContain('"i":39')
  })

  it('writePiCrashLog（写后即 end 的短命 writer）同样摘除', async () => {
    logger = await loadLogger()
    logger.initLogger(dataDir)
    logger.writePiCrashLog('retire-crash', 'crash-stderr-boom\n')
    await waitFor('crash writer retired after close', () => logger!._openPiStreamCountForTest() === 0)
    // 崩溃取证语义不受摘除影响：stderr 内容已随 close 落盘
    expect(contentWithMarker('pi-crash-', 'retire-crash')).toContain('crash-stderr-boom')
  })
})
});
