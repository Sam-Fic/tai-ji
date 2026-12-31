/**
 * MF-9 协议宪法（runtime 侧）：pi-to-runtime 入站闭集 ↔ MethodRouter 生产注册集
 * 双向对拍 + 方向维度注册拦截 + feature 策略强制校验。
 *
 * 背景（阶段 8 检查 MF-9）：词表混装两方向、feature 策略不检查、15 个未注册方法
 * 照样全绿——「在表里 ≠ 有实现」必须由机器对拍拦截，不靠评审肉眼对表。
 */
import { describe, expect, it, vi } from 'vitest'
import {
  HOST_BRIDGE_METHOD_POLICIES,
  PI_TO_RUNTIME_METHODS,
  type BridgeCallContext,
} from '@zhushanwen/extension-protocol/host-bridge'
import { MethodRouter } from '../method-router'
import { registerSubagentRawStdoutBridgeMethod } from '../wiring'
import {
  registerTransportHostBridgeMethods,
  type HostBridgeMethodRegistration,
} from '../../../transport/host-bridge-methods'
import type { ArtifactFeatureMessageHandler } from '../../../transport/artifact-feature-message-handler'
import type { CanvasMessageHandler } from '../../../transport/canvas-message-handler'
import type { SessionManagerHandler } from '../../../transport/session-manager-handler'
import type { HostDialogQueue } from '../../../services/host-dialog-queue'

function ctx(overrides: Partial<BridgeCallContext> = {}): BridgeCallContext {
  return {
    principal: { kind: 'main', processInstanceId: 'p1', runtimeEpoch: 'e' },
    processInstanceId: 'p1',
    ownerSessionId: 's1',
    callerSessionId: 's1',
    actor: { kind: 'main' },
    signal: new AbortController().signal,
    features: ['artifact', 'canvas', 'session-manager', 'workflow-control', 'ui-dialog', 'commands', 'child-bootstrap'],
    ...overrides,
  }
}

/** 生产注册点清单：transport 全量 deps 注册 + wiring 手工注册的 host.issue_child_bootstrap。 */
function productionRegistry(): MethodRouter {
  const router = new MethodRouter()
  const registrar = (method: string, registration: HostBridgeMethodRegistration) =>
    router.register(method, registration)
  registerTransportHostBridgeMethods(registrar, {
    artifactFeatureHandler: { invokeAction: async () => ({}) } as unknown as ArtifactFeatureMessageHandler,
    canvasHandler: { invokeCanvasCall: async () => ({}) } as unknown as CanvasMessageHandler,
    sessionManagerHandler: { invokeAction: async () => ({}) } as unknown as SessionManagerHandler,
    registerBridgeDialog: () => {},
    dialogQueue: { enqueue: async () => ({}) } as unknown as HostDialogQueue,
    cancelBridgeDialog: () => {},
  })
  // wiring.ts 同款主体签发注册（pi 调 runtime，runtime 唯一消费方）
  router.register('host.issue_child_bootstrap', {
    policy: { allow: 'any', feature: 'child-bootstrap' },
    handle: () => ({}),
  })
  registerSubagentRawStdoutBridgeMethod(router, () => {})
  return router
}

describe('MF9 method contract (runtime side)', () => {
  it('pi-to-runtime closed set is exactly the production registration set', () => {
    const router = productionRegistry()
    // 双向等式：闭集 ⊆ 注册集 且 注册集 ⊆ 闭集（幽灵注册与缺失实现同样红）
    expect(router.registeredMethods().sort()).toEqual([...PI_TO_RUNTIME_METHODS].sort())
  })

  it('subagent.raw_stdout 注册策略与 HOST_BRIDGE_METHOD_POLICIES 声明一致', () => {
    const router = productionRegistry()
    expect(router.policyOf('subagent.raw_stdout')).toMatchObject(HOST_BRIDGE_METHOD_POLICIES['subagent.raw_stdout'])
  })

  it('refuses to register runtime-to-pi methods (their consumers live on the pi side)', () => {
    const router = new MethodRouter()
    const runtimeToPi = Object.entries(HOST_BRIDGE_METHOD_POLICIES)
      .filter(([, policy]) => policy.direction === 'runtime-to-pi')
      .map(([method]) => method)
    expect(runtimeToPi.length).toBeGreaterThan(0)
    for (const method of runtimeToPi) {
      expect(() => router.register(method, { handle: () => ({}) }), method).toThrow(/runtime-to-pi/)
    }
  })

  it('dispatch rejects methods whose policy feature is not negotiated on the connection', async () => {
    const router = new MethodRouter()
    const handler = vi.fn(async () => ({}))
    router.register('artifact.register', { handle: handler })
    const denied = await router.dispatch('artifact.register', {}, ctx({ features: [] }))
    expect(denied.ok).toBe(false)
    if (!denied.ok) expect(denied.error.code).toBe('method_unavailable')
    expect(handler).not.toHaveBeenCalled()
    const allowed = await router.dispatch('artifact.register', {}, ctx({ features: ['artifact'] }))
    expect(allowed.ok).toBe(true)
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it('every closed-set method resolves a policy with a direction (default falls back to pi-to-runtime)', () => {
    for (const method of PI_TO_RUNTIME_METHODS) {
      const router = new MethodRouter()
      router.register(method, { handle: () => ({}) })
      expect(router.policyOf(method)?.direction, method).toBe('pi-to-runtime')
    }
  })
})
