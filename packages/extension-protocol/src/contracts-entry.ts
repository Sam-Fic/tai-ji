/**
 * `@zhushanwen/extension-protocol/contracts` 子出口聚合——仅 re-export contracts
 * 域（customType 双 schema 索引与产出点断言）的既有公共符号，导出名与原 index
 * 桶出口逐字一致，无其它逻辑。
 *
 * 为什么是独立子出口：contracts/index.ts 全量急切 import 94 个 schema 模块组成
 * `CONTRACTS` 索引，经主 index 桶出口装载会把 ~0.1s 冷载成本传染给每一个裸名
 * 消费方（含 @taiji/shared 全部消费者）。contracts 不再进 index 桶出口——需要
 * CONTRACTS / assert / 单契约常量的消费方（shared message.ts、各 extension 通知
 * 链、runtime）从本子出口 import；只要裸名 barrel 的消费方结构性不触达 contracts
 * 索引（不依赖 tree-shake 行为）。CONTRACTS 索引单源仍是 contracts/index.ts。
 */

export { CONTRACTS } from './contracts/index'
export type { ContractCustomType, ExtensionLogCustomType, ExtensionLogName } from './contracts/index'
export { assertDetails, assertContractPayload, CompatContractViolation } from './contracts/assert'
export { DELIVERY_PORT_ACK_VERSION } from './contracts/delivery-port-ack'
export { DELIVERY_PORT_OUTBOX_VERSION } from './contracts/delivery-port-outbox'
export { SubagentBgNotifyRecordSchema, SubagentBgNotifyContract as SUBAGENT_BG_NOTIFY_CONTRACT } from './contracts/subagent-bg-notify'
export { WorkflowResultContract as WORKFLOW_RESULT_CONTRACT } from './contracts/workflow-result'
export { ManagedSessionNotifyContract as MANAGED_SESSION_NOTIFY_CONTRACT } from './contracts/managed-session-notify'
export { BackgroundBashContract as BACKGROUND_BASH_CONTRACT } from './contracts/background-bash'
export { PendingUnregisterContract as PENDING_UNREGISTER_CONTRACT } from './contracts/pending__unregister'
export type { SubagentBgNotifyProducer } from './contracts/subagent-bg-notify'
export type { WorkflowResultProducer } from './contracts/workflow-result'
export type { ManagedSessionNotifyProducer } from './contracts/managed-session-notify'
