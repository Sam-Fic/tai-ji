/**
 * useSkillNoticeStream —— skill 注入提示的呈现编排（composer-multi-skill-injection u5；
 * filelog-verify 枝起渲染源迁到记录投影，本编排只承载 live toast）。
 *
 * 职责（单一变化原因「skill 注入提示数据」）：
 * - 内联行渲染源 = core 记录投影（notice{kind:'skill'} → skill-notice 系统消息，见
 *   skillNoticeEntriesOfMessages / useSkillNoticeStreamItems）——记录层 key 幂等 + 随快照
 *   收敛，切回 / WS 重连 / 重开 session 后行稳定可得（原 live 分区是每次组件挂载新建的
 *   实例态 Map，skill 帧恰落 MessageStream 卸载/重挂窗口时写入丢失，是 F-R3 真机恒红的根因）。
 * - toast：订阅 session.skillNotice（payload 带 sessionId，routeInbound FALLBACK 走 session
 *   通道）；失效类（D8：skill_missing/skill_read_failed/marker_malformed/mapping_unavailable）
 *   必 toast（禁静默）；降级类（D6：budget_exceeded/context_window_unavailable）仅内联
 *   不 toast；无消息锚点（messageId 缺省：steer/followUp 路径）时降级类也 toast 兜底
 *   （保守可用方向，实施计划 §5 合理偏差登记）。
 *
 * 幂等去重（toast 簿记）：signature = messageId|reason|skills——runtime 对 bus.publish 的
 * 帧可能经 reconcile 回放重放（seq gap 回拉），双 panel 同 session 多实例也各有一条订阅；
 * 同签名只入分区一次、只 toast 一次。
 */
import { computed, reactive, type ComputedRef, type DeepReadonly, type Ref } from 'vue'
import i18n from '@/i18n'
import type { Message, ServerMessageMap } from '@taiji/shared'
import { SKILL_NOTICE_CUSTOM_TYPE, SKILL_NOTICE_REASONS } from '@taiji/shared'
import type { RenderItem } from '@taiji/core/domain/chat'
import { useSessionScopedState } from '@/composables/useSessionScopedState'
import { useSessionEvents } from '@/composables/features/chat/useSessionEvents'
import { useToast } from '@/composables/useToast'

/** SkillNoticeReason 联合从 protocol 契约索引提取（shared index.ts 未单独导出该联合，
 *  不越权补登记——与 runtime skill-injector 同款单一事实源）。 */
export type SkillNoticeReason = ServerMessageMap['session.skillNotice']['reason']

/** notice 锚读取（消息域收敛读兼容单点）：锚字段 = messageId（锚值 = runtime 签发 messageId）。
 *  L1 落地的 live wire / 旧记录 details 键名仍为 clientUuid（值已是 marker 提取的 messageId，
 *  与 core notice-record 读侧同款回落）——本读口先读 messageId，旧键回落至协议/记录键收口后
 *  随读兼容一并退役（退役条件 = skill-notice-publisher wire 键改名落盘）。 */
function noticeAnchorOf(payload: { messageId?: string; clientUuid?: string }): string | undefined {
  return payload.messageId ?? payload.clientUuid
}

/** reason 词表运行时守卫（值单源 = shared SKILL_NOTICE_REASONS）。 */
const SKILL_NOTICE_REASON_SET: ReadonlySet<string> = new Set<string>(SKILL_NOTICE_REASONS)

function isSkillNoticeReason(value: string): value is SkillNoticeReason {
  return SKILL_NOTICE_REASON_SET.has(value)
}

/** 单条 skill 注入提示（内联行 entry；id = 记录 key，渲染源 = core 记录投影）。 */
export interface SkillNoticeEntry {
  /** 稳定渲染 key（virtua item key，`n-` 前缀与 renderKey 的 t-/s- 空间区分）= 记录幂等键。 */
  id: string
  /** 消息锚点 = runtime 生成的 messageId（发送文本 `<!--taiji:msg:<uuid>-->` 标记身份，标记
   *  uuid 即 runtime messageId——消息域收敛单形态）。缺省 = 无锚点（steer/followUp / 纯文本
   *  消息），仅 toast 呈现不内联。 */
  messageId?: string
  reason: SkillNoticeReason
  /** 受影响 skill 名（runtime 侧已去重；marker_malformed 提取不出 name 时可为空数组）。 */
  skills: string[]
}

/** 降级类（整条降级为标记模式注入，badge 提示两文案可区分——场景 2③/2b②）。
 *  失效类 = reason 全集闭集的补集（D8 四类），判定统一走 isDegradeReason，双集合不并存防漂移。 */
const DEGRADE_REASONS: ReadonlySet<SkillNoticeReason> = new Set(['budget_exceeded', 'context_window_unavailable'])

/** 提示形态判定（toast 策略与 SkillNoticeInline 视觉 variant 共用单一来源）。 */
export function isDegradeReason(reason: SkillNoticeReason): boolean {
  return DEGRADE_REASONS.has(reason)
}

/** MessageStream 渲染项全集：core RenderItem 三态 + skill notice 项（u5 新增，仅存在于
 *  MessageStream 的渲染层拼接，不进 core RenderItem union——core 类型不在 renderer 领地）。
 *  entry 用 DeepReadonly：渲染层只读消费（分区内的 mutable 原型不经此类型外泄）。 */
export type SkillNoticeStreamItem = RenderItem | { kind: 'skillNotice'; entry: DeepReadonly<SkillNoticeEntry> }

/** per-session 分区状态：seen 做 toast 幂等去重，entries 是去重簿记（渲染源已迁记录投影）。 */
// @data-owner #27 —— #27 skill 注入提示的 renderer 消费分区（live-only 瞬态，会话内存态
// 不落盘；权威广播写入口/live-only 语义见登记表主表 #27 行，非第二写方）
interface SkillNoticePartition {
  seen: Set<string>
  entries: SkillNoticeEntry[]
}

function createPartition(): SkillNoticePartition {
  return reactive({ seen: new Set<string>(), entries: [] as SkillNoticeEntry[] })
}

function signatureOf(payload: { messageId?: string; clientUuid?: string; reason: string; skills: string[] }): string {
  return `${noticeAnchorOf(payload) ?? ''}|${payload.reason}|${[...payload.skills].join(',')}`
}

/** 提示文案（SkillNoticeInline 与 toast 共用单一来源，禁硬编码规范 → i18n）。
 *  参数为独立结构类型（skills readonly）：兼容 mutable payload 与 DeepReadonly entry 两种传入。 */
export function skillNoticeText(entry: { reason: SkillNoticeReason; skills: readonly string[] }): string {
  // vue-i18n 复杂重载窄化（useConnection.ts 同款 cast）
  const t = i18n.global.t as (key: string, params?: Record<string, unknown>) => string
  switch (entry.reason) {
    case 'budget_exceeded':
      return t('panel.skillNotice.degradeBudget')
    case 'context_window_unavailable':
      return t('panel.skillNotice.degradeWindow')
    case 'skill_missing':
      return t('panel.skillNotice.missing', { names: entry.skills.join(', ') })
    case 'skill_read_failed':
      return t('panel.skillNotice.readFailed', { names: entry.skills.join(', ') })
    case 'marker_malformed':
      return t('panel.skillNotice.malformed')
    case 'mapping_unavailable':
      return t('panel.skillNotice.mappingUnavailable')
    default:
      return t('panel.skillNotice.malformed')
  }
}

/**
 * session.skillNotice 消费编排。在组件 setup 内调用（useSessionEvents 要求实例上下文）。
 *
 * @param sessionId 当前 session id ref（MessageStream 传 props 同源 computed；null 视为无活跃
 *   session——useSessionScopedState 工厂要求 Ref<string | null>，undefined 在此归一）
 */
export function useSkillNoticeStream(sessionId: Ref<string | null>): {
  /** 当前 session 的提示列表（响应式，渲染层经 interleaveSkillNoticeItems 拼进对话流）。 */
  notices: ComputedRef<DeepReadonly<SkillNoticeEntry[]>>
} {
  // per-session 分区（ADR-0049）：实例级 Map 由工厂持有，删 session 经 triggerSessionCleanups 释放
  const state = useSessionScopedState<SkillNoticePartition>(sessionId, createPartition)
  const onMessage = useSessionEvents(sessionId)
  const toast = useToast()

  onMessage('session.skillNotice', (msg, sid) => {
    const payload = msg.payload
    const signature = signatureOf(payload)
    let duplicate = false
    // [架构关键规则 8] WS handler 用 updateFor(capturedSid)：写入「消息所属 session」分区，
    // 不读 sid.value 实时值——切 session 竞态下不污染新分区。
    state.updateFor(sid, (part) => {
      if (part.seen.has(signature)) {
        duplicate = true
        return
      }
      part.seen.add(signature)
      const anchor = noticeAnchorOf(payload)
      part.entries.push({
        id: `n-${signature}`,
        ...(anchor !== undefined ? { messageId: anchor } : {}),
        reason: payload.reason,
        skills: [...payload.skills],
      })
    })
    if (duplicate) return

    // toast 副作用（分区写入成功后执行一次）：失效类必 toast（D8 禁静默）；降级类仅在
    // 无锚点（不内联）时 toast 兜底，有锚点走内联轻量提示不弹 toast。
    if (isDegradeReason(payload.reason)) {
      if (noticeAnchorOf(payload) === undefined) {
        toast.info(skillNoticeText(payload))
      }
      return
    }
    toast.warning(skillNoticeText(payload))
  })

  /** 当前 session 的提示列表（供渲染层拼接）。 */
  const notices = computed(() => state.current.value.entries)

  return { notices }
}

/**
 * 把 notice 渲染项插入对话流渲染项：锚点命中的 notice 紧跟其 turn 之后（到达序），
 * 无锚点 / 宿主不在场（消息被删、未 hydrate）的 notice 不产出渲染项（toast 已承担可见性，
 * 数据保留在分区不丢）。纯函数：无 notice 时原样返回（保持增量派生引用恒等路径零开销）。
 */
export function interleaveSkillNoticeItems(
  items: RenderItem[],
  notices: DeepReadonly<SkillNoticeEntry[]>,
): SkillNoticeStreamItem[] {
  if (notices.length === 0) return items
  const out: SkillNoticeStreamItem[] = []
  for (const item of items) {
    out.push(item)
    if (item.kind !== 'turn' || !item.turn.user) continue
    for (const notice of notices) {
      // 锚点匹配：messageId 即 user message id（= turn.user.id，同一 id 空间——live 乐观气泡
      // 与重开投影都以 messageId 为用户消息身份）
      if (notice.messageId !== undefined && notice.messageId === item.turn.user.id) {
        out.push({ kind: 'skillNotice', entry: notice })
      }
    }
  }
  return out
}

/** 单条 skill-notice 系统消息 → 内联行 entry；reason 缺失/畸形返回 null（不产出行，与全量
 *  派生的跳过语义一致）。解析是 message 对象的纯函数（ADR-0039 不可变更新：引用同 ⇒ 内容
 *  同 ⇒ 解析结果同，引用稳定缓存以此为准）。 */
function skillNoticeEntryOfMessage(message: Message): SkillNoticeEntry | null {
  if (message.customType !== SKILL_NOTICE_CUSTOM_TYPE) return null
  const details = (typeof message.details === 'object' && message.details !== null ? message.details : {}) as Record<string, unknown>
  const reason = details['reason']
  if (typeof reason !== 'string' || !isSkillNoticeReason(reason)) return null
  const rawSkills = Array.isArray(details['skills']) ? details['skills'] : []
  const skills = rawSkills.filter((s): s is string => typeof s === 'string')
  // details 锚读取与 core notice-record 读侧同款回落（旧记录 details 键 clientUuid 只读兼容）
  const rawAnchor = typeof details['messageId'] === 'string' ? details['messageId'] : typeof details['clientUuid'] === 'string' ? details['clientUuid'] : undefined
  return {
    id: message.id,
    ...(rawAnchor !== undefined ? { messageId: rawAnchor } : {}),
    reason,
    skills,
  }
}

/**
 * 从投影的 skill-notice 系统消息派生内联行 entries（无状态全量派生，语义基准实现；流式
 * 热路径消费方用 createStableSkillNoticeEntries 的引用稳定形态，见 useSkillNoticeStreamItems）。
 *
 * 渲染单一来源 = core 记录投影（notice{kind:'skill'} → skill-notice 系统消息，
 * display:false 不进 systemNotice 通面）：记录层 key 幂等 + 随快照收敛，切回 / WS 重连 /
 * 重开 session 后行稳定可得。原 live 分区（useSkillNoticeStream 的 partition）只是「每次
 * 组件挂载新建的实例态 Map」，skill 帧发在 delivery 受理段、恰落 MessageStream 卸载/重挂
 * 窗口时写入丢失——那正是真实机 F-R3 首断言恒红的根因，故渲染不再消费 live 分区
 * （分区保留为 toast 簿记，见 useSkillNoticeStream）。
 */
export function skillNoticeEntriesOfMessages(messages: readonly Message[]): DeepReadonly<SkillNoticeEntry>[] {
  const out: SkillNoticeEntry[] = []
  for (const message of messages) {
    const entry = skillNoticeEntryOfMessage(message)
    if (entry !== null) out.push(entry)
  }
  return out
}

/**
 * skill-notice entries 的引用稳定派生源工厂（streaming perf H2）。
 *
 * 问题：notices computed 依赖 currentMessages，流式每帧 messages 数组替换（ADR-0039）即
 * 重算——旧实现每帧全扫全部消息并新建全部 SkillNoticeEntry，下游 canReuseSkillNoticeView
 * （prev.entry === item.entry 引用比对）被击穿，skillNotice 视图项每帧重建。
 *
 * 形态：全部状态持在工厂返回的闭包内（per-instance，禁模块级可变缓存）：
 * - entryCache = WeakMap<Message, SkillNoticeEntry>：消息 → entry 单例。Message 不可变且
 *   不跨 session 共享，键随消息数组替换自然失去引用被 GC 回收，无泄漏面；
 * - lastMessages / lastNoticeMessages / lastEntries：上帧快照。
 * 命中判定 = skill-notice 消息引用序列逐项恒等（引用同 ⇒ 解析结果同 ⇒ 输出逐字节不变）：
 * 序列未变时严格返回上次数组引用与全部 entry 引用；序列变化时只对未见过的新消息解析建
 * entry（WeakMap 命中即复用旧对象）。流式 100 帧只改末条 assistant 时 entries 数组引用
 * 恒等，canReuseSkillNoticeView 100% 命中。
 */
export function createStableSkillNoticeEntries(): (messages: readonly Message[]) => DeepReadonly<SkillNoticeEntry>[] {
  const entryCache = new WeakMap<Message, SkillNoticeEntry>()
  let lastMessages: readonly Message[] | null = null
  let lastNoticeMessages: readonly Message[] = []
  let lastEntries: DeepReadonly<SkillNoticeEntry>[] = []
  return (messages: readonly Message[]): DeepReadonly<SkillNoticeEntry>[] => {
    if (messages === lastMessages) return lastEntries
    const noticeMessages: Message[] = []
    for (const message of messages) {
      if (message.customType === SKILL_NOTICE_CUSTOM_TYPE) noticeMessages.push(message)
    }
    if (
      noticeMessages.length === lastNoticeMessages.length &&
      noticeMessages.every((message, i) => message === lastNoticeMessages[i])
    ) {
      lastMessages = messages
      return lastEntries
    }
    const entries: SkillNoticeEntry[] = []
    for (const message of noticeMessages) {
      const cached = entryCache.get(message)
      if (cached !== undefined) {
        entries.push(cached)
        continue
      }
      const built = skillNoticeEntryOfMessage(message)
      if (built === null) continue
      entryCache.set(message, built)
      entries.push(built)
    }
    lastMessages = messages
    lastNoticeMessages = noticeMessages
    lastEntries = entries
    return entries
  }
}

/**
 * MessageStream 侧组装封装：从记录投影派生 notice 项 + 把渲染项拼进对话流基准数组
 * （streamItems）。
 *
 * 从 MessageStream.vue 拆出（vue_rules_checker script ≤300 行规范；合并叠加后触线）。
 * [索引一致性硬约束] 返回的 streamItems 必须是 :data / lastUserTurnIdx / useStreamingPin /
 * rail 四处消费的同一数组基准——virtua 的 keepMounted 与 rail jump 都是下标空间操作，
 * 混用 renderItems 与 streamItems 两个基准会错钉/错跳。
 */
export function useSkillNoticeStreamItems(
  sessionId: ComputedRef<string>,
  renderItems: ComputedRef<RenderItem[]>,
  currentMessages: ComputedRef<readonly Message[]>,
): { streamItems: ComputedRef<SkillNoticeStreamItem[]> } {
  // live 订阅只承载 toast（失效类禁静默）；内联行渲染源 = 记录投影（下方 notices）。
  useSkillNoticeStream(sessionId)
  // H2 引用稳定派生（工厂闭包 per-instance）：流式每帧 messages 数组替换不再重建全部
  // entry，skill-notice 序列未变时 notices 引用恒等，canReuseSkillNoticeView 得以命中
  // （机制见 createStableSkillNoticeEntries）。
  const stableEntries = createStableSkillNoticeEntries()
  const notices = computed(() => stableEntries(currentMessages.value))
  const streamItems = computed(() => interleaveSkillNoticeItems(renderItems.value, notices.value))
  return { streamItems }
}
