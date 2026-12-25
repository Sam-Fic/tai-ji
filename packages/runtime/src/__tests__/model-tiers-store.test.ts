// src/__tests__/model-tiers-store.test.ts
//
// model-tiers-store 模块加载 smoke（prune 机器变异保护面）：
// 变异摘除 store 内任意保护行（withFileLockSync 包裹 / writeIoEnvelope /
// summarizeReasonForLog / regularFileGate 邻接面）→ 本文件真实 import 即编译红。
// 行为级证明（clear 锁线性化 / warn 摘要 / FIFO 门）由 R1 交付探针完成
// （run/fix-r1.report.md 验证表）与 B16/B19 真机探针承担；本文件只锚「模块可加载 +
// 失败面形态」，不触真盘（fs-guard 白名单纪律）。

import { describe, expect, it, vi } from 'vitest'

const spies = vi.hoisted(() => ({
  existsSync: vi.fn<() => boolean>(() => false),
  mkdirSync: vi.fn(),
  rmSync: vi.fn(),
}))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    default: { ...actual, existsSync: spies.existsSync, mkdirSync: spies.mkdirSync, rmSync: spies.rmSync },
    existsSync: spies.existsSync,
    mkdirSync: spies.mkdirSync,
    rmSync: spies.rmSync,
  }
})

import * as store from '../services/model-tiers/model-tiers-store.js'

describe('model-tiers-store 加载面（prune 变异保护）', () => {
  it('导出面完整（五个入口在场——模块真实编译加载）', () => {
    expect(typeof store.readSessionModelTiersView).toBe('function')
    expect(typeof store.readGlobalModelTiersView).toBe('function')
    expect(typeof store.setSessionModelTiers).toBe('function')
    expect(typeof store.setGlobalModelTiers).toBe('function')
    expect(typeof store.clearSessionModelTiers).toBe('function')
  })

  it('非法 sessionId fail-fast（isPiSessionId 门在触盘之前）', () => {
    expect(() => store.readSessionModelTiersView('../escape')).toThrow()
    expect(() => store.clearSessionModelTiers('../escape')).toThrow()
  })
})

describe('R1-N12 clear 幂等零写（mock fs 分流，零真盘）', () => {
  it('无覆盖文件时 clear 走预检短路：不建目录不进锁（mkdirSync 零调用）', () => {
    spies.existsSync.mockReturnValue(false)
    store.clearSessionModelTiers('019c0e58-7a11-7d70-bbbb-5f9d1e83a1a1')
    expect(spies.mkdirSync).not.toHaveBeenCalled()
    expect(spies.rmSync).not.toHaveBeenCalled()
    spies.existsSync.mockReturnValue(true)
  })
})
