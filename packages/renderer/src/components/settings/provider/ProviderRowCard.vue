<template>
  <!--
    provider 实体行卡（从 ProviderPage 拆出，纯结构重构、行为零变化）。
    行头方案 A：启用开关 → 名称(点击展开) → 纯文字轻注记(默认/认证/插件图标) → 右侧模型数·时间·刷新 meta 组 → chevron。
    删除收进展开体底部；展开体 = ProviderEditBody（精简就地编辑）+ 路由引用区。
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
    <!-- 行头方案 A（单行极简）：开关 + 名称（停用降灰）+ 纯文字轻注记（默认/认证异常/插件小图标）
         → 右侧 meta 组（模型数 / 内联成功提示 / 最后刷新时间 / 低对比刷新钮）+ 展开箭头。
         启停由开关与名称灰度表达，不再叠 7px 状态点；删除入口收进展开体底部。 -->
    <div class="flex min-w-0 items-center gap-2.5">
      <Switch
        v-if="!isNew && !provider.builtinDefinitionRow"
        :model-value="provider.enabled"
        class="shrink-0"
        :disabled="toggling"
        :aria-label="`${displayName ?? provider.name} ${t('settings.provider.colEnabled')}`"
        @click.stop
        @update:model-value="emit('toggle-enabled', $event)"
      />

      <span
        class="min-w-0 max-w-[220px] truncate text-[length:var(--text-base)]"
        :class="[provider.enabled || isNew ? 'font-semibold text-neutral-fg' : 'font-medium text-neutral-mid', rowExpandable ? 'cursor-pointer' : '']"
        :role="rowExpandable ? 'button' : undefined"
        :aria-expanded="rowExpandable ? expanded : undefined"
        :title="nameTooltip"
        @click="rowExpandable && emit('toggle', provider.id)"
      >{{ isNew ? t('settings.provider.newProvider') : (displayName ?? provider.name) }}</span>

      <!-- 插件来源小图标（去胶囊底色，保留 testid 与来源可辨 tooltip） -->
      <span
        v-if="!isNew && pluginInfo"
        data-testid="provider-plugin-badge"
        class="inline-flex shrink-0 items-center text-neutral-dim"
        :title="t('pluginProvider.row.pluginBadge')"
      ><Puzzle class="size-[13px]" /></span>

      <!-- 认证轻注记：默认 API Key 已配不标；OAuth / $ENV / 云凭证为无底色短文字；未配 Key 为 warn「缺密钥」 -->
      <span
        v-if="!isNew && showAuthBadge"
        data-testid="provider-auth-badge"
        class="shrink-0 whitespace-nowrap text-[length:var(--text-xs)]"
        :class="authTextClass"
      >{{ authText }}</span>

      <!-- 默认短文字「默认」（去胶囊底色，仍可点击弹模型选择改默认模型） -->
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
              class="h-auto shrink-0 rounded-sm bg-transparent px-0 py-0 text-[length:var(--text-xs)] font-medium text-accent hover:bg-transparent hover:text-accent hover:underline"
              :title="t('panel.modelSelect.switchModel')"
              data-testid="provider-default-pill"
            >{{ t('settings.provider.defaultShort') }}</Button>
          </PopoverTrigger>
        </template>
      </ModelSelectPopover>

      <span v-if="expanded && dirty" data-testid="provider-dirty-badge" class="shrink-0 text-[length:var(--text-2xs)] text-warn">{{ t('settings.provider.unsavedBadge') }}</span>

      <span class="min-w-2 flex-1" />

      <!-- 右侧 meta 组：模型数 · [成功提示] · 最后刷新时间 + 刷新图标钮 -->
      <div v-if="!isNew" class="flex shrink-0 items-center gap-2">
        <span class="whitespace-nowrap text-[length:var(--text-xs)] tabular-nums text-neutral-mid">{{ t('settings.provider.modelsCount', { count: provider.models.length }) }}</span>
        <span
          v-if="modelRefresh?.notice && !modelRefresh?.error"
          class="max-w-[160px] truncate text-[length:var(--text-xs)] text-accent"
          :title="modelRefresh.notice"
          data-testid="provider-models-refresh-feedback"
          data-state="notice"
        >{{ modelRefresh.notice }}</span>
        <span class="text-[length:var(--text-2xs)] text-neutral-faint" aria-hidden="true">·</span>
        <span
          class="whitespace-nowrap text-[length:var(--text-xs)] tabular-nums text-neutral-dim"
          :title="lastRefreshTitle"
          data-testid="provider-models-refreshed-at"
        >{{ lastRefreshText }}</span>
        <Button
          variant="ghost"
          class="h-[26px] w-[26px] shrink-0 rounded-md p-0 text-neutral-dim hover:bg-surface-hover hover:text-neutral-fg [&_svg]:size-[14px]"
          :disabled="modelRefresh?.loading === true"
          :title="modelRefresh?.loading ? t('settings.provider.modelsRefreshing') : t('settings.provider.refreshModelsTitle')"
          :aria-label="t('settings.provider.refreshModelsTitle')"
          data-testid="provider-refresh-models-btn"
          @click.stop="emit('refresh-models', provider.id)"
        >
          <RefreshCw :class="modelRefresh?.loading ? 'animate-spin' : ''" />
        </Button>
      </div>

      <ChevronDown
        v-if="rowExpandable"
        class="size-[14px] shrink-0 text-neutral-dim transition-transform duration-[var(--duration-fast)]"
        :class="expanded ? '' : '-rotate-90'"
      />
    </div>

    <!-- 手动刷新反馈：成功提示已内联在上方 meta 组（不撑第二行）；失败才出单行原因 + 重试，
         失败不覆盖上方最后刷新时间（时间戳真值只来自 modelCatalogRefreshedAt）。 -->
    <div
      v-if="!isNew && modelRefresh?.error"
      class="mt-[6px] flex items-center gap-1.5 text-[length:var(--text-xs)] text-danger"
      data-state="error"
      data-testid="provider-models-refresh-feedback"
    >
      <AlertCircle class="size-3.5 shrink-0" />
      <span class="min-w-0 truncate" :title="modelRefresh.error">{{ modelRefresh.error }}</span>
      <Button
        variant="ghost"
        class="h-auto shrink-0 px-1 py-0 text-[length:var(--text-xs)] text-danger hover:bg-transparent hover:underline"
        data-testid="provider-models-refresh-retry"
        :disabled="modelRefresh?.loading === true"
        @click.stop="emit('refresh-models', provider.id)"
      >{{ t('settings.provider.refreshRetry') }}</Button>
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
        <div class="mb-[6px] flex items-center gap-2">
          <p class="text-[length:var(--text-2xs)] font-semibold text-neutral-mid">{{ t('settings.provider.routeRefTitle') }}</p>
          <span
            data-testid="provider-route-ref-summary"
            class="text-[length:var(--text-2xs)] text-neutral-dim"
          >{{ routeRefs.routeCount > 0
            ? t('settings.provider.routeRefCount', { count: routeRefs.routeCount })
            : t('settings.provider.routeRefNone') }}</span>
        </div>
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

      <!-- 展开底部轻量操作行：删除/移除入口从行头收至此处（保留原 testid 与二次确认链路） -->
      <div
        v-if="!isNew && !provider.builtinDefinitionRow"
        class="mt-[10px] flex items-center border-t border-hairline pt-[8px]"
      >
        <Button
          variant="ghost"
          class="h-auto px-0 py-0.5 text-[length:var(--text-xs)] text-danger hover:bg-transparent hover:underline"
          :title="provider.kind === 'catalog' ? t('settings.provider.removeTitle') : t('settings.provider.deleteTitle')"
          :data-testid="provider.kind === 'catalog' ? 'provider-remove-btn' : 'provider-delete-btn'"
          @click.stop="emit('remove', provider)"
        >{{ provider.kind === 'catalog' ? t('settings.provider.removeTitle') : t('settings.provider.deleteTitle') }}</Button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, inject, provide, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { AlertCircle, ChevronDown, Puzzle, RefreshCw } from '@lucide/vue'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { PopoverTrigger } from '@/components/ui/popover'
import ModelSelectPopover from '@/components/panel/ModelSelectPopover.vue'
import { ProviderEditBody } from '@taiji/ui/features/settings'
import { VIEW_HOST_SOURCE_KEY, ViewHost } from '@taiji/ui/extension-host'
import { ACTION_EXECUTOR_KEY, UI_EVENT_SENDER_KEY } from '@taiji/ui/rendering-protocol'
import type { AggregationProviderRouteRefs, PluginViewScope, ProviderId, ProviderInfo, QuotaPreset } from '@taiji/shared'
import { authBadgeTextKey } from './provider-badge'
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

/** 名称 tooltip：递增实例携带 base 归属说明（行头实例胶囊移除后由悬停补充），其余不设额外提示 */
const nameTooltip = computed(() => {
  if (props.isNew) return undefined
  if (isInstance.value && props.instanceOfName !== undefined && props.provider.id !== props.provider.instanceOf) {
    return `${props.displayName ?? props.provider.name} · ${t('settings.provider.instanceBadge', { base: props.instanceOfName })}`
  }
  return undefined
})
const authKey = computed(() => authBadgeTextKey(props.provider))
const showAuthBadge = computed(() => authKey.value !== 'apiKey')
const authText = computed(() => authKey.value === 'apiKeyUnset'
  ? t('settings.provider.missingKeyShort')
  : t(`settings.provider.builtinTemplate.authBadge.${authKey.value}`))
const authTextClass = computed(() => authKey.value === 'apiKeyUnset' ? 'text-warn' : 'text-neutral-dim')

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
