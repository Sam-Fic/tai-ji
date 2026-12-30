/**
 * chat store —— defineStore 薄包装（P3 chat 域绞杀 w4）。
 *
 * [归位] store 主体逻辑（messages 分区 / isGenerating 派生 / finalizeSession 收尾 /
 * pendingSend 生命周期 / LRU 驱逐 / changeset / handoff / retry-queue 子域）已迁
 * @taiji/core/domain/chat/store.ts 的 createChatStore factory（IF1 契约）。
 * 本文件做三件事：
 *
 * 1. defineStore('chat', () => createChatStore(...)) 注册到 pinia（core 不绑 store id，
 *    pinia store 注册是 shell 关切，factory + wrapper 模式对齐 handoff IF1）。
 *    [B9] viewedVids panel 枚举豁免源经 features 层装配模块注册（composables/features/
 *    chat/viewed-vids-linkage.ts）——stores 间禁止互相 import → 装配外置到 features 层。
 * 2. [M2-c btw 重载链] setupBtwReplayWatch(store)——drawer 选中 btw 线时经既有
 *    getHistory 通路回放文件历史注入本 store 分区（详见 ./btw-replay.ts 头注释）；
 *    watch 绑定 store effect scope，$dispose 随 store 回收。
 *
 * [P4 s5 w2] 原唯一跨域依赖 openTasksPanelOnFirstData 回调（首数据到达开 tasks panel）
 * 已随 tasks 域删除一并移除（回调衔接的 useSideDrawer.open('tasks')/setPendingOpenForSid
 * 与 tasks store 同批删除）。
 *
 * ~30 个 useChatStore 消费方 import '@/stores/chat' 不变（factory + wrapper 模式下
 * useChatStore 仍在 renderer，零消费方 churn）。
 *
 * 历史：原文件 906 行（defineStore setup 函数体 + 10 个模块级 helper），w4 全部迁 core。
 * re-export（LRU_MAX_SESSIONS / RetryState /
 * FinalizeReason）保持消费方兼容（chat-lru.test.ts /
 * RetryIndicator.vue / QueueBubble.vue 等）。
 */
import { defineStore } from 'pinia'
import { createChatStore, setGapHistoryRefreshPort } from '@taiji/core'
import { historyWindowFromReply, snapshotMetaFromReply } from '@taiji/core/domain/chat'
import { extractMainSessionId } from '@taiji/shared'
import { session as sessionApi, chat as chatApi } from '@/api'
import { useSubagentStore } from './subagent'
import '@/composables/features/chat/viewed-vids-linkage'
import { setupBtwReplayWatch } from './btw-replay'

export const useChatStore = defineStore('chat', () => {
  const store = createChatStore({
    // [B2 subagent-stream-chunk §4.3] subagent 流状态拉取执行器：core 状态机的失步/接入
    // 拉取经此执行 session.getSubagentStreamState RPC（renderer 是唯一发 RPC 的层，core
    // 不直接依赖 transport）。virtualId 三段式内嵌 mainSessionId（shared 单一实现解析）；
    // subagentId 即 subagentId（tee 帧口径）。响应回灌 core 状态机按序判定（§4.3 四分支在
    // streaming-state-machine）；失败（断连/错误回执 reject）由 core 在途去重表 settle 清槽。
    subagentStreamPull: (virtualId, subagentId) =>
      sessionApi.getSubagentStreamState(extractMainSessionId(virtualId), subagentId),
    // [subagent-live-stream-resync] subagent 历史重拉执行器：seq 空洞 resync 帧到达时经此
    // 重拉全量历史（fetchAndInject → session.getSubagentHistory → seedSubagentHistory 按
    // message id 去重合并，已到达的 live entry 不丢）。与 useSubagentTabData.loadSubagentVirtual
    // Partition 是同一调用链（fetchAndInject 单点）——跨 store 编排经注入回调（subagent store
    // 不 import chat store；此处 chat store 装配点惰性取 subagent store 的拉取动作，单向无环）。
    subagentHistoryResync: (virtualId, subagentId) =>
      useSubagentStore().fetchAndInject(
        extractMainSessionId(virtualId),
        subagentId,
        (id, msgs) => store.seedSubagentHistory(id, msgs),
      ),
  })
  // [chat-log filelog F05] ordinal 订阅 gap 兜底端口：resubscribeAll 的 subscribe reply 缺
  // 快照段（gap=true 且无 pathVersion）时由本编排拉一次 session.history 整体替换——这是
  // core 触发历史刷新的唯一注入通路（原 onNeedsHistoryRefresh option 是死契约，dmg-r1-4
  // 删除；session.history 拉取是 renderer 职责，core 经端口注入）。
  setGapHistoryRefreshPort(refreshHistoryAfterGap)
  // [M2-c btw 重载链] 重开线回放接线：drawer 选中线翻出时文件 → 分区（applyEntry 派生视图）
  setupBtwReplayWatch(store)
  return store
})

/** 重同步缺口的历史整体刷新（表外序号缺口与订阅 gap 共用编排）。 */
function refreshHistoryAfterGap(sessionId: string): void {
  void chatApi.getHistory(sessionId, { reason: 'reconnect' }).then((reply) => {
    // [filelog M2-a] 快照元数据归一单源（原逐字段手抄展开）
    useChatStore().reconcileHistory(sessionId, reply.messages, historyWindowFromReply(reply), snapshotMetaFromReply(reply))
  }).catch((error: unknown) => {
    console.warn(`[chat] history refresh after ordinal gap failed for ${sessionId}:`, error)
  })
}

// re-export 供外部消费（测试 / 组件读常量与类型），保持原 chat.ts 的 export 形状
export { LRU_MAX_SESSIONS } from '@taiji/core'
export type { RetryState, FinalizeReason } from '@taiji/core'
