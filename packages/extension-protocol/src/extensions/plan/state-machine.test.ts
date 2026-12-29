/**
 * state-machine.test.ts — plan 生命周期 wire 契约测试（8→5 收窄后的形态）。
 *
 * 覆盖义务（收窄后）：
 * - wire 枚举 8 值冻结（磁盘 plan-state entry 历史值域；`idle / revising / dispatching`
 *   仅存于旧 entry，禁删——旧会话回放依赖）。
 * - derivePhase 8 存储值 → 5 呈现相位全映射 + 混装格垃圾值降级 idle。
 * - 领域机器（5 值 + idle 哨兵、12 边、transition）已迁 pi-goal `plan/machine.ts`，
 *   其表级穷举与边语义断言随迁（本文件不再持有机器）。
 */
import { describe, it, expect } from 'vitest'
import {
  PLAN_LIFECYCLE_STATES,
  derivePhase,
} from './state-machine'
import type { PlanLifecycleState, PlanPhase } from './state-machine'

describe('wire 枚举冻结（磁盘兼容词表）', () => {
  it('8 值冻结：新写入只产领域五值，三旧值仅为旧 entry 回放保留', () => {
    expect(PLAN_LIFECYCLE_STATES).toHaveLength(8)
    expect(new Set(PLAN_LIFECYCLE_STATES).size).toBe(8)
    expect(PLAN_LIFECYCLE_STATES).toEqual([
      'idle',
      'planning',
      'reviewing',
      'revising',
      'approved',
      'dispatching',
      'completed',
      'exited',
    ])
  })
})

describe('derivePhase 8 存储值 → 5 呈现相位全映射', () => {
  const cases: Array<[PlanLifecycleState, PlanPhase]> = [
    ['idle', 'idle'],
    ['planning', 'planning'],
    ['reviewing', 'reviewing'],
    ['revising', 'planning'],
    ['approved', 'approved'],
    ['dispatching', 'approved'],
    ['completed', 'terminal'],
    ['exited', 'terminal'],
  ]
  it.each(cases)('%s → %s', (state, phase) => {
    expect(derivePhase(state)).toBe(phase)
  })

  it('混装格垃圾值降级 idle（fail-safe 不误示进行中）', () => {
    expect(derivePhase('bogus' as PlanLifecycleState)).toBe('idle')
    expect(derivePhase(undefined as unknown as PlanLifecycleState)).toBe('idle')
    expect(derivePhase(null as unknown as PlanLifecycleState)).toBe('idle')
  })

  it('原型链继承键不产伪相位（裸查表会流出 Object 构造函数）', () => {
    const protoKey = Object.create({ 'constructor': 'reviewing' }) as PlanLifecycleState
    expect(derivePhase(protoKey)).toBe('idle')
  })
})
