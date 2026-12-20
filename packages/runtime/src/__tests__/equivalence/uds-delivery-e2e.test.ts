/**
 * 投递语义统一（unified-delivery-semantics）波 1 真机 e2e —— trunk 组。
 *
 * 形态（docs/acceptance.md「case 命令形态说明·真机行」）：spawn 真实 `pi --mode rpc`
 * 子进程（faux LLM，零网络零 token）+ **真实** SessionDeliveryRegistry / delivery 内核 /
 * 磁盘投递记录（JSONL 落<tmp>）+ 真实会话记录（pi session jsonl）。判据 = 对外可观察结果
 * （投递记录行 / 会话记录条目计数 / 投递回执），不 mock 内部实现当判据。
 *
 * 用例（每条执行时打印 `UDS-<编号> RAN`——`-t` 不命中时 vitest 零执行 exit 0 是唯一假绿源）：
 * - UDS-T1 正常投递：子代理行落盘（payload.content = 正文）→ 会话记录命中 → 重放写 ok
 *   → 受理回执 deliveryId（= 投递条目 id）与子代理行同 id；不双投
 * - UDS-T2 受理后崩（只在内存）：磁盘有子代理、会话记录没有 → kill -9 重启 → 重放补投
 *   恰好一次（会话记录该标记计数 = 1）
 * - UDS-T3 已落会话记录后崩：kill -9 重启 → 重放不补投（计数仍 = 1）+ 写 ok
 * - UDS-T5 目标未挂载：pi 未起时重放 → 跳过、不抛错、不改状态（无 ok、无投递）
 * - UDS-T7 补投不打断在途执行：目标 streaming 中重放 → 该执行正常收尾（stopReason 非
 *   aborted、正文完整送达）→ 补投消息并入下一批（会话记录新 user 条目）
 * - UDS-D1a force close（abort+归档+pending:N；承诺不取消；重放跳过上报）
 * - UDS-D1b 忙时 close{force:false} 拒绝（仍运行、零副作用）
 * - UDS-D1c 无在途执行时 close 立即归档
 * - UDS-D1d close 不清队列（承诺 queued 集合原样保留、无丢弃回执）
 * - UDS-D7 env 核实（非改动项）：子进程 env 的 PI_SUBAGENT_TASK ≤ 2000 字符 + 截断标记、
 *   id/agent/depth 为独立键；全文以子会话首条 user 消息为准（真 pi 会话文件）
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
      outboxStore: memOutboxStore(),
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
    it('UDS-T1 正常投递：子代理行 → 会话记录命中 → 重放写 ok，回执 deliveryId 与记录同 id', { timeout: 150_000 }, async () => {
      console.log('UDS-T1 RAN')
      const dataRoot = mkdtempSync(join(tmpdir(), 'uds-t1-'))
      const MARK = 'UDS-T1-PROBE'
      const DELIVERY_ID = 'u-1a000001-0000-4000-8000-000000000001'
      let fx: PiFixture | undefined
      let h: ReturnType<typeof makePiRegistry> | undefined
      try {
        fx = await spawnPiFixture({ sessionDir: piDirOf(dataRoot), fauxResponses: [{ text: 'ACK-T1' }] })
        const sessionId = (await fx.sendCommand('get_state')).data?.sessionId as string
        expect(sessionId).toBeTruthy()
        const { store, file } = makeStore(dataRoot, 't1')
        h = makePiRegistry({ fx, sessionId, store, cwd: fx.sessionDir })

        // 受理回执：deliveryId = 投递条目 id（v13.1 受理词；同一 id 贯通记录/回执/标记）
        const receipt = h.registry.submit(sessionId, { content: MARK, clientUuid: DELIVERY_ID })
        expect(receipt.clientUuid).toBe(DELIVERY_ID)

        // 子代理行：受理前落盘，payload.content = 正文（含出站裸标记）
        await waitUntil(
          () => readStoreLines(file).some((l) => l.t === 'record' && (l.r as { id?: string })?.id === DELIVERY_ID),
          STEP_TIMEOUT_MS,
          () => `store lines = ${JSON.stringify(readStoreLines(file))}`,
        )
        const recordLine = readStoreLines(file).find((l) => l.t === 'record')!
        const recorded = recordLine.r as { id: string; payload: { content: string } }
        expect(recorded.id).toBe(DELIVERY_ID)
        expect(recorded.payload.content).toContain(MARK)

        // 会话记录命中（真 pi 落盘；标记随正文进 transcript）
        await waitUntil(
          async () => (await transcriptUserTexts(fx!)).some((t) => t.includes(MARK)),
          STEP_TIMEOUT_MS,
          async () => `user entries = ${JSON.stringify(await transcriptUserTexts(fx!))}`,
        )

        // 重放（重启后同一入口）：会话记录命中 → 只标记完成写 ok，不重投。
        // 直达 replayDeliveries：rt.client 已由首投 watchClient 附着（reconcile 形态有
        // 200ms 多触发点合并窗，且 agent_settled 边沿已消费过一次 reconcile）。
        await h.registry.verifyOutboxOnStartup(sessionId)
        await waitUntil(
          () => readStoreLines(file).some((l) => l.t === 'ok' && l.id === DELIVERY_ID),
          STEP_TIMEOUT_MS,
          () => `store lines = ${JSON.stringify(readStoreLines(file))}`,
        )
        // 不双投：会话记录里该标记恰好一条
        expect(await countUserEntriesContaining(fx, MARK)).toBe(1)
        // 记录行仍在（ok 不删承诺行——ok 是可丢加速索引）；同 id 单调累积视作一行
        const subagentIds = readStoreLines(file)
          .filter((l) => l.t === 'record')
          .map((l) => (l.r as { id?: string })?.id)
        expect(new Set(subagentIds)).toEqual(new Set([DELIVERY_ID]))
      } finally {
        h?.dispose()
        await fx?.dispose().catch(() => {})
        rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
      }
    })

    it('UDS-T2 受理后崩（只在内存）：磁盘有子代理、会话记录没有 → kill -9 重启 → 补投恰好一次', { timeout: 180_000 }, async () => {
      console.log('UDS-T2 RAN')
      const dataRoot = mkdtempSync(join(tmpdir(), 'uds-t2-'))
      const MARK = 'UDS-T2-PROBE'
      const DELIVERY_ID = 'u-2a000002-0000-4000-8000-000000000002'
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
        const { store, file } = makeStore(dataRoot, 't2')
        // 受理承诺已落盘（子代理行），但派发前崩溃——这里不投递，直接落子代理（同 persist 形态）
        store.persist({
          id: DELIVERY_ID,
          lane: 'direct',
          payload: { kind: 'text', content: `${MARK}\n<!--taiji:msg:${DELIVERY_ID.replace(/^u-/, '')}-->` },
          intent: 'after-run',
          recordedAt: Date.now(),
          receiptAnchor: 'marker',
        })
        expect((await transcriptUserTexts(fx)).filter((t) => t.includes(MARK))).toEqual([]) // 会话记录里没有（派发前崩）
        fx.kill9()
        await fx.waitForExit()
        fx = undefined

        // 重启（--session 续写同一会话文件）→ 重放以会话记录裁决 miss → 补投
        fx2 = await spawnPiFixture({
          sessionDir: piDirOf(dataRoot),
          session: sessionFile,
          fauxResponses: [{ text: 'ACK-T2-RESTART' }],
        })
        const sessionId2 = (await fx2.sendCommand('get_state')).data?.sessionId as string
        expect(sessionId2).toBe(sessionId)
        h = makePiRegistry({ fx: fx2, sessionId: sessionId2, store, cwd: fx2.sessionDir })
        await h.registry.reconcile(sessionId2, 'pi-restored')

        await waitUntil(
          () => countUserEntriesContaining(fx2!, MARK).then((n) => n >= 1),
          STEP_TIMEOUT_MS,
          async () => `user entries = ${JSON.stringify(await transcriptUserTexts(fx2!))}`,
        )
        // 恰好一次（补投不翻倍）
        expect(await countUserEntriesContaining(fx2, MARK)).toBe(1)
        const subagentIds = readStoreLines(file)
          .filter((l) => l.t === 'record')
          .map((l) => (l.r as { id?: string })?.id)
        expect(new Set(subagentIds)).toEqual(new Set([DELIVERY_ID]))
      } finally {
        h?.dispose()
        await fx?.dispose().catch(() => {})
        await fx2?.dispose().catch(() => {})
        rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
      }
    })

    it('UDS-T3 已落会话记录后崩：kill -9 重启 → 不补投 + 写 ok', { timeout: 180_000 }, async () => {
      console.log('UDS-T3 RAN')
      const dataRoot = mkdtempSync(join(tmpdir(), 'uds-t3-'))
      const MARK = 'UDS-T3-PROBE'
      const DELIVERY_ID = 'u-3a000003-0000-4000-8000-000000000003'
      let fx: PiFixture | undefined
      let fx2: PiFixture | undefined
      let h: ReturnType<typeof makePiRegistry> | undefined
      let h2: ReturnType<typeof makePiRegistry> | undefined
      try {
        fx = await spawnPiFixture({ sessionDir: piDirOf(dataRoot), fauxResponses: [{ text: 'ACK-T3' }] })
        const sessionId = (await fx.sendCommand('get_state')).data?.sessionId as string
        const sessionFile = await sessionFileOf(fx)
        const { store, file } = makeStore(dataRoot, 't3')
        h = makePiRegistry({ fx, sessionId, store, cwd: fx.sessionDir })
        h.registry.submit(sessionId, { content: MARK, clientUuid: DELIVERY_ID })
        await waitUntil(
          async () => (await transcriptUserTexts(fx!)).some((t) => t.includes(MARK)),
          STEP_TIMEOUT_MS,
          async () => `user entries = ${JSON.stringify(await transcriptUserTexts(fx!))}`,
        )
        expect(await countUserEntriesContaining(fx, MARK)).toBe(1)

        // 已落会话记录后崩
        h.dispose()
        h = undefined
        fx.kill9()
        await fx.waitForExit()
        fx = undefined

        // 重启 → 重放：会话记录命中 → 只标记完成写 ok，不重投
        fx2 = await spawnPiFixture({
          sessionDir: piDirOf(dataRoot),
          session: sessionFile,
          fauxResponses: [{ text: 'ACK-T3-RESTART' }],
        })
        const sessionId2 = (await fx2.sendCommand('get_state')).data?.sessionId as string
        console.log(`UDS-T3 restart: id1=${sessionId} id2=${sessionId2} file=${sessionFile}`)
        h2 = makePiRegistry({ fx: fx2, sessionId: sessionId2, store, cwd: fx2.sessionDir })
        // 新版 runtime 尚无句柄：经生产触发点 reconcile('pi-restored') 附着后尾接重放
        await h2.registry.reconcile(sessionId2, 'pi-restored')
        await waitUntil(
          () => readStoreLines(file).some((l) => l.t === 'ok' && l.id === DELIVERY_ID),
          STEP_TIMEOUT_MS,
          () => `store lines = ${JSON.stringify(readStoreLines(file))}`,
        )
        expect(await countUserEntriesContaining(fx2, MARK)).toBe(1) // 不补投
      } finally {
        h?.dispose()
        h2?.dispose()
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

    it('UDS-T7 补投不打断在途执行：目标 streaming 中重放 → 原执行正常收尾且补投并入下一批', { timeout: 180_000 }, async () => {
      console.log('UDS-T7 RAN')
      const dataRoot = mkdtempSync(join(tmpdir(), 'uds-t7-'))
      const MARK = 'UDS-T7-PROBE'
      const DELIVERY_ID = 'u-7a000007-0000-4000-8000-000000000007'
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
        const { store } = makeStore(dataRoot, 't7')
        store.persist({
          id: DELIVERY_ID,
          lane: 'direct',
          payload: { kind: 'text', content: `${MARK}\n<!--taiji:msg:${DELIVERY_ID.replace(/^u-/, '')}-->` },
          intent: 'after-run',
          recordedAt: Date.now(),
          receiptAnchor: 'marker',
        })
        h = makePiRegistry({ fx, sessionId, store, cwd: fx.sessionDir })

        // 长任务（runtime 侧先置位，与 dispatcher 同形态）→ streaming 结构化断言
        applySessionOccupancyTransition(h.view, null, 'dispatching')
        const sendResp = await fx.sendCommand('prompt', { message: 'Count from 1 to 40, one number per line. Do not use any tools.' })
        expect(sendResp.success).toBe(true)
        await fx.waitForEvent((e) => e.type === 'message_start' && e.message?.role === 'assistant', {
          timeoutMs: STEP_TIMEOUT_MS,
        })
        const mid = (await fx.sendCommand('get_state')).data as { isStreaming?: boolean }
        expect(mid.isStreaming, `busy 前提：${JSON.stringify(mid)}`).toBe(true)

        // streaming 中重放（补投）→ 入队不 abort。首次长任务直发 pi、未经 registry，
        // 故这里走生产触发点 reconcile('pi-restored')（ensureActive → watchClient → 重放）
        await h.registry.reconcile(sessionId, 'pi-restored')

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

        // 补投消息并入下一批（会话记录新 user 条目，位于长任务之后）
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

    it('UDS-D1a force close：在跑时 close{force:true} + 1 条 queued 承诺 → abort+归档+{closed:true,pending:1}；承诺不取消；重放跳过并上报未结清', { timeout: 180_000 }, async () => {
      console.log('UDS-D1a RAN')
      const dataRoot = mkdtempSync(join(tmpdir(), 'uds-d1a-'))
      const MARK = 'UDS-D1a-PROBE'
      const DELIVERY_ID = 'u-d1a00001-0000-4000-8000-000000000001'
      const LONG_TASK = Array.from({ length: 60 }, (_, i) => String(i + 1)).join('\n')
      let fx: PiFixture | undefined
      let h: ReturnType<typeof makePiRegistry> | undefined
      try {
        process.env.TAIJI_FAUX_TPS = '20'
        fx = await spawnPiFixture({ sessionDir: piDirOf(dataRoot), fauxResponses: [{ text: LONG_TASK }] })
        const sessionId = (await fx.sendCommand('get_state')).data?.sessionId as string
        const { store, file } = makeStore(dataRoot, 'd1a')
        // 运行日志 1 条 queued：承诺已落盘、未派发（受理后崩/排队的持久形态）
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
          isSessionArchived: (sid) => archived.includes(sid),
          messageBus: { publish: (sid, message) => reports.push({ sessionId: sid, message }) },
        })

        // 在跑：长任务（faux 层流控制造 streaming 窗口）
        applySessionOccupancyTransition(h.view, null, 'dispatching')
        const sendResp = await fx.sendCommand('prompt', { message: 'Count from 1 to 60, one number per line. Do not use any tools.' })
        expect(sendResp.success).toBe(true)
        await fx.waitForEvent((e) => e.type === 'message_start' && e.message?.role === 'assistant', {
          timeoutMs: STEP_TIMEOUT_MS,
        })
        expect(((await fx.sendCommand('get_state')).data as { isStreaming?: boolean }).isStreaming, '在跑前提').toBe(true)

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

        // 承诺不被标记取消：磁盘行零改动（无 discard / settled / ok；子代理仍在）
        const afterClose = readStoreLines(file)
        expect(afterClose.filter((l) => l.t === 'record')).toHaveLength(1)
        expect(afterClose.some((l) => l.t === 'discard')).toBe(false)
        expect(afterClose.some((l) => l.t === 'settled' || l.t === 'ack')).toBe(false)
        expect(afterClose.some((l) => l.t === 'ok')).toBe(false)

        // 再次重放：目标已归档 → 跳过 + 上报「N 条未结清」；不往已归档会话投递
        await h.registry.verifyOutboxOnStartup(sessionId)
        expect(await countUserEntriesContaining(fx, MARK)).toBe(0)
        const unsettled = reports
          .map((r) => String((r.message as { payload?: { message?: unknown } }).payload?.message ?? ''))
          .find((m) => m.includes('未结清'))
        expect(unsettled, `reports=${JSON.stringify(reports)}`).toBeTruthy()
        expect(unsettled).toContain('1 条投递未结清')
        expect(unsettled).toContain('未自动取消')
        // 重放零改动（不写 ok / 不取消承诺）
        const afterReplay = readStoreLines(file)
        expect(afterReplay.filter((l) => l.t === 'record')).toHaveLength(1)
        expect(afterReplay.some((l) => l.t === 'ok' || l.t === 'discard')).toBe(false)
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

    // ── [v13.1 E档 波6] R 组：message_manage 撤回/编辑（真机，真 pi + 真投递记录 + 真编排）──

    it('UDS-R1 pending 层撤回：排队承诺 revoke → {layer:"pending",revoked:true}；投递记录有终局；会话记录从未出现该文本', { timeout: 120_000 }, async () => {
      console.log('UDS-R1 RAN')
      const dataRoot = mkdtempSync(join(tmpdir(), 'uds-r1-'))
      const MARK = 'UDS-R1-PROBE'
      const DELIVERY_ID = 'u-1a0000f1-0000-4000-8000-000000000001'
      let fx: PiFixture | undefined
      let h: ReturnType<typeof makePiRegistry> | undefined
      try {
        fx = await spawnPiFixture({ sessionDir: piDirOf(dataRoot), fauxResponses: [{ text: 'ACK-R1' }] })
        const sessionId = (await fx.sendCommand('get_state')).data?.sessionId as string
        const { store, file } = makeStore(dataRoot, 'r1')
        h = makePiRegistry({ fx, sessionId, store, cwd: fx.sessionDir })
        await h.registry.reconcile(sessionId, 'pi-restored') // 附着（locate 经 rt.client 读会话记录）
        const manage = h.manage

        // 前提：压缩持有 → 排队（未落会话记录）
        applySessionOccupancyTransition(h.view, null, 'compacting-start')
        h.registry.submit(sessionId, { content: MARK, clientUuid: DELIVERY_ID })
        await waitUntil(
          () => readStoreLines(file).some((l) => l.t === 'record' && (l.r as { id?: string })?.id === DELIVERY_ID),
          STEP_TIMEOUT_MS,
          () => `store lines = ${JSON.stringify(readStoreLines(file))}`,
        )
        expect((await transcriptUserTexts(fx)).some((t) => t.includes(MARK))).toBe(false)
        const locate = await h.registry.locateEntry(sessionId, { deliveryId: DELIVERY_ID })
        expect(locate?.layer).toBe('pending')

        const reply = await manage.manageMessage(sessionId, { action: 'revoke', deliveryId: DELIVERY_ID })
        expect(reply).toEqual({ action: 'revoked', layer: 'pending', revoked: true, content: MARK })

        // 投递记录有终局 + 耐久 discard 行 + 折叠层移除（重启视角：新实例 loadAll 不见该承诺）
        const lines = readStoreLines(file)
        expect(lines.some((l) => (l.t === 'settled' || l.t === 'ack') && l.id === DELIVERY_ID)).toBe(true)
        expect(lines.some((l) => l.t === 'discard' && l.id === DELIVERY_ID)).toBe(true)
        const refolded = createDiskDeliveryStore({
          fs: { existsSync, mkdirSync, readFileSync, appendFileSync },
          dir: join(dataRoot, 'records-r1'),
          file,
          log: () => {},
        })
        expect(refolded.loadAll().records).toHaveLength(0)

        // 放行 + 重放双触：会话记录中从未出现该文本
        applySessionOccupancyTransition(h.view, null, 'compacting-end')
        h.registry.notifyHoldRelease(sessionId)
        await h.registry.verifyOutboxOnStartup(sessionId)
        await waitUntil(
          async () => (await fx!.sendCommand('get_state', {}, STEP_TIMEOUT_MS)).success === true,
          5_000,
          () => 'settle window',
        )
        expect(await countUserEntriesContaining(fx, MARK)).toBe(0)
      } finally {
        h?.dispose()
        await fx?.dispose().catch(() => {})
        rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
      }
    })

    it('UDS-R2 pending 层编辑耐久：未落会话记录时 edit → kill -9 重启回放出**新** payload（id 不变，旧文本不复活）', { timeout: 180_000 }, async () => {
      console.log('UDS-R2 RAN')
      const dataRoot = mkdtempSync(join(tmpdir(), 'uds-r2-'))
      const OLD = 'UDS-R2-OLD-TEXT'
      const NEW = 'UDS-R2-NEW-TEXT'
      const DELIVERY_ID = 'u-2a0000f2-0000-4000-8000-000000000002'
      let fx: PiFixture | undefined
      let fx2: PiFixture | undefined
      let h: ReturnType<typeof makePiRegistry> | undefined
      let h2: ReturnType<typeof makePiRegistry> | undefined
      try {
        fx = await spawnPiFixture({ sessionDir: piDirOf(dataRoot), fauxResponses: [{ text: 'ACK-R2-SEED' }] })
        const sessionId = (await fx.sendCommand('get_state')).data?.sessionId as string
        // 先落 seed 回合：pi 的 session 文件首个 user 消息才落盘，--session 重启语义才成立
        await fx.sendCommand('prompt', { message: 'UDS-R2-SEED' })
        await fx.waitForEvent((e) => e.type === 'agent_end', { timeoutMs: STEP_TIMEOUT_MS })
        const sessionFile = await sessionFileOf(fx)
        const { store, file } = makeStore(dataRoot, 'r2')
        h = makePiRegistry({ fx, sessionId, store, cwd: fx.sessionDir })
        await h.registry.reconcile(sessionId, 'pi-restored') // 先附着（重放不得看见 OLD 记录）

        // 受理后崩前态：磁盘承诺在盘（未终局）、会话记录无该文本
        store.persist({
          id: DELIVERY_ID,
          lane: 'direct',
          payload: { kind: 'text', content: `${OLD}\n<!--taiji:msg:${DELIVERY_ID.replace(/^u-/, '')}-->` },
          intent: 'after-run',
          recordedAt: Date.now(),
          receiptAnchor: 'marker',
        })
        expect((await transcriptUserTexts(fx)).filter((t) => t.includes(OLD) || t.includes(NEW))).toEqual([])

        // 未落会话记录时 edit：同 id 覆盖耐久（rev 生效）
        const reply = await h.manage.manageMessage(sessionId, { action: 'edit', deliveryId: DELIVERY_ID, content: NEW })
        expect(reply).toEqual({ action: 'edited', layer: 'pending', rev: 1 })
        const edited = readStoreLines(file)
          .filter((l) => l.t === 'record')
          .map((l) => l.r as { id: string; payload: { content: string }; meta?: { rev?: number } })
          .at(-1)
        expect(edited?.id).toBe(DELIVERY_ID)
        expect(edited?.payload.content).toContain(NEW)
        expect(edited?.payload.content).not.toContain(OLD)
        expect(edited?.meta?.rev).toBe(1)

        // kill -9 重启（--session 续写同一会话文件）→ 重放以会话记录裁决 miss → 补投新 payload
        h.dispose()
        h = undefined
        fx.kill9()
        await fx.waitForExit()
        fx = undefined
        fx2 = await spawnPiFixture({
          sessionDir: piDirOf(dataRoot),
          session: sessionFile,
          fauxResponses: [{ text: 'ACK-R2-RESTART' }],
        })
        const sessionId2 = (await fx2.sendCommand('get_state')).data?.sessionId as string
        expect(sessionId2).toBe(sessionId)
        h2 = makePiRegistry({ fx: fx2, sessionId: sessionId2, store, cwd: fx2.sessionDir })
        await h2.registry.reconcile(sessionId2, 'pi-restored')
        await waitUntil(
          async () => (await transcriptUserTexts(fx2!)).some((t) => t.includes(NEW)),
          STEP_TIMEOUT_MS,
          async () => `user entries = ${JSON.stringify(await transcriptUserTexts(fx2!))}`,
        )
        expect(await countUserEntriesContaining(fx2, NEW)).toBe(1)
        expect(await countUserEntriesContaining(fx2, OLD)).toBe(0) // 旧文本从未落会话记录
        const subagentIds = readStoreLines(file)
          .filter((l) => l.t === 'record')
          .map((l) => (l.r as { id?: string })?.id)
        expect(new Set(subagentIds)).toEqual(new Set([DELIVERY_ID])) // id 不变
      } finally {
        h?.dispose()
        h2?.dispose()
        await fx?.dispose().catch(() => {})
        await fx2?.dispose().catch(() => {})
        rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
      }
    })

    it('UDS-R3 landed 层撤回（managed）：{layer:"landed",revoked:true,content}；leaf 移到目标父节点；目标及其后离开活跃链（文件仍完整）', { timeout: 150_000 }, async () => {
      console.log('UDS-R3 RAN')
      const dataRoot = mkdtempSync(join(tmpdir(), 'uds-r3-'))
      const MARK = 'UDS-R3-PROBE'
      const DELIVERY_ID = 'u-3a0000f3-0000-4000-8000-000000000003'
      let fx: PiFixture | undefined
      let h: ReturnType<typeof makePiRegistry> | undefined
      try {
        fx = await spawnPiFixture({
          sessionDir: piDirOf(dataRoot),
          extensions: [HOST_INTERNALS_PATH], // managed 目标：__taiji_nav__ 注册方在场
          fauxResponses: [{ text: 'ACK-R3' }, { text: 'ACK-R3-AFTER' }],
        })
        const sessionId = (await fx.sendCommand('get_state')).data?.sessionId as string
        const { store } = makeStore(dataRoot, 'r3')
        h = makePiRegistry({ fx, sessionId, store, cwd: fx.sessionDir })
        await h.registry.reconcile(sessionId, 'pi-restored')

        // 目标落会话记录 + 一条“目标之后”的后续回合（活跃链：root → target → after）
        h.registry.submit(sessionId, { content: MARK, clientUuid: DELIVERY_ID })
        await waitUntil(
          async () => (await transcriptUserTexts(fx!)).some((t) => t.includes(MARK)),
          STEP_TIMEOUT_MS,
          async () => `user entries = ${JSON.stringify(await transcriptUserTexts(fx!))}`,
        )
        await fx.sendCommand('prompt', { message: 'UDS-R3 after message' }, STEP_TIMEOUT_MS)
        await fx.waitForEvent((e) => e.type === 'agent_end', { timeoutMs: STEP_TIMEOUT_MS })

        const locate = await h.registry.locateEntry(sessionId, { deliveryId: DELIVERY_ID })
        expect(locate?.layer).toBe('landed')
        const treeClient = {
          getEntries: async () => {
            const resp = await fx!.sendCommand('get_entries', {}, STEP_TIMEOUT_MS)
            return { data: resp.data }
          },
        } as unknown as IPiEngine
        const before = await readTreeSnapshot(treeClient)
        expect(before).not.toBeNull()
        const locatedEntry = locate?.layer === 'landed' ? before!.byId.get(locate.entryId) : undefined
        expect(locatedEntry).toBeDefined()
        const beforeChain = walkActiveChain(before!)
        expect(beforeChain.ids.has(locate?.layer === 'landed' ? locate.entryId : '')).toBe(true)

        const reply = await h.manage.manageMessage(sessionId, { action: 'revoke', deliveryId: DELIVERY_ID })
        expect(reply).toEqual({ action: 'revoked', layer: 'landed', revoked: true, content: locate?.layer === 'landed' ? locate.content : '' })

        // 树回退三断言（真 pi get_entries；pi navigateTree 语义 = leaf 移到目标父节点，
        // 经一条 LabelEntry 锚实现——新 leaf 为该 label 条目，其 parentId 即目标父节点）：
        // 目标及其后离开活跃链；文件仍完整。
        const after = await readTreeSnapshot(treeClient as IPiEngine)
        expect(after).not.toBeNull()
        const targetId = locate?.layer === 'landed' ? locate.entryId : ''
        const newLeaf = after!.leafId !== null ? after!.byId.get(after!.leafId) : undefined
        expect(newLeaf?.parentId).toBe(locatedEntry?.parentId ?? null) // leaf 落在目标父节点下（label 锚）
        const afterChain = walkActiveChain(after!)
        expect(afterChain.ids.has(targetId)).toBe(false)
        expect(afterChain.ids.has(locatedEntry?.parentId ?? '')).toBe(true)
        expect(after!.byId.has(targetId)).toBe(true) // 文件仍完整（被撤条目仍在文件）
        expect(await countUserEntriesContaining(fx, MARK)).toBe(1) // 文件条目仍在（不抹除历史）
      } finally {
        h?.dispose()
        await fx?.dispose().catch(() => {})
        rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
      }
    })

    it('UDS-R4 能力不足显式声明：无导航通道（无 host-internals）→ {unsupported:"tree-navigation"}；零“追加忽略句”假装成功', { timeout: 120_000 }, async () => {
      console.log('UDS-R4 RAN')
      const dataRoot = mkdtempSync(join(tmpdir(), 'uds-r4-'))
      const MARK = 'UDS-R4-PROBE'
      const DELIVERY_ID = 'u-4a0000f4-0000-4000-8000-000000000004'
      let fx: PiFixture | undefined
      let h: ReturnType<typeof makePiRegistry> | undefined
      try {
        // 无 extensions：pi 裸进程无 __taiji_nav__ 命令（无导航通道形态）
        fx = await spawnPiFixture({ sessionDir: piDirOf(dataRoot), fauxResponses: [{ text: 'ACK-R4' }] })
        const sessionId = (await fx.sendCommand('get_state')).data?.sessionId as string
        const { store } = makeStore(dataRoot, 'r4')
        h = makePiRegistry({ fx, sessionId, store, cwd: fx.sessionDir })
        await h.registry.reconcile(sessionId, 'pi-restored')
        h.registry.submit(sessionId, { content: MARK, clientUuid: DELIVERY_ID })
        await waitUntil(
          async () => (await transcriptUserTexts(fx!)).some((t) => t.includes(MARK)),
          STEP_TIMEOUT_MS,
          async () => `user entries = ${JSON.stringify(await transcriptUserTexts(fx!))}`,
        )
        const entriesBefore = (await fx.sendCommand('get_entries', {}, STEP_TIMEOUT_MS)).data as { entries?: unknown[] }

        const reply = await h.manage.manageMessage(sessionId, { action: 'revoke', deliveryId: DELIVERY_ID })
        expect(reply).toEqual({ unsupported: 'tree-navigation' })

        // 不假装成功：会话记录零新条目（无追加忽略句）、目标原文仍在
        const entriesAfter = (await fx.sendCommand('get_entries', {}, STEP_TIMEOUT_MS)).data as { entries?: unknown[] }
        expect(entriesAfter.entries?.length).toBe(entriesBefore.entries?.length)
        expect(await countUserEntriesContaining(fx, MARK)).toBe(1)
      } finally {
        h?.dispose()
        await fx?.dispose().catch(() => {})
        rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
      }
    })

    it('UDS-R5 rewind 前置：目标在跑时 revoke 已落消息 → {revoked:false,error:"busy"}；不杀在途执行', { timeout: 180_000 }, async () => {
      console.log('UDS-R5 RAN')
      const dataRoot = mkdtempSync(join(tmpdir(), 'uds-r5-'))
      const MARK = 'UDS-R5-PROBE'
      const DELIVERY_ID = 'u-5a0000f5-0000-4000-8000-000000000005'
      const LONG_TASK = Array.from({ length: 60 }, (_, i) => String(i + 1)).join('\n')
      let fx: PiFixture | undefined
      let h: ReturnType<typeof makePiRegistry> | undefined
      try {
        process.env.TAIJI_FAUX_TPS = '20'
        fx = await spawnPiFixture({ sessionDir: piDirOf(dataRoot), fauxResponses: [{ text: 'ACK-R5' }, { text: LONG_TASK }] })
        const sessionId = (await fx.sendCommand('get_state')).data?.sessionId as string
        const { store } = makeStore(dataRoot, 'r5')
        h = makePiRegistry({ fx, sessionId, store, cwd: fx.sessionDir })
        await h.registry.reconcile(sessionId, 'pi-restored')

        // 目标已落会话记录（idle 投递）+ 等 MARK 回合落定（否则长任务 prompt 被拒）
        h.registry.submit(sessionId, { content: MARK, clientUuid: DELIVERY_ID })
        await waitUntil(
          async () => (await transcriptUserTexts(fx!)).some((t) => t.includes(MARK)),
          STEP_TIMEOUT_MS,
          async () => `user entries = ${JSON.stringify(await transcriptUserTexts(fx!))}`,
        )
        await fx.waitForEvent((e) => e.type === 'agent_end', { timeoutMs: STEP_TIMEOUT_MS })

        // 目标在跑（长任务 streaming 窗口）
        applySessionOccupancyTransition(h.view, null, 'dispatching')
        await fx.sendCommand('prompt', { message: 'Count from 1 to 60, one number per line. Do not use any tools.' })
        await fx.waitForEvent((e) => e.type === 'message_start' && e.message?.role === 'assistant', { timeoutMs: STEP_TIMEOUT_MS })
        expect(((await fx.sendCommand('get_state')).data as { isStreaming?: boolean }).isStreaming, '在跑前提').toBe(true)

        const reply = await h.manage.manageMessage(sessionId, { action: 'revoke', deliveryId: DELIVERY_ID })
        expect(reply).toEqual({ revoked: false, error: 'busy' })

        // 不杀在途执行：长任务正常收尾（stopReason 非 aborted）+ 目标原文仍在
        const end = await fx.waitForEvent(
          (e) => e.type === 'message_end' && e.message?.role === 'assistant' && contentToText(e.message?.content).includes('60'),
          { timeoutMs: STEP_TIMEOUT_MS },
        )
        expect((end.message as { stopReason?: string } | undefined)?.stopReason ?? 'stop').not.toBe('aborted')
        expect(await countUserEntriesContaining(fx, MARK)).toBe(1)
      } finally {
        delete process.env.TAIJI_FAUX_TPS
        h?.dispose()
        await fx?.dispose().catch(() => {})
        rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
      }
    })
  },
)
