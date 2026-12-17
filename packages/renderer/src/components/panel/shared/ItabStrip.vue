<!--
  ItabStrip —— 抽屉二级 tab 统一载体（drawer-restyle F8/G4）。

  4 个有二级维度的面板共用（文件 / 子代理 / 计划产物 / 旁路提问）：
  - 条高 44px（--itab-strip-h）+ 底 hairline + 左右 8px（px-2）+ 横滚；
  - 项高 30px（--itab-h）、圆角 6px（--radius-sm）、等宽 12px（--text-xs）、
    border + --bg-input 底；选中 --surface-hover + --border-strong + --neutral-fg；
  - 可关闭项 20×20 关闭叉（hover danger），与 role=tab 元素为兄弟（不嵌在 tab 内）；
  - 键盘/ARIA：role=tablist + role=tab + roving tabindex；ArrowLeft/Right 首尾循环、
    Home/End、Enter/Space 激活（移动即激活，方向键同时移真实焦点）。
  无二级 tab 的面板（Git / 后台命令 / Trace / 工具调用）不渲染本组件——空条不入 DOM。
-->
<template>
  <div
    :data-testid="stripTestId"
    class="flex h-[var(--itab-strip-h)] shrink-0 items-center gap-1.5 border-b border-hairline px-[8px]"
  >
    <div
      ref="listRef"
      role="tablist"
      :aria-label="tablistLabel"
      :data-testid="listTestId"
      class="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
    >
      <div v-for="(item, index) in items" :key="item.key" class="relative flex shrink-0 items-center">
        <div
          role="tab"
          :aria-selected="isActive(item.key)"
          :tabindex="tabStopIndex === index ? 0 : -1"
          :data-testid="itemTestId"
          :title="item.title"
          v-bind="itemAttrs ? itemAttrs(item, index) : {}"
          class="flex h-[var(--itab-h)] shrink-0 cursor-pointer select-none items-center gap-1.5 rounded-[var(--radius-sm)] border pl-2.5 font-mono text-[length:var(--text-xs)] transition-colors duration-[var(--duration-fast)] ease-[var(--ease-out)]"
          :class="[
            isActive(item.key)
              ? 'border-border-strong bg-surface-hover text-neutral-fg'
              : 'border-border bg-bg-input text-neutral-mid hover:bg-surface-hover hover:text-neutral-fg',
            item.closable ? 'pr-7' : 'pr-2.5',
          ]"
          @click="onActivate(item.key)"
          @keydown="onKeydown($event, index)"
        >
          <slot :item="item" :index="index" />
        </div>
        <Button
          v-if="item.closable"
          variant="ghost"
          :data-testid="closeTestId"
          :title="closeTitle"
          :aria-label="closeTitle"
          class="absolute right-1 top-1/2 h-[20px] w-[20px] -translate-y-1/2 rounded-[var(--radius-xs)] p-0 text-neutral-dim hover:bg-danger-soft hover:text-danger"
          @click.stop="emit('close', item.key)"
        >
          <X class="size-[11px]" stroke-width="1.8" />
        </Button>
      </div>
    </div>
    <slot name="right" />
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { X } from '@lucide/vue'
import { Button } from '@taiji/ui'

interface ItabStripItem {
  key: string
  title?: string
  closable?: boolean
}

const props = withDefaults(
  defineProps<{
    items: ItabStripItem[]
    activeKey: string | null
    tablistLabel: string
    stripTestId?: string
    listTestId?: string
    itemTestId?: string
    closeTestId?: string
    closeTitle?: string
    itemAttrs?: (item: ItabStripItem, index: number) => Record<string, string | undefined>
  }>(),
  {
    stripTestId: undefined,
    listTestId: undefined,
    itemTestId: undefined,
    closeTestId: undefined,
    closeTitle: undefined,
    itemAttrs: undefined,
  },
)

const emit = defineEmits<{
  select: [key: string]
  close: [key: string]
}>()

const listRef = ref<HTMLElement | null>(null)

function isActive(key: string): boolean {
  return key === props.activeKey
}

/** roving tabindex 落点：选中项为 0；无选中（空态/失效 key）落首项保键盘可达。 */
const tabStopIndex = computed(() => {
  const index = props.items.findIndex((item) => item.key === props.activeKey)
  return index >= 0 ? index : 0
})

function tabElements(): HTMLElement[] {
  const root = listRef.value
  if (root === null) return []
  return Array.from(root.querySelectorAll<HTMLElement>('[role="tab"]'))
}

function onActivate(key: string): void {
  emit('select', key)
}

function onKeydown(event: KeyboardEvent, index: number): void {
  const count = props.items.length
  if (count === 0) return
  let next = -1
  if (event.key === 'ArrowRight') next = (index + 1) % count
  else if (event.key === 'ArrowLeft') next = (index - 1 + count) % count
  else if (event.key === 'Home') next = 0
  else if (event.key === 'End') next = count - 1
  else if (event.key === 'Enter' || event.key === ' ') next = index
  else return
  event.preventDefault()
  const target = props.items[next]
  if (target === undefined) return
  onActivate(target.key)
  if (next !== index) tabElements()[next]?.focus()
}
</script>
