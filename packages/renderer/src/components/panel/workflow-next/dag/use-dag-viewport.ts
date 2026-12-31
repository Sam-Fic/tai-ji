/**
 * useDagViewport —— DAG 画布视口 composable（fit/free 二态状态机 + pan/zoom 手势）。
 * 自 24aa44a52~1 useDagViewport.ts 恢复（ZOOM_MIN ≥ 0.35、wheel 以光标为中心缩放、
 * 切 run 重置 fit——runSignature = 静态节点 id 集签名）。
 *
 * 视口模式：'fit' = 全图自适应态（挂载/切 run/回到全景时进入，容器尺寸变化自动
 * 重新 fit）；'free' = 用户接管态（pan 位移超阈值或 wheel 缩放触发，自动 fit 停用，
 * 直至回到全景或切 run 重置）。转 'free' 只存在于两个用户手势处理器内——程序化写
 * 视口（fitView 及其调用路径）结构性不可能触发接管。
 */
import { onBeforeUnmount, onMounted, reactive, ref, watch, type Ref } from 'vue'
import { computeFitTransform, FIT_PAD_PX, ZOOM_MIN } from './layout'
import { HALF } from './geometry'

/** wheel 缩放灵敏度（指数系数）。 */
const ZOOM_WHEEL_FACTOR = 0.0012
/** wheel 缩放上限（下限 ZOOM_MIN 单处在 layout，fit / 手动缩放 / 工具条共用同值）。 */
export const ZOOM_MAX = 2.6
/** 拖拽判定阈值（px 位移，超过 = pan 非 click）。 */
const PAN_THRESHOLD_PX = 5

/** 视口模式（fit 自适应 / free 用户接管）。 */
export type DagViewMode = 'fit' | 'free'

/** 视口变换（k 缩放 + tx/ty 平移，画布 viewport 的 transform 三元组）。 */
export interface DagViewportTransform { // oe-exempt:20261230:framework:workflow-dag 视口变换三元组数据形状（k/tx/ty，数据形状非抽象接口）
  k: number
  tx: number
  ty: number
}

/**
 * 视口 composable 入口。
 *
 * @param options.contentSize fit 内容尺寸（画布 layout 产物宽高；每次 fit 调用时现取）
 * @param options.runSignature 切 run 重置锚（节点 id 集签名——同一蓝图的节点 id 集稳定
 *   不变，只有换脚本才会变；实例流式到达换对象引用不误判）
 * @param options.onCanvasClick 纯点击回调（pointerdown 后零位移的 pointerup）——画布
 *   点击路由依赖组件 emit，留在组件侧注入
 */
export function useDagViewport(options: {
  contentSize: () => { width: number; height: number }
  runSignature: () => string
  onCanvasClick: (target: EventTarget | null) => void
}): {
  svgRef: Ref<SVGSVGElement | null>
  vp: DagViewportTransform
  viewMode: Ref<DagViewMode>
  backToFit: () => void
  fitBothView: () => void
  onPointerDown: (e: PointerEvent) => void
  onPointerMove: (e: PointerEvent) => void
  onPointerUp: () => void
  onLostPointerCapture: () => void
  onWheel: (e: WheelEvent) => void
} {
  const svgRef = ref<SVGSVGElement | null>(null)
  /** 视口变换（tx/ty 平移 + k 缩放；初始与切换 run 重置时居中）。 */
  const vp = reactive<DagViewportTransform>({ k: 1, tx: 0, ty: 0 })
  const viewMode = ref<DagViewMode>('fit')

  /**
   * 默认 fit = 按宽度适配（可读优先）：k = min(1, (视口宽 − FIT_PAD_PX×2)/内容宽)，
   * 封顶 1 不放大、下限 ZOOM_MIN；内容高超出视口不缩字——拖拽平移/滚轮查看
   * （列式 DAG 竖排内容在高瘦面板里被 fit-both 双向强塞会把字缩到不可读，真机
   * 实测 40%；可读优先是本面板的初始语义）。「适应窗口 / 回到全景」按钮才走
   * fit-both 全图总览（见 fitBothView）。测量用 getBoundingClientRect（布局真值）；
   * svg 是 replaced element，定位（absolute）与尺寸（h-full w-full）必须分离设置，
   * inset-0 会保持固有尺寸 300×150 不拉伸（真机取证 svgRect w:300 h:150 实证）。
   */
  function fitView(): void {
    const content = options.contentSize()
    const rect = svgRef.value?.getBoundingClientRect()
    const viewW = rect?.width ?? 0
    if (viewW <= 0 || content.width <= 0) {
      vp.k = 1
      vp.tx = 0
      vp.ty = 0
      return
    }
    const k = Math.min(1, Math.max(ZOOM_MIN, (viewW - FIT_PAD_PX * HALF) / content.width))
    vp.k = k
    // 横向居中；纵向内容不高于视口时居中、超高时顶对齐（平移查看下方）
    vp.tx = (viewW - content.width * k) / HALF
    const viewH = rect?.height ?? 0
    vp.ty = viewH > content.height * k ? (viewH - content.height * k) / HALF : 0
  }

  /** fit-both 全图总览（「适应窗口」按钮语义）：切回 fit 态（RO 恢复自动适配、「回到全景」隐藏）并整图居中。 */
  function fitBothView(): void {
    viewMode.value = 'fit'
    const content = options.contentSize()
    const rect = svgRef.value?.getBoundingClientRect()
    const fit = computeFitTransform(
      rect?.width ?? 0,
      rect?.height ?? 0,
      content.width,
      content.height,
    )
    vp.k = fit.k
    vp.tx = fit.tx
    vp.ty = fit.ty
  }

  /**
   * fit 前的容器尺寸就绪闸（挂载过渡态竞态）：overlay 刚挂载时容器可能尚未布局
   * （宽高均为 0 的过渡态）——此时 fit 只得 k=1 平移 0 的退化形态。就绪 = 任一轴有
   * 布局（> 0）；未就绪时不 fit，由 ResizeObserver / 布局就绪 watch 补 fit。
   */
  function containerSizeReady(): boolean {
    const rect = svgRef.value?.getBoundingClientRect()
    return (rect?.width ?? 0) > 0 || (rect?.height ?? 0) > 0
  }

  function fitWhenContainerReady(): void {
    if (containerSizeReady()) fitView()
  }

  /**
   * 容器尺寸持续观察（fit 态自动重新 fit 的驱动源）：fit 态下容器变化 → 重新 fit；
   * free 态 → 不动（用户接管后自动 fit 停用）。环境无 ResizeObserver（jsdom）时
   * 不观察，维持挂载时一次性 fit 的退化口径。
   */
  let resizeObserver: ResizeObserver | null = null

  onMounted(() => {
    fitWhenContainerReady()
    const el = svgRef.value
    if (el === null || typeof ResizeObserver === 'undefined') return
    resizeObserver = new ResizeObserver(() => {
      if (viewMode.value !== 'fit' || !containerSizeReady()) return
      fitView()
    })
    resizeObserver.observe(el)
  })

  onBeforeUnmount(() => {
    resizeObserver?.disconnect()
    resizeObserver = null
  })

  // 切换 run → 视口重置为新蓝图的 fit（全图居中）+ 状态机回 fit 态：此前用户
  // pan/zoom 接管过也在重置中放弃，此后恢复自动 fit 直至下次接管。
  watch(options.runSignature, () => {
    viewMode.value = 'fit'
    fitWhenContainerReady()
  })

  // 布局就绪自动补 fit：初始 fit 可能发生在布局产物尚为 0×0（实例未挂/解析未回）
  // 或容器过渡态——内容尺寸首次变为非 0 时若仍处 fit 态则重 fit 一次（布局就绪事件，
  // 非「实例流式到达追打」：就绪后的内容增长不触发，旧裁决保持）。
  watch(
    () => options.contentSize(),
    (size, prev) => {
      const ready = size.width > 0 && size.height > 0
      const wasReady = prev !== undefined && prev.width > 0 && prev.height > 0
      if (ready && !wasReady && viewMode.value === 'fit') fitWhenContainerReady()
    },
  )

  /** 「回到全景」入口（free 态右下角按钮）：回 fit 态并 fit 一次。 */
  function backToFit(): void {
    viewMode.value = 'fit'
    fitWhenContainerReady()
  }

  // ── 缩放平移（client 坐标差换算，规避 getScreenCTM 在测试环境缺失；pan 位移按
  // 1/k 修正保持视觉等速）。指针事件经 setPointerCapture 锁定到 svg；环境不支持
  // capture 时退化为画布内交互（lostpointercapture 兜底清会话态，防拖拽粘滞）。 ──

  interface PanState { // oe-exempt:20261230:framework:workflow-dag 拖拽会话状态数据形状（指针手势的瞬时状态字段集）
    sx: number
    sy: number
    tx0: number
    ty0: number
    moved: boolean
    target: EventTarget | null
  }
  let pan: PanState | null = null

  function onPointerDown(e: PointerEvent): void {
    pan = { sx: e.clientX, sy: e.clientY, tx0: vp.tx, ty0: vp.ty, moved: false, target: e.target }
    const svg = svgRef.value
    if (svg && typeof svg.setPointerCapture === 'function') {
      try {
        svg.setPointerCapture(e.pointerId)
      } catch (err) {
        // 捕获失败（指针已释放等竞态）：退化画布内交互，不阻断
        console.warn('[useDagViewport] setPointerCapture failed, fallback to in-canvas pan', err)
      }
    }
  }

  function onPointerMove(e: PointerEvent): void {
    if (!pan) return
    if (Math.abs(e.clientX - pan.sx) + Math.abs(e.clientY - pan.sy) > PAN_THRESHOLD_PX) pan.moved = true
    if (pan.moved) {
      // pan 接管（位移超阈值的拖拽）→ free 态（自动 fit 停用）
      viewMode.value = 'free'
      vp.tx = pan.tx0 + (e.clientX - pan.sx) / vp.k
      vp.ty = pan.ty0 + (e.clientY - pan.sy) / vp.k
    }
  }

  function onPointerUp(): void {
    const wasClick = pan !== null && !pan.moved
    const target = pan?.target ?? null
    pan = null
    if (!wasClick) return
    options.onCanvasClick(target)
  }

  /** 指针捕获丢失兜底（lostpointercapture）：清拖拽会话态，防拖拽粘滞（拖出画布释放）。 */
  function onLostPointerCapture(): void {
    pan = null
  }

  /** wheel 缩放：以指针位置为缩放中心（画布坐标系下保持指针下的内容点不动）。
   *  wheel 即用户接管 → free 态（自动 fit 停用）。监听只挂画布 svg，不劫持面板滚动。 */
  function onWheel(e: WheelEvent): void {
    const rect = svgRef.value?.getBoundingClientRect()
    if (!rect) return
    viewMode.value = 'free'
    const px = e.clientX - rect.left
    const py = e.clientY - rect.top
    const k2 = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, vp.k * Math.exp(-e.deltaY * ZOOM_WHEEL_FACTOR)))
    // 保持指针下的画布坐标点不动：new_tx = px - (px - tx) * (k2/k)
    vp.tx = px - (px - vp.tx) * (k2 / vp.k)
    vp.ty = py - (py - vp.ty) * (k2 / vp.k)
    vp.k = k2
  }

  return {
    svgRef,
    vp,
    viewMode,
    backToFit,
    fitBothView,
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onLostPointerCapture,
    onWheel,
  }
}
