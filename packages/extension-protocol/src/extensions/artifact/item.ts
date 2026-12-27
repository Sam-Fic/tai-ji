import type { ArtifactManifest } from './manifest'
import type { ArtifactKey, ArtifactRef } from './provider'

export interface ArtifactItem { // oe-exempt:20261227:framework:artifact aggregate read shape contract
  key: ArtifactKey
  manifest: ArtifactManifest
  revision: string
}

export function artifactItemFromRef(_ref: ArtifactRef, _manifest: ArtifactManifest): ArtifactItem {
  throw new Error('not implemented')
}
