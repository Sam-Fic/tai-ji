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

    换模型档位三分支（C-9 单源，E20 ②收敛；fix-r2B N3 跨 map 重算）：选中新模型时按原
    thinkingLevel 分派——① 缺省（undefined）→ 保持缺省（patch 不带 thinkingLevel，写侧
    展开语义 = 保留旧值，派发期跟随新模型最高档）；② 显式档且新模型支持 → carried 的是
    UI key 语义，按**新模型** map 重算 runtime value 写入（跨 map 换模型不漂移：sonnet
    minimal→"low" 换 inkling 后重算为 "minimal"，而非保留旧 "low" 显示成「低」）；
    ③ 显式档且新模型不支持 → 钳制写入新模型最高档（runtime value 随 patch 上抛）。
    「支持」判定：原 runtime value 经旧模型 thinkingLevelMap 严格反查回 UI key（反查不到
    = 跨体系不可映射），key ∈ normalizeSupportedLevels(新模型 supportedLevels)。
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

    <!-- 模型按钮 + 行内模型选择（嵌套 Popover：侧出 right/start，避免盖住外层 popover 锚列）。
         写入在途与删除钮同一把单飞锁禁用（disabled 透传至 trigger 原生 button）：
         防在途写窗口内的行内选择发出第二个写被单飞锁静默丢弃。 -->
    <Popover v-model:open="modelOpen">
      <PopoverTriggerButton
        :open="modelOpen"
        variant="text"
        :disabled="disabled"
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
        :disabled="disabled"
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
  isThinkingLevel,
  normalizeSupportedLevels,
  resolveThinkingValue,
  type ThinkingLevel,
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

/**
 * runtime value → UI 档位 key 严格反查（map value 命中或值本身是合法枚举 key；两处都不中
 * = undefined，换模型判定归「不支持」）。resolveThinkingKey 的严格版——它对反查失败回退
 * fallback（'high'），换模型判定需要「查不到就钳制」，不允许回退。
 */
function uiKeyOfRuntime(value: string, map?: Record<string, string | null>): ThinkingLevel | undefined {
  if (map) {
    for (const [key, val] of Object.entries(map)) {
      if (val === value && isThinkingLevel(key)) return key
    }
  }
  return isThinkingLevel(value) ? value : undefined
}

function onPickModel(payload: RowModelPickPayload): void {
  // 写入在途兜底：写窗口开启时弹层可能尚未随 disabled 关闭（禁用只拦新开合，不拦已开
  // 弹层的既有点选）——此处丢弃点选比放行进 persist 被单飞锁静默吞掉可观察（重选即可）。
  if (props.disabled) return
  const modelRef = payload.providerId ? `${payload.providerId}/${payload.id}` : payload.id
  const target = settingsStore.providers.value
    .find((p) => p.id === payload.providerId)
    ?.models.find((m) => m.id === payload.id)
  // 换模型档位三分支（C-9，本组件单源；写侧 { ...tier, ...patch } 展开语义承接「保持」）
  const previous = props.tier.thinkingLevel
  const oldKey = previous !== undefined ? uiKeyOfRuntime(previous, tierLevelMap.value) : undefined
  const patch: { model: string; thinkingLevel?: string } = { model: modelRef }
  if (
    previous !== undefined &&
    oldKey !== undefined &&
    normalizeSupportedLevels(target?.supportedLevels).includes(oldKey)
  ) {
    // ② 显式档且新模型支持：carried = UI key 语义，按新模型 map 重算 runtime value
    // 写入（跨 map 换模型不漂移，fix-r2B N3；新模型无 map 时重算结果 = key 自身）
    patch.thinkingLevel = resolveThinkingValue(oldKey, target?.thinkingLevelMap)
  } else if (previous !== undefined) {
    // ③ 钳制写入：新模型最高可用档经其 map 映射为 runtime value（E20 ②）
    patch.thinkingLevel = resolveThinkingValue(highestAvailableLevel(target?.supportedLevels), target?.thinkingLevelMap)
  }
  emit('update', patch)
  modelOpen.value = false
}

function onPickLevel(option: ThinkingLevelOption): void {
  if (props.disabled) return // 写入在途兜底：同 onPickModel，已开弹层的点选不放行进写
  emit('update', { thinkingLevel: resolveThinkingValue(option.level, tierLevelMap.value) })
  levelOpen.value = false
}
</script>
