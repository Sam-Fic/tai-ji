/**
 * test-growth-gate.mjs 单测（快照 schema v3，进程树 CPU 口径）：三点 diff 选包与依赖反向闭包 /
 * CPU 棘轮阈值（max(2s, 2×range, 25%×median) + 聚合轴 10%）/ needs-human 标记 / accept 覆写与不写快照语义 /
 * 零收集正向判定 / --check-snapshot 一致性 / 校准 v3（10 轮 + cpuSeconds）/ CPU 证据 fail-visible /
 * 负载无关（无安静窗 / loadAvg 消费）/ 防泄漏（输出不含可复制 accept 命令）。
 *
 * deps 全量注入 fake（内存 disk，不写真仓库文件）；junit 由 fake exec 按包写入 disk，
 * mtime = 写入时钟值（可配 nowMs 步进函数制造墙钟）；CPU 报告由 fake exec 同步写入
 * （cpuByPkg 注入每包/每轮 total，缺省 0；null = 不写报告，模拟 /usr/bin/time 失败）。
 */
import { describe, it, expect } from 'vitest'
import {
  SNAPSHOT_REL,
  STATUS_RE,
  NEEDS_HUMAN_RE,
  TIME_REPORT_REL,
  parseArgs,
  packageForFile,
  junitRelPathForPkg,
  parseJunitXml,
  median,
  round3,
  aggregateRounds,
  collectWorkspacePkgs,
  discoverTestPkgs,
  expandReverseClosure,
  judgePackage,
  collectNumericRaises,
  runGrowthGate,
  runCalibration,
  runSnapshotCheck,
  buildReceiptWriteOpts,
} from '../test-growth-gate.mjs'

const NOW = 1_000_000

/** 已校准快照基态（schema v3；PENDING 占位 / v2 / 各分支在用例内覆写）。 */
function calibratedSnapshot(overrides = {}) {
  return {
    _meta: { schemaVersion: 3, machineClass: 'Mac15,12', skipPkgs: [], updates: [] },
    packages: {
      'packages/runtime': {
        files: 6,
        cpuSeconds: { median: 5, range: 1 },
        measuredAt: '2026-12-01T00:00:00.000Z',
      },
      'packages/renderer': {
        files: 12,
        cpuSeconds: { median: 30, range: 2 },
        measuredAt: '2026-12-01T00:00:00.000Z',
      },
    },
    ...overrides,
  }
}

/** 未校准占位快照（校准轮输入基态；中间态续测场景在用例内覆写）。 */
function pendingSnapshot(overrides = {}) {
  return {
    _meta: { machineClass: 'PENDING-CALIBRATION', skipPkgs: [], updates: [] },
    packages: {},
    ...overrides,
  }
}

/** runCalibration 参数基态（calibrate 模式；rounds/only 在用例内覆写；缺省轮数 10）。 */
function calArgs(overrides = {}) {
  return { base: null, accept: false, reason: null, acceptKeys: null, calibrate: true, checkSnapshot: false, rounds: 10, only: null, ...overrides }
}

/** runGrowthGate 参数基态（门判定模式）。 */
function gateArgs(overrides = {}) {
  return { base: 'x', accept: false, reason: null, acceptKeys: null, calibrate: false, checkSnapshot: false, rounds: 10, only: null, ...overrides }
}

function junitXml(suites) {
  return `<testsuites>\n${suites.map(([name, time]) => `  <testsuite name="${name}" tests="2" failures="0" errors="0" time="${time}"></testsuite>`).join('\n')}\n</testsuites>\n`
}

/** 门判定用最小环境：单包触达 + 枚举得到该包 test script。 */
function singlePkgOpts(overrides = {}) {
  return {
    snapshot: calibratedSnapshot(),
    diffFiles: ['packages/runtime/src/x.ts'],
    dirs: { packages: ['runtime'] },
    pkgScripts: ['packages/runtime'],
    junitByPkg: { 'packages/runtime': junitXml([['test/a.test.ts', '10'], ['test/b.test.ts', '2']]) },
    ...overrides,
  }
}

/**
 * 内存 fake deps。junitByPkg：pkg → junit 文本或「逐轮文本数组」（null 项 = 该轮不落 junit，
 * 模拟零收集轮）；execResults：pkg → 结果对象或逐轮数组同理；cpuByPkg：pkg → CPU 总量秒数
 * 或逐轮数组（fake exec 同步写入 /usr/bin/time 报告，total = user+sys；null = 不写报告，
 * 模拟 time 失败，缺省 0）；dirs：前缀族 → 子目录名列表（workspace 包枚举用）；
 * pkgManifests：dir → 完整 package.json（name/deps 反向闭包图用），pkgScripts 显式补
 * 「只有 test script 的简版 manifest」。nowMs：常量或步进函数（(prev) => next），
 * junit mtime = 写入时钟值（步进下 ≥ 本轮起点）。
 */
function fakeDeps(opts = {}) {
  const disk = new Map() // rel → { text, mtime }
  const calls = { exec: [], git: [] }
  if (opts.snapshot !== undefined) disk.set(SNAPSHOT_REL, { text: JSON.stringify(opts.snapshot, null, 2), mtime: 100 })
  const junitByPkg = opts.junitByPkg ?? {}
  const execResults = opts.execResults ?? {}
  const cpuByPkg = opts.cpuByPkg ?? {}
  const manifests = opts.pkgManifests ?? {}
  const pkgScripts = opts.pkgScripts ?? []
  let clock = typeof opts.nowMs === 'function' ? NOW : (opts.nowMs ?? NOW)
  const nowMs = () => {
    if (typeof opts.nowMs === 'function') clock = opts.nowMs(clock)
    return clock
  }
  const execCounts = {}
  const roundIndexOf = (pkg) => (execCounts[pkg] = (execCounts[pkg] ?? 0) + 1) - 1
  const pickAt = (i, spec) => (Array.isArray(spec) ? spec[Math.min(i, spec.length - 1)] : spec)
  const deps = {
    root: '/fake-root',
    git: (args) => {
      calls.git.push(args)
      const key = args.join(' ')
      if (key.startsWith('merge-base ')) return `${opts.mergeBase ?? 'c0ffee0'}\n`
      if (key.startsWith('diff --name-only')) return `${(opts.diffFiles ?? []).join('\n')}\n`
      if (key.startsWith('show ')) {
        if (opts.refSnapshot !== undefined) return JSON.stringify(opts.refSnapshot, null, 2)
        throw new Error(`fatal: path '${SNAPSHOT_REL}' does not exist in '${String(args[0]).split(':')[0]}'`)
      }
      throw new Error(`fake git: no route for ${key}`)
    },
    exec: (cmd, args, relCwd, env) => {
      calls.exec.push({ cmd, args, env, pkg: null })
      // 测量调用形态：/usr/bin/time ['-l','-o',<报告>,'pnpm','--filter','./pkg','run','test']；
      // 预构建等非测量调用无包装（pnpm ... 直接透传）
      const wrapped = cmd === '/usr/bin/time' && args[0] === '-l'
      const inner = wrapped ? args.slice(3) : args
      const pkg = inner.join(' ').match(/^pnpm --filter \.\/(.+) run test$/)?.[1] ?? null
      calls.exec[calls.exec.length - 1].pkg = pkg
      if (!pkg) return { status: 0, stdout: '', stderr: '' } // build 等非测量调用
      const i = roundIndexOf(pkg)
      const r = pickAt(i, execResults[pkg]) ?? { status: 0, stdout: '', stderr: '' }
      if (r.status === 0) {
        const jt = pickAt(i, junitByPkg[pkg])
        if (jt !== null && jt !== undefined) disk.set(junitRelPathForPkg(pkg), { text: jt, mtime: opts.junitMtime ?? nowMs() })
        const cpuSpec = pkg in cpuByPkg ? cpuByPkg[pkg] : 0 // 显式 null = 不写报告（模拟 time 失败），区别于缺省 0
        const cpu = pickAt(i, cpuSpec)
        if (wrapped && cpu !== null) disk.set(TIME_REPORT_REL, { text: `0.00 real 0.00 user ${cpu} sys\n`, mtime: nowMs() })
      }
      return r
    },
    readJson: (rel) => {
      const pkgDir = rel.match(/^(.+)\/package\.json$/)?.[1]
      if (pkgDir) {
        if (manifests[pkgDir]) return manifests[pkgDir]
        if (pkgScripts.includes(pkgDir)) return { name: pkgDir.split('/').pop(), scripts: { test: 'vitest run' } }
        return null
      }
      const e = disk.get(rel)
      if (!e) return null
      try {
        return JSON.parse(e.text)
      } catch {
        return null
      }
    },
    readText: (rel) => disk.get(rel)?.text ?? null,
    writeText: (rel, text) => disk.set(rel, { text, mtime: nowMs() }),
    rmFile: (rel) => disk.delete(rel),
    mtimeMs: (rel) => disk.get(rel)?.mtime ?? null,
    nowMs,
    readdir: (rel) => opts.dirs?.[rel] ?? [],
    sysctl: () => ('hwModel' in opts ? opts.hwModel : 'Mac15,12'),
    ensureDir: () => {},
    env: opts.env ?? {},
  }
  return { deps, disk, calls }
}

function snapshotOnDisk(disk) {
  const e = disk.get(SNAPSHOT_REL)
  return e ? JSON.parse(e.text) : null
}

describe('parseArgs', () => {
  it('默认值与完整组合解析（rounds 缺省 10；accept 必须 reason + accept-keys 同行）', () => {
    expect(parseArgs([])).toEqual({ base: null, accept: false, reason: null, acceptKeys: null, calibrate: false, checkSnapshot: false, rounds: 10, only: null })
    expect(parseArgs(['--base', 'dev-0.13.7', '--accept', '--reason', 'x', '--accept-keys', 'packages/runtime, packages/renderer'])).toEqual({
      base: 'dev-0.13.7',
      accept: true,
      reason: 'x',
      acceptKeys: ['packages/runtime', 'packages/renderer'],
      calibrate: false,
      checkSnapshot: false,
      rounds: 10,
      only: null,
    })
    expect(parseArgs(['--check-snapshot', '--base', 'HEAD~1'])).toMatchObject({ checkSnapshot: true, base: 'HEAD~1', accept: false })
  })
  it('--calibrate 组：rounds 缺省 10、only 拆分、合法性校验', () => {
    expect(parseArgs(['--calibrate'])).toMatchObject({ calibrate: true, rounds: 10, only: null })
    expect(parseArgs(['--calibrate', '--rounds', '2', '--only', 'packages/runtime, packages/renderer'])).toMatchObject({
      calibrate: true,
      rounds: 2,
      only: ['packages/runtime', 'packages/renderer'],
    })
    expect(() => parseArgs(['--calibrate', '--rounds', '0'])).toThrow('--rounds')
    expect(() => parseArgs(['--calibrate', '--rounds', 'abc'])).toThrow('--rounds')
    expect(() => parseArgs(['--calibrate', '--base', 'x'])).toThrow('互斥')
    expect(() => parseArgs(['--calibrate', '--accept'])).toThrow('互斥')
    expect(() => parseArgs(['--calibrate', '--reason', 'x'])).toThrow('互斥')
    expect(() => parseArgs(['--calibrate', '--accept-keys', 'a'])).toThrow('互斥')
    expect(() => parseArgs(['--calibrate', '--check-snapshot'])).toThrow('互斥')
    expect(() => parseArgs(['--rounds', '2'])).toThrow('--calibrate')
    expect(() => parseArgs(['--only', 'a'])).toThrow('--calibrate')
    expect(() => parseArgs(['--rounds'])).toThrow('--rounds')
  })
  it('--check-snapshot 必须带 --base 且与 accept 族互斥', () => {
    expect(() => parseArgs(['--check-snapshot'])).toThrow('--base')
    expect(() => parseArgs(['--check-snapshot', '--accept', '--base', 'x'])).toThrow('互斥')
    expect(() => parseArgs(['--check-snapshot', '--base', 'x', '--reason', 'r'])).toThrow('互斥')
    expect(() => parseArgs(['--check-snapshot', '--base', 'x', '--accept-keys', 'a'])).toThrow('互斥')
  })
  it('组合约束 fail-fast（exit 2 语义）', () => {
    expect(() => parseArgs(['--accept'])).toThrow('--reason')
    expect(() => parseArgs(['--accept', '--reason', 'x'])).toThrow('--accept-keys')
    expect(() => parseArgs(['--accept', '--accept-keys', 'a'])).toThrow('--reason')
    expect(() => parseArgs(['--accept-keys', 'a'])).toThrow('--accept')
    expect(() => parseArgs(['--reason', 'x'])).toThrow('--accept')
    expect(() => parseArgs(['--base'])).toThrow('--base')
    expect(() => parseArgs(['--wat'])).toThrow('未知参数')
  })
})

describe('packageForFile：diff 路径 → 包目录', () => {
  it('四类前缀归属', () => {
    expect(packageForFile('packages/runtime/src/x.ts')).toBe('packages/runtime')
    expect(packageForFile('extensions/universal/cache-probe/src/y.mjs')).toBe('extensions/universal/cache-probe')
    expect(packageForFile('extensions/shared/llm-shared/index.ts')).toBe('extensions/shared/llm-shared')
    expect(packageForFile('resources/plugins/scheduler-manager/index.js')).toBe('resources/plugins/scheduler-manager')
    expect(packageForFile('apps/electron/main/foo.ts')).toBe('apps/electron')
    expect(packageForFile('apps/electron/scripts/dev-instance.mjs')).toBe('apps/electron')
  })
  it('包外路径返回 null（共享输入由 sharedInputHit 单独判）', () => {
    expect(packageForFile('README.md')).toBeNull()
    expect(packageForFile('docs/testing/domain-map.json')).toBeNull()
    expect(packageForFile('scripts/test-growth-gate.mjs')).toBeNull()
    expect(packageForFile('resources/shared/a.ts')).toBeNull()
  })
})

describe('junitRelPathForPkg', () => {
  it('apps/electron 的 junit 落 main/test-results（test:main cd main 后跑 vitest），其余落包目录', () => {
    expect(junitRelPathForPkg('apps/electron')).toBe('apps/electron/main/test-results/vitest-junit.xml')
    expect(junitRelPathForPkg('packages/runtime')).toBe('packages/runtime/test-results/vitest-junit.xml')
  })
})

describe('parseJunitXml', () => {
  it('files = testsuite 元素数（schema v3 只需文件计数）', () => {
    expect(parseJunitXml(junitXml([['test/a.test.ts', '1.5'], ['test/b.test.ts', '2.25']]))).toEqual({ files: 2 })
  })
  it('零 testsuite = null（解析失败）；<testsuites> 根元素不被误计（\\b 词边界保护）', () => {
    expect(parseJunitXml('<testsuites></testsuites>')).toBeNull()
    expect(parseJunitXml(junitXml([['a', '1']])).files).toBe(1)
  })
})

describe('collectWorkspacePkgs / expandReverseClosure：选包图', () => {
  it('collectWorkspacePkgs：前缀族枚举 + manifest 解析（name/deps/hasTest），无 package.json 目录排除', () => {
    const { deps } = fakeDeps({
      dirs: { packages: ['alpha', 'plain'], apps: ['electron'], 'extensions/shared': ['zz-lock'] },
      pkgManifests: {
        'packages/alpha': { name: '@taiji/alpha', dependencies: { '@zhushanwen/pi-zz': 'workspace:*' }, scripts: { test: 'vitest run' } },
        'extensions/shared/zz-lock': { name: '@zhushanwen/pi-zz' },
      },
      pkgScripts: ['apps/electron'],
    })
    const pkgs = collectWorkspacePkgs(deps)
    expect(pkgs.map((p) => p.dir)).toEqual(['apps/electron', 'extensions/shared/zz-lock', 'packages/alpha']) // plain 无 package.json → 排除
    const alpha = pkgs.find((p) => p.dir === 'packages/alpha')
    expect(alpha).toEqual({ dir: 'packages/alpha', name: '@taiji/alpha', deps: ['@zhushanwen/pi-zz'], hasTest: true })
    expect(pkgs.find((p) => p.dir === 'extensions/shared/zz-lock').hasTest).toBe(false)
    expect(pkgs.find((p) => p.dir === 'apps/electron').hasTest).toBe(true)
  })
  it('expandReverseClosure：直接消费包 + 传递消费包全收（B 依赖 A、C 依赖 B → 改 A 测 A/B/C）', () => {
    const pkgs = [
      { dir: 'p/a', name: 'a', deps: [], hasTest: true },
      { dir: 'p/b', name: 'b', deps: ['a'], hasTest: true },
      { dir: 'p/c', name: 'c', deps: ['b', 'a'], hasTest: true },
      { dir: 'p/unrelated', name: 'unrelated', deps: [], hasTest: true },
    ]
    expect(expandReverseClosure(['p/a'], pkgs)).toEqual(new Set(['p/a', 'p/b', 'p/c']))
    expect(expandReverseClosure(['p/c'], pkgs)).toEqual(new Set(['p/c']))
    expect(expandReverseClosure([], pkgs)).toEqual(new Set())
  })
  it('expandReverseClosure：自依赖与环不炸（visited 兜底）', () => {
    const pkgs = [
      { dir: 'p/x', name: 'x', deps: ['y'], hasTest: true },
      { dir: 'p/y', name: 'y', deps: ['x'], hasTest: true },
      { dir: 'p/self', name: 'self', deps: ['self'], hasTest: true },
    ]
    expect(expandReverseClosure(['p/x'], pkgs)).toEqual(new Set(['p/x', 'p/y']))
    expect(expandReverseClosure(['p/self'], pkgs)).toEqual(new Set(['p/self']))
  })
})

describe('judgePackage：阈值体系 v3（files + CPU 棘轮）', () => {
  const baseline = () => ({
    files: 6,
    cpuSeconds: { median: 20, range: 2 },
  })
  const current = (over = {}) => ({
    files: 6,
    cpuSeconds: 20,
    ...over,
  })

  it('files +1 → PASS + WARN 提示并簇；files +2 → FAIL 且 fix 不含可复制 accept 命令', () => {
    const plus1 = judgePackage(current({ files: 7 }), baseline())
    expect(plus1.status).toBe('PASS')
    expect(plus1.warns.join(' ')).toContain('+1')
    const plus2 = judgePackage(current({ files: 8 }), baseline())
    expect(plus2.status).toBe('FAIL')
    expect(plus2.violations[0].message).toContain('+2')
    expect(plus2.violations[0].fix).toContain('人工执行 accept')
    expect(plus2.violations[0].fix).not.toContain('--accept')
  })
  it('CPU 棘轮 2s 地板：小基线（median 5 / range 0）阈值 = max(2, 0, 0.5) = 2s：+2.0 阈内、+2.1 红', () => {
    const small = { files: 1, cpuSeconds: { median: 5, range: 0 } }
    expect(judgePackage({ files: 1, cpuSeconds: 7 }, small).status).toBe('PASS')
    expect(judgePackage({ files: 1, cpuSeconds: 7.1 }, small).status).toBe('FAIL')
  })
  it('CPU 棘轮 2×range：噪声大的基线阈值抬到 2×range（median 10 / range 4 → 阈 8s）', () => {
    const noisy = { files: 1, cpuSeconds: { median: 10, range: 4 } }
    expect(judgePackage({ files: 1, cpuSeconds: 17 }, noisy).status).toBe('PASS')
    expect(judgePackage({ files: 1, cpuSeconds: 18.1 }, noisy).status).toBe('FAIL')
  })
  it('CPU 棘轮 25%×median：重包阈值按比例（median 100 / range 0 → 阈 25s）', () => {
    const heavy = { files: 1, cpuSeconds: { median: 100, range: 0 } }
    expect(judgePackage({ files: 1, cpuSeconds: 124 }, heavy).status).toBe('PASS')
    expect(judgePackage({ files: 1, cpuSeconds: 125.1 }, heavy).status).toBe('FAIL')
  })
  it('违规清单含基线 median/range 与恢复动作（不含可复制 accept 命令）', () => {
    const bad = judgePackage(current({ cpuSeconds: 40 }), baseline())
    expect(bad.status).toBe('FAIL')
    expect(bad.violations[0].message).toContain('cpuSeconds')
    expect(bad.violations[0].message).toContain('range 2')
    expect(bad.violations[0].fix).toContain('人工执行 accept')
    expect(bad.violations[0].fix).not.toContain('--accept')
  })
  it('基线缺 cpuSeconds 字段时跳过 CPU 棘轮（防御 v2 前过渡条目）', () => {
    const noCpu = baseline()
    delete noCpu.cpuSeconds
    expect(judgePackage(current({ cpuSeconds: 999 }), noCpu).status).toBe('PASS')
  })
})

describe('runGrowthGate：整体聚合轴（ΣcpuSeconds 涨幅 > 10% 拦系统性劣化）', () => {
  /** 双包触达基态：各包基线 median 100 / range 0（单包阈 25s，25%×median 主导），files 与 junit 对齐不触发 files 轴。 */
  function twoPkgOpts(overrides = {}) {
    const snap = calibratedSnapshot()
    snap.packages['packages/alpha'] = { files: 1, cpuSeconds: { median: 100, range: 0 }, measuredAt: 'T' }
    snap.packages['packages/beta'] = { files: 1, cpuSeconds: { median: 100, range: 0 }, measuredAt: 'T' }
    return {
      snapshot: snap,
      diffFiles: ['packages/alpha/src/x.ts', 'packages/beta/src/y.ts'],
      dirs: { packages: ['alpha', 'beta'] },
      pkgScripts: ['packages/alpha', 'packages/beta'],
      junitByPkg: {
        'packages/alpha': junitXml([['t/a.test.ts', '1']]),
        'packages/beta': junitXml([['t/b.test.ts', '1']]),
      },
      ...overrides,
    }
  }
  it('聚合 FAIL：两包各 +20% 单包阈内（120/120 vs 100/100，阈 25s）但总和 +20% > 10% → FAIL，输出含「整体聚合」行', () => {
    const { deps } = fakeDeps(twoPkgOpts({ cpuByPkg: { 'packages/alpha': 120, 'packages/beta': 120 } }))
    const { exitCode, lines } = runGrowthGate(deps, gateArgs())
    expect(exitCode).toBe(1)
    const out = lines.join('\n')
    expect(out).not.toContain('cpuSeconds 棘轮') // 单包轴全 PASS，红来自聚合轴
    expect(out).toContain('整体聚合：cpuSum 200.00s → 240.00s（+20.0%，超 10% 聚合阈——系统性劣化）')
    expect(out).toContain('恢复动作：排查新增顶层 import 装载开销 / mock 重组件 / 拆套件')
    expect(out).not.toContain('--accept')
  })
  it('聚合 PASS：两包各 +5%（105/105）→ 单包与聚合双过 exit 0，输出不含「整体聚合」', () => {
    const { deps } = fakeDeps(twoPkgOpts({ cpuByPkg: { 'packages/alpha': 105, 'packages/beta': 105 } }))
    const { exitCode, lines } = runGrowthGate(deps, gateArgs())
    expect(exitCode).toBe(0)
    expect(lines.join('\n')).toContain('status=PASS')
    expect(lines.join('\n')).not.toContain('整体聚合')
  })
  it('聚合跳过：实测包缺 CPU 值（cpuByPkg null → CPU 报告缺失测量失败，不进配对集）→ 不触发聚合判定（fail-visible 照旧）', () => {
    const { deps } = fakeDeps(singlePkgOpts({ cpuByPkg: { 'packages/runtime': null } }))
    const { exitCode, lines } = runGrowthGate(deps, gateArgs())
    expect(exitCode).toBe(1)
    const out = lines.join('\n')
    expect(out).toContain('CPU 报告缺失')
    expect(out).not.toContain('整体聚合')
  })
})

describe('collectNumericRaises：--check-snapshot 数值上调收集', () => {
  it('只比较两侧都存在的键；数值上调逐路径列出；下调/新键不算', () => {
    const ref = { files: 6, cpuSeconds: { median: 5, range: 1 } }
    const cur = { files: 4, cpuSeconds: { median: 6, range: 1.5 }, fresh: { median: 9, range: 0 } }
    const raises = collectNumericRaises(ref, cur)
    const paths = raises.map((r) => r.path)
    expect(paths).toContain('cpuSeconds.median')
    expect(paths).toContain('cpuSeconds.range') // 1 → 1.5 上调（range 抬阈值，同属放宽向）
    expect(paths).not.toContain('files') // 下调
    expect(paths.some((p) => p.includes('fresh'))).toBe(false) // 新键不比较
    expect(raises.find((r) => r.path === 'cpuSeconds.median')).toEqual({ path: 'cpuSeconds.median', ref: 5, cur: 6 })
  })
})

describe('runGrowthGate：环境前置 SKIP 分支（不判红、不跑任何测量）', () => {
  it('快照缺失 → SKIP exit 0，零 exec', () => {
    const { deps, calls } = fakeDeps({})
    const { exitCode, lines } = runGrowthGate(deps, gateArgs())
    expect(exitCode).toBe(0)
    expect(lines.join('\n')).toMatch(STATUS_RE)
    expect(lines.join('\n')).toContain('status=SKIP')
    expect(lines.join('\n')).toContain('快照缺失')
    expect(calls.exec).toHaveLength(0)
  })
  it('machineClass = PENDING-CALIBRATION → SKIP「快照未校准」', () => {
    const { deps } = fakeDeps({ snapshot: pendingSnapshot() })
    const { exitCode, lines } = runGrowthGate(deps, gateArgs())
    expect(exitCode).toBe(0)
    expect(lines.join('\n')).toContain('快照未校准')
  })
  it('schemaVersion 非 3（v2 快照）→ 整体 SKIP「待重校准」', () => {
    const v2 = calibratedSnapshot({ _meta: { schemaVersion: 2, machineClass: 'Mac15,12', loadBand: 15, updates: [] } })
    const { deps } = fakeDeps({ snapshot: v2 })
    const { exitCode, lines } = runGrowthGate(deps, gateArgs())
    expect(exitCode).toBe(0)
    expect(lines.join('\n')).toContain('schema v2 待重校准')
  })
  it('机器型号不一致 → SKIP', () => {
    const { deps } = fakeDeps({ snapshot: calibratedSnapshot(), hwModel: 'Mac16,1' })
    const { exitCode, lines } = runGrowthGate(deps, gateArgs())
    expect(exitCode).toBe(0)
    expect(lines.join('\n')).toContain('机器型号不一致')
  })
  it('loadAvg 不再影响判定（CPU 口径负载无关）：deps 无 loadAvg 也正常测完 PASS，输出无负载语义', () => {
    const { deps } = fakeDeps(singlePkgOpts())
    const { exitCode, lines } = runGrowthGate(deps, gateArgs())
    expect(exitCode).toBe(0)
    expect(lines.join('\n')).toContain('status=PASS')
    expect(lines.join('\n')).not.toContain('load1')
    expect(lines.join('\n')).not.toContain('负载')
  })
  it('TAIJI_TEST_INTEGRATION / TAIJI_TEST_DOMAIN 从子进程 env 剥离并 WARN（不 SKIP）', () => {
    const { deps, calls } = fakeDeps({
      ...singlePkgOpts(),
      env: { TAIJI_TEST_INTEGRATION: '1', TAIJI_TEST_DOMAIN: 'chat', KEEP: 'yes' },
    })
    const { exitCode, lines } = runGrowthGate(deps, gateArgs())
    expect(exitCode).toBe(0)
    expect(lines.join('\n')).toContain('剥离')
    expect(calls.exec[0].env.TAIJI_TEST_INTEGRATION).toBeUndefined()
    expect(calls.exec[0].env.TAIJI_TEST_DOMAIN).toBeUndefined()
    expect(calls.exec[0].env.KEEP).toBe('yes')
  })
})

describe('runGrowthGate：三点 diff 与选包（反向闭包 / 共享输入 / 披露跳过）', () => {
  /** 三包链：core ← runtime ← electron（manifest 定图），基线与 junit 对齐 → 全绿。 */
  function closureOpts(overrides = {}) {
    const calibrated = calibratedSnapshot()
    calibrated.packages['packages/core'] = {
      files: 1,
      cpuSeconds: { median: 1, range: 0.1 },
      measuredAt: 'T',
    }
    calibrated.packages['apps/electron'] = {
      files: 1,
      cpuSeconds: { median: 1, range: 0.1 },
      measuredAt: 'T',
    }
    return {
      snapshot: calibrated,
      diffFiles: ['packages/core/src/helper.ts'],
      dirs: { packages: ['core', 'runtime'], apps: ['electron'] },
      pkgManifests: {
        'packages/core': { name: '@taiji/core', scripts: { test: 'vitest run' } },
        'packages/runtime': { name: '@taiji/runtime', dependencies: { '@taiji/core': 'workspace:*' }, scripts: { test: 'vitest run' } },
        'apps/electron': { name: '@taiji/electron', devDependencies: { '@taiji/runtime': 'workspace:*' }, scripts: { test: 'vitest run' } },
      },
      junitByPkg: {
        'packages/core': junitXml([['src/core.test.ts', '1']]),
        'packages/runtime': junitXml([['test/a.test.ts', '10'], ['test/b.test.ts', '2']]),
        'apps/electron': junitXml([['main/a.test.ts', '1']]),
      },
      ...overrides,
    }
  }

  it('三点 diff：--base 显式 ref 时先 merge-base 再对基点 sha 两点 diff（落后分支不整线触发）；测量调用走 /usr/bin/time 包装', () => {
    const { deps, calls } = fakeDeps(singlePkgOpts())
    const { exitCode } = runGrowthGate(deps, gateArgs({ base: 'dev-0.13.7' }))
    expect(exitCode).toBe(0)
    expect(calls.git[0]).toEqual(['merge-base', 'dev-0.13.7', 'HEAD'])
    expect(calls.git[1]).toEqual(['diff', '--name-only', 'c0ffee0'])
    expect(calls.exec[0].cmd).toBe('/usr/bin/time')
    expect(calls.exec[0].pkg).toBe('packages/runtime')
    expect(calls.exec[0].args.slice(0, 3)).toEqual(['-l', '-o', TIME_REPORT_REL])
    expect(calls.exec[0].args.slice(-5)).toEqual(['pnpm', '--filter', './packages/runtime', 'run', 'test'])
  })
  it('依赖反向闭包：改 packages/core helper → core + 消费链 runtime/electron 全部测量', () => {
    const { deps, calls } = fakeDeps(closureOpts())
    const { exitCode, lines } = runGrowthGate(deps, gateArgs())
    expect(exitCode).toBe(0)
    const measuredPkgs = calls.exec.map((c) => c.pkg).sort()
    expect(measuredPkgs).toEqual(['apps/electron', 'packages/core', 'packages/runtime'])
    expect(lines.join('\n')).toContain('packages/core')
  })
  it('无 test script 的包 → 披露跳过不判 FAIL（修复旧 FAIL 行为）', () => {
    const { deps } = fakeDeps({
      snapshot: calibratedSnapshot(),
      diffFiles: ['resources/plugins/scheduler-manager/index.js'],
      dirs: { 'resources/plugins': ['scheduler-manager'] },
      pkgManifests: { 'resources/plugins/scheduler-manager': { name: 'scheduler-manager' } },
    })
    const { exitCode, lines } = runGrowthGate(deps, gateArgs())
    expect(exitCode).toBe(0)
    expect(lines.join('\n')).toContain('披露跳过')
    expect(lines.join('\n')).toContain('无 test script')
    expect(lines.join('\n')).toContain('status=PASS')
  })
  it('共享收集输入（test-guard/** 前缀）→ 全包触发 + WARN', () => {
    const { deps, calls } = fakeDeps({
      snapshot: calibratedSnapshot(),
      diffFiles: ['test-guard/factory.ts'],
      dirs: { packages: ['runtime', 'renderer'] },
      pkgScripts: ['packages/runtime', 'packages/renderer'],
      junitByPkg: {
        'packages/runtime': junitXml([['test/a.test.ts', '10'], ['test/b.test.ts', '2']]),
        'packages/renderer': junitXml([['src/x.test.ts', '5']]),
      },
    })
    const { exitCode, lines } = runGrowthGate(deps, gateArgs())
    expect(exitCode).toBe(0)
    expect(lines.join('\n')).toContain('全包触发')
    expect(calls.exec.map((c) => c.pkg).sort()).toEqual(['packages/renderer', 'packages/runtime'])
  })
  it('共享收集输入（根 package.json / pnpm-lock.yaml）同属全包触发清单', () => {
    for (const f of ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'vitest.config.ts', 'tsconfig.base.json', 'docs/testing/domain-map.json']) {
      const { deps, calls } = fakeDeps({
        snapshot: calibratedSnapshot(),
        diffFiles: [f],
        dirs: { packages: ['runtime'] },
        pkgScripts: ['packages/runtime'],
        junitByPkg: { 'packages/runtime': junitXml([['test/a.test.ts', '10'], ['test/b.test.ts', '2']]) },
      })
      const r = runGrowthGate(deps, gateArgs())
      expect(r.exitCode, `shared input ${f}`).toBe(0)
      expect(r.lines.join('\n'), `shared input ${f}`).toContain('全包触发')
      expect(calls.exec.map((c) => c.pkg)).toEqual(['packages/runtime'])
    }
  })
  it('base 缺省 = merge-base(github/main, HEAD) + WARN 覆盖整条 dev 线', () => {
    const { deps, calls } = fakeDeps(singlePkgOpts())
    const { exitCode, lines } = runGrowthGate(deps, gateArgs({ base: null }))
    expect(exitCode).toBe(0)
    expect(lines.join('\n')).toContain('覆盖整条 dev 线')
    expect(calls.git[0]).toEqual(['merge-base', 'github/main', 'HEAD'])
    expect(calls.git.at(-1)).toEqual(['diff', '--name-only', 'c0ffee0'])
  })
  it('base 不可解析 → exit 2；无触达包 → PASS 无事可查', () => {
    const bad = fakeDeps({ snapshot: calibratedSnapshot() })
    const r1 = runGrowthGate({ ...bad.deps, git: () => { throw new Error('fatal: not a valid ref') } }, gateArgs({ base: 'nope' }))
    expect(r1.exitCode).toBe(2)
    expect(r1.lines.join('\n')).toContain('merge-base')
    const { deps } = fakeDeps({ snapshot: calibratedSnapshot(), diffFiles: ['README.md'] })
    const r2 = runGrowthGate(deps, gateArgs())
    expect(r2.exitCode).toBe(0)
    expect(r2.lines.join('\n')).toContain('无触达包')
  })
})

describe('runGrowthGate：判定 / 测量失败 / needs-human / 不写快照', () => {
  it('files 增长 > +1 → FAIL exit 1；常规运行快照不被改写', () => {
    const snap = calibratedSnapshot()
    const { deps, disk, calls } = fakeDeps(singlePkgOpts({ snapshot: snap, junitByPkg: { 'packages/runtime': junitXml(Array.from({ length: 9 }, (_, i) => [`test/f${i}.test.ts`, '1'])) } }))
    const { exitCode, lines } = runGrowthGate(deps, gateArgs())
    expect(exitCode).toBe(1)
    expect(lines.join('\n')).toContain('+3')
    expect(lines.join('\n')).not.toContain('--accept')
    expect(snapshotOnDisk(disk)).toEqual(snap) // 常规运行不写快照
    expect(calls.exec[0].pkg).toBe('packages/runtime')
  })
  it('files 恰 +1 → PASS exit 0 + WARN 并簇提示（新文件时间和 2.5s 在阈 3s 内）', () => {
    const suites = [['test/a.test.ts', '10'], ['test/b.test.ts', '2'], ...Array.from({ length: 5 }, (_, i) => [`test/new${i}.test.ts`, '0.5'])]
    const { deps } = fakeDeps(singlePkgOpts({ junitByPkg: { 'packages/runtime': junitXml(suites) } }))
    const { exitCode, lines } = runGrowthGate(deps, gateArgs())
    expect(exitCode).toBe(0)
    expect(lines.join('\n')).toContain('建议后续新增并入既有文件')
  })
  it('CPU 棘轮（cpuSeconds 超阈）→ FAIL，清单含基线 median/range（门侧装配 cpuByPkg=7.5 vs 基线 5±1 阈 2s）', () => {
    const { deps } = fakeDeps(singlePkgOpts({ cpuByPkg: { 'packages/runtime': 7.5 } }))
    const { exitCode, lines } = runGrowthGate(deps, gateArgs())
    expect(exitCode).toBe(1)
    expect(lines.join('\n')).toContain('cpuSeconds 棘轮')
    expect(lines.join('\n')).toContain('range 1')
  })
  it('CPU 报告装配：cpuByPkg 阈内（runtime 7.0，delta 2.0 = 单包阈不超；renderer 30 稳定使聚合 35→37 仅 +5.7%）→ PASS，且 CPU 证据来自 time 报告非墙钟', () => {
    const { deps } = fakeDeps(singlePkgOpts({
      diffFiles: ['packages/runtime/src/x.ts', 'packages/renderer/src/y.ts'],
      dirs: { packages: ['runtime', 'renderer'] },
      pkgScripts: ['packages/runtime', 'packages/renderer'],
      junitByPkg: {
        'packages/runtime': junitXml([['test/a.test.ts', '10'], ['test/b.test.ts', '2']]),
        'packages/renderer': junitXml([['src/x.test.ts', '5']]),
      },
      cpuByPkg: { 'packages/runtime': 7, 'packages/renderer': 30 },
      nowMs: (c) => c + 4000,
    }))
    const { exitCode, lines } = runGrowthGate(deps, gateArgs())
    expect(exitCode).toBe(0)
    expect(lines.join('\n')).toContain('status=PASS')
    expect(lines.join('\n')).not.toContain('整体聚合')
  })
  it('CPU 报告缺失（/usr/bin/time 未产出报告）→ FAIL fail-visible，不做墙钟降级', () => {
    const { deps } = fakeDeps(singlePkgOpts({ cpuByPkg: { 'packages/runtime': null } }))
    const { exitCode, lines } = runGrowthGate(deps, gateArgs())
    expect(exitCode).toBe(1)
    expect(lines.join('\n')).toContain('CPU 报告缺失')
    expect(lines.join('\n')).toContain('墙钟降级')
  })
  it('零收集正向判定：exit 0 且无 junit → 披露 skip，不判失败 exit 0', () => {
    const { deps } = fakeDeps(singlePkgOpts({ junitByPkg: {} })) // pkgScripts 提供 script，exec 不落 junit
    const { exitCode, lines } = runGrowthGate(deps, gateArgs())
    expect(exitCode).toBe(0)
    expect(lines.join('\n')).toContain('零收集')
    expect(lines.join('\n')).toContain('status=PASS')
  })
  it('零收集正向判定：exit 0 + junit 零 <testsuite>（taijiTestConfig DEFAULTS 注入 reporter 的空收集落盘形态）→ 同样披露 skip', () => {
    const { deps } = fakeDeps(singlePkgOpts({ junitByPkg: { 'packages/runtime': '<testsuites name="vitest tests" tests="0" failures="0" errors="0" time="0">\n</testsuites>\n' } }))
    const { exitCode, lines } = runGrowthGate(deps, gateArgs())
    expect(exitCode).toBe(0)
    expect(lines.join('\n')).toContain('零收集')
    expect(lines.join('\n')).toContain('status=PASS')
  })
  it('exit≠0（无论有无 "No test files found" 字样）→ FAIL，零收集字样不再豁免', () => {
    const { deps } = fakeDeps(singlePkgOpts({ junitByPkg: {}, execResults: { 'packages/runtime': { status: 1, stdout: 'No test files found, exiting with code 1', stderr: '' } } }))
    const { exitCode, lines } = runGrowthGate(deps, gateArgs())
    expect(exitCode).toBe(1)
    expect(lines.join('\n')).toContain('exit 1')
    expect(lines.join('\n')).toContain('正向判定')
  })
  it('junit stale（mtime < 本轮起点）→ FAIL 带恢复动作，防子集运行污染', () => {
    const { deps } = fakeDeps(singlePkgOpts({ junitMtime: 50 }))
    const { exitCode, lines } = runGrowthGate(deps, gateArgs())
    expect(exitCode).toBe(1)
    expect(lines.join('\n')).toContain('早于本轮起点')
    expect(lines.join('\n')).toContain('恢复')
  })
  it('time 包装 spawn 异常（ENOENT 形态）→ FAIL 指向 /usr/bin/time 可用性（不做墙钟降级）', () => {
    const { deps } = fakeDeps(singlePkgOpts({ execResults: { 'packages/runtime': { status: 0, error: new Error('spawn /usr/bin/time ENOENT'), stdout: '', stderr: '' } } }))
    const { exitCode, lines } = runGrowthGate(deps, gateArgs())
    expect(exitCode).toBe(1)
    expect(lines.join('\n')).toContain('/usr/bin/time')
    expect(lines.join('\n')).toContain('墙钟降级')
  })
  it('红灯轮（exit ≠ 0）即使留下完整 junit 也判 FAIL——失败轮不构成有效耗时证据', () => {
    const { deps } = fakeDeps(singlePkgOpts({ execResults: { 'packages/runtime': { status: 1, stdout: 'FAIL  some/test.ts > some case\nELIFECYCLE Test failed', stderr: '' } } }))
    const { exitCode, lines } = runGrowthGate(deps, gateArgs())
    expect(exitCode).toBe(1)
    expect(lines.join('\n')).toContain('不构成有效耗时证据')
    expect(lines.join('\n')).toContain('some case')
  })
  it('首见包 → FAIL + needs-human 标记（跨仓 workflow 短路依据），快照不自动登记基线', () => {
    const snap = calibratedSnapshot()
    const { deps, disk } = fakeDeps({
      snapshot: snap,
      diffFiles: ['packages/newpkg/src/x.ts'],
      dirs: { packages: ['newpkg'] },
      pkgScripts: ['packages/newpkg'],
      junitByPkg: { 'packages/newpkg': junitXml([['t/a.test.ts', '1'], ['t/b.test.ts', '2']]) },
    })
    const { exitCode, lines } = runGrowthGate(deps, gateArgs())
    expect(exitCode).toBe(1)
    expect(lines.join('\n')).toMatch(NEEDS_HUMAN_RE)
    expect(lines.join('\n')).toContain('首见包')
    expect(snapshotOnDisk(disk)).toEqual(snap) // 不写盘
  })
  it('零收集登记包（_meta.skipPkgs）本轮出现非零收集 → FAIL + needs-human', () => {
    const snap = calibratedSnapshot({
      _meta: { schemaVersion: 3, machineClass: 'Mac15,12', skipPkgs: ['packages/runtime'], updates: [] },
      packages: { 'packages/renderer': calibratedSnapshot().packages['packages/renderer'] },
    })
    const { deps } = fakeDeps(singlePkgOpts({ snapshot: snap }))
    const { exitCode, lines } = runGrowthGate(deps, gateArgs())
    expect(exitCode).toBe(1)
    expect(lines.join('\n')).toMatch(NEEDS_HUMAN_RE)
    expect(lines.join('\n')).toContain('skipPkgs')
  })
  it('零收集登记包本轮仍零收集 → 正常披露 skip 不判失败', () => {
    const snap = calibratedSnapshot({
      _meta: { schemaVersion: 3, machineClass: 'Mac15,12', skipPkgs: ['packages/runtime'], updates: [] },
      packages: { 'packages/renderer': calibratedSnapshot().packages['packages/renderer'] },
    })
    const { deps } = fakeDeps(singlePkgOpts({ snapshot: snap, junitByPkg: {} }))
    const { exitCode, lines } = runGrowthGate(deps, gateArgs())
    expect(exitCode).toBe(0)
    expect(lines.join('\n')).toContain('零收集')
  })
})

describe('runGrowthGate：accept 状态机（reason + accept-keys 覆写才写盘）', () => {
  it('accept 覆写 keys 包：条目写当前值（range 置 0）、_meta.updates 追加 {date, reason, keys}、exit 0', () => {
    const { deps, disk } = fakeDeps(singlePkgOpts({ junitByPkg: { 'packages/runtime': junitXml(Array.from({ length: 9 }, (_, i) => [`test/f${i}.test.ts`, '1'])) } }))
    const { exitCode, lines } = runGrowthGate(deps, gateArgs({ accept: true, reason: 'e2e 资产并入，用户裁决', acceptKeys: ['packages/runtime'] }))
    expect(exitCode).toBe(0)
    expect(lines.join('\n')).toContain('留痕')
    const snap = snapshotOnDisk(disk)
    expect(snap.packages['packages/runtime'].files).toBe(9)
    expect(snap.packages['packages/runtime'].cpuSeconds).toEqual({ median: 0, range: 0 })
    expect(snap._meta.updates).toHaveLength(1)
    expect(snap._meta.updates[0].reason).toBe('e2e 资产并入，用户裁决')
    expect(snap._meta.updates[0].keys).toEqual(['packages/runtime'])
    expect(snap._meta.updates[0].date).toMatch(/^\d{4}-\d{2}-\d{2}$/)
  })
  it('accept-keys 未覆盖的违规包仍 FAIL：exit 1，该包条目不被覆写', () => {
    const snap = calibratedSnapshot()
    const { deps, disk } = fakeDeps({
      snapshot: snap,
      diffFiles: ['packages/runtime/src/x.ts', 'packages/renderer/src/y.ts'],
      dirs: { packages: ['runtime', 'renderer'] },
      pkgScripts: ['packages/runtime', 'packages/renderer'],
      junitByPkg: {
        'packages/runtime': junitXml(Array.from({ length: 9 }, (_, i) => [`test/f${i}.test.ts`, '1'])),
        'packages/renderer': junitXml(Array.from({ length: 15 }, (_, i) => [`src/f${i}.test.ts`, '1'])),
      },
    })
    const { exitCode } = runGrowthGate(deps, gateArgs({ accept: true, reason: '只放宽 runtime', acceptKeys: ['packages/runtime'] }))
    expect(exitCode).toBe(1)
    const out = snapshotOnDisk(disk)
    expect(out.packages['packages/runtime'].files).toBe(9) // keys 内：accept 覆写
    expect(out.packages['packages/renderer'].files).toBe(12) // keys 外：不写
    expect(out._meta.updates[0].keys).toEqual(['packages/runtime'])
  })
  it('首见包被 accept-keys 覆盖 → needs-human 视为已裁决（exit 0），基线登记 + 留痕', () => {
    const { deps, disk } = fakeDeps({
      snapshot: calibratedSnapshot(),
      diffFiles: ['packages/newpkg/src/x.ts'],
      dirs: { packages: ['newpkg'] },
      pkgScripts: ['packages/newpkg'],
      junitByPkg: { 'packages/newpkg': junitXml([['t/a.test.ts', '1'], ['t/b.test.ts', '2']]) },
    })
    const { exitCode, lines } = runGrowthGate(deps, gateArgs({ accept: true, reason: '新包基线，人工裁决', acceptKeys: ['packages/newpkg'] }))
    expect(exitCode).toBe(0)
    expect(lines.join('\n')).not.toMatch(NEEDS_HUMAN_RE)
    const snap = snapshotOnDisk(disk)
    expect(snap.packages['packages/newpkg']).toMatchObject({ files: 2 })
    expect(snap._meta.updates[0].keys).toEqual(['packages/newpkg'])
  })
  it('accept-keys 全部未触达 → 无覆写不写盘，WARN 披露 noop 键，updates 不追加', () => {
    const snap = calibratedSnapshot()
    const { deps, disk } = fakeDeps(singlePkgOpts({ snapshot: snap }))
    const { exitCode, lines } = runGrowthGate(deps, gateArgs({ accept: true, reason: '误传键', acceptKeys: ['packages/ghost'] }))
    expect(exitCode).toBe(0)
    expect(lines.join('\n')).toContain('未产生覆写')
    expect(snapshotOnDisk(disk)).toEqual(snap)
    expect(snapshotOnDisk(disk)._meta.updates).toHaveLength(0)
  })
  it('零收集登记包被 accept-keys 覆盖 → 已裁决并写基线（转正）', () => {
    const snap = calibratedSnapshot({
      _meta: { schemaVersion: 3, machineClass: 'Mac15,12', skipPkgs: ['packages/runtime'], updates: [] },
      packages: {},
    })
    const { deps, disk } = fakeDeps(singlePkgOpts({ snapshot: snap }))
    const { exitCode } = runGrowthGate(deps, gateArgs({ accept: true, reason: '新收集集合，人工裁决', acceptKeys: ['packages/runtime'] }))
    expect(exitCode).toBe(0)
    const out = snapshotOnDisk(disk)
    expect(out.packages['packages/runtime']).toMatchObject({ files: 2 })
    expect(out._meta.updates[0].keys).toEqual(['packages/runtime'])
  })
})

describe('median / round3 / aggregateRounds：校准聚合（v3 cpuSeconds）', () => {
  it('median：奇数取中值、偶数取中间两值均值；round3 三位小数', () => {
    expect(median([3, 1, 2])).toBe(2)
    expect(median([4, 1, 3, 2])).toBe(2.5)
    expect(round3(1.23456)).toBe(1.235)
    expect(round3(0.1 + 0.2)).toBe(0.3)
  })
  it('aggregateRounds：files/cpuSeconds 取中位数、cpuSeconds 极差落条目', () => {
    const rounds = [
      { files: 2, cpuSeconds: 10, measuredAt: 'T1' },
      { files: 2, cpuSeconds: 12, measuredAt: 'T2' },
      { files: 3, cpuSeconds: 14, measuredAt: 'T3' },
    ]
    expect(aggregateRounds(rounds)).toEqual({ files: 2, cpuSeconds: { median: 12, range: 4 } })
  })
  it('aggregateRounds：单轮输入退化为该轮原值（极差 0）', () => {
    expect(aggregateRounds([{ files: 5, cpuSeconds: 7.234, measuredAt: 'T' }])).toEqual({ files: 5, cpuSeconds: { median: 7.234, range: 0 } })
  })
})

describe('discoverTestPkgs：校准清单', () => {
  it('只收带 test script 的包目录，跨前缀族排序', () => {
    const { deps } = fakeDeps({
      dirs: { packages: ['alpha', 'plain'], apps: ['electron'], 'extensions/shared': ['zz-lock'] },
      pkgScripts: ['packages/alpha', 'apps/electron', 'extensions/shared/zz-lock'], // plain 无登记（无 package.json）→ 排除
    })
    expect(discoverTestPkgs(deps)).toEqual(['apps/electron', 'extensions/shared/zz-lock', 'packages/alpha'])
    expect(discoverTestPkgs(fakeDeps({ dirs: {} }).deps)).toEqual([])
  })
})

describe('runCalibration：校准状态机（schema v3）', () => {
  it('占位快照全流程：逐包连测聚合写盘，_meta 完整（schemaVersion/machineClass/calibratedAt/rounds），v1/v2 遗留段摘除', () => {
    const { deps, disk, calls } = fakeDeps({
      snapshot: pendingSnapshot({ _meta: { machineClass: 'PENDING-CALIBRATION', loadBand: 15, noise: { suiteSecondsFloor: 5 }, updates: [] } }),
      dirs: { packages: ['alpha', 'beta'] },
      pkgScripts: ['packages/alpha', 'packages/beta'],
      junitByPkg: {
        'packages/alpha': [junitXml([['t/a.test.ts', '1.0'], ['t/b.test.ts', '2.0']]), junitXml([['t/a.test.ts', '1.4'], ['t/b.test.ts', '2.0']]), junitXml([['t/a.test.ts', '1.6'], ['t/b.test.ts', '2.2']])],
        'packages/beta': junitXml([['t/c.test.ts', '1.0']]),
      },
      cpuByPkg: { 'packages/alpha': [10, 12, 14], 'packages/beta': 3 },
      env: { TAIJI_TEST_INTEGRATION: '1', KEEP: 'yes' },
    })
    const { exitCode, lines } = runCalibration(deps, calArgs({ rounds: 3 }))
    expect(exitCode).toBe(0)
    const text = lines.join('\n')
    expect(text).toMatch(STATUS_RE)
    expect(text).toContain('status=PASS')
    expect(text).toContain('剥离') // 收集集合改变器剥离 WARN
    // 同包背靠背、包间串行：alpha ×3 → beta ×3
    expect(calls.exec.map((c) => c.pkg)).toEqual(['packages/alpha', 'packages/alpha', 'packages/alpha', 'packages/beta', 'packages/beta', 'packages/beta'])
    expect(calls.exec[0].env.TAIJI_TEST_INTEGRATION).toBeUndefined()
    expect(calls.exec[0].env.KEEP).toBe('yes')
    const snap = snapshotOnDisk(disk)
    expect(snap._meta.schemaVersion).toBe(3)
    expect(snap._meta.machineClass).toBe('Mac15,12')
    expect(snap._meta.loadBand).toBeUndefined() // v2 负载带宽段退役
    expect(snap._meta.calibratedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(snap._meta.rounds).toBe(3)
    expect(snap._meta.calibrationInProgress).toBeUndefined()
    expect(snap._meta.noise).toBeUndefined() // v1 遗留段整体摘除
    expect(snap._meta.skipPkgs).toEqual([])
    expect(snap.packages['packages/alpha']).toEqual({
      files: 2,
      cpuSeconds: { median: 12, range: 4 },
      measuredAt: expect.any(String),
    })
    expect(snap.packages['packages/beta']).toMatchObject({ files: 1, cpuSeconds: { median: 3, range: 0 } })
  })
  it('rounds 缺省 10（N 连测取中位数与极差作噪声基）', () => {
    const { deps, disk, calls } = fakeDeps({
      snapshot: pendingSnapshot(),
      dirs: { packages: ['alpha'] },
      pkgScripts: ['packages/alpha'],
      junitByPkg: { 'packages/alpha': junitXml([['t/a.test.ts', '1']]) },
    })
    const { exitCode } = runCalibration(deps, calArgs())
    expect(exitCode).toBe(0)
    expect(calls.exec).toHaveLength(10)
    expect(snapshotOnDisk(disk)._meta.rounds).toBe(10)
  })
  it('零收集（exit 0 且无 junit ×3 轮）→ skipPkgs 登记、不设基线、整轮 PASS', () => {
    const { deps, disk } = fakeDeps({
      snapshot: pendingSnapshot(),
      dirs: { packages: ['empty'] },
      pkgScripts: ['packages/empty'], // 有 script 但 exec 不落 junit
    })
    const { exitCode, lines } = runCalibration(deps, calArgs({ rounds: 3 }))
    expect(exitCode).toBe(0)
    expect(lines.join('\n')).toContain('零收集')
    const snap = snapshotOnDisk(disk)
    expect(snap._meta.skipPkgs).toEqual(['packages/empty'])
    expect(snap.packages).toEqual({})
    expect(snap._meta.machineClass).toBe('Mac15,12') // 纯 skip 也完成收尾
  })
  it('任一包某轮 FAIL → 停止 exit 1；已完成包落盘保留、machineClass 保持 PENDING 占位', () => {
    const { deps, disk, calls } = fakeDeps({
      snapshot: pendingSnapshot(),
      dirs: { packages: ['alpha', 'beta'] },
      pkgScripts: ['packages/alpha', 'packages/beta'],
      junitByPkg: { 'packages/alpha': junitXml([['t/a.test.ts', '1']]), 'packages/beta': junitXml([['t/b.test.ts', '1.5']]) },
      execResults: { 'packages/beta': [{ status: 0, stdout: '', stderr: '' }, { status: 1, stdout: 'ELIFECYCLE Test failed. See above for details.', stderr: '' }] },
    })
    const { exitCode, lines } = runCalibration(deps, calArgs({ rounds: 3 }))
    expect(exitCode).toBe(1)
    const text = lines.join('\n')
    expect(text).toContain('status=FAIL')
    expect(text).toContain('packages/beta 第 2 轮')
    expect(text).toContain('全绿')
    expect(calls.exec.filter((c) => c.pkg).length).toBe(5) // alpha×3 + beta×2，第 2 轮失败即停
    const snap = snapshotOnDisk(disk)
    expect(snap._meta.machineClass).toBe('PENDING-CALIBRATION')
    expect(snap._meta.calibrationInProgress).toBe(true)
    expect(snap._meta.rounds).toBe(3)
    expect(snap.packages['packages/alpha']).toMatchObject({ files: 1 }) // 已完成包保留
    expect(snap.packages['packages/beta']).toBeUndefined()
  })
  it('零收集轮与有收集轮混合 → 收集集合不稳定，停止 exit 1', () => {
    const { deps } = fakeDeps({
      snapshot: pendingSnapshot(),
      dirs: { packages: ['flaky'] },
      pkgScripts: ['packages/flaky'],
      junitByPkg: { 'packages/flaky': [junitXml([['t/a.test.ts', '1']]), null] }, // 第 2 轮不落 junit = skip 轮
    })
    const { exitCode, lines } = runCalibration(deps, calArgs({ rounds: 2 }))
    expect(exitCode).toBe(1)
    expect(lines.join('\n')).toContain('收集集合不稳定')
  })
  it('续测：已有基线（含已登记 skip）的包跳过不重测；todo 为空直接收尾', () => {
    const resumed = pendingSnapshot({
      _meta: { machineClass: 'PENDING-CALIBRATION', skipPkgs: ['packages/gone'], updates: [], rounds: 3, calibrationInProgress: true },
      packages: { 'packages/alpha': { files: 2, cpuSeconds: { median: 1, range: 0 }, measuredAt: 'T0' } },
    })
    const { deps, disk, calls } = fakeDeps({
      snapshot: resumed,
      dirs: { packages: ['alpha', 'beta', 'gone'] },
      pkgScripts: ['packages/alpha', 'packages/beta', 'packages/gone'],
      junitByPkg: { 'packages/beta': junitXml([['t/b.test.ts', '2']]) },
    })
    const { exitCode, lines } = runCalibration(deps, calArgs({ rounds: 3 }))
    expect(exitCode).toBe(0)
    expect(lines.join('\n')).toContain('续测')
    expect(calls.exec.map((c) => c.pkg)).toEqual(['packages/beta', 'packages/beta', 'packages/beta']) // alpha 有基线、gone 已 skip：都不重测
    const snap = snapshotOnDisk(disk)
    expect(snap._meta.machineClass).toBe('Mac15,12')
    expect(snap._meta.calibrationInProgress).toBeUndefined()
    expect(snap._meta.skipPkgs).toEqual(['packages/gone'])
    expect(snap.packages['packages/alpha'].measuredAt).toBe('T0') // 未重测，条目原样保留
    expect(snap.packages['packages/beta']).toMatchObject({ files: 1 })
  })
  it('续测轮数与已登记不一致 → exit 2；快照已校准 → exit 2 拒绝重跑；hw.model 读取失败 → exit 2', () => {
    const resumed = pendingSnapshot({ _meta: { machineClass: 'PENDING-CALIBRATION', skipPkgs: [], updates: [], rounds: 3 }, packages: {} })
    const r1 = runCalibration(fakeDeps({ snapshot: resumed, dirs: { packages: ['alpha'] }, pkgScripts: ['packages/alpha'] }).deps, calArgs({ rounds: 2 }))
    expect(r1.exitCode).toBe(2)
    expect(r1.lines.join('\n')).toContain('轮数')
    const r2 = runCalibration(fakeDeps({ snapshot: calibratedSnapshot(), dirs: { packages: ['alpha'] }, pkgScripts: ['packages/alpha'] }).deps, calArgs())
    expect(r2.exitCode).toBe(2)
    expect(r2.lines.join('\n')).toContain('已校准')
    const r3 = runCalibration(fakeDeps({ snapshot: pendingSnapshot(), hwModel: null }).deps, calArgs())
    expect(r3.exitCode).toBe(2)
    expect(r3.lines.join('\n')).toContain('hw.model')
  })
  it('--only 未知目录 → exit 2；--only 有效清单只测列出的包', () => {
    const unknown = fakeDeps({ snapshot: pendingSnapshot(), dirs: { packages: ['alpha'] }, pkgScripts: ['packages/alpha'] })
    const r1 = runCalibration(unknown.deps, calArgs({ only: ['packages/wat'] }))
    expect(r1.exitCode).toBe(2)
    expect(r1.lines.join('\n')).toContain('--only')
    const { deps, calls } = fakeDeps({
      snapshot: pendingSnapshot(),
      dirs: { packages: ['alpha', 'beta'] },
      pkgScripts: ['packages/alpha', 'packages/beta'],
      junitByPkg: { 'packages/beta': junitXml([['t/b.test.ts', '1']]) },
    })
    const r2 = runCalibration(deps, calArgs({ only: ['packages/beta'], rounds: 2 }))
    expect(r2.exitCode).toBe(0)
    expect(calls.exec.map((c) => c.pkg)).toEqual(['packages/beta', 'packages/beta'])
  })
  it('pi-subagent-cli 测前预构建一次（--filter 包名 build），随后才进连测', () => {
    const { deps, calls } = fakeDeps({
      snapshot: pendingSnapshot(),
      dirs: { packages: ['pi-subagent-cli'] },
      pkgScripts: ['packages/pi-subagent-cli'],
      junitByPkg: { 'packages/pi-subagent-cli': junitXml([['t/a.test.ts', '1']]) },
    })
    const { exitCode } = runCalibration(deps, calArgs({ rounds: 3 }))
    expect(exitCode).toBe(0)
    expect(calls.exec[0].args).toEqual(['--filter', '@zhushanwen/pi-subagent-cli', 'build'])
    expect(calls.exec.slice(1).map((c) => c.pkg)).toEqual(['packages/pi-subagent-cli', 'packages/pi-subagent-cli', 'packages/pi-subagent-cli'])
  })
  it('--only 批测永不收尾：批次跑完保持 PENDING 占位 + calibrationInProgress（防半量快照启用判定）', () => {
    const { deps, disk } = fakeDeps({
      snapshot: pendingSnapshot(),
      dirs: { packages: ['alpha'] },
      pkgScripts: ['packages/alpha'],
      junitByPkg: { 'packages/alpha': junitXml([['t/a.test.ts', '1']]) },
    })
    const { exitCode, lines } = runCalibration(deps, calArgs({ only: ['packages/alpha'], rounds: 2 }))
    expect(exitCode).toBe(0)
    expect(lines.join('\n')).toContain('中间态')
    const snap = snapshotOnDisk(disk)
    expect(snap._meta.machineClass).toBe('PENDING-CALIBRATION')
    expect(snap._meta.calibrationInProgress).toBe(true)
    expect(snap._meta.rounds).toBe(2)
    expect(snap.packages['packages/alpha']).toMatchObject({ files: 1 }) // 测量结果已落盘
  })
  it('--only 批次无可测包 → 同样不收尾（全量续测收尾）', () => {
    const resumed = pendingSnapshot({
      _meta: { machineClass: 'PENDING-CALIBRATION', skipPkgs: [], updates: [], rounds: 3, calibrationInProgress: true },
      packages: { 'packages/alpha': { files: 1, cpuSeconds: { median: 1, range: 0 }, measuredAt: 'T0' } },
    })
    const { deps, disk } = fakeDeps({
      snapshot: resumed,
      dirs: { packages: ['alpha'] },
      pkgScripts: ['packages/alpha'],
    })
    const { exitCode, lines } = runCalibration(deps, calArgs({ only: ['packages/alpha'], rounds: 3 }))
    expect(exitCode).toBe(0)
    expect(lines.join('\n')).toContain('无可测包')
    expect(snapshotOnDisk(disk)._meta.machineClass).toBe('PENDING-CALIBRATION')
  })
})

describe('runSnapshotCheck：--check-snapshot 快照一致性', () => {
  it('上调有 updates 留痕覆盖（keys 精确匹配）→ PASS exit 0', () => {
    const raised = calibratedSnapshot()
    raised.packages['packages/runtime'].files = 9
    raised._meta.updates = [{ date: '2026-12-03', reason: '用户裁决', keys: ['packages/runtime'] }]
    const f = fakeDeps({ snapshot: raised, refSnapshot: calibratedSnapshot() })
    const { exitCode, lines } = runSnapshotCheck(f.deps, { base: 'HEAD~1' })
    expect(exitCode).toBe(0)
    expect(lines.join('\n')).toContain('status=PASS')
    expect(lines.join('\n')).toContain('留痕')
  })
  it('上调无留痕 → FAIL exit 1，逐路径列出 ref → cur', () => {
    const raised = calibratedSnapshot()
    raised.packages['packages/runtime'].files = 9
    raised.packages['packages/runtime'].cpuSeconds = { median: 50, range: 1 }
    const f = fakeDeps({ snapshot: raised, refSnapshot: calibratedSnapshot() })
    const { exitCode, lines } = runSnapshotCheck(f.deps, { base: 'HEAD~1' })
    expect(exitCode).toBe(1)
    const text = lines.join('\n')
    expect(text).toContain('未留痕上调')
    expect(text).toContain('packages/runtime files：6 → 9')
    expect(text).toContain('cpuSeconds.median：5 → 50')
    expect(text).toMatch(STATUS_RE)
  })
  it("keys 含 '*' 视为全量重校准放行", () => {
    const raised = calibratedSnapshot()
    raised.packages['packages/runtime'].files = 9
    raised.packages['packages/renderer'].cpuSeconds = { median: 99, range: 2 }
    raised._meta.updates = [{ date: '2026-12-03', reason: '换标定机全量重校准', keys: ['*'] }]
    const f = fakeDeps({ snapshot: raised, refSnapshot: calibratedSnapshot() })
    const { exitCode } = runSnapshotCheck(f.deps, { base: 'HEAD~1' })
    expect(exitCode).toBe(0)
  })
  it('对比基点无快照（git show 失败）→ PASS + WARN，不抛异常', () => {
    const f = fakeDeps({ snapshot: calibratedSnapshot() }) // 无 refSnapshot → git show 抛错
    const { exitCode, lines } = runSnapshotCheck(f.deps, { base: 'HEAD~5' })
    expect(exitCode).toBe(0)
    expect(lines.join('\n')).toContain('尚无快照')
  })
  it('新键 / 删除键不比较：只在一侧存在的包不产生违反', () => {
    const cur = calibratedSnapshot()
    cur.packages['packages/newpkg'] = { files: 99, cpuSeconds: { median: 99, range: 0 }, measuredAt: 'T' }
    delete cur.packages['packages/renderer']
    const f = fakeDeps({ snapshot: cur, refSnapshot: calibratedSnapshot() })
    const { exitCode } = runSnapshotCheck(f.deps, { base: 'HEAD~1' })
    expect(exitCode).toBe(0)
  })
  it('混合：两包上调、其一已留痕 → FAIL 只列未覆盖包', () => {
    const raised = calibratedSnapshot()
    raised.packages['packages/runtime'].files = 9
    raised.packages['packages/renderer'].files = 15
    raised._meta.updates = [{ date: '2026-12-03', reason: '只裁决 runtime', keys: ['packages/runtime'] }]
    const f = fakeDeps({ snapshot: raised, refSnapshot: calibratedSnapshot() })
    const { exitCode, lines } = runSnapshotCheck(f.deps, { base: 'HEAD~1' })
    expect(exitCode).toBe(1)
    const text = lines.join('\n')
    expect(text).toContain('packages/renderer files：12 → 15')
    expect(text).not.toContain('packages/runtime files')
  })
  it('updates 条目缺 keys 数组 → 无法覆盖，上调仍 FAIL', () => {
    const raised = calibratedSnapshot()
    raised.packages['packages/runtime'].files = 9
    raised._meta.updates = [{ date: '2026-12-03', reason: '无 keys 的残缺条目' }]
    const f = fakeDeps({ snapshot: raised, refSnapshot: calibratedSnapshot() })
    const { exitCode } = runSnapshotCheck(f.deps, { base: 'HEAD~1' })
    expect(exitCode).toBe(1)
  })
  it('工作区快照结构不合法 → exit 2', () => {
    const f = fakeDeps({ snapshot: { foo: 1 }, refSnapshot: calibratedSnapshot() })
    const { exitCode, lines } = runSnapshotCheck(f.deps, { base: 'HEAD~1' })
    expect(exitCode).toBe(2)
    expect(lines.join('\n')).toContain('结构不合法')
  })
  it('无数值上调（含下调/持平）→ PASS', () => {
    const lowered = calibratedSnapshot()
    lowered.packages['packages/runtime'].files = 4
    lowered.packages['packages/renderer'].cpuSeconds = { median: 28, range: 2 }
    const f = fakeDeps({ snapshot: lowered, refSnapshot: calibratedSnapshot() })
    const { exitCode, lines } = runSnapshotCheck(f.deps, { base: 'HEAD~1' })
    expect(exitCode).toBe(0)
    expect(lines.join('\n')).toContain('无数值上调')
  })
})

describe('F5\' 防泄漏：运行时输出与用法错误不含可复制 accept 命令形态', () => {
  it('FAIL / needs-human / 用法错误输出均无 --accept 命令；用法行保留 --calibrate / --check-snapshot', () => {
    const { deps } = fakeDeps(singlePkgOpts({ junitByPkg: { 'packages/runtime': junitXml(Array.from({ length: 9 }, (_, i) => [`test/f${i}.test.ts`, '1'])) } }))
    const failRun = runGrowthGate(deps, gateArgs())
    expect(failRun.exitCode).toBe(1)
    expect(failRun.lines.join('\n')).not.toContain('--accept')

    const { deps: deps2 } = fakeDeps({
      snapshot: calibratedSnapshot(),
      diffFiles: ['packages/newpkg/src/x.ts'],
      dirs: { packages: ['newpkg'] },
      pkgScripts: ['packages/newpkg'],
      junitByPkg: { 'packages/newpkg': junitXml([['t/a.test.ts', '1']]) },
    })
    const needsHumanRun = runGrowthGate(deps2, gateArgs())
    expect(needsHumanRun.lines.join('\n')).not.toContain('--accept')

    const { deps: deps3 } = fakeDeps(singlePkgOpts())
    const acceptRun = runGrowthGate(deps3, gateArgs({ accept: true, reason: '裁决', acceptKeys: ['packages/runtime'] }))
    expect(acceptRun.lines.join('\n')).not.toContain('--accept')

    let usageMsg = ''
    try {
      parseArgs(['--wat'])
    } catch (e) {
      usageMsg = e.message
    }
    expect(usageMsg).toContain('未知参数')
    expect(usageMsg).not.toContain('--accept')
    expect(usageMsg).toContain('--calibrate')
    expect(usageMsg).toContain('--check-snapshot')
  })
})

describe('buildReceiptWriteOpts：G2-2 写侧「PASS 才写收据」', () => {
  it('门判定 PASS（exit 0 + status=PASS + baseRef）→ 产出 test-growth / gate 模式收据参数，带上比较基线锚', () => {
    const opts = buildReceiptWriteOpts(gateArgs(), 'PASS', 0, 'main', 12.3)
    expect(opts).toEqual({ gate: 'test-growth', mode: 'gate', baseRef: 'main', wallSeconds: 12.3 })
  })

  it('SKIP（status=SKIP，exit 0）不写——exit 0 是 PASS/SKIP 共用语义，凭证只认 PASS 判定', () => {
    expect(buildReceiptWriteOpts(gateArgs(), 'SKIP', 0, undefined, 0)).toBeNull()
  })

  it('FAIL（status=FAIL，exit 1）不写——失败永不复用', () => {
    expect(buildReceiptWriteOpts(gateArgs(), 'FAIL', 1, 'main', 0)).toBeNull()
  })

  it('--calibrate / --check-snapshot 非门判定，即使 status=PASS 也不写', () => {
    expect(buildReceiptWriteOpts(calArgs(), 'PASS', 0, 'main', 0)).toBeNull()
    expect(buildReceiptWriteOpts(gateArgs({ checkSnapshot: true }), 'PASS', 0, 'main', 0)).toBeNull()
  })

  it('缺比较基线锚（baseRef 空）不写——收据的 merge-base 锚是复用判定的必要字段', () => {
    expect(buildReceiptWriteOpts(gateArgs(), 'PASS', 0, undefined, 0)).toBeNull()
    expect(buildReceiptWriteOpts(gateArgs(), 'PASS', 0, null, 0)).toBeNull()
    expect(buildReceiptWriteOpts(gateArgs(), 'PASS', 0, '', 0)).toBeNull()
  })
})
