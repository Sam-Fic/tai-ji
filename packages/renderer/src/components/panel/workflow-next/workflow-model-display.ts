/**
 * workflow-next 模型 / 思考等级展示纯函数（run 详情、DAG 节点、半屏对话流、改模型浮卡共用）。
 *
 * 思考等级为什么必须派生而不是留空：引擎执行 step 时经宿主 resolveModel 解析，
 * 缺省 thinkingLevel 由宿主按「该模型最高可用档」补齐后写入 step.started.model——
 * 展示层若对缺省值留空或显示成空串，就会与执行事实不一致。因此这里按「显式值优先 →
 * 模型目录 supportedLevels 最高档 → 目录未知才回落『默认』文案」派生，保证显示值
 * 恒非空且语义与执行一致。
 */
import type { ProviderInfo } from '@taiji/shared'
import type { ModelSelection, WorkflowRunView, WorkflowStepView } from '@taiji/shared/workflow-next'
import { supportedLevelsOf } from '@/composables/features/new-task/supported-levels'
import {
  THINKING_LEVELS,
  highestAvailableLevel,
  isThinkingLevel,
} from '@/components/panel/thinking-levels'

export type Translate = (key: string) => string

/**
 * run 级生效模型：用户覆盖（modelOverride）> 初始模型（spec.initialModel）> 最高 stepIndex 的
 * step.model（与引擎 selectStepModelCandidate 的回落顺序同源）。steps 取最高 stepIndex
 * 而不是数组末位——视图约定升序，但用显式比较不依赖调用方排序假设。无任何来源返回 undefined。
 */
export function effectiveRunModel(view: WorkflowRunView): ModelSelection | undefined {
  if (view.modelOverride !== undefined) return view.modelOverride
  if (view.spec.initialModel !== undefined) return view.spec.initialModel
  let latest: WorkflowStepView | undefined
  for (const step of view.steps) {
    if (latest === undefined || step.stepIndex > latest.stepIndex) latest = step
  }
  return latest?.model
}

/** 模型引用文本 `provider/modelId`（查询 supportedLevelsOf 与展示共用同一拼接口径）。 */
export function modelRefText(model: ModelSelection): string {
  return `${model.provider}/${model.modelId}`
}

/**
 * 解析模型的有效思考等级：显式 thinkingLevel 直读；缺省时按模型目录 supportedLevels
 * 取最高可用档（与宿主缺省解析规则一致）；目录未知（provider/model 不在目录）返回
 * undefined，由 UI 回落「默认」文案——不猜档位也不留空。
 */
export function thinkingDisplayOf(
  model: ModelSelection,
  providers: readonly ProviderInfo[],
): string | undefined {
  const explicit = model.thinkingLevel
  if (explicit !== undefined && explicit !== '') return explicit
  const supported = supportedLevelsOf(modelRefText(model), providers)
  if (supported === undefined) return undefined
  return highestAvailableLevel(supported)
}

/**
 * 思考等级展示文本：合法档位 = 翻译 label + ` (${level})`（如「高 (high)」）；非法值原样返回
 * （宿主可能下发前端词表之外的档位字符串，原样展示不丢信息）。
 */
export function formatThinkingText(level: string, t: Translate): string {
  if (!isThinkingLevel(level)) return level
  const option = THINKING_LEVELS.find((item) => item.level === level)
  if (option === undefined) return level
  return `${t(option.labelKey)} (${level})`
}

/**
 * 模型 + 思考等级单行文本：`provider/modelId · 高 (high)`；缺省且目录未知时回落
 * `provider/modelId · 默认`（thinkingDefault）——绝不出现 `· ` 后空的空洞。
 */
export function formatModelWithThinking(
  model: ModelSelection,
  providers: readonly ProviderInfo[],
  t: Translate,
): string {
  const level = thinkingDisplayOf(model, providers)
  const thinking = level === undefined
    ? t('panel.workflowNext.thinkingDefault')
    : formatThinkingText(level, t)
  return `${modelRefText(model)} · ${thinking}`
}
