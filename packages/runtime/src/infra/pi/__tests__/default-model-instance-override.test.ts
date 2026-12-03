/**
 * default-model-instance-override.test（provider-instances 设计；修剪轮 provider-instances-r2）。
 *
 * 断言面：默认模型有效性裁定对实例的「有效模型集」与「可用凭据」两条读侧判据——
 * - 显式 models override 存在即整表覆盖：default 指向 override 条目时原样存活（不 auto-fix
 *   改写 settings.json），指向 override 之外的 base 模型时按 override 首项 auto-fix；
 * - command 形态（`!` 前缀）凭据的实例按无凭据处置（与 listProviders、pi 侧实例桥读侧拒绝
 *   同一结论）：不裁定，走 fallback。
 *
 * 环境：models/settings 路径重定向到 mkdtemp（fs-guard 白名单内）；实例清单经
 * initProviderInstancesReader 注入（生产组合根同款装配形态）。
 *
 * 真文件系统协作（mkdtemp）：入真文件系统协作测试池（TAIJI_TEST_INTEGRATION=1 真跑）。
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ProviderInstance } from '@taiji/shared'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import builtinData from '../../../generated/builtin-providers.json'
import { findValidDefaultModel, getDefaultModel, initProviderInstancesReader, setModelsPath } from '../pi-provider-store.js'
import { invalidateSettingsCache, readSettings, setSettingsPath } from '../pi-settings-store.js'

let dir: string
let agentDir: string

const anthropicBaseModelIds: string[] = (builtinData.providers as Array<{ id: string; models: Array<{ id: string }> }>)
  .find(p => p.id === 'anthropic')?.models.map(m => m.id) ?? []

function writeSettings(defaultProvider?: string, defaultModel?: string): void {
  const s: Record<string, unknown> = {}
  if (defaultProvider) s.defaultProvider = defaultProvider
  if (defaultModel) s.defaultModel = defaultModel
  writeFileSync(join(agentDir, 'settings.json'), JSON.stringify(s, null, 2))
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'default-model-instance-'))
  agentDir = join(dir, 'agent')
  mkdirSync(agentDir, { recursive: true })
  process.env.TAIJI_AGENT_DATA_DIR = dir
  setModelsPath(join(agentDir, 'models.json'))
  setSettingsPath(join(agentDir, 'settings.json'))
  invalidateSettingsCache()
})

afterEach(() => {
  initProviderInstancesReader(undefined)
  delete process.env.TAIJI_AGENT_DATA_DIR
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

function injectInstances(instances: Array<{ id: string; instanceOf: string } & Partial<Omit<ProviderInstance, 'id' | 'instanceOf'>>>): void {
  initProviderInstancesReader({ listSync: () => instances as ProviderInstance[] })
}

describe('实例默认模型裁定：models override 读侧整表覆盖', () => {
  it('default 指向 override 条目 → 原样存活（wasFixed:false，settings 不被改写）', () => {
    injectInstances([{ id: 'anthropic-2', instanceOf: 'anthropic', apiKey: 'k', models: [{ id: 'only-model' }] }])
    writeSettings('anthropic-2', 'only-model')
    expect(findValidDefaultModel()).toEqual({ result: { provider: 'anthropic-2', modelId: 'only-model' }, wasFixed: false })
    expect(getDefaultModel()).toEqual({ provider: 'anthropic-2', modelId: 'only-model' })
    expect(readSettings().defaultModel).toBe('only-model')
  })

  it('default 指向 override 之外的 base 模型 → 按有效集（override）首项 auto-fix', () => {
    injectInstances([{ id: 'anthropic-2', instanceOf: 'anthropic', apiKey: 'k', models: [{ id: 'only-model' }] }])
    const baseOnly = anthropicBaseModelIds.find(id => id !== 'only-model')
    if (baseOnly === undefined) throw new Error('anthropic base snapshot unexpectedly empty')
    writeSettings('anthropic-2', baseOnly)
    const outcome = findValidDefaultModel()
    expect(outcome.result).toEqual({ provider: 'anthropic-2', modelId: 'only-model' })
    expect(outcome.wasFixed).toBe(true)
  })

  it('override 缺省：default 指向 base 模型原样存活（行为回归不变）', () => {
    injectInstances([{ id: 'anthropic-2', instanceOf: 'anthropic', apiKey: 'k' }])
    writeSettings('anthropic-2', anthropicBaseModelIds[0])
    expect(findValidDefaultModel()).toEqual({ result: { provider: 'anthropic-2', modelId: anthropicBaseModelIds[0] }, wasFixed: false })
  })
})

describe('实例默认模型裁定：command 形态凭据 = 无凭据', () => {
  it('! 前缀凭据的实例不裁定（pi 侧不注册，默认指向它时不冒充有效）', () => {
    injectInstances([{ id: 'anthropic-2', instanceOf: 'anthropic', apiKey: '!echo should-not-run' }])
    writeSettings('anthropic-2', anthropicBaseModelIds[0])
    const outcome = findValidDefaultModel()
    expect(outcome.result).toBeNull()
    expect(outcome.wasFixed).toBe(false)
    expect(readSettings().defaultModel).toBe(anthropicBaseModelIds[0])
  })
})
