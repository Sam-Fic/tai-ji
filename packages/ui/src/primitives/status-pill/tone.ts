/**
 * StatusPill 桌面档语义 tone 词表与配色映射（overlay-drawer 方案 C spec §4.1-5）。
 *
 * 独立 TS 单源：SFC 与消费方（renderer 等）同源导入类型；tone → 类映射只写此处
 * （badge = 边 + 软底 + 字色；tag = 仅字色）。
 */

export type StatusPillTone = 'accent' | 'success' | 'danger' | 'warn' | 'neutral'

/** badge 档语义色 → 边框 + 软底 + 字色（中性 = hairline 边无软底） */
export const STATUS_BADGE_TONE_CLASS: Record<StatusPillTone, string> = {
  accent: 'border-accent bg-accent-soft text-accent',
  success: 'border-success bg-success-soft text-success',
  danger: 'border-danger bg-danger-soft text-danger',
  warn: 'border-warn bg-warn-soft text-warn',
  neutral: 'border-hairline text-neutral-mid',
}

/** tag 档语义色 → 仅字色（密集位置不进底色） */
export const STATUS_TAG_TONE_CLASS: Record<StatusPillTone, string> = {
  accent: 'text-accent',
  success: 'text-success',
  danger: 'text-danger',
  warn: 'text-warn',
  neutral: 'text-neutral-mid',
}
