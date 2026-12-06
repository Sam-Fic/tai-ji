import { Type, type Static } from 'typebox'

export const SubagentEngineChangedProducerSchema = Type.Object({source:Type.Literal('engine-change'),from:Type.String(),to:Type.String()}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const SubagentEngineChangedSchema = SubagentEngineChangedProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type SubagentEngineChangedProducer = Static<typeof SubagentEngineChangedProducerSchema>
export type SubagentEngineChanged = Static<typeof SubagentEngineChangedSchema>
export const SubagentEngineChangedContract = {customType:'subagent-engine-changed',payload:'details',stripUnknown:true,producerSchema:SubagentEngineChangedProducerSchema,schema:SubagentEngineChangedSchema} as const
