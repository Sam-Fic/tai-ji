import type { ArtifactManifest } from './manifest'
import type { ArtifactKey, ArtifactRef } from './provider'

export interface ArtifactItem { // oe-exempt:20261227:framework:artifact aggregate read shape contract
  key: ArtifactKey
  manifest: ArtifactManifest
  revision: string
}

export function artifactItemFromRef(ref: ArtifactRef, manifest: ArtifactManifest): ArtifactItem {
  return {
    key: { sessionId: ref.sessionId, providerId: ref.providerId, artifactId: ref.artifactId },
    manifest,
    revision: ref.revision,
  }
}
