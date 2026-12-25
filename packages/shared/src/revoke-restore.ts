/**
 * 草稿还原纯函数族（message revoke 设计 §3.3 D7；标记构造/提取/剥离单源在
 * message-identity.ts，本文件只是撤回草稿还原的组装层，不再是剥离实现 SSOT）。
 *
 * 输入形态（session.revokeMessage reply 的 content）= transcript user entry 原文，尾附单
 * 投递标记：`原文 <!--taiji:msg:<messageId>-->`（runtime 空格分隔尾附；旧会话文件为换行
 * 分隔或 `u-<uuid>` 前缀形态，stripMarkers 只读兼容）。
 *
 * 剥除语义（唯一口径）：剥标记本体与其紧邻的单个前导分隔符（空格或换行），用户原文自身
 * 的尾随空白与一切其他字符保留（不 trimEnd，回草稿尾换行不丢）。
 */
import { MESSAGE_MARKER_PREFIX, MESSAGE_MARKER_SUFFIX, stripMarkers } from './message-identity'

/** 标记定位正则（宽松体，由 message-identity 常量构造；每次调用新建防 /g lastIndex 串扰）。 */
function markerRe(): RegExp {
  return new RegExp(`${MESSAGE_MARKER_PREFIX}[^>]*${MESSAGE_MARKER_SUFFIX}`, 'g')
}

/** 剥除全部投递标记（草稿还原 / 队列 preview 共用入口，委托 message-identity stripMarkers）。 */
export function stripDeliveryMarkers(text: string): string {
  return stripMarkers(text)
}

/**
 * 撤回 reply 的草稿还原（合批退役，单标记形态）。
 *
 * 尾锚单标记：标记是全文末尾（runtime 恒尾附）→ 剥标记回草稿（前导分隔符空格/换行都认，
 * 剥后不残留空格——stripMarkers 单源处理）。其余形态（无标记 / 单标记不在末尾 / 多标记 =
 * 旧合批残留或异常 reply）整条原样返回，不剥任何标记——误剥用户字面 = 内容丢失，宁合不裂。
 */
export function restoreRevokedDraft(content: string): string {
  const matches = Array.from(content.matchAll(markerRe()))
  if (matches.length === 1) {
    const m = matches[0]!
    if ((m.index ?? 0) + m[0].length === content.length) return stripDeliveryMarkers(content)
  }
  return content
}
