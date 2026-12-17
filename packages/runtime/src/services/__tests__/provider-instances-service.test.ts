import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getDataDir } from '@taiji/shared/paths'
import { getRemoteConfigCachePath } from '@taiji/shared/provider-store-paths'
import type { ProviderConfigView } from '../../infra/pi/pi-provider-store.js'
import type { IConfigStore } from '../ports/config.js'
import type { IProviderCredentialResolver } from '../ports/provider-credential-resolver.js'
import { AuthStorage } from '../auth/auth-storage.js'
import { ConfigService } from '../config-service.js'
import { ProviderInstancesStore, guardCredentialWriter } from '../provider-instances-store.js'
import type { TaijiProviderStore, ProviderExtras } from '../provider-extras-store.js'
import { listProviders } from '../provider-config-helper.js'
import { getMergedCatalogModels, resolveInstanceModels } from '../provider-catalog.js'
import {
  instanceToProviderConfigView,
  mapPiProvidersToZcodeRules,
  syncZcodeProviders,
  type InstanceBaseView,
  type MappingModelSource,
  type ZcodeProviderSyncDeps,
} from '../zcode-provider-sync.js'
import { defaultTaijiExtraModels } from '../zcode-provider-sync-wiring.js'
import {
  createProviderInstance,
  deleteProviderInstance,
  describeInstancePayloadProblem,
  INSTANCE_FIELD_LIMITS,
  resolveNextInstanceId,
  setProviderInstanceEnabled,
  updateProviderInstance,
  validateInstanceApiKey,
  type ProviderInstancesServiceDeps,
} from '../provider-instances-service.js'
import { ProviderCredentialResolver } from '../auth/provider-credential-resolver.js'
import type { ProviderCredentialResolverDeps } from '../auth/provider-credential-resolver.js'
import { AGGREGATION_PROVIDER_ID, type AggregationRoute, type ProviderId, type ProviderInstance } from '@taiji/shared'

// 三档判据：同步逻辑 + 确定性完成信号（await store promise）——单测层常态。
// 临时目录 mkdtempSync 自建自删（fs-guard 白名单），禁触碰真实数据目录。
// 快照 id 锚：anthropic = 编译期快照 api_key 成员（16 模型，name 'Anthropic'）；
// openai-codex = 快照唯一 oauth-only 成员（B4 拒绝面锚点）。

let dir: string
let instancesPath: string
let authPath: string
let store: ProviderInstancesStore
let authStorage: AuthStorage

/** 测试实例 fixture 构造单点（branded ProviderId 断言收口在一家）。 */
function inst(id: string, instanceOf: string, extra: Partial<ProviderInstance> = {}): ProviderInstance {
  return { id, instanceOf: instanceOf as ProviderId, ...extra }
}

function makeConfigStoreStub(overrides: Partial<Record<string, unknown>> = {}): IConfigStore {
  return {
    readModels: vi.fn(() => ({ providers: {} })),
    getEnabledModels: vi.fn(() => []),
    ensureProviderInWhitelist: vi.fn(),
    cleanEnabledModelsResidue: vi.fn(),
    getDefaultModel: vi.fn(() => null),
    setDefaultModel: vi.fn(),
    removeProvider: vi.fn(() => ({ removed: false })),
    getAggregationRoutesWithDiagnosticsSync: vi.fn(() => ({ routes: [], scopedModels: [], orphanRefs: [], memberIssues: [], corrupted: false })),
    ...overrides,
  } as unknown as IConfigStore
}

function makeExtrasStoreStub(entries: Record<string, ProviderExtras> = {}, scopedModels: string[] = []) {
  return {
    readAllSync: vi.fn(() => entries),
    getExtrasSync: vi.fn((id: string) => entries[id]),
    delete: vi.fn(async () => {}),
    cleanScopedModelsResidue: vi.fn(async () => {}),
    getAggregationRoutesWithDiagnosticsSync: vi.fn(() => ({ routes: [], quarantine: undefined })),
  } as unknown as TaijiProviderStore
}

function makeResolverStub(ids: string[] = []): IProviderCredentialResolver {
  return {
    hasProviderCredential: vi.fn((id: string) => ids.includes(id)),
    listCredentialBackedProviderIds: vi.fn(() => new Set(ids)),
    resolveProviderCredential: vi.fn(async () => undefined),
    resolveProviderApiKeyRaw: vi.fn(async () => undefined),
    resolveProviderBaseUrl: vi.fn(() => undefined),
  }
}

function makeDeps(overrides: Partial<ProviderInstancesServiceDeps> = {}): ProviderInstancesServiceDeps {
  return {
    store,
    configStore: makeConfigStoreStub(),
    authStorage: authStorage as unknown as ProviderInstancesServiceDeps['authStorage'],
    extrasStore: makeExtrasStoreStub(),
    credentialResolver: makeResolverStub(),
    quotaStateCleaner: vi.fn(async () => {}),
    ...overrides,
  }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pinst-service-'))
  instancesPath = join(dir, 'provider-instances.json')
  authPath = join(dir, 'auth.json')
  store = new ProviderInstancesStore(instancesPath)
  authStorage = new AuthStorage(authPath)
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

describe('validateInstanceApiKey（R12 凭据形态二元判定）', () => {
  it('明文与 $ENV 模板合法；! 前缀 / $$ / $! 转义对拒绝', () => {
    expect(validateInstanceApiKey('sk-plain')).toBeUndefined()
    expect(validateInstanceApiKey('$MY_KEY')).toBeUndefined()
    expect(validateInstanceApiKey('${MY_KEY}')).toBeUndefined()
    expect(validateInstanceApiKey('!cat key.txt')).toMatch(/! 前缀/)
    expect(validateInstanceApiKey('a$$b')).toMatch(/转义对/)
    expect(validateInstanceApiKey('$!x')).toMatch(/转义对/)
  })

  it('空串 / 纯空白串不是凭据：create 拒绝且零落盘（不再落成「已连接」的空白 key）；不配凭据 = 省略 apiKey；update 的空白串仍是清除手势', async () => {
    for (const apiKey of ['', ' ', '   ']) {
      expect(validateInstanceApiKey(apiKey)).toMatch(/空串或纯空白/)
      expect(await createProviderInstance(makeDeps(), { instanceOf: 'anthropic' as ProviderId, apiKey })).toMatchObject({
        ok: false,
        code: 'instance_api_key_invalid',
        reason: expect.stringContaining('空串或纯空白'),
      })
    }
    expect(existsSync(instancesPath)).toBe(false)

    // 对照：不带凭据的实例合法（C1-3），落盘条目没有 apiKey 字段
    expect(await createProviderInstance(makeDeps(), { instanceOf: 'anthropic' as ProviderId })).toEqual({ ok: true, id: 'anthropic' })
    expect(store.getSync('anthropic')).toEqual({ id: 'anthropic', instanceOf: 'anthropic' })

    // update：空白串 = 清除（api.md「删键，不落空串」），不按凭据形态拒绝
    await store.add(inst('anthropic-2', 'anthropic', { apiKey: 'sk-old' }))
    expect(await updateProviderInstance(makeDeps(), 'anthropic-2', { apiKey: ' ' })).toEqual({ ok: true, id: 'anthropic-2' })
    expect(store.getSync('anthropic-2')).toEqual({ id: 'anthropic-2', instanceOf: 'anthropic' })
  })
})

describe('resolveNextInstanceId（D-3 id 生成）', () => {
  it('未占用沿用 base id；占用则 base-2 起；序号连续递增取下一可用值', () => {
    expect(resolveNextInstanceId('anthropic', new Set())).toBe('anthropic')
    expect(resolveNextInstanceId('anthropic', new Set(['anthropic']))).toBe('anthropic-2')
    expect(resolveNextInstanceId('anthropic', new Set(['anthropic', 'anthropic-2']))).toBe('anthropic-3')
    expect(resolveNextInstanceId('anthropic', new Set(['anthropic', 'anthropic-2', 'anthropic-4']))).toBe('anthropic-3')
  })
})

/** 静音并采集 console.warn（损坏告警的断言面 / 保持测试输出干净），fn 的返回值原样透出。 */
function captureWarn<T>(fn: () => T): { result: T; lines: string[] } {
  const lines: string[] = []
  const warn = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
    lines.push(args.map(String).join(' '))
  })
  try {
    return { result: fn(), lines }
  } finally {
    warn.mockRestore()
  }
}

describe('createProviderInstance 入参校验（协议类型在运行时不可见：白名单 / 判型 / 上界 / 控制字符）', () => {
  const disk = () => (existsSync(instancesPath) ? readFileSync(instancesPath, 'utf8') : '(absent)')

  it('类型错（apiKey:null、apiKey:number、name:object）→ 结构化拒绝，零落盘', async () => {
    const badInputs: unknown[] = [
      { instanceOf: 'anthropic', apiKey: null },
      { instanceOf: 'anthropic', apiKey: 42 },
      { instanceOf: 'anthropic', apiKey: 'k', name: { a: 1 } },
      null,
      ['anthropic'],
    ]
    for (const input of badInputs) {
      const result = await createProviderInstance(makeDeps(), input as never)
      // 拒绝原因可读（handler 经 sendError 透传的同一文案），不是裸 TypeError
      expect(result).toMatchObject({ ok: false, code: 'instance_field_invalid', reason: expect.stringMatching(/必须|入参必须是对象/) })
    }
    expect(disk()).toBe('(absent)')
    expect(store.listSync()).toEqual([])
  })

  it('协议外键（id / models / enabled / baseUrl / headers / authHeader / 自定义键）→ 拒绝不静默丢弃；拒绝原因里回显的键名经转义且限长', async () => {
    const longKeyWithNewline = `x`.repeat(200) + '\nFORGED'
    const badInputs: unknown[] = [
      { instanceOf: 'anthropic', id: 'aggregation' },
      { instanceOf: 'anthropic', models: [{ id: 'evil' }] },
      { instanceOf: 'anthropic', enabled: false },
      // baseUrl / headers / authHeader 曾是载荷字段，2026-12-04 设计修订移除（端点与请求头
      // 属 provider 定义层）——create 携带即拒绝，零落盘
      { instanceOf: 'anthropic', baseUrl: 'https://gw.example/v1' },
      { instanceOf: 'anthropic', baseUrl: null },
      { instanceOf: 'anthropic', baseUrl: 123 },
      { instanceOf: 'anthropic', apiKey: 'k', headers: { 'x-a': 'b' } },
      { instanceOf: 'anthropic', apiKey: 'k', authHeader: true },
      { instanceOf: 'anthropic', foo: 'bar' },
      { instanceOf: 'anthropic', [longKeyWithNewline]: 'bar' },
    ]
    for (const input of badInputs) {
      const result = await createProviderInstance(makeDeps(), input as never)
      expect(result).toMatchObject({ ok: false, code: 'instance_field_invalid', reason: expect.stringContaining('不支持的入参字段') })
      // 键名是调用方内容：换行被 JSON 转义、回显限长，拒绝原因进日志/回执不带原始控制字符
      const reason = result.ok ? '' : result.reason
      expect(reason).not.toContain('\nFORGED')
      expect(reason.length).toBeLessThan(300)
    }
    expect(disk()).toBe('(absent)')
    expect(describeInstancePayloadProblem(null, ['name'])).toBe('入参必须是对象')
    expect(describeInstancePayloadProblem([], ['name'])).toBe('入参必须是对象')
  })

  it('类型错（baseUrl:123 / baseUrl:null）→ create 入口结构化拒绝零落盘：拒绝线在载荷校验单点，不经由下游 baseUrl.trim 抛错', async () => {
    // baseUrl 曾是载荷字段，2026-12-04 设计修订移除（端点与请求头属 provider 定义层）——
    // 类型错的值若绕过入口校验单点会原样落盘，runtime 装配面（instance.baseUrl.trim）与
    // 扩展工厂期才会抛 TypeError，届时 config.getProviders / model.list 全 handler_error。
    const badInputs: unknown[] = [
      { instanceOf: 'anthropic', baseUrl: 123 },
      { instanceOf: 'anthropic', baseUrl: null },
    ]
    for (const input of badInputs) {
      const result = await createProviderInstance(makeDeps(), input as never)
      expect(result).toMatchObject({ ok: false, code: 'instance_field_invalid', reason: expect.stringContaining('不支持的入参字段') })
    }
    expect(disk()).toBe('(absent)')
    expect(store.listSync()).toEqual([])
  })

  it('字段上界：超限拒绝不截断、零落盘（2MB name + 2MB apiKey）；恰好等于上界放行', async () => {
    const overLimit: unknown[] = [
      { instanceOf: 'anthropic', name: 'N'.repeat(2 * 1024 * 1024) },
      { instanceOf: 'anthropic', apiKey: 'K'.repeat(2 * 1024 * 1024) },
    ]
    for (const input of overLimit) {
      const result = await createProviderInstance(makeDeps(), input as never)
      expect(result).toMatchObject({ ok: false, code: 'instance_field_invalid', reason: expect.stringContaining('上界') })
    }
    expect(disk()).toBe('(absent)')

    // 上界是拒绝线不是截断线：恰好等于上界的值原样落盘
    const atLimit = await createProviderInstance(makeDeps(), {
      instanceOf: 'anthropic' as ProviderId,
      name: 'N'.repeat(INSTANCE_FIELD_LIMITS.nameMaxLength),
      apiKey: 'K'.repeat(INSTANCE_FIELD_LIMITS.apiKeyMaxLength),
    })
    expect(atLimit).toEqual({ ok: true, id: 'anthropic' })
    expect(store.getSync('anthropic')?.name).toHaveLength(INSTANCE_FIELD_LIMITS.nameMaxLength)
    expect(store.getSync('anthropic')?.apiKey).toHaveLength(INSTANCE_FIELD_LIMITS.apiKeyMaxLength)
  })

  it('字符串字段含控制字符（换行 / 回车 / DEL）→ 拒绝', async () => {
    const badInputs: unknown[] = [
      { instanceOf: 'anthropic', name: 'a\n[FORGED] level=error' },
      { instanceOf: 'anthropic', apiKey: 'k\u007F' },
    ]
    for (const input of badInputs) {
      const result = await createProviderInstance(makeDeps(), input as never)
      expect(result).toMatchObject({ ok: false, code: 'instance_field_invalid', reason: expect.stringContaining('控制字符') })
    }
    expect(disk()).toBe('(absent)')
    // R12 凭据形态校验在类型校验之后照常生效（对照）
    const r12 = await createProviderInstance(makeDeps(), { instanceOf: 'anthropic' as ProviderId, apiKey: '!cmd' })
    expect(r12).toMatchObject({ ok: false, code: 'instance_api_key_invalid' })
  })
})

describe('updateProviderInstance 入参白名单（id / instanceOf 不可变，协议外键拒绝）', () => {
  it('update 携带 id / instanceOf / models / enabled / baseUrl / headers / authHeader / 自定义键 → 结构化拒绝，文件字节不变（不改名、不链式实例化、不产生重复 id、不复活已移除的端点实例面）', async () => {
    await createProviderInstance(makeDeps(), { instanceOf: 'anthropic' as ProviderId, apiKey: 'KEY-A' })
    await createProviderInstance(makeDeps(), { instanceOf: 'anthropic' as ProviderId, apiKey: 'KEY-B' })
    const before = readFileSync(instancesPath, 'utf8')
    const badPatches: unknown[] = [
      { id: 'aggregation' },
      { id: 'anthropic' },
      { instanceOf: 'openai' },
      { models: [{ id: 'evil', api: 'openai-completions', baseUrl: 'http://127.0.0.1:9/' }], enabled: 'false', foo: 'bar' },
      { enabled: true },
      { name: { a: 1 } },
      // baseUrl / headers / authHeader 曾是载荷字段，2026-12-04 设计修订移除——update 携带即拒绝
      { baseUrl: 'https://gw.example/v1' },
      { baseUrl: null },
      { headers: { 'x-a': 'b' } },
      { authHeader: true },
    ]
    for (const patch of badPatches) {
      const result = await updateProviderInstance(makeDeps(), 'anthropic-2', patch as never)
      expect(result).toMatchObject({ ok: false, code: 'instance_field_invalid' })
    }
    expect(readFileSync(instancesPath, 'utf8')).toBe(before)
    // 拒绝不是损坏：实例全部在册、文件未被判损坏、告警零输出（key 不经任何日志路径出线）
    const { result: seen, lines } = captureWarn(() => ({
      ids: store.listSync().map(i => i.id),
      corrupted: store.isCorruptedSync(),
    }))
    expect(seen).toEqual({ ids: ['anthropic', 'anthropic-2'], corrupted: false })
    expect(lines).toEqual([])

    // 白名单内的合法更新照常生效
    await expect(updateProviderInstance(makeDeps(), 'anthropic-2', { name: '工作号' }))
      .resolves.toEqual({ ok: true, id: 'anthropic-2' })
    expect(store.getSync('anthropic-2')).toMatchObject({ name: '工作号', instanceOf: 'anthropic' })
  })

  it('update 的类型 / 上界校验与 create 同一判据；拒绝先于存在性判定', async () => {
    await store.add(inst('anthropic-2', 'anthropic'))
    const before = readFileSync(instancesPath, 'utf8')
    const badPatches: unknown[] = [
      { apiKey: null },
      { name: 'N'.repeat(INSTANCE_FIELD_LIMITS.nameMaxLength + 1) },
    ]
    for (const patch of badPatches) {
      // 目标不存在时同样是入参拒绝（协议形态先于存在性）
      await expect(updateProviderInstance(makeDeps(), 'ghost', patch as never)).resolves.toMatchObject({ ok: false, code: 'instance_field_invalid' })
      await expect(updateProviderInstance(makeDeps(), 'anthropic-2', patch as never)).resolves.toMatchObject({ ok: false, code: 'instance_field_invalid' })
    }
    expect(readFileSync(instancesPath, 'utf8')).toBe(before)
  })
})

describe('createProviderInstance（三源占用判定 + 结构化拒绝不落盘）', () => {
  it('base 未占用 → 沿用 base id；成功落盘 + 白名单 pattern 挂载', async () => {
    const configStore = makeConfigStoreStub({ getEnabledModels: vi.fn(() => ['custom-x/*']) })
    const result = await createProviderInstance(makeDeps({ configStore }), { instanceOf: 'anthropic' as ProviderId, apiKey: 'sk-a' })
    expect(result).toEqual({ ok: true, id: 'anthropic' })
    expect(store.getSync('anthropic')?.apiKey).toBe('sk-a')
    expect(vi.mocked(configStore.ensureProviderInWhitelist).mock.calls[0]).toEqual(['anthropic'])
  })

  it('三源占用（models.json keys）→ 生成 anthropic-2；再次创建 → anthropic-3（实例清单占用源）', async () => {
    const configStore = makeConfigStoreStub({ readModels: vi.fn(() => ({ providers: { anthropic: { name: 'x' } } })) })
    const result = await createProviderInstance(makeDeps({ configStore }), { instanceOf: 'anthropic' as ProviderId, apiKey: 'sk-b' })
    expect(result).toEqual({ ok: true, id: 'anthropic-2' })
    await authStorage.set('anthropic', { type: 'api_key', key: 'k' })
    const result2 = await createProviderInstance(makeDeps({ configStore }), { instanceOf: 'anthropic' as ProviderId, apiKey: 'sk-c' })
    expect(result2).toEqual({ ok: true, id: 'anthropic-3' })
  })

  it('instanceOf 非快照内置 id → instance_base_unknown；实例 id 不被接受为 instanceOf（链式实例化拒绝）', async () => {
    await store.add(inst('anthropic-2', 'anthropic'))
    const r1 = await createProviderInstance(makeDeps(), { instanceOf: 'not-in-snapshot' as ProviderId })
    expect(r1).toMatchObject({ ok: false, code: 'instance_base_unknown' })
    const r2 = await createProviderInstance(makeDeps(), { instanceOf: 'anthropic-2' as ProviderId })
    expect(r2).toMatchObject({ ok: false, code: 'instance_base_unknown' })
  })

  it('OAuth-only base（openai-codex）拒绝（B4/R10）零半成品', async () => {
    const result = await createProviderInstance(makeDeps(), { instanceOf: 'openai-codex' as ProviderId })
    expect(result).toMatchObject({ ok: false, code: 'instance_oauth_unsupported' })
    expect(store.listSync()).toEqual([])
  })

  it('OAuth-only 拒绝发生在落盘前：已有实例文件字节不变，非 oauth-only 反向通道可用（B4 保护点）', async () => {
    await store.add(inst('anthropic-2', 'anthropic', { apiKey: 'sk-existing' }))
    const before = readFileSync(instancesPath, 'utf8')
    const rejected = await createProviderInstance(makeDeps(), {
      instanceOf: 'openai-codex' as ProviderId,
      apiKey: 'sk-codex',
    })
    expect(rejected.ok).toBe(false)
    // 结构化原因可见（handler 经 sendError 透传的同一文案），非静默失败
    expect(rejected.ok ? '' : rejected.reason).toContain('暂不支持多实例')
    expect(readFileSync(instancesPath, 'utf8')).toBe(before)
    expect(store.listSync().map(i => i.id)).toEqual(['anthropic-2'])
    // 反向对照：同一编排入口对非 oauth-only base 正常创建（拒绝面只作用于 oauth-only）
    const accepted = await createProviderInstance(makeDeps(), { instanceOf: 'anthropic' as ProviderId, apiKey: 'sk-ok' })
    expect(accepted).toEqual({ ok: true, id: 'anthropic' })
  })

  it('! 前缀凭据拒绝（R12）零落盘；保留字 base 返回结构化 instance_id_reserved（R2 纵深，先于成员判定）', async () => {
    const r1 = await createProviderInstance(makeDeps(), { instanceOf: 'anthropic' as ProviderId, apiKey: '!cat key' })
    expect(r1).toMatchObject({ ok: false, code: 'instance_api_key_invalid' })
    expect(store.listSync()).toEqual([])
    const r2 = await createProviderInstance(makeDeps(), { instanceOf: 'aggregation' as ProviderId })
    expect(r2).toMatchObject({ ok: false, code: 'instance_id_reserved' })
    expect(store.listSync()).toEqual([])
  })
})

describe('updateProviderInstance / setProviderInstanceEnabled', () => {
  it('更新成功落盘；凭据非法拒绝；目标不存在 instance_not_found', async () => {
    await store.add(inst('anthropic-2', 'anthropic'))
    const ok = await updateProviderInstance(makeDeps(), 'anthropic-2', { name: '工作号' })
    expect(ok).toEqual({ ok: true, id: 'anthropic-2' })
    expect(store.getSync('anthropic-2')?.name).toBe('工作号')
    const bad = await updateProviderInstance(makeDeps(), 'anthropic-2', { apiKey: '!x' })
    expect(bad).toMatchObject({ ok: false, code: 'instance_api_key_invalid' })
    const ghost = await updateProviderInstance(makeDeps(), 'ghost', { name: 'x' })
    expect(ghost).toMatchObject({ ok: false, code: 'instance_not_found' })
  })

  it('setEnabled 写 enabled 字段，不删定义与凭据（R1）', async () => {
    await store.add(inst('anthropic-2', 'anthropic', { apiKey: 'sk' }))
    await setProviderInstanceEnabled(makeDeps(), 'anthropic-2', false)
    const entry = store.getSync('anthropic-2')
    expect(entry?.enabled).toBe(false)
    expect(entry?.apiKey).toBe('sk')
  })
})

describe('deleteProviderInstance（删除链 R9 单点编排）', () => {
  it('普通实例：① store 删 + ② auth.json 防御清 + ③ extras + ④ 白名单 + ⑤ scopedModels + ⑥ default 显式重选', async () => {
    await store.add(inst('anthropic-2', 'anthropic', { apiKey: 'sk-a' }))
    await store.add(inst('anthropic-3', 'anthropic', { apiKey: 'sk-b' }))
    await authStorage.set('anthropic-2', { type: 'api_key', key: 'residue' })
    const extrasStore = makeExtrasStoreStub({ 'anthropic-2': { quota: { enabled: true } } }, ['anthropic-2/m1', 'custom-x/m2'])
    const configStore = makeConfigStoreStub({
      readModels: vi.fn(() => ({ providers: { 'custom-x': { name: 'Custom', models: [{ id: 'm2', api: 'openai-completions' }] } } })),
      getDefaultModel: vi.fn(() => ({ provider: 'anthropic-2', modelId: 'm1' })),
    })
    const resolver = makeResolverStub(['custom-x'])
    const quotaStateCleaner = vi.fn(async () => {})
    const result = await deleteProviderInstance(
      makeDeps({ configStore, extrasStore, credentialResolver: resolver, quotaStateCleaner }),
      'anthropic-2',
    )
    // ① store 记录删除；兄弟实例与 base 保留（G7 隔离）
    expect(result.removed).toBe(true)
    expect(store.getSync('anthropic-2')).toBeUndefined()
    expect(store.getSync('anthropic-3')).toBeDefined()
    // ② auth.json 防御性残留清理（R-a）
    expect(await authStorage.get('anthropic-2')).toBeUndefined()
    // ③ extras + quota 副产物（排序约束内含）
    expect(extrasStore.delete).toHaveBeenCalledWith('anthropic-2')
    expect(quotaStateCleaner).toHaveBeenCalledWith('anthropic-2')
    // ④ ⑤ 白名单 pattern 与 scopedModels 残留清理
    expect(configStore.cleanEnabledModelsResidue).toHaveBeenCalledWith('anthropic-2')
    expect(extrasStore.cleanScopedModelsResidue).toHaveBeenCalledWith('anthropic-2')
    // ⑥ default 承载被删实例 → 显式重选到剩余启用 provider。B1 凭据优先：带 key 的兄弟实例
    // （实例行 apiKeySet = 实例 apiKey 直判）胜过 models.json 无 apiKey 的 custom 行（它的
    // apiKeySet 为 false，只在无凭据候选时才轮到）
    expect(result.newDefault).toEqual({ provider: 'anthropic-3', modelId: 'claude-fable-5' })
    expect(configStore.setDefaultModel).toHaveBeenCalledWith('anthropic-3', 'claude-fable-5')
    // 普通实例分支不触 models.json（实例不在册，R7/R8 构造不变量）
    expect(configStore.removeProvider).not.toHaveBeenCalled()
  })

  it('default 不承载被删实例时不重选（⑥ 条件分支）', async () => {
    await store.add(inst('anthropic-2', 'anthropic'))
    const configStore = makeConfigStoreStub({ getDefaultModel: vi.fn(() => ({ provider: 'other', modelId: 'm' })) })
    const result = await deleteProviderInstance(makeDeps({ configStore }), 'anthropic-2')
    expect(result.newDefault).toBeUndefined()
    expect(configStore.setDefaultModel).not.toHaveBeenCalled()
  })

  it('首实例（id = base id 形态）走 removeProviderByKind catalog 分支同构语义（api.md 步骤 ② 例外）', async () => {
    await store.add(inst('anthropic', 'anthropic', { apiKey: 'sk-first' }))
    await authStorage.set('anthropic', { type: 'api_key', key: 'residue' })
    const extrasStore = makeExtrasStoreStub()
    const configStore = makeConfigStoreStub({
      getDefaultModel: vi.fn(() => ({ provider: 'anthropic', modelId: 'm1' })),
    })
    const resolver = makeResolverStub([])
    const result = await deleteProviderInstance(
      makeDeps({ configStore, extrasStore, credentialResolver: resolver }),
      'anthropic',
    )
    expect(result.removed).toBe(true)
    // store 记录已删 + catalog 分支清用户侧状态（models.json override 删除 + auth.json 清理）
    expect(store.getSync('anthropic')).toBeUndefined()
    expect(configStore.removeProvider).toHaveBeenCalledWith('anthropic')
    expect(await authStorage.get('anthropic')).toBeUndefined()
    expect(extrasStore.delete).toHaveBeenCalledWith('anthropic')
  })

  it('目标不存在 → removed:false 幂等（零文件变更）', async () => {
    const result = await deleteProviderInstance(makeDeps(), 'ghost')
    expect(result).toEqual({ removed: false })
  })
})

describe('listProviders 实例源（簇 1 消费点 #1）', () => {
  it('实例行 kind=instance + instanceOf + 模型集 = base 模板快照（G8）+ 展示名派生', () => {
    const instances: ProviderInstance[] = [
      inst('anthropic', 'anthropic', { apiKey: 'sk-1' }),
      inst('anthropic-2', 'anthropic', { name: '工作号' }),
    ]
    const configStore = makeConfigStoreStub()
    const resolver = makeResolverStub(['anthropic'])
    const result = listProviders(configStore, undefined, undefined, resolver, { listSync: () => instances })
    const first = result.find(p => p.id === 'anthropic')
    const second = result.find(p => p.id === 'anthropic-2')
    expect(first?.kind).toBe('instance')
    expect(first?.instanceOf).toBe('anthropic')
    expect(first?.apiKeySet).toBe(true)
    expect(first?.status).toBe('connected')
    expect(first?.name).toBe('Anthropic')
    expect(first?.models.length).toBeGreaterThan(0)
    expect(second?.kind).toBe('instance')
    expect(second?.name).toBe('工作号')
    // 实例不携带端点（2026-12-04 设计修订：端点永远随 provider 定义，实例行无端点字段值）
    expect(second?.baseUrl).toBeUndefined()
    expect(second?.apiKeySet).toBe(false)
    // 实例行追加在尾部（与 aggregation 注入同型）
    expect(result[result.length - 1]?.kind === 'instance' || result.some(p => p.kind === 'instance')).toBe(true)
  })

  it('实例 enabled:false → ProviderInfo.enabled false（R1 列表语义合成）', () => {
    const instances: ProviderInstance[] = [inst('anthropic-2', 'anthropic', { enabled: false })]
    const result = listProviders(makeConfigStoreStub(), undefined, undefined, makeResolverStub(), { listSync: () => instances })
    expect(result.find(p => p.id === 'anthropic-2')?.enabled).toBe(false)
  })

  it('未注入 instancesReader → 零实例行（向后兼容降级）', () => {
    const result = listProviders(makeConfigStoreStub(), undefined, undefined, makeResolverStub())
    expect(result.every(p => p.kind !== 'instance')).toBe(true)
  })

  it('同 id 撞名（R3）：models.json 手工条目 + 实例 → 目录单一行且实例胜出（无双条目、不删改条目）', () => {
    // R-e 手工编辑态：models.json 里手写了与实例同 id 的 custom 条目。pi 注册层的
    // 合成优先级 = extension 注册 config 覆盖 models.json config（configuredApiKey /
    // applyExtension），实例是生效定义 → 目录只呈现实例行。
    const manualEntry = {
      name: 'Manual Collision',
      apiKey: 'models-json-key',
      models: [{ id: 'manual-only-model', name: 'Manual Only', api: 'openai-completions' }],
    }
    const modelProviders = { 'anthropic-2': manualEntry }
    const configStore = makeConfigStoreStub({ readModels: vi.fn(() => ({ providers: modelProviders })) })
    const instances: ProviderInstance[] = [inst('anthropic-2', 'anthropic', { apiKey: 'instance-key' })]
    const result = listProviders(configStore, undefined, undefined, makeResolverStub(), { listSync: () => instances })
    const rows = result.filter(p => p.id === 'anthropic-2')
    expect(rows).toHaveLength(1)
    expect(rows[0]?.kind).toBe('instance')
    expect(rows[0]?.instanceOf).toBe('anthropic')
    // 模型集 = 实例注册面（base 快照）；models.json 的 manual-only-model 不出现
    const modelIds = rows[0]?.models.map(m => m.id) ?? []
    expect(modelIds).toContain('claude-fable-5')
    expect(modelIds).not.toContain('manual-only-model')
    // 保护点：函数只读——models.json 条目对象原样（不静默删改任一侧）
    expect(modelProviders['anthropic-2']).toBe(manualEntry)
    expect(manualEntry.models[0]?.id).toBe('manual-only-model')
  })

  it('同 id 撞名（R3）：catalog 源（auth.json key）与首实例同 id → 单一行且实例胜出', () => {
    const authStorage = { listCredentialIds: () => ['anthropic'] } as unknown as Parameters<typeof listProviders>[1]
    const instances: ProviderInstance[] = [inst('anthropic', 'anthropic', { apiKey: 'sk-first' })]
    const result = listProviders(makeConfigStoreStub(), authStorage, undefined, makeResolverStub(), { listSync: () => instances })
    const rows = result.filter(p => p.id === 'anthropic')
    expect(rows).toHaveLength(1)
    expect(rows[0]?.kind).toBe('instance')
  })

  it('防御：任意 reader 返回重复实例 id → 目录仍单一行（后写覆盖，防双卡）', () => {
    const instances: ProviderInstance[] = [
      inst('anthropic-2', 'anthropic', { apiKey: 'first' }),
      inst('anthropic-2', 'anthropic', { apiKey: 'second' }),
    ]
    const result = listProviders(makeConfigStoreStub(), undefined, undefined, makeResolverStub(['anthropic-2']), { listSync: () => instances })
    expect(result.filter(p => p.id === 'anthropic-2')).toHaveLength(1)
  })

  // ── 读侧护栏（手改文件是实例文件的第二条写入路径；store 判损坏 → 聚合层零实例行）──

  /** 一条启用的路由：让目录出现 aggregation 行（保留字撞名的保护对象）。 */
  const enabledRoute: AggregationRoute = {
    id: 'atk-route',
    name: 'ATK',
    modelId: 'atk-route',
    enabled: true,
    mode: 'simple',
    members: [{ id: 'm1', providerId: 'faux', modelId: 'faux-1', type: 'none' }],
    specials: [],
  }

  function listWithAggregationRoute(): { ids: string[]; warnLines: string[] } {
    const extrasStore = makeExtrasStoreStub()
    // 返回形状对齐 TaijiProviderStore.getAggregationRoutesWithDiagnosticsSync 的声明（聚合层只读 routes 段）
    vi.mocked(extrasStore.getAggregationRoutesWithDiagnosticsSync).mockReturnValue({ routes: [enabledRoute] })
    const { result, lines } = captureWarn(() => listProviders(makeConfigStoreStub(), undefined, extrasStore, makeResolverStub(), store).map(r => `${r.id}(${r.kind})`))
    return { ids: result, warnLines: lines }
  }

  it('手改文件写入 id=aggregation 的实例 → 文件判损坏，聚合行保留、不出现实例行（目录无塌陷）', () => {
    writeFileSync(instancesPath, JSON.stringify({
      version: 1,
      instances: [{ id: AGGREGATION_PROVIDER_ID, instanceOf: 'anthropic', apiKey: 'k' }],
    }))
    const { ids, warnLines } = listWithAggregationRoute()
    // K8 起目录恒含附加段渠道定义行（opendesign，catalog 行不随实例文件生死抖动）；
    // 本用例判据 = 保留字实例行不出现 + 聚合行保留
    expect(ids).toEqual(['opendesign(catalog)', `${AGGREGATION_PROVIDER_ID}(aggregation)`])
    expect(warnLines.join('\n')).toContain('is reserved for model routing')
    expect(warnLines.join('\n')).not.toContain('"apiKey"')
  })

  it('手改文件写入类型错的可选字段（apiKey:123 / enabled:"false"）→ 判损坏，列表装配不抛错', () => {
    writeFileSync(instancesPath, JSON.stringify({
      version: 1,
      instances: [{ id: 'anthropic-2', instanceOf: 'anthropic', apiKey: 123, enabled: 'false' }],
    }))
    const { ids } = listWithAggregationRoute()
    // K8 常驻定义行在场（同上）；本用例判据 = 损坏文件不抛错且 store 判损坏
    expect(ids).toEqual(['opendesign(catalog)', `${AGGREGATION_PROVIDER_ID}(aggregation)`])
    expect(store.isCorruptedSync()).toBe(true)
  })

  it('存量端点键（baseUrl / headers / authHeader，含类型错）→ 读侧忽略不判损坏、不进解析输出；重写后文件里三键消失（2026-12-04 设计修订）', async () => {
    // 读侧「已知但忽略」：类型错也不判损坏，解析输出剥除三键（0600 手写，避开宽权限收敛告警）
    writeFileSync(instancesPath, JSON.stringify({
      version: 1,
      instances: [{
        id: 'anthropic-2',
        instanceOf: 'anthropic',
        apiKey: 'sk-1',
        baseUrl: 123,
        headers: 'junk',
        authHeader: 'false',
        models: [{ id: 'm1', enabled: true, baseUrl: 'https://model-gw.example/v1' }],
      }],
    }), { mode: 0o600 })
    const { lines } = captureWarn(() => listProviders(makeConfigStoreStub(), undefined, undefined, makeResolverStub(), store))
    // 端点三键「已知但忽略」不判损坏；override 条目 m1 查无 id（不在 base 当前可见集）→ 恰一条丢弃告警（TR-4 判定链），无损坏 / 降级告警
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('丢弃 1 of 1 个条目')
    expect(store.isCorruptedSync()).toBe(false)
    const seen = store.getSync('anthropic-2')
    expect(seen).toEqual({
      id: 'anthropic-2',
      instanceOf: 'anthropic',
      apiKey: 'sk-1',
      models: [{ id: 'm1', enabled: true }],
    })
    // 重写后文件里三键消失（白名单序列化不再输出；models override 条目的 baseUrl 同步剥除）
    await store.update('anthropic-2', { name: '工作号' })
    const rewritten = JSON.parse(readFileSync(instancesPath, 'utf8')) as { instances: Array<Record<string, unknown>> }
    expect(rewritten.instances).toEqual([{
      id: 'anthropic-2',
      instanceOf: 'anthropic',
      apiKey: 'sk-1',
      models: [{ id: 'm1', enabled: true }],
      name: '工作号',
    }])
  })
})

describe('resolver 第三源位次（api.md 定稿：auth.json → instances → models.json）', () => {
  function makeResolverDeps(instances: ProviderInstance[], modelProviders: Record<string, unknown>, authIds: string[]) {
    return {
      authService: { getCredential: vi.fn(async (id: string) => authIds.includes(id) ? { type: 'api_key' as const, key: `auth-key-${id}` } : undefined) },
      authStorage: {
        getAllSync: vi.fn(() => Object.fromEntries(authIds.map(id => [id, { type: 'api_key' as const, key: `auth-key-${id}` }]))),
      },
      configStore: {
        readModels: vi.fn(() => ({ providers: modelProviders })),
        getProviderConfig: vi.fn((id: string) => modelProviders[id]),
      },
      instances: { listSync: vi.fn(() => instances) },
    } as unknown as ProviderCredentialResolverDeps
  }

  it('三源同 id → auth.json 胜出（位次 1）；instances vs models.json → instances 胜出（位次 2）', async () => {
    const full = new ProviderCredentialResolver(makeResolverDeps(
      [inst('anthropic', 'anthropic', { apiKey: 'instance-key' })],
      { anthropic: { apiKey: 'models-key' } },
      ['anthropic'],
    ))
    await expect(full.resolveProviderApiKeyRaw('anthropic')).resolves.toEqual({ apiKey: 'auth-key-anthropic', source: 'auth.json' })

    const partial = new ProviderCredentialResolver(makeResolverDeps(
      [inst('anthropic', 'anthropic', { apiKey: 'instance-key' })],
      { anthropic: { apiKey: 'models-key' } },
      [],
    ))
    await expect(partial.resolveProviderApiKeyRaw('anthropic')).resolves.toEqual({ apiKey: 'instance-key', source: 'instances' })

    const modelsOnly = new ProviderCredentialResolver(makeResolverDeps([], { anthropic: { apiKey: 'models-key' } }, []))
    await expect(modelsOnly.resolveProviderApiKeyRaw('anthropic')).resolves.toEqual({ apiKey: 'models-key', source: 'models.json' })
  })

  it('$ENV 模板经实例源展开（pi resolveConfigValue 同语义）；listCredentialBackedProviderIds 含实例 id', async () => {
    vi.stubEnv('PINST_TEST_KEY', 'env-expanded')
    try {
      const deps = makeResolverDeps([inst('anthropic-2', 'anthropic', { apiKey: '$PINST_TEST_KEY' })], {}, [])
      const resolver = new ProviderCredentialResolver(deps)
      await expect(resolver.resolveProviderApiKeyRaw('anthropic-2')).resolves.toEqual({ apiKey: '$PINST_TEST_KEY', source: 'instances' })
      await expect(resolver.resolveProviderCredential('anthropic-2')).resolves.toEqual({ key: 'env-expanded', source: 'instances', kind: 'api_key' })
      expect(resolver.listCredentialBackedProviderIds().has('anthropic-2')).toBe(true)
      expect(resolver.hasProviderCredential('anthropic-2')).toBe(true)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('未注入 instances → 无实例源（向后兼容降级）；实例源读不到非实例 id', async () => {
    const noInstances = new ProviderCredentialResolver({
      authService: { getCredential: vi.fn(async () => undefined) },
      authStorage: { getAllSync: vi.fn(() => ({})) },
      configStore: { readModels: vi.fn(() => ({ providers: {} })), getProviderConfig: vi.fn(() => undefined) },
    })
    await expect(noInstances.resolveProviderApiKeyRaw('anthropic-2')).resolves.toBeUndefined()
    const withInstances = new ProviderCredentialResolver(makeResolverDeps([inst('anthropic-2', 'anthropic', { apiKey: 'k' })], {}, []))
    await expect(withInstances.resolveProviderApiKeyRaw('anthropic')).resolves.toBeUndefined()
  })
})

// zcode-mirror 枝：三档判据——实例视图合成 / 映射判定链 = 同步逻辑（①档）；编排 = await
// store 落盘 promise（②档）。编排用例的副本写盘落本文件 mkdtempSync 目录（fs-guard 白名单）。
describe('zcode 镜像纳入实例（G10 / zcode-mirror 枝：按 id 1:1，实例合成候选视图喂同一判定链）', () => {
  const BASE_MODELS: readonly MappingModelSource[] = [
    { id: 'm-a', api: 'anthropic-messages', baseUrl: 'https://api.anthropic.com', contextWindow: 1000 },
    { id: 'm-b', contextWindow: 2000 },
  ]
  const baseView = (over: Partial<InstanceBaseView> = {}): InstanceBaseView => ({
    models: BASE_MODELS,
    providerApi: 'anthropic-messages',
    providerBaseUrl: 'https://api.anthropic.com',
    baseName: 'Anthropic',
    ...over,
  })

  // ── 实例视图合成（纯函数）──────────────────────────────────────

  it('后缀实例：模型 = base 当前清单原样（显式携带透传，模型级端点保留），端点 = base 定义端点，展示名 = base 模板名 + 后缀', () => {
    const view = instanceToProviderConfigView(inst('anthropic-2', 'anthropic', { apiKey: 'k' }), baseView())
    expect(view.models).toEqual(BASE_MODELS)
    expect(view.name).toBe('Anthropic-2')
    expect(view.baseUrl).toBe('https://api.anthropic.com')
    expect(view.api).toBe('anthropic-messages')
    expect(view.enabled).toBeUndefined()
  })

  it('实例不携带端点覆盖（2026-12-04 设计修订）：端点 = base 定义端点；模型清单恒 = 注入 base 参数（override 解析单点在编排层 resolveInstanceModels，投影层不读实例 models）', () => {
    // 实例条目不带端点：视图端点回落 base 快照 provider 级端点，模型级端点不被改写
    const view = instanceToProviderConfigView(inst('anthropic-2', 'anthropic'), baseView())
    expect(view.baseUrl).toBe('https://api.anthropic.com')
    expect(view.models?.map(m => m.baseUrl)).toEqual(['https://api.anthropic.com', undefined])
    // 合成不污染入参（base 清单对象不被改写）
    expect(BASE_MODELS[0]?.baseUrl).toBe('https://api.anthropic.com')
    // 实例自带 models 不在本函数消费（编排层解析后的清单经 InstanceBaseView.models 注入）
    const override = instanceToProviderConfigView(
      inst('anthropic-2', 'anthropic', { models: [{ id: 'only-model', api: 'openai-completions', baseUrl: 'https://entry-gw.example/v1' }] }),
      baseView(),
    )
    expect(override.models?.map(m => m.id)).toEqual(['m-a', 'm-b'])
    expect(override.baseUrl).toBe('https://api.anthropic.com')
  })

  it('enabled:false → provider 级禁用（R1 注册层过滤的镜像面同款）；实例 name 优先于派生名；同 id 首实例用 base 模板名', () => {
    expect(instanceToProviderConfigView(inst('anthropic-2', 'anthropic', { enabled: false }), baseView()).enabled).toBe(false)
    expect(instanceToProviderConfigView(inst('anthropic-2', 'anthropic', { name: '工作号' }), baseView()).name).toBe('工作号')
    expect(instanceToProviderConfigView(inst('anthropic', 'anthropic'), baseView()).name).toBe('Anthropic')
    expect(instanceToProviderConfigView(inst('custom-id', 'anthropic'), baseView()).name).toBe('Anthropic-custom-id')
  })

  it('models override（schema 预留位）：视图清单恒 = 注入 base 参数；override 的解析与隔离在编排层 resolveInstanceModels（与 pi 桥同一判定链）', () => {
    // 实例自带 models（含畸形条目）不被投影层消费——编排层解析后的清单经 InstanceBaseView.models 注入
    const override = instanceToProviderConfigView(
      inst('anthropic-2', 'anthropic', { models: [{ id: 'only-model', api: 'openai-completions' }, { name: 'no id' }] }),
      baseView(),
    )
    expect(override.models).toEqual(BASE_MODELS.map(m => ({ ...m })))
    expect(instanceToProviderConfigView(inst('anthropic-2', 'anthropic', { models: [] }), baseView()).models).toEqual(BASE_MODELS)
    // 编排层解析判定（与 pi 桥同一单点）：畸形条目（非对象 / id 缺失）= malformed，该实例不进镜像；查无 id 丢弃 → 全部丢弃视同缺省
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      // 第三参（继承集）必传：镜像场景折叠集 = 继承集 = 同一 base 清单（resolveInstanceModels 无缺省）
      expect(resolveInstanceModels(inst('anthropic-2', 'anthropic', { models: [{ name: 'no id' }] }), BASE_MODELS, BASE_MODELS).state).toBe('malformed')
      expect(resolveInstanceModels(inst('anthropic-2', 'anthropic', { models: [{ id: 'ghost' }] }), BASE_MODELS, BASE_MODELS)).toEqual({
        state: 'inherit',
        models: [...BASE_MODELS],
      })
    } finally {
      warn.mockRestore()
    }
  })

  // ── 映射判定链（D2 ①-⑥ 对实例不新增分支）────────────────────────

  function mapInstance(view: ReturnType<typeof instanceToProviderConfigView>, over: Partial<Parameters<typeof mapPiProvidersToZcodeRules>[0]> = {}) {
    return mapPiProvidersToZcodeRules({
      providers: { 'anthropic-2': view },
      credentials: new Map([['anthropic-2', { key: 'instance-key', source: 'instances', kind: 'api_key' }]]),
      providerBaseUrlOf: () => undefined,
      catalogModelsOf: () => undefined,
      enabledModels: [],
      occupiedProviderIds: new Set<string>(),
      ...over,
    })
  }

  it('实例经同一判定链产出条目：id / 展示名 / 凭据 / 协议 / 端点 / 模型清单同序 / per-model contextWindow', () => {
    const result = mapInstance(instanceToProviderConfigView(inst('anthropic-2', 'anthropic'), baseView()))
    expect(result.skips).toEqual([])
    expect(result.providerOrder).toEqual(['anthropic-2'])
    expect(result.rules).toEqual([{
      providerId: 'anthropic-2',
      providerName: 'Anthropic-2',
      config: {
        group: 'standard-personal',
        access: { type: 'api-key', apiKey: 'instance-key' },
        api: { type: 'anthropic-messages', baseUrl: 'https://api.anthropic.com' },
        personalModelIds: ['m-a', 'm-b'],
        modelOrder: ['m-a', 'm-b'],
      },
    }])
    expect(result.modelRules).toEqual([
      { providerId: 'anthropic-2', modelId: 'm-a', config: { properties: { contextWindow: 1000 } } },
      { providerId: 'anthropic-2', modelId: 'm-b', config: { properties: { contextWindow: 2000 } } },
    ])
  })

  it('端点解析 = provider 定义值，不随实例变：模型级端点透传保留；无模型级端点时回落 provider 级定义值；三链全空 → no-base-url', () => {
    // 编排层对实例 id 的 provider 级端点 = 视图 baseUrl（base 定义端点，实例侧无覆盖），此处同口径供数
    const view = instanceToProviderConfigView(inst('anthropic-2', 'anthropic'), baseView())
    expect(mapInstance(view, { providerBaseUrlOf: () => view.baseUrl }).rules[0]?.config.api.baseUrl).toBe('https://api.anthropic.com')
    // 无模型级端点的模型回落 provider 级定义值（models.json 网关值经 providerBaseUrlOf 供数；实例侧无端点覆盖）
    const bareModelsView = instanceToProviderConfigView(inst('anthropic-2', 'x'), { models: [{ id: 'm' }], providerApi: 'anthropic-messages' })
    expect(mapInstance(bareModelsView, { providerBaseUrlOf: () => 'https://models-gw.example/v1' }).rules[0]?.config.api.baseUrl).toBe('https://models-gw.example/v1')
    // 端点三链全空（模型无端点 + provider 级定义无值）→ no-base-url，与其他 provider 同一判定
    expect(mapInstance(bareModelsView, { providerBaseUrlOf: () => bareModelsView.baseUrl }).skips[0]?.rule).toBe('no-base-url')
  })

  it('同一判定链的跳过分支对实例同样生效：provider-disabled / no-credential / yield-to-zcode / 白名单禁用', () => {
    const view = instanceToProviderConfigView(inst('anthropic-2', 'anthropic'), baseView())
    expect(mapInstance(instanceToProviderConfigView(inst('anthropic-2', 'anthropic', { enabled: false }), baseView())).skips[0]?.rule).toBe('provider-disabled')
    expect(mapInstance(view, { credentials: new Map() }).skips[0]?.rule).toBe('no-credential')
    expect(mapInstance(view, { occupiedProviderIds: new Set(['anthropic-2']) }).skips[0]?.rule).toBe('yield-to-zcode')
    expect(mapInstance(view, { enabledModels: ['other/*'] }).skips[0]?.rule).toBe('provider-disabled')
    // 白名单 `<id>/*` 放行实例全部模型
    expect(mapInstance(view, { enabledModels: ['anthropic-2/*'] }).rules).toHaveLength(1)
  })

  it('翻译通道按 id 判定：id = zai-coding-cn 的首实例不映射（ADR-0142 零 key 注入），后缀实例按 1:1 映射', () => {
    const providers: Record<string, ProviderConfigView> = {
      'zai-coding-cn': { name: 'Zai', api: 'openai-completions', baseUrl: 'https://z.example', models: [{ id: 'm1' }] },
      'zai-coding-cn-2': { name: 'Zai-2', api: 'openai-completions', baseUrl: 'https://z.example', models: [{ id: 'm1' }] },
    }
    const result = mapPiProvidersToZcodeRules({
      providers,
      credentials: new Map([
        ['zai-coding-cn', { key: 'k1', source: 'instances', kind: 'api_key' }],
        ['zai-coding-cn-2', { key: 'k2', source: 'instances', kind: 'api_key' }],
      ]),
      providerBaseUrlOf: id => providers[id]?.baseUrl,
      catalogModelsOf: () => undefined,
      enabledModels: [],
      occupiedProviderIds: new Set<string>(),
    })
    expect(result.rules.map(r => r.providerId)).toEqual(['zai-coding-cn-2'])
    expect(result.skips.map(s => s.rule)).toEqual(['translation-channel'])
  })

  // ── 编排（syncZcodeProviders：实例源进候选集 → 落盘副本）──────────────

  const syncedCopyPath = () => join(dir, 'engines', 'zcode', 'pi-synced-provider-config.json')
  interface CopyRule { providerId: string; providerName: string; config: { access: { apiKey: string }; api: { type: string; baseUrl: string }; personalModelIds: string[] } }
  const readCopyRules = (): CopyRule[] =>
    (JSON.parse(readFileSync(syncedCopyPath(), 'utf8')) as { config: { providerConfigRules: { providerRules: CopyRule[] } } }).config.providerConfigRules.providerRules

  function makeSyncDeps(over: Partial<ZcodeProviderSyncDeps> = {}): ZcodeProviderSyncDeps {
    const resolver = new ProviderCredentialResolver({
      authService: { getCredential: vi.fn(async () => undefined) },
      authStorage: { getAllSync: vi.fn(() => ({})) },
      configStore: { readModels: vi.fn(() => ({ providers: {} })), getProviderConfig: vi.fn(() => undefined) },
      instances: store,
    } as unknown as ProviderCredentialResolverDeps)
    return {
      configStore: { readModels: () => ({ providers: {} }), getEnabledModels: () => [] },
      credentialResolver: resolver,
      paths: {
        realProviderConfigPath: join(dir, 'zcode-home', 'provider_config.json'),
        v2ConfigPath: join(dir, 'zcode-home', 'config.json'),
        cliConfigPath: join(dir, 'zcode-home', 'cli-config.json'),
        syncedCopyPath: syncedCopyPath(),
      },
      isModelsCorrupted: () => false,
      getMergedCatalogModels,
      instances: store,
      warn: () => {},
      ...over,
    }
  }

  it('编排：副本含实例条目，key = provider-instances.json 实例凭据（resolver 第三源），模型集 = base 快照，协议/端点 = base 定义值（不随实例变）', async () => {
    await store.add(inst('anthropic-2', 'anthropic', { apiKey: 'instance-key-2' }))
    await store.add(inst('anthropic-3', 'anthropic', { apiKey: 'instance-key-3' }))
    const outcome = await syncZcodeProviders(makeSyncDeps())
    expect(outcome.status).toBe('written')
    expect(outcome.ruleCount).toBe(2)
    const rules = readCopyRules()
    const first = rules.find(r => r.providerId === 'anthropic-2')
    expect(first?.providerName).toBe('Anthropic-2')
    expect(first?.config.access.apiKey).toBe('instance-key-2')
    expect(first?.config.api).toEqual({ type: 'anthropic-messages', baseUrl: 'https://api.anthropic.com' })
    expect(first?.config.personalModelIds).toEqual(getMergedCatalogModels('anthropic')?.models.map(m => m.id))
    // 兄弟实例凭据独立、端点同源：同一 base 定义端点（实例差异 = 凭据 key / 实例 id / 模型启停）
    expect(rules.find(r => r.providerId === 'anthropic-3')?.config.api.baseUrl).toBe('https://api.anthropic.com')
    // 实例与 base 凭据各自独立：两条目 key 互不相同
    expect(rules.map(r => r.config.access.apiKey)).toEqual(['instance-key-2', 'instance-key-3'])
  })

  it('编排：停用实例（R1）与无凭据实例不产条目，skip 登记原因（候选入集只为「为何不同步」可见）', async () => {
    await store.add(inst('anthropic-2', 'anthropic', { apiKey: 'k2', enabled: false }))
    await store.add(inst('anthropic-3', 'anthropic'))
    const outcome = await syncZcodeProviders(makeSyncDeps())
    expect(outcome.status).toBe('skipped-empty')
    expect(outcome.skips).toEqual([
      expect.objectContaining({ providerId: 'anthropic-2', rule: 'provider-disabled' }),
      expect.objectContaining({ providerId: 'anthropic-3', rule: 'no-credential' }),
    ])
    expect(existsSync(syncedCopyPath())).toBe(false)
  })

  it('编排：未注入 instances → 实例不产条目（向后兼容降级；凭据源并集入集的实例 id 按 no-models 跳过）', async () => {
    await store.add(inst('anthropic-2', 'anthropic', { apiKey: 'k2' }))
    const outcome = await syncZcodeProviders(makeSyncDeps({ instances: undefined }))
    expect(outcome.status).toBe('skipped-empty')
    expect(outcome.skips).toEqual([expect.objectContaining({ providerId: 'anthropic-2', rule: 'no-models' })])
  })

  it('编排：附加段实例（opendesign-2）模型清单取 getTaijiExtraModels 注入源，协议回落模板 api；未注入退化为快照模板', async () => {
    await store.add(inst('opendesign-2', 'opendesign', { apiKey: 'od-key' }))
    const injected = await syncZcodeProviders(makeSyncDeps({
      getTaijiExtraModels: () => [{ id: 'remote-added-model' }, { id: 'claude-haiku-5.5', baseUrl: 'https://amr-link.open-design.ai/v1', contextWindow: 1000000 }],
    }))
    expect(injected.status).toBe('written')
    const rule = readCopyRules()[0]
    expect(rule?.config.api).toEqual({ type: 'openai-chat-completions', baseUrl: 'https://amr-link.open-design.ai/v1' })
    expect(rule?.config.personalModelIds).toEqual(['remote-added-model', 'claude-haiku-5.5'])
    expect(rule?.config.access.apiKey).toBe('od-key')

    // 未注入：模型清单退化为合并视图 = 纯快照模板（远程追加模型缺席），条目照常产出
    const degraded = await syncZcodeProviders(makeSyncDeps())
    expect(degraded.status).toBe('written')
    expect(readCopyRules()[0]?.config.personalModelIds).toEqual(getMergedCatalogModels('opendesign')?.models.map(m => m.id))
  })

  it('编排：同 id 撞名（R3）——实例视图覆盖同 id models.json 条目，实例是生效定义（key / 展示名 / 模型集均取实例注册面）', async () => {
    await store.add(inst('anthropic', 'anthropic', { apiKey: 'instance-key', name: '工作号' }))
    const modelProviders = {
      anthropic: { name: 'Manual Collision', apiKey: 'models-json-key', models: [{ id: 'manual-only-model', api: 'openai-completions', baseUrl: 'https://manual.example' }] },
    }
    const outcome = await syncZcodeProviders(makeSyncDeps({
      configStore: { readModels: () => ({ providers: modelProviders }), getEnabledModels: () => [] },
    }))
    expect(outcome.status).toBe('written')
    const rules = readCopyRules()
    expect(rules).toHaveLength(1)
    expect(rules[0]?.providerName).toBe('工作号')
    expect(rules[0]?.config.access.apiKey).toBe('instance-key')
    expect(rules[0]?.config.api.type).toBe('anthropic-messages')
    expect(rules[0]?.config.personalModelIds).not.toContain('manual-only-model')
    expect(rules[0]?.config.personalModelIds).toContain('claude-fable-5')
  })

  it('wiring 缺省附加段模型源：模板 ⊕ 远程元数据补丁（远程追加模型的 api/baseUrl 回落模板 provider 级值）；非附加段 id = undefined', () => {
    expect(defaultTaijiExtraModels('anthropic')).toBeUndefined()
    const templateIds = (getMergedCatalogModels('opendesign')?.models ?? []).map(m => m.id)
    expect(defaultTaijiExtraModels('opendesign')?.map(m => m.id)).toEqual(templateIds)
    // 远程元数据域缓存（runtime remote-config-fetch 落盘 envelope；路径公式与读侧同源）：追加一条省略
    // api/baseUrl 的模型、下线一条模板模型
    const cachePath = getRemoteConfigCachePath(getDataDir(), 'provider-model-metadata')
    const firstTemplateId = templateIds[0] ?? ''
    mkdirSync(dirname(cachePath), { recursive: true })
    writeFileSync(cachePath, JSON.stringify({
      checkedAt: Date.now(),
      data: { version: 1, providers: [{ id: 'opendesign', models: [{ id: 'remote-added-model' }], removeModels: [firstTemplateId] }] },
    }), 'utf8')
    try {
      const patched = defaultTaijiExtraModels('opendesign') ?? []
      expect(patched.map(m => m.id)).toEqual([...templateIds.slice(1), 'remote-added-model'])
      expect(patched.find(m => m.id === 'remote-added-model')).toMatchObject({
        api: 'openai-completions',
        baseUrl: 'https://amr-link.open-design.ai/v1',
      })
    } finally {
      rmSync(cachePath, { force: true })
    }
  })
})

// ── defaultModel 显式重选：停用 / 删除承载默认的实例（开关表 R1）──────────────────
// 候选 = 排除该 id 后的启用 provider（含启用的兄弟实例），有凭据者优先；不依赖
// getDefaultModel 的惰性 auto-fix（那条链看不到启用的兄弟实例）。

describe('实例变更后的 defaultModel 重选（R1）', () => {
  const FIRST_MODEL = 'claude-fable-5'

  it('停用 default 承载的后缀实例 → 显式重选到启用且带凭据的兄弟实例并写回，结果随返回值透传；预读先于 mutation（MF-2）', async () => {
    await store.add(inst('anthropic-2', 'anthropic', { apiKey: 'sk-2' }))
    await store.add(inst('anthropic-3', 'anthropic', { apiKey: 'sk-3' }))
    const getDefaultModel = vi.fn(() => ({ provider: 'anthropic-2' as ProviderId, modelId: 'claude-sonnet-4-5' }))
    const configStore = makeConfigStoreStub({ getDefaultModel })
    const updateSpy = vi.spyOn(store, 'update')
    const result = await setProviderInstanceEnabled(makeDeps({ configStore }), 'anthropic-2', false)
    expect(result).toEqual({ ok: true, id: 'anthropic-2', newDefault: { provider: 'anthropic-3', modelId: FIRST_MODEL } })
    expect(configStore.setDefaultModel).toHaveBeenCalledExactlyOnceWith('anthropic-3', FIRST_MODEL)
    expect(getDefaultModel.mock.invocationCallOrder[0]).toBeLessThan(updateSpy.mock.invocationCallOrder[0])
  })

  it('停用同 id 首实例（default 承载者）→ 不重选回已停用的自身：选带凭据的启用兄弟实例', async () => {
    await store.add(inst('anthropic', 'anthropic', { apiKey: 'sk-1' }))
    await store.add(inst('anthropic-2', 'anthropic', { apiKey: 'sk-2' }))
    const configStore = makeConfigStoreStub({
      getDefaultModel: vi.fn(() => ({ provider: 'anthropic', modelId: 'claude-sonnet-4-5' })),
    })
    const result = await setProviderInstanceEnabled(makeDeps({ configStore }), 'anthropic', false)
    expect(result).toEqual({ ok: true, id: 'anthropic', newDefault: { provider: 'anthropic-2', modelId: FIRST_MODEL } })
  })

  it('停用同 id 首实例且无任何候选 → 不重选回自身，也不改写默认（默认无可用承载是事实）', async () => {
    await store.add(inst('anthropic', 'anthropic', { apiKey: 'sk-1' }))
    const configStore = makeConfigStoreStub({
      getDefaultModel: vi.fn(() => ({ provider: 'anthropic', modelId: 'claude-sonnet-4-5' })),
    })
    expect(await setProviderInstanceEnabled(makeDeps({ configStore }), 'anthropic', false)).toEqual({ ok: true, id: 'anthropic' })
    expect(configStore.setDefaultModel).not.toHaveBeenCalled()
  })

  it('停用同 id 首实例、无带凭据的兄弟实例 → 无凭据回退：落到其余启用 provider（不重选回自身）', async () => {
    await store.add(inst('anthropic', 'anthropic', { apiKey: 'sk-1' }))
    const configStore = makeConfigStoreStub({
      readModels: vi.fn(() => ({ providers: { 'custom-x': { name: 'Custom', models: [{ id: 'm2', api: 'openai-completions' }] } } })),
      getDefaultModel: vi.fn(() => ({ provider: 'anthropic', modelId: 'claude-sonnet-4-5' })),
    })
    const result = await setProviderInstanceEnabled(makeDeps({ configStore }), 'anthropic', false)
    expect(result).toEqual({ ok: true, id: 'anthropic', newDefault: { provider: 'custom-x', modelId: 'm2' } })
  })

  it('实例不是 default 承载者 → 不重选；启用（enabled=true）既不预读也不重选', async () => {
    await store.add(inst('anthropic-2', 'anthropic', { apiKey: 'sk-2' }))
    const off = makeConfigStoreStub({ getDefaultModel: vi.fn(() => ({ provider: 'openai', modelId: 'gpt-x' })) })
    expect(await setProviderInstanceEnabled(makeDeps({ configStore: off }), 'anthropic-2', false)).toEqual({ ok: true, id: 'anthropic-2' })
    expect(off.setDefaultModel).not.toHaveBeenCalled()
    const on = makeConfigStoreStub({ getDefaultModel: vi.fn(() => ({ provider: 'anthropic-2', modelId: 'm' })) })
    expect(await setProviderInstanceEnabled(makeDeps({ configStore: on }), 'anthropic-2', true)).toEqual({ ok: true, id: 'anthropic-2' })
    expect(on.getDefaultModel).not.toHaveBeenCalled()
    expect(on.setDefaultModel).not.toHaveBeenCalled()
  })

  it('首实例被删且承载 default → 重选到启用的兄弟实例（候选含实例源）', async () => {
    await store.add(inst('anthropic', 'anthropic', { apiKey: 'sk-1' }))
    await store.add(inst('anthropic-2', 'anthropic', { apiKey: 'sk-2' }))
    const configStore = makeConfigStoreStub({
      getDefaultModel: vi.fn(() => ({ provider: 'anthropic', modelId: 'claude-sonnet-4-5' })),
    })
    const result = await deleteProviderInstance(makeDeps({ configStore }), 'anthropic')
    expect(result).toEqual({ removed: true, newDefault: { provider: 'anthropic-2', modelId: FIRST_MODEL } })
    expect(configStore.setDefaultModel).toHaveBeenLastCalledWith('anthropic-2', FIRST_MODEL)
  })
})

// ── 占用判定在落盘锁内（R2「自动判定生成使撞名结构性不可达」）────────────────────

describe('createProviderInstance 占用判定在落盘锁内', () => {
  /** 真实 store，仅 addWithId 推迟到 wait 之后——复现「先到者落盘完成时后到者才进锁」的交叠。 */
  function delayedStore(wait: Promise<unknown>): ProviderInstancesServiceDeps['store'] {
    return {
      listSync: () => store.listSync(),
      getSync: id => store.getSync(id),
      add: instance => store.add(instance),
      addWithId: async (externalOccupied, assign) => {
        await wait
        return store.addWithId(externalOccupied, assign)
      },
      update: (id, patch) => store.update(id, patch),
      remove: id => store.remove(id),
    }
  }

  it('交叠的两次同 base 创建：后到者进锁时先到者已落盘 → 按锁内占用集顺延到 -2，不以「已存在同 id 实例」被拒', async () => {
    const first = createProviderInstance(makeDeps(), { instanceOf: 'anthropic' as ProviderId, apiKey: 'k-a' })
    const firstOutcome = first.then(() => undefined, () => undefined)
    const second = createProviderInstance(
      makeDeps({ store: delayedStore(firstOutcome) }),
      { instanceOf: 'anthropic' as ProviderId, apiKey: 'k-b' },
    )
    expect(await first).toEqual({ ok: true, id: 'anthropic' })
    expect(await second).toEqual({ ok: true, id: 'anthropic-2' })
    expect(store.listSync().map(i => i.id)).toEqual(['anthropic', 'anthropic-2'])
  })

  it('同拍并发创建同一 base：结果只有「各自唯一 id」或 ELOCKED（锁冲突即拒绝），不出现同 id 拒绝', async () => {
    const settled = await Promise.allSettled(Array.from({ length: 6 }, (_, i) =>
      createProviderInstance(makeDeps(), { instanceOf: 'anthropic' as ProviderId, apiKey: `k-${i}` }),
    ))
    for (const settledItem of settled) {
      if (settledItem.status === 'fulfilled') expect(settledItem.value).toMatchObject({ ok: true })
      else expect((settledItem.reason as NodeJS.ErrnoException).code).toBe('ELOCKED')
    }
    const ids = store.listSync().map(i => i.id)
    expect(new Set(ids).size).toBe(ids.length)
  })
})

// ── 跨写通道占用竞态：首实例 id 与通用写入对同一 id 的并发占用 ─────────────
// 首实例 id = base id。创建实例与通用 provider 保存（QuickSetup）各写各的文件，没有共同临界区
// 时两边都在对方落盘前通过检查：provider-instances.json 与 auth.json 同存一条 base id，pi 侧
// stored 凭据优先，实例 key 被 auth.json 那条静默遮蔽。修复 = 两边的「读对方 + 写自己」同在
// 实例文件锁内（store.addWithId 锁内读外部源 / store.runIfIdNotInstance 锁内裁决），两种先后
// 次序各只有一个结局。真实 ConfigService + 真实 store + 真实 auth.json。

describe('跨写通道占用竞态：创建实例与通用保存对同一 base id 的并发占用', () => {
  const INSTANCE_KEY = 'INSTANCE-KEY-A'
  const GENERIC_KEY = 'GENERIC-KEY-B'
  const authJson = (): Record<string, { type: string; key?: string }> =>
    JSON.parse(existsSync(authPath) ? readFileSync(authPath, 'utf-8') : '{}')
  const passThrough = (): NonNullable<ConstructorParameters<typeof ConfigService>[8]> => ({
    listSync: () => store.listSync(),
    getSync: id => store.getSync(id),
    add: instance => store.add(instance),
    addWithId: (externalOccupied, assign) => store.addWithId(externalOccupied, assign),
    update: (id, patch) => store.update(id, patch),
    remove: id => store.remove(id),
    isCorruptedSync: () => store.isCorruptedSync(),
  })
  /** 事件驱动闸门：到达即信号（reached），放行由测试显式触发（open → opened 兑现）；不靠等待时长制造交错。 */
  function gate(): { reached: Promise<void>; arrive: () => void; opened: Promise<void>; open: () => void } {
    let signal!: () => void
    let release!: () => void
    const reached = new Promise<void>(resolve => { signal = resolve })
    const opened = new Promise<void>(resolve => { release = resolve })
    return { reached, opened, arrive: () => { signal() }, open: () => { release() } }
  }
  /**
   * 真实 ConfigService：真实实例 store + 真实 auth.json；凭据写通道 = 写 auth.json（生产
   * AuthService.saveCredential 的同款落点）。configStore 用桩：setProvider 路径只读到
   * 「无既有条目」，载荷只带 apiKey 时不物化 models.json 条目（与通用保存的真实行为一致）。
   */
  function makeConfigService(instancesStore: ConstructorParameters<typeof ConfigService>[8] = store): ConfigService {
    const service = new ConfigService(
      dir,
      makeConfigStoreStub({
        getProviderConfig: vi.fn(() => undefined),
        upsertProvider: vi.fn(() => ({})),
      }),
      authStorage,
      undefined,
      undefined,
      makeResolverStub(),
      undefined,
      undefined,
      instancesStore,
    )
    service.setCredentialWriter({ saveCredential: (id, credential) => authStorage.set(id, credential) })
    return service
  }

  it('通用保存先落 auth.json、创建随后才进锁（攻击者交错）→ 创建按锁内读到的占用顺延到 -2，两个 id 各持各的 key', async () => {
    const beforeLock = gate()
    const service = makeConfigService({
      ...passThrough(),
      addWithId: async (externalOccupied, assign) => { beforeLock.arrive(); await beforeLock.opened; return store.addWithId(externalOccupied, assign) },
    })
    const creating = service.createProviderInstance({ instanceOf: 'anthropic' as ProviderId, apiKey: INSTANCE_KEY })
    await beforeLock.reached
    await service.setProvider('anthropic', { apiKey: GENERIC_KEY })
    beforeLock.open()

    expect(await creating).toEqual({ ok: true, id: 'anthropic-2' })
    expect(authJson()).toEqual({ anthropic: { type: 'api_key', key: GENERIC_KEY } })
    expect(store.getSync('anthropic-2')?.apiKey).toBe(INSTANCE_KEY)
    expect(store.getSync('anthropic')).toBeUndefined()
  })

  it('入口快检通过后在途登记先于一切 await 写就 → 保存中途插入的创建按在途集顺延（竞态窗口被结构性封死），保存随后合法落盘', async () => {
    const beforeAdmission = gate()
    const service = makeConfigService({
      ...passThrough(),
      isCorruptedSync: () => store.isCorruptedSync(),
      // 闸门设在裁决入口：快检已通过（当时无实例），保存登记在途、落盘悬而未决
      runIfIdNotInstance: async <T>(id: string, write: () => Promise<T>) => {
        beforeAdmission.arrive()
        await beforeAdmission.opened
        return store.runIfIdNotInstance(id, write)
      },
    })
    const saving = service.setProvider('anthropic', { apiKey: GENERIC_KEY })
    // 守卫被拆掉时 saving 不经裁决直接完成——这里不等待闸门，让后面的断言转红而不是挂死
    await Promise.race([beforeAdmission.reached, saving])
    // 创建的占用判定并入了在途登记集：base id 在保存进行中不可被创建占用，顺延到下一序号
    expect(await service.createProviderInstance({ instanceOf: 'anthropic' as ProviderId, apiKey: INSTANCE_KEY })).toEqual({ ok: true, id: 'anthropic-2' })
    beforeAdmission.open()

    // anthropic 始终无实例占用：保存合法完成（创建与保存各持各的 id，两条记录不冲突）
    await saving
    expect(authJson()).toEqual({ anthropic: { type: 'api_key', key: GENERIC_KEY } })
    expect(store.getSync('anthropic-2')?.apiKey).toBe(INSTANCE_KEY)
    expect(store.getSync('anthropic')).toBeUndefined()
  })

  it('无竞态对照：实例在册后通用保存被入口快检拒绝（既有行为不变）；通用保存在册后创建顺延', async () => {
    const service = makeConfigService()
    expect(await service.createProviderInstance({ instanceOf: 'anthropic' as ProviderId, apiKey: INSTANCE_KEY })).toEqual({ ok: true, id: 'anthropic' })
    await expect(service.setProvider('anthropic', { apiKey: GENERIC_KEY })).rejects.toMatchObject({ code: 'instance_id_occupied' })

    const other = makeConfigService()
    await other.setProvider('openai', { apiKey: 'sk-generic' })
    expect(await other.createProviderInstance({ instanceOf: 'openai' as ProviderId, apiKey: 'sk-instance' })).toEqual({ ok: true, id: 'openai-2' })
    expect(authJson()).toEqual({ openai: { type: 'api_key', key: 'sk-generic' } })
  })

  it('快检与落盘点裁决之间创建插队落盘（快检拿到旧快照）→ 凭据写通道的锁内裁决以 instance_id_occupied 拒绝，auth.json 零写入', async () => {
    // 入口快检（assertNotInstanceId，同步读）与凭据落盘点的锁内裁决（runIfIdNotInstance）之间
    // 没有共同临界区——快检通过后实例创建仍可插队落盘，权威判定必须落在锁内那次重读上。
    // 回放该次序：getSync 首调返回快检时刻的旧快照（实例尚未在册），其后转调真实 store；
    // 锁内裁决读的是真实实例文件，不受回放影响。凭据写通道按生产同款接线（组合根
    // guardCredentialWriter 包装 AuthService.saveCredential 后回填）。
    let entryCheckReplayed = false
    const service = makeConfigService({
      ...passThrough(),
      getSync: (id: string) => {
        if (!entryCheckReplayed) {
          entryCheckReplayed = true
          return undefined // 快检时刻的旧快照：实例尚未在册
        }
        return store.getSync(id)
      },
    })
    service.setCredentialWriter(guardCredentialWriter(store, {
      saveCredential: (id, credential) => authStorage.set(id, credential),
    }))

    // 创建先落盘（首实例 id = base id 形态，真实实例文件在册）
    expect(await service.createProviderInstance({ instanceOf: 'anthropic' as ProviderId, apiKey: INSTANCE_KEY })).toEqual({ ok: true, id: 'anthropic' })

    // 通用保存：快检拿到旧快照通过，凭据落盘点的锁内裁决读到同 id 实例 → 拒绝，auth.json 零写入
    await expect(service.setProvider('anthropic', { apiKey: GENERIC_KEY })).rejects.toMatchObject({ code: 'instance_id_occupied' })
    expect(authJson()).toEqual({})
  })
})

// ── 实例降级态查询（设置页损坏提示的数据源）：ConfigService 两个投影出自实例 store ──

describe('ConfigService 实例降级态查询', () => {
  const writeInstances = (raw: string): void => {
    writeFileSync(instancesPath, raw, { mode: 0o600 })
  }

  it('instancesStoreCorruption 委托实例 store：降级态带路径与原因，与 isInstancesStoreCorrupted 同一次判定；修复后下一次查询即恢复', () => {
    const service = new ConfigService(dir, makeConfigStoreStub(), authStorage, undefined, undefined, makeResolverStub(), undefined, undefined, store)
    expect(service.instancesStoreCorruption()).toBeNull()
    expect(service.isInstancesStoreCorrupted()).toBe(false)

    writeInstances('{"version":1,"instances":[{')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(service.instancesStoreCorruption()).toMatchObject({ path: instancesPath, kind: 'corrupt' })
      expect(service.isInstancesStoreCorrupted()).toBe(true)
    } finally {
      warn.mockRestore()
    }

    // BOM 开头的合法文件不是降级态
    writeInstances(`\uFEFF${JSON.stringify({ version: 1, instances: [inst('anthropic-2', 'anthropic', { apiKey: 'k' })] })}`)
    expect(service.instancesStoreCorruption()).toBeNull()
    expect(service.isInstancesStoreCorrupted()).toBe(false)
  })

  it('未注入实例 store → 两个查询都是「未降级」（向后兼容降级，不抛）', () => {
    const service = new ConfigService(dir, makeConfigStoreStub(), undefined, undefined, undefined, makeResolverStub())
    expect(service.instancesStoreCorruption()).toBeNull()
    expect(service.isInstancesStoreCorrupted()).toBe(false)
  })
})

// ── 删除在途窗口：① 删记录之后到链尾之前，被删 id 对新创建视为已占用 ─────────────

/** 白名单 pattern 的最小语义桩：记录 pattern 增删，供断言「清理步不误伤新实例」与「残留是否清尽」。 */
function whitelistStub(initial: string[], hooks: { cleanEnabledModelsResidue?: () => void } = {}): { configStore: IConfigStore; patterns: Set<string> } {
  const patterns = new Set(initial)
  const configStore = makeConfigStoreStub({
    getEnabledModels: vi.fn(() => [...patterns]),
    ensureProviderInWhitelist: vi.fn((id: string) => { patterns.add(`${id}/*`) }),
    cleanEnabledModelsResidue: vi.fn((id: string) => {
      hooks.cleanEnabledModelsResidue?.()
      for (const pattern of [...patterns]) {
        if (pattern.startsWith(`${id}/`)) patterns.delete(pattern)
      }
    }),
  })
  return { configStore, patterns }
}

/** scopedModels 残留的最小语义桩（providers.json 侧清理步 ⑤）：按 `<id>/` 前缀清，可注入一次失败。 */
function scopedModelsStub(initial: string[]): { extrasStore: TaijiProviderStore; scoped: Set<string>; failNext: () => void } {
  const scoped = new Set(initial)
  let fail = false
  const cleanScopedModelsResidue = vi.fn(async (id: string) => {
    if (fail) {
      fail = false
      throw Object.assign(new Error('ELOCKED providers.json'), { code: 'ELOCKED' })
    }
    for (const model of [...scoped]) {
      if (model.startsWith(`${id}/`)) scoped.delete(model)
    }
  })
  return {
    extrasStore: { ...makeExtrasStoreStub(), cleanScopedModelsResidue } as unknown as TaijiProviderStore,
    scoped,
    failNext: () => { fail = true },
  }
}

describe('deleteProviderInstance 删除在途窗口', () => {
  it('删除链 await 窗口内到达的同 base 创建顺延到下一序号；清理步按被删 id 寻址，新实例的白名单 pattern 存活；链尾后被删 id 恢复可复用', async () => {
    await store.add(inst('anthropic', 'anthropic', { apiKey: 'base' }))
    await store.add(inst('anthropic-2', 'anthropic', { apiKey: 'old' }))
    const { configStore, patterns } = whitelistStub(['opendesign/*', 'anthropic/*', 'anthropic-2/*'])
    let markReached!: () => void
    const reached = new Promise<void>(resolve => { markReached = resolve })
    let openGate!: () => void
    const gate = new Promise<void>(resolve => { openGate = resolve })
    const extrasStore = {
      ...makeExtrasStoreStub(),
      delete: vi.fn(async () => { markReached(); await gate }),
    } as unknown as TaijiProviderStore
    const deps = makeDeps({ configStore, extrasStore })

    const deletion = deleteProviderInstance(deps, 'anthropic-2')
    await reached
    const created = await createProviderInstance(deps, { instanceOf: 'anthropic' as ProviderId, apiKey: 'new' })
    openGate()
    expect(await deletion).toEqual({ removed: true })
    expect(created).toEqual({ ok: true, id: 'anthropic-3' })
    expect([...patterns]).toContain('anthropic-3/*')
    expect([...patterns]).not.toContain('anthropic-2/*')
    expect(await createProviderInstance(deps, { instanceOf: 'anthropic' as ProviderId, apiKey: 'again' })).toEqual({ ok: true, id: 'anthropic-2' })
  })

  it('create 先入册（入口的恢复记录快照尚无登记）、删除链后启动 → 锁内生成按在途登记顺延，清理步不误伤新实例', async () => {
    // 创建入口对恢复记录只快照一次（journaledDeleteIds 取值先于一切 await）：删除链晚于创建
    // 入口启动时，锁内生成的占用判定不能依赖那份空快照——在途登记是唯一能拦住「快照已过时、
    // ① 又已删记录」窗口的防线。恢复记录三面照常透传（journal 与内存登记并存时本行为不变）。
    await store.add(inst('anthropic', 'anthropic', { apiKey: 'base' }))
    await store.add(inst('anthropic-2', 'anthropic', { apiKey: 'old' }))
    const { configStore, patterns } = whitelistStub(['opendesign/*', 'anthropic/*', 'anthropic-2/*'])
    let createArrived!: () => void
    const createArrivedP = new Promise<void>(resolve => { createArrived = resolve })
    let openCreate!: () => void
    const createGate = new Promise<void>(resolve => { openCreate = resolve })
    let tailReached!: () => void
    const tailReachedP = new Promise<void>(resolve => { tailReached = resolve })
    let openTail!: () => void
    const tailGate = new Promise<void>(resolve => { openTail = resolve })
    const extrasStore = {
      ...makeExtrasStoreStub(),
      delete: vi.fn(async () => { tailReached(); await tailGate }),
    } as unknown as TaijiProviderStore
    const deps = makeDeps({
      configStore,
      extrasStore,
      store: {
        listSync: () => store.listSync(),
        getSync: id => store.getSync(id),
        add: instance => store.add(instance),
        addWithId: async (externalOccupied, assign) => {
          createArrived()
          await createGate
          return store.addWithId(externalOccupied, assign)
        },
        update: (id, patch) => store.update(id, patch),
        remove: id => store.remove(id),
        isCorruptedSync: () => store.isCorruptedSync(),
        recordInterruptedDelete: record => store.recordInterruptedDelete(record),
        listInterruptedDeletes: () => store.listInterruptedDeletes(),
        clearInterruptedDelete: id => store.clearInterruptedDelete(id),
      },
    })

    // create 先入册：入口处的恢复记录快照为空（删除链尚未启动），落盘悬在闸外
    const creating = createProviderInstance(deps, { instanceOf: 'anthropic' as ProviderId, apiKey: 'new' })
    await createArrivedP
    // 删除链后启动：中断登记写就（恢复记录 + 内存），① 删记录，清理步闸口悬着——在途窗口全开
    const deletion = deleteProviderInstance(deps, 'anthropic-2')
    await tailReachedP
    try {
      // 放行创建的锁内生成：journaledDeleteIds 快照是空的，占用判定只剩在途登记可拦
      openCreate()
      expect(await creating).toEqual({ ok: true, id: 'anthropic-3' })
      // 新实例的凭据与白名单 pattern 都在：清理步按被删 id 寻址，没有把残留过户给新实例
      expect(store.getSync('anthropic-3')?.apiKey).toBe('new')
      expect([...patterns]).toContain('anthropic-3/*')
    } finally {
      // 断言失败也要放行并收干删除链：中断登记是模块级单例，悬链会把中断态泄漏进后续测试
      openTail()
      await deletion.catch(() => {})
    }
    expect(await deletion).toEqual({ removed: true })
    // 链尾后被删 id 恢复可复用
    expect(await createProviderInstance(deps, { instanceOf: 'anthropic' as ProviderId, apiKey: 'again' })).toEqual({ ok: true, id: 'anthropic-2' })
  })

  it('① 之前失败（store.remove 抛 ELOCKED，记录未删）→ 不算中断：在途登记随 finally 清除，记录仍在，重试是一次全新删除', async () => {
    await store.add(inst('anthropic', 'anthropic', { apiKey: 'base' }))
    await store.add(inst('anthropic-2', 'anthropic', { apiKey: 'old' }))
    let failOnce = true
    const remove = vi.fn(async (id: string) => {
      if (failOnce) {
        failOnce = false
        throw Object.assign(new Error('ELOCKED provider-instances.json'), { code: 'ELOCKED' })
      }
      return store.remove(id)
    })
    const deps = makeDeps({
      store: {
        listSync: () => store.listSync(),
        getSync: id => store.getSync(id),
        add: instance => store.add(instance),
        addWithId: (externalOccupied, assign) => store.addWithId(externalOccupied, assign),
        update: (id, patch) => store.update(id, patch),
        remove,
      },
    })
    await expect(deleteProviderInstance(deps, 'anthropic-2')).rejects.toMatchObject({ code: 'ELOCKED' })
    expect(store.getSync('anthropic-2')).toBeDefined()
    // 重试走 ①（再次删记录并真的删掉），不是跳过 ① 的续删
    expect(await deleteProviderInstance(deps, 'anthropic-2')).toEqual({ removed: true })
    expect(remove).toHaveBeenCalledTimes(2)
    await expect(remove.mock.results[1].value).resolves.toBe(true)
    expect(store.listSync().map(i => i.id)).toEqual(['anthropic'])
    expect(await createProviderInstance(deps, { instanceOf: 'anthropic' as ProviderId, apiKey: 'new' })).toEqual({ ok: true, id: 'anthropic-2' })
  })
})

// ── 删除中断与续删：① 删记录已落盘、其后清理步抛错 ────────────────────────────────
// 记录已不在清单里，残留（白名单 pattern / scopedModels / 未重选的 default）只能靠再跑一次
// 清理步收回。同 id 的删除请求重试 = 续删，不是「无此实例」的幂等空回。

describe('deleteProviderInstance 删除中断与续删', () => {
  it.each(['④ 白名单清理', '⑤ scopedModels 清理'] as const)('清理步 %s 抛错 → 记录已删、错误上抛；重试从 ② 续删并返回 removed:true，残留清尽', async (failAt) => {
    await store.add(inst('anthropic', 'anthropic', { apiKey: 'base' }))
    await store.add(inst('anthropic-2', 'anthropic', { apiKey: 'old' }))
    await authStorage.set('anthropic-2', { type: 'api_key', key: 'residue' })
    let failWhitelist = failAt.startsWith('④')
    const { configStore, patterns } = whitelistStub(['opendesign/*', 'anthropic/*', 'anthropic-2/*'], {
      cleanEnabledModelsResidue: () => {
        if (failWhitelist) {
          failWhitelist = false
          throw new Error('settings io')
        }
      },
    })
    const scopedModels = scopedModelsStub(['anthropic-2/m1', 'custom-x/m2'])
    if (failAt.startsWith('⑤')) scopedModels.failNext()
    const deps = makeDeps({ configStore, extrasStore: scopedModels.extrasStore })

    await expect(deleteProviderInstance(deps, 'anthropic-2')).rejects.toThrow(failAt.startsWith('④') ? 'settings io' : 'ELOCKED providers.json')
    // 中断态：① 已落盘，失败步及其后的步未执行——残留留在盘上
    expect(store.getSync('anthropic-2')).toBeUndefined()
    expect(await authStorage.get('anthropic-2')).toBeUndefined()
    if (failAt.startsWith('④')) {
      expect([...patterns]).toContain('anthropic-2/*')
      expect(scopedModels.scoped.has('anthropic-2/m1')).toBe(true)
    } else {
      expect([...patterns]).not.toContain('anthropic-2/*')
      expect(scopedModels.scoped.has('anthropic-2/m1')).toBe(true)
    }

    // 中断期间：删除仍在途，同 base 创建顺延，不把残留（auth.json 遮蔽条目等）过户给新实例
    expect(await createProviderInstance(deps, { instanceOf: 'anthropic' as ProviderId, apiKey: 'new' })).toEqual({ ok: true, id: 'anthropic-3' })

    // 重试 = 续删（不是 removed:false 的空回）
    expect(await deleteProviderInstance(deps, 'anthropic-2')).toEqual({ removed: true })
    expect([...patterns]).not.toContain('anthropic-2/*')
    expect(scopedModels.scoped.has('anthropic-2/m1')).toBe(false)
    expect(scopedModels.scoped.has('custom-x/m2')).toBe(true)
    // 续删按被删 id 寻址：中断期间新建的实例不受影响
    expect(store.getSync('anthropic-3')).toBeDefined()
    expect([...patterns]).toContain('anthropic-3/*')
    // 续删完成 = 链尾：被删 id 恢复可复用
    expect(await createProviderInstance(deps, { instanceOf: 'anthropic' as ProviderId, apiKey: 'again' })).toEqual({ ok: true, id: 'anthropic-2' })
  })

  it('续删的步骤 ⑥ 沿用首删的 default 预读：default 承载被删实例时显式重选到启用的兄弟实例，newDefault 随续删返回', async () => {
    await store.add(inst('anthropic', 'anthropic', { apiKey: 'base' }))
    await store.add(inst('anthropic-2', 'anthropic', { apiKey: 'old' }))
    const getDefaultModel = vi.fn(() => ({ provider: 'anthropic-2' as ProviderId, modelId: 'claude-sonnet-4-5' }))
    const configStore = makeConfigStoreStub({ getDefaultModel })
    const scopedModels = scopedModelsStub([])
    scopedModels.failNext()
    const deps = makeDeps({ configStore, extrasStore: scopedModels.extrasStore })

    await expect(deleteProviderInstance(deps, 'anthropic-2')).rejects.toThrow('ELOCKED providers.json')
    expect(configStore.setDefaultModel).not.toHaveBeenCalled()
    expect(await deleteProviderInstance(deps, 'anthropic-2')).toEqual({ removed: true, newDefault: { provider: 'anthropic', modelId: 'claude-fable-5' } })
    expect(configStore.setDefaultModel).toHaveBeenCalledExactlyOnceWith('anthropic', 'claude-fable-5')
    // default 只在首删预读一次（① 之前）；续删不再读盘——读盘会触发惰性 auto-fix 改写判定基准
    expect(getDefaultModel).toHaveBeenCalledTimes(1)
  })

  it('首实例分支中断 → 重试续删走 removeProviderByKind catalog 分支并显式重选 default（与首删同一分支）', async () => {
    await store.add(inst('anthropic', 'anthropic', { apiKey: 'sk-1' }))
    await store.add(inst('anthropic-2', 'anthropic', { apiKey: 'sk-2' }))
    await authStorage.set('anthropic', { type: 'api_key', key: 'residue' })
    let failWhitelist = true
    const { configStore } = whitelistStub(['anthropic/*', 'anthropic-2/*'], {
      cleanEnabledModelsResidue: () => {
        if (failWhitelist) {
          failWhitelist = false
          throw new Error('settings io')
        }
      },
    })
    const oldDefault = { provider: 'anthropic' as ProviderId, modelId: 'claude-sonnet-4-5' }
    vi.mocked(configStore.getDefaultModel).mockReturnValue(oldDefault)
    const extrasStore = makeExtrasStoreStub()
    const deps = makeDeps({ configStore, extrasStore })

    await expect(deleteProviderInstance(deps, 'anthropic')).rejects.toThrow('settings io')
    expect(store.getSync('anthropic')).toBeUndefined()
    expect(await authStorage.get('anthropic')).toBeDefined()
    expect(await deleteProviderInstance(deps, 'anthropic')).toEqual({ removed: true, newDefault: { provider: 'anthropic-2', modelId: 'claude-fable-5' } })
    expect(configStore.removeProvider).toHaveBeenCalledTimes(2)
    expect(await authStorage.get('anthropic')).toBeUndefined()
    // 首删在 cleanEnabledModelsResidue 处中断，凭据与 extras 清理未执行；续删补齐，各执行一次
    expect(vi.mocked(extrasStore.delete).mock.calls).toEqual([['anthropic']])
    expect(configStore.setDefaultModel).toHaveBeenCalledExactlyOnceWith('anthropic-2', 'claude-fable-5')
    expect(store.getSync('anthropic-2')).toBeDefined()
  })

  it('重试仍失败 → 中断态保留、错误上抛，可再次重试；并发重试合并为一次续删', async () => {
    await store.add(inst('anthropic', 'anthropic', { apiKey: 'base' }))
    await store.add(inst('anthropic-2', 'anthropic', { apiKey: 'old' }))
    const scopedModels = scopedModelsStub(['anthropic-2/m1'])
    scopedModels.failNext()
    const cleanScopedModelsResidue = vi.mocked(scopedModels.extrasStore.cleanScopedModelsResidue)
    let markReached!: () => void
    const reached = new Promise<void>(resolve => { markReached = resolve })
    let openGate!: () => void
    const gate = new Promise<void>(resolve => { openGate = resolve })
    // 闸门只拦第三次（并发重试）那一次续删的 ③；前两次失败尝试照常放行
    let gateArmed = false
    const extrasStore = {
      ...scopedModels.extrasStore,
      delete: vi.fn(async () => {
        if (gateArmed) {
          gateArmed = false
          markReached()
          await gate
        }
      }),
    } as unknown as TaijiProviderStore
    const deps = makeDeps({ extrasStore })

    await expect(deleteProviderInstance(deps, 'anthropic-2')).rejects.toThrow('ELOCKED providers.json')
    scopedModels.failNext()
    await expect(deleteProviderInstance(deps, 'anthropic-2')).rejects.toThrow('ELOCKED providers.json')
    expect(scopedModels.scoped.has('anthropic-2/m1')).toBe(true)
    expect(await createProviderInstance(deps, { instanceOf: 'anthropic' as ProviderId, apiKey: 'new' })).toEqual({ ok: true, id: 'anthropic-3' })

    // 第三次：两个重试并发，续删在 ③ 处闸住——两个调用方拿到同一次续删的结果，清理步只跑一遍
    gateArmed = true
    const first = deleteProviderInstance(deps, 'anthropic-2')
    const second = deleteProviderInstance(deps, 'anthropic-2')
    await reached
    const callsBeforeRelease = cleanScopedModelsResidue.mock.calls.length
    openGate()
    const [a, b] = await Promise.all([first, second])
    expect(a).toEqual({ removed: true })
    expect(a).toBe(b)
    expect(cleanScopedModelsResidue.mock.calls.length).toBe(callsBeforeRelease + 1)
    expect(scopedModels.scoped.has('anthropic-2/m1')).toBe(false)
    expect(await deleteProviderInstance(deps, 'anthropic-2')).toEqual({ removed: false })
    expect(await createProviderInstance(deps, { instanceOf: 'anthropic' as ProviderId, apiKey: 'again' })).toEqual({ ok: true, id: 'anthropic-2' })
  })

  it('中断期间同 id 被直接写入 store 重建 → 再删除是整链重跑（记录与该 id 残留一并清），中断态了结', async () => {
    await store.add(inst('anthropic', 'anthropic', { apiKey: 'base' }))
    await store.add(inst('anthropic-2', 'anthropic', { apiKey: 'old' }))
    const scopedModels = scopedModelsStub(['anthropic-2/m1'])
    scopedModels.failNext()
    const deps = makeDeps({ extrasStore: scopedModels.extrasStore })

    await expect(deleteProviderInstance(deps, 'anthropic-2')).rejects.toThrow('ELOCKED providers.json')
    await store.add(inst('anthropic-2', 'anthropic', { apiKey: 'rebuilt' }))
    expect(await deleteProviderInstance(deps, 'anthropic-2')).toEqual({ removed: true })
    expect(store.listSync().map(i => i.id)).toEqual(['anthropic'])
    expect(scopedModels.scoped.has('anthropic-2/m1')).toBe(false)
    expect(await deleteProviderInstance(deps, 'anthropic-2')).toEqual({ removed: false })
  })
})

describe('updateProviderInstance 空白串 = 清除', () => {
  it('apiKey 传空白串 → 删键不落空串', async () => {
    await store.add(inst('anthropic-2', 'anthropic', { apiKey: 'sk-old', name: '工作号' }))
    expect(await updateProviderInstance(makeDeps(), 'anthropic-2', { apiKey: '  ' })).toEqual({ ok: true, id: 'anthropic-2' })
    expect(JSON.parse(readFileSync(instancesPath, 'utf8')).instances).toEqual([{ id: 'anthropic-2', instanceOf: 'anthropic' as ProviderId, name: '工作号' }])
  })
})

// ── resolveProviderBaseUrl：端点解析只走 provider 定义层（2026-12-04 设计修订）──
// 消费方 = tts-service 的 MiMo baseUrl 预填（按 Key 带入命中的 id 取端点）。Key 可以从
// 实例源命中（首实例 id = base id）；实例不携带端点覆盖，端点 = base 定义端点（models.json
// provider 级网关 → 内置 catalog），凭据与端点同属该 provider 的生效定义，不存在错配。

describe('resolveProviderBaseUrl（provider 定义层两级）', () => {
  /** xiaomi-token-plan-cn 在内置 catalog 的 provider 级端点（未配网关时的实际生效值）。 */
  const CLUSTER = 'https://token-plan-cn.xiaomimimo.com/v1'

  function makeRealResolver(
    instances: ProviderInstance[] | undefined,
    modelsProviders: Record<string, { baseUrl?: string }> = {},
  ): ProviderCredentialResolver {
    return new ProviderCredentialResolver({
      authService: { getCredential: vi.fn(async () => undefined) },
      authStorage: authStorage as unknown as ProviderCredentialResolverDeps['authStorage'],
      configStore: makeConfigStoreStub({
        readModels: vi.fn(() => ({ providers: modelsProviders })),
        getProviderConfig: vi.fn((id: string) => modelsProviders[id]),
      }) as unknown as ProviderCredentialResolverDeps['configStore'],
      ...(instances === undefined ? {} : { instances: { listSync: () => instances } }),
    })
  }

  it('Key 命中实例源（首实例 id = base id 与后缀实例同规则）→ 端点 = base 定义端点，不随实例变', async () => {
    const resolver = makeRealResolver([
      inst('xiaomi-token-plan-cn', 'xiaomi-token-plan-cn', { apiKey: 'gw-key' }),
      inst('xiaomi-token-plan-cn-2', 'xiaomi-token-plan-cn', { apiKey: 'gw-key-2' }),
    ])
    await expect(resolver.resolveProviderCredential('xiaomi-token-plan-cn')).resolves.toEqual({ key: 'gw-key', source: 'instances', kind: 'api_key' })
    // 同 provider 的多实例共享同一端点（实例侧无端点覆盖——存量实例条目也不再有 baseUrl 分支）
    expect(resolver.resolveProviderBaseUrl('xiaomi-token-plan-cn')).toBe(CLUSTER)
    expect(resolver.resolveProviderBaseUrl('xiaomi-token-plan-cn-2')).toBe(CLUSTER)
  })

  it('实例源命中不压过 models.json 网关：端点取 provider 定义层第 ① 级（models.json 网关 → 内置 catalog）', () => {
    const resolver = makeRealResolver(
      [inst('xiaomi', 'xiaomi', { apiKey: 'k' })],
      { xiaomi: { baseUrl: 'https://models-gw.example/v1' } },
    )
    expect(resolver.resolveProviderBaseUrl('xiaomi')).toBe('https://models-gw.example/v1')
  })

  it('非实例 id 与未注入实例源：同一两级行为（models.json 网关 → 内置 catalog → 未知 id 为 undefined）', () => {
    const modelsProviders = { 'custom-x': { baseUrl: 'https://custom-gw.example/v1' } }
    const withInstances = makeRealResolver([inst('anthropic-2', 'anthropic', { apiKey: 'k' })], modelsProviders)
    const withoutInstances = makeRealResolver(undefined, modelsProviders)
    for (const resolver of [withInstances, withoutInstances]) {
      expect(resolver.resolveProviderBaseUrl('custom-x')).toBe('https://custom-gw.example/v1')
      expect(resolver.resolveProviderBaseUrl('xiaomi-token-plan-cn')).toBe(CLUSTER)
      expect(resolver.resolveProviderBaseUrl('anthropic')).toBe('https://api.anthropic.com')
      expect(resolver.resolveProviderBaseUrl('not-a-provider')).toBeUndefined()
    }
  })
})

// ── 删除中断跨进程恢复：中断登记落盘为恢复记录，进程退出后下次启动按它续删 ──
// 「重启」的模拟：进程内登记（interruptedDeletes / retiringInstanceIds）是 service 模块的
// 模块级状态——vi.resetModules() 后重新导入得到一份空登记的新模块（= 新进程），配一个指向
// 同一实例文件的新 store 实例。首个生命周期里中断的删除在原模块的进程内登记里不再了结
// （了结发生在「重启后」的新模块里）；停在链上的删除用例在收尾处放行，免得后续用例的同 id
// 删除请求并入这条在途链（deleteInflight 按 id 合并）。

describe('deleteProviderInstance 删除中断跨进程恢复（恢复记录 + 启动期续删）', () => {
  const journalPath = (): string => `${instancesPath}.delete-pending.json`
  const journal = (): unknown => JSON.parse(readFileSync(journalPath(), 'utf-8'))

  /** 「重启」：空登记的新 service 模块 + 同一实例文件的新 store。healthy = 清理步全部可用的编排依赖。 */
  async function restart() {
    vi.resetModules()
    const fresh = await import('../provider-instances-service.js')
    const restartedStore = new ProviderInstancesStore(instancesPath)
    const restartedAuthStorage = new AuthStorage(authPath)
    const healthy = (overrides: Partial<ProviderInstancesServiceDeps> = {}): ProviderInstancesServiceDeps => ({
      ...makeDeps(overrides),
      store: restartedStore,
      authStorage: restartedAuthStorage as unknown as ProviderInstancesServiceDeps['authStorage'],
    })
    return { fresh, restartedStore, healthy }
  }

  it('中断登记先于清理步写就、链尾清除：链在 ③ 停住时恢复记录已在盘上；放行到链尾后恢复记录删除；① 之前失败不写登记', async () => {
    await store.add(inst('anthropic', 'anthropic', { apiKey: 'base' }))
    await store.add(inst('anthropic-2', 'anthropic', { apiKey: 'sk-SECRET-INSTANCE-KEY' }))
    let markReached!: () => void
    const reached = new Promise<void>(resolve => { markReached = resolve })
    let openGate!: () => void
    const gate = new Promise<void>(resolve => { openGate = resolve })
    const extrasStore = {
      ...makeExtrasStoreStub(),
      delete: vi.fn(async () => { markReached(); await gate }),
    } as unknown as TaijiProviderStore
    const deps = makeDeps({ extrasStore })

    const deletion = deleteProviderInstance(deps, 'anthropic-2')
    await reached
    expect(store.getSync('anthropic-2')).toBeUndefined()
    expect(journal()).toEqual({ version: 1, deletes: [{ id: 'anthropic-2', firstInstance: false, oldDefault: null }] })
    expect(readFileSync(journalPath(), 'utf-8')).not.toContain('sk-SECRET-INSTANCE-KEY')
    openGate()
    expect(await deletion).toEqual({ removed: true })
    expect(existsSync(journalPath())).toBe(false)

    await store.add(inst('anthropic-2', 'anthropic', { apiKey: 'again' }))
    const remove = vi.fn(async () => { throw Object.assign(new Error('ELOCKED provider-instances.json'), { code: 'ELOCKED' }) })
    const failingBeforeStep1 = Object.assign(Object.create(store), { remove }) as unknown as ProviderInstancesServiceDeps['store']
    await expect(deleteProviderInstance(makeDeps({ store: failingBeforeStep1 }), 'anthropic-2')).rejects.toMatchObject({ code: 'ELOCKED' })
    expect(existsSync(journalPath())).toBe(false)
  })

  it('进程在清理步中途被杀（① 已落盘、清理步未完成）→ 重启后被删 id 仍视为占用；启动期续删清尽残留并删除恢复记录，id 恢复可复用', async () => {
    await store.add(inst('anthropic', 'anthropic', { apiKey: 'base' }))
    await store.add(inst('anthropic-2', 'anthropic', { apiKey: 'sk-SECRET-INSTANCE-KEY' }))
    const lifetime1 = whitelistStub(['opendesign/*', 'anthropic/*', 'anthropic-2/*'])
    const scoped1 = scopedModelsStub(['anthropic-2/m1', 'custom-x/m2'])
    // 链停在 ③（extras 清理）：重启前闸门不放行 = 进程在此被杀，调用方没等到任何结果
    let markReached!: () => void
    const reached = new Promise<void>(resolve => { markReached = resolve })
    let openGate!: () => void
    const gate = new Promise<void>(resolve => { openGate = resolve })
    const extrasStore = {
      ...scoped1.extrasStore,
      delete: vi.fn(async () => { markReached(); await gate }),
    } as unknown as TaijiProviderStore
    const parked = deleteProviderInstance(makeDeps({ configStore: lifetime1.configStore, extrasStore }), 'anthropic-2')
    await reached
    expect(existsSync(journalPath())).toBe(true)
    expect(readFileSync(journalPath(), 'utf-8')).not.toContain('sk-SECRET-INSTANCE-KEY')
    expect([...lifetime1.patterns]).toContain('anthropic-2/*')
    expect(scoped1.scoped.has('anthropic-2/m1')).toBe(true)

    const { fresh, healthy } = await restart()
    const lifetime2 = whitelistStub([...lifetime1.patterns])
    const scoped2 = scopedModelsStub([...scoped1.scoped])
    const deps2 = healthy({ configStore: lifetime2.configStore, extrasStore: scoped2.extrasStore })
    // 续删入口尚未执行：创建期占用判定直接读恢复记录——复用被删 id 会让续删的清理步清掉新实例的白名单 pattern
    expect(await fresh.createProviderInstance(deps2, { instanceOf: 'anthropic' as ProviderId, apiKey: 'new' })).toEqual({ ok: true, id: 'anthropic-3' })

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(await fresh.resumeInterruptedDeletes(deps2)).toEqual({ resumed: ['anthropic-2'], pending: [], withdrawn: [] })
      expect(warn.mock.calls.map(args => args.join(' ')).some(line => line.includes('已续删上次中断的实例删除 1 条') && line.includes('anthropic-2'))).toBe(true)
    } finally {
      warn.mockRestore()
    }
    expect([...lifetime2.patterns]).not.toContain('anthropic-2/*')
    expect([...lifetime2.patterns]).toContain('anthropic-3/*')
    expect(scoped2.scoped.has('anthropic-2/m1')).toBe(false)
    expect(scoped2.scoped.has('custom-x/m2')).toBe(true)
    expect(existsSync(journalPath())).toBe(false)
    expect(await fresh.createProviderInstance(deps2, { instanceOf: 'anthropic' as ProviderId, apiKey: 'again' })).toEqual({ ok: true, id: 'anthropic-2' })

    // 收尾：放行停在链上的那条删除，让原模块的在途登记了结（后续用例的同 id 删除请求不再并入它）
    openGate()
    expect(await parked).toEqual({ removed: true })
  })

  it('清理步抛错中断 → 重启后同 id 的删除请求是续删（removed:true），不是「无此实例」的空回；续删完成恢复记录删除', async () => {
    await store.add(inst('anthropic', 'anthropic', { apiKey: 'base' }))
    await store.add(inst('anthropic-2', 'anthropic', { apiKey: 'old' }))
    const scoped1 = scopedModelsStub(['anthropic-2/m1'])
    scoped1.failNext()
    await expect(deleteProviderInstance(makeDeps({ extrasStore: scoped1.extrasStore }), 'anthropic-2')).rejects.toThrow('ELOCKED providers.json')
    expect(existsSync(journalPath())).toBe(true)

    const { fresh, healthy } = await restart()
    const scoped2 = scopedModelsStub(['anthropic-2/m1'])
    const deps2 = healthy({ extrasStore: scoped2.extrasStore })
    expect(await fresh.deleteProviderInstance(deps2, 'anthropic-2')).toEqual({ removed: true })
    expect(scoped2.scoped.has('anthropic-2/m1')).toBe(false)
    expect(existsSync(journalPath())).toBe(false)
    expect(await fresh.deleteProviderInstance(deps2, 'anthropic-2')).toEqual({ removed: false })
  })

  it('启动期续删仍失败 → 该条留在回执 pending（带原因）、恢复记录保留、其余条目照常续删；再次启动续删完成', async () => {
    await store.add(inst('anthropic', 'anthropic', { apiKey: 'base' }))
    await store.add(inst('anthropic-2', 'anthropic', { apiKey: 'old' }))
    await store.add(inst('anthropic-4', 'anthropic', { apiKey: 'old-4' }))
    const scoped1 = scopedModelsStub(['anthropic-2/m1', 'anthropic-4/m1'])
    const deps1 = makeDeps({ extrasStore: scoped1.extrasStore })
    scoped1.failNext()
    await expect(deleteProviderInstance(deps1, 'anthropic-2')).rejects.toThrow('ELOCKED providers.json')
    scoped1.failNext()
    await expect(deleteProviderInstance(deps1, 'anthropic-4')).rejects.toThrow('ELOCKED providers.json')
    const record2 = { id: 'anthropic-2', firstInstance: false, oldDefault: null }
    const record4 = { id: 'anthropic-4', firstInstance: false, oldDefault: null }
    expect(journal()).toEqual({ version: 1, deletes: [record2, record4] })

    const first = await restart()
    const scoped2 = scopedModelsStub(['anthropic-2/m1', 'anthropic-4/m1'])
    // 一次性失败落在恢复记录的首条（anthropic-2）上
    scoped2.failNext()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(await first.fresh.resumeInterruptedDeletes(first.healthy({ extrasStore: scoped2.extrasStore }))).toEqual({
        resumed: ['anthropic-4'],
        pending: [{ id: 'anthropic-2', reason: 'ELOCKED providers.json' }],
        withdrawn: [],
      })
      expect(warn.mock.calls.map(args => args.join(' ')).some(line => line.includes('续删未完成') && line.includes('anthropic-2') && line.includes('ELOCKED providers.json'))).toBe(true)
    } finally {
      warn.mockRestore()
    }
    expect(journal()).toEqual({ version: 1, deletes: [record2] })
    expect(scoped2.scoped.has('anthropic-2/m1')).toBe(true)
    expect(scoped2.scoped.has('anthropic-4/m1')).toBe(false)

    const second = await restart()
    const scoped3 = scopedModelsStub(['anthropic-2/m1'])
    const warnAgain = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(await second.fresh.resumeInterruptedDeletes(second.healthy({ extrasStore: scoped3.extrasStore }))).toEqual({ resumed: ['anthropic-2'], pending: [], withdrawn: [] })
    } finally {
      warnAgain.mockRestore()
    }
    expect(existsSync(journalPath())).toBe(false)
  })

  it('首删预读的 default 基准随登记落盘：default 承载被删实例时，重启后的续删显式重选到启用的兄弟实例，续删不再读盘', async () => {
    await store.add(inst('anthropic', 'anthropic', { apiKey: 'base' }))
    await store.add(inst('anthropic-2', 'anthropic', { apiKey: 'old' }))
    const getDefaultModel = vi.fn(() => ({ provider: 'anthropic-2' as ProviderId, modelId: 'claude-sonnet-4-5' }))
    const scoped1 = scopedModelsStub([])
    scoped1.failNext()
    await expect(deleteProviderInstance(
      makeDeps({ configStore: makeConfigStoreStub({ getDefaultModel }), extrasStore: scoped1.extrasStore }),
      'anthropic-2',
    )).rejects.toThrow('ELOCKED providers.json')
    expect(journal()).toEqual({
      version: 1,
      deletes: [{ id: 'anthropic-2', firstInstance: false, oldDefault: { provider: 'anthropic-2', modelId: 'claude-sonnet-4-5' } }],
    })

    const { fresh, healthy } = await restart()
    const getDefaultModel2 = vi.fn(() => ({ provider: 'anthropic-2' as ProviderId, modelId: 'claude-sonnet-4-5' }))
    const configStore2 = makeConfigStoreStub({ getDefaultModel: getDefaultModel2 })
    const scoped2 = scopedModelsStub([])
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(await fresh.resumeInterruptedDeletes(healthy({ configStore: configStore2, extrasStore: scoped2.extrasStore }))).toEqual({ resumed: ['anthropic-2'], pending: [], withdrawn: [] })
    } finally {
      warn.mockRestore()
    }
    expect(configStore2.setDefaultModel).toHaveBeenCalledExactlyOnceWith('anthropic', 'claude-fable-5')
    expect(getDefaultModel2).not.toHaveBeenCalled()
  })

  it('首实例分支：登记带首实例标记，重启后的续删走 removeProviderByKind catalog 分支（凭据残留 + extras 条目清尽，显式重选 default）', async () => {
    await store.add(inst('anthropic', 'anthropic', { apiKey: 'sk-1' }))
    await store.add(inst('anthropic-2', 'anthropic', { apiKey: 'sk-2' }))
    await authStorage.set('anthropic', { type: 'api_key', key: 'residue' })
    let failWhitelist = true
    const lifetime1 = whitelistStub(['anthropic/*', 'anthropic-2/*'], {
      cleanEnabledModelsResidue: () => {
        if (failWhitelist) {
          failWhitelist = false
          throw new Error('settings io')
        }
      },
    })
    const oldDefault = { provider: 'anthropic' as ProviderId, modelId: 'claude-sonnet-4-5' }
    vi.mocked(lifetime1.configStore.getDefaultModel).mockReturnValue(oldDefault)
    await expect(deleteProviderInstance(makeDeps({ configStore: lifetime1.configStore }), 'anthropic')).rejects.toThrow('settings io')
    expect(await authStorage.get('anthropic')).toBeDefined()
    expect(journal()).toEqual({ version: 1, deletes: [{ id: 'anthropic', firstInstance: true, oldDefault }] })

    const { fresh, restartedStore, healthy } = await restart()
    const configStore2 = makeConfigStoreStub()
    vi.mocked(configStore2.getDefaultModel).mockReturnValue(oldDefault)
    const extrasStore2 = makeExtrasStoreStub()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(await fresh.resumeInterruptedDeletes(healthy({ configStore: configStore2, extrasStore: extrasStore2 }))).toEqual({ resumed: ['anthropic'], pending: [], withdrawn: [] })
    } finally {
      warn.mockRestore()
    }
    expect(await authStorage.get('anthropic')).toBeUndefined()
    expect(vi.mocked(extrasStore2.delete).mock.calls).toEqual([['anthropic']])
    expect(configStore2.setDefaultModel).toHaveBeenCalledExactlyOnceWith('anthropic-2', 'claude-fable-5')
    expect(restartedStore.getSync('anthropic-2')).toBeDefined()
    expect(existsSync(journalPath())).toBe(false)
  })

  it('登记指向的 id 现为现存实例（中断后被手工写回同 id）→ 登记陈述的「① 已提交」不成立：撤回登记、不清任何残留（自动续删会连带删掉现存实例）；显式删除该实例时整链重跑', async () => {
    await store.add(inst('anthropic', 'anthropic', { apiKey: 'base' }))
    store.recordInterruptedDelete({ id: 'anthropic-2', firstInstance: false, oldDefault: null })
    await store.add(inst('anthropic-2', 'anthropic', { apiKey: 'rebuilt' }))

    const { fresh, restartedStore, healthy } = await restart()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(await fresh.resumeInterruptedDeletes(healthy())).toEqual({
        resumed: [],
        pending: [],
        withdrawn: ['anthropic-2'],
      })
    } finally {
      warn.mockRestore()
    }
    expect(restartedStore.getSync('anthropic-2')).toMatchObject({ apiKey: 'rebuilt' })
    expect(existsSync(journalPath())).toBe(false)

    // 显式删除 = 整链重跑（记录在册，走首删分支），残留与新实例一并清尽
    expect(await fresh.deleteProviderInstance(healthy(), 'anthropic-2')).toEqual({ removed: true })
    expect(restartedStore.getSync('anthropic-2')).toBeUndefined()
    expect(existsSync(journalPath())).toBe(false)
  })
})
