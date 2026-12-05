import { describe, it, expect } from 'vitest'
import {
  parseCompactionPersistSignal,
  parseSmartContextNoticeDetails,
  SMART_CONTEXT_NOTICE_CUSTOM_TYPE,
  COMPACTION_ENTRY_APPENDED_SOURCE,
} from '../../index'

// ── 落盘信号解析（runtime 分诊判据：customType 先行判定，本函数只裁 details）────────────

describe('parseCompactionPersistSignal', () => {
  it('命中：source 为落盘信号词，compactionId 为串 → 原样带出', () => {
    expect(parseCompactionPersistSignal({ source: COMPACTION_ENTRY_APPENDED_SOURCE, compactionId: 'c-1' })).toEqual({
      compactionId: 'c-1',
      tokensAfter: undefined,
    })
  })

  it('命中但 compactionId 缺失/非串 → undefined（消费方走尾部兜底取最近 compaction entry）', () => {
    expect(parseCompactionPersistSignal({ source: COMPACTION_ENTRY_APPENDED_SOURCE })).toEqual({ compactionId: undefined })
    expect(parseCompactionPersistSignal({ source: COMPACTION_ENTRY_APPENDED_SOURCE, compactionId: 7 })).toEqual({
      compactionId: undefined,
    })
  })

  it('tokensAfter 有限数 → 原样带出；缺失/非数/NaN/Infinity → undefined（runtime 维持占位帧语义，不猜）', () => {
    expect(
      parseCompactionPersistSignal({ source: COMPACTION_ENTRY_APPENDED_SOURCE, compactionId: 'c-1', tokensAfter: 100_200 }),
    ).toEqual({ compactionId: 'c-1', tokensAfter: 100_200 })
    expect(parseCompactionPersistSignal({ source: COMPACTION_ENTRY_APPENDED_SOURCE, tokensAfter: 'x' })).toEqual({
      compactionId: undefined,
      tokensAfter: undefined,
    })
    expect(parseCompactionPersistSignal({ source: COMPACTION_ENTRY_APPENDED_SOURCE, tokensAfter: Number.NaN })).toEqual({
      compactionId: undefined,
      tokensAfter: undefined,
    })
    expect(parseCompactionPersistSignal({ source: COMPACTION_ENTRY_APPENDED_SOURCE, tokensAfter: Infinity })).toEqual({
      compactionId: undefined,
      tokensAfter: undefined,
    })
  })

  it('非目标信号：source 不符 → null', () => {
    expect(parseCompactionPersistSignal({ source: 'other', compactionId: 'c-1' })).toBeNull()
  })

  it('非对象形态（null / 数组 / 原始值）→ null', () => {
    expect(parseCompactionPersistSignal(null)).toBeNull()
    expect(parseCompactionPersistSignal([])).toBeNull()
    expect(parseCompactionPersistSignal('x')).toBeNull()
  })
})

// ── 用户可见行载荷解析（写侧扩展 / 读侧 ui 共用的防御性收窄）────────────────────────

describe('parseSmartContextNoticeDetails', () => {
  it('完整载荷：全部字段原样通过', () => {
    const parsed = parseSmartContextNoticeDetails({
      source: 'threshold-reminder',
      tokens: 613_500,
      contextWindow: 1_000_000,
      percent: 61.4,
      crossedTiers: [500_000, 600_000],
      crossedTierOrdinals: [1, 2],
      tierCount: 3,
      firedAt: 1_700_000_000_000,
      advice: '达成阶段边界后压缩',
      circuitBreakerOpen: false,
    })
    expect(parsed).toEqual({
      source: 'threshold-reminder',
      tokens: 613_500,
      contextWindow: 1_000_000,
      percent: 61.4,
      crossedTiers: [500_000, 600_000],
      crossedTierOrdinals: [1, 2],
      tierCount: 3,
      firedAt: 1_700_000_000_000,
      advice: '达成阶段边界后压缩',
      circuitBreakerOpen: false,
    })
  })

  it('source 缺失或非串 → null（消费方走普通文本兜底，不静默丢消息）', () => {
    expect(parseSmartContextNoticeDetails({ tokens: 1 })).toBeNull()
    expect(parseSmartContextNoticeDetails({ source: 5 })).toBeNull()
    expect(parseSmartContextNoticeDetails(null)).toBeNull()
    expect(parseSmartContextNoticeDetails([])).toBeNull()
  })

  it('畸形字段逐项降级：坏字段丢、好字段留（一个坏字段不让整行消失）', () => {
    const parsed = parseSmartContextNoticeDetails({
      source: 'compact-failed',
      tokens: 'nope',
      contextWindow: Number.NaN,
      percent: 12.5,
      crossedTiers: [500_000, 'x'],
      crossedTierOrdinals: [1, 0, 1.5],
      tierCount: Number.POSITIVE_INFINITY,
      firedAt: null,
      advice: '',
      reason: '摘要生成未返回结果',
      circuitBreakerOpen: 'yes',
    })
    expect(parsed).toEqual({
      source: 'compact-failed',
      percent: 12.5,
      crossedTiers: [500_000],
      crossedTierOrdinals: [1],
      reason: '摘要生成未返回结果',
    })
  })

  it('空数组 / 空串不占位（crossedTiers/Ordinals 空数组缺省，空串 advice/reason 缺省）', () => {
    const parsed = parseSmartContextNoticeDetails({
      source: 'compact-busy',
      crossedTiers: [],
      crossedTierOrdinals: [],
      advice: '',
    })
    expect(parsed).toEqual({ source: 'compact-busy' })
  })
})

// ── customType 单源契约（跨层值依赖：写侧扩展 / 读侧 runtime / ui 三侧 import 同一常量）──

describe('SMART_CONTEXT_NOTICE_CUSTOM_TYPE', () => {
  it('值为 smart-context（改名 = 跨侧破坏性变更，契约测试兜底）', () => {
    expect(SMART_CONTEXT_NOTICE_CUSTOM_TYPE).toBe('smart-context')
  })
})
