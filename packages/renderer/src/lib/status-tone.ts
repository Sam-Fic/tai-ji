/**
 * 状态语义色映射单源（overlay-drawer 方案 C G8：「同一域的状态映射表只写一处」）。
 *
 * 本文件只做「域状态 → 语义 tone 词」的映射；tone → CSS 类的解析单点在
 * `@taiji/ui` StatusDot（DESKTOP_TONE_CLASS，中性 opacity 40%/50% 内建单源）。
 * 消费方渲染圆点一律经 `<StatusDot :tone="...">`，禁止手拼语义色与透明度组合类。
 */

/** 圆点语义 tone 词表（与 StatusDot 桌面 tone 档同构；类型重复声明为零依赖代价） */
export type DotTone =
  | 'accent'
  | 'success'
  | 'danger'
  | 'warn'
  | 'neutral'
  | 'neutral-pending'
  | 'neutral-terminal'

/** run 状态 → 圆点语义色（running 强调 / 终态成败 / pending 40% / 其余终态中性 50%）。
 * 消费方：overlay L2 run tab / 实例页页头图例 / 工作流列表行 / AgentPane 实例 tab。 */
export function runDotTone(status: string, outcome?: string): DotTone {
  if (status === 'running') return 'accent'
  if (outcome === 'done') return 'success'
  if (outcome === 'failed') return 'danger'
  if (status === 'pending') return 'neutral-pending'
  return 'neutral-terminal'
}

export type CanvasPhaseTone = 'accent' | 'success' | 'warn' | 'neutral'

/** 画布阶段 → 语义色（growing accent / reviewing warn / converged success；未知中性）。
 * 消费方：画布列表行阶段标签 / 画布详情头阶段徽标（共用 StatusBadge 同源）。 */
export function canvasPhaseTone(phase: string): CanvasPhaseTone {
  if (phase === 'reviewing') return 'warn'
  if (phase === 'converged') return 'success'
  if (phase === 'growing') return 'accent'
  return 'neutral'
}
