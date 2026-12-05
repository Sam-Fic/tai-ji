/**
 * run-unit-tests.mjs 单测（CPU 预算判定改造 2026-12-05）：纯函数层——CPU 时长词法解析 /
 * time 报告双格式（BSD + GNU）解析 / ps 全表采样解析与 ppid 子树求和 / 预算判定与
 * 基线棘轮。不 spawn 子进程、不写真文件（mock 型逻辑，单测层判据）。
 */
import { describe, it, expect } from 'vitest'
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
    // 正常整轮（含负载）2-5 分钟收敛，600s 只兜真挂死；两侧常量语义分离。
    expect(HANG_FALLBACK_SECONDS_DEFAULT).toBeGreaterThanOrEqual(300)
  })
})
