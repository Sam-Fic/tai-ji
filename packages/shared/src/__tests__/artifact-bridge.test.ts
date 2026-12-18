import { describe, it, expect } from 'vitest'
import {
  parseBridgeRequest,
  injectArtifactBridge,
  ARTIFACT_BRIDGE_MARKER,
  ARTIFACT_BRIDGE_SOURCE_BYTES,
  discoverWithManifests,
  isAutoDiscoveredEntry,
  computeContentDigest,
} from '../artifact-bridge'
import { getSessionCommentsDir } from '../session-store-paths'

describe('artifact-bridge 纯函数', () => {
  it('parseBridgeRequest 在剥离 query 前读取 bridge/revision/loadId', () => {
    const plain = parseBridgeRequest('/artifact/s/t/index.html')
    expect(plain).toEqual({ path: '/artifact/s/t/index.html', bridge: false })
    const bridged = parseBridgeRequest('/artifact/s/t/index.html?bridge=1&revision=r1&loadId=l1')
    expect(bridged.bridge).toBe(true)
    expect(bridged.revision).toBe('r1')
    expect(bridged.loadId).toBe('l1')
    expect(bridged.path).toBe('/artifact/s/t/index.html')
    expect(parseBridgeRequest('/x?revision=r').bridge).toBe(false)
  })

  it('injectArtifactBridge 无 </body> 也能追加、恰含一处标记、增量 ≤ 8KB', () => {
    const html = '<div>hi</div>'
    const out = injectArtifactBridge(html, { artifactId: 's/a.html', revision: 'r1', loadId: 'l1' })
    expect(out.startsWith(html)).toBe(true)
    expect(out.split(ARTIFACT_BRIDGE_MARKER).length - 1).toBe(1)
    expect(out.length - html.length).toBeLessThanOrEqual(8 * 1024)
    expect(ARTIFACT_BRIDGE_SOURCE_BYTES).toBeLessThanOrEqual(8 * 1024)
    const withBody = '<html><body><p>x</p></body></html>'
    const injected = injectArtifactBridge(withBody, { artifactId: 's/a.html', revision: 'r1', loadId: 'l1' })
    expect(injected.indexOf('<script>')).toBeLessThan(injected.lastIndexOf('</body>'))
    expect(injected.split(ARTIFACT_BRIDGE_MARKER).length - 1).toBe(1)
  })

  it('发现规则与归属', () => {
    expect(isAutoDiscoveredEntry('index.html')).toBe(true)
    expect(isAutoDiscoveredEntry('site/index.html')).toBe(true)
    expect(isAutoDiscoveredEntry('site/page.html')).toBe(false)
    expect(isAutoDiscoveredEntry('scratch.txt')).toBe(false)
    const files = ['site/index.html', 'site/style.css', 'index.html', 'scratch.txt']
    const out = discoverWithManifests(files, new Map())
    expect(out.map((o) => o.entry)).toEqual(['index.html', 'site/index.html'])
    const site = out.find((o) => o.entry === 'site/index.html')!
    expect(site.supportingFiles).toEqual(['site/index.html', 'site/style.css'])
    expect(site.kind).toBe('html')
    expect(site.format).toBe('html')
  })

  it('显式 manifest 可把非 html 族文件纳入发现清单（kind 取 manifest）', () => {
    const files = ['notes.md', 'bash.html']
    const manifests = new Map<string, unknown>([
      ['notes.md.artifact.json', JSON.stringify({ schemaVersion: 1, kind: 'svg', entry: 'notes.md' })],
    ])
    const out = discoverWithManifests(files, manifests)
    expect(out.map((o) => o.entry)).toEqual(['bash.html', 'notes.md'])
    const notes = out.find((o) => o.entry === 'notes.md')!
    expect(notes.kind).toBe('svg')
    expect(notes.manifest?.kind).toBe('svg')
  })

  it('内容摘要与路径 / mtime 无关且对内容敏感', () => {
    const enc = new TextEncoder()
    const a = computeContentDigest([{ path: 'index.html', bytes: enc.encode('<p>a</p>') }])
    const b = computeContentDigest([{ path: 'index.html', bytes: enc.encode('<p>a</p>') }])
    const c = computeContentDigest([{ path: 'index.html', bytes: enc.encode('<p>b</p>') }])
    expect(a).toBe(b)
    expect(a).not.toBe(c)
    expect(a.length).toBeGreaterThan(0)
  })

  it('getSessionCommentsDir 纯公式 + 同域校验', () => {
    expect(getSessionCommentsDir('sid-1', '/data')).toBe('/data/ext-sessions/sid-1/comments')
    expect(() => getSessionCommentsDir('../bad', '/data')).toThrow()
  })
})
