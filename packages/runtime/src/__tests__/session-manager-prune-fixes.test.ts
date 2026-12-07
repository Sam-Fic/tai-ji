/**
 * session-free-interconnect 修剪波次修复升格单测（runtime 侧 17 条发现，prune-fixes-runtime
 * 报告的回归锚）。每条修复一个 test，test 名以发现 id 开头（reproCmd 以 `-t "<发现 id>"`
 * 单点触发；card-07-1 注释腿的 reproCmd 是 rg 断言，不在本文件）。
 *
 * 断言口径：对外可观察行为（回包 / watch 应答 / undelivered 计数 / 注入替身是否被触碰），
 * 不断言内部标记位。替身模式复用 session-manager-handler.test.ts 的装配（mock
 * ISessionService / delivery + 真 ClaimLedger）。
 *
 * 文件含 mkdtemp 真文件系统协作用例（card-05-1/2/3/4/07-3 的读失败/非常规文件形态必须
 * 真文件承载）→ 按 test-guard/integration-fs-pool.json 门控：默认单测档不收集，
 * TAIJI_TEST_INTEGRATION=1 时真跑（reproCmd 已带）。所有临时目录 mkdtemp 自隔离。
 */
import { afterEach } from 'vitest'
import { describe, expect, it, vi } from 'vitest'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionManagerHandler } from '../transport/session-manager-handler.js'
import type { SessionManagerHandlerOptions } from '../transport/session-manager-handler.js'
import { extractSettleOutcomeFor, settleClaimsOnDeath } from '../transport/session-manager-handler.js'
import { createClaimLedger } from '../services/session/notify-claims.js'
import type { ClaimLedger, SettleOutcome } from '../services/session/notify-claims.js'
import { scanLedgers } from '../services/archive/archive-paths.js'
import type { SessionDeliveryRegistry } from '../services/session/session-delivery-registry.js'
import type { ArchiveService } from '../services/archive/archive-service.js'
import type { ISessionService } from '../interfaces.js'
import type { SessionSummary } from '@taiji/shared'

const PARENT = 'sid-parent'
const VALID_NID = 'sm-12345678-1234-4234-8234-123456789012'
const TARGET_NOT_FOUND_ERROR = 'target session not found'
const TARGET_NOT_FOUND_HINT =
  'the id is unknown, deleted, or archived — re-list with list_sessions instead of retrying the same id'

function makeMockSessionService(overrides: Partial<ISessionService> = {}): ISessionService {
  return {
    create: vi.fn(),
    sendMessage: vi.fn(),
    getHistory: vi.fn(),
    getSummary: vi.fn().mockImplementation(() => makeSessionSummary({ id: 's1' })),
    listPersistedSessions: vi.fn().mockReturnValue([]),
    abort: vi.fn().mockResolvedValue(undefined),
    delete: vi.fn().mockResolvedValue(undefined),
    clearSessionOutcome: vi.fn(),
    getRpcClient: vi.fn(),
    getActiveSessionIds: vi.fn(),
    getSession: vi.fn().mockReturnValue(undefined),
    ...overrides,
  } as unknown as ISessionService
}

function makeMockDelivery(overrides: Partial<SessionDeliveryRegistry> = {}): SessionDeliveryRegistry {
  return {
    getOrCreateDelivery: vi.fn().mockReturnValue({
      sendChecked: vi.fn().mockResolvedValue(undefined),
      send: vi.fn(),
      flush: vi.fn(),
      depth: vi.fn().mockReturnValue(0),
      dispose: vi.fn(),
    }),
    sendDirect: vi.fn().mockResolvedValue(undefined),
    dispose: vi.fn(),
    disposeAll: vi.fn(),
    ...overrides,
  } as unknown as SessionDeliveryRegistry
}

const spawnedLedgers: ClaimLedger[] = []

function makeMockOptions(overrides: Partial<SessionManagerHandlerOptions> = {}): SessionManagerHandlerOptions {
  const claims = overrides.claims ?? createClaimLedger()
  spawnedLedgers.push(claims)
  return {
    sessionService: makeMockSessionService(),
    delivery: makeMockDelivery(),
    sendExtensionUiResponse: vi.fn(() => true),
    broadcastSessionList: vi.fn(),
    claims,
    ...overrides,
    // claims 覆盖后仍登记同一实例（above spread 不重复登记）
  }
}

afterEach(() => {
  while (spawnedLedgers.length > 0) spawnedLedgers.pop()!.dispose()
})

function makeSessionSummary(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 's1',
    label: 'test-label',
    cwd: '/test/cwd',
    status: 'active',
    lastActiveAt: Date.now(),
    spawnSource: 'agent',
    parentAgentSessionId: PARENT,
    ...overrides,
  }
}

function respondAt(opts: SessionManagerHandlerOptions, call = 0): Record<string, unknown> {
  const mock = opts.sendExtensionUiResponse as ReturnType<typeof vi.fn>
  return JSON.parse(mock.mock.calls[call]![2] as string) as Record<string, unknown>
}

/** mkdtemp 自隔离临时目录登记（afterEach 统一清理；chmod 000 目录由用例自行恢复权限后再删） */
const tempDirs: string[] = []
function makeTempDir(tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), `sfi-prune-${tag}-`))
  tempDirs.push(dir)
  return dir
}
afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

/** 真 ledger 上 arm+受理回执（send 形态） */
function armSent(ledger: ClaimLedger, parentSid: string, notifyId: string, sessionId: string): void {
  expect(ledger.arm({ parentSid, notifyId, kind: 'claim', sessionId })).toEqual({ ok: true })
  expect(ledger.markInjected(parentSid, notifyId)).toBe(true)
}

// ─── card-03-2 / card-02-2 / card-03-3：变更中守卫（delete/archive await 窗口）─────────

describe('变更中守卫（card-03-2 / card-02-2 / card-03-3）', () => {
  /** pending delete 场景：delete 挂在手动 promise 上模拟 destroySession/cascade await 窗口 */
  function makePendingDeleteOptions(): { opts: SessionManagerHandlerOptions; release: () => void } {
    let release: () => void = () => {}
    const opts = makeMockOptions({
      sessionService: makeMockSessionService({
        getSummary: vi.fn().mockImplementation((sid: string) => (sid === 's1' ? makeSessionSummary({ id: 's1' }) : undefined)),
        delete: vi.fn().mockImplementation(() => new Promise<void>((res) => { release = res })),
      }),
    })
    return { opts, release: () => release() }
  }

  it('card-03-2: delete 死亡收尾 await 窗口内，新 send 在门口被拒、status 判不存在；窗口关闭恢复可寻址', async () => {
    const { opts, release } = makePendingDeleteOptions()
    const handler = new SessionManagerHandler(opts)
    const deleting = handler.handle('req-del', PARENT, 'delete', { sessionId: 's1' })
    // await 窗口内：send 在存在性门口被拒（统一 TARGET_NOT_FOUND 文案），delivery 不被触碰
    await handler.handle('req-send', PARENT, 'send', { sessionId: 's1', prompt: 'hello' })
    expect(respondAt(opts, 0).error).toBe(TARGET_NOT_FOUND_ERROR)
    expect(respondAt(opts, 0).hint).toBe(TARGET_NOT_FOUND_HINT)
    expect(opts.delivery.getOrCreateDelivery).not.toHaveBeenCalled()
    // status 同窗判不存在（变更中 → not_found）
    await handler.handle('req-status', PARENT, 'status', { sessionId: 's1' })
    expect(respondAt(opts, 1)).toEqual({ status: 'not_found', undeliveredResults: 0 })
    // 窗口关闭后恢复可寻址
    release()
    await deleting
    await handler.handle('req-send-2', PARENT, 'send', { sessionId: 's1', prompt: 'hello' })
    // index 2 = delete 完成回包；send-2 在 index 3
    expect(respondAt(opts, 2)).toEqual({ sessionId: 's1', deleted: true })
    expect(respondAt(opts, 3)).toEqual({ queued: true, willNotify: false })
  })

  it('card-02-2: 变更中窗口内带 notifyId 的 send 被拒且零入账（watch 长挂根因关闭）', async () => {
    const { opts, release } = makePendingDeleteOptions()
    const handler = new SessionManagerHandler(opts)
    const deleting = handler.handle('req-del', PARENT, 'delete', { sessionId: 's1' })
    await handler.handle('req-send', PARENT, 'send', { sessionId: 's1', prompt: 'hello', notifyId: VALID_NID })
    expect(respondAt(opts, 0).error).toBe(TARGET_NOT_FOUND_ERROR)
    // 关键断言：claim 未入账——窗口内 arm 会被死亡收尾漏掉，watch 将永挂（card-02-2 根因）
    expect(opts.claims!.getClaim(PARENT, VALID_NID)).toBeUndefined()
    // 迟到的 watch 也 fail-closed（查无 claim 即结束，不挂等）
    await handler.handle('req-watch', PARENT, 'watch', { notifyId: VALID_NID })
    expect(respondAt(opts, 1)).toEqual({ reason: 'cancelled' })
    release()
    await deleting
  })

  it('card-03-3: 并发 archive∥delete —— 第二个变更型 action 在门口被拒（互斥）', async () => {
    let releaseArchive: () => void = () => {}
    const archive = vi.fn().mockImplementation(() => new Promise<void>((res) => { releaseArchive = res }))
    const opts = makeMockOptions({
      archiveService: { archive } as unknown as ArchiveService,
      sessionService: makeMockSessionService({
        getSummary: vi.fn().mockImplementation((sid: string) => (sid === 's1' ? makeSessionSummary({ id: 's1' }) : undefined)),
      }),
    })
    const handler = new SessionManagerHandler(opts)
    const archiving = handler.handle('req-arch', PARENT, 'archive', { sessionId: 's1' })
    await handler.handle('req-del', PARENT, 'delete', { sessionId: 's1' })
    // 第二个变更型 action 在门口被拒：统一文案 + 执行体不被触碰
    expect(respondAt(opts, 0).error).toBe(TARGET_NOT_FOUND_ERROR)
    expect(opts.sessionService.delete).not.toHaveBeenCalled()
    expect(archive).toHaveBeenCalledTimes(1) // 在途 archive 不受扰
    releaseArchive()
    await archiving
  })
})

// ─── card-03-1 / card-08-1 / card-01-2：死亡 catch-up 与 abort 语义 ──────────────────

describe('死亡 catch-up 与 abort 语义（card-03-1 / card-08-1 / card-01-2）', () => {
  it('card-03-1: send 回包→watch 之间目标死亡——迟到 watch 走 catch-up 拿真实死亡原因，undelivered 事实可见', async () => {
    const opts = makeMockOptions({
      sessionService: makeMockSessionService({
        getSummary: vi.fn().mockImplementation((sid: string) => (sid === 's1' ? makeSessionSummary({ id: 's1' }) : undefined)),
      }),
    })
    const handler = new SessionManagerHandler(opts)
    // send 受理（queued + willNotify=true）；extension 尚未开 watch（跨一次 LLM 工具往返）
    await handler.handle('req-send', PARENT, 'send', { sessionId: 's1', prompt: 'hello', notifyId: VALID_NID })
    expect(respondAt(opts, 0)).toEqual({ queued: true, willNotify: true })
    // 窗口内目标被删除：死亡收尾（真实链 = delete 死亡处置汇聚点 settleClaimsOnDeath('delete')）
    settleClaimsOnDeath(opts.claims!, 's1', 'delete', handler.watchRespond, () => undefined)
    // 迟到 watch → catch-up 应答真实死亡原因 'deleted'（非 fail-closed 'cancelled' 静默吞通知）
    await handler.handle('req-watch', PARENT, 'watch', { notifyId: VALID_NID })
    expect(respondAt(opts, 1)).toEqual({ reason: 'deleted', sessionId: 's1', deathSeq: 1, fulfillsN: 1 })
    // 从未被领取也计入 undeliveredResults（status/list 事实可见）
    expect(opts.claims!.undeliveredCount('s1', PARENT)).toBe(1)
  })

  it('card-08-1: abort 只清发起方自己的 claim——他父债权留给真实死亡收尾结算', async () => {
    const NID_A = 'sm-12345678-1234-4234-8234-123456789013'
    const NID_B = 'sm-12345678-1234-4234-8234-123456789014'
    const opts = makeMockOptions()
    const handler = new SessionManagerHandler(opts)
    armSent(opts.claims!, 'parent-a', NID_A, 's1')
    opts.claims!.openWatch('parent-a', NID_A, 'w-a')
    armSent(opts.claims!, 'parent-b', NID_B, 's1') // B 无 watch（工具往返窗口）
    // A 对共享目标 abort
    await handler.handle('req-abort', 'parent-a', 'abort', { sessionId: 's1' })
    expect(respondAt(opts, 0)).toEqual({ reason: 'cancelled', sessionId: 's1' }) // 只 A 收 cancelled
    expect(opts.claims!.getClaim('parent-a', NID_A)).toBeUndefined()
    // 关键断言：B 的债权零损伤（第三方 abort 不再静默作废他人承诺）
    expect(opts.claims!.getClaim('parent-b', NID_B)?.state).toBe('injected')
    // 目标因 abort 死亡 → 真实死亡收尾按真实 cause 兑现 B 的承诺（index 1 = abort 成功回包）
    settleClaimsOnDeath(opts.claims!, 's1', 'exit', handler.watchRespond, () => undefined)
    await handler.handle('req-watch-b', 'parent-b', 'watch', { notifyId: NID_B })
    expect(respondAt(opts, 2)).toEqual({ reason: 'exited', sessionId: 's1', deathSeq: 1, fulfillsN: 1 })
  })

  it('card-01-2: abort 动作失败 → 调用方收错误、债权零损伤（副作用后置，先 abort 后 claims）', async () => {
    const opts = makeMockOptions({
      sessionService: makeMockSessionService({
        // client 缺席窗口：dispatcher abort 抛内核原文
        abort: vi.fn().mockRejectedValue(new Error('Session s1 not found')),
      }),
    })
    const handler = new SessionManagerHandler(opts)
    armSent(opts.claims!, PARENT, VALID_NID, 's1')
    opts.claims!.openWatch(PARENT, VALID_NID, 'w-1')
    await handler.handle('req-abort', PARENT, 'abort', { sessionId: 's1' })
    // 失败则调用方收错误（card-07-2 映射），债权不动、无 cancel respond
    expect(respondAt(opts, 0).error).toBe(TARGET_NOT_FOUND_ERROR)
    expect(opts.claims!.getClaim(PARENT, VALID_NID)?.state).toBe('injected')
    expect(opts.claims!.undeliveredCount('s1', PARENT)).toBe(0)
  })
})

// ─── card-05-1 / card-05-2 / card-05-3：settle 读链 fail-visible ────────────────────

describe('settle 读链 fail-visible（card-05-1 / card-05-2 / card-05-3）', () => {
  /** 对齐 sessionStore.extractSessionOutcome 的吞错语义（INVAR-tail-7：读错误不抛，返回 null） */
  const swallowAndNull = (f: string): SettleOutcome => {
    try {
      readFileSync(f, 'utf-8')
    } catch {
      /* 读失败吞掉（真实 extractSessionOutcome 对 EACCES 等同形） */
    }
    return null
  }

  function ledgerWithClaim(): ClaimLedger {
    const ledger = createClaimLedger()
    armSent(ledger, PARENT, VALID_NID, 's1')
    return ledger
  }

  it('card-05-1: settle 依据读失败（chmod 000）→ 显式失败不冒充 completed；可读无依据仍 completed', () => {
    const dir = makeTempDir('05-1')
    const sessionFile = join(dir, 'session.jsonl')
    writeFileSync(sessionFile, '{}\n')
    const ledger = ledgerWithClaim()
    chmodSync(sessionFile, 0o000)
    // 读失败（开放探测 EACCES）→ 显式失败词形（通知报 failed），不是 completed
    expect(extractSettleOutcomeFor(ledger, 's1', { sessionFile }, swallowAndNull)).toBe('error')
    // 对照：可读且确无依据 → null（genuine 无依据仍映射 completed，口径不变）
    chmodSync(sessionFile, 0o644)
    expect(extractSettleOutcomeFor(ledger, 's1', { sessionFile }, swallowAndNull)).toBe(null)
  })

  it('card-05-2: 提取链抛错（目录占位 EISDIR / 提取器 throw）→ fail-visible 失败，不再穿透滞留', () => {
    const dir = makeTempDir('05-2')
    const ledger = ledgerWithClaim()
    // 形态①：session 文件被目录占位（EISDIR 家族）——lstat 前置判非常规 → 显式失败
    const dirAsFile = join(dir, 'session.jsonl')
    mkdirSync(dirAsFile)
    expect(extractSettleOutcomeFor(ledger, 's1', { sessionFile: dirAsFile }, swallowAndNull)).toBe('error')
    // 形态②：常规文件 + 提取链抛错——异常在提取裁决点收口为显式失败，不穿透订阅者链
    const regular = join(dir, 'ok.jsonl')
    writeFileSync(regular, '{}\n')
    const throwing = vi.fn(() => {
      throw new Error('EISDIR: illegal operation on a directory, read')
    })
    expect(extractSettleOutcomeFor(ledger, 's1', { sessionFile: regular }, throwing)).toBe('error')
  })

  it('card-05-3: 非常规文件绝不进入读链——settle 读不触碰注入读函数；归档簿记扫描 warn+跳过不阻塞', () => {
    const dir = makeTempDir('05-3')
    const ledger = ledgerWithClaim()
    // settle 腿：目录占位 sessionFile（与 FIFO 同走 isFile 前置——非常规一律不进读链，
    // 杜绝 openSync/readFileSync 永久阻塞且无超时兜底的形态）
    const dirAsFile = join(dir, 'session.jsonl')
    mkdirSync(dirAsFile)
    const realRead = vi.fn((f: string): SettleOutcome => {
      readFileSync(f, 'utf-8') // 若前置失效，读目录抛 EISDIR（FIFO 形态则是永久阻塞）
      return null
    })
    expect(extractSettleOutcomeFor(ledger, 's1', { sessionFile: dirAsFile }, realRead)).toBe('error')
    expect(realRead).not.toHaveBeenCalled() // 读链未进入（FIFO 挂起主线程的构造性防线）
    // 归档簿记扫描腿：桶内 *.archive.json 被目录占位 → warn + 跳过 + 空列表，绝不阻塞
    const root = join(dir, 'archive')
    const bucket = join(root, 'bucket')
    mkdirSync(bucket, { recursive: true })
    mkdirSync(join(bucket, 'x.archive.json'))
    const warn = vi.fn()
    expect(scanLedgers(root, warn)).toEqual([])
    expect(warn.mock.calls.some((c) => String(c[0]).includes('非常规文件'))).toBe(true)
  })
})

// ─── card-05-4 / card-07-3：归档根可读性前置（不静默降级成「无归档」假象）──────────────

describe('归档根可读性前置（card-05-4 / card-07-3）', () => {
  function makeUnreadableRoot(): { dir: string; root: string; restore: () => void } {
    const dir = makeTempDir('05-4')
    const root = join(dir, 'archive-root')
    mkdirSync(root)
    chmodSync(root, 0o000)
    return { dir, root, restore: () => chmodSync(root, 0o700) }
  }

  function makeListOptions(root: string): { opts: SessionManagerHandlerOptions; listArchiveEntries: ReturnType<typeof vi.fn> } {
    const listArchiveEntries = vi.fn().mockReturnValue([])
    const opts = makeMockOptions({
      archiveService: { archiveRoot: root, listArchiveEntries } as unknown as ArchiveService,
      sessionService: makeMockSessionService({ listPersistedSessions: vi.fn().mockReturnValue([]) }),
    })
    return { opts, listArchiveEntries }
  }

  it('card-05-4: 归档根不可读 → list includeArchived 可操作错误（不静默呈现无归档假象）', async () => {
    const { root, restore } = makeUnreadableRoot()
    try {
      const { opts, listArchiveEntries } = makeListOptions(root)
      const handler = new SessionManagerHandler(opts)
      await handler.handle('req-1', PARENT, 'list', { includeArchived: true })
      const response = respondAt(opts)
      expect(String(response.error)).toContain('archive storage root is not readable')
      expect(listArchiveEntries).not.toHaveBeenCalled() // 前置检查拦截，不进入静默空扫描
    } finally {
      restore()
    }
  })

  it('card-07-3: 归档根 readdir EACCES（scanLedgers 静默空形态）→ handler 前置检查显式报错', async () => {
    const { root, restore } = makeUnreadableRoot()
    try {
      // archive-service 语义未改（对照）：根不可读时 scanLedgers 仍静默空、零 warn——
      // 「不可读」与「从未归档」的区分职责由 handler 前置检查承担
      const warn = vi.fn()
      expect(scanLedgers(root, warn)).toEqual([])
      expect(warn).not.toHaveBeenCalled()
      // handler 侧：includeArchived 不再静默呈现「无归档」
      const { opts, listArchiveEntries } = makeListOptions(root)
      const handler = new SessionManagerHandler(opts)
      await handler.handle('req-1', PARENT, 'list', { includeArchived: true })
      expect(String(respondAt(opts).error)).toContain('archive storage root is not readable')
      expect(listArchiveEntries).not.toHaveBeenCalled()
    } finally {
      restore()
    }
  })
})

// ─── card-07-5 / card-08-2 / card-06-2：账本短路谓词与桶回收、search 钳位 ─────────────

describe('账本谓词与输入上界（card-07-5 / card-08-2 / card-06-2）', () => {
  it('card-07-5: 短路谓词只计在途可兑现 claim——已结算/吸收态不触发 outcome 重读', () => {
    const dir = makeTempDir('07-5')
    const sessionFile = join(dir, 'session.jsonl')
    writeFileSync(sessionFile, '{}\n')
    const ledger = createClaimLedger()
    const readOutcome = vi.fn(() => 'done' as SettleOutcome)
    // 已结算保留记录（fulfilled 无 watch）：不触发重读
    armSent(ledger, PARENT, VALID_NID, 's1')
    ledger.settle('s1', 'done')
    expect(extractSettleOutcomeFor(ledger, 's1', { sessionFile }, readOutcome)).toBe(null)
    expect(readOutcome).not.toHaveBeenCalled()
    // 吸收态（orphaned）：同理零重读（父死亡后目标每回合 agent_settled 不再白读盘）
    ledger.arm({ parentSid: PARENT, notifyId: 'nid-2', kind: 'claim', sessionId: 's1' })
    ledger.orphanByParent(PARENT)
    expect(extractSettleOutcomeFor(ledger, 's1', { sessionFile }, readOutcome)).toBe(null)
    expect(readOutcome).not.toHaveBeenCalled()
    // 在途 injected：照常读
    ledger.arm({ parentSid: PARENT, notifyId: 'nid-3', kind: 'claim', sessionId: 's1' })
    ledger.markInjected(PARENT, 'nid-3')
    expect(extractSettleOutcomeFor(ledger, 's1', { sessionFile }, readOutcome)).toBe('done')
    expect(readOutcome).toHaveBeenCalledTimes(1)
  })

  it('card-08-2: 父会话删除后 undeliveredByParent 外层桶同步回收（身份键滞留面关闭）', () => {
    const ledger = createClaimLedger()
    ledger.arm({ parentSid: PARENT, notifyId: 'n1', kind: 'claim', sessionId: 't1' })
    ledger.arm({ parentSid: PARENT, notifyId: 'n2', kind: 'claim', sessionId: 't2' })
    ledger.orphanByParent(PARENT)
    expect(ledger.undeliveredCountForParent(PARENT)).toBe(2)
    ledger.clearSession(PARENT) // 父会话被删除
    expect(ledger.undeliveredCountForParent(PARENT)).toBe(0)
    expect(ledger.undeliveredCount('t1', PARENT)).toBe(0)
    expect(ledger.undeliveredCount('t2', PARENT)).toBe(0)
  })

  it('card-06-2: search 串钳位到 200 字符（截断即语义）；超大串不进扫描面匹配', async () => {
    const labeled = makeSessionSummary({ id: 'target-1', label: 'x'.repeat(200) + 'TAIL' })
    const opts = makeMockOptions({
      sessionService: makeMockSessionService({
        listPersistedSessions: vi.fn().mockReturnValue([{ cwd: '/w', sessions: [labeled] }]),
      }),
    })
    const handler = new SessionManagerHandler(opts)
    // 252 字符 search：未钳位则匹配不到（needle 长于 label），钳位后前 200 字符命中
    await handler.handle('req-1', PARENT, 'list', { search: 'x'.repeat(200) + 'TAIL-extra' })
    const found = respondAt(opts) as { sessions: Array<{ id: string }>; total: number }
    expect(found.total).toBe(1)
    expect(found.sessions[0]!.id).toBe('target-1')
    // 1MB search：钳位后无命中，不报错不崩溃
    await handler.handle('req-2', PARENT, 'list', { search: 'y'.repeat(1_000_000) })
    expect((respondAt(opts, 1) as { total: number }).total).toBe(0)
  })
})

// ─── card-06-1 / card-01-1 / card-07-2 / card-05-6：存在性判定与文案映射 ─────────────

describe('btw 边界与文案映射（card-06-1 / card-01-1 / card-07-2 / card-05-6）', () => {
  it('card-06-1: surface===btw 活跃线——按 id 寻址 action 全部判不存在（R5：旁路线不可被操作）', async () => {
    const btwSummary = makeSessionSummary({ id: 'btw-1', surface: 'btw' })
    const deleteFn = vi.fn().mockResolvedValue(undefined)
    const abortFn = vi.fn().mockResolvedValue(undefined)
    const archive = vi.fn().mockResolvedValue(undefined)
    const sessionService = makeMockSessionService({
      getSummary: vi.fn().mockImplementation((sid: string) => (sid === 'btw-1' ? btwSummary : undefined)),
      listPersistedSessions: vi.fn().mockReturnValue([]), // 扫描面不含 btw（scanner 只列 sidebar）
      delete: deleteFn,
      abort: abortFn,
    })
    const opts = makeMockOptions({ sessionService, archiveService: { archive } as unknown as ArchiveService })
    const handler = new SessionManagerHandler(opts)
    await handler.handle('r-status', PARENT, 'status', { sessionId: 'btw-1' })
    expect(respondAt(opts, 0)).toEqual({ status: 'not_found', undeliveredResults: 0 })
    await handler.handle('r-send', PARENT, 'send', { sessionId: 'btw-1', prompt: 'x' })
    expect(respondAt(opts, 1).error).toBe(TARGET_NOT_FOUND_ERROR)
    await handler.handle('r-hist', PARENT, 'history', { sessionId: 'btw-1' })
    expect(respondAt(opts, 2).error).toBe(TARGET_NOT_FOUND_ERROR)
    await handler.handle('r-abort', PARENT, 'abort', { sessionId: 'btw-1' })
    expect(respondAt(opts, 3).error).toBe(TARGET_NOT_FOUND_ERROR)
    await handler.handle('r-del', PARENT, 'delete', { sessionId: 'btw-1' })
    expect(respondAt(opts, 4).error).toBe(TARGET_NOT_FOUND_ERROR)
    await handler.handle('r-arch', PARENT, 'archive', { sessionId: 'btw-1' })
    expect(respondAt(opts, 5).error).toBe(TARGET_NOT_FOUND_ERROR)
    // 执行体全部不被触碰
    expect(deleteFn).not.toHaveBeenCalled()
    expect(abortFn).not.toHaveBeenCalled()
    expect(archive).not.toHaveBeenCalled()
    expect(opts.delivery.getOrCreateDelivery).not.toHaveBeenCalled()
  })

  it('card-01-1: 门后目标消失——内核 not-found 原文不进回包，统一映射 + re-list hint', async () => {
    // send 腿：gate 通过后 restore 抛点原文（session-lifecycle restore 形态）
    const sendRejected = makeMockDelivery({
      getOrCreateDelivery: vi.fn().mockReturnValue({
        sendChecked: vi.fn().mockRejectedValue(
          new Error('Persisted session s1 not found — 该会话无已保存内容（进程在首次保存前退出），请新建会话'),
        ),
        send: vi.fn(),
        flush: vi.fn(),
        depth: vi.fn().mockReturnValue(0),
        dispose: vi.fn(),
      }),
    })
    const opts = makeMockOptions({ delivery: sendRejected })
    const handler = new SessionManagerHandler(opts)
    await handler.handle('req-send', PARENT, 'send', { sessionId: 's1', prompt: 'hello' })
    const sendResponse = respondAt(opts)
    expect(sendResponse.error).toBe(TARGET_NOT_FOUND_ERROR)
    expect(sendResponse.hint).toBe(TARGET_NOT_FOUND_HINT)
    expect(JSON.stringify(sendResponse)).not.toContain('Persisted session') // 原文不进回包
    // delete 腾腿：delete 执行体抛「Session X not found」内核形态
    const optsDel = makeMockOptions({
      sessionService: makeMockSessionService({
        delete: vi.fn().mockRejectedValue(new Error('Session s1 not found (不在内存 Map 且磁盘无主文件，无归档对象)')),
      }),
    })
    const handlerDel = new SessionManagerHandler(optsDel)
    await handlerDel.handle('req-del', PARENT, 'delete', { sessionId: 's1' })
    const delResponse = respondAt(optsDel)
    expect(delResponse.error).toBe(TARGET_NOT_FOUND_ERROR)
    expect(delResponse.hint).toBe(TARGET_NOT_FOUND_HINT)
    expect(JSON.stringify(delResponse)).not.toContain('不在内存 Map')
  })

  it('card-07-2: abort 在 client 缺席窗口——dispatcher 内部文案不泄露', async () => {
    const opts = makeMockOptions({
      sessionService: makeMockSessionService({
        abort: vi.fn().mockRejectedValue(new Error('Session s1 not found')),
      }),
    })
    const handler = new SessionManagerHandler(opts)
    await handler.handle('req-abort', PARENT, 'abort', { sessionId: 's1' })
    const response = respondAt(opts)
    expect(response.error).toBe(TARGET_NOT_FOUND_ERROR)
    expect(JSON.stringify(response)).not.toContain('Session s1 not found') // dispatcher 原文不外泄
  })

  it('card-05-6: history/abort/delete/archive 的 not-found 回包带 re-list hint（与 send 对齐）', async () => {
    const opts = makeMockOptions({
      archiveService: { archive: vi.fn() } as unknown as ArchiveService,
      sessionService: makeMockSessionService({
        getSummary: vi.fn().mockReturnValue(undefined),
        listPersistedSessions: vi.fn().mockReturnValue([]),
      }),
    })
    const handler = new SessionManagerHandler(opts)
    await handler.handle('r-hist', PARENT, 'history', { sessionId: 'ghost' })
    expect(respondAt(opts, 0)).toEqual({ error: TARGET_NOT_FOUND_ERROR, hint: TARGET_NOT_FOUND_HINT })
    await handler.handle('r-abort', PARENT, 'abort', { sessionId: 'ghost' })
    expect(respondAt(opts, 1)).toEqual({ error: TARGET_NOT_FOUND_ERROR, hint: TARGET_NOT_FOUND_HINT })
    await handler.handle('r-del', PARENT, 'delete', { sessionId: 'ghost' })
    expect(respondAt(opts, 2)).toEqual({ error: TARGET_NOT_FOUND_ERROR, hint: TARGET_NOT_FOUND_HINT })
    await handler.handle('r-arch', PARENT, 'archive', { sessionId: 'ghost' })
    expect(respondAt(opts, 3)).toEqual({ error: TARGET_NOT_FOUND_ERROR, hint: TARGET_NOT_FOUND_HINT })
  })
})
