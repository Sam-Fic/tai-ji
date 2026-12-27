// trellis-case:case-b-settings-store-01
// W0 子开关 store / transport 面单测：乐观改 features[].enabled + 旧值回滚 + transport 参数 + reply 刷新。
import type { ExtensionInfo } from '@taiji/shared'
import { describe, expect, it, vi, beforeEach } from 'vitest'

vi.mock('../../../transport/api/request', () => ({ command: vi.fn() }))

import { command } from '../../../transport/api/request'
import * as extensionDomain from '../../../transport/api/domains/extension'
import { createSettingsStore } from '../settings-store'
import { getSettingsTransport, provideSettingsTransport } from '../transport'
import { makeFakeTransport } from './helpers/fake-transport'

const mockCommand = vi.mocked(command)

beforeEach(() => {
  mockCommand.mockReset()
})

const goalExt = (): ExtensionInfo =>
  ({
    name: '@zhushanwen/pi-goal',
    displayName: '@zhushanwen/pi-goal',
    dirName: 'goal',
    version: '1.0.0',
    description: 'd',
    path: '/x',
    enabled: true,
    source: 'built-in',
    layer: 'builtin',
    tier: 'feature',
    features: [
      { id: 'plan', label: 'Plan', enabled: true },
      { id: 'todo', label: 'Todo', enabled: false },
    ],
  }) as ExtensionInfo

describe('settings store setExtensionFeatureEnabled（乐观改 + 旧值）', () => {
  it('改 features[].enabled 并返回旧值（回滚用）', () => {
    const store = createSettingsStore()
    store.extensions.value = [goalExt()]
    const old = store.setExtensionFeatureEnabled('@zhushanwen/pi-goal', 'plan', false)
    expect(old).toBe(true)
    expect(store.extensions.value[0]!.features![0]!.enabled).toBe(false)
    // 未动其他 feature / 字段
    expect(store.extensions.value[0]!.features![1]!.enabled).toBe(false)
    expect(store.extensions.value[0]!.enabled).toBe(true)
  })

  it('找不到扩展或 feature → 返回 false（不抛）', () => {
    const store = createSettingsStore()
    store.extensions.value = [goalExt()]
    expect(store.setExtensionFeatureEnabled('nope', 'plan', false)).toBe(false)
    expect(store.setExtensionFeatureEnabled('@zhushanwen/pi-goal', 'nope', false)).toBe(false)
  })
})

describe('transport toggleExtensionFeature', () => {
  it('core transport api → command("extension.toggleFeature", { name, featureId, enabled })', async () => {
    mockCommand.mockResolvedValue({ extensions: [] })
    await extensionDomain.toggleFeature('@zhushanwen/pi-goal', 'plan', false)
    expect(mockCommand).toHaveBeenCalledWith('extension.toggleFeature', {
      name: '@zhushanwen/pi-goal',
      featureId: 'plan',
      enabled: false,
    })
  })

  it('settings transport 接口转发参数 {name, featureId, enabled}', async () => {
    const toggleExtensionFeature = vi.fn(async (_name: string, _featureId: string, _enabled: boolean) => ({
      extensions: [],
    }))
    provideSettingsTransport(makeFakeTransport({ toggleExtensionFeature }))
    await getSettingsTransport().toggleExtensionFeature('@zhushanwen/pi-goal', 'todo', true)
    expect(toggleExtensionFeature).toHaveBeenCalledWith('@zhushanwen/pi-goal', 'todo', true)
  })

  it('reply 刷新 store 后与事实一致（features[].enabled 跟随 reply）', async () => {
    const store = createSettingsStore()
    store.extensions.value = [goalExt()]
    const reply = {
      extensions: [
        {
          ...goalExt(),
          features: [
            { id: 'plan', label: 'Plan', enabled: false },
            { id: 'todo', label: 'Todo', enabled: false },
          ],
        },
      ],
    }
    const ext = {
      toggleExtensionFeature: vi.fn(async (_name: string, _featureId: string, _enabled: boolean) => {}),
      scanExtensions: vi.fn(async () => reply.extensions),
    }
    // 模拟 ExtensionActions 的编排：乐观改 → persist（reply）→ 以 reply 刷新
    const old = store.setExtensionFeatureEnabled('@zhushanwen/pi-goal', 'plan', false)
    await ext.toggleExtensionFeature('@zhushanwen/pi-goal', 'plan', false)
    const persisted = await ext.scanExtensions()
    store.extensions.value = persisted
    expect(old).toBe(true)
    expect(store.extensions.value[0]!.features![0]!.enabled).toBe(false)
  })
})
