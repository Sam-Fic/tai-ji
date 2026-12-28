import type {
  ClassifyLinkContext,
  ExternalProtocol,
  FileRef,
  LinkTarget,
} from './types'
import { classifyFilePathKind, parseFileReferenceSuffix } from './resolve'

const SCHEME_RE = /^([A-Za-z][A-Za-z0-9+.-]+):/
const WINDOWS_ABSOLUTE_RE = /^[A-Za-z]:[\\/]/
const OVERLAY_BROWSER_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1'])

function buildExternal(
  destination: string,
  trimmed: string,
  protocol: ExternalProtocol,
): LinkTarget {
  if (protocol === 'mailto:') {
    return { kind: 'external', destination, protocol, overlayBrowser: false }
  }
  try {
    const url = new URL(trimmed)
    const host = url.hostname
    return {
      kind: 'external',
      destination,
      protocol,
      host,
      overlayBrowser: OVERLAY_BROWSER_HOSTS.has(host.toLowerCase()),
    }
  } catch {
    // 无法按 URL 解析的 http(s) 文本仍保留为外链，只是不提供 host / 浮层判定
    return { kind: 'external', destination, protocol, overlayBrowser: false }
  }
}

function buildFileRef(destination: string, context: ClassifyLinkContext): FileRef {
  const parsed = parseFileReferenceSuffix(destination)
  const ref: FileRef = {
    kind: 'file',
    path: parsed.path,
    rawPath: parsed.rawPath,
    pathKind: classifyFilePathKind(parsed.path),
    origin: context.origin ?? 'explicit',
  }
  if (parsed.range) ref.range = parsed.range
  return ref
}

/**
 * 把原始 destination 分类成语义链接目标：协议白名单优先，`#` 取锚点，其余按文件引用解析；
 * html-preview fence 载荷直接归 ArtifactRef 产物通道（context.artifact）。
 */
export function classifyLinkTarget(
  destination: string,
  context: ClassifyLinkContext = {},
): LinkTarget {
  if (context.artifact) {
    return { kind: 'artifact', path: destination.trim() }
  }
  const trimmed = destination.trim()
  if (trimmed === '') {
    return { kind: 'unknown', destination, reason: 'empty destination' }
  }
  if (trimmed.startsWith('#')) {
    return { kind: 'anchor', anchor: trimmed.slice(1) }
  }
  // Windows 盘符（`D:\...`）形态与 scheme 语法冲突，先归文件通道再判 scheme
  if (WINDOWS_ABSOLUTE_RE.test(trimmed)) {
    return buildFileRef(destination, context)
  }
  const schemeMatch = SCHEME_RE.exec(trimmed)
  if (schemeMatch) {
    const scheme = `${schemeMatch[1].toLowerCase()}:`
    if (scheme === 'http:' || scheme === 'https:' || scheme === 'mailto:') {
      return buildExternal(destination, trimmed, scheme)
    }
    return {
      kind: 'unknown',
      destination,
      scheme: schemeMatch[1],
      reason: `scheme ${scheme} is not allowed`,
    }
  }
  return buildFileRef(destination, context)
}
