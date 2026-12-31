/**
 * Artifact / Comment 域 transport 接线：artifact.list / comment.list / comment.execute /
 * comment.injectDeliveryReceipt（非打包态测试钩子）+ ARTIFACT_MARKER select 通道。
 *
 * 所有 RPC payload 必带 sessionId；emit 单 payload；marker 应答走 select value JSON。
 */
import type { WebSocket as WsType } from 'ws'
import type { ClientMessage, ClientMessageType, ServerMessage } from '@taiji/shared'
import {
  ARTIFACT_FORMATS,
  ARTIFACT_KINDS,
  ARTIFACT_MARKER_ACTIONS,
  ARTIFACT_TARGETS,
  isArtifactMarkerPayload,
  validateArtifactRelPath,
  type ArtifactKey,
  type ArtifactManifest,
  type ArtifactMarkerAction,
  type ArtifactOrigin,
  type CommentCommand,
  type DeliveryReceipt,
} from '@zhushanwen/extension-protocol'
import type { ArtifactProviderRegistry } from '../services/artifact/artifact-provider-registry.js'
import type { ArtifactPublishInput, ArtifactPublishResult } from '../services/artifact/artifact-repository.js'
import type { FileArtifactProvider } from '../services/artifact/providers/file-artifact-provider.js'
import type { CommentService } from '../services/comment/comment-service.js'
import type { MessageHandlerContext } from './message-context.js'
import { toErrorMessage } from '../utils/errors.js'

/**
 * 产物发布端口（组合根注入 ArtifactRepository 共享实例的最小形状）：transport 不
 * value import 状态ful IO 服务，只持端口类型；形状对账在 server-routes 组装点。
 */
export type ArtifactPublishPort = {
  publishArtifact: (input: ArtifactPublishInput) => Promise<ArtifactPublishResult>
}

export type ArtifactFeatureHandlerContext = MessageHandlerContext & {
  providerRegistry: ArtifactProviderRegistry
  fileProvider: FileArtifactProvider
  /** 发布唯一写口（必填：组合根注入共享实例；transport 不兜底构造，避免双套 reconcile 基线） */
  artifactRepository: ArtifactPublishPort
  commentService: CommentService
  sendExtensionUiResponse: (sessionId: string, requestId: string, response: unknown, method?: string) => boolean | void
  broadcast: (msg: ServerMessage) => void
  nextPushId: () => string
}

function isPackagedBuild(): boolean {
  return process.env.TAIJI_AGENT_PACKAGED === '1'
}

type MarkerError = { ok: false; error: { code: string; message: string; recover: string } }
function markerErr(code: string, message: string, recover: string): MarkerError {
  return { ok: false, error: { code, message, recover } }
}

function isMarkerError(value: unknown): value is MarkerError {
  if (typeof value !== 'object' || value === null) return false
  const rec = value as { ok?: unknown; error?: unknown }
  return rec.ok === false && typeof rec.error === 'object' && rec.error !== null
}

/** publish 参数子集（路径构造共用的字段面）。 */
type PublishPathParams = {
  namespace: 'plan' | 'canvas'
  subDir?: string
  fileName: string
}

type PublishPathResult = { entry: string; subDir: string | undefined } | { error: MarkerError }

/** publish 入口路径构造与校验：fileName 单段文件名 + subDir 树内相对，拼接后仍须整树内合法。 */
function publishPathOf(params: PublishPathParams): PublishPathResult {
  const fileName = validateArtifactRelPath(params.fileName)
  if (fileName === null || fileName.includes('/')) {
    return { error: markerErr('entry_out_of_scope', `publish fileName 非法：${params.fileName}`, 'fileName 须为单一文件名（无 /、..、绝对路径）') }
  }
  let subDir: string | undefined
  if (params.subDir !== undefined) {
    const rel = validateArtifactRelPath(params.subDir)
    if (rel === null) {
      return { error: markerErr('entry_out_of_scope', `publish subDir 非法：${params.subDir}`, 'subDir 须为 artifacts 树内相对 POSIX 路径（无 .. / 绝对路径）') }
    }
    subDir = rel
  }
  const entryRaw = subDir !== undefined ? `${params.namespace}/${subDir}/${fileName}` : `${params.namespace}/${fileName}`
  const entry = validateArtifactRelPath(entryRaw)
  if (entry === null) {
    return { error: markerErr('entry_out_of_scope', `publish 目标路径非法：${entryRaw}`, '检查 namespace / subDir / fileName 后重试') }
  }
  return { entry, subDir }
}

/** manifest 枚举字段校验：kind 必带；format / target 缺省放行（register 与 publish 共用同款文案）。 */
function publishManifestFieldError(kind: string, format?: string, target?: string): MarkerError | undefined {
  if (!(ARTIFACT_KINDS as readonly string[]).includes(kind)) {
    return markerErr('manifest_invalid', `manifest kind 非法：${kind}`, `kind 取值须为 ${ARTIFACT_KINDS.join(' / ')} 之一`)
  }
  if (format !== undefined && !(ARTIFACT_FORMATS as readonly string[]).includes(format)) {
    return markerErr('manifest_invalid', `manifest format 非法：${format}`, `format 取值须为 ${ARTIFACT_FORMATS.join(' / ')} 之一`)
  }
  if (target !== undefined && !(ARTIFACT_TARGETS as readonly string[]).includes(target)) {
    return markerErr('manifest_invalid', `manifest target 非法：${target}`, `target 取值须为 ${ARTIFACT_TARGETS.join(' / ')} 之一`)
  }
  return undefined
}

type PublishSupportingFilesResult = { files: string[] } | { error: MarkerError }

/** publish supportingFiles 校验归一（树内相对 POSIX 路径，任一越界即整批拒绝）。 */
function publishSupportingFilesOf(items: string[] | undefined): PublishSupportingFilesResult {
  const files: string[] = []
  for (const item of items ?? []) {
    const rel = validateArtifactRelPath(item)
    if (rel === null) {
      return { error: markerErr('supporting_file_out_of_scope', `supportingFiles 路径越界：${item}`, 'supportingFiles 必须是 artifacts 树内相对 POSIX 路径') }
    }
    files.push(rel)
  }
  return { files }
}

/** publish manifest 装配：origin 由 namespace/subDir 派生（refId = subDir），可选字段在场才带 key。 */
function publishManifestOf(
  params: { namespace: 'plan' | 'canvas'; kind: string; format?: string; target?: string; title?: string },
  entry: string,
  subDir: string | undefined,
  supportingFiles: string[],
): ArtifactManifest {
  const origin: ArtifactOrigin = { kind: params.namespace, ...(subDir !== undefined ? { refId: subDir } : {}) }
  return {
    schemaVersion: 1,
    kind: params.kind as ArtifactManifest['kind'],
    entry,
    origin,
    ...(params.format !== undefined ? { format: params.format as ArtifactManifest['format'] } : {}),
    ...(params.target !== undefined ? { target: params.target as ArtifactManifest['target'] } : {}),
    ...(params.title !== undefined ? { title: params.title } : {}),
    supportingFiles,
  }
}

/** 领域动作失败：code 是业务原始错误码（透传，不压成 invalid_params），hint 携带恢复动作。 */
export class ArtifactActionError extends Error {
  readonly code: string
  readonly hint: string
  constructor(code: string, message: string, hint: string) {
    super(message)
    this.code = code
    this.hint = hint
  }
}

export class ArtifactFeatureMessageHandler {
  readonly handles: ClientMessageType[]
  private readonly ctx: ArtifactFeatureHandlerContext
  private readonly artifactRepository: ArtifactPublishPort

  constructor(ctx: ArtifactFeatureHandlerContext) {
    this.ctx = ctx
    this.artifactRepository = ctx.artifactRepository
    // 测试钩子只在非打包态注册（打包构建无该 handler 登记）
    this.handles = [
      'artifact.list',
      'comment.list',
      'comment.execute',
      ...(isPackagedBuild() ? [] : (['comment.injectDeliveryReceipt'] as ClientMessageType[])),
    ]
  }

  async handleArtifactMessage(msg: ClientMessage, ws: WsType): Promise<void> {
    switch (msg.type) {
      case 'artifact.list': {
        const sessionId = msg.payload.sessionId
        if (typeof sessionId !== 'string' || sessionId === '') {
          return this.ctx.sendError(ws, 'invalid_params', 'artifact.list 缺 sessionId', msg.id)
        }
        const res = await this.ctx.providerRegistry.listAll(sessionId)
        return this.ctx.reply(ws, msg.id, 'artifact.list', {
          artifacts: res.artifacts,
          diagnostics: res.diagnostics,
        })
      }
      case 'comment.list': {
        const { sessionId, key } = msg.payload
        if (typeof sessionId !== 'string' || sessionId === '') {
          return this.ctx.sendError(ws, 'invalid_params', 'comment.list 缺 sessionId', msg.id)
        }
        // 孤儿差集不在 runtime 派生（不再全树扫描 artifacts）：renderer 已缓存 artifact.list
        // 清单，消费侧做差零 IO；此处只返回线程与视图
        const list = await this.ctx.commentService.list(sessionId, key)
        return this.ctx.reply(ws, msg.id, 'comment.list', {
          threads: list.threads,
          views: list.views,
          ...(list.error !== undefined ? { error: list.error } : {}),
        })
      }
      case 'comment.execute': {
        const { sessionId, command } = msg.payload
        if (typeof sessionId !== 'string' || sessionId === '' || typeof command !== 'object' || command === null) {
          return this.ctx.sendError(ws, 'invalid_params', 'comment.execute 缺 sessionId 或 command', msg.id)
        }
        const result = await this.ctx.commentService.execute(sessionId, command as CommentCommand)
        return this.ctx.reply(ws, msg.id, 'comment.execute', result)
      }
      case 'comment.injectDeliveryReceipt': {
        if (isPackagedBuild()) return
        const { sessionId, receipt } = msg.payload
        if (typeof sessionId !== 'string' || sessionId === '' || typeof receipt !== 'object' || receipt === null) {
          return this.ctx.sendError(ws, 'invalid_params', 'comment.injectDeliveryReceipt 缺 sessionId 或 receipt', msg.id)
        }
        const result = await this.ctx.commentService.injectDeliveryReceipt(sessionId, receipt as DeliveryReceipt)
        return this.ctx.reply(ws, msg.id, 'comment.injectDeliveryReceipt', result)
      }
      default:
        return
    }
  }

  /**
   * 领域动作单一入口：marker 通道与 Host Bridge 方法共用（不形成两份业务逻辑）。
   * 失败抛 ArtifactActionError（业务原始错误码 + 恢复动作），成功返回领域结果。
   */
  async invokeAction(sessionId: string, action: string, params: unknown): Promise<unknown> {
    if (!(ARTIFACT_MARKER_ACTIONS as readonly string[]).includes(action)) {
      throw new ArtifactActionError('invalid_params', `artifact marker 请求畸形：action=${action}`, '对照 ARTIFACT_MARKER_ACTIONS 词表修正 action / params 后重试')
    }
    const payload = { action, params }
    if (!isArtifactMarkerPayload(payload)) {
      throw new ArtifactActionError('invalid_params', `artifact marker ${action} params 形状非法`, '对照契约 params 形状修正后重试')
    }
    let result: unknown
    switch (action as ArtifactMarkerAction) {
      case 'register':
        result = await this.markerRegister(sessionId, payload.params as never)
        break
      case 'present':
        result = await this.markerPresent(sessionId, payload.params as never)
        break
      case 'comments_list':
        result = await this.markerCommentsList(sessionId, payload.params as never)
        break
      case 'comment_respond':
        result = await this.markerCommentRespond(sessionId, payload.params as never)
        break
      case 'publish':
        result = await this.markerPublish(sessionId, payload.params as never)
        break
    }
    if (isMarkerError(result)) {
      throw new ArtifactActionError(result.error.code, result.error.message, result.error.recover)
    }
    return result
  }

  /** select + ARTIFACT_MARKER 通道请求处理（EventInterpreter/EventAdapter fire-and-forget 调）。 */
  async handleMarker(
    requestId: string,
    sessionId: string,
    action: ArtifactMarkerAction | '__malformed__',
    params: Record<string, unknown>,
  ): Promise<void> {
    const respond = (data: unknown): void => {
      const delivered = this.ctx.sendExtensionUiResponse(sessionId, requestId, JSON.stringify(data), 'select')
      if (delivered !== true) {
        console.warn(`[artifact] marker 应答未送达 sid=${sessionId} requestId=${requestId}`)
      }
    }
    try {
      const result = await this.invokeAction(sessionId, action, params)
      respond(result)
    } catch (e) {
      console.warn(`[artifact] marker ${action} failed sid=${sessionId}: ${toErrorMessage(e)}`)
      if (e instanceof ArtifactActionError) {
        respond(markerErr(e.code, e.message, e.hint))
      } else {
        respond(markerErr('invalid_params', toErrorMessage(e), '核对参数后重试；详见 runtime 日志'))
      }
    }
  }

  private resolveKey(sessionId: string, keyInput: { sessionId?: string; providerId: string; artifactId: string }): ArtifactKey {
    const owner = keyInput.sessionId ?? sessionId
    let artifactId = keyInput.artifactId
    // file provider 的 artifactId 可写相对 artifacts 根的 entry 简写（含子目录路径）：
    // 已带 `<sid>/` 全限定前缀则原样保留，否则补调用会话前缀。
    if (keyInput.providerId === 'file' && !artifactId.startsWith(`${owner}/`)) {
      artifactId = `${owner}/${artifactId}`
    }
    return { sessionId: owner, providerId: keyInput.providerId as ArtifactKey['providerId'], artifactId }
  }

  private async markerRegister(
    sessionId: string,
    params: { path: string; kind: string; format?: string; target?: string; title?: string; supportingFiles?: string[] },
  ): Promise<unknown> {
    const rawEntry = this.ctx.fileProvider.relativeEntryOf(sessionId, params.path)
    if (rawEntry === null) {
      return markerErr('entry_out_of_scope', `entry 路径越界：${params.path}`, 'path 必须是 artifacts 树内相对路径（或树内绝对路径），不得含 .. 或绝对树外路径')
    }
    // 大小写不敏感卷归一为磁盘真实文件名；磁盘不存在 → 显式 not_found（不静默登记失效）
    const entry = this.ctx.fileProvider.normalizeEntryCase(sessionId, rawEntry)
    if (entry === null) {
      return markerErr('not_found', `产物文件不存在：${rawEntry}`, '先把产物文件写入会话 artifacts 树（核对大小写与相对路径）后重试')
    }
    const exists = await this.ctx.fileProvider.entryExists(sessionId, entry)
    if (!exists) {
      return markerErr('not_found', `产物文件不存在：${entry}`, '先把产物文件写入会话 artifacts 树（或核对相对路径）后重试')
    }
    const fieldError = publishManifestFieldError(params.kind, params.format, params.target)
    if (fieldError !== undefined) return fieldError
    const supportingFiles: string[] = []
    for (const item of params.supportingFiles ?? []) {
      const rel = this.ctx.fileProvider.relativeEntryOf(sessionId, item)
      if (rel === null) {
        return markerErr('supporting_file_out_of_scope', `supportingFiles 路径越界：${item}`, 'supportingFiles 必须是 artifacts 树内相对 POSIX 路径')
      }
      supportingFiles.push(rel)
    }
    const manifest: ArtifactManifest = {
      schemaVersion: 1,
      kind: params.kind as ArtifactManifest['kind'],
      entry,
      ...(params.format !== undefined ? { format: params.format as ArtifactManifest['format'] } : {}),
      ...(params.target !== undefined ? { target: params.target as ArtifactManifest['target'] } : {}),
      ...(params.title !== undefined ? { title: params.title } : {}),
      supportingFiles,
    }
    let ref: unknown
    try {
      ref = await this.ctx.fileProvider.persistManifest(sessionId, entry, manifest)
    } catch (e) {
      return markerErr(
        'artifact_store_unwritable',
        `写入产物 manifest 失败：${toErrorMessage(e)}`,
        `检查会话 artifacts 目录与 sidecar 路径的写权限后重试（目标 ${entry}.artifact.json）；错误详情见 runtime 日志`,
      )
    }
    await this.ctx.fileProvider.reconcile(sessionId)
    return { ref, manifest }
  }

  /**
   * publish：ArtifactRepository 唯一发布写口（plan / canvas 发布快照）。
   * entry 由 namespace + subDir + fileName 确定性拼出（无时间戳 → 重登同路径 artifactId 不变、
   * revision 随内容变）；origin 由 namespace/subDir 派生；supportingFiles 显式保留（含 []）。
   */
  private async markerPublish(
    sessionId: string,
    params: {
      namespace: 'plan' | 'canvas'
      subDir?: string
      fileName: string
      content: string
      kind: string
      format?: string
      target?: string
      title?: string
      supportingFiles?: string[]
      present?: boolean
    },
  ): Promise<unknown> {
    if (params.namespace !== 'plan' && params.namespace !== 'canvas') {
      return markerErr('invalid_params', `publish namespace 非法：${String(params.namespace)}`, 'namespace 取值须为 plan / canvas 之一')
    }
    const path = publishPathOf(params)
    if ('error' in path) return path.error
    const fieldError = publishManifestFieldError(params.kind, params.format, params.target)
    if (fieldError !== undefined) return fieldError
    const files = publishSupportingFilesOf(params.supportingFiles)
    if ('error' in files) return files.error
    const manifest = publishManifestOf(params, path.entry, path.subDir, files.files)
    const published = await this.artifactRepository.publishArtifact({ sessionId, entry: path.entry, content: params.content, manifest })
    if (!published.ok) {
      return markerErr(published.error.code, published.error.message, published.error.recover)
    }
    let presentOutcome: unknown
    if (params.present === true) {
      presentOutcome = await this.markerPresent(sessionId, {
        key: { providerId: 'file', artifactId: published.ref.artifactId },
      })
    }
    return { ref: published.ref, manifest: published.manifest, ...(presentOutcome !== undefined ? { present: presentOutcome } : {}) }
  }

  private async markerPresent(sessionId: string, params: { key: { sessionId?: string; providerId: string; artifactId: string } }): Promise<unknown> {
    // 对称收紧（comments_list 同款拒绝形态）：key.sessionId 指向其它会话 → 拒绝（跨会话 present）
    if (params.key.sessionId !== undefined && params.key.sessionId !== sessionId) {
      return markerErr('ownership_mismatch', `artifact_present 不能操作其它会话的产物：key.sessionId=${params.key.sessionId}`, '省略 key.sessionId 或传当前会话 id 后重试')
    }
    const key = this.resolveKey(sessionId, params.key)
    const listed = await this.ctx.providerRegistry.listAll(key.sessionId)
    const hit = listed.artifacts.find((a) => a.providerId === key.providerId && a.artifactId === key.artifactId)
    if (hit === undefined) {
      return markerErr('artifact_not_found', `产物不在清单：${key.providerId}/${key.artifactId}`, '先 artifact.list 核对产物键，或用 artifact_register 登记')
    }
    this.ctx.broadcast({
      type: 'artifact.present',
      id: this.ctx.nextPushId(),
      payload: { key, sessionId: key.sessionId },
    })
    return { presented: true }
  }

  private async markerCommentsList(sessionId: string, params: { key?: { sessionId?: string; providerId: string; artifactId: string } }): Promise<unknown> {
    // 作用域以受信 handler sessionId 为限：key.sessionId 指向其它会话 → 拒绝（跨会话读）
    if (params.key?.sessionId !== undefined && params.key.sessionId !== sessionId) {
      return markerErr('ownership_mismatch', `artifact_comments_list 不能读取其它会话的评论：key.sessionId=${params.key.sessionId}`, '省略 key.sessionId 或传当前会话 id 后重试')
    }
    const absSession = sessionId
    const key = params.key !== undefined ? this.resolveKey(sessionId, params.key) : undefined
    const list = await this.ctx.commentService.list(absSession, key)
    const threads = list.threads
      .filter((t) => list.views[t.threadId]?.pendingResponse === true)
      .map((t) => ({
        threadId: t.threadId,
        key: { sessionId: t.sessionId, providerId: t.providerId, artifactId: t.artifactId },
        state: t.state,
        anchor: t.anchor,
        body: t.body,
        baseRevision: t.baseRevision,
        createdAt: t.createdAt,
      }))
    return { threads }
  }

  private async markerCommentRespond(
    sessionId: string,
    params: { thread_id?: string; verdict: 'adopted' | 'rejected'; note?: string },
  ): Promise<unknown> {
    let threadId = params.thread_id
    if (threadId === undefined) {
      const list = await this.ctx.commentService.list(sessionId)
      const applying = list.threads.filter((t) => t.state === 'applying')
      if (applying.length === 0) {
        return markerErr('thread_not_found', '当前会话没有 applying 线程', '先 artifact_comments_list 查看待响应线程')
      }
      if (applying.length > 1) {
        return markerErr('ambiguous_thread', `当前会话有 ${applying.length} 个 applying 线程，无法省略 thread_id`, '显式传 thread_id 指定要响应的线程')
      }
      threadId = applying[0]!.threadId
    }
    const list = await this.ctx.commentService.list(sessionId)
    const thread = list.threads.find((t) => t.threadId === threadId)
    if (thread === undefined) {
      return markerErr('thread_not_found', `线程不存在：${threadId}`, '先 artifact_comments_list 获取最新线程清单')
    }
    const result = await this.ctx.commentService.execute(sessionId, {
      type: 'respond',
      key: { sessionId: thread.sessionId, providerId: thread.providerId, artifactId: thread.artifactId },
      threadId,
      verdict: params.verdict,
      ...(params.note !== undefined ? { note: params.note } : {}),
    })
    if ('error' in result) {
      return markerErr(result.error.code, result.error.recover, result.error.recover)
    }
    if ('thread' in result) {
      return { thread: { threadId: result.thread.threadId, state: result.thread.state } }
    }
    return markerErr('invalid_transition', 'respond 未产生线程结果', '重试 artifact_comment_respond')
  }
}
