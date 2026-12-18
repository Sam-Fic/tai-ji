/**
 * workflow-viz overlay 壳的渲染层契约类型（workflow-visualization U4）。
 * 渲染层 props 契约——不进 shared 协议。
 */
import type { VizSkeleton } from '../canvas2/derive-runtime-canvas'

/**
 * 骨架不可得的归一错误形态：code = shared WorkflowDagReply 错误码闭集（RPC 成功返回
 * 的结构化错误臂）或 'channel'（RPC 通道错误——server 中央 catch 的 error envelope，
 * 无领域原因码）。两通道在 renderer 侧归一为「骨架不可得 + 原因码」的同一形态，
 * 归一动作归数据接线层，壳只消费（未知历史码直接呈 message）。
 *
 * [E28 收口] parse_failed/unsupported 历史码已随方言硬闸拆除退役——workflow2 骨架
 * 解析零否决权，parsed:false 随成功臂透出；legacy_format_unsupported = 旧格式 run
 * 一刀切拒读（裁决 2=A）。renderer 消费侧不再有 unsupported findings 面板与
 * parse_failed 重试入口。
 */
export interface WorkflowVizDagLoadError { // oe-exempt:20261002:framework:workflow-viz 分段视图模型/派生契约类型——类型契约先行、单实现常态
  /** 跟随 protocol WorkflowDagErrorCode 闭集 + 'channel'。 */
  code: 'legacy_format_unsupported' | 'no_script_source' | 'record_not_found' | 'path_rejected' | 'channel'
  message: string
}

/**
 * per-run DAG 缓存条目态（overlay 重构「per-run 骨架缓存与活跃 run」——api.md 契约）。
 * 缓存本体 = workflow-viz-overlay.ts 的 per-run Map（键含 sessionId），消费方 = 实例页容器
 * （run/WorkflowInstancePage，runDagStateOf 响应式读）与 overlay Host（激活 run 透传壳）。
 * loading = 无条目或拉取在途（缺省视图 = 加载态，不产空态误判）；ready = 骨架就绪
 * （skeleton 可能仍为 null——reply 无骨架字段，错误提示接管）；error = 骨架不可得
 * （error 持归一原因，skeleton 恒 null）。
 */
export interface WorkflowRunDagState { // oe-exempt:20261217:framework:per-run DAG 缓存条目数据形状契约（类型契约先行，消费面 = 实例页容器 + overlay Host）
  status: 'loading' | 'ready' | 'error'
  /** 静态骨架（ready 态；reply 无骨架字段 = null——壳侧错误提示接管）。 */
  skeleton: VizSkeleton | null
  /** 骨架不可得归一错误（error 态非 null；其余恒 null）。 */
  error: WorkflowVizDagLoadError | null
}
