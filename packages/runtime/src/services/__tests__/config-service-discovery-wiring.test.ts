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
