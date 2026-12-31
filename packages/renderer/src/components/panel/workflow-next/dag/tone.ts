/**
 * workflow-next DAG 状态点着色的单一事实源。自 24aa44a52~1 tone.ts 适配：状态词表 =
 * StepStatus（workflow-next 无 retrying/skipped 七态——attempt>1 的重派由实例小卡
 * 角标承载；run 终局后零实例的节点淡化由 data-state=skipped 承载，不占 dot 词表）。
 *
 * 实例小卡与节点主体共同消费 dotTone——「同语义同色」由类名同源构造性保证。
 * 每个状态恰好返回一个 fill 类（消费方不得再挂基础 fill 类）：Tailwind 同属性任意值
 * 工具类按值字母序发射，「基础类 + tone 类」并存时后发覆盖 tone 色——单 fill 类消竞争。
 * 停止叠加（stopTone）优先于步态：run 停止时在途节点不脉冲、着色随 run 级形态。
 */

/** 步实例 dot 静态色类（无脉冲）。 */
export function dotTone(status: string, stopTone?: 'neutral' | 'failed' | null): string {
  if (stopTone === 'neutral') return 'fill-[var(--neutral-dim)]'
  if (stopTone === 'failed') return 'fill-[var(--danger)]'
  switch (status) {
    case 'running':
      return 'fill-[var(--accent)]'
    case 'done':
      return 'fill-[var(--success)]'
    case 'failed':
      return 'fill-[var(--danger)]'
    case 'interrupted':
    case 'cancelled':
    default:
      return 'fill-[var(--neutral-dim)]'
  }
}

/** 未触发态 dot 类（0 实例占位卡无实例状态，不进步态词表）：中性色 + 淡化。 */
export const UNTRIGGERED_DOT_TONE = 'fill-[var(--neutral-dim)] opacity-60'

/** 实例小卡边框着色（done/failed 染对应状态线；其余中性——状态语义归实例卡，主体恒中性）。 */
export function chipEdgeTone(status: string): string {
  if (status === 'done') return 'stroke-[var(--success-ring)]'
  if (status === 'failed') return 'stroke-[var(--danger-ring)]'
  return 'stroke-[var(--border)]'
}
