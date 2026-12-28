<!-- split-justified: Provider 设置页单一语义域（接入页：供应商列表 + 手风琴就地编辑 + QuickSetup + OAuth + 额度 presets 拉取 + 下一步引导卡——围绕同一 provider 配置状态机的页面级编排，业务逻辑已拆至 features/settings composable） -->
<template>
  <!--
    Settings · Provider 接入页（v6 spec §6.4 R4：手风琴就地编辑，取代 ProviderEditModal 双层 modal）。
    页面职责收敛为「接得进来」（凭据、启停、渠道模型清单）：scoped-model 白名单卡已随两屏
    信息架构退役（编辑入口迁「模型路由」页，provider-aggregation D10），本页底部保留下一步
    引导卡承接「先接入、再编排」心智（外部 spec §6.5）。
    行布局：状态点 → 启用开关 → 名称(点击展开就地编辑) → 默认pill → 模型数 → dirty 徽章 → 删除。
    展开体：ProviderEditBody（凭据/模型/验证/额度 + sticky save-bar）。
    dirty 检查：展开行有未保存改动时，切换/收起/新建 → ConfirmDialog 二次确认。
    kind=aggregation 排除（provider-aggregation D4 ①(a)）：渠道管理列表不渲染路由聚合条目
    （无凭据无 baseURL 的聚合条目行交互全部错位——凭据编辑/测试连接/启停对它不适用）。
  -->
  <!-- 垂直节奏 = demo .gcard+.gcard 唯一 16px 档：根容器无 gap（对齐 AppearancePage 形态），
       页头→首卡 16px 由共享 .page-head margin-bottom 承担；GroupCard 相邻 16px 由
       GroupCard 自带 .group-card + .group-card 规则承担；非卡片兄弟块（inline error /
       空状态 / 列表 section / 引导卡）各自 mt-[16px]（rem gap 类在 14px html 基准下收缩为
       demo 值的 87.5%，本页全部槽位走绝对 px）。 -->
  <div class="flex flex-col">
    <!-- 页头（.page-head 形态与入口细节见 ProviderPageHeader.vue）：标题 + 导入/模板(含插件 Provider)入口 + 目录过期提示 -->
    <ProviderPageHeader
      :import-disabled="importState !== 'idle'"
      :builtin-providers="builtinProviders"
      :catalogs-stale="catalogsStale"
      @import-select="onImportSelect"
      @template-select="onTemplateSelect"
      @custom="createAndExpand"
      @plugin-provider="openPluginFlow()"
    />

    <!-- 常驻 inline error：toggle enabled / 设默认 / 删除 等动作失败时报错可见 -->
    <div
      v-if="actionError"
      data-testid="provider-action-error"
      class="mt-[16px] flex items-center gap-1.5 rounded-md border border-[color-mix(in_oklch,var(--danger)_30%,transparent)] bg-danger-soft px-3 py-1.5 text-[length:var(--text-2xs)] text-danger"
    >
      <AlertCircle class="size-3.5 shrink-0" />
      <span class="truncate">{{ actionError }}</span>
    </div>

    <!-- 实例存储损坏降级态提示（provider-instances 设计 R6 fail-visible：文件原位保留、提示原位修复）：
         独立成件 ProviderInstancesCorruptionNotice——带路径复制与定位文案，内联会顶过本文件行数上限 -->
    <ProviderInstancesCorruptionNotice />

    <!-- 空状态（demo .pg-set .empty 形态：64px 虚线圆 ring + 14px/600 标题 + 13px mid 描述）。
         判据 = 过滤后的渠道列表（外部 spec §6.6：无渠道时引导去接入，并预告路由编排入口） -->
    <div v-if="!channelProviders.length && expandedId !== NEW_ID" class="mt-[16px] flex flex-col items-center px-[16px] py-[40px] text-center">
      <div class="mb-[12px] grid size-16 place-items-center rounded-full border-[1.5px] border-dashed border-border-strong">
        <Settings class="size-[26px] text-neutral-mid" />
      </div>
      <p class="text-[length:var(--text-base)] font-semibold text-neutral-fg">{{ t('settings.provider.emptyTitle') }}</p>
      <p class="mt-[6px] text-[length:var(--text-sm)] text-neutral-mid">{{ t('settings.provider.emptyDesc') }}</p>
    </div>

    <!-- 实体列表（含新建态合成行）。demo .gcard 形态：GroupCard（gc-title 卡头 + bdg 计数徽标），
         行 = .prow（bg-surface 8px 圆角内嵌行，行间 8px）。section 包裹使 .group-card+.group-card
         相邻选择器不命中，卡间 16px 由本层 mt-[16px] 承担。 -->
    <section v-if="renderList.length" class="mt-[16px]">
      <GroupCard>
        <template #head>
          <div data-testid="provider-list-header" class="gc-head-text">
            <h3 class="gc-title">{{ t('settings.provider.listTitle') }}</h3>
          </div>
        </template>
        <template #actions>
          <!-- demo .bdg：h16 / bg-surface / mono / 10px / fw-bold / neutral-fg-2 -->
          <span class="inline-flex h-[16px] min-w-[16px] items-center justify-center rounded-full bg-surface px-[5px] font-mono text-[length:var(--text-3xs)] font-bold text-[color:var(--neutral-fg-2)]">{{ channelProviders.length }}</span>
        </template>
        <div class="flex flex-col gap-[8px] p-[12px_16px]">
        <!-- 实例生效时机明示（provider-instances 设计 K1「下次会话加载生效 + 设置页明示」）：
             列表里有实例行时常驻一行——运行中新增的实例对已打开的会话不生效，切换会报
             「实例在当前会话尚不可用」，设置页必须先把这件事说清 -->
        <p v-if="hasInstanceRows" data-testid="provider-instances-next-session-hint" class="rounded-md bg-surface-2 px-3 py-1.5 text-[length:var(--text-2xs)] text-neutral-mid">{{ t('settings.provider.instanceNextSessionHint') }}</p>
        <!-- 行卡（demo .prow 形态与展开体细节见 ProviderRowCard.vue）：父侧下发每行受控态，
             动作经事件上抛回本页编排（乐观更新 / 手风琴 guard / OAuth 状态机均在本页单实例）。
             插件来源条目（D2/D5/D10）：清单家族前缀匹配命中 → 下发 pluginInfo（扩展区/动作）
             + 插件上报的凭据状态（未上报 undefined → 零标记，宿主不猜测） -->
        <ProviderRowCard
          v-for="p in renderList"
          :key="p.id"
          :provider="p"
          :is-new="p.id === NEW_ID"
          :expanded="expandedId === p.id"
          :dirty="currentBodyDirty"
          :is-default="p.id === defaultProviderId"
          :default-model="settingsStore.defaultModel.value"
          :toggling="toggling.has(p.id)"
          :model-refresh="modelRefreshStates[p.id]"
          @refresh-models="refreshProviderModels"
          :oauth-present="oauthPresenceStatus(p.id)"
          :oauth-supported="p.kind === 'instance' ? false : isOauthSupported(p.id)"
          :quota-presets="settingsStore.quotaPresets.value"
          :plugin-info="pluginEntryOf(p.id)"
          :credential-status="pluginSource.statusOf(p.id)"
          :route-refs="routeRefsOf(p.id)"
          :instance-of-name="instanceBaseNameOf(p)"
          :display-name="providerLabelOf(p)"
          @toggle="toggleExpand"
          @toggle-enabled="onToggleEnabled(p, $event)"
          @set-default="onSetDefaultModel"
          @remove="deleteTarget = $event"
          @dirty-change="onBodyDirtyChange"
          @saved="onEditSaved"
          @cancel="onBodyCancel"
          @oauth-login="onEditOauthLogin(p)"
          @oauth-logout="onEditOauthLogout(p)"
          @reauthorize="onReauthorize"
          @update-plugin="onUpdatePlugin"
          @open-route-ref="onOpenRouteRef"
        />
        </div>
      </GroupCard>
    </section>

    <!-- 下一步引导卡（外部 spec §6.5：至少一个渠道拥有模型时显示；文案收敛 taiji 形态——
         spec 的「M 个端点」是路由页数据，接入页只报已接入模型数。按钮跳「模型路由」设置分区，
         经 open-route-page 上抛 SettingsModal 直切 model-route 分区（分区已登记）。 -->
    <GroupCard v-if="connectedRows.length > 0" data-testid="provider-route-guide" class="mt-[16px]">
      <template #head>
        <div class="gc-head-text">
          <h3 class="gc-title">{{ t('settings.provider.routeGuide.title') }}</h3>
        </div>
      </template>
      <div class="flex items-center justify-between gap-3 p-[12px_16px]">
        <p class="text-[length:var(--text-2xs)] text-neutral-mid">{{ t('settings.provider.routeGuide.desc', { count: connectedModelCount }) }}</p>
        <Button
          variant="secondary"
          size="dense"
          class="shrink-0"
          data-testid="provider-open-route-btn"
          @click="emit('open-route-page')"
        >{{ t('settings.provider.routeGuide.open') }}</Button>
      </div>
    </GroupCard>

    <!-- 插件 Provider 接入流程（D1/D2/D3/D5）：家族卡 → 安装确认卡 → 授权挂载位容器。
         焦点入口 = 条目区「重新授权」/「更新插件」（绕过家族选择直达目标段） -->
    <PluginProviderFlow v-model:open="pluginFlowOpen" :focus="pluginFlowFocus" />

    <!-- dirty 检查确认弹窗（切换/收起/新建时拦截未保存改动） -->
    <ConfirmDialog
      v-model:open="guardDialogOpen"
      variant="default"
      :title="t('settings.provider.discardTitle')"
      :description="t('settings.provider.discardDesc')"
      :confirm-text="t('settings.provider.discardConfirm')"
      :cancel-text="t('settings.provider.discardCancel')"
      @confirm="confirmDiscard"
    />

    <!-- 删除/移除确认弹窗（wave4 TC5：文案按 kind 收窄——catalog=移除凭据/custom=删除配置） -->
    <ConfirmDialog
      v-model:open="deleteDialogOpen"
      :variant="deleteTarget?.kind === 'catalog' ? 'default' : 'danger'"
      :title="deleteTarget?.kind === 'catalog'
        ? t('settings.provider.removeConfirmTitle', { name: deleteTargetLabel })
        : t('settings.provider.deleteConfirmTitle', { name: deleteTargetLabel })"
      :description="deleteTarget?.kind === 'catalog'
        ? t('settings.provider.removeConfirmDesc')
        : t('settings.provider.deleteConfirmDesc')"
      :confirm-text="deleteTarget?.kind === 'catalog'
        ? t('settings.provider.removeConfirmBtn')
        : t('settings.provider.deleteConfirmBtn')"
      :cancel-text="t('settings.providerEdit.cancel')"
      :loading="deleting"
      @confirm="confirmDelete"
    >
      <p v-if="actionError" class="pt-2 text-[length:var(--text-xs)] text-danger">{{ actionError }}</p>
    </ConfirmDialog>

    <!-- 导入预览弹窗（W2） -->
    <ProviderImportPreviewDialog
      :open="importState === 'previewing' || importState === 'applying'"
      :import-id="importId ?? undefined"
      :preview="importPreview"
      :loading="importState === 'applying'"
      :error="importError"
      @update:open="onPreviewDialogToggle"
      @confirm="onImportConfirm"
    />

    <!-- 内置模板快速配置（wave-quick-setup-c：radio 四选一 + OAuth + env 检测态） -->
    <ProviderQuickSetup
      v-if="selectedTemplate"
      :template="selectedTemplate"
      :open="showQuickSetup"
      :env-check="oauth.envCheck.value"
      :oauth-authorized="quickSetupOauthAuthorized"
      :existing-auth-method="existingAuthMethod"
      @save="onQuickSetupSave"
      @cancel="onQuickSetupCancel"
      @oauth-login="onQuickSetupOAuthLogin"
    />
    <!-- OAuth 授权对话框（wave-oauth-infra T7 产出，四态）。QuickSetup 与编辑体凭证区共用
         同一 useProviderOAuth 状态机（ProviderPage 单实例 → auth.* listener 不重复注册） -->
    <OAuthDialog
      v-if="oauthDialogInfo"
      :open="oauth.state.value.open"
      :provider="oauthDialogInfo"
      :status="oauth.state.value.status"
      :device-info="oauth.state.value.deviceInfo"
      :auth-url="oauth.state.value.authUrl"
      :error-message="oauth.state.value.errorMessage"
      @cancel="oauth.cancel"
      @retry="oauth.retry"
    />
    <!-- R4 手风琴就地编辑 -->
  </div>
</template>

<script setup lang="ts">
import { computed, ref, onMounted, onUnmounted, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { AlertCircle, Settings } from '@lucide/vue'
import { useProviderCatalogsStale } from '@/composables/features/settings/useProviderCatalogsStale'
import { useProviderModelRefresh } from '@/composables/features/settings/useProviderModelRefresh'
import { ConfirmDialog } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import type {
  AggregationProviderRouteRefs,
  AggregationRouteView,
  BuiltinProviderTemplate,
  ProviderInfo,
  SetProviderData,
  ProviderId,
} from '@taiji/shared'
import { buildProviderLabelIndex, collectProviderRouteRefs } from '@taiji/shared'
import { getSettingsTransport, getSettingsStore, useSettings } from '@taiji/core'
import type { RoutePageFocus } from '@taiji/ui/features/settings'
import { useQuotaStore } from '@/stores/quota'
import { useProviderImport } from '@/composables/features/settings/useProviderImport'
import { useToast } from '@/composables/useToast'
import {
  GroupCard,
  ProviderImportPreviewDialog,
  ProviderQuickSetup,
  OAuthDialog,
} from '@taiji/ui/features/settings'
import { useProviderOAuth } from '@/composables/features/settings/useProviderOAuth'
import { useApiKeyAutoEnable } from '@/composables/features/settings/useApiKeyAutoEnable'
import { useQuotaAutoEnableNotice } from '@/composables/features/settings/useQuotaAutoEnableNotice'
import { useAccordionGuard } from '@/composables/features/settings/useAccordionGuard'
import ProviderPageHeader from './ProviderPageHeader.vue'
import ProviderRowCard from './ProviderRowCard.vue'
import PluginProviderFlow from './PluginProviderFlow.vue'
import ProviderInstancesCorruptionNotice from './ProviderInstancesCorruptionNotice.vue'
import {
  usePluginProviderSource,
  type PluginEntryInfo,
  type PluginFlowFocus,
} from './PluginProviderSource'

// ui 包组件 renderer 侧依赖由 AppShell 级 useSettingsShell 统一 provide（SETTINGS_TOAST_KEY /
// QUOTA_CONFIGURE_FACTORY_KEY 已在壳层注入 SettingsModal 全子树，此处不再组件级重复 provide）
const toast = useToast()
// [C3] settings 域 transport 只经 SettingsTransport seam（禁直连 @/api 门面 / 禁深 import transport 域）
const transport = getSettingsTransport()
// quota presets 拉取走 core 唯一编排 refreshQuotaPresets（init 与进设置页同源同语义：
// 失败 console.warn 沿用缓存，不静默吞），不内联重复「listQuotaPresets → setQuotaPresets」
const { refreshQuotaPresets } = useSettings()

const emit = defineEmits<{
  /** 「打开模型路由」引导卡按钮（外部 spec §6.5 下一步引导，无 focus）与行引用 chip 跳转
   *  （外部 spec §6.4，带 RoutePageFocus 定位端点）→ SettingsModal 切「模型路由」分区
   *  （openRoutePage 直切 model-route 分区；分区已登记，findSection 守卫为注册表异常形态
   *  的防御）。 */
  'open-route-page': [focus?: RoutePageFocus]
}>()

const props = defineProps<{
  providers: ProviderInfo[]
  /** 路由 join 视图（宿主 SettingsModal 的 useRoutePageOrchestration 缓存下拨；缺省/null =
   *  视图未到位 → 路由引用呈现整体零 DOM）。与 ModelRoutePage 的 view prop 同源同形态。 */
  routeView?: AggregationRouteView | null
}>()

const { t } = useI18n()
const {
  importState,
  importId,
  importPreview,
  importError,
  onImportSelect,
  onImportConfirm,
  onPreviewDialogToggle,
} = useProviderImport()

// ── 内置 provider 模板（wave 3 builtin-provider-ui）──
const builtinProviders = ref<BuiltinProviderTemplate[]>([])
const selectedTemplate = ref<BuiltinProviderTemplate | null>(null)
const showQuickSetup = ref(false)
/** QuickSetup 保存 in-flight 标记（D1-01 双建守卫，handler 层即阻断，不传播到子弹窗）。 */
const quickSetupSubmitting = ref(false)

// RD-4#10：远程模型目录陈旧标记（refreshProviderCatalogs failed[] / reject → 「目录可能过期」）
const { catalogsStale, refreshCatalogs } = useProviderCatalogsStale()
const { modelRefreshStates, refreshProviderModels } = useProviderModelRefresh()

onMounted(async () => {
  try {
    builtinProviders.value = await transport.listBuiltinProviders()
  } catch {
    // 拉取失败静默降级（Picker 渲染空列表），不阻断页面
    toast.error(t('settings.provider.builtinTemplate.fetchFailed'))
  }
  // 远程模型目录按需刷新：不阻塞页面（先展示缓存/快照），结果经 config.providers
  // 广播推回 store 自动更新。RD-4#10 的陈旧判据（failed[] / transport reject）见
  // composables/features/settings/useProviderCatalogsStale.ts。
  await refreshCatalogs()
  // W3c：页签可见期重拉 quota presets（fire-and-forget，编排走 core refreshQuotaPresets
  // 单一实现——失败 warn 沿用缓存，消费方回落基线）。
  // 插件清单（D1）：条目区识别插件来源条目 / 家族卡数据源。失败降级为「无插件条目识别」
  // （条目管理不受影响），重试入口在插件流程内（S15）。清单到达后按 D5「页进入即拉」对
  // 已识别的插件条目拉一次已知状态（拉为主，推送只作增量提示）。
  void pluginSource.refreshCatalog().then(() => {
    for (const p of props.providers) {
      const entry = pluginSource.entryOfProvider(p.id)
      if (entry !== undefined) void pluginSource.pullStatus(entry.pluginId, p.id)
    }
  })
  void refreshQuotaPresets()
})

/** 选中内置模板 → 打开 QuickSetup（先刷新 OAuth presence + env 检测） */
async function onTemplateSelect(tpl: BuiltinProviderTemplate): Promise<void> {
  // MF-1 残余路径：打开前刷新 auth.json OAuth presence（has ? add : delete，MF-3）。
  // 必须在 selectedTemplate 设置之前完成——QuickSetup 表单 init 时（watch immediate）
  // existingAuthMethod/oauthAuthorized 需已就绪，否则已授权场景仍默认 env radio + 盲保存清凭据。
  await oauth.refreshOAuthPresence(tpl.id)
  selectedTemplate.value = tpl
  showQuickSetup.value = true
  await oauth.checkEnv(tpl)
}

/**
 * 已存配置的认证方式（MF-1 根治）：优先级 ① models.json 已存/推断 authMethod
 * ② auth.json 有 OAuth 凭据且无标注 → 'oauth'（未保存即关闭的授权/旧数据）
 * ③ undefined 走默认（env 推荐）。避免重开默认 env radio 盲保存误删 OAuth 凭据。
 */
const existingAuthMethod = computed(() => {
  const tpl = selectedTemplate.value
  if (!tpl) return undefined
  return props.providers.find(p => p.id === tpl.id)?.authMethod
    ?? (oauth.oauthPresent.value.has(tpl.id) ? ('oauth' as const) : undefined)
})

/**
 * QuickSetup 保存分流（provider-instances 设计，裁决开放点 4：无独立「新建实例」入口——
 * 设置页不感知实例概念，创建时由 runtime 自动判定）：
 * - 快照内置模板（非 remoteSource）+ 凭据承载形态（api_key / env_var）→
 *   providerInstances.create（id 判定与生成在 runtime 侧三源占用判定；返回值 providerId =
 *   实际生成的 id，后续动作与展示全部用返回 id——base 未占用时即 base id，重复添加时
 *   自动递增序号，用户全程无感）。runtime 结构化拒绝（oauth-only / 保留字 / `!` 凭据）
 *   reason 经既有 toast 通道透传。
 * - remoteSource 模板（models.json 落盘域，附加段实例不在本批）与 oauth / ambient 形态
 *   （凭据落 auth.json 的单账号语义）→ 既有 setProvider（upsert）。
 */
async function onQuickSetupSave(body: { providerId: string; data: SetProviderData }): Promise<void> {
  const { providerId, data } = body
  // in-flight 守卫（D1-01）：保存按钮 disabled 只绑输入校验，await 窗口内仍可点击，双击会
  // 双建实例。守卫落在本 handler 层即阻断——不向 ProviderQuickSetup 传播新 prop（入口单点）。
  // 命中不再静默丢弃（RX-06②）：await 窗口内重开另存被静默吞是「点了没反应」，提示后 return。
  if (quickSetupSubmitting.value) {
    toast.info(t('settings.provider.quickSetupSaveInProgress'))
    return
  }
  try {
    // 置位进 try 首行（RX-06①）：置位与 try 之间原隔 instanceEligible 判定（读 data.authMethod）
    // ——子组件 emit 载荷违约（data 缺失）同步抛在置位之后、finally 之外，守卫永久卡死
    // （其后所有 QuickSetup 保存被静默丢弃直到页面重挂载）。置位在 try 内即被 finally 覆盖。
    quickSetupSubmitting.value = true
    const template = selectedTemplate.value
    const instanceEligible = template !== null && !template.remoteSource
      && (data.authMethod === 'api_key' || data.authMethod === 'env_var')
    if (instanceEligible) {
      // 实例 RPC 的 name 是可选别名，缺省才走 runtime 编号派生（Anthropic-2 形态）：
      // 把模板名原样作别名会短路派生（设置页同名行即该 bug 产物）。name 转发保留给
      // setProvider 分支（remoteSource 模板落 models.json 需要名）。
      const res = await transport.createProviderInstance({
        instanceOf: providerId as ProviderId,
        apiKey: data.apiKey,
      })
      showQuickSetup.value = false
      selectedTemplate.value = null
      // apikey 模式保存后：被禁用的实例自动启用（新建 runtime ensure 已启用 → no-op）
      await afterApiKeySave(res.providerId, Boolean(data.apiKey))
      // 撞名生成实例 id 时展示 runtime 实际结果（M1：不再静默覆盖，添加结果可见）
      const shownName = res.providerId !== providerId ? res.providerId : data.name ?? res.providerId
      toast.info(t('settings.provider.builtinTemplate.toastSuccess', { name: shownName }))
    } else {
      // provider-instances 开关表 R8：这个渠道 id 已被实例占用时，OAuth / 环境检测分支
      // （凭据或 override 落 auth.json / models.json）会把同名条目写在实例之上，遮蔽实例
      // 密钥（显示 ≠ 生效）。runtime 的 config.setProvider 同样拒收（instance_id_occupied），
      // 这里前置拦截只为把原因说在动作之前；改用 API 密钥保存即走创建实例分支。
      const occupant = props.providers.find(p => p.id === providerId && p.kind === 'instance')
      if (occupant) return toast.error(t('settings.provider.instanceIdOccupied', { name: providerLabelOf(occupant) }))
      const res = await transport.setProvider(providerId, data)
      showQuickSetup.value = false
      selectedTemplate.value = null
      // apikey 模式（plaintext 填值 / env '$VAR' 引用）保存后：被禁用的 provider 自动启用
      // （oauth/ambient 分支 data.apiKey 无值不触发；新建 runtime ensure 已启用 → no-op）
      await afterApiKeySave(providerId, Boolean(data.apiKey))
      toast.info(t('settings.provider.builtinTemplate.toastSuccess', { name: data.name ?? providerId }))
      notifyQuotaAutoEnabled(res?.quotaAutoEnabled, data.name ?? providerId)
    }
  } catch (e) {
    // 失败保留弹窗（可重试/可取消）；错误文案透传（runtime 结构化拒绝 reason 或 transport 错误）
    toast.error(e instanceof Error ? e.message : String(e))
  } finally {
    quickSetupSubmitting.value = false
  }
}

/** QuickSetup 取消/关闭 → 清空选中态；OAuth 登录按钮 → 启动 flow */
function onQuickSetupCancel(): void {
  showQuickSetup.value = false
  selectedTemplate.value = null
  oauth.envCheck.value = undefined
}

function onQuickSetupOAuthLogin(): void {
  if (!selectedTemplate.value) return
  startQuickSetupOauth(selectedTemplate.value)
}

const settingsStore = getSettingsStore()
const defaultProviderId = computed(() => settingsStore.defaultModel.value?.split('/')[0] ?? '')

// ── P2：默认模型自动修复 toast（任务 3）──
// runtime 在 setProvider/applyImportProviders/deleteProvider/toggleProviderEnabled 等 provider
// 变更后自动对账默认模型（reconcileDefaultModelAfterProviderChange + getDefaultModel 兜底）并广播
// config.defaults。前端消费广播：默认模型实际发生变化（非用户主动 default-set）时 toast 告知。
const lastDefaultModel = ref(settingsStore.defaultModel.value)
const unsubscribeDefaults = transport.onDefaultsWithSource(({ defaultModel, source }) => {
  const prev = lastDefaultModel.value
  lastDefaultModel.value = defaultModel
  if (!defaultModel || defaultModel === prev || source === 'default-set') return
  toast.info(t('settings.provider.defaultAutoUpdated', { model: defaultModel }))
})
onUnmounted(unsubscribeDefaults)

/** P2：pill 点击选择默认模型 → setDefaultModel（状态经 onDefaults 广播推回，无需本地乐观更新） */
async function onSetDefaultModel({ modelId, provider }: { modelId: string; provider: ProviderId }): Promise<void> {
  actionError.value = ''
  try {
    await transport.setDefaultModel(provider, modelId)
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    actionError.value = msg
    toast.error(msg)
  }
}

/** 新建态 sentinel id（渲染合成行 + null provider 进 ProviderEditBody） */
const NEW_ID = '__new__' as ProviderId

// 手风琴展开 + dirty 检查（R4）。wave4 提取为 composable 减轻 script setup 行数压力。
const {
  expandedId,
  currentBodyDirty,
  guardDialogOpen,
  toggleExpand,
  createAndExpand,
  confirmDiscard,
  onBodyDirtyChange,
  onBodySaved,
  onBodyCancel,
} = useAccordionGuard(NEW_ID)

// ── 插件 Provider 来源（D1/D2/D5）：清单数据源 + 条目扩展区接线 ──
const pluginSource = usePluginProviderSource()
const pluginFlowOpen = ref(false)
const pluginFlowFocus = ref<PluginFlowFocus | undefined>(undefined)

/** providerId → 插件来源条目信息（清单家族前缀匹配命中 = 插件条目；未命中 undefined）。 */
function pluginEntryOf(providerId: ProviderId): PluginEntryInfo | undefined {
  const entry = pluginSource.entryOfProvider(providerId)
  if (entry === undefined) return undefined
  return {
    pluginId: entry.pluginId,
    ...(entry.updateAvailable === true ? { updateAvailable: true } : {}),
  }
}

/** 打开插件接入流程（focus 缺省 = 家族选择段起步）。 */
function openPluginFlow(focus?: PluginFlowFocus): void {
  pluginFlowFocus.value = focus
  pluginFlowOpen.value = true
}

/** 条目「重新授权」（D5）：复用同一 provider.authorize 挂载位，插件可推与首次不同的树。 */
function onReauthorize(providerId: string): void {
  const entry = pluginSource.entryOfProvider(providerId)
  if (entry === undefined) return
  openPluginFlow({ pluginId: entry.pluginId, intent: 'authorize' })
}

/** 条目「更新插件」（S26）：两段式安装链重跑，直达确认卡。 */
function onUpdatePlugin(providerId: string): void {
  const entry = pluginSource.entryOfProvider(providerId)
  if (entry === undefined) return
  openPluginFlow({ pluginId: entry.pluginId, intent: 'update' })
}

/**
 * 条目展开 → 拉凭据状态 + 扩展区插件树（D5 时序语义：getStatus 同步返回插件本地最近
 * 已知状态，上游校验由插件异步执行后经 plugin:event 增量上报；getDetail 驱动插件推
 * detail-extra 树——快照 store 只存插件推送内容，无此驱动扩展区恒空）。未展开/非插件条目不动。
 */
watch(expandedId, (id) => {
  if (id === null || id === NEW_ID) return
  const entry = pluginSource.entryOfProvider(id)
  if (entry === undefined) return
  void pluginSource.pullStatus(entry.pluginId, id)
  void pluginSource.pullDetailView(entry.pluginId)
})


// ── OAuth 编排（B-1：QuickSetup 与编辑体凭证区共用单实例状态机，[C4·尾项] 合并后单 module）──
const oauth = useProviderOAuth({
  builtinProviders,
  providers: computed(() => props.providers),
  selectedTemplate,
  expandedId,
  newId: NEW_ID,
})
const {
  isOauthSupported,
  oauthPresenceStatus,
  quickSetupOauthAuthorized,
  oauthDialogInfo,
  onEditOauthLogin,
  onEditOauthLogout,
  onQuickSetupOauthLogin: startQuickSetupOauth,
} = oauth

/** 删除目标 + 删除中 */
const deleteTarget = ref<ProviderInfo | null>(null)
const deleting = ref(false)
const deleteDialogOpen = computed({
  get: () => deleteTarget.value !== null,
  set: (open: boolean) => { if (!open) deleteTarget.value = null },
})

/** 动作错误（删除/启用失败时显示，非静默吞） */
const actionError = ref('')

// ── 渠道管理列表（kind=aggregation 排除，provider-aggregation D4 ①(a)）──
// 路由聚合条目（无凭据无 baseURL）的 provider 行交互（凭据编辑/测试连接/启停）全部错位，
// 不进本页渠道列表；模型链消费方（选择器/默认模型）不受影响（聚合条目照常消费）。过滤只
// 作用渲染面：oauth/插件等按模板 id 查找的消费点天然不命中聚合保留 id，保持 props 原样。
const channelProviders = computed<ProviderInfo[]>(() => props.providers.filter((p) => p.kind !== 'aggregation'))

// ── 路由引用投影（provider-aggregation U5 补呈现 · 外部 spec §6.3 行摘要 / §6.4 引用区）──
// 数据由宿主（SettingsModal）下发 routeView prop（与 ModelRoutePage 同形态：编排归宿主、
// 页面纯消费——拉取与失效广播订阅单点在 useRoutePageOrchestration，两页不复制通道）。
// routeView 缺省/null = 投影整体缺席（零 DOM），不把「数据未到位」渲染成「未参与路由」错态。
const routeRefsByProvider = computed<Map<string, AggregationProviderRouteRefs>>(() => {
  const view = props.routeView
  if (view === undefined || view === null) return new Map()
  const routes = view.cards.map((c) => c.route)
  const map = new Map<string, AggregationProviderRouteRefs>()
  for (const p of channelProviders.value) {
    map.set(p.id, collectProviderRouteRefs(routes, p.id))
  }
  return map
})

/** 行投影读取（宿主视图未下发 = undefined → 行侧路由引用呈现整体缺席，零 DOM）。 */
function routeRefsOf(providerId: ProviderId): AggregationProviderRouteRefs | undefined {
  return routeRefsByProvider.value.get(providerId)
}

/** 行引用 chip 点击（spec §6.4：跳路由页展开对应模型卡并定位端点）→ 带 focus 上抛 SettingsModal。 */
function onOpenRouteRef(focus: RoutePageFocus): void {
  emit('open-route-page', focus)
}

/**
 * 实例行 base 展示名（instanceOf → 列表内 base 行名优先；base 行未在列表（首实例态：
 * base 未另行配置时不产生 catalog 行）时回退快照 id）。非实例行不消费。
 */
function instanceBaseNameOf(p: ProviderInfo): string | undefined {
  if (p.kind !== 'instance' || p.instanceOf === undefined) return undefined
  return props.providers.find((b) => b.id === p.instanceOf)?.name ?? p.instanceOf
}

// ── 行名标签（provider-instance-identity K4①）──
// 标签索引对全量 props.providers 现算（原语内部排除 aggregation）；同名消歧串由 shared 原语
// 单点产出，本页不拼串。编辑体名称输入框仍绑原始 provider.name（标签不进表单，K4 不消费位）。
const providerLabelIndex = computed(() => buildProviderLabelIndex(props.providers))

/** 行名标签读取（索引未含该 id = 理论不可达，回退原始 name 防 undefined 渲染）。 */
function providerLabelOf(p: ProviderInfo): string {
  return providerLabelIndex.value.get(p.id) ?? p.name
}

/** 删除确认标题的对象名（P-c07-3）：与行名同一标签单点——同名行时对话框必须可辨删的是哪条。 */
const deleteTargetLabel = computed(() => (deleteTarget.value ? providerLabelOf(deleteTarget.value) : ''))

/** 列表里是否有实例行（有则常驻「下次会话生效」提示，K1 明示义务） */
const hasInstanceRows = computed(() => channelProviders.value.some(p => p.kind === 'instance'))
// F1「已接入」判据：渠道行启用且至少一个模型启用——K8 未配置定义行（enabled=false 但模板
// 模型集非空）与用户停用行都不算；模型级判据与 model.list 聚合过滤同构（aggregateModelsWithScoped
// 两级 enabled：provider 级 + 模型级 m.enabled !== false）——渠道启用但其模型全部被 modelStates
// 停用时 model.list 为空，本页同样不得报「N 个模型已接入」（scopedModels 白名单过滤不在此判据内）
const connectedRows = computed(() =>
  channelProviders.value.filter((p) => p.enabled !== false && p.models.some(m => m.enabled !== false)),
)
/** 已接入模型总数（引导卡文案的 {count}；spec 的「端点数」是路由页数据，接入页不可得） */
const connectedModelCount = computed(() =>
  connectedRows.value.reduce((sum, p) => sum + p.models.filter(m => m.enabled !== false).length, 0),
)

// ── 渲染列表：渠道列表（kind 过滤后）+ 新建态合成行 ──

// 新建态合成行哨兵：字段全零值，仅 expandedId===NEW_ID 时追加进 renderList（一行数据字面量，
// 拆行是行数噪音——max-lines 500 收敛时就地合并，语义零变化）
const NEW_PROVIDER_SENTINEL: ProviderInfo = { id: NEW_ID, name: '', apiKeySet: false, status: 'not_configured', models: [] }

const renderList = computed<ProviderInfo[]>(() => {
  return expandedId.value === NEW_ID
    ? [...channelProviders.value, NEW_PROVIDER_SENTINEL]
    : channelProviders.value
})

// ── 启用开关：乐观更新 store + config.toggleProviderEnabled 持久化（wave4 C1）──
// 链路收编进 useApiKeyAutoEnable（含「apikey 配置完自动启用」增强），template 解构同名不变。

const { toggling, onToggleEnabled, afterApiKeySave } = useApiKeyAutoEnable({
  providers: () => props.providers,
  setActionError: msg => { actionError.value = msg },
})
const { notifyQuotaAutoEnabled } = useQuotaAutoEnableNotice()

/** 编辑体保存成功 → 收起展开行；本次写入了 apikey 且该 provider 被禁用 → 自动启用（afterApiKeySave）；
 * 新建分支额度显示自动开启写成功 → toast（useQuotaAutoEnableNotice，与 QuickSetup 路径同语义） */
async function onEditSaved(payload?: { wroteApiKey: boolean; quotaAutoEnabled?: boolean }): Promise<void> {
  const savedId = expandedId.value
  onBodySaved()
  if (payload?.wroteApiKey && savedId) await afterApiKeySave(savedId, true)
  // 第四展示面同源（RX-05）：额度 toast 对象名读同一标签索引（同名行可辨；行未在索引
  // ——broadcast 未回的新建行——回退 id，与 aria/删除确认/占用 toast 同一单点）。
  // expandedId 是 string（手风琴守卫不持品牌类型），键查索引起 ProviderId 收窄。
  notifyQuotaAutoEnabled(payload?.quotaAutoEnabled, savedId ? (providerLabelIndex.value.get(savedId as ProviderId) ?? savedId) : undefined)
}

// ── 删除/移除（wave4 IF3：按 ProviderInfo.kind 走 removeProviderByKind） ──

async function confirmDelete() {
  const target = deleteTarget.value
  if (!target) return
  deleting.value = true
  actionError.value = ''
  try {
    // 按 ProviderInfo.kind 分流（wave4 IF3 + provider-instances 设计）：instance →
    // providerInstances.delete（删除链单点编排，base 与兄弟实例保留）；catalog →
    // removeProviderByKind 清凭据（内置定义保留）；custom → removeProviderByKind 删条目。
    // kind 缺失兼容 'custom'（wave2 聚合层保证 listProviders 返回的 ProviderInfo 已标 kind）。
    if (target.kind === 'instance') {
      await transport.deleteProviderInstance(target.id)
    } else {
      await transport.removeProviderByKind(target.id, target.kind === 'catalog' ? 'catalog' : 'custom')
    }
    // MF-3：同步清理 oauth 内存态（runtime 已清 auth.json 凭据），防重开 QuickSetup 误默认 oauth。
    // 实例行无 OAuth 凭据（凭据在实例文件），跳过防误清同 id base 的 presence。
    if (target.kind !== 'instance') oauth.clearOAuthPresence(target.id)
    if (settingsStore.defaultModel.value.startsWith(`${target.id}/`)) {
      settingsStore.defaultModel.value = ''
    }
    useQuotaStore().clearCache(target.id)
    deleteTarget.value = null
  } catch (e) {
    actionError.value = e instanceof Error ? e.message : String(e)
  } finally {
    deleting.value = false
  }
}
</script>

