<!--
  远程连接 · 卡 1「允许其他设备连接本机」（desktop-remote-connect M2 §2.1/§2.2）：
  开关在卡头、即时生效免重启（runtime.remoteAccess 换绑帧）；关态只有标题一行。
  开态卡体 = E5 显形条（dist 缺失）+ 连接入口（地址下拉 / 链接 + 二维码 + 复制，
  ConnectionEntrySection 纯展示）+ 轮换令牌。数据流单向：本组件持 info 单一状态。
-->
<template>
  <GroupCard data-testid="server-card">
    <template #head>
      <div class="gc-head-text">
        <h3 class="gc-title">{{ t('settings.remoteConnection.serverTitle') }}</h3>
      </div>
    </template>
    <template #actions>
      <Button
        v-if="info.enabled"
        variant="secondary"
        class="mr-[8px] h-[30px] px-[12px] text-[length:var(--text-sm)] [&_svg]:size-[14px]"
        :disabled="rotating"
        data-testid="remote-access-rotate"
        @click="onRotate"
      >
        <Loader2 v-if="rotating" class="animate-spin" />
        <RefreshCw v-else />
        {{ t('settings.remoteConnection.rotate') }}
      </Button>
      <Switch
        data-testid="remote-access-switch"
        :model-value="info.enabled"
        :disabled="toggling"
        @update:model-value="onToggle"
      />
    </template>
    <!-- 关态只有标题一行（§2.2）：卡体仅在开态渲染 -->
    <div v-if="info.enabled" class="px-[10px] pt-[4px] pb-[8px]" data-testid="remote-access-entry">
      <!-- 移动壳 dist 缺失显形（E5）：enabled 但产物缺失时 runtime 静态范围已禁用，手机端 404 -->
      <div
        v-if="!info.mobileDistReady"
        role="alert"
        class="mb-[8px] flex items-start gap-2 rounded-sm bg-warn-soft px-3 py-2"
        data-testid="remote-access-dist-missing"
      >
        <AlertTriangle class="mt-0.5 size-[14px] shrink-0 text-warn" />
        <p class="text-[length:var(--text-sm)] leading-[1.55] text-warn">{{ distMissingText }}</p>
      </div>
      <ConnectionEntrySection :info="info" />
    </div>
  </GroupCard>
</template>

<script setup lang="ts">
import { onMounted, ref, computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { AlertTriangle, Loader2, RefreshCw } from '@lucide/vue'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { GroupCard } from '@taiji/ui/features/settings'
import ConnectionEntrySection from './ConnectionEntrySection.vue'
import { useToast } from '@/composables/useToast'
import {
  getRemoteAccessInfo,
  rotateRemoteAccessToken,
  setRemoteAccessEnabled,
} from '@/lib/ipc'
import type { RemoteAccessInfo } from '@taiji/shared'
import { toErrorMessage } from '@taiji/core'

const { t } = useI18n()
const { info: toastInfo, error: toastError } = useToast()

/** 远程访问配置 + LAN 候选（单一状态；onMounted 拉取，开关/轮换后由 IPC 返回值刷新） */
const info = ref<RemoteAccessInfo>({ enabled: false, token: '', createdAt: '', urls: [], mobileDistReady: false })

/**
 * 移动壳 dist 缺失提示文案（E5 显形）：dev 指向本地恢复命令，prod 指向重装——
 * 两类受众的可执行恢复动作不同，文案 dev/prod 分流。
 */
const distMissingText = computed(() =>
  t(import.meta.env.DEV ? 'settings.remoteConnection.distMissingDev' : 'settings.remoteConnection.distMissingProd'),
)

onMounted(async () => {
  try {
    info.value = await getRemoteAccessInfo()
  } catch (e) {
    // 降级空态（关态 + 无候选）：加载失败不打断面板，开关仍可操作。
    // 必须 toast 显形（红线③：降级不显形）——读取失败渲染成「确认关态」会误导安全判断
    // （实际远程访问可能开着且手机端正持有效链接）。
    console.error('[remote-connection] getRemoteAccessInfo failed:', e)
    toastError(toErrorMessage(e))
  }
})

// ── 开关（即时生效免重启，M2：无确认弹窗；失败时 main 回写关态，本处 catch 显形）──
const toggling = ref(false)

async function onToggle(next: unknown): Promise<void> {
  const enabled = next === true
  if (enabled === info.value.enabled) return
  toggling.value = true
  try {
    // 返回值 = 换绑后的最新连接信息（ack 成败由 main 裁决；失败 reject，info 不更新回弹）
    info.value = await setRemoteAccessEnabled(enabled)
  } catch (e) {
    toastError(toErrorMessage(e))
  } finally {
    toggling.value = false
  }
}

// ── 轮换 token（main 重写文件即生效不重启；旧链接即刻失效）──
const rotating = ref(false)

async function onRotate(): Promise<void> {
  rotating.value = true
  try {
    info.value = await rotateRemoteAccessToken()
    toastInfo(t('settings.remoteConnection.rotated'))
  } catch (e) {
    toastError(toErrorMessage(e))
  } finally {
    rotating.value = false
  }
}
</script>
