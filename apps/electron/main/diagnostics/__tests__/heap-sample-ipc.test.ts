/**
 * heap-sample-ipc 单测（fix-renderer-crash-recovery F5 main 侧）。
 *
 * 覆盖：注册幂等 + 通道常量接线；payload 运行时校验（合法 / 非法 trigger / 非法
 * messageEntryCounts / 超上限截断拒绝）；登记链（per-webContents 最近一拍 + 最近
 * sessionId）；mainLogger 落盘字段；handler 零抛错（畸形 event 不外抛）。
 * electron mock 捕获 ipcMain.handle（logs/__tests__/renderer-log-handler.test.ts 同款形态）。
 * 运行：cd apps/electron/main && npx vitest run diagnostics/__tests__/heap-sample-ipc.test.ts
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const electronStubs = vi.hoisted(() => ({
  handle: vi.fn(),
}))

vi.mock('electron', () => ({
  ipcMain: { handle: electronStubs.handle },
}))

const mainLoggerStubs = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}))

vi.mock('../../logs/main-logger.js', () => ({ mainLogger: mainLoggerStubs }))

import { DIAGNOSTICS_HEAP_SAMPLE } from '@taiji/shared'
import {
  registerHeapSampleHandler,
  handleHeapSampleReport,
} from '../heap-sample-ipc.js'
import {
  _resetRendererForensicsRegistryForTest,
  readLastRendererHeapSample,
  readLastRendererSessionId,
} from '../renderer-forensics-registry.js'

const SAMPLE = {
  at: '2026-11-30T00:00:00Z',
  trigger: 'window-focus' as const,
  usedJSHeapSize: 123,
  totalJSHeapSize: 456,
  jsHeapSizeLimit: 4096,
  activeSessionId: 'sid-1',
  sessionCount: 3,
  partitionCount: 2,
  hydratedCount: 1,
  lruMaxSessions: 8,
  messageEntryCounts: { 'sid-1': 12, 'sid-2': 3 },
}

const EVENT: { sender?: { id?: unknown } } = { sender: { id: 42 } }

describe('heap-sample-ipc', () => {
  beforeEach(() => {
    electronStubs.handle.mockClear()
    for (const fn of Object.values(mainLoggerStubs)) fn.mockClear()
    _resetRendererForensicsRegistryForTest()
  })

  it('注册：DIAGNOSTICS_HEAP_SAMPLE 通道 handle 一次；重复注册幂等', () => {
    registerHeapSampleHandler()
    expect(electronStubs.handle).toHaveBeenCalledTimes(1)
    const [channel, handler] = electronStubs.handle.mock.calls[0] as [string, unknown]
    expect(channel).toBe(DIAGNOSTICS_HEAP_SAMPLE)
    expect(typeof handler).toBe('function')
    registerHeapSampleHandler()
    expect(electronStubs.handle).toHaveBeenCalledTimes(1)
  })

  it('合法 payload：registry 记最近一拍 + 最近 sessionId，mainLogger.info 落盘', () => {
    handleHeapSampleReport(EVENT, SAMPLE)
    expect(readLastRendererHeapSample(42)).toEqual(SAMPLE)
    expect(readLastRendererSessionId(42)).toBe('sid-1')
    expect(mainLoggerStubs.info).toHaveBeenCalledTimes(1)
    const [message, meta] = mainLoggerStubs.info.mock.calls[0] as [string, Record<string, unknown>]
    expect(message).toContain('heap')
    expect(meta.webContentsId).toBe(42)
    expect(meta.trigger).toBe('window-focus')
    expect(meta.usedJSHeapSize).toBe(123)
    expect(meta.sessionId).toBe('sid-1')
    expect(meta.partitionCount).toBe(2)
  })

  it('非法 payload：整条丢弃（不登记不落盘）；合法 payload + 畸形 event 零抛错且仍落盘（webContentsId 未知）', () => {
    expect(() => handleHeapSampleReport(EVENT, { ...SAMPLE, trigger: 'evil' })).not.toThrow()
    expect(() => handleHeapSampleReport(EVENT, { ...SAMPLE, at: '' })).not.toThrow()
    expect(() => handleHeapSampleReport(EVENT, { ...SAMPLE, messageEntryCounts: 'evil' })).not.toThrow()
    expect(readLastRendererHeapSample(42)).toBeNull()
    expect(mainLoggerStubs.info).not.toHaveBeenCalled()
    // sender 缺失（webContentsId 未知）：登记跳过、落盘照常（采样本身仍有效）
    expect(() => handleHeapSampleReport(undefined, SAMPLE)).not.toThrow()
    expect(() => handleHeapSampleReport({ sender: {} }, SAMPLE)).not.toThrow()
    expect(readLastRendererHeapSample(42)).toBeNull()
    expect(mainLoggerStubs.info).toHaveBeenCalledTimes(2)
  })

  it('messageEntryCounts 超 64 条上限拒绝（防畸形 payload 撑爆日志行）', () => {
    const counts: Record<string, number> = {}
    for (let i = 0; i < 65; i++) counts[`sid-${i}`] = i
    expect(() => handleHeapSampleReport(EVENT, { ...SAMPLE, messageEntryCounts: counts })).not.toThrow()
    expect(mainLoggerStubs.info).not.toHaveBeenCalled()
  })
})
