/**
 * overlay 协同层 —— 模块级公开 API（display-containers §7.1 浮层协调）。
 *
 * 单例换内容（§6.5）：openOverlay 开新内容 = 替换 current（isOpen 保持开）；
 * closeOverlay 关浮层并复位 current（§7.4 发起会话删除级联同语义）。
 *
 * 载荷校验（边界防御，契约用例覆盖）：载荷关键字段为空串/非有限值 = no-op
 * （不改开合态——无效内容不进浮层，调用方（renderer controller）已有同口径检查）。
 *
 * 入口语义分立（§6.4）：workflow 专属直达入口 openWorkflowVizOverlay 在 renderer（workflow-viz-overlay）；
 * core 侧统一入口 = openOverlayWorkspace(sessionId, target)（overlay 重构：先写 workspace 目标
 * tab 再 openOverlay）。容器扩展点统一（§6.4/§6.8）：openOverlayContent(contentId, sessionId, params?)
 * 通用寻址入口（内置 scheduler/workflow 走 openOverlayWorkspace，插件走 plugin 载体）
 * + closeOverlayForSession 级联判据落本文件。
 */
import { overlayControl, getOverlayControlState } from './state'
import type { OverlayContent, OverlayKind } from './types'
import { openRunTab, openCanvasTab, openArtifactTab, switchL1, resetWorkspace, getWorkspaceState } from './workspace'
import type { ArtifactKey } from '@zhushanwen/extension-protocol'

/**
 * 内置内容类型词表（与 @taiji/shared OverlayContentKind / domain/drawer OVERLAY_REGISTRY
 * 对账——registry 单测锚定成员序一致；satisfies 保证词表漂移编译期报错）。
 * openOverlayContent 的寻址分派依据：命中 = 内置（scheduler 可组装、workflow 凭 runId
 * 走参数化通道），未命中 = 插件声明 id（§6.8 载体）。
 */
const BUILTIN_OVERLAY_KINDS = ['browser', 'workflow', 'scheduler', 'canvas', 'artifact'] as const satisfies readonly OverlayKind[]

/** 内置词表中 openOverlayContent 不可寻址的成员（载荷需专属参数，走专属入口）。
 *  D2 起 workflow 凭 params.runId 出表（参数化通道 + 专属入口并存）；canvas 与 browser
 *  维持排除（canvasId / url 无声明方会传，本设计零需求方）。 */
const BUILTIN_ADDRESSABLE_EXCLUDED = BUILTIN_OVERLAY_KINDS.filter((k) => k !== 'scheduler' && k !== 'workflow')

/** 载荷有效性判据（workspace:sessionId 非空 / browser:url+sessionId 非空 /
 * [只读兼容] legacy workflow:sessionId+runId 均非空 / scheduler:sessionId 非空 /
 * canvas:canvasId+sessionId 均非空 / plugin:contentId+sessionId 均非空——§6.8 插件载体，sessionId 由宿主注入） */
function isValidContent(content: OverlayContent): boolean {
  if (content.kind === 'workspace') {
    return content.payload.sessionId.trim() !== ''
  }
  if (content.kind === 'browser') {
    return content.payload.url.trim() !== '' && content.payload.sessionId.trim() !== ''
  }
  if (content.kind === 'scheduler') {
    return content.payload.sessionId.trim() !== ''
  }
  if (content.kind === 'canvas') {
    return content.payload.canvasId.trim() !== '' && content.payload.sessionId.trim() !== ''
  }
  if (content.kind === 'artifact') {
    return content.payload.sessionId.trim() !== '' && content.payload.artifactId.trim() !== ''
  }
  if (content.kind === 'plugin') {
    return content.payload.contentId.trim() !== '' && content.payload.sessionId.trim() !== ''
  }
  return content.payload.sessionId.trim() !== '' && content.payload.runId.trim() !== ''
}

/**
 * 打开浮层（或换内容）：校验通过 → current=content + isOpen=true。
 * 已开态调用 = 单例换内容（不先关后开，视口不闪断）。无效载荷 no-op（保持原态）。
 */
export function openOverlay(content: OverlayContent): void {
  if (!isValidContent(content)) return
  overlayControl.open(content)
}

/** 关闭浮层：isOpen=false 且 current 复位 null（关浮层复位不变量） */
export function closeOverlay(): void {
  overlayControl.close()
}

/**
 * 打开浮层浏览器页（URL 注入链，§7.4/§6.8：markdown 链接 / agent 消息里的 localhost URL
 * → openBrowser → 浮层壳 + BrowserPane）。
 *
 * @param url 要打开的 URL（localhost/127.0.0.1 默认进浮层，判定在 MarkdownRenderer ⑤路，§11-3）
 * @param sessionId 发起会话（点击链接所在会话）：view 键 + 会话删除级联 + 显示谓词事实源
 *
 * 已开态调用 = 单例换内容（换 URL/换会话直接换载荷）；无效载荷 no-op（openOverlay 校验）。
 */
export function openBrowser(url: string, sessionId: string): void {
  openOverlay({ kind: 'browser', payload: { url, sessionId } })
}

/** workspace 目标（openOverlayWorkspace 的寻址形态；api.md「挂点」节契约）：
 * workflow 凭 runId 定位实例 tab / scheduler 落固定任务列表 tab / canvas 凭 canvasId
 * （title 可选——自动唤起广播无 name 先占位后补名的入口形态）。 */
export type OverlayWorkspaceTarget =
  | { kind: 'workflow'; runId: string }
  | { kind: 'scheduler' }
  | { kind: 'canvas'; canvasId: string; title?: string }

/**
 * 打开（或换到）会话工作区浮层（overlay 重构统一入口）：先写 workspace 目标 tab，
 * 再 openOverlay（workspace 载荷）——顺序契约（spec §6.1：写入先于开合，开合 watch
 * 读到的 workspace 已就位）。
 *
 * 跨会话语义：workspace.sessionId 与入参不同 = 以新会话重建 workspace（旧 tab 集/per-run
 * 状态全部丢弃，不打 closedByUser——该打标归 renderer 关闭通道）。
 *
 * 已开态同会话调用 = 写目标 tab（已存在则激活）+ 单例换内容（isOpen 保持开）。
 * 无效入参（sessionId 空白 / workflow 缺 runId / canvas 缺 canvasId）warn + no-op。
 */
export function openOverlayWorkspace(sessionId: string, target: OverlayWorkspaceTarget): void {
  if (sessionId.trim() === '') {
    console.warn(
      `[overlay] openOverlayWorkspace: sessionId 空白（no-op）——workspace 归属会话是 tab/per-run 状态的分区键`,
    )
    return
  }
  if (
    (target.kind === 'workflow' && target.runId.trim() === '') ||
    (target.kind === 'canvas' && target.canvasId.trim() === '')
  ) {
    console.warn(
      `[overlay] openOverlayWorkspace: target ${target.kind} 缺寻址键（${target.kind === 'workflow' ? 'runId' : 'canvasId'} 空白，no-op）`,
    )
    return
  }
  const ws = getWorkspaceState()
  if (ws.sessionId !== sessionId) resetWorkspace(sessionId)
  if (target.kind === 'workflow') openRunTab(target.runId)
  else if (target.kind === 'scheduler') switchL1('scheduler')
  else openCanvasTab(target.canvasId, target.title)
  openOverlay({ kind: 'workspace', payload: { sessionId } })
}

/**
 * 打开浮层定时任务面板（[兼容入口] scheduler 整合进浮层一级 tab——overlay 重构后委托
 * openOverlayWorkspace：写 workspace（L1=scheduler，固定「任务列表」tab）而非 legacy
 * scheduler 载荷；renderer openSchedulerTab 经本函数或直调 openOverlayWorkspace 等价）。
 *
 * @param sessionId 面板数据所属会话（workspace 归属键；per-session 分区键）
 *
 * 已开态调用 = 单例换内容；无效载荷 no-op（openOverlayWorkspace 校验）。
 */
/**
 * 打开评审台浮层（唯一入口；单例换内容）：写 workspace l1='artifact' + artifactKey 再
 * openOverlay({kind:'artifact', payload:key})。无效载荷（空 sessionId / artifactId）no-op。
 */
export function openArtifactOverlay(key: ArtifactKey, sessionId?: string): void {
  const owner = sessionId ?? key.sessionId
  if (owner.trim() === '' || key.sessionId.trim() === '' || key.artifactId.trim() === '') {
    console.warn('[overlay] openArtifactOverlay: invalid ArtifactKey (no-op)')
    return
  }
  const ws = getWorkspaceState()
  if (ws.sessionId !== owner) resetWorkspace(owner)
  openArtifactTab({ ...key, sessionId: owner })
  openOverlay({ kind: 'artifact', payload: { ...key, sessionId: owner } })
}

export function openSchedulerOverlay(sessionId: string): void {
  openOverlayWorkspace(sessionId, { kind: 'scheduler' })
}

/**
 * 打开浮层问题解决画布 tab（[兼容入口] canvas 整合进浮层一级 tab——overlay 重构后委托
 * openOverlayWorkspace：写 workspace（L1=canvas，画布详情 tab，已存在则激活/不存在新建）
 * 而非 legacy canvas 载荷；renderer openCanvasTab 两参必填且幂等语义不变）。
 *
 * @param canvasId  画布 id（托盘列表 / 程序化直达打开的唯一寻址键）
 * @param sessionId 画布归属会话 id（创建会话）
 *
 * 已开态调用 = 单例换内容（同会话换画布 tab）；无效载荷 no-op（openOverlayWorkspace 校验）。
 */
export function openCanvasOverlay(canvasId: string, sessionId: string): void {
  openOverlayWorkspace(sessionId, { kind: 'canvas', canvasId })
}

/**
 * 会话删除级联（§6.8/§11.1-2 统一判据）：删除的是浮层当前内容的归属会话 → 关浮层；
 * 其它会话被删不动浮层。判据：workspace 内容按 workspace.sessionId（= payload.sessionId，
 * openOverlayWorkspace 同参写入）；browser/plugin（及只读兼容的 legacy 载荷）按
 * payload.sessionId（kind 不参与）。取代按 kind 分派的级联编排；per-kind 级联函数
 * （closeBrowserOverlayForSession）保留为专属 hook 的既有入口，行为收敛为本判据的
 * kind 收窄子集。[overlay 重构] closeCanvasOverlayForSession 已删除（canvas kind 只读兼容、
 * 无生产调用——画布级联由本函数 workspace 判据承载）。
 */
export function closeOverlayForSession(sessionId: string): void {
  const cur = getOverlayControlState().current
  if (cur === null) return
  const ownedSessionId = cur.kind === 'workspace' ? getWorkspaceState().sessionId : cur.payload.sessionId
  if (ownedSessionId === sessionId) closeOverlay()
}

/**
 * 打开浮层内容（§6.4「请求宿主打开容器」原语的浮层落点协调函数）：contentId 全局寻址。
 *
 * - 内置内容类型词表成员（overlay 重构后现行写入面）：scheduler/workflow 走
 *   openOverlayWorkspace（先写 workspace 目标 tab 再开层；workflow 凭 params.runId
 *   定位实例 tab，骨架由实例页挂载加载——core 不经注入桥直写）；缺 runId 时
 *   warn + no-op。browser/canvas 的载荷需专属参数（url / canvasId），各有专属入口
 *   （openBrowser / openCanvasOverlay），不经本通道——命中时 warn + no-op（不静默）。
 * - 其余 contentId = 插件声明 id（§6.12 命名空间形态）：走 §6.8 插件载体
 *   {kind:'plugin', payload:{contentId, sessionId}}。sessionId 由宿主在执行打开时注入
 *   当前会话（插件不传，避免自报不一致），同时是会话删除级联的唯一判据；scope:'global'
 *   的内容不参与级联（豁免由导航执行器的声明校验层裁决——domain 不查注册表）。
 *
 * 已开态调用 = 单例换内容；无效载荷 no-op（openOverlay/openOverlayWorkspace 校验）。
 * 声明存在性与可打开性校验归导航执行器（§6.4 先校验后动作）——本函数是校验通过后的
 * 写入端，不查注册表（core domain 不依赖 extension-host）。
 */
export function openOverlayContent(
  contentId: string,
  sessionId: string,
  params?: Record<string, string | number | boolean>,
): void {
  if (contentId === 'scheduler') {
    openOverlayWorkspace(sessionId, { kind: 'scheduler' })
    return
  }
  if (contentId === 'workflow') {
    // overlay 重构参数化分支：runId 在场 → 直写 workspace 实例 tab（骨架由实例页挂载
    // 加载，不经注入桥）；缺 runId = 载荷不完整，warn + no-op。
    const runId = params?.runId
    if (typeof runId === 'string' && runId.trim() !== '') {
      openOverlayWorkspace(sessionId, { kind: 'workflow', runId })
      return
    }
    console.warn(
      `[overlay] openOverlayContent: 内置内容 'workflow' 需 params.runId 定位 run（no-op）——导航声明带 runId（KNOWN_PARAMS_KEYS_BY_PLACEMENT['overlay.content']）或走专属入口 openWorkflowVizOverlay`,
    )
    return
  }
  if ((BUILTIN_ADDRESSABLE_EXCLUDED as readonly string[]).includes(contentId)) {
    console.warn(
      `[overlay] openOverlayContent: 内置内容 '${contentId}' 的载荷需专属参数（browser:url / canvas:canvasId），不经本通道打开（no-op）——改走专属入口 openBrowser / openCanvasOverlay`,
    )
    return
  }
  openOverlay({ kind: 'plugin', payload: { contentId, sessionId } })
}

/**
 * 会话删除级联（§7.4 发起会话删除的浮层终态）：删除的是浮层当前 browser 内容的发起
 * 会话 → 关浮层（overlay 态复位）；**其它会话被删不动浮层**（条件式语义，对齐 workflow
 * 先例 closeWorkflowVizOverlayForSession；S5 反向断言防过宽清场）。
 * view 销毁归 SessionCleanupHooks.browserDestroy（browserDestroy IPC），本函数只做 UI 关闭编排。
 */
export function closeBrowserOverlayForSession(sessionId: string): void {
  const cur = getOverlayControlState().current
  if (cur?.kind === 'browser' && cur.payload.sessionId === sessionId) closeOverlay()
}

/** 仅测试用：复位开合态（测试隔离）。生产代码禁止调用。 */
export function _resetOverlayForTest(): void {
  overlayControl.close()
}
