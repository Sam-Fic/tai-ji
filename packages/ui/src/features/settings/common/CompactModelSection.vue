<template>
  <!--
    CompactModelSection —— 方案 A 精简展开体的模型区（catalog / custom / 实例统一入口）：
    - 头部一行：「模型」+ 总数 + 「+ 手动添加」开关（实例行 canAddModels=false 缺席）；
      右侧 actions 插槽（custom 的「模型发现」）+ 实时搜索框。
    - 三列 chip 网格：普通内置模型无徽章；官网直拉条目（discoveredFromCatalog / catalogFetched）
      显示「新」小字；catalog override 显示「自定义」小字；锁定钮、测试钮内嵌。
      超过 9 个（3 行）默认只预览前 9 个，下方一键展开全部/收起；搜索时展示全部匹配项（无硬截断）。
    - 可编辑 chip 支持移除、参数编辑抽屉（输入类型 / 上下文 / 思考策略）与 compat 编辑器展开，
      全部经 MODEL_LIST_DEPS_KEY 的 core 模型 CRUD module 读写（与 ModelListSection 同源同语义）。
  -->
  <div class="flex min-w-0 flex-col" data-testid="compact-model-section">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div class="flex items-baseline gap-2">
        <span class="text-[length:var(--text-xs)] font-semibold text-neutral-fg-2">{{ t('settings.providerEdit.modelLabel') }}</span>
        <span class="text-[length:var(--text-2xs)] tabular-nums text-neutral-dim">{{ totalCount }}</span>
        <Button
          v-if="canAddModels"
          variant="ghost"
          class="h-auto p-0 text-[length:var(--text-2xs)] text-accent hover:bg-transparent hover:underline"
          @click="$emit('update:showAddModel', !showAddModel)"
        >{{ showAddModel ? t('settings.providerEdit.collapse') : t('settings.providerEdit.manualAdd') }}</Button>
      </div>
      <div class="flex items-center gap-2">
        <slot name="actions" />
        <Input
          v-if="totalCount > 0"
          v-model="search"
          :placeholder="t('settings.providerEdit.modelSearchPlaceholder')"
          class="h-7 w-[160px] text-[length:var(--text-xs)]"
          data-testid="model-search-input"
        />
      </div>
    </div>

    <div v-if="showAddModel && canAddModels" class="mt-2 rounded-md bg-surface p-2.5" data-testid="compact-add-model-form">
      <div class="flex flex-wrap items-end gap-3">
        <div class="min-w-[140px] flex-1">
          <Label class="mb-1 block text-[length:var(--text-3xs)] text-neutral-mid">{{ t('settings.providerEdit.modelNameLabel') }}</Label>
          <Input v-model="deps.newModel.name" :placeholder="t('settings.providerEdit.modelNamePlaceholder')" class="h-8 text-[length:var(--text-xs)]" />
        </div>
        <div>
          <Label class="mb-1 block text-[length:var(--text-3xs)] text-neutral-mid">{{ t('settings.providerEdit.inputTypeLabel') }}</Label>
          <div class="flex h-8 gap-0.5 rounded-md bg-surface-2 p-0.5">
            <Button
              variant="ghost"
              class="h-full gap-1 rounded-sm px-2 text-[length:var(--text-3xs)] hover:bg-transparent [&_svg]:size-3"
              :class="deps.newModel.inputTypes.includes('text') ? 'bg-accent-soft text-accent' : 'text-neutral-mid hover:text-neutral-fg'"
              @click="deps.toggleNewInput('text')"
            ><FileText /> {{ t('settings.providerEdit.inputText') }}</Button>
            <Button
              variant="ghost"
              class="h-full gap-1 rounded-sm px-2 text-[length:var(--text-3xs)] hover:bg-transparent [&_svg]:size-3"
              :class="deps.newModel.inputTypes.includes('image') ? 'bg-accent-soft text-accent' : 'text-neutral-mid hover:text-neutral-fg'"
              @click="deps.toggleNewInput('image')"
            ><ImageIcon /> {{ t('settings.providerEdit.inputImage') }}</Button>
          </div>
        </div>
      </div>
      <div class="mt-2.5 flex flex-wrap items-end gap-3">
        <div>
          <Label class="mb-1 block text-[length:var(--text-3xs)] text-neutral-mid">{{ t('settings.providerEdit.contextLabel') }}</Label>
          <Select v-model="deps.newModel.contextWindow">
            <SelectTrigger class="h-8 w-[110px] px-2 text-[length:var(--text-2xs)]"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem v-for="o in ctxOptions" :key="o.value" :value="o.value">{{ o.label }}</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div>
          <Label class="mb-1 block text-[length:var(--text-3xs)] text-neutral-mid">{{ t('settings.providerEdit.thinkingLabel') }}</Label>
          <Select v-model="deps.newModel.thinking">
            <SelectTrigger class="h-8 w-[130px] px-1.5 py-0 text-[length:var(--text-2xs)]"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem v-for="s in thinkingStrategies" :key="s.key" :value="s.key">{{ t(s.labelKey) }}</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div>
          <Label class="mb-1 block text-[length:var(--text-3xs)] text-neutral-mid">{{ t('settings.providerEdit.reasoningLabel') }}</Label>
          <Switch
            :model-value="deps.newModel.reasoning"
            class="mt-[9px]"
            :aria-label="t('settings.providerEdit.reasoningLabel')"
            :title="t('settings.providerEdit.reasoningTitle')"
            @update:model-value="deps.newModel.reasoning = $event"
          />
        </div>
        <Button class="h-8 shrink-0 px-3 text-[length:var(--text-xs)]" @click="$emit('addModel')">{{ t('settings.providerEdit.addBtn') }}</Button>
      </div>
    </div>

    <div v-if="totalCount === 0" class="py-4 text-center text-[length:var(--text-xs)] text-neutral-dim">{{ t('settings.providerEdit.noModels') }}</div>
    <template v-else>
      <div v-if="visibleChips.length" class="mt-2 grid grid-cols-3 items-start gap-1.5" data-testid="compact-model-grid">
        <div
          v-for="c in visibleChips"
          :key="(c.readonly ? 'ro:' : 'ed:') + c.model.id"
          class="group flex min-w-0 flex-wrap items-center gap-1 rounded-md bg-surface-2 px-2 py-1 text-[length:var(--text-xs)]"
          :data-testid="c.readonly ? 'builtin-model-row' : 'compact-model-chip'"
          :data-model-id="c.model.id"
          :title="chipTitle(c.model)"
        >
          <!-- id span 最小宽度地板：chip 是窄网格列，可编辑行的徽章 + 图标钮会把 flex-1 span 压到单字符
               （2026-01 EOF 事故：min-w-0 使 span 在换行判定中虚构宽度为 0，永不触发 flex-wrap 换行）；
               地板让超宽时尾部图标钮换行、id 始终可读 -->
          <span class="min-w-16 flex-1 truncate font-medium text-neutral-fg">{{ c.model.id }}</span>
          <!-- 悬浮/键盘聚焦才展开的控制区：默认 max-w-0 让位给模型全名；用 overflow-hidden 而非 display:none
               （按钮保持可聚焦，group-focus-within 键盘同样可达；overflow-hidden 同时把 flex item 的
               min-width:auto 归零，max-w-0 才能真正压到 0 宽） -->
          <div class="flex min-w-0 max-w-0 items-center gap-1 overflow-hidden group-focus-within:max-w-none group-hover:max-w-none">
            <span
              v-if="c.readonly && c.model.discoveredFromCatalog"
              data-testid="model-badge-discovered"
              class="shrink-0 text-[length:var(--text-3xs)] font-medium text-accent"
              :title="t('settings.providerEdit.modelSourceDiscovered')"
            >{{ t('settings.providerEdit.modelNewTag') }}</span>
            <span
              v-else-if="c.readonly && c.model.catalogFetched"
              data-testid="model-badge-catalog-fetched"
              class="shrink-0 text-[length:var(--text-3xs)] font-medium text-accent"
              :title="t('settings.providerEdit.modelSourceDiscovered')"
            >{{ t('settings.providerEdit.modelNewTag') }}</span>
            <span
              v-else-if="!c.readonly && badgeText"
              data-testid="model-badge-custom"
              class="shrink-0 text-[length:var(--text-3xs)] text-neutral-dim"
            >{{ badgeText }}</span>

            <Button
              v-if="c.readonly && c.model.discoveredFromCatalog && canAddModels"
              variant="ghost"
              class="h-auto shrink-0 px-0 text-[length:var(--text-2xs)] text-accent hover:bg-transparent hover:underline"
              :title="t('settings.providerEdit.addDiscoveredHint')"
              :aria-label="t('settings.providerEdit.addDiscoveredHint')"
              data-testid="model-add-discovered-btn"
              @click.stop="emit('add-discovered', c.model)"
            >{{ t('settings.providerEdit.addDiscoveredBtn') }}</Button>

            <Button
              v-if="c.readonly && showBuiltinLock && !c.model.discoveredFromCatalog"
              variant="ghost"
              class="h-auto shrink-0 rounded-sm p-0.5 hover:bg-transparent [&_svg]:size-3"
              :class="isReadonlyLocked(c.model) ? 'text-accent' : 'text-neutral-dim opacity-60 hover:opacity-100'"
              data-testid="builtin-model-lock-toggle"
              :aria-label="isReadonlyLocked(c.model) ? t('settings.providerEdit.modelUnlockTitle') : t('settings.providerEdit.modelLockTitle')"
              :title="isReadonlyLocked(c.model) ? t('settings.providerEdit.modelUnlockTitle') : t('settings.providerEdit.modelLockTitle')"
              @click.stop="toggleReadonlyLock(c.model)"
            >
              <Lock v-if="isReadonlyLocked(c.model)" />
              <LockOpen v-else />
            </Button>

            <template v-if="!c.readonly">
              <Button
                variant="ghost"
                class="h-auto shrink-0 rounded-sm p-0.5 hover:bg-transparent [&_svg]:size-3"
                :class="c.model.userLocked ? 'text-accent' : 'text-neutral-dim opacity-50 hover:opacity-100'"
                data-testid="model-lock-toggle"
                :aria-label="c.model.userLocked ? t('settings.providerEdit.modelUnlockTitle') : t('settings.providerEdit.modelLockTitle')"
                :title="c.model.userLocked ? t('settings.providerEdit.modelUnlockTitle') : t('settings.providerEdit.modelLockTitle')"
                @click.stop="deps.toggleLocked(c.model)"
              >
                <Lock v-if="c.model.userLocked" />
                <LockOpen v-else />
              </Button>
              <Button
                variant="ghost"
                class="size-5 shrink-0 rounded-sm p-0 text-neutral-dim hover:bg-transparent hover:text-accent [&_svg]:size-3"
                :class="isParamsExpanded(c.model.id) ? 'text-accent' : ''"
                :aria-label="t('settings.providerEdit.modelParamsEdit')"
                :title="t('settings.providerEdit.modelParamsEdit')"
                data-testid="model-params-toggle"
                @click.stop="toggleParamsEditor(c.model.id)"
              >
                <Pencil />
              </Button>
              <Button
                variant="ghost"
                class="size-5 shrink-0 rounded-sm p-0 hover:bg-transparent [&_svg]:size-3"
                :class="isCompatExpanded(c.model.id) ? 'text-accent' : 'text-neutral-dim hover:text-accent'"
                :aria-label="t('settings.compat.title')"
                :title="t('settings.compat.title')"
                data-testid="model-compat-toggle"
                @click.stop="deps.toggleCompatExpand(c.model.id)"
              >
                <Settings2 />
              </Button>
              <Button
                variant="ghost"
                class="size-5 shrink-0 rounded-sm p-0 text-neutral-dim hover:bg-transparent hover:text-danger [&_svg]:size-3"
                :aria-label="t('settings.providerEdit.removeModel')"
                :title="t('settings.providerEdit.removeModel')"
                @click.stop="removeCompactModel(c.model.id)"
              >
                <X />
              </Button>
            </template>
          </div>
          <ModelTestButton :model-id="c.model.id" />
        </div>
      </div>
      <div v-else class="py-2 text-[length:var(--text-2xs)] text-neutral-dim">{{ t('settings.providerEdit.modelNoMatch') }}</div>

      <Button
        v-if="!searching && !showAll && filteredChips.length > COMPACT_PREVIEW_LIMIT"
        variant="ghost"
        class="mt-2 h-7 w-full justify-center text-[length:var(--text-2xs)] text-neutral-mid hover:text-neutral-fg"
        data-testid="models-show-more"
        @click="showAll = true"
      >
        <ChevronDown class="mr-1 size-3" />{{ t('settings.providerEdit.modelsShowMore', { count: filteredChips.length - COMPACT_PREVIEW_LIMIT }) }}
      </Button>
      <Button
        v-else-if="!searching && showAll && filteredChips.length > COMPACT_PREVIEW_LIMIT"
        variant="ghost"
        class="mt-2 h-7 w-full justify-center text-[length:var(--text-2xs)] text-neutral-mid hover:text-neutral-fg"
        data-testid="models-show-less"
        @click="showAll = false"
      >{{ t('settings.providerEdit.collapse') }}</Button>

      <div
        v-for="m in expandedEditorModels"
        :key="'panel-' + m.id"
        class="mt-2 flex flex-col gap-2 rounded-md bg-surface p-2.5 text-[length:var(--text-xs)]"
        data-testid="model-param-editor"
        :data-model-id="m.id"
      >
        <div v-if="isParamsExpanded(m.id)" class="flex flex-wrap items-end gap-2" data-testid="model-param-selects">
          <span class="min-w-0 max-w-[140px] truncate font-mono text-neutral-mid" :title="m.id">{{ m.id }}</span>
          <div class="flex items-center gap-1">
            <Button
              variant="ghost"
              class="h-7 rounded-sm border px-1.5 hover:bg-transparent [&_svg]:size-3"
              :class="m.input?.includes('text') ? 'border-accent bg-accent-soft text-accent' : 'border-border text-neutral-dim'"
              :title="t('settings.providerEdit.textInputTitle')"
              @click.stop="deps.toggleInput(m, 'text')"
            ><FileText /></Button>
            <Button
              variant="ghost"
              class="h-7 rounded-sm border px-1.5 hover:bg-transparent [&_svg]:size-3"
              :class="m.input?.includes('image') ? 'border-accent bg-accent-soft text-accent' : 'border-border text-neutral-dim'"
              :title="t('settings.providerEdit.imageInputTitle')"
              @click.stop="deps.toggleInput(m, 'image')"
            ><ImageIcon /></Button>
          </div>
          <Select
            :model-value="m.contextWindow"
            @update:model-value="onCtxSelect(m, $event)"
          >
            <SelectTrigger class="h-7 w-[88px] px-1.5 py-0 text-[length:var(--text-xs)]">
              <SelectValue placeholder="—" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem v-for="o in ctxOptions" :key="o.value" :value="o.value">{{ o.label }}</SelectItem>
            </SelectContent>
          </Select>
          <Select
            :model-value="deps.getStrategyFromMap(m.thinkingLevelMap)"
            @update:model-value="onStrategySelect(m, $event)"
          >
            <SelectTrigger class="h-7 w-[112px] px-1.5 py-0 text-[length:var(--text-xs)]">
              <SelectValue placeholder="—" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem v-for="s in thinkingStrategies" :key="s.key" :value="s.key">{{ t(s.labelKey) }}</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div v-if="isCompatExpanded(m.id)" class="pt-1">
          <CompatEditor
            :api="resolveApi(m.api)"
            :model-value="m.compat"
            @update:model-value="m.compat = $event"
          />
        </div>
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { Button, Input, Label, Select, SelectTrigger, SelectValue, SelectContent, SelectItem, Switch } from '@taiji/ui'
import { unref, computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { FileText, ImageIcon, X, Settings2, Lock, LockOpen, Pencil, ChevronDown } from '@lucide/vue'

import CompatEditor from '../compat/CompatEditor.vue'
import ModelTestButton from './ModelTestButton.vue'
import { CONTEXT_OPTIONS, THINKING_STRATEGIES, type LocalModel, type ThinkingStrategy } from '@taiji/core'
import { useModelListDeps } from '../injection-keys'

type CompactChip = { model: LocalModel; readonly: boolean }

/** 默认预览条数（3 列 × 3 行；一键展开全部，用户可展开故非硬截断） */
const COMPACT_PREVIEW_LIMIT = 9

const props = withDefaults(defineProps<{
  showAddModel: boolean
  /** override 来源小字（catalog 传「自定义」；custom 传空串不标） */
  badgeText?: string
  /** 只读模型集（catalog builtin / 实例模型；与可编辑 override 合并为同一网格） */
  readonlyModels?: LocalModel[]
  canAddModels?: boolean
  canEditModels?: boolean
  /** 只读 chip 是否显示锁定钮（catalog true；实例 false） */
  showBuiltinLock?: boolean
}>(), {
  badgeText: '',
  readonlyModels: () => [],
  canAddModels: true,
  canEditModels: true,
  showBuiltinLock: false,
})

const emit = defineEmits<{
  'update:showAddModel': [value: boolean]
  addModel: []
  'add-discovered': [model: LocalModel]
}>()

const deps = useModelListDeps()
const { t } = useI18n()

const ctxOptions = CONTEXT_OPTIONS
const thinkingStrategies = THINKING_STRATEGIES

const localModels = computed(() => unref(deps.localModels))
const providerApi = computed(() => unref(deps.providerApi))
const isCompatExpanded = (modelId: string): boolean => unref(deps.expandedCompat).has(modelId)
const resolveApi = (modelApi?: string): string | undefined => modelApi || providerApi.value

const onCtxSelect = (m: LocalModel, value: unknown): void => {
  if (typeof value !== 'number') return
  deps.updateCtx(m, value)
}
const onStrategySelect = (m: LocalModel, value: unknown): void => {
  if (typeof value !== 'string') return
  const strategy: ThinkingStrategy | undefined = thinkingStrategies.find((s) => s.key === value)?.key
  if (!strategy) return
  deps.pickStrategy(m, strategy)
}

const search = ref('')
const showAll = ref(false)
const expandedParamIds = ref<Set<string>>(new Set())

const searching = computed(() => search.value.trim().length > 0)
const localEditableModels = computed(() => (props.canEditModels ? localModels.value.filter((m) => m.source !== 'builtin') : []))
const allChips = computed<CompactChip[]>(() => {
  const edIds = new Set(localEditableModels.value.map((m) => m.id))
  const ro = props.readonlyModels.filter((m) => !edIds.has(m.id)).map((model) => ({ model, readonly: true }))
  const ed = localEditableModels.value.map((model) => ({ model, readonly: false }))
  return [...ro, ...ed]
})
const totalCount = computed(() => allChips.value.length)
const filteredChips = computed<CompactChip[]>(() => {
  const q = search.value.trim().toLowerCase()
  if (!q) return allChips.value
  return allChips.value.filter((c) => c.model.id.toLowerCase().includes(q) || (c.model.name ?? '').toLowerCase().includes(q))
})
const visibleChips = computed<CompactChip[]>(() => (
  searching.value || showAll.value
    ? filteredChips.value
    : filteredChips.value.slice(0, COMPACT_PREVIEW_LIMIT)
))

function chipTitle(m: LocalModel): string {
  return m.contextWindow ? `${m.id} · ${m.contextWindow}` : m.id
}
function isReadonlyLocked(m: LocalModel): boolean {
  const staged = localModels.value.find((x) => x.id === m.id)
  return (staged?.userLocked ?? m.userLocked) === true
}
function toggleReadonlyLock(m: LocalModel): void {
  deps.toggleLocked(m)
}
function removeCompactModel(id: string): void {
  const idx = localModels.value.findIndex((x) => x.id === id)
  if (idx !== -1) deps.removeModel(idx)
}
function isParamsExpanded(id: string): boolean {
  return expandedParamIds.value.has(id)
}
function toggleParamsEditor(id: string): void {
  const next = new Set(expandedParamIds.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  expandedParamIds.value = next
}
const expandedEditorModels = computed<LocalModel[]>(() => (
  localEditableModels.value.filter((m) => isParamsExpanded(m.id) || isCompatExpanded(m.id))
))
</script>
