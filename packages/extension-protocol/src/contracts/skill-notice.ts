import { Type, type Static } from 'typebox'

// reason 值域单源在 @taiji/shared SKILL_NOTICE_REASONS（六值）；此处以 String 登记
// 值域（契约面向持久化载荷形状，值域收窄由产出点 readString + SKILL_NOTICE_REASONS
// include 守卫承担——畸形 reason 丢弃不投影）。
export const SkillNoticeProducerSchema = Type.Object({reason:Type.String(),skills:Type.Array(Type.String()),clientUuid:Type.Optional(Type.String())}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const SkillNoticeSchema = SkillNoticeProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type SkillNoticeProducer = Static<typeof SkillNoticeProducerSchema>
export type SkillNotice = Static<typeof SkillNoticeSchema>
export const SkillNoticeContract = {customType:'skill-notice',payload:'details',stripUnknown:true,producerSchema:SkillNoticeProducerSchema,schema:SkillNoticeSchema} as const
