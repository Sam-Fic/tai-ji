/**
 * `@zhushanwen/extension-protocol/contracts` 子出口（轻量层）——schema 直持型
 * 符号聚合：断言纯核（assertDetails / CompatContractViolation，实体在
 * assert-core.ts）、完成通知轻量清单（complete-notify.ts，只装 3 个契约模块）、
 * 单契约常量。导出名与原 index 桶出口逐字一致，无其它逻辑。
 *
 * 分层契约（test-growth CPU 棘轮根因修复）：本出口禁止 re-export CONTRACTS /
 * assertContractPayload——它们的实体文件（contracts/index.ts / assert.ts）全量
 * 急切装载 94 个 schema 模块，任何轻符号从这里间接拉全索引就是传染（上一轮
 * 子出口收益为零的根因：子出口自身静态 re-export CONTRACTS）。需要按
 * customType 查全词表的消费方（delivery-port 产出点断言、全索引审计测试）走
 * 全量层子出口 `./contracts-index`；轻量消费方（shared message.ts、各 extension
 * 通知链）一律从本出口取符号，冷载结构性不触达全索引。
 *
 * 为什么是独立子出口：contracts 不进主 index 桶出口——只要裸名 barrel 的消费方
 * 结构性不触达 contracts（不依赖 tree-shake 行为）。CONTRACTS 索引单源仍是
 * contracts/index.ts（经 `./contracts-index` 暴露）。
 */

export { assertDetails, CompatContractViolation } from './contracts/assert-core'
export { COMPLETE_NOTIFY_CONTRACTS, COMPLETE_NOTIFY_CUSTOM_TYPES } from './contracts/complete-notify'
export type { CompleteNotifyContract } from './contracts/complete-notify'
export { QuotaWatchFinishedContract } from './contracts/quota-watch__finished'
export { QuotaWatchHintContract } from './contracts/quota-watch__hint'
export { DELIVERY_PORT_ACK_VERSION } from './contracts/delivery-port-ack'
export { DELIVERY_PORT_OUTBOX_VERSION } from './contracts/delivery-port-outbox'
export {
  SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE,
  CrossSessionSendContract as SESSION_MANAGER_CROSS_SEND_CONTRACT,
  assertCrossSessionSendDetails,
} from './contracts/session-manager-cross-send'
export { SubagentBgNotifyRecordSchema, FailureCauseSchema, SubagentBgNotifyContract as SUBAGENT_BG_NOTIFY_CONTRACT } from './contracts/subagent-bg-notify'
export { SubagentGroupNotifyContract as SUBAGENT_GROUP_NOTIFY_CONTRACT } from './contracts/subagent-group-notify'
export { WorkflowResultContract as WORKFLOW_RESULT_CONTRACT } from './contracts/workflow-result'
export { ManagedSessionNotifyContract as MANAGED_SESSION_NOTIFY_CONTRACT } from './contracts/managed-session-notify'
export { BackgroundBashContract as BACKGROUND_BASH_CONTRACT } from './contracts/background-bash'
export { PendingUnregisterContract as PENDING_UNREGISTER_CONTRACT } from './contracts/pending__unregister'
export type { SubagentBgNotifyProducer, FailureCauseContract } from './contracts/subagent-bg-notify'
export type { SubagentGroupNotifyProducer } from './contracts/subagent-group-notify'
export type { CrossSessionSendProducer } from './contracts/session-manager-cross-send'
export type { WorkflowResultProducer } from './contracts/workflow-result'
export type { ManagedSessionNotifyProducer } from './contracts/managed-session-notify'
