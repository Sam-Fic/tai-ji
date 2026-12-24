/** @real-impl src/infra/pi/pi-maintenance.ts, src/infra/pi/pi-paths.ts, src/services/plugin-service/session-data-store.ts, src/services/session/import-service.ts, src/services/session/import-source-external-file.ts, src/services/session/import-source.ts */
// 机械合并产物（跨目录合并，相对路径已重算）；源文件见各节横幅。
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { ImportSourceKind } from '@taiji/shared'
import { normalizeZcodeSessionId, zcodeCandidateKey } from '@zhushanwen/zcode-session-source'
import { getPiGlobalAgentDir } from '../../../infra/pi/pi-maintenance.js'
import { encodeCwd, getSessionsDir } from '../../../infra/pi/pi-paths.js'
import { SessionDataStore, isSessionDataCleared } from '../../plugin-service/session-data-store.js'
import { ImportService, ImportServiceError } from '../import-service.js'
import { ExternalFileImportSource } from '../import-source-external-file.js'
import type { SessionImportSource } from '../import-source.js'

// getPiGlobalAgentDir 定向覆盖（缺省 rootDir 用例）：真实推导在 TAIJI_AGENT_DATA_DIR 指向
// dev/真实数据目录时会解析到 ~/.pi/agent（用户 pi CLI 目录）——fs-guard 会正确拦截。
// 用例改由 mock 定向指到 tmp fixture，精确测「缺省 rootDir = getPiGlobalAgentDir()/sessions」
// 的接线逻辑，不依赖运行时 env 巧合（vi.hoisted 同上）。
const piGlobalDirState = vi.hoisted(() => ({ dir: '' }))


vi.mock('../../../infra/pi/pi-maintenance.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../infra/pi/pi-maintenance.js')>()
  return {
    ...actual,
    getPiGlobalAgentDir: () => piGlobalDirState.dir,
  }
})

let fixturesRoot: string


/** 手写真实形态 session JSONL：首行 header（type/version/id/cwd/timestamp）+ session_info + message。 */
function writeSessionJsonl(filePath: string, id: string, cwd: string, name: string): void {
  const lines = [
    JSON.stringify({ type: 'session', version: 1, id, cwd, timestamp: '2026-01-01T00:00:00.000Z' }),
    JSON.stringify({ type: 'session_info', name }),
    JSON.stringify({
      type: 'message', id: `m-${id}`, parentId: null, timestamp: '2026-01-01T00:00:01.000Z',
      message: { role: 'user', content: [{ type: 'text', text: 'hi' }] },
    }),
    '',
  ]
  writeFileSync(filePath, lines.join('\n'))
}


/** 与组合根装配同构（index.ts）：pi source 的 rootDir 缺省 = pi 全局 sessions 动态推导（惰性求值）。 */
function makePiSources(): Map<ImportSourceKind, SessionImportSource> {
  return new Map<ImportSourceKind, SessionImportSource>([
    ['pi', new ExternalFileImportSource({ getRootDir: () => join(getPiGlobalAgentDir(), 'sessions') })],
  ])
}


function makeImportService(sources: ReadonlyMap<ImportSourceKind, SessionImportSource> = makePiSources()): ImportService {
  return new ImportService({
    projects: { load: () => ({ projects: [{ id: 'proj-1' }], activeProjectId: '' }) },
    sources,
  })
}


function codeOf(e: unknown): string {
  return (e as ImportServiceError).code
}


async function catchCode_z2(work: () => Promise<unknown>): Promise<string> {
  try {
    await work()
  } catch (e) {
    return codeOf(e)
  }
  return expect.unreachable('expected ImportServiceError but import succeeded')
}


let fixturesRoot_m2: string


describe('wiring-bundle', () => {
describe('import-service', () => {
beforeAll(() => {
  fixturesRoot = mkdtempSync(join(tmpdir(), 'import-service-'))
})
afterAll(() => {
  rmSync(fixturesRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  // [HISTORICAL] 2026-09-02 会话丢失事故修复：此处原有 rmSync(getSessionsDir(), { recursive: true })——
  // 删除共享推导路径（落在哪个 dataDir 由 env 决定，env 异常时等于删用户真实会话目录，
  // 当日即删光当时 sessions 推导路径（旧布局 pi/ 子层）致三个 pi 进程 ENOENT 崩溃）。ImportService 的
  // 落盘目标在 globalSetup 注入的 tmp dataDir 下，由 global-setup teardown 统一回收。
})
describe('ImportService × B5 摘碑（memory-leak-remediation §3.2-B5 双路径②：doImport 尾部）', () => {
  /** 预置 tombstone 的最小装置：注入 mock trash port（同步移除文件模拟 trash 语义） */
  function makeTombstonedStore(storeDir: string, sid: string): SessionDataStore {
    const store = new SessionDataStore(storeDir, undefined, undefined, async (p) => {
      rmSync(p, { force: true })
    })
    store.set(sid, 'k1', 'v1')
    store.flushSession(sid)
    return store
  }

  it('import 同 id 复活成功 → tombstone 摘除（import 后未打开窗口内插件合法写不被误杀）', async () => {
    const root = join(fixturesRoot, 'tomb-root')
    mkdirSync(root, { recursive: true })
    const sid = 'imp-tomb-00001'
    const src = join(root, 'tomb.jsonl')
    writeSessionJsonl(src, sid, '/tmp/tomb-cwd', 'Tomb')

    // 预置 tombstone（模拟该 id session 先前被删除：clearSession 登记）
    const store = makeTombstonedStore(join(fixturesRoot, 'tomb-store'), sid)
    await store.clearSession(sid)
    expect(isSessionDataCleared(sid)).toBe(true)
    store.dispose()

    const svc = makeImportService()
    const reply = await svc.importSession({ sourcePath: src, projectId: 'proj-1' })
    expect(reply.sessionId).toBe(sid)

    // doImport 尾部显式摘碑（纯文件级导入不投 didCreate，主线程无创建收敛点可依赖）
    expect(isSessionDataCleared(sid)).toBe(false)
  })

  it('import 失败（marker 文件名拒绝，不达尾部）→ tombstone 保留（碑只随成功复活摘）', async () => {
    const root = join(fixturesRoot, 'tomb-fail-root')
    mkdirSync(root, { recursive: true })
    const sid = 'imp-tomb-00002'
    // RT-3#10：marker 拒绝改精确后缀形态（标记+纯数字 ts+.jsonl），fixture 用真实残留形态
    //（import-service 编排层 tmp 名 = targetPath + '.tmp-import-' + Date.now()）
    const src = join(root, 'x.jsonl.tmp-import-1770000000000.jsonl')
    writeSessionJsonl(src, sid, '/tmp/tomb-fail-cwd', 'TombFail')

    const store = makeTombstonedStore(join(fixturesRoot, 'tomb-fail-store'), sid)
    await store.clearSession(sid)

    const svc = makeImportService()
    await expect(catchCode_z2(() => svc.importSession({ sourcePath: src, projectId: 'proj-1' })))
      .resolves.toBe('import_marker_filename')

    expect(isSessionDataCleared(sid)).toBe(true) // 未摘
    store.dispose()
  })
})
describe('ImportService source 路由（SPI 编排层，设计 §3.3/§3.7）', () => {
  it('缺省不传 source = 显式 source:"pi"（向后兼容：存量调用路径行为不变）', async () => {
    const root = join(fixturesRoot, 'route-default-root')
    mkdirSync(root, { recursive: true })
    writeSessionJsonl(join(root, 'r1.jsonl'), 'route-def-00001', '/tmp/route-def-cwd', 'RouteDefault')
    writeSessionJsonl(join(root, 'r2.jsonl'), 'route-exp-00001', '/tmp/route-exp-cwd', 'RouteExplicit')
    const svc = makeImportService()

    // listCandidates：不传 source 与显式 'pi' 结果一致（同一 fixture 集合）
    const implicit = await svc.listCandidates({ rootDir: root })
    const explicit = await svc.listCandidates({ rootDir: root, source: 'pi' })
    expect(explicit).toEqual(implicit)
    expect(explicit.total).toBe(2)

    // importSession：不传 source 走 pi 落地链（readFirstLine + copyFile），产物/语义与存量一致
    const reply = await svc.importSession({ sourcePath: join(root, 'r1.jsonl'), projectId: 'proj-1' })
    expect(reply.sessionId).toBe('route-def-00001')
    expect(reply.warning).toBeUndefined()
    expect(reply.targetPath).toBe(join(getSessionsDir(), encodeCwd('/tmp/route-def-cwd'), 'r1.jsonl'))
    expect(existsSync(reply.targetPath)).toBe(true)
  })

  it('degradations 非空 → reply.warning = conversion_degraded（stub source 注入，pi 不受影响）', async () => {
    // stub 占 'pi' 槽（独立 service 实例 + 专用 id/cwd/fileName，不污染其他用例的 pi 全链路）
    const stub: SessionImportSource = {
      kind: 'pi',
      listCandidates: async () => ({ total: 0, items: [], dirs: [] }),
      prepareImport: async () => ({
        header: { id: 'stub-deg-00001', timestamp: '2026-01-01T00:00:00.000Z', cwd: '/tmp/stub-deg-cwd' },
        fileName: 'stub-deg.jsonl',
        write: async (tmpPath) => {
          writeFileSync(tmpPath, `${JSON.stringify({ type: 'session', version: 1, id: 'stub-deg-00001', cwd: '/tmp/stub-deg-cwd', timestamp: '2026-01-01T00:00:00.000Z' })}\n`)
        },
        degradations: [{ code: 'dropped_transient', count: 1 }],
      }),
    }
    const svc = makeImportService(new Map<ImportSourceKind, SessionImportSource>([['pi', stub]]))
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const reply = await svc.importSession({ sourcePath: '/stub/source-not-read-by-stub', projectId: 'proj-1', source: 'pi' })
    // warning 聚合（§3.6）：degradations 非空 → conversion_degraded；明细不进契约范围、日志留痕（D6）
    expect(reply.warning).toBe('conversion_degraded')
    expect(reply.sessionId).toBe('stub-deg-00001')
    expect(reply.targetPath).toBe(join(getSessionsDir(), encodeCwd('/tmp/stub-deg-cwd'), 'stub-deg.jsonl'))
    expect(existsSync(reply.targetPath)).toBe(true) // 落地成功（降级是知情提示，非失败）
    // 降级摘要（§7.4）：L2 计 1 进 droppedCount；无 unclassified → null
    expect(reply.degradationSummary).toEqual({ droppedCount: 1, unclassified: null })
    // degradations 日志留痕（D6）：只断言存在性——sidecar 等 best-effort 路径的 warn 与
    // 本日志共用 console 通道，次数/顺序不是契约
    expect(warnSpy.mock.calls.some((c) => String(c[0]).includes('conversion degraded'))).toBe(true)
    warnSpy.mockRestore()
  })

  it('sidecar 不符 + degradations 非空并存 → warning 单字段取 sidecar_failed（需动作警示优先），degradations 仍日志留痕', async () => {
    const cwd = '/tmp/stub-both-cwd'
    const targetPath = join(getSessionsDir(), encodeCwd(cwd), 'stub-both.jsonl')
    // 预置 sidecar 路径为目录：readback 不符 → sidecar_failed（同 sidecar 用例注入手法）
    mkdirSync(join(getSessionsDir(), encodeCwd(cwd)), { recursive: true })
    mkdirSync(`${targetPath}.project.json`)
    const stub: SessionImportSource = {
      kind: 'pi',
      listCandidates: async () => ({ total: 0, items: [], dirs: [] }),
      prepareImport: async () => ({
        header: { id: 'stub-both-0001', timestamp: '2026-01-01T00:00:00.000Z', cwd },
        fileName: 'stub-both.jsonl',
        write: async (tmpPath) => {
          writeFileSync(tmpPath, 'line\n')
        },
        degradations: [{ code: 'dropped_transient', count: 1 }],
      }),
    }
    const svc = makeImportService(new Map<ImportSourceKind, SessionImportSource>([['pi', stub]]))
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const reply = await svc.importSession({ sourcePath: '/stub/unused', projectId: 'proj-1', source: 'pi' })
    // ImportReply.warning 是单字段（r4-INFO）：sidecar_failed 引导手动归类（需动作）优先于
    // conversion_degraded（知情提示，无需动作）；degradations 明细经日志通道不丢失
    //（sidecar 写失败的 warn 同走 console，只断言 conversion degraded 调用存在）
    expect(reply.warning).toBe('sidecar_failed')
    // summary 仅 warning 含 conversion_* 时携带（§7.4）：sidecar 胜出轮降级计数不入 wire
    expect(reply.degradationSummary).toBeUndefined()
    expect(warnSpy.mock.calls.some((c) => String(c[0]).includes('conversion degraded'))).toBe(true)
    warnSpy.mockRestore()
  })

  it('unclassified 与 conversion_degraded 并存 → conversion_unclassified 胜出（优先序），summary 按档聚合', async () => {
    const stub: SessionImportSource = {
      kind: 'pi',
      listCandidates: async () => ({ total: 0, items: [], dirs: [] }),
      prepareImport: async () => ({
        header: { id: 'stub-unc-00001', timestamp: '2026-01-01T00:00:00.000Z', cwd: '/tmp/stub-unc-cwd' },
        fileName: 'stub-unc.jsonl',
        write: async (tmpPath) => {
          writeFileSync(tmpPath, `${JSON.stringify({ type: 'session', version: 1, id: 'stub-unc-00001', cwd: '/tmp/stub-unc-cwd', timestamp: '2026-01-01T00:00:00.000Z' })}\n`)
        },
        degradations: [
          { code: 'dropped_redundant', count: 2 },
          { code: 'dropped_transient', count: 3 },
          { code: 'truncated_output', count: 1 },
          { code: 'compaction_unlinked', count: 1 },
          { code: 'unclassified', count: 4, sample: { messageId: 'm-unk', preview: '未知消息原文前 80 字' } },
          { code: 'unclassified', count: 1, sample: { messageId: 'm-unk-2', preview: '第二条' } },
        ],
      }),
    }
    const svc = makeImportService(new Map<ImportSourceKind, SessionImportSource>([['pi', stub]]))
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const reply = await svc.importSession({ sourcePath: '/stub/unused', projectId: 'proj-1', source: 'pi' })
    // 优先序（§7.4）：unclassified（L4 未知需上报/重导）> conversion_degraded（知情提示）
    expect(reply.warning).toBe('conversion_unclassified')
    // summary 聚合：droppedCount = L1+L2（2+3=5）；unclassified.count 跨记录求和（4+1=5）、
    // firstSample = 首条 unclassified 的 sample；truncated_output / compaction_unlinked（L3）
    // 不进 summary（toast 无对应分句，§7.4 不设 truncatedCount）
    expect(reply.degradationSummary).toEqual({
      droppedCount: 5,
      unclassified: { count: 5, firstSample: { messageId: 'm-unk', preview: '未知消息原文前 80 字' } },
    })
    expect(warnSpy.mock.calls.some((c) => String(c[0]).includes('conversion degraded'))).toBe(true)
    warnSpy.mockRestore()
  })

  it('unclassified 与 sidecar_failed 并存 → sidecar_failed 胜出（需动作警示最高优先），summary 不携带', async () => {
    const cwd = '/tmp/stub-unc-sidecar-cwd'
    const targetPath = join(getSessionsDir(), encodeCwd(cwd), 'stub-unc-sc.jsonl')
    // 预置 sidecar 路径为目录：readback 不符 → sidecar_failed（同 sidecar 用例注入手法）
    mkdirSync(join(getSessionsDir(), encodeCwd(cwd)), { recursive: true })
    mkdirSync(`${targetPath}.project.json`)
    const stub: SessionImportSource = {
      kind: 'pi',
      listCandidates: async () => ({ total: 0, items: [], dirs: [] }),
      prepareImport: async () => ({
        header: { id: 'stub-unsc-0001', timestamp: '2026-01-01T00:00:00.000Z', cwd },
        fileName: 'stub-unc-sc.jsonl',
        write: async (tmpPath) => {
          writeFileSync(tmpPath, 'line\n')
        },
        degradations: [{ code: 'unclassified', count: 2, sample: { messageId: 'm-u', preview: '未知' } }],
      }),
    }
    const svc = makeImportService(new Map<ImportSourceKind, SessionImportSource>([['pi', stub]]))
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const reply = await svc.importSession({ sourcePath: '/stub/unused', projectId: 'proj-1', source: 'pi' })
    // 优先序顶端：sidecar_failed 需用户手动归类（动作不可延迟）；代价 = 该轮 L4 计数
    // 不进 wire（summary 仅 conversion_* 携带），仅 runtime 日志可见（§7.4 已接受）
    expect(reply.warning).toBe('sidecar_failed')
    expect(reply.degradationSummary).toBeUndefined()
    expect(warnSpy.mock.calls.some((c) => String(c[0]).includes('conversion degraded'))).toBe(true)
    warnSpy.mockRestore()
  })

  it('仅 L3 降级（truncated_output/compaction_unlinked）→ conversion_degraded，summary 两字段空档（L3 不进 summary）', async () => {
    const stub: SessionImportSource = {
      kind: 'pi',
      listCandidates: async () => ({ total: 0, items: [], dirs: [] }),
      prepareImport: async () => ({
        header: { id: 'stub-l3-000001', timestamp: '2026-01-01T00:00:00.000Z', cwd: '/tmp/stub-l3-cwd' },
        fileName: 'stub-l3.jsonl',
        write: async (tmpPath) => {
          writeFileSync(tmpPath, `${JSON.stringify({ type: 'session', version: 1, id: 'stub-l3-000001', cwd: '/tmp/stub-l3-cwd', timestamp: '2026-01-01T00:00:00.000Z' })}\n`)
        },
        degradations: [
          { code: 'truncated_output', count: 2 },
          { code: 'compaction_unlinked', count: 1 },
        ],
      }),
    }
    const svc = makeImportService(new Map<ImportSourceKind, SessionImportSource>([['pi', stub]]))
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const reply = await svc.importSession({ sourcePath: '/stub/unused', projectId: 'proj-1', source: 'pi' })
    // L3 保真损失族仍属知情降级（conversion_degraded），但 droppedCount 只聚合 L1+L2、
    // unclassified 无则 null——L3 显形走 runtime 日志明细通道（§7.4）
    expect(reply.warning).toBe('conversion_degraded')
    expect(reply.degradationSummary).toEqual({ droppedCount: 0, unclassified: null })
    expect(warnSpy.mock.calls.some((c) => String(c[0]).includes('conversion degraded'))).toBe(true)
    warnSpy.mockRestore()
  })

  it('write 相位抛领域错误 → 错误码原样透传，不重包装 import_copy_failed（§3.6 相位分离）', async () => {
    // zcode 源的 write 闭包在 write 相位抛领域错误（转换相位 db 消失 →
    // import_source_missing；会话消失/查询失败 → import_invalid_session）——编排层
    // catch 若无条件重包装 import_copy_failed，错误码承载的恢复指引（刷新列表重选/
    // 升级太极）会被降格成「写入目标目录出错」。stub source 锁编排层透传语义。
    const stub: SessionImportSource = {
      kind: 'pi',
      listCandidates: async () => ({ total: 0, items: [], dirs: [] }),
      prepareImport: async () => ({
        header: { id: 'stub-dom-00001', timestamp: '2026-01-01T00:00:00.000Z', cwd: '/tmp/stub-dom-cwd' },
        fileName: 'stub-dom.jsonl',
        write: async () => {
          throw new ImportServiceError('import_invalid_session', '该会话已不在 zcode 库中（sessionId=sess_x），请刷新列表后重选')
        },
        degradations: [],
      }),
    }
    const svc = makeImportService(new Map<ImportSourceKind, SessionImportSource>([['pi', stub]]))

    await expect(catchCode_z2(() => svc.importSession({ sourcePath: '/stub/unused', projectId: 'proj-1', source: 'pi' })))
      .resolves.toBe('import_invalid_session')
    // 领域错误透传同样走 tmp 清理路径：无 .tmp-import- 残留、正式名未落地（重试不被去重拦截）
    const targetDir = join(getSessionsDir(), encodeCwd('/tmp/stub-dom-cwd'))
    const residue = existsSync(targetDir) ? readdirSync(targetDir).filter((n) => n.includes('.tmp-import-')) : []
    expect(residue).toEqual([])
    expect(existsSync(join(targetDir, 'stub-dom.jsonl'))).toBe(false)
  })

  it('注册表缺项 → import_source_missing（防御分支：封闭联合 + 组合根全注册下仅版本不匹配可达）', async () => {
    // U2 阶段 zcode 尚未注册（U3 加入）——空表构造即可触达；同时锁「未知源字面量不静默走 pi」
    const svc = makeImportService(new Map<ImportSourceKind, SessionImportSource>())
    await expect(catchCode_z2(() => svc.importSession({ sourcePath: '/any.jsonl', projectId: 'proj-1', source: 'zcode' })))
      .resolves.toBe('import_source_missing')
    await expect(catchCode_z2(() => svc.listCandidates({ source: 'zcode' }))).resolves.toBe('import_source_missing')
  })
})
})
describe('import-source-zcode', () => {
beforeAll(() => {
  fixturesRoot_m2 = mkdtempSync(join(tmpdir(), 'import-source-zcode-'))
})
afterAll(() => {
  rmSync(fixturesRoot_m2, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  // alreadyImported 用例预置进 tmp dataDir sessions 根的种子文件随 globalSetup teardown 回收
})
describe('normalizeZcodeSessionId（T1 三步骤 + 后置条件 fail-fast）', () => {
  it('步骤①：sess_ 前缀剥一次；双前缀只剥一次', () => {
    expect(normalizeZcodeSessionId('sess_0198f7c4-5b21-7abc-8912-3def456789ab')).toBe('0198f7c4-5b21-7abc-8912-3def456789ab')
    // sess_sess_ab → 剥一次 → sess_ab → _→- → sess-ab（幂等：再 normalize 不变）
    expect(normalizeZcodeSessionId('sess_sess_ab')).toBe('sess-ab')
    expect(normalizeZcodeSessionId(normalizeZcodeSessionId('sess_sess_ab'))).toBe('sess-ab')
  })

  it('步骤①：无前缀不剥；步骤②：_ 全部 → -', () => {
    expect(normalizeZcodeSessionId('0198f7c4-5b21-7abc-8912-3def456789ab')).toBe('0198f7c4-5b21-7abc-8912-3def456789ab')
    expect(normalizeZcodeSessionId('sess_ab_cd')).toBe('ab-cd')
    expect(normalizeZcodeSessionId('a_b_c')).toBe('a-b-c')
    // subagent_child 形态（当前被 D8 排除，未来放开时由步骤②封闭处理）
    expect(normalizeZcodeSessionId('sess_subagent_agent_0198abcd')).toBe('subagent-agent-0198abcd')
  })

  it('步骤③ 后置条件 fail-fast（message 带原 id；错误码 import_invalid_session 映射由薄包装承接——下方 prepareImport 用例锁定）', () => {
    for (const raw of ['', 'sess_', '_', '-']) {
      // eslint 参数循环内断言 message：空串/纯 sess_（剥后空）、'_'/'-'（字符集或首尾非法）。
      // source 包错误范围归消费侧（设计 §1.5 契约④）：normalize 抛普通 Error，本组只断言
      // fail-fast + message；「后置条件不满足 → import_invalid_session」的映射断言在
      // prepareImport describe（'sess_' 归一化为空 / 'sess_-badid-0001' 首字符非法两组）。
      try {
        normalizeZcodeSessionId(raw)
        expect.unreachable(`expected normalizeZcodeSessionId(${JSON.stringify(raw)}) to throw`)
      } catch (e) {
        expect(e).toBeInstanceOf(Error)
        expect((e as Error).message).toContain(raw)
      }
    }
    // 首字符非法（- 开头）/ 尾字符非法（- 结尾）
    expect(() => normalizeZcodeSessionId('sess_-abc')).toThrow()
    expect(() => normalizeZcodeSessionId('sess_abc-')).toThrow()
    expect(() => normalizeZcodeSessionId('sess_ab.c')).toThrow()
  })

  it('单字符合法（首尾即唯一字符，字母数字均可）', () => {
    expect(normalizeZcodeSessionId('sess_a')).toBe('a')
    expect(normalizeZcodeSessionId('7')).toBe('7')
  })

  it('zcodeCandidateKey 与 normalizeZcodeSessionId 同一函数（打标域 = 转换域）', () => {
    expect(zcodeCandidateKey).toBe(normalizeZcodeSessionId)
    expect(zcodeCandidateKey('sess_ab')).toBe('ab')
  })
})
})
})
