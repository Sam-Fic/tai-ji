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
  judgePackage,
  tightenEntry,
  detectRaise,
  runGrowthGate,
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

function junitXml(suites) {
  return `<testsuites>\n${suites.map(([name, time]) => `  <testsuite name="${name}" tests="2" failures="0" errors="0" time="${time}"></testsuite>`).join('\n')}\n</testsuites>\n`
}

/**
 * 内存 fake deps。junitByPkg：pkg → junit 文本（fake exec status 0 时按 junitRelPathForPkg
 * 写入 disk，mtime = junitMtime ?? NOW）；execResults：pkg → {status, stdout, stderr} 覆写；
 * 在 junitByPkg / execResults / pkgScripts 里出现过的包视为带 test script 的 package.json
 * （pkgScripts 显式补充「有 script 但跑完不落 junit」的用例）。
 */
function fakeDeps(opts = {}) {
  const disk = new Map() // rel → { text, mtime }
  const calls = { exec: [], git: [] }
  if (opts.snapshot !== undefined) disk.set(SNAPSHOT_REL, { text: JSON.stringify(opts.snapshot, null, 2), mtime: 100 })
  const junitByPkg = opts.junitByPkg ?? {}
  const execResults = opts.execResults ?? {}
  const pkgScripts = new Set([...(opts.pkgScripts ?? []), ...Object.keys(junitByPkg), ...Object.keys(execResults)])
  const now = opts.nowMs ?? NOW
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
      if (!pkg) return { status: 0, stdout: '', stderr: '' }
      const r = execResults[pkg] ?? { status: 0, stdout: '', stderr: '' }
      if (r.status === 0 && junitByPkg[pkg] !== undefined) {
        disk.set(junitRelPathForPkg(pkg), { text: junitByPkg[pkg], mtime: opts.junitMtime ?? now })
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
    sysctl: () => opts.hwModel ?? 'Mac15,12',
    loadAvg: () => opts.loadavg ?? '{ 1.23 2.34 3.45 }',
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
    expect(parseArgs([])).toEqual({ base: null, accept: false, reason: null, acceptKeys: null })
    expect(parseArgs(['--base', 'dev-0.13.7', '--accept', '--reason', 'x', '--accept-keys', 'packages/runtime, packages/renderer'])).toEqual({
      base: 'dev-0.13.7',
      accept: true,
      reason: 'x',
      acceptKeys: ['packages/runtime', 'packages/renderer'],
    })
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
