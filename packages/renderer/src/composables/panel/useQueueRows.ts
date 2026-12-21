/**
 * useQueueRows —— composer 队列区（QueueBubble）数据源与撤销/重试编排（投递所有权内核 u3c / D7；
 * 消息域收敛：字段 messageId + 失败重试 = 同内容重新提交）。
 *
 * **单一数据源**：队列条目 = `session.delivery` 状态帧派生视图（core `getDeliveryProjectionRef()`，
 * state topic last-value 全量快照）。随报文更新的旧通路已随内核迁移退役：
 * - `queue_update`（steering/followUp 快照）不再直驱 UI（内核内部回执用，D7）；
 * - `useCompactQueue`（本地 defer 队列）整体退役（设计 §3.1 删除范围：入队/flush/S1/timer/
 *   熔断/confirmDelivery/drain 全部由内核 backoff+settled+watchdog、delivery.cancel/drain、
 *   送达回执接管）。
 *
 * 派生视图过滤（`deliveryQueueEntries`）：lane ≠ 'direct' 且 state ≠ 'delivered'——
 * - direct 投递路径：乐观气泡原位保留待确认（送达回执抵消 inflight 占位，D7），不进队列区；
 * - delivered：已入 transcript（reducer 权威），队列区隐去；
 * - queued / in-flight / failed：队列区一行（三态可见，G3「排队中/投递中」）。
 * 刷新/重连后队列区不丢：状态在 runtime 内核，state 帧重放即恢复（D7 效果项）。
 * 谓词本体已下沉 core（remote-use U20：`@taiji/core` `deliveryQueueEntries`，queue-projection
 * 单一定义点）——桌面消费点（本文件 + ActivityStrip）与移动壳队列条同源引用，防第二定义点。
 *
 * preview 直用帧值：runtime 帧装配（session-delivery-topic `deliveryPreview`）已剥投递标记
 * 并截断，帧契约测试断言无标记——显示层不再二次剥除（单点剥离，防双规则漂移）。
 * 队列区堆叠序（failed 置顶 / 全量卡片 +N 角标计数）见 `stackRows`（显示序，不改帧序语义）。
 *
 * × 撤销（V9/V10）：queued 态立即移除；投递中（pi 槽位）走内核 clear_queue 全收 → 标记识别
 * → 其余条目保持相对序重投（收回-重投复用对账器路径）。reply.cancelled=false = 不可撤
 * （已 delivered 或收回失败），提示「已投递不可撤」（§3.4）。撤销成功的全文 + segments
 * 快照交 `deps.restoreDraft` 回输入框草稿（ADR-0043 Segment[] 模型）。并发撤销（双行连点 /
 * 与对账器同帧）由 runtime 兑现移交表闭环（chat-flow-consistency Q1：他径兑现的 cancel 应答
 * 同样返回 cancelled:true 携带全文）。
 *
 * 重试（§3.4 失败行；消息域收敛后口径）：重试钮入口按 failed 态派生（wire `failed` = runtime
 * 侧帧装配按条目 `lastError` 在场派生，见 session-delivery-topic `frameStateOfEntry`——前端
 * 读派生态即读 lastError 事实，不持第二状态源）。点击 = 先 `delivery.cancel` 取回失败条目
 * 全文 + segments 快照（同时移除失败条目，防旧条目留队双投），再 `delivery.submit` 以同内容
 * 重新提交（runtime 生成新 messageId = 新消息，幂等不由前端承诺）；submit 失败时全文回草稿
 * （内容不丢）。前身 `delivery.resync` 重报链已退役——resync 收敛为「返回当前 pending 投影」
 * 的对账只读通道，不再承担重试语义。
 *
 * ✎ 编辑（chat-flow-consistency D6）：行入口直通 deps.beginEdit（composer-shell 实现）——
 * 单锚定判定 → delivery.peek 取全文预填 + 锚定来源条目 id；发送时经 shell 分流通
 * delivery.edit 原位替换（位置不变 id 不变）。锚定活性/解除/提示条状态全在壳层。
 *
 * [ADR-0049] 本 composable 仅持展示态/瞬态的 per-session 分区（撤销单飞标志，
 * useSessionScopedState 工厂），数据态零持有——派生视图分区由 core 派生视图 ref 持有（内核
 * 状态帧是 runtime 派生视图数据），行派生为 per-call computed，session 切换/销毁无残留范围。
 */
import { computed, reactive, type ComputedRef } from 'vue'
import { useI18n } from 'vue-i18n'
import type { Segment } from '@taiji/shared'
import { deliveryQueueEntries, getDeliveryProjectionRef } from '@taiji/core'
import type { DeliveryFrameEntry } from '@taiji/core'
import { useSessionScopedState } from '@/composables/useSessionScopedState'
import { delivery } from '@/api/domains/delivery'
import { useChatStore } from '@/stores/chat'
import { useToast } from '@/composables/useToast'

/** 队列区一行（展示侧所需最小字段；lane 只参与过滤不掉进行数据）。 */
export interface QueueRow {
  /** 内核条目 id = runtime messageId，撤销/重试/编辑的对账锚 */
  messageId: string
  /** 文本预览（runtime 侧可能截断——**禁止当全文消费**；草稿恢复走 cancel reply 全文，D7） */
  preview: string
  /** wire 四态：queued（排队中）/ delivering（投递中）/ failed（发送未确认，可重试）/
   *  delivered（帧内窗口态，被谓词滤除）。failed = runtime 帧装配按条目 lastError 在场派生，
   *  本态即失败事实的唯一可见载体（前端不持第二状态源）。 */
  state: DeliveryFrameEntry['state']
}

/** 收起态堆叠可见层数（depth 0..2；OD QueuedSendStack 同款三层裁剪，其余层收起态隐藏）。 */
export const QUEUE_VISIBLE_MAX = 3

/**
 * 队列区堆叠序口径（**唯一定义点**，QueueBubble 显示消费）：failed 行置顶——失败条目
 * （受理失败 / 断连未确认两成因）占用最浅 depth 层（收起态 depth 0..2 可见窗），
 * 重试/撤销入口不落入被裁剪层静默滞留（§3.4）；其余行保持帧序。**不裁剪行**——全部行
 * 渲染为卡片，收起态 depth>2 层由 CSS（data-overflow）隐藏而非 DOM 移除，保 enter/exit
 * 动画跨可见窗边界可用（OD QueuedSendStack 同款，overflowCount 只喂 +N 信息角标）。
 * 仅显示序：不改 `deliveryQueueEntries` 的内核 FIFO 帧序语义。
 *
 * 溢出计数状态感知：failed 行收起态豁免裁剪（§3.4 恒可见——重试/撤销入口必须可达，
 * QueueBubble inactiveOf/data-overflow 同口径豁免），故 failed 全部失败行不计入溢出，
 * +N 只计被裁剪的非 failed 行（可见窗先被 failed 占满时非 failed 行全溢出）。
 */
export function stackRows(rows: readonly QueueRow[]): { ordered: QueueRow[]; overflowCount: number } {
  const failed = rows.filter((r) => r.state === 'failed')
  const active = rows.filter((r) => r.state !== 'failed')
  // 被裁剪的非 failed 行 = active 数 − 可见窗给非 failed 行留的层数（failed 占窗后余量，负则 0）
  const overflowCount = Math.max(0, active.length - Math.max(0, QUEUE_VISIBLE_MAX - failed.length))
  return {
    ordered: [...failed, ...active],
    overflowCount,
  }
}

/** 撤销/重试回草稿的注入点（Composer 壳提供——草稿/chip 操作属壳层 DOM 能力，本层不直连 inputRef）。 */
export interface QueueRowsDeps {
  /**
   * 撤销（×）成功后把消息送回输入框草稿。空输入 → 按 segments 整段恢复（text + chips）；
   * 已有输入 → 追加不覆盖（用户正在输入的内容不丢）。实现见 composer-shell。
   * 重试路径 submit 失败时同样经本注入兜底回草稿（内容不丢）。
   */
  restoreDraft: (payload: { text: string; segments?: Segment[] }) => void
  /**
   * ✎ 编辑入口（chat-flow-consistency D6）：单锚定不变式判定（同行幂等 no-op / 跨行拦截）
   * → delivery.peek 取全文 → 预填 composer 草稿 + 锚定来源条目 id（条目本身不动）。
   * 实现见 composer-shell（锚定分区 / peek RPC / 预填二分 / 提示条状态都在壳层，
   * 判定逻辑下沉 core queue-edit-anchor 双壳同源）。反馈（conflict toast / peek 失败提示）
   * 由实现方承担。
   */
  beginEdit: (messageId: string) => void
}

/** per-session 展示态分区（ADR-0049 工厂分区；数据态不在此）。 */
interface QueueUiPartition {
  /** 会话级撤销单飞（Q10）：在途取消/重试的条目 id；null = 无在途操作 */
  cancelling: string | null
}

export function useQueueRows(
  sessionId: ComputedRef<string | null>,
  deps: QueueRowsDeps,
): {
  rows: ComputedRef<QueueRow[]>
  hint: ComputedRef<string>
  onCancelEntry: (messageId: string) => Promise<void>
  /** ✎ 编辑（chat-flow-consistency D6）：单锚定判定 + peek 预填 + 锚定登记（编排见 deps.beginEdit） */
  onEditEntry: (messageId: string) => void
  onRetryEntry: (messageId: string) => Promise<void>
  /** 「重试全部失败项」（Q5）：failed ≥2 时由组件显示入口，按显示序逐条重试 */
  onRetryAllFailed: () => Promise<void>
} {
  const { t } = useI18n()
  const chatStore = useChatStore()
  const toast = useToast()
  const projection = getDeliveryProjectionRef()
  const ui = useSessionScopedState(sessionId, () => reactive<QueueUiPartition>({ cancelling: null }))

  const rows = computed<QueueRow[]>(() => {
    const sid = sessionId.value
    if (!sid) return []
    // preview 直用帧值（runtime 装配已剥标记截断，见文件头）——本层不做二次文本加工
    return deliveryQueueEntries(projection.value.get(sid) ?? []).map((e) => ({
      messageId: e.messageId,
      preview: e.preview,
      state: e.state,
    }))
  })

  /** 行 hover title：按占用分档（compacting > bash > 交接 > settling；与发送位/活动条同一 sessionPhase 真值）。 */
  const hint = computed(() => {
    const sid = sessionId.value
    if (!sid) return t('panel.queueBubble.pendingHint')
    const phase = chatStore.sessionPhase(sid)
    if (phase.compacting) return t('panel.queueBubble.pendingHintCompacting')
    if (phase.bash) return t('panel.queueBubble.pendingHintBash')
    if (phase.handingOff) return t('panel.queueBubble.pendingHintHandingOff')
    if (phase.turn !== 'idle') return t('panel.queueBubble.pendingHintSettling')
    return t('panel.queueBubble.pendingHint')
  })

  async function onCancelEntry(messageId: string): Promise<void> {
    const sid = sessionId.value
    if (!sid) return
    // 会话级撤销单飞（Q10，UX 防抖定位——正确性不依赖它，Q1 移交表已闭环并发撤销）：
    // 本会话已有在途取消/重试则忽略本次点击（防误触双击发两条 cancel RPC）；分区隔离 =
    // 不同会话的队列区互不阻塞。RPC 有界（delivery.cancel 挂 RPC 兜底超时），单飞不会
    // 永久卡死；忽略静默（防抖静默惯例，与移动壳 aria-disabled 同款）。复位锚定进入时
    // 捕获的分区引用（中途切 session 不误复位新分区，旧分区随 RPC 完成复位）。
    const partition = ui.current.value
    if (partition.cancelling !== null) return
    partition.cancelling = messageId
    try {
      // 失败域拆分：cancelDelivery RPC / restoreDraft 回草稿是两个独立失败情形——混在一个 try
      // 会把「回草稿失败」误标成「撤销失败」（撤销已成功、行随 state 帧消失，文案与事实相反）。
      let reply: Awaited<ReturnType<typeof delivery.cancelDelivery>>
      try {
        reply = await delivery.cancelDelivery(sid, messageId)
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        toast.error(t('panel.queueBubble.cancelFailed', { msg }))
        return
      }
      if (!reply.cancelled) {
        // 不可撤（已 delivered / 收回失败）：明确反馈而非静默——条目由对账器下轮兜底（§3.4）
        toast.error(reply.reason ? t('panel.queueBubble.cancelUnavailableWithReason', { reason: reply.reason }) : t('panel.queueBubble.cancelUnavailable'))
        return
      }
      // runtime 契约承诺 cancelled=true 携带完整文本——缺失/空白是契约违规，出声而非静默回
      // 空草稿（条目已撤销，静默 = 用户文本无痕丢失且无重输提示）。
      const content = reply.content ?? ''
      if (!content.trim()) {
        toast.error(t('panel.queueBubble.restoreContentMissing'))
        return
      }
      try {
        deps.restoreDraft({ text: content, segments: reply.segments })
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        toast.error(t('panel.queueBubble.restoreDraftFailed', { msg }))
      }
    } finally {
      partition.cancelling = null
    }
  }

  /** ✎ 编辑入口编排（D6）：行级入口直通壳层 beginEdit（单锚定/peek/预填全在壳层实现）。 */
  function onEditEntry(messageId: string): void {
    deps.beginEdit(messageId)
  }

  /**
   * 失败行重试（消息域收敛口径）：两步编排——
   * ① `delivery.cancel` 移除失败条目并取回全文 + segments 快照（失败条目仍是 pending，
   *    cancel 恒可撤；先移除防旧条目留队与重投双投）；
   * ② `delivery.submit` 同内容重新提交（runtime 生成新 messageId = 新消息，幂等不由前端
   *    承诺）。② 失败时全文 + segments 回草稿兜底（内容不丢，用户可直接重发）。
   */
  async function onRetryEntry(messageId: string): Promise<void> {
    const sid = sessionId.value
    if (!sid) return
    const partition = ui.current.value
    if (partition.cancelling !== null) return
    partition.cancelling = messageId
    try {
      let reply: Awaited<ReturnType<typeof delivery.cancelDelivery>>
      try {
        reply = await delivery.cancelDelivery(sid, messageId)
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        toast.error(t('panel.queueBubble.retryFailed', { msg }))
        return
      }
      if (!reply.cancelled) {
        toast.error(reply.reason ? t('panel.queueBubble.cancelUnavailableWithReason', { reason: reply.reason }) : t('panel.queueBubble.cancelUnavailable'))
        return
      }
      const content = reply.content ?? ''
      if (!content.trim()) {
        toast.error(t('panel.queueBubble.restoreContentMissing'))
        return
      }
      try {
        await delivery.submitDelivery(sid, content, undefined, reply.segments)
      } catch (e) {
        // 重新提交失败：条目已撤、新条目未受理——全文回草稿兜底（内容不丢）
        deps.restoreDraft({ text: content, segments: reply.segments })
        const msg = e instanceof Error ? e.message : String(e)
        toast.error(t('panel.queueBubble.retryFailed', { msg }))
      }
    } finally {
      partition.cancelling = null
    }
  }

  /** 「重试全部失败项」（Q5）：按显示序（failed 置顶序）逐条走单条重试编排（顺序即提交序）。 */
  async function onRetryAllFailed(): Promise<void> {
    const failedIds = rows.value.filter((r) => r.state === 'failed').map((r) => r.messageId)
    if (failedIds.length === 0) return
    for (const id of failedIds) {
      await onRetryEntry(id)
    }
  }

  return {
    rows,
    hint,
    onCancelEntry,
    onEditEntry,
    onRetryEntry,
    onRetryAllFailed,
  }
}
