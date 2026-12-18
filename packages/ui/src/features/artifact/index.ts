/**
 * artifact feature 唯一出口（renderer 装配 / overlay 壳 / 内联预览按钮消费）。
 */
export { registerArtifactRenderer, resolveArtifactRenderer, ARTIFACT_TARGET_WIDTHS } from './registry'
export type { ArtifactRendererRegistration } from './registry'
export { setArtifactRendererUrlPort, resolveArtifactRendererUrl, setArtifactOverlayOpener, openArtifactOverlayViaPort, setArtifactBenchPathOpener, openArtifactBenchFromPath } from './ports'
export type { ArtifactRendererUrlPort, ArtifactRendererUrlResult } from './ports'
export { useArtifactBridge, deriveAnchorPresentation } from './useArtifactBridge'
export type { ArtifactBridgeController, BridgeStatus, ArtifactBridgeOptions } from './useArtifactBridge'

import { registerArtifactRenderer } from './registry'
import HtmlArtifactRenderer from './HtmlArtifactRenderer.vue'

let builtinRegistered = false
/** 内置注册（html + deck 显式别名，同组件）；幂等。 */
export function ensureBuiltinArtifactRenderers(): void {
  if (builtinRegistered) return
  builtinRegistered = true
  registerArtifactRenderer({ kind: 'html', anchorKinds: ['element'], component: HtmlArtifactRenderer, bridgeCapabilities: ['content-size', 'selection', 'anchors'] })
  registerArtifactRenderer({ kind: 'deck', anchorKinds: ['element'], component: HtmlArtifactRenderer, bridgeCapabilities: ['content-size', 'selection', 'anchors'] })
}

ensureBuiltinArtifactRenderers()

export { default as HtmlArtifactRenderer } from './HtmlArtifactRenderer.vue'
export { default as ArtifactPane } from './ArtifactPane.vue'
export { default as ArtifactToolbar } from './ArtifactToolbar.vue'
export { default as ArtifactCommentPanel } from './ArtifactCommentPanel.vue'
