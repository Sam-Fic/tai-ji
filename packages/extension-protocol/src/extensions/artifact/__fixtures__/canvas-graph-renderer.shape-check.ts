/**
 * 形状检查（形状 smoke），不是行为兼容证明。
 * 只证明 ArtifactRendererPort 签名没有把 HTMLElement、artifacts 树路径或桥能力写成
 * 所有消费者的必需品；只 import 契约包自身。
 */
import type {
  AnchorResolution,
  AnchorResolveItem,
  AnchorSelection,
  ArtifactRendererPort,
} from '../index'

const resolveForGraph = (items: readonly AnchorResolveItem[], ctx: { currentRevision: string }): Promise<AnchorResolution[]> =>
  Promise.resolve(
    items.map((item) => ({
      anchorId: item.anchorId,
      match: item.baseRevision === ctx.currentRevision ? 'anchored' : 'stale',
    })),
  )

export const canvasGraphRenderer = {
  kind: 'canvas-graph',
  anchorKinds: ['graph-node', 'graph-edge'],
  bridgeCapabilities: [],
  pick: (): Promise<AnchorSelection> =>
    Promise.resolve({ anchorId: 'a1', anchor: { kind: 'graph-node', nodeId: 'n1' } }),
  resolveAnchors: resolveForGraph,
} as const satisfies ArtifactRendererPort
