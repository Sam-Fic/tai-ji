/** @real-impl src/__tests__/infra/subagent-control/fake-engine.ts, src/__tests__/infra/subagent-control/test-helpers.ts, src/infra/logger.ts, src/infra/pi/session-store.ts, src/infra/subagent-control/control-server.ts, src/infra/subagent-control/mirror.ts, src/infra/subagent-control/paths.ts, src/infra/subagent-control/subagent-tee.ts, src/services/session-history.ts, src/utils/protocol-background-task.ts */
/**
 * B29 落盘 part2（gated，real）：subagent-control 真/协议组。
 * 来源（整文件迁入；基名 describe 保留）：
 *   - src/__tests__/infra/subagent-control/subagent-tee.test.ts
 *   - src/__tests__/infra/subagent-control/control-server.test.ts
 *   - src/__tests__/infra/subagent-control/real-engine-integration.test.ts
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { chmodSync, existsSync, mkdirSync, readdirSync, statSync, symlinkSync } from 'node:fs'
import { extractMainSessionId, isSubagentVirtualId, subagentVirtualId } from '@taiji/shared'
import type { PiToolCallEntryForm, ServerMessage } from '@taiji/shared'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  SUBAGENT_CONTROL_CLOSED_REASONS,
  SUBAGENT_CONTROL_FRAME_KINDS,
} from '@zhushanwen/subagent-engine-sdk'
import { replayEntries } from '../../../../../core/src/domain/chat/apply-entry.js'
import type { PiEntry } from '../../../../../core/src/domain/chat/apply-entry.js'
import { PiSessionStore } from '../../../infra/pi/session-store.js'
import { SubagentMirrorHub } from '../../../infra/subagent-control/mirror.js'
import { SubagentTee, TEE_MAX_CONSECUTIVE_FAILURES } from '../../../infra/subagent-control/subagent-tee.js'
import { getHistoryFromFilePath } from '../../../services/session-history.js'
import { getSessionLogsDir } from '@taiji/shared/paths'
import { getProcessStartTimeSec, isPidAlive } from '../../../utils/protocol-background-task.js'
import { logger } from '../../../infra/logger.js'
import { _resetWarnOnceForTest } from '../../../utils/warn-once.js'
import {
  getControlEnginesDir,
  getControlRunDir,
  getEnginePidFilePath,
} from '../../../infra/subagent-control/paths.js'
import { SubagentControlServer } from '../../../infra/subagent-control/control-server.js'
import { INTEGRATION_TESTS_ENABLED, INTEGRATION_TESTS_SKIP_REASON } from '../../../../../../test-guard/integration-gate.ts'
import {
  TestAgent,
  byeAndExpectClosed,
  cleanupTestServers,
  connectAgent,
  expectOpened,
  fakeBackpressuredStdin,
  launchSpec,
  makeServer,
  makeTmpDir,
  parseChildPid,
  rmTmpDir,
  setupServer,
  waitFor,
} from '../../../__tests__/infra/subagent-control/test-helpers.js'
import {
  fakeEngineByPid,
  lastFakeEngine,
  resetFakeEngines,
  type FakeEngineChild,
} from '../../../__tests__/infra/subagent-control/fake-engine.js'

// ════════════════ 来源: subagent-tee.test.ts ════════════════
describe('subagent-tee', () => {
  /**
   * subagent-tee 单测（E-2 验收 1 的 tee 部分；含 M3 degraded 状态）。
   *
   * 覆盖：entry 化产出（message_end / toolCall 两形态 + 锚点补齐）、stream_chunk 增量契约
   * （B2：delta 原样转发 + msgSeq/deltaSeq 双序号 + 虚拟分区归属 + 定稿清除帧 additive
   * msgSeq）、状态查询入口 getStreamState（拉取数据源三元组）、单事件隔离（坏字节丢弃不
   * 连坐）、连续 50 失败放弃、大 payload tool result 全量透传。
   */

  /** 本层旧截断阈值（256KB，已退役）——大 payload 透传用例以「超旧阈值仍有量」为形，
   *  防护语义改由下游出站检查承担（见 describe 内注释）。 */
  const TEE_FORMER_LIMIT_BYTES = 256 * 1024

  function createTee() {
    const published: Array<{ sid: string; msg: ServerMessage }> = []
    const publish = vi.fn((sid: string, msg: ServerMessage) => {
      published.push({ sid, msg })
    })
    const tee = new SubagentTee({ mainSessionId: 'main-1', subagentId: 'rec-1', publish })
    return { tee, publish, published }
  }

  /** 便捷：把若干 JSON 行拼成 Buffer 喂入。 */
  function feedLines(tee: SubagentTee, lines: unknown[]): void {
    const chunk = lines.map((l) => JSON.stringify(l)).join('\n') + '\n'
    tee.feed(Buffer.from(chunk, 'utf-8'))
  }

  function entryFrames(published: Array<{ sid: string; msg: ServerMessage }>) {
    return published
      .filter((p) => p.msg.type === 'session.subagentEntriesAppended')
      .map((p) => p.msg.payload as { sessionId: string; subagentId: string; model?: string; entries: Array<{ type: string; [k: string]: unknown }> })
  }

  /** stream_delta 帧 payload（R 路径现只产清除形态：lines undefined + additive msgSeq）。 */
  function deltaFrames(published: Array<{ sid: string; msg: ServerMessage }>) {
    return published
      .filter((p) => p.msg.type === 'subagent.stream_delta')
      .map((p) => p.msg.payload as { sessionId: string; subagentId: string; lines: string[] | undefined; msgSeq?: number })
  }

  /** stream_chunk 帧 payload（B2 增量内容契约：msgSeq/deltaSeq/delta）。 */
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
      // publish 的第一参数（bus 路由 key）是主 session id
      expect(published.find((p) => p.msg.type === 'session.subagentEntriesAppended')?.sid).toBe('main-1')
    })

    it('[quota-call-refresh §G2] getModel thunk → entry 帧 payload 带 model；thunk 缺席 → 帧不带该字段', () => {
      const published: Array<{ sid: string; msg: ServerMessage }> = []
      const publish = vi.fn((sid: string, msg: ServerMessage) => {
        published.push({ sid, msg })
      })
      let current: string | undefined = 'mockllm/mock-sub-a'
      const tee = new SubagentTee({ mainSessionId: 'main-1', subagentId: 'rec-1', publish, getModel: () => current })
      feedLines(tee, [
        { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }], timestamp: 1 } },
      ])
      const frames = entryFrames(published)
      expect(frames).toHaveLength(1)
      expect(frames[0].model).toBe('mockllm/mock-sub-a')

      // 热切后下一帧带新值
      current = 'prov-c/model-c'
      feedLines(tee, [
        { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'ho' }], timestamp: 2 } },
      ])
      expect(entryFrames(published)[1].model).toBe('prov-c/model-c')

      // stamp 缺席 → 帧不带 model 字段（旧形态帧）
      current = undefined
      feedLines(tee, [
        { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'yo' }], timestamp: 3 } },
      ])
      expect('model' in entryFrames(published)[2]).toBe(false)
    })

    it('[quota-call-refresh §G2] 未注入 getModel（既有构造形态）→ entry 帧形状零变化', () => {
      const { tee, published } = createTee()
      feedLines(tee, [
        { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }], timestamp: 1 } },
      ])
      const frames = entryFrames(published)
      expect(frames).toHaveLength(1)
      expect(frames[0]).toEqual({
        sessionId: 'main-1',
        subagentId: 'rec-1',
        entries: frames[0].entries,
      })
    })

    it('tool_execution_start/end → toolCall overlay + toolResult entry，contentIndex/messageId 锚点补齐', () => {
      const { tee, published } = createTee()
      feedLines(tee, [
        // assistant 消息开始（messageId 锚点）
        { type: 'message_start' },
        // toolcall_end 提供 contentIndex 顺序锚点
        { type: 'message_update', assistantMessageEvent: { type: 'toolcall_end', contentIndex: 2, toolCall: { id: 'tc-1', name: 'read', arguments: { path: '/x' } } } },
        { type: 'tool_execution_start', toolCallId: 'tc-1', toolName: 'read', args: { path: '/x' } },
        { type: 'tool_execution_end', toolCallId: 'tc-1', toolName: 'read', result: { content: [{ type: 'text', text: 'file body' }] }, isError: false },
      ])
      const entries = entryFrames(published).flatMap((f) => f.entries)
      const toolCall = entries.find((e) => e.type === 'toolCall')
      expect(toolCall).toBeDefined()
      expect(toolCall?.toolCallId).toBe('tc-1')
      expect(toolCall?.contentIndex).toBe(2)
      expect(toolCall?.messageId).toMatch(/^a-/)
      const toolResult = entries.find((e) => e.type === 'message' && (e.message as { role?: string }).role === 'toolResult')
      expect(toolResult).toBeDefined()
      expect((toolResult?.message as { toolCallId?: string }).toolCallId).toBe('tc-1')
    })

    it('非 GUI 载体事件（agent_start/turn_end 等）不产 entry 帧', () => {
      const { tee, published } = createTee()
      feedLines(tee, [
        { type: 'agent_start' },
        { type: 'turn_start' },
        { type: 'turn_end', message: { role: 'assistant', content: [], usage: { totalTokens: 10 } }, toolResults: [] },
      ])
      expect(published).toHaveLength(0)
    })

    it('字节跨 read 边界的行重组（半个 JSON 行分两次 feed）', () => {
      const { tee, published } = createTee()
      const line = JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'x' }] } })
      const half = Math.floor(line.length / 2)
      tee.feed(Buffer.from(line.slice(0, half), 'utf-8'))
      tee.feed(Buffer.from(line.slice(half) + '\n', 'utf-8'))
      expect(entryFrames(published)).toHaveLength(1)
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
        // 下一轮 assistant 消息：msgSeq 递进 2，deltaSeq 重置 0
        { type: 'message_start' },
        { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'b' } },
      ])
      const deltas = deltaFrames(published)
      // 只剩清除帧（lines undefined），携带 msgSeq = 被定稿消息的序号（sealedMsgSeq 置位依据）
      expect(deltas).toHaveLength(1)
      expect(deltas[0].lines).toBeUndefined()
      expect(deltas[0].msgSeq).toBe(1)
      const chunks = chunkFrames(published)
      expect(chunks.map((c) => [c.msgSeq, c.deltaSeq, c.delta])).toEqual([
        [1, 0, 'a'],
        [2, 0, 'b'],
      ])
    })

    it('text_delta chunk publish 抛错：单事件隔离丢弃，textAccumulated 与 deltaSeq 保持配对（拉取回放无孤儿 delta）', () => {
      const { tee, publish, published } = createTee()
      feedLines(tee, [
        { type: 'message_start' },
        { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'a' } },
      ])
      // 中间一条 chunk publish 抛错（bus 故障形态，W1 隔离丢弃该事件）
      publish.mockImplementationOnce(() => {
        throw new Error('bus down')
      })
      feedLines(tee, [{ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'ORPHAN' } }])
      // 失败不连坐：后续 delta 照常发布，deltaSeq 连续（未被失败事件虚占）
      feedLines(tee, [{ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'b' } }])
      const chunks = chunkFrames(published)
      expect(chunks.map((c) => [c.msgSeq, c.deltaSeq, c.delta])).toEqual([
        [1, 0, 'a'],
        [1, 1, 'b'],
      ])
      // 配对不变量：lines 只含成功发布 delta 的拼接（不含被丢弃的 'ORPHAN'），
      // lastDeltaSeq 与已发布条数一致——getStreamState 拉取回放不重复显示孤儿 delta
      expect(tee.getStreamState()).toEqual({ found: true, msgSeq: 1, lastDeltaSeq: 1, lines: ['ab'] })
    })

    it('user/toolResult message_end 不发清除帧、user message_start 不递进 msgSeq（msgSeq 只数 assistant 消息）', () => {
      const { tee, published } = createTee()
      feedLines(tee, [
        // user 轮（翻译层 message_start{user} 产 noop，tee 不见；message_end 只产 entry）
        { type: 'message_end', message: { role: 'user', content: [{ type: 'text', text: 'q' }], timestamp: 1 } },
        // assistant 轮
        { type: 'message_start' },
        { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'a1' } },
      ])
      expect(deltaFrames(published)).toHaveLength(0)
      expect(chunkFrames(published).map((c) => [c.msgSeq, c.deltaSeq, c.delta])).toEqual([[1, 0, 'a1']])
      // toolResult message_end 同理：只产 entry，不发清除帧
      feedLines(tee, [
        { type: 'message_end', message: { role: 'toolResult', content: [{ type: 'text', text: 'r' }], toolCallId: 'tc-1', timestamp: 2 } },
        { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'a2' } },
      ])
      expect(deltaFrames(published)).toHaveLength(0)
      // msgSeq 未被 user/toolResult 打断，仍在第 1 条 assistant 消息内递进
      expect(chunkFrames(published).map((c) => [c.msgSeq, c.deltaSeq, c.delta])).toEqual([
        [1, 0, 'a1'],
        [1, 1, 'a2'],
      ])
    })
  })

  describe('SubagentTee 状态查询入口 getStreamState（B2 §4.2，session.getSubagentStreamState 数据源）', () => {
    it('未开始 / 已定稿 / dispose 后：found=false，其余字段恒 0/0/[]', () => {
      const { tee } = createTee()
      // 未开始
      expect(tee.getStreamState()).toEqual({ found: false, msgSeq: 0, lastDeltaSeq: 0, lines: [] })
      // 已定稿（assistant message_end 之后流不再 in-flight）
      feedLines(tee, [
        { type: 'message_start' },
        { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'x' } },
        { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'x' }] } },
      ])
      expect(tee.getStreamState()).toEqual({ found: false, msgSeq: 0, lastDeltaSeq: 0, lines: [] })
      // dispose 后（child exit / abandoned）
      tee.dispose()
      expect(tee.getStreamState()).toEqual({ found: false, msgSeq: 0, lastDeltaSeq: 0, lines: [] })
    })

    it('进行中流：同步读三元组 (msgSeq, lastDeltaSeq 水位, lines 累积全文 split 形态)', () => {
      const { tee } = createTee()
      // message_start 已见、尚无 delta：水位 -1（expectedDeltaSeq 重置 0，首条 chunk 不被去重误丢）
      feedLines(tee, [{ type: 'message_start' }])
      expect(tee.getStreamState()).toEqual({ found: true, msgSeq: 1, lastDeltaSeq: -1, lines: [''] })
      feedLines(tee, [
        { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '入口是 main.ts\n导出' } },
        { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: ' main 函数' } },
      ])
      // 2 条 delta 已发：水位 = 最后一条的 deltaSeq = 1；lines 与旧 stream_delta payload 同形
      expect(tee.getStreamState()).toEqual({
        found: true,
        msgSeq: 1,
        lastDeltaSeq: 1,
        lines: ['入口是 main.ts', '导出 main 函数'],
      })
      // 第二条 assistant 消息：msgSeq 递进、水位归 -1、lines 重置
      feedLines(tee, [
        { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'x' }] } },
        { type: 'message_start' },
        { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'y' } },
      ])
      expect(tee.getStreamState()).toEqual({ found: true, msgSeq: 2, lastDeltaSeq: 0, lines: ['y'] })
    })
  })

  describe('SubagentTee 隔离与放弃', () => {
    it('单事件坏字节丢弃不连坐：后续好事件照常产出', () => {
      const { tee, published } = createTee()
      tee.feed(Buffer.from('this is not json\n', 'utf-8'))
      feedLines(tee, [
        { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } },
      ])
      expect(entryFrames(published)).toHaveLength(1)
      expect(tee.abandoned).toBe(false)
    })

    it('非对象/无 type 的 JSON 行同样隔离丢弃', () => {
      const { tee } = createTee()
      tee.feed(Buffer.from('42\n"str"\nnull\n{}\n', 'utf-8'))
      expect(tee.abandoned).toBe(false)
    })

    it(`连续 ${TEE_MAX_CONSECUTIVE_FAILURES} 失败 → 放弃 tee 分支（后续 feed no-op）`, () => {
      const { tee, published } = createTee()
      for (let i = 0; i < TEE_MAX_CONSECUTIVE_FAILURES; i++) {
        tee.feed(Buffer.from(`bad line ${i}\n`, 'utf-8'))
      }
      expect(tee.abandoned).toBe(true)
      // 放弃后好事件也不再产出（drawer 降级快照 + reload）
      feedLines(tee, [
        { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'after' }] } },
      ])
      expect(entryFrames(published)).toHaveLength(0)
    })

    it('失败计数是连续语义：好坏交替永不放弃', () => {
      const { tee } = createTee()
      for (let i = 0; i < TEE_MAX_CONSECUTIVE_FAILURES + 10; i++) {
        tee.feed(Buffer.from('bad\n', 'utf-8'))
        feedLines(tee, [
          { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: String(i) }] } },
        ])
      }
      expect(tee.abandoned).toBe(false)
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
    // [subagent 派生视图丢失修复] 本层曾有 >256KB 整体替换截断——image 块/输出文本/details
    // 全丢且 reload 才恢复，与主会话 tool_call_end 帧（无此层截断）形成通道水位劈叉。
    // 量级防护单点 = 下游出站检查（outbound-frame-registry 已注册
    // session.subagentEntriesAppended：8MB 告警 + 32MB 契约保持式截断）。

    it('大 payload tool result（含 image 块 + details）全量透传，结构字段与内容无损', () => {
      const { tee, published } = createTee()
      const big = 'x'.repeat(TEE_FORMER_LIMIT_BYTES + 4096)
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
      // 文本不被替换（无截断提示行）、image 块原样保留、details 不丢
      expect(entry.message.content).toHaveLength(2)
      expect(entry.message.content[0].text).toBe(big)
      expect(entry.message.content[1]).toEqual(img)
      expect(entry.message.details).toEqual({ calls: [{ id: 'n1', name: 'read' }] })
    })

    it('混合 content 形状（text + image 交错）逐块透传（丢失形态锚定：subagent 会话图片可见性的 live 载体）', () => {
      const { tee, published } = createTee()
      const img1 = { type: 'image', data: 'ZGF0YTE=', mimeType: 'image/png' }
      const img2 = { type: 'image', data: 'ZGF0YTJf', mimeType: 'image/jpeg' }
      feedLines(tee, [
        {
          type: 'tool_execution_end',
          toolCallId: 'tc-mix',
          toolName: 'codemode',
          result: { content: [{ type: 'text', text: 'first' }, img1, { type: 'text', text: 'second' }, img2] },
          isError: false,
        },
      ])
      const entry = entryFrames(published)[0].entries[0] as unknown as {
        message: { content: Array<{ type: string; text?: string; data?: string }> }
      }
      expect(entry.message.content.map((b) => b.type)).toEqual(['text', 'image', 'text', 'image'])
      expect(entry.message.content[0].text).toBe('first')
      expect(entry.message.content[1].data).toBe('ZGF0YTE=')
      expect(entry.message.content[2].text).toBe('second')
      expect(entry.message.content[3].data).toBe('ZGF0YTJf')
    })

    it('纯文本 tool result 原样透传', () => {
      const { tee, published } = createTee()
      feedLines(tee, [
        { type: 'tool_execution_end', toolCallId: 'tc-ok', toolName: 'read', result: { content: [{ type: 'text', text: 'small body' }] }, isError: false },
      ])
      const entry = entryFrames(published)[0].entries[0] as unknown as { message: { content: Array<{ type: string; text: string }> } }
      expect(entry.message.content[0].text).toBe('small body')
    })

    it('assistant 大文本同样全量透传', () => {
      const { tee, published } = createTee()
      const big = 'y'.repeat(TEE_FORMER_LIMIT_BYTES + 4096)
      feedLines(tee, [
        { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: big }] } },
      ])
      const entry = entryFrames(published)[0].entries[0] as unknown as { message: { role: string; content: Array<{ type: string; text: string }> } }
      expect(entry.message.role).toBe('assistant')
      expect(entry.message.content[0].text).toBe(big)
    })
  })

  describe('[B1 / btw-question D9③] 生产半边：btw 线归属的键中段（M1-a 键中段位约定）', () => {
    it('mainSessionId=btw 线 session id（W4a 后即 pi 真实 id）：构造不 throw；键 = subagent:<线id>:<subagentId> 三段式；bus 路由键同值', () => {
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
      // ① 三段键、不 throw，与 shared 工厂按线 session id 构造逐字一致（INVAR-1.1 键契约闭环；
      //   W4a 后线 id 即 pi 真实 id——旧「vid 先 extract 再入键」翻译层已删，直接传参）
      expect(chunks[0].sessionId).toBe(subagentVirtualId('line-rt-b1', 'rec-b1'))
      expect(isSubagentVirtualId(chunks[0].sessionId)).toBe(true)
      // ② 清理前缀 owner 面：中段 = 线 session id（renderer disposeBtwLinePartitions 按
      //    isVirtualKeyOf(key, 线id) 前缀命中——owner 同源即闭环）
      expect(extractMainSessionId(chunks[0].sessionId)).toBe('line-rt-b1')
      // D9 路由键不变：bus publish 第一参仍是线 session id（分区路由）
      expect(published[0].sid).toBe(lineId)
      // entry 帧同理：路由键与 payload 归属同为线 session id（路由键 = 键中段，两面同源）
      feedLines(tee, [{ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'x' }], timestamp: 1 } }])
      const entries = entryFrames(published)
      expect(entries[0].sessionId).toBe(lineId)
    })
  })
});

// ════════════════ 来源: subagent-live-reload.test.ts ════════════════
describe('subagent-live-reload', () => {
  /**
   * subagent live ≡ reload 等价性断言。
   *
   * 不变量：同一 subagent 任务的 drawer 对话流，两条供数路径喂同一个 core reducer 产出全等 state——
   * - live 路径：真实 SubagentTee（infra/subagent-control/subagent-tee.ts，生产 tee 翻译层）消费合成 child stdout
   *   字节流（pi RPC 事件 JSONL），产出的 session.subagentEntriesAppended entry 帧序列
   *   （PiToolCallEntryForm overlay 形态按 applySubagentEntries 同规则剔除，不进 reducer）
   *   → replayEntries；
   * - reload 路径：getSubagentHistory pi 直读链的转换尾段 getHistoryFromFilePath
   *   （parseJsonl + filterObjectEntries + mapSessionEntries + convertPiHistory，session-service.ts
   *   直读分支同款）→ Message[]。
   *
   * 断言形态对齐同目录 live-reload.test.ts（W21 store 级同构）——差异只在数据来源免真实 LLM：
   * 两路径 fixture 由同一逻辑会话常量派生（「同一任务」的结构性保证），stdout 事件序列 ≡ JSONL
   * 追加顺序的协议依据与主对话流相同（message_end 是持久化唯一触发点，event-adapter.ts W5 注释）。
   *
   * 归一化口径（物理差异非实现差异）：fixture JSONL entry 不写顶层 id——pi 在 emit message_end
   * **之后**才 appendMessage 分配 uuidv7（tee 侧结构性拿不到，live-reload.test.ts 因此剥 reload 侧
   * id），此处不写 id 使两路径 deriveBaseId 走同一 `e<N>` 派生；消息体 timestamp 两路径同源，
   * toolResult 回填不落时间戳字段，无其他归一点。
   *
   * 运行：cd packages/runtime && npx vitest run src/__tests__/equivalence/subagent-live-reload.test.ts
   */

  const MAIN_SID = 's-eq-subagent-main'
  const RECORD_ID = 'rec-eq-subagent-1'
  const VIRTUAL_ID = subagentVirtualId(MAIN_SID, RECORD_ID)

  // ── 同一 subagent 任务的逻辑会话（两路径 fixture 的唯一事实源）──────────────────
  //
  // 两轮形态覆盖续聊轮（R1 根因场景）+ 工具调用全链（R2：assistant 带 toolCall →
  // toolResult 回填 → 总结 assistant），usage/fileChanges 提取路径随消息体两侧同源透传。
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

  /** 逻辑会话 → pi session JSONL 行（reload 路径：SessionManager._persist 形态）。 */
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

  /**
   * 逻辑会话 → child stdout 事件行（live 路径：pi --mode rpc 事件流，顺序 ≡ JSONL 追加顺序）。
   * 含 message_start / text_delta / toolcall_end 锚点等 tee 全管线输入；事件 wire 字段名
   * （args/result/toolCallId/isError）以 pi-protocol.ts 为准（ADR-0037）。
   */
  function toChildStdoutLines(): string[] {
    const c1 = CONVERSATION.round1
    const c2 = CONVERSATION.round2
    const msgStart = (ts: number): string =>
      JSON.stringify({ type: 'message_start', message: { role: 'assistant', content: [], timestamp: ts } })
    const deltas = (parts: string[]): string[] =>
      parts.map((d) => JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: d } }))
    return [
      // round 1：user message_end（pi agent-loop 开头逐 prompt emit，A-08 实测序）
      JSON.stringify({ type: 'message_start', message: { role: 'user', content: [], timestamp: c1.user.timestamp } }),
      JSON.stringify({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text: c1.user.text }], timestamp: c1.user.timestamp } }),
      // assistant 流式：start → text_delta* → toolcall_end（contentIndex 锚点）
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
      // 工具执行：canonical 信息在 tool_execution_*（message_update.toolcall_* 数据不全）
      JSON.stringify({ type: 'tool_execution_start', toolCallId: c1.toolResult.toolCallId, toolName: c1.toolResult.toolName, args: { path: c1.assistantWithTool.toolCall.arguments.path } }),
      JSON.stringify({
        type: 'tool_execution_end',
        toolCallId: c1.toolResult.toolCallId,
        toolName: c1.toolResult.toolName,
        isError: c1.toolResult.isError,
        result: { content: [{ type: 'text', text: c1.toolResult.text }], details: null },
      }),
      // pi 对同一 toolResult 双发（R2-S1，chaos real-pi 同证）：message_end 携带持久化权威
      // timestamp（与 JSONL 路径同源 1200）。live 侧 endTime 经 U3 last-wins 收敛为权威值 ≡ reload；
      // 缺此帧则 live endTime = 客户端时钟（Gate A 实测漂移源）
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
      // 总结 assistant + 清除帧触发（assistant 定稿 lines:undefined）
      msgStart(c1.summary.timestamp),
      ...deltas(['入口是 main.ts\n导出', ' main 函数']),
      JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: c1.summary.text }], stopReason: c1.summary.stopReason, timestamp: c1.summary.timestamp } }),
      // round 2（续聊轮）：user → assistant
      JSON.stringify({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text: c2.user.text }], timestamp: c2.user.timestamp } }),
      msgStart(c2.reply.timestamp),
      ...deltas(['测试目录包含 ', '3 个用例文件']),
      JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: c2.reply.text }], stopReason: c2.reply.stopReason, timestamp: c2.reply.timestamp } }),
    ]
  }

  describe('equivalence: subagent live ≡ reload（tee entry 帧 × getSubagentHistory 直读链，免真实 LLM）', () => {
    let dir: string | null = null

    afterEach(async () => {
      if (dir) {
        await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
        dir = null
      }
    })

    it('tee entry 帧序列 replayEntries 产出 == JSONL 直读链产出（messages deep equal + reducer 确定性）', async () => {
      // ── live 路径：真实 SubagentTee 消费合成 stdout → 收集两种 WS 帧 ──
      const frames: Array<{ sessionId: string; msg: ServerMessage }> = []
      const tee = new SubagentTee({
        mainSessionId: MAIN_SID,
        subagentId: RECORD_ID,
        publish: (sessionId, msg) => frames.push({ sessionId, msg }),
      })
      tee.feed(Buffer.from(toChildStdoutLines().map((l) => l + '\n').join(''), 'utf-8'))

      const entryFrames = frames.filter(
        (f): f is { sessionId: string; msg: ServerMessage & { payload: { entries: unknown[] } } } =>
          f.msg.type === 'session.subagentEntriesAppended',
      )
      // 非空检查（防 0 == 0 空转）：8 帧各 1 entry = 6 条 message（user×2 / assistant×3 /
      // toolResult×1，R2-S1 双发含 message_end 权威帧）+ 1 条 toolCall overlay form。overlay
      // form 是 tool_execution_start 的 UI running 态载体（timestamp 运行时生成非确定值），
      // 不进 reducer 不变量——下方 liveEntries 按 applySubagentEntries 同规则剔除，此处只
      // 断言其存在与归属。
      const allEntries = entryFrames.flatMap((f) => f.msg.payload.entries)
      expect(entryFrames).toHaveLength(8)
      expect(allEntries).toHaveLength(8)
      const overlayForms = allEntries.filter(
        (e): e is PiToolCallEntryForm => (e as { type?: string }).type === 'toolCall',
      )
      expect(overlayForms).toHaveLength(1)
      expect(overlayForms[0]?.toolCallId).toBe('tc-eq-subagent-1')

      // 帧归属契约（关键规则 7 / §4.3）：entry 帧路由 key = 主 sid，payload.sessionId 也是主 sid
      for (const f of entryFrames) {
        expect(f.sessionId).toBe(MAIN_SID)
        expect(f.msg.type).toBe('session.subagentEntriesAppended')
      }

      // B2 chunk 契约（§4.2）：内容通道 = 增量 stream_chunk——msgSeq = 每个子代理独立的 assistant
      // 消息序号（从 1 起，3 条 assistant 消息 = 1/2/3）、deltaSeq = per-message 从 0 递增、
      // delta 原样转发；R 路径不再产生携带 lines 全文的 stream_delta
      const chunkFrames = frames.filter(
        (f): f is { sessionId: string; msg: ServerMessage & { payload: { sessionId: string; subagentId: string; msgSeq: number; deltaSeq: number; delta: string } } } =>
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
      for (const f of chunkFrames) {
        expect(f.msg.payload.subagentId).toBe(RECORD_ID)
        // payload.sessionId = 虚拟分区 id（chunk 归属侧）；publish 路由 key = 主 sid（bus 分区侧）
        expect(f.msg.payload.sessionId).toBe(VIRTUAL_ID)
        expect(f.sessionId).toBe(MAIN_SID)
      }
      // assistant 定稿清除帧：每条 assistant message_end 一条（3 条），lines undefined +
      // additive msgSeq = 被定稿消息序号（消费端 sealedMsgSeq 置位依据）
      const clearFrames = frames.filter(
        (f): f is { sessionId: string; msg: ServerMessage & { payload: { sessionId: string; lines?: string[] | undefined; msgSeq?: number } } } =>
          f.msg.type === 'subagent.stream_delta',
      )
      expect(clearFrames).toHaveLength(3)
      expect(clearFrames.map((f) => f.msg.payload.msgSeq)).toEqual([1, 2, 3])
      expect(clearFrames.every((f) => f.msg.payload.lines === undefined)).toBe(true)
      // 失步拉取语义锚点（§4.1/§4.2）：消费端失步检测/水位回放在 core/renderer 单元验证，
      // 此处锚定拉取数据源（tee 状态查询三元组）的终态形状——全部消息定稿后 found=false
      expect(tee.getStreamState()).toEqual({ found: false, msgSeq: 0, lastDeltaSeq: 0, lines: [] })

      // overlay 形态（toolCall form）按 applySubagentEntries 同规则剔除——store 层 UI 态不在
      // reducer 不变量内（§2.4 不变量只约束 reducer state）
      const liveEntries = allEntries.filter(
        (e): e is PiEntry => (e as { type?: string }).type !== 'toolCall',
      )
      // U3：R2-S1 双发的 message_end toolResult 帧计入（去重后仍占一个 entry 位）
      expect(liveEntries).toHaveLength(7)
      const liveState = replayEntries(liveEntries)

      // ── reload 路径：getSubagentHistory pi 直读链尾段（JSONL fixtures 驱动）──
      dir = await mkdtemp(join(tmpdir(), 'subagent-equiv-'))
      const filePath = join(dir, 'subagent-session.jsonl')
      await writeFile(filePath, toSessionJsonlLines().join('\n') + '\n', 'utf-8')
      const { messages: reloadMessages } = await getHistoryFromFilePath(filePath, new PiSessionStore())

      // ── 等价性主断言（E-重开验收）：live ≡ reload ──
      expect(liveState.messages).toEqual(reloadMessages)

      // reducer 确定性（chaos 不变量 0 同款）：同一 live 序列两次重放全等
      expect(replayEntries(liveEntries)).toEqual(liveState)

      // 结构检查：工具链路完整回填（非孤儿）、五条派生视图消息角色序符合两轮形态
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

    it('[M3 u-m3-mirror] 镜像通路（fd3 帧编码 → SubagentMirrorHub 解码）帧序列 ≡ 直通通路，entry replay ≡ JSONL 直读（raw mirror 不破 live ≡ reload）', async () => {
      const lines = toChildStdoutLines()
      // tool_execution_end 等翻译路径的 entry.timestamp 源自 Date.now()：冻结系统时间使两路径
      // 生成值逐字节可比（仅 fake Date，不 fake 定时器——fs 异步路径不受影响）。
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'))
      try {

      // 直通路径：真实 Tee 直接喂行（镜像开通前的既有通路）
      const direct: Array<{ sessionId: string; msg: ServerMessage }> = []
      const directTee = new SubagentTee({
        mainSessionId: MAIN_SID,
        subagentId: RECORD_ID,
        publish: (sid, msg) => direct.push({ sessionId: sid, msg }),
      })
      directTee.feed(Buffer.from(lines.map((l) => l + '\n').join(''), 'utf-8'))

      // 镜像路径：引擎 writer 同款编码（逐行 {v,subagentId,seq,b64}）→ hub 解码（含任意 chunk 切分）
      const mirrored: Array<{ sessionId: string; msg: ServerMessage }> = []
      const hub = new SubagentMirrorHub({ publish: (sid, msg) => mirrored.push({ sessionId: sid, msg }) })
      hub.openChannel('ch-eq', MAIN_SID)
      let seq = 0
      const wire = lines
        .map((l) => `${JSON.stringify({ v: 1, subagentId: RECORD_ID, seq: seq++, b64: Buffer.from(l, 'utf8').toString('base64') })}\n`)
        .join('')
      const bytes = Buffer.from(wire, 'utf8')
      for (let i = 0; i < bytes.length; i += 97) {
        hub.ingestBytes('ch-eq', bytes.subarray(i, Math.min(i + 97, bytes.length)))
      }

      // 帧序列全等：镜像开通前后前端可见帧流（entry/chunk/清除）逐字段一致。
      // 归一化物理差异（非实现差异）：toolCall overlay form 的 messageId/timestamp 是
      // tee 实例本地生成值（两个实例必然不同），按 applySubagentEntries 同规则剔除。
      const normalize = (f: { sessionId: string; msg: ServerMessage }): unknown => {
        const msg = JSON.parse(JSON.stringify(f.msg)) as {
          payload?: { entries?: Array<Record<string, unknown>> }
        }
        for (const entry of msg.payload?.entries ?? []) {
          if (entry.type === 'toolCall') {
            delete entry.messageId
            delete entry.timestamp
          }
        }
        return { sessionId: f.sessionId, msg }
      }
      expect(mirrored.length).toBeGreaterThan(0)
      expect(mirrored.map(normalize)).toEqual(direct.map(normalize))

      // 镜像路径 entry replay ≡ JSONL 直读（与直通路径共用同一 reload 断言目标）
      const mirrorEntries = mirrored
        .filter((f) => f.msg.type === 'session.subagentEntriesAppended')
        .flatMap((f) => (f.msg as { payload: { entries: unknown[] } }).payload.entries)
        .filter((e): e is PiEntry => (e as { type?: string }).type !== 'toolCall')
      dir = await mkdtemp(join(tmpdir(), 'mirror-equiv-'))
      const filePath = join(dir, 'subagent-session.jsonl')
      await writeFile(filePath, toSessionJsonlLines().join('\n') + '\n', 'utf-8')
      const { messages: reloadMessages } = await getHistoryFromFilePath(filePath, new PiSessionStore())
      expect(replayEntries(mirrorEntries).messages).toEqual(reloadMessages)

      hub.disposeChannel('ch-eq')
      directTee.dispose()
      } finally {
        vi.useRealTimers()
      }
    })

    it('流中拉取数据源形状（B2 失步/接入拉取占位）：getStreamState 同步读进行中三元组', () => {
      // 消费端失步检测与水位回放逻辑在 core/renderer 单元验证（§4.3）；本文件锚定其数据源
      // ——产生端只在 feed 刻度间推进状态，拉取（RPC 半）同步读到的快照必须自洽：
      // found=true + msgSeq=1 + lastDeltaSeq 水位 + lines 全文 split 形态
      const tee = new SubagentTee({
        mainSessionId: MAIN_SID,
        subagentId: RECORD_ID,
        publish: () => {},
      })
      tee.feed(
        Buffer.from(
          [
            JSON.stringify({ type: 'message_start', message: { role: 'assistant', content: [], timestamp: 1100 } }),
            JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '先读取' } }),
            JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '入口文件' } }),
          ]
            .map((l) => l + '\n')
            .join(''),
          'utf-8',
        ),
      )
      expect(tee.getStreamState()).toEqual({
        found: true,
        msgSeq: 1,
        lastDeltaSeq: 1,
        lines: ['先读取入口文件'],
      })
      tee.dispose()
    })
  })
});

const isWin32 = process.platform === 'win32'

/** spawn 闸门（hoisted：vi.mock factory 与用例都要读写同一对象）。 */
const spawnGate = vi.hoisted(() => ({ real: false }))

// 进程内引擎桩替换 spawn：默认组零真进程；门控组经 spawnGate.real 走真 spawn。
// SDK node-executor 的 `--eval` 执行器探针同桩覆盖（否则 resolveLaunch 真起探针进程）。
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  const { fakeSpawn } = await import('../../../__tests__/infra/subagent-control/fake-engine.js')
  return {
    ...actual,
    spawn: (command: string, args: readonly string[], options?: unknown) =>
      spawnGate.real
        ? actual.spawn(command, args, options as never)
        : fakeSpawn(command, args, options),
  }
})

afterEach(async () => {
  vi.restoreAllMocks()
  await cleanupTestServers()
  resetFakeEngines()
})

/** 最近 spawn 出的引擎桩（await agent.open 之后必然已创建）。 */
function engineOf(): FakeEngineChild {
  return lastFakeEngine()
}

/**
 * 组杀记录桩：记下被杀的 pid（断言 fan-out 目标）并把对应引擎桩推入 exit——
 * 复现「组杀 → 引擎 exit 事件 → engine_closed」的真实后段链路。真组杀能否收割孤儿
 * 进程属第 ③ 档 OS 行为，由文件尾部的门控 describe 承担。
 */
function killGroupRecorder(): { killed: number[]; killGroup: (pid: number | null | undefined) => void } {
  const killed: number[] = []
  return {
    killed,
    killGroup: (pid) => {
      if (typeof pid !== 'number') return
      killed.push(pid)
      fakeEngineByPid(pid)?.exitWith(null, 'SIGKILL')
    },
  }
}

/** 治理收尾断言收敛点：等 engine_closed（reason = killed_by_control）+ 组杀已落到 recorder。 */
async function expectKilledByControlClose(agent: TestAgent, pid: number, killed: number[]): Promise<void> {
  const closed = await agent.waitForFrame((f) => f.kind === SUBAGENT_CONTROL_FRAME_KINDS.engineClosed, 'engine_closed')
  expect(closed.reason).toBe(SUBAGENT_CONTROL_CLOSED_REASONS.killedByControl)
  expect(killed).toContain(pid)
}

/** vi.spyOn(logger, ...) 的最小消费面（mock.calls）。 */
interface LogSpy { // oe-exempt:20261224:test:测试内 fixture 形态类型（单实现为当前测试形态，非生产扩展点）
  mock: { calls: unknown[][] }
}

/** intentional 关闭序列：dispose 帧先达（fixture 见 dispose-now 即退）→ engine_close → 等 engine_closed。 */
async function intentionalClose(agent: TestAgent, channelId: string): Promise<Record<string, unknown>> {
  agent.sendFrame(channelId, 'dispose-now')
  agent.send({ v: 1, kind: SUBAGENT_CONTROL_FRAME_KINDS.engineClose, channelId })
  const closed = await agent.waitForFrame(
    (f) => f.kind === SUBAGENT_CONTROL_FRAME_KINDS.engineClosed && f.channelId === channelId,
    'engine_closed after intentional close',
  )
  expect(closed.reason).toBe(SUBAGENT_CONTROL_CLOSED_REASONS.engineExit)
  return closed
}

/** intentional 关闭的日志口径：warn 不误报 exited unexpectedly + info 记 channelId 与 reason=engine_exit。 */
function expectIntentionalCloseLogs(warnSpy: LogSpy, logSpy: LogSpy, channelId: string): void {
  const warned = warnSpy.mock.calls.map((args) => args.map(String).join(' ')).join('\n')
  expect(warned).not.toContain('exited unexpectedly')
  const logged = logSpy.mock.calls.map((args) => args.map(String).join(' ')).join('\n')
  expect(logged).toContain(`engine closed channelId=${channelId}`)
  expect(logged).toContain('reason=engine_exit')
}

/** 等 fixture 上报子进程 pid（stdout 首事件行）并解析；未上报即失败（组杀收割对象）。 */
async function childPidOrThrow(agent: TestAgent): Promise<number> {
  await agent.waitFor((f) => f.kind === SUBAGENT_CONTROL_FRAME_KINDS.engineFrame, 'childPid event')
  const childPid = parseChildPid(agent.engineFrameLines())
  if (childPid === null) throw new Error('fixture did not report childPid')
  return childPid
}

/** intentional 关闭日志口径用例的 spy 装配（warn 静默、info 采集）。 */
function spyIntentionalCloseLogs(): { warnSpy: LogSpy; logSpy: LogSpy } {
  return {
    warnSpy: vi.spyOn(logger, 'warn').mockImplementation(() => {}),
    logSpy: vi.spyOn(logger, 'info').mockImplementation(() => {}),
  };
}

// 文件级集成组成员：门控关闭时本文件不被收集（main exclude + integration include 条件化），
// 此 skipIf 是防配置漂移的二道防线（直接单跑本文件时同样不落默认组）。
describe.skipIf(!INTEGRATION_TESTS_ENABLED)('subagent-control server：协议与治理编排（引擎进程内桩）', () => {
  it('hello：合法 → hello_ok（runtimePid/protocolVersion）；版本不匹配 → hello_reject version + 断连', async () => {
    const { server } = await setupServer()

    const ok = new TestAgent(server.listeningSocketPath)
    await ok.opened
    ok.hello('h-ok')
    await ok.waitFor((f) => f.kind === SUBAGENT_CONTROL_FRAME_KINDS.helloOk, 'hello_ok')
    const helloOk = ok.frames[0]
    expect(helloOk.id).toBe('h-ok')
    expect(helloOk.runtimePid).toBe(process.pid)
    expect(helloOk.protocolVersion).toBe(1)
    ok.destroy()

    const bad = new TestAgent(server.listeningSocketPath)
    await bad.opened
    bad.hello('h-bad', { v: 99 })
    await bad.waitFor((f) => f.kind === SUBAGENT_CONTROL_FRAME_KINDS.helloReject, 'hello_reject')
    const reject = bad.frames[0]
    expect(reject.reason).toBe('version')
    expect(reject.supported).toEqual([1])
    await bad.closed // 拒绝后断连
  })

  it('首帧非 hello → hello_reject expected_hello + 断连；hello 前沉默无时间窗（ADR-0190 不超时断连）', async () => {
    const { server, agent } = await connectAgent()

    const nonHello = new TestAgent(server.listeningSocketPath)
    await nonHello.opened
    nonHello.send({ v: 1, kind: SUBAGENT_CONTROL_FRAME_KINDS.engineOpen, id: 1, launch: launchSpec() })
    await nonHello.waitFor((f) => f.kind === SUBAGENT_CONTROL_FRAME_KINDS.helloReject, 'hello_reject expected_hello')
    expect(nonHello.frames[0].reason).toBe('expected_hello')
    await nonHello.closed

    const silent = new TestAgent(server.listeningSocketPath)
    await silent.opened
    let silentClosed = false
    void silent.closed.then(() => { silentClosed = true })

    // 序锚（非固定 sleep）：同服务器其他连接完成两轮完整 open 往返，证明事件循环持续推进，
    // 沉默连接未被时间窗判死销毁（旧 hello 30ms 窗早已触发）。
    await agent.open(launchSpec(), 'anchor-hello-1')
    await agent.open(launchSpec(), 'anchor-hello-2')
    expect(silentClosed).toBe(false)
    silent.destroy()
  })

  it('engine_open → spawn 引擎 → engine_opened{pid}；pid 文件形状（runtimePid/instanceId/hostKind）', async () => {
    const { agent, dataDir } = await connectAgent()
    const { channelId, pid } = expectOpened(await agent.open(launchSpec(), 'open-1'))
    expect(channelId).toBeTruthy()
    // 桩 pid：探活/组杀由门控真进程用例覆盖，这里只锚定「应答 pid 与 pid 文件登记一致」
    expect(pid).toBeGreaterThan(0)
    expect(isPidAlive(pid)).toBe(false)

    const pidFile = getEnginePidFilePath('sess-root-1', 'fake-engine', channelId, dataDir)
    expect(existsSync(pidFile)).toBe(true)
    const record = JSON.parse(await readFile(pidFile, 'utf-8')) as Record<string, unknown>
    expect(record.pid).toBe(pid)
    expect(record.runtimePid).toBe(process.pid)
    // 条目 65：owner start time 登记（ps 可得平台与实际 start time 一致；Windows/ps 取
    // 不到时该键省略 = 旧格式形态，sweep 侧保守跳过——由 sweep.test.ts 覆盖）
    const ownStartSec = getProcessStartTimeSec(process.pid)
    if (ownStartSec !== undefined) expect(record.runtimePidStartSec).toBe(ownStartSec)
    expect(record.instanceId).toBe(String(process.pid))
    expect(record.hostKind).toBe('runtime-sidecar')
    expect(record.engineId).toBe('fake-engine')
    expect(record.mainSessionId).toBe('sess-root-1')

    // 引擎帧双向：下行 request → 引擎回 response（缺省形态：逐帧回 response）
    agent.sendFrame(channelId, JSON.stringify({ id: 'req-1', method: 'ping' }))
    await agent.waitFor((f) => f.kind === SUBAGENT_CONTROL_FRAME_KINDS.engineFrame, 'engine_frame up')
    expect(agent.engineFrameLines()).toContain(JSON.stringify({ type: 'response', id: 'req-1', ok: true }))
  })

  it('unsolicited 上行：引擎启动即 emit 的行照常封装 engine_frame 下发', async () => {
    const { agent } = await connectAgent()
    const emitted = JSON.stringify({ type: 'event', name: 'started' })
    await agent.open(launchSpec({ args: ['--emit', emitted, '--hang'] }), 1)
    await agent.waitFor(
      (f) => f.kind === SUBAGENT_CONTROL_FRAME_KINDS.engineFrame && f.line === emitted,
      'unsolicited engine_frame',
    )
  })

  it('engine 正常退出（--exit-on）→ engine_closed{code, reason engine_exit} + pid 文件删除', async () => {
    const { agent, dataDir } = await connectAgent()
    const { channelId } = expectOpened(await agent.open(launchSpec({ args: ['--exit-on', 'bye', '--exit-code', '7'] }), 1))
    const closed = await byeAndExpectClosed(agent, channelId, 7)
    expect(closed.signal).toBeNull()
    expect(closed.reason).toBe(SUBAGENT_CONTROL_CLOSED_REASONS.engineExit)
    const pidFile = getEnginePidFilePath('sess-root-1', 'fake-engine', channelId, dataDir)
    await waitFor(() => !existsSync(pidFile), 'pid file removed after exit confirmed')
  })

  it('stderr 采集：engine_closed.stderrTail 携带有界尾部', async () => {
    const { agent } = await connectAgent()
    const { channelId } = expectOpened(await agent.open(launchSpec({ args: ['--stderr', 'boom-tail-marker', '--exit-on', 'bye'] }), 1))
    agent.sendFrame(channelId, 'bye')
    const closed = await agent.waitForFrame((f) => f.kind === SUBAGENT_CONTROL_FRAME_KINDS.engineClosed, 'engine_closed')
    expect(String(closed.stderrTail)).toContain('boom-tail-marker')
  })

  it('engine_close 有界等待：引擎在窗内退出 → engine_closed 真实 code（reason engine_exit）；只关本通道', async () => {
    const { agent } = await connectAgent()
    const first = expectOpened(await agent.open(launchSpec({ args: ['--exit-on', 'dispose-now'] }), 1))
    const second = expectOpened(await agent.open(launchSpec({ engineId: 'fake-engine-2' }), 2))
    // dispose 帧（扩展先发 dispose 再发 engine_close 的语义）；fixture 见 dispose-now 即退
    agent.sendFrame(first.channelId, 'dispose-now')
    agent.send({ v: 1, kind: SUBAGENT_CONTROL_FRAME_KINDS.engineClose, channelId: first.channelId })
    const closed = await agent.waitForFrame(
      (f) => f.kind === SUBAGENT_CONTROL_FRAME_KINDS.engineClosed && f.channelId === first.channelId,
      'engine_closed for first channel',
    )
    expect(closed.reason).toBe(SUBAGENT_CONTROL_CLOSED_REASONS.engineExit)
    // engine_close 只影响该 channel：第二通道不受波及（响应形态 fixture，可回帧验证存活）
    agent.sendFrame(second.channelId, JSON.stringify({ id: 'still-alive' }))
    await agent.waitFor((f) => f.kind === SUBAGENT_CONTROL_FRAME_KINDS.engineFrame, 'second channel still frames')
  })

  it('engine_close 无 grace 时间窗：发送 stdin EOF 通知，引擎自行延迟退出不被提前杀，exit 后收割并回真实 code', async () => {
    const { killed, killGroup } = killGroupRecorder()
    const { agent } = await connectAgent({ killGroup })
    // 引擎收到 bye 后延迟退出（模拟 dispose 异步落盘）；engine_close 在其退出前到达
    const { channelId, pid } = expectOpened(
      await agent.open(launchSpec({ args: ['--exit-on', 'bye', '--exit-code', '0', '--exit-delay-ms', '200'] }), 1),
    )
    agent.sendFrame(channelId, 'bye')
    agent.send({ v: 1, kind: SUBAGENT_CONTROL_FRAME_KINDS.engineClose, channelId })
    const closed = await agent.waitForFrame(
      (f) => f.kind === SUBAGENT_CONTROL_FRAME_KINDS.engineClosed && f.channelId === channelId,
      'engine_closed after natural delayed exit',
    )
    // 未被 3s grace（或注入的任何 grace）抢占为 killed_by_control：按真实退出归因
    expect(closed.reason).toBe(SUBAGENT_CONTROL_CLOSED_REASONS.engineExit)
    expect(closed.code).toBe(0)
    expect(killed).toContain(pid)
  })

  it('engine_open 失败面：相对路径 invalid_launch / 根会话不一致 session / 重复 id duplicate', async () => {
    const { agent } = await connectAgent()

    const rel = await agent.open(launchSpec({ entryPath: 'relative/engine.mjs' }), 'r1')
    expect(rel.failed?.code).toBe('invalid_launch')

    const mismatch = await agent.open(launchSpec({ mainSessionId: 'sess-other' }), 'r2')
    expect(mismatch.failed?.code).toBe('session')

    const dup = expectOpened(await agent.open(launchSpec({ args: ['--hang'] }), 'dup'))
    expect(dup.channelId).toBeTruthy()
    const dup2 = await agent.openExpectFailed(launchSpec({ args: ['--hang'] }), 'dup')
    expect(dup2.code).toBe('duplicate')
  })

  it('open 无时间窗：launch 解析挂起不判超时不杀占位；解析完成后正常 engine_opened', async () => {
    type Launch = { command: string; args: string[]; electronRunAsNode: boolean }
    let resolveSlow!: (launch: Launch) => void
    const { agent } = await connectAgent({
      resolveLaunch: () => new Promise<Launch>((res) => { resolveSlow = res }),
    })
    agent.send({ v: 1, kind: SUBAGENT_CONTROL_FRAME_KINDS.engineOpen, id: 'slow-open', launch: launchSpec() })
    // 序锚（非固定 sleep）：后发一条必失败回的 open（相对路径 invalid_launch），其回包到达
    // = 'slow-open' 帧已被完整处理并进入 pendingOpens，此刻不得有 engine_open_failed/open_timeout
    const invalid = await agent.openExpectFailed(launchSpec({ entryPath: 'relative/x.mjs' }), 'barrier-open')
    expect(invalid.code).toBe('invalid_launch')
    expect(agent.frames.some((f) => f.kind === SUBAGENT_CONTROL_FRAME_KINDS.engineOpenFailed && String(f.id) === 'slow-open')).toBe(false)

    resolveSlow({ command: process.execPath, args: ['-e', 'process.exit(0)'], electronRunAsNode: false })
    const opened = await agent.waitForFrame(
      (f) => f.kind === SUBAGENT_CONTROL_FRAME_KINDS.engineOpened && String(f.id) === 'slow-open',
      'slow-open eventually opened',
    )
    expect(opened.channelId).toBeTruthy()
    agent.destroy()
  })

  it('背压溢出：下行队列超上限 → error engine_backpressure_overflow + engine_closed killed_by_control + 组杀', async () => {
    // 注入 fake stdin（write 恒 false）制造确定性背压——不再依赖「大帧写满内核缓冲」
    // 的平台行为（Linux 写穿曾致本用例黑盒不可触达而 skip，现移除 skip）。
    const { killed, killGroup } = killGroupRecorder()
    const { agent } = await connectAgent({
      channelQueueMaxBytes: 64 * 1024,
      downStdinForTest: () => fakeBackpressuredStdin(),
      killGroup,
    })
    const { channelId, pid } = expectOpened(await agent.open(launchSpec({ args: ['--no-read-stdin'] }), 1))
    // 70KB 首帧：write 返回 false 但已被 Node 受理 → 只登记 drain 等待、不入队（R3-N1）；
    // 第二帧在背压期真正入队，70KB > 64KB 队列上限 → 显式失败（不丢帧、不静默）。
    agent.sendFrame(channelId, `x${'y'.repeat(70 * 1024)}`)
    agent.sendFrame(channelId, `x${'y'.repeat(70 * 1024)}`)
    const error = await agent.waitForFrame(
      (f) => f.kind === SUBAGENT_CONTROL_FRAME_KINDS.error && f.code === 'engine_backpressure_overflow',
      'overflow error frame',
    )
    // m-rt-7：recovery 必须是可执行文案（SDK 词表），不能是错误码复读
    expect(String(error.recovery)).toContain('reduce concurrent subagent fan-out')
    expect(String(error.recovery)).not.toBe('engine_backpressure_overflow')
    await expectKilledByControlClose(agent, pid, killed)
  })

  it('下行帧超限：maxFrameBytes 小值 → error frame_too_large + 关通道（连接保持）', async () => {
    const { killed, killGroup } = killGroupRecorder()
    const { server, agent } = await connectAgent({
      maxFrameBytes: 1024,
      killGroup,
    })
    const { channelId, pid } = expectOpened(await agent.open(launchSpec({ args: ['--hang'] }), 1))
    agent.sendFrame(channelId, 'z'.repeat(2048))
    const oversizeError = await agent.waitForFrame(
      (f) => f.kind === SUBAGENT_CONTROL_FRAME_KINDS.error && f.code === 'engine_frame_too_large',
      'frame_too_large error',
    )
    // m-rt-7：下行超限走 handleOversize，recovery 已是可执行指引（非错误码）
    expect(String(oversizeError.recovery)).toContain('Split the payload')
    await expectKilledByControlClose(agent, pid, killed)
    // 通道已关：后续该通道帧回 unknown_channel error（连接未被销毁——hello 后畸形/未知通道不升连）
    agent.sendFrame(channelId, 'after-close')
    await agent.waitForFrame((f) => f.kind === SUBAGENT_CONTROL_FRAME_KINDS.error && f.code === 'unknown_channel', 'unknown_channel error')
    // 连接仍活：unknown_channel 回帧本身就是服务端仍在处理该连接的证据；台账同步断言
    expect(server.getConnectionCountForTest()).toBe(1)
  })

  it('上行帧超限：引擎 stdout 巨行 → error + 杀组关通道', async () => {
    const { killed, killGroup } = killGroupRecorder()
    const { agent } = await connectAgent({
      maxFrameBytes: 1024,
      killGroup,
    })
    const { pid } = expectOpened(await agent.open(launchSpec({ args: ['--emit-size', '2048', '--hang'] }), 1))
    await agent.waitForFrame(
      (f) => f.kind === SUBAGENT_CONTROL_FRAME_KINDS.error && f.code === 'engine_frame_too_large',
      'up-direction frame_too_large',
    )
    const upOversizeError = agent.frames.find(
      (f) => f.kind === SUBAGENT_CONTROL_FRAME_KINDS.error && f.code === 'engine_frame_too_large',
    ) as Record<string, unknown>
    // m-rt-7：recovery 是 SDK 恢复文案（不是错误码复读）
    expect(String(upOversizeError.recovery)).toContain('Shrink the task/result payload')
    await agent.waitForFrame((f) => f.kind === SUBAGENT_CONTROL_FRAME_KINDS.engineClosed, 'engine_closed')
    expect(killed).toContain(pid)
  })

  it('down 方向连接级聚合上限：多通道累加越界 → 仅触发通道失败（error + engine_closed），其它通道保持 open', async () => {
    // per-channel 上界放宽到 8MB；连接级 down 聚合上界压到 100KB——两个 70KB
    // 待写帧累加即越界（fake stdin write 恒 false、drain 永不触发，通道确定性地
    // 停在背压态，首帧之后到达的帧才真正入队列）。
    // fake stdin 只注入背压通道（a/b，open 后登记）；健康通道 c 用引擎桩 stdin——
    // 它是「still-accepted 帧已被服务端处理完毕」的序锚：同连接帧逐帧同步处理，
    // c 的 ping 回包到达即证明先发的 still-accepted 已处理（溢出判定已执行）。
    const { killed, killGroup } = killGroupRecorder()
    const backpressuredChannels = new Set<string>()
    const { server, agent } = await connectAgent({
      channelQueueMaxBytes: 8 * 1024 * 1024,
      connectionQueueMaxBytes: 100 * 1024,
      downStdinForTest: (channelId) => backpressuredChannels.has(channelId) ? fakeBackpressuredStdin() : undefined,
      killGroup,
    })
    const a = expectOpened(await agent.open(launchSpec({ engineId: 'fake-engine-a', args: ['--no-read-stdin'] }), 'agg-a'))
    const b = expectOpened(await agent.open(launchSpec({ engineId: 'fake-engine-b', args: ['--no-read-stdin'] }), 'agg-b'))
    backpressuredChannels.add(a.channelId)
    backpressuredChannels.add(b.channelId)
    const c = expectOpened(await agent.open(launchSpec({ engineId: 'fake-engine-c', args: [] }), 'agg-c'))

    const frame = 'x'.repeat(70 * 1024)
    // 每通道首帧 write=false 但已被 Node 受理（不入队）；第二帧才真正入队 —— 聚合
    // 上限判据只看入队帧（R3-N1 + R2-B-U-3 口径）：A 70KB 入队后 B 的 70KB 使
    // 聚合 140KB > 100KB → 仅 B 被判溢出。
    agent.sendFrame(a.channelId, frame) // A 首帧：drain 等待，不入队
    agent.sendFrame(b.channelId, frame) // B 首帧：同上
    agent.sendFrame(a.channelId, frame) // A 第二帧：入队（70KB < 100KB 聚合）
    agent.sendFrame(b.channelId, frame) // B 第二帧：A+B 聚合 140KB > 100KB → 仅 B 被判溢出

    const error = await agent.waitForFrame(
      (f) => f.kind === SUBAGENT_CONTROL_FRAME_KINDS.error && f.code === 'engine_backpressure_overflow',
      'down aggregate overflow error',
    )
    expect(error.channelId).toBe(b.channelId)
    expect(String(error.message)).toContain('connection aggregate')
    const closed = await agent.waitForFrame(
      (f) => f.kind === SUBAGENT_CONTROL_FRAME_KINDS.engineClosed && f.channelId === b.channelId,
      'engine_closed for aggregate-overflow channel',
    )
    expect(closed.reason).toBe(SUBAGENT_CONTROL_CLOSED_REASONS.killedByControl)
    expect(killed).toContain(b.pid)

    // 其它通道不受影响：台账仍 open、无 error/engine_closed 帧，且仍可受理下行帧
    expect(server.getChannelForTest(a.channelId)?.state).toBe('open')
    expect(agent.errorFrames().some((f) => f.channelId === a.channelId)).toBe(false)
    expect(agent.closedFrames().some((f) => f.channelId === a.channelId)).toBe(false)
    agent.sendFrame(a.channelId, 'still-accepted')
    // 序锚：c 的 ping 在 still-accepted 之后发出，其回包到达 = 同连接先发帧已处理
    // 完毕（溢出判定已执行且未误判）——替代固定 150ms 观察窗
    agent.sendFrame(c.channelId, JSON.stringify({ id: 'still-accepted-ping' }))
    await agent.waitForFrame(
      (f) => f.kind === SUBAGENT_CONTROL_FRAME_KINDS.engineFrame && String(f.line).includes('still-accepted-ping'),
      'healthy channel ping response (order anchor after still-accepted)',
    )
    expect(agent.errorFrames().some((f) => f.channelId === a.channelId)).toBe(false)
    agent.destroy()
  })

  it('down 聚合上限只在入队时判定：慢通道积压到上限，健康通道小帧仍写入且不被杀', async () => {
    // 回归 R2-B-U-3 + R3-N1：上限判定只在真正入队时执行；`stdin.write` 返回 false
    // 的帧已被 Node 受理、不入队（drain 时不重写）。慢通道把连接级聚合推到恰好上限
    // （等于上限不算越界），健康通道的小帧写入返回 true → 不得触发聚合溢出。
    // 慢通道首帧取 1MB（远大于任何平台管道缓冲）确保 write 必然返回 false、进入
    // drain 等待而不入队；随后两帧（1MB + 4KB）真正入队把聚合顶到恰好上限。
    const limit = 1024 * 1024 + 4096
    const { server, agent } = await connectAgent({
      channelQueueMaxBytes: 8 * 1024 * 1024,
      connectionQueueMaxBytes: limit,
    })
    const slow = expectOpened(
      await agent.open(launchSpec({ engineId: 'fake-engine-slow', args: ['--no-read-stdin'] }), 'slow'),
    )
    const healthy = expectOpened(
      await agent.open(launchSpec({ engineId: 'fake-engine-healthy', args: [] }), 'healthy'),
    )

    // 慢通道：1MB 首帧 write=false（已被 Node 受理、不入队）；再用 1MB 帧入队、
    // 4KB 帧把聚合顶到恰好上限（入队判据为 > limit；等于上限不算越界）
    agent.sendFrame(slow.channelId, 'x'.repeat(1024 * 1024 - 1))
    agent.sendFrame(slow.channelId, 'x'.repeat(1024 * 1024 - 1))
    agent.sendFrame(slow.channelId, 'x'.repeat(4096 - 1))
    // 同一连接上的下一帧：健康通道（读 stdin）小帧——写返回 true，不入队
    agent.sendFrame(healthy.channelId, JSON.stringify({ id: 'healthy-ping' }))

    // 健康通道仍能正常往返（真正写入 + 引擎回包），而非仅被静默丢帧
    await agent.waitFor(
      (f) => f.kind === SUBAGENT_CONTROL_FRAME_KINDS.engineFrame
        && String(f.line).includes('healthy-ping'),
      'healthy channel still writes through',
    )
    expect(server.getChannelForTest(healthy.channelId)?.state).toBe('open')
    expect(server.getChannelForTest(slow.channelId)?.state).toBe('open')
    expect(agent.errorFrames().some((f) => f.channelId === healthy.channelId)).toBe(false)
    expect(agent.errorFrames().some((f) => f.channelId === slow.channelId)).toBe(false)
    agent.destroy()
  })

  it('背压 down 方向每帧恰好投递一次：慢读者恢复后不重写已受理帧（R3-N1）', async () => {
    // 回归 R3-N1：write 返回 false 只表示内核缓冲已满（数据已被受理），旧实现把它
    // 同时入队，drain 时重写 → 背压下的 run/cancel/dispose 帧双投。这里让引擎前
    // 若干帧不读 stdin（write 恒 false → 进入背压），随后恢复读取并逐帧回 response；
    // 断言 120 个 id 全部且仅出现一次、顺序保持（FIFO）、无 error 帧。
    const { agent } = await connectAgent()
    const { channelId } = expectOpened(
      await agent.open(launchSpec({ engineId: 'fake-engine-paused', args: ['--stdin-pause'] }), 1),
    )
    const engine = engineOf()

    const total = 120
    const ids = Array.from({ length: total }, (_, i) => `bp-${String(i)}`)
    for (const id of ids) {
      agent.sendFrame(channelId, JSON.stringify({ id, payload: 'p'.repeat(4096) }))
    }

    const responseIds = (): string[] => agent.engineFrameLines().flatMap((line) => {
      try {
        const parsed = JSON.parse(line) as Record<string, unknown>
        return parsed.type === 'response' && typeof parsed.id === 'string' && parsed.id.startsWith('bp-')
          ? [parsed.id]
          : []
      } catch {
        return []
      }
    })

    // 背压期结束由测试显式触发（不设墙钟窗口）：首帧已受理（write=false）后放开读取，
    // drain 冲刷队列——旧 bug 的重写副本会在 flush 批次里排到队列头部，末帧 response
    // 到齐时重复帧必然已到达 frames，下方面断言可直接判定
    await waitFor(() => engine.stdin.written.length >= 1, 'first frame accepted under backpressure')
    engine.stdin.release()
    await waitFor(() => new Set(responseIds()).size === total, 'all backpressured frames echoed')
    const received = responseIds()
    expect(received).toHaveLength(total)
    expect(new Set(received).size).toBe(total)
    expect(received).toEqual(ids)
    expect(agent.errorFrames()).toEqual([])
    agent.destroy()
  })

  it('engine_close 窗内正常退出 → 不打「exited unexpectedly」warn（intentional 路径日志口径）', async () => {
    const { warnSpy, logSpy } = spyIntentionalCloseLogs()
    const { killed, killGroup } = killGroupRecorder()
    const { agent } = await connectAgent({
      killGroup,
    })
    const { channelId, pid } = expectOpened(
      await agent.open(launchSpec({ args: ['--exit-on', 'dispose-now'] }), 1),
    )
    // dispose 帧送达 → engine_close 先受理（intentionalClose）→ 引擎退出
    await intentionalClose(agent, channelId)
    // 组杀判据与日志口径解耦（R2-B-U-2）：intentional 退出同样执行组杀兜底
    expect(killed).toContain(pid)

    expectIntentionalCloseLogs(warnSpy, logSpy, channelId)
    agent.destroy()
  })

  it('engine_close 受理 + 引擎带子进程自行退出 → 组杀兜底仍收割残留子进程，且日志不误报', async () => {
    // 回归 R2-B-U-2：intentionalClose 曾同时抑制 exit 后的 killEngineGroup，
    // engine_close 窗内引擎自行退出时残留子进程失去孤儿兜底。现在两判据解耦：
    // 日志按 intentional 口径（不报意外），组杀按「exit 且未 killRequested」照常执行。
    const { warnSpy, logSpy } = spyIntentionalCloseLogs()
    const { killed, killGroup } = killGroupRecorder()
    const { agent } = await connectAgent({
      killGroup,
    })
    const { channelId, pid } = expectOpened(
      await agent.open(launchSpec({ args: ['--spawn-child', '--exit-on', 'dispose-now'] }), 1),
    )
    const childPid = await childPidOrThrow(agent)
    expect(childPid).toBeGreaterThan(0)

    // dispose 帧送达 → engine_close 先受理（intentionalClose）→ 引擎退出
    await intentionalClose(agent, channelId)
    // 关键断言：组杀兜底不被日志分类豁免（按引擎组 pid 杀；真实孤儿收割见门控用例）
    expect(killed).toContain(pid)

    expectIntentionalCloseLogs(warnSpy, logSpy, channelId)
    agent.destroy()
  })

  it('destroy（deinit）：全通道组杀 + socket 文件删除', async () => {
    const { killed, killGroup } = killGroupRecorder()
    const { server, agent, dataDir } = await connectAgent({
      killGroup,
    })
    const { pid } = expectOpened(await agent.open(launchSpec({ args: ['--hang'] }), 1))
    await server.destroy()
    expect(killed).toContain(pid)
    expect(existsSync(join(dataDir, 'run', `subagent-${process.pid}.sock`))).toBe(false)
  })

  // ── D5 修复组 G2（m-rt-1 / m-rt-2 / planner②/③/④ / A8）──────────────

  it('m-rt-1：C→R 多字节 UTF-8 跨 chunk 边界不被撕裂（汉字拆两块 → 引擎收到原字）', async () => {
    const { agent } = await connectAgent()
    const { channelId } = expectOpened(await agent.open(launchSpec({ args: ['--echo-line'] }), 1))

    const frame = {
      v: 1,
      kind: SUBAGENT_CONTROL_FRAME_KINDS.engineFrame,
      channelId,
      line: '前中后',
    }
    const buf = Buffer.from(`${JSON.stringify(frame)}\n`, 'utf8')
    const markerIndex = buf.indexOf(Buffer.from('中', 'utf8'))
    expect(markerIndex).toBeGreaterThan(0)
    // 在「中」的 3 字节序列内部切开：逐 chunk toString 会得到 U+FFFD
    await agent.sendBuffers([buf.subarray(0, markerIndex + 1), buf.subarray(markerIndex + 1)])

    const echoed = await agent.waitForFrame(
      (f) => f.kind === SUBAGENT_CONTROL_FRAME_KINDS.engineFrame && String(f.line).includes('"echo"'),
      'engine echo line',
    )
    const outer = JSON.parse(String(echoed.line)) as { type: string; line: string }
    expect(outer.type).toBe('echo')
    // control server 把 engine_frame.line 的**内层载荷**写入引擎 stdin（信封不透明）
    expect(outer.line).toBe('前中后')
    agent.destroy()
  })

  it('m-rt-1：R→C stdout 多字节 UTF-8 跨 chunk 边界不被撕裂（fixture 拆分「中」）', async () => {
    const { agent } = await connectAgent()
    await agent.open(launchSpec({ args: ['--emit-split-utf8', '--hang'] }), 1)
    await agent.waitFor(
      (f) => f.kind === SUBAGENT_CONTROL_FRAME_KINDS.engineFrame && f.line === '中',
      'split UTF-8 stdout reassembled',
    )
    agent.destroy()
  })

  it('A8：200KB 正向 prompt 经 control 通道完整送达引擎 stdin（字节数一致）', async () => {
    const { agent } = await connectAgent()
    const { channelId } = expectOpened(await agent.open(launchSpec({ args: ['--ack-stdin-bytes'] }), 1))
    // 200KB（含多字节 CJK）：既验证大帧完整送达，又覆盖大帧下的 UTF-8 解码
    const prompt = '中'.repeat(50_000) + 'a'.repeat(200 * 1024 - 150_000)
    expect(Buffer.byteLength(prompt, 'utf8')).toBe(200 * 1024)
    agent.sendFrame(channelId, prompt)
    const ack = await agent.waitForFrame(
      (f) => f.kind === SUBAGENT_CONTROL_FRAME_KINDS.engineFrame && String(f.line).includes('"ack"'),
      'engine stdin byte ack',
    )
    expect((JSON.parse(String(ack.line)) as { bytes: number }).bytes).toBe(Buffer.byteLength(prompt, 'utf8'))
    agent.destroy()
  })

  it('m-rt-2：背压期控制帧不越过已排队数据帧（engine_closed 在全部 engine_frame 之后）', async () => {
    const { server, agent } = await connectAgent({
      channelQueueMaxBytes: 16 * 1024 * 1024,
      connectionQueueMaxBytes: 64 * 1024 * 1024,
    })
    const { channelId } = expectOpened(await agent.open(
      launchSpec({ args: ['--emit-lines-on', 'emit-now', '8', String(1024 * 1024), '--exit-on', 'die-now'] }),
      1,
    ))
    // 追加观测 listener（flowing 模式下多 listener 广播同一 chunk，不改变服务端自身
    // 的消费行为）：runtime 已消费的引擎 stdout 字节数——「emit 帧已全部解析并写入
    // up 出口（out 队列）」的确定性信号（服务端 data 回调内同步完成解析与 writeFrame）
    const engineStdout = server.getChannelForTest(channelId)?.child?.stdout
    expect(engineStdout, 'engine stdout stream must exist').toBeDefined()
    // 全部 emit 帧进入 up 出口的事件信号（data 流累加达 8MB 即 resolve；无轮询）
    const emittedBytesThreshold = 8 * 1024 * 1024
    const allEmitFramesQueued = new Promise<void>((resolve) => {
      let stdoutBytesSeen = 0
      const onData = (chunk: Buffer): void => {
        stdoutBytesSeen += chunk.length
        if (stdoutBytesSeen < emittedBytesThreshold) return
        engineStdout!.off('data', onData)
        resolve()
      }
      engineStdout!.on('data', onData)
    })

    // 客户端停止读取 → 服务端 socket 背压；引擎此时发 8MB 帧，全部进入 up 队列
    agent.pause()
    agent.sendFrame(channelId, 'emit-now')
    // 全部 emit 帧进入 up 出口后才发 die-now：引擎侧发出即入 server 的 data 回调
    // （同步完成解析与 writeFrame）——engine_closed 的入队时点无论落在 exit 回调哪
    // 一侧都必然排在全部数据帧之后（替代固定 300ms×2 盲等）
    await allEmitFramesQueued
    agent.sendFrame(channelId, 'die-now') // 引擎退出 → engine_closed 必须在已排队帧之后
    agent.resume()

    await agent.waitForFrame(
      (f) => f.kind === SUBAGENT_CONTROL_FRAME_KINDS.engineClosed && f.channelId === channelId,
      'engine_closed after backpressure drained',
    )
    const closedIndex = agent.frames.findIndex(
      (f) => f.kind === SUBAGENT_CONTROL_FRAME_KINDS.engineClosed && f.channelId === channelId,
    )
    const lastDataIndex = agent.lastIndexOfKind(SUBAGENT_CONTROL_FRAME_KINDS.engineFrame, channelId)
    expect(lastDataIndex).toBeGreaterThanOrEqual(0)
    expect(lastDataIndex).toBeLessThan(closedIndex)
    const dataFrames = agent.frames.filter(
      (f) => f.kind === SUBAGENT_CONTROL_FRAME_KINDS.engineFrame && f.channelId === channelId,
    )
    expect(dataFrames).toHaveLength(8)
    agent.destroy()
  })

  it('m-rt-2：连接级溢出先 flush error 再 end（暂停读取后恢复仍收到 error 帧）', async () => {
    const { server, agent } = await connectAgent({
      channelQueueMaxBytes: 64 * 1024 * 1024,
      connectionQueueMaxBytes: 512 * 1024,
    })
    const { channelId } = expectOpened(await agent.open(
      // 3 × 300KB：首帧直接写（write=false → awaitingDrain），第二帧入队，第三帧使
      // 连接级聚合 600KB > 512KB → overflow 裁决时队列非空（error 排在数据帧之后）。
      launchSpec({ args: ['--emit-lines-on', 'emit-now', '3', String(300 * 1024)] }),
      1,
    ))
    // overflow 裁决的确定性信号 = 连接级溢出日志（overflowConnection 裁决时必打）——
    // 先装 spy 再触发（事件驱动：warn 调用即 resolve，无轮询无窗口漏事件）
    const overflowWarned = new Promise<void>((resolve) => {
      vi.spyOn(logger, 'warn').mockImplementation((message: string) => {
        if (message.includes('connection queue overflow')) resolve()
      })
    })
    agent.pause()
    agent.sendFrame(channelId, 'emit-now')
    await overflowWarned
    // m-rt-2 关键断言：overflow 后不得立即 destroy——error 帧需先 flush（有界等待），
    // 客户端暂停读取期间连接必须仍登记（回退成「写完即 destroy」时这里已为 0）。
    expect(server.getConnectionCountForTest()).toBe(1)
    agent.resume()

    const error = await agent.waitForFrame(
      (f) => f.kind === SUBAGENT_CONTROL_FRAME_KINDS.error && f.code === 'engine_backpressure_overflow',
      'connection overflow error delivered after flush',
    )
    expect(String(error.message)).toContain('connection queue overflow')
    // m-rt-7：connection-level 成因标注必须在 recovery 文案里（不是错误码复读）
    expect(String(error.recovery)).toContain('Connection-level overflow')
    expect(String(error.recovery)).toContain('reduce concurrent subagent fan-out')
    // error 是关闭前最后可依赖的失败信号：连接随后被 end（FIN）而非无痕 destroy
    await agent.closed
  })

  it('m-rt-2 观测：连接级溢出裁决后的 engine frame 丢弃点 warn-once 留痕（不再静默）', async () => {
    _resetWarnOnceForTest()
    const { agent } = await connectAgent({
      channelQueueMaxBytes: 64 * 1024 * 1024,
      connectionQueueMaxBytes: 512 * 1024,
    })
    const { channelId } = expectOpened(await agent.open(
      // 100 × 10KB 单批：同一条 data 事件的泵循环内跨过连接级聚合上限（512KB）——溢出
      // 裁决发生在循环中段，剩余已缓冲行在同一 tick 内继续走到 writeUp 早返回（exit
      // 事件无法插入单 tick），确定性命中丢弃点；事后补帧不可用（裁决同步杀引擎组）。
      launchSpec({ args: ['--emit-lines-on', 'emit-now', '100', '10240'] }),
      1,
    ))
    agent.pause()
    agent.sendFrame(channelId, 'emit-now') // 单批 100 × 10KB：同一 data 事件内跨过上限
    // 溢出裁决日志走 logger.warn（overflowConnection）；warnOnce 丢帧留痕走 console.warn
    // （runtime warn-once 惯例）——两个出口分别取证
    const overflowWarnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    const consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await vi.waitFor(() => {
      expect(overflowWarnSpy.mock.calls.some((c) => String(c[0]).includes('connection queue overflow'))).toBe(true)
    }, { interval: 1 })

    // 溢出裁决点之后的已缓冲行在同一 tick 内被 writeUp 早返回丢弃 + warn-once 留痕
    //（生产排障断点：subagent ask_user 反向帧恰逢溢出裁决后处理时，此前宿主收不到帧且零留痕）
    await vi.waitFor(() => {
      expect(consoleWarnSpy.mock.calls.some((c) => String(c[0]).includes('dropped after connection-level overflow'))).toBe(true)
    }, { interval: 1 })

    // warn-once 语义：同一连接的丢弃只出声一次（本批剩余行即使继续丢弃也不重复）
    const dropWarnings = consoleWarnSpy.mock.calls.filter((c) =>
      String(c[0]).includes('dropped after connection-level overflow'))
    expect(dropWarnings).toHaveLength(1)
    expect(String(dropWarnings[0]?.[0])).toContain(`channelId=${channelId}`)
    agent.destroy()
  })

  it('planner②：opening 占位计入每连接 channel 上限（并发 open 不能绕过）', async () => {
    const { server, agent } = await connectAgent({
      maxChannelsPerConnection: 2,
      resolveLaunch: () => new Promise(() => {}), // 两个 open 都停在 opening 占位
    })
    agent.send({ v: 1, kind: SUBAGENT_CONTROL_FRAME_KINDS.engineOpen, id: 'p1', launch: launchSpec() })
    agent.send({ v: 1, kind: SUBAGENT_CONTROL_FRAME_KINDS.engineOpen, id: 'p2', launch: launchSpec() })
    // handleEngineOpen 全同步（同连接 frame 按序逐条处理）：p1/p2 已入 pendingOpens 占位，
    // 第三个 open 直接命中 channel_limit
    const third = await agent.openExpectFailed(launchSpec(), 'p3')
    expect(third.code).toBe('channel_limit')
    agent.destroy()
  })

  it.skipIf(isWin32)('planner③：存量 run/ 与 subagent-engines/ 0755 → init 收敛为 0700', async () => {
    const { dataDir } = await setupServer({}, (dir) => {
      const runDir = getControlRunDir(dir)
      const enginesDir = getControlEnginesDir(dir)
      mkdirSync(runDir, { recursive: true })
      mkdirSync(enginesDir, { recursive: true })
      chmodSync(runDir, 0o755) // 旧 relay 时代形态（mkdirSync mode 对已存在目录不生效）
      chmodSync(enginesDir, 0o755)
      expect(statSync(runDir).mode & 0o777).toBe(0o755)
    })
    expect(statSync(getControlRunDir(dataDir)).mode & 0o777).toBe(0o700)
    expect(statSync(getControlEnginesDir(dataDir)).mode & 0o777).toBe(0o700)
  })

  it('planner④：pid 文件 tmp+rename 原子写（可解析、无 tmp 残留、0600）', async () => {
    const { agent, dataDir } = await connectAgent()
    const { channelId } = expectOpened(await agent.open(launchSpec({ args: ['--hang'] }), 1))

    const enginesDir = getControlEnginesDir(dataDir)
    const entries = readdirSync(enginesDir)
    expect(entries.some((name) => name.includes('.tmp-'))).toBe(false)
    const pidFiles = entries.filter((name) => name.endsWith('.pid'))
    expect(pidFiles).toHaveLength(1)
    const pidFile = join(enginesDir, pidFiles[0])
    const record = JSON.parse(await readFile(pidFile, 'utf-8')) as Record<string, unknown>
    expect(record.pid).toBeGreaterThan(0)
    expect(record.engineId).toBe('fake-engine')
    expect(record.mainSessionId).toBe('sess-root-1')
    if (!isWin32) expect(statSync(pidFile).mode & 0o777).toBe(0o600)
    void channelId
    agent.destroy()
  })

  it('迟到 stdout 行（通道终局后到达）：无损外置到会话树 logs 域留痕，不下发 engine_frame', async () => {
    const { agent, dataDir } = await connectAgent()
    const { channelId } = expectOpened(await agent.open(launchSpec(), 'late-1'))
    const engine = engineOf()
    const framesBefore = agent.engineFrameLines().length

    engine.exitWith(0, null)
    await agent.waitForFrame(
      (f) => f.kind === SUBAGENT_CONTROL_FRAME_KINDS.engineClosed && f.channelId === channelId,
      'engine_closed',
    )

    _resetWarnOnceForTest()
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    // 丢弃行为不变（通道已终局，转发无消费方）：管道残留的迟到帧在 ctxs 摘除后到达，整行外置
    const lateLine = JSON.stringify({ id: 'ask-1', method: 'ask_user', channelId, params: { title: '迟到问题文本' } })
    engine.stdout.emit('data', Buffer.from(`${lateLine}\npartial`, 'utf8'))

    const spillPath = join(getSessionLogsDir('sess-root-1', dataDir), `late-stdout-${channelId}.log`)
    expect(existsSync(spillPath)).toBe(true)
    expect(await readFile(spillPath, 'utf-8')).toBe(`${lateLine}\n`)
    expect(agent.engineFrameLines()).toHaveLength(framesBefore)
    expect(warnSpy).toHaveBeenCalledTimes(1)
    const message = String(warnSpy.mock.calls[0]?.[0])
    expect(message).toContain(`arrived after channel closed channelId=${channelId}`)
    expect(message).toContain(`spilled path=${spillPath}`)
    expect(message).toContain(`headers=${JSON.stringify({ id: 'ask-1', method: 'ask_user', channelId })}`)
    expect(message).not.toContain('迟到问题文本')
    agent.destroy()
  })

  it('m-rt-8：open 占位中止（连接断开）后迟到 resolveLaunch 失败 → 不二次回包、不抛错', async () => {
    let rejectLaunch!: (reason?: unknown) => void
    const { agent } = await connectAgent({
      resolveLaunch: () => new Promise((_resolve, reject) => { rejectLaunch = reject }),
    })
    agent.send({ v: 1, kind: SUBAGENT_CONTROL_FRAME_KINDS.engineOpen, id: 'late-open', launch: launchSpec() })
    // 序锚：另开一个必失败的 open 拿到回复 = 前一帧 engine_open 已进入 pendingOpens 占位
    const barrier = await agent.openExpectFailed(launchSpec({ entryPath: 'relative/b.mjs' }), 'barrier')
    expect(barrier.code).toBe('invalid_launch')
    // 连接断开（destroyConnection 将 pendingOpens 全部标 aborted 并清空）：触发迟到 reject 分支
    agent.destroy()
    rejectLaunch(new Error('late resolve failure'))
    // 微任务排空（无 IO 盲等）：若 failOpening 未按 aborted 门控短路会尝试对已销毁 socket 写帧
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r))
    const failures = agent.frames.filter(
      (f) => f.kind === SUBAGENT_CONTROL_FRAME_KINDS.engineOpenFailed && String(f.id) === 'late-open',
    )
    expect(failures).toHaveLength(0)
  })
})

/**
 * 进程治理（真进程组）——判据第 ③ 档「代码 + OS 组合行为」：组杀是否真收割孤儿、
 * kill-on-disconnect 真 fan-out、Windows 树杀兜底。没有完成信号可等，只能观测窗口，
 * 故移出默认单测层：本地默认跳过，CI 或按改动范围触发时设 TAIJI_TEST_INTEGRATION=1 真跑
 * （helper = test-guard/integration-gate.ts；登记见 docs/testing/e2e-map.json）。
 *
 * 真进程组用例 POSIX 断言 skipIf(win32)。
 */
describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
  `subagent-control server：进程治理（真进程组）${INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : ''}`,
  () => {
    beforeEach(() => { spawnGate.real = true })
    afterEach(() => { spawnGate.real = false })

    it('engine 意外退出留假 pi 子进程 → runtime 组杀收割（POSIX 负 pid 覆盖已死组长）', async () => {
      const { agent } = await connectAgent()
      const { channelId, pid } = expectOpened(await agent.open(launchSpec({ args: ['--spawn-child', '--exit-on', 'die-parent'] }), 1))
      // 等子进程 pid 上报（fixture stdout 首事件行）
      const childPid = await childPidOrThrow(agent)
      expect(childPid).toBeGreaterThan(0)
      expect(isPidAlive(childPid)).toBe(true)

      agent.sendFrame(channelId, 'die-parent') // fixture 父进程 exit 0，子进程残活
      const closed = await agent.waitForFrame((f) => f.kind === SUBAGENT_CONTROL_FRAME_KINDS.engineClosed, 'engine_closed')
      expect(closed.reason).toBe(SUBAGENT_CONTROL_CLOSED_REASONS.engineExit)
      // 组杀兜底：残活子进程被收割（无孤儿）
      await waitFor(() => !isPidAlive(childPid), 'orphan fake-pi reaped by group kill')
      await waitFor(() => !isPidAlive(pid), 'engine leader gone')
    })

    it('断连组杀（kill-on-disconnect）：socket 断开 → 该连接引擎 + 假 pi 子进程全灭', async () => {
      const { agent } = await connectAgent()
      const { pid } = expectOpened(await agent.open(launchSpec({ args: ['--spawn-child', '--hang'] }), 1))
      const childPid = await childPidOrThrow(agent)
      expect(childPid).toBeGreaterThan(0)

      agent.destroy()
      await waitFor(() => !isPidAlive(pid) && !isPidAlive(childPid), 'engine group reaped on disconnect')
    })

    it('planner①：Windows 树杀兜底 — 引擎已死后按 childSpawned 登记的 pid 逐个树杀', async () => {
      const killed: number[] = []
      const { agent } = await connectAgent({
        killPlatform: 'win32',
        // 注入树杀观察桩（不真杀）：验证 Windows 分支对 pidSet 的消费
        killGroup: (pid: number | null | undefined) => { if (typeof pid === 'number') killed.push(pid) },
      })
      const { channelId } = expectOpened(await agent.open(
        launchSpec({ args: ['--spawn-child', '--emit-host-child-frames', '--exit-on', 'die-parent'] }),
        1,
      ))
      // 等 host/childSpawned 反向信封被 runtime 读出并转发（pidSet 已登记）
      await agent.waitFor(
        (f) => f.kind === SUBAGENT_CONTROL_FRAME_KINDS.engineFrame && String(f.line).includes('host/childSpawned'),
        'host/childSpawned envelope forwarded',
      )
      // planner① 等的是 host/childSpawned 信封（非首事件行），wait 谓词与 childPidOrThrow 不同，内联解析
      const childPid = parseChildPid(agent.engineFrameLines())
      if (childPid === null) throw new Error('fixture did not report childPid')
      expect(isPidAlive(childPid)).toBe(true)

      try {
        agent.sendFrame(channelId, 'die-parent') // 引擎退出，taskkill 树根已死
        await agent.waitForFrame(
          (f) => f.kind === SUBAGENT_CONTROL_FRAME_KINDS.engineClosed && f.channelId === channelId,
          'engine_closed after parent exit',
        )
        await waitFor(() => killed.includes(childPid), 'child pid individually tree-killed on win32')
      } finally {
        try {
          process.kill(childPid, 'SIGKILL')
        } catch {
          // 已死（正常分支）
        }
      }
      agent.destroy()
    })
  },
)

const REAL_ENGINE_BIN = resolve(process.cwd(), '../pi-subagent-cli/bin/pi-subagent-cli.mjs')
const REAL_ENGINE_DIST = resolve(dirname(REAL_ENGINE_BIN), '../dist/main.js')
const FAKE_PI = resolve(process.cwd(), 'src/__tests__/fixtures/real-engine-fake-pi.mjs')

const ENGINE_PROTOCOL_VERSION = 1
const ROOT_SID = 'sess-real-engine-root'
const SKIP_ENV = 'TAIJI_SKIP_REAL_ENGINE_E2E'

/** 环境门禁：null = 可跑；字符串 = skip 理由（必带 console.warn，禁静默）。 */
function realEngineSkipReason(): string | null {
  if (process.env[SKIP_ENV] === '1') {
    const reason = `${SKIP_ENV}=1 (explicit opt-out)`
    console.warn(`[real-engine-e2e] skipped: ${reason}`)
    return reason
  }
  if (!existsSync(REAL_ENGINE_BIN)) {
    // bin 是仓内源码资产：缺失意味着入库/工作区损坏，必须硬失败而非 skip
    throw new Error(`[real-engine-e2e] engine bin missing: ${REAL_ENGINE_BIN}`)
  }
  if (!existsSync(REAL_ENGINE_DIST) && !process.features.typescript) {
    const reason =
      `pi-subagent-cli dist/main.js missing and Node ${process.version} lacks TS type-stripping `
      + '(workspace src fallback unavailable)'
    console.warn(
      `[real-engine-e2e] skipped: ${reason}; `
      + 'rebuild with `pnpm --filter @zhushanwen/pi-subagent-cli build`',
    )
    return reason
  }
  return null
}

const skipReason = realEngineSkipReason()

/** 集成门控叠加：门控关闭（本地 / merge 门禁）时门控理由优先展示；开启时回归原判据。 */
const gatedSkip = !INTEGRATION_TESTS_ENABLED || skipReason !== null
const gatedSkipLabel = !INTEGRATION_TESTS_ENABLED ? INTEGRATION_TESTS_SKIP_REASON : skipReason

const tmpDirs: string[] = []
const servers: SubagentControlServer[] = []
const agents: TestAgent[] = []

afterEach(async () => {
  for (const agent of agents.splice(0)) agent.destroy()
  for (const server of servers.splice(0)) {
    await server.destroy()
  }
  await Promise.all(tmpDirs.splice(0).map((d) => rmTmpDir(d)))
})

type EngineFrame = Record<string, unknown> & { id?: number | string; method?: string }

/**
 * 经 control 通道扮演引擎宿主：发送 engine-protocol 正向请求帧、应答反向请求
 * （host/* 反向通道是真实引擎生命周期的一部分：childSpawned/streamDelta…）。
 */
class ControlHost {
  readonly childPids: number[] = []
  private cursor = 0
  private unsubscribe: (() => void) | null = null

  constructor(private readonly agent: TestAgent) {}

  startReverseResponder(): void {
    // 新帧到达即触发（事件驱动替代 20ms 轮询）；已有帧先同步处理一次
    this.unsubscribe = this.agent.onActivity(() => this.pumpReverseRequests())
    this.pumpReverseRequests()
  }

  private pumpReverseRequests(): void {
    for (; this.cursor < this.agent.frames.length; this.cursor++) {
      const frame = this.agent.frames[this.cursor]
      if (frame.kind !== SUBAGENT_CONTROL_FRAME_KINDS.engineFrame) continue
      const parsed = parseLine(frame.line)
      if (parsed === null) continue
      if (typeof parsed.method === 'string' && parsed.method.startsWith('host/')) {
        if (parsed.method === 'host/childSpawned') {
          const pid = (parsed.params as { pid?: unknown } | undefined)?.pid
          if (typeof pid === 'number') this.childPids.push(pid)
          // 反向请求必须应答（未应答的 in-flight 请求会走引擎 30s 自灭计时）
          this.sendRaw({ id: parsed.id, result: { ok: true } })
        } else {
          // 分支引擎的反向方法（host/openHostBridge 等）本测试宿主未实现——按
          // subagent-engine-sdk 反向通道契约回 {unsupported:true}（宿主不支持时
          // 的约定形态），引擎 bootstrapChildHostBridge 据此走 legacy-host 优雅
          // 降级（非 required 不阻断 run）。通用 echo 会被判 malformed grant。
          this.sendRaw({ id: parsed.id, result: { unsupported: true } })
        }
      }
    }
  }

  stop(): void {
    this.unsubscribe?.()
    this.unsubscribe = null
  }

  /** 发一条引擎协议请求帧并等其应答（id 关联；应答帧同样是 engine_frame.line）。 */
  async request(frameId: number, method: string, params: unknown, timeoutMs = 30_000): Promise<EngineFrame> {
    this.sendRaw({ id: frameId, method, params })
    const frame = await this.agent.waitForFrame(
      (f) => {
        if (f.kind !== SUBAGENT_CONTROL_FRAME_KINDS.engineFrame) return false
        const parsed = parseLine(f.line)
        return parsed !== null && parsed.id === frameId
      },
      `engine response id=${String(frameId)} method=${method}`,
      timeoutMs,
    )
    return parseLine(frame.line) as EngineFrame
  }

  /** 等反向通道上报子进程 pid（responder 随新帧事件处理，事件驱动无轮询）。 */
  async waitForChildPid(timeoutMs = 30_000): Promise<number> {
    if (this.childPids.length === 0) {
      await this.agent.waitForFrame(
        (f) => f.kind === SUBAGENT_CONTROL_FRAME_KINDS.engineFrame && String(f.line).includes('host/childSpawned'),
        'host/childSpawned reverse request',
        timeoutMs,
      )
    }
    const pid = this.childPids[0]
    if (pid === undefined) throw new Error('host/childSpawned reverse request carried no pid')
    return pid
  }

  sendRaw(payload: unknown): void {
    this.agent.sendFrame(this.channelId, JSON.stringify(payload))
  }

  channelId = ''
}

function parseLine(line: unknown): EngineFrame | null {
  if (typeof line !== 'string') return null
  try {
    const parsed: unknown = JSON.parse(line)
    return typeof parsed === 'object' && parsed !== null ? (parsed as EngineFrame) : null
  } catch {
    return null
  }
}

describe.skipIf(gatedSkip)(
  `control server × 真实 pi-subagent-cli 引擎（跨包集成）${gatedSkipLabel ? `｜skip：${gatedSkipLabel}` : ''}`,
  () => {
  // 同文件内 control-server 的 spawn 桩（fake spawn）只服务进程内桩组；真实引擎集成
  // 需要真 spawn，故本 describe 打开真实通道（与原独立文件行为等价）。
  beforeEach(() => { spawnGate.real = true })
  afterEach(() => { spawnGate.real = false })
  it('engine_open → initialize → run（假 pi 往返）→ engine_close → engine_closed 全链', { timeout: 90_000 }, async () => {
    const dataDir = await makeTmpDir('real-engine-')
    tmpDirs.push(dataDir)
    // PATH 注入假 pi：真实引擎的 getPiInvocation 在自举守卫后按名字解析 `pi`
    const fakePiDir = join(dataDir, 'fake-pi-bin')
    mkdirSync(fakePiDir, { recursive: true })
    symlinkSync(FAKE_PI, join(fakePiDir, 'pi'))

    const server = makeServer(dataDir, {
      // piCommand 只用于推导引擎 PATH 前缀（runtime-sidecar 执行器走 process.execPath）
      piCommand: join(fakePiDir, 'pi'),
      runtimeEnv: {
        PATH: `${fakePiDir}${delimiter}${process.env.PATH ?? ''}`,
        HOME: process.env.HOME ?? '',
      },
    })
    servers.push(server)
    await server.init()

    const agent = new TestAgent(server.listeningSocketPath)
    agents.push(agent)
    await agent.opened
    agent.hello('real-engine-hello')

    // 1) engine_open：spawn 真实引擎 bin（dist/main.js 优先，workspace src fallback）
    const opened = expectOpened(await agent.open(
      launchSpec({
        engineId: 'pi',
        entryPath: REAL_ENGINE_BIN,
        args: [],
        cwd: dataDir,
        envPrefixes: ['PI_'],
        mainSessionId: ROOT_SID,
      }),
      'real-open',
    ))
    const host = new ControlHost(agent)
    host.channelId = opened.channelId
    host.startReverseResponder()

    try {
      // 2) initialize：真实协议版本协商 + 能力应答
      const init = await host.request(1, 'initialize', {
        protocolVersion: ENGINE_PROTOCOL_VERSION,
        hostInfo: { name: 'runtime-control-e2e', version: '0.0.0', dataRoot: dataDir },
        engineConfig: {},
      })
      expect(init.error).toBeUndefined()
      const initResult = init.result as { engineId: string; capabilities: { maxTurns: boolean } }
      expect(initResult.engineId).toBe('pi')
      expect(initResult.capabilities.maxTurns).toBe(true)

      // 3) run：真实引擎 spawn 假 pi 子进程，事件经 engine_frame 回流
      const runPromise = host.request(2, 'run', {
        runId: 'run-real-engine-1',
        task: { prompt: 'say hi', description: 'real-engine e2e', agent: 'worker' },
        ctx: {
          cwd: dataDir,
          sessionDir: join(dataDir, 'subagent-sessions'),
          model: 'fake-provider/fake-model',
          mainSessionId: ROOT_SID,
        },
      }, 45_000)
      // 假 pi 子进程 pid 经反向通道到达（真实 spawnEngineChild + 反向请求链）。
      // 不在此断言存活：run 收敛后引擎会立刻收割子进程，反向帧到达与收割的时序
      // 在并行负载下不可控；「确实执行过」由 run 终态内容证明，回收由收尾断言兜底。
      const childPid = await host.waitForChildPid()
      expect(childPid).toBeGreaterThan(0)

      const run = await runPromise
      expect(run.error).toBeUndefined()
      const runResult = run.result as {
        handle: { engineId: string; sessionRef: Record<string, string> }
        outcome: { content: string; usage?: { input: number } }
      }
      expect(runResult.handle.engineId).toBe('pi')
      expect(runResult.handle.sessionRef.subagentId).toBe('run-real-engine-1')
      expect(runResult.outcome.content).toContain('real-engine-ok')
      expect(runResult.outcome.usage?.input).toBeGreaterThan(0)

      // 4) dispose（真实引擎协议终态面，幂等）
      const dispose = await host.request(3, 'dispose', {})
      expect((dispose.result as { ok?: boolean }).ok).toBe(true)

      // 5) engine_close → stdin EOF 通知 → 薄壳 armEngineSelfDestruct 自灭杀组 → exit → engine_closed
      agent.send({ v: ENGINE_PROTOCOL_VERSION, kind: SUBAGENT_CONTROL_FRAME_KINDS.engineClose, channelId: opened.channelId })
      const closed = await agent.waitForFrame(
        (f) => f.kind === SUBAGENT_CONTROL_FRAME_KINDS.engineClosed && f.channelId === opened.channelId,
        'engine_closed from real engine channel',
      )
      expect([SUBAGENT_CONTROL_CLOSED_REASONS.engineExit, SUBAGENT_CONTROL_CLOSED_REASONS.engineSignal]).toContain(closed.reason)
      await waitFor(() => !isPidAlive(opened.pid), 'real engine process reaped')
      await waitFor(() => !isPidAlive(childPid), 'fake pi child reaped with engine group')
      expect(server.getChannelForTest(opened.channelId)).toBeUndefined()
    } finally {
      host.stop()
    }
  })

  it('同通道连续两 run 同 subagentId → seq 跨 run 接续（第二轮不判 degraded，live 流持续）', { timeout: 120_000 }, async () => {
    // 回归 R2-B-U-1（真实写侧 → 真实读取侧）：workflow 成员复用会让同一 subagentId 在
    // 后续 run 再次派发。写侧 seq 若 per-run 重置，读取侧 RecordMirror（生命周期 =
    // 通道/引擎进程）会把第二轮首帧判为空洞并永久停发 live 流。这里两轮 run 共用
    // resume.subagentId，断言 live chunk 持续增长且从未 degraded。
    const dataDir = await makeTmpDir('real-engine-reuse-')
    tmpDirs.push(dataDir)
    const fakePiDir = join(dataDir, 'fake-pi-bin')
    mkdirSync(fakePiDir, { recursive: true })
    symlinkSync(FAKE_PI, join(fakePiDir, 'pi'))

    const published: Array<{ sid: string; msg: ServerMessage }> = []
    const server = makeServer(dataDir, {
      piCommand: join(fakePiDir, 'pi'),
      runtimeEnv: {
        PATH: `${fakePiDir}${delimiter}${process.env.PATH ?? ''}`,
        HOME: process.env.HOME ?? '',
      },
      publish: (sid: string, msg: ServerMessage) => published.push({ sid, msg }),
    })
    servers.push(server)
    await server.init()

    const agent = new TestAgent(server.listeningSocketPath)
    agents.push(agent)
    await agent.opened
    agent.hello('real-engine-reuse-hello')

    const reuseSubagentId = 'rec-workflow-member-reuse'
    const opened = expectOpened(await agent.open(
      launchSpec({
        engineId: 'pi',
        entryPath: REAL_ENGINE_BIN,
        args: [],
        cwd: dataDir,
        envPrefixes: ['PI_'],
        mainSessionId: ROOT_SID,
      }),
      'reuse-open',
    ))
    const host = new ControlHost(agent)
    host.channelId = opened.channelId
    host.startReverseResponder()

    const chunkCount = (): number => published.filter((p) => p.msg.type === 'subagent.stream_chunk').length
    const runOnce = (runId: string, frameId: number): Promise<EngineFrame> => host.request(frameId, 'run', {
      runId,
      task: { prompt: 'say hi', description: 'record reuse e2e', agent: 'worker' },
      ctx: {
        cwd: dataDir,
        sessionDir: join(dataDir, 'subagent-sessions'),
        model: 'fake-provider/fake-model',
        mainSessionId: ROOT_SID,
      },
      resume: { subagentId: reuseSubagentId },
    }, 45_000)

    try {
      const init = await host.request(1, 'initialize', {
        protocolVersion: ENGINE_PROTOCOL_VERSION,
        hostInfo: { name: 'runtime-record-reuse-e2e', version: '0.0.0', dataRoot: dataDir },
        engineConfig: {},
      })
      expect(init.error).toBeUndefined()

      // 第一轮 run：镜像子代理建立，live chunk 到达。假 pi 每轮固定发 2 条
      // text_delta（fixture 契约）；等满 2 条再取水位，排除「第一轮 fd3 帧迟到」
      // 被误算成第二轮产出的可能。
      const run1 = await runOnce('run-reuse-1', 10)
      expect(run1.error).toBeUndefined()
      await waitFor(() => chunkCount() >= 2, 'live chunks from first run')
      const chunksAfterRun1 = chunkCount()
      expect(server.getStreamStateByRecord(ROOT_SID, reuseSubagentId)?.degraded).toBeUndefined()

      // 第二轮 run：同 subagentId 再次派发——写侧 seq 接续，读取侧不得判 degraded；
      // 再等满 2 条增量 = 第二轮确实持续发布 live 流。
      const run2 = await runOnce('run-reuse-2', 11)
      expect(run2.error).toBeUndefined()
      await waitFor(
        () => chunkCount() >= chunksAfterRun1 + 2,
        'live chunks continue on second run',
      )
      expect(server.getStreamStateByRecord(ROOT_SID, reuseSubagentId)?.degraded).toBeUndefined()

      // 收尾：dispose + engine_close → 真实引擎进程树回收
      const dispose = await host.request(3, 'dispose', {})
      expect((dispose.result as { ok?: boolean }).ok).toBe(true)
      agent.send({ v: ENGINE_PROTOCOL_VERSION, kind: SUBAGENT_CONTROL_FRAME_KINDS.engineClose, channelId: opened.channelId })
      const closed = await agent.waitForFrame(
        (f) => f.kind === SUBAGENT_CONTROL_FRAME_KINDS.engineClosed && f.channelId === opened.channelId,
        'engine_closed from reused-record channel',
      )
      expect([SUBAGENT_CONTROL_CLOSED_REASONS.engineExit, SUBAGENT_CONTROL_CLOSED_REASONS.engineSignal]).toContain(closed.reason)
      await waitFor(() => !isPidAlive(opened.pid), 'real engine process reaped (reuse case)')
    } finally {
      host.stop()
    }
  })
})
