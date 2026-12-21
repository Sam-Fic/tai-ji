import { Type, type Static } from 'typebox'

export const SubagentWorktreeRebuildConflictProducerSchema = Type.Object({subagentId:Type.Optional(Type.String({minLength:1})),path:Type.Optional(Type.String()),error:Type.Optional(Type.String())}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const SubagentWorktreeRebuildConflictSchema = SubagentWorktreeRebuildConflictProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type SubagentWorktreeRebuildConflictProducer = Static<typeof SubagentWorktreeRebuildConflictProducerSchema>
export type SubagentWorktreeRebuildConflict = Static<typeof SubagentWorktreeRebuildConflictSchema>
export const SubagentWorktreeRebuildConflictContract = {customType:'subagent:worktree-rebuild-conflict',payload:'data',stripUnknown:true,producerSchema:SubagentWorktreeRebuildConflictProducerSchema,schema:SubagentWorktreeRebuildConflictSchema} as const
