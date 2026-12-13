/**
 * minidump-backfill 单测（frontend-incremental F11 / Stage 3 启动回填）。
 *
 * 合成样本全部纯内存零写入：fs 操作经依赖注入内存 fake（backfill 的磁盘触点闭合在
 * MinidumpBackfillFsOps 四方法内），无 mkdtemp / 无磁盘写入——不触发
 * test-guard/integration-fs-pool.json 登记义务。仅有的真实 fs 触点是两处只读路径：
 * ① F-04-1 真实 dump 对拍（crash-dumps/pending 只读枚举 + 读头，目录缺席整段 skip，
 *   真实数据目录零写入零修改；journal 走内存 fake）；
 * ② F-05-1 realFs 拒读验证（对 os.tmpdir() 只读 lstat）。
 *
 * 覆盖：parseMinidumpAnnotations（F-04-1 Crashpad SimpleStringDictionary 4 字节对齐
 * 布局——keyLen 精确匹配、key 终止符后 pad→4 再读 vLen、非零 pad 无关、非对齐紧凑
 * 形态不走形态 A、文本 k=v 形态 B 回退；P-02-3 值撞窗口边界=缺席；pid 数值解析；
 * 三字段字符帽 栈240/location512/ptype64；误报抵抗）；
 * backfillMinidumpSummaries：目录/dump 缺席、回填行字段（layer/reason/minidumpSummary）、
 * reason 只用闭集归因值（ptype 不塞 reason）、幂等（P-02-1 完整性判据——file-only 行
 * 不进幂等集可重试、半成品 dump 三轮重试语义；含轮转三段 .1/.2）、坏行容忍、读取
 * 失败条目跳过（EISDIR 目录不伪造崩溃行）、F-05-1 非常规文件拒读（FIFO 形态 →
 * skipped / failed 三段式回执）、写失败回执（回读校验）；P-08-1 minidump 头部 facts
 * （MiscInfo ProcessId@+8 / ModuleList 首模块名）与三层 layer 判据（ptype → 主模块
 * 排除非本应用 → fallback 标注）；P-09-1 形态 B 值白名单（sk-live 注入拒收、真实
 * 崩点描述放行、键白名单）与 P-07-9 回退可观测（每文件恰一条 warn）；F-04-1 真实
 * dump 对拍（foreign 不入账 + 本应用 dump 注解/layer 与独立真值解码器逐 dump 一致）。
 * 运行：cd apps/electron/main && npx vitest run diagnostics/__tests__/minidump-backfill.test.ts
 */
import { closeSync, existsSync, openSync, readdirSync, readSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, expect, vi } from 'vitest'
import type { CrashJournalEvent, CrashJournalWriter } from '@taiji/shared'
import {
  PTYPE_MAX_CHARS,
  V8_OOM_LOCATION_MAX_CHARS,
  V8_OOM_STACK_HEAD_MAX_CHARS,
  assertRegularFileForRead,
  backfillMinidumpSummaries,
  isOwnPrimaryModule,
  parseMinidumpAnnotations,
  parseMinidumpHeaderFacts,
  realFs,
} from '../minidump-backfill.js'
import type { MinidumpBackfillFsOps } from '../minidump-backfill.js'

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

function fakeFs(dirs: string[], files: Record<string, Buffer>): MinidumpBackfillFsOps {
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
  }
}

function createFakeJournal(
  files: Record<string, Buffer>,
  journalPath: string = JOURNAL_PATH,
): { journal: CrashJournalWriter; events: CrashJournalEvent[] } {
  const events: CrashJournalEvent[] = []
  return {
    journal: {
      append: (event: CrashJournalEvent) => {
        events.push(event)
        // 与生产 CrashJournalFileWriter 同形：append 落单行 JSON（回填的写后回读校验
        // 才有落盘事实可查）
        const line = Buffer.from(JSON.stringify(event) + '\n')
        files[journalPath] = Buffer.concat([files[journalPath] ?? Buffer.alloc(0), line])
      },
    },
    events,
  }
}

/**
 * 不可写 journal：append 接受调用但零落盘（对齐生产 writer 的 best-effort 吞错形态：
 * chmod 400 / crashes 目录被同名文件占位 / 磁盘故障），用于断言回执与落盘事实一致。
 */
function createUnwritableJournal(): { journal: CrashJournalWriter; events: CrashJournalEvent[] } {
  const events: CrashJournalEvent[] = []
  return {
    journal: {
      append: (event: CrashJournalEvent) => {
        events.push(event)
      },
    },
    events,
  }
}

/** 已写入 journal 的全文（写后回读断言的读取口）。 */
function writtenJournalText(files: Record<string, Buffer>, journalPath: string = JOURNAL_PATH): string {
  const buf = files[journalPath]
  if (buf === undefined) throw new Error(`journal not written: ${journalPath}`)
  return buf.toString('utf8')
}

const PENDING_DIR = 'pending'
const JOURNAL_PATH = 'journal/main.jsonl'
/** 回填行 JSON 外壳余量（字段名 + 定长值 + 转义）；只用于「超长注解不撑巨行」断言。 */
const LINE_ENVELOPE_MAX_CHARS = 256

/**
 * 已完整回填的 journal 行（带 ptype——P-02-1 完整性判据下 file-only 行不进幂等集，
 * 本 helper 表达的是「该 dump 已注解读全地回填过」的幂等依据行）。
 */
function journalTextWith(fileNames: string[]): Buffer {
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
    const { journal, events } = createFakeJournal({})
    const emptyResult = { appended: 0, skipped: 0, skippedForeign: 0, failed: 0 }
    expect(
      backfillMinidumpSummaries({ pendingDir: PENDING_DIR, journalPath: JOURNAL_PATH, journal, fs: fakeFs([], {}) }),
    ).toEqual(emptyResult)
    expect(events).toHaveLength(0)
    expect(
      backfillMinidumpSummaries({
        pendingDir: PENDING_DIR,
        journalPath: JOURNAL_PATH,
        journal,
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
    const { journal, events } = createFakeJournal(files)
    const result = backfillMinidumpSummaries({ pendingDir: PENDING_DIR, journalPath: JOURNAL_PATH, journal, fs })
    expect(result).toEqual({ appended: 1, skipped: 0, skippedForeign: 0, failed: 0 })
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
    const { journal, events } = createFakeJournal(files)
    const result = backfillMinidumpSummaries({ pendingDir: PENDING_DIR, journalPath: JOURNAL_PATH, journal, fs })
    expect(result).toEqual({ appended: 2, skipped: 0, skippedForeign: 0, failed: 0 })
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

  it('注解全缺席的 dump：仍回填 file-only 摘要（reason=minidump / layer=renderer），该行不进幂等集', () => {
    const files: Record<string, Buffer> = { [`${PENDING_DIR}/opaque.dmp`]: Buffer.from('\x4d\x44\x4d\x50\x00\x00') }
    const fs = fakeFs([PENDING_DIR], files)
    const { journal, events } = createFakeJournal(files)
    const result = backfillMinidumpSummaries({ pendingDir: PENDING_DIR, journalPath: JOURNAL_PATH, journal, fs })
    expect(result).toEqual({ appended: 1, skipped: 0, skippedForeign: 0, failed: 0 })
    // P-08-1 判据③：ptype 与主模块名都缺席（本样本无 minidump 头）→ 保守归 renderer，
    // 且 layerBasis='fallback' 显式标注弱信号（消费方不得把该 layer 当权威派生）
    expect(events[0]).toEqual({
      layer: 'renderer',
      event: 'crash',
      reason: 'minidump',
      minidumpSummary: { file: 'opaque.dmp', layerBasis: 'fallback' },
    })
  })

  it('幂等：journal 已完整回填的 file 跳过，新 file 回填；回执数 = 新回填数', () => {
    const files: Record<string, Buffer> = {
      [`${PENDING_DIR}/old.dmp`]: annotation('ptype', 'renderer'),
      [`${PENDING_DIR}/new.dmp`]: annotation('ptype', 'renderer'),
      [JOURNAL_PATH]: journalTextWith(['old.dmp']),
    }
    const fs = fakeFs([PENDING_DIR], files)
    const { journal, events } = createFakeJournal(files)
    const result = backfillMinidumpSummaries({ pendingDir: PENDING_DIR, journalPath: JOURNAL_PATH, journal, fs })
    expect(result).toEqual({ appended: 1, skipped: 0, skippedForeign: 0, failed: 0 })
    expect(events).toHaveLength(1)
    expect((events[0].minidumpSummary as { file: string }).file).toBe('new.dmp')
  })

  it('F-04-3 幂等依据读全轮转三段：main.jsonl / .jsonl.1 / .jsonl.2 内的 file 全部跳过', () => {
    // crash-journal 是 10MB×3 段级联轮转（crash-journal.ts rotate）：只读主文件时，轮转
    // 把旧段记录搬出读面 → pending 存量 dump 每轮重放。三段任意段命中都算已回填。
    const files: Record<string, Buffer> = {
      [`${PENDING_DIR}/seg0.dmp`]: annotation('ptype', 'renderer'),
      [`${PENDING_DIR}/seg1.dmp`]: annotation('ptype', 'renderer'),
      [`${PENDING_DIR}/seg2.dmp`]: annotation('ptype', 'renderer'),
      [`${PENDING_DIR}/fresh.dmp`]: annotation('ptype', 'renderer'),
      [JOURNAL_PATH]: journalTextWith(['seg0.dmp']),
      [`${JOURNAL_PATH}.1`]: journalTextWith(['seg1.dmp']),
      [`${JOURNAL_PATH}.2`]: journalTextWith(['seg2.dmp']),
    }
    const fs = fakeFs([PENDING_DIR], files)
    const { journal, events } = createFakeJournal(files)
    const result = backfillMinidumpSummaries({ pendingDir: PENDING_DIR, journalPath: JOURNAL_PATH, journal, fs })
    expect(result).toEqual({ appended: 1, skipped: 0, skippedForeign: 0, failed: 0 })
    expect(events).toHaveLength(1)
    expect((events[0].minidumpSummary as { file: string }).file).toBe('fresh.dmp')
  })

  it('P-02-1 幂等判据只认带 ptype/v8OomLocation 的行：file-only 行不阻止重试，任一注解在场即完整', () => {
    const files: Record<string, Buffer> = {
      [`${PENDING_DIR}/retry.dmp`]: annotation('ptype', 'renderer'),
      [`${PENDING_DIR}/done-ptype.dmp`]: annotation('ptype', 'renderer'),
      [`${PENDING_DIR}/done-loc.dmp`]: annotation('v8-oom-location', 'Reached heap limit'),
      [JOURNAL_PATH]: Buffer.from(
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
    const { journal, events } = createFakeJournal(files)
    const result = backfillMinidumpSummaries({ pendingDir: PENDING_DIR, journalPath: JOURNAL_PATH, journal, fs })
    expect(result).toEqual({ appended: 1, skipped: 0, skippedForeign: 0, failed: 0 })
    expect(events).toHaveLength(1)
    expect((events[0].minidumpSummary as { file: string }).file).toBe('retry.dmp')
  })

  it('P-02-1 半成品 dump 三轮：首轮 file-only → 次轮注解齐全追加带注解行 → 第三轮跳过', () => {
    const dumpPath = `${PENDING_DIR}/half.dmp`
    // Crashpad 在进程死亡后异步写 dump：「崩溃→立即重启」窗口读到注解缺席的半成品
    const files: Record<string, Buffer> = { [dumpPath]: Buffer.from('MDMP half-written no annotations yet') }
    const fs = fakeFs([PENDING_DIR], files)
    const { journal, events } = createFakeJournal(files)
    const run = () =>
      backfillMinidumpSummaries({ pendingDir: PENDING_DIR, journalPath: JOURNAL_PATH, journal, fs })
    // 首轮：file-only 行照写（登记文件名，「不知道 ≠ 没打点」）；本合成样本无 minidump
    // 头 → 主模块缺席走判据③，layerBasis='fallback'（真实半成品 dump 头部已完整，
    // 主模块可读会走判据②不标 fallback）
    expect(run()).toEqual({ appended: 1, skipped: 0, skippedForeign: 0, failed: 0 })
    expect(events[0]).toEqual({
      layer: 'renderer',
      event: 'crash',
      reason: 'minidump',
      minidumpSummary: { file: 'half.dmp', layerBasis: 'fallback' },
    })
    // Crashpad 写完（注入完整注解）→ 次轮重试：file-only 行不进幂等集，再 append 带注解行
    files[dumpPath] = Buffer.concat([annotation('ptype', 'renderer'), annotation('pid', '77')])
    expect(run()).toEqual({ appended: 1, skipped: 0, skippedForeign: 0, failed: 0 })
    expect(events[1]?.minidumpSummary).toMatchObject({ file: 'half.dmp', ptype: 'renderer', pid: 77 })
    // 同一 file 两条行（file-only → 带注解）是设计允许形态：crash 行是追加日志，
    // 带注解行为归因权威
    expect(events).toHaveLength(2)
    // 第三轮：带注解行已在幂等集 → 跳过（重试收敛）
    expect(run()).toEqual({ appended: 0, skipped: 0, skippedForeign: 0, failed: 0 })
    expect(events).toHaveLength(2)
  })

  it('journal 缺失视为空集（首启全量回填）；坏行容忍（跳过继续解析）', () => {
    // journal 缺失（files 无该键）：existsSync false → 空集 → 全量回填
    const missingFiles: Record<string, Buffer> = { [`${PENDING_DIR}/a.dmp`]: annotation('ptype', 'renderer') }
    const { journal, events } = createFakeJournal(missingFiles)
    expect(
      backfillMinidumpSummaries({
        pendingDir: PENDING_DIR,
        journalPath: JOURNAL_PATH,
        journal,
        fs: fakeFs([PENDING_DIR], missingFiles),
      }),
    ).toEqual({ appended: 1, skipped: 0, skippedForeign: 0, failed: 0 })
    expect(events).toHaveLength(1)
    // 坏行 + 好 file 混合：坏行跳过，好 file 幂等生效
    const badFiles: Record<string, Buffer> = {
      [`${PENDING_DIR}/a.dmp`]: annotation('ptype', 'renderer'),
      [JOURNAL_PATH]: Buffer.from(
        'not-json-at-all\n' +
          JSON.stringify({ minidumpSummary: { file: 'a.dmp', ptype: 'renderer' } }) +
          '\n',
      ),
    }
    const { journal: journal2, events: events2 } = createFakeJournal(badFiles)
    expect(
      backfillMinidumpSummaries({
        pendingDir: PENDING_DIR,
        journalPath: JOURNAL_PATH,
        journal: journal2,
        fs: fakeFs([PENDING_DIR], badFiles),
      }),
    ).toEqual({ appended: 0, skipped: 0, skippedForeign: 0, failed: 0 })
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
    const { journal, events } = createFakeJournal(files)
    const result = backfillMinidumpSummaries({
      pendingDir: PENDING_DIR,
      journalPath: JOURNAL_PATH,
      journal,
      logger: { warn },
      fs,
    })
    // 读失败 = 无法证明是可读 dump：零 append（绝不凭空注解伪造 {file, layer, reason} 崩溃行）
    expect(result).toEqual({ appended: 1, skipped: 1, skippedForeign: 0, failed: 0 })
    expect(events).toHaveLength(1)
    expect((events[0].minidumpSummary as { file: string }).file).toBe('real.dmp')
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toContain('dir-not-dump.dmp')
    expect(warn.mock.calls[0][0]).toContain('skipped')
  })

  it('F-05-3 写失败回执：journal 不可写（append 静默吞错零落盘）→ appended=0 / failed=N', () => {
    const files: Record<string, Buffer> = {
      [`${PENDING_DIR}/a.dmp`]: annotation('ptype', 'renderer'),
      [`${PENDING_DIR}/b.dmp`]: annotation('ptype', 'renderer'),
    }
    const { journal, events } = createUnwritableJournal()
    const result = backfillMinidumpSummaries({
      pendingDir: PENDING_DIR,
      journalPath: JOURNAL_PATH,
      journal,
      fs: fakeFs([PENDING_DIR], files),
    })
    expect(events).toHaveLength(2) // append 确实被调用了两次（writer 内部吞掉写失败）
    expect(files[JOURNAL_PATH]).toBeUndefined() // 零落盘
    // 回执必须与磁盘事实一致，不能把 append 次数当写成功次数（假成功回执）
    expect(result).toEqual({ appended: 0, skipped: 0, skippedForeign: 0, failed: 2 })
  })

  it('F-05-3 部分落盘：回执按写后回读逐条判定（appended=1 / failed=1）', () => {
    const files: Record<string, Buffer> = {
      [`${PENDING_DIR}/ok.dmp`]: annotation('ptype', 'renderer'),
      [`${PENDING_DIR}/lost.dmp`]: annotation('ptype', 'renderer'),
    }
    const events: CrashJournalEvent[] = []
    let attempted = 0
    const journal: CrashJournalWriter = {
      append: (event: CrashJournalEvent) => {
        events.push(event)
        attempted += 1
        if (attempted > 1) return // 第二条静默丢失（磁盘满 / 轮转中途失败形态）
        files[JOURNAL_PATH] = Buffer.from(JSON.stringify(event) + '\n')
      },
    }
    const result = backfillMinidumpSummaries({
      pendingDir: PENDING_DIR,
      journalPath: JOURNAL_PATH,
      journal,
      fs: fakeFs([PENDING_DIR], files),
    })
    expect(result).toEqual({ appended: 1, skipped: 0, skippedForeign: 0, failed: 1 })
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
    const { journal, events } = createFakeJournal(files)
    const result = backfillMinidumpSummaries({
      pendingDir: PENDING_DIR,
      journalPath: JOURNAL_PATH,
      journal,
      logger: { warn },
      fs: failingReadHead,
    })
    expect(result).toEqual({ appended: 0, skipped: 1, skippedForeign: 0, failed: 0 })
    expect(events).toHaveLength(0)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toContain('broken.dmp')

    // 扫描级失败（readdirSync 抛）：warn + 零回执
    warn.mockClear()
    const { journal: journal2, events: events2 } = createFakeJournal({})
    const failingScan: MinidumpBackfillFsOps = {
      ...fs,
      readdirSync: () => {
        throw new Error('EACCES: scan failed')
      },
    }
    expect(
      backfillMinidumpSummaries({
        pendingDir: PENDING_DIR,
        journalPath: JOURNAL_PATH,
        journal: journal2,
        logger: { warn },
        fs: failingScan,
      }),
    ).toEqual({ appended: 0, skipped: 0, skippedForeign: 0, failed: 0 })
    expect(events2).toHaveLength(0)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toContain('scan failed')
  })

  it('F-04-4 60KB v8-oom-location 回填行受字符帽约束（不落 60KB 单行）', () => {
    const files: Record<string, Buffer> = {
      [`${PENDING_DIR}/huge.dmp`]: annotation('v8-oom-location', 'L'.repeat(60_000)),
    }
    const { journal } = createFakeJournal(files)
    const result = backfillMinidumpSummaries({
      pendingDir: PENDING_DIR,
      journalPath: JOURNAL_PATH,
      journal,
      fs: fakeFs([PENDING_DIR], files),
    })
    expect(result).toEqual({ appended: 1, skipped: 0, skippedForeign: 0, failed: 0 })
    const line = writtenJournalText(files).trim()
    // 行 = JSON 外壳 + 截断后的 location：60000 字节注解不得原样落成单行
    expect(line.length).toBeLessThanOrEqual(V8_OOM_LOCATION_MAX_CHARS + LINE_ENVELOPE_MAX_CHARS)
    const parsed = JSON.parse(line) as CrashJournalEvent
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
    const { journal, events } = createFakeJournal(files)
    expect(
      backfillMinidumpSummaries({ pendingDir: PENDING_DIR, journalPath: JOURNAL_PATH, journal, fs }),
    ).toEqual({ appended: 1, skipped: 0, skippedForeign: 0, failed: 0 })
    expect(events).toHaveLength(1)
    expect(readHeadCalls[0].maxBytes).toBe(2 * 1024 * 1024)
  })
})

// ── F-05-1 非常规文件拒读（FIFO 防启动阻塞）──────────────────────────────

describe('F-05-1 非常规文件拒读', () => {
  it('守卫单元：非常规 stat（FIFO/socket/dir 形态）抛 ENOTREG，常规放行', () => {
    expect(() => assertRegularFileForRead({ isFile: () => false }, 'p/fifo.dmp')).toThrow(/ENOTREG/)
    expect(() => assertRegularFileForRead({ isFile: () => true }, 'p/ok.dmp')).not.toThrow()
  })

  it('realFs 真实现：目录在读前拒开，错误来自守卫而非 openSync（守卫先于 open）', () => {
    // os.tmpdir() 是真实存在的目录（只读 lstat，零写入）：守卫未生效时 openSync('r')
    // 对目录抛 EISDIR；实际抛 ENOTREG = 守卫先于 open 执行，open 句柄未被触达——
    // 对无写端 FIFO 同理（lstat FIFO 非常规 → 拒开，永不进入阻塞的 open）
    expect(() => realFs.readHead(tmpdir(), 16)).toThrow(/ENOTREG/)
    expect(() => realFs.readText(tmpdir())).toThrow(/ENOTREG/)
  })

  it('dump 为 FIFO 形态：拒读按读失败走 → skipped 计数、零 append，真实 dump 照常', () => {
    const warn = vi.fn()
    const fifoPath = `${PENDING_DIR}/fifo.dmp`
    const files: Record<string, Buffer> = {
      [fifoPath]: annotation('ptype', 'renderer'),
      [`${PENDING_DIR}/real.dmp`]: annotation('ptype', 'renderer'),
    }
    const base = fakeFs([PENDING_DIR], files)
    const fs: MinidumpBackfillFsOps = {
      ...base,
      // fake 侧复现 realFs 守卫的拒读形态（lstat 判 FIFO → ENOTREG，open 永不发生）
      readHead: (p, maxBytes) => {
        if (p === fifoPath) throw new Error(`ENOTREG: refusing to open non-regular file: ${p}`)
        return base.readHead(p, maxBytes)
      },
    }
    const { journal, events } = createFakeJournal(files)
    const result = backfillMinidumpSummaries({
      pendingDir: PENDING_DIR,
      journalPath: JOURNAL_PATH,
      journal,
      logger: { warn },
      fs,
    })
    expect(result).toEqual({ appended: 1, skipped: 1, skippedForeign: 0, failed: 0 })
    expect(events).toHaveLength(1)
    expect((events[0].minidumpSummary as { file: string }).file).toBe('real.dmp')
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toContain('fifo.dmp')
    expect(warn.mock.calls[0][0]).toContain('skipped')
  })

  it('journal 为 FIFO 形态：幂等集读空 + 回读命中不到 → failed 三段式回执（不阻塞）', () => {
    const files: Record<string, Buffer> = {
      [`${PENDING_DIR}/a.dmp`]: annotation('ptype', 'renderer'),
      [JOURNAL_PATH]: Buffer.alloc(0), // existsSync true → readText 触达 FIFO 拒读
    }
    const base = fakeFs([PENDING_DIR], files)
    const fs: MinidumpBackfillFsOps = {
      ...base,
      readText: () => {
        throw new Error('ENOTREG: refusing to open non-regular file: journal')
      },
    }
    const { journal, events } = createFakeJournal(files)
    const result = backfillMinidumpSummaries({ pendingDir: PENDING_DIR, journalPath: JOURNAL_PATH, journal, fs })
    // append 照常被调（幂等集为空），但回读拒读 → 无法证明落盘 → failed=N（回执三段式）
    expect(events).toHaveLength(1)
    expect(result).toEqual({ appended: 0, skipped: 0, skippedForeign: 0, failed: 1 })
  })
})

// ── P-08-1 minidump 头部 facts 与三层 layer 判据 ─────────────────────────────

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

describe('P-08-1 minidump 头部 facts 与三层 layer 判据', () => {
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
    const { journal, events } = createFakeJournal(files)
    const result = backfillMinidumpSummaries({
      pendingDir: PENDING_DIR,
      journalPath: JOURNAL_PATH,
      journal,
      fs: fakeFs([PENDING_DIR], files),
    })
    // P-08-1 核心：此前该形态 11/11 被伪记成 Taiji renderer 崩溃行；现在不入账 + 独立计数
    expect(result).toEqual({ appended: 0, skipped: 0, skippedForeign: 1, failed: 0 })
    expect(events).toHaveLength(0)
    expect(files[JOURNAL_PATH]).toBeUndefined() // 连 file-only 登记行也不写（非本应用不入账）
  })

  it('主模块太极 Helper（本应用 renderer，无 ptype）→ 入账归 renderer，不标 fallback', () => {
    const dump = minidumpHeaderWith({ processId: 57901, firstModule: TAIJI_RENDERER_PRIMARY_MODULE })
    const files: Record<string, Buffer> = { [`${PENDING_DIR}/helper.dmp`]: dump }
    const { journal, events } = createFakeJournal(files)
    const result = backfillMinidumpSummaries({
      pendingDir: PENDING_DIR,
      journalPath: JOURNAL_PATH,
      journal,
      fs: fakeFs([PENDING_DIR], files),
    })
    expect(result).toEqual({ appended: 1, skipped: 0, skippedForeign: 0, failed: 0 })
    // 判据②命中本应用模块 → layer 归 renderer 是有据派生（主模块在场），不标 fallback
    expect(events[0]).toEqual({
      layer: 'renderer',
      event: 'crash',
      reason: 'minidump',
      minidumpSummary: { file: 'helper.dmp' },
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
    const { journal, events } = createFakeJournal(files)
    const result = backfillMinidumpSummaries({
      pendingDir: PENDING_DIR,
      journalPath: JOURNAL_PATH,
      journal,
      fs: fakeFs([PENDING_DIR], files),
    })
    expect(result).toEqual({ appended: 1, skipped: 0, skippedForeign: 0, failed: 0 })
    expect(events[0]).toMatchObject({ layer: 'renderer', minidumpSummary: { ptype: 'renderer', pid: 57901 } })
  })

  it('ptype=browser → main；header 在场不影响①判据（复验 P-08-1 后旧行为不回退）', () => {
    const dump = Buffer.concat([
      minidumpHeaderWith({ processId: 12649, firstModule: '/Applications/TaiJi.app/Contents/MacOS/TaiJi' }),
      annotation('ptype', 'browser'),
    ])
    const files: Record<string, Buffer> = { [`${PENDING_DIR}/browser-hdr.dmp`]: dump }
    const { journal, events } = createFakeJournal(files)
    const result = backfillMinidumpSummaries({
      pendingDir: PENDING_DIR,
      journalPath: JOURNAL_PATH,
      journal,
      fs: fakeFs([PENDING_DIR], files),
    })
    expect(result).toEqual({ appended: 1, skipped: 0, skippedForeign: 0, failed: 0 })
    expect(events[0]).toMatchObject({ layer: 'main', reason: 'minidump' })
  })
})

// ── P-09-1 形态 B 值白名单 + P-07-9 解析回退可观测 ────────────────────────

describe('P-09-1 形态 B 值白名单（0600 dump 用户文本不得流入 0644 journal）', () => {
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
    const { journal, events } = createFakeJournal(files)
    const result = backfillMinidumpSummaries({
      pendingDir: PENDING_DIR,
      journalPath: JOURNAL_PATH,
      journal,
      logger: { warn },
      fs: fakeFs([PENDING_DIR], files),
    })
    expect(result).toEqual({ appended: 1, skipped: 0, skippedForeign: 0, failed: 0 })
    expect(events[0]?.reason).toBe('minidump') // 注入值被拒 → 无 v8OomLocation → 非 oom
    expect(warn).toHaveBeenCalledTimes(1) // 每文件汇总一条（不逐键刷屏）
    expect(warn.mock.calls[0][0]).toContain('injected.dmp')
    expect(warn.mock.calls[0][0]).toContain('注解解析回退')
    // 注入值原文不得落 journal（P-09-1 安全断言：0600 dump 用户文本不进 0644 面）
    expect(writtenJournalText(files)).not.toContain('sk-live-abc123')
  })

  it('正常 dump 零回退 warn（回退出口只在异常/拒绝时触发，不刷屏）', () => {
    const warn = vi.fn()
    const files: Record<string, Buffer> = {
      [`${PENDING_DIR}/clean.dmp`]: Buffer.concat([annotation('ptype', 'renderer'), annotation('pid', '9')]),
    }
    const { journal } = createFakeJournal(files)
    backfillMinidumpSummaries({
      pendingDir: PENDING_DIR,
      journalPath: JOURNAL_PATH,
      journal,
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
    // 回填走内存 fake journal（零写入）：对拍只读触点 = pending 目录枚举 + dump 读头
    const events: CrashJournalEvent[] = []
    const journal: CrashJournalWriter = {
      append: (event: CrashJournalEvent) => {
        events.push(event)
      },
    }
    backfillMinidumpSummaries({
      pendingDir: REAL_PENDING_DIR,
      journalPath: join(tmpdir(), 'minidump-backfill-diff-test-no-such-journal.jsonl'),
      journal,
    })
    const rows = new Map<string, CrashJournalEvent>()
    for (const event of events) {
      const file = event.minidumpSummary?.file
      if (typeof file === 'string' && file.length > 0) rows.set(file, event)
    }
    let foreign = 0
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
      // layer 派生与真值一致（browser→main：本次审计的伪造点——main 自身崩溃曾被记成 renderer crash）
      const row = rows.get(name)
      expect(row, `dump ${name} 未产回填行（读失败被跳过？）`).toBeDefined()
      expect(row?.layer, `layer 对拍失败: ${name}`).toBe(
        parsed.ptype === 'browser' ? 'main' : 'renderer',
      )
    }
    // 覆盖完备 + foreign 非空（prod 现状 11/20 为 node/fallow 主模块，此前全被伪记成 renderer 崩溃）
    expect(foreign).toBeGreaterThan(0)
  })
})
