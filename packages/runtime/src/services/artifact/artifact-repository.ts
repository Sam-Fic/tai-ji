/**
 * ArtifactRepository —— 产物发布唯一写口（artifact 基础层三载体之 runtime 写权威）。
 *
 * 供 ARTIFACT_MARKER publish handler（plan 草稿 / canvas 导出）与 CanvasService（进程内直调）
 * 共用同一实例（注入组合根同一个 FileArtifactProvider，避免双套 reconcile 基线）。
 * 发布次序：内容 tmp+rename 写盘 → sidecar 最后落盘（非 HTML 产物进清单的提交点）→
 * reconcile 并核 status === 'complete' → 读回 ArtifactRef。失败显式返回结构化错误
 * （ADR-0122：不补偿回滚；确定性 entry 让重试幂等覆盖）。
 */
import { validateArtifactRelPath, type ArtifactManifest, type ArtifactRef } from '@zhushanwen/extension-protocol'
import { toErrorMessage } from '../../utils/errors.js'
import type { FileArtifactProvider } from './providers/file-artifact-provider.js'

export type ArtifactPublishInput = {
  sessionId: string
  entry: string
  content: string
  manifest: ArtifactManifest
}

export type ArtifactPublishError = {
  code: string
  message: string
  recover: string
}

export type ArtifactPublishResult =
  | { ok: true; ref: ArtifactRef; manifest: ArtifactManifest }
  | { ok: false; error: ArtifactPublishError }

function fail(code: string, message: string, recover: string): ArtifactPublishResult {
  return { ok: false, error: { code, message, recover } }
}

export class ArtifactRepository {
  private readonly fileProvider: FileArtifactProvider

  constructor(fileProvider: FileArtifactProvider) {
    this.fileProvider = fileProvider
  }

  async publishArtifact(input: ArtifactPublishInput): Promise<ArtifactPublishResult> {
    const entry = validateArtifactRelPath(input.entry)
    if (entry === null) {
      return fail('entry_out_of_scope', `entry 路径非法：${input.entry}`, 'entry 须为 artifacts 树内相对 POSIX 路径（无 .. / 绝对路径 / 反斜杠）')
    }
    if (input.manifest.entry !== entry) {
      return fail('manifest_invalid', `manifest.entry（${input.manifest.entry}）与发布 entry（${entry}）不一致`, '发布时 manifest.entry 必须等于目标 entry')
    }
    try {
      await this.fileProvider.persistEntryContent(input.sessionId, entry, input.content)
    } catch (e) {
      return fail(
        'artifact_store_unwritable',
        `写入产物内容失败：${toErrorMessage(e)}`,
        `检查会话 artifacts 目录与目标路径的写权限后重试（目标 ${entry}）；错误详情见 runtime 日志`,
      )
    }
    let persisted: ArtifactRef | null
    try {
      persisted = await this.fileProvider.persistManifest(input.sessionId, entry, input.manifest)
    } catch (e) {
      return fail(
        'artifact_store_unwritable',
        `写入产物 manifest 失败：${toErrorMessage(e)}`,
        `检查会话 artifacts 目录与 sidecar 路径的写权限后重试（目标 ${entry}.artifact.json）；错误详情见 runtime 日志`,
      )
    }
    if (persisted === null) {
      return fail(
        'artifact_store_unwritable',
        `写入产物 manifest 未产出清单项：${entry}`,
        `检查会话 artifacts 目录与 sidecar 路径（目标 ${entry}.artifact.json）后重试`,
      )
    }
    const reconciled = await this.fileProvider.reconcile(input.sessionId)
    if (reconciled.status === 'error') {
      return fail(reconciled.error.code, reconciled.error.message, reconciled.error.recover)
    }
    const ref = await this.fileProvider.refOf(input.sessionId, entry)
    if (ref === null) {
      return fail('artifact_store_unwritable', `发布后读回产物清单项为空：${entry}`, '检查 artifacts 目录与 sidecar 是否落盘后重试')
    }
    return { ok: true, ref, manifest: input.manifest }
  }
}
