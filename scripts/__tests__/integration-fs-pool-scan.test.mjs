/**
 * integration-fs-pool-scan.mjs 单测：fs 池闭包判据语义（dev-0.13.8 测试耗时防劣化设计
 * §4 第 5 步）。锁定六类判定：本体命中入池 / 一阶 import 命中入池 / 二阶不扩 / alias 命中
 * 入池 / 疑似本地 import 解析失败退化为只查本体 + WARN / 外部裸包名静默不入池。
 * 真实仓库全量扫描由生成器与检查器本体承载（两者共用本模块，口径同源），此处用 tmp
 * fixture 仓库锁定纯判定语义，不碰真实登记表。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { scanFsPool, judgeTestFile } from '../integration-fs-pool-scan.mjs'

const PKG = 'packages/demo'

/** 在 dir 下按 {rel: content} 建文件树（rel 相对 dir）。 */
function writeTree(dir, tree) {
  for (const [rel, content] of Object.entries(tree)) {
    const abs = join(dir, rel)
    mkdirSync(join(abs, '..'), { recursive: true })
    writeFileSync(abs, content)
  }
}

let fixtureRoot
let snapshot

beforeAll(() => {
  fixtureRoot = mkdtempSync(join(tmpdir(), 'fs-pool-scan-fixture-'))
  const pkgRoot = join(fixtureRoot, PKG)
  writeTree(fixtureRoot, {
    // 包发现依赖 package.json；alias 表来自包根 vitest.config.ts 的文本解析（不执行）
    [`${PKG}/package.json`]: JSON.stringify({ name: 'demo' }),
    [`${PKG}/vitest.config.ts`]: [
      "import { resolve } from 'node:path'",
      'export default {',
      '  test: {',
      '    alias: {',
      "      '@h': resolve(__dirname, 'helpers'),",
      '    },',
      '  },',
      '}',
    ].join('\n'),
    // 一阶 helper：本体含 mkdtemp
    [`${PKG}/helpers/mkd-helper.ts`]: "import { mkdtempSync } from 'node:fs'\nexport const makeTemp = () => mkdtempSync('x-')\n",
    // 一阶 helper：无 mkdtemp
    [`${PKG}/helpers/plain.ts`]: "export const one = 1\n",
    // 二阶链：hop1 无 mkdtemp，它 import 的 hop2 有——判据只查一阶，经 hop1 的测试不入池
    [`${PKG}/helpers/hop1.ts`]: "export { makeTemp } from './hop2'\n",
    [`${PKG}/helpers/hop2.ts`]: "import { mkdtempSync } from 'node:fs'\nexport const makeTemp = () => mkdtempSync('y-')\n",
    // 场景①：本体命中
    [`${PKG}/src/__tests__/self.test.ts`]: "import { mkdtempSync } from 'node:fs'\nconst dir = mkdtempSync('s-')\n",
    // 场景②：本体无命中，一阶 import 命中（相对路径）
    [`${PKG}/src/__tests__/via-helper.test.ts`]: "import { makeTemp } from '../../helpers/mkd-helper'\n",
    // 场景③：二阶不扩（test → hop1 → hop2，hop1 本体无 mkdtemp）
    [`${PKG}/src/__tests__/second-hop.test.ts`]: "import { makeTemp } from '../../helpers/hop1'\n",
    // 场景④：alias 命中
    [`${PKG}/src/__tests__/alias-hit.test.ts`]: "import { makeTemp } from '@h/mkd-helper'\n",
    // 场景⑤：alias 命中但目标不存在 → 解析失败，退化只查本体，不入池 + WARN
    [`${PKG}/src/__tests__/alias-missing.test.ts`]: "import { gone } from '@h/gone'\n",
    // 场景⑥：相对路径目标不存在 → 同上
    [`${PKG}/src/__tests__/rel-missing.test.ts`]: "import { gone } from '../../helpers/gone'\n",
    // 场景⑦：外部裸包名（无 alias 命中）→ 静默忽略，无 WARN
    [`${PKG}/src/__tests__/external.test.ts`]: "import { describe } from 'vitest'\nimport { readFileSync } from 'node:fs'\n",
    // 场景⑧：一阶命中无 mkdtemp helper → 不入池
    [`${PKG}/src/__tests__/plain-import.test.ts`]: "import { one } from '../../helpers/plain'\n",
  })
  snapshot = scanFsPool(fixtureRoot)
})

afterAll(() => {
  // maxRetries 防 teardown 递归删除与在途异步写竞争的 ENOTEMPTY 满载 flake（教训 d9ad39cb8）
  rmSync(fixtureRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

const pooledEntries = () => snapshot.packages[PKG] ?? []
const pooledRel = (rel) => pooledEntries().find((f) => f.rel === rel)

describe('scanFsPool：闭包判据（fixture 仓库）', () => {
  it('包发现：含 package.json 的 WORKSPACE_ROOTS 一级目录才被扫描', () => {
    expect(Object.keys(snapshot.packages)).toEqual([PKG])
    expect(snapshot.packageCount).toBe(1)
  })

  it('场景① 测试文件本体含 mkdtemp → 直接入池（hit: self）', () => {
    expect(pooledRel('src/__tests__/self.test.ts')).toMatchObject({ hit: 'self', via: [] })
  })

  it('场景② 本体无 mkdtemp 但一阶 import 的 helper 含 → 入池（hit: import，via 记被引文件）', () => {
    expect(pooledRel('src/__tests__/via-helper.test.ts')).toMatchObject({
      hit: 'import',
      via: ['helpers/mkd-helper.ts'],
    })
  })

  it('场景③ 二阶不扩：import 无 mkdtemp 的 hop1（其一阶 import 才含）→ 不入池', () => {
    expect(pooledRel('src/__tests__/second-hop.test.ts')).toBeUndefined()
  })

  it('场景④ 一阶 import 经 alias 解析命中 → 入池', () => {
    expect(pooledRel('src/__tests__/alias-hit.test.ts')).toMatchObject({
      hit: 'import',
      via: ['helpers/mkd-helper.ts'],
    })
  })

  it('场景⑤⑥ 疑似本地 import 解析失败（alias / 相对路径目标不存在）→ 退化只查本体不入池，且出 WARN', () => {
    expect(pooledRel('src/__tests__/alias-missing.test.ts')).toBeUndefined()
    expect(pooledRel('src/__tests__/rel-missing.test.ts')).toBeUndefined()
    expect(snapshot.warnings.some((w) => w.includes(`[${PKG}]`) && w.includes("'@h/gone'"))).toBe(true)
    expect(snapshot.warnings.some((w) => w.includes(`[${PKG}]`) && w.includes("'../../helpers/gone'"))).toBe(true)
  })

  it('场景⑦ 外部裸包名 / node: 内置（无 alias 命中）→ 静默忽略，不入池无 WARN', () => {
    expect(pooledRel('src/__tests__/external.test.ts')).toBeUndefined()
    expect(snapshot.warnings.some((w) => w.includes('external.test.ts'))).toBe(false)
  })

  it('场景⑧ 一阶 import 无 mkdtemp helper → 不入池无 WARN', () => {
    expect(pooledRel('src/__tests__/plain-import.test.ts')).toBeUndefined()
    expect(snapshot.warnings.some((w) => w.includes('plain-import.test.ts'))).toBe(false)
  })

  it('登记表同构：totalFiles 与 packages 计数一致，rel 已排序', () => {
    expect(snapshot.totalFiles).toBe(pooledEntries().length)
    const rels = pooledEntries().map((f) => f.rel)
    expect(rels).toEqual([...rels].sort())
  })
})

describe('judgeTestFile：判据最小单元（不经包发现，直接构造 ctx）', () => {
  it('MARKER 口径 = mkdtemp / mkdtempSync 调用形态', () => {
    const ctx = { repoRoot: fixtureRoot, aliasEntries: [], readText: (abs) => abs, relOf: (abs) => abs, warn: () => {} }
    expect(judgeTestFile("const d = mkdtempSync('t-')", ctx).pooled).toBe(true)
    expect(judgeTestFile("const d = mkdtemp('t-')", ctx).pooled).toBe(true)
    expect(judgeTestFile('mkdtempSync was mocked here', ctx).pooled).toBe(false)
  })

  it('文件不可读 → 按无命中处理且出 WARN（不抛错）', () => {
    const warnings = []
    const ctx = {
      repoRoot: fixtureRoot,
      aliasEntries: [],
      readText: () => null,
      relOf: (abs) => abs,
      warn: (m) => warnings.push(m),
    }
    expect(judgeTestFile('/whatever/test.test.ts', ctx)).toEqual({ pooled: false, hit: null, via: [] })
    expect(warnings.length).toBe(1)
  })
})
