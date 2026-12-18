/**
 * useCanvasSync —— 画布状态的组件消费接口与 WS 订阅编排（problem-solve-canvas §3.1(3) U5；
 * session-store-layout-inversion D4 会话隔离化：per-session 分流 + 归属会话唤起判定）。
 *
 * 订阅形态：`canvas.updated` 是全局失效提示广播（payload 带归属 sessionId——D4），物理
 * 订阅收敛为**模块级单条**（AGENTS 规则 2 防重复注册；多实例共享），handler 内按
 * payload.sessionId 分流：失效重拉走 refreshCanvasFor(目标 sid)（updateFor 写「消息所属
 * 会话」分区，M1 竞态结构性消除），唤起判定只对「广播归属会话 = 本实例会话」的实例生效
 * （D4 裁决：只唤起归属会话前台——A 会话建画布不再抢 B 会话的屏）。
 * 通道 = crossSession（ADR-0060，ROUTE_TABLE 声明条目）：帧 payload 带 sid，按形状进
 * session 通道；广播语义（runtime 侧豁免清单 GLOBAL_BROADCAST_SESSION_ID_EXEMPT）+
 * 全局单例消费面 → 走 crossSession 通道（plugin:headerActionUpdate 同族先例）。
 *
 * 四条链路：
 * 1. 首拉：每个消费面挂载即 `canvas.list` 一次（本实例会话的清单；幂等 RPC，多消费
 *    面各拉一次无害——「renderer 启动时拉一次」的落点 = 首个画布消费面挂载）+ 切换
 *    会话重拉（sidRef watch——托盘外壳长活不重挂，对齐 useBackgroundTasks 的 watch(sid)
 *    拉取腿；广播重拉覆盖不了「重启后静默数据切到该会话」场景）。
 * 2. canvas.updated 消费（onCrossSession 全局单条）按 evType / 会话分流（广播 = 失效提示，
 *    拉为主 ADR-0097）：
 *    - 全类型：refreshCanvasFor(payload.sessionId, canvasId) 重拉该会话画布与清单；
 *    - CanvasCreated 且 payload.sessionId = 本实例会话：驱动创建后自动唤起（一次性引导），
 *      边界判定见 shouldAutoOpenCanvas（①仅创建+归属会话触发 = 本分流结构性成立；
 *      ②关闭标记；③其他 overlay 打开不抢焦点）。不唤起时数据与清单照常刷新——托盘
 *      徽标提示即由清单承载。
 * 3. 关闭打标：overlay 开合态 watch——canvas 内容的浮层被关闭（isOpen true→false）时
 *    双层打标（落 overlay 归属会话分区；边界②的写入点；换内容不打标，设计只认「主动
 *    关闭」）：per-canvas 标记（激活画布详情 tab 时）+ 整层标记（L1=canvas 恒打——
 *    「关整层后不再自动唤起」覆盖激活固定列表 tab（无 canvas 锚）与后续新建画布）。
 * 4. 视图透出：返回本实例会话的 canvas store 视图（stores/canvas.ts useCanvasStore）。
 *
 * overlay 桥（装配缝）：唤起动作与开合态快照读取经 registerCanvasOverlayBridge 注入
 * （plan-store registerPlanReviewColdSink 注入缝先例）：生产装配点 = renderer main.ts
 * （openCanvasTab + deriveCanvasOverlaySnapshot 快照映射——workspace 重构后快照读
 * core workspace：isOpen 按 current.kind==='workspace' 映射 L1，canvasId = 激活画布
 * tab）；测试注册 mock 桥。桥未装配 = 唤起通道缺失（fail-safe 不抢屏，数据链路不受
 * 影响）。
 * 关闭打标（overlay 重构「画布挂点」节 closedByUser 收敛）：关单画布 tab 走本模块
 * 暴露的 renderer 包装 closeCanvasTab（core workspace closeCanvasTab 转移 headless 不
 * import store——打标动作归本包装；仅 tab 真实存在时打标）；关整层仍由本模块关闭
 * watch 对激活画布打标。仅用户关闭路径打标：切会话（浮层不关/跨会话重建非关态）
 * 不触发 watch；删会话级联的关闭路径打标目标分区已删（writablePartition 拦截）结构性
 * no-op。core overlay 的 import 仅限本包装与快照映射两个装配缝（运行时数据链路——
 * 唤起判定/打标 watch——仍不经 overlay 模块，走注入桥）。
 *
 * 必须在组件 setup 内调用（onScopeDispose 挂订阅生命周期）。
 */
import { watch, onScopeDispose, effectScope, type EffectScope, type Ref } from 'vue'
import { onCrossSession } from '@taiji/core/transport/api'
import type { ServerMessageMap } from '@taiji/shared'
import {
  activeCanvasIdOf,
  closeCanvasTab as closeWorkspaceCanvasTab,
  getWorkspaceState,
  isCanvasDetailTab,
  syncCanvasTabTitles,
} from '@taiji/core/domain/overlay'
import type { OverlayControlState, OverlayWorkspaceState } from '@taiji/core/domain/overlay'
import {
  isCanvasClosedByUser,
  isCanvasLayerClosedByUser,
  markCanvasClosedByUser,
  markCanvasLayerClosedByUser,
  refreshCanvasFor,
  shouldAutoOpenCanvas,
  useCanvasStore,
  type CanvasOverlaySnapshot,
  type CanvasStore,
} from '@/stores/canvas'

/** overlay 桥（renderer 装配点注入；store/sync 与 overlay 模块的唯一解耦缝）。 */
export interface CanvasOverlayBridge { // oe-exempt:20261015:framework:画布域类型契约（数据形状/端口/测试 harness，非抽象接口单实现）
  /** 唤起：打开 overlay 画布 tab（生产 = workflow-viz-overlay openCanvasTab）。 */
  openCanvas: (canvasId: string, sessionId: string) => void
  /** 开合态快照（生产 = core getOverlayControlState 的结构化镜像；须读响应式源）。 */
  snapshot: () => CanvasOverlaySnapshot
}

// 桥单槽（注入缝，非 GUI 数据——planReviewColdSink 同款形态，无 @data-owner 义务）。
let bridge: CanvasOverlayBridge | null = null

/** 注册 overlay 桥（main 装配处一次；重复注册覆盖——后注册者持当前装配）。传 null 解绑（测试复位用）。 */
export function registerCanvasOverlayBridge(next: CanvasOverlayBridge | null): void {
  bridge = next
}

/**
 * 画布桥快照映射（overlay 重构「消费者替代落点/画布挂点」节契约；纯函数，main.ts
 * 装配处注入 bridge.snapshot 消费）。映射规则：
 * - workspace 内容（三类视角单一壳）：isOpen=true，kind 映射 workspace.l1，canvasId =
 *   激活画布详情 tab（activeCanvasIdOf core 单源派生；L1 非 canvas 或激活固定列表 tab
 *   均 null），sessionId = workspace.sessionId；
 * - 非 workspace 内容（browser/plugin/legacy 只读兼容）：保持 current.kind 透传，isOpen
 *   为真（任何内容开着都是「有 overlay 打开」——shouldAutoOpenCanvas 边界③不抢焦点、
 *   打标 watch 的换内容不打标判据都依赖该真值；若按「isOpen=kind==='workspace'"字面
 *   映射，browser/plugin 打开时快照呈关态，画布会误唤起/换内容误打标）；
 * - 关闭态：isOpen=false + 全 null（closeOverlay 复位不变量）。
 */
export function deriveCanvasOverlaySnapshot(
  control: OverlayControlState,
  workspace: OverlayWorkspaceState,
): CanvasOverlaySnapshot {
  const cur = control.isOpen ? control.current : null
  if (cur === null) return { isOpen: false, kind: null, canvasId: null, sessionId: null }
  if (cur.kind === 'workspace') {
    return {
      isOpen: true,
      kind: workspace.l1,
      canvasId: activeCanvasIdOf(workspace),
      sessionId: workspace.sessionId,
    }
  }
  return {
    isOpen: true,
    kind: cur.kind,
    canvasId: cur.kind === 'canvas' ? cur.payload.canvasId : null,
    sessionId: cur.kind === 'canvas' ? cur.payload.sessionId : null,
  }
}

/**
 * 关单画布 tab 的 renderer 包装（overlay 重构 closedByUser 收敛——api.md「画布挂点」节）：
 * core workspace closeCanvasTab 转移（headless 不 import store）+ 用户关闭打标
 * （markCanvasClosedByUser 落 workspace 归属会话分区）。仅该画布 tab 真实存在时打标
 * （幂等 no-op 不误标）；仅用户关闭路径打标——切会话（浮层不关）不经过本函数，删会话
 * 级联关层走 closeOverlayForSession 不经过本函数（其打标目标分区已删，结构性 no-op）。
 */
export function closeCanvasTab(canvasId: string): void {
  const ws = getWorkspaceState()
  const tabOpen = ws.l2.canvas.tabs.some((tab) => isCanvasDetailTab(tab) && tab.canvasId === canvasId)
  closeWorkspaceCanvasTab(canvasId)
  if (tabOpen && ws.sessionId !== '') markCanvasClosedByUser(ws.sessionId, canvasId)
}

type CanvasUpdatedListener = (instanceSid: string, payload: ServerMessageMap['canvas.updated']) => void

/** 各实例注册的唤起判定 listener（物理 handler 分发时遍历；各实例自行判定会话匹配）。
 * @data-owner #64 —— #64 画布广播的 renderer 唤起判定分发槽（控制面：实例注册表，
 * 非数据源；失效重拉写分区归 stores/canvas.ts 的 @data-owner #64 分区表）。 */
const updatedListeners = new Set<CanvasUpdatedListener>()

/** 订阅引用计数（多消费者共享单条物理订阅）。 */
let refCount = 0
/** 物理退订函数（null = 当前无订阅）。 */
let unsubscribe: (() => void) | null = null
/** 订阅容器的 detached scope（watch 生命周期归 refCount 手动管理，不随首个组件卸载）。 */
let subScope: EffectScope | null = null

/** overlay 开合态 → 打标 watch 的源 key（字符串化规避快照对象引用比较；'canvas:' 前缀 = 关闭打标的识别段）。 */
function overlaySnapshotKey(): string {
  const s = bridge?.snapshot()
  if (!s || !s.isOpen) return 'closed'
  return s.kind === 'canvas' ? `canvas:${s.canvasId ?? ''}:${s.sessionId ?? ''}` : `other:${s.kind}`
}

/**
 * canvas.updated 单帧分流（失效重拉 + 归属会话唤起判定，见文件头链路 2）。
 * 失效重拉全局一轮（写「消息所属会话」分区——幂等 RPC，多实例不放大）；唤起判定
 * 逐实例（广播归属会话 = 实例会话才进入三边界判定——D4：只唤起归属会话前台）。
 */
function handleCanvasUpdated(payload: ServerMessageMap['canvas.updated']): void {
  if (!payload || !payload.canvasId || !payload.sessionId) return
  refreshCanvasFor(payload.sessionId, payload.canvasId)
  if (payload.evType !== 'CanvasCreated') return
  for (const listener of updatedListeners) {
    listener(payload.sessionId, payload)
  }
}

/** 实例唤起判定（会话匹配 + 三边界；判定输入 = overlay 归属会话分区的两层关闭标记）。 */
function autoOpenListener(instanceSid: string, payload: ServerMessageMap['canvas.updated']): void {
  if (
    !shouldAutoOpenCanvas({
      closedByUser: isCanvasClosedByUser(payload.sessionId, payload.canvasId),
      layerClosedByUser: isCanvasLayerClosedByUser(payload.sessionId),
      overlay: bridge?.snapshot() ?? null,
    })
  ) {
    return
  }
  bridge?.openCanvas(payload.canvasId, instanceSid)
}

function ensureSubscribed(): void {
  if (unsubscribe !== null) return
  subScope = effectScope(true) // detached：订阅生命周期归 refCount 手动管理
  unsubscribe =
    subScope.run(() => {
      const unsubs = [
        onCrossSession((msg) => {
          if (msg.type === 'canvas.updated') handleCanvasUpdated(msg.payload as ServerMessageMap['canvas.updated'])
        }),
        // 关闭打标（链路 3）：canvas 内容的浮层被关闭 → 双层打标（落 overlay 归属会话
        // 分区）：整层标记（L1=canvas 恒打——关整层后该会话不再自动唤起）+ per-canvas
        // 标记（激活详情 tab 时）。换内容（now 非 'closed'）不打标。快照读取器内读响应式
        // 源（生产 = core reactive 单例；测试 = ref），watch 依赖随读取建立。
        // flush: 'sync'（P-A3）：closeOverlay() 同步改 core reactive 态，打标必须同步
        // 落——默认 pre flush 下 closeOverlay() 后同 tick 同步读 isCanvasClosedByUser 恒
        // false、同 tick 派发的 CanvasCreated 仍被 shouldAutoOpenCanvas 放行（关闭后立遭
        // 新画布广播的竞态窗口）。状态变化即打标，不引入计时器。
        watch(overlaySnapshotKey, (now, prev) => {
          if (now !== 'closed' || !prev?.startsWith('canvas:')) return
          const rest = prev.slice('canvas:'.length)
          const sep = rest.lastIndexOf(':')
          const canvasId = sep >= 0 ? rest.slice(0, sep) : rest
          const ownerSid = sep >= 0 ? rest.slice(sep + 1) : ''
          markCanvasLayerClosedByUser(ownerSid || null)
          if (canvasId) markCanvasClosedByUser(ownerSid || null, canvasId)
        }, { flush: 'sync' }),
      ]
      return () => {
        for (const u of unsubs) u()
      }
    }) ?? null
}

function releaseSubscription(): void {
  unsubscribe?.()
  unsubscribe = null
  subScope?.stop()
  subScope = null
}

/**
 * 消费画布状态（模块级单条物理订阅 + per-session 分流；返回本实例会话的 store 视图）。
 * @param sidRef 本消费面的会话 id ref（托盘 / pane 各自持有；undefined 归一为 null）
 */
export function useCanvasSync(sidRef: Ref<string | null | undefined>): CanvasStore {
  refCount++
  ensureSubscribed()
  const listener: CanvasUpdatedListener = (instanceSid, payload) => {
    const sid = sidRef.value ?? null
    if (sid === null || sid !== instanceSid) return
    autoOpenListener(sid, payload)
  }
  updatedListeners.add(listener)
  onScopeDispose(() => {
    updatedListeners.delete(listener)
    refCount--
    if (refCount <= 0) {
      refCount = 0
      releaseSubscription()
    }
  })
  const store = useCanvasStore(sidRef)
  // 每个消费面挂载即拉一次本会话清单（链路 1；幂等，rev 守卫收敛倒拨——未连接时
  // reject 被吞，重连后由下次失效/重挂收敛）
  void store.listCanvases()
  // 切换会话重拉腿（对齐 useBackgroundTasks 的 watch(sid) 拉取腿）：托盘外壳长活组件
  // 切会话不重挂，挂载首拉只覆盖挂载时点会话；广播重拉只在 canvas.updated 帧到达时
  // 发生——重启后静默数据的「切到该会话」场景两腿都不触发（L4 复验 F2 实证）。
  // listCanvases 调用时点读 sidRef 当前值，null 由其内部兜底跳过。
  watch(sidRef, () => void store.listCanvases())
  // 画布 tab 补名通道（P-04-1 / design F16「占位后补名」）：清单到达时把实名回补给已
  // 存在的画布详情 tab——自动唤起路径 openCanvas 无 name → 短 id 占位，列表刷新后由此
  // 收敛。core syncCanvasTabTitles 只改已存在 tab 的 title 且不动 L1/activeKey：托盘与
  // overlay 两个消费面都经此通道，空清单 / 别会话清单（canvasId 不在当前 tab 集）结构性
  // no-op，跨会话安全。immediate：挂载时 store 已有缓存清单也补一轮。
  watch(
    () => store.list.value,
    (entries) => {
      syncCanvasTabTitles(entries.map((e) => ({ canvasId: e.canvasId, title: e.name !== '' ? e.name : e.canvasId })))
    },
    { immediate: true },
  )
  return store
}

/** 测试钩子：复位订阅 + 桥（模块级跨用例残留防护，对齐 _resetXxxForTest 模式）。 */
export function _resetCanvasSyncForTest(): void {
  refCount = 0
  releaseSubscription()
  bridge = null
  updatedListeners.clear()
}
