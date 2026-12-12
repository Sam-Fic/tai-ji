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
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionManagerHandler } from '../transport/session-manager-handler.js'
import type { SessionManagerHandlerOptions } from '../transport/session-manager-handler.js'
import { extractSettleOutcomeFor, settleClaimsOnDeath } from '../transport/session-manager-handler.js'
import { createClaimLedger } from '../services/session/notify-claims.js'
import type { ClaimLedger, SettleOutcome } from '../services/session/notify-claims.js'
import { sessionMutationGuard } from '../services/session/session-mutation-guard.js'
import { ArchiveError, ArchiveService } from '../services/archive/archive-service.js'
import { SessionService } from '../services/session/session-service.js'
import { SessionLifecycle } from '../services/session/session-lifecycle.js'
import { scanLedgers } from '../services/archive/archive-paths.js'
import type { SessionDeliveryRegistry } from '../services/session/session-delivery-registry.js'
import type { ISessionService } from '../interfaces.js'
import type { BatchDeleteResult, SessionSummary } from '@taiji/shared'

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
  // DR-1：守卫单例是跨用例共享事实源——断言失败中断未走 finally 时防御性清空，不污染后续用例
  sessionMutationGuard.resetForTests()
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
  /** pending delete 场景：delete 挂在手动 promise 上模拟 destroySession/cascade await 窗口。
   * DR-1：真装配下守卫 acquire/release 在服务层门面（SessionService.delete 内 try/finally）——
   * mock 模拟同一行为：delete 被调时 acquire、手动 release 时配对释放（handler 不再自维护登记）。 */
  function makePendingDeleteOptions(): { opts: SessionManagerHandlerOptions; release: () => void } {
    let release: () => void = () => {}
    const opts = makeMockOptions({
      sessionService: makeMockSessionService({
        getSummary: vi.fn().mockImplementation((sid: string) => (sid === 's1' ? makeSessionSummary({ id: 's1' }) : undefined)),
        delete: vi.fn().mockImplementation((sid: string) => {
          sessionMutationGuard.acquire(sid)
          return new Promise<void>((res) => {
            release = () => {
              sessionMutationGuard.release(sid)
              res()
            }
          })
        }),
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

  it('card-02-2: 变更中窗口内带 notifyId 的 send 被拒且零写入记录（watch 长挂根因关闭）', async () => {
    const { opts, release } = makePendingDeleteOptions()
    const handler = new SessionManagerHandler(opts)
    const deleting = handler.handle('req-del', PARENT, 'delete', { sessionId: 's1' })
    await handler.handle('req-send', PARENT, 'send', { sessionId: 's1', prompt: 'hello', notifyId: VALID_NID })
    expect(respondAt(opts, 0).error).toBe(TARGET_NOT_FOUND_ERROR)
    // 关键断言：claim 未写入记录——窗口内 arm 会被死亡收尾漏掉，watch 将永挂（card-02-2 根因）
    expect(opts.claims!.getClaim(PARENT, VALID_NID)).toBeUndefined()
    // 迟到的 watch 也 fail-closed（查无 claim 即结束，不挂等）
    await handler.handle('req-watch', PARENT, 'watch', { notifyId: VALID_NID })
    expect(respondAt(opts, 1)).toEqual({ reason: 'cancelled' })
    release()
    await deleting
  })

  it('card-03-3: 并发 archive∥delete —— 第二个变更型 action 在门口被拒（互斥）', async () => {
    let releaseArchive: () => void = () => {}
    // DR-1：守卫 acquire 在归档执行体（ArchiveService.archive）——mock 模拟同一行为
    const archive = vi.fn().mockImplementation((sid: string) => {
      sessionMutationGuard.acquire(sid)
      return new Promise<void>((res) => {
        releaseArchive = () => {
          sessionMutationGuard.release(sid)
          res()
        }
      })
    })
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
    // 从未被领取也计入 undeliveredResults（status/list 事实可见；DR-3 语义：此刻 catch-up
    // 未被领取，事实在册）
    expect(opts.claims!.undeliveredCount('s1', PARENT)).toBe(1)
    // 迟到 watch → catch-up 应答真实死亡原因 'deleted'（非 fail-closed 'cancelled' 静默吞通知）
    await handler.handle('req-watch', PARENT, 'watch', { notifyId: VALID_NID })
    expect(respondAt(opts, 1)).toEqual({ reason: 'deleted', sessionId: 's1', deathSeq: 1, fulfillsN: 1 })
    // DR-3：送达成功（respond 成功回执）→ 计数回收——已送达不再计「未送达」，与
    // undeliveredResults 的 not-yet-delivered 声明一致（原断言在应答后仍期望 1，与新语义冲突，
    // 随 DR-3 修复同步调整断言时序）
    expect(opts.claims!.undeliveredCount('s1', PARENT)).toBe(0)
  })

  it('card-08-1: abort 只清发起方自己的 claim——他父债权留给真实收尾链结算（DR-11：settle(\'stopped\') 兑现，非死亡处置）', async () => {
    const NID_A = 'sm-12345678-1234-4234-8234-123456789013'
    const NID_B = 'sm-12345678-1234-4234-8234-123456789014'
    const opts = makeMockOptions()
    const handler = new SessionManagerHandler(opts)
    armSent(opts.claims!, 'parent-a', NID_A, 's1')
    opts.claims!.openWatch('parent-a', NID_A, 'w-a')
    armSent(opts.claims!, 'parent-b', NID_B, 's1') // B 无 watch（工具往返窗口）
    // A 对共享目标 abort（DR-11：abort 只停回合、进程保留——旧测试把它建模成进程死亡、
    // 锚在死亡收尾链上，不实，已改锚真实兑现链）
    await handler.handle('req-abort', 'parent-a', 'abort', { sessionId: 's1' })
    expect(respondAt(opts, 0)).toEqual({ reason: 'cancelled', sessionId: 's1' }) // 只 A 收 cancelled
    expect(opts.claims!.getClaim('parent-a', NID_A)).toBeUndefined()
    // 关键断言：B 的债权零损伤（第三方 abort 不再静默作废他人承诺）
    expect(opts.claims!.getClaim('parent-b', NID_B)?.state).toBe('injected')
    // 真实兑现链（DR-11 回归锚从死亡结算改为真实流程）：agent_settled('stopped') →
    // settle(X,'stopped') 兑现 B 的承诺 → B 迟到 watch 收快照应答（词形 stopped）
    opts.claims!.settle('s1', 'stopped')
    await handler.handle('req-watch-b', 'parent-b', 'watch', { notifyId: NID_B })
    expect(respondAt(opts, 2)).toEqual({ reason: 'stopped', sessionId: 's1', settleSeq: 1, fulfillsN: 1 })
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

  it('DR2-4: stat ENOENT 二分——坏链接归档根（lstat 可见）→ 可操作错误不静默空；lstat 也 ENOENT（从未归档）放行；非 ENOENT stat 失败同错误腿', async () => {
    const dir = makeTempDir('dr24')
    // 腿1：dangling symlink（外置盘未挂载形态）——stat ENOENT 但 lstat 可见 → 错误腿（L6：
    // 修复前静默放行成「无归档」假象）
    const dangling = join(dir, 'dangling-root')
    symlinkSync(join(dir, 'unmounted-target'), dangling)
    const danglingList = vi.fn().mockReturnValue([])
    const danglingOpts = makeMockOptions({
      archiveService: { archiveRoot: dangling, listArchiveEntries: danglingList } as unknown as ArchiveService,
      sessionService: makeMockSessionService({ listPersistedSessions: vi.fn().mockReturnValue([]) }),
    })
    const danglingHandler = new SessionManagerHandler(danglingOpts)
    await danglingHandler.handle('r-1', PARENT, 'list', { includeArchived: true })
    const danglingResp = respondAt(danglingOpts)
    expect(String(danglingResp.error)).toContain('archive storage root is not readable')
    expect(String(danglingResp.error)).toContain('dangling symlink')
    expect(danglingList).not.toHaveBeenCalled() // 不进入静默空扫描
    // 腿2：lstat 也 ENOENT（路径真不存在）= 从未归档的合法空态 → 放行，list 正常走扫描
    const absent = join(dir, 'never-archived-root')
    const absentList = vi.fn().mockReturnValue([])
    const absentOpts = makeMockOptions({
      archiveService: { archiveRoot: absent, listArchiveEntries: absentList } as unknown as ArchiveService,
      sessionService: makeMockSessionService({ listPersistedSessions: vi.fn().mockReturnValue([]) }),
    })
    const absentHandler = new SessionManagerHandler(absentOpts)
    await absentHandler.handle('r-2', PARENT, 'list', { includeArchived: true })
    expect(respondAt(absentOpts).error).toBeUndefined()
    expect(absentList).toHaveBeenCalled()
    // 腿3：非 ENOENT stat 失败（父目录不可搜索 → stat EACCES）→ 错误腿（不静默放行）
    const guarded = join(dir, 'guarded')
    mkdirSync(join(guarded, 'inner-root'), { recursive: true })
    chmodSync(guarded, 0o000)
    try {
      const guardedList = vi.fn().mockReturnValue([])
      const guardedOpts = makeMockOptions({
        archiveService: { archiveRoot: join(guarded, 'inner-root'), listArchiveEntries: guardedList } as unknown as ArchiveService,
        sessionService: makeMockSessionService({ listPersistedSessions: vi.fn().mockReturnValue([]) }),
      })
      const guardedHandler = new SessionManagerHandler(guardedOpts)
      await guardedHandler.handle('r-3', PARENT, 'list', { includeArchived: true })
      expect(String(respondAt(guardedOpts).error)).toContain('archive storage root is not readable')
      expect(guardedList).not.toHaveBeenCalled()
    } finally {
      chmodSync(guarded, 0o755) // 恢复父目录权限，mkdtemp 清理可删
    }
  })
})

// ─── card-07-5 / card-08-2 / card-06-2：记录集短路谓词与桶回收、search 钳位 ─────────────

describe('记录集谓词与输入上界（card-07-5 / card-08-2 / card-06-2）', () => {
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
    // DR-4 收窄：父桶回收只由「父被真删除」触发——settleClaimsOnDeath('delete') 按 cause
    // 传 reclaimParentBuckets:true；进程终局退出（'exit'）不回收（见 DR-4 用例）。
    ledger.clearSession(PARENT, { reclaimParentBuckets: true }) // 父会话被删除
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
    // 内存腿必须短路拒绝（守卫行承重性锚）：扫描面本就不含 btw，若内存腿放行会跌入
    // 磁盘回退全量扫描——断言零扫描调用，使「删除内存腿 btw 判否」在行为上可观察（变异可杀死）
    const lps = sessionService.listPersistedSessions as ReturnType<typeof vi.fn>
    expect(lps.mock.calls.length).toBe(0)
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

// ─── 定向复审 DR-1..DR-8 / DR-11 回归（每条修复一个 test，断言对外可观察行为）────────

describe('定向复审 DR 回归（DR-1..DR-8 / DR-11）', () => {
  /** 与真实 extractSessionOutcome 同构的吞错替身（INVAR-tail-7：读错误不抛，返回 null） */
  const swallowAndNull = (f: string): SettleOutcome => {
    try {
      readFileSync(f, 'utf-8')
    } catch {
      /* 读失败吞掉 */
    }
    return null
  }

  function ledgerWithClaim(): ClaimLedger {
    const ledger = createClaimLedger()
    armSent(ledger, PARENT, VALID_NID, 's1')
    return ledger
  }

  it('DR-1: 守卫引用计数嵌套对称释放；GUI 删除窗口（同一事实源）内 agent send 零写入记录、status 判不存在、并发变更第二者门口互斥', async () => {
    // 腿a：引用计数嵌套（deleteByCwd 批内与并发单删同 id 二次 acquire → 先完成者不提前解除）
    sessionMutationGuard.acquire('gx')
    sessionMutationGuard.acquire('gx')
    expect(sessionMutationGuard.isMutating('gx')).toBe(true)
    sessionMutationGuard.release('gx')
    expect(sessionMutationGuard.isMutating('gx')).toBe(true) // 计数仍 1，窗口未关
    sessionMutationGuard.release('gx')
    expect(sessionMutationGuard.isMutating('gx')).toBe(false)
    // 腿b：GUI 发起的删除窗口（守卫已登记 = GUI session.delete await 中）——handler 查询
    // 同一守卫单例：send 零写入记录（DR-1 修复前 GUI 入口不经 handler，窗口内照常过门写入记录）
    sessionMutationGuard.acquire('s1')
    try {
      const opts = makeMockOptions({
        sessionService: makeMockSessionService({
          getSummary: vi.fn().mockImplementation((sid: string) => (sid === 's1' ? makeSessionSummary({ id: 's1' }) : undefined)),
        }),
      })
      const handler = new SessionManagerHandler(opts)
      await handler.handle('r-send', PARENT, 'send', { sessionId: 's1', prompt: 'hello', notifyId: VALID_NID })
      expect(respondAt(opts, 0).error).toBe(TARGET_NOT_FOUND_ERROR)
      expect(opts.claims!.getClaim(PARENT, VALID_NID)).toBeUndefined() // 零写入记录（watch 永挂根因关闭）
      await handler.handle('r-status', PARENT, 'status', { sessionId: 's1' })
      expect(respondAt(opts, 1)).toEqual({ status: 'not_found', undeliveredResults: 0 })
      // 并发变更型第二者（agent delete）在门口被拒，执行体不被触碰
      await handler.handle('r-del', PARENT, 'delete', { sessionId: 's1' })
      expect(respondAt(opts, 2).error).toBe(TARGET_NOT_FOUND_ERROR)
      expect(opts.sessionService.delete).not.toHaveBeenCalled()
    } finally {
      sessionMutationGuard.release('s1')
    }
    expect(sessionMutationGuard.isMutating('s1')).toBe(false) // 窗口关闭后恢复可寻址
  })

  it('DR-2: settle 前置扩到读链首站 sidecar——sidecar 目录占位（FIFO 同族）绝不进读链', () => {
    const dir = makeTempDir('dr2')
    const sessionFile = join(dir, 'session.jsonl')
    writeFileSync(sessionFile, '{}\n')
    mkdirSync(`${sessionFile}.meta.json`) // sidecar 被目录占位（FIFO 同族；card-05-3 同款替形）
    const ledger = ledgerWithClaim()
    const realRead = vi.fn(() => null)
    expect(extractSettleOutcomeFor(ledger, 's1', { sessionFile }, realRead)).toBe('error')
    expect(realRead).not.toHaveBeenCalled() // 读链未进入（readFileSync 对 FIFO 永久阻塞的构造性防线）
  })

  it('DR-3: 死亡 catch-up 迟到 watch 送达成功 → undelivered 计数回收；失败仍保留（未送达事实不变）', () => {
    // 成功腿：保留项被成功领取（respond 成功回执）→ 事实从「未送达」变「已送达」，计数回收
    const okLedger = createClaimLedger()
    armSent(okLedger, PARENT, VALID_NID, 's1')
    okLedger.onSessionDeath('s1', 'delete') // 无 watch → catch-up 保留 + undelivered +1
    expect(okLedger.undeliveredCount('s1', PARENT)).toBe(1)
    expect(okLedger.onRespond(PARENT, VALID_NID, true)).toBe('deleted')
    expect(okLedger.undeliveredCount('s1', PARENT)).toBe(0)
    expect(okLedger.undeliveredCountForParent(PARENT)).toBe(0)
    // 失败腿：未送达事实保留（发起方可重试 watch，不双计不回收）
    const failLedger = createClaimLedger()
    armSent(failLedger, PARENT, VALID_NID, 's1')
    failLedger.onSessionDeath('s1', 'delete')
    expect(failLedger.onRespond(PARENT, VALID_NID, false)).toBe('noop')
    expect(failLedger.undeliveredCount('s1', PARENT)).toBe(1)
  })

  it('DR-4: 父进程终局退出不回收父键外层桶（孤儿事实保留）；真删除才回收（card-08-2 收窄）', () => {
    const ledger = createClaimLedger()
    ledger.arm({ parentSid: PARENT, notifyId: 'n1', kind: 'claim', sessionId: 't1' })
    // 组合根 exit 事件序：orphanByParent(P)（孤儿事实写入记录）→ 终局发声 → clearSession(P)
    ledger.orphanByParent(PARENT)
    expect(ledger.undeliveredCountForParent(PARENT)).toBe(1)
    // exit 形态（不传 reclaim）：修复前此处把刚写入记录的孤儿事实清零（记录在册计数归零）
    ledger.clearSession(PARENT)
    expect(ledger.undeliveredCount('t1', PARENT)).toBe(1)
    expect(ledger.undeliveredCountForParent(PARENT)).toBe(1)
    // 父真删除（delete 处置，reclaim）→ 桶回收（card-08-2 本意保持）
    ledger.clearSession(PARENT, { reclaimParentBuckets: true })
    expect(ledger.undeliveredCount('t1', PARENT)).toBe(0)
    expect(ledger.undeliveredCountForParent(PARENT)).toBe(0)
  })

  it('DR-5: 可读但损坏的依据（截断尾行）→ 显式失败；合法尾行与空文件仍 completed（既有口径不扩）', () => {
    const dir = makeTempDir('dr5')
    const sessionFile = join(dir, 'session.jsonl')
    const ledger = ledgerWithClaim()
    // 截断尾行（崩溃半写）：可读、无完整 session_end → 修复前 completed（谎报回合完成），现在显式失败
    writeFileSync(sessionFile, '{"type":"user"}\n{"type":"assistant","tex')
    expect(extractSettleOutcomeFor(ledger, 's1', { sessionFile }, swallowAndNull)).toBe('error')
    // 合法尾行（无 session_end 记录）→ null → completed（口径不变，不扩语义）
    writeFileSync(sessionFile, '{"type":"user"}\n{"type":"assistant"}\n')
    expect(extractSettleOutcomeFor(ledger, 's1', { sessionFile }, swallowAndNull)).toBe(null)
    // 空文件（零消息）→ 无非空行 → 校验通过 → null（可读无依据仍 completed）
    writeFileSync(sessionFile, '')
    expect(extractSettleOutcomeFor(ledger, 's1', { sessionFile }, swallowAndNull)).toBe(null)
    // 超长单行（> 64KB 窗口）：行首不在窗口内 → 扩窗重读，不误报损坏
    const bigLine = JSON.stringify({ type: 'big', text: 'y'.repeat(200 * 1024) })
    writeFileSync(sessionFile, `${bigLine}\n`)
    expect(extractSettleOutcomeFor(ledger, 's1', { sessionFile }, swallowAndNull)).toBe(null)
  })

  it('DR-6: symlink→常规 JSONL 照常 settle；链接到目录仍拦；symlink 归档根与簿记照常可读（坏链接/主文件 ENOENT 腿随 DR2-1 收口移出，见 DR2-1 用例）', async () => {
    const dir = makeTempDir('dr6')
    const ledger = ledgerWithClaim()
    // 腿1：链接到常规 JSONL 的 session 文件——修复前 lstat 判非文件每回合误报 failed，现在照常 null
    const real = join(dir, 'real.jsonl')
    writeFileSync(real, '{}\n')
    const link = join(dir, 'linked.jsonl')
    symlinkSync(real, link)
    expect(extractSettleOutcomeFor(ledger, 's1', { sessionFile: link }, swallowAndNull)).toBe(null)
    // 腿3：链接到目录（非常规目标）仍被 stat 捕获 → 显式失败（FIFO 语义不变）
    const dirTarget = join(dir, 'dir-target')
    mkdirSync(dirTarget)
    const linkToDir = join(dir, 'link-to-dir.jsonl')
    symlinkSync(dirTarget, linkToDir)
    expect(extractSettleOutcomeFor(ledger, 's1', { sessionFile: linkToDir }, swallowAndNull)).toBe('error')
    // 腿4：symlink 归档根 → 目录照常放行（修复前 lstat 判非目录误报 not readable）；
    // symlink 簿记（→ 常规文件）照常进扫描列表
    const root = join(dir, 'real-archive-root')
    mkdirSync(join(root, 'bucket'), { recursive: true })
    writeFileSync(
      join(root, 'bucket', 'x.archive.json'),
      JSON.stringify({ sessionId: 'a1', name: 'n', originalFile: 'x.jsonl', cwd: '/w', archivedAt: new Date().toISOString(), rawBytes: 0, status: 'staging', summary: null }),
    )
    const linkedRoot = join(dir, 'linked-archive-root')
    symlinkSync(root, linkedRoot)
    const listArchiveEntries = vi.fn().mockReturnValue([])
    const opts = makeMockOptions({
      archiveService: { archiveRoot: linkedRoot, listArchiveEntries } as unknown as ArchiveService,
      sessionService: makeMockSessionService({ listPersistedSessions: vi.fn().mockReturnValue([]) }),
    })
    const handler = new SessionManagerHandler(opts)
    await handler.handle('r-list', PARENT, 'list', { includeArchived: true })
    expect(respondAt(opts).error).toBeUndefined() // 不再误报 archive storage root is not readable
    expect(listArchiveEntries).toHaveBeenCalled()
    const warn = vi.fn()
    expect(scanLedgers(linkedRoot, warn).length).toBe(1) // symlink 簿记照常扫描
    expect(warn).not.toHaveBeenCalled()
  })

  it('DR-7: ArchiveError（message 含 not found 子串）只透传 code 不改写；非内核词形不误映射；内核精确词形仍映射 + re-list hint', async () => {
    // 腿1：archive 抛 ArchiveError（路径含 "not found" 子串）——修复前被通用映射改写成
    // target session not found + re-list hint 而 code 仍是 archive_io_error（自相矛盾回包）
    const archive = vi.fn().mockRejectedValue(new ArchiveError('archive_io_error', '归档搬移失败: /data/not found dir/x.jsonl (EACCES)'))
    const opts = makeMockOptions({
      archiveService: { archive } as unknown as ArchiveService,
      sessionService: makeMockSessionService({
        getSummary: vi.fn().mockImplementation((sid: string) => (sid === 's1' ? makeSessionSummary({ id: 's1' }) : undefined)),
      }),
    })
    const handler = new SessionManagerHandler(opts)
    await handler.handle('r-arch', PARENT, 'archive', { sessionId: 's1' })
    const resp = respondAt(opts)
    expect(resp.code).toBe('archive_io_error')
    expect(resp.error).not.toBe(TARGET_NOT_FOUND_ERROR) // 原文保留，不被改写
    expect(resp.hint).toBeUndefined() // 不误导 re-list
    // 腿2：send 抛非内核词形（"Model not found:"）→ 原文透传 + unreachable hint（不误导 re-list）
    const opts2 = makeMockOptions({
      delivery: makeMockDelivery({
        getOrCreateDelivery: vi.fn().mockReturnValue({
          sendChecked: vi.fn().mockRejectedValue(new Error('Model not found: p/m')),
          send: vi.fn(),
          flush: vi.fn(),
          depth: vi.fn().mockReturnValue(0),
          dispose: vi.fn(),
        }),
      }),
    })
    const handler2 = new SessionManagerHandler(opts2)
    await handler2.handle('r-send', PARENT, 'send', { sessionId: 's1', prompt: 'x' })
    const resp2 = respondAt(opts2)
    // [DR2-3] 腿2按现行首败回包契约修正（原断言「原文透传」自 wave1 e14e48056 起过期，
    // W4 90227855a 定稿现文案；[E2] 回执改英文 accepted and queued；门控关闭态不收集本
    // 文件致六波未发现，CI 门控开启态必红）：
    // [C02-3/C04-6] 事实驱动语义——原文进原因段 + 已受理留队 + 补投归重放对账，
    // 禁「将自动补投」失真承诺与 retry 话术；hint = 重放接管指引（不误导 re-list）。
    expect(resp2.error).toContain('Model not found: p/m')
    expect(resp2.error).toContain('accepted and queued')
    expect(resp2.error).toContain('replay reconciliation')
    expect(resp2.error).not.toContain('将自动补投')
    expect(resp2.hint).toContain('delivery promise kept in queue')
    expect(resp2.hint).not.toBe(TARGET_NOT_FOUND_HINT)
    expect(resp2.hint).not.toContain('retry')
    // 腿3：内核精确词形（lifecycle delete scanned 抛点）仍映射 + re-list hint（card-01-1 行为保持）
    const opts3 = makeMockOptions({
      sessionService: makeMockSessionService({
        getSummary: vi.fn().mockImplementation((sid: string) => (sid === 's1' ? makeSessionSummary({ id: 's1' }) : undefined)),
        delete: vi.fn().mockRejectedValue(new Error('Session s1 not found')),
      }),
    })
    const handler3 = new SessionManagerHandler(opts3)
    await handler3.handle('r-del', PARENT, 'delete', { sessionId: 's1' })
    expect(respondAt(opts3).error).toBe(TARGET_NOT_FOUND_ERROR)
    expect(respondAt(opts3).hint).toBe(TARGET_NOT_FOUND_HINT)
  })

  it('DR-11: abort 不产生死亡词形——他父 watch 应答 stopped（真实链：agent_settled → settle）', async () => {
    const NID_B = 'sm-12345678-1234-4234-8234-123456789014'
    const opts = makeMockOptions()
    const handler = new SessionManagerHandler(opts)
    armSent(opts.claims!, 'parent-b', NID_B, 's1')
    // 他父发起的 abort（DR-11：只停回合、进程保留——旧注释把它建模成进程死亡，不实）
    await handler.handle('req-abort', 'parent-a', 'abort', { sessionId: 's1' })
    // 真实兑现链：agent_settled('stopped') → settle(X,'stopped')；无死亡事件
    opts.claims!.settle('s1', 'stopped')
    await handler.handle('req-watch', 'parent-b', 'watch', { notifyId: NID_B })
    const payload = respondAt(opts, 1)
    expect(payload.reason).toBe('stopped') // 非 exited/deleted（死亡词形不出现）
    expect(payload.deathSeq).toBeUndefined()
  })
})

// ─── 定向复审第 2 回合 DR2 回归（DR2-1 / DR2-2 / DR2-4；DR2-6 死分支删除无行为变化不设用例）──

describe('定向复审第 2 回合 DR2 回归', () => {
  /** 与真实 extractSessionOutcome 同构的吞错替身（同 DR describe 局部助手，describe 作用域不复用） */
  const swallowAndNull = (f: string): SettleOutcome => {
    try {
      readFileSync(f, 'utf-8')
    } catch {
      /* 读失败吞掉 */
    }
    return null
  }

  function ledgerWithClaim(): ClaimLedger {
    const ledger = createClaimLedger()
    armSent(ledger, PARENT, VALID_NID, 's1')
    return ledger
  }

  /** DR2-2 真挂点替身：原型实例 + 实例级私有域替换（r2-probe.mjs R2-A/C 同构；禁 any → 结构化窄接口） */
  interface FacadeStub {
    lifecycle: { delete: (sessionId: string) => Promise<void> }
    getSummary: (sessionId: string) => SessionSummary | undefined
    listPersistedSessions: () => Array<{ sessions: Array<{ id: string }> }>
    clearSessionOutcome: (sessionId: string) => void
  }

  it('DR2-1: 主文件 stat ENOENT（删除/断链）→ 显式失败不冒充 completed（与 chmod 000 同路；DR-6 只收窄「跟随链接」不豁免失败）', () => {
    const dir = makeTempDir('dr21')
    const ledger = ledgerWithClaim()
    // 腿1：路径从未存在（外部删除形态）——依据在册（claim injected）却读不到 = 失败
    expect(extractSettleOutcomeFor(ledger, 's1', { sessionFile: join(dir, 'deleted.jsonl') }, swallowAndNull)).toBe('error')
    // 腿2：坏链接（stat ENOENT 形态）同路失败——「更不可读」不得反谎报完成（修复前 null）
    const broken = join(dir, 'broken.jsonl')
    symlinkSync(join(dir, 'missing-target'), broken)
    expect(extractSettleOutcomeFor(ledger, 's1', { sessionFile: broken }, swallowAndNull)).toBe('error')
  })

  it('DR2-2a: 真 SessionService 门面 delete 挂点——窗口内 send 零写入记录/status 判不存在，finally 后恢复；reject 路径同释放（删 acquire 即红）', async () => {
    let release!: () => void
    const gate = new Promise<void>((res) => {
      release = res
    })
    const svc = Object.create(SessionService.prototype) as ISessionService
    const stub = svc as unknown as FacadeStub
    stub.lifecycle = { delete: () => gate }
    stub.getSummary = (sid: string) => (sid === 'gx' ? makeSessionSummary({ id: 'gx' }) : undefined)
    stub.listPersistedSessions = () => []
    stub.clearSessionOutcome = () => {} // 窗口关闭后的恢复 send 走到受理尾部清点（mock 同款 no-op）
    const opts = makeMockOptions({ sessionService: svc })
    const handler = new SessionManagerHandler(opts)
    // 真门面 delete（非 mock double）：acquire 在门面同步置位，lifecycle 桩挂起模拟 await 窗口
    const deleting = handler.handle('req-del', PARENT, 'delete', { sessionId: 'gx' })
    expect(sessionMutationGuard.isMutating('gx')).toBe(true)
    await handler.handle('r-send', PARENT, 'send', { sessionId: 'gx', prompt: 'x', notifyId: VALID_NID })
    expect(respondAt(opts, 0).error).toBe(TARGET_NOT_FOUND_ERROR)
    expect(opts.claims!.getClaim(PARENT, VALID_NID)).toBeUndefined() // 零写入记录（watch 永挂根因）
    await handler.handle('r-status', PARENT, 'status', { sessionId: 'gx' })
    expect(respondAt(opts, 1)).toEqual({ status: 'not_found', undeliveredResults: 0 })
    release()
    await deleting
    expect(sessionMutationGuard.isMutating('gx')).toBe(false) // finally 配对释放
    // 恢复可寻址：窗口关闭后 send 正常受理（index 2 = delete 完成回包，send-2 在 index 3）
    await handler.handle('r-send-2', PARENT, 'send', { sessionId: 'gx', prompt: 'x' })
    expect(respondAt(opts, 2)).toEqual({ sessionId: 'gx', deleted: true })
    expect(respondAt(opts, 3)).toEqual({ queued: true, willNotify: false })
    // reject 腿：lifecycle.delete 拒绝 → finally 仍释放（deleteByCwd 批内 catch 依赖此性质）
    const boom = Object.create(SessionService.prototype) as ISessionService
    ;(boom as unknown as FacadeStub).lifecycle = { delete: () => Promise.reject(new Error('Session bx not found')) }
    await boom.delete('bx').catch(() => {})
    expect(sessionMutationGuard.isMutating('bx')).toBe(false)
  })

  it('DR2-2b: 真 SessionLifecycle.deleteByCwd 逐项挂点——批内逐项窗口置位，成功/失败/幂等腿全配对释放（删循环内 acquire 即红）', async () => {
    interface LifecycleRig {
      svc: { getActiveSummaries: () => Array<{ id: string; cwd: string }>; findScannedSession: (id: string) => undefined }
      sessionStore: { scanSessions: (opts: { force: boolean }) => Array<{ id: string; cwd: string }> }
      delete: (id: string) => Promise<void>
      get: () => undefined
      deleteByCwd: (cwd: string) => Promise<BatchDeleteResult>
    }
    const lc = Object.create(SessionLifecycle.prototype) as unknown as LifecycleRig
    const seen: string[] = []
    lc.svc = {
      getActiveSummaries: () => [
        { id: 'da', cwd: '/w' },
        { id: 'db', cwd: '/w' },
        { id: 'dg', cwd: '/w' },
      ],
      findScannedSession: () => undefined,
    }
    lc.sessionStore = { scanSessions: () => [] }
    lc.delete = async (id: string) => {
      // 批内（逐项窗口中）必已置位——DR2-2 修复前该断言对真实链路不成立（mock double 顶替）
      seen.push(`${id}=${sessionMutationGuard.isMutating(id)}`)
      if (id === 'db') throw new Error('EPERM real failure') // 真实失败腿
      if (id === 'dg') throw new Error('Session dg not found') // 批内幂等腿（alreadyGone）
    }
    lc.get = () => undefined
    const res = await lc.deleteByCwd('/w')
    expect(seen).toEqual(['da=true', 'db=true', 'dg=true']) // 逐项窗口覆盖每项（含失败/幂等腿）
    expect(res.deleted).toEqual(['da', 'dg'])
    expect(res.failed.map((f) => f.sessionId)).toEqual(['db'])
    expect(sessionMutationGuard.isMutating('da')).toBe(false)
    expect(sessionMutationGuard.isMutating('db')).toBe(false) // 失败腿 finally 释放
    expect(sessionMutationGuard.isMutating('dg')).toBe(false) // 幂等腿 finally 释放
  })

  it('DR2-2c: 真 ArchiveService.archive 包裹挂点——窗口内 send 零写入记录/status 判不存在，finally（含同步 reject 腿）后恢复（删 acquire 即红）', async () => {
    let releaseArchive!: () => void
    const gate = new Promise<{ sessionId: string }>((res) => {
      releaseArchive = () => res({ sessionId: 'az' })
    })
    interface ArchiveRig {
      archive: (id: string) => Promise<{ sessionId: string }>
      archiveInner: () => Promise<{ sessionId: string }>
    }
    const as = Object.create(ArchiveService.prototype) as unknown as ArchiveRig
    ;(as as unknown as Record<string, unknown>).archiveInner = () => gate
    const opts = makeMockOptions({
      archiveService: as as unknown as ArchiveService,
      sessionService: makeMockSessionService({
        getSummary: vi.fn().mockImplementation((sid: string) => (sid === 'az' ? makeSessionSummary({ id: 'az' }) : undefined)),
      }),
    })
    const handler = new SessionManagerHandler(opts)
    const archiving = handler.handle('req-arch', PARENT, 'archive', { sessionId: 'az' })
    expect(sessionMutationGuard.isMutating('az')).toBe(true) // 包裹层 acquire 在门 1 之前同步置位
    await handler.handle('r-send', PARENT, 'send', { sessionId: 'az', prompt: 'x', notifyId: VALID_NID })
    expect(respondAt(opts, 0).error).toBe(TARGET_NOT_FOUND_ERROR)
    expect(opts.claims!.getClaim(PARENT, VALID_NID)).toBeUndefined()
    await handler.handle('r-status', PARENT, 'status', { sessionId: 'az' })
    expect(respondAt(opts, 1)).toEqual({ status: 'not_found', undeliveredResults: 0 })
    releaseArchive()
    await archiving
    expect(sessionMutationGuard.isMutating('az')).toBe(false)
    // 同步 reject 腿：执行体同步抛（门 1 拒绝形态）→ finally 仍配对释放
    const as2 = Object.create(ArchiveService.prototype) as unknown as ArchiveRig
    ;(as2 as unknown as Record<string, unknown>).archiveInner = () => Promise.reject(new Error('archive_generating gate'))
    await as2.archive('aw').catch(() => {})
    expect(sessionMutationGuard.isMutating('aw')).toBe(false)
  })

  it('DR2-2d: settleClaimsOnDeath 的 cause 接线——delete 回收父键外层桶、exit 不回收（:518 接线锚；直调记录集参数不覆盖本接线）', () => {
    // delete 腿：父桶回收（修复 :518 若改成恒 true/恒 false 本腿即红）
    const del = createClaimLedger()
    del.arm({ parentSid: PARENT, notifyId: 'n1', kind: 'claim', sessionId: 't1' })
    del.orphanByParent(PARENT)
    expect(del.undeliveredCountForParent(PARENT)).toBe(1)
    settleClaimsOnDeath(del, PARENT, 'delete', () => true, () => undefined)
    expect(del.undeliveredCountForParent(PARENT)).toBe(0)
    // exit 腿：同事件孤儿事实不抵消（DR-4 语义保持）
    const exit = createClaimLedger()
    exit.arm({ parentSid: PARENT, notifyId: 'n1', kind: 'claim', sessionId: 't1' })
    exit.orphanByParent(PARENT)
    settleClaimsOnDeath(exit, PARENT, 'exit', () => true, () => undefined)
    expect(exit.undeliveredCountForParent(PARENT)).toBe(1)
  })
})
