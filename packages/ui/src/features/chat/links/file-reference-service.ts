import type {
  FileReferenceHost,
  FileReferenceService,
  FileResolutionState,
  FileRef,
  LinkResolutionBase,
} from './types'
import { resolveFileReference } from './resolve'

interface CacheEntry { // oe-exempt:20261221:framework:类型契约先行——渲染管线内部接口，单实现常态（consumed by doc-tree/vnode 渲染与测试）
  status: FileResolutionState['status']
  absolutePath?: string
  resolvedPath?: string
  candidates?: readonly string[]
  reason?: string
}

function isBareBasename(ref: FileRef): boolean {
  return (
    ref.pathKind === 'relative' &&
    !ref.path.includes('/') &&
    ref.path !== '.' &&
    ref.path !== '..'
  )
}

function relativeToBaseDir(absolutePath: string, baseDir: string | undefined): string | undefined {
  if (!baseDir) return undefined
  const normalizedBase = baseDir.replace(/\/+$/, '')
  if (normalizedBase === '') return undefined
  const prefix = `${normalizedBase}/`
  if (!absolutePath.startsWith(prefix)) return undefined
  return absolutePath.slice(prefix.length)
}

function withRange(entry: CacheEntry, ref: FileRef): FileResolutionState {
  const state: FileResolutionState = { status: entry.status }
  if (entry.absolutePath !== undefined) state.absolutePath = entry.absolutePath
  if (entry.resolvedPath !== undefined) state.resolvedPath = entry.resolvedPath
  if (entry.candidates !== undefined) state.candidates = entry.candidates
  if (entry.reason !== undefined) state.reason = entry.reason
  if (ref.range) state.range = ref.range
  return state
}

/**
 * 创建异步文件存在性服务骨架（缓存 + 文件列表变化失效）。
 * 存在性查询走宿主端口（本地/远程适配），不回流文档树解析。
 */
export function createFileReferenceService(host: FileReferenceHost): FileReferenceService {
  let cache = new Map<string, CacheEntry>()
  let pending = new Map<string, Promise<CacheEntry>>()
  let generation = 0

  function keyOf(ref: FileRef, base: LinkResolutionBase): string {
    return `${base.baseDir ?? ''}\u0000${ref.pathKind}\u0000${ref.path}`
  }

  async function query(ref: FileRef, base: LinkResolutionBase): Promise<CacheEntry> {
    if (ref.pathKind === 'home') {
      return { status: 'unavailable', reason: 'home-relative path needs host home directory' }
    }
    const resolved = resolveFileReference(ref, base)
    const absolutePath = resolved.absolutePath
    if (absolutePath === undefined) {
      return { status: 'unavailable', reason: 'relative path requires baseDir' }
    }

    if (isBareBasename(ref)) {
      const candidates = await host.candidatesOf(ref.path)
      if (candidates.length === 0) return { status: 'missing' }
      if (candidates.length > 1) return { status: 'ambiguous', candidates }
      const only = candidates[0]
      return {
        status: 'exists',
        absolutePath: only,
        resolvedPath: relativeToBaseDir(only, base.baseDir),
      }
    }

    const resolvedPath = relativeToBaseDir(absolutePath, base.baseDir)
    const exists = await host.exists(absolutePath)
    if (!exists) {
      const missing: CacheEntry = { status: 'missing', absolutePath }
      if (resolvedPath !== undefined) missing.resolvedPath = resolvedPath
      return missing
    }
    const found: CacheEntry = { status: 'exists', absolutePath }
    if (resolvedPath !== undefined) found.resolvedPath = resolvedPath
    return found
  }

  function peek(ref: FileRef, base: LinkResolutionBase): FileResolutionState | undefined {
    const entry = cache.get(keyOf(ref, base))
    return entry ? withRange(entry, ref) : undefined
  }

  function resolve(ref: FileRef, base: LinkResolutionBase): Promise<FileResolutionState> {
    const key = keyOf(ref, base)
    const cached = cache.get(key)
    if (cached) return Promise.resolve(withRange(cached, ref))
    const inFlight = pending.get(key)
    if (inFlight) return inFlight.then((entry) => withRange(entry, ref))

    const startedGeneration = generation
    const request = query(ref, base).then(
      (entry) => {
        if (startedGeneration === generation) {
          cache.set(key, entry)
          pending.delete(key)
        }
        return entry
      },
      (error: unknown) => {
        if (startedGeneration === generation) pending.delete(key)
        throw error
      },
    )
    pending.set(key, request)
    return request.then((entry) => withRange(entry, ref))
  }

  async function resolveMany(
    refs: readonly FileRef[],
    base: LinkResolutionBase,
  ): Promise<readonly FileResolutionState[]> {
    const settled = await Promise.allSettled(refs.map((ref) => resolve(ref, base)))
    return settled.map((result): FileResolutionState => {
      if (result.status === 'fulfilled') return result.value
      const reason = result.reason instanceof Error ? result.reason.message : 'host query failed'
      return { status: 'unavailable', reason }
    })
  }

  function invalidate(): void {
    cache = new Map<string, CacheEntry>()
    pending = new Map<string, Promise<CacheEntry>>()
    generation += 1
  }

  return { peek, resolve, resolveMany, invalidate }
}
