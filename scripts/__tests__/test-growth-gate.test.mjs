/**
 * test-growth-gate.mjs 单测（快照 schema v2）：三点 diff 选包与依赖反向闭包 /
 * 阈值体系 v2.1（fileSeconds median+range / 包级聚合 / wallSeconds 棘轮 / 新文件时间和）/
 * needs-human 标记 / accept 覆写与不写快照语义 / 零收集正向判定 / --check-snapshot 一致性 /
 * 校准 v2（10 轮 + wallSeconds）/ 防泄漏（输出不含可复制 accept 命令）。
 *
 * deps 全量注入 fake（内存 disk，不写真仓库文件）；junit 由 fake exec 按包写入 disk，
 * mtime = 写入时 钟 值（可配 nowMs 步进函数制造墙钟）。
 */
import { describe, it, expect } from 'vitest'
import {
  SNAPSHOT_REL,
  STATUS_RE,
  NEEDS_HUMAN_RE,
  parseArgs,
  packageForFile,
  junitRelPathForPkg,
  parseJunitXml,
  load1FromLoadavg,
  load5FromLoadavg,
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
} from '../test-growth-gate.mjs'

const NOW = 1_000_000

/** 已校准快照基态（schema v2；PENDING 占位 / v1 / 各分支在用例内覆写）。 */
function calibratedSnapshot(overrides = {}) {
  return {
    _meta: { schemaVersion: 2, machineClass: 'Mac15,12', loadBand: 15, skipPkgs: [], updates: [] },
    packages: {
      'packages/runtime': {
        files: 6,
        fileSeconds: { 'test/a.test.ts': { median: 10, range: 0.1 }, 'test/b.test.ts': { median: 2, range: 0.05 } },
        suiteSeconds: 30,
        suiteRange: 0.3,
        wallSeconds: { median: 5, range: 1 },
        measuredAt: '2026-12-01T00:00:00.000Z',
      },
      'packages/renderer': {
        files: 12,
        fileSeconds: { 'src/x.test.ts': { median: 5, range: 0.1 } },
        suiteSeconds: 20,
        suiteRange: 0.3,
        wallSeconds: { median: 30, range: 0.8 },
        measuredAt: '2026-12-01T00:00:00.000Z',
      },
    },
    ...overrides,
  }
}

/** 未校准占位快照（校准轮输入基态；中间态续测场景在用例内覆写）。 */
function pendingSnapshot(overrides = {}) {
  return {
    _meta: { machineClass: 'PENDING-CALIBRATION', loadBand: null, skipPkgs: [], updates: [] },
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
 * 模拟零收集轮）；execResults：pkg → 结果对象或逐轮数组同理；dirs：前缀族 → 子目录名列表
 * （workspace 包枚举用）；pkgManifests：dir → 完整 package.json（name/deps 反向闭包图用），
 * pkgScripts 显式补「只有 test script 的简版 manifest」。nowMs：常量或步进函数
 * （(prev) => next），junit mtime = 写入时钟值（步进下 ≥ 本轮起点，墙钟 = 时钟差）。
 */
function fakeDeps(opts = {}) {
  const disk = new Map() // rel → { text, mtime }
  const calls = { exec: [], git: [] }
  if (opts.snapshot !== undefined) disk.set(SNAPSHOT_REL, { text: JSON.stringify(opts.snapshot, null, 2), mtime: 100 })
  const junitByPkg = opts.junitByPkg ?? {}
  const execResults = opts.execResults ?? {}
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
      calls.exec.push({ cmd, args, env })
      const pkg = cmd === 'pnpm' ? args.join(' ').match(/^--filter \.\/(.+) run test$/)?.[1] : null
      if (!pkg) return { status: 0, stdout: '', stderr: '' } // build 等非测量调用
      const i = roundIndexOf(pkg)
      const r = pickAt(i, execResults[pkg]) ?? { status: 0, stdout: '', stderr: '' }
      if (r.status === 0 && junitByPkg[pkg] !== undefined) {
        const jt = pickAt(i, junitByPkg[pkg])
        if (jt !== null && jt !== undefined) disk.set(junitRelPathForPkg(pkg), { text: jt, mtime: opts.junitMtime ?? nowMs() })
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
    loadAvg: () => (opts.loadavgQueue?.length ? opts.loadavgQueue.shift() : (opts.loadavg ?? '{ 1.23 2.34 3.45 }')),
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
  it('files = testsuite 元素数，fileSeconds = name→time，suiteSeconds = 求和', () => {
    const r = parseJunitXml(junitXml([['test/a.test.ts', '1.5'], ['test/b.test.ts', '2.25']]))
    expect(r.files).toBe(2)
    expect(r.fileSeconds).toEqual({ 'test/a.test.ts': 1.5, 'test/b.test.ts': 2.25 })
    expect(r.suiteSeconds).toBe(3.75)
  })
  it('缺 time 属性按 0 计；零 testsuite = null（解析失败）', () => {
    const r = parseJunitXml('<testsuites><testsuite name="a"></testsuite></testsuites>')
    expect(r.fileSeconds.a).toBe(0)
    expect(parseJunitXml('<testsuites></testsuites>')).toBeNull()
  })
  it('<testsuites> 根元素不被误计（\\b 词边界保护）', () => {
    expect(parseJunitXml(junitXml([['a', '1']])).files).toBe(1)
  })
})

describe('load1FromLoadavg / load5FromLoadavg', () => {
  it('darwin sysctl 与 linux /proc/loadavg 形态都解析；垃圾输入 null', () => {
    expect(load1FromLoadavg('{ 3.45 6.78 9.01 }')).toBe(3.45)
    expect(load1FromLoadavg('0.05 0.15 0.10 2/50 1234')).toBe(0.05)
    expect(load1FromLoadavg('garbage')).toBeNull()
    expect(load1FromLoadavg(null)).toBeNull()
    expect(load5FromLoadavg('{ 3.45 6.78 9.01 }')).toBe(6.78)
    expect(load5FromLoadavg('0.05 0.15 0.10 2/50 1234')).toBe(0.15)
    expect(load5FromLoadavg('garbage')).toBeNull()
    expect(load5FromLoadavg('1.00')).toBeNull()
    expect(load5FromLoadavg(null)).toBeNull()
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

describe('judgePackage：阈值体系 v2.1', () => {
  const baseline = () => ({
    files: 6,
    fileSeconds: { 'test/a.test.ts': { median: 10, range: 0.1 }, 'test/b.test.ts': { median: 2, range: 1 } },
    suiteSeconds: 30,
    suiteRange: 0.3,
    wallSeconds: { median: 40, range: 1 },
  })
  const current = (over = {}) => ({
    files: 6,
    fileSeconds: { 'test/a.test.ts': 10, 'test/b.test.ts': 2 },
    suiteSeconds: 30,
    wallSeconds: 0,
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
  it('fileSeconds 红线：delta > max(0.05s, 3×range, 25%×median)（a 阈值 2.5s：+2.4 阈内、+2.6 红）', () => {
    const ok = judgePackage(current({ fileSeconds: { 'test/a.test.ts': 12.4, 'test/b.test.ts': 2 } }), baseline())
    expect(ok.status).toBe('PASS')
    const bad = judgePackage(current({ fileSeconds: { 'test/a.test.ts': 12.6, 'test/b.test.ts': 2 } }), baseline())
    expect(bad.status).toBe('FAIL')
    expect(bad.violations[0].message).toContain('test/a.test.ts')
    expect(bad.violations[0].message).not.toContain('test/b.test.ts')
  })
  it('小基线文件走 0.05s 地板；大 range 文件走 3×range 噪声倍数', () => {
    const tiny = { files: 1, fileSeconds: { 'test/tiny.test.ts': { median: 0.1, range: 0 } }, suiteSeconds: 1, suiteRange: 0, wallSeconds: { median: 2, range: 0.2 } }
    expect(judgePackage({ files: 1, fileSeconds: { 'test/tiny.test.ts': 0.16 }, suiteSeconds: 1, wallSeconds: 2 }, tiny).status).toBe('FAIL')
    const noisy = { files: 1, fileSeconds: { 'test/n.test.ts': { median: 1, range: 1 } }, suiteSeconds: 40, suiteRange: 0, wallSeconds: { median: 2, range: 0.2 } }
    expect(judgePackage({ files: 1, fileSeconds: { 'test/n.test.ts': 3.9 }, suiteSeconds: 40, wallSeconds: 2 }, noisy).status).toBe('PASS')
    expect(judgePackage({ files: 1, fileSeconds: { 'test/n.test.ts': 4.2 }, suiteSeconds: 40, wallSeconds: 2 }, noisy).status).toBe('FAIL')
  })
  it('包级聚合：单文件均在阈内、正向 delta 之和 > max(2s, 2×suiteRange, 10%×suiteSeconds) → 红', () => {
    // a/b 各 +1.6：a 阈 2.5 阈内、b 阈 3 阈内；和 3.2 > max(2, 0.6, 3) = 3 → FAIL
    const agg = judgePackage(current({ fileSeconds: { 'test/a.test.ts': 11.6, 'test/b.test.ts': 3.6 } }), baseline())
    expect(agg.status).toBe('FAIL')
    expect(agg.violations.some((v) => v.message.includes('包级聚合'))).toBe(true)
    // suiteRange 大（噪声大）→ 阈值抬到 4 → 同样 sum 3.2 不判红
    const calm = judgePackage(current({ fileSeconds: { 'test/a.test.ts': 11.6, 'test/b.test.ts': 3.6 } }), { ...baseline(), suiteRange: 2 })
    expect(calm.status).toBe('PASS')
  })
  it('wallSeconds 棘轮：delta > max(0.5s, 2×wallRange, 15%×wallMedian)（基线 40±1 → 阈 6s）', () => {
    expect(judgePackage(current({ wallSeconds: 46 }), baseline()).status).toBe('PASS')
    const bad = judgePackage(current({ wallSeconds: 46.5 }), baseline())
    expect(bad.status).toBe('FAIL')
    expect(bad.violations.some((v) => v.message.includes('wallSeconds'))).toBe(true)
  })
  it('新文件时间和：快照无记录文件的 median 之和 > max(2s, 10%×suiteSeconds) → 红（files 恰 +1 时）', () => {
    const ok = judgePackage(current({ files: 7, fileSeconds: { 'test/a.test.ts': 10, 'test/b.test.ts': 2, 'test/new.test.ts': 2.6 } }), baseline())
    expect(ok.status).toBe('PASS')
    const bad = judgePackage(current({ files: 7, fileSeconds: { 'test/a.test.ts': 10, 'test/b.test.ts': 2, 'test/new.test.ts': 3.5 } }), baseline())
    expect(bad.status).toBe('FAIL')
    expect(bad.violations.some((v) => v.message.includes('新文件时间和'))).toBe(true)
  })
  it('基线缺 wallSeconds 字段时跳过墙钟检查（防御 v2 前过渡条目）', () => {
    const noWall = baseline()
    delete noWall.wallSeconds
    expect(judgePackage(current({ wallSeconds: 999 }), noWall).status).toBe('PASS')
  })
})

describe('collectNumericRaises：--check-snapshot 数值上调收集', () => {
  it('只比较两侧都存在的键；数值上调逐路径列出；下调/新键不算', () => {
    const ref = { files: 6, fileSeconds: { a: { median: 1, range: 0.1 } }, wallSeconds: { median: 5, range: 1 } }
    const cur = { files: 4, fileSeconds: { a: { median: 2, range: 0.05 }, fresh: { median: 9, range: 0 } }, wallSeconds: { median: 6, range: 1.5 }, added: {} }
    const raises = collectNumericRaises(ref, cur)
    const paths = raises.map((r) => r.path)
    expect(paths).toContain('fileSeconds.a.median')
    expect(paths).toContain('wallSeconds.median')
    expect(paths).toContain('wallSeconds.range') // 1 → 1.5 上调（range 抬阈值，同属放宽向）
    expect(paths).not.toContain('files') // 下调
    expect(paths.some((p) => p.includes('fresh'))).toBe(false) // 新键不比较
    expect(raises.find((r) => r.path === 'fileSeconds.a.median')).toEqual({ path: 'fileSeconds.a.median', ref: 1, cur: 2 })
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
  it('schemaVersion 非 2（v1 快照）→ 整体 SKIP「待重校准」', () => {
    const v1 = calibratedSnapshot({ _meta: { schemaVersion: 1, machineClass: 'Mac15,12', loadBand: 15, updates: [] } })
    const { deps } = fakeDeps({ snapshot: v1 })
    const { exitCode, lines } = runGrowthGate(deps, gateArgs())
    expect(exitCode).toBe(0)
    expect(lines.join('\n')).toContain('schema v1 待重校准')
  })
  it('机器型号不一致 → SKIP', () => {
    const { deps } = fakeDeps({ snapshot: calibratedSnapshot(), hwModel: 'Mac16,1' })
    const { exitCode, lines } = runGrowthGate(deps, gateArgs())
    expect(exitCode).toBe(0)
    expect(lines.join('\n')).toContain('机器型号不一致')
  })
  it('1 分钟负载超带 → SKIP（等安静窗重跑）；负载未知同样 SKIP', () => {
    const over = fakeDeps({ snapshot: calibratedSnapshot(), loadavg: '{ 20.00 5.00 2.00 }' })
    expect(runGrowthGate(over.deps, gateArgs()).lines.join('\n')).toContain('负载超出快照带宽')
    const unknown = fakeDeps({ snapshot: calibratedSnapshot(), loadavg: 'garbage' })
    expect(runGrowthGate(unknown.deps, gateArgs()).lines.join('\n')).toContain('load1=未知')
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
      fileSeconds: { 'src/core.test.ts': { median: 1, range: 0.1 } },
      suiteSeconds: 1,
      suiteRange: 0.1,
      wallSeconds: { median: 3, range: 0.5 },
      measuredAt: 'T',
    }
    calibrated.packages['apps/electron'] = {
      files: 1,
      fileSeconds: { 'main/a.test.ts': { median: 1, range: 0.1 } },
      suiteSeconds: 1,
      suiteRange: 0.1,
      wallSeconds: { median: 3, range: 0.5 },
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

  it('三点 diff：--base 显式 ref 时先 merge-base 再对基点 sha 两点 diff（落后分支不整线触发）', () => {
    const { deps, calls } = fakeDeps(singlePkgOpts())
    const { exitCode } = runGrowthGate(deps, gateArgs({ base: 'dev-0.13.7' }))
    expect(exitCode).toBe(0)
    expect(calls.git[0]).toEqual(['merge-base', 'dev-0.13.7', 'HEAD'])
    expect(calls.git[1]).toEqual(['diff', '--name-only', 'c0ffee0'])
    expect(calls.exec[0].args).toEqual(['--filter', './packages/runtime', 'run', 'test'])
  })
  it('依赖反向闭包：改 packages/core helper → core + 消费链 runtime/electron 全部测量', () => {
    const { deps, calls } = fakeDeps(closureOpts())
    const { exitCode, lines } = runGrowthGate(deps, gateArgs())
    expect(exitCode).toBe(0)
    const measuredPkgs = calls.exec.map((c) => c.args[1]).sort()
    expect(measuredPkgs).toEqual(['./apps/electron', './packages/core', './packages/runtime'])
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
    expect(calls.exec.map((c) => c.args[1]).sort()).toEqual(['./packages/renderer', './packages/runtime'])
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
      expect(calls.exec.map((c) => c.args[1])).toEqual(['./packages/runtime'])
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
    expect(calls.exec[0].args).toEqual(['--filter', './packages/runtime', 'run', 'test'])
  })
  it('files 恰 +1 → PASS exit 0 + WARN 并簇提示（新文件时间和 2.5s 在阈 3s 内）', () => {
    const suites = [['test/a.test.ts', '10'], ['test/b.test.ts', '2'], ...Array.from({ length: 5 }, (_, i) => [`test/new${i}.test.ts`, '0.5'])]
    const { deps } = fakeDeps(singlePkgOpts({ junitByPkg: { 'packages/runtime': junitXml(suites) } }))
    const { exitCode, lines } = runGrowthGate(deps, gateArgs())
    expect(exitCode).toBe(0)
    expect(lines.join('\n')).toContain('建议后续新增并入既有文件')
  })
  it('同文件用例膨胀（fileSeconds 超阈）→ FAIL，清单含文件名与基线 median/range', () => {
    const { deps } = fakeDeps(singlePkgOpts({ diffFiles: ['packages/runtime/test/a.test.ts'], junitByPkg: { 'packages/runtime': junitXml([['test/a.test.ts', '12.6'], ['test/b.test.ts', '2']]) } }))
    const { exitCode, lines } = runGrowthGate(deps, gateArgs())
    expect(exitCode).toBe(1)
    expect(lines.join('\n')).toContain('test/a.test.ts')
    expect(lines.join('\n')).toContain('同文件')
  })
  it('包级聚合（分散小加量）→ FAIL exit 1', () => {
    const snap = calibratedSnapshot()
    snap.packages['packages/runtime'].fileSeconds['test/b.test.ts'] = { median: 2, range: 1 }
    const { deps } = fakeDeps(singlePkgOpts({ snapshot: snap, junitByPkg: { 'packages/runtime': junitXml([['test/a.test.ts', '11.6'], ['test/b.test.ts', '3.6']]) } }))
    const { exitCode, lines } = runGrowthGate(deps, gateArgs())
    expect(exitCode).toBe(1)
    expect(lines.join('\n')).toContain('包级聚合')
  })
  it('wallSeconds 棘轮 → FAIL（门自测墙钟，步进时钟产生 8s wall，基线 5±1 阈 2s）', () => {
    const { deps } = fakeDeps(singlePkgOpts({ nowMs: (c) => c + 4000 }))
    const { exitCode, lines } = runGrowthGate(deps, gateArgs())
    expect(exitCode).toBe(1)
    expect(lines.join('\n')).toContain('wallSeconds')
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
  it('spawn 异常（ENOBUFS 形态）→ FAIL 指向 maxBuffer/PATH 根因', () => {
    const { deps } = fakeDeps(singlePkgOpts({ execResults: { 'packages/runtime': { status: 0, error: new Error('spawn pnpm ENOBUFS'), stdout: '', stderr: '' } } }))
    const { exitCode, lines } = runGrowthGate(deps, gateArgs())
    expect(exitCode).toBe(1)
    expect(lines.join('\n')).toContain('ENOBUFS')
    expect(lines.join('\n')).toContain('maxBuffer')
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
      _meta: { schemaVersion: 2, machineClass: 'Mac15,12', loadBand: 15, skipPkgs: ['packages/runtime'], updates: [] },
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
      _meta: { schemaVersion: 2, machineClass: 'Mac15,12', loadBand: 15, skipPkgs: ['packages/runtime'], updates: [] },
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
    expect(snap.packages['packages/runtime'].fileSeconds['test/f0.test.ts']).toEqual({ median: 1, range: 0 })
    expect(snap.packages['packages/runtime'].wallSeconds).toEqual({ median: 0, range: 0 })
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
      _meta: { schemaVersion: 2, machineClass: 'Mac15,12', loadBand: 15, skipPkgs: ['packages/runtime'], updates: [] },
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

describe('median / round3 / aggregateRounds：校准聚合（v2 含 wallSeconds 与各极差）', () => {
  it('median：奇数取中值、偶数取中间两值均值；round3 三位小数', () => {
    expect(median([3, 1, 2])).toBe(2)
    expect(median([4, 1, 3, 2])).toBe(2.5)
    expect(round3(1.23456)).toBe(1.235)
    expect(round3(0.1 + 0.2)).toBe(0.3)
  })
  it('aggregateRounds：files/suiteSeconds/wallSeconds 取中位数、各极差落条目、fileSeconds 只收全轮次文件', () => {
    const rounds = [
      { files: 2, fileSeconds: { 'a.test.ts': 1.0, 'b.test.ts': 2.0, 'flaky.test.ts': 9.9 }, suiteSeconds: 3.0, wallSeconds: 10 },
      { files: 2, fileSeconds: { 'a.test.ts': 1.4, 'b.test.ts': 2.0 }, suiteSeconds: 3.4, wallSeconds: 11 },
      { files: 3, fileSeconds: { 'a.test.ts': 1.6, 'b.test.ts': 2.2, 'new.test.ts': 0.5 }, suiteSeconds: 3.8, wallSeconds: 12 },
    ]
    const agg = aggregateRounds(rounds)
    expect(agg.files).toBe(2)
    expect(agg.fileSeconds).toEqual({ 'a.test.ts': { median: 1.4, range: 0.6 }, 'b.test.ts': { median: 2, range: 0.2 } }) // flaky/new 不全轮次 → 不入表
    expect(agg.suiteSeconds).toBe(3.4)
    expect(agg.suiteRange).toBe(0.8)
    expect(agg.wallSeconds).toEqual({ median: 11, range: 2 })
  })
  it('aggregateRounds：单轮输入退化为该轮原值（各极差 0）', () => {
    const agg = aggregateRounds([{ files: 5, fileSeconds: { x: 1.234 }, suiteSeconds: 2.5, wallSeconds: 7 }])
    expect(agg).toEqual({ files: 5, fileSeconds: { x: { median: 1.234, range: 0 } }, suiteSeconds: 2.5, suiteRange: 0, wallSeconds: { median: 7, range: 0 } })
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

describe('runCalibration：校准状态机（schema v2）', () => {
  it('占位快照全流程：逐包连测聚合写盘，_meta 完整（schemaVersion/machineClass/loadBand/calibratedAt/rounds），v1 noise 段摘除', () => {
    const { deps, disk, calls } = fakeDeps({
      snapshot: pendingSnapshot({ _meta: { machineClass: 'PENDING-CALIBRATION', loadBand: null, noise: { suiteSecondsFloor: 5 }, updates: [] } }),
      dirs: { packages: ['alpha', 'beta'] },
      pkgScripts: ['packages/alpha', 'packages/beta'],
      junitByPkg: {
        'packages/alpha': [junitXml([['t/a.test.ts', '1.0'], ['t/b.test.ts', '2.0']]), junitXml([['t/a.test.ts', '1.4'], ['t/b.test.ts', '2.0']]), junitXml([['t/a.test.ts', '1.6'], ['t/b.test.ts', '2.2']])],
        'packages/beta': junitXml([['t/c.test.ts', '1.0']]),
      },
      env: { TAIJI_TEST_INTEGRATION: '1', KEEP: 'yes' },
    })
    const { exitCode, lines } = runCalibration(deps, calArgs({ rounds: 3 }))
    expect(exitCode).toBe(0)
    const text = lines.join('\n')
    expect(text).toMatch(STATUS_RE)
    expect(text).toContain('status=PASS')
    expect(text).toContain('剥离') // 收集集合改变器剥离 WARN
    // 同包背靠背、包间串行：alpha ×3 → beta ×3
    expect(calls.exec.map((c) => c.args[1])).toEqual(['./packages/alpha', './packages/alpha', './packages/alpha', './packages/beta', './packages/beta', './packages/beta'])
    expect(calls.exec[0].env.TAIJI_TEST_INTEGRATION).toBeUndefined()
    expect(calls.exec[0].env.KEEP).toBe('yes')
    const snap = snapshotOnDisk(disk)
    expect(snap._meta.schemaVersion).toBe(2)
    expect(snap._meta.machineClass).toBe('Mac15,12')
    expect(snap._meta.loadBand).toBe(15)
    expect(snap._meta.calibratedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(snap._meta.rounds).toBe(3)
    expect(snap._meta.calibrationInProgress).toBeUndefined()
    expect(snap._meta.noise).toBeUndefined() // v1 遗留段整体摘除
    expect(snap._meta.skipPkgs).toEqual([])
    expect(snap.packages['packages/alpha']).toEqual({
      files: 2,
      fileSeconds: { 't/a.test.ts': { median: 1.4, range: 0.6 }, 't/b.test.ts': { median: 2, range: 0.2 } },
      suiteSeconds: 3.4,
      suiteRange: 0.8,
      wallSeconds: { median: 0, range: 0 },
      measuredAt: expect.any(String),
    })
    expect(snap.packages['packages/beta']).toMatchObject({ files: 1, suiteSeconds: 1, suiteRange: 0 })
  })
  it('rounds 缺省 10（墙钟抖动大，3 样本极差不成立）', () => {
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
    expect(calls.exec.filter((c) => c.args.includes('run')).length).toBe(5) // alpha×3 + beta×2，第 2 轮失败即停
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
      _meta: { machineClass: 'PENDING-CALIBRATION', loadBand: null, skipPkgs: ['packages/gone'], updates: [], rounds: 3, calibrationInProgress: true },
      packages: { 'packages/alpha': { files: 2, fileSeconds: { 't/a.test.ts': { median: 1, range: 0 } }, suiteSeconds: 1.5, suiteRange: 0, wallSeconds: { median: 5, range: 1 }, measuredAt: 'T0' } },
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
    expect(calls.exec.map((c) => c.args[1])).toEqual(['./packages/beta', './packages/beta', './packages/beta']) // alpha 有基线、gone 已 skip：都不重测
    const snap = snapshotOnDisk(disk)
    expect(snap._meta.machineClass).toBe('Mac15,12')
    expect(snap._meta.calibrationInProgress).toBeUndefined()
    expect(snap._meta.skipPkgs).toEqual(['packages/gone'])
    expect(snap.packages['packages/alpha'].measuredAt).toBe('T0') // 未重测，条目原样保留
    expect(snap.packages['packages/beta']).toMatchObject({ files: 1 })
  })
  it('续测轮数与已登记不一致 → exit 2；快照已校准 → exit 2 拒绝重跑；hw.model 读取失败 → exit 2', () => {
    const resumed = pendingSnapshot({ _meta: { machineClass: 'PENDING-CALIBRATION', loadBand: null, skipPkgs: [], updates: [], rounds: 3 }, packages: {} })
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
    expect(calls.exec.map((c) => c.args[1])).toEqual(['./packages/beta', './packages/beta'])
  })
  it('安静窗不满足（load1≥15 或 load5≥20）→ 开跑前停止 exit 1，零 exec', () => {
    const over1 = fakeDeps({ snapshot: pendingSnapshot(), dirs: { packages: ['alpha'] }, loadavg: '{ 16.00 5.00 2.00 }' })
    const r1 = runCalibration(over1.deps, calArgs())
    expect(r1.exitCode).toBe(1)
    expect(r1.lines.join('\n')).toContain('安静窗不满足')
    expect(over1.calls.exec).toHaveLength(0)
    const over5 = fakeDeps({ snapshot: pendingSnapshot(), dirs: { packages: ['alpha'] }, loadavg: '{ 1.00 25.00 2.00 }' })
    const r2 = runCalibration(over5.deps, calArgs())
    expect(r2.exitCode).toBe(1)
    expect(over5.calls.exec).toHaveLength(0)
  })
  it('测量中途 load1 > 15 → 停止 exit 1，中间态落盘（PENDING 占位 + calibrationInProgress）', () => {
    const { deps, disk, calls } = fakeDeps({
      snapshot: pendingSnapshot(),
      dirs: { packages: ['alpha'] },
      pkgScripts: ['packages/alpha'],
      loadavgQueue: ['{ 5.00 4.00 3.00 }', '{ 25.00 4.00 3.00 }'],
    })
    const { exitCode, lines } = runCalibration(deps, calArgs())
    expect(exitCode).toBe(1)
    expect(lines.join('\n')).toContain('负载升高')
    expect(calls.exec).toHaveLength(0) // 护栏在测量前
    const snap = snapshotOnDisk(disk)
    expect(snap._meta.machineClass).toBe('PENDING-CALIBRATION')
    expect(snap._meta.calibrationInProgress).toBe(true)
    expect(snap._meta.rounds).toBe(10)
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
    expect(calls.exec.slice(1).map((c) => c.args[1])).toEqual(['./packages/pi-subagent-cli', './packages/pi-subagent-cli', './packages/pi-subagent-cli'])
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
      _meta: { machineClass: 'PENDING-CALIBRATION', loadBand: null, skipPkgs: [], updates: [], rounds: 3, calibrationInProgress: true },
      packages: { 'packages/alpha': { files: 1, fileSeconds: { 't/a.test.ts': { median: 1, range: 0 } }, suiteSeconds: 1, suiteRange: 0, wallSeconds: { median: 2, range: 0 }, measuredAt: 'T0' } },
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
    raised.packages['packages/runtime'].wallSeconds = { median: 50, range: 1 }
    const f = fakeDeps({ snapshot: raised, refSnapshot: calibratedSnapshot() })
    const { exitCode, lines } = runSnapshotCheck(f.deps, { base: 'HEAD~1' })
    expect(exitCode).toBe(1)
    const text = lines.join('\n')
    expect(text).toContain('未留痕上调')
    expect(text).toContain('packages/runtime files：6 → 9')
    expect(text).toContain('wallSeconds.median：5 → 50')
    expect(text).toMatch(STATUS_RE)
  })
  it("keys 含 '*' 视为全量重校准放行", () => {
    const raised = calibratedSnapshot()
    raised.packages['packages/runtime'].files = 9
    raised.packages['packages/renderer'].suiteSeconds = 99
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
    cur.packages['packages/newpkg'] = { files: 99, fileSeconds: {}, suiteSeconds: 99, suiteRange: 0, wallSeconds: { median: 99, range: 0 } }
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
    lowered.packages['packages/renderer'].fileSeconds['src/x.test.ts'].median = 4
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
