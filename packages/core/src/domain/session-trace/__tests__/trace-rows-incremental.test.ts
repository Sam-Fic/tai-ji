/**
 * [W4/F18] Trace 5000 行增量派生单测（frontend-incremental-impl Stage 3，G4/T15 锚）。
 *
 * 被测：packages/core/src/domain/session-trace/trace-rows.ts 的 createTraceRowsDerivation
 * —— 尾部追加（前缀行引用全等 + leafId 未跳跃且非 fallback + sessionEnd 引用未变）时
 * 复用前缀 TraceRow 引用只转换新增行；leafId 跳跃 / 前缀变化 / 整表替换回退全量重算，
 * 输出与 mapSessionTraceRows 全量路径逐字段等价（对拍锁定）。
 *
 * 快路径正确性锚（注释推导，测试覆盖）：buildTraceSessionPath 自固定 leafId 沿 parentId
 * 回溯，追加 entry 不在既有链的祖先路径上 ⇒ boundary（context/shadowed 集合）不变
 * ⇒ 前缀行标志位可复用。
 */
import { describe, expect, it } from 'vitest'
import {
  createTraceRowSummaryCache,
  createTraceRowsDerivation,
  mapSessionTraceRows,
} from '../trace-rows'
import type { ParsedSessionTraceLine } from '../parse-jsonl'
import type { TraceFileEntry } from '../types'
import type { SessionTraceInput } from '../trace-rows'

/** ok 行包装（entry 引用为稳定锚——分区存储 push 语义，行包装每次重建） */
function okLine(lineNumber: number, entry: TraceFileEntry): ParsedSessionTraceLine {
  return { ok: true, lineNumber, entry }
}

/** message entry fixture（可进 context 类型，含 id/parentId 链） */
function msgEntry(id: string, role: string, parentId?: string): TraceFileEntry {
  return { id, type: 'message', timestamp: `t-${id}`, parentId, message: { role, content: `content of ${id}` } } as TraceFileEntry
}

function entryLines(entries: TraceFileEntry[]): ParsedSessionTraceLine[] {
  return entries.map((e, i) => okLine(i + 1, e))
}

describe('createTraceRowsDerivation — 尾部追加前缀引用复用（W4）', () => {
  it('追加 10 条：前 N 条 TraceRow 引用不变，新增行 seq 连续，输出与全量对拍等价', () => {
    const derivation = createTraceRowsDerivation()
    const baseEntries = Array.from({ length: 20 }, (_, i) => msgEntry(`e-${i}`, i % 2 === 0 ? 'user' : 'assistant', i === 0 ? undefined : `e-${i - 1}`))
    const baseLeaf = baseEntries[baseEntries.length - 1]?.id
    const appended = Array.from({ length: 10 }, (_, i) => msgEntry(`n-${i}`, 'assistant', i === 0 ? baseLeaf : `n-${i - 1}`))

    const first = derivation.derive({ lines: entryLines(baseEntries), leafId: baseLeaf })
    const second = derivation.derive({ lines: entryLines([...baseEntries, ...appended]), leafId: appended[appended.length - 1]?.id })

    expect(second.length).toBe(first.length + 10)
    // 前 prevLen 条 TraceRow 引用 100% 复用
    for (let i = 0; i < first.length; i++) {
      expect(second[i]).toBe(first[i])
    }
    // 输出与全量重算逐字段等价
    const full = mapSessionTraceRows({ lines: entryLines([...baseEntries, ...appended]), leafId: appended[appended.length - 1]?.id })
    expect(second).toEqual(full)
    // 新增行 seq 与行序一致（1-based 连续）
    expect(second[full.length - 1]?.seq).toBe(full.length)
  })

  it('多轮连续追加（模拟流式逐条到达）：每轮前缀引用稳定，累计等价全量', () => {
    const derivation = createTraceRowsDerivation()
    const entries: TraceFileEntry[] = [msgEntry('root', 'user')]
    let leaf = 'root'
    let rows = derivation.derive({ lines: entryLines(entries), leafId: leaf })
    for (let i = 1; i <= 30; i++) {
      const prevRows = rows
      const entry = msgEntry(`e-${i}`, i % 2 === 0 ? 'user' : 'assistant', leaf)
      entries.push(entry)
      leaf = `e-${i}`
      rows = derivation.derive({ lines: entryLines(entries), leafId: leaf })
      for (let j = 0; j < prevRows.length; j++) {
        expect(rows[j]).toBe(prevRows[j])
      }
      expect(rows).toEqual(mapSessionTraceRows({ lines: entryLines(entries), leafId: leaf }))
    }
  })

  it('leafId 跳跃（分支切换）→ 回退全量重算：引用更新、内容等价', () => {
    const derivation = createTraceRowsDerivation()
    const a = msgEntry('a', 'user')
    const b = msgEntry('b', 'assistant', 'a')
    const c = msgEntry('c', 'assistant', 'a') // 兄弟分支
    const first = derivation.derive({ lines: entryLines([a, b]), leafId: 'b' })
    const second = derivation.derive({ lines: entryLines([a, b, c]), leafId: 'c' }) // leaf 跳到新分支

    // 前缀行不再复用（leafId 跳跃判据拦截）——引用全换、值等价
    for (let i = 0; i < first.length; i++) {
      expect(second[i]).not.toBe(first[i])
    }
    expect(second).toEqual(mapSessionTraceRows({ lines: entryLines([a, b, c]), leafId: 'c' }))
  })

  it('前缀行引用变化（非严格尾部追加）→ 全量重算，输出等价', () => {
    const derivation = createTraceRowsDerivation()
    const a = msgEntry('a', 'user')
    const b1 = msgEntry('b', 'assistant', 'a')
    const first = derivation.derive({ lines: entryLines([a, b1]), leafId: 'b' })
    // 中间行被替换（引用不同）→ 前缀判据失败 → 全量
    const b2 = { ...b1 }
    const second = derivation.derive({ lines: entryLines([a, b2]), leafId: 'b' })
    expect(second[1]).not.toBe(first[1])
    expect(second).toEqual(mapSessionTraceRows({ lines: entryLines([a, b2]), leafId: 'b' }))
  })

  it('尾段含 compaction（不在 leaf 路径上）：boundary 不受影响，输出仍与全量对拍等价', () => {
    const derivation = createTraceRowsDerivation()
    const a = msgEntry('a', 'user')
    const b = msgEntry('b', 'assistant', 'a')
    const compaction = { id: 'cp', type: 'compaction', timestamp: 't-cp', parentId: 'zz', firstKeptEntryId: 'a', tokensBefore: 100 } as TraceFileEntry
    const first = derivation.derive({ lines: entryLines([a, b]), leafId: 'b' })
    const second = derivation.derive({ lines: entryLines([a, b, compaction]), leafId: 'b' })

    for (let i = 0; i < first.length; i++) {
      expect(second[i]).toBe(first[i]) // 前缀行复用（compaction 不在 path 上，标志位不变）
    }
    expect(second).toEqual(mapSessionTraceRows({ lines: entryLines([a, b, compaction]), leafId: 'b' }))
  })

  it('sessionEnd 引用不变：追加后 sidecar 行重建且 seq 连续；引用变化回退全量', () => {
    const derivation = createTraceRowsDerivation()
    const a = msgEntry('a', 'user')
    const sessionEnd = { type: 'session_end', outcome: 'done', reason: 'finished', timestamp: 't-end' } as const
    const first = derivation.derive({ lines: entryLines([a]), sessionEnd, leafId: 'a' })
    const b = msgEntry('b', 'assistant', 'a')
    const second = derivation.derive({ lines: entryLines([a, b]), sessionEnd, leafId: 'b' })

    expect(second.length).toBe(first.length + 1)
    for (let i = 0; i < first.length - 1; i++) {
      expect(second[i]).toBe(first[i]) // jsonl 前缀复用
    }
    // sidecar 行 seq = lines.length + 1（与全量一致）
    expect(second.at(-1)?.key).toBe('sidecar:session_end')
    expect(second.at(-1)?.seq).toBe(3)
    expect(second).toEqual(mapSessionTraceRows({ lines: entryLines([a, b]), sessionEnd, leafId: 'b' }))

    // sessionEnd 引用变化 → 全量重算
    const sessionEnd2 = { ...sessionEnd }
    const third = derivation.derive({ lines: entryLines([a, b]), sessionEnd: sessionEnd2, leafId: 'b' })
    expect(third).toEqual(mapSessionTraceRows({ lines: entryLines([a, b]), sessionEnd: sessionEnd2, leafId: 'b' }))
  })
})

describe('createTraceRowSummaryCache — 摘要 WeakMap 命中（W4 缓存通道）', () => {
  it('预置缓存条目被消费（headline 取缓存哨兵值），未预置 entry 正常提取', () => {
    const cache = createTraceRowSummaryCache()
    const derivation = createTraceRowsDerivation({ summaryCache: cache })
    const a = msgEntry('a', 'user')
    cache.set(a, { headline: 'SENTINEL-HEADLINE', meta: {} })

    const rows = derivation.derive({ lines: entryLines([a]), leafId: 'a' })
    expect(rows[0]?.headline).toBe('SENTINEL-HEADLINE')

    const b = msgEntry('b', 'assistant', 'a')
    const rows2 = derivation.derive({ lines: entryLines([a, b]), leafId: 'b' })
    // 未命中缓存走正常摘要（assistant headline = model/provider，fixture 未携带 → 空串由 UI 以 kind 标签兜底）
    expect(rows2[1]?.headline).toBe('')
  })
})
