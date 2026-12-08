/**
 * 守望状态机（design.md「守望状态机」节转移表直译；@zhushanwen/state-machine 行式
 * 转移表，表外转移被拒）。
 *
 * 状态词表四个：running / finished / stopped / failed（后三个是终态）；事件词表三个：
 * CHILD_EXIT / STOP / RECONCILE。不设 zcode 参照实现的 starting 态：启动是同步的，
 * 拿到 pid 即 running；zcode 给 starting 设 60 秒停留时限的按时间判死在 ADR-0190
 * 白名单外，不移植。初始 running 由编排侧实体创建直写（arm.ts recordRunningWatch 拿到
 * pid 后构造 running 状态落盘，不经状态机裁决）——终态记录上新起守望 = 新守望实体
 * 直写 running（幂等键随 startedAtMs 换新），同样不经状态机：design 表「终态 + ARM」
 * 行在生产编排侧零驱动点，已从本表删除。
 *
 * 动作是声明性 outputs（基建契约：planned 只计划不执行）——执行归编排侧（arm.ts）：
 * deliver-finished / deliver-failed 投递唤醒与失败消息；kill-child 先写终态再向子进程
 * 发终止信号。入口处先查状态回执的路径（终态再 STOP、终态再 RECONCILE / CHILD_EXIT）
 * 不向状态机发事件（design 表下注）；in-flight（异进程活且身份匹配）由 reconcile 预筛
 * 短路（planReconcile 落 in-flight 计划 → arm.planReconcileAction 返回 null 提前返回），
 * 不经状态机——RECONCILE 转移只收进程不在形态（编排侧恒传 processAlive:false）。
 */

import { defineStateMachine } from '@zhushanwen/state-machine'

import { isWatchResultFile, type WatchResultFile, type WatchStatus } from './protocol.ts'

/**
 * 状态机裁决上下文（guard 的唯一输入；每次 transition 由编排侧组装全集字段——
 * CHILD_EXIT 与 RECONCILE 的 guard 各取自己需要的位，缺席位按最保守值参与判定）。
 */
export interface WatchMachineCtx { // oe-exempt:20261207:framework:状态机裁决上下文契约，单实现为设计终态
  /** CHILD_EXIT：子进程退出码（信号终止时 null）。 */
  exitCode: number | null
  /** CHILD_EXIT / RECONCILE：结果文件读出值（无文件或损坏 = null）。 */
  result: WatchResultFile | null
  /** RECONCILE：进程判活结果。 */
  processAlive: boolean
  /** RECONCILE：启动时刻比对结果（缺登记值 = 降级判定由编排侧算好传入）。 */
  startMatches: boolean
}

/** 空上下文（STOP 行的 guard 不读 ctx；transition 形参仍要求传值）。 */
export const EMPTY_WATCH_CTX: WatchMachineCtx = { exitCode: null, result: null, processAlive: false, startMatches: false }

/** 守望状态机事件词表。 */
export type WatchEventName = 'CHILD_EXIT' | 'STOP' | 'RECONCILE'

/** 终局结果语义的两种原因（finished 进入条件；其余全落 failed / stopped）。 */
function isDeliverableFinish(result: WatchResultFile | null): result is WatchResultFile & { reason: 'recovered' | 'deadline' } {
  return isWatchResultFile(result) && (result.reason === 'recovered' || result.reason === 'deadline')
}

/** CHILD_EXIT 的三分 guard：退出码 0 且结果原因为 recovered 或 deadline → finished。 */
function isExitDeliverable(ctx: WatchMachineCtx | undefined): boolean {
  return ctx?.exitCode === 0 && isDeliverableFinish(ctx.result ?? null)
}

/** CHILD_EXIT 事件载荷形态（machine 内部事件，非跨进程契约；对象 guard 后取 result 位）。 */
function isExitPayload(v: unknown): v is { result?: WatchResultFile | null } {
  return typeof v === 'object' && v !== null
}

/** CHILD_EXIT 的三分 guard：结果原因为 terminated（stop 通道的 CLI 收尾产物）→ stopped。 */
function isExitTerminated(_ctx: WatchMachineCtx | undefined, event: unknown): boolean {
  return isExitPayload(event) && event.result?.reason === 'terminated'
}

const MACHINE = defineStateMachine<WatchStatus, WatchEventName, WatchMachineCtx>({
  name: 'quota-watch',
  errorPolicy: 'result',
  states: {
    running: {},
    finished: { terminal: true },
    stopped: { terminal: true },
    failed: { terminal: true },
  },
  initial: 'running',
  events: {
    CHILD_EXIT: {},
    STOP: {},
    RECONCILE: {},
  },
  transitions: [
    // running + CHILD_EXIT：三分（design 表行 1-3，guard 互补——无垫底行）
    {
      from: 'running', on: 'CHILD_EXIT', to: 'finished', outputs: ['deliver-finished'],
      guard: (ctx) => isExitDeliverable(ctx),
    },
    {
      from: 'running', on: 'CHILD_EXIT', to: 'stopped', outputs: [],
      guard: (ctx, event) => isExitTerminated(ctx, event),
    },
    {
      from: 'running', on: 'CHILD_EXIT', to: 'failed', outputs: ['deliver-failed'],
      // 兜底语义 = 其余情况（非零退出 / 无结果文件）；互补 guard 表达（前两行取反）
      guard: (ctx, event) => !isExitDeliverable(ctx) && !isExitTerminated(ctx, event),
    },
    // running + STOP：先写终态再发终止信号（design 表行 4；执行序由编排侧保证）
    { from: 'running', on: 'STOP', to: 'stopped', outputs: ['kill-child'] },
    // running + RECONCILE：二分（design 表「进程在且身份匹配 → running 重挂边沿」行
    // 已从本表删除——该形态由 reconcile 预筛短路不经状态机，见头注；两行 guard 均以
    // processAlive===false 为前提，非互补，进程在时按表外拒）
    {
      from: 'running', on: 'RECONCILE', to: 'finished', outputs: ['deliver-finished'],
      guard: (ctx) => ctx?.processAlive === false && isDeliverableFinish(ctx.result ?? null),
    },
    {
      from: 'running', on: 'RECONCILE', to: 'failed', outputs: ['deliver-failed'],
      // 兜底语义 = 进程不在且其余情况（有失败结果或无结果文件）；互补 guard 表达
      guard: (ctx) =>
        ctx?.processAlive === false
        && !isDeliverableFinish(ctx.result ?? null),
    },
    // 终态 + RECONCILE / 终态 + CHILD_EXIT / STOP：表外——对账与退出入口先判终态即返回，
    // 不应到达；到达即被拒（result 策略返回 ok:false，编排侧不落盘不执行副作用）。
    // 终态上新守望不经状态机：新守望实体由编排侧直写 running（见头注）。
  ],
})

/** 守望状态机（词表 / 转移表单例；transition 是纯函数，可并发调用）。 */
export const quotaWatchMachine = MACHINE
