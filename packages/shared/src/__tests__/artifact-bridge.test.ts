import { describe, it, expect, vi, afterEach } from 'vitest'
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

  it('显式 manifest.supportingFiles 命中：只保留存在于文件集且去重的支撑文件', () => {
    const files = ['demo.html', 'demo.css', 'extra.js', 'other.html']
    const manifests = new Map<string, unknown>([
      ['demo.html.artifact.json', JSON.stringify({ schemaVersion: 1, kind: 'html', entry: 'demo.html', supportingFiles: ['demo.html', 'demo.css', 'ghost.txt', 'demo.css'] })],
    ])
    const out = discoverWithManifests(files, manifests)
    const demo = out.find((o) => o.entry === 'demo.html')!
    expect(demo.supportingFiles).toEqual(['demo.css', 'demo.html'])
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

describe('artifact-bridge 运行时桥脚本（bridge.ts × DOM 桩）', () => {
  const CONFIG = { artifactId: 'sid/a.html', revision: 'r1', loadId: 'l1' }

  type FakeEl = {
    nodeType: number
    tagName: string
    parentElement: null
    children: FakeEl[]
    textContent: string
    outerHTML: string
    getAttribute: (name: string) => string | null
    removeAttribute: (name: string) => void
    setAttribute: (name: string, value: string) => void
    getBoundingClientRect: () => { x: number; y: number; width: number; height: number }
  }

  function makeEl(text: string, rect = { x: 0, y: 0, width: 0, height: 0 }): FakeEl {
    return {
      nodeType: 1,
      tagName: 'DIV',
      parentElement: null,
      children: [],
      textContent: text,
      outerHTML: `<div>${text}</div>`,
      getAttribute: () => null,
      removeAttribute: () => {},
      setAttribute: () => {},
      getBoundingClientRect: () => rect,
    }
  }

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.resetModules()
  })

  it('render-anchors：selector miss 走文本索引回退（stale 命中 / lost），同批只扫一次 DOM', async () => {
    const posted: unknown[] = []
    const parent = { postMessage: (msg: unknown) => { posted.push(msg) } }
    const listeners = new Map<string, (ev: unknown) => void>()
    const emptyEl = makeEl('')
    const hitEl = makeEl('hello', { x: 1, y: 2, width: 3, height: 4 })
    const anchoredEl = makeEl('hit-target', { x: 10, y: 20, width: 30, height: 40 })
    const allEls: FakeEl[] = [emptyEl, hitEl]
    const querySelectorAll = vi.fn((sel: string) => (sel === '*' ? allEls : []))
    const documentStub = {
      currentScript: { getAttribute: (name: string) => (name === 'data-tj-bridge' ? JSON.stringify(CONFIG) : null) },
      readyState: 'complete',
      head: { appendChild: () => {} },
      body: { scrollHeight: 100, offsetHeight: 100 },
      documentElement: { scrollHeight: 100 },
      createElement: () => ({ textContent: '' }),
      querySelector: (sel: string) => (sel === '#hit' ? anchoredEl : null),
      querySelectorAll,
      addEventListener: (type: string, fn: (ev: unknown) => void) => { listeners.set(type, fn) },
      removeEventListener: () => {},
    }
    const windowStub = {
      parent,
      addEventListener: (type: string, fn: (ev: unknown) => void) => { listeners.set(`win:${type}`, fn) },
    }
    vi.stubGlobal('document', documentStub)
    vi.stubGlobal('window', windowStub)

    await import('../artifact-bridge/bridge')

    // 就绪态直发 hello（含 capabilities，经 post 走 window.parent.postMessage）
    expect(posted).toHaveLength(1)
    expect(posted[0]).toMatchObject({ type: 'hello', artifactId: CONFIG.artifactId })

    const onMessage = listeners.get('win:message')
    expect(onMessage).toBeDefined()
    onMessage!({
      source: parent,
      data: {
        protocol: 1,
        ...CONFIG,
        type: 'render-anchors',
        id: 'req-1',
        payload: {
          items: [
            { anchorId: 'a-hit', anchor: { kind: 'element', selector: '#hit' } },
            { anchorId: 'a-stale', anchor: { kind: 'element', selector: '#missing', text: 'hello' } },
            { anchorId: 'a-lost', anchor: { kind: 'element', selector: '#missing', text: 'no-match' } },
            { anchorId: 'a-bare', anchor: { kind: 'element', selector: '#missing' } },
          ],
        },
      },
    })

    // 首批 stale miss 才建索引：全批仅一次 `*` 遍历（索引在批次内复用）
    expect(querySelectorAll).toHaveBeenCalledTimes(1)
    expect(querySelectorAll).toHaveBeenCalledWith('*')

    const resolved = posted.find((p) => (p as { type?: string }).type === 'anchors-resolved') as {
      inReplyTo?: string
      payload: { results: Array<{ anchorId: string; match: string; rect?: unknown; matchedSelector?: string }> }
    }
    expect(resolved.inReplyTo).toBe('req-1')
    const byId = new Map(resolved.payload.results.map((r) => [r.anchorId, r]))
    expect(byId.get('a-hit')).toMatchObject({ match: 'anchored', matchedSelector: '#hit' })
    expect(byId.get('a-stale')).toMatchObject({ match: 'stale', matchedSelector: 'div' })
    expect(byId.get('a-stale')?.rect).toEqual({ x: 1, y: 2, width: 3, height: 4 })
    expect(byId.get('a-lost')).toEqual({ anchorId: 'a-lost', match: 'lost' })
    expect(byId.get('a-bare')).toEqual({ anchorId: 'a-bare', match: 'lost' })
    // 空 textContent 元素不入索引：查空串不误命中
    expect(allEls.map((e) => e.textContent)).toContain('')
  })

  it('hello-ack 触发 reportSize；highlight 设置/清理属性且忽略非法选择器', async () => {
    const posted: unknown[] = []
    const parent = { postMessage: (msg: unknown) => { posted.push(msg) } }
    const listeners = new Map<string, (ev: unknown) => void>()
    const attrs = new Map<string, string>()
    const target = makeEl('target')
    target.setAttribute = (name: string, value: string) => { attrs.set(name, value) }
    target.removeAttribute = () => { attrs.delete('data-tj-highlight') }
    const documentStub = {
      currentScript: { getAttribute: (name: string) => (name === 'data-tj-bridge' ? JSON.stringify(CONFIG) : null) },
      readyState: 'complete',
      head: { appendChild: () => {} },
      body: { scrollHeight: 321, offsetHeight: 0 },
      documentElement: { scrollHeight: 0 },
      createElement: () => ({ textContent: '' }),
      querySelector: () => null,
      querySelectorAll: (sel: string) => {
        if (sel === '[data-tj-highlight="1"]') return [target]
        if (sel === '#hit') return [target]
        if (sel === '###') throw new Error('invalid selector')
        return []
      },
      addEventListener: () => {},
      removeEventListener: () => {},
    }
    const windowStub = {
      parent,
      addEventListener: (type: string, fn: (ev: unknown) => void) => { listeners.set(`win:${type}`, fn) },
    }
    vi.stubGlobal('document', documentStub)
    vi.stubGlobal('window', windowStub)
    await import('../artifact-bridge/bridge')
    const onMessage = listeners.get('win:message')!
    onMessage({ source: parent, data: { protocol: 1, ...CONFIG, type: 'hello-ack' } })
    expect(posted.find((p) => (p as { type?: string }).type === 'content-size')).toMatchObject({ payload: { height: 321 } })
    onMessage({ source: parent, data: { protocol: 1, ...CONFIG, type: 'highlight', payload: { selector: '#hit' } } })
    expect(attrs.get('data-tj-highlight')).toBe('1')
    onMessage({ source: parent, data: { protocol: 1, ...CONFIG, type: 'highlight', payload: { selector: '###' } } })
    expect(attrs.has('data-tj-highlight')).toBe(false)
    onMessage({ source: parent, data: { protocol: 1, ...CONFIG, type: 'highlight', payload: {} } })
  })

  it('render-anchors：非法选择器按 lost 处理；pick-mode 启用后点击产出 element-picked（拾取态 crosshair + hover 轮廓 + 统一拆除）', async () => {
    const posted: unknown[] = []
    const parent = { postMessage: (msg: unknown) => { posted.push(msg) } }
    const chatListeners = new Map<string, (ev: unknown) => void>()
    const winListeners = new Map<string, (ev: unknown) => void>()
    const leaf = makeEl('leaf')
    const sibling = makeEl('sibling')
    const parentEl = makeEl('parent')
    leaf.parentElement = parentEl as unknown as null
    parentEl.children = [leaf, sibling]
    const leafAttrs = new Map<string, string>()
    leaf.setAttribute = (name: string, value: string) => { leafAttrs.set(name, value) }
    leaf.removeAttribute = (name: string) => { leafAttrs.delete(name) }
    // outerHTML 随属性动态变化（仿真实 DOM）：锁定 hover 标记不得混入采集的 htmlHint
    Object.defineProperty(leaf, 'outerHTML', {
      get: () => (leafAttrs.has('data-tj-hover') ? '<div data-tj-hover="1">leaf</div>' : '<div>leaf</div>'),
    })
    const siblingAttrs = new Map<string, string>()
    sibling.setAttribute = (name: string, value: string) => { siblingAttrs.set(name, value) }
    sibling.removeAttribute = (name: string) => { siblingAttrs.delete(name) }
    const docAttrs = new Map<string, string>()
    const documentStub = {
      currentScript: { getAttribute: (name: string) => (name === 'data-tj-bridge' ? JSON.stringify(CONFIG) : null) },
      readyState: 'complete',
      head: { appendChild: () => {} },
      body: { scrollHeight: 10, offsetHeight: 10 },
      documentElement: {
        scrollHeight: 10,
        setAttribute: (name: string, value: string) => { docAttrs.set(name, value) },
        removeAttribute: (name: string) => { docAttrs.delete(name) },
      },
      createElement: () => ({ textContent: '' }),
      querySelector: (sel: string) => { if (sel === '###') throw new Error('bad selector'); return null },
      querySelectorAll: (sel: string) => (sel === '###' ? (() => { throw new Error('bad selector') })() : []),
      addEventListener: (type: string, fn: (ev: unknown) => void) => { chatListeners.set(type, fn) },
      removeEventListener: (type: string) => { chatListeners.delete(type) },
    }
    const windowStub = {
      parent,
      addEventListener: (type: string, fn: (ev: unknown) => void) => { winListeners.set(type, fn) },
    }
    vi.stubGlobal('document', documentStub)
    vi.stubGlobal('window', windowStub)
    await import('../artifact-bridge/bridge')
    const onMessage = winListeners.get('message')!
    onMessage({ source: parent, data: { protocol: 1, ...CONFIG, type: 'render-anchors', payload: { items: [{ anchorId: 'a-bad', anchor: { kind: 'element', selector: '###' } }] } } })
    const resolved = posted.find((p) => (p as { type?: string }).type === 'anchors-resolved') as { payload: { results: Array<{ match: string }> } }
    expect(resolved.payload.results[0]!.match).toBe('lost')
    onMessage({ source: parent, data: { protocol: 1, ...CONFIG, type: 'pick-mode', payload: { enabled: true } } })
    // 拾取态 affordance：全文档 crosshair 标记 + hover 轮廓（随 hover 目标迁移）
    expect(docAttrs.get('data-tj-picking')).toBe('1')
    const hover = chatListeners.get('mouseover')!
    expect(hover).toBeDefined()
    hover({ target: leaf })
    expect(leafAttrs.get('data-tj-hover')).toBe('1')
    hover({ target: sibling })
    expect(leafAttrs.has('data-tj-hover')).toBe(false)
    expect(siblingAttrs.get('data-tj-hover')).toBe('1')
    hover({ target: leaf })
    expect(siblingAttrs.has('data-tj-hover')).toBe(false)
    const click = chatListeners.get('click')!
    expect(click).toBeDefined()
    click({ preventDefault: () => {}, stopPropagation: () => {}, target: leaf })
    const picked = posted.find((p) => (p as { type?: string }).type === 'element-picked') as { payload: { selection: { anchorId: string; anchor: { selector: string; text?: string } } } }
    expect(picked.payload.selection.anchorId).toMatch(/^el-/)
    expect(picked.payload.selection.anchor.selector).toContain(':nth-of-type(1)')
    expect(picked.payload.selection.anchor.text).toBe('leaf')
    // 先拆除再采集：hover 标记不得混入持久化锚点数据（must-fix 回归锁定）
    expect((picked.payload.selection.anchor as { htmlHint?: string }).htmlHint).not.toContain('data-tj-hover')
    // 拾取完成统一拆除：click/hover 监听 + 拾取态标记全清
    expect(docAttrs.has('data-tj-picking')).toBe(false)
    expect(leafAttrs.has('data-tj-hover')).toBe(false)
    expect(chatListeners.has('click')).toBe(false)
    expect(chatListeners.has('mouseover')).toBe(false)
    // 再启用 → 关闭：同样不抛错且全量拆除
    onMessage({ source: parent, data: { protocol: 1, ...CONFIG, type: 'pick-mode', payload: { enabled: true } } })
    expect(docAttrs.get('data-tj-picking')).toBe('1')
    onMessage({ source: parent, data: { protocol: 1, ...CONFIG, type: 'pick-mode', payload: { enabled: false } } })
    expect(docAttrs.has('data-tj-picking')).toBe(false)
    expect(chatListeners.has('click')).toBe(false)
    expect(chatListeners.has('mouseover')).toBe(false)
  })

  it('bridge cfg 非法 JSON / postMessage 抛错 / ResizeObserver 装配均不抛', async () => {
    const winListeners = new Map<string, (ev: unknown) => void>()
    let observed = 0
    class FakeResizeObserver {
      observe = () => { observed += 1 }
    }
    const badCfgDoc = {
      currentScript: { getAttribute: () => '{not-json' },
      readyState: 'loading',
      head: { appendChild: () => {} },
      body: { scrollHeight: 1, offsetHeight: 1 },
      documentElement: { scrollHeight: 1 },
      createElement: () => ({ textContent: '' }),
      addEventListener: () => {},
      removeEventListener: () => {},
      querySelector: () => null,
      querySelectorAll: () => [],
    }
    vi.stubGlobal('document', badCfgDoc)
    vi.stubGlobal('window', { parent: {}, addEventListener: (t: string, f: (ev: unknown) => void) => { winListeners.set(t, f) } })
    await import('../artifact-bridge/bridge')
    expect(winListeners.has('message')).toBe(false)

    vi.resetModules()
    const throwingParent = { postMessage: () => { throw new Error('host gone'); } }
    const goodDoc = {
      currentScript: { getAttribute: () => JSON.stringify(CONFIG) },
      readyState: 'complete',
      head: { appendChild: () => {} },
      body: { scrollHeight: 1, offsetHeight: 1 },
      documentElement: { scrollHeight: 1 },
      createElement: () => ({ textContent: '' }),
      addEventListener: () => {},
      removeEventListener: () => {},
      querySelector: () => null,
      querySelectorAll: () => [],
    }
    vi.stubGlobal('document', goodDoc)
    vi.stubGlobal('window', { parent: throwingParent, addEventListener: () => {} })
    vi.stubGlobal('ResizeObserver', FakeResizeObserver)
    await import('../artifact-bridge/bridge')
    expect(observed).toBe(1)
  })
})
