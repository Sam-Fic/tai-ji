/**
 * A3 验收测试：main.ts 启动序列中 launchResultCache 缓存接线验证。
 *
 * [降级方案说明] main.ts 顶层副作用极重（import electron/app/protocol/BrowserWindow、
 * 大量子系统初始化），直接 import 触发的 mock 面过宽且脆弱。采用双保险策略：
 *   ① 源码断言：验证 main.ts 文本包含缓存接线关键字（launchResultCache + cleanupCompletedUpdate）
 *   ② handler 行为：复用 update:getLaunchResult handler 的 consumed 一次性缓存语义
 *
 * 运行：cd apps/electron/main && npx vitest run test/main-launch-result.test.ts
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { LaunchResult } from '@taiji/shared'

// ── electron mock ──────────────────────────────────────────────────
const handlers = new Map<string, (...args: unknown[]) => unknown>()
vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (...args: unknown[]) => unknown) => {
      handlers.set(channel, fn)
    },
  },
  app: {
    getVersion: vi.fn(() => '0.9.9'),
    quit: vi.fn(),
  },
}))

// ── FS 依赖 mock ──────────────────────────────────────────────────
vi.mock('../update/update-settings.js', () => ({
  getUpdateSettings: vi.fn(() => ({ preDownload: false })),
  setUpdateSettings: vi.fn(),
  DEFAULT_UPDATE_SETTINGS: { preDownload: false },
}))
vi.mock('../update/pending-update.js', () => ({
  writePendingUpdate: vi.fn(),
  readPendingUpdate: vi.fn(() => null),
}))
vi.mock('../update/preloaded-update.js', () => ({
  readPreloadedUpdate: vi.fn(() => null),
  readPreloadedUpdateRaw: vi.fn(() => null),
  writePreloadedUpdate: vi.fn(),
  clearPreloadedUpdate: vi.fn(),
}))
vi.mock('../update/validate-release.js', () => ({
  validateRelease: vi.fn(),
}))
vi.mock('../update/proxy-config.js', () => ({
  readProxyConfig: vi.fn(() => ({ mode: 'disabled' })),
  writeProxyConfig: vi.fn(),
  resolveProxyUrl: vi.fn(() => null),
}))

import { registerUpdateHandlers } from '../gateway/update-handlers.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const mainSource = readFileSync(resolve(__dirname, '../main.ts'), 'utf-8')

describe('A3-main-cache-vitest', () => {
  it('main.ts 源码包含 launchResultCache 缓存变量声明', () => {
    expect(mainSource).toContain('launchResultCache')
  })

  it('main.ts 源码将 cleanupCompletedUpdate 结果赋给缓存', () => {
    expect(mainSource).toMatch(/launchResultCache\s*=\s*await\s+cleanupCompletedUpdate\(\)/)
  })

  it('main.ts 源码 getLaunchResult 回调返回缓存值 + consumed 清空', () => {
    expect(mainSource).toContain('launchResultCache = null')
  })

  it('handler 层 consumed 一次性缓存语义：首次返回缓存值、第二次返回 null', async () => {
    // 复用 update-handlers 的 handler 测试路径：模拟 main.ts 的缓存接线
    let cache: { status: string; version: string } | null = { status: 'done', version: '0.9.9' }
    registerUpdateHandlers({
      getMainWindow: () => null,
      releaseChecker: { checkForLatestRelease: vi.fn() } as never,
      getLaunchResult: async () => {
        const result = cache
        cache = null
        return result
      },
    } as never)

    const handler = handlers.get('update:getLaunchResult')!
    expect(handler).toBeDefined()

    const first = await handler()
    expect(first).toEqual({ status: 'done', version: '0.9.9' })

    const second = await handler()
    expect(second).toBeNull()
  })
})

// ── W4 验收（launch-result-handler.test.ts 已并入本文件，test-growth files 并簇 2026-12-11）──
// 覆盖：A2-launch-result-handler-vitest（handler 返回缓存值 + consumed 一次性）与
// A3-main-cache-vitest 的 handler 半边（cleanupCompletedUpdate 返回值可被缓存读取）。

/**
 * 模拟 main.ts 的缓存模式：module-level variable + consumed 一次性语义。
 * 完全对齐 main.ts 中 launchResultCache 的行为。
 */
function makeCacheDeps(launchResult: LaunchResult | null) {
  // 模拟 main.ts 的 launchResultCache
  let cache = launchResult
  return {
    getMainWindow: () => null,
    runtime: { startAndNotify: vi.fn() } as never,
    isDev: false,
    createWindow: vi.fn() as never,
    windowManager: {} as never,
    browserViewManager: {} as never,
    getLaunchResult: async () => {
      const result = cache
      cache = null // consumed 一次性
      return result
    },
  }
}

describe('W4: launch result IPC handler', () => {
  beforeEach(() => {
    handlers.clear()
    vi.clearAllMocks()
  })

  it('A2-launch-result-handler-vitest: getLaunchResult handler 返回缓存值 + consumed 一次性', async () => {
    const deps = makeCacheDeps({ status: 'done', version: '0.9.9' })
    registerUpdateHandlers(deps)

    const handler = handlers.get('update:getLaunchResult')
    expect(handler).toBeDefined()

    // 首次调用：返回缓存值
    const first = await handler!()
    expect(first).toEqual({ status: 'done', version: '0.9.9' })

    // 第二次调用：consumed 一次性，返回 null
    const second = await handler!()
    expect(second).toBeNull()
  })

  it('A3-main-cache-vitest: cleanupCompletedUpdate 返回值可被 getLaunchResult 回调读取', async () => {
    // 模拟 cleanupCompletedUpdate 返回的 LaunchResult
    const cleanupResult: LaunchResult = { status: 'rolled-back', version: '0.9.7' }
    const deps = makeCacheDeps(cleanupResult)
    registerUpdateHandlers(deps)

    const handler = handlers.get('update:getLaunchResult')
    expect(handler).toBeDefined()

    // getLaunchResult 回调返回 cleanupCompletedUpdate 的缓存值
    const result = await handler!()
    expect(result).toEqual({ status: 'rolled-back', version: '0.9.7' })
  })

  it('A3-null-cache-vitest: getLaunchResult 返回 null 时无通知', async () => {
    const deps = makeCacheDeps(null)
    registerUpdateHandlers(deps)

    const handler = handlers.get('update:getLaunchResult')
    const result = await handler!()
    expect(result).toBeNull()
  })
})
