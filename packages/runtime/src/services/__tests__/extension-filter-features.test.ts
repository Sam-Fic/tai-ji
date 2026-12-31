// trellis-case:case-b-resolve-filter-01
// W0 子键 / 别名归一 / 派生 features 的过滤管线单测（mock fs + 注入 features 声明）。
import { describe, expect, it, vi } from 'vitest'

vi.mock('@taiji/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@taiji/shared')>()
  const injected: Record<string, Array<{ id: string; label: string; default: boolean }>> = {
    '@zhushanwen/pi-goal': [
      { id: 'plan', label: 'Plan', default: true },
      { id: 'todo', label: 'Todo', default: false },
    ],
    '@zhushanwen/pi-host-bridge': [{ id: 'trace', label: 'Trace', default: true }],
    // 注入模拟「目标包已合并在场但尚未声明该 feature」形态（W7 后真实声明已到位，
    // 该 gating 分支用注入声明继续锁住）
    '@zhushanwen/pi-permission': [],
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
    'pi-plan': '@zhushanwen/pi-plan',
    'pi-host-bridge': '@zhushanwen/pi-host-bridge',
    'pi-ask-user': '@zhushanwen/pi-ask-user',
    'pi-canvas': '@zhushanwen/pi-canvas',
    'normal-ext': 'normal-ext',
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

import type { DiscoveredExtension } from '../ports/installer.js'
import { applyPresetMode, resolveExtension, resolveExtensions } from '../extension-filter.js'

const discovered = (dir: string, source: DiscoveredExtension['source'] = 'npm'): DiscoveredExtension => ({
  path: `/ext/${dir}`,
  source,
})

describe('resolveExtension（W0 子键 + 别名归一 + features 派生）', () => {
  it('子键 npm:<pkg>#<feature> 不影响整包 loadable，只关闭对应子开关', () => {
    const resolved = resolveExtensions([discovered('pi-goal')], new Set(['npm:@zhushanwen/pi-goal#plan']))
    expect(resolved[0]!.loadable).toBe(true)
    expect(resolved[0]!.features).toEqual([
      { id: 'plan', label: 'Plan', enabled: false },
      { id: 'todo', label: 'Todo', enabled: false },
    ])
  })

  it('整包禁用 npm:<pkg> 仍使 feature 包不可加载', () => {
    const resolved = resolveExtensions([discovered('pi-goal')], new Set(['npm:@zhushanwen/pi-goal']))
    expect(resolved[0]!.loadable).toBe(false)
    // 子开关派生与整包键正交（整包键不参与派生）
    expect(resolved[0]!.features[0]).toEqual({ id: 'plan', label: 'Plan', enabled: true })
  })

  it('infrastructure 包恒 loadable（整包禁用键不生效），子开关可关', () => {
    const disabled = new Set(['npm:@zhushanwen/pi-host-bridge', 'npm:@zhushanwen/pi-host-bridge#trace'])
    const resolved = resolveExtensions([discovered('pi-host-bridge')], disabled)
    expect(resolved[0]!.tier).toBe('infrastructure')
    expect(resolved[0]!.loadable).toBe(true)
    expect(resolved[0]!.features).toEqual([{ id: 'trace', label: 'Trace', enabled: false }])
  })

  it('无 features 声明的包 features 为空数组', () => {
    const resolved = resolveExtensions([discovered('pi-canvas')], new Set())
    expect(resolved[0]!.features).toEqual([])
  })

  it('别名归一（目标包在场）：旧键 npm:pi-plan → npm:pi-goal#plan（整包不禁，子开关关）', () => {
    const resolved = resolveExtensions([discovered('pi-goal')], new Set(['npm:@zhushanwen/pi-plan']))
    expect(resolved[0]!.loadable).toBe(true)
    expect(resolved[0]!.features[0]).toEqual({ id: 'plan', label: 'Plan', enabled: false })
  })

  it('别名归一（目标包在场但未声明该 feature）：恒等，旧包整包禁用仍生效', () => {
    // 目标包 pi-permission 在场但（注入声明下）未声明 askUser → 旧键 pi-ask-user 不归一
    const resolved = resolveExtensions(
      [discovered('pi-ask-user')],
      new Set(['npm:@zhushanwen/pi-ask-user']),
      new Set(['@zhushanwen/pi-ask-user', '@zhushanwen/pi-permission']),
    )
    expect(resolved[0]!.name).toBe('@zhushanwen/pi-ask-user')
    expect(resolved[0]!.loadable).toBe(false)
  })

  it('别名归一（目标包不在场）：旧键恒等，仍禁旧包', () => {
    const resolved = resolveExtensions([discovered('pi-plan')], new Set(['npm:@zhushanwen/pi-plan']))
    expect(resolved[0]!.name).toBe('@zhushanwen/pi-plan')
    expect(resolved[0]!.loadable).toBe(false)
  })

  it('显式 present 传入时按 present gating（resolveExtension 单包入口）', () => {
    const withTarget = resolveExtension('/ext/pi-goal', 'npm', new Set(['npm:@zhushanwen/pi-plan']), new Set(['@zhushanwen/pi-goal']))
    expect(withTarget.loadable).toBe(true)
    expect(withTarget.features[0]!.enabled).toBe(false)
    const withoutTarget = resolveExtension('/ext/pi-plan', 'npm', new Set(['npm:@zhushanwen/pi-plan']))
    expect(withoutTarget.loadable).toBe(false)
  })

  it('无子键场景行为 ≡ 改造前（feature 可禁 / user 包可禁 / 无别名键恒等）', () => {
    expect(resolveExtensions([discovered('pi-ask-user')], new Set(['npm:@zhushanwen/pi-ask-user']))[0]!.loadable).toBe(false)
    expect(resolveExtensions([discovered('normal-ext', 'user')], new Set(['npm:normal-ext']))[0]!.loadable).toBe(false)
    expect(resolveExtensions([discovered('normal-ext', 'user')], new Set())[0]!.loadable).toBe(true)
  })
})

describe('applyPresetMode（allow/deny 别名归一）', () => {
  const resolved = resolveExtensions(
    [discovered('pi-goal'), discovered('pi-canvas'), discovered('pi-host-bridge')],
    new Set(),
  )
  const present = new Set(['@zhushanwen/pi-goal', '@zhushanwen/pi-canvas', '@zhushanwen/pi-host-bridge'])

  it('allowlist 用旧名匹配新包（@zhushanwen/pi-plan → @zhushanwen/pi-goal）', () => {
    const out = applyPresetMode(resolved, 'allowlist', ['@zhushanwen/pi-plan'], [], present)
    expect(out.map((r) => r.name).sort()).toEqual(['@zhushanwen/pi-goal', '@zhushanwen/pi-host-bridge'])
  })

  it('denylist 用旧名匹配新包', () => {
    const out = applyPresetMode(resolved, 'denylist', [], ['@zhushanwen/pi-plan'], present)
    expect(out.map((r) => r.name).sort()).toEqual(['@zhushanwen/pi-canvas', '@zhushanwen/pi-host-bridge'])
  })

  it('目标包不在场时旧名恒等（不误伤其他包）', () => {
    const noGoal = resolveExtensions([discovered('pi-canvas'), discovered('pi-host-bridge')], new Set())
    const out = applyPresetMode(noGoal, 'allowlist', ['@zhushanwen/pi-plan'], [], new Set(['@zhushanwen/pi-canvas', '@zhushanwen/pi-host-bridge']))
    expect(out.map((r) => r.name)).toEqual(['@zhushanwen/pi-host-bridge'])
  })

  it('present 缺省时以 resolved 集合为 present（推导）', () => {
    const out = applyPresetMode(resolved, 'allowlist', ['@zhushanwen/pi-plan'], [])
    expect(out.map((r) => r.name).sort()).toEqual(['@zhushanwen/pi-goal', '@zhushanwen/pi-host-bridge'])
  })
})
