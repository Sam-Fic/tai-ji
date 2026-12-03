/**
 * test-growth-gate.mjs 单测：增长判定 / accept 状态机 / junit 解析与 stale 检测 /
 * 环境前置 SKIP 分支 / env 污染剥离 / 选包与共享输入全包触发。
 *
 * deps 全量注入 fake（内存 disk，不写真仓库文件）；junit 由 fake exec 按包写入 disk，
 * mtime 可配（stale 用例 = mtime 早于本轮起点）。
 */
import { describe, it, expect } from 'vitest'
import {
  SNAPSHOT_REL,
  STATUS_RE,
  parseArgs,
  packageForFile,
  junitRelPathForPkg,
  parseJunitXml,
  load1FromLoadavg,
  load5FromLoadavg,
  median,
  round3,
  aggregateRounds,
  discoverTestPkgs,
  judgePackage,
  tightenEntry,
  detectRaise,
  runGrowthGate,
  runCalibration,
} from '../test-growth-gate.mjs'

const NOW = 1_000_000

/** 已校准快照基态（PENDING 占位与标定缺失分支在各自用例内覆写）。 */
function calibratedSnapshot(overrides = {}) {
  return {
    _meta: { machineClass: 'Mac15,12', loadBand: 15, noise: { suiteSecondsFloor: 5 }, updates: [] },
    packages: {
      'packages/runtime': {
        files: 6,
        fileSeconds: { 'test/a.test.ts': 10, 'test/b.test.ts': 2 },
        suiteSeconds: 30,
        measuredAt: '2026-12-01T00:00:00.000Z',
      },
      'packages/renderer': {
        files: 12,
        fileSeconds: { 'src/x.test.ts': 5 },
        suiteSeconds: 20,
        measuredAt: '2026-12-01T00:00:00.000Z',
      },
    },
    ...overrides,
  }
}

/** 未校准占位快照（校准轮输入基态；中间态续测场景在用例内覆写）。 */
function pendingSnapshot(overrides = {}) {
  return {
    _meta: { machineClass: 'PENDING-CALIBRATION', loadBand: null, noise: { suiteSecondsFloor: 5 }, updates: [] },
    packages: {},
    ...overrides,
  }
}

/** runCalibration 参数基态（calibrate 模式；rounds/only 在用例内覆写）。 */
function calArgs(overrides = {}) {
  return { base: null, accept: false, reason: null, acceptKeys: null, calibrate: true, rounds: 3, only: null, ...overrides }
}

function junitXml(suites) {
  return `<testsuites>\n${suites.map(([name, time]) => `  <testsuite name="${name}" tests="2" failures="0" errors="0" time="${time}"></testsuite>`).join('\n')}\n</testsuites>\n`
}

/**
 * 内存 fake deps。junitByPkg：pkg → junit 文本或「逐轮文本数组」（fake exec status 0 时按
 * junitRelPathForPkg 写入 disk，mtime = junitMtime ?? NOW，第 i 次调用取数组第 i 项）；
 * execResults：pkg → 结果对象或「逐轮结果数组」同理覆写；dirs：前缀族 → 子目录名列表
 * （校准清单发现用）。在 junitByPkg / execResults / pkgScripts 里出现过的包视为带 test
 * script 的 package.json（pkgScripts 显式补充「有 script 但跑完不落 junit」的用例）。
 */
function fakeDeps(opts = {}) {
  const disk = new Map() // rel → { text, mtime }
  const calls = { exec: [], git: [] }
  if (opts.snapshot !== undefined) disk.set(SNAPSHOT_REL, { text: JSON.stringify(opts.snapshot, null, 2), mtime: 100 })
  const junitByPkg = opts.junitByPkg ?? {}
  const execResults = opts.execResults ?? {}
  const pkgScripts = new Set([...(opts.pkgScripts ?? []), ...Object.keys(junitByPkg), ...Object.keys(execResults)])
  const now = opts.nowMs ?? NOW
  const execCounts = {}
  const roundIndexOf = (pkg) => (execCounts[pkg] = (execCounts[pkg] ?? 0) + 1) - 1
  const pickAt = (i, spec) => (Array.isArray(spec) ? spec[Math.min(i, spec.length - 1)] : spec)
  const deps = {
    root: '/fake-root',
    git: (args) => {
      calls.git.push(args)
      const key = args.join(' ')
      if (key.startsWith('diff --name-only')) return `${(opts.diffFiles ?? []).join('\n')}\n`
      if (key === 'merge-base github/main HEAD') return 'c0ffee0\n'
      throw new Error(`fake git: no route for ${key}`)
    },
    exec: (cmd, args, relCwd, env) => {
      calls.exec.push({ cmd, args, env })
      const pkg = cmd === 'pnpm' ? args.join(' ').match(/^--filter \.\/(.+) run test$/)?.[1] : null
      if (!pkg) return { status: 0, stdout: '', stderr: '' } // build 等非测量调用
      const i = roundIndexOf(pkg)
      const r = pickAt(i, execResults[pkg]) ?? { status: 0, stdout: '', stderr: '' }
      if (r.status === 0 && junitByPkg[pkg] !== undefined) {
        disk.set(junitRelPathForPkg(pkg), { text: pickAt(i, junitByPkg[pkg]), mtime: opts.junitMtime ?? now })
      }
      return r
    },
    readJson: (rel) => {
      const pkgDir = rel.match(/^(.+)\/package\.json$/)?.[1]
      if (pkgDir && pkgScripts.has(pkgDir)) return { scripts: { test: 'vitest run' } }
      const e = disk.get(rel)
      if (!e) return null
      try {
        return JSON.parse(e.text)
      } catch {
        return null
      }
    },
    readText: (rel) => disk.get(rel)?.text ?? null,
    writeText: (rel, text) => disk.set(rel, { text, mtime: now }),
    rmFile: (rel) => disk.delete(rel),
    mtimeMs: (rel) => disk.get(rel)?.mtime ?? null,
    nowMs: () => now,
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
  it('默认值与完整组合解析', () => {
    expect(parseArgs([])).toEqual({ base: null, accept: false, reason: null, acceptKeys: null, calibrate: false, rounds: 3, only: null })
    expect(parseArgs(['--base', 'dev-0.13.7', '--accept', '--reason', 'x', '--accept-keys', 'packages/runtime, packages/renderer'])).toEqual({
      base: 'dev-0.13.7',
      accept: true,
      reason: 'x',
      acceptKeys: ['packages/runtime', 'packages/renderer'],
      calibrate: false,
      rounds: 3,
      only: null,
    })
  })
  it('--calibrate 组：rounds 缺省 3、only 拆分、合法性校验', () => {
    expect(parseArgs(['--calibrate'])).toMatchObject({ calibrate: true, rounds: 3, only: null })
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
    expect(() => parseArgs(['--rounds', '2'])).toThrow('--calibrate')
    expect(() => parseArgs(['--only', 'a'])).toThrow('--calibrate')
    expect(() => parseArgs(['--rounds'])).toThrow('--rounds')
  })
  it('组合约束 fail-fast（exit 2 语义）', () => {
    expect(() => parseArgs(['--accept-keys', 'a'])).toThrow('--accept')
    expect(() => parseArgs(['--reason', 'x'])).toThrow('--accept')
    expect(() => parseArgs(['--accept', '--accept-keys', 'a'])).toThrow('--reason')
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

describe('load1FromLoadavg', () => {
  it('darwin sysctl 与 linux /proc/loadavg 形态都取首个小数；垃圾输入 null', () => {
    expect(load1FromLoadavg('{ 3.45 6.78 9.01 }')).toBe(3.45)
    expect(load1FromLoadavg('0.05 0.15 0.10 2/50 1234')).toBe(0.05)
    expect(load1FromLoadavg('garbage')).toBeNull()
    expect(load1FromLoadavg(null)).toBeNull()
  })
})

describe('judgePackage：files / fileSeconds / suiteSeconds 判定', () => {
  const current = (over = {}) => ({
    files: 6,
    fileSeconds: { 'test/a.test.ts': 10, 'test/b.test.ts': 2 },
    suiteSeconds: 30,
    ...over,
  })
  const baseline = calibratedSnapshot().packages['packages/runtime']

  it('files +1 → PASS + WARN 提示并簇；files +2 → FAIL 且 fix 指引 accept 放宽', () => {
    const plus1 = judgePackage(current({ files: 7 }), baseline, { suiteSecondsFloor: 5 })
    expect(plus1.status).toBe('PASS')
    expect(plus1.warns.join(' ')).toContain('+1')
    const plus2 = judgePackage(current({ files: 8 }), baseline, { suiteSecondsFloor: 5 })
    expect(plus2.status).toBe('FAIL')
    expect(plus2.violations[0].message).toContain('+2')
    expect(plus2.violations[0].fix).toContain('--accept-keys')
  })
  it('fileSeconds：只比较两侧同名文件，delta > max(1s, 基线 20%) FAIL 并列清单', () => {
    // a 基线 10s 阈值 2s：10→12.5 FAIL；b 基线 2s 阈值 1s：2→2.5 阈内
    const r = judgePackage(current({ fileSeconds: { 'test/a.test.ts': 12.5, 'test/b.test.ts': 2.5 } }), baseline, { suiteSecondsFloor: 5 })
    expect(r.status).toBe('FAIL')
    expect(r.violations[0].message).toContain('test/a.test.ts')
    expect(r.violations[0].message).not.toContain('test/b.test.ts')
    // a 10→11.5（delta 1.5 < 2 阈值）→ PASS
    const ok = judgePackage(current({ fileSeconds: { 'test/a.test.ts': 11.5, 'test/b.test.ts': 2.5 } }), baseline, { suiteSecondsFloor: 5 })
    expect(ok.status).toBe('PASS')
  })
  it('小基线文件的阈值下限 1s 生效（基线 0.4s，delta 1.1s 即 FAIL）', () => {
    const tiny = { files: 6, fileSeconds: { 'test/tiny.test.ts': 0.4 }, suiteSeconds: 1 }
    const r = judgePackage({ files: 6, fileSeconds: { 'test/tiny.test.ts': 1.5 }, suiteSeconds: 1 }, tiny, { suiteSecondsFloor: 5 })
    expect(r.status).toBe('FAIL')
  })
  it('current 独有文件不参与 fileSeconds 比较（只进 files 计数）；suiteSeconds 超噪声下限仅 WARN', () => {
    const r = judgePackage(
      current({ files: 7, fileSeconds: { 'test/a.test.ts': 10, 'test/b.test.ts': 2, 'test/new.test.ts': 3 }, suiteSeconds: 36 }),
      baseline,
      { suiteSecondsFloor: 5 },
    )
    expect(r.status).toBe('PASS')
    expect(r.warns.join(' ')).toContain('suiteSeconds')
  })
  it('快照无该包条目 → 首见新基线（PASS + WARN）', () => {
    const r = judgePackage(current(), null, { suiteSecondsFloor: 5 })
    expect(r.status).toBe('PASS')
    expect(r.isBaseline).toBe(true)
    expect(r.warns.join(' ')).toContain('新基线')
  })
})

describe('tightenEntry / detectRaise：accept 写入规则', () => {
  it('tighten 取 min；快照独有文件基线保留；current 独有文件不写入', () => {
    const baseline = { files: 6, fileSeconds: { a: 10, b: 2 }, suiteSeconds: 30 }
    const current = { files: 4, fileSeconds: { a: 8, c: 1 }, suiteSeconds: 25 }
    const out = tightenEntry(baseline, current, 'T')
    expect(out).toEqual({ files: 4, fileSeconds: { a: 8, b: 2 }, suiteSeconds: 25, measuredAt: 'T' })
  })
  it('detectRaise：files 或同名 fileSeconds 上调为 true；收紧为 false；suiteSeconds 不参与', () => {
    const baseline = { files: 6, fileSeconds: { a: 10 }, suiteSeconds: 30 }
    expect(detectRaise(baseline, { files: 7, fileSeconds: { a: 10 }, suiteSeconds: 40 })).toBe(true)
    expect(detectRaise(baseline, { files: 6, fileSeconds: { a: 10.5 }, suiteSeconds: 30 })).toBe(true)
    expect(detectRaise(baseline, { files: 6, fileSeconds: { a: 10, fresh: 3 }, suiteSeconds: 30 })).toBe(false)
    expect(detectRaise(baseline, { files: 5, fileSeconds: { a: 9 }, suiteSeconds: 28 })).toBe(false)
  })
})

describe('runGrowthGate：环境前置 SKIP 分支（不判红、不跑任何测量）', () => {
  it('快照缺失 → SKIP exit 0，零 exec', () => {
    const { deps, calls } = fakeDeps({})
    const { exitCode, lines } = runGrowthGate(deps, { base: 'x', accept: false, reason: null, acceptKeys: null })
    expect(exitCode).toBe(0)
    expect(lines.join('\n')).toMatch(STATUS_RE)
    expect(lines.join('\n')).toContain('status=SKIP')
    expect(lines.join('\n')).toContain('快照缺失')
    expect(calls.exec).toHaveLength(0)
  })
  it('machineClass = PENDING-CALIBRATION → SKIP「快照未校准」', () => {
    const { deps } = fakeDeps({ snapshot: calibratedSnapshot({ _meta: { machineClass: 'PENDING-CALIBRATION', loadBand: null, noise: {}, updates: [] } }) })
    const { exitCode, lines } = runGrowthGate(deps, { base: 'x', accept: false, reason: null, acceptKeys: null })
    expect(exitCode).toBe(0)
    expect(lines.join('\n')).toContain('快照未校准')
  })
  it('机器型号不一致 → SKIP', () => {
    const { deps } = fakeDeps({ snapshot: calibratedSnapshot(), hwModel: 'Mac16,1' })
    const { exitCode, lines } = runGrowthGate(deps, { base: 'x', accept: false, reason: null, acceptKeys: null })
    expect(exitCode).toBe(0)
    expect(lines.join('\n')).toContain('机器型号不一致')
  })
  it('1 分钟负载超带 → SKIP；负载未知（loadavg 读不到）同样 SKIP', () => {
    const over = fakeDeps({ snapshot: calibratedSnapshot(), loadavg: '{ 20.00 5.00 2.00 }' })
    expect(over.deps && runGrowthGate(over.deps, { base: 'x', accept: false, reason: null, acceptKeys: null }).lines.join('\n')).toContain('负载超出快照带宽')
    const unknown = fakeDeps({ snapshot: calibratedSnapshot(), loadavg: 'garbage' })
    expect(runGrowthGate(unknown.deps, { base: 'x', accept: false, reason: null, acceptKeys: null }).lines.join('\n')).toContain('load1=未知')
  })
  it('TAIJI_TEST_INTEGRATION / TAIJI_TEST_DOMAIN 从子进程 env 剥离并 WARN（不 SKIP）', () => {
    const snap = calibratedSnapshot()
    const runtimeJunit = junitXml([['test/a.test.ts', '10'], ['test/b.test.ts', '2']])
    const { deps, calls } = fakeDeps({
      snapshot: snap,
      diffFiles: ['packages/runtime/src/x.ts'],
      junitByPkg: { 'packages/runtime': runtimeJunit },
      env: { TAIJI_TEST_INTEGRATION: '1', TAIJI_TEST_DOMAIN: 'chat', KEEP: 'yes' },
    })
    const { exitCode, lines } = runGrowthGate(deps, { base: 'x', accept: false, reason: null, acceptKeys: null })
    expect(exitCode).toBe(0)
    expect(lines.join('\n')).toContain('剥离')
    expect(calls.exec[0].env.TAIJI_TEST_INTEGRATION).toBeUndefined()
    expect(calls.exec[0].env.TAIJI_TEST_DOMAIN).toBeUndefined()
    expect(calls.exec[0].env.KEEP).toBe('yes')
  })
})

describe('runGrowthGate：判定与测量失败路径', () => {
  it('files 增长 > +1 → FAIL exit 1，fix 带 accept 指引，快照不被改写', () => {
    const { deps, disk, calls } = fakeDeps({
      snapshot: calibratedSnapshot(),
      diffFiles: ['packages/runtime/src/x.ts'],
      junitByPkg: { 'packages/runtime': junitXml(Array.from({ length: 9 }, (_, i) => [`test/f${i}.test.ts`, '1'])) },
    })
    const { exitCode, lines } = runGrowthGate(deps, { base: 'x', accept: false, reason: null, acceptKeys: null })
    expect(exitCode).toBe(1)
    expect(lines.join('\n')).toContain('+3')
    expect(lines.join('\n')).toContain('--accept-keys')
    expect(snapshotOnDisk(disk).packages['packages/runtime'].files).toBe(6) // 无 accept、无首见 → 快照不改写
    expect(calls.exec[0].args).toEqual(['--filter', './packages/runtime', 'run', 'test'])
  })
  it('files 恰 +1 → PASS exit 0 + WARN 并簇提示', () => {
    const { deps } = fakeDeps({
      snapshot: calibratedSnapshot(),
      diffFiles: ['packages/runtime/src/x.ts'],
      junitByPkg: { 'packages/runtime': junitXml(Array.from({ length: 7 }, (_, i) => [`test/f${i}.test.ts`, '1'])) },
    })
    const { exitCode, lines } = runGrowthGate(deps, { base: 'x', accept: false, reason: null, acceptKeys: null })
    expect(exitCode).toBe(0)
    expect(lines.join('\n')).toContain('建议后续新增并入既有文件')
  })
  it('同文件用例膨胀（fileSeconds 超阈）→ FAIL，清单含文件名', () => {
    const { deps } = fakeDeps({
      snapshot: calibratedSnapshot(),
      diffFiles: ['packages/runtime/test/a.test.ts'],
      junitByPkg: { 'packages/runtime': junitXml([['test/a.test.ts', '13'], ['test/b.test.ts', '2']]) },
    })
    const { exitCode, lines } = runGrowthGate(deps, { base: 'x', accept: false, reason: null, acceptKeys: null })
    expect(exitCode).toBe(1)
    expect(lines.join('\n')).toContain('test/a.test.ts')
    expect(lines.join('\n')).toContain('同文件')
  })
  it('零收集包（vitest exit 1 + No test files found）→ 登记 skip 不判失败 exit 0', () => {
    const { deps } = fakeDeps({
      snapshot: calibratedSnapshot(),
      diffFiles: ['extensions/shared/file-lock/index.ts'],
      execResults: { 'extensions/shared/file-lock': { status: 1, stdout: 'No test files found, exiting with code 1', stderr: '' } },
      junitByPkg: {},
    })
    const { exitCode, lines } = runGrowthGate(deps, { base: 'x', accept: false, reason: null, acceptKeys: null })
    expect(exitCode).toBe(0)
    expect(lines.join('\n')).toContain('零收集')
  })
  it('junit stale（mtime < 本轮起点）→ FAIL 带恢复动作，防子集运行污染', () => {
    const { deps } = fakeDeps({
      snapshot: calibratedSnapshot(),
      diffFiles: ['packages/runtime/src/x.ts'],
      junitByPkg: { 'packages/runtime': junitXml([['test/a.test.ts', '10'], ['test/b.test.ts', '2']]) },
      junitMtime: 50, // 早于 NOW（本轮起点）
    })
    const { exitCode, lines } = runGrowthGate(deps, { base: 'x', accept: false, reason: null, acceptKeys: null })
    expect(exitCode).toBe(1)
    expect(lines.join('\n')).toContain('早于本轮起点')
    expect(lines.join('\n')).toContain('恢复')
  })
  it('spawn 异常（ENOBUFS 管道溢出形态，status 可能仍为 0）→ FAIL 指向 maxBuffer/PATH 根因', () => {
    const { deps } = fakeDeps({
      snapshot: calibratedSnapshot(),
      diffFiles: ['packages/runtime/src/x.ts'],
      execResults: { 'packages/runtime': { status: 0, error: new Error('spawn pnpm ENOBUFS'), stdout: '', stderr: '' } },
    })
    const { exitCode, lines } = runGrowthGate(deps, { base: 'x', accept: false, reason: null, acceptKeys: null })
    expect(exitCode).toBe(1)
    expect(lines.join('\n')).toContain('ENOBUFS')
    expect(lines.join('\n')).toContain('maxBuffer')
  })
  it('红灯轮（exit ≠ 0）即使留下完整 junit 也判 FAIL——失败轮不构成有效耗时证据', () => {
    const { deps } = fakeDeps({
      snapshot: calibratedSnapshot(),
      diffFiles: ['packages/runtime/src/x.ts'],
      junitByPkg: { 'packages/runtime': junitXml([['test/a.test.ts', '10'], ['test/b.test.ts', '2']]) },
      execResults: { 'packages/runtime': { status: 1, stdout: 'FAIL  some/test.ts > some case\nELIFECYCLE Test failed', stderr: '' } },
    })
    const { exitCode, lines } = runGrowthGate(deps, { base: 'x', accept: false, reason: null, acceptKeys: null })
    expect(exitCode).toBe(1)
    expect(lines.join('\n')).toContain('exit 1')
    expect(lines.join('\n')).toContain('不构成有效耗时证据')
    expect(lines.join('\n')).toContain('some case') // 输出尾部进报告，失败原因可操作
  })
  it('junit 缺失（跑完未落盘）→ FAIL；包无 test script → FAIL 带恢复动作', () => {
    const missing = fakeDeps({
      snapshot: calibratedSnapshot(),
      diffFiles: ['packages/runtime/src/x.ts'],
      pkgScripts: ['packages/runtime'], // 有 test script 但 exec 不落 junit
    })
    const r1 = runGrowthGate(missing.deps, { base: 'x', accept: false, reason: null, acceptKeys: null })
    expect(r1.exitCode).toBe(1)
    expect(r1.lines.join('\n')).toContain('缺失或早于本轮起点')
    const noScript = fakeDeps({
      snapshot: calibratedSnapshot(),
      diffFiles: ['resources/plugins/scheduler-manager/index.js'],
    })
    const r2 = runGrowthGate(noScript.deps, { base: 'x', accept: false, reason: null, acceptKeys: null })
    expect(r2.exitCode).toBe(1)
    expect(r2.lines.join('\n')).toContain('无 test script')
  })
  it('快照无该包条目 → 首见登记为基线（PASS + WARN + 写盘）', () => {
    const { deps, disk } = fakeDeps({
      snapshot: calibratedSnapshot(),
      diffFiles: ['packages/newpkg/src/x.ts'],
      junitByPkg: { 'packages/newpkg': junitXml([['t/a.test.ts', '1'], ['t/b.test.ts', '2']]) },
    })
    const { exitCode, lines } = runGrowthGate(deps, { base: 'x', accept: false, reason: null, acceptKeys: null })
    expect(exitCode).toBe(0)
    expect(lines.join('\n')).toContain('新基线')
    const snap = snapshotOnDisk(disk)
    expect(snap.packages['packages/newpkg']).toMatchObject({ files: 2, suiteSeconds: 3 })
    expect(snap.packages['packages/runtime'].files).toBe(6) // 既有条目不动
  })
  it('共享收集输入命中 → 快照内全包触发 + WARN；base 缺省走 merge-base 并 WARN 覆盖整条 dev 线', () => {
    const { deps, calls } = fakeDeps({
      snapshot: calibratedSnapshot(),
      diffFiles: ['docs/testing/domain-map.json'],
      junitByPkg: {
        'packages/runtime': junitXml([['test/a.test.ts', '10'], ['test/b.test.ts', '2']]),
        'packages/renderer': junitXml(Array.from({ length: 12 }, (_, i) => [`src/f${i}.test.ts`, '1'])),
      },
    })
    const { exitCode, lines } = runGrowthGate(deps, { base: null, accept: false, reason: null, acceptKeys: null })
    expect(exitCode).toBe(0)
    expect(lines.join('\n')).toContain('全包触发')
    expect(lines.join('\n')).toContain('覆盖整条 dev 线')
    const measuredPkgs = calls.exec.map((c) => c.args[1]).sort()
    expect(measuredPkgs).toEqual(['./packages/renderer', './packages/runtime'])
    expect(calls.git[0]).toEqual(['merge-base', 'github/main', 'HEAD'])
    expect(calls.git[1]).toEqual(['diff', '--name-only', 'c0ffee0'])
  })
})

describe('runGrowthGate：accept 状态机', () => {
  const baseOpts = (junitSuites) => ({
    snapshot: calibratedSnapshot(),
    diffFiles: ['packages/runtime/src/x.ts'],
    junitByPkg: { 'packages/runtime': junitXml(junitSuites) },
  })

  it('无 reason 上调被拒：exit 1、快照保持原值、updates 不变', () => {
    const { deps, disk } = fakeDeps(baseOpts(Array.from({ length: 8 }, (_, i) => [`test/f${i}.test.ts`, '1'])))
    const { exitCode, lines } = runGrowthGate(deps, { base: 'x', accept: true, reason: null, acceptKeys: null })
    expect(exitCode).toBe(1)
    expect(lines.join('\n')).toContain('拒绝')
    expect(lines.join('\n')).toContain('--reason')
    const snap = snapshotOnDisk(disk)
    expect(snap.packages['packages/runtime'].files).toBe(6) // 拒绝且无首见条目 → 快照保持原值
    expect(snap._meta.updates).toHaveLength(0)
  })
  it('无 reason 收紧成功：min 原则写盘（快照独有文件基线保留、current 独有文件不入）', () => {
    const { deps, disk } = fakeDeps(baseOpts([['test/a.test.ts', '8'], ['test/new.test.ts', '1']])) // 2 files < 6 且 a 收紧
    const { exitCode, lines } = runGrowthGate(deps, { base: 'x', accept: true, reason: null, acceptKeys: null })
    expect(exitCode).toBe(0)
    expect(lines.join('\n')).toContain('已收紧')
    const entry = snapshotOnDisk(disk).packages['packages/runtime']
    expect(entry.files).toBe(2)
    expect(entry.fileSeconds).toEqual({ 'test/a.test.ts': 8, 'test/b.test.ts': 2 })
    expect(entry.suiteSeconds).toBe(9)
  })
  it('带 reason + accept-keys 上调成功：条目写当前值、_meta.updates 追加 {date, reason, keys}、exit 0', () => {
    const { deps, disk } = fakeDeps(baseOpts(Array.from({ length: 9 }, (_, i) => [`test/f${i}.test.ts`, '1'])))
    const { exitCode, lines } = runGrowthGate(deps, { base: 'x', accept: true, reason: 'e2e 资产并入，用户裁决', acceptKeys: ['packages/runtime'] })
    expect(exitCode).toBe(0)
    expect(lines.join('\n')).toContain('留痕')
    const snap = snapshotOnDisk(disk)
    expect(snap.packages['packages/runtime'].files).toBe(9)
    expect(snap._meta.updates).toHaveLength(1)
    expect(snap._meta.updates[0].reason).toBe('e2e 资产并入，用户裁决')
    expect(snap._meta.updates[0].keys).toEqual(['packages/runtime'])
    expect(snap._meta.updates[0].date).toMatch(/^\d{4}-\d{2}-\d{2}$/)
  })
  it('accept-keys 未覆盖的违规包仍 FAIL：exit 1 且该包条目不被上调', () => {
    const opts = {
      snapshot: calibratedSnapshot(),
      diffFiles: ['packages/runtime/src/x.ts', 'packages/renderer/src/y.ts'],
      junitByPkg: {
        'packages/runtime': junitXml(Array.from({ length: 9 }, (_, i) => [`test/f${i}.test.ts`, '1'])),
        'packages/renderer': junitXml(Array.from({ length: 15 }, (_, i) => [`src/f${i}.test.ts`, '1'])),
      },
    }
    const { deps, disk } = fakeDeps(opts)
    const { exitCode } = runGrowthGate(deps, { base: 'x', accept: true, reason: '只放宽 runtime', acceptKeys: ['packages/runtime'] })
    expect(exitCode).toBe(1)
    const snap = snapshotOnDisk(disk)
    expect(snap.packages['packages/runtime'].files).toBe(9) // keys 内：上调写入
    expect(snap.packages['packages/renderer'].files).toBe(12) // keys 外：tighten 保持 min
  })
  it('keys 外包收紧写 min；首见包基线登记不受 accept 影响', () => {
    const opts = {
      snapshot: calibratedSnapshot(),
      diffFiles: ['packages/runtime/src/x.ts', 'packages/newpkg/src/x.ts'],
      junitByPkg: {
        'packages/runtime': junitXml([['test/a.test.ts', '8']]),
        'packages/newpkg': junitXml([['t/a.test.ts', '1']]),
      },
    }
    const { deps, disk } = fakeDeps(opts)
    const { exitCode } = runGrowthGate(deps, { base: 'x', accept: true, reason: 'runtime 用例并簇', acceptKeys: ['packages/runtime'] })
    expect(exitCode).toBe(0)
    const snap = snapshotOnDisk(disk)
    expect(snap.packages['packages/runtime'].files).toBe(1)
    expect(snap.packages['packages/newpkg'].files).toBe(1)
  })
})

describe('median / round3 / aggregateRounds：校准聚合', () => {
  it('median：奇数取中值、偶数取中间两值均值；round3 三位小数', () => {
    expect(median([3, 1, 2])).toBe(2)
    expect(median([4, 1, 3, 2])).toBe(2.5)
    expect(round3(1.23456)).toBe(1.235)
    expect(round3(0.1 + 0.2)).toBe(0.3)
  })
  it('aggregateRounds：files/suiteSeconds 取中位数、极差、fileSeconds 只收全部轮次都出现的文件', () => {
    const rounds = [
      { files: 2, fileSeconds: { 'a.test.ts': 1.0, 'b.test.ts': 2.0, 'flaky.test.ts': 9.9 }, suiteSeconds: 3.0 },
      { files: 2, fileSeconds: { 'a.test.ts': 1.4, 'b.test.ts': 2.0 }, suiteSeconds: 3.4 },
      { files: 3, fileSeconds: { 'a.test.ts': 1.6, 'b.test.ts': 2.2, 'new.test.ts': 0.5 }, suiteSeconds: 3.8 },
    ]
    const agg = aggregateRounds(rounds)
    expect(agg.files).toBe(2)
    expect(agg.fileSeconds).toEqual({ 'a.test.ts': 1.4, 'b.test.ts': 2.0 }) // flaky 只出现一轮、new 缺一轮 → 都不入表
    expect(agg.suiteSeconds).toBe(3.4)
    expect(agg.suiteSecondsRange).toBe(0.8)
  })
  it('aggregateRounds：单轮输入退化为该轮原值（极差 0）', () => {
    const agg = aggregateRounds([{ files: 5, fileSeconds: { x: 1.234 }, suiteSeconds: 2.5 }])
    expect(agg).toEqual({ files: 5, fileSeconds: { x: 1.234 }, suiteSeconds: 2.5, suiteSecondsRange: 0 })
  })
})

describe('load5FromLoadavg / discoverTestPkgs：校准辅助', () => {
  it('load5 取第二个小数；darwin 与 linux 形态同构；垃圾输入 null', () => {
    expect(load5FromLoadavg('{ 3.45 6.78 9.01 }')).toBe(6.78)
    expect(load5FromLoadavg('0.05 0.15 0.10 2/50 1234')).toBe(0.15)
    expect(load5FromLoadavg('garbage')).toBeNull()
    expect(load5FromLoadavg('1.00')).toBeNull()
    expect(load5FromLoadavg(null)).toBeNull()
  })
  it('discoverTestPkgs：只收带 test script 的包目录，跨前缀族排序', () => {
    const { deps } = fakeDeps({
      dirs: { packages: ['alpha', 'plain'], apps: ['electron'], 'extensions/shared': ['zz-lock'] },
      pkgScripts: ['packages/alpha', 'apps/electron', 'extensions/shared/zz-lock'], // plain 无登记（无 package.json）→ 排除
    })
    expect(discoverTestPkgs(deps)).toEqual(['apps/electron', 'extensions/shared/zz-lock', 'packages/alpha'])
    expect(discoverTestPkgs(fakeDeps({ dirs: {} }).deps)).toEqual([])
  })
})

describe('runCalibration：校准状态机', () => {
  it('占位快照全流程：逐包 3 连测聚合写盘，_meta 完整（machineClass/loadBand/calibratedAt/rounds/noise）', () => {
    const { deps, disk, calls } = fakeDeps({
      snapshot: pendingSnapshot(),
      dirs: { packages: ['alpha', 'beta'] },
      junitByPkg: {
        'packages/alpha': [junitXml([['t/a.test.ts', '1.0'], ['t/b.test.ts', '2.0']]), junitXml([['t/a.test.ts', '1.4'], ['t/b.test.ts', '2.0']]), junitXml([['t/a.test.ts', '1.6'], ['t/b.test.ts', '2.2']])],
        'packages/beta': junitXml([['t/c.test.ts', '1.0']]),
      },
      env: { TAIJI_TEST_INTEGRATION: '1', KEEP: 'yes' },
    })
    const { exitCode, lines } = runCalibration(deps, calArgs())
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
    expect(snap._meta.machineClass).toBe('Mac15,12')
    expect(snap._meta.loadBand).toBe(15)
    expect(snap._meta.calibratedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(snap._meta.rounds).toBe(3)
    expect(snap._meta.calibrationInProgress).toBeUndefined()
    expect(snap._meta.noise.suiteSecondsFloor).toBe(5)
    expect(snap._meta.noise.perPkgSuiteSecondsRange).toEqual({ 'packages/alpha': 0.8, 'packages/beta': 0 })
    expect(snap._meta.noise.observedMaxRange).toBe(0.8)
    expect(snap._meta.skipPkgs).toEqual([])
    expect(snap.packages['packages/alpha']).toMatchObject({ files: 2, fileSeconds: { 't/a.test.ts': 1.4, 't/b.test.ts': 2.0 }, suiteSeconds: 3.4 })
    expect(snap.packages['packages/beta']).toMatchObject({ files: 1, suiteSeconds: 1 })
  })
  it('零收集包：3 轮全 No test files found → skipPkgs 登记、不设基线、整轮仍 PASS', () => {
    const { deps, disk } = fakeDeps({
      snapshot: pendingSnapshot(),
      dirs: { packages: ['empty'] },
      execResults: { 'packages/empty': { status: 1, stdout: 'No test files found, exiting with code 1', stderr: '' } },
    })
    const { exitCode, lines } = runCalibration(deps, calArgs())
    expect(exitCode).toBe(0)
    expect(lines.join('\n')).toContain('零收集')
    const snap = snapshotOnDisk(disk)
    expect(snap._meta.skipPkgs).toEqual(['packages/empty'])
    expect(snap.packages).toEqual({})
    expect(snap._meta.noise.observedMaxRange).toBe(0)
    expect(snap._meta.machineClass).toBe('Mac15,12') // 纯 skip 也完成收尾
  })
  it('任一包某轮 FAIL → 停止 exit 1；已完成包落盘保留、machineClass 保持 PENDING 占位', () => {
    const { deps, disk, calls } = fakeDeps({
      snapshot: pendingSnapshot(),
      dirs: { packages: ['alpha', 'beta'] },
      junitByPkg: { 'packages/alpha': junitXml([['t/a.test.ts', '1']]), 'packages/beta': junitXml([['t/b.test.ts', '1.5']]) },
      execResults: { 'packages/beta': [{ status: 0, stdout: '', stderr: '' }, { status: 1, stdout: 'ELIFECYCLE Test failed. See above for details.', stderr: '' }] },
    })
    const { exitCode, lines } = runCalibration(deps, calArgs())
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
      junitByPkg: { 'packages/flaky': junitXml([['t/a.test.ts', '1']]) },
      execResults: { 'packages/flaky': [{ status: 0, stdout: '', stderr: '' }, { status: 1, stdout: 'No test files found, exiting with code 1', stderr: '' }] },
    })
    const { exitCode, lines } = runCalibration(deps, calArgs())
    expect(exitCode).toBe(1)
    expect(lines.join('\n')).toContain('收集集合不稳定')
  })
  it('续测：已有基线（含已登记 skip）的包跳过不重测；todo 为空直接收尾', () => {
    const resumed = pendingSnapshot({
      _meta: { machineClass: 'PENDING-CALIBRATION', loadBand: null, noise: { suiteSecondsFloor: 5, perPkgSuiteSecondsRange: { 'packages/alpha': 0.5 } }, skipPkgs: ['packages/gone'], updates: [], rounds: 3, calibrationInProgress: true },
      packages: { 'packages/alpha': { files: 2, fileSeconds: { 't/a.test.ts': 1 }, suiteSeconds: 1.5, measuredAt: 'T0' } },
    })
    const { deps, disk, calls } = fakeDeps({
      snapshot: resumed,
      dirs: { packages: ['alpha', 'beta', 'gone'] },
      pkgScripts: ['packages/alpha', 'packages/gone'], // alpha/gone 的 package.json 存在（发现可见），条目在快照 → 续测跳过
      junitByPkg: { 'packages/beta': junitXml([['t/b.test.ts', '2']]) },
    })
    const { exitCode, lines } = runCalibration(deps, calArgs())
    expect(exitCode).toBe(0)
    expect(lines.join('\n')).toContain('续测')
    expect(calls.exec.map((c) => c.args[1])).toEqual(['./packages/beta', './packages/beta', './packages/beta']) // alpha 有基线、gone 已 skip：都不重测，beta 补满 3 轮
    const snap = snapshotOnDisk(disk)
    expect(snap._meta.machineClass).toBe('Mac15,12')
    expect(snap._meta.calibrationInProgress).toBeUndefined()
    expect(snap._meta.noise.perPkgSuiteSecondsRange).toEqual({ 'packages/alpha': 0.5, 'packages/beta': 0 })
    expect(snap._meta.noise.observedMaxRange).toBe(0.5)
    expect(snap._meta.skipPkgs).toEqual(['packages/gone'])
    expect(snap.packages['packages/alpha'].measuredAt).toBe('T0') // 未重测，条目原样保留
  })
  it('续测轮数与已登记不一致 → exit 2；快照已校准 → exit 2 拒绝重跑；hw.model 读取失败 → exit 2', () => {
    const resumed = pendingSnapshot({ _meta: { machineClass: 'PENDING-CALIBRATION', loadBand: null, noise: {}, updates: [], rounds: 3 }, packages: {} })
    const r1 = runCalibration(fakeDeps({ snapshot: resumed, dirs: { packages: ['alpha'] } }).deps, calArgs({ rounds: 2 }))
    expect(r1.exitCode).toBe(2)
    expect(r1.lines.join('\n')).toContain('轮数')
    const r2 = runCalibration(fakeDeps({ snapshot: calibratedSnapshot(), dirs: { packages: ['alpha'] } }).deps, calArgs())
    expect(r2.exitCode).toBe(2)
    expect(r2.lines.join('\n')).toContain('已校准')
    const r3 = runCalibration(fakeDeps({ snapshot: pendingSnapshot(), hwModel: null }).deps, calArgs())
    expect(r3.exitCode).toBe(2)
    expect(r3.lines.join('\n')).toContain('hw.model')
  })
  it('--only 未知目录 → exit 2；--only 有效清单只测列出的包', () => {
    const unknown = fakeDeps({ snapshot: pendingSnapshot(), dirs: { packages: ['alpha'] } })
    const r1 = runCalibration(unknown.deps, calArgs({ only: ['packages/wat'] }))
    expect(r1.exitCode).toBe(2)
    expect(r1.lines.join('\n')).toContain('--only')
    const { deps, calls } = fakeDeps({
      snapshot: pendingSnapshot(),
      dirs: { packages: ['alpha', 'beta'] },
      junitByPkg: { 'packages/beta': junitXml([['t/b.test.ts', '1']]) },
    })
    const r2 = runCalibration(deps, calArgs({ only: ['packages/beta'] }))
    expect(r2.exitCode).toBe(0)
    expect(calls.exec.map((c) => c.args[1])).toEqual(['./packages/beta', './packages/beta', './packages/beta'])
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
      junitByPkg: { 'packages/alpha': junitXml([['t/a.test.ts', '1']]) }, // 清单可见；第 1 次测量前护栏即触发
      loadavgQueue: ['{ 5.00 4.00 3.00 }', '{ 25.00 4.00 3.00 }'],
    })
    const { exitCode, lines } = runCalibration(deps, calArgs())
    expect(exitCode).toBe(1)
    expect(lines.join('\n')).toContain('负载升高')
    expect(calls.exec).toHaveLength(0) // 护栏在测量前
    const snap = snapshotOnDisk(disk)
    expect(snap._meta.machineClass).toBe('PENDING-CALIBRATION')
    expect(snap._meta.calibrationInProgress).toBe(true)
    expect(snap._meta.rounds).toBe(3)
  })
  it('pi-subagent-cli 测前预构建一次（--filter 包名 build），随后才进 3 连测', () => {
    const { deps, calls } = fakeDeps({
      snapshot: pendingSnapshot(),
      dirs: { packages: ['pi-subagent-cli'] },
      junitByPkg: { 'packages/pi-subagent-cli': junitXml([['t/a.test.ts', '1']]) },
    })
    const { exitCode } = runCalibration(deps, calArgs())
    expect(exitCode).toBe(0)
    expect(calls.exec[0].args).toEqual(['--filter', '@zhushanwen/pi-subagent-cli', 'build'])
    expect(calls.exec.slice(1).map((c) => c.args[1])).toEqual(['./packages/pi-subagent-cli', './packages/pi-subagent-cli', './packages/pi-subagent-cli'])
  })
  it('--only 批测永不收尾：批次跑完保持 PENDING 占位 + calibrationInProgress（防半量快照启用判定）', () => {
    const { deps, disk } = fakeDeps({
      snapshot: pendingSnapshot(),
      dirs: { packages: ['alpha'] },
      junitByPkg: { 'packages/alpha': junitXml([['t/a.test.ts', '1']]) },
    })
    const { exitCode, lines } = runCalibration(deps, calArgs({ only: ['packages/alpha'] }))
    expect(exitCode).toBe(0)
    expect(lines.join('\n')).toContain('中间态')
    const snap = snapshotOnDisk(disk)
    expect(snap._meta.machineClass).toBe('PENDING-CALIBRATION')
    expect(snap._meta.calibrationInProgress).toBe(true)
    expect(snap._meta.rounds).toBe(3)
    expect(snap.packages['packages/alpha']).toMatchObject({ files: 1 }) // 测量结果已落盘
  })
  it('--only 批次无可测包 → 同样不收尾（全量续测收尾）', () => {
    const resumed = pendingSnapshot({
      _meta: { machineClass: 'PENDING-CALIBRATION', loadBand: null, noise: { suiteSecondsFloor: 5 }, updates: [], rounds: 3, calibrationInProgress: true },
      packages: { 'packages/alpha': { files: 1, fileSeconds: { 't/a.test.ts': 1 }, suiteSeconds: 1, measuredAt: 'T0' } },
    })
    const { deps, disk } = fakeDeps({
      snapshot: resumed,
      dirs: { packages: ['alpha'] },
      pkgScripts: ['packages/alpha'],
    })
    const { exitCode, lines } = runCalibration(deps, calArgs({ only: ['packages/alpha'] }))
    expect(exitCode).toBe(0)
    expect(lines.join('\n')).toContain('无可测包')
    expect(snapshotOnDisk(disk)._meta.machineClass).toBe('PENDING-CALIBRATION')
  })
})
