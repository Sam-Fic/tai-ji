/**
 * chat-log 记录完备性（T-b2，docs/chat-log/api.md 记录种类登记表 → 实现）：
 *
 * pi 事件流 → EventAdapter 翻译 → EventInterpreter 编排 → MessageBus，断言登记表各
 * 「文件侧有 entry」的事实源都进了 SessionLog（kind 'entry'），且 live 侧帧维持不变：
 * - `entry_appended` 全类型（custom / custom_message / context_edit / compaction / label /
 *   usage / 未建模）：不再对 `entry.type !== 'custom'` 早退；
 * - `message_end{system}`（工具集变更消息）：不再跳过，入日志为 entry 记录（reducer no-op
 *   不显示），MESSAGE_END_SILENT_SKIP_ROLES 跳过集退役；
 * - `compaction_end` → compaction entry 记录；
 * - `thinking_level_changed` / `session_info_changed` → 同名 entry 记录；
 * - bash_execution 随 flush 追加 entry 记录（live 侧 bashStart/bashResult 帧不变）。
 *
 * Mock 边界：真实 EventAdapter + EventInterpreter + MessageBus + SessionLogRegistry（与
 * chat-log-e2e-recordize.test.ts 同构装配）；pi 事件为手造流，不拉真 pi、不触真实数据目录。
 */
import { describe, it, expect, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventAdapter } from '../infra/pi/event-adapter.js'
import { EventInterpreter } from '../services/session/event-interpreter.js'
import { MessageBus } from '../services/message-bus/message-bus.js'
import { SessionLogRegistry } from '../services/session-log/session-log.js'
import { SessionLogService } from '../services/session-log/session-log-service.js'
import { TailReader } from '../services/session/tail-reader.js'
import { TailReaderRegistry } from '../services/session/tail-reader-registry.js'
import { scanTailLine, TAIL_READ_INLINE_MAX_BYTES } from '../services/session/tail-reader-file.js'
import { frameRoleAndDigest, lineMatchesPending } from '../services/session/tail-reader-frame.js'
import { TailReaderFileSnapshotCache, type TailReaderSnapshotSource } from '../services/session/tail-reader-snapshot.js'
import { InflightTracker } from '../services/session/event-interpreter-inflight-tracker.js'
import type { ServerMessage } from '@taiji/shared'

const SID = 'sess-chatlog-b2'

interface Chain { // oe-exempt:20261129:test:测试替身形状（单测试文件内单实例）
  emit: (event: unknown) => void
  sent: ServerMessage[]
  registry: SessionLogRegistry
  bus: MessageBus
}

/** 装配真实链（记录追加经 bus.appendChatLogRecord——interpreter 的 appendChatLogEntry 槽）。 */
function buildChain(): Chain {
  const registry = new SessionLogRegistry()
  const bus = new MessageBus(undefined, undefined, undefined, registry)
  const sent: ServerMessage[] = []
  const interp = new EventInterpreter(SID, {
    send: (m) => { sent.push(m); bus.publish(SID, m) },
    appendChatLogEntry: (entry, key) => bus.appendChatLogRecord(SID, { kind: 'entry', key: key ?? '', payload: entry }),
  })
  const adapter = new EventAdapter(SID, (events) => interp.interpret(events))
  let listener: ((event: unknown) => void) | undefined
  adapter.attach({ onEvent: (cb: (event: unknown) => void) => { listener = cb; return () => {} } } as never)
  return { emit: (event) => listener?.(event), sent, registry, bus }
}

/** 种子一个 session（与生产同构：seq 经 bus.reserveSeq 预留）。 */
function seed(registry: SessionLogRegistry, bus: MessageBus, entries: unknown[]): void {
  const base = bus.reserveSeq(SID, entries.length)
  registry.seed(SID, entries, { anchorEntryId: null, baseSeq: base, truncated: false, loadedTurns: 1, totalTurnsEstimate: 1 })
}

async function flush(): Promise<void> {
  for (let i = 0; i < 50; i += 1) await Promise.resolve()
}

function entryKinds(registry: SessionLogRegistry): Array<{ seq: number; type: unknown; kind: string; payload: unknown }> {
  return registry.get(SID)!.recordsSnapshot.map((r) => ({
    seq: r.seq,
    kind: r.kind,
    type: (r.payload as { type?: unknown } | undefined)?.type,
    payload: r.payload,
  }))
}

describe('chat-log 记录完备性：entry_appended 全类型入日志', () => {
  it('custom / custom_message / context_edit / compaction / label / usage / 未建模 全部入 kind entry 记录', async () => {
    const { emit, registry, bus } = buildChain()
    seed(registry, bus, [{ type: 'message', id: 'e1', parentId: null, timestamp: 't', message: { role: 'user', content: 'hi' } }])
    const before = entryKinds(registry).length

    const cases: Array<[string, Record<string, unknown>]> = [
      ['extension appendEntry', { type: 'custom', id: 'c1', parentId: null, timestamp: 't', customType: 'plan-state', data: {} }],
      ['boundary draft custom_message', { type: 'custom_message', id: 'cm1', parentId: null, timestamp: 't', customType: 'subagent-bg-notify', content: 'done', display: false }],
      ['boundary draft context_edit', { type: 'context_edit', id: 'ce1', parentId: null, timestamp: 't', targetId: 'x', replacement: 'y' }],
      ['boundary draft compaction', { type: 'compaction', id: 'cp1', parentId: null, timestamp: 't', summary: '摘要' }],
      ['setLabel', { type: 'label', id: 'lb1', parentId: null, timestamp: 't', entryId: 'e1', label: 'taiji:revoked' }],
      ['usage', { type: 'usage', id: 'us1', parentId: null, timestamp: 't', input: 1, output: 2 }],
      ['未建模类型', { type: 'thinking_level_change', id: 'tl1', parentId: null, timestamp: 't', level: 'high' }],
    ]
    for (const [, entry] of cases) {
      emit({ type: 'entry_appended', entry })
    }
    await flush()

    const records = entryKinds(registry).slice(before)
    expect(records.map((r) => r.kind)).toEqual(cases.map(() => 'entry'))
    expect(records.map((r) => r.type)).toEqual(cases.map(([, e]) => e.type))
    // seq 严格升序（日志数组不变式）且都在种子段之后
    expect(records.every((r, i) => i === 0 || r.seq > records[i - 1]!.seq)).toBe(true)
    expect(records.every((r) => r.seq > before)).toBe(true)
  })

  it('custom entry 仍产 record-entry-appended 失效信号（W18 行为不变）', async () => {
    const { emit, sent, registry, bus } = buildChain()
    seed(registry, bus, [])
    let invalidated: string | undefined
    const interp = new EventInterpreter(SID, {
      send: (m) => { sent.push(m); bus.publish(SID, m) },
      onRecordEntriesInvalidated: (_sid, customType) => { invalidated = customType },
      appendChatLogEntry: (entry, key) => bus.appendChatLogRecord(SID, { kind: 'entry', key: key ?? '', payload: entry }),
    })
    const adapter = new EventAdapter(SID, (events) => interp.interpret(events))
    let listener: ((event: unknown) => void) | undefined
    adapter.attach({ onEvent: (cb: (event: unknown) => void) => { listener = cb; return () => {} } } as never)
    listener?.({ type: 'entry_appended', entry: { type: 'custom', id: 'c9', parentId: null, timestamp: 't', customType: 'workflow-record', data: {} } })
    await flush()
    expect(invalidated).toBe('workflow-record')
    expect(entryKinds(registry).some((r) => r.type === 'custom')).toBe(true)
  })
})

describe('chat-log 记录完备性：message_end{system} 入日志不跳过', () => {
  it('system role → kind entry 记录；不下发 live message_end 帧', async () => {
    const { emit, sent, registry, bus } = buildChain()
    seed(registry, bus, [])
    emit({ type: 'message_end', message: { role: 'system', content: '工具集已变更', timestamp: 1 } })
    await flush()
    const records = entryKinds(registry)
    expect(records).toHaveLength(1)
    expect(records[0]!.kind).toBe('entry')
    expect(records[0]!.type).toBe('message')
    // live 侧无帧（对话流不显示 system；reducer case 'system' no-op 同语义）
    expect(sent.some((m) => m.type === 'message.message_end')).toBe(false)
  })

  it('未建模 role（非白名单）仍走 warn + 跳过防线（双计防线不回归）', async () => {
    const { emit, registry, bus } = buildChain()
    seed(registry, bus, [])
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    emit({ type: 'message_end', message: { role: 'compactionSummary', content: 'x', timestamp: 1 } })
    await flush()
    expect(entryKinds(registry)).toHaveLength(0)
    expect(warnSpy).toHaveBeenCalled()
    warnSpy.mockRestore()
  })
})

describe('chat-log 记录完备性：compaction / thinking_level / session_info', () => {
  it('compaction_end → compaction entry 记录（summary/tokensBefore 随记录携带）', async () => {
    const { emit, registry, bus } = buildChain()
    seed(registry, bus, [])
    emit({ type: 'compaction_end', reason: 'manual', result: { summary: '压缩摘要', tokensBefore: 1234 }, aborted: false, willRetry: false })
    await flush()
    const records = entryKinds(registry)
    expect(records).toHaveLength(1)
    expect(records[0]!.kind).toBe('entry')
    expect(records[0]!.type).toBe('compaction')
    expect((records[0] as unknown as { payload: { summary?: string; tokensBefore?: number } }).payload.summary).toBe('压缩摘要')
    expect((records[0] as unknown as { payload: { tokensBefore?: number } }).payload.tokensBefore).toBe(1234)
    // live 帧（session.compacting / compactionSummary）仍由 interpreter 编排，不受影响
  })

  it('thinking_level_changed → thinking_level_change entry 记录（reducer no-op）', async () => {
    const { emit, registry, bus } = buildChain()
    seed(registry, bus, [])
    emit({ type: 'thinking_level_changed', level: 'high' })
    await flush()
    const records = entryKinds(registry)
    expect(records).toHaveLength(1)
    expect(records[0]!.type).toBe('thinking_level_change')
  })

  it('session_info_changed → session_info entry 记录（reducer no-op）', async () => {
    const { emit, registry, bus } = buildChain()
    seed(registry, bus, [])
    emit({ type: 'session_info_changed', name: '新名字' })
    await flush()
    const records = entryKinds(registry)
    expect(records).toHaveLength(1)
    expect(records[0]!.type).toBe('session_info')
  })
})

describe('chat-log 尾读：bash 终态补读落盘行', () => {
  it('bashResult 到达时读取其后落盘的 bashExecution entry', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'taiji-tail-bash-'))
    const sessionFile = path.join(dir, 'session.jsonl')
    const sent: ServerMessage[] = []
    try {
      fs.writeFileSync(sessionFile, `${JSON.stringify({ type: 'session', id: 's1', timestamp: 't', cwd: dir })}\n`)
      const reader = new TailReader(SID, {
        resolveFile: () => sessionFile,
        send: (_sessionId, frame) => sent.push(frame),
        instance: 'runtime-1',
      })
      reader.tick()
      fs.appendFileSync(sessionFile, `${JSON.stringify({
        type: 'message',
        id: 'bash-entry-1',
        parentId: 's1',
        timestamp: '2026-12-02T00:00:00.000Z',
        message: {
          role: 'bashExecution',
          command: 'echo ok',
          output: 'ok\n',
          exitCode: 0,
          cancelled: false,
          truncated: false,
          excludeFromContext: false,
          timestamp: 1,
        },
      })}\n`)

      reader.observeFrame({ type: 'message.bashResult', payload: { sessionId: SID, command: 'echo ok', output: 'ok\n' } })

      expect(sent).toHaveLength(1)
      expect(sent[0]).toMatchObject({
        type: 'message.entry_appended',
        payload: {
          sessionId: SID,
          ordinal: 1,
          entryId: 'bash-entry-1',
          entry: { type: 'message', message: { role: 'bashExecution', command: 'echo ok' } },
        },
      })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})

describe('chat-log 尾读：未种子会话的提示与变更记录', () => {
  it('活跃会话先发 notice 再 snapshot/dump，记录来自 TailReader 且 afterOrdinal 取当前水位', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'taiji-tail-notice-'))
    const sessionFile = path.join(dir, 'session.jsonl')
    try {
      fs.writeFileSync(sessionFile, [
        { type: 'session', id: 's1', timestamp: 't', cwd: dir },
        { type: 'message', id: 'u1', parentId: 's1', timestamp: 't', message: { role: 'user', content: 'hi', timestamp: 1 } },
      ].map((entry) => JSON.stringify(entry)).join('\n') + '\n')
      const registry = new SessionLogRegistry()
      const bus = new MessageBus(undefined, undefined, undefined, registry)
      let seq = 0
      const tailReaders = new TailReaderRegistry({
        resolveFile: () => sessionFile,
        send: () => {},
        instance: 'runtime-1',
        isActive: () => true,
      })
      bus.setChatLogFrameObserver((sessionId, frame) => {
        if (frame.type === 'message.message_end' || frame.type === 'message.entry_appended' || frame.type === 'session.snapshot') return
        tailReaders.ensure(sessionId).observeFrame(frame)
      })
      const service = new SessionLogService({
        registry,
        scanner: { readSeedEntries: async () => ({ entries: [], truncated: false, loadedTurns: 0, totalTurnsEstimate: 0 }) },
        seq: { reserveSeq: (_sessionId, count) => { const base = seq; seq += count; return base } },
        tailReaders,
      })
      const reader = tailReaders.ensure(SID)
      reader.tick()
      expect(registry.get(SID)).toBeUndefined()

      bus.publish(SID, {
        type: 'message.notice',
        payload: { sessionId: SID, key: 'n-skill', kind: 'skill', details: { reason: 'skill_missing', skills: ['missing'] } },
      } as ServerMessage)
      bus.publish(SID, {
        type: 'message.file_changes',
        payload: {
          sessionId: SID,
          messageId: 'a-1',
          fileChanges: [{ filePath: 'a.ts', status: 'modified' }],
          changeSetStatus: 'ready',
          isFullSet: true,
        },
      } as ServerMessage)
      bus.publish(SID, { type: 'message.changeSetInvalidated', payload: { sessionId: SID, reason: 'committed' } } as ServerMessage)

      const snapshot = service.snapshot(SID)
      expect(snapshot).toBeDefined()
      expect(snapshot!.notices).toEqual([{
        key: 'n-skill',
        kind: 'skill',
        details: { reason: 'skill_missing', skills: ['missing'] },
        afterOrdinal: 1,
      }])
      expect(snapshot!.fileChanges).toEqual(expect.arrayContaining([
        expect.objectContaining({ key: 'a-1', messageId: 'a-1', status: 'ready', isFullSet: true, afterOrdinal: 1 }),
        expect.objectContaining({ key: SID, status: 'superseded', isFullSet: false, afterOrdinal: 1 }),
      ]))
      expect(registry.get(SID)).toBeUndefined()

      const dump = service.dump(SID)
      expect(dump.notices).toEqual(snapshot!.notices)
      expect(dump.fileChanges).toEqual(snapshot!.fileChanges)

      registry.seed(SID, [], { anchorEntryId: null, baseSeq: 3, truncated: false, loadedTurns: 0, totalTurnsEstimate: 0 })
      registry.get(SID)!.append({
        seq: 4,
        epoch: 1,
        kind: 'notice',
        key: 'n-legacy',
        payload: { sessionId: SID, key: 'n-legacy', kind: 'skill', details: { reason: 'legacy' } },
      })
      expect(service.snapshot(SID)!.notices).toEqual(snapshot!.notices)
      expect(service.dump(SID).notices).toEqual(snapshot!.notices)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})

describe('chat-log 尾读：确定性配对竞态回归', () => {
  const header = { type: 'session', id: 's', timestamp: 't' }
  const entry = (role: string, text: string, id = `e-${role}`) => ({
    type: 'message',
    id,
    parentId: 's',
    timestamp: 't',
    message: { role, content: [{ type: 'text', text }], timestamp: 1 },
  })
  const endFrame = (value: unknown, key: string) => ({
    type: 'message.message_end',
    payload: { sessionId: SID, key, entry: value },
  } as ServerMessage)
  const writeLines = (file: string, values: unknown[]) => {
    fs.writeFileSync(file, values.map((value) => JSON.stringify(value)).join('\n') + '\n')
  }

  it('初始化跳到 EOF 后，晚到 message_end 仍从 recentLines 回配', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'taiji-tail-init-skip-'))
    const file = path.join(dir, 'session.jsonl')
    const sent: ServerMessage[] = []
    try {
      const user = entry('user', 'ABC')
      writeLines(file, [header, user])
      const reader = new TailReader(SID, {
        resolveFile: () => file,
        send: (_sessionId, frame) => sent.push(frame),
        instance: 'runtime-1',
      })
      reader.tick()

      const prepared = reader.prepareMessageEnd(endFrame(user, 'u-key'))

      expect(prepared.payload).toMatchObject({ ordinal: 1, entryId: 'e-user', key: 'u-key' })
      expect(reader.snapshot().pending).toHaveLength(0)
      expect(sent.some((frame) => frame.type === 'message.entry_appended')).toBe(false)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('catch-up 中的未来 assistant 行进入 unmatchedLines，不直接发 confirmation', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'taiji-tail-catchup-'))
    const file = path.join(dir, 'session.jsonl')
    const sent: ServerMessage[] = []
    try {
      const user = entry('user', 'Q')
      const assistant = entry('assistant', 'A-STEP')
      writeLines(file, [header, user, assistant])
      const reader = new TailReader(SID, {
        resolveFile: () => file,
        send: (_sessionId, frame) => sent.push(frame),
        instance: 'runtime-1',
      })

      reader.prepareMessageEnd(endFrame(user, 'u-key'))
      const prepared = reader.prepareMessageEnd(endFrame(assistant, 'a-key'))

      expect(prepared.payload).toMatchObject({ ordinal: 2, entryId: 'e-assistant', key: 'a-key' })
      expect(reader.snapshot().pending).toHaveLength(0)
      expect(sent.some((frame) => frame.type === 'message.entry_appended')).toBe(false)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('正对照：header 初始化后 append 的行仍同拍配对', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'taiji-tail-after-append-'))
    const file = path.join(dir, 'session.jsonl')
    const sent: ServerMessage[] = []
    try {
      writeLines(file, [header])
      const reader = new TailReader(SID, {
        resolveFile: () => file,
        send: (_sessionId, frame) => sent.push(frame),
        instance: 'runtime-1',
      })
      reader.tick()
      const assistant = entry('assistant', 'A')
      fs.appendFileSync(file, `${JSON.stringify(assistant)}\n`)

      const prepared = reader.prepareMessageEnd(endFrame(assistant, 'a-key'))

      expect(prepared.payload).toMatchObject({ ordinal: 1, entryId: 'e-assistant', key: 'a-key' })
      expect(reader.snapshot().pending).toHaveLength(0)
      expect(sent.some((frame) => frame.type === 'message.entry_appended')).toBe(false)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('turn_complete 对 EOF 残留 pending 无序号补发后清队（filelog F-01/R16）', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'taiji-tail-drain-'))
    const file = path.join(dir, 'session.jsonl')
    const sent: ServerMessage[] = []
    try {
      writeLines(file, [header])
      const reader = new TailReader(SID, {
        resolveFile: () => file,
        send: (_sessionId, frame) => sent.push(frame),
        instance: 'runtime-1',
      })
      reader.tick()
      // 文件领先的 assistant 行尚未落盘：pending 滞留（无序号、无配对）
      const orphanFrame = endFrame(entry('assistant', 'ORPHAN-SECRET'), 'a-orphan')
      const prepared = reader.prepareMessageEnd(orphanFrame)
      // 单拍内行不可见 → 无序号转发（消费方进待确认层可见），pending 保留等待配对
      expect(prepared.payload).toMatchObject({ key: 'a-orphan' })
      expect(prepared.payload).not.toHaveProperty('ordinal')
      reader.observeFrame({ type: 'message.turn_complete', payload: { sessionId: SID, key: 'a-orphan', reason: 'stop' } } as ServerMessage)
      // [chat-log filelog F-01/R16] 回合终态：残留 pending 清队（其无序号帧已在
      // prepareMessageEnd 返回时交消费方待确认层）——防幽灵 pending 无界增长、永久卡住
      // core 侧待确认层（其文件行晚到时由 unmatched 缓冲 + 快照整体替换收口）
      expect(reader.dump().pending).toHaveLength(0)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})

describe('tail reader 180KB hot path', () => {
  const hotEntry = {
    type: 'message',
    id: 'hot-180k',
    parentId: null,
    timestamp: '2026-12-02T00:00:00.000Z',
    message: { role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(180 * 1024) }], timestamp: 1 },
  }

  it('normal line parses once and does not run field regexes', () => {
    const raw = JSON.stringify(hotEntry)
    const parse = vi.spyOn(JSON, 'parse')
    const exec = vi.spyOn(RegExp.prototype, 'exec')
    let line: ReturnType<typeof scanTailLine>
    let parseCalls = 0
    let execCalls = 0
    try {
      line = scanTailLine(raw, 0)
      parseCalls = parse.mock.calls.length
      execCalls = exec.mock.calls.length
    } finally {
      parse.mockRestore()
      exec.mockRestore()
    }
    expect(parseCalls).toBe(1)
    expect(execCalls).toBe(0)
    expect(line!.entryId).toBe('hot-180k')
    expect(line!.role).toBe('assistant')
    expect(line!.parentId).toBeNull()
  })

  it('oversize line never parses and only then uses field regexes', () => {
    const raw = JSON.stringify({
      ...hotEntry,
      message: { ...hotEntry.message, content: [{ type: 'text', text: 'x'.repeat(TAIL_READ_INLINE_MAX_BYTES + 1024) }] },
    })
    const parse = vi.spyOn(JSON, 'parse')
    const exec = vi.spyOn(RegExp.prototype, 'exec')
    let line: ReturnType<typeof scanTailLine>
    let parseCalls = 0
    let execCalls = 0
    try {
      line = scanTailLine(raw, 0)
      parseCalls = parse.mock.calls.length
      execCalls = exec.mock.calls.length
    } finally {
      parse.mockRestore()
      exec.mockRestore()
    }
    expect(parseCalls).toBe(0)
    expect(execCalls).toBeGreaterThan(0)
    expect(execCalls).toBeLessThanOrEqual(4)
    expect(line!.oversize).toBe(true)
    expect(line!.entryId).toBe('hot-180k')
    expect(line!.role).toBe('assistant')
  })

  it('pairing stringifies the 180KB line once across repeated matches', () => {
    const line = scanTailLine(JSON.stringify(hotEntry), 0)
    const frame = { type: 'message.message_end', payload: { sessionId: SID, key: 'hot-key', entry: hotEntry } } as ServerMessage
    const digest = frameRoleAndDigest(frame)
    const pending = digest === undefined ? undefined : { key: 'hot-key', ...digest, frame, forwarded: false }
    const stringify = vi.spyOn(JSON, 'stringify')
    let first = false
    let second = false
    let stringifyCalls = 0
    try {
      first = lineMatchesPending(line, pending!)
      second = lineMatchesPending(line, pending!)
      stringifyCalls = stringify.mock.calls.length
    } finally {
      stringify.mockRestore()
    }
    expect(stringifyCalls).toBe(1)
    expect(first).toBe(true)
    expect(second).toBe(true)
  })

  it('snapshot cache invalidates on alias revision even when alias size is unchanged', () => {
    const cache = new TailReaderFileSnapshotCache()
    const source: TailReaderSnapshotSource = {
      filePath: undefined,
      cursor: 0,
      tailOrdinal: -1,
      tailEntryId: undefined,
      pathVersion: { instance: 'probe', n: 0 },
      alias: new Map([['e1', 'key-one']]),
      aliasRevision: 1,
      clientUuidMap: new Map(),
      clientUuidRevision: 0,
      tracker: new InflightTracker(),
      observedMessageStart: false,
      observedTurnComplete: false,
      active: true,
      pendingConfirm: [],
      notices: new Map(),
      fileChanges: new Map(),
      fileCache: cache,
    }
    const first = cache.read(source)
    expect(cache.read(source)).toBe(first)
    expect(source.alias.size).toBe(1)
    source.aliasRevision += 1
    expect(cache.read(source)).not.toBe(first)
  })
})
