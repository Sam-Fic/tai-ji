/**
 * renderer 堆采样 IPC handler（fix-renderer-crash-recovery F5：事件边界堆可观测）。
 *
 * 经 DIAGNOSTICS_HEAP_SAMPLE（'diagnostics:heap-sample'）通道接收 renderer boot 层
 * heap-observer 在事件边界（session 切换完成 / session.history 加载完成 / 窗口重新聚焦）
 * 采的一拍 V8 堆水位 + 状态画像：
 * - mainLogger 落盘（取证价值：崩溃后回看「崩之前堆水位多少」的时序线）；
 * - per-webContents 最近一拍记入 renderer-forensics-registry（render-process-gone
 *   崩溃行 lastHeapSample 直接引用）；最近 sessionId 同登记（崩溃行 sessionId 来源之一）。
 *
 * **设计边界（ADR-0190 / renderer-log-handler 头注释）**：采样触发全部事件边界，
 * 零定时器零轮询；本通道是诊断数据通道，禁止复用 RENDERER_LOG 错误取证通道（限流
 * 语义与 source 枚举不同域）。
 *
 * handler 零抛错（对齐 renderer-log-handler：renderer 在崩溃/中毒状态下可能发畸形
 * payload，运行时再校验，类型不作信任依据；日志通道自身故障不得放大为 main 崩溃
 * 或 invoke rejection 风暴）。注册范式 = logs/log-retention-ipc.ts（幂等 registered 标志）。
 */
import { app, ipcMain, webContents } from 'electron'
import type { IpcMainInvokeEvent } from 'electron'
import type { RendererHeapSample } from '@taiji/shared'
import { DIAGNOSTICS_HEAP_SAMPLE } from '@taiji/shared'
import { mainLogger } from '../logs/main-logger.js'
import { noteRendererHeapSample, noteRendererSessionId } from './renderer-forensics-registry.js'

/** messageEntryCounts 上限（防恶意/畸形 payload 撑爆日志行；正常画像 ≤ 10 余分区）。 */
const MAX_SESSION_COUNT_ENTRIES = 64

/** 注册堆采样 handler。ipc-handlers.ts 聚合点调用一次；幂等（防「second handler」）。 */
let registered = false

export function registerHeapSampleHandler(): void {
  if (registered) return
  registered = true
  try {
    ipcMain.handle(DIAGNOSTICS_HEAP_SAMPLE, (_event: IpcMainInvokeEvent, payload: unknown) => {
      handleHeapSampleReport(_event, payload)
      // 显式返回 undefined：invoke 方不消费返回值；handler 内部已零抛错，无 rejection 面
      return undefined
    })
    mainLogger.debug('[heap-sample-ipc] registered', { channel: DIAGNOSTICS_HEAP_SAMPLE })
  // eslint-disable-next-line taste/no-silent-catch -- 注册失败（极端：channel 被占）不能炸 main 启动；堆采样缺席只影响取证密度（对齐 renderer-log-handler 注册容错）
  } catch {
    // no-op
  }
}


/**
 * 处理一拍堆采样：校验 → 登记（registry）→ mainLogger 落盘。任何输入/环境异常不外抛。
 *
 * main 侧同步追加观测维度（frontend-incremental F11/Stage 3）：renderer OS PID 对应的
 * workingSetSizeKB（app.getAppMetrics 匹配）与 main 自身 process.memoryUsage()
 * （mainRssBytes / mainHeapUsedBytes）——`performance.memory` 的 20 分钟缓存/桶化读数
 * 由此与真实水位对拍。读取失败静默省略（守零抛错契约）。
 *
 * @param event invoke 事件（webContents id 取 event.sender.id 权威值，不信任自报；
 *              OS pid 经 event.sender.getOSProcessId 主通道，webContents.fromId 同名读口兑底）
 * @param payload renderer 上报（不可信输入，运行时再校验）
 */
export function handleHeapSampleReport(event: HeapSampleEventLike, payload: unknown): void {
  try {
    if (!isHeapSamplePayload(payload)) return
    const webContentsId = typeof event?.sender?.id === 'number' ? event.sender.id : -1
    if (webContentsId >= 0) {
      noteRendererHeapSample(webContentsId, payload)
      if (payload.activeSessionId) noteRendererSessionId(webContentsId, payload.activeSessionId)
    }
    const workingSetSizeKB = readRendererWorkingSetKB(event)
    const mainMemory = readMainMemoryFields()
    mainLogger.info('[heap-sample] renderer heap snapshot at event boundary', {
      webContentsId,
      trigger: payload.trigger,
      at: payload.at,
      ...buildHeapPrimaryLogFields(payload),
      ...buildHeapDerivedCountLogFields(payload),
      ...(workingSetSizeKB !== undefined ? { workingSetSizeKB } : {}),
      ...(mainMemory.mainRssBytes !== undefined ? { mainRssBytes: mainMemory.mainRssBytes } : {}),
      ...(mainMemory.mainHeapUsedBytes !== undefined ? { mainHeapUsedBytes: mainMemory.mainHeapUsedBytes } : {}),
    })
  // eslint-disable-next-line taste/no-silent-catch -- 诊断通道自身故障不得外抛成 invoke rejection（对齐 renderer-log-handler 容错契约）
  } catch {
    // no-op
  }
}

/** 堆水位主字段组（在场才写：undefined = 合法缺席，「不知道 ≠ 没打点」）。 */
function buildHeapPrimaryLogFields(payload: RendererHeapSample): Record<string, unknown> {
  return {
    ...(payload.usedJSHeapSize !== undefined ? { usedJSHeapSize: payload.usedJSHeapSize } : {}),
    ...(payload.jsHeapSizeLimit !== undefined ? { jsHeapSizeLimit: payload.jsHeapSizeLimit } : {}),
    ...(payload.totalJSHeapSize !== undefined ? { totalJSHeapSize: payload.totalJSHeapSize } : {}),
    ...(payload.activeSessionId ? { sessionId: payload.activeSessionId } : {}),
    ...(payload.sessionCount !== undefined ? { sessionCount: payload.sessionCount } : {}),
    ...(payload.partitionCount !== undefined ? { partitionCount: payload.partitionCount } : {}),
    ...(payload.hydratedCount !== undefined ? { hydratedCount: payload.hydratedCount } : {}),
    ...(payload.messageEntryCounts ? { messageEntryCounts: payload.messageEntryCounts } : {}),
  }
}

/** F11/Stage 3 细分计数字段组（在场才写）。 */
function buildHeapDerivedCountLogFields(payload: RendererHeapSample): Record<string, unknown> {
  return {
    ...(payload.mainPartitionCount !== undefined ? { mainPartitionCount: payload.mainPartitionCount } : {}),
    ...(payload.virtualPartitionCount !== undefined ? { virtualPartitionCount: payload.virtualPartitionCount } : {}),
    ...(payload.foldStateCount !== undefined ? { foldStateCount: payload.foldStateCount } : {}),
    ...(payload.entryStateCount !== undefined ? { entryStateCount: payload.entryStateCount } : {}),
    ...(payload.lruTrackedCount !== undefined ? { lruTrackedCount: payload.lruTrackedCount } : {}),
    ...(payload.totalMessages !== undefined ? { totalMessages: payload.totalMessages } : {}),
  }
}

// ── main 侧观测维度采集（F11/Stage 3）──────────────────────────────────
// 全部字段级 try/catch + 在场才写：app/AppMetrics/process.memoryUsage 任一缺席或
// 失败只影响对应字段（「不知道 ≠ 没打点」），不反灌诊断通道。

/** invoke 事件结构面（IpcMainInvokeEvent 的子集；WebContents 的 getOSProcessId 读口）。 */
type HeapSampleSenderLike = {
  id?: unknown
  getOSProcessId?: unknown
}

export type HeapSampleEventLike = { sender?: HeapSampleSenderLike } | undefined

function isOsPid(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0
}

/** renderer OS pid：event.sender.getOSProcessId 主通道；webContents.fromId 同名读口兑底（缺席/失败 undefined）。 */
function readSenderOsPid(event: HeapSampleEventLike): number | undefined {
  const viaSender = event?.sender?.getOSProcessId
  if (typeof viaSender === 'function') {
    const pid = (viaSender as () => unknown).call(event?.sender) as unknown
    if (isOsPid(pid)) return pid
  }
  try {
    const id = event?.sender?.id
    if (typeof id === 'number' && id >= 0 && typeof webContents?.fromId === 'function') {
      const wc: unknown = webContents.fromId(id)
      const viaWc = (wc as { getOSProcessId?: unknown } | undefined)?.getOSProcessId
      if (typeof viaWc === 'function') {
        const pid = (viaWc as () => unknown).call(wc) as unknown
        if (isOsPid(pid)) return pid
      }
    }
  } catch {
    return undefined
  }
  return undefined
}

/**
 * renderer 进程真实工作集（KB）：app.getAppMetrics() 按 renderer OS pid 匹配
 * memory.workingSetSize。app / AppMetrics / pid 任一缺席或不匹配静默省略。
 */
function readRendererWorkingSetKB(event: HeapSampleEventLike): number | undefined {
  try {
    const pid = readSenderOsPid(event)
    if (pid === undefined) return undefined
    const metrics: unknown = typeof app?.getAppMetrics === 'function' ? app.getAppMetrics() : undefined
    if (!Array.isArray(metrics)) return undefined
    for (const entry of metrics) {
      if (typeof entry !== 'object' || entry === null) continue
      const metric = entry as { pid?: unknown; memory?: unknown }
      if (metric.pid !== pid) continue
      const memory = metric.memory as { workingSetSize?: unknown } | undefined
      if (memory && typeof memory.workingSetSize === 'number' && Number.isFinite(memory.workingSetSize)) {
        return memory.workingSetSize
      }
    }
    return undefined
  } catch {
    return undefined
  }
}

/** main 自身内存水位（bytes）；process.memoryUsage 失败整段省略。 */
function readMainMemoryFields(): { mainRssBytes?: number; mainHeapUsedBytes?: number } {
  try {
    const mem = process.memoryUsage()
    return { mainRssBytes: mem.rss, mainHeapUsedBytes: mem.heapUsed }
  } catch {
    return {}
  }
}

// ── payload 运行时校验（不可信输入，对齐 renderer-log-handler 同款形态）────────
//
// 无限流是有意取舍（C-proc-21 静默裁决登记）：堆采样只在事件边界上报（focus / store
// 边沿，零定时器——ADR-0190），触发频率由 renderer 侧物理上界封顶，无需时间窗口限流；
// 字段级校验 + 长度帽已拦畸形 payload 的日志膨胀面。

const VALID_TRIGGERS: ReadonlySet<string> = new Set(['session-switch', 'history-loaded', 'window-focus'])

/** 字符串字段长度帽（对齐 renderer-log-handler 的 MAX_URL_LENGTH 量级；超帽拒收不截断——校验语义拒收，不静默改写）。 */
const MAX_STRING_FIELD_LENGTH = 512

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v)
}

function isNonEmptyStringWithin(v: unknown, max: number): v is string {
  return typeof v === 'string' && v.length > 0 && v.length <= max
}

/** 字段若在场必须是有限数值（undefined = 合法缺席，「不知道 ≠ 没打点」）。 */
function allFiniteNumbersWhenPresent(v: Record<string, unknown>, keys: readonly string[]): boolean {
  return keys.every((k) => v[k] === undefined || isFiniteNumber(v[k]))
}

function isValidCountEntries(v: unknown): boolean {
  if (typeof v !== 'object' || v === null) return false
  const counts = Object.entries(v as Record<string, unknown>)
  if (counts.length > MAX_SESSION_COUNT_ENTRIES) return false
  return counts.every(([sid, count]) => isNonEmptyStringWithin(sid, MAX_STRING_FIELD_LENGTH) && isFiniteNumber(count))
}

function isHeapSamplePayload(v: unknown): v is RendererHeapSample {
  if (typeof v !== 'object' || v === null) return false
  const p = v as Record<string, unknown>
  if (!VALID_TRIGGERS.has(p.trigger as string)) return false
  if (!isNonEmptyStringWithin(p.at, MAX_STRING_FIELD_LENGTH)) return false
  if (!allFiniteNumbersWhenPresent(p, ['usedJSHeapSize', 'totalJSHeapSize', 'jsHeapSizeLimit'])) return false
  if (p.activeSessionId !== undefined && !isNonEmptyStringWithin(p.activeSessionId, MAX_STRING_FIELD_LENGTH)) return false
  if (!allFiniteNumbersWhenPresent(p, ['sessionCount', 'partitionCount', 'hydratedCount', 'lruMaxSessions'])) return false
  // 细分计数（F11/Stage 3）：字段若在场必须是有限数值（undefined = 合法缺席）
  if (
    !allFiniteNumbersWhenPresent(p, [
      'mainPartitionCount',
      'virtualPartitionCount',
      'foldStateCount',
      'entryStateCount',
      'lruTrackedCount',
      'totalMessages',
    ])
  ) {
    return false
  }
  if (p.messageEntryCounts !== undefined && !isValidCountEntries(p.messageEntryCounts)) return false
  return true
}
