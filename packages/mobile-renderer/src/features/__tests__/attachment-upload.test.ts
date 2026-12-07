// mobile 债务 W3：上传段单点 + 失败结构化分类 + per-session 并发上限 + 阶段态。
//
// mock 策略：session 域 RPC（writeImage / removeAttachment）模块级 mock——writeImage 经
// deferred 队列可控 resolve/reject；FileReader 经 vi.stubGlobal 注入受控替身，读取完成由
// 测试显式驱动（resolveRead / failRead）——全部确定性推进，无真实定时、无盲等。
// 并发上限（S3-B08）与队列摘除的时序断言锚定 uploadInFlightCountOf / takeQueuedUpload
// （shell 分区读口）与 writeImage 调用次数，不用 wall-clock。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { IMAGE_RAW_SAFE_MAX_BYTES } from '@taiji/shared'
import {
  addUploadingAttachment,
  attachmentFileOf,
  attachmentsOf,
  markAttachmentFailed,
  markAttachmentReady,
  removeAttachment,
  takeQueuedUpload,
  uploadInFlightCountOf,
} from '../../shell/attachments'
import { removeAttachment as removeAttachmentRpc, writeImage as writeImageRpc } from '@taiji/core/transport/api/domains/session'
import { ATTACHMENT_UPLOAD_CONCURRENCY, enqueueUpload, retryAttachmentUpload } from '../attachment-upload'
import AttachmentTray from '../AttachmentTray.vue'
import { i18n } from '../../i18n'

const { writeImageMock, removeRpcMock } = vi.hoisted(() => ({
  writeImageMock: vi.fn(),
  removeRpcMock: vi.fn(async () => ({ removed: true as boolean })),
}))

vi.mock('@taiji/core/transport/api/domains/session', () => ({
  writeImage: writeImageMock,
  removeAttachment: removeRpcMock,
}))

const writeRpc = vi.mocked(writeImageRpc)
const removeRpc = vi.mocked(removeAttachmentRpc)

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
