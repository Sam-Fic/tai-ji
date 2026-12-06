<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { Button } from '@/components/ui/button'
import { getPiGuidance, onPiGuidance, retryPiSetup } from '@/lib/ipc'
import type { PiGuidance } from '@taiji/shared'

const props = defineProps<{ modelValue: boolean }>()
const emit = defineEmits<{ 'update:modelValue': [value: boolean] }>()
const { t } = useI18n()
const guidance = ref<PiGuidance | null>(null)
const retrying = ref(false)
let unsubscribe: (() => void) | undefined
onMounted(() => {
  unsubscribe = onPiGuidance((value) => { guidance.value = value })
  void getPiGuidance().then((value) => { guidance.value = value })
})
onBeforeUnmount(() => unsubscribe?.())
async function retry(): Promise<void> {
  retrying.value = true
  try { guidance.value = await retryPiSetup() } finally { retrying.value = false }
}
function close(): void { emit('update:modelValue', false) }
</script>

<template>
  <div v-if="props.modelValue && guidance" data-testid="pi-setup-guidance" class="fixed inset-x-4 top-14 z-50 mx-auto max-w-xl rounded-lg border border-border bg-bg p-4 shadow-lg">
    <div class="flex items-start justify-between gap-4">
      <div>
        <p class="text-sm font-medium text-text">{{ t('piSetup.title') }}</p>
        <p class="mt-1 text-xs text-neutral-mid">{{ t('piSetup.reason', { reason: guidance.reason }) }}</p>
      </div>
      <Button variant="ghost" size="sm" data-testid="pi-setup-close" @click="close">{{ t('common.close') }}</Button>
    </div>
    <Button class="mt-3" size="sm" :disabled="retrying" data-testid="pi-setup-retry" @click="retry">
      {{ retrying ? t('piSetup.retrying') : t('piSetup.retry') }}
    </Button>
  </div>
</template>
