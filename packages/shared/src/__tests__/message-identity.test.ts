/**
 * message-identity 契约单测（marker 单形态 + legacy 只读兼容）。
 *
 * 覆盖：markerLiteral / appendMessageMarker 构造形态（空格分隔、空文本仍产出）、
 * extractMessageId 三态（新裸 uuid 形态 / legacy `u-<uuid>` 只读兼容 / i 旗标容忍历史
 * 大写 hex → 归一小写 / 无标记 null）、stripMarkers 全形态剥除（新形态 / legacy / 旧
 * `m-` 收养 / 残缺历史形态；紧邻单分隔符剥、用户原文空白保留）、isMessageId wire 层
 * fail-closed（裸 uuid 过 / `u-` 前缀不过 / 大写 hex 不过 / 非字符串不过）。
 *
 * 运行：cd packages/shared && npx vitest run src/__tests__/message-identity.test.ts
 */
import { describe, expect, it } from 'vitest'
import {
  MESSAGE_ID_UUID_RE,
  MESSAGE_ID_UUID_SEGMENT,
  MESSAGE_MARKER_PREFIX,
  MESSAGE_MARKER_SEPARATOR,
  MESSAGE_MARKER_SUFFIX,
  appendMessageMarker,
  extractMessageId,
  isMessageId,
  markerLiteral,
  stripMarkers,
} from '../message-identity.js'

const UUID = '0f2f5f24-b4d2-4c6e-9a51-3f8ff0e5c7a1'
const UPPER = '0F2F5F24-B4D2-4C6E-9A51-3F8FF0E5C7A1'

describe('形态常量与 uuid 锚', () => {
  it('标记前后缀与分隔符形态锁定（窄镜像共用契约）', () => {
    expect(MESSAGE_MARKER_PREFIX).toBe('<!--taiji:msg:')
    expect(MESSAGE_MARKER_SUFFIX).toBe('-->')
    expect(MESSAGE_MARKER_SEPARATOR).toBe(' ')
    expect(MESSAGE_ID_UUID_SEGMENT).toBe(
      '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}',
    )
    expect(MESSAGE_ID_UUID_RE.test(UUID)).toBe(true)
  })
})

describe('markerLiteral / appendMessageMarker', () => {
  it('markerLiteral = 前缀 + id + 后缀（唯一构造点形态）', () => {
    expect(markerLiteral(UUID)).toBe(`<!--taiji:msg:${UUID}-->`)
  })

  it('appendMessageMarker 空格分隔追加；空文本仍产出带标记文本', () => {
    expect(appendMessageMarker('hello', UUID)).toBe(`hello <!--taiji:msg:${UUID}-->`)
    expect(appendMessageMarker('', UUID)).toBe(` <!--taiji:msg:${UUID}-->`)
  })
})

describe('extractMessageId', () => {
  it('新单形态（裸 uuid）提取', () => {
    expect(extractMessageId(`hello <!--taiji:msg:${UUID}-->`)).toBe(UUID)
  })

  it('legacy `u-<uuid>` 前缀形态只读兼容（剥前缀归一裸 uuid）', () => {
    expect(extractMessageId(`<!--taiji:msg:u-${UUID}-->`)).toBe(UUID)
  })

  it('i 旗标容忍历史大写 hex，提取结果归一小写', () => {
    expect(extractMessageId(`x <!--taiji:msg:${UPPER}-->`)).toBe(UUID.toLowerCase())
  })

  it('无标记 / 非标记文本返回 null', () => {
    expect(extractMessageId('no marker here')).toBeNull()
    expect(extractMessageId('')).toBeNull()
  })
})

describe('stripMarkers', () => {
  it('剥新形态与紧邻单分隔符；用户原文尾随空白保留（不 trimEnd）', () => {
    expect(stripMarkers(`hello <!--taiji:msg:${UUID}-->`)).toBe('hello')
    expect(stripMarkers(`hello <!--taiji:msg:${UUID}-->  `)).toBe('hello  ')
    expect(stripMarkers(`a <!--taiji:msg:${UUID}-->\nb <!--taiji:msg:${UUID}-->`)).toBe('a\nb')
  })

  it('legacy `u-` / 旧 `m-` 收养 / 残缺历史形态都剥（宽松标记体）', () => {
    expect(stripMarkers(`<!--taiji:msg:u-${UUID}-->`)).toBe('')
    expect(stripMarkers(`x <!--taiji:msg:m-abc123-->`)).toBe('x')
    expect(stripMarkers('y <!--taiji:msg:broken-->')).toBe('y')
  })
})

describe('isMessageId（wire 层 fail-closed）', () => {
  it('裸小写 uuid 通过；`u-` 前缀 / 大写 hex / 非字符串不通过', () => {
    expect(isMessageId(UUID)).toBe(true)
    expect(isMessageId(`u-${UUID}`)).toBe(false)
    expect(isMessageId(UPPER)).toBe(false)
    expect(isMessageId(null)).toBe(false)
    expect(isMessageId(42)).toBe(false)
    expect(isMessageId('')).toBe(false)
  })
})

// ======== 来源：message-metadata.test.ts（2026-12 并簇，test-growth 文件数棘轮恢复动作）========
// segmentsEntryMessageId 身份解析（读侧单点：先 messageId 后旧键只读回落）。同目录零 mock
// 同域并簇：两文件同属 message 身份/标记契约（marker 形态 + entry 身份解析）。
// 重名顶层常量处置：本节 UUID 改名 SEGMENTS_UUID（与上方形态常量节的 UUID 值不同，禁共享）。

import { segmentsEntryMessageId, type SegmentsMetadataEntry } from '../message-metadata.js'

const SEGMENTS_UUID = '3c9f1a02-8b44-4d1e-a6f0-52c7e8b9d301'

function segmentsEntry(overrides: Partial<SegmentsMetadataEntry>): SegmentsMetadataEntry {
  return { segments: [], timestamp: 0, ...overrides }
}

describe('segmentsEntryMessageId', () => {
  it('messageId 优先（写入只写本键的新形态）', () => {
    expect(
      segmentsEntryMessageId(
        segmentsEntry({ messageId: SEGMENTS_UUID, deferEntryId: 'legacy-defer', clientUuid: 'u-legacy' }),
      ),
    ).toBe(SEGMENTS_UUID)
  })

  it('messageId 缺席 → deferEntryId 直通（裸 uuid）', () => {
    expect(segmentsEntryMessageId(segmentsEntry({ deferEntryId: SEGMENTS_UUID, clientUuid: 'u-old' }))).toBe(SEGMENTS_UUID)
  })

  it('两键皆缺 → clientUuid `u-` 前缀剥壳归一裸 uuid 空间', () => {
    expect(segmentsEntryMessageId(segmentsEntry({ clientUuid: `u-${SEGMENTS_UUID}` }))).toBe(SEGMENTS_UUID)
  })

  it('clientUuid 无 `u-` 前缀原样返回（不伪造剥壳）', () => {
    expect(segmentsEntryMessageId(segmentsEntry({ clientUuid: 'raw-id' }))).toBe('raw-id')
  })

  it('三键皆缺 → null（无身份可解析）', () => {
    expect(segmentsEntryMessageId(segmentsEntry({}))).toBeNull()
  })
})
