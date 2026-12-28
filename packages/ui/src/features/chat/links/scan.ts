import type { InlineLinkSpan, ScanInlineLinksOptions } from './types'
import { parseFileReferenceSuffix } from './resolve'

const ASCII_LIMIT = 128
const UNICODE_WORD_CHAR = /[\p{L}\p{N}\p{M}]/u
const ASCII_URL_CHARS: ReadonlySet<string> = new Set(
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~:/?#[]@!$&\'()*+,;=%'.split(''),
)
const TRAILING_PUNCTUATION: ReadonlySet<string> = new Set(['.', ',', ';', ':', '!', '?', '*', "'", '"'])
const PATH_WORD_CHAR = /[A-Za-z0-9_./\\-]/
const FILE_SUFFIX_RE = /^(?::\d+(?::\d+)?(?:-\d+)?|#L\d+(?:-L?\d+)?)/

function isUrlStartBoundary(text: string, index: number): boolean {
  return index === 0 || !/[A-Za-z0-9]/.test(text[index - 1])
}

function findUrlEnd(text: string, start: number): number {
  let depth = 0
  let index = start
  while (index < text.length) {
    const ch = text[index]
    if (/\s/.test(ch)) break
    const code = ch.charCodeAt(0)
    if (code >= ASCII_LIMIT) {
      // 非 ASCII 只放行字母/数字/组合符（含 CJK 表意文字）；CJK 标点、emoji 等一律终止
      if (!UNICODE_WORD_CHAR.test(ch)) break
      index += 1
      continue
    }
    if (ch === '(') {
      depth += 1
      index += 1
      continue
    }
    if (ch === ')') {
      if (depth === 0) break
      depth -= 1
      index += 1
      continue
    }
    if (!ASCII_URL_CHARS.has(ch)) break
    index += 1
  }
  return index
}

function trimUrlTail(text: string, start: number, end: number): number {
  let trimmed = end
  while (trimmed > start && TRAILING_PUNCTUATION.has(text[trimmed - 1])) {
    trimmed -= 1
  }
  return trimmed
}

function scanUrls(text: string): InlineLinkSpan[] {
  const spans: InlineLinkSpan[] = []
  const schemeRe = /https?:\/\//gi
  let match = schemeRe.exec(text)
  while (match) {
    const start = match.index
    if (isUrlStartBoundary(text, start)) {
      const rawEnd = findUrlEnd(text, start)
      const end = trimUrlTail(text, start, rawEnd)
      if (end > start) {
        const raw = text.slice(start, end)
        spans.push({ start, end, raw, kind: 'url', destination: raw })
      }
    }
    match = schemeRe.exec(text)
  }
  return spans
}

function isPathStartBoundary(text: string, index: number): boolean {
  return index === 0 || !PATH_WORD_CHAR.test(text[index - 1])
}

function isPathEndBoundary(text: string, index: number): boolean {
  return index >= text.length || !PATH_WORD_CHAR.test(text[index])
}

function scanWhitelistedPaths(
  text: string,
  entries: ReadonlySet<string> | undefined,
  kind: 'file-path' | 'basename',
): InlineLinkSpan[] {
  if (!entries || entries.size === 0) return []
  const spans: InlineLinkSpan[] = []
  for (const entry of entries) {
    if (entry === '') continue
    // 裸文本路径不含空白（AC-6 旧语义）：白名单字面匹配遇含空格条目（形如 a b/c.md）
    // 会把含空格串整条链接化，而空格在裸文本里是词元断裂点——含空格路径只能走
    // 显式链接通道（尖括号包裹形态），裸文本扫描遇之不产出 span。
    if (/\s/.test(entry)) continue
    let from = 0
    for (;;) {
      const start = text.indexOf(entry, from)
      if (start === -1) break
      from = start + entry.length
      if (!isPathStartBoundary(text, start)) continue
      const suffixMatch = FILE_SUFFIX_RE.exec(text.slice(start + entry.length))
      const suffix = suffixMatch ? suffixMatch[0] : ''
      const end = start + entry.length + suffix.length
      if (!isPathEndBoundary(text, end)) continue
      const raw = text.slice(start, end)
      const parsed = parseFileReferenceSuffix(raw)
      const span: InlineLinkSpan = {
        start,
        end,
        raw,
        kind,
        destination: parsed.path,
      }
      if (parsed.range) span.range = parsed.range
      spans.push(span)
    }
  }
  return spans
}

/**
 * 扫描 inline 解析后的纯文本，返回裸 URL 与文件路径候选区间（不解析协议、不校验存在性）。
 * 放在 inline 解析 + fragments_join 之后扫 text token：emphasis/code/显式链接已先成形，
 * 扫描器接触不到 `**` 等语法符号，结构性消除 `**url**（说明）` 边界 bug。
 */
export function scanInlineLinks(
  text: string,
  options: ScanInlineLinksOptions = {},
): InlineLinkSpan[] {
  const candidates: InlineLinkSpan[] = []
  if (options.recognizeUrls !== false) candidates.push(...scanUrls(text))
  candidates.push(...scanWhitelistedPaths(text, options.filePaths, 'file-path'))
  candidates.push(...scanWhitelistedPaths(text, options.localBasenames, 'basename'))

  candidates.sort((a, b) => a.start - b.start || b.end - a.end)
  const spans: InlineLinkSpan[] = []
  for (const candidate of candidates) {
    const previous = spans[spans.length - 1]
    if (previous && candidate.start < previous.end) continue
    spans.push(candidate)
  }
  return spans
}
