/**
 * canvas reviewer 派发槽（A4 依赖边界收口：canvas 扩展不再 import subagent-core）。
 *
 * 进程级槽（Symbol.for + globalThis，与 delivery-port / background-task-query-slot
 * 同款进程单例原语）：reviewer 派发的宿主 = subagent-workflow 扩展装配的
 * SubagentService（executeAndAwait 单例方法）；消费方 = pi-canvas 的审查编排。
 * 槽值存**端口本体**（结构形状 = { executeAndAwait }，不设 {current} 持有者壳），
 * 读侧经 isDispatchPort 结构守卫降级——subagent-workflow 未装配（独立 pi / 未到
 * session_start）时槽缺位，canvas_review(run) 报 review_dispatch_unavailable。
 *
 * 写点唯一 = subagent-workflow session-lifecycle 装配 SubagentService 后注入；
 * 读点唯一 = canvas review.ts resolveReviewerDispatcher。键值冻结（改名即断链）。
 */

/** 进程级槽键（Symbol.for 跨实例共享——jiti 模块隔离下仍同一槽，dev-link 双载安全）。 */
export const CANVAS_REVIEWER_DISPATCH_SLOT_KEY = Symbol.for('taiji.canvas.reviewer-dispatch')

/**
 * 注入 reviewer 派发端口（subagent-workflow 装配后调用；值不做形状检查——读侧守卫
 * 统一裁决，坏值与缺位同走 review_dispatch_unavailable 降级）。
 */
export function setCanvasReviewerDispatcher(port: unknown): void {
  ;(globalThis as Record<symbol, unknown>)[CANVAS_REVIEWER_DISPATCH_SLOT_KEY] = port
}

/** 读原始槽值（无守卫；消费方 resolveReviewerDispatcher 负责结构守卫与降级文案）。 */
export function readCanvasReviewerDispatcher(): unknown {
  return (globalThis as Record<symbol, unknown>)[CANVAS_REVIEWER_DISPATCH_SLOT_KEY]
}

/** 清槽（测试隔离用；生产链路无清点——装配幂等覆盖）。 */
export function clearCanvasReviewerDispatcher(): void {
  delete (globalThis as Record<symbol, unknown>)[CANVAS_REVIEWER_DISPATCH_SLOT_KEY]
}
