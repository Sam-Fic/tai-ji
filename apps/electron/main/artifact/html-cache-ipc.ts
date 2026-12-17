/**
 * artifact:* IPC handler（remote-host-parity E9/E10/F11 桌面缓存拉取链的 main 侧入口）。
 *
 * 两条 invoke 通道（通道名 SSOT = @taiji/shared ipc-channels）：
 * - `artifact:cache-put`：renderer 经 WS `file.readBinary` 拉到产物字节（base64）后委托
 *   main 原子落盘 html-cache（写盘与归属校验在 ./html-cache.ts，本文件只做 IPC 两侧职责）
 * - `artifact:loopback-url`：取带本地票据的 loopback URL（端点与票据在 ./loopback-server.ts）
 *
 * payload 运行时再校验（image-cache-ipc 同款信任边界）：renderer 在崩溃/中毒状态下可能
 * 发出畸形 payload，类型不作信任依据；校验失败回结构化 reason，不 throw（invoke 无
 * rejection 面）。
 */
import { ipcMain } from 'electron'
import type { IpcMainInvokeEvent } from 'electron'
import type {
  ArtifactCachePutPayload,
  ArtifactCachePutResult,
  ArtifactCachePutFailureReason,
  ArtifactLoopbackUrlPayload,
  ArtifactLoopbackUrlResult,
} from '@taiji/shared'
import { ARTIFACT_CACHE_PUT, ARTIFACT_LOOPBACK_URL } from '@taiji/shared'
import { isPiSessionId } from '@taiji/shared/paths'

import { isHtmlCacheBytesWithinLimit, writeHtmlCacheEntry } from './html-cache.js'
import { getArtifactLoopbackServer } from './loopback-server.js'

/** cache-put payload 宽校验（字段类型不对齐 → invalid，不整批 throw）。 */
function toCachePutPayload(raw: unknown): ArtifactCachePutPayload | null {
  if (typeof raw !== 'object' || raw === null) return null
  const p = raw as Record<string, unknown>
  if (typeof p.sessionId !== 'string' || typeof p.relPath !== 'string' || typeof p.base64 !== 'string') {
    return null
  }
  return { sessionId: p.sessionId, relPath: p.relPath, base64: p.base64 }
}

function toLoopbackUrlPayload(raw: unknown): ArtifactLoopbackUrlPayload | null {
  if (typeof raw !== 'object' || raw === null) return null
  const p = raw as Record<string, unknown>
  if (typeof p.sessionId !== 'string' || typeof p.relPath !== 'string' || typeof p.revision !== 'number') {
    return null
  }
  return { sessionId: p.sessionId, relPath: p.relPath, revision: p.revision }
}

/**
 * 注册 artifact:* 两条 handler（ipc-handlers.ts 聚合点单行调用；loopback 端点由 main.ts
 * whenReady 装配——handler 内经 getArtifactLoopbackServer 现查，端点未就绪回 unavailable）。
 */
export function registerArtifactCacheHandlers(): void {
  ipcMain.handle(ARTIFACT_CACHE_PUT, (_event: IpcMainInvokeEvent, raw: unknown): ArtifactCachePutResult => {
    const payload = toCachePutPayload(raw)
    if (payload === null) {
      return { ok: false, reason: 'invalid_session' as ArtifactCachePutFailureReason }
    }
    // sessionId 先过同域校验（与路径穿越载荷同一拒绝面——非法 id 不触 fs）。
    if (!isPiSessionId(payload.sessionId)) {
      return { ok: false, reason: 'invalid_session' }
    }
    let bytes: Buffer
    try {
      bytes = Buffer.from(payload.base64, 'base64')
    } catch {
      return { ok: false, reason: 'invalid_path' }
    }
    if (!isHtmlCacheBytesWithinLimit(bytes)) {
      return { ok: false, reason: 'too_large' }
    }
    return writeHtmlCacheEntry(payload.sessionId, payload.relPath, bytes)
  })

  ipcMain.handle(ARTIFACT_LOOPBACK_URL, (_event: IpcMainInvokeEvent, raw: unknown): ArtifactLoopbackUrlResult => {
    const payload = toLoopbackUrlPayload(raw)
    if (payload === null) {
      return { ok: false, reason: 'invalid_session' }
    }
    if (!isPiSessionId(payload.sessionId)) {
      return { ok: false, reason: 'invalid_session' }
    }
    const server = getArtifactLoopbackServer()
    if (server === undefined) {
      // 端点未就绪（装配前竞态 / 启动失败）：显式不可用——renderer 侧按失败态呈现，
      // 不静默返回空 URL。
      return { ok: false, reason: 'unavailable' }
    }
    return server.loopbackUrlOf(payload.sessionId, payload.relPath, payload.revision)
  })
}
