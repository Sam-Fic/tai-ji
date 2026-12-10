/**
 * corruptLines 隔离单测（D4 v2；C02-1/C05-1/C05-2 升格回归）——隔离逻辑单源
 * corrupt-quarantine.ts 的行为锁，fs 全程内存替身（DiskStoreFs 注入点），不触真实磁盘。
 *
 * 覆盖：
 * - 形状门复用：坏 JSON / 半行 / 已知行型形状不符归档 `<file>.corrupt`（追加语义 +
 *   同文本去重）；词表外未知行型前向兼容不归档不计损；
 * - 尾部半行终结：无终止符尾行补写 `\n`（防下次 append 焊接，1b）；空尾行不补；
 * - 焊接行续接提取：坏行尾部的完控行追加回主文件参与折叠（C02-3b）；同 id 合法行
 *   已在册 / 后序终局行在册时守卫跳过（不重复提取、不翻转折叠序）；
 * - withCorruptLineQuarantine：无元数据 store 零行为变化；首个方法消费前完成隔离；
 *   隔离执行失败（读失败）不阻断装配；quarantine info 查询面。
 * - disk-store 侧联动：markOk 写失败不上抛（可丢索引）；形状门后 record 形状不符行
 *   不再产出幽灵记录/幽灵终局。
 */
import { describe, it, expect } from 'vitest'
import { createDiskDeliveryStore, outboxLineShapeError, type DiskStoreFs } from '../src/disk-store.js'
import {
  assessCorruptLines,
  corruptQuarantineInfoOf,
  corruptQuarantineTargetOf,
  quarantineCorruptLines,
  withCorruptLineQuarantine,
} from '../src/corrupt-quarantine.js'
import type { DeliveryStoreRecord } from '../src/types.js'

/** 内存 fs 替身（与 disk-store.test.ts 同款；append 为纯拼接）。 */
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

function recordLineRaw(id: string, content = `content-${id}`): string {
  return `${JSON.stringify({ t: 'record', r: { id, lane: 'direct', intent: 'after-run', recordedAt: 1, payload: { kind: 'text', content } } })}\n`
}

function recordOf(id: string): DeliveryStoreRecord {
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
    fs.files.set(FILE, `${recordLineRaw('a')}not-json\n${recordLineRaw('b')}`)
    expect(quarantineCorruptLines(fs, FILE, () => {})).toBe(1)
    expect(fs.files.get(`${FILE}.corrupt`)).toBe('not-json\n')
    expect(fs.files.get(FILE)).toContain(recordLineRaw('a'))
  })

  it('同文本重复发现不重复归档（重启重复发现去重）', () => {
    const fs = memFs()
    fs.files.set(FILE, `${recordLineRaw('a')}not-json\n`)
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
    fs.files.set(FILE, `${recordLineRaw('a')}${JSON.stringify({ t: 'record', r: { id: 'half' } }).slice(0, 20)}`)
    expect(quarantineCorruptLines(fs, FILE, () => {})).toBe(1)
    expect(fs.files.get(FILE)?.endsWith('\n')).toBe(true)
    // 空白尾行（末次换行后仅空白）：无焊接面，不补不归档
    const fs2 = memFs()
    fs2.files.set(FILE, `${recordLineRaw('a')}  `)
    expect(quarantineCorruptLines(fs2, FILE, () => {})).toBe(0)
    expect(fs2.files.get(FILE)?.endsWith('  ')).toBe(true)
  })

  it('焊接行续接提取：坏行尾部完控行追加回主文件（C02-3b 掉电焊接形态）', () => {
    const fs = memFs()
    const salvaged = JSON.stringify({ t: 'record', r: { id: 'b', lane: 'direct', intent: 'after-run', recordedAt: 2, payload: { kind: 'text', content: 'b' } } })
    fs.files.set(FILE, `${recordLineRaw('a')}${JSON.stringify({ t: 'record', r: { id: 'half' } }).slice(0, 24)}${salvaged}\n`)
    expect(quarantineCorruptLines(fs, FILE, () => {})).toBe(1)
    const side = (fs.files.get(`${FILE}.corrupt`) ?? '').trim()
    expect(side.length).toBeLessThan(JSON.parse(JSON.stringify(side)).length + 200) // 前缀片段（非整行）
    expect(side).not.toContain('"b"') // 提取行不整行入档（只有前缀碎片入档）
    expect(fs.files.get(FILE)?.endsWith(`${salvaged}\n`)).toBe(true)
  })

  it('同 id 合法行已在文件其他位置 → 不重复提取（重启幂等）', () => {
    const fs = memFs()
    const salvaged = JSON.stringify({ t: 'record', r: { id: 'b', lane: 'direct', intent: 'after-run', recordedAt: 2, payload: { kind: 'text', content: 'b' } } })
    fs.files.set(FILE, `${recordLineRaw('a')}${JSON.stringify({ t: 'record', r: { id: 'half' } }).slice(0, 24)}${salvaged}\n`)
    quarantineCorruptLines(fs, FILE, () => {})
    const afterFirst = fs.files.get(FILE)
    quarantineCorruptLines(fs, FILE, () => {})
    expect(fs.files.get(FILE)).toBe(afterFirst)
  })

  it('本行之后存在同 id 终局/弃置行 → 不提取（防 append 翻转折叠序复活已撤销承诺）', () => {
    const fs = memFs()
    const salvaged = JSON.stringify({ t: 'record', r: { id: 'b', lane: 'direct', intent: 'after-run', recordedAt: 2, payload: { kind: 'text', content: 'b' } } })
    const discard = JSON.stringify({ t: 'discard', id: 'b', at: 3 })
    fs.files.set(FILE, `${recordLineRaw('a')}${JSON.stringify({ t: 'record', r: { id: 'half' } }).slice(0, 24)}${salvaged}\n${discard}\n`)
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
    fs.files.set(FILE, `${recordLineRaw('a')}not-json\n`)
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
    fs.files.set(FILE, `${recordLineRaw('a')}{"t":"record","r":{}}\n{"t":"settled","at":1}\n`)
    const store = createDiskDeliveryStore({ fs, dir: DIR, file: FILE, log: () => {} })
    const all = store.loadAll()
    expect(all.corruptLines).toBe(2)
    expect(all.records.map((r) => r.id)).toEqual(['a'])
    expect(store.hasTerminal(undefined)).toBe(false)
  })

  it('markOk 写失败不上抛（可丢加速索引），内存索引照常折叠', () => {
    const fs = memFs()
    fs.files.set(FILE, recordLineRaw('a'))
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
    expect(outboxLineShapeError(JSON.parse(recordLineRaw('a')))).toBeUndefined()
  })
})

// ─── [DG-3] 只读损坏评估 + 焊接候选行型守卫（增量覆盖批）────────────────────

describe('assessCorruptLines — [DG-3] 只读损坏评估（计数读点专用，零写副作用）', () => {
  it('文件不存在 → undefined（合法空态）', () => {
    expect(assessCorruptLines(memFs(), FILE)).toBeUndefined()
  })

  it('全合法行 → undefined（corruptLines=0 不产评估结果）', () => {
    const fs = memFs()
    fs.files.set(FILE, `${recordLineRaw('a')}${recordLineRaw('b')}`)
    expect(assessCorruptLines(fs, FILE)).toBeUndefined()
  })

  it('坏行焊接候选不在册 → corruptLines:1 + uncoveredLines:1（折叠视图可能漏计）', () => {
    const fs = memFs()
    const salvaged = JSON.stringify({ t: 'record', r: { id: 'b', lane: 'direct', intent: 'after-run', recordedAt: 2, payload: { kind: 'text', content: 'b' } } })
    fs.files.set(FILE, `${recordLineRaw('a')}${JSON.stringify({ t: 'record', r: { id: 'half' } }).slice(0, 24)}${salvaged}\n`)
    expect(assessCorruptLines(fs, FILE)).toEqual({ corruptLines: 1, uncoveredLines: 1 })
  })

  it('焊接提取已落盘（候选已在册）→ uncoveredLines: 0（折叠视图完整）', () => {
    const fs = memFs()
    const salvaged = JSON.stringify({ t: 'record', r: { id: 'b', lane: 'direct', intent: 'after-run', recordedAt: 2, payload: { kind: 'text', content: 'b' } } })
    fs.files.set(FILE, `${recordLineRaw('a')}${JSON.stringify({ t: 'record', r: { id: 'half' } }).slice(0, 24)}${salvaged}\n`)
    quarantineCorruptLines(fs, FILE, () => {})
    expect(assessCorruptLines(fs, FILE)).toEqual({ corruptLines: 1, uncoveredLines: 0 })
  })

  it('完全残行（无可解析候选）→ uncovered（内容不可知，可能吞有 record 行）', () => {
    const fs = memFs()
    fs.files.set(FILE, `${recordLineRaw('a')}{"t":"rec\n`)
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
    fs.files.set(FILE, `${recordLineRaw('a')}y{"t":"bad${salvaged}\n`)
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
    fs.files.set(FILE, `${recordLineRaw('a')}${corruptLineWith(discardRow)}`)
    expect(quarantineCorruptLines(fs, FILE, () => {})).toBe(1)
    expect(fs.files.get(FILE)?.endsWith(`${discardRow}\n`)).toBe(true)
  })

  it('焊接 ok 行候选 → 提取（ok 行型守卫分支）', () => {
    const fs = memFs()
    const okRow = JSON.stringify({ t: 'ok', id: 'b', at: 5 })
    fs.files.set(FILE, `${recordLineRaw('a')}${corruptLineWith(okRow)}`)
    expect(quarantineCorruptLines(fs, FILE, () => {})).toBe(1)
    expect(fs.files.get(FILE)?.endsWith(`${okRow}\n`)).toBe(true)
  })

  it('焊接 meta 行候选（other 行型守卫分支）→ 提取', () => {
    const fs = memFs()
    const metaRow = JSON.stringify({ t: 'meta', id: 'a', segments: [1] })
    fs.files.set(FILE, `${recordLineRaw('a')}${corruptLineWith(metaRow)}`)
    expect(quarantineCorruptLines(fs, FILE, () => {})).toBe(1)
    expect(fs.files.get(FILE)?.endsWith(`${metaRow}\n`)).toBe(true)
  })

  it('段解析失败（JSON 半截段）跳过、后续合法段照常提取', () => {
    const fs = memFs()
    const okRow = JSON.stringify({ t: 'ok', id: 'b', at: 5 })
    fs.files.set(FILE, `${recordLineRaw('a')}x{"t":"bad${okRow}\n`)
    expect(quarantineCorruptLines(fs, FILE, () => {})).toBe(1)
    expect(fs.files.get(FILE)?.endsWith(`${okRow}\n`)).toBe(true)
  })

  it('段形状不符（JSON 合法但缺 id）跳过不提取', () => {
    const fs = memFs()
    const okRow = JSON.stringify({ t: 'ok', id: 'b', at: 5 })
    const badShape = JSON.stringify({ t: 'settled' }) // 已知行型缺 id → 形状门拒
    fs.files.set(FILE, `${recordLineRaw('a')}x${badShape}${okRow}\n`)
    expect(quarantineCorruptLines(fs, FILE, () => {})).toBe(1)
    expect(fs.files.get(FILE)?.endsWith(`${okRow}\n`)).toBe(true)
  })

  it('词表外未知行型段不算候选不提取（无判重语义，前向兼容）', () => {
    const fs = memFs()
    const okRow = JSON.stringify({ t: 'ok', id: 'b', at: 5 })
    const future = JSON.stringify({ t: 'future-kind' }) // 无 id 且词表外
    fs.files.set(FILE, `${recordLineRaw('a')}x${future}${okRow}\n`)
    expect(quarantineCorruptLines(fs, FILE, () => {})).toBe(1)
    expect(fs.files.get(FILE)?.endsWith(`${okRow}\n`)).toBe(true)
  })
})

describe('withCorruptLineQuarantine — 包装方法全族透传（隔离后各方法委派）', () => {
  it('persist/attachSegments/ack/hasTerminal/loadUndelivered/loadTerminalIds/markOk/loadAll 全族委派', () => {
    const fs = memFs()
    fs.files.set(FILE, recordLineRaw('a'))
    const raw = createDiskDeliveryStore({ fs, dir: DIR, file: FILE, log: () => {} })
    const wrapped = withCorruptLineQuarantine(raw, () => {})
    wrapped.persist(recordOf('b'))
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
