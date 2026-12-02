<!--
  Settings · 远程主机页（desktop-remote-connect 设计 §5 主机管理，M1）。三卡：
  ① 主机列表（名称/地址/最近连接时间、连接、编辑、移除带确认）；② 添加主机（连接串
  粘贴框一键预填连接对话框 + 手动输入入口）；③ 安全说明（token 等同完全控制权警示）。
  连接动作复用全局 RemoteLinkDialog（store 派发，savable 预填语义见对话框组件注释）；
  编辑在本页行内展开表单（编辑不必发起连接，与连接对话框职责分离）。
-->
<template>
  <div class="flex flex-col">
    <div class="page-head">
      <div class="head-text">
        <h2 class="title">{{ t('settings.remoteLink.page.title') }}</h2>
        <p class="desc">{{ t('settings.remoteLink.page.desc') }}</p>
      </div>
    </div>

    <!-- 卡 1：主机列表 -->
    <GroupCard data-testid="remote-link-hosts-card">
      <template #head>
        <div class="gc-head-text">
          <h3 class="gc-title">{{ t('settings.remoteLink.page.hostsTitle') }}</h3>
          <p class="gc-sub">{{ t('settings.remoteLink.page.hostsDesc') }}</p>
        </div>
      </template>
      <div class="p-[12px_16px]">
        <div
          v-for="host in hosts"
          :key="host.id"
          class="flex min-h-[44px] items-center gap-[12px] border-t border-hairline py-[8px] first:border-t-0 first:pt-[2px]"
          :data-testid="`remote-link-host-row-${host.id}`"
        >
          <!-- 展示态 -->
          <template v-if="editingId !== host.id">
            <div class="min-w-0 flex-1">
              <div class="flex min-w-0 items-center gap-[6px]">
                <span class="min-w-0 truncate text-[length:var(--text-sm)] [font-weight:var(--fw-mid)] text-neutral-fg">{{ host.name }}</span>
                <span
                  v-if="host.connected === true"
                  class="flex-none rounded-[4px] bg-info-soft px-[5px] py-px text-[length:var(--text-3xs)] [font-weight:var(--fw-mid)] tracking-[0.02em] text-info"
                  :data-testid="`remote-link-host-connected-${host.id}`"
                >{{ t('settings.remoteLink.page.connectedBadge') }}</span>
              </div>
              <div class="mt-[2px] font-mono text-[length:var(--text-xs)] text-neutral-mid">{{ host.host }}:{{ host.port }}</div>
              <div class="mt-[2px] text-[length:var(--text-xs)] text-neutral-mid">
                {{ host.lastConnectedAt !== undefined
                  ? t('settings.remoteLink.page.lastConnectedAt', { time: formatTime(host.lastConnectedAt) })
                  : t('settings.remoteLink.page.neverConnected') }}
              </div>
            </div>
            <div class="flex flex-none items-center gap-[6px]">
              <Button
                variant="secondary"
                class="h-[30px] px-[12px] text-[length:var(--text-sm)]"
                :data-testid="`remote-link-connect-${host.id}`"
                @click="onConnectHost(host)"
              >
                {{ t('settings.remoteLink.page.connect') }}
              </Button>
              <Button
                variant="ghost"
                class="h-[30px] px-[12px] text-[length:var(--text-sm)] text-neutral-mid hover:text-neutral-fg"
                :data-testid="`remote-link-edit-${host.id}`"
                @click="onStartEdit(host)"
              >
                {{ t('settings.remoteLink.page.edit') }}
              </Button>
              <Button
                variant="danger"
                class="h-[30px] px-[12px] text-[length:var(--text-sm)]"
                :data-testid="`remote-link-remove-${host.id}`"
                @click="requestRemove(host)"
              >
                {{ t('settings.remoteLink.page.remove') }}
              </Button>
            </div>
          </template>
          <!-- 编辑态（行内展开；token 留空 = 保留原值，不回显明文） -->
          <template v-else>
            <div class="flex min-w-0 flex-1 flex-col gap-[8px]" :data-testid="`remote-link-edit-form-${host.id}`">
              <div class="flex items-center gap-[8px]">
                <Input
                  v-model="editName"
                  :error="editError !== ''"
                  class="max-w-[200px] flex-none"
                  :placeholder="t('settings.remoteLink.dialog.nameLabel')"
                  :aria-label="t('settings.remoteLink.dialog.nameLabel')"
                  :data-testid="`remote-link-edit-name`"
                />
                <Input
                  v-model="editHost"
                  :error="editError !== ''"
                  class="min-w-0 flex-1 font-mono"
                  :placeholder="t('settings.remoteLink.page.hostPlaceholder')"
                  :aria-label="t('settings.remoteLink.dialog.addrLabel')"
                  data-testid="remote-link-edit-host"
                />
                <Input
                  v-model="editPort"
                  :error="editError !== ''"
                  class="w-[90px] flex-none font-mono"
                  :placeholder="t('settings.remoteLink.page.portPlaceholder')"
                  :aria-label="t('settings.remoteLink.page.portLabel')"
                  data-testid="remote-link-edit-port"
                />
              </div>
              <Input
                v-model="editToken"
                class="font-mono"
                autocomplete="off"
                spellcheck="false"
                :placeholder="t('settings.remoteLink.page.tokenKeepPlaceholder')"
                :aria-label="t('settings.remoteLink.dialog.tokenLabel')"
                data-testid="remote-link-edit-token"
              />
              <p v-if="editError !== ''" class="text-[length:var(--text-xs)] text-danger" role="alert" data-testid="remote-link-edit-error">{{ editError }}</p>
            </div>
            <div class="flex flex-none items-center gap-[6px]">
              <Button
                variant="ghost"
                class="h-[30px] px-[12px] text-[length:var(--text-sm)] text-neutral-mid hover:text-neutral-fg"
                data-testid="remote-link-edit-cancel"
                @click="onCancelEdit"
              >
                {{ t('settings.remoteLink.dialog.cancel') }}
              </Button>
              <Button
                class="h-[30px] px-[12px] text-[length:var(--text-sm)]"
                :disabled="savingEdit"
                data-testid="remote-link-edit-save"
                @click="onSaveEdit"
              >
                {{ t('settings.remoteLink.page.save') }}
              </Button>
            </div>
          </template>
        </div>
        <p
          v-if="hosts.length === 0 && !loadError"
          class="py-[8px] text-[length:var(--text-sm)] text-neutral-mid"
          data-testid="remote-link-hosts-empty"
        >
          {{ t('settings.remoteLink.page.hostsEmpty') }}
        </p>
        <p v-if="loadError" class="py-[8px] text-[length:var(--text-sm)] text-danger" role="alert" data-testid="remote-link-hosts-error">{{ loadError }}</p>
      </div>
    </GroupCard>

    <!-- 卡 2：添加主机（连接串粘贴 + 手动输入入口） -->
    <GroupCard data-testid="remote-link-add-card">
      <template #head>
        <div class="gc-head-text">
          <h3 class="gc-title">{{ t('settings.remoteLink.page.addTitle') }}</h3>
          <p class="gc-sub">{{ t('settings.remoteLink.page.addDesc') }}</p>
        </div>
      </template>
      <div class="p-[12px_16px]">
        <div class="flex items-center gap-[8px]">
          <Input
            v-model="pasteString"
            class="min-w-0 flex-1 font-mono"
            autocomplete="off"
            spellcheck="false"
            :placeholder="t('settings.remoteLink.page.pastePlaceholder')"
            :aria-label="t('settings.remoteLink.page.pasteLabel')"
            data-testid="remote-link-add-paste"
            @keydown.enter.prevent="onAddFromPaste"
          />
          <Button
            class="h-[32px] flex-none px-[12px] text-[length:var(--text-sm)]"
            data-testid="remote-link-add-submit"
            @click="onAddFromPaste"
          >
            {{ t('settings.remoteLink.page.add') }}
          </Button>
        </div>
        <p v-if="pasteError !== ''" class="mt-[8px] text-[length:var(--text-xs)] text-danger" role="alert" data-testid="remote-link-add-error">{{ pasteError }}</p>
        <div class="mt-[10px]">
          <Button
            variant="ghost"
            class="h-[30px] px-[12px] text-[length:var(--text-sm)] text-neutral-mid hover:text-neutral-fg"
            data-testid="remote-link-add-manual"
            @click="onAddManual"
          >
            {{ t('settings.remoteLink.page.addManual') }}
          </Button>
        </div>
      </div>
    </GroupCard>

    <!-- 卡 3：安全说明（语气对齐远程访问警示：先后果后动作） -->
    <GroupCard data-testid="remote-link-security-card">
      <template #head>
        <div class="gc-head-text">
          <h3 class="gc-title">{{ t('settings.remoteLink.page.securityTitle') }}</h3>
        </div>
      </template>
      <div class="p-[12px_16px]">
        <div class="flex items-start gap-[8px] rounded-sm bg-warn-soft px-[12px] py-[8px]" data-testid="remote-link-security-hint">
          <AlertTriangle class="mt-[2px] size-[15px] flex-none text-warn" />
          <p class="text-[length:var(--text-sm)] leading-[1.6] text-warn">{{ t('settings.remoteLink.page.securityHint') }}</p>
        </div>
      </div>
    </GroupCard>

    <!-- 移除确认（写明后果：存档与凭据一并清除，已建立连接不断开） -->
    <ConfirmDialog
      v-model:open="removeOpen"
      :title="t('settings.remoteLink.page.removeTitle', { name: pendingRemove?.name ?? '' })"
      :description="t('settings.remoteLink.page.removeDesc')"
      :confirm-text="t('settings.remoteLink.page.remove')"
      :loading="removing"
      @confirm="onRemoveConfirm"
    />
  </div>
</template>

<script setup lang="ts">
import { onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { AlertTriangle } from '@lucide/vue'
import { MAX_PORT, REMOTE_HOST_MAX_LENGTH, REMOTE_LABEL_MAX_LENGTH, parseConnectionString } from '@taiji/shared'
import type { RemoteHostView } from '@taiji/shared'
import { toErrorMessage } from '@taiji/core'
import { GroupCard } from '@taiji/ui/features/settings'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { ConfirmDialog } from '@/components/ui/dialog'
import { useRemoteLink } from '@/composables/useRemoteLink'
import { useToast } from '@/composables/useToast'

const { t, locale } = useI18n()
const { info: toastInfo, error: toastError } = useToast()
const { listHosts, saveHost, removeHost, openConnectDialog, ensureSubscribed, status } = useRemoteLink()

// 订阅装配（幂等）：连接对话框与状态条经 store 共享相位；本页打开即确保在线
onMounted(() => { ensureSubscribed() })

// ── 主机清单（onMounted 拉取；保存/移除后整表重拉——本地排序与 main 权威序对齐；
//    连接相位变化也重拉：connected 徽标由 main 在 rl:hosts:list 时刻按连接状态装饰，
//    页面打开期间连接状态变了需重拉才刷新）──
const hosts = ref<RemoteHostView[]>([])
const loadError = ref('')
// 并发合并：拉取途中的相位级联（connecting→…→connected）排队补拉一次，收敛到最新相位
let refreshInFlight = false
let refreshQueued = false

onMounted(async () => {
  try {
    hosts.value = await listHosts()
  } catch (e) {
    loadError.value = toErrorMessage(e)
  }
})

// 非 immediate：初始拉取归 onMounted，避免挂载时双拉
watch(() => status.value.phase, (phase, prev) => {
  if (phase !== prev) void refreshHosts()
})

async function refreshHosts(): Promise<void> {
  if (refreshInFlight) {
    refreshQueued = true
    return
  }
  refreshInFlight = true
  try {
    hosts.value = await listHosts()
  } catch (e) {
    loadError.value = toErrorMessage(e)
  } finally {
    refreshInFlight = false
    if (refreshQueued) {
      refreshQueued = false
      void refreshHosts()
    }
  }
}

function formatTime(ts: number): string {
  return new Date(ts).toLocaleString(locale.value)
}

// ── 连接（复用全局对话框，record 直连语义）──
function onConnectHost(host: RemoteHostView): void {
  openConnectDialog({ record: host })
}

// ── 行内编辑 ──
const editingId = ref<string | null>(null)
const editName = ref('')
const editHost = ref('')
const editPort = ref('')
const editToken = ref('')
const editError = ref('')
const savingEdit = ref(false)

function onStartEdit(host: RemoteHostView): void {
  editingId.value = host.id
  editName.value = host.name
  editHost.value = host.host
  editPort.value = String(host.port)
  editToken.value = ''
  editError.value = ''
}

function onCancelEdit(): void {
  editingId.value = null
  editError.value = ''
}

async function onSaveEdit(): Promise<void> {
  if (editingId.value === null) return
  editError.value = ''
  const name = editName.value.trim()
  const host = editHost.value.trim()
  const portRaw = editPort.value.trim()
  // 长度上界与 main 侧 validators 同判据（apps/electron/main/remote-link/validators.ts：
  // host 253 = RFC 1035、name 100），超长给内联格式错误不吃 invoke rejection
  if (
    name === '' || name.length > REMOTE_LABEL_MAX_LENGTH ||
    host === '' || host.length > REMOTE_HOST_MAX_LENGTH || /[\s/:]/.test(host) ||
    !/^\d+$/.test(portRaw)
  ) {
    editError.value = t('settings.remoteLink.page.editErrorFormat')
    return
  }
  const port = Number(portRaw)
  if (!Number.isInteger(port) || port < 1 || port > MAX_PORT) {
    editError.value = t('settings.remoteLink.page.editErrorFormat')
    return
  }
  savingEdit.value = true
  try {
    // token 留空 = 保留原值（RemoteHostView 不回传 token，明文不出 main）
    await saveHost({ id: editingId.value, name, host, port, token: editToken.value.trim() || undefined })
    editingId.value = null
    toastInfo(t('settings.remoteLink.page.saved'))
    await refreshHosts()
  } catch (e) {
    editError.value = toErrorMessage(e)
  } finally {
    savingEdit.value = false
  }
}

// ── 移除（确认后执行；主机存档与 keychain 凭据一并清除）──
const removeOpen = ref(false)
const pendingRemove = ref<RemoteHostView | null>(null)
const removing = ref(false)

function requestRemove(host: RemoteHostView): void {
  pendingRemove.value = host
  removeOpen.value = true
}

async function onRemoveConfirm(): Promise<void> {
  if (pendingRemove.value === null) return
  removing.value = true
  try {
    await removeHost(pendingRemove.value.id)
    removeOpen.value = false
    toastInfo(t('settings.remoteLink.page.removed'))
    await refreshHosts()
  } catch (e) {
    toastError(toErrorMessage(e))
  } finally {
    removing.value = false
  }
}

// ── 添加主机（粘贴连接串 → 解析预填连接对话框；手动 = 空表单）──
const pasteString = ref('')
const pasteError = ref('')

function onAddFromPaste(): void {
  pasteError.value = ''
  const parts = parseConnectionString(pasteString.value.trim())
  if (parts === null) {
    pasteError.value = t('settings.remoteLink.page.pasteErrorInvalid')
    return
  }
  openConnectDialog({ parts, savable: true })
  // 连接串（含 token 明文）已交给对话框预填：粘贴框随即清空，不让它在设置页常驻可见
  pasteString.value = ''
}

function onAddManual(): void {
  pasteError.value = ''
  openConnectDialog({ savable: true })
}
</script>
