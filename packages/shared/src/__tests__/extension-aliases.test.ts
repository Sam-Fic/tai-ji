// trellis-case:case-b-alias-01
// 别名表单测：19 条逐条 / 在场 gating 两向 / discovery 不归一 / 清单归一 / disabled 键迁移幂等。
import { describe, expect, it } from 'vitest'

import { extensionFeatureDeclarationsOf } from '../extension'
import {
  EXTENSION_ALIASES,
  migrateDisabledKeys,
  normalizeDisabledKey,
  normalizeExtensionName,
  normalizeExtensionNameList,
  resolveExtensionAlias,
} from '../extension-aliases'

const ALL_NEW = new Set([
  '@zhushanwen/pi-goal',
  '@zhushanwen/pi-permission',
  '@zhushanwen/pi-session',
  '@zhushanwen/pi-provider',
  '@zhushanwen/pi-host-bridge',
  '@zhushanwen/pi-base-tools',
  '@zhushanwen/pi-notify',
])

describe('EXTENSION_ALIASES（19 条别名表）', () => {
  it('条目数 = 19', () => {
    expect(Object.keys(EXTENSION_ALIASES)).toHaveLength(19)
  })

  const expected: Array<[string, string, string | undefined]> = [
    ['@zhushanwen/pi-plan', '@zhushanwen/pi-goal', 'plan'],
    ['@zhushanwen/pi-todo', '@zhushanwen/pi-goal', 'todo'],
    ['@zhushanwen/pi-scheduler', '@zhushanwen/pi-goal', 'scheduler'],
    ['@zhushanwen/pi-ask-user', '@zhushanwen/pi-permission', 'askUser'],
    ['@zhushanwen/pi-session-reader', '@zhushanwen/pi-session', undefined],
    ['@zhushanwen/pi-session-manager', '@zhushanwen/pi-session', 'manage'],
    ['@zhushanwen/pi-rename-session', '@zhushanwen/pi-session', 'rename'],
    ['@zhushanwen/pi-provider-aggregation', '@zhushanwen/pi-provider', 'routes'],
    ['@zhushanwen/pi-provider-live-sync', '@zhushanwen/pi-provider', undefined],
    ['@zhushanwen/pi-network-proxy', '@zhushanwen/pi-provider', 'networkProxy'],
    ['@zhushanwen/pi-retry-rules', '@zhushanwen/pi-provider', 'retryRules'],
    ['@zhushanwen/pi-host-internals', '@zhushanwen/pi-host-bridge', undefined],
    ['@zhushanwen/pi-system-prompt', '@zhushanwen/pi-host-bridge', undefined],
    ['@zhushanwen/pi-system-prompt-trace', '@zhushanwen/pi-host-bridge', 'trace'],
    ['@zhushanwen/pi-artifact', '@zhushanwen/pi-host-bridge', 'artifact'],
    ['@zhushanwen/pi-base-tool-enhance', '@zhushanwen/pi-base-tools', 'bashEnhance'],
    ['@zhushanwen/pi-structured-output', '@zhushanwen/pi-base-tools', undefined],
    ['@zhushanwen/pi-pending-notifications', '@zhushanwen/pi-notify', undefined],
    ['@zhushanwen/pi-delivery-port', '@zhushanwen/pi-notify', undefined],
  ]

  for (const [oldName, pkg, feature] of expected) {
    it(`${oldName} → ${pkg}${feature ? '#' + feature : ''}`, () => {
      expect(EXTENSION_ALIASES[oldName]).toEqual(feature ? { pkg, feature } : { pkg })
    })
  }

  it('别名表键集与期望清单完全一致', () => {
    expect(Object.keys(EXTENSION_ALIASES).sort()).toEqual(expected.map(([old]) => old).sort())
  })
})

describe('resolveExtensionAlias（按目标包在场 gating）', () => {
  it('目标包在场 → 返回别名目标', () => {
    expect(resolveExtensionAlias('@zhushanwen/pi-plan', ALL_NEW)).toEqual({
      pkg: '@zhushanwen/pi-goal',
      feature: 'plan',
    })
  })

  it('目标包不在场 → null（恒等，不误改现存旧包语义）', () => {
    expect(resolveExtensionAlias('@zhushanwen/pi-plan', new Set(['@zhushanwen/pi-plan']))).toBeNull()
    expect(resolveExtensionAlias('@zhushanwen/pi-plan', new Set())).toBeNull()
  })

  it('非别名包 → null', () => {
    expect(resolveExtensionAlias('@zhushanwen/pi-canvas', ALL_NEW)).toBeNull()
  })

  it('带 feature 的别名需要目标包已声明该 feature（featureDeclared 第二道在场门）', () => {
    // 合包前的同名旧包（goal 尚未声明 plan）→ 不归一（避免提前改键导致旧包禁用失效）
    const notDeclared = () => false
    expect(resolveExtensionAlias('@zhushanwen/pi-plan', ALL_NEW, notDeclared)).toBeNull()
    expect(normalizeDisabledKey('npm:@zhushanwen/pi-plan', ALL_NEW, notDeclared)).toBe(
      'npm:@zhushanwen/pi-plan',
    )
    // 声明后（W3 落地）→ 归一
    const declared = (pkg: string, feature: string) =>
      pkg === '@zhushanwen/pi-goal' && feature === 'plan'
    expect(resolveExtensionAlias('@zhushanwen/pi-plan', ALL_NEW, declared)).toEqual({
      pkg: '@zhushanwen/pi-goal',
      feature: 'plan',
    })
    expect(normalizeDisabledKey('npm:@zhushanwen/pi-plan', ALL_NEW, declared)).toBe(
      'npm:@zhushanwen/pi-goal#plan',
    )
    // 无 feature 的别名不受 featureDeclared 影响（仍按包在场 gating）
    expect(resolveExtensionAlias('@zhushanwen/pi-pending-notifications', ALL_NEW, notDeclared)).toEqual({
      pkg: '@zhushanwen/pi-notify',
    })
  })
  it('W3 真实声明：M 已声明 pi-goal features → pi-plan/pi-todo/pi-scheduler 旧名归一生效（disabled 键 / 预设名单）', () => {
    const declared = (pkg: string, feature: string) =>
      extensionFeatureDeclarationsOf(pkg).some((d) => d.id === feature)
    const present = new Set(['@zhushanwen/pi-goal'])
    expect(normalizeDisabledKey('npm:@zhushanwen/pi-plan', present, declared)).toBe(
      'npm:@zhushanwen/pi-goal#plan',
    )
    expect(normalizeDisabledKey('npm:@zhushanwen/pi-todo', present, declared)).toBe(
      'npm:@zhushanwen/pi-goal#todo',
    )
    expect(normalizeDisabledKey('npm:@zhushanwen/pi-scheduler', present, declared)).toBe(
      'npm:@zhushanwen/pi-goal#scheduler',
    )
    expect(normalizeExtensionNameList(['@zhushanwen/pi-plan', '@zhushanwen/pi-todo'], present, declared)).toEqual([
      '@zhushanwen/pi-goal',
      '@zhushanwen/pi-goal',
    ].filter((v, i, a) => a.indexOf(v) === i))
  })

})

describe('normalizeExtensionName / normalizeExtensionNameList', () => {
  it('旧名归一为新包名；目标包不在场恒等', () => {
    expect(normalizeExtensionName('@zhushanwen/pi-plan', ALL_NEW)).toBe('@zhushanwen/pi-goal')
    expect(normalizeExtensionName('@zhushanwen/pi-plan', new Set())).toBe('@zhushanwen/pi-plan')
    expect(normalizeExtensionName('@zhushanwen/pi-canvas', ALL_NEW)).toBe('@zhushanwen/pi-canvas')
  })

  it('清单归一：逐项归一 + 保序去重', () => {
    expect(
      normalizeExtensionNameList(
        ['@zhushanwen/pi-plan', '@zhushanwen/pi-goal', '@zhushanwen/pi-todo', '@zhushanwen/pi-canvas'],
        ALL_NEW,
      ),
    ).toEqual(['@zhushanwen/pi-goal', '@zhushanwen/pi-canvas'])
  })
})

describe('normalizeDisabledKey / migrateDisabledKeys', () => {
  it('旧包名整包键 → npm:<new>#<feature> 或 npm:<new>', () => {
    expect(normalizeDisabledKey('npm:@zhushanwen/pi-plan', ALL_NEW)).toBe('npm:@zhushanwen/pi-goal#plan')
    expect(normalizeDisabledKey('npm:@zhushanwen/pi-session-reader', ALL_NEW)).toBe(
      'npm:@zhushanwen/pi-session',
    )
    expect(normalizeDisabledKey('npm:@zhushanwen/pi-provider-live-sync', ALL_NEW)).toBe(
      'npm:@zhushanwen/pi-provider',
    )
  })

  it('旧键自带 feature 时取原 feature', () => {
    expect(normalizeDisabledKey('npm:@zhushanwen/pi-plan#custom', ALL_NEW)).toBe(
      'npm:@zhushanwen/pi-goal#custom',
    )
  })

  it('目标包不在场 → 恒等', () => {
    expect(normalizeDisabledKey('npm:@zhushanwen/pi-plan', new Set())).toBe('npm:@zhushanwen/pi-plan')
  })

  it('discovery 键与无法解析的键原样保留', () => {
    expect(normalizeDisabledKey('discovery:pi-plan', ALL_NEW)).toBe('discovery:pi-plan')
    expect(normalizeDisabledKey('weird-key', ALL_NEW)).toBe('weird-key')
    expect(normalizeDisabledKey('npm:@zhushanwen/pi-plan#bad-id', ALL_NEW)).toBe(
      'npm:@zhushanwen/pi-plan#bad-id',
    )
  })

  it('migrateDisabledKeys：去重 / 保留未知键 / 幂等', () => {
    const first = migrateDisabledKeys(
      [
        'npm:@zhushanwen/pi-plan',
        'npm:@zhushanwen/pi-todo',
        'npm:@zhushanwen/pi-plan',
        'discovery:keep-me',
        'unknown-key',
        'npm:@zhushanwen/pi-canvas',
      ],
      ALL_NEW,
    )
    expect(first.changed).toBe(true)
    expect(first.next).toEqual([
      'npm:@zhushanwen/pi-goal#plan',
      'npm:@zhushanwen/pi-goal#todo',
      'discovery:keep-me',
      'unknown-key',
      'npm:@zhushanwen/pi-canvas',
    ])
    const second = migrateDisabledKeys(first.next, ALL_NEW)
    expect(second.changed).toBe(false)
    expect(second.next).toEqual(first.next)
  })

  it('migrateDisabledKeys：无旧键时 changed=false', () => {
    const keys = ['npm:@zhushanwen/pi-canvas', 'discovery:x']
    expect(migrateDisabledKeys(keys, ALL_NEW)).toEqual({ next: keys, changed: false })
  })
})
