/**
 * plan 生命周期 wire 契约（包业务域对齐 MVP §5.16 收窄后的形态）。
 *
 * 本模块在 8→5 收窄后只承载三件事（MVP「extension-protocol 只留 wire 枚举、entry
 * schema、derivePhase 与 legacy codec」）：
 * 1. `PlanLifecycleState` wire 枚举（8 值冻结）——磁盘 plan-state entry 的 `state` 键
 *    历史值域：新写入只产五领域值（见 pi-goal `plan/machine.ts`），`idle / revising /
 *    dispatching` 仅存在于旧 entry，读侧经 `readLifecycleState` codec 映射，本枚举
 *    不收窄（旧会话回放依赖）。
 * 2. `derivePhase` 呈现映射（8 存储值 → 5 呈现相位，renderer 阶段指示/状态带共用）。
 * 3. 状态穷举表（E3 恢复查表 / 测试穷举基座）。
 *
 * 领域机器（5 值 + idle 哨兵、12 边、`transition` 纯函数）已迁入
 * `extensions/universal/goal/src/plan/machine.ts`——本包不再持有 PLAN_MACHINE /
 * transition（单一写者纪律：机器只属 pi-goal；runtime / renderer 只消费本模块的
 * 只读契约，不 import extensions 包）。
 *
 * 发布位次登记：本包对 @zhushanwen/state-machine 的依赖随机器迁移移除（wire 枚举
 * 与 derivePhase 是纯字面量映射，无机器依赖）——npm 发布不再要求基建包位次在先。
 */

// ── 状态集（wire 枚举，8 值冻结——磁盘兼容词表，禁删值）──

export type PlanLifecycleState =
  | 'idle'
  | 'planning'
  | 'reviewing'
  | 'revising'
  | 'approved'
  | 'dispatching'
  | 'completed'
  | 'exited'

/** 状态穷举表（运行时消费：E3 恢复查表 / 读侧值域检查 / 测试穷举基座）。 */
export const PLAN_LIFECYCLE_STATES = [
  'idle',
  'planning',
  'reviewing',
  'revising',
  'approved',
  'dispatching',
  'completed',
  'exited',
] as const satisfies readonly PlanLifecycleState[]

// ── 呈现映射（derivePhase，用户视角四主态 + idle 缺省）──

/**
 * 用户视角呈现相位（四主态 + idle）：
 * - 'planning'（规划中）= planning | revising（revising 为旧值 codec 前的呈现兼容）
 * - 'reviewing'（待审批）= reviewing
 * - 'approved'（已批准）= approved | dispatching（dispatching 为旧值，呈现同 approved
 *   ——「③审阅确认 · 已完成」，阶段不倒退）
 * - 'terminal'（终态）= completed | exited（两值同映，区分只留存储/审计层）
 * - 'idle'（无 plan）= idle
 */
export type PlanPhase = 'idle' | 'planning' | 'reviewing' | 'approved' | 'terminal'

const PHASE_OF_STATE: Record<PlanLifecycleState, PlanPhase> = {
  idle: 'idle',
  planning: 'planning',
  reviewing: 'reviewing',
  revising: 'planning',
  approved: 'approved',
  dispatching: 'approved',
  completed: 'terminal',
  exited: 'terminal',
}

/**
 * 8 存储值 → 5 呈现相位的单点映射（renderer 阶段指示/状态带共用，禁止消费方各自 if 拼）。
 * 运行时垃圾 state（混装格坏帧）降级 'idle'（无 plan 缺省，fail-safe 不误示进行中）。
 *
 * 入口白名单检查 = PLAN_LIFECYCLE_STATES includes 判定（原型链白名单：裸查表对继承键
 * 'constructor' / 'toString' 会取出 Object 构造函数等流出——垃圾 state 必须精确落
 * 'idle'，函数/对象不得作为相位流入 renderer）。
 */
export function derivePhase(state: PlanLifecycleState): PlanPhase {
  if (typeof state !== 'string') return 'idle'
  if (!(PLAN_LIFECYCLE_STATES as readonly string[]).includes(state)) return 'idle'
  return PHASE_OF_STATE[state]
}
