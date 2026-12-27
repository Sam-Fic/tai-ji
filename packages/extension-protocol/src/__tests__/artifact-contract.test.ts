import { describe, it, expect } from 'vitest'
import {
  ARTIFACT_KINDS,
  ARTIFACT_FORMATS,
  ARTIFACT_TARGETS,
  ANCHOR_KINDS,
  ARTIFACT_MARKER,
  ARTIFACT_MARKER_ACTIONS,
  BRIDGE_LIMITS,
  BRIDGE_PROTOCOL,
  PROVIDER_IDS,
  parseArtifactManifest,
  parseBridgeNotify,
  validateArtifactRelPath,
  sidecarPathFor,
  inferKindAndFormat,
  renderCommentDeliveryBlock,
  parseCommentDeliveryId,
  isArtifactMarkerRequest,
  isArtifactMarkerPayload,
  callArtifactMarker,
  commentError,
} from '../index'
import { canvasGraphRenderer } from '../extensions/artifact/__fixtures__/canvas-graph-renderer.shape-check'
import { planDocumentProvider } from '../extensions/artifact/__fixtures__/plan-document-provider.shape-check'

describe('artifact 契约（形状检查与纯函数）', () => {
  it('PROVIDER_IDS / kind / format / target / anchor 封闭表', () => {
    expect(PROVIDER_IDS).toEqual(['file', 'canvas-graph', 'plan-document'])
    expect(ARTIFACT_KINDS).toContain('html')
    expect(ARTIFACT_KINDS).toContain('deck')
    expect(ARTIFACT_FORMATS).toContain('html')
    expect(ARTIFACT_TARGETS).toEqual(['desktop', 'phone', 'tablet'])
    expect(ANCHOR_KINDS).toHaveLength(10)
    expect(ANCHOR_KINDS).toContain('custom')
    expect(BRIDGE_LIMITS.maxContentHeight).toBe(20000)
    expect(BRIDGE_PROTOCOL).toBe(1)
  })

  it('形状检查（fixture 只证明签名可承载非 DOM / 非文件形态）', () => {
    expect(canvasGraphRenderer.bridgeCapabilities).toEqual([])
    expect(canvasGraphRenderer.anchorKinds).toEqual(['graph-node', 'graph-edge'])
    expect(planDocumentProvider.id).toBe('plan-document')
  })

  it('manifest 解析与相对路径校验', () => {
    expect(validateArtifactRelPath('site/index.html')).toBe('site/index.html')
    expect(validateArtifactRelPath('../x.html')).toBeNull()
    expect(validateArtifactRelPath('/abs.html')).toBeNull()
    expect(validateArtifactRelPath('a\\b.html')).toBeNull()
    expect(sidecarPathFor('index.html')).toBe('index.html.artifact.json')
    const m = parseArtifactManifest(
      JSON.stringify({
        schemaVersion: 1,
        kind: 'deck',
        format: 'html',
        target: 'phone',
        title: '演示',
        entry: 'index.html',
        supportingFiles: ['style.css'],
      }),
    )
    expect(m?.kind).toBe('deck')
    expect(m?.target).toBe('phone')
    expect(parseArtifactManifest('{bad')).toBeNull()
    expect(parseArtifactManifest({ schemaVersion: 1, kind: 'nope', entry: 'a.html' })).toBeNull()
    expect(parseArtifactManifest({ schemaVersion: 1, kind: 'html', entry: '../a.html' })).toBeNull()
    expect(inferKindAndFormat('index.html')).toEqual({ kind: 'html', format: 'html' })
  })

  it('manifest origin 可选透传与旧 sidecar 兼容', () => {
    const plain = parseArtifactManifest({ schemaVersion: 1, kind: 'markdown', entry: 'plan/a/design.md', supportingFiles: [] })
    expect(plain?.origin).toBeUndefined()
    expect(plain?.supportingFiles).toEqual([])
    const withOrigin = parseArtifactManifest({
      schemaVersion: 1,
      kind: 'markdown',
      entry: 'plan/a/design.md',
      origin: { kind: 'plan', refId: 'a' },
    })
    expect(withOrigin?.origin).toEqual({ kind: 'plan', refId: 'a' })
    expect(parseArtifactManifest({ schemaVersion: 1, kind: 'markdown', entry: 'a.md', origin: { kind: 'nope' } })).toBeNull()
    expect(parseArtifactManifest({ schemaVersion: 1, kind: 'markdown', entry: 'a.md', origin: { kind: 'plan', refId: 1 } })).toBeNull()
  })

  it('publish action 词表与 params 守卫', () => {
    expect(ARTIFACT_MARKER_ACTIONS).toContain('publish')
    const ok = {
      action: 'publish',
      params: {
        namespace: 'plan',
        subDir: 'slug-a',
        fileName: 'design.md',
        content: '# hi',
        kind: 'markdown',
        format: 'markdown',
        supportingFiles: [],
      },
    }
    expect(isArtifactMarkerPayload(ok)).toBe(true)
    expect(isArtifactMarkerPayload({ ...ok, params: { ...ok.params, namespace: 'other' } })).toBe(false)
    expect(isArtifactMarkerPayload({ ...ok, params: { ...ok.params, content: 1 } })).toBe(false)
    expect(isArtifactMarkerPayload({ ...ok, params: { ...ok.params, present: 'yes' } })).toBe(false)
  })

  it('callArtifactMarker 解析应答并折叠结构化拒绝', async () => {
    const ctx = {
      mode: 'rpc' as const,
      hasUI: true,
      ui: { select: async () => JSON.stringify({ ref: { artifactId: 's/plan/a/design.md' } }) },
    }
    const reply = await callArtifactMarker(ctx, { action: 'present', params: { key: { providerId: 'file', artifactId: 'a' } } })
    expect(reply).toEqual({ ref: { artifactId: 's/plan/a/design.md' } })
    const rejecting = {
      mode: 'rpc' as const,
      hasUI: true,
      ui: { select: async () => JSON.stringify({ error: { code: 'invalid_params', message: 'bad', recover: 'retry' } }) },
    }
    await expect(
      callArtifactMarker(rejecting, { action: 'present', params: { key: { providerId: 'file', artifactId: 'a' } } }),
    ).rejects.toThrow(/invalid_params.*bad.*retry/)
  })

  it('parseBridgeNotify 校验 protocol / 词表 / 限界', () => {
    const base = {
      protocol: 1,
      artifactId: 's/a.html',
      revision: 'rev1',
      loadId: 'load1',
    }
    expect(parseBridgeNotify({ ...base, type: 'hello', payload: { capabilities: ['content-size'] } })).not.toBeNull()
    expect(parseBridgeNotify({ ...base, type: 'content-size', payload: { height: 1500 } })).not.toBeNull()
    expect(parseBridgeNotify({ ...base, type: 'content-size', payload: { height: 100000 } })).toBeNull()
    expect(parseBridgeNotify({ ...base, type: 'comment-create', payload: {} })).toBeNull()
    expect(parseBridgeNotify({ ...base, protocol: 99, type: 'content-size', payload: { height: 10 } })).toBeNull()
    expect(
      parseBridgeNotify({
        ...base,
        type: 'element-picked',
        payload: { selection: { anchorId: 'a1', anchor: { kind: 'element', selector: '#cta', text: 'x'.repeat(1000) } } },
      }),
    ).toBeNull()
    expect(
      parseBridgeNotify({
        ...base,
        type: 'anchors-resolved',
        payload: { results: Array.from({ length: 600 }, (_, i) => ({ anchorId: `a${i}`, match: 'anchored' })) },
      }),
    ).toBeNull()
  })

  it('投递块渲染含 attached-artifact-comments 与可回查 deliveryId', () => {
    const ref = { sessionId: 's1', providerId: 'file' as const, artifactId: 's1/index.html' }
    const block = renderCommentDeliveryBlock(
      [
        {
          ...ref,
          threadId: 'th-1',
          anchor: { kind: 'element', selector: '#cta', text: '立即预约' },
          baseRevision: 'r1',
          body: '按钮颜色改一下',
          author: 'user',
          state: 'open',
          replies: [],
          deliveries: [],
          activeDeliveryId: null,
          createdAt: 1,
        },
      ],
      ref,
      ['u-11111111-1111-1111-1111-111111111111'],
    )
    expect(block).toContain('<attached-artifact-comments')
    expect(block).toContain('#cta')
    expect(parseCommentDeliveryId(block)).toBe('u-11111111-1111-1111-1111-111111111111')
  })

  it('marker 守卫与错误构造', () => {
    const payload = JSON.stringify({ action: 'present', params: { key: { providerId: 'file', artifactId: 'index.html' } } })
    expect(isArtifactMarkerRequest(ARTIFACT_MARKER, [payload])).toBe(true)
    expect(isArtifactMarkerRequest('other', [payload])).toBe(false)
    expect(isArtifactMarkerPayload({ action: 'register', params: { path: 'index.html', kind: 'html' } })).toBe(true)
    // kind / format 取值合法性归 manifest 校验（manifest_invalid），形状守卫只查类型
    expect(isArtifactMarkerPayload({ action: 'register', params: { path: 'index.html', kind: 'bad' } })).toBe(true)
    expect(isArtifactMarkerPayload({ action: 'register', params: { path: 'index.html', kind: 1 } })).toBe(false)
    expect(isArtifactMarkerPayload({ action: 'comment_respond', params: { verdict: 'adopted' } })).toBe(true)
    expect(isArtifactMarkerPayload({ action: 'comment_respond', params: { verdict: 'nope' } })).toBe(false)
    expect(commentError('invalid_transition', 'recover').code).toBe('invalid_transition')
  })

  it('四个工具对应四个 marker action 且 snake_case（publish 为 runtime 发布写口动作，不对应模型工具）', () => {
    expect(ARTIFACT_MARKER_ACTIONS).toEqual(['register', 'present', 'comments_list', 'comment_respond', 'publish'])
    for (const action of ARTIFACT_MARKER_ACTIONS) {
      expect(/^[a-z0-9_]+$/.test(`artifact_${action}`)).toBe(true)
    }
  })

  it('present 参数支持调用会话缺省（sessionId 省略）', () => {
    expect(isArtifactMarkerPayload({ action: 'present', params: { key: { providerId: 'file', artifactId: 'index.html' } } })).toBe(true)
  })
})
