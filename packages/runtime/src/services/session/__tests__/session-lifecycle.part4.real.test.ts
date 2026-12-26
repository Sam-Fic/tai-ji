/** @real-impl src/infra/pi/pi-paths.ts, src/infra/pi/session-file-utils.ts, src/services/message-bus/message-bus.ts, src/services/ports/pi-engine.ts, src/services/session/import-source-zcode.ts, src/services/session/import-source.ts, src/services/session/message-dispatcher.ts, src/services/session/session-internal.ts, src/services/session/types.ts, src/services/workspace/workspace-service.ts */
// 机械合并产物（跨目录合并，相对路径已重算）；源文件见各节横幅。
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { ServerMessage } from '@taiji/shared'
import { normalizeZcodeSessionId, openZcodeSessionDb, zcodeCandidateKey } from '@zhushanwen/zcode-session-source'
import { getSessionsDir } from '../../../infra/pi/pi-paths.js'
import { invalidateScanDirCache, scanPiSessions } from '../../../infra/pi/session-file-utils.js'
import { SNAPSHOT_TMP_PREFIX } from '../../../../../zcode-session-source/src/recovery.ts'
import { ImportServiceError as ImportServiceError_z2 } from '../import-source.js'
import { ZcodeImportSource } from '../import-source-zcode.js'
import { MessageDispatcher } from '../message-dispatcher.js'
import type { IDispatcherSessionOps } from '../session-internal.js'
import type { IManagedSessionView } from '../types.js'
import type { IMessageBus } from '../../message-bus/message-bus.js'
import type { IProcessManager, IPiEngine, PiBashResult } from '../../ports/pi-engine.js'
import type { WorkspaceService } from '../../workspace/workspace-service.js'

// C1 回归锚基建：openZcodeSessionDb 以 vi.fn 包装（默认透传真实现，既有用例行为
// 不变）——dispose 契约用例以 mockImplementation 模拟 L3 命中形态（见该 describe 说明）。
vi.mock('@zhushanwen/zcode-session-source', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@zhushanwen/zcode-session-source')>()
  return { ...actual, openZcodeSessionDb: vi.fn((dbPath: string) => actual.openZcodeSessionDb(dbPath)) }
})

let fixturesRoot_m2: string


/** fixture 库 session 行种子。 */
interface SessionSeed {  // oe-exempt:20261027:test:
  id: string
  title: string
  directory: string
  taskType: string
  timeCreated: number
  timeUpdated: number
}


/** fixture 库 message 行种子（id 需与 parts 的隐式 message_id `m-${i}` 形态对齐）。 */
interface MessageSeed {  // oe-exempt:20261027:test:
  id: string
  sessionId: string
  sequence: number
  /** message.data 列 JSON 字符串（converter 消费 role/time 字段）。 */
  data: string
}


/**
 * 建最小列集 fixture 库（宿主 schema 0.16.5 的消费方子集：session 六列 + message/part
 * 存在性 + schema_migration）。parts 直挂 session_id（本单元的字节聚合只消费
 * part.session_id/part.data）；messages 缺省不插（getSessionTranscript LEFT JOIN 从
 * message 侧起查，空表 = 空会话）；需要转换器消费行集时（compaction 降级明细）插入。
 */
function buildFixtureDb(
  dbPath: string,
  sessions: SessionSeed[],
  parts: Array<{ sessionId: string; data: string }>,
  messages: MessageSeed[] = [],
  opts?: { omitSessionTable?: boolean; schemaVersion?: string },
): void {
  const db = new DatabaseSync(dbPath)
  try {
    db.exec('BEGIN')
    db.exec('CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, sequence INTEGER, data TEXT NOT NULL)')
    db.exec(
      'CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT NOT NULL, session_id TEXT NOT NULL, sequence INTEGER, data TEXT NOT NULL)',
    )
    if (!opts?.omitSessionTable) {
      db.exec(
        'CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT NOT NULL, title TEXT NOT NULL, ' +
          "task_type TEXT NOT NULL DEFAULT 'interactive', time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL)",
      )
      const ins = db.prepare('INSERT INTO session (id, directory, title, task_type, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?)')
      for (const s of sessions) ins.run(s.id, s.directory, s.title, s.taskType, s.timeCreated, s.timeUpdated)
    }
    const insPart = db.prepare('INSERT INTO part (id, message_id, session_id, sequence, data) VALUES (?, ?, ?, ?, ?)')
    parts.forEach((p, i) => insPart.run(`p-${i}`, `m-${i}`, p.sessionId, i, p.data))
    const insMsg = db.prepare('INSERT INTO message (id, session_id, sequence, data) VALUES (?, ?, ?, ?)')
    for (const m of messages) insMsg.run(m.id, m.sessionId, m.sequence, m.data)
    db.exec(
      'CREATE TABLE schema_migration (id TEXT PRIMARY KEY, checksum TEXT NOT NULL, app_version TEXT, time_applied INTEGER NOT NULL)',
    )
    db.prepare('INSERT INTO schema_migration (id, checksum, app_version, time_applied) VALUES (?, ?, ?, ?)').run(
      '0001_seed',
      'x',
      opts?.schemaVersion ?? '0.16.5',
      1,
    )
    db.exec('COMMIT')
  } finally {
    db.close()
  }
}


/** 预置一个太极扫描集 session 文件（header.id = 归一化形态打标域断言用）。 */
function seedTaijiSession(id: string): void {
  const fileName = `2026-01-01T00.00.00.000Z_${id}.jsonl`
  const filePath = join(getSessionsDir(), fileName)
  mkdirSync(getSessionsDir(), { recursive: true })
  writeFileSync(
    filePath,
    `${JSON.stringify({ type: 'session', version: 3, id, cwd: '/tmp/zc-seed-cwd', timestamp: '2026-01-01T00:00:00.000Z' })}\n`,
  )
}


function makeSource(dbPath: string): ZcodeImportSource {
  return new ZcodeImportSource({ getHostDbPath: () => dbPath })
}


function codeOf_m2(e: unknown): string {
  return (e as ImportServiceError_z2).code
}


async function catchCode_z3(work: () => Promise<unknown>): Promise<string> {
  try {
    await work()
  } catch (e) {
    return codeOf_m2(e)
  }
  return expect.unreachable('expected ImportServiceError but call succeeded')
}

// ======================================================================
// ← src/__tests__/import-source-zcode.test.ts
// ======================================================================
describe('wiring-bundle', () => {
describe('import-source-zcode', () => {
beforeAll(() => {
  fixturesRoot_m2 = mkdtempSync(join(tmpdir(), 'import-source-zcode-'))
})
afterAll(() => {
  rmSync(fixturesRoot_m2, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  // alreadyImported 用例预置进 tmp dataDir sessions 根的种子文件随 globalSetup teardown 回收
})
describe('ZcodeImportSource.listCandidates', () => {
  let dbPath: string
  let existingDir: string

  beforeAll(() => {
    existingDir = join(fixturesRoot_m2, 'proj-exists')
    mkdirSync(existingDir, { recursive: true })
    dbPath = join(fixturesRoot_m2, 'zc-candidates.sqlite')
    buildFixtureDb(
      dbPath,
      [
        // time_updated 降序断言：newest → interactive-b → subagent（排除）→ fork → oldest
        { id: 'sess_0198old0-0000-0000-0000-000000000001', title: 'Oldest interactive', directory: '/tmp/zc-proj-alpha', taskType: 'interactive', timeCreated: 1000, timeUpdated: 1000 },
        { id: 'sess_0198frk0-0000-0000-0000-000000000002', title: 'A fork session', directory: '/tmp/zc-proj-alpha', taskType: 'fork', timeCreated: 2000, timeUpdated: 3000 },
        { id: 'sess_0198sub0-0000-0000-0000-000000000003', title: 'Subagent child noise', directory: '/tmp/zc-proj-alpha', taskType: 'subagent_child', timeCreated: 3000, timeUpdated: 4000 },
        { id: 'sess_0198sid0-0000-0000-0000-000000000004', title: 'Side chat session', directory: existingDir, taskType: 'selection_side_chat', timeCreated: 4000, timeUpdated: 5000 },
        { id: 'sess_0198new0-0000-0000-0000-000000000005', title: 'Newest interactive', directory: existingDir, taskType: 'interactive', timeCreated: 5000, timeUpdated: 6000 },
      ],
      [
        // 字节口径：'中文'=6B + 'abc'=3B → sid005 共 9B；sid004 无 part → 0
        { sessionId: 'sess_0198new0-0000-0000-0000-000000000005', data: '中文' },
        { sessionId: 'sess_0198new0-0000-0000-0000-000000000005', data: 'abc' },
      ],
    )
  })

  it('D8：排除 subagent_child，interactive/fork/selection_side_chat 全在列；字段映射/降序/total/dirs/cwdExists/size 字节口径', async () => {
    const reply = await makeSource(dbPath).listCandidates({})

    // D8 负面断言（A8 单测化）：subagent_child 行不出现在 items，也不计入 total
    expect(reply.total).toBe(4)
    expect(reply.items.map((i) => i.sessionId)).toEqual([
      'sess_0198new0-0000-0000-0000-000000000005',
      'sess_0198sid0-0000-0000-0000-000000000004',
      'sess_0198frk0-0000-0000-0000-000000000002',
      'sess_0198old0-0000-0000-0000-000000000001',
    ])

    const newest = reply.items[0]
    expect(newest.name).toBe('Newest interactive')
    expect(newest.cwd).toBe(existingDir)
    expect(newest.sourcePath).toBe(dbPath)
    expect(newest.lastModified).toBe(6000)
    expect(newest.dirLabel).toBe(basename(existingDir))
    expect(newest.cwdExists).toBe(true)
    expect(newest.alreadyImported).toBe(false)
    // 真字节口径：'中文' UTF-8 6B + 'abc' 3B = 9（字符数口径会是 3+3=6——CAST BLOB 断言区分）
    expect(newest.size).toBe(9)

    const side = reply.items[1]
    expect(side.cwdExists).toBe(true) // existingDir 真实存在
    expect(side.size).toBe(null) // 无 part 会话大小未知（null ≠ 0 假数据，RT-5#10）
    const oldest = reply.items[3]
    expect(oldest.cwd).toBe('/tmp/zc-proj-alpha')
    expect(oldest.cwdExists).toBe(false)
    expect(oldest.dirLabel).toBe('zc-proj-alpha')

    // dirs：按 dirLabel 聚合自过滤前全集（label 排序），与搜索独立
    expect(reply.dirs).toEqual([
      { label: basename(existingDir), count: 2 },
      { label: 'zc-proj-alpha', count: 2 },
    ])
  })

  it('RT-5#10：bytes 非 number（part.data 全 NULL 的组 SUM=NULL）→ warn 留痕 + size 保持 null（不显示 0 B）', async () => {
    // 手搓可空 data 列的最小库（fixture builder 的 part.data NOT NULL，造不出 SUM=NULL）
    const nullDataDb = join(fixturesRoot_m2, 'zc-null-bytes.sqlite')
    const db = new DatabaseSync(nullDataDb)
    try {
      db.exec('BEGIN')
      db.exec(
        'CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT NOT NULL, title TEXT NOT NULL, ' +
          "task_type TEXT NOT NULL DEFAULT 'interactive', time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL)",
      )
      db.prepare('INSERT INTO session (id, directory, title, task_type, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?)')
        .run('sess_0198nul0-0000-0000-0000-000000000009', '/tmp/zc-null-cwd', 'Null bytes', 'interactive', 1000, 2000)
      db.exec('CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT NOT NULL, session_id TEXT NOT NULL, sequence INTEGER, data TEXT)')
      db.prepare('INSERT INTO part (id, message_id, session_id, sequence, data) VALUES (?, ?, ?, ?, ?)')
        .run('p-null', 'm-1', 'sess_0198nul0-0000-0000-0000-000000000009', 0, null)
      db.exec('CREATE TABLE schema_migration (id TEXT PRIMARY KEY, checksum TEXT NOT NULL, app_version TEXT, time_applied INTEGER NOT NULL)')
      db.prepare('INSERT INTO schema_migration (id, checksum, app_version, time_applied) VALUES (?, ?, ?, ?)').run('0001_seed', 'x', '0.16.5', 1)
      db.exec('COMMIT')
    } finally {
      db.close()
    }

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const reply = await makeSource(nullDataDb).listCandidates({})
      expect(reply.items).toHaveLength(1)
      expect(reply.items[0]!.size).toBe(null) // null = 大小未知，非 0 B 假数据
      const warnMsg = warnSpy.mock.calls.map((c) => String(c[0])).find((m) => m.includes('bytes 非 number'))
      expect(warnMsg).toBeDefined()
      expect(warnMsg).toContain('sess_0198nul0-0000-0000-0000-000000000009')
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('query 匹配：name / sessionId / directory / dirLabel，case-insensitive；sourcePath（db 路径占位）不参与', async () => {
    const source = makeSource(dbPath)
    // name（title）case-insensitive
    expect((await source.listCandidates({ query: 'NEWEST' })).items.map((i) => i.name))
      .toEqual(['Newest interactive'])
    // sessionId 整串（sess_ 前缀形态）
    expect((await source.listCandidates({ query: 'sess_0198frk0' })).items).toHaveLength(1)
    // directory
    expect((await source.listCandidates({ query: 'zc-proj-alpha' })).total).toBe(4) // total 过滤前
    expect((await source.listCandidates({ query: 'zc-proj-alpha' })).items).toHaveLength(2)
    // dirLabel case-insensitive（basename 形态命中同 directory 的全部候选）
    const byLabel = await source.listCandidates({ query: basename(existingDir).toUpperCase() })
    expect(byLabel.items).toHaveLength(2)
    // sourcePath 不参与匹配（db 文件名片段只存在于 dbPath，任何候选字段不含）
    expect((await source.listCandidates({ query: '.sqlite' })).items).toEqual([])
    // 无命中
    expect((await source.listCandidates({ query: 'zzzz-no-match' })).items).toEqual([])
  })

  it('limit 截断：items 截 N、total 恒为过滤前总数', async () => {
    const reply = await makeSource(dbPath).listCandidates({ limit: 2 })
    expect(reply.items).toHaveLength(2)
    expect(reply.total).toBe(4)
  })

  it('alreadyImported 归一化域：扫描集含归一化 id → 命中；含原始 sess_ 形态 → 不命中（失配对照）', async () => {
    const dbPath2 = join(fixturesRoot_m2, 'zc-marked.sqlite')
    // sess_marked_0001 → 归一化 'marked-0001'；sess_plain_0002 → 'plain-0002'
    buildFixtureDb(
      dbPath2,
      [
        { id: 'sess_marked_0001', title: 'Marked', directory: '/tmp/zc-mark-cwd', taskType: 'interactive', timeCreated: 1000, timeUpdated: 1000 },
        { id: 'sess_plain_0002', title: 'Plain', directory: '/tmp/zc-plain-cwd', taskType: 'interactive', timeCreated: 2000, timeUpdated: 2000 },
      ],
      [],
    )
    // 预置太极扫描集：一个用归一化形态 id（应命中）、一个用原始 sess_ 形态 id（不应命中——
    // 扫描集是 header.id 域，原始形态直接比对失配即本断言的对照组）
    seedTaijiSession('marked-0001')
    seedTaijiSession('sess_plain_0002')
    invalidateScanDirCache()
    const scanned = new Set(scanPiSessions().map((s) => s.id))
    expect(scanned.has('marked-0001')).toBe(true)
    expect(scanned.has('sess_plain_0002')).toBe(true)

    const reply = await makeSource(dbPath2).listCandidates({})
    const marked = reply.items.find((i) => i.sessionId === 'sess_marked_0001')!
    const plain = reply.items.find((i) => i.sessionId === 'sess_plain_0002')!
    expect(marked.alreadyImported).toBe(true)
    expect(plain.alreadyImported).toBe(false)
  })

  it('alreadyImported 打标：单行 id 形态漂移 → 该行降级 false、列表不崩（导入侧 fail-fast 不受影响）', async () => {
    // 回归锚：打标输入 zcodeCandidateKey（=normalizeZcodeSessionId）后置条件不满足会抛，
    // 修复前单行坏 id 让整表崩溃（listCandidates 整体 import_invalid_session → 前端列表 404）；
    // 同条件在导入侧（prepareImport T1 校验）仍 fail-fast（下方 prepareImport describe 已锁定）
    const dbPath3 = join(fixturesRoot_m2, 'zc-badid-list.sqlite')
    buildFixtureDb(
      dbPath3,
      [
        // 'sess_-badid-0001' 剥前缀后首字符 '-'，超出后置条件字符集（首尾必须字母数字）
        { id: 'sess_-badid-0001', title: 'Drifted id row', directory: '/tmp/zc-drift-cwd', taskType: 'interactive', timeCreated: 1000, timeUpdated: 1000 },
        { id: 'sess_goodid-0002', title: 'Good id row', directory: '/tmp/zc-drift-cwd', taskType: 'interactive', timeCreated: 2000, timeUpdated: 2000 },
      ],
      [],
    )
    const reply = await makeSource(dbPath3).listCandidates({})
    // 列表仍完整返回：坏 id 行不缺失、不拖垮其余行（warn 留痕不强制断言——降级 ≠ 吞错，
    // 日志通道与 conversion degraded 留痕共用 console，次数/顺序不是契约）
    expect(reply.total).toBe(2)
    const drifted = reply.items.find((i) => i.sessionId === 'sess_-badid-0001')!
    expect(drifted.alreadyImported).toBe(false)
    expect(reply.items.find((i) => i.sessionId === 'sess_goodid-0002')!.alreadyImported).toBe(false)
    // 导入侧同条件保持 fail-fast（降级只在列表展示侧，幂等防线不放松）
    await expect(catchCode_z3(() => makeSource(dbPath3).prepareImport({ sourcePath: '', projectId: 'p', source: 'zcode', sessionId: 'sess_-badid-0001', dbPath: dbPath3 })))
      .resolves.toBe('import_invalid_session')
  })

  it('db 不存在 → import_source_missing（listCandidates 与 prepareImport 同映射）', async () => {
    const missing = join(fixturesRoot_m2, 'no-such.sqlite')
    expect(existsSync(missing)).toBe(false)
    const source = makeSource(missing)
    await expect(catchCode_z3(() => source.listCandidates({}))).resolves.toBe('import_source_missing')
    await expect(catchCode_z3(() => source.prepareImport({ sourcePath: '', projectId: 'p', source: 'zcode', sessionId: 'sess_x', dbPath: missing })))
      .resolves.toBe('import_source_missing')
  })

  it('schema 漂移（session 表缺失）→ import_invalid_session，message 带 schema_migration 版本', async () => {
    const drifted = join(fixturesRoot_m2, 'zc-drifted.sqlite')
    buildFixtureDb(drifted, [], [], [], { omitSessionTable: true, schemaVersion: '9.9.9' })
    const source = makeSource(drifted)
    await expect(catchCode_z3(() => source.listCandidates({}))).resolves.toBe('import_invalid_session')
    try {
      await source.prepareImport({ sourcePath: '', projectId: 'p', source: 'zcode', sessionId: 'sess_x', dbPath: drifted })
      expect.unreachable('expected prepareImport to throw')
    } catch (e) {
      expect(codeOf_m2(e)).toBe('import_invalid_session')
      expect((e as Error).message).toContain('9.9.9')
    }
  })
})
describe('ZcodeImportSource.prepareImport（T1 header/fileName 全量）', () => {
  let dbPath: string

  beforeAll(() => {
    dbPath = join(fixturesRoot_m2, 'zc-prepare.sqlite')
    buildFixtureDb(
      dbPath,
      [
        { id: 'sess_0198prep0-0000-0000-0000-00000000000a', title: 'Prepare me', directory: '/tmp/zc-prep-cwd', taskType: 'interactive', timeCreated: 1767225600000, timeUpdated: 1767225700000 },
      ],
      [],
    )
  })

  it('header = {归一化 id, ISO(time_created), directory}；fileName 尾段 === header.id（不变量）', async () => {
    const artifact = await makeSource(dbPath).prepareImport({
      sourcePath: '',
      projectId: 'p',
      source: 'zcode',
      sessionId: 'sess_0198prep0-0000-0000-0000-00000000000a',
      dbPath,
    })
    const normalized = '0198prep0-0000-0000-0000-00000000000a'
    expect(artifact.header).toEqual({ id: normalized, timestamp: '2026-01-01T00:00:00.000Z', cwd: '/tmp/zc-prep-cwd' })
    // ISO 段 ：→. 后与归一化 id 均不含 '_'，文件名唯一 '_' 即分隔符
    expect(artifact.fileName).toBe(`2026-01-01T00.00.00.000Z_${normalized}.jsonl`)
    expect(artifact.fileName.replace(/\.jsonl$/, '').split('_').pop()).toBe(normalized)
    // prepareImport 时点 degradations 恒空（转换在 write 闭包内发生，明细 write 后才可见）
    expect(artifact.degradations).toEqual([])
    // write 落地产物（U4 转换器）：空会话（无 message 行）= 首行 header + 第 2 行 session_info
    const tmpPath = join(fixturesRoot_m2, 'zc-tmp.jsonl')
    await artifact.write(tmpPath)
    const outLines = readFileSync(tmpPath, 'utf8').trimEnd().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>)
    expect(outLines).toHaveLength(2)
    expect(outLines[0]).toEqual({ type: 'session', version: 3, id: normalized, timestamp: '2026-01-01T00:00:00.000Z', cwd: '/tmp/zc-prep-cwd' })
    expect(outLines[1]?.type).toBe('session_info')
    expect((outLines[1] as { name?: unknown }).name).toBe('Prepare me')
    expect(artifact.degradations).toEqual([])
  })

  it('含悬空 compaction 指针的会话：write 后 degradations 恰 1 条 compaction_unlinked——降级明细导入侧不丢失', async () => {
    // C3 锁定（D2 语义适配）：converter 降级明细经 artifact.degradations 承载，编排层
    // write 后聚合 warning='conversion_degraded'（import-service 步骤 8；该聚合通道已由
    // import-service.test.ts stub 注入用例锁定，此处补 converter→artifact 段）。
    // D2 孤儿二分：正常孤儿（无 summaryMessageId）走 custom 通道零降级；悬空指针
    //（summaryMessageId 指向不在行集的消息）计 compaction_unlinked——取悬空形态验证
    // 非空明细不丢失（宿主 user 消息可发射，part 流经 part 级通道）。
    const dbPath3 = join(fixturesRoot_m2, 'zc-compaction.sqlite')
    const sid = 'sess_0198cmp0-0000-0000-0000-00000000000c'
    buildFixtureDb(
      dbPath3,
      [{ id: sid, title: 'Compacted', directory: '/tmp/zc-cmp-cwd', taskType: 'interactive', timeCreated: 1000, timeUpdated: 2000 }],
      [
        // part i=0 → 隐式 message_id 'm-0'（与下方 message 行 id 对齐）；悬空指针形态
        { sessionId: sid, data: JSON.stringify({ type: 'compaction', summaryMessageId: 'm-nowhere', auto: true, trigger: 'auto', preCompactTokenCount: 160000, time: { start: 3000, end: 3100 } }) },
      ],
      // 宿主带 real_user semantics → 分类器②分支 b 判 realUserInput（part 级通道可达）；
      // 无 semantics 时 compaction part 的 summaryMessageId 会被 isTimelineOnlyMessage 命中、宿主整条丢弃（dev U4 悬空用例同款 fixture 口径）
      [{ id: 'm-0', sessionId: sid, sequence: 0, data: JSON.stringify({ role: 'user', time: { created: 1000 }, semantics: { kind: 'user_prompt', origin: 'real_user', uiVisibility: 'visible', transcriptVisibility: 'visible' } }) }],
    )
    const artifact = await makeSource(dbPath3).prepareImport({ sourcePath: '', projectId: 'p', source: 'zcode', sessionId: sid, dbPath: dbPath3 })
    expect(artifact.degradations).toEqual([]) // prepareImport 时点恒空（转换在 write 闭包内）
    await artifact.write(join(fixturesRoot_m2, 'zc-compaction-tmp.jsonl'))
    expect(artifact.degradations).toEqual([{ code: 'compaction_unlinked', kind: 'user_prompt', count: 1 }])
  })

  it('sessionId 缺失 / 不在库中 → import_invalid_session', async () => {
    const source = makeSource(dbPath)
    await expect(catchCode_z3(() => source.prepareImport({ sourcePath: '', projectId: 'p', source: 'zcode', dbPath })))
      .resolves.toBe('import_invalid_session')
    await expect(catchCode_z3(() => source.prepareImport({ sourcePath: '', projectId: 'p', source: 'zcode', sessionId: 'sess_no_such', dbPath })))
      .resolves.toBe('import_invalid_session')
  })

  it('归一化后置条件不满足在此 fail-fast（不进 write 阶段）：id 剥前缀后为空', async () => {
    // 库中放一行 id='sess_' 的会话（超出已验证域 sess_<uuid>，模拟 id 值形态漂移）
    const dbPath2 = join(fixturesRoot_m2, 'zc-badid.sqlite')
    buildFixtureDb(
      dbPath2,
      [{ id: 'sess_', title: 'Bad id', directory: '/tmp/zc-bad-cwd', taskType: 'interactive', timeCreated: 1000, timeUpdated: 1000 }],
      [],
    )
    await expect(catchCode_z3(() => makeSource(dbPath2).prepareImport({ sourcePath: '', projectId: 'p', source: 'zcode', sessionId: 'sess_', dbPath: dbPath2 })))
      .resolves.toBe('import_invalid_session')
  })

  it('RT-5#8：timeCreated 为 finite 但超出 Date 范围（越界大数）→ import_invalid_session 单条失败（不产 1970 / 不裸抛 RangeError）', async () => {
    // asNumber 只拦非 finite；1e300 finite 但 getTime()=NaN——此前 new Date(NaN).toISOString()
    // 裸抛 RangeError，现在收敛为带字段名的 B 类错误，其余会话导入不受影响
    const dbPath3 = join(fixturesRoot_m2, 'zc-huge-ts.sqlite')
    buildFixtureDb(
      dbPath3,
      [{ id: 'sess_0198huge0-0000-0000-0000-00000000000b', title: 'Huge ts', directory: '/tmp/zc-huge-cwd', taskType: 'interactive', timeCreated: 1e300, timeUpdated: 1000 }],
      [],
    )
    const source = makeSource(dbPath3)
    const code = await catchCode_z3(() =>
      source.prepareImport({ sourcePath: '', projectId: 'p', source: 'zcode', sessionId: 'sess_0198huge0-0000-0000-0000-00000000000b', dbPath: dbPath3 }),
    )
    expect(code).toBe('import_invalid_session')
  })
})
describe('恢复阶梯 dispose 契约（L3 快照清理回归锚）', () => {
  // 快照计数域 = 测试私有扫描根（fixturesRoot_m2 下 mkdtemp 自建，目录内条目恒个位数，
  // readdir 恒快）。生产快照根是用户 tmpdir——长期跑测的机器上 mkdtemp 残留可堆积到
  // 十万条目级（实测 readdir 单次 >3s）；「dispose 后前缀目录清零」的判定语义只依赖
  // 计数根内的相对差分，扫描根私有化后语义不变且免受环境退化拖累。前缀 SSOT =
  // zcode-session-source recovery.ts 的 SNAPSHOT_TMP_PREFIX（上方包内相对路径 import
  // 绑定；兼崩溃残留人工识别面）——源内漂移时 mkdtemp 建目与计数判据同源漂移、断言显式红。
  let scanRoot: string
  const countSnapshotDirs = () =>
    readdirSync(scanRoot).filter((n) => n.startsWith(SNAPSHOT_TMP_PREFIX)).length

  let dbPath: string

  beforeAll(() => {
    scanRoot = mkdtempSync(join(fixturesRoot_m2, 'snapshot-scan-'))
    dbPath = join(fixturesRoot_m2, 'zc-dispose.sqlite')
    buildFixtureDb(
      dbPath,
      [{ id: 'sess_0198disp0-0000-0000-0000-00000000000d', title: 'Dispose me', directory: '/tmp/zc-dispose-cwd', taskType: 'interactive', timeCreated: 1000, timeUpdated: 2000 }],
      [],
    )
  })

  it('各调用点 finally 走 handle.dispose 而非仅 db.close：L3 命中形态下快照目录清零', async () => {
    // node 宿主 L1 直开恒成功（runtime 侧 F24），L3 全链无法自然命中——zcode-session-source
    // recovery.test.ts 的 L3 成功用例也只能单级直调 openViaSnapshot。故以 stub handle 模拟
    // L3 命中形态（via='L3-snapshot' + 真实快照目录，dispose = close + 删目录），锁定
    // runtime 调用点「finally 必调 handle.dispose」契约（ZcodeSessionDbHandle.dispose =
    // close + L3 快照目录清理）。修复前 openDb 只回传 handle.db、finally 只 db.close()，
    // dispose 永不被调 → 快照目录残留 → 本用例红。
    const actual = await vi.importActual<typeof import('@zhushanwen/zcode-session-source')>('@zhushanwen/zcode-session-source')
    // 私有扫描根内基线恒 0（不依赖环境干净）；建目后计数 = 1 先钉住计数器本身可见该目录
    expect(countSnapshotDirs()).toBe(0)
    const snapshotDir = mkdtempSync(join(scanRoot, SNAPSHOT_TMP_PREFIX))
    expect(existsSync(snapshotDir)).toBe(true)
    expect(countSnapshotDirs()).toBe(1)
    vi.mocked(openZcodeSessionDb).mockImplementation(async () => {
      // 真连接保真（fixture 库真实可查），仅收尾替换为 L3 形态；快照目录只删一次
      //（首调 dispose 即删，后续 rmSync force=true 幂等）
      const real = await actual.openZcodeSessionDb(dbPath)
      return {
        db: real.db,
        via: 'L3-snapshot',
        dispose() {
          real.dispose()
          rmSync(snapshotDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
        },
      }
    })
    try {
      const source = makeSource(dbPath)
      await source.listCandidates({}) // 调用点①候选行查询 + ②字节聚合（独立短连接）
      const artifact = await source.prepareImport({
        sourcePath: '',
        projectId: 'p',
        source: 'zcode',
        sessionId: 'sess_0198disp0-0000-0000-0000-00000000000d',
        dbPath,
      }) // 调用点③导入定位
      await artifact.write(join(fixturesRoot_m2, 'zc-dispose-tmp.jsonl')) // 调用点④write 转换
    } finally {
      // 恢复透传实现（既有用例不感知 L3 stub）
      vi.mocked(openZcodeSessionDb).mockImplementation((p: string) => actual.openZcodeSessionDb(p))
    }
    expect(existsSync(snapshotDir)).toBe(false)
    expect(countSnapshotDirs()).toBe(0)
  })
})
})
})

// ======================================================================
// ← src/__tests__/message-dispatcher-bus.test.ts（message-dispatcher-bash 头部/mock 夹具）
// ======================================================================
/**
 * MessageDispatcher bash 执行链路测试（composer-bash-execute W1 + W2 并发放宽）。
 *
 * 锁定：
 * - T4: sendBash busy 时（isBashRunning=true）→ 广播 send.rejected{reason:'busy'} + 不调 client.bash + 返回回执 rejected
 * - T4c: sendBash isCompacting=true → 同样 reject（bash↔compact 互斥仍保留）
 * - T4b(w2+W1): sendBash isGenerating=true → 允许并发（不 reject）+ 双分支延迟：bashStart 即时，
 *           bashResult 压入 per-session 待落列（镜像 pi _pendingBashMessages），flush 时按序发布。
 *           W2 放宽：bash 与 AI streaming 并发（对齐 pi-tui）；W1 fix-chat-flow-order D2：
 *           live 入流位置对齐 pi 落盘位置（级联末）。仅保留 bash↔bash（T4）/ bash↔compacting（T4c）互斥。
 * - T4b-flush / T4b-flush-noop / T4b-error-immediate：待落列 flush 顺序 / no-op / 错误帧不延迟。
 * - T5: sendBash 正常 → 广播 message.bashStart → client.bash resolve → 广播 message.bashResult（完整字段）+ finally isBashRunning 复位 false
 * - T6: sendBash client.bash reject → 广播 message.error + finally isBashRunning 复位 + 返回回执 settled+error
 * - T7: sendMessage 互斥（isBashRunning=true 时 sendMessage → 广播 send.rejected + 不调 client.prompt）—— G1 修复
 *       注意：sendMessage 预检本期不放宽（spec OQ-1），isGenerating/isBashRunning/isCompacting 三者仍互斥。
 * - T8: abortBash → client.abortBash() 调用 + 广播 message.bashAborted 兜底终态（D4-3 独立帧，
 *       原 bashResult{command:''} 哨兵退役）+ isBashRunning 复位
 *
 * mock 模式参考 test/message-dispatcher-precheck.test.ts（makeMocks_m3_m3_m3_m3/makeMockSession_m3_m3_m3_m3），
 * 扩展：client 加 bash/abortBash，session.isBashRunning 需可设。
 *
 * 运行：npx vitest run src/__tests__/message-dispatcher-bash.test.ts
 */
/** bash 相关广播消息的类型收窄（ServerMessage 是泛型 interface 非 union，find 无法自动收窄 payload） */
type BashStartMsg = ServerMessage<'message.bashStart'>
type BashResultMsg = ServerMessage<'message.bashResult'>
type BashAbortedMsg = ServerMessage<'message.bashAborted'>
function findBashStart(b: ServerMessage[]): BashStartMsg | undefined {
  return b.find((m) => m.type === 'message.bashStart') as BashStartMsg | undefined
}
function findBashResult(b: ServerMessage[]): BashResultMsg | undefined {
  return b.find((m) => m.type === 'message.bashResult') as BashResultMsg | undefined
}
function findBashAborted(b: ServerMessage[]): BashAbortedMsg | undefined {
  return b.find((m) => m.type === 'message.bashAborted') as BashAbortedMsg | undefined
}

function makeMockSession_m3_m3_m3_m3(overrides: Partial<IManagedSessionView> = {}): IManagedSessionView {
  return {
    id: 's1',
    cwd: '/test',
    label: 'test',
    modelId: 'm1',
    createdAt: 1,
    lastActiveAt: 1,
    tokenCount: 0,
    inputTokens: 0,
        bashRunToken: undefined,
    ...overrides,
  }
}

interface MockOpts_m2_m2_m2_m2 { // oe-exempt:20261027:test:测试夹具接口（合并产物内多节共用的 mock 形状契约）
  isBashRunning?: boolean
  isGenerating?: boolean
  isCompacting?: boolean
  bashResult?: PiBashResult
  bashError?: Error
  promptError?: Error
  abortBashError?: Error
}

function makeMocks_m3_m3_m3_m3(opts: MockOpts_m2_m2_m2_m2 = {}) {
  const isBashRunning = opts.isBashRunning ?? false
  const isGenerating = opts.isGenerating ?? false
  const isCompacting = opts.isCompacting ?? false
  // [u3b 预检改读 occupancy → D1 全量迁移] 预检读口统一 = occupancy 派生（fixture 直写四维）。
  const session = makeMockSession_m3_m3_m3_m3({
    occupancy: { turn: isGenerating ? 'generating' : 'idle', compacting: isCompacting, bash: isBashRunning, handingOff: false },
  })

  const bashFn = opts.bashResult
    ? vi.fn(async () => opts.bashResult!)
    : opts.bashError
      ? vi.fn(async () => { throw opts.bashError! })
      : vi.fn(async () => ({
          output: 'ok',
          exitCode: 0,
          cancelled: false,
          truncated: false,
        }) as PiBashResult)

  const abortBashFn = opts.abortBashError
    ? vi.fn(async () => { throw opts.abortBashError! })
    : vi.fn(async () => ({}) as Awaited<ReturnType<IPiEngine['abortBash']>>)

  const promptFn = opts.promptError
    ? vi.fn(async () => { throw opts.promptError! })
    : vi.fn(async () => ({}) as unknown as Awaited<ReturnType<IPiEngine['prompt']>>)

  // touchActivity：sendPrompt 入口同步 touch（idle-pi-reclamation D6-1）经 pm.getClient
  // 到达 fake client——fake 须补齐该接口成员
  const client = { prompt: promptFn, bash: bashFn, abortBash: abortBashFn, touchActivity: vi.fn() } as unknown as IPiEngine

  // wave:perf-w09（D1-2）：dispatcher 只依赖 publish 抽象（broker 双写路径已删），mock bus 收集发布消息
  const broadcasts: ServerMessage[] = []
  const bus = { publish: vi.fn((_sid: string, m: ServerMessage) => { broadcasts.push(m) }) } as unknown as IMessageBus

  // S2 ISP 化：结构性满足 dispatcher 窄接口（6 方法 = 消费方实际用到的全部），无强转
  const svc: IDispatcherSessionOps = {
    ensureActive: vi.fn(async () => client),
    getSessionByClient: vi.fn(() => session),
    getSession: vi.fn(() => session),
    persistSessionOutcome: vi.fn(),
    clearSessionOutcome: vi.fn(),
    removeSessionEntry: vi.fn(),
    detachSession: vi.fn(),
  }

  const pm = {
    getClient: vi.fn(() => client),
  } as unknown as IProcessManager
  const workspace = { record: vi.fn() } as unknown as WorkspaceService

  const dispatcher = new MessageDispatcher(svc, pm, workspace, bus)
  return { dispatcher, session, bashFn, abortBashFn, promptFn, broadcasts, bus }
}
