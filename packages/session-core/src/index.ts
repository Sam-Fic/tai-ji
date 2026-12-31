/**
 * @zhushanwen/session-core 唯一导出清单。
 *
 * 负面契约（设计 §5 Phase 0）：本包不导出任何 header 合法性谓词（判定「首行算不算
 * 合法 session header」的 parse/guard 类函数）——reader/runtime 两侧谓词语义差异
 * 是不可统一的行为契约，各消费侧保留薄包装。新增导出前先核对设计 §1.5 基座内容
 * 收敛清单。
 */

export type {
  Entry,
  ImportDegradation,
  NormalizedSession,
  ParseResult,
  SessionHeader,
  SessionMessageRole,
} from './types.js'

export { parseSessionContent, parseSessionFile, UnknownMessageRoleError } from './parse.js'
export { serializeSession } from './serialize.js'
export { readFirstJsonlLine, readFirstJsonlLineSync } from './first-line.js'
export { sessionIdFromFileName } from './session-id.js'
export { normalizeZcodeRowId, ZCODE_ROW_ID_WIDTH } from './zcode-id.js'

export type {
  SessionOrigin,
  SessionOriginCodec,
  SessionOriginEnvelopeKind,
  LegacyOriginFacts,
  SessionOriginReadResult,
  CreateOriginInput,
} from './facet/session-origin.js'
export {
  InvalidSessionOriginMetaError,
  parseSessionOrigin,
  classifySessionOriginEnvelope,
  encodeSessionOrigin,
  deriveLegacyOrigin,
  deriveCreateOrigin,
  readSessionOrigin,
  applyOriginBackfill,
} from './facet/session-origin.js'
export type {
  SessionTranscriptRef,
  SessionOccupancy,
  SessionFacet,
  ManagedSessionFacetInput,
  SubagentSessionFacetInput,
} from './facet/session.js'
export { buildManagedSessionFacet, buildSubagentSessionFacet, sessionBelongsToSidebar } from './facet/session.js'
export type {
  TranscriptEntryLike,
  AssistantMessageStatus,
  UserMessageView,
  AssistantMessageView,
  SystemRecordPayload,
  SystemRecordView,
  TranscriptItem,
} from './facet/transcript.js'
export { foldTranscript } from './facet/transcript.js'
export { readResultWindow } from './facet/result-window.js'
export type {
  DeliveryProjectionState,
  DeliveryFacts,
  DeliveryEntryLike,
  OutboxMessageLike,
  DeliveryStoreRecordLike,
} from './facet/delivery-projection.js'
export {
  initialDeliveryFacts,
  projectDeliveryState,
  attemptedFacts,
  failedFacts,
  deferralFacts,
  retryAcceptedFacts,
  resendFacts,
  deliveredFacts,
  factsFromDeliveryEntry,
  factsFromOutboxMessage,
  factsFromDeliveryRecord,
} from './facet/delivery-projection.js'
export type {
  SessionEndpoint,
  SessionRelationKind,
  SessionRelation,
  TopologyInput,
} from './facet/topology.js'
export { deriveSessionRelations } from './facet/topology.js'
