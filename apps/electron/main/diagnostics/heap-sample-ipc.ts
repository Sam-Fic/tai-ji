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
import { ipcMain } from 'electron'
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
 * @param event invoke 事件（webContents id 取 event.sender.id 权威值，不信任自报）
 * @param payload renderer 上报（不可信输入，运行时再校验）
 */
export function handleHeapSampleReport(event: { sender?: { id?: unknown } } | undefined, payload: unknown): void {
  try {
    if (!isHeapSamplePayload(payload)) return
    const webContentsId = typeof event?.sender?.id === 'number' ? event.sender.id : -1
    if (webContentsId >= 0) {
      noteRendererHeapSample(webContentsId, payload)
      if (payload.activeSessionId) noteRendererSessionId(webContentsId, payload.activeSessionId)
    }
    mainLogger.info('[heap-sample] renderer heap snapshot at event boundary', {
      webContentsId,
      trigger: payload.trigger,
      at: payload.at,
      ...(payload.usedJSHeapSize !== undefined ? { usedJSHeapSize: payload.usedJSHeapSize } : {}),
      ...(payload.jsHeapSizeLimit !== undefined ? { jsHeapSizeLimit: payload.jsHeapSizeLimit } : {}),
      ...(payload.totalJSHeapSize !== undefined ? { totalJSHeapSize: payload.totalJSHeapSize } : {}),
      ...(payload.activeSessionId ? { sessionId: payload.activeSessionId } : {}),
      ...(payload.sessionCount !== undefined ? { sessionCount: payload.sessionCount } : {}),
      ...(payload.partitionCount !== undefined ? { partitionCount: payload.partitionCount } : {}),
      ...(payload.hydratedCount !== undefined ? { hydratedCount: payload.hydratedCount } : {}),
      ...(payload.messageEntryCounts ? { messageEntryCounts: payload.messageEntryCounts } : {}),
    })
  // eslint-disable-next-line taste/no-silent-catch -- 诊断通道自身故障不得外抛成 invoke rejection（对齐 renderer-log-handler 容错契约）
  } catch {
    // no-op
  }
}

// ── payload 运行时校验（不可信输入，对齐 renderer-log-handler 同款形态）────────

const VALID_TRIGGERS: ReadonlySet<string> = new Set(['session-switch', 'history-loaded', 'window-focus'])

function isHeapSamplePayload(v: unknown): v is RendererHeapSample {
  if (typeof v !== 'object' || v === null) return false
  const p = v as Record<string, unknown>
  if (!VALID_TRIGGERS.has(p.trigger as string)) return false
  if (typeof p.at !== 'string' || p.at.length === 0) return false
  for (const key of ['usedJSHeapSize', 'totalJSHeapSize', 'jsHeapSizeLimit'] as const) {
    if (p[key] !== undefined && typeof p[key] !== 'number') return false
  }
  if (p.activeSessionId !== undefined && typeof p.activeSessionId !== 'string') return false
  if (p.messageEntryCounts !== undefined) {
    if (typeof p.messageEntryCounts !== 'object' || p.messageEntryCounts === null) return false
    const counts = Object.entries(p.messageEntryCounts as Record<string, unknown>)
    if (counts.length > MAX_SESSION_COUNT_ENTRIES) return false
    for (const [sid, count] of counts) {
      if (typeof sid !== 'string' || typeof count !== 'number') return false
    }
  }
  return true
}
