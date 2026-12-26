/**
 * 产物侧桥脚本（真实浏览器 TS 源码）。
 *
 * 由 scripts/gen-artifact-bridge.mjs 用 esbuild 打为文本，生成 committed 模块
 * bridge.generated.ts；scripts/check-artifact-contract.mjs 重建后比对防漂移。
 * 桥只做事件通知级协作（notify / 接收 command 与 request 应答），写操作全部宿主侧发起。
 * 桥脚本跑在 opaque-origin iframe（sandbox="allow-scripts" 单权限）。
 */
type BridgeCfg = { artifactId: string; revision: string; loadId: string }

const PROTOCOL = 1
const MAX_HEIGHT = 20000
const MAX_TEXT = 160
const MAX_HINT = 180

const scriptEl = document.currentScript as HTMLScriptElement | null
const rawCfg = scriptEl?.getAttribute('data-tj-bridge')
let cfg: BridgeCfg | undefined
if (rawCfg) {
  try {
    cfg = JSON.parse(rawCfg) as BridgeCfg
  } catch {
    cfg = undefined
  }
}
if (cfg !== undefined) {
  const c: BridgeCfg = cfg
  let pickMode = false
  let pickHandler: ((ev: MouseEvent) => void) | null = null
  let hoverHandler: ((ev: MouseEvent) => void) | null = null
  let hoverEl: Element | null = null
  const highlightStyle = document.createElement('style')
  // 拾取态 affordance：data-tj-hover = hover 轮廓（与锚点高亮同色）；data-tj-picking = 全文档 crosshair 光标
  highlightStyle.textContent = '[data-tj-highlight="1"],[data-tj-hover="1"]{outline:2px solid #6366f1 !important;outline-offset:2px !important}[data-tj-picking="1"],[data-tj-picking="1"] *{cursor:crosshair !important}'
  document.head.appendChild(highlightStyle)

  const post = (type: string, payload: unknown, extra?: Record<string, unknown>): void => {
    try {
      window.parent.postMessage(
        {
          protocol: PROTOCOL,
          artifactId: c.artifactId,
          revision: c.revision,
          loadId: c.loadId,
          type,
          payload,
          ...(extra ?? {}),
        },
        '*',
      )
    } catch {
      // host 不可达时静默（不刷屏；桥是 best-effort 通知级通道）
      void 0
    }
  }

  const measure = (): number => {
    const body = document.body
    const root = document.documentElement
    return Math.max(body ? body.scrollHeight : 0, root ? root.scrollHeight : 0, body ? body.offsetHeight : 0)
  }

  const reportSize = (): void => {
    const h = measure()
    if (Number.isFinite(h) && h > 0) post('content-size', { height: Math.min(Math.round(h), MAX_HEIGHT) })
  }

  const cssPath = (el: Element): string => {
    const tj = el.getAttribute('data-tj-id')
    if (tj) return `[data-tj-id="${tj.replace(/"/g, '\\"')}"]`
    if (el.id) return `#${el.id}`
    const parts: string[] = []
    let cur: Element | null = el
    while (cur && cur.nodeType === 1 && cur.tagName.toLowerCase() !== 'body') {
      const tag = cur.tagName.toLowerCase()
      const parent: Element | null = cur.parentElement
      if (!parent) {
        parts.unshift(tag)
        break
      }
      const sameTag = Array.from(parent.children).filter((c) => c.tagName === cur!.tagName)
      const idx = sameTag.indexOf(cur) + 1
      parts.unshift(sameTag.length > 1 ? `${tag}:nth-of-type(${idx})` : tag)
      cur = parent
    }
    return parts.join(' > ')
  }

  const anchorOf = (el: Element): { anchorId: string; anchor: Record<string, unknown> } => {
    const selector = cssPath(el)
    const text = (el.textContent ?? '').trim().slice(0, MAX_TEXT)
    const htmlHint = (el.outerHTML ?? '').slice(0, MAX_HINT)
    const tjId = el.getAttribute('data-tj-id') ?? undefined
    const RANDOM_RADIX = 36
    const RANDOM_SLICE_START = 2
    const RANDOM_SLICE_END = 10
    const anchorId = `el-${Math.random().toString(RANDOM_RADIX).slice(RANDOM_SLICE_START, RANDOM_SLICE_END)}`
    return {
      anchorId,
      anchor: { kind: 'element', selector, ...(tjId ? { tjId } : {}), ...(text ? { text } : {}), ...(htmlHint ? { htmlHint } : {}) },
    }
  }

  // A8 stale 回退文本索引：首批 stale miss 时一次遍历建 Map（trimmed textContent → 文档序
  // 首个元素，与旧 candidates.find 保序语义逐字节一致）；同批 render-anchors 内复用，未触
  // 发 stale 回退零额外开销。替代旧形态「每个 stale 锚点各扫一遍全 DOM」。批次结束即弃
  // （局部变量），无常驻内存。
  const makeTextIndex = (): (() => Map<string, Element>) => {
    let index: Map<string, Element> | null = null
    return (): Map<string, Element> => {
      if (index === null) {
        index = new Map()
        const all = document.querySelectorAll('*')
        for (let i = 0; i < all.length; i++) {
          const el = all[i]!
          const t = (el.textContent ?? '').trim()
          if (t !== '' && !index.has(t)) index.set(t, el)
        }
      }
      return index
    }
  }

  const resolveOne = (item: { anchorId: string; anchor: { kind: string; selector?: string; text?: string } }, textIndexOf: () => Map<string, Element>): Record<string, unknown> => {
    const sel = item.anchor.selector ?? ''
    let el: Element | null = null
    try {
      el = sel ? document.querySelector(sel) : null
    } catch {
      el = null
    }
    if (el) {
      const rect = el.getBoundingClientRect()
      return {
        anchorId: item.anchorId,
        match: 'anchored',
        matchedSelector: sel,
        rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      }
    }
    const text = (item.anchor.text ?? '').trim()
    if (text) {
      const hit = textIndexOf().get(text)
      if (hit) {
        const rect = hit.getBoundingClientRect()
        return {
          anchorId: item.anchorId,
          match: 'stale',
          matchedSelector: cssPath(hit),
          rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
        }
      }
    }
    return { anchorId: item.anchorId, match: 'lost' }
  }

  const setPickMode = (on: boolean): void => {
    pickMode = on
    if (pickHandler) {
      document.removeEventListener('click', pickHandler, true)
      pickHandler = null
    }
    if (hoverHandler) {
      document.removeEventListener('mouseover', hoverHandler, true)
      hoverHandler = null
    }
    if (hoverEl) {
      hoverEl.removeAttribute('data-tj-hover')
      hoverEl = null
    }
    document.documentElement.removeAttribute('data-tj-picking')
    if (!on) return
    document.documentElement.setAttribute('data-tj-picking', '1')
    hoverHandler = (ev: MouseEvent): void => {
      if (!pickMode) return
      if (hoverEl) hoverEl.removeAttribute('data-tj-hover')
      const t = ev.target as Element | null
      hoverEl = t !== null && t.nodeType === 1 ? t : null
      if (hoverEl) hoverEl.setAttribute('data-tj-hover', '1')
    }
    document.addEventListener('mouseover', hoverHandler, true)
    pickHandler = (ev: MouseEvent): void => {
      if (!pickMode) return
      ev.preventDefault()
      ev.stopPropagation()
      const target = ev.target as Element | null
      if (!target || target.nodeType !== 1) return
      // 先拆除再采集：hover 标记（data-tj-hover）不得混入 htmlHint 持久化锚点数据
      setPickMode(false)
      const selection = anchorOf(target)
      post('element-picked', { selection })
    }
    document.addEventListener('click', pickHandler, true)
  }

  window.addEventListener('message', (ev: MessageEvent) => {
    if (ev.source !== window.parent) return
    const data = ev.data as Record<string, unknown> | null
    if (!data || data.protocol !== PROTOCOL) return
    if (data.artifactId !== c.artifactId || data.revision !== c.revision || data.loadId !== c.loadId) return
    const payload = (data.payload ?? {}) as Record<string, unknown>
    switch (data.type) {
      case 'hello-ack':
        reportSize()
        break
      case 'pick-mode':
        setPickMode(payload.enabled === true)
        break
      case 'render-anchors': {
        const items = Array.isArray(payload.items) ? (payload.items as Array<never>) : []
        const textIndexOf = makeTextIndex()
        const results = items.map((it) => resolveOne(it as never, textIndexOf))
        post('anchors-resolved', { results }, typeof data.id === 'string' ? { inReplyTo: data.id } : undefined)
        break
      }
      case 'highlight': {
        document.querySelectorAll('[data-tj-highlight="1"]').forEach((n) => n.removeAttribute('data-tj-highlight'))
        const sel = typeof payload.selector === 'string' ? payload.selector : null
        if (sel) {
          try {
            document.querySelectorAll(sel).forEach((n) => n.setAttribute('data-tj-highlight', '1'))
          } catch {
            // 非法选择器忽略（不打断桥主循环）
            void 0
          }
        }
        break
      }
    }
  })

  const sendHello = (): void => post('hello', { capabilities: ['content-size', 'selection', 'anchors'] })

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', sendHello)
  else sendHello()
  window.addEventListener('load', reportSize)
  if (typeof ResizeObserver !== 'undefined') {
    const ro = new ResizeObserver(() => reportSize())
    if (document.body) ro.observe(document.body)
  }
}

// 模块标记：桥脚本以 IIFE 单文件注入 iframe，无导出面；保留空 export 以便 TS 作为模块
// 解析（测试侧动态 import 覆盖运行时分支），esbuild IIFE 打包产物不含此声明。
export {}
