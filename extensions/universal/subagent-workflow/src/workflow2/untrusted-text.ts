/**
 * 不可信文本 → system prompt 的出站唯一实现（单行化 + 定长截断 + XML 实体转义）。
 *
 * 为什么需要这一层：注入进 system prompt 的文本有一大半不是本项目写的——项目级
 * `.pi/workflows/*.js` 的 `@pi-meta`、用户级脚本、仓库内文件名、运行时错误消息，
 * 全部来自**不可信输入**（clone 任意仓库即执行）。它们在提示词里只有「数据」身份，
 * 一旦能自带换行就能伪造出顶层指令行，一旦能自带 `<` / `>` 就能提前闭合注入段
 * （`</available_workflows>`）把后续文本放到段外。防线因此固定两条动作：
 *   ① 单行化——任何 C0/C1 控制字符与空白串压成一个半角空格（换行不再能开启新行）；
 *   ② XML 实体转义——`& < > " '` 全部实体化（标签结构不可能被内容改写）。
 * 顺序是「先压平 → 再按预算截断 → 最后转义」：先转义再截断会把实体切成 `&amp` 这类
 * 半截串（产出坏 XML），先截断再转义则截断长度按可见字符计算（`&` 膨胀 5 倍发生在
 * 预算之后，不影响条目数预算语义）。
 *
 * 为什么转义只在本模块内做一次：本仓 XML 注入段（`<available_subagents>` /
 * `<available_workflows>` / `<available_provider_models>`）的转义单点在
 * `@zhushanwen/subagent-core` 的 `escapeXml`（renderXmlSection 家族）。经那条渲染
 * 管道的文本**只能**取本模块的 `collapseToSingleLine`——再转义一次会产出
 * `&amp;lt;`（双重转义，模型读到的是字面实体而不是内容）。`sanitizeUntrustedText`
 * （含转义）的服务对象是「不经 core XML 渲染器、直接拼进提示词的消费点」
 * （run 名等自由文本），它复用的也是 core 那一个 `escapeXml`，不是第二份实现。
 *
 * 截断只做「上限」不做「摘要」：句末断句语义属 core `summarizeDescription`
 * （workflow 条目描述专用），本模块只保证输出长度可控。
 */

import { escapeXml } from "@zhushanwen/subagent-core";

/**
 * 控制字符与空白串（C0 `\u0000-\u001f` 含 \n\r\t、C1 `\u007f-\u009f`）。
 * 压缩而不是删除：`a\nb` 与 `ab` 是不同信息，压成 `a b` 保留可读性。
 */
const CONTROL_OR_WHITESPACE_RUN = /[\u0000-\u001f\u007f-\u009f]+/g;

/** 截断标记（与 core summarizeDescription 同字符，观感一致）。 */
const ELLIPSIS = "…";

/**
 * 单行化：控制字符与空白串 → 单个半角空格，去首尾空白。
 *
 * 仅供**已经**走 XML 渲染器的通道使用（core escapeXml 承接转义）；直接拼提示词的
 * 消费点用 `sanitizeUntrustedText`。空/仅空白输入返回空串（调用方据空串判「无内容」
 * 而不是渲染空标签）。
 */
export function collapseToSingleLine(raw: string): string {
	return raw.replace(CONTROL_OR_WHITESPACE_RUN, " ").trim();
}

/**
 * 按码点预算截断（代理对/emoji 不被切成半个字符）。`maxLength` 是**含省略号**的
 * 输出上限；`maxLength <= 0` 返回空串（预算不允许产出任何字符）。
 */
function truncateToBudget(text: string, maxLength: number): string {
	if (maxLength <= 0) return "";
	const codePoints = [...text];
	if (codePoints.length <= maxLength) return text;
	return `${codePoints.slice(0, Math.max(0, maxLength - 1)).join("")}${ELLIPSIS}`;
}

/**
 * 不可信文本的完整出站形态：单行化 → 按 `maxLength` 码点预算截断（省略号计入预算）
 * → XML 实体转义。空/仅空白输入返回空串。
 *
 * @param raw 任意来源文本（脚本 @pi-meta、run 名、错误消息……）
 * @param maxLength 输出字符上限（含省略号）；省略 = 不截断（调用方自带长度约束时用）
 */
export function sanitizeUntrustedText(raw: string, maxLength?: number): string {
	const singleLine = collapseToSingleLine(raw);
	if (singleLine === "") return "";
	const bounded = maxLength === undefined ? singleLine : truncateToBudget(singleLine, maxLength);
	return escapeXml(bounded);
}
