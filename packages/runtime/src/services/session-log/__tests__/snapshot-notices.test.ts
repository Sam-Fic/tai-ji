import { describe, expect, it } from 'vitest'
import type { SessionLogRecord } from '@taiji/shared'
import { selectSnapshotNotices } from '../snapshot-notices.js'

function notice(seq: number, text: string): SessionLogRecord {
  return { seq, epoch: 1, kind: 'notice', key: `n-${seq}`, payload: { sessionId: 's1', text } }
}

describe('snapshot notice 累计字节预算', () => {
  it('逐条累计不超预算；超预算条整条省略且后续合规条仍可进入', () => {
    const records = [notice(1, 'a'), notice(2, 'x'.repeat(200)), notice(3, 'b')]
    const selected = selectSnapshotNotices(records, Buffer.byteLength(JSON.stringify(notice(1, 'a'))) + Buffer.byteLength(JSON.stringify(notice(3, 'b'))))

    expect(selected.notices.map((r) => r.seq)).toEqual([1, 3])
    expect(selected.droppedCount).toBe(1)
    expect(selected.droppedBytes).toBe(Buffer.byteLength(JSON.stringify(records[1])))
    expect(selected.budgetBytes).toBeGreaterThan(0)
  })

  it('单条超预算 → 空快照段 + 非零诊断，不截断正文', () => {
    const selected = selectSnapshotNotices([notice(1, 'x'.repeat(200))], 10)
    expect(selected.notices).toEqual([])
    expect(selected).toMatchObject({ droppedCount: 1, budgetBytes: 10 })
    expect(selected.droppedBytes).toBeGreaterThan(200)
  })

  it('无 notice / 全部合规 → 零损失诊断', () => {
    expect(selectSnapshotNotices([], 10)).toEqual({ notices: [], droppedCount: 0, droppedBytes: 0, budgetBytes: 10 })
    expect(selectSnapshotNotices([notice(1, 'ok')], 10_000)).toMatchObject({ droppedCount: 0, droppedBytes: 0 })
  })
})
