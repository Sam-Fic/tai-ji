/**
 * 回合在飞相位集合单测（chat-turn-fold 2026-12-01 用户裁决）。
 *
 * 覆盖：
 * - TURN_IN_FLIGHT_STATUSES 成员集精确锁定（streaming/waiting/retrying 三态，多一个少一个都红）
 * - isTurnInFlightStatus 谓词两边界（在飞相位 true / 落成与终态相位 false）
 *
 * 裁决语义：对话流折叠门只看回合完成与否——working（仅剩后台 subagent/workflow）、
 * pending（下一条已提交空窗）、compacting（回合落成后的会话家务）不在集合；waiting
 * （ask-user/工具阻塞）与 retrying（答案未交付）算回合在飞。
 *
 * 运行：cd packages/core && npx vitest run src/domain/chat/__tests__/derive-status.test.ts
 */
import { describe, it, expect } from 'vitest'
import { TURN_IN_FLIGHT_STATUSES, isTurnInFlightStatus, deriveStatus } from '../derive-status'
import type { DerivedStatus } from '../derive-status'
import type { Message } from '@taiji/shared'

const ALL_STATUSES: DerivedStatus[] = [
  'streaming',
  'pending',
  'compacting',
  'waiting',
  'retrying',
  'working',
  'done',
  'stopped',
  'error',
]

describe('TURN_IN_FLIGHT_STATUSES 成员集（2026-12-01 裁决词表）', () => {
  it('集合恰为 streaming/waiting/retrying 三态', () => {
    expect([...TURN_IN_FLIGHT_STATUSES].sort()).toEqual(['retrying', 'streaming', 'waiting'])
  })

  it('落成相位（working/pending/compacting）与终态不在集合——后台工作不再保持折叠门展开', () => {
    expect(isTurnInFlightStatus('working')).toBe(false)
    expect(isTurnInFlightStatus('pending')).toBe(false)
    expect(isTurnInFlightStatus('compacting')).toBe(false)
    expect(isTurnInFlightStatus('done')).toBe(false)
    expect(isTurnInFlightStatus('stopped')).toBe(false)
    expect(isTurnInFlightStatus('error')).toBe(false)
  })

  it('在飞相位（streaming/waiting/retrying）命中——ask-user/工具等待与重试不算 turn 完成', () => {
    expect(isTurnInFlightStatus('streaming')).toBe(true)
    expect(isTurnInFlightStatus('waiting')).toBe(true)
    expect(isTurnInFlightStatus('retrying')).toBe(true)
  })

  it('九态全集分类无遗漏（每态恰落入在飞/落成二类之一）', () => {
    const classified = ALL_STATUSES.filter((s) => isTurnInFlightStatus(s))
    expect(classified.sort()).toEqual(['retrying', 'streaming', 'waiting'])
  })
})

describe('deriveStatus 与相位集口径对账（同一输入下 waiting 判定同源）', () => {
  /** 最小 chat store 替身（deriveStatus 只读 getMessages/isGenerating） */
  function makeChat(messages: Message[]) {
    return {
      getMessages: () => messages,
      isGenerating: () => false,
    }
  }

  function makeMsg(over: Partial<Message> = {}): Message {
    return { id: 'a1', role: 'assistant', content: '', status: 'complete', timestamp: 0, ...over }
  }

  it('末位 assistant 带 running toolCall → waiting → 相位命中（工具阻塞算在飞）', () => {
    const last = makeMsg({ toolCalls: [{ id: 'tc1', toolName: 'bash', input: {}, status: 'running', startTime: 0 }] })
    expect(deriveStatus('s1', makeChat([last]), false)).toBe('waiting')
    expect(isTurnInFlightStatus(deriveStatus('s1', makeChat([last]), false))).toBe(true)
  })

  it('末位 assistant 定稿无工具 → done → 相位不命中（后台工作场景：回合已落成）', () => {
    expect(deriveStatus('s1', makeChat([makeMsg()]), false)).toBe('done')
    expect(isTurnInFlightStatus(deriveStatus('s1', makeChat([makeMsg()]), false))).toBe(false)
  })
})
