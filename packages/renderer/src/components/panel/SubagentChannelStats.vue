<!--
  SubagentChannelStats —— drawer subagent 通道的身份/耗时/诊断展示（G9/F20/F21）。

  两种形态消费同一份派生（useSubagentChannel）：
  - bar（Composer 右簇统计行）：身份（agent · engine）+ 耗时并入统计行（不新增费用/用量行），
    密度聚合态收为单图标入口（Popover 展示同一份数据）；
  - readonly（SubagentTab 只读行）：agent · engine · 只读 · 子代理为后台任务，无输入区，
    同列诊断（停因词 / 轮收条失败分类 / 被接管）。
-->
<template>
  <div
    v-if="variant === 'readonly'"
    class="flex shrink-0 flex-wrap items-center gap-x-1.5 px-3.5 pb-2 text-[length:var(--text-3xs)] text-neutral-mid"
    data-testid="drawer-subagent-readonly"
  >
    <span data-testid="drawer-subagent-readonly-text">{{ channel.agent.value }} · {{ channel.engine.value }} · {{ t('panel.sideDrawer.subagentReadonly') }}</span>
    <SubagentChannelDiagnostics :session-id="sessionId" />
  </div>
  <template v-else>
    <Popover v-if="aggregated" v-model:open="open">
      <PopoverTrigger as-child>
        <Button
          variant="ghost"
          data-testid="subagent-composer-stats-aggregate"
          class="size-[30px] rounded-sm p-0 text-neutral-dim transition-colors hover:text-neutral-fg"
          :title="identityLine"
        >
          <Bot class="size-[16px] shrink-0" :stroke-width="1.6" />
        </Button>
      </PopoverTrigger>
      <PopoverContent side="top" align="end" :side-offset="10" class="min-w-[190px] rounded-lg p-1">
        <div class="flex flex-col gap-1 px-2 py-1.5 text-[length:var(--text-2xs)] text-neutral-mid" data-testid="subagent-composer-stats-panel">
          <span class="font-mono" data-testid="subagent-composer-identity">{{ identityLine }}</span>
          <span v-if="channel.elapsed.value" class="font-mono" data-testid="subagent-composer-elapsed">{{ channel.elapsed.value }}</span>
          <SubagentChannelDiagnostics :session-id="sessionId" />
        </div>
      </PopoverContent>
    </Popover>
    <div
      v-else
      class="flex min-w-0 shrink-0 items-center gap-2 font-mono text-[length:var(--text-3xs)] text-neutral-dim"
      data-testid="subagent-composer-stats"
    >
      <span class="max-w-[160px] truncate" data-testid="subagent-composer-identity">{{ identityLine }}</span>
      <span v-if="channel.elapsed.value" class="shrink-0" data-testid="subagent-composer-elapsed">{{ channel.elapsed.value }}</span>
      <SubagentChannelDiagnostics :session-id="sessionId" />
    </div>
  </template>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Bot } from '@lucide/vue'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { useSubagentChannel } from '@/composables/panel/useSubagentChannel'
import SubagentChannelDiagnostics from './SubagentChannelDiagnostics.vue'

const props = withDefaults(
  defineProps<{
    sessionId: string | null
    variant?: 'bar' | 'readonly'
    aggregated?: boolean
  }>(),
  { variant: 'bar', aggregated: false },
)

const { t } = useI18n()
const channel = useSubagentChannel(computed(() => props.sessionId))
const open = ref(false)
// 身份切换时聚合弹层开合随身份重置（实例级瞬态不跨子代理泄漏）
watch(() => props.sessionId, () => { open.value = false })
const identityLine = computed(() => `${channel.agent.value} · ${channel.engine.value}`)
</script>
