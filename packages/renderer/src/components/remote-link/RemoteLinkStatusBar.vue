<!--
  侧栏连接状态条（desktop-remote-connect 设计 §5 已连接屏）：Brand 下方，仅已连接态渲染
  （phase = connected / reconnecting——重连是连接态的临时降级，状态条换警示点持续显形）。
  形态 = 原型 .connbar（状态点 + 主机名 + 延迟 + chevron）；点击出主机面板 Popover：
  hostInfo 详情（地址/系统/版本/协议）+ 管理远程主机（开设置页 remote-hosts 分区）+
  断开连接（确认弹窗：断开后远程会话从侧栏移除，主机存档保留）。
-->
<template>
  <Popover v-model:open="popoverOpen">
    <PopoverTrigger as-child>
      <Button
        variant="ghost"
        class="mx-[10px] mb-[4px] flex h-auto w-[calc(100%_-_20px)] justify-start gap-[8px] rounded-md border border-border bg-surface-2 px-[10px] py-[6px] text-left transition-colors hover:bg-surface-hover hover:border-border-strong"
        data-testid="remote-link-status-bar"
        :aria-label="t('settings.remoteLink.statusBar.openPanel')"
      >
        <span
          class="size-[7px] flex-none rounded-full"
          :class="reconnecting ? 'bg-warn' : 'bg-success'"
          data-testid="remote-link-status-dot"
        />
        <span class="min-w-0 flex-1 truncate text-[length:var(--text-sm)] [font-weight:var(--fw-mid)] text-neutral-fg">{{ hostname }}</span>
        <span v-if="reconnecting" class="flex-none font-mono text-[length:var(--text-2xs)] text-warn" data-testid="remote-link-status-reconnecting">
          {{ t('settings.remoteLink.statusBar.reconnecting', { attempt: status.reconnectAttempt ?? 0 }) }}
        </span>
        <span v-else-if="status.rttMs !== undefined" class="flex-none font-mono text-[length:var(--text-2xs)] text-neutral-dim" data-testid="remote-link-status-rtt">
          {{ status.rttMs }}ms
        </span>
        <ChevronDown class="size-[12px] flex-none text-neutral-dim" />
      </Button>
    </PopoverTrigger>
    <PopoverContent
      side="bottom"
      align="start"
      :side-offset="8"
      class="z-[var(--z-hovercard)] w-[264px] rounded-lg border-border p-[12px] shadow-3"
      data-testid="remote-link-host-panel"
    >
      <div class="flex items-center gap-[8px]">
        <Monitor class="size-[16px] flex-none text-neutral-mid" />
        <span class="min-w-0 flex-1 truncate text-[length:var(--text-sm)] [font-weight:var(--fw-mid)] text-neutral-fg">{{ hostname }}</span>
      </div>
      <div class="mt-[2px] flex items-center gap-[5px] text-[length:var(--text-2xs)]" :class="reconnecting ? 'text-warn' : 'text-success'">
        <span class="size-[6px] flex-none rounded-full" :class="reconnecting ? 'bg-warn' : 'bg-success'" />
        <span>{{ reconnecting ? t('settings.remoteLink.statusBar.reconnecting', { attempt: status.reconnectAttempt ?? 0 }) : t('settings.remoteLink.statusBar.connected') }}</span>
      </div>
      <div class="mt-[8px] font-mono text-[length:var(--text-2xs)] leading-[1.7] text-neutral-dim" data-testid="remote-link-host-meta">
        <div class="break-all">{{ targetAddr }}</div>
        <div>{{ hostOsLine }}</div>
        <div>{{ t('settings.remoteLink.statusBar.protocolLine', { version: status.hostInfo?.protocolVersion ?? '—' }) }}</div>
        <div v-if="uptimeLine !== null" data-testid="remote-link-status-uptime">{{ uptimeLine }}</div>
        <div v-if="connectedForLine !== null" data-testid="remote-link-status-connected-for">{{ connectedForLine }}</div>
      </div>
      <div class="mt-[10px] flex flex-col gap-[6px]">
        <Button
          variant="secondary"
          class="h-[30px] w-full justify-center px-[12px] text-[length:var(--text-sm)]"
          data-testid="remote-link-manage"
          @click="onManage"
        >
          {{ t('settings.remoteLink.statusBar.manage') }}
        </Button>
        <Button
          variant="destructive"
          class="h-[30px] w-full justify-center gap-[6px] px-[12px] text-[length:var(--text-sm)]"
          data-testid="remote-link-disconnect"
          @click="confirmOpen = true"
        >
          <Power class="size-[14px]" />
          {{ t('settings.remoteLink.statusBar.disconnect') }}
        </Button>
      </div>
    </PopoverContent>
  </Popover>

  <!-- 断开确认（原型 b-confirm 文案）：远程会话从侧栏移除，存档保留可重连 -->
  <ConfirmDialog
    v-model:open="confirmOpen"
    :title="t('settings.remoteLink.statusBar.disconnectTitle', { name: hostname })"
    :description="t('settings.remoteLink.statusBar.disconnectDesc')"
    :confirm-text="t('settings.remoteLink.statusBar.disconnectConfirm')"
    :loading="disconnecting"
    @confirm="onDisconnectConfirm"
  />
</template>

<script setup lang="ts">
import { computed, inject, onMounted, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { ChevronDown, Monitor, Power } from '@lucide/vue'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { ConfirmDialog } from '@/components/ui/dialog'
import { useRemoteLink } from '@/composables/useRemoteLink'
import { useToast } from '@/composables/useToast'
import { formatClockDuration, MS_PER_SECOND } from '@/lib/duration-format'
import { toErrorMessage } from '@taiji/core'

const { t } = useI18n()
const { error: toastError } = useToast()
const { status, disconnect, hostInfoReceivedAt, ensureSubscribed } = useRemoteLink()

// 订阅装配（幂等）：状态条是连接态的显形面，挂载即确保 rl:* 订阅在线
onMounted(() => { ensureSubscribed() })

const popoverOpen = ref(false)
const confirmOpen = ref(false)
const disconnecting = ref(false)

/** 重连等待态（warn 点 + 第 N 次重试；rtt 隐藏） */
const reconnecting = computed(() => status.value.phase === 'reconnecting')

/** 主文案：hostInfo.hostname（auth 握手学得），握手前回落 target host */
const hostname = computed(() =>
  status.value.hostInfo?.hostname ?? status.value.target?.host ?? t('settings.remoteLink.statusBar.unknownHost'),
)

const targetAddr = computed(() => {
  const target = status.value.target
  return target !== undefined ? `${target.host}:${target.port}` : '—'
})

const hostOsLine = computed(() => {
  const info = status.value.hostInfo
  if (info === undefined) return '—'
  return `${info.platform} ${info.osVersion} · taiji ${info.appVersion}`
})

// ── 双时长行：服务端 uptime 冻结在握手时刻（main 缓存 hostInfo 随推送重复下发），
//    以 hostInfo 到达时刻为基准本端推算（uptime + 到达后流逝秒）；本次连接 = 客户端
//    本地计时。connectedElapsedSec 由秒表逐秒驱动，uptime 行读它跟随刷新。──
const connectedStartedAt = ref<number | null>(null)
const connectedElapsedSec = ref(0)
let elapsedTimer: ReturnType<typeof setInterval> | null = null

const uptimeLine = computed(() => {
  const info = status.value.hostInfo
  if (info === undefined || hostInfoReceivedAt.value === null) return null
  void connectedElapsedSec.value
  const seconds = info.uptime + Math.floor((Date.now() - hostInfoReceivedAt.value) / MS_PER_SECOND)
  return t('settings.remoteLink.statusBar.uptimeLine', { duration: formatClockDuration(seconds * MS_PER_SECOND, { padHours: false }) })
})

const connectedForLine = computed(() => {
  if (connectedStartedAt.value === null) return null
  return t('settings.remoteLink.statusBar.connectedForLine', { duration: formatClockDuration(connectedElapsedSec.value * MS_PER_SECOND, { padHours: false }) })
})

watch(() => status.value.phase, (phase) => {
  if (phase === 'connected') {
    connectedStartedAt.value = Date.now()
    connectedElapsedSec.value = 0
    if (elapsedTimer === null) {
      elapsedTimer = setInterval(() => {
        connectedElapsedSec.value = Math.floor((Date.now() - (connectedStartedAt.value ?? Date.now())) / MS_PER_SECOND)
      }, MS_PER_SECOND)
    }
    return
  }
  connectedStartedAt.value = null
  connectedElapsedSec.value = 0
  if (elapsedTimer !== null) {
    clearInterval(elapsedTimer)
    elapsedTimer = null
  }
}, { immediate: true })

onUnmounted(() => {
  if (elapsedTimer !== null) clearInterval(elapsedTimer)
})

function onManage(): void {
  popoverOpen.value = false
  openSettings('remote-access')
}

/** 打开设置弹层指定分区（AppShell provide；测试等未 provide 环境回落 no-op） */
const openSettings = inject<(section?: string) => void>('openSettings', () => {})

async function onDisconnectConfirm(): Promise<void> {
  disconnecting.value = true
  try {
    await disconnect()
    confirmOpen.value = false
    popoverOpen.value = false
  } catch (e) {
    toastError(toErrorMessage(e))
  } finally {
    disconnecting.value = false
  }
}
</script>
