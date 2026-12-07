/**
 * attachments —— 会话附件分区（r2-s3 G6，spec §10.13 C-12 AttachmentTray）。
 *
 * 数据面：条目 = image segment 同构形态（writeImage 回执直存——path/fileName/displayName/
 * id/needsMigrate 与桌面 handleImagePaste badge 通路同源，零新传输契约；B4 裁决仅图片）。
 * 状态机 uploading→ready/failed/removing（removing = mobile 债务 W2：ready 条目移除中——
 * 壳层条目跟随 runtime 删除回执收终，失败回 tray 标 failed；失败显式错误 + 重试/删除，
 * 不静默丢附件、不发占位文本——spec §10.13「上传失败不发送占位文本」）。
 *
 * 存储 = 模块级 per-session Map（ADR-0049 分区范式 + registerSessionCleanup 删除级联；
 * D3 草稿内存同款纪律——附件是发送前瞬态，落盘事实在会话树 attachments/（runtime 侧），
 * 壳层 Map 只是发送前的待发送清单）。
 */
import { ref, type Ref } from 'vue'
import { randomUuid } from '@taiji/core/utils/random-uuid'
import { registerSessionCleanup } from '@taiji/core/foundation/use-session-scoped-state'
import * as sessionApi from '@taiji/core/transport/api/domains/session'

/** 附件条目（image segment 同构 + 壳层上传状态） */
export interface AttachmentEntry { // oe-exempt:20261207:wip:附件条目数据契约（唯一消费场景——tray/发送拼装；第 2 变体出现即内联）
  id: string
  name: string
  mimeType: string
  state: 'uploading' | 'ready' | 'failed' | 'removing'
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

/** 上传回执落位（ready：image segment 形态齐备）。
 *  返回 false = 条目已被移除（上传期间用户取消）——调用方（attachment-upload）据 false
 *  补发 runtime 删除 RPC（mobile 债务 W2 回执后补删，fileName 只有回执里有）。 */
export function markAttachmentReady(sid: string, id: string, path: string, fileName: string, displayName: string, needsMigrate: boolean): boolean {
  const list = attachmentsBySid.get(sid) ?? []
  const idx = list.findIndex((a) => a.id === id)
  if (idx >= 0) {
    list[idx] = { ...list[idx], state: 'ready', path, fileName, displayName, needsMigrate }
    attachmentsBySid.set(sid, list)
    listRefOf(sid).value = [...list]
    return true
  }
  return false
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

/** 摘除壳层条目（双容器同步——模块内既有写法逐份内联） */
function dropEntry(sid: string, id: string): void {
  const list = (attachmentsBySid.get(sid) ?? []).filter((a) => a.id !== id)
  attachmentsBySid.set(sid, list)
  listRefOf(sid).value = [...list]
}

/** 就地更新单条（双容器同步） */
function patchEntry(sid: string, id: string, patch: Partial<AttachmentEntry>): void {
  const list = attachmentsBySid.get(sid) ?? []
  const idx = list.findIndex((a) => a.id === id)
  if (idx < 0) return
  list[idx] = { ...list[idx], ...patch }
  attachmentsBySid.set(sid, list)
  listRefOf(sid).value = [...list]
}

/** 移除（badge x / 失败移除 / 移除重试共用；角标同步——数量派生自列表长度）。
 *
 * mobile 债务 W2：runtime 侧 attachments 文件同步清理——
 * - ready/removing 条目（有 fileName，writeImage 已落盘）经 session.removeAttachment RPC
 *   删 runtime 文件；回执 removed:false + reason 是裁决不是错误（referenced=已发送附件
 *   仍被对话引用必须保留 / not_found=已不在幂等），壳层草稿条目两情形都完成摘除；
 * - RPC 抛错（transport 断连 / 校验拒绝 / trash 失败）→ 条目回 tray 标 failed +
 *   runtime/transport 可操作文案（显式失败不静默；条目保留 fileName，重试钮可真重发 RPC）；
 * - uploading/failed 条目（无 fileName）纯壳层摘除——uploading 的 runtime 文件由
 *   attachment-upload.ts 回执到达后补删（事实驱动口径：取消 = 壳层条目消失；
 *   fileName 只有回执里有，等回执到达再删，不猜）。 */
export async function removeAttachment(sid: string, id: string): Promise<void> {
  const list = attachmentsBySid.get(sid) ?? []
  const entry = list.find((a) => a.id === id)
  if (!entry) return
  if (entry.fileName) {
    // removing 态：x 钮禁用 + loading（最小 loading 态）；收终后摘除或回 failed
    patchEntry(sid, id, { state: 'removing' })
    try {
      const receipt = await sessionApi.removeAttachment({ sessionId: sid, fileName: entry.fileName })
      if (!receipt.removed) {
        // 裁决保留（referenced）/幂等（not_found）：文件留给对话回填，壳层草稿条目完成摘除
        console.warn('[attachments] runtime kept attachment file:', receipt.reason, entry.fileName)
      }
      dropEntry(sid, id)
    } catch (e) {
      patchEntry(sid, id, { state: 'failed', error: e instanceof Error ? e.message : 'remove failed' })
    }
    return
  }
  dropEntry(sid, id)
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
