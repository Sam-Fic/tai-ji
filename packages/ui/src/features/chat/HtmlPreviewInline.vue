<!-- split-justified: html-preview 内联容器（路径解析 / 预检 / 源码态 / 全屏与浏览器打开的单容器状态机；全屏 Dialog 已拆 HtmlPreviewFullscreenDialog，余量为主容器编排本体） -->
<!--
  HtmlPreviewInline —— html-preview fence 的内联预览容器（chat-html-support §6.3 D3，v16 形态变更）。

  形态：fence info 首词为 `html-preview`、内容为被预览 HTML 文件路径（绝对路径直用——
  含 `~` 家目录形态；相对路径按 resourceBaseDir ?? sessionCwdOf(sessionId) 矩阵解析，与
  MarkdownRenderer ④路同一传值矩阵）。消息流内原位渲染：头部条（文件名 + 大小 +
  「源码 | 预览」切换默认预览 + 刷新 + 全屏 + 在浏览器打开 + 收起/展开）+ sandbox iframe
  本体；预检不过时容器退化为降级占位（原卡片降级形态延续）。

  全屏预览：Dialog（复用 ui 原语，遮罩 + Esc/关闭按钮）内 iframe 占满视口；打开瞬间
  内联 iframe 卸载（开侧单实例，不双跑脚本）。关闭后内联 iframe 按当前 src 重新挂载
  ——iframe 重挂载必然重新执行文档脚本，这是浏览器语义（DOM 节点重建），不是状态丢失
  补偿面；Dialog 退出过渡窗（~150ms）内两 iframe 短暂共存，属显式取舍（不为过渡引入
  时间逻辑）。

  在浏览器打开：经 deps.openArtifactInBrowser（可选注入）调主进程
  `localFile:open-in-browser`（白名单同源码读取 + `.html`/`.htm` 闸 → shell.openPath），
  失败按结构化 reason 现译显示；deps 未 provide 时按钮隐藏。

  高度策略（实施降级，设计 §6.3 高度自适应条款「协作脚本不可假设」）：iframe 高度固定
  480px（超限 iframe 内部滚动），「展开」切 720px——不做内容高度自适应。原设计的
  postMessage 上报要求产物文档内有协作脚本，而产物 HTML 是 agent 写的、不可假设协作；
  sandbox allow-scripts（无 allow-same-origin）为 opaque origin，load 后父页面读
  contentDocument 恒为 null，无量高通道（平台语义，非实现缺口）。

  安全不变量：容器 DOM 由本 Vue 模板产出，样式走 Tailwind 工具类与既有设计 token，
  **不经过** v-html / DOMPurify / 信任槽——用户 HTML 的白名单契约（class/style/data-*
  构造性全剥）不受影响；段载荷本身只是路径字符串。iframe sandbox 权限项 = `allow-scripts`
  单权限（opaque origin，不给 allow-same-origin / allow-top-navigation / allow-popups /
  allow-forms，平移自原抽屉渲染态 §6.4）。

  预检：挂载前经 deps.probeArtifact（可选，跨层注入口）调主进程 localFile:servable 通道 →
  { servable, reason, size }。三原因（not_found / is_dir / out_of_whitelist）→ 降级占位；
  servable → 头部显文件名与大小、iframe 挂载。probeArtifact 未 provide（测试 mock 壳）或
  预检通道不可用 → 跳过预检、不显示大小、iframe 直接挂载。预检 pending 期间显中性加载态，
  无墙钟超时（设计 D3：不设超时，mock 环境的 ws 桩只应答 ping 也不会挂死本容器语义）。
-->
<template>
  <div
    ref="rootRef"
    class="md-html-preview overflow-hidden rounded-card border border-border bg-surface"
    data-testid="html-preview-inline"
  >
    <!-- 降级占位（原卡片降级形态延续）：路径非法 / 无法解析 / 预检三原因——文件名 + 原因两行（原因行错误色标记），无 iframe 无操作 -->
    <div
      v-if="degradeReason"
      class="flex items-start gap-2.5 px-3 py-2.5"
      data-testid="html-preview-degraded"
    >
      <FileCode2 class="mt-0.5 size-4 shrink-0 text-info" />
      <div class="min-w-0 flex-1">
        <div
          class="truncate font-mono text-[length:var(--text-sm)] text-neutral-fg"
          data-testid="html-preview-name"
        >
          {{ displayName }}
        </div>
        <div
          class="mt-0.5 text-[length:var(--text-2xs)] text-danger"
          data-testid="html-preview-meta"
        >
          {{ degradeText }}
        </div>
      </div>
    </div>

    <!-- 正常态：头部条 + 内容区 -->
    <template v-else>
      <!-- 头部条：文件名 + 大小（预检 size）+「源码 | 预览」切换（默认预览）+ 刷新 + 收起/展开 -->
      <div class="flex items-center gap-2 border-b border-border bg-surface-2 px-3 py-1.5">
        <FileCode2 class="size-3.5 shrink-0 text-info" />
        <span
          class="min-w-0 flex-1 truncate font-mono text-[length:var(--text-xs)] text-neutral-fg"
          data-testid="html-preview-name"
        >{{ displayName }}</span>
        <span
          class="shrink-0 text-[length:var(--text-2xs)] text-neutral-dim"
          data-testid="html-preview-size"
        >{{ sizeText }}</span>
        <div class="flex shrink-0 items-center gap-0.5">
          <!-- 源码 | 预览切换：readArtifact 未 provide → 整组隐藏（容器只有预览态，mock 壳不碎） -->
          <div
            v-if="sourceAvailable"
            class="flex gap-0.5 rounded-sm bg-bg-input p-0.5"
            data-testid="html-preview-view-toggle"
          >
            <Button
              variant="ghost"
              size="sm"
              class="h-5 rounded-sm px-1.5 text-[length:var(--text-2xs)]"
              :class="viewMode === 'preview' ? 'bg-surface-hover text-neutral-fg' : 'text-neutral-mid'"
              data-testid="html-preview-tab-preview"
              @click="showPreview"
            >{{ t('panel.htmlPreview.tabPreview') }}</Button>
            <Button
              variant="ghost"
              size="sm"
              class="h-5 rounded-sm px-1.5 text-[length:var(--text-2xs)]"
              :class="viewMode === 'source' ? 'bg-surface-hover text-neutral-fg' : 'text-neutral-mid'"
              data-testid="html-preview-tab-source"
              @click="showSource"
            >{{ t('panel.htmlPreview.tabSource') }}</Button>
          </div>
          <!-- 刷新：仅 iframe 已挂载态（重走预检 + ?r=n 递增重导航，删除文件后刷新落降级占位） -->
          <Button
            v-if="iframeMounted"
            variant="ghost"
            size="sm"
            class="h-5 w-5 rounded-sm p-0"
            :title="t('panel.htmlPreview.refresh')"
            data-testid="html-preview-refresh"
            @click="refresh"
          >
            <RefreshCw class="size-3 text-neutral-dim" />
          </Button>
          <!-- 全屏预览：与内联 iframe 同一源（Dialog 打开期间内联 iframe 卸载，单实例执行） -->
          <Button
            v-if="iframeMounted"
            variant="ghost"
            size="sm"
            class="h-5 w-5 rounded-sm p-0"
            :title="t('panel.htmlPreview.fullscreen')"
            data-testid="html-preview-fullscreen"
            @click="fullscreenOpen = true"
          >
            <Maximize2 class="size-3 text-neutral-dim" />
          </Button>
          <!-- 在浏览器打开：deps.openArtifactInBrowser 未 provide → 隐藏（无打开能力不暴露入口） -->
          <Button
            v-if="openInBrowserAvailable"
            variant="ghost"
            size="sm"
            class="h-5 w-5 rounded-sm p-0"
            :title="t('panel.htmlPreview.openInBrowser')"
            :disabled="opening"
            data-testid="html-preview-open-browser"
            @click="openInBrowser"
          >
            <ExternalLink class="size-3 text-neutral-dim" />
          </Button>
          <!-- 收起/展开：高度上限切换（480 ⇄ 720，超限 iframe 内部滚动） -->
          <Button
            v-if="iframeMounted"
            variant="ghost"
            size="sm"
            class="h-5 w-5 rounded-sm p-0"
            :title="expanded ? t('panel.htmlPreview.collapse') : t('panel.htmlPreview.expand')"
            data-testid="html-preview-expand"
            @click="expanded = !expanded"
          >
            <ChevronUp v-if="expanded" class="size-3 text-neutral-dim" />
            <ChevronDown v-else class="size-3 text-neutral-dim" />
          </Button>
        </div>
      </div>

      <!-- 浏览器打开失败：按结构化 reason 现译显具体文案（locale 切换跟随；无墙钟自动消失，
           下一次点击重试即刷新） -->
      <div
        v-if="openErrorText"
        class="border-b border-border px-3 py-1 text-[length:var(--text-2xs)] text-danger"
        data-testid="html-preview-open-error"
      >{{ openErrorText }}</div>

      <!-- 预览态：预检 pending 中性加载 / sandbox iframe（懒挂载：进视口才设 src；全屏打开瞬间
           内联 iframe 卸载，开侧单实例；关侧 Dialog 退出过渡窗内短暂共存，见文件头说明） -->
      <div v-if="viewMode === 'preview'">
        <div
          v-if="!iframeMounted"
          class="flex items-center justify-center gap-2 px-3 py-6"
          data-testid="html-preview-loading"
        >
          <Loader2 class="size-3.5 animate-spin text-neutral-dim opacity-60" />
          <span class="text-[length:var(--text-2xs)] text-neutral-dim opacity-60">{{ t('panel.htmlPreview.checking') }}</span>
        </div>
        <!-- bg-white = 内容语义色例外（同 QR 码白底条款）：iframe 是用户 HTML 的浏览器式画布，
             白底对齐浏览器默认行为，预览不失真；非 UI 主题色，不随主题切换 -->
        <iframe
          v-else-if="!fullscreenOpen"
          data-testid="html-preview-frame"
          class="block w-full border-0 bg-white"
          :class="expanded ? 'h-[720px]' : 'h-[480px]'"
          sandbox="allow-scripts"
          :src="iframeSrc"
          title="html-preview"
        />
        <!-- 全屏期间占位：内联 iframe 已卸载（单实例），但保留同一高度——否则消息流
             高度在 Modal 后塌成 0、关闭瞬间列表跳一次 -->
        <div
          v-else
          data-testid="html-preview-frame-spacer"
          class="block w-full"
          :class="expanded ? 'h-[720px]' : 'h-[480px]'"
        />
      </div>

      <!-- 源码态：iframe 卸载，内容经 deps.readArtifact 读取后交宿主提供的 #source 插槽
           渲染（MarkdownRenderer 的 shiki fence 高亮通道由宿主注入，本容器不反向依赖
           宿主组件——无组件间静态循环依赖；宿主不提供插槽时「源码」切换整组隐藏）。
           fence 包裹后源码不再是 markdown 语法区，构造性排除「源码内 html-preview fence
           → 嵌套容器」递归。 -->
      <div v-else>
        <div
          v-if="sourceState.kind === 'loading'"
          class="flex items-center justify-center gap-2 px-3 py-6"
          data-testid="html-preview-source-loading"
        >
          <Loader2 class="size-3.5 animate-spin text-neutral-dim opacity-60" />
        </div>
        <div
          v-else-if="sourceState.kind === 'error'"
          class="flex flex-col items-center gap-1.5 px-3 py-6 text-center"
          data-testid="html-preview-source-error"
        >
          <span class="text-[length:var(--text-2xs)] text-danger">{{ sourceErrorText }}</span>
          <Button
            variant="ghost"
            size="sm"
            class="h-6 rounded-sm px-2 text-[length:var(--text-2xs)]"
            data-testid="html-preview-source-retry"
            @click="loadSource"
          >{{ t('common.retry') }}</Button>
        </div>
        <slot
          v-else
          name="source"
          :markdown="sourceMarkdown"
        />
      </div>

      <!-- 全屏预览 Dialog（子组件纯展示）：与内联 iframe 同一 src；打开期间内联 iframe
           卸载（单 iframe 实例执行脚本，不双开），动作经 emit 回父容器。 -->
      <HtmlPreviewFullscreenDialog
        v-model:open="fullscreenOpen"
        :src="iframeSrc"
        :name="displayName"
        :size-text="sizeText"
        :open-error="openErrorText"
        :open-in-browser-available="openInBrowserAvailable"
        :opening="opening"
        @refresh="refresh"
        @open-in-browser="openInBrowser"
      />
    </template>
  </div>
</template>

<script setup lang="ts">
/**
 * HtmlPreviewInline（chat-html-support §6.3 D3，v16 内联容器）。
 * - 路径解析矩阵：绝对路径直用（含 `~` 家目录形态）；相对路径按 resourceBaseDir ??
 *   sessionCwdOf(sessionId) 解析（与 MarkdownRenderer ④路同标准的纯函数镜像，
 *   ui→renderer 依赖禁令不可直接 import）；两者皆缺 → 降级态「无法解析路径」。
 * - 非法判定：fence 内容 trim 后为空或含换行 → 降级态「路径非法」。
 * - 预检经 deps.probeArtifact（可选）：未 provide / 通道失败 → 跳过预检（不显示大小）。
 * - 懒挂载：IntersectionObserver（threshold 0.1）进视口才设 src；已挂载不卸载（离视口
 *   保留，避免来回滚动反复重执行脚本）；卸载时断开 observer。
 * - 源码态经 deps.readArtifact（可选）：未 provide →「源码」按钮隐藏；读取失败 → 按
 *   reject Error 携带的结构化 reason 显具体原因文案（DEGRADE_LABEL_KEYS 同款映射，复用
 *   panel.detail.htmlReason* 词条），无结构化原因 → 固定占位文案，均附重试。源码内容由
 *   宿主经 #source 作用域插槽渲染（markdown 槽参 = fence 包裹后的源码，走宿主的高亮
 *   通道）；插槽未提供（宿主无渲染能力）时「源码」切换同样隐藏。
 */
import { computed, onMounted, onUnmounted, ref, useSlots, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { ChevronDown, ChevronUp, ExternalLink, FileCode2, Loader2, Maximize2, RefreshCw } from '@lucide/vue'
import { Button } from '../../primitives/button'
import HtmlPreviewFullscreenDialog from './HtmlPreviewFullscreenDialog.vue'
import { useChatViewDeps } from './chat-view-deps'
import { basenameOf, buildLocalFileUrl, formatSize, isAbsolutePath, resolvePosixPath } from './html-preview-path'

const { t } = useI18n()
const deps = useChatViewDeps()
const slots = useSlots()

const props = defineProps<{
  /** fence 内容（路径字符串，切片层原样承载——trim/合法性判定在本组件） */
  path: string
  /** 所属 session（相对路径解析兜底基准） */
  sessionId?: string | null
  /** 相对资源解析基准目录（绝对路径；props 覆盖优先，缺省走 deps.sessionCwdOf） */
  resourceBaseDir?: string
}>()

/** 预检三原因的降级原因码（servable=false 时由 deps.probeArtifact 给） */
type ProbeDegradeReason = 'not_found' | 'is_dir' | 'out_of_whitelist'

/**
 * 预检态：
 * - pending：请求在途（中性加载态，无墙钟超时）
 * - skipped：未 provide 预检能力 / 通道不可用 → 跳过预检、不显示大小、iframe 直接挂载
 * - servable：可服务（size 有则显示）
 * - degrade：三原因之一（降级占位）
 */
type ProbeState =
  | { kind: 'pending' }
  | { kind: 'skipped' }
  | { kind: 'servable'; size?: number }
  | { kind: 'degrade'; reason: ProbeDegradeReason }

/** 视图模式：preview=iframe 渲染（默认）/ source=shiki 源码高亮（需 deps.readArtifact） */
type InlineViewMode = 'preview' | 'source'

const probeState = ref<ProbeState>({ kind: 'pending' })
const viewMode = ref<InlineViewMode>('preview')
/** 收起/展开高度切换（480 ⇄ 720，模板 Tailwind 类 h-[480px] / h-[720px]；超限由 iframe 内部滚动承载） */
const expanded = ref(false)
/** 全屏预览 Dialog（开侧单实例：打开瞬间内联 iframe 卸载；关侧 Dialog 退出过渡窗内两 iframe
 *  短暂共存——为 150ms 重叠引入时间逻辑得不偿失，按现状接受） */
const fullscreenOpen = ref(false)
/** 「在浏览器打开」在途锁（防重复点击，无墙钟超时；失败由 openErrorReason 承载） */
const opening = ref(false)
/** 「在浏览器打开」失败原因（null = 无错误；下一次点击或路径变更时清空，不做时间自动消失）。
 *  存结构化 reason 而非已翻译文案：locale 热切换时文案跟随，与 sourceErrorText 同范式。 */
const openErrorReason = ref<string | null>(null)
/** 懒挂载：进视口后恒 true（已挂载不卸载） */
const inView = ref(false)
/** 刷新在途：重检期间保持 iframe 挂载（避免闪空），servable 后 ?r=n 递增重导航 */
const refreshing = ref(false)
/** iframe 重导航计数（?r=<n>，仅触发重导航；缓存新鲜性由 no-store 构造保证） */
const revision = ref(1)

// ── 路径解析（与卡片时代同矩阵延续，纯函数镜像见 html-preview-path.ts）──

const trimmedPath = computed(() => props.path.trim())
/** 非法判定：trim 后为空或含换行 → 「路径非法」（跨行内容不可能是单条路径） */
const pathIsInvalid = computed(() => trimmedPath.value === '' || trimmedPath.value.includes('\n'))
/** 解析后绝对路径；null = 无法解析（非法 / 基准与 session 语境皆缺） */
const resolvedPath = computed<string | null>(() => {
  const p = trimmedPath.value
  if (pathIsInvalid.value) return null
  if (isAbsolutePath(p)) return p
  const base = props.resourceBaseDir ?? deps.sessionCwdOf?.(props.sessionId ?? '')
  if (!base) return null
  return resolvePosixPath(base, p)
})
/** 非非法、但相对路径无任何基准可依 → 「无法解析路径」（不静默猜基准） */
const pathUnresolved = computed(() => !pathIsInvalid.value && resolvedPath.value === null)

/** 降级原因（非法 / 无法解析 / 预检三原因）；null = 非降级态 */
const degradeReason = computed<string | null>(() => {
  if (pathIsInvalid.value) return 'invalid_path'
  if (pathUnresolved.value) return 'unresolved_path'
  if (probeState.value.kind === 'degrade') return probeState.value.reason
  return null
})

/** 文件状态原因 → i18n key（降级占位与浏览器打开共用；字面全路径便于反向引用检查） */
const FILE_REASON_LABEL_KEYS: Readonly<Record<string, string>> = {
  not_found: 'panel.htmlPreview.notFound',
  is_dir: 'panel.htmlPreview.isDir',
  out_of_whitelist: 'panel.htmlPreview.outOfWhitelist',
}

/** 降级原因 → i18n key（文件状态三原因 + 路径两原因） */
const DEGRADE_LABEL_KEYS: Readonly<Record<string, string>> = {
  ...FILE_REASON_LABEL_KEYS,
  invalid_path: 'panel.htmlPreview.invalidPath',
  unresolved_path: 'panel.htmlPreview.unresolvedPath',
}

const displayName = computed(() => basenameOf(trimmedPath.value) || trimmedPath.value || '—')
const degradeText = computed(() => {
  const reason = degradeReason.value
  if (!reason) return ''
  return t(DEGRADE_LABEL_KEYS[reason] ?? 'panel.htmlPreview.unresolvedPath')
})

const sizeText = computed(() => {
  if (probeState.value.kind === 'pending') return t('panel.htmlPreview.checking')
  if (probeState.value.kind !== 'servable' || probeState.value.size === undefined) return ''
  return formatSize(probeState.value.size)
})

// ── iframe src（local-file 编码 + ?r=n 重导航；与原抽屉渲染态同规格，镜像实现）──

/**
 * 源码态可用性：deps.readArtifact 已 provide、路径可解析、宿主提供了 #source 插槽
 * （三者缺一 →「源码」按钮整组隐藏——无渲染通道就不暴露切换入口）。
 */
const sourceAvailable = computed(
  () =>
    typeof deps.readArtifact === 'function' &&
    resolvedPath.value !== null &&
    typeof slots.source === 'function',
)

/**
 * iframe 挂载条件：路径可解析、非降级、已进视口、预览态、预检通过（servable/skipped）。
 * 刷新在途（refreshing）保持已挂载 iframe 不卸载——重检完成按结果切换。
 */
const iframeMounted = computed(() => {
  if (resolvedPath.value === null || degradeReason.value !== null) return false
  if (!inView.value || viewMode.value !== 'preview') return false
  if (refreshing.value) return true
  return probeState.value.kind === 'servable' || probeState.value.kind === 'skipped'
})

const iframeSrc = computed<string | undefined>(() => {
  const path = resolvedPath.value
  if (path === null || !iframeMounted.value) return undefined
  return buildLocalFileUrl(path, revision.value)
})

// ── 在浏览器打开（deps.openArtifactInBrowser 可选注入）──

/** 打开能力可用性：deps 提供且路径可解析（降级态不暴露打开入口——文件不存在/非法） */
const openInBrowserAvailable = computed(
  () => typeof deps.openArtifactInBrowser === 'function' && resolvedPath.value !== null,
)

/** 打开失败原因 → i18n key（文件状态三原因 + 打开域两原因） */
const OPEN_ERROR_LABEL_KEYS: Readonly<Record<string, string>> = {
  ...FILE_REASON_LABEL_KEYS,
  unsupported_type: 'panel.htmlPreview.openUnsupportedType',
  open_failed: 'panel.htmlPreview.openFailed',
}

/** 打开失败文案（reason 现译——locale 切换跟随；未映射 reason → 固定文案） */
const openErrorText = computed<string | null>(() => {
  const reason = openErrorReason.value
  if (reason === null) return null
  const key = OPEN_ERROR_LABEL_KEYS[reason]
  return t(key ?? 'panel.htmlPreview.openFailed')
})

/** 在系统默认浏览器打开：失败按结构化原因显具体文案（出声不静默），成功清空旧错误 */
async function openInBrowser(): Promise<void> {
  const path = resolvedPath.value
  const open = deps.openArtifactInBrowser
  if (path === null || !open || opening.value) return
  opening.value = true
  openErrorReason.value = null
  try {
    await open(path)
  } catch (e) {
    console.warn('[HtmlPreviewInline] openArtifactInBrowser failed:', e)
    // 迟到回包：目标路径已变（流式 fence 改写 / 切 session），不得把旧文件错误写到新文件上
    if (path !== resolvedPath.value) return
    openErrorReason.value = readReasonOf(e) ?? 'open_failed'
  } finally {
    opening.value = false
  }
}

/** 路径变更 → 旧错误不再对应新文件；降级（文件没了/非法）→ 关闭全屏 Dialog 并清错 */
watch(resolvedPath, () => { openErrorReason.value = null })
watch(degradeReason, (reason) => {
  if (reason === null) return
  fullscreenOpen.value = false
  openErrorReason.value = null
})

// ── 预检（probe）──

let probeSeq = 0

/**
 * 预检：路径解析结果变化时重跑。序号检查防旧请求覆盖（路径改写/组件复用场景）。
 * 未 provide / 通道异常 → skipped（跳过预检，不显示大小）——设计 D3「未 provide 跳过预检」，
 * 通道异常同款处置：不把预览固定在降级（预检只是挂载前准入提示，真实服务判定在协议 handler）。
 */
async function runProbe(path: string | null): Promise<void> {
  const seq = ++probeSeq
  if (path === null) {
    probeState.value = { kind: 'skipped' }
    return
  }
  const probe = deps.probeArtifact
  if (!probe) {
    probeState.value = { kind: 'skipped' }
    return
  }
  probeState.value = { kind: 'pending' }
  try {
    const r = await probe(path)
    if (seq !== probeSeq) return
    probeState.value = r.servable
      ? { kind: 'servable', size: r.size }
      : { kind: 'degrade', reason: r.reason ?? 'not_found' }
  } catch (e) {
    if (seq !== probeSeq) return
    // 出声不静默（渲染失败可诊断），失败不阻塞：退回中性态直接挂载
    console.warn('[HtmlPreviewInline] probeArtifact failed, skipping precheck:', e)
    probeState.value = { kind: 'skipped' }
  }
}

watch(resolvedPath, (p) => { void runProbe(p) }, { immediate: true })

/**
 * 刷新（设计 §6.3 / S8⑤）：重走预检 + servable 后 ?r=n 递增重导航（no-store 构造保证
 * 新鲜性）。重检 not_found → 降级占位（「刷新见新版」与「文件已删」同一入口收敛）。
 */
async function refresh(): Promise<void> {
  const path = resolvedPath.value
  if (path === null || refreshing.value) return
  refreshing.value = true
  try {
    await runProbe(path)
  } finally {
    refreshing.value = false
  }
  if (probeState.value.kind === 'servable' || probeState.value.kind === 'skipped') {
    revision.value += 1
    // 刷新成功 = 文件重新可服务：清掉上一次「在浏览器打开」失败的旧错误行
    openErrorReason.value = null
  }
}

// ── 源码态（deps.readArtifact → MarkdownRenderer fence 高亮通道）──

/** error 态附带的读取失败原因（deps 契约：readArtifact reject 的 Error 携带 err.reason，
 *  ∈ not_found / is_dir / out_of_whitelist / read_failed；非契约 reject → undefined） */
type SourceState = { kind: 'idle' | 'loading' | 'content' | 'error'; content: string; reason?: string }
const sourceState = ref<SourceState>({ kind: 'idle', content: '' })

/** 源码态读取失败原因 → i18n key（DEGRADE_LABEL_KEYS 同款字面全路径映射，防 locale 反向
 *  检查死键误判；复用既有词条不新增 key——not_found / is_dir 用 panel.detail.htmlReason*，
 *  out_of_whitelist 沿用预览白名单提示词条；read_failed 等无专用词条 → fallback 固定文案） */
const SOURCE_ERROR_LABEL_KEYS: Readonly<Record<string, string>> = {
  not_found: 'panel.detail.htmlReasonNotFound',
  is_dir: 'panel.detail.htmlReasonIsDir',
  out_of_whitelist: 'panel.htmlPreview.outOfWhitelist',
}

/** 错误占位文案：已知原因显具体原因，未映射原因（read_failed / mock reject）→ 固定文案 */
const sourceErrorText = computed(() => {
  if (sourceState.value.kind !== 'error') return ''
  const key = sourceState.value.reason !== undefined ? SOURCE_ERROR_LABEL_KEYS[sourceState.value.reason] : undefined
  return t(key ?? 'panel.htmlPreview.sourceLoadFailed')
})

/** deps 契约错误的结构化 reason 提取（unknown 运行时窄化，禁断言直取；源码态与浏览器打开共用） */
function readReasonOf(e: unknown): string | undefined {
  if (e !== null && typeof e === 'object' && 'reason' in e) {
    const r = (e as { reason: unknown }).reason
    if (typeof r === 'string') return r
  }
  return undefined
}

/** 源码态内容加载；失败显错误占位（携带结构化原因）+ 重试（出声不静默） */
async function loadSource(): Promise<void> {
  const path = resolvedPath.value
  const read = deps.readArtifact
  if (path === null || !read) return
  sourceState.value = { kind: 'loading', content: '' }
  try {
    const r = await read(path)
    sourceState.value = { kind: 'content', content: r.content }
  } catch (e) {
    console.warn('[HtmlPreviewInline] readArtifact failed:', e)
    sourceState.value = { kind: 'error', content: '', reason: readReasonOf(e) }
  }
}

function showSource(): void {
  if (viewMode.value === 'source') return
  viewMode.value = 'source'
  void loadSource()
}

function showPreview(): void {
  viewMode.value = 'preview'
}

/**
 * 源码态渲染输入：源码包进 fence 走 shiki 高亮（MarkdownRenderer 的 fence 通道，
 * deps.renderMarkdownIncremental 注入形态原样复用）。开栅长度 = 源码内行首最长反引号
 * 连跑数 +1（markdown-it 结束栅栏须 ≥ 开栅长度）——源码含 ``` 代码块示例时不会提前结束，
 * 构造性排除源码内容被当 markdown 解析（含 html-preview fence → 嵌套容器递归）。
 */
/** markdown-it 栅栏最小开栅长度（小于 3 不构成 fence） */
const MIN_FENCE_MARKER_RUN = 3

const sourceMarkdown = computed(() => {
  if (sourceState.value.kind !== 'content') return ''
  const source = sourceState.value.content
  let maxRun = 0
  for (const line of source.split('\n')) {
    const m = /^(`+)/.exec(line)
    if (m && m[1].length > maxRun) maxRun = m[1].length
  }
  const marker = '`'.repeat(Math.max(MIN_FENCE_MARKER_RUN, maxRun + 1))
  return `${marker}html\n${source}\n${marker}`
})

// ── 懒挂载（IntersectionObserver threshold 0.1）──

const rootRef = ref<HTMLElement | null>(null)
let observer: IntersectionObserver | null = null

onMounted(() => {
  const el = rootRef.value
  // 无 IntersectionObserver 的环境（部分测试/宿主）→ 立即挂载（懒挂载是性能优化非正确性依赖）
  if (!el || typeof IntersectionObserver === 'undefined') {
    inView.value = true
    return
  }
  observer = new IntersectionObserver(
    (entries) => {
      if (entries.some((e) => e.isIntersecting)) {
        inView.value = true
        observer?.disconnect()
        observer = null
      }
    },
    { threshold: 0.1 },
  )
  observer.observe(el)
})

onUnmounted(() => {
  observer?.disconnect()
  observer = null
})
</script>
