import { describe, it, expect, vi } from 'vitest'
import { FileArtifactProvider, type ArtifactProviderFs } from '../services/artifact/providers/file-artifact-provider'
import { ArtifactProviderRegistry } from '../services/artifact/artifact-provider-registry'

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
    fs.put(ROOT, 'index.html', '<p>x</p>')
    fs.put(ROOT, 'index.html.artifact.json', '{bad json')
    // 首次 list 无快照仍全扫描：损坏 sidecar 回退推断 kind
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

  it('A14 list 快照复用：无边沿时零扫描；reconcile/写入/reset/错误后失效重扫', async () => {
    const fs = new MemFs()
    const provider = new FileArtifactProvider({ dataDir: DATA, fs })
    fs.put(ROOT, 'index.html', '<p>a</p>')
    const walkSpy = vi.spyOn(fs, 'walkFiles')

    await provider.reconcile(SID)
    expect(walkSpy).toHaveBeenCalledTimes(1)
    const l1 = await provider.list(SID)
    const l2 = await provider.list(SID)
    expect(walkSpy).toHaveBeenCalledTimes(1) // 快照直出，零 scan
    expect(l2).toEqual(l1)

    // persistManifest 写入事件置脏 → 写后 scan 刷新快照 → 后续 list 零扫描
    await provider.persistManifest(SID, 'index.html', {
      schemaVersion: 1,
      kind: 'deck',
      format: 'html',
      entry: 'index.html',
    })
    expect(walkSpy).toHaveBeenCalledTimes(2)
    const l3 = await provider.list(SID)
    expect(walkSpy).toHaveBeenCalledTimes(2)
    expect(l3[0]!.kind).toBe('deck')

    // resetBaseline：快照失效 → list 重扫并重建基线
    provider.resetBaseline(SID)
    await provider.list(SID)
    expect(walkSpy).toHaveBeenCalledTimes(3)

    // reconcile error → 旧快照不可信：list 重扫（仍失败则显式上抛，与无快照时一致）
    fs.failWalk = true
    const err = await provider.reconcile(SID)
    expect(err.status).toBe('error')
    await expect(provider.list(SID)).rejects.toThrow()
    fs.failWalk = false
    const l4 = await provider.list(SID)
    // failWalk 期间两次抛错调用也被 spy 计数：reconcile(error) + list(reject)
    expect(walkSpy).toHaveBeenCalledTimes(6)
    expect(l4).toHaveLength(1)

    // 外部进程不经 provider 改文件：无边沿的 list 维持快照语义，下次 reconcile 边沿兜底
    fs.put(ROOT, 'late.html', '<p>late</p>')
    expect((await provider.list(SID)).some((a) => a.artifactId.endsWith('late.html'))).toBe(false)
    await provider.reconcile(SID)
    expect((await provider.list(SID)).some((a) => a.artifactId.endsWith('late.html'))).toBe(true)
    expect(walkSpy).toHaveBeenCalledTimes(7)
  })

  it('A14 精化（AR1）：外部改坏 sidecar 后 list 立即退化推断；正常路径 sidecar stat 不触发重扫', async () => {
    const fs = new MemFs()
    const provider = new FileArtifactProvider({ dataDir: DATA, fs })
    const manifest = JSON.stringify({ schemaVersion: 1, kind: 'deck', format: 'html', entry: 'index.html' })
    fs.put(ROOT, 'index.html', '<p>a</p>')
    fs.put(ROOT, 'index.html.artifact.json', manifest)
    await provider.reconcile(SID)
    const walkSpy = vi.spyOn(fs, 'walkFiles')

    // 正常路径：sidecar stat 稳定 → 快照命中零扫描（sidecar 校验只 stat，不回到全量扫描）
    expect((await provider.list(SID))[0]!.kind).toBe('deck')
    expect((await provider.list(SID))[0]!.kind).toBe('deck')
    expect(walkSpy).toHaveBeenCalledTimes(0)

    // 外部把 sidecar 写成非法 JSON → stat 变 → 下一次 list 即检出，退回推断 kind=html
    fs.put(ROOT, 'index.html.artifact.json', '{bad json')
    const l2 = await provider.list(SID)
    expect(walkSpy).toHaveBeenCalledTimes(1)
    expect(l2[0]!.kind).toBe('html')

    // 外部修回合法 sidecar → 再下一次 list 恢复 deck（漂移检出双向）
    fs.put(ROOT, 'index.html.artifact.json', manifest)
    const l3 = await provider.list(SID)
    expect(walkSpy).toHaveBeenCalledTimes(2)
    expect(l3[0]!.kind).toBe('deck')
  })

  it('A14 精化二（CM9）：根目录不可读时 list 不命中快照而报错（与无快照行为一致，diagnostics 落 artifact_list_failed）', async () => {
    const fs = new MemFs()
    const provider = new FileArtifactProvider({ dataDir: DATA, fs })
    fs.put(ROOT, 'index.html', '<p>a</p>')
    await provider.reconcile(SID)
    expect((await provider.list(SID))[0]!.kind).toBe('html')

    // chmod 根 0o000：即使快照存在也不得命中——走 scan 路径报错
    fs.rootUnreadable = true
    const snapErr = await provider.list(SID).catch((e: Error) => e)
    expect(snapErr).toBeInstanceOf(Error)
    expect((snapErr as Error).message).toBe('EACCES: permission denied')

    // 与无快照行为逐字一致：全新实例从未建过快照，同样报错
    const freshFs = new MemFs()
    freshFs.put(ROOT, 'index.html', '<p>a</p>')
    freshFs.rootUnreadable = true
    const freshProvider = new FileArtifactProvider({ dataDir: DATA, fs: freshFs })
    const noSnapErr = await freshProvider.list(SID).catch((e: Error) => e)
    expect(noSnapErr).toBeInstanceOf(Error)
    expect((noSnapErr as Error).message).toBe((snapErr as Error).message)

    // revisionOf 同路径同样报错
    await expect(provider.revisionOf({ sessionId: SID, providerId: 'file', artifactId: `${SID}/index.html` })).rejects.toThrow(
      'EACCES: permission denied',
    )

    // registry 聚合（CM9 渲染侧 unknown 分组前提）：diagnostics 落 artifact_list_failed
    const reg = new ArtifactProviderRegistry()
    reg.registerProvider(provider)
    const listed = await reg.listAll(SID)
    expect(listed.artifacts).toEqual([])
    expect(listed.diagnostics.some((d) => d.providerId === 'file' && d.reconcileError?.code === 'artifact_list_failed')).toBe(true)

    // 恢复可读 → 重扫成功（脏标记已置，快照重新建立）
    fs.rootUnreadable = false
    const back = await provider.list(SID)
    expect(back).toHaveLength(1)
    expect((await provider.list(SID))[0]!.kind).toBe('html')
  })
})
