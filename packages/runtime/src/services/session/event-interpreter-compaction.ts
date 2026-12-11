/**
 * CompactionNotifier — compaction 生命周期事件编排（M4 事件驱动：interpreter 唯一源）。
 *
 * [协作对象，T4 拆分] 从 event-interpreter.ts 按变化原因抽出：compaction_start/end 到 WS 帧
 * 广播（session.compacting / session.compacted / message.error）
 * 与副作用回调（compacting 置复位 / occupancy 转移 / context 用量刷新 / trace 补充拉取）的
 * 纯同步编排自成一体，无内部状态、与 interpreter 主循环无时序耦合（case 直调、无 await）。
 * 本对象不持有 interpreter 主引用（send 与四个回调经窄依赖注入）。
 */
import type { ServerMessage } from '@taiji/shared'
import { buildNoticeFrame } from '@taiji/shared'
import type { SessionOccupancyTransition } from './types.js'

/** CompactionNotifier 窄依赖（EventInterpreterOptions 的结构化视图）。 */
export interface CompactionNotifierDeps {
  sessionId: string
  /** WS 帧发送。 */
  send: (msg: ServerMessage) => void
  /** compaction 生命周期态切换（M4 事件驱动；组合根接线到 'compacting-start'/'compacting-end' 原语行的冗余通道，u3c 裁决勿新增使用）。 */
  onCompactingStateChange?: (sessionId: string, isCompacting: boolean) => void
  /** occupancy 挂点回调（'compacting-start' / 'compacting-end' 转移，经原语合并派生广播）。 */
  onOccupancyTransition?: (transition: SessionOccupancyTransition) => void
  /**
   * **成功** compaction 后的上下文估算登记（压缩后无新 turn 窗口内 context.update 的服务值）。
   * 数据源 = pi compaction_end result.estimatedTokensAfter（pi 自算的同款投影估算）。登记点
   * 自带 usage markDirty（估算帧经防抖重拉的 fetch 挂钩发布），不再需要独立的失效回调。
   */
  onCompactionContextEstimate?: (sessionId: string, estimatedTokens: number) => void
  /** session-trace 增量路径补充拉取回调（compaction_end 触发信号的第四类挂点）。 */
  onTraceSync?: (sessionId: string, trigger: string) => void
  /**
   * **成功** compaction 后的上下文重写通知（归因降噪 2026-09-19）：命中率归因链路用
   * （GenStatsService.markContextRewritten）——其后首条缓存样本若显示 0% 属预期重建。
   * 只在 `ev.result` 真值（成功）分支调用：failed（errorMessage 真值）与 aborted（无 result
   * 无 error）上下文未变，误标会把真 miss 洗成「压缩重建」。
   */
  onContextRewritten?: () => void
}

/** compaction_end 事件参与编排的字段子集（infra/pi 翻译后事件 compaction-end 分支的结构化视图）。 */
export interface CompactionEndFields {
  result?: unknown
  aborted: boolean
  errorMessage?: string
}

export class CompactionNotifier {
  constructor(private readonly deps: CompactionNotifierDeps) {}

  /**
   * compaction_start → 广播 session.compacting{reason} + 触发占用置位（occupancy.compacting=true）。
   *
   * reason 透传给前端，驱动 compacting 浮层文案区分手动（'manual'）/自动（'threshold'|'overflow'）。
   * 占用置位经 onCompactingStateChange 回调由组合根接线到 'compacting-start' 原语行（冗余通道，
   * u3c 裁决勿新增使用）；sendBash 预检读 occupancy.compacting（sendPrompt busy 预检已随
   * 「排队取代拒绝」退役）。
   */
  onCompactionStart(reason: string): void {
    const { sessionId, send } = this.deps
    send({
      type: 'session.compacting',
      payload: { sessionId, status: 'compacting', reason },
    })
    // [chat-log T-b2] 压缩原因提示行记录化（api.md 登记表 notice 行 / 对账表
    // 「压缩中 / settling / thinking 活动条与压缩原因文案」行）：原 compacting 文案只住
    // session.compacting 帧（stream topic 不入快照），记录化后随 records 回放可得。
    // 原帧保留（ActivityStrip 的 occupancy / reason 消费方归后续枝收敛）。
    send(buildNoticeFrame(sessionId, { kind: 'compacting-reason', details: { reason } }))
    this.deps.onCompactingStateChange?.(sessionId, true)
    // occupancy #5（D2 迁移）：compaction_start → 'compacting-start'。原语派生 isCompacting=true
    // + 合并 compacting=true（与 turn 维度正交：threshold 模式 turn 内压缩 = generating+compacting
    // 并存，overflow/manual 多为 idle/settling+compacting）。上方 onCompactingStateChange 通道
    // 由组合根接线到同一原语行，幂等去重。
    this.deps.onOccupancyTransition?.('compacting-start')
  }

  /**
   * compaction_end → 唯一驱动 compaction 终态（成功/aborted/failed 三路）。
   *
   * 失败判据：errorMessage 真值为 failed（非 aborted 字段、非 key 存在性）—— pi 三种 aborted:true
   * 形态在 errorMessage 真值层面一致（extension cancel/signal abort 无 key；手动 catch 取消类
   * errorMessage 为 undefined）。分叉干净。
   *
   * 三路均复位占用（occupancy.compacting=false，与 compaction_start 置位对称，SUG-新2）——
   * 否则 auto compact 结束后 compacting 永远 true，sendBash 预检永远拒，session 卡死。
   *
   * 孤儿 end 容错（SUG-新3）：overflow「已 retry 过一次」早退路径无 preceding start，end handler
   * 复位对「本来就 false 的 compacting」幂等无害；不维护 start/end 配对状态机。
   */
  onCompactionEnd(ev: CompactionEndFields): void {
    const { sessionId, send } = this.deps
    const hasError = !!ev.errorMessage
    if (hasError) {
      // failed：广播 session.compacted{error}（前端 compacted handler error 非空 → 不 flush，队列保留）
      // + message.error 进对话流（错误作为 assistant 消息插入，AGENTS.md 规则 #3）。
      send({
        type: 'session.compacted',
        payload: { sessionId, status: 'compacted', error: ev.errorMessage },
      })
      send({
        type: 'message.error',
        payload: { sessionId, message: `上下文压缩失败：${ev.errorMessage}（可重试 /compact，上下文未压缩、agent 记忆未变）` },
      })
    } else {
      // 成功（result 真值）或 aborted（无 errorMessage 真值）—— 都不带 error，前端 compacted handler flush queue。
      // 成功额外 applyContextUpdate 刷新 context 用量；分界行的 live 投影由尾读确认的
      // compaction entry 承载（pi 在 emit compaction_end 前已 appendCompaction 落盘，
      // filelog-retire 退役 message.compactionSummary 专用帧，INF-09 逐帧对照通过）。
      if (ev.result) {
        // 归因降噪（2026-09-19）：成功 compaction 即上下文前缀被重写——先标记后发帧（同
        // 同步临界段内无时序窗口；标记只影响后续样本的归因注解，不阻断本帧发送）。
        this.deps.onContextRewritten?.()
        const r = ev.result as { estimatedTokensAfter?: number }
        if (typeof r.estimatedTokensAfter === 'number' && r.estimatedTokensAfter > 0) {
          // compact 后无 turn_end，context 用量不会自动刷新。登记压缩估算（markDirty → 防抖
          // 重拉 → pi 无值窗口内发布估算帧而非无值占位帧），替代旧行为「markDirty 后 pi 仍报
          // null → 无值占位帧 → 前端已用 0」。估算语义见 session-state-projection
          // .applyCompactionContextEstimate。
          this.deps.onCompactionContextEstimate?.(sessionId, r.estimatedTokensAfter)
        }
      }
      send({
        type: 'session.compacted',
        payload: { sessionId, status: 'compacted' },
      })
    }
    // 三路复位对称（SUG-新2）
    this.deps.onCompactingStateChange?.(sessionId, false)
    // occupancy #6（D2 迁移）：compaction_end（成功/失败/aborted 三路均复位）→ 'compacting-end'。
    // 原语派生 isCompacting=false + 合并 compacting=false；上方通道同原语行，幂等去重。
    this.deps.onOccupancyTransition?.('compacting-end')
    // session-trace 增量路径（A33）：compaction entry 的 append 先于 compaction_end emit
    //（时序已核实，design D4），成功/aborted 路径都补充拉取（aborted 无新 entry 时 sync 内部
    // 空 delta 不广播）；failed 路径也补——追赶式拉取以 pi 侧实际状态为准。
    this.deps.onTraceSync?.(sessionId, 'compaction_end')
  }
}
