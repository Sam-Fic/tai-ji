/**
 * artifact feature 唯一出口（renderer 装配 / overlay 壳 / 内联预览按钮消费）。
 */
export { registerArtifactRenderer, resolveArtifactRenderer, ARTIFACT_TARGET_WIDTHS } from './registry'
export type { ArtifactRendererRegistration } from './registry'
export { setArtifactRendererUrlPort, resolveArtifactRendererUrl, setArtifactRendererContentPort, resolveArtifactRendererContent, setArtifactRendererMediaUrlPort, resolveArtifactRendererMediaUrl, setArtifactOverlayOpener, openArtifactOverlayViaPort, setArtifactBenchPathOpener, openArtifactBenchFromPath } from './ports'
export type { ArtifactRendererUrlPort, ArtifactRendererUrlResult, ArtifactRendererContentPort, ArtifactRendererContentResult, ArtifactRendererMediaUrlPort, ArtifactRendererMediaUrlResult } from './ports'
export { useArtifactBridge, deriveAnchorPresentation } from './useArtifactBridge'
export type { ArtifactBridgeController, BridgeStatus, ArtifactBridgeOptions } from './useArtifactBridge'

import { registerArtifactRenderer } from './registry'
import HtmlArtifactRenderer from './HtmlArtifactRenderer.vue'
import MarkdownArtifactRenderer from './MarkdownArtifactRenderer.vue'
import MediaArtifactRenderer from './MediaArtifactRenderer.vue'

let builtinRegistered = false
/** 内置注册（html + deck 显式别名，同组件）；幂等。 */
export function ensureBuiltinArtifactRenderers(): void {
  if (builtinRegistered) return
  builtinRegistered = true
  registerArtifactRenderer({ kind: 'html', anchorKinds: ['element'], component: HtmlArtifactRenderer, bridgeCapabilities: ['content-size', 'selection', 'anchors'] })
  registerArtifactRenderer({ kind: 'deck', anchorKinds: ['element'], component: HtmlArtifactRenderer, bridgeCapabilities: ['content-size', 'selection', 'anchors'] })
  registerArtifactRenderer({ kind: 'markdown', anchorKinds: [], component: MarkdownArtifactRenderer, bridgeCapabilities: [] })
  registerArtifactRenderer({ kind: 'svg', anchorKinds: [], component: MediaArtifactRenderer, bridgeCapabilities: [] })
  registerArtifactRenderer({ kind: 'image', anchorKinds: [], component: MediaArtifactRenderer, bridgeCapabilities: [] })
}

ensureBuiltinArtifactRenderers()

export { default as HtmlArtifactRenderer } from './HtmlArtifactRenderer.vue'
export { default as MarkdownArtifactRenderer } from './MarkdownArtifactRenderer.vue'
export { default as MediaArtifactRenderer } from './MediaArtifactRenderer.vue'
export { default as ArtifactPane } from './ArtifactPane.vue'
export { default as ArtifactToolbar } from './ArtifactToolbar.vue'
export { default as ArtifactCommentPanel } from './ArtifactCommentPanel.vue'
