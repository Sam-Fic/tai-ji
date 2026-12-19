/**
 * FileArtifactProvider —— design 的默认产物源（artifacts 树）。
 *
 * 发现规则 / 内容摘要复用 shared 纯函数；revision 为内容派生摘要（入口 + 支撑文件 +
 * manifest 内容），不依赖 mtime / 计数器，跨重启稳定。基线激活时静默建立；基线后新出现
 * 一律 discovered；内容变化 changed；manifest 变化 reconfigured；消失 removed。
 * reconcile 只产完整差集或显式错误（无阈值降级）；每会话顺序执行（Promise 链）。
 */
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, join, relative, sep } from 'node:path'

import {
  computeContentDigest,
  discoverWithManifests,
  type DiscoveredArtifactFile,
} from '@taiji/shared'
import {
  parseArtifactManifest,
  sidecarPathFor,
  validateArtifactRelPath,
  type ArtifactInvalidation,
  type ArtifactInvalidationListener,
  type ArtifactKey,
  type ArtifactProvider,
  type ArtifactRef,
  type ReconcileError,
  type ReconcileResult,
} from '@zhushanwen/extension-protocol'
import { getDataDir, getSessionArtifactsDir } from '@taiji/shared/paths'
import { logger } from '../../../infra/logger.js'

export type ProviderLstat = {
  isFile(): boolean
  isSymbolicLink(): boolean
}

export type ArtifactProviderFs = {
  exists(absPath: string): boolean
  walkFiles(root: string): Promise<string[]>
  readFile(absPath: string): Promise<Uint8Array>
  writeFileAtomic(absPath: string, content: string): Promise<void>
  /** 逐段 lstat（no-follow）；缺省回落真实 fs（注入替身应实现以保持可测）。 */
  lstat?(absPath: string): ProviderLstat
  /** 目录项名（no-follow）；缺省回落真实 fs。 */
  readdir?(dir: string): string[]
}

const defaultFs: ArtifactProviderFs = {
  exists(absPath) {
    return existsSync(absPath)
  },
  async walkFiles(root) {
    if (!existsSync(root)) return []
    const out: string[] = []
    const walk = (dir: string): void => {
      for (const ent of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, ent.name)
        if (ent.isSymbolicLink()) continue
        if (ent.isDirectory()) walk(p)
        else if (ent.isFile()) out.push(p)
      }
    }
    walk(root)
    return out
  },
  async readFile(absPath) {
    return new Uint8Array(await readFile(absPath))
  },
  async writeFileAtomic(absPath, content) {
    mkdirSync(dirname(absPath), { recursive: true })
    const tmp = `${absPath}.${process.pid}-${randomUUID()}.tmp`
    writeFileSync(tmp, content, 'utf8')
    renameSync(tmp, absPath)
  },
  lstat: (absPath) => lstatSync(absPath),
  readdir: (dir) => readdirSync(dir),
}

export type FileArtifactProviderOptions = {
  dataDir?: string
  fs?: ArtifactProviderFs
}

const CONTENT_TYPE_BY_EXT: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.md': 'text/plain; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
}

function contentTypeOf(relPath: string): string {
  const dot = relPath.lastIndexOf('.')
  if (dot === -1) return 'application/octet-stream'
  return CONTENT_TYPE_BY_EXT[relPath.slice(dot).toLowerCase()] ?? 'application/octet-stream'
}

function toPosixRel(root: string, absPath: string): string {
  return relative(root, absPath).split(sep).join('/')
}

type BaselineRecord = { revision: string; manifestHash: string }

export class FileArtifactProvider implements ArtifactProvider {
  readonly id = 'file' as const
  private readonly fs: ArtifactProviderFs
  private readonly dataDir?: string
  private readonly listeners = new Set<ArtifactInvalidationListener>()
  private readonly baselines = new Map<string, Map<string, BaselineRecord>>()
  private readonly chains = new Map<string, Promise<unknown>>()
  private readonly reconcileErrors = new Map<string, ReconcileError>()

  readonly invalidation = {
    subscribe: (listener: ArtifactInvalidationListener): (() => void) => {
      this.listeners.add(listener)
      return () => {
        this.listeners.delete(listener)
      }
    },
  }

  constructor(opts: FileArtifactProviderOptions = {}) {
    this.fs = opts.fs ?? defaultFs
    this.dataDir = opts.dataDir
  }

  private rootOf(sessionId: string): string {
    return getSessionArtifactsDir(sessionId, this.dataDir ?? getDataDir())
  }

  private lstatOf(absPath: string): ProviderLstat {
    return this.fs.lstat !== undefined ? this.fs.lstat(absPath) : lstatSync(absPath)
  }

  private readdirOf(dir: string): string[] {
    return this.fs.readdir !== undefined ? this.fs.readdir(dir) : readdirSync(dir)
  }

  /**
   * 逐段 no-follow lstat：任一段（含中间目录）是符号链接即拒绝（防目录 symlink 逃逸树外）；
   * 返回 false 表示路径不安全或不存在，调用方按不可用处理。
   */
  private safeSegments(root: string, rel: string): { cur: string; ok: boolean } {
    let cur = root
    try {
      for (const seg of rel.split('/')) {
        cur = join(cur, seg)
        const st = this.lstatOf(cur)
        if (st.isSymbolicLink()) return { cur, ok: false }
      }
      return { cur, ok: true }
    } catch {
      return { cur, ok: false }
    }
  }

  private emit(change: ArtifactInvalidation): void {
    for (const l of this.listeners) {
      try {
        l(change)
      } catch (e) {
        // 订阅者隔离：单个监听方抛错不阻断其余广播
        logger.warn('[artifact] invalidation listener failed', { error: e instanceof Error ? e.message : String(e) })
      }
    }
  }

  getReconcileError(sessionId?: string): ReconcileError | undefined {
    if (sessionId === undefined) return undefined
    return this.reconcileErrors.get(sessionId)
  }

  private keyOf(sessionId: string, entry: string): ArtifactKey {
    return { sessionId, providerId: 'file', artifactId: `${sessionId}/${entry}` }
  }

  private entryOf(sessionId: string, artifactId: string): string | null {
    const prefix = `${sessionId}/`
    if (!artifactId.startsWith(prefix)) return null
    const rel = artifactId.slice(prefix.length)
    return validateArtifactRelPath(rel)
  }

  /** 扫描 artifacts 树并计算每个产物 revision + manifest 摘要。任何读取失败上抛。 */
  private async scan(sessionId: string): Promise<Map<string, { ref: ArtifactRef; file: DiscoveredArtifactFile; manifestHash: string }>> {
    const root = this.rootOf(sessionId)
    const result = new Map<string, { ref: ArtifactRef; file: DiscoveredArtifactFile; manifestHash: string }>()
    const absFiles = await this.fs.walkFiles(root)
    const relFiles = absFiles.map((p) => toPosixRel(root, p))
    const rawManifests = new Map<string, unknown>()
    for (const rel of relFiles) {
      if (!rel.endsWith('.artifact.json')) continue
      const abs = join(root, rel.split('/').join(sep))
      const bytes = await this.fs.readFile(abs)
      rawManifests.set(rel, new TextDecoder().decode(bytes))
    }
    const discovered = discoverWithManifests(relFiles, rawManifests)
    for (const file of discovered) {
      const parts: Array<{ path: string; bytes: Uint8Array }> = []
      for (const sup of file.supportingFiles) {
        const abs = join(root, sup.split('/').join(sep))
        const bytes = await this.fs.readFile(abs)
        parts.push({ path: sup, bytes })
      }
      const rawManifest = rawManifests.get(sidecarPathFor(file.entry))
      const manifestStr = rawManifest === undefined ? '' : String(rawManifest)
      if (manifestStr !== '') parts.push({ path: sidecarPathFor(file.entry), bytes: new TextEncoder().encode(manifestStr) })
      const revision = computeContentDigest(parts)
      const manifestHash = manifestStr === '' ? '' : createHash('sha256').update(manifestStr).digest('hex')
      const key = this.keyOf(sessionId, file.entry)
      const ref: ArtifactRef = {
        ...key,
        kind: file.manifest?.kind ?? (file.kind as ArtifactRef['kind']),
        ...(file.format !== undefined ? { format: file.format as ArtifactRef['format'] } : {}),
        ...(file.title !== undefined ? { title: file.title } : {}),
        ...(file.target !== undefined ? { target: file.target as ArtifactRef['target'] } : {}),
        revision,
      }
      result.set(ref.artifactId, { ref, file, manifestHash })
    }
    return result
  }

  private snapshotOf(scanned: Map<string, { ref: ArtifactRef; manifestHash: string }>): Map<string, BaselineRecord> {
    const m = new Map<string, BaselineRecord>()
    for (const [id, v] of scanned) m.set(id, { revision: v.ref.revision, manifestHash: v.manifestHash })
    return m
  }

  private ensureBaseline(sessionId: string, scanned: Map<string, { ref: ArtifactRef; manifestHash: string }>): void {
    if (!this.baselines.has(sessionId)) this.baselines.set(sessionId, this.snapshotOf(scanned))
  }

  async list(sessionId: string): Promise<ArtifactRef[]> {
    const scanned = await this.scan(sessionId)
    this.ensureBaseline(sessionId, scanned)
    return [...scanned.values()].map((v) => v.ref)
  }

  async read(key: ArtifactKey): Promise<{ bytes: Uint8Array; contentType: string } | null> {
    if (key.providerId !== 'file') return null
    const entry = this.entryOf(key.sessionId, key.artifactId)
    if (entry === null) return null
    const root = this.rootOf(key.sessionId)
    const abs = join(root, entry.split('/').join(sep))
    if (!this.fs.exists(abs)) return null
    try {
      // 读路径拒非常规文件（symlink 逃逸树外 / 目录 / FIFO）：逐段 no-follow + 末段必须普通文件
      const seg = this.safeSegments(root, entry)
      if (!seg.ok) return null
      const st = this.lstatOf(seg.cur)
      if (!st.isFile()) return null
      const bytes = await this.fs.readFile(abs)
      return { bytes, contentType: contentTypeOf(entry) }
    } catch {
      return null
    }
  }

  /**
   * 大小写不敏感卷归一：把 entry 逐段对磁盘真实文件名（readdirSync 精确比对小写）；
   * 磁盘上不存在（或大小写冲突多义）返回 null，由调用方显式报错，不得静默登记失效。
   */
  normalizeEntryCase(sessionId: string, relEntry: string): string | null {
    const rel = validateArtifactRelPath(relEntry)
    if (rel === null) return null
    const root = this.rootOf(sessionId)
    const parts = rel.split('/')
    const actual: string[] = []
    let cur = root
    for (const part of parts) {
      let names: string[]
      try {
        names = this.readdirOf(cur).filter((n) => {
          try {
            return !this.lstatOf(join(cur, n)).isSymbolicLink()
          } catch {
            return false
          }
        })
      } catch {
        return null
      }
      const exact = names.find((n) => n === part)
      if (exact !== undefined) {
        actual.push(exact)
        cur = join(cur, exact)
        continue
      }
      const lower = part.toLowerCase()
      const hits = names.filter((n) => n.toLowerCase() === lower)
      if (hits.length !== 1) return null
      actual.push(hits[0]!)
      cur = join(cur, hits[0]!)
    }
    return actual.join('/')
  }

  async revisionOf(key: ArtifactKey): Promise<string> {
    const scanned = await this.scan(key.sessionId)
    return scanned.get(key.artifactId)?.ref.revision ?? ''
  }

  /** 入参路径（相对 artifacts 根或树内绝对路径）→ 相对 entry（越界 / 穿越返回 null）。 */
  relativeEntryOf(sessionId: string, pathOrRel: string): string | null {
    const root = this.rootOf(sessionId)
    const normalized = pathOrRel.replace(/\\/g, '/')
    if (normalized.startsWith('/') || /^[A-Za-z]:\//.test(normalized)) {
      const rootPosix = root.replace(/\\/g, '/').replace(/\/$/, '')
      if (!normalized.startsWith(rootPosix + '/')) return null
      return validateArtifactRelPath(normalized.slice(rootPosix.length + 1))
    }
    return validateArtifactRelPath(pathOrRel)
  }

  /** 写 manifest sidecar（显式登记；写后由调用方/对账边沿触发 reconfigured）。 */
  async persistManifest(sessionId: string, entry: string, manifest: unknown): Promise<ArtifactRef | null> {
    const rel = validateArtifactRelPath(entry)
    if (rel === null) return null
    const root = this.rootOf(sessionId)
    // 中间目录 symlink 不得把 sidecar 写到树外
    const seg = this.safeSegments(root, rel)
    if (!seg.ok) return null
    const abs = join(root, sidecarPathFor(rel).split('/').join(sep))
    const JSON_INDENT = 2
    await this.fs.writeFileAtomic(abs, JSON.stringify(manifest, null, JSON_INDENT))
    const scanned = await this.scan(sessionId)
    return scanned.get(`${sessionId}/${rel}`)?.ref ?? null
  }

  /** 读取指定 entry 原始文件是否存在（register 校验文件必须存在；非 html 族文件也可显式登记）。 */
  async entryExists(sessionId: string, relEntry: string): Promise<boolean> {
    const rel = validateArtifactRelPath(relEntry)
    if (rel === null) return false
    const abs = join(this.rootOf(sessionId), rel.split('/').join(sep))
    return this.fs.exists(abs)
  }

  async manifestOf(sessionId: string, relEntry: string): Promise<unknown> {
    const rel = validateArtifactRelPath(relEntry)
    if (rel === null) return null
    const abs = join(this.rootOf(sessionId), sidecarPathFor(rel).split('/').join(sep))
    if (!this.fs.exists(abs)) return null
    try {
      return parseArtifactManifest(new TextDecoder().decode(await this.fs.readFile(abs)))
    } catch {
      return null
    }
  }

  reconcile(sessionId: string, _hint?: string): Promise<ReconcileResult> {
    const prev = this.chains.get(sessionId) ?? Promise.resolve()
    const run = prev.catch(() => undefined).then(() => this.doReconcile(sessionId))
    this.chains.set(sessionId, run)
    void run.then(
      () => this.releaseChain(sessionId, run),
      () => this.releaseChain(sessionId, run),
    )
    return run
  }

  private releaseChain(sessionId: string, run: Promise<unknown>): void {
    if (this.chains.get(sessionId) === run) this.chains.delete(sessionId)
  }

  private async doReconcile(sessionId: string): Promise<ReconcileResult> {
    let scanned: Map<string, { ref: ArtifactRef; file: DiscoveredArtifactFile; manifestHash: string }>
    try {
      scanned = await this.scan(sessionId)
    } catch (e) {
      const err: ReconcileError = {
        code: 'artifact_scan_failed',
        message: e instanceof Error ? e.message : String(e),
        recover: '检查会话 artifacts 目录的可读权限后重试（下一次工具结束边沿会自动重试）',
      }
      this.reconcileErrors.set(sessionId, err)
      logger.warn('[artifact] reconcile error', { sessionId, code: err.code, error: err.message })
      return { status: 'error', error: err }
    }
    this.reconcileErrors.delete(sessionId)
    const currentIds = new Set(scanned.keys())
    const before = this.baselines.get(sessionId)
    if (before === undefined) {
      this.baselines.set(sessionId, this.snapshotOf(scanned))
      return { status: 'complete', changes: [] }
    }
    const changes: ArtifactInvalidation[] = []
    for (const [id, v] of scanned) {
      const prev = before.get(id)
      if (prev === undefined) {
        changes.push({ ...v.ref, cause: 'discovered' })
      } else if (prev.revision !== v.ref.revision) {
        changes.push({ ...v.ref, cause: prev.manifestHash !== v.manifestHash ? 'reconfigured' : 'changed' })
      }
    }
    for (const id of before.keys()) {
      if (currentIds.has(id)) continue
      changes.push({ sessionId, providerId: 'file', artifactId: id, cause: 'removed' })
    }
    this.baselines.set(sessionId, this.snapshotOf(scanned))
    for (const change of changes) this.emit(change)
    return { status: 'complete', changes }
  }

  /** 让下次 list/reconcile 重新建立基线（会话激活 / 重启后静默）。 */
  resetBaseline(sessionId: string): void {
    this.baselines.delete(sessionId)
  }
}
