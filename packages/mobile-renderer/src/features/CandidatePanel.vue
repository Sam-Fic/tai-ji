<script setup lang="ts">
// CandidatePanel —— 候选面板（G5，spec §9.2.5/§10.11）。
// --surface 底、10px 圆角、行高 ≥44px；命令/技能分组标题吸顶显示计数；长列表内部滚动。
// 键盘（↑↓/Enter/Esc）与点击同一选中路径（useCandidate.onKeydown/commit 单点）。
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import type { CandidateItem } from './candidate'

const props = defineProps<{
  /** 面板根 testid（显式 prop 而非 attrs 透传——同名透传会覆盖组件内写死值，观测通道断链） */
  panelTestid?: string
  items: CandidateItem[]
  highlighted: number
}>()

const emit = defineEmits<{ (e: 'pick', item: CandidateItem): void }>()

const { t } = useI18n()

const groups = computed(() => {
  const commands = props.items.filter((it) => it.kind === 'command')
  const skills = props.items.filter((it) => it.kind === 'skill')
  const sessions = props.items.filter((it) => it.kind === 'session')
  const subagents = props.items.filter((it) => it.kind === 'subagent')
  const out: Array<{ key: string; label: string; items: CandidateItem[] }> = []
  if (commands.length) out.push({ key: 'commands', label: t('mobile.candidate.groupCommands'), items: commands })
  if (skills.length) out.push({ key: 'skills', label: t('mobile.candidate.groupSkills'), items: skills })
  if (sessions.length) out.push({ key: 'sessions', label: t('mobile.candidate.groupSessions'), items: sessions })
  if (subagents.length) out.push({ key: 'subagents', label: t('mobile.candidate.groupSubagents'), items: subagents })
  return out
})
// 展平索引与高亮对齐（分组展示、全局 ↑↓ 序）
function indexOf(item: CandidateItem): number {
  return props.items.indexOf(item)
}
</script>

<template>
  <div class="max-h-40 overflow-y-auto rounded-[10px] border border-[var(--border)] bg-surface" :data-testid="props.panelTestid ?? 'mobile-candidate-panel'">
    <template v-for="group in groups" :key="group.key">
      <p class="sticky top-0 bg-surface px-3 py-1 text-xs font-semibold text-neutral-fg-3">
        {{ group.label }} · {{ group.items.length }}
      </p>
      <!-- taste:allow-native-button：候选行（data-testid 动态 + aria 高亮同步，Button 基座无 v-for 行形态） -->
      <button
        v-for="item in group.items"
        :key="item.kind + ':' + item.name"
        type="button"
        class="flex min-h-11 w-full items-center gap-2 px-3 text-left text-sm"
        :class="indexOf(item) === highlighted ? 'bg-bg-active' : ''"
        :data-testid="`mobile-candidate-${item.kind}-${item.name}`"
        @click="emit('pick', item)"
      >
        <span class="min-w-0 flex-1 truncate">
          <span v-if="item.kind === 'skill'" class="mr-1 text-xs text-neutral-fg-3">{{ t('mobile.candidate.skillMark') }}</span>
          <span class="text-neutral-fg">{{ item.name }}</span>
        </span>
        <span v-if="item.description" class="max-w-32 truncate text-xs text-neutral-fg-3">{{ item.description }}</span>
      </button>
    </template>
    <p v-if="items.length === 0" class="min-h-11 px-3 py-2 text-sm text-neutral-fg-3" data-testid="mobile-candidate-empty">
      {{ t('mobile.candidate.empty') }}
    </p>
  </div>
</template>
