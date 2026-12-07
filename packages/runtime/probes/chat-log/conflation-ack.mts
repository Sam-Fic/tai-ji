/**
 * K1 轻量探针（acceptance.md K1 行）：ack 合并。
 *
 * 场景列：真实 message-bus 实例 + 出站队列（记录 `send` 调用的假 ws）：消费方 ack 滞后时同块
 * 3 条 delta 合并为 1 条且文本 concat 正确、记录顺序不变；ack 及时时不合并；从未 ack 的消费方
 * 扣留、首条 ack 到达即放行（引导位，ADR-0206 ③）。
 *
 * 实现（design.md 树形拆分 conflation-ack 行 / api.md「命令」节 client.ack +「协议帧」表
 * message.delta_batch 行）：
 *   - 真实 `MessageBus`（不 mock 总线）：`bus.publish` 发记录帧与逐条 delta 帧，出站合并层
 *     （DeltaBatchCoalescer）按 ack 事实决定「逐批发」还是「扣留 concat」；
 *   - 假 ws 只记 `send` 调用（wire JSON 逐条落 `sent`）——判定只读对外可观察事实（出了几条帧、
 *     帧类型、deltas 段内容），不读合并器内部状态；
 *   - ack 经 `bus.acknowledge(sessionId, watermark)` 进入（生产路径 = transport handler 的
 *     `client.ack` 路由到同一原语）。
 *
 * 拍界只靠微任务排空（同拍合并的 flush 时机），不引入任何定时器 / 延迟窗口。
 *
 * 命令：cd packages/runtime && node --import tsx probes/chat-log/conflation-ack.mts
 * 预期：exit:0;contains:CONFLATION_OK
 */
import { MessageBus } from '../../src/services/message-bus/message-bus'
import type { BusClient } from '../../src/services/message-bus/types'
import type { ServerMessage } from '@taiji/shared'

const SID = 'probe-k1'

function fail(message: string): never {
  console.log(`FAIL: ${message}`)
  process.exit(1)
}

function assertEqual<T>(actual: T, expected: T, label: string): void {
  if (actual !== expected) fail(`${label}: expected ${String(expected)}, got ${String(actual)}`)
}

/** 记录 send 调用的假 ws（BusClient 最小契约：readyState + send）。 */
class RecordingClient implements BusClient {
  readonly sent: string[] = []
  constructor(readonly readyState = 1) {}
  send(data: string): void {
    this.sent.push(data)
  }
  frames(): ServerMessage[] {
    return this.sent.map((raw) => JSON.parse(raw) as ServerMessage)
  }
  types(): string[] {
    return this.frames().map((f) => f.type)
  }
}

/** 微任务排空 = 同拍合并的拍界（同步段结束即 flush；不用 timer）。 */
const tick = async (): Promise<void> => { await Promise.resolve() }

/** 发一条逐条 text delta（解释器形态：payload 带 key / contentIndex / from / delta）。 */
function textDelta(key: string, contentIndex: number, from: number, text: string): ServerMessage {
  return {
    type: 'message.text_delta',
    payload: { sessionId: SID, key, contentIndex, from, delta: text },
  } as unknown as ServerMessage
}

/** 取出发过的 delta_batch 帧的 deltas 段（wire 形状）。 */
function batchDeltas(frames: readonly ServerMessage[]): Array<{ key: string; contentIndex: number; type: string; from: number; text: string }> {
  const out: Array<{ key: string; contentIndex: number; type: string; from: number; text: string }> = []
  for (const frame of frames) {
    if (frame.type !== 'message.delta_batch') continue
    for (const d of (frame.payload as { deltas?: unknown[] }).deltas ?? []) {
      out.push(d as { key: string; contentIndex: number; type: string; from: number; text: string })
    }
  }
  return out
}

// ── ⓪ 引导位：从未 ack 的消费方扣留，首条 ack 到达即放行（ADR-0206 ③）─────────

async function neverAckedCase(): Promise<void> {
  const bus = new MessageBus(16)
  const ws = new RecordingClient()
  bus.subscribe(SID, ws)
  bus.publish(SID, {
    type: 'message.message_start',
    payload: { sessionId: SID, key: 'a-k1', role: 'assistant' },
  } as unknown as ServerMessage)
  // 该连接从未发过 client.ack：无证据表明它在跟 → 按滞后处理，批扣留。
  bus.publish(SID, textDelta('a-k1', 0, 0, 'never-acked'))
  await tick()
  assertEqual(ws.types().join(','), 'message.message_start', 'never-acked: 首条批被扣留（仅记录帧出站）')
  assertEqual(batchDeltas(ws.frames()).length, 0, 'never-acked: 零 delta 出站')

  // 首条 ack 追平扣留起点（记录位置 1）→ 放行扣留批。
  bus.acknowledge(SID, 1, ws)
  assertEqual(ws.types().join(','), 'message.message_start,message.delta_batch', 'never-acked: 首条 ack 后放行一帧')
  const deltas = batchDeltas(ws.frames())
  assertEqual(deltas.length, 1, 'never-acked: 放行批携带 1 条 delta')
  assertEqual(deltas[0]!.text, 'never-acked', 'never-acked: 放行文本不变')
  bus.clearSession(SID)
  console.log('[k1] never-acked: first ack releases the bootstrap-held batch')
}

// ── ① ack 滞后：同块 3 批 concat 成 1 条，记录顺序不变 ───────────────────────

async function laggingCase(): Promise<void> {
  const bus = new MessageBus(16)
  const ws = new RecordingClient()
  bus.subscribe(SID, ws)
  bus.publish(SID, {
    type: 'message.message_start',
    payload: { sessionId: SID, key: 'a-k1', role: 'assistant' },
  } as unknown as ServerMessage)
  // 建立已回报水位 0，并用一条 warmup 批把「上一条批位置」推进到记录位置 1。
  bus.acknowledge(SID, 0)
  bus.publish(SID, textDelta('warm', 0, 0, 'warmup'))
  await tick()
  const baseline = ws.types().length

  // 三个拍各一条同块 delta（消费方始终不回新水位）
  bus.publish(SID, textDelta('a-k1', 0, 0, 'he'))
  await tick()
  bus.publish(SID, textDelta('a-k1', 0, 2, 'llo'))
  await tick()
  bus.publish(SID, textDelta('a-k1', 0, 5, '!'))
  await tick()
  assertEqual(ws.types().length, baseline, 'lagging: 三批全部扣留（零 delta 出站）')

  // 消费方追平记录位置 → 放行一条
  bus.acknowledge(SID, 1)
  assertEqual(ws.types().length, baseline + 1, 'lagging: ack 后只放行一条 delta_batch')
  assertEqual(ws.types()[baseline], 'message.delta_batch', 'lagging: 放行帧类型')
  const deltas = batchDeltas(ws.frames()).filter((d) => d.key === 'a-k1')
  assertEqual(deltas.length, 3, 'lagging: 3 批合成 1 帧，帧内 3 条 delta 逐条保留')
  assertEqual(deltas.map((d) => d.text).join(''), 'hello!', 'lagging: 文本顺序拼接相等')
  assertEqual(deltas.map((d) => d.from).join(','), '0,2,5', 'lagging: 各条 from 保持各自块内偏移')
  assertEqual(deltas[0]!.key, 'a-k1', 'lagging: key 不变')
  assertEqual(deltas[0]!.contentIndex, 0, 'lagging: contentIndex 不变')
  assertEqual(deltas[0]!.type, 'text', 'lagging: blockKind 不变')

  // 记录顺序不变：记录帧仍在 delta 批之前，且中间没有任何其他帧插入
  assertEqual(ws.types().join(','), 'message.message_start,message.delta_batch,message.delta_batch', 'lagging: 记录序不变')
  // 合并帧的落地结果与逐批到达相等：三条 delta 的 (from, text) 首尾相接覆盖同一段块内容
  const wire = JSON.parse(ws.sent[baseline]!) as { payload: { deltas: Array<{ from: number; text: string }> } }
  const list = wire.payload.deltas
  assertEqual(list.length, 3, 'lagging: wire 帧携带 3 条 delta')
  assertEqual(list[0]!.from + list[0]!.text.length, list[1]!.from, 'lagging: 第 1 条末端 = 第 2 条起点')
  assertEqual(list[1]!.from + list[1]!.text.length, list[2]!.from, 'lagging: 第 2 条末端 = 第 3 条起点')
  assertEqual(list[2]!.from + list[2]!.text.length, 6, 'lagging: 末条末端 = 各批长度之和')
  bus.clearSession(SID)
  console.log('[k1] lagging: 3 batches → 1 frame (3 deltas, text="hello!", from=0,2,5); record order unchanged')
}

// ── ② ack 及时：逐批发送，不合块 ────────────────────────────────────────────

async function timelyCase(): Promise<void> {
  const bus = new MessageBus(16)
  const ws = new RecordingClient()
  bus.subscribe(SID, ws)
  bus.publish(SID, {
    type: 'message.message_start',
    payload: { sessionId: SID, key: 'a-k1', role: 'assistant' },
  } as unknown as ServerMessage)
  // 消费方即时追平 → 无积压
  bus.acknowledge(SID, 1)

  bus.publish(SID, textDelta('a-k1', 0, 0, 'he'))
  await tick()
  bus.publish(SID, textDelta('a-k1', 0, 2, 'llo'))
  await tick()
  bus.publish(SID, textDelta('a-k1', 0, 5, '!'))
  await tick()

  assertEqual(ws.types().length, 4, 'timely: 记录帧 + 3 条批帧（不合块）')
  const deltas = batchDeltas(ws.frames())
  assertEqual(deltas.length, 3, 'timely: 3 批各成一条 delta')
  assertEqual(deltas.map((d) => d.text).join(''), 'hello!', 'timely: 逐批文本相等')
  assertEqual(deltas.map((d) => d.from).join(','), '0,2,5', 'timely: 逐批 from 保持各自偏移')
  assertEqual(ws.types().join(','), 'message.message_start,message.delta_batch,message.delta_batch,message.delta_batch', 'timely: 记录序不变')
  bus.clearSession(SID)
  console.log('[k1] timely: 3 batches → 3 frames (deltas=3, texts he/llo/!); record order unchanged')
}

// ── ③ 扣留期间记录帧照常出站：合并不延迟记录 ────────────────────────────────

async function recordNotDelayedCase(): Promise<void> {
  const bus = new MessageBus(16)
  const ws = new RecordingClient()
  bus.subscribe(SID, ws)
  // 先建立已回报水位 0，并用 warmup 批把「上一条批位置」推进到记录位置 1。
  bus.acknowledge(SID, 0)
  bus.publish(SID, {
    type: 'message.message_start',
    payload: { sessionId: SID, key: 'a-k1', role: 'assistant' },
  } as unknown as ServerMessage)
  bus.publish(SID, textDelta('warm', 0, 0, 'warmup'))
  await tick()
  const baseline = ws.types().length
  bus.publish(SID, textDelta('a-k1', 0, 0, 'he'))
  await tick()
  // 扣留期间发布块闭合记录：即时出站（不参与合并、不被 delta 扣留拖住）
  bus.publish(SID, {
    type: 'message.block_end',
    payload: { sessionId: SID, key: 'a-k1', contentIndex: 0, type: 'text', text: 'hello!' },
  } as unknown as ServerMessage)
  assertEqual(ws.types().length, baseline + 1, 'record-not-delayed: 记录帧即时出站')
  assertEqual(ws.types()[baseline], 'message.block_end', 'record-not-delayed: 末帧是块闭合记录')
  // ack 到达后，已闭合块的迟到 delta 被权威体回收，不再补发重复帧。
  bus.acknowledge(SID, 2)
  assertEqual(ws.types().length, baseline + 1, 'record-not-delayed: 闭合块不补发迟到 delta')
  assertEqual(ws.types()[baseline], 'message.block_end', 'record-not-delayed: 末帧仍是块闭合记录')
  assertEqual(batchDeltas(ws.frames()).filter((d) => d.key === 'a-k1').length, 0, 'record-not-delayed: 迟到 delta 已被权威体回收')
  bus.clearSession(SID)
  console.log('[k1] record-not-delayed: records go out on time; authoritative close reclaims late delta')
}

async function main(): Promise<void> {
  await neverAckedCase()
  await laggingCase()
  await timelyCase()
  await recordNotDelayedCase()
  console.log('CONFLATION_OK')
  process.exit(0)
}

void main()
