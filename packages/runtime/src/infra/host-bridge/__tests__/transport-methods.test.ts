import { describe, expect, it, vi } from 'vitest'
import type { BridgeCallContext } from '@zhushanwen/extension-protocol/host-bridge'
import { MethodRouter } from '../method-router'
import {
  registerTransportHostBridgeMethods,
  type HostBridgeMethodRegistration,
} from '../../../transport/host-bridge-methods'
import type { ArtifactFeatureMessageHandler } from '../../../transport/artifact-feature-message-handler'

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
