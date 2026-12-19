/**
 * 桥宿主端控制器（useArtifactBridge）——校验 / 协商 / 限界 / match × outdated 派生 /
 * request 下行 / 导航边沿丢弃未完成结果 / 「尚未协商」状态。
 *
 * 校验顺序：source → protocol → 词表 → artifactId → revision → loadId → 限界
 * （protocol/词表/限界由 parseBridgeNotify 统一完成）。所有被丢弃消息在此单点 warn 含原因码。
 * 未握手只显示「尚未协商」（不以 turn 结束或超时判「无桥」）。
 */
import { ref, computed, toRaw, type Ref } from 'vue'
import {
  BRIDGE_PROTOCOL,
  parseBridgeNotify,
  type AnchorSelection,
  type AnchorResolveItem,
  type AnchorResolution,
  type BridgeCapability,
  type BridgeNotify,
} from '@zhushanwen/extension-protocol'
import { deriveAnchorPresentation } from '@taiji/core/domain/comment'

export type BridgeStatus = 'unnegotiated' | 'ready'

export type ArtifactBridgeOptions = {
  iframe: () => HTMLIFrameElement | null
  artifactId: () => string
  revision: () => string
  loadId: () => string
  onHello?: () => void
}

export type ArtifactBridgeController = {
  status: Ref<BridgeStatus>
  height: Ref<number>
  capabilities: Ref<BridgeCapability[]>
  negotiated: Ref<boolean>
  handleMessage: (ev: MessageEvent) => void
  reset: () => void
  dispose: () => void
  pick: () => Promise<AnchorSelection>
  cancelPick: () => void
  resolveAnchors: (items: readonly AnchorResolveItem[], ctx: { currentRevision: string }) => Promise<AnchorResolution[]>
  highlight: (selector: string | null) => void
}

const FALLBACK_HEIGHT = 480

/**
 * postMessage 载荷纯化（A9）：postMessage 用结构化克隆，Vue reactive 代理不可克隆
 * （DataCloneError 静默丢帧——payload 链路里 items[].anchor 是经 reactive 分区读出的
 * 代理，实探可复现）。原实现以 JSON.parse(JSON.stringify(msg)) 归一，代价是每条下行
 * 命令整包字符串序列化+反序列化（含全部线程锚点 text/htmlHint）。改为结构化走查：
 * 逐层 toRaw 剩代理后浅拷贝（原始对象的嵌套值本就是原始引用，读 raw 不产生代理），
 * 不建中间字符串；undefined 值字段保留（bridge 侧只读已知字段，语义等价）。
 */
function toPostable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(toPostable)
  if (value !== null && typeof value === 'object') {
    const raw = toRaw(value) as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const k of Object.keys(raw)) out[k] = toPostable(raw[k])
    return out
  }
  return value
}

function warnDrop(reason: string, detail?: string): void {
  console.warn(`[artifact-bridge] drop reason=${reason}${detail !== undefined ? ` ${detail}` : ''}`)
}

export function useArtifactBridge(opts: ArtifactBridgeOptions): ArtifactBridgeController {
  const status = ref<BridgeStatus>('unnegotiated')
  const height = ref(FALLBACK_HEIGHT)
  const capabilities = ref<BridgeCapability[]>([])
  const negotiated = computed(() => status.value === 'ready')

  let pendingPick: { resolve: (sel: AnchorSelection) => void; reject: (e: Error) => void } | null = null
  const pendingResolve = new Map<string, (results: AnchorResolution[]) => void>()
  let reqSeq = 0

  function postCommand(type: string, payload: unknown, id?: string): void {
    const iframe = opts.iframe()
    if (!iframe || !iframe.contentWindow) return
    const msg = {
      protocol: BRIDGE_PROTOCOL,
      artifactId: opts.artifactId(),
      revision: opts.revision(),
      loadId: opts.loadId(),
      type,
      payload,
      ...(id !== undefined ? { id } : {}),
    }
    try {
      // A9：结构化走查剥 reactive 代理（见 toPostable 注释）后直接 postMessage
      iframe.contentWindow.postMessage(toPostable(msg), '*')
    } catch (e) {
      warnDrop('post-failed', e instanceof Error ? e.message : String(e))
    }
  }

  function reset(): void {
    status.value = 'unnegotiated'
    height.value = FALLBACK_HEIGHT
    capabilities.value = []
    if (pendingPick) {
      pendingPick.reject(new Error('bridge_reset'))
      pendingPick = null
    }
    for (const resolve of pendingResolve.values()) resolve([])
    pendingResolve.clear()
  }

  function handleNotify(notify: BridgeNotify): void {
    switch (notify.type) {
      case 'hello': {
        status.value = 'ready'
        const caps = (notify.payload.capabilities ?? []).filter(
          (c): c is BridgeCapability => c === 'content-size' || c === 'selection' || c === 'anchors',
        )
        capabilities.value = caps
        postCommand('hello-ack', { capabilities: caps })
        opts.onHello?.()
        break
      }
      case 'content-size': {
        if (status.value !== 'ready') {
          warnDrop('content-size-before-hello')
          return
        }
        height.value = notify.payload.height
        break
      }
      case 'element-picked': {
        if (status.value !== 'ready') {
          warnDrop('element-picked-before-hello')
          return
        }
        if (pendingPick === null) {
          warnDrop('element-picked-no-pending-pick')
          return
        }
        const resolver = pendingPick.resolve
        pendingPick = null
        resolver(notify.payload.selection)
        break
      }
      case 'anchors-resolved': {
        const replyTo = notify.inReplyTo
        const resolver = replyTo !== undefined ? pendingResolve.get(replyTo) : undefined
        if (resolver === undefined) {
          warnDrop('anchors-resolved-no-pending-request')
          return
        }
        if (replyTo !== undefined) pendingResolve.delete(replyTo)
        resolver(
          notify.payload.results.map((r) => ({
            anchorId: r.anchorId,
            match: r.match === 'anchored' || r.match === 'stale' || r.match === 'lost' ? r.match : 'lost',
            ...(r.matchedSelector !== undefined ? { matchedSelector: r.matchedSelector } : {}),
            ...(r.rect !== undefined ? { rect: r.rect } : {}),
          })),
        )
        break
      }
      case 'bridge-error': {
        console.warn(`[artifact-bridge] bridge-error code=${notify.payload.code ?? 'none'} message=${notify.payload.message ?? ''}`)
        break
      }
    }
  }

  function handleMessage(ev: MessageEvent): void {
    const iframe = opts.iframe()
    if (!iframe || ev.source !== iframe.contentWindow) {
      warnDrop('source')
      return
    }
    const notify = parseBridgeNotify(ev.data)
    if (notify === null) {
      warnDrop('invalid-or-out-of-bounds')
      return
    }
    if (notify.artifactId !== opts.artifactId()) {
      warnDrop('artifactId')
      return
    }
    if (notify.revision !== opts.revision()) {
      warnDrop('revision')
      return
    }
    if (notify.loadId !== opts.loadId()) {
      warnDrop('loadId')
      return
    }
    handleNotify(notify)
  }

  function pick(): Promise<AnchorSelection> {
    if (status.value !== 'ready') {
      return Promise.reject(new Error('bridge_unnegotiated'))
    }
    if (pendingPick !== null) {
      return Promise.reject(new Error('pick_already_pending'))
    }
    return new Promise<AnchorSelection>((resolve, reject) => {
      pendingPick = { resolve, reject }
      postCommand('pick-mode', { enabled: true })
    })
  }

  /** 关闭评论模式：取消在途 pick、通知 iframe 退出拾取（迟到 element-picked 被丢弃）。 */
  function cancelPick(): void {
    if (pendingPick !== null) {
      const p = pendingPick
      pendingPick = null
      p.reject(new Error('pick_cancelled'))
    }
    if (status.value === 'ready') postCommand('pick-mode', { enabled: false })
  }

  function resolveAnchors(
    items: readonly AnchorResolveItem[],
    ctx: { currentRevision: string },
  ): Promise<AnchorResolution[]> {
    if (status.value !== 'ready') {
      return Promise.resolve(items.map((i) => ({ anchorId: i.anchorId, match: 'lost' as const })))
    }
    const id = `rr-${++reqSeq}`
    return new Promise<AnchorResolution[]>((resolve) => {
      pendingResolve.set(id, resolve)
      postCommand('render-anchors', { items, currentRevision: ctx.currentRevision }, id)
    })
  }

  function highlight(selector: string | null): void {
    if (status.value !== 'ready') return
    postCommand('highlight', { selector })
  }

  function dispose(): void {
    reset()
  }

  return {
    status,
    height,
    capabilities,
    negotiated,
    handleMessage,
    reset,
    dispose,
    pick,
    cancelPick,
    resolveAnchors,
    highlight,
  }
}

export { deriveAnchorPresentation }
