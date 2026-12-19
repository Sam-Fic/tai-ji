/**
 * FileArtifactProvider —— design 的默认产物源（artifacts 树）。
 *
 * 发现规则 / 内容摘要复用 shared 纯函数；revision 为内容派生摘要（入口 + 支撑文件 +
 * manifest 内容），不依赖 mtime / 计数器，跨重启稳定。基线激活时静默建立；基线后新出现
 * 一律 discovered；内容变化 changed；manifest 变化 reconfigured；消失 removed。
 * reconcile 只产完整差集或显式错误（无阈值降级）；每会话顺序执行（Promise 链）。
 */
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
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

export type ProviderFileStat = { mtimeMs: number; size: number }

export type ArtifactProviderFs = {
  exists(absPath: string): boolean
  walkFiles(root: string): Promise<string[]>
  readFile(absPath: string): Promise<Uint8Array>
  writeFileAtomic(absPath: string, content: string): Promise<void>
  /** 摘要缓存的 stat 通道（mtimeMs/size）；缺省回落真实 fs.statSync。 */
  stat?(absPath: string): ProviderFileStat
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
  stat: (absPath) => {
    const st = statSync(absPath)
    return { mtimeMs: st.mtimeMs, size: st.size }
  },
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

type ScanValue = { ref: ArtifactRef; file: DiscoveredArtifactFile; manifestHash: string }
/** 产物级缓存条目：statSig 覆盖该产物全部参与文件（sidecar + 支撑文件）的 mtimeMs/size；
 * sidecarTag = statSig 首段，供 A14 快照命中前的 sidecar 漂移校验（AR1 精化）单独取用。 */
type ScanEntryCache = { statSig: string; sidecarTag: string; value: ScanValue }
type SessionScanCache = { fileListSig: string; entries: Map<string, ScanEntryCache> }

export class FileArtifactProvider implements ArtifactProvider {
  readonly id = 'file' as const
  private readonly fs: ArtifactProviderFs
  private readonly dataDir?: string
  private readonly listeners = new Set<ArtifactInvalidationListener>()
  private readonly baselines = new Map<string, Map<string, BaselineRecord>>()
  private readonly chains = new Map<string, Promise<unknown>>()
  private readonly reconcileErrors = new Map<string, ReconcileError>()
  /** A1 摘要缓存（按会话，statSig 校验，纯内容派生语义不变）。 */
  private readonly scanCache = new Map<string, SessionScanCache>()
  /** A14 list 快照：最近一次 scan 的清单 + 脏标记（reconcile/error/写入/reset 失效）。 */
  private readonly listSnapshots = new Map<string, ArtifactRef[]>()
  private readonly snapshotDirty = new Set<string>()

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

  private statTagOf(absPath: string): string {
    const st = this.fs.stat !== undefined ? this.fs.stat(absPath) : statSync(absPath)
    return `${st.mtimeMs}:${st.size}`
  }

  /** 产物参与文件的 stat 指纹（sidecar 缺失记空段；支撑文件 stat 失败上抛——与读取路径
   * ENOENT 同语义）。用于缓存命中判定与撕裂校验。 */
  private statSigOf(root: string, file: DiscoveredArtifactFile): string {
    const segs: string[] = []
    const sidecarAbs = join(root, sidecarPathFor(file.entry).split('/').join(sep))
    try {
      segs.push(this.statTagOf(sidecarAbs))
    } catch {
      segs.push('')
    }
    for (const sup of file.supportingFiles) {
      segs.push(sup, this.statTagOf(join(root, sup.split('/').join(sep))))
    }
    return segs.join('\u0000')
  }

  /** 读后校验用：stat 失败（读取期间被删/失访）视作撕裂信号而非扫描失败，不引入现状没有的失败模式。 */
  private statSigLenient(root: string, file: DiscoveredArtifactFile): string | null {
    try {
      return this.statSigOf(root, file)
    } catch {
      return null
    }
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

  /** 扫描 artifacts 树并计算每个产物 revision + manifest 摘要。任何读取失败上抛。
   * A1 摘要缓存：computeContentDigest 是顺序流式 FNV（parts 按序 feed，状态不可拆分组合），
   * per-file digest 无法拼出产物 revision——故缓存粒度为产物级 statSig（树文件清单指纹 +
   * 该产物全部参与文件的 mtimeMs/size）；stat 全一致 → 复用上轮结果（零读零哈希），任一变化
   * → 重读重算。revision 仍纯内容派生、逐字节不变。扫描成功后同步刷新 A14 list 快照。 */
  private async scan(sessionId: string): Promise<Map<string, ScanValue>> {
    const root = this.rootOf(sessionId)
    const result = new Map<string, ScanValue>()
    const absFiles = await this.fs.walkFiles(root)
    const relFiles = absFiles.map((p) => toPosixRel(root, p))
    // 排序后比对：目录项枚举顺序不稳定（不同 walk 间可能重排），排序消除假失效（只影响缓存命中，不影响正确性）
    const fileListSig = [...relFiles].sort().join('\n')
    const prevCache = this.scanCache.get(sessionId)
    const reusable =
      prevCache !== undefined && prevCache.fileListSig === fileListSig ? prevCache.entries : undefined
    const rawManifests = new Map<string, unknown>()
    for (const rel of relFiles) {
      if (!rel.endsWith('.artifact.json')) continue
      const abs = join(root, rel.split('/').join(sep))
      const bytes = await this.fs.readFile(abs)
      rawManifests.set(rel, new TextDecoder().decode(bytes))
    }
    const discovered = discoverWithManifests(relFiles, rawManifests)
    const entries = new Map<string, ScanEntryCache>()
    for (const file of discovered) {
      const artifactId = this.keyOf(sessionId, file.entry).artifactId
      const cached = reusable?.get(file.entry)
      if (cached !== undefined && cached.statSig === this.statSigOf(root, file)) {
        entries.set(file.entry, cached)
        result.set(artifactId, cached.value)
        continue
      }
      const { value, statSig } = await this.scanEntryValue(root, sessionId, file, rawManifests)
      if (statSig !== null) {
        entries.set(file.entry, { statSig, sidecarTag: statSig.split('\u0000')[0] ?? '', value })
      }
      result.set(artifactId, value)
    }
    this.scanCache.set(sessionId, { fileListSig, entries })
    this.listSnapshots.set(sessionId, [...result.values()].map((v) => v.ref))
    this.snapshotDirty.delete(sessionId)
    return result
  }

  /** 单产物读取 + 摘要（重算路径）。读取期间文件被改（读前后 stat 不一致，含读后被删）→
   * statSig 返回 null，调用方不把本次结果入缓存（防撕裂摘要常驻，下轮重算）；本次返回值
   * 语义与无缓存时一致（读到什么算什么）。 */
  private async scanEntryValue(
    root: string,
    sessionId: string,
    file: DiscoveredArtifactFile,
    rawManifests: Map<string, unknown>,
  ): Promise<{ value: ScanValue; statSig: string | null }> {
    const sigBefore = this.statSigOf(root, file)
    const parts: Array<{ path: string; bytes: Uint8Array }> = []
    for (const sup of file.supportingFiles) {
      const abs = join(root, sup.split('/').join(sep))
      const bytes = await this.fs.readFile(abs)
      parts.push({ path: sup, bytes })
    }
    const rawManifest = rawManifests.get(sidecarPathFor(file.entry))
    const manifestStr = rawManifest === undefined ? '' : String(rawManifest)
    if (manifestStr !== '') parts.push({ path: sidecarPathFor(file.entry), bytes: new TextEncoder().encode(manifestStr) })
    const sigAfter = this.statSigLenient(root, file)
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
    return { value: { ref, file, manifestHash }, statSig: sigAfter !== null && sigAfter === sigBefore ? sigAfter : null }
  }

  private snapshotOf(scanned: Map<string, Pick<ScanValue, 'ref' | 'manifestHash'>>): Map<string, BaselineRecord> {
    const m = new Map<string, BaselineRecord>()
    for (const [id, v] of scanned) m.set(id, { revision: v.ref.revision, manifestHash: v.manifestHash })
    return m
  }

  private ensureBaseline(sessionId: string, scanned: Map<string, Pick<ScanValue, 'ref' | 'manifestHash'>>): void {
    if (!this.baselines.has(sessionId)) this.baselines.set(sessionId, this.snapshotOf(scanned))
  }

  /** A14 快照复用：自上次 scan 后无 reconcile 边沿（含其 error）、无 provider 内写入、无
   * resetBaseline、sidecar 无外部漂移、根目录可读 → 直接返回快照（零扫描）。首次 list
   * （无快照）仍扫描，行为与无快照时一致；scan 失败置脏（旧快照不得掩盖后续错误）。 */
  async list(sessionId: string): Promise<ArtifactRef[]> {
    const snap = this.listSnapshots.get(sessionId)
    if (snap !== undefined && this.canReuseSnapshot(sessionId, snap)) return snap
    const scanned = await this.scanGuarded(sessionId)
    this.ensureBaseline(sessionId, scanned)
    return [...scanned.values()].map((v) => v.ref)
  }

  /** 快照命中门禁（list 与 revisionOf 共用）：无脏标记 + sidecar 无漂移 + 根目录可读。 */
  private canReuseSnapshot(sessionId: string, snap: ArtifactRef[]): boolean {
    if (this.snapshotDirty.has(sessionId)) return false
    if (this.sidecarDrifted(sessionId, snap)) return false
    if (this.rootUnreadable(sessionId)) {
      // A14 精化二（CM9）：根不可读（chmod 0o000 等）不命中快照——置脏走正常 scan，错误
      // 自然上抛（diagnostics 落 artifact_list_failed，与无快照行为逐字一致）
      this.snapshotDirty.add(sessionId)
      return false
    }
    return true
  }

  /** scan 失败时置脏：旧快照不再可信，下次 list/revisionOf 重扫并同样报错
   * （无快照时的既有行为是每次调用都扫描报错）。 */
  private async scanGuarded(sessionId: string): Promise<Map<string, ScanValue>> {
    try {
      return await this.scan(sessionId)
    } catch (e) {
      this.snapshotDirty.add(sessionId)
      throw e
    }
  }

  /** A14 精化二（CM9）：快照命中前的根目录可读性探测——顶层 readdir（不递归、不 stat
   * 内容文件，微秒级）；抛错（EACCES/ENOENT 等）即判不可读。 */
  private rootUnreadable(sessionId: string): boolean {
    try {
      this.readdirOf(this.rootOf(sessionId))
      return false
    } catch {
      return true
    }
  }

  /** A14 精化（AR1）：快照命中前的 sidecar 漂移校验。sidecar 是 provider persistManifest
   * 写入的 taiji 自有状态，外部改坏（如写成非法 JSON）必须在下一次 list 即检出（鲁棒性
   * 退化语义：回退推断 kind）；agent 内容文件维持「reconcile 边沿兜底」不 stat。仅对快照内
   * 已登记条目的 sidecar 做 statTag 比对（条目数少、stat 微秒级，不回到全量扫描/读内容）；
   * stat 失败（删除/失访）同样视为漂移。撕裂轮未入缓存的条目（entries 无键）保守判漂移。 */
  private sidecarDrifted(sessionId: string, snap: ArtifactRef[]): boolean {
    const entries = this.scanCache.get(sessionId)?.entries
    if (entries === undefined) return false
    const root = this.rootOf(sessionId)
    const prefix = `${sessionId}/`
    for (const ref of snap) {
      const cached = entries.get(ref.artifactId.slice(prefix.length))
      if (cached === undefined) return true
      const sidecarAbs = join(root, sidecarPathFor(cached.value.file.entry).split('/').join(sep))
      let tag: string
      try {
        tag = this.statTagOf(sidecarAbs)
      } catch {
        tag = ''
      }
      if (tag !== cached.sidecarTag) return true
    }
    return false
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
    // 与 list 同源快照：canReuseSnapshot 通过时零扫描；失效点与 list 完全一致
    const snap = this.listSnapshots.get(key.sessionId)
    if (snap !== undefined && this.canReuseSnapshot(key.sessionId, snap)) {
      return snap.find((r) => r.artifactId === key.artifactId)?.revision ?? ''
    }
    const scanned = await this.scanGuarded(key.sessionId)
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
    // 写入事件先行置脏（写 → scan 之间并发的 list 不返回写前快照；scan 成功后自动清脏）
    this.snapshotDirty.add(sessionId)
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
    let scanned: Map<string, ScanValue>
    try {
      scanned = await this.scan(sessionId)
    } catch (e) {
      // 对账失败期间旧快照不再可信：置脏使下次 list 重扫并显式失败（错误路径行为与无快照时一致）
      this.snapshotDirty.add(sessionId)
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
    // 基线重建语义要求下次 list 重扫：快照一并失效
    this.listSnapshots.delete(sessionId)
    this.snapshotDirty.add(sessionId)
  }
}
