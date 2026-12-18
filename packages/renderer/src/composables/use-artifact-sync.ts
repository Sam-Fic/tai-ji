/**
 * useArtifactSync —— artifact / comment 广播消费与自动唤起编排（canvas use-canvas-sync 同构）。
 *
 * - artifact.updated → 归属会话分区重拉 artifact.list（ADR-0097 拉为主）
 * - comment.updated → 归属会话分区重拉 comment.list
 * - artifact.present → 归属会话 = 前台会话且三边界通过 → openArtifactOverlay
 *   （仅 present 触发 / 用户关闭后不再 / 其他浮层打开不抢）
 * - 关闭打标：用户关闭 artifact 浮层 → 对该 ArtifactKey 打 closed 标记
 */
import { effectScope, onScopeDispose, watch, type EffectScope, type Ref } from 'vue'
import { onCrossSession } from '@taiji/core/transport/api'
import type { ServerMessageMap } from '@taiji/shared'
import { getOverlayControlState, getWorkspaceState, openArtifactOverlay } from '@taiji/core/domain/overlay'
import type { OverlayControlState, OverlayWorkspaceState } from '@taiji/core/domain/overlay'
import {
  isArtifactClosedByUser,
  isArtifactLayerClosedByUser,
  markArtifactClosedByUser,
  refreshArtifactsFor,
  refreshCommentsFor,
  shouldAutoOpenArtifact,
  type ArtifactOverlaySnapshot,
} from '@/stores/artifact'

export function deriveArtifactOverlaySnapshot(
  control: OverlayControlState,
  workspace: OverlayWorkspaceState,
): ArtifactOverlaySnapshot {
  const cur = control.isOpen ? control.current : null
  if (cur === null) return { isOpen: false, kind: null, sessionId: null, artifactKey: null }
  if (cur.kind === 'artifact') {
    return { isOpen: true, kind: 'artifact', sessionId: cur.payload.sessionId, artifactKey: cur.payload }
  }
  if (cur.kind === 'workspace') {
    return { isOpen: true, kind: workspace.l1, sessionId: workspace.sessionId, artifactKey: workspace.artifactKey }
  }
  return { isOpen: true, kind: cur.kind, sessionId: null, artifactKey: null }
}

type PresentListener = (instanceSid: string, payload: ServerMessageMap['artifact.present']) => void
// @data-owner #132 —— artifact present 监听分发槽（控制面：模块级订阅编排表，非数据源）
const presentListeners = new Set<PresentListener>()
const SNAPSHOT_PART_COUNT = 3
const ARTIFACT_PREFIX = 'artifact:'
const ARTIFACT_ID_OFFSET = 2
let refCount = 0
let unsubscribe: (() => void) | null = null
let subScope: EffectScope | null = null

function snapshot(): ArtifactOverlaySnapshot {
  return deriveArtifactOverlaySnapshot(getOverlayControlState(), getWorkspaceState())
}

function handlePresent(payload: ServerMessageMap['artifact.present']): void {
  if (!payload || !payload.key) return
  const sid = payload.key.sessionId
  void refreshArtifactsFor(sid)
  void refreshCommentsFor(sid)
  for (const listener of presentListeners) listener(sid, payload)
}

function ensureSubscribed(): void {
  if (unsubscribe !== null) return
  subScope = effectScope(true)
  unsubscribe =
    subScope.run(() => {
      const unsubs = [
        onCrossSession((msg) => {
          if (msg.type === 'artifact.updated') {
            const inv = msg.payload as ServerMessageMap['artifact.updated']
            if (inv && typeof inv.sessionId === 'string') void refreshArtifactsFor(inv.sessionId)
          } else if (msg.type === 'comment.updated') {
            const p = msg.payload as ServerMessageMap['comment.updated']
            if (p && typeof p.sessionId === 'string') void refreshCommentsFor(p.sessionId)
          } else if (msg.type === 'artifact.present') {
            handlePresent(msg.payload as ServerMessageMap['artifact.present'])
          }
        }),
        watch(
          () => {
            const s = snapshot()
            return s.isOpen && s.kind === 'artifact' && s.artifactKey !== null
              ? `artifact:${s.artifactKey.sessionId}:${s.artifactKey.providerId}:${s.artifactKey.artifactId}`
              : 'closed'
          },
          (now, prev) => {
            if (now !== 'closed' || !prev?.startsWith('artifact:')) return
            const rest = prev.slice(ARTIFACT_PREFIX.length)
            const parts = rest.split(':')
            if (parts.length < SNAPSHOT_PART_COUNT) return
            const sessionId = parts[0]!
            const providerId = parts[1]!
            const artifactId = parts.slice(ARTIFACT_ID_OFFSET).join(':')
            markArtifactClosedByUser(sessionId, { sessionId, providerId: providerId as 'file', artifactId })
          },
          { flush: 'sync' },
        ),
      ]
      return () => {
        for (const u of unsubs) u()
      }
    }) ?? null
}

function releaseSubscription(): void {
  unsubscribe?.()
  unsubscribe = null
  subScope?.stop()
  subScope = null
}

export function useArtifactSync(sidRef: Ref<string | null | undefined>): void {
  refCount++
  ensureSubscribed()
  const listener: PresentListener = (instanceSid, payload) => {
    const sid = sidRef.value ?? null
    if (sid === null || sid !== instanceSid) return
    const key = payload.key
    const allowed = shouldAutoOpenArtifact({
      closedByUser: isArtifactClosedByUser(instanceSid, key),
      layerClosedByUser: isArtifactLayerClosedByUser(instanceSid),
      overlay: snapshot(),
      presentSessionId: instanceSid,
    })
    if (!allowed) return
    openArtifactOverlay(key, instanceSid)
  }
  presentListeners.add(listener)
  onScopeDispose(() => {
    presentListeners.delete(listener)
    refCount--
    if (refCount <= 0) {
      refCount = 0
      releaseSubscription()
    }
  })
  if (sidRef.value) {
    void refreshArtifactsFor(sidRef.value)
    void refreshCommentsFor(sidRef.value)
  }
  watch(sidRef, (sid) => {
    if (!sid) return
    void refreshArtifactsFor(sid)
    void refreshCommentsFor(sid)
  })
}
