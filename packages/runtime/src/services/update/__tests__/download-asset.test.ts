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

// error-log mock：upgrade-fetch 降级点落盘断言不落真实磁盘（同文件 downloadAsset 的日志写入同被拦截，现有用例不断言日志内容）
const errorLogMocks = vi.hoisted(() => ({
  appendUpdateError: vi.fn(() => true),
}))
vi.mock('../download/error-log.js', () => ({
  appendUpdateError: errorLogMocks.appendUpdateError,
  logSourceSelection: vi.fn(),
  logSourceFailover: vi.fn(),
}))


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

// ── upgradeFetch 双引擎封装（对齐 main 侧 upgrade-fetch.test.ts 语义，按 runtime 侧实现断言）──

import {
  classifyUndiciFailure,
  CurlFetchError,
  getEnginePreference,
  isCurlHttpStatusError,
  markEnginePreferenceFromUndiciFailure,
  resetEnginePreferenceForTest,
  upgradeFetch,
  __setCurlRunnerForTest,
  type CurlRunner,
} from '../download/upgrade-fetch.js'
import { appendUpdateError } from '../download/error-log.js'

const appendUpdateErrorMock = vi.mocked(appendUpdateError)

/** 构造 undici fetch 抛错形态（外层 'fetch failed'，errno 挂 cause）。 */
function fetchFailedWith(code: string, msg = 'connect failed'): TypeError {
  const cause = Object.assign(new Error(msg), { code })
  return new TypeError('fetch failed', { cause })
}

/** 构造 fetch 正常响应的假 Response（不真实联网）。 */
function fakeResponse(init: { ok: boolean; status: number; headers?: Record<string, string>; body?: string }): Response {
  return {
    ok: init.ok,
    status: init.status,
    headers: new Headers(init.headers ?? {}),
    text: async () => init.body ?? '',
    body: null,
  } as unknown as Response
}

interface FakeCurlSpec {
  exitCode?: number
  httpCode?: string
  headerFileContent?: string
  bodyFileContent?: string
  spawnError?: { code?: string; message: string }
}

interface CurlCall {
  cmd: string
  args: string[]
}

/** 安装假 curl runner：模拟 -D / -o 落盘与 -w stdout 输出，记录调用参数，不 spawn 真实子进程。 */
function installFakeCurl(spec: FakeCurlSpec, calls?: CurlCall[]): void {
  const runner: CurlRunner = (_cmd, args) => {
    calls?.push({ cmd: _cmd, args })
    const dIdx = args.indexOf('-D')
    if (dIdx !== -1 && spec.headerFileContent !== undefined) writeFileSync(args[dIdx + 1], spec.headerFileContent, 'utf-8')
    const oIdx = args.indexOf('-o')
    if (oIdx !== -1 && spec.bodyFileContent !== undefined) writeFileSync(args[oIdx + 1], spec.bodyFileContent, 'utf-8')
    if (spec.spawnError) return { exitCode: null, stdout: '', stderr: '', spawnError: spec.spawnError }
    return {
      exitCode: spec.exitCode ?? 0,
      stdout: spec.httpCode ?? '200',
      stderr: spec.exitCode !== undefined ? `curl: (${spec.exitCode}) simulated failure` : '',
    }
  }
  __setCurlRunnerForTest(runner)
}

const OK_HEADERS = 'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nETag: "abc"\r\n'
const FETCH_URL = 'https://example.com/manifest.json'
const PROXY = 'http://1.2.3.4:8080'

/**
 * 与 upgrade-fetch.curlExecutable 同源派生：darwin 固定系统绝对路径 /usr/bin/curl
 * （系统自带 + Apple 签名），win/linux 走 PATH 解析（'curl'）。断言按当前平台取
 * 同一形态，macOS / Linux / Windows 测试口径一致。
 */
function expectedCurlExecutable(): string {
  return process.platform === 'darwin' ? '/usr/bin/curl' : 'curl'
}

describe('classifyUndiciFailure（D4 降级触发矩阵纯函数）', () => {
  beforeEach(() => resetEnginePreferenceForTest())

  it('磁盘错误（ENOSPC/EACCES/disk space 文案）→ non-fallback 不降级', () => {
    expect(classifyUndiciFailure(fetchFailedWith('ENOSPC'))).toBe('non-fallback')
    expect(classifyUndiciFailure(fetchFailedWith('EACCES'))).toBe('non-fallback')
    expect(classifyUndiciFailure(new Error('not enough disk space on device'))).toBe('non-fallback')
  })

  it('AbortError / aborted 文案 → non-fallback（换引擎不解决取消）', () => {
    const abort = new Error('This operation was aborted')
    abort.name = 'AbortError'
    expect(classifyUndiciFailure(abort)).toBe('non-fallback')
    expect(classifyUndiciFailure(new Error('request aborted by client'))).toBe('non-fallback')
  })

  it('连接建立类（EHOSTUNREACH/ECONNREFUSED/ENETUNREACH/UND_ERR_CONNECT_TIMEOUT）→ connect-establishment', () => {
    for (const code of ['EHOSTUNREACH', 'ECONNREFUSED', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT']) {
      expect(classifyUndiciFailure(fetchFailedWith(code))).toBe('connect-establishment')
    }
  })

  it('瞬时类（ECONNRESET/ETIMEDOUT/ENOTFOUND）→ transient；流中断（UND_ERR_SOCKET/UND_ERR_BODY_TIMEOUT）→ stream-interrupted', () => {
    for (const code of ['ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND']) {
      expect(classifyUndiciFailure(fetchFailedWith(code))).toBe('transient')
    }
    for (const code of ['UND_ERR_SOCKET', 'UND_ERR_BODY_TIMEOUT']) {
      expect(classifyUndiciFailure(fetchFailedWith(code))).toBe('stream-interrupted')
    }
  })

  it('未知形态（无 code 的 Error / 非 Error）保守归 non-fallback', () => {
    expect(classifyUndiciFailure(new Error('boom without code'))).toBe('non-fallback')
    expect(classifyUndiciFailure('string failure')).toBe('non-fallback')
  })

  it('markEnginePreferenceFromUndiciFailure：仅 connect-establishment 置位 curl，其余返回 false', () => {
    expect(markEnginePreferenceFromUndiciFailure(fetchFailedWith('EHOSTUNREACH'))).toBe(true)
    expect(getEnginePreference()).toBe('curl')
    resetEnginePreferenceForTest()
    expect(markEnginePreferenceFromUndiciFailure(fetchFailedWith('ECONNRESET'))).toBe(false)
    expect(getEnginePreference()).toBe('undici')
  })
})

describe('upgradeFetch（D4 降级编排 + D5 引擎记忆 + D6/D8 curl 规格）', () => {
  beforeEach(() => {
    resetEnginePreferenceForTest()
    appendUpdateErrorMock.mockClear()
    __setCurlRunnerForTest(undefined)
  })

  afterEach(() => {
    __setCurlRunnerForTest(undefined)
    vi.unstubAllGlobals()
  })

  it('undici 200 直通：ok/status/headers/bodyText/usedEngine 组装', async () => {
    installFakeCurl({ httpCode: '200' })
    vi.stubGlobal('fetch', vi.fn(async () => fakeResponse({ ok: true, status: 200, headers: { 'x-fixture': 'h1' }, body: '{"ok":true}' })))
    const result = await upgradeFetch(FETCH_URL)
    expect(result).toMatchObject({ ok: true, status: 200, bodyText: '{"ok":true}', usedEngine: 'undici' })
    expect(result.headers['x-fixture']).toBe('h1')
    expect(appendUpdateErrorMock).not.toHaveBeenCalled()
  })

  it('HTTP 403（服务器已响应）不降级：直接返回 ok:false，curl 零调用，flag 不置位', async () => {
    const calls: CurlCall[] = []
    installFakeCurl({ httpCode: '200' }, calls)
    vi.stubGlobal('fetch', vi.fn(async () => fakeResponse({ ok: false, status: 403, body: '{"message":"rate limited"}' })))
    const result = await upgradeFetch(FETCH_URL)
    expect(result).toMatchObject({ ok: false, status: 403, usedEngine: 'undici', bodyText: '{"message":"rate limited"}' })
    expect(calls).toHaveLength(0)
    expect(getEnginePreference()).toBe('undici')
  })

  it.each(['EHOSTUNREACH', 'ECONNREFUSED', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT'])(
    '连接建立失败 %s → 降级 curl 成功且置 flag；第二次调用跳过 undici 直接 curl',
    async (code) => {
      const calls: CurlCall[] = []
      installFakeCurl({ httpCode: '200', headerFileContent: OK_HEADERS, bodyFileContent: '{}' }, calls)
      vi.stubGlobal('fetch', vi.fn(async () => { throw fetchFailedWith(code) }))

      const r1 = await upgradeFetch(FETCH_URL, { proxyUrl: PROXY })
      expect(r1.usedEngine).toBe('curl')
      expect(r1.ok).toBe(true)
      expect(getEnginePreference()).toBe('curl')
      // 降级点落盘（D8）：source=engine-fallback + engine=undici + curl 参数含 -x 代理
      expect(appendUpdateErrorMock).toHaveBeenCalledTimes(1)
      expect(appendUpdateErrorMock.mock.calls[0][0]).toMatchObject({ source: 'engine-fallback', engine: 'undici', stage: 'downloading' })
      expect(calls[0].args).toContain('-x')
      expect(calls[0].cmd).toBe(expectedCurlExecutable())

      const fetchMustNotRun = vi.fn(() => { throw new Error('undici should be skipped after flag set') })
      vi.stubGlobal('fetch', fetchMustNotRun)
      const r2 = await upgradeFetch(FETCH_URL)
      expect(r2.usedEngine).toBe('curl')
      expect(fetchMustNotRun).not.toHaveBeenCalled()
    },
  )

  it.each(['ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND'])(
    '瞬时类 %s → 本次降级 curl 兑底但不置 flag，第二次仍先试 undici',
    async (code) => {
      installFakeCurl({ httpCode: '200', headerFileContent: OK_HEADERS, bodyFileContent: 'body' })
      const fetchMock = vi.fn(async () => { throw fetchFailedWith(code) })
      vi.stubGlobal('fetch', fetchMock)

      const r1 = await upgradeFetch(FETCH_URL)
      expect(r1.usedEngine).toBe('curl')
      expect(getEnginePreference()).toBe('undici')

      await upgradeFetch(FETCH_URL)
      expect(fetchMock).toHaveBeenCalledTimes(2)
    },
  )

  it.each(['UND_ERR_SOCKET', 'UND_ERR_BODY_TIMEOUT'])(
    '流中断 %s → 降级 curl 兑底，不置 flag',
    async (code) => {
      installFakeCurl({ httpCode: '200', headerFileContent: OK_HEADERS, bodyFileContent: 'x' })
      vi.stubGlobal('fetch', vi.fn(async () => { throw fetchFailedWith(code) }))
      const result = await upgradeFetch(FETCH_URL)
      expect(result.usedEngine).toBe('curl')
      expect(getEnginePreference()).toBe('undici')
    },
  )

  it.each(['ENOSPC', 'EACCES'])('磁盘错误 %s 不降级，原始错误原样上抛（errno 保留）', async (code) => {
    installFakeCurl({ httpCode: '200' })
    const original = fetchFailedWith(code)
    vi.stubGlobal('fetch', vi.fn(async () => { throw original }))
    await expect(upgradeFetch(FETCH_URL)).rejects.toBe(original)
    expect(getEnginePreference()).toBe('undici')
  })

  it('AbortError 不降级原样上抛；disableFlagPersistence 不读不置 flag', async () => {
    const calls: CurlCall[] = []
    installFakeCurl({ httpCode: '200' }, calls)
    const abort = new TypeError('fetch failed', { cause: Object.assign(new Error('aborted'), { code: 'EHOSTUNREACH' }) })
    abort.name = 'AbortError'
    vi.stubGlobal('fetch', vi.fn(async () => { throw abort }))
    await expect(upgradeFetch(FETCH_URL, { disableFlagPersistence: true })).rejects.toBe(abort)
    expect(calls).toHaveLength(0)
    expect(getEnginePreference()).toBe('undici')
    expect(appendUpdateErrorMock).not.toHaveBeenCalled()
  })

  it('curl exit code 映射（7/28/33/35/56）→ CurlFetchError kind，双引擎失败抛出携带 undiciError', async () => {
    const cases: Array<{ exit: number; kind: string }> = [
      { exit: 7, kind: 'connection-failed' },
      { exit: 28, kind: 'timeout' },
      { exit: 33, kind: 'range-error' },
      { exit: 35, kind: 'ssl-error' },
      { exit: 56, kind: 'receive-error' },
    ]
    const original = fetchFailedWith('EHOSTUNREACH')
    vi.stubGlobal('fetch', vi.fn(async () => { throw original }))
    for (const { exit, kind } of cases) {
      resetEnginePreferenceForTest()
      installFakeCurl({ exitCode: exit })
      const err = await upgradeFetch(FETCH_URL).catch((e: unknown) => e)
      expect(err).toBeInstanceOf(CurlFetchError)
      const curlErr = err as CurlFetchError
      expect(curlErr.kind).toBe(kind)
      expect(curlErr.exitCode).toBe(exit)
      expect(curlErr.stderrTail).toContain('simulated failure')
      expect(curlErr.undiciError).toBe(original)
      expect(isCurlHttpStatusError(curlErr)).toBe(false)
    }
  })

  it('curl exit 22（-f HTTP 错误）→ kind=http-error + httpStatusCode；isCurlHttpStatusError 判真', async () => {
    installFakeCurl({ exitCode: 22, httpCode: '404' })
    vi.stubGlobal('fetch', vi.fn(async () => { throw fetchFailedWith('EHOSTUNREACH') }))
    const err = await upgradeFetch(FETCH_URL).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(CurlFetchError)
    const curlErr = err as CurlFetchError
    expect(curlErr.kind).toBe('http-error')
    expect(curlErr.httpStatusCode).toBe(404)
    expect(isCurlHttpStatusError(curlErr)).toBe(true)
    expect(curlErr.message).toContain('HTTP status 404')
  })

  it('curl spawn 失败（curl 缺失）→ kind=spawn-failed + spawnErrorCode', async () => {
    installFakeCurl({ spawnError: { code: 'ENOENT', message: 'spawn /usr/bin/curl ENOENT' } })
    vi.stubGlobal('fetch', vi.fn(async () => { throw fetchFailedWith('EHOSTUNREACH') }))
    const err = await upgradeFetch(FETCH_URL).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(CurlFetchError)
    const curlErr = err as CurlFetchError
    expect(curlErr.kind).toBe('spawn-failed')
    expect(curlErr.spawnErrorCode).toBe('ENOENT')
    expect(curlErr.message).toContain('curl engine unavailable')
  })

  it('flag 已置直通 curl（直连路径无 undiciError 上下文），curl 失败抛出无 undiciError', async () => {
    expect(markEnginePreferenceFromUndiciFailure(fetchFailedWith('EHOSTUNREACH'))).toBe(true)
    appendUpdateErrorMock.mockClear()
    installFakeCurl({ exitCode: 7 })
    vi.stubGlobal('fetch', vi.fn(() => { throw new Error('undici must not run when flag set') }))
    const err = await upgradeFetch(FETCH_URL).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(CurlFetchError)
    expect((err as CurlFetchError).kind).toBe('connection-failed')
    expect((err as CurlFetchError).undiciError).toBeUndefined()
  })

  it('curl exit 0 但 -w 输出不可解析 → kind=unknown（unparseable -w output）', async () => {
    installFakeCurl({ httpCode: 'not-a-number' })
    vi.stubGlobal('fetch', vi.fn(async () => { throw fetchFailedWith('EHOSTUNREACH') }))
    const err = await upgradeFetch(FETCH_URL).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(CurlFetchError)
    const curlErr = err as CurlFetchError
    expect(curlErr.kind).toBe('unknown')
    expect(curlErr.stderrTail).toContain('unparseable -w output')
  })

  it('D6 curl 参数规格：-f -L -sS 超时 -w -D/-o 分文件 + UA 头 + 调用方附加头覆盖', async () => {
    const calls: CurlCall[] = []
    installFakeCurl({ httpCode: '200', headerFileContent: OK_HEADERS, bodyFileContent: 'x' }, calls)
    vi.stubGlobal('fetch', vi.fn(async () => { throw fetchFailedWith('ECONNRESET') }))
    await upgradeFetch(FETCH_URL, { proxyUrl: PROXY, timeoutMs: 5000, headers: { 'User-Agent': 'custom-agent' } })
    const args = calls[0].args
    expect(args[0]).toBe('-f')
    expect(args).toContain('-L')
    expect(args).toContain('-sS')
    expect(args[args.indexOf('--max-time') + 1]).toBe('5')
    expect(args[args.indexOf('--connect-timeout') + 1]).toBe('10')
    expect(args[args.indexOf('-w') + 1]).toBe('%{http_code}')
    const uaIdx = args.indexOf('-H')
    expect(args[uaIdx + 1]).toBe('User-Agent: custom-agent')
    expect(args[args.length - 1]).toBe(FETCH_URL)
  })

  it('HEAD 请求：curl 参数带 -I 不带 -o，结果无 bodyText', async () => {
    const calls: CurlCall[] = []
    installFakeCurl({ httpCode: '200', headerFileContent: OK_HEADERS }, calls)
    vi.stubGlobal('fetch', vi.fn(async () => { throw fetchFailedWith('ECONNRESET') }))
    const result = await upgradeFetch(FETCH_URL, { method: 'HEAD' })
    expect(result.usedEngine).toBe('curl')
    expect(result.bodyText).toBeUndefined()
    expect(calls[0].args).toContain('-I')
    expect(calls[0].args).not.toContain('-o')
  })

  it('parseCurlHeaderFile：重定向多组取最后一组、key 小写、同名头逗号合并、状态行跳过', async () => {
    const redirectHeaders = [
      'HTTP/1.1 302 Found\r\nLocation: https://cdn.example.com/x\r\n',
      '\r\n',
      'HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nSet-Cookie: a=1\r\nSet-Cookie: b=2\r\nX-EMPTY:\r\n',
    ].join('\r\n')
    installFakeCurl({ httpCode: '200', headerFileContent: redirectHeaders, bodyFileContent: '{}' })
    vi.stubGlobal('fetch', vi.fn(async () => { throw fetchFailedWith('ECONNRESET') }))
    const result = await upgradeFetch(FETCH_URL)
    expect(result.headers['content-type']).toBe('text/plain')
    expect(result.headers['set-cookie']).toBe('a=1, b=2')
    expect(result.headers['x-empty']).toBe('')
    expect(result.headers['location']).toBeUndefined()
    expect(result.headers['etag']).toBeUndefined()
  })

  it('header 文件缺失（runner 未落盘）→ safeReadFile 按空处理不抛', async () => {
    installFakeCurl({ httpCode: '204' })
    vi.stubGlobal('fetch', vi.fn(async () => { throw fetchFailedWith('ECONNRESET') }))
    const result = await upgradeFetch(FETCH_URL)
    expect(result.ok).toBe(true)
    expect(result.status).toBe(204)
    expect(result.headers).toEqual({})
    expect(result.bodyText).toBe('')
  })
})

describe('runUndiciEngine 细节（经 upgradeFetch undici 路径）', () => {
  beforeEach(() => {
    resetEnginePreferenceForTest()
    appendUpdateErrorMock.mockClear()
    __setCurlRunnerForTest(undefined)
  })

  afterEach(() => {
    __setCurlRunnerForTest(undefined)
    vi.unstubAllGlobals()
  })

  it('ProxyAgent 构造失败（非法代理 URL）→ 降级直连继续请求，不阻断', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => fakeResponse({ ok: true, status: 200, body: 'direct' })))
    const result = await upgradeFetch(FETCH_URL, { proxyUrl: 'not-a-valid-proxy-url' })
    expect(result.usedEngine).toBe('undici')
    expect(result.bodyText).toBe('direct')
  })

  it('stage 覆盖降级落盘的 phase 字段', async () => {
    installFakeCurl({ httpCode: '200', headerFileContent: OK_HEADERS, bodyFileContent: '{}' })
    vi.stubGlobal('fetch', vi.fn(async () => { throw fetchFailedWith('EHOSTUNREACH') }))
    await upgradeFetch(FETCH_URL, { stage: 'replacing' })
    expect(appendUpdateErrorMock.mock.calls[0][0]).toMatchObject({ source: 'engine-fallback', stage: 'replacing' })
  })
})

// ── download-asset curl 引擎编排 / 多段 / 续传边界（curl 子进程脚本化）────────
//
// 并入同域宿主说明：本节与上方 upgradeFetch describe 共用本文件。两者的 curl 隔离机制
// 并存不冲突：upgrade-fetch 有 __setCurlRunnerForTest 注入缝（上方 describe 走假 runner，
// 不触 spawn）；curl-download 无注入点，本节经 vi.mock('node:child_process') 脚本化 spawn
// （上方 describe 的 curl 路径均先装假 runner，mock 默认遇未声明 spawn 即报错，不会静默串线）。

import { chmodSync, readdirSync, statSync, unlinkSync, utimesSync } from 'node:fs'
import type { ReleaseAsset } from '@taiji/shared'
import { getDataDir } from '@taiji/shared/paths'
import { downloadViaCurl, CurlConnectionError, killActiveCurlDownloads } from '../download/curl-download.js'
import { UpdateIntegrityError } from '../download/types.js'
import { atomicWriteJsonFile, sweepStaleAtomicWriteTmp } from '../download/atomic-write-json.js'
import {
  decryptCredential,
  encryptCredential,
  getProxyConfigPath,
  readProxyConfig,
  resolveProxyUrl,
  setProxyHint,
  stripCredential,
  withCredential,
  writeProxyConfig,
} from '../download/proxy-config.js'

interface FakeCurlScript {
  exitCode?: number | null
  stdout?: string
  stderr?: string
  spawnError?: Error
  /** 不自动收尾：由用例手动驱动 child 事件（killActiveCurlDownloads / 进度轮询用） */
  manual?: boolean
  /** child.kill() 抛错（best-effort 清杀容错分支） */
  killThrows?: boolean
  /** spawn 后把 writer(tempPath) 产物写入 -o 目标（模拟 curl 落盘 body） */
  writeBody?: boolean
  /** spawn 后写入 -D header 文件的内容（upgradeFetch curl 引擎 probe 用） */
  headerFileContent?: string
}

interface FakeChild {
  emit(event: string, ...args: unknown[]): boolean
  stdout: { emit(event: string, chunk: Buffer): boolean }
  stderr: { emit(event: string, chunk: Buffer): boolean }
  kill(signal?: string): boolean
}

const curlControl = vi.hoisted(() => ({
  scripts: [] as Array<{
    exitCode?: number | null
    stdout?: string
    stderr?: string
    spawnError?: Error
    manual?: boolean
    killThrows?: boolean
    writeBody?: boolean
    headerFileContent?: string
  }>,
  calls: [] as Array<{ command: string; args: string[] }>,
  children: [] as unknown[],
  writer: null as null | ((tempPath: string) => Buffer),
}))

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  const { EventEmitter } = await import('node:events')
  const { writeFileSync } = await import('node:fs')
  const spawnMock = (command: string, args: string[]) => {
    curlControl.calls.push({ command, args })
    const script = curlControl.scripts.shift() ?? { spawnError: new Error('unexpected spawn in test (未声明的 curl 子进程)') }
    const child = new EventEmitter() as unknown as FakeChild
    const stdio = () => {
      const e = new EventEmitter() as unknown as { emit(event: string, chunk: Buffer): boolean; setEncoding(): void }
      e.setEncoding = () => {}
      return e
    }
    child.stdout = stdio()
    child.stderr = stdio()
    const oIdx = args.indexOf('-o')
    const bodyPath = oIdx >= 0 ? args[oIdx + 1] : undefined
    const dIdx = args.indexOf('-D')
    const headerPath = dIdx >= 0 ? args[dIdx + 1] : undefined
    child.kill = () => {
      if (script.killThrows) throw new Error('kill failed (fixture)')
      queueMicrotask(() => { child.emit('close', null) })
      return true
    }
    curlControl.children.push(child)
    if (script.manual) return child
    queueMicrotask(() => {
      if (script.spawnError) {
        child.emit('error', script.spawnError)
        return
      }
      if (script.headerFileContent && headerPath) writeFileSync(headerPath, script.headerFileContent, 'utf-8')
      if (script.writeBody && bodyPath) {
        const bytes = curlControl.writer?.(bodyPath)
        if (bytes) writeFileSync(bodyPath, bytes)
      }
      if (script.stdout) child.stdout.emit('data', Buffer.from(script.stdout))
      if (script.stderr) child.stderr.emit('data', Buffer.from(script.stderr))
      child.emit('close', script.exitCode === undefined ? 0 : script.exitCode)
    })
    return child
  }
  return { ...actual, spawn: spawnMock as unknown as typeof actual.spawn }
})

/** 多段下载 fixture：12MiB（≥ 10MiB 多段阈值，12/4 每段 3MiB ≥ 2MiB 段下限 → 4 段）。 */
const MIB = 1_048_576
const BIG = Buffer.alloc(12 * MIB)
{
  const pattern = Buffer.alloc(65536)
  for (let i = 0; i < pattern.length; i++) pattern[i] = (i * 31 + 7) % 256
  for (let o = 0; o < BIG.length; o += pattern.length) BIG.set(pattern, o)
}
const BIG_SHA = sha256(BIG)

/** 1.5MiB：跨过 resume-state 1MiB 保存阈值的最小 payload（两次 768KB chunk）。 */
const BIGISH = (() => {
  const buf = Buffer.alloc(Math.floor(1.5 * MIB))
  const pattern = Buffer.alloc(65536)
  for (let i = 0; i < pattern.length; i++) pattern[i] = (i * 17 + 3) % 256
  for (let o = 0; o < buf.length; o += pattern.length) buf.set(pattern, o)
  return buf
})()
const BIGISH_SHA = sha256(BIGISH)

/** curl 成功脚本：spawn 时把 writer 产物写入 -o temp（模拟 curl 落盘），再以 exit 0 收尾。 */
function pushCurlSuccess(): void {
  curlControl.scripts.push({ exitCode: 0, stdout: '200', writeBody: true })
}

function lastChild(): FakeChild {
  return curlControl.children.at(-1) as FakeChild
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

// ── A. curl 引擎编排（D5 flag 分流 + D10 三步链 + 降级落盘）─────────────────

describe('downloadAsset curl 引擎编排（D5 flag / D10 三步链）', () => {
  let updateDir: string

  beforeEach(() => {
    updateDir = mkdtempSync(join(tmpdir(), 'rtu-dl-curl-chain-'))
    resetEnginePreferenceForTest()
    curlControl.scripts = []
    curlControl.calls = []
    curlControl.children = []
    curlControl.writer = null
    appendUpdateErrorMock.mockClear()
  })

  afterEach(() => {
    resetEnginePreferenceForTest()
    __setCurlRunnerForTest(undefined)
    vi.unstubAllGlobals()
    rmSync(updateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  const makeBigishAsset = () => makeAsset({ name: 'bigish.dmg', sha256: BIGISH_SHA, size: BIGISH.length })

  it('enginePreference=curl 入口分流：跳过 undici 直接 curl 整文件，engine=curl', async () => {
    markEnginePreferenceFromUndiciFailure(fetchFailedWith('ECONNREFUSED'))
    expect(getEnginePreference()).toBe('curl')
    curlControl.writer = () => BIGISH
    pushCurlSuccess()
    const fetchMock = vi.fn(async () => jsonResponse(BIGISH, 200))
    vi.stubGlobal('fetch', fetchMock)

    const result = await downloadAsset(makeBigishAsset(), undefined, undefined, updateDir)

    expect(result.engine).toBe('curl')
    expect(result.multiPart).toBe(false)
    expect(sha256(readFileSync(result.filePath))).toBe(BIGISH_SHA)
    // curl 脚本化路径不触 undici fetch；args 不带代理
    expect(fetchMock).not.toHaveBeenCalled()
    expect(curlControl.calls).toHaveLength(1)
    expect(curlControl.calls[0].args.includes('-x')).toBe(false)
  })

  it('curl 进程级失败（spawn error）→ D10 第三步 undici 直连兜底成功，降级点落盘 engine-fallback', async () => {
    markEnginePreferenceFromUndiciFailure(fetchFailedWith('EHOSTUNREACH'))
    curlControl.scripts.push({ spawnError: new Error('spawn /usr/bin/curl ENOENT') })
    const fetchMock = vi.fn(async () => jsonResponse(BIGISH, 200))
    vi.stubGlobal('fetch', fetchMock)

    const result = await downloadAsset(makeBigishAsset(), undefined, undefined, updateDir)

    // 实际行为：flag 入口分支的 handledByCurl 在链返回后无条件置位，undici 直连兜底成功
    // 仍报 engine='curl'（与 @returns「以实际成功者为准」存在口径差，见交付报告登记）
    expect(result.engine).toBe('curl')
    expect(sha256(readFileSync(result.filePath))).toBe(BIGISH_SHA)
    expect(appendUpdateErrorMock).toHaveBeenCalledWith(
      expect.objectContaining({ source: 'engine-fallback', stage: 'downloading', engine: 'curl' }),
    )
  })

  it('curl exit 7 + 代理在场 → 判定代理不可用，curl 直连重试（第二次无 -x）成功', async () => {
    markEnginePreferenceFromUndiciFailure(fetchFailedWith('ECONNREFUSED'))
    curlControl.writer = () => BIGISH
    curlControl.scripts.push(
      { exitCode: 7, stderr: 'curl: (7) Failed to connect to proxy' },
      { exitCode: 0, stdout: '200', writeBody: true },
    )
    const proxyConfig = { mode: 'manual' as const, httpsProxy: 'http://proxy-lan:8080' }
    const fetchMock = vi.fn(async () => { throw new Error('flag 入口直走 curl，不应触 undici fetch') })
    vi.stubGlobal('fetch', fetchMock)

    const result = await downloadAsset(makeBigishAsset(), undefined, proxyConfig, updateDir)
    expect(fetchMock).not.toHaveBeenCalled()

    expect(result.engine).toBe('curl')
    expect(sha256(readFileSync(result.filePath))).toBe(BIGISH_SHA)
    expect(curlControl.calls).toHaveLength(2)
    const firstArgs = curlControl.calls[0].args
    const secondArgs = curlControl.calls[1].args
    const xIdx = firstArgs.indexOf('-x')
    expect(xIdx).toBeGreaterThan(-1)
    expect(firstArgs[xIdx + 1]).toBe('http://proxy-lan:8080')
    expect(secondArgs.includes('-x')).toBe(false)
    // D8：curl 侧失败以 engine:'curl' 落盘诊断（source=download）
    expect(appendUpdateErrorMock).toHaveBeenCalledWith(
      expect.objectContaining({ source: 'download', stage: 'downloading', engine: 'curl', errorCode: 'UPDATE_NETWORK_FAILED' }),
    )
  })

  it('undici 瞬时失败 → curl 亦 exit 7 → 直连重试 exit 28 → 双引擎均失败对外报 undici 分类（D8）', async () => {
    curlControl.scripts.push(
      { exitCode: 7, stderr: 'curl: (7) Failed to connect' },
      { exitCode: 28, stderr: 'curl: (28) Operation too slow. Less than 1 bytes/sec transferred the last 30 seconds' },
    )
    vi.stubGlobal('fetch', vi.fn(async () => { throw fetchFailedWith('ECONNRESET') }))
    const proxyConfig = { mode: 'manual' as const, httpsProxy: 'http://proxy-lan:8080' }

    // D8：有降级上下文（undiciError）→ 对外错误按 undici 侧 errno 分类，非 curl 侧 timeout
    await expect(downloadAsset(makeBigishAsset(), undefined, proxyConfig, updateDir)).rejects.toMatchObject({
      name: 'UpdateError',
      errorCode: 'UPDATE_NETWORK_FAILED',
      message: 'network connection failed: ECONNRESET',
    })
    expect(curlControl.calls).toHaveLength(2)
  })

  it('curl exit 7 → 直连重试也进程级失败 → undici 直连兜底成功', async () => {
    markEnginePreferenceFromUndiciFailure(fetchFailedWith('ECONNREFUSED'))
    curlControl.scripts.push(
      { exitCode: 7, stderr: 'curl: (7) Failed to connect' },
      { spawnError: new Error('spawn /usr/bin/curl ENOENT') },
    )
    const fetchMock = vi.fn(async () => jsonResponse(BIGISH, 200))
    vi.stubGlobal('fetch', fetchMock)
    const proxyConfig = { mode: 'manual' as const, httpsProxy: 'http://proxy-lan:8080' }

    const result = await downloadAsset(makeBigishAsset(), undefined, proxyConfig, updateDir)
    // 实际行为：flag 入口口径 engine 恒报 'curl'（口径差登记见 A2 用例）
    expect(result.engine).toBe('curl')
    expect(sha256(readFileSync(result.filePath))).toBe(BIGISH_SHA)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('curl 非连接失败（exit 28 停滞）且无降级上下文 → 原样抛出，零 undici fetch', async () => {
    markEnginePreferenceFromUndiciFailure(fetchFailedWith('ECONNREFUSED'))
    curlControl.scripts.push({
      exitCode: 28,
      stderr: 'curl: (28) Operation too slow. Less than 1 bytes/sec transferred the last 30 seconds',
    })
    const fetchMock = vi.fn(async () => jsonResponse(BIGISH, 200))
    vi.stubGlobal('fetch', fetchMock)

    await expect(downloadAsset(makeBigishAsset(), undefined, undefined, updateDir)).rejects.toMatchObject({
      errorCode: 'UPDATE_NETWORK_TIMEOUT',
    })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(curlControl.calls).toHaveLength(1)
  })

  it('undici 单段网络错误（ECONNRESET）→ 瞬时档降级 curl 接管成功，落盘 engine-fallback(undici)', async () => {
    curlControl.writer = () => BIGISH
    pushCurlSuccess()
    const fetchMock = vi.fn(async () => { throw fetchFailedWith('ECONNRESET') })
    vi.stubGlobal('fetch', fetchMock)

    const result = await downloadAsset(makeBigishAsset(), undefined, undefined, updateDir)

    // 实际行为：单段路径的 curl 接管不回写 handledByCurl，成功引擎观测仍报 'undici'
    //（多段路径的接管才置 true，见多段组用例；口径差登记见交付报告）
    expect(result.engine).toBe('undici')
    expect(sha256(readFileSync(result.filePath))).toBe(BIGISH_SHA)
    // 瞬时档只本次降级：flag 不置位
    expect(getEnginePreference()).toBe('undici')
    expect(appendUpdateErrorMock).toHaveBeenCalledWith(
      expect.objectContaining({ source: 'engine-fallback', engine: 'undici', errorCode: 'UPDATE_NETWORK_FAILED' }),
    )
  })

  it('ProxyAgent 构造失败（非法代理 URL）→ 降级直连继续下载，不把代理问题升级为失败', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(BIGISH, 200))
    vi.stubGlobal('fetch', fetchMock)
    const proxyConfig = { mode: 'manual' as const, httpsProxy: 'http://[' }

    const result = await downloadAsset(makeBigishAsset(), undefined, proxyConfig, updateDir)
    expect(result.engine).toBe('undici')
    expect(sha256(readFileSync(result.filePath))).toBe(BIGISH_SHA)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('合法代理配置 → ProxyAgent 在场且下载结束后 close（连接池清理分支）', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(BIGISH, 200))
    vi.stubGlobal('fetch', fetchMock)
    const proxyConfig = { mode: 'manual' as const, httpsProxy: 'http://127.0.0.1:9' }

    const result = await downloadAsset(makeBigishAsset(), undefined, proxyConfig, updateDir)
    expect(result.engine).toBe('undici')
    expect(sha256(readFileSync(result.filePath))).toBe(BIGISH_SHA)
  })
})

// ── B. 多段下载（probe 判定 + 4 段并发 + RM3 Range 违约降级）────────────────

describe('downloadAsset 多段下载（probe + RM3）', () => {
  let updateDir: string

  beforeEach(() => {
    updateDir = mkdtempSync(join(tmpdir(), 'rtu-dl-multipart-'))
    resetEnginePreferenceForTest()
    curlControl.scripts = []
    curlControl.calls = []
    curlControl.children = []
    curlControl.writer = null
    appendUpdateErrorMock.mockClear()
  })

  afterEach(() => {
    resetEnginePreferenceForTest()
    __setCurlRunnerForTest(undefined)
    vi.unstubAllGlobals()
    rmSync(updateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  const makeBigAsset = () => makeAsset({ name: 'big.dmg', sha256: BIG_SHA, size: BIG.length })
  const PROXY_OK = { mode: 'manual' as const, httpsProxy: 'http://127.0.0.1:9' }

  /** fetch stub：probe（Range bytes=0-0）回 206+content-range；带 Range 的段请求回切片 206；无 Range（单段）回全量 200。 */
  function stubRangeAwareFetch(overrides: { rangeStatus?: number; rangeBody?: Buffer; onRange?: (range: string) => void } = {}): ReturnType<typeof vi.fn> {
    return vi.fn(async (_url: unknown, init?: { headers?: Record<string, string> }) => {
      const range = init?.headers?.Range
      if (range === 'bytes=0-0') {
        // probe 请求（probeMultiPartSupport 经 upgradeFetch 的 1 字节探测）
        return new Response('x', { status: 206, headers: { 'content-range': `bytes 0-0/${BIG.length}` } })
      }
      if (range) {
        overrides.onRange?.(range)
        if (overrides.rangeStatus !== undefined && overrides.rangeStatus !== 206) {
          return jsonResponse(overrides.rangeBody ?? BIG, overrides.rangeStatus)
        }
        const m = /bytes=(\d+)-(\d+)/.exec(range)
        const start = Number(m?.[1] ?? 0)
        const end = Number(m?.[2] ?? 0)
        const body = overrides.rangeBody ?? BIG.subarray(start, end + 1)
        return jsonResponse(body, 206)
      }
      return jsonResponse(overrides.rangeBody ?? BIG, 200)
    })
  }

  it('probe 206 supported → 4 段并发下载合并，multiPart=true（带代理：每段 dispatcher close）', async () => {
    const seenRanges: string[] = []
    vi.stubGlobal('fetch', stubRangeAwareFetch({ onRange: (r) => { if (r !== 'bytes=0-0') seenRanges.push(r) } }))

    const result = await downloadAsset(makeBigAsset(), undefined, PROXY_OK, updateDir)

    expect(result.multiPart).toBe(true)
    expect(result.engine).toBe('undici')
    expect(sha256(readFileSync(result.filePath))).toBe(BIG_SHA)
    expect(seenRanges).toHaveLength(4)
    for (const r of seenRanges) expect(r).toMatch(/^bytes=\d+-\d+$/)
    // 多段路径不写 resume-state；成功后无残留
    expect(existsSync(join(updateDir, 'resume-state.json'))).toBe(false)
  })

  it('probe 非 206（200 全量退化）→ 放弃多段落单段，multiPart=false', async () => {
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: { headers?: Record<string, string> }) => {
      if (init?.headers?.Range === 'bytes=0-0') {
        return new Response('x', { status: 200, headers: { 'content-range': `bytes 0-0/${BIG.length}` } })
      }
      return jsonResponse(BIG, 200)
    }))

    const result = await downloadAsset(makeBigAsset(), undefined, undefined, updateDir)
    expect(result.multiPart).toBe(false)
    expect(result.engine).toBe('undici')
    expect(sha256(readFileSync(result.filePath))).toBe(BIG_SHA)
  })

  it('probe 206 但 content-range 不可解析（total 为 *）→ 一律不支持，单段回退', async () => {
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: { headers?: Record<string, string> }) => {
      if (init?.headers?.Range === 'bytes=0-0') {
        return new Response('x', { status: 206, headers: { 'content-range': 'bytes 0-0/*' } })
      }
      return jsonResponse(BIG, 200)
    }))

    const result = await downloadAsset(makeBigAsset(), undefined, undefined, updateDir)
    expect(result.multiPart).toBe(false)
    expect(sha256(readFileSync(result.filePath))).toBe(BIG_SHA)
  })

  it('probe 抛非降级错误 → 非致命，落单段路径', async () => {
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: { headers?: Record<string, string> }) => {
      if (init?.headers?.Range === 'bytes=0-0') throw new Error('probe boom (no code)')
      return jsonResponse(BIG, 200)
    }))

    const result = await downloadAsset(makeBigAsset(), undefined, undefined, updateDir)
    expect(result.multiPart).toBe(false)
    expect(result.engine).toBe('undici')
    expect(sha256(readFileSync(result.filePath))).toBe(BIG_SHA)
  })

  it('probe 引擎为 curl（undici 连接失败降级 curl 引擎探得 206）→ D7 放弃多段整文件 curl', async () => {
    // undici fetch 对 probe 抛连接建立失败 → 真 upgradeFetch 降级 curl 引擎（走 spawn mock：
    // -D header 文件回 206 + content-range，probe 判 supported 且 usedEngine='curl'）
    curlControl.writer = () => BIG
    curlControl.scripts.push({
      exitCode: 0,
      stdout: '206',
      headerFileContent: `HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 0-0/${BIG.length}\r\n`,
    })
    const probeCalls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: { headers?: Record<string, string> }) => {
      probeCalls.push(init?.headers?.Range ?? '')
      throw fetchFailedWith('EHOSTUNREACH')
    }))
    // curl 引擎整文件下载脚本（D7 probe 引擎为 curl → 放弃多段整文件 curl）
    pushCurlSuccess()

    const result = await downloadAsset(makeBigAsset(), undefined, undefined, updateDir)

    expect(result.engine).toBe('curl')
    expect(result.multiPart).toBe(false)
    expect(sha256(readFileSync(result.filePath))).toBe(BIG_SHA)
    expect(curlControl.calls).toHaveLength(2)
    // probe 请求带 Range: bytes=0-0
    expect(probeCalls[0]).toBe('bytes=0-0')
  })

  it('段请求遇 200（服务器无视 Range）→ RM3 整批放弃多段，降级单段完整下载', async () => {
    vi.stubGlobal('fetch', stubRangeAwareFetch({ rangeStatus: 200 }))

    const result = await downloadAsset(makeBigAsset(), undefined, undefined, updateDir)
    expect(result.multiPart).toBe(false)
    expect(result.engine).toBe('undici')
    // 降级后的单段重新下载全量，产物完整（绝不合并错位段）
    expect(sha256(readFileSync(result.filePath))).toBe(BIG_SHA)
    // 段临时文件清理
    expect(readdirSync(updateDir).filter((n) => n.includes('.part-'))).toEqual([])
  })

  it('段 206 但 body 截短（段长不符）→ RM3 降级单段', async () => {
    // 第一段回截短 body（小于请求段长），其余段正常 206
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: { headers?: Record<string, string> }) => {
      const range = init?.headers?.Range
      const m = range ? /bytes=(\d+)-(\d+)/.exec(range) : null
      if (m && Number(m[1]) === 0) {
        const end = Number(m[2])
        return jsonResponse(BIG.subarray(0, Math.max(1, (end + 1) - 1024)), 206)
      }
      if (m) {
        const start = Number(m[1])
        const end = Number(m[2])
        return jsonResponse(BIG.subarray(start, end + 1), 206)
      }
      return jsonResponse(BIG, 200)
    }))

    const result = await downloadAsset(makeBigAsset(), undefined, undefined, updateDir)
    expect(result.multiPart).toBe(false)
    expect(sha256(readFileSync(result.filePath))).toBe(BIG_SHA)
  })

  it('段 HTTP 404（UpdateError 直通）→ 不降级原样上抛，不二次包装', async () => {
    vi.stubGlobal('fetch', stubRangeAwareFetch({ rangeStatus: 404 }))

    await expect(downloadAsset(makeBigAsset(), undefined, undefined, updateDir)).rejects.toThrow(
      /part 0 download failed: HTTP 404/,
    )
  })

  it('段网络错误（ECONNRESET）→ 编排层瞬时档降级 curl 接管成功（multiPart=false）', async () => {
    curlControl.writer = () => BIG
    pushCurlSuccess()
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: { headers?: Record<string, string> }) => {
      if (init?.headers?.Range === 'bytes=0-0') return new Response('x', { status: 206, headers: { 'content-range': `bytes 0-0/${BIG.length}` } })
      if (init?.headers?.Range) throw fetchFailedWith('ECONNRESET')
      return jsonResponse(BIG, 200)
    }))

    const result = await downloadAsset(makeBigAsset(), undefined, undefined, updateDir)
    expect(result.engine).toBe('curl')
    expect(result.multiPart).toBe(false)
    expect(sha256(readFileSync(result.filePath))).toBe(BIG_SHA)
    expect(getEnginePreference()).toBe('undici')
    expect(appendUpdateErrorMock).toHaveBeenCalledWith(
      expect.objectContaining({ source: 'engine-fallback', engine: 'undici' }),
    )
  })

  it('段磁盘错误（ENOSPC）→ non-fallback 不降级，UPDATE_DISK_SPACE 上抛', async () => {
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: { headers?: Record<string, string> }) => {
      if (init?.headers?.Range === 'bytes=0-0') return new Response('x', { status: 206, headers: { 'content-range': `bytes 0-0/${BIG.length}` } })
      if (init?.headers?.Range) throw fetchFailedWith('ENOSPC')
      return jsonResponse(BIG, 200)
    }))

    await expect(downloadAsset(makeBigAsset(), undefined, undefined, updateDir)).rejects.toMatchObject({
      name: 'UpdateError',
      errorCode: 'UPDATE_DISK_SPACE',
    })
    expect(curlControl.calls).toHaveLength(0)
  })
})

// ── C. 续传与校验边界（m5 stale 作废 / mismatch 分支 / 完整性降级 / rename 失败）─

describe('downloadAsset 续传与校验边界', () => {
  let updateDir: string

  beforeEach(() => {
    updateDir = mkdtempSync(join(tmpdir(), 'rtu-dl-resume-'))
    resetEnginePreferenceForTest()
    curlControl.scripts = []
    curlControl.calls = []
    curlControl.children = []
    curlControl.writer = null
    appendUpdateErrorMock.mockClear()
  })

  afterEach(() => {
    resetEnginePreferenceForTest()
    __setCurlRunnerForTest(undefined)
    vi.unstubAllGlobals()
    rmSync(updateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  const tempPath = () => join(updateDir, `${makeAsset().name}.downloading`)
  const finalPath = () => join(updateDir, makeAsset().name)
  const stateFile = () => join(updateDir, 'resume-state.json')

  function writeResumeState(downloadedBytes: number, totalBytes: number): void {
    writeFileSync(stateFile(), JSON.stringify({
      downloadedBytes,
      totalBytes,
      tempPath: tempPath(),
      finalPath: finalPath(),
    }))
  }

  it('m5：续传 206 但 totalBytes 与 state 不符（release 已变更）→ 作废重下，终态完整', async () => {
    const SPLIT = 1000
    writeFileSync(tempPath(), FULL_BYTES.subarray(0, SPLIT))
    writeResumeState(SPLIT, 999_999_999)
    const seenRanges: Array<string | undefined> = []
    const fetchMock = vi.fn(async (_url: unknown, init?: { headers?: Record<string, string> }) => {
      seenRanges.push(init?.headers?.Range)
      if (init?.headers?.Range) return jsonResponse(FULL_BYTES.subarray(SPLIT), 206)
      return jsonResponse(FULL_BYTES, 200)
    })
    vi.stubGlobal('fetch', fetchMock)

    // [产品问题登记] m5 stale 检出的作废重下路径实际以失败收终：restartDownloadForStaleTemp
    // 的递归 downloadAsset 已完整走完 verify+rename（finalPath 产物正确），但外层框架继续
    // 对已被 rename 消费的 tempPath 再做 verify → hashFileSha256 ENOENT → 整次下载判失败。
    // 恢复动作（残文件作废重下）本身完成，用户需重试一次才能拿到成功回执。此处断言实际行为。
    await expect(downloadAsset(makeAsset(), undefined, undefined, updateDir)).rejects.toThrow()

    // 作废重下确实发生（两次 fetch：首次带 Range，重下不带）且产物已正确落位
    expect(seenRanges).toEqual([`bytes=${SPLIT}-`, undefined])
    expect(sha256(readFileSync(finalPath()))).toBe(FULL_SHA)
    expect(existsSync(stateFile())).toBe(false)
    expect(existsSync(tempPath())).toBe(false)
  })

  it('temp 显著大于 state（残文件被外部追加）→ 清 state 重下成功', async () => {
    writeFileSync(tempPath(), Buffer.alloc(50_000, 7))
    writeResumeState(1_000, 30_000)
    const seenRanges: Array<string | undefined> = []
    const fetchMock = vi.fn(async (_url: unknown, init?: { headers?: Record<string, string> }) => {
      seenRanges.push(init?.headers?.Range)
      return jsonResponse(FULL_BYTES, 200)
    })
    vi.stubGlobal('fetch', fetchMock)

    const result = await downloadAsset(makeAsset(), undefined, undefined, updateDir)
    expect(sha256(readFileSync(result.filePath))).toBe(FULL_SHA)
    expect(existsSync(stateFile())).toBe(false)
    expect(seenRanges.every((r) => r === undefined)).toBe(true)
  })

  it('resume-state 在场但 temp 缺失 → 清 state 全量重下', async () => {
    writeResumeState(1_000, FULL_BYTES.length)
    const fetchMock = vi.fn(async () => jsonResponse(FULL_BYTES, 200))
    vi.stubGlobal('fetch', fetchMock)

    const result = await downloadAsset(makeAsset(), undefined, undefined, updateDir)
    expect(sha256(readFileSync(result.filePath))).toBe(FULL_SHA)
    expect(existsSync(stateFile())).toBe(false)
  })

  it('resume-state.json 损坏（非 JSON）→ 视为全新下载', async () => {
    writeFileSync(stateFile(), '{ broken json')
    const fetchMock = vi.fn(async (_url: unknown, init?: { headers?: Record<string, string> }) => {
      expect(init?.headers?.Range).toBeUndefined()
      return jsonResponse(FULL_BYTES, 200)
    })
    vi.stubGlobal('fetch', fetchMock)

    const result = await downloadAsset(makeAsset(), undefined, undefined, updateDir)
    expect(sha256(readFileSync(result.filePath))).toBe(FULL_SHA)
    expect(existsSync(stateFile())).toBe(false)
  })

  it('1.5MiB 分块下载跨过保存阈值 → resume-state 中途落盘、成功后清理；进度 [50,100]', async () => {
    let call = 0
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (call >= 2) {
          controller.close()
          return
        }
        controller.enqueue(new Uint8Array(BIGISH.subarray(call * 768 * 1024, (call + 1) * 768 * 1024)))
        call += 1
      },
    })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(stream, {
      status: 200,
      headers: { 'content-length': String(BIGISH.length) },
    })))
    const percents: number[] = []

    const result = await downloadAsset(makeAsset({ name: 'bigish.dmg', sha256: BIGISH_SHA, size: BIGISH.length }), (p) => percents.push(p), undefined, updateDir)

    expect(sha256(readFileSync(result.filePath))).toBe(BIGISH_SHA)
    expect(percents).toEqual([50, 100])
    expect(existsSync(stateFile())).toBe(false)
  })

  it('无 sha256 降级 size 校验：size 不匹配 → UpdateIntegrityError + temp 删除', async () => {
    const asset: ReleaseAsset = { name: makeAsset().name, downloadUrl: makeAsset().downloadUrl, size: FULL_BYTES.length + 1 }
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(FULL_BYTES, 200)))

    await expect(downloadAsset(asset, undefined, undefined, updateDir)).rejects.toMatchObject({
      name: 'UpdateIntegrityError',
      errorCode: 'UPDATE_INTEGRITY_FAILED',
    })
    expect(existsSync(tempPath())).toBe(false)
    expect(existsSync(finalPath())).toBe(false)
  })

  it('sha256 与有效 size 全缺 → 拒绝（无完整性依据），temp 删除', async () => {
    const asset: ReleaseAsset = { name: makeAsset().name, downloadUrl: makeAsset().downloadUrl }
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(FULL_BYTES, 200)))

    await expect(downloadAsset(asset, undefined, undefined, updateDir)).rejects.toBeInstanceOf(UpdateIntegrityError)
    expect(existsSync(tempPath())).toBe(false)
  })

  it('fetch 非 2xx（403）→ UPDATE_NETWORK_FAILED（HTTP 403），不降级 curl', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 403 })))

    await expect(downloadAsset(makeAsset(), undefined, undefined, updateDir)).rejects.toMatchObject({
      errorCode: 'UPDATE_NETWORK_FAILED',
      message: expect.stringContaining('HTTP 403'),
    })
    expect(curlControl.calls).toHaveLength(0)
  })

  it('fetch 2xx 但空 body → empty response body 错误', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 200, headers: { 'content-length': '0' } })))

    await expect(downloadAsset(makeAsset(), undefined, undefined, updateDir)).rejects.toThrow(/empty response body/)
    expect(curlControl.calls).toHaveLength(0)
  })

  it('流中途 AbortError（传输层超时形态）→ UPDATE_NETWORK_TIMEOUT + temp/state 保留供续传', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(FULL_BYTES.subarray(0, 1000)))
        controller.error(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }))
      },
    })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(stream, {
      status: 200,
      headers: { 'content-length': String(FULL_BYTES.length) },
    })))

    await expect(downloadAsset(makeAsset(), undefined, undefined, updateDir)).rejects.toMatchObject({
      errorCode: 'UPDATE_NETWORK_TIMEOUT',
    })
    expect(existsSync(tempPath())).toBe(true)
    expect(JSON.parse(readFileSync(stateFile(), 'utf-8')).totalBytes).toBe(FULL_BYTES.length)
  })

  it('流中途 ENOSPC（磁盘满）→ 删 temp 清 state，UPDATE_DISK_SPACE 上抛不降级', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(FULL_BYTES.subarray(0, 1000)))
        controller.error(Object.assign(new Error('write ENOSPC: no space left on device'), { code: 'ENOSPC' }))
      },
    })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(stream, {
      status: 200,
      headers: { 'content-length': String(FULL_BYTES.length) },
    })))
    writeResumeState(0, FULL_BYTES.length)

    await expect(downloadAsset(makeAsset(), undefined, undefined, updateDir)).rejects.toMatchObject({
      errorCode: 'UPDATE_DISK_SPACE',
    })
    expect(existsSync(tempPath())).toBe(false)
    expect(existsSync(stateFile())).toBe(false)
    expect(curlControl.calls).toHaveLength(0)
  })

  it('rename 失败（finalPath 被目录占用）→ UPDATE_FILE_RENAME_FAILED，temp 保留诊断现场', async () => {
    mkdirSync(finalPath())
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(FULL_BYTES, 200)))

    await expect(downloadAsset(makeAsset(), undefined, undefined, updateDir)).rejects.toMatchObject({
      errorCode: 'UPDATE_FILE_RENAME_FAILED',
    })
  })
})

// ── D. downloadViaCurl 直测（exit code 映射 / exit 33 重试 / 清杀 / 进度轮询）──

describe('downloadViaCurl（curl-download）', () => {
  let updateDir: string

  beforeEach(() => {
    updateDir = mkdtempSync(join(tmpdir(), 'rtu-dl-curl-'))
    curlControl.scripts = []
    curlControl.calls = []
    curlControl.children = []
    curlControl.writer = null
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
    rmSync(updateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  const dlTemp = () => join(updateDir, 'curl-direct.dmg.downloading')
  const dlAsset = () => makeAsset({ name: 'curl-direct.dmg' })

  it('成功：close 0 → {tempPath}；参数含 -f/-L/-C -/-o/-w 且 URL 收尾、命令指向当前平台 curl 可执行', async () => {
    curlControl.scripts.push({ exitCode: 0, stdout: '200' })

    const result = await downloadViaCurl(dlAsset(), { tempPath: dlTemp() })

    expect(result).toEqual({ tempPath: dlTemp() })
    expect(curlControl.calls).toHaveLength(1)
    const { command, args } = curlControl.calls[0]
    expect(command).toBe(expectedCurlExecutable())
    expect(args[0]).toBe('-f')
    expect(args).toContain('-L')
    const cIdx = args.indexOf('-C')
    expect(args[cIdx + 1]).toBe('-')
    expect(args.indexOf('-o')).toBeGreaterThan(-1)
    expect(args[args.indexOf('-o') + 1]).toBe(dlTemp())
    expect(args).toContain('-w')
    expect(args.at(-1)).toBe(dlAsset().downloadUrl)
    expect(args.includes('-x')).toBe(false)
  })

  it('代理 URL → args 追加 -x <proxyUrl>', async () => {
    curlControl.scripts.push({ exitCode: 0, stdout: '200' })

    await downloadViaCurl(dlAsset(), { tempPath: dlTemp(), proxyUrl: 'http://user:pass@proxy:8080' })

    const args = curlControl.calls[0].args
    const xIdx = args.indexOf('-x')
    expect(xIdx).toBeGreaterThan(-1)
    expect(args[xIdx + 1]).toBe('http://user:pass@proxy:8080')
    expect(args.at(-1)).toBe(dlAsset().downloadUrl)
  })

  it('exit 7 → CurlConnectionError（curlExitCode=7，UPDATE_NETWORK_FAILED 族）', async () => {
    curlControl.scripts.push({ exitCode: 7, stderr: 'curl: (7) Failed to connect to 1.2.3.4' })
    const err = await downloadViaCurl(dlAsset(), { tempPath: dlTemp() }).then(
      () => { throw new Error('should reject') },
      (e: unknown) => e,
    )
    expect(err).toBeInstanceOf(CurlConnectionError)
    expect(err).toMatchObject({
      name: 'CurlConnectionError',
      curlExitCode: 7,
      errorCode: 'UPDATE_NETWORK_FAILED',
      rawCause: 'curl: (7) Failed to connect to 1.2.3.4',
    })
  })

  it('exit 28 stderr 命中 connect-timeout 信号词 → 连接超时文案', async () => {
    curlControl.scripts.push({ exitCode: 28, stderr: 'curl: (28) Connection timed out after 10001 milliseconds' })

    await expect(downloadViaCurl(dlAsset(), { tempPath: dlTemp() })).rejects.toMatchObject({
      errorCode: 'UPDATE_NETWORK_TIMEOUT',
      message: expect.stringContaining('connection timeout'),
    })
  })

  it('exit 28 stderr 停滞形态 → stalled 文案；stderr 未命中信号词时 warn 留原文', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      // 停滞形态 stderr（非 connect-timeout 信号词）→ 按停滞归类并 warn 留原文（S3）
      curlControl.scripts.push({ exitCode: 28, stderr: 'curl: (28) Operation too slow. Less than 1 bytes/sec transferred the last 30 seconds' })
      await expect(downloadViaCurl(dlAsset(), { tempPath: dlTemp() })).rejects.toMatchObject({
        errorCode: 'UPDATE_NETWORK_TIMEOUT',
        message: expect.stringContaining('stalled'),
      })
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Operation too slow'))

      // 信号词未命中的其他非空 stderr → 同样按停滞归类并 warn 原文（防归类静默退化）
      curlControl.scripts.push({ exitCode: 28, stderr: 'curl: (28) localized unexpected wording' })
      await expect(downloadViaCurl(dlAsset(), { tempPath: dlTemp() })).rejects.toMatchObject({
        message: expect.stringContaining('stalled'),
      })
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('localized unexpected wording'))
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('exit 28 stderr 为空 → 按停滞归类且不 warn', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      curlControl.scripts.push({ exitCode: 28, stderr: '' })
      await expect(downloadViaCurl(dlAsset(), { tempPath: dlTemp() })).rejects.toMatchObject({
        message: expect.stringContaining('stalled'),
      })
      expect(warnSpy).not.toHaveBeenCalled()
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('exit 22（-f 语义）→ HTTP error 文案携带 -w 输出的 http_code', async () => {
    curlControl.scripts.push({ exitCode: 22, stdout: '403', stderr: 'curl: (22) The requested URL returned error: 403' })

    await expect(downloadViaCurl(dlAsset(), { tempPath: dlTemp() })).rejects.toMatchObject({
      errorCode: 'UPDATE_NETWORK_FAILED',
      message: expect.stringContaining('http_code 403'),
    })
  })

  it('exit 35 / 56 → curl transfer error（UPDATE_NETWORK_FAILED）', async () => {
    curlControl.scripts.push({ exitCode: 35, stderr: 'curl: (35) SSL connect error' })
    await expect(downloadViaCurl(dlAsset(), { tempPath: dlTemp() })).rejects.toMatchObject({
      message: expect.stringContaining('transfer error (exit 35)'),
    })

    curlControl.scripts.push({ exitCode: 56, stderr: 'curl: (56) Recv failure' })
    await expect(downloadViaCurl(dlAsset(), { tempPath: dlTemp() })).rejects.toMatchObject({
      message: expect.stringContaining('transfer error (exit 56)'),
    })
  })

  it('未知退出码 → 默认文案；close 无退出码（被信号杀死）按 -1 归类', async () => {
    curlControl.scripts.push({ exitCode: 5, stderr: 'curl: (5) Could not resolve proxy' })
    await expect(downloadViaCurl(dlAsset(), { tempPath: dlTemp() })).rejects.toMatchObject({
      message: 'curl failed with exit code 5',
    })

    curlControl.scripts.push({ exitCode: null, stderr: '' })
    await expect(downloadViaCurl(dlAsset(), { tempPath: dlTemp() })).rejects.toMatchObject({
      message: 'curl failed with exit code -1',
    })
  })

  it('spawn error（ENOENT）原生 Error 原样上抛（保留 D10 引擎回退判定依据）', async () => {
    curlControl.scripts.push({ spawnError: Object.assign(new Error('spawn /usr/bin/curl ENOENT'), { code: 'ENOENT' }) })

    const err = await downloadViaCurl(dlAsset(), { tempPath: dlTemp() }).then(
      () => { throw new Error('should reject') },
      (e: unknown) => e,
    )
    expect(err).toBeInstanceOf(Error)
    expect(err).not.toBeInstanceOf(UpdateError)
    expect((err as Error).message).toContain('ENOENT')
  })

  it('exit 33（Range 被拒）→ 删 temp 后从头重下一次成功', async () => {
    writeFileSync(dlTemp(), 'residual-bytes')
    curlControl.scripts.push({ exitCode: 33, stderr: 'curl: (33) HTTP server doesn\'t seem to support byte ranges' })
    curlControl.scripts.push({ manual: true, exitCode: 0, stdout: '200' })

    const p = downloadViaCurl(dlAsset(), { tempPath: dlTemp() })
    await flushMicrotasks()
    // 第一次失败后 temp 已删（-C - 从 0 起步），重试已 spawn
    expect(existsSync(dlTemp())).toBe(false)
    expect(curlControl.calls).toHaveLength(2)
    lastChild().emit('close', 0)
    await expect(p).resolves.toEqual({ tempPath: dlTemp() })
  })

  it('exit 33 重试遇进程级失败（spawn error）→ 原生 Error 原样上抛（供编排层引擎回退判定）', async () => {
    curlControl.scripts.push({ exitCode: 33, stderr: 'range error' })
    curlControl.scripts.push({ spawnError: Object.assign(new Error('spawn /usr/bin/curl ENOENT'), { code: 'ENOENT' }) })

    const err = await downloadViaCurl(dlAsset(), { tempPath: dlTemp() }).then(
      () => { throw new Error('should reject') },
      (e: unknown) => e,
    )
    expect(err).toBeInstanceOf(Error)
    expect(err).not.toBeInstanceOf(UpdateError)
    expect((err as Error).message).toContain('ENOENT')
    expect(curlControl.calls).toHaveLength(2)
  })

  it('exit 33 重试仍失败（exit 22）→ 按重试结果映射抛出，不无限重试', async () => {
    curlControl.scripts.push({ exitCode: 33, stderr: 'range error' })
    curlControl.scripts.push({ exitCode: 22, stdout: '500', stderr: 'curl: (22) error' })

    await expect(downloadViaCurl(dlAsset(), { tempPath: dlTemp() })).rejects.toMatchObject({
      message: expect.stringContaining('http_code 500'),
    })
    expect(curlControl.calls).toHaveLength(2)
  })

  it('killActiveCurlDownloads：在途子进程被 kill（close null → exit -1 映射 reject）；kill 抛错仅 warn 不阻断其余清杀', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      curlControl.scripts.push({ manual: true, killThrows: true })
      curlControl.scripts.push({ manual: true, exitCode: 0 })
      // 创建即挂 handler（kill 后的 rejection 在断言前发生，避免 unhandled-rejection 窗口）
      const throwResult = downloadViaCurl(dlAsset(), { tempPath: join(updateDir, 'a.downloading') }).then(
        (v) => ({ settled: 'fulfilled' as const, v, e: undefined as unknown }),
        (e: unknown) => ({ settled: 'rejected' as const, v: undefined, e }),
      )
      const killedResult = downloadViaCurl(dlAsset(), { tempPath: join(updateDir, 'b.downloading') }).then(
        (v) => ({ settled: 'fulfilled' as const, v, e: undefined as unknown }),
        (e: unknown) => ({ settled: 'rejected' as const, v: undefined, e }),
      )
      await flushMicrotasks()

      killActiveCurlDownloads()
      await flushMicrotasks()
      // kill 抛错的子进程：warn 容错，下载仍挂起 → 手动收尾（children[0] = pThrow 的子进程）
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('kill active curl child failed'), expect.any(Error))
      ;(curlControl.children[0] as FakeChild).emit('close', 0)
      const throwOutcome = await throwResult
      expect(throwOutcome.settled).toBe('fulfilled')
      expect(throwOutcome.v).toEqual({ tempPath: join(updateDir, 'a.downloading') })
      // 正常 kill：close(null) → CURL_EXIT_UNKNOWN → 默认映射
      const killedOutcome = await killedResult
      expect(killedOutcome.settled).toBe('rejected')
      expect(killedOutcome.e).toMatchObject({ message: 'curl failed with exit code -1' })
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('进度轮询：500ms interval 推 statSync(temp) 字节数；temp 未创建的轮次跳过', async () => {
    vi.useFakeTimers()
    try {
      curlControl.scripts.push({ manual: true, exitCode: 0 })
      const progress = vi.fn()
      const p = downloadViaCurl(dlAsset(), { tempPath: dlTemp(), onProgress: progress })
      // spawn 与 listener 挂载在 downloadViaCurl 首个 await 前同步完成；fake timers 下
      // 不用 setImmediate flush（会被 fake 拦截挂起），advanceTimersByTimeAsync 自带微任务冲刷

      await vi.advanceTimersByTimeAsync(500)
      expect(progress).not.toHaveBeenCalled()

      writeFileSync(dlTemp(), Buffer.alloc(2048, 1))
      await vi.advanceTimersByTimeAsync(500)
      expect(progress).toHaveBeenCalledWith(2048)

      writeFileSync(dlTemp(), Buffer.alloc(4096, 1))
      await vi.advanceTimersByTimeAsync(500)
      expect(progress).toHaveBeenCalledWith(4096)

      lastChild().emit('close', 0)
      await p
    } finally {
      vi.useRealTimers()
    }
  })
})

// ── E. proxy-config 存储读写 SSOT（真实 IO：getDataDir 指向测试白名单 tmp 数据目录）─

describe('proxy-config 存储读写 SSOT', () => {
  const configPath = () => getProxyConfigPath()

  beforeEach(() => {
    rmSync(configPath(), { force: true })
    setProxyHint(null)
  })

  afterEach(() => {
    setProxyHint(null)
    vi.unstubAllEnvs()
    rmSync(configPath(), { force: true })
  })

  it('getProxyConfigPath = <dataDir>/proxy-config.json（延迟计算）', () => {
    expect(configPath()).toBe(join(getDataDir(), 'proxy-config.json'))
  })

  it('stripCredential：有凭证剥离 / 仅用户名 / 无凭证原样 / 非法 URL 防御', () => {
    expect(stripCredential('http://user:pass@proxy:8080')).toEqual({
      safeUrl: 'http://proxy:8080/',
      credential: 'user:pass',
    })
    expect(stripCredential('http://onlyuser@proxy:8080')).toEqual({
      safeUrl: 'http://proxy:8080/',
      credential: 'onlyuser',
    })
    expect(stripCredential('http://proxy:8080/path')).toEqual({
      safeUrl: 'http://proxy:8080/path',
      credential: undefined,
    })
    expect(stripCredential('::not a url::')).toEqual({
      safeUrl: '::not a url::',
      credential: undefined,
    })
  })

  it('withCredential：解密回填 / enc 缺失原样 / 解密失败回退 safeUrl / 无密码凭证只填 username', () => {
    expect(withCredential('http://proxy:8080', undefined)).toBe('http://proxy:8080')
    const enc = Buffer.from('user:pass', 'utf-8').toString('base64')
    expect(withCredential('http://proxy:8080', enc)).toBe('http://user:pass@proxy:8080/')
    const userOnly = Buffer.from('onlyuser', 'utf-8').toString('base64')
    expect(withCredential('http://proxy:8080', userOnly)).toBe('http://onlyuser@proxy:8080/')
    // 控制字符密文 → 解密不可用 → warn + 无凭证直连形态
    const garbage = Buffer.from([0x01, 0x02]).toString('base64')
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(withCredential('http://proxy:8080', garbage)).toBe('http://proxy:8080')
      expect(warnSpy).toHaveBeenCalled()
      // 解密成功但 safeUrl 非 URL（URL 构造失败）→ 原样返回
      expect(withCredential('::not a url::', enc)).toBe('::not a url::')
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('encrypt/decrypt 往返（无 safeStorage 环境走明文 base64）；不可解码密文解密抛错', () => {
    const enc = encryptCredential('user:pass')
    expect(enc).toBe(Buffer.from('user:pass', 'utf-8').toString('base64'))
    expect(decryptCredential(enc)).toBe('user:pass')

    expect(() => decryptCredential(Buffer.from([0x01, 0x02]).toString('base64'))).toThrow(/credential decrypt unavailable/)
  })

  it('writeProxyConfig → readProxyConfig 往返：凭证剥离加密落盘、0600 权限、URL 无明文密码', () => {
    const config = { mode: 'manual' as const, httpsProxy: 'http://user:pass@proxy:8080', httpProxy: 'http://proxy-http:8081' }
    writeProxyConfig(config)

    const stat = statSync(configPath())
    expect(stat.mode & 0o777).toBe(0o600)
    const stored = JSON.parse(readFileSync(configPath(), 'utf-8')) as { httpsProxy?: string; credentials?: Record<string, string> }
    expect(stored.httpsProxy).toBe('http://proxy:8080/')
    expect(stored.httpsProxy).not.toContain('user:pass')
    expect(stored.credentials?.https).toBeDefined()

    const readBack = readProxyConfig()
    expect(readBack.mode).toBe('manual')
    expect(readBack.httpsProxy).toBe('http://user:pass@proxy:8080/')
    // 无凭证字段不经 withCredential（passthrough 原样，无 URL 归一化）
    expect(readBack.httpProxy).toBe('http://proxy-http:8081')
  })

  it('readProxyConfig 容错：文件缺失 → system；损坏 JSON → system；无凭证旧格式直通', () => {
    expect(readProxyConfig()).toEqual({ mode: 'system' })

    writeFileSync(configPath(), '{ broken')
    expect(readProxyConfig()).toEqual({ mode: 'system' })

    writeFileSync(configPath(), JSON.stringify({ mode: 'manual', httpsProxy: 'http://proxy:8080' }))
    expect(readProxyConfig()).toEqual({ mode: 'manual', httpsProxy: 'http://proxy:8080' })
  })

  it('proxyHint 在场时优先于磁盘文件（manual / disabled 两态），置 null 恢复读盘', () => {
    writeFileSync(configPath(), JSON.stringify({ mode: 'system' }))
    setProxyHint({ proxyUrl: 'http://hint:7890' })
    expect(readProxyConfig()).toEqual({ mode: 'manual', httpsProxy: 'http://hint:7890' })

    setProxyHint({})
    expect(readProxyConfig()).toEqual({ mode: 'disabled' })

    setProxyHint(null)
    expect(readProxyConfig()).toEqual({ mode: 'system' })
  })

  it('resolveProxyUrl：disabled → undefined；manual https 优先回退 http；system 读环境变量', () => {
    expect(resolveProxyUrl({ mode: 'disabled' })).toBeUndefined()
    expect(resolveProxyUrl({ mode: 'manual', httpsProxy: 'http://https-p:1', httpProxy: 'http://http-p:2' })).toBe('http://https-p:1')
    expect(resolveProxyUrl({ mode: 'manual', httpProxy: 'http://http-p:2' })).toBe('http://http-p:2')
    expect(resolveProxyUrl({ mode: 'manual' })).toBeUndefined()

    vi.stubEnv('HTTPS_PROXY', 'http://env-https:1')
    expect(resolveProxyUrl({ mode: 'system' })).toBe('http://env-https:1')
    vi.unstubAllEnvs()

    const saved = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy'].map((k) => [k, process.env[k]] as const)
    try {
      for (const [k] of saved) delete process.env[k]
      expect(resolveProxyUrl({ mode: 'system' })).toBeUndefined()
    } finally {
      for (const [k, v] of saved) if (v !== undefined) process.env[k] = v
    }
  })
})

// ── F. atomic-write-json 原子写（真实 IO：mkdtemp 自建自清理）────────────────

describe('atomic-write-json', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'rtu-atomic-write-'))
  })

  afterEach(() => {
    chmodSync(dir, 0o755)
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  const tmpNames = () => readdirSync(dir).filter((n) => n.endsWith('.tmp'))

  it('原子写：写读回一致、缩进 2 + 尾换行、tmp 不残留', () => {
    const target = join(dir, 'cfg.json')
    atomicWriteJsonFile(target, { a: 1, nested: { b: 'x' } })

    expect(readFileSync(target, 'utf-8')).toBe('{\n  "a": 1,\n  "nested": {\n    "b": "x"\n  }\n}\n')
    expect(tmpNames()).toEqual([])
  })

  it('fsync 档：rename 前 fsyncSync 不影响成功写读', () => {
    const target = join(dir, 'fsync.json')
    atomicWriteJsonFile(target, { ok: true }, { fsync: true })
    expect(JSON.parse(readFileSync(target, 'utf-8'))).toEqual({ ok: true })
    expect(tmpNames()).toEqual([])
  })

  it('mode 档：0600 凭据档 chmod 不受 umask 约束精确归位', () => {
    const target = join(dir, 'secret.json')
    atomicWriteJsonFile(target, { token: 't' }, { mode: 0o600 })
    expect(statSync(target).mode & 0o777).toBe(0o600)
  })

  it('rename 失败（目标被目录占用）→ 原样上抛 + tmp 清理，目标目录不动', () => {
    const target = join(dir, 'occupied.json')
    mkdirSync(target)
    expect(() => atomicWriteJsonFile(target, { a: 1 })).toThrow()
    expect(tmpNames()).toEqual([])
    expect(statSync(target).isDirectory()).toBe(true)
  })

  it('写失败（父目录只读）→ 原样上抛 + 无 tmp 残留，恢复权限后可正常写入', () => {
    const roDir = join(dir, 'ro')
    mkdirSync(roDir)
    chmodSync(roDir, 0o555)
    try {
      expect(() => atomicWriteJsonFile(join(roDir, 'x.json'), { a: 1 })).toThrow()
      expect(readdirSync(roDir)).toEqual([])
    } finally {
      chmodSync(roDir, 0o755)
    }
    const target = join(roDir, 'x.json')
    atomicWriteJsonFile(target, { a: 1 })
    expect(JSON.parse(readFileSync(target, 'utf-8'))).toEqual({ a: 1 })
  })

  it('sweepStaleAtomicWriteTmp：只删「pid-seq.tmp」形态且过期mtime的常规文件；其余形态/目录/新鲜文件保留', () => {
    const stale = join(dir, 'cfg.json.123-1.tmp')
    const fresh = join(dir, 'cfg.json.123-2.tmp')
    const foreign = join(dir, 'plain.tmp')
    const dirLike = join(dir, 'cfg.json.123-3.tmp')
    const normal = join(dir, 'keep.json')
    writeFileSync(stale, 'stale')
    writeFileSync(fresh, 'fresh')
    writeFileSync(foreign, 'foreign')
    mkdirSync(dirLike)
    writeFileSync(normal, '{}')
    const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000)
    utimesSync(stale, old, old)
    utimesSync(foreign, old, old)

    expect(sweepStaleAtomicWriteTmp(dir, 7 * 24 * 60 * 60 * 1000)).toBe(1)
    expect(existsSync(stale)).toBe(false)
    expect(existsSync(fresh)).toBe(true)
    expect(existsSync(foreign)).toBe(true)
    expect(existsSync(dirLike)).toBe(true)
    expect(existsSync(normal)).toBe(true)
  })

  it('sweepStaleAtomicWriteTmp：目录不存在返回 0（首启形态）', () => {
    expect(sweepStaleAtomicWriteTmp(join(dir, 'nonexistent'), 1000)).toBe(0)
  })
})

describe('release-checker manifest × curl 引擎交互（isCurlHttpStatusError → GitHub 限流重建）', () => {
  beforeEach(() => {
    resetEnginePreferenceForTest()
    appendUpdateErrorMock.mockClear()
    __setCurlRunnerForTest(undefined)
  })

  afterEach(() => {
    __setCurlRunnerForTest(undefined)
    resetEnginePreferenceForTest()
    vi.unstubAllGlobals()
  })

  it('manifest fetch 撞 curl exit 22 + httpCode 403 → 重建限流信号记源退避，GitHub info 不阻塞返回', async () => {
    const { ReleaseChecker } = await import('../check/release-checker.js')
    __setCurlRunnerForTest((_cmd, args) => {
      if (args.includes('-o')) writeFileSync(args[args.indexOf('-o') + 1], 'ignored', 'utf-8')
      return { exitCode: 22, stdout: '403', stderr: 'curl: (22) The requested URL returned error: 403' }
    })
    const manifestUrl = 'https://github.com/zhushanwen321/tai-ji/releases/download/v0.11.0/manifest.json'
    const releaseJson = {
      tag_name: 'v0.12.0',
      prerelease: false,
      draft: false,
      body: 'fixture notes',
      published_at: '2026-12-28T00:00:00Z',
      html_url: 'https://github.com/zhushanwen321/tai-ji/releases/tag/v0.12.0',
      assets: [
        { name: 'TaiJi-0.12.0-mac-arm64.dmg', browser_download_url: 'https://github.com/zhushanwen321/tai-ji/releases/download/v0.12.0/TaiJi-0.12.0-mac-arm64.dmg', size: 1000, digest: `sha256:${'a'.repeat(64)}` },
        { name: 'manifest.json', browser_download_url: manifestUrl },
      ],
    }
    const calls: string[] = []
    vi.stubGlobal('fetch', (async (input: unknown) => {
      const url = typeof input === 'string' ? input : String((input as { url?: string }).url ?? input)
      calls.push(url)
      if (url === 'https://api.github.com/repos/zhushanwen321/tai-ji/releases/latest') {
        return new Response(JSON.stringify(releaseJson), { status: 200 })
      }
      if (url === manifestUrl) {
        throw new TypeError('fetch failed', { cause: Object.assign(new Error('connect failed'), { code: 'EHOSTUNREACH' }) })
      }
      throw new Error(`unrouted fetch: ${url}`)
    }) as unknown as typeof fetch)

    const checker = new ReleaseChecker({ resolveSourceOrder: async () => ['github'] })
    const info = await checker.checkForLatestRelease('0.10.0', { proxyUrl: 'http://fixture-proxy:8080' })
    // digest 在场 → manifest 失败（限流重建 + 退避）不阻塞 info 返回
    expect(info?.version).toBe('0.12.0')
    expect(info?.source).toBe('github')
    // 仅 github 单源退避 → 任一源可用即不报限流
    expect(checker.getRateLimitedUntil()).toBe(0)
    // force 后 github 退避短路零请求
    const after = calls.length
    await checker.checkForLatestRelease('0.10.0', { force: true, proxyUrl: 'http://fixture-proxy:8080' })
    expect(calls.length).toBe(after)
    expect(calls.filter((u) => u === 'https://api.github.com/repos/zhushanwen321/tai-ji/releases/latest')).toHaveLength(1)
  })
})
