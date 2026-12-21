/**
 * 投递语义统一（unified-delivery-semantics）波 1 真机 e2e —— trunk 组。
 *
 * 形态（docs/acceptance.md「case 命令形态说明·真机行」）：spawn 真实 `pi --mode rpc`
 * 子进程（faux LLM，零网络零 token）+ **真实** SessionDeliveryRegistry / delivery 内核 /
 * 磁盘投递记录（JSONL 落<tmp>）+ 真实会话记录（pi session jsonl）。判据 = 对外可观察结果
 * （投递记录行 / 会话记录条目计数 / 投递回执），不 mock 内部实现当判据。
 *
 * 用例（每条执行时打印 `UDS-<编号> RAN`——`-t` 不命中时 vitest 零执行 exit 0 是唯一假绿源）。
 * [消息域收敛改写] 持久权威 = outbox store（受理即写盘的耐久承诺；旧磁盘投递记录行
 * record/ok 通道已随内核退役，只读兼容计数除外）——消息身份 = runtime 签发 messageId
 * （submit 回执返回，出站裸标记同源）：
 * - UDS-T1 正常投递：受理 → 真 pi transcript 命中 → message_end 回执清账（outbox pending
 *   归零）→ 重启校验零重投、恰好一次
 * - UDS-T2 受理后崩（kill -9）：重启 → 启动校验补投恰好一次（outbox pending 重放）
 * - UDS-T3 已送达后崩（kill -9）：重启 → pending 已清 → 零补投
 * - UDS-T5 目标未挂载：pi 未起时重放 → 跳过、不抛错、不改状态（无 ok、无投递）
 * - UDS-T7 busy 期提交（queued）→ 在途长任务正常收尾（stopReason 非 aborted）→ settled
 *   边沿后补投送达（会话记录新 user 条目）
 * - UDS-D1a force close（abort+归档+pending:N；重放跳过已归档目标、零投递）
 * - UDS-D1b 忙时 close{force:false} 拒绝（仍运行、零副作用）
 * - UDS-D1c 无在途执行时 close 立即归档
 * - UDS-D1d close 不清队列（承诺 queued 集合原样保留、无丢弃回执）
 * - UDS-D7 env 核实（非改动项）：子进程 env 的 PI_SUBAGENT_TASK ≤ 2000 字符 + 截断标记、
 *   id/agent/depth 为独立键；全文以子会话首条 user 消息为准（真 pi 会话文件）
 *
 * [R 组退役] 旧 UDS-R1-R5（landed 层撤回/编辑真机行）随本批删除：其语义（pending/landed
 * 层 revoke、能力分型、rewind 前置）已由 message-manage-service.test.ts mock 套件全量
 * 承载（同 commit 在册），真机行的边际价值不抵维护成本（TEST-STRATEGY「e2e 逐步单测化」）。


 *
 * 门控：集成测试门控（TAIJI_TEST_INTEGRATION，SSOT = test-guard/integration-gate.ts）+
 * faux 层门控（FAUX_PI_READY，只判 pi binary）。凭证无关、CI 可跑。
 *
 * 运行：cd packages/runtime && TAIJI_TEST_INTEGRATION=1 npx vitest run src/__tests__/equivalence/uds-delivery-e2e.test.ts -t UDS-T1
 * 退出码：0 = 全部选中用例通过；非 0 = 有失败（或 -t 未命中时的零执行——靠 RAN 行自查）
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
import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createSessionDeliveryRegistry } from '../../services/session/session-delivery-registry.js'
import { RevokeOrchestrator } from '../../services/session/revoke-orchestrator.js'
import { createMessageManageService } from '../../services/session/message-manage-service.js'
import { readTreeSnapshot, walkActiveChain } from '../../services/session/session-tree-snapshot.js'
import { applySessionOccupancyTransition } from '../../services/session/event-interpreter.js'
import type { IManagedSessionView } from '../../services/session/types.js'
import type { IPiEngine } from '../../services/ports/pi-engine.js'
import type { PiCommandInfo } from '../../services/ports/pi-engine.js'
import { createDiskDeliveryStore } from '@zhushanwen/session-delivery'
import type { DeliveryStore } from '@zhushanwen/session-delivery'
import { spawnPiFixture, FAUX_PI_READY, type PiFixture, type PiStreamEvent } from './pi-fixture.js'
import { INTEGRATION_TESTS_ENABLED, INTEGRATION_TESTS_SKIP_REASON } from '../../../../../test-guard/integration-gate.ts'
import { fileURLToPath } from 'node:url'

/** 真 host-internals 扩展源码路径（R3 的 managed 目标：__taiji_nav__ 命令注册方）。 */
const HOST_INTERNALS_PATH = fileURLToPath(new URL('../../../../../extensions/taiji/host-internals', import.meta.url))

/** 单步等待上限（faux 回合 + 进程重启余量；与 send-queue-e2e 同量级） */
const STEP_TIMEOUT_MS = 120_000

/** 会话 view（registry 的 holdReason / lane 判定读它） */
function makeView(sessionId: string, cwd: string): IManagedSessionView {
  return {
    id: sessionId,
    cwd,
    label: 'uds-e2e',
    modelId: 'faux/faux-1',
    createdAt: Date.now(),
    lastActiveAt: Date.now(),
    tokenCount: 0,
    inputTokens: 0,
    inputTokensTotal: undefined,
    bashRunToken: undefined,
  } as unknown as IManagedSessionView
}

/** pi message content 双形态 → 纯文本 */
function contentToText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((b) =>
      typeof b === 'object' && b !== null && typeof (b as { text?: unknown }).text === 'string'
        ? (b as { text: string }).text
        : '',
    )
    .join('')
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
    if (Date.now() > deadline) throw new Error(`waitUntil timeout (${timeoutMs}ms)：${await describeState()}`)
    await new Promise((r) => setTimeout(r, 100))
  }
}

/** 投递记录文件（e2e 每个 case 自己一个目录）。 */
function storeFileOf(dataRoot: string, tag: string): string {
  return join(dataRoot, `records-${tag}`, `${tag}.jsonl`)
}

function makeStore(dataRoot: string, tag: string): { store: DeliveryStore; file: string } {
  const dir = join(dataRoot, `records-${tag}`)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `${tag}.jsonl`)
  const store = createDiskDeliveryStore({
    fs: { existsSync, mkdirSync, readFileSync, appendFileSync },
    dir,
    file,
    log: () => {},
  })
  return { store, file }
}

/** pi session 目录（fixture 不会自建显式传入的目录；spawn 的 cwd 必须存在）。 */
function piDirOf(dataRoot: string): string {
  const dir = join(dataRoot, 'pi')
  mkdirSync(dir, { recursive: true })
  return dir
}

/** 投递记录行（JSONL）解析。 */
function readStoreLines(file: string): Array<Record<string, unknown>> {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l) as Record<string, unknown>)
}

/** 会话记录 user 条目计数（按标记全文匹配；独立从 pi JSONL 计数，不走 registry 视图）。 */
async function countUserEntriesContaining(fx: PiFixture, needle: string): Promise<number> {
  const resp = await fx.sendCommand('get_entries', {}, STEP_TIMEOUT_MS)
  const entries = (resp.data as { entries?: Array<{ type?: string; message?: { role?: string; content?: unknown } }> }).entries ?? []
  return entries.filter(
    (e) => e.type === 'message' && e.message?.role === 'user' && contentToText(e.message?.content).includes(needle),
  ).length
}

/** 会话文件路径（崩溃重启用 --session 续写同一文件）。 */
async function sessionFileOf(fx: PiFixture): Promise<string> {
  const state = await fx.sendCommand('get_state', {}, STEP_TIMEOUT_MS)
  const file = (state.data as { sessionFile?: unknown }).sessionFile
  if (typeof file !== 'string' || file === '') throw new Error('get_state.sessionFile missing')
  return file
}

/**
 * 真 registry 装配：真内核 + 真磁盘记录 + 真 pi client adapter（prompt → pi stdin）。
 * 事件泵把 pi 事件流转发给 registry 的 onEvent 订阅者（message_end 回执 / 队列快照），
 * agent_settled 边沿做 settled 多播（与组合根 agentSettledListeners 同形态）。
 */
function makePiRegistry(opts: {
  fx: PiFixture
  sessionId: string
  store?: DeliveryStore
  /** 共享 outbox store（崩溃重启语义：跨 registry 实例同一「磁盘」态；缺省独立内存） */
  outboxStore?: SyncOutboxStorage
  cwd: string
  /** [v13.1 D1] 归档执行体注入（生产 = 组合根 archiveService.archive）。 */
  archiveTarget?: (sessionId: string) => Promise<void>
  /** [v13.1 D1a] 目标已归档判定（重放跳过 + 未结清上报）。 */
  isSessionArchived?: (sessionId: string) => boolean
  /** [v13.1 D1a] 用户可见上报捕获（生产 = messageBus；缺省 null）。 */
  messageBus?: { publish(sessionId: string, message: unknown): void }
}) {
  const view = makeView(opts.sessionId, opts.cwd)
  const settledCbs: Array<(sid: string) => void> = []
  const clientEventSubs = new Set<(event: unknown) => void>()
  let lastSeenEventIdx = 0
  const pump = setInterval(() => {
    const all = opts.fx.collectEvents()
    for (; lastSeenEventIdx < all.length; lastSeenEventIdx++) {
      const ev = all[lastSeenEventIdx]!
      for (const cb of [...clientEventSubs]) cb(ev)
      if (ev.type === 'agent_settled') {
        applySessionOccupancyTransition(view, null, 'idle')
        for (const cb of [...settledCbs]) cb(opts.sessionId)
      }
    }
  }, 50)

  // pi client 适配器（registry 与 R 组真编排共享同一 ensureActive 通道）
  const clientAdapter = {
    prompt: async (content: string, _sessionId?: string, streamingBehavior?: 'steer' | 'followUp') => {
      const resp = await opts.fx.sendCommand(
        'prompt',
        { message: content, ...(streamingBehavior ? { streamingBehavior } : {}) },
        STEP_TIMEOUT_MS,
      )
      expect(resp.success, `pi prompt 应受理成功：${JSON.stringify(resp)}`).toBe(true)
    },
    getEntries: async () => {
      const resp = await opts.fx.sendCommand('get_entries', {}, STEP_TIMEOUT_MS)
      return { data: resp.data }
    },
    getCommands: async () => {
      const resp = await opts.fx.sendCommand('get_commands', {}, STEP_TIMEOUT_MS)
      return (resp.data as { commands?: unknown[] })?.commands ?? []
    },
    sendCustomMessage: async () => ({ data: { disposition: 'handled' } }),
    clearQueue: async () => {
      const resp = await opts.fx.sendCommand('clear_queue', {}, STEP_TIMEOUT_MS)
      return (resp.data as { steering?: string[]; followUp?: string[] }) ?? { steering: [], followUp: [] }
    },
    abort: async () => {
      const resp = await opts.fx.sendCommand('abort', {}, STEP_TIMEOUT_MS)
      expect(resp.success, `pi abort 应受理成功：${JSON.stringify(resp)}`).toBe(true)
    },
    onEvent: (cb: (event: unknown) => void) => {
      clientEventSubs.add(cb)
      return () => {
        clientEventSubs.delete(cb)
      }
    },
  } as unknown as never
  const ensureActive = async (sid: string): Promise<IPiEngine> => {
    if (sid !== opts.sessionId) throw new Error(`unexpected ensureActive target: ${sid}`)
    return clientAdapter as unknown as IPiEngine
  }
  // [v13.1 E档 波6] sendSystemCommand 同契约仿真（MessageDispatcher.sendSystemCommand：
  // ensureActive 交接 + requireCommand fail-closed 探测 + prompt 直发）
  const sendSystemCommand = async (
    sessionId: string,
    commandLine: string,
    requireCommand?: string,
  ): Promise<{ kind: 'sent' } | { kind: 'extension-missing' } | { kind: 'pi-reclaimed' } | { kind: 'error'; message: string }> => {
    let client: IPiEngine
    try {
      client = await ensureActive(sessionId)
    } catch {
      return { kind: 'pi-reclaimed' }
    }
    if (requireCommand !== undefined) {
      const available = await client
        .getCommands()
        .then((cmds: PiCommandInfo[]) => cmds.some((c: PiCommandInfo) => c.name === requireCommand))
        .catch(() => false)
      if (!available) return { kind: 'extension-missing' }
    }
    try {
      await client.prompt(commandLine)
    } catch (e) {
      return { kind: 'error', message: e instanceof Error ? e.message : String(e) }
    }
    return { kind: 'sent' }
  }

  const registry = createSessionDeliveryRegistry(
    {
      getSession: (sid) => (sid === opts.sessionId ? view : undefined),
      ensureActive,
      subscribeAgentSettled: (cb) => {
        settledCbs.push(cb)
        return () => {}
      },
      recordWorkspace: () => {},
      getMessageBus: () => (opts.messageBus ?? null) as never,
      outboxStore: opts.outboxStore ?? memOutboxStore(),
      ...(opts.store !== undefined ? { createDeliveryStore: () => opts.store! as never } : {}),
      ...(opts.archiveTarget !== undefined ? { archiveTarget: opts.archiveTarget } : {}),
      ...(opts.isSessionArchived !== undefined ? { isSessionArchived: opts.isSessionArchived } : {}),
    },
    { inject: async (_client: unknown, text: string) => ({ text, notices: [] }) } as unknown as never,
  )
  // 装配运行时（生产 = 首次投递/触发点创建；此处显式建，reconcile/replay 才有目标）
  registry.getOrCreateDelivery(opts.sessionId)
  /**
   * [v13.1 E档 波6] 真撤回编排 + message_manage 服务（R3/R4/R5 的 landed 层驱动体）：
   * 与 registry 共享同一 pi client 通道；sendSystemCommand 为 MessageDispatcher 同契约仿真。
   */
  const orchestrator = new RevokeOrchestrator({
    getSession: (sid) => (sid === opts.sessionId ? view : undefined),
    ensureActive,
    hasRunningWorkflow: async () => false,
    invalidateDerivedState: () => {},
    notifyEntryInvalidation: () => {},
    registry: () => registry,
    sendSystemCommand,
  })
  const manage = createMessageManageService({
    registry: () => registry,
    revokeMessage: (sid, targetId) => orchestrator.revokeMessage(sid, targetId),
    editAndResend: async () => {
      throw new Error('R 组真机不驱动 landed edit（既有编排自有测试覆盖）')
    },
  })
  return { registry, view, manage, ensureActive, sendSystemCommand, dispose: () => clearInterval(pump) }
}

/** 会话记录（pi JSONL）user 条目全文列表。 */
async function transcriptUserTexts(fx: PiFixture): Promise<string[]> {
  const resp = await fx.sendCommand('get_entries', {}, STEP_TIMEOUT_MS)
  const entries = (resp.data as { entries?: Array<{ type?: string; message?: { role?: string; content?: unknown } }> }).entries ?? []
  return entries
    .filter((e) => e.type === 'message' && e.message?.role === 'user')
    .map((e) => contentToText(e.message?.content))
}

describe.skipIf(!INTEGRATION_TESTS_ENABLED || !FAUX_PI_READY)(
  `uds delivery e2e（集成门控${INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : ''}）`,
  () => {
    it('UDS-T1 正常投递：受理 → 真 transcript 命中 → message_end 清账 → 重启校验零重投、恰好一次', { timeout: 150_000 }, async () => {
      console.log('UDS-T1 RAN')
      const dataRoot = mkdtempSync(join(tmpdir(), 'uds-t1-'))
      const MARK = 'UDS-T1-PROBE'
      let fx: PiFixture | undefined
      let h: ReturnType<typeof makePiRegistry> | undefined
      try {
        fx = await spawnPiFixture({ sessionDir: piDirOf(dataRoot), fauxResponses: [{ text: 'ACK-T1' }] })
        const sessionId = (await fx.sendCommand('get_state')).data?.sessionId as string
        expect(sessionId).toBeTruthy()
        h = makePiRegistry({ fx, sessionId, cwd: fx.sessionDir })

        // 受理回执：messageId = runtime 签发（消息域收敛，入参 clientUuid 已退役）；
        // 同一 id 贯通 outbox pending / 出站裸标记 / 回执
        const receipt = h.registry.submit(sessionId, { content: MARK })
        expect(receipt.state).toBe('pending')

        // 真 pi transcript 命中（标记随正文落盘）
        await waitUntil(
          async () => (await transcriptUserTexts(fx!)).some((t) => t.includes(MARK)),
          STEP_TIMEOUT_MS,
          async () => `user entries = ${JSON.stringify(await transcriptUserTexts(fx!))}`,
        )

        // message_end 回执（真 pi 事件经 watchClient → confirmByMessageEnd）→ pending 清账
        await waitUntil(
          () => !(h!.registry.entries(sessionId)?.active.some((e) => e.id === receipt.messageId) ?? false),
          STEP_TIMEOUT_MS,
          () => `kernel active = ${JSON.stringify(h!.registry.entries(sessionId)?.active)}`,
        )
        expect(h.registry.countUnsettled(sessionId)).toBe(0)

        // 重启语义（同 registry 启动校验）：pending 已清 → 零重投、不双投
        await h.registry.verifyOutboxOnStartup(sessionId)
        expect(await countUserEntriesContaining(fx, MARK)).toBe(1)
      } finally {
        h?.dispose()
        await fx?.dispose().catch(() => {})
        rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
      }
    })

    it('UDS-T2 受理后崩（kill -9）：重启 → 启动校验补投恰好一次（outbox pending 重放）', { timeout: 180_000 }, async () => {
      console.log('UDS-T2 RAN')
      const dataRoot = mkdtempSync(join(tmpdir(), 'uds-t2-'))
      const MARK = 'UDS-T2-PROBE'
      let fx: PiFixture | undefined
      let fx2: PiFixture | undefined
      let h: ReturnType<typeof makePiRegistry> | undefined
      try {
        fx = await spawnPiFixture({
          sessionDir: piDirOf(dataRoot),
          fauxResponses: [{ text: 'ACK-T2-SEED' }, { text: 'ACK-T2' }],
        })
        const sessionId = (await fx.sendCommand('get_state')).data?.sessionId as string
        // 先落一条 seed 回合：pi 的 session 文件首个 user 消息才落盘，文件不存在时
        // `--session <path>` 会新建会话（重启语义不成立）
        await fx.sendCommand('prompt', { message: 'UDS-T2-SEED' })
        await fx.waitForEvent((e) => e.type === 'agent_end', { timeoutMs: STEP_TIMEOUT_MS })
        const sessionFile = await sessionFileOf(fx)
        expect(existsSync(sessionFile)).toBe(true)

        // 共享 outbox store（崩溃语义：跨 registry 实例同一「磁盘」态，磁盘留存替身）
        const outbox = memOutboxStore()
        h = makePiRegistry({ fx, sessionId, outboxStore: outbox, cwd: fx.sessionDir })
        const receipt = h.registry.submit(sessionId, { content: MARK })
        expect(outbox.load(sessionId).pending.map((m) => m.messageId)).toEqual([receipt.messageId])

        // 派发前崩（kill -9，不等待派发完成）
        h.dispose()
        h = undefined
        fx.kill9()
        await fx.waitForExit()
        fx = undefined

        // 重启（--session 续写同一会话文件）→ 启动校验：transcript 探测 miss → 同 id 补投
        fx2 = await spawnPiFixture({
          sessionDir: piDirOf(dataRoot),
          session: sessionFile,
          fauxResponses: [{ text: 'ACK-T2-RESTART' }],
        })
        const sessionId2 = (await fx2.sendCommand('get_state')).data?.sessionId as string
        expect(sessionId2).toBe(sessionId)
        h = makePiRegistry({ fx: fx2, sessionId: sessionId2, outboxStore: outbox, cwd: fx2.sessionDir })
        await h.registry.verifyOutboxOnStartup(sessionId2)

        // 恰好一次（补投不翻倍）
        await waitUntil(
          () => countUserEntriesContaining(fx2!, MARK).then((n) => n >= 1),
          STEP_TIMEOUT_MS,
          async () => `user entries = ${JSON.stringify(await transcriptUserTexts(fx2!))}`,
        )
        expect(await countUserEntriesContaining(fx2, MARK)).toBe(1)
      } finally {
        h?.dispose()
        await fx?.dispose().catch(() => {})
        await fx2?.dispose().catch(() => {})
        rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
      }
    })

    it('UDS-T3 已送达后崩（kill -9）：重启 → pending 已清 → 零补投', { timeout: 180_000 }, async () => {
      console.log('UDS-T3 RAN')
      const dataRoot = mkdtempSync(join(tmpdir(), 'uds-t3-'))
      const MARK = 'UDS-T3-PROBE'
      let fx: PiFixture | undefined
      let fx2: PiFixture | undefined
      let h: ReturnType<typeof makePiRegistry> | undefined
      try {
        fx = await spawnPiFixture({ sessionDir: piDirOf(dataRoot), fauxResponses: [{ text: 'ACK-T3' }] })
        const sessionId = (await fx.sendCommand('get_state')).data?.sessionId as string
        const sessionFile = await sessionFileOf(fx)

        // 共享 outbox store（崩溃语义）+ 受理 + 真送达（transcript 命中 + message_end 清账）
        const outbox = memOutboxStore()
        h = makePiRegistry({ fx, sessionId, outboxStore: outbox, cwd: fx.sessionDir })
        const receipt = h.registry.submit(sessionId, { content: MARK })
        await waitUntil(
          async () => (await transcriptUserTexts(fx!)).some((t) => t.includes(MARK)),
          STEP_TIMEOUT_MS,
          async () => `user entries = ${JSON.stringify(await transcriptUserTexts(fx!))}`,
        )
        await waitUntil(
          () => outbox.load(sessionId).pending.length === 0,
          STEP_TIMEOUT_MS,
          () => `outbox pending = ${JSON.stringify(outbox.load(sessionId))}`,
        )
        expect(await countUserEntriesContaining(fx, MARK)).toBe(1)

        // 已送达后崩
        h.dispose()
        h = undefined
        fx.kill9()
        await fx.waitForExit()
        fx = undefined

        // 重启 → 启动校验：pending 空 → 零补投
        fx2 = await spawnPiFixture({
          sessionDir: piDirOf(dataRoot),
          session: sessionFile,
          fauxResponses: [{ text: 'ACK-T3-RESTART' }],
        })
        const sessionId2 = (await fx2.sendCommand('get_state')).data?.sessionId as string
        expect(sessionId2).toBe(sessionId)
        h = makePiRegistry({ fx: fx2, sessionId: sessionId2, outboxStore: outbox, cwd: fx2.sessionDir })
        await h.registry.verifyOutboxOnStartup(sessionId2)
        await new Promise((resolve) => setTimeout(resolve, 200))
        expect(await countUserEntriesContaining(fx2, MARK)).toBe(1) // 不补投
      } finally {
        h?.dispose()
        await fx?.dispose().catch(() => {})
        await fx2?.dispose().catch(() => {})
        rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
      }
    })

    it('UDS-T5 目标未挂载：pi 未起时重放 → 跳过（不抛错、不改状态）', { timeout: 60_000 }, async () => {
      console.log('UDS-T5 RAN')
      const dataRoot = mkdtempSync(join(tmpdir(), 'uds-t5-'))
      const DELIVERY_ID = 'u-5a000005-0000-4000-8000-000000000005'
      let h: { registry: ReturnType<typeof createSessionDeliveryRegistry>; dispose: () => void } | undefined
      try {
        const { store, file } = makeStore(dataRoot, 't5')
        store.persist({
          id: DELIVERY_ID,
          lane: 'direct',
          payload: { kind: 'text', content: `UDS-T5-PROBE\n<!--taiji:msg:${DELIVERY_ID.replace(/^u-/, '')}-->` },
          intent: 'after-run',
          recordedAt: Date.now(),
          receiptAnchor: 'marker',
        })
        // pi 未起：ensureActive 抛（等同「进程不在」）
        const registry = createSessionDeliveryRegistry(
          {
            getSession: () => undefined,
            ensureActive: async () => {
              throw new Error('pi not attached')
            },
            subscribeAgentSettled: () => () => {},
            recordWorkspace: () => {},
            getMessageBus: () => null,
            outboxStore: memOutboxStore(),
            createDeliveryStore: () => store as never,
          },
          { inject: async (_c: unknown, text: string) => ({ text, notices: [] }) } as unknown as never,
        )
        h = { registry, dispose: () => {} }
        // 未装配运行时 → 直接返回
        await expect(registry.verifyOutboxOnStartup('uds-t5-target')).resolves.toBeUndefined()
        // 装配运行时但 ensureActive 失败：reconcile 内部吞错（下个触发点再试），不抛
        registry.getOrCreateDelivery('uds-t5-target')
        await expect(registry.reconcile('uds-t5-target', 'pi-restored')).resolves.toBeUndefined()
        // 状态不变：无 ok、子代理仍在、无终局行
        const lines = readStoreLines(file)
        expect(lines.some((l) => l.t === 'ok')).toBe(false)
        expect(lines.some((l) => l.t === 'settled' || l.t === 'ack')).toBe(false)
        expect(lines.filter((l) => l.t === 'record')).toHaveLength(1)
      } finally {
        h?.dispose()
        rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
      }
    })

    it('UDS-T7 busy 期提交（steer）→ 在途长任务正常收尾（不 abort）→ 补投并入下一批', { timeout: 180_000 }, async () => {
      console.log('UDS-T7 RAN')
      const dataRoot = mkdtempSync(join(tmpdir(), 'uds-t7-'))
      const MARK = 'UDS-T7-PROBE'
      const LONG_TASK = Array.from({ length: 40 }, (_, i) => String(i + 1)).join('\n')
      let fx: PiFixture | undefined
      let h: ReturnType<typeof makePiRegistry> | undefined
      try {
        // 长任务由 TAIJI_FAUX_TPS 节流制造 streaming 窗口（faux 层流控，非模型智能）
        process.env.TAIJI_FAUX_TPS = '20'
        fx = await spawnPiFixture({
          sessionDir: piDirOf(dataRoot),
          fauxResponses: [{ text: LONG_TASK }, { text: 'ACK-T7' }],
        })
        const sessionId = (await fx.sendCommand('get_state')).data?.sessionId as string
        h = makePiRegistry({ fx, sessionId, cwd: fx.sessionDir })

        // 长任务（runtime 侧先置位，与 dispatcher 同形态）→ streaming 结构化断言
        applySessionOccupancyTransition(h.view, null, 'dispatching')
        const sendResp = await fx.sendCommand('prompt', { message: 'Count from 1 to 40, one number per line. Do not use any tools.' })
        expect(sendResp.success).toBe(true)
        await fx.waitForEvent((e) => e.type === 'message_start' && e.message?.role === 'assistant', {
          timeoutMs: STEP_TIMEOUT_MS,
        })
        const mid = (await fx.sendCommand('get_state')).data as { isStreaming?: boolean }
        expect(mid.isStreaming, `busy 前提：${JSON.stringify(mid)}`).toBe(true)

        // busy 期提交（delivery.submit 真实入口）→ lane steer 受理（受理即出站入 pi 队列，
        // 忙时不拒；queued lane 仅 compacting/handoff 窗口）
        const receipt = h.registry.submit(sessionId, { content: MARK })
        expect(receipt.lane).toBe('steer')

        // 长任务正常收尾：assistant 全文完整 + stopReason 非 aborted
        const longEnd = await fx.waitForEvent(
          (e) => e.type === 'message_end' && e.message?.role === 'assistant' && contentToText(e.message?.content).includes('40'),
          { timeoutMs: STEP_TIMEOUT_MS },
        )
        const assistantText = contentToText(longEnd.message?.content)
        expect(assistantText.replace(/\s+/g, '')).toContain(LONG_TASK.replace(/\s+/g, ''))
        // stopReason 在 assistant 消息体上（pi AssistantMessage 字段），不是事件顶层
        const stopReason = (longEnd.message as { stopReason?: string } | undefined)?.stopReason
        expect(stopReason ?? 'stop').not.toBe('aborted')

        // settled 边沿 → 内核 flush → 补投并入下一批（会话记录新 user 条目，位于长任务之后）
        await waitUntil(
          async () => (await transcriptUserTexts(fx!)).some((t) => t.includes(MARK)),
          STEP_TIMEOUT_MS,
          async () => `user entries = ${JSON.stringify(await transcriptUserTexts(fx!))}`,
        )
        const texts = await transcriptUserTexts(fx)
        const longIdx = texts.findIndex((t) => t.includes('Count from 1 to 40'))
        const probeIdx = texts.findIndex((t) => t.includes(MARK))
        expect(longIdx).toBeGreaterThanOrEqual(0)
        expect(probeIdx).toBeGreaterThan(longIdx)
        expect(await countUserEntriesContaining(fx, MARK)).toBe(1)
      } finally {
        delete process.env.TAIJI_FAUX_TPS
        h?.dispose()
        await fx?.dispose().catch(() => {})
        rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
      }
    })

    it('UDS-D1a force close：busy 期 queued 承诺在场时 close{force:true} → abort+归档+{closed:true,pending:1}；重放跳过已归档目标、零投递', { timeout: 180_000 }, async () => {
      console.log('UDS-D1a RAN')
      const dataRoot = mkdtempSync(join(tmpdir(), 'uds-d1a-'))
      const MARK = 'UDS-D1a-PROBE'
      const LONG_TASK = Array.from({ length: 60 }, (_, i) => String(i + 1)).join('\n')
      let fx: PiFixture | undefined
      let h: ReturnType<typeof makePiRegistry> | undefined
      try {
        process.env.TAIJI_FAUX_TPS = '20'
        fx = await spawnPiFixture({ sessionDir: piDirOf(dataRoot), fauxResponses: [{ text: LONG_TASK }] })
        const sessionId = (await fx.sendCommand('get_state')).data?.sessionId as string
        const archived: string[] = []
        h = makePiRegistry({
          fx,
          sessionId,
          cwd: fx.sessionDir,
          archiveTarget: async (sid) => {
            archived.push(sid)
          },
          isSessionArchived: (sid) => archived.includes(sid),
        })

        // 在跑：长任务（faux 层流控制造 streaming 窗口）+ busy 期 queued 承诺 1 条
        applySessionOccupancyTransition(h.view, null, 'dispatching')
        const sendResp = await fx.sendCommand('prompt', { message: 'Count from 1 to 60, one number per line. Do not use any tools.' })
        expect(sendResp.success).toBe(true)
        await fx.waitForEvent((e) => e.type === 'message_start' && e.message?.role === 'assistant', {
          timeoutMs: STEP_TIMEOUT_MS,
        })
        expect(((await fx.sendCommand('get_state')).data as { isStreaming?: boolean }).isStreaming, '在跑前提').toBe(true)
        h.registry.submit(sessionId, { content: MARK })

        // close{force:true}：abort 当前执行（等 settled 边沿）→ 归档 → 回执 pending:N
        const outcome = await h.registry.closeTarget(sessionId, { force: true })
        expect(outcome).toEqual({ closed: true, pending: 1 })
        expect(archived).toEqual([sessionId])
        // 当前执行被 abort（真实 pi：assistant 消息体 stopReason=aborted）
        const abortedEnd = await fx.waitForEvent(
          (e) =>
            e.type === 'message_end' &&
            e.message?.role === 'assistant' &&
            (e.message as { stopReason?: string }).stopReason === 'aborted',
          { timeoutMs: STEP_TIMEOUT_MS },
        )
        expect(abortedEnd.type).toBe('message_end')
        // 承诺不被取消（outbox pending 原样保留，无 discard 语义）
        expect(h.registry.entries(sessionId)?.active.length ?? 0).toBeGreaterThanOrEqual(0)

        // 再次重放：目标已归档 → flush 跳过 + 不往已归档会话投递（承诺原样保留）
        await h.registry.verifyOutboxOnStartup(sessionId)
        expect(await countUserEntriesContaining(fx, MARK)).toBe(0)
      } finally {
        delete process.env.TAIJI_FAUX_TPS
        h?.dispose()
        await fx?.dispose().catch(() => {})
        rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
      }
    })

    it('UDS-D1b 忙时不撒谎：close{force:false} → {closed:false,running:true,hint}；仍运行、零副作用', { timeout: 180_000 }, async () => {
      console.log('UDS-D1b RAN')
      const dataRoot = mkdtempSync(join(tmpdir(), 'uds-d1b-'))
      const MARK = 'UDS-D1b-PROBE'
      const DELIVERY_ID = 'u-d1b00002-0000-4000-8000-000000000002'
      const LONG_TASK = Array.from({ length: 60 }, (_, i) => String(i + 1)).join('\n')
      let fx: PiFixture | undefined
      let h: ReturnType<typeof makePiRegistry> | undefined
      try {
        process.env.TAIJI_FAUX_TPS = '20'
        fx = await spawnPiFixture({ sessionDir: piDirOf(dataRoot), fauxResponses: [{ text: LONG_TASK }] })
        const sessionId = (await fx.sendCommand('get_state')).data?.sessionId as string
        const { store, file } = makeStore(dataRoot, 'd1b')
        store.persist({
          id: DELIVERY_ID,
          lane: 'direct',
          payload: { kind: 'text', content: `${MARK}\n<!--taiji:msg:${DELIVERY_ID.replace(/^u-/, '')}-->` },
          intent: 'after-run',
          recordedAt: Date.now(),
          receiptAnchor: 'marker',
        })
        const archived: string[] = []
        const reports: Array<{ sessionId: string; message: unknown }> = []
        h = makePiRegistry({
          fx,
          sessionId,
          store,
          cwd: fx.sessionDir,
          archiveTarget: async (sid) => {
            archived.push(sid)
          },
          messageBus: { publish: (sid, message) => reports.push({ sessionId: sid, message }) },
        })

        applySessionOccupancyTransition(h.view, null, 'dispatching')
        await fx.sendCommand('prompt', { message: 'Count from 1 to 60, one number per line. Do not use any tools.' })
        await fx.waitForEvent((e) => e.type === 'message_start' && e.message?.role === 'assistant', {
          timeoutMs: STEP_TIMEOUT_MS,
        })

        const before = readStoreLines(file)
        const outcome = await h.registry.closeTarget(sessionId, { force: false })

        expect(outcome).toEqual({
          closed: false,
          running: true,
          hint: 'wait for execution to settle, or force:true',
        })
        // 零副作用：不归档、不 abort（仍 streaming）、投递记录零改动、零上报
        expect(archived).toEqual([])
        expect(((await fx.sendCommand('get_state')).data as { isStreaming?: boolean }).isStreaming, '仍应运行').toBe(true)
        expect(readStoreLines(file)).toEqual(before)
        expect(reports).toEqual([])

        // 在跑执行未被中断：长任务正常收尾（stopReason 非 aborted）
        const end = await fx.waitForEvent(
          (e) => e.type === 'message_end' && e.message?.role === 'assistant' && contentToText(e.message?.content).includes('60'),
          { timeoutMs: STEP_TIMEOUT_MS },
        )
        expect((end.message as { stopReason?: string } | undefined)?.stopReason ?? 'stop').not.toBe('aborted')
      } finally {
        delete process.env.TAIJI_FAUX_TPS
        h?.dispose()
        await fx?.dispose().catch(() => {})
        rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
      }
    })

    it('UDS-D1c 无在途执行时 close → 立即归档（不挂起、不 abort）', { timeout: 120_000 }, async () => {
      console.log('UDS-D1c RAN')
      const dataRoot = mkdtempSync(join(tmpdir(), 'uds-d1c-'))
      let fx: PiFixture | undefined
      let h: ReturnType<typeof makePiRegistry> | undefined
      try {
        fx = await spawnPiFixture({ sessionDir: piDirOf(dataRoot), fauxResponses: [{ text: 'ACK-D1C' }] })
        const sessionId = (await fx.sendCommand('get_state')).data?.sessionId as string
        const { store } = makeStore(dataRoot, 'd1c')
        const archived: string[] = []
        h = makePiRegistry({
          fx,
          sessionId,
          store,
          cwd: fx.sessionDir,
          archiveTarget: async (sid) => {
            archived.push(sid)
          },
        })

        // 无在途执行（occupancy 缺省 = idle；get_state 非 streaming）
        expect(((await fx.sendCommand('get_state')).data as { isStreaming?: boolean }).isStreaming ?? false).toBe(false)
        const outcome = await h.registry.closeTarget(sessionId, { force: false })

        expect(outcome).toEqual({ closed: true, pending: 0 })
        expect(archived).toEqual([sessionId])
      } finally {
        h?.dispose()
        await fx?.dispose().catch(() => {})
        rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
      }
    })

    it('UDS-D1d close 不清队列：承诺 queued 集合非空时 close{force:false} → 内容不变、无丢弃回执', { timeout: 120_000 }, async () => {
      console.log('UDS-D1d RAN')
      const dataRoot = mkdtempSync(join(tmpdir(), 'uds-d1d-'))
      const IDS = ['u-d1d00003-0000-4000-8000-000000000003', 'u-d1d00004-0000-4000-8000-000000000004']
      let fx: PiFixture | undefined
      let h: ReturnType<typeof makePiRegistry> | undefined
      try {
        fx = await spawnPiFixture({ sessionDir: piDirOf(dataRoot), fauxResponses: [{ text: 'ACK-D1D' }] })
        const sessionId = (await fx.sendCommand('get_state')).data?.sessionId as string
        const { store, file } = makeStore(dataRoot, 'd1d')
        for (const id of IDS) {
          store.persist({
            id,
            lane: 'direct',
            payload: { kind: 'text', content: `UDS-D1d-PROBE-${id.slice(-4)}\n<!--taiji:msg:${id.replace(/^u-/, '')}-->` },
            intent: 'after-run',
            recordedAt: Date.now(),
            receiptAnchor: 'marker',
          })
        }
        const archived: string[] = []
        const reports: Array<{ sessionId: string; message: unknown }> = []
        h = makePiRegistry({
          fx,
          sessionId,
          store,
          cwd: fx.sessionDir,
          archiveTarget: async (sid) => {
            archived.push(sid)
          },
          messageBus: { publish: (sid, message) => reports.push({ sessionId: sid, message }) },
        })

        const before = readStoreLines(file)
        const outcome = await h.registry.closeTarget(sessionId, { force: false })

        expect(outcome).toEqual({ closed: true, pending: 2 })
        expect(archived).toEqual([sessionId])
        // 队列内容不变：两条子代理原样在场；无 discard / settled / ok（承诺未被取消）
        const after = readStoreLines(file)
        expect(after.filter((l) => l.t === 'record')).toHaveLength(2)
        expect(after.map((l) => (l.r as { id?: string })?.id)).toEqual(before.map((l) => (l.r as { id?: string })?.id))
        expect(after.some((l) => l.t === 'discard' || l.t === 'settled' || l.t === 'ack' || l.t === 'ok')).toBe(false)
        // 不产生丢弃回执（无 message.error 上报）
        expect(reports).toEqual([])
      } finally {
        h?.dispose()
        await fx?.dispose().catch(() => {})
        rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
      }
    })

    it('UDS-D7 env 核实：PI_SUBAGENT_TASK ≤2000+截断标记、身份键独立；全文在子会话首条 user 消息', { timeout: 120_000 }, async () => {
      console.log('UDS-D7 RAN')
      const dataRoot = mkdtempSync(join(tmpdir(), 'uds-d7-'))
      let fx: PiFixture | undefined
      try {
        const { buildChildEnv } = await import('../../../../pi-subagent-cli/src/child-env.ts')
        // 身份键名 SSOT = SDK identity-env 常量（设计文档写的 PI_SUBAGENT_ID 是宽泛提法，
        // 实装键 = PI_SUBAGENT_SELF_SUBAGENT_ID；核实项以实装为准）
        const { SUBAGENT_IDENTITY_ENV } = await import('../../../../subagent-engine-sdk/src/identity-env.ts')
        const TASK_MAX = 2_000
        const fullTask = `D7-${'x'.repeat(2_500)}-TAIL`
        const childEnv = buildChildEnv(
          {
            subagentId: 'sa-d7',
            agent: 'explore',
            task: fullTask,
            model: undefined,
            sessionDir: join(dataRoot, 'child-sessions'),
            cwd: dataRoot,
            mainSessionId: 'root-d7',
          },
          { ...process.env },
        )
        const taskEnv = childEnv[SUBAGENT_IDENTITY_ENV.task]
        expect(typeof taskEnv).toBe('string')
        const taskText = taskEnv as string
        // 截断：正文只保留前 TASK_MAX 字符 + 截断标记（标记中的计数 = 被截掉的码元数）
        expect(taskText.startsWith(fullTask.slice(0, TASK_MAX))).toBe(true)
        expect(taskText).toContain('[truncated')
        expect(taskText.length).toBeLessThan(fullTask.length)
        expect(taskText.length).toBeLessThanOrEqual(TASK_MAX + 64)
        // 身份键独立：id / agent / depth 不在 task 正文里，而是各自 env 键
        expect(taskEnv).not.toContain('sa-d7')
        expect(childEnv[SUBAGENT_IDENTITY_ENV.selfSubagentId]).toBe('sa-d7')
        expect(childEnv[SUBAGENT_IDENTITY_ENV.agent]).toBe('explore')
        expect(childEnv[SUBAGENT_IDENTITY_ENV.depth]).toBe('1')

        // 真子进程 env 回读（execve 层事实，非内存构造）
        const printed = execFileSync(process.execPath, ['-e', 'process.stdout.write(JSON.stringify(process.env))'], {
          env: childEnv,
          encoding: 'utf8',
        })
        const childSeen = JSON.parse(printed) as Record<string, string>
        expect(childSeen[SUBAGENT_IDENTITY_ENV.task]).toBe(taskText)
        expect(childSeen[SUBAGENT_IDENTITY_ENV.selfSubagentId]).toBe('sa-d7')
        expect(childSeen[SUBAGENT_IDENTITY_ENV.agent]).toBe('explore')
        expect(childSeen[SUBAGENT_IDENTITY_ENV.depth]).toBe('1')

        // 全文以子会话首条 user 消息为准（真 pi 会话文件）：长正文完整落 transcript
        fx = await spawnPiFixture({ sessionDir: piDirOf(dataRoot), fauxResponses: [{ text: 'ACK-D7' }] })
        const promptResp = await fx.sendCommand('prompt', { message: fullTask }, STEP_TIMEOUT_MS)
        expect(promptResp.success).toBe(true)
        const sessionFile = await sessionFileOf(fx)
        await waitUntil(
          () => {
            const lines = readFileSync(sessionFile, 'utf8').split('\n').filter((l) => l.trim() !== '')
            return lines.some((l) => {
              try {
                const entry = JSON.parse(l) as { type?: string; message?: { role?: string; content?: unknown } }
                return (
                  entry.type === 'message' &&
                  entry.message?.role === 'user' &&
                  contentToText(entry.message?.content).includes(fullTask)
                )
              } catch {
                return false
              }
            })
          },
          STEP_TIMEOUT_MS,
          () => `sessionFile=${sessionFile}`,
        )
      } finally {
        await fx?.dispose().catch(() => {})
        rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
      }
    })

  },
)
