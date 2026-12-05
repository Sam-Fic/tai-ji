import { Type, type Static } from 'typebox'

export const BackgroundBashProducerSchema = Type.Object({taskId:Type.String({minLength:1}),command:Type.String({minLength:1}),durationMs:Type.Number(),endReason:Type.Union([Type.Literal('natural'),Type.Literal('timeout')]),exitCode:Type.Union([Type.Number(),Type.Null()])}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const BackgroundBashSchema = BackgroundBashProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type BackgroundBashProducer = Static<typeof BackgroundBashProducerSchema>
export type BackgroundBash = Static<typeof BackgroundBashSchema>

// allowAbsentPayload：本通道有显式登记的缺载荷生产面——base-tool-enhance 收殓补投
// （pending-reconcile deliverReapNotifications，orphaned / exited process-exit 两终态）
// 按「不谎报」裁决发 terminated 简报：收殓时点不存在时长/成败事实（orphaned 的
// durationMs 含属主死后滞留时长，展示误导），details 整体缺席而非编造字段。消费侧
// parseBackgroundBashDetails（@taiji/shared message.ts）对缺 details 降级 content
// 原文行（legacy-aware），渲染语义完整。主路径与 rejected 补投仍必过全字段 schema。
export const BackgroundBashContract = {customType:'background-bash',payload:'details',stripUnknown:true,producerSchema:BackgroundBashProducerSchema,schema:BackgroundBashSchema,allowAbsentPayload:true} as const
