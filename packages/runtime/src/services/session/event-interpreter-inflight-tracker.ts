import type { InflightSnapshot } from '@taiji/shared'

/** [prune C7-6] 本文件内部观测契约，不对外导出。 */
interface ObservedFrame { // oe-exempt:20261201:framework:尾读器与旧日志共用的帧观测契约，单实现常态
  type: string
  payload: unknown
}

/** [prune C7-6] 本文件内部观测契约，不对外导出。 */
interface InflightRecord { // oe-exempt:20261201:framework:尾读器与旧日志共用的记录观测契约，单实现常态
  kind: string
  key: string
  payload: unknown
}

/**
 * message_start 记录 kind（taiji filelog 记录词表成员，非 pi 事件）。
 *
 * 语义：tail-reader 把 wire 帧 `message.message_start` 记成同尾段 kind 喂本 tracker，
 * 这里的值是 taiji 自有记录 kind，不是监听 pi 原始事件流。该词与 pi 事件名同形，
 * 已登记进 pi-protocol.ts 的 PiEventNameHomoglyphExempt（.githooks/check_pi_type_leak.py
 * 第 3 项同形剔除集），故 services 层按字面量持有；不再用帧类型切片派生（切片规避会让
 * 检查器看不到本层的真实词汇，豁免登记才是既定机制）。
 */
export const MESSAGE_START_KIND = 'message_start'

/**
 * [thinking-time-fix F1/E5] 在飞块：全量体 + live 盖章的起止时刻。
 * startTime = thinking_start 帧出站盖章；endTime = block_end 帧出站盖章（interpreter 合成）。
 * 缺值 = 对应帧未观测到（observe 的 switch 无 thinking_end case，endTime 只能经 block_end
 * 记录路径写）或旧 runtime 帧，保持缺省不伪造。
 */
interface OpenBlock {
  type: 'text' | 'thinking'
  text: string
  startTime?: number
  endTime?: number
}
/** 在飞消息：message_start 盖章起点 + 块槽位（起点随快照搬运，turn 耗时与行尾时钟不跳变）。 */
interface OpenMessage {
  timestamp?: number
  slots: Map<number, OpenBlock>
}

/** 帧出站盖章时刻提取（无字段/非数值 = 旧 runtime 帧，返回 undefined，不回退当前时刻）。 */
function stampOf(payload: Record<string, unknown>): number | undefined {
  return typeof payload['timestamp'] === 'number' ? payload['timestamp'] : undefined
}

/** W 时刻在途块与运行中工具尾窗；只存最后一值，不存日志副本。 */
export class InflightTracker {
  private readonly openMessages = new Map<string, OpenMessage>()
  private readonly openTools = new Map<string, { outputTail: string; hostKey: string | undefined; startTime?: number }>()
  private readonly closedBlocks = new Set<string>()
  private readonly finalizedKeys = new Set<string>()
  private currentKey: string | undefined

  observe(frame: ObservedFrame): void {
    const payload = frame.payload as Record<string, unknown> | undefined
    if (payload === undefined || typeof payload !== 'object') return
    switch (frame.type) {
      case 'message.delta_batch':
        this.observeDeltaBatch(payload)
        return
      case 'message.text_delta':
        this.observeDelta(payload, 'text')
        return
      case 'message.thinking_delta':
        this.observeDelta(payload, 'thinking')
        return
      case 'message.thinking_start':
        this.observeThinkingStart(payload)
        return
      case 'message.tool_call_update':
        this.observeToolCallUpdate(payload)
        return
      default:
        return
    }
  }

  private observeDeltaBatch(payload: Record<string, unknown>): void {
    const deltas = payload['deltas']
    if (!Array.isArray(deltas)) return
    for (const delta of deltas) {
      if (delta === null || typeof delta !== 'object') continue
      this.applyRawDelta(delta as Record<string, unknown>)
    }
  }

  private applyRawDelta(item: Record<string, unknown>): void {
    const key = item['key']
    if (typeof key !== 'string') return
    const slot = typeof item['contentIndex'] === 'number' ? item['contentIndex'] : 0
    const type = item['type'] === 'thinking' ? 'thinking' : 'text'
    const message = this.openMessages.get(key)
    if (message === undefined) return
    const previous = message.slots.get(slot)
    const text = typeof item['text'] === 'string' ? item['text'] : ''
    const from = typeof item['from'] === 'number' ? item['from'] : previous?.text.length ?? 0
    if (from !== (previous?.text.length ?? 0)) return
    message.slots.set(slot, {
      type,
      text: (previous?.text ?? '') + text,
      ...(previous?.startTime !== undefined ? { startTime: previous.startTime } : {}),
    })
  }

  private observeDelta(payload: Record<string, unknown>, type: 'text' | 'thinking'): void {
    const key = this.currentKey
    if (key === undefined) return
    const slot = typeof payload['contentIndex'] === 'number' ? payload['contentIndex'] : 0
    const message = this.openMessages.get(key)
    if (message === undefined) return
    const previous = message.slots.get(slot)
    const delta = typeof payload['delta'] === 'string' ? payload['delta'] : ''
    // 偏移幂等门（与 applyRawDelta 同形，F-2026-11-30-1）：from 与块当前长度不符的增量
    // 丢弃（重复/乱序 delta 直拼会叠写错乱；当前产出点不可达，防御保留）。
    const from = typeof payload['from'] === 'number' ? payload['from'] : previous?.text.length ?? 0
    if (from !== (previous?.text.length ?? 0)) return
    message.slots.set(slot, {
      type,
      text: previous === undefined ? delta : previous.text + delta,
      ...(previous?.startTime !== undefined ? { startTime: previous.startTime } : {}),
    })
  }

  private observeThinkingStart(payload: Record<string, unknown>): void {
    const key = this.currentKey
    if (key === undefined) return
    const message = this.openMessages.get(key)
    if (message === undefined) return
    const slot = typeof payload['contentIndex'] === 'number' ? payload['contentIndex'] : 0
    if (!message.slots.has(slot)) {
      // [thinking-time-fix E5] startTime = thinking_start 帧的出站盖章时刻（单一盖章源）。
      // 块已存在（delta 先到）时不回填：起点事实只来自 thinking_start 帧，缺帧即缺值。
      const stamp = stampOf(payload)
      message.slots.set(slot, { type: 'thinking', text: '', ...(stamp !== undefined ? { startTime: stamp } : {}) })
    }
  }

  private observeToolCallUpdate(payload: Record<string, unknown>): void {
    const toolCallId = payload['toolCallId']
    if (typeof toolCallId !== 'string' || toolCallId === '') return
    const previous = this.openTools.get(toolCallId)
    this.openTools.set(toolCallId, {
      outputTail: typeof payload['output'] === 'string' ? payload['output'] : '',
      hostKey: previous?.hostKey,
      ...(previous?.startTime !== undefined ? { startTime: previous.startTime } : {}),
    })
  }

  onRecordAppended(record: InflightRecord): void {
    const payload = record.payload as Record<string, unknown> | undefined
    switch (record.kind) {
      case MESSAGE_START_KIND:
        this.applyMessageStart(record, payload)
        return
      case 'block_end':
        this.applyBlockEnd(record, payload)
        return
      case 'message_end':
        this.applyMessageEnd(record, payload)
        return
      case 'tool_call_start':
        this.applyToolCallStart(record, payload)
        return
      case 'tool_call_end':
        this.openTools.delete(record.key)
        return
      case 'turn_complete':
        this.applyTurnComplete()
        return
      default:
        return
    }
  }

  private applyMessageStart(record: InflightRecord, payload: Record<string, unknown> | undefined): void {
    if (record.key === '') return
    this.currentKey = record.key
    const stamp = payload === undefined ? undefined : stampOf(payload)
    this.openMessages.set(record.key, { timestamp: stamp, slots: new Map() })
  }

  private applyBlockEnd(record: InflightRecord, payload: Record<string, unknown> | undefined): void {
    const message = this.openMessages.get(record.key)
    if (message === undefined || payload === undefined) return
    const slot = typeof payload['contentIndex'] === 'number' ? payload['contentIndex'] : 0
    const type = payload['type'] === 'thinking' ? 'thinking' : 'text'
    const previous = message.slots.get(slot)
    // [thinking-time-fix E5] endTime = block_end 帧的出站盖章时刻；startTime 保留先到事实
    //（thinking_start 盖章）。已有 endTime 不覆写（重复闭合以首条为准，无重复盖章面）。
    const stamp = stampOf(payload)
    const startTime = previous?.startTime
    const endTime = stamp !== undefined && previous?.endTime === undefined ? stamp : previous?.endTime
    message.slots.set(slot, {
      type,
      text: typeof payload['text'] === 'string' ? payload['text'] : '',
      ...(startTime !== undefined ? { startTime } : {}),
      ...(endTime !== undefined ? { endTime } : {}),
    })
    this.closedBlocks.add(`${record.key}:${slot}`)
  }

  private applyMessageEnd(record: InflightRecord, payload: Record<string, unknown> | undefined): void {
    if (this.currentKey === record.key) this.currentKey = undefined
    this.openMessages.delete(record.key)
    this.finalizedKeys.add(record.key)
    const entry = payload?.['entry'] as { message?: { role?: unknown; toolCallId?: unknown } } | undefined
    if (entry?.message?.role === 'toolResult' && typeof entry.message.toolCallId === 'string') {
      this.openTools.delete(entry.message.toolCallId)
    }
  }

  private applyToolCallStart(record: InflightRecord, payload: Record<string, unknown> | undefined): void {
    if (record.key === '') return
    const hostKey = payload?.['hostKey']
    // [thinking-time-fix E5] startTime = tool_call_start 帧的出站盖章时刻（快照运行中工具
    // 的唯一时间事实；结束的工具不入快照，endTime 由持久层 entry 链承载）。
    const stamp = payload === undefined ? undefined : stampOf(payload)
    this.openTools.set(record.key, {
      outputTail: '',
      hostKey: typeof hostKey === 'string' && hostKey !== '' ? hostKey : undefined,
      ...(stamp !== undefined ? { startTime: stamp } : {}),
    })
  }

  private applyTurnComplete(): void {
    this.openMessages.clear()
    this.openTools.clear()
    // [prune A2-3] 回合终态一并清两个簿记集合：openMessages 已清空后，finalizedKeys /
    // closedBlocks 没有任何读者（blockText 只对开启中消息查询），留着就是随消息数线性
    // 增长的常驻集合。
    this.closedBlocks.clear() // PRUNE2-A2-3-TURN-CLEAR
    this.finalizedKeys.clear()
    this.currentKey = undefined
  }

  reset(): void {
    this.openMessages.clear()
    this.openTools.clear()
    this.closedBlocks.clear()
    this.finalizedKeys.clear()
    this.currentKey = undefined
  }

  snapshot(): InflightSnapshot {
    const blocks: InflightSnapshot['blocks'] = []
    for (const [key, message] of this.openMessages) {
      const slots = [...message.slots.keys()].sort((a, b) => a - b)
      for (const slot of slots) {
        const block = message.slots.get(slot)!
        blocks.push({
          key,
          contentIndex: slot,
          type: block.type,
          text: block.text,
          ...(block.startTime !== undefined ? { startTime: block.startTime } : {}),
          ...(block.endTime !== undefined ? { endTime: block.endTime } : {}),
        })
      }
    }
    const tools: InflightSnapshot['tools'] = [...this.openTools.entries()].map(([toolCallId, tool]) => ({
      key: toolCallId,
      toolCallId,
      outputTail: tool.outputTail,
      ...(tool.hostKey !== undefined ? { hostKey: tool.hostKey } : {}),
      ...(tool.startTime !== undefined ? { startTime: tool.startTime } : {}),
    }))
    const openMessages = [...this.openMessages.entries()].map(([key, message]) => ({
      key,
      role: 'assistant',
      ...(message.timestamp !== undefined ? { timestamp: message.timestamp } : {}),
    }))
    return {
      state: openMessages.length > 0 || tools.length > 0 ? 'known-present' : 'known-empty',
      openMessages,
      blocks,
      tools,
    }
  }

  blockText(key: string, contentIndex: number): { type: 'text' | 'thinking'; text: string; closed: boolean } | undefined {
    const message = this.openMessages.get(key)
    if (message === undefined) return undefined
    const block = message.slots.get(contentIndex)
    if (block === undefined) return undefined
    const closed = this.closedBlocks.has(`${key}:${contentIndex}`) || this.finalizedKeys.has(key)
    return { type: block.type, text: block.text, closed }
  }
}
