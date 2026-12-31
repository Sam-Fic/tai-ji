<script lang="ts">
// 普通 script 块（W1-G5）：热路径 helper 工厂，具名导出供 mobile-message-stream-incremental
// 测试直接消费（setup 块顶层绑定不暴露组件实例——本段注释在块内，是 JS 上下文；
// 注释内不得出现 script 开标签字面量，SFC 解析器会当嵌套块截断本块）。
// 与 setup 块共享模块作用域。
import { createTurnRenderCache } from '@taiji/core/domain/chat'
import type { RenderItem, TurnRenderCache } from '@taiji/core/domain/chat'
import { registerSessionCleanup, registerSessionEviction } from '@taiji/core/foundation/use-session-scoped-state'

/**
 * per-session TurnRenderCache 分区注册表（W1-G5 M1）。
 *
 * 组件实例级 Map 分区（刻意不进模块级：模块级可变状态需 @data-owner 登记，且跨组件实例共享
 * 缓存会放大泄漏面）。刻意不走 useSessionScopedState：该工厂调用点是 census 门禁锁定清单
 * （scripts/check-session-scoped-state-census.mjs），packages/mobile-renderer 不在清单内；
 * 组件局部 Map 分区 + registerSessionCleanup 联动达成同等生命周期契约：
 * - get(sid)：惰性建分区（首次渲染 / 切 session 时创建）
 * - drop(sid)：session 销毁时释放（随 registerSessionCleanup 触发），下次 get 惰性重建
 * - clear()：组件卸载全清（缓存是纯派生数据，可随时丢弃重建，零持久语义）
 */
export interface TurnCacheRegistry {
  get(sid: string): TurnRenderCache
  drop(sid: string): void
  clear(): void
}

export function createTurnCacheRegistry(): TurnCacheRegistry {
  const caches = new Map<string, TurnRenderCache>()
  return {
    get(sid: string): TurnRenderCache {
      let cache = caches.get(sid)
      if (cache === undefined) {
        cache = createTurnRenderCache()
        caches.set(sid, cache)
      }
      return cache
    },
    drop(sid: string): void {
      caches.delete(sid)
    },
    clear(): void {
      caches.clear()
    },
  }
}

/**
 * TurnRenderCache 生命周期守卫绑定（W1-G5 M1 + E5）：cleanup（deleteSession 永久销毁）与
 * eviction（LRU 驻留边界回收，triggerSessionEvictions 逐主 sid 触发）双触发源同动作
 * drop——缓存纯可重建，下次 get 惰性重建。返回合并反注册（卸载时一并撤离）。
 */
export function bindTurnCacheLifecycleGuards(turnCaches: TurnCacheRegistry): () => void {
  const unregisters = [
    registerSessionCleanup((sid) => {
      turnCaches.drop(sid)
    }),
    registerSessionEviction((sid) => {
      turnCaches.drop(sid)
    }),
  ]
  return () => {
    for (const unregister of unregisters) unregister()
  }
}

/**
 * :keep-mounted 下标稳定器（W1-G5 M2）。
 *
 * computed 每次重算产出新数组会让 Virtualizer 的 keep-mounted 每帧重跑内部 new Set + 排序；
 * 闭包缓存上一次产出，长度与逐项元素全等时返回旧引用——流式期间 streaming 轮次下标不变
 * （恒末位），连续多帧同一数组引用；下标集合变化（流式开始 / 结束）才换新引用。
 */
export interface KeepMountedStabilizer {
  next(renderItems: RenderItem[]): number[]
}

export function createKeepMountedStabilizer(): KeepMountedStabilizer {
  let prev: number[] = []
  return {
    next(renderItems: RenderItem[]): number[] {
      const out: number[] = []
      renderItems.forEach((item, i) => {
        if (item.kind === 'turn' && item.turn.isStreaming) out.push(i)
      })
      if (out.length === prev.length && out.every((v, i) => v === prev[i])) return prev
      prev = out
      return prev
    },
  }
}
</script>

<script setup lang="ts">
// MobileMessageStream v3 —— 移动壳消息流窗口化容器（r2-s2 G1，spec §9.2.3/§20.2 Gate）。
// v3 相对 v2 的核心变化： virtua <Virtualizer> 窗口化渲染（桌面 MessageStream w3 同款接入
// 形态的移动简化子集——滚动测量/窗口化/前插锚定补偿全交框架，应用层只持领域语义）：
// - 只挂视口附近轮次（Gate：100 轮夹具首屏挂载受限）；streaming 轮次经 :keep-mounted 常挂
// - 贴底跟随（距底 <80px）+ 上滑不抢滚动：RO 观察内容增高 → nearBottom 才 scrollToIndex
//   （事件驱动，非时间驱动——ADR-0190 白名单外零定时器）
// - 「加载更早」前插保位：:shift 原生 reverse scroll adjustment 接管，手写 scrollTop 补偿删除
// - 恒等写守卫（N-2）：全组件零 scrollTop 直写（滚动写入单一 owner = Virtualizer）
// - 「回到最新」浮钮：回底 + 恢复跟随（nearBottom 单谓词复位）
//
// 承接 v2（逐项核对不丢失）：density:'mobile' provide、ChatViewDeps 注入义务、TruncatedHistoryBar、
// M-7 撤回 / M-8 bash 停止 / M-9 hover no-op / mermaid 占位 / markdown 渲染桥接、diffReview
// 白名单路由。渲染链组件（Turn/SystemNotice/BashOutputBlock）从 @taiji/ui 具名消费（ChatView
// 薄壳拆用——ui 包不改，桌面共用同一导出面）。文件首块是普通 script 块（W1-G5 helper 导出）。
import { computed, nextTick, onBeforeUnmount, onMounted, provide, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { ArrowDown } from '@lucide/vue'
import { Virtualizer, type VirtualizerHandle } from 'virtua/vue'
import { ChatViewDepsKey, TruncatedHistoryBar, Turn, SystemNotice, BashOutputBlock } from '@taiji/ui'
import type { ChatViewDeps } from '@taiji/ui'
import { excludeDeliveryQueueMessages, getDeliveryProjectionRef, renderKey, toRenderItemsIncremental } from '@taiji/core/domain/chat'
import { renderMarkdownSegments } from '@taiji/ui/features/chat/markdown'
import {
  createIncrementalRenderCache,
  renderIncremental,
} from '@taiji/ui/features/chat/markdown-incremental'
import type { Message } from '@taiji/shared'
import { chatStore, createTurnExpansion, sessionList, useChatInstance } from '../shell/app-runtime'
import { openSheet } from '../shell/sheet-manager'
import { renderMermaidPlaceholder } from '../shell/mermaid-placeholder'
import { collectChangesetPaths, createChangesetMarkdownEnv } from '../features/changeset-markdown-env'
import { isChangesetPathIn } from '../features/git-path'
import { chatArtifactDeps, createArtifactPreview } from '../features/artifact-preview'

const props = defineProps<{ sessionId: string }>()

const { t } = useI18n()

// ── 数据派生（turn 分组——core 纯函数，与 ui ChatView 同源）────────────────

const messages = computed<Message[]>(() =>
  excludeDeliveryQueueMessages(
    chatStore.getMessages(props.sessionId),
    getDeliveryProjectionRef().value.get(props.sessionId),
  ),
)
const changesetEnv = createChangesetMarkdownEnv(messages)
// [W1-G5 M1 + E5] per-session TurnRenderCache 分区（工厂与双守卫绑定实现见首普通块）
const turnCaches = createTurnCacheRegistry()
const unregisterTurnCacheGuards = bindTurnCacheLifecycleGuards(turnCaches)

// [W1-G5 M1] 增量分组（core D-4）：流式 delta 只重建末位 turn，历史 MessageTurn 引用恒等
// 复用（Turn props 不再每帧换新引用）。第 4 参 turnInFlight 相位 = chatStore.isGenerating
//（[chat-log T-a2] 改源值，桌面 MessageStream 同款）——刻意不用 isActive：其语义是「会话
// 活跃」（含 pendingSend 空窗），喂入即埋「pending 空窗保持末位回合工作态」分叉
//（ADR-0208 否决行为，与下方 turnInFlight 折叠门注释同源裁决）。
const renderItems = computed(() =>
  // false = forceWorking：移动壳无 subagent 虚拟 session 渲染形态（桌面走 useSubagentThinking）
  toRenderItemsIncremental(messages.value, false, turnCaches.get(props.sessionId), chatStore.isGenerating(props.sessionId)),
)

/** 历史回填门槛（P3-5）：core hydrated 信号（chatStore.isHydrated 读 hydrated Set 分区）。
 *  computed 体内调用即建立响应式依赖——hydrate 落位驱动空态/骨架切换。 */
const historyHydrated = computed(() => chatStore.isHydrated(props.sessionId))

/** streaming 轮次下标集（:keep-mounted——streaming 常挂，spec §9.2.3；移动壳无 editing 形态）。
 *  下标空间 = renderItems。[W1-G5 M2] 稳定器闭包缓存上次产出：下标集合不变时返回旧引用
 *  ——Virtualizer :keep-mounted prop 恒定，流式期间不再每帧重跑内部 new Set + 排序。 */
const keepMountedStabilizer = createKeepMountedStabilizer()
const keepMountedIndexes = computed(() => keepMountedStabilizer.next(renderItems.value))

const lastItemIndex = computed(() => Math.max(renderItems.value.length - 1, 0))

/** 流式内容增高观察（RO 事件驱动）：近底才跟随。桌面 useMessageStreamFollowTriggers 的
 *  移动简化——单 RO 观察 Virtualizer spacer 高度变化即足够（流式 delta → 高度变化）。 */
const roTarget = ref<HTMLElement | null>(null)
let ro: ResizeObserver | null = null

// ── ChatViewDeps（v2 原样承接，零改动）────────────────────────────────────

const expansion = createTurnExpansion(computed(() => props.sessionId))

function openDiffIfInChangeset(filePath: string): void {
  const cwd = sessionList.value.find((s) => s.id === props.sessionId)?.cwd ?? ''
  if (!isChangesetPathIn(cwd, filePath, collectChangesetPaths(messages.value))) return
  openSheet('diffReview', { sessionId: props.sessionId, filePath })
}

const depsBase = {
  isActive: (sid) => chatStore.isActive(sid),
  isHandingOff: (sid) => chatStore.isHandingOff(sid),
  getChangeSetStatus: (sid, messageId) => chatStore.getChangeSetStatus(sid, messageId),
  isExpanded: (turnKey) => expansion.isExpanded(turnKey),
  isPendingSend: (sid) => chatStore.isPendingSend(sid),
  toggleExpand: (turnKey) => expansion.toggle(turnKey),
  abortBash: (sid) => {
    void useChatInstance.abortBash(sid)
  },
  onRevokeMessage: (sid, targetId) => {
    void useChatInstance.revokeMessage(sid, targetId)
  },
  editAndResend: () => {},
  onForkAsk: () => {},
  onHandoffAsk: () => {},
  openDrawer: (tab, opts) => {
    if (tab === 'toolCall' && opts?.toolCallId !== undefined) {
      openSheet('toolDetail', {
        sessionId: props.sessionId,
        toolCallId: opts.toolCallId,
        toolCallSiblingIds: opts.toolCallSiblingIds ?? [],
      })
      return
    }
    if (tab === 'detail') {
      if (typeof opts?.filePath === 'string' && opts.filePath !== '') openDiffIfInChangeset(opts.filePath)
      return
    }
  },
  onFileClick: () => {},
  supportsToolDetail: true,
  sessionCwdOf: (sid) => sessionList.value.find((s) => s.id === sid)?.cwd,
  openBrowser: (url) => {
    window.open(url, '_blank', 'noopener')
  },
  loadFileCandidates: (sid, basename) => {
    void sid
    const paths = collectChangesetPaths(messages.value)
    const matched = basename === undefined ? paths : paths.filter((p) => {
      const idx = p.lastIndexOf('/')
      return (idx >= 0 ? p.slice(idx + 1) : p) === basename
    })
    return matched.map((p) => ({ path: p, name: basename === undefined ? p : basename, type: 'file' as const }))
  },
  renderMarkdown: (source) => renderMarkdownSegments(source, { ...changesetEnv.value, copyLabel: t('composable.copyLabel') }),
  renderMarkdownIncremental: async (source, cache, _sid, opts) => {
    const c = cache ?? createIncrementalRenderCache()
    const result = await renderIncremental(source, c, { ...changesetEnv.value, copyLabel: t('composable.copyLabel') }, opts)
    return { ...result, cache: c }
  },
  renderMermaid: (source, _theme) => {
    void source
    return renderMermaidPlaceholder(t('mobile.mermaid.placeholder'))
  },
  density: 'mobile',
} satisfies ChatViewDeps

// spread 装配（非字面量直赋）：ChatViewDeps 契约的 artifactUrlOf 字段由桌面 html 预览枝
// 并行落盘，落盘前 spread 不触发 excess 检查、落盘后字段精确匹配契约——两侧态均类型安全。
// 产物预览同源直连（remote-host-parity F13/E13，MP1–MP3）：票据签发/同会话缓存/WS 断开
// 清缓存与同源 URL 拼接归 artifact-preview 单点；readArtifact 双形态适配见 chatArtifactDeps。
const artifactPreview = createArtifactPreview()
const deps = { ...depsBase, ...chatArtifactDeps(artifactPreview, () => props.sessionId) }

provide(ChatViewDepsKey, deps)

// ── 贴底跟随（Virtualizer API 单一滚动 owner，恒等写守卫）───────────────────

const scrollEl = ref<HTMLElement | null>(null)
const vlistRef = shallowRef<VirtualizerHandle | null>(null)
const nearBottom = ref(true)
const NEAR_BOTTOM_THRESHOLD_PX = 80

/** 回底（Virtualizer API——恒等写守卫：禁 scrollTop 直写） */
function followToBottom(): void {
  const v = vlistRef.value
  if (!v || renderItems.value.length === 0) return
  v.scrollToIndex(lastItemIndex.value, { align: 'end' })
}

/** 回到最新（§5.1）：回底 + 恢复贴底跟随（单谓词复位，无时序窗） */
function onBackToLatest(): void {
  nearBottom.value = true
  followToBottom()
}

function onVirtuaScroll(offset: number): void {
  const v = vlistRef.value
  if (!v) return
  nearBottom.value = v.scrollSize - offset - (scrollEl.value?.clientHeight ?? 0) < NEAR_BOTTOM_THRESHOLD_PX
}

/** RO：内容增高（流式 delta / 新消息挂载）→ 近底跟随（事件驱动，无定时器） */
function installRo(): void {
  if (!roTarget.value || typeof ResizeObserver === 'undefined') return
  ro = new ResizeObserver(() => {
    if (nearBottom.value) followToBottom()
  })
  ro.observe(roTarget.value)
}

onMounted(() => {
  nextTick(() => {
    followToBottom()
    installRo()
  })
})

onBeforeUnmount(() => {
  ro?.disconnect()
  ro = null
  unregisterTurnCacheGuards()
  turnCaches.clear()
})

// 切 session 重置贴底（Virtualizer :key=session 重建测量缓存，nextTick 后回底）
watch(
  () => props.sessionId,
  () => {
    nearBottom.value = true
    nextTick(followToBottom)
  },
)

// turnInFlight（ChatView 折叠门 prop，ADR-0201 相位契约 = core TURN_IN_FLIGHT_STATUSES：
// streaming/waiting/retrying）移动壳刻意不传，走 ChatView 缺省 false——chatStore.isActive
// 是「会话活跃」（isGenerating ∨ pendingSend，含 pending 空窗），与相位契约同名异义，喂入
// 即埋「pending 空窗保持末位回合展开」的分叉（ADR-0208 否决行为）；移动壳无 derivedStatus
// 相位源，接线须待该信号可用，不得以 isActive 代偿。

// ── 加载更早（A2：core loadMoreHistory 游标翻页消费 + TruncatedHistoryBar 接线）────
// 显隐与「已加载最近 N 轮」的唯一来源 = store 截断窗口状态（per-session 分区），
// 无独立布尔表（对齐 core hasMoreHistory 的 SSOT 派生口径）。
// ── 加载更早（A2 承接：core loadMoreHistory 游标翻页；前插保位交 :shift）────
const loadingMore = ref(false)
const historyWindow = computed(() => chatStore.getHistoryWindow(props.sessionId))
const showLoadMore = computed(() => historyWindow.value?.truncated ?? false)
const loadedTurns = computed(() => historyWindow.value?.loadedTurns ?? 0)
/** 前插信号（:shift——Virtualizer 原生 reverse scroll adjustment 接管保位） */
const isPrepend = ref(false)

async function handleLoadMore(): Promise<void> {
  if (loadingMore.value || !showLoadMore.value) return
  loadingMore.value = true
  isPrepend.value = true
  try {
    await useChatInstance.loadMoreHistory(props.sessionId)
    await nextTick()
  } finally {
    isPrepend.value = false
    loadingMore.value = false
  }
}
</script>

<template>
  <div class="relative min-h-0 flex-1">
    <div
      ref="scrollEl"
      class="h-full overflow-y-auto px-4"
      data-testid="mobile-message-stream"
      :style="{ overflowAnchor: 'none' }"
    >
      <!-- 历史空态（P3-13 §9.2.3）：窗口化 0 项时不留白：显式空态文案。
           P3-5 空态门槛：仅历史回填完成（hydrated）后的空列表才显「暂无消息」；
           未 hydrate 显骨架占位（纯 CSS animate-pulse，无定时器：ADR-0190 白名单外
           零定时器），防首挂载历史回填在途时闪现假空态 -->
      <p
        v-if="historyHydrated && renderItems.length === 0"
        class="flex h-full items-center justify-center px-6 text-center text-sm text-neutral-mid"
        data-testid="mobile-message-stream-empty"
      >
        {{ t('mobile.messageStream.empty') }}
      </p>
      <div
        v-else-if="renderItems.length === 0"
        class="flex h-full flex-col items-center justify-center gap-2 px-6"
        data-testid="mobile-message-stream-loading"
        aria-hidden="true"
      >
        <!-- 骨架 class 沿用 SessionsScreen 加载占位词汇（SessionsScreen.vue 骨架行） -->
        <div class="h-3 w-2/3 animate-pulse rounded bg-neutral-line" />
        <div class="h-3 w-1/3 animate-pulse rounded bg-neutral-line" />
      </div>
      <!-- [A2] 历史截断顶部条（v2 承接：显隐 = store 截断窗口状态；core loadMoreHistory 游标翻页） -->
      <div v-if="showLoadMore && messages.length > 0" class="sticky top-0 z-[4] flex justify-center pt-2">
        <TruncatedHistoryBar :loaded-turns="loadedTurns" :loading="loadingMore" @load="handleLoadMore" />
      </div>
      <!-- RO 观察目标：Virtualizer spacer 高度映射容器（窗口化总高随流式内容增长） -->
      <div ref="roTarget">
        <!-- <Virtualizer>：滚动测量/窗口化/前插锚定补偿全交框架（恒等写守卫 N-2）。
             :key=session 跨会话测量缓存隔离；:keep-mounted streaming 轮次常挂（spec §9.2.3）；
             slot 恰 1 个 vnode（virtua item key 提取契约：分支根 vnode 挂 renderKey 稳定 key） -->
        <Virtualizer
          ref="vlistRef"
          :data="renderItems"
          :item-size="200"
          :shift="isPrepend"
          :keep-mounted="keepMountedIndexes"
          :scroll-ref="scrollEl ?? undefined"
          :key="sessionId"
          @scroll="onVirtuaScroll"
        >
          <template #default="{ item }">
            <SystemNotice
              v-if="item.kind === 'systemNotice'"
              :key="renderKey(item)"
              :message="item.message"
            />
            <BashOutputBlock
              v-else-if="item.kind === 'bashExecution'"
              :key="renderKey(item)"
              :message="item.message"
              :session-id="sessionId"
            />
            <Turn
              v-else
              :key="renderKey(item)"
              :turn="item.turn"
              :session-id="sessionId"
            />
          </template>
        </Virtualizer>
      </div>
      <!-- 贴底呼吸距离（内容末尾固定 spacer，回底落点缓冲） -->
      <div class="h-4" aria-hidden="true" />
    </div>
    <!-- [§5.1] 回到最新浮钮：上滑阅读时浮出，≥44px 触控目标；点击回底 + 恢复跟随 -->
    <div
      v-if="!nearBottom"
      role="button"
      tabindex="0"
      class="absolute bottom-3 right-3 flex size-11 cursor-pointer items-center justify-center rounded-full border border-[var(--border)] bg-bg text-neutral-mid shadow-md outline-none active:bg-bg-input focus-visible:ring-2 focus-visible:ring-accent"
      data-testid="mobile-back-to-latest"
      :aria-label="t('mobile.messageStream.backToLatest')"
      @click="onBackToLatest"
      @keydown.enter="onBackToLatest"
    >
      <ArrowDown class="size-5" aria-hidden="true" />
    </div>
  </div>
</template>

<style scoped>
/* Wave-A P0-2/P2 壳级覆盖（目标组件都在 ui 桌面共用，零改动——本块随
   MobileMessageStream 子树仅移动壳生效，桌面快照字节不变；退役条件 =
   mobile-ui-next Wave-D 在 ui 侧出移动档形态时整块删）。 */

/* TurnMeta 运行呼吸弧改绝对定位退出布局流：inline 悬挂（15px 图标 + 10px gap =
   25px）随流式起停横移轮头行并在窄屏挤占行宽。轮头行转 relative，弧锚行首垂直
   居中；:has() 在场判定下按钮 19px 左距避让（25px 弧槽位 − 按钮自带 -mx-1.5 的
   6px 负边距），文字落点与 inline 时代等值、settled 态不变。:has() 需 Safari
   15.4+/Chromium 105+（壳 baseline 已要求 dvh/env 同代）。 */
:deep([data-testid^='turn-meta-'] > div:first-child) {
  position: relative;
}
:deep([data-testid^='turn-meta-'] > div:first-child > span:first-child) {
  position: absolute;
  left: 0;
  top: 50%;
  transform: translateY(-50%);
}
:deep([data-testid^='turn-meta-'] > div:first-child:has(> span:first-child) > button) {
  margin-left: 19px;
}

/* 正文行距（P2）：定义点在 ui MarkdownRenderer scoped（p/li 1.8，桌面同值不动），
   移动正文 16px 档收敛 --m-leading-body 1.62（真机实测 1.8 → 29px 行距过疏）。 */
:deep(.md-render p),
:deep(.md-render li) {
  line-height: var(--m-leading-body);
}
</style>
