<template>
  <!--
    展示组件 · system 提示行（W07-C）。
    渲染 compactionSummary / branchSummary 两类 system 消息 + subagent 定向气泡（U2b）。
    不冒充 user/assistant：弱化样式（居中、小字、图标 + 一行摘要），
    作流转过程的元信息提示（压缩 / 分支）。
  -->
  <!-- subagent 定向气泡（U2b）：`@` 定向消息的「可见去向」形态（composer-symbol-system
       §3.3.3a「→ @slug：text」）。左对齐轻量样式区别于 user/assistant 气泡——定向消息
       不是对话回合（无主 agent turn），是元信息记录；live / reload 两链路产出同形态
       Message（store.appendSubagentDirective 注释），本组件是唯一渲染点。 -->
  <div
    v-if="directive"
    class="content-col flex min-w-0 items-start gap-1.5 py-1"
    data-testid="subagent-directive-bubble"
  >
    <ArrowRight class="mt-0.5 size-3 shrink-0 text-accent" />
    <p class="min-w-0 break-words text-[length:var(--text-xs)] leading-snug text-neutral-mid">
      <span class="font-mono font-medium text-accent" data-testid="subagent-directive-slug">@{{ directive.slug }}</span>
      <span>：{{ directive.text }}</span>
    </p>
  </div>
  <!-- [u8-pi-respawn] pi 崩溃恢复提示条分支（D7）：customType 匹配且
       variant 可解析时渲染 RespawnNoticeBar（restored=T4 文案 / restoreFailed=失败态+重试
       按钮，retry 事件透传壳层）。解析失败 → respawn 为 null → 降级走兜底 system 行
       （消息仍在流中，不静默消失——subagent 定向气泡同款降级语义）。 -->
  <RespawnNoticeBar
    v-else-if="respawn"
    data-testid="respawn-notice-bar-slot"
    :variant="respawn"
    @retry="emit('respawnRetry')"
  />
  <!-- 横线分隔行族（D3 增强规格 + [notice-family-phrase-detail 2026-09-18 方案 A]）：compaction /
       branch / background-bash 结构化行 / 兜底原文行共用一套 DOM 结构——两端渐隐横线
       （transparent → --border-strong 18% → 82% → transparent）+ 13px/stroke 2.2 图标 +
       主体（短语 text-sm/fg/550）+ 可选钉右 mono meta（text-2xs/500/tabular-nums）。
       行距（2026-10 裁决三值 上 10 / 下 16 / 相邻 20——
       修复「bottom 外部距离太短」）：静态外部行 = demo 权威形态 pt-[13px] pb-[19px]
       （demo margin 10/16 + 行内 padding 3px 的合成视觉值；相邻两行 32px，与本族连发
       「独立事件保留间隔感」判据一致）；轮内 inline 行（工作态收纳通知的临时外部行）维持
       现状 py-1.5（临时形态按「现状外部形态出现」，settle 即摘除；liveOnly 健康警告已随
       [chat-flow-consistency C6] 独立成 static 项，走静态外部行距，不再 inline 消费）。
       三段 flex 居中结构 / content-col 宽度 / animate-notice-in 动效三项不动。
       [chat-enter] 入场动画暂停安全登记：与 animate-notice-in 同串挂 chat-enter 标记
       （登记点 renderer style.css，机器检查 .githooks/check_chat_entrance_registry.mjs；
       标记零视觉语义，动效本身不动）。
       方案 A 增补（主体有界 + 悬停详情）：主体只承载有界短语——无界载荷（background-bash
       命令原文 / 超 40 字符的兜底 system 原文）移入 HoverCard 悬停详情（只读 + 复制），
       行内不再渲染命令/长文原文。根治长载荷把 flex-1 横线挤成几像素残端或零宽的形态塌缩
       （横线长度自此不随载荷波动）；「后台」chip 随短语语义并入退役；族「静态无交互」判据
       收窄为「无点击交互入口」——悬停只读详情为唯一例外。 -->
  <div
    v-else
    class="system-notice content-col flex min-w-0 animate-notice-in chat-enter items-center gap-2"
    :class="inline ? 'py-1.5' : 'pt-[13px] pb-[19px]'"
  >
    <!-- 两端渐隐横线：Tailwind 任意值声明 background-image（h-px 高度由 class 承担） -->
    <span class="h-px flex-1 bg-[image:linear-gradient(to_right,transparent,var(--border-strong)_18%,var(--border-strong)_82%,transparent)]" />
    <!-- 图标 D3 规格：13px + stroke 2.2（与 ActivityStrip / Turn 起点行同规格） -->
    <component
      :is="notice.icon"
      class="size-[13px] shrink-0"
      :class="notice.iconClass"
      stroke-width="2.2"
    />
    <!-- 主体 span 即悬停详情 trigger（as-child 零额外 DOM）；无 detail 的行受控 open 恒 false -->
    <HoverCard :open="detailOpen" :open-delay="DETAIL_OPEN_DELAY_MS" @update:open="onDetailToggle">
      <HoverCardTrigger as-child>
        <span class="flex min-w-0 items-center gap-1" data-testid="system-notice-body">
          <span
            class="min-w-0 truncate"
            :class="[TEXT_BODY_CLASS, notice.detail ? DETAIL_HINT_CLASS : '']"
            data-testid="system-notice-text"
          >{{ notice.text }}</span>
          <span
            v-if="notice.meta"
            class="shrink-0 max-w-[240px] truncate font-mono text-[length:var(--text-2xs)] font-medium tabular-nums text-neutral-dim"
            :class="notice.metaClass"
            :title="notice.metaTitle"
            data-testid="system-notice-meta"
          >{{ notice.meta }}</span>
        </span>
      </HoverCardTrigger>
      <!-- 悬停详情（方案 A）：短语让出的无界载荷在此完整呈现——标题 + mono/自然语言全文 +
           事实片段（exit/耗时/终态）+ 复制按钮。portal 挂 body，不参与对话流布局。
           注：testid 落在内层实元素——组件根是 Teleport，非 prop attrs 不穿越（class 是
           prop 显式转发不受影响）。 -->
      <HoverCardContent v-if="notice.detail" side="top" class="w-[min(520px,85vw)] px-3 py-2.5">
        <div data-testid="system-notice-detail">
          <div class="flex items-center justify-between gap-2 pb-1.5">
            <span class="font-mono text-[length:var(--text-2xs)] font-medium uppercase tracking-wider text-neutral-dim">{{ notice.detail.label }}</span>
            <Button
              variant="ghost"
              class="h-auto cursor-default px-1.5 py-0.5 font-mono text-[length:var(--text-2xs)] text-neutral-dim"
              data-testid="system-notice-detail-copy"
              @click="copyDetailBody"
            >{{ copied ? t('common.copied') : t('common.copy') }}</Button>
          </div>
          <p
            class="max-h-[180px] overflow-y-auto font-mono text-[length:var(--text-xs)] leading-relaxed text-neutral-fg"
            data-testid="system-notice-detail-body"
          >{{ notice.detail.body }}</p>
          <div
            v-if="notice.detail.facts?.length"
            class="flex flex-wrap gap-x-3 pt-1.5 font-mono text-[length:var(--text-2xs)] text-neutral-dim"
            data-testid="system-notice-detail-facts"
          >
            <span v-for="fact in notice.detail.facts" :key="fact">{{ fact }}</span>
          </div>
        </div>
      </HoverCardContent>
    </HoverCard>
    <span class="h-px flex-1 bg-[image:linear-gradient(to_right,transparent,var(--border-strong)_18%,var(--border-strong)_82%,transparent)]" />
  </div>
</template>

<script setup lang="ts">
import { GitBranch, Layers, Info, ArrowRight, ArrowLeftRight, Box, SquareTerminal } from '@lucide/vue'
import { useI18n } from 'vue-i18n'
import { onUnmounted, ref, type Component } from 'vue'
import {
  normalizeContent,
  SUBAGENT_DIRECTIVE_CUSTOM_TYPE,
  parseSubagentDirective,
  PI_RESPAWN_NOTICE_CUSTOM_TYPE,
  parseRespawnNoticeVariant,
  parseBackgroundBashDetails,
  parseSmartContextNoticeDetails,
  SMART_CONTEXT_NOTICE_CUSTOM_TYPE,
} from '@taiji/shared'
import type {
  Message,
  SubagentDirectiveData,
  PiRespawnNoticeVariant,
  BackgroundBashDetails,
  SmartContextNoticeDetails,
} from '@taiji/shared'
// [card-09-2] 跨会话 agent 文本：customType SSOT + details 防御解析（parse 走 @taiji/shared
// 包根导出，畸形 details 返回 null → 降级兜底行，不静默消失）。
import { SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE } from '@zhushanwen/extension-protocol'
import { parseCrossSessionSendDetails, type CrossSessionSendDetails } from '@taiji/shared'
import RespawnNoticeBar from './RespawnNoticeBar.vue'
import { Button } from '../../primitives/button'
import { HoverCard, HoverCardContent, HoverCardTrigger } from '../../primitives/hover-card'
import { formatDurationHms } from './format-utils'

const { t } = useI18n()

const props = withDefaults(
  defineProps<{
    message: Message
    /** 轮内 inline 形态
     *  （Turn.vue 工作态 bash 结构化行，唯一消费点）——维持现状行距 py-1.5；缺省（静态
     *  外部行）= 裁决三值的 demo 权威间距 pt-[13px] pb-[19px]。liveOnly 健康警告已随
     *  [chat-flow-consistency C6] 独立成 static 项，不属 inline 消费点。 */
    inline?: boolean
  }>(),
  { inline: false },
)

const emit = defineEmits<{
  /** [u8] 重试按钮点击（仅 restoreFailed 形态渲染）——壳层接手动恢复 RPC */
  respawnRetry: []
}>()

/**
 * subagent 定向数据：customType 匹配且 details 可解析时非 null。
 * 解析失败（details 畸形）→ null → 不渲染定向气泡，降级走下方兜底 system 行
 * （消息 display:true 仍在流中，不静默消失——「渲染过滤不丢消息」规则 9）。
 * 一次性求值（对齐 resolveNotice 先例）：消息对象不可变，props.message 不会原地变更。
 */
const directive: SubagentDirectiveData | null =
  props.message.customType === SUBAGENT_DIRECTIVE_CUSTOM_TYPE
    ? parseSubagentDirective(props.message.content, props.message.details)
    : null

/** [u8] pi 恢复提示条形态：customType 匹配且 variant 合法时非 null（畸形降级同 directive）。 */
const respawn: PiRespawnNoticeVariant | null =
  props.message.customType === PI_RESPAWN_NOTICE_CUSTOM_TYPE
    ? parseRespawnNoticeVariant(props.message.details)
    : null

/** [card-09-2] 跨会话 agent 消息：customType 命中且 details 可解析才走专用行。 */
const crossSend: CrossSessionSendDetails | null =
  props.message.customType === SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE
    ? parseCrossSessionSendDetails(props.message.details)
    : null

/** 来源短语里的会话标识：sourceLabel 缺省/空时回退 sourceSessionId 短 id（8 字符）。 */
const CROSS_SEND_SHORT_ID_CHARS = 8
function crossSendSource(d: CrossSessionSendDetails): string {
  return d.sourceLabel || d.sourceSessionId.slice(0, CROSS_SEND_SHORT_ID_CHARS)
}

// ── D3 增强规格常量（横线分隔行族：本组件行与 ActivityStrip / Turn 起点行同一规格）────
// 规格槽位（主文案 / 语义色档）写成具名常量：D3 表逐项 → 类名的映射显式可查，
// 同一串 arbitrary class 不在多处漂移。Tailwind 扫描器按 SFC 原文匹配 class 字符串，
// 常量值即候选（renderer / mobile tailwind content 均含 ../ui/src/**）。

/** 主文案（D3）：text-sm + --fw-mid 字重 + fg 提色，主从分明 */
const TEXT_BODY_CLASS = 'text-[length:var(--text-sm)] [font-weight:var(--fw-mid)] text-neutral-fg'
/** 可悬停详情的可发现性暗示（方案 A）：点状下划线，提示「此处有更多」 */
const DETAIL_HINT_CLASS = 'underline decoration-dotted decoration-neutral-faint underline-offset-[3px]'
/** 图标色档：中性（默认）/ accent（background-bash 结构化行） */
const ICON_NEUTRAL_CLASS = 'text-neutral-mid'
const ICON_ACCENT_CLASS = 'text-accent'
/** meta 语义色：全族仅 exit 结果两档（0 绿 / 非 0 与超时 warn） */
const META_SUCCESS_CLASS = 'text-success'
const META_WARN_CLASS = 'text-warn'

/**
 * 悬停详情（方案 A）：短语义让出的无界载荷的完整呈现。
 * 结构化行（background-bash）body = 命令原文；自然语言行（兜底/branch 超阈值）body = 全文。
 */
interface NoticeDetail {
  /** 面板标题（i18n 短语：「完整命令」/「通知全文」） */
  label: string
  /** 全文载荷（命令原文或通知全文） */
  body: string
  /** 钉底事实片段（mono 2xs dim）：exit 结果 / 耗时 / 终态 */
  facts?: string[]
}

/** 通知行视图：横线分隔行族的元素槽位（resolveNotice 纯函数产出） */
interface NoticeView {
  icon: Component
  /** 图标语义色 class */
  iconClass: string
  /** 主体短语（D3 主文案档；方案 A 后恒为有界短语，原文进 detail） */
  text: string
  /** 钉右 meta：压缩 tokens / exit 结果 · 耗时 */
  meta?: string
  /** meta 的悬停原文（meta 被限宽截断时——如超长模型 id——title 显全文；缺省不加 title） */
  metaTitle?: string
  /** meta 语义色 class（缺省 neutral-dim） */
  metaClass?: string
  /** 悬停详情（无界载荷存在时） */
  detail?: NoticeDetail
}

/** 按消息类型选图标 + 主体/meta（纯函数，props 不变则结果不变）。
 *  图标分配（2026-10-21 用户裁决）：压缩行 Layers（多层堆叠 = 上下文摘要；与收纳通知
 *  managed 行同形——同属多条目堆叠语义族，撞形已接受）；兜底行 Info（系统信息通行图标）；
 *  模型切换行 Box（chat-flow-v2 G8 原型裁决「用 box」）；Archive 归归档域（侧栏会话归档箱），
 *  对话流不再占用。 */
const notice: NoticeView = finalizeDetail(resolveNotice(props.message))

function resolveNotice(message: Message): NoticeView {
  // [chat-flow-consistency U9 / S2] 交接指令行（handoff turn 的固定 prompt 被 reducer
  // 转为系统行）：主体短语「交接指令（内部）」，指令原文只进悬停详情（background-bash
  // 命令原文同款）。字段判定（reducer 派生段唯一写点），content 兜底不再单独分支——
  // 本行恒带 handoffInstruction（识别与转换同点），原文取字段值。
  if (message.handoffInstruction) {
    return {
      icon: ArrowLeftRight,
      iconClass: ICON_NEUTRAL_CLASS,
      text: t('panel.message.handoffInstruction'),
      detail: { label: t('panel.message.handoffInstructionLabel'), body: message.handoffInstruction.text },
    }
  }
  // background-bash 结构化行（D2 + 方案 A 短语化）：details 经 shared 单点防御解析命中 →
  // 终态短语主体 + exit/耗时 meta；命令原文只进悬停详情。解析 null（旧 session 无
  // details / 第三方写入畸形载荷）→ 落下方兜底原文行（content 原文含全部信息，无需恢复动作）。
  const bash = parseBackgroundBashDetails(message.details)
  if (bash) return bashNotice(bash)
  // [system-notice-polish 2026-11-29] smart-context 用户行：扩展只交结构化事实
  // （tokens/percent/档位/触发时刻/建议），短语与 meta 在 ui 侧按 i18n 组装——同一行不会
  // 出现「扩展文案 vs ui 文案」两份措辞。两道准入（缺一不走结构化分支）：
  //  ① customType 闸门（S-3）：details 带字符串 source 的可见 system 消息有别的来源，
  //     不能仅凭 source 形状就接管渲染；
  //  ② 事实字段闸门（MF-11）：details 除 source 外没有任何事实字段 = 基期旧形态
  //     （content 长文案 + details 仅 source），此时原文在 content 里，结构化分支的
  //     短语/meta 全由 details 派生会把它丢成空屏——落下方兜底原文行，超 40 字符自动
  //     挂全文悬停（恢复旧行为）。
  const sc =
    message.customType === SMART_CONTEXT_NOTICE_CUSTOM_TYPE
      ? parseSmartContextNoticeDetails(message.details)
      : null
  if (sc && hasStructuredFacts(message.details)) return smartContextNotice(sc)
  // [card-09-2] 跨会话 agent 文本（send_to_session）：正文只放有界来源短语，完整原文（与
  // 模型上下文同文的 message.content）进悬停详情——长 prompt 不参与行内 flex 宽度计算，
  // 横线不再被挤塌。来源与原文均由模板的文本插值渲染（文本节点，不拼 HTML）；details
  // 校验失败时 crossSend 为 null，落到本函数末尾兜底 system 行，消息不静默消失。
  if (crossSend) {
    return {
      icon: ArrowRight,
      iconClass: ICON_NEUTRAL_CLASS,
      text: t('panel.message.crossSessionSend', { source: crossSendSource(crossSend) }),
      detail: {
        label: t('panel.message.crossSessionSendDetailLabel'),
        body: normalizeContent(message.content),
      },
    }
  }
  if (message.compactionSummary) {
    const tokens = message.compactionSummary.tokensBefore
    // tokens 从主文案拆出为钉右 meta（D3）：主文案只留短语，数字进等宽 meta 供扫读对齐
    // [chat-flow-consistency U9 / S6] 摘要全文悬停详情：compactionSummary.summary 非空时
    // 挂悬停（label「压缩摘要」+ 全文 + 复制，NoticeDetail 基建复用）——摘要两侧同源已在
    // 消息数据（live 帧 / reload 派生同一构造核心），此处纯渲染入口补齐。summary 缺失
    // （reducer fallback「上下文已压缩」形态）不挂（无内容可显）。
    const summary = message.compactionSummary.summary
    return {
      icon: Layers,
      iconClass: ICON_NEUTRAL_CLASS,
      text: t('panel.message.compacted'),
      meta: tokens !== undefined ? t('panel.message.compactedTokens', { tokens: formatTokens(tokens) }) : undefined,
      ...(summary ? { detail: { label: t('panel.message.compactionSummaryLabel'), body: summary } } : {}),
    }
  }
  if (message.branchSummary) {
    const from = message.branchSummary.fromId
    return {
      icon: GitBranch,
      iconClass: ICON_NEUTRAL_CLASS,
      text: from ? t('panel.message.branchCreated', { from }) : t('panel.message.branchCreatedNoFrom'),
    }
  }
  // 模型切换行（chat-flow-v2 G8）：主体短语 + 钉右 mono meta（前 → 后模型 id，token 同类
  // 技术串不进 i18n 键）；无切换前模型（会话首条记录形态，reducer 不出行，防御保留）只显新模型。
  // 模型 id 用户可配置（自定义 provider 串可超长）：meta 限宽截断，全文走 title 悬停
  //（本族「无界载荷不进行内」同一语义；正文短语恒有界，不需要 detail 兜底）。
  const sw = message.modelSwitch
  if (sw) {
    const meta = sw.previousModelId ? `${sw.previousModelId} → ${sw.modelId}` : sw.modelId
    return {
      icon: Box,
      iconClass: ICON_NEUTRAL_CLASS,
      text: t('panel.message.modelSwitchRow'),
      meta,
      metaTitle: meta,
    }
  }
  // 兜底：纯 system 文本（流健康警告 / scheduler 派发提示等 display:true custom 消息同族同规格）
  return { icon: Info, iconClass: ICON_NEUTRAL_CLASS, text: normalizeContent(message.content) }
}

/**
 * smart-context 结构化事实准入门（MF-11）。
 *
 * 判据 = details 里除 source 外至少有一个已定义字段。source 只是用途判别、不是事实：
 * 基期（nextTurn 时代）写侧的存量 session 行是 `content:<长文案>` + `details:{source}`，
 * 结构化分支的短语 / meta / 详情全部由 details 派生，那种载荷进去只会渲染出空主体 +
 * 空悬停，content 里的原文被静默丢弃。带事实字段 = 新写侧形态（扩展交事实、ui 组装
 * 短语，content 恒空串），忽略 content 不丢信息。
 *
 * 按键判定而非枚举字段清单：SmartContextNoticeDetails 新增事实字段时本函数自动覆盖
 * （枚举清单会漂移）。现役事实字段 = tokens / contextWindow / percent / crossedTiers /
 * crossedTierOrdinals / tierCount / firedAt / advice / reason / circuitBreakerOpen。
 */
function hasStructuredFacts(details: unknown): boolean {
  if (!details || typeof details !== 'object' || Array.isArray(details)) return false
  return Object.entries(details as Record<string, unknown>).some(
    ([key, value]) => key !== 'source' && value !== undefined,
  )
}

/**
 * smart-context 用户行（system-notice-polish 2026-11-29）。
 *
 * 四类用户 source（登记表 SSOT = extension-protocol system-notices/registry.ts 的
 * smart-context 行）：threshold-reminder（档位提醒）/ compact-failed（压缩失败）/
 * compact-busy（幂等回执）/ compact-start-failed（启动失败）。
 *
 * 形态裁决（demo A 案「短语 + 占比」）：主体恒为一句有界短语，数字进 mono meta，细则
 * （建议动作、失败原因、触发时刻）进悬停详情。为什么不用扩展侧的原文：nextTurn 时代的
 * 长文案含 2~3 行三条件自查（那是给模型读的），用户只需知道「接近上限 / 压缩没成」。
 *
 * 按 source 分派到三个行构造函数（各 source 的短语/meta/详情形态独立演化），共用派生量
 * （用量 meta / 详情用量行 / 触发时刻 fact）由 smartContextCommon 单点产出。
 *
 * 四类之外的 source（agent 上下文注入 / 结果回执 / 落盘信号，或第三方写入）不猜语义：
 * 走中性短语 + 「有原因或建议才挂详情」——曾经它们一律落进 compactPendingNotice，用户
 * 会看到一句与事实无关的「压缩未启动」（S-3）。
 */
function smartContextNotice(d: SmartContextNoticeDetails): NoticeView {
  if (d.source === 'threshold-reminder') return thresholdReminderNotice(d)
  if (d.source === 'compact-failed') return compactFailedNotice(d)
  if (d.source === 'compact-busy' || d.source === 'compact-start-failed') return compactPendingNotice(d)
  return genericSmartContextNotice(d)
}

/** 四类用户 source 之外的中性行（S-3）：只报「这是条上下文通知」，不断言具体发生了什么事。
 *  详情用通用「通知全文」标签而非失败族标签——这条不一定是失败，套失败标签是把猜测当事实。 */
function genericSmartContextNotice(d: SmartContextNoticeDetails): NoticeView {
  const body = [d.reason ?? '', d.advice ?? ''].filter((line) => line !== '').join('\n')
  return {
    icon: Info,
    iconClass: ICON_NEUTRAL_CLASS,
    text: t('panel.message.smartContextGeneric'),
    // 无原因无建议时不挂详情（行内已完整呈现，悬停无增益）——与 compactPendingNotice 同判据
    ...(body !== '' ? { detail: { label: t('panel.message.noticeDetailLabel'), body } } : {}),
  }
}

/** smart-context 各 source 共用的派生量：钉右 meta（「用量 · 占比」）、详情正文的用量
 *  行、触发时刻 fact。四类 source 各取其中一部分，集中单点避免同一组可选字段三元链
 *  复制四份（缺字段即降级：ui 只渲染拿得到的部分，不猜）。 */
interface SmartContextCommon {
  /** 「用量 · 占比」mono meta（两项皆缺 = undefined，不渲染 meta 槽） */
  meta: string | undefined
  /** 详情正文用量行（tokens 与 contextWindow 齐备才有内容，否则空串由调用方过滤） */
  usageLine: string
  /** 触发时刻 fact（未记录触发时刻 = undefined，不挂 facts 槽） */
  firedAtFact: string[] | undefined
}

function smartContextCommon(d: SmartContextNoticeDetails): SmartContextCommon {
  const usage = d.tokens !== undefined && d.contextWindow !== undefined
    ? `${formatTokens(d.tokens)} / ${formatTokens(d.contextWindow)}`
    : undefined
  const percent = d.percent !== undefined ? `${d.percent}%` : undefined
  const metaParts = [usage, percent].filter((part): part is string => part !== undefined)
  const firedAtText = d.firedAt !== undefined ? `${new Date(d.firedAt).toLocaleTimeString()}` : undefined
  return {
    meta: metaParts.length > 0 ? metaParts.join(' · ') : undefined,
    usageLine: usage !== undefined
      ? t('panel.message.smartContextUsage', { usage, percent: percent ?? '?' })
      : '',
    firedAtFact: firedAtText ? [t('panel.message.smartContextFiredAt', { time: firedAtText })] : undefined,
  }
}

/** threshold-reminder 行：短语「上下文接近上限」+ 用量/占比 meta + 详情（用量/档位/建议）。 */
function thresholdReminderNotice(d: SmartContextNoticeDetails): NoticeView {
  const common = smartContextCommon(d)
  const body = [common.usageLine, tierText(d) ?? '', d.advice ?? ''].filter((line) => line !== '').join('\n')
  const view: NoticeView = {
    icon: Info,
    iconClass: ICON_NEUTRAL_CLASS,
    text: t('panel.message.smartContextThreshold'),
    meta: common.meta,
  }
  // 正文空串（三项全缺：没用量、没档位、没建议）时不挂详情——点状下划线加一个空悬停
  // 面板比没有下划线更糟（S-10，判据同 compactPendingNotice）。
  if (body === '') return view
  return {
    ...view,
    detail: {
      label: t('panel.message.smartContextThresholdLabel'),
      body,
      // facts 只放「正文没说过的」事实：档位已在正文里（重复一次违反本行族的长度纪律），
      // 这里只补触发时刻——用户看到数字时最想知道的就是「这是刚才那一刻吗」。
      facts: common.firedAtFact,
    },
  }
}

/** 档位短语：优先用写侧给的绝对序号（第 3 档就是第 3 档）；序号缺失时只报「有几档」——
 *  序号缺失（配置刚改过）整句不渲染，详情里仍留阈值绝对值。 */
function tierText(d: SmartContextNoticeDetails): string | undefined {
  if (!d.crossedTierOrdinals || d.crossedTierOrdinals.length === 0) return undefined
  return t('panel.message.smartContextTierOrdinal', {
    ordinals: d.crossedTierOrdinals.join('–'),
    total: d.tierCount ?? '?',
    // 阈值是配置常量（不随用量漂移），写进详情便于用户对照自己的设置
    thresholds: d.crossedTiers?.map((tier) => formatTokens(tier)).join(' / ') ?? '?',
  })
}

/** compact-failed 行：终局结论短语 + 熔断时 meta 走 warn 档；原因/建议进详情。 */
function compactFailedNotice(d: SmartContextNoticeDetails): NoticeView {
  const circuitOpen = d.circuitBreakerOpen === true
  return {
    icon: SquareTerminal,
    iconClass: ICON_NEUTRAL_CLASS,
    text: t(circuitOpen ? 'panel.message.smartContextCompactionPaused' : 'panel.message.smartContextCompactionFailed'),
    meta: circuitOpen ? t('panel.message.smartContextHalted') : undefined,
    metaClass: circuitOpen ? META_WARN_CLASS : undefined,
    detail: failureDetail(d),
  }
}

/** compact-busy / compact-start-failed 行：各自短语 + 详情（原因与恢复动作）。 */
function compactPendingNotice(d: SmartContextNoticeDetails): NoticeView {
  const text = d.source === 'compact-busy'
    ? t('panel.message.smartContextCompactionBusy')
    : t('panel.message.smartContextCompactionNotStarted')
  return {
    icon: SquareTerminal,
    iconClass: ICON_NEUTRAL_CLASS,
    text,
    // 无原因无建议时不挂详情（行内已完整呈现，悬停无增益）
    ...(d.reason || d.advice ? { detail: failureDetail(d) } : {}),
  }
}

/** 失败族行的悬停详情：原因 + 建议（空行过滤）。 */
function failureDetail(d: SmartContextNoticeDetails): NoticeDetail {
  return {
    label: t('panel.message.smartContextFailureLabel'),
    body: [d.reason ?? '', d.advice ?? ''].filter((line) => line !== '').join('\n'),
  }
}

/** 自然语言行的悬停详情兜底（方案 A 规则 3）：主体文本超阈值（截断大概率发生）→ 悬停
 * 可看全文；短文本不挂详情（行内已完整呈现，悬停无增益）。阈值按字符数近似（CJK 与
 * ASCII 视宽差异不区分——判定的是「是否需要详情」而非「是否截断」，宁多挂不漏挂）。
 * 结构化行自带 detail（命令），不经过本兜底。
 */
function finalizeDetail(view: NoticeView): NoticeView {
  if (view.detail || view.text.length <= TEXT_DETAIL_THRESHOLD) return view
  return { ...view, detail: { label: t('panel.message.noticeDetailLabel'), body: view.text } }
}

/** 自然语言主体挂悬停详情的字符数阈值（方案 A 规则 3，说明见 finalizeDetail） */
const TEXT_DETAIL_THRESHOLD = 40

/**
 * background-bash 结构化行（方案 A 短语优先）：主体 = 终态短语（完成 / 失败 / 超时），
 * 命令原文 + 事实片段进悬停详情。
 *
 * - `endReason === 'timeout'` → 「后台命令已超时」（终态结论进短语，无 meta——超时无
 *   退出码，行内无可钉右的语义数字；耗时在详情 facts 补足）；
 * - `endReason === 'natural'` 且 exitCode === 0 → 「后台命令已完成」+ `exit 0 · 耗时`（绿）；
 * - `endReason === 'natural'` 且 exitCode !== 0 → 「后台命令执行失败」+ `exit N · 耗时`（warn）；
 * - `endReason === 'natural'` 且 exitCode === null（转后台任务与被信号终止的显式后台任务
 *   生产可达——无父权 wait 不可得，退出码结构性恒 null）→ 归中性完成档，无 meta。
 *
 * `exit N · 耗时` 为技术 token（与压缩 meta 的 `tokens` 同类），不进 i18n 键；自然语言短语
 * 走键。耗时格式消费共享单点 format-utils.formatDurationHms（与 Turn bg-notify 边界行
 * 同源；与 extension notify.ts 同口径，裁决记录见其头注）。
 */
function bashNotice(d: BackgroundBashDetails): NoticeView {
  const duration = formatDurationHms(d.durationMs)
  let text: string
  let meta: string | undefined
  let metaClass: string | undefined
  let facts: string[]
  if (d.endReason === 'timeout') {
    text = t('panel.message.bashTimedOut')
    facts = [t('panel.message.bashTimeout'), duration]
  } else if (d.exitCode === null || d.exitCode === 0) {
    // null（转后台/信号终止形态，生产可达）与 0 同归中性完成档：主体同为「已完成」，仅 0 有 exit meta
    text = t('panel.message.bashFinished')
    if (d.exitCode === 0) {
      meta = `exit 0 · ${duration}`
      metaClass = META_SUCCESS_CLASS
    }
    facts = d.exitCode === null ? [duration] : ['exit 0', duration]
  } else {
    text = t('panel.message.bashFinishedFailed')
    meta = `exit ${d.exitCode} · ${duration}`
    metaClass = META_WARN_CLASS
    facts = [`exit ${d.exitCode}`, duration]
  }
  return {
    icon: SquareTerminal,
    iconClass: ICON_ACCENT_CLASS,
    text,
    meta,
    metaClass,
    detail: { label: t('panel.message.bashCommandLabel'), body: d.command, facts },
  }
}

// ── 悬停详情交互态（方案 A）──────────────────────────────────────────────
/** 受控 open：reka HoverCardRoot 无 disabled prop，无 detail 的行经门控恒 false */
const detailOpen = ref(false)

function onDetailToggle(open: boolean): void {
  if (!notice.detail) return
  detailOpen.value = open
}

/** 悬停详情打开延迟：足够短（不迟滞）、足够长（扫过不误开） */
const DETAIL_OPEN_DELAY_MS = 150

/** 复制反馈复位时长 */
const COPIED_RESET_MS = 1200

const copied = ref(false)
let copiedTimer: ReturnType<typeof setTimeout> | null = null

/** 复制详情全文（命令/通知原文）。剪贴板不可用（权限/非安全上下文）静默降级——按钮无反馈 */
function copyDetailBody(): void {
  const body = notice.detail?.body
  if (!body || copied.value) return
  navigator.clipboard
    ?.writeText(body)
    .then(() => {
      copied.value = true
      if (copiedTimer) clearTimeout(copiedTimer)
      copiedTimer = setTimeout(() => {
        copied.value = false
      }, COPIED_RESET_MS)
    })
    .catch(() => {
      // 静默降级：不弹错不打断——详情面板内全文始终可手动选择复制
    })
}

onUnmounted(() => {
  if (copiedTimer) clearTimeout(copiedTimer)
})

/** K 格式阈值（>= 此值显示 K，如 237186 → 237.2K，< 此值显原数） */
const K_THRESHOLD = 1000
/** M 档阈值（整百万窗口用 M 而非 1000K：1000K → 1M 更短也更好扫读） */
const M_THRESHOLD = 1_000_000

/** token 数 → K 格式：237186 → 237.2K，13400 → 13.4K，<1000 原数 */
function formatTokens(n: number): string {
  if (n < K_THRESHOLD) return String(n)
  // 整百万窗口用 M 档（1000K → 1M，2000K → 2M）：浏览器与 TUI 界面的窗口值普遍是整百万，
  // 「1M」比「1000K」更短也更好扫读；非整百万仍留 K 档（1234.5K 这类）。
  if (n % M_THRESHOLD === 0) return `${n / M_THRESHOLD}M`
  const k = n / K_THRESHOLD
  return `${k.toFixed(1).replace(/\.0$/, '')}K`
}
</script>
