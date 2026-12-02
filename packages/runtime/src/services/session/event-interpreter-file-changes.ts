/**
 * file_changes 帧发射状态（EventInterpreter 的协作对象；chat-log filelog F-R3）。
 *
 * 只承载「本轮该不该发 / 发到哪个宿主」的记账，不持有 diffChain：帧序三件套
 * （diffChain / turnGen / turnFinalizing）仍由 EventInterpreter 掌握（见其文件头
 * [T4 协作对象拆分] 的保留理由）。抽出本对象是为了让迟到守卫的日志形态与
 * 去重/锚点状态同源，避免调用点各写一份字符串。
 *
 * 三条状态事实：
 * - 宿主锚 = 最近一次实际发出的 file_changes 帧的 messageId。ready 恒复用它
 *   （不用 turn 末的 currentMessageId）——否则同一事实每回合换宿主，快照按记录
 *   重放后每条宿主各出一张卡（真机 F-R3 实测 ×3/×4 的根因）。
 * - 内容签名（内容 + status）= 全集语义下的「同一事实」。无写回合的
 *   tool_call_end / agent_end 重报同一工作区状态时按签名跳过，卡数不随回合数增长。
 * - 迟到守卫（turnFinalizing / turnGen）沿用 W18 帧序三件套语义，日志文案保持
 *   原样（诊断依赖这两条字符串）。
 */
import type { FileChange } from '@taiji/shared'

/** 本状态对象服务的两种帧：回合内实时与回合末全集。 */
/** [prune C7-6] 本文件内部发射状态词表，不对外导出。 */
type FileChangeSetEmissionStatus = 'accumulating' | 'ready'

function signatureOf(changes: readonly FileChange[]): string {
  // 稳定排序：防 status Map 迭代序抖动导致同一内容算出不同签名。
  return changes.map((change) => `${change.filePath}:${change.status}`).sort().join('|')
}

export class FileChangesEmissionState {
  private anchorMessageId: string | undefined
  private last: { signature: string; status: FileChangeSetEmissionStatus } | undefined

  /** turn-end 后迟到的 accumulating 直接压制（帧序不变量第 3 条）。 */
  suppressLateAccumulating(status: FileChangeSetEmissionStatus, turnFinalizing: boolean, sessionId: string): boolean {
    if (!turnFinalizing || status !== 'accumulating') return false
    console.debug(`[event-interpreter] file_changes accumulating suppressed by turnFinalizing sid=${sessionId}`)
    return true
  }

  /** 链上执行时已跨 turn 的迟到 accumulating（phase 区分 await 前后，检查覆盖整条链）。 */
  staleTurn(
    status: FileChangeSetEmissionStatus,
    capturedGen: number,
    currentGen: number,
    phase: 'pre' | 'post',
    sessionId: string,
  ): boolean {
    if (status !== 'accumulating' || capturedGen === currentGen) return false
    console.debug(
      `[event-interpreter] file_changes accumulating dropped by turn-generation guard${phase === 'post' ? ' (post-await)' : ''} sid=${sessionId}`,
    )
    return true
  }

  /** 宿主解析：accumulating 挂当前消息；ready 复用最近一次实发宿主（见文件头宿主锚）。 */
  resolveMessageId(status: FileChangeSetEmissionStatus, currentMessageId: string | undefined): string | undefined {
    return status === 'accumulating' ? currentMessageId : (this.anchorMessageId ?? currentMessageId)
  }

  /** 内容签名去重：accumulating 内容变了就发；ready 需 status 推进时放行。 */
  isDuplicate(changes: readonly FileChange[], status: FileChangeSetEmissionStatus): boolean {
    const signature = signatureOf(changes)
    const last = this.last
    return last !== undefined
      && (status === 'accumulating'
        ? last.signature === signature
        : last.signature === signature && last.status === 'ready')
  }

  remember(changes: readonly FileChange[], status: FileChangeSetEmissionStatus, messageId: string): void {
    this.anchorMessageId = messageId
    this.last = { signature: signatureOf(changes), status }
  }
}
