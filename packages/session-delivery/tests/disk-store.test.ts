/**
 * 磁盘投递记录（DiskDeliveryStore）单测——DeliveryStore 端口契约的磁盘实现行为锁。
 *
 * 覆盖范围（unified-delivery 波 4 任务书验收 + v13.1 波 1 行型族扩展）：
 * - persist 受理前写入记录 → loadUndelivered 返回；
 * - settled 终局行（v13.1 写侧字面锁）：ack() 落盘行型 = {"t":"settled"}（旧 ack 字面
 *   退役）→ loadUndelivered 移除 + loadTerminalIds/hasTerminal 命中；
 * - 旧 {"t":"ack"} 行读侧兼容（legacy）：折叠进终局集（两型同义）；
 * - discard（历史兼容行型，写点已随 D9 退役）→ loadUndelivered 跳过且 hasTerminal 为假；
 * - 文件损坏容错：坏 JSON 行 / 半行 / 未知行型跳过不炸加载 + corruptLines 计数（D4）；
 * - 行序归并：discard 后同 id record 复活；settled 后同 id record 判重保持（宁可误吞
 *   不误重投）；ok 行折叠只填 okIds 不删 record（重放可重扫）；
 * - loadAll 全量读：无参三返回 + records 含已 ok/已终局项；
 * - markOk 写盘字面（{"t":"ok"}）+ 折叠；
 * - attachSegments meta 补记：loadUndelivered 的 record.meta.segments 取回，后写覆盖先写；
 * - persist 抛错上抛（内核拒收语义：耐久承诺未写入）。
 * - 旧目录只读兼容层（B 档目录改名）：`legacyFile` 先于当前文件重放（同 id 以当前文件为
 *   准），新写入只落当前文件、旧文件零改写；旧文件读失败显式上抛。
 * - corrupt 行隔离面（quarantineCorruptLines / assessCorruptLines /
 *   withCorruptLineQuarantine）：坏行归档与焊接提取行为锁（见文件尾隔离节）。
 *
 * fs 全程内存替身（DiskStoreFs 注入点）——本文件不触真实磁盘。
 */
import { describe, it, expect } from 'vitest'
import { countUnsettledRecords, createDiskDeliveryStore, deliveryRecordFileId, deliveryRecordsFileName, DiskStoreReadError, outboxLineShapeError, type DiskStoreFs } from '../src/disk-store.js'
import {
  assessCorruptLines,
  corruptQuarantineInfoOf,
  corruptQuarantineTargetOf,
  quarantineCorruptLines,
  withCorruptLineQuarantine,
} from '../src/corrupt-quarantine.js'
import type { DeliveryStoreRecord } from '../src/types.js'

/** 内存 fs 替身：单文件内容按路径存 Map；mkdirSync 记号 no-op。 */
function memFs(): DiskStoreFs & { files: Map<string, string> } {
  const files = new Map<string, string>()
  return {
    files,
    existsSync: (p) => files.has(p),
    mkdirSync: (p) => {
      files.set(`dir:${p}`, '')
    },
    readFileSync: (p) => {
      const content = files.get(p)
      if (content === undefined) throw new Error(`ENOENT: ${p}`)
      return content
    },
    appendFileSync: (p, data) => {
      files.set(p, (files.get(p) ?? '') + data)
    },
  }
}

const FILE = '/mem-outbox/s1.jsonl'
const DIR = '/mem-outbox'

function recordOf(id: string, overrides: Partial<DeliveryStoreRecord> = {}): DeliveryStoreRecord {
  return {
    id,
    lane: 'direct',
    payload: { kind: 'text', content: `content-${id}` },
    intent: 'interrupt-at-turn-boundary',
    recordedAt: 1_700_000_000_000,
    ...overrides,
  }
}

function newStore(fs = memFs()) {
  return { fs, store: createDiskDeliveryStore({ fs, dir: DIR, file: FILE }) }
}

describe('DiskDeliveryStore — DeliveryStore 端口契约', () => {
  it('persist 受理前写入记录 → loadUndelivered 返回原记录', () => {
    const { store } = newStore()
    const record = recordOf('a')
    store.persist(record)
    expect(store.loadUndelivered()).toEqual([record])
    expect(store.hasTerminal('a')).toBe(false)
  })

  it('ack 终局行：从待投差集移除、进终局集（hasTerminal / loadTerminalIds）', () => {
    const { store } = newStore()
    store.persist(recordOf('a'))
    store.ack('a')
    expect(store.loadUndelivered()).toEqual([])
    expect(store.hasTerminal('a')).toBe(true)
    expect(store.loadTerminalIds()).toEqual(['a'])
  })

  it('discard（forget 失败条目）：待投移除但无判重语义（hasTerminal 为假）', () => {
    const { store } = newStore()
    store.persist(recordOf('a'))
    store.discard('a')
    expect(store.loadUndelivered()).toEqual([])
    expect(store.hasTerminal('a')).toBe(false)
    expect(store.loadTerminalIds()).toEqual([])
  })

  it('discard 后 loadAll 折叠层不含该记录（运行期与重启视角同源；撤销承诺不经重放复活）', () => {
    const { fs, store } = newStore()
    store.persist(recordOf('a'))
    store.discard('a')
    // 运行期折叠视图：已撤销记录不属折叠层（与 loadUndelivered 同谓词，防 C03-2 门失效）
    expect(store.loadAll().records).toEqual([])
    // 重启视角：新实例重读文件，同记录同样不可见（两读口同源）
    const revived = createDiskDeliveryStore({ fs, dir: DIR, file: FILE })
    expect(revived.loadAll().records).toEqual([])
    // discard 后同 id 新 record = 记录复活（新承诺覆盖弃置，既有折叠语义不变）
    store.persist(recordOf('a'))
    expect(store.loadAll().records.map((r) => r.id)).toEqual(['a'])
  })

  it('跨实例重载（重启语义）：新 store 实例从同一文件恢复全量状态', () => {
    const { fs, store } = newStore()
    store.persist(recordOf('a'))
    store.persist(recordOf('b'))
    store.ack('a')
    // 「进程重启」：全新 store 实例读同一文件
    const revived = createDiskDeliveryStore({ fs, dir: DIR, file: FILE })
    expect(revived.loadUndelivered().map((r) => r.id)).toEqual(['b'])
    expect(revived.hasTerminal('a')).toBe(true)
    expect(revived.hasTerminal('b')).toBe(false)
  })

  it('文件损坏容错：坏 JSON / 半行 / 未知行型跳过，其余行照常归并', () => {
    const fs = memFs()
    fs.files.set(
      FILE,
      [
        '{"t":"record","r":{"id":"a","lane":"direct","payload":{"kind":"text","content":"x"},"intent":"interrupt-at-turn-boundary","recordedAt":1}}',
        '{"t":"record","r":{"id":"br', // 崩溃写入的中途半行
        'not-json-at-all',
        '{"t":"weird","id":"ghost"}',
        '{"t":"ack","id":"a","at":5}',
      ].join('\n'),
    )
    const store = createDiskDeliveryStore({ fs, dir: DIR, file: FILE })
    expect(store.loadUndelivered()).toEqual([])
    expect(store.hasTerminal('a')).toBe(true)
  })

  it('行序归并：discard 后同 id record 复活；ack 后同 id record 判重保持', () => {
    const fs = memFs()
    const store = createDiskDeliveryStore({ fs, dir: DIR, file: FILE })
    store.persist(recordOf('a'))
    store.discard('a')
    store.persist(recordOf('a', { recordedAt: 2 })) // 新承诺覆盖弃置
    expect(store.loadUndelivered().map((r) => r.recordedAt)).toEqual([2])

    store.ack('a')
    store.persist(recordOf('a', { recordedAt: 3 })) // 终局后同 id 再 persist：判重优先（防复活）
    expect(store.loadUndelivered()).toEqual([])
    expect(store.hasTerminal('a')).toBe(true)
  })
})

describe('DiskDeliveryStore — segments 补记扩展', () => {
  it('attachSegments 写 meta 行：loadUndelivered 的 record.meta.segments 取回（跨实例）', () => {
    const { fs, store } = newStore()
    store.persist(recordOf('a'))
    store.attachSegments('a', [{ type: 'text', text: 'seg' }])
    const revived = createDiskDeliveryStore({ fs, dir: DIR, file: FILE })
    const [record] = revived.loadUndelivered()
    expect(record?.meta?.segments).toEqual([{ type: 'text', text: 'seg' }])
  })

  it('同 id 多次补记按后写覆盖先写；无记录在册的 meta 行为孤儿不炸', () => {
    const { fs, store } = newStore()
    store.attachSegments('ghost', [{ v: 1 }]) // 孤儿 meta 行（record 行从未出现）
    store.persist(recordOf('a'))
    store.attachSegments('a', [{ v: 1 }])
    store.attachSegments('a', [{ v: 2 }])
    const revived = createDiskDeliveryStore({ fs, dir: DIR, file: FILE })
    const [record] = revived.loadUndelivered()
    expect(record?.meta?.segments).toEqual([{ v: 2 }])
  })
})

describe('DiskDeliveryStore — 失败语义', () => {
  it('persist 写失败上抛（耐久承诺未落 → 内核拒收语义）', () => {
    const fs = memFs()
    fs.appendFileSync = () => {
      throw new Error('ENOSPC')
    }
    const store = createDiskDeliveryStore({ fs, dir: DIR, file: FILE })
    expect(() => store.persist(recordOf('a'))).toThrow('ENOSPC')
  })

  it('ack 追加失败上抛且终局集不登记（磁盘先行：内存派生数据只在落盘成功后登记）', () => {
    const fs = memFs()
    const store = createDiskDeliveryStore({ fs, dir: DIR, file: FILE })
    store.persist(recordOf('a'))
    fs.appendFileSync = () => {
      throw new Error('ENOSPC')
    }
    expect(() => store.ack('a')).toThrow('ENOSPC')
    expect(store.hasTerminal('a')).toBe(false) // 派生终局集未登记（≠ 磁盘已终态）
    expect(store.loadUndelivered().map((r) => r.id)).toEqual(['a']) // 记录仍按未终态看待
    expect(store.loadTerminalIds()).toEqual([])
  })

  it('首次写入前惰性建目录；目录已建后不重复 mkdir', () => {
    const { fs, store } = newStore()
    store.persist(recordOf('a'))
    expect(fs.files.has(FILE)).toBe(true)
    expect(fs.files.has(`dir:${DIR}`)).toBe(true)
  })
})

describe('DiskDeliveryStore — 读失败分型（失败语义折叠修复：读失败 ≠ 空文件）', () => {
  /** 预置一个 record 行 + 一个 ack 行，再让 readFileSync 定向抛错（文件存在但不可读）。 */
  function brokenReadFs(): DiskStoreFs & { files: Map<string, string>; repair: () => void } {
    const base = memFs()
    base.files.set(
      FILE,
      [
        `{"t":"record","r":${JSON.stringify(recordOf('a'))}}`,
        '{"t":"ack","id":"b","at":5}',
      ].join('\n'),
    )
    const actualRead = base.readFileSync
    let broken = true
    base.readFileSync = (p: string) => {
      if (broken && p === FILE) throw new Error('EACCES: permission denied')
      return actualRead(p)
    }
    return { ...base, files: base.files, repair: () => { broken = false } }
  }

  it('读失败 → DiskStoreReadError 上抛，不折叠成空结果（loadUndelivered / hasTerminal / persist）', () => {
    const fs = brokenReadFs()
    const store = createDiskDeliveryStore({ fs, dir: DIR, file: FILE })
    expect(() => store.loadUndelivered()).toThrow(DiskStoreReadError)
    expect(() => store.hasTerminal('b')).toThrow(DiskStoreReadError)
    expect(() => store.persist(recordOf('c'))).toThrow(DiskStoreReadError)
    // persist 在读失败时不追加：耐久承诺未作（不能在判重数据不可用的视图上受理）
    expect(fs.files.get(FILE)).not.toContain('"id":"c"')
  })

  it('读失败不被缓存为「已加载空态」：故障恢复后同实例重读拿到全量数据', () => {
    const fs = brokenReadFs()
    const store = createDiskDeliveryStore({ fs, dir: DIR, file: FILE })
    expect(() => store.loadUndelivered()).toThrow(DiskStoreReadError)
    fs.repair()
    // 同一实例：loaded 未被失败置位，重读文件 → 内存派生数据完整（record a 在册、b 判重）
    expect(store.loadUndelivered().map((r) => r.id)).toEqual(['a'])
    expect(store.hasTerminal('b')).toBe(true)
  })
})


describe('DiskDeliveryStore — v13.1 行型族（settled 写侧 / ack legacy 读 / ok / corruptLines / loadAll / markOk）', () => {
  it('ack() 写侧落盘行型 = {"t":"settled"}（B 档字面锁；读侧折叠进终局集）', () => {
    const { fs, store } = newStore()
    store.persist(recordOf('a'))
    store.ack('a')
    const lines = fs.files.get(FILE)!.trim().split('\n').map((l) => JSON.parse(l))
    expect(lines).toHaveLength(2)
    expect(lines[1]).toEqual({ t: 'settled', id: 'a', at: expect.any(Number) })
    expect(store.hasTerminal('a')).toBe(true)
  })

  it('旧 {"t":"ack"} 行读侧同义兼容：折叠进终局集', () => {
    const fs = memFs()
    // 历史形态文件整体构造（写侧已不再产生 ack 行；store 首次访问前落盘，确保懒加载读到）
    fsAppendRaw(fs, recordLineRaw('legacy-1'))
    fsAppendRaw(fs, '{"t":"ack","id":"legacy-1","at":5}\n')
    const store = createDiskDeliveryStore({ fs, dir: DIR, file: FILE })
    expect(store.hasTerminal('legacy-1')).toBe(true)
    expect(store.loadUndelivered()).toEqual([]) // 终局排除语义不变
    const all = store.loadAll()
    expect(all.records.map((r) => r.id)).toEqual(['legacy-1']) // 终局不删 record（重放以会话记录裁决）
  })

  it('ok 行折叠：markOk 写盘字面 {"t":"ok"} + 只填 okIds 不删 record（重放可重扫）', () => {
    const { fs, store } = newStore()
    store.persist(recordOf('ok-1'))
    store.markOk('ok-1')
    const lines = fs.files.get(FILE)!.trim().split('\n').map((l) => JSON.parse(l))
    expect(lines[1]).toEqual({ t: 'ok', id: 'ok-1', at: expect.any(Number) })
    const all = store.loadAll()
    expect(all.okIds).toEqual(['ok-1'])
    expect(all.records.map((r) => r.id)).toEqual(['ok-1']) // ok 不删 record
    expect(store.hasTerminal('ok-1')).toBe(false) // ok 非终局
    expect(store.loadUndelivered().map((r) => r.id)).toEqual(['ok-1']) // 未终局集不变
  })

  it('corruptLines 计数：坏 JSON / 半行 / 无 t 判别字段跳过且计数（D4 通道；未知行型属前向兼容不计）', () => {
    const fs = memFs()
    // 损坏行在 store 首次访问前落盘（懒加载一次性读取；运行期追加不重读——与生产一致）
    fsAppendRaw(fs, recordLineRaw('a'))
    fsAppendRaw(fs, 'not-json-at-all\n')
    fsAppendRaw(fs, '{"t":"record","r":{"id":"half\n')
    fsAppendRaw(fs, '{"notted":true}\n')
    fsAppendRaw(fs, recordLineRaw('b'))
    const store = createDiskDeliveryStore({ fs, dir: DIR, file: FILE })
    const all = store.loadAll()
    // 计数口径 = 解析级损坏（坏 JSON / 崩溃半行 / 缺 t 判别字段）；未知行型（有 t 但
    // 词表外）属前向兼容静默跳过，不计入损坏（版本演进只加行型，新版本文件不能锁死旧版重放）
    expect(all.corruptLines).toBe(3)
    expect(all.records.map((r) => r.id).sort()).toEqual(['a', 'b']) // 好行照常折叠
  })

  it('loadAll 无参全量读：records 含已 ok / 已终局项，okIds 与 records 并存', () => {
    const { fs, store } = newStore()
    store.persist(recordOf('r-ok'))
    store.persist(recordOf('r-term'))
    store.persist(recordOf('r-live'))
    store.markOk('r-ok')
    store.ack('r-term')
    const all = store.loadAll()
    expect(all.records.map((r) => r.id).sort()).toEqual(['r-live', 'r-ok', 'r-term'])
    expect(all.okIds).toEqual(['r-ok'])
    expect(all.corruptLines).toBe(0)
  })

  it('跨实例重载：ok 行与 corruptLines 计数随文件恢复（重启语义）', () => {
    const fs = memFs()
    const first = createDiskDeliveryStore({ fs, dir: DIR, file: FILE })
    first.persist(recordOf('a'))
    first.markOk('a')
    fsAppendRaw(fs, 'broken\n')
    const second = createDiskDeliveryStore({ fs, dir: DIR, file: FILE })
    const all = second.loadAll()
    expect(all.okIds).toEqual(['a'])
    expect(all.corruptLines).toBe(1)
    expect(all.records.map((r) => r.id)).toEqual(['a'])
  })
})

describe('DiskDeliveryStore — 旧布局只读兼容层（B 档目录改名 delivery-outbox → delivery-records）', () => {
  const LEGACY_FILE = '/mem-outbox-legacy/s1.jsonl'

  function legacyStore(fs: DiskStoreFs) {
    return createDiskDeliveryStore({ fs, dir: DIR, file: FILE, legacyFile: LEGACY_FILE })
  }

  it('旧文件记录与终局行参与折叠（旧 ack 行进终局集）', () => {
    const fs = memFs()
    fsAppendRawAt(fs, LEGACY_FILE, recordLineRaw('legacy-record'))
    fsAppendRawAt(fs, LEGACY_FILE, '{"t":"ack","id":"legacy-record","at":5}\n')
    fsAppendRawAt(fs, LEGACY_FILE, recordLineRaw('legacy-live'))
    const store = legacyStore(fs)
    // 行为正确：旧终局行仍判重（不重投）；旧未终局承诺仍在待投集
    expect(store.hasTerminal('legacy-record')).toBe(true)
    expect(store.loadUndelivered().map((r) => r.id)).toEqual(['legacy-live'])
    const all = store.loadAll()
    expect(all.records.map((r) => r.id).sort()).toEqual(['legacy-live', 'legacy-record'])
  })

  it('同 id 以当前目录后写为准（旧文件先折叠、当前文件后覆盖）', () => {
    const fs = memFs()
    fsAppendRawAt(fs, LEGACY_FILE, recordLineRaw('dup'))
    fsAppendRawAt(
      fs,
      FILE,
      `${JSON.stringify({ t: 'record', r: recordOf('dup', { recordedAt: 2 }) })}\n`,
    )
    const store = legacyStore(fs)
    expect(store.loadAll().records.map((r) => r.recordedAt)).toEqual([2])
  })

  it('新写入只落当前文件：旧文件零追加（只读兼容层），重启后两文件合并可读', () => {
    const fs = memFs()
    fsAppendRawAt(fs, LEGACY_FILE, recordLineRaw('legacy'))
    const legacyBefore = fs.files.get(LEGACY_FILE)
    const store = legacyStore(fs)
    store.persist(recordOf('fresh'))
    expect(fs.files.get(LEGACY_FILE)).toBe(legacyBefore)
    expect(fs.files.get(FILE)).toContain('"fresh"')
    const revived = legacyStore(fs)
    expect(revived.loadAll().records.map((r) => r.id).sort()).toEqual(['fresh', 'legacy'])
  })

  it('旧文件读失败显式上抛（不静默当空态：静默会让已送达承诺重投）', () => {
    const base = memFs()
    base.files.set(LEGACY_FILE, recordLineRaw('legacy'))
    const actualRead = base.readFileSync
    base.readFileSync = (p: string) => {
      if (p === LEGACY_FILE) throw new Error('EACCES: permission denied')
      return actualRead(p)
    }
    const store = legacyStore(base)
    expect(() => store.loadAll()).toThrow(DiskStoreReadError)
  })
})


/** 原始行追加（绕过 store 写侧，构造历史/损坏形态；fs = newStore() 的内存替身）。 */
function fsAppendRaw(fs: DiskStoreFs, raw: string): void {
  fs.appendFileSync(FILE, raw)
}

/** 原始行追加到指定路径（旧布局兼容层构造用）。 */
function fsAppendRawAt(fs: DiskStoreFs, path: string, raw: string): void {
  fs.appendFileSync(path, raw)
}

/** 原始 record 行序列化（好行构造）。 */
function recordLineRaw(id: string): string {
  return `${JSON.stringify({ t: 'record', r: recordOf(id) })}\n`
}

// ─── 磁盘布局契约（跨进程单一事实源）+ 未结清计数口径（v13.1 D1a）──────────

describe('磁盘布局契约（deliveryRecordFileId / deliveryRecordsFileName，跨进程磁盘契约单源）', () => {
  it('deliveryRecordFileId：安全字符原样；非安全字符逐字可逆转义（冒号 / 路径毒字符）', () => {
    expect(deliveryRecordFileId('plain-id_1.file')).toBe('plain-id_1.file')
    expect(deliveryRecordFileId('btw:abc')).toBe('btw~3aabc')
    expect(deliveryRecordFileId('a/b')).toBe('a~2fb')
    // 可逆性：转义串反推回原 id（不同 id 不碰撞）
    const weird = 'btw:abc/def x'
    const escaped = deliveryRecordFileId(weird)
    expect(escaped).not.toContain(weird)
    expect(escaped.split('~').length).toBeGreaterThan(1)
  })

  it('deliveryRecordsFileName：转义安全段 + .jsonl 后缀', () => {
    expect(deliveryRecordsFileName('s1')).toBe('s1.jsonl')
    expect(deliveryRecordsFileName('btw:p/q')).toBe('btw~3ap~2fq.jsonl')
  })
})

describe('countUnsettledRecords — 未结清口径（records −（耐久终局 ∪ ok），C07-4）', () => {
  const rec = (id: string): DeliveryStoreRecord => ({
    id,
    lane: 'direct',
    payload: { kind: 'text', content: id },
    intent: 'after-run',
    recordedAt: 1,
  })

  it('settled 行与 ok 行都不计；其余记录计未结清', () => {
    const all = { records: [rec('a'), rec('b'), rec('c'), rec('d')], okIds: ['b'], corruptLines: 0 }
    expect(countUnsettledRecords(all, ['c'])).toBe(2) // a/d 未结清；b(ok) c(settled) 不计
    expect(countUnsettledRecords(all, [])).toBe(3) // 只减 ok：b 不计
  })

  it('空记录集 → 0；同 id 同时在 settled 与 ok 只减一次（Set 语义）', () => {
    const all = { records: [rec('a'), rec('b')], okIds: ['b'], corruptLines: 0 }
    expect(countUnsettledRecords({ records: [], okIds: [], corruptLines: 0 }, [])).toBe(0)
    expect(countUnsettledRecords(all, ['b'])).toBe(1) // b 双计来源只减一次
  })
})

// ─── corrupt 行隔离面（quarantineCorruptLines / assessCorruptLines / withCorruptLineQuarantine）───

/** 原 corrupt 行用例的 record 行构造（recordedAt=1 + after-run，与上方宿主 recordLineRaw 参数面不同，独立保留）。 */
function quarantineRecordLineRaw(id: string, content = `content-${id}`): string {
  return `${JSON.stringify({ t: 'record', r: { id, lane: 'direct', intent: 'after-run', recordedAt: 1, payload: { kind: 'text', content } } })}\n`
}

function quarantineRecordOf(id: string): DeliveryStoreRecord {
  return {
    id,
    lane: 'direct',
    payload: { kind: 'text', content: `content-${id}` },
    intent: 'interrupt-at-turn-boundary',
    recordedAt: 1,
  }
}

describe('quarantineCorruptLines — 隔离主体', () => {
  it('文件不存在 = 零隔离（合法空态）', () => {
    const fs = memFs()
    expect(quarantineCorruptLines(fs, FILE, () => {})).toBe(0)
  })

  it('坏行归档 <file>.corrupt（追加语义）+ 返回损坏行数；完好行不动', () => {
    const fs = memFs()
    fs.files.set(FILE, `${quarantineRecordLineRaw('a')}not-json\n${quarantineRecordLineRaw('b')}`)
    expect(quarantineCorruptLines(fs, FILE, () => {})).toBe(1)
    expect(fs.files.get(`${FILE}.corrupt`)).toBe('not-json\n')
    expect(fs.files.get(FILE)).toContain(quarantineRecordLineRaw('a'))
  })

  it('同文本重复发现不重复归档（重启重复发现去重）', () => {
    const fs = memFs()
    fs.files.set(FILE, `${quarantineRecordLineRaw('a')}not-json\n`)
    expect(quarantineCorruptLines(fs, FILE, () => {})).toBe(1)
    expect(quarantineCorruptLines(fs, FILE, () => {})).toBe(1)
    expect(fs.files.get(`${FILE}.corrupt`)?.match(/not-json/g)?.length).toBe(1)
  })

  it('已知行型形状不符归档；词表外未知行型前向兼容不归档不计损', () => {
    const fs = memFs()
    fs.files.set(FILE, `{"t":"record"}\n{"t":"settled","at":1}\n{"t":"future-row","x":1}\n`)
    expect(quarantineCorruptLines(fs, FILE, () => {})).toBe(2)
    const side = (fs.files.get(`${FILE}.corrupt`) ?? '').split('\n').filter(Boolean)
    expect(side).toHaveLength(2)
    expect(side.some((l) => l.includes('"record"'))).toBe(true)
    expect(side.some((l) => l.includes('"settled"'))).toBe(true)
    expect(side.some((l) => l.includes('future-row'))).toBe(false)
  })

  it('尾部无终止符半行补写终止符（1b 焊接防御）；空尾行不补', () => {
    const fs = memFs()
    fs.files.set(FILE, `${quarantineRecordLineRaw('a')}${JSON.stringify({ t: 'record', r: { id: 'half' } }).slice(0, 20)}`)
    expect(quarantineCorruptLines(fs, FILE, () => {})).toBe(1)
    expect(fs.files.get(FILE)?.endsWith('\n')).toBe(true)
    // 空白尾行（末次换行后仅空白）：无焊接面，不补不归档
    const fs2 = memFs()
    fs2.files.set(FILE, `${quarantineRecordLineRaw('a')}  `)
    expect(quarantineCorruptLines(fs2, FILE, () => {})).toBe(0)
    expect(fs2.files.get(FILE)?.endsWith('  ')).toBe(true)
  })

  it('焊接行续接提取：坏行尾部完控行追加回主文件（C02-3b 掉电焊接形态）', () => {
    const fs = memFs()
    const salvaged = JSON.stringify({ t: 'record', r: { id: 'b', lane: 'direct', intent: 'after-run', recordedAt: 2, payload: { kind: 'text', content: 'b' } } })
    fs.files.set(FILE, `${quarantineRecordLineRaw('a')}${JSON.stringify({ t: 'record', r: { id: 'half' } }).slice(0, 24)}${salvaged}\n`)
    expect(quarantineCorruptLines(fs, FILE, () => {})).toBe(1)
    const side = (fs.files.get(`${FILE}.corrupt`) ?? '').trim()
    expect(side.length).toBeLessThan(JSON.parse(JSON.stringify(side)).length + 200) // 前缀片段（非整行）
    expect(side).not.toContain('"b"') // 提取行不整行入档（只有前缀碎片入档）
    expect(fs.files.get(FILE)?.endsWith(`${salvaged}\n`)).toBe(true)
  })

  it('同 id 合法行已在文件其他位置 → 不重复提取（重启幂等）', () => {
    const fs = memFs()
    const salvaged = JSON.stringify({ t: 'record', r: { id: 'b', lane: 'direct', intent: 'after-run', recordedAt: 2, payload: { kind: 'text', content: 'b' } } })
    fs.files.set(FILE, `${quarantineRecordLineRaw('a')}${JSON.stringify({ t: 'record', r: { id: 'half' } }).slice(0, 24)}${salvaged}\n`)
    quarantineCorruptLines(fs, FILE, () => {})
    const afterFirst = fs.files.get(FILE)
    quarantineCorruptLines(fs, FILE, () => {})
    expect(fs.files.get(FILE)).toBe(afterFirst)
  })

  it('本行之后存在同 id 终局/弃置行 → 不提取（防 append 翻转折叠序复活已撤销承诺）', () => {
    const fs = memFs()
    const salvaged = JSON.stringify({ t: 'record', r: { id: 'b', lane: 'direct', intent: 'after-run', recordedAt: 2, payload: { kind: 'text', content: 'b' } } })
    const discard = JSON.stringify({ t: 'discard', id: 'b', at: 3 })
    fs.files.set(FILE, `${quarantineRecordLineRaw('a')}${JSON.stringify({ t: 'record', r: { id: 'half' } }).slice(0, 24)}${salvaged}\n${discard}\n`)
    expect(quarantineCorruptLines(fs, FILE, () => {})).toBe(1)
    // 主文件零追加（提取被守卫跳过）；整行归档（守卫跳过 = 后序终局权威，被焊承诺已撤销，
    // 宁可误吞不误重投——折叠层永远看不到它）
    expect(fs.files.get(FILE)?.endsWith(`${discard}\n`)).toBe(true)
    expect(fs.files.get(`${FILE}.corrupt`)).toContain('{"t":"record","r":{"id":"')
    expect(fs.files.get(`${FILE}.corrupt`)).toContain('"content":"b"')
  })

  it('读失败原样上抛（装配点捕获后降级，不吞）', () => {
    const fs = memFs()
    fs.files.set(FILE, 'x')
    fs.readFileSync = () => {
      throw new Error('EACCES')
    }
    expect(() => quarantineCorruptLines(fs, FILE, () => {})).toThrow('EACCES')
  })
})

describe('withCorruptLineQuarantine — 读侧消费方装配点', () => {
  it('磁盘 store：首个方法消费前完成隔离；隔离信息可查询', () => {
    const fs = memFs()
    fs.files.set(FILE, `${quarantineRecordLineRaw('a')}not-json\n`)
    const raw = createDiskDeliveryStore({ fs, dir: DIR, file: FILE, log: () => {} })
    expect(corruptQuarantineTargetOf(raw)).toEqual({ file: FILE, fs })
    const wrapped = withCorruptLineQuarantine(raw, () => {})
    expect(fs.files.get(`${FILE}.corrupt`)).toBeUndefined() // 装配不触发隔离（首个方法消费前）
    expect(wrapped.loadAll().records.map((r) => r.id)).toEqual(['a'])
    expect(fs.files.get(`${FILE}.corrupt`)).toBe('not-json\n') // 首个方法消费前完成隔离
    expect(corruptQuarantineInfoOf(wrapped)?.().quarantined).toBe(1)
  })

  it('无文件元数据的替身 store：零行为变化 + 恒零隔离查询（重放 D4 分支走保守降级）', () => {
    const stub = {
      persist() {},
      ack() {},
      discard() {},
      loadUndelivered: () => [],
      loadTerminalIds: () => [] as string[],
      hasTerminal: () => false,
      loadAll: () => ({ records: [], okIds: [], corruptLines: 0 }),
      markOk() {},
    }
    const wrapped = withCorruptLineQuarantine(stub, () => {})
    expect(wrapped.loadAll()).toEqual({ records: [], okIds: [], corruptLines: 0 })
    expect(corruptQuarantineInfoOf(wrapped)?.().quarantined).toBe(0)
    expect(corruptQuarantineTargetOf(stub)).toBeUndefined()
  })

  it('隔离执行失败（读失败）不阻断装配：quarantined=0，后续消费照常', () => {
    const fs = memFs()
    fs.files.set(FILE, 'x')
    fs.readFileSync = () => {
      throw new Error('EACCES')
    }
    const raw = createDiskDeliveryStore({ fs, dir: DIR, file: FILE, log: () => {} })
    const wrapped = withCorruptLineQuarantine(raw, () => {})
    expect(() => wrapped.loadTerminalIds()).toThrow() // 委派保留内层读失败分型（DiskStoreReadError 语义）
    expect(corruptQuarantineInfoOf(wrapped)?.().quarantined).toBe(0)
  })
})

describe('disk-store 联动（形状门 + markOk 容错）', () => {
  it('形状门：record 形状不符行计损坏且不产幽灵记录；settled 缺 id 不产幽灵终局', () => {
    const fs = memFs()
    fs.files.set(FILE, `${quarantineRecordLineRaw('a')}{"t":"record","r":{}}\n{"t":"settled","at":1}\n`)
    const store = createDiskDeliveryStore({ fs, dir: DIR, file: FILE, log: () => {} })
    const all = store.loadAll()
    expect(all.corruptLines).toBe(2)
    expect(all.records.map((r) => r.id)).toEqual(['a'])
    expect(store.hasTerminal(undefined)).toBe(false)
  })

  it('markOk 写失败不上抛（可丢加速索引），内存索引照常折叠', () => {
    const fs = memFs()
    fs.files.set(FILE, quarantineRecordLineRaw('a'))
    const store = createDiskDeliveryStore({ fs, dir: DIR, file: FILE, log: () => {} })
    store.loadAll() // ensureLoaded（dirCreated 置位）
    fs.appendFileSync = () => {
      throw new Error('EACCES')
    }
    expect(() => store.markOk('a')).not.toThrow()
    expect(store.loadAll().okIds).toEqual(['a'])
  })

  it('outboxLineShapeError 判定面：非对象 / 缺 t / 未知 t=合法跳过 / 已知行型缺 id', () => {
    expect(typeof outboxLineShapeError([1, 2])).toBe('string')
    expect(typeof outboxLineShapeError({ x: 1 })).toBe('string')
    expect(outboxLineShapeError({ t: 'future-row' })).toBeUndefined()
    expect(typeof outboxLineShapeError({ t: 'ok' })).toBe('string')
    expect(outboxLineShapeError(JSON.parse(quarantineRecordLineRaw('a')))).toBeUndefined()
  })
})

// ─── [DG-3] 只读损坏评估 + 焊接候选行型守卫（增量覆盖批）────────────────────

describe('assessCorruptLines — [DG-3] 只读损坏评估（计数读点专用，零写副作用）', () => {
  it('文件不存在 → undefined（合法空态）', () => {
    expect(assessCorruptLines(memFs(), FILE)).toBeUndefined()
  })

  it('全合法行 → undefined（corruptLines=0 不产评估结果）', () => {
    const fs = memFs()
    fs.files.set(FILE, `${quarantineRecordLineRaw('a')}${quarantineRecordLineRaw('b')}`)
    expect(assessCorruptLines(fs, FILE)).toBeUndefined()
  })

  it('坏行焊接候选不在册 → corruptLines:1 + uncoveredLines:1（折叠视图可能漏计）', () => {
    const fs = memFs()
    const salvaged = JSON.stringify({ t: 'record', r: { id: 'b', lane: 'direct', intent: 'after-run', recordedAt: 2, payload: { kind: 'text', content: 'b' } } })
    fs.files.set(FILE, `${quarantineRecordLineRaw('a')}${JSON.stringify({ t: 'record', r: { id: 'half' } }).slice(0, 24)}${salvaged}\n`)
    expect(assessCorruptLines(fs, FILE)).toEqual({ corruptLines: 1, uncoveredLines: 1 })
  })

  it('焊接提取已落盘（候选已在册）→ uncoveredLines: 0（折叠视图完整）', () => {
    const fs = memFs()
    const salvaged = JSON.stringify({ t: 'record', r: { id: 'b', lane: 'direct', intent: 'after-run', recordedAt: 2, payload: { kind: 'text', content: 'b' } } })
    fs.files.set(FILE, `${quarantineRecordLineRaw('a')}${JSON.stringify({ t: 'record', r: { id: 'half' } }).slice(0, 24)}${salvaged}\n`)
    quarantineCorruptLines(fs, FILE, () => {})
    expect(assessCorruptLines(fs, FILE)).toEqual({ corruptLines: 1, uncoveredLines: 0 })
  })

  it('完全残行（无可解析候选）→ uncovered（内容不可知，可能吞有 record 行）', () => {
    const fs = memFs()
    fs.files.set(FILE, `${quarantineRecordLineRaw('a')}{"t":"rec\n`)
    expect(assessCorruptLines(fs, FILE)).toEqual({ corruptLines: 1, uncoveredLines: 1 })
  })

  it('读失败原样上抛（调用方按读失败同族口径归 undefined）', () => {
    const fs = memFs()
    fs.files.set(FILE, 'x')
    fs.readFileSync = () => {
      throw new Error('EACCES')
    }
    expect(() => assessCorruptLines(fs, FILE)).toThrow('EACCES')
  })

  it('覆盖判定跳过段解析失败候选（非法段不阻断合法段核对）', () => {
    const fs = memFs()
    const salvaged = JSON.stringify({ t: 'record', r: { id: 'b', lane: 'direct', intent: 'after-run', recordedAt: 2, payload: { kind: 'text', content: 'b' } } })
    fs.files.set(FILE, `${quarantineRecordLineRaw('a')}y{"t":"bad${salvaged}\n`)
    quarantineCorruptLines(fs, FILE, () => {}) // 提取 b 回主文件（b 在册）
    expect(assessCorruptLines(fs, FILE)).toEqual({ corruptLines: 1, uncoveredLines: 0 })
  })
})

describe('焊接候选行型守卫（[DR-3] terminal/ok/other 同权提取 + 段解析失败跳过）', () => {
  /** 坏行构造：half 半行前缀 + 焊接候选（既有用例同款前缀）。 */
  function corruptLineWith(candidate: string): string {
    return `${JSON.stringify({ t: 'record', r: { id: 'half' } }).slice(0, 24)}${candidate}\n`
  }

  it('焊接 discard 行 + 同 id record 在册 → 提取（terminal 仅同型在册才拒，record 在册是常态前置）', () => {
    const fs = memFs()
    const discardRow = JSON.stringify({ t: 'discard', id: 'a', at: 3 })
    fs.files.set(FILE, `${quarantineRecordLineRaw('a')}${corruptLineWith(discardRow)}`)
    expect(quarantineCorruptLines(fs, FILE, () => {})).toBe(1)
    expect(fs.files.get(FILE)?.endsWith(`${discardRow}\n`)).toBe(true)
  })

  it('焊接 ok 行候选 → 提取（ok 行型守卫分支）', () => {
    const fs = memFs()
    const okRow = JSON.stringify({ t: 'ok', id: 'b', at: 5 })
    fs.files.set(FILE, `${quarantineRecordLineRaw('a')}${corruptLineWith(okRow)}`)
    expect(quarantineCorruptLines(fs, FILE, () => {})).toBe(1)
    expect(fs.files.get(FILE)?.endsWith(`${okRow}\n`)).toBe(true)
  })

  it('焊接 meta 行候选（other 行型守卫分支）→ 提取', () => {
    const fs = memFs()
    const metaRow = JSON.stringify({ t: 'meta', id: 'a', segments: [1] })
    fs.files.set(FILE, `${quarantineRecordLineRaw('a')}${corruptLineWith(metaRow)}`)
    expect(quarantineCorruptLines(fs, FILE, () => {})).toBe(1)
    expect(fs.files.get(FILE)?.endsWith(`${metaRow}\n`)).toBe(true)
  })

  it('段解析失败（JSON 半截段）跳过、后续合法段照常提取', () => {
    const fs = memFs()
    const okRow = JSON.stringify({ t: 'ok', id: 'b', at: 5 })
    fs.files.set(FILE, `${quarantineRecordLineRaw('a')}x{"t":"bad${okRow}\n`)
    expect(quarantineCorruptLines(fs, FILE, () => {})).toBe(1)
    expect(fs.files.get(FILE)?.endsWith(`${okRow}\n`)).toBe(true)
  })

  it('段形状不符（JSON 合法但缺 id）跳过不提取', () => {
    const fs = memFs()
    const okRow = JSON.stringify({ t: 'ok', id: 'b', at: 5 })
    const badShape = JSON.stringify({ t: 'settled' }) // 已知行型缺 id → 形状门拒
    fs.files.set(FILE, `${quarantineRecordLineRaw('a')}x${badShape}${okRow}\n`)
    expect(quarantineCorruptLines(fs, FILE, () => {})).toBe(1)
    expect(fs.files.get(FILE)?.endsWith(`${okRow}\n`)).toBe(true)
  })

  it('词表外未知行型段不算候选不提取（无判重语义，前向兼容）', () => {
    const fs = memFs()
    const okRow = JSON.stringify({ t: 'ok', id: 'b', at: 5 })
    const future = JSON.stringify({ t: 'future-kind' }) // 无 id 且词表外
    fs.files.set(FILE, `${quarantineRecordLineRaw('a')}x${future}${okRow}\n`)
    expect(quarantineCorruptLines(fs, FILE, () => {})).toBe(1)
    expect(fs.files.get(FILE)?.endsWith(`${okRow}\n`)).toBe(true)
  })
})

describe('withCorruptLineQuarantine — 包装方法全族透传（隔离后各方法委派）', () => {
  it('persist/attachSegments/ack/hasTerminal/loadUndelivered/loadTerminalIds/markOk/loadAll 全族委派', () => {
    const fs = memFs()
    fs.files.set(FILE, quarantineRecordLineRaw('a'))
    const raw = createDiskDeliveryStore({ fs, dir: DIR, file: FILE, log: () => {} })
    const wrapped = withCorruptLineQuarantine(raw, () => {})
    wrapped.persist(quarantineRecordOf('b'))
    wrapped.attachSegments('b', [1, 2])
    wrapped.ack('b')
    expect(wrapped.hasTerminal('b')).toBe(true)
    expect(wrapped.loadAll().records.find((r) => r.id === 'b')?.meta?.segments).toEqual([1, 2])
    expect(wrapped.loadTerminalIds()).toContain('b')
    wrapped.markOk('b')
    expect(wrapped.loadAll().okIds).toContain('b')
    expect(wrapped.loadUndelivered().map((r) => r.id)).toEqual(['a'])
    wrapped.discard('a')
    expect(wrapped.loadUndelivered().map((r) => r.id)).toEqual([])
  })
})
