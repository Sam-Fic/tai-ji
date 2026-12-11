<!--
  远程访问 · 连接入口区（desktop-remote-connect M2 §2.1/§2.2，对照原型屏 2）：值是主角——
  连接串与手机链接用等宽字体直显，不设「本机身份」「访问令牌」标签。行序 = 地址下拉
  （候选 >1 才渲染，Tailscale 排前由 main 枚举保证）→ 连接串行（掩码/显示/复制连接串）
  → 保留句「另一台电脑：设置 → 远程连接 → 粘贴」→ 手机访问行（链接 + 复制链接 + 二维码
  按需展开 + 轮换令牌）。纯展示 + 本地交互态，不持 IPC 状态：轮换动作经 rotate 事件回
  父层（ServerSection）编排，token 变化经 props 流入自动重渲染。
-->
<template>
  <div class="flex flex-col">
    <!-- 空态：无 LAN 候选（runtime 未运行/重启中）——不产死链接 -->
    <p
      v-if="info.urls.length === 0"
      class="px-[6px] py-[8px] text-[length:var(--text-sm)] text-[color:var(--neutral-fg-2)]"
      data-testid="remote-access-no-urls"
    >
      {{ t('settings.remoteConnection.noUrls') }}
    </p>

    <template v-else>
      <!-- 地址行（候选 >1 才渲染下拉，§2.2；Tailscale 项带后缀标注）。
           下拉项与触发器显示 host:port（去 scheme：原型值形态 100.101.3.7:3210（Tailscale），
           scheme 占宽会截断 Tailscale 标注，且与连接串行的 host:port 两种写法并存）；
           option value 仍是完整 url。SelectItemText 的 textContent 即 SelectValue
           触发器显示文本。选中 Tailscale 时行内提示使用前提（§2.2 保留句之二）。 -->
      <div v-if="info.urls.length > 1" class="flex min-h-[44px] items-center gap-[16px] px-[6px] py-[10px]">
        <span class="shrink-0 text-[length:var(--text-base)] font-semibold text-neutral-fg">{{ t('settings.remoteConnection.addressLabel') }}</span>
        <Select :model-value="selectedUrl" @update:model-value="(v) => (selectedUrl = String(v))">
          <SelectTrigger class="w-[320px] font-mono" :aria-label="t('settings.remoteConnection.addressLabel')" data-testid="remote-access-url-select">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem v-for="entry in info.urls" :key="entry.url" :value="entry.url">
              {{ entry.kind === 'tailscale' ? `${urlDisplay(entry.url)}${t('settings.remoteConnection.tailscaleSuffix')}` : urlDisplay(entry.url) }}
            </SelectItem>
          </SelectContent>
        </Select>
        <span
          v-if="selectedKind === 'tailscale'"
          class="min-w-0 flex-1 truncate text-[length:var(--text-xs)] text-[color:var(--neutral-fg-2)]"
          data-testid="remote-access-tailscale-hint"
        >{{ t('settings.remoteConnection.tailscaleSelectedHint') }}</span>
      </div>
      <!-- 单 Tailscale 候选：无下拉，使用前提独占一行（信息不随下拉缺席而丢失） -->
      <p
        v-else-if="selectedKind === 'tailscale'"
        class="px-[6px] py-[8px] text-[length:var(--text-xs)] text-[color:var(--neutral-fg-2)]"
        data-testid="remote-access-tailscale-hint"
      >{{ t('settings.remoteConnection.tailscaleSelectedHint') }}</p>

      <!-- 连接串行：等宽直显 taiji-connect://<选中地址>/<token>（formatConnectionString
           SSOT 拼接），默认 token 掩码，「显示」展开全串，「复制连接串」恒复制全串 -->
      <div class="flex min-h-[40px] items-center gap-[12px] border-t border-hairline px-[6px] py-[4px]">
        <span
          class="min-w-0 flex-1 truncate font-mono text-[length:var(--text-sm)] text-neutral-fg"
          data-testid="remote-access-conn-string"
        >{{ connStringDisplay }}</span>
        <Button
          variant="ghost"
          class="h-[28px] flex-none px-[8px] text-[length:var(--text-sm)] text-neutral-mid hover:text-neutral-fg"
          data-testid="remote-access-toggle-shown"
          @click="shown = !shown"
        >
          {{ shown ? t('settings.remoteConnection.hideLabel') : t('settings.remoteConnection.showLabel') }}
        </Button>
        <Button
          variant="secondary"
          class="h-[28px] flex-none px-[10px] text-[length:var(--text-sm)] [&_svg]:size-[13px]"
          :data-testid="copied === 'conn-string' ? 'remote-access-copied-string' : 'remote-access-copy-string'"
          @click="onCopyString"
        >
          <component :is="copied === 'conn-string' ? Check : Copy" />
          {{ copied === 'conn-string' ? t('settings.remoteConnection.copied') : t('settings.remoteConnection.copyString') }}
        </Button>
      </div>

      <!-- §2.2 保留句之一：连接串下的粘贴指引 -->
      <p
        class="px-[6px] pb-[4px] pt-[6px] text-[length:var(--text-xs)] text-[color:var(--neutral-fg-2)]"
        data-testid="remote-access-paste-hint"
      >{{ t('settings.remoteConnection.entryHint') }}</p>

      <!-- 手机访问行：链接（token 掩码显示，复制恒全串）+ 复制链接 + 二维码按需展开 + 轮换令牌 -->
      <div class="flex min-h-[40px] items-center gap-[12px] border-t border-hairline px-[6px] py-[4px]">
        <span class="shrink-0 text-[length:var(--text-base)] font-semibold text-neutral-fg">{{ t('settings.remoteConnection.mobileLabel') }}</span>
        <span
          class="min-w-0 flex-1 truncate font-mono text-[length:var(--text-sm)] text-[color:var(--neutral-fg-2)]"
          data-testid="remote-access-mobile-url"
        >{{ mobileUrlDisplay }}</span>
        <Button
          variant="ghost"
          class="h-[28px] flex-none px-[8px] text-[length:var(--text-sm)] text-neutral-mid hover:text-neutral-fg [&_svg]:size-[13px]"
          :data-testid="copied === 'mobile-url' ? 'remote-access-copied' : 'remote-access-copy'"
          @click="onCopyMobileUrl"
        >
          <component :is="copied === 'mobile-url' ? Check : Copy" />
          {{ copied === 'mobile-url' ? t('settings.remoteConnection.copied') : t('settings.remoteConnection.copyLink') }}
        </Button>
        <Button
          variant="ghost"
          class="h-[28px] flex-none px-[8px] text-[length:var(--text-sm)] text-neutral-mid hover:text-neutral-fg [&_svg]:size-[13px]"
          :data-testid="qrOpen ? 'remote-access-qr-open' : 'remote-access-qr-toggle'"
          @click="qrOpen = !qrOpen"
        >
          <component :is="qrOpen ? ChevronUp : QrCode" />
          {{ t('settings.remoteConnection.qrToggle') }}
        </Button>
        <Button
          variant="ghost"
          class="h-[28px] flex-none px-[8px] text-[length:var(--text-sm)] text-neutral-mid hover:text-neutral-fg [&_svg]:size-[13px]"
          :disabled="rotating"
          data-testid="remote-access-rotate"
          @click="emit('rotate')"
        >
          <Loader2 v-if="rotating" class="animate-spin" />
          <RefreshCw v-else />
          {{ t('settings.remoteConnection.rotate') }}
        </Button>
      </div>

      <!-- 二维码（按需展开，不默认展开 §2.2）：qrcode toDataURL 自绘 img，不引 vue 包装依赖；
           生成失败/在途渲染占位提示。二维码底白 = 内容语义色例外条款（点阵黑白是内容本身） -->
      <div v-if="qrOpen" class="border-t border-hairline px-[6px] py-[10px]" data-testid="remote-access-qr-wrap">
        <div class="h-[132px] w-[132px] rounded-sm bg-white p-[8px]" :aria-label="t('settings.remoteConnection.qrAlt')">
          <img
            v-if="qrDataUrl"
            :src="qrDataUrl"
            :alt="t('settings.remoteConnection.qrAlt')"
            class="block size-full"
            data-testid="remote-access-qr"
          >
          <div v-else class="flex size-full items-center justify-center" data-testid="remote-access-qr-placeholder">
            <p class="text-center text-[length:var(--text-2xs)] leading-[1.55] text-[color:var(--neutral-fg-2)]">
              {{ t('settings.remoteConnection.qrFailed') }}
            </p>
          </div>
        </div>
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Check, ChevronUp, Copy, Loader2, QrCode, RefreshCw } from '@lucide/vue'
import QRCode from 'qrcode'
import { Button } from '@/components/ui/button'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { useCopy } from '@/composables/useCopy'
import { formatConnectionString } from '@taiji/shared'
import type { RemoteAccessInfo } from '@taiji/shared'

const props = defineProps<{
  info: RemoteAccessInfo
  /** 轮换 IPC 在途（父层编排态透传：按钮禁用 + spinner） */
  rotating?: boolean
}>()

const emit = defineEmits<{ rotate: [] }>()

const { t } = useI18n()
const { copied, copy } = useCopy()

/** 当前展示的地址候选（默认首个；urls 变化后失效时回落首个——数组已按 Tailscale 优先排序） */
const selectedUrl = ref('')

watch(
  () => props.info.urls,
  (urls) => {
    if (!urls.some((entry) => entry.url === selectedUrl.value)) selectedUrl.value = urls[0]?.url ?? ''
  },
  { immediate: true },
)

/** 选中候选的地址类型（lan 兜底：selectedUrl 未命中时按局域网形态渲染，不显示 Tailscale 提示） */
const selectedKind = computed(() =>
  props.info.urls.find((entry) => entry.url === selectedUrl.value)?.kind ?? 'lan',
)

/** url 候选（`http://<ip>:<port>`）→ 连接串部件（host/port 分离，供 formatConnectionString） */
const selectedParts = computed(() => {
  const m = /^http:\/\/([^/:]+):(\d+)$/.exec(selectedUrl.value)
  return m ? { host: m[1], port: Number(m[2]) } : null
})

/** 下拉项与触发器显示文本 = host:port（去 scheme；value 仍完整 url，见地址行注释） */
function urlDisplay(url: string): string {
  return url.replace(/^http:\/\//, '')
}

/** token 掩码档位（原型口径：前 4 + … + 后 4；长度 ≤ 头尾之和时全长掩码——掩码只在不全显场景渲染） */
const MASK_HEAD_CHARS = 4
const MASK_TAIL_CHARS = 4

/** token 掩码（原型口径：前 4 + … + 后 4） */
function maskToken(token: string): string {
  return token.length > MASK_HEAD_CHARS + MASK_TAIL_CHARS
    ? `${token.slice(0, MASK_HEAD_CHARS)}…${token.slice(-MASK_TAIL_CHARS)}`
    : '…'
}

/** 连接串全串（SSOT 拼接；token 段在串尾唯一出现，掩码替换以它为锚） */
const connString = computed(() => {
  const parts = selectedParts.value
  return parts && props.info.token
    ? formatConnectionString({ host: parts.host, port: parts.port, token: props.info.token })
    : ''
})

const shown = ref(false)
const connStringDisplay = computed(() =>
  connString.value === '' || shown.value
    ? connString.value
    : connString.value.replace(props.info.token, maskToken(props.info.token)),
)

/** 手机链接全串（`http://<地址>/?token=<token>`；显示恒掩码，复制恒全串——token 段唯一） */
const mobileUrl = computed(() =>
  selectedUrl.value && props.info.token ? `${selectedUrl.value}/?token=${props.info.token}` : '',
)
const mobileUrlDisplay = computed(() =>
  mobileUrl.value === '' ? '' : mobileUrl.value.replace(props.info.token, maskToken(props.info.token)),
)

function onCopyString(): void {
  if (connString.value) copy(connString.value, 'conn-string')
}

function onCopyMobileUrl(): void {
  if (mobileUrl.value) copy(mobileUrl.value, 'mobile-url')
}

/** 二维码 data URL（生成失败/在途置空渲染占位提示块——文案引导复制链接兜底，不阻塞链接/复制通路） */
const qrOpen = ref(false)
const qrDataUrl = ref('')

/**
 * QR 生成序号（竞态检查）：fullUrl 快速切换（轮换 token / 换地址）时多代生成并发在途，
 * toDataURL 异步返回乱序——旧一代慢返回不得覆盖新一代结果，每代 await 后比对序号。
 */
let qrSeq = 0

watch(mobileUrl, async (url) => {
  const seq = ++qrSeq
  if (!url) {
    qrDataUrl.value = ''
    return
  }
  try {
    const dataUrl = await QRCode.toDataURL(url, { width: 280, margin: 1 })
    if (seq !== qrSeq) return
    qrDataUrl.value = dataUrl
  } catch (e) {
    // 降级占位不变：生成失败不阻断链接/复制通路，warn 留排障依据（QR 空白时可归因）
    console.warn('[remote-access] QRCode.toDataURL failed:', e)
    if (seq !== qrSeq) return
    qrDataUrl.value = ''
  }
}, { immediate: true })
</script>
