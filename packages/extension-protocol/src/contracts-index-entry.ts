/**
 * `@zhushanwen/extension-protocol/contracts-index` 子出口（全量层）——CONTRACTS
 * 双 schema 索引（contracts/index.ts 急切装载 94 个 schema 模块）与按 customType
 * 查全词表的 assertContractPayload（contracts/assert.ts）。
 *
 * 只有真实需要全索引的消费方从这里 import：delivery-port 的产出点断言
 * （deliver() 校验任意已登记 customType 载荷）、全索引审计测试。轻量消费方
 * （shared message.ts、各 extension 通知链）走 `./contracts` 轻量层——两层
 * 分界与传染规则见 contracts-entry.ts 头注。
 */

export { CONTRACTS } from './contracts/index'
export type { ContractCustomType, ExtensionLogCustomType, ExtensionLogName } from './contracts/index'
export { assertContractPayload } from './contracts/assert'
export {
  SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE,
  CrossSessionSendContract as SESSION_MANAGER_CROSS_SEND_CONTRACT,
  assertCrossSessionSendDetails,
} from './contracts/session-manager-cross-send'
