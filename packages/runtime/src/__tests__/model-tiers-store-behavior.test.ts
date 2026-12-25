// src/__tests__/model-tiers-store-behavior.test.ts
//
// model-tiers-store 行为测试（E9 写服务）：读侧三态 view 映射（toView / 损坏 warn 摘要）、
// 写侧校验拒绝零写入 + 落盘格式（2 空格 + 尾换行）、clear 有覆盖删无覆盖幂等、IO 失败
// 三段信封（B-P5）与 ELOCKED 原样上抛分流。读侧 readEffectiveModelTiers 是 subagent-core
// 单源（本模块只消费不复制语义），打 canned 桩；fs 全真但收敛在 fs-guard 白名单 tmp
//（TAIJI_AGENT_DATA_DIR 指向 mkdtemp——paths 推导随 env 走，不触真盘）。

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const spies = vi.hoisted(() => ({
  readEffectiveModelTiers: vi.fn<(sid?: string, agentDir?: string) => unknown>(),
}))

vi.mock('@zhushanwen/subagent-core', () => ({
  readEffectiveModelTiers: spies.readEffectiveModelTiers,
}))

import {
  clearSessionModelTiers,
  readGlobalModelTiersView,
  readSessionModelTiersView,
  setGlobalModelTiers,
  setSessionModelTiers,
} from '../services/model-tiers/model-tiers-store.js'

const SID = '019c0e58-7a11-7d70-bbbb-5f9d1e83a1a1'

let dataDir: string
let originalDataDir: string | undefined
let warnSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'mt-store-'))
  originalDataDir = process.env.TAIJI_AGENT_DATA_DIR
  process.env.TAIJI_AGENT_DATA_DIR = dataDir
  spies.readEffectiveModelTiers.mockReset()
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  warnSpy.mockRestore()
  if (originalDataDir === undefined) delete process.env.TAIJI_AGENT_DATA_DIR
  else process.env.TAIJI_AGENT_DATA_DIR = originalDataDir
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

function sessionPath(): string {
  return join(dataDir, 'ext-sessions', SID, 'model-tiers.json')
}

function globalPath(): string {
  return join(dataDir, 'agent', 'config', 'model-tiers.json')
}

const TIERS = [
  { id: 'fast', model: 'prov/model-a', thinkingLevel: 'low' },
  { id: 'deep', model: 'prov/model-b', thinkingLevel: 'high' },
]

describe('readSessionModelTiersView 三态映射', () => {
  it('ok/session → source=session + tiers 原样 + path=会话覆盖路径', () => {
    spies.readEffectiveModelTiers.mockReturnValue({
      status: 'ok',
      source: 'session',
      table: { version: 1, tiers: TIERS },
    })
    expect(readSessionModelTiersView(SID)).toEqual({
      status: 'ok',
      source: 'session',
      tiers: TIERS,
      path: sessionPath(),
    })
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it('ok/global → path=全局路径（生效内容来自全局表，定位指向真源文件）', () => {
    spies.readEffectiveModelTiers.mockReturnValue({
      status: 'ok',
      source: 'global',
      table: { version: 1, tiers: [] },
    })
    expect(readSessionModelTiersView(SID)).toEqual({
      status: 'ok',
      source: 'global',
      tiers: [],
      path: globalPath(),
    })
  })

  it('empty → source=none + 空 tiers + path=会话覆盖期望路径（唯一可操作落点）', () => {
    spies.readEffectiveModelTiers.mockReturnValue({ status: 'empty', source: 'none' })
    expect(readSessionModelTiersView(SID)).toEqual({
      status: 'empty',
      source: 'none',
      tiers: [],
      path: sessionPath(),
    })
  })

  it('invalid → 显式错误态（path=损坏文件 + error=原因），warn 一条且被拒字段值脱敏（valueLen 摘要）', () => {
    const reason = 'tiers[0].model "provider/:high:model" must be a "provider/modelId" ref without a ":high" suffix'
    spies.readEffectiveModelTiers.mockReturnValue({
      status: 'invalid',
      source: 'session',
      path: sessionPath(),
      reason,
    })
    const view = readSessionModelTiersView(SID)
    expect(view.status).toBe('invalid')
    if (view.status !== 'invalid') return
    expect(view.path).toBe(sessionPath())
    expect(view.error).toBe(reason)
    // C-P11：日志摘要剥字符串字面量原值（valueLen=<N>），warn 只此一条
    expect(warnSpy).toHaveBeenCalledTimes(1)
    const logged = String(warnSpy.mock.calls[0]?.[0])
    expect(logged).toContain('valueLen=')
    expect(logged).not.toContain('provider/:high:model')
  })
})

describe('readGlobalModelTiersView 三态映射', () => {
  it('ok → path=全局路径；invalid → warn（全局损坏不静默当空表）', () => {
    spies.readEffectiveModelTiers.mockReturnValue({
      status: 'ok',
      source: 'global',
      table: { version: 1, tiers: TIERS },
    })
    expect(readGlobalModelTiersView()).toEqual({
      status: 'ok',
      source: 'global',
      tiers: TIERS,
      path: globalPath(),
    })

    spies.readEffectiveModelTiers.mockReturnValue({
      status: 'invalid',
      source: 'global',
      path: globalPath(),
      reason: 'not an object with version/tiers',
    })
    const view = readGlobalModelTiersView()
    expect(view.status).toBe('invalid')
    // 无字段路径的结构性 reason 本身不含用户值，原样透传（不套 valueLen 摘要）
    expect(view.status === 'invalid' && view.error).toBe('not an object with version/tiers')
    expect(warnSpy).toHaveBeenCalledTimes(1)
  })
})

describe('setSessionModelTiers 写链', () => {
  it('校验拒绝零写入：errors 逐条可读，文件不落地', () => {
    const mutation = setSessionModelTiers(SID, [{ id: 'BAD ID!', model: 'no-slash' }])
    expect(mutation.ok).toBe(false)
    if (mutation.ok) return
    expect(mutation.errors.length).toBeGreaterThan(0)
    expect(existsSync(sessionPath())).toBe(false)
  })

  it('合法表落盘：2 空格缩进 + 尾换行；ok 携带读回终态 view（mkdir 先行）', () => {
    spies.readEffectiveModelTiers.mockImplementation((_sid: string | undefined) => {
      // 读回经 readEffectiveModelTiers 桩：写后读回返回 session 态（模拟覆盖文件已生效）
      return existsSync(sessionPath())
        ? { status: 'ok', source: 'session', table: { version: 1, tiers: TIERS } }
        : { status: 'empty', source: 'none' }
    })
    const mutation = setSessionModelTiers(SID, TIERS)
    expect(mutation.ok).toBe(true)
    if (!mutation.ok) return
    expect(mutation.view).toEqual({
      status: 'ok',
      source: 'session',
      tiers: TIERS,
      path: sessionPath(),
    })
    const raw = readFileSync(sessionPath(), 'utf8')
    expect(raw.endsWith('\n')).toBe(true)
    expect(raw).toContain('\n  "tiers": [')
    // 落盘形态 = { version, tiers } 表（写侧校验规范化补齐 version）
    expect(JSON.parse(raw)).toEqual({ version: 1, tiers: TIERS })
  })

  it('IO 失败统一三段信封：消息含「现象 + 目标路径 + 恢复指引」，cause 挂原始错误', () => {
    // 会话 id 目录被同名**文件**占位 → mkdir(recursive) EEXIST → 包成可操作信封
    mkdirSync(join(dataDir, 'ext-sessions'), { recursive: true })
    writeFileSync(join(dataDir, 'ext-sessions', SID), 'not-a-dir', 'utf8')
    try {
      setSessionModelTiers(SID, TIERS)
      expect.unreachable('IO 失败必须上抛')
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      expect(msg).toContain('[model-tiers] 档位表写入失败')
      expect(msg).toContain(join(dataDir, 'ext-sessions', SID))
      expect(msg).toContain('恢复指引')
    }
  })
})

describe('setGlobalModelTiers 写链', () => {
  it('合法表落全局路径并读回 ok/global view', () => {
    spies.readEffectiveModelTiers.mockImplementation(() =>
      existsSync(globalPath())
        ? { status: 'ok', source: 'global', table: { version: 1, tiers: TIERS } }
        : { status: 'empty', source: 'none' },
    )
    const mutation = setGlobalModelTiers(TIERS)
    expect(mutation.ok).toBe(true)
    if (!mutation.ok) return
    expect(mutation.view).toEqual({
      status: 'ok',
      source: 'global',
      tiers: TIERS,
      path: globalPath(),
    })
    expect(existsSync(globalPath())).toBe(true)
  })
})

describe('clearSessionModelTiers 删覆盖链', () => {
  it('有覆盖文件 → 锁内删除 + 读回回落 view；无覆盖 → 幂等（不建文件）', () => {
    spies.readEffectiveModelTiers.mockReturnValue({ status: 'empty', source: 'none' })
    // 无覆盖：幂等短路（不 mkdir 不 rm）
    const idempotent = clearSessionModelTiers(SID)
    expect(idempotent.status).toBe('empty')
    expect(existsSync(join(dataDir, 'ext-sessions'))).toBe(false)

    // 有覆盖：预检命中 → 锁内 rm → 读回回落 view
    mkdirSync(join(dataDir, 'ext-sessions', SID), { recursive: true })
    writeFileSync(sessionPath(), '{"version":1,"tiers":[]}\n', 'utf8')
    const cleared = clearSessionModelTiers(SID)
    expect(cleared.status).toBe('empty')
    expect(existsSync(sessionPath())).toBe(false)
  })

  it('删除 IO 失败（rm 权限形态模拟：目录占位）→ 三段信封上抛', () => {
    // 覆盖「路径」被同名目录占位：existsSync 命中但 rmSync 报错（EISDIR 形态）
    mkdirSync(join(dataDir, 'ext-sessions', SID), { recursive: true })
    const target = sessionPath()
    mkdirSync(target) // 同名目录占位（非空才难删——放一个子条目）
    writeFileSync(join(target, 'child'), 'x', 'utf8')
    try {
      clearSessionModelTiers(SID)
      expect.unreachable('删除失败必须上抛')
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      expect(msg).toContain('[model-tiers] 档位表恢复继承（删除覆盖文件）失败')
      expect(msg).toContain('恢复指引')
    }
  })
})
