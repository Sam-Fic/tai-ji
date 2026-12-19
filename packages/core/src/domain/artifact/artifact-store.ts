/**
 * artifact + comment renderer 侧 per-session 状态（ADR-0049 Map 分区）。
 *
 * 数据面 = RPC artifact.list / comment.list / comment.execute（拉为主 ADR-0097）；
 * 视图状态按 (ArtifactKey, owner) 分槽（会话激活期内存）；自动唤起边界复用 canvas 形态。
 */
import { markRaw, reactive, ref } from 'vue'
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

export type CommentThreadView = CommentThread & { orphan: boolean | 'unknown' }

/** comment.execute 错误回执槽（U-09：失败显式呈现，ADR-0122 ⑧）；seq 供面板区分重复出现 */
export type CommentExecuteError = { code: string; recover: string; at: number; seq: number }

export type ArtifactSessionPartition = {
  artifacts: ArtifactRef[]
  diagnostics: ArtifactListReply['diagnostics']
  listError: string | null
  listLoaded: boolean
  listLoading: boolean
  /** 线程本体（孤儿差集由 deriveOrphanFlaggedThreads 消费侧派生，不落存储） */
  threads: CommentThread[]
  views: Record<string, ThreadView>
  commentError: { code: string; recover: string } | null
  /** 最近一次 comment.execute 的错误回执（成功 / 下次 execute 覆盖清除） */
  commentExecuteError: CommentExecuteError | null
  /** execute 错误去重序号（per-session 递增） */
  executeErrorSeq: number
  commentsLoaded: boolean
  /** (ArtifactKey, owner) 视图状态槽（内存） */
  viewStates: Map<string, unknown>
  closedByUser: Set<string>
  /** A12 orphan 派生记忆化槽（markRaw 非响应式）：依赖 = 三条上游数组引用，槽本身
   *  不参与响应式追踪（比较基准即引用）；分区生命周期随会话，无独立清理点。 */
  orphanMemo: OrphanDeriveMemo | null
}

/** A12：orphan 派生缓存条目（deps 三引用 + 结果数组；deps 任一换引用即失效重算）。 */
type OrphanDeriveMemo = {
  artifacts: ArtifactRef[]
  diagnostics: ArtifactListReply['diagnostics']
  threads: CommentThread[]
  result: CommentThreadView[]
}

function createPartition(): ArtifactSessionPartition {
  return reactive({
    artifacts: [] as ArtifactRef[],
    diagnostics: [] as ArtifactListReply['diagnostics'],
    listError: null as string | null,
    listLoaded: false,
    listLoading: false,
    threads: [] as CommentThread[],
    views: {} as Record<string, ThreadView>,
    commentError: null as { code: string; recover: string } | null,
    commentExecuteError: null as CommentExecuteError | null,
    executeErrorSeq: 0,
    commentsLoaded: false,
    viewStates: new Map<string, unknown>(),
    closedByUser: new Set<string>(),
    orphanMemo: null as OrphanDeriveMemo | null,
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
  overlay: ArtifactOverlaySnapshot | null
  /** 当前前台会话（present 归属会话）：workspace 浮层属其它会话时可被本会话 present 替换，
   *  同会话的非 artifact 浮层（如 canvas tab）不被 same-session present 抢走。 */
  presentSessionId?: string
}): boolean {
  if (input.closedByUser) return false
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

export function markArtifactClosedByUser(sessionId: string, key: ArtifactKey): void {
  const p = writableArtifactPartition(sessionId)
  p?.closedByUser.add(`${key.providerId}\u0000${key.artifactId}`)
}

/** A2 渲染侧 in-flight 合并：同会话并发 refresh 共享同一 Promise（参照 image-source-resolver
 * resolveImageSrc 的 in-flight 模式），广播风暴（K 条 artifact.updated → K 次调用）只发一次 RPC。
 * 完成即删（无论成败）：后续调用重新发起拉取；无定时器、无时间窗（ADR-0190）。
 * 已知窗口：共享轮次拿到的清单不含「RPC 发出后、新 reconcile 完成」的变化，由下一事件边沿
 * （工具结束广播/挂载刷新）兜底；现状双 RPC 并发反而存在完成乱序旧盖新的竞态，共享后消除。
 * 登记表 §4 ⑧ EX-C：in-flight 去重簿记（条目持 Promise 本体非 GUI 数据，清单本体在分区） */
// taste:allow-no-data-owner W24-EX-C
const inflightArtifactRefresh = new Map<string, Promise<void>>()

export function refreshArtifactsFor(sessionId: string): Promise<void> {
  const inflight = inflightArtifactRefresh.get(sessionId)
  if (inflight) return inflight
  const task = doRefreshArtifactsFor(sessionId)
  inflightArtifactRefresh.set(sessionId, task)
  void task.finally(() => {
    if (inflightArtifactRefresh.get(sessionId) === task) inflightArtifactRefresh.delete(sessionId)
  })
  return task
}

async function doRefreshArtifactsFor(sessionId: string): Promise<void> {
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

/**
 * 孤儿差集派生（消费侧，E70/F55：宿主按当前 ArtifactRef 清单做差——「宿主」= renderer）：
 * runtime comment.list 不再做全树扫描，本函数用分区缓存的 artifact.list 清单做差（零 IO，
 * 响应式跟随 artifacts/diagnostics 缓存更新）。provider 清单失败 → 'unknown'（对齐原
 * runtime 口径，diagnostics 中 artifact_list_failed 即 provider 清单失败）。
 */
export function deriveOrphanFlaggedThreads(sessionId: string): CommentThreadView[] {
  const p = readArtifactPartition(sessionId)
  if (!p) return []
  // A12 记忆化：deps 三数组引用全等即复用上次结果（每次 refresh 都整数组换引用，引用比对
  // 即内容变化判定；数据语义未变的刷新——无变化广播后的重复拉取、多面板同源读取——不再
  // 全量 map 新对象导致下游 computed 全链失效）。比较读 deps 本身建立了响应式依赖，缓存
  // 命中不影响上游更新触发。
  const memo = p.orphanMemo
  if (memo !== null && memo.artifacts === p.artifacts && memo.diagnostics === p.diagnostics && memo.threads === p.threads) {
    return memo.result
  }
  const present = new Set(p.artifacts.map((a) => artifactKeyId(a)))
  const failed = new Set(
    p.diagnostics.filter((d) => d.reconcileError?.code === 'artifact_list_failed').map((d) => d.providerId),
  )
  const result = p.threads.map((t) => {
    const orphan: boolean | 'unknown' = failed.has(t.providerId)
      ? 'unknown'
      : present.has(artifactKeyId(t))
        ? false
        : true
    return { ...t, orphan }
  })
  // markRaw：槽不参与深度响应式（deps/result 引用由上游数组变化驱动失效，自身无需追踪）
  p.orphanMemo = markRaw({ artifacts: p.artifacts, diagnostics: p.diagnostics, threads: p.threads, result })
  return result
}

export async function executeComment(sessionId: string, command: CommentCommand): Promise<void> {
  const res = await execComment(sessionId, command)
  const p = writableArtifactPartition(sessionId)
  if (p) {
    // U-09：execute 错误回执显式入槽（此前 invalid_transition / deliver_in_progress 等全静默）；
    // 成功或下次 execute（无论成败）覆盖/清除，面板渲染 code + recover
    p.commentExecuteError = 'error' in res
      ? { code: res.error.code, recover: res.error.recover, at: Date.now(), seq: ++p.executeErrorSeq }
      : null
  }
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
