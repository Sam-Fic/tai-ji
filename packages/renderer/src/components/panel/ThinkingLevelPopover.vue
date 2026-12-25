<template>
  <!--
    思考等级 popover（draft-composer-states §2c）。
    触发器对齐 demo `.thinksel`（11px 字号 / r-xs 圆角 / --fw-mid 字重，「可操作 = 亮字」
    口径与模型触发器同款；经共享组件 PopoverTriggerButton 承载，仅字号差异经 class 覆盖）；
    浮层列表对齐 demo `.popover right w120` 行语言（.pop-item：
    min-h 28 / 5px 8px 内边距 / r-sm / fs-md / mid 字 hover 提 fg，无行首档位点——demo 行 =
    名称 + 选中勾两元素），选中态 = 行尾对勾显隐（demo R3：弹层行不进选中范式，
    无底/框/字色选中态声明）。
  -->
  <Popover v-model:open="canOpen">
    <PopoverTriggerButton
      :open="open"
      variant="text"
      class="text-[length:var(--text-2xs)]"
      :title="t('panel.thinkingLevel.title')"
    >
      <!-- U4：切换中（停止态切档要先 ensureActive 拉活）→ 转圈 + 禁止重复开合/点选 -->
      <template #leading>
        <LoaderCircle v-if="switching" class="size-[12px] shrink-0 animate-spin" />
        <Brain v-else class="size-[12px] shrink-0" />
      </template>
      <span>{{ currentLabel }}</span>
    </PopoverTriggerButton>
    <!-- 容器对齐 demo `.popover right w120`：右锚 / 锚距 10px / 最小宽 120px / r-lg / 4px 内边距 -->
    <PopoverContent
      side="top"
      align="end"
      :side-offset="10"
      class="min-w-[120px] rounded-lg p-1"
    >
      <!-- 列表体单源（E20 抽取形态）：head + 可用档行 + 选中对勾收在 ThinkingLevelList，
           主链路与档位行编辑器（ModelTierRow）共用同一列表，禁止另写一份 -->
      <ThinkingLevelList
        :level="level"
        :level-map="levelMap"
        :supported-levels="supportedLevels"
        @select="onSelect"
      />
    </PopoverContent>
  </Popover>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { LoaderCircle, Brain } from '@lucide/vue'
import { Popover, PopoverContent, PopoverTriggerButton } from '@/components/ui/popover'
import {
  currentThinkingLevelKey,
  getDisplayLabel,
  resolveThinkingValue,
  type ThinkingLevel,
  type ThinkingLevelOption,
} from './thinking-levels'
import ThinkingLevelList from './ThinkingLevelList.vue'
import { useSwitchingGatedPopoverOpen } from './popover-open-gate'

const emit = defineEmits<{
  /** 选中档位后，发给 runtime 的实际 level（经 thinkingLevelMap value 映射） */
  select: [level: string]
}>()

// 外部当前等级（Composer 从 live-state 状态层透传，是 runtime 返回的 value）。
// 需经 resolveThinkingKey 反向映射为 UI 档位 key 才能正确高亮。
// [HISTORICAL] reasoning 必须 withDefaults 显式置 undefined：Vue 对 Boolean prop 的 casting
// 会把「未传」变成 false（而非 undefined），误触发 non-reasoning 分支致只剩 off 档。
const props = withDefaults(
  defineProps<{
    level?: string
    /** 当前模型的思考档位映射（per-model thinkingLevelMap）。
     *  key = UI 可选档位（ThinkingLevel 枚举值，含 max），value = 发给 runtime 的实际 level——
     *  只做档位名→实际值映射，不承载可用性语义（可用集由 supportedLevels 决定，U6 切源）。
     *  切换模型后 Composer 传入新模型的 map。 */
    levelMap?: Record<string, string | null>
    /** 当前模型档位可用集（models[].supportedLevels，runtime 注册表 pi 同源计算下发，U6 切源）。
     *  undefined/空 = 下发链路未接通 → 归一默认五档（off..high）。 */
    supportedLevels?: string[]
    /**
     * U4「切换中」：true 时档位触发器显示转圈并**忽略开合与点选**（禁用重复点击）。
     * 读条件由调用方判 sessionId 等值后传入（本组件不感知 session）。
     */
    switching?: boolean
    // [HISTORICAL] `iconOnly` prop 已删（W3b）：图标态由 ModelThinkingAggregate（单图标聚合页）
    // 承担，本组件触发器恒为「Brain + 档位名 + chevron」文本形态
 }>(),
  {
    level: undefined,
    levelMap: undefined,
    supportedLevels: undefined,
    switching: false,
  },
)

const { t } = useI18n()
// U4：切换中禁止开合（门禁在 useSwitchingGatedPopoverOpen，与 ModelSelectPopover 共用）
const { open, canOpen } = useSwitchingGatedPopoverOpen(() => props.switching)
// prop level 是 runtime 返回的 value，反查 map 得到 UI 档位 key
const level = ref<ThinkingLevel>(
  currentThinkingLevelKey(props.level, props.levelMap, props.supportedLevels),
)
watch(() => props.level, (v) => {
  if (v) level.value = currentThinkingLevelKey(v, props.levelMap, props.supportedLevels)
})

/** 当前模型的可用档位选项已收进 ThinkingLevelList（本组件不再自持列表） */

const currentLabel = computed(
  () => props.level ? getDisplayLabel(level.value, props.levelMap, t) : t('panel.thinkingLevel.placeholder'),
)

function onSelect(opt: ThinkingLevelOption): void {
  level.value = opt.level
  // 发给 runtime 的是 map 映射后的 value（如 max 档发 xhigh），而非 UI 档位名
  emit('select', resolveThinkingValue(opt.level, props.levelMap))
  open.value = false
}
</script>
