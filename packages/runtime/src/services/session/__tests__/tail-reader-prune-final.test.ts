/**
 * prune final 回归（.run/prune-review2-findings.json RV2-* 行为级修复的仓内锁定）：
 * RV2-1（segments.json 写路径占位处置：损坏隔离 + 收复）/ RV2-2（sidecar 异步读前置守卫）/
 * RV2-8（链签名清除收窄）/ RV2-10（超阈值按需解析 id 一致性核对）。
 * RV2-3/RV2-4 锁定在 extensions/taiji/host-internals/src/__tests__/msg-id-mapper.test.ts
 * （顺序捕获 + 惰性跳头 + 队列上限），RV2-5/RV2-6 锁定在 tail-reader-prune-wave2.test.ts
 * （A2-4 两条件回收），RV2-7 锁定在 wave2 A1-3 与既有 subscribe 门用例（sessionExists 扩宽
 * 后未知 id 拦截语义不变）。mutation 锚 = 各源文件 PRUNE5-RV2*- 标记注释。
 */
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AttachmentStore } from '../attachment-store.js'
import { getAttachmentsDir } from '@taiji/shared/paths'
import { SessionHistoryReader } from '../history-reader.js'
import { buildTailReaderSnapshot, TailReaderFileSnapshotCache } from '../tail-reader-snapshot.js'
import { TAIL_READ_INLINE_MAX_BYTES } from '../tail-reader-file.js'
import { InflightTracker } from '../event-interpreter-inflight-tracker.js'
import type { TailReaderDeps } from '../tail-reader.js'
import { TailReader } from '../tail-reader.js'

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
      clientUuidMap: new Map(),
      clientUuidRevision: 0,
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
      clientUuidMap: new Map(),
      clientUuidRevision: 0,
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
