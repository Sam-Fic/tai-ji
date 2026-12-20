<!--
  Settings · 模型档位页（model-tiers 域 F10/F11，任务枝「设置页与继承恢复」）。

  三段结构（对照基准 demo renderSettings()，docs/model-tiers/baseline/model-tiers-demo.html:607）：
  ① 默认档位卡——全局默认表行编辑器（名 / 模型 / 思考等级 / 删除 + 添加行），改动即保存
    （config.setModelTiers 整表覆盖，runtime 唯一写方，reply + 广播读回终态校准）；
  ② 当前会话状态卡——来源徽标（继承全局默认 / 本会话覆盖，由覆盖文件存在性派生 E24）
    + 恢复继承链接（仅有覆盖时在场，session.clearModelTiers 删除覆盖文件）；
  ③ 存储与生效说明（set-foot：存储位置 + 下一条消息生效）。

  行内选择复用 panel 组件族（E20 边界裁决：设置页自持行编辑器、行内选择复用 panel 组件——
  模型下拉 = ModelSelectPopover（ProviderRowCard 默认 pill 同款 trigger-slot 形态）、
  思考等级列表体 = ThinkingLevelList（E20 D2 裁决①抽取形态，本页自带 Popover 壳））。
  损坏态（F14/B18 同径）：文件存在但非法 → 显式错误卡（path + 原因），不显示空表、
  不回落另一张表。
-->
<template>
  <div data-testid="model-tiers-page" class="flex max-w-[720px] flex-col gap-3">
    <header class="flex flex-col gap-1">
      <h1 class="text-[length:var(--text-lg)] font-semibold text-neutral-fg">{{ t('settings.menu.modelTiers') }}</h1>
      <p class="text-[length:var(--text-sm)] text-neutral-mid">{{ t('settings.menu.modelTiersDesc') }}</p>
    </header>

    <!-- 读失败（RPC reject）：显式错误 + 重试；不伪装成功态（ADR-0122 ⑨） -->
    <div
      v-if="loadError"
      data-testid="model-tiers-load-error"
      class="flex items-center gap-2 rounded-md border border-[color-mix(in_oklch,var(--warn)_40%,transparent)] bg-warn-soft px-3 py-1.5 text-[length:var(--text-2xs)] text-warn"
    >
      <AlertTriangle class="size-3.5 shrink-0" />
      <span>{{ t('settings.modelTiers.loadFailed', { reason: loadError }) }}</span>
      <Button variant="ghost" size="sm" class="h-5 px-1.5 text-[length:var(--text-2xs)] text-accent" data-testid="model-tiers-retry" @click="load">
        {{ t('settings.modelTiers.retry') }}
      </Button>
    </div>

    <!-- 损坏态（invalid）：错误卡带 path + 原因；不显示空表、不提供编辑（修复文件前无表可编辑） -->
    <div
      v-else-if="view !== null && view.status === 'invalid'"
      data-testid="model-tiers-corrupt"
      class="flex flex-col gap-1.5 rounded-md border border-[color-mix(in_oklch,var(--danger)_35%,transparent)] bg-danger-soft px-3 py-2.5"
    >
      <div class="flex items-center gap-2 text-[length:var(--text-sm)] font-medium text-danger">
        <AlertTriangle class="size-3.5 shrink-0" />
        <span>{{ t('settings.modelTiers.corruptTitle') }}</span>
      </div>
      <p class="break-all font-mono text-[length:var(--text-2xs)] text-neutral-mid" data-testid="model-tiers-corrupt-path">{{ view.path }}</p>
      <p class="text-[length:var(--text-2xs)] text-danger" data-testid="model-tiers-corrupt-error">{{ view.error }}</p>
      <p class="text-[length:var(--text-2xs)] text-neutral-mid">{{ t('settings.modelTiers.corruptHint') }}</p>
      <Button variant="ghost" size="sm" class="h-5 self-start px-1.5 text-[length:var(--text-2xs)] text-accent" data-testid="model-tiers-retry" @click="load">
        {{ t('settings.modelTiers.retry') }}
      </Button>
    </div>

    <template v-else>
      <!-- ① 默认档位卡：行编辑器（改动即保存） -->
      <GroupCard :title="t('settings.modelTiers.defaultTableCard')">
        <div class="flex flex-col gap-1 px-[10px] pb-[10px] pt-[6px]">
          <p v-if="rows.length === 0" class="py-1 text-[length:var(--text-sm)] text-neutral-mid" data-testid="model-tiers-empty">
            {{ t('settings.modelTiers.emptyTable') }}
          </p>
          <div
            v-for="row in rows"
            :key="row.id"
            data-testid="model-tiers-row"
            class="flex min-h-[32px] items-center gap-2 rounded-sm px-1 hover:bg-surface-hover"
          >
            <span
              class="w-[110px] shrink-0 truncate font-mono text-[length:var(--text-xs)] text-neutral-fg"
              :title="row.id"
              :data-testid="`model-tiers-name-${row.id}`"
            >{{ row.id }}</span>
            <ModelSelectPopover :selected="row.model" @select="onPickModel(row, $event)">
              <template #trigger>
                <PopoverTrigger as-child>
                  <Button
                    variant="ghost"
                    class="h-[24px] shrink-0 rounded-[var(--radius-sm)] px-2 text-[length:var(--text-xs)] font-normal"
                    :class="modelLabelOf(row) === null ? 'text-danger' : 'text-neutral-fg'"
                    :title="row.model"
                    :data-testid="`model-tiers-model-${row.id}`"
                  >{{ modelLabelOf(row) ?? t('settings.modelTiers.modelUnavailable') }}</Button>
                </PopoverTrigger>
              </template>
            </ModelSelectPopover>
            <Popover :open="row === thinkingRowFor" @update:open="onThinkingOpen(row, $event)">
              <PopoverTrigger as-child>
                <Button
                  variant="ghost"
                  class="h-[24px] shrink-0 gap-1 rounded-[var(--radius-sm)] px-2 text-[length:var(--text-xs)] font-normal text-neutral-fg"
                  :data-testid="`model-tiers-thinking-${row.id}`"
                >{{ levelLabelOf(row) }} <ChevronDown class="size-[12px] text-neutral-dim" /></Button>
              </PopoverTrigger>
              <PopoverContent side="bottom" align="start" :side-offset="6" class="min-w-[140px] rounded-lg p-1">
                <ThinkingLevelList
                  :level="levelKeyOf(row)"
                  :level-map="levelMapOf(row.model)"
                  :supported-levels="supportedLevels(row.model)"
                  @select="onPickLevel(row, $event)"
                />
              </PopoverContent>
            </Popover>
            <span class="flex-1" />
            <Button
              variant="ghost"
              class="h-[24px] w-[24px] shrink-0 p-0 text-neutral-dim hover:text-neutral-fg"
              :title="t('settings.modelTiers.deleteTier')"
              :data-testid="`model-tiers-delete-${row.id}`"
              @click="onDeleteRow(row.id)"
            >
              <X class="size-[13px]" />
            </Button>
          </div>

          <!-- 添加行（无改名 F19：名只在添加时输入；无拖拽排序 F20：新档位追加末尾） -->
          <div v-if="adding" class="mt-1 flex flex-col gap-1">
            <div class="flex items-center gap-2">
              <Input
                v-model="addingName"
                :placeholder="t('settings.modelTiers.namePlaceholder')"
                :maxlength="24"
                class="h-[28px] w-[220px] font-mono text-[length:var(--text-xs)]"
                data-testid="model-tiers-add-input"
                @keydown.enter.prevent="confirmAdd"
              />
              <Button size="sm" class="h-[28px]" data-testid="model-tiers-add-confirm" @click="confirmAdd">
                {{ t('settings.modelTiers.confirmAdd') }}
              </Button>
              <Button variant="ghost" size="sm" class="h-[28px]" data-testid="model-tiers-add-cancel" @click="cancelAdd">
                {{ t('settings.modelTiers.cancelAdd') }}
              </Button>
            </div>
            <p v-if="addError" class="text-[length:var(--text-2xs)] text-danger" data-testid="model-tiers-add-error">{{ addError }}</p>
          </div>
          <Button
            v-else
            variant="ghost"
            size="sm"
            class="mt-1 self-start gap-1 text-[length:var(--text-xs)] text-neutral-mid hover:text-neutral-fg"
            data-testid="model-tiers-add-btn"
            @click="startAdd"
          >
            <Plus class="size-[13px]" /> {{ t('settings.modelTiers.addTier') }}
          </Button>
        </div>
      </GroupCard>

      <!-- ② 当前会话状态卡（F11）：徽标二态 + 恢复继承链接；无活跃会话整卡不渲染 -->
      <GroupCard v-if="sessionTiers.sessionId !== null" :title="t('settings.modelTiers.sessionCardTitle')">
        <div class="flex flex-col gap-1.5 px-[10px] pb-[10px] pt-[6px]" data-testid="model-tiers-session-card">
          <p v-if="sessionTiers.loadError" class="text-[length:var(--text-2xs)] text-warn" data-testid="model-tiers-session-error">
            {{ t('settings.modelTiers.sessionStatusError', { reason: sessionTiers.loadError }) }}
          </p>
          <template v-else-if="sessionTiers.view !== null">
            <div class="flex items-center gap-2">
              <span
                data-testid="model-tiers-source-badge"
                class="inline-flex h-[18px] shrink-0 items-center rounded-full px-[7px] text-[length:var(--text-2xs)] font-semibold"
                :class="isSessionOverride ? 'bg-accent-soft text-accent' : 'border border-border text-neutral-mid'"
              >{{ isSessionOverride ? t('settings.modelTiers.badgeOverride') : t('settings.modelTiers.badgeGlobal') }}</span>
              <span class="font-mono text-[length:var(--text-2xs)] text-neutral-dim">{{ sessionTiers.view.tiers.length }} tiers</span>
            </div>
            <template v-if="isSessionOverride">
              <Button
                variant="ghost"
                size="sm"
                class="h-5 self-start px-1.5 text-[length:var(--text-2xs)] text-accent"
                data-testid="model-tiers-reset-override"
                @click="onResetOverride"
              >{{ t('settings.modelTiers.resetOverride') }}</Button>
              <p class="text-[length:var(--text-2xs)] text-neutral-mid">{{ t('settings.modelTiers.resetHint') }}</p>
            </template>
          </template>
          <p class="text-[length:var(--text-2xs)] text-neutral-dim">{{ t('settings.modelTiers.effectiveNote') }}</p>
        </div>
      </GroupCard>

      <!-- ③ 存储与生效说明（set-foot，B13 断言锚） -->
      <p class="text-[length:var(--text-2xs)] leading-relaxed text-neutral-dim" data-testid="model-tiers-storage-note">
        {{ t('settings.modelTiers.storageNote', { path: storagePath }) }}
      </p>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { storeToRefs } from 'pinia'
import { AlertTriangle, ChevronDown, Plus, X } from '@lucide/vue'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { GroupCard } from '@taiji/ui/features/settings'
import ModelSelectPopover from '@/components/panel/ModelSelectPopover.vue'
import ThinkingLevelList from '@/components/panel/ThinkingLevelList.vue'
import { useModelPickerData } from '@/components/panel/model-picker-data'
import { getSettingsStore, getSettingsTransport } from '@taiji/core'
import { splitCompositeModelId, type ModelTiersView, type ProviderId } from '@taiji/shared'
import { MODEL_TIER_ID_PATTERN, type ModelTier } from '@zhushanwen/extension-protocol/model-tiers'
import { supportedLevelsOf } from '@/composables/features/new-task/supported-levels'
import { currentThinkingLevelKey, getDisplayLabel, resolveThinkingValue, type ThinkingLevel, type ThinkingLevelOption } from '@/components/panel/thinking-levels'
import { useSessionStore } from '@/stores/session'
import { useToast } from '@/composables/useToast'
import { useModelTiersSessionStatus } from '@/composables/features/settings/use-model-tiers-session-status'

// [C3] settings 域 transport 只经 SettingsTransport seam（config.getModelTiers / setModelTiers / onModelTiers）
const transport = getSettingsTransport()
const settingsStore = getSettingsStore()
const { t } = useI18n()
const { error: toastError } = useToast()

/** 行工作副本 = 读回 ModelTier + 行内思考弹层开合 UI 态（下划线段不落盘，persist 时剥离）。 */
type TierRow = ModelTier & { _thinkingOpen?: boolean }

// ── 全局默认表：读（首拉 + 广播校准）与工作副本 ──────────────────────────

const view = ref<ModelTiersView | null>(null)
const rows = ref<TierRow[]>([])
const loadError = ref<string | null>(null)

// 在途写窗口（A-P1）：单飞锁（persistInFlight）+ 排队编辑数（persistQueued）。
// 窗口内的整表校准（load / 广播）只更新 view、不覆盖 rows——陈旧 calibrate 会复活
// 已删行 / 抹掉在途新增；排队 persist 以执行时最新编辑集发出，窗口关闭后由队尾写收敛。
// 在途写窗口（A-P1）：单飞锁（persistInFlight）+ 排队编辑数（persistQueued）。
// 窗口内的整表校准（load / 广播）只更新 view、不覆盖 rows——陈旧 calibrate 会复活
// 已删行 / 抹掉在途新增；排队 persist 以执行时最新编辑集发出，窗口关闭后由队尾写收敛。
let persistInFlight = false
let persistQueued = 0

function editsInFlight(): boolean {
  return persistInFlight || persistQueued > 0
}

function calibrateRows(next: ModelTiersView): void {
  rows.value = next.status === 'ok' ? next.tiers.map((tier) => ({ ...tier })) : []
}

/** 读回终态校准（改动即保存语义：盘上即唯一权威）：view 恒跟随事实；rows 整表覆盖仅在无在途编辑时执行。 */
function calibrate(next: ModelTiersView): void {
  view.value = next
  if (!editsInFlight()) calibrateRows(next)
}

async function load(): Promise<void> {
  try {
    calibrate((await transport.getModelTiers()).view)
    loadError.value = null
  } catch (e) {
    loadError.value = e instanceof Error ? e.message : String(e)
  }
}

onMounted(() => {
  void load()
})

// 多窗口/多视图同步（F17）：config.modelTiers 广播 → 整表校准
const unsubscribeTiers = transport.onModelTiers((payload) => calibrate(payload.view))
onUnmounted(unsubscribeTiers)

// ── 保存（改动即保存）：单飞锁 + 在途编辑合并（见下方 persist/drainSaves）────
// 同一时刻至多一个在途写；在途窗口内的编辑照常改 rows 并入队（persistQueued++），由
// drainSaves 逐个以「执行时」rows（最新编辑集）发出——不入队时快照、不以陈旧 reply
// calibrate 整表覆盖 rows（A-P1：会复活已删行 / 抹掉在途新增）。队尾写回包且无新入队
// 才整表校准 rows；失败回滚同样仅在「队尾写且无新入队」时执行——回滚不得抹掉在途编辑，
// 由后续排队写以最新编辑集重写；失败显式上报（ADR-0122 ⑧）。

// ── 保存（改动即保存）：单飞锁 + 在途编辑合并 ────────────────────────────
// 同一时刻至多一个在途写；在途窗口内的编辑照常改 rows 并入队（persistQueued++），由
// drainSaves 逐个以「执行时」rows（最新编辑集）发出——不入队时快照、不以陈旧 reply
// calibrate 整表覆盖 rows（A-P1：会复活已删行 / 抹掉在途新增）。队尾写回包且无新入队
// 才整表校准 rows；失败回滚同样仅在「队尾写且无新入队」时执行——回滚不得抹掉在途编辑，
// 由后续排队写以最新编辑集重写；失败显式上报（ADR-0122 ⑧）。

function persist(): Promise<void> {
  persistQueued += 1
  if (persistInFlight) return Promise.resolve()
  persistInFlight = true
  return drainSaves()
}

async function drainSaves(): Promise<void> {
  try {
    while (persistQueued > 0) {
      persistQueued -= 1
      try {
        const payload = rows.value.map(({ _thinkingOpen: _uiState, ...tier }) => tier)
        const next = (await transport.setModelTiers(payload)).view
        view.value = next
        if (persistQueued === 0) calibrateRows(next)
      } catch (e) {
        if (persistQueued === 0) {
          // 失败回滚：UI 回到最近持久化态（无乐观残留）；有排队编辑时跳过（不抹在途编辑）
          rows.value = (view.value?.tiers ?? []).map((tier) => ({ ...tier }))
        }
        toastError(t('settings.modelTiers.saveFailed', { reason: e instanceof Error ? e.message : String(e) }))
      }
    }
  } finally {
    persistInFlight = false
  }
}

// ── 行编辑（添加 / 删除 / 选模型 / 选思考等级）────────────────────────────

const adding = ref(false)
const addingName = ref('')
const addError = ref('')

function startAdd(): void {
  adding.value = true
  addingName.value = ''
  addError.value = ''
}

function cancelAdd(): void {
  adding.value = false
  addError.value = ''
}

function confirmAdd(): void {
  const id = addingName.value.trim()
  if (!MODEL_TIER_ID_PATTERN.test(id)) {
    // 界面错误提示 + 不调 RPC（B13：非法名保存 → 界面错误提示、文件不变）
    addError.value = t('settings.modelTiers.errNamePattern')
    return
  }
  if (rows.value.some((r) => r.id === id)) {
    addError.value = t('settings.modelTiers.errNameDuplicate', { id })
    return
  }
  rows.value = [...rows.value, { id, model: defaultModelForNewRow() }]
  adding.value = false
  addError.value = ''
  void persist()
}

/** 新行的模型缺省：全局默认模型 → 首个目录候选 → 空串（目录空环境的诚实失败路径：保存被 runtime 校验拒绝并回滚显式报错）。 */
function defaultModelForNewRow(): string {
  const first = settingsStore.models.value[0]
  return defaultModel.value || (first ? `${first.providerId}/${first.id}` : '')
}

function onDeleteRow(id: string): void {
  rows.value = rows.value.filter((r) => r.id !== id)
  void persist()
}

/** 模型选中（panel select 事件单 payload：{ modelId, provider }）：复合串回写 + 即存。 */
function onPickModel(row: TierRow, payload: { modelId: string; provider: ProviderId }): void {
  row.model = `${payload.provider}/${payload.modelId}`
  void persist()
}

// 行内思考弹层开合（单开：record = 当前开弹层的行；v-for 内多 Popover 不持每行布尔态）
const thinkingRowFor = ref<TierRow | null>(null)
function onThinkingOpen(row: TierRow, open: boolean): void {
  thinkingRowFor.value = open ? row : null
}

/** 思考等级选中：runtime value 映射后回写（清空语义 = 删除行重建，无改名同径的显式取舍）。 */
function onPickLevel(row: TierRow, option: ThinkingLevelOption): void {
  row.thinkingLevel = resolveThinkingValue(option.level, levelMapOf(row.model))
  thinkingRowFor.value = null
  void persist()
}

// ── 模型 / 思考等级展示派生（目录缺失 = 「模型不可用」纯展示，不阻止保存，F15 同径）──

const { defaultModel } = useModelPickerData()

/** 行内模型触发器 label：未选 = 「选择模型」；目录命中 = 显示名；查不到 = null（模板显示「模型不可用」）。 */
function modelLabelOf(row: TierRow): string | null {
  if (row.model === '') return t('settings.modelTiers.modelPickTitle')
  const exact = settingsStore.models.value.find((m) => `${m.providerId}/${m.id}` === row.model)
  if (exact) return exact.name ?? exact.id
  const bare = splitCompositeModelId(row.model).modelId
  if (bare === undefined) return null
  return settingsStore.models.value.find((m) => m.id === bare)?.name ?? null
}

/** 档位行思考等级显示：未设 = 「最高可用」（派发时该模型最高可用档）；已设 = runtime value 反查 UI label。 */
function levelLabelOf(row: TierRow): string {
  const key = levelKeyOf(row)
  if (!key) return t('settings.modelTiers.thinkingAuto')
  return getDisplayLabel(key, levelMapOf(row.model), t)
}

/** 已设 runtime value 的 UI key 反查（ThinkingLevelList 选中对勾定位；未设 = undefined 不高亮）。 */
function levelKeyOf(row: TierRow): ThinkingLevel | undefined {
  if (!row.thinkingLevel) return undefined
  return currentThinkingLevelKey(row.thinkingLevel, levelMapOf(row.model), supportedLevels(row.model))
}

function levelMapOf(modelRef: string): Record<string, string | null> | undefined {
  const { providerId, modelId } = splitCompositeModelId(modelRef)
  if (providerId === undefined || modelId === undefined) return undefined
  const provider = settingsStore.providers.value.find((p) => p.id === providerId)
  return provider?.models.find((m) => m.id === modelId)?.thinkingLevelMap ?? undefined
}

function supportedLevels(modelRef: string): string[] | undefined {
  return supportedLevelsOf(modelRef, settingsStore.providers.value)
}

// ── 当前会话覆盖状态（F11）＋ 存储说明 ────────────────────────────────────

const sessionStore = useSessionStore()
const { activeId } = storeToRefs(sessionStore)
const { status: sessionTiers, resetOverride: doResetOverride } = useModelTiersSessionStatus(activeId)

/** 徽标二态：来源由会话覆盖文件存在性派生（E24：不另建继承状态字段）。 */
const isSessionOverride = computed(() => sessionTiers.value.view?.source === 'session')

async function onResetOverride(): Promise<void> {
  try {
    await doResetOverride()
  } catch (e) {
    toastError(t('settings.modelTiers.saveFailed', { reason: e instanceof Error ? e.message : String(e) }))
  }
}

const storagePath = computed(() => view.value?.path ?? '')
</script>
