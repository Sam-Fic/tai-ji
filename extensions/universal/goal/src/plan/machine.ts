/**
 * plan 生命周期领域状态机（包业务域对齐 MVP §3.3——8→5 收窄 + 机器归属 pi-goal）。
 *
 * 归属裁决（MVP §5.1.6「Plan 唯一写者」）：PLAN_MACHINE 与 transition 物理位于 pi-goal，
 * applyPlanEvent / resetPlanState 只经本包同一写服务；extension-protocol 只留
 * PlanLifecycleState wire 枚举、entry schema、derivePhase 与 legacy codec（wire guard，
 * 不 import 本机器）。runtime plan-state-extractor 与 renderer 经 wire 契约只读消费，
 * 依赖方向不受本迁移影响。
 *
 * 领域五值 PlanStatus（MVP 卡字段）：planning / reviewing / approved / completed / exited。
 * 收窄映射：`revising` 并入 planning（修订在规划期继续编辑，derivePhase 原本已同映）；
 * `dispatching` 并入 approved（执行方式表单挂起期 = 批准事实已成立、尚未选定执行方式——
 * 崩溃恢复锚保留：executeComplete 入口先落 approved，表单任一结局从 approved 出发）。
 * `idle` 不是 Plan.status 值——它是「无实例」哨兵（MVP 迁移表「不存在」行），仅存在于
 * 存储结构缺省与旧 entry 映射，不落盘（persist 只在转移成功后写，首个写点必为 planning）。
 *
 * 事件词表沿用旧 9 事件名（wire 兼容优先：事件名只出现在调用点与测试，不入 entry）。
 * 表外转移 `{ ok: false }` 不炸 turn（errorPolicy:'result'，与旧机保形）；调用方义务
 * 不变：ok:false 不落盘、不执行副作用。
 */

import { defineStateMachine } from '@zhushanwen/state-machine'

// ── 状态集（领域五值 + 无实例哨兵）──

/** Plan.status 领域五值（MVP 卡 PlanStatus；写入 entry 的合法值域 = 本五值）。 */
export type PlanStatus = 'planning' | 'reviewing' | 'approved' | 'completed' | 'exited'

/** 存储结构域值 = 五值 + idle 哨兵（idle 只在内存缺省 / 旧 entry 映射出现，不落盘）。 */
export type PlanStorageState = PlanStatus | 'idle'

/** 终态两值：completed = 批准并派发执行；exited = 主动退出。均可经 enter 重开。 */
export type PlanTerminalState = Extract<PlanStatus, 'completed' | 'exited'>

// ── 事件集（9 值，沿用旧词表名）──

export type PlanEvent =
  | 'enter'
  | 'submit'
  | 'revise'
  | 'dismiss'
  | 'review_aborted'
  | 'approve'
  | 'later'
  | 'exec_chosen'
  | 'exit'

/**
 * 边表（12 边，MVP §3.3 迁移表逐行）：
 * - idle --enter--> planning（「不存在」行）
 * - planning --submit--> reviewing；reviewing --submit--> reviewing（重挂自环）
 * - reviewing --{revise, dismiss, review_aborted}--> planning（修订/搁置/中断回规划期）
 * - reviewing --later--> approved（批准后暂不执行 / 表单挂起锚——executeComplete 入口）
 * - reviewing --approve--> completed（批准且交接被受理——工具面当前经 later+exec_chosen
 *   两跳到达同一终态，本边保留为模型契约行，供「免表单直派」未来路径）
 * - approved --exec_chosen--> completed（重新选择执行方式且交接被受理）
 * - {planning, reviewing, approved} --exit--> exited（放弃边三行）
 * - {completed, exited} --enter--> planning（重开边两行）
 */
export const PLAN_MACHINE = defineStateMachine({
  name: 'plan-lifecycle-v3',
  states: {
    idle: {},
    planning: {},
    reviewing: {},
    approved: {},
    completed: { terminal: true },
    exited: { terminal: true },
  },
  initial: 'idle',
  events: {
    enter: {},
    submit: {},
    revise: {},
    dismiss: {},
    review_aborted: {},
    approve: {},
    later: {},
    exec_chosen: {},
    exit: {},
  },
  transitions: [
    { from: 'idle', on: 'enter', to: 'planning' },
    { from: 'planning', on: 'submit', to: 'reviewing' },
    { from: 'reviewing', on: 'submit', to: 'reviewing' },
    { from: 'reviewing', on: 'revise', to: 'planning' },
    { from: 'reviewing', on: 'dismiss', to: 'planning' },
    { from: 'reviewing', on: 'review_aborted', to: 'planning' },
    { from: 'reviewing', on: 'later', to: 'approved' },
    { from: 'reviewing', on: 'approve', to: 'completed' },
    { from: 'approved', on: 'exec_chosen', to: 'completed' },
    { from: 'planning', on: 'exit', to: 'exited' },
    { from: 'reviewing', on: 'exit', to: 'exited' },
    { from: 'approved', on: 'exit', to: 'exited' },
    { from: ['completed', 'exited'], on: 'enter', to: 'planning' },
  ],
  errorPolicy: 'result',
})

export type PlanTransitionResult =
  | { ok: true; next: PlanStorageState }
  | { ok: false }

/**
 * 纯函数转移（签名与返回形态与旧 wire 机保形）：非法转移（含垃圾 state/event 值）
 * 返回 `{ ok: false }` 且不携带 next 键；调用方降级不落盘（不 throw 炸 turn）。
 */
export function transition(state: PlanStorageState, event: PlanEvent): PlanTransitionResult {
  if (typeof event !== 'string') return { ok: false }
  const result = PLAN_MACHINE.transition(state, event)
  if (!result.ok) return { ok: false }
  return result.state === null ? { ok: false } : { ok: true, next: result.state }
}

/**
 * wire 值 → 领域存储值 codec（旧 entry 收窄映射单点；wire guard 不反向依赖
 * extension-protocol——本函数入参是字符串字面量，调用方传 readLifecycleState 产物）：
 * revising→planning、dispatching→approved、其余新值直读、词表外 → null（调用方按
 * isActive 推断或落缺省，与旧 coerce 缺失语义同向）。
 */
export function planStatusFromWire(
  wire: string,
): PlanStorageState | null {
  switch (wire) {
    case 'idle':
    case 'planning':
    case 'reviewing':
    case 'approved':
    case 'completed':
    case 'exited':
      return wire
    case 'revising':
      return 'planning'
    case 'dispatching':
      return 'approved'
    default:
      return null
  }
}
