/**
 * artifact 契约模块入口（artifacts + preview + comment 基建单一契约源）。
 */
export {
  ARTIFACT_KINDS,
  ARTIFACT_FORMATS,
  ARTIFACT_TARGETS,
  ARTIFACT_ORIGIN_KINDS,
  validateArtifactRelPath,
  sidecarPathFor,
  parseArtifactManifest,
  inferKindAndFormat,
  isHtmlFamilyFile,
} from './manifest'
export type { ArtifactKind, ArtifactFormat, ArtifactTarget, ArtifactManifest, ArtifactOriginKind, ArtifactOrigin } from './manifest'
export { PROVIDER_IDS, isValidArtifactKey } from './provider'
export type {
  ProviderId,
  ArtifactKey,
  ArtifactRef,
  ArtifactInvalidationCause,
  ArtifactInvalidation,
  ReconcileError,
  ReconcileResult,
  ArtifactInvalidationListener,
  ArtifactProvider,
} from './provider'
export { DATA_TJ_ID, ANCHOR_KINDS, isAnchorKind } from './anchor'
export type {
  AnchorKind,
  Anchor,
  ElementAnchor,
  BlockAnchor,
  LineAnchor,
  PointAnchor,
  CellAnchor,
  GraphNodeAnchor,
  GraphEdgeAnchor,
  TextQuoteAnchor,
  PlanItemAnchor,
  CustomAnchor,
  AnchorMatch,
  AnchorSelection,
  AnchorResolveItem,
  AnchorRect,
  AnchorResolution,
} from './anchor'
export type { BridgeCapability, ArtifactRendererPort } from './renderer-port'
export {
  BRIDGE_PROTOCOL,
  BRIDGE_LIMITS,
  parseBridgeNotify,
} from './bridge'
export type {
  BridgeNotifyType,
  BridgeRequestType,
  BridgeCommandType,
  BridgeEnvelope,
  BridgeNotify,
  BridgeHello,
  BridgeContentSize,
  BridgeElementPicked,
  BridgeAnchorsResolved,
  BridgeBridgeError,
} from './bridge'
export {
  COMMENT_DELIVERY_MARKER_PREFIX,
  commentDeliveryMarker,
  parseCommentDeliveryIds,
  parseCommentDeliveryId,
  renderCommentDeliveryBlock,
} from './thread'
export { pendingResponseOf } from './thread'
export type { CommentReply, DeliveryRecordStatus, DeliveryRecord, CommentThread, CommentThreadState, ThreadView } from './thread'
export type { ArtifactItem } from './item'
export { artifactItemFromRef } from './item'
export { COMMENT_ERROR_CODES, commentError } from './comment-adapter'
export type {
  CommentErrorCode,
  CommentError,
  CommentCommand,
  CommentCommandResult,
  DeliveryReceipt,
  CommentAdapter,
} from './comment-adapter'
export {
  ARTIFACT_MARKER,
  ARTIFACT_MARKER_ACTIONS,
  isArtifactMarkerRequest,
  isArtifactMarkerPayload,
  callArtifactMarker,
} from './marker'
export type {
  ArtifactMarkerAction,
  ArtifactMarkerKeyInput,
  ArtifactMarkerParams,
  ArtifactMarkerRequest,
} from './marker'
