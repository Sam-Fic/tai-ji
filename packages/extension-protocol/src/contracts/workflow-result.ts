import { Type, type Static } from 'typebox'

export const WorkflowResultProducerSchema = Type.Object({ // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
  runId: Type.String({ minLength: 1 }), name: Type.String(), status: Type.Literal('done'),
  reason: Type.Union([Type.Literal('completed'), Type.Literal('failed'), Type.Literal('aborted'), Type.Literal('budget_limited'), Type.Literal('time_limited'), Type.Literal('partially_succeeded')]), traceLength: Type.Number(), notifyId: Type.String({ minLength: 1 }),
  outcome: Type.Union([Type.Literal('done'), Type.Literal('failed'), Type.Literal('cancelled'), Type.Literal('time_limited'), Type.Literal('partially_succeeded')]),
  errorCode: Type.Optional(Type.String()),
  resultSummary: Type.Optional(Type.String()), artifactsDir: Type.Optional(Type.String()), eventsJournalPath: Type.Optional(Type.String()),
  failedMembers: Type.Optional(Type.Array(Type.Object({ taskIndex: Type.Number(), cause: Type.String() }, { additionalProperties: false }))),
  partialMembers: Type.Optional(Type.Array(Type.Object({ taskIndex: Type.Number(), missing: Type.Array(Type.String()) }, { additionalProperties: false }))),
}, { additionalProperties: false })
export const WorkflowResultSchema = Type.Object({ // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
  runId: Type.String({ minLength: 1 }), name: Type.Optional(Type.String()), status: Type.Optional(Type.String()),
  reason: Type.Optional(Type.String()), traceLength: Type.Optional(Type.Number()), notifyId: Type.Optional(Type.String({ minLength: 1 })),
  outcome: Type.Optional(Type.Union([Type.Literal('done'), Type.Literal('failed'), Type.Literal('cancelled'), Type.Literal('time_limited'), Type.Literal('partially_succeeded')])),
  errorCode: Type.Optional(Type.String()), resultSummary: Type.Optional(Type.String()), artifactsDir: Type.Optional(Type.String()), eventsJournalPath: Type.Optional(Type.String()),
  failedMembers: Type.Optional(Type.Array(Type.Object({ taskIndex: Type.Number(), cause: Type.String() }, { additionalProperties: false }))),
  partialMembers: Type.Optional(Type.Array(Type.Object({ taskIndex: Type.Number(), missing: Type.Array(Type.String()) }, { additionalProperties: false }))),
}, { additionalProperties: false })
export type WorkflowResultProducer = Static<typeof WorkflowResultProducerSchema>
export type WorkflowResult = Static<typeof WorkflowResultSchema>
export const WorkflowResultContract = { customType: 'workflow-result', payload: 'details', stripUnknown: true, producerSchema: WorkflowResultProducerSchema, schema: WorkflowResultSchema, isCompleteNotify: true } as const
