<script setup lang="ts">
// TimingMenu —— 投递时机双档菜单（G6，spec §10.12）。
// 入口 = split 发送位右侧 caret；单选 steer/followUp；菜单项 44px 触控高度；
// 说明文案两行（steer：下一轮边界注入 / followUp：本轮停处延展）。
// 本地弹出（非 sheet-manager 槽）：caret 菜单是发送位附属控件，与全屏 Sheet 不同层。
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { ChevronDown, ChevronsDown, MoveDown } from '@lucide/vue'
import type { DeliveryTiming } from './delivery-timing'
import { queueEditAnchorOf } from '../shell/app-runtime'

const props = withDefaults(
  defineProps<{
    sessionId: string
    disabled?: boolean
    /** timing 意图与切换器由宿主下发（Composer 常驻实例持有分区——菜单 v-if 卸载不丢记忆） */
    timing: DeliveryTiming
    setTiming: (next: DeliveryTiming) => void
    /**
     * 紧凑档（mobile-redesign §4：浮层 dock-bottom 36px 发送位）：caret 36px + 菜单贴
     * 底偏移随缩；缺省 false = 收起态 44px 档不变。仅视觉档，选时语义零变化。
     */
    compact?: boolean
  }>(),
  { compact: false },
)

const { t } = useI18n()
const open = ref(false)
const rootEl = ref<HTMLElement | null>(null)

const timing = computed(() => props.timing)
const setTiming = props.setTiming
// 锚定期锁定（G7，spec §10.14）：直读锚定真源（app-runtime queueEditAnchorOf 单源）。
// 锚定存续期 caret 恒 disabled（关闭态也不可再开——S2-F17）；已开的窄窗内 pick 守卫兜底。
const anchorLocked = computed(() => queueEditAnchorOf(props.sessionId) !== null)

function pick(next: DeliveryTiming): void {
  if (anchorLocked.value) return
  setTiming(next)
  open.value = false
}

function onDocPointerDown(e: PointerEvent): void {
  if (open.value && rootEl.value && !rootEl.value.contains(e.target as Node)) open.value = false
}
function onKeydown(e: KeyboardEvent): void {
  if (!open.value) return
  if (e.key === 'Escape') {
    open.value = false
    e.stopPropagation()
  } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault()
    setTiming(timing.value === 'steer' ? 'followUp' : 'steer')
  }
}
onMounted(() => {
  document.addEventListener('pointerdown', onDocPointerDown, true)
  document.addEventListener('keydown', onKeydown, true)
})
onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', onDocPointerDown, true)
  document.removeEventListener('keydown', onKeydown, true)
})
</script>

<template>
  <div ref="rootEl" class="relative" data-testid="mobile-timing-root">
    <!-- Wave-C：caret 位于发送位容器右端（spec「主按钮…右侧 caret」），右端角随容器、左端方角；
         disabled（askLock/锚定）形态 = dim 图标（去旧 opacity-40 半透明——demo 非 accent 半透明口径） -->
    <!-- compact = 浮层 36px 发送位档（同容器圆角 10px 随组），缺省 44px 档 -->
    <!-- taste:allow-native-button 菜单宿主钮（aria-expanded/aria-haspopup 语义，Button 基座无此形态） -->
    <button
      type="button"
      :class="props.compact
        ? 'flex h-9 w-9 shrink-0 items-center justify-center rounded-r-[10px] rounded-l-none text-neutral-fg-2 disabled:text-[var(--neutral-dim)]'
        : 'flex size-11 shrink-0 items-center justify-center rounded-r-lg rounded-l-none text-neutral-fg-2 disabled:text-[var(--neutral-dim)]'"
      :disabled="disabled || anchorLocked"
      data-testid="mobile-timing-caret"
      :aria-label="t('mobile.composer.timingMenu')"
      :aria-expanded="open"
      @click.stop="open = !open"
    >
      <ChevronDown class="size-4" />
    </button>
    <div
      v-if="open"
      class="absolute right-0 z-20 w-64 rounded-lg border border-[var(--border)] bg-surface p-1 shadow-lg"
      :class="props.compact ? 'bottom-10' : 'bottom-12'"
      data-testid="mobile-timing-menu"
      role="menu"
    >
      <!-- taste:allow-native-button：menuitemradio 三态（aria-checked）Button 基座无此形态 -->
      <button
        type="button"
        class="flex min-h-11 w-full items-start gap-2 rounded-md p-2 text-left text-sm"
        :class="timing === 'steer' ? 'bg-bg-active text-neutral-fg' : 'text-neutral-fg-2'"
        role="menuitemradio"
        :aria-checked="timing === 'steer'"
        :disabled="anchorLocked"
        data-testid="mobile-timing-steer"
        @click="pick('steer')"
      >
        <MoveDown class="mt-0.5 size-4 shrink-0" />
        <span class="min-w-0">
          <span class="block font-medium">{{ t('mobile.composer.timingSteer') }}</span>
          <span class="block text-xs text-neutral-fg-3">{{ t('mobile.composer.timingSteerHint') }}</span>
        </span>
      </button>
      <!-- taste:allow-native-button：menuitemradio 三态（aria-checked）Button 基座无此形态 -->
      <button
        type="button"
        class="flex min-h-11 w-full items-start gap-2 rounded-md p-2 text-left text-sm"
        :class="timing === 'followUp' ? 'bg-bg-active text-neutral-fg' : 'text-neutral-fg-2'"
        role="menuitemradio"
        :aria-checked="timing === 'followUp'"
        data-testid="mobile-timing-followup"
        @click="pick('followUp')"
      >
        <ChevronsDown class="mt-0.5 size-4 shrink-0" />
        <span class="min-w-0">
          <span class="block font-medium">{{ t('mobile.composer.timingFollowUp') }}</span>
          <span class="block text-xs text-neutral-fg-3">{{ t('mobile.composer.timingFollowUpHint') }}</span>
        </span>
      </button>
    </div>
  </div>
</template>
