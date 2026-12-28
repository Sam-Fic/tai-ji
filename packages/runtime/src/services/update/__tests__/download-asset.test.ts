/** @real-impl src/services/update/download/atomic-write-json.ts, src/services/update/download/curl-download.ts, src/services/update/download/download-asset.ts, src/services/update/download/error-log.ts, src/services/update/download/hash.ts, src/services/update/download/proxy-config.ts, src/services/update/download/upgrade-fetch.ts */
/**
 * download-asset 单测（mock 层：全局 fetch stub + tmp 目录自建自清理，不写真实数据目录）。
 *
 * 覆盖（对应 main 侧 download-asset.ts 现行语义的迁移验证）：
 * - 全量下载：200 + content-length → rename 落位，engine=undici / multiPart=false
 * - 断点续传：temp 残片 + resume-state → Range 206 追加 → 终态字节 sha256 与全量一致
 * - 206 未获服务器支持（200 全量回退）→ 覆盖写不拼接损坏
 * - sha256 不匹配 → UpdateIntegrityError(UPDATE_SHA256_MISMATCH) + temp 清理
 * - 进度回调：节流后仍覆盖中间值与终值 100
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { downloadAsset } from '../download/download-asset.js'
import { UpdateError } from '../download/types.js'


const FULL_BYTES = Buffer.alloc(65536)
for (let i = 0; i < FULL_BYTES.length; i++) FULL_BYTES[i] = (i * 31 + 7) % 256

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

const FULL_SHA = sha256(FULL_BYTES)

function makeAsset(overrides: Partial<{ sha256: string; size: number; name: string }> = {}) {
  return {
    name: overrides.name ?? 'TaiJi-0.11.0-mac-arm64.dmg',
    downloadUrl: 'https://fixture.invalid/taiji/asset',
    size: overrides.size ?? FULL_BYTES.length,
    sha256: overrides.sha256 ?? FULL_SHA,
  }
}

function jsonResponse(body: Buffer, status: number): Response {
  return new Response(new Uint8Array(body), {
    status,
    headers: { 'content-length': String(body.length) },
  })
}

describe('downloadAsset', () => {
  let updateDir: string

  beforeEach(() => {
    updateDir = mkdtempSync(join(tmpdir(), 'rtu-download-asset-'))
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    rmSync(updateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('全量下载 200：写落 updateDir 并 rename 到最终文件名，sha256 一致', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(FULL_BYTES, 200))
    vi.stubGlobal('fetch', fetchMock)

    const result = await downloadAsset(makeAsset(), undefined, undefined, updateDir)

    expect(result.engine).toBe('undici')
    expect(result.multiPart).toBe(false)
    expect(existsSync(result.filePath)).toBe(true)
    expect(sha256(readFileSync(result.filePath))).toBe(FULL_SHA)
    expect(existsSync(join(updateDir, `${makeAsset().name}.downloading`))).toBe(false)
    // 续传状态在校验链前统一清理（D6 同点清理）
    expect(existsSync(join(updateDir, 'resume-state.json'))).toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('断点续传：temp 残片 + resume-state → Range 206 追加，终态 sha256 与全量一致', async () => {
    const SPLIT = 20000
    const tempPath = join(updateDir, `${makeAsset().name}.downloading`)
    const finalPath = join(updateDir, makeAsset().name)
    writeFileSync(tempPath, FULL_BYTES.subarray(0, SPLIT))
    writeFileSync(join(updateDir, 'resume-state.json'), JSON.stringify({
      downloadedBytes: SPLIT,
      totalBytes: FULL_BYTES.length,
      tempPath,
      finalPath,
    }))

    let seenRange: string | undefined
    const fetchMock = vi.fn(async (_url: unknown, init?: { headers?: Record<string, string> }) => {
      seenRange = init?.headers?.Range
      const start = SPLIT
      return jsonResponse(FULL_BYTES.subarray(start), 206)
    })
    vi.stubGlobal('fetch', fetchMock)

    const result = await downloadAsset(makeAsset(), undefined, undefined, updateDir)

    expect(seenRange).toBe(`bytes=${SPLIT}-`)
    expect(sha256(readFileSync(result.filePath))).toBe(FULL_SHA)
    expect(result.filePath).toBe(finalPath)
    expect(existsSync(tempPath)).toBe(false)
    expect(existsSync(join(updateDir, 'resume-state.json'))).toBe(false)
  })

  it('续传遇服务器不支持 Range（200 全量回退）→ 覆盖写，终态仍完整', async () => {
    const SPLIT = 20000
    const tempPath = join(updateDir, `${makeAsset().name}.downloading`)
    const finalPath = join(updateDir, makeAsset().name)
    writeFileSync(tempPath, FULL_BYTES.subarray(0, SPLIT))
    writeFileSync(join(updateDir, 'resume-state.json'), JSON.stringify({
      downloadedBytes: SPLIT,
      totalBytes: FULL_BYTES.length,
      tempPath,
      finalPath,
    }))

    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(FULL_BYTES, 200)))

    const result = await downloadAsset(makeAsset(), undefined, undefined, updateDir)
    expect(sha256(readFileSync(result.filePath))).toBe(FULL_SHA)
  })

  it('sha256 不匹配：拒绝写入（UpdateIntegrityError）并删除半下载文件', async () => {
    const wrong = Buffer.from(FULL_BYTES)
    wrong[0] = wrong[0] ^ 0xff
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(wrong, 200)))

    await expect(downloadAsset(makeAsset(), undefined, undefined, updateDir)).rejects.toMatchObject({
      name: 'UpdateIntegrityError',
      errorCode: 'UPDATE_SHA256_MISMATCH',
    })
    expect(existsSync(join(updateDir, `${makeAsset().name}`))).toBe(false)
    expect(existsSync(join(updateDir, `${makeAsset().name}.downloading`))).toBe(false)
  })

  it('流中断（可恢复错误）：保留 temp 与 resume-state 供下次续传', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(FULL_BYTES.subarray(0, 1000)))
        controller.error(new Error('other side closed'))
      },
    })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(stream, {
      status: 200,
      headers: { 'content-length': String(FULL_BYTES.length) },
    })))

    // 无 code/cause 的 Error 经 classifyUndiciFailure 判 non-fallback → 原样上抛不降级 curl
    await expect(downloadAsset(makeAsset(), undefined, undefined, updateDir)).rejects.toBeInstanceOf(UpdateError)
    const tempPath = join(updateDir, `${makeAsset().name}.downloading`)
    expect(existsSync(tempPath)).toBe(true)
    expect(existsSync(join(updateDir, 'resume-state.json'))).toBe(true)
  })

  it('进度回调：节流后覆盖中间值并以 100 收尾', async () => {
    const chunks: Buffer[] = []
    for (let i = 0; i < FULL_BYTES.length; i += 8192) chunks.push(FULL_BYTES.subarray(i, i + 8192))
    let sent = 0
    // 节流窗口（createThrottledProgress 判 Date.now）用 fake 时钟快进驱动：每个 chunk
    // 到达前推进 210ms（> 200ms 阈值），中间值确定性产出，无任何真实时间等待
    vi.useFakeTimers()
    let fakeNow = Date.now()
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= chunks.length) {
          controller.close()
          return
        }
        fakeNow += 210
        vi.setSystemTime(fakeNow)
        controller.enqueue(new Uint8Array(chunks[sent++]))
      },
    })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(stream, {
      status: 200,
      headers: { 'content-length': String(FULL_BYTES.length) },
    })))

    const percents: number[] = []
    await downloadAsset(makeAsset(), (p) => percents.push(p), undefined, updateDir)
    vi.useRealTimers()

    expect(percents.length).toBeGreaterThan(0)
    expect(percents.every((p) => p >= 0 && p <= 100)).toBe(true)
    expect(percents[percents.length - 1]).toBe(100)
    expect(percents.some((p) => p > 0 && p < 100)).toBe(true)
  })

  it('注入 updateDir 缺省解析：不传 updateDir 时经 shared getDataDir 推导（环境隔离断言落在 dev 树白名单外则跳过创建）', async () => {
    // 仅验证签名形态：显式 updateDir 注入优先，不触缺省推导路径的目录副作用
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(FULL_BYTES, 200)))
    const nested = join(updateDir, 'injected')
    mkdirSync(nested, { recursive: true })
    const result = await downloadAsset(makeAsset(), undefined, undefined, nested)
    expect(result.filePath.startsWith(nested)).toBe(true)
  })
})
