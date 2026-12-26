/** @real-impl src/infra/pi/turn-index-scanner.ts, src/services/session/attachment-store.ts, src/services/session/chat-log-binding.ts, src/services/session/chat-log-budgets.ts, src/services/session/event-interpreter-block-tracker.ts, src/services/session/event-interpreter-inflight-tracker.ts, src/services/session/file-log-service.ts, src/services/session/history-reader.ts, src/services/session/session-leaf-verify.ts, src/services/session/tail-reader-file-index.ts, src/services/session/tail-reader-file.ts, src/services/session/tail-reader-frame.ts, src/services/session/tail-reader-registry.ts, src/services/session/tail-reader-snapshot.ts, src/services/session/tail-reader.ts, src/transport/session-message-handler.ts */
/**
 * session 扫描 / 尾读器真 IO 测试（P5 落盘，bucket B57 part 1）。
 *
 * 机械合并产物：各来源节以基名 describe 包裹（顶层声明随节下沉，避免重名冲突）。
 * 源文件保持原位不删（清理由收尾任务统一做）。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, appendFileSync, chmodSync, readdirSync, readFileSync, symlinkSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi, beforeEach } from 'vitest'
import { TailReader, type TailReaderDeps, type TailReaderSnapshot } from '../tail-reader.js'
import { AttachmentStore } from '../attachment-store.js'
import { getAttachmentsDir } from '@taiji/shared/paths'
import { SessionHistoryReader, selectIndexWindow } from '../history-reader.js'
import { buildTailReaderSnapshot, TailReaderFileSnapshotCache, readSegmentsSidecarSync } from '../tail-reader-snapshot.js'
import { TAIL_READ_INLINE_MAX_BYTES, initializeTailFile, readTailFileIdentityInfo, selectWindowEntries, scanTailLine } from '../tail-reader-file.js'
import { InflightTracker } from '../event-interpreter-inflight-tracker.js'
import { type ClientMessage, HISTORY_BUDGET } from '@taiji/shared'
import { TailReaderRegistry } from '../tail-reader-registry.js'
import { FileLogService } from '../file-log-service.js'
import { SessionMessageHandler, type SessionHandlerContext } from '../../../transport/session-message-handler.js'
import { verifySessionLeafAfterReply } from '../session-leaf-verify.js'
import { SEGMENTS_SIDECAR_MAX_ENTRIES } from '../chat-log-budgets.js'

// RV-10 drop-oldest 语义与上限数值无关（触顶判定→淘汰最旧→写入恒成功→条数守恒）：测试用小
// 上限等价触发，避免 512 条 × 全文件重写（每条写入 O(n) 全量序列化）把用例推过慢用例门禁线。
// 仅覆写本常量，其余 budgets 导出保留实值；消费方（attachment-store / file-log-service）经
// 模块解析拿到同一覆写值。
vi.mock('../chat-log-budgets.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../chat-log-budgets.js')>()
  return { ...actual, SEGMENTS_SIDECAR_MAX_ENTRIES: 50 }
})
import { BlockTextTracker } from '../event-interpreter-block-tracker.js'
import { TailReaderFileIndex } from '../tail-reader-file-index.js'
import { SessionChatLogBinding } from '../chat-log-binding.js'
import { digestOf, frameKey, frameRoleAndDigest, lineMatchesPending, messageRole, shortDigest, tailLineRole, withoutLegacyFields } from '../tail-reader-frame.js'

// ======================================================================
// ← src/services/session/__tests__/tail-reader-model-baseline.test.ts
// ======================================================================

describe('tail-reader-model-baseline', () => {
/**
 * [chat-flow-v2 M3] 尾读器快照的模型切换行基线：窗口含 model_change 时从内存活跃路径
 * 前缀段取最近一条 model_change 作基线（TailReaderSnapshot.lastModel），随快照透传给
 * core（st.lastModel → 确认路径出行判据）。修复「pi setModel 无条件落盘不发事件 →
 * 实时切换不出行、重载且窗口恰含切换记录才出行」的两路不一致。
 * 三边界：窗口前有切换时基线取到；窗口内无切换 undefined；前插页（cursor 页）不带。
 */

const SID = '44444444-4444-4444-8444-444444444444'
let root: string

afterEach(() => {
  if (root !== undefined) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  vi.restoreAllMocks()
})

function line(value: unknown): string {
  return `${JSON.stringify(value)}\n`
}

function headerLine(id: string): string {
  return JSON.stringify({ type: 'session', version: 3, id, timestamp: 't', cwd: root })
}

function modelChangeEntry(id: string, parentId: string | null, modelId: string): Record<string, unknown> {
  return { type: 'model_change', id, parentId, timestamp: 't', provider: 'faux', modelId }
}

function messageEntry(id: string, parentId: string | null, role: string, text: string): Record<string, unknown> {
  return { type: 'message', id, parentId, timestamp: 't', message: { role, content: [{ type: 'text', text }], timestamp: 1 } }
}

/** 会话：mc0(faux-1) → u1 → mc1(faux-2) → u2 → mc2(faux-3) → u3（每条 entry 一行）。 */
function writeSessionFile(): string {
  root = mkdtempSync(join(tmpdir(), 'taiji-tail-model-baseline-'))
  mkdirSync(root, { recursive: true })
  const file = join(root, `${SID}.jsonl`)
  writeFileSync(file, [
    line(headerLine(SID)),
    line(modelChangeEntry('mc0', null, 'faux-1')),
    line(messageEntry('u1', 'mc0', 'user', '1')),
    line(modelChangeEntry('mc1', 'u1', 'faux-2')),
    line(messageEntry('u2', 'mc1', 'user', '2')),
    line(modelChangeEntry('mc2', 'u2', 'faux-3')),
    line(messageEntry('u3', 'mc2', 'user', '3')),
  ].join(''))
  return file
}

function makeReader(file: string): TailReader {
  const deps: TailReaderDeps = {
    resolveFile: () => file,
    send: () => {},
    instance: 'model-baseline-test',
    isActive: () => false,
  }
  return new TailReader(SID, deps)
}

describe('[chat-flow-v2 M3] 尾读器快照的模型切换行基线', () => {
  it('窗口含 model_change 且窗口前有切换：基线取前缀最近一条，窗口内切换照常出行', () => {
    const reader = makeReader(writeSessionFile())
    // limitTurns=2 → window = [u2, mc2, u3]，前缀 = [mc0, u1, mc1] → 基线 = mc1(faux-2)
    const snapshot = reader.snapshot({ limitTurns: 2 })
    expect(snapshot.lastModel).toEqual({ provider: 'faux', modelId: 'faux-2' })
    // 窗口内 mc2 与基线比较出行（replayEntries 初始态带基线）
    const switchRow = snapshot.messages.find((m) => m.modelSwitch !== undefined)
    expect(switchRow).toBeDefined()
    expect(switchRow?.modelSwitch).toMatchObject({ provider: 'faux', modelId: 'faux-3', previousModelId: 'faux-2' })
  })

  it('窗口内无切换：lastModel undefined（reducer 首条只写基线不出行语义不变）', () => {
    const reader = makeReader(writeSessionFile())
    // limitTurns=1 → window = [u3]（不含 model_change）→ 不取基线
    const snapshot = reader.snapshot({ limitTurns: 1 })
    expect(snapshot.lastModel).toBeUndefined()
    expect(snapshot.messages.some((m) => m.modelSwitch !== undefined)).toBe(false)
  })

  it('窗口含切换但前缀无切换记录（窗口首条即首记录）：undefined 基线，首条只写基线不出行', () => {
    root = mkdtempSync(join(tmpdir(), 'taiji-tail-model-baseline-'))
    mkdirSync(root, { recursive: true })
    const file = join(root, `${SID}.jsonl`)
    writeFileSync(file, [
      line(headerLine(SID)),
      line(messageEntry('u1', null, 'user', '1')),
      line(modelChangeEntry('mc1', 'u1', 'faux-2')),
      line(messageEntry('u2', 'mc1', 'user', '2')),
    ].join(''))
    const reader = makeReader(file)
    // limitTurns=2 → window = [u1?…] 实际窗口含 mc1 且前缀为空（仅 header，非 entry）
    const snapshot = reader.snapshot({ limitTurns: 2 })
    expect(snapshot.lastModel).toBeUndefined()
    expect(snapshot.messages.some((m) => m.modelSwitch !== undefined)).toBe(false)
  })
})
})


// ======================================================================
// ← src/services/session/__tests__/tail-reader-prune-final.test.ts
// ======================================================================

describe('tail-reader-prune-final', () => {
/**
 * prune final 回归（.run/prune-review2-findings.json RV2-* 行为级修复的仓内锁定）：
 * RV2-1（segments.json 写路径占位处置：损坏隔离 + 收复）/ RV2-2（sidecar 异步读前置守卫）/
 * RV2-8（链签名清除收窄）/ RV2-10（超阈值按需解析 id 一致性核对）。
 * RV2-3/RV2-4 旧 msg-id-mapper 用例已随该模块删除退役；RV2-5/RV2-6 锁定在
 * tail-reader-prune-wave2.test.ts（A2-4 两条件回收），RV2-7 锁定在 wave2 A1-3 与既有
 * subscribe 门用例（sessionExists 扩宽后未知 id 拦截语义不变）。mutation 锚 = 各源文件
 * PRUNE5-RV2*- 标记注释。
 */

let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'taiji-tail-prune-final-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  vi.restoreAllMocks()
})

const SID = '44444444-4444-4444-8444-444444444444'

function line(value: unknown): string {
  return `${JSON.stringify(value)}\n`
}

function headerLine(id: string): string {
  return JSON.stringify({ type: 'session', version: 3, id, timestamp: 't', cwd: root })
}

function messageEntry(id: string, parentId: string | null, role: string, text: string): Record<string, unknown> {
  return { type: 'message', id, parentId, timestamp: 't', message: { role, content: [{ type: 'text', text }], timestamp: 1 } }
}

function makeReader(file: string, overrides: Partial<TailReaderDeps> = {}): { reader: TailReader; sent: Array<{ type: string; payload?: unknown }> } {
  const sent: Array<{ type: string; payload?: unknown }> = []
  const deps: TailReaderDeps = {
    resolveFile: () => file,
    send: (_sid, frame) => { sent.push(frame) },
    instance: 'prune-final-test',
    isActive: () => true,
    ...overrides,
  }
  return { reader: new TailReader(SID, deps), sent }
}

describe('prune final · RV2-1 segments.json 写路径占位处置', () => {
  it('segments.json 被字符设备占位（symlink → /dev/null）：写路径 O_NONBLOCK 守卫在 open 处拒绝（warn 留痕、不隔离），写入收复路径', () => {
    // 占位放 getAttachmentsDir 单点推导的路径（dataDir 由 globalSetup 钉在 tmp，天然隔离）。
    // 写路径前置常规文件守卫（PRUNE5-RV2-1-WRITE-RF-GUARD）：readRegularFileSync 的
    // O_NONBLOCK 打开 + fstat 复核让占位在 open 处即被拒绝，降级为空（占位不是「半截文件」，
    // 不进隔离——quarantine 会把 FIFO/设备改名保留成 .corrupt 现场物），随后 atomic 写以
    // tmp+rename 收复占位路径（rename 不跟随 symlink）——本用例锁定该现状行为链。
    const attachments = getAttachmentsDir(SID)
    mkdirSync(attachments, { recursive: true })
    symlinkSync('/dev/null', join(attachments, 'segments.json'))
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const store = new AttachmentStore({ trashFile: async () => {} })
    const result = store.writeSegmentsMetadata(SID, { clientUuid: 'u-55555555-5555-4555-8555-555555555555', segments: [{ type: 'text', text: 'x' }], timestamp: 1 })
    return result.then(() => {
      // 占位拒绝 warn 留痕（write 侧守卫用 warn 通道；error 通道专属 quarantine，占位不隔离）
      expect(warnSpy.mock.calls.some((call) => String(call[0]).includes('segments sidecar is not a regular file'))).toBe(true)
      // 占位不隔离：无 .corrupt-<ts> 现场物
      expect(readdirSync(attachments).filter((name) => name.startsWith('segments.json.corrupt'))).toHaveLength(0)
      // atomic 写以 tmp+rename 收复占位路径（占位物被常规文件替换），新条目在册
      const written = JSON.parse(readFileSync(join(attachments, 'segments.json'), 'utf-8')) as { entries: unknown[] }
      expect(written.entries).toHaveLength(1)
      warnSpy.mockRestore()
    })
  })
})

describe('prune final · RV2-2 sidecar 异步读前置常规文件守卫', () => {
  it('segments.json 被目录占位：getHistory 快速降级 resolve（不挂起、无错误回执），warn 留痕', async () => {
    const sid = '55555555-5555-4555-8555-555555555555' // 与 RV2-1 用例分 sid（各自独立的 sidecar 占位）
    const sessionDir = join(root, 'sessions')
    mkdirSync(sessionDir, { recursive: true })
    const sessionFile = join(sessionDir, `${sid}.jsonl`)
    writeFileSync(sessionFile, line(headerLine(sid)) + line(messageEntry('u1', null, 'user', 'q')) + line(messageEntry('a1', 'u1', 'assistant', 'r')))
    const attachments = getAttachmentsDir(sid)
    mkdirSync(join(attachments, 'segments.json'), { recursive: true }) // 目录占位
    const { scanTurnBoundariesForward, verifyTurnBoundaries } = await import('../../../infra/pi/turn-index-scanner.js')
    const reader = new SessionHistoryReader({
      pm: { getClient: () => undefined } as never,
      sessionStore: { scanSessions: () => [{ id: sid, filePath: sessionFile }], convertHistory: () => [] } as never,
      scanner: { scanTurnBoundariesForward, verifyTurnBoundaries },
    })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const page = await reader.getHistory(sid, { cursor: 'a1' })
    expect(Array.isArray(page.messages)).toBe(true)
    expect(warnSpy.mock.calls.some((call) => String(call[0]).includes('非常规文件占位'))).toBe(true)
    warnSpy.mockRestore()
  })
})

describe('prune final · RV2-8 链签名清除收窄（导航 / 读失败不清，真实恢复才清）', () => {
  const msgLine = (id: string, parentId: string | null, role: string, text: string): string => line(messageEntry(id, parentId, role, text))

  function brokenFile(file: string, breakParent: string): void {
    // a2 的 parent 指向缺失 entry = 断链形态；breakParent 定长切换不改变文件字节数
    //（就地改写不触发 size<cursor 重启路径，签名簿只经装配侧恢复分支清除）
    writeFileSync(file, line(headerLine(SID))
      + msgLine('u1', null, 'user', 'q1')
      + msgLine('a1', 'u1', 'assistant', 'answer 1')
      + msgLine('b1', 'u1', 'assistant', 'branch B')
      + msgLine('a2', breakParent, 'assistant', 'branch A'))
  }

  it('导航装配与读失败装配不清签名簿：同一断点不重复 warn / 不双 bump', () => {
    const file = join(root, 'rv2-8.jsonl')
    brokenFile(file, 'zzz-missing')
    const { reader } = makeReader(file)
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const breakWarns = (): number => warnSpy.mock.calls.filter((call) => String(call[0]).includes('active-path chain break')).length
    reader.snapshot()
    expect(reader.pathVersion.n).toBe(1)
    // 导航到完好分支 B（无断链）→ 回默认叶：签名未被清除 → 同签名零新增 warn、n 不变
    reader.snapshot({ leafEntryId: 'b1' })
    reader.snapshot()
    expect(reader.pathVersion.n).toBe(1)
    expect(breakWarns()).toBe(1)
    // 瞬时读失败装配（缓存未命中 → 读失败形态无 chainBreak）→ 恢复可读：同签名零处置
    reader.observeFrame({ type: 'message.message_start', payload: { sessionId: SID, key: 'k-stream', role: 'assistant' } } as never)
    chmodSync(file, 0o000)
    const failed = reader.snapshot()
    expect(failed.readFailed).not.toBeUndefined()
    chmodSync(file, 0o644)
    reader.snapshot()
    expect(reader.pathVersion.n).toBe(1)
    expect(breakWarns()).toBe(1)
    warnSpy.mockRestore()
  })

  it('文件状态真实恢复（断点处链完整）清签名簿：同一断点再断裂重新处置', () => {
    // 断点形态与 rv-b5-3-recurrence 同构：a1 就地改 id（等长，size 不变 → 不触发重启路径），
    // u2.parent 'a1' 悬空；每步追加一条新 entry 越过文件快照缓存键（pi 继续对话的常态）。
    const file = join(root, 'rv2-8b.jsonl')
    const write = (a1Id: string, tail: string[]): void => {
      writeFileSync(file, line(headerLine(SID))
        + msgLine('u1', null, 'user', 'q1')
        + msgLine(a1Id, 'u1', 'assistant', 'ans1')
        + msgLine('u2', 'a1', 'user', 'q2')
        + msgLine('a2', 'u2', 'assistant', 'ans2'))
      for (const entry of tail) appendFileSync(file, entry)
    }
    write('a1', [])
    const { reader } = makeReader(file)
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const breakWarns = (): number => warnSpy.mock.calls.filter((call) => String(call[0]).includes('active-path chain break')).length
    const tail: string[] = []
    let step = 0
    const advance = (a1Id: string): { n: number; newWarns: number } => {
      step += 1
      tail.push(msgLine(`e${step}`, step === 1 ? 'a2' : `e${step - 1}`, 'user', `q${step + 2}`))
      write(a1Id, tail)
      const before = breakWarns()
      reader.tick()
      const snapshot = reader.snapshot()
      return { n: snapshot.pathVersion.n, newWarns: breakWarns() - before }
    }
    reader.tick()
    expect(advance('b1')).toMatchObject({ n: 1, newWarns: 1 })
    // 真实恢复（a1 复原，断点处链完整，默认装配无 chainBreak）→ 清签名簿（零新增 warn）
    expect(advance('a1')).toMatchObject({ n: 1, newWarns: 0 })
    // 同断点再断裂：签名簿已清 → 重新 warn + n 递增（不再被当成已处置静默跳过）
    const second = advance('b1')
    expect(second.n).toBeGreaterThan(1)
    expect(second.newWarns).toBe(1)
    warnSpy.mockRestore()
  })
})

describe('prune final · RV2-10 超阈值按需解析 id 一致性核对', () => {
  it('重复 id 键的伪造超阈值行（骨架 forged-a / 解析 forged-b）按畸形跳过，不产缺 ordinal 快照消息', () => {
    const file = join(root, 'rv2-10.jsonl')
    // 手写原始行：顶层 "id" 出现两次（行首相邻锚 forged-a / 末键 forged-b）——JSON.parse 末键
    // 获胜，与骨架 entryId 分歧 = RV2-10 的伪造形态
    const pad = 'A'.repeat(TAIL_READ_INLINE_MAX_BYTES + 4096)
    const forged = `{"type":"message","id":"forged-a","parentId":"a1","timestamp":"t","pad":"${pad}","id":"forged-b","message":{"role":"assistant","content":[{"type":"text","text":"forged"}],"timestamp":1}}\n`
    writeFileSync(file, line(headerLine(SID))
      + line(messageEntry('u1', null, 'user', 'q'))
      + line(messageEntry('a1', 'u1', 'assistant', 'r'))
      + forged)
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const snapshot = buildTailReaderSnapshot(SID, {
      filePath: file,
      cursor: Number.MAX_SAFE_INTEGER,
      tailOrdinal: 3,
      // 骨架身份 = 行首相邻锚（fileIndex 按行骨架登记）：真实尾读器的 tailEntryId 形态
      tailEntryId: 'forged-a',
      pathVersion: { instance: 'prune-final-test', n: 0 },
      alias: new Map(),
      aliasRevision: 0,
      confirmedEntryIds: new Set<string>(),
      confirmationsRevision: 0,
      tracker: new InflightTracker(),
      observedMessageStart: false,
      observedTurnComplete: false,
      active: false,
      pendingConfirm: [],
      notices: new Map(),
      fileChanges: new Map(),
      fileCache: new TailReaderFileSnapshotCache(),
      trackerFloorOrdinal: -1,
    }, { includeOversizeBodies: true, checkIdentity: false })
    const ids = snapshot.messages.map((message) => message.id)
    expect(ids).toEqual(['u1', 'a1'])
    // 每条快照消息都带 ordinal（伪造行不得以缺 ordinal 形态进快照）
    for (const message of snapshot.messages) expect(message.ordinal).toBeDefined()
    expect(warnSpy.mock.calls.some((call) => String(call[0]).includes('id mismatch'))).toBe(true)
    warnSpy.mockRestore()
  })

  it('合法超阈值行（骨架与解析 id 一致）照常携带正文进窗口', () => {
    const file = join(root, 'rv2-10b.jsonl')
    const entry = messageEntry('big-1', 'a1', 'assistant', `long ${'x'.repeat(TAIL_READ_INLINE_MAX_BYTES + 4096)}`)
    writeFileSync(file, line(headerLine(SID)) + line(messageEntry('u1', null, 'user', 'q')) + line(messageEntry('a1', 'u1', 'assistant', 'r')) + line(entry))
    const snapshot = buildTailReaderSnapshot(SID, {
      filePath: file,
      cursor: Number.MAX_SAFE_INTEGER,
      tailOrdinal: 3,
      tailEntryId: 'big-1',
      pathVersion: { instance: 'prune-final-test', n: 0 },
      alias: new Map(),
      aliasRevision: 0,
      confirmedEntryIds: new Set<string>(),
      confirmationsRevision: 0,
      tracker: new InflightTracker(),
      observedMessageStart: false,
      observedTurnComplete: false,
      active: false,
      pendingConfirm: [],
      notices: new Map(),
      fileChanges: new Map(),
      fileCache: new TailReaderFileSnapshotCache(),
      trackerFloorOrdinal: -1,
    }, { includeOversizeBodies: true, checkIdentity: false })
    expect(snapshot.messages.map((message) => message.id)).toEqual(['u1', 'a1', 'big-1'])
    expect(snapshot.messages[2]!.ordinal).toBeDefined()
  })
})
})


// ======================================================================
// ← src/services/session/__tests__/tail-reader-prune-round2.test.ts
// ======================================================================

describe('tail-reader-prune-round2', () => {
/**
 * prune round 2 回归（.run/prune-review-findings.json RV-* 条目的仓内锁定）：
 * RV-1 / RV-4 / RV-5 / RV-6 / RV-7 / RV-8 / RV-9 / RV-10 / RV-13 / RV-14。
 * RV-2 锁定在 tail-reader-prune-wave2.test.ts（A2-4 两条件回收，RV2-5/RV2-6 口径），RV-3 旧
 * msg-id-mapper 用例已随该模块删除退役。
 * mutation 锚 = 各源文件 PRUNE4-RV*- 标记注释；摘除任一保护行须转红（复跑清单见
 * .run/prune-review-probes.json 与 .run/tree-plant/chat-log-filelog/exec/prune-round2-report.md）。
 */

let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'taiji-tail-prune-round2-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  vi.restoreAllMocks()
})

const SID = 'sess-prune-round2'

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
    instance: 'prune-round2-test',
    isActive: () => true,
    ...overrides,
  }
  return { reader: new TailReader(SID, deps), sent, pushed }
}

type ServerFrame = { type: string; payload?: unknown }

function makeHandler(ctxOverrides: Record<string, unknown>, chatLog: FileLogService): { handler: SessionMessageHandler; replies: Array<{ type: string; payload: Record<string, unknown> }>; errors: string[] } {
  const replies: Array<{ type: string; payload: Record<string, unknown> }> = []
  const errors: string[] = []
  const ctx = {
    reply: (_ws: unknown, _id: string | undefined, type: string, payload: Record<string, unknown>) => { replies.push({ type, payload }) },
    send: () => {},
    sendError: (_ws: unknown, code: string, _message?: string) => { errors.push(code) },
    lastError: undefined as unknown,
    nextPushId: () => 'push-1',
    messageBus: { subscribe: () => ({ snapshot: [], stateSnapshot: [], lastSeq: 0 }), registerSubscriber: () => {}, publish: () => {} },
    deliveryTopic: { sync: () => {} },
    sessionService: { chatLog, hasActiveSession: () => true, sessionExists: () => true, ...ctxOverrides },
  } as unknown as SessionHandlerContext
  return { handler: new SessionMessageHandler(ctx), replies, errors }
}

describe('prune round2 · RV-1 segments sidecar 非常规文件守卫', () => {
  it('segments.json 被目录占位（非常规文件）：降级 null + warn，不触发 open', () => {
    process.env.TAIJI_AGENT_DATA_DIR = root
    const sid = '66666666-6666-4666-8666-666666666601'
    const attachments = join(root, 'ext-sessions', sid, 'attachments')
    mkdirSync(join(attachments, 'segments.json'), { recursive: true })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const result = readSegmentsSidecarSync(sid)
    expect(result.metadata).toBeNull()
    expect(result.mtime).toBe(0)
    expect(warnSpy.mock.calls.some((call) => String(call[0]).includes('not a regular file'))).toBe(true)
    warnSpy.mockRestore()
  })
})

describe('prune round2 · RV-5 O_NONBLOCK 打开 + fstat 复核（stat→open 窗口置换不阻塞）', () => {
  it('会话路径被非常规文件（目录）占位：身份读立即回 error 形态（不阻塞 open）', () => {
    const file = join(root, 'not-regular.jsonl')
    mkdirSync(file, { recursive: true })
    const started = Date.now()
    const result = readTailFileIdentityInfo(file)
    expect(Date.now() - started).toBeLessThan(2000)
    expect(result.status).toBe('error')
    if (result.status === 'error') expect(result.reason).toContain('not a regular file')
  })

  it('全量初始化读同样拒绝非常规文件（TailNotRegularFileError 走初始化失败降级）', () => {
    const file = join(root, 'dir-init.jsonl')
    mkdirSync(file, { recursive: true })
    const started = Date.now()
    expect(() => initializeTailFile(file, [])).toThrowError(/not a regular file/)
    expect(Date.now() - started).toBeLessThan(2000)
  })

  it('常规文件语义不变：守卫后照常读出全文', () => {
    const file = join(root, 'regular.jsonl')
    writeFileSync(file, line(headerLine(SID)) + line(messageEntry('e1', null, 'user', 'q')))
    const state = initializeTailFile(file, [])
    expect(state.cursor).toBe(statSync(file).size)
    expect(state.ordinalByEntryId.get('e1')).toBe(1)
  })
})

describe('prune round2 · RV-4 超阈值行按需解析形状校验', () => {
  it('伪造「message:null + 大填充」超阈值行：显式 history 不抛 TypeError，畸形行跳过 + warn', () => {
    const file = join(root, 'rv4.jsonl')
    const forged = `${JSON.stringify({ type: 'message', id: 'f1', parentId: 'a1', timestamp: 't', message: null, pad: 'A'.repeat(TAIL_READ_INLINE_MAX_BYTES + 4096) })}\n`
    writeFileSync(file, line(headerLine(SID)) + line(messageEntry('u1', null, 'user', 'q1')) + line(messageEntry('a1', 'u1', 'assistant', 'ans1')) + forged)
    const { reader } = makeReader(file)
    reader.tick()
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const snapshot = reader.snapshot({ includeOversizeBodies: true, checkIdentity: true })
    expect(snapshot.messages.map((message) => message.id)).toEqual(['u1', 'a1'])
    expect(warnSpy.mock.calls.some((call) => String(call[0]).includes('oversize line skipped malformed message shape'))).toBe(true)
    // 对照：subscribe / 推送路径（不解析正文）不受影响
    expect(reader.snapshot({ includeOversizeBodies: false, checkIdentity: false }).messages.length).toBe(2)
    warnSpy.mockRestore()
  })

  it('合法超阈值 message 行照常携带正文进窗口', () => {
    const file = join(root, 'rv4b.jsonl')
    const big = `${JSON.stringify({ type: 'message', id: 'big1', parentId: 'a1', timestamp: 't', message: { role: 'user', content: [{ type: 'text', text: 'B'.repeat(TAIL_READ_INLINE_MAX_BYTES + 4096) }], timestamp: 1 } })}\n`
    writeFileSync(file, line(headerLine(SID)) + line(messageEntry('u1', null, 'user', 'q1')) + line(messageEntry('a1', 'u1', 'assistant', 'ans1')) + big)
    const { reader } = makeReader(file)
    reader.tick()
    const snapshot = reader.snapshot({ includeOversizeBodies: true, checkIdentity: true })
    expect(snapshot.messages.some((message) => message.id === 'big1')).toBe(true)
  })
})

describe('prune round2 · RV-6 断链签名去重纳入恢复事件', () => {
  it('链恢复后再断（同签名）：重新 warn + pathVersion 递增，不再静默跳过', () => {
    const file = join(root, 'rv6.jsonl')
    const msg = (value: unknown): string => `${JSON.stringify(value)}\n`
    const write = (a1Id: string, tail: string[]): void => {
      // a1Id 只替换 assistant entry 自身 id；u2 的 parent 固定 'a1'——就地改 id 后 u2.parent
      // 悬空（parentId 指向缺失 entry）= 断链形态（与复审探针 rv-b5-3-recurrence 同构）。
      writeFileSync(file, msg(headerLine(SID)) + msg(messageEntry('u1', null, 'user', 'q1')) + msg(messageEntry(a1Id, 'u1', 'assistant', 'ans1')) + msg(messageEntry('u2', 'a1', 'user', 'q2')) + msg(messageEntry('a2', 'u2', 'assistant', 'ans2')))
      for (const entry of tail) appendFileSync(file, entry)
    }
    write('a1', [])
    const { reader } = makeReader(file)
    reader.tick()
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const chainBreakWarns = (): number => warnSpy.mock.calls.filter((call) => String(call[0]).includes('active-path chain break')).length
    const tail: string[] = []
    let step = 0
    const advance = (a1Id: string): { n: number; newWarns: number } => {
      step += 1
      tail.push(msg(messageEntry(`e${step}`, step === 1 ? 'a2' : `e${step - 1}`, 'user', `q${step + 2}`)))
      write(a1Id, tail)
      const before = chainBreakWarns()
      reader.tick()
      const snapshot = reader.snapshot()
      return { n: snapshot.pathVersion.n, newWarns: chainBreakWarns() - before }
    }
    const first = advance('b1')
    expect(first.newWarns).toBe(1)
    expect(first.n).toBe(1)
    const recovered = advance('a1')
    expect(recovered.newWarns).toBe(0)
    expect(recovered.n).toBe(1)
    const second = advance('b1')
    // 修复前：同签名被当成已处置跳过（零 warn、n 不变）；修复后恢复事件清签名簿 → 再断重新处置
    expect(second.newWarns).toBe(1)
    expect(second.n).toBeGreaterThan(recovered.n)
    warnSpy.mockRestore()
  })
})

describe('prune round2 · RV-7 session.subscribe 存在性门', () => {
  it('未知 id subscribe：错误回执 + 不建尾读器；已销毁会话不被订阅复活', () => {
    const file = join(root, 'rv7.jsonl')
    writeFileSync(file, line(headerLine(SID)))
    const tailReaders = new TailReaderRegistry({ resolveFile: () => file, send: () => {}, instance: 'round2', isActive: () => true })
    const chatLog = new FileLogService({ tailReaders })
    let livePresent = true
    const { handler, replies, errors } = makeHandler({ sessionExists: (id: string) => id === SID && livePresent }, chatLog)
    for (let index = 0; index < 5; index += 1) {
      handler.handleSessionMessage({ type: 'session.subscribe', payload: { sessionId: `unknown-${index}` }, id: `s-${index}` } as ClientMessage, {} as never)
    }
    expect(errors.length).toBe(5)
    expect(replies.filter((reply) => reply.type === 'session.subscribe').length).toBe(0)
    // 未知 id 不留尾读器（读者集合只有显式 ensure 过的 SID）
    expect(tailReaders.has(`unknown-0`)).toBe(false)
    // 已销毁会话：history 已有门（A1-3），subscribe 同门不复活
    tailReaders.dispose(SID)
    livePresent = false
    handler.handleSessionMessage({ type: 'session.subscribe', payload: { sessionId: SID }, id: 's-dead' } as ClientMessage, {} as never)
    expect(errors.length).toBe(6)
    expect(tailReaders.has(SID)).toBe(false)
  })
})

describe('prune round2 · RV-8 叶子核对导航重建读失败不广播', () => {
  it('重建快照携带 readFailed：持有上一良好快照（不 publish）+ warn', async () => {
    const file = join(root, 'rv8.jsonl')
    writeFileSync(file, line(headerLine(SID)) + line(messageEntry('u1', null, 'user', 'q1')) + line(messageEntry('a1', 'u1', 'assistant', 'ans1')))
    const tailReaders = new TailReaderRegistry({ resolveFile: () => file, send: () => {}, instance: 'round2', isActive: () => true })
    const chatLog = new FileLogService({ tailReaders })
    tailReaders.ensure(SID).tick()
    const cut = chatLog.snapshot(SID, { checkIdentity: true })
    const published: unknown[] = []
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await verifySessionLeafAfterReply(SID, cut, {
      chatLog,
      // pi 叶子不在文件链上（真导航）+ 应答到达前文件变为不可读
      getPiEntries: async () => { chmodSync(file, 0o000); return { entries: [], leafId: 'other-branch-leaf' } },
      publish: (_sid, frame) => { published.push(frame) },
    })
    chmodSync(file, 0o644)
    expect(published.length).toBe(0)
    expect(warnSpy.mock.calls.some((call) => String(call[0]).includes('leaf-verify rebuild hit a read failure'))).toBe(true)
    warnSpy.mockRestore()
  })
})

describe('prune round2 · RV-9 logDump 读失败回错误形态', () => {
  it('文件不可读时 logDump 回 session_log_unreadable（不回成功 confirms:[]）', () => {
    const file = join(root, 'rv9.jsonl')
    writeFileSync(file, line(headerLine(SID)) + line(messageEntry('u1', null, 'user', 'q1')))
    const tailReaders = new TailReaderRegistry({ resolveFile: () => file, send: () => {}, instance: 'round2', isActive: () => true })
    const chatLog = new FileLogService({ tailReaders })
    tailReaders.ensure(SID).tick()
    const { handler, replies, errors } = makeHandler({}, chatLog)
    chmodSync(file, 0o000)
    try {
      handler.handleSessionMessage({ type: 'session.logDump', payload: { sessionId: SID }, id: 'd1' } as ClientMessage, {} as never)
    } finally {
      chmodSync(file, 0o644)
    }
    expect(errors).toEqual(['session_log_unreadable'])
    expect(replies.filter((reply) => reply.type === 'session.logDump').length).toBe(0)
    // 可读时照常成功形态
    handler.handleSessionMessage({ type: 'session.logDump', payload: { sessionId: SID }, id: 'd2' } as ClientMessage, {} as never)
    expect(errors.length).toBe(1)
    expect(replies.at(-1)?.type).toBe('session.logDump')
  })

  it('读失败时序号表不标 complete（下一调用重试，不固化空表）', () => {
    const file = join(root, 'rv9b.jsonl')
    writeFileSync(file, line(headerLine(SID)) + line(messageEntry('u1', null, 'user', 'q1')))
    // 全新 reader：序号表未初始化，entryOrdinals 走文件补扫——读失败不得把空表标 complete
    const { reader } = makeReader(file)
    chmodSync(file, 0o000)
    try {
      const ordinals = reader.entryOrdinals()
      expect(ordinals.size).toBe(0)
      // 失败后表保持不完整（内部标记），恢复可读后重试补全
      expect(reader.entryOrdinals().size).toBe(0)
    } finally {
      chmodSync(file, 0o644)
    }
    expect(reader.entryOrdinals().get('u1')).toBe(1)
  })
})

describe('prune round2 · RV-10 sidecar 累计触顶 drop-oldest', () => {
  it('超过登记上限后新条目淘汰最旧写入：写入恒成功，条数守恒，淘汰 warn 落日志且回执带 evicted', async () => {
    process.env.TAIJI_AGENT_DATA_DIR = root
    const sid = '66666666-6666-4666-8666-666666666610'
    const store = new AttachmentStore({ trashFile: async () => {} })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const entry = (index: number) => ({ clientUuid: `u-${String(index).padStart(12, '0')}`, timestamp: index, segments: [{ type: 'text' as const, text: `t${index}` }] })
    for (let index = 0; index < SEGMENTS_SIDECAR_MAX_ENTRIES; index += 1) {
      await store.writeSegmentsMetadata(sid, entry(index))
    }
    // 超过登记上限的第 513 条照常写入（[prune RV-10] drop-oldest：不拒绝，淘汰最旧 1 条）
    const { evicted } = await store.writeSegmentsMetadata(sid, entry(SEGMENTS_SIDECAR_MAX_ENTRIES))
    expect(evicted).toBe(1)
    // 淘汰 warn 落日志（含原因与条数）
    expect(warnSpy.mock.calls.some((call) => String(call[0]).includes('sidecar-cap-drop-oldest'))).toBe(true)
    warnSpy.mockRestore()
    const sidecar = JSON.parse(readFileSync(join(root, 'ext-sessions', sid, 'attachments', 'segments.json'), 'utf-8')) as { entries: Array<{ clientUuid?: string }> }
    expect(sidecar.entries.length).toBe(SEGMENTS_SIDECAR_MAX_ENTRIES)
    expect(sidecar.entries.at(0)?.clientUuid).toBe('u-000000000001')
    expect(sidecar.entries.at(-1)?.clientUuid).toBe(`u-${String(SEGMENTS_SIDECAR_MAX_ENTRIES).padStart(12, '0')}`)
  })

  // [消息域重构] handler 回执透传淘汰凭据用例已删：session.writeSegments wire handler 随
  // RPC 退役（store 层 writeSegmentsMetadata 保留供 runtime 受理面直写，上方 store 级用例继续覆盖）。
})

describe('prune round2 · RV-13 cursor 翻页窗口钳制', () => {
  const TURNS = 100
  const TURN_BYTES = 50_000
  const turns = Array.from({ length: TURNS }, (_, index) => ({ entryId: `t${index}`, byteOffset: index * (TURN_BYTES + 1), byteLength: TURN_BYTES + 1, budgetBytes: TURN_BYTES }))
  const snapshot = { fileSize: TURNS * (TURN_BYTES + 1), mtimeMs: 1, scannedOffset: TURNS * (TURN_BYTES + 1), turns }

  it('翻页形状（selectIndexWindow）与快照形状（selectWindowEntries）同口径：非法 / 超默认预算回落默认预算', () => {
    const defaults = selectIndexWindow(snapshot as never, undefined)
    const huge = selectIndexWindow(snapshot as never, undefined, { limitTurns: 1e9, maxBytes: 1e15 })
    const nan = selectIndexWindow(snapshot as never, undefined, { limitTurns: Number.NaN, maxBytes: Number.NaN })
    expect(huge.loadedTurns).toBe(defaults.loadedTurns)
    expect(nan.loadedTurns).toBe(defaults.loadedTurns)
    expect(nan.truncated).toBe(defaults.truncated)
    const entries = turns.map((turn, index) => ({ ordinal: index, entryId: turn.entryId, type: 'message', role: 'user', bytes: turn.budgetBytes, oversize: false, entry: { type: 'message', id: turn.entryId, message: { role: 'user', content: 'x' } } }))
    expect(selectWindowEntries(entries, { limitTurns: 1e9, maxBytes: 1e15 }).length).toBe(selectWindowEntries(entries).length)
    expect(selectWindowEntries(entries, { limitTurns: Number.NaN }).length).toBe(selectWindowEntries(entries).length)
    expect(defaults.loadedTurns).toBeLessThanOrEqual(HISTORY_BUDGET.RECENT_TURNS)
  })
})

describe('prune round2 · RV-14 故障回执三段形态（可操作动作）', () => {
  it('session_log_unreadable 与 session_not_found 文案带 Next steps 恢复动作', () => {
    const file = join(root, 'rv14.jsonl')
    writeFileSync(file, line(headerLine(SID)))
    const tailReaders = new TailReaderRegistry({ resolveFile: () => file, send: () => {}, instance: 'round2', isActive: () => true })
    const chatLog = new FileLogService({ tailReaders })
    const messages: string[] = []
    const replies: Array<{ type: string; payload: Record<string, unknown> }> = []
    const ctx = {
      reply: (_ws: unknown, _id: string | undefined, type: string, payload: Record<string, unknown>) => { replies.push({ type, payload }) },
      send: () => {},
      sendError: (_ws: unknown, _code: string, message: string) => { messages.push(message) },
      nextPushId: () => 'push-1',
      messageBus: { subscribe: () => ({ snapshot: [], stateSnapshot: [], lastSeq: 0 }), registerSubscriber: () => {}, publish: () => {} },
      deliveryTopic: { sync: () => {} },
      sessionService: { chatLog, hasActiveSession: () => false, sessionExists: (id: string) => id === SID },
    } as unknown as SessionHandlerContext
    const handler = new SessionMessageHandler(ctx)
    chmodSync(file, 0o000)
    try {
      handler.handleSessionMessage({ type: 'session.history', payload: { sessionId: SID }, id: 'h1' } as ClientMessage, {} as never)
    } finally {
      chmodSync(file, 0o644)
    }
    handler.handleSessionMessage({ type: 'session.history', payload: { sessionId: 'unknown-sid' }, id: 'h2' } as ClientMessage, {} as never)
    expect(messages.length).toBe(2)
    for (const message of messages) {
      expect(message).toContain('Next steps')
      expect(message.toLowerCase()).toMatch(/check|refresh/)
    }
  })
})
})


// ======================================================================
// ← src/services/session/__tests__/tail-reader-prune-wave1.test.ts
// ======================================================================

describe('tail-reader-prune-wave1', () => {
let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'taiji-tail-prune-wave1-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  vi.restoreAllMocks()
})

const SID = 'sess-prune-wave1'

function makeReader(file: string, overrides: Partial<TailReaderDeps> = {}): { reader: TailReader; sent: string[]; pushed: TailReaderSnapshot[] } {
  const sent: string[] = []
  const pushed: TailReaderSnapshot[] = []
  const deps: TailReaderDeps = {
    resolveFile: () => file,
    send: (_sid, frame) => { sent.push(frame.type) },
    pushSnapshot: (_sid, snapshot) => { pushed.push(snapshot) },
    instance: 'prune-wave1-test',
    isActive: () => true,
    ...overrides,
  }
  return { reader: new TailReader(SID, deps), sent, pushed }
}

function messageEntry(id: string, parentId: string | null, role: string, text: string): Record<string, unknown> {
  return { type: 'message', id, parentId, timestamp: 't', message: { role, content: [{ type: 'text', text }], timestamp: 1 } }
}

function headerLine(id: string): string {
  return JSON.stringify({ type: 'session', version: 3, id, timestamp: 't', cwd: root })
}

describe('prune wave1 · message 行形状校验（B4-2/B4-4）', () => {
  it('message 缺失 / null / role 非字符串 / id 非字符串的行按畸形分类', () => {
    const missing = scanTailLine(JSON.stringify({ type: 'message', id: 'f1', parentId: null, timestamp: 't' }), 1)
    expect(missing.malformed).toBe(true)
    const nullMessage = scanTailLine(JSON.stringify({ type: 'message', id: 'f2', message: null }), 2)
    expect(nullMessage.malformed).toBe(true)
    const badRole = scanTailLine(JSON.stringify({ type: 'message', id: 'f3', message: { role: 7, content: [] } }), 3)
    expect(badRole.malformed).toBe(true)
    const numericId = scanTailLine(JSON.stringify({ type: 'message', id: 7, message: { role: 'user', content: [] } }), 4)
    expect(numericId.malformed).toBe(true)
    const valid = scanTailLine(JSON.stringify(messageEntry('ok1', null, 'user', 'hi')), 5)
    expect(valid.malformed).toBeUndefined()
    expect(valid.entryId).toBe('ok1')
  })

  it('伪造行不发确认帧、走有界跳过并占序号位，快照不产出缺 ordinal 消息', () => {
    const file = join(root, 'forged.jsonl')
    writeFileSync(file, [
      headerLine(SID),
      JSON.stringify(messageEntry('u1', null, 'user', 'q1')),
      JSON.stringify({ type: 'message', id: 'f1', parentId: 'u1', timestamp: 't' }),
      JSON.stringify(messageEntry('a1', 'u1', 'assistant', 'r1')),
    ].join('\n') + '\n')
    const { reader, sent } = makeReader(file)
    reader.drainPending()
    // 初始化即跳过畸形行：不发确认帧
    expect(sent).toEqual([])
    const snapshot = reader.snapshot()
    for (const message of snapshot.messages) expect(message.ordinal).toBeDefined()
    expect(snapshot.messages.map((message) => message.id)).toEqual(['u1', 'a1'])
    // 追加伪造行（事件拍）：首拍 hold + warn，第二拍有界跳过并占序号位
    const warns: string[] = []
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => { warns.push(args.map(String).join(' ')) })
    appendFileSync(file, `${JSON.stringify({ type: 'message', id: 'f2', parentId: 'a1', timestamp: 't' })}\n`)
    reader.drainPending()
    expect(sent).toEqual([])
    expect(warns.some((line) => line.includes('malformed JSON'))).toBe(true)
    reader.drainPending()
    expect(sent).toEqual([])
    const snapshotAfter = reader.snapshot()
    expect(snapshotAfter.messages.map((message) => message.id)).toEqual(['u1', 'a1'])
    // 畸形行占序号位：header(0) u1(1) f1(2,跳过) a1(3) f2(4,跳过)
    expect(reader.watermark).toBe(4)
  })
})

describe('prune wave1 · 非常规文件守卫（B5-1）', () => {
  it('目录占位时快照携带 readFailed，不产出成功空快照', () => {
    const file = join(root, 'dir.jsonl')
    mkdirSync(file)
    const { reader } = makeReader(file)
    const snapshot = reader.snapshot({ checkIdentity: true })
    expect(snapshot.readFailed).toBeDefined()
    expect(snapshot.messages).toEqual([])
    expect(snapshot.watermark).toBe(-1)
  })

  it('readTailFileIdentityInfo 对目录占位回错误形态、对缺失文件回 ok 空读', () => {
    const dir = join(root, 'as-dir')
    mkdirSync(dir)
    expect(readTailFileIdentityInfo(dir).status).toBe('error')
    expect(readTailFileIdentityInfo(join(root, 'missing.jsonl'))).toEqual({ status: 'ok', bytesRead: 0 })
    expect(readTailFileIdentityInfo(undefined)).toEqual({ status: 'ok', bytesRead: 0 })
  })

  it('符号链接指向字符设备时身份读拒绝（不进入无界读）', () => {
    const link = join(root, 'zero-link.jsonl')
    symlinkSync('/dev/zero', link)
    const identity = readTailFileIdentityInfo(link)
    expect(identity.status).toBe('error')
  })
})

describe('prune wave1 · 读错误与身份变化严格分流（B5-2/C7-1）', () => {
  function sessionFile(name: string): string {
    const file = join(root, name)
    writeFileSync(file, [
      headerLine(SID),
      JSON.stringify(messageEntry('u1', null, 'user', 'q1')),
      JSON.stringify(messageEntry('a1', 'u1', 'assistant', 'r1')),
    ].join('\n') + '\n')
    return file
  }

  it('已建立身份后文件不可读：pathVersion 不动、记录不丢、不推快照、快照带 readFailed', () => {
    const file = sessionFile('unreadable.jsonl')
    const { reader, pushed } = makeReader(file)
    reader.drainPending()
    reader.observeFrame({ type: 'message.notice', payload: { sessionId: SID, key: 'n1', kind: 'skill', text: 'inline', afterOrdinal: 2 } } as never)
    const base = reader.snapshot({ checkIdentity: true })
    expect(base.pathVersion.n).toBe(0)
    expect(base.notices).toHaveLength(1)
    chmodSync(file, 0o000)
    const failed = reader.snapshot({ checkIdentity: true })
    expect(failed.readFailed).toBeDefined()
    expect(failed.pathVersion.n).toBe(0)
    expect(failed.notices).toHaveLength(1)
    expect(pushed).toHaveLength(0)
    chmodSync(file, 0o644)
    const recovered = reader.snapshot({ checkIdentity: true })
    expect(recovered.readFailed).toBeUndefined()
    expect(recovered.messages.map((message) => message.id)).toEqual(['u1', 'a1'])
    expect(recovered.notices).toHaveLength(1)
  })

  it('已 hydrate 后目录占位：显式快照回错误形态，缓存回退上一良好视图，core 视图不缩水由消费方保证', () => {
    const file = sessionFile('dir-swap.jsonl')
    const { reader, pushed } = makeReader(file)
    reader.drainPending()
    const base = reader.snapshot({ checkIdentity: true })
    expect(base.messages).toHaveLength(2)
    rmSync(file)
    mkdirSync(file)
    const failed = reader.snapshot({ checkIdentity: true })
    expect(failed.readFailed).toBeDefined()
    expect(failed.messages).toHaveLength(2)
    expect(failed.pathVersion.n).toBe(0)
    expect(pushed).toHaveLength(0)
  })

  it('首行超 4096 字节（身份头截断）：不重启、n 不逐拍递增', () => {
    const file = join(root, 'big-header.jsonl')
    writeFileSync(file, [
      JSON.stringify({ type: 'session', version: 3, id: SID, timestamp: 't', cwd: root, note: 'x'.repeat(5000) }),
      JSON.stringify(messageEntry('u1', null, 'user', 'q1')),
    ].join('\n') + '\n')
    const { reader } = makeReader(file)
    reader.drainPending()
    const first = reader.snapshot({ checkIdentity: true })
    const second = reader.snapshot({ checkIdentity: true })
    expect(first.pathVersion.n).toBe(0)
    expect(second.pathVersion.n).toBe(0)
    expect(second.messages.map((message) => message.id)).toEqual(['u1'])
  })

  it('真实整文件改写仍走身份重启（保护行为不回归）', () => {
    const file = sessionFile('rewrite.jsonl')
    const { reader } = makeReader(file)
    reader.drainPending()
    expect(reader.snapshot({ checkIdentity: true }).pathVersion.n).toBe(0)
    writeFileSync(file, [
      headerLine('session-Z-rewritten'),
      JSON.stringify(messageEntry('u9', null, 'user', 'q9')),
      JSON.stringify(messageEntry('a9', 'u9', 'assistant', 'r9')),
    ].join('\n') + '\n')
    const after = reader.snapshot({ checkIdentity: true })
    expect(after.pathVersion.n).toBe(1)
    expect(after.messages.map((message) => message.id)).toEqual(['u9', 'a9'])
  })
})

describe('prune wave1 · BOM 与日志身份（B5-4）', () => {
  it('带 BOM 的会话文件身份建立成功，整文件改写仍被识别', () => {
    const file = join(root, 'bom.jsonl')
    const body = [
      headerLine('session-A'),
      JSON.stringify(messageEntry('e1', null, 'user', 'q1')),
    ].join('\n') + '\n'
    writeFileSync(file, '\uFEFF' + body)
    const identity = readTailFileIdentityInfo(file)
    expect(identity.status).toBe('ok')
    expect(identity.status === 'ok' && identity.id).toBe('session-A')
    const { reader } = makeReader(file)
    reader.drainPending()
    expect(reader.snapshot({ checkIdentity: true }).pathVersion.n).toBe(0)
    writeFileSync(file, '\uFEFF' + [headerLine('session-Z'), JSON.stringify(messageEntry('e1', null, 'user', 'q1'))].join('\n') + '\n')
    expect(reader.snapshot({ checkIdentity: true }).pathVersion.n).toBe(1)
  })
})

describe('prune wave1 · 快照前缀排除水位豁免（A1-2/B4-3）', () => {
  it('流式起步时历史行不被前缀排除，live 确认行仍被排除（F01core 保留）', () => {
    const file = join(root, 'floor.jsonl')
    writeFileSync(file, [
      headerLine(SID),
      JSON.stringify(messageEntry('u1', null, 'user', '第一个问题')),
      JSON.stringify(messageEntry('a1', 'u1', 'assistant', '好的，这是第一个回答')),
      JSON.stringify(messageEntry('u2', 'a1', 'user', '第二个问题')),
    ].join('\n') + '\n')
    const { reader } = makeReader(file)
    reader.drainPending()
    expect(reader.snapshot().messages.map((message) => message.id)).toEqual(['u1', 'a1', 'u2'])
    reader.observeFrame({ type: 'message.message_start', payload: { key: 'a-live' } } as never)
    reader.observeFrame({ type: 'message.delta_batch', payload: { deltas: [{ key: 'a-live', contentIndex: 0, type: 'text', from: 0, text: '好的' }] } } as never)
    const during = reader.snapshot()
    expect(during.messages.map((message) => message.id)).toEqual(['u1', 'a1', 'u2'])
    expect(during.inflight.state).toBe('known-present')
  })

  it('tracker 开启后落盘的未确认行仍按前缀排除（快照不含持久层与在途副本双份）', () => {
    const file = join(root, 'floor-post.jsonl')
    writeFileSync(file, [
      headerLine(SID),
      JSON.stringify(messageEntry('u1', null, 'user', 'q')),
    ].join('\n') + '\n')
    const { reader } = makeReader(file)
    reader.drainPending()
    reader.observeFrame({ type: 'message.message_start', payload: { key: 'a-live' } } as never)
    const a2 = messageEntry('a2', 'u1', 'assistant', '好的，这是新回答')
    appendFileSync(file, `${JSON.stringify(a2)}\n`)
    reader.drainPending()
    reader.observeFrame({ type: 'message.delta_batch', payload: { deltas: [{ key: 'a-live', contentIndex: 0, type: 'text', from: 0, text: '好的' }] } } as never)
    const during = reader.snapshot()
    // a2 尚无 live 确认（无 pending 帧），开启后落盘 + 前缀命中 → 由在途副本代表，不进快照
    expect(during.messages.map((message) => message.id)).toEqual(['u1'])
    expect(during.messages.every((message) => message.id !== 'a2')).toBe(true)
  })
})

describe('prune wave1 · 超阈值 custom 行身份提取（B4-5）', () => {
  it('pi 键序（data 在 id 前）的超阈值 custom 行从行尾窗口提取 id/parentId', () => {
    const bigData = { blob: 'b'.repeat(TAIL_READ_INLINE_MAX_BYTES + 4096) }
    const line = JSON.stringify({ type: 'custom', customType: 'taiji.example', data: bigData, id: 'big-custom', parentId: 'a1', timestamp: 't' })
    const scanned = scanTailLine(line, 3)
    expect(scanned.oversize).toBe(true)
    expect(scanned.entryId).toBe('big-custom')
    expect(scanned.parentId).toBe('a1')
    expect(scanned.type).toBe('custom')
  })

  it('超阈值 custom 行落盘不断链：pathVersion 不递增、后续 entry 正常确认', () => {
    const file = join(root, 'oversize-custom.jsonl')
    writeFileSync(file, [
      headerLine(SID),
      JSON.stringify(messageEntry('u1', null, 'user', 'q1')),
      JSON.stringify(messageEntry('a1', 'u1', 'assistant', 'answer')),
    ].join('\n') + '\n')
    const { reader, sent, pushed } = makeReader(file)
    reader.drainPending()
    const bigLine = JSON.stringify({ type: 'custom', customType: 'taiji.example', data: { blob: 'b'.repeat(TAIL_READ_INLINE_MAX_BYTES + 4096) }, id: 'big-custom', parentId: 'a1', timestamp: 't' })
    appendFileSync(file, `${bigLine}\n`)
    reader.drainPending()
    expect(reader.pathVersion.n).toBe(0)
    expect(sent).toContain('message.entry_appended')
    appendFileSync(file, `${JSON.stringify(messageEntry('u2', 'big-custom', 'user', 'after'))}\n`)
    reader.drainPending()
    expect(reader.pathVersion.n).toBe(0)
    expect(pushed).toHaveLength(0)
    expect(reader.snapshot().messages.map((message) => message.id)).toEqual(['u1', 'a1', 'u2'])
  })
})

describe('prune wave1 · 常规文件守卫下的读路径（B5-1 补充）', () => {
  it('尾读器读全文件与增量块后游标推进与文件长度一致', () => {
    const file = join(root, 'regular.jsonl')
    writeFileSync(file, [
      headerLine(SID),
      JSON.stringify(messageEntry('u1', null, 'user', 'q1')),
      JSON.stringify(messageEntry('a1', 'u1', 'assistant', 'r1')),
    ].join('\n') + '\n')
    const { reader } = makeReader(file)
    reader.drainPending()
    expect(reader.dump().cursor).toBe(readFileSync(file).length)
  })

  it('增量读期间路径被置换为目录：读失败降级（状态保持、快照带 readFailed、不推快照），不阻塞', () => {
    const file = join(root, 'dir-swap.jsonl')
    writeFileSync(file, [
      headerLine(SID),
      JSON.stringify(messageEntry('u1', null, 'user', 'q1')),
    ].join('\n') + '\n')
    const { reader, pushed } = makeReader(file)
    reader.drainPending()
    expect(reader.hasTailState()).toBe(true)
    const good = reader.snapshot({ checkIdentity: true })
    expect(good.messages.map((message) => message.id)).toEqual(['u1'])
    rmSync(file)
    mkdirSync(file)
    reader.observeFrame({ type: 'message.notice', payload: { sessionId: SID, key: 'n-swap', kind: 'skill', text: 'inline', afterOrdinal: 1 } } as never)
    const snapshot = reader.snapshot({ checkIdentity: true })
    expect(snapshot.readFailed).toBeDefined()
    expect(snapshot.pathVersion.n).toBe(0)
    expect(snapshot.notices).toHaveLength(1)
    expect(pushed).toHaveLength(0)
    // 置换前有上一良好缓存：装配回退该视图，绝不产出空快照
    expect(snapshot.messages.map((message) => message.id)).toEqual(['u1'])
  })
})

// ── [chat-log] 块累积偏移锚 / 文件索引 clientUuid 映射 / 绑定门面（装配分支覆盖） ──
describe('[chat-log] block tracker / file index / binding 装配分支', () => {
  it('BlockTextTracker.accumulate：二次 delta 返回块内绝对偏移锚', () => {
    const tracker = new BlockTextTracker()
    tracker.reset('m-anchor')
    expect(tracker.accumulate('text', 0, 'ab')).toEqual({ key: 'm-anchor', from: 0, bytes: 2 })
    expect(tracker.accumulate('text', 0, 'cd')).toEqual({ key: 'm-anchor', from: 2, bytes: 4 })
  })

  it('TailReaderFileIndex.note：entryId → ordinal / parentId 入表（clientUuid 映射面已随身份换源退役）', () => {
    const index = new TailReaderFileIndex()
    index.note({
      ordinal: 1,
      entryId: 'e-line',
      parentId: 'p-line',
      type: 'message',
      entry: {
        type: 'message',
        id: 'e-line',
        parentId: 'p-line',
        timestamp: '2026-01-01T00:00:00Z',
        message: { role: 'user', content: 'hi', timestamp: 0 },
      },
      bytes: 1,
      oversize: false,
    })
    expect(index.readOrdinals(undefined, new Map()).get('e-line')).toBe(1)
    expect(index.parentOf('e-line')).toBe('p-line')
  })

  it('SessionChatLogBinding：未绑定 port = undefined，bind 后暴露可消费的日志端口', () => {
    const binding = new SessionChatLogBinding()
    expect(binding.port).toBeUndefined()
    binding.bind({ tailReaders: {} as never })
    expect(binding.port).toBeDefined()
  })
})

// ── [chat-log C7-6] 待确认匹配原语（tail-reader-frame 纯函数族） ──
describe('[chat-log] tail-reader-frame 角色/摘要/待确认匹配', () => {
  it('shortDigest：FNV-1a 32 位十六进制串（稳定且区分输入）', () => {
    expect(shortDigest('abc')).toMatch(/^[0-9a-f]+$/)
    expect(shortDigest('abc')).toBe(shortDigest('abc'))
    expect(shortDigest('abc')).not.toBe(shortDigest('abd'))
  })

  it('messageRole：custom_message / message 四角色 / custom 字段 / 非法形态', () => {
    expect(messageRole({ type: 'custom_message' })).toBe('custom')
    expect(messageRole({ type: 'other' })).toBeUndefined()
    expect(messageRole({ type: 'message', message: 'not-record' })).toBeUndefined()
    expect(messageRole({ type: 'message', message: { role: 'user' } })).toBe('user')
    expect(messageRole({ type: 'message', message: { role: 'custom' } })).toBe('custom')
    expect(messageRole({ type: 'message', message: { role: 'assistant', customType: 'x' } })).toBe('custom')
    expect(messageRole({ type: 'message', message: { role: 'nope' } })).toBeUndefined()
  })

  it('tailLineRole：非超阈值走 messageRole；超阈值走 type/role 轻量字段', () => {
    expect(tailLineRole({ entry: { type: 'message', message: { role: 'user' } } } as never)).toBe('user')
    expect(tailLineRole({ oversize: true, type: 'custom_message' } as never)).toBe('custom')
    expect(tailLineRole({ oversize: true, role: 'toolResult' } as never)).toBe('toolResult')
    expect(tailLineRole({ oversize: true, role: 'unknown' } as never)).toBeUndefined()
  })

  it('digestOf：custom 取 customType/content（message 包裹或 entry 直取），其余取 message', () => {
    const customDirect = digestOf({ type: 'custom_message', customType: 'c', content: 'x' }, 'custom')
    expect(customDirect).toBe(JSON.stringify({ customType: 'c', content: 'x' }))
    const customWrapped = digestOf({ type: 'message', message: { role: 'custom', customType: 'c2', content: 'y' } }, 'custom')
    expect(customWrapped).toBe(JSON.stringify({ customType: 'c2', content: 'y' }))
    const normal = digestOf({ type: 'message', message: { role: 'user', content: 'z' } }, 'user')
    expect(normal).toBe(JSON.stringify({ role: 'user', content: 'z' }))
  })

  it('frameRoleAndDigest：入口形态拒绝 / 正常摘要 / 超阈值摘要置空（两档）', () => {
    expect(frameRoleAndDigest({ type: 'message.entry_appended', payload: {} } as never)).toBeUndefined()
    expect(frameRoleAndDigest({ type: 'message.entry_appended', payload: { entry: { type: 'other' } } } as never)).toBeUndefined()

    const ok = frameRoleAndDigest({ type: 'message.entry_appended', payload: { entry: { type: 'message', message: { role: 'user', content: 'hi' } } } } as never)
    expect(ok).toMatchObject({ role: 'user', digest: JSON.stringify({ role: 'user', content: 'hi' }) })

    const huge = frameRoleAndDigest({
      type: 'message.entry_appended',
      payload: { entry: { type: 'message', message: { role: 'assistant', content: 'x'.repeat(300_000) } } },
    } as never)
    expect(huge).toMatchObject({ role: 'assistant', digest: '' })

    const nearLimit = frameRoleAndDigest({
      type: 'message.entry_appended',
      payload: {
        entry: {
          type: 'message',
          id: 'e',
          parentId: null,
          timestamp: 't',
          padding: 'p'.repeat(3_000),
          message: { role: 'assistant', content: 'y'.repeat(259_900) },
        },
      },
    } as never)
    expect(nearLimit).toMatchObject({ role: 'assistant', digest: '' })
  })

  it('lineMatchesPending：超阈值弱匹配 / 空摘要拒绝 / custom 与普通角色摘要匹配', () => {
    const base = { key: 'k', bytes: 600, frame: {} as never, forwarded: false }
    expect(lineMatchesPending({ oversize: true, role: 'assistant', bytes: 500 } as never, { ...base, role: 'assistant', digest: '' })).toBe(true)
    expect(lineMatchesPending({ oversize: true, role: 'assistant', bytes: 100 } as never, { ...base, role: 'assistant', digest: '' })).toBe(false)
    expect(lineMatchesPending({ oversize: false, entry: { type: 'message', message: { role: 'user' } } } as never, { ...base, role: 'user', digest: '' })).toBe(false)

    const customDigest = digestOf({ type: 'custom_message', customType: 'c', content: 'x' }, 'custom')
    expect(lineMatchesPending({ entry: { type: 'custom_message', customType: 'c', content: 'x' } } as never, { ...base, role: 'custom', digest: customDigest })).toBe(true)
    expect(lineMatchesPending({ entry: { type: 'message', message: { role: 'user' } } } as never, { ...base, role: 'custom', digest: customDigest })).toBe(false)

    const userDigest = digestOf({ type: 'message', message: { role: 'user', content: 'hi' } }, 'user')
    expect(lineMatchesPending({ entry: { type: 'message', message: { role: 'user', content: 'hi' } } } as never, { ...base, role: 'user', digest: userDigest })).toBe(true)
    expect(lineMatchesPending({ entry: { type: 'message', message: { role: 'assistant', content: 'hi' } } } as never, { ...base, role: 'user', digest: userDigest })).toBe(false)
    expect(lineMatchesPending({ entry: { notMessage: true } } as never, { ...base, role: 'user', digest: userDigest })).toBe(false)
  })

  it('frameKey：key / messageId / 空串按角色分流（assistant 空串，其余 m-uuid）', () => {
    expect(frameKey({ type: 'x', payload: { key: 'k1' } } as never, 'user')).toBe('k1')
    expect(frameKey({ type: 'x', payload: { messageId: 'm1' } } as never, 'user')).toBe('m1')
    expect(frameKey({ type: 'x', payload: { key: '' } } as never, 'assistant')).toBe('')
    expect(frameKey({ type: 'x', payload: {} } as never, 'user')).toMatch(/^m-[0-9a-f-]{36}$/)
    expect(frameKey({ type: 'x', payload: 'not-record' } as never, 'assistant')).toBe('')
  })

  it('withoutLegacyFields：剥除 seq / epoch，其余原样', () => {
    expect(withoutLegacyFields({ sessionId: 's', seq: 1, epoch: 2, text: 't' })).toEqual({ sessionId: 's', text: 't' })
  })
})
})
