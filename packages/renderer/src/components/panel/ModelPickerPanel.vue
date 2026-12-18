<script setup lang="ts">
/**
 * ModelPickerPanel —— 模型选择表现层（可搜索 + 按 provider 分组的选中列表）。
 *
 * 架构审查 D4（scheduler-trigger-inversion §6.4）从 ModelSelectPopover 抽出的可复用列表体：
 * 搜索框 / provider 分组 / 两种空态（无候选 vs 搜索无结果）收在一处，四个模型选择面共用
 * （Composer / ProviderPage 经 ModelSelectPopover，ScheduleForm 直挂，settings pill 共用同一
 * ModelSelectPopover）。
 *
 * 边界（设计 §6.4）：本组件只负责「展示 + 选中」，数据源与所选语义由消费方提供——
 * - groups 已经是「未过滤的全量候选」（搜索过滤在组件内做），故可区分两种空态；
 * - modelValue 由消费方normalize（ModelSelectPopover 传裸 modelId，ScheduleForm 传原文 id）；
 * - 字符串 id → 展示名的映射责任在消费方（无 name 时展示 id 原文）。
 *
 * 布局容器由消费方决定（PopoverContent / 内联折叠区），本组件只渲染列表体自身。
 */
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Check } from '@lucide/vue'
import { splitCompositeModelId, type ProviderId } from '@taiji/shared'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'

export interface ModelPickerModel {
  id: string
  /** 展示名；缺省时展示 id 原文（映射责任在消费方，设计 §6.4） */
  name?: string
  /**
   * 路由条目此刻命中端点展示名（M3 联动，仅聚合组行携带）：数据侧按路由定义对当前坐标
   * 求值（evaluateRouteAt，事件驱动零定时器）。string = 命中端点名；null = 路由定义在但
   * 条件全不满足（此刻无命中）；缺省 = 非路由条目或路由视图未到位（标注零 DOM）。
   */
  hitEndpoint?: string | null
}

export interface ModelPickerGroup {
  /** provider 展示名（分组标题）；空串表示无分组标题（如无 provider 前缀的候选） */
  provider: string
  /**
   * 模型路由组标记（U6/D4 ①）：true = 聚合 provider 的路由条目组——分组标题改走
   * i18n 定稿键（数据侧 providerName 是 runtime 固定中文，en 用户须见英文文案），
   * 组内行尾渲染「路由」徽标（路由条目与物理模型可区分，GL2）。判别键由
   * model-picker-data 从 ModelInfo.aggregation 标记字段派生，本组件不自判。
   */
  aggregation?: boolean
  /**
   * provider 归属 id（点击事件随组上抛——同 short-id 多 provider 时被点行的归属以
   * 本字段为准，消费方不再按裸 id 全局反查首中，D3 顺带发现 7 歧义修复）。
   * 可选：自建分组且无 provider 语义的调用方（ScheduleForm 直挂）可缺省——消费方
   * 回退裸 id 反查。
   */
  providerId?: ProviderId
  models: ModelPickerModel[]
}

const props = withDefaults(defineProps<{
  /** 未过滤的全量候选分组（搜索过滤在本组件内） */
  groups: ModelPickerGroup[]
  /** 当前选中 id（消费方已 normalize；空串 = 无选中） */
  modelValue?: string
  /**
   * 当前选中的 provider 归属（可选——传入时高亮要求 id 与组 providerId 双匹配，
   * 同 short-id 多 provider 不再双行同亮；缺省按裸 id 匹配，现状行为不变）。
   * 仅作等值比较（选中值复合串拆段而来的未品牌串即可），不随事件回抛。
   */
  modelValueProviderId?: string
  /**
   * 全局默认模型（config.defaults.defaultModel，"provider/modelId" 复合串，与 selected
   * 同格式；空串/缺省 = 未配置，无行显示标签）。命中行（id + 组 providerId 双匹配，与
   * isRowSelected 同构）渲染行尾「默认」标签——demo .pt（ComposerBar 模型弹层行尾标签，
   * demo 对齐）；行名 flex-1 吸收剩余空间后标签紧贴行尾。
   * 自建分组无 provider 语义的消费方（ScheduleForm 直挂）不传 = 无标签，行为不变。
   */
  defaultModel?: string
  /** 候选池是否非空——区分「无候选」与「搜索无结果」两种空态（缺省从 groups 派生） */
  hasCandidates?: boolean
  /** 列表项 data-testid 前缀（消费方自定义，便于各自回归断言） */
  itemTestIdPrefix?: string
  /**
   * hover 选择（W3a，D2 模型聚合的 hover 切换）：开启时行 pointerenter 即上抛 hoverSelect；
   * 默认关闭——不传时行为与改动前逐字节一致（其他三个模型选择面不受影响）。
   */
  hoverSelect?: boolean
  /**
   * 身份键（sessionId / 子代理虚拟 id）：变化时重置键盘焦点行（activeKey）。
   * 弹层不随身份切换卸载时（消费方组件实例复用），旧身份的键盘高亮不得遗留到新身份。
   */
  identityKey?: string
}>(), {
  modelValue: '',
  modelValueProviderId: undefined,
  defaultModel: '',
  hasCandidates: undefined,
  itemTestIdPrefix: 'model-picker-item',
  hoverSelect: false,
  identityKey: undefined,
})

/** 行事件单 payload（id + 所属组 providerId——provider 归属单点随组上行；组无 providerId 时缺省） */
interface ModelPickPayload {
  id: string
  providerId?: ProviderId
}

const emit = defineEmits<{
  /** 选中项（id + 所属组 providerId） */
  'update:modelValue': [payload: ModelPickPayload]
  /** hover 过某行（仅 hoverSelect 开启时上抛；值未变的去重在消费方） */
  hoverSelect: [payload: ModelPickPayload]
}>()

const { t } = useI18n()
const query = ref('')

/** 候选池非空（区分两种空态）：显式 prop 优先，否则按 groups 派生 */
const hasAnyCandidate = computed(
  () => props.hasCandidates ?? props.groups.some((g) => g.models.length > 0),
)

/** 搜索过滤（name 优先、id 兜底；空分组不渲染） */
const filteredGroups = computed<ModelPickerGroup[]>(() => {
  const q = query.value.trim().toLowerCase()
  if (!q) return props.groups
  return props.groups
    .map((g) => ({
      ...g,
      models: g.models.filter((m) => (m.name ?? m.id).toLowerCase().includes(q) || m.id.toLowerCase().includes(q)),
    }))
    .filter((g) => g.models.length > 0)
})

/**
 * 键盘导航态（spec §4.5 / G16）：ArrowUp/Down 移动行高亮、Home/End 首尾、Enter 选当前
 * 高亮项（无高亮时选首项，搜索框内直接 Enter 选第一项）；Esc 由上层 Popover 关闭。
 * activeKey 仅表示键盘焦点行，不等同于「已选中」（选中仍 = 行尾 Check 显隐）。
 */
interface FlatModelRow {
  key: string
  model: ModelPickerModel
  group: ModelPickerGroup
}

const flatModels = computed<FlatModelRow[]>(() => {
  const out: FlatModelRow[] = []
  for (const group of filteredGroups.value) {
    for (const model of group.models) {
      out.push({ key: `${model.id}\u0000${group.providerId ?? group.provider}`, model, group })
    }
  }
  return out
})

const activeKey = ref<string | null>(null)

watch(query, () => {
  activeKey.value = null
})

watch(() => props.identityKey, () => {
  activeKey.value = null
})

function rowKey(model: ModelPickerModel, group: ModelPickerGroup): string {
  return `${model.id}\u0000${group.providerId ?? group.provider}`
}

function isRowActive(model: ModelPickerModel, group: ModelPickerGroup): boolean {
  return activeKey.value !== null && activeKey.value === rowKey(model, group)
}

function onKeydown(event: KeyboardEvent): void {
  const list = flatModels.value
  if (list.length === 0) return
  const currentIndex = activeKey.value === null ? -1 : list.findIndex((row) => row.key === activeKey.value)
  if (event.key === 'ArrowDown') {
    event.preventDefault()
    stepActive(list, currentIndex, +1)
    return
  }
  if (event.key === 'ArrowUp') {
    event.preventDefault()
    stepActive(list, currentIndex, -1)
    return
  }
  if (event.key === 'Home') {
    event.preventDefault()
    edgeActive(list, 'first')
    return
  }
  if (event.key === 'End') {
    event.preventDefault()
    edgeActive(list, 'last')
    return
  }
  if (event.key === 'Enter') {
    confirmActive(list, currentIndex, event)
  }
}

/** 逐行移动高亮（ArrowDown/Up）：未激活时向下落到首行 / 向上落到末行，越界钳位。 */
function stepActive(list: FlatModelRow[], currentIndex: number, delta: -1 | 1): void {
  const nextIndex = currentIndex < 0
    ? (delta === 1 ? 0 : list.length - 1)
    : Math.min(Math.max(currentIndex + delta, 0), list.length - 1)
  activeKey.value = list[nextIndex]?.key ?? null
}

/** 跳首尾行（Home/End）。 */
function edgeActive(list: FlatModelRow[], edge: 'first' | 'last'): void {
  const row = edge === 'first' ? list[0] : list[list.length - 1]
  activeKey.value = row?.key ?? null
}

/** Enter 确认：未激活时确认首行（无目标行时不消费事件，与拆分前语义一致）。 */
function confirmActive(list: FlatModelRow[], currentIndex: number, event: KeyboardEvent): void {
  const target = currentIndex >= 0 ? list[currentIndex] : list[0]
  if (!target) return
  event.preventDefault()
  onPick(target.model, target.group)
}

/** 行选中判定：传了 modelValueProviderId 时 id + 组归属双匹配（同 short-id 多
 *  provider 不双行同亮），否则按裸 id（现状语义）。 */
function isRowSelected(model: ModelPickerModel, group: ModelPickerGroup): boolean {
  if (model.id !== props.modelValue) return false
  return props.modelValueProviderId !== undefined ? group.providerId === props.modelValueProviderId : true
}

/** defaultModel 复合串拆段（"provider/modelId"，与 selected 同格式；无 '/' 时按裸 id 全局匹配） */
const defaultModelParts = computed<{ id: string; providerId?: string } | null>(() => {
  const v = props.defaultModel
  if (!v) return null
  const { providerId, modelId } = splitCompositeModelId(v)
  return { providerId, id: modelId }
})

/** 行默认判定：与 isRowSelected 同构的双匹配（同 short-id 多 provider 不双行标默认）。 */
function isDefaultModel(model: ModelPickerModel, group: ModelPickerGroup): boolean {
  const d = defaultModelParts.value
  if (!d || model.id !== d.id) return false
  return d.providerId !== undefined ? group.providerId === d.providerId : true
}

function onPick(model: ModelPickerModel, group: ModelPickerGroup): void {
  emit('update:modelValue', { id: model.id, ...(group.providerId !== undefined ? { providerId: group.providerId } : {}) })
}

/** 行 hover：仅 hoverSelect 开启时上抛（关闭时是空操作，DOM 形态不受影响） */
function onRowEnter(model: ModelPickerModel, group: ModelPickerGroup): void {
  if (props.hoverSelect) emit('hoverSelect', { id: model.id, ...(group.providerId !== undefined ? { providerId: group.providerId } : {}) })
}
</script>

<template>
  <div class="flex flex-col" data-testid="model-picker-panel" @keydown="onKeydown">
    <!-- 搜索（real 功能面：demo 模型弹层无搜索框；输入槽形态对齐 demo .tsearch——
         card-inset 凹陷底 + r-xs 圆角 + 8px 水平内边距 + fs-md 字号，M4c） -->
    <div class="border-b border-hairline p-1">
      <Input
        v-model="query"
        data-testid="model-picker-search"
        :placeholder="t('panel.modelSelect.searchPlaceholder')"
        class="h-7 rounded-[var(--radius-xs)] bg-bg-input px-2 text-[length:var(--text-xs)]"
      />
    </div>

    <!-- 分组列表（demo 行语言 = .pop-item：min-h 28 / 5px 8px 内边距 / r-sm 圆角 /
         fs-md 字号 / mid 字 hover 提 fg；max-h 滚动列表 real 独有，模型池可超一屏） -->
    <div class="max-h-[280px] overflow-y-auto" data-testid="model-picker-list">
      <!-- 分组 key 用 providerId（provider-instance-identity K6）：显示名作 key 时同名渠道
           （实例 × 同名 custom）撞 key 吞组；providerId 可选（ScheduleForm 直挂可缺省）
           故保留 || 回落语义（空串/缺省落 provider 名，再落无标题组）。 -->
      <div
        v-for="group in filteredGroups"
        :key="group.providerId || group.provider || '__ungrouped__'"
      >
        <!-- 标题文本已是标签投影产出（model-picker-data K4 ⑩，同名 `name (id)` 消歧）；
             testid + data-provider-id 供真机按 id 定位「这一组」（K7，同名组文本定位会撞）。 -->
        <div
          v-if="group.provider"
          data-testid="model-picker-group-title"
          :data-provider-id="group.providerId"
          class="px-2 pb-[4px] pt-[6px] font-mono text-[length:var(--text-3xs)] uppercase tracking-[0.08em] text-neutral-dim"
        >
          {{ group.aggregation ? t('panel.modelSelect.routeGroupTitle') : group.provider }}
        </div>
        <Button
          v-for="model in group.models"
          :key="model.id"
          variant="ghost"
          :data-testid="`${itemTestIdPrefix}-${model.id}`"
          class="flex min-h-[28px] w-full items-center gap-2 rounded-sm px-2 py-[5px] font-normal text-[length:var(--text-xs)] text-neutral-mid hover:bg-surface-hover hover:text-neutral-fg"
          :class="isRowActive(model, group) ? 'bg-surface-hover text-neutral-fg' : ''"
          @click="onPick(model, group)"
          @pointerenter="onRowEnter(model, group)"
          :data-active="isRowActive(model, group) ? 'true' : undefined"
        >
          <!-- 行名不截断（demo .pop-item white-space:nowrap，弹层宽随最长行增长；Button 基类自带 nowrap） -->
          <span class="flex-1 text-left">{{ model.name ?? model.id }}</span>
          <!-- 行尾「路由」徽标（U6/GL2：路由条目与物理模型可区分；随路由组整组渲染）。
               M3 联动：路由行尾附此刻命中端点名（routeHitNow）/ 无命中（routeNoHitNow）——
               数据侧求值注入（model-picker-data），本组件只呈现。
               口径限定（dmg-r1-1）：徽标是**条件维度**命中（时间窗 × 额度），不含 burnt 软避让——
               pi 侧选择层重排的状态在 pi session 的 virtual-model-state、renderer 无通道可见，
               burn 存活期内徽标可能与实际路由端点不一致（故文案用「条件命中 →」而非「路由 →」）。 -->
          <span
            v-if="group.aggregation"
            data-testid="model-picker-route-badge"
            class="shrink-0 font-mono text-[length:var(--text-3xs)] text-neutral-dim"
          >{{ model.hitEndpoint !== undefined && model.hitEndpoint !== null
            ? t('panel.modelSelect.routeHitNow', { name: model.hitEndpoint })
            : model.hitEndpoint === null
              ? t('panel.modelSelect.routeNoHitNow')
              : t('panel.modelSelect.routeBadge') }}</span>
          <!-- 行尾「默认」标签（demo .pt 四值口径：margin-left auto / font-mono / fs-xs /
               dim——fs-xs 在 real 字号链 = --text-3xs，demo tokens.css --text-3xs: var(--fs-xs)
               同名映射；行名 flex-1 吸收剩余空间后 ml-auto 无剩余可分，标签紧贴行尾）。
               命中判定 = defaultModel 双匹配，数据源语义见 defaultModel prop 注释。 -->
          <span
            v-if="isDefaultModel(model, group)"
            data-testid="model-picker-default-tag"
            class="ml-auto shrink-0 font-mono text-[length:var(--text-3xs)] text-neutral-dim"
          >{{ t('panel.modelSelect.defaultTag') }}</span>
          <!-- 选中指示 = 行尾对勾显隐（demo R3：弹层行不进选中范式，行无底/框/字色选中态） -->
          <Check
            class="size-[13px] shrink-0 opacity-0"
            :stroke-width="2.2"
            :class="isRowSelected(model, group) && 'opacity-100'"
          />
        </Button>
      </div>
      <!-- 空态区分：候选池为空 → 引导配置凭据；池有模型但搜索无结果 → 无匹配 -->
      <div
        v-if="filteredGroups.length === 0"
        data-testid="model-picker-empty"
        class="px-2 py-3 text-center text-[length:var(--text-xs)] text-neutral-dim"
      >
        {{ hasAnyCandidate ? t('panel.modelSelect.noMatch') : t('panel.modelSelect.noModel') }}
      </div>
    </div>
  </div>
</template>
