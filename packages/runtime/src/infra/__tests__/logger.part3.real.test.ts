/** @real-impl src/infra/logger.ts, src/infra/system/uncaught-policy.ts */
/**
 * pi tee size 轮转 / uncaught-policy 分级与逃逸取证（真实 IO，gated）。
 *
 * 机械合并产物（P5 落盘，bucket B18 part 3）：源单元见各节横幅。
 * 源文件保持原位不删（清理由收尾任务统一做）。
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, watch, writeFileSync, type FSWatcher } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import {
  appendProcessEscapeLog,
  isContainedStreamError,
  SAFE_STREAM_ERROR_CODES,
} from '../system/uncaught-policy.js'

// ======================================================================
// ← src/infra/__tests__/logger-tee-rotation.test.ts
// ======================================================================
describe('logger-tee-rotation', () => {
type LoggerModule = typeof import('../logger.js')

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

/** 让事件循环转一圈：WriteStream 异步 fd open / flush / close 在 tick 间完成（生产节奏）。 */
function tick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

/** 写入后等两个 tick：让在途 flush 完成，下一行写入前轮转窗口已收敛（确定性）。 */
async function settleWrite(): Promise<void> {
  await tick()
  await tick()
}

/**
 * 事件驱动等待 fs 状态成立：立即检查；未满足则监听目标目录的 fs 事件（rename/change
 * 即轮转产物落盘）复检，满足即 resolve。超时仅作失败兜底 deadline。
 */
async function waitForFileChange(
  desc: string,
  predicate: () => boolean,
  watchDirs: string[],
  deadlineMs = 5000,
): Promise<void> {
  const safe = (): boolean => {
    try { return predicate() } catch { return false }
  }
  if (safe()) return
  await new Promise<void>((resolve, reject) => {
    const watchers: FSWatcher[] = []
    let timer: ReturnType<typeof setTimeout>
    const cleanup = (): void => {
      clearTimeout(timer)
      for (const watcher of watchers) watcher.close()
    }
    const check = (): void => {
      if (!safe()) return
      cleanup()
      resolve()
    }
    timer = setTimeout(() => {
      cleanup()
      reject(new Error(`waitForFileChange timeout (${deadlineMs}ms): ${desc}`))
    }, deadlineMs)
    for (const dir of watchDirs) {
      try {
        watchers.push(watch(dir, { persistent: false }, () => check()))
      } catch {
        // 目录不存在：由超时兜底
      }
    }
    check()
  })
}

/**
 * 收集目标目录下文件名含 marker 的全部条目（绝对路径，排序）。
 *
 * 布局反转（session-store-layout-inversion 域 11）：session tee 落树内
 * `<root>/<sid>/logs/`（文件名去 sid，marker 不再能按文件名命中 sid）——断言按
 * sid 定位树内目录；全局 logs 仍兜底扫描（relay 等无归属形态）。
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

/** 以指定 env 重新加载 logger 模块（MAX_FILE_BYTES 等模块级常量在 import 时读 env）。 */
async function loadLogger(env: Record<string, string> = {}): Promise<LoggerModule> {
  vi.resetModules()
  for (const key of LOG_ENV_KEYS) delete process.env[key]
  for (const [k, v] of Object.entries(env)) process.env[k] = v
  return import('../logger.js')
}

/** 读主档按行拆分（入参 = filesWithMarker 返回的绝对路径；trim 后过滤空行）。 */
function readLines(full: string): string[] {
  return readFileSync(full, 'utf8').trim().split('\n').filter((l) => l.trim())
}

/** 解压 .1.gz 旋段并按行拆分（轮转产物必须仍是逐行可解析的诊断证据）。 */
function gunzipLines(full: string): string[] {
  return gunzipSync(readFileSync(full)).toString('utf8').trim().split('\n').filter((l) => l.trim())
}

/** 按行提取 JSON 行内 "i":N 序号（行级连续性断言用）。 */
function extractIndices(content: string): number[] {
  const numbers: number[] = []
  for (const line of content.trim().split('\n')) {
    const m = line.match(/"i":(\d+)/)
    if (m) numbers.push(Number(m[1]))
  }
  return numbers
}

beforeEach(() => {
  vi.resetModules()
  dataDir = mkdtempSync(join(tmpdir(), 'logger-tee-rot-'))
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

describe('migratePiSessionLogTree 旧树空壳清理（D3 验收 A15a 发现）', () => {
  it('迁移后 tempId 树整体消失（logs/ 与上级空壳目录都清，ext-sessions 无孤儿）', async () => {
    logger = await loadLogger()
    logger.initLogger(dataDir)
    const tempId = '11111111-2222-4333-8444-555555555555'
    const realId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
    // tempId 树预置 logs/pi.jsonl + 逐层目录
    const tempLogs = join(dataDir, 'ext-sessions', tempId, 'logs')
    mkdirSync(tempLogs, { recursive: true })
    writeFileSync(join(tempLogs, 'pi-2026-10-22.jsonl'), '{"t":1}\n', 'utf-8')
    logger.migratePiSessionLogTree(tempId, realId)
    // 文件迁到 realId 树
    expect(existsSync(join(dataDir, 'ext-sessions', realId, 'logs', 'pi-2026-10-22.jsonl'))).toBe(true)
    // tempId 树整体消失（不含 logs/ 空壳与 <tempId>/ 空壳）
    expect(existsSync(join(dataDir, 'ext-sessions', tempId))).toBe(false)
  })

  it('迁移有残留文件（同名冲突 skip）时旧树保留不误删', async () => {
    logger = await loadLogger()
    logger.initLogger(dataDir)
    const tempId = '11111111-2222-4333-8444-555555555556'
    const realId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeeef'
    const tempLogs = join(dataDir, 'ext-sessions', tempId, 'logs')
    const realLogs = join(dataDir, 'ext-sessions', realId, 'logs')
    mkdirSync(tempLogs, { recursive: true })
    mkdirSync(realLogs, { recursive: true })
    writeFileSync(join(tempLogs, 'pi-2026-10-22.jsonl'), '{"t":1}\n', 'utf-8')
    writeFileSync(join(realLogs, 'pi-2026-10-22.jsonl'), '{"t":2}\n', 'utf-8')
    logger.migratePiSessionLogTree(tempId, realId)
    // 同名冲突 skip → 文件留旧树 → 旧树目录必须保留（no 数据丢失语义）
    expect(existsSync(join(tempLogs, 'pi-2026-10-22.jsonl'))).toBe(true)
    expect(existsSync(join(dataDir, 'ext-sessions', tempId))).toBe(true)
  })
})

describe('pi tee size 轮转（D7，.1.gz 口径）', () => {
  it('超限旋段：旧段 gzip 单代 .1.gz + 主档截断续写，pi- 前缀保持，跨段行级连续止于尾行', async () => {
    // 阈值/行数口径（flake 从根源修复 2026-09-15）：行 ~28B、600B 阈值 → 轮转边界落在
    // i≈21 / i≈41，末段（主档）≈20 行。轮转窗口的 pending 回放时序会让边界漂移
    // ±数行（真实 fs flush 时机不定，200B/40 行口径下实测幸存尾行数 9..15 波动，
    // 「≥10」断言余量被吃穿）——600B/61 行让末段相对断言下限留 10 行余量，两个
    // 轮转边界仍覆盖「单代 gzip rename 原子覆盖」语义。行级不变式（连续 / 止于
    // 尾行 / 恰 2 文件）与边界位置无关，不受漂移影响。
    logger = await loadLogger({ TAIJI_LOG_MAX_BYTES: '600' })
    logger.initLogger(dataDir)
    const sid = 'rot-sid-1'
    const sessionLog = logger.createPiSessionLog(sid)
    for (let i = 0; i < 61; i++) {
      sessionLog.write(JSON.stringify({ i, pad: 'x'.repeat(10) }))
      await settleWrite()
    }
    sessionLog.end()
    await logger.closeLogger()

    const files = filesWithMarker('pi-', sid)
    const rolled = files.filter((f) => f.endsWith('.jsonl.1.gz'))
    const main = files.filter((f) => f.endsWith('.jsonl') && !f.endsWith('.1.gz'))
    expect(rolled).toHaveLength(1) // gzip 单代：多轮轮转后 rename 原子覆盖，不无限累积
    expect(main).toHaveLength(1)
    expect(files).toHaveLength(2)
    // pi- 前缀不变量（架构 D6③）：旋段以 pi- 开头 = cleanExpiredLogs 白名单
    // （startsWith('pi-')）可命中，旋段不会成为无清理写入面
    for (const f of files) expect(basename(f).startsWith('pi-')).toBe(true)
    // gzip 命名组合（布局反转检查点 8 前半）：文件名去 sid 后旋段 = pi-<date>.jsonl.1.gz
    expect(basename(rolled[0])).toMatch(/^pi-[0-9]{4}-[0-9]{2}-[0-9]{2}\.jsonl\.1\.gz$/)
    // 跨段行级连续：.1.gz 解压段（旧段）+ 主档（新段）拼接无缺行、单调递增、止于最后写入行
    const indices = [...gunzipLines(rolled[0]), ...readLines(main[0])].flatMap((l) => extractIndices(l))
    expect(indices.length).toBeGreaterThanOrEqual(10) // 末段 ≈20 行（余量见上方口径注释）
    for (let i = 1; i < indices.length; i++) {
      expect(indices[i]).toBe(indices[i - 1] + 1)
    }
    expect(indices[indices.length - 1]).toBe(60)
  })

  it('尾部 flush 走新流：轮转完成后写入的尾部行经 closeLogger 落在新主档（A5）', async () => {
    logger = await loadLogger({ TAIJI_LOG_MAX_BYTES: '200' })
    logger.initLogger(dataDir)
    const sid = 'tail-sid-2'
    const sessionLog = logger.createPiSessionLog(sid)
    for (let i = 0; i < 10; i++) {
      sessionLog.write(JSON.stringify({ i, pad: 'x'.repeat(10) }))
      await settleWrite()
    }
    // 等 .1.gz 旋段出现且轮转续体收敛（新流已重开、窗口行已回放）
    await waitForFileChange(
      `.jsonl.1.gz segment for ${sid}`,
      () => filesWithMarker('pi-', sid).some((f) => f.endsWith('.jsonl.1.gz')),
      [logsDirPath, join(dataDir, 'ext-sessions', sid, 'logs')],
    )
    await settleWrite()
    // 轮转之后的尾部行必须写进轮转后的新流（注册表 stream 引用已更新）
    sessionLog.write('{"tail":"after-rotation-final-line"}')
    sessionLog.end()
    await logger.closeLogger()

    const rolled = filesWithMarker('pi-', sid).find((f) => f.endsWith('.jsonl.1.gz'))!
    const main = filesWithMarker('pi-', sid).find((f) => f.endsWith('.jsonl') && !f.endsWith('.1.gz'))!
    const rolledContent = gunzipLines(rolled).join('\n')
    const mainContent = readLines(main).join('\n')
    expect(rolledContent).toContain('"i":0') // 早期行在旧段
    expect(rolledContent).not.toContain('after-rotation-final-line')
    expect(mainContent).toContain('after-rotation-final-line') // 尾部行在新段（flush 走新流）
    expect(mainContent.split('\n').flatMap((l) => extractIndices(l)).at(-1)).toBe(9) // 轮转窗口回放 + 后续行无丢失
  })

  it('subagent 形态同款：createPiSubagentLog 旋段 pi-subagent-*.jsonl.1.gz，pi- 前缀白名单覆盖保持', async () => {
    logger = await loadLogger({ TAIJI_LOG_MAX_BYTES: '150' })
    logger.initLogger(dataDir)
    const subagentId = 'subagent-rec-3'
    const subagentLog = logger.createPiSubagentLog(subagentId)
    // string 行级写入 + Uint8Array 原始字节镜像（引擎 fd3 镜像 chunk 形态）混合写入
    for (let i = 0; i < 20; i++) {
      subagentLog.write(JSON.stringify({ i, pad: 'y'.repeat(8) }))
      await settleWrite()
    }
    subagentLog.write(new TextEncoder().encode('{"raw":"bytes-chunk"}\n'))
    subagentLog.end()
    await logger.closeLogger()

    const files = filesWithMarker(subagentId)
    const rolled = files.filter((f) => f.endsWith('.jsonl.1.gz'))
    const main = files.filter((f) => f.endsWith('.jsonl') && !f.endsWith('.1.gz'))
    expect(rolled).toHaveLength(1)
    expect(main).toHaveLength(1)
    // pi-subagent- 前缀保持（旋段仍以 pi- 开头 = 保留期清理白名单可命中）
    for (const f of files) expect(basename(f).startsWith('pi-subagent-')).toBe(true)
    for (const f of rolled) expect(basename(f).startsWith('pi-')).toBe(true)
    const all = [...rolled.map((f) => gunzipLines(f).join('\n')), ...main.map((f) => readLines(f).join('\n'))].join('\n')
    expect(all).toContain('"raw":"bytes-chunk"') // Uint8Array chunk 亦随轮转落盘不丢
  })
})
});

// ======================================================================
// ← src/__tests__/infra/system/uncaught-policy.test.ts
// ======================================================================
describe('uncaught-policy', () => {
function codedError(code: string | undefined, message = 'boom'): Error {
  const err = new Error(message)
  if (code !== undefined) (err as NodeJS.ErrnoException).code = code
  return err
}

describe('uncaught-policy：uncaughtException 连接级噪声分级', () => {
  it('流级错误码全部判定为 contained（log-continue）', () => {
    for (const code of SAFE_STREAM_ERROR_CODES) {
      expect(isContainedStreamError(codedError(code))).toBe(true)
    }
  })

  it('真实事故形态：EPIPE + "This socket has been ended by the other party" 文案', () => {
    // 2026-09-04 事故堆栈原始形态（writeAfterFIN 包装出的 genericNodeError）。
    // 事故形态锚定用例：被测函数不读 message，断言与上一用例的 EPIPE 分支判然等价，
    // 无独立判别力——保留价值是锚定真实报文形态，防未来改判定时误删事故场景。
    const err = codedError('EPIPE', 'This socket has been ended by the other party')
    expect(isContainedStreamError(err)).toBe(true)
  })

  it('逻辑级异常不 contained（维持 shutdown 语义）', () => {
    expect(isContainedStreamError(new TypeError('Cannot read properties of undefined'))).toBe(false)
    expect(isContainedStreamError(codedError(undefined))).toBe(false)
    // 业务/未知错误码：不因「看着像系统码」而误豁免
    expect(isContainedStreamError(codedError('ERR_INVALID_ARG_TYPE'))).toBe(false)
    expect(isContainedStreamError(codedError('ENOENT'))).toBe(false)
  })

  it('非 Error 值（字符串/undefined/对象）不 contained，不抛', () => {
    expect(isContainedStreamError('EPIPE')).toBe(false)
    expect(isContainedStreamError(undefined)).toBe(false)
    expect(isContainedStreamError({ code: 'EPIPE' })).toBe(false)
  })
})

// ── 逃逸取证落盘（appendProcessEscapeLog）──────────────────────────────
//
// 写入目标全部 mkdtempSync 自建自删（测试红线：禁触碰真实数据目录）。
const escapeTmp = mkdtempSync(join(tmpdir(), 'uncaught-escape-log-test-'))
afterAll(() => rmSync(escapeTmp, { recursive: true, force: true, maxRetries: 10 }))

/** 固定时刻（文件名日期与时间戳的双重确定性来源）。 */
const FIXED_NOW = new Date('2026-10-11T08:09:10.123Z')
const escapeLogFile = (logsDir: string): string =>
  join(logsDir, 'runtime-uncaught-2026-10-11.log')

describe('uncaught-policy：appendProcessEscapeLog 逃逸取证落盘', () => {
  it('Error 落 name + message 首行，格式零余量（时间戳 + kind + name: message）', () => {
    const dir = join(escapeTmp, 'a')
    appendProcessEscapeLog(dir, 'uncaught-exception', new TypeError('boom'), FIXED_NOW)
    expect(readFileSync(escapeLogFile(dir), 'utf8')).toBe(
      '[2026-10-11T08:09:10.123Z] [uncaught-exception] TypeError: boom\n',
    )
  })

  it('logsDir 不存在时自建（递归 mkdir），取证不因目录缺失而丢', () => {
    const dir = join(escapeTmp, 'nested', 'b', 'logs')
    appendProcessEscapeLog(dir, 'unhandled-rejection', new Error('rejected'), FIXED_NOW)
    expect(readFileSync(escapeLogFile(dir), 'utf8')).toBe(
      '[2026-10-11T08:09:10.123Z] [unhandled-rejection] Error: rejected\n',
    )
  })

  it('message 超过 200 字符截断到首 200', () => {
    const dir = join(escapeTmp, 'c')
    appendProcessEscapeLog(dir, 'uncaught-exception', new Error('x'.repeat(500)), FIXED_NOW)
    const line = readFileSync(escapeLogFile(dir), 'utf8')
    expect(line).toBe(`[2026-10-11T08:09:10.123Z] [uncaught-exception] Error: ${'x'.repeat(200)}\n`)
  })

  it('多行 message 只取首行（CRLF 也拦在首行内）', () => {
    const dir = join(escapeTmp, 'd')
    appendProcessEscapeLog(dir, 'uncaught-exception', new Error('first\r\nsecond\nthird'), FIXED_NOW)
    expect(readFileSync(escapeLogFile(dir), 'utf8')).toBe(
      '[2026-10-11T08:09:10.123Z] [uncaught-exception] Error: first\n',
    )
  })

  it('零格式化铁律：stack getter 抛异常也不触发、不向上抛，取证行照常落盘', () => {
    const dir = join(escapeTmp, 'e')
    const err = new Error('hot message')
    let stackTouched = false
    Object.defineProperty(err, 'stack', {
      get() {
        stackTouched = true
        throw new Error('formatting the deep stack is the storm hotpoint')
      },
    })
    expect(() => appendProcessEscapeLog(dir, 'uncaught-exception', err, FIXED_NOW)).not.toThrow()
    expect(stackTouched).toBe(false)
    expect(readFileSync(escapeLogFile(dir), 'utf8')).toBe(
      '[2026-10-11T08:09:10.123Z] [uncaught-exception] Error: hot message\n',
    )
  })

  it('非 Error 逃逸值（string/undefined/对象）落 typeof 标注 + String 化内容，不抛', () => {
    const dir = join(escapeTmp, 'f')
    appendProcessEscapeLog(dir, 'unhandled-rejection', 'plain string reason', FIXED_NOW)
    appendProcessEscapeLog(dir, 'unhandled-rejection', undefined, FIXED_NOW)
    appendProcessEscapeLog(dir, 'unhandled-rejection', { custom: true }, FIXED_NOW)
    const lines = readFileSync(escapeLogFile(dir), 'utf8').split('\n').filter((l) => l !== '')
    expect(lines).toEqual([
      '[2026-10-11T08:09:10.123Z] [unhandled-rejection] <string>: plain string reason',
      '[2026-10-11T08:09:10.123Z] [unhandled-rejection] <undefined>: undefined',
      '[2026-10-11T08:09:10.123Z] [unhandled-rejection] <object>: [object Object]',
    ])
  })

  it('append 语义：风暴循环的每次进入各留一行（行数即风暴频率证据）', () => {
    const dir = join(escapeTmp, 'g')
    appendProcessEscapeLog(dir, 'uncaught-exception', new Error('storm 1'), FIXED_NOW)
    appendProcessEscapeLog(dir, 'uncaught-exception', new Error('storm 2'), FIXED_NOW)
    const content = readFileSync(escapeLogFile(dir), 'utf8')
    expect(content.split('\n').filter((l) => l !== '')).toHaveLength(2)
  })

  it('写入失败（logsDir 指向普通文件之下，ENOTDIR）静默吞，不上抛', () => {
    const fileAsDir = join(escapeTmp, 'h-file')
    writeFileSync(fileAsDir, '')
    expect(() =>
      appendProcessEscapeLog(join(fileAsDir, 'logs'), 'uncaught-exception', new Error('y'), FIXED_NOW),
    ).not.toThrow()
  })
})
});
