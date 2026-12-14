import { SubagentBgNotifyContract } from './subagent-bg-notify'
import { SubagentGroupNotifyContract } from './subagent-group-notify'
import { ManagedSessionNotifyContract } from './managed-session-notify'
import { QuotaWatchFinishedContract } from './quota-watch__finished'
import { WorkflowResultContract } from './workflow-result'

/**
 * 完成通知契约轻量清单：只装载 5 个 isCompleteNotify 契约模块，不经 contracts/index
 * 全量索引（94 模块）。派生谓词与 CONTRACTS 全索引侧逐字一致；轻量清单与全索引的
 * 一致性由 assert.test.ts 的 parity 用例双向锁定（多员/少员都红）——新增完成通知
 * 契约（contract 登记 isCompleteNotify: true）时必须把模块加进本清单。
 */
export const COMPLETE_NOTIFY_CONTRACTS = [
  SubagentBgNotifyContract,
  SubagentGroupNotifyContract,
  ManagedSessionNotifyContract,
  WorkflowResultContract,
  QuotaWatchFinishedContract,
].filter((contract) => 'isCompleteNotify' in contract && contract.isCompleteNotify === true)

export type CompleteNotifyContract = (typeof COMPLETE_NOTIFY_CONTRACTS)[number]

// 显式 Set<string>：与 shared message.ts 既有导出类型逐字一致（消费方 .has(entry.customType:
// string)），缺省推断会收窄成字面量联合 Set 令 string 成员查询编译期红。
export const COMPLETE_NOTIFY_CUSTOM_TYPES: Set<string> = new Set(
  COMPLETE_NOTIFY_CONTRACTS.map((contract) => contract.customType),
)
