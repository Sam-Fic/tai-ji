/** @real-impl src/services/extension-service.ts, src/services/extension-filter.ts */
// trellis-case:case-b-extension-settings-01
// ExtensionService 子开关写路径 / scanExtensions 派生 / 旧键迁移单测（内存 port + mock fs）。
import { describe, expect, it, vi } from 'vitest'

vi.mock('@taiji/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@taiji/shared')>()
  const injected: Record<string, Array<{ id: string; label: string; default: boolean }>> = {
    '@zhushanwen/pi-goal': [
      { id: 'plan', label: 'Plan', default: true },
      { id: 'todo', label: 'Todo', default: false },
    ],
    '@zhushanwen/pi-system-prompt': [{ id: 'trace', label: 'Trace', default: true }],
  }
  return {
    ...actual,
    extensionFeatureDeclarationsOf: (name: string) =>
      injected[name] ?? actual.extensionFeatureDeclarationsOf(name),
  }
})

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  const NAMES: Record<string, string> = {
    'pi-goal': '@zhushanwen/pi-goal',
    'pi-canvas': '@zhushanwen/pi-canvas',
    'pi-system-prompt': '@zhushanwen/pi-system-prompt',
  }
  const readFileSync = (p: unknown, ...rest: unknown[]): unknown => {
    const path = typeof p === 'string' ? p : ''
    const m = /\/ext\/([^/]+)\/package\.json$/.exec(path)
    if (m) {
      const name = NAMES[m[1]!]
      if (name) return JSON.stringify({ name, version: '1.0.0' })
    }
    return (actual.readFileSync as unknown as (...a: unknown[]) => unknown)(p, ...rest)
  }
  return { ...actual, readFileSync: readFileSync as typeof actual.readFileSync }
})

import type { ExtensionInfo } from '@taiji/shared'
import type { IExtensionSettings } from '../ports/extension-settings.js'
import { ExtensionInstallError, ExtensionService } from '../extension-service.js'

class MemExtensionSettings implements IExtensionSettings {
  disabled: string[] = []
  getPackages(): string[] {
    return []
  }
  async addPackage(): Promise<void> {}
  async removePackage(): Promise<void> {}
  getDisabled(): string[] {
    return [...this.disabled]
  }
  async setEnabled(source: string, enabled: boolean): Promise<void> {
    if (enabled) {
      this.disabled = this.disabled.filter((d) => d !== source)
    } else if (!this.disabled.includes(source)) {
      this.disabled = [...this.disabled, source]
    }
  }
  getAutoUpgrade(): string[] {
    return []
  }
  async setAutoUpgrade(): Promise<void> {}
}

function makeService(settings: MemExtensionSettings, dirs: string[]): ExtensionService {
  return new ExtensionService({
    settingsDir: '/mem/settings',
    projectRoot: '/mem/project',
    packaged: false,
    installer: {} as never,
    resolver: {
      resolve: () => ({
        extensionDirs: dirs.map((d) => ({ path: `/ext/${d}`, source: 'npm' as const })),
      }),
    } as never,
    extensionSettings: settings,
    extensionsDir: '/mem/extensions',
    npmDir: '/mem/npm',
    tmpDir: '/mem/nonexistent-tmp',
  })
}

describe('ExtensionService.toggleExtensionFeature（W0 子开关写路径）', () => {
  it('写/删 npm:<pkg>#<featureId> 键（不触整包键）', async () => {
    const settings = new MemExtensionSettings()
    const service = makeService(settings, ['pi-goal'])

    await service.toggleExtensionFeature('@zhushanwen/pi-goal', 'plan', false)
    expect(settings.disabled).toEqual(['npm:@zhushanwen/pi-goal#plan'])

    await service.toggleExtensionFeature('@zhushanwen/pi-goal', 'plan', true)
    expect(settings.disabled).toEqual([])
  })

  it('未声明的 feature → unknown_feature 显式错误（不静默）', async () => {
    const settings = new MemExtensionSettings()
    const service = makeService(settings, ['pi-goal'])
    await expect(service.toggleExtensionFeature('@zhushanwen/pi-goal', 'nope', false)).rejects.toMatchObject({
      name: 'ExtensionInstallError',
      code: 'unknown_feature',
    })
    expect(settings.disabled).toEqual([])
  })

  it('infrastructure 包允许子开关；整包禁用仍抛 infrastructure_cannot_disable', async () => {
    // 合包后 pi-system-prompt 已并入 pi-host-bridge（infrastructure tier + trace/artifact 子开关）
    const settings = new MemExtensionSettings()
    const service = makeService(settings, ['pi-host-bridge'])

    await service.toggleExtensionFeature('@zhushanwen/pi-host-bridge', 'trace', false)
    expect(settings.disabled).toEqual(['npm:@zhushanwen/pi-host-bridge#trace'])

    await expect(service.toggleExtension('@zhushanwen/pi-host-bridge', false)).rejects.toBeInstanceOf(
      ExtensionInstallError,
    )
    await expect(service.toggleExtension('@zhushanwen/pi-host-bridge', false)).rejects.toMatchObject({
      code: 'infrastructure_cannot_disable',
    })
  })

  it('scanExtensions 派生 ExtensionInfo.features（无声明时省略字段）', async () => {
    const settings = new MemExtensionSettings()
    const service = makeService(settings, ['pi-goal', 'pi-canvas'])
    let infos: ExtensionInfo[] = await service.scanExtensions()
    const goal = infos.find((e) => e.name === '@zhushanwen/pi-goal')!
    const canvas = infos.find((e) => e.name === '@zhushanwen/pi-canvas')!
    expect(goal.features).toEqual([
      { id: 'plan', label: 'Plan', enabled: true },
      { id: 'todo', label: 'Todo', enabled: false },
    ])
    expect(canvas.features).toBeUndefined()

    await service.toggleExtensionFeature('@zhushanwen/pi-goal', 'plan', false)
    infos = await service.scanExtensions()
    expect(infos.find((e) => e.name === '@zhushanwen/pi-goal')!.features![0]).toEqual({
      id: 'plan',
      label: 'Plan',
      enabled: false,
    })
  })

  it('写路径迁移：toggle 时旧键替换为新键（目标包在场）', async () => {
    const settings = new MemExtensionSettings()
    settings.disabled = ['npm:@zhushanwen/pi-plan', 'npm:@zhushanwen/pi-canvas']
    const service = makeService(settings, ['pi-goal', 'pi-canvas'])

    await service.toggleExtensionFeature('@zhushanwen/pi-goal', 'todo', false)
    // 旧键 npm:@zhushanwen/pi-plan → 新键 npm:@zhushanwen/pi-goal#plan；无别名键原样保留
    expect([...settings.disabled].sort()).toEqual([
      'npm:@zhushanwen/pi-canvas',
      'npm:@zhushanwen/pi-goal#plan',
      'npm:@zhushanwen/pi-goal#todo',
    ])
  })

  it('写路径迁移幂等：无旧键时不做额外写盘', async () => {
    const settings = new MemExtensionSettings()
    settings.disabled = ['npm:@zhushanwen/pi-goal#plan']
    const setEnabled = vi.spyOn(settings, 'setEnabled')
    const service = makeService(settings, ['pi-goal'])
    await service.toggleExtensionFeature('@zhushanwen/pi-goal', 'plan', true)
    expect(setEnabled).toHaveBeenCalledTimes(1)
    expect(setEnabled).toHaveBeenCalledWith('npm:@zhushanwen/pi-goal#plan', true)
    expect(settings.disabled).toEqual([])
  })

  it('写路径迁移 fail-closed：先加新键后删旧键——删除途中失败不丢禁用事实', async () => {
    const settings = new MemExtensionSettings()
    settings.disabled = ['npm:@zhushanwen/pi-plan']
    const service = makeService(settings, ['pi-goal', 'pi-canvas'])
    const inner = settings.setEnabled.bind(settings)
    let calls = 0
    vi.spyOn(settings, 'setEnabled').mockImplementation(async (source: string, enabled: boolean) => {
      calls++
      // 第 1 次 = 加新键（成功）；之后删旧键时抛错
      if (calls >= 2) throw new Error('disk full')
      return inner(source, enabled)
    })
    await expect(service.toggleExtension('@zhushanwen/pi-canvas', false)).rejects.toThrow('disk full')
    // 新键已落盘 + 旧键仍在 → 目标 feature 仍处禁用态（不 fail-open 丢失禁用事实）
    expect(settings.disabled).toContain('npm:@zhushanwen/pi-goal#plan')
    expect(settings.disabled).toContain('npm:@zhushanwen/pi-plan')
  })

  it('toggleExtension 同样走钳旧键迁移', async () => {
    const settings = new MemExtensionSettings()
    settings.disabled = ['npm:@zhushanwen/pi-plan']
    const service = makeService(settings, ['pi-goal', 'pi-canvas'])
    await service.toggleExtension('@zhushanwen/pi-canvas', false)
    expect(settings.disabled).toContain('npm:@zhushanwen/pi-canvas')
    expect(settings.disabled).toContain('npm:@zhushanwen/pi-goal#plan')
    expect(settings.disabled).not.toContain('npm:@zhushanwen/pi-plan')
  })
})
