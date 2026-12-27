/**
 * artifact manifest 契约（artifacts + preview + comment 基建）。
 *
 * kind 是「渲染与交互语义键」（封闭表，加法扩展），format 是客观内容格式，两者分表：
 * kind 决定宿主用哪个渲染器，format 描述内容本身。entry / supportingFiles 一律为
 * 相对 artifacts 根的 POSIX 路径，复用同一校验函数（越界 / 穿越 / 绝对路径拒绝）。
 */

export const ARTIFACT_KINDS = [
  'html',
  'deck',
  'canvas-graph',
  'plan-document',
  'svg',
  'markdown',
  'image',
] as const
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number]

export const ARTIFACT_FORMATS = ['html', 'markdown', 'svg', 'image', 'text'] as const
export type ArtifactFormat = (typeof ARTIFACT_FORMATS)[number]

export const ARTIFACT_TARGETS = ['desktop', 'phone', 'tablet'] as const
export type ArtifactTarget = (typeof ARTIFACT_TARGETS)[number]

/**
 * 产物来源（可选，additive）：标记产物由谁发布。旧 sidecar 无该字段原样可读。
 * - manual：agent/用户直接 artifact_register
 * - plan：plan 文档发布快照（refId = slugDir）
 * - canvas：画布导出（refId = canvasId）
 * - import：外部导入
 */
export const ARTIFACT_ORIGIN_KINDS = ['manual', 'plan', 'canvas', 'import'] as const
export type ArtifactOriginKind = (typeof ARTIFACT_ORIGIN_KINDS)[number]

export type ArtifactOrigin = {
  kind: ArtifactOriginKind
  refId?: string
}

export type ArtifactManifest = {
  schemaVersion: 1
  kind: ArtifactKind
  format?: ArtifactFormat
  target?: ArtifactTarget
  title?: string
  /** 入口文件，相对 artifacts 根的 POSIX 路径 */
  entry: string
  /** 支撑文件（变更归属声明；归一化相对路径、限 artifacts 树内） */
  supportingFiles?: string[]
  /** 产物来源（可选；旧 sidecar 无该字段） */
  origin?: ArtifactOrigin
}

const KIND_SET: ReadonlySet<string> = new Set(ARTIFACT_KINDS)
const FORMAT_SET: ReadonlySet<string> = new Set(ARTIFACT_FORMATS)
const TARGET_SET: ReadonlySet<string> = new Set(ARTIFACT_TARGETS)
const ORIGIN_KIND_SET: ReadonlySet<string> = new Set(ARTIFACT_ORIGIN_KINDS)

/**
 * 归一化并校验 artifacts 树内相对路径（POSIX 形态）。
 *
 * 拒绝：非字符串 / 空串 / 绝对路径 / 反斜杠 / NUL / 空段 / `.` / `..`。
 * 通过则返回原串（已规范，不做静默改写——拒绝优于猜测）。
 */
export function validateArtifactRelPath(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length === 0) return null
  if (raw.includes('\0') || raw.includes('\\')) return null
  if (raw.startsWith('/') || raw.endsWith('/')) return null
  if (raw.includes('://')) return null
  const segments = raw.split('/')
  for (const seg of segments) {
    if (seg === '' || seg === '.' || seg === '..') return null
  }
  return raw
}

function isOptionalString(v: unknown): v is string | undefined {
  return v === undefined || typeof v === 'string'
}

/** sidecar 路径：`<entry>.artifact.json`（与 entry 同目录）。 */
export function sidecarPathFor(entry: string): string {
  return `${entry}.artifact.json`
}

/**
 * 解析 manifest（非法 JSON / schema 不符 → null；调用方回退推断）。
 * 输入可为 JSON 字符串或已解析对象。
 */
export function parseArtifactManifest(json: unknown): ArtifactManifest | null {
  let raw: unknown = json
  if (typeof json === 'string') {
    try {
      raw = JSON.parse(json)
    } catch {
      return null
    }
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  if (obj.schemaVersion !== 1) return null
  if (typeof obj.kind !== 'string' || !KIND_SET.has(obj.kind)) return null
  if (obj.format !== undefined && (typeof obj.format !== 'string' || !FORMAT_SET.has(obj.format))) return null
  if (obj.target !== undefined && (typeof obj.target !== 'string' || !TARGET_SET.has(obj.target))) return null
  if (!isOptionalString(obj.title)) return null
  const entry = validateArtifactRelPath(obj.entry)
  if (entry === null) return null
  let supportingFiles: string[] | undefined
  if (obj.supportingFiles !== undefined) {
    if (!Array.isArray(obj.supportingFiles)) return null
    const normalized: string[] = []
    for (const item of obj.supportingFiles) {
      const rel = validateArtifactRelPath(item)
      if (rel === null) return null
      normalized.push(rel)
    }
    supportingFiles = normalized
  }
  let origin: ArtifactOrigin | undefined
  if (obj.origin !== undefined) {
    if (typeof obj.origin !== 'object' || obj.origin === null || Array.isArray(obj.origin)) return null
    const o = obj.origin as Record<string, unknown>
    if (typeof o.kind !== 'string' || !ORIGIN_KIND_SET.has(o.kind)) return null
    if (!isOptionalString(o.refId)) return null
    origin = { kind: o.kind as ArtifactOriginKind, ...(typeof o.refId === 'string' ? { refId: o.refId } : {}) }
  }
  const manifest: ArtifactManifest = {
    schemaVersion: 1,
    kind: obj.kind as ArtifactKind,
    entry,
    ...(typeof obj.format === 'string' ? { format: obj.format as ArtifactFormat } : {}),
    ...(typeof obj.target === 'string' ? { target: obj.target as ArtifactTarget } : {}),
    ...(typeof obj.title === 'string' ? { title: obj.title } : {}),
    ...(supportingFiles !== undefined ? { supportingFiles } : {}),
    ...(origin !== undefined ? { origin } : {}),
  }
  return manifest
}

const EXT_TO_KIND: Readonly<Record<string, { kind: ArtifactKind; format?: ArtifactFormat }>> = {
  html: { kind: 'html', format: 'html' },
  htm: { kind: 'html', format: 'html' },
  md: { kind: 'markdown', format: 'markdown' },
  svg: { kind: 'svg', format: 'svg' },
  png: { kind: 'image', format: 'image' },
  jpg: { kind: 'image', format: 'image' },
  jpeg: { kind: 'image', format: 'image' },
  gif: { kind: 'image', format: 'image' },
  webp: { kind: 'image', format: 'image' },
}

/** 文件名 → 推断 kind / format（未识别扩展名回落 html/text 通用文档形态）。 */
export function inferKindAndFormat(filename: string): { kind: ArtifactKind; format?: ArtifactFormat } {
  const base = filename.slice(filename.lastIndexOf('/') + 1)
  const dot = base.lastIndexOf('.')
  if (dot === -1) return { kind: 'html', format: 'text' }
  const ext = base.slice(dot + 1).toLowerCase()
  return EXT_TO_KIND[ext] ?? { kind: 'html', format: 'text' }
}

/** html 族（自动发现入口判定用）：`index.html` / 顶层 `*.html` / `*.htm`。 */
export function isHtmlFamilyFile(filename: string): boolean {
  const lower = filename.toLowerCase()
  return lower.endsWith('.html') || lower.endsWith('.htm')
}
