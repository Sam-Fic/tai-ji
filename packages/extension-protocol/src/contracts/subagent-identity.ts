import { Type, type Static } from 'typebox'

// [Batch B-4] mode 键随 ExecutionMode 退出写入面（写侧不再写 mode；旧 identity entry 的
// mode 键读侧忽略）。producer 面只收现状写形态；消费面容忍旧键 mode（Batch B-4 前）
// 与 rootSessionId/parentRecordId（Batch A 前）——对齐 subagent-bg-notify 的双读面范式。
const identityBaseFields = {
  id: Type.String({ minLength: 1 }),
  agent: Type.String(),
  task: Type.String(),
  slug: Type.Optional(Type.String()),
  startedAt: Type.Number(),
  mainSessionId: Type.Optional(Type.String()),
  parentSubagentId: Type.Optional(Type.String()),
  depth: Type.Optional(Type.Number()),
  forkDepth: Type.Optional(Type.Number()),
  worktree: Type.Boolean(),
}

export const SubagentIdentityProducerSchema = Type.Object({ ...identityBaseFields }, { additionalProperties: false }) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const SubagentIdentitySchema = Type.Object({
  ...identityBaseFields,
  mode: Type.Optional(Type.Union([Type.Literal('background'), Type.Literal('chat')])),
  rootSessionId: Type.Optional(Type.String()),
  parentRecordId: Type.Optional(Type.String()),
}, { additionalProperties: false }) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type SubagentIdentityProducer = Static<typeof SubagentIdentityProducerSchema>
export type SubagentIdentity = Static<typeof SubagentIdentitySchema>
export const SubagentIdentityContract = {customType:'subagent-identity',payload:'data',stripUnknown:true,producerSchema:SubagentIdentityProducerSchema,schema:SubagentIdentitySchema} as const
