<template>
  <!-- 非连接态分四种展示：
       - waiting-runtime：logo + 「正在启动 runtime」+ 重试按钮（已请求目标快照未获得，
         §6.8——无连接可发起，与「连接中」显式区分，避免「转圈但根本没在连」误导；
         重试 = 主动重拉一次目标快照，F1-13：supervisor 广播不重播，初始拉取失败 + 广播
         已错发形态下原实现只剩应用重载一条恢复路径）
       - connecting/disconnected/reconnecting：logo + 「连接中…」（过渡屏）
       - restarting：logo + 「runtime 重启中…」（崩溃自动恢复，主进程在拉起新实例）
       - failed：logo + 错误提示 + 重试按钮（自动重启用尽，需用户手动触发）
       连接后渲染 AppShell。 -->
  <div v-if="connectionState !== 'connected'" class="connecting-screen grid h-screen w-screen place-items-center bg-bg">
    <div class="flex flex-col items-center gap-4">
      <TaijiLogo :size="48" class="text-accent" />
      <!-- runtime 重启中 -->
      <template v-if="connectionState === 'restarting'">
        <!-- [perf:animation] 2026-11 restarting 保留旋转（主进程重启是秒级真实推进态，且这是
            唯一指示「真的在重启」的信号）。旋转挂 HTML 包装层 + translateZ(0) 而非直接挂 SVG
            （Chromium 不合成 SVG transform；实测无提升 9.3% → translateZ(0) 2.7%）。 -->
        <span class="inline-flex size-4 items-center justify-center text-neutral-dim [transform:translateZ(0)]" aria-hidden="true">
          <Loader2 class="size-4 animate-spin" />
        </span>
        <span class="text-[12.5px] text-neutral-dim">{{ t('connection.restarting') }}</span>
      </template>
      <!-- 等待 runtime 启动（目标快照未获得——冷启动 dev 延迟编译期即此态，快照到达即转连接）。
           重试 = 主动重拉目标快照（非蛮重连）；拉取中禁用防连点，失败停留本态可再点。 -->
      <template v-else-if="connectionState === 'waiting-runtime'">
        <!-- [perf:animation] 2026-11 去掉转圈：本态可无限停留（等用户点重试），转圈在这一
            场景正是「看起来在连、其实没连」的误导源（见模板头注 §6.8）；静态记号由上方
            TaijiLogo 承担。 -->
        <span class="block size-1 rounded-full bg-neutral-dim opacity-60" aria-hidden="true" />
        <span class="text-[12.5px] text-neutral-dim">{{ t('connection.waitingRuntime') }}</span>
        <Button
          variant="default"
          size="sm"
          data-testid="waiting-retry-btn"
          :disabled="snapshotRetrying"
          @click="onRetrySnapshot"
        >
          {{ t('connection.retry') }}
        </Button>
      </template>
      <!-- runtime 重启用尽，需手动重试。runtimeStartError = 最近一次启动失败真因
           （RD-3#2：binary 缺失/端口占用等，main 经 runtime-error 推送/拉取兜底到达；
           通用 failed 文案保留为兜底，真因到达即补充显示） -->
      <template v-else-if="connectionState === 'failed'">
        <AlertCircle class="size-5 text-danger" />
        <span class="text-[12.5px] text-neutral-mid">{{ t('connection.failed') }}</span>
        <span
          v-if="runtimeStartError"
          data-testid="runtime-error-cause"
          class="max-w-[320px] text-center text-[11.5px] text-neutral-dim"
        >{{ t('connection.errorCause', { message: runtimeStartError }) }}</span>
        <!-- bootstrap 五步自身失败的真因（本地 cause 通道，与 runtimeStartError 登记清单通道分开显示） -->
        <span
          v-if="bootstrapError"
          data-testid="bootstrap-error-cause"
          class="max-w-[320px] text-center text-[11.5px] text-neutral-dim"
        >{{ t('connection.bootstrapErrorCause', { message: bootstrapError }) }}</span>
        <Button variant="default" size="sm" data-testid="runtime-retry-btn" @click="onRetry">
          {{ t('connection.retry') }}
        </Button>
      </template>
      <!-- 默认连接中（connecting/disconnected/reconnecting） -->
      <span v-else class="text-[12.5px] text-neutral-dim">{{ t('connection.connecting') }}</span>
    </div>
  </div>
  <template v-else>
    <!-- L0 Shell 挂载点。traffic light 安全区在 AsideRegion 内（padding-top:52px，spec §三）。 -->
    <AppShell />
  </template>
  <!-- Toast 通知：不再在根部固定挂载——ToastContainer 改 absolute 右上角锚定，挂载点
       收敛到 main-panel 内两分支（PanelContainer main-area（chat 主区）/ MainPanel
       settings 兜底），避免遮 composer 与 drawer。 -->
  <!-- RD-3#7：ToastContainer 上提根部——连接前（connecting/failed/restarting）也渲染，让启动期
       错误（如渲染异常 toast）有 UI 留痕。connected 态仍由 PanelContainer main-area / MainPanel
       内的挂载点承接（保持 drawer 感知定位、恒不遮 drawer），故此处仅非连接态挂载——两态均渲染、
       不双实例。 -->
  <PiSetupGuidance v-model="piGuidanceVisible" />
  <ToastContainer v-if="connectionState !== 'connected'" />
  <!-- 权限请求弹窗（全局，session 无关）：bridge bus plugin-permission-request 驱动 pending；
       transport 经 PERMISSION_TRANSPORT_KEY inject 调 WS approve/deny（main.ts provide）。 -->
  <PermissionRequestDialog :plugin-id="perm.pluginId" :permissions="perm.permissions" :pending="perm.pending" :error="perm.error" />
</template>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, provide, ref, watch } from 'vue'
import { Loader2, AlertCircle } from '@lucide/vue'
import { useI18n } from 'vue-i18n'
import TaijiLogo from '@/components/icons/TaijiLogo.vue'
import AppShell from '@/components/shell/AppShell.vue'
import PiSetupGuidance from '@/components/shell/PiSetupGuidance.vue'

import ToastContainer from '@/components/ui/ToastContainer.vue'
import { Button } from '@/components/ui/button'
import { useConnection } from '@/composables/useConnection'
import { registerModalSurface, isModalSurfaceId } from '@/composables/features/app/modal-surface-registry'
import { MODAL_SURFACE_REGISTRAR_KEY, type UiModalSurfaceRegistration } from '@taiji/ui'
import { useSidebar } from '@/composables/features/sidebar/useSidebar'
import { bootstrapSettingsCore } from '@/composables/shell/useSettingsShell'
import { usePermissionRequest } from '@/composables/shell/usePermissionRequest'
import { PermissionRequestDialog } from '@taiji/ui/extension-host'
import { useSettings, isDevMode, setFailed } from '@taiji/core'
import { bootstrap } from '@taiji/core/bootstrap'
import { resolvePlatform } from '@/platform/resolve-platform'
import { bindForkNoticeEffect } from '@/composables/effects/useForkNoticeEffect'
import { bindHandoffEffect } from '@/composables/effects/useHandoffEffect'
import { bindSessionStreamSync } from '@/composables/effects/useSessionStreamSync'
import { installInboundFrameGuard, uninstallInboundFrameGuard } from '@/composables/useInboundFrameGuard'
import { useToast } from '@/composables/useToast'
import { onRuntimeError, getRuntimeStartError } from '@/lib/ipc'
import { reportRuntimeStartError } from '@/boot/error-reporter'

// 应用挂载（onMounted bootstrap 第 2 步）即提交连接编排（mock 模式 200ms 直进 connected；真 runtime 走端口发现）。
// settings 域核心初始化（transport + 订阅注册）必须在 WS 连接前完成：
// AppShell 仅在 connected 后渲染，若订阅注册留在 AppShell setup 会晚于 sendInitialState 首推 →
// 首条 model.list / config.defaults 丢失 → settingsStore.models / defaultModel 永空
// （模型选择器下拉空 + landing 按钮文案空，[HISTORICAL] 2026-08-05）。platform 注入归
// main.ts resolvePlatform()（setup 期 settings init 消费点先于 onMounted）。
bootstrapSettingsCore()

const { t, locale } = useI18n()
const piGuidanceVisible = ref(true)
const { error: toastError } = useToast()
// 窗口标题随语言切换：太极（zh）/ TaiJi（en）。index.html 的 <title> 是渲染前的 fallback。
// dev 模式加「 - dev」后缀，与打包版并存时窗口标题可区分（renderer 加载前的初始 title
// 由 window-factory 设 'TaiJi dev'，此处接管后保持一致后缀）。
watch(locale, () => {
  document.title = t('app.title') + (isDevMode() ? ' - dev' : '')
}, { immediate: true })
const { state: connectionState, teardown, retryRuntime, retrySnapshot } = useConnection()
// RD-3#2：runtime 启动失败真因（binary 缺失/端口占用等）。此前 main 发 runtime-error
// 全仓零消费——启动失败用户只能干等 60s 后看到通用 failed，真因永不可见。
// 挂点选 App.vue 而非 core 编排：① failed 屏（真因显示位）就在本组件；② 状态转移
// （置 failed 短路徒劳重连）归 core use-connection（经 ConnectionPorts 消费同一事件），
// 本组件只管显示 + 登记清单，两层各司其职。推送 + 拉取双通道：boot 竞态下 main whenReady
// 发事件早于本组件挂载，webContents.send 静默丢失——拉取兜底对齐「时序竞争必须主动
// 拉取」既有规则。connected 即清（陈旧真因不再显示）。
const runtimeStartError = ref<string | null>(null)
let removeRuntimeErrorListener: (() => void) | null = null
// bootstrap 五步自身失败（initConnection 等步骤 reject）的真因：只上 failed 屏（本地 cause），
// 不进 runtimeStartError 通道（该通道语义 = runtime 启动失败登记清单，混用污染归因）。
const bootstrapError = ref<string | null>(null)

/** 记录真因 + 写入登记清单（幂等：同因去重；空消息丢弃）。状态转移归 core，本组件不置态 */
function handleRuntimeStartError(message: string): void {
  if (!message || runtimeStartError.value === message) return
  runtimeStartError.value = message
  reportRuntimeStartError(message)
}
removeRuntimeErrorListener = onRuntimeError((err) => handleRuntimeStartError(err?.message ?? ''))
// 拉取兜底：推送可能早于上面的订阅安装（boot 竞态），挂载编排后主动问一次 main 侧
// 最近一次启动失败原因（无 IPC / 无失败记录返回 null，no-op）
void getRuntimeStartError().then((message) => {
  if (message) handleRuntimeStartError(message)
})
// 启动编排（#1/#3）：连接建立后自动进 new-task landing（首次）或恢复最近 session。
// 五步 bootstrap（onMounted）第 2 步 initConnection 提交连接编排——resolve = 编排已提交
// 而非 connected（connectWs 异步握手不等待，D2 裁决②）；state==='connected' 是「连接成功」
// 唯一可靠信号——watch 它触发 onConnected，appBootstrapped 检查保证 HMR/重连幂等。
const { onConnected } = useSidebar()
// settings 订阅的 dispose（HMR/App 卸载销毁）+ models 兜底拉取（防订阅时序竞态）。
// 订阅注册在 bootstrapSettingsCore（上见），此处只持有 dispose/refreshModels 句柄。
const { dispose: disposeSettings, refreshModels, refreshQuotaPresets } = useSettings()
// RV1+RV2：fork 反馈行 + 后台分支通知全局订阅（session.forkNotice 广播 → transient feed；
// useForkBranchNotify diff 分支状态 → 状态变化反馈行）。App setup 是全局 effect 作用域，
// onScopeDispose 随 App 卸载退订（单实例，与 events.onGlobalType 范式一致）。
bindForkNoticeEffect()
// fast-handoff：订阅 session.handoffComplete 广播 → 刷新列表 + 跳转新 session（源 session
// handingOff 复位经 session.occupancy 帧第四维承担，裁决表行——本订阅不写状态）。
// 与 bindForkNoticeEffect 同范式（effect 层订阅，非 useChat switch）。onScopeDispose 随 App 卸载退订。
bindHandoffEffect()
// session 全量事件订阅编排：watch sessionStore.list，added → ensureStreamSubscription，removed → disposeSession。
// 对齐派生态视野（isGenerating 由消息实体 per-session 惰性派生，D-3），消除惰性订阅盲区（非交互 session 终态事件丢失 → 侧栏卡 running）。
// flush:'sync' 保证 appendSession 同 tick 建订阅（fork-ask 路径 send 前订阅就绪）。onScopeDispose 随 App 卸载退订。
bindSessionStreamSync()
// 队列状态帧派生视图的清理由 core 侧 per-session 键控承担（disposeSession / 测试 reset 双清理点，
// ADR-0049）；App 层不挂任何队列单例。

// 模态表面注册桥装配（§6.7）：@taiji/ui 包内表面宿主（SearchModal / CompanionBand /
// primitives 弹层族）不能反向依赖 renderer 注册表——根组件 provide 注册函数，ui 侧
// inject 自注册（层级方向与未装配降级语义见 @taiji/ui modal-surface-registrar.ts）。
// 未登记 id 抛错（与 registerModalSurface 登记红线同源，fail-fast 暴露漏登记）。
provide(MODAL_SURFACE_REGISTRAR_KEY, (registration: UiModalSurfaceRegistration): (() => void) => {
  const { surface, key, isOpen, rect } = registration
  if (!isModalSurfaceId(surface)) {
    throw new Error(`modal-surface-registry: 未登记的表面 id '${surface}'——先在 manifest.ts 登记（§6.7 完备性判据）`)
  }
  return registerModalSurface({ surface, key, isOpen, rect })
})
// 入站超界帧检查消费编排（crash-forensics-and-watchdog §3.3 D8）：模块级单例（状态源在
// core ws-client），幂等安装一次——丢帧上报 + 终止阀静态提示态派生视图 + 切走切回重试订阅。
// App setup 顶层装配（与 bindForkNoticeEffect 同区），teardown 在 onBeforeUnmount 配对；
// 提示条由 Panel.vue 会话视图承接（InboundFrameDroppedNotice）。
installInboundFrameGuard()
// permissionRequest 全局弹窗状态（bus plugin-permission-request 驱动，session 无关）。
// App 根挂载 PermissionRequestDialog，复用 ExtensionHost bridge 的 bus 单例。
const perm = usePermissionRequest()
// 五步启动编排（core bootstrap：providePlatform → initConnection → restoreSessions →
// registerMountPoints → scanContributions）。ES1 最小 catch：任一步 reject 上抛在此可见
// （错误不静默），connected 驱动的视图初始化走下方 watch（bootstrap 不等待 connected）。
// tc 设计 §5.2 第三条（bootstrap 步骤失败）：catch 内 setFailed 置 failed 终止态 →
// 上方 failed 分支渲染降级 UI（错误提示 + 重试按钮）。不置则 connectionState 停在
// connecting，UI 永卡「连接中…」且无重试入口。
onMounted(() => {
  void bootstrap({ platform: resolvePlatform() }).catch((err) => {
    console.error('[App] bootstrap failed', err)
    // 真因上屏（err.message 提取，非 Error 值也可见），failed 屏不再只有通用文案
    bootstrapError.value = err instanceof Error ? err.message : String(err)
    setFailed()
  })
})
// [W8 → connection-datasync-ssot §6.4] onConnected 已收敛为启动编排触发壳：首次 connected
// → initApp（注册命令 + 等 project 域首次落定进落地页）；重连边沿的数据刷新（workspace/
// sessions/project 域重拉 + extension/subagent/workflow/liveState/history 辅助刷新）由 core
// 域同步器（connection-edge-sync）在 connected 边沿自动触发，不经本 watch——重连时 initApp
// 幂等跳过，域同步器独立承载刷新。
watch(connectionState, (s) => {
  if (s === 'connected') {
    // RD-3#2：连接成功即清除启动失败真因（陈旧原因不再出现在后续 failed 屏）
    runtimeStartError.value = null
    bootstrapError.value = null
    void onConnected()
    // 兜底：连接后主动拉一次 models 与 quota presets（对齐 refreshProviders 范式，防订阅时序竞态未来回归）。
    // mock 平台 WS 桩仅 ping/pong 不回 reply → pending 65s 超时，跳过避免 boot 卡顿。
    if (import.meta.env.VITE_MOCK !== 'true') {
      void refreshModels()
      void refreshQuotaPresets()
    }
  }
})

/** 用户点击「重试」：委托 IPC runtime-restart → 主进程 supervisor.restartRuntime。
 *  重启成功后 supervisor 广播 runtime-port，onRuntimePort 监听自动重连 → 回到 connected。
 *  IPC 失败时 toast 可见反馈（含「重试」恢复动作）——failed 态停留是诚实的，但请求失败必须出声。 */
function onRetry(): void {
  retryRuntime().catch((err: unknown) => {
    toastError(t('connection.restartRequestFailed', { message: err instanceof Error ? err.message : String(err) }))
  })
}

// waiting 态重试的拉取进行中标记（按钮禁用数据源，防连点触发并发重拉）
const snapshotRetrying = ref(false)
/** waiting 态用户点击「重试」：主动重拉目标快照（core retrySnapshot，与 init 首连同一
 *  快照裁决入口）。拉取中禁用按钮；重拉失败核心停留 waiting-runtime（不转 failed——
 *  failed 语义属连接控制器裁决表），按钮恢复可再点。core 侧拉取容错不抛错，finally
 *  复位为防御性配对（异常路径不留死禁用钮）。 */
async function onRetrySnapshot(): Promise<void> {
  if (snapshotRetrying.value) return
  snapshotRetrying.value = true
  try {
    await retrySnapshot()
  } finally {
    snapshotRetrying.value = false
  }
}

onBeforeUnmount(() => {
  teardown()
  // RD-3#2：runtime-error 订阅随 App 卸载退订（与 setup 顶层安装配对，HMR/测试卸载后
  // 重挂可再次安装，不留残留 listener）
  removeRuntimeErrorListener?.()
  removeRuntimeErrorListener = null
  // 入站检查消费编排解绑（与 setup 顶层 installInboundFrameGuard 配对：HMR/测试卸载后
  // 重挂可再次安装；core 侧监听与 focus watch 不留残留）。
  uninstallInboundFrameGuard()
  // settings 订阅随 App 卸载销毁（HMR/测试场景）。不断在 AppShell unmount（断连）时销毁——
  // 订阅跨断重连常驻（global handler 存于模块级 Map，重连后 dispatcher 复用，无需重注册）。
  disposeSettings()
})
</script>

