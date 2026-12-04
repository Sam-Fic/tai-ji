// use-session-scoped-state-census.test.ts —— C-1 census 扫描机制用例（真文件系统形态）。
// mkdtemp tmpdir fixture 树按「单测只留 mock 型」裁决独立成文件，入集成 fs 池
// （默认档不收集，TAIJI_TEST_INTEGRATION=1 真跑；池判据 = mkdtemp 闭包，登记表机器推导）。
// mock 型本体（use-session-scoped-state.test.ts，92 用例）与本文件零共享状态。
// 共同被测业务模块：`src/foundation/use-session-scoped-state.ts`（本文件只锁扫描机制本身）。

import { describe, it, expect } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// @ts-expect-error —— 无类型 .mjs 检查脚本（Node 直跑形态），core 不为测试引入 allowJs；类型边界见下方别名
import { collectCallSites, compareCensusToSnapshot, CENSUS_SNAPSHOT } from '../../../../../../scripts/check-session-scoped-state-census.mjs'

/** census 脚本（无类型 .mjs）的类型边界：扫描根相对路径 → 非测试调用点次数 */
type CensusCallSites = Record<string, number>
const collectCensusCallSites = collectCallSites as (rootDir?: string) => CensusCallSites
const censusDiffToSnapshot = compareCensusToSnapshot as (actual: CensusCallSites) => string[] | null
const censusSnapshot = CENSUS_SNAPSHOT as CensusCallSites

describe("use-session-scoped-state [src/foundation]", () => {
  describe('C-1 census 扫描机制（fixture 级）', () => {
    // 全仓「census ≡ 快照」护栏由 pre-commit 承载（.githooks/install-hooks.sh 的
    // E2E-CENSUS-01 段：staged 任意 .ts/.tsx/.vue 或脚本自身即触发
    // node scripts/check-session-scoped-state-census.mjs，与本处 import 消费同一实现
    // 同一快照，零双口径）——staged glob 与扫描范围同构，新增调用点的提交必经该门。
    // 单测层不递归全仓（秒级重负载，判据 e），只在 tmpdir fixture 树上锁扫描机制本身：
    // 剪枝（node_modules/点前缀目录）、排除（测试后缀/__tests__/工厂定义行/非 ts 扩展）、
    // 计数（裸括号/泛型双形态 + 同行多调用）与对账 diff 输出三态。
    it('collectCallSites：fixture 树计数与剪枝/排除口径逐条命中', () => {
      const root = mkdtempSync(join(tmpdir(), 'census-fixture-'))
      try {
        mkdirSync(join(root, 'sub', '__tests__'), { recursive: true })
        mkdirSync(join(root, 'node_modules', 'pkg'), { recursive: true })
        mkdirSync(join(root, '.hidden'), { recursive: true })
        // 命中：裸括号形态 + 泛型形态 + 同行双调用（g 变体计数，防 lastIndex 翻转）
        writeFileSync(join(root, 'alpha.ts'), [
          'const a = useSessionScopedState(sidRef, init)',
          'const b = useSessionScopedState<{ v: number }>(sidRef, init)',
          'const c = useSessionScopedState(x, i); const d = useSessionScopedState(y, i)',
          'export {}',
        ].join('\n'))
        // 不命中：import 引用（锁模式要求 [<(] 尾随）
        writeFileSync(join(root, 'importer.ts'), "import { useSessionScopedState } from './x'\nexport {}\n")
        // 排除：工厂定义行（命中模式但非调用点）
        writeFileSync(
          join(root, 'definition.ts'),
          'export function useSessionScopedState<T>(sid: unknown, init: () => T) {\n  return null as never\n}\n',
        )
        // .vue / .tsx 计入
        writeFileSync(join(root, 'component.vue'), '<script setup lang="ts">\nconst s = useSessionScopedState(sid, init)\n</script>\n')
        writeFileSync(join(root, 'sub', 'beta.tsx'), 'const s = useSessionScopedState(sid, init)\n')
        // 剪枝/排除：测试后缀 / __tests__ 目录 / node_modules / 点前缀目录 / 非 ts 扩展
        writeFileSync(join(root, 'skip.test.ts'), 'const s = useSessionScopedState(sid, init)\n')
        writeFileSync(join(root, 'sub', '__tests__', 'nested.ts'), 'const s = useSessionScopedState(sid, init)\n')
        writeFileSync(join(root, 'node_modules', 'pkg', 'x.ts'), 'const s = useSessionScopedState(sid, init)\n')
        writeFileSync(join(root, '.hidden', 'x.ts'), 'const s = useSessionScopedState(sid, init)\n')
        writeFileSync(join(root, 'notes.md'), 'const s = useSessionScopedState(sid, init)\n')

        expect(collectCensusCallSites(root)).toEqual({
          'alpha.ts': 4,
          'component.vue': 1,
          [join('sub', 'beta.tsx')]: 1,
        })
      } finally {
        rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
      }
    })

    it('compareCensusToSnapshot：一致 null / 新增 / 消失 / 计数变化四态', () => {
      // 基线从真实快照派生（快照单一源，不硬编码文件清单）
      const baseline = { ...censusSnapshot }
      expect(censusDiffToSnapshot(baseline)).toBeNull()

      const added = censusDiffToSnapshot({ ...baseline, 'ghost/new-callsite.ts': 1 })
      expect(added).toHaveLength(1)
      expect(added![0]).toContain('+ 新增调用点: ghost/new-callsite.ts')

      const sampleKey = Object.keys(baseline)[0] as string
      const { [sampleKey]: _omitted, ...withoutSample } = baseline
      const removed = censusDiffToSnapshot(withoutSample)
      expect(removed).toHaveLength(1)
      expect(removed![0]).toContain(`- 消失调用点: ${sampleKey}`)

      const changed = censusDiffToSnapshot({ ...baseline, [sampleKey]: baseline[sampleKey]! + 1 })
      expect(changed).toHaveLength(1)
      expect(changed![0]).toContain(`~ 计数变化: ${sampleKey}`)
    })
  })
});
