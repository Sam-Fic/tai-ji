/**
 * notify-summary 单测 — managed-session-notify 提取分支（notify-once D9 接入点②）。
 *
 * 背景：extractNotifyRecords 此前仅认 workflow-result 与 subagent-bg-notify 两形态，
 * 未知 customType 走 null 降级 → unparsed:1 → 通知送达但 Turn 渲染层静默吞掉。
 * 本分支口径：key = details.notifyId（去重键）、outcome = reason/status 映射
 * completed→success / failed→failed / 其余→neutral。
 *
 * 运行：cd packages/core && npx vitest run src/domain/chat/__tests__/notify-summary.test.ts
 */
import { describe, it, expect } from 'vitest'

import type { Message } from '@taiji/shared'

import { deriveNotifySummary } from '../notify-summary'

function managedMsg(details: unknown, id = 'm1'): Message {
  return {
    id,
    role: 'system',
    content: 'Managed session "L" (s1) finished with status "completed".',
    status: 'complete',
    timestamp: 0,
    customType: 'managed-session-notify',
    ...(details !== undefined ? { details } : {}),
  } as Message
}

describe('deriveNotifySummary · managed-session-notify 分支', () => {
  it('completed → success（count 1 / outcomes 单点）', () => {
    const summary = deriveNotifySummary([
      managedMsg({ notifyId: 'sm-1', reason: 'completed', sessionId: 's1', fulfills: 2, label: 'L' }),
    ])
    expect(summary).toMatchObject({ count: 1, failedCount: 0, neutralCount: 0, outcomes: ['success'] })
  })

  it('failed → failed', () => {
    const summary = deriveNotifySummary([managedMsg({ notifyId: 'sm-2', reason: 'failed' })])
    expect(summary).toMatchObject({ count: 1, failedCount: 1, neutralCount: 0, outcomes: ['failed'] })
  })

  it('stopped（及其他 reason，如 exited/deleted/cancelled）→ neutral（不冒充成功）', () => {
    const summary = deriveNotifySummary([
      managedMsg({ notifyId: 'sm-3', reason: 'stopped' }),
      managedMsg({ notifyId: 'sm-4', reason: 'exited' }, 'm4'),
      managedMsg({ notifyId: 'sm-5', reason: 'deleted' }, 'm5'),
      managedMsg({ notifyId: 'sm-6', reason: 'cancelled' }, 'm6'),
    ])
    expect(summary).toMatchObject({
      count: 4,
      failedCount: 0,
      neutralCount: 4,
      outcomes: ['neutral', 'neutral', 'neutral', 'neutral'],
    })
  })

  it('reason 缺席时回退 status 字段（D9「reason/status 映射」双源口径）', () => {
    const summary = deriveNotifySummary([managedMsg({ notifyId: 'sm-7', status: 'completed' })])
    expect(summary).toMatchObject({ count: 1, outcomes: ['success'] })
  })

  it('details.notifyId 缺失 / 空串 / reason 与 status 双缺席 → unparsed 降级（neutralCount+1，零子代理）', () => {
    const summary = deriveNotifySummary([
      managedMsg({ reason: 'completed' }, 'm-a'), // 无 notifyId
      managedMsg({ notifyId: '', reason: 'completed' }, 'm-b'), // 空串
      managedMsg({ notifyId: 'sm-8' }, 'm-c'), // 无 reason/status
      managedMsg(null, 'm-d'), // details 非对象
    ])
    expect(summary).toMatchObject({ count: 0, failedCount: 0, neutralCount: 4, outcomes: [] })
  })

  it('同 notifyId 多条（重放/重复投递）→ 按 details.notifyId 去重计 1', () => {
    const summary = deriveNotifySummary([
      managedMsg({ notifyId: 'sm-9', reason: 'completed' }, 'm-x'),
      managedMsg({ notifyId: 'sm-9', reason: 'completed' }, 'm-y'),
    ])
    expect(summary).toMatchObject({ count: 1, outcomes: ['success'] })
  })

  it('与其他完成通知形态混合聚合（workflow-result + managed-session-notify 共存）', () => {
    const summary = deriveNotifySummary([
      {
        id: 'w1',
        role: 'system',
        content: 'workflow done',
        status: 'complete',
        timestamp: 0,
        customType: 'workflow-result',
        details: { runId: 'run-1', reason: 'completed' },
      } as Message,
      managedMsg({ notifyId: 'sm-10', reason: 'failed' }, 'm-z'),
    ])
    expect(summary).toMatchObject({ count: 2, failedCount: 1, outcomes: ['success', 'failed'] })
  })
})

// ── quota-watch:finished 分支（round-2 dmg-r2-1：专属解析前该 customType 走 bg-notify
// 泛化解析必 null → 记录被吞成 unparsed 中性；本组用例锁定专属分支的提取与行派生）

function quotaWatchMsg(details: unknown, id = 'qw1', content = '[quota-watch 等待结束] 额度已恢复：5 小时窗口已翻新'): Message {
  return {
    id,
    role: 'system',
    content,
    status: 'complete',
    timestamp: 0,
    customType: 'quota-watch:finished',
    ...(details !== undefined ? { details } : {}),
  } as Message
}

describe('deriveNotifySummary · quota-watch:finished 分支', () => {
  it('recovered → success（count 1，键 = sessionId 去重）', () => {
    const summary = deriveNotifySummary([
      quotaWatchMsg({ sessionId: 's-1', providerId: 'p-A', reason: 'recovered', untilMs: null, expectedResetAt: null, fiveHour: null }),
    ])
    expect(summary).toMatchObject({ count: 1, failedCount: 0, neutralCount: 0, outcomes: ['success'] })
  })

  it('deadline → success；terminated → neutral（用户取消不冒充成败）；poll-failed → failed', () => {
    const summary = deriveNotifySummary([
      quotaWatchMsg({ sessionId: 's-1', providerId: 'p-A', reason: 'deadline', untilMs: null, expectedResetAt: null, fiveHour: null }),
      quotaWatchMsg({ sessionId: 's-2', providerId: 'p-B', reason: 'terminated', untilMs: null, expectedResetAt: null, fiveHour: null }, 'qw2'),
      quotaWatchMsg({ sessionId: 's-3', providerId: 'p-C', reason: 'poll-failed', untilMs: null, expectedResetAt: null, fiveHour: null }, 'qw3'),
    ])
    expect(summary).toMatchObject({
      count: 3,
      failedCount: 1,
      neutralCount: 1,
      outcomes: ['success', 'neutral', 'failed'],
    })
  })

  it('同 sessionId 两次守望终态同窗 → 逐条计 2（去重键 msg.id，session 不作键——dmg-r1-4 回归）', () => {
    const summary = deriveNotifySummary([
      quotaWatchMsg({ sessionId: 's-1', providerId: 'p-A', reason: 'recovered', untilMs: null, expectedResetAt: null, fiveHour: null }),
      quotaWatchMsg({ sessionId: 's-1', providerId: 'p-A', reason: 'recovered', untilMs: null, expectedResetAt: null, fiveHour: null }, 'qw-dup'),
    ])
    expect(summary).toMatchObject({ count: 2, failedCount: 0, neutralCount: 0, outcomes: ['success', 'success'] })
  })

  it('同 sessionId 两次守望终态且第二次失败 → failedCount 累计不吞（dmg-r1-4）', () => {
    const summary = deriveNotifySummary([
      quotaWatchMsg({ sessionId: 's-1', providerId: 'p-A', reason: 'recovered', untilMs: null, expectedResetAt: null, fiveHour: null }),
      quotaWatchMsg({ sessionId: 's-1', providerId: 'p-B', reason: 'poll-failed', untilMs: null, expectedResetAt: null, fiveHour: null }, 'qw-fail'),
    ])
    expect(summary).toMatchObject({ count: 2, failedCount: 1, outcomes: ['success', 'failed'] })
  })

  it('同 msg.id 重复（同一消息重放）→ 仍按消息去重计 1', () => {
    const msg = quotaWatchMsg({ sessionId: 's-1', providerId: 'p-A', reason: 'recovered', untilMs: null, expectedResetAt: null, fiveHour: null })
    const summary = deriveNotifySummary([msg, { ...msg }])
    expect(summary).toMatchObject({ count: 1, outcomes: ['success'] })
  })

  it('sessionId / providerId 缺失或 details 非对象 → unparsed 降级（neutralCount+1，零子代理）', () => {
    const summary = deriveNotifySummary([
      quotaWatchMsg({ providerId: 'p-A', reason: 'recovered' }, 'qw-a'), // 无 sessionId
      quotaWatchMsg({ sessionId: 's-1', reason: 'recovered' }, 'qw-b'), // 无 providerId
      quotaWatchMsg(null, 'qw-c'), // details 非对象
    ])
    expect(summary).toMatchObject({ count: 0, failedCount: 0, neutralCount: 3, outcomes: [] })
  })
})

describe('deriveNotifySummary · subagent-group-notify 分支（subagent-domain-redesign §6.2 M2）', () => {
  const member = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    index: 0, subagentId: 'sa-1', slug: 'worker', agent: 'worker', status: 'ok',
    reopenGeneration: 0, turn: 1, chars: 10, lineStart: 1, lineEnd: 2, ...over,
  })
  const groupMsg = (details: Record<string, unknown> | null, id = 'g1'): Message =>
    systemMsg({ id, customType: 'subagent-group-notify', content: '', ...(details !== null ? { details } : {}) })
  const details = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    groupId: 'grp-1', delivery: 1, dispatcher: '', resultFile: '/d/subagent-group-grp-1-1.md', notifyId: 'group-done:grp-1:abc',
    members: [member()], ...over,
  })

  it('按成员展开：count = 成员数，ok→success / failed→failed / cancelled→neutral；无时间字段不计耗时', () => {
    const summary = deriveNotifySummary([
      groupMsg(details({ members: [member(), member({ index: 1, subagentId: 'sa-2', status: 'failed' }), member({ index: 2, subagentId: 'sa-3', status: 'cancelled' })] })),
    ])
    expect(summary).toEqual({ count: 3, failedCount: 1, neutralCount: 1, outcomes: ['success', 'failed', 'neutral'] })
  })

  it('失败成员不被首成员成败冒充（去重键 = notifyId:subagentId，成员之间互不吞计）', () => {
    // 首成员 ok、次成员 failed：若按 notifyId 单键去重会折叠成「1 成功」——事实是 1 成功 1 失败
    const summary = deriveNotifySummary([
      groupMsg(details({ members: [member(), member({ index: 1, subagentId: 'sa-2', status: 'failed', error: 'boom' })] })),
    ])
    expect(summary).toMatchObject({ count: 2, failedCount: 1, neutralCount: 0, outcomes: ['success', 'failed'] })
  })

  it('同次交付重复投递（同 notifyId、同成员）→ 按成员去重计 1；不同交付（notifyId 不同）逐次计', () => {
    const summary = deriveNotifySummary([
      groupMsg(details(), 'g-a'),
      groupMsg(details(), 'g-b'), // 重放
      groupMsg(details({ delivery: 2, notifyId: 'group-done:grp-1:def' }), 'g-c'),
    ])
    expect(summary).toMatchObject({ count: 2, failedCount: 0, neutralCount: 0 })
  })

  it('details 解析失败（非对象 / notifyId 空串 / 成员为空 / 成员必需段缺失）→ unparsed 降级（neutralCount+1，零子代理）', () => {
    const summary = deriveNotifySummary([
      groupMsg(null, 'g-a'),
      groupMsg(details({ notifyId: '' }), 'g-b'),
      groupMsg(details({ members: [] }), 'g-c'),
      groupMsg(details({ members: [{ index: 0, subagentId: 'sa-1' }] }), 'g-d'),
    ])
    expect(summary).toMatchObject({ count: 0, failedCount: 0, neutralCount: 4, outcomes: [] })
  })

  it('与其他完成通知形态混合聚合：组交付记录序 = 首见序，与 bg-notify 共用去重与计数', () => {
    const summary = deriveNotifySummary([
      systemMsg({ id: 'n1', customType: 'subagent-bg-notify', details: { id: 'sa-x', status: 'done', agent: 'a', startedAt: 0, endedAt: 5 } }),
      groupMsg(details({ members: [member(), member({ index: 1, subagentId: 'sa-2', status: 'failed' })] })),
    ])
    expect(summary).toMatchObject({ count: 3, failedCount: 1, neutralCount: 0, outcomes: ['success', 'success', 'failed'] })
  })
})

// ── deriveFoldedNoticeRows · 收纳明细行
// settle 后 TurnMeta 展开区逐条明细行的数据派生：三通道 + 托管会话的载荷 → 行视图单点。

import { deriveFoldedNoticeRows } from '../notify-summary'

function systemMsg(over: Partial<Message> & { id: string }): Message {
  return {
    role: 'system',
    content: '',
    status: 'complete',
    timestamp: 0,
    ...over,
  } as Message
}

describe('deriveFoldedNoticeRows · 收纳明细行', () => {
  it('bash：command 摘要 / exit 0 成功 / taskId / durationMs', () => {
    const rows = deriveFoldedNoticeRows([
      systemMsg({
        id: 'b1',
        details: { taskId: 'task-1', command: 'pnpm test', durationMs: 45000, endReason: 'natural', exitCode: 0 },
      }),
    ])
    expect(rows).toEqual([
      expect.objectContaining({
        type: 'bash',
        summary: 'pnpm test',
        fullText: 'pnpm test',
        outcome: 'success',
        exitCode: 0,
        endReason: 'natural',
        durationMs: 45000,
        id: 'task-1',
      }),
    ])
  })

  it('bash 失败：exitCode 2 → failed；timeout → neutral（不冒充成败）', () => {
    const rows = deriveFoldedNoticeRows([
      systemMsg({
        id: 'b1',
        details: { taskId: 't1', command: 'lint', durationMs: 1000, endReason: 'natural', exitCode: 2 },
      }),
      systemMsg({
        id: 'b2',
        details: { taskId: 't2', command: 'build', durationMs: 2000, endReason: 'timeout', exitCode: null },
      }),
    ])
    expect(rows[0]).toMatchObject({ outcome: 'failed', exitCode: 2 })
    expect(rows[1]).toMatchObject({ outcome: 'neutral', endReason: 'timeout', exitCode: null })
  })

  it('subagent：agent 摘要 / result 全文 / done → success / 时长由起止派生', () => {
    const rows = deriveFoldedNoticeRows([
      systemMsg({
        id: 'n1',
        customType: 'subagent-bg-notify',
        display: false,
        details: {
          id: 'sa-1',
          status: 'done',
          agent: 'reviewer',
          result: '复查通过，两处建议',
          startedAt: 1000,
          endedAt: 5000,
        },
      }),
    ])
    expect(rows).toEqual([
      expect.objectContaining({
        type: 'subagent',
        summary: 'reviewer',
        fullText: '复查通过，两处建议',
        outcome: 'success',
        durationMs: 4000,
        id: 'sa-1',
      }),
    ])
  })

  it('subagent batch：按成员展开；error 优先作全文（失败态）', () => {
    const rows = deriveFoldedNoticeRows([
      systemMsg({
        id: 'n1',
        customType: 'subagent-bg-notify',
        display: false,
        details: {
          batch: true,
          items: [
            { id: 'sa-1', status: 'done', agent: 'a1', startedAt: 0, endedAt: 10 },
            { id: 'sa-2', status: 'failed', agent: 'a2', error: 'boom', startedAt: 0 },
          ],
        },
      }),
    ])
    expect(rows.map((r) => r.id)).toEqual(['sa-1', 'sa-2'])
    expect(rows[1]).toMatchObject({ outcome: 'failed', fullText: 'boom' })
    expect(rows[1].durationMs).toBeUndefined()
  })

  it('workflow：name 摘要（旧载荷缺失回退空串，不回退 runId）/ completed → success', () => {
    const rows = deriveFoldedNoticeRows([
      systemMsg({
        id: 'w1',
        customType: 'workflow-result',
        display: false,
        details: { runId: 'run-9', name: 'ui-wave3', status: 'done', reason: 'completed' },
      }),
      systemMsg({
        id: 'w2',
        customType: 'workflow-result',
        display: false,
        details: { runId: 'run-10', status: 'done', reason: 'completed' },
      }),
    ])
    expect(rows[0]).toMatchObject({ type: 'workflow', summary: 'ui-wave3', outcome: 'success', id: 'run-9' })
    expect(rows[0].durationMs).toBeUndefined()
    expect(rows[1]).toMatchObject({ type: 'workflow', summary: '', fullText: 'run-10', id: 'run-10' })
  })

  it('workflow 终局 deliverSettlement 四形态：fullText 携带 content（结果/spill/错误/run log），cancelled 归 neutral 不计 failed', () => {
    const runIds = [
      'wf-00000000-0000-4000-8000-000000000001',
      'wf-00000000-0000-4000-8000-000000000002',
      'wf-00000000-0000-4000-8000-000000000003',
      'wf-00000000-0000-4000-8000-000000000004',
    ]
    const makeDetails = (runId: string, reason: string, outcome: string, name = 'review-flow') => ({
      runId,
      name,
      status: 'done',
      reason,
      traceLength: 0,
      notifyId: `wf-done:${runId}`,
      outcome,
      artifactsDir: '/abs/artifacts',
      runLogPath: `/abs/runs/${runId}.jsonl`,
    })
    const inlineMsg = systemMsg({
      id: 'wf-m1',
      customType: 'workflow-result',
      details: makeDetails(runIds[0], 'completed', 'done'),
      content: `Workflow 'review-flow' finished: done\nResult: {"verdict":"pass"}\nRun log: /abs/runs/${runIds[0]}.jsonl`,
    })
    const spillMsg = systemMsg({
      id: 'wf-m2',
      customType: 'workflow-result',
      details: makeDetails(runIds[1], 'completed', 'done'),
      content: `Workflow 'review-flow' finished: done\nResult file: /abs/spill.json\nArtifacts dir: /abs/artifacts\nRun log: /abs/runs/${runIds[1]}.jsonl`,
    })
    const failedMsg = systemMsg({
      id: 'wf-m3',
      customType: 'workflow-result',
      details: makeDetails(runIds[2], 'failed', 'failed'),
      content: `Workflow 'review-flow' finished: failed\nError: BOOM_DETAIL\nRun log: /abs/run.jsonl`,
    })
    const cancelledMsg = systemMsg({
      id: 'wf-m4',
      customType: 'workflow-result',
      details: makeDetails(runIds[3], 'aborted', 'cancelled'),
      content: `Workflow 'review-flow' finished: cancelled\nRun log: /abs/runs/${runIds[3]}.jsonl`,
    })

    const rows = deriveFoldedNoticeRows([inlineMsg, spillMsg, failedMsg, cancelledMsg])
    expect(rows).toHaveLength(4)
    expect(rows[0]).toMatchObject({ outcome: 'success', summary: 'review-flow' })
    expect(rows[0].fullText).toContain('Result: {"verdict":"pass"}')
    expect(rows[1].fullText).toContain('Result file: /abs/spill.json')
    expect(rows[1].fullText).toContain(`Run log: /abs/runs/${runIds[1]}.jsonl`)
    expect(rows[2].outcome).toBe('failed')
    expect(rows[2].fullText).toContain('Error: BOOM_DETAIL')
    expect(rows[2].fullText).toContain('Run log: /abs/run.jsonl')
    expect(rows[3].outcome).toBe('neutral')

    expect(deriveNotifySummary([inlineMsg, spillMsg, failedMsg, cancelledMsg])).toMatchObject({
      count: 4,
      failedCount: 1,
      neutralCount: 1,
      outcomes: ['success', 'success', 'failed', 'neutral'],
    })
    expect(deriveNotifySummary([cancelledMsg])).toMatchObject({
      count: 1,
      failedCount: 0,
      neutralCount: 1,
      outcomes: ['neutral'],
    })
  })

  it('managed-session-notify：notifyId 摘要 / completed → success', () => {
    const rows = deriveFoldedNoticeRows([
      systemMsg({
        id: 'm1',
        customType: 'managed-session-notify',
        display: false,
        details: { notifyId: 'ms-1', reason: 'completed' },
      }),
    ])
    expect(rows).toEqual([
      expect.objectContaining({ type: 'managed', summary: 'ms-1', outcome: 'success', id: 'ms-1' }),
    ])
  })

  it('quota-watch:finished：providerId 摘要 / content 原文悬停 / sessionId 身份 / reason 三态', () => {
    const rows = deriveFoldedNoticeRows([
      quotaWatchMsg(
        { sessionId: 's-1', providerId: 'p-A', reason: 'recovered', untilMs: null, expectedResetAt: null, fiveHour: null },
        'qw1',
        '[quota-watch 等待结束] 额度已恢复（提前检测到窗口翻新），当前 5 小时窗口已用 12%',
      ),
      quotaWatchMsg(
        { sessionId: 's-2', providerId: 'p-B', reason: 'poll-failed', untilMs: null, expectedResetAt: null, fiveHour: null },
        'qw2',
        '[quota-watch 等待失败] 连续多轮额度查询失败，已放弃等待',
      ),
      quotaWatchMsg(
        { sessionId: 's-3', providerId: 'p-C', reason: 'terminated', untilMs: null, expectedResetAt: null, fiveHour: null },
        'qw3',
        '[quota-watch 等待失败] 守望已取消（收到终止信号后收尾）',
      ),
    ])
    expect(rows).toEqual([
      expect.objectContaining({ type: 'quota-watch', summary: 'p-A', fullText: '[quota-watch 等待结束] 额度已恢复（提前检测到窗口翻新），当前 5 小时窗口已用 12%', outcome: 'success', id: 's-1' }),
      expect.objectContaining({ type: 'quota-watch', summary: 'p-B', outcome: 'failed', id: 's-2' }),
      expect.objectContaining({ type: 'quota-watch', summary: 'p-C', outcome: 'neutral', id: 's-3' }),
    ])
    expect(rows[0]!.durationMs).toBeUndefined()
  })

  it('quota-watch:finished 解析失败（details 缺身份）→ 跳过不产行；与其他通知混合保持到达序', () => {
    const rows = deriveFoldedNoticeRows([
      systemMsg({ id: 'b1', details: { taskId: 't1', command: 'cmd', durationMs: 5, endReason: 'natural', exitCode: 0 } }),
      quotaWatchMsg({ reason: 'recovered' }, 'qw-bad'), // 无 sessionId/providerId → null → 跳过
      quotaWatchMsg({ sessionId: 's-1', providerId: 'p-A', reason: 'deadline', untilMs: null, expectedResetAt: null, fiveHour: null }, 'qw-ok'),
    ])
    expect(rows.map((r) => r.id)).toEqual(['t1', 's-1'])
  })

  it('混合：保持到达序；bash 解析失败（无 details）跳过不产行', () => {
    const rows = deriveFoldedNoticeRows([
      systemMsg({ id: 'b1' }), // 无 details → parseBackgroundBashDetails null → 跳过
      systemMsg({
        id: 'n1',
        customType: 'subagent-bg-notify',
        display: false,
        details: { id: 'sa-1', status: 'done', agent: 'a1', startedAt: 0, endedAt: 1 },
      }),
      systemMsg({
        id: 'b2',
        details: { taskId: 't2', command: 'cmd', durationMs: 5, endReason: 'natural', exitCode: 0 },
      }),
    ])
    expect(rows.map((r) => r.id)).toEqual(['sa-1', 't2'])
  })
})

describe('deriveFoldedNoticeRows · subagent-group-notify 明细行', () => {
  const member = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    index: 0, subagentId: 'sa-1', slug: 'worker', agent: 'worker', status: 'ok',
    reopenGeneration: 0, turn: 1, chars: 10, lineStart: 1, lineEnd: 2, ...over,
  })
  const details = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    groupId: 'grp-1', delivery: 3, dispatcher: '', resultFile: '/d/subagent-group-grp-1-3.md', notifyId: 'group-done:grp-1:abc',
    members: [member()], ...over,
  })
  const groupMsg = (d: Record<string, unknown> | null, id: string, content = ''): Message =>
    systemMsg({ id, customType: 'subagent-group-notify', content, ...(d !== null ? { details: d } : {}) })

  it('一次交付一行：summary = #交付序号 组 id；悬停全文 = 通知原文 content；id = groupId；无时长字段', () => {
    const rows = deriveFoldedNoticeRows([groupMsg(details(), 'g1', '[0] worker ok')])
    expect(rows).toEqual([{
      type: 'subagent-group', summary: '#3 grp-1', fullText: '[0] worker ok', outcome: 'success', id: 'grp-1',
    }])
    expect(rows[0]!.durationMs).toBeUndefined()
  })

  it('聚合成败：任一成员 failed → failed；无 failed 但有 cancelled → neutral；其余 success', () => {
    const rows = deriveFoldedNoticeRows([
      groupMsg(details({ members: [member(), member({ index: 1, subagentId: 'sa-2', status: 'cancelled' })] }), 'g1'),
      groupMsg(details({ members: [member(), member({ index: 1, subagentId: 'sa-2', status: 'failed', error: 'boom' })] }), 'g2'),
    ])
    expect(rows.map((r) => r.outcome)).toEqual(['neutral', 'failed'])
  })

  it('content 缺席或非串 → 悬停全文回退交付文件路径；解析失败（details 缺身份）→ 跳过不产行', () => {
    const rows = deriveFoldedNoticeRows([
      groupMsg(details(), 'g1'),
      groupMsg({ ...details(), members: [{ index: 0, subagentId: 'sa-1' }] }, 'g-bad'),
      groupMsg(details(), 'g2', 42 as unknown as string),
    ])
    expect(rows.map((r) => [r.id, r.fullText])).toEqual([
      ['grp-1', '/d/subagent-group-grp-1-3.md'],
      ['grp-1', '/d/subagent-group-grp-1-3.md'],
    ])
  })
})
