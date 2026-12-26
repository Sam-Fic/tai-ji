/** @real-impl src/infra/pi/pi-paths.ts, src/infra/pi/session-file-utils.ts, src/infra/pi/session-store.ts, src/services/message-bus/message-bus.ts, src/services/session-history.ts, src/services/session/attachment-store.ts, src/services/session/background-task-reaper.ts, src/services/session/chat-log-budgets.ts, src/services/session/event-interpreter-inflight-tracker.ts, src/services/session/file-log-service.ts, src/services/session/session-leaf-verify.ts, src/services/session/tail-reader-file.ts, src/services/session/tail-reader-registry.ts, src/services/session/tail-reader-scan.ts, src/services/session/tail-reader-snapshot.ts, src/services/session/tail-reader.ts, src/transport/session-message-handler.ts */
/**
 * session 扫描 / 尾读器 / 后台任务收殓真 IO 测试（P5 落盘，bucket B57 part 2）。
 *
 * 机械合并产物：各来源节以基名 describe 包裹（顶层声明随节下沉，避免重名冲突）。
 * 源文件保持原位不删（清理由收尾任务统一做）。
 */
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import { InflightTracker, MESSAGE_START_KIND } from '../event-interpreter-inflight-tracker.js'
import { TailReader, type TailReaderDeps, type TailReaderSnapshot } from '../tail-reader.js'
import { TailReaderRegistry } from '../tail-reader-registry.js'
import { FileLogService, buildFileLogSnapshotView } from '../file-log-service.js'
import { initializeTailFile, scanTailLine, TAIL_READ_INLINE_MAX_BYTES } from '../tail-reader-file.js'
import { scanTailFileChunk } from '../tail-reader-scan.js'
import { readSegmentsSidecarSync } from '../tail-reader-snapshot.js'
import { CHAT_LOG_SNAPSHOT_FILE_CHANGES_BUDGET_BYTES, SEGMENTS_SIDECAR_MAX_ENTRIES } from '../chat-log-budgets.js'
import { verifySessionLeafAfterReply } from '../session-leaf-verify.js'
import { SessionMessageHandler, type SessionHandlerContext } from '../../../transport/session-message-handler.js'
import { MessageBus } from '../../message-bus/message-bus.js'
import { AttachmentStore } from '../attachment-store.js'
import type { BackgroundTaskRegistryEntry } from '@zhushanwen/extension-protocol'
import { type BackgroundTaskReapResult, type BackgroundTaskReapDeps, getSessionRegistryPath, reapSessionBackgroundTasks, reapAllSessionsBackgroundTasks, logReapSummary } from '../background-task-reaper.js'
import { getHistoryTailFromFile } from '../../session-history.js'
import { invalidateScanDirCache, _resetSessionMetaCacheForTest } from '../../../infra/pi/session-file-utils.js'
import { PiSessionStore } from '../../../infra/pi/session-store.js'

/**
 * BackgroundTaskReaper（registry 路径契约 / 触发面 A/B / logReapSummary / registry 读写错误分支）合并测试。
 *
 * 来源（各来源节以基名 describe 包裹，节内顶层 hook/helper/mock 随节下沉）：
 * - background-task-reaper.test.ts
 * - background-task-reaper-summary.test.ts
 * - background-task-reaper-primitives.test.ts
 *
 * 运行：cd packages/runtime && TAIJI_SKIP_REAL_PI=1 npx vitest run src/services/session/__tests__/background-task-reaper.test.ts
 */


const fsMock = vi.hoisted(() => ({
  existsSync: vi.fn(),
  readFileSync: vi.fn(),
  writeFileSync: vi.fn(),
  renameSync: vi.fn(),
  unlinkSync: vi.fn(),
  readdirSync: vi.fn(),
  actual: null as unknown as typeof import('node:fs'),
}))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  fsMock.actual = actual
  // 工厂内即设默认委托：被测模块图（含 load 期）任何 fs 调用都先拿到真实行为
  fsMock.existsSync.mockImplementation(actual.existsSync)
  fsMock.readFileSync.mockImplementation(actual.readFileSync)
  fsMock.writeFileSync.mockImplementation(actual.writeFileSync)
  fsMock.renameSync.mockImplementation(actual.renameSync)
  fsMock.unlinkSync.mockImplementation(actual.unlinkSync)
  fsMock.readdirSync.mockImplementation(actual.readdirSync)
  return {
    ...actual,
    existsSync: fsMock.existsSync,
    readFileSync: fsMock.readFileSync,
    writeFileSync: fsMock.writeFileSync,
    renameSync: fsMock.renameSync,
    unlinkSync: fsMock.unlinkSync,
    readdirSync: fsMock.readdirSync,
  }
})

// ── 合并的 pi-paths mock（源 test/session-history-force.test.ts：默认委托真实实现，路径解析用例内覆写）──
// 部分 mock（importOriginal 保留全部导出）：pi-settings-store 经 pi-provider-store
// 依赖 getSettingsPath 等，缺导出会导致模块初始化失败。
const pathsMock = vi.hoisted(() => ({ getSessionsDir: vi.fn<() => string | undefined>(() => undefined) }))
vi.mock('../../../infra/pi/pi-paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../infra/pi/pi-paths.js')>()
  return {
    ...actual,
    getSessionsDir: () => pathsMock.getSessionsDir() ?? actual.getSessionsDir(),
  }
})

// ======================================================================
// ← src/services/session/__tests__/tail-reader-prune-wave2.test.ts
// ======================================================================

describe('tail-reader-prune-wave2', () => {
/**
 * prune wave 2 回归（.run/prune-findings.json wave=2 条目的仓内锁定）：
 * A3-1 / A1-1 / A1-3 / A2-2 / A2-3 / A2-4 / A3-2 / B5-3 / B5-5 / B6-2 / B6-3 /
 * C7-2 / C7-4 / C7-9。mutation 锚 = 各源文件 PRUNE2-*-GUARD / PRUNE2-*- 标记注释。
 */

let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'taiji-tail-prune-wave2-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  vi.restoreAllMocks()
})

const SID = 'sess-prune-wave2'

function line(value: unknown): string {
  return `${JSON.stringify(value)}\n`
}

function headerLine(id: string): string {
  return JSON.stringify({ type: 'session', version: 3, id, timestamp: 't', cwd: root })
}

function messageEntry(id: string, parentId: string | null, role: string, text: string): Record<string, unknown> {
  return { type: 'message', id, parentId, timestamp: 't', message: { role, content: [{ type: 'text', text }], timestamp: 1 } }
}

function makeReader(file: string, overrides: Partial<TailReaderDeps> = {}): { reader: TailReader; sent: ServerFrame[]; pushed: TailReaderSnapshot[] } {
  const sent: ServerFrame[] = []
  const pushed: TailReaderSnapshot[] = []
  const deps: TailReaderDeps = {
    resolveFile: () => file,
    send: (_sid, frame) => { sent.push(frame) },
    pushSnapshot: (_sid, snapshot) => { pushed.push(snapshot) },
    instance: 'prune-wave2-test',
    isActive: () => true,
    ...overrides,
  }
  return { reader: new TailReader(SID, deps), sent, pushed }
}

type ServerFrame = { type: string; payload?: unknown }

function confirmedIds(sent: ServerFrame[]): string[] {
  return sent
    .filter((frame) => frame.type === 'message.entry_appended')
    .map((frame) => String((frame.payload as { entryId?: unknown } | undefined)?.entryId))
}

describe('prune wave2 · A3-1 非法 UTF-8 字节行（字节空间切行）', () => {
  it('坏行按普通行确认，游标恒在真实 EOF，下一拍零误判重启', () => {
    const file = join(root, 'drift.jsonl')
    writeFileSync(file, line(headerLine(SID)) + line(messageEntry('e1', null, 'user', 'q')))
    const { reader, sent, pushed } = makeReader(file)
    reader.tick()
    const badLine = Buffer.concat([
      Buffer.from('{"type":"custom","customType":"prune.attack","data":{"v":"', 'utf8'),
      Buffer.from([0xff]),
      Buffer.from('"},"id":"bad","parentId":"e1","timestamp":"t"}\n', 'utf8'),
    ])
    appendFileSync(file, Buffer.concat([badLine, Buffer.from(line({ type: 'custom', customType: 'prune.attack', data: { tag: 'right-after' }, id: 'after-bad', parentId: 'bad', timestamp: 't' }), 'utf8')]))
    reader.tick()
    expect(confirmedIds(sent)).toEqual(['bad', 'after-bad'])
    expect(pushed.length).toBe(0)
    // 记录在坏行确认之后登记（afterOrdinal 高于确认前沿）：下一拍「无新字节」时必须在场——
    // 旧缺陷会在这一拍误判整读重置并清空它们。
    reader.observeFrame({ type: 'message.notice', payload: { key: 'n-1', kind: 'skill', text: 'held notice' } } as never)
    expect(reader.snapshot().notices.length).toBe(1)
    const realSize = statSync(file).size
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    reader.dump()
    expect(reader.dump().cursor).toBe(realSize)
    expect(reader.pathVersion.n).toBe(0)
    expect(warnSpy.mock.calls.some((call) => String(call[0]).includes('file identity changed'))).toBe(false)
    expect(reader.snapshot().notices.length).toBe(1)
    warnSpy.mockRestore()
  })

  it('坏行之后已落盘的 pi 正常行照常确认（不从半截读起、不误报畸形跳过）', () => {
    const file = join(root, 'drift2.jsonl')
    writeFileSync(file, line(headerLine(SID)) + line(messageEntry('e1', null, 'user', 'q')))
    const { reader, sent, pushed } = makeReader(file)
    reader.tick()
    const badLine = Buffer.concat([
      Buffer.from('{"type":"custom","customType":"prune.attack","data":{"v":"', 'utf8'),
      Buffer.from([0xff]),
      Buffer.from('"},"id":"bad","parentId":"e1","timestamp":"t"}\n', 'utf8'),
    ])
    appendFileSync(file, Buffer.concat([badLine, Buffer.from(line({ type: 'custom', customType: 'prune.attack', data: { tag: 'right-after' }, id: 'after-bad', parentId: 'bad', timestamp: 't' }), 'utf8')]))
    reader.tick()
    appendFileSync(file, line({ type: 'custom', customType: 'prune.attack', data: { tag: 'next-pi-entry' }, id: 'z1', parentId: 'after-bad', timestamp: 't' }))
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    reader.tick()
    reader.tick()
    expect(confirmedIds(sent)).toContain('z1')
    expect(warnSpy.mock.calls.some((call) => String(call[0]).includes('malformed JSON skipped'))).toBe(false)
    expect(pushed.length).toBe(0)
    expect(reader.dump().cursor).toBe(statSync(file).size)
    warnSpy.mockRestore()
  })
})

describe('prune wave2 · 叶子核对（游标失效显式处理，猜链回退已删）', () => {
  function forgedHarness(existing: string): { service: FileLogService; registry: TailReaderRegistry; file: string } {
    const file = join(root, `forged-${Math.random().toString(36).slice(2)}.jsonl`)
    writeFileSync(file, existing)
    const registry = new TailReaderRegistry({ resolveFile: () => file, send: () => {}, instance: 'prune-wave2-test', isActive: () => true })
    return { service: new FileLogService({ tailReaders: registry }), registry, file }
  }

  it('文件尾是 pi 叶子祖先 → 不判导航（fileTailIsAncestor 单条判定，零重广播）', async () => {
    const { service } = forgedHarness(line(headerLine(SID)) + line(messageEntry('e1', null, 'user', 'q')))
    service.ensure(SID)
    const published: string[] = []
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    // 同步快照 leaf=e1（落后于 pi），pi 追加 e2：e1 是 pi 叶子的祖先 = 良性竞争
    for (let index = 0; index < 3; index += 1) {
      await verifySessionLeafAfterReply(SID, service.snapshot(SID, { checkIdentity: true }), {
        chatLog: service,
        getPiEntries: async () => ({ entries: [messageEntry('e1', null, 'user', 'q'), messageEntry('e2', 'e1', 'assistant', 'a')], leafId: 'e2' }),
        publish: (sid) => { published.push(sid) },
      })
    }
    expect(service.pathVersion(SID)!.n).toBe(0)
    expect(published.length).toBe(0)
    expect(warnSpy.mock.calls.some((call) => String(call[0]).includes('leaf verification failed'))).toBe(false)
    warnSpy.mockRestore()
  })

  it('游标失效（Entry not found）→ 无游标全量重拉一次（不猜父链），按 pi 返回叶子判定', async () => {
    const { service } = forgedHarness(line(headerLine(SID)) + line(messageEntry('e1', null, 'user', 'q')))
    service.ensure(SID)
    const published: ServerFrame[] = []
    const sincUsed: Array<string | undefined> = []
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    // 快照 leaf 伪造成 pi 不认识的 id（pi 重建/裁剪后游标失效的真实形态）
    const cut = service.snapshot(SID, { checkIdentity: true })
    await verifySessionLeafAfterReply(SID, { ...cut, leafEntryId: 'forged', pathVersion: cut.pathVersion }, {
      chatLog: service,
      getPiEntries: async (_sid: string, since?: string) => {
        sincUsed.push(since)
        if (since === 'forged') throw new Error('Entry not found: forged')
        return { entries: [messageEntry('e1', null, 'user', 'q'), messageEntry('e2', 'e1', 'assistant', 'a')], leafId: 'e2' }
      },
      publish: (_sid, frame) => { published.push(frame as ServerFrame) },
    })
    // 恰两次调用：文件尾游标（Entry not found）→ 全量重拉；无任何沿父链猜出的中间游标
    expect(sincUsed).toEqual(['forged', undefined])
    // 'forged' 不在 pi 叶子祖先链上 = pi 叶子明确导航：判导航（bump + 重建快照广播）
    expect(service.pathVersion(SID)!.n).toBe(1)
    expect(published).toHaveLength(1)
    expect(published[0]!.type).toBe('session.snapshot')
    warnSpy.mockRestore()
  })

  it('游标失效且全量重拉仍抛错 → 上报错误保留同步快照（不 bump 不广播）', async () => {
    const { service } = forgedHarness(line(headerLine(SID)) + line(messageEntry('e1', null, 'user', 'q')))
    service.ensure(SID)
    let calls = 0
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const cut = service.snapshot(SID, { checkIdentity: true })
    await verifySessionLeafAfterReply(SID, { ...cut, leafEntryId: 'forged', pathVersion: cut.pathVersion }, {
      chatLog: service,
      getPiEntries: async (_sid: string, since?: string) => {
        calls += 1
        if (since === 'forged') throw new Error('Entry not found: forged')
        throw new Error('rpc dead')
      },
      publish: () => { throw new Error('no publish expected when verification fails') },
    })
    expect(calls).toBe(2)
    expect(service.pathVersion(SID)!.n).toBe(0)
    expect(warnSpy.mock.calls.some((call) => String(call[0]).includes('leaf verification failed'))).toBe(true)
    warnSpy.mockRestore()
  })

  it('游标失效且全量重拉无应答（pi 无应答）→ 同步快照原样保留', async () => {
    const { service } = forgedHarness(line(headerLine(SID)) + line(messageEntry('e1', null, 'user', 'q')))
    service.ensure(SID)
    let calls = 0
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const cut = service.snapshot(SID, { checkIdentity: true })
    await verifySessionLeafAfterReply(SID, { ...cut, leafEntryId: 'forged', pathVersion: cut.pathVersion }, {
      chatLog: service,
      getPiEntries: async (_sid: string, since?: string) => {
        calls += 1
        if (since === 'forged') throw new Error('Entry not found: forged')
        return undefined
      },
      publish: () => { throw new Error('no publish expected when pi gives no answer') },
    })
    expect(calls).toBe(2)
    expect(service.pathVersion(SID)!.n).toBe(0)
    warnSpy.mockRestore()
  })
})

describe('prune wave2 · 端口核对接线（dmg-r4-1 services 下沉）', () => {
  function wiredHarness(overrides: Partial<{ getPiEntries: Parameters<typeof verifySessionLeafAfterReply>[2]['getPiEntries']; publish: Parameters<typeof verifySessionLeafAfterReply>[2]['publish']; isActiveSession: (sessionId: string) => boolean }> = {}): { service: FileLogService; published: ServerFrame[] } {
    const file = join(root, `wired-${Math.random().toString(36).slice(2)}.jsonl`)
    writeFileSync(file, line(headerLine(SID)) + line(messageEntry('e1', null, 'user', 'q')))
    const registry = new TailReaderRegistry({ resolveFile: () => file, send: () => {}, instance: 'prune-wave2-test', isActive: () => true })
    const published: ServerFrame[] = []
    const service = new FileLogService({
      tailReaders: registry,
      getPiEntries: async () => ({ entries: [], leafId: 'navigated' }),
      publish: (_sid, frame) => { published.push(frame as ServerFrame) },
      isActiveSession: () => true,
      ...overrides,
    })
    return { service, published }
  }

  it('FileLogService.verifyLeafAfterReply：pi 导航 → pathVersion 递增并广播一帧 session.snapshot', async () => {
    const { service, published } = wiredHarness()
    const cut = service.snapshot(SID, { checkIdentity: true })
    const before = service.pathVersion(SID)!.n
    service.verifyLeafAfterReply(SID, cut)
    await vi.waitFor(() => { expect(published.length).toBe(1) }, { interval: 1 })
    expect(published[0]!.type).toBe('session.snapshot')
    expect(service.pathVersion(SID)!.n).toBe(before + 1)
  })

  it('门条件：会话无活跃 pi / 未注入广播出口 → 核对不启动（不读 pi、不递增、不广播）', async () => {
    let getCalls = 0
    const inactive = wiredHarness({ isActiveSession: () => false, getPiEntries: async () => { getCalls += 1; return { entries: [], leafId: 'navigated' } } })
    const inactiveCut = inactive.service.snapshot(SID, { checkIdentity: true })
    const inactiveBefore = inactive.service.pathVersion(SID)!.n
    inactive.service.verifyLeafAfterReply(SID, inactiveCut)
    await Promise.resolve()
    expect(getCalls).toBe(0)
    expect(inactive.published.length).toBe(0)
    expect(inactive.service.pathVersion(SID)!.n).toBe(inactiveBefore)

    const file = join(root, 'unwired.jsonl')
    writeFileSync(file, line(headerLine(SID)) + line(messageEntry('e1', null, 'user', 'q')))
    const registry = new TailReaderRegistry({ resolveFile: () => file, send: () => {}, instance: 'prune-wave2-test', isActive: () => true })
    const unwired = new FileLogService({ tailReaders: registry })
    const unwiredCut = unwired.snapshot(SID, { checkIdentity: true })
    const unwiredBefore = unwired.pathVersion(SID)!.n
    unwired.verifyLeafAfterReply(SID, unwiredCut)
    await Promise.resolve()
    expect(unwired.pathVersion(SID)!.n).toBe(unwiredBefore)
  })
})

describe('prune wave2 · A1-1 销毁后迟到核对不复活', () => {
  it('await 期间 dispose 的会话：迟到 continuation 中止（reader 不重建、不广播）', async () => {
    const file = join(root, 'a11.jsonl')
    writeFileSync(file, line(headerLine(SID)) + line(messageEntry('e1', null, 'user', 'u')) + line(messageEntry('e2', 'e1', 'assistant', 'a')))
    let active = true
    const registry = new TailReaderRegistry({ resolveFile: () => file, send: () => {}, instance: 'prune-wave2-test', isActive: () => active })
    const service = new FileLogService({ tailReaders: registry })
    const cut = service.snapshot(SID, { checkIdentity: true })
    expect(registry.has(SID)).toBe(true)
    let release!: (value: { entries: unknown[]; leafId: string | null }) => void
    const gate = new Promise<{ entries: unknown[]; leafId: string | null }>((resolve) => { release = resolve })
    const published: string[] = []
    const verify = verifySessionLeafAfterReply(SID, cut, {
      chatLog: service,
      getPiEntries: () => gate,
      publish: (sid) => { published.push(sid) },
    })
    active = false
    service.dispose(SID)
    expect(registry.has(SID)).toBe(false)
    release({ entries: [], leafId: 'e1' })
    await verify
    expect(registry.has(SID)).toBe(false)
    expect(service.pathVersion(SID)).toBeUndefined()
    expect(published.length).toBe(0)
  })
})

describe('prune wave2 · A1-3 history / logDump 入口在场判定', () => {
  function handlerWith(exists: (sessionId: string) => boolean): { handler: SessionMessageHandler; registry: TailReaderRegistry; errors: Array<string | undefined>; replies: string[] } {
    const liveFile = join(root, 'live.jsonl')
    writeFileSync(liveFile, line(headerLine('sess-live')))
    const registry = new TailReaderRegistry({ resolveFile: (sid) => (sid === 'sess-live' ? liveFile : undefined), send: () => {}, instance: 'prune-wave2-test', isActive: (sid) => sid === 'sess-live' })
    const chatLog = new FileLogService({ tailReaders: registry })
    const errors: Array<string | undefined> = []
    const replies: string[] = []
    const ctx = {
      reply: (_ws: unknown, _id: string | undefined, type: string) => { replies.push(type) },
      send: () => {},
      sendError: (_ws: unknown, code: string) => { errors.push(code) },
      nextPushId: () => 'push',
      sessionService: { chatLog, hasActiveSession: (sid: string) => sid === 'sess-live', sessionExists: exists },
    } as unknown as SessionHandlerContext
    return { handler: new SessionMessageHandler(ctx), registry, errors, replies }
  }

  it('未知 id 与已销毁 id 回 session_not_found，不 ensure 尾读器', async () => {
    const { handler, registry, errors, replies } = handlerWith((sid) => sid === 'sess-live')
    for (let index = 0; index < 50; index += 1) {
      await handler.handleSessionMessage({ type: 'session.history', payload: { sessionId: `unknown-${index}` } } as never, {} as never)
      await handler.handleSessionMessage({ type: 'session.logDump', payload: { sessionId: `unknown-${index}` } } as never, {} as never)
    }
    expect(errors.filter((code) => code === 'session_not_found').length).toBe(100)
    expect(replies.filter((type) => type === 'session.history' || type === 'session.logDump').length).toBe(0)
    expect([...Array.from({ length: 50 }, (_, index) => `unknown-${index}`)].filter((sid) => registry.has(sid)).length).toBe(0)
    // 在册会话正常（不产生新错误）
    const errorsBefore = errors.length
    await handler.handleSessionMessage({ type: 'session.logDump', payload: { sessionId: 'sess-live' } } as never, {} as never)
    expect(errors.length).toBe(errorsBefore)
  })
})

describe('prune wave2 · PRUNE6-2 零工作拍不落采样行', () => {
  it('会话文件未建立（初始化不成立）的拍不落采样行；首个可核对拍消费 pending 旗标并落行（F-N1 空闲拍不变量）', () => {
    // 缺陷形态（prune final 轮实测定时）：首 prompt 前 history/subscribe 的 checkIdentity 在
    // 文件未建时置 pending 旗标，随后零工作事件拍采样 identityRequested=true 落行——采样流
    // 「空闲拍 identityRequested=false」不变量被污染（F-N1 idle 断言红）。修复口径：采样行
    // 只记实际执行了文件侧工作的拍；旗标延迟语义保留（B5-4/S3「能核对才裁决」）。
    const missingFile = join(root, 'not-yet.jsonl')
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {})
    const sampleLines = (): number => debugSpy.mock.calls.filter((call) => String(call[0]).includes('[tail-reader] sample')).length
    const reader = new TailReader('66666666-6666-4666-8666-666666666666', {
      resolveFile: () => missingFile,
      send: () => {},
      instance: 'prune6-2-test',
      isActive: () => true,
    })
    // 文件未建：显式身份核对置旗标 → tick 零工作 → 不落采样行
    reader.snapshot({ checkIdentity: true })
    reader.tick()
    reader.tick()
    expect(sampleLines()).toBe(0)
    // 文件落盘：首个可核对拍消费旗标（identityRequested=true 且 bytes>0 落行），零工作旗标不再泄漏
    writeFileSync(missingFile, line(headerLine('66666666-6666-4666-8666-666666666666')))
    reader.tick()
    const samples = debugSpy.mock.calls.filter((call) => String(call[0]).includes('[tail-reader] sample')).map((call) => JSON.parse(String(call[1]) ?? '{}') as { identityRequested?: boolean; bytes?: number })
    expect(samples.length).toBe(1)
    expect(samples[0]!.identityRequested).toBe(true)
    expect(samples[0]!.bytes).toBeGreaterThan(0)
    // 后续空闲拍：旗标已消费，照常落行且 identityRequested=false（空闲拍不变量恢复）
    reader.tick()
    const idleSamples = debugSpy.mock.calls.filter((call) => String(call[0]).includes('[tail-reader] sample')).map((call) => JSON.parse(String(call[1]) ?? '{}') as { identityRequested?: boolean; bytes?: number })
    expect(idleSamples.length).toBe(2)
    expect(idleSamples[1]!.identityRequested).toBe(false)
    expect(idleSamples[1]!.bytes).toBe(0)
    debugSpy.mockRestore()
  })
})

describe('prune wave2 · A2-2 client.ack 在场判定', () => {
  it('未订阅连接的 ack 不建背压簿记；订阅连接的 ack 照常', () => {
    const bus = new MessageBus()
    const client = {}
    bus.subscribe('sess-live', client as never)
    bus.acknowledge('sess-live', 5, client as never)
    const internals = (bus as unknown as { deltaBatch: { coalescer: { conflation: Map<string, Map<object, unknown>> } } }).deltaBatch.coalescer.conflation
    expect(internals.get('sess-live')?.has(client)).toBe(true)
    bus.unsubscribe('sess-live', client as never)
    for (let index = 0; index < 100; index += 1) bus.acknowledge(`unknown-${index}`, 5, client as never)
    expect([...internals.keys()].filter((sid) => sid.startsWith('unknown-')).length).toBe(0)
  })
})

describe('prune wave2 · A2-3 跟踪器簿记集合回合终态清空', () => {
  it('turn_complete 后 finalizedKeys / closedBlocks 排空（对外在途状态早已为空）', () => {
    const tracker = new InflightTracker()
    tracker.onRecordAppended({ kind: MESSAGE_START_KIND, key: 'a-1', payload: {} })
    tracker.onRecordAppended({ kind: 'block_end', key: 'a-1', payload: { contentIndex: 0, type: 'text', text: 'x' } })
    tracker.onRecordAppended({ kind: 'message_end', key: 'a-1', payload: {} })
    tracker.onRecordAppended({ kind: 'turn_complete', key: 't-1', payload: {} })
    const internals = tracker as unknown as { finalizedKeys: Set<string>; closedBlocks: Set<string> }
    expect(tracker.snapshot().state).toBe('known-empty')
    expect(internals.finalizedKeys.size).toBe(0)
    expect(internals.closedBlocks.size).toBe(0)
  })
})

describe('prune wave2 · A2-4 快照 fileChanges 预算 + 确认回收', () => {
  it('fileChanges 段按字节预算裁剪（对齐 notices 形态）', () => {
    const file = join(root, 'a24.jsonl')
    writeFileSync(file, line(headerLine(SID)))
    const { reader } = makeReader(file)
    reader.tick()
    for (let index = 0; index < 60; index += 1) {
      reader.observeFrame({ type: 'message.file_changes', payload: { key: `h-${index}`, messageId: `h-${index}`, changeSetStatus: 'ready', isFullSet: true, fileChanges: [{ path: 'x'.repeat(160 * 1024), status: 'modified' }] } } as never)
    }
    const cut = buildFileLogSnapshotView(reader.snapshot())
    const fileChangesBytes = Buffer.byteLength(JSON.stringify(cut.fileChanges), 'utf8')
    expect(cut.fileChanges.length).toBeLessThan(60)
    expect(fileChangesBytes).toBeLessThanOrEqual(CHAT_LOG_SNAPSHOT_FILE_CHANGES_BUDGET_BYTES + cut.fileChanges.length)
  })

  it('[prune RV-2/RV2-5/RV2-6 两条件版] 确认前沿推进不回收记录（F-R3）；仅「已文件确认 × ordinal 低于 core 保留前缀下界」的记录回收', () => {
    // 首装配窗口起点 > 0（22 turn > 默认预算 RECENT_TURNS=20）：前缀区（ordinal 0..W0）
    // 从未进任何已交付视图 —— 锚在那里的记录满足「低于 core 保留前缀下界」，可回收；
    // 窗口内锚（≥ 已交付窗口下界）随锚点消息在视图里持续携带（RV2-6：不再用默认窗口下界）。
    const file = join(root, 'a24b.jsonl')
    const turns: string[] = [line(headerLine(SID))]
    for (let index = 0; index < 44; index += 1) {
      turns.push(line(messageEntry(`p-${index}`, index === 0 ? null : `p-${index - 1}`, index % 2 === 0 ? 'user' : 'assistant', `t${index}`)))
    }
    writeFileSync(file, turns.join(''))
    const { reader, sent } = makeReader(file)
    reader.tick()
    const first = reader.snapshot()
    const windowStart = first.windowStartOrdinal
    expect(windowStart).toBeGreaterThan(0)
    // 观察两类记录：锚在前缀区（afterOrdinal=0，从未交付）与锚在窗口内（afterOrdinal=已交付
    // 窗口下界，边界形态）。fileChanges 记录的锚恒为观察时刻水位（fileChangeRecordFromFrame
    // 不读 payload.afterOrdinal）——窗口内锚，不在可回收集合，用于核对不误回收。
    reader.observeFrame({ type: 'message.notice', payload: { key: 'n-prefix', kind: 'skill', text: 'prefix-anchored', afterOrdinal: 0 } } as never)
    reader.observeFrame({ type: 'message.notice', payload: { key: 'n-window', kind: 'skill', text: 'window-anchored', afterOrdinal: windowStart } } as never)
    reader.observeFrame({ type: 'message.file_changes', payload: { key: 'h-window', messageId: 'h-window', fileChanges: [], isFullSet: true } } as never)
    const internals = reader as unknown as { notices: Map<string, unknown>; fileChanges: Map<string, unknown> }
    expect(internals.notices.size).toBe(2)
    expect(internals.fileChanges.size).toBe(1)
    // 条件① 未满足（确认前沿尚未推进）：默认装配不回收任何记录——②满足也不回收。
    expect(reader.snapshot().notices.length).toBe(2)
    // 确认前沿推进（custom 行直通确认）：窗口内锚记录必须仍被快照携带（切回 / 重连快照不再
    // 丢提示行，api.md 对账表「同 runtime 生命周期可得」+ F-R3——旧实现在此处即删，RV-2 缺陷
    // 形态）；前缀区锚记录按两条件回收（内存有界）。
    appendFileSync(file, line({ type: 'custom', customType: 'prune.attack', data: {}, id: 'c1', parentId: `p-43`, timestamp: 't' }))
    reader.tick()
    expect(confirmedIds(sent)).toContain('c1')
    const after = reader.snapshot()
    expect(after.notices.map((record) => record.key)).toEqual(['n-window'])
    expect(after.fileChanges.length).toBe(1)
    expect(internals.notices.size).toBe(1)
    expect(internals.fileChanges.size).toBe(1)
    // 文件继续增长、窗口前移：窗口内锚记录不随窗口推进消失（core 把窗口下界之前的已交付
    // 消息保留为前缀，锚点消息仍在视图——旧 ③「低于默认窗口下界」口径会在此误回收，RV2-6）。
    for (let index = 0; index < 42; index += 1) {
      appendFileSync(file, line(messageEntry(`m-${index}`, index === 0 ? 'c1' : `m-${index - 1}`, index % 2 === 0 ? 'user' : 'assistant', `t${index}`)))
    }
    reader.tick()
    const advanced = reader.snapshot()
    expect(advanced.windowStartOrdinal).toBeGreaterThan(windowStart)
    expect(internals.notices.size).toBe(1)
    expect(internals.fileChanges.size).toBe(1)
    expect(advanced.notices.map((record) => record.key)).toEqual(['n-window'])
    expect(advanced.fileChanges.length).toBe(1)
  })

  it('[PRUNE6-1-GUARD] 未锚定记录（afterOrdinal=-1，首 prompt 的 notice 形态）不回收：确认前沿推进 + 默认装配后仍随快照携带（F-T1/F-R3）', () => {
    // 缺陷形态（prune final 轮实测定时）：notice 在尾读器首拍前发布（发送前水位 = -1，
    // send 侧 enricher 注入），两条件版 ① 对 -1 恒真（-1 ≤ 确认前沿）② 恒满足（-1 < 任何
    // windowStartOrdinal ≥ 0）→ 首个默认装配即回收。该记录只经 live 帧投递过一次、没有
    // 快照会再携带它，切回快照随即丢行——破对账表「同 runtime 生命周期可得」与 F-T1/F-R3。
    // 修复口径：①「已文件确认」要求真锚点（afterOrdinal ≥ 0），未锚定记录不回收。
    const file = join(root, 'prune6-1.jsonl')
    const { reader } = makeReader(file)
    // 首拍前观察（与 send 后 publish 的真实时序同构：watermark 仍 -1）
    reader.observeFrame({ type: 'message.notice', payload: { key: 'n-unanchored', kind: 'skill', details: { reason: 'skill_missing' } } } as never)
    const internals = reader as unknown as { notices: Map<string, { afterOrdinal: number }> }
    expect(internals.notices.get('n-unanchored')!.afterOrdinal).toBe(-1)
    reader.tick()
    // 确认前沿推进（custom 行直通确认）后默认装配：未锚定记录必须仍在册、仍随快照携带
    appendFileSync(file, line({ type: 'custom', customType: 'prune.attack', data: {}, id: 'c1', parentId: null, timestamp: 't' }))
    reader.tick()
    const first = reader.snapshot()
    expect(first.notices.map((record) => record.key)).toEqual(['n-unanchored'])
    expect(internals.notices.size).toBe(1)
    // 文件继续增长、窗口前移、下界稳定后多拍装配：仍不回收（runtime 生命周期常驻）
    appendFileSync(file, line(messageEntry('m1', 'c1', 'user', 'q')))
    appendFileSync(file, line(messageEntry('m2', 'm1', 'assistant', 'a')))
    reader.tick()
    expect(reader.snapshot().notices.map((record) => record.key)).toEqual(['n-unanchored'])
    expect(internals.notices.size).toBe(1)
    // 锚定记录（afterOrdinal ≥ 0）的回收面不变：由上方两条件版用例（n-prefix 回收）锁定。
  })
})

describe('prune wave2 · PRUNE6-3 超阈值行零全文解码（scanTailFileChunk 骨架快路径）', () => {
  it('超阈值行 bytes = 偏移差真实字节长（非法 UTF-8 尾不经 U+FFFD 算重）；message 类首锚 / custom 类行尾锚与 scanTailLine 同源', () => {
    const file = join(root, 'prune6-3.jsonl')
    const pad = 'A'.repeat(TAIL_READ_INLINE_MAX_BYTES + 4096)
    // message 类：id/parentId 相邻锚在行首（pi 键序 { type, id, parentId, timestamp, message, ... }），
    // pad 排在 message 之后（真实 pi 行正文都在 message 键内，512 字符窗内可取到 role）
    const messageRaw = Buffer.from(JSON.stringify({ type: 'message', id: 'big-1', parentId: 'p0', timestamp: 't', message: { role: 'assistant', content: [{ type: 'text', text: 'x' }], timestamp: 1 }, pad }) + '\n', 'utf8')
    // custom 类：身份锚在行尾（data 在 id 之前，B4-5 键序）
    const customRaw = Buffer.from(JSON.stringify({ type: 'custom', customType: 'taiji:client-msg-id', data: { pad }, userEntryId: 'u-x', clientUuid: 'c-x', id: 'cx-1', parentId: 'big-1', timestamp: 't' }) + '\n', 'utf8')
    // 非法 UTF-8 尾（0xFF 0x80）：解码串的 byteLength 会把非法字节算重成 U+FFFD——快路径的
    // bytes 取切行偏移差，恒等于物理字节长（旧全文解码形态在此转红）。
    const invalidRaw = Buffer.concat([
      Buffer.from(`{"type":"message","id":"inv-1","parentId":"cx-1","timestamp":"t","pad":"${pad}"`, 'utf8'),
      Buffer.from([0xff, 0x80]),
      Buffer.from(',"message":{"role":"assistant","content":[],"timestamp":1}}\n', 'utf8'),
    ])
    writeFileSync(file, Buffer.concat([
      Buffer.from(headerLine(SID) + '\n', 'utf8'), // headerLine 已是行文本，勿再过 line() 双重序列化（畸形首行会卡住切行扫描）
      messageRaw,
      customRaw,
      invalidRaw,
    ]))
    const scan = scanTailFileChunk(file, 0, -1, statSync(file).size)
    expect(scan.lines.map((l) => l.ordinal)).toEqual([0, 1, 2, 3])
    expect(scan.oversize).toBe(true)
    const [header, big, custom, invalid] = scan.lines
    expect(header!.oversize).toBe(false)
    // message 类超阈值骨架：首锚身份 + role，字节长 = 偏移差（不含换行）
    expect(big!.entryId).toBe('big-1')
    expect(big!.parentId).toBe('p0')
    expect(big!.type).toBe('message')
    expect(big!.role).toBe('assistant')
    expect(big!.bytes).toBe(messageRaw.length - 1)
    // custom 类超阈值骨架：身份锚取行尾窗（B4-5），前缀窗只有 data 同形嵌套对也不误取
    expect(custom!.entryId).toBe('cx-1')
    expect(custom!.parentId).toBe('big-1')
    expect(custom!.type).toBe('custom')
    expect(custom!.bytes).toBe(customRaw.length - 1)
    // 非法 UTF-8 尾：bytes 恒为物理字节长（旧全文解码形态 U+FFFD 算重 → 此断言转红）
    expect(invalid!.entryId).toBe('inv-1')
    expect(invalid!.bytes).toBe(invalidRaw.length - 1)
    expect(invalid!.oversize).toBe(true)
  })
})

describe('prune wave2 · B5-3 快照活跃路径断链显式信号', () => {
  it('历史 entry 就地改 id 造成 parentId 悬空：warn + pathVersion 递增，第二张快照不再递增', () => {
    const file = join(root, 'b53.jsonl')
    const lines = [
      headerLine(SID),
      JSON.stringify(messageEntry('e1', null, 'user', 'q1')),
      JSON.stringify(messageEntry('e2', 'e1', 'assistant', 'a1')),
      JSON.stringify(messageEntry('e3', 'e2', 'user', 'q2')),
      JSON.stringify(messageEntry('e4', 'e3', 'assistant', 'a2')),
    ]
    writeFileSync(file, lines.join('\n') + '\n')
    const { reader, pushed } = makeReader(file)
    reader.tick()
    expect(reader.snapshot().messages.map((message) => message.id)).toEqual(['e1', 'e2', 'e3', 'e4'])
    const edited = lines.slice()
    edited[2] = edited[2]!.replace('"id":"e2"', '"id":"x2"')
    writeFileSync(file, edited.join('\n') + '\n')
    appendFileSync(file, line(messageEntry('e5', 'e4', 'user', 'q3')))
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    reader.tick()
    const cut = reader.snapshot()
    expect(cut.pathVersion.n).toBe(1)
    expect(warnSpy.mock.calls.some((call) => String(call[0]).includes('active-path chain break'))).toBe(true)
    expect(pushed.length).toBe(0) // 显式快照路径不带推送；信号 = n+1 + warn
    const nAfterFirst = reader.pathVersion.n
    reader.snapshot()
    expect(reader.pathVersion.n).toBe(nAfterFirst)
    warnSpy.mockRestore()
  })
})

describe('prune wave2 · B5-5 初始化畸形行回执', () => {
  it('initializeTailFile 对坏 JSON 行落一次性 warn（含路径与行号）', () => {
    const file = join(root, 'b55.jsonl')
    writeFileSync(file, [headerLine(SID), JSON.stringify(messageEntry('u1', null, 'user', 'q')), '{"type":"message","id":"broken"', JSON.stringify(messageEntry('a1', 'u1', 'assistant', 'r'))].join('\n') + '\n')
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const state = initializeTailFile(file, [])
    warnSpy.mockRestore()
    expect(state.tailOrdinal).toBe(3)
    expect(state.ordinalByEntryId.has('u1')).toBe(true)
    expect(state.ordinalByEntryId.has('a1')).toBe(true)
    const warnSpy2 = vi.spyOn(console, 'warn').mockImplementation(() => {})
    initializeTailFile(file, [])
    const warns = warnSpy2.mock.calls.filter((call) => String(call[0]).includes('initialization scan skipped') && String(call[0]).includes('malformed'))
    expect(warns.length).toBe(1)
    expect(String(warns[0]![0])).toContain('b55.jsonl')
    expect(String(warns[0]![0])).toContain('ordinal')
    warnSpy2.mockRestore()
  })
})

describe('prune wave2 · B6-2 显式 history 超阈值解析按窗口收敛 + 窗口钳制', () => {
  function oversizeFile(): string {
    const file = join(root, 'b62.jsonl')
    const oversizeBody = 'x'.repeat(TAIL_READ_INLINE_MAX_BYTES + 2048)
    const lines = [headerLine(SID)]
    for (let index = 0; index < 3; index += 1) {
      lines.push(JSON.stringify(messageEntry(`u${index}`, index === 0 ? null : `ra${index - 1}`, 'user', `q${index}`)))
      lines.push(JSON.stringify({ type: 'message', id: `big${index}`, parentId: `u${index}`, timestamp: 't', message: { role: 'assistant', content: [{ type: 'text', text: oversizeBody }], timestamp: 1 } }))
    }
    for (let index = 0; index < 4; index += 1) {
      lines.push(JSON.stringify(messageEntry(`ru${index}`, index === 0 ? 'big2' : `ra${index - 1}`, 'user', `recent ${index}`)))
      lines.push(JSON.stringify(messageEntry(`ra${index}`, `ru${index}`, 'assistant', `recent answer ${index}`)))
    }
    writeFileSync(file, lines.join('\n') + '\n')
    return file
  }

  it('窗口外的超阈值行不 JSON.parse（解析次数 = 窗口内超阈值行数）', () => {
    const file = oversizeFile()
    const { reader } = makeReader(file)
    reader.tick()
    const originalParse = JSON.parse
    let oversizeParses = 0
    const countingParse = function counting(text: string): unknown {
      if (text.length > TAIL_READ_INLINE_MAX_BYTES) oversizeParses += 1
      return originalParse.call(JSON, text)
    } as typeof JSON.parse
    ;(JSON as unknown as { parse: typeof JSON.parse }).parse = countingParse
    try {
      const cut = reader.snapshot({ includeOversizeBodies: true, checkIdentity: true })
      // 窗口内超阈值**行**数（行 ordinal 已知：header=0，u0=1,big0=2,u1=3,big1=4,u2=5,big2=6,…）：
      // 解析次数必须恰好等于窗口内超阈值行数——窗口外的行零解析（D-29 窗口收敛）。
      const bigRowOrdinals = [2, 4, 6]
      const oversizeRowsInWindow = bigRowOrdinals.filter((ordinal) => ordinal >= cut.windowStartOrdinal && ordinal <= cut.watermark).length
      expect(oversizeRowsInWindow).toBeLessThan(bigRowOrdinals.length)
      expect(oversizeParses).toBe(oversizeRowsInWindow)
    } finally {
      ;(JSON as unknown as { parse: typeof JSON.parse }).parse = originalParse
    }
  })

  it('窗口参数 NaN / 超大值回落默认预算（冷缓存）', () => {
    const file = oversizeFile()
    const defaults = new TailReader(SID, { resolveFile: () => file, send: () => {}, instance: 'i1', isActive: () => true })
    defaults.tick()
    const defaultCount = defaults.snapshot({ includeOversizeBodies: false }).messages.length
    const nanReader = new TailReader(SID, { resolveFile: () => file, send: () => {}, instance: 'i2', isActive: () => true })
    nanReader.tick()
    expect(nanReader.snapshot({ includeOversizeBodies: false, limitTurns: Number.NaN, maxBytes: Number.NaN }).messages.length).toBeLessThanOrEqual(defaultCount)
    const hugeReader = new TailReader(SID, { resolveFile: () => file, send: () => {}, instance: 'i3', isActive: () => true })
    hugeReader.tick()
    expect(hugeReader.snapshot({ includeOversizeBodies: false, limitTurns: 1e9, maxBytes: 1e15 }).messages.length).toBeLessThanOrEqual(defaultCount)
  })
})

describe('prune wave2 · B6-3 segments sidecar 写入 + 读缓存', () => {
  it('writeSegmentsMetadata 写入上界：单条超限显式拒绝；累计触顶 drop-oldest 淘汰并在回执带 evicted', async () => {
    process.env.TAIJI_AGENT_DATA_DIR = root
    const store = new AttachmentStore({ trashFile: async () => {} })
    const sid = '66666666-6666-4666-8666-666666666666'
    await store.writeSegmentsMetadata(sid, { clientUuid: 'u-1', timestamp: 1, segments: [{ type: 'text', text: 'ok' }] })
    // [prune B6-3] 单条超限显式拒绝（throw → handler sendError，不截断不静默降级）：80KB > 64KB
    await expect(store.writeSegmentsMetadata(sid, { clientUuid: 'u-2', timestamp: 2, segments: [{ type: 'text', text: 'y'.repeat(80 * 1024) }] })).rejects.toThrow()
    // [prune RV-10] 累计触顶（512 条）后新条目从最旧起淘汰写入（不拒绝），回执带 evicted
    let evictedTotal = 0
    for (let index = 0; index < 600; index += 1) {
      const { evicted } = await store.writeSegmentsMetadata(sid, { clientUuid: `u-bulk-${index}`, timestamp: index, segments: [{ type: 'text', text: 'x' }] })
      evictedTotal += evicted
    }
    // 副作用断言：u-1 + 600 条增量 → 淘汰至登记上限；最旧 89 条（u-1 + bulk-0..87）离场
    const sidecar = JSON.parse(readFileSync(join(root, 'ext-sessions', sid, 'attachments', 'segments.json'), 'utf-8')) as { entries: Array<{ clientUuid?: string }> }
    expect(sidecar.entries.length).toBe(SEGMENTS_SIDECAR_MAX_ENTRIES)
    expect(evictedTotal).toBe(600 + 1 - SEGMENTS_SIDECAR_MAX_ENTRIES)
    expect(sidecar.entries.at(0)?.clientUuid).toBe('u-bulk-88')
    expect(sidecar.entries.at(-1)?.clientUuid).toBe('u-bulk-599')
  })

  it('readSegmentsSidecarSync 按 mtime+size 缓存：缓存命中不重复解析；损坏 warn 一次性', () => {
    process.env.TAIJI_AGENT_DATA_DIR = root
    const sid = '66666666-6666-4666-8666-666666666666'
    const attachments = join(root, 'ext-sessions', sid, 'attachments')
    mkdirSync(attachments, { recursive: true })
    const sidecarPath = join(attachments, 'segments.json')
    writeFileSync(sidecarPath, JSON.stringify({ version: 1, entries: [{ clientUuid: 'segments-entry-marker', timestamp: 1, segments: [] }] }))
    const originalParse = JSON.parse
    let parses = 0
    const countingParse = function counting(text: string): unknown {
      if (text.includes('segments-entry-marker')) parses += 1
      return originalParse.call(JSON, text)
    } as typeof JSON.parse
    ;(JSON as unknown as { parse: typeof JSON.parse }).parse = countingParse
    try {
      const first = readSegmentsSidecarSync(sid)
      expect(first.metadata?.entries.length).toBe(1)
      expect((first.metadata?.entries[0] as { clientUuid?: string })?.clientUuid).toBe('segments-entry-marker')
      for (let index = 0; index < 5; index += 1) readSegmentsSidecarSync(sid)
      expect(parses).toBe(1)
      // 损坏版本：warn 一次 + 缓存住，不逐快照刷屏
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      writeFileSync(sidecarPath, '{ not json')
      const corrupt = readSegmentsSidecarSync(sid)
      expect(corrupt.metadata).toBeNull()
      readSegmentsSidecarSync(sid)
      readSegmentsSidecarSync(sid)
      const warns = warnSpy.mock.calls.filter((call) => String(call[0]).includes('segments sidecar unreadable'))
      expect(warns.length).toBe(1)
      expect(String(warns[0]![0])).toContain(sidecarPath)
      warnSpy.mockRestore()
    } finally {
      ;(JSON as unknown as { parse: typeof JSON.parse }).parse = originalParse
    }
  })
})

describe('prune wave2 · C7-2 超阈值行身份锚按行类分窗', () => {
  it('message 类取行首首个相邻锚（toolCall.arguments 内伪造对不命中）', () => {
    const padding = 'x'.repeat(TAIL_READ_INLINE_MAX_BYTES + 4096)
    const forged = JSON.stringify({
      type: 'message', id: 'a1b2c3d4', parentId: 'u0000001', timestamp: 't',
      message: { role: 'assistant', content: [{ type: 'text', text: 'w' }, { type: 'toolCall', id: 'call_1', name: 'write', arguments: { id: 'evil0001', parentId: 'zzzz9999', content: padding } }], timestamp: 1 },
    })
    const scanned = scanTailLine(forged, 2)
    expect(scanned.oversize).toBe(true)
    expect(scanned.entryId).toBe('a1b2c3d4')
    expect(scanned.parentId).toBe('u0000001')
    // custom 类行尾锚语义保持（B4-5 / R6）
    const customOversize = JSON.stringify({ type: 'custom_message', customType: 'x', content: [{ type: 'text', text: padding }], details: { id: 'inner0001', parentId: 'inner0000' }, id: 'cm000001', parentId: 'a1b2c3d4', timestamp: 't' })
    expect(scanTailLine(customOversize, 3).entryId).toBe('cm000001')
  })
})

describe('prune wave2 · C7-4 主动推快照的重同步诊断行', () => {
  it('断链推送落一条 resync session.snapshot 结构化日志（字段齐备、无正文）', () => {
    const file = join(root, 'c74.jsonl')
    writeFileSync(file, [headerLine(SID), JSON.stringify(messageEntry('u1', null, 'user', 'SECRET-BODY'))].join('\n') + '\n')
    const { reader, pushed } = makeReader(file)
    reader.drainPending()
    appendFileSync(file, line(messageEntry('x1', 'somewhere-else', 'user', 'branched SECRET')))
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {})
    reader.drainPending()
    expect(pushed.length).toBe(1)
    const diagLines = infoSpy.mock.calls.map((call) => String(call[0])).filter((text) => text.includes('[chat-log] resync session.snapshot'))
    expect(diagLines.length).toBe(1)
    const facts = JSON.stringify(infoSpy.mock.calls.find((call) => String(call[0]).includes('resync session.snapshot'))?.[1])
    for (const field of ['sessionId', 'watermark', 'pathVersion', 'leafEntryId', 'windowStartOrdinal', 'confirms', 'pending', 'notices', 'inflight']) {
      expect(facts).toContain(field)
    }
    expect(facts.includes('SECRET-BODY')).toBe(false)
    infoSpy.mockRestore()
  })
})
})


// ======================================================================
// ← src/services/session/__tests__/tail-reader-system-pairing.test.ts
// ======================================================================

describe('tail-reader-system-pairing', () => {
/**
 * [m5] system 行与待确认项配对：pi 1.8.0 工具集变更 system 消息逐条发 message_end
 * （agent-loop runAgentLoop 对 declareToolChanges 产物逐条 emit），尾读器先按角色+摘要
 * 配对（带 key 的确认，帧序与四 role 一致），未命中才是真静默追加面（立即确认）；
 * 行先落地已确认、message_end 后到的倒序形态经 recentLines 幂等确认收口（带 key 重发
 * 同序号，core 规则 2 幂等）。
 */

const SID = '44444444-4444-4444-8444-444444444444'
let root: string

afterEach(() => {
  if (root !== undefined) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  vi.restoreAllMocks()
})

function systemEntry(id: string, parentId: string | null, text: string): Record<string, unknown> {
  return { type: 'message', id, parentId, timestamp: 't', message: { role: 'system', content: [{ type: 'text', text }], timestamp: 1 } }
}

function writeSessionFile(...lines: unknown[]): string {
  root = mkdtempSync(join(tmpdir(), 'taiji-tail-system-pair-'))
  mkdirSync(root, { recursive: true })
  const file = join(root, `${SID}.jsonl`)
  writeFileSync(file, lines.map((value) => `${JSON.stringify(value)}\n`).join(''))
  return file
}

function makeReader(file: string): { reader: TailReader; sent: Array<{ type: string; payload: Record<string, unknown> }> } {
  const sent: Array<{ type: string; payload: Record<string, unknown> }> = []
  const deps: TailReaderDeps = {
    resolveFile: () => file,
    send: (_sid, frame) => { sent.push(frame as { type: string; payload: Record<string, unknown> }) },
    instance: 'system-pair-test',
    isActive: () => false,
  }
  return { reader: new TailReader(SID, deps), sent }
}

describe('[m5] system 行 × 待确认项配对', () => {
  it('正序：message_end{system} 先到 → system 行配对，确认帧带 key（不再占队头到回合结束）', () => {
    const header = JSON.stringify({ type: 'session', version: 3, id: SID, timestamp: 't', cwd: root })
    const file = writeSessionFile(JSON.parse(header), systemEntry('sys-1', null, 'tools changed'))
    const { reader, sent } = makeReader(file)
    // live message_end{system}（pi 工具集变更面）
    reader.observeFrame({
      type: 'message.message_end',
      payload: { sessionId: SID, key: 'sys-live-1', entry: systemEntry('sys-1', null, 'tools changed') },
    } as never)
    reader.tick()
    // 配对确认：带 key + ordinal + entry（帧序与四 role 一致）
    const paired = sent.find((f) => f.type === 'message.message_end' && typeof f.payload['ordinal'] === 'number')
    expect(paired).toBeDefined()
    expect(paired?.payload['key']).toBe('sys-live-1')
    expect(paired?.payload['entryId']).toBe('sys-1')
    // 无静默确认残留（该 entry 只有一帧）
    expect(sent.filter((f) => f.type === 'message.entry_appended' && f.payload['entryId'] === 'sys-1')).toHaveLength(0)
  })

  it('真静默追加面（无 live message_end）：system 行立即确认，既有语义保留', () => {
    // 初始化不确认存量行（游标直接到 EOF，历史由快照承载）——行须在初始化后追加才走 tick 确认
    const header = JSON.stringify({ type: 'session', version: 3, id: SID, timestamp: 't', cwd: root })
    const file = writeSessionFile(JSON.parse(header))
    const { reader, sent } = makeReader(file)
    reader.tick() // 初始化基线（header-only，游标到 EOF）
    appendFileSync(file, `${JSON.stringify(systemEntry('sys-silent', null, 'system prompt'))}\n`)
    reader.tick()
    const confirmed = sent.find((f) => f.type === 'message.entry_appended' && f.payload['entryId'] === 'sys-silent')
    expect(confirmed).toBeDefined()
    expect(confirmed?.payload['key']).toBeUndefined()
  })

  it('倒序：system 行先落地立即确认 → message_end 后到，幂等确认带 key 收口待确认项', () => {
    const header = JSON.stringify({ type: 'session', version: 3, id: SID, timestamp: 't', cwd: root })
    const file = writeSessionFile(JSON.parse(header))
    const { reader, sent } = makeReader(file)
    reader.tick() // 初始化基线（header-only，游标到 EOF）
    // 行先落地（初始化后追加）：无待确认 → 立即确认（无 key）
    appendFileSync(file, `${JSON.stringify(systemEntry('sys-late', null, 'tools changed late'))}\n`)
    reader.tick()
    expect(sent.find((f) => f.type === 'message.entry_appended' && f.payload['entryId'] === 'sys-late')).toBeDefined()
    // message_end 后到 → 观测进待确认队列，下一拍 recentLines 幂等确认（带 key 重发同序号）
    reader.observeFrame({
      type: 'message.message_end',
      payload: { sessionId: SID, key: 'sys-live-late', entry: systemEntry('sys-late', null, 'tools changed late') },
    } as never)
    reader.drainPending()
    const keyed = sent.filter((f) => f.type === 'message.message_end' && f.payload['key'] === 'sys-live-late')
    expect(keyed).toHaveLength(1)
    expect(keyed[0]?.payload['ordinal']).toBe(1)
    expect(keyed[0]?.payload['entryId']).toBe('sys-late')
    // 待确认队列清空（不再占队头到回合结束）
    expect(reader.dump().pending).toHaveLength(0)
  })
})
})


// ======================================================================
// ← src/services/session/__tests__/background-task-reaper.test.ts
// ======================================================================

describe('background-task-reaper', () => {
/**
 * background-task-reaper 换根行为测试（session-store-layout-inversion 域 5）。
 *
 * 锁定：
 *  - 布局契约：registry 落 `<dataDir>/ext-sessions/<sid>/background-tasks/registry.json`
 *    （getSessionRegistryPath 契约 SSOT，入参 pi agentDir 剥一层得树基址）；
 *  - 触发面 A：新树 registry 的孤儿条目被收殓（orphaned 终态写入）；
 *  - 触发面 B：扫 `<root>/` 一级 sid 目录 + D7 树内遍历规约（非合法 sessionId 形态
 *    目录一律跳过，不误读）。
 *
 * 进程原语全注入 mock（零真实进程）；fs 全部 mkdtemp 自建自删（测试红线：不触真实
 * 数据目录）。测试框架：vitest。
 */
/** mkdtemp 自建自删目录集（afterEach 统一清理）。 */
const tmpDirs: string[] = []

function freshDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'bte-reaper-'))
  tmpDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  }
  vi.restoreAllMocks()
})

/** 收殓 deps 全 mock：属主死 / 任务 pid 死（走分支③终态收尾，零真实进程探测）。 */
function deadOwnerDeps() {
  return {
    isPidAlive: vi.fn(() => false),
    killProcessTree: vi.fn(),
    getProcessStartTimeSec: vi.fn(() => undefined),
  }
}

/** 写一条孤儿 running 条目（属主 pid 999999 已死）。 */
function writeOrphanEntry(registryPath: string, taskId: string, sessionId = 'sid-a'): void {
  mkdirSync(join(registryPath, '..'), { recursive: true })
  writeFileSync(
    registryPath,
    JSON.stringify({
      version: 1,
      entries: [
        {
          taskId,
          pid: 12345,
          command: 'sleep 3600',
          outputFile: join(registryPath, '..', `${taskId}.log`),
          startedAt: 1_700_000_000_000,
          state: 'running',
          ownerPiPid: 999_999,
          sessionId,
        },
      ],
    }),
    'utf8',
  )
}

const AGENT_DIRNAME = 'agent'

describe('getSessionRegistryPath（域 5 布局契约 SSOT）', () => {
  it('resolves <dataDir>/ext-sessions/<sid>/background-tasks/registry.json from pi agentDir', () => {
    const dataDir = freshDataDir()
    const agentDir = join(dataDir, AGENT_DIRNAME)
    expect(getSessionRegistryPath(agentDir, 'sid-a')).toBe(
      join(dataDir, 'ext-sessions', 'sid-a', 'background-tasks', 'registry.json'),
    )
  })
})

describe('reapSessionBackgroundTasks（触发面 A：新树收殓）', () => {
  it('collects an orphan entry from the new-tree registry (orphaned terminal written)', async () => {
    const dataDir = freshDataDir()
    const agentDir = join(dataDir, AGENT_DIRNAME)
    const registryPath = getSessionRegistryPath(agentDir, 'sid-a')
    writeOrphanEntry(registryPath, 'bt-1700000000-aaa001')

    const result = await reapSessionBackgroundTasks(agentDir, 'sid-a', deadOwnerDeps())

    expect(result.scannedDirs).toBe(1)
    expect(result.finalizedOrphans).toBe(1)
    // 终态写回同一路径（新树）
    const file = JSON.parse(readFileSync(registryPath, 'utf8')) as {
      entries: Array<{ taskId: string; state: string }>
    }
    expect(file.entries[0]?.state).toBe('orphaned')
  })

  it('skips invalid sessionId shapes silently (no throw, no scan)', async () => {
    const dataDir = freshDataDir()
    const agentDir = join(dataDir, AGENT_DIRNAME)
    const result = await reapSessionBackgroundTasks(agentDir, 'btw:not-a-valid-id', deadOwnerDeps())
    expect(result.scannedDirs).toBe(0)
    expect(result.finalizedOrphans).toBe(0)
  })
})

describe('reapAllSessionsBackgroundTasks（触发面 B：扫树 + D7 跳过规约）', () => {
  it('scans ext-sessions root, collects orphans, and skips non-sessionId directories', async () => {
    const dataDir = freshDataDir()
    const agentDir = join(dataDir, AGENT_DIRNAME)
    // 合法 sid 树：孤儿条目应被收殓
    writeOrphanEntry(getSessionRegistryPath(agentDir, 'sid-b'), 'bt-1700000000-bbb001', 'sid-b')
    // 非法形态目录（D7 跳过，冒号必拒）：同名 background-tasks/registry.json 不得被读
    const junkDir = join(dataDir, 'ext-sessions', 'junk:dir')
    mkdirSync(join(junkDir, 'background-tasks'), { recursive: true })
    writeOrphanEntry(join(junkDir, 'background-tasks', 'registry.json'), 'bt-1700000000-jjj001')

    const result = await reapAllSessionsBackgroundTasks(agentDir, deadOwnerDeps())

    // junkDir 不计入扫描（isPiSessionId 滤网）；只有 sid-b 被 scan
    expect(result.scannedDirs).toBe(1)
    expect(result.finalizedOrphans).toBe(1)
  })

  it('is a silent no-op when the session store root does not exist', async () => {
    const dataDir = freshDataDir()
    const agentDir = join(dataDir, AGENT_DIRNAME)
    const result = await reapAllSessionsBackgroundTasks(agentDir, deadOwnerDeps())
    expect(result.scannedDirs).toBe(0)
    expect(result.finalizedOrphans).toBe(0)
  })
})
})

describe('background-task-reaper-summary', () => {
/**
 * reaper 汇总日志触发条件测试（code-harden RT-5#9）。
 *
 * 锁定：logReapSummary 的触发条件含 conservativelySkipped——只有保守跳过、无任何
 * 收殓动作的拍次也必须落日志（此前完全零记录，跳过是否在发生不可观测）。
 *
 * 测试框架：vitest。运行：cd packages/runtime && npx vitest run src/services/session/__tests__/background-task-reaper-summary.test.ts
 */
let logSpy: MockInstance<typeof console.log>

afterEach(() => {
  logSpy.mockRestore()
})

function result(partial: Partial<BackgroundTaskReapResult>): BackgroundTaskReapResult {
  return {
    scannedDirs: 0,
    ownerAliveSkipped: 0,
    killedOrphans: 0,
    finalizedOrphans: 0,
    conservativelySkipped: 0,
    ...partial,
  }
}

describe('logReapSummary 触发条件（RT-5#9）', () => {
  it('只有 conservativelySkipped>0 的拍次也落日志（修复前零记录）', () => {
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    logReapSummary('startup full scan', result({ conservativelySkipped: 2 }))
    expect(logSpy).toHaveBeenCalledTimes(1)
    const msg = String(logSpy.mock.calls[0]![0])
    expect(msg).toContain('conservativelySkipped=2')
  })

  it('有收殓动作时照常落日志且含全部计数', () => {
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    logReapSummary('session reap (sessionId=s1)', result({ killedOrphans: 1, ownerAliveSkipped: 3 }))
    expect(logSpy).toHaveBeenCalledTimes(1)
    const msg = String(logSpy.mock.calls[0]![0])
    expect(msg).toContain('killed=1')
    expect(msg).toContain('ownerAliveSkipped=3')
    expect(msg).toContain('conservativelySkipped=0')
  })

  it('全零拍次不打点（无事件不刷日志）', () => {
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    logReapSummary('startup full scan', result({ scannedDirs: 5 }))
    expect(logSpy).not.toHaveBeenCalled()
  })
})
})

describe('background-task-reaper-primitives', () => {
/**
 * 后台任务收殓器 registry/fs 错误分支测试（test/background-task-reaper.test.ts 的补充面，
 * 覆盖其依赖注入 mock 所绕过的真实实现路径）。
 *
 * 覆盖（编排层断言，经真实入口 reapSessionBackgroundTasks / reapAllSessionsBackgroundTasks
 * 触发）：registry 读失败按空表继续 / corrupt 隔离 rename 失败原文件保留原位 / 终态写
 * tmp 落盘失败条目停留 running / rename 失败且 tmp 清理双诊断 / ②补杀分支终态写失败 /
 * 触发面 A 目录级异常 / 触发面 B baseDir 读失败（非 ENOENT warn）/ 单目录 registry 读失败
 * 按空表继续不中断整体。
 *
 * pid 探测/处置原语（isPidAlive / killProcessTree / getProcessStartTimeSec /
 * pidStartMatchesRegistered）自 ext-simplify-13 起下沉 protocol 子出口
 * `background-task`（本仓单一实现），其直接实现面测试由 protocol 包
 * background-task-process.test.ts 同构覆盖，此处不再保留副本；registry 文件原语
 * （readRegistry / atomicWriteRegistry）下沉 protocol background-task-registry-file.ts
 * 后，本文件的错误注入断言经 vi.mock('node:fs') 对 protocol 模块同样生效（模块级 mock），
 * 编排层降级语义（计数守恒 / 条目停留原状 / warn 落日志）在此锁定。
 *
 * Mock 边界（对齐 test/scan-pi-sessions-cache.test.ts 惯例——ESM 下 vi.spyOn(node:fs)
 * 不可用，node:fs 用 importOriginal 部分 mock，默认全数委托真实实现，用例内按路径
 * 条件注入失败）。
 *
 * 运行：cd packages/runtime && npx vitest run test/background-task-reaper-primitives.test.ts
 */
// ── node:fs 部分 mock：错误分支注入接缝（默认委托真实实现）──

/** 本次测试创建的 tmp 目录（afterEach 统一清理）。 */
const tmpAgentDirs: string[] = []

function makeAgentDir(): string {
  // 两层布局对齐生产形态（agentDir = <dataDir>/agent）：reaper 以 dirname(agentDir)
  // 为 dataDir 推导 ext-sessions 存储树——单层时 dataDir 会落到 tmpdir 公共层，
  // ext-sessions 泄漏到公共目录造成跨用例污染
  const dataDir = mkdtempSync(join(tmpdir(), 'bg-task-reaper-primitives-'))
  tmpAgentDirs.push(dataDir)
  const agentDir = join(dataDir, 'agent')
  mkdirSync(agentDir, { recursive: true })
  return agentDir
}

/** fs mock 复位为全数委托真实实现（用例内覆写后的双保险复位）。 */
function delegateFsToReal(): void {
  const a = fsMock.actual
  fsMock.existsSync.mockImplementation(a.existsSync)
  fsMock.readFileSync.mockImplementation(a.readFileSync)
  fsMock.writeFileSync.mockImplementation(a.writeFileSync)
  fsMock.renameSync.mockImplementation(a.renameSync)
  fsMock.unlinkSync.mockImplementation(a.unlinkSync)
  fsMock.readdirSync.mockImplementation(a.readdirSync)
}

beforeEach(() => {
  // mockClear 只清 calls/results 不清 implementation：默认委托不受影响
  vi.clearAllMocks()
  delegateFsToReal()
})

afterEach(() => {
  delegateFsToReal()
  for (const dir of tmpAgentDirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

function errnoLike(code: string, message: string): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code })
}

// ── fixture helper（与 test/background-task-reaper.test.ts 同形，此处独立维护最小面）──

interface DepsFixture {
  alivePids: Set<number>
  startTimes: Map<number, number>
  killCalls: number[]
  deps: BackgroundTaskReapDeps
}

function makeDeps(): DepsFixture {
  const alivePids = new Set<number>()
  const startTimes = new Map<number, number>()
  const killCalls: number[] = []
  return {
    alivePids,
    startTimes,
    killCalls,
    deps: {
      isPidAlive: (pid) => alivePids.has(pid),
      killProcessTree: (pid) => { killCalls.push(pid) },
      getProcessStartTimeSec: (pid) => startTimes.get(pid),
    },
  }
}

function makeEntry(overrides: Partial<BackgroundTaskRegistryEntry> = {}): BackgroundTaskRegistryEntry {
  return {
    taskId: 'bt-1',
    pid: 1111,
    command: 'sleep 300',
    outputFile: '/tmp/bt-out.log',
    startedAt: 1_700_000_000_000,
    state: 'running',
    ownerPiPid: 2222,
    sessionId: 's1',
    ...overrides,
  }
}

function registryPathOf(agentDir: string, sessionId: string): string {
  // 与生产同源（session-store-layout-inversion 域 5 换根后 registry 落 ext-sessions 树）
  return getSessionRegistryPath(agentDir, sessionId)
}

function writeRegistryFile(agentDir: string, sessionId: string, entries: unknown[], version = 1): string {
  const p = registryPathOf(agentDir, sessionId)
  mkdirSync(dirname(p), { recursive: true })
  writeFileSync(p, `${JSON.stringify({ version, entries }, null, 2)}\n`)
  return p
}

function zeroResult(): BackgroundTaskReapResult {
  return { scannedDirs: 0, ownerAliveSkipped: 0, killedOrphans: 0, finalizedOrphans: 0, conservativelySkipped: 0 }
}

// ── registry / fs 错误分支（真实入口 + 条件失败注入）─────────────────────────

describe('registry 读写错误分支（收殓不因 fs 问题崩溃）', () => {
  it('registry 读失败（EACCES）→ 上抛跳过本目录 + 双 warn，结果全零、文件不重建', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const agentDir = makeAgentDir()
      const { deps } = makeDeps()
      const p = writeRegistryFile(agentDir, 's1', [makeEntry()])
      const before = fsMock.actual.readFileSync(p, 'utf8')
      fsMock.readFileSync.mockImplementation((path: unknown, enc?: unknown) => {
        if (path === p) throw errnoLike('EACCES', 'permission denied')
        return fsMock.actual.readFileSync(path as string, enc as 'utf8')
      })

      const result = await reapSessionBackgroundTasks(agentDir, 's1', deps)

      // 读失败上抛进 reapOneSessionSync 目录级 catch：本轮放弃该目录（条目停留原状，
      // 下个收殓事件重试），不按空表继续处置
      expect(result).toEqual({ ...zeroResult(), scannedDirs: 1 })
      // protocol readRegistry warn（读失败显式留痕，经 onLog 注入 console 适配）
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('registry read failed'),
        expect.objectContaining({ path: p, err: expect.anything() }),
      )
      // 收殓器目录级 catch warn（跳过本目录 + 下轮重试）
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('session dir reap failed, skipping dir'),
        expect.anything(),
      )
      // 文件逐字节未动——未被空表重建
      expect(fsMock.actual.readFileSync(p, 'utf8')).toBe(before)
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('corrupt 隔离 rename 失败（目录只读等）→ 原文件保留原位 + warn，仍按空表继续', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const agentDir = makeAgentDir()
      const { deps } = makeDeps()
      const p = writeRegistryFile(agentDir, 's1', [makeEntry()])
      writeFileSync(p, '{not valid json', 'utf8')
      fsMock.renameSync.mockImplementation((from: unknown, to: unknown) => {
        if (from === p) throw errnoLike('EACCES', 'read-only file system')
        return fsMock.actual.renameSync(from as string, to as string)
      })

      const result = await reapSessionBackgroundTasks(agentDir, 's1', deps)

      expect(result).toEqual({ ...zeroResult(), scannedDirs: 1 })
      // 隔离失败：现场保留原位（不覆盖、不丢失）
      expect(fsMock.actual.existsSync(p)).toBe(true)
      expect(fsMock.actual.readFileSync(p, 'utf8')).toBe('{not valid json')
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('registry corrupted and quarantine rename failed, continuing with empty table in place'),
        expect.objectContaining({ path: p, err: expect.anything() }),
      )
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('终态写 tmp 落盘失败 → 条目停留 running + conservativelySkipped（下个收殓事件重试）', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const agentDir = makeAgentDir()
      const { deps } = makeDeps()
      writeRegistryFile(agentDir, 's1', [makeEntry()]) // 属主死 + 任务死 → ③ 收尾写失败
      fsMock.writeFileSync.mockImplementation((path: unknown, data: unknown) => {
        if (String(path).includes('.tmp_')) throw errnoLike('EACCES', 'disk full')
        return fsMock.actual.writeFileSync(path as string, data as string)
      })

      const result = await reapSessionBackgroundTasks(agentDir, 's1', deps)

      expect(result).toEqual({ ...zeroResult(), scannedDirs: 1, conservativelySkipped: 1 })
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('registry orphaned-terminal write failed; entry stays as-is'),
        expect.any(String),
      )
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('终态写 rename 失败且 tmp 清理也失败 → 双诊断均落日志、写失败仍正确上报', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const agentDir = makeAgentDir()
      const { deps } = makeDeps()
      writeRegistryFile(agentDir, 's1', [makeEntry()])
      fsMock.renameSync.mockImplementation((from: unknown, to: unknown) => {
        if (String(from).includes('.tmp_')) throw errnoLike('EACCES', 'read-only file system')
        return fsMock.actual.renameSync(from as string, to as string)
      })
      fsMock.unlinkSync.mockImplementation((path: unknown) => {
        if (String(path).includes('.tmp_')) throw errnoLike('EPERM', 'unlink denied')
        return fsMock.actual.unlinkSync(path as string)
      })

      const result = await reapSessionBackgroundTasks(agentDir, 's1', deps)

      expect(result.conservativelySkipped).toBe(1)
      // tmp 清理失败不掩盖原错误：两条 warn 都在（tmp cleanup + orphaned-terminal write failed）
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('registry tmp cleanup failed'),
        expect.objectContaining({ tmpPath: expect.stringContaining('.tmp_'), err: expect.anything() }),
      )
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('registry orphaned-terminal write failed; entry stays as-is'),
        expect.any(String),
      )
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('②补杀分支终态写失败 → kill 已发令但计数 conservativelySkipped（killedOrphans 守恒）', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const agentDir = makeAgentDir()
      const fixture = makeDeps()
      fixture.alivePids.add(1111)
      fixture.startTimes.set(1111, 123_456)
      writeRegistryFile(agentDir, 's1', [makeEntry({ pidStartTime: 123_456 })])
      fsMock.writeFileSync.mockImplementation((path: unknown, data: unknown) => {
        if (String(path).includes('.tmp_')) throw errnoLike('EACCES', 'disk full')
        return fsMock.actual.writeFileSync(path as string, data as string)
      })

      const result = await reapSessionBackgroundTasks(agentDir, 's1', fixture.deps)

      expect(fixture.killCalls).toEqual([1111]) // kill 已发令
      expect(result).toEqual({ ...zeroResult(), scannedDirs: 1, conservativelySkipped: 1 })
    } finally {
      warnSpy.mockRestore()
    }
  })
})

// ── 触发面 A/B 目录级错误跳过 ─────────────────────────

describe('目录级错误跳过（warn 后不中断、不外抛）', () => {
  it('触发面 A：registry 探测本身抛错（existsSync 异常）→ 目录级 catch 兜底，结果正常返回', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const agentDir = makeAgentDir()
      const { deps } = makeDeps()
      writeRegistryFile(agentDir, 's1', [makeEntry()])
      fsMock.existsSync.mockImplementation((path: unknown) => {
        if (String(path).endsWith('registry.json')) throw errnoLike('EACCES', 'stat denied')
        return fsMock.actual.existsSync(path as string)
      })

      const result = await reapSessionBackgroundTasks(agentDir, 's1', deps)

      expect(result).toEqual({ ...zeroResult(), scannedDirs: 1 })
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('session dir reap failed, skipping dir: s1'), expect.any(String))
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('触发面 B：baseDir 读失败（非 ENOENT，如 EACCES）→ warn 放弃本轮、全零结果', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const agentDir = makeAgentDir()
      const { deps } = makeDeps()
      writeRegistryFile(agentDir, 's1', [makeEntry()])
      fsMock.readdirSync.mockImplementation(() => {
        throw errnoLike('EACCES', 'permission denied')
      })

      const result = await reapAllSessionsBackgroundTasks(agentDir, deps)

      expect(result).toEqual(zeroResult())
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('session store root unreadable, skipping this scan'), expect.any(String))
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('触发面 B：单目录 registry 读失败 → 跳过该目录不重建，不中断其余目录扫描', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const agentDir = makeAgentDir()
      const { deps } = makeDeps()
      const p1 = writeRegistryFile(agentDir, 's1', [makeEntry()])
      const p2 = writeRegistryFile(agentDir, 's2', [makeEntry()])
      const before1 = fsMock.actual.readFileSync(p1, 'utf8')
      const before2 = fsMock.actual.readFileSync(p2, 'utf8')
      fsMock.readFileSync.mockImplementation((path: unknown) => {
        if (String(path).endsWith('registry.json')) throw errnoLike('EACCES', 'read denied')
        return fsMock.actual.readFileSync(path as string)
      })

      const result = await reapAllSessionsBackgroundTasks(agentDir, deps)

      // 两个目录都已计入扫描、各自读失败上抛进目录级 catch 跳过（错误容忍：不中断整体）
      expect(result).toEqual({ ...zeroResult(), scannedDirs: 2 })
      // 每目录两条 warn：protocol read failed + 触发面 B 扫描层 catch（scan failed）
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('registry read failed'), expect.anything())
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('session dir scan failed, skipping dir'), expect.anything())
      expect(warnSpy).toHaveBeenCalledTimes(4)
      // 两个 registry 均逐字节未动——未被空表重建
      expect(fsMock.actual.readFileSync(p1, 'utf8')).toBe(before1)
      expect(fsMock.actual.readFileSync(p2, 'utf8')).toBe(before2)
    } finally {
      warnSpy.mockRestore()
      fsMock.readFileSync.mockImplementation(fsMock.actual.readFileSync)
    }
  })
})
})


// ======================================================================
// ← test/session-history-force.test.ts
// ======================================================================

describe('session-history-force', () => {
/**
 * W26（plan M-3 / 05-scan-caching D9-1 审查修正）：路径解析消费方透传 force 绕过目录 TTL 缓存。
 *
 * 验收核心：**刚落盘 session 的 getHistoryTailFromFile 在 TTL 窗口内不返回空**。
 * pi 是外部进程写文件（首个 assistant 后落盘），不在显式失效覆盖内——若路径解析也走
 * 1s TTL 缓存，刚落盘 session 的历史/子代理/workflow 查找会在窗口内静默返回 []。
 *
 * 流程（先 fill TTL 缓存再落盘新 session 文件）：
 *   1. 空目录首次 scanPiSessions（列表消费方）→ 填充 TTL 缓存（空快照）
 *   2. 写新 session JSONL（模拟 pi 落盘，不触发显式失效）
 *   3. TTL 窗口内：列表 scanSessions() 看不到新 session（缓存生效的证据）；
 *      getHistoryTailFromFile（force）必须解析到并返回非空
 *
 * 用真实 PiSessionStore（scanSessions + convertPiHistory 全真实），真实 tmpdir 文件。
 *
 * 运行：cd packages/runtime && npx vitest run test/session-history-force.test.ts
 */



/** 写一个 pi 格式 session JSONL（header + user message），返回 filePath。 */
function writeSessionFile(dir: string, id: string): string {
  const filePath = join(dir, `${id}.jsonl`)
  const content = [
    JSON.stringify({ type: 'session', version: 3, id, timestamp: '2025-01-01T00:00:00Z', cwd: '/proj' }),
    JSON.stringify({ type: 'message', id: `${id}-m1`, parentId: null, timestamp: '2025-01-01T00:00:01Z', message: { role: 'user', content: [{ type: 'text', text: 'hello from fresh session' }] } }),
  ].join('\n') + '\n'
  writeFileSync(filePath, content, 'utf-8')
  return filePath
}

describe('路径解析消费方 force 旁路 TTL（W26 M-3）', () => {
  let sessionDir: string
  let store: PiSessionStore

  beforeEach(() => {
    sessionDir = mkdtempSync(join(tmpdir(), 'hist-force-'))
    pathsMock.getSessionsDir.mockReturnValue(sessionDir)
    invalidateScanDirCache()
    _resetSessionMetaCacheForTest()
    store = new PiSessionStore()
  })

  afterEach(() => {
    pathsMock.getSessionsDir.mockReset()
    rmSync(sessionDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    invalidateScanDirCache()
  })

  it('M-3 核心：刚落盘 session 的 getHistoryTailFromFile 在 TTL 窗口内不返回空', async () => {
    // 1. 空目录填充 TTL 缓存（列表消费方）
    expect(store.scanSessions()).toEqual([])

    // 2. 新 session 落盘（pi 外部进程写文件，无显式失效）
    const freshId = 'fresh-session-1'
    writeSessionFile(sessionDir, freshId)

    // 3. TTL 窗口内：列表消费方看不到（缓存生效的证据——测试前提成立）
    expect(store.scanSessions().some((s) => s.id === freshId)).toBe(false)

    // 4. 路径解析消费方（force）：必须查到刚落盘 session 的历史，不返回空
    // [u6] getHistoryFromFile 包装已随 getFullHistory 全量通路退役，force 语义由
    // getHistoryTailFromFile 承接（二者同走 scanSessions({ force: true }) 路径解析）。
    const tail = await getHistoryTailFromFile(freshId, store)
    expect(tail.messages.length).toBeGreaterThan(0)
    expect(tail.messages[0]!.role).toBe('user')
  })

  it('force 只作用路径解析：列表消费方在 TTL 窗口内保持缓存快照', async () => {
    // 先有 s1 填缓存，再落盘 s2
    const s1 = 'persisted-1'
    writeSessionFile(sessionDir, s1)
    expect(store.scanSessions().map((s) => s.id)).toEqual([s1])

    const s2 = 'fresh-session-3'
    writeSessionFile(sessionDir, s2)

    // 窗口内列表仍只见 s1
    expect(store.scanSessions().map((s) => s.id)).toEqual([s1])
    // 路径解析 force 可解析 s2
    const tail = await getHistoryTailFromFile(s2, store)
    expect(tail.messages.length).toBeGreaterThan(0)
  })

  it('invalidateScanCache 后列表消费方立即可见（delete/fork/rename 失效联动）', () => {
    store.scanSessions() // fill TTL 缓存（空快照）
    const freshId = 'fresh-session-4'
    writeSessionFile(sessionDir, freshId)

    // 显式失效（session-lifecycle delete/fork/rename 调用点语义）
    store.invalidateScanCache()
    expect(store.scanSessions().map((s) => s.id)).toEqual([freshId])
  })

  it('getHistoryTailFromFile 对缓存外不存在的 session 仍返回空（不回归）', async () => {
    store.scanSessions()
    const tail = await getHistoryTailFromFile('no-such-session', store)
    expect(tail.messages).toEqual([])
  })
})
})
