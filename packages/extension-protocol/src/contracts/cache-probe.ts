import { Type, type Static } from 'typebox'

const CACHE_PROBE_VERSION = 2

export const CacheProbeProducerSchema = Type.Object({v:Type.Literal(CACHE_PROBE_VERSION),seq:Type.Number(),baseline:Type.Optional(Type.Boolean()),startReason:Type.Optional(Type.Union([Type.Literal('start'),Type.Literal('resume'),Type.Literal('new'),Type.Null()])),cwd:Type.Optional(Type.String()),changed:Type.Optional(Type.Array(Type.String())),h:Type.Optional(Type.Object({}, {additionalProperties:true})),error:Type.Optional(Type.String())}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const CacheProbeSchema = CacheProbeProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type CacheProbeProducer = Static<typeof CacheProbeProducerSchema>
export type CacheProbe = Static<typeof CacheProbeSchema>
export const CacheProbeContract = {customType:'cache-probe',payload:'data',stripUnknown:true,producerSchema:CacheProbeProducerSchema,schema:CacheProbeSchema} as const
