/** @real-impl src/infra/pi/subagent-tee.ts, src/infra/pi/session-store.ts */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { extractMainSessionId, isSubagentVirtualId, subagentVirtualId } from '@taiji/shared'
import type { ServerMessage } from '@taiji/shared'
import { SubagentStreamHub, SubagentTee, TEE_MAX_CONSECUTIVE_FAILURES } from '../../../../infra/pi/subagent-tee.js'
import { parseSubagentRawStdoutPayload } from '../../../../infra/pi/raw-stdout-payload.js'
import { PiSessionStore } from '../../../../infra/pi/session-store.js'
import { replayEntries } from '../../../../../../core/src/domain/chat/apply-entry.js'
import type { PiToolCallEntryForm } from '@taiji/shared'
import { getHistoryFromFilePath } from '../../../session-history.js'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeCollectingHub } from './subagent-tee-units.test.js'




/** 收集型 hub 装配（published 数组 + 直推 publish——metrics 重复块消重收敛）。 */
function payloadOf(lines: unknown[], subagentId = 'rec-1') {
  return { subagentId, lines: lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))) }
}


describe('subagent-tee', () => {

  function createTee() {
    const published: Array<{ sid: string; msg: ServerMessage }> = []
    const publish = vi.fn((sid: string, msg: ServerMessage) => {
      published.push({ sid, msg })
    })
    const tee = new SubagentTee({ mainSessionId: 'main-1', subagentId: 'rec-1', publish })
    return { tee, publish, published }
  }

  function feedLines(tee: SubagentTee, lines: unknown[]): void {
    tee.feed(payloadOf(lines))
  }

  function entryFrames(published: Array<{ sid: string; msg: ServerMessage }>) {
    return published
      .filter((p) => p.msg.type === 'session.subagentEntriesAppended')
      .map((p) => p.msg.payload as { sessionId: string; subagentId: string; model?: string; entries: Array<{ type: string; [k: string]: unknown }> })
  }


  /** 断言 chunk 帧序列（msgSeq/deltaSeq/delta 三元组——metrics 重复块消重收敛）。 */
  function expectChunkSeq(published: Array<{ sid: string; msg: ServerMessage }>, rows: Array<[number, number, string]>): void {
    expect(chunkFrames(published).map((c) => [c.msgSeq, c.deltaSeq, c.delta])).toEqual(rows)
  }

  function deltaFrames(published: Array<{ sid: string; msg: ServerMessage }>) {
    return published
      .filter((p) => p.msg.type === 'subagent.stream_delta')
      .map((p) => p.msg.payload as { sessionId: string; subagentId: string; lines: string[] | undefined; msgSeq?: number })
  }


  function chunkFrames(published: Array<{ sid: string; msg: ServerMessage }>) {
    return published
      .filter((p) => p.msg.type === 'subagent.stream_chunk')
      .map((p) => p.msg.payload as { sessionId: string; subagentId: string; msgSeq: number; deltaSeq: number; delta: string })
  }

  describe('SubagentTee entry 化产出', () => {
    it('message_end → session.subagentEntriesAppended（bus key = 主 sid，payload 归属主 sid + subagentId）', () => {
      const { tee, published } = createTee()
      feedLines(tee, [
        { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }], timestamp: 123 } },
      ])
      const frames = entryFrames(published)
      expect(frames).toHaveLength(1)
      expect(frames[0].sessionId).toBe('main-1')
      expect(frames[0].subagentId).toBe('rec-1')
      expect(frames[0].entries).toHaveLength(1)
      expect(frames[0].entries[0].type).toBe('message')
      expect(published.find((p) => p.msg.type === 'session.subagentEntriesAppended')?.sid).toBe('main-1')
    })
  })

  describe('SubagentTee stream_chunk 增量契约（B2 subagent-stream-chunk §4.2）', () => {
    it('text_delta → stream_chunk：delta 原样转发 + 双序号（msgSeq 从 1 起、deltaSeq per-message 从 0）+ 虚拟分区归属', () => {
      const { tee, published } = createTee()
      feedLines(tee, [
        { type: 'message_start' },
        { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'hello ' } },
        { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'world' } },
      ])
      const chunks = chunkFrames(published)
      expect(chunks).toHaveLength(2)
      const virtualId = subagentVirtualId('main-1', 'rec-1')
      expect(chunks.every((c) => c.sessionId === virtualId)).toBe(true)
      expect(chunks.every((c) => c.subagentId === 'rec-1')).toBe(true)
      expect(chunks[0]).toMatchObject({ msgSeq: 1, deltaSeq: 0, delta: 'hello ' })
      expect(chunks[1]).toMatchObject({ msgSeq: 1, deltaSeq: 1, delta: 'world' })
    })

    it('R 路径不再产生携带 lines 全文的 stream_delta：中间态零全量帧，stream_delta 仅剩定稿清除（lines undefined + additive msgSeq）', () => {
      const { tee, published } = createTee()
      feedLines(tee, [
        { type: 'message_start' },
        { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'a' } },
        { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'a' }] } },
        { type: 'message_start' },
        { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'b' } },
      ])
      const deltas = deltaFrames(published)
      expect(deltas).toHaveLength(1)
      expect(deltas[0].lines).toBeUndefined()
      expect(deltas[0].msgSeq).toBe(1)
      expectChunkSeq(published, [[1,0,'a'], [2,0,'b']])
    })

    it('text_delta chunk publish 抛错：单事件隔离丢弃，textAccumulated 与 deltaSeq 保持配对（拉取回放无孤儿 delta）', () => {
      const { tee, publish, published } = createTee()
      feedLines(tee, [
        { type: 'message_start' },
        { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'a' } },
      ])
      publish.mockImplementationOnce(() => {
        throw new Error('bus down')
      })
      feedLines(tee, [{ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'ORPHAN' } }])
      feedLines(tee, [{ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'b' } }])
      expectChunkSeq(published, [[1,0,'a'], [1,1,'b']])
      expect(tee.getStreamState()).toEqual({ found: true, msgSeq: 1, lastDeltaSeq: 1, lines: ['ab'] })
    })

    it('user/toolResult message_end 不发清除帧、user message_start 不递进 msgSeq（msgSeq 只数 assistant 消息）', () => {
      const { tee, published } = createTee()
      feedLines(tee, [
        { type: 'message_end', message: { role: 'user', content: [{ type: 'text', text: 'q' }], timestamp: 1 } },
        { type: 'message_start' },
        { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'a1' } },
      ])
      expect(deltaFrames(published)).toHaveLength(0)
      expectChunkSeq(published, [[1, 0, 'a1']])
      feedLines(tee, [
        { type: 'message_end', message: { role: 'toolResult', content: [{ type: 'text', text: 'r' }], toolCallId: 'tc-1', timestamp: 2 } },
        { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'a2' } },
      ])
      expect(deltaFrames(published)).toHaveLength(0)
      expect(chunkFrames(published).map((c) => [c.msgSeq, c.deltaSeq, c.delta])).toEqual([
        [1, 0, 'a1'],
        [1, 1, 'a2'],
      ])
    })
  })

  describe('SubagentTee 状态查询入口 getStreamState（B2 §4.2，session.getSubagentStreamState 数据源）', () => {
    it('未开始 / 已定稿 / dispose 后：found=false，其余字段恒 0/0/[]', () => {
      const { tee } = createTee()
      expect(tee.getStreamState()).toEqual({ found: false, msgSeq: 0, lastDeltaSeq: 0, lines: [] })
      feedLines(tee, [
        { type: 'message_start' },
        { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'x' } },
        { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'x' }] } },
      ])
      expect(tee.getStreamState()).toEqual({ found: false, msgSeq: 0, lastDeltaSeq: 0, lines: [] })
      tee.dispose()
      expect(tee.getStreamState()).toEqual({ found: false, msgSeq: 0, lastDeltaSeq: 0, lines: [] })
    })

    it('进行中流：同步读三元组 (msgSeq, lastDeltaSeq 水位, lines 累积全文 split 形态)', () => {
      const { tee } = createTee()
      feedLines(tee, [{ type: 'message_start' }])
      expect(tee.getStreamState()).toEqual({ found: true, msgSeq: 1, lastDeltaSeq: -1, lines: [''] })
      feedLines(tee, [
        { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '入口是 main.ts\n导出' } },
        { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: ' main 函数' } },
      ])
      expect(tee.getStreamState()).toEqual({
        found: true,
        msgSeq: 1,
        lastDeltaSeq: 1,
        lines: ['入口是 main.ts', '导出 main 函数'],
      })
      feedLines(tee, [
        { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'x' }] } },
        { type: 'message_start' },
        { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'y' } },
      ])
      expect(tee.getStreamState()).toEqual({ found: true, msgSeq: 2, lastDeltaSeq: 0, lines: ['y'] })
    })
  })

  describe('SubagentTee 隔离与放弃', () => {
    it('单事件坏行丢弃不连坐：后续好事件照常产出', () => {
      const { tee, published } = createTee()
      tee.feed(payloadOf(['this is not json']))
      feedLines(tee, [
        { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } },
      ])
      expect(entryFrames(published)).toHaveLength(1)
      expect(tee.abandoned).toBe(false)
    })

    it('非对象/无 type 的 JSON 行同样隔离丢弃', () => {
      const { tee } = createTee()
      tee.feed(payloadOf(['42', '"str"', 'null', '{}']))
      expect(tee.abandoned).toBe(false)
    })

    it(`连续 ${TEE_MAX_CONSECUTIVE_FAILURES} 失败 → 放弃 tee 分支 + degraded 置位（无边界残帧忽略，assistant message_start 恢复）`, () => {
      const { tee, published } = createTee()
      for (let i = 0; i < TEE_MAX_CONSECUTIVE_FAILURES; i++) {
        tee.feed(payloadOf([`bad line ${i}`]))
      }
      expect(tee.abandoned).toBe(true)
      expect(tee.degraded).toBe(true)
      expect(tee.getStreamState()).toEqual({ found: false, msgSeq: 0, lastDeltaSeq: 0, lines: [], degraded: true })
      feedLines(tee, [
        { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'after' }] } },
      ])
      expect(entryFrames(published)).toHaveLength(0)
      expect(tee.degraded).toBe(true)
      feedLines(tee, [
        { type: 'message_start', message: { role: 'assistant', content: [], timestamp: 10 } },
        { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'after' }] } },
      ])
      expect(tee.abandoned).toBe(false)
      expect(tee.degraded).toBe(false)
      expect(entryFrames(published)).toHaveLength(1)
    })

    it('失败计数是连续语义：好坏交替永不放弃', () => {
      const { tee } = createTee()
      for (let i = 0; i < TEE_MAX_CONSECUTIVE_FAILURES + 10; i++) {
        tee.feed(payloadOf(['bad']))
        feedLines(tee, [
          { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: String(i) }] } },
        ])
      }
      expect(tee.abandoned).toBe(false)
    })

    it('空行不进翻译、不计失败', () => {
      const { tee, published } = createTee()
      tee.feed(payloadOf(['', '   ',]))
      feedLines(tee, [
        { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'x' }] } },
      ])
      expect(tee.abandoned).toBe(false)
      expect(entryFrames(published)).toHaveLength(1)
    })

    it(`连续 ${TEE_MAX_CONSECUTIVE_FAILURES} 失败放弃 → 发一次 session.subagentStreamDegraded（observability）；放弃态遇上游标记帧不发 resync（死流不驱动前端重拉）`, () => {
      const { tee, published } = createTee()
      for (let i = 0; i < TEE_MAX_CONSECUTIVE_FAILURES; i++) tee.feed(payloadOf([`bad line ${i}`]))
      expect(published.filter((p) => p.msg.type === 'session.subagentStreamDegraded')).toHaveLength(1)
      published.length = 0
      tee.feed({ subagentId: 'rec-1', lines: [], degraded: true })
      expect(published).toHaveLength(0)
      expect(tee.getStreamState()).toEqual({ found: false, msgSeq: 0, lastDeltaSeq: 0, lines: [], degraded: true })
    })

    it('dispose 幂等，dispose 后 feed no-op', () => {
      const { tee, published } = createTee()
      tee.dispose()
      tee.dispose()
      feedLines(tee, [
        { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'x' }] } },
      ])
      expect(published).toHaveLength(0)
    })
  })

  describe('SubagentTee toolResult entry 全量透传（不在此层截断）', () => {
    it('大 payload tool result（含 image 块 + details）全量透传，结构字段与内容无损', () => {
      const { tee, published } = createTee()
      const big = 'x'.repeat(256 * 1024 + 4096)
      const img = { type: 'image', data: 'aGVsbG8taW1hZ2U=', mimeType: 'image/png' }
      feedLines(tee, [
        {
          type: 'tool_execution_end',
          toolCallId: 'tc-big',
          toolName: 'codemode',
          result: { content: [{ type: 'text', text: big }, img], details: { calls: [{ id: 'n1', name: 'read' }] } },
          isError: false,
        },
      ])
      const frames = entryFrames(published)
      expect(frames).toHaveLength(1)
      const entry = frames[0].entries[0] as unknown as {
        message: { role: string; content: Array<{ type: string; text?: string; data?: string }>; toolCallId: string; details?: unknown }
      }
      expect(entry.message.role).toBe('toolResult')
      expect(entry.message.toolCallId).toBe('tc-big')
      expect(entry.message.content).toHaveLength(2)
      expect(entry.message.content[0].text).toBe(big)
      expect(entry.message.content[1]).toEqual(img)
      expect(entry.message.details).toEqual({ calls: [{ id: 'n1', name: 'read' }] })
    })

    it('纯文本 tool result 原样透传', () => {
      const { tee, published } = createTee()
      feedLines(tee, [
        { type: 'tool_execution_end', toolCallId: 'tc-ok', toolName: 'read', result: { content: [{ type: 'text', text: 'small body' }] }, isError: false },
      ])
      const entry = entryFrames(published)[0].entries[0] as unknown as { message: { content: Array<{ type: string; text: string }> } }
      expect(entry.message.content[0].text).toBe('small body')
    })
  })

  describe('btw 线归属的键中段（M1-a 键中段位约定）', () => {
    it('mainSessionId=btw 线 session id：构造不 throw；键 = subagent:<线id>:<subagentId> 三段式；bus 路由键同值', () => {
      const published: Array<{ sid: string; msg: ServerMessage }> = []
      const publish = vi.fn((sid: string, msg: ServerMessage) => { published.push({ sid, msg }) })
      const lineId = 'line-rt-b1'
      expect(() => new SubagentTee({ mainSessionId: lineId, subagentId: 'rec-b1', publish })).not.toThrow()
      const tee = new SubagentTee({ mainSessionId: lineId, subagentId: 'rec-b1', publish })
      feedLines(tee, [
        { type: 'message_start' },
        { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'hi' } },
      ])
      const chunks = chunkFrames(published)
      expect(chunks).toHaveLength(1)
      expect(chunks[0].sessionId).toBe(subagentVirtualId('line-rt-b1', 'rec-b1'))
      expect(isSubagentVirtualId(chunks[0].sessionId)).toBe(true)
      expect(extractMainSessionId(chunks[0].sessionId)).toBe('line-rt-b1')
      expect(published[0].sid).toBe(lineId)
      feedLines(tee, [{ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'x' }], timestamp: 1 } }])
      const entries = entryFrames(published)
      expect(entries[0].sessionId).toBe(lineId)
    })
  })

  describe('SubagentTee 上游丢批 → resync（subagent-live-stream-resync，直构）', () => {
  const startLine = (ts = 1): string => JSON.stringify({ type: 'message_start', message: { role: 'assistant', content: [], timestamp: ts } })
  const deltaLine = (delta: string): string => JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta } })
  const endLine = (text: string): string => JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }], timestamp: 1 } })
  const marker = (): { subagentId: string; lines: string[]; degraded: true } => ({ subagentId: 'rec-1', lines: [], degraded: true })

  function resyncFrames(published: Array<{ sid: string; msg: ServerMessage }>) {
    return published.filter((p) => p.msg.type === 'session.subagentStreamResync').map((p) => p.msg.payload)
  }

  it('标记帧 → resync 帧（gap 0/0，sid = 主会话）+ 帧状态复位 found:false；resyncing 期 user/toolResult message_start 不退出，assistant message_start 退出并恢复 live', () => {
    const { tee, published } = createTee()
    feedLines(tee, [JSON.parse(startLine()), JSON.parse(deltaLine('前'))])
    expect(chunkFrames(published)).toHaveLength(1)

    tee.feed(marker())
    expect(resyncFrames(published)).toEqual([{ sessionId: 'main-1', subagentId: 'rec-1', gapFromSeq: 0, gapToSeq: 0 }])
    expect(published.find((p) => p.msg.type === 'session.subagentStreamResync')?.sid).toBe('main-1')
    expect(tee.getStreamState()).toEqual({ found: false, msgSeq: 0, lastDeltaSeq: 0, lines: [] })
    expect(tee.degraded).toBe(false)

    // user / toolResult 的 message_start（翻译层产 noop）不退出 resyncing：后续 delta 仍被跳过
    feedLines(tee, [
      { type: 'message_start', message: { role: 'user', content: [] } },
      { type: 'message_start', message: { role: 'toolResult', content: [] } },
      { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '不应上屏' } },
    ])
    expect(chunkFrames(published)).toHaveLength(1)
    expect(resyncFrames(published)).toHaveLength(1)

    // assistant message_start 退出 resyncing：补发同区间 resync 帧 + 后续 delta 恢复发布
    feedLines(tee, [JSON.parse(startLine(2)), JSON.parse(deltaLine('恢复'))])
    expect(resyncFrames(published)).toHaveLength(2)
    expect(chunkFrames(published).map((c) => [c.msgSeq, c.deltaSeq, c.delta])).toEqual([[1, 0, '前'], [2, 0, '恢复']])
  })

  it('resync 保留 msgSeq（前端面向序号接续，不与定稿水位碰撞）；重复标记帧幂等；dispose 后 no-op', () => {
    const { tee, published } = createTee()
    feedLines(tee, [JSON.parse(startLine()), JSON.parse(deltaLine('a'))])
    expect(tee.getStreamState()).toEqual({ found: true, msgSeq: 1, lastDeltaSeq: 0, lines: ['a'] })

    tee.feed(marker())
    tee.feed(marker()) // 幂等：不抛错、状态不变（仍 resyncing，不叠帧以外的副作用）
    expect(tee.getStreamState()).toEqual({ found: false, msgSeq: 0, lastDeltaSeq: 0, lines: [] })
    expect(tee.resyncing).toBe(true)

    feedLines(tee, [JSON.parse(startLine()), JSON.parse(deltaLine('b'))])
    expect(tee.getStreamState()).toEqual({ found: true, msgSeq: 2, lastDeltaSeq: 0, lines: ['b'] })

    // 恢复后可再次 resync（二次丢批）；dispose 后 resync no-op（不复活）
    tee.feed(marker())
    expect(tee.getStreamState()).toEqual({ found: false, msgSeq: 0, lastDeltaSeq: 0, lines: [] })
    tee.dispose()
    const before = published.length
    tee.feed(marker())
    expect(published).toHaveLength(before)
  })

  it('中段丢批后 assistant message_end 是退出边界：消费 entry 入 live + 补发 resync 帧（前端可再次重拉补齐落盘 entry）', () => {
    const { tee, published } = createTee()
    feedLines(tee, [JSON.parse(startLine()), JSON.parse(deltaLine('前半'))])
    tee.feed(marker())
    feedLines(tee, [JSON.parse(deltaLine('后半'))]) // 跳过
    expect(entryFrames(published)).toHaveLength(0)
    feedLines(tee, [JSON.parse(endLine('前半后半'))])
    expect(entryFrames(published)).toHaveLength(1)
    expect(resyncFrames(published)).toHaveLength(2)
    expect(tee.resyncing).toBe(false)
    // 已退出：后续 assistant message_start 正常递进
    feedLines(tee, [JSON.parse(startLine())])
    expect(tee.getStreamState()).toEqual({ found: true, msgSeq: 2, lastDeltaSeq: -1, lines: [''] })
  })

  it('尾段丢批（无后续 message 边界）→ turn_end / agent_end 强制退出 resync 并补发 resync 帧', () => {
    const { tee, published } = createTee()
    feedLines(tee, [JSON.parse(startLine()), JSON.parse(deltaLine('前半'))])
    tee.feed(marker())
    feedLines(tee, [{ type: 'turn_end' }])
    expect(resyncFrames(published)).toHaveLength(2)
    expect(tee.resyncing).toBe(false)
    feedLines(tee, [{ type: 'agent_end' }, JSON.parse(startLine())])
    expect(resyncFrames(published)).toHaveLength(2)
    expect(tee.getStreamState()).toEqual({ found: true, msgSeq: 2, lastDeltaSeq: -1, lines: [''] })
  })
  })
})

describe('SubagentStreamHub', () => {
  it('feed：同 (mainSessionId, subagentId) 复用同一 tee（跨消息 msgSeq 连续）', () => {
    const { hub, published } = makeCollectingHub()
    hub.feed('main-1', payloadOf([
      { type: 'message_start' },
      { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'a' } },
    ], 'rec-1'))
    hub.feed('main-1', payloadOf([
      { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'a' }] } },
      { type: 'message_start' },
      { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'b' } },
    ], 'rec-1'))
    const chunks = published
      .filter((p) => p.msg.type === 'subagent.stream_chunk')
      .map((p) => (p.msg.payload as { msgSeq: number; deltaSeq: number; delta: string }))
    expect(chunks.map((c) => [c.msgSeq, c.deltaSeq, c.delta])).toEqual([
      [1, 0, 'a'],
      [2, 0, 'b'],
    ])
    hub.disposeAll()
  })

  it('getStreamStateByRecord：进行中三元组可拉取，disposeRecord 后 undefined', () => {
    const hub = new SubagentStreamHub({})
    hub.feed('main-1', payloadOf([
      { type: 'message_start' },
      { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'x' } },
    ], 'rec-1'))
    expect(hub.getStreamStateByRecord('main-1', 'rec-1')).toEqual({ found: true, msgSeq: 1, lastDeltaSeq: 0, lines: ['x'] })
    expect(hub.getStreamStateByRecord('main-1', 'rec-none')).toBeUndefined()
    hub.disposeRecord('main-1', 'rec-1')
    expect(hub.getStreamStateByRecord('main-1', 'rec-1')).toBeUndefined()
    expect(hub.recordCount).toBe(0)
  })

  it('getStreamStateByRecord 无匹配 → undefined（getSubagentStreamState 上层落 found:false 缺省）', () => {
    const hub = new SubagentStreamHub({})
    expect(hub.getStreamStateByRecord('main-x', 'rec-x')).toBeUndefined()
  })
})


describe('parseSubagentRawStdoutPayload', () => {
  it('合法载荷解析（含 mainSessionId / model / degraded / end 透传）', () => {
    expect(parseSubagentRawStdoutPayload({ subagentId: 'rec-1', lines: ['a', 'b'] })).toEqual({ subagentId: 'rec-1', lines: ['a', 'b'] })
    expect(parseSubagentRawStdoutPayload({ subagentId: 'sa-1', mainSessionId: 'm-1', lines: [], model: 'prov/m', degraded: true })).toEqual({
      subagentId: 'sa-1',
      mainSessionId: 'm-1',
      lines: [],
      model: 'prov/m',
      degraded: true,
    })
    expect(parseSubagentRawStdoutPayload({ subagentId: 'sa-1', mainSessionId: 'm-1', lines: [], end: true })).toEqual({
      subagentId: 'sa-1',
      mainSessionId: 'm-1',
      lines: [],
      end: true,
    })
  })

  it('畸形载荷 → undefined（subagentId 缺失/非法字符集 / lines 非字符串数组 / 可选字段非串）', () => {
    expect(parseSubagentRawStdoutPayload(undefined)).toBeUndefined()
    expect(parseSubagentRawStdoutPayload('str')).toBeUndefined()
    expect(parseSubagentRawStdoutPayload({ lines: [] })).toBeUndefined()
    expect(parseSubagentRawStdoutPayload({ subagentId: '', lines: [] })).toBeUndefined()
    expect(parseSubagentRawStdoutPayload({ subagentId: '../evil', lines: [] })).toBeUndefined()
    expect(parseSubagentRawStdoutPayload({ subagentId: 'a/b', lines: [] })).toBeUndefined()
    expect(parseSubagentRawStdoutPayload({ subagentId: 'a b', lines: [] })).toBeUndefined()
    expect(parseSubagentRawStdoutPayload({ subagentId: 'r', lines: 'x' })).toBeUndefined()
    expect(parseSubagentRawStdoutPayload({ subagentId: 'r', lines: [1, 2] })).toBeUndefined()
    expect(parseSubagentRawStdoutPayload({ subagentId: 'r', mainSessionId: '', lines: [] })).toBeUndefined()
    expect(parseSubagentRawStdoutPayload({ subagentId: 'r', model: '', lines: [] })).toBeUndefined()
  })
})


describe('subagent-live-reload equivalence（tee entry 帧 × getSubagentHistory 直读链，免真实 LLM）', () => {
  const MAIN_SID = 's-eq-subagent-main'
  const RECORD_ID = 'rec-eq-subagent-1'

  const CONVERSATION = {
    round1: {
      user: { text: '分析这个仓库的入口文件', timestamp: 1000 },
      assistantWithTool: {
        text: '先读取入口文件',
        toolCall: { id: 'tc-eq-subagent-1', name: 'read', arguments: { path: '/repo/src/main.ts' } },
        usage: { input: 120, output: 30 },
        stopReason: 'toolUse',
        timestamp: 1100,
      },
      toolResult: {
        toolCallId: 'tc-eq-subagent-1',
        toolName: 'read',
        text: 'export function main() { bootstrap() }',
        isError: false,
        timestamp: 1200,
      },
      summary: {
        text: '入口是 main.ts\n导出 main 函数',
        stopReason: 'end_turn',
        timestamp: 1300,
      },
    },
    round2: {
      user: { text: '再看看测试目录', timestamp: 2000 },
      reply: { text: '测试目录包含 3 个用例文件', stopReason: 'end_turn', timestamp: 2100 },
    },
  } as const

  function toSessionJsonlLines(): string[] {
    const c1 = CONVERSATION.round1
    const c2 = CONVERSATION.round2
    const line = (message: Record<string, unknown>): string =>
      JSON.stringify({ type: 'message', timestamp: new Date(Number(message.timestamp)).toISOString(), message })
    return [
      line({ role: 'user', content: [{ type: 'text', text: c1.user.text }], timestamp: c1.user.timestamp }),
      line({
        role: 'assistant',
        content: [
          { type: 'text', text: c1.assistantWithTool.text },
          { type: 'toolCall', ...c1.assistantWithTool.toolCall },
        ],
        usage: c1.assistantWithTool.usage,
        stopReason: c1.assistantWithTool.stopReason,
        timestamp: c1.assistantWithTool.timestamp,
      }),
      line({
        role: 'toolResult',
        toolCallId: c1.toolResult.toolCallId,
        toolName: c1.toolResult.toolName,
        content: [{ type: 'text', text: c1.toolResult.text }],
        isError: c1.toolResult.isError,
        timestamp: c1.toolResult.timestamp,
      }),
      line({
        role: 'assistant',
        content: [{ type: 'text', text: c1.summary.text }],
        stopReason: c1.summary.stopReason,
        timestamp: c1.summary.timestamp,
      }),
      line({ role: 'user', content: [{ type: 'text', text: c2.user.text }], timestamp: c2.user.timestamp }),
      line({
        role: 'assistant',
        content: [{ type: 'text', text: c2.reply.text }],
        stopReason: c2.reply.stopReason,
        timestamp: c2.reply.timestamp,
      }),
    ]
  }


  function toChildStdoutLines(): string[] {
    const c1 = CONVERSATION.round1
    const c2 = CONVERSATION.round2
    const msgStart = (ts: number): string =>
      JSON.stringify({ type: 'message_start', message: { role: 'assistant', content: [], timestamp: ts } })
    const deltas = (parts: string[]): string[] =>
      parts.map((d) => JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: d } }))
    return [
      JSON.stringify({ type: 'message_start', message: { role: 'user', content: [], timestamp: c1.user.timestamp } }),
      JSON.stringify({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text: c1.user.text }], timestamp: c1.user.timestamp } }),
      msgStart(c1.assistantWithTool.timestamp),
      ...deltas(['先读取', '入口文件']),
      JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_end', toolCall: { id: c1.assistantWithTool.toolCall.id }, contentIndex: 1 } }),
      JSON.stringify({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: c1.assistantWithTool.text },
            { type: 'toolCall', ...c1.assistantWithTool.toolCall },
          ],
          usage: c1.assistantWithTool.usage,
          stopReason: c1.assistantWithTool.stopReason,
          timestamp: c1.assistantWithTool.timestamp,
        },
      }),
      JSON.stringify({ type: 'tool_execution_start', toolCallId: c1.toolResult.toolCallId, toolName: c1.toolResult.toolName, args: { path: c1.assistantWithTool.toolCall.arguments.path } }),
      JSON.stringify({
        type: 'tool_execution_end',
        toolCallId: c1.toolResult.toolCallId,
        toolName: c1.toolResult.toolName,
        isError: c1.toolResult.isError,
        result: { content: [{ type: 'text', text: c1.toolResult.text }], details: null },
      }),
      JSON.stringify({
        type: 'message_end',
        message: {
          role: 'toolResult',
          toolCallId: c1.toolResult.toolCallId,
          toolName: c1.toolResult.toolName,
          isError: c1.toolResult.isError,
          content: [{ type: 'text', text: c1.toolResult.text }],
          timestamp: c1.toolResult.timestamp,
        },
      }),
      msgStart(c1.summary.timestamp),
      ...deltas(['入口是 main.ts\n导出', ' main 函数']),
      JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: c1.summary.text }], stopReason: c1.summary.stopReason, timestamp: c1.summary.timestamp } }),
      JSON.stringify({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text: c2.user.text }], timestamp: c2.user.timestamp } }),
      msgStart(c2.reply.timestamp),
      ...deltas(['测试目录包含 ', '3 个用例文件']),
      JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: c2.reply.text }], stopReason: c2.reply.stopReason, timestamp: c2.reply.timestamp } }),
    ]
  }

  let dir: string | null = null

  afterEach(async () => {
    if (dir) {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
      dir = null
    }
  })

  it('custom message 载荷 → tee entry 帧序列 replayEntries 产出 == JSONL 直读链产出（live ≡ reload 构造基础）', async () => {
    const frames: Array<{ sessionId: string; msg: ServerMessage }> = []
    const tee = new SubagentTee({
      mainSessionId: MAIN_SID,
      subagentId: RECORD_ID,
      publish: (sessionId, msg) => frames.push({ sessionId, msg }),
    })

    const lines = toChildStdoutLines()

    tee.feed(payloadOf(lines.slice(0, 5), RECORD_ID))
    tee.feed(payloadOf(lines.slice(5), RECORD_ID))

    const entryFrameList = frames.filter(
      (f): f is { sessionId: string; msg: ServerMessage & { payload: { entries: unknown[] } } } =>
        f.msg.type === 'session.subagentEntriesAppended',
    )
    const allEntries = entryFrameList.flatMap((f) => f.msg.payload.entries)
    expect(entryFrameList).toHaveLength(8)
    expect(allEntries).toHaveLength(8)
    const overlayForms = allEntries.filter(
      (e): e is PiToolCallEntryForm => (e as { type?: string }).type === 'toolCall',
    )
    expect(overlayForms).toHaveLength(1)
    expect(overlayForms[0]?.toolCallId).toBe('tc-eq-subagent-1')

    for (const f of entryFrameList) {
      expect(f.sessionId).toBe(MAIN_SID)
      expect(f.msg.type).toBe('session.subagentEntriesAppended')
    }

    const chunkFrames = frames.filter(
      (f): f is { sessionId: string; msg: ServerMessage & { payload: { msgSeq: number; deltaSeq: number; delta: string } } } =>
        f.msg.type === 'subagent.stream_chunk',
    )
    expect(chunkFrames.map((f) => [f.msg.payload.msgSeq, f.msg.payload.deltaSeq, f.msg.payload.delta])).toEqual([
      [1, 0, '先读取'],
      [1, 1, '入口文件'],
      [2, 0, '入口是 main.ts\n导出'],
      [2, 1, ' main 函数'],
      [3, 0, '测试目录包含 '],
      [3, 1, '3 个用例文件'],
    ])

    const clearFrames = frames.filter(
      (f) => f.msg.type === 'subagent.stream_delta',
    )
    expect(clearFrames).toHaveLength(3)

    expect(tee.getStreamState()).toEqual({ found: false, msgSeq: 0, lastDeltaSeq: 0, lines: [] })

    const liveEntries = allEntries.filter(
      (e): e is Parameters<typeof replayEntries>[0][number] => (e as { type?: string }).type !== 'toolCall',
    )
    expect(liveEntries).toHaveLength(7)
    const liveState = replayEntries(liveEntries)

    dir = await mkdtemp(join(tmpdir(), 'subagent-equiv-'))
    const filePath = join(dir, 'subagent-session.jsonl')
    await writeFile(filePath, toSessionJsonlLines().join('\n') + '\n', 'utf-8')
    const { messages: reloadMessages } = await getHistoryFromFilePath(filePath, new PiSessionStore())

    expect(liveState.messages).toEqual(reloadMessages)
    expect(replayEntries(liveEntries)).toEqual(liveState)
    expect(liveState.orphanToolResults).toHaveLength(0)
    expect(reloadMessages.map((m) => m.role)).toEqual(['user', 'assistant', 'assistant', 'user', 'assistant'])
    const withTool = reloadMessages[1]
    expect(withTool?.toolCalls?.[0]).toMatchObject({
      id: 'tc-eq-subagent-1',
      status: 'completed',
      output: 'export function main() { bootstrap() }',
    })

    tee.dispose()
  })

  it('流中拉取数据源形状（B2 失步/接入拉取占位）：getStreamState 同步读进行中三元组', () => {
    const tee = new SubagentTee({
      mainSessionId: MAIN_SID,
      subagentId: RECORD_ID,
      publish: () => {},
    })
    tee.feed(payloadOf([
      JSON.stringify({ type: 'message_start', message: { role: 'assistant', content: [], timestamp: 1100 } }),
      JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '先读取' } }),
      JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '入口文件' } }),
    ]))
    expect(tee.getStreamState()).toEqual({
      found: true,
      msgSeq: 1,
      lastDeltaSeq: 1,
      lines: ['先读取入口文件'],
    })
    tee.dispose()
  })
})