// apply-entry-retry-omission.test.ts —— pi 自动重试的中间失败并入过程聚合卡（方案 A）的
// reducer 回填与派生链回归锁（auto-retry-aggregate 方案 A）。
//
// 被测链路（pi 1.8.0 auto-retry 实锚）：失败 attempt 落盘 error message entry（E1），随后
// pi _prepareRetry 追加 context_edit{targetId: E1, replacement: null}（本机近百 session
// 实测 187 条 context_edit 100% replacement=null 且 targetId 指向 error assistant）。
// reducer 消费 context_edit 后把 E1 派生的 Message 标记 retryOmitted——渲染层据此产 retry
// 过程块并入过程段（不产红字 text 块），重试耗尽的终态失败（无 context_edit）保持
// status:'error' 红行不变。
//
// 锁定不变量：
// 1. 重放（replayEntries）与实时（applyEntry / buffer feed）两链回填产物 deep-equal
//    （live ≡ reload 规则 9；fold-equivalence 元断言同源）；
// 2. 顺序无关：context_edit 先于目标 entry 到达（fold 内 pending 集合后向消化）与
//    常规序（error 在先）最终派生一致；
// 3. 幂等：重复 context_edit 不重复打标（copy-on-write no-op 语义）；
// 4. 边界安全：targetId 指向不存在的 id / replacement 非 null（非省略语义）/ 指向
//    toolResult / 指向 user 消息 —— 全部 no-op，不误标、不崩、不破坏 toolCall/toolResult 配对；
// 5. 终态失败保持：无 context_edit 的最后一条 error 保持 status:'error'（红行渲染判据），
//    重试恢复的中间失败不再产 text 块（expandAssistantBlocks retry 块）、切段 retryCount
//    计入且 failedCount 不计。
//
// 运行：cd packages/core && pnpm exec vitest run src/domain/chat/__tests__/apply-entry-retry-omission.test.ts

import { describe, it, expect } from 'vitest'
import { applyEntry, createChatViewStateBuffer, createInitialChatViewState, replayEntries } from '../apply-entry'
import { expandAssistantBlocks } from '../assistant-blocks'
import { flattenTurnBlocks, splitProcessSegments } from '../trace-window'
import { msgEntry } from './helpers/fixtures'
import type { Message } from '@taiji/shared'
import type { PiContextEditEntry, PiEntry } from '../apply-entry'

/** 失败 attempt entry 形态（pi handleRunFailure failureMessage：content 空 + errorMessage）。 */
function errorAttemptEntry(id: string, errorMessage: string, timestamp = 1000): PiEntry {
  return msgEntry(id, {
    role: 'assistant',
    content: [{ type: 'text', text: '' }],
    api: 'openai-completions',
    provider: 'mockllm',
    model: 'm-1',
    usage: { input: 0, output: 0 },
    stopReason: 'error',
    errorMessage,
    timestamp,
  })
}

function contextEditEntry(id: string, targetId: string, replacement: unknown = null): PiContextEditEntry {
  return {
    type: 'context_edit',
    id,
    parentId: null,
    timestamp: '2026-08-19T10:00:02.000Z',
    targetId,
    replacement,
  }
}

/** 方案 A 基准序列：user → error attempt → context_edit(省略) → 成功回复。 */
function baseSequence(): PiEntry[] {
  return [
    msgEntry('e-user', { role: 'user', content: [{ type: 'text', text: 'hi' }], timestamp: 900 }),
    errorAttemptEntry('E1', 'Request failed with status 429'),
    contextEditEntry('ce-1', 'E1'),
    msgEntry('E2', {
      role: 'assistant',
      content: [{ type: 'text', text: 'done' }],
      api: 'openai-completions',
      provider: 'mockllm',
      model: 'm-1',
      usage: { input: 0, output: 0 },
      stopReason: 'stop',
      timestamp: 3000,
    }),
  ]
}

describe('apply-entry context_edit 省略回填（方案 A）', () => {
  it('基准重放：error 消息标记 retryOmitted，成功回复在列，轮末非 error', () => {
    const state = replayEntries(baseSequence())
    const [user, omitted, ok] = state.messages
    expect(user?.role).toBe('user')
    // 中间失败：status:'error' 保持（事实不抹除），retryOmitted 打标，error 原文保留供详情
    expect(omitted?.status).toBe('error')
    expect(omitted?.retryOmitted).toBe(true)
    expect(omitted?.error).toBe('Request failed with status 429')
    // 重试接管后的成功回复在列：轮末非 error（deriveStatus 终态 done 的输入事实）
    expect(ok?.status).toBe('complete')
    expect(ok?.content).toBe('done')
    expect(ok?.retryOmitted).toBeUndefined()
  })

  it('渲染派生：retryOmitted 消息产 retry 块（不产 text 块）；切段 retry 并入过程段，retryCount=1、failedCount=0、不被 text 切成两段', () => {
    const state = replayEntries(baseSequence())
    const omitted = state.messages.find((m) => m.retryOmitted === true)
    expect(omitted).toBeDefined()
    const blocks = expandAssistantBlocks(omitted as Message)
    // 唯一块是 retry 块：红字正文块消失（过程段不再被 error text 边界切断），ref 指回宿主
    expect(blocks).toHaveLength(1)
    expect(blocks[0]?.kind).toBe('retry')
    expect(blocks[0]?.ref).toBe(omitted)

    // 切段：thinking + retry 前置于成功 text——单段（修复前 error text 块会把过程切成两段）
    const thinkingMsg: Message = {
      id: 'a-th',
      role: 'assistant',
      content: '',
      status: 'complete',
      timestamp: 900,
      thinking: [{ id: 'th1', content: '推理', collapsed: true }],
      contentBlocks: [{ type: 'thinking', refId: 'th1', contentIndex: 0 }],
    }
    const okMsg: Message = {
      id: 'a-ok',
      role: 'assistant',
      content: 'done',
      status: 'complete',
      timestamp: 3000,
      contentBlocks: [{ type: 'text', refId: 'text', contentIndex: 0 }],
    }
    const segs = splitProcessSegments(flattenTurnBlocks([thinkingMsg, omitted as Message, okMsg]))
    expect(segs).toHaveLength(1)
    expect(segs[0]?.followedByText).toBe(true)
    expect(segs[0]?.counts.retryCount).toBe(1)
    expect(segs[0]?.counts.failedCount).toBe(0)
    expect(segs[0]?.counts.thinkingCount).toBe(1)
    expect(segs[0]?.members.some((m) => m.block.kind === 'retry')).toBe(true)
  })

  it('增量逐条 applyEntry 与一次性 replayEntries fold 产物 deep-equal（copy-on-write 回填不破坏等价）', () => {
    const folded = replayEntries(baseSequence())
    let stepped = createInitialChatViewState()
    for (const entry of baseSequence()) {
      stepped = applyEntry(stepped, entry)
    }
    expect(stepped.messages).toEqual(folded.messages)
    // buffer feed（store 活容器形态）第三路同构
    const buf = createChatViewStateBuffer()
    for (const entry of baseSequence()) buf.feed(entry)
    expect(buf.snapshot().messages).toEqual(folded.messages)
  })

  it('顺序无关：context_edit 先于目标 entry 到达（pending 后向消化）与常规序最终派生一致', () => {
    const normal = replayEntries(baseSequence())
    // reversed 的成功回复 entry 与 baseSequence 的逐字同构（只调序，不改字段）
    const okEntry = baseSequence().find((e) => e.type === 'message' && e.id === 'E2') as Extract<PiEntry, { type: 'message' }>
    const reversed = replayEntries([
      msgEntry('e-user', { role: 'user', content: [{ type: 'text', text: 'hi' }], timestamp: 900 }),
      contextEditEntry('ce-1', 'E1'),
      errorAttemptEntry('E1', 'Request failed with status 429'),
      okEntry,
    ])
    expect(reversed.messages).toEqual(normal.messages)
    expect(reversed.messages.some((m) => m.retryOmitted === true)).toBe(true)
  })

  it('重试耗尽（前 1 条 error 被 CE 省略，末条 error 无 CE）：前条 retryOmitted、末条保持红行', () => {
    const state = replayEntries([
      msgEntry('e-user', { role: 'user', content: [{ type: 'text', text: 'hi' }], timestamp: 900 }),
      errorAttemptEntry('E1', 'Request failed with status 429'),
      contextEditEntry('ce-1', 'E1'),
      errorAttemptEntry('E2', 'Request failed with status 500', 2500),
    ])
    const first = state.messages.find((m) => m.piEntryId === 'E1')
    const last = state.messages.find((m) => m.piEntryId === 'E2')
    expect(first?.retryOmitted).toBe(true)
    // 终态失败：无 context_edit → 无标记 → TextRow error 独立红行判据（status==='error' && !!error）保持
    expect(last?.status).toBe('error')
    expect(last?.retryOmitted).toBeUndefined()
    expect(last?.error).toBe('Request failed with status 500')
    // 终态失败的块形态保持 error text 宿主（ADR-0122 保证——不被本方案吸收）
    const lastBlocks = expandAssistantBlocks(last as Message)
    expect(lastBlocks.some((b) => b.kind === 'text')).toBe(true)
    expect(lastBlocks.some((b) => b.kind === 'retry')).toBe(false)
  })

  it('重复 context_edit 幂等：两次 fold 与两次 applyEntry 产物一致且只标一次', () => {
    const seq: PiEntry[] = [
      errorAttemptEntry('E1', 'boom'),
      contextEditEntry('ce-1', 'E1'),
      contextEditEntry('ce-2', 'E1'),
    ]
    const folded = replayEntries(seq)
    let stepped = createInitialChatViewState()
    for (const entry of seq) stepped = applyEntry(stepped, entry)
    expect(stepped.messages).toEqual(folded.messages)
    expect(folded.messages[0]?.retryOmitted).toBe(true)
  })

  it('边界安全：targetId 不存在 / replacement 非 null / 指向 toolResult / 指向 user 消息 —— 全部 no-op', () => {
    // 指向不存在的 id：登记 pending 后无后续消费，fold 产物不含标记、不崩
    const dangling = replayEntries([
      errorAttemptEntry('E1', 'boom'),
      contextEditEntry('ce-x', 'no-such-id'),
    ])
    expect(dangling.messages[0]?.retryOmitted).toBeUndefined()

    // replacement 非 null（真实内容替换，非省略语义）：不标
    const replaced = replayEntries([
      errorAttemptEntry('E1', 'boom'),
      contextEditEntry('ce-r', 'E1', { content: 'rewritten' }),
    ])
    expect(replaced.messages[0]?.retryOmitted).toBeUndefined()

    // 指向 toolResult：assistant 消息不被误标，toolCall/toolResult 配对不破坏
    const toolSeq: PiEntry[] = [
      msgEntry('e-user', { role: 'user', content: [{ type: 'text', text: 'run' }], timestamp: 900 }),
      msgEntry('E-tool', {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'tc-1', name: 'bash', arguments: { command: 'ls' } }],
        stopReason: 'toolUse',
        timestamp: 1000,
      }),
      msgEntry('E-tr', { role: 'toolResult', toolCallId: 'tc-1', content: [{ type: 'text', text: 'out' }], isError: false, timestamp: 1100 }),
      contextEditEntry('ce-tr', 'E-tr'),
    ]
    const toolState = replayEntries(toolSeq)
    const host = toolState.messages.find((m) => m.toolCalls?.length)
    expect(host?.retryOmitted).toBeUndefined()
    expect(host?.toolCalls?.[0]?.output).toBe('out')
    expect(host?.toolCalls?.[0]?.status).toBe('completed')

    // 指向 user 消息（pending 集合命中非 error assistant 时不打标——资格谓词 role/status 复核）
    const userLate = replayEntries([
      contextEditEntry('ce-u', 'E-user-late'),
      msgEntry('E-user-late', { role: 'user', content: [{ type: 'text', text: 'later' }], timestamp: 1200 }),
    ])
    expect(userLate.messages[0]?.retryOmitted).toBeUndefined()
  })
})

describe('auto-retry omission 部分正文与顺序边界（审查补强）', () => {
  it('带 partial 正文与思考的失败 attempt 被省略后：保留正文 text 块、retry 块排在末尾，不产 error 红字宿主块', () => {
    const partialErr = msgEntry('E-part', {
      role: 'assistant',
      content: [{ type: 'text', text: '半截正文' }],
      stopReason: 'error',
      errorMessage: 'ECONNRESET mid-stream',
      timestamp: 1000,
    } as Parameters<typeof msgEntry>[1])
    const st = replayEntries([partialErr, contextEditEntry('ce-part', 'E-part')])
    const msg = st.messages[0] as Message
    expect(msg.retryOmitted).toBe(true)
    const blocks = expandAssistantBlocks(msg)
    expect(blocks.map((b) => b.kind)).toEqual(['text', 'retry'])
    // fallback（无 contentBlocks）同样保持 text 在前、retry 在尾
    const fallbackBlocks = expandAssistantBlocks({ ...msg, contentBlocks: undefined })
    expect(fallbackBlocks.map((b) => b.kind)).toEqual(['text', 'retry'])
  })
})
