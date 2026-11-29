import { describe, it, expect } from 'vitest'
import { SYSTEM_NOTICES, systemNoticeOf, systemNoticesOf } from '../index'

// ── 登记表查表契约（消费侧唯一入口；集合双轨 = 本表要消灭的漂移源）──────────────────

describe('systemNoticeOf（(customType, source) 二元组查表）', () => {
  it('按 customType + source 精确命中', () => {
    const entry = systemNoticeOf('smart-context', 'threshold-reminder')
    expect(entry).toBeDefined()
    expect(entry?.audience).toBe('user')
    expect(entry?.channel).toBe('immediate')
  })

  it('smart-context 一个 customType 多用途：不同 source 命中不同登记项', () => {
    const reminder = systemNoticeOf('smart-context', 'threshold-reminder')
    const failed = systemNoticeOf('smart-context', 'compact-failed')
    expect(reminder?.source).toBe('threshold-reminder')
    expect(failed?.source).toBe('compact-failed')
    expect(reminder).not.toBe(failed)
  })

  it('source 判别：表项声明了 source 时，无 source 查询不借用（未分类不得匹配已分类用途）', () => {
    expect(systemNoticeOf('smart-context')).toBeUndefined()
  })

  it('未登记 customType → undefined', () => {
    expect(systemNoticeOf('not-a-real-custom-type')).toBeUndefined()
    expect(systemNoticeOf('smart-context', 'not-a-real-source')).toBeUndefined()
  })
})

describe('systemNoticesOf（受众子集）', () => {
  it('user 子集：全部 display:true + channel:immediate（对话流可见形态的机器判据同源）', () => {
    const userEntries = systemNoticesOf('user')
    expect(userEntries.length).toBeGreaterThan(0)
    for (const entry of userEntries) {
      expect(entry.audience).toBe('user')
      expect(entry.display).toBe(true)
      expect(entry.channel).toBe('immediate')
    }
  })

  it('agent 子集：除登记的「双读者例外」外全部 display:false（内部上下文注入不进对话流）', () => {
    // 唯一例外 = subagent-directive（定向气泡重开后仍在，规则 9；模型可见 + 用户可见双读者，
    // 覆写单点在 shared resolveNoticeDisplay——表内该条目注释即此意）。新增 display:true 的
    // agent 条目若未登记进本例外集，契约腐化即被本测试抓住。
    const DUAL_READER_EXCEPTIONS = new Set(['subagent-directive'])
    const agentEntries = systemNoticesOf('agent')
    expect(agentEntries.length).toBeGreaterThan(0)
    for (const entry of agentEntries) {
      if (DUAL_READER_EXCEPTIONS.has(entry.customType)) {
        expect(entry.display, `${entry.customType} 双读者例外应保持 display:true`).toBe(true)
        continue
      }
      expect(entry.display, `${entry.customType} 越权 display:true（未登记的双读者例外）`).toBe(false)
    }
  })

  it('子集并集不超全表（audience 值域外查询返回空）', () => {
    const covered = new Set([
      ...systemNoticesOf('user').map((e) => e),
      ...systemNoticesOf('agent').map((e) => e),
      ...systemNoticesOf('result').map((e) => e),
      ...systemNoticesOf('entry').map((e) => e),
    ])
    expect(covered.size).toBe(SYSTEM_NOTICES.length)
  })
})

// ── 表自身不变量（契约门 check-system-notice-contract.mjs R3 的单测侧兜底）────────────

describe('SYSTEM_NOTICES 表结构', () => {
  it('键唯一：(customType, source) 无重复（两个用途争一个键 = 查表歧义）', () => {
    const keys = SYSTEM_NOTICES.map((e) => `${e.customType}#${e.source ?? ''}`)
    expect(new Set(keys).size).toBe(keys.length)
  })

  it('七项必填字段齐全（audience/channel/display/body/dedupe/owner/trigger）', () => {
    for (const entry of SYSTEM_NOTICES) {
      for (const field of ['audience', 'channel', 'display', 'body', 'dedupe', 'owner', 'trigger'] as const) {
        expect(entry[field], `${entry.customType}#${entry.source ?? ''} 缺 ${field}`).toBeDefined()
      }
    }
  })
})
