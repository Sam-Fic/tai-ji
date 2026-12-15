<template>
  <!--
    展示组件 · 文件视图（#4，draft-five-states spec（demo）§B）。
    [W28/D-7.2] 树形递归渲染 → 扁平可见行（projectVisibleRows）+ virtua 虚拟滚动：
    - 树数据仍是 SSOT（fileTreeStore 4 facet 不变），本组件持有唯一「树→可见行」派生视图 computed
    - FileTreeRow 改纯行组件（收 VisibleRow），展开/选中交互在本层编排（useFileTree + useSideDrawer）
    - 头部（session label）与过滤框移到滚动区外固定——virtua Virtualizer 要求
      其 parentElement 即滚动容器且前方无内容（startMargin 动态高度脆弱），过滤器固定可见
      （旧版头部随树滚动，属 D-7.2 结构改动的刻意取舍）
    - 万级目录展开只挂载视口 ± 缓冲的行（探针 P-D7-1：5000 文件目录 DOM 行数 < 200）

    数据来源（W4 重写，替代旧「改动文件列表」）：
    - fileTreeStore.tree（per-session FileNode[]）+ expandedPaths（D-019 rehydrate）
    - gitOverlay 提供 M/A/D/U 角标（D-012 树/标注分离）
    - 编排走 useFileTree（loadTree/expandNode/collapseNode/selectFile/setFilter）
    - sessionId 由 Sidebar 注入（当前 active session），切 session 触发 loadTree
  -->
  <!-- 根容器即滚动内容节（demo .side-scroll padding 2px 6px 8px：pt-0.5 = 顶 2px、
       px-1.5 = 左右 6px、pb-[8px] = 底 8px；与 SegmentedTab mb-2 折算联动核算见 MF 登记） -->
  <div class="flex h-full min-h-0 flex-col px-1.5 pt-0.5 pb-[8px]" data-testid="file-view-root">
    <!-- fv-head（demo 形态）：session 标题（13px fw-mid fg）+ 分支行（mono 11px fg-2——
         信息文字不占 accent，workbench.css .fv-branch 语义），块底 hairline 分隔。
         内缩 = demo 阶梯（head 18px / tools 16px / 树行 14px）：根 px-1.5(6px) +
         head px-[12px] = 18px。D-020/D-004：忽略项开关移入下方 fv-tools 行（与过滤框同行，demo 同构）。 -->
    <div v-if="sessionLabel" class="mb-[8px] border-b border-hairline px-[12px] pb-[8px] pt-0.5">
      <div class="min-w-0 truncate text-[length:var(--text-sm)] [font-weight:var(--fw-mid)] text-neutral-fg">{{ sessionLabel }}</div>
      <div v-if="branch" class="mt-0.5 truncate font-mono text-[length:var(--text-2xs)] text-neutral-fg-2">{{ branch }}</div>
    </div>

    <!-- fv-tools（demo 形态）：过滤框行（原忽略项开关随全量显示裁决退役，2026-10-15）。内缩 = 根 6px + px-[10px] = 16px 阶梯档。 -->
    <div class="flex items-center gap-[6px] px-[10px] pb-[8px]">
      <!-- 过滤框（demo .fv-filter）：左 7px 12px 图标 + h-6 凹陷输入（bg-input/hairline 边）。
           容器即 input 高度，图标直接 top-1/2 居中。Input 原语默认 rounded-md(8px)/
           placeholder mid/border-input(0.07)，此处覆写为 demo 值（r-sm 6px / dim / hairline 0.05）。 -->
      <div class="relative min-w-0 flex-1">
        <Search class="pointer-events-none absolute left-[7px] top-1/2 size-[12px] -translate-y-1/2 text-neutral-dim" />
        <Input
          :model-value="filterDisplay"
          class="h-[24px] rounded-sm border-hairline pl-[24px] pr-[8px] text-[length:var(--text-xs)] placeholder:text-neutral-dim"
          :placeholder="t('sidebar.fileView.filterPlaceholder')"
          data-testid="file-filter-input"
          @focus="filterFocused = true"
          @blur="filterFocused = false"
          @update:model-value="onFilter"
        />
      </div>
    </div>

    <!-- 滚动区：仅承载树（加载/错误/空态）。virtua Virtualizer 必须是其 parentElement
         （ScrollAreaViewport）的直接子节点——滚动容器由 virtua 从 parentElement 探测，
         中间不能有包装 div（探针实证，MessageStream 同结构）。三态与树互为 v-if/v-else 链。 -->
    <ScrollArea ref="treeScrollArea" class="min-h-0 flex-1">
      <!-- 加载态（loadTree 在途） -->
      <div
        v-if="rootState.status === 'loading'"
        class="flex flex-col items-center justify-center gap-2 py-10 text-center"
        data-testid="file-loading"
      >
        <Loader2 class="size-4 animate-spin text-neutral-dim opacity-60" />
        <p class="text-[length:var(--text-xs)] text-neutral-dim opacity-60">{{ t('sidebar.fileView.loadingTree') }}</p>
      </div>

      <!-- 错误态（loadTree 失败，可重试） -->
      <div
        v-else-if="rootState.status === 'error'"
        class="flex flex-col items-center justify-center gap-2 py-10 text-center"
        data-testid="file-error"
      >
        <AlertCircle class="size-5 text-danger opacity-60" />
        <p class="text-[length:var(--text-xs)] text-neutral-mid">{{ t('sidebar.fileView.loadFailed', { reason: rootState.reason ?? 'unknown' }) }}</p>
        <Button variant="ghost" class="h-6 text-[length:var(--text-xs)] text-accent" data-testid="file-retry" @click="retry">{{ t('sidebar.fileView.retry') }}</Button>
      </div>

      <!-- 空态两分支（E7-c：派生视图为空）：
           hasFilter = demo .ftree-empty 权威形态（横排 space-between、
           padding 14px 10px、--text-xs dim 文案、无图标；demo 文件树空态附「清空过滤」
           一键恢复按钮 = fileFilter('')，映射到既有 setFilter 通道，见 onClearFilter）；
           空目录（cwd 无节点）= demo 无对应权威形态，保留 real 纵排图标+文案并在此登记差异。 -->
      <div
        v-else-if="visibleRows.length === 0 && hasFilter"
        class="flex items-center justify-between gap-2 px-[10px] py-[14px]"
        data-testid="file-empty"
      >
        <span class="text-[length:var(--text-xs)] text-neutral-dim">{{ t('sidebar.fileView.noMatch') }}</span>
        <Button
          variant="secondary"
          class="h-auto rounded-sm border-border-strong bg-surface-hover px-[10px] py-[3px] text-[length:var(--text-xs)] text-neutral-fg"
          data-testid="file-clear-filter"
          @click="onClearFilter"
        >
          {{ t('sidebar.fileView.clearFilter') }}
        </Button>
      </div>
      <div
        v-else-if="visibleRows.length === 0"
        class="flex flex-col items-center justify-center gap-2 py-10 text-center"
        data-testid="file-empty-dir"
      >
        <FolderOpen class="size-5 text-neutral-dim opacity-50" />
        <p class="text-[length:var(--text-xs)] text-neutral-dim opacity-55">{{ t('sidebar.fileView.noFile') }}</p>
      </div>

      <!-- 文件树：virtua 挂扁平行（可见行 = projectVisibleRows 派生视图）。2026-10-10 用户裁决
           （「长文件名不做横向滚动，用省略号+悬停展示」）落定 demo .fname 契约：行宽 = 100%
           容器宽，名称超宽省略号截断 + title 悬停展示全名（FileTreeRow .fname 承接）；
           原 max-content 整树横滚架构退役（旧互斥登记作废）。
           注意：<template #default> 内禁止放注释/文本节点——virtua 的 item key 提取要求 slot 返回
           恰好 1 个 vnode（P(): e.length===1 才取 e[0].key），注释节点会 fallback 索引 key。 -->
      <!-- role=tree（files spec（demo）§2 ftree 树语义容器）：经 attrs 透传落到 Virtualizer 根 div
           （virtua 未关 inheritAttrs），行级 role=treeitem 由 FileTreeRow 承载。 -->
      <Virtualizer
        v-else
        role="tree"
        :data="visibleRows"
        :item-size="ROW_HEIGHT_ESTIMATE"
        :item-props="() => ({ style: { width: '100%' } })"
        :key="props.sessionId"
        :scroll-ref="treeScrollerEl"
      >
        <template #default="{ item }">
          <FileTreeRow
            :key="visibleRowKey(item)"
            :row="item"
            :selected="item.type === 'file' && item.path === selectedPath"
            @toggle="onToggleRow"
            @select="onSelectRow"
          />
        </template>
      </Virtualizer>
    </ScrollArea>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, onMounted, onBeforeUnmount, toRef } from 'vue'
import { Virtualizer } from 'virtua/vue'
import { FolderOpen, Search, Loader2, AlertCircle } from '@lucide/vue'
import { useI18n } from 'vue-i18n'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Input } from '@/components/ui/input'
import { Button } from '@/components/ui/button'
import FileTreeRow from './FileTreeRow.vue'
import {
  useFileTreeStore,
  projectVisibleRows,
  visibleRowKey,
  type VisibleRow,
} from '@/stores/fileTree'
import { useFileTree } from '@/composables/features/file-tree/useFileTree'
import { registerVisibleFace } from '@/composables/features/file-tree/refresh-visible-faces'
import { useSideDrawer } from '@/composables/features/drawer/useSideDrawer'

const { t } = useI18n()

const props = defineProps<{
  /** 当前 active session id（Sidebar 注入，切 session 触发 loadTree） */
  sessionId: string
  sessionLabel?: string
  branch?: string
}>()

const store = useFileTreeStore()
/** 选中行高亮（per-session 选中态，W3 selectedPath 串线终局解——各会话各自的选择互不干扰） */
const selectedPath = computed(() => store.getSelectedPath(props.sessionId))
const { loadTree, setFilter, setupInvalidation, setupLiveInvalidation, expandNode, collapseNode, selectFile, refreshVisibleTree } =
  useFileTree()
const drawer = useSideDrawer()

/**
 * 实时失效（realtime-file-refresh E1 / E8）：订阅 runtime `file:changed` 帧（CwdWatcher 的 OS fs
 * 事件）→ 展开中目录立即重拉（展开态 / 滚动 / 选中不跳变）。useSessionEvents 随 props.sessionId
 * 自动重订、卸载退订；必须在 setup 同步调用。与下方 onMounted 的 ready 帧失效（AI turn 边界）
 * 两路信号在 useFileTree.applyInvalidation 汇合。
 */
setupLiveInvalidation(toRef(props, 'sessionId'))

// 补偿边沿可见面登记（realtime-file-refresh E17 / F8）：文件树只在 FileView 挂载（文件 tab 可见）
// 时登记为可见面；卸载即注销——隐藏 tab / 非聚焦 session 无注册项，补偿边沿不刷新它。
const unregisterTreeFace = registerVisibleFace({
  getSid: () => props.sessionId,
  refresh: (sid) => refreshVisibleTree(sid),
})
onBeforeUnmount(unregisterTreeFace)

// 滚动宿主（Virtualizer scroll-ref）：reka ScrollArea 内部 wrapper 使
// parentElement 探测不成立，从 ScrollArea expose 显式取 viewport 元素
//（expose 链两层解包：ScrollArea.viewportEl（自动解包的 ref）→ Viewport 实例.viewportElement）
const treeScrollerEl = ref<HTMLElement | undefined>(undefined)
const treeScrollArea = ref<{ viewportEl: { viewportElement: HTMLElement } | null } | null>(null)
onMounted(() => {
  treeScrollerEl.value = treeScrollArea.value?.viewportEl?.viewportElement ?? undefined
})

/** virtua item-size 初始估算（px）：树行已按 demo .frow 定高 24px（FileTreeRow h-[24px]），与实测一致 */
const ROW_HEIGHT_ESTIMATE = 24

/** 跨 store 失效 unwatch 句柄（onBeforeUnmount 清理，W6 #3.11） */
let unwatchInvalidation: (() => void) | null = null

/** 根节点加载态（path='' 的 NodeState） */
const rootState = computed(() => store.getNodeState(props.sessionId, ''))

/**
 * [W28/D-7.2] 唯一「树 → 可见行」派生视图 computed（E7-a：computed 缓存派生视图，依赖分桶后的
 * 细粒度 getter——展开/折叠/过滤/overlay 变化触发一次 O(可见行) 重新派生）。
 * [W28 审查 Fix-2] overlay 走 per-session getter（getGitOverlay，
 * 与 getExpanded 同款分桶）——只追踪本 sid 分桶 key，异 sid git.status 回写不触发重算
 * （split mode 多面板隔离；store 侧 setGitOverlay 已改 keyed set 支撑）。
 * 语义与旧递归渲染逐行等价（顶层过滤 + 展开 DFS + loading/error/empty 占位行）。
 */
const visibleRows = computed<VisibleRow[]>(() =>
  projectVisibleRows(
    (sid) => store.getTree(sid),
    (sid) => store.getExpanded(sid),
    (sid) => store.getGitOverlay(sid),
    store.filterText,
    props.sessionId,
    (sid, path) => store.getNodeState(sid, path),
  ),
)

const hasFilter = computed(() => store.filterText.trim().length > 0)

/**
 * [W15 审查] 输入框显示值与提交值解绑：
 * filterDisplay 是本地显示 ref（击键即时更新），store.filterText 是 200ms 防抖后的
 * 提交值（visibleRows 过滤重算的依赖源）。解绑消除窄窗口竞态——commit 的渲染 flush
 * 与新击键交错时，受控 prop（上一次提交值）不得把用户正在输入的显示拉回旧值。
 * Input 内部 useVModel(passive) 会让 prop 更新覆盖本地击键值，绑定 store.filterText
 * 直连时该竞态表现为输入框瞬回退（≤200ms 后下次 commit 自愈）。
 */
const filterDisplay = ref('')

/** 过滤框聚焦态：聚焦中 store.filterText 的变化不回写显示值（用户击键优先） */
const filterFocused = ref(false)

/**
 * store → 显示同步：仅非聚焦态（程序改 filterText 等场景）。聚焦中跳过——聚焦期间
 * store 的唯一写入源就是自己的防抖 commit（值与 filterDisplay 一致），跳过无损；
 * 若未来出现聚焦中的外部写入方，blur 后下一次 store 变化才会同步（已知取舍）。
 */
watch(
  () => store.filterText,
  (v) => {
    if (!filterFocused.value) filterDisplay.value = v
  },
  { immediate: true },
)

/** 过滤输入：本地显示即时更新 + 透传 useFileTree.setFilter 防抖提交（#4） */
function onFilter(value: string | number): void {
  filterDisplay.value = String(value)
  setFilter(String(value))
}

/**
 * 清空过滤（demo .ftree-empty 的「清空过滤」一键恢复）：
 * 复用 onFilter('') 通道（防抖提交一致）。[2026-10-15] showIgnored 部分随开关退役删除。
 */
function onClearFilter(): void {
  onFilter('')
}

/** 错误态重试：重 loadTree（useFileTree 内 loaded 复用，error 态会重发） */
function retry(): void {
  void loadTree(props.sessionId)
}

/**
 * [W28/D-7.2] 目录行 toggle（含 error 占位行点击——沿用旧递归语义：已展开 → 折叠）。
 * FileTreeRow 不再持有 useFileTree 依赖，交互统一归位本层（09 文档检查点）。
 */
function onToggleRow(row: VisibleRow): void {
  if (row.expanded) collapseNode(props.sessionId, row.path)
  else void expandNode(props.sessionId, row.path)
}

/**
 * 选中文件（#6 预览触发，code-architecture §4 功能3 时序：点文件→SideDrawer.openDetailPane）。
 * selectFile 设 store.selectedPaths[sessionId] 并同步注入 detail tab（W3 注入语义，
 * useDetailPane 拉起加载），drawer.open('detail') 打开抽屉切到 detail tab（DetailPane 渲染）。
 */
function onSelectRow(row: VisibleRow): void {
  selectFile(props.sessionId, row.path)
  drawer.open('detail')
}

/**
 * 切 session 触发 loadTree（首加载）。
 * useFileTree.loadTree 内部已缓存复用 + rehydrate 展开（D-019）。
 */
watch(
  () => props.sessionId,
  (sid, prev) => {
    if (!sid) return
    const cached = Boolean(store.getTree(sid))
    void loadTree(sid)
    // 挂载边沿（F8：文件 tab 重新显示 = 此前无可见消费者）：已有树缓存时补拉一次可见目录；
    // 未缓存由 loadTree 首拉（新鲜），不重复。切 session 且本视图仍挂载时由 E17 统一入口重拉，
    // 不在此重复触发。
    if (prev === undefined && cached) refreshVisibleTree(sid)
  },
  { immediate: true },
)

/**
 * [W6 #3.11] 跨 store 失效：setupInvalidation watch chat store fileChanges 变化 → invalidate。
 * onMounted 建立 watch，onBeforeUnmount 清理（setupInvalidation 返回 unwatch 函数）。
 */
onMounted(() => {
  unwatchInvalidation = setupInvalidation(toRef(props, 'sessionId'))
})

onBeforeUnmount(() => {
  unwatchInvalidation?.()
  unwatchInvalidation = null
})
</script>
