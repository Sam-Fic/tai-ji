import { describe, it, expect, vi } from 'vitest'
import { rebuildHistoryFromEntries } from '../../../infra/pi/entry-tree-builder.js'
import type { Segment, SegmentsMetadataFile } from '@taiji/shared'
import type {
  PiSessionEntry,
  PiSessionMessageEntry,
  PiSessionCustomEntry,
  PiSessionLabelEntry,
  PiSessionCompactionEntry,
  PiSessionBranchSummaryEntry,
  PiSessionCustomMessageEntry,
  PiHistoryMessage,
  PiHistoryToolResult,
  PiHistoryContentPart,
} from '../../../infra/pi/pi-protocol.js'

// ── 测试数据工厂 ────────────────────────────────────────────────────
// 参考 pi get_entries 真实返回结构（步骤 0 verify 脚本打印过）：
// entry.id 是 pi 生成的随机 id，parentId 串成树，timestamp 是 ISO string。

/** 构造 message entry。role/content/timestamp 可定制。 */
function makeMessageEntry(overrides: {
  id: string
  parentId?: string | null
  role?: 'user' | 'assistant'
  text?: string
  content?: PiHistoryContentPart[]
  timestamp?: string
}): PiSessionMessageEntry {
  return {
    type: 'message',
    id: overrides.id,
    parentId: overrides.parentId ?? null,
    timestamp: overrides.timestamp ?? '2026-07-25T10:00:00.000Z',
    message: {
      role: overrides.role ?? 'user',
      content: overrides.content ?? [{ type: 'text', text: overrides.text ?? 'hello' }],
      timestamp: Date.now(),
    },
  }
}

/**
 * 构造 toolResult message entry。
 *
 * toolResult 在 pi entry 树里也是 message entry（type:'message'），其 message.role='toolResult'，
 * 额外字段 toolCallId/toolName/isError/details。rebuildHistoryFromEntries 经 convertPiHistory
 * 把它合并到上一个 assistant.toolCalls[toolCallId 匹配]（C1 修复核心回归点）。
 */
function makeToolResultEntry(overrides: {
  id: string
  parentId?: string | null
  toolCallId: string
  toolName?: string
  text?: string
  isError?: boolean
  details?: Record<string, unknown>
  timestamp?: string
}): PiSessionMessageEntry {
  const message: PiHistoryToolResult = {
    role: 'toolResult',
    content: [{ type: 'text', text: overrides.text ?? 'tool output' }],
    timestamp: Date.now(),
    toolCallId: overrides.toolCallId,
    toolName: overrides.toolName ?? 'tool',
    ...(overrides.isError !== undefined && { isError: overrides.isError }),
    ...(overrides.details !== undefined && { details: overrides.details }),
  }
  return {
    type: 'message',
    id: overrides.id,
    parentId: overrides.parentId ?? null,
    timestamp: overrides.timestamp ?? '2026-07-25T10:00:00.000Z',
    message,
  }
}

/**
 * 构造"特殊 role" message entry（compactionSummary / custom / branchSummary）。
 *
 * 这些 role 在 pi get_messages 返回的扁平列表里是顶层 role，但 pi entry 树持久化时也作为
 * message entry 存储（type:'message'，message.role 为对应特殊值）。
 * rebuildHistoryFromEntries 提取 entry.message 后走 convertPiHistory，由其内部分支转成 system
 * 消息（C1 修复核心回归点——之前直接 convertSinglePiMessage 对这些 role 返回 null 丢弃）。
 */
function makeSpecialRoleEntry(overrides: {
  id: string
  parentId?: string | null
  role: 'compactionSummary' | 'custom' | 'branchSummary'
  // 角色专属字段透传到 message 上（用 Record 松结构，由调用方负责形状）
  message: Record<string, unknown>
  timestamp?: string
}): PiSessionMessageEntry {
  // 特殊 role（compactionSummary/custom/branchSummary）不在 PiHistoryMessage 的 role 联合里
  // （那是 pi get_messages 扁平历史 role；entry 树持久化时也作为 message entry 存）。
  // convertPiHistory 签名收 unknown[]，运行时按 m.role 字符串分派，故这里经 unknown 断言绕过 TS。
  const message = { role: overrides.role, content: [], timestamp: Date.now(), ...overrides.message } as unknown as PiHistoryMessage
  return {
    type: 'message',
    id: overrides.id,
    parentId: overrides.parentId ?? null,
    timestamp: overrides.timestamp ?? '2026-07-25T10:00:00.000Z',
    message,
  }
}

/** 构造 compaction entry（真实 type:'compaction'，M2 前 RPC 路径丢弃，M2 后转 system 消息）。 */
function makeCompactionEntry(overrides: {
  id: string
  parentId?: string | null
  summary?: string
  tokensBefore?: number
  firstKeptEntryId?: string
  timestamp?: string
}): PiSessionCompactionEntry {
  return {
    type: 'compaction',
    id: overrides.id,
    parentId: overrides.parentId ?? null,
    timestamp: overrides.timestamp ?? '2026-07-25T10:00:00.000Z',
    summary: overrides.summary ?? '已压缩',
    firstKeptEntryId: overrides.firstKeptEntryId ?? 'k1',
    tokensBefore: overrides.tokensBefore ?? 1000,
  }
}

/** 构造 branch_summary entry（真实 type:'branch_summary'，M2 前 RPC 路径丢弃，M2 后转 system 消息）。 */
function makeBranchSummaryEntry(overrides: {
  id: string
  parentId?: string | null
  fromId?: string
  summary?: string
  timestamp?: string
}): PiSessionBranchSummaryEntry {
  return {
    type: 'branch_summary',
    id: overrides.id,
    parentId: overrides.parentId ?? null,
    timestamp: overrides.timestamp ?? '2026-07-25T10:00:00.000Z',
    fromId: overrides.fromId ?? 'from-1',
    summary: overrides.summary ?? '分支摘要',
  }
}

/** 构造 custom_message entry（真实 type:'custom_message'，M2 前 RPC 路径丢弃，M2 后转 system 消息）。 */
function makeCustomMessageEntry(overrides: {
  id: string
  parentId?: string | null
  customType: string
  content?: string
  display?: boolean
  details?: Record<string, unknown>
  timestamp?: string
}): PiSessionCustomMessageEntry {
  return {
    type: 'custom_message',
    id: overrides.id,
    parentId: overrides.parentId ?? null,
    timestamp: overrides.timestamp ?? '2026-07-25T10:00:00.000Z',
    customType: overrides.customType,
    content: overrides.content ?? '通知内容',
    ...(overrides.display !== undefined && { display: overrides.display }),
    ...(overrides.details !== undefined && { details: overrides.details }),
  }
}

/** 构造 segments sidecar。 */
function makeSegmentsMetadata(entries: SegmentsMetadataFile['entries']): SegmentsMetadataFile {
  return { version: 1, entries }
}

/** 从 Message.content 提取纯文本（Segment[] | string 归一）。测试断言辅助。 */
function contentToText(content: ReturnType<typeof rebuildHistoryFromEntries>['messages'][number]['content']): string {
  if (typeof content === 'string') return content
  return content.map((s) => (s.type === 'text' ? s.text : `[${s.type}]`)).join('')
}

describe('rebuildHistoryFromEntries', () => {
  // ── 用例 1：纯 message entry（无标记）─────────────────────────────
  it('case 1: pure message entries without marker → default textToSegments content', () => {
    const entries: PiSessionEntry[] = [
      makeMessageEntry({ id: 'msg00100', role: 'user', text: '看图' }),
      makeMessageEntry({ id: 'msg00101', role: 'assistant', text: '好的' }),
      makeMessageEntry({ id: 'msg00102', role: 'user', text: '再见' }),
    ]

    const { messages } = rebuildHistoryFromEntries(entries, null)

    expect(messages).toHaveLength(3)
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user'])
    // user message content 是 textToSegments 默认产出（单个 text segment）
    expect(messages[0].content).toEqual([{ type: 'text', text: '看图' }])
    expect(messages[2].content).toEqual([{ type: 'text', text: '再见' }])
    // piEntryId 从 entry.id 填充
    expect(messages[0].piEntryId).toBe('msg00100')
    expect(messages[1].piEntryId).toBe('msg00101')
  })

  // ── 用例 2：entry 文本标记提取 messageId + sidecar legacy clientUuid 键命中 → 回填 ──
  it('case 2: marker in entry text + legacy clientUuid sidecar key hit → content replaced with structured segments (incl image)', () => {
    const userEntryId = 'msg00200'
    const uuid = '00200000-0000-4000-8000-000000000002'
    const entries: PiSessionEntry[] = [
      // 身份载体 = entry 文本尾附标记（旧直发链落盘为 clientUuid 侧car 键，只读兼容）
      makeMessageEntry({ id: userEntryId, role: 'user', text: `[图片 1] 看图 <!--taiji:msg:${uuid}-->` }),
    ]
    const segmentsMeta = makeSegmentsMetadata([
      {
        clientUuid: `u-${uuid}`,
        // 完整结构化 Segment[]：image badge + text，还原 composer 提交时的 badge
        segments: [
          { type: 'image', id: 'img-1', path: '/tmp/a.png', fileName: 'a.png', displayName: '截图.png' },
          { type: 'text', text: '看图' },
        ],
        timestamp: Date.now(),
      },
    ])

    const { messages } = rebuildHistoryFromEntries(entries, segmentsMeta)

    expect(messages).toHaveLength(1)
    // user message content 被替换为完整结构化 segments（含 image badge）
    expect(messages[0].content).toEqual([
      { type: 'image', id: 'img-1', path: '/tmp/a.png', fileName: 'a.png', displayName: '截图.png' },
      { type: 'text', text: '看图' },
    ])
  })

  // ── 用例 3：标记命中但 segmentsMetadata 缺 → 保持默认产出（标记被显示剥离）──
  it('case 3: marker present but segmentsMetadata null → keep default textToSegments content', () => {
    const userEntryId = 'msg00300'
    const uuid = '00300000-0000-4000-8000-000000000003'
    const entries: PiSessionEntry[] = [
      makeMessageEntry({ id: userEntryId, role: 'user', text: `[图片 1] 看图 <!--taiji:msg:${uuid}-->` }),
    ]

    const { messages } = rebuildHistoryFromEntries(entries, null)

    expect(messages).toHaveLength(1)
    // segmentsMetadata 为 null → 默认产出（textToSegments，无 image badge）；标记经
    // convertMessageBody 显示剥离（剥标记 + 紧邻分隔符 + trimEnd），不漏进对话流
    expect(messages[0].content).toEqual([{ type: 'text', text: '[图片 1] 看图' }])
  })

  // ── 用例 4：多 user message 顺序保留（部分带标记）────────────────
  it('case 4: multiple user messages preserve order, partial marker backfills only marked ones', () => {
    const uuid400 = '00400000-0000-4000-8000-000000000004'
    const uuid402 = '00400000-0000-4000-8000-000000000005'
    const entries: PiSessionEntry[] = [
      makeMessageEntry({ id: 'msg00400', role: 'user', text: `第一句（有标记） <!--taiji:msg:${uuid400}-->` }),
      makeMessageEntry({ id: 'msg00401', role: 'user', text: '第二句（无标记）' }),
      makeMessageEntry({ id: 'msg00402', role: 'user', text: `第三句（有标记） <!--taiji:msg:${uuid402}-->` }),
    ]
    const segmentsMeta = makeSegmentsMetadata([
      {
        // 新键（messageId 直写）与旧键（clientUuid）各命一条，两链同源 messageId 提取
        messageId: uuid400,
        segments: [{ type: 'file', path: '/a.ts' }, { type: 'text', text: '第一句（有标记）' }],
        timestamp: Date.now(),
      },
      {
        clientUuid: `u-${uuid402}`,
        segments: [{ type: 'mention', name: 'user' }, { type: 'text', text: '第三句（有标记）' }],
        timestamp: Date.now(),
      },
    ])

    const { messages } = rebuildHistoryFromEntries(entries, segmentsMeta)

    expect(messages).toHaveLength(3)
    // 顺序保留
    expect(messages.map((m) => m.role)).toEqual(['user', 'user', 'user'])
    // 第 1、3 回填结构化 segments，第 2 默认 textToSegments
    expect(messages[0].content).toEqual([{ type: 'file', path: '/a.ts' }, { type: 'text', text: '第一句（有标记）' }])
    expect(messages[1].content).toEqual([{ type: 'text', text: '第二句（无标记）' }])
    expect(messages[2].content).toEqual([{ type: 'mention', name: 'user' }, { type: 'text', text: '第三句（有标记）' }])
  })

  // ── 用例 5：sidecar messageId 新键（L4 segments 直写形态）→ 直接命中 ──
  it('case 5: sidecar messageId key (new shape) → direct hit backfill', () => {
    const userEntryId = 'msg00500'
    const uuid = '00500000-0000-4000-8000-000000000005'
    const entries: PiSessionEntry[] = [
      makeMessageEntry({ id: userEntryId, role: 'user', text: `看图 <!--taiji:msg:${uuid}-->` }),
    ]
    const segmentsMeta = makeSegmentsMetadata([
      {
        messageId: uuid,
        segments: [{ type: 'image', id: 'img-5', path: '/tmp/b.png', fileName: 'b.png', displayName: 'b.png' }],
        timestamp: Date.now(),
      },
    ])

    const { messages } = rebuildHistoryFromEntries(entries, segmentsMeta)

    expect(messages).toHaveLength(1)
    expect(messages[0].content).toEqual([
      { type: 'image', id: 'img-5', path: '/tmp/b.png', fileName: 'b.png', displayName: 'b.png' },
    ])
  })

  // ── 用例 6：legacy u- 前缀标记（旧直发链落盘形态）→ 提取同一 messageId 回填 ──
  it('case 6: legacy u- prefixed marker (old direct-send persisted form) → same messageId extracted, legacy key hit', () => {
    const userEntryId = 'msg00600'
    const uuid = '00600000-0000-4000-8000-000000000006'
    const entries: PiSessionEntry[] = [
      makeMessageEntry({ id: userEntryId, role: 'user', text: `看图 <!--taiji:msg:u-${uuid}-->` }),
    ]
    const segmentsMeta = makeSegmentsMetadata([
      {
        clientUuid: `u-${uuid}`,
        segments: [{ type: 'skill', name: 'review' }, { type: 'text', text: '看图' }],
        timestamp: Date.now(),
      },
    ])

    const { messages } = rebuildHistoryFromEntries(entries, segmentsMeta)

    expect(messages).toHaveLength(1)
    expect(messages[0].content).toEqual([
      { type: 'skill', name: 'review' },
      { type: 'text', text: '看图' },
    ])
  })

  // ── 用例 7：残缺标记 / 无标记 → 不提取不回填，默认产出 ─────────────
  it('case 7: malformed marker body and markerless text → no extraction, default output (malformed body still display-stripped)', () => {
    const entries: PiSessionEntry[] = [
      // 残缺标记体（非 uuid）→ extractMessageId 不认（身份判定严格），不落 messageId 键
      makeMessageEntry({ id: 'msg00700', role: 'user', text: '看图 <!--taiji:msg:not-a-uuid-->' }),
      makeMessageEntry({ id: 'msg00701', role: 'user', text: 'plain' }),
    ]
    const segmentsMeta = makeSegmentsMetadata([
      { clientUuid: 'u-not-a-uuid', segments: [{ type: 'text', text: '不应命中' }], timestamp: Date.now() },
    ])

    const { messages } = rebuildHistoryFromEntries(entries, segmentsMeta)

    expect(messages).toHaveLength(2)
    // 残缺标记不构成身份 → 不回填；显示层宽松剥除面仍把它剥净（剥除超集于识别）
    expect(messages[0].content).toEqual([{ type: 'text', text: '看图' }])
    expect(messages[1].content).toEqual([{ type: 'text', text: 'plain' }])
  })

  // ── 用例 8：label/other-custom 跳过；compaction M2 后转 system 消息 ──
  // M2 语义变化：compaction（type:'compaction'）经 mapSessionEntries 转成 compactionSummary
  // 伪消息 → convertPiHistory 产 system 消息。M2 前 RPC 路径丢弃它（违反关键规则 9）。
  it('case 8: label/other-custom skipped; compaction → system message (M2: was dropped, now preserved)', () => {
    const labelEntry: PiSessionLabelEntry = {
      type: 'label',
      id: 'lbl00800',
      parentId: null,
      timestamp: '2026-07-25T10:00:00.000Z',
      label: '重要',
      targetId: 'msg00800',
    }
    // compaction entry：M2 前被 RPC 路径丢弃，M2 后经 mapSessionEntries 转 system 消息（关键规则 9 修复）
    const compactionEntry: PiSessionCompactionEntry = {
      type: 'compaction',
      id: 'sum00800',
      parentId: null,
      timestamp: '2026-07-25T10:00:00.000Z',
      summary: '已压缩',
      firstKeptEntryId: 'msg00800',
      tokensBefore: 1000,
    }
    // 非 taiji 域的 custom entry → 不进 messages，也不参与身份提取（身份只认 entry 文本标记）
    const otherCustomEntry: PiSessionCustomEntry = {
      type: 'custom',
      customType: 'other.extension-type',
      id: 'cus00800',
      parentId: null,
      timestamp: '2026-07-25T10:00:00.000Z',
      data: { foo: 'bar' },
    }

    const entries: PiSessionEntry[] = [
      labelEntry,
      makeMessageEntry({ id: 'msg00800', role: 'user', text: '正常消息' }),
      compactionEntry,
      otherCustomEntry,
    ]

    const { messages } = rebuildHistoryFromEntries(entries, null)

    // message(user) + compaction(system) = 2 条；label 跳过；other custom 不进 messages
    expect(messages).toHaveLength(2)
    expect(messages.map((m) => m.role)).toEqual(['user', 'system'])
    expect(messages[0].content).toEqual([{ type: 'text', text: '正常消息' }])
    // compaction 转 system 消息 + compactionSummary 字段（M2 修复，关键规则 9）
    expect(messages[1].compactionSummary).toMatchObject({ summary: '已压缩', tokensBefore: 1000 })
  })

  // ── 补充用例 9：assistant message 不回填 segments（只 user 提取身份）───
  it('case 9 (extra): assistant message never backfills segments (only user role extracts identity)', () => {
    const assistantEntryId = 'msg00900'
    const entries: PiSessionEntry[] = [
      makeMessageEntry({ id: assistantEntryId, role: 'assistant', text: 'assistant 回复' }),
    ]
    const segmentsMeta = makeSegmentsMetadata([
      {
        messageId: '00900000-0000-4000-8000-000000000009',
        segments: [{ type: 'image', id: 'img-9', path: '/tmp/c.png', fileName: 'c.png', displayName: 'c.png' }],
        timestamp: Date.now(),
      },
    ])

    const { messages } = rebuildHistoryFromEntries(entries, segmentsMeta)

    expect(messages).toHaveLength(1)
    expect(messages[0].role).toBe('assistant')
    // assistant message content 保持 string（不被 segments 覆盖），只 user 回填
    expect(messages[0].content).toBe('assistant 回复')
  })

  // ── 补充用例 10：空 segments sidecar 条目（segments: []）不覆盖默认 ──
  it('case 10 (extra): empty segments in sidecar (segments: []) → do not override default (avoid clearing valid default)', () => {
    const userEntryId = 'msg01000'
    const uuid = '01000000-0000-4000-8000-000000000001'
    const entries: PiSessionEntry[] = [
      makeMessageEntry({ id: userEntryId, role: 'user', text: `看图 <!--taiji:msg:${uuid}-->` }),
    ]
    const segmentsMeta = makeSegmentsMetadata([
      { clientUuid: `u-${uuid}`, segments: [], timestamp: Date.now() }, // 空 segments
    ])

    const { messages } = rebuildHistoryFromEntries(entries, segmentsMeta)

    expect(messages).toHaveLength(1)
    // 空 segments 不覆盖默认产出（避免把有效 textToSegments 结果清空成空数组）
    expect(contentToText(messages[0].content)).toBe('看图')
  })

  // ════════════════════════════════════════════════════════════════════
  // C1 回归测试：toolResult / compactionSummary / custom / branchSummary
  // ════════════════════════════════════════════════════════════════════
  // 背景：rebuildHistoryFromEntries 原本直接调 convertSinglePiMessage，对 toolResult/特殊 role
  // 返回 null 全部丢弃。C1 修复改为整批走 convertPiHistory，复用 toolResult 合并 +
  // compactionSummary/custom/branchSummary → system 消息处理（AGENTS.md 关键规则 9：可重开恢复）。
  // 以下 5 个用例覆盖这 4 类 entry 的还原，是 C1 回归的硬性 gate。

  // ── C1 用例 1：toolResult 合并到上一个 assistant.toolCalls ──────────
  it('C1 case 1: toolResult message entry → merged into preceding assistant.toolCalls (output/outputRaw/isError/details restored)', () => {
    const entries: PiSessionEntry[] = [
      makeMessageEntry({
        id: 'msg-c1-01',
        role: 'assistant',
        content: [{ type: 'text', text: 'Let me check' }],
      }),
      makeMessageEntry({
        id: 'msg-c1-02',
        role: 'assistant',
        content: [
          { type: 'toolCall', id: 'tc-c1-1', name: 'readFile', arguments: { path: '/foo' } },
        ],
      }),
      makeToolResultEntry({
        id: 'msg-c1-03',
        toolCallId: 'tc-c1-1',
        toolName: 'readFile',
        text: 'file contents here',
        details: {
          __gui__: { v: 1, component: { type: 'stats-line', props: { items: [] } } },
        },
      }),
    ]

    const { messages } = rebuildHistoryFromEntries(entries, null)

    // toolResult 不产独立 message（合并到上一个 assistant），共 2 条（text assistant + toolCall assistant）
    expect(messages).toHaveLength(2)
    const toolCallAssistant = messages[1]
    expect(toolCallAssistant.role).toBe('assistant')
    expect(toolCallAssistant.toolCalls).toHaveLength(1)
    const tc = toolCallAssistant.toolCalls![0]
    expect(tc.id).toBe('tc-c1-1')
    // ★ C1 核心断言：output 还原（之前丢失）
    expect(tc.output).toBe('file contents here')
    // status: 非 error → completed（默认值，不被 toolResult 改写）
    expect(tc.status).toBe('completed')
    // ★ C1 核心断言：details（含 __gui__）透传（之前丢失，违反关键规则 9）
    expect(tc.details).toEqual({
      __gui__: { v: 1, component: { type: 'stats-line', props: { items: [] } } },
    })
  })

  // ── C1 用例 2：toolResult isError=true → toolCall.status='error' ────
  it('C1 case 2: toolResult isError=true → merged toolCall.status="error" (was lost before C1)', () => {
    const entries: PiSessionEntry[] = [
      makeMessageEntry({
        id: 'msg-c1-10',
        role: 'assistant',
        content: [
          { type: 'toolCall', id: 'tc-c1-2', name: 'bash', arguments: { cmd: 'exit 1' } },
        ],
      }),
      makeToolResultEntry({
        id: 'msg-c1-11',
        toolCallId: 'tc-c1-2',
        toolName: 'bash',
        text: 'command failed',
        isError: true,
      }),
    ]

    const { messages } = rebuildHistoryFromEntries(entries, null)

    expect(messages).toHaveLength(1)
    // ★ C1 核心断言：error 状态还原（之前 toolResult 被丢，status 恒为 completed）
    expect(messages[0].toolCalls![0].status).toBe('error')
    expect(messages[0].toolCalls![0].output).toBe('command failed')
  })

  // ── C1 用例 3：compactionSummary message entry → system 消息 ────────
  it('C1 case 3: compactionSummary message entry → system message with compactionSummary field (was lost before C1)', () => {
    const entries: PiSessionEntry[] = [
      makeMessageEntry({ id: 'msg-c1-20', role: 'user', text: '问题' }),
      makeSpecialRoleEntry({
        id: 'msg-c1-21',
        role: 'compactionSummary',
        message: { summary: '上下文已压缩', tokensBefore: 10000, timestamp: 12345 },
      }),
      makeMessageEntry({ id: 'msg-c1-22', role: 'assistant', text: '回答' }),
    ]

    const { messages } = rebuildHistoryFromEntries(entries, null)

    // user + system(compaction) + assistant = 3 条（之前 compactionSummary 被丢，只剩 2 条）
    expect(messages).toHaveLength(3)
    expect(messages.map((m) => m.role)).toEqual(['user', 'system', 'assistant'])
    const sysMsg = messages[1]
    // ★ C1 核心断言：compactionSummary 字段还原
    expect(sysMsg.compactionSummary).toEqual({
      summary: '上下文已压缩',
      tokensBefore: 10000,
      timestamp: 12345,
    })
    expect(sysMsg.content).toBe('上下文已压缩')
  })

  // ── C1 用例 4：custom message entry (bg-notify) → system 消息 ───────
  it('C1 case 4: custom message entry (subagent-bg-notify) → system message with customType + details (was lost before C1)', () => {
    const entries: PiSessionEntry[] = [
      makeMessageEntry({ id: 'msg-c1-30', role: 'user', text: 'run subagent' }),
      makeSpecialRoleEntry({
        id: 'msg-c1-31',
        role: 'custom',
        message: {
          customType: 'subagent-bg-notify',
          content: 'Subagent "coder" (job-1) completed. Result:\nDone.',
          details: {
            id: 'job-1',
            status: 'done',
            agent: 'coder',
            model: 'claude-4.5',
            result: 'Done.',
            startedAt: 1000,
            endedAt: 13000,
          },
          display: true,
        },
      }),
    ]

    const { messages } = rebuildHistoryFromEntries(entries, null)

    // user + system(custom) = 2 条（之前 custom 被丢，只剩 1 条）
    expect(messages).toHaveLength(2)
    expect(messages.map((m) => m.role)).toEqual(['user', 'system'])
    const sysMsg = messages[1]
    // ★ C1 核心断言：customType + details 还原（bgNotify 派生字段已删，§3.3.6）
    expect(sysMsg.customType).toBe('subagent-bg-notify')
    expect(sysMsg.details).toEqual({
      id: 'job-1',
      status: 'done',
      agent: 'coder',
      model: 'claude-4.5',
      result: 'Done.',
      startedAt: 1000,
      endedAt: 13000,
    })
    // display 透传
    expect(sysMsg.display).toBe(true)
  })

  // ── C1 用例 5：branchSummary message entry → system 消息 ────────────
  it('C1 case 5: branchSummary message entry → system message with branchSummary field (was lost before C1)', () => {
    const entries: PiSessionEntry[] = [
      makeSpecialRoleEntry({
        id: 'msg-c1-40',
        role: 'branchSummary',
        message: { summary: '分支摘要内容', fromId: 'msg-abc', timestamp: 456 },
      }),
      makeMessageEntry({ id: 'msg-c1-41', role: 'assistant', text: '继续' }),
    ]

    const { messages } = rebuildHistoryFromEntries(entries, null)

    // system(branch) + assistant = 2 条（之前 branchSummary 被丢，只剩 1 条）
    expect(messages).toHaveLength(2)
    expect(messages.map((m) => m.role)).toEqual(['system', 'assistant'])
    const sysMsg = messages[0]
    // ★ C1 核心断言：branchSummary 字段还原
    expect(sysMsg.branchSummary).toEqual({
      summary: '分支摘要内容',
      fromId: 'msg-abc',
      timestamp: 456,
    })
    expect(sysMsg.content).toBe('分支摘要内容')
  })

  // ── C1 用例 6：完整混合流（user→assistant→toolResult→compaction→custom→assistant）──
  it('C1 case 6: mixed stream (toolResult + compaction + custom + user messages) all restored in order', () => {
    const userEntryId = 'msg-c1-50'
    const uuid = '0c100000-0000-4000-8000-000000000001'
    const entries: PiSessionEntry[] = [
      makeMessageEntry({ id: userEntryId, role: 'user', text: `开始 <!--taiji:msg:${uuid}-->` }),
      makeMessageEntry({
        id: 'msg-c1-51',
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'tc-mix', name: 'read', arguments: { path: '/x' } }],
      }),
      makeToolResultEntry({
        id: 'msg-c1-52',
        toolCallId: 'tc-mix',
        text: 'ok',
      }),
      makeSpecialRoleEntry({
        id: 'msg-c1-53',
        role: 'compactionSummary',
        message: { summary: '压缩', tokensBefore: 500, timestamp: 999 },
      }),
      makeSpecialRoleEntry({
        id: 'msg-c1-54',
        role: 'custom',
        message: { customType: 'subagent-bg-notify', content: 'bg done', details: { id: 'j', status: 'done', agent: 'a', startedAt: 1 } },
      }),
      makeMessageEntry({ id: 'msg-c1-55', role: 'assistant', text: '完成' }),
    ]
    const segmentsMeta = makeSegmentsMetadata([
      {
        messageId: uuid,
        segments: [{ type: 'image', id: 'img-mix', path: '/tmp/m.png', fileName: 'm.png', displayName: 'm.png' }],
        timestamp: Date.now(),
      },
    ])

    const { messages } = rebuildHistoryFromEntries(entries, segmentsMeta)

    // user(toolResult 合并不产独立 msg) + system(compaction) + system(custom) + assistant = 5
    expect(messages).toHaveLength(5)
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'system', 'system', 'assistant'])
    // user message 回填 image badge（segments 回填与 C1 修复正交，但同时生效）
    expect(messages[0].content).toEqual([
      { type: 'image', id: 'img-mix', path: '/tmp/m.png', fileName: 'm.png', displayName: 'm.png' },
    ])
    // toolResult 合并到 messages[1] 的 toolCall
    expect(messages[1].toolCalls![0].output).toBe('ok')
    // compaction system message
    expect(messages[2].compactionSummary).toBeDefined()
    // custom system message
    expect(messages[3].customType).toBe('subagent-bg-notify')
  })

  // ════════════════════════════════════════════════════════════════════
  // M2 integration 测试：mapSessionEntries 接入（真实 entry type / entryIds 平行传）
  // ════════════════════════════════════════════════════════════════════
  // 背景：M2 把 rebuildHistoryFromEntries 第一遍扫描改为 mapSessionEntries（共享单点）。
  // C1 用例 3-6 用 type:'message' + 特殊 role 入口（绕过 entry type 分派），验证 convertPiHistory
  // 的 role 分支；TC1-3 用真实 entry type（compaction/branch_summary/custom_message），验证
  // mapSessionEntries 的 entry type → 伪消息映射 + entryIds 平行传。

  // ── TC1：真实 entry type（compaction/branch_summary/custom_message）→ system 消息 ──
  it('TC1: real entry types (compaction/branch_summary/custom_message) → system messages (was dropped before M2)', () => {
    const entries: PiSessionEntry[] = [
      makeMessageEntry({ id: 'tc1-1', role: 'user', text: '问题' }),
      makeCompactionEntry({ id: 'tc1-2', summary: '上下文已压缩', tokensBefore: 8000 }),
      makeBranchSummaryEntry({ id: 'tc1-3', fromId: 'msg-old', summary: '分支摘要内容' }),
      makeCustomMessageEntry({ id: 'tc1-4', customType: 'subagent-bg-notify', content: '完成' }),
      makeMessageEntry({ id: 'tc1-5', role: 'assistant', text: '回答' }),
    ]

    const { messages } = rebuildHistoryFromEntries(entries, null)

    // user + system(compaction) + system(branch) + system(custom) + assistant = 5
    // M2 前 RPC 路径只产 user + assistant = 2（丢三类，违反关键规则 9）
    expect(messages).toHaveLength(5)
    expect(messages.map((m) => m.role)).toEqual(['user', 'system', 'system', 'system', 'assistant'])
    // compaction → system + compactionSummary 字段
    expect(messages[1].compactionSummary).toMatchObject({ summary: '上下文已压缩', tokensBefore: 8000 })
    // branch_summary → system + branchSummary 字段
    expect(messages[2].branchSummary).toMatchObject({ summary: '分支摘要内容', fromId: 'msg-old' })
    // custom_message → system + customType + display:false（完成通知类覆写，方案 Z，shared SSOT）
    expect(messages[3].customType).toBe('subagent-bg-notify')
    expect(messages[3].display).toBe(false)
  })

  // ── TC2：sidecar 键优先级（messageId 新键先，legacy clientUuid/deferEntryId 只读回退）──
  it('TC2: sidecar key precedence — messageId key wins over legacy clientUuid/deferEntryId keys', () => {
    const uuid = '02c20000-0000-4000-8000-000000000002'
    const entries: PiSessionEntry[] = [
      makeMessageEntry({ id: 'tc2-1', role: 'user', text: `hi <!--taiji:msg:${uuid}-->` }),
    ]
    const segmentsMeta = makeSegmentsMetadata([
      {
        clientUuid: `u-${uuid}`,
        segments: [{ type: 'text', text: 'legacy-clientUuid' }],
        timestamp: Date.now(),
      },
      {
        messageId: uuid,
        segments: [{ type: 'text', text: 'new-messageId' }],
        timestamp: Date.now(),
      },
      {
        deferEntryId: uuid,
        segments: [{ type: 'text', text: 'legacy-defer' }],
        timestamp: Date.now(),
      },
    ])

    const { messages } = rebuildHistoryFromEntries(entries, segmentsMeta)

    // 同 id 三键并存 → messageId 新键先命中（单链判定：新键 → clientUuid → deferEntryId）
    expect(messages[0].content).toEqual([{ type: 'text', text: 'new-messageId' }])
  })

  // ── TC3：entryIds 平行传 convertPiHistory（user/assistant piEntryId 正确）──
  it('TC3: entryIds passed in parallel to convertPiHistory → user/assistant piEntryId filled (fork positioning)', () => {
    const entries: PiSessionEntry[] = [
      makeMessageEntry({ id: 'tc3-m1', role: 'user', text: '第一句' }),
      makeCompactionEntry({ id: 'tc3-c1', summary: '压缩', tokensBefore: 100 }),
      makeBranchSummaryEntry({ id: 'tc3-b1', summary: '分支' }),
      makeMessageEntry({ id: 'tc3-m2', role: 'assistant', text: '回复' }),
    ]

    const { messages } = rebuildHistoryFromEntries(entries, null)

    // user + system(compaction) + system(branch) + assistant
    expect(messages.map((m) => m.role)).toEqual(['user', 'system', 'system', 'assistant'])
    // user/assistant piEntryId 从平行 entryIds 取（fork 定位截断点用）
    expect(messages[0].piEntryId).toBe('tc3-m1')
    expect(messages[3].piEntryId).toBe('tc3-m2')
    // 伪消息（compaction/branch system 消息）无 piEntryId（convertPiHistory 只给 user/assistant 填）
    expect(messages[1].piEntryId).toBeUndefined()
    expect(messages[2].piEntryId).toBeUndefined()
  })
})

// ── [身份换源] defer 裸标记 id 直查回填（send/steer 条目同链——defer 条目无直发
//    clientUuid，身份只认 entry 文本标记，回填走 deferEntryId 兜底链）。──
describe('rebuildHistoryFromEntries deferEntryId 回填（defer segments 化 / D-A1-2）', () => {
  const DEFER_ID_1 = '3f2504e0-4f89-41d3-9a0c-0305e82c3301'
  const DEFER_ID_2 = '3f2504e0-4f89-41d3-9a0c-0305e82c3302'
  const RICH_SEGS: Segment[] = [
    { type: 'image', id: 'img-1', path: '/tmp/shot.png', fileName: 'shot.png', displayName: '截图.png' },
    { type: 'text', text: '帮我看下这个报错' },
  ]

  /** 构造带 defer 裸标记尾的 user message entry（pi 落盘形态：文本 + <!--taiji:msg:...-->） */
  function makeDeferUserEntry(id: string, deferId: string, text: string): PiSessionEntry {
    return makeMessageEntry({ id, role: 'user', text: `${text}\n<!--taiji:msg:${deferId}-->` })
  }

  it('case D1: defer 条目（send/steer 通道落盘同形态）→ 裸标记 id 直查 sidecar 回填完整 segments（标记已被 convert 剥离）', () => {
    // 两条 defer 条目：队首走 send、第二条走 steer——pi 落盘文本形态一致（尾部裸标记，
    // send 通道 input hook 只认 u- 前缀不剥裸标记；steer 通道无 hook）
    const entries: PiSessionEntry[] = [
      makeDeferUserEntry('msgD0010', DEFER_ID_1, '帮我看下这个报错'),
      makeDeferUserEntry('msgD0020', DEFER_ID_2, '第二条'),
    ]
    const segmentsMeta = makeSegmentsMetadata([
      { deferEntryId: DEFER_ID_1, segments: RICH_SEGS, timestamp: Date.now() },
      {
        deferEntryId: DEFER_ID_2,
        segments: [
          { type: 'text', text: '第二条' },
          { type: 'file', path: '/a/b.ts' },
        ],
        timestamp: Date.now(),
      },
    ])

    const { messages } = rebuildHistoryFromEntries(entries, segmentsMeta)

    // 回填命中：完整结构化 segments（含 image badge / file chip）
    expect((messages[0].content as typeof RICH_SEGS)).toEqual(RICH_SEGS)
    expect(messages[1].content).toEqual([
      { type: 'text', text: '第二条' },
      { type: 'file', path: '/a/b.ts' },
    ])
  })

  it('case D2: legacy u- 前缀标记（直发链落盘形态）只读兼容——提取同一 messageId，deferEntryId 兜底链命中', () => {
    const entries: PiSessionEntry[] = [
      makeMessageEntry({ id: 'msgD0021', role: 'user', text: 'T\n<!--taiji:msg:u-3f2504e0-4f89-41d3-9a0c-0305e82c3301-->' }),
    ]
    const segmentsMeta = makeSegmentsMetadata([
      { deferEntryId: DEFER_ID_1, segments: RICH_SEGS, timestamp: Date.now() },
    ])

    const { messages } = rebuildHistoryFromEntries(entries, segmentsMeta)

    // extractMessageId 认 legacy u- 前缀（剥前缀取裸段）→ 与 deferEntryId 键全等命中
    expect((messages[0].content as typeof RICH_SEGS)).toEqual(RICH_SEGS)
  })

  it('case D3: 正文裸 uuid 无标记包裹（非 defer 消息恰含 uuid 字符串）→ 不误命中（正则要求完整标记形态）', () => {
    const entries: PiSessionEntry[] = [
      makeMessageEntry({ id: 'msgD0022', role: 'user', text: `参考任务 ${DEFER_ID_1} 的输出` }),
    ]
    const segmentsMeta = makeSegmentsMetadata([
      { deferEntryId: DEFER_ID_1, segments: RICH_SEGS, timestamp: Date.now() },
    ])

    const { messages } = rebuildHistoryFromEntries(entries, segmentsMeta)

    // 不回填：裸 uuid 字符串不构成 <!--taiji:msg:...--> 标记，deferIdByEntryId 为空
    expect(messages[0].content).toEqual([{ type: 'text', text: `参考任务 ${DEFER_ID_1} 的输出` }])
  })

  it('case D4: 裸标记 id 与 sidecar deferEntryId 不一致 → 不回填（全等匹配防御）', () => {
    const entries: PiSessionEntry[] = [
      makeDeferUserEntry('msgD0023', DEFER_ID_2, '文本'),
    ]
    const segmentsMeta = makeSegmentsMetadata([
      { deferEntryId: DEFER_ID_1, segments: RICH_SEGS, timestamp: Date.now() },
    ])

    const { messages } = rebuildHistoryFromEntries(entries, segmentsMeta)

    // 标记提取到 DEFER_ID_2 但 sidecar 只有 DEFER_ID_1 → 直查失配，保持默认产出
    expect(messages[0].content).toEqual([{ type: 'text', text: '文本' }])
  })

  it('case D5: 混排——无标记直发条目不回填（旧会话纯文本降级），带标记条目 deferEntryId 链回填，互不串扰', () => {
    const entries: PiSessionEntry[] = [
      // 旧直发条目落盘无标记（legacy 直发文本形态）→ 无身份可提取，sidecar 旧键不命中
      makeMessageEntry({ id: 'msgD0030', role: 'user', text: '直发消息' }),
      makeDeferUserEntry('msgD0031', DEFER_ID_1, 'defer 消息'),
    ]
    const segmentsMeta = makeSegmentsMetadata([
      {
        clientUuid: 'u-direct-uuid-005',
        segments: [{ type: 'text', text: '不应命中（无标记提取源）' }],
        timestamp: Date.now(),
      },
      { deferEntryId: DEFER_ID_1, segments: RICH_SEGS, timestamp: Date.now() },
    ])

    const { messages } = rebuildHistoryFromEntries(entries, segmentsMeta)

    // 回填判定链 = entry 文本标记提取（messageId）→ 键查找；无标记 = 无身份 = 纯文本降级
    expect(messages[0].content).toEqual([{ type: 'text', text: '直发消息' }])
    expect(messages[1].content).toEqual(RICH_SEGS)
  })
})

// ════════════════════════════════════════════════════════════════════
// 活跃路径裁剪（message-revoke U6a）：rebuildHistoryFromEntries leafId 参数
// ════════════════════════════════════════════════════════════════════
// pi get_entries 返回全文件 entries + leafId（无路径过滤）；撤回（navigateTree 回退 +
// label 锚落盘）后被撤子树仍在文件里但不在活跃路径上。leafId 提供时先裁剪再走既有映射
// ——被撤分支不进 messages、其标记不参与 messageId 索引（A1「旧分支不渲染」结构性前提）；
// 缺省 = 现行为。

describe('rebuildHistoryFromEntries 活跃路径裁剪（message-revoke U6a）', () => {
  /** label entry 工厂（撤回持久化锚：parent = 回退后叶子）。 */
  function makeLabelEntry(overrides: { id: string; parentId?: string | null; targetId?: string; timestamp?: string }): PiSessionLabelEntry {
    return {
      type: 'label',
      id: overrides.id,
      parentId: overrides.parentId ?? null,
      timestamp: overrides.timestamp ?? '2026-07-25T10:00:00.000Z',
      label: 'taiji:revoked',
      targetId: overrides.targetId ?? 'msg-old',
    }
  }

  /**
   * 有分支 fixture（真实撤回形态，单根链式树）：
   * q(root user) → a1(assistant) → [旧分支 m(被撤 user，携投递标记) → am(其回复)]
   *                                / label(锚，parent=a1) → n(撤回后新 user)
   */
  function branchedEntries(): PiSessionEntry[] {
    return [
      makeMessageEntry({ id: 'q', parentId: null, role: 'user', text: '问题' }),
      makeMessageEntry({ id: 'a1', parentId: 'q', role: 'assistant', text: '回答' }),
      // 旧分支：被撤消息 m（携投递标记——裁剪后其标记不参与 messageId 索引）
      // 及其引发的回复 am（树回退语义下一并移出活跃路径）
      makeMessageEntry({ id: 'm', parentId: 'a1', role: 'user', text: `发错的消息 <!--taiji:msg:3f2504e0-4f89-41d3-9a0c-0305e82c3309-->` }),
      makeMessageEntry({ id: 'am', parentId: 'm', role: 'assistant', text: '对发错的回复' }),
      // label 锚（parent = 回退后叶子 a1）+ 新分支
      makeLabelEntry({ id: 'lbl', parentId: 'a1', targetId: 'm' }),
      makeMessageEntry({ id: 'n', parentId: 'lbl', role: 'user', text: '撤回后新消息' }),
    ]
  }

  it('有分支 + leafId（文件尾）：旧分支 message 被滤（其标记不参与身份索引），新分支渲染', () => {
    const { messages } = rebuildHistoryFromEntries(branchedEntries(), null, 'n')

    // 旧分支 m/am 不渲染；label 走 mapper default 跳过；活跃路径 = q → a1 → lbl → n
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user'])
    expect(contentToText(messages[0].content)).toBe('问题')
    expect(contentToText(messages[2].content)).toBe('撤回后新消息')
    expect(messages.some((m) => contentToText(m.content) === '发错的消息')).toBe(false)
  })

  it('无分支回归：leafId 缺省与传「文件尾 entry id」，messages 逐条一致', () => {
    // 链式单根树：pi append-only 下每个 entry 追加时 parent = 当时叶子 → 线性文件的
    // 活跃路径 = 全部条目，不因裁剪丢失
    const linear: PiSessionEntry[] = [
      makeMessageEntry({ id: 'l1', parentId: null, role: 'user', text: '第一句' }),
      makeMessageEntry({ id: 'l2', parentId: 'l1', role: 'assistant', text: '回复' }),
      makeMessageEntry({ id: 'l3', parentId: 'l2', role: 'user', text: '第二句' }),
    ]

    const withoutLeaf = rebuildHistoryFromEntries(linear, null)
    const withLeaf = rebuildHistoryFromEntries(linear, null, 'l3')

    expect(withLeaf.messages).toEqual(withoutLeaf.messages) // 逐条一致（回归不变断言）
    expect(withoutLeaf.messages.map((m) => m.piEntryId)).toEqual(['l1', 'l2', 'l3'])
  })

  it('leafId 缺省 + 有分支（现行为）：不裁剪，旧分支照文件序渲染（无 leafId 直读的旧行为基线）', () => {
    // 该基线是「不带 leafId 的直读不裁剪」的锚：撤回后索引窗口读取由索引续扫 +
    // 实际 entryId 校验兜住新快照（history-reader 编排），本函数的裁剪只在显式传
    // leafId 的调用点生效。
    const { messages } = rebuildHistoryFromEntries(branchedEntries(), null)
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'user'])
    expect(messages.some((m) => contentToText(m.content) === '发错的消息')).toBe(true)
  })
})

// ======== 来源：context-edit-replay.test.ts（2026-12 并簇，test-growth 文件数棘轮恢复动作）========
// pi 自动重试省略记录（context_edit）贯通持久化重放链的回归锁（auto-retry-aggregate 方案 A，
// reload 侧）。链路：PiSessionEntry[]（JSONL / get_entries 形态）→ mapSessionEntries（wire
// 伪角色 contextEdit）→ liftHistoryToEntries（还原专用 entry）→ replayEntries（core reducer）
// → 被省略的 error message 标记 retryOmitted。此前 mapper 对 context_edit 走 default 丢弃，
// 重开 session 后中间失败回退红字正文块（live ≡ reload 规则 9 缺口）。
// 同目录零 mock 同域并簇；PiSessionEntry / vitest / rebuildHistoryFromEntries 复用上方
// 导入（pi-protocol re-export pi-session-data 同一符号）。

import { convertPiHistory, liftHistoryToEntries } from '../message-converter.js'
import { mapSessionEntries } from '../session-entry-mapper.js'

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

  it('liftHistoryToEntries：非对象历史条目 warn + 跳过（index 对齐 entryIds 水位，不炸整批）', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const entries = liftHistoryToEntries([42, null, 'str', ...baseEntries.slice(0, 2)], ['e0', 'e1', 'e2', 'e3', 'e4'])
      // 非对象条目跳过后，合法条目照常 lift（entryIds 按原 index 对齐水位）
      expect(entries.length).toBe(2)
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('skipping non-object history item at index 0'))
    } finally {
      warnSpy.mockRestore()
    }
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
