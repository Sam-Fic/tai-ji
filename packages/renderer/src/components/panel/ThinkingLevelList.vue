<template>
  <!--
    ThinkingLevelList —— 思考等级**列表体**（model-tiers E20 D2 裁决①的抽取形态）。
    从 ThinkingLevelPopover 抽出的纯列表段（head + 可用档行 + 选中对勾），零 Popover 壳、
    零触发器——消费方自带壳（ThinkingLevelPopover 的主链路壳 / ModelTierRow 的行内嵌套壳），
    选项渲染与选中判定单源于此，禁止消费方另写一份列表（M2.4 两套下拉漂移防线）。

    行语言与 demo `.tp-item[data-level]` / 既有 ModelThinkingAggregate 列表逐字一致：
    min-h 28 / 5px 8px 内边距 / r-sm / fs-md / mid 字 hover 提 fg；选中态 = 行尾对勾显隐
    （demo R3：弹层行不进选中范式，无底/框/字色选中态）。

    emits.select 上抛**原始 UI 档位选项**（ThinkingLevelOption）——runtime value 映射
    （resolveThinkingValue）是消费方语义（主链路发 runtime、行内写表），列表体不自决。
  -->
  <div data-testid="thinking-level-list">
    <!-- head（demo .pop-head：mono 小写字距标，无底色无分隔边） -->
    <div
      class="px-2 pb-[4px] pt-[6px] font-mono text-[length:var(--text-3xs)] uppercase tracking-[0.08em] text-neutral-dim"
    >
      <span>{{ t('panel.thinkingLevel.title') }}</span>
    </div>
    <!-- 可用档位列表（由 supportedLevels 动态决定，只显示可用的；undefined/空 = 归一默认五档） -->
    <Button
      v-for="opt in availableOptions"
      :key="opt.level"
      variant="ghost"
      :data-testid="'thinking-level-row-' + opt.level"
      class="flex min-h-[28px] w-full items-center gap-2 rounded-sm px-2 py-[5px] font-normal text-[length:var(--text-xs)] text-neutral-mid hover:bg-surface-hover hover:text-neutral-fg"
      @click="emit('select', opt)"
    >
      <span class="flex-1 text-left">{{ getDisplayLabel(opt.level, props.levelMap, t) }}</span>
      <!-- 选中指示 = 行尾对勾显隐（demo R3：弹层行不进选中范式） -->
      <Check
        class="size-[13px] shrink-0 transition-opacity"
        :stroke-width="2.2"
        :class="level === opt.level ? 'opacity-100' : 'opacity-0'"
      />
    </Button>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { Check } from '@lucide/vue'
import { Button } from '@/components/ui/button'
import {
  availableThinkingLevelOptions,
  getDisplayLabel,
  type ThinkingLevelOption,
} from './thinking-levels'

const props = withDefaults(
  defineProps<{
    /** 当前选中档位（UI key 形态；消费方负责 runtime value → key 的反查） */
    level?: string
    /** 当前模型的思考档位映射（仅承载展示 label 映射，语义同 ThinkingLevelPopover 同名 prop） */
    levelMap?: Record<string, string | null>
    /** 可用档集（models[].supportedLevels；undefined/空 = 归一默认五档） */
    supportedLevels?: string[]
  }>(),
  {
    level: undefined,
    levelMap: undefined,
    supportedLevels: undefined,
  },
)

const emit = defineEmits<{
  /** 点选档位（原始 UI 选项；runtime value 映射由消费方按各自语义做） */
  select: [option: ThinkingLevelOption]
}>()

const { t } = useI18n()

const availableOptions = computed<ThinkingLevelOption[]>(() =>
  availableThinkingLevelOptions(props.supportedLevels),
)
</script>
