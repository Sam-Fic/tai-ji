import { Type, type Static } from 'typebox'

const FailureRetryability = Type.Union([Type.Literal(true), Type.Literal(false), Type.Literal('conditional')])

// [S-1-4] FailureCause 单源权威：wire 校验 schema 与 TS 类型（Static）同出处导出，
// subagent-core execution/pi/types.ts（别名 re-export）与 shared subagent.ts（双向
// 可赋值类型锁）均对齐到本处，不再各自手写副本。engine kind 必须停留在判定器可判定
// 子集内：TemplateLiteral 编译出 pattern（^engine_.*$），而 pattern 是越界关键词——
// 契约面出现即 COMPAT_UNDECIDABLE 红灯（docs/independent-update/api.md 包含判定器
// 规则表），故 wire schema 只表达长度下界 minLength:7（TS 模板 `engine_${string}` 的
// 合法下界 'engine_'，不接受更短值域）；前缀面由 TS 模板类型与运行时对偶
// （retry-rules narrowClassificationRule 的 startsWith('engine_') 准入门）承载，
// FailureCauseContract 在 Static 之上把 engine kind 收窄回模板面以维持类型锁。
export const FailureCauseSchema = Type.Union([ // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
  Type.Object({ class: Type.Literal('provider'), kind: Type.Union([Type.Literal('rate_limited'), Type.Literal('protocol_unsupported')]), retryable: FailureRetryability, retryAfterMs: Type.Optional(Type.Number()), raw: Type.String() }, { additionalProperties: false }),
  Type.Object({ class: Type.Literal('harness'), kind: Type.Union([Type.Literal('turn_budget_exhausted'), Type.Literal('timeout')]), retryable: FailureRetryability, retryAfterMs: Type.Optional(Type.Number()), raw: Type.String(), budget: Type.Optional(Type.Object({ used: Type.Number(), limit: Type.Number() }, { additionalProperties: false })) }, { additionalProperties: false }),
  Type.Object({ class: Type.Literal('agent'), kind: Type.Literal('no_deliverable'), retryable: FailureRetryability, retryAfterMs: Type.Optional(Type.Number()), raw: Type.String() }, { additionalProperties: false }),
  Type.Object({ class: Type.Literal('user'), kind: Type.Literal('cancelled'), retryable: FailureRetryability, retryAfterMs: Type.Optional(Type.Number()), raw: Type.String() }, { additionalProperties: false }),
  Type.Object({ class: Type.Literal('engine'), kind: Type.String({ minLength: 7 }), retryable: FailureRetryability, retryAfterMs: Type.Optional(Type.Number()), raw: Type.String() }, { additionalProperties: false }),
])
type FailureCauseWire = Static<typeof FailureCauseSchema>
export type FailureCauseContract =
  | Exclude<FailureCauseWire, { class: 'engine' }>
  | (Omit<Extract<FailureCauseWire, { class: 'engine' }>, 'kind'> & { kind: `engine_${string}` })

function recordSchema(legacy: boolean) {
  // [Batch B/C 改名] wire 键 outcome→turnOutcome / round→turn / epoch→reopenGeneration /
  // totalRounds→totalTurns / lastRound*→lastTurn*。新旧键并存为 Optional（写侧只写
  // 新键；旧键保一代读容忍——存量主 session details 条目的旧键经 shared
  // parseBgNotifyDetails / stripUnknown 双层消化）。旧 epoch 键读侧忽略（C-5 裁决，
  // 不入 schema——stripUnknown 剥离即归世代 0 语义）。legacy 参数只承载 status 词表
  // 与 closedReason 值域的历史宽容（前代行为，零变化）；新旧键不做条件 spread——
  // TypeBox Static 对条件 spread 的类型推断会产出 unknown 字段位，破坏 satisfies 面。
  return Type.Object({
    id: Type.String({ minLength: 1 }),
    status: Type.Union([Type.Literal('running'), Type.Literal('closed'), ...(legacy ? [Type.Literal('done'), Type.Literal('failed'), Type.Literal('cancelled')] : [])]),
    agent: Type.String({ minLength: 1 }),
    model: Type.Optional(Type.String()),
    result: Type.Optional(Type.String()),
    error: Type.Optional(Type.String()),
    startedAt: Type.Number(),
    endedAt: Type.Optional(Type.Number()),
    patchFile: Type.Optional(Type.String()),
    closedReason: legacy ? Type.Optional(Type.String()) : Type.Optional(Type.Union([Type.Literal('parent-shutdown'), Type.Literal('parent-fork'), Type.Literal('parent-new'), Type.Literal('user-close'), Type.Literal('cancelled'), Type.Literal('gc'), Type.Literal('disconnected')])),
    turnOutcome: Type.Optional(Type.Union([Type.Literal('completed'), Type.Literal('failed'), Type.Literal('cancelled')])),
    outcome: Type.Optional(Type.Union([Type.Literal('completed'), Type.Literal('failed'), Type.Literal('cancelled')])),
    turn: Type.Optional(Type.Number()),
    round: Type.Optional(Type.Number()),
    notifyId: Type.Optional(Type.String({ minLength: 1 })),
    sessionFile: Type.Optional(Type.String()),
    reopenGeneration: Type.Optional(Type.Number()),
    dedupKey: Type.Optional(Type.String()),
    totalTurns: Type.Optional(Type.Number()),
    totalRounds: Type.Optional(Type.Number()),
    lastTurnFailure: Type.Optional(FailureCauseSchema),
    lastTurnStopReason: Type.Optional(Type.Union([Type.Literal('stop'), Type.Literal('error'), Type.Literal('aborted')])),
    lastTurnDisposition: Type.Optional(Type.Union([Type.Literal('started'), Type.Literal('queued'), Type.Literal('handled')])),
    lastRoundFailure: Type.Optional(FailureCauseSchema),
    lastRoundStopReason: Type.Optional(Type.Union([Type.Literal('stop'), Type.Literal('error'), Type.Literal('aborted')])),
    lastRoundDisposition: Type.Optional(Type.Union([Type.Literal('started'), Type.Literal('queued'), Type.Literal('handled')])),
  }, { additionalProperties: false })
}

export const SubagentBgNotifyRecordProducerSchema = recordSchema(false) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const SubagentBgNotifyRecordSchema = recordSchema(true) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const SubagentBgNotifyProducerSchema = Type.Union([ // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
  SubagentBgNotifyRecordProducerSchema,
  Type.Object({ batch: Type.Literal(true), items: Type.Array(SubagentBgNotifyRecordProducerSchema) }, { additionalProperties: false }),
])
export const SubagentBgNotifySchema = Type.Union([ // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
  SubagentBgNotifyRecordSchema,
  Type.Object({ batch: Type.Literal(true), items: Type.Array(SubagentBgNotifyRecordSchema) }, { additionalProperties: false }),
])
export type SubagentBgNotifyProducer = Static<typeof SubagentBgNotifyProducerSchema>
export type SubagentBgNotify = Static<typeof SubagentBgNotifySchema>
export const SubagentBgNotifyContract = {
  customType: 'subagent-bg-notify', payload: 'details', stripUnknown: true,
  producerSchema: SubagentBgNotifyProducerSchema, schema: SubagentBgNotifySchema, isCompleteNotify: true,
} as const
