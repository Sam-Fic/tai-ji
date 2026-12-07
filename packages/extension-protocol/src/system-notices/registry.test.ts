import { describe, it, expect } from 'vitest'
import type { SystemNoticeEntry } from '../index'
import { SYSTEM_NOTICES, isDualReaderNotice, systemNoticeOf, systemNoticesOf } from '../index'

// SYSTEM_NOTICES 是 `as const` 联合，`source` 只存在于声明了该字段的成员上；窄化成
// `string | undefined` 让本文件的断言可以统一访问（未声明 source 的表项 = 无分类）。
const sourceOf = (e: SystemNoticeEntry | undefined): string | undefined =>
  e !== undefined && 'source' in e ? e.source : undefined

// `dualReader` 同为可选字段（只有双读者例外项声明）——判定一律走 isDualReaderNotice，
// 本文件不各自维护例外清单（清单放消费侧 = 同一事实两份记录各自演化）。
const dualReaderOf = (e: SystemNoticeEntry): boolean => isDualReaderNotice(e)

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
    expect(sourceOf(reminder)).toBe('threshold-reminder')
    expect(sourceOf(failed)).toBe('compact-failed')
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
  it('user 子集：全部 display:true（对话流可见形态的机器判据同源）', () => {
    const userEntries = systemNoticesOf('user')
    expect(userEntries.length).toBeGreaterThan(0)
    for (const entry of userEntries) {
      expect(entry.audience).toBe('user')
      expect(entry.display).toBe(true)
      // channel 两合法值：immediate（状态播报，有界短语）/ steer（到期派发行，载荷即消息本体）
      expect(['immediate', 'steer']).toContain(entry.channel)
      // body 与 channel 配对：steer 行才允许 payload（用户自己写的 task prompt 原文）
      if (entry.body === 'payload') expect(entry.channel).toBe('steer')
      else expect(entry.body).toBe('phrase')
    }
  })

  it('agent 子集：仅表内显式登记的双读者例外可 display:true（内部上下文注入不进对话流）', () => {
    // 例外不靠本文件硬编码清单：表项声明 `dualReader:true` 即合法（判据 = isDualReaderNotice），
    // 新增越权 display:true 的 agent 条目若没在表里登记，契约腐化即被本测试抓住。
    const agentEntries = systemNoticesOf('agent')
    expect(agentEntries.length).toBeGreaterThan(0)
    for (const entry of agentEntries) {
      if (dualReaderOf(entry)) {
        expect(entry.display, `${entry.customType} 双读者例外应保持 display:true`).toBe(true)
        continue
      }
      expect(entry.display, `${entry.customType} 越权 display:true（未在表内登记 dualReader）`).toBe(false)
    }
  })

  it('双读者例外全集 = subagent-directive（定向气泡「重开后仍在」，关键规则 9）', () => {
    const dualReaders = SYSTEM_NOTICES.filter((e) => dualReaderOf(e)).map((e) => e.customType)
    expect(dualReaders).toEqual(['subagent-directive'])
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
    const keys = SYSTEM_NOTICES.map((e) => `${e.customType}#${sourceOf(e) ?? ''}`)
    expect(new Set(keys).size).toBe(keys.length)
  })

  it('七项必填字段齐全（audience/channel/display/body/dedupe/owner/trigger）', () => {
    for (const entry of SYSTEM_NOTICES) {
      for (const field of ['audience', 'channel', 'display', 'body', 'dedupe', 'owner', 'trigger'] as const) {
        expect(entry[field], `${entry.customType}#${sourceOf(entry) ?? ''} 缺 ${field}`).toBeDefined()
      }
    }
  })
})

// ── 可见性回归锁（写侧 display:true 却被误登记成 agent/false → 通知从对话流消失）────────

describe('user 可见行回归锁（resolveNoticeDisplay 命中登记项即返回 entry.display）', () => {
  it('MF-1：subagent-engine-changed 是 user 行（写侧 engine-awareness 落 display:true）', () => {
    const entry = systemNoticeOf('subagent-engine-changed', 'engine-change')
    expect(entry).toBeDefined()
    expect(entry?.audience).toBe('user')
    expect(entry?.channel).toBe('immediate')
    expect(entry?.display).toBe(true)
    expect(entry?.body).toBe('phrase')
    // 无 entry marker、无端口账本——去重只能靠「事件本身一次性」
    expect(entry?.dedupe).toBe('none')
  })

  it('MF-2：pi-scheduler:dispatched 是 user 行（SKILL.md 成文契约 display:true + steer）', () => {
    const entry = systemNoticeOf('pi-scheduler:dispatched')
    expect(entry).toBeDefined()
    expect(entry?.audience).toBe('user')
    expect(entry?.channel).toBe('steer')
    expect(entry?.display).toBe(true)
    // 载荷 = task.prompt 原文（用户自己写的 prompt），故 payload 而非 phrase
    expect(entry?.body).toBe('payload')
    // 去重靠 delivery-port 幂等键 ${taskId}:${epoch}
    expect(entry?.dedupe).toBe('port-ledger')
  })
})

// ── channel 元数据腐化锁（S-2：登记值必须与写侧实际投递形态一致）──────────────────

describe('channel 登记值与写侧实际形态一致', () => {
  it('plan-context 走 steer（sendMessage {deliverAs:"steer", triggerTurn:true}，无 nextTurn 队列形）', () => {
    expect(systemNoticeOf('plan-context')?.channel).toBe('steer')
  })

  it('todo-context / goal-context / goal-context-exceeded 走 before_agent_start 返回值', () => {
    for (const customType of ['todo-context', 'goal-context', 'goal-context-exceeded']) {
      expect(systemNoticeOf(customType)?.channel, customType).toBe('beforeAgentStart')
    }
  })

  it('subagent-directive 空闲路径为 immediate（streaming 路径入 pi 内存队列、不落 entry）', () => {
    expect(systemNoticeOf('subagent-directive')?.channel).toBe('immediate')
  })

  it('S-6：plan-context-exceeded 无写点（死登记）→ 已从表内删除', () => {
    expect(systemNoticeOf('plan-context-exceeded')).toBeUndefined()
  })

  it('quota-watch:hint 是 agent/immediate/display:false 静默注入行（写侧 triggerTurn:false，不进对话流）', () => {
    const entry = systemNoticeOf('quota-watch:hint')
    expect(entry).toBeDefined()
    expect(entry?.audience).toBe('agent')
    expect(entry?.channel).toBe('immediate')
    expect(entry?.display).toBe(false)
    expect(entry?.body).toBe('payload')
    expect(entry?.dedupe).toBe('none')
    expect(dualReaderOf(entry!)).toBe(false)
  })
})
