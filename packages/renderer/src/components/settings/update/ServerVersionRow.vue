<template>
  <div class="flex min-h-[44px] items-center gap-4 border-t border-hairline px-[6px] py-[10px]">
    <span
      class="inline-flex h-[18px] shrink-0 items-center rounded-full bg-accent-soft px-[7px] font-mono text-[length:var(--text-2xs)] font-semibold text-accent"
      data-testid="server-version-pill"
    >{{ serverVersion !== null ? `v${serverVersion}` : t('updatePage.serverVersionUnavailable') }}</span>
    <span class="min-w-0 truncate text-[length:var(--text-sm)] text-[color:var(--neutral-fg-2)]">
      {{ t('updatePage.serverLabel') }}
    </span>
  </div>
</template>

<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { getStatus } from '@taiji/core/transport/api/domains/update'

const { t } = useI18n()

const serverVersion = ref<string | null>(null)

onMounted(async () => {
  try {
    serverVersion.value = (await getStatus()).currentVersion
  } catch {
    serverVersion.value = null
  }
})
</script>
