/**
 * TEST_FILE_RE 单源 ↔ install-hooks.sh shell 镜像机器对账单测（branch-review dmg-r2-5）。
 *
 * install-hooks.sh 内有 7 处 TEST_FILE_RE 的 shell（grep -E）等价镜像，此前逐字手抄、
 * 零对账——单源演进时 shell 镜像静默劈叉（新测试后缀被当生产码误触发 15–30s bundle
 * 验证，或反向漏触发）。本对账把劈叉变红灯：
 *   ① 7 处镜像（含 __tests__/ 目录判据的联合形态）与 TEST_FILE_RE.source 逐字一致
 *   ② 除镜像与显式登记的独立口径外，install-hooks.sh 不得出现 TEST_FILE_RE 的近似变体
 *   ③ TEST_FILE_RE 自身覆盖语义锁定（.test/.spec × ts/tsx/js/jsx/mjs/cjs/mts/cts）
 *
 * 新增或移除镜像处时①红：确认改动意图后同步更新 MIRROR_COUNT 与本头注释登记。
 * 触发面：pre-commit 命中 scripts/test-file-patterns.mjs / .githooks/install-hooks.sh
 * （install-hooks.sh 挂载段）+ CI scripts-guards 族（scripts/test-suites.mjs 登记）。
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { TEST_FILE_RE } from '../test-file-patterns.mjs'

// 本测试位于 scripts/__tests__/，仓库根需上跳两级
const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const HOOKS_SRC = readFileSync(join(ROOT, '.githooks', 'install-hooks.sh'), 'utf8')

/** install-hooks.sh 当前镜像处数：前端类型检查生产/测试两处分流 + runtime bundle
 * 测试排除（RUNTIME_SRC_TEST_RE）+ i18n 使用面守卫触发段 + 测试注册表类检查触发面
 * （domain-slices / 零特征共享池 / e2e-map 结构校验，staged 测试文件即触发）。 */
const MIRROR_COUNT = 7

/** shell（grep -E）联合形态字面量 = __tests__/ 目录判据 ∨ TEST_FILE_RE。 */
const EXPECTED_JOINT = `(/__tests__/|${TEST_FILE_RE.source})`

/** 显式登记的独立口径（非 TEST_FILE_RE 镜像，不许被「统一」掉）：ESLint 预筛只排除
 * 纯 .ts/.js 测试与 __tests__ 下 .ts，刻意保留 .vue 测试组件与 .tsx 测试文件
 * （设计 P0-5③：与 taste-lint/base.mjs 全局 ignores 同口径）。 */
const ESLINT_PRESCREEN_JOINT = '/__tests__/.*\\.ts$|\\.(test|spec)\\.[jt]s$'

const lines = HOOKS_SRC.split('\n')

describe('① install-hooks.sh shell 镜像与 TEST_FILE_RE 逐字一致', () => {
  const mirrorLines = lines.filter((line) => line.includes(EXPECTED_JOINT))

  it(`联合形态字面量恰好出现 ${MIRROR_COUNT} 处`, () => {
    expect(
      mirrorLines,
      [
        `install-hooks.sh 中 ${EXPECTED_JOINT} 出现 ${mirrorLines.length} 处（预期 ${MIRROR_COUNT}）。`,
        '多了：新增镜像处请同步更新本测试 MIRROR_COUNT 与头注释登记；',
        '少了或字面漂移：把镜像改回与 TEST_FILE_RE.source 一致（test-file-patterns.mjs 是单源）。',
      ].join(''),
    ).toHaveLength(MIRROR_COUNT)
  })

  it('每处镜像行确实在消费测试判定语义（grep 分流或变量赋值）', () => {
    for (const line of mirrorLines) {
      expect(line).toMatch(/grep -E|grep -vE|TEST_RE=/)
    }
  })
})

describe('② 无 TEST_FILE_RE 近似变体（独立口径须显式登记）', () => {
  it('其余含 (test|spec) 的行只能是注释或已登记独立口径', () => {
    const drift = lines.filter(
      (line) => line.includes('(test|spec)') && !line.includes(EXPECTED_JOINT),
    )
    const unregistered = drift.filter(
      (line) => !line.trimStart().startsWith('#') && !line.includes(ESLINT_PRESCREEN_JOINT),
    )
    expect(
      unregistered,
      [
        'install-hooks.sh 出现未登记的 TEST_FILE_RE 近似正则（与单源不同形的测试判定正则）：',
        ...unregistered,
        '修复方向：改用与 TEST_FILE_RE.source 一致的联合形态；确属口径不同的独立判据时，',
        '在本测试显式登记该字面量与理由（参照 ESLINT_PRESCREEN_JOINT）。',
      ].join('\n'),
    ).toEqual([])
  })
})

describe('③ TEST_FILE_RE 覆盖语义锁定', () => {
  const hits = [
    'a.test.ts',
    'a.spec.tsx',
    'a.test.js',
    'a.spec.jsx',
    'a.test.mjs',
    'a.spec.cjs',
    'a.test.mts',
    'a.spec.cts',
  ]
  const misses = ['a.ts', 'atest.ts', 'a.spec', 'dir.test/a.ts', 'a.test.tsx.bak']

  it('命中 .test/.spec × ts/tsx/js/jsx/mjs/cjs/mts/cts', () => {
    for (const f of hits) expect(TEST_FILE_RE.test(f), f).toBe(true)
  })

  it('不命中生产码与非测试文件名', () => {
    for (const f of misses) expect(TEST_FILE_RE.test(f), f).toBe(false)
  })
})
