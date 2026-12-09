// sheet-manager.ts —— 壳级 Sheet 单槽状态机（remote-use-mobile-v2 §6.13，B 级决策；
// mobile-v3 P0 枝 1 sheet-manager-typed：载荷判别联合 + 焦点起点记忆）。
//
// 拥有面：全壳唯一活动 Sheet 槽位 state（name + payload 判别联合）+ 焦点起点 focusAnchor。
// 任何时刻至多一个 Sheet 打开（spec §4.3 浮层互斥）；打开新的即替换旧的（「先关旧的」=
// 单槽覆盖语义，无需显式两步）。
//
// Sheet 组件挂载（v-model 语义收敛到 manager）：消费方按 activeSheet 值条件挂载对应
// Sheet 组件，关闭 = closeSheet()（Sheet 内部关闭动作经此出口，不各自持 open ref——
// 散落的独立 open 状态正是 §6.13 不采用段否决的形态）。
//
// 载荷契约（判别联合）：带载荷 Sheet（toolDetail / diffReview / runSettings / queue）的 payload
// 形状以 SheetPayloadMap 为单一来源，SheetState 按槽名判别收窄；openSheet 重载签名在类型层
// 强制「带载荷槽必传且形状正确、无载荷槽不接受载荷、词表外名字编译错」。载荷形态判据：
// 应随后续事件变化 → 引用（id/sid，Sheet 按现查读口取值）；不应（打开那一刻的窗口）→ 值。
//
// 焦点起点（focusAnchor）：openSheet 仅在「全关 → 开」边沿记录当前焦点元素（null→X
// 记录；X→Y 单槽替换与同名重开不动——起点恒属于最初打开者）；closeSheet 只清槽位，
// 起点由归还消费（handleSheetCloseAutoFocus → consumeSheetFocusAnchor）清除。记录判据
// 对齐桌面 ToolDetailDrawer triggerElement 先例（open 边沿读 document.activeElement，
// ≠ body 才可归还）。
//
// W3 并行单元接线锚（契约，u-shell-skeleton 立契）：
//   - u-sheets 各 Sheet 挂载与 closeSheet 接线按本契约消费，不改本模块状态语义
//   - Sheet 生命周期联动（§7.1：路由离开 chat / 会话删除时关闭活动 Sheet）= 消费方在
//     各自事件点调 closeSheet()，本模块不反向 watch（依赖方向：manager 是被消费的槽位，
//     不感知业务事件源）
//
// subagent 两级：列表态/详情态是 SubagentSheet 内部推进的呈现细节（§6.13 采用段），
// 槽位只占 subagentList 一个名字；subagentDetail 死词表项已删（mobile-v3 C7 裁决——
// 详情态不占槽，openSheet 该名字在类型层编译错）。

import { computed, ref, type Ref } from 'vue'

/** runSettings 载荷（引用形态——W4 起只传归属会话：轮次/步数由 Sheet 经
 *  turnObservationOf 现查观察分区实时跟随，子代理数本来就地现查。前身快照三件套
 *  （observedRound/completedSteps/totalSteps）打开即冻结，造成同面板「轮次/步数死 ×
 *  子代理数活」的半活半死分裂——即值形态的反例；判据见文件头载荷契约段） */
export interface RunSettingsSheetPayload {
  /** 载荷归属会话（S3-B04：此前无 sessionId，切会话后 Sheet 停在新会话 id 上显示旧数值，
   *  「停止本轮」还会中止新会话——槽位必须带归属，与 ToolDetail/DiffReview 同契约） */
  readonly sessionId: string
}

/** 工具详情 Sheet 载荷（mobile-v3 P0 枝 2 消费；形状 = api.md 契约表；引用形态先例——
 *  只传 id，详情面板按 id 现查 store） */
export interface ToolDetailSheetPayload {
  /** 载荷归属会话（消费方关闭挂点按此判 config.sessions 成员资格） */
  readonly sessionId: string
  /** 工具调用 id（载荷主键；详情面板按 id 现查 store，running → completed 翻转实时跟随） */
  readonly toolCallId: string
  /** 窗口内兄弟工具行 id 序（打开时刻过程卡展开体窗口行序；详情头部 ‹ › 步进在序内移动） */
  readonly toolCallSiblingIds: readonly string[]
}

/** 变更集审查 Sheet 载荷（mobile-v3 P0 枝 3 填充消费；形状 = api.md 契约表——messageId 无消费方不预留） */
export interface DiffReviewSheetPayload {
  /** 载荷归属会话（消费方关闭挂点按此判 config.sessions 成员资格） */
  readonly sessionId: string
  /** 定位文件（缺省 = 变更集首文件；文件 rail 由 filePath 反查所属变更集消息） */
  readonly filePath?: string
}

/** 队列 Sheet 载荷（P3-14 §12.3：queue 槽承载归属会话——与 toolDetail/diffReview/runSettings
 *  同一引用形态契约；QueueSheet 按载荷 sessionId 现查投递分区，路由离开/切会话的关闭挂点
 *  经 sheetSessionIdOf 统一判定，不再依赖挂载期 activeSessionId 的隐式绑定） */
export interface QueueSheetPayload {
  /** 载荷归属会话 */
  readonly sessionId: string
}

/** 带载荷 Sheet 的载荷表（载荷形状单一来源；新增带载荷 Sheet 先扩此表再扩 SheetName） */
export interface SheetPayloadMap {
  toolDetail: ToolDetailSheetPayload
  diffReview: DiffReviewSheetPayload
  runSettings: RunSettingsSheetPayload
  queue: QueueSheetPayload
}

/** 带载荷 Sheet 名集合 */
type WithPayloadName = keyof SheetPayloadMap

/** 壳级 Sheet 名词表（§6.13 采用段的封闭清单；新增 Sheet 先扩此表再挂组件） */
export type SheetName =
  | 'newTask'
  | 'sessionActions'
  | 'form'
  | 'permission'
  | 'model'
  | 'inputOverlay'
  | 'queue'
  | 'subagentList'
  | 'runSettings'
  | 'toolDetail'
  | 'diffReview'

/** 槽位判别联合：带载荷槽 payload 类型由 name 收窄；无载荷槽 payload 恒 undefined */
export type SheetState =
  | { readonly name: 'toolDetail'; readonly payload: ToolDetailSheetPayload }
  | { readonly name: 'runSettings'; readonly payload: RunSettingsSheetPayload }
  | { readonly name: 'diffReview'; readonly payload: DiffReviewSheetPayload }
  | { readonly name: 'queue'; readonly payload: QueueSheetPayload }
  | { readonly name: Exclude<SheetName, WithPayloadName>; readonly payload: undefined }

// @data-owner #101 —— 主表 #101 mobile 壳 Sheet 单槽状态（槽位/载荷 + 焦点起点三件同条目；
// taste:allow-no-data-owner W24-EX-B 随该条落定非草稿）：唯一活动 Sheet 槽位（null = 全关）
const state: Ref<SheetState | null> = ref(null)

// @data-owner #101 —— 同主表 #101（焦点起点内存半；taste:allow-no-data-owner W24-EX-B 同条）：焦点起点（归还消费后清）
const focusAnchor = ref<HTMLElement | null>(null)

/** 活动槽名只读视图（消费方判槽/条件挂载用；null = 全关。写入口只有 openSheet/closeSheet） */
export const activeSheet: Readonly<Ref<SheetName | null>> = computed(() => state.value?.name ?? null)

/** 槽位判别联合只读视图（消费 payload 时用；普通判槽用 activeSheet） */
export const sheetState: Readonly<Ref<SheetState | null>> = computed(() => state.value)

function isWithPayloadName(name: SheetName): name is WithPayloadName {
  return name === 'toolDetail' || name === 'diffReview' || name === 'runSettings' || name === 'queue'
}

/** 内部构造：payload 类型随 name 收窄进判别成员（调用侧形状由 openSheet 重载签名保证） */
function toState(name: SheetName, payload: SheetPayloadMap[WithPayloadName] | undefined): SheetState {
  if (name === 'toolDetail') return { name, payload: payload as ToolDetailSheetPayload }
  if (name === 'diffReview') return { name, payload: payload as DiffReviewSheetPayload }
  if (name === 'runSettings') return { name, payload: payload as RunSettingsSheetPayload }
  if (name === 'queue') return { name, payload: payload as QueueSheetPayload }
  return { name, payload: undefined }
}

/** open 边沿的焦点候选（≠ body 的 HTMLElement 才可归还；桌面 ToolDetailDrawer 同判据） */
function focusCandidate(): HTMLElement | null {
  const active = document.activeElement
  return active instanceof HTMLElement && active !== document.body ? active : null
}

/**
 * 打开 Sheet（单例互斥唯一入口）：单槽覆盖——打开新的即替换旧的（槽名变化即刻生效，
 * 被顶掉的旧 Sheet 关闭波由其 closeAutoFocus 守卫让位）。同名重开 = 幂等不重放（槽名
 * 不变 → activeSheet 视图无变化，消费方 watch 不触发）；带载荷槽同名重开时载荷原地更新。
 */
export function openSheet(name: 'runSettings', payload: RunSettingsSheetPayload): void
export function openSheet(name: 'toolDetail', payload: ToolDetailSheetPayload): void
export function openSheet(name: 'diffReview', payload: DiffReviewSheetPayload): void
export function openSheet(name: 'queue', payload: QueueSheetPayload): void
export function openSheet(name: Exclude<SheetName, WithPayloadName>): void
export function openSheet(name: SheetName, payload?: SheetPayloadMap[WithPayloadName]): void {
  const prev = state.value
  // 焦点起点：仅在「全关 → 开」边沿记录（X→Y 替换与同名重开不动起点）
  if (prev === null) focusAnchor.value = focusCandidate()
  if (prev !== null && prev.name === name && !isWithPayloadName(name)) return
  state.value = toState(name, payload)
}

/** 关闭当前活动 Sheet（幂等：null 态调用 no-op）。只清槽位；焦点起点由归还消费清除。 */
export function closeSheet(): void {
  state.value = null
}

/** 按名取载荷只读视图（name 不匹配或全关 → undefined；类型随 name 收窄到对应载荷形状） */
export function sheetPayloadOf<N extends WithPayloadName>(name: N): SheetPayloadMap[N] | undefined {
  const s = state.value
  if (s !== null && s.name === name) return s.payload as SheetPayloadMap[N]
  return undefined
}

/**
 * 会话上下文槽的载荷 sessionId（消费方关闭挂点按 config.sessions 成员资格判失义）；
 * 非会话上下文槽恒 null——消费方关闭挂点只对会话上下文 Sheet 生效，其余槽行为不变。
 */
export function sheetSessionIdOf(): string | null {
  const s = state.value
  if (s !== null && (s.name === 'toolDetail' || s.name === 'diffReview' || s.name === 'runSettings' || s.name === 'queue')) {
    return s.payload.sessionId
  }
  return null
}

/**
 * closeAutoFocus 三分支守卫（消费方在 Sheet @close-auto-focus 绑定）：
 * ① 槽位已有新 Sheet（单槽替换中被顶掉的旧 Sheet 关闭波）→ 只 preventDefault 不聚焦：
 *    新 Sheet 的自动聚焦接管；归还起点留给新 Sheet 自己的关闭波（起点未消费）。
 * ② 全关且起点存活 → preventDefault 压掉 reka 缺省归还后手动归还起点：reka 缺省对
 *    打开时刻的触发元素 focus，该元素可能已被虚拟滚动卸载（对断连元素 focus 是浏览器
 *    no-op，降级无人做——桌面 ToolDetailDrawer 同因），起点机制补这个洞。
 * ③ 其余（无起点 / 起点已卸载）→ 不拦，reka 缺省归还（容器兜底）。
 */
export function handleSheetCloseAutoFocus(event: Event): void {
  if (state.value !== null) {
    event.preventDefault()
    return
  }
  const anchor = consumeSheetFocusAnchor()
  if (anchor !== null && anchor.isConnected) {
    event.preventDefault()
    // preventScroll：起点常已随虚拟滚动移出视口——裸 focus() 会把消息流滚回触发行
    // （阅读位置丢失），归还只还原焦点不改变滚动位置（design G15 / T1b ④）。
    anchor.focus({ preventScroll: true })
  }
}

/** 焦点起点只读视图（诊断/测试读口；消费走 consumeSheetFocusAnchor——归还后清） */
export const sheetFocusAnchor: Readonly<Ref<HTMLElement | null>> = computed(() => focusAnchor.value)

/** 归还消费：读取并清空起点（守卫归还路径调用；失效起点同样清——下次 open 边沿重记录） */
export function consumeSheetFocusAnchor(): HTMLElement | null {
  const anchor = focusAnchor.value
  focusAnchor.value = null
  return anchor
}

/** 测试复位（生产代码禁止消费）：槽位 + 焦点起点归零——模块级单例 ref 跨测试泄漏消除。 */
export function resetSheetManagerForTesting(): void {
  state.value = null
  focusAnchor.value = null
}
