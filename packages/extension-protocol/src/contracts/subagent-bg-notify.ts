import { Type, type Static } from 'typebox'

const FailureRetryability = Type.Union([Type.Literal(true), Type.Literal(false), Type.Literal('conditional')])
const FailureCause = Type.Union([
  Type.Object({ class: Type.Literal('provider'), kind: Type.Union([Type.Literal('rate_limited'), Type.Literal('protocol_unsupported')]), retryable: FailureRetryability, retryAfterMs: Type.Optional(Type.Number()), raw: Type.String() }, { additionalProperties: false }),
  Type.Object({ class: Type.Literal('harness'), kind: Type.Union([Type.Literal('turn_budget_exhausted'), Type.Literal('timeout')]), retryable: FailureRetryability, retryAfterMs: Type.Optional(Type.Number()), raw: Type.String(), budget: Type.Optional(Type.Object({ used: Type.Number(), limit: Type.Number() }, { additionalProperties: false })) }, { additionalProperties: false }),
  Type.Object({ class: Type.Literal('agent'), kind: Type.Literal('no_deliverable'), retryable: FailureRetryability, retryAfterMs: Type.Optional(Type.Number()), raw: Type.String() }, { additionalProperties: false }),
  Type.Object({ class: Type.Literal('user'), kind: Type.Literal('cancelled'), retryable: FailureRetryability, retryAfterMs: Type.Optional(Type.Number()), raw: Type.String() }, { additionalProperties: false }),
  Type.Object({ class: Type.Literal('engine'), kind: Type.String({ minLength: 8 }), retryable: FailureRetryability, retryAfterMs: Type.Optional(Type.Number()), raw: Type.String() }, { additionalProperties: false }),
])

function recordSchema(legacy: boolean) {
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
    outcome: Type.Optional(Type.Union([Type.Literal('completed'), Type.Literal('failed'), Type.Literal('cancelled')])),
    round: Type.Optional(Type.Number()),
    notifyId: Type.Optional(Type.String({ minLength: 1 })),
    sessionFile: Type.Optional(Type.String()),
    epoch: Type.Optional(Type.Number()),
    dedupKey: Type.Optional(Type.String()),
    totalRounds: Type.Optional(Type.Number()),
    lastRoundFailure: Type.Optional(FailureCause),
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
