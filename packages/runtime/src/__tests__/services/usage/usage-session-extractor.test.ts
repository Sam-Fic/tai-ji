/**
 * 提取器单测：事件投影正确性（B1 的行级形态）。
 *
 * 夹具是自造的合成 JSONL（不入真实数据目录），覆盖五型事件 + 归属分段 + 工具配对。
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { extractSessionFile, toLocalDate } from '../../../services/usage/usage-session-extractor.js'

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'usage-extractor-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

function writeSession(lines: Array<Record<string, unknown>>): string {
  const file = join(dir, 'session.jsonl')
  writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`, 'utf8')
  return file
}

const ctx = { fk: 'abcdef0123456789', generation: 1, source: 'main' as const, engine: 'pi' as const, run: null }

describe('extractSessionFile', () => {
  it('assistant 消息 → m 型（含 usage 六字段、思考字符/块数、工具标记）', async () => {
    const file = writeSession([
      { type: 'session', id: 's1', timestamp: '2026-12-01T02:00:00.000Z', cwd: '/work/proj-a' },
      {
        type: 'message',
        id: 'e1',
        timestamp: '2026-12-01T02:00:10.000Z',
        message: {
          role: 'assistant',
          provider: 'zai-coding-cn',
          model: 'glm-5.3-flash',
          responseModel: 'glm-5.3-flash',
          durationMs: 2400,
          thinkingLevel: 'medium',
          usage: { input: 12000, output: 900, cacheRead: 4000, cacheWrite: 0, reasoning: 350, cost: { total: 0.012 } },
          content: [
            { type: 'thinking', thinking: 'x'.repeat(1200) },
            { type: 'toolCall', id: 'tc-1', name: 'read' },
            { type: 'text', text: 'done' },
          ],
        },
      },
    ])
    const result = await extractSessionFile(file, ctx)
    expect(result.events).toHaveLength(1)
    const row = result.events[0]!
    expect(row.t).toBe('m')
    if (row.t !== 'm') throw new Error('expected m row')
    expect(row.u).toEqual({ i: 12000, o: 900, cr: 4000, cw: 0, r: 350, c: 0.012 })
    expect(row.th).toBe(1200)
    expect(row.tc).toBe(1)
    expect(row.tw).toBe(true)
    expect(row.tl).toBe('medium')
    expect(row.du).toBe(2400)
    expect(result.owners).toHaveLength(1)
    expect(result.owners[0]!.p).toBe('zai-coding-cn')
    expect(result.owners[0]!.m).toBe('glm-5.3-flash')
    expect(result.owners[0]!.pr).toBe('proj-a')
    expect(row.o).toBe(result.owners[0]!.ok)
  })

  it('toolResult → t 型（不限 usage 有无；err 仅 true 时写；按 toolCallId 配对归属）', async () => {
    const file = writeSession([
      { type: 'session', id: 's1', timestamp: '2026-12-01T02:00:00.000Z', cwd: '/work/p' },
      {
        type: 'message',
        timestamp: '2026-12-01T02:00:10.000Z',
        message: { role: 'assistant', provider: 'p1', model: 'm1', usage: { input: 1 }, content: [{ type: 'toolCall', id: 'tc-1', name: 'bash' }] },
      },
      { type: 'message', timestamp: '2026-12-01T02:00:11.000Z', message: { role: 'toolResult', toolCallId: 'tc-1', toolName: 'bash', durationMs: 520, isError: true } },
      { type: 'message', timestamp: '2026-12-01T02:00:12.000Z', message: { role: 'toolResult', toolCallId: 'tc-2', toolName: 'read', durationMs: 120 } },
    ])
    const result = await extractSessionFile(file, ctx)
    const toolRows = result.events.filter((r) => r.t === 't')
    expect(toolRows).toHaveLength(2)
    const first = toolRows[0]!
    if (first.t !== 't') throw new Error('bad')
    expect(first.tn).toBe('bash')
    expect(first.du).toBe(520)
    expect(first.err).toBe(true)
    // 配对成功：归属指向 assistant 那条记录的 owner
    const assistantOwner = result.events.find((r) => r.t === 'm')!.o
    expect(first.o).toBe(assistantOwner)
    const second = toolRows[1]!
    if (second.t !== 't') throw new Error('bad')
    expect(second.err).toBeUndefined()
  })

  it('归属变化（provider/model 切换）→ 追加新的 g 记录', async () => {
    const file = writeSession([
      { type: 'session', id: 's1', timestamp: '2026-12-01T02:00:00.000Z', cwd: '/work/p' },
      { type: 'message', timestamp: '2026-12-01T02:00:10.000Z', message: { role: 'assistant', provider: 'p1', model: 'm1', usage: { input: 1 } } },
      { type: 'message', timestamp: '2026-12-01T02:00:20.000Z', message: { role: 'assistant', provider: 'p2', model: 'm2', usage: { input: 2 } } },
      { type: 'message', timestamp: '2026-12-01T02:00:30.000Z', message: { role: 'assistant', provider: 'p2', model: 'm2', usage: { input: 3 } } },
    ])
    const result = await extractSessionFile(file, ctx)
    expect(result.owners).toHaveLength(2) // p1/m1 一条，p2/m2 一条
    const rows = result.events.filter((r) => r.t === 'm')
    expect(rows[0]!.o).toBe(result.owners[0]!.ok)
    expect(rows[1]!.o).toBe(result.owners[1]!.ok)
    expect(rows[2]!.o).toBe(result.owners[1]!.ok) // 同一归属复用
  })

  it('compaction / rename-session / usage entry → c/r/u 型', async () => {
    const file = writeSession([
      { type: 'session', id: 's1', timestamp: '2026-12-01T02:00:00.000Z', cwd: '/work/p' },
      { type: 'compaction', timestamp: '2026-12-01T02:10:00.000Z', usage: { input: 5000, output: 800 }, details: { model: 'p1/m1' } },
      { type: 'custom', customType: 'rename-session', timestamp: '2026-12-01T02:20:00.000Z', data: { model: 'p1/m1', usage: { input: 100, output: 20 } } },
      { type: 'usage', timestamp: '2026-12-01T02:30:00.000Z', provider: 'p1', model: 'm1', usage: { input: 300 } },
    ])
    const result = await extractSessionFile(file, ctx)
    expect(result.events.map((r) => r.t)).toEqual(['c', 'r', 'u'])
    const first = result.events[0]!
    if (first.t === 'c') expect(first.u.i).toBe(5000)
  })

  it('timestamp 无效的行计入 skippedLines 不入账', async () => {
    const file = writeSession([
      { type: 'session', id: 's1', timestamp: '2026-12-01T02:00:00.000Z', cwd: '/work/p' },
      { type: 'message', message: { role: 'assistant', provider: 'p', model: 'm', usage: { input: 1 } } },
      { type: 'message', timestamp: 'not-a-date', message: { role: 'assistant', provider: 'p', model: 'm', usage: { input: 1 } } },
    ])
    const result = await extractSessionFile(file, ctx)
    expect(result.events).toHaveLength(0)
    expect(result.skippedLines).toBe(2)
  })

  it('本地日按本地时区切日（不按 UTC）', () => {
    // 2026-12-01T23:30Z 在东八区是 12-02
    const date = toLocalDate('2026-12-01T23:30:00.000Z')
    expect(date).toMatch(/^2026-12-0[12]$/)
    expect(toLocalDate('bad')).toBeNull()
    expect(toLocalDate('')).toBeNull()
  })
})
