/**
 * 预览域端口（ArtifactRendererPort）——契约层不含 Vue 类型。
 *
 * 渲染器注册类型（含 Component）留在 packages/ui 层：放契约包会暗示 pi extension
 * 可贡献渲染器。非 DOM 渲染器直接实现本端口（bridgeCapabilities 声明 []）；HTML 渲染器
 * 经桥适配器实现。pick 只保留 Promise 回传一种形态；导航 / 卸载边沿丢弃未完成结果
 * （无超时）。
 */
import type { Anchor, AnchorKind, AnchorMatch, AnchorResolution, AnchorResolveItem, AnchorSelection } from './anchor'

export type BridgeCapability = 'content-size' | 'selection' | 'anchors'

export type ArtifactRendererPort = {
  kind: string
  anchorKinds: readonly AnchorKind[]
  bridgeCapabilities: readonly BridgeCapability[]
  pick(): Promise<AnchorSelection>
  resolveAnchors?(
    items: readonly AnchorResolveItem[],
    ctx: { currentRevision: string },
  ): Promise<AnchorResolution[]>
  highlight?(anchorId: string | null): void
}

export type { Anchor, AnchorKind, AnchorMatch, AnchorResolution, AnchorResolveItem, AnchorSelection }
