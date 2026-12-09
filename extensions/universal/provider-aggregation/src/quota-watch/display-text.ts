/**
 * 面向用户/模型文本的压平与脱敏纯函数族（card-04-1 / card-07-7 / card-09-2）。
 *
 * 用户可控或配置可控的字符串（provider id、modelId、路由名、命令参数）进入回执、
 * 提醒正文、工具错误前统一过本模块：
 *  - flattenSingleLine：控制字符（含换行）压成空格并截断——消息正文保持单行，防止
 *    伪造出第二条带前缀的提示行；
 *  - displayProviderId：provider id 位的字符集限制（保留 [A-Za-z0-9._-]，其余替换为 _）；
 *  - redactSecrets：敏感形态（sk- 类 token、GitHub token、Bearer 头值）打码，回执与
 *    工具错误不留原文。
 */

/** 控制字符（含 CR/LF/TAB）与 DEL。 */
const CONTROL_CHARS = /[\u0000-\u001f\u007f]+/g
/** 连续空白（压平后的多空格折叠）。 */
const COLLAPSED_WHITESPACE = /\s+/g
/** provider id 位允许的字符集（与命令参数文法同族；非法字符替换为 _）。 */
const UNSAFE_PROVIDER_ID_CHARS = /[^A-Za-z0-9._-]+/g
/** sk- 形态 API key（含连字符/下划线主体）。 */
const SK_TOKEN = /\bsk-[A-Za-z0-9_-]{8,}\b/g
/** GitHub 形态 token。 */
const GITHUB_TOKEN = /\b(?:gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,})\b/g
/** Bearer 头值（保留 scheme 词，值打码）。 */
const BEARER_VALUE = /\b(Bearer)\s+[A-Za-z0-9._~+/-]{8,}=*/gi

/** 单行化截断缺省（未显式传 maxLen 的回执/正文字段；调用方按字段收紧）。 */
export const FLATTEN_MAX_CHARS_DEFAULT = 256
/** provider id 展示位截断（displayProviderId；展示位与命令文法的 PROVIDER_ID_MAX_LENGTH 各自独立）。 */
export const PROVIDER_ID_DISPLAY_MAX_CHARS = 128
/** 参数回显位截断（命令/工具错误里的原文片段；防超长参数撑爆回执）。 */
export const SAFE_ECHO_MAX_CHARS = 64

/** 单行化 + 截断（默认 FLATTEN_MAX_CHARS_DEFAULT 字符；调用方按字段收紧）。 */
export function flattenSingleLine(value: string, maxLen = FLATTEN_MAX_CHARS_DEFAULT): string {
  return value.replace(CONTROL_CHARS, ' ').replace(COLLAPSED_WHITESPACE, ' ').trim().slice(0, maxLen)
}

/** provider id 展示位：先单行化，再把非 [A-Za-z0-9._-] 字符替换为 _。 */
export function displayProviderId(value: string): string {
  return flattenSingleLine(value, PROVIDER_ID_DISPLAY_MAX_CHARS).replace(UNSAFE_PROVIDER_ID_CHARS, '_')
}

/** 清单显示位防碰撞后缀分隔符（# 不在命令文法字符集 [A-Za-z0-9._-] 内——带 # 的
 * 显示值明确不可直抄，不会与合法 provider id 混淆）。 */
const DISPLAY_DEDUPE_MARK = '#'

/**
 * 清单显示位防碰撞（card-04-5）：折叠格式（displayProviderId 的 `_` 替换与 redactSecrets
 * 打码）会把不同 id 折成同一显示值（a␊b / a␠b / a/b → a_b；sk- 前缀 id → sk-***）。
 * 折叠后重复的显示值按出现序追加 `#2`、`#3`——清单内不同条目显示可区分；首个无后缀
 * 值若来自合法 id 则保持可照抄，后继带 # 后缀的值明确不可直抄（输入是显示值，调用方
 * 先行完成单行化与脱敏）。
 */
export function dedupeDisplayLabels(labels: readonly string[]): string[] {
  const seen = new Map<string, number>()
  return labels.map((label) => {
    const n = (seen.get(label) ?? 0) + 1
    seen.set(label, n)
    return n === 1 ? label : `${label}${DISPLAY_DEDUPE_MARK}${n}`
  })
}

/** 敏感形态打码（只处理有明确前缀的 token 形态，不改普通文本）。 */
export function redactSecrets(text: string): string {
  return text
    .replace(SK_TOKEN, 'sk-***')
    .replace(GITHUB_TOKEN, 'token-***')
    .replace(BEARER_VALUE, '$1 ***')
}

/** 参数回显位：单行化（防伪造行）后再脱敏（防密钥原文）。 */
export function safeEcho(value: string, maxLen = FLATTEN_MAX_CHARS_DEFAULT): string {
  return redactSecrets(flattenSingleLine(value, maxLen))
}
