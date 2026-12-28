<template>
  <!--
    provider 实体行卡（从 ProviderPage 拆出，纯结构重构、行为零变化）。
    行头 demo .prow 形态：状态点 → 启用开关 → 名称(点击展开就地编辑) → 认证徽章 → 默认 pill
    → 模型数 → dirty 徽章 → 删除 → chevron。展开体 = ProviderEditBody（就地编辑）。
    状态全由父组件下发（真值在 settings store / 手风琴 guard / oauth 状态机，均在 ProviderPage
    单实例持有），本组件纯受控展示 + 动作上抛，不做 v-model——enabled 等值经父侧乐观更新链路回写，
    行卡不是真值源。新建态合成行（isNew）无开关/状态点/徽章/默认 pill/计数/删除。

    插件来源扩展（provider-plugin-access D2/D5/D10）：pluginInfo 非空 = 插件来源条目——
    展开体内含凭据状态行（插件上报，未上报零 DOM——D5/S5）、条目底部 detail-extra 插件
    渲染区（挂载位 global:provider.detail-extra）与「重新授权」「更新插件」宿主动作。
  -->
  <div
    data-testid="provider-card"
    :data-provider-id="provider.id"
    class="rounded-md bg-surface p-[12px_14px] hover:bg-surface-hover"
  >
    <!-- 行头（demo .prow：状态点/开关/名称/徽标/计数/删除/chevron，gap 12px） -->
    <div class="flex min-w-0 items-center gap-3">
      <span
        v-if="!isNew"
        class="size-[7px] shrink-0 rounded-full"
        :class="statusDot(provider.status)"
      />

      <!-- 启用开关（名称左侧）。新建态无开关；K8 未配置定义行无开关（builtinDefinitionRow：
           门控恒拉回 enabled=false，开关是点了回弹的无效动作；填 key 后同行转正即恢复）。
           aria-label 用展示名（P-c07-3：与行名同一身份——同名行时读屏听到的名字必须可辨，
           原始 name 无消歧后缀） -->
      <Switch
        v-if="!isNew && !provider.builtinDefinitionRow"
        :model-value="provider.enabled"
        class="shrink-0"
        :disabled="toggling"
        :aria-label="`${displayName ?? provider.name} ${t('settings.provider.colEnabled')}`"
        @click.stop
        @update:model-value="emit('toggle-enabled', $event)"
      />

      <!-- 供应商名称（点击展开/收起就地编辑；demo .pname = 14px / fw-mid / neutral-fg）。
           实例行（provider-instances 设计）同样可展开：编辑体保存走实例更新 RPC
           （config.providerInstances.update，core form module 按 kind 分流），不进 setProvider -->
      <span
        class="flex-1 truncate text-[length:var(--text-base)] font-semibold text-neutral-fg"
        :class="rowExpandable ? 'cursor-pointer' : ''"
        :role="rowExpandable ? 'button' : undefined"
        :aria-expanded="rowExpandable ? expanded : undefined"
        @click="rowExpandable && emit('toggle', provider.id)"
      >{{ isNew ? t('settings.provider.newProvider') : (displayName ?? provider.name) }}</span>

      <!-- 实例标识徽章（provider-instances 设计：instanceOf 关系可见，与 base 行并存可辨）。
           首实例（id = instanceOf，base 行不存在、自身即该渠道唯一行）不展示——关系退化，
           徽标是纯噪音；递增序号实例才承载「谁的实例」信息 -->
      <span
        v-if="!isNew && isInstance && instanceOfName !== undefined && provider.id !== provider.instanceOf"
        data-testid="provider-instance-badge"
        class="inline-flex h-[18px] shrink-0 items-center rounded-full border border-border bg-surface-2 px-[7px] text-[length:var(--text-2xs)] font-semibold text-neutral-mid"
      >{{ t('settings.provider.instanceBadge', { base: instanceOfName }) }}</span>

      <!-- 插件来源标记（D1 终态样例「WorkBuddy · 插件」：来源类型在列表可辨） -->
      <span
        v-if="!isNew && pluginInfo"
        data-testid="provider-plugin-badge"
        class="inline-flex h-[18px] shrink-0 items-center rounded-full bg-accent-soft px-[7px] text-[length:var(--text-2xs)] font-semibold text-accent"
      >{{ t('pluginProvider.row.pluginBadge') }}</span>

      <!-- 认证方式徽章（demo .tag 形态：h18 / px7 / 圆角 999 / text-2xs / fw-mid；配色读 provider-badge） -->
      <span
        v-if="!isNew"
        data-testid="provider-auth-badge"
        class="inline-flex h-[18px] shrink-0 items-center rounded-full px-[7px] text-[length:var(--text-2xs)] font-semibold"
        :class="authBadgeClass(provider)"
      >{{ t(`settings.provider.builtinTemplate.authBadge.${authBadgeTextKey(provider)}`) }}</span>

      <!-- 默认供应商 pill（P2：可点击 → 弹模型选择，选中后 config.setDefaultModel；demo .tag.ok 形态） -->
      <ModelSelectPopover
        v-if="!isNew && isDefault"
        :selected="defaultModel"
        :provider-filter="[provider.id]"
        @select="emit('set-default', $event)"
      >
        <template #trigger>
          <PopoverTrigger as-child>
            <Button
              variant="ghost"
              class="h-[18px] shrink-0 rounded-full bg-accent-soft px-[7px] py-0 text-[length:var(--text-2xs)] font-semibold text-accent hover:bg-accent-soft"
              :title="t('panel.modelSelect.switchModel')"
              data-testid="provider-default-pill"
            >{{ t('settings.provider.defaultPill') }}</Button>
          </PopoverTrigger>
        </template>
      </ModelSelectPopover>

      <span v-if="!isNew" class="shrink-0 text-[length:var(--text-xs)] text-neutral-fg-2">{{ t('settings.provider.modelsCount', { count: provider.models.length }) }}</span>

      <!-- 路由引用摘要（provider-aggregation U5 补呈现 · 外部 spec §6.3：认证徽章/模型数之外的
           第三段摘要；routeCount 按路由去重口径由 shared 投影单点保证。routeRefs 缺席 = 引用
           数据未到位（首拉中/失败），零 DOM 不渲染「未参与路由」错态 -->
      <span
        v-if="!isNew && routeRefs"
        data-testid="provider-route-ref-summary"
        class="shrink-0 text-[length:var(--text-xs)] text-neutral-fg-2"
      >{{ routeRefs.routeCount > 0
        ? t('settings.provider.routeRefCount', { count: routeRefs.routeCount })
        : t('settings.provider.routeRefNone') }}</span>

      <!-- dirty 徽章（展开编辑且有未保存改动时） -->
      <span
        v-if="expanded && dirty"
        data-testid="provider-dirty-badge"
        class="flex shrink-0 items-center gap-1 rounded-full bg-warn-soft px-2 py-0.5 text-[length:var(--text-3xs)] font-semibold text-warn"
      >
        <span class="size-1.5 rounded-full bg-warn" />
        {{ t('settings.provider.unsavedBadge') }}
      </span>

      <span class="flex-1" />

      <!-- 模型目录最后刷新时间 + 手动刷新紧凑组（方案 B：行头模型数/路由摘要后、删除前，不另占整行） -->
      <div v-if="!isNew" class="flex shrink-0 items-center gap-1.5">
        <span
          class="whitespace-nowrap text-[length:var(--text-2xs)] tabular-nums text-neutral-dim"
          :title="lastRefreshTitle"
          data-testid="provider-models-refreshed-at"
        >{{ lastRefreshText }}</span>
        <Button
          variant="ghost"
          class="h-[28px] w-[28px] shrink-0 rounded-md p-0 text-neutral-mid hover:bg-surface-hover hover:text-neutral-fg [&_svg]:size-[14px]"
          :disabled="modelRefresh?.loading === true"
          :title="modelRefresh?.loading ? t('settings.provider.modelsRefreshing') : t('settings.provider.refreshModelsTitle')"
          :aria-label="t('settings.provider.refreshModelsTitle')"
          data-testid="provider-refresh-models-btn"
          @click.stop="emit('refresh-models', provider.id)"
        >
          <RefreshCw :class="modelRefresh?.loading ? 'animate-spin' : ''" />
        </Button>
      </div>

      <!-- 删除按钮（demo .btn.icon.danger-hover：28px 方钮 / neutral-mid / hover danger；
           wave4 TC5：title 按差异收窄——catalog=移除/custom=删除）。K8 未配置定义行无删除
           （builtinDefinitionRow：定义行是目录占位非用户资产，未配置时无可清凭据、移除后
           行仍在——点了没反应；填 key 后同行转正即恢复） -->
      <Button
        v-if="!isNew && !provider.builtinDefinitionRow"
        variant="ghost"
        class="h-[28px] w-[28px] shrink-0 rounded-md p-0 text-neutral-mid hover:bg-surface-hover hover:text-danger [&_svg]:size-[14px]"
        :title="provider.kind === 'catalog' ? t('settings.provider.removeTitle') : t('settings.provider.deleteTitle')"
        :data-testid="provider.kind === 'catalog' ? 'provider-remove-btn' : 'provider-delete-btn'"
        @click.stop="emit('remove', provider)"
      >
        <Trash2 />
      </Button>

      <!-- 展开指示（demo：chevron-down 14px mid，收窄 -90°，展开归位） -->
      <ChevronDown
        v-if="rowExpandable"
        class="size-[14px] shrink-0 text-neutral-mid transition-transform duration-[var(--duration-fast)]"
        :class="expanded ? '' : '-rotate-90'"
      />
    </div>

    <!-- 手动模型刷新结果反馈（成功新增/已最新用 accent 灰度系、失败 danger；无定时清除，下次刷新重置）。
         失败不覆盖上方最后刷新时间——时间戳真值只来自 settingsStore 的 modelCatalogRefreshedAt。 -->
    <div
      v-if="!isNew && (modelRefresh?.error || modelRefresh?.notice)"
      class="mt-[6px] flex items-center gap-1.5 text-[length:var(--text-2xs)]"
      :class="modelRefresh?.error ? 'text-danger' : 'text-accent'"
      :data-state="modelRefresh?.error ? 'error' : 'notice'"
      data-testid="provider-models-refresh-feedback"
    >
      <AlertCircle v-if="modelRefresh?.error" class="size-3 shrink-0" />
      <Check v-else class="size-3 shrink-0" />
      <span class="truncate" :title="modelRefresh?.error ?? modelRefresh?.notice">{{ modelRefresh?.error ?? modelRefresh?.notice }}</span>
    </div>

    <!-- 展开就地编辑体（R4；demo 展开体 = 行内 border-top hairline + pt 12px）。
         B-1：OAuth 态经 props/事件接线（useProviderOAuth 单实例在 ProviderPage 侧，事件
         上抛由页面驱动共享状态机——无双 listener）。实例行渲染同一编辑体：ProviderEditBody
         按 kind 收窄（无 OAuth 切换 / 模型发现 / override 编辑），保存由 core form module
         分流到 config.providerInstances.update——实例写路径仍不进 setProvider -->
    <div v-if="expanded" class="mt-[4px] border-t border-hairline pt-[12px]" data-testid="provider-expand-body">
      <!-- 插件凭据状态行（D5/S17：插件上报的展示映射；undefined = 未上报 → 零 DOM，
           宿主不猜测凭据状态、不显示任何失效标记——S5 负面断言对象） -->
      <div
        v-if="credentialStatus"
        data-testid="provider-plugin-status"
        class="mb-[8px] flex items-center gap-1.5 text-[length:var(--text-xs)]"
        :class="credentialStatus.state === 'valid' ? 'text-success' : 'text-warn'"
      >
        <span
          class="size-[7px] shrink-0 rounded-full"
          :class="credentialStatus.state === 'valid' ? 'bg-success' : 'bg-warn'"
        />
        <span class="truncate">{{ credentialStatus.message ?? (credentialStatus.state === 'valid' ? t('pluginProvider.status.fallbackValid') : t('pluginProvider.status.fallbackInvalid')) }}</span>
      </div>

      <ProviderEditBody
        :provider="isNew ? null : provider"
        :oauth-present="oauthPresent"
        :oauth-supported="oauthSupported"
        :quota-presets="quotaPresets"
        @dirty-change="emit('dirty-change', $event)"
        @saved="emit('saved', $event)"
        @cancel="emit('cancel')"
        @oauth-login="emit('oauth-login')"
        @oauth-logout="emit('oauth-logout')"
      />

      <!-- 路由引用区（provider-aggregation U5 补呈现 · 外部 spec §6.4）：每引用端点一枚 chip
           「模型简称 · 第 N 顺位」，点击跳模型路由页定位端点（open-route-ref 上抛页面带
           RoutePageFocus）；无引用显示空文案。位置在编辑体之后、插件扩展区之前——引用态属
           接入页核心语义，插件扩展是来源附加层。routeRefs 缺席 = 数据未到位，整区零 DOM -->
      <div
        v-if="routeRefs"
        class="mt-[12px] border-t border-hairline pt-[12px]"
        data-testid="provider-route-ref-section"
      >
        <p class="mb-[8px] text-[length:var(--text-2xs)] font-semibold text-neutral-mid">{{ t('settings.provider.routeRefTitle') }}</p>
        <div v-if="routeRefs.refs.length > 0" class="flex flex-wrap items-center gap-1.5">
          <Button
            v-for="r in routeRefs.refs"
            :key="`${r.routeId}/${r.memberId}`"
            variant="secondary"
            size="dense"
            class="gap-1 rounded-full"
            data-testid="provider-route-ref-chip"
            :title="t('settings.provider.routeRefTitle')"
            @click.stop="emit('open-route-ref', { routeId: r.routeId, memberId: r.memberId })"
          >{{ r.routeName }} · {{ t('settings.provider.routeRefPosition', { position: r.memberIndex + 1 }) }}</Button>
        </div>
        <p
          v-else
          class="text-[length:var(--text-2xs)] text-neutral-dim"
          data-testid="provider-route-ref-empty"
        >{{ t('settings.provider.routeRefEmpty') }}</p>
      </div>

      <!-- 插件来源条目扩展（D2/D5/D10）：宿主区（上）与插件渲染区（下）两区边界清晰、
           无字段重叠（S6）——detail-extra 为挂载位容器（无树时零 DOM，不占布局）。 -->
      <template v-if="pluginInfo">
        <div class="mt-[12px] border-t border-hairline pt-[12px]" data-testid="provider-detail-extra-boundary">
          <p class="mb-[8px] text-[length:var(--text-2xs)] font-semibold text-neutral-mid">{{ t('pluginProvider.detailExtra.title') }}</p>
          <ViewHost
            :scope="{ kind: 'global', mountId: DETAIL_EXTRA_MOUNT_ID, pluginId: pluginInfo.pluginId }"
            :view-id="DETAIL_EXTRA_VIEW_ID"
            :title="t('pluginProvider.detailExtra.title')"
            empty="hidden"
          />
        </div>

        <!-- 宿主常驻动作（D5：重新授权按钮不判断是否失效，常驻；S26：更新插件次级动作） -->
        <div class="mt-[12px] flex items-center justify-end gap-2">
          <Button
            v-if="pluginInfo.updateAvailable"
            variant="ghost"
            size="sm"
            data-testid="provider-update-plugin-btn"
            @click.stop="emit('update-plugin', provider.id)"
          >{{ t('pluginProvider.actions.updatePlugin') }}</Button>
          <Button
            variant="secondary"
            size="sm"
            data-testid="provider-reauthorize-btn"
            @click.stop="emit('reauthorize', provider.id)"
          >{{ t('pluginProvider.actions.reauthorize') }}</Button>
        </div>
      </template>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, inject, provide, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { AlertCircle, Check, ChevronDown, RefreshCw, Trash2 } from '@lucide/vue'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { PopoverTrigger } from '@/components/ui/popover'
import ModelSelectPopover from '@/components/panel/ModelSelectPopover.vue'
import { ProviderEditBody } from '@taiji/ui/features/settings'
import { VIEW_HOST_SOURCE_KEY, ViewHost } from '@taiji/ui/extension-host'
import { ACTION_EXECUTOR_KEY, UI_EVENT_SENDER_KEY } from '@taiji/ui/rendering-protocol'
import type { AggregationProviderRouteRefs, PluginViewScope, ProviderId, ProviderInfo, ProviderStatus, QuotaPreset } from '@taiji/shared'
import { authBadgeClass, authBadgeTextKey } from './provider-badge'
import { formatModelCatalogRefreshedAt, formatModelRefreshFullTime } from './model-refresh-time'
import { createPluginActionExecutor, createPluginUiEventSender, type CredentialStatusPayload, type PluginEntryInfo } from './PluginProviderSource'

/** 条目扩展区挂载位 id（core bootstrap 注册 + 本组件消费，同字面量即约定）。 */
const DETAIL_EXTRA_MOUNT_ID = 'provider.detail-extra'
/** 条目扩展区主视图 viewId 约定 = 挂载位 id（插件推树时用同名 viewId；跨仓契约）。 */
const DETAIL_EXTRA_VIEW_ID = DETAIL_EXTRA_MOUNT_ID

const props = defineProps<{
  /** 该行的 provider 数据（新建态为父侧合成行 sentinel） */
  provider: ProviderInfo
  /** 新建态合成行：无开关/状态点/徽章/默认 pill/计数/删除（原 p.id !== NEW_ID 分支） */
  isNew: boolean
  /** 该行展开（expandedId === provider.id） */
  expanded: boolean
  /** 当前展开 body 的 dirty 态（徽章显示判据 = expanded && dirty） */
  dirty: boolean
  /** 该行是默认供应商（defaultProviderId === provider.id → 默认 pill） */
  isDefault: boolean
  /** 当前默认模型复合 id（默认 pill 的 ModelSelectPopover selected；undefined → 组件默认空串） */
  defaultModel?: string
  /** 启用开关 in-flight（防双击，父侧 toggling 集合含该 id） */
  toggling: boolean
  /** 手动模型列表刷新行状态（loading 旋转防连点；error/notice 行内反馈；undefined = 尚未触发） */
  modelRefresh?: { loading?: boolean; error?: string; notice?: string }
  /** OAuth presence 三态（undefined=未查询/查询失败，见 useProviderOAuth） */
  oauthPresent?: boolean
  /** 该 provider 支持 OAuth 登录（父侧按 builtinProviders 模板判定） */
  oauthSupported: boolean
  /** quota presets（settings store 快照，透传 ProviderEditBody 匹配展示；undefined → 编辑体回落编译期基线） */
  quotaPresets?: QuotaPreset[]
  /** 插件来源条目信息（undefined = 非插件条目，无扩展区/状态行/宿主动作） */
  pluginInfo?: PluginEntryInfo
  /** 插件上报的凭据状态（undefined = 未上报/未拉取 → 无任何标记，D5/S5） */
  credentialStatus?: CredentialStatusPayload
  /** 该渠道的路由引用投影（provider-aggregation U5 补呈现 · spec §6.3 行摘要 / §6.4 引用区；
   *  undefined = 引用数据未到位（首拉中/失败）→ 两处呈现整体零 DOM，不渲染错态） */
  routeRefs?: AggregationProviderRouteRefs
  /** 实例行 base 展示名（provider-instances 设计：instanceOf 徽标文案用；非实例行恒 undefined） */
  instanceOfName?: string
  /**
   * 行名标签（provider-instance-identity K4①/K3）：buildProviderLabelIndex 对全量列表现算
   * 后按行下发（唯一名 = 原始 name、同名 = `name (id)`、空白名 = id）。undefined = 索引
   * 未下发（回退 provider.name 原值）——仅组件独立复用态；父页正常链路恒有值。编辑体
   * 名称输入框仍绑原始 provider.name，标签不进表单。
   */
  displayName?: string
}>()

const emit = defineEmits<{
  /** 行头名称点击 → 展开/收起（payload = provider id；父侧 useAccordionGuard 做 dirty 检查） */
  toggle: [id: string]
  /** 启用开关拨动 → 父侧 useApiKeyAutoEnable 乐观更新 + 持久化 */
  'toggle-enabled': [enabled: boolean]
  /** 行头刷新按钮点击 → 父页强制拉取该 provider（支持实例行 id）最新模型列表 */
  'refresh-models': [providerId: ProviderId]
  /** 默认 pill 选模型（payload 透传 ModelSelectPopover select）→ setDefaultModel */
  'set-default': [payload: { modelId: string; provider: ProviderId }]
  /** 删除/移除按钮点击（父侧弹 ConfirmDialog 二次确认） */
  remove: [provider: ProviderInfo]
  /** ProviderEditBody dirty 状态上抛（父侧展开切换检查用） */
  'dirty-change': [value: boolean]
  /** ProviderEditBody 保存成功上抛（payload 原样透传：wroteApiKey / quotaAutoEnabled） */
  saved: [payload?: { wroteApiKey: boolean; quotaAutoEnabled?: boolean }]
  /** ProviderEditBody 取消上抛 */
  cancel: []
  /** ProviderEditBody OAuth 登录上抛（父侧驱动共享状态机） */
  'oauth-login': []
  /** ProviderEditBody OAuth 退出上抛（父侧移除 auth.json 凭证并刷新 presence） */
  'oauth-logout': []
  /** 「重新授权」点击（D5：展开 provider.authorize 挂载位，payload = provider id） */
  reauthorize: [providerId: string]
  /** 「更新插件」点击（S26：两段式安装链重跑，payload = provider id） */
  'update-plugin': [providerId: string]
  /** 路由引用 chip 点击（U5 补呈现 · spec §6.4 跳转）：父页带 RoutePageFocus 上抛 SettingsModal */
  'open-route-ref': [focus: { routeId: string; memberId: string }]
}>()

const { t } = useI18n()

/** 实例行（provider-instances 设计）：行动作 = 启停 / 删除 / 展开编辑（均走实例 RPC） */
const isInstance = computed(() => props.provider.kind === 'instance')
/** 名称可点展开（新建合成行不可展开） */
const rowExpandable = computed(() => !props.isNew)
const lastRefreshText = computed(() => formatModelCatalogRefreshedAt(props.provider.modelCatalogRefreshedAt, Date.now(), t))
const lastRefreshTitle = computed(() => {
  const ts = props.provider.modelCatalogRefreshedAt
  return ts !== undefined
    ? t('settings.provider.lastRefreshAtTitle', { time: formatModelRefreshFullTime(ts) })
    : t('settings.provider.lastRefreshNever')
})

function statusDot(status: ProviderStatus): string {
  const map = { connected: 'bg-success', not_configured: 'bg-neutral-dim', error: 'bg-danger' }
  return map[status]
}

// ── 插件来源条目扩展区（D2/D5/D8）──

/** 插件渲染区数据源（壳 provide；单测注入 mock——无注入时 view 恒空，点击退化为零 DOM）。 */
const viewHostSource = inject(VIEW_HOST_SOURCE_KEY, null)
/** 扩展区归属 scope（全局域：挂载位 + 插件维度；pluginInfo 缺失时占位不读）。 */
function detailExtraScope(): PluginViewScope | null {
  const pluginId = props.pluginInfo?.pluginId
  return pluginId === undefined ? null : { kind: 'global', mountId: DETAIL_EXTRA_MOUNT_ID, pluginId }
}

// text-input 值回传出口（D8/S7）：扩展区容器掌握 pluginId + viewId，故在此 provide。
provide(UI_EVENT_SENDER_KEY, createPluginUiEventSender(() => props.pluginInfo?.pluginId ?? null, DETAIL_EXTRA_VIEW_ID))
// action-bar 命令执行器（D7/S7）：扩展区 action-bar 的命令活在插件 fork（不在宿主命令表），
// 容器 provide 局部执行器直发 plugin.executeCommand，覆盖 app 级 pi 扩展命令执行器。
provide(ACTION_EXECUTOR_KEY, createPluginActionExecutor(() => props.pluginInfo?.pluginId ?? null))

/**
 * 首次展开主动拉取（ADR-0155「拉为主」：挂载位首次渲染须能主动拉取，不能只依赖推送）。
 * ViewHost 的 hidden 挂载点不自举拉取（无内容属常态），故由本组件在展开时拉一次；
 * 推送丢失（renderer 重载 / 插件重启）由下一次展开收敛，不建推送补偿。
 */
watch(
  () => [props.expanded, props.pluginInfo?.pluginId] as const,
  ([expanded]) => {
    if (!expanded) return
    const scope = detailExtraScope()
    if (scope === null) return
    viewHostSource?.refreshViewInScope?.(scope, DETAIL_EXTRA_VIEW_ID)
  },
  { immediate: true },
)
</script>
