// delivery-replay-verdict-fail.test.ts — [BL-F1] 重放裁决读三态行为锁（must-fix 批 A）。
//
// 缺陷形态：replayOneRecord 的裁决读（transcriptHasExactText / transcriptHasCustomDetailsId）
// 在 transcript 读失败时返回 false = miss → 补投——读失败窗内同文双投（与循环前 T6
// 锁箱要防的形态同族）。修复后裁决读三态：'delivered' / 'miss' / 'read-failed'；
// read-failed → lockTarget + 中止本轮循环（不补投），与循环前 T6 分支同一处置。
//
// 判据构造（D10 断连回排队形态——重放裁决的可达通路）：submit 受理 → onPiDisconnected
// 回排队（heldForVerdict，重放不 skip）→ reconcile('pi-restored') 尾部重放。getEntries
// 第 1 次（循环前 T6 读）成功、第 2 次（循环内裁决读）抛错——证明失败发生在裁决读点
// 而非预检门；旧口径下该形态必补投，修复后 prompt 零调用。fs 纪律：mkdtemp 自建自删
// （delivery-resync-crash-retry 同款装配套件形态）。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { markerLiteral } from '@taiji/shared'
import { createSessionDeliveryRegistry } from '../session-delivery-registry.js'
import type { SessionDeliveryDeps } from '../session-delivery-registry.js'
import { createDiskDeliveryStore } from '@zhushanwen/session-delivery'
import * as nodeFs from 'node:fs'
import type { IManagedSessionView } from '../types.js'
import type { IPiEngine } from '../../ports/pi-engine.js'

const UUID_A = 'u-aaaaaa01-0000-4000-8000-000000000001'
const BARE_A = UUID_A.slice(2)
const TEXT_A = 'replay verdict read failure probe'

/** MockPiClient：getEntries 可编程（逐次调用计数 + 注入故障）。 */
class MockPiClient {
  eventListener: ((event: unknown) => void) | undefined
  promptCalls: Array<{ text: string }> = []

  async prompt(text: string): Promise<unknown> {
    this.promptCalls.push({ text })
    return { data: {} }
  }

  async getEntries(): Promise<unknown> {
    return { data: { entries: [] } }
  }

  async getCommands(): Promise<unknown[]> {
    return []
  }

  onEvent(listener: (event: unknown) => void): () => void {
    this.eventListener = listener
    return () => {}
  }

  async clearQueue(): Promise<{ steering: string[]; followUp: string[] }> {
    return { steering: [], followUp: [] }
  }
}

function makeView(id: string): IManagedSessionView {
  return {
    id,
    cwd: '/tmp/fake-cwd',
    label: id,
    modelId: 'test-model',
    createdAt: Date.now(),
    lastActiveAt: Date.now(),
    tokenCount: 0,
    inputTokens: 0,
    bashRunToken: undefined,
  }
}

function makeHarness() {
  const dir = mkdtempSync(join(tmpdir(), 'replay-verdict-fail-'))
  const clients = new Map<string, MockPiClient>()
  const views = new Map<string, IManagedSessionView>()
  const deps: SessionDeliveryDeps = {
    getSession: (sid) => views.get(sid),
    ensureActive: async (sid) => {
      const client = clients.get(sid)
      if (!client) throw new Error(`mock client missing for ${sid}`)
      return client as unknown as IPiEngine
    },
    subscribeAgentSettled: () => () => {},
    recordWorkspace: () => {},
    getMessageBus: () => null,
    createDeliveryStore: (sid) =>
      createDiskDeliveryStore({
        fs: { existsSync: nodeFs.existsSync, mkdirSync: nodeFs.mkdirSync, readFileSync: nodeFs.readFileSync, appendFileSync: nodeFs.appendFileSync },
        dir,
        file: join(dir, `${sid}.jsonl`),
      }),
  }
  const viewOf = (sid: string): IManagedSessionView => {
    let view = views.get(sid)
    if (!view) {
      view = makeView(sid)
      views.set(sid, view)
    }
    return view
  }
  return { dir, deps, clients, viewOf }
}

describe('replayDeliveries 裁决读三态（[BL-F1]：读失败 ≠ miss，不盲补）', () => {
  const dirs: string[] = []
  afterEach(() => {
    vi.restoreAllMocks()
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  /** 断连回排队构造：submit 受理 in-flight → onPiDisconnected（heldForVerdict，重放可达）。 */
  async function disconnectedWithPendingEntry(h: ReturnType<typeof makeHarness>, registry: ReturnType<typeof createSessionDeliveryRegistry>): Promise<MockPiClient> {
    const client1 = new MockPiClient()
    h.clients.set('s1', client1)
    registry.submit('s1', { content: TEXT_A, clientUuid: UUID_A })
    await vi.waitFor(() => {
      if (!registry.entries('s1')?.active.some((e) => e.id === UUID_A && e.state === 'delivering')) {
        throw new Error('entry not in-flight yet')
      }
    }, { timeout: 2000, interval: 10 })
    registry.onPiDisconnected('s1')
    await vi.waitFor(() => {
      const e = registry.entries('s1')?.active.find((x) => x.id === UUID_A)
      if (!e || e.state !== 'queued') throw new Error('entry not requeued yet')
    }, { timeout: 2000, interval: 10 })
    return client1
  }

  it('循环前读成功 + 循环内裁决读抛错 → 不补投 + 锁箱（抑制保留，flush 不出站）', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const h = makeHarness()
    dirs.push(h.dir)
    h.viewOf('s1')
    const r1 = createSessionDeliveryRegistry(h.deps)
    const client1 = await disconnectedWithPendingEntry(h, r1)

    let getEntriesCalls = 0
    client1.getEntries = async () => {
      getEntriesCalls++
      if (getEntriesCalls === 1) return { data: { entries: [] } } // 循环前 T6 读成功（解锁态）
      throw new Error('EIO: mid-loop verdict read failure') // 循环内裁决读失败（BL-F1 判据点）
    }

    await r1.reconcile('s1', 'pi-restored')

    // 判据点确实发生在裁决读（第 2 次 getEntries 抛错），而非预检门
    expect(getEntriesCalls).toBeGreaterThanOrEqual(2)
    // 不补投：读失败 ≠ miss（旧口径按 miss 解除抑制放行出站 = prompt 收到同文 = 双投风险）。
    // prompt 只有首跳 submit 那一次。
    expect(client1.promptCalls.length).toBe(1)
    // 锁箱 + 抑制保留：条目仍在册 queued（不终态不丢承诺，等下一触发点事实驱动裁决）
    const entry = r1.entries('s1')?.active.find((e) => e.id === UUID_A)
    expect(entry?.state).toBe('queued')
  })

  it('对照组：裁决读未命中（miss）→ 解除抑制放行出站（miss 语义不变）', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const h = makeHarness()
    dirs.push(h.dir)
    h.viewOf('s1')
    const r1 = createSessionDeliveryRegistry(h.deps)
    const client1Ref = await disconnectedWithPendingEntry(h, r1)

    // transcript 可读且恒空 = 未命中 → miss → 解除抑制 + flush 驱动出站
    await r1.reconcile('s1', 'pi-restored')
    await vi.waitFor(() => {
      const e = r1.entries('s1')?.active.find((x) => x.id === UUID_A)
      if (!e || e.state !== 'delivering') throw new Error('suppression not released / not dispatched yet')
    }, { timeout: 2000, interval: 10 })
    // 重放放行的重投出站 = 同文第二次 prompt（首跳 submit 之外，双投对照面）
    expect(client1Ref.promptCalls.length).toBeGreaterThanOrEqual(2)
  })

  it('对照组：裁决读命中（已进 transcript）→ markOk 销账不补投（delivered 语义不变）', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const h = makeHarness()
    dirs.push(h.dir)
    h.viewOf('s1')
    const r1 = createSessionDeliveryRegistry(h.deps)
    const client1 = await disconnectedWithPendingEntry(h, r1)

    // transcript 含出站全文（正文 + 尾附裸标记）→ delivered → 终态记账不重投
    client1.getEntries = async () => ({
      data: { entries: [{ type: 'message', message: { role: 'user', content: [{ type: 'text', text: `${TEXT_A}\n${markerLiteral(BARE_A)}` }] } }] },
    })
    await r1.reconcile('s1', 'pi-restored')
    expect(r1.entries('s1')?.active.some((e) => e.id === UUID_A)).toBe(false)
    // prompt 只有首跳 submit 那一次（重放零补投）
    expect(client1.promptCalls.length).toBe(1)
  })
})
