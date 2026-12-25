import { describe, it, expect, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join as pathJoin } from 'node:path'
import { getSessionArtifactsDir } from '@taiji/shared/paths'
import { FileArtifactProvider, type ArtifactProviderFs } from '../services/artifact/providers/file-artifact-provider'
import { ArtifactProviderRegistry } from '../services/artifact/artifact-provider-registry'
import { logger } from '../infra/logger.js'

class MemFs implements ArtifactProviderFs {
  files = new Map<string, Buffer>()
  failWalk = false
  /** 模拟 chmod 0o000 artifacts 根：对根的 readdir / walkFiles 抛 EACCES（真实 fs 同形）。 */
  rootUnreadable = false
  readFileCalls = 0
  protected norm(p: string): string {
    return p.replace(/\\/g, '/')
  }
  put(root: string, rel: string, content: string): void {
    this.files.set(this.norm(`${root}/${rel}`), Buffer.from(content, 'utf8'))
  }
  exists(absPath: string): boolean {
    return this.files.has(this.norm(absPath))
  }
  remove(root: string, rel: string): void {
    this.files.delete(this.norm(`${root}/${rel}`))
  }
  async walkFiles(root: string): Promise<string[]> {
    if (this.failWalk) throw new Error('EACCES: permission denied')
    if (this.rootUnreadable && this.norm(root) === this.norm(ROOT)) throw new Error('EACCES: permission denied')
    const prefix = this.norm(root).replace(/\/$/, '') + '/'
    return [...this.files.keys()].filter((k) => k.startsWith(prefix))
  }
  async readFile(absPath: string): Promise<Uint8Array> {
    this.readFileCalls++
    const data = this.files.get(this.norm(absPath))
    if (data === undefined) throw new Error(`ENOENT ${absPath}`)
    return new Uint8Array(data)
  }
  async writeFileAtomic(absPath: string, content: string): Promise<void> {
    this.files.set(this.norm(absPath), Buffer.from(content, 'utf8'))
  }
  // 内容派生 mtime（内容变 → mtime 变），模拟真实 fs 写后 mtime 更新
  stat(absPath: string): { mtimeMs: number; size: number } {
    const data = this.files.get(this.norm(absPath))
    if (data === undefined) throw new Error(`ENOENT stat ${absPath}`)
    let h = 2166136261
    for (let i = 0; i < data.length; i++) {
      h ^= data[i]!
      h = Math.imul(h, 16777619) >>> 0
    }
    return { mtimeMs: h, size: data.length }
  }
  lstat(absPath: string): { isFile(): boolean; isSymbolicLink(): boolean } {
    const exists = this.files.has(this.norm(absPath))
    return { isFile: () => exists, isSymbolicLink: () => false }
  }
  readdir(dir: string): string[] {
    if (this.rootUnreadable && this.norm(dir) === this.norm(ROOT)) throw new Error('EACCES: permission denied')
    const prefix = this.norm(dir).replace(/\/$/, '') + '/'
    const names = new Set<string>()
    for (const k of this.files.keys()) {
      if (!k.startsWith(prefix)) continue
      const rest = k.slice(prefix.length)
      const slash = rest.indexOf('/')
      names.add(slash === -1 ? rest : rest.slice(0, slash))
    }
    return [...names]
  }
}

/** 模拟「读取期间被改」：目标文件在读到时同步写入新内容并返回旧字节（读后 stat ≠ 读前）。 */
class TearOnReadFs extends MemFs {
  tearRel: string | null = null
  tearContent = ''
  async readFile(absPath: string): Promise<Uint8Array> {
    if (this.tearRel !== null && this.norm(absPath) === this.norm(`${ROOT}/${this.tearRel}`)) {
      const stale = await super.readFile(absPath) // 先取旧字节
      this.put(ROOT, this.tearRel, this.tearContent) // 写盘新内容（stat 随内容变）
      this.tearRel = null
      return stale // 返回旧快照字节：模拟「读取启动时锁定的旧内容」
    }
    return super.readFile(absPath)
  }
}

const SID = 'sid-test'
const DATA = '/virtual-data'
const ROOT = `${DATA}/ext-sessions/${SID}/artifacts`

describe('FileArtifactProvider（内存 fs）', () => {
  it('基线前静默、基线后 discovered / changed / reconfigured / removed', async () => {
    const fs = new MemFs()
    const provider = new FileArtifactProvider({ dataDir: DATA, fs })
    const changes: Array<{ artifactId: string; cause: string }> = []
    provider.invalidation.subscribe((inv) => changes.push({ artifactId: inv.artifactId, cause: inv.cause }))

    // baseline activation (empty)
    expect(await provider.list(SID)).toEqual([])

    fs.put(ROOT, 'index.html', '<html><body><button id="cta">立即预约</button></body></html>')
    fs.put(ROOT, 'scratch.txt', 'ignored')
    const r1 = await provider.reconcile(SID)
    expect(r1.status).toBe('complete')
    if (r1.status !== 'complete') return
    expect(r1.changes.map((c) => c.cause)).toEqual(['discovered'])
    expect(r1.changes[0]!.artifactId).toBe(`${SID}/index.html`)
    expect(changes).toHaveLength(1)

    const list = await provider.list(SID)
    expect(list).toHaveLength(1)
    expect(list[0]!.kind).toBe('html')
    expect(list[0]!.format).toBe('html')
    expect(list[0]!.revision).toBeTruthy()

    // same content → no change
    const r2 = await provider.reconcile(SID)
    expect(r2).toEqual({ status: 'complete', changes: [] })

    // content change → changed
    fs.put(ROOT, 'index.html', '<html><body><button id="cta">立即预约!</button></body></html>')
    const r3 = await provider.reconcile(SID)
    if (r3.status !== 'complete') throw new Error('unexpected error')
    expect(r3.changes.map((c) => c.cause)).toEqual(['changed'])

    // manifest → reconfigured
    const written = await provider.persistManifest(SID, 'index.html', {
      schemaVersion: 1,
      kind: 'deck',
      format: 'html',
      target: 'phone',
      entry: 'index.html',
    })
    expect(written?.kind).toBe('deck')
    const r4 = await provider.reconcile(SID)
    if (r4.status !== 'complete') throw new Error('unexpected error')
    expect(r4.changes.map((c) => c.cause)).toEqual(['reconfigured'])
    const afterManifest = await provider.list(SID)
    expect(afterManifest[0]!.target).toBe('phone')

    // remove → removed
    fs.remove(ROOT, 'index.html')
    const r5 = await provider.reconcile(SID)
    if (r5.status !== 'complete') throw new Error('unexpected error')
    expect(r5.changes.map((c) => c.cause)).toEqual(['removed'])
  })

  it('非法 / 损坏 sidecar 回退推断；reconcile 错误显式返回并清空诊断', async () => {
    const fs = new MemFs()
    const provider = new FileArtifactProvider({ dataDir: DATA, fs })
    await provider.list(SID)
    fs.put(ROOT, 'index.html', '<p>x</p>')
    fs.put(ROOT, 'index.html.artifact.json', '{bad json')
    const list = await provider.list(SID)
    expect(list[0]!.kind).toBe('html')

    fs.failWalk = true
    const err = await provider.reconcile(SID)
    expect(err.status).toBe('error')
    if (err.status === 'error') expect(err.error.code).toBe('artifact_scan_failed')
    const reg = new ArtifactProviderRegistry()
    reg.registerProvider(provider)
    const listed = await reg.listAll(SID)
    expect(listed.diagnostics.some((d) => d.providerId === 'file' && d.reconcileError?.code === 'artifact_scan_failed')).toBe(true)
    fs.failWalk = false
    await provider.reconcile(SID)
    expect(provider.getReconcileError()).toBeUndefined()
  })

  it('revision 只由内容派生（同内容重复扫描字符串相同）', async () => {
    const fs = new MemFs()
    const provider = new FileArtifactProvider({ dataDir: DATA, fs })
    await provider.list(SID)
    fs.put(ROOT, 'site/index.html', '<p>a</p>')
    const a = await provider.reconcile(SID)
    if (a.status !== 'complete' || a.changes.length !== 1) throw new Error('expected discovered')
    const rev1 = a.changes[0]!.revision
    const list1 = await provider.list(SID)
    expect(list1[0]!.revision).toBe(rev1)
    fs.put(ROOT, 'site/style.css', 'body{}')
    const b = await provider.reconcile(SID)
    if (b.status !== 'complete') throw new Error('unexpected')
    // 目录约定：supportingFiles = 目录全文件，但 style.css 在基线扫描时不存在；
    // 加入后被目录归属（新文件属于已有入口）→ revision 变化（changed）
    expect(b.changes.some((c) => c.cause === 'changed' || c.cause === 'discovered')).toBe(true)
  })

  it('A1 stat 一致时复用缓存摘要（零重读）；内容变化仍重读并产出新 revision', async () => {
    const fs = new MemFs()
    const provider = new FileArtifactProvider({ dataDir: DATA, fs })
    fs.put(ROOT, 'index.html', '<p>v1</p>')
    await provider.list(SID)
    expect(fs.readFileCalls).toBe(1)

    // 树未变：连续 reconcile / list 均零重读（stat 全命中），revision 与首轮逐字节一致
    const r1 = await provider.reconcile(SID)
    expect(r1).toEqual({ status: 'complete', changes: [] })
    expect(fs.readFileCalls).toBe(1)
    const l1 = await provider.list(SID)
    expect(fs.readFileCalls).toBe(1)
    expect(l1[0]!.revision).toBe((await provider.revisionOf({ sessionId: SID, providerId: 'file', artifactId: `${SID}/index.html` })))

    // 内容变化（mtime/size 随内容变）→ 缓存失效 → 重读重算 → changed
    fs.put(ROOT, 'index.html', '<p>v2</p>')
    const r2 = await provider.reconcile(SID)
    if (r2.status !== 'complete') throw new Error('unexpected error')
    expect(r2.changes.map((c) => c.cause)).toEqual(['changed'])
    expect(fs.readFileCalls).toBe(2)
    const l2 = await provider.list(SID)
    expect(l2[0]!.revision).not.toBe(l1[0]!.revision)
  })

  it('A1 读取期间文件被改（撕裂）：本次结果不缓存，下轮重算检出', async () => {
    const fs = new TearOnReadFs()
    const provider = new FileArtifactProvider({ dataDir: DATA, fs })
    fs.put(ROOT, 'index.html', '<p>v1</p>')
    fs.tearRel = 'index.html'
    fs.tearContent = '<p>v2</p>'
    await provider.list(SID) // 首轮触发撕裂 hook：读到 v1 旧字节、盘上已是 v2（不缓存）

    // 撕裂结果未常驻：下一轮扫描不走缓存，读到盘上 v2 → changed（若无二次校验，
    // 撕裂轮会把旧内容 digest 绑到新 stat 上，本轮将被错误命中为无变化）
    const r = await provider.reconcile(SID)
    if (r.status !== 'complete') throw new Error('unexpected error')
    expect(r.changes.map((c) => c.cause)).toEqual(['changed'])

    // 撕裂后正常轮：stat 稳定 → 缓存恢复命中（零重读）
    expect(fs.readFileCalls).toBe(2)
    const r2 = await provider.reconcile(SID)
    expect(r2).toEqual({ status: 'complete', changes: [] })
    expect(fs.readFileCalls).toBe(2)
  })

  it('外部改坏 sidecar 后 list 立即退化推断（A1 路径：stat 变 → 重读重算）', async () => {
    const fs = new MemFs()
    const provider = new FileArtifactProvider({ dataDir: DATA, fs })
    const manifest = JSON.stringify({ schemaVersion: 1, kind: 'deck', format: 'html', entry: 'index.html' })
    fs.put(ROOT, 'index.html', '<p>a</p>')
    fs.put(ROOT, 'index.html.artifact.json', manifest)
    await provider.reconcile(SID)

    // A1 命中：文件未变时 list 不重读支撑文件（只读 sidecar 做 manifest 发现，每次 +1；否则 +2）
    expect((await provider.list(SID))[0]!.kind).toBe('deck')
    const calls = fs.readFileCalls
    expect((await provider.list(SID))[0]!.kind).toBe('deck')
    expect(fs.readFileCalls).toBe(calls + 1)

    // 外部把 sidecar 写成非法 JSON → stat 变 → 下一次 list 即检出，退回推断 kind=html
    fs.put(ROOT, 'index.html.artifact.json', '{bad json')
    expect((await provider.list(SID))[0]!.kind).toBe('html')

    // 外部修回合法 sidecar → 再下一次 list 恢复 deck（双向检出）
    fs.put(ROOT, 'index.html.artifact.json', manifest)
    expect((await provider.list(SID))[0]!.kind).toBe('deck')
  })

  it('根目录不可读时 list/revisionOf 报错，diagnostics 落 artifact_list_failed', async () => {
    const fs = new MemFs()
    const provider = new FileArtifactProvider({ dataDir: DATA, fs })
    fs.put(ROOT, 'index.html', '<p>a</p>')
    await provider.reconcile(SID)
    expect((await provider.list(SID))[0]!.kind).toBe('html')

    // chmod 根 0o000：list 走 walkFiles 自然报错（无任何快照短路）
    fs.rootUnreadable = true
    const listErr = await provider.list(SID).catch((e: Error) => e)
    expect(listErr).toBeInstanceOf(Error)
    expect((listErr as Error).message).toBe('EACCES: permission denied')
    await expect(provider.revisionOf({ sessionId: SID, providerId: 'file', artifactId: `${SID}/index.html` })).rejects.toThrow(
      'EACCES: permission denied',
    )

    // registry 聚合（CM9 渲染侧 unknown 分组前提）：diagnostics 落 artifact_list_failed
    const reg = new ArtifactProviderRegistry()
    reg.registerProvider(provider)
    const listed = await reg.listAll(SID)
    expect(listed.artifacts).toEqual([])
    expect(listed.diagnostics.some((d) => d.providerId === 'file' && d.reconcileError?.code === 'artifact_list_failed')).toBe(true)

    // 恢复可读 → list 恢复正常
    fs.rootUnreadable = false
    expect(await provider.list(SID)).toHaveLength(1)
  })

  it('外部写文件后 list 立即可见新文件与新 revision（A1 路径，无常驻快照）', async () => {
    const fs = new MemFs()
    const provider = new FileArtifactProvider({ dataDir: DATA, fs })
    fs.put(ROOT, 'index.html', '<p>v1</p>')
    await provider.reconcile(SID)
    const rev1 = (await provider.list(SID))[0]!.revision

    // 外部直接改内容文件（不经 provider/reconcile）：list 立即重读出新 revision
    fs.put(ROOT, 'index.html', '<p>v2</p>')
    const l2 = await provider.list(SID)
    expect(l2[0]!.revision).not.toBe(rev1)

    // 外部新增文件：list 立即可见（目录归属变更 → 新文件入目录摘要）
    fs.put(ROOT, 'extra.html', '<p>extra</p>')
    expect((await provider.list(SID)).some((a) => a.artifactId.endsWith('extra.html'))).toBe(true)
  })

  it('A13 releaseSession：scanCache/baselines/reconcileErrors 全清，后续 list/reconcile 语义不变（基线重建静默）', async () => {
    const fs = new MemFs()
    const provider = new FileArtifactProvider({ dataDir: DATA, fs })
    fs.put(ROOT, 'index.html', '<p>v1</p>')
    const rev1 = (await provider.list(SID))[0]!.revision
    expect(fs.readFileCalls).toBe(1)
    provider.releaseSession(SID)
    // scanCache 已清：重新读盘一次，内容未变 → revision 逐字节一致
    expect((await provider.list(SID))[0]!.revision).toBe(rev1)
    expect(fs.readFileCalls).toBe(2)
    // baselines 已清：下次 reconcile 重建基线静默（无 discovered 假阳性）
    expect(await provider.reconcile(SID)).toEqual({ status: 'complete', changes: [] })
    // reconcile 错误随回收清除
    fs.rootUnreadable = true
    await provider.reconcile(SID)
    expect(provider.getReconcileError(SID)).toBeDefined()
    fs.rootUnreadable = false
    provider.releaseSession(SID)
    expect(provider.getReconcileError(SID)).toBeUndefined()
  })
})


// ── coverage: read / normalizeEntryCase / relativeEntryOf / persistManifest / manifestOf / defaultFs ──
class SymlinkFs extends MemFs {
  links = new Set<string>()
  override lstat(absPath: string): { isFile(): boolean; isSymbolicLink(): boolean } {
    const st = super.lstat(absPath)
    return { isFile: () => st.isFile(), isSymbolicLink: () => this.links.has(this.norm(absPath)) }
  }
}

class NonFileLstatFs extends MemFs {
  nonFiles = new Set<string>()
  override lstat(absPath: string): { isFile(): boolean; isSymbolicLink(): boolean } {
    const st = super.lstat(absPath)
    return { isFile: () => (this.nonFiles.has(this.norm(absPath)) ? false : st.isFile()), isSymbolicLink: () => false }
  }
}

class ThrowLstatFs extends MemFs {
  throwSuffix: string | null = null
  override lstat(absPath: string): { isFile(): boolean; isSymbolicLink(): boolean } {
    if (this.throwSuffix !== null && this.norm(absPath).endsWith(this.throwSuffix)) throw new Error('EIO')
    return super.lstat(absPath)
  }
}

class ThrowReadFs extends MemFs {
  override async readFile(absPath: string): Promise<Uint8Array> {
    throw new Error(`read fail ${absPath}`)
  }
}

class ManifestReadThrowFs extends MemFs {
  override async readFile(absPath: string): Promise<Uint8Array> {
    if (this.norm(absPath).includes('.artifact.json')) throw new Error('EIO sidecar read')
    return super.readFile(absPath)
  }
}

describe('FileArtifactProvider read / 归一 / 路径推导 / manifest sidecar', () => {
  it('read：非 file provider / artifactId 缺前缀 / 越界 rel / 文件不存在 → null；成功按扩展名给 contentType', async () => {
    const fs = new MemFs()
    const provider = new FileArtifactProvider({ dataDir: DATA, fs })
    fs.put(ROOT, 'index.html', '<html>ok</html>')
    fs.put(ROOT, 'README', 'no-ext')
    fs.put(ROOT, 'data.xyz', 'unknown-ext')

    expect(await provider.read({ sessionId: SID, providerId: 'plan-document' as never, artifactId: `${SID}/index.html` })).toBeNull()
    expect(await provider.read({ sessionId: SID, providerId: 'file', artifactId: 'index.html' })).toBeNull()
    expect(await provider.read({ sessionId: SID, providerId: 'file', artifactId: `${SID}/../evil.html` })).toBeNull()
    expect(await provider.read({ sessionId: SID, providerId: 'file', artifactId: `${SID}/missing.html` })).toBeNull()

    const html = await provider.read({ sessionId: SID, providerId: 'file', artifactId: `${SID}/index.html` })
    expect(html?.contentType).toBe('text/html; charset=utf-8')
    expect(Buffer.from(html!.bytes).toString('utf8')).toContain('ok')

    const noExt = await provider.read({ sessionId: SID, providerId: 'file', artifactId: `${SID}/README` })
    expect(noExt?.contentType).toBe('application/octet-stream')
    const unknownExt = await provider.read({ sessionId: SID, providerId: 'file', artifactId: `${SID}/data.xyz` })
    expect(unknownExt?.contentType).toBe('application/octet-stream')
  })

  it('read：非常规文件 / symlink 段 / 读失败 → null（防御面）', async () => {
    const nonFileFs = new NonFileLstatFs()
    const p1 = new FileArtifactProvider({ dataDir: DATA, fs: nonFileFs })
    nonFileFs.put(ROOT, 'index.html', '<html>x</html>')
    nonFileFs.nonFiles.add(`${ROOT}/index.html`)
    expect(await p1.read({ sessionId: SID, providerId: 'file', artifactId: `${SID}/index.html` })).toBeNull()

    const linkFs = new SymlinkFs()
    const p2 = new FileArtifactProvider({ dataDir: DATA, fs: linkFs })
    linkFs.put(ROOT, 'dir/index.html', '<html>x</html>')
    linkFs.links.add(`${ROOT}/dir`)
    expect(await p2.read({ sessionId: SID, providerId: 'file', artifactId: `${SID}/dir/index.html` })).toBeNull()

    const throwFs = new ThrowReadFs()
    const p3 = new FileArtifactProvider({ dataDir: DATA, fs: throwFs })
    throwFs.put(ROOT, 'index.html', '<html>x</html>')
    expect(await p3.read({ sessionId: SID, providerId: 'file', artifactId: `${SID}/index.html` })).toBeNull()

    // 逐段 lstat 抛错（路径不可访问）→ safeSegments 捕获返回不可用 → null
    const throwLstatFs = new ThrowLstatFs()
    const p4 = new FileArtifactProvider({ dataDir: DATA, fs: throwLstatFs })
    throwLstatFs.put(ROOT, 'index.html', '<html>x</html>')
    throwLstatFs.throwSuffix = 'index.html'
    expect(await p4.read({ sessionId: SID, providerId: 'file', artifactId: `${SID}/index.html` })).toBeNull()
  })

  it('normalizeEntryCase：精确命中 / 大小写不敏感唯一命中 / 多义 null / 非法 rel null / 目录不可读 null / lstat 抛错过滤', () => {
    const fs = new MemFs()
    const provider = new FileArtifactProvider({ dataDir: DATA, fs })
    fs.put(ROOT, 'Index.HTML', '<html>x</html>')
    fs.put(ROOT, 'sub/File.css', 'x')
    fs.put(ROOT, 'Amb.html', 'a')
    fs.put(ROOT, 'amb.html', 'b')

    expect(provider.normalizeEntryCase(SID, '../x')).toBeNull()
    expect(provider.normalizeEntryCase(SID, '')).toBeNull()
    expect(provider.normalizeEntryCase(SID, 'Index.HTML')).toBe('Index.HTML')
    expect(provider.normalizeEntryCase(SID, 'index.html')).toBe('Index.HTML')
    expect(provider.normalizeEntryCase(SID, 'sub/file.css')).toBe('sub/File.css')
    expect(provider.normalizeEntryCase(SID, 'AMB.html')).toBeNull()
    expect(provider.normalizeEntryCase(SID, 'missing.html')).toBeNull()

    const unreadable = new MemFs()
    unreadable.put(ROOT, 'Index.HTML', 'x')
    unreadable.rootUnreadable = true
    const pUnreadable = new FileArtifactProvider({ dataDir: DATA, fs: unreadable })
    expect(pUnreadable.normalizeEntryCase(SID, 'index.html')).toBeNull()

    const throwLstat = new ThrowLstatFs()
    throwLstat.put(ROOT, 'Index.HTML', 'x')
    throwLstat.throwSuffix = 'Index.HTML'
    const pThrow = new FileArtifactProvider({ dataDir: DATA, fs: throwLstat })
    expect(pThrow.normalizeEntryCase(SID, 'index.html')).toBeNull()
  })

  it('relativeEntryOf：相对 / 树下绝对 / 树外绝对 / 非法相对', () => {
    const fs = new MemFs()
    const provider = new FileArtifactProvider({ dataDir: DATA, fs })
    expect(provider.relativeEntryOf(SID, 'index.html')).toBe('index.html')
    expect(provider.relativeEntryOf(SID, 'sub/a.css')).toBe('sub/a.css')
    expect(provider.relativeEntryOf(SID, pathJoin(ROOT, 'index.html'))).toBe('index.html')
    expect(provider.relativeEntryOf(SID, '/etc/passwd')).toBeNull()
    expect(provider.relativeEntryOf(SID, '../evil')).toBeNull()
  })

  it('persistManifest：非法 entry / symlink 段 → null；成功写 sidecar 并返回 ref；manifestOf 读回/缺失/损坏', async () => {
    const fs = new MemFs()
    const provider = new FileArtifactProvider({ dataDir: DATA, fs })
    fs.put(ROOT, 'index.html', '<html>ok</html>')
    expect(await provider.persistManifest(SID, '../evil', {})).toBeNull()

    const linkFs = new SymlinkFs()
    const pLink = new FileArtifactProvider({ dataDir: DATA, fs: linkFs })
    linkFs.put(ROOT, 'index.html', '<html>ok</html>')
    linkFs.links.add(`${ROOT}/index.html`)
    expect(await pLink.persistManifest(SID, 'index.html', { schemaVersion: 1, kind: 'html', entry: 'index.html' })).toBeNull()

    const manifest = { schemaVersion: 1 as const, kind: 'html' as const, entry: 'index.html', title: 'T' }
    const ref = await provider.persistManifest(SID, 'index.html', manifest)
    expect(ref).toMatchObject({ providerId: 'file', artifactId: `${SID}/index.html`, kind: 'html' })
    expect(await provider.manifestOf(SID, 'index.html')).toEqual(manifest)
    expect(await provider.manifestOf(SID, '../evil')).toBeNull()
    expect(await provider.manifestOf(SID, 'other.html')).toBeNull()

    // 损坏 sidecar → manifestOf 返回 null（不抛）
    const sidecarKey = [...fs.files.keys()].find((k) => k.includes('index.html') && k.endsWith('.json') && k !== `${ROOT}/index.html`)!
    expect(sidecarKey).toBeDefined()
    fs.files.set(sidecarKey, Buffer.from('{broken', 'utf8'))
    expect(await provider.manifestOf(SID, 'index.html')).toBeNull()
  })

  it('manifestOf：sidecar 读取抛错 → null（不抛）', async () => {
    const fs = new ManifestReadThrowFs()
    const provider = new FileArtifactProvider({ dataDir: DATA, fs })
    fs.put(ROOT, 'index.html', '<html>x</html>')
    fs.put(ROOT, 'index.html.artifact.json', JSON.stringify({ schemaVersion: 1, kind: 'html', entry: 'index.html' }))
    expect(await provider.manifestOf(SID, 'index.html')).toBeNull()
  })

  it('entryExists：非法 rel false；合法按存在性返回', async () => {
    const fs = new MemFs()
    const provider = new FileArtifactProvider({ dataDir: DATA, fs })
    fs.put(ROOT, 'index.html', 'x')
    expect(await provider.entryExists(SID, '../evil')).toBe(false)
    expect(await provider.entryExists(SID, 'index.html')).toBe(true)
    expect(await provider.entryExists(SID, 'missing.html')).toBe(false)
  })

  it('invalidation 订阅者抛错被隔离，后续监听者仍收到；resetBaseline 重建静默', async () => {
    const fs = new MemFs()
    const provider = new FileArtifactProvider({ dataDir: DATA, fs })
    fs.put(ROOT, 'index.html', '<p>v1</p>')
    await provider.list(SID)
    const seen: string[] = []
    provider.invalidation.subscribe(() => {
      throw new Error('listener boom')
    })
    provider.invalidation.subscribe((inv) => seen.push(inv.artifactId))
    let offCalls = 0
    const off = provider.invalidation.subscribe(() => offCalls++)
    off()
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    try {
      fs.put(ROOT, 'index.html', '<p>v2</p>')
      const res = await provider.reconcile(SID)
      expect(res.status).toBe('complete')
      expect(seen).toEqual([`${SID}/index.html`])
      expect(offCalls).toBe(0)
      expect(warnSpy).toHaveBeenCalled()

      // resetBaseline：下一次 reconcile 重建基线静默（无变化上报）
      provider.resetBaseline(SID)
      fs.put(ROOT, 'index.html', '<p>v3</p>')
      expect(await provider.reconcile(SID)).toEqual({ status: 'complete', changes: [] })
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('默认 fs（真实磁盘 mkdtemp）：walk / read / normalize / persist / manifestOf 全通路', async () => {
    const tmp = mkdtempSync(pathJoin(tmpdir(), 'taiji-artifact-provider-'))
    try {
      const root = getSessionArtifactsDir(SID, tmp)
      mkdirSync(pathJoin(root, 'assets'), { recursive: true })
      writeFileSync(pathJoin(root, 'Index.html'), '<html><body>hi</body></html>', 'utf8')
      writeFileSync(pathJoin(root, 'assets', 'app.css'), 'body{}', 'utf8')
      symlinkSync(pathJoin(root, 'Index.html'), pathJoin(root, 'link.html'))

      const provider = new FileArtifactProvider({ dataDir: tmp })
      // 不存在的 artifacts 根（新会话）：walkFiles 返回空而非抛错
      expect(await provider.list('sid-empty')).toEqual([])
      expect(provider.normalizeEntryCase(SID, 'index.html')).toBe('Index.html')
      expect(provider.normalizeEntryCase(SID, 'assets/app.css')).toBe('assets/app.css')

      const refs = await provider.list(SID)
      const ids = refs.map((r) => r.artifactId)
      expect(ids).toContain(`${SID}/Index.html`)
      expect(ids).not.toContain(`${SID}/link.html`)

      const read = await provider.read({ sessionId: SID, providerId: 'file', artifactId: `${SID}/Index.html` })
      expect(read?.contentType).toBe('text/html; charset=utf-8')
      expect(Buffer.from(read!.bytes).toString('utf8')).toContain('hi')

      expect(await provider.entryExists(SID, 'assets/app.css')).toBe(true)
      const ref = await provider.persistManifest(SID, 'Index.html', {
        schemaVersion: 1,
        kind: 'html',
        entry: 'Index.html',
        title: '标题',
      })
      expect(ref).toMatchObject({ artifactId: `${SID}/Index.html`, kind: 'html', title: '标题' })
      expect(await provider.manifestOf(SID, 'Index.html')).toEqual({
        schemaVersion: 1,
        kind: 'html',
        entry: 'Index.html',
        title: '标题',
      })
    } finally {
      rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})


describe('ArtifactProviderRegistry（register / listAll 聚合 / invalidation / dispose）', () => {
  function makeProvider(id: string, overrides: Record<string, unknown> = {}) {
    let listener: ((inv: unknown) => void) | undefined
    const unsub = vi.fn()
    const provider = {
      id,
      invalidation: {
        subscribe: vi.fn((l: (inv: unknown) => void) => {
          listener = l
          return unsub
        }),
      },
      list: vi.fn(async () => [{ sessionId: SID, providerId: id, artifactId: `${SID}/index.html`, kind: 'html', revision: 'r1' }]),
      read: vi.fn(async () => ({ bytes: new Uint8Array([1, 2]), contentType: 'text/html' })),
      revisionOf: vi.fn(async () => 'rev-1'),
      ...overrides,
    }
    return {
      provider: provider as never,
      raw: provider,
      unsub,
      fireInvalidation: (inv: unknown) => listener?.(inv),
    }
  }

  it('register / listAll：成功聚合 artifacts；provider 失败落 failedProviderIds + artifact_list_failed 诊断', async () => {
    const registry = new ArtifactProviderRegistry()
    const a = makeProvider('file')
    const b = makeProvider('plan-document', {
      list: vi.fn(async () => {
        throw new Error('provider disk offline')
      }),
      getReconcileError: () => ({ code: 'artifact_scan_failed', message: 'scan', recover: 'retry' }),
    })
    registry.registerProvider(a.provider)
    registry.registerProvider(b.provider)
    expect(registry.getProvider('file' as never)).toBe(a.provider)

    const res = await registry.listAll(SID)
    expect(res.artifacts).toHaveLength(1)
    expect(res.artifacts[0]!.providerId).toBe('file')
    expect([...res.failedProviderIds]).toEqual(['plan-document'])
    const diagCodes = res.diagnostics.map((d) => `${d.providerId}:${d.reconcileError?.code}`)
    expect(diagCodes).toContain('plan-document:artifact_list_failed')
    expect(diagCodes).toContain('plan-document:artifact_scan_failed')
    expect(res.diagnostics.find((d) => d.reconcileError?.code === 'artifact_list_failed')?.reconcileError?.message).toContain('disk offline')

    // read / revisionOf 委托到 provider；未知 provider 返回空值
    const key = { sessionId: SID, providerId: 'file' as never, artifactId: `${SID}/index.html` }
    expect((await registry.read(key))?.contentType).toBe('text/html')
    expect(await registry.revisionOf(key)).toBe('rev-1')
    expect(await registry.read({ ...key, providerId: 'missing' as never })).toBeNull()
    expect(await registry.revisionOf({ ...key, providerId: 'missing' as never })).toBe('')
  })

  it('重复注册同 id：替换旧 provider 并先退订旧 invalidation（warn 留痕）', () => {
    const registry = new ArtifactProviderRegistry()
    const first = makeProvider('file')
    const second = makeProvider('file')
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    try {
      registry.registerProvider(first.provider)
      registry.registerProvider(second.provider)
      expect(first.unsub).toHaveBeenCalledTimes(1)
      expect(registry.getProvider('file' as never)).toBe(second.provider)
      expect(warnSpy).toHaveBeenCalled()
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('onInvalidation：转发 provider 失效；监听者抛错隔离；退订后不再收到', () => {
    const registry = new ArtifactProviderRegistry()
    const p = makeProvider('file')
    registry.registerProvider(p.provider)
    const seen: string[] = []
    const throwSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    try {
      const offBad = registry.onInvalidation(() => {
        throw new Error('bad listener')
      })
      const offGood = registry.onInvalidation((inv) => {
        seen.push((inv as { artifactId: string }).artifactId)
      })
      p.fireInvalidation({ sessionId: SID, providerId: 'file', artifactId: `${SID}/index.html`, cause: 'changed' })
      expect(seen).toEqual([`${SID}/index.html`])
      expect(throwSpy).toHaveBeenCalled()
      offBad()
      offGood()
      p.fireInvalidation({ sessionId: SID, providerId: 'file', artifactId: `${SID}/other.html`, cause: 'changed' })
      expect(seen).toEqual([`${SID}/index.html`])
    } finally {
      throwSpy.mockRestore()
    }
  })

  it('dispose：退订全部 provider 并清空注册表（read/revisionOf 回落空值）', async () => {
    const registry = new ArtifactProviderRegistry()
    const p = makeProvider('file')
    registry.registerProvider(p.provider)
    registry.dispose()
    expect(p.unsub).toHaveBeenCalledTimes(1)
    expect(registry.getProvider('file' as never)).toBeUndefined()
    const key = { sessionId: SID, providerId: 'file' as never, artifactId: `${SID}/index.html` }
    expect(await registry.read(key)).toBeNull()
    expect(await registry.revisionOf(key)).toBe('')
  })
})
