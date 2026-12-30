// context-edit-replay.test.ts —— pi 自动重试省略记录（context_edit）贯通持久化重放链的
// 回归锁（auto-retry-aggregate 方案 A，reload 侧）。
//
// 链路：PiSessionEntry[]（JSONL / get_entries 形态）→ mapSessionEntries（wire 伪角色
// contextEdit）→ liftHistoryToEntries（还原专用 entry）→ replayEntries（core reducer）→
// 被省略的 error message 标记 retryOmitted。此前 mapper 对 context_edit 走 default 丢弃，
// 重开 session 后中间失败回退红字正文块（live ≡ reload 规则 9 缺口）。
//
// 运行：cd packages/runtime && pnpm exec vitest run src/infra/pi/__tests__/context-edit-replay.test.ts

import { describe, it, expect } from 'vitest'
import { convertPiHistory, liftHistoryToEntries } from '../message-converter.js'
import { mapSessionEntries } from '../session-entry-mapper.js'
import { rebuildHistoryFromEntries } from '../entry-tree-builder.js'
import type { PiSessionEntry } from '../pi-session-data.js'

/** pi session entry 形态的失败 attempt（handleRunFailure failureMessage）。 */
function errorMessageEntry(id: string, errorMessage: string): PiSessionEntry {
  return {
    type: 'message',
    id,
    parentId: null,
    timestamp: '2026-08-19T10:00:01.000Z',
    message: {
      role: 'assistant',
      content: [{ type: 'text', text: '' }],
      api: 'openai-completions',
      provider: 'mockllm',
      model: 'm-1',
      usage: { input: 0, output: 0 },
      stopReason: 'error',
      errorMessage,
      timestamp: 1000,
    },
  } as unknown as PiSessionEntry
}

function contextEditEntry(id: string, targetId: string): PiSessionEntry {
  return {
    type: 'context_edit',
    id,
    parentId: null,
    timestamp: '2026-08-19T10:00:02.000Z',
    targetId,
    replacement: null,
  } as unknown as PiSessionEntry
}

function successMessageEntry(id: string, text: string): PiSessionEntry {
  return {
    type: 'message',
    id,
    parentId: null,
    timestamp: '2026-08-19T10:00:03.000Z',
    message: {
      role: 'assistant',
      content: [{ type: 'text', text }],
      api: 'openai-completions',
      provider: 'mockllm',
      model: 'm-1',
      usage: { input: 0, output: 0 },
      stopReason: 'stop',
      timestamp: 3000,
    },
  } as unknown as PiSessionEntry
}

const baseEntries: PiSessionEntry[] = [
  {
    type: 'message',
    id: 'e-user',
    parentId: null,
    timestamp: '2026-08-19T10:00:00.000Z',
    message: { role: 'user', content: [{ type: 'text', text: 'hi' }], timestamp: 900 },
  } as unknown as PiSessionEntry,
  errorMessageEntry('E1', 'Request failed with status 429'),
  contextEditEntry('ce-1', 'E1'),
  successMessageEntry('E2', 'done'),
]

describe('context_edit 贯通持久化重放链（方案 A reload 侧）', () => {
  it('mapSessionEntries：context_edit 透传为 wire 伪角色 contextEdit（不丢弃）', () => {
    const { messages, entryIds } = mapSessionEntries(baseEntries)
    // message×3 + context_edit×1（此前 default 分支丢弃 → 3 条）
    expect(messages).toHaveLength(4)
    expect(entryIds).toHaveLength(4)
    const ce = messages[2] as { role?: unknown; targetId?: unknown; replacement?: unknown }
    expect(ce.role).toBe('contextEdit')
    expect(ce.targetId).toBe('E1')
    expect(ce.replacement).toBeNull()
    expect(entryIds[2]).toBe('ce-1')
  })

  it('liftHistoryToEntries：contextEdit 伪角色还原为专用 context_edit entry', () => {
    const { messages, entryIds } = mapSessionEntries(baseEntries)
    const entries = liftHistoryToEntries(messages, entryIds)
    const ce = entries.find((e) => e.type === 'context_edit')
    expect(ce).toBeDefined()
    expect(ce && 'targetId' in ce ? ce.targetId : undefined).toBe('E1')
    expect(ce?.id).toBe('ce-1')
  })

  it('convertPiHistory：被省略的 error message 标记 retryOmitted，成功回复在列', () => {
    const { messages, entryIds } = mapSessionEntries(baseEntries)
    const converted = convertPiHistory(messages, entryIds)
    expect(converted).toHaveLength(3)
    const omitted = converted.find((m) => m.piEntryId === 'E1')
    expect(omitted?.status).toBe('error')
    expect(omitted?.retryOmitted).toBe(true)
    expect(omitted?.error).toBe('Request failed with status 429')
    const ok = converted.find((m) => m.piEntryId === 'E2')
    expect(ok?.status).toBe('complete')
    expect(ok?.retryOmitted).toBeUndefined()
  })

  it('rebuildHistoryFromEntries 端到端：同链路透传（segments sidecar null 降级形态）', () => {
    const { messages } = rebuildHistoryFromEntries(baseEntries, null)
    const omitted = messages.find((m) => m.piEntryId === 'E1')
    expect(omitted?.retryOmitted).toBe(true)
    const ok = messages.find((m) => m.piEntryId === 'E2')
    expect(ok?.status).toBe('complete')
  })

  it('重试耗尽形态（末条 error 无 context_edit）：末条保持 status error 无标记', () => {
    const exhausted: PiSessionEntry[] = [
      baseEntries[0]!,
      errorMessageEntry('E1', 'Request failed with status 429'),
      contextEditEntry('ce-1', 'E1'),
      errorMessageEntry('E2', 'Request failed with status 500'),
    ]
    const { messages } = rebuildHistoryFromEntries(exhausted, null)
    const last = messages.find((m) => m.piEntryId === 'E2')
    expect(last?.status).toBe('error')
    expect(last?.retryOmitted).toBeUndefined()
    expect(last?.error).toBe('Request failed with status 500')
  })
})
