<script setup lang="ts">
// DirectoryBrowserSheet —— 移动端目录浏览器（remote-host-parity F3/F2，MD1–MD3）。
//
// 形态：Sheet 底部抽屉（移动端唯一浮层范式）；作为 NewTaskSheet 的**同槽视图态**
// 覆盖挂载（sheet-manager 单槽互斥下新槽会顶掉 newTask → R12 回填丢失，故不入槽表；
// 本组件后挂载 portal 在 body 后序自然盖在新任务 Sheet 上，对齐 demo「覆盖」形态）。
// 外观基准 = docs/remote-host-parity/baseline/remote-dir-browser-mobile-demo.html。
//
// 结构（demo 逐段）：把手（Sheet 原语自带）→ 头行（标题 + 主机徽标 + 关闭）→ 面包屑
// 横滚 + 右侧向上（根禁用）→ 快捷 chips 行（主目录 / 默认会话目录 / 最近）→ 路径输入
// （~ 直达运行时展开、回车跳转、≥44px 热区）→ 目录列表（--m-row-h 64px 行、全行可点、
// 隐藏目录淡显 mono、chevron；文件行禁用态）→ dir-skeleton / dir-empty / dir-error
// （role=alert、重试 + 返回上级）→ 底部固定操作栏（selected-path + 取消 + 选择此目录，
// Sheet #footer 自带 safe-area）。
//
// 数据面 = core api file.listDir（dir-browser.ts 状态机单点，零文件系统重实现）；
// 确认 emit confirm(当前目录) —— 回填编排归 NewTaskSheet（R12：本组件不碰表单）。
import { computed, nextTick, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { ArrowUp, ChevronRight, Clock, Folder, FolderOpen, House, TriangleAlert, X } from '@lucide/vue'
import { Button, Input, Sheet, Skeleton } from '@taiji/ui'
import type { DirListEntry } from '@taiji/shared'
import { createDirBrowserNav, expandInputPath } from './dir-browser'

const props = defineProps<{ open: boolean }>()

const emit = defineEmits<{
  (e: 'confirm', path: string): void
  (e: 'close'): void
}>()

const { t } = useI18n()

// ── 导航状态机（组件私有；open 边沿首发，整体复位归 NewTaskSheet——R12 边界）──
const nav = createDirBrowserNav()
const { phase, currentPath, entries, truncated, errorCode, errorPath, selectedPath, crumbs, upDisabled, quickRows } = nav

// open 边沿首发导航（idle 才发——重开保持上次位置，demo browserOpened 语义）；
// 关闭不复位。整体复位（回到首发态）由 NewTaskSheet 经 :key=epoch 在 newTask open
// 两沿重挂本组件实现（组件实例重建 = 状态机归零），非 imperative reset 通道。
watch(
  () => props.open,
  (open) => {
    if (open) nav.ensureStarted()
  },
  { immediate: true },
)

// ── 面包屑横滚跟随（当前级滚入可见区——面包屑易截断，demo scrollLeft 同款）────
const crumbsEl = ref<HTMLElement | null>(null)
watch(currentPath, async () => {
  await nextTick()
  if (crumbsEl.value) crumbsEl.value.scrollLeft = crumbsEl.value.scrollWidth
})

// ── 路径输入（demo：导航落定同步回填 input；回车展开跳转；~ 原样发运行时展开）──
const pathInput = ref('')
watch(currentPath, (path) => {
  pathInput.value = path
}, { immediate: true })

function onPathEnter(): void {
  const target = expandInputPath(pathInput.value, currentPath.value)
  if (target !== null) nav.navigate(target)
}

// ── 列表渲染派生 ──────────────────────────────────────────────────────
const rows = computed<DirListEntry[]>(() => entries.value)
const isEmptyReady = computed(() => phase.value === 'ready' && rows.value.length === 0)
const showList = computed(() => phase.value === 'ready' && rows.value.length > 0)
const errorText = computed(() => t(`mobile.dirBrowser.error.${errorCode.value}`))
const quickHomeLabel = computed(() => t('mobile.dirBrowser.quickHome'))
const quickDefaultLabel = computed(() => t('mobile.dirBrowser.quickDefaultDir'))

/** chip 文案：home/defaultDir = i18n 固定词（label 恒空占位）；recent = basename */
function quickLabelOf(q: { kind: string; label: string }): string {
  if (q.kind === 'recent') return q.label
  return q.kind === 'home' ? quickHomeLabel.value : quickDefaultLabel.value
}

function isDir(entry: DirListEntry): boolean {
  return entry.type === 'dir'
}

/** 行点击进入子目录（全行可点；文件行 aria-disabled 不发导航） */
function onRowClick(entry: DirListEntry): void {
  if (!isDir(entry)) return
  nav.navigate(currentPath.value === '/' ? `/${entry.name}` : `${currentPath.value}/${entry.name}`)
}

function onConfirm(): void {
  const path = selectedPath.value
  if (path === '') return
  emit('confirm', path)
}

function onClose(): void {
  emit('close')
}
</script>

<template>
  <Sheet
    :open="open"
    :title="t('mobile.dirBrowser.title')"
    hide-title
    @update:open="!$event && onClose()"
  >
    <!-- 默认槽整体接管滚动区：h-full 让内部 flex 生效（原语 sheet-scroll 为 block；
         面包屑/快捷/路径行固定，仅目录列表内滚），-mx 抵消原语 gutter 使列表全出血。
         directory-browser testid 落内容包裹层（closed 态无 DOM，探针以可见性判开合） -->
    <div
      class="-mx-[var(--m-gutter)] flex h-full min-h-0 flex-col"
      data-testid="directory-browser"
    >
      <!-- 自有视觉头（hideTitle 使原语标题 sr-only；读屏仍播） -->
      <div class="flex h-[44px] flex-none items-center gap-2 pl-[var(--m-gutter)] pr-1">
        <span class="text-[length:var(--m-text-title)] font-semibold text-neutral-fg">
          {{ t('mobile.dirBrowser.title') }}
        </span>
        <span
          class="inline-flex items-center gap-1.5 rounded-full bg-accent-soft px-2.5 py-0.5 font-mono text-[length:var(--m-text-cap)] text-accent"
          data-testid="browser-host"
        >
          <span class="size-1.5 rounded-full bg-accent" aria-hidden="true"></span>
          {{ t('mobile.dirBrowser.hostBadge') }}
        </span>
        <Button variant="quiet" size="icon-44" class="ml-auto" :aria-label="t('mobile.dirBrowser.close')" data-testid="browser-close" @click="onClose">
          <X class="size-4" aria-hidden="true" />
        </Button>
      </div>

      <!-- 面包屑行（横滚 + 右侧固定向上；祖先可点回跳、当前级禁用） -->
      <div class="flex h-[var(--m-tap)] flex-none items-center gap-1 px-2">
        <nav
          ref="crumbsEl"
          class="flex h-full min-w-0 flex-1 items-center overflow-x-auto whitespace-nowrap"
          :aria-label="t('mobile.dirBrowser.title')"
          data-testid="dir-crumbs"
        >
          <template v-for="(seg, i) in crumbs" :key="seg.path">
            <span v-if="i > 0" class="flex-none px-0.5 text-[length:var(--m-text-cap)] text-neutral-faint" aria-hidden="true">›</span>
            <!-- taste:allow-native-button 面包屑祖先回跳钮：行内文本链形态（Button 原语盒形/变体不适用，demo .crumb 同构） -->
            <button
              type="button"
              class="inline-flex h-full flex-none items-center rounded-md px-1.5 font-mono text-[length:var(--m-text-sub)]"
              :class="seg.current ? 'font-semibold text-neutral-fg' : 'text-neutral-mid hover:bg-surface-2 hover:text-neutral-fg'"
              :aria-current="seg.current ? 'page' : undefined"
              :disabled="seg.current"
              :data-testid="seg.current ? 'dir-crumb-current' : 'dir-crumb'"
              @click="nav.navigate(seg.path)"
            >
              {{ seg.name }}
            </button>
          </template>
        </nav>
        <Button
          variant="secondary"
          size="icon-44"
          class="shrink-0"
          :disabled="upDisabled"
          :aria-label="t('mobile.dirBrowser.up')"
          data-testid="dir-up"
          @click="nav.goUp()"
        >
          <ArrowUp class="size-4" aria-hidden="true" />
        </Button>
      </div>

      <!-- 快捷 chips 行（视觉 32px 胶囊 / 容器 44px 热区；demo quick-row 同款） -->
      <div class="flex h-[var(--m-tap)] flex-none items-center gap-2 overflow-x-auto px-[var(--m-gutter)]" data-testid="dir-quick-row">
        <!-- taste:allow-native-button 快捷 chip：横滚行内胶囊（Button 原语盒形/变体不适用，demo .quick 同构） -->
        <button
          v-for="q in quickRows"
          :key="q.kind + q.path"
          type="button"
          class="flex h-full flex-none items-center"
          data-testid="dir-quick"
          @click="nav.navigate(q.path)"
        >
          <span
            class="inline-flex h-8 items-center gap-1.5 rounded-full border px-3 text-[length:var(--m-text-sub)]"
            :class="currentPath === q.path ? 'border-accent bg-accent-soft text-neutral-fg' : 'border-border bg-surface-2 text-neutral-fg-2'"
          >
            <Clock v-if="q.kind === 'recent'" class="size-3 text-accent" aria-hidden="true" />
            <House v-else-if="q.kind === 'home'" class="size-3 text-neutral-mid" aria-hidden="true" />
            <Folder v-else class="size-3 text-neutral-mid" aria-hidden="true" />
            <span>{{ quickLabelOf(q) }}</span>
          </span>
        </button>
      </div>

      <!-- 路径输入行（≥44px 热区；~ 直达运行时展开；回车跳转） -->
      <div class="flex-none px-[var(--m-gutter)] pb-2.5 pt-1">
        <label class="flex h-[var(--m-tap)] items-center rounded-lg border border-border bg-bg-input pr-2.5 focus-within:border-accent">
          <span class="flex h-full flex-none items-center border-r border-border px-3 font-mono text-[length:var(--m-text-cap)] text-neutral-mid">
            {{ t('mobile.dirBrowser.hostBadge') }}
          </span>
          <Input
            v-model="pathInput"
            class="h-full border-0 bg-transparent px-2.5 font-mono text-[length:var(--m-text-sub)] focus-visible:outline-none"
            :placeholder="t('mobile.dirBrowser.pathPlaceholder')"
            :aria-label="t('mobile.dirBrowser.pathLabel')"
            spellcheck="false"
            autocomplete="off"
            autocapitalize="off"
            data-testid="dir-path-input"
            @keydown.enter="onPathEnter"
          />
        </label>
      </div>

      <!-- 列表区（唯一滚动体；loading/error/empty/list 四相位互斥） -->
      <div
        class="min-h-0 flex-1 overflow-y-auto overscroll-contain border-t border-hairline"
        :aria-busy="phase === 'loading' ? 'true' : undefined"
        data-testid="dir-list"
      >
        <!-- 骨架（loading 相位；不显假数据） -->
        <div v-if="phase === 'loading'" data-testid="dir-skeleton" aria-hidden="true">
          <div
            v-for="i in 6"
            :key="i"
            class="flex min-h-[var(--m-row-h)] items-center gap-3 border-b border-hairline px-[var(--m-gutter)]"
          >
            <Skeleton class="size-5 !rounded" />
            <Skeleton class="h-3" :class="i % 2 === 0 ? 'w-1/3' : 'w-1/2'" />
          </div>
        </div>

        <!-- 空目录 -->
        <div
          v-else-if="isEmptyReady"
          class="flex h-full min-h-[160px] flex-col items-center justify-center gap-2.5 text-[length:var(--m-text-sub)] text-neutral-mid"
          data-testid="dir-empty"
        >
          <FolderOpen class="size-7 text-neutral-faint" aria-hidden="true" />
          <span>{{ t('mobile.dirBrowser.empty') }}</span>
        </div>

        <!-- 错误块（role=alert；重试 + 返回上级） -->
        <div
          v-else-if="phase === 'error'"
          class="mx-4 my-4 flex flex-col items-center gap-1.5 rounded-xl border border-danger bg-danger-soft px-3.5 pb-3.5 pt-4 text-center"
          role="alert"
          data-testid="dir-error"
        >
          <TriangleAlert class="mb-1 size-6 text-danger" aria-hidden="true" />
          <p class="text-[length:var(--m-text-sub)] font-medium text-[color:var(--danger-text)]">{{ errorText }}</p>
          <p class="break-all font-mono text-[length:var(--m-text-sub)] text-neutral-mid">{{ errorPath }}</p>
          <div class="mt-2 flex gap-2">
            <Button variant="secondary" data-testid="dir-error-retry" @click="nav.retry()">
              {{ t('mobile.dirBrowser.retry') }}
            </Button>
            <Button data-testid="dir-error-up" @click="nav.goUp()">
              <ArrowUp class="size-4" aria-hidden="true" />
              {{ t('mobile.dirBrowser.errorUp') }}
            </Button>
          </div>
        </div>

        <!-- 目录列表（行 64px、全行可点、隐藏目录淡显 mono、chevron；文件行禁用态）。
             dir-row = 全部条目（demo 同名语义）；文件行 aria-disabled + 点击不发导航 -->
        <template v-if="showList">
          <!-- taste:allow-native-button 全出血列表行（64px 自有布局，Button 原语 action 形态不适用，demo .dir-row 同构） -->
          <button
            v-for="entry in rows"
            :key="entry.name"
            type="button"
            class="flex min-h-[var(--m-row-h)] w-full items-center gap-3 border-b border-hairline px-[var(--m-gutter)] text-left text-[length:var(--m-text-body)] text-neutral-fg"
            :class="isDir(entry) ? 'active:bg-surface-2' : 'cursor-default text-neutral-mid'"
            :aria-disabled="!isDir(entry) ? 'true' : undefined"
            data-testid="dir-row"
            @click="onRowClick(entry)"
          >
            <Folder
              class="size-5 flex-none"
              :class="entry.name.startsWith('.') ? 'text-neutral-faint' : 'text-accent'"
              aria-hidden="true"
            />
            <span
              class="min-w-0 flex-1 truncate"
              :class="entry.name.startsWith('.') ? 'font-mono text-[length:var(--m-text-sub)] text-neutral-mid' : ''"
            >{{ entry.name }}</span>
            <ChevronRight v-if="isDir(entry)" class="size-4 flex-none text-neutral-faint" aria-hidden="true" />
          </button>
          <p
            v-if="truncated"
            class="px-[var(--m-gutter)] py-2 text-[length:var(--m-text-cap)] text-neutral-mid"
            data-testid="dir-truncated"
          >
            {{ t('mobile.dirBrowser.truncated', { count: rows.length }) }}
          </p>
        </template>
      </div>
    </div>

    <template #footer>
      <div class="flex min-w-0 flex-1 flex-col gap-0.5" data-testid="dir-selected">
        <span class="text-[length:var(--m-text-cap)] text-neutral-mid">{{ t('mobile.dirBrowser.selectedLabel') }}</span>
        <span
          class="max-w-full self-start overflow-hidden truncate rounded bg-accent-soft px-2 py-0.5 font-mono text-[length:var(--m-text-sub)] text-accent"
          :title="selectedPath"
          data-testid="selected-path"
        >{{ selectedPath !== '' ? selectedPath : '—' }}</span>
      </div>
      <Button variant="ghost" class="!flex-none" data-testid="browser-cancel" @click="onClose">
        {{ t('mobile.dirBrowser.cancel') }}
      </Button>
      <Button class="!flex-none" :disabled="selectedPath === ''" data-testid="confirm-dir" @click="onConfirm">
        {{ t('mobile.dirBrowser.confirm') }}
      </Button>
    </template>
  </Sheet>
</template>
