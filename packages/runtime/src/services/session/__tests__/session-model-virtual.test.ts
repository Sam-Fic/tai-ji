/**
 * session-model-virtual.test（provider-aggregation A5/RL5 切换链适配单测）。
 *
 * 断言面（RL5 逐条）：
 * ① set_model 路由条目成功且 get_state 回执为路由引用（虚拟引用原样返回，非 route 后物理模型）；
 * ② 凭据豁免：聚合 provider 无凭据（apiKeySet=false）不误报 PROVIDER_CREDENTIAL_MISSING（AS9）；
 * ③ 不在 taiji 注册表的模型 id → MODEL_NOT_FOUND（注入层未含的 id 正确命中）；
 * ④ 运行中新建路由窗口（注册表命中 + pi 未注册 + 扩展已装载）→ AGGREGATION_ROUTE_NOT_IN_SESSION
 *    可操作提示，不落 ENGINE_MODEL_MISSING 双因文案（D1 ③/D4 时点差）；
 * ⑤ 扩展禁用态 → AGGREGATION_EXTENSION_DISABLED（指引「在扩展管理中启用」，D9 ②）；
 * ⑥ pi 凭据缺失文本（No API key 前缀）→ PROVIDER_CREDENTIAL_MISSING 结构化映射
 *    （切换链凭据缺失映射——设计 U3 检查点 / RL5 断言面 2026-11-07 补登记；AX5 是出站层
 *    半边的公理引用）。
 */
import { describe, expect, it, vi, afterEach } from 'vitest'
import type { IConfigService } from '../../../interfaces.js'
import type { IPiEngine } from '../../ports/pi-engine.js'
import type { IManagedSessionView } from '../types.js'
import type { SessionReplicatedStates } from '../session-state-projection.js'
import {
  AGGREGATION_EXTENSION_DISABLED,
  AGGREGATION_ROUTE_NOT_IN_SESSION,
  ENGINE_MODEL_MISSING,
  MODEL_NOT_FOUND,
  PROVIDER_CREDENTIAL_MISSING,
} from '../../../utils/errors.js'
import { AGGREGATION_PROVIDER_ID, type ProviderInfo } from '@taiji/shared'
import { SessionModelControl, formatCredentialMissingPresentation, isPiCredentialMissingError } from '../session-model-control.js'
import { isModelInRegistry, isWorkflowModelAvailable, providerHasCredential, type WorkflowModelAvailabilitySnapshot } from '../session-model-guards.js'

describe('isWorkflowModelAvailable — workflow Resume 模型可用性（凭据集 + enabled + scopedModels）', () => {
  function providerStub(overrides: Record<string, unknown> = {}): ProviderInfo {
    return {
      id: 'custom-1',
      name: 'Custom 1',
      apiKeySet: false,
      status: 'connected',
      models: [{ id: 'm1' }],
      ...overrides,
    } as unknown as ProviderInfo
  }

  function snapshotOf(providers: ProviderInfo[], extra: Partial<WorkflowModelAvailabilitySnapshot> = {}): WorkflowModelAvailabilitySnapshot {
    return { providers, scopedModels: [], credentialIds: new Set(), ...extra }
  }

  it('custom provider 凭据只在 auth.json（apiKeySet=false 但批量 credentialIds 含 id）→ 判可用；凭据集为空 → 不可用', () => {
    const custom = providerStub({ apiKeySet: false, authMethod: undefined, status: 'connected' })
    const m = { provider: 'custom-1', modelId: 'm1' }
    expect(isWorkflowModelAvailable(m, snapshotOf([custom], { credentialIds: new Set(['custom-1']) }))).toBe(true)
    expect(isWorkflowModelAvailable(m, snapshotOf([custom], { credentialIds: new Set() }))).toBe(false)
  })

  it('provider enabled=false / model enabled=false / 目录中不存在 → 判不可用', () => {
    const cred = new Set(['custom-1'])
    const m = { provider: 'custom-1', modelId: 'm1' }
    expect(isWorkflowModelAvailable(m, snapshotOf([providerStub({ enabled: false })], { credentialIds: cred }))).toBe(false)
    expect(isWorkflowModelAvailable(m, snapshotOf([providerStub({ models: [{ id: 'm1', enabled: false }] })], { credentialIds: cred }))).toBe(false)
    expect(isWorkflowModelAvailable(m, snapshotOf([], { credentialIds: cred }))).toBe(false)
  })

  it('scopedModels 非空时须命中白名单（经 scopedModelKey 剥 :thinkingLevel 后缀归一）；空数组不限制', () => {
    const provider = providerStub({ apiKeySet: true })
    const m = { provider: 'custom-1', modelId: 'm1' }
    expect(isWorkflowModelAvailable(m, snapshotOf([provider], { scopedModels: ['custom-1/m1:high'] }))).toBe(true)
    expect(isWorkflowModelAvailable(m, snapshotOf([provider], { scopedModels: ['other/m9'] }))).toBe(false)
    expect(isWorkflowModelAvailable(m, snapshotOf([provider], { scopedModels: [] }))).toBe(true)
  })

  it('聚合虚拟 provider 豁免凭据（kind=aggregation / AGGREGATION_PROVIDER_ID 且无凭据仍可用），但仍受目录 enabled 约束', () => {
    const routeProvider = providerStub({ id: AGGREGATION_PROVIDER_ID, kind: 'aggregation', apiKeySet: false, status: 'not_configured' })
    expect(isWorkflowModelAvailable({ provider: AGGREGATION_PROVIDER_ID, modelId: 'm1' }, snapshotOf([routeProvider]))).toBe(true)
    expect(isWorkflowModelAvailable(
      { provider: AGGREGATION_PROVIDER_ID, modelId: 'm1' },
      snapshotOf([providerStub({ id: AGGREGATION_PROVIDER_ID, kind: 'aggregation', enabled: false })]),
    )).toBe(false)
  })

  it('F8/BL-4：discoveredFromCatalog=true 的未落盘展示条目不进 workflow 可用性也不进 isModelInRegistry', () => {
    const provider = providerStub({ models: [{ id: 'm1', discoveredFromCatalog: true }] })
    const m = { provider: 'custom-1', modelId: 'm1' }
    expect(isWorkflowModelAvailable(m, snapshotOf([provider], { credentialIds: new Set(['custom-1']) }))).toBe(false)
    const cs = { listProviders: () => [provider] } as unknown as Parameters<typeof isModelInRegistry>[0]
    expect(isModelInRegistry(cs, 'custom-1', 'm1')).toBe(false)
  })
})

/** 可变 session 视图（与 session-model-bundle 同款最小形态）。 */
function makeSession(): IManagedSessionView {
  return { modelId: 'old/provider-old', thinkingLevel: 'medium' } as unknown as IManagedSessionView
}

interface VirtualFixtureOptions { // oe-exempt:20261106:framework:VirtualFixtureOptions 测试 fixture，单实现为设计终态
  /** listProviders 输出（isModelRegistered/hasProviderCredential 两判的数据源）。 */
  providers?: Array<{ id: string; models?: Array<{ id: string }>; apiKeySet?: boolean }>
  /** 扩展装载态（默认已装载）。 */
  routeExtensionLoadable?: boolean
  /** setModel 实现（默认成功）。 */
  setModelImpl?: () => Promise<void>
  /** get_state 读回（默认聚合引用原样返回）。 */
  stateModel?: { provider: string; id: string } | undefined
}

function makeVirtualFixture(opts: VirtualFixtureOptions = {}) {
  const providers = opts.providers ?? [
    { id: AGGREGATION_PROVIDER_ID, models: [{ id: 'route-a' }], apiKeySet: false },
    { id: 'p-phys', models: [{ id: 'm-phys' }], apiKeySet: true },
  ]
  const configService = {
    listProviders: () => providers,
  } as unknown as IConfigService
  const session = makeSession()
  // message-domain 单快照改造：modelId + thinkingLevel 合并 scalars 单快照实例
  const markDirty = { scalars: vi.fn(), usage: vi.fn() }
  const states = {
    scalars: { markDirty: markDirty.scalars },
    usage: { markDirty: markDirty.usage },
  } as unknown as SessionReplicatedStates
  const client = {
    setModel: vi.fn(opts.setModelImpl ?? (async () => undefined)),
    setThinkingLevel: vi.fn(async () => undefined),
    getState: vi.fn(async () => ({ model: opts.stateModel === undefined ? { id: 'route-a', provider: AGGREGATION_PROVIDER_ID } : opts.stateModel })),
    exited: false,
  }
  const control = new SessionModelControl({
    getSession: vi.fn(() => session),
    getReplicatedStates: vi.fn(() => states),
    syncTraceEntries: vi.fn(),
    ensureActive: vi.fn(async () => client as unknown as IPiEngine),
    // 两判走真 guards（凭据豁免与注册表判定是本文件的被测面，不经 mock 绕过）
    isModelRegistered: (provider, modelId) => isModelInRegistry(configService, provider, modelId),
    hasProviderCredential: (provider) => providerHasCredential(configService, provider),
    // provider-instances K1：本文件只测聚合虚拟模型，实例分型恒否
    isProviderInstance: () => false,
    isRouteExtensionLoadable: () => opts.routeExtensionLoadable ?? true,
    refreshModelSnapshot: vi.fn(async () => ({ kind: 'refreshed' as const })),
  })
  return { control, session, markDirty, client }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('session-model-virtual（A5/RL5 切换链适配）', () => {
  it('① set_model 路由条目成功：回执 = 路由引用原样（get_state 读回虚拟引用，非物理模型）', async () => {
    const { control, session, markDirty, client } = makeVirtualFixture()
    const result = await control.switchModel('s1', AGGREGATION_PROVIDER_ID as never, 'route-a')
    expect(client.setModel).toHaveBeenCalledWith(AGGREGATION_PROVIDER_ID, 'route-a')
    expect(result).toBe(`${AGGREGATION_PROVIDER_ID}/route-a`)
    expect(session.modelId).toBe(`${AGGREGATION_PROVIDER_ID}/route-a`)
    expect(markDirty.scalars).toHaveBeenCalledTimes(1)
  })

  it('② 凭据豁免（AS9）：聚合 provider apiKeySet=false 不误报 PROVIDER_CREDENTIAL_MISSING（三分型不落凭据码）', async () => {
    // pi 拒绝（Model not found）+ 注册表命中（B 已注入可见）+ 聚合 provider 无凭据——
    // 若无豁免会在此落 PROVIDER_CREDENTIAL_MISSING；豁免后走路由条目分支。
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const { control } = makeVirtualFixture({
        providers: [{ id: AGGREGATION_PROVIDER_ID, models: [{ id: 'route-a' }, { id: 'route-b' }], apiKeySet: false }],
        setModelImpl: async () => { throw new Error(`Model not found: ${AGGREGATION_PROVIDER_ID}/route-b`) },
      })
      await expect(control.switchModel('s1', AGGREGATION_PROVIDER_ID as never, 'route-b'))
        .rejects.toMatchObject({ code: AGGREGATION_ROUTE_NOT_IN_SESSION })
      // guards 直测：聚合 provider 恒判齐备（configService 为 null 的 fail-open 形态同样豁免）
      expect(providerHasCredential(null, AGGREGATION_PROVIDER_ID)).toBe(true)
    } finally {
      errors.mockRestore()
    }
  })

  it('③ 注入层未含的 id → MODEL_NOT_FOUND 正确命中（聚合 provider 下的未注册路由 id）', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      // 聚合条目只注入 route-a；route-zz 不在 listProviders 输出（未注册/停用路由）
      const { control } = makeVirtualFixture({
        providers: [{ id: AGGREGATION_PROVIDER_ID, models: [{ id: 'route-a' }], apiKeySet: false }],
        setModelImpl: async () => { throw new Error(`Model not found: ${AGGREGATION_PROVIDER_ID}/route-zz`) },
      })
      await expect(control.switchModel('s1', AGGREGATION_PROVIDER_ID as never, 'route-zz'))
        .rejects.toMatchObject({ code: MODEL_NOT_FOUND })
    } finally {
      errors.mockRestore()
    }
  })

  it('④ 运行中新建路由窗口：注册表命中 + 扩展已装载 → AGGREGATION_ROUTE_NOT_IN_SESSION（不落双因文案）', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const { control } = makeVirtualFixture({
        // 注册表同时含 A（已注册）与 B（运行中新建——磁盘派生即时可见）
        providers: [
          { id: AGGREGATION_PROVIDER_ID, models: [{ id: 'route-a' }, { id: 'route-b' }], apiKeySet: false },
        ],
        setModelImpl: async () => { throw new Error(`Model not found: ${AGGREGATION_PROVIDER_ID}/route-b`) },
        routeExtensionLoadable: true,
      })
      const err = await control.switchModel('s1', AGGREGATION_PROVIDER_ID as never, 'route-b').then(
        () => { throw new Error('should reject') },
        (e: unknown) => e as Error & { code: string },
      )
      expect(err.code).toBe(AGGREGATION_ROUTE_NOT_IN_SESSION)
      expect(err.code).not.toBe(ENGINE_MODEL_MISSING)
      expect(err.message).toContain('aggregation/route-b')
    } finally {
      errors.mockRestore()
    }
  })

  it('⑤ 扩展禁用态：→ AGGREGATION_EXTENSION_DISABLED（不落「新建会话」语义的同分支）', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const { control } = makeVirtualFixture({
        setModelImpl: async () => { throw new Error(`Model not found: ${AGGREGATION_PROVIDER_ID}/route-a`) },
        routeExtensionLoadable: false,
      })
      await expect(control.switchModel('s1', AGGREGATION_PROVIDER_ID as never, 'route-a'))
        .rejects.toMatchObject({ code: AGGREGATION_EXTENSION_DISABLED })
    } finally {
      errors.mockRestore()
    }
  })

  it('⑥ pi 凭据缺失文本（No API key）→ PROVIDER_CREDENTIAL_MISSING 结构化映射（含端点名）', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const { control } = makeVirtualFixture({
        setModelImpl: async () => { throw new Error('No API key for p-phys/m-phys') },
      })
      const err = await control.switchModel('s1', 'p-phys' as never, 'm-phys').then(
        () => { throw new Error('should reject') },
        (e: unknown) => e as Error & { code: string },
      )
      expect(err.code).toBe(PROVIDER_CREDENTIAL_MISSING)
      expect(err.message).toContain('p-phys/m-phys')
      expect(isPiCredentialMissingError(new Error('No API key for provider: p-phys'))).toBe(true)
      expect(isPiCredentialMissingError(new Error('Model not found: p/m'))).toBe(false)
    } finally {
      errors.mockRestore()
    }
  })
})

describe('formatCredentialMissingPresentation（AX5 出站映射，凭据缺失形态）', () => {
  it('三变体端点名提取 + 恢复指引', () => {
    expect(formatCredentialMissingPresentation('No API key for zhipu/glm-5.3-flash'))
      .toContain('zhipu/glm-5.3-flash')
    expect(formatCredentialMissingPresentation('No API key for provider: opencode-go'))
      .toContain('opencode-go')
    expect(formatCredentialMissingPresentation('No API key provided for provider "zai"'))
      .toContain('zai')
    for (const mapped of [
      formatCredentialMissingPresentation('No API key for zhipu/glm-5.3-flash')!,
      formatCredentialMissingPresentation('No API key for provider: opencode-go')!,
    ]) {
      expect(mapped).toContain('设置页')
      expect(mapped).toContain('API Key')
    }
  })

  it('非凭据缺失文本返回 undefined（原样透传，不为厂商失败形态建永不触发的分支）', () => {
    expect(formatCredentialMissingPresentation('API 返回 429: rate limited')).toBeUndefined()
    expect(formatCredentialMissingPresentation('fetch failed')).toBeUndefined()
    expect(formatCredentialMissingPresentation('')).toBeUndefined()
  })

  it('第二形态（虚拟模型路由 resolveModel 凭据拦截）命中：端点复合串提取 + 同构指引', () => {
    // pi model-runtime.js:749 真机逐字形态（agg-error-presentation 剧本捕获）
    const raw = 'Virtual model aggregation/agg-err-route routed to mockllm/ep-cred-a, which has no credentials.'
    const mapped = formatCredentialMissingPresentation(raw)
    expect(mapped).toContain('mockllm/ep-cred-a')
    expect(mapped).toContain('设置页')
    expect(mapped).toContain('API Key')
    // 与形态一同构：同一公共尾段（失败原因 + 恢复指引）
    expect(mapped).toBe(formatCredentialMissingPresentation('No API key for mockllm/ep-cred-a'))
  })

  it('第二形态不命中透传：无 which has no credentials 尾锚的 routed to 文本不误映射', () => {
    expect(formatCredentialMissingPresentation('request routed to upstream provider')).toBeUndefined()
  })
})
