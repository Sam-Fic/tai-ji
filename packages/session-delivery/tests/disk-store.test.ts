/**
 * 磁盘投递记录（子代理 chat 承诺域写侧 + 旧目录只读兼容）收敛版行为用例：
 * 行族读写折叠（record/settled/ack/discard/ok/meta）/ countUnsettledRecords 口径 /
 * legacyFile 前置层 / 损坏行容错 / assessCorruptLines 只读评估 / 读失败分型。
 */
import { describe, expect, it, vi } from 'vitest'
import {
  DELIVERY_RECORDS_DIRNAME,
  DiskStoreReadError,
  assessCorruptLines,
  countUnsettledRecords,
  createDiskDeliveryStore,
  deliveryRecordFileId,
  deliveryRecordsFileName,
  outboxLineShapeError,
  type DiskStoreFs,
} from '../src/disk-store.js'

/** 内存 fs 替身（DiskStoreFs 窄面）。 */
function makeMemFs(): DiskStoreFs & { files: Map<string, string> } {
  const files = new Map<string, string>()
  return {
    files,
    existsSync(path) { return files.has(path) },
    mkdirSync() {},
    readFileSync(path) {
      const v = files.get(path)
      if (v === undefined) throw new Error(`ENOENT: ${path}`)
      return v
    },
    appendFileSync(path, data) {
      files.set(path, (files.get(path) ?? '') + data)
    },
  }
}

const DIR = `/tmp/test/${DELIVERY_RECORDS_DIRNAME}`
const FILE = `${DIR}/s1.jsonl`

function textRecord(id: string, content = `c-${id}`) {
  return {
    id,
    lane: 'queued' as const,
    payload: { kind: 'text' as const, content },
    intent: 'interrupt-at-turn-boundary' as const,
    recordedAt: 1,
  }
}

describe('磁盘布局契约（跨进程单源）', () => {
  it('目录段与文件名转义安全且不碰撞', () => {
    expect(DELIVERY_RECORDS_DIRNAME).toBe('delivery-records')
    expect(deliveryRecordsFileName('s1')).toBe('s1.jsonl')
    // 虚拟 id 冒号与斜杠转义后文件名安全且不同 id 不碰撞（碰撞 = 跨域误吞）
    expect(deliveryRecordsFileName('btw:abc')).not.toBe(deliveryRecordsFileName('btwabc'))
    expect(deliveryRecordsFileName('a/b')).not.toBe(deliveryRecordsFileName('ab'))
    expect(deliveryRecordFileId('a b')).toMatch(/^a~[0-9a-f]+b$/)
  })
})

describe('行族读写折叠', () => {
  it('persist 写 record 行；ack 写 settled 行；loadUndelivered 差集', () => {
    const fs = makeMemFs()
    const store = createDiskDeliveryStore({ fs, dir: DIR, file: FILE })

    store.persist(textRecord('r1'))
    store.persist(textRecord('r2'))
    store.ack('r1')

    expect(store.loadUndelivered().map((r) => r.id)).toEqual(['r2'])
    expect(store.loadAll().records.map((r) => r.id)).toEqual(['r1', 'r2'])
    expect(store.hasTerminal('r1')).toBe(true)
    expect(store.hasTerminal('r2')).toBe(false)
    // settled 行落盘（JSONL 形状）
    const raw = fs.files.get(FILE) ?? ''
    expect(raw).toContain('"t":"record"')
    expect(raw).toContain('"t":"settled"')
  })

  it('同 id 先 discard 后 record = 记录复活（新承诺覆盖弃置，读兼容）', () => {
    const fs = makeMemFs()
    fs.files.set(FILE, [
      JSON.stringify({ t: 'record', r: textRecord('x1') }),
      JSON.stringify({ t: 'discard', id: 'x1', at: 2 }),
      JSON.stringify({ t: 'record', r: textRecord('x1', 'reborn') }),
    ].join('\n'))
    const store = createDiskDeliveryStore({ fs, dir: DIR, file: FILE })

    expect(store.loadAll().records.map((r) => (r.payload as { content: string }).content)).toEqual(['reborn'])
    expect(store.loadUndelivered().map((r) => r.id)).toEqual(['x1'])
  })

  it('同 id 先 settled 后 record = 判重保持（宁可误吞不误重投）', () => {
    const fs = makeMemFs()
    fs.files.set(FILE, [
      JSON.stringify({ t: 'settled', id: 'x2', at: 2 }),
      JSON.stringify({ t: 'record', r: textRecord('x2') }),
    ].join('\n'))
    const store = createDiskDeliveryStore({ fs, dir: DIR, file: FILE })

    expect(store.hasTerminal('x2')).toBe(true)
    expect(store.loadUndelivered()).toEqual([])
  })

  it('旧 ack 行与新 settled 行同义折叠；ok 行折叠进 okIds 不删子代理', () => {
    const fs = makeMemFs()
    fs.files.set(FILE, [
      JSON.stringify({ t: 'ack', id: 'old1', at: 1 }),
      JSON.stringify({ t: 'record', r: textRecord('old1') }),
      JSON.stringify({ t: 'record', r: textRecord('old2') }),
      JSON.stringify({ t: 'ok', id: 'old2', at: 2 }),
    ].join('\n'))
    const store = createDiskDeliveryStore({ fs, dir: DIR, file: FILE })

    expect(store.hasTerminal('old1')).toBe(true)
    expect(store.loadAll().okIds).toEqual(['old2'])
    expect(store.loadAll().records).toHaveLength(2) // ok 折叠不删子代理
  })

  it('旧 meta 行并入记录 meta（无记录在册时丢弃，读兼容零写点）', () => {
    const fs = makeMemFs()
    fs.files.set(FILE, [
      JSON.stringify({ t: 'record', r: textRecord('m1') }),
      JSON.stringify({ t: 'meta', id: 'm1', segments: [{ t: 'image' }] }),
      JSON.stringify({ t: 'meta', id: 'ghost', segments: [] }),
    ].join('\n'))
    const store = createDiskDeliveryStore({ fs, dir: DIR, file: FILE })

    const rec = store.loadAll().records.find((r) => r.id === 'm1')
    expect((rec?.meta as { segments?: unknown[] } | undefined)?.segments).toEqual([{ t: 'image' }])
    expect(store.loadAll().records.some((r) => r.id === 'ghost')).toBe(false)
  })

  it('损坏行跳过计数（半行容错：最坏多投一次），corruptLines 经 loadAll 暴露', () => {
    const fs = makeMemFs()
    fs.files.set(FILE, [
      JSON.stringify({ t: 'record', r: textRecord('ok1') }),
      '{"t":"record","r":{"id":"hal",', // 掉电半行
      JSON.stringify({ t: 'settled' }), // 形状门：缺 id
    ].join('\n'))
    const store = createDiskDeliveryStore({ fs, dir: DIR, file: FILE })

    expect(store.loadAll().corruptLines).toBe(2)
    expect(store.loadAll().records.map((r) => r.id)).toEqual(['ok1'])
  })

  it('legacyFile 前置层：旧行先折叠、当前文件后写覆盖（同 id 以当前文件为准），旧文件零改写', () => {
    const fs = makeMemFs()
    const legacy = `${DIR}/../delivery-outbox/s1.jsonl`
    fs.files.set(legacy, [
      JSON.stringify({ t: 'record', r: textRecord('L1', 'old-text') }),
      JSON.stringify({ t: 'record', r: textRecord('L2') }),
    ].join('\n'))
    const before = fs.files.get(legacy)
    const store = createDiskDeliveryStore({ fs, dir: DIR, file: FILE, legacyFile: legacy })

    store.persist(textRecord('L1', 'new-text'))
    expect(store.loadAll().records.find((r) => r.id === 'L1')?.payload).toEqual({ kind: 'text', content: 'new-text' })
    expect(store.loadAll().records.some((r) => r.id === 'L2')).toBe(true)
    expect(fs.files.get(legacy)).toBe(before) // 只读前置层
    expect(fs.files.get(FILE)).toContain('new-text') // 写入恒落当前文件
  })
})

describe('countUnsettledRecords（close 回执 pending:N 口径）', () => {
  it('口径 = 子代理 −（耐久终局 ∪ ok）', () => {
    const all = {
      records: [textRecord('a'), textRecord('b'), textRecord('c'), textRecord('d')],
      okIds: ['b'],
    }
    expect(countUnsettledRecords(all, ['c'])).toBe(2) // a（未结）+ d（未结）
    expect(countUnsettledRecords({ records: [], okIds: [] }, [])).toBe(0)
  })
})

describe('assessCorruptLines（只读评估，零写副作用）', () => {
  it('无损坏行返回 undefined；坏行内嵌候选已在册时 uncovered 为 0（历史隔离焊接覆盖）', () => {
    const fs = makeMemFs()
    expect(assessCorruptLines(fs, FILE)).toBeUndefined() // 文件不存在

    const rowA1 = JSON.stringify({ t: 'record', r: textRecord('a1') })
    const rowA2 = JSON.stringify({ t: 'record', r: textRecord('a2') })
    // 真实焊接形态：前半行缺终止符 + 后续完整行同物理行（候选 a1 已在册 → 覆盖）
    const badLine = rowA2.slice(0, -1) + rowA1
    fs.files.set(FILE, [rowA1, badLine].join('\n'))
    const info = assessCorruptLines(fs, FILE)
    expect(info).toEqual({ corruptLines: 1, uncoveredLines: 0 })
  })

  it('坏行候选未覆盖时 uncovered 为 1（折叠视图可能永久漏计）', () => {
    const fs = makeMemFs()
    fs.files.set(FILE, [
      '{"t":"record","r":{"id":"ghost","payload":{"kind":"text","content":"y"},',
    ].join('\n'))
    const info = assessCorruptLines(fs, FILE)
    expect(info).toEqual({ corruptLines: 1, uncoveredLines: 1 })
    // 零写副作用：文件原样
    expect(fs.files.get(FILE)).not.toContain('\n}\n')
  })
})

describe('读失败分型（DiskStoreReadError）', () => {
  it('文件存在但不可读：上抛分型错误，不折叠空态', () => {
    const failing: DiskStoreFs = {
      existsSync: () => true,
      mkdirSync() {},
      readFileSync: () => { throw new Error('EACCES') },
      appendFileSync() {},
    }
    const store = createDiskDeliveryStore({ fs: failing, dir: DIR, file: FILE })
    expect(() => store.loadAll()).toThrow(DiskStoreReadError)
    expect(() => store.persist(textRecord('x'))).toThrow(DiskStoreReadError)
  })

  it('行形校验双口单源：折叠层计数与评估共用 outboxLineShapeError', () => {
    expect(outboxLineShapeError({ t: 'record', r: textRecord('x') })).toBeUndefined()
    expect(outboxLineShapeError({ t: 'settled', id: 'x', at: 1 })).toBeUndefined()
    expect(outboxLineShapeError({ t: 'record' })).toContain('missing r')
    expect(outboxLineShapeError({ t: 'settled' })).toContain('missing id')
    expect(outboxLineShapeError('not-an-object')).toBe('line is not an object')
    expect(outboxLineShapeError({ t: 'future-type', id: 'x' })).toBeUndefined() // 词表外前向兼容
  })
})

describe('写失败 fail-visible', () => {
  it('appendFileSync 抛错原样上抛（persist 抛错 = 承诺未落，内核拒收契约的载体）', () => {
    const failing: DiskStoreFs = {
      existsSync: () => false,
      mkdirSync() {},
      readFileSync: () => { throw new Error('ENOENT') },
      appendFileSync: () => { throw new Error('ENOSPC') },
    }
    const warn = vi.fn()
    const store = createDiskDeliveryStore({ fs: failing, dir: DIR, file: FILE, log: warn })
    expect(() => store.persist(textRecord('x'))).toThrow('ENOSPC')
  })
})
