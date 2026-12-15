<script setup lang="ts">
// ConnectScreen —— 移动壳验身页（connect 路由态；remote-use-mobile-v2 §6.6 首屏三态 +
// §6.11 扫码连接链路的呈现层）。
//
// 三态分流（connection-view 状态机驱动，本组件只呈现不拥有连接态）：
// - connecting → 会话列表骨架（Skeleton 胶囊条）+ 连接中文案：mount 先于连接编排（§6.6
//   bootstrap 重排），首屏任意时点 #app 非空的载体
// - token-input → 验身入口（TokenInputView：扫码 URL ?token= 摄取 / 地址栏抹除 / 坏 token
//   不毁既有凭据的凭据三分支在 platform/connection-profile 既有装配层，提交重试经
//   submitRemoteToken）
// - failed → 连接异常关闭终态指引（重试按钮复用 retryConnection 编排骨架 + 提示行按
//   最近一次关闭码分流，见 failedHintI18nKey）
//
// 字号口径：本屏与 TokenInputView 的辅助文案走 Tailwind 固定字号（text-xs/text-sm，
// 不随 --m-font-scale 档位缩放）——验身页是「进入壳前的过渡屏」，文案短且无阅读密度
// 压力，固定字号为有意选择。壳内字号现状两套并存：设置屏与 Sheet 族走
// var(--m-text-*) 移动尺度层（随档缩放），会话/进行中/聊天三屏走 Tailwind 固定字号
// （不随档缩放）；是否统一收敛到移动尺度层待产品裁决。
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { Button, Skeleton } from '@taiji/ui'
import {
  failedHintI18nKey,
  retryConnection,
  retryInFlight,
  shellConnectionState,
  submitRemoteToken,
  tokenSubmit,
} from '../shell/connection-view'
import TokenInputView from '../shell/TokenInputView.vue'

const { t } = useI18n()

const isConnecting = computed(() => shellConnectionState.value === 'connecting')
const isTokenInput = computed(() => shellConnectionState.value === 'token-input')
const isFailed = computed(() => shellConnectionState.value === 'failed')

// 骨架行宽序列（首屏会话列表骨架形态：行高取 --m-row-h 档、宽交错——纯呈现数组）
const SKELETON_ROWS: ReadonlyArray<string> = ['w-3/4', 'w-full', 'w-5/6', 'w-2/3']

function onTokenSubmit(token: string): void {
  void submitRemoteToken(token)
}

function onRetry(): void {
  retryConnection().catch((e) => console.error('[connect-screen] retry failed:', e))
}
</script>

<template>
  <div class="flex min-h-0 flex-1 flex-col bg-bg" data-testid="connect-screen">
    <!-- 骨架 + 连接中（首屏默认态）：列表骨架行 + 状态文案（「连接中」可感知，非静默骨架） -->
    <div
      v-if="isConnecting"
      class="flex flex-1 flex-col gap-3 p-[var(--m-gutter)] pt-[var(--m-gutter)]"
      data-testid="shell-boot-skeleton"
    >
      <Skeleton class="h-6 w-40" data-testid="boot-skeleton-header" />
      <div
        v-for="(row, i) in SKELETON_ROWS"
        :key="i"
        class="flex min-h-[var(--m-row-h)] items-center rounded-lg border border-[var(--border)] bg-surface px-4"
        :data-testid="`boot-skeleton-row-${i}`"
      >
        <Skeleton :class="row" class="h-4" />
      </div>
      <p class="text-center text-xs text-neutral-mid" role="status" data-testid="shell-connecting-label">
        {{ t('mobile.connecting') }}
      </p>
    </div>

    <!-- 验身入口：token 输入（凭据缺失 / 验身失败的手动重试入口） -->
    <TokenInputView
      v-else-if="isTokenInput"
      :submitting="tokenSubmit.submitting"
      :error="tokenSubmit.error"
      @submit="onTokenSubmit"
    />

    <!-- failed：连接异常关闭终态，全屏接管必须给可行动指引（禁无限期「连接中」假态；
         容器独立 testid 不复用 boot 骨架：「failed 态无 connecting 视图」类断言依赖二者不撞名）。
         提示行按最近一次关闭码分流（1001 重启窗口 / 1008 主机关闭远程访问或凭据失效 /
         其余通用）；重试按钮复用 token 提交编排骨架（retryConnection），编排进行中禁用防连点 -->
    <div
      v-else-if="isFailed"
      class="flex flex-1 flex-col items-center justify-center gap-2"
      data-testid="shell-failed-screen"
    >
      <p class="text-sm text-neutral-fg" role="alert" data-testid="shell-failed">
        {{ t('mobile.connectionFailed') }}
      </p>
      <p class="px-8 text-center text-xs text-neutral-mid" data-testid="shell-failed-hint">
        {{ t(failedHintI18nKey) }}
      </p>
      <Button
        class="mt-2"
        :disabled="retryInFlight"
        data-testid="shell-failed-retry"
        @click="onRetry"
      >
        {{ t('mobile.retryConnection') }}
      </Button>
    </div>
  </div>
</template>
