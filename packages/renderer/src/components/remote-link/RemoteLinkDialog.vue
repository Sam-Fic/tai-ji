<!--
  连接远程主机对话框（desktop-remote-connect 设计 §5 连接三屏：输入 → 连接中 → 错误态）。
  实例挂载 AppShell 单处，开合态 = remote-link store.dialogOpen（入口三处统一派发：
  侧栏空态 CTA / 设置页连接与添加主机；侧栏状态条不进本对话框——已连接态走 Popover）。
  面板三态互斥：form（地址 + token，或粘贴连接串一键填）→ progress（四步进度 + 主机
  身份卡，确认进入）→ error（按 failure.kind 分类文案 + 恢复动作；输入保留可重试）。
  已保存主机直连（preset.record）跳过表单面板，打开即连。
  关闭即清空表单与连接态（token 不常驻内存、不跨会话回显）；除「进入主机」外的收起
  动作，若本次打开发起的连接仍在途或已连上，同时断开。
-->
<template>
  <Dialog :open="dialogOpen" @update:open="onOpenChange">
    <DialogContent
      class="max-w-[min(460px,calc(100vw_-_48px))] gap-0 rounded-lg border-hairline"
      data-testid="remote-link-dialog"
    >
      <DialogHeader>
        <DialogTitle class="text-[length:var(--text-base)]">{{ t('settings.remoteLink.dialog.title') }}</DialogTitle>
        <!-- aria-describedby 兜底（reka DialogContent 校验）：表单/错误态共用一句 sr-only 描述 -->
        <DialogDescription class="sr-only">
          {{ t('settings.remoteLink.dialog.desc') }}
        </DialogDescription>
      </DialogHeader>

      <!-- 表单面板（host:port + token；校验失败即时提示且保留输入） -->
      <form v-if="panel === 'form'" class="flex flex-col" novalidate @submit.prevent="onSubmitForm">
        <div class="flex flex-col gap-[2px]">
          <Label class="text-[length:var(--text-sm)] [font-weight:var(--fw-mid)] text-neutral-fg-2" for="remote-link-addr">
            {{ t('settings.remoteLink.dialog.addrLabel') }}
          </Label>
          <Input
            id="remote-link-addr"
            v-model="addr"
            :error="addrError !== ''"
            class="font-mono"
            autocomplete="off"
            spellcheck="false"
            :placeholder="t('settings.remoteLink.dialog.addrPlaceholder')"
            data-testid="remote-link-addr-input"
          />
          <p v-if="addrError !== ''" class="text-[length:var(--text-xs)] text-danger" role="alert" data-testid="remote-link-addr-error">{{ addrError }}</p>
          <p class="text-[length:var(--text-xs)] text-neutral-mid">{{ t('settings.remoteLink.dialog.addrDesc') }}</p>
        </div>

        <div class="mt-[14px] flex flex-col gap-[2px]">
          <Label class="text-[length:var(--text-sm)] [font-weight:var(--fw-mid)] text-neutral-fg-2" for="remote-link-token">
            {{ t('settings.remoteLink.dialog.tokenLabel') }}
          </Label>
          <Input
            id="remote-link-token"
            v-model="token"
            :error="tokenError !== ''"
            class="font-mono"
            autocomplete="off"
            spellcheck="false"
            :placeholder="t('settings.remoteLink.dialog.tokenPlaceholder')"
            data-testid="remote-link-token-input"
          />
          <p v-if="tokenError !== ''" class="text-[length:var(--text-xs)] text-danger" role="alert" data-testid="remote-link-token-error">{{ tokenError }}</p>
          <p class="text-[length:var(--text-xs)] text-neutral-mid">{{ t('settings.remoteLink.dialog.tokenDesc') }}</p>
        </div>

        <!-- 保存通道（设置页入口显示）：连接成功同时落主机列表 -->
        <template v-if="savable">
          <div class="mt-[14px] flex items-center gap-[8px]">
            <Switch
              id="remote-link-save"
              :model-value="saveChecked"
              @update:model-value="saveChecked = $event === true"
            />
            <Label class="text-[length:var(--text-sm)] text-neutral-fg-2" for="remote-link-save">{{ t('settings.remoteLink.dialog.saveLabel') }}</Label>
          </div>
          <div v-if="saveChecked" class="mt-[8px] flex flex-col gap-[2px]">
            <Label class="text-[length:var(--text-sm)] [font-weight:var(--fw-mid)] text-neutral-fg-2" for="remote-link-name">
              {{ t('settings.remoteLink.dialog.nameLabel') }}
            </Label>
            <Input
              id="remote-link-name"
              v-model="hostName"
              :error="nameError !== ''"
              :placeholder="t('settings.remoteLink.dialog.namePlaceholder')"
              data-testid="remote-link-name-input"
            />
            <p v-if="nameError !== ''" class="text-[length:var(--text-xs)] text-danger" role="alert">{{ nameError }}</p>
          </div>
        </template>

        <p v-if="pasteError !== ''" class="mt-[10px] text-[length:var(--text-xs)] text-danger" role="alert" data-testid="remote-link-paste-error">{{ pasteError }}</p>

        <div class="mt-[18px] flex items-center gap-[8px]">
          <Button
            type="button"
            variant="secondary"
            class="h-[32px] px-[12px] text-[length:var(--text-sm)] [&_svg]:size-[14px]"
            data-testid="remote-link-paste"
            @click="onPasteConnectionString"
          >
            <Link2 />
            {{ t('settings.remoteLink.dialog.paste') }}
          </Button>
          <span class="flex-1"></span>
          <Button
            type="button"
            variant="ghost"
            class="h-[32px] px-[12px] text-[length:var(--text-sm)] text-neutral-mid hover:text-neutral-fg"
            data-testid="remote-link-cancel"
            @click="dismissConnectDialog()"
          >
            {{ t('settings.remoteLink.dialog.cancel') }}
          </Button>
          <Button
            type="submit"
            class="h-[32px] px-[12px] text-[length:var(--text-sm)]"
            data-testid="remote-link-submit"
          >
            {{ t('settings.remoteLink.dialog.connect') }}
          </Button>
        </div>
      </form>

      <!-- 连接中面板：四步进度（phase 驱动）+ 主机身份卡（auth 握手成功后）+ 确认进入 -->
      <div v-else-if="panel === 'progress'" class="flex flex-col">
        <p class="-mt-[10px] mb-[14px] text-[length:var(--text-sm)] text-neutral-mid">
          {{ t('settings.remoteLink.dialog.connectingTo', { addr: connectingTarget }) }}
        </p>
        <div class="flex flex-col gap-[4px]" data-testid="remote-link-steps">
          <div
            v-for="step in steps"
            :key="step.phase"
            class="flex min-h-[34px] items-center gap-[10px] rounded-sm px-[6px] py-[4px]"
            :data-testid="`remote-link-step-${step.phase}`"
          >
            <span class="flex size-[18px] flex-none items-center justify-center">
              <Loader2 v-if="step.state === 'run'" class="size-[14px] animate-spin text-accent" />
              <CircleCheck v-else-if="step.state === 'done'" class="size-[14px] text-success" />
              <i v-else class="block size-[12px] rounded-full border border-[color:var(--neutral-dim)] opacity-60"></i>
            </span>
            <span
              class="flex-1 text-[length:var(--text-sm)]"
              :class="step.state === 'pending' ? 'text-neutral-mid' : 'text-neutral-fg'"
            >{{ t(stepLabelKey(step.phase)) }}</span>
            <span v-if="step.state === 'run'" class="font-mono text-[length:var(--text-2xs)] text-accent">{{ t('settings.remoteLink.dialog.stepRunning') }}</span>
            <span v-else-if="step.state === 'done'" class="font-mono text-[length:var(--text-2xs)] text-success">{{ t('settings.remoteLink.dialog.stepDone') }}</span>
          </div>
        </div>

        <!-- 身份卡（成功前确认进入：hostname / os / 版本 + 协议兼容 chip） -->
        <div
          v-if="status.hostInfo"
          class="mt-[10px] flex items-center gap-[10px] rounded-md border border-hairline bg-bg-input px-[12px] py-[10px]"
          data-testid="remote-link-host-card"
        >
          <Monitor class="size-[18px] flex-none text-neutral-mid" />
          <div class="min-w-0 flex-1">
            <div class="truncate text-[length:var(--text-sm)] [font-weight:var(--fw-mid)] text-neutral-fg">{{ status.hostInfo.hostname }}</div>
            <div class="truncate font-mono text-[length:var(--text-2xs)] text-neutral-mid">
              {{ status.hostInfo.platform }} {{ status.hostInfo.osVersion }} · taiji {{ status.hostInfo.appVersion }}
            </div>
          </div>
          <span class="flex-none rounded-sm bg-success-soft px-[6px] py-[2px] text-[length:var(--text-2xs)] [font-weight:var(--fw-mid)] text-success">
            {{ t('settings.remoteLink.dialog.protocolCompat', { version: status.hostInfo.protocolVersion }) }}
          </span>
        </div>

        <div class="mt-[18px] flex items-center gap-[8px]">
          <span class="flex-1"></span>
          <Button
            type="button"
            variant="ghost"
            class="h-[32px] px-[12px] text-[length:var(--text-sm)] text-neutral-mid hover:text-neutral-fg"
            data-testid="remote-link-progress-cancel"
            @click="dismissConnectDialog()"
          >
            {{ t('settings.remoteLink.dialog.cancel') }}
          </Button>
          <!-- 进入主机 = 接受这条连接：只收对话框，不走 dismissConnectDialog（那条会断开） -->
          <Button
            class="h-[32px] px-[12px] text-[length:var(--text-sm)]"
            :disabled="status.phase !== 'connected'"
            data-testid="remote-link-enter"
            @click="closeConnectDialog()"
          >
            {{ t('settings.remoteLink.dialog.enter') }}
          </Button>
        </div>
      </div>

      <!-- 错误面板：kind 分类文案 + 恢复动作；输入已保留，version-incompatible 不给重试 -->
      <div v-else class="flex flex-col">
        <div class="mb-[6px] flex gap-[10px] rounded-md bg-danger-soft px-[12px] py-[12px]" data-testid="remote-link-error-card">
          <AlertTriangle class="mt-[2px] size-[18px] flex-none text-danger" />
          <div class="min-w-0">
            <div class="text-[length:var(--text-sm)] [font-weight:var(--fw-mid)] text-neutral-fg" data-testid="remote-link-error-title">{{ errorTitle }}</div>
            <div class="mt-[3px] text-[length:var(--text-sm)] leading-[1.6] text-neutral-fg-2" data-testid="remote-link-error-body">{{ errorBody }}</div>
            <div v-if="errorDetail" class="mt-[6px] break-all font-mono text-[length:var(--text-2xs)] text-neutral-mid" data-testid="remote-link-error-detail">{{ errorDetail }}</div>
          </div>
        </div>
        <p class="text-[length:var(--text-xs)] text-neutral-mid">{{ t('settings.remoteLink.dialog.errorInputKept') }}</p>

        <div class="mt-[18px] flex items-center gap-[8px]">
          <Button
            v-if="failureKind === null || failureKind !== 'version-incompatible'"
            type="button"
            variant="secondary"
            class="h-[32px] px-[12px] text-[length:var(--text-sm)]"
            data-testid="remote-link-retry"
            @click="onRetry"
          >
            {{ t('settings.remoteLink.dialog.retry') }}
          </Button>
          <span class="flex-1"></span>
          <Button
            v-if="presetRecord !== null"
            type="button"
            variant="ghost"
            class="h-[32px] px-[12px] text-[length:var(--text-sm)] text-neutral-mid hover:text-neutral-fg"
            data-testid="remote-link-manage"
            @click="onManageHosts"
          >
            {{ t('settings.remoteLink.dialog.manageHosts') }}
          </Button>
          <Button
            type="button"
            variant="ghost"
            class="h-[32px] px-[12px] text-[length:var(--text-sm)] text-neutral-mid hover:text-neutral-fg"
            data-testid="remote-link-back"
            @click="onBackToForm"
          >
            {{ t('settings.remoteLink.dialog.backToForm') }}
          </Button>
        </div>
      </div>
    </DialogContent>
  </Dialog>
</template>

<script setup lang="ts">
import { computed, inject, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { AlertTriangle, CircleCheck, Link2, Loader2, Monitor } from '@lucide/vue'
import { MAX_PORT, REMOTE_HOST_MAX_LENGTH, REMOTE_LABEL_MAX_LENGTH, REMOTE_TOKEN_HEX64, parseConnectionString } from '@taiji/shared'
import { toErrorMessage } from '@taiji/core'
import type { RemoteLinkFailureKind, RemoteLinkPhase } from '@taiji/shared'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { Label } from '@/components/ui/label'
import { useRemoteLink } from '@/composables/useRemoteLink'
import { useToast } from '@/composables/useToast'

const { t } = useI18n()
const { error: toastError } = useToast()
const {
  status,
  dialogOpen,
  dialogPreset,
  connect,
  disconnect,
  closeConnectDialog,
  ensureSubscribed,
} = useRemoteLink()

// 订阅装配（幂等）：进度面板相位驱动依赖 rl:* 推送，不假借其他常驻组件已订阅
onMounted(() => { ensureSubscribed() })

// ── 面板状态机：form → progress → error（retry 回 progress，back 回 form）──
type Panel = 'form' | 'progress' | 'error'
const panel = ref<Panel>('form')

/** 表单字段（失败保留输入：error 面板「返回修改」回到 form 时值原样还在） */
const addr = ref('')
const token = ref('')
const addrError = ref('')
const tokenError = ref('')
const nameError = ref('')
const pasteError = ref('')

/** 保存通道（savable 入口显示；checked 后出现名称字段，缺省 = host） */
const savable = ref(false)
const saveChecked = ref(false)
const hostName = ref('')

/** 已保存主机直连预填（面板隐藏，打开即连） */
const presetRecord = computed(() => dialogPreset.value?.record ?? null)

/** 连接中展示目标（表单地址或存档 name:host:port） */
const connectingTarget = ref('')

/** 最近一次失败归因（error 面板文案键 + 恢复动作分支判据） */
const failureKind = ref<RemoteLinkFailureKind | null>(null)
const errorDetail = ref('')

/** 本次打开期间是否发起过连接、该连接的回执是否已返回（「收起时是否断开」的判据） */
let connectAttempted = false
let connectSettled = false

/** 对话框会话序号：每次开合递增；关闭之后才返回的异步结果（连接回执 / 剪贴板读取）按序号作废。 */
let dialogSession = 0

/** 没有在途连接可断开的相位（idle / failed）。 */
const TERMINAL_PHASES = new Set<RemoteLinkPhase>(['idle', 'failed'])

/**
 * 清空表单与连接态，对话框一关闭就调：token 不在应用生命周期内常驻内存，也不会在下次
 * 打开的空表单里回显（对话框实例常驻 AppShell）。重试与「返回修改」不关闭对话框，输入照常保留。
 */
function resetDialogState(): void {
  panel.value = 'form'
  addr.value = ''
  token.value = ''
  hostName.value = ''
  connectingTarget.value = ''
  failureKind.value = null
  errorDetail.value = ''
  addrError.value = ''
  tokenError.value = ''
  nameError.value = ''
  pasteError.value = ''
  savable.value = false
  saveChecked.value = false
  connectAttempted = false
  connectSettled = false
}

/** 对话框开合：关闭 = 清空全部表单态；打开 = record 预填直连即开 / parts 预填表单带值 */
watch(dialogOpen, (open) => {
  dialogSession += 1
  if (!open) {
    resetDialogState()
    return
  }
  savable.value = dialogPreset.value?.savable ?? false
  saveChecked.value = savable.value
  if (dialogPreset.value?.parts) {
    addr.value = `${dialogPreset.value.parts.host}:${dialogPreset.value.parts.port}`
    token.value = dialogPreset.value.parts.token
  }
  const record = dialogPreset.value?.record
  if (record) {
    hostName.value = record.name
    connectingTarget.value = `${record.name} (${record.host}:${record.port})`
    void startConnect({ recordId: record.id })
  }
})

/** 连接四步（协议相位子集，有序）；connected 完成全部，failed 交错误面板 */
const CONNECT_STEP_PHASES = ['resolving', 'connecting', 'authenticating', 'loading'] as const

const steps = computed(() => {
  const phase = status.value.phase
  const allDone = phase === 'connected'
  const currentIdx = CONNECT_STEP_PHASES.indexOf(phase as (typeof CONNECT_STEP_PHASES)[number])
  return CONNECT_STEP_PHASES.map((stepPhase, i) => ({
    phase: stepPhase,
    state: allDone || currentIdx > i ? 'done' : currentIdx === i ? 'run' : 'pending',
  }))
})

function stepLabelKey(phase: RemoteLinkPhase): string {
  return `settings.remoteLink.dialog.step.${phase}`
}

// status 推送到 failed（推送路径的失败）且对话框开着时切错误面板；
// ok:false 回执路径在 startConnect 内同板处理（两路共用 errorTitle/errorBody）。
watch(() => status.value.phase, (phase) => {
  if (phase !== 'failed' || !dialogOpen.value) return
  if (panel.value === 'progress' || panel.value === 'error') {
    applyFailure(status.value.failure?.kind ?? 'closed', status.value.failure?.detail ?? '')
  }
})

function applyFailure(kind: RemoteLinkFailureKind, detail: string): void {
  failureKind.value = kind
  errorDetail.value = detail
  panel.value = 'error'
}

// ── 失败文案（三类主错误各给专属归因与恢复说明；protocol-error / closed 用通用文案）──
// 键约定：settings.remoteLink.dialog.failure.<kind>.{title,body}，kind 键 = shared
// RemoteLinkFailureKind 闭集全量登记（新增闭集成员时同批补词条）。
const errorTitle = computed(() =>
  t(`settings.remoteLink.dialog.failure.${failureKind.value ?? 'closed'}.title`),
)
const errorBody = computed(() =>
  t(`settings.remoteLink.dialog.failure.${failureKind.value ?? 'closed'}.body`),
)

// ── 表单校验（判据与 shared parseConnectionString / REMOTE_TOKEN_HEX64 同源；长度上界
// REMOTE_HOST_MAX_LENGTH / REMOTE_LABEL_MAX_LENGTH 是 shared 单源常量，与 main 侧
// validators 同值——超长输入给内联格式错误，不放行到 IPC 层吃 invoke rejection）──

function validateAddr(): { host: string; port: number } | null {
  addrError.value = ''
  const raw = addr.value.trim()
  const colonIdx = raw.lastIndexOf(':')
  const host = colonIdx === -1 ? '' : raw.slice(0, colonIdx)
  const portRaw = colonIdx === -1 ? '' : raw.slice(colonIdx + 1)
  if (host === '' || /[\s/:]/.test(host) || host.length > REMOTE_HOST_MAX_LENGTH) {
    addrError.value = t('settings.remoteLink.dialog.addrErrorFormat')
    return null
  }
  if (!/^\d+$/.test(portRaw)) {
    addrError.value = t('settings.remoteLink.dialog.addrErrorPort')
    return null
  }
  const port = Number(portRaw)
  if (!Number.isInteger(port) || port < 1 || port > MAX_PORT) {
    addrError.value = t('settings.remoteLink.dialog.addrErrorPort')
    return null
  }
  return { host, port }
}

function validateToken(): boolean {
  tokenError.value = ''
  const value = token.value.trim()
  if (!REMOTE_TOKEN_HEX64.test(value)) {
    tokenError.value = t('settings.remoteLink.dialog.tokenError')
    return false
  }
  return true
}

function validateName(): boolean {
  nameError.value = ''
  if (!saveChecked.value) return true
  const name = hostName.value.trim()
  if (name === '' || name.length > REMOTE_LABEL_MAX_LENGTH) {
    nameError.value = t('settings.remoteLink.dialog.nameError')
    return false
  }
  return true
}

/** 粘贴连接串一键填：parse 失败整串拒绝（不部分放行，判据与 shared 同源） */
async function onPasteConnectionString(): Promise<void> {
  const session = dialogSession
  pasteError.value = ''
  let text = ''
  try {
    text = await navigator.clipboard.readText()
  } catch {
    if (session !== dialogSession) return
    pasteError.value = t('settings.remoteLink.dialog.pasteErrorRead')
    return
  }
  // 读取期间对话框已关闭：连接串（含 token）不再写进已清空的表单
  if (session !== dialogSession) return
  const parts = parseConnectionString(text.trim())
  if (parts === null) {
    pasteError.value = t('settings.remoteLink.dialog.pasteErrorInvalid')
    return
  }
  addr.value = `${parts.host}:${parts.port}`
  token.value = parts.token
}

async function onSubmitForm(): Promise<void> {
  pasteError.value = ''
  const parsedAddr = validateAddr()
  const tokenOk = validateToken()
  const nameOk = validateName()
  if (parsedAddr === null || !tokenOk || !nameOk) return
  connectingTarget.value = addr.value.trim()
  const payload = {
    host: parsedAddr.host,
    port: parsedAddr.port,
    token: token.value.trim(),
    ...(saveChecked.value ? { name: hostName.value.trim(), save: true } : {}),
  }
  await startConnect(payload)
}

async function startConnect(payload: Parameters<typeof connect>[0]): Promise<void> {
  const session = dialogSession
  connectAttempted = true
  connectSettled = false
  panel.value = 'progress'
  try {
    const result = await connect(payload)
    // 对话框关闭之后才返回的回执属于上一次打开，不落到当前面板
    if (session !== dialogSession) return
    if (result.ok) return // 相位推送驱动 steps；connected 后「进入主机」可用
    applyFailure(result.failure, result.detail)
  } catch (e) {
    // 通道异常（无 IPC 等）：非协议闭集内失败，走通用文案（closed 档）
    if (session !== dialogSession) return
    applyFailure('closed', e instanceof Error ? e.message : String(e))
  } finally {
    if (session === dialogSession) connectSettled = true
  }
}

function onRetry(): void {
  if (failureKind.value === 'version-incompatible') return // 重连不可能收敛，不给重试
  if (presetRecord.value !== null) {
    void startConnect({ recordId: presetRecord.value.id })
    return
  }
  void onSubmitForm()
}

function onBackToForm(): void {
  if (presetRecord.value !== null) {
    // 存档直连没有表单可回：收对话框，管理入口已并列提供
    dismissConnectDialog()
    return
  }
  panel.value = 'form'
}

function onManageHosts(): void {
  dismissConnectDialog()
  openSettings('remote-link')
}

/** 打开设置弹层指定分区（AppShell provide('openSettings')；侧栏入口的错误面板「管理远程主机」用。
 *  测试等未 provide 的环境回落 no-op——管理入口静默不可达等价于按钮缺失，不崩渲染） */
const openSettings = inject<(section?: string) => void>('openSettings', () => {})

/**
 * 不进入主机而收起对话框（表单取消 / 连接中取消 / 关闭钮 / Esc / 返回 / 管理主机）。本次
 * 打开发起的连接尚未返回（握手在途）或已连上时同时断开——否则收起的只是界面，连接照常
 * 进行，成功后仍迁移重载。判据只看本次打开发起的连接：已连着另一台主机时打开对话框再
 * 取消，不动那条既有连接。断开与 connect 在 main 侧同一条串行队列：在途握手先收敛
 * （成功或超时），断开排在其后生效。
 */
function dismissConnectDialog(): void {
  const linkLive = connectAttempted && (!connectSettled || !TERMINAL_PHASES.has(status.value.phase))
  closeConnectDialog()
  if (linkLive) void disconnect().catch((e: unknown) => { toastError(toErrorMessage(e)) })
}

function onOpenChange(open: boolean): void {
  if (!open) dismissConnectDialog()
}
</script>
