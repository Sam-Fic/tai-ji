/**
 * result 末 user 后窗口共享读取器（Slice A）：与旧 extractFinalAssistantText 逐字节等价。
 *
 * 规则：找最后一条 UserMessageView（无 user 时窗口起点 = 0，与旧实现一致），其后所有
 * AssistantMessageView 的 text 块按消息内 '' 拼接、跨消息非空过滤后以 '\n\n' 连接。
 */
import type { TranscriptItem } from './transcript.js'

export function readResultWindow(items: readonly TranscriptItem[]): string {
  let lastUser = -1
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i]!.kind === 'user') {
      lastUser = i
      break
    }
  }
  const texts: string[] = []
  for (let i = lastUser + 1; i < items.length; i++) {
    const item = items[i]!
    if (item.kind !== 'assistant') continue
    const text = item.contentBlocks
      .filter((block) => block.type === 'text')
      .map((block) => (typeof block.text === 'string' ? block.text : ''))
      .join('')
    if (text.length > 0) texts.push(text)
  }
  return texts.join('\n\n')
}
