<template>
  <!--
    ProviderEditBody —— Provider 手风琴就地编辑体（R4 · 取代 ProviderEditModal 双层 modal）。
    由 ProviderPage 在展开行内渲染，承载原 ProviderEditModal 的全部表单字段：
    凭据（名称/类型/baseUrl/凭证区[OAuth 状态 | apiKey]/authHeader/headers）+ Coding Plan 额度 +
    测试/发现 + 模型清单（custom=ModelListSection / catalog=混合列表）+ sticky save-bar。

    业务编排全在 core 编辑 session（[C4] 三组 module：表单+dirty / discover / 模型 CRUD），
    本组件只做展示 + 事件绑定。
    OAuth 状态机不在此组件（ui 零 renderer import 铁律）：凭证区登录/切换按钮经
    @oauth-login 上抛父组件（ProviderPage 共享单实例 useProviderOAuth，无双 listener）。
    dirty 状态经 @dirty-change 上抛父组件做展开切换检查；保存/取消经 @saved/@cancel 通知父收起。
  -->
  <div class="flex flex-col">
    <!-- 凭据 + 额度 + 验证（左侧区，垂直堆叠） -->
    <div class="flex flex-col gap-4 px-5 py-4">
      <!-- 名称 -->
      <div>
        <Label class="mb-1.5 block text-[length:var(--text-2xs)] font-semibold text-neutral-mid">{{ t('settings.providerEdit.fieldName') }}</Label>
        <Input
          v-model="form.name"
          data-testid="provider-edit-name"
          :placeholder="t('settings.providerEdit.fieldNamePlaceholder')"
        />
      </div>

      <!-- 类型 + 端点（D5 派生展示，逻辑见 provider-catalog-display.ts）：catalog 类型为只读派生文案、端点为「自定义网关」可选框；custom 照旧（provider 级 api/baseUrl 是定义权威）。
           实例行无端点字段（2026-12-04 设计修订：端点随 provider 定义，实例差异 = 凭据 key / 实例 id / 模型启停），只保留类型派生只读文案 -->
      <div data-testid="provider-edit-type-field">
        <Label class="mb-1.5 block text-[length:var(--text-2xs)] font-semibold text-neutral-mid">{{ t('settings.providerEdit.fieldType') }}<span v-if="!isInherited" class="normal-case tracking-normal">{{ t('settings.providerEdit.fieldTypeHint') }}</span></Label>
        <p v-if="isInherited" data-testid="provider-edit-api-derived" class="text-[length:var(--text-xs)] text-neutral-fg">{{ catalogApiText }}</p>
        <Select v-else v-model="form.api">
          <SelectTrigger class="h-9">
            <SelectValue :placeholder="t('settings.providerEdit.selectTypePlaceholder')" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="anthropic-messages">{{ t('settings.providerEdit.apiAnthropic') }}</SelectItem>
            <SelectItem value="openai-completions">{{ t('settings.providerEdit.apiOpenai') }}</SelectItem>
            <SelectItem value="openai-responses">{{ t('settings.providerEdit.apiOpenaiResponses') }}</SelectItem>
          </SelectContent>
        </Select>
      </div>

      <!-- 端点 / Base URL 输入：catalog = 自定义网关可选框（写 models.json provider 级定义，合法）；
           custom = baseUrl（定义权威）；实例行整块缺席（端点随 provider 定义，实例面无端点键） -->
      <div v-if="!isInstance">
        <Label class="mb-1.5 block text-[length:var(--text-2xs)] font-semibold text-neutral-mid">{{ isCatalog ? t('settings.providerEdit.fieldEndpoint') : t('settings.providerEdit.fieldBaseUrl') }}</Label>
        <template v-if="isCatalog">
          <Input :model-value="endpointDraft" data-testid="provider-edit-endpoint" :placeholder="t('settings.providerEdit.fieldEndpointPlaceholder')" @update:model-value="onEndpointInput" />
          <p class="mt-1 text-[length:var(--text-3xs)] text-neutral-dim" data-testid="provider-edit-endpoint-hint">{{ endpointHint }}</p>
        </template>
        <template v-else>
          <Input v-model="form.baseUrl" placeholder="https://api.anthropic.com" />
          <p class="mt-1 text-[length:var(--text-3xs)] text-neutral-dim">{{ t('settings.providerEdit.baseUrlKeepHint') }}</p>
        </template>
      </div>

      <!-- 凭证区（B-1：按 authMethod 条件化——oauth → OAuth 状态区 + 形态切换；
           api_key / env_var / ambient → 现有 API Key 输入不变。切换经确认弹窗，I9 双凭据互斥） -->
      <div v-if="isOauthForm" data-testid="provider-credential-oauth">
        <Label class="mb-1.5 block text-[length:var(--text-2xs)] font-semibold text-neutral-mid">
          {{ t('settings.providerEdit.credentialLabel') }}
        </Label>
        <div class="flex flex-wrap items-center gap-2">
          <span
            v-if="oauthPresent"
            data-testid="oauth-status-loggedin"
            class="flex items-center gap-1.5 text-[length:var(--text-xs)] font-medium text-success"
          >
            <span class="size-1.5 rounded-full bg-success" />
            {{ t('settings.providerEdit.credentialOauthLoggedIn') }}
          </span>
          <span
            v-else
            data-testid="oauth-status-not-loggedin"
            class="text-[length:var(--text-xs)] font-medium text-warn"
          >{{ t('settings.providerEdit.credentialOauthNotLoggedIn') }}</span>
          <span class="flex-1" />
          <Button
            variant="secondary"
            class="h-7 px-2.5 text-[length:var(--text-2xs)] text-neutral-mid"
            data-testid="oauth-relogin-btn"
            @click="emit('oauthLogin')"
          >
            {{ oauthPresent ? t('settings.providerEdit.credentialOauthRelogin') : t('settings.providerEdit.credentialOauthLogin') }}
          </Button>
          <!-- B-1 场景 C：退出登录（runtime config.oauthLogout 移除 auth.json 凭证）。
               RPC 编排在父组件（ui 零 renderer import），经 @oauth-logout 上抛。 -->
          <Button
            variant="ghost"
            class="h-7 px-2.5 text-[length:var(--text-2xs)] text-neutral-dim"
            data-testid="oauth-logout-btn"
            @click="emit('oauthLogout')"
          >
            {{ t('settings.providerEdit.credentialOauthLogout') }}
          </Button>
        </div>
        <p class="mt-1 text-[length:var(--text-3xs)] text-neutral-dim">{{ t('settings.providerEdit.credentialOauthHint') }}</p>
        <Button
          variant="ghost"
          class="mt-1.5 h-auto p-0 text-[length:var(--text-2xs)] text-accent hover:bg-transparent hover:underline"
          data-testid="auth-switch-to-apikey"
          @click="requestAuthSwitch('api_key')"
        >
          {{ t('settings.providerEdit.switchToApiKey') }}
        </Button>
      </div>
      <div v-else data-testid="provider-credential-apikey">
        <Label class="mb-1.5 block text-[length:var(--text-2xs)] font-semibold text-neutral-mid">
          {{ t('settings.providerEdit.fieldApiKey') }}
          <span class="normal-case tracking-normal">{{ t('settings.providerEdit.apiKeyHint') }}</span>
        </Label>
        <div class="flex items-center gap-2">
          <Input
            v-model="form.apiKey"
            :type="showKey ? 'text' : 'password'"
            :placeholder="provider?.apiKeySet ? t('settings.providerEdit.apiKeyPlaceholderSet') : t('settings.providerEdit.apiKeyPlaceholderEmpty')"
            class="flex-1"
            data-testid="provider-edit-apikey"
          />
          <Button
            v-if="form.apiKey !== '' || apiKeyRevealable"
            variant="ghost"
            class="size-8 shrink-0 rounded-sm p-0 text-neutral-dim hover:bg-surface-hover hover:text-neutral-fg"
            :aria-label="form.apiKey === '' ? t('settings.providerEdit.readStoredKey') : (showKey ? t('settings.providerEdit.hideKey') : t('settings.providerEdit.showKey'))"
            data-testid="provider-reveal-apikey"
            :disabled="revealingApiKey"
            :aria-busy="revealingApiKey"
            @click="onToggleKey"
          >
            <EyeOff v-if="showKey" class="size-4" />
            <Eye v-else class="size-4" />
          </Button>
          <Button
            v-if="provider?.apiKeySet && form.apiKey !== API_KEY_CLEAR_SENTINEL"
            variant="ghost"
            class="size-8 shrink-0 rounded-sm p-0 text-neutral-dim hover:bg-danger-soft hover:text-danger"
            :aria-label="t('settings.providerEdit.clearKey')"
            :title="t('settings.providerEdit.clearKey')"
            @click="clearApiKey"
          >
            <Trash2 class="size-4" />
          </Button>
        </div>
        <p class="mt-1 text-[length:var(--text-3xs)] text-neutral-dim">
          {{ t('settings.providerEdit.apiKeyNoteKeep') }}{{ provider?.apiKeySet ? t('settings.providerEdit.apiKeyNoteClear') : '' }}
        </p>
        <!-- 实例行：凭据只支持 API 密钥（provider-instances 开关表 R10：OAuth 实例一期不支持），
             不提供「切换到 OAuth」——OAuth 凭据写 auth.json 同 id 条目，会遮蔽实例密钥 -->
        <p v-if="isInstance" data-testid="provider-instance-oauth-hint" class="mt-1 text-[length:var(--text-3xs)] text-neutral-dim">{{ t('settings.provider.instanceOAuthUnsupported') }}</p>
        <Button
          v-if="oauthSupported && !isInstance"
          variant="ghost"
          class="mt-1.5 h-auto p-0 text-[length:var(--text-2xs)] text-accent hover:bg-transparent hover:underline"
          data-testid="auth-switch-to-oauth"
          @click="requestAuthSwitch('oauth')"
        >
          {{ t('settings.providerEdit.switchToOauth') }}
        </Button>
      </div>

      <!-- authHeader 开关（实例行缺席：请求头属 provider 定义层，实例载荷不带 authHeader——2026-12-04 设计修订） -->
      <div v-if="!isInstance" class="flex items-center justify-between">
        <Label class="text-[length:var(--text-2xs)] font-semibold text-neutral-mid">
          {{ t('settings.providerEdit.fieldAuthHeader') }}
          <span class="normal-case tracking-normal">{{ t('settings.providerEdit.authHeaderHint') }}</span>
        </Label>
        <Switch
          :model-value="form.authHeader"
          data-testid="auth-header-switch"
          :aria-label="t('settings.providerEdit.fieldAuthHeader')"
          @update:model-value="onAuthHeaderChange"
        />
      </div>

      <!-- headers 行编辑（实例行缺席：同 authHeader，请求头不进实例面） -->
      <div v-if="!isInstance" data-testid="headers-editor">
        <Label class="mb-1.5 block text-[length:var(--text-2xs)] font-semibold text-neutral-mid">
          {{ t('settings.providerEdit.customHeaders') }}
          <span class="normal-case tracking-normal">{{ t('settings.providerEdit.customHeadersHint') }}</span>
        </Label>
        <div class="flex flex-col gap-1.5">
          <div
            v-for="(row, i) in headerRows"
            :key="i"
            class="flex items-center gap-1.5"
          >
            <Input
              v-model="row.key"
              :placeholder="t('settings.providerEdit.headerKeyPlaceholder')"
              class="h-8 flex-1 text-[length:var(--text-xs)]"
              @update:model-value="syncHeadersFromRows"
            />
            <Input
              v-model="row.value"
              :placeholder="t('settings.providerEdit.headerValuePlaceholder')"
              class="h-8 flex-1 text-[length:var(--text-xs)]"
              @update:model-value="syncHeadersFromRows"
            />
            <Button
              variant="ghost"
              class="size-8 shrink-0 rounded-sm p-0 text-neutral-dim hover:bg-transparent hover:text-danger [&_svg]:size-3.5"
              :aria-label="t('settings.providerEdit.removeHeader')"
              @click="removeHeader(i)"
            >
              <X />
            </Button>
          </div>
        </div>
        <Button
          variant="ghost"
          class="mt-1.5 h-auto p-0 text-[length:var(--text-2xs)] text-accent hover:bg-transparent hover:underline"
          @click="addHeader"
        >
          {{ t('settings.providerEdit.addHeader') }}
        </Button>
      </div>

      <!-- Coding Plan 额度查询（契约 v2 接线：D3 凭证来源 / D1 齐备性 / D4 开关 / D2 保存并测试）。
           [C1] 零 props 接线：本组件把 quota configure module 实例 provide 给子组件，
           CodingPlanSection 跨 seam 直接持有（原 23 props + 7 emits 逐名管道已删）。 -->
      <CodingPlanSection v-if="quota" />

      <!-- 模型发现（纯展示块抽为 ProviderTestDiscoverSection，编排仍在 useProviderEdit）。
           props 经 useCatalogDisplay().testDiscoverProps 整体接线，派生来源见 provider-catalog-display.ts。
           2026-10-21：「测试连接」入口退役（下沉到模型行 ModelTestButton），本区只发起模型发现。 -->
      <!-- 实例行不提供模型发现：实例模型清单跟随 base（G8），update RPC 不收 models，发现结果无处落盘 -->
      <ProviderTestDiscoverSection
        v-if="!isInstance"
        v-bind="testDiscoverProps"
        @discover="autoDiscover"
      />
    </div>

    <!--
      模型区（B-2 混合列表）。
      wave4 C4 决策边界修订（design §3.6 UI 决策 1，非推翻）：C4 禁止的是「修改内置模型定义」
      ——builtin 条目保持只读（pi 升级自动覆盖编辑无意义）；「追加自定义模型」与「对内置条目做
      参数 override」是 pi 原生支持的合法操作（D1 探针：builtin ∪ override 并集合并），非 C4
      禁止场景——故 catalog provider 开放自定义模型增删，保存只回传 override 条目。
    -->
    <div class="border-t border-border" :data-testid="isCatalog ? 'provider-models-mixed' : isInstance ? 'provider-models-instance' : 'provider-models-editable'">
      <template v-if="isInherited">
        <!-- 只读模型列表（catalog = builtin 条目 / 实例 = 跟随 base 的全部模型；编辑/删除按钮
             刻意缺席——C4 边界；实例级模型清单裁剪 UI 是 provider-instances 设计的显式不做项） -->
        <div class="px-5 py-4" data-testid="provider-models-builtin">
          <Label class="mb-1.5 block text-[length:var(--text-2xs)] font-semibold text-neutral-mid">
            {{ t('settings.providerEdit.builtinModelsLabel') }}
          </Label>
          <p class="mb-2 text-[length:var(--text-3xs)] text-neutral-dim">{{ t('settings.providerEdit.catalogModelsMixedHint') }}</p>
          <ul v-if="readonlyModels.length" class="flex flex-col gap-1">
            <li
              v-for="m in readonlyModels"
              :key="m.id"
              data-testid="builtin-model-row"
              class="flex flex-wrap items-center gap-1.5 rounded-sm bg-surface px-2.5 py-1 text-[length:var(--text-xs)] text-neutral-mid"
            >
              <span class="font-medium text-neutral-fg">{{ m.name || m.id }}</span>
              <span class="text-[length:var(--text-3xs)] text-neutral-dim">{{ m.id }}</span>
              <!-- 官网目录直拉发现条目（D8）：「官网新模型」徽章替代「内置」徽章 + 单条添加入口
                   （点击 → 既有 override 手动表单预填 id，contextWindow 留默认可改；保存前不落盘） -->
              <span v-if="m.discoveredFromCatalog" data-testid="model-badge-discovered"
                class="ml-auto shrink-0 rounded-sm bg-accent-soft px-1.5 py-0.5 text-[9px] font-medium text-accent">{{ t('settings.providerEdit.modelSourceDiscovered') }}</span>
              <span v-else-if="m.catalogFetched" data-testid="model-badge-catalog-fetched"
                class="ml-auto shrink-0 rounded-sm bg-accent-soft px-1.5 py-0.5 text-[9px] font-medium text-accent">{{ t('settings.providerEdit.modelSourceDiscovered') }}</span>
              <span v-else data-testid="model-badge-builtin"
                class="ml-auto shrink-0 rounded-sm bg-surface-hover px-1.5 py-0.5 text-[9px] font-medium text-neutral-mid">{{ t('settings.providerEdit.modelSourceBuiltin') }}</span>
              <!-- builtin 行锁定入口（BL-7 缺口 1）：锁定经 toggleLocked 暂存进 localModels，随既有保存写 models.json -->
              <Button v-if="isCatalog && !m.discoveredFromCatalog" variant="ghost" data-testid="builtin-model-lock-toggle"
                class="h-auto shrink-0 rounded-sm p-0.5 hover:bg-transparent [&_svg]:size-3"
                :class="isReadonlyRowLocked(m.id) ? 'text-accent' : 'text-neutral-dim opacity-50 hover:opacity-100'"
                :aria-label="t(isReadonlyRowLocked(m.id) ? 'settings.providerEdit.modelUnlockTitle' : 'settings.providerEdit.modelLockTitle')"
                :title="t(isReadonlyRowLocked(m.id) ? 'settings.providerEdit.modelUnlockTitle' : 'settings.providerEdit.modelLockTitle')"
                @click.stop="models.toggleLocked(m)"><Lock v-if="isReadonlyRowLocked(m.id)" /><LockOpen v-else /></Button>
              <Button
                v-if="m.discoveredFromCatalog"
                variant="ghost"
                class="h-auto shrink-0 p-0 text-[length:var(--text-2xs)] text-accent hover:bg-transparent hover:underline"
                data-testid="model-add-discovered-btn"
                :aria-label="t('settings.providerEdit.addDiscoveredHint')"
                :title="t('settings.providerEdit.addDiscoveredHint')"
                @click="onAddDiscovered(m)"
              >{{ t('settings.providerEdit.addDiscoveredBtn') }}</Button>
              <!-- 行内测试（2026-10-21 per-model 入口）：只读条目同样可测（测试不改配置） -->
              <ModelTestButton :model-id="m.id" />
            </li>
          </ul>
        </div>
        <!-- override 条目（徽章「自定义」，仅 catalog）：复用 ModelListSection 行编辑能力 + 手动添加入口 -->
        <ModelListSection
          v-if="isCatalog"
          v-model:show-add-model="showAddModel"
          title-key="settings.providerEdit.customModelsLabel"
          :badge-text="t('settings.providerEdit.modelSourceOverride')"
          @add-model="onAddModel"
        />
      </template>
      <ModelListSection
        v-else
        v-model:show-add-model="showAddModel"
        @add-model="onAddModel"
      />
    </div>

    <!-- 形态切换确认弹窗（B-1：I9 双凭据互斥，双向切换均显式确认；取消不动凭证） -->
    <Dialog v-model:open="authSwitchDialogOpen">
      <DialogContent hide-close class="max-w-[360px]" data-testid="auth-switch-confirm-dialog">
        <DialogHeader>
          <DialogTitle>{{ authSwitchDialogTitle }}</DialogTitle>
          <DialogDescription>{{ authSwitchDialogDesc }}</DialogDescription>
        </DialogHeader>
        <div class="flex justify-end gap-2 pt-4">
          <Button
            variant="ghost"
            data-testid="auth-switch-cancel-btn"
            @click="authSwitchDialogOpen = false"
          >
            {{ t('settings.providerEdit.cancel') }}
          </Button>
          <Button data-testid="auth-switch-confirm-btn" @click="confirmAuthSwitch">
            {{ t('settings.providerEdit.switchConfirmBtn') }}
          </Button>
        </div>
      </DialogContent>
    </Dialog>

    <!-- sticky save-bar：dirty 时出现（spec §4.3）。px-5 与展开体同水平 padding（无负 margin）。
         吸底生效的前提 = GroupCard overflow: clip（见 GroupCard.vue：hidden 会建立滚动容器，
         使 sticky 参照卡片自身而失效，保存条会落在展开体末尾、常在视口外）。 -->
    <div
      v-if="isDirty"
      data-testid="provider-save-bar"
      class="sticky bottom-0 flex items-center gap-2 border-t border-border bg-surface px-5 py-3"
    >
      <span class="flex items-center gap-1.5 text-[length:var(--text-xs)] font-semibold text-warn">
        <span class="size-1.5 rounded-full bg-warn" />
        {{ t('settings.provider.unsavedBadge') }}
      </span>
      <span v-if="actionError" class="flex-1 truncate text-[length:var(--text-xs)] text-danger">{{ actionError }}</span>
      <span v-else class="flex-1" />
      <Button
        variant="ghost"
        data-testid="provider-cancel-btn"
        :disabled="saving"
        @click="emit('cancel')"
      >
        {{ t('settings.providerEdit.cancel') }}
      </Button>
      <Button
        data-testid="provider-save-btn"
        :disabled="saving"
        @click="onSave"
      >
        {{ saving ? t('settings.providerEdit.saving') : t('settings.providerEdit.save') }}
      </Button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { Button, Input, Select, SelectTrigger, SelectValue, SelectContent, SelectItem, Switch, Label, Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '@taiji/ui'
import { provide, watch, ref, computed, toRef } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  Eye, EyeOff,
  X, Trash2,
  Lock, LockOpen,
} from '@lucide/vue'
import { matchQuotaPreset, resolveQuotaPresets, type QuotaPreset } from '@taiji/shared'

import type { ProviderInfo } from '@taiji/shared'
// API_KEY_CLEAR_SENTINEL：清除哨兵常量与 core save 链同源（MF-1-9：模板判断不再手写
// 同值字面量，哨兵值变更时按钮显隐与 save 语义不背离）
import { API_KEY_CLEAR_SENTINEL, useProviderEdit } from '@taiji/core'
import { MODEL_LIST_DEPS_KEY, QUOTA_CONFIGURE_MODULE_KEY, useQuotaConfigureFactory } from '../injection-keys'
import CodingPlanSection from '../coding-plan/CodingPlanSection.vue'
import ModelListSection from '../common/ModelListSection.vue'
import ModelTestButton from '../common/ModelTestButton.vue'
import ProviderTestDiscoverSection from './ProviderTestDiscoverSection.vue'
import { useCatalogDisplay } from './provider-catalog-display.js'
import { useSettingsToast as useToast } from '../injection-keys'

const props = defineProps<{
  provider: ProviderInfo | null
  /**
   * auth.json 已有该 provider 的 OAuth 凭据。**三态（MF-1-2）**：undefined = 尚未查询/查询失败
   * （未知），true = 有 OAuth 凭据，false = 已查询且无 OAuth 凭据（父组件 useProviderOAuth
   * 展开时刷新，按 oauthPresenceStatus 取显式三态）。
   */
  oauthPresent?: boolean
  /** 该 provider 支持 OAuth 登录（父组件按 builtinProviders 模板 oauthSupported 判定） */
  oauthSupported?: boolean
  /** quota presets 合并视图（remote-config 域 2，renderer 自 store 传入；缺省回落编译期基线） */
  quotaPresets?: QuotaPreset[]
}>()
const emit = defineEmits<{
  /** 保存成功（wroteApiKey=本次写入非空 apiKey，父组件据此做「配置完即自动启用」；
   * quotaAutoEnabled=新建分支自动开启 coding-plan 额度显示写成功，父组件 toast） */
  saved: [payload?: { wroteApiKey: boolean; quotaAutoEnabled?: boolean }]
  cancel: []
  /** dirty 状态变化（true=有未保存改动）。父组件用于展开切换检查 */
  dirtyChange: [value: boolean]
  /** OAuth 登录/重新登录（B-1：父组件驱动共享 useProviderOAuth 状态机 + OAuthDialog，单实例无双 listener） */
  oauthLogin: []
  /** OAuth 退出登录（B-1 场景 C：父组件调 config.oauthLogout 移除 auth.json 凭证并刷新 presence） */
  oauthLogout: []
}>()

const { t } = useI18n()
const { info: toastInfo, error: toastError } = useToast()

// wave4 C4 边界修订（B-2）：catalog provider 的 builtin 条目只读，override 条目开放增删
// （追加自定义模型是 pi 原生支持的合法操作，见模板区注释）。kind 缺失当作 custom（向后兼容）。
const isCatalog = computed(() => props.provider?.kind === 'catalog')
// provider 实例行（provider-instances 设计）：协议 / 模型清单跟随 base，与 catalog 同为「继承型」
// 展示（类型只读）；差别在保存走 updateProviderInstance（core form module 分流）、
// 不提供 OAuth 切换 / 模型发现 / override 编辑，且无端点 / authHeader / headers 输入
// （2026-12-04 设计修订：实例 = 纯凭据身份，端点与请求头随 provider 定义）。
const isInstance = computed(() => props.provider?.kind === 'instance')
const isInherited = computed(() => isCatalog.value || isInstance.value)

/** 只读模型条目：catalog = builtin 来源条目（override 条目在 localModels 内经 ModelListSection 编辑）；实例 = 跟随 base 的全部模型 */
const readonlyModels = computed(() => (isInstance.value
  ? props.provider?.models ?? []
  : props.provider?.models.filter((m) => m.source === 'builtin') ?? []))

// ── Coding Plan 额度查询：自动关联 + 配置 ──
const matchedPreset = computed(() => {
  const p = props.provider
  // quotaPresets 未下发（store 初始空数组 / RPC 失败 / mock 轨）显式回落编译期基线；生产由
  // renderer 传合并视图。回落判据取空态而非 nullish——store 初值是 `[]` 不是 undefined，
  // `??` 盖不住空数组（契约见 resolveQuotaPresets）。
  // matchQuotaPreset 的 presets 形参契约必填（无缺省）——调用点显式写回落表达式，
  // 堵「漏传静默读基线」通道（远程 presets 下发后展示链与 runtime 匹配链读同一权威）。
  return matchQuotaPreset({ baseUrl: p?.baseUrl, name: p?.name }, resolveQuotaPresets(props.quotaPresets))
})

// 业务编排全在 core 三组 module（[C4] 31 成员扁平返回结构收敛为 form / discover / models 三组
// 子 interface，调用方按组消费）。整份 session 传给展示接线 composable（useCatalogDisplay
// 按组读 test 状态与模型数）；本组件每组只解构模板绑定所需成员，不再逐名消费 28 名扁平面。
const edit = useProviderEdit(toRef(props, 'provider'), { t })
const { form: formEdit, discover, models } = edit
// form 组：表单草稿 + dirty/快照 + headers CRUD + save（模板 v-model 绑 draft）。
// setActionError/clearActionError 是动作错误唯一写入口（MF-1-7：带来源标签，
// headers 来源错误的清除按 source 判定）
const {
  draft: form,
  headerRows,
  showKey,
  revealingApiKey,
  revealApiKey,
  apiKeyPendingDraft,
  saving,
  actionError,
  setActionError,
  clearActionError,
  isDirty,
  save,
  clearApiKey,
  addHeader,
  removeHeader,
  syncHeadersFromRows,
} = formEdit
// discover 组：探活编排（结果状态经 useCatalogDisplay 转 testDiscoverProps）
const { testModel, testingModelIds, modelTestResults, autoDiscover, canTest } = discover
// models 组：清单 CRUD（addModel 抛错由 onAddModel 捕获填 actionError）
const { showAddModel, addModel } = models

/** 发现条目单条添加（D8）：预填 id 进既有手动表单（其余草稿位出厂默认可改）并展开表单；
 *  预填不落盘——用户点「添加」进清单后仍要走保存才写 models.json（与手动添加同一链路）。 */
function onAddDiscovered(m: { id: string }): void {
  models.prefillAddForm(m.id)
  showAddModel.value = true
}

/** builtin 只读行锁定回显：优先取 localModels 暂存态（点击后未保存也即时回显），回落 props 值。 */
function isReadonlyRowLocked(id: string): boolean { return models.localModels.value.find(x => x.id === id)?.userLocked ?? props.provider?.models.find(x => x.id === id)?.userLocked ?? false }

// [C1] quota configure module 实例：经注入的工厂（renderer 实现）按当前编辑体落盘，
// provide 给 CodingPlanSection 跨 seam 直接持有。工厂缺失（壳未接线）时不渲染该区块
// （v-if），不留 noop 兼容层。输入里的 providerApiKeyDraft 是 §7.4「已填未保存」文案的
// carry-in 槽位（表单草稿归 useProviderEdit，判定式含清除哨兵语义，在 module 内）。
const quotaFactory = useQuotaConfigureFactory()
const quota = quotaFactory?.({
  provider: toRef(props, 'provider'),
  preset: matchedPreset,
  providerOauthPresent: computed(() => props.oauthPresent === true),
  providerApiKeyDraft: apiKeyPendingDraft,
})
if (quota) provide(QUOTA_CONFIGURE_MODULE_KEY, quota)

// catalog 展示字段（类型只读派生文案 + 端点自定义网关；设计 D5）+ 测试连接区 props 接线（M3b）
// ——逻辑在同目录 composable（受本组件行数约束抽出；runtime 已下发派生值，此处只做展示转译）。
// 第 4 参传 isCatalog（非 isInherited）：端点草稿 / 网关写回只属 catalog 定义面，实例行
// 不得经 onEndpointInput / syncBeforeSave 触碰 form.baseUrl（实例载荷无端点键）。
const { apiText: catalogApiText, endpointDraft, endpointHint, onEndpointInput, syncBeforeSave, testDiscoverProps } =
  useCatalogDisplay(toRef(props, 'provider'), edit, t, isCatalog)

// ── B-1 凭证区条件化（需 form 已就绪，故置于 useProviderEdit 之后） ──

/** oauth 形态 → OAuth 状态区；api_key / env_var / ambient → 现有 API Key 输入（现状不动） */
const isOauthForm = computed(() => form.authMethod === 'oauth')

/**
 * 可回显的已存 apiKey（SG-7）：apiKeySet 为真且不是 OAuth 形态，且 presence **显式为 false**
 * （已查询确认 auth.json 无 OAuth 凭据）。
 * runtime 回显通道对 auth.json 的 OAuth 凭据固定 notRevealable（OAuth token 永不出协议面），
 * 此时渲染眼睛只会得到必然失败的 available:false 提示；「改用 API Key」尚未保存时 props 仍是
 * oauth，同样没有可回显的 api_key 凭据。**旧数据无 authMethod 标注**时（auth.json 已有 oauth
 * 凭据、models.json 无 apiKey ⇒ authMethod=undefined 而 apiKeySet=true）靠 presence 兜底
 * 判为不可回显。
 * MF-1-2：presence 未知（undefined = 尚未查询/查询失败）一律不渲染眼睛——异步刷新期间与
 * 查询失败分支都不得出现「点了必失败」的可点按钮；不能把「未查询」当作「无凭据」。
 * 用户已输入的草稿仍可点眼睛做显隐（v-if 另一分支）。
 */
const apiKeyRevealable = computed(() => (
  props.provider?.apiKeySet === true
  && props.provider?.authMethod !== 'oauth'
  && props.oauthPresent === false
))

/** 形态切换目标（非 null = 确认弹窗打开） */
const pendingAuthSwitch = ref<'api_key' | 'oauth' | null>(null)
const authSwitchDialogOpen = computed({
  get: () => pendingAuthSwitch.value !== null,
  set: (open: boolean) => { if (!open) pendingAuthSwitch.value = null },
})
const authSwitchDialogTitle = computed(() => pendingAuthSwitch.value === 'oauth'
  ? t('settings.providerEdit.switchToOauthConfirmTitle')
  : t('settings.providerEdit.switchToApiKeyConfirmTitle'))
const authSwitchDialogDesc = computed(() => pendingAuthSwitch.value === 'oauth'
  ? t('settings.providerEdit.switchToOauthConfirmDesc')
  : t('settings.providerEdit.switchToApiKeyConfirmDesc'))

/** 发起形态切换（I9 双凭据互斥——确认后才动凭证形态） */
function requestAuthSwitch(target: 'api_key' | 'oauth'): void {
  pendingAuthSwitch.value = target
}

/** 确认切换：oauth→api_key 改本地形态（保存时 apiKey 覆写 auth.json OAuth 凭证，catalog 原生 I9）；
 *  api_key→oauth 上抛 oauthLogin（父驱动 flow，成功后 authMethod='oauth' 持久化并广播回推） */
function confirmAuthSwitch(): void {
  const target = pendingAuthSwitch.value
  pendingAuthSwitch.value = null
  if (target === 'api_key') {
    form.authMethod = 'api_key'
  } else if (target === 'oauth') {
    emit('oauthLogin')
  }
}

// reka Switch 的 update:modelValue payload 是宽联合，先运行时检查收窄再进表单写入
// （对齐 ModelListSection onCtxSelect/onStrategySelect 的 unknown+guard 范式），不用模板
// as 断言把非法 payload 直接放行。
function onAuthHeaderChange(value: unknown): void {
  if (typeof value !== 'boolean') return
  form.authHeader = value
}

// ModelListSection 经 MODEL_LIST_DEPS_KEY typed seam 拿到模型 CRUD module（C4：原
// provide('modelListDeps') 11 成员无型缝收编为整 module + providerApi 派生）。
// providerApi（ModelListSection 据此选 compat 字段集，design D5 消费点表）：
// catalog 的 provider 级协议 = runtime 派生值（ProviderInfo.api；混合协议 → undefined），
// **不取 form.api**——composable 对 catalog 的回填是 `p.api ?? 'anthropic-messages'`
// （三值 Select 历史兜底，对 catalog 无用户语义），拿它会把混合 provider 误判成
// anthropic-messages 的 compat 字段集；undefined 时 ModelListSection 走通用字段集，
// 并由模型自身 api 回落（见 ModelListSection compat 判定）。
provide(MODEL_LIST_DEPS_KEY, {
  ...models,
  providerApi: computed(() => isCatalog.value ? props.provider?.api : form.api),
  // per-model 行内测试编排（discover module 状态切片；ModelListSection 行内按钮 + builtin 行共用）
  modelTest: {
    results: modelTestResults,
    testingIds: testingModelIds,
    canTest,
    test: testModel,
  },
})

// dirty 上抛父组件（展开切换检查）。immediate 让父组件初始即知当前 dirty 态
watch(isDirty, (v) => emit('dirtyChange', v), { immediate: true })

/**
 * 眼睛按钮（2026-10-18）：草稿非空 = 纯显隐切换；草稿为空（= 已存 key 未回显）→ 按需拉取回显
 * （只写入草稿 + 明文显示，不置 dirty、保存不回写——见 provider-edit-form.revealApiKey）。
 * 回显失败走 toast：保存条仅在 dirty 时渲染，不能把失败文案押在它身上（C-proc-21 可见反馈）。
 */
async function onToggleKey(): Promise<void> {
  if (form.apiKey !== '') {
    showKey.value = !showKey.value
    return
  }
  const result = await revealApiKey()
  if (!result.ok) toastError(result.error)
}

/** 添加模型：捕获 addModel 校验错填到 actionError（save-bar 显示；来源标签 models，MF-1-7） */
function onAddModel(): void {
  clearActionError()
  try {
    addModel()
  } catch (e) {
    setActionError('models', e instanceof Error ? e.message : String(e))
  }
}

/** 保存成功 → toast 反馈 + 上抛 @saved（父组件收起展开行；状态经 onProviders 订阅推回） */
async function onSave(): Promise<void> {
  // catalog 端点按输入框归一：form.baseUrl 初值是 runtime 派生端点（展示信息，不是用户网关），
  // 未改动直接保存会把它当网关写回并冻结成覆盖式网关——非空 = 设置网关 / 空 = 显式清除网关
  syncBeforeSave()
  const result = await save()
  if (result.ok) {
    toastInfo(t('settings.saved'))
    emit('saved', { wroteApiKey: result.wroteApiKey, quotaAutoEnabled: result.quotaAutoEnabled })
  }
}
</script>
