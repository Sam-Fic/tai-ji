/**
 * segmentsEntryMessageId 身份解析单测（读侧单点：先 messageId 后旧键只读回落）。
 *
 * 覆盖五分支：messageId 优先 / deferEntryId 直通 / clientUuid `u-` 前缀剥壳归一 /
 * clientUuid 无前缀原样 / 三键皆缺 → null。
 *
 * 运行：cd packages/shared && npx vitest run src/__tests__/message-metadata.test.ts
 */
import { describe, expect, it } from 'vitest'
import { segmentsEntryMessageId, type SegmentsMetadataEntry } from '../message-metadata.js'

const UUID = '3c9f1a02-8b44-4d1e-a6f0-52c7e8b9d301'

function entry(overrides: Partial<SegmentsMetadataEntry>): SegmentsMetadataEntry {
  return { segments: [], timestamp: 0, ...overrides }
}

describe('segmentsEntryMessageId', () => {
  it('messageId 优先（写入只写本键的新形态）', () => {
    expect(
      segmentsEntryMessageId(
        entry({ messageId: UUID, deferEntryId: 'legacy-defer', clientUuid: 'u-legacy' }),
      ),
    ).toBe(UUID)
  })

  it('messageId 缺席 → deferEntryId 直通（裸 uuid）', () => {
    expect(segmentsEntryMessageId(entry({ deferEntryId: UUID, clientUuid: 'u-old' }))).toBe(UUID)
  })

  it('两键皆缺 → clientUuid `u-` 前缀剥壳归一裸 uuid 空间', () => {
    expect(segmentsEntryMessageId(entry({ clientUuid: `u-${UUID}` }))).toBe(UUID)
  })

  it('clientUuid 无 `u-` 前缀原样返回（不伪造剥壳）', () => {
    expect(segmentsEntryMessageId(entry({ clientUuid: 'raw-id' }))).toBe('raw-id')
  })

  it('三键皆缺 → null（无身份可解析）', () => {
    expect(segmentsEntryMessageId(entry({}))).toBeNull()
  })
})
