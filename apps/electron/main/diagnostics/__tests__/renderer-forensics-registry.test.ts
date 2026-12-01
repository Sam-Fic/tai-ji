/**
 * renderer-forensics-registry 单测（fix-renderer-crash-recovery F3/F5 供数链）。
 *
 * 覆盖：最近 sessionId 登记/读取、最近一拍堆采样 last-writer-wins、进程首现幂等
 * （同 pid 不被后续加载覆盖）与存活毫秒推算、非法入参 null（不知道 ≠ 没打点）、
 * forgetWebContents 清理语义。
 * 运行：cd apps/electron/main && npx vitest run diagnostics/__tests__/renderer-forensics-registry.test.ts
 */
import { describe, it, expect, beforeEach } from 'vitest'
import {
  noteRendererSessionId,
  readLastRendererSessionId,
  noteRendererHeapSample,
  readLastRendererHeapSample,
  noteRendererProcessForWebContents,
  readLastKnownRendererPid,
  readRendererProcUptimeMs,
  forgetWebContents,
  _resetRendererForensicsRegistryForTest,
} from '../renderer-forensics-registry.js'
import type { RendererHeapSample } from '@taiji/shared'

const SAMPLE: RendererHeapSample = {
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
    const first = { ...SAMPLE, trigger: 'session-switch' as const }
    noteRendererHeapSample(3, first)
    expect(readLastRendererHeapSample(3)).toEqual(first)
    noteRendererHeapSample(3, SAMPLE)
    expect(readLastRendererHeapSample(3)).toEqual(SAMPLE)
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
    noteRendererHeapSample(4, SAMPLE)
    noteRendererProcessForWebContents(4, 777)
    noteRendererSessionId(5, 'sid-y')
    forgetWebContents(4)
    expect(readLastRendererSessionId(4)).toBeNull()
    expect(readLastRendererHeapSample(4)).toBeNull()
    expect(readLastKnownRendererPid(4)).toBeNull()
    expect(readLastRendererSessionId(5)).toBe('sid-y')
  })
})
