/**
 * minidump-backfill 单测（frontend-incremental F11 / Stage 3 启动回填）。
 *
 * 纯内存零磁盘触点：fs 操作经依赖注入内存 fake（backfill 的磁盘触点闭合在
 * MinidumpBackfillFsOps 四方法内），无 mkdtemp / 真实 fs——不触发
 * test-guard/integration-fs-pool.json 登记义务。
 *
 * 覆盖：parseMinidumpAnnotations 两种注解布局（前缀长度含/不含 null + k=v 文本）、
 * pid 数值解析、栈头 240 截断、误报抵抗（裸子串不提取）、畸形值容忍；
 * backfillMinidumpSummaries：目录/dump 缺席、回填行字段（layer/reason/minidumpSummary）、
 * journal 幂等跳过、坏行容忍、单文件读失败降级、扫描失败零抛错。
 * 运行：cd apps/electron/main && npx vitest run diagnostics/__tests__/minidump-backfill.test.ts
 */
import { describe, it, expect, vi } from 'vitest'
import type { CrashJournalEvent, CrashJournalWriter } from '@taiji/shared'
import {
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

function createFakeJournal(): { journal: CrashJournalWriter; events: CrashJournalEvent[] } {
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

const PENDING_DIR = 'pending'
const JOURNAL_PATH = 'journal/main.jsonl'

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
  it('目录不存在 / 目录无 .dmp：返回 0 且零 append', () => {
    const { journal, events } = createFakeJournal()
    expect(
      backfillMinidumpSummaries({ pendingDir: PENDING_DIR, journalPath: JOURNAL_PATH, journal, fs: fakeFs([], {}) }),
    ).toBe(0)
    expect(events).toHaveLength(0)
    expect(
      backfillMinidumpSummaries({
        pendingDir: PENDING_DIR,
        journalPath: JOURNAL_PATH,
        journal,
        fs: fakeFs([PENDING_DIR], { [`${PENDING_DIR}/readme.txt`]: Buffer.from('not a dump') }),
      }),
    ).toBe(0)
    expect(events).toHaveLength(0)
  })

  it('新 dump 回填：v8-oom-location 在场 → reason=oom，minidumpSummary 四注解齐', () => {
    const { journal, events } = createFakeJournal()
    const dump = Buffer.concat([
      annotation('ptype', 'renderer'),
      annotation('pid', '4321'),
      annotation('v8-oom-location', 'Reached heap limit'),
    ])
    const fs = fakeFs([PENDING_DIR], { [`${PENDING_DIR}/402dabb0.dmp`]: dump })
    const appended = backfillMinidumpSummaries({ pendingDir: PENDING_DIR, journalPath: JOURNAL_PATH, journal, fs })
    expect(appended).toBe(1)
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

  it('ptype=browser → layer=main；v8-oom-location 在场 → reason=oom 优先', () => {
    const { journal, events } = createFakeJournal()
    const dump = Buffer.concat([annotation('ptype', 'browser'), annotation('pid', '1')])
    const oomDump = Buffer.concat([annotation('ptype', 'renderer'), annotation('v8-oom-location', 'Reached heap limit')])
    const fs = fakeFs([PENDING_DIR], {
      [`${PENDING_DIR}/browser.dmp`]: dump,
      [`${PENDING_DIR}/oom.dmp`]: oomDump,
    })
    const appended = backfillMinidumpSummaries({ pendingDir: PENDING_DIR, journalPath: JOURNAL_PATH, journal, fs })
    expect(appended).toBe(2)
    const byFile = new Map(events.map((e) => [(e.minidumpSummary as { file: string }).file, e]))
    expect(byFile.get('browser.dmp')).toMatchObject({ layer: 'main', reason: 'browser' })
    expect(byFile.get('oom.dmp')).toMatchObject({ layer: 'renderer', reason: 'oom' })
  })

  it('注解全缺席的 dump：仍回填 file-only 摘要（reason=minidump / layer=renderer）', () => {
    const { journal, events } = createFakeJournal()
    const fs = fakeFs([PENDING_DIR], { [`${PENDING_DIR}/opaque.dmp`]: Buffer.from('\x4d\x44\x4d\x50\x00\x00') })
    const appended = backfillMinidumpSummaries({ pendingDir: PENDING_DIR, journalPath: JOURNAL_PATH, journal, fs })
    expect(appended).toBe(1)
    expect(events[0]).toEqual({
      layer: 'renderer',
      event: 'crash',
      reason: 'minidump',
      minidumpSummary: { file: 'opaque.dmp' },
    })
  })

  it('幂等：journal 已回填的 file 跳过，新 file 回填；返回数 = 新回填数', () => {
    const { journal, events } = createFakeJournal()
    const journalBuf = journalTextWith(['old.dmp'])
    const fs = fakeFs(
      [PENDING_DIR],
      {
        [`${PENDING_DIR}/old.dmp`]: annotation('ptype', 'renderer'),
        [`${PENDING_DIR}/new.dmp`]: annotation('ptype', 'renderer'),
        [JOURNAL_PATH]: journalBuf,
      },
    )
    const appended = backfillMinidumpSummaries({ pendingDir: PENDING_DIR, journalPath: JOURNAL_PATH, journal, fs })
    expect(appended).toBe(1)
    expect(events).toHaveLength(1)
    expect((events[0].minidumpSummary as { file: string }).file).toBe('new.dmp')
  })

  it('journal 缺失视为空集（首启全量回填）；坏行容忍（跳过继续解析）', () => {
    const { journal, events } = createFakeJournal()
    // journal 缺失（files 无该键）：existsSync false → 空集 → 全量回填
    const fsMissingJournal = fakeFs([PENDING_DIR], { [`${PENDING_DIR}/a.dmp`]: annotation('ptype', 'renderer') })
    expect(
      backfillMinidumpSummaries({ pendingDir: PENDING_DIR, journalPath: JOURNAL_PATH, journal, fs: fsMissingJournal }),
    ).toBe(1)
    // 坏行 + 好 file 混合：坏行跳过，好 file 幂等生效
    const journalBuf = Buffer.from(
      'not-json-at-all\n' + JSON.stringify({ minidumpSummary: { file: 'a.dmp' } }) + '\n',
    )
    const { journal: journal2, events: events2 } = createFakeJournal()
    const fsBadJournal = fakeFs([PENDING_DIR], {
      [`${PENDING_DIR}/a.dmp`]: annotation('ptype', 'renderer'),
      [JOURNAL_PATH]: journalBuf,
    })
    const appended = backfillMinidumpSummaries({
      pendingDir: PENDING_DIR,
      journalPath: JOURNAL_PATH,
      journal: journal2,
      fs: fsBadJournal,
    })
    expect(appended).toBe(0)
    expect(events2).toHaveLength(0)
  })

  it('单文件读失败：warn 一次并仍回填 file-only 摘要；扫描级失败：warn + 返回 0 零抛错', () => {
    const warn = vi.fn()
    const { journal, events } = createFakeJournal()
    const fs = fakeFs([PENDING_DIR], { [`${PENDING_DIR}/broken.dmp`]: Buffer.alloc(4) })
    const failingReadHead: MinidumpBackfillFsOps = {
      ...fs,
      readHead: () => {
        throw new Error('EIO: dump read failed')
      },
    }
    const appended = backfillMinidumpSummaries({
      pendingDir: PENDING_DIR,
      journalPath: JOURNAL_PATH,
      journal,
      logger: { warn },
      fs: failingReadHead,
    })
    expect(appended).toBe(1)
    expect(events[0].minidumpSummary).toEqual({ file: 'broken.dmp' })
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toContain('broken.dmp')

    // 扫描级失败（readdirSync 抛）：warn + 0
    warn.mockClear()
    const { journal: journal2, events: events2 } = createFakeJournal()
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
    ).toBe(0)
    expect(events2).toHaveLength(0)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toContain('scan failed')
  })

  it('logger 缺席：失败静默降级零抛错；大 dump 只读扫描窗口内头部（readHead 收 maxBytes）', () => {
    const { journal, events } = createFakeJournal()
    const readHeadCalls: Array<{ path: string; maxBytes: number }> = []
    const base = fakeFs([PENDING_DIR], { [`${PENDING_DIR}/big.dmp`]: annotation('ptype', 'renderer') })
    const fs: MinidumpBackfillFsOps = {
      ...base,
      readHead: (p, maxBytes) => {
        readHeadCalls.push({ path: p, maxBytes })
        return base.readHead(p, maxBytes)
      },
    }
    expect(
      backfillMinidumpSummaries({ pendingDir: PENDING_DIR, journalPath: JOURNAL_PATH, journal, fs }),
    ).toBe(1)
    expect(events).toHaveLength(1)
    expect(readHeadCalls[0].maxBytes).toBe(2 * 1024 * 1024)
  })
})
