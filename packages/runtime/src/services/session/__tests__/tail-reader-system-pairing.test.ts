/**
 * [m5] system 行与待确认项配对：pi 1.8.0 工具集变更 system 消息逐条发 message_end
 * （agent-loop runAgentLoop 对 declareToolChanges 产物逐条 emit），尾读器先按角色+摘要
 * 配对（带 key 的确认，帧序与四 role 一致），未命中才是真静默追加面（立即确认）；
 * 行先落地已确认、message_end 后到的倒序形态经 recentLines 幂等确认收口（带 key 重发
 * 同序号，core 规则 2 幂等）。
 */
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TailReader } from '../tail-reader.js'
import type { TailReaderDeps } from '../tail-reader-types.js'

const SID = '44444444-4444-4444-8444-444444444444'
let root: string

afterEach(() => {
  if (root !== undefined) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  vi.restoreAllMocks()
})

function systemEntry(id: string, parentId: string | null, text: string): Record<string, unknown> {
  return { type: 'message', id, parentId, timestamp: 't', message: { role: 'system', content: [{ type: 'text', text }], timestamp: 1 } }
}

function writeSessionFile(...lines: unknown[]): string {
  root = mkdtempSync(join(tmpdir(), 'taiji-tail-system-pair-'))
  mkdirSync(root, { recursive: true })
  const file = join(root, `${SID}.jsonl`)
  writeFileSync(file, lines.map((value) => `${JSON.stringify(value)}\n`).join(''))
  return file
}

function makeReader(file: string): { reader: TailReader; sent: Array<{ type: string; payload: Record<string, unknown> }> } {
  const sent: Array<{ type: string; payload: Record<string, unknown> }> = []
  const deps: TailReaderDeps = {
    resolveFile: () => file,
    send: (_sid, frame) => { sent.push(frame as { type: string; payload: Record<string, unknown> }) },
    instance: 'system-pair-test',
    isActive: () => false,
  }
  return { reader: new TailReader(SID, deps), sent }
}

describe('[m5] system 行 × 待确认项配对', () => {
  it('正序：message_end{system} 先到 → system 行配对，确认帧带 key（不再占队头到回合结束）', () => {
    const header = JSON.stringify({ type: 'session', version: 3, id: SID, timestamp: 't', cwd: root })
    const file = writeSessionFile(JSON.parse(header), systemEntry('sys-1', null, 'tools changed'))
    const { reader, sent } = makeReader(file)
    // live message_end{system}（pi 工具集变更面）
    reader.observeFrame({
      type: 'message.message_end',
      payload: { sessionId: SID, key: 'sys-live-1', entry: systemEntry('sys-1', null, 'tools changed') },
    } as never)
    reader.tick()
    // 配对确认：带 key + ordinal + entry（帧序与四 role 一致）
    const paired = sent.find((f) => f.type === 'message.message_end' && typeof f.payload['ordinal'] === 'number')
    expect(paired).toBeDefined()
    expect(paired?.payload['key']).toBe('sys-live-1')
    expect(paired?.payload['entryId']).toBe('sys-1')
    // 无静默确认残留（该 entry 只有一帧）
    expect(sent.filter((f) => f.type === 'message.entry_appended' && f.payload['entryId'] === 'sys-1')).toHaveLength(0)
  })

  it('真静默追加面（无 live message_end）：system 行立即确认，既有语义保留', () => {
    // 初始化不确认存量行（游标直接到 EOF，历史由快照承载）——行须在初始化后追加才走 tick 确认
    const header = JSON.stringify({ type: 'session', version: 3, id: SID, timestamp: 't', cwd: root })
    const file = writeSessionFile(JSON.parse(header))
    const { reader, sent } = makeReader(file)
    reader.tick() // 初始化基线（header-only，游标到 EOF）
    appendFileSync(file, `${JSON.stringify(systemEntry('sys-silent', null, 'system prompt'))}\n`)
    reader.tick()
    const confirmed = sent.find((f) => f.type === 'message.entry_appended' && f.payload['entryId'] === 'sys-silent')
    expect(confirmed).toBeDefined()
    expect(confirmed?.payload['key']).toBeUndefined()
  })

  it('倒序：system 行先落地立即确认 → message_end 后到，幂等确认带 key 收口待确认项', () => {
    const header = JSON.stringify({ type: 'session', version: 3, id: SID, timestamp: 't', cwd: root })
    const file = writeSessionFile(JSON.parse(header))
    const { reader, sent } = makeReader(file)
    reader.tick() // 初始化基线（header-only，游标到 EOF）
    // 行先落地（初始化后追加）：无待确认 → 立即确认（无 key）
    appendFileSync(file, `${JSON.stringify(systemEntry('sys-late', null, 'tools changed late'))}\n`)
    reader.tick()
    expect(sent.find((f) => f.type === 'message.entry_appended' && f.payload['entryId'] === 'sys-late')).toBeDefined()
    // message_end 后到 → 观测进待确认队列，下一拍 recentLines 幂等确认（带 key 重发同序号）
    reader.observeFrame({
      type: 'message.message_end',
      payload: { sessionId: SID, key: 'sys-live-late', entry: systemEntry('sys-late', null, 'tools changed late') },
    } as never)
    reader.drainPending()
    const keyed = sent.filter((f) => f.type === 'message.message_end' && f.payload['key'] === 'sys-live-late')
    expect(keyed).toHaveLength(1)
    expect(keyed[0]?.payload['ordinal']).toBe(1)
    expect(keyed[0]?.payload['entryId']).toBe('sys-late')
    // 待确认队列清空（不再占队头到回合结束）
    expect(reader.dump().pending).toHaveLength(0)
  })
})
