<script setup lang="ts">
// SettingsScreen —— 移动壳设置屏（settings 目的域；remote-use-mobile-v2 §6.17 偏好持久化 +
// §6.11 连接信息客户端派生）。
//
// 外观段：主题（深/浅）与字号（小/中/大）——读写经 PlatformPort.storage（taiji.mobile.prefs
// 单 JSON 键，app-runtime 偏好接线段），切换即时生效（根节点 data-theme / data-font-size
// 槽位，不重挂载）。
//
// 连接信息段（全客户端派生，§6.11）：主机 = location.host；网络形态 = Tailscale 网段判定
// （networkKindFromHost）；已连接时长 = 壳内记录的连接建立时刻（connectedSince）派生。
// tokenCreatedAt 无 runtime 下发信号——不显示（没有事实源的字段显示即造假，§6.11 裁决）。
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { X } from '@lucide/vue'
import { Button, SegmentedControl, type SegmentedOption } from '@taiji/ui'
import {
  applyMobilePrefs,
  connectedSince,
  loadMobilePrefs,
  networkKindFromHost,
  saveMobilePrefs,
  type MobilePrefs,
} from '../shell/app-runtime'
import { goBackFromDetail } from '../shell/route'
import { shellConnectionState, runtimeRestarting } from '../shell/connection-view'
import { createSettingsUpdate, type SettingsUpdateView } from '../features/settings-update'
import { showToast } from '../shell/toast'

const { t } = useI18n()

/** 已连接时长显示刷新周期（分钟粒度；产品功能定时——纯显示刷新，ADR-0122 保留白名单类目） */
const CONNECTED_DURATION_TICK_MS = 60_000

/** 分钟换算（时长显示粒度） */
const MS_PER_MINUTE = 60_000

// ── 偏好段 ──────────────────────────────────────────────────────────────

const prefs = ref<MobilePrefs>({ theme: 'dark', fontSize: 'medium' })

onMounted(() => {
  void loadMobilePrefs().then((loaded) => {
    prefs.value = loaded
    applyMobilePrefs(loaded)
  })
})

async function onThemeChange(theme: string): Promise<void> {
  prefs.value = await saveMobilePrefs({ theme: theme as MobilePrefs['theme'] })
  applyMobilePrefs(prefs.value)
  // §17.4 低风险成功反馈：偏好落盘 + 槽位已应用后确认（saveMobilePrefs resolve = 写成功）
  showToast(t('mobile.toast.themeApplied'))
}

async function onFontSizeChange(size: string): Promise<void> {
  prefs.value = await saveMobilePrefs({ fontSize: size as MobilePrefs['fontSize'] })
  applyMobilePrefs(prefs.value)
  showToast(t('mobile.toast.fontApplied'))
}

const THEME_OPTIONS: SegmentedOption[] = [
  { value: 'dark', label: t('mobile.settings.themeDark') },
  { value: 'light', label: t('mobile.settings.themeLight') },
]

const FONT_SIZE_OPTIONS: SegmentedOption[] = [
  { value: 'small', label: t('mobile.settings.fontSmall') },
  { value: 'medium', label: t('mobile.settings.fontMedium') },
  { value: 'large', label: t('mobile.settings.fontLarge') },
]

// ── 连接信息段（客户端派生）────────────────────────────────────────────

// 应用版本（spec §9.4.1-4 + D10：来源必须真实——vite define 构建期注入 apps/electron
// package.json version（单一版本源，桌面 renderer 同款）；无来源则省略字段——typeof 守卫
// 使 define 缺失环境（单测 happy-dom）走省略分支，不假常量）
const appVersion = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : ''
const host = location.host
const networkKind = networkKindFromHost(location.hostname)

// 已连接时长（分钟粒度）：挂载计算 + 60s 周期刷新（产品功能定时——纯显示刷新，
// ADR-0122 保留白名单类目）；卸载清理。
const connectedMinutes = ref<number | null>(null)

function recomputeConnectedMinutes(): void {
  connectedMinutes.value =
    connectedSince.value === null ? null : Math.max(0, Math.floor((Date.now() - connectedSince.value) / MS_PER_MINUTE))
}

let displayTimer: ReturnType<typeof setInterval> | null = null

onMounted(() => {
  recomputeConnectedMinutes()
  displayTimer = setInterval(recomputeConnectedMinutes, CONNECTED_DURATION_TICK_MS)
})

onUnmounted(() => {
  if (displayTimer !== null) clearInterval(displayTimer)
})

const connectedText = computed(() =>
  connectedMinutes.value === null ? '—' : t('mobile.settings.connectedFor', { minutes: connectedMinutes.value }),
)

// ── 升级段（统一升级域：core api WS 域零 IPC——升级语义 = 升级所连服务端，
//    服务端重启窗口由壳级断线条 restarting 文案与升级触发改位退避重连协同承接）──

const update = createSettingsUpdate()
void update.refreshStatus()

const UPDATE_STATUS_KEYS: Record<SettingsUpdateView, string> = {
  unsupported: 'mobile.settings.update.unsupported',
  idle: 'mobile.settings.update.upToDate',
  checking: 'mobile.settings.update.checking',
  available: 'mobile.settings.update.available',
  preloaded: 'mobile.settings.update.downloaded',
  downloading: 'mobile.settings.update.downloading',
  downloaded: 'mobile.settings.update.downloaded',
  replacing: 'mobile.settings.update.installing',
  restarting: 'mobile.settings.update.installing',
  error: 'mobile.settings.update.errorHint',
}

const updateStatusText = computed(() => t(UPDATE_STATUS_KEYS[update.view.value]))
const updateShowCheck = computed(() => update.view.value === 'idle' || update.view.value === 'error')
const updateShowDownload = computed(() => update.view.value === 'available')
const updateShowInstall = computed(() => update.view.value === 'preloaded' || update.view.value === 'downloaded')
const updateShowProgress = computed(() => update.view.value === 'downloading')
const updateVersionText = computed(() => {
  const latest = update.latestVersion.value
  return latest === null
    ? update.currentVersion.value
    : `${update.currentVersion.value} → ${latest}`
})
const updateOffline = computed(
  () => shellConnectionState.value !== 'connected' && runtimeRestarting.value,
)
</script>

<template>
  <!-- 顶部不再扣除 safe-area-top（P3-6 双扣修复）：壳根 App.vue 已统一 pt-[var(--safe-area-top)]，
       本屏内容区只留页边距 -->
  <main
    class="flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto p-[var(--m-gutter)]"
    data-testid="settings-screen"
  >
    <!-- 页头右上关闭出口（spec §10.2：退出设置回会话列表，popstate 单点——系统返回/侧滑同语义） -->
    <div class="flex shrink-0 items-center justify-end">
      <Button
        variant="ghost"
        size="icon-44"
        data-testid="settings-close"
        :aria-label="t('mobile.settings.close')"
        :title="t('mobile.settings.close')"
        @click="goBackFromDetail()"
      >
        <X class="size-5" />
      </Button>
    </div>
    <!-- 外观段 -->
    <section class="flex flex-col gap-3" data-testid="settings-appearance">
      <h2 class="text-[length:var(--m-text-title)] font-semibold text-neutral-fg">
        {{ t('mobile.settings.appearance') }}
      </h2>
      <div class="flex items-center justify-between gap-4">
        <span class="text-[length:var(--m-text-body)] text-neutral-fg">{{ t('mobile.settings.theme') }}</span>
        <SegmentedControl
          :model-value="prefs.theme"
          :options="THEME_OPTIONS"
          :label="t('mobile.settings.theme')"
          data-testid="settings-theme"
          @update:model-value="onThemeChange"
        />
      </div>
      <div class="flex items-center justify-between gap-4">
        <span class="text-[length:var(--m-text-body)] text-neutral-fg">{{ t('mobile.settings.fontSize') }}</span>
        <SegmentedControl
          :model-value="prefs.fontSize"
          :options="FONT_SIZE_OPTIONS"
          :label="t('mobile.settings.fontSize')"
          data-testid="settings-font-size"
          @update:model-value="onFontSizeChange"
        />
      </div>
    </section>

    <!-- 连接信息段（客户端派生；无 tokenCreatedAt——无事实源不显示） -->
    <section class="flex flex-col gap-3" data-testid="settings-connection">
      <h2 class="text-[length:var(--m-text-title)] font-semibold text-neutral-fg">
        {{ t('mobile.settings.connection') }}
      </h2>
      <div class="flex items-center justify-between gap-4">
        <span class="text-[length:var(--m-text-body)] text-neutral-fg">{{ t('mobile.settings.host') }}</span>
        <span class="text-[length:var(--m-text-sub)] text-neutral-mid" data-testid="settings-host">{{ host }}</span>
      </div>
      <div class="flex items-center justify-between gap-4">
        <span class="text-[length:var(--m-text-body)] text-neutral-fg">{{ t('mobile.settings.network') }}</span>
        <span class="text-[length:var(--m-text-sub)] text-neutral-mid" data-testid="settings-network">
          {{ networkKind === 'tailscale' ? t('mobile.settings.networkTailscale') : t('mobile.settings.networkLan') }}
        </span>
      </div>
      <div class="flex items-center justify-between gap-4">
        <span class="text-[length:var(--m-text-body)] text-neutral-fg">{{ t('mobile.settings.connectedDuration') }}</span>
        <span class="text-[length:var(--m-text-sub)] text-neutral-mid" data-testid="settings-connected-duration">
          {{ connectedText }}
        </span>
      </div>
    </section>

    <!-- 升级段（统一升级域：升级所连服务端；不支持态显式不可用不留假入口） -->
    <section
      v-if="update.view.value !== 'unsupported'"
      class="flex flex-col gap-3"
      data-testid="settings-update"
    >
      <h2 class="text-[length:var(--m-text-title)] font-semibold text-neutral-fg">
        {{ t('mobile.settings.update.title') }}
      </h2>
      <div class="flex items-center justify-between gap-4">
        <span class="text-[length:var(--m-text-body)] text-neutral-fg">{{ t('mobile.settings.update.currentVersion') }}</span>
        <span class="text-[length:var(--m-text-sub)] text-neutral-mid" data-testid="settings-update-version">{{ updateVersionText }}</span>
      </div>
      <p class="text-[length:var(--m-text-sub)] leading-relaxed text-neutral-mid" data-testid="settings-update-status">
        {{ updateStatusText }}
      </p>
      <div
        v-if="updateShowProgress"
        class="h-1.5 w-full overflow-hidden rounded-full bg-surface-2"
        role="progressbar"
        :aria-valuenow="Math.round(update.percent.value)"
        aria-valuemin="0"
        aria-valuemax="100"
        data-testid="settings-update-progress"
      >
        <div class="h-full bg-accent transition-[width]" :style="{ width: `${Math.min(100, Math.max(0, update.percent.value))}%` }" />
      </div>
      <p
        v-if="updateOffline"
        class="text-[length:var(--m-text-sub)] text-neutral-mid"
        data-testid="settings-update-offline"
        role="status"
      >
        {{ t('mobile.settings.update.connectionLost') }}
      </p>
      <p
        v-if="update.view.value === 'error' && update.errorMessage.value !== ''"
        class="break-words text-[length:var(--m-text-sub)] text-neutral-mid"
        data-testid="settings-update-error"
      >
        {{ update.errorMessage.value }}
      </p>
      <div v-if="update.pendingConfirm.value !== null" class="flex flex-col gap-3" data-testid="settings-update-confirm">
        <p class="text-[length:var(--m-text-body)] text-neutral-fg">
          {{
            update.pendingConfirm.value === 'download'
              ? t('mobile.settings.update.downloadConfirm')
              : t('mobile.settings.update.installConfirm')
          }}
        </p>
        <div class="flex gap-3">
          <Button
            variant="default"
            size="sm"
            class="flex-1"
            :disabled="update.busy.value"
            data-testid="settings-update-confirm-accept"
            @click="update.pendingConfirm.value === 'download' ? update.download() : update.install()"
          >
            {{
              update.pendingConfirm.value === 'download'
                ? t('mobile.settings.update.download')
                : t('mobile.settings.update.install')
            }}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            class="flex-1"
            data-testid="settings-update-confirm-cancel"
            @click="update.cancelConfirm()"
          >
            {{ t('common.cancel') }}
          </Button>
        </div>
      </div>
      <div v-else class="flex gap-3">
        <Button
          v-if="updateShowCheck"
          variant="secondary"
          size="sm"
          :disabled="update.busy.value"
          data-testid="settings-update-check"
          @click="update.check()"
        >
          {{ update.view.value === 'error' ? t('mobile.settings.update.retryCheck') : t('mobile.settings.update.check') }}
        </Button>
        <Button
          v-if="updateShowDownload"
          variant="default"
          size="sm"
          :disabled="update.busy.value"
          data-testid="settings-update-download"
          @click="update.requestConfirm('download')"
        >
          {{ t('mobile.settings.update.download') }}
        </Button>
        <Button
          v-if="updateShowInstall"
          variant="default"
          size="sm"
          :disabled="update.busy.value"
          data-testid="settings-update-install"
          @click="update.requestConfirm('install')"
        >
          {{ t('mobile.settings.update.install') }}
        </Button>
      </div>
    </section>

    <!-- 升级不支持态（服务端无 update 域：显式不可用，无任何动作按钮） -->
    <section v-else class="flex flex-col gap-2" data-testid="settings-update-unsupported">
      <h2 class="text-[length:var(--m-text-title)] font-semibold text-neutral-fg">
        {{ t('mobile.settings.update.title') }}
      </h2>
      <p class="text-[length:var(--m-text-sub)] leading-relaxed text-neutral-mid" data-testid="settings-update-unsupported-text">
        {{ t('mobile.settings.update.unsupported') }}
      </p>
    </section>

    <!-- 能力边界段（r2-s3 G5，spec §9.4.1-3：说明保留桌面端的能力，不提供跳转假入口） -->
    <section class="flex flex-col gap-2" data-testid="settings-capability">
      <h2 class="text-[length:var(--m-text-title)] font-semibold text-neutral-fg">
        {{ t('mobile.settings.capability') }}
      </h2>
      <p class="text-[length:var(--m-text-sub)] leading-relaxed text-neutral-mid" data-testid="settings-capability-text">
        {{ t('mobile.settings.capabilityText') }}
      </p>
    </section>

    <!-- 关于段（r2-s3 G5，spec §9.4.1-4：版本来源真实（vite define __APP_VERSION__，桌面
         UpdateButton 同款）；无来源则省略字段——构建 define 恒在，来源恒真实） -->
    <section class="flex flex-col gap-2" data-testid="settings-about">
      <h2 class="text-[length:var(--m-text-title)] font-semibold text-neutral-fg">
        {{ t('mobile.settings.about') }}
      </h2>
      <div v-if="appVersion !== ''" class="flex items-center justify-between gap-4">
        <span class="text-[length:var(--m-text-body)] text-neutral-fg">{{ t('mobile.settings.appVersion') }}</span>
        <span class="text-[length:var(--m-text-sub)] text-neutral-mid" data-testid="settings-app-version">{{ appVersion }}</span>
      </div>
    </section>
  </main>
</template>
