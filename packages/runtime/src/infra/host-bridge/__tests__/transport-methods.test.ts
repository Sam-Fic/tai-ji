import { describe, expect, it, vi } from 'vitest'
import type { BridgeCallContext } from '@zhushanwen/extension-protocol/host-bridge'
import { MethodRouter } from '../method-router'
import {
  registerTransportHostBridgeMethods,
  type HostBridgeMethodRegistration,
} from '../../../transport/host-bridge-methods'
import type { ArtifactFeatureMessageHandler } from '../../../transport/artifact-feature-message-handler'
import type { CanvasMessageHandler } from '../../../transport/canvas-message-handler'
import type { SessionManagerHandler } from '../../../transport/session-manager-handler'

function ctx(overrides: Partial<BridgeCallContext> = {}): BridgeCallContext {
  return {
    principal: { kind: 'main', processInstanceId: 'p1', runtimeEpoch: 'e' },
    processInstanceId: 'p1',
    ownerSessionId: 's1',
    callerSessionId: 's1',
    actor: { kind: 'main' },
    signal: new AbortController().signal,
    ...overrides,
  }
}

function register(
  handler: { invokeAction: (sid: string, action: string, params: unknown) => Promise<unknown> },
): MethodRouter {
  const router = new MethodRouter()
  const registrar = (method: string, registration: HostBridgeMethodRegistration) =>
    router.register(method, registration)
  registerTransportHostBridgeMethods(registrar, {
    artifactFeatureHandler: handler as unknown as ArtifactFeatureMessageHandler,
  })
  return router
}

describe('registerTransportHostBridgeMethods（artifact.*）', () => {
  it('routes the four artifact methods to the shared invokeAction with the principal session id', async () => {
    const invokeAction = vi.fn(async (_sid: string, action: string) => ({ action }))
    const router = register({ invokeAction })
    const dispatched = await router.dispatch('artifact.register', { path: 'a.md', kind: 'markdown' }, ctx())
    expect(dispatched.ok).toBe(true)
    expect(invokeAction).toHaveBeenCalledWith('s1', 'register', { path: 'a.md', kind: 'markdown' })
    const other = await router.dispatch('artifact.present', { key: { providerId: 'file', artifactId: 'a.md' } }, ctx({ ownerSessionId: 's2' }))
    expect(other.ok).toBe(true)
    expect(invokeAction).toHaveBeenLastCalledWith('s2', 'present', { key: { providerId: 'file', artifactId: 'a.md' } })
  })

  it('passes business error codes through untouched (hint carries the recovery action)', async () => {
    const router = register({
      invokeAction: async () => {
        throw Object.assign(new Error('other session'), { code: 'ownership_mismatch', hint: 'omit key.sessionId' })
      },
    })
    const outcome = await router.dispatch('artifact.comments_list', {}, ctx())
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) {
      expect(outcome.error.code).toBe('ownership_mismatch')
      expect(outcome.error.hint).toBe('omit key.sessionId')
    }
  })

  it('rejects calls when the principal has no owner session id', async () => {
    const invokeAction = vi.fn(async () => ({}))
    const router = register({ invokeAction })
    const outcome = await router.dispatch('artifact.register', {}, ctx({ ownerSessionId: '' }))
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) expect(outcome.error.code).toBe('not_connected')
    expect(invokeAction).not.toHaveBeenCalled()
  })
})

describe('registerTransportHostBridgeMethods（canvas.call）', () => {
  it('routes canvas.call to invokeCanvasCall with the principal session id and keeps the reply object', async () => {
    const router = new MethodRouter()
    const invokeCanvasCall = vi.fn(async () => ({ ok: true, canvasId: 'c1' }))
    registerTransportHostBridgeMethods(
      (method, registration) => router.register(method, registration),
      { canvasHandler: { invokeCanvasCall } as unknown as CanvasMessageHandler },
    )
    const outcome = await router.dispatch('canvas.call', { action: 'read', params: { canvasId: 'c1' } }, ctx({ ownerSessionId: 's9' }))
    expect(outcome).toEqual({ ok: true, value: { ok: true, canvasId: 'c1' } })
    expect(invokeCanvasCall).toHaveBeenCalledWith('s9', { action: 'read', params: { canvasId: 'c1' } })
  })
})

describe('registerTransportHostBridgeMethods（session-manager）', () => {
  it('registers one bridge method per action and routes with the owner session id', async () => {
    const router = new MethodRouter()
    const invokeAction = vi.fn(async (_action: string, _sid: string, params: Record<string, unknown>) => ({ params }))
    registerTransportHostBridgeMethods(
      (method, registration) => router.register(method, registration),
      { sessionManagerHandler: { invokeAction } as unknown as SessionManagerHandler },
    )
    const dispatched = await router.dispatch('session.abort', { sessionId: 'target' }, ctx({ ownerSessionId: 's1' }))
    expect(dispatched.ok).toBe(true)
    expect(invokeAction).toHaveBeenCalledWith('abort', 's1', { sessionId: 'target' }, expect.any(String))
    const manage = await router.dispatch('message.manage', { op: 'revoke' }, ctx({ ownerSessionId: 's1' }))
    expect(manage.ok).toBe(true)
    expect(invokeAction).toHaveBeenLastCalledWith('manage', 's1', { op: 'revoke' }, expect.any(String))
  })

  it('rejects session-manager calls without an owner session id', async () => {
    const router = new MethodRouter()
    const invokeAction = vi.fn(async () => ({}))
    registerTransportHostBridgeMethods(
      (method, registration) => router.register(method, registration),
      { sessionManagerHandler: { invokeAction } as unknown as SessionManagerHandler },
    )
    const outcome = await router.dispatch('session.list', {}, ctx({ ownerSessionId: '' }))
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) expect(outcome.error.code).toBe('not_connected')
    expect(invokeAction).not.toHaveBeenCalled()
  })
})
