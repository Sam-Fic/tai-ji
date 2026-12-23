/**
 * 收纳完成通知的展示映射单点
 * TurnMeta（折叠分段标签 + 解释卡）与 Turn（展开明细行）共用——图标表、i18n 键表、
 * 明细行状态词派生都在此一处，渲染组件零第二份映射。数据行来自 core
 * deriveFoldedNoticeRows（载荷解析聚合轴 SSOT），本模块只做「行 → 文案/图标」。
 */
import { Bot, Boxes, Hourglass, Layers, SquareTerminal, Workflow } from '@lucide/vue'
import type { Component } from 'vue'
import type { FoldedNoticeRow, FoldedNoticeType } from '@taiji/core/domain/chat'

/** 类型 → 图标（bash 与 SystemNotice 结构化行同款终端图标；subagent-group 方框组 = 成员集合交付；quota-watch 沙漏 = 等待窗口翻新） */
export const FOLDED_TYPE_ICON: Record<FoldedNoticeType, Component> = {
  bash: SquareTerminal,
  subagent: Bot,
  workflow: Workflow,
  managed: Layers,
  'quota-watch': Hourglass,
  'subagent-group': Boxes,
}

/** 类型 → 折叠标签词键（整短语键：zh「已处理后台任务」/ en「Handled background tasks」各成段） */
export const FOLDED_TYPE_LABEL_KEY: Record<FoldedNoticeType, string> = {
  bash: 'panel.message.noticeFoldedBash',
  subagent: 'panel.message.noticeFoldedSubagent',
  workflow: 'panel.message.noticeFoldedWorkflow',
  managed: 'panel.message.noticeFoldedManagedSession',
  'quota-watch': 'panel.message.noticeFoldedQuotaWatch',
  'subagent-group': 'panel.message.noticeFoldedSubagentGroup',
}

/** 类型 → 解释卡词头类型词键 / 词义键（展开明细行类型列同用词头键） */
export const FOLDED_TYPE_WORD_KEY: Record<FoldedNoticeType, string> = {
  bash: 'panel.message.noticeTypeBash',
  subagent: 'panel.message.noticeTypeSubagent',
  workflow: 'panel.message.noticeTypeWorkflow',
  managed: 'panel.message.noticeTypeManagedSession',
  'quota-watch': 'panel.message.noticeTypeQuotaWatch',
  'subagent-group': 'panel.message.noticeTypeSubagentGroup',
}

export const FOLDED_TYPE_DESC_KEY: Record<FoldedNoticeType, string> = {
  bash: 'panel.message.noticeTypeDescBash',
  subagent: 'panel.message.noticeTypeDescSubagent',
  workflow: 'panel.message.noticeTypeDescWorkflow',
  managed: 'panel.message.noticeTypeDescManagedSession',
  'quota-watch': 'panel.message.noticeTypeDescQuotaWatch',
  'subagent-group': 'panel.message.noticeTypeDescSubagentGroup',
}

/** vue-i18n t 的结构化最小类型（useI18n().t 满足；named 参数按 i18n 显式命名形参传递） */
type Translate = (key: string, named?: Record<string, unknown>) => string

/**
 * 展开明细行状态词（§3.4：bash 显 exit N 字面量 / 超时词；其余类型三态词；
 * 中性 bash 非 timeout（exitCode null——转后台任务与被信号终止的显式后台任务，
 * 生产可达）不显状态——不冒充成败）。
 */
export function foldedStatusText(row: FoldedNoticeRow, t: Translate): string {
  if (row.type === 'bash') {
    if (row.endReason === 'timeout') return t('panel.message.noticeStatusTimeout')
    if (row.outcome === 'success') return 'exit 0'
    if (row.outcome === 'failed') return `exit ${row.exitCode}`
    return ''
  }
  if (row.outcome === 'success') return t('panel.message.noticeStatusSuccess')
  if (row.outcome === 'failed') return t('panel.message.noticeStatusFailed')
  return t('panel.message.noticeStatusNeutral')
}

/**
 * 展开明细行的可见副行正文：workflow 终局通知的错误原文 / 结果 / spill 与 run log 路径
 * 都在 fullText（= 通知 content）里，仅放 :title 时不可读——与摘要不同且不等于已单列
 * 的 id 时返回副行文本，其余类型维持单行（副行显隐单点在此）。
 */
export function foldedNoticeDetailText(row: FoldedNoticeRow): string | null {
  if (row.type !== 'workflow') return null
  if (row.fullText === '' || row.fullText === row.summary || row.fullText === row.id) return null
  return row.fullText
}
