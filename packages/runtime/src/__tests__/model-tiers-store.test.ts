// src/__tests__/model-tiers-store.test.ts
//
// model-tiers-store 模块加载 smoke（prune 机器变异保护面）：
// 变异摘除 store 内任意保护行（withFileLockSync 包裹 / writeIoEnvelope /
// summarizeReasonForLog / regularFileGate 邻接面）→ 本文件真实 import 即编译红。
// 行为级证明（clear 锁线性化 / warn 摘要 / FIFO 门）由 R1 交付探针完成
// （run/fix-r1.report.md 验证表）与 B16/B19 真机探针承担；本文件只锚「模块可加载 +
// 失败面形态」，不触真盘（fs-guard 白名单纪律）。

import { describe, expect, it } from 'vitest'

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
