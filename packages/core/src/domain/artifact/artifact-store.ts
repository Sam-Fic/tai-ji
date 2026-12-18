/**
 * artifact + comment renderer 侧 per-session 状态（ADR-0049 Map 分区）。
 *
 * 数据面 = RPC artifact.list / comment.list / comment.execute（拉为主 ADR-0097）；
 * 视图状态按 (ArtifactKey, owner) 分槽（会话激活期内存）；自动唤起边界复用 canvas 形态。
 */
import { reactive, ref } from 'vue'
import type { ArtifactKey, ArtifactRef, CommentCommand, CommentThread, ThreadView } from '@zhushanwen/extension-protocol'
import type { OverlayContentKind } from '@taiji/shared'
import { list as listArtifacts, type ArtifactListReply } from '../../transport/api/domains/artifact'
import { execute as execComment, list as listComments } from '../../transport/api/domains/comment'
import { useSessionScopedState } from '../../foundation/use-session-scoped-state'

export type ArtifactOverlaySnapshot = {
  isOpen: boolean
  kind: OverlayContentKind | null
  sessionId: string | null
  artifactKey: ArtifactKey | null
}

type CommentThreadView = CommentThread & { orphan: boolean | 'unknown' }

export type ArtifactSessionPartition = {
  artifacts: ArtifactRef[]
  diagnostics: ArtifactListReply['diagnostics']
  listError: string | null
  listLoaded: boolean
  listLoading: boolean
  threads: CommentThreadView[]
  views: Record<string, ThreadView>
  commentError: { code: string; recover: string } | null
  commentsLoaded: boolean
  /** (ArtifactKey, owner) 视图状态槽（内存） */
  viewStates: Map<string, unknown>
  closedByUser: Set<string>
  layerClosedByUser: boolean
}

function createPartition(): ArtifactSessionPartition {
  return reactive({
    artifacts: [] as ArtifactRef[],
    diagnostics: [] as ArtifactListReply['diagnostics'],
    listError: null as string | null,
    listLoaded: false,
    listLoading: false,
    threads: [] as CommentThreadView[],
    views: {} as Record<string, ThreadView>,
    commentError: null as { code: string; recover: string } | null,
    commentsLoaded: false,
    viewStates: new Map<string, unknown>(),
    closedByUser: new Set<string>(),
    layerClosedByUser: false,
  }) as ArtifactSessionPartition
}

const artifactScoped = useSessionScopedState<ArtifactSessionPartition>(ref<string | null>(null), createPartition)

export function readArtifactPartition(sessionId: string | null | undefined): ArtifactSessionPartition | null {
  if (!sessionId) return null
  let p: ArtifactSessionPartition | null = null
  artifactScoped.updateFor(sessionId, (partition) => {
    p = partition
  })
  return p
}

export function writableArtifactPartition(sessionId: string): ArtifactSessionPartition | null {
  if (artifactScoped.isDeleted(sessionId)) return null
  let p: ArtifactSessionPartition | null = null
  artifactScoped.updateFor(sessionId, (partition) => {
    p = partition
  })
  return p
}

export function artifactKeyId(key: ArtifactKey): string {
  return `${key.sessionId}\u0000${key.providerId}\u0000${key.artifactId}`
}

/** 自动唤起边界（复用 canvas 三边界形态）：仅 present 触发 / 关闭后不再 / 其他浮层不抢。 */
export function shouldAutoOpenArtifact(input: {
  closedByUser: boolean
  layerClosedByUser?: boolean
  overlay: ArtifactOverlaySnapshot | null
  /** 当前前台会话（present 归属会话）：workspace 浮层属其它会话时可被本会话 present 替换，
   *  同会话的非 artifact 浮层（如 canvas tab）不被 same-session present 抢走。 */
  presentSessionId?: string
}): boolean {
  if (input.closedByUser || input.layerClosedByUser === true) return false
  if (input.overlay === null) return false
  if (input.overlay.isOpen && input.overlay.kind !== 'artifact') {
    // 浮层 snapshot 把 workspace 的 l1 摊平为 kind（canvas / workflow / scheduler）：
    // 同会话的 workspace 视角不被 present 抢走（如 canvas tab 在开）；
    // 归属其它会话的 workspace 视角在前台切走后被本会话 present 替换（HS2 归属边界）。
    const workspaceL1 =
      input.overlay.kind === 'workspace' ||
      input.overlay.kind === 'canvas' ||
      input.overlay.kind === 'workflow' ||
      input.overlay.kind === 'scheduler'
    if (
      workspaceL1 &&
      input.presentSessionId !== undefined &&
      input.overlay.sessionId !== null &&
      input.overlay.sessionId !== input.presentSessionId
    ) {
      return true
    }
    return false
  }
  return true
}

export function isArtifactClosedByUser(sessionId: string, key: ArtifactKey): boolean {
  const p = readArtifactPartition(sessionId)
  return p?.closedByUser.has(`${key.providerId}\u0000${key.artifactId}`) ?? false
}

export function isArtifactLayerClosedByUser(sessionId: string): boolean {
  return readArtifactPartition(sessionId)?.layerClosedByUser ?? false
}

export function markArtifactClosedByUser(sessionId: string, key: ArtifactKey): void {
  const p = writableArtifactPartition(sessionId)
  p?.closedByUser.add(`${key.providerId}\u0000${key.artifactId}`)
}

export function markArtifactLayerClosedByUser(sessionId: string): void {
  const p = writableArtifactPartition(sessionId)
  if (p) p.layerClosedByUser = true
}

export async function refreshArtifactsFor(sessionId: string): Promise<void> {
  const p = writableArtifactPartition(sessionId)
  if (!p) return
  p.listLoading = true
  try {
    const res = await listArtifacts(sessionId)
    p.artifacts = res.artifacts
    p.diagnostics = res.diagnostics
    p.listError = null
    p.listLoaded = true
  } catch (e) {
    p.listError = e instanceof Error ? e.message : String(e)
  } finally {
    p.listLoading = false
  }
}

export async function refreshCommentsFor(sessionId: string, key?: ArtifactKey): Promise<void> {
  const p = writableArtifactPartition(sessionId)
  if (!p) return
  try {
    const res = await listComments(sessionId, key)
    p.threads = res.threads
    p.views = res.views
    p.commentError = res.error ?? null
    p.commentsLoaded = true
  } catch (e) {
    p.commentError = { code: 'comment_list_failed', recover: e instanceof Error ? e.message : String(e) }
  }
}

export async function executeComment(sessionId: string, command: CommentCommand): Promise<void> {
  await execComment(sessionId, command)
  await refreshCommentsFor(sessionId)
}

export function getViewState<T = unknown>(sessionId: string, key: ArtifactKey, owner: 'renderer' | 'comment-panel'): T | undefined {
  const p = readArtifactPartition(sessionId)
  if (!p) return undefined
  return p.viewStates.get(`${artifactKeyId(key)}\u0000${owner}`) as T | undefined
}

export function setViewState(sessionId: string, key: ArtifactKey, owner: 'renderer' | 'comment-panel', value: unknown): void {
  const p = writableArtifactPartition(sessionId)
  if (!p) return
  p.viewStates.set(`${artifactKeyId(key)}\u0000${owner}`, value)
}
