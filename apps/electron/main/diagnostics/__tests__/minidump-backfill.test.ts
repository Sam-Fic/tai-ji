/**
 * minidump-backfill 单测（frontend-incremental F11 / Stage 3 启动回填）。
 *
 * 合成样本全部纯内存零写入：fs 操作经依赖注入内存 fake（backfill 的磁盘触点闭合在
 * MinidumpBackfillFsOps 四方法内），无 mkdtemp / 无磁盘写入——不触发
 * test-guard/integration-fs-pool.json 登记义务。仅有的真实 fs 触点是两处只读路径：
 * ① F-04-1 真实 dump 对拍（crash-dumps/pending 只读枚举 + 读头，目录缺席整段 skip，
 *   真实数据目录零写入零修改；崩溃日志走内存 fake）；
 * ② F-05-1 realFs 拒读验证（对 os.tmpdir() 只读 lstat）。
 *
 * 覆盖：parseMinidumpAnnotations（F-04-1 Crashpad SimpleStringDictionary 4 字节对齐
 * 布局——keyLen 精确匹配、key 终止符后 pad→4 再读 vLen、非零 pad 无关、非对齐紧凑
 * 形态不走形态 A、文本 k=v 形态 B 回退；P-02-3 值撞窗口边界=缺席；pid 数值解析；
 * 三字段字符帽 栈240/location512/ptype64；误报抵抗）；
 * backfillMinidumpSummaries：目录/dump 缺席、回填行字段（layer/reason/minidumpSummary）、
 * reason 只用闭集归因值（ptype 不塞 reason）、两档幂等（P-02-1 完整性判据 + R3 指纹
 * 重试门——完整行永不重填、file-only 行指纹不变跳过/变化重试/旧版无指纹行收敛、
 * 半成品 dump 三轮语义；含轮转三段 .1/.2）、坏行容忍、读取失败条目跳过（EISDIR 目录
 * 不伪造崩溃行）、F-05-1/R4 非常规文件拒读（O_NONBLOCK open + fstat 复核：FIFO 形态
 * open 后拒读不 read、skipped/failed 计数）、写失败回执（回读校验）；P-08-1 minidump
 * 头部 facts（MiscInfo ProcessId@+8 / ModuleList 首模块名）与 layer 判据（R7 五值
 * ptype 映射 → 主模块排除非本应用 → R5 归属未定不入账 skippedUnresolved，保守归
 * renderer 降级已删除）；P-09-1 形态 B 值白名单（sk-live 注入拒收、真实崩点描述
 * 放行、键白名单）与 P-07-9 回退可观测（每文件恰一条 warn）；F-04-1 真实 dump 对拍
 * （foreign 不入账 + 本应用 dump 注解/layer 与独立真值解码器逐 dump 一致）。
 * 运行：cd apps/electron/main && npx vitest run diagnostics/__tests__/minidump-backfill.test.ts
 */
import { closeSync, constants as fsConstants, existsSync, openSync, readdirSync, readSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { CrashRunLogEvent, CrashLogWriter } from '@taiji/shared'
import {
  PTYPE_MAX_CHARS,
  V8_OOM_LOCATION_MAX_CHARS,
  V8_OOM_STACK_HEAD_MAX_CHARS,
  assertRegularFileForRead,
  backfillMinidumpSummaries,
  isOwnPrimaryModule,
  parseMinidumpAnnotations,
  parseMinidumpHeaderFacts,
  readRegularFileHead,
  readRegularFileText,
  realFs,
} from '../minidump-backfill.js'
import type { MinidumpBackfillFsOps, MinidumpFileReadPrimitives } from '../minidump-backfill.js'
import {
  forgetWebContents,
  noteRendererHeapSample,
  noteRendererProcessForWebContents,
  noteRendererSessionId,
  readLastKnownRendererPid,
  readLastRendererHeapSample,
  readLastRendererSessionId,
  readRendererProcUptimeMs,
  _resetRendererForensicsRegistryForTest,
} from '../renderer-forensics-registry.js'
import type { RendererHeapSample } from '@taiji/shared'

// ── 合成 minidump buffer 构造（F-04-1：Crashpad SimpleStringDictionary 实际布局）────

function u32le(n: number): Buffer {
  const b = Buffer.alloc(4)
  b.writeUInt32LE(n, 0)
  return b
}

/** 键段：[u32 keyLen][key][\0][pad→4 字节对齐]（keyLen 不含 \0；pad 字节值可控）。 */
function alignedKeyPart(key: string, padByte = 0): Buffer {
  const keyBytes = Buffer.from(key, 'utf8')
  const keyData = Buffer.concat([keyBytes, Buffer.from([0])])
  const pad = Buffer.alloc((4 - (keyData.length % 4)) % 4, padByte)
  return Buffer.concat([u32le(keyBytes.length), keyData, pad])
}

/** 值段：[u32 valueLen][value][\0][pad→4 字节对齐]（与真实 dump 逐字节同形）。 */
function alignedValuePart(value: string, padByte = 0): Buffer {
  const valueBytes = Buffer.from(value, 'utf8')
  const valueData = Buffer.concat([valueBytes, Buffer.from([0])])
  const pad = Buffer.alloc((4 - (valueData.length % 4)) % 4, padByte)
  return Buffer.concat([u32le(valueBytes.length), valueData, pad])
}

/** 形态 A 注解条目（SimpleStringDictionary 布局；padByte 缺省 0 = 真实 dump 形态）。 */
function annotation(key: string, value: string, padByte = 0): Buffer {
  return Buffer.concat([alignedKeyPart(key, padByte), alignedValuePart(value, padByte)])
}

/** fake fs 统一 mtime（指纹断言可复现；「dump 变化」用例经第三参 mtimeOverrides 定向覆写）。 */
const FAKE_MTIME_MS = 1_700_000_000_000

/**
 * R4 FIFO 置换假原语：open 立即返回假 fd（O_NONBLOCK 语义），fstat 报非常规（置换
 * 发生在 lstat→open 窗口内）；read 永不触达（触达即抛——阻塞面归零的构造性证明）。
 */
function fifoPrimitivesFor(path: string): MinidumpFileReadPrimitives {
  return {
    lstatSync: () => ({ isFile: () => true }), // lstat 时刻还是常规文件
    openSync: (p) => {
      if (p !== path) throw new Error(`ENOENT: ${p}`)
      return 42
    },
    fstatSync: (fd) => {
      if (fd !== 42) throw new Error(`EBADF: ${fd}`)
      return { isFile: () => false } // 已被置换成无写端 FIFO
    },
    readSync: () => {
      throw new Error('read must never be reached on unverified fd')
    },
    closeSync: (fd) => {
      if (fd !== 42) throw new Error(`EBADF: ${fd}`)
    },
  }
}

function fakeFs(
  dirs: string[],
  files: Record<string, Buffer>,
  mtimeOverrides: Record<string, number> = {},
): MinidumpBackfillFsOps {
  return {
    existsSync: (p) => dirs.includes(p) || files[p] !== undefined,
    readdirSync: (p) => {
      const prefix = p + '/'
      const names = new Set<string>()
      for (const key of Object.keys(files)) {
        if (!key.startsWith(prefix)) continue
        const rest = key.slice(prefix.length)
        if (rest.includes('/')) continue
        names.add(rest)
      }
      return [...names]
    },
    readHead: (p, maxBytes) => {
      const buf = files[p]
      if (buf === undefined) throw new Error(`ENOENT: ${p}`)
      return buf.length > maxBytes ? buf.subarray(0, maxBytes) : Buffer.from(buf)
    },
    readText: (p) => {
      const buf = files[p]
      if (buf === undefined) throw new Error(`ENOENT: ${p}`)
      return buf.toString('utf8')
    },
    // R3 指纹源：size = buffer 全长（文件大小语义），mtime 缺省恒定（dump 变化用例覆写）
    statFile: (p) => {
      const buf = files[p]
      if (buf === undefined) return undefined
      return { size: buf.length, mtimeMs: mtimeOverrides[p] ?? FAKE_MTIME_MS }
    },
  }
}

/** fake fs 下 dump 的期望指纹（dumpFingerprint 字段断言用；与 fakeFs.statFile 同公式）。 */
function expectedFingerprint(buf: Buffer, mtimeMs: number = FAKE_MTIME_MS): string {
  return `${buf.length}:${mtimeMs}`
}

function createFakeCrashLog(
  files: Record<string, Buffer>,
  crashLogPath: string = CRASH_LOG_PATH,
): { crashLog: CrashLogWriter; events: CrashRunLogEvent[] } {
  const events: CrashRunLogEvent[] = []
  return {
    crashLog: {
      append: (event: CrashRunLogEvent) => {
        events.push(event)
        // 与生产 CrashLogFileWriter 同形：append 落单行 JSON（回填的写后回读校验
        // 才有落盘事实可查）
        const line = Buffer.from(JSON.stringify(event) + '\n')
        files[crashLogPath] = Buffer.concat([files[crashLogPath] ?? Buffer.alloc(0), line])
      },
    },
    events,
  }
}

/**
 * 不可写崩溃日志：append 接受调用但零落盘（对齐生产 writer 的 best-effort 吞错形态：
 * chmod 400 / crashes 目录被同名文件占位 / 磁盘故障），用于断言回执与落盘事实一致。
 */
function createUnwritableCrashLog(): { crashLog: CrashLogWriter; events: CrashRunLogEvent[] } {
  const events: CrashRunLogEvent[] = []
  return {
    crashLog: {
      append: (event: CrashRunLogEvent) => {
        events.push(event)
      },
    },
    events,
  }
}

/** 已写入崩溃日志的全文（写后回读断言的读取口）。 */
function writtenCrashLogText(files: Record<string, Buffer>, crashLogPath: string = CRASH_LOG_PATH): string {
  const buf = files[crashLogPath]
  if (buf === undefined) throw new Error(`crash log not written: ${crashLogPath}`)
  return buf.toString('utf8')
}

const PENDING_DIR = 'pending'
const CRASH_LOG_PATH = 'crash-log/main.jsonl'
/** 回填行 JSON 外壳余量（字段名 + 定长值 + 转义）；只用于「超长注解不撑巨行」断言。 */
const LINE_ENVELOPE_MAX_CHARS = 256

/**
 * 已完整回填的崩溃日志行（带 ptype——P-02-1 完整性判据下 file-only 行不进幂等集，
 * 本 helper 表达的是「该 dump 已注解读全地回填过」的幂等依据行）。
 */
function crashLogTextWith(fileNames: string[]): Buffer {
  const lines = fileNames.map((file) =>
    JSON.stringify({ layer: 'renderer', event: 'crash', minidumpSummary: { file, ptype: 'renderer' } }),
  )
  return Buffer.from(lines.join('\n') + (lines.length > 0 ? '\n' : ''))
}

// ── parseMinidumpAnnotations ─────────────────────────────────────────────

describe('parseMinidumpAnnotations', () => {
  it('F-04-1 形态 A（SimpleStringDictionary 对齐布局）：四键全解析，pid 转数值', () => {
    const buf = Buffer.concat([
      annotation('ptype', 'renderer'),
      annotation('pid', '4321'),
      annotation('v8-oom-location', 'Reached heap limit'),
      annotation('v8-oom-stack', 'at f1\nat f2'),
    ])
    expect(parseMinidumpAnnotations(buf)).toEqual({
      ptype: 'renderer',
      pid: 4321,
      v8OomLocation: 'Reached heap limit',
      v8OomStackHead: 'at f1\nat f2',
    })
  })

  it('F-04-1 对齐布局 keyLen=5/12：key 终止符后 pad→4 再读 vLen（旧实现恒空的两键）', () => {
    // ptype(5) / v8-oom-stack(12)：keyLen 不在 {3,7,11,15}，不做 4 字节对齐就永远读不出
    const buf = Buffer.concat([
      annotation('ptype', 'browser'),
      annotation('v8-oom-stack', 'at frame1\nat frame2'),
    ])
    expect(parseMinidumpAnnotations(buf)).toEqual({
      ptype: 'browser',
      v8OomStackHead: 'at frame1\nat frame2',
    })
  })

  it('F-04-1 对齐 padding 内容无关（非零 pad 字节不干扰解析）', () => {
    expect(parseMinidumpAnnotations(annotation('ptype', 'browser', 0xa5))).toEqual({ ptype: 'browser' })
  })

  it('F-04-1 非对齐形态（无 pad 紧凑布局）不走形态 A 误读；文本 k=v 仍走形态 B 回退', () => {
    // 旧实现假设的紧凑布局（key 终止符后直跟 vLen）：对齐读会在错误偏移撞出越界
    // vLen → 该键缺席，绝不把相邻条目字节当值
    const legacyCompact = Buffer.concat([
      u32le(5),
      Buffer.from('ptype\0'),
      u32le(8),
      Buffer.from('renderer\0'),
    ])
    expect(parseMinidumpAnnotations(legacyCompact)).toEqual({})
    // 同一 buffer 附带文本形态 k=v → 形态 B 回退命中
    const withTextForm = Buffer.concat([legacyCompact, Buffer.from('\nptype=renderer\n')])
    expect(parseMinidumpAnnotations(withTextForm)).toEqual({ ptype: 'renderer' })
  })

  it('形态 B（k=v 文本，行边界/控制字符分隔）：命中 ptype 与 pid', () => {
    const buf = Buffer.from('\0ptype=renderer\npid=7788\nother-key=skip\n')
    expect(parseMinidumpAnnotations(buf)).toEqual({ ptype: 'renderer', pid: 7788 })
  })

  it('pid 非数字 / 非正数省略；前缀数字形态接受', () => {
    const nonNumeric = Buffer.concat([annotation('pid', 'not-a-pid')])
    expect(parseMinidumpAnnotations(nonNumeric)).toEqual({})
    const negative = Buffer.concat([annotation('pid', '-5')])
    expect(parseMinidumpAnnotations(negative)).toEqual({})
    const suffixed = Buffer.concat([annotation('pid', '4321 (renderer)')])
    expect(parseMinidumpAnnotations(suffixed)).toEqual({ pid: 4321 })
  })

  it('v8-oom-stack 头部截断到 240 字符', () => {
    const long = 'x'.repeat(V8_OOM_STACK_HEAD_MAX_CHARS + 200)
    const buf = annotation('v8-oom-stack', long)
    const parsed = parseMinidumpAnnotations(buf)
    expect(parsed.v8OomStackHead).toHaveLength(V8_OOM_STACK_HEAD_MAX_CHARS)
    expect(parsed.v8OomStackHead).toBe('x'.repeat(V8_OOM_STACK_HEAD_MAX_CHARS))
  })

  it('F-04-4 v8-oom-location 头部截断到 512（60000 字节注解不原样通过）', () => {
    const long = 'L'.repeat(60_000)
    const parsed = parseMinidumpAnnotations(annotation('v8-oom-location', long))
    expect(parsed.v8OomLocation).toHaveLength(V8_OOM_LOCATION_MAX_CHARS)
    expect(parsed.v8OomLocation).toBe('L'.repeat(V8_OOM_LOCATION_MAX_CHARS))
  })

  it('F-04-4 ptype 截断到 64（进程类型标签上界）', () => {
    const long = 'p'.repeat(PTYPE_MAX_CHARS + 100)
    const parsed = parseMinidumpAnnotations(annotation('ptype', long))
    expect(parsed.ptype).toHaveLength(PTYPE_MAX_CHARS)
    expect(parsed.ptype).toBe('p'.repeat(PTYPE_MAX_CHARS))
  })

  it('无关键返回空对象；空 buffer 返回空对象；不抛', () => {
    expect(parseMinidumpAnnotations(annotation('unrelated', 'value'))).toEqual({})
    expect(parseMinidumpAnnotations(Buffer.alloc(0))).toEqual({})
    expect(() => parseMinidumpAnnotations(Buffer.from([0xde, 0xad, 0xbe, 0xef]))).not.toThrow()
  })

  it('误报抵抗：无前缀长度守卫的裸键子串（文本与二进制）不提取', () => {
    // 'pid' 子串多处出现但无 [len][key][\0][对齐 len] 结构、'pid=' 前是空格非行边界
    const buf = Buffer.concat([
      Buffer.from('garbage pid=1234 rapid=speed pad pid noequals random ptype here\0\0\0'),
      annotation('unrelated', 'untouched'),
    ])
    expect(parseMinidumpAnnotations(buf)).toEqual({})
  })

  it('P-02-3 形态 A 声明长度越窗（值起点在窗口内、值体越过窗口末）：该键缺席不写残值', () => {
    // 声明 200 字节、窗口只余 64：截断残值不得当完整标记落盘 → 该键按缺席
    const truncated = Buffer.concat([alignedKeyPart('ptype'), u32le(200), Buffer.from('r'.repeat(64))])
    expect(parseMinidumpAnnotations(truncated)).toEqual({})
  })

  it('P-02-3 形态 A 边界：声明长度恰好到达窗口末尾 = 完整值照常解析', () => {
    // 声明长度自描述完整性：恰好填满窗口 = 窗口覆盖了整个值（与形态 B 的无声明不同）
    const value = 'r'.repeat(64)
    const buf = Buffer.concat([alignedKeyPart('ptype'), u32le(value.length), Buffer.from(value)])
    expect(parseMinidumpAnnotations(buf)).toEqual({ ptype: value })
  })

  it('P-02-3 形态 B 值无终止符直达窗口末尾：按缺席（无法区分真长与截断）', () => {
    const windowEdge = Buffer.from('\0ptype=renderer-unterminated-value')
    expect(parseMinidumpAnnotations(windowEdge)).toEqual({})
  })

  it('单键值长度畸形（越界声明）该键省略，其余键照常', () => {
    // key 形态正确但 value 声明长度超窗口剩余 → ptype 省略；pid 正常
    const brokenValuePrefix = u32le(Buffer.byteLength('renderer') + 10_000_000)
    const buf = Buffer.concat([alignedKeyPart('ptype'), brokenValuePrefix, annotation('pid', '11')])
    expect(parseMinidumpAnnotations(buf)).toEqual({ pid: 11 })
  })
})

// ── backfillMinidumpSummaries ────────────────────────────────────────────

describe('backfillMinidumpSummaries', () => {
  it('目录不存在 / 目录无 .dmp：零回执且零 append', () => {
    const { crashLog, events } = createFakeCrashLog({})
    const emptyResult = { appended: 0, skipped: 0, skippedForeign: 0, skippedUnresolved: 0, unresolvedFiles: [], failed: 0 }
    expect(
      backfillMinidumpSummaries({ pendingDir: PENDING_DIR, crashLogPath: CRASH_LOG_PATH, crashLog, fs: fakeFs([], {}) }),
    ).toEqual(emptyResult)
    expect(events).toHaveLength(0)
    expect(
      backfillMinidumpSummaries({
        pendingDir: PENDING_DIR,
        crashLogPath: CRASH_LOG_PATH,
        crashLog,
        fs: fakeFs([PENDING_DIR], { [`${PENDING_DIR}/readme.txt`]: Buffer.from('not a dump') }),
      }),
    ).toEqual(emptyResult)
    expect(events).toHaveLength(0)
  })

  it('新 dump 回填：v8-oom-location 在场 → reason=oom，minidumpSummary 四注解齐', () => {
    const dump = Buffer.concat([
      annotation('ptype', 'renderer'),
      annotation('pid', '4321'),
      annotation('v8-oom-location', 'Reached heap limit'),
    ])
    const files: Record<string, Buffer> = { [`${PENDING_DIR}/402dabb0.dmp`]: dump }
    const fs = fakeFs([PENDING_DIR], files)
    const { crashLog, events } = createFakeCrashLog(files)
    const result = backfillMinidumpSummaries({ pendingDir: PENDING_DIR, crashLogPath: CRASH_LOG_PATH, crashLog, fs })
    expect(result).toEqual({ appended: 1, skipped: 0, skippedForeign: 0, skippedUnresolved: 0, unresolvedFiles: [], failed: 0 })
    expect(events).toHaveLength(1)
    expect(events[0]).toEqual({
      layer: 'renderer',
      event: 'crash',
      reason: 'oom',
      minidumpSummary: {
        file: '402dabb0.dmp',
        ptype: 'renderer',
        pid: 4321,
        v8OomLocation: 'Reached heap limit',
      },
    })
  })

  it('ptype=browser → layer=main；ptype 原值留在 minidumpSummary，reason 仍为闭集值', () => {
    const files: Record<string, Buffer> = {
      [`${PENDING_DIR}/browser.dmp`]: Buffer.concat([annotation('ptype', 'browser'), annotation('pid', '1')]),
      [`${PENDING_DIR}/oom.dmp`]: Buffer.concat([
        annotation('ptype', 'renderer'),
        annotation('v8-oom-location', 'Reached heap limit'),
      ]),
    }
    const fs = fakeFs([PENDING_DIR], files)
    const { crashLog, events } = createFakeCrashLog(files)
    const result = backfillMinidumpSummaries({ pendingDir: PENDING_DIR, crashLogPath: CRASH_LOG_PATH, crashLog, fs })
    expect(result).toEqual({ appended: 2, skipped: 0, skippedForeign: 0, skippedUnresolved: 0, unresolvedFiles: [], failed: 0 })
    const byFile = new Map(events.map((e) => [(e.minidumpSummary as { file: string }).file, e]))
    // F-04-2：ptype 是进程类型维度（只进 minidumpSummary，layer 由其派生）；reason 只允许
    // 语义正确的闭集归因值——绝不能把 'browser' / 'renderer' 塞进 reason 污染归因统计
    expect(byFile.get('browser.dmp')).toMatchObject({
      layer: 'main',
      reason: 'minidump',
      minidumpSummary: { file: 'browser.dmp', ptype: 'browser', pid: 1 },
    })
    expect(byFile.get('oom.dmp')).toMatchObject({
      layer: 'renderer',
      reason: 'oom',
      minidumpSummary: { file: 'oom.dmp', ptype: 'renderer', v8OomLocation: 'Reached heap limit' },
    })
    for (const event of events) expect(typeof event.reason).toBe('string')
    expect(events.map((e) => e.reason)).not.toContain('browser')
    expect(events.map((e) => e.reason)).not.toContain('renderer')
  })

  it('R5 注解与主模块事实全缺席（半头 buffer）：归属未定不入账 → skippedUnresolved + 回执列文件名 + warn，零伪造行', () => {
    const warn = vi.fn()
    const files: Record<string, Buffer> = { [`${PENDING_DIR}/opaque.dmp`]: Buffer.from('\x4d\x44\x4d\x50\x00\x00') }
    const fs = fakeFs([PENDING_DIR], files)
    const { crashLog, events } = createFakeCrashLog(files)
    const result = backfillMinidumpSummaries({
      pendingDir: PENDING_DIR,
      crashLogPath: CRASH_LOG_PATH,
      crashLog,
      logger: { warn },
      fs,
    })
    // R5：ptype 与主模块名都读不到 → 「保守归 renderer」降级已删除（外来进程/垃圾文件
    // 会被伪记成 TaiJi 崩溃，伪造归属比漏记更有害）→ 不 append，独立计数 + 列文件名
    expect(result).toEqual({
      appended: 0,
      skipped: 0,
      skippedForeign: 0,
      skippedUnresolved: 1,
      unresolvedFiles: ['opaque.dmp'],
      failed: 0,
    })
    expect(events).toHaveLength(0)
    expect(files[CRASH_LOG_PATH]).toBeUndefined() // 零落盘
    // 可观测：warn 标注 layerBasis unknown（R5 归属词表登记，见 shared MinidumpSummary 注）
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toContain('opaque.dmp')
    expect(warn.mock.calls[0][0]).toContain('layerBasis unknown')
  })

  it('R5 ModuleList RVA 越扫描窗（大 dump）：主模块读不到 + 无 ptype → 不按 renderer 入账（skippedUnresolved）', () => {
    // R5 问题本体：ModuleList 流 RVA 落到 2MB 窗外 → primaryModuleName=null，旧逻辑
    // 走「保守归 renderer」把外来进程大 dump 伪记成 TaiJi 崩溃；现在不入账
    const warn = vi.fn()
    const dump = minidumpHeaderWith({ processId: 65_000, firstModule: NODE_PRIMARY_MODULE })
    // 把 ModuleList 流目录项的 RVA 改到 3MB（窗外）：目录项在 offset 44（dirRva=32 + 第 2 项），
    // RVA 字段在 44+8=52
    dump.writeUInt32LE(3 * 1024 * 1024, 52)
    const files: Record<string, Buffer> = { [`${PENDING_DIR}/big-foreign.dmp`]: dump }
    const { crashLog, events } = createFakeCrashLog(files)
    const result = backfillMinidumpSummaries({
      pendingDir: PENDING_DIR,
      crashLogPath: CRASH_LOG_PATH,
      crashLog,
      logger: { warn },
      fs: fakeFs([PENDING_DIR], files),
    })
    expect(result).toEqual({
      appended: 0,
      skipped: 0,
      skippedForeign: 0,
      skippedUnresolved: 1,
      unresolvedFiles: ['big-foreign.dmp'],
      failed: 0,
    })
    expect(events).toHaveLength(0)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toContain('big-foreign.dmp')
  })

  it('幂等：崩溃日志已完整回填的 file 跳过，新 file 回填；回执数 = 新回填数', () => {
    const files: Record<string, Buffer> = {
      [`${PENDING_DIR}/old.dmp`]: annotation('ptype', 'renderer'),
      [`${PENDING_DIR}/new.dmp`]: annotation('ptype', 'renderer'),
      [CRASH_LOG_PATH]: crashLogTextWith(['old.dmp']),
    }
    const fs = fakeFs([PENDING_DIR], files)
    const { crashLog, events } = createFakeCrashLog(files)
    const result = backfillMinidumpSummaries({ pendingDir: PENDING_DIR, crashLogPath: CRASH_LOG_PATH, crashLog, fs })
    expect(result).toEqual({ appended: 1, skipped: 0, skippedForeign: 0, skippedUnresolved: 0, unresolvedFiles: [], failed: 0 })
    expect(events).toHaveLength(1)
    expect((events[0].minidumpSummary as { file: string }).file).toBe('new.dmp')
  })

  it('F-04-3 幂等依据读全轮转三段：main.jsonl / .jsonl.1 / .jsonl.2 内的 file 全部跳过', () => {
    // crash-log 是 10MB×3 段级联轮转（crash-log.ts rotate）：只读主文件时，轮转
    // 把旧段记录搬出读面 → pending 存量 dump 每轮重放。三段任意段命中都算已回填。
    const files: Record<string, Buffer> = {
      [`${PENDING_DIR}/seg0.dmp`]: annotation('ptype', 'renderer'),
      [`${PENDING_DIR}/seg1.dmp`]: annotation('ptype', 'renderer'),
      [`${PENDING_DIR}/seg2.dmp`]: annotation('ptype', 'renderer'),
      [`${PENDING_DIR}/fresh.dmp`]: annotation('ptype', 'renderer'),
      [CRASH_LOG_PATH]: crashLogTextWith(['seg0.dmp']),
      [`${CRASH_LOG_PATH}.1`]: crashLogTextWith(['seg1.dmp']),
      [`${CRASH_LOG_PATH}.2`]: crashLogTextWith(['seg2.dmp']),
    }
    const fs = fakeFs([PENDING_DIR], files)
    const { crashLog, events } = createFakeCrashLog(files)
    const result = backfillMinidumpSummaries({ pendingDir: PENDING_DIR, crashLogPath: CRASH_LOG_PATH, crashLog, fs })
    expect(result).toEqual({ appended: 1, skipped: 0, skippedForeign: 0, skippedUnresolved: 0, unresolvedFiles: [], failed: 0 })
    expect(events).toHaveLength(1)
    expect((events[0].minidumpSummary as { file: string }).file).toBe('fresh.dmp')
  })

  it('P-02-1 两档幂等：file-only 行不阻止重试，任一注解在场即完整（旧版无指纹行照常重试）', () => {
    const files: Record<string, Buffer> = {
      [`${PENDING_DIR}/retry.dmp`]: annotation('ptype', 'renderer'),
      [`${PENDING_DIR}/done-ptype.dmp`]: annotation('ptype', 'renderer'),
      [`${PENDING_DIR}/done-loc.dmp`]: annotation('v8-oom-location', 'Reached heap limit'),
      [CRASH_LOG_PATH]: Buffer.from(
        [
          // retry.dmp 只登记过 file-only 行（半成品期写的登记行）→ 不进幂等集 → 本次重试
          JSON.stringify({ layer: 'renderer', event: 'crash', minidumpSummary: { file: 'retry.dmp' } }),
          // 带 ptype / 带 v8OomLocation 的行 = 注解读全的已完整回填 → 幂等跳过
          JSON.stringify({ layer: 'renderer', event: 'crash', minidumpSummary: { file: 'done-ptype.dmp', ptype: 'renderer' } }),
          JSON.stringify({ layer: 'renderer', event: 'crash', minidumpSummary: { file: 'done-loc.dmp', v8OomLocation: 'x' } }),
        ].join('\n') + '\n',
      ),
    }
    const fs = fakeFs([PENDING_DIR], files)
    const { crashLog, events } = createFakeCrashLog(files)
    const result = backfillMinidumpSummaries({ pendingDir: PENDING_DIR, crashLogPath: CRASH_LOG_PATH, crashLog, fs })
    expect(result).toEqual({ appended: 1, skipped: 0, skippedForeign: 0, skippedUnresolved: 0, unresolvedFiles: [], failed: 0 })
    expect(events).toHaveLength(1)
    expect((events[0].minidumpSummary as { file: string }).file).toBe('retry.dmp')
  })

  it('P-02-1 半成品 dump 三轮：首轮 file-only（携指纹）→ 次轮注解齐全追加带注解行 → 第三轮跳过（R3：同 dump 3 次启动 ≤ 2 行）', () => {
    const dumpPath = `${PENDING_DIR}/half.dmp`
    // Crashpad 在进程死亡后异步写 dump：「崩溃→立即重启」窗口读到注解区未写全的半成品。
    // 真实半成品头部已完整（头部/流先写、注解字典后写）→ 用可读主模块的合法头部合成
    // （无 minidump 头的垃圾文件走 R5 归属未判不入账，见下方 unresolved 用例）
    const half = minidumpHeaderWith({ processId: 77, firstModule: TAIJI_RENDERER_PRIMARY_MODULE })
    const files: Record<string, Buffer> = { [dumpPath]: half }
    const fs = fakeFs([PENDING_DIR], files)
    const { crashLog, events } = createFakeCrashLog(files)
    const run = () =>
      backfillMinidumpSummaries({ pendingDir: PENDING_DIR, crashLogPath: CRASH_LOG_PATH, crashLog, fs })
    // 首轮：file-only 行照写（登记文件名，「不知道 ≠ 没打点」）；归属走判据②（本应用
    // 主模块在场，layer=renderer 有据），行携带 dumpFingerprint（R3 重试门的事实源）
    expect(run()).toEqual({ appended: 1, skipped: 0, skippedForeign: 0, skippedUnresolved: 0, unresolvedFiles: [], failed: 0 })
    expect(events[0]).toEqual({
      layer: 'renderer',
      event: 'crash',
      reason: 'minidump',
      minidumpSummary: { file: 'half.dmp', dumpFingerprint: expectedFingerprint(half) },
    })
    // Crashpad 写完（注入完整注解，文件内容变化 → 指纹失配）→ 次轮重试：再 append 带注解行
    const complete = Buffer.concat([annotation('ptype', 'renderer'), annotation('pid', '77')])
    files[dumpPath] = complete
    expect(run()).toEqual({ appended: 1, skipped: 0, skippedForeign: 0, skippedUnresolved: 0, unresolvedFiles: [], failed: 0 })
    expect(events[1]?.minidumpSummary).toMatchObject({ file: 'half.dmp', ptype: 'renderer', pid: 77 })
    expect(events[1]?.minidumpSummary).not.toHaveProperty('dumpFingerprint') // 完整行永不重填，不携指纹
    // 同一 file 两条行（file-only → 带注解）是设计允许形态：crash 行是追加日志，
    // 带注解行为归因权威
    expect(events).toHaveLength(2)
    // 第三轮：带注解行在完整档幂等集 → 跳过（重试收敛：3 次启动 ≤ 2 行）
    expect(run()).toEqual({ appended: 0, skipped: 0, skippedForeign: 0, skippedUnresolved: 0, unresolvedFiles: [], failed: 0 })
    expect(events).toHaveLength(2)
  })

  it('R3 注解永远缺席的合法 dump（本应用主模块 + 指纹不变）：3 次启动恒 1 行', () => {
    // R3 核心场景：判据②入账的 file-only 行若可无界重试，「注解真缺席」的合法 dump
    // 每次启动 +1 行。指纹不变 = 文件内容未变 = 解析必然同形 → 跳过
    const opaque = minidumpHeaderWith({ processId: 42, firstModule: TAIJI_RENDERER_PRIMARY_MODULE })
    const files: Record<string, Buffer> = { [`${PENDING_DIR}/opaque-own.dmp`]: opaque }
    const fs = fakeFs([PENDING_DIR], files)
    const { crashLog, events } = createFakeCrashLog(files)
    const run = () =>
      backfillMinidumpSummaries({ pendingDir: PENDING_DIR, crashLogPath: CRASH_LOG_PATH, crashLog, fs })
    const noAppend = { appended: 0, skipped: 0, skippedForeign: 0, skippedUnresolved: 0, unresolvedFiles: [], failed: 0 }
    expect(run()).toEqual({ appended: 1, skipped: 0, skippedForeign: 0, skippedUnresolved: 0, unresolvedFiles: [], failed: 0 })
    expect(events[0]?.minidumpSummary).toEqual({
      file: 'opaque-own.dmp',
      dumpFingerprint: expectedFingerprint(opaque),
    })
    expect(run()).toEqual(noAppend) // boot2：指纹未变 → 跳过
    expect(run()).toEqual(noAppend) // boot3：继续跳过（无上界回潮即此处红）
    expect(events).toHaveLength(1)
  })

  it('R3 旧版无指纹 file-only 行：重试一次后重写行携带指纹，下次启动收敛', () => {
    const dump = minidumpHeaderWith({ processId: 42, firstModule: TAIJI_RENDERER_PRIMARY_MODULE })
    const files: Record<string, Buffer> = {
      [`${PENDING_DIR}/legacy.dmp`]: dump,
      [CRASH_LOG_PATH]: Buffer.from(
        // 修复前写的 file-only 行无 dumpFingerprint → 无法证明文件未变 → 允许重试一次
        JSON.stringify({ layer: 'renderer', event: 'crash', minidumpSummary: { file: 'legacy.dmp' } }) + '\n',
      ),
    }
    const fs = fakeFs([PENDING_DIR], files)
    const { crashLog, events } = createFakeCrashLog(files)
    const run = () =>
      backfillMinidumpSummaries({ pendingDir: PENDING_DIR, crashLogPath: CRASH_LOG_PATH, crashLog, fs })
    expect(run()).toEqual({ appended: 1, skipped: 0, skippedForeign: 0, skippedUnresolved: 0, unresolvedFiles: [], failed: 0 })
    // 重写行携带当前指纹 → 下次启动指纹命中 → 跳过（收敛，不再每启动 +1）
    expect(events[0]?.minidumpSummary).toEqual({
      file: 'legacy.dmp',
      dumpFingerprint: expectedFingerprint(dump),
    })
    expect(run()).toEqual({ appended: 0, skipped: 0, skippedForeign: 0, skippedUnresolved: 0, unresolvedFiles: [], failed: 0 })
    // 旧行（崩溃日志文件内）+ 重写行 = 同 dump 共 2 行，此后恒定（收敛）
    expect(events).toHaveLength(1)
  })

  it('R3 dump 文件变化（mtime 变、内容同长）→ 指纹失配允许重试，重试后再收敛', () => {
    const dump = minidumpHeaderWith({ processId: 43, firstModule: TAIJI_RENDERER_PRIMARY_MODULE })
    const dumpPath = `${PENDING_DIR}/touched.dmp`
    const files: Record<string, Buffer> = { [dumpPath]: dump }
    const mtimeOverrides: Record<string, number> = {}
    const { crashLog, events } = createFakeCrashLog(files)
    const run = () =>
      backfillMinidumpSummaries({
        pendingDir: PENDING_DIR,
        crashLogPath: CRASH_LOG_PATH,
        crashLog,
        fs: fakeFs([PENDING_DIR], files, mtimeOverrides),
      })
    const noAppend = { appended: 0, skipped: 0, skippedForeign: 0, skippedUnresolved: 0, unresolvedFiles: [], failed: 0 }
    expect(run()).toEqual({ appended: 1, skipped: 0, skippedForeign: 0, skippedUnresolved: 0, unresolvedFiles: [], failed: 0 })
    expect(events[0]?.minidumpSummary).toMatchObject({ file: 'touched.dmp', dumpFingerprint: expectedFingerprint(dump) })
    // mtime 被触碰（如 Crashpad 收尾补写）→ 指纹失配 → 允许重试一次（新指纹入行）
    mtimeOverrides[dumpPath] = FAKE_MTIME_MS + 5_000
    expect(run()).toEqual({ appended: 1, skipped: 0, skippedForeign: 0, skippedUnresolved: 0, unresolvedFiles: [], failed: 0 })
    expect(events[1]?.minidumpSummary).toMatchObject({
      file: 'touched.dmp',
      dumpFingerprint: expectedFingerprint(dump, FAKE_MTIME_MS + 5_000),
    })
    expect(events).toHaveLength(2)
    // 指纹再次稳定 → 跳过（重试收敛）
    expect(run()).toEqual(noAppend)
    expect(events).toHaveLength(2)
  })

  it('崩溃日志缺失视为空集（首启全量回填）；坏行容忍（跳过继续解析）', () => {
    // 崩溃日志缺失（files 无该键）：existsSync false → 空集 → 全量回填
    const missingFiles: Record<string, Buffer> = { [`${PENDING_DIR}/a.dmp`]: annotation('ptype', 'renderer') }
    const { crashLog, events } = createFakeCrashLog(missingFiles)
    expect(
      backfillMinidumpSummaries({
        pendingDir: PENDING_DIR,
        crashLogPath: CRASH_LOG_PATH,
        crashLog,
        fs: fakeFs([PENDING_DIR], missingFiles),
      }),
    ).toEqual({ appended: 1, skipped: 0, skippedForeign: 0, skippedUnresolved: 0, unresolvedFiles: [], failed: 0 })
    expect(events).toHaveLength(1)
    // 坏行 + 好 file 混合：坏行跳过，好 file 幂等生效
    const badFiles: Record<string, Buffer> = {
      [`${PENDING_DIR}/a.dmp`]: annotation('ptype', 'renderer'),
      [CRASH_LOG_PATH]: Buffer.from(
        'not-json-at-all\n' +
          JSON.stringify({ minidumpSummary: { file: 'a.dmp', ptype: 'renderer' } }) +
          '\n',
      ),
    }
    const { crashLog: crashLog2, events: events2 } = createFakeCrashLog(badFiles)
    expect(
      backfillMinidumpSummaries({
        pendingDir: PENDING_DIR,
        crashLogPath: CRASH_LOG_PATH,
        crashLog: crashLog2,
        fs: fakeFs([PENDING_DIR], badFiles),
      }),
    ).toEqual({ appended: 0, skipped: 0, skippedForeign: 0, skippedUnresolved: 0, unresolvedFiles: [], failed: 0 })
    expect(events2).toHaveLength(0)
  })

  it('F-05-2 读取失败条目（目录占位 EISDIR）跳过：不 append、skipped=1，真实 dump 照常', () => {
    const warn = vi.fn()
    const files: Record<string, Buffer> = { [`${PENDING_DIR}/real.dmp`]: annotation('ptype', 'renderer') }
    const base = fakeFs([PENDING_DIR], files)
    const dirEntry = `${PENDING_DIR}/dir-not-dump.dmp`
    const fs: MinidumpBackfillFsOps = {
      ...base,
      // 目录也是 readdirSync 的条目：*.dmp 命中后 readHead 抛 EISDIR（open 成功 / read 失败）
      readdirSync: () => ['dir-not-dump.dmp', 'real.dmp'],
      readHead: (p, maxBytes) => {
        if (p === dirEntry) throw new Error(`EISDIR: illegal operation on a directory, read '${p}'`)
        return base.readHead(p, maxBytes)
      },
    }
    const { crashLog, events } = createFakeCrashLog(files)
    const result = backfillMinidumpSummaries({
      pendingDir: PENDING_DIR,
      crashLogPath: CRASH_LOG_PATH,
      crashLog,
      logger: { warn },
      fs,
    })
    // 读失败 = 无法证明是可读 dump：零 append（绝不凭空注解伪造 {file, layer, reason} 崩溃行）
    expect(result).toEqual({ appended: 1, skipped: 1, skippedForeign: 0, skippedUnresolved: 0, unresolvedFiles: [], failed: 0 })
    expect(events).toHaveLength(1)
    expect((events[0].minidumpSummary as { file: string }).file).toBe('real.dmp')
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toContain('dir-not-dump.dmp')
    expect(warn.mock.calls[0][0]).toContain('skipped')
  })

  it('F-05-3 写失败回执：崩溃日志不可写（append 静默吞错零落盘）→ appended=0 / failed=N', () => {
    const files: Record<string, Buffer> = {
      [`${PENDING_DIR}/a.dmp`]: annotation('ptype', 'renderer'),
      [`${PENDING_DIR}/b.dmp`]: annotation('ptype', 'renderer'),
    }
    const { crashLog, events } = createUnwritableCrashLog()
    const result = backfillMinidumpSummaries({
      pendingDir: PENDING_DIR,
      crashLogPath: CRASH_LOG_PATH,
      crashLog,
      fs: fakeFs([PENDING_DIR], files),
    })
    expect(events).toHaveLength(2) // append 确实被调用了两次（writer 内部吞掉写失败）
    expect(files[CRASH_LOG_PATH]).toBeUndefined() // 零落盘
    // 回执必须与磁盘事实一致，不能把 append 次数当写成功次数（假成功回执）
    expect(result).toEqual({ appended: 0, skipped: 0, skippedForeign: 0, skippedUnresolved: 0, unresolvedFiles: [], failed: 2 })
  })

  it('F-05-3 部分落盘：回执按写后回读逐条判定（appended=1 / failed=1）', () => {
    const files: Record<string, Buffer> = {
      [`${PENDING_DIR}/ok.dmp`]: annotation('ptype', 'renderer'),
      [`${PENDING_DIR}/lost.dmp`]: annotation('ptype', 'renderer'),
    }
    const events: CrashRunLogEvent[] = []
    let attempted = 0
    const crashLog: CrashLogWriter = {
      append: (event: CrashRunLogEvent) => {
        events.push(event)
        attempted += 1
        if (attempted > 1) return // 第二条静默丢失（磁盘满 / 轮转中途失败形态）
        files[CRASH_LOG_PATH] = Buffer.from(JSON.stringify(event) + '\n')
      },
    }
    const result = backfillMinidumpSummaries({
      pendingDir: PENDING_DIR,
      crashLogPath: CRASH_LOG_PATH,
      crashLog,
      fs: fakeFs([PENDING_DIR], files),
    })
    expect(result).toEqual({ appended: 1, skipped: 0, skippedForeign: 0, skippedUnresolved: 0, unresolvedFiles: [], failed: 1 })
  })

  it('单文件读失败跳过；扫描级失败：warn + 零回执零抛错', () => {
    const warn = vi.fn()
    const files: Record<string, Buffer> = { [`${PENDING_DIR}/broken.dmp`]: Buffer.alloc(4) }
    const fs = fakeFs([PENDING_DIR], files)
    const failingReadHead: MinidumpBackfillFsOps = {
      ...fs,
      readHead: () => {
        throw new Error('EIO: dump read failed')
      },
    }
    const { crashLog, events } = createFakeCrashLog(files)
    const result = backfillMinidumpSummaries({
      pendingDir: PENDING_DIR,
      crashLogPath: CRASH_LOG_PATH,
      crashLog,
      logger: { warn },
      fs: failingReadHead,
    })
    expect(result).toEqual({ appended: 0, skipped: 1, skippedForeign: 0, skippedUnresolved: 0, unresolvedFiles: [], failed: 0 })
    expect(events).toHaveLength(0)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toContain('broken.dmp')

    // 扫描级失败（readdirSync 抛）：warn + 零回执
    warn.mockClear()
    const { crashLog: crashLog2, events: events2 } = createFakeCrashLog({})
    const failingScan: MinidumpBackfillFsOps = {
      ...fs,
      readdirSync: () => {
        throw new Error('EACCES: scan failed')
      },
    }
    expect(
      backfillMinidumpSummaries({
        pendingDir: PENDING_DIR,
        crashLogPath: CRASH_LOG_PATH,
        crashLog: crashLog2,
        logger: { warn },
        fs: failingScan,
      }),
    ).toEqual({ appended: 0, skipped: 0, skippedForeign: 0, skippedUnresolved: 0, unresolvedFiles: [], failed: 0 })
    expect(events2).toHaveLength(0)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toContain('scan failed')
  })

  it('F-04-4 60KB v8-oom-location 回填行受字符帽约束（不落 60KB 单行）', () => {
    // ptype 在场（真实 renderer OOM dump 形态：Crashpad 恒写 ptype）→ 归属可判（R5），
    // 本用例验的是 60KB 注解值经字符帽后不撑巨行
    const files: Record<string, Buffer> = {
      [`${PENDING_DIR}/huge.dmp`]: Buffer.concat([
        annotation('ptype', 'renderer'),
        annotation('v8-oom-location', 'L'.repeat(60_000)),
      ]),
    }
    const { crashLog } = createFakeCrashLog(files)
    const result = backfillMinidumpSummaries({
      pendingDir: PENDING_DIR,
      crashLogPath: CRASH_LOG_PATH,
      crashLog,
      fs: fakeFs([PENDING_DIR], files),
    })
    expect(result).toEqual({ appended: 1, skipped: 0, skippedForeign: 0, skippedUnresolved: 0, unresolvedFiles: [], failed: 0 })
    const line = writtenCrashLogText(files).trim()
    // 行 = JSON 外壳 + 截断后的 location：60000 字节注解不得原样落成单行
    expect(line.length).toBeLessThanOrEqual(V8_OOM_LOCATION_MAX_CHARS + LINE_ENVELOPE_MAX_CHARS)
    const parsed = JSON.parse(line) as CrashRunLogEvent
    expect(parsed.minidumpSummary?.v8OomLocation).toHaveLength(V8_OOM_LOCATION_MAX_CHARS)
    expect(parsed.reason).toBe('oom')
  })

  it('logger 缺席：失败静默降级零抛错；大 dump 只读扫描窗口内头部（readHead 收 maxBytes）', () => {
    const files: Record<string, Buffer> = { [`${PENDING_DIR}/big.dmp`]: annotation('ptype', 'renderer') }
    const readHeadCalls: Array<{ path: string; maxBytes: number }> = []
    const base = fakeFs([PENDING_DIR], files)
    const fs: MinidumpBackfillFsOps = {
      ...base,
      readHead: (p, maxBytes) => {
        readHeadCalls.push({ path: p, maxBytes })
        return base.readHead(p, maxBytes)
      },
    }
    const { crashLog, events } = createFakeCrashLog(files)
    expect(
      backfillMinidumpSummaries({ pendingDir: PENDING_DIR, crashLogPath: CRASH_LOG_PATH, crashLog, fs }),
    ).toEqual({ appended: 1, skipped: 0, skippedForeign: 0, skippedUnresolved: 0, unresolvedFiles: [], failed: 0 })
    expect(events).toHaveLength(1)
    expect(readHeadCalls[0].maxBytes).toBe(2 * 1024 * 1024)
  })
})

// ── F-05-1 非常规文件拒读（FIFO 防启动阻塞）──────────────────────────────

describe('F-05-1 / R4 非常规文件拒读（O_NONBLOCK open + fstat 复核，防启动阻塞）', () => {
  it('守卫单元：非常规 stat（FIFO/socket/dir 形态）抛 ENOTREG，常规放行', () => {
    expect(() => assertRegularFileForRead({ isFile: () => false }, 'p/fifo.dmp')).toThrow(/ENOTREG/)
    expect(() => assertRegularFileForRead({ isFile: () => true }, 'p/ok.dmp')).not.toThrow()
  })

  it('realFs 真实现：目录在读路径拒读，错误来自 fstat 复核（open 成功后拒，句柄关闭）', () => {
    // os.tmpdir() 是真实存在的目录（只读，零写入）：目录可被 O_RDONLY|O_NONBLOCK 打开
    // （非阻塞），ENOTREG 来自 open 后的 fstat isFile 复核——FIFO 同理：R4 后阻塞点
    // （open 本身）已被 O_NONBLOCK 拆除，fstat 在已打开的 fd 上拒非常规
    expect(() => realFs.readHead(tmpdir(), 16)).toThrow(/ENOTREG/)
    expect(() => realFs.readText(tmpdir())).toThrow(/ENOTREG/)
  })

  it('R4 单元：open 成功返回 fd、fstat 判 FIFO → 抛 ENOTREG、readSync 永不触达、fd 关闭', () => {
    // R4 核心回归：lstat 前置对 stat→open 窗口内的 FIFO 置换不设防；O_NONBLOCK 使
    // open 立即返回（无写端 FIFO 不阻塞），fstat 在 fd 上拒非常规——read 绝不在
    // 未验证的句柄上发生（阻塞面归零）
    const calls: string[] = []
    const primitives: MinidumpFileReadPrimitives = {
      lstatSync: (p) => {
        calls.push(`lstat:${p}`)
        return { isFile: () => true } // lstat 时刻还是常规文件（置换发生在 open 前）
      },
      openSync: (p, flags) => {
        calls.push(`open:${p}:${flags}`)
        return 42 // fake fd：O_NONBLOCK open 立即返回
      },
      fstatSync: (fd) => {
        calls.push(`fstat:${fd}`)
        return { isFile: () => false } // 打开后发现被置换成无写端 FIFO
      },
      readSync: () => {
        calls.push('read')
        throw new Error('read must never be reached on unverified fd')
      },
      closeSync: (fd) => {
        calls.push(`close:${fd}`)
      },
    }
    expect(() => readRegularFileHead('pending/swapped.dmp', 64, primitives)).toThrow(/ENOTREG/)
    expect(() => readRegularFileText('pending/swapped.dmp', primitives)).toThrow(/ENOTREG/)
    expect(calls.filter((c) => c.startsWith('read'))).toHaveLength(0) // 不 read
    expect(calls.filter((c) => c.startsWith('close'))).toHaveLength(2) // 两条读路径各自关 fd
    // O_NONBLOCK 语义在位：open flags = O_RDONLY | O_NONBLOCK（非 win32 路径）
    const openFlags = calls
      .filter((c) => c.startsWith('open:'))
      .map((c) => Number(c.split(':')[2]))
    expect(openFlags).toHaveLength(2)
    for (const flags of openFlags) {
      expect(flags).toBe(fsConstants.O_RDONLY | fsConstants.O_NONBLOCK)
    }
  })

  it('R4 单元：fstat 判常规 → 从已验证 fd 读，读后关 fd（常规路径不回退）', () => {
    const payload = Buffer.from('MDMP-regular-payload')
    const calls: string[] = []
    const primitives: MinidumpFileReadPrimitives = {
      lstatSync: () => ({ isFile: () => true }),
      openSync: (p, flags) => {
        calls.push(`open:${flags}`)
        return 7
      },
      fstatSync: (fd) => {
        calls.push(`fstat:${fd}`)
        return { isFile: () => true }
      },
      readSync: (fd, buffer, offset, length) => {
        calls.push(`read:${fd}`)
        payload.copy(buffer, offset, 0, Math.min(length, payload.length))
        return Math.min(length, payload.length)
      },
      closeSync: (fd) => {
        calls.push(`close:${fd}`)
      },
    }
    expect(readRegularFileHead('pending/ok.dmp', 64, primitives)).toEqual(payload)
    // open flags = O_RDONLY | O_NONBLOCK（非 win32 路径），fstat 通过后 read 关闭前发生
    expect(calls[0]).toBe(`open:${fsConstants.O_RDONLY | fsConstants.O_NONBLOCK}`)
    expect(calls.some((c) => c.startsWith('fstat:7'))).toBe(true)
    expect(calls.at(-1)).toBe('close:7')
  })

  it('R4 dump 为 FIFO 形态（lstat→open 窗口置换）：open 后拒读 → skipped 计数、零 append，真实 dump 照常', () => {
    const warn = vi.fn()
    const fifoPath = `${PENDING_DIR}/fifo.dmp`
    const files: Record<string, Buffer> = {
      [fifoPath]: annotation('ptype', 'renderer'),
      [`${PENDING_DIR}/real.dmp`]: annotation('ptype', 'renderer'),
    }
    const base = fakeFs([PENDING_DIR], files)
    // fake 侧复现真实守卫链：readHead 委托 readRegularFileHead 注入假原语——open 返回
    // fd、fstat 报 FIFO（置换发生在 lstat 后）→ ENOTREG 按读失败走。崩溃日志读取走
    // base 正常路径（FIFO 只发生在 dump 上）
    const fifoPrimitives = fifoPrimitivesFor(fifoPath)
    const fs: MinidumpBackfillFsOps = {
      ...base,
      readHead: (p, maxBytes) =>
        p === fifoPath ? readRegularFileHead(p, maxBytes, fifoPrimitives) : base.readHead(p, maxBytes),
    }
    const { crashLog, events } = createFakeCrashLog(files)
    const result = backfillMinidumpSummaries({
      pendingDir: PENDING_DIR,
      crashLogPath: CRASH_LOG_PATH,
      crashLog,
      logger: { warn },
      fs,
    })
    expect(result).toEqual({ appended: 1, skipped: 1, skippedForeign: 0, skippedUnresolved: 0, unresolvedFiles: [], failed: 0 })
    expect(events).toHaveLength(1)
    expect((events[0].minidumpSummary as { file: string }).file).toBe('real.dmp')
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toContain('fifo.dmp')
    expect(warn.mock.calls[0][0]).toContain('skipped')
  })

  it('R4 崩溃日志为 FIFO 形态：幂等集读空 + 回读命中不到 → failed 三段式回执（不阻塞）', () => {
    const files: Record<string, Buffer> = {
      [`${PENDING_DIR}/a.dmp`]: annotation('ptype', 'renderer'),
      [CRASH_LOG_PATH]: Buffer.alloc(0), // existsSync true → readText 触达真实守卫链
    }
    const base = fakeFs([PENDING_DIR], files)
    const fs: MinidumpBackfillFsOps = {
      ...base,
      readText: (p) => readRegularFileText(p, fifoPrimitivesFor(CRASH_LOG_PATH)),
    }
    const { crashLog, events } = createFakeCrashLog(files)
    const result = backfillMinidumpSummaries({ pendingDir: PENDING_DIR, crashLogPath: CRASH_LOG_PATH, crashLog, fs })
    // append 照常被调（幂等集为空），但回读拒读 → 无法证明落盘 → failed=N（回执三段式）
    expect(events).toHaveLength(1)
    expect(result).toEqual({ appended: 0, skipped: 0, skippedForeign: 0, skippedUnresolved: 0, unresolvedFiles: [], failed: 1 })
  })
})

// ── P-08-1 minidump 头部 facts 与 layer 判据（R7 五值映射 / R5 归属未定不入账）────

/** 合成 minidump 二进制头：header + 流目录 + MiscInfo(ProcessId@+8) + ModuleList(首模块名)。 */
function minidumpHeaderWith(opts: { processId?: number; firstModule?: string }): Buffer {
  const dirRva = 32
  const miscRva = dirRva + 2 * 12
  const misc = Buffer.alloc(24)
  misc.writeUInt32LE(24, 0) // SizeOfInfo
  misc.writeUInt32LE(0x147, 4) // flags1 位掩码（真实 dump 实测形态：+4 不是 pid）
  misc.writeUInt32LE(opts.processId ?? 0, 8) // ProcessId 在 +8
  const modListRva = miscRva + 24
  const mod = Buffer.alloc(108)
  const name =
    opts.firstModule === undefined
      ? null
      : (() => {
          const utf16 = Buffer.from(opts.firstModule, 'utf16le')
          return Buffer.concat([u32le(utf16.length), utf16, Buffer.from([0, 0])])
        })()
  mod.writeUInt32LE(modListRva + 4 + 108, 20) // ModuleNameRva
  const dir = Buffer.alloc(24)
  dir.writeUInt32LE(15, 0) // MiscInfo stream
  dir.writeUInt32LE(24, 4)
  dir.writeUInt32LE(miscRva, 8)
  dir.writeUInt32LE(4, 12) // ModuleList stream
  dir.writeUInt32LE(4 + 108 + (name?.length ?? 0), 16)
  dir.writeUInt32LE(modListRva, 20)
  const header = Buffer.alloc(32)
  header.writeUInt32LE(0x504d444d, 0) // 'MDMP'
  header.writeUInt32LE(4, 4) // version
  header.writeUInt32LE(2, 8) // numberOfStreams
  header.writeUInt32LE(dirRva, 12)
  const head = Buffer.concat([header, dir, misc, u32le(1), mod, ...(name !== null ? [name] : [])])
  // Crashpad SimpleStringDictionary 是连续 u32 数组：后续拼接的结构化注解条目（annotation()）
  // 须全局 4 字节对齐才符合真实 dump 布局——不对齐时 extractPrefixedValue 的 vLen 读会
  // 撳 pad 字节、守卫拒读（宁缺席不误读），注解被丢弃。真实 dump 无此问题（dict 本身对齐）。
  return Buffer.concat([head, Buffer.alloc((4 - (head.length % 4)) % 4)])
}

/** prod 真实 dump 主模块形态（占位用户名，非本机路径；macOS Crashpad 首模块 = 主可执行文件全路径）。 */
const NODE_PRIMARY_MODULE = '/Users/dev/.nvm/versions/node/v24.11.1/bin/node'
const TAIJI_RENDERER_PRIMARY_MODULE =
  '/Applications/TaiJi.app/Contents/Frameworks/太极 Helper (Renderer).app/Contents/MacOS/太极 Helper (Renderer)'

/** R7 ptype→layer 映射独立真值表（对拍基准，刻意不复用被测实现）。 */
const PTYPE_TO_LAYER_TRUTH: Readonly<Record<string, string>> = {
  browser: 'main',
  renderer: 'renderer',
  'gpu-process': 'gpu',
  utility: 'utility',
}

describe('P-08-1 minidump 头部 facts 与 layer 判据（R7 五值映射 / R5 归属未定不入账）', () => {
  it('parseMinidumpHeaderFacts：MiscInfo ProcessId@+8 与首模块名 UTF-16LE 解码；非 minidump / 越窗截断双 null', () => {
    const facts = parseMinidumpHeaderFacts(
      minidumpHeaderWith({ processId: 12649, firstModule: '/Applications/TaiJi.app/Contents/MacOS/TaiJi' }),
    )
    expect(facts.processId).toBe(12649)
    expect(facts.primaryModuleName).toBe('/Applications/TaiJi.app/Contents/MacOS/TaiJi')
    // 非 minidump（签名不符——普通注解 buffer 形态）→ 双 null
    expect(parseMinidumpHeaderFacts(Buffer.concat([annotation('ptype', 'renderer')]))).toEqual({
      processId: null,
      primaryModuleName: null,
    })
    // 头部越窗截断（只余 16 字节）→ 双 null（超窗按缺席，不抛）
    expect(parseMinidumpHeaderFacts(minidumpHeaderWith({ processId: 5 }).subarray(0, 16))).toEqual({
      processId: null,
      primaryModuleName: null,
    })
  })

  it('isOwnPrimaryModule：taiji/electron 标记词命中（含太极 Helper 全路径），node/fallow 不命中', () => {
    expect(isOwnPrimaryModule('/Applications/TaiJi.app/Contents/MacOS/TaiJi')).toBe(true)
    expect(isOwnPrimaryModule(TAIJI_RENDERER_PRIMARY_MODULE)).toBe(true)
    expect(isOwnPrimaryModule('/Users/dev/electron/dist/Electron.app/Contents/MacOS/Electron')).toBe(true)
    expect(isOwnPrimaryModule(NODE_PRIMARY_MODULE)).toBe(false)
    expect(
      isOwnPrimaryModule('/Users/dev/.nvm/lib/node_modules/fallow/node_modules/@fallow-cli/darwin-arm64/fallow'),
    ).toBe(false)
  })

  it('主模块 node（app 派生 Node 子进程，无 ptype）→ skipForeign：零 append 零伪造行', () => {
    const dump = Buffer.concat([
      minidumpHeaderWith({ processId: 32771, firstModule: NODE_PRIMARY_MODULE }),
      Buffer.from('binary memory without annotations'),
    ])
    const files: Record<string, Buffer> = { [`${PENDING_DIR}/node.dmp`]: dump }
    const { crashLog, events } = createFakeCrashLog(files)
    const result = backfillMinidumpSummaries({
      pendingDir: PENDING_DIR,
      crashLogPath: CRASH_LOG_PATH,
      crashLog,
      fs: fakeFs([PENDING_DIR], files),
    })
    // P-08-1 核心：此前该形态 11/11 被伪记成 Taiji renderer 崩溃行；现在不入账 + 独立计数
    expect(result).toEqual({ appended: 0, skipped: 0, skippedForeign: 1, skippedUnresolved: 0, unresolvedFiles: [], failed: 0 })
    expect(events).toHaveLength(0)
    expect(files[CRASH_LOG_PATH]).toBeUndefined() // 连 file-only 登记行也不写（非本应用不入账）
  })

  it('主模块太极 Helper（本应用 renderer，无 ptype）→ 入账归 renderer，行携指纹、无降级标注', () => {
    const dump = minidumpHeaderWith({ processId: 57901, firstModule: TAIJI_RENDERER_PRIMARY_MODULE })
    const files: Record<string, Buffer> = { [`${PENDING_DIR}/helper.dmp`]: dump }
    const { crashLog, events } = createFakeCrashLog(files)
    const result = backfillMinidumpSummaries({
      pendingDir: PENDING_DIR,
      crashLogPath: CRASH_LOG_PATH,
      crashLog,
      fs: fakeFs([PENDING_DIR], files),
    })
    expect(result).toEqual({ appended: 1, skipped: 0, skippedForeign: 0, skippedUnresolved: 0, unresolvedFiles: [], failed: 0 })
    // 判据②命中本应用模块 → layer 归 renderer 是有据派生（主模块在场）；file-only 行
    // 携 dumpFingerprint（R3 重试门），不携带任何降级标注（R5 已删 fallback）
    expect(events[0]).toEqual({
      layer: 'renderer',
      event: 'crash',
      reason: 'minidump',
      minidumpSummary: { file: 'helper.dmp', dumpFingerprint: expectedFingerprint(dump) },
    })
  })

  it('ptype 优先于主模块：ptype=renderer + 主模块 node → 按 ptype 入账（不 skip）', () => {
    // 判据①在场即权威，不看主模块：真实 renderer dump 的主模块本就是本应用形态，
    // 但 ptype 在场时判定顺序必须与主模块无关（①→②→③）
    const dump = Buffer.concat([
      minidumpHeaderWith({ processId: 57901, firstModule: NODE_PRIMARY_MODULE }),
      annotation('ptype', 'renderer'),
      annotation('pid', '57901'),
    ])
    const files: Record<string, Buffer> = { [`${PENDING_DIR}/ptype-first.dmp`]: dump }
    const { crashLog, events } = createFakeCrashLog(files)
    const result = backfillMinidumpSummaries({
      pendingDir: PENDING_DIR,
      crashLogPath: CRASH_LOG_PATH,
      crashLog,
      fs: fakeFs([PENDING_DIR], files),
    })
    expect(result).toEqual({ appended: 1, skipped: 0, skippedForeign: 0, skippedUnresolved: 0, unresolvedFiles: [], failed: 0 })
    expect(events[0]).toMatchObject({ layer: 'renderer', minidumpSummary: { ptype: 'renderer', pid: 57901 } })
  })

  it('ptype=browser → main；header 在场不影响①判据（复验 P-08-1 后旧行为不回退）', () => {
    const dump = Buffer.concat([
      minidumpHeaderWith({ processId: 12649, firstModule: '/Applications/TaiJi.app/Contents/MacOS/TaiJi' }),
      annotation('ptype', 'browser'),
    ])
    const files: Record<string, Buffer> = { [`${PENDING_DIR}/browser-hdr.dmp`]: dump }
    const { crashLog, events } = createFakeCrashLog(files)
    const result = backfillMinidumpSummaries({
      pendingDir: PENDING_DIR,
      crashLogPath: CRASH_LOG_PATH,
      crashLog,
      fs: fakeFs([PENDING_DIR], files),
    })
    expect(result).toEqual({ appended: 1, skipped: 0, skippedForeign: 0, skippedUnresolved: 0, unresolvedFiles: [], failed: 0 })
    expect(events[0]).toMatchObject({ layer: 'main', reason: 'minidump' })
  })

  it('R7 ptype→layer 五值映射：gpu-process→gpu / utility→utility / ppapi·crasher→unknown（各一条）', () => {
    // R7 问题本体：旧二值收窄把四种 ptype 全写 layer=renderer，D2 按 layer 统计归因错配
    const ptypes = [
      { ptype: 'gpu-process', layer: 'gpu' },
      { ptype: 'utility', layer: 'utility' },
      { ptype: 'ppapi', layer: 'unknown' },
      { ptype: 'crasher', layer: 'unknown' },
    ]
    const files: Record<string, Buffer> = {}
    for (const { ptype } of ptypes) {
      files[`${PENDING_DIR}/${ptype}.dmp`] = Buffer.concat([
        annotation('ptype', ptype),
        annotation('v8-oom-location', 'Reached heap limit'),
      ])
    }
    const fs = fakeFs([PENDING_DIR], files)
    const { crashLog, events } = createFakeCrashLog(files)
    const result = backfillMinidumpSummaries({
      pendingDir: PENDING_DIR,
      crashLogPath: CRASH_LOG_PATH,
      crashLog,
      fs,
    })
    expect(result).toEqual({ appended: 4, skipped: 0, skippedForeign: 0, skippedUnresolved: 0, unresolvedFiles: [], failed: 0 })
    const byFile = new Map(events.map((e) => [(e.minidumpSummary as { file: string }).file, e]))
    for (const { ptype, layer } of ptypes) {
      expect(byFile.get(`${ptype}.dmp`), `ptype ${ptype} layer 映射失败`).toMatchObject({
        layer,
        reason: 'oom',
        minidumpSummary: { ptype }, // ptype 原值留在 minidumpSummary，layer 由其派生
      })
    }
    // 词表封闭性：五值之外的 layer 值不出现
    for (const event of events) {
      expect(['main', 'renderer', 'gpu', 'utility', 'unknown']).toContain(event.layer)
    }
    expect(events.map((e) => e.layer)).not.toContain('renderer') // 不再二值收窄误归
  })
})

// ── P-09-1 形态 B 值白名单 + P-07-9 解析回退可观测 ────────────────────────

describe('P-09-1 形态 B 值白名单（0600 dump 用户文本不得流入 0644 崩溃日志）', () => {
  it('行首注入 v8-oom-location=sk-live-…：值按缺席（不产 reason=oom），回退可观测', () => {
    // 合成攻击形态：dump 内存区任意行首 v8-oom-location=<秘密>（此前原样落值）
    const dump = Buffer.concat([
      annotation('ptype', 'renderer'),
      Buffer.from('\n\nv8-oom-location=sk-live-abc123XYZdef456GHI789jkl012\n'),
    ])
    expect(parseMinidumpAnnotations(dump)).toEqual({ ptype: 'renderer' })
    const reasons: string[] = []
    parseMinidumpAnnotations(dump, (r) => reasons.push(r))
    expect(reasons).toHaveLength(1)
    expect(reasons[0]).toContain('v8-oom-location')
    expect(reasons[0]).toContain('白名单')
  })

  it('形态 B 合法崩点描述照常通过（真实 prod 值形态：含空格短描述 / file:line:col）', () => {
    expect(parseMinidumpAnnotations(Buffer.from('\nv8-oom-location=Reached heap limit\n'))).toEqual({
      v8OomLocation: 'Reached heap limit',
    })
    expect(
      parseMinidumpAnnotations(Buffer.from('\nv8-oom-location=Ineffective mark-compacts near heap limit\n')),
    ).toEqual({ v8OomLocation: 'Ineffective mark-compacts near heap limit' })
    expect(parseMinidumpAnnotations(Buffer.from('\nv8-oom-location=foo.js:42:17\n'))).toEqual({
      v8OomLocation: 'foo.js:42:17',
    })
  })

  it('Bearer 凭据 / 长 base64 秘密形态拒收；超长值（越 512 帽）拒收不截断放行', () => {
    const reasons: string[] = []
    const bearer = parseMinidumpAnnotations(
      Buffer.from('\nv8-oom-location=Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9\n'),
      (r) => reasons.push(r),
    )
    expect(bearer).toEqual({})
    const base64 = parseMinidumpAnnotations(
      Buffer.from(`\nv8-oom-location=${'A'.repeat(64)}\n`),
      (r) => reasons.push(r),
    )
    expect(base64).toEqual({})
    expect(parseMinidumpAnnotations(Buffer.from(`\nv8-oom-location=${'x'.repeat(600)}\n`))).toEqual({})
    expect(reasons).toHaveLength(2)
  })

  it('键白名单：dump 内存区其它 k=v 文本（环境变量 / 会话内容）永不提取', () => {
    const dump = Buffer.from('\nPI_SUBAGENT_TASK=你是 gate 修复工程师\nTAIJI_AGENT_DATA_DIR=/tmp/secret\nPATH=/usr/bin:/bin')
    expect(parseMinidumpAnnotations(dump)).toEqual({})
  })

  it('回填链路：sk-live 注入 dump → reason=minidump（非 oom）+ 每文件恰一条回退 warn', () => {
    const warn = vi.fn()
    const dump = Buffer.concat([
      annotation('ptype', 'renderer'),
      Buffer.from('\n\nv8-oom-location=sk-live-abc123XYZdef456GHI789jkl012\n'),
    ])
    const files: Record<string, Buffer> = { [`${PENDING_DIR}/injected.dmp`]: dump }
    const { crashLog, events } = createFakeCrashLog(files)
    const result = backfillMinidumpSummaries({
      pendingDir: PENDING_DIR,
      crashLogPath: CRASH_LOG_PATH,
      crashLog,
      logger: { warn },
      fs: fakeFs([PENDING_DIR], files),
    })
    expect(result).toEqual({ appended: 1, skipped: 0, skippedForeign: 0, skippedUnresolved: 0, unresolvedFiles: [], failed: 0 })
    expect(events[0]?.reason).toBe('minidump') // 注入值被拒 → 无 v8OomLocation → 非 oom
    expect(warn).toHaveBeenCalledTimes(1) // 每文件汇总一条（不逐键刷屏）
    expect(warn.mock.calls[0][0]).toContain('injected.dmp')
    expect(warn.mock.calls[0][0]).toContain('注解解析回退')
    // 注入值原文不得落崩溃日志（P-09-1 安全断言：0600 dump 用户文本不进 0644 面）
    expect(writtenCrashLogText(files)).not.toContain('sk-live-abc123')
  })

  it('正常 dump 零回退 warn（回退出口只在异常/拒绝时触发，不刷屏）', () => {
    const warn = vi.fn()
    const files: Record<string, Buffer> = {
      [`${PENDING_DIR}/clean.dmp`]: Buffer.concat([annotation('ptype', 'renderer'), annotation('pid', '9')]),
    }
    const { crashLog } = createFakeCrashLog(files)
    backfillMinidumpSummaries({
      pendingDir: PENDING_DIR,
      crashLogPath: CRASH_LOG_PATH,
      crashLog,
      logger: { warn },
      fs: fakeFs([PENDING_DIR], files),
    })
    expect(warn).not.toHaveBeenCalled()
  })
})

// ── F-04-1 真实 dump 对拍（只读；真实目录缺席时整段 skip）─────────────────

/**
 * 独立真值解码器（对拍基准；与 prune-attacks probes/p04-1-real-attribution.mts 的
 * truthAnnotation 同算法）：按 Crashpad SimpleStringDictionary 实布局独立解码，刻意
 * 不复用被测实现——两边同绿才算对拍成立。
 */
function truthAnnotation(buf: Buffer, key: string): string | undefined {
  const k = Buffer.from(key, 'utf8')
  let from = 0
  while (true) {
    const at = buf.indexOf(k, from)
    if (at < 0) return undefined
    from = at + 1
    if (at < 4) continue
    if (buf.readUInt32LE(at - 4) !== k.length) continue
    if (buf[at + k.length] !== 0) continue
    const afterKey = at + k.length + 1
    const vLenAt = afterKey + ((4 - (afterKey % 4)) % 4)
    if (vLenAt + 4 > buf.length) continue
    const vLen = buf.readUInt32LE(vLenAt)
    if (vLen <= 0 || vLen > 65536 || vLenAt + 4 + vLen > buf.length) continue
    return buf.toString('utf8', vLenAt + 4, vLenAt + 4 + vLen)
  }
}

const REAL_PENDING_DIR = join(homedir(), '.taiji', 'crash-dumps', 'pending')
/** 真实 dump 清单（只读枚举；目录缺席 / 枚举失败 = 空集 → 对拍段 skip，CI 环境恒 skip）。 */
const REAL_DUMP_NAMES: string[] = (() => {
  try {
    if (!existsSync(REAL_PENDING_DIR)) return []
    return readdirSync(REAL_PENDING_DIR)
      .filter((name) => name.endsWith('.dmp'))
      .sort()
  } catch {
    return []
  }
})()

function readRealDumpHead(name: string): Buffer {
  const p = join(REAL_PENDING_DIR, name)
  const fd = openSync(p, 'r')
  try {
    const buf = Buffer.alloc(2 * 1024 * 1024)
    const read = readSync(fd, buf, 0, buf.length, 0)
    return buf.subarray(0, read)
  } finally {
    closeSync(fd)
  }
}

const itRealDumps = it.skipIf(REAL_DUMP_NAMES.length === 0)

describe('F-04-1 + P-08-1 真实 dump 对拍（只读扫 crash-dumps/pending，零写入）', () => {
  itRealDumps('foreign 判定（node/fallow 主模块不入账）+ 本应用 dump 注解与 layer 逐项对拍真值', () => {
    // 回填走内存 fake 崩溃日志（零写入）：对拍只读触点 = pending 目录枚举 + dump 读头
    const events: CrashRunLogEvent[] = []
    const crashLog: CrashLogWriter = {
      append: (event: CrashRunLogEvent) => {
        events.push(event)
      },
    }
    backfillMinidumpSummaries({
      pendingDir: REAL_PENDING_DIR,
      crashLogPath: join(tmpdir(), 'minidump-backfill-diff-test-no-such-crash-log.jsonl'),
      crashLog,
    })
    const rows = new Map<string, CrashRunLogEvent>()
    for (const event of events) {
      const file = event.minidumpSummary?.file
      if (typeof file === 'string' && file.length > 0) rows.set(file, event)
    }
    let foreign = 0
    let unresolved = 0
    const layerDistribution = new Map<string, number>()
    for (const name of REAL_DUMP_NAMES) {
      const head = readRealDumpHead(name)
      const facts = parseMinidumpHeaderFacts(head)
      // MiscInfo ProcessId 信号可得性（prod 实测全量可得；缺席只降日志对照不阻断）
      expect(facts.processId, `MiscInfo ProcessId 不可得: ${name}`).not.toBeNull()
      const parsed = parseMinidumpAnnotations(head)
      if (facts.primaryModuleName !== null && !isOwnPrimaryModule(facts.primaryModuleName)) {
        // P-08-1：非本应用主模块（app 派生 Node 子进程 node/fallow）不入账——零伪造行
        foreign += 1
        expect(rows.has(name), `foreign dump ${name} 不应产回填行`).toBe(false)
        continue
      }
      if (facts.primaryModuleName === null && parsed.ptype === undefined) {
        // R5：ptype 与主模块事实都读不到（含 ModuleList RVA 越窗）→ 归属未定不入账，
        // 「保守归 renderer」降级已删除——零伪造行
        unresolved += 1
        expect(rows.has(name), `unresolved dump ${name} 不应产回填行`).toBe(false)
        continue
      }
      // 本应用 dump：逐键对拍（真值超字符帽时按同帽截断后再比——帽是展示层策略，不属解析正确性）
      const truthPtype = truthAnnotation(head, 'ptype')
      expect(parsed.ptype, `ptype 对拍失败: ${name}`).toBe(
        truthPtype === undefined ? undefined : truthPtype.slice(0, PTYPE_MAX_CHARS),
      )
      const truthLocation = truthAnnotation(head, 'v8-oom-location')
      expect(parsed.v8OomLocation, `v8OomLocation 对拍失败: ${name}`).toBe(
        truthLocation === undefined ? undefined : truthLocation.slice(0, V8_OOM_LOCATION_MAX_CHARS),
      )
      const truthStack = truthAnnotation(head, 'v8-oom-stack')
      expect(parsed.v8OomStackHead, `v8OomStackHead 对拍失败: ${name}`).toBe(
        truthStack === undefined ? undefined : truthStack.slice(0, V8_OOM_STACK_HEAD_MAX_CHARS),
      )
      // layer 派生与真值一致（R7 五值映射独立真值表——刻意不复用被测实现的 layerOfPtype，
      // 两边同绿才算对拍成立；ptype 缺席走判据② → renderer）
      const row = rows.get(name)
      expect(row, `dump ${name} 未产回填行（读失败被跳过？）`).toBeDefined()
      const expectedLayer = parsed.ptype === undefined
        ? 'renderer'
        : (PTYPE_TO_LAYER_TRUTH[parsed.ptype] ?? 'unknown')
      expect(row?.layer, `layer 对拍失败: ${name}`).toBe(expectedLayer)
      layerDistribution.set(expectedLayer, (layerDistribution.get(expectedLayer) ?? 0) + 1)
    }
    // 覆盖完备 + foreign 非空（prod 现状 11/20 为 node/fallow 主模块，此前全被伪记成 renderer 崩溃）
    expect(foreign).toBeGreaterThan(0)
    // R5 后归属未判的存量 dump 为零（20 份 prod dump ModuleList RVA 均 < 54KB，全在窗内）
    expect(unresolved).toBe(0)
    // layer 分布对拍（修复后现状；gpu/utility 出现即证二值收窄已退役）
    console.log(
      '[minidump-backfill 对拍] layer 分布:',
      Object.fromEntries([...layerDistribution.entries()].sort()),
      '| total:', REAL_DUMP_NAMES.length,
      '| foreign:', foreign,
    )
  })
})

// ── renderer-forensics-registry（自同目录独立文件并簇：无 mock 依赖，注册表单例经 _reset 隔离）──
const SAMPLE: RendererHeapSample = {
  at: '2026-11-30T00:00:00Z',
  trigger: 'window-focus',
  usedJSHeapSize: 100,
  jsHeapSizeLimit: 1000,
}

describe('renderer-forensics-registry', () => {
  beforeEach(() => {
    _resetRendererForensicsRegistryForTest()
  })

  it('最近 sessionId：登记后可读，未登记为 null（不知道 ≠ 没打点）', () => {
    expect(readLastRendererSessionId(1)).toBeNull()
    noteRendererSessionId(1, 'sid-a')
    expect(readLastRendererSessionId(1)).toBe('sid-a')
    noteRendererSessionId(1, 'sid-b')
    expect(readLastRendererSessionId(1)).toBe('sid-b')
    expect(readLastRendererSessionId(2)).toBeNull()
  })

  it('最近一拍堆采样：last-writer-wins 只留一拍，未上报 null', () => {
    expect(readLastRendererHeapSample(3)).toBeNull()
    const first = { ...SAMPLE, trigger: 'session-switch' as const }
    noteRendererHeapSample(3, first)
    expect(readLastRendererHeapSample(3)).toEqual(first)
    noteRendererHeapSample(3, SAMPLE)
    expect(readLastRendererHeapSample(3)).toEqual(SAMPLE)
  })

  it('进程首现：webContents 加载完成登记 OS pid（首现幂等，同 pid 不被覆盖）；崩溃后按 webContents 回查 pid 与存活时长；非法 pid 拒登记', () => {
    // 未登记：全 null
    expect(readLastKnownRendererPid(9)).toBeNull()
    expect(readRendererProcUptimeMs(9)).toBeNull()
    // 非法 pid（崩溃后 getOSProcessId 返 0 的形态）拒登记
    noteRendererProcessForWebContents(9, 0)
    expect(readLastKnownRendererPid(9)).toBeNull()
    // 正常登记后可回查
    noteRendererProcessForWebContents(9, 4242)
    expect(readLastKnownRendererPid(9)).toBe(4242)
    const first = readRendererProcUptimeMs(9)
    expect(first).not.toBeNull()
    expect(first as number).toBeGreaterThanOrEqual(0)
    // 同 pid 再登记（reload）不覆盖首现：存活时长继续增长而非重置
    noteRendererProcessForWebContents(9, 4242)
    expect(readRendererProcUptimeMs(9) as number).toBeGreaterThanOrEqual(first as number)
  })

  it('forgetWebContents：清该 webContents 三张表，不影响其他 id', () => {
    noteRendererSessionId(4, 'sid-x')
    noteRendererHeapSample(4, SAMPLE)
    noteRendererProcessForWebContents(4, 777)
    noteRendererSessionId(5, 'sid-y')
    forgetWebContents(4)
    expect(readLastRendererSessionId(4)).toBeNull()
    expect(readLastRendererHeapSample(4)).toBeNull()
    expect(readLastKnownRendererPid(4)).toBeNull()
    expect(readLastRendererSessionId(5)).toBe('sid-y')
  })
})
