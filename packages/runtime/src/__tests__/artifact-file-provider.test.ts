import { describe, it, expect } from 'vitest'
import { FileArtifactProvider, type ArtifactProviderFs } from '../services/artifact/providers/file-artifact-provider'
import { ArtifactProviderRegistry } from '../services/artifact/artifact-provider-registry'

class MemFs implements ArtifactProviderFs {
  files = new Map<string, Buffer>()
  failWalk = false
  private norm(p: string): string {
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
    const prefix = this.norm(root).replace(/\/$/, '') + '/'
    return [...this.files.keys()].filter((k) => k.startsWith(prefix))
  }
  async readFile(absPath: string): Promise<Uint8Array> {
    const data = this.files.get(this.norm(absPath))
    if (data === undefined) throw new Error(`ENOENT ${absPath}`)
    return new Uint8Array(data)
  }
  async writeFileAtomic(absPath: string, content: string): Promise<void> {
    this.files.set(this.norm(absPath), Buffer.from(content, 'utf8'))
  }
  lstat(absPath: string): { isFile(): boolean; isSymbolicLink(): boolean } {
    const exists = this.files.has(this.norm(absPath))
    return { isFile: () => exists, isSymbolicLink: () => false }
  }
  readdir(dir: string): string[] {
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
})
