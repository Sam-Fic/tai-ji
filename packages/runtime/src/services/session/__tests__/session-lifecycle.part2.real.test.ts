/** @real-impl src/infra/pi/pi-maintenance.ts, src/infra/pi/pi-paths.ts, src/infra/pi/session-binding-fields.ts, src/services/session/import-service.ts, src/services/session/import-source-external-file.ts, src/services/session/import-source.ts */
// 机械合并产物（跨目录合并，相对路径已重算）；源文件见各节横幅。
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { ImportSourceKind } from '@taiji/shared'
import { getPiGlobalAgentDir } from '../../../infra/pi/pi-maintenance.js'
import { encodeCwd, getSessionsDir } from '../../../infra/pi/pi-paths.js'
import { CREATE_DERIVED_CALLERS, type BindingFieldKey } from '../../../infra/pi/session-binding-fields.js'
import { extractCallWindows } from '../../../__tests__/helpers/bracket-call-window.js'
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


describe('wiring-bundle', () => {
describe('binding-registry-hydrate', () => {
describe('create-derived-callers', () => {
  /** 本测试文件位于 <src>/services/session/__tests__/，上四级即扫描根 packages/runtime/src */
  const SRC_DIR = resolve(fileURLToPath(import.meta.url), '..', '..', '..', '..')

  /** 决策 1b 主流程排除集：create 定义处 + 生命周期直连处（posix 相对路径） */
  const SCAN_EXCLUDED_FILES = new Set([
    'services/session/session-service.ts',
    'services/session/session-lifecycle.ts',
  ])

  /**
   * 绑定字段名 → create options 实参形参名的别名表。
   *
   * launchPresetId 绑定字段经 session-lifecycle.create 的 options.presetId 形参传入
   *（见该文件 create 签名 docstring「Launch preset id」，内部落盘为 launchPresetId），
   * 文本断言需接受两种拼写；其余字段实参名与字段名一致，无需别名。
   */
  const FIELD_ALIASES: Partial<Record<BindingFieldKey, readonly string[]>> = {
    launchPresetId: ['presetId'],
  }

  /** 字段名 + 别名的全部可接受文本拼写（别名字符串天然不同于长名，无子串吞噬问题） */
  function acceptedNames(field: BindingFieldKey): readonly string[] {
    return [field, ...(FIELD_ALIASES[field] ?? [])]
  }

  /** 按 semantic 通道的禁传绑定字段（防顺手继承漂移；handoff 刻意全 none 的字段在此落地） */
  const FORBIDDEN_FIELDS_BY_SEMANTIC: Record<CreateDerivedCaller['semantic'], readonly BindingFieldKey[]> = {
    'user-facing': ['spawnSource', 'parentAgentSessionId'],
    // agent-managed（D8，2026-09 裁决）：projectId 已从禁传清单移除——该通道经服务端
    // 从父会话 summary 派生 projectId（不读 params.projectId，见 session-binding-fields.ts
    // 的登记注释与 session-manager-handler 单测的伪造参数断言）。
    // 本通道其余写入字段（spawnSource / parentAgentSessionId）不属本清单：它们由服务端
    // 从路由上下文注入、同样不读请求参数，属「允许透传的绑定字段」（登记 passedBindingFields
    // 承诺 + handler 的 params 信任边界检查），列入禁传会与本通道实际传参自相矛盾。
    // 「不得由请求参数携带」的精神由 handler 侧单测（伪造 spawnSource/parentAgentSessionId
    // 被忽略）与登记注释共同保全。
    'agent-managed': [],
    handoff: ['spawnSource', 'parentAgentSessionId', 'launchPresetId'],
  }

  type CreateDerivedCaller = (typeof CREATE_DERIVED_CALLERS)[number]

  const LEGAL_SEMANTICS: readonly CreateDerivedCaller['semantic'][] = ['user-facing', 'agent-managed', 'handoff']

  /** 递归收集 src 下全部 .ts 文件绝对路径（跳过 __tests__ 目录） */
  function listSourceFiles(dir: string): string[] {
    const out: string[] = []
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name !== '__tests__') out.push(...listSourceFiles(fullPath))
      } else if (entry.isFile() && entry.name.endsWith('.ts')) {
        out.push(fullPath)
      }
    }
    return out
  }

  /** 提取每处 sessionService.create( 调用窗（括号平衡 + 字符串感知语义在共享 helper，T11 收敛）。 */
  function extractSessionCreateWindows(content: string) {
    return extractCallWindows(content, /sessionService\.create\(/g)
  }

  describe('CREATE_DERIVED_CALLERS 入口清单检查（sidecar-binding-sync §3.3 决策 1b）', () => {
    it('静态扫描 sessionService.create( 命中文件集合与登记清单完全相等（双向：漏登记红 / 失效登记红）', () => {
      const hitFiles = new Set<string>()
      for (const absPath of listSourceFiles(SRC_DIR)) {
        const relPosix = relative(SRC_DIR, absPath).split(sep).join('/')
        if (SCAN_EXCLUDED_FILES.has(relPosix)) continue
        if (/sessionService\.create\(/.test(readFileSync(absPath, 'utf8'))) hitFiles.add(relPosix)
      }
      const registeredFiles = new Set(CREATE_DERIVED_CALLERS.map((caller) => caller.file))

      const unregistered = [...hitFiles].filter((f) => !registeredFiles.has(f)).sort()
      const stale = [...registeredFiles].filter((f) => !hitFiles.has(f)).sort()

      expect(unregistered, [
        '发现未登记的 sessionService.create 派生调用点：',
        ...unregistered.map((f) => `  - ${f}`),
        '新调用点的绑定字段传参必须受检查约束——请到 infra/pi/session-binding-fields.ts 的',
        'CREATE_DERIVED_CALLERS 登记该文件（file / semantic / passedBindingFields），见设计文档 §3.3 决策 1b 与 G2。',
      ].join('\n')).toEqual([])

      expect(stale, [
        '以下登记项对应的 sessionService.create 调用点已从源码消失（登记失效）：',
        ...stale.map((f) => `  - ${f}`),
        '请从 infra/pi/session-binding-fields.ts 的 CREATE_DERIVED_CALLERS 移除失效条目，保持清单即事实。',
      ].join('\n')).toEqual([])
    })

    it('每个登记项的 file 相对路径都指向实际存在的源码文件', () => {
      for (const caller of CREATE_DERIVED_CALLERS) {
        expect(existsSync(resolve(SRC_DIR, caller.file)), `登记项文件不存在：${caller.file}`).toBe(true)
      }
    })

    it('每个登记项的实际传参窗口包含其 passedBindingFields 全部字段（锚定传参承诺，防漏传）', () => {
      for (const caller of CREATE_DERIVED_CALLERS) {
        const content = readFileSync(resolve(SRC_DIR, caller.file), 'utf8')
        const windows = extractSessionCreateWindows(content)
        expect(windows.length, `${caller.file} 中提取到 0 处 sessionService.create 调用窗口，无法校验传参承诺`).toBeGreaterThan(0)

        for (const window of windows) {
          for (const field of caller.passedBindingFields) {
            const names = acceptedNames(field)
            expect(
              names.some((name) => window.text.includes(name)),
              `${caller.file}:${window.line} 的 create 调用登记承诺透传绑定字段 "${field}"，` +
              `但调用窗口内未出现任何可接受拼写（${names.join(' | ')}）——漏传承诺字段，违反决策 1b。\n` +
              `窗口文本：\n${window.text}`,
            ).toBe(true)
          }
        }
      }
    })

    it('各 semantic 通道的实际传参窗口不含禁传绑定字段（防顺手继承漂移）', () => {
      for (const caller of CREATE_DERIVED_CALLERS) {
        const content = readFileSync(resolve(SRC_DIR, caller.file), 'utf8')
        for (const window of extractSessionCreateWindows(content)) {
          for (const field of FORBIDDEN_FIELDS_BY_SEMANTIC[caller.semantic]) {
            const names = acceptedNames(field)
            expect(
              names.some((name) => window.text.includes(name)),
              `${caller.file}:${window.line}（${caller.semantic} 通道）的 create 调用出现了禁传绑定字段 "${field}"` +
              `（注册表矩阵该通道列为 none，防顺手继承漂移）——请删除该传参或修订通道语义。\n` +
              `窗口文本：\n${window.text}`,
            ).toBe(false)
          }
        }
      }
    })

    it('登记项 semantic 取值合法（user-facing | agent-managed | handoff）', () => {
      for (const caller of CREATE_DERIVED_CALLERS) {
        expect(
          LEGAL_SEMANTICS,
          `${caller.file} 的 semantic "${String(caller.semantic)}" 不合法，合法值：${LEGAL_SEMANTICS.join(' | ')}`,
        ).toContain(caller.semantic)
      }
    })
  })
})
})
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
describe('ImportService.listCandidates', () => {
  it('字段侧 / lastModified 降序 / total / dirs 聚合 / cwdExists / dirLabel', async () => {
    const root = join(fixturesRoot, 'cand-root')
    const sub = join(root, 'proj-alpha')
    mkdirSync(sub, { recursive: true })
    const existingCwd = join(fixturesRoot, 'cwd-alpha')
    mkdirSync(existingCwd, { recursive: true })
    writeSessionJsonl(join(sub, 'a1.jsonl'), 'cand-a1-000001', existingCwd, 'Alpha One')
    writeSessionJsonl(join(root, 'a2.jsonl'), 'cand-a2-000002', join(fixturesRoot, 'no-such-cwd'), 'Alpha Two')

    const svc = makeImportService()
    const reply = await svc.listCandidates({ rootDir: root })
    expect(reply.total).toBe(2)
    expect(reply.items).toHaveLength(2)
    // a2 后写 → lastModified 更新 → 降序在前
    expect(reply.items[0].sessionId).toBe('cand-a2-000002')

    const a1 = reply.items.find((i) => i.sessionId === 'cand-a1-000001')!
    expect(a1.name).toBe('Alpha One')
    expect(a1.cwd).toBe(existingCwd)
    expect(a1.sourcePath).toBe(join(sub, 'a1.jsonl'))
    expect(a1.dirLabel).toBe('proj-alpha')
    expect(a1.cwdExists).toBe(true)
    expect(a1.alreadyImported).toBe(false)
    expect(typeof a1.lastModified).toBe('number')
    expect(a1.size).toBeGreaterThan(0)

    const a2 = reply.items.find((i) => i.sessionId === 'cand-a2-000002')!
    expect(a2.dirLabel).toBe('')
    expect(a2.cwdExists).toBe(false)

    // dirs 只聚合一层子目录（顶层条目不入 dirs），计数为过滤前候选数
    expect(reply.dirs).toEqual([{ label: 'proj-alpha', count: 1 }])
  })

  it('query 匹配：name / 短 ID / dirLabel / sourcePath，全部 case-insensitive', async () => {
    const root = join(fixturesRoot, 'query-root')
    mkdirSync(join(root, 'ProjX'), { recursive: true })
    writeSessionJsonl(join(root, 'ProjX', 'f1.jsonl'), 'query-winter1', '/tmp/query-cwd', 'Winter Report')
    writeSessionJsonl(join(root, 'q2.jsonl'), 'query-other2', '/tmp/query-cwd', 'Summer Report')
    const svc = makeImportService()

    // name case-insensitive
    expect((await svc.listCandidates({ rootDir: root, query: 'WINTER' })).items.map((i) => i.sessionId))
      .toEqual(['query-winter1'])
    // uuid 前 6 位短 ID（query-other2 的 slice(0,6)）
    expect((await svc.listCandidates({ rootDir: root, query: 'query-o' })).items.map((i) => i.sessionId))
      .toEqual(['query-other2'])
    // dirLabel case-insensitive（只 ProjX 子目录下的条目命中）
    const byDir = await svc.listCandidates({ rootDir: root, query: 'projx' })
    expect(byDir.items).toHaveLength(1)
    expect(byDir.items[0].sessionId).toBe('query-winter1')
    // sourcePath
    expect((await svc.listCandidates({ rootDir: root, query: 'f1.jsonl' })).items).toHaveLength(1)
    // total 恒为过滤前总数
    expect((await svc.listCandidates({ rootDir: root, query: 'WINTER' })).total).toBe(2)
    // limit 截断
    expect((await svc.listCandidates({ rootDir: root, limit: 1 })).items).toHaveLength(1)
  })

  it('候选含 header 缺 id 的 jsonl 时 query 搜索不崩、结果不含该文件（宽松收录回归）', async () => {
    // 回归锚：修复前 external-scan 宽松收录缺 id header（ExternalSessionMeta.id===undefined），
    // matchesQuery 的 item.sessionId.slice(0, SHORT_ID_LENGTH) TypeError → 任意 query 下
    // listCandidates 整体崩溃（RPC 兜底 import_failed，搜索功能不可用）；无 query 打开
    // 列表不崩，故本用例必须带 query 触发崩溃路径
    const root = join(fixturesRoot, 'no-id-query-root')
    mkdirSync(root, { recursive: true })
    writeSessionJsonl(join(root, 'good.jsonl'), 'noidq-good-0001', '/tmp/noidq-cwd', 'GoodSession')
    writeFileSync(join(root, 'no-id.jsonl'), [
      JSON.stringify({ type: 'session', version: 1, cwd: '/tmp/noidq-cwd', timestamp: '2026-01-01T00:00:00.000Z' }),
      '',
    ].join('\n'))

    const svc = makeImportService()
    // 任意搜索词：不抛错（修复前在此 TypeError）。搜索词用长哨兵串而非短词——
    // [HISTORICAL 2026-09-15] 曾用 query 'xx'，CI 上 mkdtemp 随机后缀恰好为
    // 'bWC4Xx'（含大小写不敏感的 'xx'），sourcePath 子串匹配意外命中 good 会话
    // → 断言「结果为空」偶发红；短查询词会撞随机路径，哨兵串（含连字符 +
    // 4 连字符外字符）在 mkdtemp 字母表与 fixture 字段中不可能出现。
    const reply = await svc.listCandidates({ rootDir: root, query: 'zzzz-no-match' })
    expect(reply.items).toEqual([])
    // 无 query 的全集同样不含该文件（候选侧前置拒收，与导入侧 import_invalid_session 同清单）
    const full = await svc.listCandidates({ rootDir: root })
    expect(full.total).toBe(1)
    expect(full.items.some((i) => i.sourcePath.endsWith('no-id.jsonl'))).toBe(false)
    expect(full.items[0].sessionId).toBe('noidq-good-0001')
  })

  it('alreadyImported：导入后立即翻转（invalidateScanDirCache 生效）', async () => {
    const root = join(fixturesRoot, 'mark-root')
    mkdirSync(root, { recursive: true })
    const src = join(root, 'm1.jsonl')
    writeSessionJsonl(src, 'mark-id-000001', '/tmp/mark-cwd', 'MarkMe')
    const svc = makeImportService()

    const before = await svc.listCandidates({ rootDir: root })
    expect(before.items[0].alreadyImported).toBe(false)

    const imported = await svc.importSession({ sourcePath: src, projectId: 'proj-1' })
    expect(imported.sessionId).toBe('mark-id-000001')
    expect(imported.warning).toBeUndefined()
    // targetPath = getSessionsDir()/encodeCwd(resolve(cwd))/原文件名
    expect(imported.targetPath).toBe(join(getSessionsDir(), encodeCwd('/tmp/mark-cwd'), 'm1.jsonl'))
    expect(existsSync(imported.targetPath)).toBe(true)
    expect(existsSync(src)).toBe(true) // 复制语义：源文件不动（P-isolation 结构侧）

    const after = await svc.listCandidates({ rootDir: root })
    expect(after.items[0].alreadyImported).toBe(true)
  })

  it('rootDir 缺省 = pi 全局 sessions（getPiGlobalAgentDir 动态推导）', async () => {
    piGlobalDirState.dir = join(fixturesRoot, 'pi-global-agent')
    const defaultRoot = join(piGlobalDirState.dir, 'sessions')
    mkdirSync(defaultRoot, { recursive: true })
    writeSessionJsonl(join(defaultRoot, 'def.jsonl'), 'def-id-0000001', '/tmp/def-cwd', 'DefaultRoot')
    const svc = makeImportService()
    const reply = await svc.listCandidates({})
    expect(reply.items.some((i) => i.sessionId === 'def-id-0000001')).toBe(true)
    // 显式传其他 root 不被默认根内容污染（扫描按 rootDir 参数化）
    const other = join(fixturesRoot, 'other-root')
    mkdirSync(other, { recursive: true })
    expect((await svc.listCandidates({ rootDir: other })).items).toEqual([])
  })

  it('rootDir 存在但不可读 → import_dir_unreadable；不存在 → 空列表不抛错', async () => {
    const svc = makeImportService()
    // 不存在：scanExternalSessions 容错语义
    expect((await svc.listCandidates({ rootDir: join(fixturesRoot, 'no-such-root') })).items).toEqual([])

    if (typeof process.getuid === 'function' && process.getuid() === 0) {
      // root 下权限位失效，权限型用例无法构造（跳过，与 repo 内 chmod 类先例同口径）
      return
    }
    const unreadable = join(fixturesRoot, 'unreadable-root')
    mkdirSync(unreadable)
    writeSessionJsonl(join(unreadable, 'u.jsonl'), 'unreadable-id-1', '/tmp/ur-cwd', 'U')
    const { chmodSync } = await import('node:fs')
    try {
      // 目录置 0o000 后 readdir 必失败（EACCES）→ import_dir_unreadable
      chmodSync(unreadable, 0o000)
      await expect(catchCode_z2(() => svc.listCandidates({ rootDir: unreadable }))).resolves.toBe('import_dir_unreadable')
    } finally {
      chmodSync(unreadable, 0o755)
    }
  })
})
describe('ImportService.importSession', () => {
  it('幂等：同 id 二次导入 → import_already_imported；并发双击 → 一成一拒（全局互斥）', async () => {
    const root = join(fixturesRoot, 'idem-root')
    mkdirSync(root, { recursive: true })
    const src = join(root, 'idem.jsonl')
    writeSessionJsonl(src, 'idem-id-000001', '/tmp/idem-cwd', 'Idem')
    const svc = makeImportService()

    await svc.importSession({ sourcePath: src, projectId: 'proj-1' })
    await expect(catchCode_z2(() => svc.importSession({ sourcePath: src, projectId: 'proj-1' })))
      .resolves.toBe('import_already_imported')

    // 并发（双击连点）：互斥串行化，同一请求一成一拒，无 duplicate/覆盖
    const src2 = join(root, 'idem2.jsonl')
    writeSessionJsonl(src2, 'idem2-id-00002', '/tmp/idem-cwd', 'Idem2')
    const settled = await Promise.allSettled([
      svc.importSession({ sourcePath: src2, projectId: 'proj-1' }),
      svc.importSession({ sourcePath: src2, projectId: 'proj-1' }),
    ])
    expect(settled.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected'])
    const rejected = settled.find((r): r is PromiseRejectedResult => r.status === 'rejected')!
    expect((rejected.reason as ImportServiceError).code).toBe('import_already_imported')
  })

  it('同 target 异 id：第二跳 → import_target_conflict（并发型同样拒绝）', async () => {
    const root = join(fixturesRoot, 'conflict-root')
    const cwd = '/tmp/conflict-cwd'
    mkdirSync(root, { recursive: true })
    const s1 = join(root, 'same-name.jsonl')
    writeSessionJsonl(s1, 'conf-id-0000001', cwd, 'First')
    const svc = makeImportService()
    await svc.importSession({ sourcePath: s1, projectId: 'proj-1' })

    // 异 id、同 basename、同 cwd → 同 targetPath
    const sub = join(root, 'alt')
    mkdirSync(sub, { recursive: true })
    const s2 = join(sub, 'same-name.jsonl')
    writeSessionJsonl(s2, 'conf-id-0000002', cwd, 'Second')
    const targetPath = join(getSessionsDir(), encodeCwd(cwd), 'same-name.jsonl')

    // 顺序型：明确 target_conflict，先落者不被静默覆盖
    await expect(catchCode_z2(() => svc.importSession({ sourcePath: s2, projectId: 'proj-1' })))
      .resolves.toBe('import_target_conflict')
    expect(existsSync(targetPath)).toBe(true)

    // 并发型（r3 镜像漏斗）：两源异 id、同 basename、同 cwd → 同 targetPath 并发导入，
    // 全局互斥串行 + 第二跳 existsSync 双检 → 一成一拒（不再 rename-over 静默覆盖先落者）
    const concCwd = '/tmp/conflict-conc-cwd'
    const dirA = join(root, 'conc-a')
    const dirB = join(root, 'conc-b')
    mkdirSync(dirA, { recursive: true })
    mkdirSync(dirB, { recursive: true })
    writeSessionJsonl(join(dirA, 'conc.jsonl'), 'conf-id-0000003', concCwd, 'ConcA')
    writeSessionJsonl(join(dirB, 'conc.jsonl'), 'conf-id-0000004', concCwd, 'ConcB')
    const settled = await Promise.allSettled([
      svc.importSession({ sourcePath: join(dirA, 'conc.jsonl'), projectId: 'proj-1' }),
      svc.importSession({ sourcePath: join(dirB, 'conc.jsonl'), projectId: 'proj-1' }),
    ])
    expect(settled.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected'])
    const rejectedC = settled.find((r): r is PromiseRejectedResult => r.status === 'rejected')!
    expect((rejectedC.reason as ImportServiceError).code).toBe('import_target_conflict')
    // 先落者不被静默覆盖：正式名落地且内容仍是先落者（两源 id 不同，包含即证明）
    const fulfilledC = settled.find(
      (r): r is PromiseFulfilledResult<{ sessionId: string; targetPath: string }> => r.status === 'fulfilled',
    )!
    expect(fulfilledC.value.targetPath).toBe(join(getSessionsDir(), encodeCwd(concCwd), 'conc.jsonl'))
    expect(readFileSync(fulfilledC.value.targetPath, 'utf-8')).toContain(fulfilledC.value.sessionId)
  })

  it('write 相位环境故障（非领域错误）：import_copy_failed 重包装 + 无残留 + 正式名未落地 + 互斥链异常安全第二跳成功', async () => {
    // 故障注入走 stub source 的 write 闭包（failFirst 单次翻转）而非文件级 fs mock——
    // 见文件头「禁止文件级 vi.mock('node:fs/promises')」注。真实 copyFile 链路已由
    // 其余导入用例全量覆盖，本用例锁编排层对 write 相位环境故障的语义：catch 重包装
    // import_copy_failed（磁盘满等非领域错误）+ tmp 主动清理 + 互斥链可复用。
    const cwd = '/tmp/copyfail-cwd'
    let failFirst = true
    const stub: SessionImportSource = {
      kind: 'pi',
      listCandidates: async () => ({ total: 0, items: [], dirs: [] }),
      prepareImport: async () => ({
        header: { id: 'copyfail-id-0001', timestamp: '2026-01-01T00:00:00.000Z', cwd },
        fileName: 'cf.jsonl',
        write: async (tmpPath) => {
          if (failFirst) {
            failFirst = false
            throw new Error('simulated write failure (disk full)')
          }
          writeFileSync(tmpPath, `${JSON.stringify({ type: 'session', version: 1, id: 'copyfail-id-0001', cwd, timestamp: '2026-01-01T00:00:00.000Z' })}\n`)
        },
        degradations: [],
      }),
    }
    const svc = makeImportService(new Map<ImportSourceKind, SessionImportSource>([['pi', stub]]))

    await expect(catchCode_z2(() => svc.importSession({ sourcePath: '/stub/source-not-read-by-stub', projectId: 'proj-1' })))
      .resolves.toBe('import_copy_failed')

    // 无残留：目标目录无 .tmp-import- 临时名，正式名从未落地（重试不被去重拦截，D1 原子性）
    const targetDir = join(getSessionsDir(), encodeCwd(cwd))
    const residue = existsSync(targetDir) ? readdirSync(targetDir).filter((n) => n.includes('.tmp-import-')) : []
    expect(residue).toEqual([])
    expect(existsSync(join(targetDir, 'cf.jsonl'))).toBe(false)

    // 第二跳：互斥链未被前序失败污染（r4-S1 异常安全）
    const second = await svc.importSession({ sourcePath: '/stub/source-not-read-by-stub', projectId: 'proj-1' })
    expect(second.sessionId).toBe('copyfail-id-0001')
    expect(existsSync(second.targetPath)).toBe(true)
  })

  it('marker 文件名拒绝：.tmp-import- / .tmp-migrate- → import_marker_filename，不落盘', async () => {
    const root = join(fixturesRoot, 'marker-root')
    mkdirSync(root, { recursive: true })
    const cwd = '/tmp/marker-cwd'
    const svc = makeImportService()
    const cases = [
      ['x.jsonl.tmp-import-111.jsonl', 'marker-id-00001'],
      ['y.jsonl.tmp-migrate-222.jsonl', 'marker-id-00002'],
    ] as const
    for (const [file, id] of cases) {
      const src = join(root, file)
      writeSessionJsonl(src, id, cwd, 'Marker')
      await expect(catchCode_z2(() => svc.importSession({ sourcePath: src, projectId: 'proj-1' })))
        .resolves.toBe('import_marker_filename')
      expect(existsSync(join(getSessionsDir(), encodeCwd(cwd), file))).toBe(false)
    }
  })

  it('projectId 空串/不存在 → import_project_invalid，未落盘', async () => {
    const root = join(fixturesRoot, 'proj-root')
    mkdirSync(root, { recursive: true })
    const src = join(root, 'p.jsonl')
    writeSessionJsonl(src, 'proj-id-0000001', '/tmp/proj-check-cwd', 'P')
    const svc = makeImportService()
    for (const projectId of ['', 'proj-no-such']) {
      await expect(catchCode_z2(() => svc.importSession({ sourcePath: src, projectId })))
        .resolves.toBe('import_project_invalid')
    }
    expect(existsSync(join(getSessionsDir(), encodeCwd('/tmp/proj-check-cwd'), 'p.jsonl'))).toBe(false)
  })

  it('sidecar readback 不符 → 成功 + warning sidecar_failed（文件不回滚）', async () => {
    const root = join(fixturesRoot, 'sidecar-root')
    const cwd = '/tmp/sidecar-cwd'
    mkdirSync(root, { recursive: true })
    const src = join(root, 'sc.jsonl')
    writeSessionJsonl(src, 'sidecar-id-00001', cwd, 'Sidecar')
    const targetPath = join(getSessionsDir(), encodeCwd(cwd), 'sc.jsonl')
    // 预置 sidecar 路径为目录：persistBindingSidecar 原子写吞错（best-effort），
    // readProjectBinding 读失败返回 undefined → readback 不符 → warning 通道
    mkdirSync(join(getSessionsDir(), encodeCwd(cwd)), { recursive: true })
    mkdirSync(`${targetPath}.project.json`)
    const svc = makeImportService()

    const reply = await svc.importSession({ sourcePath: src, projectId: 'proj-1' })
    expect(reply.warning).toBe('sidecar_failed')
    expect(reply.sessionId).toBe('sidecar-id-00001')
    expect(reply.targetPath).toBe(targetPath)
    expect(existsSync(targetPath)).toBe(true) // 文件已落地不回滚（r2-S2）
  })

  it('源文件不存在 → import_source_missing；首行非 header / 缺 cwd → import_invalid_session', async () => {
    const root = join(fixturesRoot, 'invalid-root')
    mkdirSync(root, { recursive: true })
    const svc = makeImportService()

    await expect(catchCode_z2(() => svc.importSession({ sourcePath: join(root, 'no-such.jsonl'), projectId: 'proj-1' })))
      .resolves.toBe('import_source_missing')

    writeFileSync(join(root, 'bad.jsonl'), 'not a header line\n')
    await expect(catchCode_z2(() => svc.importSession({ sourcePath: join(root, 'bad.jsonl'), projectId: 'proj-1' })))
      .resolves.toBe('import_invalid_session')

    // D1 字段清单：type==='session' 但 cwd 缺失 → 不容忍（encodeCwd(undefined) 会 TypeError）
    writeFileSync(join(root, 'no-cwd.jsonl'), `${JSON.stringify({ type: 'session', version: 1, id: 'invalid-id-0001', timestamp: '2026-01-01T00:00:00.000Z' })}\n`)
    await expect(catchCode_z2(() => svc.importSession({ sourcePath: join(root, 'no-cwd.jsonl'), projectId: 'proj-1' })))
      .resolves.toBe('import_invalid_session')

    // 首行为字面量 null（r5-MF1）：parse 产物非 object 须被运行时检查拦下转
    // import_invalid_session，不得逃逸原始 TypeError 被 handler 兜底成 import_failed
    writeFileSync(join(root, 'null-first.jsonl'), 'null\n')
    await expect(catchCode_z2(() => svc.importSession({ sourcePath: join(root, 'null-first.jsonl'), projectId: 'proj-1' })))
      .resolves.toBe('import_invalid_session')
  })

  it('readFirstLineAsync 跨块多字节解码（r1-S2）：CJK cwd 跨 4KB 块边界无损，targetPath 按真实 cwd 构造', async () => {
    const root = join(fixturesRoot, 'cjk-import-root')
    mkdirSync(root, { recursive: true })
    // 构造首行 > 4KB 且首 CJK 字符（3 字节）恰跨 4096 边界：逐块 toString 会拆出 U+FFFD。
    // padding 放在 cwd 之外的旁路 JSON 字段——若塞进 cwd，encodeCwd 目标目录名会超
    // macOS NAME_MAX(255) 抛 ENAMETOOLONG，注入点跑不到断言。
    const CHUNK = 4096
    const head = '{"type":"session","version":1,"id":"cjk-import-0001","pad":"'
    const mid = '","cwd":"/tmp/'
    const cjk = '极长的中文路径目录名用于跨块解码回归'
    const tail = '","timestamp":"2026-01-01T00:00:00.000Z"}'
    // ASCII 前缀字节长 = 字符长；padLen 使 CJK 首字符起于字节 4095、跨 4096 边界
    const padLen = CHUNK - 1 - head.length - mid.length
    const cwd = '/tmp/' + cjk
    const firstLine = head + 'a'.repeat(padLen) + mid + cjk + tail
    expect(firstLine.length).toBeGreaterThan(CHUNK) // 前提：首行跨块
    const src = join(root, 'cjk.jsonl')
    writeFileSync(src, firstLine + '\n')

    const svc = makeImportService()
    const reply = await svc.importSession({ sourcePath: src, projectId: 'proj-1' })
    expect(reply.sessionId).toBe('cjk-import-0001')
    expect(reply.warning).toBeUndefined()
    // cwd 解码无损 → targetPath 按真实（无 U+FFFD）cwd 构造
    expect(reply.targetPath).toBe(join(getSessionsDir(), encodeCwd(cwd), 'cjk.jsonl'))
  })
})
})
})
