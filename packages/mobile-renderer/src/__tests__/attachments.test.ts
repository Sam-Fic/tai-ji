import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  acquireUploadSlot,
  addUploadingAttachment, attachmentEntryOf, attachmentFileOf, attachmentsOf,
  clearReadyAttachments, enqueueAttachmentUpload, markAttachmentFailed,
  markAttachmentPhase, markAttachmentReady, newAttachmentId, readyImageSegmentsOf,
  releaseUploadSlot, removeAttachment, takeQueuedUpload, uploadInFlightCountOf,
} from '../shell/attachments'
import { removeAttachment as removeAttachmentRpc } from '@taiji/core/transport/api/domains/session'

// session 域 RPC mock（mobile 债务 W2）：壳层 removeAttachment 对 ready 条目经
// session.removeAttachment 删 runtime 文件——单测不连 runtime，注入可控回执/抛错。
vi.mock('@taiji/core/transport/api/domains/session', () => ({
  removeAttachment: vi.fn(async () => ({ removed: true as boolean })),
}))

const removeRpc = vi.mocked(removeAttachmentRpc)

afterEach(() => {
  removeRpc.mockClear()
  removeRpc.mockImplementation(async () => ({ removed: true as boolean }))
})

describe('attachments per-session 分区（r2-s3 G6）', () => {
  it('新增 uploading → 回执 ready → image segment 投影', () => {
    addUploadingAttachment('s-a', 'id1', 'shot.png', 'image/png')
    expect(attachmentsOf('s-a').value).toHaveLength(1)
    expect(attachmentsOf('s-a').value[0].state).toBe('uploading')
    expect(readyImageSegmentsOf('s-a')).toHaveLength(0)
    markAttachmentReady('s-a', 'id1', '/path/img.png', 'img.png', '截图', false)
    const segs = readyImageSegmentsOf('s-a')
    expect(segs).toHaveLength(1)
    expect(segs[0]).toMatchObject({ type: 'image', path: '/path/img.png', fileName: 'img.png' })
  })

  it('失败态显式错误 + 移除（badge x / 重试共用 removeAttachment）', async () => {
    addUploadingAttachment('s-b', 'id2', 'a.jpg', 'image/jpeg')
    markAttachmentFailed('s-b', 'id2')
    expect(attachmentsOf('s-b').value[0].state).toBe('failed')
    expect(readyImageSegmentsOf('s-b')).toHaveLength(0)
    await removeAttachment('s-b', 'id2')
    expect(attachmentsOf('s-b').value).toHaveLength(0)
  })

  it('发送后清空 ready 条目（失败/上传中保留——不静默丢附件）', () => {
    addUploadingAttachment('s-c', 'r1', 'r.png', 'image/png')
    markAttachmentReady('s-c', 'r1', '/p', 'r.png', 'r', false)
    addUploadingAttachment('s-c', 'f1', 'f.png', 'image/png')
    markAttachmentFailed('s-c', 'f1')
    addUploadingAttachment('s-c', 'u1', 'u.png', 'image/png')
    clearReadyAttachments('s-c')
    const left = attachmentsOf('s-c').value
    expect(left.map((a) => a.id).sort()).toEqual(['f1', 'u1'])
  })

  it('per-session 隔离（互不串扰）', () => {
    addUploadingAttachment('s-x', 'x1', 'x.png', 'image/png')
    expect(attachmentsOf('s-y').value).toHaveLength(0)
    expect(attachmentsOf('s-x').value).toHaveLength(1)
  })

  it('newAttachmentId 唯一性', () => {
    expect(newAttachmentId()).not.toBe(newAttachmentId())
  })
})

// ── mobile 债务 W2：runtime 附件删除 RPC 接入 ──────────────────────────────

describe('attachments · removeAttachment runtime 同步（mobile 债务 W2）', () => {
  it('ready 条目移除 → 经 session.removeAttachment RPC（fileName 取条目）+ 壳层摘除；readyImageSegments 投影同步排除 removing 态', async () => {
    addUploadingAttachment('w2-a', 'r1', 'shot.png', 'image/png')
    markAttachmentReady('w2-a', 'r1', '/data/att/uuid-shot.png', 'uuid-shot.png', 'shot.png', false)
    expect(readyImageSegmentsOf('w2-a')).toHaveLength(1)
    const done = removeAttachment('w2-a', 'r1')
    // removing 态立即可见（x 钮禁用依据）且不进发送投影
    expect(attachmentsOf('w2-a').value[0]?.state).toBe('removing')
    expect(readyImageSegmentsOf('w2-a')).toHaveLength(0)
    await done
    expect(removeRpc).toHaveBeenCalledWith({ sessionId: 'w2-a', fileName: 'uuid-shot.png' })
    expect(attachmentsOf('w2-a').value).toHaveLength(0)
  })

  it('RPC 裁决 removed:false（referenced/not_found）→ 壳层草稿条目仍摘除（文件留给对话回填，裁决非失败）', async () => {
    addUploadingAttachment('w2-b', 'r2', 'sent.png', 'image/png')
    markAttachmentReady('w2-b', 'r2', '/data/att/uuid-sent.png', 'uuid-sent.png', 'sent.png', false)
    removeRpc.mockResolvedValueOnce({ removed: false, reason: 'referenced' })
    await removeAttachment('w2-b', 'r2')
    expect(attachmentsOf('w2-b').value).toHaveLength(0)
  })

  it('RPC 抛错 → 条目回 tray 标 failed + 可操作文案，fileName 保留（重试可真重发 RPC）', async () => {
    addUploadingAttachment('w2-c', 'r3', 'x.png', 'image/png')
    markAttachmentReady('w2-c', 'r3', '/data/att/uuid-x.png', 'uuid-x.png', 'x.png', false)
    removeRpc.mockRejectedValueOnce(new Error('移入废纸篓失败（Finder 未在 5s 内响应）'))
    await removeAttachment('w2-c', 'r3')
    const left = attachmentsOf('w2-c').value
    expect(left).toHaveLength(1)
    expect(left[0]).toMatchObject({ state: 'failed', fileName: 'uuid-x.png', error: { kind: 'unknown', message: expect.stringContaining('移入废纸篓失败') } })
    // 重试（同入口）真重发 RPC
    await removeAttachment('w2-c', 'r3')
    expect(removeRpc).toHaveBeenCalledTimes(2)
  })

  it('uploading 条目（无 fileName）移除 → 纯壳层摘除，不触达 RPC（runtime 文件由回执后补删兜底）', async () => {
    addUploadingAttachment('w2-d', 'u1', 'y.png', 'image/png')
    await removeAttachment('w2-d', 'u1')
    expect(attachmentsOf('w2-d').value).toHaveLength(0)
    expect(removeRpc).not.toHaveBeenCalled()
  })

  it('markAttachmentReady 未命中（上传期间条目已移除）→ 返回 false（回执后补删的裁决依据）', async () => {
    addUploadingAttachment('w2-e', 'u2', 'z.png', 'image/png')
    await removeAttachment('w2-e', 'u2')
    const delivered = markAttachmentReady('w2-e', 'u2', '/p', 'uuid-z.png', 'z.png', false)
    expect(delivered).toBe(false)
    // 对照：条目在场时命中返回 true
    addUploadingAttachment('w2-e', 'u3', 'w.png', 'image/png')
    expect(markAttachmentReady('w2-e', 'u3', '/p', 'uuid-w.png', 'w.png', false)).toBe(true)
  })
})

// ── mobile 债务 W3：阶段态 / File 句柄旁路表 / 上传队列与在途计数 ────────────

describe('attachments · W3 阶段态与句柄/队列分区', () => {
  it('阶段态推进 uploading→encoding→sending（markAttachmentPhase 同步改 state）', () => {
    addUploadingAttachment('w3-a', 'p1', 'a.png', 'image/png')
    expect(attachmentsOf('w3-a').value[0].state).toBe('uploading')
    markAttachmentPhase('w3-a', 'p1', 'encoding')
    expect(attachmentsOf('w3-a').value[0].state).toBe('encoding')
    markAttachmentPhase('w3-a', 'p1', 'sending')
    expect(attachmentsOf('w3-a').value[0].state).toBe('sending')
  })

  it('File 句柄旁路表：传入 file 存表（attachmentFileOf 读回同引用）；不传不入表', () => {
    const file = new File(['x'], 'h.png', { type: 'image/png' })
    addUploadingAttachment('w3-b', 'h1', 'h.png', 'image/png', file)
    expect(attachmentFileOf('w3-b', 'h1')).toBe(file)
    addUploadingAttachment('w3-b', 'h2', 'n.png', 'image/png') // 预检失败形态：不建句柄
    expect(attachmentFileOf('w3-b', 'h2')).toBeUndefined()
    expect(attachmentFileOf('w3-zz', 'h1')).toBeUndefined() // per-session 隔离
  })

  it('排队/摘队：enqueue 后 take 队首出队；移除排队条目仅摘队（条目消失 + 队列空 + 零 RPC）', async () => {
    addUploadingAttachment('w3-c', 'q1', '1.png', 'image/png')
    addUploadingAttachment('w3-c', 'q2', '2.png', 'image/png')
    enqueueAttachmentUpload('w3-c', 'q1')
    enqueueAttachmentUpload('w3-c', 'q2')
    expect(takeQueuedUpload('w3-c')).toBe('q1')
    // q2 排队中被移除 → 摘队（take 已空）+ 纯壳层摘除，不触达 RPC（文件还没上传）
    await removeAttachment('w3-c', 'q2')
    expect(takeQueuedUpload('w3-c')).toBeUndefined()
    expect(attachmentEntryOf('w3-c', 'q2')).toBeUndefined()
    expect(removeRpc).not.toHaveBeenCalled()
  })

  it('在途计数：acquire/release 对称，归零删分区（cleanup 之外的防死重）', () => {
    expect(uploadInFlightCountOf('w3-d')).toBe(0)
    acquireUploadSlot('w3-d')
    acquireUploadSlot('w3-d')
    expect(uploadInFlightCountOf('w3-d')).toBe(2)
    releaseUploadSlot('w3-d')
    expect(uploadInFlightCountOf('w3-d')).toBe(1)
    releaseUploadSlot('w3-d')
    expect(uploadInFlightCountOf('w3-d')).toBe(0)
  })

  it('attachmentEntryOf 单条读口：命中/未命中', () => {
    addUploadingAttachment('w3-e', 'e1', 'e.png', 'image/png')
    expect(attachmentEntryOf('w3-e', 'e1')?.name).toBe('e.png')
    expect(attachmentEntryOf('w3-e', 'nope')).toBeUndefined()
  })
})
