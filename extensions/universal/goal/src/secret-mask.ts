/**
 * 高置信密钥遮蔽（纯函数，/no-ask 分支 3 objective 派生副本专用）。
 *
 * 为什么只做高置信形态（发现 g3-card-09-P1，sev1）：分支 3 把最近一条 user 消息
 * 全文写入 goal-state entry 并每轮回灌——用户粘贴的密钥随会话明文落盘。遮蔽
 * 只覆盖五类高置信词形（sk- / ghp_ / github_pat_ / AKIA+xox / PEM 私钥块），
 * 低置信启发式（通用随机串、自定义前缀）不做——误遮蔽会篡改 objective 语义，
 * 遮蔽是止损不是内容审查。
 *
 * 遮蔽形 = 保留首尾各 4 字符中间 ***；命中过短（无首尾保留余地）整体 ***。
 * 仅作用于 objective 派生副本：原 user 消息 entry 不动（session 文件是事实源），
 * goal-state entry 是本包自有衍生数据（ADR-0141 树内域），遮蔽在派生点生效。
 */

/** 遮蔽替换占位符。 */
const MASK_PLACEHOLDER = "***"

/** 保留首尾字符数（遮蔽形 head4***tail4）。 */
const KEEP_EDGE_CHARS = 4

/** 首尾两端数（head + tail）。 */
const EDGE_SIDES = 2

/** 首尾保留形态的最短命中长度（低于此整体 ***，避免 head/tail 重叠或放大）。 */
const MIN_KEEP_EDGE_LENGTH = KEEP_EDGE_CHARS * EDGE_SIDES + MASK_PLACEHOLDER.length

/**
 * 高置信密钥词形表（顺序即执行序：PEM 块最先——整块吞掉后块内 token 不再二次命中）。
 * 各 pattern 带边界 lookahead，防止把更长 token 截出假尾（如 sk-xxx1 与 sk-xxx12 相邻）。
 */
const SECRET_PATTERNS: readonly RegExp[] = [
	// PEM 私钥块：BEGIN…PRIVATE KEY…END 整块（含体）；单行化后换行已变空格，[\s\S] 兜底；
	// END 缺失（粘贴截断）时兜底吞到串尾，不留半截明文体。
	/-----BEGIN[ A-Z]*PRIVATE KEY-----[\s\S]*?(?:-----END[ A-Z]*PRIVATE KEY-----|$)/g,
	// OpenAI 形态
	/sk-[A-Za-z0-9-]{10,}(?![A-Za-z0-9-])/g,
	// GitHub 形态
	/ghp_[A-Za-z0-9]{10,}(?![A-Za-z0-9])/g,
	/github_pat_[A-Za-z0-9_]{10,}(?![A-Za-z0-9_])/g,
	// AWS access key id（AKIA + 恰 16 位大写数字）
	/AKIA[0-9A-Z]{16}(?![0-9A-Z])/g,
	// Slack 形态
	/xox[baprs]-[A-Za-z0-9-]{10,}(?![A-Za-z0-9-])/g,
]

/** 单个命中 → 遮蔽形：首尾各 4 字符保留，中间 ***；过短命中整体 ***。 */
function maskMatch(match: string): string {
	if (match.length < MIN_KEEP_EDGE_LENGTH) return MASK_PLACEHOLDER
	return `${match.slice(0, KEEP_EDGE_CHARS)}${MASK_PLACEHOLDER}${match.slice(-KEEP_EDGE_CHARS)}`
}

/**
 * 对文本做高置信密钥遮蔽（纯函数，不改传入串——字符串不可变，返回派生副本）。
 * 无命中时原样返回等值文本。
 */
export function maskSecrets(text: string): string {
	let out = text;
	for (const pattern of SECRET_PATTERNS) {
		out = out.replace(pattern, (m) => maskMatch(m));
	}
	return out;
}
