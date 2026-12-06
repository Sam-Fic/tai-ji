import { describe, it, expect } from 'vitest'
import {
  ANCHOR_ATTEMPTS,
  ANCHOR_RETRY_DELAY_MS,
  anchorRegistries,
  extractPiDist,
  resolvePiAsset,
} from '../pi-dist/registry-anchor.mjs'

const KEY = 'darwin-arm64'
const PKG = '@zhushanwen/pi-binary-darwin-arm64'
const VERSION = '1.8.0'
const AUTHORITY = 'https://registry.npmjs.org'
const MIRROR = 'https://registry.npmmirror.com'

/** 双形态 registry 响应体（2026-12 实测口径）：npmjs 版本文档（顶层 dist）/ 镜像 packument（versions 包裹）。 */
const versionDoc = (overrides = {}) => ({ name: PKG, version: VERSION, dist: { integrity: 'sha512-A', tarball: `${AUTHORITY}/${PKG}/-/${PKG.split('/')[1]}-${VERSION}.tgz` }, ...overrides })
const packumentWith = (ver) => ({ name: PKG, versions: { [ver]: { dist: { integrity: 'sha512-M', tarball: `${MIRROR}/${PKG}/-/x.tgz` } } } })

/** 假 fetch：按「registry → 状态/响应体」队列出队，耗尽后重复末项（与 probe-registry 同款语义），记录调用序。 */
function seqFetch(script) {
  const calls = []
  const consumed = new Map()
  const respond = (entry) => {
    if (entry.throw) throw entry.throw
    return { ok: entry.status >= 200 && entry.status < 300, status: entry.status, json: async () => entry.body }
  }
  const impl = async (url) => {
    const registry = new URL(url).origin
    calls.push(url)
    const queue = script.get(registry)
    if (!queue || queue.length === 0) return respond({ status: 200, body: {} })
    const index = Math.min(consumed.get(registry) ?? 0, queue.length - 1)
    consumed.set(registry, index + 1)
    return respond(queue[index])
  }
  return { impl, calls, origins: () => calls.map((url) => new URL(url).origin) }
}

const noDelay = () => Promise.resolve()
const noLog = () => {}
const run = (fetchImpl, over = {}) => resolvePiAsset(KEY, PKG, VERSION, MIRROR, { fetchImpl: fetchImpl.impl, delay: noDelay, log: noLog, retryDelayMs: 1, ...over })

describe('anchorRegistries：源序（权威在前 + 回退去重）', () => {
  it('npmjs 在前，调用方 registry 作镜像回退', () => {
    expect(anchorRegistries(MIRROR)).toEqual([AUTHORITY, MIRROR])
  })
  it('回退与权威同源时去重为单源', () => {
    expect(anchorRegistries(AUTHORITY)).toEqual([AUTHORITY])
  })
  it('缺省回退 → 仅权威源', () => {
    expect(anchorRegistries(undefined)).toEqual([AUTHORITY])
  })
})

describe('extractPiDist：双形态解析', () => {
  it('npmjs 版本文档（顶层 dist）', () => {
    expect(extractPiDist(versionDoc(), VERSION)).toEqual({ integrity: 'sha512-A', tarball: versionDoc().dist.tarball })
  })
  it('镜像 packument（versions[version].dist）', () => {
    expect(extractPiDist(packumentWith(VERSION), VERSION)).toEqual({ integrity: 'sha512-M', tarball: `${MIRROR}/${PKG}/-/x.tgz` })
  })
  it('packument 缺目标版本 / dist 字段残缺 / 非对象 → undefined', () => {
    expect(extractPiDist(packumentWith('1.0.0'), VERSION)).toBeUndefined()
    expect(extractPiDist({ versions: { [VERSION]: { dist: { integrity: 'sha512-x' } } } }, VERSION)).toBeUndefined()
    expect(extractPiDist({ dist: { integrity: 1, tarball: 'x' } }, VERSION)).toBeUndefined()
    expect(extractPiDist(null, VERSION)).toBeUndefined()
  })
})

describe('resolvePiAsset：源序与回退', () => {
  it('权威源首轮命中 → 不查镜像、零等待', async () => {
    const f = seqFetch(new Map([[AUTHORITY, [{ status: 200, body: versionDoc() }]]]))
    const sleeps = []
    const anchor = await run(f, { delay: () => { sleeps.push(1) } })
    expect(anchor.integrity).toBe('sha512-A')
    expect(f.origins()).toEqual([AUTHORITY])
    expect(sleeps).toEqual([])
  })

  it('镜像同步窗口（权威 200 滞留 packument）→ 同轮回退镜像命中', async () => {
    const f = seqFetch(new Map([
      [AUTHORITY, [{ status: 200, body: packumentWith('1.0.0') }]],
      [MIRROR, [{ status: 200, body: packumentWith(VERSION) }]],
    ]))
    const anchor = await run(f)
    expect(anchor.integrity).toBe('sha512-M')
    expect(f.origins()).toEqual([AUTHORITY, MIRROR])
  })

  it('镜像 404 但权威健康 → 权威命中（顺序：权威先查）', async () => {
    const f = seqFetch(new Map([
      [AUTHORITY, [{ status: 200, body: versionDoc() }]],
      [MIRROR, [{ status: 404 }]],
    ]))
    const anchor = await run(f)
    expect(anchor.integrity).toBe('sha512-A')
    expect(f.origins()).toEqual([AUTHORITY])
  })

  it('权威源 404 = 版本未发布权威答案 → fail-fast 抛 pi-registry-unavailable，不查镜像不重试', async () => {
    const f = seqFetch(new Map([[AUTHORITY, [{ status: 404 }]]]))
    await expect(run(f)).rejects.toThrow(`pi-registry-unavailable:${KEY}:404`)
    expect(f.origins()).toEqual([AUTHORITY])
  })

  it('权威 5xx → 镜像滞后 → 下一轮权威恢复 → 返回且等待一次', async () => {
    const f = seqFetch(new Map([
      [AUTHORITY, [{ status: 503 }, { status: 200, body: versionDoc() }]],
      [MIRROR, [{ status: 404 }]],
    ]))
    const sleeps = []
    const anchor = await run(f, { delay: () => { sleeps.push(1) } })
    expect(anchor.integrity).toBe('sha512-A')
    expect(sleeps).toHaveLength(1)
  })
})

describe('resolvePiAsset：预算耗尽语义（错误词表保留）', () => {
  const exhausted = {
    attempts: 3,
    retryDelayMs: 5,
    delay: () => Promise.resolve(),
    log: noLog,
  }

  it('权威持续 5xx + 镜像持续 404 → pi-registry-unavailable:<key>:<status>', async () => {
    const f = seqFetch(new Map([
      [AUTHORITY, [{ status: 503 }, { status: 503 }, { status: 503 }]],
      [MIRROR, [{ status: 404 }, { status: 404 }, { status: 404 }]],
    ]))
    await expect(run(f, exhausted)).rejects.toThrow(`pi-registry-unavailable:${KEY}:503`)
    expect(f.calls).toHaveLength(3 * 2)
  })

  it('双源持续 200 滞留 packument → pi-registry-invalid:<key>', async () => {
    const stale = { status: 200, body: packumentWith('1.0.0') }
    const f = seqFetch(new Map([[AUTHORITY, [stale, stale, stale]], [MIRROR, [stale, stale, stale]]]))
    await expect(run(f, exhausted)).rejects.toThrow(`pi-registry-invalid:${KEY}`)
  })

  it('权威持续网络错误 → 重试预算耗尽后原样抛出（非词表错误不吞）', async () => {
    const boom = new Error('ECONNRESET')
    const f = seqFetch(new Map([[AUTHORITY, [{ throw: boom }]]]))
    await expect(run(f, { ...exhausted, attempts: 2 })).rejects.toBe(boom)
  })

  it('重试次数与间隔契约：默认 5 次 × 30s（尝试间等待，末次后不等待）', async () => {
    const stale = { status: 200, body: packumentWith('1.0.0') }
    const f = seqFetch(new Map([
      [AUTHORITY, Array.from({ length: ANCHOR_ATTEMPTS }, () => stale)],
      [MIRROR, Array.from({ length: ANCHOR_ATTEMPTS }, () => stale)],
    ]))
    const sleeps = []
    await expect(resolvePiAsset(KEY, PKG, VERSION, MIRROR, {
      fetchImpl: f.impl, delay: (ms) => { sleeps.push(ms) }, log: noLog,
    })).rejects.toThrow(`pi-registry-invalid:${KEY}`)
    expect(f.calls).toHaveLength(ANCHOR_ATTEMPTS * 2)
    expect(sleeps).toEqual(Array.from({ length: ANCHOR_ATTEMPTS - 1 }, () => ANCHOR_RETRY_DELAY_MS))
  })

  it('失败日志带 key、registry 与原因（CI 可观测）；整轮双源失败才记日志', async () => {
    const stale = { status: 200, body: packumentWith('1.0.0') }
    const f = seqFetch(new Map([
      [AUTHORITY, [stale, { status: 200, body: versionDoc() }]],
      [MIRROR, [stale]],
    ]))
    const logs = []
    const anchor = await resolvePiAsset(KEY, PKG, VERSION, MIRROR, {
      fetchImpl: f.impl, delay: noDelay, retryDelayMs: 1, attempts: 2, log: (m) => { logs.push(m) },
    })
    expect(anchor.integrity).toBe('sha512-A')
    expect(logs.some((m) => m.includes(KEY) && m.includes(AUTHORITY) && m.includes('attempt 1/2'))).toBe(true)
  })

  it('镜像回退命中不产生重试日志（整轮未失败）', async () => {
    const f = seqFetch(new Map([
      [AUTHORITY, [{ status: 200, body: packumentWith('1.0.0') }]],
      [MIRROR, [{ status: 200, body: packumentWith(VERSION) }]],
    ]))
    const logs = []
    await resolvePiAsset(KEY, PKG, VERSION, MIRROR, {
      fetchImpl: f.impl, delay: noDelay, retryDelayMs: 1, attempts: 2, log: (m) => { logs.push(m) },
    })
    expect(logs).toEqual([])
  })
})
