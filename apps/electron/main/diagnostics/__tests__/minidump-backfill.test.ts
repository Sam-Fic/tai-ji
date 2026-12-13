/**
 * minidump-backfill 单测（frontend-incremental F11 / Stage 3 启动回填）。
 *
 * 纯内存零磁盘触点：fs 操作经依赖注入内存 fake（backfill 的磁盘触点闭合在
 * MinidumpBackfillFsOps 四方法内），无 mkdtemp / 真实 fs——不触发
 * test-guard/integration-fs-pool.json 登记义务。
 *
 * 覆盖：parseMinidumpAnnotations 两种注解布局（前缀长度含/不含 null + k=v 文本）、
 * pid 数值解析、三字段字符帽（栈 240 / location 512 / ptype 64）、误报抵抗
 * （裸子串不提取）、畸形值容忍；
 * backfillMinidumpSummaries：目录/dump 缺席、回填行字段（layer/reason/minidumpSummary）、
 * reason 只用闭集归因值（ptype 不塞 reason）、journal 幂等跳过（含轮转三段 .1/.2）、
 * 坏行容忍、读取失败条目跳过（EISDIR 目录不伪造崩溃行）、写失败回执（回读校验）。
 * 运行：cd apps/electron/main && npx vitest run diagnostics/__tests__/minidump-backfill.test.ts
 */
import { describe, it, expect, vi } from 'vitest'
import type { CrashJournalEvent, CrashJournalWriter } from '@taiji/shared'
import {
  PTYPE_MAX_CHARS,
  V8_OOM_LOCATION_MAX_CHARS,
  V8_OOM_STACK_HEAD_MAX_CHARS,
  backfillMinidumpSummaries,
  parseMinidumpAnnotations,
} from '../minidump-backfill.js'
import type { MinidumpBackfillFsOps } from '../minidump-backfill.js'

// ── 合成 minidump buffer 构造（Crashpad 注解二进制布局）─────────────────

/** minidump string：[u32 len][bytes][\0]；includeNullInLen 对齐 MinidumpString（len 含 \0），否则 MinidumpUTF8String（不含）。 */
function mdString(value: string, includeNullInLen: boolean): Buffer {
  const bytes = Buffer.from(value, 'utf8')
  const out = Buffer.alloc(4 + bytes.length + 1)
  out.writeUInt32LE(bytes.length + (includeNullInLen ? 1 : 0), 0)
  bytes.copy(out, 4)
  out[4 + bytes.length] = 0
  return out
}

/** 形态 A 注解对：[u32 keyLen][key][\0][u32 valueLen][value][\0]。 */
function annotation(key: string, value: string): Buffer {
  return Buffer.concat([mdString(key, false), mdString(value, false)])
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

function journalTextWith(fileNames: string[]): Buffer {
  const lines = fileNames.map((file) =>
    JSON.stringify({ layer: 'renderer', event: 'crash', minidumpSummary: { file } }),
  )
  return Buffer.from(lines.join('\n') + (lines.length > 0 ? '\n' : ''))
}

// ── parseMinidumpAnnotations ─────────────────────────────────────────────

describe('parseMinidumpAnnotations', () => {
  it('形态 A（前缀长度不含 null）：四键全解析，pid 转数值', () => {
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

  it('形态 A 变体（前缀长度含 null，MinidumpString 布局）：同样命中', () => {
    const buf = Buffer.concat([mdString('ptype', true), mdString('browser', true)])
    expect(parseMinidumpAnnotations(buf)).toEqual({ ptype: 'browser' })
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
    // 'pid' 子串多处出现但无 [len][key][\0][len] 结构、'pid=' 前是空格非行边界
    const buf = Buffer.concat([
      Buffer.from('garbage pid=1234 rapid=speed pad pid noequals random ptype here\0\0\0'),
      annotation('unrelated', 'untouched'),
    ])
    expect(parseMinidumpAnnotations(buf)).toEqual({})
  })

  it('单键值长度畸形（越界声明）该键省略，其余键照常', () => {
    // key 形态正确但 value 声明长度超窗口剩余 → ptype 省略；pid 正常
    const brokenKey = mdString('ptype', false)
    const brokenValuePrefix = Buffer.alloc(4)
    brokenValuePrefix.writeUInt32LE(Buffer.byteLength('renderer') + 10_000_000, 0)
    const buf = Buffer.concat([brokenKey, brokenValuePrefix, annotation('pid', '11')])
    expect(parseMinidumpAnnotations(buf)).toEqual({ pid: 11 })
  })
})

// ── backfillMinidumpSummaries ────────────────────────────────────────────

describe('backfillMinidumpSummaries', () => {
  it('目录不存在 / 目录无 .dmp：零回执且零 append', () => {
    const { journal, events } = createFakeJournal({})
    const emptyResult = { appended: 0, skipped: 0, failed: 0 }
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
    expect(result).toEqual({ appended: 1, skipped: 0, failed: 0 })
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
    expect(result).toEqual({ appended: 2, skipped: 0, failed: 0 })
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

  it('注解全缺席的 dump：仍回填 file-only 摘要（reason=minidump / layer=renderer）', () => {
    const files: Record<string, Buffer> = { [`${PENDING_DIR}/opaque.dmp`]: Buffer.from('\x4d\x44\x4d\x50\x00\x00') }
    const fs = fakeFs([PENDING_DIR], files)
    const { journal, events } = createFakeJournal(files)
    const result = backfillMinidumpSummaries({ pendingDir: PENDING_DIR, journalPath: JOURNAL_PATH, journal, fs })
    expect(result).toEqual({ appended: 1, skipped: 0, failed: 0 })
    expect(events[0]).toEqual({
      layer: 'renderer',
      event: 'crash',
      reason: 'minidump',
      minidumpSummary: { file: 'opaque.dmp' },
    })
  })

  it('幂等：journal 已回填的 file 跳过，新 file 回填；回执数 = 新回填数', () => {
    const files: Record<string, Buffer> = {
      [`${PENDING_DIR}/old.dmp`]: annotation('ptype', 'renderer'),
      [`${PENDING_DIR}/new.dmp`]: annotation('ptype', 'renderer'),
      [JOURNAL_PATH]: journalTextWith(['old.dmp']),
    }
    const fs = fakeFs([PENDING_DIR], files)
    const { journal, events } = createFakeJournal(files)
    const result = backfillMinidumpSummaries({ pendingDir: PENDING_DIR, journalPath: JOURNAL_PATH, journal, fs })
    expect(result).toEqual({ appended: 1, skipped: 0, failed: 0 })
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
    expect(result).toEqual({ appended: 1, skipped: 0, failed: 0 })
    expect(events).toHaveLength(1)
    expect((events[0].minidumpSummary as { file: string }).file).toBe('fresh.dmp')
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
    ).toEqual({ appended: 1, skipped: 0, failed: 0 })
    expect(events).toHaveLength(1)
    // 坏行 + 好 file 混合：坏行跳过，好 file 幂等生效
    const badFiles: Record<string, Buffer> = {
      [`${PENDING_DIR}/a.dmp`]: annotation('ptype', 'renderer'),
      [JOURNAL_PATH]: Buffer.from(
        'not-json-at-all\n' + JSON.stringify({ minidumpSummary: { file: 'a.dmp' } }) + '\n',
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
    ).toEqual({ appended: 0, skipped: 0, failed: 0 })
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
    expect(result).toEqual({ appended: 1, skipped: 1, failed: 0 })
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
    expect(result).toEqual({ appended: 0, skipped: 0, failed: 2 })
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
    expect(result).toEqual({ appended: 1, skipped: 0, failed: 1 })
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
    expect(result).toEqual({ appended: 0, skipped: 1, failed: 0 })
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
    ).toEqual({ appended: 0, skipped: 0, failed: 0 })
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
    expect(result).toEqual({ appended: 1, skipped: 0, failed: 0 })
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
    ).toEqual({ appended: 1, skipped: 0, failed: 0 })
    expect(events).toHaveLength(1)
    expect(readHeadCalls[0].maxBytes).toBe(2 * 1024 * 1024)
  })
})
