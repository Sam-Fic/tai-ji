/**
 * 消息身份契约（设计锁定，实现期不改）：单一 marker 形态 + legacy 只读兼容。
 *
 * 形态：runtime 在出站文本尾追加一次 ` <!--taiji:msg:<uuid>-->`（空格分隔——pi 的 `/skill:`
 * 与扩展命令都按首个空格切名，换行拼接会把标记并进命令名导致不命中）。标记不剥离、随文本
 * 落进 pi 会话文件，是跨 pi 边界唯一的身份载体；显示层与 LLM 上下文过滤统一消费本文件。
 *
 * 新写只写单形态（裸 uuid）；旧标记（`u-<uuid>` 前缀形态、旧换行分隔形态、旧 `m-` 收养形态）
 * 只读兼容：旧会话文件不可改写，历史消息的定位与显示剥离必须继续认它们。
 *
 * 本文件零外部依赖、纯 TS，可被 shared / runtime / core / renderer 直接 import；全仓禁止
 * 再手写 `<!--taiji:msg:` 正则（独立发布的 pi extension 经窄镜像常量同步，登记在
 * check-cross-process-literals）。
 */

/** uuid 字符结构单点（8-4-4-4-12 hex，小写）：消息身份全部正则由此段构造，禁他处手写。 */
export const MESSAGE_ID_UUID_SEGMENT = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'

/** 单形态 messageId 全串锚定正则（严格小写——大写 hex 不是任何产生方的输出，接受它等于给同一身份开第二种拼写）。 */
export const MESSAGE_ID_UUID_RE = new RegExp(`^${MESSAGE_ID_UUID_SEGMENT}$`)

/** 标记字面量前后缀：构造与窄镜像（独立发布 extension）共用的两个常量。 */
export const MESSAGE_MARKER_PREFIX = '<!--taiji:msg:'
export const MESSAGE_MARKER_SUFFIX = '-->'

/** runtime 出站追加标记时的分隔符（空格，见文件头为什么不是换行）。 */
export const MESSAGE_MARKER_SEPARATOR = ' '

/** 新写单形态标记字面量唯一构造点（入参 = 裸 uuid 的 messageId）。 */
export function markerLiteral(messageId: string): string {
  return `${MESSAGE_MARKER_PREFIX}${messageId}${MESSAGE_MARKER_SUFFIX}`
}

/** 出站文本尾追加标记（空格分隔，单次）。文本为空时仍产出带标记文本（纯图片消息也能被身份确认）。 */
export function appendMessageMarker(text: string, messageId: string): string {
  return `${text}${MESSAGE_MARKER_SEPARATOR}${markerLiteral(messageId)}`
}

/** 提取正则：新单形态（裸 uuid）与 legacy `u-<uuid>` 前缀形态都认；i 旗标容忍历史大写 hex。 */
const EXTRACT_MESSAGE_ID_RE = new RegExp(
  `<!--taiji:msg:(?:u-)?(${MESSAGE_ID_UUID_SEGMENT})-->`,
  'i',
)

/** 从文本中提取首个 messageId（新形态优先覆盖、legacy `u-` 只读兼容）；无标记返回 null。 */
export function extractMessageId(text: string): string | null {
  const matched = EXTRACT_MESSAGE_ID_RE.exec(text)
  return matched ? matched[1]!.toLowerCase() : null
}

/** 显示剥离正则（每次调用新建，避免 /g 的 lastIndex 状态跨消费方串扰）：剥标记本体 + 紧邻的单个分隔符（空格或换行）。 */
function markerWithSeparatorRe(): RegExp {
  return /[ \n]?<!--taiji:msg:[^>]*-->/g
}

/**
 * 剥除文本中的全部投递标记（显示层 / 草稿回填唯一实现）。
 *
 * 标记体取宽松 `[^>]*`：新单形态、legacy `u-<uuid>`、旧 `m-` 收养形态与残缺历史形态都剥；
 * 只剥标记与紧邻的单个前导分隔符，用户原文自身的尾随空白与其他字符保留（不 trimEnd）。
 */
export function stripMarkers(text: string): string {
  return text.replace(markerWithSeparatorRe(), '')
}

/** 单形态 messageId 形态校验（wire 层 fail-closed 入口；legacy `u-<uuid>` 不通过）。 */
export function isMessageId(value: unknown): value is string {
  return typeof value === 'string' && MESSAGE_ID_UUID_RE.test(value)
}
