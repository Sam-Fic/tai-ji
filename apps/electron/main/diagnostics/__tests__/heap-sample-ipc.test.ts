/**
 * heap-sample-ipc 单测（fix-renderer-crash-recovery F5 main 侧 + frontend-incremental F11/Stage 3）。
 *
 * 覆盖：注册幂等 + 通道常量接线；payload 运行时校验（合法 / 非法 trigger / 非法
 * messageEntryCounts / 超上限截断拒绝 / 细分计数非有限数拒绝）；登记链（per-webContents
 * 最近一拍 + 最近 sessionId）；mainLogger 落盘字段；main 侧观测维度（workingSetSizeKB
 * 按 renderer OS pid 匹配 + mainRssBytes/mainHeapUsedBytes + app/AppMetrics 缺席优雅省略）；
 * handler 零抛错（畸形 event 不外抛）。
 * electron mock 捕获 ipcMain.handle（logs/__tests__/renderer-log-handler.test.ts 同款形态；
 * app/webContents 为被测模块的 electron 消费点，键必须存在——mock 工厂缺键的导出访问会抛）。
 * 运行：cd apps/electron/main && npx vitest run diagnostics/__tests__/heap-sample-ipc.test.ts
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const electronStubs = vi.hoisted(() => ({
  handle: vi.fn(),
  // app.getAppMetrics / webContents.fromId：缺省无实现（返回 undefined）= 优雅缺席形态
  getAppMetrics: vi.fn<() => unknown>(() => undefined),
  fromId: vi.fn<(id: number) => unknown>(() => undefined),
}))

vi.mock('electron', () => ({
  ipcMain: { handle: electronStubs.handle },
  app: { getAppMetrics: electronStubs.getAppMetrics },
  webContents: { fromId: electronStubs.fromId },
}))

const mainLoggerStubs = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}))

vi.mock('../../logs/main-logger.js', () => ({ mainLogger: mainLoggerStubs }))

import { DIAGNOSTICS_HEAP_SAMPLE } from '@taiji/shared'
import type { RendererHeapSample } from '@taiji/shared'
import {
  registerHeapSampleHandler,
  handleHeapSampleReport,
} from '../heap-sample-ipc.js'
import {
  _resetRendererForensicsRegistryForTest,
  forgetWebContents,
  noteRendererHeapSample,
  noteRendererProcessForWebContents,
  noteRendererSessionId,
  readLastKnownRendererPid,
  readLastRendererHeapSample,
  readLastRendererSessionId,
  readRendererProcUptimeMs,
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

const EVENT: { sender?: { id?: unknown; getOSProcessId?: unknown } } = { sender: { id: 42 } }

describe('heap-sample-ipc', () => {
  beforeEach(() => {
    electronStubs.handle.mockClear()
    electronStubs.getAppMetrics.mockClear()
    electronStubs.getAppMetrics.mockImplementation(() => undefined)
    electronStubs.fromId.mockClear()
    electronStubs.fromId.mockImplementation(() => undefined)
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

  it('细分计数 6 字段：合法在场透传落盘；任一字段非有限数整条拒收', () => {
    const withCounts = {
      ...SAMPLE,
      mainPartitionCount: 2,
      virtualPartitionCount: 5,
      foldStateCount: 7,
      entryStateCount: 11,
      lruTrackedCount: 13,
      totalMessages: 1234,
    }
    handleHeapSampleReport(EVENT, withCounts)
    expect(mainLoggerStubs.info).toHaveBeenCalledTimes(1)
    const [, meta] = mainLoggerStubs.info.mock.calls[0] as [string, Record<string, unknown>]
    expect(meta.mainPartitionCount).toBe(2)
    expect(meta.virtualPartitionCount).toBe(5)
    expect(meta.foldStateCount).toBe(7)
    expect(meta.entryStateCount).toBe(11)
    expect(meta.lruTrackedCount).toBe(13)
    expect(meta.totalMessages).toBe(1234)
    // 任一字段在场但非有限数 → 整条拒收（校验语义拒收，不静默改写）
    for (const bad of ['x', Number.NaN, Number.POSITIVE_INFINITY, null]) {
      expect(() => handleHeapSampleReport(EVENT, { ...withCounts, totalMessages: bad })).not.toThrow()
    }
    expect(mainLoggerStubs.info).toHaveBeenCalledTimes(1)
    // 缺席合法（不知道 ≠ 没打点）：不带 6 字段照常落盘
    handleHeapSampleReport(EVENT, { ...SAMPLE })
    expect(mainLoggerStubs.info).toHaveBeenCalledTimes(2)
    const [, metaWithout] = mainLoggerStubs.info.mock.calls[1] as [string, Record<string, unknown>]
    expect(metaWithout.mainPartitionCount).toBeUndefined()
    expect(metaWithout.totalMessages).toBeUndefined()
  })

  it('workingSetSizeKB：sender.getOSProcessId 主通道按 pid 匹配 AppMetrics；main 自身内存字段在场', () => {
    const event = { sender: { id: 42, getOSProcessId: () => 4242 } }
    electronStubs.getAppMetrics.mockImplementation(() => [
      { pid: 999, memory: { workingSetSize: 1111 } },
      { pid: 4242, memory: { workingSetSize: 777 } },
    ])
    handleHeapSampleReport(event, SAMPLE)
    expect(mainLoggerStubs.info).toHaveBeenCalledTimes(1)
    const [, meta] = mainLoggerStubs.info.mock.calls[0] as [string, Record<string, unknown>]
    expect(meta.workingSetSizeKB).toBe(777)
    expect(typeof meta.mainRssBytes).toBe('number')
    expect(Number.isFinite(meta.mainRssBytes)).toBe(true)
    expect(typeof meta.mainHeapUsedBytes).toBe('number')
    expect(Number.isFinite(meta.mainHeapUsedBytes)).toBe(true)
  })

  it('workingSetSizeKB：sender 主通道缺席时 webContents.fromId 同名读口兜底；PID 无匹配/缺席则字段省略', () => {
    // 主通道缺席 → fromId(42) 兑底返回带 getOSProcessId 的形态
    electronStubs.fromId.mockImplementation(() => ({ getOSProcessId: () => 5150 }))
    electronStubs.getAppMetrics.mockImplementation(() => [{ pid: 5150, memory: { workingSetSize: 888 } }])
    handleHeapSampleReport(EVENT, SAMPLE)
    expect(electronStubs.fromId).toHaveBeenCalledWith(42)
    const [, meta] = mainLoggerStubs.info.mock.calls[0] as [string, Record<string, unknown>]
    expect(meta.workingSetSizeKB).toBe(888)
    // PID 无匹配 → 省略
    electronStubs.getAppMetrics.mockImplementation(() => [{ pid: 9999, memory: { workingSetSize: 1 } }])
    const event5150 = { sender: { id: 42, getOSProcessId: () => 5150 } }
    handleHeapSampleReport(event5150, SAMPLE)
    const [, metaNoMatch] = mainLoggerStubs.info.mock.calls[1] as [string, Record<string, unknown>]
    expect(metaNoMatch.workingSetSizeKB).toBeUndefined()
    // metrics 形态异常（非数组）→ 省略且零抛错
    electronStubs.getAppMetrics.mockImplementation(() => 'evil')
    expect(() => handleHeapSampleReport(event5150, SAMPLE)).not.toThrow()
    const [, metaEvil] = mainLoggerStubs.info.mock.calls[2] as [string, Record<string, unknown>]
    expect(metaEvil.workingSetSizeKB).toBeUndefined()
  })

  it('app.getAppMetrics 抛错：零抛错、workingSetSizeKB 省略、其余落盘照常', () => {
    electronStubs.getAppMetrics.mockImplementation(() => {
      throw new Error('metrics boom')
    })
    const event = { sender: { id: 42, getOSProcessId: () => 4242 } }
    expect(() => handleHeapSampleReport(event, SAMPLE)).not.toThrow()
    expect(mainLoggerStubs.info).toHaveBeenCalledTimes(1)
    const [, meta] = mainLoggerStubs.info.mock.calls[0] as [string, Record<string, unknown>]
    expect(meta.workingSetSizeKB).toBeUndefined()
    expect(meta.partitionCount).toBe(2)
  })
})

// ── renderer-forensics-registry 单测（fix-renderer-crash-recovery F3/F5 供数链）──────
//
// 覆盖：最近 sessionId 登记/读取、最近一拍堆采样 last-writer-wins、进程首现幂等
// （同 pid 不被后续加载覆盖）与存活毫秒推算、非法入参 null（不知道 ≠ 没打点）、
// forgetWebContents 清理语义。

const REGISTRY_SAMPLE: RendererHeapSample = {
  at: '2026-11-30T00:00:00Z',
  trigger: 'window-focus',
  usedJSHeapSize: 100,
  jsHeapSizeLimit: 1000,
}

describe('renderer-forensics-registry', () => {
  beforeEach(() => {
    _resetRendererForensicsRegistryForTest()
  })

  it('最近 sessionId：登记后可读，未登记为 null（不知道 ≠ 没打点）', () => {
    expect(readLastRendererSessionId(1)).toBeNull()
    noteRendererSessionId(1, 'sid-a')
    expect(readLastRendererSessionId(1)).toBe('sid-a')
    noteRendererSessionId(1, 'sid-b')
    expect(readLastRendererSessionId(1)).toBe('sid-b')
    expect(readLastRendererSessionId(2)).toBeNull()
  })

  it('最近一拍堆采样：last-writer-wins 只留一拍，未上报 null', () => {
    expect(readLastRendererHeapSample(3)).toBeNull()
    const first = { ...REGISTRY_SAMPLE, trigger: 'session-switch' as const }
    noteRendererHeapSample(3, first)
    expect(readLastRendererHeapSample(3)).toEqual(first)
    noteRendererHeapSample(3, REGISTRY_SAMPLE)
    expect(readLastRendererHeapSample(3)).toEqual(REGISTRY_SAMPLE)
  })

  it('进程首现：webContents 加载完成登记 OS pid（首现幂等，同 pid 不被覆盖）；崩溃后按 webContents 回查 pid 与存活时长；非法 pid 拒登记', () => {
    // 未登记：全 null
    expect(readLastKnownRendererPid(9)).toBeNull()
    expect(readRendererProcUptimeMs(9)).toBeNull()
    // 非法 pid（崩溃后 getOSProcessId 返 0 的形态）拒登记
    noteRendererProcessForWebContents(9, 0)
    expect(readLastKnownRendererPid(9)).toBeNull()
    // 正常登记后可回查
    noteRendererProcessForWebContents(9, 4242)
    expect(readLastKnownRendererPid(9)).toBe(4242)
    const first = readRendererProcUptimeMs(9)
    expect(first).not.toBeNull()
    expect(first as number).toBeGreaterThanOrEqual(0)
    // 同 pid 再登记（reload）不覆盖首现：存活时长继续增长而非重置
    noteRendererProcessForWebContents(9, 4242)
    expect(readRendererProcUptimeMs(9) as number).toBeGreaterThanOrEqual(first as number)
  })

  it('forgetWebContents：清该 webContents 三张表，不影响其他 id', () => {
    noteRendererSessionId(4, 'sid-x')
    noteRendererHeapSample(4, REGISTRY_SAMPLE)
    noteRendererProcessForWebContents(4, 777)
    noteRendererSessionId(5, 'sid-y')
    forgetWebContents(4)
    expect(readLastRendererSessionId(4)).toBeNull()
    expect(readLastRendererHeapSample(4)).toBeNull()
    expect(readLastKnownRendererPid(4)).toBeNull()
    expect(readLastRendererSessionId(5)).toBe('sid-y')
  })
})
