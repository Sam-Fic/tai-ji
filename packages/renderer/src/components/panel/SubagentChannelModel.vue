<!-- subagent 通道模型触发器（G9/F20 自头部迁入）：真实 ModelSelectPopover +
     PopoverTriggerButton + ModelPickerPanel（E18 复用单源，不造第二套弹层）。 -->
<template>
  <div :class="modelThinkingGroupClass" data-testid="subagent-composer-model-slot">
    <ModelSelectPopover
      v-if="channel.hasModelSwitch.value"
      :selected="channel.modelLabel.value ?? ''"
      :switching="channel.switching.value"
      :identity-key="channel.identity.value ?? undefined"
      @select="channel.onModelSelect"
    >
      <template #trigger>
        <PopoverTriggerButton
          :variant="aggregated ? 'icon' : 'text'"
          :show-chevron="!aggregated"
          :title="channel.modelTitle.value"
          data-testid="subagent-model-trigger"
        >
          <LoaderCircle v-if="channel.switching.value" class="size-[13px] shrink-0 animate-spin" />
          <Boxes v-else-if="aggregated" class="size-[16px] shrink-0" :stroke-width="1.6" />
          <template v-else>
            <span v-if="channel.modelLabel.value">{{ channel.modelLabel.value }}</span>
            <span
              v-if="channel.modelOverridden.value"
              class="shrink-0 rounded-sm border border-[color-mix(in_oklch,var(--accent)_40%,transparent)] px-1 text-[length:var(--text-3xs)] text-accent"
              data-testid="subagent-override-badge"
            >{{ t('panel.sideDrawer.subagentOverrideBadge') }}</span>
          </template>
        </PopoverTriggerButton>
      </template>
    </ModelSelectPopover>
    <span
      v-else-if="channel.modelMetaText.value"
      class="ml-auto shrink-0 truncate font-mono text-[length:var(--text-3xs)] text-neutral-dim"
    >{{ channel.modelMetaText.value }}</span>
    <span
      v-if="channel.modelSourceBadge.value"
      class="ml-1 shrink-0 rounded-sm border border-hairline px-1 font-mono text-[length:var(--text-3xs)] leading-4 text-neutral-dim"
      :title="channel.modelSourceTitle.value"
      data-testid="subagent-model-source-badge"
    >{{ channel.modelSourceBadge.value }}</span>
  </div>
</template>

<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { Boxes, LoaderCircle } from '@lucide/vue'
import { PopoverTriggerButton } from '@/components/ui/popover'
import ModelSelectPopover from './ModelSelectPopover.vue'
import type { SubagentChannelState } from '@/composables/panel/useSubagentChannel'

defineProps<{
  channel: SubagentChannelState
  modelThinkingGroupClass: string
  aggregated: boolean
}>()

const { t } = useI18n()
</script>
