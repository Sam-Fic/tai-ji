/**
 * attachments —— 会话附件分区（r2-s3 G6，spec §10.13 C-12 AttachmentTray）。
 *
 * 数据面：条目 = image segment 同构形态（writeImage 回执直存——path/fileName/displayName/
 * id/needsMigrate 与桌面 handleImagePaste badge 通路同源，零新传输契约；B4 裁决仅图片）。
 * 状态机 selecting→uploading→ready/failed（失败显式错误 + 重试/删除，不静默丢附件、
 * 不发占位文本——spec §10.13「上传失败不发送占位文本」）。
 *
 * 存储 = 模块级 per-session Map（ADR-0049 分区范式 + registerSessionCleanup 删除级联；
 * D3 草稿内存同款纪律——附件是发送前瞬态，落盘事实在会话树 attachments/（runtime 侧），
 * 壳层 Map 只是发送前的待发送清单）。
 */
import { ref, type Ref } from 'vue'
import { randomUuid } from '@taiji/core/utils/random-uuid'
import { registerSessionCleanup } from '@taiji/core/foundation/use-session-scoped-state'

/** 附件条目（image segment 同构 + 壳层上传状态） */
export interface AttachmentEntry { // oe-exempt:20261207:wip:附件条目数据契约（唯一消费场景——tray/发送拼装；第 2 变体出现即内联）
  id: string
  name: string
  mimeType: string
  state: 'uploading' | 'ready' | 'failed'
  path?: string
  fileName?: string
  displayName?: string
  needsMigrate?: boolean
  /** 失败原因（S3-B07/C07：runtime 的可操作文案原样保留——「图片过大（N MB）」等，
   *  不上屏就只剩一个「失败」，用户无法判断是不可重试还是可以换图重来） */
  error?: string
}

// @data-owner #112 —— 附件清单分区（主表 #112；上传链单点写、tray/发送拼装读）
const attachmentsBySid = new Map<string, AttachmentEntry[]>()

/** 响应式镜像（消费方 computed 响应源——delivery-timing 同款双容器形态） */
// @data-owner #112 —— 响应式镜像（同条目第二容器——宿主 computed 响应源）
const reactiveBySid = new Map<string, Ref<AttachmentEntry[]>>()

function listRefOf(sid: string): Ref<AttachmentEntry[]> {
  const existing = reactiveBySid.get(sid)
  if (existing) return existing
  const created = ref<AttachmentEntry[]>(attachmentsBySid.get(sid) ?? [])
  reactiveBySid.set(sid, created)
  return created
}

/** 读口（per-session；响应式） */
export function attachmentsOf(sid: string): Ref<AttachmentEntry[]> {
  return listRefOf(sid)
}

/** 待发送 ready 条目的 image segment 投影（发送拼装消费） */
export function readyImageSegmentsOf(sid: string): Array<{ type: 'image'; id: string; path: string; fileName: string; displayName: string; needsMigrate?: boolean }> {
  return (attachmentsBySid.get(sid) ?? [])
    .filter((a) => a.state === 'ready' && a.path)
    .map((a) => ({ type: 'image' as const, id: a.id, path: a.path as string, fileName: a.fileName as string, displayName: a.displayName ?? a.name, needsMigrate: a.needsMigrate }))
}

/** 新增上传中条目（选择后立即占位——进度/加载态，spec §10.13） */
export function addUploadingAttachment(sid: string, id: string, name: string, mimeType: string): void {
  const list = attachmentsBySid.get(sid) ?? []
  list.push({ id, name, mimeType, state: 'uploading' })
  attachmentsBySid.set(sid, list)
  listRefOf(sid).value = [...list]
}

/** 上传回执落位（ready：image segment 形态齐备） */
export function markAttachmentReady(sid: string, id: string, path: string, fileName: string, displayName: string, needsMigrate: boolean): void {
  const list = attachmentsBySid.get(sid) ?? []
  const idx = list.findIndex((a) => a.id === id)
  if (idx >= 0) {
    list[idx] = { ...list[idx], state: 'ready', path, fileName, displayName, needsMigrate }
    attachmentsBySid.set(sid, list)
    listRefOf(sid).value = [...list]
  }
}

/** 上传失败（显式错误态 + 重试/删除入口，spec §10.13） */
export function markAttachmentFailed(sid: string, id: string, error?: string): void {
  const list = attachmentsBySid.get(sid) ?? []
  const idx = list.findIndex((a) => a.id === id)
  if (idx >= 0) {
    list[idx] = { ...list[idx], state: 'failed', error }
    attachmentsBySid.set(sid, list)
    listRefOf(sid).value = [...list]
  }
}

/** 移除（badge x / 发送清空共用；角标同步——数量派生自列表长度） */
export function removeAttachment(sid: string, id: string): void {
  const list = (attachmentsBySid.get(sid) ?? []).filter((a) => a.id !== id)
  attachmentsBySid.set(sid, list)
  listRefOf(sid).value = [...list]
}

/** 发送成功后清掉**本次携带**的 ready 条目（S3-B02：按 id 集清，不按状态全量清——
 *  全量清会把在途发送期间刚上传完成的附件一起抹掉，用户以为发出实际没发）。 */
export function clearReadyAttachmentsById(sid: string, ids: readonly string[]): void {
  if (ids.length === 0) return
  const set = new Set(ids)
  const list = (attachmentsBySid.get(sid) ?? []).filter((a) => !set.has(a.id))
  attachmentsBySid.set(sid, list)
  listRefOf(sid).value = [...list]
}

/** 发送成功后清空全部 ready 条目（保留入口：会话切换/显式清空等全清场景） */
export function clearReadyAttachments(sid: string): void {
  const list = (attachmentsBySid.get(sid) ?? []).filter((a) => a.state !== 'ready')
  attachmentsBySid.set(sid, list)
  listRefOf(sid).value = [...list]
}

/** 附件 id（本地生成）。必须走 core randomUuid：移动壳经 LAN http 访问属非安全上下文，
 *  `crypto.randomUUID` 在此为 undefined（S3-C01 实锤——裸调会让 TypeError 逃到 input change
 *  监听，整链静默失效）。core 实现带 getRandomValues 兜底。 */
export function newAttachmentId(): string {
  return randomUuid()
}

// ── 会话销毁清理挂点（S3-C09：头注承诺的 registerSessionCleanup 此前零调用）──────
// 附件是发送前瞬态（落盘事实在会话树 attachments/），会话删除后 Map 条目与 list ref
// 都是死重；与 #79/#81/#82 同款挂点形态。
registerSessionCleanup((sid) => {
  attachmentsBySid.delete(sid)
  reactiveBySid.delete(sid)
})
