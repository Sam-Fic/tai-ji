/**
 * chat-log model_change 记录的生产点（R1 export(log) ≡ 文件重放补缺）。
 *
 * 背景：host-internals 在 pi `setModel` 后发隐藏 custom message（customType
 * `taiji:model-select`）→ runtime 分诊广播 `message.modelSwitch` 帧，core 侧**合成**
 * model_change entry 喂同一 reducer 出模型切换行；而 pi 同刻已 `appendModelChange` 把
 * model_change entry 写进会话文件。日志侧此前只落这条 custom_message 的 message_end 记录、
 * **零 model_change 记录**——切快照（switch-back / 断连重连 / 重开 session）后模型切换行从
 * 投影消失，live ≡ reload 破绽。
 *
 * 本测试锁定补登行为（`EventInterpreter.appendModelChangeRecords`）：
 *   ① 只对 customType = taiji:model-select 的 message_end 生效，其他 custom message 不误伤；
 *   ② 登两条且次序固定——先「切换前」基线（reducer 首个 model_change 只记 lastModel 不出行），
 *      再「切换后」（真实变化才出行）；缺基线则切换后那条也因 previous 为空而被跳过；
 *   ③ 两条都必须早于同条 custom_message 的 message_end 记录（消息序判据：文件侧 pi 的
 *      appendModelChange 先于 sendMessage 的 appendCustomMessageEntry）；
 *   ④ 记录经 foldLogRecords 折叠后与文件侧重放（replayEntries）出同一条模型切换 system 行。
 */
import { describe, it, expect } from 'vitest'
import { EventAdapter } from '../infra/pi/event-adapter.js'
import { EventInterpreter } from '../services/session/event-interpreter.js'
import { MessageBus } from '../services/message-bus/message-bus.js'
import { SessionLogRegistry } from '../services/session-log/session-log.js'
import { foldLogRecords } from '../services/session-log/fold.js'
import { replayEntries } from '../../../core/src/domain/chat/apply-entry.js'
import type { ServerMessage } from '@taiji/shared'

const SID = 'sess-chatlog-model-change'
const MODEL_SELECT_CUSTOM_TYPE = 'taiji:model-select'

/** host-internals model-select-forwarder 发的隐藏 custom message 的 message 体（pi 落盘形态）。 */
function modelSelectMessage(previous: boolean): Record<string, unknown> {
  return {
    role: 'custom',
    customType: MODEL_SELECT_CUSTOM_TYPE,
    content: '',
    display: false,
    timestamp: 500,
    details: {
      provider: 'faux',
      modelId: 'faux-1-reasoning',
      ...(previous ? { previousProvider: 'faux', previousModelId: 'faux-1' } : {}),
    },
  }
}

function buildChain(): { emit: (event: unknown) => void; registry: SessionLogRegistry; bus: MessageBus } {
  const registry = new SessionLogRegistry()
  const bus = new MessageBus(undefined, undefined, undefined, registry)
  // appendChatLogEntry 与组合根同构（index.ts：经 bus.appendChatLogRecord 入 SessionLog，
  // kind 'entry'，不广播）——只入日志的记录追加（message_end{system} / model_change 落账等）
  // 都走这个回调，缺它则 chat-log-entry 事件被静默丢弃。
  const interp = new EventInterpreter(SID, {
    send: (m: ServerMessage) => bus.publish(SID, m),
    appendChatLogEntry: (entry: unknown, key?: string) => {
      bus.appendChatLogRecord(SID, { kind: 'entry', key: key ?? '', payload: entry })
    },
  })
  const adapter = new EventAdapter(SID, (events) => interp.interpret(events))
  let listener: ((event: unknown) => void) | undefined
  adapter.attach({ onEvent: (cb: (event: unknown) => void) => { listener = cb; return () => {} } } as never)
  return { emit: (event) => listener?.(event), registry, bus }
}

/** 驻留记录（seq 升序）。 */
function recordsOf(registry: SessionLogRegistry) {
  return registry.get(SID)!.recordsSnapshot
}

/** 记录 → entry 体（与 runtime fold 的 entryPayloadOf 同口径）。 */
function entryBodyOf(record: { kind: string; payload: unknown }): unknown {
  if (record.kind === 'entry') return record.payload
  if (record.kind === 'message_end' || record.kind === 'tool_call_end') {
    const payload = record.payload as { entry?: unknown } | undefined
    return payload?.entry
  }
  return undefined
}

describe('chat-log model_change 记录生产点（model_select 信号落账）', () => {
  it('taiji:model-select 的 message_end → 先基线后切换的两条 model_change entry 记录，且早于 custom_message 记录', () => {
    const { emit, registry, bus } = buildChain()
    const base = bus.reserveSeq(SID, 1)
    registry.seed(SID, [
      { type: 'message', id: 'e1', parentId: null, timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'user', content: 'hi', timestamp: 1 } },
    ], { anchorEntryId: 'e1', baseSeq: base, truncated: false, loadedTurns: 1, totalTurnsEstimate: 1 })

    emit({ type: 'message_end', message: modelSelectMessage(true) })

    const records = recordsOf(registry)
    const modelChanges = records.filter((r) => {
      const e = entryBodyOf(r) as { type?: string } | undefined
      return e?.type === 'model_change'
    })
    expect(modelChanges).toHaveLength(2)
    // 次序：基线（切换前）在前、切换后在后——与 pi appendModelChange → sendMessage 的落盘序等价
    const bodies = modelChanges.map((r) => entryBodyOf(r) as { provider: string; modelId: string })
    expect(bodies[0]).toMatchObject({ provider: 'faux', modelId: 'faux-1' })
    expect(bodies[1]).toMatchObject({ provider: 'faux', modelId: 'faux-1-reasoning' })
    // 两条都早于同条 custom_message 的 message_end 记录（seq 更小）
    const customEnd = records.find((r) => {
      const e = entryBodyOf(r) as { type?: string; message?: { customType?: string } } | undefined
      return r.kind === 'message_end' && e?.type === 'message' && e.message?.customType === MODEL_SELECT_CUSTOM_TYPE
    })
    expect(customEnd).toBeDefined()
    expect(modelChanges[1]!.seq).toBeLessThan(customEnd!.seq)
  })

  it('无 previous* 的信号只登切换后一条（缺基线即不出行——与「首条只作基线」的 reducer 语义一致）', () => {
    const { emit, registry, bus } = buildChain()
    const base = bus.reserveSeq(SID, 1)
    registry.seed(SID, [
      { type: 'message', id: 'e1', parentId: null, timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'user', content: 'hi', timestamp: 1 } },
    ], { anchorEntryId: 'e1', baseSeq: base, truncated: false, loadedTurns: 1, totalTurnsEstimate: 1 })

    emit({ type: 'message_end', message: modelSelectMessage(false) })

    const modelChanges = recordsOf(registry).filter((r) => {
      const e = entryBodyOf(r) as { type?: string } | undefined
      return e?.type === 'model_change'
    })
    expect(modelChanges).toHaveLength(1)
    expect(entryBodyOf(modelChanges[0]!)).toMatchObject({ provider: 'faux', modelId: 'faux-1-reasoning' })
  })

  it('其他 customType 的 message_end 不误伤（零 model_change 记录）', () => {
    const { emit, registry, bus } = buildChain()
    const base = bus.reserveSeq(SID, 1)
    registry.seed(SID, [
      { type: 'message', id: 'e1', parentId: null, timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'user', content: 'hi', timestamp: 1 } },
    ], { anchorEntryId: 'e1', baseSeq: base, truncated: false, loadedTurns: 1, totalTurnsEstimate: 1 })

    emit({ type: 'message_end', message: { role: 'custom', customType: 'background-bash', content: 'done', display: true, timestamp: 1 } })

    const modelChanges = recordsOf(registry).filter((r) => {
      const e = entryBodyOf(r) as { type?: string } | undefined
      return e?.type === 'model_change'
    })
    expect(modelChanges).toHaveLength(0)
  })

  it('日志侧折叠与文件侧重放出同一条模型切换 system 行（live ≡ reload）', () => {
    const { emit, registry, bus } = buildChain()
    const base = bus.reserveSeq(SID, 1)
    registry.seed(SID, [
      { type: 'message', id: 'e1', parentId: null, timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'user', content: 'hi', timestamp: 1 } },
    ], { anchorEntryId: 'e1', baseSeq: base, truncated: false, loadedTurns: 1, totalTurnsEstimate: 1 })
    emit({ type: 'message_end', message: modelSelectMessage(true) })

    const records = recordsOf(registry)
    const watermark = records.reduce((max, r) => Math.max(max, r.seq), 0)
    const logMessages = foldLogRecords(records, watermark)

    // 文件侧参照：pi 落盘序 = model_change（会话创建基线）→ user → model_change（切换）→ custom_message
    const fileEntries = [
      { type: 'model_change', id: 'mc0', parentId: null, timestamp: '2026-01-01T00:00:00.000Z', provider: 'faux', modelId: 'faux-1' },
      { type: 'message', id: 'e1', parentId: null, timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'user', content: 'hi', timestamp: 1 } },
      { type: 'model_change', id: 'mc1', parentId: null, timestamp: '2026-01-01T00:00:03.000Z', provider: 'faux', modelId: 'faux-1-reasoning' },
      { type: 'custom_message', id: 'ms1', parentId: null, timestamp: '2026-01-01T00:00:03.001Z', customType: MODEL_SELECT_CUSTOM_TYPE, content: '', display: false, details: { provider: 'faux', modelId: 'faux-1-reasoning', previousProvider: 'faux', previousModelId: 'faux-1' } },
    ]
    const fileMessages = replayEntries(fileEntries as never)

    const shape = (m: { role: string; modelSwitch?: unknown; customType?: string; content: unknown }) => ({
      role: m.role,
      modelSwitch: m.modelSwitch,
      customType: m.customType,
      content: typeof m.content === 'string' ? m.content : '<segs>',
    })
    expect(logMessages.map(shape)).toEqual(fileMessages.messages.map(shape))
    // 模型切换行恰好一条，且内容带「前 → 后」
    const switchRows = logMessages.filter((m) => m.modelSwitch !== undefined)
    expect(switchRows).toHaveLength(1)
    expect(switchRows[0]!.content).toBe('faux-1 → faux-1-reasoning')
    // 该行落在 custom_message 之前（消息序判据）
    const idxSwitch = logMessages.findIndex((m) => m.modelSwitch !== undefined)
    const idxCustom = logMessages.findIndex((m) => m.customType === MODEL_SELECT_CUSTOM_TYPE)
    expect(idxSwitch).toBeGreaterThanOrEqual(0)
    expect(idxSwitch).toBeLessThan(idxCustom)
  })
})
