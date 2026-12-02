/**
 * instances-bridge 注册面映射 × pi 实装组合行为（真 ModelRuntime，禁 mock pi——被测的
 * 正是实装组合语义）。锁定两条构造性事实（T2「实例模型集 = base 模型集」的单元层
 * 证据）：
 * - **同 id 实例**（models 真省略）→ pi 可见集 = base 内置集（C1-1 同 id 覆写继承）；
 * - **后缀实例**（桥映射显式携带 base 集）→ pi 可见集 = base 内置集；同文件一并钉死
 *   「后缀 id models 省略 = 空集」的实装探针事实（2026-12-02 实测）——它是桥显式携带
 *   base 集这一映射修正的依据，pi 升级若改变该语义，此处先红（对照
 *   pi-semantics-catalog-injection.test.ts 的探针角色）。
 *
 * runtime 装配与断言助手复用 pi-runtime-testkit（每用例独立 runtime：内存 ModelsStore
 * + 不发起网络刷新 + tmp 凭据路径）。
 */
import { describe, it, expect, afterAll } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ModelRuntime } from '@earendil-works/pi-coding-agent'
import { getBuiltinModels } from '@earendil-works/pi-ai/providers/all'
import type { ProviderInstance } from '../instances-bridge.ts'

import { toRegistrationPlan } from '../instances-bridge.ts'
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

function planOrFail(instance: ProviderInstance): RegistrationPlan {
  const result = toRegistrationPlan(instance, null)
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
