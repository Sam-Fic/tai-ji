<!-- split-justified: 计划产物面板域（二级文档 tab + meta 行 + 划选评论 + file.read 加载与失效重读编排，同一文档展示上下文） -->
<template>
  <!--
    计划产物文档面板（plan 模式重设计 u1-docs-panel，设计 §3.1 步骤 3-5 / G2 后半 + G3；
    态矩阵 plan-mode-ux-refactor §3.2）。渲染决策链（D10/D4/D5 三裁决合流 + §3.2 态矩阵）：
    docs 非空即渲染 L2 tab + 正文——isActive 不参与产物渲染门（D5 终态矩阵：产物 tab 由
    docs.length 驱动、与 isActive 解耦，退出/执行后仍可回看）；docs 空时按 isActive 与
    agent 活跃信号分态：isActive && agent 活跃 → pending 进行时 #1；isActive && agent
    空闲 → pending 等待态 #2（恢复出口，防 pending 自身成死胡同）；!isActive && 有
    planFilePath → D4 降级单文件 #3（legacy 回看）；其余 → 空态 #4。
    正文 = file.read RPC（带 sessionId 走 cwd 守门，复用 CommandDocPanel 先例形态）+
    markdown 渲染；失败 → E2 占位错误态（条目不清，agent 可重新产出提示）。
    划选评论 = PlanCommentPopover（浮条/编辑器）→ 本组件写 planStore 草稿（D6）。
  -->
  <!-- §3.2 矩阵 #1：isActive && docs 空 && agent 活跃（isGenerating）→ pending 进行时 -->
  <EmptyState
    v-if="pendingGenerating"
    :icon="Loader2"
    :title="t('plan.drawer.pendingActive')"
    variant="page"
    kind="loading"
    icon-class="animate-spin text-neutral-dim"
    test-id="plan-docs-pending-active"
  />
  <!-- §3.2 矩阵 #2：isActive && docs 空 && agent 空闲 → pending 等待态 + 恢复入口提示
       （交互语义 = 指引用户发消息，无独立按钮；恢复入口 = 文案指引，已随 u-drawer-gate 落地，无程序动作）
       D13⑤ 小字去 opacity 叠乘（text-2xs × dim 已压线，不再乘 0.5） -->
  <EmptyState
    v-else-if="pendingIdle"
    :icon="FileText"
    :title="t('plan.drawer.pendingIdle')"
    :description="t('plan.drawer.pendingIdleHint')"
    variant="page"
    test-id="plan-docs-pending-idle"
  />
  <!-- §3.2 矩阵 #4：无 plan 状态 / !isActive 且无产物 → 空态（正常退出落此态）。
       D13⑩ 空态补图标与「输入 /plan 开始规划」指引（S13：图标 + 起步指引可见）；
       D13⑤ planHint 小字去 opacity 叠乘 -->
  <!-- 空态（StateBlock page 档，方案 C G8）；首拉失败就近呈现错误说明（description 槽） -->
  <EmptyState
    v-else-if="docItems.length === 0"
    :icon="FileText"
    :title="loadError !== null ? t('plan.drawer.noPlan') + ' · ' + loadError : t('plan.drawer.noPlan')"
    :description="t('plan.drawer.planHint')"
    :variant="'page'"
    :kind="loadError !== null ? 'error' : 'empty'"
    test-id="plan-docs-empty"
  >
    <p
      v-if="loadError"
      data-testid="plan-docs-load-error"
      role="alert"
      class="text-[length:var(--text-2xs)] leading-relaxed text-danger"
    >
      {{ loadError }}
      <span class="text-neutral-dim">{{ t('plan.docs.loadErrorHint') }}</span>
    </p>
  </EmptyState>
  <div v-else data-testid="plan-docs-panel" class="flex h-full min-h-0 flex-col overflow-hidden">
    <!-- L2 横排文档 tab（drawer-restyle F8）：接入统一二级 tab 载体 ItabStrip——条 44 / 项 30 /
         mono 12 / 圆角 6；fileName ellipsis 截断（title 全名）+ version meta + 修订中圆点；
         sourceSkill 只留 meta 行一份（D13③，删 tab chip 重复）；降级单文件条目无 version（D4）。
         D13④ 选中态 = surface-hover 底 + border-strong 边 + neutral-fg 字（§3.4 tab 型规则）。 -->
    <ItabStrip
      :items="planItabItems"
      :active-key="selectedDoc ? docKeyOf(selectedDoc) : null"
      :tablist-label="t('plan.drawer.tabPlan')"
      strip-test-id="plan-docs-tabs"
      item-test-id="plan-docs-tab"
      @select="selectedKey = $event"
    >
      <template #default="{ index }">
        <span class="truncate">{{ docItems[index]?.fileName }}</span>
        <span
          v-if="docItems[index]?.degraded === false"
          data-testid="plan-docs-tab-version"
          class="shrink-0 font-mono text-[length:var(--text-3xs)] text-neutral-dim"
        >v{{ docItems[index]?.version }}</span>
        <i
          v-if="revising"
          data-testid="plan-docs-tab-revising"
          class="size-[5px] shrink-0 rounded-full bg-warn"
          aria-hidden="true"
        />
      </template>
    </ItabStrip>
    <!-- meta 行（方案 C G7：PaneHead 原语承载，44px = --panel-head-h；旧 pt-2/pb-1 自建行退役）：
         来源 chip accent + 绝对路径（mono 12 截断）+ 修订中 chip warn + 复制路径钮 -->
    <PaneHead v-if="selectedDoc" test-id="plan-docs-meta" class="overflow-hidden whitespace-nowrap">
      <span
        v-if="!selectedDoc.degraded && selectedDoc.sourceSkill"
        data-testid="plan-docs-meta-skill"
        class="inline-flex shrink-0 items-center rounded-full bg-accent-soft px-2 py-0.5 font-mono text-[length:var(--text-2xs)] text-accent"
      >{{ t('plan.docs.sourceLabel') }} · {{ selectedDoc.sourceSkill }}</span>
      <span
        data-testid="plan-docs-meta-path"
        class="min-w-0 shrink truncate font-mono text-[length:var(--text-xs)]"
        :title="selectedDoc.absPath"
      >{{ selectedDoc.absPath }}</span>
      <template #actions>
        <span
          v-if="revising"
          data-testid="plan-docs-meta-revising"
          class="inline-flex shrink-0 items-center rounded-full bg-warn-soft px-2 py-0.5 text-[length:var(--text-2xs)] text-warn"
        >{{ t('plan.docs.revisingBadge') }}</span>
        <Button
          variant="ghost"
          data-testid="plan-docs-meta-copy-path"
          class="h-[var(--ctl-h-sm)] w-[var(--ctl-h-sm)] shrink-0 rounded-[var(--radius-sm)] p-0"
          :title="t('plan.docs.copyPath')"
          @click="copyPath"
        >
          <Check v-if="copied === 'path'" class="size-3.5 text-accent" />
          <Copy v-else class="size-3.5 text-neutral-dim" />
        </Button>
      </template>
    </PaneHead>
    <!-- 正文滚动区（划选评论目标 = 文档内容区 docContentEl；草稿列表区在其外，
         划选草稿引文不触发评论浮条——D13⑪） -->
    <div data-testid="plan-docs-body" class="min-h-0 flex-1 overflow-auto px-4 py-3">
      <div v-if="selectedDoc" ref="docContentEl" data-testid="plan-docs-content-area">
        <!-- E2：file.read 失败 → 占位错误态（条目不清，恢复 = agent 重新产出或用户忽略） -->
        <EmptyState
          v-if="loadFailed"
          :icon="FileText"
          :title="t('plan.docs.notFound')"
          :description="t('plan.docs.notFoundHint')"
          variant="page"
          kind="error"
          test-id="plan-docs-error"
        />
        <!-- [RD-2#4] 请求在途：加载行（切换即清正文，旧文档内容不残留） -->
        <EmptyState
          v-else-if="isLoading"
          :icon="Loader2"
          :title="t('plan.docs.loading')"
          variant="page"
          kind="loading"
          icon-class="animate-spin text-neutral-dim"
          test-id="plan-docs-loading"
        />
        <MarkdownRenderer
          v-else-if="content !== null"
          data-testid="plan-docs-content"
          :content="content"
          :session-id="sessionId ?? undefined"
        />
      </div>
      <!-- 评论草稿列表（D6：提交前 GUI 草稿，可多条可删除；提交打包由 PlanReviewBar 负责。
           §3.5 草稿回看锚点：审批条评论计数点击 → 本面板消费 plan-store 回看请求滚动至此） -->
      <div
        v-if="drafts.length > 0"
        ref="draftsEl"
        data-testid="plan-comment-drafts"
        class="mt-6 border-t border-border pt-3"
      >
        <!-- D13①「评论草稿」标题去 uppercase tracking-wider（DESIGN.md 禁 AI slop：
             uppercase tracking-wider 装饰文字） -->
        <p class="mb-2 text-[length:var(--text-2xs)] font-medium text-neutral-dim">
          {{ t('plan.comment.draftsTitle', { count: drafts.length }) }}
        </p>
        <div
          v-for="(draft, i) in drafts"
          :key="i"
          data-testid="plan-comment-draft-item"
          class="flex flex-col gap-1 border-b border-border py-2 last:border-b-0"
        >
          <p
            class="truncate rounded-[var(--radius-sm)] bg-surface-2 px-2 py-1 font-mono text-[length:var(--text-2xs)] text-neutral-dim"
            :title="draft.quote"
          >“{{ draft.quote }}”</p>
          <div class="flex items-start gap-2">
            <p class="min-w-0 flex-1 break-words text-[length:var(--text-xs)] leading-relaxed text-neutral-mid">
              {{ draft.comment }}
            </p>
            <Button
              variant="ghost"
              size="sm"
              class="h-6 shrink-0 gap-1 px-1.5 text-[length:var(--text-2xs)] text-neutral-dim hover:text-danger"
              data-testid="plan-comment-draft-delete"
              @click="removeDraft(i)"
            >
              <X class="size-3" aria-hidden="true" />
              {{ t('plan.comment.delete') }}
            </Button>
          </div>
        </div>
      </div>
    </div>
    <!-- 划选评论浮条（revising 态评论按钮禁用——设计 §3.1 失败路径）。
         target = 文档内容区（不含草稿列表）：草稿列表区划选不触发评论浮条（D13⑪） -->
    <PlanCommentPopover :target="docContentEl" :disabled="revising" @submit="addDraft" />
  </div>
</template>

<script setup lang="ts">
/**
 * PlanDocsPanel —— drawer「计划产物」tab 的文档面板（L2 文档 tab + 正文 + 划选评论）。
 *
 * 状态源：usePlanState（u1-store 组件消费接口——view/docs/评论草稿），本组件只做呈现与
 * file.read 拉取编排，不持 plan 状态。正文加载复用 CommandDocPanel 先例形态：file.read
 * 带 sessionId 走 cwd 守门（plan 产物在 session cwd 的 .tmp/plans/ 下），失败按 E2
 * 落占位错误态——不做无 sessionId 白名单降级（.tmp 不在白名单内，二次必失败）。
 *
 * 修订刷新（G3）：刷新键 = 选中文档 absPath + version + 生命周期状态组合——agent 修订重
 * 登记（version bump）或状态离开 revising（resolvePlanLifecycleState 解析归一 View 的
 * state）时键变化 → 重新 file.read；tab 切换
 * （absPath 变化）同键承载，单一 watch 收尾三种触发。loadingPath 标记防并发竞态
 * （CommandDocPanel 同款：异步期间切走丢弃旧结果）。
 *
 * D4 降级（§3.2 矩阵 #3）：旧 entry 无 docs 字段（或模板流程 docs 空）且 **!isActive** →
 * planFilePath 单文件条目（fileName 取路径末段，无 chip/version）。isActive 期间不渲染
 * 降级条目——enter 恒设 planFilePath，「上轮残留」与「本轮未创建」不可区分，条目可点即
 * E2 假错误（已接受代价：isActive && docs=0 期间 legacy 条目暂不可回看，设计 §3.2 登记）。
 * [P3-7 登记] 本分支对新写入不可达（legacy-only）：resetPlanState 恒清 planFilePath，
 * 现行版本产出的 entry 在 !isActive 时恒无该字段——仅封顶机制上线前的历史 entry 可达，
 * 保留为 D4 兼容读，勿误当活路径扩展。
 */
import { computed, nextTick, onMounted, onScopeDispose, provide, ref, toRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Check, Copy, FileText, Loader2, X } from '@lucide/vue'
import { Button, EmptyState, MarkdownRenderer, ChatViewDepsKey, PaneHead } from '@taiji/ui'
import type { PlanDocMeta } from '@taiji/shared'
import { useChatViewDeps } from '@/composables/panel/useChatViewDeps'
import * as fileApi from '@taiji/core/transport/api/domains/file'
import { decodeArtifactBase64Text } from '@taiji/core/domain/chat'
import { getDataDir } from '@/lib/ipc'
import { artifactEntryAbsPath } from '@/boot/artifact-renderer-ports'
import { createInflightDedup } from '@taiji/core/foundation/create-inflight-dedup'
import { useChatStore } from '@/stores/chat'
import { usePlanStore, resolvePlanLifecycleState } from '@/stores/plan-store'
import { useSessionStore } from '@/stores/session'
import { usePlanState } from '@/composables/use-plan-sync'
import { useCopy } from '@/composables/useCopy'
import { useSessionEvents } from '@/composables/features/chat/useSessionEvents'
import { registerVisibleFace } from '@/composables/features/file-tree/refresh-visible-faces'
import { resolvePreviewPath } from '@/lib/path-utils'
import PlanCommentPopover from './PlanCommentPopover.vue'
import ItabStrip from '@/components/panel/shared/ItabStrip.vue'

const props = defineProps<{
  /** drawer 所属 panel 的 session（file.read cwd 守门 + planStore 分区键） */
  sessionId: string | null
}>()

const { t } = useI18n()
const { copied, copy } = useCopy()

// MarkdownRenderer 经 ChatViewDepsKey inject 壳层依赖；面板在 DrawerPanel 作用域内
// （MessageStream provide 之外），须自行 provide——CommandDocPanel:143 同范式
const { view, loadError, drafts, addDraft, removeDraft } = usePlanState(computed(() => props.sessionId))
provide(ChatViewDepsKey, useChatViewDeps(computed(() => props.sessionId ?? '')))

/** tab 条目（docItems 归一后的渲染模型；degraded = D4 降级条目） */
interface DocTabItem {
  fileName: string
  absPath: string
  sourceSkill: string
  version: number
  degraded: boolean
  /** 已发布产物 id（有则读 Artifact 快照：file.readBinary 经产物树绝对路径） */
  artifactId?: string
}

/** 条目稳定 key：已发布产物用 artifactId（重登同路径不变），旧/降级条目回落 absPath */
function docKeyOf(doc: DocTabItem): string {
  return doc.artifactId ?? doc.absPath
}

/** 路径末段（降级条目 fileName；兼容 / 与 \ 分隔） */
function basename(p: string): string {
  const last = p.split(/[\\/]/).pop()
  return last !== undefined && last.length > 0 ? last : p
}

/**
 * 渲染决策链（D4 + §3.2 态矩阵）：docs 非空 → 正常条目；docs 空且 !isActive 且有
 * planFilePath → D4 降级单文件（legacy 回看，isActive 门见头注释）；其余 → 空数组
 * （pending #1/#2 或空态 #4，由 pending 计算属性分流）。
 */
const docItems = computed<DocTabItem[]>(() => {
  const v = view.value
  if (!v) return []
  const docs = v.docs
  if (docs && docs.length > 0) {
    return docs.map((d: PlanDocMeta) => ({
      fileName: d.fileName,
      absPath: d.absPath,
      sourceSkill: d.sourceSkill,
      version: d.version,
      degraded: false,
      ...(d.artifactId !== undefined ? { artifactId: d.artifactId } : {}),
    }))
  }
  if (!v.isActive && v.planFilePath) {
    return [
      { fileName: basename(v.planFilePath), absPath: v.planFilePath, sourceSkill: '', version: 0, degraded: true },
    ]
  }
  return []
})

// agent 活跃信号（§3.2 矩阵 #1/#2 判据）：chat store 的 isGenerating（per-session 惰性
// 派生，仅反映 assistant streaming 实体）。computed 体内调用建立响应式依赖，翻转驱动
// pending 两态切换
const chatStore = useChatStore()
const agentActive = computed(() => (props.sessionId !== null && chatStore.isGenerating(props.sessionId)))

/**
 * pending 态（§3.2 矩阵）：isActive && docs 空。判据不含 planFilePath 维度——
 * activatePlanMode 每次进入恒设该字段，pending 期间该字段非空不代表产物已创建。
 * docs 空时不会进入 reviewing 态（submit-review 前置 ≥1 doc，结构性成立），不引入第四维度。
 */
const pendingGenerating = computed(
  () => view.value?.isActive === true && docItems.value.length === 0 && agentActive.value,
)
const pendingIdle = computed(
  () => view.value?.isActive === true && docItems.value.length === 0 && !agentActive.value,
)

/**
 * 修订中（state=revising：tab 圆点 / meta 提示 / 评论按钮禁用）——归一 View 的 state
 * 直读解析（resolvePlanLifecycleState，与 PlanModeBar 同型判定）。
 */
const revising = computed(() => resolvePlanLifecycleState(view.value) === 'revising')

/** 选中 tab（docKeyOf 定位；未选/失效回落第一个——docs 渐进增长与重置的自然兜底） */
const selectedKey = ref<string | null>(null)
const selectedDoc = computed<DocTabItem | null>(
  () => docItems.value.find((d) => docKeyOf(d) === selectedKey.value) ?? docItems.value[0] ?? null,
)
/** 二级 tab 统一载体条目（key = artifactId ?? absPath；计划文档无关闭叉） */
const planItabItems = computed(() => docItems.value.map((doc) => ({ key: docKeyOf(doc), title: doc.fileName, closable: false })))

/** 复制当前文档绝对路径（meta 行复制钮，复用 useCopy 反馈态） */
function copyPath(): void {
  const doc = selectedDoc.value
  if (doc) copy(doc.absPath, 'path')
}

// ── 正文加载（file.read + E2 占位）──
/** 文档内容区容器 = 划选评论目标（D13⑪：草稿列表区不在 target 内，划选引文不弹浮条） */
const docContentEl = ref<HTMLElement | null>(null)
const content = ref<string | null>(null)
const loadFailed = ref(false)
/** [RD-2#4] 请求在途标记：切换/修订刷新即清正文进 loading 态（正文区渲染加载行，不残留旧文档） */
const isLoading = ref(false)
/** 防竞态标记：异步期间选中项已切走则丢弃本次结果（CommandDocPanel 同款） */
let loadingPath: string | null = null

// ── 失效重读（realtime-file-refresh E9 / F16，[D5 用户裁决回写] 纳入）──
/** 当前文档的 etag 记账（E5）：path 绑定——切文档后旧 etag 不参与新路径的 ifNoneMatch */
let docEtag: { path: string; etag: string } | null = null

/** 清正文/错误态与 etag 记账（P2-4：正文清空后旧 etag 不得再参与 ifNoneMatch 短路） */
function clearDocBody(): void {
  content.value = null
  loadFailed.value = false
  docEtag = null
}

/** 失效重读队列（E7：1 跑 + 1 排零 timer，组件实例级单实例 + path key，C-data-18；随组件挂载建立 / 卸载销毁） */
const docReload = createInflightDedup<void>({ trailing: true })
/** 加载序号（L3 并发检查，useDetailPane.loadTokens 同形态）：切换加载 vs 失效重读后发者胜 */
let planDocLoadSeq = 0

/** 已发布产物快照读（artifactId → 产物树绝对路径 → file.readBinary 字节 → UTF-8 文本）。 */
async function readArtifactDocText(artifactId: string): Promise<string> {
  const sid = props.sessionId
  if (sid === null) throw new Error('artifact doc read requires sessionId')
  const dataDir = await getDataDir()
  if (dataDir === undefined) throw new Error('artifact doc read requires dataDir')
  const absPath = artifactEntryAbsPath(dataDir, sid, artifactId)
  const res = await fileApi.readBinary(sid, absPath)
  return decodeArtifactBase64Text(res.base64)
}

async function loadSelected(): Promise<void> {
  const doc = selectedDoc.value
  if (!doc) {
    clearDocBody()
    isLoading.value = false
    loadingPath = null
    planDocLoadSeq += 1
    return
  }
  const key = docKeyOf(doc)
  if (loadingPath === key) return
  loadingPath = key
  // [RD-2#4/P2-4] 切换清正文同清 etag（防 notModified 短路留白）
  clearDocBody()
  isLoading.value = true
  const seq = ++planDocLoadSeq
  const stale = (): boolean => seq !== planDocLoadSeq
  try {
    if (doc.artifactId !== undefined) {
      const text = await readArtifactDocText(doc.artifactId)
      if (loadingPath !== key || stale()) return
      content.value = text
      loadFailed.value = false
      isLoading.value = false
    } else {
      const path = doc.absPath
      const etag = docEtag?.path === key ? docEtag.etag : undefined
      const result = await fileApi.read(path, props.sessionId ?? undefined, etag)
      if (loadingPath !== key || stale()) return
      if (!result.notModified) {
        content.value = result.content
        loadFailed.value = false
      }
      if (result.etag) docEtag = { path: key, etag: result.etag }
      isLoading.value = false
    }
  } catch {
    // E2：文件不存在 / cwd 守门拒绝 → 占位错误态（条目不清，docs 保留）
    if (loadingPath !== key || stale()) return
    content.value = null
    loadFailed.value = true
    isLoading.value = false
  } finally {
    if (loadingPath === key) loadingPath = null
  }
}

/**
 * 刷新键单 watch 收尾三种触发：tab 切换（absPath）/ 修订重登记（version bump）/ 修订
 * 收尾（生命周期状态变化含离开 revising，D2③ 解析值）。immediate 承担挂载首次拉取；null 键 = 无选中，
 * 清空正文。
 */
watch(
  () => {
    const doc = selectedDoc.value
    if (!doc) return null
    return `${docKeyOf(doc)}\u0000${doc.degraded ? 'd' : doc.version}\u0000${resolvePlanLifecycleState(view.value)}`
  },
  () => void loadSelected(),
  { immediate: true },
)

// ── 失效重读订阅（realtime-file-refresh E9 / F16）：file:changed 命中当前文档路径 →
// 静默重读（fact-check N-23：不经切换键 watch——watch 先清正文进 loading 态，静默路径
// 正文就地替换不闪 loading 不清空；1 跑 + 1 排，file.read 带 ifNoneMatch）。cwd 外文档
// 无事件，由 F9 动作边沿补偿（design 显式不做表登记边界）。

/** 静默重读：notModified → 不动正文（零成本）；全量 → 就地替换不进 loading；失败 → plan-docs-error 失败态。 */
async function reloadPlanDoc(key: string): Promise<void> {
  await docReload.run(`plan-doc\u0000${key}`, () => reloadPlanDocNow(key))
}

/** 重读请求头：本地正文存在且命中文档 etag 才带 ifNoneMatch（正文缺失时带 etag 会因 notModified 留白）。 */
function reloadEtag(path: string): string | undefined {
  return content.value !== null && docEtag?.path === path ? docEtag.etag : undefined
}

/** 重读执行体（从 run 回调抽出命名函数——复杂度门禁单函数阈值内聚）。 */
async function reloadPlanDocNow(key: string): Promise<void> {
  const doc = docItems.value.find((d) => docKeyOf(d) === key) ?? null
  const seq = ++planDocLoadSeq
  const stale = (): boolean => seq !== planDocLoadSeq
  const invalid = (): boolean => selectedDoc.value === null || docKeyOf(selectedDoc.value) !== key || stale()
  try {
    if (doc?.artifactId !== undefined) {
      const text = await readArtifactDocText(doc.artifactId)
      if (invalid()) return
      content.value = text
      loadFailed.value = false
    } else {
      const path = doc?.absPath ?? key
      let result = await fileApi.read(path, props.sessionId ?? undefined, reloadEtag(key))
      if (invalid()) return
      if (result.notModified && content.value === null) {
        // 防御：本地正文缺失时不采信 notModified，无 etag 全量重读一次
        result = await fileApi.read(path, props.sessionId ?? undefined, undefined)
        if (invalid()) return
      }
      if (!result.notModified) {
        // 全量回执就地替换正文（notModified 零成本短路不动正文）
        content.value = result.content
        loadFailed.value = false
      }
      // etag 刷新在 notModified 检查之外：notModified 回执也携带最新 etag（同 useDetailPane.runLoad E5）
      if (result.etag) docEtag = { path: key, etag: result.etag }
    }
  } catch {
    if (invalid()) return
    content.value = null
    loadFailed.value = true
  } finally {
    // [wave2 P1-3] 最新重读接替加载态收敛（初始加载 stale 提前 return 不复位）
    if (seq === planDocLoadSeq) isLoading.value = false
  }
}

// [wave2 P3-4 / wave3 P5-1] 补偿边沿（cwd 外文档无事件）：面板打开首拉 / 聚焦 / 切 session
// 经可见面统一入口静默重读（切 session 的 props 传播时序由 refreshVisibleFaces 微任务复评承载，
// 不再自建 props.sessionId 旁路 watcher——单一事实源，避免同一边沿双拉）。
const unregisterPlanDocFace = registerVisibleFace({
  getSid: () => props.sessionId,
  refresh: (sid) => {
    if (sid !== props.sessionId) return
    const doc = selectedDoc.value
    if (doc) void reloadPlanDoc(docKeyOf(doc))
  },
})
onScopeDispose(unregisterPlanDocFace)

const onDocMessage = useSessionEvents(toRef(props, 'sessionId'))
onDocMessage('file:changed', (msg, sid) => {
  const doc = selectedDoc.value
  if (!doc) return
  // 已发布产物读的是 artifacts 快照（不在 cwd 观测面内），草稿改动不改变快照显示——重登记 version bump 才刷新
  if (doc.artifactId !== undefined) return
  const cwd = useSessionStore().list.find((s) => s.id === sid)?.cwd ?? null
  const rel = cwd ? resolvePreviewPath(cwd, doc.absPath).relative : null
  if (rel === null) return
  const payload = msg.payload as { changes?: unknown; all?: unknown }
  const key = docKeyOf(doc)
  if (payload.all === true) {
    void reloadPlanDoc(key)
    return
  }
  if (!Array.isArray(payload.changes)) return
  if (payload.changes.some((c) => (c as { path?: unknown })?.path === rel)) void reloadPlanDoc(key)
})

// ── 草稿回看消费（§3.5）：审批条评论计数点击 → 打开/聚焦 drawer 计划产物 tab 后滚动
// 到草稿列表。openDrawerTab 由 PlanReviewBar 调用，本面板只消费 plan-store 的回看请求：
// ① 已挂载时 watch seq 递增即时消费；② drawer 关闭时点击（本面板未挂载）由挂载钩子
// 补消费——consumed 标记保证请求只消费一次，drawer 重开/重挂载不重复滚动。
const planStore = usePlanStore()
const draftsEl = ref<HTMLElement | null>(null)

function consumeDraftsReveal(): void {
  if (!planStore.draftsRevealPending) return
  planStore.markDraftsRevealConsumed()
  if (drafts.value.length === 0) return
  // nextTick：请求同帧触发的 DOM 更新（tab 渲染/草稿列表）先落位再滚
  void nextTick(() => {
    draftsEl.value?.scrollIntoView({ block: 'start' })
  })
}

watch(
  () => planStore.draftsRevealSeq,
  () => consumeDraftsReveal(),
)
onMounted(consumeDraftsReveal)
</script>
