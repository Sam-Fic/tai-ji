/**
 * 回合在飞相位集合单测（chat-turn-fold 2026-12-01 用户裁决）。
 *
 * 覆盖：
 * - TURN_IN_FLIGHT_STATUSES 成员集精确锁定（streaming/waiting/retrying 三态，多一个少一个都红）
 * - isTurnInFlightStatus 谓词两边界（在飞相位 true / 落成与终态相位 false）
 * - SESSION_ACTIVE_STATUSES 成员集精确锁定（非终态全集，与回合在飞集同文件单点 +
 *   嵌套关系 + 九态两集合完备性分类）
 * - deriveStatus 口径对账：waiting/done 之外补 compacting ∧ isActive（turn 内压缩共窗
 *   形态，压缩优先于 streaming/pending）
 *
 * 裁决语义：对话流折叠门只看回合完成与否——working（仅剩后台 subagent/workflow）、
 * pending（下一条已提交空窗）、compacting（回合落成后的会话家务）不在集合；waiting
 * （ask-user/工具阻塞）与 retrying（答案未交付）算回合在飞。
 *
 * 运行：cd packages/core && npx vitest run src/domain/chat/__tests__/derive-status.test.ts
 */
import { describe, it, expect } from 'vitest'
import {
  SESSION_ACTIVE_STATUSES,
  TURN_IN_FLIGHT_STATUSES,
  deriveStatus,
  isSessionActiveStatus,
  isTurnInFlightStatus,
} from '../derive-status'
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

describe('SESSION_ACTIVE_STATUSES 成员集（会话活跃 = 非终态全集，与回合在飞集同文件单点）', () => {
  it('集合恰为六非终态（streaming/waiting/working/pending/compacting/retrying）', () => {
    expect([...SESSION_ACTIVE_STATUSES].sort()).toEqual([
      'compacting',
      'pending',
      'retrying',
      'streaming',
      'waiting',
      'working',
    ])
  })

  it('终态（done/stopped/error）不在集合', () => {
    expect(isSessionActiveStatus('done')).toBe(false)
    expect(isSessionActiveStatus('stopped')).toBe(false)
    expect(isSessionActiveStatus('error')).toBe(false)
  })

  it('九态全集分类无遗漏（每态恰落入活跃/终态二类之一）', () => {
    const active = ALL_STATUSES.filter((s) => isSessionActiveStatus(s)).sort()
    const terminal = ALL_STATUSES.filter((s) => !isSessionActiveStatus(s)).sort()
    expect(active).toEqual(['compacting', 'pending', 'retrying', 'streaming', 'waiting', 'working'])
    expect(terminal).toEqual(['done', 'error', 'stopped'])
    expect([...active, ...terminal].sort()).toEqual([...ALL_STATUSES].sort())
  })

  it('回合在飞子集 ⊆ 会话活跃全集（两集合嵌套关系锁定，新增态两处同测逼齐）', () => {
    for (const s of ALL_STATUSES) {
      if (isTurnInFlightStatus(s)) expect(isSessionActiveStatus(s)).toBe(true)
    }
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

  it('compacting ∧ isActive（isGenerating 同真）→ compacting——turn 内压缩共窗形态', () => {
    // threshold turn 内压缩：occupancy compacting=true 与回合生成并存，deriveStatus 判定序
    // compacting 先于 streaming/pending → 派生态恒 compacting。相位集成员判定不区分两种
    // 压缩形态（compacting ∉ TURN_IN_FLIGHT_STATUSES）——「turn 内压缩保持回合展开」由
    // renderer useTurnInFlight 补判 occupancy turn 生成档（useSessionActive.ts），core
    // 相位集保持纯派生态语义不混 occupancy。
    const generatingChat = { getMessages: () => [makeMsg()], isGenerating: () => true }
    expect(deriveStatus('s1', generatingChat, true, true)).toBe('compacting')
    expect(isTurnInFlightStatus(deriveStatus('s1', generatingChat, true, true))).toBe(false)
    // pendingSend 并存同被 compacting 压制（isActive=true 的 pending 档不外显）
  })
})

describe('deriveStatus occupancy 生成档覆盖（E3，T13 双分支：G7「点开运行中会话先错后对」修复）', () => {
  function makeMsg(over: Partial<Message> = {}): Message {
    return { id: 'a1', role: 'assistant', content: '', status: 'complete', timestamp: 0, ...over }
  }
  /** 最小 chat store 替身（回放历史恒终态形态——点开运行中会话的 replay 输入） */
  function makeChat(messages: Message[]) {
    return { getMessages: () => messages, isGenerating: () => false }
  }

  it('occupancy turn=generating 时终态被压制（回放历史恒终态 → 页头即时 streaming、折叠门不折）', () => {
    const replayedDone = [makeMsg()]
    expect(deriveStatus('s1', makeChat(replayedDone), false, false, false, 'done', false, 'generating')).toBe('streaming')
    expect(isTurnInFlightStatus(deriveStatus('s1', makeChat(replayedDone), false, false, false, 'done', false, 'generating'))).toBe(true)
  })

  it('occupancy turn=dispatching（prompt 已发 message_start 未到、无消息）→ streaming（空窗同样压制终态兜底）', () => {
    expect(deriveStatus('s1', makeChat([]), false, false, false, 'done', false, 'dispatching')).toBe('streaming')
  })

  it('occupancy turn=idle 时终态照旧（occupancy 缺席/空档不改变既有派生）', () => {
    expect(deriveStatus('s1', makeChat([makeMsg()]), false, false, false, 'done', false, 'idle')).toBe('done')
    expect(deriveStatus('s1', makeChat([makeMsg()]), false)).toBe('done')
  })

  it('occupancy settling 不算生成档（pi post-run 收尾期，终态照旧——deriveSessionListStatus 同口径）', () => {
    expect(deriveStatus('s1', makeChat([makeMsg()]), false, false, false, 'done', false, 'settling')).toBe('done')
  })

  it('瞬态分支优先级不变：waiting/retrying/compacting 在 occupancy 生成档下仍按各自分支判', () => {
    const runningTool = [makeMsg({ toolCalls: [{ id: 'tc1', toolName: 'bash', input: {}, status: 'running', startTime: 0 }] })]
    expect(deriveStatus('s1', makeChat(runningTool), false, false, false, 'done', false, 'generating')).toBe('waiting')
    expect(deriveStatus('s1', makeChat([makeMsg()]), true, true, false, 'done', false, 'generating')).toBe('compacting')
  })
})

describe('retryOmitted 中间失败不作终态 error（auto-retry-aggregate）', () => {
  it('末条为已省略的 error（退避期重开 / 重试态未恢复、无在飞标记）→ done 而非 error', () => {
    const omitted = { id: 'a-om', role: 'assistant' as const, content: '', error: 'ECONNRESET', status: 'error' as const, retryOmitted: true, timestamp: 0 }
    const chat = { getMessages: () => [omitted], isGenerating: () => false }
    expect(deriveStatus('s1', chat, false)).toBe('done')
  })
  it('末条为未被省略的终态 error → 保持 error（规则 3 不回退）', () => {
    const terminalErr = { id: 'a-err', role: 'assistant' as const, content: '', error: 'fatal', status: 'error' as const, timestamp: 0 }
    const chat = { getMessages: () => [terminalErr], isGenerating: () => false }
    expect(deriveStatus('s1', chat, false)).toBe('error')
  })
})
