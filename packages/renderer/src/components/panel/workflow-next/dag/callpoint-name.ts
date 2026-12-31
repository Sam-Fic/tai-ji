/**
 * 调用点显示名派生纯函数。自 24aa44a52~1 callpoint-name.ts 恢复（标记单源改从
 * @taiji/shared/workflow-next 的 WORKFLOW_DAG_VAR_MARKER 取——extension-protocol
 * workflow-contract 的 re-export，产出/展示同一常量）。
 *
 * 输入 = 解析器产出的模板名（字面段 + `${…}` 变量段合成标记，或非静态整段 `*`），
 * 输出 = 调用点显示名：剥掉全部 `${…}` 段后拼接剩余静态段、折叠相邻重复分隔符、
 * 清理首尾分隔符。静态段拼接（而非仅取首段）保住同族变体的消歧。
 * 悬停 title 与 legacy 匹配层（matchPattern）仍消费完整模板名——显示名只影响卡片
 * 标题渲染，不进匹配协议。
 *
 * 兜底：静态段拼空（名字全动态）→ 原样返回模板名；通配 `*`（名字非静态）不含
 * `${…}` 段，替换后原样返回。
 */

import { WORKFLOW_DAG_VAR_MARKER } from '@taiji/shared/workflow-next'

/** 模板名变量段合成标记（解析器折叠动态段的产物，字面 U+2026 省略号；单源消费）。 */
export const VAR_MARKER = WORKFLOW_DAG_VAR_MARKER

/** 名称分隔符（拼接后相邻游程折叠为首字符 + 首尾清理）。 */
const SEPARATOR_RUN_RE = /[-_./ ]+/g
/** 首尾分隔符清理。 */
const EDGE_SEPARATOR_RE = /^[-_./ ]+|[-_./ ]+$/g

/**
 * 调用点显示名：模板名剥 `${…}` 段 → 拼接静态段 → 相邻分隔符游程折叠为首字符 →
 * 清首尾。样本：`诊断-${…}-f${…}-r${…}` → `诊断-f-r`；`*` → `*`（原样）。
 */
export function callpointDisplayName(templateName: string): string {
  if (!templateName.includes(VAR_MARKER)) return templateName
  const displayName = templateName
    .split(VAR_MARKER)
    .join('')
    .replace(SEPARATOR_RUN_RE, (run) => run[0] ?? run)
    .replace(EDGE_SEPARATOR_RE, '')
  return displayName.length > 0 ? displayName : templateName
}
