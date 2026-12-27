/**
 * workflow-next 域状态 → 语义 tone 映射单源（lib/status-tone 同域约定：同一域的
 * 状态映射表只写一处；tone → CSS 类的解析单点在 @taiji/ui StatusDot / StatusPill）。
 *
 * 输入是 runtime 投影下发的 RunStatus 视图字段（redesign §8.1），本文件只做展示层
 * 映射（view 字段 → tone 词），不产生任何视图模型字段（零派生纪律的展示层边界）。
 */
import type { RunStatus, StepStatus } from '@taiji/shared/workflow-next'
import type { StatusPillTone } from '@taiji/ui'

/**
 * run 状态 → 语义 tone（running 强调 / interrupted 待裁决 warn / 终态成败 /
 * cancelled 中性终态）。返回值同时是 StatusPill tone 与 StatusDot DotTone 的合法词
 * （DotTone 超集包含 StatusPillTone 五词）。
 */
export function workflowNextStatusTone(status: RunStatus): StatusPillTone {
  switch (status) {
    case 'running':
      return 'accent'
    case 'interrupted':
      return 'warn'
    case 'completed':
      return 'success'
    case 'failed':
      return 'danger'
    case 'cancelled':
      return 'neutral'
  }
}

/**
 * step 状态 → 语义 tone：step 词表比 run 词表多 'done'（settled 成功），映射到语义相同的
 * 'completed' 后复用 run 映射；其余四词两表同值直通。
 */
export function workflowStepStatusTone(status: StepStatus): StatusPillTone {
  return workflowNextStatusTone(status === 'done' ? 'completed' : status)
}
