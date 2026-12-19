/**
 * 流式期未闭合代码块的尾部视窗（thinking-liveness 后续「机制 1」）。
 *
 * 存在理由：未闭合 fence 流式期以纯文本呈现已到达源码（此前只有 loader + 语言名，整块代码在
 * 闭合 / complete 时才一次涌出）。纯文本 `<pre>` 每帧随文本增长重排，成本 ∝ 行数；一个几千行的
 * 文件倾倒会让每帧 layout 变成 10ms+ 的长任务——正是「卡住然后一大堆」的另一半来源。给流式期
 * 一个**尾部行数上限**：只呈现最后 maxLines 行，每帧 layout 成本有上界；终态（finalize）完整渲染
 * 不受此限。被省略的行数回给 UI 作提示（"前 N 行已到达，完成后完整显示"）。
 *
 * 纯函数、零 IO、零定时器；视窗从尾部定位（lastIndexOf 向前找换行），不切分行数组。
 */
/** 流式期最多呈现的尾部行数（每帧 layout 成本上界；终态完整渲染不受此限）。 */
export const MAX_STREAM_LINES = 500

export interface StreamTailView { // oe-exempt:20261212:framework:ports/DI 契约接口先立、单实现常态（oe-assert.sh 头部指引：本仓类型契约先行）
  /** 视窗文本（content 的后缀；不足 maxLines 行时即 content 本身） */
  text: string
  /** 视窗之前被省略的行数（0 = 全部呈现）。命名避开 `hidden`：那是会话 hidden/surface 守护词（check-session-hidden-surface） */
  omitted: number
}

/**
 * 取 content 尾部最多 maxLines 行。行以 '\n' 分隔；maxLines ≤ 0 视为不呈现任何行（omitted = 总行数）。
 * 末尾换行视为一个空行边界（与编辑器行计数一致，提示数字无需精确到个位数以外的语义）。
 */
export function streamTailView(content: string, maxLines: number): StreamTailView {
  if (maxLines <= 0) return { text: '', omitted: countLines(content) }
  let from = content.length - 1
  let idx = content.length
  for (let lines = 0; lines < maxLines; lines++) {
    // from < 0 = 已消费到行首：lastIndexOf 负值会被钳到下标 0，反复命中已消费的首换行
    if (from < 0) return { text: content, omitted: 0 }
    const prev = content.lastIndexOf('\n', from)
    if (prev === -1) return { text: content, omitted: 0 }
    idx = prev + 1
    from = prev - 1
  }
  let omitted = 0
  for (let i = 0; i < idx; i++) if (content[i] === '\n') omitted += 1
  return { text: content.slice(idx), omitted }
}

function countLines(content: string): number {
  let n = 0
  for (let i = 0; i < content.length; i++) if (content[i] === '\n') n += 1
  return content.length === 0 ? 0 : n + 1
}
