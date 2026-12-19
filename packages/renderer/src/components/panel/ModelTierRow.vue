<template>
  <!--
    ModelTierRow —— 档位行编辑器（E19，model-tiers F9）：名 / 模型按钮 / 思考按钮 / 删除。
    composer 档位 popover 与设置页分区（E21 归 settings 枝）共用本行组件——一套行编辑器
    两处挂载 = 同一交互同一校验。行语言对齐基准 demo tierRowHTML（docs/model-tiers/
    baseline/model-tiers-demo.html）。

    行内选择（E20 D2 裁决）：模型侧直接嵌 ModelPickerPanel 纯列表体（自带搜索 + provider
    分组 + 选中勾 + 空态，与 composer 模型下拉同源同款）；思考侧嵌 ThinkingLevelList 纯
    列表体（从 ThinkingLevelPopover 抽出的单源列表，只列该模型 supportedLevels）。两者均为
    reka Popover 嵌套在外层档位 popover 内（嵌套开合风险 R9 已登记，B11 剧本首跑验证）。

    F15「模型不可用」（E23 派生展示）：tier.model 查 renderer 模型目录（settingsStore.models，
    enabled 过滤后全量）不中 → 名字位显「模型不可用」+ 配置值加注（demo .pick-btn.missing 同款）。
    纯派生展示不做保存期阻止（派发期报错归 B6）。

    换模型钳制（E20 ②）：选中新模型 → supportedLevelsOf 反查 ProviderInfo.models[]（U7：
    supportedLevels 不在 ModelInfo）→ highestAvailableLevel 取最高档 → resolveThinkingValue
    映射 runtime value 随 patch 一起上抛——表内档位与 UI 显示构造性一致。
  -->
  <div
    data-testid="model-tier-row"
    :data-tier-id="tier.id"
    class="flex items-center gap-[6px] rounded-sm px-1 py-[2px] hover:bg-surface-hover"
  >
    <!-- 档位名（demo .tier-name：mono 小字，超长截断 + title 全名） -->
    <span
      class="w-[64px] shrink-0 truncate font-mono text-[length:var(--text-2xs)] text-neutral-mid"
      :title="tier.id"
    >{{ tier.id }}</span>

    <!-- 模型按钮 + 行内模型选择（嵌套 Popover：侧出 right/start，避免盖住外层 popover 锚列） -->
    <Popover v-model:open="modelOpen">
      <PopoverTriggerButton
        :open="modelOpen"
        variant="text"
        class="min-w-0 flex-1 flex-col items-start gap-0 rounded-sm px-2 py-[2px] text-left"
        :data-testid="`tier-model-btn-${tier.id}`"
        :title="t('panel.modelTiers.pickModel')"
      >
        <!-- l1：目录命中 = 模型名；目录外 = 「模型不可用」（danger 色，E23） -->
        <span
          class="w-full truncate text-[length:var(--text-2xs)]"
          :class="modelDisplay.missing ? 'text-danger' : 'text-neutral-fg'"
        >{{ modelDisplay.name }}</span>
        <!-- l2：命中 = 复合串；目录外 = 配置值加注（demo .l2 同位） -->
        <span
          class="w-full truncate text-[length:var(--text-3xs)]"
          :class="modelDisplay.missing ? 'text-danger-soft' : 'text-neutral-dim'"
        >{{ modelDisplay.sub }}</span>
      </PopoverTriggerButton>
      <PopoverContent
        side="right"
        align="start"
        :side-offset="8"
        class="max-h-[320px] w-[260px] overflow-y-auto rounded-lg p-1"
      >
        <ModelPickerPanel
          :groups="pickerGroups"
          :model-value="tierBareModelId"
          :model-value-provider-id="tierProviderId"
          :default-model="defaultModel"
          :has-candidates="hasAnyModel"
          :identity-key="tier.id"
          :item-test-id-prefix="`tier-model-item-${tier.id}`"
          @update:model-value="onPickModel"
        />
      </PopoverContent>
    </Popover>

    <!-- 思考按钮 + 行内等级列表（嵌套 Popover；supportedLevels 决定可选集，U7 反查） -->
    <Popover v-model:open="levelOpen">
      <PopoverTriggerButton
        :open="levelOpen"
        variant="text"
        class="shrink-0 rounded-sm px-[6px] text-[length:var(--text-2xs)]"
        :data-testid="`tier-level-btn-${tier.id}`"
        :title="t('panel.modelTiers.pickLevel')"
      >
        {{ levelLabel }}
      </PopoverTriggerButton>
      <PopoverContent
        side="right"
        align="start"
        :side-offset="8"
        class="min-w-[130px] rounded-lg p-1"
      >
        <ThinkingLevelList
          :level="tierLevelKey"
          :level-map="tierLevelMap"
          :supported-levels="tierSupportedLevels"
          @select="onPickLevel"
        />
      </PopoverContent>
    </Popover>

    <!-- 删除（demo .del-btn 同位；图标用 lucide X） -->
    <Button
      variant="ghost"
      size="icon"
      class="size-[22px] shrink-0 rounded-sm text-neutral-dim hover:text-danger"
      :data-testid="`tier-del-${tier.id}`"
      :disabled="disabled"
      :title="t('panel.modelTiers.remove')"
      @click="emit('remove')"
    >
      <X class="size-[12px]" />
    </Button>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { X } from '@lucide/vue'
import { splitCompositeModelId, type ProviderId } from '@taiji/shared'
import type { ModelTier } from '@zhushanwen/extension-protocol/model-tiers'
import { getSettingsStore } from '@taiji/core'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTriggerButton } from '@/components/ui/popover'
import ModelPickerPanel from './ModelPickerPanel.vue'
import ThinkingLevelList from './ThinkingLevelList.vue'
import { useModelPickerData } from './model-picker-data'
import {
  currentThinkingLevelKey,
  getDisplayLabel,
  highestAvailableLevel,
  resolveThinkingValue,
  type ThinkingLevelOption,
} from './thinking-levels'
import { supportedLevelsOf } from '@/composables/features/new-task/supported-levels'

/** ModelPickerPanel 行事件载荷（该面板未导出别名，结构类型内联——ModelThinkingAggregate 同款） */
interface RowModelPickPayload {
  id: string
  providerId?: ProviderId
}

const props = defineProps<{
  /** 该行档位（表内条目；thinkingLevel 可选 = 默认最高档） */
  tier: ModelTier
  /** 写入在途（单飞锁：行操作禁用） */
  disabled?: boolean
}>()

const emit = defineEmits<{
  /** 删除该行 */
  remove: []
  /** 行编辑上抛（model = provider/modelId 复合串；thinkingLevel = 钳制/映射后的 runtime value） */
  update: [patch: { model?: string; thinkingLevel?: string }]
}>()

const { t } = useI18n()
const settingsStore = getSettingsStore()

const modelOpen = ref(false)
const levelOpen = ref(false)

// 行内模型选择数据源（useModelPickerData：settingsStore.models 常驻订阅 + enabled 过滤，
// 与 composer 模型下拉同源——禁止另建候选构建）
const { pickerGroups, hasAnyModel, defaultModel } = useModelPickerData()

/** tier.model 拆段（`provider/modelId`；写侧校验保证形态，缺段防御返回原文） */
const tierProviderId = computed(() => splitCompositeModelId(props.tier.model).providerId)
const tierBareModelId = computed(() => splitCompositeModelId(props.tier.model).modelId)

/** F15 目录反查：settingsStore.models 命中 = ModelInfo；不中 = 模型不可用（E23 派生展示） */
const tierModelInfo = computed(() =>
  settingsStore.models.value.find(
    (m) => m.providerId === tierProviderId.value && m.id === tierBareModelId.value,
  ),
)

const modelDisplay = computed(() => {
  if (tierModelInfo.value) {
    return { missing: false, name: tierModelInfo.value.name, sub: props.tier.model }
  }
  return {
    missing: true,
    name: t('panel.modelTiers.modelMissing'),
    sub: t('panel.modelTiers.modelMissingSub', { model: props.tier.model }),
  }
})

/** 思考侧数据（U7：levelMap / supportedLevels 都从 ProviderInfo.models[] 反查） */
const tierLevelMap = computed(() => tierModelInfo.value?.thinkingLevelMap)
const tierSupportedLevels = computed(() => supportedLevelsOf(props.tier.model, settingsStore.providers.value))

/** 行内思考选中态（UI key）：tier.thinkingLevel（runtime value）反查；缺省 = 默认最高档 key */
const tierLevelKey = computed(() =>
  currentThinkingLevelKey(props.tier.thinkingLevel, tierLevelMap.value, tierSupportedLevels.value),
)

/** 思考按钮 label：有自带档 = 显示名；缺省 = 「默认最高档」占位 */
const levelLabel = computed(() =>
  props.tier.thinkingLevel
    ? getDisplayLabel(tierLevelKey.value, tierLevelMap.value, t)
    : t('panel.modelTiers.levelDefault'),
)

function onPickModel(payload: RowModelPickPayload): void {
  const modelRef = payload.providerId ? `${payload.providerId}/${payload.id}` : payload.id
  const levels = supportedLevelsOf(modelRef, settingsStore.providers.value)
  // 换模型钳制（E20）：新模型最高可用档经 map 映射为 runtime value 写表
  const map = settingsStore.providers.value
    .find((p) => p.id === payload.providerId)
    ?.models.find((m) => m.id === payload.id)?.thinkingLevelMap
  const clamped = resolveThinkingValue(highestAvailableLevel(levels), map)
  emit('update', { model: modelRef, thinkingLevel: clamped })
  modelOpen.value = false
}

function onPickLevel(option: ThinkingLevelOption): void {
  emit('update', { thinkingLevel: resolveThinkingValue(option.level, tierLevelMap.value) })
  levelOpen.value = false
}
</script>
