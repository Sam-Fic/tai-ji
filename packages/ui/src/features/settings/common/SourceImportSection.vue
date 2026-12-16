<template>
  <!--
    从其他 Agent 导入（W1 · cw-2026-07-26-migration-other-agents）。
    检测本机已安装的源 agent（claude/codex/pi/zcode），把其 skill/agent 目录
    一键追加到 discovery 列表，免去用户手输绝对路径。

    - kind='skill'：显示全部 4 源（取 skillCount）
    - kind='agent'：只显示 claude（优先取 agentCount，未提供时回退 skillCount）
    - kind='extension'：W1 不处理（显示提示，无候选）
    共享池检测：候选 dir 与 existingDirs normalize 后相等 → 标「已通过共享池生效」，默认不勾选。
  -->
  <section data-testid="import-from-agents" class="rounded-card bg-bg-card">
    <h4 class="px-3 py-2 text-[length:var(--text-xs)] font-medium text-neutral-fg">
      {{ t('settings.loadPaths.importFromAgents.title') }}
    </h4>
    <!-- 扫描目标标注（F31/MS7）：扫描机制不变，只消除「扫的是哪台机」的歧义 -->
    <p
      data-testid="import-scan-target"
      class="border-t border-border px-3 py-1.5 text-[length:var(--text-2xs)]"
      :class="props.scanHostname ? 'text-warn' : 'text-neutral-dim'"
    >{{ scanTargetLabel }}</p>

    <div v-if="loading" class="border-t border-border px-3 py-2 text-[length:var(--text-2xs)] text-neutral-mid">
      {{ t('settings.loadPaths.importFromAgents.loading') }}
    </div>

    <div
      v-else-if="error"
      data-testid="detect-error"
      class="border-t border-border px-3 py-2 text-[length:var(--text-2xs)] text-danger"
    >
      {{ t('settings.loadPaths.importFromAgents.detectError') }}
    </div>

    <template v-else>
      <p
        v-if="kind === 'agent'"
        class="border-t border-border px-3 py-1.5 text-[length:var(--text-2xs)] text-neutral-dim"
      >
        {{ t('settings.loadPaths.importFromAgents.agentOnlyClaudeHint') }}
      </p>

      <div
        v-for="item in candidates"
        :key="item.source"
        data-testid="import-candidate"
        class="flex items-center gap-2 border-t border-border px-3 py-2 text-[length:var(--text-xs)]"
        :class="{ 'opacity-60': !item.installed || isShared(item.dir) }"
      >
        <Checkbox
          :model-value="selected.has(item.source)"
          :disabled="!item.installed || isShared(item.dir) || disabled"
          :aria-label="t('settings.loadPaths.enableDir', { path: item.dir })"
          @update:model-value="onToggle(item.source, $event)"
        />
        <span class="text-neutral-fg">{{ sourceLabel(item.source) }}</span>
        <span class="font-mono text-neutral-mid">{{ item.dir }}</span>
        <span v-if="!item.installed" class="text-neutral-dim">
          {{ t('settings.loadPaths.importFromAgents.notInstalled') }}
        </span>
        <!-- RT-5#5：目录存在但不可读（EACCES 等）——「不可读」≠「未安装」，显形而非误导 -->
        <span v-else-if="item.error === 'unreadable'" class="text-danger">
          {{ t('settings.loadPaths.importFromAgents.unreadable') }}
        </span>
        <span v-else class="text-neutral-mid">{{ countLabel(item) }}</span>
        <span v-if="isShared(item.dir)" class="text-neutral-dim">
          {{ t('settings.loadPaths.importFromAgents.sharedPoolActive') }}
        </span>
      </div>

      <div v-if="hasInstalledCandidate" class="border-t border-border px-3 py-2">
        <Button
          variant="secondary"
          size="dense"
          data-testid="import-selected-btn"
          :disabled="!hasSelection || disabled"
          @click="onImport"
        >
          {{ t('settings.loadPaths.importFromAgents.importSelected') }}
        </Button>
      </div>
    </template>

    <!-- §4 确认弹窗：明确 source（其他 Agent 目录配置）/ target（写入太极 projectPaths）/ dedup -->
    <ConfirmDialog
      :open="confirmOpen"
      :title="t('settings.loadPaths.importConfirm.title')"
      :description="t('settings.loadPaths.importConfirm.description')"
      :confirm-text="t('settings.loadPaths.importConfirm.confirm')"
      :cancel-text="t('settings.loadPaths.importConfirm.cancel')"
      variant="default"
      @update:open="confirmOpen = $event"
      @confirm="onConfirmImport"
    >
      <ul
        data-testid="import-confirm-bullets"
        class="flex flex-col gap-1.5 text-[length:var(--text-xs)] text-neutral-mid"
      >
        <li class="flex items-start gap-2">
          <CheckCircle2 class="mt-0.5 size-3 shrink-0 text-neutral-dim" />
          <span>{{ t('settings.loadPaths.importConfirm.bulletSource') }}</span>
        </li>
        <li class="flex items-start gap-2">
          <CheckCircle2 class="mt-0.5 size-3 shrink-0 text-neutral-dim" />
          <span>{{ t('settings.loadPaths.importConfirm.bulletTarget') }}</span>
        </li>
        <li class="flex items-start gap-2">
          <CheckCircle2 class="mt-0.5 size-3 shrink-0 text-neutral-dim" />
          <span>{{ t('settings.loadPaths.importConfirm.bulletDedup') }}</span>
        </li>
      </ul>
    </ConfirmDialog>
  </section>
</template>

<script setup lang="ts">
import { Checkbox, Button, ConfirmDialog } from '@taiji/ui'
import { ref, computed, onMounted } from 'vue'
import { useI18n } from 'vue-i18n'
import type { CheckboxCheckedState as CheckedState } from 'reka-ui'
import { CheckCircle2 } from '@lucide/vue'

import { getSettingsTransport } from '@taiji/core'
import type { SourceDetectResult, ProviderSource, AgentSource } from '@taiji/shared'

const props = defineProps<{
  /** 资源类型，决定渲染哪些候选源 */
  kind: 'skill' | 'agent' | 'extension'
  /** 当前已配置的目录路径（共享池检测，去重用） */
  existingDirs: string[]
  /** 操作禁用 */
  disabled?: boolean
  /**
   * 扫描目标主机名（remote-host-parity F31/MS7）：detectSources 的扫描执行体在 runtime
   * 进程 = 连接目标主机，远程连接下 UI 必须标注扫的是哪台机。缺省/空串 = 本地模式
   * 「将扫描本机配置」。宿主（SettingsResourcePage → LoadPaths）从 remote-link 状态注入。
   */
  scanHostname?: string
}>()

const emit = defineEmits<{
  /** 用户确认导入，把选中的路径传给父组件 */
  'import': [paths: string[]]
}>()

const { t } = useI18n()

/** 扫描目标标注文案（F31/MS7）：远程标主机名、本地标本机；键在 renderer locales remoteMode.ts */
const scanTargetLabel = computed(() =>
  props.scanHostname
    ? t('remoteMode.importScanHost', { hostname: props.scanHostname })
    : t('remoteMode.importScanLocal'),
)

// ── 检测状态 ──
const detectedSources = ref<SourceDetectResult[]>([])
const loading = ref(true)
const error = ref(false)

onMounted(async () => {
  try {
    // [C3] 经 SettingsTransport seam 直取（detectSources 是 seam 已有方法；ui→core 合法依赖
    // 方向）。未注入时 fail-fast 抛错由下方 catch 归入错误态渲染；renderer 测试环境由
    // vitest-settings-transport-setup 默认桩兜底。
    detectedSources.value = await getSettingsTransport().detectSources()
  } catch {
    error.value = true
  } finally {
    loading.value = false
  }
})

// ── 候选过滤 ──
// kind='skill' 全部 4 源；kind='agent' 仅 claude（取 agentCount，未提供时回退 skillCount）；extension 本 wave 不处理。
const candidates = computed<SourceDetectResult[]>(() => {
  if (props.kind === 'skill') {
    return detectedSources.value
  }
  if (props.kind === 'agent') {
    return detectedSources.value.filter((s) => s.source === 'claude')
  }
  return []
})

const hasInstalledCandidate = computed(() =>
  candidates.value.some((s) => s.installed && !isShared(s.dir)),
)

// ── 选中状态 ──
// 用 Set<source> 而非 Set<dir>：source 唯一标识一行候选，避免 dir 冲突。
const selected = ref<Set<ProviderSource | AgentSource>>(new Set())

function onToggle(source: ProviderSource | AgentSource, value: CheckedState): void {
  const checked = value === true
  const next = new Set(selected.value)
  if (checked) next.add(source)
  else next.delete(source)
  selected.value = next
}

const hasSelection = computed(() => {
  for (const s of selected.value) {
    const item = candidates.value.find((c) => c.source === s)
    if (item && !isShared(item.dir)) return true
  }
  return false
})

// ── 共享池检测 ──
// normalize：去尾斜杠（前端无 homedir，后端已返回绝对路径，~ 不展开）。
function normalizeDir(dir: string): string {
  return dir.replace(/\/+$/, '')
}

function isShared(dir: string): boolean {
  const norm = normalizeDir(dir)
  return props.existingDirs.some((d) => normalizeDir(d) === norm)
}

// ── 文案 ──
function sourceLabel(source: ProviderSource | AgentSource): string {
  return t(`settings.loadPaths.sourceLabels.${source}`)
}

function countLabel(item: SourceDetectResult): string {
  if (props.kind === 'agent' && item.agentCount !== undefined) {
    return t('settings.loadPaths.importFromAgents.agentCount', { count: item.agentCount })
  }
  if (item.skillCount !== undefined) {
    return t('settings.loadPaths.importFromAgents.skillCount', { count: item.skillCount })
  }
  return ''
}

// ── 导入（§4 确认弹窗）──
// 点「导入选中」不立即 emit，先开 ConfirmDialog 明确 source/target/dedup，确认后才 emit。
const confirmOpen = ref(false)
const pendingPaths = ref<string[]>([])

/** 收集勾选且非共享池已生效的路径（确认弹窗用） */
function collectPaths(): string[] {
  const paths: string[] = []
  for (const item of candidates.value) {
    if (selected.value.has(item.source) && item.installed && !isShared(item.dir)) {
      paths.push(item.dir)
    }
  }
  return paths
}

/** 「导入选中」→ 开确认弹窗（明确「写入太极」语义，防误以为导出到其他 Agent）*/
function onImport(): void {
  const paths = collectPaths()
  if (paths.length === 0) return
  pendingPaths.value = paths
  confirmOpen.value = true
}

/** 确认导入 → emit 给父组件（父负责去重 + append 到 projectPaths）+ 关弹窗 */
function onConfirmImport(): void {
  if (pendingPaths.value.length > 0) {
    emit('import', pendingPaths.value)
  }
  pendingPaths.value = []
  confirmOpen.value = false
}
</script>
