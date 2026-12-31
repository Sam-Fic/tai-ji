
import {
  ARTIFACT_FORMATS,
  ARTIFACT_KINDS,
  ARTIFACT_TARGETS,
  validateArtifactRelPath,
  type ArtifactManifest,
  type ArtifactOrigin,
} from '@zhushanwen/extension-protocol'


/** 发布装配入参（纯 entry / manifest 装配契约）：不含 content——本函数只做装配与校验，
 * 文件内容由调用方直传发布端口（装配失败时无需内容，传进来只会诱导误用）。 */
export type ArtifactPublishRequest = {
  namespace: 'plan' | 'canvas'
  subDir?: string
  fileName: string
  kind: string
  format?: string
  target?: string
  title?: string
  supportingFiles?: string[]
}

export type PublishInputError = { code: string; message: string; recover: string }

export type PublishInputResult =
  | { ok: true; entry: string; manifest: ArtifactManifest }
  | { ok: false, error: PublishInputError }


/** entry 路径装配与范围校验（namespace / fileName / subDir / entry 全等核验）。 */
function buildPublishEntry(
  req: ArtifactPublishRequest,
): { ok: true; entry: string; subDir: string | undefined } | { ok: false; error: PublishInputError } {
  if (req.namespace !== 'plan' && req.namespace !== 'canvas') {
    return { ok: false, error: { code: 'invalid_params', message: `publish namespace 非法：${String(req.namespace)}`, recover: 'namespace 取值须为 plan / canvas 之一' } }
  }
  const fileName = validateArtifactRelPath(req.fileName)
  if (fileName === null || fileName.includes('/')) {
    return { ok: false, error: { code: 'entry_out_of_scope', message: `publish fileName 非法：${req.fileName}`, recover: 'fileName 须为单一文件名（无 /、..、绝对路径）' } }
  }
  let subDir: string | undefined
  if (req.subDir !== undefined) {
    const rel = validateArtifactRelPath(req.subDir)
    if (rel === null) {
      return { ok: false, error: { code: 'entry_out_of_scope', message: `publish subDir 非法：${req.subDir}`, recover: 'subDir 须为 artifacts 树内相对 POSIX 路径（无 .. / 绝对路径）' } }
    }
    subDir = rel
  }
  const entryRaw = subDir !== undefined ? `${req.namespace}/${subDir}/${fileName}` : `${req.namespace}/${fileName}`
  const entry = validateArtifactRelPath(entryRaw)
  if (entry === null) {
    return { ok: false, error: { code: 'entry_out_of_scope', message: `publish 目标路径非法：${entryRaw}`, recover: '检查 namespace / subDir / fileName 后重试' } }
  }
  return { ok: true, entry, subDir }
}

/** manifest 枚举字段校验（kind / format / target 词表闭集）。 */
function validateManifestKindFields(req: ArtifactPublishRequest): PublishInputError | undefined {
  if (!(ARTIFACT_KINDS as readonly string[]).includes(req.kind)) {
    return { code: 'manifest_invalid', message: `manifest kind 非法：${req.kind}`, recover: `kind 取值须为 ${ARTIFACT_KINDS.join(' / ')} 之一` }
  }
  if (req.format !== undefined && !(ARTIFACT_FORMATS as readonly string[]).includes(req.format)) {
    return { code: 'manifest_invalid', message: `manifest format 非法：${req.format}`, recover: `format 取值须为 ${ARTIFACT_FORMATS.join(' / ')} 之一` }
  }
  if (req.target !== undefined && !(ARTIFACT_TARGETS as readonly string[]).includes(req.target)) {
    return { code: 'manifest_invalid', message: `manifest target 非法：${req.target}`, recover: `target 取值须为 ${ARTIFACT_TARGETS.join(' / ')} 之一` }
  }
  return undefined
}

/** supportingFiles 逐项范围校验 + 归一。 */
function validateSupportingFiles(
  items: string[] | undefined,
): { ok: true; files: string[] } | { ok: false; error: PublishInputError } {
  const files: string[] = []
  for (const item of items ?? []) {
    const rel = validateArtifactRelPath(item)
    if (rel === null) {
      return { ok: false, error: { code: 'supporting_file_out_of_scope', message: `supportingFiles 路径越界：${item}`, recover: 'supportingFiles 必须是 artifacts 树内相对 POSIX 路径' } }
    }
    files.push(rel)
  }
  return { ok: true, files }
}

/** manifest 装配（origin / 可选字段条件展开）。 */
function buildArtifactManifest(
  req: ArtifactPublishRequest,
  entry: string,
  subDir: string | undefined,
  supportingFiles: string[],
): ArtifactManifest {
  const origin: ArtifactOrigin = { kind: req.namespace, ...(subDir !== undefined ? { refId: subDir } : {}) }
  return {
    schemaVersion: 1,
    kind: req.kind as ArtifactManifest['kind'],
    entry,
    origin,
    ...(req.format !== undefined ? { format: req.format as ArtifactManifest['format'] } : {}),
    ...(req.target !== undefined ? { target: req.target as ArtifactManifest['target'] } : {}),
    ...(req.title !== undefined ? { title: req.title } : {}),
    supportingFiles,
  }
}

export function buildPublishInput(req: ArtifactPublishRequest): PublishInputResult {
  const entryResult = buildPublishEntry(req)
  if (!entryResult.ok) return entryResult
  const manifestFieldError = validateManifestKindFields(req)
  if (manifestFieldError !== undefined) return { ok: false, error: manifestFieldError }
  const supportingResult = validateSupportingFiles(req.supportingFiles)
  if (!supportingResult.ok) return supportingResult
  const manifest = buildArtifactManifest(req, entryResult.entry, entryResult.subDir, supportingResult.files)
  return { ok: true, entry: entryResult.entry, manifest }
}