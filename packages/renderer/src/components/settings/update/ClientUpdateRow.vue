<template>
  <div class="flex min-h-[44px] items-center gap-4 border-t border-hairline px-[6px] py-[10px]">
    <span
      class="inline-flex h-[18px] shrink-0 items-center rounded-full bg-accent-soft px-[7px] font-mono text-[length:var(--text-2xs)] font-semibold text-accent"
      data-testid="current-version-pill"
    >v{{ appVersion }}</span>
    <span class="min-w-0 truncate text-[length:var(--text-sm)] text-[color:var(--neutral-fg-2)]">
      {{ t('updatePage.clientLabel') }} · {{ t('settings.update.channelHint') }}
    </span>
    <div class="flex min-w-0 flex-1 items-center justify-end gap-2">
      <span
        v-if="client.state === 'available'"
        class="min-w-0 truncate text-[length:var(--text-sm)] text-accent"
        data-testid="client-update-version"
      >{{ t('settings.system.newVersionAvailable', { version: client.version }) }}</span>
      <span
        v-else-if="client.state === 'downloading'"
        class="inline-flex shrink-0 items-center gap-1 text-[length:var(--text-sm)] text-neutral-mid"
        data-testid="client-update-progress"
      >
        <Loader2 class="size-3.5" />
        {{ t('settings.system.downloading', { percent: client.percent }) }}
      </span>
      <span
        v-else-if="client.state === 'installing'"
        class="inline-flex shrink-0 items-center gap-1 text-[length:var(--text-sm)] text-success"
        data-testid="client-update-restarting"
      >
        <CheckCircle2 class="size-3.5" />
        {{ t('settings.system.restarting') }}
      </span>
      <span
        v-else-if="client.state === 'error'"
        class="min-w-0 truncate text-[length:var(--text-sm)] text-danger"
        data-testid="client-update-error"
        :title="client.error"
      >{{ client.error }}</span>

      <Button
        v-if="client.state === 'idle'"
        variant="secondary"
        size="sm"
        class="h-8 shrink-0"
        data-testid="client-update-check"
        @click="onCheck"
      >
        <RefreshCw class="size-3.5" />
        {{ t('settings.system.checkUpdate') }}
      </Button>
      <Button
        v-else-if="client.state === 'checking'"
        variant="secondary"
        size="sm"
        class="h-8 shrink-0"
        disabled
        data-testid="client-update-check"
      >
        <Loader2 class="size-3.5 animate-spin" />
        {{ t('settings.system.checking') }}
      </Button>
      <Button
        v-else-if="client.state === 'available'"
        variant="default"
        size="sm"
        class="h-8 shrink-0"
        data-testid="client-update-download"
        @click="onDownload"
      >
        <Download class="size-3.5" />
        {{ t('settings.system.downloadAndInstall') }}
      </Button>
      <Button
        v-else-if="client.state === 'downloaded'"
        variant="default"
        size="sm"
        class="h-8 shrink-0"
        data-testid="client-update-install"
        @click="onInstallClick"
      >{{ t('settings.system.restartInstall') }}</Button>
      <Button
        v-else-if="client.state === 'error'"
        variant="secondary"
        size="sm"
        class="h-8 shrink-0"
        data-testid="client-update-retry"
        @click="onRetry"
      >
        <RefreshCw class="size-3.5" />
        {{ t('settings.system.retry') }}
      </Button>
    </div>
  </div>

  <Dialog :open="showConfirmDialog" @update:open="showConfirmDialog = $event">
    <DialogContent class="max-w-[360px]">
      <DialogHeader>
        <DialogTitle>{{ t('settings.system.restartInstall') }}</DialogTitle>
        <DialogDescription>
          {{ t(isIncompatible ? 'settings.system.confirmInstallIncompatible' : keepsPiAlive ? 'settings.system.confirmInstallKeptAlive' : 'settings.system.confirmInstall', { version: client.version }) }}
        </DialogDescription>
        <p
          class="text-[length:var(--text-xs)]"
          :class="isIncompatible ? 'text-warn' : 'text-neutral-mid'"
          data-testid="client-update-confirm-pi-interruption"
        >{{ t(interruptionKey) }}</p>
      </DialogHeader>
      <div class="flex justify-end gap-2 pt-4">
        <Button variant="ghost" size="sm" @click="onLater">
          {{ t(isIncompatible ? 'settings.system.postpone' : 'settings.system.installLater') }}
        </Button>
        <Button
          :variant="isIncompatible ? 'danger' : 'default'"
          size="sm"
          data-testid="client-update-confirm-install"
          @click="onConfirmInstall"
        >{{ t(isIncompatible ? 'settings.system.exitAndUpgrade' : 'settings.system.installNow') }}</Button>
      </div>
    </DialogContent>
  </Dialog>
</template>

<script setup lang="ts">
import { computed, onMounted, onScopeDispose, reactive, ref } from 'vue'
import { compare } from 'compare-versions'
import { resolveLatestReleaseCompatDecision, resolvePiInterruptionLabel } from '@taiji/shared'
import type { LatestReleaseInfo } from '@taiji/shared'
import { useI18n } from 'vue-i18n'
import { CheckCircle2, Download, Loader2, RefreshCw } from '@lucide/vue'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { useAppUpdate } from '@/composables/features/settings/useAppUpdate'
import { useUpdateInstallActions } from '@/composables/features/settings/useUpdateInstallActions'
import { getCompatibleRestartCapability } from '@/lib/ipc'
import { getPreloaded, onUpdateProgress } from '@/api/domains/settings'

const { t } = useI18n()
const { checkClientForUpdate, performClientDownload, performClientInstall } = useAppUpdate()

const appVersion = __APP_VERSION__

type ClientPhase = 'idle' | 'checking' | 'available' | 'downloading' | 'downloaded' | 'installing' | 'error'

const client = reactive({
  state: 'idle' as ClientPhase,
  version: '',
  percent: 0,
  error: '',
  release: null as LatestReleaseInfo | null,
})

const keepsPiAlive = ref(false)

onMounted(async () => {
  try {
    const capability = await getCompatibleRestartCapability()
    keepsPiAlive.value = capability.keepsPiAlive === true
  } catch {
    keepsPiAlive.value = false
  }
  const preloaded = await getPreloaded().catch(() => null)
  if (!preloaded || client.state !== 'idle') return
  let isNewer = true
  try {
    isNewer = compare(__APP_VERSION__, preloaded.release.version, '<')
  } catch {
    isNewer = true
  }
  if (!isNewer) return
  client.release = preloaded.release
  client.version = preloaded.release.version
  client.state = 'downloaded'
})

const decision = computed(() =>
  resolveLatestReleaseCompatDecision(client.release?.compat, __APP_VERSION__),
)
const isIncompatible = computed(() => decision.value !== 'compatible')
const interruptionKey = computed(() => {
  const resolved = resolvePiInterruptionLabel(decision.value, keepsPiAlive.value, client.release?.compat)
  return `settings.system.${resolved.key}`
})

function toClientError(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

async function onCheck(): Promise<void> {
  client.state = 'checking'
  client.error = ''
  try {
    const { info } = await checkClientForUpdate(true)
    if (info) {
      client.release = info
      client.version = info.version
      client.state = 'available'
    } else {
      client.state = 'idle'
    }
  } catch (e) {
    client.state = 'error'
    client.error = toClientError(e)
  }
}

async function onDownload(): Promise<void> {
  client.state = 'downloading'
  client.percent = 0
  try {
    const { downloaded } = await performClientDownload(client.version)
    client.state = downloaded ? 'downloaded' : 'idle'
  } catch (e) {
    client.state = 'error'
    client.error = toClientError(e)
  }
}

const { showConfirmDialog, onInstallClick, onConfirmInstall, onLater } =
  useUpdateInstallActions(async () => {
    try {
      const result = await performClientInstall()
      client.state = result.triggerRestart ? 'installing' : 'idle'
    } catch (e) {
      client.state = 'error'
      client.error = toClientError(e)
    }
  })

function onRetry(): void {
  if (client.version) {
    void onDownload()
    return
  }
  void onCheck()
}

let offProgress: (() => void) | null = null

onMounted(() => {
  offProgress = onUpdateProgress((p) => {
    if (p.stage === 'downloading') {
      if (client.state !== 'idle' && client.state !== 'checking' && client.state !== 'downloading') return
      if (client.state !== 'downloading') client.percent = 0
      client.state = 'downloading'
      client.percent = p.percent
      return
    }
    if (client.state !== 'downloading') return
    if (p.stage === 'replacing' || p.stage === 'restarting') {
      client.state = 'installing'
    }
  })
})

onScopeDispose(() => {
  offProgress?.()
  offProgress = null
})
</script>
