/** @real-impl src/transport/extension-message-handler.ts, src/services/extension-service.ts */
// trellis-case:case-b-toggle-rpc-01
// extension.toggleFeature 帧路由单测：路由到 toggleExtensionFeature + reply config.extensions + 错误显式回包。
import { describe, expect, it, vi } from 'vitest'

import type { ClientMessage } from '@taiji/shared'
import { ExtensionMessageHandler } from '../extension-message-handler.js'
import { ExtensionInstallError } from '../../services/extension-service.js'

type Captured = {
  replies: Array<{ id: string | undefined; type: string; payload: Record<string, unknown> }>
  errors: Array<{ id: string | undefined; code: string; message: string; details?: Record<string, unknown> }>
}

function makeHandler(extensionService: Record<string, ReturnType<typeof vi.fn>>) {
  const cap: Captured = { replies: [], errors: [] }
  const ctx = {
    send: vi.fn(),
    reply: vi.fn((_ws: unknown, id: string | undefined, type: string, payload: Record<string, unknown>) => {
      cap.replies.push({ id, type, payload })
    }),
    sendError: vi.fn(
      (_ws: unknown, code: string, message: string, id?: string, details?: Record<string, unknown>) => {
        cap.errors.push({ id, code, message, details })
      },
    ),
    sessionService: { getRpcClient: vi.fn(() => undefined) },
    extensionService,
    extensionTimeoutMgr: { removeRequest: vi.fn(), getPendingRequests: vi.fn(() => []) },
    clearExtensionTimeout: vi.fn(() => false),
    publishUiRequestsResolved: vi.fn(),
  }
  const handler = new ExtensionMessageHandler(
    ctx as unknown as ConstructorParameters<typeof ExtensionMessageHandler>[0],
  )
  return { handler, cap }
}

const WS = {} as never

function frame(payload: Record<string, unknown>): ClientMessage {
  return { type: 'extension.toggleFeature', id: 'm1', payload } as unknown as ClientMessage
}

describe('extension.toggleFeature 路由', () => {
  it('handles 声明认领该 type', () => {
    const { handler } = makeHandler({})
    expect((handler.handles as string[]).includes('extension.toggleFeature')).toBe(true)
  })

  it('路由到 toggleExtensionFeature(name, featureId, enabled) 并 reply config.extensions（含最新 features）', async () => {
    const extensions = [
      {
        name: '@zhushanwen/pi-goal',
        features: [{ id: 'plan', label: 'Plan', enabled: false }],
      },
    ]
    const ext = {
      toggleExtensionFeature: vi.fn(async () => {}),
      scanExtensions: vi.fn(async () => extensions),
    }
    const { handler, cap } = makeHandler(ext)
    await handler.handleExtensionMessage(frame({ name: '@zhushanwen/pi-goal', featureId: 'plan', enabled: false }), WS)

    expect(ext.toggleExtensionFeature).toHaveBeenCalledWith('@zhushanwen/pi-goal', 'plan', false)
    expect(cap.errors).toEqual([])
    expect(cap.replies).toEqual([
      { id: 'm1', type: 'config.extensions', payload: { extensions } },
    ])
  })

  it('未知 feature → 显式错误 reply（unknown_feature，不静默）', async () => {
    const ext = {
      toggleExtensionFeature: vi.fn(async () => {
        throw new ExtensionInstallError('unknown_feature', 'Unknown extension feature: pkg#nope', 'hint')
      }),
      scanExtensions: vi.fn(async () => []),
    }
    const { handler, cap } = makeHandler(ext)
    await handler.handleExtensionMessage(frame({ name: 'pkg', featureId: 'nope', enabled: false }), WS)

    expect(cap.replies).toEqual([])
    expect(cap.errors).toEqual([
      {
        id: 'm1',
        code: 'unknown_feature',
        message: 'Unknown extension feature: pkg#nope',
        details: { hint: 'hint' },
      },
    ])
  })

  it('非领域错误 → toggle_feature_failed 兜底回包', async () => {
    const ext = {
      toggleExtensionFeature: vi.fn(async () => {
        throw new Error('boom')
      }),
      scanExtensions: vi.fn(async () => []),
    }
    const { handler, cap } = makeHandler(ext)
    await handler.handleExtensionMessage(frame({ name: 'pkg', featureId: 'x', enabled: true }), WS)
    expect(cap.errors[0]!.code).toBe('toggle_feature_failed')
    expect(cap.errors[0]!.message).toBe('boom')
  })
})
