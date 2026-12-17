/**
 * quality-gates.mjs 单测：聚合编排 / base 口径两侧参数 / 实体缺失报错路径 / 盲区判定。
 *
 * 子进程命令全部走依赖注入的 fake（不真跑 typecheck / coverage-gate.py / metrics-gate.py
 * 等重型命令）；coverage.json 与 metrics.json 以内存对象注入（judgeNoLcov 的 readHead
 * 同样注入，不写盘读盘）。
 */
import { describe, it, expect } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, realpathSync, utimesSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { basename, delimiter, dirname, join } from 'node:path'
import {
  parseGateArgs,
  resolveBase,
  buildCoverageCommand,
  buildMetricsCommand,
  buildTypecheckSteps,
  buildGateEnv,
  hasExecutableLines,
  judgeNoLcov,
  runGates,
  buildSuiteSteps,
  gateLockPath,
  gateProgressPath,
  acquireGateLock,
  captureProcessStartTime,
  createProgressWriter,
  initGateProgress,
  createChildTracker,
  installGateSignalHandlers,
  execGateChild,
  renderProgress,
} from '../quality-gates.mjs'

/** 可编程 fake git：args.join 前缀匹配返回 stdout，未命中抛错（对齐 execFileSync 语义） */
function fakeGit(routes) {
  return (args) => {
    const key = args.join(' ')
    for (const [prefix, out] of Object.entries(routes)) {
      if (key.startsWith(prefix)) return out
    }
    throw new Error(`fake git: no route for ${key}`)
  }
}

function okExec() {
  return () => ({ status: 0, stdout: '', stderr: '' })
}

function okRunPython() {
  return () => ({ status: 0, stdout: 'Gate ok', stderr: '' })
}

/**
 * 缺省假 receipts（G2-2 凭证协议注入面）：checkReceipt 恒 miss（读侧照跑语义，现有用例
 * 零改动）；writeReceipt 记账到 calls（写侧 gate key / mode 可断言）。需要可复用 /
 * 写失败形态时用 overrides.receipts 整体覆盖。
 */
function makeFakeReceipts() {
  const calls = { check: [], write: [] }
  return {
    calls,
    checkReceipt: (opts) => {
      calls.check.push(opts)
      return { reusable: false, reason: 'no-receipt', detail: 'fake receipts: 恒 miss' }
    },
    writeReceipt: (opts) => {
      calls.write.push(opts)
      return { ok: true, path: `/fake-receipts/${opts.gate}.receipt.json` }
    },
  }
}

/** 组装带计数 stub 的 deps 跑 runGates（两个 exitCode 2 用例共用，消除重复块）；
 *  返回 { exitCode, result, calls }——calls 用于断言「一门都没跑」。 */
async function runGatesCounting(overrides = {}) {
  const calls = { exec: 0, py: 0 }
  const deps = makeDeps({
    exec: () => { calls.exec += 1; return { status: 0, stdout: '', stderr: '' } },
    runPython: () => { calls.py += 1; return { status: 0, stdout: '', stderr: '' } },
    ...overrides,
  })
  const { exitCode, result } = await runGates(deps, { side: 'pr-cr-fix', base: null })
  return { exitCode, result, calls }
}

/** 组装全绿 deps（可逐项覆盖）；readJson / readReviewJson 返回最小 coverage/metrics 产物形态。
 *  reviewDir=null = 新产物目录不可用，readReviewJson 与 readJson 同走旧 `.review/` 回退语义。 */
function makeDeps(overrides = {}) {
  const jsonStub = (rel) =>
    rel.endsWith('coverage.json')
      ? { verdict: 'pass', packages: {} }
      : rel.endsWith('metrics.json')
        ? { verdict: 'pass', warn: [], targets: { high_crap: [] } }
        : null
  return {
    root: '/fake-root',
    reviewDir: null,
    git: fakeGit({ 'merge-base github/main HEAD': 'abc123def\n', 'merge-base main HEAD': 'abc123def\n' }),
    exec: okExec(),
    runPython: okRunPython(),
    exists: () => true,
    readHead: () => null,
    readJson: jsonStub,
    readReviewJson: jsonStub,
    // worktree 级互斥锁：单测注入直通（真锁走 acquireGateLock 单测覆盖）
    acquireGateLock: () => () => {},
    // 凭证协议假读写面：恒 miss + 写入计数（可复用 / 写失败形态经 overrides.receipts 注入）
    receipts: makeFakeReceipts(),
    ...overrides,
  }
}

describe('parseGateArgs', () => {
  it('默认 side = pr-cr-fix（only=null 全跑）', () => {
    expect(parseGateArgs([])).toEqual({ side: 'pr-cr-fix', base: null, json: false, only: null, help: false, progress: false, progressBucket: null })
  })
  it('--only 组过滤：合法列表解析、未知组与缺值 fail-fast', () => {
    expect(parseGateArgs(['--only', 'typecheck,test']).only).toEqual(['typecheck', 'test'])
    expect(parseGateArgs(['--only', 'typecheck, test']).only).toEqual(['typecheck', 'test'])
    expect(() => parseGateArgs(['--only', 'bogus'])).toThrow('--only')
    expect(() => parseGateArgs(['--only'])).toThrow('--only')
  })
  it('--only 纯分隔符（, / ,, / 空白）解析为空组列表 → 报用法错误（防零门执行的「无检查即绿」）', () => {
    expect(() => parseGateArgs(['--only', ','])).toThrow('至少需要一个有效组名')
    expect(() => parseGateArgs(['--only', ',,'])).toThrow('至少需要一个有效组名')
    expect(() => parseGateArgs(['--only', ' , '])).toThrow('至少需要一个有效组名')
  })
  it('接受 --side dev-merge 与 --base', () => {
    expect(parseGateArgs(['--side', 'dev-merge', '--base', 'dev-0.10.4', '--json']).side).toBe('dev-merge')
    expect(parseGateArgs(['--base', 'v9']).base).toBe('v9')
  })
  it('非法 side 与未知参数 fail-fast（exit 2 语义）', () => {
    expect(() => parseGateArgs(['--side', 'bogus'])).toThrow('--side')
    expect(() => parseGateArgs(['--wat'])).toThrow('未知参数')
  })
})

describe('resolveBase：base 口径两侧差异（有意保留，参数化承载）', () => {
  it('pr-cr-fix 侧 = main（累积）', () => {
    expect(resolveBase({ side: 'pr-cr-fix', explicitBase: null }, fakeGit({}))).toEqual({
      base: 'main',
      source: 'pr-cr-fix-cumulative',
    })
  })
  it('dev-merge 侧 = merge-base github/main HEAD（分支增量，取 commit hash）', () => {
    const git = fakeGit({ 'merge-base github/main HEAD': 'c0ffee0\n' })
    expect(resolveBase({ side: 'dev-merge', explicitBase: null }, git)).toEqual({
      base: 'c0ffee0',
      source: 'dev-merge-incremental(github/main)',
    })
  })
  it('显式 --base 对两侧均覆盖', () => {
    expect(resolveBase({ side: 'pr-cr-fix', explicitBase: 'x' }, fakeGit({})).source).toBe('explicit')
    expect(resolveBase({ side: 'dev-merge', explicitBase: 'x' }, fakeGit({})).base).toBe('x')
  })
  it('dev-merge 侧 github/main 缺失时 fallback main', () => {
    const git = (args) => {
      if (args.join(' ').includes('github/main')) throw new Error('no ref')
      return 'f00ba12\n'
    }
    expect(resolveBase({ side: 'dev-merge', explicitBase: null }, git).base).toBe('f00ba12')
  })
  it('两侧 ref 均不可解析 → 报错含恢复指引（不静默回退 main 口径）', () => {
    const git = () => {
      throw new Error('no ref')
    }
    expect(() => resolveBase({ side: 'dev-merge', explicitBase: null }, git)).toThrow('--base')
  })
})

describe('子进程命令构建（py 参数侧锚点）', () => {
  it('coverage-gate 命令透传 --base', () => {
    expect(buildCoverageCommand('.agents/skills/pr-cr-fix/scripts/coverage-gate.py', 'main')).toEqual([
      'python3',
      '.agents/skills/pr-cr-fix/scripts/coverage-gate.py',
      '--base',
      'main',
    ])
  })
  it('metrics-gate 命令透传 --base（dev-merge 侧 hash 与 pr-cr-fix 侧 main 走同构的参数侧）', () => {
    expect(buildMetricsCommand('.agents/skills/pr-cr-fix/scripts/metrics-gate.py', 'c0ffee0')).toEqual([
      'python3',
      '.agents/skills/pr-cr-fix/scripts/metrics-gate.py',
      '--base',
      'c0ffee0',
    ])
  })
  it('typecheck 五处：命令与 cwd 与 pr-pre-merge.sh 同款（mobile-renderer 为 renderer 同构消费包）', () => {
    const steps = buildTypecheckSteps()
    expect(steps.map((s) => s.name)).toEqual([
      'typecheck:extensions',
      'typecheck:extension-protocol',
      'typecheck:runtime',
      'typecheck:renderer',
      'typecheck:mobile-renderer',
    ])
    expect(steps[0]).toMatchObject({ cmd: 'npx', args: ['tsc', '--noEmit'], cwd: 'extensions' })
    expect(steps[1]).toMatchObject({ cmd: 'pnpm', cwd: 'packages/extension-protocol' })
    expect(steps[2]).toMatchObject({ cmd: 'pnpm', cwd: 'packages/runtime' })
    expect(steps[3]).toMatchObject({ cmd: 'pnpm', cwd: 'packages/renderer' })
    expect(steps[4]).toMatchObject({ cmd: 'pnpm', cwd: 'packages/mobile-renderer' })
  })
})

describe('runGates 聚合编排（fake 子进程，不真跑重型命令）', () => {
  it('全绿 → exitCode 0，全部 gate PASS（typecheck×5 + coverage/blindspot/metrics + 快速守卫族×4 + test-growth）', async () => {
    const { exitCode, result } = await runGates(makeDeps({
      exec: (cmd, args) => (cmd === 'node' && args?.[0] === 'scripts/test-growth-gate.mjs'
        ? { status: 0, stdout: '[test-growth-gate] status=PASS base=main\n', stderr: '' }
        : { status: 0, stdout: 'Gate ok', stderr: '' }),
    }), { side: 'pr-cr-fix', base: null })
    expect(exitCode).toBe(0)
    expect(result.verdict).toBe('pass')
    expect(result.gates.map((g) => g.name)).toEqual([
      'typecheck:extensions',
      'typecheck:extension-protocol',
      'typecheck:runtime',
      'typecheck:renderer',
      'typecheck:mobile-renderer',
      'coverage-gate',
      'coverage-blindspot',
      'metrics-gate',
      'test-suite:taste-lint',
      'test-suite:resources-plugins',
      'test-suite:builtin-ext-bundle',
      'test-suite:scripts-guards',
      'test-growth',
    ])
    expect(result.gates.every((g) => g.status === 'PASS')).toBe(true)
  })
  it('--only typecheck,test → 只跑指定门组；py 实体缺失不再 fail-fast、base 不解析（merge 阶段 1 调用形态）', async () => {
    const deps = makeDeps({ exists: () => false }) // py 实体全缺
    const { exitCode, result } = await runGates(deps, { side: 'pr-cr-fix', base: null, only: ['typecheck', 'test'] })
    expect(exitCode).toBe(0)
    expect(result.verdict).toBe('pass')
    expect(result.base).toBeNull()
    expect(result.gates.map((g) => g.name)).toEqual([
      'typecheck:extensions',
      'typecheck:extension-protocol',
      'typecheck:runtime',
      'typecheck:renderer',
      'typecheck:mobile-renderer',
      'test-suite:taste-lint',
      'test-suite:resources-plugins',
      'test-suite:builtin-ext-bundle',
      'test-suite:scripts-guards',
    ])
  })

  it('--only 含 coverage 时 py 实体缺失保持 fail-fast（exit 2，不白跑）', async () => {
    const deps = makeDeps({ exists: () => false })
    const { exitCode, result } = await runGates(deps, { side: 'pr-cr-fix', base: null, only: ['typecheck', 'coverage'] })
    expect(exitCode).toBe(2)
    expect(result.verdict).toBe('error')
    expect(result.gates).toEqual([])
  })

  it('typecheck 一处 FAIL → exitCode 1，其余门照跑', async () => {
    const deps = makeDeps({
      exec: (cmd, args, cwd) => {
        if (cwd === 'packages/renderer') return { status: 2, stdout: '', stderr: 'error TS2304: x' }
        return { status: 0, stdout: '', stderr: '' }
      },
    })
    const { exitCode, result } = await runGates(deps, { side: 'pr-cr-fix', base: null })
    expect(exitCode).toBe(1)
    expect(result.verdict).toBe('fail')
    const renderer = result.gates.find((g) => g.name === 'typecheck:renderer')
    expect(renderer.status).toBe('FAIL')
    expect(renderer.detail).toContain('TS2304')
  })
  it('typecheck spawn 失败（命令不在 PATH，status null + error）→ FAIL 且 detail 含命令名与恢复动作（非哑 FAIL）', async () => {
    const deps = makeDeps({
      exec: () => ({ status: null, stdout: '', stderr: '', error: new Error('spawn npx ENOENT') }),
    })
    const { result } = await runGates(deps, { side: 'pr-cr-fix', base: null })
    const ext = result.gates.find((g) => g.name === 'typecheck:extensions')
    expect(ext.status).toBe('FAIL')
    expect(ext.detail).toContain('npx')
    expect(ext.detail).toContain('PATH')
    expect(ext.detail).toContain('spawn npx ENOENT')
  })
  it('py 实体缺失 → exitCode 2，错误指明缺失路径与恢复通道，且不跑任何门', async () => {
    const { exitCode, result, calls } = await runGatesCounting({ exists: (rel) => !rel.includes('metrics-gate.py') })
    expect(exitCode).toBe(2)
    expect(result.error.missing[0]).toContain('.agents/skills/pr-cr-fix/scripts/metrics-gate.py')
    expect(result.error.message).toContain('refs/skills-snapshot')
    expect(calls.exec).toBe(0)
    expect(calls.py).toBe(0)
  })
  it('coverage-gate.py 工具错误（exit 2）→ exitCode 2 带明细', async () => {
    const deps = makeDeps({ runPython: () => ({ status: 2, stdout: '', stderr: 'git 异常' }) })
    const { exitCode, result } = await runGates(deps, { side: 'pr-cr-fix', base: null })
    expect(exitCode).toBe(2)
    expect(result.error.detail).toContain('git 异常')
  })
  it('metrics-gate.py FAIL（exit 1）→ exitCode 1', async () => {
    const deps = makeDeps({
      runPython: (args) =>
        args[1].includes('coverage-gate.py')
          ? { status: 0, stdout: '', stderr: '' }
          : { status: 1, stdout: 'FAIL [complexity] x', stderr: '' },
    })
    const { exitCode } = await runGates(deps, { side: 'pr-cr-fix', base: null })
    expect(exitCode).toBe(1)
  })
  it('互斥锁获取失败 → exitCode 2 环境错误（含恢复动作），且一门都不跑', async () => {
    const { exitCode, result, calls } = await runGatesCounting({
      acquireGateLock: () => {
        throw new Error('等待 quality-gates 互斥锁超时（20 分钟）：/tmp/x.lock 被进程 123 持有且未释放')
      },
    })
    expect(exitCode).toBe(2)
    expect(result.error.message).toContain('互斥锁获取失败')
    expect(result.error.recover).toContain('quality-gates')
    expect(calls.exec).toBe(0)
    expect(calls.py).toBe(0)
  })
  it('门禁 FAIL 路径跑完后互斥锁必释放（finally 语义，不泄漏给下一轮）', async () => {
    let released = 0
    const deps = makeDeps({
      acquireGateLock: () => () => { released += 1 },
      exec: (cmd, args, cwd) =>
        cwd === 'packages/renderer' ? { status: 2, stdout: '', stderr: 'error TS2304: x' } : { status: 0, stdout: '', stderr: '' },
    })
    const { exitCode } = await runGates(deps, { side: 'pr-cr-fix', base: null })
    expect(exitCode).toBe(1)
    expect(released).toBe(1)
  })
})

describe('judgeNoLcov：机器盲区判定（决策 4 判定边界）', () => {
  const report = (files) => ({
    verdict: 'pass',
    packages: {
      'packages/foo': { status: 'OK', files_without_lcov: files },
    },
  })

  it('含可执行行且无豁免 → FAIL 面，reason 带恢复动作', () => {
    const files = { 'packages/foo/src/new-logic.ts': 'export function calc(a) {\n  return a * 2;\n}\n' }
    const { violations, exempt } = judgeNoLcov(report(Object.keys(files)), (f) => files[f])
    expect(violations).toHaveLength(1)
    expect(violations[0].file).toBe('packages/foo/src/new-logic.ts')
    expect(violations[0].fix).toContain('coverage-file-exempt.json')
    expect(exempt).toHaveLength(0)
  })
  it('豁免通道（manifest 登记集）→ 出 FAIL 面、登记 exempt（可见不静默）；清单外文件不受文件头旧标记影响', () => {
    const files = {
      'packages/foo/src/composition-root.ts':
        '// coverage-file-gate-exempt: 组合根装配接线，单测结构性不可达\nexport const wiring = build();\n',
      'packages/foo/src/plain.ts': 'export const wiring2 = build2();\n',
    }
    // manifest 注入（2026-11-04 manifest 化）：豁免判定 = 登记集命中，文件头旧标记注释
    // 不再参与判定——composition-root 在清单内豁免，plain 不在清单内即使有旧标记也违规
    const manifest = new Map([['packages/foo/src/composition-root.ts', '组合根装配接线，单测结构性不可达']])
    const { violations, exempt } = judgeNoLcov(report(Object.keys(files)), (f) => files[f], manifest)
    expect(violations).toHaveLength(1)
    expect(violations[0].file).toBe('packages/foo/src/plain.ts')
    expect(exempt).toHaveLength(1)
    expect(exempt[0].reason).toContain('组合根')
  })
  it('纯 interface/type 文件整文件排除（无可执行分支不 FAIL）', () => {
    const files = {
      'packages/foo/src/types.ts':
        'import type { Base } from "./base";\n\ntype Foo = Base & {\n  a: string;\n  b: number;\n};\n\ntype Bar = Array<{ c: boolean }>;\n',
    }
    expect(judgeNoLcov(report(Object.keys(files)), (f) => files[f]).violations).toHaveLength(0)
  })
  it('纯常量字面量声明文件排除；常量值带函数调用 → FAIL 面', () => {
    const files = {
      'packages/foo/src/consts.ts': 'const LIMITS = {\n  max: 10,\n  min: 1,\n} as const;\n',
      'packages/foo/src/eager.ts': 'export const config = buildConfig();\n',
    }
    const { violations } = judgeNoLcov(report(Object.keys(files)), (f) => files[f])
    expect(violations.map((v) => v.file)).toEqual(['packages/foo/src/eager.ts'])
  })
  it('纯导出聚合 barrel 排除；bare side-effect import 视为可执行', () => {
    const files = {
      'packages/foo/src/index.ts': "export * from './a';\nexport { b } from './b';\nexport type { C } from './c';\n",
      'packages/foo/src/polyfill.ts': "import './shim';\n",
    }
    const { violations } = judgeNoLcov(report(Object.keys(files)), (f) => files[f])
    expect(violations.map((v) => v.file)).toEqual(['packages/foo/src/polyfill.ts'])
  })
  it('.vue 文件保守不排除（template 渲染行为范围）', () => {
    const files = { 'packages/foo/src/Panel.vue': '<template>\n  <div>hi</div>\n</template>\n' }
    expect(judgeNoLcov(report(Object.keys(files)), (f) => files[f]).violations).toHaveLength(1)
  })
  it('非 OK 包（SKIP/FAIL）不进盲区判定范围', () => {
    const reportSkip = { packages: { 'packages/foo': { status: 'SKIP', files_without_lcov: ['packages/foo/src/x.ts'] } } }
    expect(judgeNoLcov(reportSkip, () => 'export const a = 1;\n').violations).toHaveLength(0)
  })
})

describe('hasExecutableLines：可执行行口径单元矩阵', () => {
  it('空文件 / 纯注释 → false', () => {
    expect(hasExecutableLines('', 'a.ts')).toBe(false)
    expect(hasExecutableLines('// only comment\n/* block\nstill */\n', 'a.ts')).toBe(false)
  })
  it('字符串字面量内的 // 与括号不参与判定', () => {
    expect(hasExecutableLines("const URL_DOC = 'https://x.y/a(1)';\n", 'a.ts')).toBe(false)
  })
  it('function / class / enum / 控制流 → true（保守）', () => {
    expect(hasExecutableLines('export function f() {}\n', 'a.ts')).toBe(true)
    expect(hasExecutableLines('export class C {}\n', 'a.ts')).toBe(true)
    expect(hasExecutableLines('export enum E { A }\n', 'a.ts')).toBe(true)
  })
})

describe('buildGateEnv：门禁子进程 PATH 自举', () => {
  it('存在的候选目录（PNPM_HOME）追加到现有 PATH 尾部，原 PATH 顺序保持、其余 env 透传', () => {
    const pnpmHome = mkdtempSync(join(tmpdir(), 'quality-gates-env-'))
    try {
      const env = buildGateEnv({ PATH: '/usr/bin:/bin', PNPM_HOME: pnpmHome, MY_FLAG: '1' })
      expect(env.PATH.split(delimiter).slice(0, 2)).toEqual(['/usr/bin', '/bin'])
      expect(env.PATH.split(delimiter)).toContain(pnpmHome)
      expect(env.MY_FLAG).toBe('1')
    } finally {
      rmSync(pnpmHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
  it('PATH 已含的目录不重复追加', () => {
    const pnpmHome = mkdtempSync(join(tmpdir(), 'quality-gates-env-'))
    try {
      const env = buildGateEnv({ PATH: `/usr/bin${delimiter}${pnpmHome}`, PNPM_HOME: pnpmHome })
      expect(env.PATH.split(delimiter).filter((d) => d === pnpmHome)).toHaveLength(1)
    } finally {
      rmSync(pnpmHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
  it('宿主剥离键（登记表 test-guard/host-strip-env-keys.json 全集）从 gate 子进程 env 中删除，其余 env 不受牵连', () => {
    const env = buildGateEnv({
      PATH: '/usr/bin:/bin',
      MY_FLAG: '1',
      TAIJI_AGENT_SUBAGENT: '1',
      TAIJI_PI_HOLDER_SOCKET: '/tmp/holder.sock',
      TAIJI_AGENT_PI_EXECUTABLE: '/opt/pi/bin/pi-darwin-arm64',
    })
    expect(env.TAIJI_AGENT_SUBAGENT).toBeUndefined()
    expect(env.TAIJI_PI_HOLDER_SOCKET).toBeUndefined()
    expect(env.TAIJI_AGENT_PI_EXECUTABLE).toBeUndefined()
    expect(env.MY_FLAG).toBe('1')
  })
  it('不存在的候选目录不追加', () => {
    const env = buildGateEnv({ PATH: '/usr/bin', PNPM_HOME: join(tmpdir(), 'quality-gates-nonexistent-xyz') })
    expect(env.PATH.split(delimiter)).not.toContain(join(tmpdir(), 'quality-gates-nonexistent-xyz'))
  })
  it('真实环境：运行中 node 的真实 bin 目录（symlink 解析后）必在自举后的 PATH 中', () => {
    const nodeRealBinDir = dirname(realpathSync(process.execPath))
    expect(buildGateEnv().PATH.split(delimiter)).toContain(nodeRealBinDir)
  })
})

describe('gateLockPath：worktree 级互斥锁路径', () => {
  it('同 root 确定性同路径；不同 root 不同桶；落 tmpdir 不污染工作区', () => {
    const a = gateLockPath('/repo/a')
    expect(gateLockPath('/repo/a')).toBe(a)
    expect(gateLockPath('/repo/b')).not.toBe(a)
    expect(dirname(a)).toBe(tmpdir())
    expect(a.endsWith('.lock')).toBe(true)
  })
})

describe('acquireGateLock：互斥获取 / 幂等释放 / 无主偷锁三通道 / 冲突即报错', () => {
  /** 每个用例一个独立临时目录（锁文件落盘，跑完即清） */
  function withLockDir(fn) {
    const dir = mkdtempSync(join(tmpdir(), 'quality-gates-lock-'))
    try {
      fn(join(dir, 'g.lock'))
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  }

  /** 无主锁用例共用：写锁内容 → acquire（无主偷锁接管）→ 断言本进程持锁 → release。 */
  function stealAssertRelease(lockPath, content) {
    writeFileSync(lockPath, content)
    const release = acquireGateLock(lockPath)
    expect(JSON.parse(readFileSync(lockPath, 'utf-8')).pid).toBe(process.pid)
    release()
  }

  it('空闲时获取成功（link 原子建锁：内容含本进程 pid + 启动时间、结构上不为空），release 幂等且删除锁文件、可再次获取', () => {
    withLockDir((lockPath) => {
      const release = acquireGateLock(lockPath)
      expect(existsSync(lockPath)).toBe(true)
      const info = JSON.parse(readFileSync(lockPath, 'utf-8'))
      expect(info.pid).toBe(process.pid)
      // 启动时间身份因子在 linux/darwin 必非空（平台不支持才为 null）
      if (process.platform === 'linux' || process.platform === 'darwin') {
        expect(typeof info.started).toBe('string')
      }
      release()
      release() // 幂等：二次释放不抛、不动已删除的锁
      expect(existsSync(lockPath)).toBe(false)
      const release2 = acquireGateLock(lockPath)
      release2()
    })
  })

  it('持锁进程已退出（新格式 JSON / 旧格式纯 pid）→ 按 pid 存活判定确定性偷锁，不等时间窗', () => {
    withLockDir((lockPath) => {
      const dead = spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' })
      stealAssertRelease(lockPath, JSON.stringify({ pid: dead.pid, started: 'linux:0' }))
      // 旧格式（纯 pid 数字，过渡期兼容）→ started 缺失降级纯 pid 存活语义，死 pid 同样偷
      stealAssertRelease(lockPath, String(dead.pid))
    })
  })

  it('pid 复用（pid 存活但启动时间与锁内记录不符）→ 判非原持锁方偷锁', () => {
    withLockDir((lockPath) => {
      // 本进程 pid + 伪造启动时间 = 复用形态（pid 活、身份不符）
      stealAssertRelease(lockPath, JSON.stringify({ pid: process.pid, started: 'linux:1740000000' }))
    })
  })

  it('空锁文件（旧实现「建文件→写 pid」两步间崩溃残留）→ 立即判无主偷锁', () => {
    withLockDir((lockPath) => {
      stealAssertRelease(lockPath, '')
    })
  })

  it('持锁方存活且身份成立（本进程 pid + 真实启动时间）→ 不偷，锁冲突即刻抛错，信息含锁路径与持锁 pid（可操作）', () => {
    withLockDir((lockPath) => {
      writeFileSync(lockPath, JSON.stringify({ pid: process.pid, started: captureProcessStartTime(process.pid) }))
      let err = null
      try {
        acquireGateLock(lockPath)
      } catch (e) {
        err = e
      }
      expect(err).toBeInstanceOf(Error)
      expect(err.message).toContain('互斥锁冲突')
      expect(err.message).toContain(lockPath)
      expect(err.message).toContain(String(process.pid))
    })
  })


})

describe('gate 5 test-suite：快速守卫测试族（SUITES 单一登记的执行面）', () => {
  it('buildSuiteSteps：devGate 族展开为 needs + args（命令与 SUITES.cmd 一致）', async () => {
    const m = await import('../quality-gates.mjs')
    const steps = m.buildSuiteSteps()
    expect(steps.map((s) => s.name)).toEqual([
      'test-suite:taste-lint',
      'test-suite:resources-plugins',
      'test-suite:builtin-ext-bundle',
      'test-suite:scripts-guards',
    ])
    const bundle = steps.find((s) => s.name === 'test-suite:builtin-ext-bundle')
    expect(bundle.needs).toEqual([['bash', 'scripts/prepare-builtin-extensions.sh']])
    expect(bundle.args[0]).toBe('pnpm')
    expect(bundle.args).toContain('scripts/__tests__/builtin-ext-bundle.test.mjs')
  })

  it('全部命令 exit 0 → 每族 PASS，needs 先于本体执行', async () => {
    const m = await import('../quality-gates.mjs')
    const calls = []
    const deps = {
      exec: (cmd, args) => {
        calls.push([cmd, ...args].join(' '))
        return { status: 0, stdout: '', stderr: '' }
      },
    }
    const gates = []
    await m.runTestSuiteGate(deps, gates)
    expect(gates.every((g) => g.status === 'PASS')).toBe(true)
    expect(gates).toHaveLength(4)
    // builtin-ext-bundle：prepare 前置先跑，vitest 本体后跑
    const prepIdx = calls.findIndex((c) => c.includes('prepare-builtin-extensions.sh'))
    const vitIdx = calls.findIndex((c) => c.includes('builtin-ext-bundle.test.mjs'))
    expect(prepIdx).toBeGreaterThanOrEqual(0)
    expect(vitIdx).toBeGreaterThan(prepIdx)
  })

  it('前置失败 → 该族 FAIL 且不跑本体；本体失败 → FAIL 带 detail', async () => {
    const m = await import('../quality-gates.mjs')
    const deps = {
      exec: (cmd, args) => {
        const joined = [cmd, ...args].join(' ')
        if (joined.includes('prepare-builtin-extensions.sh')) return { status: 1, stdout: '', stderr: 'staged 残留' }
        if (joined.includes('test:taste-lint')) return { status: 1, stdout: '', stderr: 'rule case failed' }
        return { status: 0, stdout: '', stderr: '' }
      },
    }
    const gates = []
    await m.runTestSuiteGate(deps, gates)
    const byName = Object.fromEntries(gates.map((g) => [g.name, g]))
    expect(byName['test-suite:builtin-ext-bundle'].status).toBe('FAIL')
    expect(byName['test-suite:builtin-ext-bundle'].detail).toContain('prepare-builtin-extensions.sh')
    expect(byName['test-suite:taste-lint'].status).toBe('FAIL')
    expect(byName['test-suite:taste-lint'].detail).toContain('rule case failed')
    expect(byName['test-suite:scripts-guards'].status).toBe('PASS')
  })

  it('spawn 失败（status null + error）→ FAIL 且 detail 含命令名与恢复动作（非哑 FAIL，同 typecheck 门实发形态）', async () => {
    const m = await import('../quality-gates.mjs')
    const deps = {
      exec: (cmd) => (cmd === 'pnpm' ? { status: null, stdout: '', stderr: '', error: new Error('spawn pnpm ENOENT') } : { status: 0, stdout: '', stderr: '' }),
    }
    const gates = []
    await m.runTestSuiteGate(deps, gates)
    const tl = gates.find((g) => g.name === 'test-suite:taste-lint')
    expect(tl.status).toBe('FAIL')
    expect(tl.detail).toContain('pnpm')
    expect(tl.detail).toContain('PATH')
    expect(tl.detail).toContain('spawn pnpm ENOENT')
  })
})

describe('gate 6 test-growth：增长快照门（dev-merge / pr-cr-fix 双通道接线，test-growth-gate.mjs 子进程）', () => {
  /** exec stub：命中增长门命令时返回注入的 status/stdout，其余命令全绿；captured 记录调用。 */
  function growthDeps(gateResult, captured = []) {
    return makeDeps({
      exec: (cmd, args) => {
        captured.push([cmd, ...args].join(' '))
        if (cmd === 'node' && args[0] === 'scripts/test-growth-gate.mjs') return gateResult
        return { status: 0, stdout: '', stderr: '' }
      },
    })
  }

  it('--only 组名单接受 test-growth', () => {
    expect(parseGateArgs(['--only', 'test-growth']).only).toEqual(['test-growth'])
  })

  it('注册：dev-merge 侧跑第六道门（门序在守卫族之后）且 base 透传给子进程命令', async () => {
    const captured = []
    const deps = growthDeps({ status: 0, stdout: '[test-growth-gate] status=PASS base=c0ffee0\n', stderr: '' }, captured)
    const { exitCode, result } = await runGates(deps, { side: 'dev-merge', base: 'c0ffee0' })
    expect(exitCode).toBe(0)
    expect(result.verdict).toBe('pass')
    expect(captured).toContain('node scripts/test-growth-gate.mjs --base c0ffee0')
    expect(result.gates[result.gates.length - 1].name).toBe('test-growth')
    expect(result.gates.find((g) => g.name === 'test-growth').status).toBe('PASS')
  })

  it('SKIP 路径：exit 0 + status=SKIP 输出（快照缺失/未校准）→ 门 status=SKIP 不计 FAIL，detail 带原因', async () => {
    const deps = growthDeps({ status: 0, stdout: '[test-growth-gate] status=SKIP 快照未校准（machineClass=PENDING-CALIBRATION）\n', stderr: '' })
    const { exitCode, result } = await runGates(deps, { side: 'dev-merge', base: 'c0ffee0' })
    expect(exitCode).toBe(0)
    expect(result.verdict).toBe('pass')
    const gate = result.gates.find((g) => g.name === 'test-growth')
    expect(gate.status).toBe('SKIP')
    expect(gate.detail).toContain('快照未校准')
  })

  it('FAIL 路径：子进程 exit 1 → 门 FAIL、verdict fail exit 1，detail 带输出尾部', async () => {
    const deps = growthDeps({ status: 1, stdout: '[test-growth-gate] - files 6 → 9（+3，超 +1 阈值）\n[test-growth-gate] status=FAIL base=x 触达 1 包\n', stderr: '' })
    const { exitCode, result } = await runGates(deps, { side: 'dev-merge', base: 'c0ffee0' })
    expect(exitCode).toBe(1)
    expect(result.verdict).toBe('fail')
    const gate = result.gates.find((g) => g.name === 'test-growth')
    expect(gate.status).toBe('FAIL')
    expect(gate.detail).toContain('+3')
  })

  it('exit 2（用法/环境错误）→ runGates 转 exitCode 2 环境错误（不静默计 FAIL）', async () => {
    const deps = growthDeps({ status: 2, stdout: '[test-growth-gate] 用法/环境错误：--base 未传且 github/main / main 均不可解析\n', stderr: '' })
    const { exitCode, result } = await runGates(deps, { side: 'dev-merge', base: null })
    expect(exitCode).toBe(2)
    expect(result.verdict).toBe('error')
    expect(result.error.detail).toContain('github/main')
  })

  it('pr-cr-fix 侧执行（双通道接线）：显式 base 透传给门', async () => {
    const captured = []
    const deps = growthDeps({ status: 0, stdout: '[test-growth-gate] status=PASS base=dev-ref\n', stderr: '' }, captured)
    const { exitCode, result } = await runGates(deps, { side: 'pr-cr-fix', base: 'dev-ref', only: ['test-growth'] })
    expect(exitCode).toBe(0)
    expect(result.gates.some((g) => g.name === 'test-growth')).toBe(true)
    expect(captured.filter((c) => c.startsWith('node scripts/test-growth-gate.mjs'))).toHaveLength(1)
    expect(captured.find((c) => c.startsWith('node scripts/test-growth-gate.mjs'))).toContain('--base dev-ref')
  })

  it('spawn 失败（status null + error）→ FAIL 且 detail 含命令与恢复动作（非哑 FAIL）', async () => {
    const deps = makeDeps({
      exec: (cmd) => (cmd === 'node' ? { status: null, stdout: '', stderr: '', error: new Error('spawn node ENOENT') } : { status: 0, stdout: '', stderr: '' }),
    })
    const { exitCode, result } = await runGates(deps, { side: 'dev-merge', base: 'c0ffee0' })
    expect(exitCode).toBe(1)
    const gate = result.gates.find((g) => g.name === 'test-growth')
    expect(gate.status).toBe('FAIL')
    expect(gate.detail).toContain('node scripts/test-growth-gate.mjs')
    expect(gate.detail).toContain('恢复')
  })
})

// ── 通道 3：gates 增量进度落盘 + 信号整树转发（gates-concurrency 分析 §3 / §2.3 D）──

describe('通道 3：进度产物（gateProgressPath / createProgressWriter / initGateProgress）', () => {
  it('gateProgressPath 与 gateLockPath 同桶（同 root 同 16 位 hex 中段，仅后缀不同）', () => {
    const root = mkdtempSync(join(tmpdir(), 'qg-root-'))
    try {
      const lock = gateLockPath(root)
      const progress = gateProgressPath(root)
      const bucket = basename(lock).match(/^taiji-quality-gates-([0-9a-f]{16})\.lock$/)?.[1]
      expect(bucket).toBeTruthy()
      expect(progress).toBe(join(tmpdir(), `taiji-quality-gates-${bucket}.progress.jsonl`))
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('createProgressWriter：JSONL 一行一事件、seq 写者内单调、fields 透传、pid/ts 具备', () => {
    const dir = mkdtempSync(join(tmpdir(), 'qg-writer-'))
    const p = join(dir, 'progress.jsonl')
    try {
      const w = createProgressWriter(p)
      w.append('gates-started', { side: 'pr-cr-fix' })
      w.append('gate-finished', { gate: 'typecheck', status: 'PASS', durationMs: 12, keyLines: [] })
      const lines = readFileSync(p, 'utf-8').trim().split('\n')
      expect(lines).toHaveLength(2)
      const e1 = JSON.parse(lines[0])
      const e2 = JSON.parse(lines[1])
      expect(e1.seq).toBe(1)
      expect(e2.seq).toBe(2)
      expect(e1.event).toBe('gates-started')
      expect(e1.side).toBe('pr-cr-fix')
      expect(e2.gate).toBe('typecheck')
      expect(e1.pid).toBe(process.pid)
      expect(e1.ts).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('initGateProgress：截断自己桶旧内容；他桶残留按龄（>24h）清理——活持锁方的 progress/lock 均保留，孤儿与其 progress 清除，24h 内不清', () => {
    const scanDir = mkdtempSync(join(tmpdir(), 'qg-scan-'))
    const root = mkdtempSync(join(tmpdir(), 'qg-init-'))
    const ownProgress = gateProgressPath(root)
    const backdate = (p) => {
      const old = new Date(Date.now() - 25 * 60 * 60 * 1000)
      utimesSync(p, old, old)
    }
    try {
      writeFileSync(ownProgress, '{"seq":99,"event":"stale-run"}\n')
      const artifact = (ch, ext) => join(scanDir, `taiji-quality-gates-${ch.repeat(16)}.${ext}`)
      const orphanProgress = artifact('a', 'progress.jsonl')
      const orphanLock = artifact('b', 'lock')
      const liveProgress = artifact('c', 'progress.jsonl')
      const liveLock = artifact('c', 'lock')
      const freshProgress = artifact('d', 'progress.jsonl')
      writeFileSync(orphanProgress, '{"seq":1}\n')
      writeFileSync(orphanLock, 'not-json') // 内容损坏 = 无主（isLockOrphaned 判定通道之一）
      // 活持锁方：pid = 本测试进程（活）+ 启动时间同源采集（身份成立 → 不偷不清）
      writeFileSync(liveLock, JSON.stringify({ pid: process.pid, started: captureProcessStartTime(process.pid) }))
      writeFileSync(liveProgress, '{"seq":1}\n')
      writeFileSync(freshProgress, '{"seq":1}\n')
      backdate(orphanProgress)
      backdate(orphanLock)
      backdate(liveProgress)
      backdate(liveLock)
      // freshProgress 不 backdate（24h 内）

      const progressPath = initGateProgress(root, { scanDir })
      expect(progressPath).toBe(ownProgress)
      expect(readFileSync(ownProgress, 'utf-8')).toBe('') // ① 截断自己桶
      expect(existsSync(orphanProgress)).toBe(false) // ② >24h 孤儿 progress 清
      expect(existsSync(orphanLock)).toBe(false) // ② >24h 孤儿 lock 清
      expect(existsSync(liveProgress)).toBe(true) // 活持锁方还在写：progress 保留
      expect(existsSync(liveLock)).toBe(true) // 活持锁方超龄也不删（删活锁会打开互斥窗口）
      expect(existsSync(freshProgress)).toBe(true) // 24h 内不清
    } finally {
      rmSync(scanDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
      rmSync(ownProgress, { force: true })
    }
  })

  it('runGates（deps 注入 progressPath）→ gates-started + 六组 gate-started/finished + gates-finished verdict=pass', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qg-wiring-'))
    const scanDir = mkdtempSync(join(tmpdir(), 'qg-wiring-scan-'))
    const progressPath = gateProgressPath(dir)
    try {
      // root 用真实临时目录：initGateProgress 截断的是同一个桶文件，writer 与断言同源
      const deps = makeDeps({ root: dir, progressPath, progressScanDir: scanDir })
      const { exitCode } = await runGates(deps, { side: 'pr-cr-fix', base: null })
      expect(exitCode).toBe(0)
      const events = readFileSync(progressPath, 'utf-8').trim().split('\n').map((l) => JSON.parse(l))
      expect(events[0].event).toBe('gates-started')
      expect(events.at(-1).event).toBe('gates-finished')
      expect(events.at(-1).verdict).toBe('pass')
      const finished = events.filter((e) => e.event === 'gate-finished')
      expect(finished.map((e) => e.gate)).toEqual(['typecheck', 'coverage-gate', 'coverage-blindspot', 'metrics-gate', 'test-suite', 'test-growth'])
      expect(finished.every((e) => e.status === 'PASS' && typeof e.durationMs === 'number' && Array.isArray(e.keyLines))).toBe(true)
      expect(events.filter((e) => e.event === 'gate-started')).toHaveLength(6)
    } finally {
      rmSync(scanDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
      rmSync(progressPath, { force: true })
    }
  })
})

describe('通道 3：installGateSignalHandlers（注入 register/kill/exit，不触真实信号）', () => {
  /** 装配可编程 handler：信号监听/进程组 kill/退出全部注入 stub，返回断言用的记录。 */
  function wired({ children = [] } = {}) {
    const registered = {}
    const kills = []
    const events = []
    const exits = []
    let released = 0
    const bridge = {
      release: () => { released += 1 },
      appendEvent: (event, fields) => events.push([event, fields]),
      aborted: false,
      exitCode: null,
    }
    const tracker = createChildTracker()
    const fakeChildren = children.map((pid) => ({ pid }))
    for (const c of fakeChildren) tracker.add(c)
    installGateSignalHandlers({
      tracker,
      bridge,
      register: (sig, fn) => { registered[sig] = fn },
      kill: (pid, sig) => kills.push([pid, sig]),
      exit: (code) => exits.push(code),
    })
    return { registered, kills, events, exits, bridge, tracker, children: fakeChildren, get released() { return released } }
  }

  it('首次 SIGTERM：整组转发原信号 + 落 aborted 终态行 + 释放锁 + 置位中止；有在跑子进程时等 close 再退', () => {
    const w = wired({ children: [4242] })
    w.registered['SIGTERM']('SIGTERM')
    expect(w.kills).toEqual([[-4242, 'SIGTERM']]) // detached 子进程 pgid == pid，负值 = 组转发
    expect(w.released).toBe(1)
    expect(w.bridge.aborted).toBe(true)
    expect(w.bridge.exitCode).toBe(143)
    expect(w.events[0][0]).toBe('gates-finished')
    expect(w.events[0][1]).toMatchObject({ verdict: 'aborted', signal: 'SIGTERM' })
    expect(w.exits).toEqual([]) // 不立即退：等子组 close 事件（事件等待，非时间等待）
    w.tracker.remove(w.children[0])
    expect(w.exits).toEqual([143]) // 子组死绝 → 收尾退出
  })

  it('门间隙收到信号（无在跑子进程）→ 直接退出，退出码 130（SIGINT 惯例）', () => {
    const w = wired()
    w.registered['SIGINT']('SIGINT')
    expect(w.exits).toEqual([130])
    expect(w.bridge.aborted).toBe(true)
  })

  it('再次收到托管信号 → 升级 SIGKILL 整组（用户已明确要停，事件驱动无时间等待）', () => {
    const w = wired({ children: [4242] })
    w.registered['SIGTERM']('SIGTERM')
    w.registered['SIGTERM']('SIGTERM')
    expect(w.kills).toEqual([[-4242, 'SIGTERM'], [-4242, 'SIGKILL']])
    expect(w.events).toHaveLength(2) // 首次 aborted + 升级各落一行
  })
})

describe('通道 3：execGateChild / renderProgress', () => {
  it('execGateChild：isAborted 短路——不 spawn，返回 status null + error 说明中止', async () => {
    const r = await execGateChild('echo', ['hi'], { cwd: tmpdir(), env: {} }, null, () => true)
    expect(r.status).toBeNull()
    expect(r.error.message).toContain('已中止')
  })

  it('renderProgress：缺失文件明示无运行；正常流水逐行渲染 + garbled 残行出声', () => {
    expect(renderProgress(join(tmpdir(), `qg-nonexistent-${process.pid}.progress.jsonl`))).toContain('无进度文件')
    const dir = mkdtempSync(join(tmpdir(), 'qg-render-'))
    const p = join(dir, 'progress.jsonl')
    try {
      writeFileSync(p, [
        JSON.stringify({ seq: 1, ts: '2026-12-11T03:00:00.000Z', event: 'gates-started', pid: 1, side: 'pr-cr-fix' }),
        JSON.stringify({ seq: 2, ts: '2026-12-11T03:01:00.000Z', event: 'gate-finished', pid: 1, gate: 'typecheck', status: 'PASS', durationMs: 5, keyLines: [] }),
        '{"seq":3,"ts":"2026-12-11T03:0', // 中途被杀的残行
      ].join('\n'))
      const out = renderProgress(p, Date.parse('2026-12-11T03:05:00.000Z'))
      expect(out).toContain('2 条事件')
      expect(out).toContain('gate-finished')
      expect(out).toContain('gate=typecheck')
      expect(out).toContain('距今 240s')
      expect(out).toContain('不完整行')
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})

describe('通道 3：--help / --progress 参数解析', () => {
  it('--help 置位', () => {
    expect(parseGateArgs(['--help']).help).toBe(true)
  })
  it('--progress 无参缺省（bucket null）；显式 bucket 限 16 位 hex，非法报用法错误', () => {
    const bare = parseGateArgs(['--progress'])
    expect(bare.progress).toBe(true)
    expect(bare.progressBucket).toBeNull()
    expect(parseGateArgs(['--progress', 'a'.repeat(16)]).progressBucket).toBe('a'.repeat(16))
    expect(() => parseGateArgs(['--progress', 'xyz'])).toThrow(/bucket/)
  })
  it('--progress 后跟 flag 不吞（--progress --json 各自置位）', () => {
    const a = parseGateArgs(['--progress', '--json'])
    expect(a.progress).toBe(true)
    expect(a.progressBucket).toBeNull()
    expect(a.json).toBe(true)
  })
})

describe('G2-2 凭证协议接线：typecheck / test-suite 读侧复用 + 写侧落盘（纯注入桩，零真进程）', () => {
  /** 可复用收据形态（readeReceipt 返回的字段子集：读侧只消费 headCommit / producedAt）。 */
  const reusableReceipt = { headCommit: 'a'.repeat(40), producedAt: '2026-01-01T00:00:00.000Z' }
  /** 全门可复用的假 receipts；writeReceipt 被调即炸（可复用路径不应触达写侧）。 */
  const alwaysReusable = () => ({
    checkReceipt: () => ({ reusable: true, receipt: reusableReceipt }),
    writeReceipt: () => {
      throw new Error('可复用路径不应写收据')
    },
  })

  it('typecheck 五门收据可复用 → exec 0 次，五条 PASS 且 reused: true，detail 带 headCommit/producedAt', async () => {
    let execCalls = 0
    const deps = makeDeps({
      exec: () => {
        execCalls += 1
        return { status: 0, stdout: '', stderr: '' }
      },
      receipts: alwaysReusable(),
    })
    const { exitCode, result } = await runGates(deps, { side: 'pr-cr-fix', base: null, only: ['typecheck'] })
    expect(exitCode).toBe(0)
    expect(execCalls).toBe(0)
    expect(result.gates.map((g) => g.name)).toEqual(buildTypecheckSteps().map((s) => s.name))
    for (const g of result.gates) {
      expect(g.status).toBe('PASS')
      expect(g.reused).toBe(true)
      expect(g.detail).toContain('receipt reused')
      expect(g.detail).toContain('headCommit aaaaaaaaaa') // 前 10 位
      expect(g.detail).toContain('producedAt 2026-01-01T00:00:00.000Z')
    }
  })

  it('test-suite 四族收据可复用 → needs 与本体 exec 均 0 次（整门复用）', async () => {
    const calls = []
    const deps = makeDeps({
      exec: (cmd, args) => {
        calls.push([cmd, ...args].join(' '))
        return { status: 0, stdout: '', stderr: '' }
      },
      receipts: alwaysReusable(),
    })
    const { exitCode, result } = await runGates(deps, { side: 'pr-cr-fix', base: null, only: ['test'] })
    expect(exitCode).toBe(0)
    expect(calls).toEqual([]) // needs（prepare-builtin-extensions）与 vitest 本体都未执行
    expect(result.gates.map((g) => g.name)).toEqual(buildSuiteSteps().map((s) => s.name))
    expect(result.gates.every((g) => g.reused === true && g.status === 'PASS')).toBe(true)
  })

  it('收据 miss → 照跑且 PASS 后 writeReceipt 以正确 gate key + mode 调用（typecheck ×5 + test-suite ×4）', async () => {
    const deps = makeDeps() // 缺省假 receipts：恒 miss + 写入计数
    const { exitCode, result } = await runGates(deps, { side: 'pr-cr-fix', base: null, only: ['typecheck', 'test'] })
    expect(exitCode).toBe(0)
    expect(result.gates.every((g) => !g.reused)).toBe(true)
    const expectedGates = [...buildTypecheckSteps(), ...buildSuiteSteps()].map((s) => s.name)
    expect(deps.receipts.calls.write.map((o) => o.gate)).toEqual(expectedGates)
    expect(deps.receipts.calls.write.every((o) => o.mode === 'full')).toBe(true)
    // 写调用数 = 门数（9），前置 needs 的 exec 不触发写收据
    expect(deps.receipts.calls.write).toHaveLength(9)
  })

  it('写失败（ok:false）→ 门仍 PASS，detail 尾行含「收据未写」与 reason（判定不被收据写失败改写）', async () => {
    const deps = makeDeps({
      receipts: {
        checkReceipt: () => ({ reusable: false, reason: 'no-receipt' }),
        writeReceipt: () => ({ ok: false, reason: 'worktree-dirty', detail: '工作树有未提交改动（含 untracked）' }),
      },
    })
    const { exitCode, result } = await runGates(deps, { side: 'pr-cr-fix', base: null, only: ['typecheck'] })
    expect(exitCode).toBe(0)
    expect(result.verdict).toBe('pass')
    expect(result.gates).toHaveLength(5)
    for (const g of result.gates) {
      expect(g.status).toBe('PASS')
      expect(g.detail).toContain('收据未写（worktree-dirty）')
    }
  })

  it('--json 结果对象透出 reused 字段（序列化往返不丢，消费方 dev-merge 披露依赖）', async () => {
    const deps = makeDeps({ receipts: alwaysReusable() })
    const { result } = await runGates(deps, { side: 'pr-cr-fix', base: null, only: ['typecheck'], json: true })
    const roundTrip = JSON.parse(JSON.stringify(result))
    expect(roundTrip.gates.filter((g) => g.reused === true)).toHaveLength(5)
    expect(roundTrip.gates[0]).toMatchObject({ name: 'typecheck:extensions', status: 'PASS', reused: true })
  })
})
