/**
 * ConfigService.refreshRemoteProviders 官网直拉与模板发现接线默认档 mock 测试。
 * 覆盖：resolveCredential / resolveBaseUrl 绑定 resolver 唯一通道、changed 纳入 updatedProviders、
 * 两条 best-effort catch 分支（discovery 失败 / 模板刷新失败）不吞 base 结果也不抛错。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { IConfigStore } from '../ports/config.js'
import type { IProviderCredentialResolver } from '../ports/provider-credential-resolver.js'
import type { CatalogDiscoverySyncDeps } from '../provider-catalog-discovery.js'

const mocks = vi.hoisted(() => ({
  syncCatalogDiscovery: vi.fn(),
  refreshDiscoveryTemplateCache: vi.fn(),
}))

vi.mock('../provider-catalog-discovery.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../provider-catalog-discovery.js')>()
  return {
    ...actual,
    syncCatalogDiscovery: mocks.syncCatalogDiscovery,
    refreshDiscoveryTemplateCache: mocks.refreshDiscoveryTemplateCache,
  }
})

import { ConfigService } from '../config-service.js'

function makeResolver() {
  return {
    resolveProviderCredential: vi.fn(async () => ({ key: 'sk-resolver-key', source: 'auth.json' as const, kind: 'api_key' as const })),
    resolveProviderBaseUrl: vi.fn(() => 'https://api.deepseek.com'),
  }
}

function makeService(resolver: IProviderCredentialResolver): ConfigService {
  const configStore = {
    readModels: () => ({ providers: {} }),
    getProviderConfig: () => undefined,
  } as unknown as IConfigStore
  // 构造参数位序：projectRoot, configStore, authStorage, providerExtrasStore, llmRetrySettings, providerCredentialResolver
  return new ConfigService('/tmp/project', configStore, undefined, undefined, undefined, resolver)
}

beforeEach(() => {
  mocks.syncCatalogDiscovery.mockReset()
  mocks.refreshDiscoveryTemplateCache.mockReset()
  // 远程配置域拉取走 fetch 失败 fail-safe 链（不触外网）
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline-test'))
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('ConfigService.refreshRemoteProviders 直拉/模板接线（MF-4/MF-5）', () => {
  it('resolveCredential / resolveBaseUrl 绑定 this.resolver()，模板缓存 changed:true 追加 opendesign', async () => {
    const resolver = makeResolver()
    mocks.syncCatalogDiscovery.mockImplementation(async (deps: CatalogDiscoverySyncDeps) => {
      const cred = await deps.resolveCredential('deepseek')
      const baseUrl = deps.resolveBaseUrl('deepseek')
      if (!cred || !('key' in cred) || cred.key !== 'sk-resolver-key' || baseUrl !== 'https://api.deepseek.com') {
        throw new Error('resolver binding broken')
      }
      return { updatedProviders: ['deepseek'] }
    })
    mocks.refreshDiscoveryTemplateCache.mockResolvedValue({ changed: true, cache: undefined })

    const r = await makeService(resolver as unknown as IProviderCredentialResolver).refreshRemoteProviders()

    expect(resolver.resolveProviderCredential).toHaveBeenCalledWith('deepseek')
    expect(resolver.resolveProviderBaseUrl).toHaveBeenCalledWith('deepseek')
    expect(r.updatedProviders).toContain('deepseek')
    expect(r.updatedProviders).toContain('opendesign')
  })

  it('syncCatalogDiscovery reject → catch warn 后返回空发现列表，整体不抛错', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    mocks.syncCatalogDiscovery.mockRejectedValue(new Error('disc boom'))
    mocks.refreshDiscoveryTemplateCache.mockResolvedValue({ changed: false, cache: undefined })

    const r = await makeService(makeResolver() as unknown as IProviderCredentialResolver).refreshRemoteProviders()

    expect(r.updatedProviders).toEqual([])
    expect(warn.mock.calls.some(args => String(args[0]).includes('catalog discovery sync failed'))).toBe(true)
  })

  it('refreshDiscoveryTemplateCache reject → catch warn，保留其他域 updatedProviders 且不附 opendesign', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    mocks.syncCatalogDiscovery.mockResolvedValue({ updatedProviders: ['deepseek'] })
    mocks.refreshDiscoveryTemplateCache.mockRejectedValue(new Error('tpl boom'))

    const r = await makeService(makeResolver() as unknown as IProviderCredentialResolver).refreshRemoteProviders()

    expect(r.updatedProviders).toEqual(['deepseek'])
    expect(warn.mock.calls.some(args => String(args[0]).includes('discovery template cache refresh failed'))).toBe(true)
  })
})

type RefreshListRow = ReturnType<ConfigService['listProviders']>[number]

function makeInstanceRefreshService(opts: { cred?: unknown; updateOk?: boolean; listRows?: RefreshListRow[] }) {
  const resolver = {
    resolveProviderCredential: vi.fn(async () => opts.cred !== undefined ? opts.cred : ({ key: 'sk-inst-key', source: 'auth.json', kind: 'api_key' })),
    resolveProviderBaseUrl: vi.fn(() => 'https://api.deepseek.com/v1'),
  }
  const update = vi.fn(async () => opts.updateOk !== false)
  const instStore = {
    getSync: (id: string) => ({ id, instanceOf: 'deepseek', apiKey: 'sk-inst-key', discoveredModels: [] }),
    update,
    isCorruptedSync: () => false,
  }
  const configStore = {
    readModels: () => ({ providers: {} }),
    getProviderConfig: () => ({ api: 'openai-completions', models: [] }),
  } as unknown as IConfigStore
  const svc = new ConfigService(
    '/tmp/project',
    configStore,
    undefined,
    undefined,
    undefined,
    resolver as unknown as IProviderCredentialResolver,
    undefined,
    undefined,
    instStore as unknown as ConstructorParameters<typeof ConfigService>[8],
  )
  const row = { id: 'deepseek-2', models: [{ id: 'deepseek-v4-pro' }, { id: 'ds-new-1' }], modelCatalogRefreshedAt: 999 }
  vi.spyOn(svc, 'listProviders').mockReturnValue(opts.listRows ?? [row as unknown as RefreshListRow])
  return { svc, update }
}

describe('ConfigService.refreshProviderModels 手动刷新结果映射', () => {
  it('实例增量写入成功 → success=true、透传 addedIds 与当前列表 modelCount/lastRefreshAt', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
      JSON.stringify({ data: [{ id: 'ds-new-1' }, { id: 'deepseek-v4-pro' }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ))
    const { svc, update } = makeInstanceRefreshService({})
    const r = await svc.refreshProviderModels('deepseek-2')
    expect(r.success).toBe(true)
    expect(r.providerId).toBe('deepseek-2')
    expect(r.modelCount).toBe(2)
    expect(r.addedIds).toContain('ds-new-1')
    expect(r.addedCount).toBe(r.addedIds.length)
    expect(r.lastRefreshAt).toBe(999)
    expect(update).toHaveBeenCalledWith('deepseek-2', expect.objectContaining({ discoveredModels: expect.any(Array) }))
  })

  it('实例配置写入失败 → success=false、addedIds 清空且保留当前 modelCount 与错误原因', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
      JSON.stringify({ data: [{ id: 'ds-new-1' }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ))
    const { svc } = makeInstanceRefreshService({ updateOk: false })
    const r = await svc.refreshProviderModels('deepseek-2')
    expect(r.success).toBe(false)
    expect(r.addedCount).toBe(0)
    expect(r.addedIds).toEqual([])
    expect(r.modelCount).toBe(2)
    expect(r.error).toContain('实例配置已不存在或写入失败')
    expect(r.lastRefreshAt).toBe(999)
  })

  it('凭据缺失且 provider 不在列表 → success=false、modelCount=0 且省略 lastRefreshAt', async () => {
    const { svc } = makeInstanceRefreshService({ cred: null, listRows: [] })
    const r = await svc.refreshProviderModels('missing-prov')
    expect(r.success).toBe(false)
    expect(r.modelCount).toBe(0)
    expect(r.error).toContain('未配置可用的凭据')
    expect('lastRefreshAt' in r).toBe(false)
  })
})
