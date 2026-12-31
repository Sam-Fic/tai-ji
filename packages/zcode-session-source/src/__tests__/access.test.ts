/**
 * 真库读路径域测试（访问层 + 驱动适配层 + 平台行为矩阵）：
 *
 * - 访问层（迁入改造面）：行集查询（session → message → part 三级表）、schema
 *   已知集门禁、库路径派生视图。fixture 自建自删（os.tmpdir()），不触真实数据目录。
 * - 驱动适配层（U3 验收③）：node/bun 双趟可跑——node 趟走 node:sqlite 路径，
 *   bun 趟（U5 补跑）走 bun:sqlite 路径，同一断言集覆盖两驱动的公共子集
 *   （open/prepare/all/get/close + 只读拒绝写）。
 * - 平台行为矩阵自证：解析层纯函数全组合覆盖——node 双平台恒已知、bun 已登记平台
 *   返回登记值、未登记平台显式 probe-fallback（未来新平台永不静默套用已知平台断言）；
 *   级别推导（expectedRestDbVia）与行为二元组的一致性全枚举；当前 platform+isBun
 *   组合的实测开库行为与矩阵对账——known 红灯 = bun 捆绑 sqlite 语义漂移警报
 *   （修复路径 = 实测更新矩阵，不是放宽断言）。
 */

import { describe, expect, it } from 'vitest'
import { join } from 'node:path'
import { homedir } from 'node:os'

import {
  KNOWN_ZCODE_SCHEMA_VERSIONS,
  ZcodeSchemaDriftError,
  assertKnownSchema,
  hostZcodeDbPath,
  openZcodeSessionDb,
  zcodeImportDbAllowlist,
  zcodeIsolatedDbPath,
} from '../sqlite-access.ts'
import { SqliteUnreadableError } from '../recovery.ts'
import { loadSqliteDriver, toSqliteFileUri, type SqliteDb } from '../sqlite-driver.ts'
import {
  buildFixtureDb,
  checkpointAndClose,
  defaultTranscriptSeeds,
  dirSnapshot,
  expectFileExists,
  isBun,
  makeFixtureDir,
  openWritableSqlite,
  type FixtureDb,
} from './helpers.ts'
import {
  expectProbeOutcomeAccounting,
  expectedRestDbVia,
  probeRestDbDirectOpen,
  probeRestDbImmutableUriOpen,
  resolveRestDbExpectation,
  type RestDbPlatformBehavior,
} from './platform-matrix.ts'

const FIXTURE_DIR = 'zss-access-'

async function makeReadyFixture(dir: string, schemaVersion?: string): Promise<FixtureDb> {
  // quiesce: true——bun:sqlite close 不删附属（TRUNCATE 后 0 字节 wal 残留在盘），
  // 不清则 existsSync(-wal) 为 true、bun 路径 L1 直开对 wal 在场库成功，双端「真静息」
  // 构造失配（node close 自动清理所以 node 路径测不出该差异）
  return buildFixtureDb(dir, defaultTranscriptSeeds(), {
    quiesce: true,
    ...(schemaVersion ? { schemaVersion } : {}),
  })
}

/**
 * 写-first 用例的 fixture 基座：建库后马上要再开写连接改库。**刻意不 quiesce**——
 * bun 1.3.8 在 vitest 下对「附属文件被删的静息库」重新以写模式打开后首个写语句报
 * disk I/O error（readonly-first 无此问题；变体矩阵实测，激活技巧 journal_mode/
 * SELECT 摸底均不可绕过）。不 quiesce 时 0 字节 wal 残留在盘，消费链走 L1 直开
 * （bun 对 wal 在场库正常工作，F22），本组用例均无 via 断言，双端语义不变。
 */
async function makeMutableFixture(dir: string, schemaVersion?: string): Promise<FixtureDb> {
  return buildFixtureDb(dir, defaultTranscriptSeeds(), schemaVersion ? { schemaVersion } : undefined)
}

describe('行集查询（getSessionTranscript：session → message → part 三级表）', () => {
  it('message 按 sequence 升序、parts 联合序排好、data 列解析为对象', async () => {
    const fx = makeFixtureDir(FIXTURE_DIR)
    try {
      const fixture = await makeReadyFixture(fx.root)
      const handle = await openZcodeSessionDb(fixture.dbPath)
      try {
        // 命中级别按平台矩阵（node 与 linux bun：L1 直开 / darwin bun：L2 immutable）——
        // known 红灯 = bun 捆绑 sqlite 语义漂移警报；未登记平台仅断言合法级别之一
        const expectation = resolveRestDbExpectation()
        if (expectation.kind === 'known') {
          expect(handle.via).toBe(expectedRestDbVia(expectation.behavior))
        } else {
          expect(['L1-direct', 'L2-immutable']).toContain(handle.via)
        }
        const transcript = handle.db.getSessionTranscript('sess_fix_a')
        expect(transcript.map((m) => m.id)).toEqual(['m1', 'm2', 'm3', 'm4'])
        expect(transcript[0].parts[0]).toMatchObject({ type: 'text', text: expect.stringContaining('ZZQFIXTURE') })
        // 同一 message 的多 part 按联合序（toolCall 在 text 前）
        expect(transcript[1].parts.map((p) => p['type'])).toEqual(['toolCall', 'text'])
        expect(transcript[1].parts[0]).toMatchObject({ toolCallId: 'tc-1', toolName: 'bash' })
      } finally {
        handle.dispose()
      }
    } finally {
      fx.cleanup()
    }
  })

  it('LEFT JOIN 保留无 part 的 message（parts 空数组）', async () => {
    const fx = makeFixtureDir(FIXTURE_DIR)
    try {
      const fixture = await makeMutableFixture(fx.root)
      const writer = await openWritableSqlite(fixture.dbPath)
      writer
        .prepare('INSERT INTO message (id, session_id, sequence, data) VALUES (?, ?, ?, ?)')
        .run('m9', 'sess_fix_a', 9, JSON.stringify({ role: 'assistant' }))
      checkpointAndClose(writer) // bun:sqlite close 不 checkpoint（探针实证），须显式落盘

      const handle = await openZcodeSessionDb(fixture.dbPath)
      try {
        const transcript = handle.db.getSessionTranscript('sess_fix_a')
        const empty = transcript.find((m) => m.id === 'm9')
        expect(empty).toBeDefined()
        expect(empty?.parts).toEqual([])
      } finally {
        handle.dispose()
      }
    } finally {
      fx.cleanup()
    }
  })

  it('data 列非法 JSON：抛错不静默（上下文带表与行标识）', async () => {
    const fx = makeFixtureDir(FIXTURE_DIR)
    try {
      const fixture = await makeMutableFixture(fx.root)
      const writer = await openWritableSqlite(fixture.dbPath)
      writer
        .prepare('INSERT INTO message (id, session_id, sequence, data) VALUES (?, ?, ?, ?)')
        .run('m-bad', 'sess_fix_a', 10, 'not-json')
      checkpointAndClose(writer) // bun:sqlite close 不 checkpoint（探针实证），须显式落盘

      const handle = await openZcodeSessionDb(fixture.dbPath)
      try {
        expect(() => handle.db.getSessionTranscript('sess_fix_a')).toThrow(/message\(m-bad\)/)
      } finally {
        handle.dispose()
      }
    } finally {
      fx.cleanup()
    }
  })
})

describe('候选行 / 单行 / 字节聚合', () => {
  it('listCandidateSessions：排除 subagent_child、time_updated 降序、limit 截断', async () => {
    const fx = makeFixtureDir(FIXTURE_DIR)
    try {
      const fixture = await makeReadyFixture(fx.root)
      const handle = await openZcodeSessionDb(fixture.dbPath)
      try {
        const all = handle.db.listCandidateSessions()
        expect(all.map((s) => s.id)).toEqual(['sess_fix_a']) // subagent_child 被排除
        const limited = handle.db.listCandidateSessions({ limit: 0 })
        expect(limited).toEqual([])
      } finally {
        handle.dispose()
      }
    } finally {
      fx.cleanup()
    }
  })

  it('getSessionRow：命中返回 camelCase 行 / 未命中返回 undefined', async () => {
    const fx = makeFixtureDir(FIXTURE_DIR)
    try {
      const fixture = await makeReadyFixture(fx.root)
      const handle = await openZcodeSessionDb(fixture.dbPath)
      try {
        const row = handle.db.getSessionRow('sess_fix_a')
        expect(row).toMatchObject({
          id: 'sess_fix_a',
          title: 'fixture session A',
          directory: '/tmp/fix-a',
          taskType: 'interactive',
        })
        expect(typeof row?.timeCreated).toBe('number')
        expect(handle.db.getSessionRow('nope')).toBeUndefined()
      } finally {
        handle.dispose()
      }
    } finally {
      fx.cleanup()
    }
  })

  it('candidatesByteSize：真字节口径（CAST BLOB），无 part 会话不在 Map', async () => {
    const fx = makeFixtureDir(FIXTURE_DIR)
    try {
      const fixture = await makeReadyFixture(fx.root)
      const handle = await openZcodeSessionDb(fixture.dbPath)
      try {
        const sizes = handle.db.candidatesByteSize(['sess_fix_a', 'sess_fix_b'])
        // p1 文本含 CJK：字节 > 字符数（真字节口径的最低限断言）
        const bytes = sizes.get('sess_fix_a') ?? 0
        const charLen = '第一轮用户提问 ZZQFIXTURE 检索锚点'.length
        expect(bytes).toBeGreaterThan(charLen)
        expect(sizes.has('sess_fix_b')).toBe(false)
        expect(handle.db.candidatesByteSize([]).size).toBe(0)
      } finally {
        handle.dispose()
      }
    } finally {
      fx.cleanup()
    }
  })
})

describe('schema 版本已知集门禁', () => {
  it('已知版本（0.16.5）通过：openZcodeSessionDb 正常返回', async () => {
    const fx = makeFixtureDir(FIXTURE_DIR)
    try {
      const fixture = await makeReadyFixture(fx.root, KNOWN_ZCODE_SCHEMA_VERSIONS[0])
      const handle = await openZcodeSessionDb(fixture.dbPath)
      try {
        expect(handle.db.listCandidateSessions().length).toBeGreaterThan(0)
      } finally {
        handle.dispose()
      }
    } finally {
      fx.cleanup()
    }
  })

  it('版本超出已知集：ZcodeSchemaDriftError 且 observedVersion 记录观测值', async () => {
    const fx = makeFixtureDir(FIXTURE_DIR)
    try {
      const fixture = await makeReadyFixture(fx.root, '9.9.9')
      let caught: unknown
      try {
        await openZcodeSessionDb(fixture.dbPath)
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(ZcodeSchemaDriftError)
      expect((caught as ZcodeSchemaDriftError).observedVersion).toBe('9.9.9')
    } finally {
      fx.cleanup()
    }
  })

  it('schema_migration 表缺失：编排入口直接抛 drift 且 observedVersion 为 undefined', async () => {
    const fx = makeFixtureDir(FIXTURE_DIR)
    try {
      const fixture = await makeMutableFixture(fx.root)
      const writer = await openWritableSqlite(fixture.dbPath)
      writer.exec('DROP TABLE schema_migration')
      checkpointAndClose(writer) // bun:sqlite close 不 checkpoint（探针实证）——DROP 不落盘则表仍在主文件，drift 构造失效

      let caught: unknown
      try {
        await openZcodeSessionDb(fixture.dbPath)
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(ZcodeSchemaDriftError)
      expect((caught as ZcodeSchemaDriftError).observedVersion).toBeUndefined()
    } finally {
      fx.cleanup()
    }
  })

  it('assertKnownSchema 直测：未知版本抛、已知版本静默', async () => {
    const fx = makeFixtureDir(FIXTURE_DIR)
    try {
      await makeReadyFixture(fx.root)
      const { openWithRecovery } = await import('../recovery.ts')
      const opened = await openWithRecovery(join(fx.root, 'db.sqlite'))
      try {
        expect(() => assertKnownSchema(opened.db)).not.toThrow()
      } finally {
        opened.dispose()
      }

      const fx2 = makeFixtureDir('zss-access-drift-')
      try {
        await buildFixtureDb(fx2.root, defaultTranscriptSeeds(), { schemaVersion: '0.0.1' })
        const opened2 = await openWithRecovery(join(fx2.root, 'db.sqlite'))
        try {
          let caught: unknown
          try {
            assertKnownSchema(opened2.db)
          } catch (err) {
            caught = err
          }
          expect(caught).toBeInstanceOf(ZcodeSchemaDriftError)
          expect((caught as ZcodeSchemaDriftError).observedVersion).toBe('0.0.1')
        } finally {
          opened2.dispose()
        }
      } finally {
        fx2.cleanup()
      }
    } finally {
      fx.cleanup()
    }
  })
})

describe('openZcodeSessionDb 编排入口', () => {
  it('db 文件不存在：普通 Error（消费方映射「库不存在」语义）', async () => {
    const fx = makeFixtureDir(FIXTURE_DIR)
    try {
      let caught: unknown
      try {
        await openZcodeSessionDb(join(fx.root, 'absent.sqlite'))
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(Error)
      expect(caught).not.toBeInstanceOf(SqliteUnreadableError)
      expect((caught as Error).message).toContain('不存在')
    } finally {
      fx.cleanup()
    }
  })
})

describe('库路径派生视图（本包 db-path 常量同源）', () => {
  it('隔离库 = dataDir + ZCODE_ISOLATED_DB_SEGMENTS', () => {
    expect(zcodeIsolatedDbPath('/data-root')).toBe(join('/data-root', 'engines', 'zcode', 'session-db', 'db.sqlite'))
  })

  it('宿主库 = homedir + ZCODE_HOST_DB_SUFFIX（运行时推导，无硬编码绝对路径）', () => {
    expect(hostZcodeDbPath()).toBe(join(homedir(), '.zcode', 'cli', 'db', 'db.sqlite'))
  })

  it('白名单封闭集合 = [隔离库, 宿主库]', () => {
    const allowlist = zcodeImportDbAllowlist('/data-root')
    expect(allowlist).toEqual([
      join('/data-root', 'engines', 'zcode', 'session-db', 'db.sqlite'),
      join(homedir(), '.zcode', 'cli', 'db', 'db.sqlite'),
    ])
  })
})

// ── 驱动适配层（同一真库读路径域）──────────────────────────────────────────────

describe('loadSqliteDriver', () => {
  it('探测当前运行时的驱动 id（node 趟 = node:sqlite / bun 趟 = bun:sqlite）', async () => {
    const driver = await loadSqliteDriver()
    expect(driver.id).toBe(isBun ? 'bun:sqlite' : 'node:sqlite')
  })

  it('进程内缓存：重复加载返回同一实例', async () => {
    const a = await loadSqliteDriver()
    const b = await loadSqliteDriver()
    expect(b).toBe(a)
  })
})

describe('toSqliteFileUri', () => {
  it('immutable=1 形态追加 query', () => {
    expect(toSqliteFileUri('/data/db.sqlite', true)).toBe('file:/data/db.sqlite?immutable=1')
  })

  it('非 immutable 为纯 file: URI', () => {
    expect(toSqliteFileUri('/data/db.sqlite', false)).toBe('file:/data/db.sqlite')
  })

  it('URI 结构字符（% ? #）百分号编码（否则被解析为 query/fragment）', () => {
    expect(toSqliteFileUri('/da%ta/a?b/db.sqlite', true)).toBe('file:/da%25ta/a%3Fb/db.sqlite?immutable=1')
    expect(toSqliteFileUri('/da#ta/db.sqlite', true)).toBe('file:/da%23ta/db.sqlite?immutable=1')
  })
})

describe('驱动公共子集（open/prepare/all/get/close）', () => {
  it('readonly 打开 fixture 库可查询：get 命中/未命中、all 多行、参数绑定', async () => {
    const fx = makeFixtureDir('zss-driver-')
    try {
      const seeds = defaultTranscriptSeeds()
      const fixture = await buildFixtureDb(fx.root, seeds)
      const driver = await loadSqliteDriver()
      const db: SqliteDb = driver.open(fixture.dbPath, { readOnly: true })
      try {
        const byId = db.prepare('SELECT id, title FROM session WHERE id = ?')
        const hit = byId.get('sess_fix_a') as Record<string, unknown> | undefined
        expect(hit).toBeDefined()
        expect(hit?.['id']).toBe('sess_fix_a')
        expect(hit?.['title']).toBe('fixture session A')
        expect(byId.get('nope')).toBeUndefined()

        const all = db.prepare('SELECT id FROM session ORDER BY time_updated DESC').all()
        expect(all).toHaveLength(2)

        const bound = db.prepare('SELECT COUNT(*) AS c FROM part WHERE session_id = ?').get('sess_fix_a') as
          | Record<string, unknown>
          | undefined
        expect(Number(bound?.['c'])).toBe(6)
      } finally {
        db.close()
      }
    } finally {
      fx.cleanup()
    }
  })

  it('readonly 语义：写拒绝（G4 严格只读的驱动侧保证）', async () => {
    const fx = makeFixtureDir('zss-driver-ro-')
    try {
      const fixture = await buildFixtureDb(fx.root, defaultTranscriptSeeds())
      const driver = await loadSqliteDriver()
      const db = driver.open(fixture.dbPath, { readOnly: true })
      try {
        // 生产语句类型范围无 run（readonly 连接不写）；此处断言驱动真的拒绝写，
        // 用局部形状断言补出 run（bun 可能 prepare 即抛，node 是 run 时抛——
        // 都包进同一断言）
        const insert = db.prepare(
          "INSERT INTO session (id, directory, title, task_type, time_created, time_updated) VALUES ('x', 'x', 'x', 'interactive', 1, 1)",
        ) as unknown as { run: (...args: unknown[]) => unknown }
        expect(() => insert.run()).toThrow()
      } finally {
        db.close()
      }
    } finally {
      fx.cleanup()
    }
  })

  it('immutable URI 开库（L2 行为范围）：works 平台全行可读零附属 / URI 不可用平台直开数据等价承接', async () => {
    const fx = makeFixtureDir('zss-driver-imm-')
    try {
      const fixture = await buildFixtureDb(fx.root, defaultTranscriptSeeds(), { quiesce: true })
      const before = dirSnapshot(fx.root)
      expect(before).toEqual(['db.sqlite']) // 静息态前置确认

      // 平台矩阵对账（node/darwin bun：works；linux bun：throws——矩阵登记），
      // 实测与登记不符 = bun 捆绑 sqlite 语义漂移警报
      const probe = await probeRestDbImmutableUriOpen(fixture.dbPath)
      expectProbeOutcomeAccounting(probe, 'immutableUriOpen', resolveRestDbExpectation(), 2)

      const driver = await loadSqliteDriver()
      const db = driver.open(probe.outcome === 'works' ? toSqliteFileUri(fixture.dbPath, true) : fixture.dbPath, {
        readOnly: true,
      })
      try {
        const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
        const names = tables.map((t) => (t as Record<string, unknown>)['name']).sort()
        expect(names).toContain('session')
        expect(names).toContain('message')
        expect(names).toContain('part')
        expect(names).toContain('schema_migration')

        const rows = db.prepare('SELECT COUNT(*) AS c FROM message').get() as Record<string, unknown>
        expect(Number(rows['c'])).toBe(4)
      } finally {
        db.close()
      }
      // immutable 定义性质（零 -shm/-wal 创建）仅在 URI 可用平台断言——URI 不可用
      // 平台（linux bun）以直开承接数据等价性，直开路径不承担零附属断言（node F24
      // 直开本就创建附属文件）
      if (probe.outcome === 'works') {
        expect(dirSnapshot(fx.root)).toEqual(before)
        expect(expectFileExists(`${fixture.dbPath}-shm`, false)).toBe(true)
      }
    } finally {
      fx.cleanup()
    }
  })

  it('变量间接写法的运行时证据：fixture 写连接与生产驱动同源于当前运行时', async () => {
    // fixture 建库 helper 与 loadSqliteDriver 都经变量间接动态 import——本断言锁定
    // 两者解析到同一模块系统（双趟下分别是 node:sqlite / bun:sqlite）。
    const fx = makeFixtureDir('zss-driver-src-')
    try {
      const writer = await openWritableSqlite(join(fx.root, 'w.sqlite'))
      writer.exec('CREATE TABLE t (a TEXT)')
      writer.prepare('INSERT INTO t VALUES (?)').run('v')
      checkpointAndClose(writer) // bun:sqlite close 不 checkpoint（探针实证），须显式落盘
      const driver = await loadSqliteDriver()
      const db = driver.open(join(fx.root, 'w.sqlite'), { readOnly: true })
      try {
        const row = db.prepare('SELECT a FROM t').get() as Record<string, unknown>
        expect(row['a']).toBe('v')
      } finally {
        db.close()
      }
    } finally {
      fx.cleanup()
    }
  })
})

// ── 平台行为矩阵自证（同一真库读路径域）────────────────────────────────────────

const SEED_SESSION_COUNT = 2 // defaultTranscriptSeeds 的 session 行数（探测计数对账基线）

describe('bun:sqlite 静息态平台行为矩阵', () => {
  it('解析层：node 恒已知（works/works）；bun 已登记平台返回登记值；未登记平台显式 probe-fallback', () => {
    // node 无平台分叉（含未登记的 win32——node 组合不查 bun 矩阵）
    for (const platform of ['darwin', 'linux', 'win32']) {
      expect(resolveRestDbExpectation({ isBun: false, platform })).toEqual({
        kind: 'known',
        behavior: { readonlyDirectOpen: 'works', immutableUriOpen: 'works' },
      })
    }
    // bun 已登记平台：登记值即实测矩阵（darwin/linux 互补分叉）
    expect(resolveRestDbExpectation({ isBun: true, platform: 'darwin' })).toEqual({
      kind: 'known',
      behavior: { readonlyDirectOpen: 'throws', immutableUriOpen: 'works' },
    })
    expect(resolveRestDbExpectation({ isBun: true, platform: 'linux' })).toEqual({
      kind: 'known',
      behavior: { readonlyDirectOpen: 'works', immutableUriOpen: 'throws' },
    })
    // bun 未登记平台（如 win32）：显式兜底——新平台永不静默走已知平台的断言分支
    expect(resolveRestDbExpectation({ isBun: true, platform: 'win32' })).toEqual({ kind: 'probe-fallback' })
  })

  it('级别推导：直开 works → L1；直开抛 ∧ URI works → L2；双抛 → L3（快照兜底）', () => {
    const behavior = (direct: 'works' | 'throws', immutable: 'works' | 'throws'): RestDbPlatformBehavior => ({
      readonlyDirectOpen: direct,
      immutableUriOpen: immutable,
    })
    expect(expectedRestDbVia(behavior('works', 'works'))).toBe('L1-direct')
    expect(expectedRestDbVia(behavior('works', 'throws'))).toBe('L1-direct')
    expect(expectedRestDbVia(behavior('throws', 'works'))).toBe('L2-immutable')
    expect(expectedRestDbVia(behavior('throws', 'throws'))).toBe('L3-snapshot')
  })

  // 真实 sqlite fixture 单条的时间预算由 vitest.config.ts 包级 testTimeout 承担
  it('当前组合对账：实测开库行为与矩阵一致（known 红灯 = 漂移警报）', async () => {
    const expectation = resolveRestDbExpectation()
    // 两项探测各自独立 fixture：直开探测在 node 侧会创建 -shm/-wal 附属文件，
    // 隔离后 URI 探测不受污染（immutable 面的对账须在真静息态上跑）
    const fx1 = makeFixtureDir('zss-matrix-direct-')
    try {
      await buildFixtureDb(fx1.root, defaultTranscriptSeeds(), { quiesce: true })
      const direct = await probeRestDbDirectOpen(join(fx1.root, 'db.sqlite'))
      expectProbeOutcomeAccounting(direct, 'readonlyDirectOpen', expectation, SEED_SESSION_COUNT)
    } finally {
      fx1.cleanup()
    }
    const fx2 = makeFixtureDir('zss-matrix-imm-')
    try {
      await buildFixtureDb(fx2.root, defaultTranscriptSeeds(), { quiesce: true })
      const immutable = await probeRestDbImmutableUriOpen(join(fx2.root, 'db.sqlite'))
      expectProbeOutcomeAccounting(immutable, 'immutableUriOpen', expectation, SEED_SESSION_COUNT)
    } finally {
      fx2.cleanup()
    }
  })
})
