/**
 * CompactionNotifier — compaction 生命周期事件编排（M4 事件驱动：interpreter 唯一源）。
 *
 * [协作对象，T4 拆分] 从 event-interpreter.ts 按变化原因抽出：compaction_start/end 到 WS 帧
 * 广播（session.compacting / session.compacted / message.compactionSummary / message.error）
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
  /** context 事件失效（成功 compaction 后以 estimatedTokensAfter 刷新用量）。 */
  onContextUpdate?: (sessionId: string, data: { inputTokens: number; totalTokens: number }) => void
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

/**
 * 落盘信号（smart-context customStart）命中的 compaction entry 判读结果：帧字段口径与
 * CompactionNotifier.onCompactionEnd 成功分支的 live 帧一致（summary/tokensBefore，消费方
 * core registry readCompactionSummary 防御读取，缺省字段不进帧）。
 */
export interface CompactionEntryView {
  summary?: string
  tokensBefore?: number
}

/**
 * 从 get_entries entry 列表选落盘信号对应的 compaction entry（C1 分界行实时化，纯函数）。
 *
 * 选择序：compactionId 可定位 → 按 id 精确匹配；定位失败 / 未携带 id → 取列表尾部最近一条
 * compaction entry（信号与落盘同帧产生，尾部即本次 entry；id 查不到的已登记漂移窗口 =
 * 信号迟到时另有压缩抢先落盘，取尾部仍是「最近一次压缩」的正确呈现）。完全无 compaction
 * entry → undefined（消费方降级：不发帧、warn 留痕）。
 *
 * 入参用 unknown 数组 + 形状收窄（isRecord 式防御解析）：entry 来自 pi get_entries RPC
 * 响应，services 层不引入 infra/pi 数据模型类型依赖（PI_EVENT 常量先例——跨层只过值与形状，
 * 不过类型引用）。
 */
export function pickCompactionEntryForSignal(
  entries: readonly unknown[] | undefined,
  compactionId?: string,
): CompactionEntryView | undefined {
  if (!entries || entries.length === 0) return undefined
  const compactions = entries.filter(isCompactionEntryShape)
  if (compactions.length === 0) return undefined
  const byId = compactionId !== undefined ? compactions.find((e) => e.id === compactionId) : undefined
  const target = byId ?? compactions[compactions.length - 1]
  return {
    summary: typeof target.summary === 'string' ? target.summary : undefined,
    tokensBefore: typeof target.tokensBefore === 'number' ? target.tokensBefore : undefined,
  }
}

/** compaction entry 最小形状收窄（pi CompactionEntry：type/id + summary/tokensBefore）。 */
function isCompactionEntryShape(
  entry: unknown,
): entry is { id: unknown; summary: unknown; tokensBefore: unknown } {
  return (
    typeof entry === 'object' && entry !== null &&
    (entry as { type?: unknown }).type === 'compaction' &&
    'id' in entry
  )
}

/**
 * [chat-log R1] 落盘信号的 compaction entry **原样**取出（供日志 `entry{type:compaction}` 记录）。
 *
 * 与 pickCompactionEntryForSignal 的分界：那个只摘 summary/tokensBefore 两个字段喂 live 分界行
 * 帧；本函数返回 pi 权威 entry 原对象（含 firstKeptEntryId / details 等），因为日志记录要经
 * core replayEntries 重放出与文件侧**同一形态**的压缩提示行——重造字段会丢 firstKeptEntryId
 * 等折叠输入。选择序与上者一致（id 精确定位 → 尾部最近一条）。
 */
export function pickCompactionEntryForRecord(
  entries: readonly unknown[] | undefined,
  compactionId?: string,
): Record<string, unknown> | undefined {
  if (!entries || entries.length === 0) return undefined
  const compactions = entries.filter(isCompactionEntryShape)
  if (compactions.length === 0) return undefined
  const byId = compactionId !== undefined ? compactions.find((e) => e.id === compactionId) : undefined
  const target = byId ?? compactions[compactions.length - 1]
  return target as unknown as Record<string, unknown>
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
      // 成功额外发 compactionSummary 进对话流 + applyContextUpdate 刷新 context 用量。
      if (ev.result) {
        // 归因降噪（2026-09-19）：成功 compaction 即上下文前缀被重写——先标记后发帧（同
        // 同步临界段内无时序窗口；标记只影响后续样本的归因注解，不阻断本帧发送）。
        this.deps.onContextRewritten?.()
        const r = ev.result as { summary?: string; tokensBefore?: number; estimatedTokensAfter?: number }
        // [D2 closure] 恒发帧（原 `if (r.summary)` 真值门删除，conversation-turn-attribution-
        // closure D2）：pi appendCompaction 无条件落盘（手动 :1432 / auto :1670），summary 缺失的
        // 成功 compaction 旧逻辑 live 无消息、重开有 reducer fallback「上下文已压缩」行（登记
        // 例外④）。下游已全就绪——shared CompactionSummary.summary 可选、registry
        // readCompactionSummary 空串透传门（`s !== undefined`，实施审查 MF-1：truthiness 门会把
        // '' 丢成 undefined 制造两侧内容分叉）+ 条件窄化、reducer `summary ?? fallback`——
        // undefined 与 '' 两种形态各自两侧同值同路径（E4b/E4c 锁定）。
        send({
          type: 'message.compactionSummary',
          payload: {
            sessionId,
            summary: r.summary,
            tokensBefore: r.tokensBefore,
            timestamp: Date.now(),
          },
        })
        if (typeof r.estimatedTokensAfter === 'number' && r.estimatedTokensAfter > 0) {
          // compact 后无 turn_end，context 用量不会自动刷新。用 pi 返回的估算值触发 applyContextUpdate。
          this.deps.onContextUpdate?.(sessionId, {
            inputTokens: r.estimatedTokensAfter,
            totalTokens: r.estimatedTokensAfter,
          })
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
