/**
 * attachment-upload —— 图片选择 → writeImage 上传链（r2-s3 G6；B4 裁决仅 image/*）。
 *
 * 通路 = 桌面 handleImagePaste 同构（core session 域 writeImage command——protocol 白名单
 * 既有；安全 sanitize 双层对称：本层剥路径分隔符/控制字符，runtime sessionService 再清一次）。
 * 上传状态落 attachments 模块 per-session Map（uploading→ready/failed——失败显式错误 +
 * 删除入口，不发占位文本不静默丢附件，spec §10.13）。
 */
import * as sessionApi from '@taiji/core/transport/api/domains/session'
import { IMAGE_RAW_SAFE_MAX_BYTES, IMAGE_RAW_SAFE_MAX_MB } from '@taiji/shared'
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



/** 选择图片上传（宿主 input change 消费；仅 image/*——accept 契约 + MIME 双重过滤）。
 *  尺寸预检（S3-B07）：超过 WS payload 上限的图在**发送前**显式失败——否则还会走完整
 *  上传、把整条连接撑到 close 1009，用户只看到连接断开。 */
export async function handleImagePaste(file: File, sessionId: string): Promise<'badge' | 'text' | null> {
  if (!file.type.startsWith('image/')) return null
  const id = newAttachmentId()
  const rawName = file.name || 'image'
  // sanitize（defense in depth：与桌面 useImageAttachment / main privileged-handlers 对称）
  const sanitizedName = rawName.replace(/[/\\:\x00-\x1f]/g, '').trim() || 'image'
  addUploadingAttachment(sessionId, id, sanitizedName, file.type)
  if (file.size > IMAGE_RAW_SAFE_MAX_BYTES) {
    markAttachmentFailed(sessionId, id, `image too large (max ${IMAGE_RAW_SAFE_MAX_MB}MB)`)
    return 'text'
  }
  let base64: string
  try {
    base64 = await fileToBase64(file)
  } catch (e) {
    markAttachmentFailed(sessionId, id, e instanceof Error ? e.message : 'read failed')
    return 'text'
  }
  try {
    const result = await sessionApi.writeImage({ sessionId, base64, mimeType: file.type, name: sanitizedName })
    const delivered = markAttachmentReady(sessionId, id, result.path, result.fileName, result.displayName, !result.persisted)
    if (!delivered) {
      // 回执后补删（mobile 债务 W2）：上传期间条目已被用户移除（取消）。事实驱动口径：
      // 取消 = 壳层条目消失（removeAttachment 当时无 fileName 无法删 runtime 文件）；
      // fileName/落盘路径只有回执里有——回执是确定性事实，等它到达再补删，不猜、不提前删。
      // 补删失败不阻断主链路（warn 留痕，文件成孤儿属已知代价，失败显式可见）
      sessionApi.removeAttachment({ sessionId, fileName: result.fileName }).catch((e) => {
        console.warn('[attachment-upload] orphan cleanup failed (file kept):', result.fileName, e)
      })
    }
    return 'badge'
  } catch (e) {
    // runtime 文案（如「图片过大（N MB）」「不支持的图片类型」）原样保留上屏——不含用户原文/凭据
    markAttachmentFailed(sessionId, id, e instanceof Error ? e.message : 'upload failed')
    return 'text'
  }
}
