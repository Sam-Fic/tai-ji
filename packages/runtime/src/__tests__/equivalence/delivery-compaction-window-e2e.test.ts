/**
 * 压缩窗口投递 equivalence e2e（投递所有权内核 V1 的机器化形态，A1 的 L3 形态；u5a 起
 * 承载 v3 受理即出站下的 compaction 持有行为——统一消息投递重构设计「compaction 持有
 * 保留」的唯一提交侧等待状态验收）——
 * 设计 §3.1 失败故事 A 原景重写 / §4 V1「压缩中发送按序必达」/ P-e2e 探针。
 *
 * 形态与 send-queue-e2e.test.ts（S1）/ completion-backflow-e2e.test.ts（S2）同款：spawn 真实
 * pi rpc 子进程（目标 session），驱动器接上 **真实** SessionDeliveryRegistry（真 delivery 内核，
 * v3 on-accept 装配），仅 SessionService 由驱动器以最小内存态 view + 事件泵替换。压缩窗口由
 * runtime 权威派生视图（`view.isCompacting`，生产路径 = session.compaction_start 置位）构造——
 * 被测语义是「唯一保留的提交侧等待状态（pi 硬拒绝一切 prompt，agent-session.js:1498-1500）
 * 期间持有 → 压缩结束按 FIFO 逐条投递」，与压缩算法本身无关（压缩由 pi 执行）。
 *
 * 断言链（事件同步，禁固定 sleep；busy 前提结构化断言）：
 * 压缩中（isCompacting=true）经 registry.submit 提交两条（= delivery.submit 真实入口）→
 * 两条回执 lane='queued' 且在途登记表两条 queued 在册（受理登记，A8 功能等价）且内核
 * depth()===2（**压缩中零投递**：pi get_state.pendingMessageCount ===0 且 transcript 无
 * 这两条文本——防「抢跑投递」假通过）→ 压缩结束（isCompacting=false + agent_settled 边沿
 * 事件泵唤醒 waitDeliverable）→ 按 FIFO 逐条出站 → get_entries 断言两条 user entry
 * 在树且**顺序与提交序一致、各恰好一次**、各带自己的出站裸标记（D2 标记确认）→ 内核条目
 * 双终态 delivered（送达回执 message_end(user) 标记命中，D2 第二阶段）。
 *
 * 出站路径事实（两条都在压缩结束后出站，第二条的落点由 pi 当时状态决定，两条路径都合法）：
 * - pi 仍在 turn 1（faux TPS 节流制造流式窗口）→ prompt 带 steer 入 pi 队列 → turn 边界
 *   注入（v3 受理即出站的同一分支）；
 * - pi 已 idle → 直投开新 turn。
 * 断言只锚终态（顺序 / 唯一性 / 标记 / delivered），不锚中间路径——投递路径是 pi 状态函数。
 *
 * 环境约定照抄 equivalence 族（pi-fixture.ts）。faux LLM 层（L2.5）：被测语义是
 * 「压缩窗口的持有与释放按序投递」，非模型智能；门控 = 集成测试门控
 * TAIJI_TEST_INTEGRATION（本地默认跳过，CI 与按改动范围触发时真跑；SSOT =
 * test-guard/integration-gate.ts）。
 *
 * 运行：TAIJI_TEST_INTEGRATION=1 pnpm --filter @taiji/runtime exec vitest run src/__tests__/equivalence/delivery-compaction-window-e2e.test.ts（不设 env 时本地默认跳过）
 * 登记：docs/testing/e2e-map.json E2E-EQUIV-01（equivalence 目录族凭证无关子集）+ E2E-INTEG-06（本文件集成门控组，R2 按改动范围触发）；文件级集成组成员登记在 packages/runtime/vitest.config.ts 的 INTEGRATION_TESTS
 */

import type { SyncOutboxStorage } from '../../services/session/outbox-store.js'
import { createEmptyOutboxState, type OutboxState } from '@zhushanwen/session-delivery'


/** 有状态内存 outbox store 替身（SessionDeliveryDeps 必需项；save 后 load 回读同态）。 */
function memOutboxStore(): SyncOutboxStorage {
  const states = new Map<string, OutboxState>()
  return {
    load: (sid) => states.get(sid) ?? createEmptyOutboxState(),
    save: (sid, state) => {
      states.set(sid, state)
    },
  }
}

import { describe, it, expect } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSessionDeliveryRegistry } from '../../services/session/session-delivery-registry.js'
import { applySessionOccupancyTransition } from '../../services/session/event-interpreter.js'
import type { IManagedSessionView } from '../../services/session/types.js'
import { spawnPiFixture, type PiFixture } from './pi-fixture.js'
import { INTEGRATION_TESTS_ENABLED, INTEGRATION_TESTS_SKIP_REASON } from '../../../../../test-guard/integration-gate.ts'

/** 单步等待上限（任务护栏：每步最多 120s，真实进程轮次余量——与 send-queue-e2e 同口径） */
const STEP_TIMEOUT_MS = 120_000
/** 两条消息的唯一标记（user message 注入断言锚点；裸标记 = clientUuid 去 'u-' 前缀） */
const MARK_A = 'COMPACT-WINDOW-A:'
const MARK_B = 'COMPACT-WINDOW-B:'
// clientUuid 必须是真 uuid 形态：投递身份判据 DELIVERY_MARKER_ID_RE（registry，SSOT =
// shared MSG_ID_TAG_RE 派生）只认 uuid 段 + m-<base36>-<seq> 双形态——非 uuid 字面量的
// 出站标记被 extractMarkerIds 判 0，message_end 回执命中通道失明，条目永挂 in-flight
//（断言第 7 步 tombstone 恒空）。
/** turn 1 的 faux 节流（tokens/s）：计数序列 ≈ 25 tokens → 25/18 ≈ 1.4s 流式窗口，覆盖
 *  flush 两次出站的间隔（第二条出站时 pi 大概率仍在 turn 1 → 走 D6 steer 重试分支；
 *  断言只锚终态，窗口时长不参与断言） */
const FAUX_TPS = '18'
/** turn 1 的 faux 回复文本（计数序列——断言只锚 user entry 与标记，回复内容不参与） */
const LONG_TASK_TEXT = Array.from({ length: 36 }, (_, i) => String(i + 1)).join('\n')
/** turn 2 的 faux 回复（定局标记，run 尾部边沿锚点） */
const ACK_TEXT = 'COMPACT-WINDOW-ACK'

/** 驱动器内存态 view（runtime 侧状态标志的宿主：holdReason/lane 判定与内核 gate 读它） */
function makeView(id: string, cwd: string, label: string): IManagedSessionView {
  return {
    id,
    cwd,
    label,
    modelId: 'xiaomi-token-plan-cn/mimo-v2.5-pro',
    createdAt: Date.now(),
    lastActiveAt: Date.now(),
    tokenCount: 0,
    inputTokens: 0,
    // 压缩窗口前提：runtime 权威 occupancy 派生视图的压缩标志（生产 = compaction_start 置位）
    occupancy: { turn: 'idle', compacting: true, bash: false, handingOff: false },
    bashRunToken: undefined,
    sessionFilePath: undefined,
  }
}

/** pi message content 双形态（string / blocks 数组 [{type:'text',text}]）→ 纯文本 */
function contentToText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((b) =>
        typeof b === 'object' && b !== null && typeof (b as { text?: unknown }).text === 'string'
          ? (b as { text: string }).text
          : '',
      )
      .join('')
  }
  return ''
}

/** 轮询等待（事件/状态谓词；超时以最后一次快照报错——禁固定 sleep） */
async function waitUntil(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs: number,
  describeState: () => Promise<string> | string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await predicate()) return
    if (Date.now() > deadline) {
      throw new Error(`waitUntil timeout (${timeoutMs}ms)：${await describeState()}`)
    }
    await new Promise((r) => setTimeout(r, 100))
  }
}

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(`delivery compaction window e2e faux pi${INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : ''}`, () => {
  it('V1 压缩中提交两条 → 压缩窗口零投递 → 压缩结束按序逐条到达（标记确认 + delivered）', { timeout: 150_000 }, async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'cw-delivery-'))
    let targetFx: PiFixture | undefined
    let pump: ReturnType<typeof setInterval> | undefined
    let registry: ReturnType<typeof createSessionDeliveryRegistry> | undefined
    try {
      // ── 1. 真实 pi rpc 子进程（目标 session，fixture 不负责建目录）──
      process.env.TAIJI_FAUX_TPS = FAUX_TPS
      const targetDir = join(dataRoot, 'target')
      mkdirSync(targetDir, { recursive: true })
      targetFx = await spawnPiFixture({
        sessionDir: targetDir,
        fauxResponses: [{ text: LONG_TASK_TEXT }, { text: ACK_TEXT }],
      })

      const state = await targetFx.sendCommand('get_state')
      const targetSessionId = (state.data as { sessionId?: string }).sessionId
      expect(targetSessionId, '目标 pi get_state 应返回 sessionId').toBeTruthy()

      // ── 2. 驱动器组装最小 runtime 组合（真 registry + 真内核）──
      const view = makeView(targetSessionId!, targetFx.sessionDir, 'cw-target')

      // 事件泵：pi 事件流 → ①settled 边沿（内核 flush 触发点）②client.onEvent 订阅者
      // （送达回执 message_end(user) 的转发侧——pi-fixture 是拉取式，故轮询转发）。
      // 50ms 轮询与 fixture waitForEvent 的 EVENT_POLL_INTERVAL_MS 同构（事件边沿驱动）。
      const settledCbs: Array<(sid: string) => void> = []
      const clientEventSubs = new Set<(event: unknown) => void>()
      let lastSeenEventIdx = 0
      pump = setInterval(() => {
        const all = targetFx!.collectEvents()
        for (; lastSeenEventIdx < all.length; lastSeenEventIdx++) {
          const ev = all[lastSeenEventIdx]!
          for (const cb of [...clientEventSubs]) cb(ev)
          if (ev.type === 'agent_settled') {
            applySessionOccupancyTransition(view, null, 'idle')
            for (const cb of [...settledCbs]) cb(targetSessionId!)
          }
        }
      }, 50)

      // 适配器单例：生产 ensureActive 返回池内缓存句柄（同实例）——测试同样必须复用同一对象，
      // 否则每次返回新字面量会被 watchClient 判为「pi handle changed（respawned）」→ 触发
      // 无关的 pi-restored 对账（掩盖被测语义，日志噪音）。
      let clientAdapter: unknown
      registry = createSessionDeliveryRegistry({
        getSession: (sid) => (sid === targetSessionId ? view : undefined),
        ensureActive: async (sid: string) => {
          if (sid !== targetSessionId) throw new Error(`unexpected ensureActive target: ${sid}`)
          clientAdapter ??= {
            prompt: async (content: string, _sessionId?: string, streamingBehavior?: 'steer' | 'followUp') => {
              // 压缩持有由 pi 侧拒绝驱动（TOCTOU，现行契约）：真实 pi 在压缩中硬拒绝 prompt，
              // 本用例的压缩窗口由 view.occupancy.compacting 构造（faux pi 本身不压缩），
              // 故由此处按同一拒绝文案复现 pi 的硬拒绝——不然后台出站会穿透压缩窗口。
              if (view.occupancy?.compacting === true) {
                throw new Error('Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.')
              }
              const resp = await targetFx!.sendCommand('prompt', {
                message: content,
                ...(streamingBehavior ? { streamingBehavior } : {}),
              }, STEP_TIMEOUT_MS)
              expect(resp.success, `目标 pi prompt 应受理成功：${JSON.stringify(resp)}`).toBe(true)
            },
            // 事件流（watchClient）：message_end(user) → 内核 confirmDelivered（D2 第二阶段）；
            // compaction_end → 持有释放条件（本用例的压缩窗口由 driver 直接结束，不依赖 pi 事件）
            onEvent: (cb: (event: unknown) => void) => {
              clientEventSubs.add(cb)
              return () => { clientEventSubs.delete(cb) }
            },
          }
          return clientAdapter as never
        },
        subscribeAgentSettled: (cb) => {
          settledCbs.push(cb)
          return () => {}
        },
        recordWorkspace: () => {},
        getMessageBus: () => null,
        outboxStore: memOutboxStore(),
      })

      // ── 3. 压缩中提交两条（= delivery.submit 真实入口；renderer 统一提交语义）──
      const replyA = registry.submit(targetSessionId!, { content: `${MARK_A} 第一条` })
      const replyB = registry.submit(targetSessionId!, { content: `${MARK_B} 第二条` })
      // 消息域收敛：条目身份 = runtime 签发 messageId（入参 clientUuid 已退役）
      const idA = replyA.messageId
      const idB = replyB.messageId

      // 压缩窗口 = 不可投 → lane queued（唯一判定源读 runtime 权威派生视图）；受理态 =
      // outbox pending（消息域收敛口径）
      expect(replyA, `压缩中提交应落 queued 投递路径：${JSON.stringify(replyA)}`).toMatchObject({ lane: 'queued', state: 'pending' })
      expect(replyB, `压缩中提交应落 queued 投递路径：${JSON.stringify(replyB)}`).toMatchObject({ lane: 'queued', state: 'pending' })
      const handle = registry.getOrCreateDelivery(targetSessionId!)
      expect(handle.depth(), '压缩中两条应全部持有在内核队列（depth = queued 计数）').toBe(2)
      // 在途登记表（A8 功能等价·受理登记）：压缩中提交的两条以 queued 态在册（GUI 状态帧
      // 的状态源——v3 在途登记表功能等价替换 v2 队列状态）
      const activeIds = handle.entriesFull().active.filter((e) => e.attempted !== true).map((e) => e.id)
      expect(activeIds, `压缩中两条应以 queued 态在途在册：${JSON.stringify(handle.entriesFull().active)}`).toEqual(
        expect.arrayContaining([idA, idB]),
      )

      // ── 4. 压缩窗口零投递结构化断言（防「抢跑投递」假通过）──
      const midState = await targetFx.sendCommand('get_state')
      const mid = midState.data as { isStreaming?: boolean; pendingMessageCount?: number }
      expect(
        mid.pendingMessageCount ?? 0,
        `压缩中不得向 pi 出站（pi 槽位应空），实际：${JSON.stringify(mid)}`,
      ).toBe(0)
      const entriesBefore = await targetFx.sendCommand('get_entries', {}, STEP_TIMEOUT_MS)
      const textsBefore = ((entriesBefore.data as { entries?: Array<{ type?: string; message?: { role?: string; content?: unknown } }> }).entries ?? [])
        .filter((e) => e.type === 'message' && e.message?.role === 'user')
        .map((e) => contentToText(e.message?.content))
      expect(
        textsBefore.some((t) => t.includes(MARK_A) || t.includes(MARK_B)),
        `压缩中两条消息不得进 transcript，实际 user entries：${JSON.stringify(textsBefore)}`,
      ).toBe(false)

      // ── 5. 压缩结束：置位释放 + settled 边沿（内核 flush 触发点，见 kernel ensureSettledSub）──
      // 'compacting-end' 行 = 生产路径的复位原语（event-interpreter flags: isCompacting=false，
      // 与 compacting_end 事件处理同点），不直写只读字段。
      applySessionOccupancyTransition(view, null, 'compacting-end')
      applySessionOccupancyTransition(view, null, 'idle')
      for (const cb of [...settledCbs]) cb(targetSessionId!)
      await registry.reconcile(targetSessionId!, 'compaction-end')

      // ── 6. 按序必达：两条 user entry 各恰好一次、顺序与提交序一致、各带裸标记 ──
      const readUserTexts = async (): Promise<string[]> => {
        const resp = await targetFx!.sendCommand('get_entries', {}, STEP_TIMEOUT_MS)
        return ((resp.data as { entries?: Array<{ type?: string; message?: { role?: string; content?: unknown } }> }).entries ?? [])
          .filter((e) => e.type === 'message' && e.message?.role === 'user')
          .map((e) => contentToText(e.message?.content))
      }
      await waitUntil(
        async () => {
          const texts = await readUserTexts()
          return texts.some((t) => t.includes(MARK_A)) && texts.some((t) => t.includes(MARK_B))
        },
        STEP_TIMEOUT_MS,
        async () => `transcript user entries = ${JSON.stringify(await readUserTexts())}／内核 depth=${handle.depth()}`,
      )

      const texts = await readUserTexts()
      const idxA = texts.findIndex((t) => t.includes(MARK_A))
      const idxB = texts.findIndex((t) => t.includes(MARK_B))
      expect(idxA, `第一条应在 transcript 中：${JSON.stringify(texts)}`).toBeGreaterThanOrEqual(0)
      expect(idxB, `第二条应在 transcript 中：${JSON.stringify(texts)}`).toBeGreaterThan(idxA)
      expect(
        texts.filter((t) => t.includes(MARK_A)).length,
        `第一条应恰好到达一次（无重复）：${JSON.stringify(texts)}`,
      ).toBe(1)
      expect(
        texts.filter((t) => t.includes(MARK_B)).length,
        `第二条应恰好到达一次（无重复）：${JSON.stringify(texts)}`,
      ).toBe(1)
      // 标记确认（D2）：两条出站文本各带自己的裸标记（逐消息身份，非计数/文本匹配）
      expect(texts[idxA], '第一条应带自己的出站裸标记').toContain(`<!--taiji:msg:${idA}-->`)
      expect(texts[idxB], '第二条应带自己的出站裸标记').toContain(`<!--taiji:msg:${idB}-->`)

      // ── 7. 内核条目终态 delivered（送达回执 message_end(user) 标记命中，D2 第二阶段）──
      await waitUntil(
        () => {
          const full = handle.entriesFull()
          return [idA, idB].every((id) => !full.active.some((e) => e.id === id))
        },
        STEP_TIMEOUT_MS,
        () => `内核条目未离场：${JSON.stringify(handle.entriesFull().active)}`,
      )
      const full = handle.entriesFull()
      expect(full.active, '两条送达后不留活跃条目').toHaveLength(0)
      expect(handle.depth(), '投递完成后内核队列清空').toBe(0)
    } finally {
      if (pump !== undefined) clearInterval(pump)
      registry?.disposeAll()
      await targetFx?.dispose().catch(() => {})
      delete process.env.TAIJI_FAUX_TPS
      rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})
