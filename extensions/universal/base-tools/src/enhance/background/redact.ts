/**
 * 回显面密钥脱敏（prune F09-1 修复；单一实现）。
 *
 * 作用域 = **模型/用户可见的回显面**：bash 后台启动回执的命令行、bash_output 的
 * command/output 字段、完成通知的 command head 与 Last lines。磁盘原文
 * （cmd.sh / `<taskId>.log` / registry.json 的 command 与 tailSummary）**有意不脱敏**：
 * 那是事后取证的唯一证据源（比对命令复现失败、审计调用、排障时看清真实参数），
 * 一旦脱敏就不可逆地失真，而任务输出本体也必须能被读取——落盘明文是功能，不是
 * 疏忽。代价：本机数据目录树下仍是明文（已登记于 findings F09-1 note），本函数
 * 只保证凭据不再进入模型上下文（远端 LLM / 会话记录 / 通知流）。
 *
 * 判定方向一律「宁可多遮」：误遮只损失一行可读性（原文仍在 .log 与 registry），
 * 漏遮等于凭据外泄。因此长串判定不追求精确熵估计，只做形态判据。
 *
 * 覆盖形态（与 findings F09-1 对齐）：
 *  - 前缀型 token：`sk-` / `sk-ant-` / `ghp_`·`gho_`·`ghu_`·`ghs_`·`ghr_` /
 *    `github_pat_` / `xox[baprs]-` / `AKIA`·`ASIA`（AWS access key id）
 *  - `Bearer <token>`（Authorization 头形态）
 *  - PEM 私钥整段：`-----BEGIN [LABEL]PRIVATE KEY-----` 到成对的 `-----END ...-----`；
 *    截断导致 END 缺失时遮蔽到文本末尾（回执只保留前 80 字符，END 结构性常在窗外）
 *  - 长高熵串：≥32 字符且同时含大写、小写、数字的 `[A-Za-z0-9+=]` 连续串
 *
 * 有意不覆盖（保守取舍，误伤代价 > 漏遮代价）：
 *  - 纯 hex 长串（40 位 git sha、64 位摘要）——它们与用户真实要看的内容同形，
 *    误遮会让输出不可核对；代价是纯 hex 编码的密钥漏遮
 *  - camelCase / 长标识符（无数字时）与含 `-` / `_` / `/` 的长串——路径与代码标识符
 *    在输出里极常见，纳入判据会大面积误遮（`sk-` / `xoxb-` 这类已知前缀仍按前缀规则遮）
 *  - 裸 `token=...` / `api_key=...` 赋值形态——赋值键名不是凭据形态本身，纳入会遮掉
 *    大量正常输出（配置示例、测试用例）；调用方的真实凭据多为上面已覆盖的 token 形态
 *
 * 遮蔽形态统一 `<前缀>***REDACTED***`：保留前缀便于识别类型，遮蔽值不保留任何字符
 * （保留首尾字符的「部分遮蔽」形态对短 token 基本等于泄露）。
 */

/** 遮蔽占位（不含任何原值字符）。 */
const MASK = "***REDACTED***";

/** 长高熵串的最小长度（与 findings 口径一致）。 */
const LONG_TOKEN_MIN_LENGTH = 32;

/** 长串候选字符集：base64 字母表 + 数字（不含 `/` `-` `_`，见文件头「不覆盖」）。 */
const LONG_TOKEN_PATTERN = new RegExp(`[A-Za-z0-9+=]{${LONG_TOKEN_MIN_LENGTH},}`, "g");

/**
 * 前缀型 token 规则：前缀保留（类型可辨），值整体遮蔽。
 *
 * 顺序敏感：`sk-ant-` 必须先于 `sk-`（后者的字符集含 `-`，会吞掉 `ant-` 段）。
 *
 * 注：`***REDACTED***` 自身不被任何规则重复命中（`*` 不在各规则的字符集内），
 * 本函数对已脱敏文本幂等。
 */
const PREFIX_TOKEN_RULES: ReadonlyArray<{ pattern: RegExp; maskPrefix: (prefix: string) => string }> = [
	{ pattern: /\b(sk-ant-)[A-Za-z0-9_-]{8,}/g, maskPrefix: (prefix) => `${prefix}${MASK}` },
	{ pattern: /\b(sk-)[A-Za-z0-9_-]{8,}/g, maskPrefix: (prefix) => `${prefix}${MASK}` },
	{ pattern: /\b(github_pat_)[A-Za-z0-9_]{16,}/g, maskPrefix: (prefix) => `${prefix}${MASK}` },
	{ pattern: /\b(gh[pousr]_)[A-Za-z0-9]{16,}/g, maskPrefix: (prefix) => `${prefix}${MASK}` },
	{ pattern: /\b(xox[baprs]-)[A-Za-z0-9-]{8,}/g, maskPrefix: (prefix) => `${prefix}${MASK}` },
	{ pattern: /\b(AKIA|ASIA)[0-9A-Z]{16}\b/g, maskPrefix: (prefix) => `${prefix}${MASK}` },
];

/** Authorization 头形态：`Bearer <token>` → `Bearer ***REDACTED***`。 */
const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9\-._~+/]{8,}=*/gi;

/**
 * PEM 私钥块：一条规则同时覆盖成对块与截断块——body 非贪婪吃到成对的 END，
 * 没有 END（回执 80 字符窗截断形态）则吃到文本末尾。label 覆盖 RSA / EC / DSA /
 * OPENSSH / ENCRYPTED 等，反向回引保证 BEGIN 与 END 的 label 一致。
 */
const PEM_BLOCK_PATTERN = /-----BEGIN ((?:[A-Z0-9]+ )*)PRIVATE KEY-----([\s\S]*?)(-----END \1PRIVATE KEY-----|$)/g;

/** 纯 hex 长串（git sha / 摘要）不判为密钥：用户核对内容时不可误遮。 */
const PURE_HEX_PATTERN = /^[0-9a-fA-F]+$/;

/**
 * 长串是否按密钥遮蔽：三字符类齐全（大写 + 小写 + 数字）才视为高熵凭据形态。
 * 缺任一类的长串与用户真实要看的内容（标识符、路径段、sha、slug）同形，不遮。
 */
function isHighEntropyLongToken(token: string): boolean {
	if (PURE_HEX_PATTERN.test(token)) return false;
	return /[A-Z]/.test(token) && /[a-z]/.test(token) && /[0-9]/.test(token);
}

function maskPem(label: string, end: string): string {
	return `-----BEGIN ${label}PRIVATE KEY-----${MASK}${end}`;
}

/**
 * 回显面脱敏入口：所有模型/用户可见的文本在渲染前经过本函数。
 * 纯函数、无状态、幂等（对已脱敏文本再跑一遍结果不变）。
 */
export function redactSecrets(text: string): string {
	if (text === "") return text;
	let out = text;
	for (const rule of PREFIX_TOKEN_RULES) {
		out = out.replace(rule.pattern, (_match, prefix: string) => rule.maskPrefix(prefix));
	}
	out = out.replace(BEARER_PATTERN, `Bearer ${MASK}`);
	out = out.replace(PEM_BLOCK_PATTERN, (_match, label: string, _body: string, end: string) =>
		maskPem(label, end),
	);
	out = out.replace(LONG_TOKEN_PATTERN, (token: string) => (isHighEntropyLongToken(token) ? MASK : token));
	return out;
}
