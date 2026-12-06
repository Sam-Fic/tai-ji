/**
 * attachment-upload —— 图片选择 → writeImage 上传链（r2-s3 G6；B4 裁决仅 image/*）。
 *
 * 通路 = 桌面 handleImagePaste 同构（core session 域 writeImage command——protocol 白名单
 * 既有；安全 sanitize 双层对称：本层剥路径分隔符/控制字符，runtime sessionService 再清一次）。
 * 上传状态落 attachments 模块 per-session Map（uploading→ready/failed——失败显式错误 +
 * 删除入口，不发占位文本不静默丢附件，spec §10.13）。
 */
import * as sessionApi from '@taiji/core/transport/api/domains/session'
import { addUploadingAttachment, markAttachmentFailed, markAttachmentReady, newAttachmentId } from '../shell/attachments'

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

/** 选择图片上传（宿主 input change 消费；仅 image/*——accept 契约 + MIME 双重过滤） */
export async function handleImagePaste(file: File, sessionId: string): Promise<'badge' | 'text' | null> {
  if (!file.type.startsWith('image/')) return null
  const id = newAttachmentId()
  const rawName = file.name || 'image'
  // sanitize（defense in depth：与桌面 useImageAttachment / main privileged-handlers 对称）
  const sanitizedName = rawName.replace(/[/\\:\x00-\x1f]/g, '').trim() || 'image'
  addUploadingAttachment(sessionId, id, sanitizedName, file.type)
  let base64: string
  try {
    base64 = await fileToBase64(file)
  } catch {
    markAttachmentFailed(sessionId, id)
    return 'text'
  }
  try {
    const result = await sessionApi.writeImage({ sessionId, base64, mimeType: file.type, name: sanitizedName })
    markAttachmentReady(sessionId, id, result.path, result.fileName, result.displayName, !result.persisted)
    return 'badge'
  } catch {
    markAttachmentFailed(sessionId, id)
    return 'text'
  }
}
