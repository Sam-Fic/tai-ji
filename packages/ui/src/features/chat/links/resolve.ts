import type {
  FilePathKind,
  FileRef,
  LineRange,
  LinkResolutionBase,
  ResolvedFileReference,
} from './types'

export interface ParsedFileReferenceSuffix { // oe-exempt:20261221:framework:类型契约先行——渲染管线内部接口，单实现常态（consumed by doc-tree/vnode 渲染与测试）
  path: string
  rawPath: string
  range?: LineRange
}

/** 成对包裹符：作者常把含空格路径写成 `"a b"` / `'a b'` / `<a b>` */
const WRAPPER_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['"', '"'],
  ["'", "'"],
  ['<', '>'],
]

const HASH_LINE_RE = /#L(\d+)(?:-L?(\d+))?$/
const COLON_LINE_RE = /:(\d+)(?:-(\d+)|:(\d+))?$/

function stripWrappers(text: string): string {
  if (text.length <= 1) return text
  for (const [open, close] of WRAPPER_PAIRS) {
    if (text.startsWith(open) && text.endsWith(close)) {
      return text.slice(1, -1)
    }
  }
  return text
}

function buildRange(
  startLine: number,
  endLine?: number,
  startColumn?: number,
): LineRange {
  const range: LineRange = { startLine }
  if (endLine !== undefined) range.endLine = endLine
  if (startColumn !== undefined) range.startColumn = startColumn
  return range
}

function splitSuffix(text: string): { base: string; range?: LineRange } {
  const hashMatch = HASH_LINE_RE.exec(text)
  if (hashMatch) {
    const startLine = Number(hashMatch[1])
    const endLine = hashMatch[2] === undefined ? undefined : Number(hashMatch[2])
    return {
      base: text.slice(0, hashMatch.index),
      range: buildRange(startLine, endLine),
    }
  }
  const colonMatch = COLON_LINE_RE.exec(text)
  if (colonMatch) {
    const startLine = Number(colonMatch[1])
    const endLine = colonMatch[2] === undefined ? undefined : Number(colonMatch[2])
    const startColumn = colonMatch[3] === undefined ? undefined : Number(colonMatch[3])
    return {
      base: text.slice(0, colonMatch.index),
      range: buildRange(startLine, endLine, startColumn),
    }
  }
  return { base: text }
}

function decodePercentEncoded(text: string): string {
  if (!text.includes('%')) return text
  try {
    return decodeURIComponent(text)
  } catch {
    // 非法百分号序列（如裸 `100%`）不是编码错误，按原文保留，避免路径被吞
    return text
  }
}

function normalizePathText(text: string): string {
  return decodePercentEncoded(text.replace(/\\/g, '/'))
}

/**
 * 剥离文件路径后缀并归一化：行号/列号（`:24` / `#L24` / `#L24-L30` / `:24:5`）、
 * Windows 反斜杠、引号/尖括号包裹、`%20` 百分号编码。
 */
export function parseFileReferenceSuffix(raw: string): ParsedFileReferenceSuffix {
  const unwrapped = stripWrappers(raw.trim())
  const { base, range } = splitSuffix(unwrapped)
  const path = normalizePathText(base)
  const parsed: ParsedFileReferenceSuffix = { path, rawPath: base }
  if (range) parsed.range = range
  return parsed
}

export function classifyFilePathKind(path: string): FilePathKind {
  if (/^[A-Za-z]:\//.test(path)) return 'windows-absolute'
  if (path.startsWith('/')) return 'absolute'
  if (path === '~' || path.startsWith('~/')) return 'home'
  return 'relative'
}

/** POSIX 路径归一化（`..` / `.` / 重复斜杠折叠，Node path.resolve 语义的纯函数实现） */
function resolvePosixPath(input: string): string {
  const parts: string[] = []
  for (const seg of input.split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') {
      parts.pop()
      continue
    }
    parts.push(seg)
  }
  return `/${parts.join('/')}`
}

/** 按基准解析 FileRef：相对路径以 baseDir 为基准 POSIX 归一化；无 baseDir 的相对路径不产绝对路径 */
export function resolveFileReference(
  ref: FileRef,
  base: LinkResolutionBase,
): ResolvedFileReference {
  const resolved: ResolvedFileReference = {
    path: ref.path,
    rawPath: ref.rawPath,
    pathKind: ref.pathKind,
  }
  if (ref.range) resolved.range = ref.range

  if (ref.pathKind === 'absolute' || ref.pathKind === 'windows-absolute') {
    resolved.absolutePath = ref.path
    return resolved
  }
  if (ref.pathKind === 'home' || !base.baseDir) {
    return resolved
  }

  const baseDir = resolvePosixPath(base.baseDir)
  resolved.absolutePath = resolvePosixPath(`${baseDir}/${ref.path}`)
  return resolved
}
