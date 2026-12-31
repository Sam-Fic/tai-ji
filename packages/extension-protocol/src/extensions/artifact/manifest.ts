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

/** 形态判定：非数组非 null 的对象（manifest / origin 容器门）。 */
function isRecordShape(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 枚举字符串判定：在集合内的字符串。 */
function isEnumString(value: unknown, set: ReadonlySet<string>): boolean {
  return typeof value === 'string' && set.has(value)
}

/** 可选枚举字段判定：undefined 放行（字段缺省），否则必须是集合内字符串。 */
function isOptionalEnum(value: unknown, set: ReadonlySet<string>): boolean {
  return value === undefined || isEnumString(value, set)
}

/** JSON 字符串 → 已解析值（坏 JSON → null，与后续对象门同归 null 路径）；非字符串原样。 */
function parsedRawOf(json: unknown): unknown {
  if (typeof json !== 'string') return json
  try {
    return JSON.parse(json)
  } catch {
    return null
  }
}

/** sidecar 路径：`<entry>.artifact.json`（与 entry 同目录）。 */
export function sidecarPathFor(entry: string): string {
  return `${entry}.artifact.json`
}

/** supportingFiles 解析：undefined → absent；非数组 / 任一项非法 → null；否则归一化数组。 */
function supportingFilesOf(value: unknown): string[] | null | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) return null
  const normalized: string[] = []
  for (const item of value) {
    const rel = validateArtifactRelPath(item)
    if (rel === null) return null
    normalized.push(rel)
  }
  return normalized
}

/** origin 解析：undefined → absent；容器 / kind / refId 不符 → null。 */
function originOf(value: unknown): ArtifactOrigin | null | undefined {
  if (value === undefined) return undefined
  if (!isRecordShape(value)) return null
  if (!isEnumString(value.kind, ORIGIN_KIND_SET)) return null
  if (!isOptionalString(value.refId)) return null
  return { kind: value.kind as ArtifactOriginKind, ...(typeof value.refId === 'string' ? { refId: value.refId } : {}) }
}

/** 校验通过后的 manifest 装配（可选字段在场才带 key）。 */
function manifestOf(
  obj: Record<string, unknown>,
  entry: string,
  supportingFiles: string[] | undefined,
  origin: ArtifactOrigin | undefined,
): ArtifactManifest {
  return {
    schemaVersion: 1,
    kind: obj.kind as ArtifactKind,
    entry,
    ...(typeof obj.format === 'string' ? { format: obj.format as ArtifactFormat } : {}),
    ...(typeof obj.target === 'string' ? { target: obj.target as ArtifactTarget } : {}),
    ...(typeof obj.title === 'string' ? { title: obj.title } : {}),
    ...(supportingFiles !== undefined ? { supportingFiles } : {}),
    ...(origin !== undefined ? { origin } : {}),
  }
}

/**
 * 解析 manifest（非法 JSON / schema 不符 → null；调用方回退推断）。
 * 输入可为 JSON 字符串或已解析对象。
 */
export function parseArtifactManifest(json: unknown): ArtifactManifest | null {
  const raw = parsedRawOf(json)
  if (!isRecordShape(raw)) return null
  const obj = raw
  if (obj.schemaVersion !== 1) return null
  if (!isEnumString(obj.kind, KIND_SET)) return null
  if (!isOptionalEnum(obj.format, FORMAT_SET)) return null
  if (!isOptionalEnum(obj.target, TARGET_SET)) return null
  if (!isOptionalString(obj.title)) return null
  const entry = validateArtifactRelPath(obj.entry)
  if (entry === null) return null
  const supportingFiles = supportingFilesOf(obj.supportingFiles)
  if (supportingFiles === null) return null
  const origin = originOf(obj.origin)
  if (origin === null) return null
  return manifestOf(obj, entry, supportingFiles, origin)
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
