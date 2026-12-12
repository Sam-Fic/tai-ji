/**
 * SessionMutationGuard —— session「变更中」登记守卫（DR-1，card-03-2/02-2/03-3 的同构收口）。
 *
 * 为什么抽独立模块：delete/archive 的死亡收尾（fireDeathDisposition → settleClaimsOnDeath）
 * 先于「目标不可寻址」落地，中间隔着 await 窗口（destroySession / cascade / trash）——窗口内
 * 新到达的 agent send/watch 曾能过存在性门，claim 入账后永无收尾（watch 长挂根因，card-02-2）。
 * 守卫原先挂在 SessionManagerHandler 私有集合上，但 GUI 的 session.delete / session.deleteByCwd /
 * session.archive（session-message-handler.ts）直接调服务层不经 handler → 同窗口照常过门入账
 * （DR-1 同构漏口）。登记逻辑上移到服务层挂点（SessionService 门面 delete / lifecycle.deleteByCwd
 * 聚合逐项 / ArchiveService.archive），handler 侧退化为只读查询（sessionExists / handleStatus），
 * GUI 与 agent 两类入口共用同一事实源。
 *
 * 为什么用引用计数（Map<id, count>）而非 Set：同 id 可合法嵌套——deleteByCwd 聚合删除的批内
 * acquire 期间，另一入口（GUI 单删 / agent delete）对同一 id 的并发变更会二次 acquire；Set 会
 * 在先完成者的 finally 提前解除守卫（后完成者的 await 窗口随即裸奔）。计数归零才解除，
 * 嵌套对称释放即安全。纯内存结构，事件循环单线程顺序语义，无时间基（ADR-0190）——窗口
 * 关闭 = 计数归零，由 release 配对驱动，无定时兜底。
 */
class SessionMutationGuard {
  private readonly counts = new Map<string, number>()

  /** 进入变更窗口（计数 +1）。调用方必须以 try/finally 配对 release（对称释放纪律）。 */
  acquire(sessionId: string): void {
    this.counts.set(sessionId, (this.counts.get(sessionId) ?? 0) + 1)
  }

  /** 退出变更窗口（计数 -1；归零即解除）。与 acquire 严格配对。 */
  release(sessionId: string): void {
    const n = this.counts.get(sessionId) ?? 0
    if (n <= 1) this.counts.delete(sessionId)
    else this.counts.set(sessionId, n - 1)
  }

  /** 该 id 是否处于变更窗口（sessionExists / handleStatus 的「变更中 → 判不存在」判定源）。 */
  isMutating(sessionId: string): boolean {
    return this.counts.has(sessionId)
  }

  /** 测试隔离用：清空全部登记（生产零调用——窗口关闭只由 release 配对驱动）。 */
  resetForTests(): void {
    this.counts.clear()
  }
}

/**
 * 组合根单例：SessionService 门面 / lifecycle 聚合删除 / ArchiveService（归档执行体）/
 * SessionManagerHandler（查询侧）共用同一事实源（先例 = userStoppedMarkStore 模块级宿主）。
 */
export const sessionMutationGuard = new SessionMutationGuard()
