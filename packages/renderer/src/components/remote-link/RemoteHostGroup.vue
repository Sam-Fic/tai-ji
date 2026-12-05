<!--
  侧栏「远程主机」分组（desktop-remote-connect 设计 §5，M1 最小面）：会话列表尾部。
  未连接 = 空态 CTA「连接远程主机…」（原型 .empty-cta：虚线框 + 加号，点击开连接对话框）；
  已连接 = 分组头（主机名 + 「远程」info 蓝徽标 + 在线点，原型 .grphead/.badge-remote 形态）。
  M1 不含远程会话列表的深度合并（与本地项目分组的合流为 deferred；单主机分组头先行占位）。
-->
<template>
  <div
    class="mt-[16px] border-t border-hairline pt-[10px]"
    data-testid="remote-host-group"
  >
    <!-- 已连接：分组头（主机名 + 远程徽标 + 在线点） -->
    <div
      v-if="isConnected"
      class="flex min-h-[28px] items-center gap-[6px] rounded-sm px-[6px]"
      data-testid="remote-host-group-connected"
    >
      <Monitor class="size-[13px] flex-none text-neutral-mid" />
      <span class="min-w-0 flex-1 truncate text-[length:var(--text-sm)] [font-weight:var(--fw-mid)] text-neutral-fg-2">{{ hostname }}</span>
      <span class="flex-none rounded-[4px] bg-info-soft px-[5px] py-px text-[length:var(--text-3xs)] [font-weight:var(--fw-mid)] tracking-[0.02em] text-info">{{ t('settings.remoteLink.group.badge') }}</span>
      <span class="ml-[4px] size-[7px] flex-none rounded-full" :class="reconnecting ? 'bg-warn' : 'bg-success'" />
    </div>
    <!-- 未连接：空态 CTA（虚线框 + 加号） -->
    <Button
      v-else
      variant="ghost"
      class="ml-[9px] mt-[4px] flex h-auto w-[calc(100%_-_18px)] justify-start gap-[8px] rounded-md border border-dashed border-border-strong px-[9px] py-[8px] text-left text-[length:var(--text-sm)] text-neutral-mid transition-colors hover:bg-[var(--sel-bg)] hover:border-[color:var(--sel-edge)] hover:text-neutral-fg"
      data-testid="remote-host-connect-cta"
      @click="openConnectDialog()"
    >
      <Plus class="size-[14px] flex-none" />
      {{ t('settings.remoteLink.group.emptyCta') }}
    </Button>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted } from 'vue'
import { useI18n } from 'vue-i18n'
import { Monitor, Plus } from '@lucide/vue'
import { Button } from '@/components/ui/button'
import { useRemoteLink } from '@/composables/useRemoteLink'

const { t } = useI18n()
const { status, isConnected, ensureSubscribed, openConnectDialog } = useRemoteLink()

// 订阅装配（幂等）：分组空态/连接态切换依赖 rl:* 推送
onMounted(() => { ensureSubscribed() })

const reconnecting = computed(() => status.value.phase === 'reconnecting')
const hostname = computed(() =>
  status.value.hostInfo?.hostname ?? status.value.target?.host ?? t('settings.remoteLink.statusBar.unknownHost'),
)
</script>
