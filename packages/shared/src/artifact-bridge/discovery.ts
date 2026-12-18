/**
 * 产物发现规则与内容摘要（shared 纯函数；artifact.list 与对账同一规则）。
 *
 * 发现规则：artifacts 树内的 html 族入口——顶层 `*.html` / `*.htm`，或任意子目录的
 * `index.html` / `index.htm`。归属：显式 manifest.supportingFiles 优先，否则最近祖先
 * 入口（子目录 index.html 归其所在目录入口）；supportingFiles 之外的平铺文件不被自动
 * 认作支撑文件。
 */
import { isHtmlFamilyFile, parseArtifactManifest, sidecarPathFor, type ArtifactManifest } from '@zhushanwen/extension-protocol'
import { inferKindAndFormat } from '@zhushanwen/extension-protocol'

export type DiscoveredArtifactFile = {
  /** 相对 artifacts 根的路径（POSIX） */
  entry: string
  manifestPath: string
  manifest: ArtifactManifest | null
  kind: string
  format?: string
  title?: string
  target?: string
  /** 属于该产物的全部文件（相对路径，含入口本身），用于内容摘要 */
  supportingFiles: string[]
}

/** 判定相对路径是否自动发现入口。 */
export function isAutoDiscoveredEntry(relPath: string): boolean {
  if (!isHtmlFamilyFile(relPath)) return false
  const parts = relPath.split('/')
  if (parts.length === 1) return true
  const base = parts[parts.length - 1] ?? ''
  return base.toLowerCase() === 'index.html' || base.toLowerCase() === 'index.htm'
}

/** 默认目录归属：入口所在目录下的全部文件（顶层入口只归属自身；不吞其它入口）。 */
function directoryClaim(relPath: string, allFiles: readonly string[]): string[] {
  const idx = relPath.lastIndexOf('/')
  if (idx === -1) return [relPath]
  const dir = relPath.slice(0, idx + 1)
  const claimed = allFiles.filter((f) => f.startsWith(dir) && !f.endsWith('.artifact.json') && !f.endsWith('.tmp'))
  return claimed.length > 0 ? claimed : [relPath]
}

/**
 * 给定 artifacts 树全部文件相对路径（含 sidecar）→ 产物清单。
 * sidecar 合法且 entry 命中时覆盖 kind/format/target/title 并采用显式 supportingFiles；
 * 损坏 sidecar 回退推断。
 */
export function discoverWithManifests(
  allFiles: readonly string[],
  rawManifests: ReadonlyMap<string, unknown>,
): DiscoveredArtifactFile[] {
  const files = allFiles.filter((f) => !f.endsWith('.artifact.json'))
  const fileSet = new Set(files)
  const manifestByEntry = new Map<string, ArtifactManifest>()
  for (const [key, raw] of rawManifests) {
    const parsed = parseArtifactManifest(raw)
    if (parsed === null || !fileSet.has(parsed.entry)) continue
    if (key !== sidecarPathFor(parsed.entry) && key !== parsed.entry) continue
    manifestByEntry.set(parsed.entry, parsed)
  }
  // 自动发现入口 ∪ 显式登记 manifest 的 entry（显式登记可把非 html 族文件纳入清单）
  const entries = Array.from(
    new Set([...files.filter(isAutoDiscoveredEntry), ...manifestByEntry.keys()]),
  ).sort()
  const out: DiscoveredArtifactFile[] = []
  for (const entry of entries) {
    const rawManifest = rawManifests.get(sidecarPathFor(entry)) ?? rawManifests.get(entry)
    const manifest = manifestByEntry.get(entry) ?? (rawManifest === undefined ? null : parseArtifactManifest(rawManifest))
    const inferred = inferKindAndFormat(entry)
    let supporting: string[]
    if (manifest?.supportingFiles !== undefined) {
      supporting = [entry, ...manifest.supportingFiles.filter((f) => f !== entry && files.includes(f))]
    } else {
      supporting = directoryClaim(entry, files)
    }
    out.push({
      entry,
      manifestPath: sidecarPathFor(entry),
      manifest,
      kind: manifest?.kind ?? inferred.kind,
      ...(manifest?.format ?? inferred.format ? { format: manifest?.format ?? inferred.format } : {}),
      ...(manifest?.title !== undefined ? { title: manifest.title } : {}),
      ...(manifest?.target !== undefined ? { target: manifest.target } : {}),
      supportingFiles: Array.from(new Set(supporting)).sort(),
    })
  }
  return out
}

/** 内容摘要（FNV-1a 64 双路，确定性、跨平台只含 POSIX 路径与字节内容；不含 mtime）。 */
const FNV_OFFSET_1 = 0xcbf29ce4
const FNV_OFFSET_2 = 0x84222325
const FNV_PRIME = 0x01000193
const BYTE_MASK = 0xff
const SEP_END = 0xff
const HEX_BITS = 16
const HEX_WIDTH = 8

export function computeContentDigest(parts: ReadonlyArray<{ path: string; bytes: Uint8Array }>): string {
  let h1 = FNV_OFFSET_1
  let h2 = FNV_OFFSET_2
  const feed = (byte: number): void => {
    h1 ^= byte
    h1 = Math.imul(h1, FNV_PRIME) >>> 0
    h2 ^= byte
    h2 = Math.imul(h2, FNV_PRIME) >>> 0
  }
  const sorted = [...parts].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  for (const part of sorted) {
    for (let i = 0; i < part.path.length; i++) feed(part.path.charCodeAt(i) & BYTE_MASK)
    feed(0)
    for (let i = 0; i < part.bytes.length; i++) feed(part.bytes[i] ?? 0)
    feed(SEP_END)
  }
  return `d1-${h1.toString(HEX_BITS).padStart(HEX_WIDTH, '0')}${h2.toString(HEX_BITS).padStart(HEX_WIDTH, '0')}`
}
