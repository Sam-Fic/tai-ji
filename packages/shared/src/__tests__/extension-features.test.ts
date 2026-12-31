// trellis-case:case-b-feature-key-01
// 子开关契约单测：键 codec 往返 / 声明校验 / 生效派生（默认 + 子键禁用优先 + 整包键不参与）。
import { describe, expect, it } from 'vitest'

import {
  EXTENSION_FEATURE_ID_PATTERN,
  extensionFeaturesOf,
  formatExtensionFeatureKey,
  parseExtensionFeatureKey,
  validateExtensionFeatureDeclarations,
  type ExtensionFeatureDeclaration,
} from '../extension-features'
import { extensionFeatureDeclarationsOf, type ExtensionInfo } from '../extension'

const PKG = '@zhushanwen/pi-goal'

describe('子开关键 codec（format/parse）', () => {
  it('往返：npm:<pkg>#<featureId> ↔ { source: npm, pkg, feature }', () => {
    const key = formatExtensionFeatureKey(PKG, 'plan')
    expect(key).toBe('npm:@zhushanwen/pi-goal#plan')
    expect(parseExtensionFeatureKey(key)).toEqual({ source: 'npm', pkg: PKG, feature: 'plan' })
  })

  it('整包键 npm:<pkg> 解析出 feature undefined', () => {
    expect(parseExtensionFeatureKey(`npm:${PKG}`)).toEqual({ source: 'npm', pkg: PKG })
  })

  it('discovery 键不产 feature', () => {
    expect(parseExtensionFeatureKey('discovery:some-ext')).toEqual({ source: 'discovery', pkg: 'some-ext' })
  })

  it('非法键返回 null（不猜）', () => {
    expect(parseExtensionFeatureKey('')).toBeNull()
    expect(parseExtensionFeatureKey('npm:')).toBeNull()
    expect(parseExtensionFeatureKey('npm:@zhushanwen/pi-goal#')).toBeNull()
    expect(parseExtensionFeatureKey('npm:@zhushanwen/pi-goal#Plan')).toBeNull()
    expect(parseExtensionFeatureKey('npm:@zhushanwen/pi-goal#a#b')).toBeNull()
    expect(parseExtensionFeatureKey('npm:@zhushanwen/pi-goal#bad-id')).toBeNull()
    expect(parseExtensionFeatureKey('other:pkg')).toBeNull()
    expect(parseExtensionFeatureKey('discovery:')).toBeNull()
  })
})

describe('validateExtensionFeatureDeclarations（声明结构校验）', () => {
  const valid: ExtensionFeatureDeclaration[] = [
    { id: 'plan', label: 'Plan mode', default: true },
    { id: 'todo', label: 'Todo list', default: false },
  ]

  it('合法声明通过；未声明（undefined）也通过', () => {
    expect(validateExtensionFeatureDeclarations(valid)).toEqual([])
    expect(validateExtensionFeatureDeclarations(undefined)).toEqual([])
    expect(validateExtensionFeatureDeclarations([])).toEqual([])
  })

  it('features 非数组报错', () => {
    expect(validateExtensionFeatureDeclarations({ id: 'x' })).toEqual(['features 必须是数组'])
  })

  it('重复 id / 非 camelCase id / 缺 label / default 非布尔 / 未知字段逐类报错', () => {
    const problems = validateExtensionFeatureDeclarations([
      { id: 'plan', label: 'A', default: true },
      { id: 'plan', label: 'B', default: false },
      { id: 'Bad', label: 'x', default: true },
      { id: 'missingLabel', default: true },
      { id: 'badDefault', label: 'x', default: 'yes' },
      { id: 'extra', label: 'x', default: true, extra: 1 },
      'not-an-object',
    ])
    expect(problems.some((p) => p.includes('重复: plan'))).toBe(true)
    expect(problems.some((p) => p.includes('features[2].id'))).toBe(true)
    expect(problems.some((p) => p.includes('features[3].label'))).toBe(true)
    expect(problems.some((p) => p.includes('features[4].default'))).toBe(true)
    expect(problems.some((p) => p.includes('features[5] 含未知字段 extra'))).toBe(true)
    expect(problems.some((p) => p.includes('features[6] 必须是对象'))).toBe(true)
  })

  it('id 模式约束与 camelCase 一致', () => {
    expect(EXTENSION_FEATURE_ID_PATTERN.test('networkProxy')).toBe(true)
    expect(EXTENSION_FEATURE_ID_PATTERN.test('a')).toBe(true)
    expect(EXTENSION_FEATURE_ID_PATTERN.test('NetworkProxy')).toBe(false)
    expect(EXTENSION_FEATURE_ID_PATTERN.test('network-proxy')).toBe(false)
  })
})

describe('extensionFeaturesOf（生效派生）', () => {
  const declarations: ExtensionFeatureDeclaration[] = [
    { id: 'plan', label: 'Plan', default: true },
    { id: 'todo', label: 'Todo', default: false },
  ]

  it('默认值 + 子键禁用优先', () => {
    const disabled = new Set([formatExtensionFeatureKey(PKG, 'plan'), formatExtensionFeatureKey(PKG, 'todo')])
    expect(extensionFeaturesOf(PKG, declarations, disabled)).toEqual([
      { id: 'plan', label: 'Plan', enabled: false },
      // default=false 且未被禁用键关闭：仍为 false（default 生效）
      { id: 'todo', label: 'Todo', enabled: false },
    ])
  })

  it('未禁用时按 default 生效', () => {
    expect(extensionFeaturesOf(PKG, declarations, new Set())).toEqual([
      { id: 'plan', label: 'Plan', enabled: true },
      { id: 'todo', label: 'Todo', enabled: false },
    ])
  })

  it('整包禁用键不参与子开关派生（对 infrastructure 恒不生效）', () => {
    const disabled = new Set([`npm:${PKG}`])
    expect(extensionFeaturesOf(PKG, declarations, disabled)).toEqual([
      { id: 'plan', label: 'Plan', enabled: true },
      { id: 'todo', label: 'Todo', enabled: false },
    ])
  })

  it('其他包的子键不串扰', () => {
    const disabled = new Set([formatExtensionFeatureKey('@zhushanwen/pi-other', 'plan')])
    expect(extensionFeaturesOf(PKG, declarations, disabled)[0]?.enabled).toBe(true)
  })
})

describe('extensionFeatureDeclarationsOf 与 ExtensionInfo.features 形状', () => {
  it('声明了 features 的包返回其声明（W3：pi-goal 已声明 plan/todo/scheduler）；未声明/未知包返回空数组', () => {
    expect(extensionFeatureDeclarationsOf('@zhushanwen/pi-goal').map((d) => d.id)).toEqual([
      'plan',
      'todo',
      'scheduler',
    ])
    expect(extensionFeatureDeclarationsOf('@zhushanwen/pi-smart-context')).toEqual([])
    expect(extensionFeatureDeclarationsOf('@zhushanwen/not-a-package')).toEqual([])
  })

  it('ExtensionInfo.features 为可选派生视图形状 { id, label, enabled }', () => {
    const features = extensionFeaturesOf(PKG, [{ id: 'plan', label: 'Plan', default: true }], new Set())
    const info: ExtensionInfo = {
      name: PKG,
      displayName: PKG,
      dirName: 'goal',
      version: '1.0.0',
      description: 'd',
      path: '/x',
      enabled: true,
      source: 'built-in',
      layer: 'builtin',
      tier: 'feature',
      features,
    }
    expect(info.features).toEqual([{ id: 'plan', label: 'Plan', enabled: true }])
  })
})
