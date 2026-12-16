/**
 * html 预览编排单点单测（remote-host-parity E9/E12/F11，HP 静态驱动层承接）。
 *
 * 只测 mock 型逻辑（read / cachePut / loopbackUrl 三 port 全注入 mock，无真 IO）：
 * - rel 推导先行短路：会话外路径（无 artifacts 标记段）→ out_of_scope，零 RPC（HP5 静态面）
 * - 成功链：readBinary → cache-put → loopback-url → url（revision 透传拼 ?r 由 main 承担，
 *   编排层只透传）
 * - 各环节失败逐段短路：read 失败不触 cachePut；cache-put 失败不触 loopback-url
 * - port 缺位：未注入 → unavailable（容器显式不可预览错误态的编排侧语义）
 * - in-flight 去重：同 (session, path, revision) 并发共享一次编排
 * - readArtifactSource：成功解码 UTF-8；失败 reject 附结构化 reason
 * - dispose：per-session in-flight 清理
 *
 * 运行：cd packages/core && npx vitest run src/domain/chat/__tests__/artifact-preview.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  disposeArtifactPreviewForSession,
  readArtifactSource,
  resolveArtifactPreviewUrl,
  setArtifactPreviewPorts,
  _resetArtifactPreviewForTest,
} from '../artifact-preview'

const SID = '11111111-2222-3333-4444-555555555555'
const ABS = `/data/ext-sessions/${SID}/artifacts/report.html`
const URL_OF = (r: number) => `http://127.0.0.1:45651/artifact/${SID}/tk/report.html?r=${r}`

function setup(opts?: {
  read?: ReturnType<typeof vi.fn>
  cachePut?: ReturnType<typeof vi.fn>
  loopbackUrl?: ReturnType<typeof vi.fn>
}) {
  setArtifactPreviewPorts({
    read: (opts?.read ?? vi.fn().mockResolvedValue({ ok: true, base64: 'PGh0bWw+', sha256: 'a'.repeat(64), size: 6 })) as never,
    cachePut: (opts?.cachePut ?? vi.fn().mockResolvedValue({ ok: true, path: '/cache/report.html' })) as never,
    loopbackUrl: (opts?.loopbackUrl ?? vi.fn().mockImplementation((_p: unknown) => Promise.resolve({ ok: true, url: URL_OF(1) }))) as never,
  })
}

beforeEach(() => {
  _resetArtifactPreviewForTest()
})

afterEach(() => {
  _resetArtifactPreviewForTest()
})

describe('rel 推导先行短路（会话外路径零 RPC，HP5 静态面）', () => {
  it('路径不含该会话 artifacts 标记段 → out_of_scope，read/cachePut/loopbackUrl 全不触', async () => {
    const read = vi.fn()
    const cachePut = vi.fn()
    const loopbackUrl = vi.fn()
    setup({ read, cachePut, loopbackUrl })
    const r = await resolveArtifactPreviewUrl(SID, '/tmp/elsewhere/report.html', 1)
    expect(r).toEqual({ ok: false, reason: 'out_of_scope' })
    expect(read).not.toHaveBeenCalled()
    expect(cachePut).not.toHaveBeenCalled()
    expect(loopbackUrl).not.toHaveBeenCalled()
  })

  it('会话 A 的标记段与请求 session 不匹配 → out_of_scope（跨会话路径不在该会话树内）', async () => {
    setup()
    const r = await resolveArtifactPreviewUrl(SID, '/data/ext-sessions/other-sid/artifacts/x.html', 1)
    expect(r).toEqual({ ok: false, reason: 'out_of_scope' })
  })

  it('Windows 反斜杠形态归一后仍可推导 rel', async () => {
    const loopbackUrl = vi.fn().mockResolvedValue({ ok: true, url: 'http://127.0.0.1:1/x' })
    setup({ loopbackUrl })
    const r = await resolveArtifactPreviewUrl(SID, `C:\\data\\ext-sessions\\${SID}\\artifacts\\sub\\x.html`, 1)
    expect(r.ok).toBe(true)
    expect(loopbackUrl).toHaveBeenCalledWith(expect.objectContaining({ relPath: 'sub/x.html' }))
  })
})

describe('成功链（readBinary → cache-put → loopback-url）', () => {
  it('三段顺序执行，relPath/revision 正确透传', async () => {
    const read = vi.fn().mockResolvedValue({ ok: true, base64: 'PGh0bWw+', sha256: 'a'.repeat(64), size: 6 })
    const cachePut = vi.fn().mockResolvedValue({ ok: true, path: '/cache/report.html' })
    const loopbackUrl = vi.fn().mockResolvedValue({ ok: true, url: URL_OF(7) })
    setup({ read, cachePut, loopbackUrl })
    const r = await resolveArtifactPreviewUrl(SID, ABS, 7)
    expect(r).toEqual({ ok: true, url: URL_OF(7) })
    expect(read).toHaveBeenCalledWith(SID, ABS)
    expect(cachePut).toHaveBeenCalledWith({ sessionId: SID, relPath: 'report.html', base64: 'PGh0bWw+' })
    expect(loopbackUrl).toHaveBeenCalledWith({ sessionId: SID, relPath: 'report.html', revision: 7 })
  })
})

describe('各环节失败逐段短路', () => {
  it('read 失败 → 错误码透传，cachePut 不触', async () => {
    const read = vi.fn().mockRejectedValue(Object.assign(new Error('too large'), { code: 'too_large' }))
    const cachePut = vi.fn()
    setup({ read, cachePut })
    const r = await resolveArtifactPreviewUrl(SID, ABS, 1)
    expect(r).toEqual({ ok: false, reason: 'too_large' })
    expect(cachePut).not.toHaveBeenCalled()
  })

  it('cache-put 失败 → write_failed 透传，loopbackUrl 不触', async () => {
    const cachePut = vi.fn().mockResolvedValue({ ok: false, reason: 'write_failed' })
    const loopbackUrl = vi.fn()
    setup({ cachePut, loopbackUrl })
    const r = await resolveArtifactPreviewUrl(SID, ABS, 1)
    expect(r).toEqual({ ok: false, reason: 'write_failed' })
    expect(loopbackUrl).not.toHaveBeenCalled()
  })

  it('loopback-url 失败 → unavailable 透传', async () => {
    const loopbackUrl = vi.fn().mockResolvedValue({ ok: false, reason: 'unavailable' })
    setup({ loopbackUrl })
    const r = await resolveArtifactPreviewUrl(SID, ABS, 1)
    expect(r).toEqual({ ok: false, reason: 'unavailable' })
  })

  it('port 注入缺位 → unavailable（容器显式不可预览错误态的编排侧语义）', async () => {
    // 不 setup：无 port 注入
    const r = await resolveArtifactPreviewUrl(SID, ABS, 1)
    expect(r).toEqual({ ok: false, reason: 'unavailable' })
  })

  it('sessionId 空串 → invalid_session（装配直调防线）', async () => {
    setup()
    const r = await resolveArtifactPreviewUrl('', ABS, 1)
    expect(r).toEqual({ ok: false, reason: 'invalid_session' })
  })
})

describe('in-flight 去重与 dispose', () => {
  it('同 (session, path, revision) 并发共享一次编排', async () => {
    const loopbackUrl = vi.fn().mockImplementation(() => new Promise((r) => setTimeout(() => r({ ok: true, url: URL_OF(1) }), 5)))
    setup({ loopbackUrl })
    const [a, b] = await Promise.all([
      resolveArtifactPreviewUrl(SID, ABS, 1),
      resolveArtifactPreviewUrl(SID, ABS, 1),
    ])
    expect(loopbackUrl).toHaveBeenCalledTimes(1)
    expect(a).toEqual(b)
  })

  it('不同 revision 不共享（刷新语义：新 revision = 新编排）', async () => {
    const loopbackUrl = vi.fn().mockResolvedValue({ ok: true, url: URL_OF(1) })
    setup({ loopbackUrl })
    await resolveArtifactPreviewUrl(SID, ABS, 1)
    await resolveArtifactPreviewUrl(SID, ABS, 2)
    expect(loopbackUrl).toHaveBeenCalledTimes(2)
  })

  it('dispose 清 per-session in-flight（挂起编排不再被后续同键请求共享）', async () => {
    let release: (v: { ok: true; url: string }) => void = () => {}
    const loopbackUrl = vi.fn()
      // Once 队列按注册序消费：第1次挂起（dispose 目标）、后续立即 resolve
      .mockImplementationOnce(() => new Promise((r) => { release = r }))
      .mockResolvedValue({ ok: true, url: URL_OF(1) })
    setup({ loopbackUrl })
    const first = resolveArtifactPreviewUrl(SID, ABS, 1)
    // 宏任务让出：等编排推进到 loopbackUrl 挂起（release 闭包已赋值）再 dispose
    await new Promise((r) => setTimeout(r, 0))
    disposeArtifactPreviewForSession(SID)
    release({ ok: true, url: URL_OF(1) })
    await first
    await resolveArtifactPreviewUrl(SID, ABS, 1)
    expect(loopbackUrl).toHaveBeenCalledTimes(2)
  })
})

describe('readArtifactSource（源码态票据通道）', () => {
  it('成功 → base64 解码 UTF-8 文本（含多字节中文）', async () => {
    const text = '<html>中文</html>'
    const bytes = new TextEncoder().encode(text)
    let binary = ''
    for (const b of bytes) binary += String.fromCharCode(b)
    const read = vi.fn().mockResolvedValue({ ok: true, base64: btoa(binary), sha256: 'a'.repeat(64), size: bytes.byteLength })
    setup({ read })
    const r = await readArtifactSource(SID, ABS)
    expect(r).toEqual({ content: text })
  })

  it('read 失败 → reject 附结构化 reason', async () => {
    const read = vi.fn().mockRejectedValue(Object.assign(new Error('not found'), { code: 'not_found' }))
    setup({ read })
    await expect(readArtifactSource(SID, ABS)).rejects.toMatchObject({ reason: 'not_found' })
  })
})
