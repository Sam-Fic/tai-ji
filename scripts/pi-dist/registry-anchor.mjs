#!/usr/bin/env node
/** 查询六平台 registry 元数据，产出 manifest 的 piVersion/piAssets 锚。 */
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PI_VERSION, PI_PLATFORM_MATRIX, piPackageName } from '../../packages/shared/src/pi-distribution.ts'

// ── 源序与重试契约（发布 → Build 只隔几分钟的镜像同步窗口）──
// npmmirror 是缓存镜像：新发布版本在同步窗口内可能 200 + 滞留 packument（versions 缺新
// 条目）或 404，两种形态都曾把 Build 三平台齐挂（pi-registry-invalid / -unavailable）。
// npmjs 是权威源：publish 事务性完成即可读；版本端点 /pkg/<version> 返回版本文档
// （顶层直接带 dist，无 versions 包裹），版本不存在时 404（2026-12 实测口径）。
// 解析序 = npmjs 优先、调用方传入的 registry 作镜像回退（去重）；除「权威源 404 =
// 包/版本未发布的权威答案，fail-fast」外，其余失败（镜像滞后 / 5xx / 网络瞬态）带
// 退避重试——CI 发布脚本的网络等待（ADR-0190 白名单⑤，非运行时机制）。
const AUTHORITY_REGISTRY = 'https://registry.npmjs.org'
export const ANCHOR_ATTEMPTS = 5
export const ANCHOR_RETRY_DELAY_MS = 30_000
const FETCH_TIMEOUT_MS = 30_000

/** 解析序：npmjs（权威）在前，调用方 registry 作镜像回退；与权威同源时去重为单源。 */
export function anchorRegistries(fallbackRegistry) {
  return [AUTHORITY_REGISTRY, fallbackRegistry]
    .filter((registry, index, all) => Boolean(registry) && !all.slice(0, index).includes(registry))
}

/** registry 元数据双形态解析：npmjs 版本文档（顶层 dist）与镜像 packument
 *  （versions[version].dist）都收；dist 字段不完整返回 undefined 交重试裁决。 */
export function extractPiDist(metadata, version) {
  const dist = metadata?.versions?.[version]?.dist ?? metadata?.dist
  if (typeof dist?.integrity !== 'string' || typeof dist?.tarball !== 'string') return undefined
  return { integrity: dist.integrity, tarball: dist.tarball }
}

/** 单次单源查询。返回 { kind: 'ok', anchor } / { kind: 'invalid' } / { kind: 'status', status }；
 *  权威源 404 直接抛 pi-registry-unavailable（版本未发布的权威答案，fail-fast 不烧预算）；
 *  网络错误原样抛出交重试。 */
async function fetchPiAnchor(registry, packageName, version, key, fetchImpl) {
  const response = await fetchImpl(`${registry}/${packageName}/${version}`, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
  if (!response.ok) {
    if (registry === AUTHORITY_REGISTRY && response.status === 404) {
      throw new Error(`pi-registry-unavailable:${key}:404`)
    }
    return { kind: 'status', status: response.status }
  }
  const anchor = extractPiDist(await response.json(), version)
  return anchor ? { kind: 'ok', anchor } : { kind: 'invalid' }
}

function describeAnchorFailure(failure) {
  if (failure.kind === 'network') return `network error: ${failure.error?.message ?? failure.error}`
  if (failure.kind === 'status') return `HTTP ${failure.status} (unsynced or transient)`
  return 'metadata missing dist fields (unsynced packument)'
}

function failureToError(key, failure) {
  if (failure.kind === 'network') return failure.error
  if (failure.kind === 'status') return new Error(`pi-registry-unavailable:${key}:${failure.status}`)
  return new Error(`pi-registry-invalid:${key}`)
}

/**
 * 单平台锚解析：每次尝试先查 npmjs（权威）、失败再查镜像回退；非权威 404 的失败在
 * 尝试间带退避重试。最终失败取末次尝试的权威源失败（权威源每轮必先查且成功即返回，
 * 故末轮必有权威源失败记录）映射回既有错误词表：status → pi-registry-unavailable、
 * invalid → pi-registry-invalid、network → 原始错误。
 */
export async function resolvePiAsset(key, packageName, version, fallbackRegistry, options = {}) {
  const fetchImpl = options.fetchImpl ?? fetch
  const delay = options.delay ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
  const delayMs = options.retryDelayMs ?? ANCHOR_RETRY_DELAY_MS
  const attempts = options.attempts ?? ANCHOR_ATTEMPTS
  const log = options.log ?? ((message) => console.warn(message))
  const registries = anchorRegistries(fallbackRegistry)
  let lastFailures = []
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const failures = []
    for (const registry of registries) {
      let result
      try {
        result = await fetchPiAnchor(registry, packageName, version, key, fetchImpl)
      } catch (error) {
        if (error instanceof Error && error.message.startsWith('pi-registry-unavailable:')) throw error
        failures.push({ registry, kind: 'network', error })
        continue
      }
      if (result.kind === 'ok') return result.anchor
      failures.push({ registry, ...result })
    }
    lastFailures = failures
    if (attempt < attempts) {
      const observed = failures.find((failure) => failure.registry === AUTHORITY_REGISTRY) ?? failures[0]
      log(`[pi-anchor] ${key}: ${observed.registry} ${describeAnchorFailure(observed)} (attempt ${attempt}/${attempts}), retrying in ${Math.round(delayMs / 1000)}s`)
      await delay(delayMs)
    }
  }
  const observed = lastFailures.find((failure) => failure.registry === AUTHORITY_REGISTRY) ?? lastFailures[0]
  throw failureToError(key, observed)
}

async function main() {
  const version = process.argv[2] ?? PI_VERSION
  const registry = (process.argv[3] ?? 'https://registry.npmmirror.com').replace(/\/$/, '')
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('exact-version-required')
  const piAssets = {}
  for (const [platform, arch] of PI_PLATFORM_MATRIX) {
    const key = `${platform}-${arch}`
    piAssets[key] = await resolvePiAsset(key, piPackageName(platform, arch), version, registry)
  }
  const outPath = process.argv[4] ?? '.run/pi-dist/pi-assets.json'
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, JSON.stringify({ piVersion: version, piAssets }, null, 2) + '\n')
  console.log(`pi-anchor:${version}:${Object.keys(piAssets).length}`)
}

// 直接执行时进入主流程；被测试 import 纯函数时不触发（与 probe-registry.mjs 同款守卫）
const invokedDirectly = (() => {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
})()

if (invokedDirectly) {
  main().catch((err) => {
    console.error(err)
    process.exit(1)
  })
}
