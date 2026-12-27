/** trellis-case:case-a-artifact-01 */
import { describe, expect, it } from 'vitest'
import {
  artifactItemFromRef,
  pendingResponseOf,
  type ArtifactKey,
  type ArtifactManifest,
  type ArtifactRef,
  type CommentThread,
  type CommentThreadState,
} from '../extensions/artifact/index.js'

const manifest: ArtifactManifest = {
  schemaVersion: 1,
  kind: 'html',
  format: 'html',
  title: 'demo',
  entry: 'index.html',
}

const ref: ArtifactRef = {
  sessionId: 'sid-1',
  providerId: 'file',
  artifactId: 'sid-1/e-1',
  kind: 'html',
  format: 'html',
  title: 'demo',
  revision: 'rev-abc',
}

describe('case-a-artifact-01: ArtifactItem / CommentThread 模型准确化', () => {
  it('artifactItemFromRef 保 key / manifest / revision（key 独立副本）', () => {
    const item = artifactItemFromRef(ref, manifest)
    expect(item.key).toEqual({ sessionId: 'sid-1', providerId: 'file', artifactId: 'sid-1/e-1' })
    expect(item.key).not.toBe(ref)
    expect(item.manifest).toEqual(manifest)
    expect(item.revision).toBe('rev-abc')
  })

  it('CommentThreadState 联合覆盖四态', () => {
    const states: CommentThreadState[] = ['open', 'applying', 'needs_review', 'resolved']
    expect(states.every((s) => typeof s === 'string')).toBe(true)
  })

  it('pendingResponseOf ≡ state === "applying"', () => {
    expect(pendingResponseOf({ state: 'open' })).toBe(false)
    expect(pendingResponseOf({ state: 'applying' })).toBe(true)
    expect(pendingResponseOf({ state: 'needs_review' })).toBe(false)
    expect(pendingResponseOf({ state: 'resolved' })).toBe(false)
  })

  it('ArtifactItem 字段仅 key / manifest / revision（无内嵌 threads / deliveries）', () => {
    const item = artifactItemFromRef(ref, manifest)
    expect(Object.keys(item).sort()).toEqual(['key', 'manifest', 'revision'])
    expect('threads' in item).toBe(false)
    expect('deliveries' in item).toBe(false)
  })

  it('CommentThread 是独立聚合：自带 ArtifactKey 外键（独立存储），不内嵌在 ArtifactItem', () => {
    const key: ArtifactKey = { sessionId: 'sid-1', providerId: 'file', artifactId: 'sid-1/e-1' }
    const thread: CommentThread = {
      ...key,
      threadId: 'th-1',
      anchor: { kind: 'block', blockId: 'b1' },
      baseRevision: 'rev-abc',
      body: '评论',
      author: 'user',
      state: 'open',
      replies: [],
      deliveries: [],
      activeDeliveryId: null,
      createdAt: 1,
    }
    expect(Object.keys(thread)).toEqual(
      expect.arrayContaining(['sessionId', 'providerId', 'artifactId', 'threadId', 'deliveries']),
    )
    const item = artifactItemFromRef(ref, manifest)
    expect('threads' in item).toBe(false)
    expect('deliveries' in item).toBe(false)
  })

  it('评论变化不改 Artifact revision（独立聚合，评论不参与 revision）', () => {
    const key: ArtifactKey = { sessionId: 'sid-1', providerId: 'file', artifactId: 'sid-1/e-1' }
    const item = artifactItemFromRef(ref, manifest)
    const threadBefore: CommentThread = {
      ...key,
      threadId: 'th-1',
      anchor: { kind: 'block', blockId: 'b1' },
      baseRevision: item.revision,
      body: '评论',
      author: 'user',
      state: 'open',
      replies: [],
      deliveries: [],
      activeDeliveryId: null,
      createdAt: 1,
    }
    // 评论聚合变化（回复 / 投递 / 状态迁移）后，ArtifactItem revision 不变（两聚合独立）
    const threadAfter: CommentThread = {
      ...threadBefore,
      state: 'applying',
      replies: [...threadBefore.replies, { replyId: 'r1', author: 'agent', body: 'ok', at: 2 }],
      deliveries: [{ deliveryId: 'd1', status: 'delivered', at: 3 }],
    }
    expect(threadAfter.baseRevision).toBe(item.revision)
    const itemAfter = artifactItemFromRef({ ...ref }, { ...manifest })
    expect(itemAfter.revision).toBe(item.revision)
  })
})
