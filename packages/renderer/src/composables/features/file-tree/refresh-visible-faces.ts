/**
 * refresh-visible-faces —— 补偿边沿统一入口（realtime-file-refresh E17 / F8 / F9）。
 *
 * 职责（单一变化原因「用户动作边沿 → 可见面补偿重拉」）：
 * - 可见面注册表：组件挂载即登记该面（树 / 预览 / git 面板），卸载即注销——**注册项存在 =
 *   该面有可见消费者**（F8：非可见 session 分区不订阅不刷新；无注册项的面不可被补偿边沿刷新）。
 * - 统一入口 `refreshVisibleFaces(sid)`：只对自身 sid 等于入参的已注册可见面各重拉一次
 *   （face 绑定自身 sid 收口，双实例 / 多 pane 不跨 session 透传；各面内部复用自身的尾随
 *   重拉原语，本模块不重发 RPC）。切 session 边沿由 pre-flush watcher 触发时，后代组件
 *   props 尚未传播、其 face.getSid() 仍报旧 sid——本轮被跳过的面在渲染 flush 微任务后
 *   复评一次（仍要求 getSid() === sid，双身份隔离不破；零 timer）。
 * - 边沿：
 *   ① 窗口 focus / document visibilitychange→visible —— 模块级 refCount 监听（AGENTS.md 规则 2：
 *      多实例防重复注册；首个面注册安装、末个面注销拆除），隐藏态不拉；
 *   ② drawer 打开 / 切 tab —— `setupDrawerCompensationEdge`（PanelContainer 装配）；
 *   ③ 切换 session —— 挂载在常驻的 git 状态实例（useGitStatus）的 sid watcher 经统一入口触发
 *      （单面板下该实例常驻且跟随 focusedSessionId）；「挂载 / 切回」边沿由各面各自补一次
 *      （FileView 重新挂载时刷新展开中目录）。
 * - 零 timer（ADR-0190）：全部触发都是用户动作事件边沿，不建周期重扫；「折叠后再展开」不在此列
 *   （展开已加载目录复用缓存是既有性能约定，F9 显式排除）。
 * - 失焦 / 隐藏期间：`refreshVisibleFaces` 直接返回（不可见面不后台刷新，P4 的 hidden 语义）。
 * - 单面失败不阻断其他面（逐面 try/catch + warn）。
 */
import { watch } from 'vue'
import { sanitizeLogValue } from '@taiji/shared'

/** 一个可见面的补偿刷新契约：`getSid` 绑定该面自身 session（同时用于 focus 边沿解析与
 *  刷新匹配）；`refresh(sid)` 仅在 face.getSid() === sid 时调用。 */
export interface VisibleFace { // oe-exempt:20261216:framework:类型契约先行——可见面注册表契约，树/预览/git 三面实现 + 单测替身消费
  getSid: () => string | null | undefined
  refresh: (sid: string) => void
}

/**
 * 已注册可见面集合（模块级，refCount 生命周期：树 FileView / 预览 DetailPane / git useGitStatus）。
 * taste:allow-no-data-owner W24-EX-C（非 GUI 数据技术结构，登记表 §4 ⑧ 已补登）：补偿边沿统一入口的可见面注册表与监听安装标记（模块级 refCount 基建，非 GUI 数据）
 */
const faces = new Set<VisibleFace>()
let listenersInstalled = false

function isDocumentVisible(): boolean {
  return typeof document === 'undefined' || document.visibilityState === 'visible'
}

function refreshFace(face: VisibleFace, sid: string): void {
  try {
    face.refresh(sid)
  } catch (e) {
    // best-effort：单面失败不阻断其余面（设计降级行为 = 逐面隔离 + warn）；失败面由下一动作边沿再补拉
    console.warn(`[refreshVisibleFaces] 可见面刷新失败（已继续其余面）sid=${sanitizeLogValue(sid)}:`, e)
  }
}

/** 渲染 flush 后的复评：面仍须在册且 sid 已收敛到入参才刷新（双身份隔离 / 注销硬门禁）。 */
function refreshLaggingFace(face: VisibleFace, sid: string): void {
  if (!faces.has(face)) return
  if (face.getSid() !== sid) return
  refreshFace(face, sid)
}

/**
 * 统一补偿入口：对当前可见 sid 的全部已注册面各重拉一次。
 * 窗口隐藏 / 失焦（visibilityState ≠ visible）时不拉（F8：非可见面不后台刷新）。
 */
export function refreshVisibleFaces(sid: string | null | undefined): void {
  if (!sid || !isDocumentVisible()) return
  const lagging: VisibleFace[] = []
  for (const face of [...faces]) {
    // [prune-adversarial wave2 P3-9] face 绑定自身 sid：只刷新匹配 sid 的面（F8 非可见分区
    // 不后台刷新；跨 session 透传会刷到非可见面的分区）
    if (face.getSid() !== sid) {
      lagging.push(face)
      continue
    }
    refreshFace(face, sid)
  }
  if (lagging.length === 0) return
  // [prune-adversarial wave3 P5-1] 切 session 边沿由常驻 useGitStatus 的 pre-flush watcher
  // 触发：此刻后代组件（DrawerPanel→DetailPane / 文件树 / 文档面板）的 props.sessionId 尚未
  // 传播，face.getSid() 仍返回旧 sid → 门禁会跳过这些面（已加载预览 tab 不重读）。渲染 flush
  // 是当前微任务，结束后 props 已收敛；对**本轮被跳过**的面再复评一次——仍要求 getSid() ===
  // sid（双身份隔离不破，异 sid 面不会跨 session 透传）。零 timer：用的是渲染传播顺序而非时间窗。
  queueMicrotask(() => {
    if (!isDocumentVisible()) return
    for (const face of lagging) {
      refreshLaggingFace(face, sid)
    }
  })
}

/** focus / visibilitychange 边沿：收集在册面的 distinct sid（单面板一个、多实例多个），各走统一入口一次。 */
function onCompensationEdge(): void {
  if (!isDocumentVisible()) return
  const sids = new Set<string>()
  for (const face of faces) {
    const sid = face.getSid()
    if (sid) sids.add(sid)
  }
  for (const sid of sids) refreshVisibleFaces(sid)
}

function installListenersIfNeeded(): void {
  if (listenersInstalled || typeof window === 'undefined') return
  listenersInstalled = true
  window.addEventListener('focus', onCompensationEdge)
  document.addEventListener('visibilitychange', onCompensationEdge)
}

function releaseListenersIfIdle(): void {
  if (!listenersInstalled || faces.size > 0) return
  listenersInstalled = false
  window.removeEventListener('focus', onCompensationEdge)
  document.removeEventListener('visibilitychange', onCompensationEdge)
}

/**
 * 登记一个可见面；返回注销函数（调用方挂 onScopeDispose / onBeforeUnmount）。
 * 首个面注册安装 focus / visibilitychange 监听，末个面注销拆除（refCount）。
 */
export function registerVisibleFace(face: VisibleFace): () => void {
  faces.add(face)
  installListenersIfNeeded()
  return () => {
    faces.delete(face)
    releaseListenersIfIdle()
  }
}

export interface DrawerCompensationSources { // oe-exempt:20261216:framework:类型契约先行——抽屉边沿依赖源契约，PanelContainer 装配 + 单测替身消费
  sid: () => string | null
  isOpen: () => boolean
  activeTab: () => string
}

/**
 * 抽屉打开 / 切 tab 补偿边沿（F9）：同一 session 内 drawer 从关到开或 activeTab 变化 → 统一入口
 * 重拉当前可见面一次。切 session 时分区控制态（isOpen / activeTab）随 focusedSessionId 跳变不算
 * drawer 边沿——session 切换边沿由 useGitStatus 的 sid watcher 统一驱动（避免同一边沿两次重拉）。
 * flush 缺省（pre）：打开瞬间 drawer 内容组件尚未挂载，预览面的重拉由 DetailPane 挂载边沿的
 * 预加载 tab 判定承担（避免刚注入的初始加载 tab 被补拉重读）。
 */
export function setupDrawerCompensationEdge(sources: DrawerCompensationSources): void {
  watch(
    () => [sources.isOpen(), sources.activeTab(), sources.sid()] as const,
    ([open, tab, sid], [wasOpen, wasTab, wasSid]) => {
      if (!sid || sid !== wasSid) return
      if (!open) return
      if (wasOpen && tab === wasTab) return
      refreshVisibleFaces(sid)
    },
  )
}

/** 测试专用：清空注册表并拆除监听（跨用例隔离）。 */
export function __resetVisibleFacesForTest(): void {
  faces.clear()
  releaseListenersIfIdle()
}
