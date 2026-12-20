export {
  ARTIFACT_BRIDGE_MARKER,
  parseBridgeRequest,
  injectArtifactBridge,
} from './injection'
export type { BridgeRequest, InjectArtifactBridgeContext } from './injection'
export { isAutoDiscoveredEntry, discoverWithManifests, computeContentDigest } from './discovery'
export type { DiscoveredArtifactFile } from './discovery'
export { ARTIFACT_BRIDGE_SOURCE, ARTIFACT_BRIDGE_SOURCE_BYTES } from './bridge.generated'
