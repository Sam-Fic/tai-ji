import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * check-test-extremes.mjs 黑盒自测：四类信号（X1 真子进程未挂门控 / X2 显式大
 * timeout / X3 waitFor 长 timeout / X4 performance.now）的正反例 + 豁免表 + e2e 层
 * 排除 + helper 双向扫描（增量判红口径）+ L6 后缀统一 + P1-6 三条绕过配方的回归
 * 锁定（A 两提交顺序 --untracked / B src/testing/ 残余声明 / C 门控符号仅 import
 * 不再免检）。独立模式（显式路径参数）驱动，不依赖 staged 状态。判据权威 =
 * docs/TEST-STRATEGY.md「新写测试判据」节。
 *
 * 双向扫描与绕过配方用例在临时 git 仓库里驱动（增量判红口径需要真实 git HEAD 上下文）；
 * 仓库 mkdtemp 自建自删，不触碰本仓库的 git 状态。
 */
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const CHECKER = join(REPO_ROOT, '.githooks', 'check-test-extremes.mjs')

let fixtureRoot
const gitRepos = []

function runChecker(files) {
  try {
    const stdout = execFileSync('node', [CHECKER, ...files], { encoding: 'utf8' })
    return { status: 0, out: stdout }
  } catch (e) {
    // 检查器违规明细走 stderr（console.error），成功摘要走 stdout
    return { status: e.status ?? 1, out: `${String(e.stdout ?? '')}${String(e.stderr ?? '')}` }
  }
}

function writeFixture(name, lines) {
  const p = join(fixtureRoot, name)
  writeFileSync(p, lines.join('\n'))
  return p
}

/** 临时 git 仓库（自建自删）：双向扫描用例的真实 git HEAD 上下文 */
function gitIn(dir, args) {
  return execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
}

function makeGitRepo(label) {
  const dir = mkdtempSync(join(tmpdir(), label))
  gitIn(dir, ['init', '-q'])
  gitIn(dir, ['config', 'user.email', 'fixture@example.com'])
  gitIn(dir, ['config', 'user.name', 'fixture'])
  gitIn(dir, ['config', 'commit.gpgsign', 'false'])
  gitRepos.push(dir)
  return dir
}

function writeIn(dir, relName, lines) {
  const p = join(dir, relName)
  mkdirSync(dirname(p), { recursive: true })
  writeFileSync(p, `${lines.join('\n')}\n`)
  return p
}

function commitAll(dir) {
  gitIn(dir, ['add', '-A'])
  gitIn(dir, ['commit', '-qm', 'fixture base'])
}

const SPAWN_HELPER_LINES = [
  "import { spawn } from 'node:child_process'",
  'export const run = () => spawn("node", ["-e", ""])',
]

beforeAll(() => {
  fixtureRoot = mkdtempSync(join(tmpdir(), 'check-test-extremes-selftest-'))
})

afterAll(() => {
  // maxRetries：teardown 递归删除与在途写竞争（满载 ENOTEMPTY flake，教训 d9ad39cb8）
  rmSync(fixtureRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  for (const dir of gitRepos) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  }
})

describe('check-test-extremes 判定行为', () => {
  it('X1 正例：import node:child_process + spawn 调用且未挂门控 → exit 1', () => {
    const f = writeFixture('x1-hit.test.ts', [
      "import { spawn } from 'node:child_process'",
      "import { describe, it } from 'vitest'",
      "describe('x', () => { it('spawns', () => { spawn('node', ['-e', '']) }) })",
    ])
    const r = runChecker([f])
    expect(r.status).toBe(1)
    expect(r.out).toContain('X1')
  })

  it('X1 反例：同形态但文件实际挂门控（skipIf(!INTEGRATION_TESTS_ENABLED) 包裹）→ 放行', () => {
    const f = writeFixture('x1-gated.test.ts', [
      "import { spawn } from 'node:child_process'",
      "import { INTEGRATION_TESTS_ENABLED } from '../../test-guard/integration-gate.ts'",
      "import { describe, it } from 'vitest'",
      "describe.skipIf(!INTEGRATION_TESTS_ENABLED)('x', () => { it('spawns', () => { spawn('node', ['-e', '']) }) })",
    ])
    const r = runChecker([f])
    expect(r.status).toBe(0)
  })

  it('X1 免检：文件头 @real-impl 注解（P6 真测 sanctioned）→ 放行', () => {
    const f = writeFixture('x1-real-impl.test.ts', [
      '/** @real-impl src/services/foo.ts */',
      "import { spawn } from 'node:child_process'",
      "import { describe, it } from 'vitest'",
      "describe('x', () => { it('spawns', () => { spawn('node', ['-e', '']) }) })",
    ])
    const r = runChecker([f])
    expect(r.status).toBe(0)
  })

  it('绕过 C 回归：仅 import 门控符号、无实际 skipIf 包裹 → 不再整文件免检（判红）', () => {
    const f = writeFixture('gate-import-only.test.ts', [
      "import { spawn } from 'node:child_process'",
      "import { INTEGRATION_TESTS_ENABLED } from '../../test-guard/integration-gate.ts'",
      "import { describe, it } from 'vitest'",
      'void INTEGRATION_TESTS_ENABLED',
      "describe('x', () => { it('spawns', () => { spawn('node', ['-e', '']) }) })",
    ])
    const r = runChecker([f])
    expect(r.status).toBe(1)
    expect(r.out).toContain('X1')
  })

  it('绕过 C 变体：skipIf 实参不含门控符号 → 免检不成立（取实际判定，非同文件共现）', () => {
    const f = writeFixture('skipif-other-arg.test.ts', [
      "import { spawn } from 'node:child_process'",
      "import { INTEGRATION_TESTS_ENABLED } from '../../test-guard/integration-gate.ts'",
      "import { describe, it } from 'vitest'",
      'void INTEGRATION_TESTS_ENABLED',
      "describe.skipIf(process.platform === 'win32')('x', () => { it('spawns', () => { spawn('node', ['-e', '']) }) })",
    ])
    const r = runChecker([f])
    expect(r.status).toBe(1)
    expect(r.out).toContain('X1')
  })

  it('X2 正例：显式 timeout 30_000 → exit 1；4000 放行', () => {
    const hit = writeFixture('x2-hit.test.ts', [
      "import { describe, it } from 'vitest'",
      "describe('x', () => { it('slow', { timeout: 30_000 }, () => {}) })",
    ])
    expect(runChecker([hit]).status).toBe(1)

    const ok = writeFixture('x2-ok.test.ts', [
      "import { describe, it } from 'vitest'",
      "describe('x', () => { it('fast', { timeout: 4000 }, () => {}) })",
    ])
    expect(runChecker([ok]).status).toBe(0)
  })

  it('X3 正例：waitFor 显式 timeout 2000 → exit 1；500 放行', () => {
    const hit = writeFixture('x3-hit.test.ts', [
      "import { waitFor } from '@vue/test-utils'",
      "import { describe, it } from 'vitest'",
      "describe('x', () => { it('waits', async () => { await waitFor(() => {}, { timeout: 2000 }) }) })",
    ])
    expect(runChecker([hit]).status).toBe(1)

    const ok = writeFixture('x3-ok.test.ts', [
      "import { waitFor } from '@vue/test-utils'",
      "import { describe, it } from 'vitest'",
      "describe('x', () => { it('waits', async () => { await waitFor(() => {}, { timeout: 500 }) }) })",
    ])
    expect(runChecker([ok]).status).toBe(0)
  })

  it('X4 正例：performance.now() 断言素材 → exit 1', () => {
    const f = writeFixture('x4-hit.test.ts', [
      "import { describe, it, expect } from 'vitest'",
      "describe('x', () => { it('p', () => { expect(performance.now()).toBeGreaterThan(0) }) })",
    ])
    const r = runChecker([f])
    expect(r.status).toBe(1)
    expect(r.out).toContain('X4')
  })

  it('豁免表生效：登记路径（quality-gates）跳过全部信号', () => {
    const r = runChecker([join(REPO_ROOT, 'scripts/__tests__/quality-gates.test.mjs')])
    expect(r.status).toBe(0)
  })

  it('e2e 层排除：e2e/ 下 spec 不受单测判据拦', () => {
    const r = runChecker([join(REPO_ROOT, 'e2e/composer.spec.ts')])
    expect(r.status).toBe(0)
  })

  it('非测试文件不扫（fixture helper，仓库外无引用链）', () => {
    const f = writeFixture('helper.ts', [
      "import { spawnSync } from 'node:child_process'",
      'export const probe = () => spawnSync("node", ["-e", ""])',
    ])
    expect(runChecker([f]).status).toBe(0)
  })
})

describe('check-test-extremes helper 双向扫描（增量判红）', () => {
  it('双向①：staged 测试文件 import 含 spawn 的同仓 helper → helper 新增形态命中', () => {
    const repo = makeGitRepo('extremes-d1-')
    writeIn(repo, '__tests__/spawn-helper.ts', SPAWN_HELPER_LINES)
    const test = writeIn(repo, '__tests__/d1.test.ts', [
      "import { run } from './spawn-helper'",
      "import { describe, it, expect } from 'vitest'",
      "describe('d1', () => { it('runs', () => { expect(run()).toBeUndefined() }) })",
    ])
    const r = runChecker([test])
    expect(r.status).toBe(1)
    expect(r.out).toContain('spawn-helper.ts')
    expect(r.out).toContain('X1')
    expect(r.out).toContain('helper 双向扫描')
  })

  it('双向②：staged helper 新增 spawn 形态被既有测试一阶引用 → 命中', () => {
    const repo = makeGitRepo('extremes-d2-')
    const helper = writeIn(repo, '__tests__/biz-helper.ts', [
      'export const prepare = () => 1',
    ])
    writeIn(repo, '__tests__/biz.test.ts', [
      "import { prepare } from './biz-helper'",
      "import { describe, it, expect } from 'vitest'",
      "describe('biz', () => { it('prepares', () => { expect(prepare()).toBe(1) }) })",
    ])
    commitAll(repo)
    // 既有测试不动，helper 工作树新增 spawn 形态（相对 HEAD 新增行）
    writeFileSync(helper, [
      'export const prepare = () => 1',
      ...SPAWN_HELPER_LINES,
      '',
    ].join('\n'))
    const r = runChecker([helper])
    expect(r.status).toBe(1)
    expect(r.out).toContain('biz-helper.ts')
    expect(r.out).toContain('X1')
    expect(r.out).toContain('helper 双向扫描')
  })

  it('双向③：存量命中不重报（helper 与 HEAD 一致，测试/helper 两入口都放行）', () => {
    const repo = makeGitRepo('extremes-d3-')
    const helper = writeIn(repo, '__tests__/old-helper.ts', SPAWN_HELPER_LINES)
    const test = writeIn(repo, '__tests__/stable.test.ts', [
      "import { run } from './old-helper'",
      "import { describe, it, expect } from 'vitest'",
      "describe('stable', () => { it('runs', () => { expect(run()).toBeUndefined() }) })",
    ])
    commitAll(repo)
    // ① staged 测试入口：helper 存量形态非相对 HEAD 新增 → 不判红
    expect(runChecker([test]).status).toBe(0)
    // ② staged helper 入口：引用链扫到的仍是存量形态 → 不判红
    expect(runChecker([helper]).status).toBe(0)
  })

  it('helper 语境边界：生产语境的非测试文件不入双向扫描（防生产代码误报）', () => {
    const repo = makeGitRepo('extremes-prod-')
    writeIn(repo, 'src/plain-util.ts', SPAWN_HELPER_LINES)
    const test = writeIn(repo, '__tests__/prod-import.test.ts', [
      "import { run } from '../src/plain-util'",
      "import { describe, it, expect } from 'vitest'",
      "describe('prod', () => { it('runs', () => { expect(run()).toBeUndefined() }) })",
    ])
    const r = runChecker([test])
    expect(r.status).toBe(0)
  })

  it('绕过 A 回归：helper staged、引用它的测试文件未跟踪 → git grep --untracked 命中', () => {
    const repo = makeGitRepo('extremes-bypass-a-')
    // 两提交顺序绕过的第一步形态：引用 helper 的测试文件只写盘不 add（未跟踪）。
    // tracked-only 检索找不到它 → 反向链断头（修复前行为）；--untracked 后命中。
    writeIn(repo, '__tests__/late.test.ts', [
      "import { run } from './spawn-helper'",
      "import { describe, it, expect } from 'vitest'",
      "describe('late', () => { it('runs', () => { expect(run()).toBeUndefined() }) })",
    ])
    writeIn(repo, '__tests__/spawn-helper.ts', SPAWN_HELPER_LINES)
    gitIn(repo, ['add', '__tests__/spawn-helper.ts'])
    const r = runChecker([join(repo, '__tests__', 'spawn-helper.ts')])
    expect(r.status).toBe(1)
    expect(r.out).toContain('spawn-helper.ts')
    expect(r.out).toContain('X1')
  })

  it('绕过 B 锁定（设计声明残余）：helper 放 src/testing/ 生产语境目录 → 不扫', () => {
    const repo = makeGitRepo('extremes-bypass-b-')
    writeIn(repo, 'src/testing/integration-setup.ts', SPAWN_HELPER_LINES)
    const test = writeIn(repo, '__tests__/bypass-b.test.ts', [
      "import { run } from '../src/testing/integration-setup'",
      "import { describe, it, expect } from 'vitest'",
      "describe('b', () => { it('runs', () => { expect(run()).toBeUndefined() }) })",
    ])
    // 现状 = 设计声明的残余（HELPER_PATH_RE 语境名单不含 src/testing/，文件名无
    // helper 词根即不入 helper 目标集）。此用例锁定该边界不回归；若未来扩语境
    // 名单，应改断言而非删用例。
    expect(runChecker([test]).status).toBe(0)
    expect(runChecker([join(repo, 'src', 'testing', 'integration-setup.ts')]).status).toBe(0)
  })
})

describe('check-test-extremes L6 后缀统一', () => {
  it('.spec.mjs 现按测试文件扫描（X1 命中）', () => {
    const f = writeFixture('suffix.spec.mjs', [
      "import { spawn } from 'node:child_process'",
      "import { describe, it } from 'vitest'",
      "describe('x', () => { it('spawns', () => { spawn('node', ['-e', '']) }) })",
    ])
    const r = runChecker([f])
    expect(r.status).toBe(1)
    expect(r.out).toContain('X1')
  })

  it('.test.tsx 现按测试文件扫描（X1 命中）', () => {
    const f = writeFixture('suffix.test.tsx', [
      "import { spawn } from 'node:child_process'",
      "import { describe, it } from 'vitest'",
      "describe('x', () => { it('spawns', () => { spawn('node', ['-e', '']) }) })",
    ])
    expect(runChecker([f]).status).toBe(1)
  })

  it('统一后缀的干净测试文件仍放行（.spec.mjs 无信号）', () => {
    const f = writeFixture('clean.spec.mjs', [
      "import { describe, it, expect } from 'vitest'",
      "describe('x', () => { it('ok', () => { expect(1).toBe(1) }) })",
    ])
    expect(runChecker([f]).status).toBe(0)
  })
})
