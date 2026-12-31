/**
 * workflow-model-display 纯函数测试 bundle（原 workflow-model-display.test.ts）。
 *
 * 运行：cd packages/renderer && npx vitest run src/components/panel/workflow-next/__tests__/workflow-next-modules-bundle.test.ts
 */
import { describe, it, expect } from 'vitest'

// ======== 来源：workflow-model-display.test.ts ========
// run 级生效模型优先级、思考等级派生（显式值 / 目录最高可用档 / 目录未知回落）、
// 模型 + 思考文本拼接。重名标识符处置：无（与 dag-layout 节零交集）。

import type { ProviderInfo } from '@taiji/shared'
import {
  effectiveRunModel,
  formatModelWithThinking,
  formatThinkingText,
  modelRefText,
  thinkingDisplayOf,
} from '../workflow-model-display'
import { makeRunView } from './workflow-next-fixtures'

const t = (key: string): string => {
  const table: Record<string, string> = {
    'composable.thinkingLevel.off': '关',
    'composable.thinkingLevel.low': '低',
    'composable.thinkingLevel.high': '高',
    'panel.workflowNext.thinkingDefault': '默认',
  }
  return table[key] ?? key
}

type ProviderSpec = {
  id: string
  enabled?: boolean
  models: Array<{ id: string; supportedLevels?: string[] }>
}

function makeProviders(specs: ProviderSpec[]): ProviderInfo[] {
  return specs.map((spec) => ({
    id: spec.id as ProviderInfo['id'],
    name: spec.id,
    apiKeySet: true,
    status: 'connected',
    ...(spec.enabled === undefined ? {} : { enabled: spec.enabled }),
    models: spec.models,
  }))
}

const PROVIDERS = makeProviders([
  {
    id: 'acme',
    models: [
      { id: 'm-high', supportedLevels: ['off', 'low', 'high'] },
      { id: 'm-empty', supportedLevels: [] },
      { id: 'm-off', supportedLevels: ['off'] },
    ],
  },
  { id: 'disabled', enabled: false, models: [{ id: 'm1', supportedLevels: ['off', 'high'] }] },
])

describe('effectiveRunModel', () => {
  it('优先级：modelOverride > spec.initialModel > 最高 stepIndex 的 step.model', () => {
    const override = { provider: 'acme', modelId: 'override', thinkingLevel: 'high' }
    const initial = { provider: 'acme', modelId: 'initial' }
    const lastStepModel = { provider: 'acme', modelId: 'step-last' }
    const view = makeRunView({
      modelOverride: override,
      spec: { args: {}, workspace: '/tmp/w', initialModel: initial },
      steps: [
        {
          stepIndex: 0, kind: 'agent', attempt: 1, name: 'a', inputHash: 'h0',
          status: 'done', startedAt: 0, settledAt: 1, model: lastStepModel,
        },
      ],
    })
    expect(effectiveRunModel(view)).toEqual(override)
    expect(effectiveRunModel({ ...view, modelOverride: undefined })).toEqual(initial)
    expect(effectiveRunModel({ ...view, modelOverride: undefined, spec: { args: {}, workspace: '/tmp/w' } }))
      .toEqual(lastStepModel)
  })

  it('steps 取最高 stepIndex（不依赖数组末位）；无任何来源返回 undefined', () => {
    const view = makeRunView({
      modelOverride: undefined,
      spec: { args: {}, workspace: '/tmp/w' },
      steps: [
        {
          stepIndex: 7, kind: 'agent', attempt: 2, name: 'late', inputHash: 'h7',
          status: 'done', startedAt: 0, settledAt: 1, model: { provider: 'acme', modelId: 'm-late' },
        },
        {
          stepIndex: 2, kind: 'effect', attempt: 1, name: 'early', inputHash: 'h2',
          status: 'done', startedAt: 0, settledAt: 1, model: { provider: 'acme', modelId: 'm-early' },
        },
      ],
    })
    expect(effectiveRunModel(view)).toEqual({ provider: 'acme', modelId: 'm-late' })

    const empty = makeRunView({
      modelOverride: undefined,
      spec: { args: {}, workspace: '/tmp/w' },
      steps: [],
    })
    expect(effectiveRunModel(empty)).toBeUndefined()
  })
})

describe('modelRefText / thinkingDisplayOf', () => {
  it('modelRefText = provider/modelId', () => {
    expect(modelRefText({ provider: 'acme', modelId: 'm1' })).toBe('acme/m1')
  })

  it('显式 thinkingLevel 直读（即使目录有不同支持集）', () => {
    expect(thinkingDisplayOf({ provider: 'acme', modelId: 'm-high', thinkingLevel: 'low' }, PROVIDERS))
      .toBe('low')
  })

  it('缺省时按目录 supportedLevels 取最高可用档；空支持集按默认五档取 high', () => {
    expect(thinkingDisplayOf({ provider: 'acme', modelId: 'm-high' }, PROVIDERS)).toBe('high')
    expect(thinkingDisplayOf({ provider: 'acme', modelId: 'm-off' }, PROVIDERS)).toBe('off')
    expect(thinkingDisplayOf({ provider: 'acme', modelId: 'm-empty' }, PROVIDERS)).toBe('high')
  })

  it('目录未知（provider/model 不在、provider disabled、providers 空）→ undefined', () => {
    expect(thinkingDisplayOf({ provider: 'acme', modelId: 'missing' }, PROVIDERS)).toBeUndefined()
    expect(thinkingDisplayOf({ provider: 'disabled', modelId: 'm1' }, PROVIDERS)).toBeUndefined()
    expect(thinkingDisplayOf({ provider: 'acme', modelId: 'm-high' }, [])).toBeUndefined()
  })
})

describe('formatThinkingText / formatModelWithThinking', () => {
  it('合法档位翻译 label + (level)；非法值原样返回', () => {
    expect(formatThinkingText('high', t)).toBe('高 (high)')
    expect(formatThinkingText('off', t)).toBe('关 (off)')
    expect(formatThinkingText('custom-level', t)).toBe('custom-level')
  })

  it('模型 + 思考：显式值 / 目录派生最高档 / 目录未知回落「默认」（不留空）', () => {
    expect(formatModelWithThinking({ provider: 'acme', modelId: 'm1', thinkingLevel: 'high' }, [], t))
      .toBe('acme/m1 · 高 (high)')
    expect(formatModelWithThinking({ provider: 'acme', modelId: 'm-high' }, PROVIDERS, t))
      .toBe('acme/m-high · 高 (high)')
    expect(formatModelWithThinking({ provider: 'ghost', modelId: 'unknown' }, PROVIDERS, t))
      .toBe('ghost/unknown · 默认')
    expect(formatModelWithThinking({ provider: 'ghost', modelId: 'unknown' }, [], t))
      .toBe('ghost/unknown · 默认')
  })
})
