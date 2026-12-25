<!--
  ConversationPane —— 对话视图统一容器（overlay-drawer 方案 C G9：合并 overlay AgentPane 与
  drawer SubagentTab 的壳差异；差异走 props/slots，数据源由调用方注入）。

  结构：可选 ItabStrip（density md/sm；per-item close testid/title 经回调透传）→ meta 槽 →
  默认槽（meta 条 / 提示条 / 错误态 / MessageStream 等，调用方组装）→ 可选 composer 带
  （COMPOSER_BAND_CLASS 单源壳 + data-fs-scope="chat"）或 statusBand 槽（只读状态行）。

  状态边界（ADR-0049）：本组件零 per-session/per-run 态——tab 集/激活/开合全部由调用方
  经 props 注入、选择/关闭经 emit 上抛（overlay 读 core agentByRun，drawer 走
  useSubagentDrawerTabs）；组件内不得持 per-session 态，若必须下沉用 useSessionScopedState。
-->
<template>
  <div class="flex h-full min-h-0 min-w-0 flex-col overflow-hidden" :data-testid="rootTestId ?? 'conversation-pane'">
    <ItabStrip
      v-if="showStrip"
      :items="tabs ?? []"
      :active-key="activeTab"
      :density="density"
      :tablist-label="tablistLabel ?? ''"
      :strip-test-id="stripTestId"
      :list-test-id="listTestId"
      :item-test-id="itemTestId"
      :close-test-id="closeTestId"
      :close-title="closeTitle"
      :item-attrs="itemAttrs"
      @select="(key) => emit('select', key)"
      @close="(key) => emit('close', key)"
    >
      <template #default="{ item, index }">
        <slot name="strip-item" :item="item" :index="index" />
      </template>
      <template v-if="$slots['strip-right']" #right>
        <slot name="strip-right" />
      </template>
    </ItabStrip>
    <slot name="meta" />
    <slot />
    <!-- composer 带（调用方经 composer 槽注入 Composer；band 壳与主面板同源单类） -->
    <div
      v-if="$slots.composer"
      :class="COMPOSER_BAND_CLASS"
      data-fs-scope="chat"
      :data-testid="composerBandTestId ?? 'conversation-composer-band'"
    >
      <slot name="composer" />
    </div>
    <slot v-else-if="$slots.statusBand" name="statusBand" />
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import ItabStrip from './ItabStrip.vue'
import { COMPOSER_BAND_CLASS } from '../composer-band'

interface PaneTab {
  key: string
  title?: string
  closable?: boolean
  /** 展示扩展字段（状态点 tone 等）——透传给 strip-item 槽 */
  [extra: string]: unknown
}

/** 逐项值：字符串（全体同值）或回调（登记锚点逐项唯一） */
type PerItemValue = string | ((item: PaneTab, index: number) => string)

const props = withDefaults(
  defineProps<{
    /** 二级 tab 集（注入源归调用方：overlay core agentByRun / drawer useSubagentDrawerTabs） */
    tabs?: PaneTab[] | null
    activeTab?: string | null
    tablistLabel?: string
    /** ItabStrip 密度档：md（44/30）/ sm（36/26，AgentPane 实例 tab） */
    density?: 'md' | 'sm'
    /** 空 tab 集时是否仍渲染条（drawer SubagentTab 恒渲染裁决 2026-10-17；缺省不渲染） */
    stripWhenEmpty?: boolean
    stripTestId?: string
    listTestId?: string
    itemTestId?: string
    closeTestId?: PerItemValue
    closeTitle?: PerItemValue
    itemAttrs?: (item: PaneTab, index: number) => Record<string, string | undefined>
    /** 根元素 testid 覆盖（消费方登记锚点经此透传，如 drawer-subagent-tab） */
    rootTestId?: string
    /** composer 带 testid 覆盖（消费方登记锚点经此透传，如 drawer-subagent-composer-band） */
    composerBandTestId?: string
  }>(),
  {
    tabs: null,
    activeTab: null,
    tablistLabel: undefined,
    density: 'md',
    stripWhenEmpty: false,
    stripTestId: undefined,
    listTestId: undefined,
    itemTestId: undefined,
    closeTestId: undefined,
    closeTitle: undefined,
    itemAttrs: undefined,
    rootTestId: undefined,
    composerBandTestId: undefined,
  },
)

const emit = defineEmits<{
  select: [key: string]
  close: [key: string]
}>()

/** 条渲染谓词：恒渲染档（stripWhenEmpty）恒渲染；否则空集不渲染（AgentPane 空态零条）。 */
const showStrip = computed(() => (props.stripWhenEmpty ? true : (props.tabs?.length ?? 0) > 0))
</script>
