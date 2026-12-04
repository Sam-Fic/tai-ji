/**
 * 错误契约 + 四级恢复阶梯测试（错误契约为 2026-09-23 review round 1 MF-1-25 补齐——
 * lcov 实测 sqlite-access 14/79 + recovery 8/80 未覆盖的错误分支；恢复阶梯为 U3 验收④，
 * 设计 §4 场景 1a 变体 W1/W2 配对断言形态）：
 *
 * 错误契约面：
 * - `parseRowData` 三段 throw 的缺测两段（非 string / 解析后非对象；「非法 JSON」段已由
 *   access.test.ts「data 列非法 JSON」用例覆盖）——schema 漂移映射的上游契约：不在本层
 *   静默跳过（整行丢失会破坏切段配对），错误上下文带表与行标识；
 * - `candidatesByteSize` 行检查（bytes 非 number → warn 留痕 + 跳过——消费端以 null 语义
 *   呈现「大小未知」，不回填 0 B 假数据，RT-5#10）；
 * - recovery 阶梯错误收尾契约（经 sqlite-driver 假驱动注入——真实驱动的 close 无法构造
 *   失败形态；probe / schema 行为按 sql 路由）：probe 失败先 close 再原样上抛（close
 *   错误吞掉、归因以探测错误为准）、closeQuietly 吞错（只读连接 close 失败不影响读取
 *   结果）、L3 表集合验证失败报错且快照目录读后即清、readSchemaVersion best-effort。
 *
 * 恢复阶梯面（W1/W2/阶梯编排/L3 快照兜底）——双趟口径（D3 源级双跑）：同一断言集
 * node/bun 各跑一遍。驱动不对称面（F22/F24）在断言内显式分叉——F22「静息态直开抛
 * CANTOPEN」是 darwin bun 的事实（linux bun 相反：直开成功可读），bun 侧断言按平台
 * 矩阵对账（platform-matrix.ts，对账红灯 = bun 捆绑 sqlite 语义漂移警报）；node 趟
 * 断言其不对称半边（直开成功但创建 -shm/-wal）。
 *
 * 假驱动只覆盖「recovery 错误收尾契约」组（vi.mock 文件级，slot 经 installFakeDriver
 * 置入）；其余全部 describe（fixture 真库 / 恢复阶梯）走真实驱动（slot 置空回退
 * actual.loadSqliteDriver）。
 *
 * 轨道归属：本文件整体登记在 vitest.config.ts 的 slow-sqlite 串行尾组（fixture 真库 +
 * 错误注入、真实 sqlite WAL 恢复语义——mock 不可替代），组内用例经 TAIJI_TEST_INTEGRATION
 * 门控本地默认跳过（SSOT = test-guard/integration-gate.ts，约定见 docs/TEST-STRATEGY.md）。
 */

import { describe, expect, it, vi, afterEach, afterAll } from 'vitest'
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { INTEGRATION_TESTS_ENABLED, INTEGRATION_TESTS_SKIP_REASON } from '../../../../test-guard/integration-gate.ts'

import {
  SNAPSHOT_TMP_PREFIX,
  SqliteUnreadableError,
  openViaSnapshot,
  openWithRecovery,
} from '../recovery.ts'
import { loadSqliteDriver, toSqliteFileUri, type SqliteDb, type SqliteDriver } from '../sqlite-driver.ts'
import { openZcodeSessionDb } from '../sqlite-access.ts'
import {
  buildFixtureDb,
  checkpointAndClose,
  defaultTranscriptSeeds,
  dirSnapshot,
  expectNoNewSnapshotDirs,
  isBun,
  makeFixtureDir,
  openWritableSqlite,
  quiesceDir,
  snapshotDirNameSet,
} from './helpers.ts'
import {
  expectProbeOutcomeAccounting,
  expectedRestDbVia,
  probeRestDbDirectOpen,
  probeRestDbImmutableUriOpen,
  resolveRestDbExpectation,
} from './platform-matrix.ts'

// ── 假驱动注入点（仅 recovery 错误收尾契约组使用；slot 为空 = 回退真实驱动）──────────

const fakeDriverSlot = vi.hoisted(() => ({ driver: null as SqliteDriver | null }))

vi.mock('../sqlite-driver.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../sqlite-driver.ts')>()
  return {
    ...actual,
    loadSqliteDriver: async () => fakeDriverSlot.driver ?? actual.loadSqliteDriver(),
  }
})

// ── per-file 私有 tmp 根（快照计数竞态的结构性从根源修复）───────────────────────────
// 快照目录住全局共享 tmpdir（taiji-zcode-snap-*），vitest 并发 worker 互相可见：
// 差分计数断言会被其他文件的新建/清理双向污染（全量并发跑稳定红、单文件跑绿——
// 早期的 <= 差分只堵住了「别人清理变少」方向，「别人新建变多」方向依旧破断言）。
// 把 tmpdir 隔离到本文件私有根后，本文件的快照计数只看见自己的快照，零拷贝 /
// 零残留断言回到严格语义。vi.mock 文件级（vitest per-file isolate），不跨文件泄漏。
const privateTmp = vi.hoisted(() => ({ root: null as string | null }))
vi.mock('node:os', async (importOriginal) => {
  const os = await importOriginal<typeof import('node:os')>()
  return {
    ...os,
    tmpdir: () => {
      privateTmp.root ??= mkdtempSync(join(os.tmpdir(), 'zss-test-private-tmp-'))
      return privateTmp.root
    },
  }
})
afterAll(() => {
  if (privateTmp.root) rmSync(privateTmp.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

afterEach(() => {
  fakeDriverSlot.driver = null
  vi.restoreAllMocks()
})

/** 按 sql 路由的假连接：sqlite_master 探测 / schema_migration 版本 / 其余查询三分支。 */
interface RoutingOpts {
  /** sqlite_master 探测查询直接抛错（probe 失败形态） */
  masterThrows?: boolean
  /** sqlite_master 探测返回的表名行（默认空） */
  masterRows?: Array<{ name: string }>
  /** schema_migration 查询的延迟抛错开关（开库时须成功、读版本时失败） */
  schemaThrowsLater?: () => boolean
  /** schema_migration 返回行（默认 0.16.5） */
  schemaVersionRow?: unknown
  /** close() 抛错（closeQuietly / probe 失败收尾的吞错分支） */
  closeThrows?: boolean
}

function routingFakeDb(opts: RoutingOpts): SqliteDb {
  return {
    prepare(sql: string) {
      if (sql.includes('sqlite_master')) {
        if (opts.masterThrows) throw new Error('fake probe NOTADB')
        const rows = opts.masterRows ?? []
        return { all: () => rows, get: () => rows[0] }
      }
      if (sql.includes('schema_migration')) {
        if (opts.schemaThrowsLater?.()) throw new Error('fake schema read broken')
        const row = opts.schemaVersionRow ?? { app_version: '0.16.5' }
        return { all: () => [row], get: () => row }
      }
      return { all: () => [], get: () => undefined }
    },
    close() {
      if (opts.closeThrows) throw new Error('fake close broken')
    },
  }
}

function installFakeDriver(opts: RoutingOpts): void {
  const db = routingFakeDb(opts)
  fakeDriverSlot.driver = { id: 'fake-test-driver', open: () => db }
}

// ── parseRowData 三段 throw（fixture 真库 + 真实驱动）────────────────────────────

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
  `parseRowData 错误契约（schema 漂移上游——不静默跳过，上下文带行标识）${INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : ''}`,
  () => {
  it('非 string（message data 为 BLOB 形态）：throw 列类型异常（期望 JSON 字符串）', async () => {
    const fx = makeFixtureDir('zss-ec-ns-')
    try {
      const writer = await openWritableSqlite(join(fx.root, 'db.sqlite'))
      writer.exec('CREATE TABLE session (id TEXT PRIMARY KEY)')
      writer.exec('CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, sequence INTEGER, data)')
      writer.exec('CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, sequence INTEGER, data)')
      writer.exec(
        'CREATE TABLE schema_migration (id TEXT PRIMARY KEY, checksum TEXT NOT NULL, app_version TEXT, time_applied INTEGER NOT NULL)',
      )
      writer
        .prepare('INSERT INTO schema_migration (id, checksum, app_version, time_applied) VALUES (?, ?, ?, ?)')
        .run('0001', 'x', '0.16.5', 1)
      // fixture DDL 的 data 列无 NOT NULL，可绑 BLOB（Buffer）——typeof 读回非 string
      writer
        .prepare('INSERT INTO message (id, session_id, sequence, data) VALUES (?, ?, ?, ?)')
        .run('m-blob', 's1', 1, Buffer.from('raw-bytes'))
      checkpointAndClose(writer)

      const handle = await openZcodeSessionDb(join(fx.root, 'db.sqlite'))
      try {
        expect(() => handle.db.getSessionTranscript('s1')).toThrow(/message\(m-blob\)\.data 列类型异常（期望 JSON 字符串/)
      } finally {
        handle.dispose()
      }
    } finally {
      fx.cleanup()
    }
  })

  it('解析后非对象（message data 合法 JSON 数组）：throw 解析后非对象（实际 array）', async () => {
    const fx = makeFixtureDir('zss-ec-arr-')
    try {
      const writer = await openWritableSqlite(join(fx.root, 'db.sqlite'))
      writer.exec('CREATE TABLE session (id TEXT PRIMARY KEY)')
      writer.exec('CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, sequence INTEGER, data)')
      writer.exec('CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, sequence INTEGER, data)')
      writer.exec(
        'CREATE TABLE schema_migration (id TEXT PRIMARY KEY, checksum TEXT NOT NULL, app_version TEXT, time_applied INTEGER NOT NULL)',
      )
      writer
        .prepare('INSERT INTO schema_migration (id, checksum, app_version, time_applied) VALUES (?, ?, ?, ?)')
        .run('0001', 'x', '0.16.5', 1)
      writer
        .prepare('INSERT INTO message (id, session_id, sequence, data) VALUES (?, ?, ?, ?)')
        .run('m-arr', 's1', 1, '[1,2]')
      checkpointAndClose(writer)

      const handle = await openZcodeSessionDb(join(fx.root, 'db.sqlite'))
      try {
        expect(() => handle.db.getSessionTranscript('s1')).toThrow(/message\(m-arr\)\.data 解析后非对象（实际 array）/)
      } finally {
        handle.dispose()
      }
    } finally {
      fx.cleanup()
    }
  })

  it('解析后非对象（part data 合法 JSON 字符串标量，part 调用点）：throw 解析后非对象（实际 string）', async () => {
    const fx = makeFixtureDir('zss-ec-str-')
    try {
      const writer = await openWritableSqlite(join(fx.root, 'db.sqlite'))
      writer.exec('CREATE TABLE session (id TEXT PRIMARY KEY)')
      writer.exec('CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, sequence INTEGER, data)')
      writer.exec('CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, sequence INTEGER, data)')
      writer.exec(
        'CREATE TABLE schema_migration (id TEXT PRIMARY KEY, checksum TEXT NOT NULL, app_version TEXT, time_applied INTEGER NOT NULL)',
      )
      writer
        .prepare('INSERT INTO schema_migration (id, checksum, app_version, time_applied) VALUES (?, ?, ?, ?)')
        .run('0001', 'x', '0.16.5', 1)
      writer
        .prepare('INSERT INTO message (id, session_id, sequence, data) VALUES (?, ?, ?, ?)')
        .run('m-ok', 's1', 1, '{"role":"user"}')
      writer
        .prepare('INSERT INTO part (id, message_id, session_id, sequence, data) VALUES (?, ?, ?, ?, ?)')
        .run('p-str', 'm-ok', 's1', 0, '"scalar-string"')
      checkpointAndClose(writer)

      const handle = await openZcodeSessionDb(join(fx.root, 'db.sqlite'))
      try {
        expect(() => handle.db.getSessionTranscript('s1')).toThrow(/part\(message=m-ok\)\.data 解析后非对象（实际 string）/)
      } finally {
        handle.dispose()
      }
    } finally {
      fx.cleanup()
    }
  })
})

// ── candidatesByteSize 行检查（fixture 真库 + 真实驱动）─────────────────────────

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
  `candidatesByteSize 行检查（bytes 非 number → warn 留痕 + 跳过）${INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : ''}`,
  () => {
  it('全 NULL part.data 组 SUM 返 NULL：该会话不入 Map（大小未知非 0 B）+ warn 留痕；健康会话照常', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fx = makeFixtureDir('zss-ec-bytes-')
    try {
      const writer = await openWritableSqlite(join(fx.root, 'db.sqlite'))
      writer.exec('CREATE TABLE session (id TEXT PRIMARY KEY)')
      writer.exec('CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, sequence INTEGER, data)')
      // part.data 可空（宿主真 schema 允许 NULL；SUM(全 NULL) 返 NULL 是该检查的真实触发范围）
      writer.exec('CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, sequence INTEGER, data)')
      writer.exec(
        'CREATE TABLE schema_migration (id TEXT PRIMARY KEY, checksum TEXT NOT NULL, app_version TEXT, time_applied INTEGER NOT NULL)',
      )
      writer
        .prepare('INSERT INTO schema_migration (id, checksum, app_version, time_applied) VALUES (?, ?, ?, ?)')
        .run('0001', 'x', '0.16.5', 1)
      writer
        .prepare('INSERT INTO part (id, message_id, session_id, sequence, data) VALUES (?, ?, ?, ?, ?)')
        .run('p-null', 'm-x', 'sess-null-data', 0, null)
      writer
        .prepare('INSERT INTO part (id, message_id, session_id, sequence, data) VALUES (?, ?, ?, ?, ?)')
        .run('p-ok', 'm-y', 'sess-healthy', 0, '{"type":"text"}')
      checkpointAndClose(writer)

      const handle = await openZcodeSessionDb(join(fx.root, 'db.sqlite'))
      try {
        const sizes = handle.db.candidatesByteSize(['sess-null-data', 'sess-healthy'])
        expect(sizes.has('sess-null-data')).toBe(false) // 大小未知：不入 Map，不回填 0
        expect(sizes.get('sess-healthy')).toBeGreaterThan(0)
        expect(
          warnSpy.mock.calls.some((c) => String(c[0]).includes('bytes 非 number') && String(c[0]).includes('sess-null-data')),
        ).toBe(true)
      } finally {
        handle.dispose()
      }
    } finally {
      fx.cleanup()
    }
  })
})

// ── recovery 阶梯错误收尾契约（假驱动注入）──────────────────────────────────────

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
  `recovery 错误收尾契约（假驱动：close 失败 / probe 失败 / 表集缺失）${INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : ''}`,
  () => {
  it('probe 失败 ∧ close 也失败：先 close 防泄漏、归因仍以探测错误为准，全链 attempted 记录', async () => {
    installFakeDriver({ masterThrows: true, closeThrows: true })
    const fx = makeFixtureDir('zss-ec-probe-')
    try {
      const dbPath = join(fx.root, 'db.sqlite')
      writeFileSync(dbPath, 'dummy bytes — probe will fail before parsing')
      const snapshotsBefore = snapshotDirNameSet()

      let caught: unknown
      try {
        await openWithRecovery(dbPath)
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(SqliteUnreadableError)
      const err = caught as SqliteUnreadableError
      expect(err.attempted).toEqual(['L1-direct', 'L2-immutable', 'L3-snapshot'])
      // 归因以探测错误为准：close 错误吞掉不参与（失败路径错误范围不污染）
      expect(err.message).toContain('fake probe NOTADB')
      expect(err.message).not.toContain('fake close broken')
      // L3 失败路径收尾：快照目录读后即清（零新增残留断言，并发噪声免疫形态
      // 见 helpers.expectNoNewSnapshotDirs —— 旧 toBeLessThanOrEqual 计数差分挡得住
      // 外部清理噪声、挡不住创建噪声，同族竞态已由新形态收尾）
      await expectNoNewSnapshotDirs(snapshotsBefore)
    } finally {
      fx.cleanup()
    }
  })

  it('closeQuietly 吞错：probe 成功 + close 失败 → dispose 不抛（读取结果不受影响）', async () => {
    installFakeDriver({
      masterRows: [{ name: 'session' }, { name: 'message' }, { name: 'part' }],
      closeThrows: true,
    })
    const fx = makeFixtureDir('zss-ec-closeq-')
    try {
      const opened = await openWithRecovery(join(fx.root, 'db.sqlite'))
      expect(opened.via).toBe('L1-direct')
      expect(() => opened.dispose()).not.toThrow()
    } finally {
      fx.cleanup()
    }
  })

  it('L3 表集合验证失败（开库成功但缺表）：报错含期望表集，且快照目录读后即清', async () => {
    installFakeDriver({ masterRows: [{ name: 'session' }] })
    const fx = makeFixtureDir('zss-ec-tables-')
    try {
      const dbPath = join(fx.root, 'db.sqlite')
      writeFileSync(dbPath, 'dummy bytes — snapshot copy will open but lack tables')
      const snapshotsBefore = snapshotDirNameSet()

      let caught: unknown
      try {
        await openViaSnapshot(dbPath)
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(Error)
      expect((caught as Error).message).toContain('table-set validation')
      expect((caught as Error).message).toContain('session/message/part')
      // 差分断言只锁「本路径不新增快照残留」（零新增形态，并发噪声免疫机制
      // 见 helpers.expectNoNewSnapshotDirs）：SNAPSHOT_TMP_PREFIX 住全局共享 tmpdir，
      // 旧计数差分（相等 / ≤）会被 vitest 并发 worker 与 runtime 侧用例在采样窗口内的
      // 合法创建/清理噪声打破（全包并发跑偶发红、单文件跑绿的竞态形态——Gate A
      // 两轮实挂同族根因，归因与修复见该助手注释）。
      await expectNoNewSnapshotDirs(snapshotsBefore)
    } finally {
      fx.cleanup()
    }
  })

  it('readSchemaVersion best-effort + wrapDb close 吞错：查询失败返 undefined 不外抛，dispose 不抛', async () => {
    let schemaBroken = false
    installFakeDriver({
      masterRows: [{ name: 'session' }, { name: 'message' }, { name: 'part' }],
      schemaThrowsLater: () => schemaBroken,
      closeThrows: true,
    })
    const fx = makeFixtureDir('zss-ec-schema-')
    try {
      const dbPath = join(fx.root, 'db.sqlite')
      writeFileSync(dbPath, 'dummy bytes — orchestration entry requires the file to exist')
      const handle = await openZcodeSessionDb(dbPath)
      schemaBroken = true // 开库门禁已过；读版本 best-effort 面失败
      expect(handle.db.readSchemaVersion()).toBeUndefined()
      expect(() => handle.dispose()).not.toThrow()
      // wrapDb.close 吞错（[HISTORICAL] 只读连接 close 失败不影响读取结果）：
      // dispose 走 recovery 的 closeQuietly，close 面须单独驱动
      expect(() => handle.db.close()).not.toThrow()
      // 前缀常量仍在断言范围（快照目录识别 SSOT 未漂移）
      expect(SNAPSHOT_TMP_PREFIX).toBe('taiji-zcode-snap-')
    } finally {
      fx.cleanup()
    }
  })
})

// ── 恢复阶梯面（W1 / W2 / 阶梯编排 / L3 快照兜底，真驱动 + 真实 sqlite I/O）──────
// 超时预算在 vitest.config.ts 的 slow-sqlite 组级（testTimeout 30s，真实 sqlite I/O
// 测试族共用）；单测层保持 vitest 默认 5s。

const TOTAL_ROWS = 3 // 建库 2 行（sess_fix_a/​sess_fix_b）+ 1 条只存在于 -wal 的行（WALROW-PROOF）

/**
 * W1 构造：写多行 → wal_autocheckpoint=0 保持写连接（数据留 -wal）→ 快照 -wal
 * 留证 → clean close（checkpoint 完成）→ 静息态。返回建库行数与 wal 留证字节数。
 */
async function buildWalLadderFixture(dir: string): Promise<{ dbPath: string; walSizeDuringWrite: number }> {
  const fixture = await buildFixtureDb(dir, defaultTranscriptSeeds())
  const writer = await openWritableSqlite(fixture.dbPath)
  writer.exec('PRAGMA wal_autocheckpoint=0')
  writer
    .prepare('INSERT INTO session (id, directory, title, task_type, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?)')
    .run('s-wal-only', '/tmp/wal', 'WALROW-PROOF', 'interactive', 1, 2)
  const walSizeDuringWrite = statSync(`${fixture.dbPath}-wal`).size
  expect(walSizeDuringWrite).toBeGreaterThan(0) // 留证：这行确实只写进 -wal 未 checkpoint
  // 落盘收尾：bun:sqlite close 不 checkpoint（探针实证），不显式 TRUNCATE 落盘
  // 就删附属 = 丢掉 WALROW-PROOF 行、db 主文件残缺——「clean close」的双端正确
  // 实现是显式 checkpoint + close（checkpoint 后数据在主文件，附属可安全删除）
  checkpointAndClose(writer)
  quiesceDir(dir)
  expect(dirSnapshot(dir)).toEqual(['db.sqlite']) // 静息态前置确认
  return { dbPath: fixture.dbPath, walSizeDuringWrite }
}

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
  `W1 恢复路径配对断言（静息态库：-wal 缺失）${INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : ''}`,
  () => {
  it('① 不走恢复直开：bun 静息态直开按平台矩阵（darwin 抛 / linux 成功可读）/ node 成功但创建附属文件（F24 不对称另一半）', async () => {
    const fx = makeFixtureDir('zss-w1-direct-')
    try {
      const { dbPath } = await buildWalLadderFixture(fx.root)
      const driver = await loadSqliteDriver()
      if (isBun) {
        // F22 平台分叉（bun 1.3.8 实测矩阵）：darwin 静息态直开抛 CANTOPEN（目录
        // 可写也失败）；linux 相反——直开成功且全行可读（含曾只在 -wal 的
        // WALROW-PROOF 行，rowCount 对账）。实测与登记不符 = bun 捆绑 sqlite
        // 语义漂移警报；未登记平台走探测兜底（works 仍须全行可读，不假装知道方向）。
        // 探测语义含首查询（双端开库均惰性），与产品 tryOpen 的 open+probe 对齐
        const probe = await probeRestDbDirectOpen(dbPath)
        expectProbeOutcomeAccounting(probe, 'readonlyDirectOpen', resolveRestDbExpectation(), TOTAL_ROWS)
      } else {
        // node 侧不对称半边（F24）：直开成功且创建 -shm/-wal（close 后残留）——
        // 这是恢复阶梯要消除的宿主目录副作用范围
        const ro = driver.open(dbPath, { readOnly: true })
        ro.prepare('SELECT COUNT(*) AS c FROM session').get()
        ro.close()
        expect(existsSync(`${dbPath}-shm`) || existsSync(`${dbPath}-wal`)).toBe(true)
        quiesceDir(fx.root)
        expect(dirSnapshot(fx.root)).toEqual(['db.sqlite'])
      }
    } finally {
      fx.cleanup()
    }
  })

  it('② L2 immutable 逃逸面：URI 可用平台全行可读零拷贝 / URI 不可用平台以直开数据等价承接', async () => {
    const fx = makeFixtureDir('zss-w1-imm-')
    try {
      const { dbPath, walSizeDuringWrite } = await buildWalLadderFixture(fx.root)
      expect(walSizeDuringWrite).toBeGreaterThan(0) // 对照留证在位

      const driver = await loadSqliteDriver()
      const before = dirSnapshot(fx.root)
      const snapshotsBefore = snapshotDirNameSet()
      // 平台矩阵对账（node/darwin bun：works；linux bun：throws）——对不上 =
      // bun 捆绑 sqlite 语义漂移警报；未登记平台探测兜底
      const probe = await probeRestDbImmutableUriOpen(dbPath)
      expectProbeOutcomeAccounting(probe, 'immutableUriOpen', resolveRestDbExpectation(), TOTAL_ROWS)

      // URI 不可用平台（linux bun）以直开承接数据等价性：fixture 收尾已显式
      // checkpoint，s-wal-only 行在主库文件内——直开同样读到全部行。零附属文件
      // 是 immutable 的专属性质，仅 works 分支承担（直开路径本就可能创建附属）
      const ro = driver.open(probe.outcome === 'works' ? toSqliteFileUri(dbPath, true) : dbPath, { readOnly: true })
      try {
        const count = ro.prepare('SELECT COUNT(*) AS c FROM session').get() as Record<string, unknown>
        expect(Number(count['c'])).toBe(TOTAL_ROWS)
        const proof = ro.prepare("SELECT title FROM session WHERE id = 's-wal-only'").get() as
          | Record<string, unknown>
          | undefined
        expect(proof?.['title']).toBe('WALROW-PROOF')
      } finally {
        ro.close()
      }
      // ③ 零拷贝、零 -shm/-wal 创建（immutable 定义性质，works 分支；快照计数用
      // 差分——不假设 tmpdir 初始无残留；两分支都不开快照）
      if (probe.outcome === 'works') {
        expect(dirSnapshot(fx.root)).toEqual(before)
      }
      await expectNoNewSnapshotDirs(snapshotsBefore)
    } finally {
      fx.cleanup()
    }
  })
})

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
  `W2 两态断言（-wal 在场）${INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : ''}`,
  () => {
  it('① 写者打开 + -wal 有内容未 checkpoint：直开成功直接读（不开快照、不触发 L3）', async () => {
    const fx = makeFixtureDir('zss-w2-live-')
    try {
      const fixture = await buildFixtureDb(fx.root, defaultTranscriptSeeds())
      const writer = await openWritableSqlite(fixture.dbPath)
      try {
        writer.exec('PRAGMA wal_autocheckpoint=0')
        writer
          .prepare('INSERT INTO session (id, directory, title, task_type, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?)')
          .run('s-w2', '/tmp/w2', 'LIVE-WAL-ROW', 'interactive', 1, 2)
        expect(statSync(`${fixture.dbPath}-wal`).size).toBeGreaterThan(0)
        const snapshotsBefore = snapshotDirNameSet()

        const opened = await openWithRecovery(fixture.dbPath)
        try {
          // 双端一致（F22：写者活跃 + -wal 有内容可开且读到已提交行）
          expect(opened.via).toBe('L1-direct')
          const count = opened.db.prepare('SELECT COUNT(*) AS c FROM session').get() as Record<string, unknown>
          expect(Number(count['c'])).toBe(TOTAL_ROWS)
        } finally {
          opened.dispose()
        }
        // 未触发 L3（无新增快照残留；via 已断言 L1——结构上到不了 L3）
        await expectNoNewSnapshotDirs(snapshotsBefore)
      } finally {
        writer.close()
      }
    } finally {
      fx.cleanup()
    }
  })

  it('② 直开失败 ∧ -wal 在场（db 无读权限）：落错误范围而绝不触发拷贝/immutable', async () => {
    const fx = makeFixtureDir('zss-w2-gate-')
    try {
      const fixture = await buildFixtureDb(fx.root, defaultTranscriptSeeds())
      const writer = await openWritableSqlite(fixture.dbPath)
      try {
        writer.exec('PRAGMA wal_autocheckpoint=0')
        writer
          .prepare('INSERT INTO session (id, directory, title, task_type, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?)')
          .run('s-w2g', '/tmp/w2g', 'GATED', 'interactive', 1, 2)
        const before = dirSnapshot(fx.root)
        const snapshotsBefore = snapshotDirNameSet()

        chmodSync(fixture.dbPath, 0o000) // 直开失败（EACCES → CANTOPEN），-wal 在场
        let caught: unknown
        try {
          await openWithRecovery(fixture.dbPath)
        } catch (err) {
          caught = err
        }
        expect(caught).toBeInstanceOf(SqliteUnreadableError)
        const err = caught as SqliteUnreadableError
        // L2/L3 被门控跳过（不入 attempted）；门控原因进 message
        expect(err.attempted).toEqual(['L1-direct'])
        expect(err.message).toContain('-wal present')
        // 绝不触发任何拷贝
        await expectNoNewSnapshotDirs(snapshotsBefore)
        expect(dirSnapshot(fx.root)).toEqual(before)

        chmodSync(fixture.dbPath, 0o644)
      } finally {
        chmodSync(fixture.dbPath, 0o644)
        writer.close()
      }
    } finally {
      fx.cleanup()
    }
  })
})

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
  `阶梯编排（openWithRecovery）${INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : ''}`,
  () => {
  it('静息态合法库：命中级别按平台矩阵（node 与 linux bun 命中 L1 直开 / darwin bun 命中 L2 immutable）', async () => {
    const fx = makeFixtureDir('zss-ladder-')
    try {
      await buildFixtureDb(fx.root, defaultTranscriptSeeds(), { quiesce: true })
      const snapshotsBefore = snapshotDirNameSet()
      const opened = await openWithRecovery(join(fx.root, 'db.sqlite'))
      try {
        // via 是两项开库行为（平台矩阵登记）的编排派生视图——known 红灯 = bun 捆绑
        // sqlite 语义漂移警报；未登记平台仅断言命中合法级别之一（不假装知道分叉）
        const expectation = resolveRestDbExpectation()
        if (expectation.kind === 'known') {
          expect(opened.via).toBe(expectedRestDbVia(expectation.behavior))
        } else {
          expect(['L1-direct', 'L2-immutable']).toContain(opened.via)
        }
        const count = opened.db.prepare('SELECT COUNT(*) AS c FROM message').get() as Record<string, unknown>
        expect(Number(count['c'])).toBe(4)
      } finally {
        opened.dispose()
      }
      if (!isBun) {
        // node L1 直开会在宿主目录留 -shm/-wal 残留（F24），dispose 不负责清理宿主
        // 附属（那是只读连接的驱动行为，§3.5「-shm 创建面」已披露）——此处仅确认
        // 快照路径零产物
      }
      await expectNoNewSnapshotDirs(snapshotsBefore)
    } finally {
      fx.cleanup()
    }
  })

  it('L1→L2→L3 全链失败（损坏文件）：L4 错误范围 attempted 全记录、无快照残留', async () => {
    const fx = makeFixtureDir('zss-ladder-corrupt-')
    try {
      const dbPath = join(fx.root, 'db.sqlite')
      writeFileSync(dbPath, 'definitely not a sqlite database'.repeat(10))
      const snapshotsBefore = snapshotDirNameSet()

      let caught: unknown
      try {
        await openWithRecovery(dbPath)
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(SqliteUnreadableError)
      const err = caught as SqliteUnreadableError
      // node:sqlite 打开惰性（open 成功、probe 抛 NOTADB）→ L1 失败进 attempted；
      // -wal 不在 → L2 probe 失败；L3 拷贝后 probe 仍失败 → 全链记录
      expect(err.attempted).toEqual(['L1-direct', 'L2-immutable', 'L3-snapshot'])
      expect(err.message).toContain('recovery ladder exhausted')
      // L3 失败路径 finally 清理：快照目录不残留
      await expectNoNewSnapshotDirs(snapshotsBefore)
    } finally {
      fx.cleanup()
    }
  })

  it('db 不存在：L4 错误范围（存在性由消费方先行检查，此处以 unreadable 兜底）', async () => {
    const fx = makeFixtureDir('zss-ladder-missing-')
    try {
      let caught: unknown
      try {
        await openWithRecovery(join(fx.root, 'absent.sqlite'))
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(SqliteUnreadableError)
    } finally {
      fx.cleanup()
    }
  })
})

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
  `L3 快照兜底（单级）${INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : ''}`,
  () => {
  it('成功：db 拷贝 + 自建 0 字节 -wal → 表集合验证 → 行可读；收尾删除快照目录', async () => {
    const fx = makeFixtureDir('zss-l3-ok-')
    try {
      await buildFixtureDb(fx.root, defaultTranscriptSeeds(), { quiesce: true })
      const dbPath = join(fx.root, 'db.sqlite')
      const snapshotsBefore = snapshotDirNameSet()

      const snap = await openViaSnapshot(dbPath)
      expect(snap.snapshotDir.split('/').pop()).toMatch(new RegExp(`^${SNAPSHOT_TMP_PREFIX}`))
      // 拷贝集唯一定义：db + 自建 0 字节 -wal（-shm 永不进拷贝集）
      const count = snap.db.prepare('SELECT COUNT(*) AS c FROM session').get() as Record<string, unknown>
      expect(Number(count['c'])).toBe(2)
      const walSize = statSync(`${join(snap.snapshotDir, 'db.sqlite')}-wal`).size
      expect(walSize).toBe(0)

      snap.db.close()
      const { rmSync } = await import('node:fs')
      rmSync(snap.snapshotDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
      await expectNoNewSnapshotDirs(snapshotsBefore)
    } finally {
      fx.cleanup()
    }
  })

  it('表集合验证失败（损坏拷贝）：报错且快照目录读后即清', async () => {
    const fx = makeFixtureDir('zss-l3-bad-')
    try {
      const dbPath = join(fx.root, 'db.sqlite')
      writeFileSync(dbPath, 'garbage garbage garbage'.repeat(8))
      const snapshotsBefore = snapshotDirNameSet()

      let caught: unknown
      try {
        await openViaSnapshot(dbPath)
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(Error)
      expect((caught as Error).message).not.toContain('size gate')
      // 失败路径清理（openViaSnapshot 内 catch 分支）：快照目录已删
      await expectNoNewSnapshotDirs(snapshotsBefore)
    } finally {
      fx.cleanup()
    }
  })

  it('规模门：db > 256MB 拒拷（错误范围 + 零目录创建）', async () => {
    const fx = makeFixtureDir('zss-l3-gate-')
    try {
      const dbPath = join(fx.root, 'big.sqlite')
      writeFileSync(dbPath, '')
      truncateSync(dbPath, 300 * 1024 * 1024) // 稀疏文件：truncate 即得，0ms 级
      const snapshotsBefore = snapshotDirNameSet()

      let caught: unknown
      try {
        await openViaSnapshot(dbPath)
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(SqliteUnreadableError)
      expect((caught as Error).message).toContain('size gate')
      await expectNoNewSnapshotDirs(snapshotsBefore)

      const { unlinkSync } = await import('node:fs')
      unlinkSync(dbPath)
    } finally {
      fx.cleanup()
    }
  })
})
