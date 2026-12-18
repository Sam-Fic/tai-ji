/**
 * overlay workspace（会话工作区）状态机 —— overlay 重构（两层 tab 信息架构）的 core 单一权威。
 *
 * 职责边界（api.md「挂点」节契约）：**纯状态 + 转移**，无组件、无异步、无 RPC——
 * L1 三段（workflow/scheduler/canvas）、L2 每 L1 固定列表 tab + 可关闭实例/详情 tab、
 * 运行明细按需视图、per-run 右栏 tab 集与模型/思考单飞锁，全部只在本模块存取；
 * renderer 只展示与调用转移（消除渲染层模块级 tab 状态与 core 开关态双权威）。
 *
 * 生命周期语义（design.md F2/F18）：
 * - 关浮层 = 卸载清空：coordination 的 overlayControl.close / _resetOverlayControlForTest
 *   同步调 resetWorkspace('')（sessionId 空串 = 无归属清空态），不做跨开关持久化；
 * - 跨会话入口重建：openOverlayWorkspace 发现 sessionId 变化 → resetWorkspace(新 sid)
 *   丢弃旧 tab 集与 per-run 状态（closedByUser 打标归 renderer 关闭通道，core 不打标）；
 * - run 过期清理：removeRunTab 由 renderer 在 run 从 store 消失时调用，tab 与 per-run
 *   状态一并清除并按关闭规则回退。
 *
 * L2 tab 键词表（spec-v2 §6.1）：固定列表 tab = 'wf:list' / 'sch:list' / 'cv:list'
 * （每段恰一个、恒居首位、不可关闭）；run 实例 tab = `run:<runId>`；画布详情 tab =
 * `canvas:<canvasId>`（title 可先占位后补名——自动唤起广播无 name 用短 id 占位，
 * 列表到达后经 syncCanvasTabTitles 批量回补，不动 L1/activeKey）。键词表与窄化谓词是消费者单源
 * （Host 的 activeRunId、main.ts 画布桥的激活画布 tab 均经本模块派生函数读取）。
 */
import { reactive } from 'vue'
import type { ArtifactKey } from '@zhushanwen/extension-protocol'

// ── L1 / L2 词表与 tab 键 ───────────────────────────────────────────

/** L1 一级视角三段（与 workflow 壳标签条派生段集同域；workspace 是三类视角的承载状态） */
export type OverlayWorkspaceL1 = 'workflow' | 'scheduler' | 'canvas' | 'artifact'

/** workflow L1 固定列表 tab 键（「工作流列表」，不可关闭） */
export const WORKFLOW_LIST_TAB_KEY = 'wf:list'
/** scheduler L1 固定列表 tab 键（「任务列表」，不可关闭；该 L1 仅此一 tab——单一视图） */
export const SCHEDULER_LIST_TAB_KEY = 'sch:list'
/** canvas L1 固定列表 tab 键（「画布列表」，不可关闭） */
export const CANVAS_LIST_TAB_KEY = 'cv:list'
/** artifact L1 固定 tab 键（单固定视图，不可关闭） */
export const ARTIFACT_TAB_KEY = 'art:view'

/** run 实例 tab 键（键含 runId——同名脚本多个 run 的 tab 键天然互异） */
export function runTabKey(runId: string): string {
  return `run:${runId}`
}

/** 画布详情 tab 键 */
export function canvasTabKey(canvasId: string): string {
  return `canvas:${canvasId}`
}

/** workflow L2 tab：固定列表 tab | run 实例 tab */
export type OverlayWorkflowTab =
  | { key: typeof WORKFLOW_LIST_TAB_KEY }
  | { key: string; runId: string }

/** canvas L2 tab：固定列表 tab | 画布详情 tab（title = 画布名，先占位后补名） */
export type OverlayCanvasTab =
  | { key: typeof CANVAS_LIST_TAB_KEY }
  | { key: string; canvasId: string; title: string }

/** scheduler L2 tab：仅固定任务列表 tab（单一视图，无详情 tab——design.md G9） */
export type OverlaySchedulerTab = { key: typeof SCHEDULER_LIST_TAB_KEY }

/** artifact L2 tab：仅固定评审台 tab */
export type OverlayArtifactTab = { key: typeof ARTIFACT_TAB_KEY }

/** 三段 tab 的宽联合：壳层按动态 l1 取段时元素类型收拢为该联合，窄化谓词按联合入参 */
export type OverlayAnyTab = OverlayWorkflowTab | OverlayCanvasTab | OverlaySchedulerTab | OverlayArtifactTab

export function isRunTab(tab: OverlayAnyTab): tab is Extract<OverlayWorkflowTab, { runId: string }> {
  return 'runId' in tab
}

export function isCanvasDetailTab(tab: OverlayAnyTab): tab is Extract<OverlayCanvasTab, { canvasId: string }> {
  return 'canvasId' in tab
}

// ── 状态形状（api.md「挂点」节字段契约）────────────────────────────

/** L2 段（每 L1 一份）：tabs 恒以固定列表 tab 居首；activeKey 恒指向段内现存 tab */
export interface OverlayWorkspaceL2Segment<T> { // oe-exempt:20261217:framework:workspace 数据形状契约（类型契约先行，消费面 = renderer 壳容器）
  tabs: T[]
  activeKey: string
}

/** per-run 右栏对话栏状态（每 run 独立保存——切 run 再回保留；收起不清 tab 集） */
export interface OverlayAgentPanelState { // oe-exempt:20261217:framework:workspace 数据形状契约（类型契约先行，消费面 = renderer 右栏受控容器）
  /** 已打开实例 tab 集（AgentTabContent 虚拟 id），顺序 = 打开序（左邻回退依据） */
  tabs: string[]
  /** 激活实例 tab；null = 无激活（收起或全关） */
  activeId: string | null
  /** 右栏开合（收起不清 tab 集） */
  open: boolean
}

/** 会话工作区状态（overlay 重构单一权威；api.md「挂点」节字段契约） */
export interface OverlayWorkspaceState { // oe-exempt:20261217:framework:workspace 数据形状契约（类型契约先行，消费面 = renderer 壳容器 + main 画布桥）
  /** 工作区归属会话（内容数据归属键；空串 = 清空态——浮层已关） */
  sessionId: string
  l1: OverlayWorkspaceL1
  l2: {
    workflow: OverlayWorkspaceL2Segment<OverlayWorkflowTab>
    scheduler: OverlayWorkspaceL2Segment<OverlaySchedulerTab>
    canvas: OverlayWorkspaceL2Segment<OverlayCanvasTab>
    artifact: OverlayWorkspaceL2Segment<OverlayArtifactTab>
  }
  /** artifact L1 当前承载的 ArtifactKey（overlay 保留最后已知 key；tombstone 形态依赖） */
  artifactKey: ArtifactKey | null
  /** 实例页视图：DAG 全宽 | 运行明细展开 */
  detailMode: 'dag' | 'detail'
  /** 运行明细子视图：实例 trace | 事件流 | 时间线 */
  detailTab: 'trace' | 'events' | 'timeline'
  /** per-run 右栏对话栏状态（键 = runId） */
  agentByRun: Record<string, OverlayAgentPanelState>
  /** per-run 模型切换单飞锁（true = 切换在途；回执终态才解除） */
  modelSwitchingByRun: Record<string, boolean>
  /** per-run 思考等级切换单飞锁（true = 切换在途；回执终态才解除） */
  thinkingSwitchingByRun: Record<string, boolean>
}

/** 短 id 长度（画布 tab 占位标题 / 同名消歧追加的短 runId 共用档位） */
export const SHORT_ID_LENGTH = 8

/** 短 id（占位标题与消歧尾缀；仅展示用，不作寻址键） */
export function shortId(value: string): string {
  return value.slice(0, SHORT_ID_LENGTH)
}

/**
 * 工作流实例 tab 标题消歧（design.md F1：scriptName · slug，slug 同追加短 runId）。
 *
 * @param target 目标 run 的标题素材（scriptName 必填；slug 可缺省）
 * @param siblings 当前已开 run tab 的标题素材（同名同 slug 判定域；不含自身亦可比对，
 *   同 runId 的兄弟记录不参与重名判定）
 * @returns `scriptName`（无 slug）/ `scriptName · slug`（slug 唯一）/
 *   `scriptName · slug · <短 runId>`（同名同 slug 极端重名）；scriptName 空白兜底短 runId
 *   （防空白标题——防未定义数据渲染）。
 */
export function resolveRunTabTitle(
  target: { scriptName: string; slug?: string | null; runId: string },
  siblings?: ReadonlyArray<{ scriptName: string; slug?: string | null; runId: string }>,
): string {
  const name = target.scriptName.trim()
  if (name === '') return shortId(target.runId)
  const slug = (target.slug ?? '').trim()
  if (slug === '') return name
  const duplicate = (siblings ?? []).some(
    (s) =>
      s.runId !== target.runId &&
      s.scriptName.trim() === name &&
      (s.slug ?? '').trim() === slug,
  )
  return duplicate ? `${name} · ${slug} · ${shortId(target.runId)}` : `${name} · ${slug}`
}

// ── 状态机构造与单例 ───────────────────────────────────────────────

/** 初始工作区（指定会话；三段 L2 各持固定列表 tab 且激活固定 tab）。模块内私有——
 *  唯一入口是 resetWorkspace（单例就地重建），仓内无外部创建面。 */
function createWorkspaceState(sessionId: string): OverlayWorkspaceState {
  return {
    sessionId,
    l1: 'workflow',
    l2: {
      workflow: { tabs: [{ key: WORKFLOW_LIST_TAB_KEY }], activeKey: WORKFLOW_LIST_TAB_KEY },
      scheduler: { tabs: [{ key: SCHEDULER_LIST_TAB_KEY }], activeKey: SCHEDULER_LIST_TAB_KEY },
      canvas: { tabs: [{ key: CANVAS_LIST_TAB_KEY }], activeKey: CANVAS_LIST_TAB_KEY },
      artifact: { tabs: [{ key: ARTIFACT_TAB_KEY }], activeKey: ARTIFACT_TAB_KEY },
    },
    artifactKey: null,
    detailMode: 'dag',
    detailTab: 'trace',
    agentByRun: {},
    modelSwitchingByRun: {},
    thinkingSwitchingByRun: {},
  }
}

/**
 * 工作区状态（模块级单例，全局一份——与 overlayState 开合态同构的 core 权威；taste:allow-no-data-owner
 * 同 W24-EX-B 模块级单例 UI 瞬态豁免形态）。sessionId 空串 = 清空态（浮层已关）。
 */
const workspaceState = reactive<OverlayWorkspaceState>(createWorkspaceState(''))

/** 读取工作区状态（reactive 单例对象本身；renderer 壳容器 / main 画布桥读取用）。
 *  写入只经本模块转移函数（直写会绕过关闭回退与 per-run 清理不变量）。 */
export function getWorkspaceState(): OverlayWorkspaceState {
  return workspaceState
}

/** 就地复位为指定会话的初始工作区（单例对象身份不变——消费方持引用不失效）。
 *  sessionId 传 '' = 清空态（关浮层卸载清空）；传新会话 id = 跨会话重建（旧 tab 集丢弃）。 */
export function resetWorkspace(sessionId: string): void {
  const fresh = createWorkspaceState(sessionId)
  workspaceState.sessionId = fresh.sessionId
  workspaceState.l1 = fresh.l1
  workspaceState.l2.workflow = fresh.l2.workflow
  workspaceState.l2.scheduler = fresh.l2.scheduler
  workspaceState.l2.canvas = fresh.l2.canvas
  workspaceState.l2.artifact = fresh.l2.artifact
  workspaceState.artifactKey = fresh.artifactKey
  workspaceState.detailMode = fresh.detailMode
  workspaceState.detailTab = fresh.detailTab
  for (const key of Object.keys(workspaceState.agentByRun)) delete workspaceState.agentByRun[key]
  Object.assign(workspaceState.agentByRun, fresh.agentByRun)
  for (const key of Object.keys(workspaceState.modelSwitchingByRun)) delete workspaceState.modelSwitchingByRun[key]
  Object.assign(workspaceState.modelSwitchingByRun, fresh.modelSwitchingByRun)
  for (const key of Object.keys(workspaceState.thinkingSwitchingByRun)) delete workspaceState.thinkingSwitchingByRun[key]
  Object.assign(workspaceState.thinkingSwitchingByRun, fresh.thinkingSwitchingByRun)
}

// ── 内部工具 ───────────────────────────────────────────────────────

function isNotBlank(value: string): boolean {
  return value.trim() !== ''
}

/** 当前 L1 对应的 L2 段 */
function segmentOf(l1: OverlayWorkspaceL1): OverlayWorkspaceL2Segment<OverlayWorkflowTab> | OverlayWorkspaceL2Segment<OverlaySchedulerTab> | OverlayWorkspaceL2Segment<OverlayCanvasTab> | OverlayWorkspaceL2Segment<OverlayArtifactTab> {
  return workspaceState.l2[l1]
}

/**
 * 段内关闭（关闭回退规则，design.md F1/T1）：关激活 tab 落左邻，无左邻落右邻，
 * 再落固定列表 tab（段首恒为固定 tab，故左邻恒存在——链条为全序兜底）；关非激活 tab
 * 激活不变。固定列表 tab（段首）逻辑拒绝（返回 false，调用侧 warn）。
 */
function closeInSegment(
  seg: { tabs: Array<{ key: string }>; activeKey: string },
  key: string,
): boolean {
  const idx = seg.tabs.findIndex((tab) => tab.key === key)
  if (idx === -1) return false
  if (idx === 0) return false
  const wasActive = seg.activeKey === key
  seg.tabs.splice(idx, 1)
  if (wasActive) {
    const left = seg.tabs[idx - 1]
    const right = seg.tabs[idx]
    const fixed = seg.tabs[0]
    seg.activeKey = left?.key ?? right?.key ?? fixed?.key ?? ''
  }
  return true
}

function warnFixedTabClose(key: string): void {
  console.warn(
    `[overlay-workspace] 固定列表 tab '${key}' 不可关闭（no-op）——固定 tab 不渲染关闭钮，程序误调在此拦截`,
  )
}

// ── 转移函数（api.md「挂点」节转移清单）───────────────────────────

/** 切 L1 一级视角（各段 L2 独立记忆——切走再切回保留 activeKey） */
export function switchL1(l1: OverlayWorkspaceL1): void {
  workspaceState.l1 = l1
}

/** 切当前 L1 的 L2 tab；未知 tab 位 no-op（不产生幽灵激活） */
export function switchL2(key: string): void {
  const seg = segmentOf(workspaceState.l1)
  if (!seg.tabs.some((tab) => tab.key === key)) return
  seg.activeKey = key
}

/** 打开（或激活）workflow run 实例 tab：切 L1=workflow + 新建激活/已存在仅激活（幂等） */
export function openRunTab(runId: string): void {
  if (!isNotBlank(runId)) return
  workspaceState.l1 = 'workflow'
  const seg = workspaceState.l2.workflow
  const key = runTabKey(runId)
  if (!seg.tabs.some((tab) => tab.key === key)) seg.tabs.push({ key, runId })
  seg.activeKey = key
}

/** 关闭当前 L1 段内 tab（关闭回退规则见 closeInSegment；固定 tab warn + no-op） */
export function closeTab(key: string): void {
  const seg = segmentOf(workspaceState.l1)
  if (seg.tabs.some((tab) => tab.key === key) && seg.tabs.findIndex((tab) => tab.key === key) === 0) {
    warnFixedTabClose(key)
    return
  }
  closeInSegment(seg, key)
}

/**
 * run 过期清理（design.md F2：run 从 store 消失 → tab 移除并按关闭规则回退）：
 * tab 与 per-run 右栏/单飞锁状态一并清除；run 不在 tab 集 = no-op（过期竞态下重复清理合法）。
 */
export function removeRunTab(runId: string): void {
  const seg = workspaceState.l2.workflow
  closeInSegment(seg, runTabKey(runId))
  delete workspaceState.agentByRun[runId]
  delete workspaceState.modelSwitchingByRun[runId]
  delete workspaceState.thinkingSwitchingByRun[runId]
}

/**
 * 打开（或激活）画布详情 tab：切 L1=canvas + 新建激活/已存在仅激活（幂等——托盘行 /
 * 自动唤起 / 补名共用入口）。title 规则（design.md F16）：新建无 title 用短 id 占位；
 * 已有 tab 带非空 title 且不同 → 补名（列表/get 返回后的回补通道）；无 title 不覆盖已有名。
 */
export function openCanvasTab(canvasId: string, title?: string): void {
  if (!isNotBlank(canvasId)) return
  workspaceState.l1 = 'canvas'
  const seg = workspaceState.l2.canvas
  const key = canvasTabKey(canvasId)
  const existing = seg.tabs.find((tab) => tab.key === key)
  if (existing !== undefined && isCanvasDetailTab(existing)) {
    if (isNotBlank(title ?? '') && existing.title !== (title ?? '').trim()) {
      existing.title = (title ?? '').trim()
    }
  } else {
    const resolvedTitle = isNotBlank(title ?? '') ? (title ?? '').trim() : shortId(canvasId)
    seg.tabs.push({ key, canvasId, title: resolvedTitle })
  }
  seg.activeKey = key
}

/** 关闭画布详情 tab（操作 canvas 段，不随当前 L1；不存在 no-op。固定列表 tab 结构性不可达：
 *  本函数入参是 canvasId，经 canvasTabKey 命名空间化后与固定 tab 键 'cv:list' 恒异——
 *  固定 tab 关闭拒绝统一由 closeTab（原始键通道）承担） */
export function closeCanvasTab(canvasId: string): void {
  closeInSegment(workspaceState.l2.canvas, canvasTabKey(canvasId))
}

/**
 * 画布 tab 批量补名（design F16「占位后补名」的列表到达通道）：自动唤起广播无 name 时
 * openCanvasTab 以短 id 占位，清单（canvas.list）到达后经本转移回补实名。
 *
 * 只更新**已存在**画布详情 tab 的 title（新名非空且与现值不同才写），不改 l1 与
 * activeKey——补名不得抢焦点（openCanvasTab 会切 L1/激活 tab，不能用作补名通道）。
 * 条目不在当前 workspace tab 集 = no-op：canvasId 全局唯一且 tab 只属归属会话，
 * 跨会话清单 / 空清单 / 清空态调用结构性安全。
 */
export function syncCanvasTabTitles(entries: readonly { canvasId: string; title: string }[]): void {
  for (const { canvasId, title } of entries) {
    const existing = workspaceState.l2.canvas.tabs.find(
      (tab) => isCanvasDetailTab(tab) && tab.canvasId === canvasId,
    )
    if (existing === undefined || !isCanvasDetailTab(existing)) continue
    if (!isNotBlank(title) || existing.title === title) continue
    existing.title = title
  }
}

/** 激活 runId 读取（消费者单源）：l1=workflow 且激活 L2 为 run 实例 tab 时返回 runId，否则 null */
/** 打开（或换到）artifact 评审台：切 L1=artifact + 固定 tab 激活 + 记录 ArtifactKey（保留最后已知 key）。 */
export function openArtifactTab(key: ArtifactKey): void {
  if (!isNotBlank(key.sessionId) || !isNotBlank(key.artifactId)) return
  workspaceState.l1 = 'artifact'
  workspaceState.l2.artifact.activeKey = ARTIFACT_TAB_KEY
  workspaceState.artifactKey = key
}

/** 当前 artifact L1 的 ArtifactKey（l1 非 artifact 或无记录时 null）。 */
export function activeArtifactKeyOf(state: OverlayWorkspaceState): ArtifactKey | null {
  if (state.l1 !== 'artifact') return null
  return state.artifactKey
}

export function activeRunIdOf(state: OverlayWorkspaceState): string | null {
  if (state.l1 !== 'workflow') return null
  const seg = state.l2.workflow
  const active = seg.tabs.find((tab) => tab.key === seg.activeKey)
  return active !== undefined && isRunTab(active) ? active.runId : null
}

/** 激活画布详情 tab 的 canvasId 读取：l1=canvas 且激活详情 tab 时返回 canvasId，否则 null（main 画布桥快照用） */
export function activeCanvasIdOf(state: OverlayWorkspaceState): string | null {
  if (state.l1 !== 'canvas') return null
  const seg = state.l2.canvas
  const active = seg.tabs.find((tab) => tab.key === seg.activeKey)
  return active !== undefined && isCanvasDetailTab(active) ? active.canvasId : null
}

/** 实例页视图：DAG 全宽 | 运行明细展开（页头「运行明细」开关） */
export function setDetailMode(mode: 'dag' | 'detail'): void {
  workspaceState.detailMode = mode
}

/** 运行明细子视图：实例 trace | 事件流 | 时间线 */
export function setDetailTab(tab: 'trace' | 'events' | 'timeline'): void {
  workspaceState.detailTab = tab
}

/** 打开右栏实例 tab：新建激活并展开/已存在仅激活（幂等） */
export function openAgentTab(runId: string, agentTabId: string): void {
  if (!isNotBlank(runId) || !isNotBlank(agentTabId)) return
  const entry = ensureAgentEntry(runId)
  if (!entry.tabs.includes(agentTabId)) entry.tabs.push(agentTabId)
  entry.activeId = agentTabId
  entry.open = true
}

/**
 * 关闭右栏实例 tab（design.md G6 关闭规则）：关激活 tab 左邻→右邻→收起（收起不清 tab 集；
 * 关最后一张 = tabs 空时收起并清激活）；关非激活 tab 激活不变；run 无右栏状态 = no-op。
 */
export function closeAgentTab(runId: string, agentTabId: string): void {
  const entry = workspaceState.agentByRun[runId]
  if (entry === undefined) return
  const idx = entry.tabs.indexOf(agentTabId)
  if (idx === -1) return
  const wasActive = entry.activeId === agentTabId
  entry.tabs.splice(idx, 1)
  if (wasActive) {
    entry.activeId = entry.tabs[idx - 1] ?? entry.tabs[idx] ?? null
    if (entry.activeId === null) entry.open = false
  }
}

/** 右栏开合翻转（收起不清 tab 集——tab 集与激活保留，再点恢复） */
export function toggleAgentPanel(runId: string): void {
  if (!isNotBlank(runId)) return
  const entry = ensureAgentEntry(runId)
  entry.open = !entry.open
}

/** 模型切换单飞锁：置位（已置位幂等——重复点击不重复发 RPC 的状态基座；解除=endModelSwitch） */
export function beginModelSwitch(runId: string): void {
  if (!isNotBlank(runId)) return
  workspaceState.modelSwitchingByRun[runId] = true
}

/** 模型切换单飞锁解除（回执终态调用，成功失败皆解除） */
export function endModelSwitch(runId: string): void {
  if (!isNotBlank(runId)) return
  workspaceState.modelSwitchingByRun[runId] = false
}

/** 思考等级切换单飞锁：置位（幂等同上） */
export function beginThinkingSwitch(runId: string): void {
  if (!isNotBlank(runId)) return
  workspaceState.thinkingSwitchingByRun[runId] = true
}

/** 思考等级切换单飞锁解除（回执终态调用，成功失败皆解除） */
export function endThinkingSwitch(runId: string): void {
  if (!isNotBlank(runId)) return
  workspaceState.thinkingSwitchingByRun[runId] = false
}

// ── 内部工具（置底）────────────────────────────────────────────────

function ensureAgentEntry(runId: string): OverlayAgentPanelState {
  let entry = workspaceState.agentByRun[runId]
  if (entry === undefined) {
    entry = { tabs: [], activeId: null, open: false }
    workspaceState.agentByRun[runId] = entry
  }
  return entry
}
