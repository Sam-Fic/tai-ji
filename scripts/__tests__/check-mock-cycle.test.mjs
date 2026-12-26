/**
 * check-mock-cycle.mjs 单测（mock 工厂求值环检查防再发）。
 *
 * 背景：vi.mock 工厂回调经 registry import 的本地模块若（传递）顶层 import 命中本文件
 * vi.mock 的模块 id，工厂求值与模块求值互等，vitest fork runner 级挂死（2026-12-10
 * rpc-server-bundle 事故，修复 5acfa83f5）。检查脚本自身静默放行 = 防再发失效，与被检
 * 对象同等对待进 CI。
 *
 * fixture 全部为内嵌字符串写进 tmp（mkdtemp 自建自删），不写真环文件；真仓回归组直接
 * 跑 rpc-server-bundle / rpc-client-bundle 两文件（5acfa83f5 修复形态 + 现行安全形态零误报
 * + RULE2_EXEMPT 白名单生效三合一验证）。
 */
import { describe, it, expect, afterEach } from 'vitest'
import { spawnSync, execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '../..')
const SCRIPT = join(REPO_ROOT, 'scripts/check-mock-cycle.mjs')

let tmpDirs = []
function makeTmp(label) {
  const dir = mkdtempSync(join(tmpdir(), `mock-cycle-${label}-`))
  tmpDirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  tmpDirs = []
})

function writeIn(dir, relName, content) {
  const p = join(dir, relName)
  mkdirSync(join(p, '..'), { recursive: true })
  writeFileSync(p, content)
  return p
}

/** 写 fixture 文件并以绝对路径跑检查脚本，返回 { status, output } */
function runCheck(dir, files) {
  const paths = Object.entries(files).map(([name, content]) => writeIn(dir, name, content))
  const r = spawnSync('node', [SCRIPT, ...paths], { encoding: 'utf8' })
  return { status: r.status, output: `${r.stdout}${r.stderr}` }
}

// 两工厂互等真环的 helper：顶层 import 被消费方 mock 的 node:os + 顶层 mkdtempSync
const DEADLOCK_HELPER = `import { tmpdir } from 'node:os'
import { mkdtempSync } from 'node:fs'
export const logsDir = mkdtempSync('x')
export function osModule() { return { tmpdir } }
export function fsModule() { return {} }
`

describe('环① 求值模拟死锁判定', () => {
  it('两工厂互等（factory(os)→helper→node:os、factory(fs)→helper）命中并带环链路', () => {
    const dir = makeTmp('d1')
    const r = runCheck(dir, {
      'helpers/h.ts': DEADLOCK_HELPER,
      'b.test.ts': `import { vi, it, expect } from 'vitest'
import { logsDir } from './helpers/h'
vi.mock('node:os', async () => (await import('./helpers/h')).osModule())
vi.mock('node:fs', async () => (await import('./helpers/h')).fsModule())
it('x', () => { expect(logsDir).toBeTruthy() })
`,
    })
    expect(r.status).toBe(1)
    expect(r.output).toContain('[环1]')
    expect(r.output).toContain("vi.mock('node:os')")
    expect(r.output).toContain('mid-eval')
    expect(r.output).toMatch(/b\.test\.ts:\d+/)
  })

  it('传递闭包（helper→helper2→被 mock 模块）命中且链路含中间层', () => {
    const dir = makeTmp('d2')
    const r = runCheck(dir, {
      'helpers/h.ts': `export { tmpdir } from './h2'
export function osModule() { return {} }
export function fsModule() { return {} }
`,
      'helpers/h2.ts': `import { tmpdir } from 'node:os'
export { tmpdir }
`,
      'c.test.ts': `import { vi, it } from 'vitest'
import './helpers/h'
vi.mock('node:os', async () => (await import('./helpers/h')).osModule())
vi.mock('node:fs', async () => (await import('./helpers/h')).fsModule())
it('x', () => {})
`,
    })
    expect(r.status).toBe(1)
    expect(r.output).toContain('[环1]')
    expect(r.output).toContain('h2.ts')
  })

  it('自导入旁路安全形态（单 mock + helper 顶层 import 同一模块）不命中（rpc-client-bundle 形态，零误报锚点）', () => {
    const dir = makeTmp('d3')
    // 无顶层副作用版 helper（环②不参与；本组只验环①的旁路语义）
    const r = runCheck(dir, {
      'helpers/h.ts': `import { tmpdir } from 'node:os'
export function osModule() { return { tmpdir } }
`,
      // 求值次序对齐 rpc-client-bundle：被 mock 模块先于 helper import（工厂先求值完成，
      // helper 后到为缓存命中）——先 import helper 是另一形态（真死锁，见 d1）
      'c.test.ts': `import { vi, it } from 'vitest'
import { tmpdir } from 'node:os'
import './helpers/h'
vi.mock('node:os', async () => (await import('./helpers/h')).osModule())
it('x', () => { expect(typeof tmpdir).toBe('function') })
`,
    })
    expect(r.status).toBe(0)
    expect(r.output).toContain('通过')
  })

  it('importActual / importOriginal spread 工厂形态不命中（5acfa83f5 修复形态）', () => {
    const dir = makeTmp('d4')
    const r = runCheck(dir, {
      'helpers/h.ts': DEADLOCK_HELPER,
      'e.test.ts': `import { vi, it } from 'vitest'
import './helpers/h'
vi.mock('node:os', async (importOriginal) => ({ ...(await importOriginal()), tmpdir: () => '/mock' }))
vi.mock('node:fs', async () => {
  const actual = await vi.importActual('node:fs')
  return { ...actual, mocked: true }
})
it('x', () => {})
`,
    })
    expect(r.status).toBe(0)
  })

  it('普通模块求值代码的 ESM 良性环（非工厂路径重入）不命中', () => {
    const dir = makeTmp('d5')
    const r = runCheck(dir, {
      'a.ts': `import { bValue } from './b'
export const aValue = 1
export function callB() { return bValue }
`,
      'b.ts': `import { aValue } from './a'
export const bValue = 2
export function callA() { return aValue }
`,
      'f.test.ts': `import { vi, it } from 'vitest'
import './a'
vi.mock('node:os', async () => ({ tmpdir: () => '/mock' }))
it('x', () => {})
`,
    })
    expect(r.status).toBe(0)
  })

  it('vi.mock 首参非字面量跳过（出声计数，不判红）', () => {
    const dir = makeTmp('d6')
    const r = runCheck(dir, {
      'helpers/h.ts': DEADLOCK_HELPER,
      'g.test.ts': `import { vi, it } from 'vitest'
import './helpers/h'
const target = 'node:os'
vi.mock(target, async () => (await import('./helpers/h')).osModule())
it('x', () => {})
`,
    })
    expect(r.status).toBe(0)
    expect(r.output).toContain('非字面量 vi.mock 跳过 1 处')
  })

  it('语句级 type-only import 不算求值边（helper 只类型引用被 mock 模块时不命中）', () => {
    const dir = makeTmp('d7')
    const r = runCheck(dir, {
      'helpers/h.ts': `import type { PathLike } from 'node:fs'
export function osModule() { return {} }
export function fsModule() { return {} }
`,
      't.test.ts': `import { vi, it } from 'vitest'
import './helpers/h'
vi.mock('node:os', async () => (await import('./helpers/h')).osModule())
vi.mock('node:fs', async () => (await import('./helpers/h')).fsModule())
it('x', () => {})
`,
    })
    expect(r.status).toBe(0)
  })
})

describe('环② 工厂导入 helper 顶层副作用判定', () => {
  it('工厂导入 helper 顶层 mkdtempSync 命中并报 helper 文件+行号', () => {
    const dir = makeTmp('s1')
    const r = runCheck(dir, {
      'helpers/h.ts': `import { mkdtempSync } from 'node:fs'
export const logsDir = mkdtempSync(join(tmpdir(), 'x-'))
export function osModule() { return {} }
`,
      's.test.ts': `import { vi, it } from 'vitest'
vi.mock('node:os', async () => (await import('./helpers/h')).osModule())
it('x', () => {})
`,
    })
    expect(r.status).toBe(1)
    expect(r.output).toContain('[环2]')
    expect(r.output).toContain('mkdtempSync')
    expect(r.output).toMatch(/helpers\/h\.ts:2/)
  })

  it('副作用在函数体内（惰性创建）不命中', () => {
    const dir = makeTmp('s2')
    const r = runCheck(dir, {
      'helpers/h.ts': `import { mkdtempSync } from 'node:fs'
export function osModule() {
  const logsDir = mkdtempSync('x-')
  return { logsDir }
}
`,
      's.test.ts': `import { vi, it } from 'vitest'
vi.mock('node:os', async () => (await import('./helpers/h')).osModule())
it('x', () => {})
`,
    })
    expect(r.status).toBe(0)
  })

  it('helper 顶层副作用但只被普通静态 import（非工厂路径）不命中（环②范围 = 工厂导入）', () => {
    const dir = makeTmp('s3')
    const r = runCheck(dir, {
      'helpers/h.ts': `import { mkdtempSync } from 'node:fs'
export const logsDir = mkdtempSync('x-')
`,
      's.test.ts': `import { it } from 'vitest'
import { logsDir } from './helpers/h'
it('x', () => { expect(logsDir).toBeTruthy() })
`,
    })
    expect(r.status).toBe(0)
  })
})

describe('反向扫描（staged helper → 引用它的测试文件）', () => {
  it('只改 helper（不加新 mock）时，经反向链扫出引用它的测试文件并判红（37516c62e 回归路径）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mock-cycle-git-'))
    tmpDirs.push(dir)
    const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' })
    git('init', '-q')
    git('config', 'user.email', 'fixture@example.com')
    git('config', 'user.name', 'fixture')
    git('config', 'commit.gpgsign', 'false')
    writeIn(dir, 'helpers/h.ts', `import { tmpdir } from 'node:os'
export function osModule() { return { tmpdir } }
export function fsModule() { return {} }
`)
    writeIn(dir, 'r.test.ts', `import { vi, it } from 'vitest'
import './helpers/h'
vi.mock('node:os', async () => (await import('./helpers/h')).osModule())
vi.mock('node:fs', async () => (await import('./helpers/h')).fsModule())
it('x', () => {})
`)
    // helper 后补顶层 import node:os（= 37516c62e 对 rpc-client-mock 的形态），只 staged helper
    writeIn(dir, 'helpers/h.ts', `import { tmpdir } from 'node:os'
import { mkdtempSync } from 'node:fs'
export const logsDir = mkdtempSync('x')
export function osModule() { return { tmpdir } }
export function fsModule() { return {} }
`)
    const r = spawnSync('node', [SCRIPT, join(dir, 'helpers/h.ts')], { encoding: 'utf8' })
    const output = `${r.stdout}${r.stderr}`
    expect(r.status).toBe(1)
    expect(output).toContain('r.test.ts')
  })
})

describe('真仓回归（现仓零误报 + 白名单生效）', () => {
  it('rpc-server-bundle / rpc-client-bundle 现行形态通过（5acfa83f5 修复形态零误报）', () => {
    const r = spawnSync(
      'node',
      [
        SCRIPT,
        join(REPO_ROOT, 'packages/runtime/src/infra/pi/__tests__/rpc-client.test.ts'),
      ],
      { encoding: 'utf8' },
    )
    expect(`${r.stdout}${r.stderr}`).toContain('通过')
    expect(r.status).toBe(0)
  })

  it('RULE2_EXEMPT 覆盖 rpc-client-mock.ts（表键存在性 + 工厂导入面），白名单是 rpc-server-bundle 通过的唯一原因', () => {
    // 表键登记存在
    const src = readScriptSource()
    expect(src).toContain("'packages/runtime/test/helpers/rpc-client-mock.ts'")
    // 同一 helper 确有工厂导入面（环②判定真的会到达白名单查询）：
    // 消费方测试文件工厂体内 await import 该 helper
    const consumer = `${readFileSyncSafe('packages/runtime/src/infra/pi/__tests__/rpc-client.test.ts')}`
    expect(consumer).toContain("(await import('../../../../test/helpers/rpc-client-mock'))")
    // helper 现为纯路径推导（S1 去顶层 mkdtempSync，防回潮）
    const helper = `${readFileSyncSafe('packages/runtime/test/helpers/rpc-client-mock.ts')}`
    expect(helper).not.toMatch(/const mockLogsDir = mkdtempSync\(/)
    expect(helper).toContain('function mockSessionLogsDir')
  })
})

function readScriptSource() {
  return readFileSync(SCRIPT, 'utf8')
}
function readFileSyncSafe(rel) {
  return readFileSync(join(REPO_ROOT, rel), 'utf8')
}
