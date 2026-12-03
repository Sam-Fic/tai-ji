/**
 * provider 实例读侧判据回归（provider-instances 设计；修剪轮 provider-instances-r2）。
 *
 * 断言面：
 * - command 形态（`!` 前缀）凭据在读侧不算凭据（开关表 R12 是注册面不变量，不只是写侧
 *   入参校验）：resolver 的同步存在性 / 批量清单与 listProviders 的 connected 判定同一结论，
 *   常规解析仍返 { unsupported: 'command' }（不执行 shell、不降级低优先源），回显返回原值。
 * - models override 的读侧「存在即整表覆盖」：设置页 provider 列表的实例模型集 = override
 *   清单，缺省才回落 base 模板快照（与 pi 侧实例桥、默认模型裁定同一判定单点）。
 * - 实例凭据 `$ENV` 引用名（pi 子进程出站 env 的按名放行名单）：取启用实例的 apiKey 与
 *   headers，与凭据 resolver 的模板解析同源。名单到 spawn env 的链路在
 *   infra/pi/__tests__/pi-outbound-env-instance-credentials.test.ts。
 *
 * 实例清单用内存 reader（无 fs）；resolver 构造无 IO。
 */
import { describe, expect, it, vi } from 'vitest'
import type { ProviderId, ProviderInstance } from '@taiji/shared'
import { ProviderCredentialResolver, type ProviderCredentialResolverDeps } from '../auth/provider-credential-resolver.js'
import type { IConfigStore } from '../ports/config.js'
import { listProviders } from '../provider-config-helper.js'
import {
  hasUsableInstanceApiKey,
  instanceCredentialEnvNames,
  isCommandCredentialValue,
  readInstanceModelOverride,
} from '../provider-catalog.js'

const COMMAND_KEY = '!echo ATK_CMD_EXECUTED'

function instance(partial: { id: string; instanceOf: string } & Partial<Omit<ProviderInstance, 'id' | 'instanceOf'>>): ProviderInstance {
  return { ...partial, instanceOf: partial.instanceOf as ProviderId }
}

function makeResolver(instances: ProviderInstance[]): ProviderCredentialResolver {
  const deps: ProviderCredentialResolverDeps = {
    authService: { getCredential: vi.fn(async () => undefined) },
    authStorage: { hasCredentialSync: vi.fn(() => false), listCredentialIds: vi.fn(() => []) },
    configStore: {
      readModels: vi.fn(() => ({ providers: {} })),
      getProviderConfig: vi.fn(() => undefined),
    } as unknown as IConfigStore,
    instances: { listSync: () => instances },
  }
  return new ProviderCredentialResolver(deps)
}

describe('实例凭据形态判据（provider-catalog 单点）', () => {
  it('isCommandCredentialValue：仅字符串的 ! 前缀算 command 形态', () => {
    expect(isCommandCredentialValue(COMMAND_KEY)).toBe(true)
    expect(isCommandCredentialValue('!')).toBe(true)
    expect(isCommandCredentialValue('sk-plain')).toBe(false)
    expect(isCommandCredentialValue('$TEAM_KEY')).toBe(false)
    expect(isCommandCredentialValue('')).toBe(false)
    expect(isCommandCredentialValue(123)).toBe(false)
    expect(isCommandCredentialValue(undefined)).toBe(false)
  })

  it('hasUsableInstanceApiKey：非空字符串且非 command 形态', () => {
    expect(hasUsableInstanceApiKey('sk-plain')).toBe(true)
    expect(hasUsableInstanceApiKey('$TEAM_KEY')).toBe(true)
    expect(hasUsableInstanceApiKey('')).toBe(false)
    expect(hasUsableInstanceApiKey(COMMAND_KEY)).toBe(false)
    expect(hasUsableInstanceApiKey(123)).toBe(false)
    expect(hasUsableInstanceApiKey(undefined)).toBe(false)
  })

  it('readInstanceModelOverride：非空数组生效；缺失 / 空数组 / 非数组 = 缺省', () => {
    const override = [{ id: 'only-model' }]
    expect(readInstanceModelOverride({ models: override })).toBe(override)
    expect(readInstanceModelOverride({ models: [] })).toBeUndefined()
    expect(readInstanceModelOverride({})).toBeUndefined()
    expect(readInstanceModelOverride({ models: 'garbage' as unknown as Array<Record<string, unknown>> })).toBeUndefined()
  })
})

describe('实例凭据引用名（pi 子进程出站 env 的按名放行名单）', () => {
  it('取启用实例的 apiKey 与 headers 值的引用名并去重；停用实例、command 形态凭据、无凭据实例不取', () => {
    const names = instanceCredentialEnvNames([
      instance({ id: 'anthropic', instanceOf: 'anthropic', apiKey: '$ANTHROPIC_API_KEY' }),
      instance({
        id: 'anthropic-2',
        instanceOf: 'anthropic',
        apiKey: 'sk-${ANTHROPIC_API_KEY}',
        headers: { 'X-Team': '$TEAM_ID', 'X-Static': 'v1' },
      }),
      instance({ id: 'anthropic-3', instanceOf: 'anthropic', apiKey: '$DISABLED_KEY', enabled: false }),
      instance({ id: 'anthropic-4', instanceOf: 'anthropic', apiKey: COMMAND_KEY }),
      instance({ id: 'anthropic-5', instanceOf: 'anthropic' }),
    ])
    expect(names).toEqual(new Set(['ANTHROPIC_API_KEY', 'TEAM_ID']))
    expect(instanceCredentialEnvNames([])).toEqual(new Set())
  })

  it('与凭据 resolver 同向：resolver 判已配置所用到的模板变量必在放行名单内', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-from-login-shell')
    try {
      const instances = [instance({ id: 'anthropic-2', instanceOf: 'anthropic', apiKey: '$ANTHROPIC_API_KEY' })]
      const resolver = makeResolver(instances)
      await expect(resolver.resolveProviderCredential('anthropic-2')).resolves.toEqual({
        key: 'sk-ant-from-login-shell',
        source: 'instances',
        kind: 'api_key',
      })
      expect(instanceCredentialEnvNames(instances).has('ANTHROPIC_API_KEY')).toBe(true)
    } finally {
      vi.unstubAllEnvs()
    }
  })
})

describe('凭据 resolver 实例源：command 形态读侧不算凭据', () => {
  it('同步存在性与批量清单不含 command 形态实例；常规解析返 unsupported，回显返回原值', async () => {
    const resolver = makeResolver([
      instance({ id: 'anthropic-2', instanceOf: 'anthropic', apiKey: COMMAND_KEY }),
      instance({ id: 'anthropic-3', instanceOf: 'anthropic', apiKey: 'sk-plain' }),
    ])

    expect(resolver.hasProviderCredential('anthropic-2')).toBe(false)
    expect(resolver.hasProviderCredential('anthropic-3')).toBe(true)
    expect(resolver.listCredentialBackedProviderIds()).toEqual(new Set(['anthropic-3']))

    await expect(resolver.resolveProviderCredential('anthropic-2')).resolves.toEqual({ unsupported: 'command' })
    await expect(resolver.resolveProviderApiKeyRaw('anthropic-2')).resolves.toEqual({ apiKey: COMMAND_KEY, source: 'instances' })
  })

  it('command 形态命中即不降级低优先源（显式配置错误不被 models.json 残留静默接住）', async () => {
    const deps: ProviderCredentialResolverDeps = {
      authService: { getCredential: vi.fn(async () => undefined) },
      authStorage: { hasCredentialSync: vi.fn(() => false), listCredentialIds: vi.fn(() => []) },
      configStore: {
        readModels: vi.fn(() => ({ providers: { 'anthropic-2': { apiKey: 'models-json-key' } } })),
        getProviderConfig: vi.fn(() => ({ apiKey: 'models-json-key' })),
      } as unknown as IConfigStore,
      instances: { listSync: () => [instance({ id: 'anthropic-2', instanceOf: 'anthropic', apiKey: COMMAND_KEY })] },
    }
    const resolver = new ProviderCredentialResolver(deps)
    await expect(resolver.resolveProviderCredential('anthropic-2')).resolves.toEqual({ unsupported: 'command' })
  })
})

describe('listProviders 实例行：凭据判定与模型集的读侧口径', () => {
  const configStore = {
    readModels: () => ({ providers: {} }),
    getEnabledModels: () => [],
    ensureProviderInWhitelist: () => {},
  } as unknown as IConfigStore

  function list(instances: ProviderInstance[]) {
    return listProviders(configStore, undefined, undefined, makeResolver([]), { listSync: () => instances })
  }

  it('显式 models override 存在即整表覆盖：实例模型集 = override 清单（不再是 base 快照的 16 个）', () => {
    const [row] = list([
      instance({ id: 'anthropic-2', instanceOf: 'anthropic', apiKey: 'k', models: [{ id: 'only-model', baseUrl: 'http://127.0.0.1:9/' }] }),
    ])
    expect(row.kind).toBe('instance')
    expect(row.models.map(m => m.id)).toEqual(['only-model'])
    expect(row.models[0].baseUrl).toBe('http://127.0.0.1:9/')
  })

  it('override 缺省 / 空数组：模型集 = base 模板快照', () => {
    const baseCount = list([instance({ id: 'anthropic-2', instanceOf: 'anthropic', apiKey: 'k' })])[0].models.length
    expect(baseCount).toBeGreaterThan(1)
    expect(list([instance({ id: 'anthropic-2', instanceOf: 'anthropic', apiKey: 'k', models: [] })])[0].models.length).toBe(baseCount)
  })

  it('command 形态凭据的实例不显示已配置（与 pi 侧实例桥读侧拒绝不注册同一结论）', () => {
    const [row] = list([instance({ id: 'anthropic-2', instanceOf: 'anthropic', apiKey: COMMAND_KEY })])
    expect(row.apiKeySet).toBe(false)
    expect(row.authMethod).toBeUndefined()
    expect(row.status).toBe('not_configured')
  })
})
