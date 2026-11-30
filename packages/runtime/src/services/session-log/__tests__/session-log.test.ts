/**
 * SessionLog 单元测试（chat-log T-b1，docs/chat-log/api.md「存储」节契约）：
 *
 * - seed：文件活跃路径 entries 以 kind:'entry' 顺序写入（seq 升序），epoch=1，
 *   anchorSeq = 种子末条 seq，anchorEntryId = 快照首条消息文件侧身份（种子窗口内
 *   首个产出消息的 entry id）；空种子 anchorEntryId=null。
 * - append + cutWatermark：W = 最后一条「payload 已含权威全量体」记录的 seq
 *   （message_end / block_end / tool_call_end / entry / notice / turn_complete）；
 *   message_start / tool_call_start / bind 占位不推进 W。
 * - inflight：W 之后的在飞块（delta 累积全量体）与运行中工具尾窗按
 *   InflightSnapshot 携带；message_end / tool_call_end 闭合即清。
 * - epoch：flipEpoch(reason, seq) 翻转整体替换为单条 epoch 记录（seq 由调用方从 bus 预留
 *   号段传入——不用「末条记录 seq+1」猜，hint/transient 帧同样占号），reseed 把种子段接在
 *   epoch 记录之后；flipAndSeed 未种子化时 restore/revoke 退化为普通 seed，'runtime-restart'
 *   仍写 epoch 记录（消费方投影来自旧进程，T-f）。
 * - 降级：append 对非法记录（seq/epoch 缺失）拒绝并回 warn 计数，不中断流。
 * - Registry：ensure/get/dispose 语义；dispose 后 get 落空。
 */
import { describe, it, expect, vi } from 'vitest'
import { SessionLog, SessionLogRegistry, type LogRecord } from '../session-log.js'

/** 构造一条种子 entry（文件活跃路径形态，结构最小集）。 */
function seedEntry(id: string, role: 'user' | 'assistant', content: string): Record<string, unknown> {
  return { type: 'message', id, parentId: null, timestamp: '2026-01-01T00:00:00.000Z', message: { role, content, timestamp: 1 } }
}

/** 构造一条不产出消息的种子 entry（reducer no-op 类目：type 'custom'）。 */
function seedCustomEntry(id: string): Record<string, unknown> {
  return { type: 'custom', id, parentId: null, timestamp: '2026-01-01T00:00:00.000Z', customType: 'pending:x', data: {} }
}

/** 构造记录帧 payload 化的 LogRecord（单测直供，绕过 bus 构造）。 */
function rec(seq: number, epoch: number, kind: LogRecord['kind'], key: string, payload: Record<string, unknown>): LogRecord {
  return { seq, epoch, kind, key, payload }
}

describe('SessionLog.seed', () => {
  it('种子 entries 以 kind entry 顺序写入，epoch=1，anchorSeq=末条 seq，anchorEntryId=首个产出消息 entry id', () => {
    const log = new SessionLog('s1')
    log.seed(
      [seedCustomEntry('c0'), seedEntry('e1', 'user', 'hi'), seedEntry('e2', 'assistant', 'yo'), seedEntry('e3', 'user', 'go')],
      { anchorEntryId: 'e1', baseSeq: 0, truncated: false, loadedTurns: 2, totalTurnsEstimate: 2 },
    )
    expect(log.epoch).toBe(1)
    expect(log.recordsSnapshot.map((r) => r.seq)).toEqual([1, 2, 3, 4])
    expect(log.recordsSnapshot.every((r) => r.kind === 'entry')).toBe(true)
    expect(log.anchorSeq).toBe(4)
    expect(log.anchorEntryId).toBe('e1')
  })

  it('空种子：records 空、anchorSeq=baseSeq、anchorEntryId=null、epoch=1', () => {
    const log = new SessionLog('s2')
    log.seed([], { anchorEntryId: null, baseSeq: 0, truncated: false, loadedTurns: 0, totalTurnsEstimate: 0 })
    expect(log.recordsSnapshot).toEqual([])
    expect(log.anchorSeq).toBe(0)
    expect(log.anchorEntryId).toBeNull()
    expect(log.epoch).toBe(1)
    expect(log.seedWindowMeta).toEqual({ truncated: false, loadedTurns: 0, totalTurnsEstimate: 0 })
  })

  it('再种子（重恢复）：epoch+1 整体替换，旧纪元记录不驻留', () => {
    const log = new SessionLog('s3')
    log.seed([seedEntry('e1', 'user', 'a')], { anchorEntryId: 'e1', baseSeq: 0, truncated: false, loadedTurns: 1, totalTurnsEstimate: 1 })
    log.append(rec(2, 1, 'message_start', 'a-1', { sessionId: 's3', key: 'a-1' }))
    log.append(rec(3, 1, 'message_end', 'a-1', { sessionId: 's3', entry: { type: 'message', id: 'f1', parentId: null, timestamp: 't', message: { role: 'assistant', content: 'x' } } }))
    expect(log.recordsSnapshot.length).toBe(3)
    log.seed([seedEntry('e9', 'user', 'b')], { anchorEntryId: 'e9', baseSeq: 3, truncated: false, loadedTurns: 1, totalTurnsEstimate: 1 })
    expect(log.epoch).toBe(2)
    expect(log.recordsSnapshot.map((r) => r.seq)).toEqual([4])
    expect(log.recordsSnapshot[0]!.kind).toBe('entry')
    expect(log.anchorSeq).toBe(4)
    expect(log.anchorEntryId).toBe('e9')
  })
})

describe('SessionLog.append + cutWatermark（W 定义）', () => {
  function seededLog(): SessionLog {
    const log = new SessionLog('w1')
    log.seed(
      [seedEntry('e1', 'user', 'hi'), seedEntry('e2', 'assistant', 'yo')],
      { anchorEntryId: 'e1', baseSeq: 0, truncated: false, loadedTurns: 2, totalTurnsEstimate: 2 },
    )
    return log
  }

  it('W = 最后一条权威全量体记录的 seq；占位记录不推进 W', () => {
    const log = seededLog()
    // 种子末条（entry）即初始 W
    expect(log.cutWatermark().watermark).toBe(2)
    log.append(rec(3, 1, 'message_start', 'a-9', { sessionId: 'w1', key: 'a-9' }))
    expect(log.cutWatermark().watermark).toBe(2)
    log.append(rec(4, 1, 'tool_call_start', 'tc1', { sessionId: 'w1', key: 'tc1' }))
    expect(log.cutWatermark().watermark).toBe(2)
    log.append(rec(5, 1, 'bind', 'a-9', { sessionId: 'w1', durableKey: 'a-9', piEntryId: 'f1' }))
    expect(log.cutWatermark().watermark).toBe(2)
    log.append(rec(6, 1, 'block_end', 'a-9', { sessionId: 'w1', key: 'a-9', contentIndex: 0, type: 'text', text: 'done' }))
    expect(log.cutWatermark().watermark).toBe(6)
  })

  it('tool_call_end / notice / turn_complete 均为权威记录（推进 W）', () => {
    const log = seededLog()
    log.append(rec(3, 1, 'tool_call_end', 'tc1', { sessionId: 'w1', entry: { type: 'message', id: 'tr1', parentId: null, timestamp: 't', message: { role: 'toolResult', toolCallId: 'tc1', content: [{ type: 'text', text: 'ok' }] } } }))
    expect(log.cutWatermark().watermark).toBe(3)
    log.append(rec(4, 1, 'notice', 'n-1', { sessionId: 'w1', key: 'n-1', kind: 'stream-warn', text: 'w' }))
    expect(log.cutWatermark().watermark).toBe(4)
    log.append(rec(5, 1, 'turn_complete', 't-1', { sessionId: 'w1', key: 't-1', reason: 'stop' }))
    expect(log.cutWatermark().watermark).toBe(5)
  })

  it('cut 记录窗 = 全量驻留段（锚窗口起点起）到 WIdx；epoch/anchor 元数据随窗携带', () => {
    const log = seededLog()
    log.append(rec(3, 1, 'message_start', 'a-9', { sessionId: 'w1', key: 'a-9' }))
    log.append(rec(4, 1, 'message_end', 'a-9', { sessionId: 'w1', entry: { type: 'message', id: 'f9', parentId: null, timestamp: 't', message: { role: 'assistant', content: 'x' } } }))
    const cut = log.cutWatermark()
    expect(cut.epoch).toBe(1)
    expect(cut.watermark).toBe(4)
    expect(cut.anchorEntryId).toBe('e1')
    expect(cut.anchorSeq).toBe(2)
    expect(cut.records.map((r) => r.seq)).toEqual([1, 2, 3, 4])
    expect(cut.inflight.blocks).toEqual([])
    expect(cut.inflight.tools).toEqual([])
  })

  it('非法记录（缺 seq/epoch）append 拒绝：warn 计数 +1、日志不收、不抛错', () => {
    const log = seededLog()
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const bad = { kind: 'message_end', key: 'k', payload: {} } as unknown as LogRecord
    expect(() => log.append(bad)).not.toThrow()
    expect(warnSpy).toHaveBeenCalledTimes(1)
    expect(log.recordsSnapshot.length).toBe(2)
    expect(log.droppedCount).toBe(1)
    warnSpy.mockRestore()
  })
})

describe('SessionLog inflight（在飞块与工具尾窗）', () => {
  it('message_start 后的 delta 累积进 inflight.blocks 全量体；message_end 闭合即清', () => {
    const log = new SessionLog('f1')
    log.append(rec(1, 1, 'message_start', 'a-1', { sessionId: 'f1', key: 'a-1' }))
    log.observe({ type: 'message.thinking_start', payload: { sessionId: 'f1', contentIndex: 0 } } as never)
    log.observe({ type: 'message.thinking_delta', payload: { sessionId: 'f1', contentIndex: 0, delta: '思' } } as never)
    log.observe({ type: 'message.thinking_delta', payload: { sessionId: 'f1', contentIndex: 0, delta: '考' } } as never)
    log.observe({ type: 'message.text_delta', payload: { sessionId: 'f1', contentIndex: 1, delta: '你' } } as never)
    log.observe({ type: 'message.text_delta', payload: { sessionId: 'f1', contentIndex: 1, delta: '好' } } as never)
    const cut = log.cutWatermark()
    expect(cut.inflight.blocks).toContainEqual({ key: 'a-1', contentIndex: 0, type: 'thinking', text: '思考' })
    expect(cut.inflight.blocks).toContainEqual({ key: 'a-1', contentIndex: 1, type: 'text', text: '你好' })
    // block_end 权威体落位后覆写该块文本（闭合块仍在飞消息内，随 inflight 携带）
    log.append(rec(2, 1, 'block_end', 'a-1', { sessionId: 'f1', key: 'a-1', contentIndex: 1, type: 'text', text: '你好，世界' }))
    expect(log.cutWatermark().inflight.blocks).toContainEqual({ key: 'a-1', contentIndex: 1, type: 'text', text: '你好，世界' })
    // message_end 闭合消息：open 态清空
    log.append(rec(3, 1, 'message_end', 'a-1', { sessionId: 'f1', entry: { type: 'message', id: 'f1', parentId: null, timestamp: 't', message: { role: 'assistant', content: '你好，世界' } } }))
    const after = log.cutWatermark()
    expect(after.inflight.blocks).toEqual([])
    expect(after.watermark).toBe(3)
  })

  it('tool_call_update 尾窗进 inflight.tools；tool_call_end 闭合即清', () => {
    const log = new SessionLog('f2')
    log.append(rec(1, 1, 'tool_call_start', 'tc1', { sessionId: 'f2', key: 'tc1', hostKey: 'a-1' }))
    log.observe({ type: 'message.tool_call_update', payload: { sessionId: 'f2', toolCallId: 'tc1', output: 'tail...' } } as never)
    // hostKey 随 tool_call_start 记录携带（F-2026-11-30-4：快照 fold 要靠它把在飞工具行
    // 挂回所属 assistant）
    expect(log.cutWatermark().inflight.tools).toEqual([{ key: 'tc1', toolCallId: 'tc1', outputTail: 'tail...', hostKey: 'a-1' }])
    log.append(rec(2, 1, 'tool_call_end', 'tc1', { sessionId: 'f2', entry: { type: 'message', id: 'tr1', parentId: null, timestamp: 't', message: { role: 'toolResult', toolCallId: 'tc1', content: [] } } }))
    expect(log.cutWatermark().inflight.tools).toEqual([])
  })

  it('epoch 翻转清空全部在飞状态', () => {
    const log = new SessionLog('f3')
    log.append(rec(1, 1, 'message_start', 'a-1', { sessionId: 'f3', key: 'a-1' }))
    log.observe({ type: 'message.text_delta', payload: { sessionId: 'f3', delta: 'x' } } as never)
    log.flipEpoch('revoke', 2)
    const cut = log.cutWatermark()
    expect(cut.inflight.blocks).toEqual([])
    expect(cut.inflight.tools).toEqual([])
    expect(cut.epoch).toBe(2)
    expect(cut.records.map((r) => r.kind)).toEqual(['epoch'])
    expect(cut.anchorEntryId).toBeNull()
  })
})

describe('SessionLogRegistry', () => {
  it('ensure 惰性建并复用同一实例；dispose 摘除后 get 落空、再 ensure 重建', () => {
    const registry = new SessionLogRegistry()
    const a = registry.ensure('r1')
    expect(registry.get('r1')).toBe(a)
    registry.dispose('r1')
    expect(registry.get('r1')).toBeUndefined()
    const b = registry.ensure('r1')
    expect(b).not.toBe(a)
    expect(b.epoch).toBe(1)
  })

  it('registry.seed 落到 SessionLog（记录化种子入口）', () => {
    const registry = new SessionLogRegistry()
    registry.seed('r2', [seedEntry('e1', 'user', 'hi')], { anchorEntryId: 'e1', baseSeq: 0, truncated: false, loadedTurns: 1, totalTurnsEstimate: 1 })
    const log = registry.get('r2')
    expect(log?.recordsSnapshot.length).toBe(1)
    expect(log?.recordsSnapshot[0]?.kind).toBe('entry')
    expect(log?.epoch).toBe(1)
  })
})
