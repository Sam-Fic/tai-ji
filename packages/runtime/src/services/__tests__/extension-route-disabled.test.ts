/** @real-impl src/services/extension-service.ts, src/services/extension-filter.ts */
/**
 * W6 模型路由禁用判定单测（case-p-route-disabled-01）：
 * `isRouteExtensionDisabled()` 判定 = @zhushanwen/pi-provider 的 routes 子开关
 * （infrastructure 包整包键对 loadable 不生效；旧键 npm:@zhushanwen/pi-provider-aggregation
 * 经 shared 别名表归一到同一子键）。
 */
import { describe, expect, it } from 'vitest'

import type { IExtensionSettings } from '../ports/extension-settings.js'
import { ExtensionService } from '../extension-service.js'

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
    if (enabled) this.disabled = this.disabled.filter((d) => d !== source)
    else if (!this.disabled.includes(source)) this.disabled = [...this.disabled, source]
  }
  getAutoUpgrade(): string[] {
    return []
  }
  async setAutoUpgrade(): Promise<void> {}
}

function makeService(settings: MemExtensionSettings): ExtensionService {
  return new ExtensionService({
    settingsDir: '/mem/settings',
    projectRoot: '/mem/project',
    packaged: false,
    installer: {} as never,
    resolver: {
      resolve: () => ({ extensionDirs: [] }),
    } as never,
    extensionSettings: settings,
    extensionsDir: '/mem/extensions',
    npmDir: '/mem/npm',
    tmpDir: '/mem/nonexistent-tmp',
  })
}

describe('ExtensionService.isRouteExtensionDisabled（W6 pi-provider#routes）', () => {
  it('无禁用键 → false', () => {
    const settings = new MemExtensionSettings()
    expect(makeService(settings).isRouteExtensionDisabled()).toBe(false)
  })

  it('子键 npm:@zhushanwen/pi-provider#routes 命中 → true', () => {
    const settings = new MemExtensionSettings()
    settings.disabled = ['npm:@zhushanwen/pi-provider#routes']
    expect(makeService(settings).isRouteExtensionDisabled()).toBe(true)
  })

  it('旧键 npm:@zhushanwen/pi-provider-aggregation 经别名归一也命中 → true', () => {
    const settings = new MemExtensionSettings()
    settings.disabled = ['npm:@zhushanwen/pi-provider-aggregation']
    expect(makeService(settings).isRouteExtensionDisabled()).toBe(true)
  })

  it('整包键 npm:@zhushanwen/pi-provider 对 infrastructure 不生效 → false（与现状一致）', () => {
    const settings = new MemExtensionSettings()
    settings.disabled = ['npm:@zhushanwen/pi-provider']
    expect(makeService(settings).isRouteExtensionDisabled()).toBe(false)
  })

  it('其余子键（#networkProxy / #quotaWatch / #retryRules）不影响路由判定 → false', () => {
    const settings = new MemExtensionSettings()
    settings.disabled = [
      'npm:@zhushanwen/pi-provider#networkProxy',
      'npm:@zhushanwen/pi-provider#quotaWatch',
      'npm:@zhushanwen/pi-provider#retryRules',
    ]
    expect(makeService(settings).isRouteExtensionDisabled()).toBe(false)
  })

  it('旧 network-proxy 键不参与路由判定 → false', () => {
    const settings = new MemExtensionSettings()
    settings.disabled = ['npm:@zhushanwen/pi-network-proxy']
    expect(makeService(settings).isRouteExtensionDisabled()).toBe(false)
  })
})
