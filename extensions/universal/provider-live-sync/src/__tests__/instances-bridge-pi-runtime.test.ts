/**
 * instances-bridge 注册面映射 × pi 实装组合行为（真 ModelRuntime，禁 mock pi——被测的
 * 正是实装组合语义）。锁定两条构造性事实（T2「实例模型集 = base 模型集」的单元层
 * 证据）：
 * - **同 id 实例**（models 真省略）→ pi 可见集 = base 内置集（C1-1 同 id 覆写继承）；
 * - **后缀实例**（桥映射显式携带 base 集）→ pi 可见集 = base 内置集；同文件一并钉死
 *   「后缀 id models 省略 = 空集」的实装探针事实（2026-12-02 实测）——它是桥显式携带
 *   base 集这一映射修正的依据，pi 升级若改变该语义，此处先红（对照
 *   pi-semantics-catalog-injection.test.ts 的探针角色）；
 * - **附加段实例**（instanceOf = taijiExtra 模板，pi 内置目录无此 provider）→ 可见集 =
 *   桥显式携带的「模板快照 ⊕ 远程元数据」清单；远程追加的残缺模型与 pi models.json 路
 *   对同一定义组合结果逐项一致；refreshModels 钩子在真 refresh 上更新可见集。
 *
 * runtime 装配与断言助手复用 pi-runtime-testkit（每用例独立 runtime：内存 ModelsStore
 * + 不发起网络刷新 + tmp 凭据路径）。
 */
import { describe, it, expect, afterAll } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ModelRuntime } from '@earendil-works/pi-coding-agent'
import { getBuiltinModels } from '@earendil-works/pi-ai/providers/all'
import type { ProviderInstance } from '../instances-bridge.ts'

import { toRegistrationPlan } from '../instances-bridge.ts'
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
  taijiExtra: Parameters<typeof toRegistrationPlan>[2] = null,
): RegistrationPlan {
  const result = toRegistrationPlan(instance, null, taijiExtra)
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
    expect(rt.getError()).toBeFalsy()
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

  it('实例网关 baseUrl：组合后每条模型 baseUrl = 网关（不只是 provider 级）', async () => {
    const rt = await newRuntime()
    const plan = planOrFail({ id: SUFFIX_ID, instanceOf: OPENDESIGN.id, apiKey: 'sk-test', baseUrl: 'https://gw.example.com/v1' }, memoryTaijiExtraSource().source)
    rt.registerProvider(plan.id, plan.config)
    expect(new Set(rt.getModels(plan.id).map((m) => m.baseUrl))).toEqual(new Set(['https://gw.example.com/v1']))
    expect(rt.getProvider(plan.id)?.baseUrl).toBe('https://gw.example.com/v1')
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
