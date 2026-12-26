<!-- split-justified: html-preview 内联容器（路径解析 / 预检 / 源码态 / 全屏与浏览器打开的单容器状态机；全屏 Dialog 已拆 HtmlPreviewFullscreenDialog，余量为主容器编排本体） -->
<!--
  HtmlPreviewInline —— html-preview fence 的内联预览容器（chat-html-support §6.3 D3；
  remote-host-parity E12/F11/F14/F16 形态变更：预检态退役、数据面切票据通道端点）。

  形态：fence info 首词为 `html-preview`、内容为被预览 HTML 文件路径（绝对路径直用——
  含 `~` 家目录形态；相对路径按 resourceBaseDir ?? sessionCwdOf(sessionId) 矩阵解析，与
  MarkdownRenderer ④路同一传值矩阵）。消息流内原位渲染：头部条（文件名 + 「源码 | 预览」
  切换默认预览 + 刷新 + 收起/展开）+ sandbox iframe 本体；路径无法解析时容器退化为降级
  占位；URL 解析失败时容器显式错误态（可读原因 + 重试），不静默挂载空 iframe。

  数据面（remote-host-parity F11/F14，本地+远程统一）：iframe src 经 deps.artifactUrlOf
  取得——桌面 = WS readBinary 拉产物 → 客户端会话树 html-cache 缓存 → main loopback
  端点带票据 URL；移动 = artifact.ticket + 同源 runtime 端点 URL。`local-file://` 与
  白名单预检（deps.probeArtifact / localFile:servable）已退役，准入语义统一 = 票据 +
  会话树归属。端点 403/404/413 在 iframe 内由端点可读错误文档呈现；容器侧失败态只承载
  URL 解析失败（解析不可用 / 会话外路径 / 拉取链路失败）。

  高度策略（实施降级，设计 §6.3 高度自适应条款「协作脚本不可假设」）：iframe 高度固定
  480px（超限 iframe 内部滚动），「展开」切 720px——不做内容高度自适应。

  安全不变量：容器 DOM 由本 Vue 模板产出，样式走 Tailwind 工具类与既有设计 token，
  **不经过** v-html / DOMPurify / 信任槽；iframe sandbox 权限项 = `allow-scripts` 单权限
  （opaque origin，不给 allow-same-origin / allow-top-navigation / allow-popups /
  allow-forms；F16 沙箱纪律）。永不把 `"null"` 放入 postMessage origin 白名单（本容器
  不使用 postMessage——产物与宿主无协作通道）。

  刷新（F11/HP2）：revision 递增重走 artifactUrlOf（重拉产物覆盖缓存 → 同票据新 URL
  ?r=n 重导航）；断连时重拉失败保留已挂载 iframe（缓存回看），恢复后刷新取新内容。
-->
<template>
  <div
    ref="rootRef"
    class="md-html-preview overflow-hidden rounded-card border border-border bg-surface"
    data-testid="html-preview-inline"
  >
    <!-- 降级占位：路径非法 / 无法解析——文件名 + 原因两行（原因行错误色标记），无 iframe 无操作 -->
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
      <!-- 头部条：文件名 +「源码 | 预览」切换（默认预览）+ 刷新 + 收起/展开 -->
      <div class="flex items-center gap-2 border-b border-border bg-surface-2 px-3 py-1.5">
        <FileCode2 class="size-3.5 shrink-0 text-info" />
        <span
          class="min-w-0 flex-1 truncate font-mono text-[length:var(--text-xs)] text-neutral-fg"
          data-testid="html-preview-name"
        >{{ displayName }}</span>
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
          <!-- 评审台打开（手动兜底入口：路径落 artifacts 树内即显示；不碰状态机） -->
          <Button
            v-if="benchAvailable"
            variant="ghost"
            size="sm"
            class="h-5 rounded-sm px-1.5 text-[length:var(--text-2xs)]"
            :title="t('panel.artifact.openBench')"
            data-testid="html-preview-open-bench"
            @click="openBench"
          >{{ t('panel.artifact.openBench') }}</Button>
          <!-- 刷新：仅 iframe 已挂载态（revision 递增重走解析，断连失败保留缓存回看） -->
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

      <!-- 预览态：解析中加载占位 / 解析失败显式错误态 / sandbox iframe（懒挂载：进视口才设 src） -->
      <div v-if="viewMode === 'preview'">
        <!-- 解析失败：可读原因 + 重试（E12：显式失败态，不静默白框） -->
        <div
          v-if="loadState.kind === 'error'"
          class="flex flex-col items-center gap-1.5 px-3 py-6 text-center"
          data-testid="html-preview-load-error"
        >
          <span class="text-[length:var(--text-2xs)] text-danger">{{ loadErrorText }}</span>
          <Button
            variant="ghost"
            size="sm"
            class="h-6 rounded-sm px-2 text-[length:var(--text-2xs)]"
            data-testid="html-preview-load-retry"
            @click="retryResolve"
          >{{ t('common.retry') }}</Button>
        </div>
        <!-- 解析中 / 未进视口：中性加载占位（无墙钟超时——解析链失败即落错误态）。
             高度预留 = iframe 终态（480/720px，随 expanded 联动）：占位若用紧凑行高，
             iframe 挂载瞬间的 68→480px 高度跳变会经虚拟列表测量修正（RO → spacer 重写
             → 视口位移）放大成对话流滚动闪烁；占位即终态高度让列表首次实测就到位，
             iframe 挂载时零高度变化。 -->
        <div
          v-else-if="!iframeMounted"
          class="flex items-center justify-center gap-2 px-3"
          :class="expanded ? 'h-[720px]' : 'h-[480px]'"
          data-testid="html-preview-loading"
        >
          <Loader2 class="size-3.5 animate-spin text-neutral-dim opacity-60" />
          <span class="text-[length:var(--text-2xs)] text-neutral-dim opacity-60">{{ t('panel.htmlPreview.loading') }}</span>
        </div>
        <!-- bg-white = 内容语义色例外（同 QR 码白底条款）：iframe 是用户 HTML 的浏览器式画布，
             白底对齐浏览器默认行为，预览不失真；非 UI 主题色，不随主题切换 -->
        <iframe
          v-else-if="!fullscreenOpen && !overlaySameArtifactOpen"
          data-testid="html-preview-frame"
          class="block w-full border-0 bg-white"
          :class="expanded ? 'h-[720px]' : 'h-[480px]'"
          sandbox="allow-scripts"
          :src="iframeSrc"
          title="html-preview"
        />
        <!-- 全屏 / 评审台同产物期间占位：内联 iframe 已卸载（单 iframe 实例执行脚本），但保留同一高度——否则消息流
             高度在浮层后塌成 0、关闭瞬间列表跳一次 -->
        <div
          v-else
          data-testid="html-preview-frame-spacer"
          class="block w-full"
          :class="expanded ? 'h-[720px]' : 'h-[480px]'"
        />
      </div>

      <!-- 源码态：iframe 卸载，内容经 deps.readArtifact（票据通道）读取后交宿主提供的
           #source 插槽渲染（MarkdownRenderer 的 shiki fence 高亮通道由宿主注入，本容器
           不反向依赖宿主组件——无组件间静态循环依赖；宿主不提供插槽时「源码」切换整组
           隐藏）。fence 包裹后源码不再是 markdown 语法区，构造性排除「源码内 html-preview
           fence → 嵌套容器」递归。 -->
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
        @refresh="refresh"
      />
    </template>
  </div>
</template>

<script setup lang="ts">
/**
 * HtmlPreviewInline（chat-html-support §6.3 D3；remote-host-parity E12 简化：仅预览与
 * 源码两态 + 显式失败态，预检态退役）。
 * - 路径解析矩阵：绝对路径直用（含 `~` 家目录形态）；相对路径按 resourceBaseDir ??
 *   sessionCwdOf(sessionId) 解析（与 MarkdownRenderer ④路同标准的纯函数镜像，
 *   ui→renderer 依赖禁令不可直接 import）；两者皆缺 → 降级态「无法解析路径」。
 * - 非法判定：fence 内容 trim 后为空或含换行 → 降级态「路径非法」。
 * - URL 解析经 deps.artifactUrlOf（可选）：未 provide → 显式不可预览错误态（unavailable，
 *   不静默挂载空 iframe）；解析失败按 reject Error 携带的结构化 reason 显具体文案 + 重试；
 *   刷新失败保留已挂载 iframe（断连回看，HP2）。
 * - 懒挂载：IntersectionObserver（threshold 0.1）进视口才设 src；已挂载不卸载（离视口
 *   保留，避免来回滚动反复重执行脚本）；卸载时断开 observer。
 * - 源码态经 deps.readArtifact（可选）：未 provide →「源码」按钮隐藏；读取失败 → 按
 *   reject Error 携带的结构化 reason 显具体原因文案，无结构化原因 → 固定占位文案，均附
 *   重试。源码内容由宿主经 #source 作用域插槽渲染（markdown 槽参 = fence 包裹后的源码，
 *   走宿主的高亮通道）；插槽未提供（宿主无渲染能力）时「源码」切换同样隐藏。
 */
import { computed, onMounted, onUnmounted, ref, useSlots, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { ChevronDown, ChevronUp, FileCode2, Loader2, Maximize2, RefreshCw } from '@lucide/vue'
import { getOverlayControlState, getWorkspaceState } from '@taiji/core/domain/overlay'
import { Button } from '../../primitives/button'
import HtmlPreviewFullscreenDialog from './HtmlPreviewFullscreenDialog.vue'
import { useChatViewDeps } from './chat-view-deps'
import { artifactsRelPathOf } from '@taiji/shared'
import { openArtifactBenchFromPath } from '../artifact/ports'
import { basenameOf, isAbsolutePath, resolvePosixPath } from './html-preview-path'

const { t } = useI18n()
const deps = useChatViewDeps()
const slots = useSlots()

const props = defineProps<{
  /** fence 内容（路径字符串，切片层原样承载——trim/合法性判定在本组件） */
  path: string
  /** 所属 session（相对路径解析兜底基准 + artifactUrlOf/readArtifact 的会话归属入参） */
  sessionId?: string | null
  /** 相对资源解析基准目录（绝对路径；props 覆盖优先，缺省走 deps.sessionCwdOf） */
  resourceBaseDir?: string
}>()

const emit = defineEmits<{
  'open-artifact': [payload: { sessionId: string; path: string }]
}>()

const benchAvailable = computed(() => {
  const sid = props.sessionId ?? ''
  const abs = resolvedPath.value
  return sid !== '' && abs !== null && artifactsRelPathOf(abs, sid) !== null
})

function openBench(): void {
  const sid = props.sessionId ?? ''
  const abs = resolvedPath.value
  if (sid === '' || abs === null) return
  emit('open-artifact', { sessionId: sid, path: abs })
  openArtifactBenchFromPath(sid, abs)
}

/** 视图模式：preview=iframe 渲染（默认）/ source=shiki 源码高亮（需 deps.readArtifact） */
type InlineViewMode = 'preview' | 'source'

/**
 * URL 解析态（E12：预检态退役后的容器生命周期）：
 * - idle：deps.artifactUrlOf 未 provide（无数据面，落 unavailable 错误态）
 * - loading：解析在途（中性加载态，无墙钟超时）
 * - ready：已取得可加载 URL（iframe 挂载）
 * - error：解析失败（结构化 reason + 重试）
 */
type LoadState =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'ready'; url: string }
  | { kind: 'error'; reason?: string }

const viewMode = ref<InlineViewMode>('preview')
const loadState = ref<LoadState>({ kind: 'idle' })
/** 收起/展开高度切换（480 ⇄ 720，模板 Tailwind 类 h-[480px] / h-[720px]；超限由 iframe 内部滚动承载） */
const expanded = ref(false)
/** 全屏预览 Dialog（开侧单实例：打开瞬间内联 iframe 卸载；关侧 Dialog 退出过渡窗内两 iframe
 *  短暂共存——为 150ms 重叠引入时间逻辑得不偿失，按现状接受） */
const fullscreenOpen = ref(false)
/** 懒挂载：进视口后恒 true（已挂载不卸载） */
const inView = ref(false)
/** 刷新在途：重解析期间保持 iframe 挂载（避免闪空），成功后新 URL 重导航 */
const refreshing = ref(false)
/** iframe 重导航计数（?r=<n>，由 artifactUrlOf 拼进 URL；仅触发重导航） */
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

/** 降级原因（非法 / 无法解析）；null = 非降级态 */
const degradeReason = computed<string | null>(() => {
  if (pathIsInvalid.value) return 'invalid_path'
  if (pathUnresolved.value) return 'unresolved_path'
  return null
})

/** 降级原因 → i18n key（字面全路径：locale 反向检查要求每个叶子 key 在源码里有字面引用，
 *  动态拼接 `panel.htmlPreview.degrade.${reason}` 会被判为死键） */
const DEGRADE_LABEL_KEYS: Readonly<Record<string, string>> = {
  invalid_path: 'panel.htmlPreview.invalidPath',
  unresolved_path: 'panel.htmlPreview.unresolvedPath',
}

const displayName = computed(() => basenameOf(trimmedPath.value) || trimmedPath.value || '—')

// C4（artifact 基建性能优化第二批）：评审台浮层正在显示本会话同产物路径时卸载内联 iframe
// （每个 sandbox iframe = 独立 OOPIF 进程 + 合成层，双开是纯放大；全屏 Dialog 单实例卸载
// 同先例）。判定镜像 deriveArtifactOverlaySnapshot 的双源读法：overlay 开合态 + workspace
// 显示面（l1/artifactKey）——浮层开着但当前 tab 不是 artifact（l1 切走）时不卸载；workspace
// 壳切到 artifact tab 时照常卸载。artifactId 形态 = `${sessionId}/${rel}`（openArtifactTab
// 同一拼接式）。关浮层 / 切走 tab 后 computed 翻 false，iframe 以同 src 重挂载（恢复语义与
// 全屏 Dialog 关闭一致）。
const overlaySameArtifactOpen = computed(() => {
  const cur = getOverlayControlState().isOpen ? getOverlayControlState().current : null
  if (cur === null || (cur.kind !== 'artifact' && cur.kind !== 'workspace')) return false
  const sid = props.sessionId ?? ''
  // 显示面 = workspace l1 + artifactKey（content.kind==='artifact' 时二者与 payload 同点写入
  // ——openArtifactOverlay 先 openArtifactTab 再 openOverlay，顺序契约保证已就位）
  const ws = getWorkspaceState()
  if (ws.l1 !== 'artifact') return false
  const key = ws.artifactKey
  if (key === null || key.sessionId !== sid || resolvedPath.value === null) return false
  const rel = artifactsRelPathOf(resolvedPath.value, sid)
  return rel !== null && key.artifactId === `${sid}/${rel}`
})
const degradeText = computed(() => {
  const reason = degradeReason.value
  if (!reason) return ''
  return t(DEGRADE_LABEL_KEYS[reason] ?? 'panel.htmlPreview.unresolvedPath')
})

// ── URL 解析（deps.artifactUrlOf：readBinary → cache-put → loopback-url 单点编排）──

/** 解析失败原因 → i18n key（字面全路径映射；未映射原因 → 固定失败文案兜底） */
const LOAD_ERROR_LABEL_KEYS: Readonly<Record<string, string>> = {
  not_found: 'panel.htmlPreview.notFound',
  is_dir: 'panel.htmlPreview.isDir',
  out_of_scope: 'panel.htmlPreview.outOfScope',
  no_session: 'panel.htmlPreview.noSession',
  too_large: 'panel.htmlPreview.tooLarge',
  permission_denied: 'panel.htmlPreview.permissionDenied',
  is_unsupported: 'panel.htmlPreview.unsupportedFile',
  invalid_session: 'panel.htmlPreview.noSession',
  invalid_path: 'panel.htmlPreview.outOfScope',
  write_failed: 'panel.htmlPreview.loadFailed',
  unavailable: 'panel.htmlPreview.loadFailed',
  read_failed: 'panel.htmlPreview.loadFailed',
  forbidden: 'panel.htmlPreview.loadFailed',
  network: 'panel.htmlPreview.loadFailed',
}

const loadErrorText = computed(() => {
  if (loadState.value.kind !== 'error') return ''
  const key = loadState.value.reason !== undefined ? LOAD_ERROR_LABEL_KEYS[loadState.value.reason] : undefined
  return t(key ?? 'panel.htmlPreview.loadFailed')
})

/** deps 契约错误的结构化 reason 提取（unknown 运行时窄化，禁断言直取） */
function readReasonOf(e: unknown): string | undefined {
  if (e !== null && typeof e === 'object' && 'reason' in e) {
    const r = (e as { reason: unknown }).reason
    if (typeof r === 'string') return r
  }
  return undefined
}

let resolveSeq = 0

/**
 * URL 解析：路径解析结果变化时重跑。序号检查防旧请求覆盖（路径改写/组件复用场景）。
 * opts.keepOnFail（刷新路径）：失败保留已挂载 iframe（缓存回看 HP2），只出声不落错误态。
 */
async function resolvePreview(path: string | null, opts?: { keepOnFail?: boolean }): Promise<void> {
  const seq = ++resolveSeq
  const urlOf = deps.artifactUrlOf
  if (path === null || urlOf === undefined) {
    // 无数据面（未 provide）→ 显式不可预览错误态（E12：不让容器静默挂载空 iframe）
    loadState.value = { kind: 'error', reason: 'unavailable' }
    return
  }
  if (props.sessionId === undefined || props.sessionId === null || props.sessionId === '') {
    // 无会话语境：归属通道不可用（rel 推导与票据都锚定 sessionId）
    loadState.value = { kind: 'error', reason: 'no_session' }
    return
  }
  // keepOnFail（刷新路径）在置 loading 前定格旧 URL：失败时恢复 ready 旧 URL（缓存回看
  // HP2），iframe 不卸载；非刷新路径置 loading（中性加载态）。
  const previousUrl = loadState.value.kind === 'ready' ? loadState.value.url : undefined
  const keepReadyOnFail = opts?.keepOnFail === true && previousUrl !== undefined
  loadState.value = { kind: 'loading' }
  try {
    const url = await urlOf(props.sessionId, path, revision.value)
    if (seq !== resolveSeq) return
    loadState.value = { kind: 'ready', url }
  } catch (e) {
    if (seq !== resolveSeq) return
    if (keepReadyOnFail && previousUrl !== undefined) {
      // 刷新失败恢复旧 URL（缓存回看，iframe 不卸载）；出声不静默（渲染失败可诊断）
      loadState.value = { kind: 'ready', url: previousUrl }
      console.warn('[HtmlPreviewInline] refresh resolve failed, keeping cached iframe:', e)
      return
    }
    console.warn('[HtmlPreviewInline] artifactUrlOf failed:', e)
    loadState.value = { kind: 'error', reason: readReasonOf(e) }
  }
}

watch(
  () => [resolvedPath.value, props.sessionId] as const,
  ([p]) => { void resolvePreview(p) },
  { immediate: true },
)

/** 错误态重试：同一路径重走解析（事件驱动，无轮询） */
function retryResolve(): void {
  void resolvePreview(resolvedPath.value)
}

/**
 * 刷新（F11/HP2）：revision 递增 → 重走解析（重拉产物覆盖缓存 → 同票据新 URL ?r=n 重
 * 导航）。失败保留已挂载 iframe（断连回看），恢复后再次刷新取新内容。
 */
async function refresh(): Promise<void> {
  const path = resolvedPath.value
  if (path === null || refreshing.value) return
  refreshing.value = true
  try {
    revision.value += 1
    await resolvePreview(path, { keepOnFail: true })
  } finally {
    refreshing.value = false
  }
}

// ── 源码态（deps.readArtifact 票据通道 → MarkdownRenderer fence 高亮通道）──

/** error 态附带的读取失败原因（deps 契约：readArtifact reject 的 Error 携带 err.reason） */
type SourceState = { kind: 'idle' | 'loading' | 'content' | 'error'; content: string; reason?: string }
const sourceState = ref<SourceState>({ kind: 'idle', content: '' })

/** 源码态读取失败原因 → i18n key（DEGRADE_LABEL_KEYS 同款字面全路径映射，防 locale 反向
 *  检查死键误判；复用既有词条不新增 key——not_found / is_dir 用 panel.detail.htmlReason*，
 *  out_of_scope 沿用产物边界提示词条；read_failed 等无专用词条 → fallback 固定文案） */
const SOURCE_ERROR_LABEL_KEYS: Readonly<Record<string, string>> = {
  not_found: 'panel.detail.htmlReasonNotFound',
  is_dir: 'panel.detail.htmlReasonIsDir',
  out_of_scope: 'panel.htmlPreview.outOfScope',
}

/** 错误占位文案：已知原因显具体原因，未映射原因（read_failed / mock reject）→ 固定文案 */
const sourceErrorText = computed(() => {
  if (sourceState.value.kind !== 'error') return ''
  const key = sourceState.value.reason !== undefined ? SOURCE_ERROR_LABEL_KEYS[sourceState.value.reason] : undefined
  return t(key ?? 'panel.htmlPreview.sourceLoadFailed')
})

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
 * iframe 挂载条件：路径可解析、非降级、已进视口、预览态、URL 已就绪。
 * 刷新在途（refreshing）保持已挂载 iframe 不卸载——解析完成按结果切换。
 */
const iframeMounted = computed(() => {
  if (resolvedPath.value === null || degradeReason.value !== null) return false
  if (!inView.value || viewMode.value !== 'preview') return false
  return loadState.value.kind === 'ready'
})

const iframeSrc = computed<string | undefined>(() => {
  if (!iframeMounted.value || loadState.value.kind !== 'ready') return undefined
  return loadState.value.url
})


/** 源码态内容加载；失败显错误占位（携带结构化原因）+ 重试（出声不静默） */
async function loadSource(): Promise<void> {
  const path = resolvedPath.value
  const read = deps.readArtifact
  if (path === null || !read) return
  sourceState.value = { kind: 'loading', content: '' }
  try {
    const r = await read(props.sessionId ?? '', path)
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
