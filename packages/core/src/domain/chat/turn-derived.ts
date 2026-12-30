/**
 * turn 标量派生纯函数（chat 域）：回合成员 → 标量信号的唯一判定点。
 *
 * - isStreaming 期望值（MessageTurn 派生字段）：turnFromGroup 构造 / reuseOrRebuildTurn
 *   复用校正 / redriveLastTurnStreaming 快路径重驱动三处共用同一判定，不另设第二套口径
 * - hasFoldable（MessageTurn 派生字段）：chevron 渲染门
 * - countThinking / countToolCalls / hasFailedTool：折叠条 badge 与 trace 失败红框判定
 *
 * 纯函数（零 Vue/renderer 依赖）；消费方经 message-turns 原位 re-export（import 路径零改动）。
 */
import type { Message } from '@taiji/shared'
// 与 message-turns 仅类型相贯（type import 编译期擦除，无运行时环）
import type { MessageTurn } from './message-turns'
// 正文块计数与 trace 区渲染单元同口径（expandAssistantBlocks 产出），不另设第二套 text 块判定
import { expandAssistantBlocks } from './assistant-blocks'

/**
 * turn 派生字段：isStreaming（「回合是否仍在途产出」）。
 * [chat-log T-a2] 改源（design.md「回合级在途派生点改源」表第 5 行）：新来源 =
 * `turnInFlight`（仅末位回合——回合级在途，工具执行窗口内保持 true）∨ 末位 assistant
 * 仍处消息级流式相位（message_end 应用前——末块未闭合）。
 * [HISTORICAL] [chat-flow-consistency D2] 双工作态并存语义随规则 2 退役自然消失：旧回合
 * 的 assistant 在各自 message_end 即落终态，不再保持 streaming 到回合级收尾。
 * forceWorking 仍只作用于末位回合（虚拟会话历史回合无 streaming assistant 天然 false）。
 */
export function computeIsStreaming(
  assistants: Message[],
  isLastTurn: boolean,
  forceWorking: boolean,
  turnInFlight = false,
): boolean {
  if (isLastTurn && (forceWorking || turnInFlight)) return true
  const last = assistants[assistants.length - 1]
  return last?.status === 'streaming'
}

/**
 * 展开入口的块级判据（单 pass，chat-turn-fold-redesign §1 + auto-retry-aggregate 方案 A）：
 * - 正文块数 > 1：折叠态只保留末位一条正文，多正文 turn 缺展开入口 = 中间正文折叠后不可达；
 * - 含 retry 过程块：已被 pi 恢复机制省略的中间失败（Message.retryOmitted）只以过程聚合卡
 *   retry 行呈现，折叠态末位正文之外全收起——无入口则 retry 行不可达（典型形态：
 *   non-reasoning 模型首 token 即 ECONNRESET 后重试成功，回合内只有 retry 块 + 一条纯 text）。
 * 两判据都直接查 expandAssistantBlocks 产物，零第二套条件：text 计数与 trace 区渲染单元同源
 * （ADR-0122 error 宿主块同计）；retry 判定与 assistant-blocks.ts 的 retryBlockOf 产出条件
 * 严格同源——同一展开函数的 `b.kind === 'retry'`（retry 块只由 retryBlockOf 产）。提前退出：
 * 命中 2 条正文或 1 个 retry 块即返；纯 text 单正文 turn 走完全程但只此一 pass。
 */
function hasFoldableBlocks(assistants: Message[]): boolean {
  let textCount = 0
  for (const m of assistants) {
    for (const b of expandAssistantBlocks(m)) {
      if (b.kind === 'retry') return true
      if (b.kind === 'text') {
        textCount += 1
        if (textCount > 1) return true
      }
    }
  }
  return false
}

/**
 * turn 派生字段：是否有展开入口（chevron 渲染门）。四判据任一命中：
 * - 含 thinking/toolCalls 块（折叠态过程段收进聚合块，展开才见）
 * - 正文块数 > 1（折叠态中间正文收起，展开才见——多正文纯 text turn 的唯一入口）
 * - 被收纳完成通知（折叠标签 / 明细行同受展开门控），计入口径与块同权。
 * - 含已省略的自动重试过程块（auto-retry-aggregate 方案 A）：折叠态默认只剩末位正文，
 *   retry 行只在过程聚合卡内——展开才能看到（见 hasFoldableBlocks 同源判据注释）。
 */
export function computeHasFoldable(assistants: Message[], foldedNotices?: Message[]): boolean {
  return (
    assistants.some(
      (m) => (m.thinking?.length ?? 0) > 0 || (m.toolCalls?.length ?? 0) > 0,
    ) ||
    hasFoldableBlocks(assistants) ||
    (foldedNotices?.length ?? 0) > 0
  )
}

/** 统计 turn 内 thinking 块数（折叠条 badge） */
export function countThinking(turn: MessageTurn): number {
  return turn.assistants.reduce((sum, m) => sum + (m.thinking?.length ?? 0), 0)
}

/** 统计 turn 内 toolCall 块数（折叠条 badge） */
export function countToolCalls(turn: MessageTurn): number {
  return turn.assistants.reduce((sum, m) => sum + (m.toolCalls?.length ?? 0), 0)
}

/** turn 是否含失败的 tool（影响 trace 渲染：失败 tool 整块红框） */
export function hasFailedTool(turn: MessageTurn): boolean {
  return turn.assistants.some((m) =>
    m.toolCalls?.some((t) => t.status === 'error'),
  )
}
