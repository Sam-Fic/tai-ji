import { createApp } from 'vue'
import { createPinia } from 'pinia'
// katex CSS 不在此全局引入（D10 渲染链下沉）：katex/dist/katex.min.css 随 ui 渲染模块
// （@taiji/ui/features/chat/markdown）模块内 import，桌面壳 import 渲染链即构造性获得。
import i18n from './i18n'
import App from './App.vue'
import {
  isRemoteProxyMode,
  provideDevMode,
  setArtifactPreviewPorts,
  setImageCacheWritePort,
  setImageSourceModeProbe,
  setImageSourceReadPort,
} from '@taiji/core'
import { getOverlayControlState, getWorkspaceState, openArtifactOverlay } from '@taiji/core/domain/overlay'
import { resolvePlatform } from './platform/resolve-platform'
import { initExtensionHostBridge, getExtensionBus } from './composables/shell/useExtensionHostBridge'
import { initPermissionRequest } from './composables/shell/usePermissionRequest'
import { installRendererErrorReporting } from './boot/error-reporter'
import { installResizeObserverProbe } from './boot/resize-observer-probe'
import { installHiddenAnimationPause } from './boot/hidden-animation-pause'
import { installHeapObserver } from './boot/heap-observer'
import { deriveCanvasOverlaySnapshot, registerCanvasOverlayBridge } from './composables/use-canvas-sync'
import { openCanvasTab } from './components/panel/workflow-viz/overlay/workflow-viz-overlay'
import { getArtifactCachePutPort, getArtifactLoopbackUrlPort, getArtifactPreviewReadPort, getDataDir, getImageCacheWritePort, getImageSourceReadPort } from './lib/ipc'
import { setArtifactRendererUrlPort, setArtifactRendererContentPort, setArtifactRendererMediaUrlPort, setArtifactOverlayOpener, setArtifactBenchPathOpener, ensureBuiltinArtifactRenderers } from '@taiji/ui/features/artifact'
import { resolveArtifactPreviewUrl, readArtifactSource, resolveImageSrc } from '@taiji/core/domain/chat'
import { artifactsRelPathOf } from '@taiji/shared'
import { registerVidOwnerResolver } from '@taiji/shared'
import { useWorkflowStore } from './stores/workflow'
import './styles/bundled-fonts'
import './style.css'

// dev 模式注入（core headless 化，audit §15.6）：core 不能读 import.meta.env，
// 由壳启动时注入 dev 标志（chat effects/store 诊断日志据此开关）
provideDevMode(Boolean(import.meta.env.DEV))

// [HISTORICAL] 2026-08-04 bootstrap 时序：platform 注入必须先于连接编排（useConnection.init）。
// 原注入点在 AppShell setup（useSettingsShell），但 AppShell 仅在连接成功后渲染（App.vue v-if）——
// core ws-client.connect 第一步 getPlatform() fail-fast 需要 platform → 死锁（永远「连接中」）。
// 时序约束现由 bootstrap await 链结构化保证（首步 providePlatform 先于第 2 步 initConnection，
// App.vue onMounted 触发）；main.ts 早期注入保留是 setup 期消费点防线：App.vue setup 的
// settings init（settings-lifecycle getSystem(getPlatform().storage)）先于 onMounted 执行，
// HMR 场景也依赖 platform 已注入。分叉唯一装配点 = resolvePlatform()（VITE_MOCK 三元，memoized）。
resolvePlatform()

// [D6-⑨ u7 / MF-7] 图片落盘 write port 显式装配：core image-cache 编排层不再懒探测
// electronAPI（平台无关内核零 preload 依赖），生产装配点在此。必须在任何 hydrate/
// reconcile 发生前（hydrate 在连接建立 + session 切入后才跑，bootstrap 期注入必然先行）；
// web/mock 无 port → core 缺省 no-op（组件降级形态）。
setImageCacheWritePort(getImageCacheWritePort())

// [remote-host-parity E15/F18] 图片源解析器装配：读通道（file.readBinary/IfChanged WS RPC）
// + 远程模式判据（E19 快照 mode 读口，桌面目录浏览器枝消费口复用）。必须在任何显示消费点
// 解析前注入（bootstrap 期先行于对话流挂载）；web/mock 无 mode 判据注入 → 恒本地（解析器
// 直通，行为同改造前）。
setImageSourceReadPort(getImageSourceReadPort())
setImageSourceModeProbe(isRemoteProxyMode)

// [remote-host-parity E9/E10/F11] html 预览桌面缓存拉取链装配：readBinary（WS RPC，web/
// mock 同可用）+ cache-put / loopback-url（electronAPI 消费收敛 lib/ipc）。必须在任何
// 预览容器解析前注入（bootstrap 期先行于对话流挂载）；web/mock 无 IPC port → core 回
// unavailable，容器显式不可预览错误态（不静默挂载空 iframe）。
setArtifactPreviewPorts({
  read: getArtifactPreviewReadPort(),
  cachePut: getArtifactCachePutPort(),
  loopbackUrl: getArtifactLoopbackUrlPort(),
})

// artifact 评审台装配（渲染器 URL 端口 + 打开端口 + 卡片按钮端口 + 内置 html/deck 注册）
ensureBuiltinArtifactRenderers()
// ADR-0141 getSessionArtifactsDir 公式的 renderer 镜像：`${dataDir}/ext-sessions/<sid>/artifacts/<entry 相对路径>`。
// shared paths.ts 是 Node-only 模块（shared getDataDir 打包态 pi 进程直接 throw），禁入浏览器 bundle，
// 故此处保持手拼；段名字面量一致性由 scripts/check-artifact-dir-formula-sync.mjs 对拍机检守护。
function artifactEntryAbsPath(dataDir: string, sessionId: string, artifactId: string): string {
  const prefix = `${sessionId}/`
  const relPath = artifactId.startsWith(prefix) ? artifactId.slice(prefix.length) : artifactId
  return `${dataDir.replace(/\/$/, '')}/ext-sessions/${sessionId}/artifacts/${relPath}`
}
// A10：revision（内容摘要串）→ 稳定正整数（FNV-1a 32 位）。同 revision 同数——
// resolveArtifactPreviewUrl 的完成缓存与 in-flight 键因此能命中复用（原先全局自增序号使
// 键恒新，缓存与去重永不生效）；revision 变（内容变）= 新数 → 重拉。仅作 cache-buster 与
// 缓存键，不引入浏览器侧缓存（loopback no-store 语义不动）。
const FNV_OFFSET_BASIS = 0x811c9dc5
const FNV_PRIME = 0x01000193
function revisionNumberOf(rev: string): number {
  let h = FNV_OFFSET_BASIS
  for (let i = 0; i < rev.length; i++) {
    h ^= rev.charCodeAt(i)
    h = Math.imul(h, FNV_PRIME)
  }
  return h >>> 0
}
setArtifactRendererUrlPort(async (artifact, revision, loadId) => {
  const dataDir = await getDataDir()
  if (!dataDir) return { ok: false, reason: 'unavailable' }
  const absPath = artifactEntryAbsPath(dataDir, artifact.sessionId, artifact.artifactId)
  const res = await resolveArtifactPreviewUrl(artifact.sessionId, absPath, revisionNumberOf(revision))
  if (!res.ok) return { ok: false, reason: res.reason }
  const sep = res.url.includes('?') ? '&' : '?'
  return {
    ok: true,
    url: `${res.url}${sep}bridge=1&revision=${encodeURIComponent(revision)}&loadId=${encodeURIComponent(loadId)}`,
  }
})
setArtifactRendererContentPort(async (artifact) => {
  const dataDir = await getDataDir()
  if (!dataDir) return { ok: false, reason: 'unavailable' }
  const absPath = artifactEntryAbsPath(dataDir, artifact.sessionId, artifact.artifactId)
  try {
    const { content } = await readArtifactSource(artifact.sessionId, absPath)
    return { ok: true, content }
  } catch (e) {
    const reason = (e as { reason?: string }).reason
    return { ok: false, reason: reason ?? 'read_failed' }
  }
})
setArtifactRendererMediaUrlPort(async (artifact) => {
  const dataDir = await getDataDir()
  if (!dataDir) return { ok: false, reason: 'unavailable' }
  const absPath = artifactEntryAbsPath(dataDir, artifact.sessionId, artifact.artifactId)
  // image-source-resolver：本地模式直通 local-file://（img-src CSP 白名单）；远程模式经客户端缓存
  const url = await resolveImageSrc(artifact.sessionId, absPath)
  if (!url) return { ok: false, reason: 'unavailable' }
  return { ok: true, url }
})
setArtifactOverlayOpener((key, sessionId) => openArtifactOverlay(key, sessionId))
setArtifactBenchPathOpener((sessionId, absPath) => {
  const rel = artifactsRelPathOf(absPath, sessionId)
  if (!rel) return
  openArtifactOverlay({ sessionId, providerId: 'file', artifactId: `${sessionId}/${rel}` }, sessionId)
})

// canvas 自动唤起桥装配（problem-solve-canvas §3.1(3)，u-canvas-store）：store/sync 不
// import overlay 模块，唤起动作与开合态读取经本注入缝接线——openCanvasTab（core 换内容
// + renderer tab 置位的直达入口）注入唤起通道，快照读 core 开合态单例（reactive 源，
// use-canvas-sync 的关闭打标 watch 依赖随读取建立）。
// canvas 自动唤起桥装配（problem-solve-canvas §3.1(3)，u-canvas-store；overlay 重构后
// 快照读 workspace）：store/sync 不读 overlay 模块，唤起动作与开合态读取经本注入缝接线
// ——openCanvasTab（core openOverlayWorkspace 委托入口）注入唤起通道；快照映射
// deriveCanvasOverlaySnapshot 读 core 开合态单例 + workspace 单例（reactive 源——
// use-canvas-sync 的关闭打标 watch 依赖随读取建立）：isOpen=current.kind==='workspace'
// 时映射 workspace.l1，canvasId = 激活画布 tab，sessionId = workspace.sessionId；
// 非 workspace 保持 current.kind。
registerCanvasOverlayBridge({
  openCanvas: openCanvasTab,
  snapshot: () => deriveCanvasOverlaySnapshot(getOverlayControlState(), getWorkspaceState()),
})

const app = createApp(App)
// 全局错误捕获三件套（D2）：errorHandler/window error/unhandledrejection
// → electronAPI.reportRendererLog → main 落盘 renderer-error-<date>.log（E3 教训：崩溃前零日志）。
// 必须在 mount 前安装（覆盖启动期错误）；自身零抛错，见 boot/error-reporter.ts。
installRendererErrorReporting(app)
// ResizeObserver 触发归因探针（dev-only，问题登记 docs/todo/resize-observer-loop-noise.md）：
// RO loop 告警无堆栈、帧边界派发不可归因，dev 下包装全局 RO 构造器，按注册点统计回调
// 频次，每 60s 窗 console.debug 输出 top 10；prod 经 import.meta.env.DEV 裁剪零执行。
// 须在 mount 前安装（组件里的 new ResizeObserver 才走包装后的全局构造器）。
installResizeObserverProbe()
installHiddenAnimationPause()
// ExtensionHost bridge 装配（audit §12.1）：WS plugin:* 消息 → bus → ViewHostStore →
// app.provide 注入 ui 组件数据源。须在 mount 前（provide 全局生效）。
initExtensionHostBridge(app)
// permissionRequest 闭环（audit §12.1）：订阅 bus plugin-permission-request → 驱动 Dialog →
// app.provide 真实 PermissionTransport（转发 plugin.approvePermissions/denyPermissions WS 命令）。
// 须在 mount 前 provide（Dialog 经 inject 取 transport）；复用 ExtensionHost 同一 bus 单例。
initPermissionRequest(app, getExtensionBus())
app.use(createPinia())
app.use(i18n)

// renderer 堆可观测（fix-renderer-crash-recovery F5）：事件边界（session 切换完成 /
// session.history 加载完成 / 窗口重新聚焦）采一拍 V8 堆水位 + 状态画像，经
// diagnostics:heap-sample 上报，main 侧落 mainLogger + 供 render-process-gone 崩溃行
// lastHeapSample 取证。零定时器零轮询（ADR-0190）；须在 pinia 安装后调用（store 读取）。
installHeapObserver()

// vid RPC 门 owner 注入（shared vid-rpc-gate）：agentcall 两段式 vid 无归属命名空间，
// 门在 command 入口解析时经此反查归属主会话（workflow store 的 mainSessionId → vid 映射）。
// 懒解引用（反查在 RPC 调用时才执行，pinia 那时必已激活）；mock 模式不经 command 门，注册无副作用。
registerVidOwnerResolver((vid) => useWorkflowStore().findMainSessionIdByAgentCallVid(vid))

app.mount('#app')
