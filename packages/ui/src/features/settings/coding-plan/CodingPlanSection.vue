<template>
  <!--
    CodingPlanSection —— Q1 行内折叠条形态（方案 A 精简裁决）：
    - 平时收起为紧凑条：标题「额度查询」+ 状态摘要（未配置 / 类型·未开启 / 已开启 + 类型 + 窗口%），
      右侧「启用额度查询」开关（D4 纯配置位即时落盘不查询；未选类型不渲染开关，守 D8）+ 展开箭头。
    - 展开面板用 v-show 保留控件挂载；D8 分层与 D1 齐备性门控仍由 v-if 决定。
    - 未选类型只渲染类型下拉，不再输出教学说明句（用户裁决删 quotaTypeFirstHint 段落）。
    - 全部既有 quota-* testid 与 module 动作契约保留，仅重排布局。
  -->
  <div class="mt-3 flex flex-col" data-testid="coding-plan-section">
    <div class="flex min-h-[38px] items-center gap-2 rounded-md bg-surface-2 px-2.5 py-1">
      <Button
        variant="ghost"
        class="h-auto min-w-0 flex-1 justify-start gap-2 px-0 py-0.5 text-left hover:bg-transparent"
        :aria-expanded="open"
        data-testid="quota-compact-bar"
        @click="open = !open"
      >
        <span class="shrink-0 text-[length:var(--text-xs)] font-semibold text-neutral-fg-2">{{ t('settings.providerEdit.quotaCompactTitle') }}</span>
        <span class="min-w-0 truncate text-[length:var(--text-2xs)] text-neutral-dim">
          <span v-if="view.type.undetermined">{{ t('settings.providerEdit.quotaCompactUnconfigured') }}</span>
          <span v-else-if="!view.enabled">{{ quotaTypeLabel }} · {{ t('settings.providerEdit.quotaCompactDisabled') }}</span>
          <span v-else class="inline-flex items-center gap-1.5">
            <span class="font-medium text-accent">{{ t('settings.providerEdit.quotaCompactEnabled') }}</span>
            <span>{{ quotaTypeLabel }}</span>
            <template v-if="compactWindowSummary"><span>·</span><span class="tabular-nums text-neutral-fg-2">{{ compactWindowSummary }}</span></template>
          </span>
        </span>
      </Button>

      <Switch
        v-if="!view.type.undetermined"
        :model-value="view.enabled"
        data-testid="quota-enabled-switch"
        :disabled="view.configuring"
        :aria-label="t('settings.providerEdit.quotaEnable')"
        :title="t('settings.providerEdit.quotaEnableHintIdle')"
        @update:model-value="onToggleEnabled"
      />
      <Button
        variant="ghost"
        class="size-6 shrink-0 rounded-sm p-0 text-neutral-dim hover:text-neutral-fg"
        :aria-expanded="open"
        :aria-label="t('settings.providerEdit.quotaCompactToggle')"
        data-testid="quota-compact-toggle"
        @click="open = !open"
      >
        <ChevronDown class="size-3.5 transition-transform duration-[var(--duration-fast)]" :class="open ? '' : '-rotate-90'" />
      </Button>
    </div>

    <div v-show="open" class="mt-1.5 flex flex-col rounded-md bg-surface-2 px-3 py-2.5" data-testid="quota-compact-panel">
      <div class="flex flex-wrap items-center gap-2">
        <Select
          :model-value="view.type.selected"
          @update:model-value="selectType"
        >
          <SelectTrigger class="h-8 w-[168px] text-[length:var(--text-xs)]" data-testid="quota-type-select">
            <SelectValue :placeholder="t('settings.providerEdit.quotaTypePlaceholder')" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem
              v-for="opt in view.type.options"
              :key="opt.value"
              :value="opt.value"
            >{{ opt.label }}</SelectItem>
          </SelectContent>
        </Select>

        <template v-if="!view.type.undetermined">
          <div
            v-if="view.credential.form !== 'cookie' && view.credential.exclusiveApplicable"
            data-testid="quota-credential-source"
            class="inline-flex gap-0.5 rounded-sm bg-bg-input p-0.5"
            role="group"
            :aria-label="t('settings.providerEdit.quotaCredentialSourceLabel')"
          >
            <Button
              variant="ghost"
              class="h-6 rounded-sm px-2.5 text-[length:var(--text-2xs)]"
              :class="draft.credentialSource === 'provider' ? 'bg-surface-2 text-neutral-fg' : 'text-neutral-dim'"
              :aria-pressed="draft.credentialSource === 'provider'"
              :disabled="!view.credential.providerAvailable"
              data-testid="quota-source-provider-btn"
              @click="setCredentialSource('provider')"
            >{{ t('settings.providerEdit.quotaSourceProvider') }}</Button>
            <Button
              variant="ghost"
              class="h-6 rounded-sm px-2.5 text-[length:var(--text-2xs)]"
              :class="draft.credentialSource === 'exclusive' ? 'bg-surface-2 text-neutral-fg' : 'text-neutral-dim'"
              :aria-pressed="draft.credentialSource === 'exclusive'"
              data-testid="quota-source-exclusive-btn"
              @click="setCredentialSource('exclusive')"
            >{{ t('settings.providerEdit.quotaSourceExclusive') }}</Button>
          </div>
          <span class="min-w-1 flex-1" />
          <a
            v-if="view.help"
            :href="view.help.url"
            target="_blank"
            rel="noopener"
            class="inline-flex shrink-0 items-center gap-1 text-[length:var(--text-2xs)] text-accent hover:underline"
            :title="`${view.help.text} · ${view.help.url}`"
          >
            {{ t('settings.providerEdit.quotaGetCredential') }}
            <ExternalLink class="size-3" />
          </a>
          <Button
            class="h-7 shrink-0 gap-1 px-2.5 text-[length:var(--text-2xs)]"
            :disabled="!view.readiness.ready || view.configuring"
            data-testid="quota-save-test-btn"
            @click="saveAndTest()"
          >
            <Loader2 v-if="view.configuring" class="animate-spin" />
            {{ view.configuring ? t('settings.providerEdit.quotaSaveAndTestRunning') : t('settings.providerEdit.quotaSaveAndTest') }}
          </Button>
        </template>
      </div>

      <template v-if="!view.type.undetermined">
        <p
          v-if="!view.readiness.ready"
          class="mt-1.5 text-[length:var(--text-2xs)] text-neutral-dim"
          data-testid="quota-ready-hint"
        >{{ t('settings.providerEdit.quotaReadyHint') }}</p>

        <div v-if="view.credential.form === 'cookie'" class="mt-2" data-testid="quota-cookie-block">
          <Label class="mb-1 block text-[length:var(--text-2xs)] text-neutral-mid">
            Cookie
            <span class="font-normal text-neutral-dim">· {{ fieldBadgeLabel(isMissing('cookie')) }}</span>
          </Label>
          <Textarea
            v-model="draft.cookie"
            class="min-h-[52px] resize-y font-mono text-[length:var(--text-2xs)]"
            :placeholder="t('settings.providerEdit.quotaCookiePlaceholder')"
            data-testid="quota-cookie-input"
            @focus="selectSecretMask('cookie', $event)"
          />
          <p
            v-if="isMissing('cookie')"
            class="mt-1 text-[length:var(--text-2xs)] text-warn"
            data-testid="quota-missing-cookie"
          >{{ missingHint('cookie') }}</p>
          <div v-if="view.cookieRefresh.available" class="mt-1.5 flex flex-wrap items-center gap-2" data-testid="quota-cookie-refresh">
            <Button
              class="h-6 gap-1 px-2 text-[length:var(--text-2xs)]"
              :disabled="view.cookieRefresh.running || view.cookieRefresh.remoteDisabled"
              :title="view.cookieRefresh.remoteDisabled ? t('remoteMode.quotaCookieRefresh') : undefined"
              data-testid="quota-cookie-refresh-btn"
              @click="refreshCookie()"
            >
              <Loader2 v-if="view.cookieRefresh.running" class="animate-spin" />
              {{ cookieRefreshButtonText }}
            </Button>
            <span
              v-if="view.cookieRefresh.remoteDisabled && !view.cookieRefresh.running"
              class="text-[length:var(--text-2xs)] text-warn"
              data-testid="quota-cookie-refresh-remote-hint"
            >{{ t('remoteMode.quotaCookieRefresh') }}</span>
            <span
              v-if="cookieRefreshStatusText"
              class="text-[length:var(--text-2xs)]"
              :class="view.cookieRefresh.result === 'fail' ? 'text-danger' : 'text-neutral-dim'"
              data-testid="quota-cookie-refresh-status"
            >{{ cookieRefreshStatusText }}</span>
          </div>
        </div>

        <div v-else class="mt-2 flex flex-col gap-1.5">
          <p
            v-if="view.credential.exclusiveApplicable"
            class="text-[length:var(--text-2xs)] text-neutral-dim"
            data-testid="quota-source-hint"
          >{{ sourceHintText }}</p>
          <div
            v-if="view.credential.exclusiveApplicable && draft.credentialSource === 'exclusive'"
            data-testid="quota-exclusive-key-block"
          >
            <Label class="mb-1 block text-[length:var(--text-2xs)] text-neutral-mid">
              {{ t('settings.providerEdit.quotaApiKey') }}
              <span class="text-neutral-dim">· {{ fieldBadgeLabel(isMissing('apiKey')) }}</span>
            </Label>
            <Input
              v-model="draft.apiKey"
              type="password"
              class="h-8 font-mono text-[length:var(--text-2xs)]"
              :placeholder="exclusiveKeyPlaceholder"
              data-testid="quota-apikey-input"
              @focus="selectSecretMask('apiKey', $event)"
            />
            <p
              v-if="isMissing('apiKey')"
              class="mt-1 text-[length:var(--text-2xs)] text-warn"
              data-testid="quota-missing-apikey"
            >{{ missingHint('apiKey') }}</p>
          </div>
          <p
            v-else-if="view.credential.providerWarning"
            class="text-[length:var(--text-2xs)] text-warn"
            data-testid="quota-provider-credential-warning"
          >{{ providerCredentialWarningText }}</p>
        </div>

        <div
          v-for="param in view.params"
          :key="param.key"
          class="mt-2"
          :data-testid="`quota-param-block-${param.key}`"
        >
          <Label class="mb-1 block text-[length:var(--text-2xs)] text-neutral-mid">
            {{ param.label }}
            <span class="text-neutral-dim">· {{ fieldBadgeLabel(isParamMissing(param)) }}</span>
          </Label>
          <Input
            :model-value="draft.params[param.key] ?? ''"
            class="h-8 font-mono text-[length:var(--text-2xs)]"
            :placeholder="param.placeholder ?? ''"
            :data-testid="`quota-param-input-${param.key}`"
            @update:model-value="setParamDraft(param.key, $event)"
          />
          <p
            v-if="isParamMissing(param)"
            class="mt-1 text-[length:var(--text-2xs)] text-warn"
            :data-testid="`quota-missing-param-${param.key}`"
          >{{ missingHint('param') }}</p>
          <p v-if="param.helpText" class="mt-0.5 text-[length:var(--text-2xs)] text-neutral-dim">{{ param.helpText }}</p>
        </div>

        <div v-if="test.status === 'success' && test.row" class="mt-2.5" data-testid="quota-result">
          <div class="flex items-center gap-1.5 text-[length:var(--text-2xs)] text-success">
            <CheckCircle2 class="size-3" />
            {{ t('settings.providerEdit.quotaTestSuccess') }}
            <span v-if="test.lastFetchAt" class="text-neutral-dim">· {{ formatTimeAgo(test.lastFetchAt) }}</span>
          </div>
          <div class="mt-1.5 rounded-sm bg-bg-input px-2.5 py-1.5" data-testid="quota-result-windows">
            <QuotaWindowList :windows="visibleWindows" :labels="windowLabels" tone="current" />
          </div>
        </div>

        <div v-if="test.status === 'error'" class="mt-2.5" data-testid="quota-error">
          <div class="flex items-center gap-1.5 text-[length:var(--text-2xs)] text-danger" data-testid="quota-error-msg">
            <AlertCircle class="size-3" />
            {{ failMessage }}
          </div>
          <Button
            v-if="view.credential.form === 'cookie'"
            variant="ghost"
            class="mt-1 h-auto p-0 text-[length:var(--text-2xs)] text-accent hover:bg-transparent hover:underline"
            data-testid="quota-update-cookie-btn"
            @click="clearCookieDraft"
          >
            {{ t('settings.providerEdit.quotaUpdateCookie') }}
          </Button>
          <Button
            v-if="test.row"
            variant="ghost"
            class="mt-1 ml-2 h-auto p-0 text-[length:var(--text-2xs)] text-accent hover:bg-transparent hover:underline"
            data-testid="quota-toggle-last-success"
            @click="showLastSuccess = !showLastSuccess"
          >
            {{ showLastSuccess ? t('settings.providerEdit.collapse') : t('settings.providerEdit.quotaLastSuccessToggle') }}
          </Button>
          <div v-if="showLastSuccess && test.row" class="mt-1.5 rounded-sm bg-bg-input px-2.5 py-1.5" data-testid="quota-last-success">
            <p v-if="test.lastFetchAt" class="mb-1 text-[length:var(--text-3xs)] text-neutral-dim">
              {{ t('settings.providerEdit.quotaLastSuccessAt', { time: formatAbsoluteTime(test.lastFetchAt) }) }}
            </p>
            <QuotaWindowList :windows="visibleWindows" :labels="windowLabels" tone="muted" />
          </div>
        </div>

        <p v-if="view.configureError" class="mt-1.5 text-[length:var(--text-2xs)] text-danger" data-testid="quota-configure-error">{{ view.configureError }}</p>
      </template>
    </div>
  </div>
</template>


<script setup lang="ts">
/**
 * CodingPlanSection 消费方（C1 deep module seam）：
 * - 状态 = module 三个透镜（draft / view / test），写入 = 3 个动作 / 草稿直写；
 *   无 props / 无 emits（原 23 props + 7 emits 的逐名管道已删）
 * - 本组件只保留展示职责：i18n 映射（失败文案表 / 徽标 / 提示）、布局分层（D8）、
 *   「查看上次成功数据」折叠态
 */
import { Button, Switch, Label, Textarea, Input, Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from '@taiji/ui'
import { computed, ref } from 'vue'
import { Loader2, CheckCircle2, AlertCircle, ChevronDown, ExternalLink } from '@lucide/vue'
import { useI18n } from 'vue-i18n'
import { formatQuotaTimeAgo } from './format-time-ago'

import { formatQuotaPct, type QuotaCredentialSource } from '@taiji/shared'
import { QUOTA_SECRET_MASK, isQuotaParamMissing } from '@taiji/core'
import type { QuotaParamView } from '@taiji/core'
import { useQuotaConfigureModule } from '../injection-keys'
import QuotaWindowList from './QuotaWindowList.vue'

/** 字段级缺口的显式白名单（§7.4：只对这些键查 i18n，'type' 走 D8 分支根本不进提示渲染）。 */
type MissingField = 'cookie' | 'apiKey' | 'param'

const MISSING_HINT_KEYS: Record<MissingField, string> = {
  cookie: 'settings.providerEdit.quotaMissingCookie',
  apiKey: 'settings.providerEdit.quotaMissingApiKey',
  param: 'settings.providerEdit.quotaMissingParam',
}

const { t } = useI18n()

/** quota configure module 实例（ProviderEditBody provide；缺失 = 接线错误，loud fail） */
const { draft, view, test, selectType, setEnabled, saveAndTest, refreshCookie } = useQuotaConfigureModule()

/** 类型下拉变更：非字符串检查在 module selectType 内（reka Select 的宽联合 payload） */

/** 拨动启用开关：reka Switch 的 update 是宽联合类型，`=== true` 布尔窄化后交给 module（D4） */
function onToggleEnabled(value: unknown): void {
  void setEnabled(value === true)
}

/** 凭证来源切换（D3）：只改草稿这一个字段，随 saveAndTest 落盘 */
function setCredentialSource(value: QuotaCredentialSource): void {
  draft.value.credentialSource = value
}

/**
 * 用户维度参数草稿写入（2026-10 泛化，原 v-model 直绑 draft.workspace）：动态键赋值——
 * reka Input 的 update:modelValue 是宽联合类型，只放字符串通过（非字符串检查，同 selectType 范式）。
 */
function setParamDraft(key: string, value: unknown): void {
  if (typeof value !== 'string') return
  draft.value.params = { ...draft.value.params, [key]: value }
}

/** 失败态点「更新 Cookie」：清空草稿引导重贴（清的是草稿不是磁盘，D7） */
function clearCookieDraft(): void {
  draft.value.cookie = ''
}

/** cookie 自动续期按钮文字（进行中换文案 + spinner；状态判定在 module view.cookieRefresh）。 */
const cookieRefreshButtonText = computed<string>(() => (
  view.value.cookieRefresh.running
    ? t('settings.providerEdit.quotaCookieAutoRefreshRunning')
    : t('settings.providerEdit.quotaCookieAutoRefresh')
))

/**
 * cookie 自动续期状态文案：成功态跨重查保留（succeededAt 记时刻），与测试结果区的
 * 查询成败并列呈现——「续期成功 + 查询失败」不再与「续期失败」混淆；失败显示 module
 * 拼好的错误（main 侧 error 透传，无则 i18n 兜底）。
 */
const cookieRefreshStatusText = computed<string>(() => {
  const { result, succeededAt } = view.value.cookieRefresh
  if (result === 'ok') {
    // 完成时刻与「上次成功查询」（formatAbsoluteTime）同款展示
    const time = succeededAt === null ? '' : ` · ${formatAbsoluteTime(succeededAt)}`
    return `${t('settings.providerEdit.quotaCookieAutoRefreshOk')}${time}`
  }
  if (result === 'fail') return view.value.cookieRefresh.error
  return ''
})

/**
 * 密文掩码哨兵聚焦全选（D7）：点进输入框即选中掩码串，直接粘贴新值覆盖；不动则掩码展示
 * 保持原样（哨兵保存侧识别为「保留既存」，误保存也不会覆盖真实凭证）。
 */
function selectSecretMask(field: 'cookie' | 'apiKey', e: FocusEvent): void {
  if (draft.value[field] !== QUOTA_SECRET_MASK) return
  if (e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLInputElement) {
    e.target.select()
  }
}

/** 三窗口标签（i18n 化，与 QuotaWins 顺序对齐：5h / 本周 / 本月）。 */
const windowLabels = [
  t('settings.providerEdit.quotaWindow5h'),
  t('settings.providerEdit.quotaWindowWeek'),
  t('settings.providerEdit.quotaWindowMonth'),
]

/** 可见窗口项（过滤 pct=null 的 ∞ 窗口；B-3 双轨携带 used/limit/unit 绝对量）。 */
interface VisibleWindow {
  idx: number
  pct: number | null
  resetSec: number | null
  used?: number | null
  limit?: number | null
  unit?: 'requests' | 'tokens' | 'credits' | null
}

const visibleWindows = computed<VisibleWindow[]>(() => {
  const row = test.value.row
  if (!row) return []
  return row.wins.map((w, i) => ({ idx: i, pct: w.pct, resetSec: w.resetSec, used: w.used, limit: w.limit, unit: w.unit }))
})

/** 「查看上次成功数据」展开态（B-3 / design §3.4：失败态下旧缓存折叠展示） */
const showLastSuccess = ref(false)

/** Q1 折叠面板展开态（默认收起；仅本地展示位，不写盘不发请求） */
const open = ref(false)
/** 摘要窗口数上限：只取前两个窗口（5h / 本周）组成紧凑摘要 */
const QUOTA_SUMMARY_WINDOW_COUNT = 2

const quotaTypeLabel = computed<string>(() => {
  const sel = view.value.type.selected
  const opt = view.value.type.options.find((o) => o.value === sel)
  return opt?.label ?? String(sel ?? '')
})

/** 已有本次会话成功结果时拼「5h 24% · 本周 61%」摘要；无结果（未查询过）返回空串不编造数字 */
const compactWindowSummary = computed<string>(() => {
  const row = test.value.row
  if (!row) return ''
  const parts: string[] = []
  const n = Math.min(QUOTA_SUMMARY_WINDOW_COUNT, row.wins.length)
  for (let i = 0; i < n; i++) {
    const w = row.wins[i]
    if (w && w.pct !== null) parts.push(`${windowLabels[i] ?? ''} ${formatQuotaPct(w.pct)}%`)
  }
  return parts.join(' · ')
})

/** 缺口判定（cookie / apiKey 直查 readiness.missing；'type' 已在模板层走 D8 分支，不进入本判定） */
function isMissing(key: 'cookie' | 'apiKey'): boolean {
  return view.value.readiness.missing.includes(key)
}

/**
 * 必填 param 的 per-key 缺口判定（判据 SSOT = core isQuotaParamMissing，与 readiness 的
 * param 检查同源）：missing 的 'param' 条目按键聚合、不编码 key，多必填参数时无法从
 * missing 定位到框——缺口提示 / 徽标只挂在真正缺的那个输入框下。
 */
function isParamMissing(param: QuotaParamView): boolean {
  return isQuotaParamMissing(param, draft.value.params)
}

/** 字段级提示文案（显式白名单查 i18n，不写 missing 兜底循环——让「'type' 不配文案」成为结构保证） */
function missingHint(key: MissingField): string {
  return t(MISSING_HINT_KEYS[key])
}

/**
 * 专属 Key 输入框占位（D7）：与徽标同源读 readiness.missing —— 有缺口时给「粘贴 Key」指引，
 * 无缺口时说明「已配置，输入新值可覆盖」。历史实现读磁盘标记（provider.quota.apiKeySet），在 D5
 * 类型切换（旧 Key 归属失效）态下会与「必填」徽标同屏矛盾（徽标说必填、占位说已配置）。
 * 无缺口 ∧ 草稿为空 ⟺ 磁盘已配置（readiness 专属 Key 分支的判定语义），无需第二份复算。
 */
const exclusiveKeyPlaceholder = computed<string>(() => (isMissing('apiKey')
  ? t('settings.providerEdit.quotaExclusiveKeyPlaceholder')
  : t('settings.providerEdit.quotaApiKeySetPlaceholder')))

/**
 * 字段徽标（「已配置 / 必填」，§7.4 徽标取值规则）。入参 = 缺口判定结果（cookie / 专属
 * Key 用 isMissing(key)，param 用 isParamMissing(param)），与字段级提示**同源**。
 * missing 是唯一编码了凭证归属规则（D5：类型切换后旧 cookie / 旧专属 Key 归属失效）的
 * 派生量，因此「无缺口」⟺「该字段此刻有效」，正是徽标要表达的语义（不是「磁盘上曾存过一份」）。
 * 用磁盘原始标记（provider.quota.cookieSet / provider.quota.apiKeySet）
 * 各自复算会得到第二份真相：类型切换后徽标说「已配置」而下方提示说「必填」（同屏矛盾，S7 反例）。
 * 同源之后「徽标已配置 + 提示必填」结构性不可达，无需再靠调用方自觉。
 *
 * 「类型未定」（missing 含 'type'）不会走到这里：params 区是 view.type.undetermined 的 v-else，
 * 该态只剩下拉 + 说明，因此「未判定被读成已配置」在结构上不可达（不是靠本函数兜底）。
 */
function fieldBadgeLabel(missing: boolean): string {
  return missing
    ? t('settings.providerEdit.quotaRequiredBadge')
    : t('settings.providerEdit.quotaConfiguredBadge')
}

/** 凭证来源提示：来源语义（D3）+ Provider 侧凭据形态（OAuth / API Key），分档判定在 module */
const sourceHintText = computed(() => {
  const hint = view.value.credential.sourceHint
  if (hint === 'exclusive') return t('settings.providerEdit.quotaSourceExclusiveHint')
  if (hint === 'providerOauth') return t('settings.providerEdit.quotaSourceProviderOauthHint')
  return t('settings.providerEdit.quotaSourceProviderApiKeyHint')
})

/**
 * Provider 凭据不可用的两套文案（§7.4 跨区块时序，分档判定在 module）：
 * pendingSave = provider 表单草稿里已填 Key 但未保存 provider（runtime 读不到），
 * 文案必须指出「先保存 provider 配置」，否则用户会以为按钮灰是判定错误。
 */
const providerCredentialWarningText = computed(() => (
  view.value.credential.providerWarning === 'pendingSave'
    ? t('settings.providerEdit.quotaProviderCredentialPendingSave')
    : t('settings.providerEdit.quotaProviderCredentialMissing')
))

/**
 * 失败态文案：module 已把 reason 归一为分档（QuotaFailureKind）+ cookie 形态（A2-4），
 * 此处只做 i18n 映射。cookie 类按 cookieAuth 分支（§5.2 路径 3/4）：cookie 平台不存在
 * 「发起一次对话刷新」这个动作，且 no-credential 的幽灵态（provider.quota.cookieSet=true
 * 但 secrets 缺失）只能靠重新粘贴 Cookie 恢复。
 */
const failMessage = computed(() => {
  const failure = test.value.failure
  if (!failure) return ''
  const isCookie = failure.cookieAuth
  if (failure.kind === 'unauthorized') {
    return isCookie
      ? t('settings.providerEdit.quotaFetchFailUnauthorizedCookie')
      : t('settings.providerEdit.quotaFetchFailUnauthorized')
  }
  if (failure.kind === 'network') return t('settings.providerEdit.quotaFetchFailNetwork')
  if (failure.kind === 'no-subscription') {
    // S5：cookie 类 provider（如 mimo）的业务码不可区分「无订阅 vs Cookie 失效」（fetcher 层已论证
    // 不可行，commit bfe02bd25），cookie 场景的 no-subscription 可能实为 Cookie 失效 → 提示两可
    return isCookie
      ? t('settings.providerEdit.quotaFetchFailNoSubscriptionCookie')
      : t('settings.providerEdit.quotaFetchFailNoSubscription')
  }
  if (failure.kind === 'parse') return t('settings.providerEdit.quotaFetchFailParse')
  // cookie-invalid-format（2026-10-18）：粘贴内容归一化为空（无 name=value 对）——与
  // 「凭证已失效」分流，指引正确的复制路径（DevTools → Network 请求头），不误报重新登录。
  if (failure.kind === 'cookie-invalid-format') return t('settings.providerEdit.quotaFetchFailCookieInvalidFormat')
  // not-configured（D1-3，timeout-audit-hygiene-batch）：必填用户维度参数缺失——指引去配置，
  // 而非检查凭证（病根在配置缺失，凭证指引会把用户带偏）
  if (failure.kind === 'not-configured') return t('settings.providerEdit.quotaFetchFailNotConfigured')
  // no-credential（D6，§5.2 路径 4）：凭证链解析不到任何凭证；cookie 变体给「重新粘贴 Cookie」
  if (failure.kind === 'no-credential') {
    return isCookie
      ? t('settings.providerEdit.quotaFetchFailNoCredentialCookie')
      : t('settings.providerEdit.quotaFetchFailNoCredential')
  }
  return failure.message || t('settings.providerEdit.quotaTestFail')
})

/** 绝对时间戳格式化（「数据截至」标注用，locale 感知） */
function formatAbsoluteTime(ts: number): string {
  return new Date(ts).toLocaleString()
}

/** 格式化时间戳为相对时间（纯函数见 format-time-ago.ts，S-16 提取使边界可测）。 */
function formatTimeAgo(ts: number): string {
  return formatQuotaTimeAgo(ts, Date.now(), t)
}
</script>
