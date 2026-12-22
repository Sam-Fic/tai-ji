<!--
  FilesPanel —— 统一「文件」一级 tab 内容面板（drawer-restyle F2/F14/F15/F16/E4/E11/E12）。

  二级 tab 统一载体 ItabStrip 承载两类条目：
  - 文件条目（fileTreeStore.detailTabs 多页签，复用 useDetailPane 加载链；可切/关，关激活邻项）；
  - doc 条目（单活跃文档页签：selectedCommandName 非空时存在；再次打开另一命令文档替换内容；
    关闭清理 transient commandName）。

  预览头 / 内容由 DetailPane（文件）与 CommandDocPanel（命令文档）承接——两者均无外层 card，
  head 直接做在二级 tab 条下容器。空态（无任何条目）由 DetailPane 的 detail-empty 渲染。
-->
<template>
  <div class="flex h-full min-h-0 flex-col" data-testid="detail-pane">
    <ItabStrip
      v-if="items.length > 0"
      :items="items"
      :active-key="activeKey"
      :tablist-label="t('panel.sideDrawer.tabFiles')"
      strip-test-id="detail-tab-strip"
      item-test-id="detail-tab"
      close-test-id="detail-tab-close"
      :close-title="t('panel.sideDrawer.close')"
      :item-attrs="filesItemAttrs"
      @select="onSelect"
      @close="onClose"
    >
      <template #default="{ item }">
        <span class="max-w-32 truncate" :title="isDocKey(item.key) ? docTitle : item.title">{{ itemLabel(item.key) }}</span>
      </template>
    </ItabStrip>

    <DetailPane
      v-if="activeEntry === 'file'"
      :session-id="sessionId"
      :state="state"
      :active-path="activePath"
      :session-cwd="sessionCwd"
      :toggle-view="toggleView"
      :save-scroll="saveScroll"
    />
    <CommandDocPanel v-if="hasDocEntry" v-show="activeEntry === 'doc'" :session-id="sessionId" />
  </div>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { detailFilePath, selectedCommandName } from '@taiji/core/domain/drawer'
import { useDetailPane } from '@/composables/features/file-tree/useDetailPane'
import AsyncErrorFallback from '@/components/ui/AsyncErrorFallback.vue'
import { createLazyChunkRetry } from '@/components/ui/lazy-chunk-retry'
import CommandDocPanel from '@/components/panel/CommandDocPanel.vue'
import ItabStrip from './shared/ItabStrip.vue'

/** type 别名（含隐式索引签名）——ItabStrip 扩展字段条目契约（ItabStripItem 同构） */
type FilesTabItem = {
  key: string
  title?: string
  closable?: boolean
}

/**
 * doc 条目在二级 tab 条内的保留 key：NUL 不是合法文件路径字符，真实文件路径不可能与之碰撞
 * （旧值 '@@drawer-doc' 可被合法文件名命中，doc 分支会误吞同名文件页签）。
 */
const DOC_TAB_KEY = '\u0000doc'

/** 二级 tab key 是否指向 doc 保留条目 */
function isDocKey(key: string): boolean {
  return key === DOC_TAB_KEY
}

const props = defineProps<{
  /** drawer 所属 panel 的 session（向 CommandDocPanel/DetailPane 透传） */
  sessionId: string | null
}>()

const { t } = useI18n()

// 初始条目判定需在 useDetailPane 消费 detailFilePath 之前捕获（首次挂载由 openDrawerTab 写入）
const initialDetailFilePath = detailFilePath.value

// DetailPane 懒加载（D-8 §3.3 边界判据：重依赖 DiffView 等专属依赖，首次激活才拉 chunk）。
// 错误兜底（§3.5）：装载失败直接进错误态（createLazyChunkRetry 薄层；自动重试已删）。
const detailRetryState = createLazyChunkRetry(() => import('@/components/panel/DetailPane.vue'))
const DetailPane = defineAsyncComponent({
  loader: detailRetryState.loader,
  loadingComponent: AsyncErrorFallback,
  errorComponent: AsyncErrorFallback,
  delay: 200,
  onError: detailRetryState.onError,
})

const { tabs, activePath, state, activateTab, closeTab, toggleView, saveScroll, sessionCwd, setupLiveInvalidation } =
  useDetailPane(computed(() => props.sessionId))

// 失效重读订阅（realtime-file-refresh E9）：file:changed 帧命中打开 tab → 1 跑 + 1 排重读；
// 必须在 setup 同步调用（useSessionEvents 依赖组件实例生命周期）。
setupLiveInvalidation()

/** 是否存在 doc 条目（selectedCommandName 瞬态参数非空） */
const hasDocEntry = computed(() => selectedCommandName.value !== null && selectedCommandName.value !== '')
const docTitle = computed(() => selectedCommandName.value ?? '')

/** 当前激活条目类别：doc 条目（斜杠 chip 打开的文档）或文件条目 */
const activeEntry = ref<'file' | 'doc'>(
  initialDetailFilePath !== null ? 'file' : hasDocEntry.value ? 'doc' : 'file',
)

// 详情链接（Git 行/变更集卡/消息链接）落 detailFilePath → 文件条目（sync：先于 useDetailPane 消费清空）
watch(
  detailFilePath,
  (path) => {
    if (path) activeEntry.value = 'file'
  },
  { flush: 'sync' },
)

// 打开/切换命令文档（斜杠 chip）→ 激活 doc 条目；清空命令（关闭 doc）→ 回落文件条目
watch(selectedCommandName, (name) => {
  if (name) activeEntry.value = 'doc'
  else if (activeEntry.value === 'doc') activeEntry.value = 'file'
})

// 外部打开/激活文件（文件树点击、Git 行、链接）→ 文件条目
watch(activePath, (path) => {
  if (path) activeEntry.value = 'file'
})

// 文件条目全关且仍有 doc 条目 → 激活 doc 条目
watch(tabs, (list) => {
  if (list.length === 0 && activeEntry.value === 'file' && hasDocEntry.value) activeEntry.value = 'doc'
})

/** 二级 tab 条目（文件多页签 + 单活跃 doc 条目） */
const items = computed<FilesTabItem[]>(() => {
  const fileItems: FilesTabItem[] = tabs.value.map((tab) => ({ key: tab.path, title: tab.path, closable: true }))
  if (hasDocEntry.value) fileItems.push({ key: DOC_TAB_KEY, title: docTitle.value, closable: true })
  return fileItems
})

/** 当前激活 key（doc 条目优先按 activeEntry；文件条目按 detail 分区 activePath） */
const activeKey = computed<string | null>(() => {
  if (activeEntry.value === 'doc' && hasDocEntry.value) return DOC_TAB_KEY
  return activePath.value
})

/** tab 显示名（文件 basename / doc 命令名） */
function tabName(path: string): string {
  const parts = path.split('/')
  return parts[parts.length - 1] ?? path
}

function itemLabel(key: string): string {
  return isDocKey(key) ? docTitle.value : tabName(key)
}

/** 二级 tab 统一载体条目 attrs（保留 detail-tab / data-path / data-active 语义） */
function filesItemAttrs(item: FilesTabItem): Record<string, string | undefined> {
  if (isDocKey(item.key)) {
    return {
      'data-testid': 'doc-tab',
      'data-path': DOC_TAB_KEY,
      'data-active': activeEntry.value === 'doc' ? 'true' : 'false',
    }
  }
  return {
    'data-path': item.key,
    'data-active': activeEntry.value === 'file' && item.key === activePath.value ? 'true' : 'false',
  }
}

function onSelect(key: string): void {
  if (isDocKey(key)) {
    activeEntry.value = 'doc'
    return
  }
  activeEntry.value = 'file'
  activateTab(key)
}

function onClose(key: string): void {
  if (isDocKey(key)) {
    selectedCommandName.value = null
    if (activeEntry.value === 'doc') activeEntry.value = 'file'
    return
  }
  closeTab(key)
  if (tabs.value.length === 0 && hasDocEntry.value) activeEntry.value = 'doc'
}
</script>
