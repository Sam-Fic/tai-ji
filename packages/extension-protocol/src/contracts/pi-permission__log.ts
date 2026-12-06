import { Type, type Static } from 'typebox'

export const ExtensionLogPiPermissionProducerSchema = Type.Object({timestamp:Type.Number(),level:Type.Union([Type.Literal('debug'),Type.Literal('info'),Type.Literal('warn'),Type.Literal('error')]),message:Type.String(),data:Type.Optional(Type.Object({}, {additionalProperties:true}))}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const ExtensionLogPiPermissionSchema = ExtensionLogPiPermissionProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type ExtensionLogPiPermissionProducer = Static<typeof ExtensionLogPiPermissionProducerSchema>
export type ExtensionLogPiPermission = Static<typeof ExtensionLogPiPermissionSchema>
export const ExtensionLogPiPermissionContract = {customType:'pi-permission:log',payload:'data',stripUnknown:true,producerSchema:ExtensionLogPiPermissionProducerSchema,schema:ExtensionLogPiPermissionSchema} as const
