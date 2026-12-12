<template>
  <!--
    变更集卡（ADR-0024 D6，flow-2 §状态机·变更集卡）。
    5 态状态机：accumulating / ready / partially-reviewed / resolved / superseded。
    runtime 推 accumulating/ready（事实态），前端用户交互驱动 partially-reviewed/resolved/superseded（审查态）。

    渲染：折叠卡（header 计数 + 状态指示 + 展开文件列表，A/M/D badge + 行数）。
    默认收起——用户点击 header 展开，展开后点击文件行在 DrawerPanel detail tab 查看 diff。
  -->
  <div v-if="fileChanges.length > 0" :class="cardClass" data-testid="change-set-card">
    <!-- header：点击折叠/展开（桌面）；移动密度 = 打开变更集首文件 diff（design G7：
         整卡入口，桌面分支字节不变——点击分流与折叠 chevron 均 density 门控） -->
    <div
      class="flex cursor-pointer select-none items-center gap-2 px-3 py-2"
      data-testid="change-set-header"
      @click="onHeaderClick"
    >
      <!-- 行首 chevron：桌面折叠指示；mobile 密度删（卡头已分流为打开 diff，折叠信号由
           独立 toggle chevron 承载——双 chevron 语义不明，mobile-ui-next Wave-D 收敛） -->
      <ChevronRight v-if="!isMobileDensity" class="size-3 shrink-0 text-neutral-mid transition-transform" :class="collapsed ? '' : 'rotate-90'" />
      <FileEdit class="size-3.5 shrink-0 text-info" />
      <span class="text-[length:var(--text-sm)] font-medium text-neutral-fg">{{ t('panel.changeset.title') }}</span>
      <span class="rounded-sm bg-surface px-1.5 py-0.5 text-[length:var(--text-2xs)] text-neutral-dim">{{ fileChanges.length }}</span>
      <!-- 状态 badge -->
      <span class="rounded-sm px-1.5 py-0.5 text-[length:var(--text-2xs)]" :class="statusClass">{{ statusLabel }}</span>
      <!-- 行数汇总 -->
      <span v-if="totalAdd > 0 || totalDel > 0" class="ml-auto flex items-center gap-1.5 text-[length:var(--text-2xs)] tabular-nums">
        <span class="text-success">+{{ totalAdd }}</span>
        <span class="text-danger">-{{ totalDel }}</span>
      </span>
      <!-- 折叠 chevron：移动专属（卡头已用于打开 diff，折叠需独立目标；桌面密度
           v-if 不进入，桌面 DOM 无此节点——normalizeRenderedHtml 剥注释，占位注释不影响快照） -->
      <Button
        v-if="isMobileDensity"
        variant="ghost"
        class="size-6 shrink-0 p-0"
        :aria-label="collapsed ? t('common.expand') : t('common.collapse')"
        data-testid="change-set-toggle"
        @click.stop="toggleCollapsed"
      >
        <ChevronRight class="size-3" :class="collapsed ? '' : 'rotate-90'" />
      </Button>
    </div>

    <!-- 增删比例条（mobile-ui-next §9.2.3 / 原型 .cs-bar）：4px 双色条（added/deleted），
         宽度按 addLines/delLines 占比；mobile 密度专属（桌面折叠态下无比例条位），
         全零行数不渲染（无信息量的空条）。纯装饰（aria-hidden）：比例信息由行数
         汇总文本承载 -->
    <div
      v-if="isMobileDensity && totalAdd + totalDel > 0"
      class="mx-3 mb-2 flex h-[4px] gap-[2px] overflow-hidden rounded-full bg-[color:var(--surface-2)]"
      data-testid="change-set-bar"
      aria-hidden="true"
    >
      <span
        v-if="totalAdd > 0"
        class="h-full bg-[color:var(--diff-add-strong)]"
        :style="{ width: addBarPct }"
        data-testid="change-set-bar-add"
      />
      <span
        v-if="totalDel > 0"
        class="h-full bg-[color:var(--diff-del-strong)]"
        :style="{ width: delBarPct }"
        data-testid="change-set-bar-del"
      />
    </div>

    <!-- 展开详情：文件清单（点击行 → DrawerPanel detail tab 查看 diff） -->
    <div v-if="!collapsed" class="border-t border-border">
      <div
        v-for="c in fileChanges"
        :key="c.filePath"
        class="group/cs-file flex cursor-pointer select-none items-center gap-2 px-3 py-1.5 text-[length:var(--text-sm)] transition-colors hover:bg-surface-hover"
        data-testid="change-set-file"
        :title="t('panel.changeset.viewDiff', { path: c.filePath })"
        @click="onClickFile(c.filePath)"
      >
        <span class="shrink-0 rounded-sm px-1 py-0.5 font-mono text-[length:var(--text-2xs)] font-semibold" :class="changeBadgeClass(c.status)">{{ changeLabel(c.status) }}</span>
        <span class="flex-1 truncate font-mono text-neutral-fg">{{ c.filePath }}</span>
        <ExternalLink class="size-3 shrink-0 text-neutral-dim opacity-0 transition-opacity group-hover/cs-file:opacity-100 group-focus-within/cs-file:opacity-100" />
        <span v-if="c.addLines !== undefined || c.delLines !== undefined" class="shrink-0 flex items-center gap-1 text-[length:var(--text-2xs)] tabular-nums">
          <span v-if="c.addLines !== undefined" class="text-success">+{{ c.addLines }}</span>
          <span v-if="c.delLines !== undefined" class="text-danger">-{{ c.delLines }}</span>
        </span>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { ChevronRight, ExternalLink, FileEdit } from '@lucide/vue'
import type { FileChange, ChangeSetStatus } from '@taiji/shared'
import { useChatViewDeps, useChatDensity } from './chat-view-deps'
import { Button } from '../../primitives/button'

const { t } = useI18n()

const props = defineProps<{
  fileChanges: FileChange[]
  status?: ChangeSetStatus
  /** 当前 session id（点击文件行打开 drawer detail diff 用） */
  sessionId: string
}>()

/**
 * 密度门控（mobile-v3 P0 枝 3，design G7 / G17）：移动密度三处分支——默认展开（逐文件
 * +/- 可见，spec §9.2.3）、卡头点击 = 打开首文件 diff（整卡入口）、卡头内折叠 chevron
 * （卡头已用于开 diff，折叠需独立目标）。桌面密度三处均不进入：初值收起、卡头 = 折叠
 * 开关、无 chevron 节点——桌面分支字节不变（快照 + T5 双证）。
 * Wave-D 追加四处：卡面 1px --border（原型 .changeset-card 亮底描边形态；桌面无描边
 * 维持现状）、卡头下增删比例条（原型 .cs-bar）、行首 chevron 删除（双 chevron 收敛）、
 * ready 态 pill 转 --mid 中性字（原型 .cs-review 无底 mid 字；--info 青蓝底 pill 违反
 * spec §13.1 不新增色相）。
 */
const isMobileDensity = useChatDensity() === 'mobile'

/** 卡面类串：desktop 分支与原静态串逐字相同（快照字节红线）；mobile 补 1px --border */
const cardClass = computed(() =>
  isMobileDensity
    ? 'change-set-card bg-bg-card rounded-card border border-[var(--border)]'
    : 'change-set-card bg-surface rounded-card',
)

/**
 * 移动密度默认展开（文件行直接可见——真机 T2 无需先点卡头）；桌面默认收起（现状不变）。
 * userToggled 跟踪用户是否手动操作过——status prop 变化时不干扰用户已设的折叠态。
 */
const collapsed = ref(!isMobileDensity)
const userToggled = ref(false)

function toggleCollapsed(): void {
  userToggled.value = true
  collapsed.value = !collapsed.value
}

/** 卡头点击：移动 = 打开首文件 diff（整卡入口，spec §10.10）；桌面 = 折叠开关（现状） */
function onHeaderClick(): void {
  if (isMobileDensity) {
    const first = props.fileChanges[0]
    if (first) openDrawer('detail', { filePath: first.filePath })
    return
  }
  toggleCollapsed()
}

/** 状态 badge 文案（响应式：status 变化时重算） */
const statusLabel = computed(() => resolveStatusLabel(props.status))

/**
 * 状态 badge 类（Wave-D mobile 门控）：ready/缺省（「待审阅」）在 mobile 密度转 --mid
 * 中性字（原型 .cs-review 形态）——青蓝 info 底 pill 违反 spec §13.1 不新增色相；其余
 * 状态两密度维持（accumulating accent = §13.1 运行态强调保留）。desktop 分支输出原串。
 */
const statusClass = computed(() => {
  if (!isMobileDensity) return resolveStatusClass(props.status)
  return props.status === 'ready' || props.status === undefined
    ? 'text-neutral-mid'
    : resolveStatusClass(props.status)
})

function resolveStatusLabel(status: ChangeSetStatus | undefined): string {
  switch (status) {
    case 'accumulating': return t('panel.changeset.generating')
    case 'ready': return t('panel.changeset.pendingReview')
    case 'partially-reviewed': return t('panel.changeset.partiallyReviewed')
    case 'resolved': return t('panel.changeset.resolved')
    case 'superseded': return t('panel.changeset.superseded')
    default: return t('panel.changeset.pendingReview')
  }
}
function resolveStatusClass(status: ChangeSetStatus | undefined): string {
  switch (status) {
    case 'accumulating': return 'bg-accent-soft text-accent'
    case 'ready': return 'bg-info-soft text-info'
    case 'partially-reviewed': return 'bg-warn-soft text-warn'
    case 'resolved': return 'bg-success-soft text-success'
    case 'superseded': return 'bg-surface text-neutral-dim'
    default: return 'bg-info-soft text-info'
  }
}

/** 行数汇总（所有文件的 addLines/delLines 之和） */
const totalAdd = computed(() =>
  props.fileChanges.reduce((sum, c) => sum + (c.addLines ?? 0), 0),
)
const totalDel = computed(() =>
  props.fileChanges.reduce((sum, c) => sum + (c.delLines ?? 0), 0),
)

/** 比例条段宽（原型 .cs-bar 双色占比；两位小数精度防 flex gap 累积误差，全零不达模板） */
const BAR_PERCENT_SCALE = 1000
const BAR_PERCENT_DECIMALS = 10
const addBarPct = computed(() => barSegmentPct(totalAdd.value))
const delBarPct = computed(() => barSegmentPct(totalDel.value))
function barSegmentPct(part: number): string {
  const total = totalAdd.value + totalDel.value
  if (total <= 0) return '0%'
  return `${Math.round((part / total) * BAR_PERCENT_SCALE) / BAR_PERCENT_DECIMALS}%`
}

/** 单文件变更状态 badge（A/M/D/U） */
function changeLabel(status: FileChange['status']): string {
  return { added: 'A', modified: 'M', deleted: 'D', unmerged: 'U' }[status]
}
function changeBadgeClass(status: FileChange['status']): string {
  return {
    added: 'bg-success-soft text-success',
    modified: 'bg-info-soft text-info',
    deleted: 'bg-danger-soft text-danger',
    unmerged: 'bg-[color-mix(in_oklch,var(--danger)_20%,transparent)] text-danger ring-1 ring-[color-mix(in_oklch,var(--danger)_40%,transparent)]',
  }[status]
}

/** 点击文件行 → 打开 DrawerPanel detail tab，强制 diff 模式展示该文件（移动壳同 tab 路由到 diffReview Sheet） */
const { openDrawer } = useChatViewDeps()
function onClickFile(filePath: string): void {
  openDrawer('detail', { filePath })
}
</script>
