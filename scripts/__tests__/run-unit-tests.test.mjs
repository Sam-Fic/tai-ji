/**
 * run-unit-tests.mjs 单测（CPU 预算判定改造 2026-12-05）：纯函数层——CPU 时长词法解析 /
 * time 报告双格式（BSD + GNU）解析 / ps 全表采样解析与 ppid 子树求和 / 预算判定与
 * 基线棘轮 / worker cap 归一（NF-09）。不 spawn 子进程、不写真文件（mock 型逻辑，单测层判据）。
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..')
import {
  CPU_BUDGET_FACTOR,
  CPU_BUDGET_SECONDS,
  HANG_FALLBACK_SECONDS_DEFAULT,
  TREE_CPU_BASELINE_SECONDS,
  parseCpuTime,
  parseTimeReport,
  parseCpuSample,
  subtreeCpuSeconds,
  judgeCpuBudget,
  resolveWorkerCap,
  effectiveWorkerCap,
  parseSnapshotWalls,
  planLptOrder,
} from '../run-unit-tests.mjs'

describe('parseCpuTime', () => {
  it('macOS M:SS.cc 形态', () => {
    expect(parseCpuTime('0:00.00')).toBe(0)
    expect(parseCpuTime('0:41.25')).toBeCloseTo(41.25)
    expect(parseCpuTime('12:34.56')).toBeCloseTo(12 * 60 + 34.56)
  })

  it('H:MM:SS 形态（长跑进程 / Linux 无厘秒）', () => {
    expect(parseCpuTime('1:02:03')).toBe(3723)
    expect(parseCpuTime('2:03:04.5')).toBeCloseTo(2 * 3600 + 3 * 60 + 4.5)
  })

  it('非数片段按 0 计（采样容错，不抛错）', () => {
    expect(parseCpuTime('x:y.z')).toBe(0)
    expect(parseCpuTime('')).toBe(0)
  })
})

describe('parseTimeReport', () => {
  it('BSD（macOS /usr/bin/time）首行', () => {
    const report = parseTimeReport('        2.51 real         1.83 user         0.60 sys\n             1196032  maximum resident set size\n')
    expect(report).not.toBeNull()
    expect(report.user).toBeCloseTo(1.83)
    expect(report.sys).toBeCloseTo(0.6)
    expect(report.total).toBeCloseTo(2.43)
  })

  it('GNU（Linux time）形态', () => {
    const report = parseTimeReport('1.83user 0.60system 0:02.51elapsed 96%CPU (0 avgtext 0 avgdata 0 maxresident)k\n')
    expect(report).not.toBeNull()
    expect(report.total).toBeCloseTo(2.43)
    expect(report.real).toBeCloseTo(2.51)
  })

  it('报告缺失 / 被杀进程的空文件 → null（撕裂态口径）', () => {
    expect(parseTimeReport('')).toBeNull()
    expect(parseTimeReport('time: command terminated abnormally')).toBeNull()
  })
})

describe('parseCpuSample + subtreeCpuSeconds', () => {
  // 进程树（ppid 链）：
  //   100(runner) ─┬─ 201(time→vitest 包A) ─┬─ 301(worker)
  //                │                        └─ 302(worker)
  //                └─ 202(time→vitest 包B) ── 303(worker)
  //   900 孤儿（被 init 收养，ppid=1）——不属于 runner 子树
  const sample = parseCpuSample(
    [
      '  100     1      0:00.50',
      '  201   100      1:10.00',
      '  202   100      2:20.00',
      '  301   201      3:00.00',
      '  302   201      4:00.25',
      '  303   202      5:00.00',
      '  900     1      9:00.00',
      '',
      'invalid-line',
    ].join('\n'),
  )

  it('采样表解析：pid/ppid/cputime 三列，非数行跳过', () => {
    expect(sample.cpuByPid.get(201)).toBeCloseTo(70)
    expect(sample.parentByPid.get(303)).toBe(202)
    expect(sample.cpuByPid.size).toBe(7)
  })

  it('子树求和含 runner 自身与全部后代', () => {
    // runner 0.5 + 201(70) + 202(140) + 301(180) + 302(240.25) + 303(300)
    expect(subtreeCpuSeconds(sample, 100)).toBeCloseTo(0.5 + 70 + 140 + 180 + 240.25 + 300)
  })

  it('单包子树：time 包装进程为根（fork/线程 workers 计入）', () => {
    expect(subtreeCpuSeconds(sample, 201)).toBeCloseTo(70 + 180 + 240.25)
  })

  it('孤儿进程（被收养）不进子树——快照口径天然排除', () => {
    // 930.75 = runner 0.5 + 70 + 140 + 180 + 240.25 + 300（不含孤儿 900 的 540s）
    expect(subtreeCpuSeconds(sample, 100)).toBeCloseTo(930.75)
  })

  it('以 pid=1 为根会把收养子一并计入（口径对照）', () => {
    expect(subtreeCpuSeconds(sample, 1)).toBeCloseTo(930.75 + 540)
  })

  it('未知 pid → 0（进程已退出的安全口径）', () => {
    expect(subtreeCpuSeconds(sample, 99999)).toBe(0)
  })
})

describe('judgeCpuBudget', () => {
  it('预算内 pass / 超出 fail（边界含等号）', () => {
    expect(judgeCpuBudget(CPU_BUDGET_SECONDS - 0.1).pass).toBe(true)
    expect(judgeCpuBudget(CPU_BUDGET_SECONDS).pass).toBe(true)
    expect(judgeCpuBudget(CPU_BUDGET_SECONDS + 0.1).pass).toBe(false)
  })

  it('基线棘轮：预算 ≥ 实测树 CPU 锚点 × 余量系数（防两常量脱钩漂移）', () => {
    // CPU_BUDGET_SECONDS 由 TREE_CPU_BASELINE_SECONDS × CPU_BUDGET_FACTOR 派生；
    // 余量系数约束在需求定义的 1.25~1.4 区间，锚点重校准时本断言报警提示同步复核。
    expect(CPU_BUDGET_SECONDS).toBeGreaterThanOrEqual(Math.ceil(TREE_CPU_BASELINE_SECONDS * CPU_BUDGET_FACTOR))
    expect(TREE_CPU_BASELINE_SECONDS).toBeGreaterThan(1)
    expect(CPU_BUDGET_FACTOR).toBeGreaterThanOrEqual(1.25)
    expect(CPU_BUDGET_FACTOR).toBeLessThanOrEqual(1.4)
  })

  it('挂死兜底缺省独立于预算（墙钟唯一角色 = hang 逃生口）', () => {
    // 正常整轮（含负载）2-5 分钟收敛，900s 只兜真挂死；两侧常量语义分离。
    expect(HANG_FALLBACK_SECONDS_DEFAULT).toBeGreaterThanOrEqual(300)
  })
})

describe('resolveWorkerCap（第二阶段限流档位）', () => {
  const cores = 10
  const concurrency = 5

  it('独占首包在跑（head 未收尾）→ 不设限（0）', () => {
    expect(resolveWorkerCap({ headDone: false, unstartedAfter: 47, cores, concurrency })).toBe(0)
  })

  it('phase-2 首个包（head 刚收尾、仍有未起跑包）→ 限流档，不因「running===0」豁免成不设限', () => {
    // dmg-r1-5 回归锁：close handler 先 running -= 1 再 schedule，head 收尾的开闸时刻
    // running === 0 与「真尾巴」同形——真尾巴判据只锚 unstartedAfter，首包必须带 cap
    // 与后续并发限流包叠加时不超订阅。
    expect(resolveWorkerCap({ headDone: true, unstartedAfter: 47, cores, concurrency })).toBe(2)
  })

  it('并发中段包 → cores/concurrency 向下取整、下限 1（2026-12-19 用户裁决）', () => {
    expect(resolveWorkerCap({ headDone: true, unstartedAfter: 10, cores: 10, concurrency: 3 })).toBe(3)
    expect(resolveWorkerCap({ headDone: true, unstartedAfter: 1, cores: 10, concurrency: 8 })).toBe(1)
  })

  it('真尾巴包（全部已起跑）→ 满核档', () => {
    expect(resolveWorkerCap({ headDone: true, unstartedAfter: 0, cores, concurrency })).toBe(cores)
  })
})

describe('effectiveWorkerCap（脚本静态值与运行期 cap 归一，NF-09）', () => {
  it('静态值 4 + cap 10 → 4：只下调不上调，参数原样保留（尾段不得抬回满核）', () => {
    const { args, value } = effectiveWorkerCap(['run', '--pool=threads', '--maxWorkers=4'], 10)
    expect(value).toBe(4)
    expect(args).toEqual(['run', '--pool=threads', '--maxWorkers=4'])
  })

  it('静态值 4 + cap 2 → 2：cap 更紧时原地改写值，不删参数不追加第二份', () => {
    const { args, value } = effectiveWorkerCap(['run', '--pool=threads', '--maxWorkers=4'], 2)
    expect(value).toBe(2)
    expect(args).toEqual(['run', '--pool=threads', '--maxWorkers=2'])
    expect(args.filter((a) => a.startsWith('--maxWorkers'))).toHaveLength(1)
  })

  it('无静态值 + cap 3 → 3：追加 cap 参数', () => {
    const { args, value } = effectiveWorkerCap(['run', '--pool=threads'], 3)
    expect(value).toBe(3)
    expect(args).toEqual(['run', '--pool=threads', '--maxWorkers', '3'])
  })

  it('cap 不设限（0 = 独占首包档）→ 参数原样透传不注入', () => {
    const { args, value } = effectiveWorkerCap(['run', '--maxWorkers=4'], 0)
    expect(value).toBeUndefined()
    expect(args).toEqual(['run', '--maxWorkers=4'])
  })

  it('分离值形态 --maxWorkers 4 同样归一（原地改写值 token）', () => {
    const { args, value } = effectiveWorkerCap(['run', '--maxWorkers', '4'], 2)
    expect(value).toBe(2)
    expect(args).toEqual(['run', '--maxWorkers', '2'])
  })
})

describe('parseSnapshotWalls（LPT 成本单位归一）', () => {
  it('提取包墙钟 median（含旧形态直数）+ 汇总每文件秒数折算系数', () => {
    const { walls, secondsPerFile } = parseSnapshotWalls({
      packages: {
        a: { wallSeconds: { median: 10, range: 1 }, files: 100 },
        b: { wallSeconds: 2, files: 40 },
        c: { wallSeconds: { median: 0 }, files: 5 }, // 墙钟无效：不入表、不计入系数
      },
    })
    expect(walls).toEqual({ a: 10, b: 2 })
    expect(secondsPerFile).toBeCloseTo(12 / 140)
  })

  it('快照缺失/损坏/无 files 字段 → 系数 null（消费方整体退纯文件数档，单位不混排）', () => {
    // dmg-r1-6 回归锁：同序列内墙钟秒与裸文件数不得混排（错排 LPT 序、误触发独占首包）。
    expect(parseSnapshotWalls(null).secondsPerFile).toBeNull()
    expect(parseSnapshotWalls({}).walls).toEqual({})
    expect(parseSnapshotWalls({ packages: { a: { wallSeconds: { median: 5 } } } }).secondsPerFile).toBeNull()
    expect(parseSnapshotWalls({ packages: { a: { wallSeconds: { median: 5 }, files: 0 } } }).secondsPerFile).toBeNull()
  })

  it('非对象 entry 跳过不抛错（容错面）', () => {
    const { walls, secondsPerFile } = parseSnapshotWalls({ packages: { bad: 'x', ok: { wallSeconds: { median: 3 }, files: 6 } } })
    expect(walls).toEqual({ ok: 3 })
    expect(secondsPerFile).toBeCloseTo(3 / 6)
  })

  it('快照 v3 读 cpuSeconds.median（进程树 CPU），wallSeconds 旧形态仍兼容', () => {
    const { walls } = parseSnapshotWalls({
      packages: {
        v3: { cpuSeconds: { median: 146.54, range: 2 }, files: 153 },
        legacy: { wallSeconds: { median: 9, range: 1 }, files: 10 },
        both: { cpuSeconds: { median: 7, range: 0 }, wallSeconds: { median: 99 }, files: 1 }, // v3 字段优先
      },
    })
    expect(walls).toEqual({ v3: 146.54, legacy: 9, both: 7 })
  })
})

// 快照消费契约锁（G1-2 ①）：直接读仓库里真实的 scripts/test-growth-snapshot.json 喂导出的纯函数，
// 断言解析出全部包且独占首包判定为真。曾读已删的 wallSeconds 字段 → 解析恒空 → 全仓退纯文件数档
// → headExclusive 恒假 → renderer 被混在 5 车道里（实测 72.9s vs 独跑 24s）；快照再升版改字段名时
// 本测试当天即红，不再静默退化数周。
describe('快照消费契约锁（真实 test-growth-snapshot.json × planLptOrder）', () => {
  const snapshot = JSON.parse(readFileSync(join(REPO_ROOT, 'scripts', 'test-growth-snapshot.json'), 'utf8'))

  it('快照 v3 全部包都能被 parseSnapshotWalls 解析（零包丢失）', () => {
    expect(snapshot._meta.schemaVersion).toBe(3)
    const { walls } = parseSnapshotWalls(snapshot)
    expect(Object.keys(walls).sort()).toEqual(Object.keys(snapshot.packages).sort())
  })

  it('全仓 LPT 计划：headExclusive === true 且首包 = packages/renderer（CPU 饱和型重包独占）', () => {
    const { walls } = parseSnapshotWalls(snapshot)
    const { runnable, headExclusive } = planLptOrder(Object.keys(snapshot.packages).map((dir) => ({ dir })), (p) => walls[p.dir])
    expect(headExclusive).toBe(true)
    expect(runnable[0].dir).toBe('packages/renderer')
    // 1.8× 判据的数据依据：renderer CPU 是次包的 2 倍以上
    expect(runnable[0].cost).toBeGreaterThanOrEqual(1.8 * runnable[1].cost)
  })

  it('planLptOrder 纯函数面：少于 2 包不独占；首包不足 1.8× 不独占；成本降序', () => {
    expect(planLptOrder([{ dir: 'a' }], () => 5).headExclusive).toBe(false)
    expect(planLptOrder([], () => 5).headExclusive).toBe(false)
    const r = planLptOrder([{ dir: 'a' }, { dir: 'b' }, { dir: 'c' }], (p) => ({ a: 10, b: 9, c: 1 })[p.dir])
    expect(r.runnable.map((p) => p.dir)).toEqual(['a', 'b', 'c'])
    expect(r.headExclusive).toBe(false)
    expect(r.head).toBeNull()
  })
})
