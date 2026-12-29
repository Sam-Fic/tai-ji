/**
 * Session origin codec + 读侧 fallback（Slice A 共享只读 facet）。
 *
 * 唯一物理权威 = `<sessionFile>.meta.json` 的 `origin` 键（`{version:1, origin}`）：
 * 一旦落盘，读侧只认它，旧字段（header.parentSession / .handoff.json / .agent.json /
 * surface）不参与判型；fallback 只服务存量缺键；meta 里 origin 键存在但非法 =
 * fail-visible（抛错，不 fallback 猜测）。
 *
 * 前向兼容例外：封套 `version` 为未知版本（非 1）时不当损坏——按 legacy facts 降级读
 * （source='fallback'、backfill=null，绝不覆写未知版本的封套）。
 */

export type SessionOrigin =
  | { kind: 'direct' }
  | { kind: 'agent' }
  | { kind: 'fork'; sourceSessionId?: string }
  | { kind: 'handoff'; sourceSessionId: string }
  | { kind: 'btw' }
  | { kind: 'subagent' }

export interface SessionOriginCodec { // oe-exempt:20261227:framework:persisted origin codec contract (single representation)
  version: 1
  origin: SessionOrigin
}

export interface LegacyOriginFacts { // oe-exempt:20261227:framework:legacy origin input facts contract
  isSubagentSession: boolean
  spawnSource?: 'user' | 'agent'
  parentSession?: string
  handedOffFrom?: string
  surface?: 'sidebar' | 'btw'
}

export interface SessionOriginReadResult { // oe-exempt:20261227:framework:facet read result contract (future slices consume)
  origin: SessionOrigin
  source: 'meta' | 'fallback'
  /** 仅 source === 'fallback' 非空：回填计划（写盘动作由调用方 ensureSessionOrigin 执行）。 */
  backfill: SessionOriginCodec | null
}

/** meta.json 的 origin 键在场但非法（fail-visible，不 fallback、不覆写）。
 * metaPath = `<sessionFile>.meta.json`（已知路径的写端点 / ensureSessionOrigin 传入，
 * C-proc-21：错误文案携带路径与恢复动作）。 */
export class InvalidSessionOriginMetaError extends Error {
  readonly code = 'session_origin_meta_corrupt' as const
  constructor(metaPath?: string) {
    super(
      `${metaPath ?? 'session meta.json'} origin is invalid` +
        '（恢复动作：检查并备份该文件后修正 origin 封套（{version:1, origin}），或删除该文件让会话按 legacy 事实重新推导）',
    )
    this.name = 'InvalidSessionOriginMetaError'
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

/** 解析 `meta.json.origin` 的 codec 封套；非法返回 null（调用方决定 fail-visible）。 */
export function parseSessionOrigin(value: unknown): SessionOrigin | null {
  if (!isObject(value) || value.version !== 1) return null
  const origin = value.origin
  if (!isObject(origin)) return null
  const kind = origin.kind
  switch (kind) {
    case 'direct':
    case 'agent':
    case 'btw':
    case 'subagent':
      return { kind }
    case 'fork':
      if (origin.sourceSessionId === undefined) return { kind: 'fork' }
      if (!nonEmptyString(origin.sourceSessionId)) return null
      return { kind: 'fork', sourceSessionId: origin.sourceSessionId }
    case 'handoff':
      if (!nonEmptyString(origin.sourceSessionId)) return null
      return { kind: 'handoff', sourceSessionId: origin.sourceSessionId }
    default:
      return null
  }
}

export function encodeSessionOrigin(origin: SessionOrigin): SessionOriginCodec {
  return { version: 1, origin }
}

/** origin 封套分类（读写两侧唯一判据，S-2-2）：
 * - 'v1' = 合法 v1 封套（parseSessionOrigin 可解析）；
 * - 'opaque' = 未知 schema 版本（version 为数字且非 1）——前向兼容事实，不是损坏：读侧降级
 *   legacy facts（source='fallback'、backfill=null），写侧原样保留封套（不校验不覆写不抛）；
 * - 'corrupt' = origin 键在场但非法（fail-visible，读写两侧同判抛错）。 */
export type SessionOriginEnvelopeKind = 'v1' | 'opaque' | 'corrupt'

export function classifySessionOriginEnvelope(value: unknown): SessionOriginEnvelopeKind {
  if (parseSessionOrigin(value) !== null) return 'v1'
  if (isObject(value) && typeof value.version === 'number' && value.version !== 1) return 'opaque'
  return 'corrupt'
}

/**
 * 存量缺键 fallback（固定优先级，唯一序）：
 * isSubagentSession → handedOffFrom → parentSession → spawnSource==='agent' → surface==='btw' → direct。
 */
export function deriveLegacyOrigin(facts: LegacyOriginFacts): SessionOrigin {
  if (facts.isSubagentSession) return { kind: 'subagent' }
  if (nonEmptyString(facts.handedOffFrom)) return { kind: 'handoff', sourceSessionId: facts.handedOffFrom }
  if (nonEmptyString(facts.parentSession)) return { kind: 'fork', sourceSessionId: facts.parentSession }
  if (facts.spawnSource === 'agent') return { kind: 'agent' }
  if (facts.surface === 'btw') return { kind: 'btw' }
  return { kind: 'direct' }
}

export function readSessionOrigin(meta: unknown, legacy: LegacyOriginFacts): SessionOriginReadResult {
  if (isObject(meta) && Object.prototype.hasOwnProperty.call(meta, 'origin')) {
    const codec: unknown = meta.origin
    // 前向兼容：未知 schema 版本（非 1）是未来写方的事实，不是损坏——降级读 legacy
    // facts（source='fallback'）且不给回填计划（回填会覆写未知版本封套）。
    if (classifySessionOriginEnvelope(codec) === 'opaque') {
      return { origin: deriveLegacyOrigin(legacy), source: 'fallback', backfill: null }
    }
    const origin = parseSessionOrigin(codec)
    if (origin === null) throw new InvalidSessionOriginMetaError()
    return { origin, source: 'meta', backfill: null }
  }
  const origin = deriveLegacyOrigin(legacy)
  return { origin, source: 'fallback', backfill: encodeSessionOrigin(origin) }
}

/** 已有 origin 键时原样返回（不覆盖）；否则返回带 origin 的新对象（旧字段全保留）。 */
export function applyOriginBackfill(
  meta: Record<string, unknown>,
  codec: SessionOriginCodec,
): Record<string, unknown> {
  if (Object.prototype.hasOwnProperty.call(meta, 'origin')) return meta
  return { ...meta, origin: codec }
}

export interface CreateOriginInput { // oe-exempt:20261227:framework:create-time origin derivation input contract
  spawnSource?: 'user' | 'agent'
  forkSourceSessionId?: string
  handoffSourceSessionId?: string
  btw?: boolean
}

/**
 * 创建期 origin 派生（唯一序）：btw → handoff → fork → spawnSource==='agent' → direct。
 * handoff 的 sourceSessionId 必填非空（新写不得缺源）；空串/缺省不产 handoff（显式抛错，
 * 不静默降级成 direct——「从哪来」的事实不得靠猜）。
 */
export function deriveCreateOrigin(input: CreateOriginInput): SessionOrigin {
  if (input.btw === true) return { kind: 'btw' }
  if (input.handoffSourceSessionId !== undefined) {
    if (!nonEmptyString(input.handoffSourceSessionId)) {
      throw new Error('deriveCreateOrigin: handoff origin requires a non-empty sourceSessionId')
    }
    return { kind: 'handoff', sourceSessionId: input.handoffSourceSessionId }
  }
  if (input.forkSourceSessionId !== undefined) {
    return nonEmptyString(input.forkSourceSessionId)
      ? { kind: 'fork', sourceSessionId: input.forkSourceSessionId }
      : { kind: 'fork' }
  }
  if (input.spawnSource === 'agent') return { kind: 'agent' }
  return { kind: 'direct' }
}
