/**
 * 投递身份的末标记提取（message-identity 的消费侧伴生契约，产生面文件保持不动）。
 *
 * 为什么取末个：权威标记由 runtime 在出站文本**最后**追加（先 skill/模板展开、后尾附
 * 标记），pi 侧还会在标记之后尾附图片归一化提示段（pi 1.8.0 _prepareRun /
 * _normalizeQueuedMessageImages）——用户正文内嵌的伪造标记字面（粘贴文档即可出现）位于
 * 真标记之前，恒不被末命中命中；而「首个命中」会被伪造段遮蔽，导致确认链误判与跨重启
 * 同 id 重发（message-domain prune G2-P1）。识别面 = 末个标记命中，构造性区分伪造段。
 */
import { MESSAGE_MARKER_PREFIX, MESSAGE_MARKER_SUFFIX, extractMessageId } from './message-identity'

/** 从文本中提取末个 messageId（权威标记恒为出站文本最后一个标记）；无标记返回 null。 */
export function extractLastMessageId(text: string): string | null {
  const end = text.lastIndexOf(MESSAGE_MARKER_SUFFIX)
  if (end < 0) return null
  const start = text.lastIndexOf(MESSAGE_MARKER_PREFIX, end)
  if (start < 0) return null
  return extractMessageId(text.slice(start, end + MESSAGE_MARKER_SUFFIX.length))
}
