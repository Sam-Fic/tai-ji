<template>
  <div class="flex shrink-0 flex-col items-end gap-1">
    <div class="flex items-center gap-2">
      <!-- 启用开关：Switch 原语。乐观更新——点击立即改 store（开关即时滑动），API 失败回滚。
           三层权限矩阵：仅 infrastructure builtin（layer='builtin' && tier='infrastructure'）隐藏开关；
           feature builtin 可禁（开关可见可操作）；user 层同理。 -->
      <Switch
        v-if="!(ext.layer === 'builtin' && ext.tier === 'infrastructure')"
        :model-value="ext.enabled"
        class="shrink-0"
        :disabled="toggling.has(ext.name)"
        :aria-label="ext.enabled ? t('settings.extension.disableExt') : t('settings.extension.enableExt')"
        @update:model-value="onToggle(ext, $event)"
      />
      <!-- toggle 中：短暂 loading 反馈（开关乐观已滑动，spinner 表示正在持久化 + 重扫刷新列表） -->
      <Loader2 v-if="toggling.has(ext.name)" class="size-[12px] shrink-0 animate-spin text-neutral-mid" />
      <!-- 升级按钮（仅 user 层 + user-installed 来源扩展显示；builtin 由 runtime 自动升级）。
           [w3b] demo .btn.icon：28px 方钮 / r-md / neutral-mid / hover surface-hover+fg / icon 14px -->
      <Button
        v-if="ext.layer !== 'builtin' && ext.source === 'user-installed'"
        variant="ghost"
        class="h-[28px] w-[28px] shrink-0 rounded-md p-0 text-neutral-mid hover:bg-surface-hover hover:text-neutral-fg [&_svg]:size-[14px]"
        :title="t('settings.extension.upgradeTitle')"
        :disabled="upgrading.has(ext.name)"
        @click="onUpgrade(ext.name)"
      >
        <Loader2 v-if="upgrading.has(ext.name)" class="animate-spin" />
        <ArrowUpCircle v-else />
      </Button>
      <!-- 卸载按钮（仅 user 层可卸；builtin 不可卸载，discovery 来源不经此入口）；demo danger-hover:hover = danger -->
      <Button
        v-if="ext.layer !== 'builtin' && ext.source !== 'discovery'"
        variant="ghost"
        class="h-[28px] w-[28px] shrink-0 rounded-md p-0 text-neutral-mid hover:bg-surface-hover hover:text-danger [&_svg]:size-[14px]"
        :title="t('settings.extension.uninstallTitle')"
        @click="confirmTarget = ext.name"
      >
        <Trash2 />
      </Button>
    </div>
    <!-- 子开关行（W0 完整子开关机制）：声明了 features 的 builtin 包逐项渲染（label + Switch）。
         infrastructure 包整包开关隐藏时子开关仍可见可关；生效时机 = 下次 spawn（列表顶 restartHint 已提示）。 -->
    <div
      v-if="ext.features?.length"
      data-testid="extension-features"
      class="flex flex-col items-end gap-1"
    >
      <div
        v-for="f in ext.features"
        :key="f.id"
        class="flex items-center gap-2"
        :data-testid="`extension-feature-${ext.name}-${f.id}`"
      >
        <span class="text-[length:var(--text-xs)] text-neutral-mid">{{ featureLabel(ext.name, f) }}</span>
        <Switch
          :model-value="f.enabled"
          class="shrink-0"
          :disabled="toggling.has(featureKey(ext.name, f.id))"
          :aria-label="featureLabel(ext.name, f)"
          @update:model-value="onToggleFeature(ext, f.id, $event)"
        />
      </div>
    </div>
    <!-- 操作失败就近反馈（非静默吞，AGENTS.md 规则 #3） -->
    <div v-if="error" class="flex max-w-[220px] items-center gap-1 text-[length:var(--text-2xs)] text-danger">
      <AlertCircle class="size-[12px] shrink-0" />
      <span class="truncate">{{ error }}</span>
    </div>

    <!-- 卸载确认弹窗（ConfirmDialog 原语：标题+描述+取消/危险确认，loading 态显 spinner） -->
    <ConfirmDialog
      v-model:open="uninstallDialogOpen"
      variant="danger"
      :title="t('settings.extension.uninstallConfirmTitle', { name: confirmTarget })"
      :description="t('settings.extension.uninstallConfirmDesc')"
      :confirm-text="t('settings.extension.uninstallConfirmBtn')"
      :cancel-text="t('settings.extension.cancel')"
      :loading="uninstalling"
      @confirm="onConfirmUninstall"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { Trash2, Loader2, AlertCircle, ArrowUpCircle } from '@lucide/vue'
import { ConfirmDialog } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { getSettingsTransport } from '@taiji/core'
import type { ExtensionItem } from '@taiji/core'
import type { ExtensionFeatureInfo } from '@taiji/shared'
import { extensionFeatureLabelKey } from '@taiji/shared'
import { getSettingsStore } from '@taiji/core'
import { useOptimisticExtensionFlagToggle } from './extension-flag-toggle'
import { useToast } from '@/composables/useToast'

defineProps<{ ext: ExtensionItem }>()

const settingsStore = getSettingsStore()
const { info: toastInfo } = useToast()
const { t, te } = useI18n()

/** 子开关展示文案：locale 键命中用翻译值，缺键回落 manifest label 原文（键构造单源 = extensionFeatureLabelKey） */
function featureLabel(pkg: string, f: ExtensionFeatureInfo): string {
  const key = extensionFeatureLabelKey(pkg, f.id)
  return te(key) ? t(key) : f.label
}

// 启用开关的乐观切换（toggling 防双击 / error 就近错误范围；编排与 ExtensionDetail 的
// autoUpgrade 开关共用 extension-flag-toggle）
const { toggling, error, toggleFlag } = useOptimisticExtensionFlagToggle()
/** 升级中（按扩展名 key） */
const upgrading = ref<Set<string>>(new Set())
/** 卸载中 */
const uninstalling = ref(false)
/** 卸载确认目标（非空即打开弹窗） */
const confirmTarget = ref('')

/** 卸载弹窗开关：派生自 confirmTarget（有目标即开），关闭时清空目标 */
const uninstallDialogOpen = computed({
  get: () => confirmTarget.value !== '',
  set: (open: boolean) => {
    if (!open) confirmTarget.value = ''
  },
})

/** 启用开关 → 乐观更新 store（开关即时滑动）+ extension.toggle 持久化。 */
async function onToggle(ext: ExtensionItem, enabled: boolean) {
  await toggleFlag(ext.name, enabled, {
    setFlag: (v) => settingsStore.setExtensionEnabled(ext.name, v),
    persist: () => getSettingsTransport().toggleExtension(ext.name, enabled),
    // RPC reply 命中 pending 被 routeInbound 吞掉、不触发 onExtensions 全局订阅，
    // 故手动用 reply 的权威扫描结果刷新列表（替代不可靠的广播）。乐观值与权威值一致时幂等。
    onSuccess: (reply) => { settingsStore.extensions.value = reply.extensions },
    formatError: (e) => (e instanceof Error ? e.message : String(e)),
  })
}

/** 子开关防双击 key：同一扩展的多个子开关互不阻塞 */
function featureKey(name: string, featureId: string): string {
  return `${name}#${featureId}`
}

/** 子开关 → 乐观更新 store（features[].enabled 即时滑动）+ extension.toggleFeature 持久化。
 *  失败回滚乐观值并就近错误；成功以 reply 的权威扩展列表刷新 store（同启用开关编排）。 */
async function onToggleFeature(ext: ExtensionItem, featureId: string, enabled: boolean) {
  await toggleFlag(featureKey(ext.name, featureId), enabled, {
    setFlag: (v) => settingsStore.setExtensionFeatureEnabled(ext.name, featureId, v),
    persist: () => getSettingsTransport().toggleExtensionFeature(ext.name, featureId, enabled),
    onSuccess: (reply) => { settingsStore.extensions.value = reply.extensions },
    formatError: (e) => t('settings.extension.featureToggleFailed', {
      msg: e instanceof Error ? e.message : String(e),
    }),
  })
}

/** 卸载确认 → extension.uninstall（runtime 推 config.extensions 刷新列表） */
async function onConfirmUninstall() {
  if (!confirmTarget.value || uninstalling.value) return
  error.value = ''
  uninstalling.value = true
  const name = confirmTarget.value
  try {
    await getSettingsTransport().uninstallExtension(name)
    confirmTarget.value = ''
    toastInfo(t('settings.extension.uninstalledToast'))
  } catch (e) {
    // 卸载失败保持弹窗打开可重试（ES2）
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    uninstalling.value = false
  }
}

/** 升级扩展：从 npm 拉最新版重装（仅 user-installed）。
 *  按 runtime 返回值分支提示：upgraded=false = 远端已是最新、未执行安装，
 *  提示「已是最新」而非假「已升级」（假 toast 修复）。 */
async function onUpgrade(name: string) {
  if (upgrading.value.has(name)) return
  error.value = ''
  const next = new Set(upgrading.value)
  next.add(name)
  upgrading.value = next
  try {
    const result = await getSettingsTransport().upgradeExtension(name)
    toastInfo(result.upgraded
      ? t('settings.extension.upgradedToast')
      : t('settings.extension.upToDateToast'))
  } catch (e) {
    error.value = e instanceof Error
      ? t('settings.extension.upgradeFailed', { msg: e.message })
      : t('settings.extension.upgradeFailed', { msg: String(e) })
  } finally {
    const after = new Set(upgrading.value)
    after.delete(name)
    upgrading.value = after
  }
}
</script>
