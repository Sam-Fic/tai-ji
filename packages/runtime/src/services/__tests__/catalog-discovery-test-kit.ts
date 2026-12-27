/**
 * provider-catalog-discovery 默认档 mock 测试共享内存测试台（无 fs / 无时钟等待 / 无全局桩）。
 * 写模型走真 `setProvider`（内存 IConfigStore 适配），保证 base spread / 显式布尔字段透传与生产一致。
 */
import type { IConfigStore, ConfigModelDefinition } from '../ports/config.js'
import type { SetProviderInput } from '../provider-config-ports.js'
import { setProvider as realSetProvider } from '../provider-config-helper.js'
import type { ResolvedProviderCredential } from '../ports/provider-credential-resolver.js'
import {
  type CatalogDiscoverySyncDeps,
  type DiscoveryFileIo,
} from '../provider-catalog-discovery.js'
import type { JsonFileRead } from '../../utils/json-store.js'

export const MEMORY_DATA_DIR = 'virtual-catalog-discovery-data'
export const STATE_FILENAME = 'provider-catalog-discovery-state.json'
export const CACHE_FILENAME = 'provider-catalog-discovery.json'

export type MemoryFs = {
  io: DiscoveryFileIo
  files: Map<string, string>
  failWriteSuffixes: string[]
}

export function makeMemoryFs(initial: Record<string, string> = {}): MemoryFs {
  const files = new Map<string, string>(Object.entries(initial))
  const failWriteSuffixes: string[] = []
  const io: DiscoveryFileIo = {
    readJson: (p): JsonFileRead => {
      const raw = files.get(p)
      if (raw === undefined) return { kind: 'missing' }
      try {
        return { kind: 'ok', value: JSON.parse(raw) }
      } catch (e) {
        return { kind: 'corrupt', cause: e }
      }
    },
    writeJsonAtomic: async (p, content) => {
      if (failWriteSuffixes.some(s => p.endsWith(s))) throw new Error('simulated ENOSPC')
      files.set(p, content)
    },
    ensureDir: () => {},
  }
  return { io, files, failWriteSuffixes }
}

export type MemoryModelsStore = {
  configStore: IConfigStore
  entries: Map<string, Record<string, unknown>>
  upsertCount: () => number
}

export function makeModelsStore(initial: Record<string, ConfigModelDefinition[]>): MemoryModelsStore {
  const entries = new Map<string, Record<string, unknown>>()
  for (const [id, models] of Object.entries(initial)) {
    entries.set(id, { models: models.map(m => ({ ...m })) })
  }
  let upserts = 0
  const configStore = {
    getProviderConfig: (id: string) => entries.get(id),
    readModels: () => ({
      providers: Object.fromEntries(
        [...entries.entries()].map(([id, cfg]) => [id, { ...cfg, models: (cfg.models ?? []) as ConfigModelDefinition[] }]),
      ),
    }),
    upsertProvider: (id: string, cfg: Record<string, unknown>) => {
      upserts += 1
      entries.set(id, { ...cfg })
      return {}
    },
    getDefaultModel: () => null,
    setDefaultModel: () => {},
    applyTypeTranslation: (t: string) => t,
    ensureProviderInWhitelist: () => {},
    getEnabledModels: () => [],
  } as unknown as IConfigStore
  return { configStore, entries, upsertCount: () => upserts }
}

export function makeSetProvider(store: MemoryModelsStore) {
  return (providerId: string, data: SetProviderInput) =>
    realSetProvider(store.configStore, undefined, undefined, undefined, providerId, data)
}

export function readModelsOf(store: MemoryModelsStore, providerId: string): ConfigModelDefinition[] {
  return (store.entries.get(providerId)?.models ?? []) as ConfigModelDefinition[]
}

export function apiKeyCred(key = 'sk-test-key'): ResolvedProviderCredential {
  return { key, source: 'auth.json', kind: 'api_key' }
}

export const TEST_BASE_URLS: Record<string, string> = {
  deepseek: 'https://api.deepseek.com',
  zai: 'https://api.z.ai/api/coding/paas/v4',
  'kimi-coding': 'https://api.kimi.com/coding/v1',
  minimax: 'https://api.minimaxi.com/anthropic',
  opendesign: 'https://amr-link.open-design.ai/v1',
}

export function makeSyncDeps(opts: {
  store: MemoryModelsStore
  mfs: MemoryFs
  fetchCatalog: CatalogDiscoverySyncDeps['fetchCatalog']
  now?: () => number
  resolveCredential?: CatalogDiscoverySyncDeps['resolveCredential']
  resolveBaseUrl?: (id: string) => string | undefined
}): CatalogDiscoverySyncDeps {
  return {
    configStore: opts.store.configStore,
    setProvider: makeSetProvider(opts.store),
    resolveCredential: opts.resolveCredential ?? (async () => apiKeyCred()),
    resolveBaseUrl: opts.resolveBaseUrl ?? (id => TEST_BASE_URLS[id]),
    fetchCatalog: opts.fetchCatalog,
    now: opts.now ?? (() => 1_000_000_000),
    fs: opts.mfs.io,
    dataDir: MEMORY_DATA_DIR,
  }
}

/** 响应路由表 fetch mock（key = url；Error 值表示 reject，{ status, body } 表示非 2xx/指定体）。 */
export function makeFetchRouter(routes: Record<string, unknown>, defaultBody?: unknown) {
  const calls: Array<{ url: string; headers: Record<string, string> }> = []
  const fetchCatalog = async (url: string, headers: Record<string, string>): Promise<unknown> => {
    calls.push({ url, headers })
    const body = url in routes ? routes[url] : defaultBody
    if (body === undefined) throw new Error(`unexpected fetch url: ${url}`)
    if (body instanceof Error) throw body
    if (body && typeof body === 'object' && '__httpStatus' in body) {
      const e = new Error(`HTTP ${(body as { __httpStatus: number }).__httpStatus}`)
      throw e
    }
    return body
  }
  return { fetchCatalog, calls }
}
