/**
 * composer-send —— 发送/停止逻辑（G4 重构抽取：收起态发送与浮层发送共用同一
 * 编排，输入源参数化）。逻辑本体自 Composer.vue 原样迁移（行为不变，r2-s2 枝 2；
 * 消息域收敛更新幂等口径）：
 * - 发送口径（消息域收敛）：消息身份（messageId）由 runtime 生成随回执返回，前端
 *   不发号；发送失败后重发 = 新消息（新 id），UI 不承诺幂等（回执丢失重发可能双投，
 *   与桌面同口径可接受）
 * - 锚定编辑分流（chat-flow-consistency D6）：锚定在册 → delivery.edit 原位替换
 * - 契约外异常防御：回填 + 错误行，core send 契约内不 throw
 * - timing 分流（G6，spec §10.12/§11.4）：followUp 意图 + 活跃回合 → useChat.followUp
 *   通路（本轮停处延展）；其余（steer 默认/空闲）→ send 通路（runtime lane 判定）
 */
import { computed, ref, watch, type Ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { isActiveTurnPhase, segmentsToPrompt } from '@taiji/shared'
import { attachmentsOf, clearReadyAttachmentsById, readyImageSegmentsOf } from '../shell/attachments'
import { showToast } from '../shell/toast'
import type { Segment } from '@taiji/shared'
import { appendActionNotice, chatStore, clearQueueEditFor, editDelivery, queueEditAnchorOf, useChatInstance } from '../shell/app-runtime'
import { closeSheet } from '../shell/sheet-manager'
import { showErrorBar } from '../shell/error-bar'
import type { DeliveryTiming } from './delivery-timing'

/** 输入源抽象：收起态 = 草稿文本段；浮层态 = ComposerInput 实例段（双消费点字面量实现：Composer.vue + InputOverlay.vue——oe-exempt:20261207:test:静态计数不识别 vue SFC 内字面量实现，接口先立承载双宿主共享） */
export interface ComposerSendInputSource { // oe-exempt:20261207:wip:双宿主（收起态草稿源 + 浮层实例源）共享契约，SFC 字面量实现未被计数识别
  getSegments: () => Segment[]
  clearInput: () => void
  /** 失败回填（重发与异常两路共用） */
  restore: (segments: Segment[]) => void
}

export function useComposerSend(
  sessionIdRef: Ref<string>,
  input: Ref<ComposerSendInputSource | null>,
  timing: Ref<DeliveryTiming>,
  /** 表单型 ask 锁（§9.2.4-2/AC-14/裁决 C12：ask 表单在场 → Composer 保留起草，发送钮与
   *  投递时机 caret 禁用 + 提示行；未传 = 不锁——浮层宿主未接锁信号前的缺省形态） */
  askLock?: Ref<boolean>,
) {
  const { t } = useI18n()

  const askLocked = computed(() => askLock?.value === true)
  const effectivePhase = computed(() => {
    const sid = sessionIdRef.value
    const phase = chatStore.sessionPhase(sid)
    return chatStore.isActive(sid) && phase.turn === 'idle' ? { ...phase, turn: 'dispatching' as const } : phase
  })
  const activeTurn = computed(() => isActiveTurnPhase(effectivePhase.value.turn))
  /** 无内容 + 会话占用（回合进行中/压缩中）→ 停止按钮；bash 不参与（D5 采用 2） */
  const showStop = computed(() => !hasInput.value && (activeTurn.value || effectivePhase.value.compacting))
  /** 停止 title 两档（对齐桌面 sendButtonStopTarget 规则：回合中止优先于压缩取消） */
  const stopTarget = computed<'compacting' | 'turn' | null>(() => {
    const phase = effectivePhase.value
    if (phase.turn === 'dispatching' || phase.turn === 'generating') return 'turn'
    if (phase.compacting) return 'compacting'
    if (phase.turn === 'settling') return 'turn'
    return null
  })
  /** 发送按钮排队角标（有内容 ∧ 回合进行中/压缩中——bash 不参与、空闲无角标，D5 采用 3） */
  const queueBadge = computed(() => hasInput.value && (activeTurn.value || effectivePhase.value.compacting))
  /** 文本内容（ComposerInput @input / 草稿变化驱动） */
  const hasText = ref(false)
  /** 可发送内容 = 文本 ∨ 就绪附件（S3-B01：此前只看文本，纯图消息按钮恒 disabled，
   *  而 onSend 本身已支持 img-only——能力在、入口不可达） */
  const hasInput = computed(() => hasText.value || attachmentsOf(sessionIdRef.value).value.some((a) => a.state === 'ready'))
  function reportHasInput(next: boolean): void {
    hasText.value = next
  }

  /** 发送失败内联错误行（D6，respondFailedId 范式：新尝试或切换 session 时不残留） */
  const sendFailed = ref(false)
  watch(
    () => sessionIdRef.value,
    () => {
      sendFailed.value = false
    },
  )

  // ── 发送口径（消息域收敛）────────────────────────────────────────
  // 前身 resendKey 幂等复用键已随消息域收敛退役：runtime 生成 messageId 后前端无键可复用，
  // 发送失败后的重发 = 新消息（新 id），UI 不承诺幂等。

  /** 发送：segments 交 core 编排（timing 分流 G6）。在途守卫 = S2-F2（双击第二条提交不受理）。
   *  askLock 统一早退（§9.2.4-2/AC-14/裁决 C12，Wave-C 疑点复核收口）：锁在 send 入口单一裁决——
   *  UI 层 disabled 只是表象，浮层 Enter 守卫/钮 disabled 之外的一切编程路径（重试链/注入/未来入口）
   *  在此收口，保证 ask 表单在场时零投递（queue 不增长）。 */
  const sendInFlight = ref(false)
  async function onSend(): Promise<void> {
    if (sendInFlight.value) return
    if (askLocked.value) return
    sendInFlight.value = true
    try {
      await deliverOnce()
    } finally {
      sendInFlight.value = false
    }
  }

  /** 发送成功收尾（成功路径单点）：清输入 + 收层。失败路径不经过此点——错误行/回填
   *  保留可重试。closeSheet 幂等（无槽位 no-op）：收起态发送（无浮层）同链无害。 */
  function finishAfterSuccess(src: ComposerSendInputSource): void {
    closeSheet()
    src.clearInput()
  }

  async function deliverOnce(): Promise<void> {
    const sid = sessionIdRef.value
    const src = input.value
    if (!src) return
    const textSegments = src.getSegments()
    const imageSegments = readyImageSegmentsOf(sid)
    const segments: Segment[] = [...textSegments, ...imageSegments]
    // 本次发送携带的附件 id 集（S3-B02：成功后只清这批——按状态全量清会把在途发送期间
    // 刚上传完成的附件一起清掉，用户以为已发出，实际从未进消息）
    const sentAttachmentIds = imageSegments.map((sg) => sg.id)
    if (segments.length === 0) return
    sendFailed.value = false
    try {
      const anchorMessageId = queueEditAnchorOf(sid)
      if (anchorMessageId !== null) {
        // segments 透传（P3-3：编辑含 chip 的排队条目不降级——content 仅作 prompt 序列化
        // 投影，segments 原样交 runtime 供队列行 badge/取消回填语义保真）
        const reply = await editDelivery(sid, anchorMessageId, segmentsToPrompt(segments), segments)
        clearQueueEditFor(sid)
        if (reply.edited) {
          finishAfterSuccess(src)
          clearReadyAttachmentsById(sid, sentAttachmentIds)
          return
        }
        showErrorBar(t(editReplyNoticeKey(reply.reason)))
        if (!(await deliverNew(sid, segments, src))) return
        finishAfterSuccess(src)
        clearReadyAttachmentsById(sid, sentAttachmentIds)
        return
      }
      if (!(await deliverNew(sid, segments, src))) return
      clearReadyAttachmentsById(sid, sentAttachmentIds)
    } catch (e) {
      // 回填只传文本段（S3-C02）：image 段归属 attachments Map（壳层唯一 owner），
      // 把 image 段交回输入框会让 restore 追加 image-chip，而 Map 条目仍是 ready →
      // 重发时同一张图进两条 image 段（输入框 badge + tray 双呈现）。
      src.restore(textSegments)
      sendFailed.value = true
      console.error('[composer] send failed:', e)
      return
    }
    finishAfterSuccess(src)
  }

  async function deliverNew(sid: string, segments: Segment[], src: ComposerSendInputSource): Promise<boolean> {
    // timing 分流（G6）：followUp 意图 + 活跃回合 → followUp 通路（本轮停处延展，
    // core submitNewMessage 下一轮语义）；其余 → send（runtime lane 判定统一提交）。
    // 非活跃的 followUp 意图按 core followUp 契约退化为普通发送（避免死键）。
    let delivered: boolean | undefined
    if (timing.value === 'followUp' && activeTurn.value) {
      delivered = await useChatInstance.followUp(sid, segments)
    } else {
      delivered = await useChatInstance.send(sid, segments)
    }
    if (delivered === false) {
      src.restore(segments)
      sendFailed.value = true
      return false
    }
    // §9.2.5 反馈分流（事实判定必须在 deliverNew **之前**采样：send 回执后 core 已
    // addPendingSend，isActive 恒 true——提交后读会把空闲直发误判成入队，P1-A 审查修复）
    const wasIdleBeforeSubmit = !activeTurn.value
    if (wasIdleBeforeSubmit) {
      // 空闲直发 = 受理即开新轮：「已开始新一轮生成」流内通知（活跃期提交不发——
      // 队列/本轮延展非新轮，产假通知）。每次受理都是独立新消息（消息域收敛：前端
      // 无幂等键），逐次 append 与事实一致，无需去重簿记。
      appendActionNotice(sid, t('mobile.notices.turnStarted'))
    } else {
      // 活跃回合期提交 = 入队：「已加入发送队列」Toast（§17.4 低风险成功反馈；
      // 流内 notice 不重复接）
      showToast(t('mobile.toast.queued'))
    }
    return true
  }

  /** edit 回执 reason → 错误条文案 key（四值分型，Q3；undefined = 契约违规按 unconfirmed 口径兜底）。
   *  v13.1 扩档：'busy'（C01-2 出站交接窗忙拒）/ 'persist-failed'（C05-4 写盘失败显式失败）——
   *  persist-failed 与契约违规同落 unconfirmed 口径（与 feat 侧原实现一致）。 */
  function editReplyNoticeKey(reason: 'delivered' | 'unconfirmed' | 'cancelled' | 'not-found' | 'busy' | 'persist-failed' | undefined): string {
    switch (reason) {
      case 'delivered':
        return 'mobile.queueStrip.editDelivered'
      case 'cancelled':
        return 'mobile.queueStrip.editCancelled'
      case 'not-found':
        return 'mobile.queueStrip.editNotFound'
      case 'busy':
        return 'mobile.queueStrip.editBusy'
      default:
        return 'mobile.queueStrip.editUnconfirmed'
    }
  }

  /** 中止会话当前占用（v1 承接 + §6.20 动作通知；S3-A4/B06 事实判定口径）：
   *  ① 无占用即无停止语义（自然结束瞬间点停止不 abort 不插通知——ADR-0122 不造假事实）；
   *  ② abort 回执成立 ≠ 回合已停（core abort 恒 resolve）——以 abort 后的实际状态为判据，
   *  确实不再活跃才插「已中断」，仍活跃不插。 */
  async function onStop(): Promise<void> {
    const sid = sessionIdRef.value
    if (!activeTurn.value && !effectivePhase.value.compacting) return
    try {
      await useChatInstance.abort(sid)
      if (!chatStore.isActive(sid)) appendActionNotice(sid, t('mobile.notices.turnAborted'))
    } catch (e) {
      // 降级策略（best-effort 中断，v1 承接语义原样迁移）：abort RPC 失败不传播不提示——
      // turn 收尾由断连/runtime 事件兜底（core finalize 链）；console 留排障依据。
      console.error('[composer] abort failed:', e)
    }
  }

  return {
    effectivePhase,
    activeTurn,
    askLocked,
    showStop,
    stopTarget,
    queueBadge,
    hasInput,
    reportHasInput,
    sendFailed,
    onSend,
    onStop,
  }
}
