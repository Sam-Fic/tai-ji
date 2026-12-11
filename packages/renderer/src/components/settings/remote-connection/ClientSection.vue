<!--
  远程连接 · 卡 2「连接其他主机」（desktop-remote-connect M2 §2.1：单卡——连接串粘贴框
  + 手动输入入口 + 已保存主机行内管理；连接动作复用全局 RemoteLinkDialog（store 派发，
  连接成功自动进列表——F11 不设保存开关）；移除带确认。原 M1 三卡页头的说明文案与安全说明卡
  已按 §2.2 精简原则删除（安全警示归页尾一行）。
-->
<template>
  <GroupCard data-testid="client-card">
    <template #head>
      <div class="gc-head-text">
        <h3 class="gc-title">{{ t('settings.remoteConnection.clientTitle') }}</h3>
      </div>
    </template>
    <div class="p-[12px_16px]">
      <!-- 添加主机（连接串粘贴 → 解析预填连接对话框；手动 = 空表单） -->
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
      <!-- 扫描状态行（B 期：灰字链 → 进度行 → 「发现 N 台 · 重新扫描」；原型屏 3 scanLine 三态） -->
      <div class="mt-[10px]">
        <div v-if="discovery.phase === 'idle'" class="flex items-center gap-[2px]">
          <Button
            variant="ghost"
            class="h-[30px] px-[12px] text-[length:var(--text-sm)] text-neutral-mid hover:text-neutral-fg"
            data-testid="remote-link-add-manual"
            @click="onAddManual"
          >
            {{ t('settings.remoteLink.page.addManual') }}
          </Button>
          <Button
            variant="ghost"
            class="h-[30px] px-[12px] text-[length:var(--text-sm)] text-neutral-mid hover:text-neutral-fg"
            data-testid="remote-link-scan-link"
            @click="onScan"
          >
            {{ t('settings.remoteLink.page.scan') }}
          </Button>
        </div>
        <div
          v-else-if="discovery.phase === 'running'"
          class="flex h-[30px] items-center gap-[10px] px-[12px] font-mono text-[length:var(--text-sm)] text-neutral-mid"
          data-testid="remote-link-scan-progress"
        >
          <Loader2 class="size-[13px] animate-spin" />
          <span>{{ t('settings.remoteLink.page.scanRunning') }}</span>
        </div>
        <div
          v-else
          class="flex h-[30px] items-center gap-[12px] px-[12px] font-mono text-[length:var(--text-sm)] text-neutral-mid"
          data-testid="remote-link-scan-done"
        >
          <Check class="size-[13px]" />
          <span>{{ t('settings.remoteLink.page.scanDone', { count: discovery.hosts.length, seconds: scanSeconds }) }}</span>
          <Button
            variant="ghost"
            class="h-[26px] px-[8px] font-sans text-[length:var(--text-sm)] text-neutral-mid hover:text-neutral-fg"
            data-testid="remote-link-scan-rescan"
            @click="onScan"
          >
            {{ t('settings.remoteLink.page.scanRescan') }}
          </Button>
        </div>
      </div>

      <!-- 扫描结果行（渐进追加；本机标「本机」不可连 / 协议不等标「需升级」禁用连接） -->
      <div v-if="discovery.phase !== 'idle'" class="mt-[4px]">
        <div
          v-for="d in discovery.hosts"
          :key="`${d.host}:${d.port}`"
          class="flex min-h-[44px] items-center gap-[12px] border-t border-hairline py-[8px]"
          data-testid="remote-link-scan-row"
          :data-host="d.host"
          :data-port="d.port"
          :data-self="d.isSelf ? 'true' : undefined"
          :data-upgrade="isUpgradeNeeded(d) ? 'true' : undefined"
        >
          <div class="min-w-0 flex-1">
            <div class="flex min-w-0 items-center gap-[6px]">
              <span
                class="min-w-0 truncate text-[length:var(--text-sm)] [font-weight:var(--fw-mid)] text-neutral-fg"
                :class="d.isSelf || isUpgradeNeeded(d) ? 'opacity-70' : ''"
              >{{ d.hostname !== '' ? d.hostname : d.host }}</span>
              <span
                v-if="d.isSelf"
                class="flex-none rounded-[4px] border border-hairline px-[5px] py-px text-[length:var(--text-3xs)] [font-weight:var(--fw-mid)] tracking-[0.02em] text-neutral-mid"
                data-testid="remote-link-scan-self-tag"
              >{{ t('settings.remoteLink.page.selfTag') }}</span>
              <span
                v-else-if="isUpgradeNeeded(d)"
                class="flex-none rounded-[4px] bg-warn-soft px-[5px] py-px text-[length:var(--text-3xs)] [font-weight:var(--fw-mid)] tracking-[0.02em] text-warn"
                data-testid="remote-link-scan-upgrade-tag"
              >{{ t('settings.remoteLink.page.upgradeTag') }}</span>
            </div>
            <div class="mt-[2px] font-mono text-[length:var(--text-xs)] text-neutral-mid"><span>{{ d.host }}:{{ d.port }}</span><span
                v-if="osLabel(d) !== ''"
                data-testid="remote-link-scan-os"
              > · {{ osLabel(d) }}</span><span> · taiji {{ d.appVersion }}</span></div>
          </div>
          <span v-if="d.isSelf" class="flex-none pr-[4px] text-[length:var(--text-xs)] text-neutral-mid">{{ t('settings.remoteLink.page.selfHint') }}</span>
          <Button
            v-else
            variant="secondary"
            class="h-[28px] flex-none px-[10px] text-[length:var(--text-sm)]"
            :disabled="isConnectDisabled(d)"
            :title="isConnectDisabled(d) ? t('settings.remoteLink.page.upgradeTitle') : undefined"
            :data-testid="`remote-link-scan-connect-${d.host}:${d.port}`"
            @click="onConnectDiscovered(d)"
          >
            {{ t('settings.remoteLink.page.connect') }}
          </Button>
        </div>
        <p
          v-if="discovery.phase === 'done' && discovery.hosts.length === 0"
          class="py-[8px] text-[length:var(--text-sm)] text-neutral-mid"
          data-testid="remote-link-scan-empty"
        >
          {{ t('settings.remoteLink.page.scanEmpty') }}
        </p>
      </div>

      <!-- 已保存主机（行内管理；分组标签仅扫描结果在场时显示——原型屏 3 形态） -->
      <div class="mt-[4px]">
        <p
          v-if="discovery.hosts.length > 0"
          class="py-[6px] text-[length:var(--text-sm)] text-neutral-mid"
          data-testid="remote-link-saved-label"
        >
          {{ t('settings.remoteLink.page.savedLabel') }}
        </p>
        <div
          v-for="host in hosts"
          :key="host.id"
          class="flex min-h-[44px] items-center gap-[12px] border-t border-hairline py-[8px]"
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
            <div class="flex flex-none items-center gap-[4px]">
              <Button
                variant="secondary"
                class="h-[28px] px-[10px] text-[length:var(--text-sm)]"
                :data-testid="`remote-link-connect-${host.id}`"
                @click="onConnectHost(host)"
              >
                {{ t('settings.remoteLink.page.connect') }}
              </Button>
              <!-- 编辑/移除 = 灰色图标按钮（§2.2 原型 .btn.icon 形态：基态 dim，移除悬停变红） -->
              <Button
                variant="ghost"
                class="h-[28px] w-[28px] flex-none px-0 text-neutral-mid hover:text-neutral-fg [&_svg]:size-[14px]"
                :aria-label="t('settings.remoteLink.page.edit')"
                :title="t('settings.remoteLink.page.edit')"
                :data-testid="`remote-link-edit-${host.id}`"
                @click="onStartEdit(host)"
              >
                <Pen />
              </Button>
              <Button
                variant="ghost"
                class="h-[28px] w-[28px] flex-none px-0 text-neutral-mid hover:text-danger [&_svg]:size-[14px]"
                :aria-label="t('settings.remoteLink.page.remove')"
                :title="t('settings.remoteLink.page.remove')"
                :data-testid="`remote-link-remove-${host.id}`"
                @click="requestRemove(host)"
              >
                <Trash2 />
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
    </div>

    <!-- 移除确认（写明后果：存档与凭据一并清除，已建立连接不断开） -->
    <ConfirmDialog
      v-model:open="removeOpen"
      :title="t('settings.remoteLink.page.removeTitle', { name: pendingRemove?.name ?? '' })"
      :description="t('settings.remoteLink.page.removeDesc')"
      :confirm-text="t('settings.remoteLink.page.remove')"
      :loading="removing"
      @confirm="onRemoveConfirm"
    />
  </GroupCard>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Check, Loader2, Pen, Trash2 } from '@lucide/vue'
import { MAX_PORT, REMOTE_HOST_MAX_LENGTH, REMOTE_LABEL_MAX_LENGTH, REMOTE_TOKEN_HEX64, discoveredHostConnectable, discoveredHostNeedsUpgrade, parseConnectionString } from '@taiji/shared'
import type { DiscoveredHost, RemoteHostView } from '@taiji/shared'
import { toErrorMessage } from '@taiji/core'
import { GroupCard } from '@taiji/ui/features/settings'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { ConfirmDialog } from '@/components/ui/dialog'
import { useRemoteLink } from '@/composables/useRemoteLink'
import { useToast } from '@/composables/useToast'

const { t, locale } = useI18n()
const { info: toastInfo, error: toastError } = useToast()
const { listHosts, saveHost, removeHost, openConnectDialog, ensureSubscribed, status, discovery, discover } = useRemoteLink()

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

// ── 局域网扫描（B 期；用户触发一次性，进度/结果/重扫由 store.discovery 承载）──
/** 协议版本是否不等（需升级标签/降透明展示）；判定 SSOT = shared discoveredHostNeedsUpgrade */
function isUpgradeNeeded(d: DiscoveredHost): boolean {
  return discoveredHostNeedsUpgrade(d)
}

/** 结果行连接禁用判定（C-SSOT）：可连性判定单源 = shared discoveredHostConnectable——
 * 需升级（含版本未知安全侧）与本机命中两类不可连；本机行不渲染按钮（v-else 分支），
 * 按钮禁用面从 connectable 推导，撤 needsUpgrade 内联等价逻辑（判定漂移风险）。 */
function isConnectDisabled(d: DiscoveredHost): boolean {
  return !discoveredHostConnectable(d)
}

/**
 * 结果行的系统列文案（platform + osVersion，原型「名字 · 地址 · 系统 · 版本」的顺序）。
 * 老版本主机的 /health 不自报这两个字段 → 空串 = 该列整体不渲染（列跳过，不留空分隔）。
 */
function osLabel(d: DiscoveredHost): string {
  return [d.platform, d.osVersion].filter((v): v is string => typeof v === 'string' && v !== '').join(' ')
}

/** 扫描耗时展示（秒，一位小数）；null = 未知（进行中/异常回退态） */
const MS_PER_SECOND = 1000
const scanSeconds = computed(() => (discovery.value.durationMs === null ? '—' : (discovery.value.durationMs / MS_PER_SECOND).toFixed(1)))

async function onScan(): Promise<void> {
  try {
    await discover()
  } catch (e) {
    toastError(toErrorMessage(e))
  }
}

/** 扫描结果行连接：只预填地址进对话框（令牌留空，提示从对方机器复制——原型屏 3/4 语义） */
function onConnectDiscovered(d: DiscoveredHost): void {
  openConnectDialog({ parts: { host: d.host, port: d.port } })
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
  // token 留空 = 保留原值；非空必须满足 REMOTE_TOKEN_HEX64（与 server 侧生成判据、
  // 连接串解析判据同源）——非法值在这里拦下，不送 IPC 等 main 回原始错误。
  const token = editToken.value.trim()
  if (token !== '' && !REMOTE_TOKEN_HEX64.test(token)) {
    editError.value = t('settings.remoteLink.dialog.tokenError')
    return
  }
  savingEdit.value = true
  try {
    // token 留空 = 保留原值（RemoteHostView 不回传 token，明文不出 main）
    await saveHost({ id: editingId.value, name, host, port, token: token !== '' ? token : undefined })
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
  openConnectDialog({ parts })
  // 连接串（含 token 明文）已交给对话框预填：粘贴框随即清空，不让它在设置页常驻可见
  pasteString.value = ''
}

function onAddManual(): void {
  pasteError.value = ''
  openConnectDialog()
}
</script>
