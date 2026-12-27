<!--
  WorkflowSetModelPopover —— 托盘「改模型」方案 B 双下拉浮卡（宽 352px，fixed 定位）。

  交互契约：
  - 两个下拉触发器并排一行，菜单在文档流内于字段行下方就地展开（底部取消/确认按钮不被遮盖）；
    选下拉项只改草稿不发 RPC，「确认修改」才经 store.runAction 派发 setModel。
  - 模型支持档位唯一权威 = listProviders 下发的 `supportedLevels`（pi getSupportedThinkingLevels
    同源产物，禁止前端从 thinkingLevelMap 反推）；归一（缺省/空 → 默认五档、非法值过滤、pi 全序）
    走 core `normalizeSupportedLevels` 单源，不在本组件另建档位派生。草稿模型不在目录
    （未拉到 / 不在已加载目录）时非默认档置灰仅默认可选。
  - 模型候选过滤/排序（provider/model 两级 enabled + scopedModels 白名单与序）走 shared
    `selectModelCandidates` 单源，与 runtime model 聚合同调一份。
  - ADR-0122 ⑨ 不乐观回显：pending 中全控件禁用且 Esc / 外点不关闭；成功才弹一次 info toast
    并关闭；失败保留浮卡与草稿，底部上方 inline 红字错误可改选重试。
-->
<template>
  <Teleport to="body">
    <div
      ref="cardRef"
      class="fixed z-[calc(var(--z-dialog)+1)] flex w-[352px] max-w-[calc(100vw-16px)] flex-col rounded-lg border border-border-strong bg-bg-elevated p-3 text-neutral-fg shadow-2 outline-none"
      :style="cardStyle"
      role="dialog"
      aria-modal="true"
      :aria-label="t('panel.workflowNext.setModelDialog.title')"
      tabindex="-1"
      data-testid="wf-set-model-popover"
      @pointerdown.stop
    >
      <div class="shrink-0">
        <h3 class="text-[length:var(--text-sm)] font-semibold text-neutral-fg">
          {{ t('panel.workflowNext.setModelDialog.title') }}
        </h3>
        <p class="mt-0.5 break-all font-mono text-[length:var(--text-2xs)] text-neutral-mid" data-testid="wf-set-model-current">
          {{ t('panel.workflowNext.setModelDialog.currentModel') }}：{{ currentModelText }}
        </p>
      </div>

      <div class="min-h-0 flex-1 overflow-y-auto pt-2">
        <div class="flex items-start gap-2">
          <!-- 左：模型选择 -->
          <div class="min-w-0 flex-1">
            <div class="mb-1 flex h-4 items-center justify-between gap-2 text-[length:var(--text-2xs)]">
              <span class="text-neutral-fg">{{ t('panel.workflowNext.setModelDialog.modelLabel') }}</span>
              <span class="min-w-0 truncate font-mono text-neutral-dim" :title="draftProvider" data-testid="wf-set-model-provider">
                {{ draftProvider }}
              </span>
            </div>
            <Button
              variant="secondary"
              size="dense"
              class="w-full justify-between gap-2 bg-bg-input px-2 text-[length:var(--text-xs)] font-normal"
              :class="{ 'border-accent': openMenu === 'model' }"
              :disabled="pending"
              :aria-expanded="openMenu === 'model'"
              :title="draftModelKey"
              data-testid="wf-set-model-trigger"
              @click="toggleMenu('model')"
            >
              <span class="min-w-0 truncate font-mono text-left">
                {{ draftModelId || t('panel.workflowNext.setModelDialog.modelPlaceholder') }}
              </span>
              <ChevronDown
                class="size-3 shrink-0 text-neutral-mid transition-transform"
                :class="{ 'rotate-180': openMenu === 'model' }"
                aria-hidden="true"
              />
            </Button>
          </div>

          <!-- 右：思考等级选择 -->
          <div class="w-[136px] shrink-0">
            <div class="mb-1 flex h-4 items-center text-[length:var(--text-2xs)] text-neutral-fg">
              <span>{{ t('panel.workflowNext.setModelDialog.levelLabel') }}</span>
            </div>
            <Button
              variant="secondary"
              size="dense"
              class="w-full justify-between gap-2 bg-bg-input px-2 text-[length:var(--text-xs)] font-normal"
              :class="{ 'border-accent': openMenu === 'level' }"
              :disabled="pending"
              :aria-expanded="openMenu === 'level'"
              data-testid="wf-set-model-level-trigger"
              @click="toggleMenu('level')"
            >
              <span class="min-w-0 truncate text-left">{{ draftLevelText }}</span>
              <ChevronDown
                class="size-3 shrink-0 text-neutral-mid transition-transform"
                :class="{ 'rotate-180': openMenu === 'level' }"
                aria-hidden="true"
              />
            </Button>
          </div>
        </div>

        <!-- 模型下拉菜单：文档流内展开，把下方按钮往下推而不遮挡 -->
        <div
          v-if="openMenu === 'model'"
          class="mt-2 rounded-md border border-border-strong bg-bg-input p-1"
          data-testid="wf-set-model-menu"
        >
          <div class="p-1 pb-1.5">
            <Input
              v-model="searchQuery"
              :placeholder="t('panel.workflowNext.setModelDialog.searchPlaceholder')"
              :disabled="pending"
              class="h-7 px-2 font-mono text-[length:var(--text-xs)]"
              data-testid="wf-set-model-search"
            />
          </div>
          <div v-if="providersError !== null" class="flex flex-col items-start gap-1.5 px-2 py-2" data-testid="wf-set-model-providers-error">
            <p class="break-words text-[length:var(--text-xs)] text-danger">{{ providersError }}</p>
            <Button
              variant="secondary"
              size="dense"
              :disabled="providersLoading || pending"
              data-testid="wf-set-model-providers-retry"
              @click="loadProviders(true)"
            >
              {{ t('panel.workflowNext.retry') }}
            </Button>
          </div>
          <p v-else-if="providersLoading" class="px-2 py-2 text-[length:var(--text-xs)] text-neutral-mid">
            {{ t('common.loading') }}
          </p>
          <div v-else class="max-h-44 overflow-y-auto">
            <Button
              v-for="opt in filteredModelOptions"
              :key="opt.key"
              variant="ghost"
              size="dense"
              class="h-8 w-full justify-between rounded-sm px-2 text-left font-mono text-[length:var(--text-xs)] font-normal text-neutral-fg"
              :class="{ 'bg-accent-soft text-accent': opt.provider === draftProvider && opt.modelId === draftModelId }"
              :disabled="pending"
              :data-testid="`wf-set-model-option-${opt.key}`"
              :data-value="opt.key"
              @click="selectModel(opt)"
            >
              <span class="min-w-0 truncate">{{ opt.key }}</span>
              <Check
                v-if="opt.provider === draftProvider && opt.modelId === draftModelId"
                class="size-3 shrink-0 text-accent"
                aria-hidden="true"
              />
            </Button>
            <p v-if="filteredModelOptions.length === 0" class="px-2 py-2 text-center text-[length:var(--text-xs)] text-neutral-dim">
              {{ t('panel.workflowNext.setModelDialog.modelEmpty') }}
            </p>
          </div>
        </div>

        <!-- 思考等级下拉菜单：第一项默认 + 7 档（未知支持集时非默认档置灰，默认恒可选） -->
        <div
          v-else-if="openMenu === 'level'"
          class="mt-2 rounded-md border border-border-strong bg-bg-input p-1"
          data-testid="wf-set-model-level-menu"
        >
          <div v-if="providersError !== null" class="flex flex-col items-start gap-1.5 px-2 py-1.5" data-testid="wf-set-model-level-providers-error">
            <p class="break-words text-[length:var(--text-xs)] text-danger">{{ providersError }}</p>
            <Button
              variant="secondary"
              size="dense"
              :disabled="providersLoading || pending"
              data-testid="wf-set-model-level-providers-retry"
              @click="loadProviders(true)"
            >
              {{ t('panel.workflowNext.retry') }}
            </Button>
          </div>
          <p
            v-else-if="providersLoading || !providersLoaded"
            class="px-2 py-1 text-[length:var(--text-2xs)] text-neutral-dim"
            data-testid="wf-set-model-level-loading"
          >
            {{ t('common.loading') }}
          </p>
          <Button
            variant="ghost"
            size="dense"
            class="h-8 w-full justify-between rounded-sm px-2 text-left text-[length:var(--text-xs)] font-normal text-neutral-fg"
            :class="{ 'bg-accent-soft text-accent': draftLevel === '' }"
            :disabled="pending"
            data-testid="wf-set-model-level-default"
            @click="selectLevel('')"
          >
            <span class="min-w-0 truncate">{{ t('panel.workflowNext.setModelDialog.levelDefaultOption') }}</span>
            <Check v-if="draftLevel === ''" class="size-3 shrink-0 text-accent" aria-hidden="true" />
          </Button>
          <Button
            v-for="opt in levelOptions"
            :key="opt.level"
            variant="ghost"
            size="dense"
            class="h-8 w-full justify-between rounded-sm px-2 text-left text-[length:var(--text-xs)] font-normal text-neutral-fg"
            :class="{ 'bg-accent-soft text-accent': draftLevel === opt.level }"
            :disabled="pending || !isLevelSupported(opt.level)"
            :data-testid="`wf-set-model-level-option-${opt.level}`"
            @click="selectLevel(opt.level)"
          >
            <span class="min-w-0 truncate">{{ formatThinkingText(opt.level, t) }}</span>
            <span
              v-if="providersLoaded && !providersLoading && !isLevelSupported(opt.level)"
              class="shrink-0 font-sans text-[length:var(--text-2xs)] text-neutral-dim"
            >
              {{ t('panel.workflowNext.setModelDialog.levelUnsupported') }}
            </span>
            <Check v-else-if="draftLevel === opt.level" class="size-3 shrink-0 text-accent" aria-hidden="true" />
          </Button>
        </div>

        <p v-if="levelWarn !== null" class="mt-2 text-[length:var(--text-xs)] text-warn" data-testid="wf-set-model-warn">
          {{ levelWarn }}
        </p>
        <p v-if="actionError !== null" class="mt-2 rounded-sm bg-danger-soft p-2 text-[length:var(--text-xs)] text-danger" data-testid="wf-set-model-error">
          {{ t('panel.workflowNext.opFailed', { error: actionError }) }}
        </p>
      </div>

      <div class="mt-2.5 flex shrink-0 items-center justify-between gap-2">
        <span class="min-w-0 truncate text-[length:var(--text-2xs)] text-neutral-dim" data-testid="wf-set-model-hint">
          {{ t(dirty ? 'panel.workflowNext.setModelDialog.hintChanged' : 'panel.workflowNext.setModelDialog.hintUnchanged') }}
        </span>
        <div class="flex shrink-0 items-center gap-1.5">
          <Button
            variant="secondary"
            size="dense"
            :disabled="pending"
            data-testid="wf-set-model-cancel"
            @click="emit('close')"
          >
            {{ t('panel.workflowNext.setModelDialog.cancel') }}
          </Button>
          <Button
            variant="default"
            size="dense"
            :disabled="!canConfirm"
            data-testid="wf-set-model-confirm"
            @click="confirmSelection"
          >
            <Loader2 v-if="pending" class="size-3 animate-spin" aria-hidden="true" />
            {{ t(pending ? 'panel.workflowNext.setModelDialog.confirming' : 'panel.workflowNext.setModelDialog.confirm') }}
          </Button>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, getCurrentInstance, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useEventListener } from '@vueuse/core'
import { useI18n } from 'vue-i18n'
import { Check, ChevronDown, Loader2 } from '@lucide/vue'
import type { ModelSelection } from '@taiji/shared/workflow-next'
import { selectModelCandidates } from '@taiji/shared'
import { getSettingsStore } from '@taiji/core'
import {
  THINKING_LEVELS,
  highestAvailableLevel,
  isThinkingLevel,
  normalizeSupportedLevels,
} from '@taiji/core/domain/composer/thinking-levels'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { config } from '@/api'
import { useToast } from '@/composables/useToast'
import {
  otherSurfaceYieldsEsc,
  registerModalSurface,
  surfaceRectOf,
} from '@/composables/features/app/modal-surface-registry'
import { useWorkflowNextStore } from '@/stores/workflow-next'
import {
  computeSetModelPopoverPosition,
  useWorkflowSetModelStore,
} from '@/stores/workflow-set-model'
import { effectiveRunModel, formatModelWithThinking, formatThinkingText, modelRefText, thinkingDisplayOf } from './workflow-model-display'

interface ModelOption {
  key: string
  provider: string
  modelId: string
  thinkingLevels: string[]
}

/** supportedLevels 归一单源 = core normalizeSupportedLevels（缺省/空 → 默认五档，非法值过滤，pi 全序） */
const MIN_CARD_MAX_HEIGHT = 160
const CARD_BOTTOM_MARGIN = 8

const props = defineProps<{
  sessionId: string
  runId: string
}>()
const emit = defineEmits<{ close: [] }>()

const { t } = useI18n()
const workflowNextStore = useWorkflowNextStore()
const popoverStore = useWorkflowSetModelStore()
const settingsStore = getSettingsStore()

const view = computed(() => workflowNextStore.runViewOf(props.sessionId, props.runId).value)
/** run 级当前生效模型 = override > initialModel > 最高 stepIndex 的 step.model（单源 helper） */
const currentModel = computed<ModelSelection | undefined>(() => {
  const v = view.value
  if (!v) return undefined
  return effectiveRunModel(v)
})
const providers = computed(() => settingsStore.providers.value)

const draftProvider = ref(currentModel.value?.provider ?? '')
const draftModelId = ref(currentModel.value?.modelId ?? '')
const draftLevel = ref(currentModel.value?.thinkingLevel ?? '')
// 上次同步快照：draft 仍等于快照说明用户未手动改过（含未加载时的空初值与 refresh 返回前的
// 「默认」点选），外部 currentModel 变化即跟随覆盖；draft 偏离快照则视为用户脏草稿不覆盖。
const draftSnapshot = (): string =>
  JSON.stringify([draftProvider.value, draftModelId.value, draftLevel.value])
let lastSyncedKey: string = draftSnapshot()

function syncDraftFrom(m: ModelSelection): void {
  draftProvider.value = m.provider
  draftModelId.value = m.modelId
  draftLevel.value = m.thinkingLevel ?? ''
  lastSyncedKey = draftSnapshot()
}

watch(currentModel, (m) => {
  if (!m || draftSnapshot() !== lastSyncedKey) return
  syncDraftFrom(m)
}, { immediate: true })
const openMenu = ref<'model' | 'level' | null>(null)
const searchQuery = ref('')
const levelWarn = ref<string | null>(null)
const actionError = ref<string | null>(null)
const pending = ref(false)

const modelOptions = ref<ModelOption[]>([])
const providersLoaded = ref(false)
const providersLoading = ref(false)
const providersError = ref<string | null>(null)

const levelOptions = THINKING_LEVELS

const draftModelKey = computed(() =>
  draftModelId.value ? `${draftProvider.value}/${draftModelId.value}` : '',
)

const currentModelText = computed(() => {
  const model = currentModel.value
  if (!model) return t('panel.workflowNext.setModelDialog.noModel')
  // 思考等级显示 resolved 值：settings store 目录命中直接派最高档；浮卡自身已拉到的
  // modelOptions 命中时也补查（settings store 可能尚未同步）；都未知才显示「默认」。
  const fromStore = thinkingDisplayOf(model, providers.value)
  if (fromStore !== undefined) {
    return `${modelRefText(model)} · ${formatThinkingText(fromStore, t)}`
  }
  const option = modelOptions.value.find(
    (o) => o.provider === model.provider && o.modelId === model.modelId,
  )
  if (option !== undefined) {
    return `${modelRefText(model)} · ${formatThinkingText(highestAvailableLevel(option.thinkingLevels), t)}`
  }
  return formatModelWithThinking(model, providers.value, t)
})

function levelPlainLabel(level: string): string {
  if (!isThinkingLevel(level)) return level
  const option = THINKING_LEVELS.find((item) => item.level === level)
  return option ? t(option.labelKey) : level
}

const draftLevelText = computed(() =>
  draftLevel.value ? formatThinkingText(draftLevel.value, t) : t('panel.workflowNext.setModelDialog.levelDefault'),
)

/**
 * 模型候选过滤/排序走 shared selectModelCandidates 单源（与 runtime model 聚合同调一份，含
 * 两级 enabled、scopedModels 白名单过滤与按序重排、`:thinkingLevel` 后缀归一）；档位可用集
 * 走 core normalizeSupportedLevels 单源（不经 thinkingLevelMap 影子推断，不再自建回落表）。
 */

const currentDraftOption = computed(
  () => modelOptions.value.find((o) => o.provider === draftProvider.value && o.modelId === draftModelId.value) ?? null,
)

function isLevelSupported(level: string): boolean {
  if (level === '') return true
  // 未选草稿模型 / 目录拉取中或未拉取 / 草稿模型不在目录：非默认档一律不伪装支持
  if (draftModelId.value === '') return false
  if (providersLoading.value || !providersLoaded.value) return false
  const option = currentDraftOption.value
  if (option === null) return false
  return option.thinkingLevels.includes(level)
}

const filteredModelOptions = computed(() => {
  const query = searchQuery.value.trim().toLowerCase()
  if (!query) return modelOptions.value
  return modelOptions.value.filter((opt) => opt.key.toLowerCase().includes(query))
})

const dirty = computed(() =>
  draftModelId.value !== '' && (
    draftProvider.value !== (currentModel.value?.provider ?? '')
    || draftModelId.value !== (currentModel.value?.modelId ?? '')
    || draftLevel.value !== (currentModel.value?.thinkingLevel ?? '')
  ),
)

const canConfirm = computed(() => dirty.value && !pending.value)

async function loadProviders(force = false): Promise<void> {
  if (providersLoading.value || (providersLoaded.value && !force)) return
  providersLoading.value = true
  providersError.value = null
  try {
    const { providers, scopedModels } = await config.listProviders()
    modelOptions.value = selectModelCandidates(providers, scopedModels).map(({ key, provider, model }) => ({
      key,
      provider: provider.id,
      modelId: model.id,
      thinkingLevels: normalizeSupportedLevels(model.supportedLevels),
    }))
    providersLoaded.value = true
  } catch (e) {
    providersError.value = e instanceof Error ? e.message : String(e)
  } finally {
    providersLoading.value = false
  }
}

function toggleMenu(menu: 'model' | 'level'): void {
  if (pending.value) return
  if (openMenu.value === menu) {
    openMenu.value = null
    return
  }
  openMenu.value = menu
  if (menu === 'model' || menu === 'level') void loadProviders()
}

function selectModel(opt: ModelOption): void {
  if (pending.value) return
  levelWarn.value = null
  if (draftLevel.value !== '' && !opt.thinkingLevels.includes(draftLevel.value)) {
    const previousLabel = levelPlainLabel(draftLevel.value)
    draftLevel.value = ''
    levelWarn.value = t('panel.workflowNext.setModelDialog.levelResetWarn', { level: previousLabel })
  }
  draftProvider.value = opt.provider
  draftModelId.value = opt.modelId
  openMenu.value = null
}

function selectLevel(level: string): void {
  if (pending.value) return
  if (level !== '' && !isLevelSupported(level)) return
  draftLevel.value = level
  // draftModelId 为空时点「默认」：已加载到 currentModel 则顺手补齐模型身份；尚未加载完
  // 则不改 draft（快照不变 = 非用户脏草稿，等 currentModel 到达后由快照逻辑回填，不卡死）。
  if (draftModelId.value === '' && currentModel.value) {
    draftProvider.value = currentModel.value.provider
    draftModelId.value = currentModel.value.modelId
  }
  levelWarn.value = null
  openMenu.value = null
}

async function confirmSelection(): Promise<void> {
  if (!canConfirm.value) return
  pending.value = true
  actionError.value = null
  const model: ModelSelection = {
    provider: draftProvider.value,
    modelId: draftModelId.value,
    ...(draftLevel.value !== '' ? { thinkingLevel: draftLevel.value } : {}),
  }
  try {
    await workflowNextStore.runAction(props.sessionId, 'setModel', props.runId, model)
    // 成功回执全链唯一一次：薄命令层对本命令已 skip toast，只在 RPC 真成功后弹
    useToast().info(t('shell.hostCommand.wfSetModelDone', { target: props.runId }), { sessionId: props.sessionId })
    emit('close')
  } catch (e) {
    actionError.value = e instanceof Error ? e.message : String(e)
  } finally {
    pending.value = false
  }
}

// ── 定位与外点 / Esc 关闭（pending 中禁关）──────────────────────────────────────

const cardRef = ref<HTMLElement | null>(null)
const position = ref({ left: 16, top: 16 })
const maxHeight = ref(window.innerHeight)

const cardStyle = computed(() => ({
  left: `${position.value.left}px`,
  top: `${position.value.top}px`,
  maxHeight: `${maxHeight.value}px`,
}))

function updatePosition(): void {
  const vw = window.innerWidth
  const vh = window.innerHeight
  const next = computeSetModelPopoverPosition(popoverStore.currentAnchorRect(), vw, vh)
  position.value = next
  maxHeight.value = Math.max(MIN_CARD_MAX_HEIGHT, vh - next.top - CARD_BOTTOM_MARGIN)
}

function onDocumentPointerDown(event: PointerEvent): void {
  if (pending.value) return
  const target = event.target
  if (!(target instanceof Node)) return
  if (cardRef.value?.contains(target)) return
  if (popoverStore.isTriggerTarget(target)) return
  emit('close')
}

function onWindowKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented) return
  if (otherSurfaceYieldsEsc('popover-content')) return
  event.preventDefault()
  if (pending.value) return
  emit('close')
}

const disposeSurfaceRegistration = registerModalSurface({
  surface: 'popover-content',
  key: `workflow-set-model-popover-${getCurrentInstance()?.uid ?? 0}`,
  isOpen: () => true,
  rect: () => surfaceRectOf(cardRef.value),
})

useEventListener(document, 'pointerdown', onDocumentPointerDown)
useEventListener(window, 'keydown', onWindowKeydown)
useEventListener(window, 'resize', updatePosition)
useEventListener(window, 'scroll', updatePosition, { capture: true })

onMounted(() => {
  void workflowNextStore.refresh(props.sessionId).catch(() => {})
  updatePosition()
  cardRef.value?.focus()
})

onBeforeUnmount(disposeSurfaceRegistration)
</script>
