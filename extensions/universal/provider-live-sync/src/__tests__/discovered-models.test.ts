/**
 * 实例 `discoveredModels`（官网端点直拉落盘的实例增量）注册计划纯映射测试（零 fs / 零网络）。
 *
 * 断言：toRegistrationPlan 把 discoveredModels 完整模型定义并入 config.models 与
 * refreshModels 钩子返回值（同 id base 优先、模型级 baseUrl 保留、存储标记不外泄）；
 * 同 id 无 override 继承形态在携带 discoveredModels 时转为自洽显式清单（base 模型不丢）。
 */
import { describe, it, expect } from 'vitest'
import { toRegistrationPlan, type ProviderInstance } from '../instances-bridge.ts'

const NEW_MODEL = {
  id: 'ds-extra-fresh-1',
  name: 'DS Extra Fresh 1',
  api: 'openai-completions',
  baseUrl: 'https://api.deepseek.com',
  contextWindow: 500_000,
  reasoning: true,
  input: ['text'],
  userLocked: true,
  discoveredFromCatalog: true,
}

describe('toRegistrationPlan 并入实例 discoveredModels', () => {
  it('后缀实例：并入初始 config.models 与 refreshModels 钩子结果，保留模型级 baseUrl 且不泄存储标记', async () => {
    const inst: ProviderInstance = { id: 'deepseek-2', instanceOf: 'deepseek', apiKey: 'sk-x', discoveredModels: [NEW_MODEL] }
    const r = toRegistrationPlan(inst, null)
    expect(r.status).toBe('ok')
    if (r.status !== 'ok') return
    const models = r.plan.config.models ?? []
    expect(models.some(m => m.id === NEW_MODEL.id)).toBe(true)
    const found = models.find(m => m.id === NEW_MODEL.id)
    expect(found?.baseUrl).toBe('https://api.deepseek.com')
    expect(found && 'userLocked' in found).toBe(false)
    expect(found && 'discoveredFromCatalog' in found).toBe(false)
    // 原有 base 模型未被顶掉
    expect(models.some(m => m.id === 'deepseek-v4-pro')).toBe(true)

    const hook = r.plan.config.refreshModels
    expect(hook).toBeTypeOf('function')
    if (hook) {
      const refreshed = await hook({} as Parameters<typeof hook>[0])
      expect(refreshed?.some(m => m.id === NEW_MODEL.id)).toBe(true)
    }
  })

  it('同 id 实例：discoveredModels 非空时转显式清单（base 模型保留），同 id 冲突 base 定义优先', () => {
    const inst: ProviderInstance = {
      id: 'deepseek',
      instanceOf: 'deepseek',
      apiKey: 'sk-x',
      discoveredModels: [
        NEW_MODEL,
        { ...NEW_MODEL, id: 'deepseek-v4-pro', name: 'SHOULD_NOT_OVERWRITE_BASE' },
      ],
    }
    const r = toRegistrationPlan(inst, null)
    expect(r.status).toBe('ok')
    if (r.status !== 'ok') return
    const models = r.plan.config.models ?? []
    expect(models.some(m => m.id === NEW_MODEL.id)).toBe(true)
    const collided = models.find(m => m.id === 'deepseek-v4-pro')
    expect(collided?.name).not.toBe('SHOULD_NOT_OVERWRITE_BASE')
  })

  it('未携带 discoveredModels 的同 id 实例保持原继承语义（config.models 仍为 undefined 省略）', () => {
    const inst: ProviderInstance = { id: 'deepseek', instanceOf: 'deepseek', apiKey: 'sk-x' }
    const r = toRegistrationPlan(inst, null)
    expect(r.status).toBe('ok')
    if (r.status !== 'ok') return
    expect(r.plan.config.models).toBeUndefined()
  })
})
