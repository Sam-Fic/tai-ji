/**
 * renderer 取证上下文登记（fix-renderer-crash-recovery F3/F5）。
 *
 * 三张进程内小表 + 一张回查表，回答 render-process-gone 取证行「崩溃的是哪个会话 / 哪个进程 /
 * 活了多久 / 崩之前堆水位多少」：
 * - per-webContents 最近 sessionId：renderer-log（错误上报）与 diagnostics:heap-sample
 *   两条入站通道顺手登记；崩溃时 main 侧无从 renderer 读内存态的通道（进程已死），
 *   最近的入站上报是唯一在场事实（不知道 → null）。
 * - per-webContents 最近一拍堆采样：heap-sample IPC handler 写入；崩溃行 lastHeapSample
 *   直接引用（事件边界采样，零定时器零轮询，ADR-0190）。
 * - per-processId 首现时刻 + per-webContents 最近在场 pid：window-factory 在 webContents
 *   加载完成时登记（崩溃后 getOSProcessId() 返 0，崩溃行只能回查此表），
 *   崩溃行 rendererProcUptimeMs = now - firstSeen（拿不到首现 → null）。
 *
 * 表规模有界：webContents id ≤ 窗口数 + browser drawer 视图数；processId ≤ renderer
 * 进程重建次数；堆采样每 webContents 只留一拍（last-writer-wins，无历史累积）。
 * 条目清理挂 webContents 'closed'（window-factory forget 调用），防多窗口反复开关泄漏。
 * firstSeenAtByProcessId **不在清理范围**（有意取舍）：首现条目存续到进程结束，量级 =
 * 渲染进程重建次数（每次崩溃 +1 条 number→number），无界增长不成立，不建反向索引回收。
 */
import type { RendererHeapSample } from '@taiji/shared'

const lastSessionIdByWebContentsId = new Map<number, string>()
const lastHeapSampleByWebContentsId = new Map<number, RendererHeapSample>()
const firstSeenAtByProcessId = new Map<number, number>()
/** webContents → 最近一次加载完成时在场的渲染进程 OS pid（崩溃后读 getOSProcessId 得 0，只能回查此表）。 */
const lastKnownPidByWebContentsId = new Map<number, number>()

/** 登记某 webContents 最近上报的 sessionId（last-writer-wins）。 */
export function noteRendererSessionId(webContentsId: number, sessionId: string): void {
  lastSessionIdByWebContentsId.set(webContentsId, sessionId)
}

/** 读某 webContents 最近上报的 sessionId；从未上报 null。 */
export function readLastRendererSessionId(webContentsId: number): string | null {
  return lastSessionIdByWebContentsId.get(webContentsId) ?? null
}

/** 记入某 webContents 最近一拍堆采样（last-writer-wins，只留一拍）。 */
export function noteRendererHeapSample(webContentsId: number, sample: RendererHeapSample): void {
  lastHeapSampleByWebContentsId.set(webContentsId, sample)
}

/** 读某 webContents 最近一拍堆采样；从未上报 null。 */
export function readLastRendererHeapSample(webContentsId: number): RendererHeapSample | null {
  return lastHeapSampleByWebContentsId.get(webContentsId) ?? null
}

/**
 * 登记某 webContents 加载完成时在场的渲染进程 OS pid + 进程首现时刻
 * （webContents 加载完成时调用；同 pid 首现幂等——reload 共用同一进程不覆盖）。
 * 崩溃后 getOSProcessId() 返 0（进程已不在），崩溃行的 pid/存活时长只能回查本表。
 */
export function noteRendererProcessForWebContents(webContentsId: number, osPid: number): void {
  if (typeof osPid !== 'number' || !Number.isFinite(osPid) || osPid <= 0) return
  lastKnownPidByWebContentsId.set(webContentsId, osPid)
  if (!firstSeenAtByProcessId.has(osPid)) {
    firstSeenAtByProcessId.set(osPid, Date.now())
  }
}

/** 读某 webContents 最近一次在场的渲染进程 OS pid；从未加载完成 null。 */
export function readLastKnownRendererPid(webContentsId: number): number | null {
  return lastKnownPidByWebContentsId.get(webContentsId) ?? null
}

/**
 * 读某 webContents 渲染进程存活毫秒（按最近在场的 OS pid 查首现表推算；
 * 无登记 → null，「不知道 ≠ 没打点」）。
 */
export function readRendererProcUptimeMs(webContentsId: number): number | null {
  const pid = lastKnownPidByWebContentsId.get(webContentsId)
  if (pid === undefined) return null
  const firstSeenAt = firstSeenAtByProcessId.get(pid)
  if (firstSeenAt === undefined) return null
  return Math.max(0, Date.now() - firstSeenAt)
}

/** webContents 销毁后清该 id 的三张表（窗口关闭链调用，防 Map 无界增长）。 */
export function forgetWebContents(webContentsId: number): void {
  lastSessionIdByWebContentsId.delete(webContentsId)
  lastHeapSampleByWebContentsId.delete(webContentsId)
  lastKnownPidByWebContentsId.delete(webContentsId)
}

/** 测试复位（registry 是模块级单例，vi.resetModules 取不回干净态时显式清）。 */
export function _resetRendererForensicsRegistryForTest(): void {
  lastSessionIdByWebContentsId.clear()
  lastHeapSampleByWebContentsId.clear()
  firstSeenAtByProcessId.clear()
  lastKnownPidByWebContentsId.clear()
}
