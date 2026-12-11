/**
 * attachment-upload —— 图片选择 → writeImage 上传链（r2-s3 G6；B4 裁决仅 image/*）。
 *
 * 通路 = 桌面 handleImagePaste 同构（core session 域 writeImage command——protocol 白名单
 * 既有；安全 sanitize 双层对称：本层剥路径分隔符/控制字符，runtime sessionService 再清一次）。
 * 上传状态落 attachments 模块 per-session Map（状态机与句柄/队列见 shell/attachments.ts 头注
 * ——失败显式错误 + 删除入口，不发占位文本不静默丢附件，spec §10.13）。
 *
 * mobile 债务 W3 三合一：
 * - 上传段单点（S3-C06）：建条目之后的「读文件 → writeImage → 落位/标失败」收敛在
 *   runAttachmentUpload；enqueueUpload = 预检 + 建条目 + 入队 + pump；retryAttachmentUpload =
 *   失败条目回队重跑同一段（File 句柄旁路表在 shell/attachments）。
 * - 失败结构化（S3-C06）：error = { kind, message }——size/type 预检失败不可重试（同 File
 *   重试必然再败，不建句柄）；read = File 句柄读失败（NotReadableError 等）；network =
 *   writeImage RPC 失败；unknown = 无法归类的失败。
 * - 并发上限（S3-B08）：LAN WS 单连接、单帧可达 16MB——多图并发上传会把实时推送通道挤占成
 *   串行巨帧（对话流卡顿、心跳/推送延迟）。ATTACHMENT_UPLOAD_CONCURRENCY = 2，纯事件驱动
 *   pump（runAttachmentUpload finally 再 pump——无定时器，ADR-0190）。
 */
import * as sessionApi from '@taiji/core/transport/api/domains/session'
import { IMAGE_RAW_SAFE_MAX_BYTES, IMAGE_RAW_SAFE_MAX_MB } from '@taiji/shared'
import {
  acquireUploadSlot,
  addUploadingAttachment,
  attachmentEntryOf,
  attachmentFileOf,
  enqueueAttachmentUpload,
  markAttachmentFailed,
  markAttachmentPhase,
  markAttachmentReady,
  newAttachmentId,
  releaseUploadSlot,
  takeQueuedUpload,
  uploadInFlightCountOf,
} from '../shell/attachments'

/** per-session 上传并发上限（S3-B08）：LAN WS 单连接、单帧最大 16MB，多图并发上传会把
 *  实时推送通道挤占成串行巨帧——限 2 保证「读文件（本地）与单帧发送（网络）」重叠的同时，
 *  任意时刻至多一帧在途占带宽。 */
export const ATTACHMENT_UPLOAD_CONCURRENCY = 2

/** 句柄丢失文案（重试/pump 时旁路表无句柄——iOS Safari 回收 File 底层 blob 等，读失败族） */
const FILE_HANDLE_LOST_MESSAGE = 'file unreadable — pick the image again'

/** File → base64（无 data: 前缀；writeImage payload 形态） */
function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const result = String(reader.result)
      const idx = result.indexOf(',')
      resolve(idx >= 0 ? result.slice(idx + 1) : '')
    }
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(file)
  })
}

/** 名称 sanitize（defense in depth：与桌面 useImageAttachment / main privileged-handlers 对称） */
function sanitizeAttachmentName(file: File): string {
  const rawName = file.name || 'image'
  return rawName.replace(/[/\\:\x00-\x1f]/g, '').trim() || 'image'
}

/** 上传段单点（W3 S3-C06/C07）：读文件（encoding）→ writeImage（sending）→ 落位/标失败。
 *  建条目与预检在 enqueueUpload；本函数只负责条目 encoding→sending→ready/failed 的状态推进
 *  与 finally 的槽位释放 + pump 续跑（纯事件驱动，无定时器——ADR-0190）。回执到达时条目已被
 *  移除（markAttachmentReady false）走 W2 回执后补删通道。 */
async function runAttachmentUpload(file: File, sid: string, id: string): Promise<void> {
  try {
    markAttachmentPhase(sid, id, 'encoding')
    let base64: string
    try {
      base64 = await fileToBase64(file)
    } catch (e) {
      // FileReader.onerror 拒因 = reader.error（DOMException，NotReadableError 等）——句柄读失败族
      markAttachmentFailed(sid, id, { kind: 'read', message: e instanceof Error && e.message !== '' ? e.message : 'read failed' })
      return
    }
    markAttachmentPhase(sid, id, 'sending')
    try {
      const result = await sessionApi.writeImage({ sessionId: sid, base64, mimeType: file.type, name: sanitizeAttachmentName(file) })
      const delivered = markAttachmentReady(sid, id, result.path, result.fileName, result.displayName, !result.persisted)
      if (!delivered) {
        // 回执后补删（mobile 债务 W2 既有通道，保持不动）：上传期间条目已被用户移除（取消）。
        // 事实驱动口径：取消 = 壳层条目消失；fileName/落盘路径只有回执里有——回执是确定性
        // 事实，等它到达再补删，不猜、不提前删。补删失败不阻断主链路（warn 留痕，文件成
        // 孤儿属已知代价，失败显式可见）
        sessionApi.removeAttachment({ sessionId: sid, fileName: result.fileName }).catch((e) => {
          console.warn('[attachment-upload] orphan cleanup failed (file kept):', result.fileName, e)
        })
      }
    } catch (e) {
      // writeImage RPC 失败 → network（transport 断连 / runtime 拒绝同族——通道失败）；
      // 非 Error 抛出无法归类 → unknown。runtime 文案（如「图片过大（N MB）」）原样保留上屏
      markAttachmentFailed(sid, id, e instanceof Error ? { kind: 'network', message: e.message } : { kind: 'unknown', message: 'upload failed' })
    }
  } finally {
    releaseUploadSlot(sid)
    pumpUploadQueue(sid)
  }
}

/** pump（W3 S3-B08）：在途 < 上限则取队首启动；runAttachmentUpload finally 再 pump——纯事件
 *  驱动，无定时器。队列中已被移除的条目在此跳过（排队中移除 = 摘队，不发 RPC）；句柄缺失
 *  （Safari 回收）→ 标 failed('read')，不占槽位。 */
function pumpUploadQueue(sid: string): void {
  while (uploadInFlightCountOf(sid) < ATTACHMENT_UPLOAD_CONCURRENCY) {
    const id = takeQueuedUpload(sid)
    if (id === undefined) return
    const entry = attachmentEntryOf(sid, id)
    if (!entry || entry.state !== 'uploading') continue
    const file = attachmentFileOf(sid, id)
    if (!file) {
      markAttachmentFailed(sid, id, { kind: 'read', message: FILE_HANDLE_LOST_MESSAGE })
      continue
    }
    acquireUploadSlot(sid)
    void runAttachmentUpload(file, sid, id)
  }
}

/** 图片入队上传（宿主唯一入口——Composer/InputOverlay onFiles 同步入队，不 await 整批）。
 *  预检（S3-B07）：type 非 image/*（accept 契约 + MIME 双重过滤的第二层）与 size 超 WS
 *  payload 上限，在发送前显式失败——建 failed 条目（不建句柄：同 File 重试必然再败），
 *  否则会走完整上传、把整条连接撑到 close 1009，用户只看到连接断开。 */
export function enqueueUpload(file: File, sessionId: string): void {
  const id = newAttachmentId()
  const sanitizedName = sanitizeAttachmentName(file)
  if (!file.type.startsWith('image/')) {
    addUploadingAttachment(sessionId, id, sanitizedName, file.type)
    markAttachmentFailed(sessionId, id, { kind: 'type', message: 'not an image file' })
    return
  }
  if (file.size > IMAGE_RAW_SAFE_MAX_BYTES) {
    addUploadingAttachment(sessionId, id, sanitizedName, file.type)
    markAttachmentFailed(sessionId, id, { kind: 'size', message: `image too large (max ${IMAGE_RAW_SAFE_MAX_MB}MB)` })
    return
  }
  // 句柄仅预检通过才入旁路表（size/type 失败重试必然再败）
  addUploadingAttachment(sessionId, id, sanitizedName, file.type, file)
  enqueueAttachmentUpload(sessionId, id)
  pumpUploadQueue(sessionId)
}

/** 失败条目重试（tray 重试钮消费；W3 S3-C06）：取句柄 → 条目回 uploading（排队）→ 重跑
 *  上传段（与首次上传同一段代码）。句柄缺失 → 重新标 failed('read')（iOS Safari 回收 File
 *  底层 blob）。fileName 条目（runtime 删除 RPC 失败，W2）的重试通道是 removeAttachment，
 *  此处不处理；size/type 预检失败不可重试（结构性不可达——tray 不显重试钮，防御性兜底）。 */
export function retryAttachmentUpload(sid: string, id: string): void {
  const entry = attachmentEntryOf(sid, id)
  if (!entry || entry.state !== 'failed' || entry.fileName) return
  const kind = entry.error?.kind
  if (kind === 'size' || kind === 'type') return
  const file = attachmentFileOf(sid, id)
  if (!file) {
    markAttachmentFailed(sid, id, { kind: 'read', message: FILE_HANDLE_LOST_MESSAGE })
    return
  }
  markAttachmentPhase(sid, id, 'uploading')
  enqueueAttachmentUpload(sid, id)
  pumpUploadQueue(sid)
}
