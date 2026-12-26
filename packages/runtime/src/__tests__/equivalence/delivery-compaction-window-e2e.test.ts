/** @real-impl src/__tests__/equivalence/pi-fixture.ts, src/services/session/event-interpreter.ts, src/services/session/outbox-store.ts, src/services/session/session-delivery-registry.ts, src/services/session/types.ts */
/**
 * 压缩窗口投递 equivalence e2e（投递所有权内核 V1 的机器化形态；v3「压缩中发送按序必达」
 * 的端到端验收）——
 * 设计 §4 V1「压缩中发送按序必达」/ P-e2e 探针。
 *
 * 形态与 send-queue-e2e.test.ts（S1）/ completion-backflow-e2e.test.ts（S2）同款：spawn 真实
 * pi rpc 子进程（目标 session），驱动器接上 **真实** SessionDeliveryRegistry（真 delivery 内核，
 * outbox 主链装配），仅 SessionService 由驱动器以最小内存态 view + 事件泵替换。
 *
 * 压缩窗口的持有语义（message-domain 重构后的现行契约，单测锁见
 * session-delivery-registry.test.ts「mock 不拒时受理即出站照投」）：提交侧持有的唯一判定源
 * = **pi 硬拒绝一切 prompt**（agent-session busy 分型，文案 SSOT = PI_REJECTION_COMPACTING）；
 * runtime view 的 occupancy.compacting 只承载 lane 判定（queued）/ isIdle / 启动校验延迟，
 * 不是持有门。故本文件在 driver 的 client 适配层（prompt 出站口）同型化 pi 的硬拒绝——
 * 窗口开启期间 prompt 抛 busy-compacting（与 registry 单测 promptErrors 同款），窗口关闭后
 * 放行真 fixture：registry deferred 留守 → compaction_end 边沿重驱 → FIFO 逐条进真 pi
 * transcript 的全链（内核 + outbox + 标记 + message_end 回执）都是真实路径。压缩窗口由
 * 「拒绝源 + view 标志」同一位事实的两面构造（生产中两者都是 pi 压缩状态的事件投影）。
 *
 * 确定性（禁时序假设）：窗口开启期间 prompt 在 adapter 层同步拒绝、从未触达 fixture pi，
 * 「窗口零投递」结构性成立（不与任何出站 RPC 竞速）；重驱由 compaction_end 事件边沿驱动
 * （registry watchClient 分支 flushOutbox + handle.flush），禁固定 sleep。
 *
 * 断言链（两个用例互为对照，合起来锁「受理即出站 vs 窗口持有」的分界在提交时刻的窗口事实）：
 * 用例 1（窗内提交两条）：提交回执 lane='queued' 且内核 depth()===2（受理登记，在途在册）→
 * 压缩窗口零投递（pi pendingMessageCount===0 且 transcript 无这两条文本）→ 关窗
 * （compaction_end 边沿）→ 按 FIFO 逐条出站 → get_entries 断言两条 user entry 在树且
 * 顺序与提交序一致、各恰好一次、各带自己的出站裸标记（D2 标记确认）→ 内核条目双终态
 * delivered（送达回执 message_end(user) 标记命中，D2 第二阶段）。
 * 用例 2（先提交后开窗）：窗前提交受理即出站（lane='direct'，真进 transcript）→ 开窗后
 * 提交第二条 → pi 拒绝持有（不进 transcript）→ 关窗补投且序不乱（在第一条之后）。
 *
 * 出站路径事实（窗口结束后第二条的落点由 pi 当时状态决定，两条路径都合法）：pi 仍在
 * turn 1（确定性门闩：流停在 done 之前直到测试释放）→ prompt 带 steer 入 pi 队列 → turn
 * 边界注入；pi 已 idle → 直投开新 turn。断言只锚终态（顺序 / 唯一性 / 标记 / delivered），
 * 不锚中间路径——投递路径是 pi 状态函数。
 *
 * 环境约定照抄 equivalence 族（pi-fixture.ts）。faux LLM 层（L2.5）：被测语义是
 * 「压缩窗口的持有与释放按序投递」，非模型智能；门控 = 集成测试门控
 * TAIJI_TEST_INTEGRATION（本地默认跳过，CI 与按改动范围触发时真跑；SSOT =
 * test-guard/integration-gate.ts）。
 *
 * 运行：TAIJI_TEST_INTEGRATION=1 pnpm --filter @taiji/runtime exec vitest run src/__tests__/equivalence/delivery-compaction-window-e2e.test.ts（不设 env 时本地默认跳过）
 * 登记：docs/testing/e2e-map.json E2E-EQUIV-01（equivalence 目录族凭证无关子集）+ E2E-INTEG-06（本文件集成门控组，R2 按改动范围触发）；文件级集成组成员登记在 packages/runtime/vitest.config.ts 的 INTEGRATION_TESTS
 */

import { createEmptyOutboxState, type OutboxState, type OutboxStorage } from '@zhushanwen/session-delivery'
import type { DeliveryHandleV2 } from '@zhushanwen/session-delivery'


/** 有状态内存 outbox store 替身（SessionDeliveryDeps 必需项；save 后 load 回读同态）。 */
function memOutboxStore(): OutboxStorage {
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
import { createSessionDeliveryRegistry, type SessionDeliveryRegistry } from '../../services/session/session-delivery-registry.js'
import { applySessionOccupancyTransition } from '../../services/session/event-interpreter.js'
import type { IManagedSessionView } from '../../services/session/types.js'
import { PI_REJECTION_COMPACTING } from '../../infra/pi/pi-rejection.js'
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
/** turn 1 的确定性门闩名：流停在 done 之前，两条出站均在门闩内完成，断言不依赖窗口时长 */
const LONG_TASK_LATCH = 'long-task'
/** turn 1 的 faux 回复文本（计数序列——断言只锚 user entry 与标记，回复内容不参与） */
const LONG_TASK_TEXT = Array.from({ length: 36 }, (_, i) => String(i + 1)).join('\n')
/** turn 2 的 faux 回复（定局标记，run 尾部边沿锚点） */
const ACK_TEXT = 'COMPACT-WINDOW-ACK'

/** 驱动器内存态 view（runtime 侧状态标志的宿主：holdReason/lane 判定与内核 gate 读它） */
function makeView(id: string, cwd: string, label: string, compacting: boolean): IManagedSessionView {
  return {
    id,
    cwd,
    label,
    modelId: 'xiaomi-token-plan-cn/mimo-v2.5-pro',
    createdAt: Date.now(),
    lastActiveAt: Date.now(),
    tokenCount: 0,
    inputTokens: 0,
    // 压缩窗口的 view 面（生产 = compaction_start 事件投影）；持有判定源在 adapter 拒绝 shim
    occupancy: { turn: 'idle', compacting, bash: false, handingOff: false },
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

/** 驱动器组合：真 fixture pi + 真 registry/内核 + view + 事件泵 + 压缩窗拒绝源（两面同一位事实） */
interface CaseDriver {
  fx: PiFixture
  sessionId: string
  view: IManagedSessionView
  registry: SessionDeliveryRegistry
  handle: DeliveryHandleV2
  /** 压缩窗开关（生产 = pi 压缩状态）：adapter 拒绝源 + view.compacting 两侧同步翻转 */
  setCompactionWindow(open: boolean): void
  /** 合成 compaction_end pi 事件（真实边沿路径：registry watchClient 分支 flushOutbox + handle.flush 重驱出站） */
  emitCompactionEnd(): void
  dispose(): Promise<void>
}

async function assembleCase(dataRoot: string): Promise<CaseDriver> {
  // 真实 pi rpc 子进程（目标 session，fixture 不负责建目录）
  const targetDir = join(dataRoot, 'target')
  mkdirSync(targetDir, { recursive: true })
  const fx = await spawnPiFixture({
    sessionDir: targetDir,
    fauxResponses: [{ text: LONG_TASK_TEXT, latch: LONG_TASK_LATCH }, { text: ACK_TEXT }],
  })
  const state = await fx.sendCommand('get_state')
  const sessionId = (state.data as { sessionId?: string }).sessionId
  expect(sessionId, '目标 pi get_state 应返回 sessionId').toBeTruthy()
  const view = makeView(sessionId!, fx.sessionDir, 'cw-target', false)

  // 压缩窗拒绝源（adapter prompt 出站口）：开启期间同型 pi 硬拒绝（busy-compacting 分型原文
  // 前缀，SSOT = PI_REJECTION_COMPACTING），prompt 从未触达 fixture——窗口零投递结构性成立
  let windowOpen = false

  // 事件订阅：pi 事件流 → ①settled 边沿（内核 flush 触发点）②client.onEvent 订阅者
  // （送达回执 message_end(user) 的转发侧 + compaction_end 重驱侧）。
  const settledCbs: Array<(sid: string) => void> = []
  const clientEventSubs = new Set<(event: unknown) => void>()
  const unsubPump = fx.onEvent((ev) => {
    for (const cb of [...clientEventSubs]) cb(ev)
    if (ev.type === 'agent_settled') {
      applySessionOccupancyTransition(view, null, 'idle')
      for (const cb of [...settledCbs]) cb(sessionId!)
    }
  })

  // 适配器单例：生产 ensureActive 返回池内缓存句柄（同实例）——测试同样必须复用同一对象，
  // 否则每次返回新字面量会被 watchClient 判为「pi handle changed（respawned）」→ 触发
  // 无关的 pi-restored 对账（掩盖被测语义，日志噪音）。
  let clientAdapter: unknown
  const registry = createSessionDeliveryRegistry({
    getSession: (sid) => (sid === sessionId ? view : undefined),
    ensureActive: async (sid: string) => {
      if (sid !== sessionId) throw new Error(`unexpected ensureActive target: ${sid}`)
      clientAdapter ??= {
        prompt: async (content: string, _sessionId?: string, streamingBehavior?: 'steer' | 'followUp') => {
          if (windowOpen) {
            // 生产同型：压缩窗 pi 硬拒绝一切 prompt（steer 也不例外）——registry 的
            // classifyBusyRejection 据此判 deferred 留守（现行为与旧 view 门无关）
            throw new Error(`${PI_REJECTION_COMPACTING}. Wait for compaction to finish and retry.`)
          }
          const resp = await fx.sendCommand('prompt', {
            message: content,
            ...(streamingBehavior ? { streamingBehavior } : {}),
          }, STEP_TIMEOUT_MS)
          expect(resp.success, `目标 pi prompt 应受理成功：${JSON.stringify(resp)}`).toBe(true)
        },
        // 事件流（watchClient）：message_end(user) → 内核 confirmDelivered（D2 第二阶段）；
        // compaction_end → 持有释放重驱（flushOutbox + handle.flush）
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

  const handle = registry.getOrCreateDelivery(sessionId!)
  return {
    fx,
    sessionId: sessionId!,
    view,
    registry,
    handle,
    setCompactionWindow(open: boolean) {
      windowOpen = open
      // view 面与拒绝源同位翻转（生产中两者是同一 pi 事实的两个事件投影；'compacting-start'/
      // 'compacting-end' = event-interpreter 原语行，与 compacting± 事件处理同点，不直写只读字段）
      applySessionOccupancyTransition(view, null, open ? 'compacting-start' : 'compacting-end')
    },
    emitCompactionEnd() {
      for (const cb of [...clientEventSubs]) cb({ type: 'compaction_end' })
    },
    async dispose() {
      unsubPump()
      registry.disposeAll()
      await fx.dispose().catch(() => {})
    },
  }
}

/** transcript user entries 纯文本序列（get_entries → role=user 过滤） */
async function readUserTexts(fx: PiFixture): Promise<string[]> {
  const resp = await fx.sendCommand('get_entries', {}, STEP_TIMEOUT_MS)
  return ((resp.data as { entries?: Array<{ type?: string; message?: { role?: string; content?: unknown } }> }).entries ?? [])
    .filter((e) => e.type === 'message' && e.message?.role === 'user')
    .map((e) => contentToText(e.message?.content))
}

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(`delivery compaction window e2e faux pi${INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : ''}`, () => {
  it('V1 窗内提交两条（pi 硬拒绝持有）→ 压缩窗口零投递 → compaction_end 边沿按序逐条到达（标记确认 + delivered）', { timeout: 150_000 }, async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'cw-delivery-'))
    let driver: CaseDriver | undefined
    try {
      driver = await assembleCase(dataRoot)
      const { fx, sessionId, registry, handle, setCompactionWindow, emitCompactionEnd } = driver

      // ── 1. 压缩窗口开启（拒绝源 + view 标志同位翻转）──
      setCompactionWindow(true)

      // ── 2. 压缩中提交两条（= delivery.submit 真实入口；renderer 统一提交语义）──
      const replyA = registry.submit(sessionId, { content: `${MARK_A} 第一条` })
      const replyB = registry.submit(sessionId, { content: `${MARK_B} 第二条` })
      // 消息域收敛：条目身份 = runtime 签发 messageId（入参 clientUuid 已退役）
      const idA = replyA.messageId
      const idB = replyB.messageId

      // 压缩窗口 → lane queued（lane 判定源读 runtime 权威派生视图；受理态 = outbox pending，
      // 消息域收敛口径）
      expect(replyA, `压缩中提交应落 queued 投递路径：${JSON.stringify(replyA)}`).toMatchObject({ lane: 'queued', state: 'pending' })
      expect(replyB, `压缩中提交应落 queued 投递路径：${JSON.stringify(replyB)}`).toMatchObject({ lane: 'queued', state: 'pending' })
      expect(handle.depth(), '压缩中两条应全部未交通道（depth = 未受理计数；pi 拒绝分支保持 attempted=false）').toBe(2)
      // 在途登记表（A8 功能等价·受理登记）：压缩中提交的两条以 queued 态在册（GUI 状态帧
      // 的状态源——v3 在途登记表功能等价替换 v2 队列状态）
      const activeIds = handle.entriesFull().active.filter((e) => e.attempted !== true).map((e) => e.id)
      expect(activeIds, `压缩中两条应以 queued 态在途在册：${JSON.stringify(handle.entriesFull().active)}`).toEqual(
        expect.arrayContaining([idA, idB]),
      )

      // ── 3. 压缩窗口零投递结构化断言（防「抢跑投递」假通过；拒绝在 adapter 层同步发生，
      // prompt 从未触达 fixture——本断言确定性成立，不与出站 RPC 竞速）──
      const midState = await fx.sendCommand('get_state')
      const mid = midState.data as { isStreaming?: boolean; pendingMessageCount?: number }
      expect(
        mid.pendingMessageCount ?? 0,
        `压缩中不得向 pi 出站（pi 槽位应空），实际：${JSON.stringify(mid)}`,
      ).toBe(0)
      const textsBefore = await readUserTexts(fx)
      expect(
        textsBefore.some((t) => t.includes(MARK_A) || t.includes(MARK_B)),
        `压缩中两条消息不得进 transcript，实际 user entries：${JSON.stringify(textsBefore)}`,
      ).toBe(false)

      // ── 4. 压缩结束：关窗（拒绝源解除 + view 复位）+ compaction_end 边沿重驱（registry
      // watchClient 分支 flushOutbox + handle.flush——生产同一事件的另一消费侧，真实边沿路径）──
      setCompactionWindow(false)
      emitCompactionEnd()
      // 释放门闩前先等两条出站受理完成（prompt 均已抵达 pi：第二条落入 turn 1 的 steer 队列）
      await registry.flushOutbox(sessionId)
      fx.releaseLatch(LONG_TASK_LATCH)

      // ── 5. 按序必达：两条 user entry 各恰好一次、顺序与提交序一致、各带裸标记 ──
      await waitUntil(
        async () => {
          const texts = await readUserTexts(fx)
          return texts.some((t) => t.includes(MARK_A)) && texts.some((t) => t.includes(MARK_B))
        },
        STEP_TIMEOUT_MS,
        async () => `transcript user entries = ${JSON.stringify(await readUserTexts(fx))}／内核 depth=${handle.depth()}`,
      )

      const texts = await readUserTexts(fx)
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

      // ── 6. 内核条目终态 delivered（送达回执 message_end(user) 标记命中，D2 第二阶段）──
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
      await driver?.dispose()
      rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('对照：先提交后开窗——窗前提交受理即出站进 transcript；窗内提交拒绝持有；关窗补投且序不乱', { timeout: 150_000 }, async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'cw-delivery-reverse-'))
    let driver: CaseDriver | undefined
    try {
      driver = await assembleCase(dataRoot)
      const { fx, sessionId, registry, handle, setCompactionWindow, emitCompactionEnd } = driver

      // ── 1. 无窗口提交第一条：受理即出站（现行契约 lane='direct'，直投 fixture）──
      const replyA = registry.submit(sessionId, { content: `${MARK_A} 第一条` })
      const idA = replyA.messageId
      expect(replyA, `空闲提交应受理即出站：${JSON.stringify(replyA)}`).toMatchObject({ lane: 'direct', state: 'pending' })
      await waitUntil(
        async () => (await readUserTexts(fx)).some((t) => t.includes(MARK_A)),
        STEP_TIMEOUT_MS,
        async () => `第一条未进 transcript：${JSON.stringify(await readUserTexts(fx))}`,
      )

      // ── 2. 开窗后提交第二条：pi 硬拒绝 → 持有（不进 transcript；出站链路已被关断，
      // 本断言确定性成立）──
      setCompactionWindow(true)
      const replyB = registry.submit(sessionId, { content: `${MARK_B} 第二条` })
      const idB = replyB.messageId
      expect(replyB, `压缩中提交应落 queued 投递路径：${JSON.stringify(replyB)}`).toMatchObject({ lane: 'queued', state: 'pending' })
      expect(handle.depth(), '窗内提交应未交通道（持有在内核）').toBe(1)
      const bEntry = handle.entriesFull().active.find((e) => e.id === idB)
      expect(bEntry, '第二条应在内核在册').toBeTruthy()
      expect(bEntry!.attempted !== true, '拒绝不算已交：attempted 保持非 true（现行契约；快照仅 attempted=true 时携带字段）').toBe(true)
      const textsHeld = await readUserTexts(fx)
      expect(
        textsHeld.some((t) => t.includes(MARK_B)),
        `窗内提交不得进 transcript，实际 user entries：${JSON.stringify(textsHeld)}`,
      ).toBe(false)
      expect(textsHeld.some((t) => t.includes(MARK_A)), '窗前已投的第一条不受开窗影响').toBe(true)

      // ── 3. 关窗：compaction_end 边沿重驱，第二条补投且在第一条之后 ──
      setCompactionWindow(false)
      emitCompactionEnd()
      // 释放门闩前先等第二条出站受理完成（pi 仍在 turn 1 → 落 steer 队列）
      await registry.flushOutbox(sessionId)
      fx.releaseLatch(LONG_TASK_LATCH)
      await waitUntil(
        async () => (await readUserTexts(fx)).some((t) => t.includes(MARK_B)),
        STEP_TIMEOUT_MS,
        async () => `第二条未补投：${JSON.stringify(await readUserTexts(fx))}／内核 depth=${handle.depth()}`,
      )
      const texts = await readUserTexts(fx)
      const idxA = texts.findIndex((t) => t.includes(MARK_A))
      const idxB = texts.findIndex((t) => t.includes(MARK_B))
      expect(idxB, `补投应落在第一条之后（先提交先到达）：${JSON.stringify(texts)}`).toBeGreaterThan(idxA)
      expect(texts.filter((t) => t.includes(MARK_A)).length, `第一条恰好一次：${JSON.stringify(texts)}`).toBe(1)
      expect(texts.filter((t) => t.includes(MARK_B)).length, `第二条恰好一次：${JSON.stringify(texts)}`).toBe(1)
      expect(texts[idxB], '第二条应带自己的出站裸标记').toContain(`<!--taiji:msg:${idB}-->`)

      // ── 4. 双条终态 delivered ──
      await waitUntil(
        () => {
          const full = handle.entriesFull()
          return [idA, idB].every((id) => !full.active.some((e) => e.id === id))
        },
        STEP_TIMEOUT_MS,
        () => `内核条目未离场：${JSON.stringify(handle.entriesFull().active)}`,
      )
      expect(handle.entriesFull().active, '两条送达后不留活跃条目').toHaveLength(0)
      expect(handle.depth(), '投递完成后内核队列清空').toBe(0)
    } finally {
      await driver?.dispose()
      rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})
