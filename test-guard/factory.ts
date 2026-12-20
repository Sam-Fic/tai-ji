/**
 * 全仓 vitest 防线工厂（taijiTestConfig）——所有 vitest.config.ts 的唯一防线入口。
 *
 * [2026-09-16 prod 数据目录删除事故] 防线从「runtime 包私有」升级为「仓库级强制」：
 * 此前 global-setup（TAIJI_AGENT_DATA_DIR 固定为 tmp + 白名单 fail-fast）与 fs-guard
 * （破坏性 fs 白名单切面）只挂在 packages/runtime 的 vitest 配置里，从其他 cwd 误跑
 * workspace 全仓 vitest 时（如 Gate A 从 packages/shared cwd 触发 workspace-wide mis-run）
 * runtime 配置不加载，双防线整段失效——runtime 测试组按默认推导把数据目录解析到真实
 * ~/.taiji，测试间「清理数据目录」的常规逻辑删光了用户正式版数据。
 *
 * 机制：本仓库各包 vitest.config.ts 一律经本工厂包装（defineConfig 的直接替换），
 * 工厂无条件注入 globalSetup + fs-guard setupFiles（绝对路径，不受各包 root 差异影响）
 * 与 junit 报告默认值（见 DEFAULTS），并保留用户既有配置（include/alias/projects 等
 * 原样 merge，globalSetup/setupFiles 用户项按数组追加不覆盖，其余同名字段用户全权覆盖）。
 * 「漏挂」由 scripts/check-vitest-guard.mjs 机器检查拦截（pre-commit 按路径触发 +
 * ci.yml invariants），禁止手写 defineConfig 绕过。
 *
 * 合并语义：
 * - globalSetup：防线排最前（env 固定必须早于任何测试进程派生），用户项追后在后。
 * - setupFiles：fs-guard 排最前（先注册 vi.mock 全局切面），用户 setup（如 env 净化）追后。
 * - 其余字段：先铺 DEFAULTS、再 merge 用户配置——用户同名键（含 reporters/outputFile）
 *   全权覆盖，工厂只增不改。
 *
 * DEFAULTS（AGENTS.md 测试章 MANDATORY）：每次运行自动落盘用例级耗时报告——junit 的
 * testcase/@time 即单个用例耗时（秒），纯 XML 无 ANSI，grep/sort 可直接分析；default
 * 保留终端输出。此前靠 44 份 config 逐字手抄落地，现由本工厂单点注入（CLI 显式传
 * --reporter 时仍会覆盖本默认值，临时诊断用法不受影响）。
 * `include` **不做**默认：vitest 自带默认 glob 比 `src/__tests__/**` 宽，给默认会静默
 * 缩小未声明 include 的包的扫描范围，各包必须显式声明自己的收集范围。
 */
import { join, resolve } from 'node:path'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { defineConfig, defaultExclude, type ViteUserConfig } from 'vitest/config'

import { INTEGRATION_TESTS_ENABLED } from './integration-gate.ts'

const GUARD_DIR = fileURLToPath(new URL('.', import.meta.url))
export const GLOBAL_SETUP_PATH = join(GUARD_DIR, 'global-setup.ts')
export const FS_GUARD_PATH = join(GUARD_DIR, 'fs-guard.ts')
export const ENV_PURITY_PATH = join(GUARD_DIR, 'env-purity.ts')

/** junit 报告默认值（AGENTS.md MANDATORY）——各包不再手抄，用户同名字段可整体覆盖。
 *  注意：`include` 有意不做默认（会静默缩小未声明包的扫描范围，见文件头）。 */
const DEFAULTS = {
  reporters: ['default', 'junit'],
  outputFile: { junit: './test-results/vitest-junit.xml' },
  // worker 上限（2026-12-19 用户裁决「正面压缩，不调预算」）：非 runner 直拉路径（IDE /
  // 根级 vitest）默认 worker = 全核数，fork 固定引导与重度负载下的 sys 膨胀面大（runner
  // 实测 load ≈ 84 时树 CPU 603 → 720s 超 707s 预算）。上限 3：多 fork 面砍到 1/3；
  // runner 路径由 run-unit-tests.mjs 的 CLI cap（车道 = 核数 × 每车道 1 worker）承担
  // 同等压缩，CLI cap 优先于本默认。全仓实测见 runner 验收输出（quiet ≈ 583s）。
  // 用户同名键仍可覆盖。
  maxWorkers: 3,
}

/**
 * 真文件系统协作测试池（2026-12-03 用户裁决：单测只留 mock 型）。
 *
 * 登记表 = test-guard/integration-fs-pool.json（生成器 scripts/gen-integration-fs-pool.mjs，
 * 判据 mkdtemp；漂移检查 scripts/check-integration-fs-pool.mjs）。门控关闭时把这些文件
 * 注入所有 config（根级与每个 project 片段）的 exclude——默认单测不收集、不付装载成本；
 * 门控开启（TAIJI_TEST_INTEGRATION=1，CI 与本地手动）时不注入，文件照常收集真跑。
 * exclude 用仓库根绝对路径全量注入（各包 include 本就不会匹配他包路径，多注入无害），
 * 换取工厂无需感知「当前 config 属于哪个包」。注入时显式铺 defaultExclude，防止覆盖
 * vitest 自带的 node_modules 等默认排除。
 */
const FS_POOL_EXCLUDE: string[] = (() => {
  if (INTEGRATION_TESTS_ENABLED) return []
  try {
    const doc = JSON.parse(readFileSync(join(GUARD_DIR, 'integration-fs-pool.json'), 'utf8'))
    const repoRoot = resolve(GUARD_DIR, '..')
    return Object.entries(doc.packages ?? {})
      .flatMap(([pkgDir, files]) => (files as string[]).map((rel) => join(repoRoot, pkgDir, rel)))
  } catch {
    // 登记表缺失时不得静默改变收集行为：退化为不注入（等同门控开启）。
    return []
  }
})()

function withFsPoolExclude(userExclude: unknown): string[] | undefined {
  if (FS_POOL_EXCLUDE.length === 0) return undefined
  return [...defaultExclude, ...FS_POOL_EXCLUDE, ...((userExclude as string[] | undefined) ?? [])]
}

/** projects 数组内单个 project 的 `test` 片段最小形状（其余字段原样透传）。 */
type ProjectTestFragment = { setupFiles?: string[] } & Record<string, unknown>

/**
 * fs-pool 门控排除的 project 级注入片段（展开进 project 的 `test` 字面量）。
 *
 * vitest projects 语义下 project 的 exclude **不**继承根级（与 setupFiles 不继承同源，
 * inline project 只接收自己的 `test` 片段）——不经 guardProjectSetup 挂载的 project
 * 必须在自身片段显式并入，否则门控关闭时真 fs 池文件照常收集（2026-12-04
 * apps/electron main legacy/live 漏洞：33 个池内文件默认档真跑）。供**有意不挂
 * fs-guard** 的 project 专用（豁免登记见 scripts/check-vitest-guard.mjs
 * PROJECT_GUARD_EXEMPT）：只并入池排除，不挂 setupFiles；需要 fs-guard 切面的
 * project 仍走 guardProjectSetup（其内部同用本注入，exclude 单一装载点）。
 *
 * ```ts
 * projects: [{ test: { name: 'legacy', include: [...], ...fsPoolExclude() } }]
 * ```
 */
export function fsPoolExclude(userExclude?: string[]): { exclude?: string[] } {
  const exclude = withFsPoolExclude(userExclude)
  return exclude ? { exclude } : {}
}

/**
 * project 级防线挂载助手。
 *
 * vitest projects 语义下 project 内 setupFiles **不**继承 root 级（实测 setup 0ms 不
 * 执行，见 packages/runtime/vitest.config.ts 文件头），故每个需要 fs-guard 切面的
 * project 都必须在自身的 `test` 片段里显式挂载。本助手把 FS_GUARD_PATH 前置合并进
 * 调用方声明的片段，消除逐 project 手抄字面量：
 *
 * ```ts
 * projects: [{ test: guardProjectSetup({ name: 'main', include: ['test/**'] }) }]
 * ```
 *
 * 覆盖完整性由 scripts/check-vitest-guard.mjs 第 5 条机器校验（凡声明 projects 的
 * config，逐一校验 project 条目是否经本助手或显式 FS_GUARD_PATH 覆盖；有意不挂的
 * project 须在该检查内登记豁免）。
 */
export function guardProjectSetup<T extends ProjectTestFragment>(test: T): T & { setupFiles: string[]; exclude?: string[] } {
  return {
    ...test,
    setupFiles: [FS_GUARD_PATH, ENV_PURITY_PATH, ...(test.setupFiles ?? [])],
    // test.exclude 经 Record<string, unknown> 交叉解析为 unknown——resources/plugins
    // 的 tsc（strict 全开，CI TypeCheck-builtin-plugins 步）拦直传；Array.isArray 收窄
    ...fsPoolExclude(Array.isArray(test.exclude) ? test.exclude : undefined),
  }
}

export function taijiTestConfig(config: ViteUserConfig = {}): ViteUserConfig {
  const userTest = (config.test ?? {}) as ViteUserConfig['test'] & {
    globalSetup?: string[]
    setupFiles?: string[]
    exclude?: string[]
  }
  const rootExclude = withFsPoolExclude(userTest.exclude)
  return defineConfig({
    ...config,
    test: {
      ...DEFAULTS,
      ...userTest,
      globalSetup: [GLOBAL_SETUP_PATH, ...(userTest.globalSetup ?? [])],
      // env 纯净度防线夹在 fs-guard 与用户 setup 之间：宿主链路泄漏类 env（PI_SUBAGENT_*
      // 身份贯穿族）在用户 setup/用例可见前剥除——语义基线「测试进程 = 根进程」。与
      // globalSetup 不同，setupFiles 在每个 worker 测试进程内运行，净化确定性生效。
      setupFiles: [FS_GUARD_PATH, ENV_PURITY_PATH, ...(userTest.setupFiles ?? [])],
      ...(rootExclude ? { exclude: rootExclude } : {}),
    } as ViteUserConfig['test'],
  })
}
