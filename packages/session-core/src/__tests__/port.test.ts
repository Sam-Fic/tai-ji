/**
 * `@zhushanwen/session-core/port` 契约测试（W5 case-session-port-01）：
 * - action 闭集/分片常量与工具 11 action 枚举同源
 * - defineSessionCapabilities 派生 readFamily / readContent（能力单源 = actions + rename）
 * - supportsAction 能力矩阵（pi 全支持；zcode 只支持内容 7 + family，find/workflow/doctor 拒绝）
 * - 结构化错误（unsupported_capability）形状与 formatPortError 文案
 * - ./port 子路径导出目标文件真实存在
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import {
  SESSION_CONTENT_ACTIONS,
  SESSION_HARNESS_ACTIONS,
  SESSION_HOST_ACTIONS,
  SESSION_PI_ONLY_ACTIONS,
  SESSION_PORT_ACTIONS,
  SESSION_READ_ACTIONS,
  defineSessionCapabilities,
  formatPortError,
  portErr,
  portOk,
  supportsAction,
  unsupportedCapabilityError,
  type SessionCapabilities,
} from '../port.js'

const ALL_ACTIONS = [...SESSION_READ_ACTIONS]

const PI_CAPABILITIES: SessionCapabilities = defineSessionCapabilities({
  actions: [...SESSION_HARNESS_ACTIONS],
  rename: true,
})

const ZCODE_CAPABILITIES: SessionCapabilities = defineSessionCapabilities({
  actions: [...SESSION_PORT_ACTIONS],
  rename: false,
})

describe('port 常量分片', () => {
  it('11 个 action 闭集 + 内容 7 + 跨 harness 8 + 仅 pi 2 + 宿主层 1', () => {
    expect(SESSION_READ_ACTIONS).toHaveLength(11)
    expect(SESSION_CONTENT_ACTIONS).toHaveLength(7)
    expect(SESSION_PORT_ACTIONS).toEqual([...SESSION_CONTENT_ACTIONS, 'family'])
    expect(SESSION_PORT_ACTIONS).toHaveLength(8)
    expect(SESSION_PI_ONLY_ACTIONS).toEqual(['find', 'workflow'])
    expect(SESSION_HOST_ACTIONS).toEqual(['doctor'])
    // 宿主层 action（doctor）不进任何 harness 能力面：能力面全集 = 11 - doctor
    expect(SESSION_HARNESS_ACTIONS).toHaveLength(10)
    expect(SESSION_HARNESS_ACTIONS).not.toContain('doctor')
    // 内容 7 + family + 仅 pi 2 + 宿主层 1 = 11（分片不重不漏）
    const covered = new Set<string>([
      ...SESSION_PORT_ACTIONS,
      ...SESSION_PI_ONLY_ACTIONS,
      ...SESSION_HOST_ACTIONS,
    ])
    expect([...covered].sort()).toEqual([...SESSION_READ_ACTIONS].sort())
    expect([...SESSION_HARNESS_ACTIONS].sort()).toEqual(
      [...SESSION_READ_ACTIONS].filter((a) => a !== 'doctor').sort(),
    )
  })
})

describe('defineSessionCapabilities（能力单源 = actions + rename）', () => {
  it('pi 能力面 10 action（不含宿主层 doctor）+ rename → readFamily/readContent 均派生为 true', () => {
    expect(PI_CAPABILITIES).toEqual({
      readFamily: true,
      readContent: true,
      rename: true,
      actions: [...SESSION_HARNESS_ACTIONS],
    })
  })

  it('zcode 只读：内容 7 + family → readFamily/readContent true，rename false', () => {
    expect(ZCODE_CAPABILITIES).toEqual({
      readFamily: true,
      readContent: true,
      rename: false,
      // 归一顺序 = SESSION_READ_ACTIONS 闭集顺序（family 在内容类之前）
      actions: ['family', ...SESSION_CONTENT_ACTIONS],
    })
  })

  it('actions 按闭集顺序归一 + 去重（同集合不同书写序产生同一形状）', () => {
    const caps = defineSessionCapabilities({
      actions: ['family', 'outline', 'outline'],
      rename: false,
    })
    expect(caps.actions).toEqual(['family', 'outline'])
    expect(caps.readFamily).toBe(true)
    // 缺 expand/detail/... → readContent 必须为 false（不能只看部分）
    expect(caps.readContent).toBe(false)
  })

  it('无 family → readFamily false', () => {
    const caps = defineSessionCapabilities({ actions: [...SESSION_CONTENT_ACTIONS], rename: true })
    expect(caps.readFamily).toBe(false)
    expect(caps.readContent).toBe(true)
  })
})

describe('supportsAction 能力矩阵', () => {
  it('pi 支持 harness 能力面全部 10 个 action；宿主层 doctor 不进能力面', () => {
    for (const action of SESSION_HARNESS_ACTIONS) {
      expect(supportsAction(PI_CAPABILITIES, action)).toBe(true)
    }
    expect(supportsAction(PI_CAPABILITIES, 'doctor')).toBe(false)
  })

  it('zcode 支持内容 7 + family，不支持 find / workflow / doctor', () => {
    for (const action of SESSION_PORT_ACTIONS) {
      expect(supportsAction(ZCODE_CAPABILITIES, action)).toBe(true)
    }
    for (const action of ['find', 'workflow', 'doctor'] as const) {
      expect(supportsAction(ZCODE_CAPABILITIES, action)).toBe(false)
    }
  })
})

describe('结构化错误（unsupported_capability）', () => {
  it('错误对象携带 code/harness/action 与可选恢复动作', () => {
    const error = unsupportedCapabilityError('zcode', 'workflow', '改用 outline 或 detail 读该会话')
    expect(error).toEqual({
      code: 'unsupported_capability',
      harness: 'zcode',
      action: 'workflow',
      message: 'action "workflow" is not supported on the "zcode" harness',
      recover: '改用 outline 或 detail 读该会话',
    })
    const text = formatPortError(error)
    expect(text).toBe(
      '[unsupported_capability] harness=zcode action=workflow action "workflow" is not supported on the "zcode" harness 👉 改用 outline 或 detail 读该会话',
    )
  })

  it('无 recover 时格式不产出 👉 段', () => {
    const error = unsupportedCapabilityError('zcode', 'find')
    expect('recover' in error).toBe(false)
    expect(formatPortError(error)).toBe(
      '[unsupported_capability] harness=zcode action=find action "find" is not supported on the "zcode" harness',
    )
  })

  it('portOk / portErr 判别联合形状', () => {
    expect(portOk({ text: 'hi' })).toEqual({ ok: true, value: { text: 'hi' } })
    const err = portErr({ code: 'not_found', message: 'missing' })
    expect(err).toEqual({ ok: false, error: { code: 'not_found', message: 'missing' } })
    expect('value' in err).toBe(false)
  })
})

describe('./port 子路径导出', () => {
  it('package.json exports 与 publishConfig.exports 均声明 ./port 且目标文件存在', () => {
    const pkgDir = join(dirname(fileURLToPath(import.meta.url)), '../..')
    const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')) as {
      exports: Record<string, { types: string; import: string }>
      publishConfig: { exports: Record<string, { types: string; import: string }> }
    }
    expect(pkg.exports['./port']).toEqual({ types: './src/port.ts', import: './src/port.ts' })
    expect(pkg.publishConfig.exports['./port']).toEqual({
      types: './dist/port.d.mts',
      import: './dist/port.mjs',
    })
    expect(existsSync(join(pkgDir, 'src/port.ts'))).toBe(true)
  })
})
