// parse-message-fields.test.ts —— pi 实装 message 形态的地基解析测试（纯内存，零 fs）。
//
// 背景：pi 实装版 AgentMessage 的 role 不止 user/assistant/toolResult/system 四值——
// bashExecution（用户 ! 命令）经 appendMessage 以 type=message 落盘，custom（extension
// 注入）同样走 message entry；词表缺这些值时 parseEntryMessage 抛 UnknownMessageRoleError
// 导致**整文件解析失败**（session_read 等消费方直接崩）。本文件锁定：
// 1. 八值词表全部通过解析（含 branchSummary/compactionSummary 的防御性收录）；
// 2. message 侧新增可选字段（stopReason/errorMessage/isError/command/output/exitCode/
//    customType/cancelled/excludeFromContext）逐字段保留；
// 3. entry 顶层新增可选字段（custom_message 的 content/display/details + context_edit 的
//    targetId/replacement）逐字段保留。

import { describe, expect, it } from 'vitest'

import { parseSessionContent, UnknownMessageRoleError } from '../parse.js'
import { SESSION_MESSAGE_ROLES, type Entry, type SessionMessageRole } from '../types.js'

function line(obj: unknown): string {
  return `${JSON.stringify(obj)}\n`
}

function msgEntry(id: string, message: unknown, parentId: string | null = 'root1'): string {
  return line({ type: 'message', id, parentId, timestamp: '2026-01-01T00:00:00.000Z', message })
}

describe('SessionMessageRole 词表（八值闭集）', () => {
  it('SESSION_MESSAGE_ROLES 与类型联合逐值一致（含 bashExecution/custom/branchSummary/compactionSummary）', () => {
    const expected: readonly SessionMessageRole[] = [
      'user',
      'assistant',
      'toolResult',
      'system',
      'bashExecution',
      'custom',
      'branchSummary',
      'compactionSummary',
    ]
    expect([...SESSION_MESSAGE_ROLES]).toEqual(expected)
  })

  it('词表八值全部通过解析（逐 role 一条 message entry）', () => {
    const roles = [...SESSION_MESSAGE_ROLES]
    const jsonl = roles.map((role, i) => msgEntry(`m${i}`, { role, content: 'x' })).join('')
    const result = parseSessionContent(jsonl)
    expect(result.skippedLines).toBe(0)
    expect(result.entries.map((e) => e.message?.role)).toEqual(roles)
  })

  it('词表外 role 仍整文件抛 UnknownMessageRoleError（fail-fast 语义不随词表扩展消失）', () => {
    const jsonl = `${msgEntry('m0', { role: 'user', content: 'ok' })}${msgEntry('m1', { role: 'futureRole', content: 'x' })}`
    expect(() => parseSessionContent(jsonl)).toThrow(UnknownMessageRoleError)
  })
})

describe('真实 pi 形态 message 解析（新字段保留）', () => {
  it('bashExecution message：command/output/exitCode/cancelled/excludeFromContext 全保留', () => {
    const jsonl = msgEntry('b1', {
      role: 'bashExecution',
      command: 'pnpm test',
      output: 'FAIL 3 tests\n',
      exitCode: 2,
      cancelled: false,
      truncated: false,
      timestamp: 1793264643163,
      excludeFromContext: false,
    })
    const { entries, skippedLines } = parseSessionContent(jsonl)
    expect(skippedLines).toBe(0)
    const m = entries[0]?.message
    expect(m?.role).toBe('bashExecution')
    expect(m?.command).toBe('pnpm test')
    expect(m?.output).toBe('FAIL 3 tests\n')
    expect(m?.exitCode).toBe(2)
    expect(m?.cancelled).toBe(false)
    expect(m?.excludeFromContext).toBe(false)
    // 非 bashExecution 字段不出现在其它 role 的 message 上
    expect(m?.stopReason).toBeUndefined()
    expect(m?.isError).toBeUndefined()
  })

  it('assistant stopReason=error + errorMessage 全文保留；stopReason=aborted / toolUse 正常解析', () => {
    const jsonl = [
      msgEntry('a1', {
        role: 'assistant',
        content: [{ type: 'text', text: 'partial' }],
        stopReason: 'error',
        errorMessage: 'Provider error: ECONNRESET',
        model: 'gpt-x',
      }),
      msgEntry('a2', { role: 'assistant', content: [], stopReason: 'aborted' }),
      msgEntry('a3', {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'tc1', name: 'bash', arguments: { command: 'ls' } }],
        stopReason: 'toolUse',
      }),
    ].join('')
    const { entries, skippedLines } = parseSessionContent(jsonl)
    expect(skippedLines).toBe(0)
    expect(entries[0]?.message?.stopReason).toBe('error')
    expect(entries[0]?.message?.errorMessage).toBe('Provider error: ECONNRESET')
    expect(entries[1]?.message?.stopReason).toBe('aborted')
    expect(entries[1]?.message?.errorMessage).toBeUndefined()
    expect(entries[2]?.message?.stopReason).toBe('toolUse')
    expect(entries[2]?.message?.toolCalls).toBeUndefined() // 工具调用在 content 块，不在顶层
  })

  it('toolResult isError=true 与 errorMessage 保留（types:["error"] 筛选依据）', () => {
    const jsonl = msgEntry('t1', {
      role: 'toolResult',
      toolCallId: 'tc1',
      toolName: 'bash',
      content: [{ type: 'text', text: 'command not found' }],
      isError: true,
    })
    const { entries, skippedLines } = parseSessionContent(jsonl)
    expect(skippedLines).toBe(0)
    expect(entries[0]?.message?.isError).toBe(true)
    expect(entries[0]?.message?.toolName).toBe('bash')
    expect(entries[0]?.message?.toolCallId).toBe('tc1')
  })

  it('custom role message：message.customType 保留（区别于顶层 customType）', () => {
    const jsonl = msgEntry('c1', {
      role: 'custom',
      customType: 'widget-update',
      content: 'injected',
      display: true,
      details: { x: 1 },
    })
    const { entries, skippedLines } = parseSessionContent(jsonl)
    expect(skippedLines).toBe(0)
    expect(entries[0]?.message?.role).toBe('custom')
    expect(entries[0]?.message?.customType).toBe('widget-update')
    // message 内的 display/details 不拷贝到 message 对象（接口未声明），顶层字段才拷贝
    expect((entries[0]?.message as Record<string, unknown>).display).toBeUndefined()
  })

  it('custom_message entry：顶层 content/display/details 保留', () => {
    const jsonl = line({
      type: 'custom_message',
      id: 'cm1',
      parentId: 'root1',
      timestamp: '2026-01-01T00:00:01.000Z',
      customType: 'system-notice',
      content: [{ type: 'text', text: 'notice body' }],
      display: true,
      details: { severity: 'warn' },
    })
    const { entries, skippedLines } = parseSessionContent(jsonl)
    expect(skippedLines).toBe(0)
    const e = entries[0] as Entry
    expect(e.type).toBe('custom_message')
    expect(e.customType).toBe('system-notice')
    expect(e.content).toEqual([{ type: 'text', text: 'notice body' }])
    expect(e.display).toBe(true)
    expect(e.details).toEqual({ severity: 'warn' })
    expect(e.message).toBeUndefined()
  })

  it('context_edit entry：targetId 与 replacement=null（已恢复省略标记）保留', () => {
    const jsonl = line({
      type: 'context_edit',
      id: 'ce1',
      parentId: 'root1',
      timestamp: '2026-01-01T00:00:02.000Z',
      targetId: 'a1',
      replacement: null,
    })
    const { entries, skippedLines } = parseSessionContent(jsonl)
    expect(skippedLines).toBe(0)
    const e = entries[0] as Entry
    expect(e.type).toBe('context_edit')
    expect(e.targetId).toBe('a1')
    expect(e.replacement).toBeNull()
  })

  it('compaction entry：顶层 summary 与 tokensBefore 保留', () => {
    const jsonl = line({
      type: 'compaction',
      id: 'cp1',
      parentId: 'root1',
      timestamp: '2026-01-01T00:00:03.000Z',
      summary: 'compacted context',
      tokensBefore: 386024,
    })
    const { entries, skippedLines } = parseSessionContent(jsonl)
    expect(skippedLines).toBe(0)
    const e = entries[0] as Entry
    expect(e.type).toBe('compaction')
    expect(e.summary).toBe('compacted context')
    expect(e.tokensBefore).toBe(386024)
  })

  it('branchSummary/compactionSummary role（词表防御性收录）可解析', () => {
    const jsonl = [
      msgEntry('bs1', { role: 'branchSummary', summary: 'abandoned path', fromId: null }),
      msgEntry('cs1', { role: 'compactionSummary', summary: 'compacted', tokensBefore: 12000 }),
    ].join('')
    const { entries, skippedLines } = parseSessionContent(jsonl)
    expect(skippedLines).toBe(0)
    expect(entries.map((e) => e.message?.role)).toEqual(['branchSummary', 'compactionSummary'])
  })
})
