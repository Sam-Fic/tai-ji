/**
 * instances-bridge 注册面映射 × pi 实装组合行为（真 ModelRuntime，禁 mock pi——被测的
 * 正是实装组合语义）。锁定两条构造性事实（T2「实例模型集 = base 模型集」的单元层
 * 证据）：
 * - **同 id 实例**（models 真省略）→ pi 可见集 = base 内置集（C1-1 同 id 覆写继承）；
 * - **后缀实例**（桥映射显式携带 base 集）→ pi 可见集 = base 内置集；同文件一并钉死
 *   「后缀 id models 省略 = 空集」的实装探针事实（2026-12-02 实测）——它是桥显式携带
 *   base 集这一映射修正的依据，pi 升级若改变该语义，此处先红（对照
 *   pi-semantics-registry.test.ts 的探针角色）；
 * - **附加段实例**（instanceOf = taijiExtra 模板，pi 内置目录无此 provider）→ 可见集 =
 *   桥显式携带的「模板快照 ⊕ 远程元数据」清单；远程追加的残缺模型与 pi models.json 路
 *   对同一定义组合结果逐项一致；refreshModels 钩子在真 refresh 上更新可见集。
 * - **显式携带的完整性**（修剪轮 provider-instances-r2）：后缀实例携带 base 的 classify /
 *   generateImages 与图像 / 分类器模型；端点随 provider 定义（2026-12-04 设计修订：实例
 *   不携带端点覆盖，存量端点键读侧剥除，显式清单条目自带 base 定义端点）；同 id 首实例
 *   撤销 / 重建时重灌共享注册项上的清单（同一注册 id 先 unregister 再 register 表达字段
 *   删除）；工厂期排队在对账期确认（flush 期结构校验失败可重试）。
 * - **跨端一致性**：runtime 侧取数单点 resolveInstanceExecutableModels（默认模型裁定的
 *   pass-through 状态读它；展示投影 = getInstanceVisibleModels，本测试经投影取值，
 *   unknown 时投影回落 base 定义集）推导出的实例可见集——后缀形态 ⊆ 本桥注册集；同 id 形态
 *   （本桥省略 models = 真继承）= pi 侧真可见集（双向相等）——两侧口径同改才能同时绿。
 *
 * runtime 装配与断言助手复用 pi-runtime-testkit（每用例独立 runtime：内存 ModelsStore
 * + 不发起网络刷新 + tmp 凭据路径）。
 */
import { describe, it, expect, afterAll, afterEach, beforeEach } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ModelRuntime } from '@earendil-works/pi-coding-agent'
import type { ExtensionAPI, ProviderConfig } from '@earendil-works/pi-coding-agent'
import {
  getBuiltinClassifierModels,
  getBuiltinImageModels,
  getBuiltinModels,
} from '@earendil-works/pi-ai/providers/all'
import type { ProviderInstance } from '../instances-bridge.ts'

import { injectProviderInstances, toRegistrationPlan } from '../instances-bridge.ts'
// 跨包源码消费仅限测试（无依赖声明，与 instances-bridge-invariants.test.ts 导入 runtime
// ProviderInstancesStore 同款先例）：跨端一致性断言需要直接对拍两侧的取数单点。
import { getInstanceVisibleModels } from '../../../../../../packages/runtime/src/services/provider-catalog.ts'
import { TAIJI_EXTRA_TEMPLATES } from '../taiji-extra-templates.ts'
import { memoryTaijiExtraSource } from './taiji-extra-testkit.ts'
import { expectVisibleIds } from './pi-runtime-testkit.ts'

const authDir = mkdtempSync(join(tmpdir(), 'instances-bridge-pi-'))
afterAll(() => rmSync(authDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))

/** 每用例独立 runtime（pi-runtime-testkit newRuntime 同款装配，该夹具未导出故就地复制）。 */
async function newRuntime(): Promise<ModelRuntime> {
  return ModelRuntime.create({
    modelsPath: null,
    refreshOnCreate: false,
    authPath: join(authDir, 'auth.json'),
  })
}

/** 有内置基线的真实 catalog provider。 */
const BASE = 'minimax-cn'
const baseModelIds = () => getBuiltinModels(BASE).map(model => model.id)

type RegistrationPlan = Extract<ReturnType<typeof toRegistrationPlan>, { status: 'ok' }>['plan']

function planOrFail(
  instance: ProviderInstance,
  taijiExtra: Parameters<typeof toRegistrationPlan>[1] = null,
): RegistrationPlan {
  const result = toRegistrationPlan(instance, taijiExtra)
  if (result.status !== 'ok') throw new Error(`expected a registration plan, got skip: ${result.reason}`)
  return result.plan
}

describe('同 id 实例（models 省略 = 真继承）', () => {
  it('注册 {apiKey} → 可见集 = base 内置集', async () => {
    const rt = await newRuntime()
    const plan = planOrFail({ id: BASE, instanceOf: BASE, apiKey: 'sk-test' })
    expect(plan.config.models).toBeUndefined()
    rt.registerProvider(BASE, plan.config)
    expectVisibleIds(rt, BASE, baseModelIds())
  })

  it('override 条目全部查无 → 视同缺省（省略 models = 真继承，含 pi.dev 目录 overlay）', async () => {
    const rt = await newRuntime()
    const plan = planOrFail({ id: BASE, instanceOf: BASE, apiKey: 'sk-test', models: [{ id: 'ghost-model' }] })
    expect(plan.config.models).toBeUndefined()
    rt.registerProvider(BASE, plan.config)
    expectVisibleIds(rt, BASE, baseModelIds())
  })

  it('unregister 后回落 pi 内置定义（同 id 定义原样恢复）', async () => {
    const rt = await newRuntime()
    const plan = planOrFail({ id: BASE, instanceOf: BASE, apiKey: 'sk-test' })
    rt.registerProvider(BASE, plan.config)
    rt.unregisterProvider(BASE)
    expectVisibleIds(rt, BASE, baseModelIds())
  })
})

describe('后缀实例（桥显式携带 base 集）', () => {
  it('注册映射后的 config → 可见集 = base 内置集', async () => {
    const rt = await newRuntime()
    const suffixed = `${BASE}-2`
    const plan = planOrFail({ id: suffixed, instanceOf: BASE, apiKey: 'sk-test' })
    expect(plan.config.models?.map(model => model.id)).toEqual(baseModelIds())
    rt.registerProvider(suffixed, plan.config)
    expectVisibleIds(rt, suffixed, baseModelIds())
  })

  it('后缀 id 直接省略 models = 空模型集（实装探针事实钉死，防映射回潮）', async () => {
    const rt = await newRuntime()
    const suffixed = `${BASE}-3`
    // 本桥不会产出的形态（对照用例）：若 pi 升级让省略形态继承 base，此用例红——
    // 届时重新评估桥映射是否仍有必要携带显式集（K2/C1-1 外推即重新成立）。
    rt.registerProvider(suffixed, { apiKey: 'sk-test' })
    expect(rt.getModels(suffixed).map(model => model.id)).toEqual([])
  })

  it('凭据缺失的后缀实例照常在册（C1-3：compose 期呈现，注册不炸）', async () => {
    const rt = await newRuntime()
    const suffixed = `${BASE}-4`
    const plan = planOrFail({ id: suffixed, instanceOf: BASE })
    rt.registerProvider(suffixed, plan.config)
    expectVisibleIds(rt, suffixed, baseModelIds())
  })

  it('unregister 后缀实例 → 注册面移除', async () => {
    const rt = await newRuntime()
    const suffixed = `${BASE}-5`
    const plan = planOrFail({ id: suffixed, instanceOf: BASE, apiKey: 'sk-test' })
    rt.registerProvider(suffixed, plan.config)
    expectVisibleIds(rt, suffixed, baseModelIds())
    rt.unregisterProvider(suffixed)
    expect([...rt.providerIds()]).not.toContain(suffixed)
  })

  it('跨端一致性（后缀）：runtime 实例可见集 ⊆ 本桥注册集（多报 = pi 未注册模型，切模型 Model not found）', () => {
    // 后缀形态 pi 侧注册的就是这份显式清单（plan.config.models），故“多报”是唯一可错方向；
    // pi 侧不存在可扩集的路径（withRemoteCatalog 只作用于内置 provider，后缀 id 不在其中）。
    const suffixId = `${BASE}-xend`
    const plan = planOrFail({ id: suffixId, instanceOf: BASE, apiKey: 'sk-test' })
    const registeredIds = new Set(plan.config.models?.map((model) => model.id))
    const runtimeIds = getInstanceVisibleModels({ id: suffixId, instanceOf: BASE })
      .map((model) => model.id)
    expect(runtimeIds.length).toBeGreaterThan(0)
    expect(runtimeIds.filter((id) => !registeredIds.has(id))).toEqual([])
  })

  it('跨端一致性（同 id）：runtime 可见集 = pi 侧真继承集（双向相等）', async () => {
    // 同 id 形态本桥省略 models（真继承），故比较对象必须取 pi 实际可见集（rt.getModels），
    // 不能取 plan.config.models（undefined）。双向断言：多报 = pi 不支持；少报 = 用户在选择器里
    // 看不到 pi 真能跑的模型（本分支 2026-12-13 回归）。
    const rt = await newRuntime()
    const plan = planOrFail({ id: BASE, instanceOf: BASE, apiKey: 'sk-test' })
    expect(plan.config.models).toBeUndefined()
    rt.registerProvider(BASE, plan.config)
    const piVisibleIds = rt.getModels(BASE).map((model) => model.id)
    const runtimeIds = getInstanceVisibleModels({ id: BASE, instanceOf: BASE })
      .map((model) => model.id)
    expect(runtimeIds.length).toBeGreaterThan(0)
    expect(runtimeIds).toEqual(piVisibleIds)
  })

  it('同 id 实证：pi.dev 目录 overlay 独有模型随「省略 models 的真继承」进 pi 可见集', async () => {
    // pi 给每个内置 provider 套 withRemoteCatalog，同 id 省略 models 时 applyExtension 原样
    // 返回 applyModelsJson(getAllProviderModels(base)) → overlay 模型同样可执行。runtime 侧
    // 同 id 分支取数同源于 pi 自己落盘的 models-store（快照 ⊕ pi 可见 overlay，见 provider-catalog
    // getPiVisibleOverlayState）的依据就是这条实装事实，不取 taiji 自刷缓存；pi 升级若改语义此处先红。
    const overlayOnly = 'pi-dev-overlay-only-model'
    const rt = await ModelRuntime.create({
      modelsPath: null,
      refreshOnCreate: false,
      authPath: join(authDir, 'auth.json'),
      modelsStore: {
        read: async (providerId: string) => providerId !== BASE ? undefined : {
          models: [{
            id: overlayOnly, name: 'Overlay Only', provider: BASE, api: 'anthropic-messages',
            baseUrl: 'https://api.minimaxi.com/anthropic', reasoning: false, input: ['text'],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200000, maxTokens: 8192,
          }],
          lastModified: Date.now() + 86_400_000,
          checkedAt: Date.now(),
          etag: '"overlay-etag"',
        },
        write: async () => {},
        delete: async () => {},
      },
    })
    // 从 ModelsStore 恢复 overlay（allowNetwork:false → 零网络，只读已落盘目录）
    await rt.refresh({ allowNetwork: false })
    const plan = planOrFail({ id: BASE, instanceOf: BASE, apiKey: 'sk-test' })
    expect(plan.config.models).toBeUndefined()
    rt.registerProvider(BASE, plan.config)
    const piVisibleIds = rt.getModels(BASE).map((model) => model.id)
    expect(piVisibleIds).toContain(overlayOnly)
    for (const id of baseModelIds()) expect(piVisibleIds).toContain(id)
  })
})

/**
 * 附加段实例（instanceOf = taijiExtra 模板）：pi 内置目录没有这个 provider，可见集只能
 * 来自桥显式携带的清单——这是「非 getBuiltinModels 路」在真 ModelRuntime 上的直接证据
 * （同文件上方 pi 内置两路的 base 定义天然存在，证明不了这一点）。
 */
describe('附加段实例（模板快照 ⊕ 远程元数据，pi 侧无 base 定义）', () => {
  const OPENDESIGN = TAIJI_EXTRA_TEMPLATES[0]
  const SUFFIX_ID = `${OPENDESIGN.id}-2`
  const templateIds = OPENDESIGN.models.map((m) => m.id)

  type RuntimeModel = ReturnType<ModelRuntime['getModels']>[number]

  /** 两条注册路（扩展注册 vs models.json）组合出的模型定义的可比字段（provider/id 之外）。 */
  function comparable(model: RuntimeModel | undefined) {
    if (!model) throw new Error('model missing')
    return {
      name: model.name,
      api: model.api,
      baseUrl: model.baseUrl,
      reasoning: model.reasoning,
      input: model.input,
      cost: model.cost,
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
      thinkingLevelMap: model.thinkingLevelMap,
      compat: model.compat,
    }
  }

  it('注册前 pi 可见集不含 opendesign（内置目录无此 provider）', async () => {
    const rt = await newRuntime()
    expect([...rt.providerIds()]).not.toContain(OPENDESIGN.id)
    expect(rt.getModels(OPENDESIGN.id)).toEqual([])
  })

  it('同 id 首实例：注册映射后的 config → 可见集 = 模板快照', async () => {
    const rt = await newRuntime()
    const plan = planOrFail({ id: OPENDESIGN.id, instanceOf: OPENDESIGN.id, apiKey: 'sk-test' }, memoryTaijiExtraSource().source)
    rt.registerProvider(plan.id, plan.config)
    // 无错时 pi modelRegistry.getError() 返回 undefined（错误可见性契约：非空即落 ERROR 日志）
    expect(rt.getError()).toBeUndefined()
    expectVisibleIds(rt, plan.id, templateIds)
  })

  it('后缀实例：可见集 = 模板快照；unregister → 注册面移除', async () => {
    const rt = await newRuntime()
    const plan = planOrFail({ id: SUFFIX_ID, instanceOf: OPENDESIGN.id, apiKey: 'sk-test' }, memoryTaijiExtraSource().source)
    rt.registerProvider(plan.id, plan.config)
    expectVisibleIds(rt, plan.id, templateIds)
    rt.unregisterProvider(plan.id)
    expect([...rt.providerIds()]).not.toContain(plan.id)
  })

  it('远程追加的残缺模型：组合结果与 pi models.json 路径对同一定义逐项一致（缺省值对拍）', async () => {
    // 参照：pi 原生 models.json 路（base 走的播种路径）对 `{ id }` 残缺定义的缺省值填充
    writeFileSync(
      join(authDir, 'ref-models.json'),
      JSON.stringify({
        providers: { ref: { baseUrl: OPENDESIGN.baseUrl, api: OPENDESIGN.api, apiKey: 'ref-key', models: [{ id: 'remote-only' }] } },
      }),
      'utf8',
    )
    const ref = await ModelRuntime.create({ modelsPath: join(authDir, 'ref-models.json'), refreshOnCreate: false, authPath: join(authDir, 'auth.json') })
    const refModel = ref.getModels('ref').find((m) => m.id === 'remote-only')

    const rt = await newRuntime()
    const { source } = memoryTaijiExtraSource({ entry: { id: OPENDESIGN.id, models: [{ id: 'remote-only' }], removeModels: templateIds } })
    const plan = planOrFail({ id: SUFFIX_ID, instanceOf: OPENDESIGN.id, apiKey: 'sk-test' }, source)
    rt.registerProvider(plan.id, plan.config)
    expect(rt.getError()).toBeFalsy()

    const models = rt.getModels(plan.id)
    expect(models.map((m) => m.id)).toEqual(['remote-only'])
    expect(comparable(models[0])).toEqual(comparable(refModel))
  })

  it('附加段实例带存量 baseUrl 键：组合后每条模型 baseUrl = 模板定义端点（实例侧无端点改写，2026-12-04 设计修订）', async () => {
    const rt = await newRuntime()
    const plan = planOrFail(
      { id: SUFFIX_ID, instanceOf: OPENDESIGN.id, apiKey: 'sk-test', baseUrl: 'https://gw.example.com/v1' } as ProviderInstance,
      memoryTaijiExtraSource().source,
    )
    rt.registerProvider(plan.id, plan.config)
    expect(new Set(rt.getModels(plan.id).map((m) => m.baseUrl))).toEqual(new Set([OPENDESIGN.baseUrl]))
    expect(rt.getProvider(plan.id)?.baseUrl).toBe(OPENDESIGN.baseUrl)
  })

  it('refreshModels 钩子：域缓存重写 → pi refresh 后可见集更新；读失败 → 不发布（回落注册期清单）；恢复后重新发布', async () => {
    const { source, state } = memoryTaijiExtraSource()
    const plan = planOrFail({ id: SUFFIX_ID, instanceOf: OPENDESIGN.id, apiKey: 'sk-test' }, source)
    const rt = await newRuntime()
    rt.registerProvider(plan.id, plan.config)
    expectVisibleIds(rt, plan.id, templateIds)

    state.entry = { id: OPENDESIGN.id, models: [{ id: 'remote-only' }], removeModels: [templateIds[0]] }
    await rt.refresh({ allowNetwork: false })
    const refreshedIds = [...templateIds.slice(1), 'remote-only']
    expectVisibleIds(rt, plan.id, refreshedIds)

    // 读失败：钩子返回 undefined = 本次不发布新列表。pi 的 ModelRuntime.refresh 每次先
    // rebuildProviders（组合闭包重建，上一轮钩子发布的清单不跨 rebuild 存活），所以此刻
    // 留下的是**注册期**清单（纯模板）——undefined 的语义是「不发布」，不是「冻结上一轮」。
    state.status = 'degraded'
    await rt.refresh({ allowNetwork: false })
    expectVisibleIds(rt, plan.id, templateIds)

    // 域缓存恢复 → 下一轮刷新即重新发布合并集
    state.status = 'ok'
    await rt.refresh({ allowNetwork: false })
    expectVisibleIds(rt, plan.id, refreshedIds)
  })
})

/**
 * 同 id 撞名合成优先级（R3 / R-e，真 ModelRuntime 锁 pi 实装序，不新增判定层）：
 * 手工编辑态下 models.json 可与实例同 id 双定义。pi 的既有合成序 = extension 注册
 * config 覆盖 models.json config（applyExtension 的 models 整体替换 + configuredApiKey），
 * stored credential（auth.json）覆盖两者（resolve.js stored 短路）。
 */
describe('同 id 撞名合成优先级（R3：extension > models.json，stored > 两者）', () => {
  const COLLIDE_ID = `${BASE}-2`
  const MANUAL_MODEL = 'manual-only-model'
  const MODELS_JSON_KEY = 'models-json-key'
  const INSTANCE_KEY = 'instance-key'
  const STORED_KEY = 'stored-key'

  function collisionModelsFile(): string {
    const modelsPath = join(authDir, 'collision-models.json')
    writeFileSync(modelsPath, JSON.stringify({
      providers: {
        [COLLIDE_ID]: {
          name: 'Manual Collision',
          baseUrl: 'https://manual.example/v1',
          api: 'openai-completions',
          apiKey: MODELS_JSON_KEY,
          models: [{
            id: MANUAL_MODEL,
            name: 'Manual Only',
            api: 'openai-completions',
            baseUrl: 'https://manual.example/v1',
            input: ['text'],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            reasoning: false,
            contextWindow: 1024,
            maxTokens: 128,
          }],
        },
      },
    }), 'utf8')
    return modelsPath
  }

  function collisionAuthFile(): string {
    return join(authDir, 'collision-auth.json')
  }

  it('注册实例 config 覆盖 models.json 同 id 定义：模型集整体替换 + 实例 apiKey 胜出', async () => {
    const modelsPath = collisionModelsFile()
    const rt = await ModelRuntime.create({ modelsPath, refreshOnCreate: false, authPath: collisionAuthFile() })
    // 前置自证：models.json 条目在注册前生效（否则后置断言恒真）
    expect(rt.getModels(COLLIDE_ID).map(model => model.id)).toEqual([MANUAL_MODEL])
    const plan = planOrFail({ id: COLLIDE_ID, instanceOf: BASE, apiKey: INSTANCE_KEY }, null)
    rt.registerProvider(plan.id, plan.config)
    expectVisibleIds(rt, COLLIDE_ID, baseModelIds())
    expect(rt.getRegisteredProviderConfig(COLLIDE_ID)?.apiKey).toBe(INSTANCE_KEY)
    const auth = await rt.getAuth(COLLIDE_ID)
    expect(auth?.auth.apiKey).toBe(INSTANCE_KEY)
  })

  it('stored credential（auth.json）覆盖 extension 注册 apiKey 与 models.json apiKey', async () => {
    const modelsPath = collisionModelsFile()
    const authPath = collisionAuthFile()
    writeFileSync(authPath, JSON.stringify({ [COLLIDE_ID]: { type: 'api_key', key: STORED_KEY } }), 'utf8')
    const rt = await ModelRuntime.create({ modelsPath, refreshOnCreate: false, authPath })
    const plan = planOrFail({ id: COLLIDE_ID, instanceOf: BASE, apiKey: INSTANCE_KEY }, null)
    rt.registerProvider(plan.id, plan.config)
    const auth = await rt.getAuth(COLLIDE_ID)
    expect(auth?.auth.apiKey).toBe(STORED_KEY)
    expect(auth?.source).toBe('stored credential')
  })
})

// ─────────────────────────────────────────────────────────────────────
// 显式携带的完整性（修剪轮 provider-instances-r2）：composeModelProvider 按 providerId
// 查内置 provider 作 base，后缀 id 查不到——classify / generateImages 只挂在 base 上。桥的
// 携带（classifiers / images 委托 + 图像 / 分类器模型）在真 runtime 上是否成立，只能对实装
// 断言。端点语义（2026-12-04 设计修订）：实例不携带端点覆盖，显式清单条目自带 base 定义
// 端点，请求端点 = base 定义端点、凭据 = 实例凭据。
// ─────────────────────────────────────────────────────────────────────

/** 唯一同时带 classify 与 generateImages 的内置 provider。 */
const OPENROUTER = 'openrouter'
/** openrouter 内置定义的请求端点前缀（模型级两段路径，provider 定义层值）。 */
const OPENROUTER_ENDPOINT_PREFIX = 'https://openrouter.ai/api'

describe('后缀实例：base 操作能力携带与端点透传（显式携带，真 ModelRuntime）', () => {
  it('openrouter-2：classify / generateImages 在册；图像 / 分类器模型可见；对话模型 id 集 = base', async () => {
    const rt = await newRuntime()
    const plan = planOrFail({ id: `${OPENROUTER}-2`, instanceOf: OPENROUTER, apiKey: 'k' })
    rt.registerProvider(plan.id, plan.config)
    expect(rt.getError()).toBeFalsy()
    const instance = rt.getProvider(plan.id)
    expect(typeof instance?.classify).toBe('function')
    expect(typeof instance?.generateImages).toBe('function')
    expect(typeof rt.getProvider(OPENROUTER)?.classify).toBe('function')
    expect(rt.getModelsOfType('image', plan.id)).toHaveLength(getBuiltinImageModels(OPENROUTER).length)
    expect(rt.getModelsOfType('classifier', plan.id)).toHaveLength(getBuiltinClassifierModels(OPENROUTER).length)
    expect(rt.getModels(plan.id).map((m) => m.id)).toEqual(rt.getModels(OPENROUTER).map((m) => m.id))
  })

  it('classify 与 generateImages 经委托打到 base 定义端点并带实例凭据（fetch 桩捕获请求；存量 baseUrl 键剥除后端点不随实例变）', async () => {
    const rt = await newRuntime()
    const plan = planOrFail(
      { id: `${OPENROUTER}-2`, instanceOf: OPENROUTER, apiKey: 'GATEWAY-KEY', baseUrl: 'https://gw.example.invalid/v1' } as ProviderInstance,
    )
    rt.registerProvider(plan.id, plan.config)
    const seen: Array<{ url: string; authorization: string | null }> = []
    const realFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      seen.push({ url: request.url, authorization: request.headers.get('authorization') })
      return new Response(JSON.stringify({ error: { message: 'stub' } }), {
        status: 500,
        headers: { 'content-type': 'application/json' },
      })
    }) as typeof fetch
    try {
      const classifier = rt.getModelsOfType('classifier', plan.id)[0]
      const image = rt.getModelsOfType('image', plan.id)[0]
      if (!classifier || !image) throw new Error('operation models missing on the instance')
      const classified = await rt.classify(classifier, {
        state: {},
        questions: { q: { type: 'bool', instructions: 'is it spam?', criteria: { true: 'spam', false: 'ham' } } },
      })
      const images = await rt.generateImages(image, { input: [{ type: 'text', text: 'a cat' }] })
      expect(seen.length).toBeGreaterThan(0)
      for (const request of seen) {
        expect(request.url.startsWith(OPENROUTER_ENDPOINT_PREFIX)).toBe(true)
        expect(request.url.startsWith('https://gw.example.invalid/v1')).toBe(false)
        expect(request.authorization).toBe('Bearer GATEWAY-KEY')
      }
      // 桩返回 500：操作以 error 结果收场（不 reject），证明请求确实发出并被实现处理
      expect(classified.stopReason).toBe('error')
      expect(images.stopReason).toBe('error')
    } finally {
      globalThis.fetch = realFetch
    }
  })

  it('后缀实例端点 = base 定义端点（含图像 / 分类器，provider 级无实例端点）；钩子刷新后保持', async () => {
    const rt = await newRuntime()
    const plan = planOrFail({ id: `${OPENROUTER}-3`, instanceOf: OPENROUTER, apiKey: 'GATEWAY-KEY' })
    rt.registerProvider(plan.id, plan.config)
    const endpointsOf = () => new Set(rt.getProvider(plan.id)?.getAllModels?.().map((m) => m.baseUrl))
    const baseEndpoints = new Set(rt.getProvider(OPENROUTER)?.getAllModels?.().map((m) => m.baseUrl))
    expect(endpointsOf()).toEqual(baseEndpoints)
    expect(rt.getProvider(plan.id)?.baseUrl).toBeUndefined()
    await rt.refresh({ allowNetwork: false })
    expect(endpointsOf()).toEqual(baseEndpoints)
  })
})

/**
 * pi loader.js 的 pending 队列语义包一层真 ModelRuntime：bind 前 registerProvider 只入队；
 * flush（agent-session-services.js）逐条 try/catch 后直连注册表。calls 只记 bind 之后桥发起
 * 的调用。
 */
function pendingQueueRuntime(rt: ModelRuntime) {
  const pending: Array<{ id: string; config: ProviderConfig }> = []
  const calls: Array<{ op: 'register' | 'unregister'; id: string }> = []
  let bound = false
  const api = {
    registerProvider: (id: string, config: ProviderConfig): void => {
      if (!bound) {
        pending.push({ id, config })
        return
      }
      calls.push({ op: 'register', id })
      rt.registerProvider(id, config)
    },
    unregisterProvider: (id: string): void => {
      if (!bound) {
        const index = pending.findIndex((entry) => entry.id === id)
        if (index >= 0) pending.splice(index, 1)
        return
      }
      calls.push({ op: 'unregister', id })
      rt.unregisterProvider(id)
    },
    appendEntry: () => {},
    on: () => {},
  }
  return {
    pi: api as unknown as ExtensionAPI,
    calls,
    flush: (): string[] => {
      bound = true
      const diagnostics: string[] = []
      for (const { id, config } of pending.splice(0)) {
        try {
          api.registerProvider(id, config)
        } catch {
          diagnostics.push(id)
        }
      }
      calls.length = 0
      return diagnostics
    },
  }
}

/** 工厂期桥（真读盘）的 env 隔离：数据目录与 pi agent 目录各指 mkdtemp，用例后还原。 */
function useBridgeEnv(): { dataDir: () => string } {
  let dataDir = ''
  let savedDataDir: string | undefined
  let savedAgentDir: string | undefined
  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'instances-bridge-env-'))
    savedDataDir = process.env.TAIJI_AGENT_DATA_DIR
    savedAgentDir = process.env.PI_CODING_AGENT_DIR
    process.env.TAIJI_AGENT_DATA_DIR = dataDir
    process.env.PI_CODING_AGENT_DIR = join(dataDir, 'agent')
  })
  afterEach(() => {
    if (savedDataDir === undefined) delete process.env.TAIJI_AGENT_DATA_DIR
    else process.env.TAIJI_AGENT_DATA_DIR = savedDataDir
    if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = savedAgentDir
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })
  return { dataDir: () => dataDir }
}

describe('工厂期排队与对账确认（pi pending 队列 flush 语义，真 ModelRuntime）', () => {
  const env = useBridgeEnv()

  it('flush 期结构校验失败的实例：对账重试；pi 侧条件修复后（实例文件未动）注册成功，确认后对账零动作', async () => {
    const dataDir = env.dataDir()
    writeFileSync(
      join(dataDir, 'provider-instances.json'),
      JSON.stringify({
        version: 1,
        instances: [
          { id: `${BASE}-2`, instanceOf: BASE, apiKey: 'k-good' },
          { id: `${BASE}-3`, instanceOf: BASE, apiKey: 'k-bad' },
        ],
      }),
      'utf8',
    )
    // 结构错车辆 = models.json 侧：-3 的空条目缺 baseUrl/models 等必填键（2026-12-04 设计修订后
    // 桥不再产出会触发结构校验失败的清单——override 必填字段已按 base 目录折叠回填）。
    const modelsPath = join(dataDir, 'models.json')
    writeFileSync(modelsPath, JSON.stringify({ providers: { [`${BASE}-3`]: {} } }), 'utf8')
    const rt = await ModelRuntime.create({ modelsPath, refreshOnCreate: false, authPath: join(dataDir, 'auth.json') })
    const h = pendingQueueRuntime(rt)
    const bridge = injectProviderInstances(h.pi)
    if (bridge === null) throw new Error('instances bridge must be non-null under test env')

    // 装配链 flush：-3 组合期被 pi 拒绝，-2 入表；桥此时仍把两条记作排队
    expect(h.flush()).toEqual([`${BASE}-3`])
    expectVisibleIds(rt, `${BASE}-2`, baseModelIds())
    expect(rt.getModels(`${BASE}-3`)).toEqual([])

    // 对账 #1：-2 确认；-3 重试仍被拒 → 不入已注册集
    expect(bridge.reconcile()).toBe(true)
    expect(rt.getModels(`${BASE}-3`)).toEqual([])

    // pi 侧条件修复：models.json 给 -3 补齐必填键（实例文件未动）
    writeFileSync(
      modelsPath,
      JSON.stringify({
        providers: {
          [`${BASE}-3`]: { baseUrl: 'https://example.invalid', api: 'openai-completions', apiKey: 'models-json-key' },
        },
      }),
      'utf8',
    )
    await rt.refresh({ allowNetwork: false })
    expect(bridge.reconcile()).toBe(true)
    expectVisibleIds(rt, `${BASE}-3`, baseModelIds())

    h.calls.length = 0
    expect(bridge.reconcile()).toBe(false)
    expect(h.calls).toEqual([])
  })
})

describe('同 id 首实例：凭据覆写进入共享注册项，模型集由 pi 自身提供（真桥 × 真 ModelRuntime；端点随 provider 定义）', () => {
  const env = useBridgeEnv()
  const endpointsOf = (rt: ModelRuntime, providerId: string) => [...new Set(rt.getModels(providerId).map((m) => m.baseUrl))]
  const baseEndpoints = () => [...new Set(getBuiltinModels(BASE).map((m) => m.baseUrl))]
  const writeInstance = (dataDir: string, instances: Array<Record<string, unknown>>) =>
    writeFileSync(join(dataDir, 'provider-instances.json'), JSON.stringify({ version: 1, instances }), 'utf8')

  async function start(dataDir: string) {
    const rt = await newRuntime()
    const h = pendingQueueRuntime(rt)
    // index.ts 的工厂期顺序：实例注册是工厂期唯一注册职责（目录投喂已删除）
    const instancesBridge = injectProviderInstances(h.pi)
    if (instancesBridge === null) throw new Error('bridge must be non-null under test env')
    expect(h.flush()).toEqual([])
    return { rt, instancesBridge }
  }

  it('同 id 首实例（凭据覆写）：模型集随 pi 内置定义、端点 = base 定义端点（存量 baseUrl 键剥除）', async () => {
    const dataDir = env.dataDir()
    writeInstance(dataDir, [{ id: BASE, instanceOf: BASE, apiKey: 'K', baseUrl: 'https://gw.example.invalid/v1' }])
    const { rt } = await start(dataDir)

    expect(endpointsOf(rt, BASE)).toEqual(baseEndpoints())
    expectVisibleIds(rt, BASE, baseModelIds())
    expect(rt.getRegisteredProviderConfig(BASE)).toMatchObject({ apiKey: 'K' })
    expect(rt.getRegisteredProviderConfig(BASE)?.baseUrl).toBeUndefined()
    // pi 自身的注册表刷新：同 id 形态无 refreshModels 钩子可挂，模型集与端点保持 base 定义值
    await rt.refresh({ allowNetwork: false })
    expect(endpointsOf(rt, BASE)).toEqual(baseEndpoints())
  })

  it('对账：同 id 实例重建后凭据更新（端点保持 base 定义值）；实例移除后定义回到 pi 内置', async () => {
    const dataDir = env.dataDir()
    writeInstance(dataDir, [{ id: BASE, instanceOf: BASE, apiKey: 'K' }])
    const { rt, instancesBridge } = await start(dataDir)

    // 对账确认排队
    expect(instancesBridge.reconcile()).toBe(true)
    expect(endpointsOf(rt, BASE)).toEqual(baseEndpoints())

    // 改 key：实例侧 unregister + 重注册（模型集由 pi 内置定义提供）
    writeInstance(dataDir, [{ id: BASE, instanceOf: BASE, apiKey: 'K2' }])
    expect(instancesBridge.reconcile()).toBe(true)
    expect(endpointsOf(rt, BASE)).toEqual(baseEndpoints())
    expectVisibleIds(rt, BASE, baseModelIds())
    expect(rt.getRegisteredProviderConfig(BASE)).toMatchObject({ apiKey: 'K2' })

    // 移除实例：定义回到 pi 内置（无注册面配置、端点为 base 定义值）
    writeInstance(dataDir, [])
    expect(instancesBridge.reconcile()).toBe(true)
    expectVisibleIds(rt, BASE, baseModelIds())
    expect(endpointsOf(rt, BASE)).toEqual(baseEndpoints())
    expect(rt.getRegisteredProviderConfig(BASE)?.apiKey).toBeUndefined()
  })
})

// ─────────────────────────────────────────────────────────────────────
// G1 多账号共存的凭据生效面（修剪轮 provider-instances-r2）：存储面（文件里两实例凭据字段
// 各自独立）与可见性面（model.list 含实例模型）都不碰「pi 最终用哪把 key」——桥若把同 base
// 的两个实例注册成同一把 key，那两面的 case 照样全绿。这里对实装断言两层：ModelRuntime 的
// 凭据解析（getAuth）与请求出线时携带的 key（fetch 桩，零 token）。
// ─────────────────────────────────────────────────────────────────────

describe('G1 多账号共存：同 base 两实例凭据在生效面互异（真桥读盘 × 真 ModelRuntime）', () => {
  const env = useBridgeEnv()
  const SUFFIX_ID = `${BASE}-2`
  const KEY_A = 'sk-instance-a-G1'
  const KEY_B = 'sk-instance-b-G1'
  const firstModelId = () => baseModelIds()[0]

  /** 真装配：实例桥读盘 → pending 队列 flush 入注册表 → session_start 对账确认。凭据路径落在本用例的数据目录。 */
  async function start(instances: Array<Record<string, unknown>>) {
    const dataDir = env.dataDir()
    writeFileSync(join(dataDir, 'provider-instances.json'), JSON.stringify({ version: 1, instances }), 'utf8')
    const authPath = join(dataDir, 'auth.json')
    const rt = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false, authPath })
    const h = pendingQueueRuntime(rt)
    const bridge = injectProviderInstances(h.pi)
    if (bridge === null) throw new Error('instances bridge must be non-null under test env')
    expect(h.flush()).toEqual([])
    expect(bridge.reconcile()).toBe(true)
    return { dataDir, rt, bridge, authPath }
  }

  it('pi 对两个实例 id 各解析出自己的 key；改其中一个实例的 key 不串到另一个；auth.json 零写入', async () => {
    const { rt, bridge, authPath } = await start([
      { id: BASE, instanceOf: BASE, apiKey: KEY_A },
      { id: SUFFIX_ID, instanceOf: BASE, apiKey: KEY_B },
    ])
    expectVisibleIds(rt, BASE, baseModelIds())
    expectVisibleIds(rt, SUFFIX_ID, baseModelIds())
    expect((await rt.getAuth(BASE))?.auth.apiKey).toBe(KEY_A)
    expect((await rt.getAuth(SUFFIX_ID))?.auth.apiKey).toBe(KEY_B)
    // 实例凭据唯一落点是实例文件：pi 的 auth.json 不出现任何实例条目
    expect(existsSync(authPath) ? readFileSync(authPath, 'utf8') : '').not.toMatch(/sk-instance/)

    // 改后缀实例的 key：只有它换 key，同 base 的另一把不变（不同 api key 共存，不再静默覆盖）
    const dataDir = env.dataDir()
    writeFileSync(
      join(dataDir, 'provider-instances.json'),
      JSON.stringify({ version: 1, instances: [{ id: BASE, instanceOf: BASE, apiKey: KEY_A }, { id: SUFFIX_ID, instanceOf: BASE, apiKey: 'sk-instance-b-rotated' }] }),
      'utf8',
    )
    expect(bridge.reconcile()).toBe(true)
    expect((await rt.getAuth(SUFFIX_ID))?.auth.apiKey).toBe('sk-instance-b-rotated')
    expect((await rt.getAuth(BASE))?.auth.apiKey).toBe(KEY_A)
  })

  it('请求出线：两个实例各发一次请求，携带的 key 各是各的（fetch 桩捕获请求头，零 token）', async () => {
    const { rt } = await start([
      { id: BASE, instanceOf: BASE, apiKey: KEY_A },
      { id: SUFFIX_ID, instanceOf: BASE, apiKey: KEY_B },
    ])
    const seenHeaders: string[] = []
    const realFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      seenHeaders.push(JSON.stringify([...request.headers.entries()]))
      return new Response(JSON.stringify({ error: { message: 'stub' } }), {
        status: 500,
        headers: { 'content-type': 'application/json' },
      })
    }) as typeof fetch
    try {
      for (const [providerId, ownKey, otherKey] of [[BASE, KEY_A, KEY_B], [SUFFIX_ID, KEY_B, KEY_A]] as const) {
        const model = rt.getModel(providerId, firstModelId())
        if (!model) throw new Error(`model ${firstModelId()} missing on ${providerId}`)
        const sent = await rt.streamSimple(model, { messages: [{ role: 'user', content: 'ping', timestamp: Date.now() }] }, {}).result()
        // 桩返回 500：请求确实发出并被实现处理（不是凭据缺失的本地拒绝）
        expect(sent.stopReason).toBe('error')
        expect(seenHeaders).toHaveLength(1)
        expect(seenHeaders[0]).toContain(ownKey)
        expect(seenHeaders[0]).not.toContain(otherKey)
        seenHeaders.length = 0
      }
    } finally {
      globalThis.fetch = realFetch
    }
  })
})

// ─────────────────────────────────────────────────────────────────────
// 损坏态收敛：provider-instances.json 损坏后 runtime
// 读侧降级为空实例集（设置页「修复前实例不可见」）。对账拍若保留上一份注册集，新会话加载后
// pi 仍暴露实例模型并沿用上次读到的凭据——设置页说不可见、实际可用。这里对实装断言：对账拍
// 读到损坏 / 不可读 → pi 注册面收敛到空（模型集与凭据解析都不再可用）；文件修复后的下一次
// 对账重灌。
// ─────────────────────────────────────────────────────────────────────

describe('损坏态收敛：对账拍文件损坏 / 不可读 → pi 注册面撤销实例（与 runtime 读侧同一裁决），修复后重灌', () => {
  const env = useBridgeEnv()
  const SUFFIX_ID = `${BASE}-2`
  const instanceFile = () => join(env.dataDir(), 'provider-instances.json')
  const writeInstances = (apiKey: string) =>
    writeFileSync(instanceFile(), JSON.stringify({ version: 1, instances: [{ id: SUFFIX_ID, instanceOf: BASE, apiKey }] }), 'utf8')

  /** 真装配到「实例在册可用」：工厂期读盘 → pending flush 入表 → 对账确认。 */
  async function startWithInstance() {
    writeInstances('sk-before-corrupt')
    const rt = await newRuntime()
    const h = pendingQueueRuntime(rt)
    const bridge = injectProviderInstances(h.pi)
    if (bridge === null) throw new Error('instances bridge must be non-null under test env')
    expect(h.flush()).toEqual([])
    expect(bridge.reconcile()).toBe(true)
    expectVisibleIds(rt, SUFFIX_ID, baseModelIds())
    expect((await rt.getAuth(SUFFIX_ID))?.auth.apiKey).toBe('sk-before-corrupt')
    return { rt, bridge }
  }

  it('对账拍非法 JSON：实例模型与凭据从注册面撤下；文件未修复的下一拍零动作；修复后重灌', async () => {
    const { rt, bridge } = await startWithInstance()
    writeFileSync(instanceFile(), '{truncated', 'utf8')
    expect(bridge.reconcile()).toBe(true)
    expect(rt.getModels(SUFFIX_ID)).toEqual([])
    expect((await rt.getAuth(SUFFIX_ID))?.auth?.apiKey).toBeUndefined()

    expect(bridge.reconcile()).toBe(false)
    expect(rt.getModels(SUFFIX_ID)).toEqual([])

    writeInstances('sk-after-repair')
    expect(bridge.reconcile()).toBe(true)
    expectVisibleIds(rt, SUFFIX_ID, baseModelIds())
    expect((await rt.getAuth(SUFFIX_ID))?.auth.apiKey).toBe('sk-after-repair')
  })

  it('对账拍路径不可读（目录占位）：同样撤销；恢复为普通文件后重灌', async () => {
    const { rt, bridge } = await startWithInstance()
    rmSync(instanceFile(), { force: true })
    mkdirSync(instanceFile())
    expect(bridge.reconcile()).toBe(true)
    expect(rt.getModels(SUFFIX_ID)).toEqual([])
    expect((await rt.getAuth(SUFFIX_ID))?.auth?.apiKey).toBeUndefined()

    rmdirSync(instanceFile())
    writeInstances('sk-after-repair')
    expect(bridge.reconcile()).toBe(true)
    expectVisibleIds(rt, SUFFIX_ID, baseModelIds())
  })

  it('工厂期即损坏：零注册，对账拍仍损坏时零动作（返回 false）', async () => {
    writeFileSync(instanceFile(), '{truncated', 'utf8')
    const rt = await newRuntime()
    const h = pendingQueueRuntime(rt)
    const bridge = injectProviderInstances(h.pi)
    if (bridge === null) throw new Error('instances bridge must be non-null under test env')
    expect(h.flush()).toEqual([])
    expect(h.calls).toEqual([])
    expect(bridge.reconcile()).toBe(false)
    expect(rt.getModels(SUFFIX_ID)).toEqual([])
  })
})
