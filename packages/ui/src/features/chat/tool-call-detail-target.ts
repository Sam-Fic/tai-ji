/**
 * ToolCallDetailPanel / 移动壳 ToolDetailSheet 共用的目标行 / 参数折叠 / read 行段纯函数
 * （对抗式审查 round 1 抽出：script setup 300 行上限；mobile-v3 P0 枝 2 自 renderer 提升到
 * ui——移动 Sheet 经 @taiji/ui 公开子路径消费，renderer 旧路径留 re-export shim）。
 * 字段序与 demo 目标行序一致：command → url → pattern(+path) → path → query/code 摘要；
 * carriedKeysOf 与 buildToolCallTarget 的分支一一对应（参数折叠不重复列目标行已承载的键），
 * 改分支必须两处同步。
 */
import type { ToolCall } from '@taiji/shared'
import { toolArgFieldText } from './process-aggregate/tool-arg-summary'

export type TargetPathParts = { text: string; dir: string; base: string }
export type ToolCallTarget =
  | { kind: 'command'; text: string }
  | { kind: 'url'; text: string; host: string; rest: string }
  | { kind: 'pattern'; text: string; pathTarget?: TargetPathParts }
  | { kind: 'path'; text: string; dir: string; base: string }
  | { kind: 'text'; text: string }

/** 参数折叠长字符串截断档 */
export const PARAM_TEXT_MAX = 240
export const JSON_PRINT_INDENT = 2

/** 视觉长度常数：CJK 码点上限与宽度（CJK 算 2、其余算 1） */
const CJK_CODEPOINT_MAX = 0x2e7f
const CJK_CHAR_LEN = 2
/** 目录段候选：全路径 → 末 3 段 → 末 2 段 → 末 1 段；与文件名合长的视觉宽度预算 */
const DIR_KEEP_MAX = 3
const DIR_KEEP_MIN = 1
const PATH_LEN_BUDGET = 52

/** 视觉长度（CJK 算 2）：目录段按此选档，保证目录 + 文件名在一行内 */
function vlen(s: string): number {
  return [...s].reduce((n, c) => n + (c.charCodeAt(0) > CJK_CODEPOINT_MAX ? CJK_CHAR_LEN : 1), 0)
}

/** 目录段候选：全路径 → 末 3 段 → 末 2 段 → 末 1 段，取首个与文件名合长在预算内的 */
function shortDir(path: string): string {
  const i = path.lastIndexOf('/')
  const base = path.slice(i + 1)
  const segs = path.slice(0, i).split('/').filter(Boolean)
  const cands = [path.slice(0, i + 1)]
  for (let keep = DIR_KEEP_MAX; keep >= DIR_KEEP_MIN; keep -= 1) {
    cands.push(`…/${segs.slice(-keep).join('/')}/`)
  }
  return cands.find((d) => vlen(d) + vlen(base) <= PATH_LEN_BUDGET) ?? cands[cands.length - 1]
}

function pathParts(p: string): TargetPathParts {
  const i = p.lastIndexOf('/')
  return { text: p, dir: i > 0 ? shortDir(p) : '', base: i > 0 ? p.slice(i + 1) : p }
}

/** 目标行形态（分支序 = demo）：命令 → URL → grep（pattern + in + path）→ 路径 → 其余字段摘要 */
export function buildToolCallTarget(input: Record<string, unknown>, tool: ToolCall | null): ToolCallTarget | null {
  if (typeof input.command === 'string' && input.command !== '') return { kind: 'command', text: input.command }
  if (typeof input.url === 'string' && input.url !== '') return urlTarget(input.url)
  if (typeof input.pattern === 'string' && input.pattern !== '') return patternTarget(input.pattern, input)
  return textTarget(input, tool)
}

/** URL → host / rest：剥离 scheme 后按首个 `/` 切；无 path 段时 rest 归 '/'（根路径） */
function urlTarget(url: string): ToolCallTarget {
  const withoutScheme = url.replace(/^https?:\/\//, '')
  const slash = withoutScheme.indexOf('/')
  return {
    kind: 'url',
    text: url,
    host: slash > 0 ? withoutScheme.slice(0, slash) : withoutScheme,
    rest: slash > 0 ? withoutScheme.slice(slash) : '/',
  }
}

/** grep：pattern 主体 + in path（path 缺失或空串时只显 pattern） */
function patternTarget(pattern: string, input: Record<string, unknown>): ToolCallTarget {
  const path = typeof input.path === 'string' ? input.path : ''
  return { kind: 'pattern', text: pattern, pathTarget: path !== '' ? pathParts(path) : undefined }
}

/** 尾段：路径类 → path 目标行；其余 → toolArgFieldText 摘要（无摘要 = 不渲染目标行） */
function textTarget(input: Record<string, unknown>, tool: ToolCall | null): ToolCallTarget | null {
  const text = toolArgFieldText(tool?.input)
  if (text === undefined || text === '') return null
  const path = typeof input.path === 'string' ? input.path : ''
  if (path !== '') return { kind: 'path', ...pathParts(path) }
  return { kind: 'text', text }
}

/** 目标行已承载的参数键（命令→command、web_fetch→url、路径类→path、grep→pattern+path、
 *  tool_search/codemode→query/code）。键集与 buildToolCallTarget 分支一一对应。 */
function carriedKeysOf(input: Record<string, unknown>): string[] {
  const keys: string[] = []
  if (typeof input.command === 'string' && input.command !== '') keys.push('command')
  if (typeof input.url === 'string' && input.url !== '') keys.push('url')
  if (typeof input.path === 'string' && input.path !== '') keys.push('path')
  if (typeof input.pattern === 'string' && input.pattern !== '') keys.push('pattern')
  else {
    for (const k of ['query', 'code'] as const) {
      if (typeof input[k] === 'string' && input[k] !== '') { keys.push(k); break }
    }
  }
  return keys
}

export function paramKeysOf(input: Record<string, unknown>): string[] {
  const carried = carriedKeysOf(input)
  return Object.keys(input).filter((k) => !carried.includes(k))
}

/** pi read 输出尾部截断脚注（ToolDetailRenderer 同款三形态）；脚注保留返回（信号不丢） */
const FOOTER_RES: readonly RegExp[] = [
  /\n?\[Showing lines \d+-\d+ of \d+(?: \([^)]*\))?\.[^\]]*\]\s*$/,
  /\n?\[\d+ more lines in file\.[^\]]*\]\s*$/,
  /\n?\[Line \d+ is [^\]]*exceeds[^\]]*\]\s*$/,
]
export function stripReadFooter(raw: string): { content: string; footer?: string } {
  for (const re of FOOTER_RES) {
    const m = raw.match(re)
    if (m?.index !== undefined) {
      return { content: raw.slice(0, m.index).replace(/\n+$/, ''), footer: m[0].trim() }
    }
  }
  return { content: raw.replace(/\n+$/, '') }
}

/** read 行段 meta（demo 的 L45–84）：起始 = input.offset（缺省 1），结束 = 起始 + 内容行数 − 1 */
export function readRangeMeta(input: Record<string, unknown>, content: string): string | undefined {
  const lines = content === '' ? 0 : content.split('\n').length
  if (lines === 0) return undefined
  const offset = input.offset
  const start = typeof offset === 'number' && offset > 0 ? offset : 1
  return `L${start}–${start + lines - 1}`
}
