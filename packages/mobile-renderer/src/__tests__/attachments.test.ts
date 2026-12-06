import { describe, expect, it } from 'vitest'
import {
  addUploadingAttachment, attachmentsOf, clearReadyAttachments, markAttachmentFailed,
  markAttachmentReady, newAttachmentId, readyImageSegmentsOf, removeAttachment,
} from '../shell/attachments'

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

  it('失败态显式错误 + 移除（badge x / 重试共用 removeAttachment）', () => {
    addUploadingAttachment('s-b', 'id2', 'a.jpg', 'image/jpeg')
    markAttachmentFailed('s-b', 'id2')
    expect(attachmentsOf('s-b').value[0].state).toBe('failed')
    expect(readyImageSegmentsOf('s-b')).toHaveLength(0)
    removeAttachment('s-b', 'id2')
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
