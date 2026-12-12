import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  addUploadingAttachment,
  attachmentFileOf,
  attachmentsOf,
  acquireUploadSlot,
  attachmentEntryOf,
  clearReadyAttachments,
  enqueueAttachmentUpload,
  markAttachmentFailed,
  markAttachmentPhase,
  markAttachmentReady,
  newAttachmentId,
  releaseUploadSlot,
  readyImageSegmentsOf,
  removeAttachment,
  takeQueuedUpload,
  uploadInFlightCountOf,
} from '../shell/attachments'
import { IMAGE_RAW_SAFE_MAX_BYTES } from '@taiji/shared'
import { removeAttachment as removeAttachmentRpc, writeImage as writeImageRpc } from '@taiji/core/transport/api/domains/session'
import { ATTACHMENT_UPLOAD_CONCURRENCY, enqueueUpload, retryAttachmentUpload } from '../features/attachment-upload'
import { openAttachPicker } from '../features/attach-picker'
import AttachmentTray from '../features/AttachmentTray.vue'
import AttachmentBadge from '../features/AttachmentBadge.vue'
import { i18n } from '../i18n'
import type { AttachmentEntry } from '../shell/attachments'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'

const { writeImageMock, removeRpcMock } = vi.hoisted(() => ({
  writeImageMock: vi.fn(),
  removeRpcMock: vi.fn(async () => ({ removed: true as boolean })),
}))

// session 域 RPC mock（mobile 债务 W2 + 上传域超集）：writeImage/removeAttachment 均注入可控回执
vi.mock('@taiji/core/transport/api/domains/session', () => ({
  writeImage: writeImageMock,
  removeAttachment: removeRpcMock,
}))

const writeRpc = vi.mocked(writeImageRpc)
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

// ── 并簇自 attachment-upload.test.ts（上传管线域，mock 面同源）──
describe('attachment-upload · 预检失败分类（W3 S3-C06）', () => {
  it('size 预检失败：failed(size) + 不建句柄 + 不入队（重试必然再败）+ 不触 writeImage', () => {
    const sid = 'w3-size'
    const file = makePngFile('big.png')
    Object.defineProperty(file, 'size', { value: IMAGE_RAW_SAFE_MAX_BYTES + 1 })
    enqueueUpload(file, sid)
    const [entry] = attachmentsOf(sid).value
    expect(entry.state).toBe('failed')
    expect(entry.error).toMatchObject({ kind: 'size' })
    expect(entry.error?.message).toContain('12')
    expect(attachmentFileOf(sid, entry.id)).toBeUndefined()
    expect(takeQueuedUpload(sid)).toBeUndefined()
    expect(writeRpc).not.toHaveBeenCalled()
  })

  it('type 预检失败（非 image/*）：failed(type) + 不建句柄', () => {
    const sid = 'w3-type'
    enqueueUpload(new File(['x'], 'notes.txt', { type: 'text/plain' }), sid)
    const [entry] = attachmentsOf(sid).value
    expect(entry.state).toBe('failed')
    expect(entry.error).toMatchObject({ kind: 'type' })
    expect(attachmentFileOf(sid, entry.id)).toBeUndefined()
    expect(writeRpc).not.toHaveBeenCalled()
  })

  it('size/type 失败条目重试：结构性不可达防御——状态不变、不触 writeImage', () => {
    const sid = 'w3-size-retry'
    const file = makePngFile('big.png')
    Object.defineProperty(file, 'size', { value: IMAGE_RAW_SAFE_MAX_BYTES + 1 })
    enqueueUpload(file, sid)
    const [entry] = attachmentsOf(sid).value
    retryAttachmentUpload(sid, entry.id)
    expect(attachmentsOf(sid).value[0].state).toBe('failed')
    expect(writeRpc).not.toHaveBeenCalled()
  })
})

// ── 并簇自 attachment-upload.test.ts（上传管线域，mock 面同源）──
describe('attachment-upload · 阶段态与重试序列（W3 S3-C07 / S3-C06）', () => {
  it('单张上传全链：encoding（读文件中）→ sending（RPC 在途）→ ready，回执字段落位', async () => {
    const sid = 'w3-phase'
    enqueueUpload(makePngFile(), sid)
    // pump 同步启动：首张直接进 encoding（读取由测试驱动，停在「读取中」）
    expect(attachmentsOf(sid).value[0].state).toBe('encoding')
    driveAllReads()
    await flushPromises()
    // 读完成 → writeImage 在途（deferred 未决）→ sending
    expect(attachmentsOf(sid).value[0].state).toBe('sending')
    writeImageDeferreds[0].resolve(writeImageResult(0))
    await flushPromises()
    // 注意读 entriesOf().value（markAttachmentReady 展开新对象，旧引用会滞后一拍）
    expect(attachmentsOf(sid).value[0]).toMatchObject({ state: 'ready', fileName: 'uuid-0.png' })
    expect(writeRpc).toHaveBeenCalledWith(expect.objectContaining({ sessionId: sid, mimeType: 'image/png', base64: 'Zm9v', name: 'shot.png' }))
  })

  it('读失败：failed(read)（NotReadableError 文案保留）→ 句柄在时重试 → encoding→sending→ready 全序列', async () => {
    const sid = 'w3-retry-free'
    enqueueUpload(makePngFile(), sid)
    const id = attachmentsOf(sid).value[0].id
    FakeFileReader.pending[0].failRead()
    await flushPromises()
    expect(attachmentsOf(sid).value[0]).toMatchObject({ state: 'failed', error: { kind: 'read', message: 'mock read failure' } })
    // 重试（槽位空闲）：同一段上传代码重跑——pump 内联启动直进 encoding
    retryAttachmentUpload(sid, id)
    expect(attachmentsOf(sid).value[0].state).toBe('encoding')
    driveAllReads()
    await flushPromises()
    expect(attachmentsOf(sid).value[0].state).toBe('sending')
    writeImageDeferreds[0].resolve(writeImageResult(1))
    await flushPromises()
    expect(attachmentsOf(sid).value[0].state).toBe('ready')
    expect(writeRpc).toHaveBeenCalledTimes(1)
  })

  it('槽位占满时重试：failed → uploading（排队可观察）→ 释放槽位后 encoding→sending→ready', async () => {
    const sid = 'w3-retry-queued'
    enqueueUpload(makePngFile('a.png'), sid)
    enqueueUpload(makePngFile('b.png'), sid)
    driveAllReads()
    await flushPromises()
    expect(uploadInFlightCountOf(sid)).toBe(ATTACHMENT_UPLOAD_CONCURRENCY)
    // 第三张排队中人为标失败（句柄仍在旁路表——真实失败后重试的等价状态）
    enqueueUpload(makePngFile('c.png'), sid)
    const thirdId = attachmentsOf(sid).value[2].id
    expect(attachmentsOf(sid).value[2].state).toBe('uploading')
    markAttachmentFailed(sid, thirdId, { kind: 'network', message: 'transport closed' })
    retryAttachmentUpload(sid, thirdId)
    // 两槽位仍占满 → 重试条目停在排队态（uploading）——状态序列 failed→uploading 可观察
    expect(attachmentsOf(sid).value[2].state).toBe('uploading')
    // 释放一个槽位 → pump 取队首（重试条目）→ encoding
    writeImageDeferreds[0].resolve(writeImageResult(0))
    await flushPromises()
    expect(attachmentsOf(sid).value[2].state).toBe('encoding')
    driveAllReads()
    await flushPromises()
    expect(attachmentsOf(sid).value[2].state).toBe('sending')
    // c 的 writeImage 是第 3 个 deferred（a/b 各占一个，b 仍 pending 不影响 c）
    writeImageDeferreds[2].resolve(writeImageResult(2))
    await flushPromises()
    expect(attachmentsOf(sid).value[2].state).toBe('ready')
    // 失败态被重试消化后 error 清空（markAttachmentReady 展开新对象）
    expect(attachmentsOf(sid).value[2].error).toBeUndefined()
  })

  it('ready/removing 态条目重试：入口不响应（仅 failed 态可重试——状态机门禁）', () => {
    const sid = 'w3-retry-guard'
    addUploadingAttachment(sid, 'rg1', 'g.png', 'image/png')
    markAttachmentReady(sid, 'rg1', '/p', 'uuid-g.png', 'g', false)
    retryAttachmentUpload(sid, 'rg1')
    expect(attachmentsOf(sid).value[0].state).toBe('ready')
    expect(writeRpc).not.toHaveBeenCalled()
  })

  it('failed + 无句柄条目重试（Safari 回收形态）：回 failed(read) 提示重新选择', () => {
    const sid = 'w3-retry-lost'
    addUploadingAttachment(sid, 'ls1', 'g.png', 'image/png')
    markAttachmentFailed(sid, 'ls1', { kind: 'network', message: 'transport closed' })
    retryAttachmentUpload(sid, 'ls1')
    expect(attachmentsOf(sid).value[0].state).toBe('failed')
    expect(attachmentsOf(sid).value[0].error?.kind).toBe('read')
    expect(attachmentsOf(sid).value[0].fileName).toBeUndefined()
    expect(writeRpc).not.toHaveBeenCalled()
  })

  it('writeImage 失败分类：Error 抛出 → network（文案保留）；非 Error → unknown', async () => {
    const sidA = 'w3-net'
    enqueueUpload(makePngFile('a.png'), sidA)
    driveAllReads()
    await flushPromises()
    writeImageDeferreds[0].reject(new Error('图片过大（12 MB）'))
    await flushPromises()
    expect(attachmentsOf(sidA).value[0].error).toEqual({ kind: 'network', message: '图片过大（12 MB）' })

    const sidB = 'w3-unknown'
    enqueueUpload(makePngFile('b.png'), sidB)
    driveAllReads()
    await flushPromises()
    // sidA 的 deferred（索引 0）已终态，sidB 的是索引 1——rejected promise 再 reject 是 no-op
    writeImageDeferreds[1].reject('boom')
    await flushPromises()
    expect(attachmentsOf(sidB).value[0].error).toEqual({ kind: 'unknown', message: 'upload failed' })
  })
})

// ── 并簇自 attachment-upload.test.ts（上传管线域，mock 面同源）──
describe('attachment-upload · per-session 并发上限（W3 S3-B08）', () => {
  it('入队 5 张：在途恒 ≤ 上限，槽位释放后 pump 自动补位（纯事件驱动）', async () => {
    const sid = 'w3-cap'
    for (let i = 0; i < 5; i++) enqueueUpload(makePngFile(`f${i}.png`), sid)
    const ids = attachmentsOf(sid).value.map((a) => a.id)
    expect(ids).toHaveLength(5)
    // 前两张在途（encoding，读未驱动），后三张排队
    expect(uploadInFlightCountOf(sid)).toBe(ATTACHMENT_UPLOAD_CONCURRENCY)
    expect(attachmentsOf(sid).value[2].state).toBe('uploading')
    driveAllReads()
    await flushPromises()
    // 两张全部进 sending（writeImage 各一个 deferred 在途）
    expect(writeRpc).toHaveBeenCalledTimes(ATTACHMENT_UPLOAD_CONCURRENCY)
    // 释放一个槽位 → pump 取队首（第 3 张）→ 其读在途（尚未 sending）
    writeImageDeferreds[0].resolve(writeImageResult(0))
    await flushPromises()
    expect(writeRpc).toHaveBeenCalledTimes(ATTACHMENT_UPLOAD_CONCURRENCY) // 第 3 张还在 encoding
    expect(uploadInFlightCountOf(sid)).toBe(ATTACHMENT_UPLOAD_CONCURRENCY)
    driveAllReads()
    await flushPromises()
    expect(writeRpc).toHaveBeenCalledTimes(ATTACHMENT_UPLOAD_CONCURRENCY + 1)
    // 剩余全部逐个放行，在途数始终不越上限
    writeImageDeferreds[1].resolve(writeImageResult(1))
    await flushPromises()
    driveAllReads()
    await flushPromises()
    writeImageDeferreds[2].resolve(writeImageResult(2))
    await flushPromises()
    driveAllReads()
    await flushPromises()
    writeImageDeferreds[3].resolve(writeImageResult(3))
    await flushPromises()
    driveAllReads()
    await flushPromises()
    writeImageDeferreds[4].resolve(writeImageResult(4))
    await flushPromises()
    expect(writeRpc).toHaveBeenCalledTimes(5)
    expect(attachmentsOf(sid).value.every((a) => a.state === 'ready')).toBe(true)
    expect(uploadInFlightCountOf(sid)).toBe(0)
  })

  it('排队中条目被移除：仅摘队 + 壳层条目消失，不触 writeImage/removeAttachment RPC', async () => {
    const sid = 'w3-queued-remove'
    for (let i = 0; i < 3; i++) enqueueUpload(makePngFile(`q${i}.png`), sid)
    const ids = attachmentsOf(sid).value.map((a) => a.id)
    driveAllReads()
    await flushPromises()
    expect(writeRpc).toHaveBeenCalledTimes(ATTACHMENT_UPLOAD_CONCURRENCY)
    expect(attachmentsOf(sid).value[2].state).toBe('uploading') // 第 3 张排队
    // 排队中移除（壳层 removeAttachment：无 fileName → 摘队 + 纯壳层摘除，不发 RPC）
    await removeAttachment(sid, ids[2])
    expect(attachmentsOf(sid).value.map((a) => a.id)).toEqual([ids[0], ids[1]])
    expect(takeQueuedUpload(sid)).toBeUndefined() // 队列已摘空（id3 不再排队）
    // 在途两张完成 → pump 补位时第 3 张已不在场 → 不触任何 RPC
    writeImageDeferreds[0].resolve(writeImageResult(0))
    await flushPromises()
    driveAllReads()
    await flushPromises()
    writeImageDeferreds[1].resolve(writeImageResult(1))
    await flushPromises()
    expect(writeRpc).toHaveBeenCalledTimes(ATTACHMENT_UPLOAD_CONCURRENCY)
    expect(removeRpc).not.toHaveBeenCalled()
  })
})

// ── 并簇自 attachment-upload.test.ts（上传管线域，mock 面同源）──
describe('attachment-upload · AttachmentTray 按 kind 分派按钮（W3 S3-C06）', () => {
  it('size/type 失败只显移除钮；network 失败显重试 + 移除；重试钮真重跑上传段', async () => {
    const sid = 'w3-tray'
    const big = makePngFile('big.png')
    Object.defineProperty(big, 'size', { value: IMAGE_RAW_SAFE_MAX_BYTES + 1 })
    enqueueUpload(big, sid)
    const sizeId = attachmentsOf(sid).value[0].id
    enqueueUpload(makePngFile('net.png'), sid)
    const netId = attachmentsOf(sid).value[1].id
    driveAllReads()
    await flushPromises()
    writeImageDeferreds[0].reject(new Error('transport closed'))
    await flushPromises()

    const wrapper = mount(AttachmentTray, {
      props: { sessionId: sid },
      global: { plugins: [i18n] },
    })
    // size：无重试钮，× 在场，错误文案带 message
    expect(wrapper.find(`[data-testid="mobile-attachment-retry-${sizeId}"]`).exists()).toBe(false)
    expect(wrapper.find(`[data-testid="mobile-attachment-remove-${sizeId}"]`).exists()).toBe(true)
    const errorText = wrapper.get(`[data-testid="mobile-attachment-error"]`).text()
    expect(errorText).toContain('image too large')
    // network：重试钮 + 移除钮
    expect(wrapper.find(`[data-testid="mobile-attachment-retry-${netId}"]`).exists()).toBe(true)
    // 点重试 → 状态机回 encoding（pump 内联启动）
    await wrapper.get(`[data-testid="mobile-attachment-retry-${netId}"]`).trigger('click')
    expect(attachmentsOf(sid).value[1].state).toBe('encoding')
    wrapper.unmount()
  })

  it('上传中阶段文案：encoding/sending 显阶段字样，uploading（排队）不显', async () => {
    i18n.global.locale.value = 'zh-CN' // 阶段文案断言锚定中文键（happy-dom navigator.language 默认 en-US）
    const sid = 'w3-tray-phase'
    for (let i = 0; i < 3; i++) enqueueUpload(makePngFile(`p${i}.png`), sid)
    const wrapper = mount(AttachmentTray, {
      props: { sessionId: sid },
      global: { plugins: [i18n] },
    })
    // 前两张 encoding（读在途）、第三张排队：阶段字样仅前两张，排队条目无 phase 文案
    const phases = wrapper.findAll('[data-testid="mobile-attachment-phase"]')
    expect(phases).toHaveLength(ATTACHMENT_UPLOAD_CONCURRENCY)
    expect(phases[0].text()).toContain('读取中')
    driveAllReads()
    await flushPromises()
    // 全部进 sending：文案换「发送中…」
    const sendingPhases = wrapper.findAll('[data-testid="mobile-attachment-phase"]')
    expect(sendingPhases).toHaveLength(ATTACHMENT_UPLOAD_CONCURRENCY)
    expect(sendingPhases[0].text()).toContain('发送中')
    wrapper.unmount()
  })
})

// ── badge 域 helpers（并簇自 attachment-badge.test.ts）──
// AttachmentBadge 组件测试（P3-6 抽取跟随）：形态锚定原两宿主逐字形态
//（图标 + 文件名 + ×移除），抽取后两宿主（Composer 预览行 / InputOverlay 输入框内）零漂移。
//
// 锁定五组契约（使用者面 DOM 断言）：
//   ① testid 组合：根 = `<prefix>-<id>`、移除钮 = `<prefix>-remove-<id>`（宿主观测通道契约不变）
//   ② 状态图标分派：ready 显图片图标；failed 显警示（text-danger）；上传中显转圈
//   ③ 移除：点击 emit remove(id)；removing 态移除钮禁用
//   ④ compact 收窄：文件名 max-w 64/96 两档切换
//   ⑤ 热区 ≥44px：移除钮 after 伪元素外扩（视觉 24px 形态不变）

function entry(partial: Partial<AttachmentEntry> = {}): AttachmentEntry {
  return {
    id: 'att-1',
    name: 'screenshot-2026.png',
    mimeType: 'image/png',
    state: 'ready',
    ...partial,
  }
}

function mountBadge(e: AttachmentEntry, compact = false): VueWrapper {
  return mount(AttachmentBadge, {
    props: { entry: e, testidPrefix: 'mobile-preview-attachment', compact },
    global: { plugins: [i18n] },
  })
}

// ── 并簇自 attachment-badge.test.ts（徽标渲染域，无独立 mock）──
describe('AttachmentBadge（P3-6 抽取）', () => {
  it('形态：testid 前缀组合 + ready 图片图标 + 文件名截断与 title；compact=false 文件名 96px 档', () => {
    const wrapper = mountBadge(entry())
    const root = wrapper.get('[data-testid="mobile-preview-attachment-att-1"]')
    // 图标 = svg（ImageIcon 形态，size-3.5 尺寸档）
    expect(wrapper.find('svg.size-3\\.5').exists()).toBe(true)
    const name = root.get('span.max-w-\\[96px\\]')
    expect(name.text()).toBe('screenshot-2026.png')
    expect(name.attributes('title')).toBe('screenshot-2026.png')
    expect(wrapper.find('[data-testid="mobile-preview-attachment-remove-att-1"]').exists()).toBe(true)
  })

  it('compact=true 文件名收窄至 64px 档（紧凑态单行让宽）', () => {
    const wrapper = mountBadge(entry(), true)
    expect(wrapper.find('span.max-w-\\[64px\\]').exists()).toBe(true)
    expect(wrapper.find('span.max-w-\\[96px\\]').exists()).toBe(false)
  })

  it('failed 态显警示图标（text-danger）不显图片图标；uploading 态显转圈', () => {
    const failed = mountBadge(entry({ state: 'failed', error: { kind: 'size', message: 'too large' } }))
    expect(failed.find('svg.text-danger').exists()).toBe(true)
    expect(failed.find('svg.size-3\\.5.text-neutral-mid').exists()).toBe(false)

    const uploading = mountBadge(entry({ state: 'uploading' }))
    expect(uploading.find('svg.animate-spin').exists()).toBe(true)
  })

  it('点击移除钮 emit remove(id)；removing 态移除钮禁用', async () => {
    const wrapper = mountBadge(entry())
    await wrapper.get('[data-testid="mobile-preview-attachment-remove-att-1"]').trigger('click')
    expect(wrapper.emitted('remove')).toEqual([['att-1']])

    const removing = mountBadge(entry({ state: 'removing' }))
    expect(
      (removing.get('[data-testid="mobile-preview-attachment-remove-att-1"]').element as HTMLButtonElement).disabled,
    ).toBe(true)
  })

  it('移除钮 after 伪元素外扩热区至 ≥44px（视觉 24px 形态不变）', () => {
    const wrapper = mountBadge(entry())
    const btn = wrapper.get('[data-testid="mobile-preview-attachment-remove-att-1"]')
    expect(btn.classes()).toContain('h-6')
    expect(btn.classes()).toContain('after:-inset-2.5')
  })
})

// ── upload 域顶层 helpers（并簇自 attachment-upload.test.ts，describe 前置段原样保留）──
/** writeImage 在途 deferred（FIFO；测试显式 resolve/reject 驱动） */
type WriteImageDeferred = {
  resolve: (r: { path: string; fileName: string; displayName: string; id: string; persisted: boolean }) => void
  reject: (e: unknown) => void
}
let writeImageDeferreds: WriteImageDeferred[] = []

function writeImageResult(n: number): { path: string; fileName: string; displayName: string; id: string; persisted: boolean } {
  return { path: `/data/att/uuid-${n}.png`, fileName: `uuid-${n}.png`, displayName: 'img.png', id: `att-${n}`, persisted: true }
}

/** FileReader 受控替身：readAsDataURL 只登记不执行，测试显式驱动完成/失败 */
class FakeFileReader {
  result: string | ArrayBuffer | null = null
  error: DOMException | null = null
  onload: (() => void) | null = null
  onerror: (() => void) | null = null
  static pending: FakeFileReader[] = []
  readAsDataURL(_file: File): void {
    FakeFileReader.pending.push(this)
  }
  resolveRead(): void {
    this.result = 'data:image/png;base64,Zm9v'
    this.onload?.()
  }
  failRead(message = 'mock read failure'): void {
    this.error = new DOMException(message, 'NotReadableError')
    this.onerror?.()
  }
}

function makePngFile(name = 'shot.png', byteLength = 8): File {
  return new File([new Uint8Array(byteLength)], name, { type: 'image/png' })
}

/** 驱动全部在途读完成（resolveRead 是同步回调，余下链路由微任务吸收——flushPromises 收口） */
function driveAllReads(): void {
  for (const reader of FakeFileReader.pending.splice(0)) reader.resolveRead()
}

beforeEach(() => {
  FakeFileReader.pending = []
  writeImageDeferreds = []
  writeRpc.mockImplementation(
    () =>
      new Promise((resolve, reject) => {
        writeImageDeferreds.push({ resolve, reject })
      }),
  )
  vi.stubGlobal('FileReader', FakeFileReader)
})

afterEach(() => {
  vi.unstubAllGlobals()
  writeRpc.mockReset()
  removeRpc.mockReset()
  removeRpc.mockImplementation(async () => ({ removed: true as boolean }))
})

describe('attach-picker 三退出路径节点摘除（S3-C15/F8）', () => {
  /** 取 body 上挂着的隐藏 file input（openAttachPicker 唯一落点）。 */
  function mountedInput(): HTMLInputElement {
    const el = document.body.querySelector('input[type="file"]')
    expect(el, 'attach-picker 应在 body 挂载隐藏 input').not.toBeNull()
    return el as HTMLInputElement
  }

  afterEach(() => {
    document.body.querySelectorAll('input[type="file"]').forEach((el) => el.remove())
  })

  it('change：files 原样交 onFiles，节点摘除（选中路径）', async () => {
    const onFiles = vi.fn(async () => {})
    openAttachPicker({ onFiles })
    const input = mountedInput()
    const file = new File(['x'], 'a.png', { type: 'image/png' })
    Object.defineProperty(input, 'files', { value: [file], configurable: true })

    input.dispatchEvent(new Event('change'))
    await flushPromises()

    expect(onFiles).toHaveBeenCalledTimes(1)
    expect(onFiles).toHaveBeenCalledWith([file])
    expect(document.body.contains(input)).toBe(false)
  })

  it('cancel：节点摘除且 onFiles 不调（取消路径——filechooser 不派发 change）', () => {
    const onFiles = vi.fn()
    openAttachPicker({ onFiles })
    const input = mountedInput()

    input.dispatchEvent(new Event('cancel'))

    expect(onFiles).not.toHaveBeenCalled()
    expect(document.body.contains(input)).toBe(false)
  })

  it('onFiles 抛错：dispose 仍执行（finally 兜底——读图失败不残留隐藏 input）', async () => {
    const seen: unknown[] = []
    const onUnhandled = (reason: unknown): void => {
      seen.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)
    const onFiles = vi.fn(async () => {
      throw new Error('read boom')
    })
    openAttachPicker({ onFiles })
    const input = mountedInput()

    input.dispatchEvent(new Event('change'))
    await flushPromises()

    expect(document.body.contains(input)).toBe(false)
    // rejection 未被 picker 吞（fail-visible：宿主声明抛错由宿主处理），节点摘除已达成
    expect(seen.length).toBeGreaterThanOrEqual(1)
    process.off('unhandledRejection', onUnhandled)
  })

  it('cancel 后迟到 change：files 空数组 onFiles 仍调 + settled 幂等（老 Safari 双派发形态）', async () => {
    const onFiles = vi.fn(async () => {})
    openAttachPicker({ onFiles })
    const input = mountedInput()

    input.dispatchEvent(new Event('cancel'))
    input.dispatchEvent(new Event('change'))
    await flushPromises()

    // 迟到 change 走幂等摘除（cancel 后 input.value 已清，files 为空）
    expect(onFiles).toHaveBeenCalledTimes(1)
    expect(onFiles).toHaveBeenCalledWith([])
    expect(document.body.contains(input)).toBe(false)
  })

  it('change 后迟到 cancel：settled guard 不重复动作（无异常即契约）', () => {
    const onFiles = vi.fn(async () => {})
    openAttachPicker({ onFiles })
    const input = mountedInput()

    input.dispatchEvent(new Event('change'))
    expect(() => input.dispatchEvent(new Event('cancel'))).not.toThrow()
    expect(document.body.contains(input)).toBe(false)
  })
})
