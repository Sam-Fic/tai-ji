/**
 * mock-ws 单测 —— createMockPlatform（in-memory KVStorage + WebSocketLike 桩：
 * 200ms connecting→connected、ping 回灌 pong、close→CLOSED）。fake timers 驱动延迟。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { WS_READY_STATE } from '../../../platform/port'
import { createMockPlatform } from '../mock-ws'

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

describe('createMockPlatform', () => {
  it('storage：get 不存在返 null，set/remove 闭环', async () => {
    const { storage } = createMockPlatform()
    expect(await storage.get('k')).toBeNull()
    await storage.set('k', 'v')
    expect(await storage.get('k')).toBe('v')
    await storage.remove('k')
    expect(await storage.get('k')).toBeNull()
  })

  it('storage 播种：seedStorage 注入后 create 时读一次；未注入回落纯内存', async () => {
    // DOM Storage 结构子集（key 遍历 + getItem）；getItem 返 null 播种为 ''（读路径保真语义）
    const seedStorage = {
      length: 2,
      key(index: number) {
        return ['seeded.key', 'empty.key'][index] ?? null
      },
      getItem(key: string) {
        return key === 'seeded.key' ? '{"fonts":[]}' : null
      },
    }
    const seeded = createMockPlatform(seedStorage)
    expect(await seeded.storage.get('seeded.key')).toBe('{"fonts":[]}')
    expect(await seeded.storage.get('empty.key')).toBe('')
    // 播种只读不写：set 不回写播种源，仍是内存态
    await seeded.storage.set('seeded.key', 'updated')
    expect(await seeded.storage.get('seeded.key')).toBe('updated')

    const plain = createMockPlatform()
    expect(await plain.storage.get('seeded.key')).toBeNull()
  })

  it('webSocket 桩：CONNECTING → 200ms OPEN → onopen；ping 回灌 pong；close → CLOSED', () => {
    const { webSocket } = createMockPlatform()
    const ws = webSocket.create('ws://mock')
    expect(ws.readyState).toBe(WS_READY_STATE.CONNECTING)
    let opened = false
    let closed = false
    const received: string[] = []
    ws.onopen = () => {
      opened = true
    }
    ws.onclose = () => {
      closed = true
    }
    ws.onmessage = (ev: { data: unknown }): void => { received.push(String(ev.data)) }
    vi.advanceTimersByTime(200)
    expect(opened).toBe(true)
    expect(ws.readyState).toBe(WS_READY_STATE.OPEN)
    ws.send(JSON.stringify({ type: 'ping', payload: {} }))
    vi.advanceTimersByTime(10)
    expect(received.map((d) => (JSON.parse(d) as { type: string }).type)).toEqual(['pong'])
    // 非 JSON / 非 ping 非订阅消息静默忽略
    ws.send('not-json')
    ws.send(JSON.stringify({ type: 'message.send', payload: {} }))
    vi.advanceTimersByTime(100)
    expect(received).toHaveLength(1)
    ws.close()
    expect(closed).toBe(true)
    expect(ws.readyState).toBe(WS_READY_STATE.CLOSED)
  })

  it('webSocket 桩：session.subscribe 回空快照 reply（id 回声；E7 门控放行条件）', async () => {
    const { webSocket } = createMockPlatform()
    const ws = webSocket.create('ws://mock')
    const received: Array<Record<string, unknown>> = []
    ws.onopen = () => {}
    ws.onmessage = (ev: { data: unknown }): void => { received.push(JSON.parse(String(ev.data)) as Record<string, unknown>) }
    vi.advanceTimersByTime(200)
    // 两次订阅各自回包（不同会话先后订阅）；回包经 queueMicrotask 投递（ADR-0190 帧禁，
    // 产品 src 不新增定时器），微任务在 await 让出后 flush，不进 fake-timer 队列
    ws.send(JSON.stringify({ id: 'req-1', type: 'session.subscribe', payload: { sessionId: 's1' } }))
    await Promise.resolve()
    ws.send(JSON.stringify({ id: 'req-2', type: 'session.subscribe', payload: { sessionId: 's2', includeSnapshot: false } }))
    await Promise.resolve()
    expect(received).toHaveLength(2)
    expect(received[0]).toMatchObject({ id: 'req-1', type: 'session.subscribe' })
    expect(received[1]).toMatchObject({ id: 'req-2', type: 'session.subscribe' })
    for (const reply of received) {
      const payload = reply.payload as Record<string, unknown>
      expect(payload).toMatchObject({ lastSeq: 0, watermark: 0, snapshot: [], stateSnapshot: [], entries: [], pending: [], notices: [], fileChanges: [] })
      expect(payload.inflight).toMatchObject({ state: 'known-empty' })
    }
    ws.close()
  })
})
