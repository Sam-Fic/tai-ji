/**
 * delivery 域门面（投递所有权内核 u3c 建，u5a 收编；D6 扩 peek/edit；消息域收敛扩 submit
 * ——失败行重试的「同内容重新提交」入口）——
 * delivery 域 RPC 的 renderer 侧唯一入口，形态对齐 `@/api` 门面：构建期按 VITE_MOCK
 * 切换 real / mock。
 *
 * 为什么独立于 `@/api` 门面三元：门面聚合的 `chat` 是 `isMock ? mockApi.chat : realChat`
 * 的联合类型，直取 union 成员在读侧可行但会把整域 chat 面暴露给调用方；本模块把
 * delivery 方法收窄为 `DeliverySurface`，签名从 core real 域类型派生（`Pick` 派生 alias），
 * 漂移在编译期红。
 *
 * [u5a 收编] 前身 mock 层分支（u3c 自建的三方法空响应对象）已删除：core mock
 * （`@taiji/core/transport/mock` 的 `chat`）已补齐 cancel/drain/resync，本模块回归纯切换
 * （real = core transport 域 / mock = core mock 域），与 `@/api` 的 `isMock ? mock : real`
 * 同款 DCE 形态（生产构建下 mock 分支随死分支摇除）。
 *
 * 消费方：composer 队列区（composables/panel/useQueueRows.ts——撤销/重试/编辑）、forceQuit 编排
 * （composables/features/sidebar/useSidebarSessionActions.ts）。
 */
import * as realChat from '@taiji/core/transport/api/domains/chat'
import * as mockChat from '@taiji/core/transport/mock'

/**
 * 方法签名契约：直接从 core real 域类型派生（`Pick`）——签名漂移在编译期红，不复制字面量。
 */
export type DeliveryCancel = typeof realChat.cancelDelivery
export type DeliveryDrain = typeof realChat.drainDelivery
export type DeliveryResync = typeof realChat.resyncDelivery
export type DeliveryPeek = typeof realChat.peekDelivery
export type DeliveryEdit = typeof realChat.editDelivery
export type DeliverySubmit = typeof realChat.submitDelivery

export interface DeliverySurface {
  cancelDelivery: DeliveryCancel
  drainDelivery: DeliveryDrain
  /** pending 投影拉取（消息域收敛：对账只读通道，reply = 当前仍 pending 的条目投影——不再承担重试语义） */
  resyncDelivery: DeliveryResync
  /** 条目全文取回（chat-flow-consistency D6）：✎ 编辑预填只读通道 */
  peekDelivery: DeliveryPeek
  /** 原位编辑（chat-flow-consistency D6）：发送侧替换条目内容且排队位置保持不变 */
  editDelivery: DeliveryEdit
  /** 统一提交（delivery.submit）：lane 由 runtime 内核判定，回执携带 runtime 生成的 messageId */
  submitDelivery: DeliverySubmit
}

const isMock = import.meta.env.VITE_MOCK === 'true'

/** delivery 域 RPC（构建期切换；生产构建下 mock 分支随死分支 DCE）。 */
export const delivery: DeliverySurface = isMock ? mockChat.chat : realChat
