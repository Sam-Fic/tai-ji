/**
 * SubagentTab 对话流数据编排（chat store ops 范围消费收尾，renderer-deepening D6/u6.1）。
 *
 * 从 SubagentTab.vue 内联编排下沉而来（行为逐字等价）：组件只保留 readers 面消费
 * （getMessages），写虚拟分区（setMessages / applySubagentStreamDelta /
 * finalizeSubagentStream）属 chat store ops 面——taste-lint 规则
 * no-chat-ops-in-components 禁止组件直取，编排动作归 composable 层。
 *
 * 职责（原组件 loadSubagentData 全量迁移 + drawer-blank 修复 u2 增补）：
 * - subagent 三段式虚拟 id：fetchAndInject 拉历史（空历史不写分区，u1）+
 *   恒订阅 stream（E-4 / R3 消解：不依赖 isRunning 陈旧缓存判定订阅时机；B2 后该订阅
 *   承担 delta/chunk/clear 三路分派 + 触发点①接入拉取——本文件是三触发点唯一生产
 *   接线点，见 loadSubagentVirtualPartition 内 B2 注释）
 *   + 空历史时 task 用户气泡种入（drawer-blank u2：分区空检查 × task 非空判定）
 * - 三段式管线的消费方除 drawer 外还有 workflow-next 步骤对话 pane（经独立 streamScope
 *   接入，组件卸载自停）——同一套拉历史 + 订阅 + 兜底编排，零新链
 */
import { ref, type ComputedRef } from 'vue'
import { useChatStore } from '@/stores/chat'
import {
  useSubagentStore,
  isSubagentVirtualId,
  extractSubagentId,
  extractMainSessionId,
} from '@/stores/subagent'
import type { Subagent } from '@taiji/shared'
import { toErrorMessage } from '@taiji/core'

export interface SubagentTabDataDeps {
  /** 当前选中 subagent 的子代理（组件 computed） */
  currentRecord: ComputedRef<Subagent | null>
  /** 「无结果」文案（i18n key 由组件注入；历史非 pi 引擎 outcome 兜底已随多引擎退役，现为可选——仅对话 pane 调用点仍传入） */
  noOutcomeText?: () => string
  /**
   * 流式订阅 scope token（可选；缺省 STREAM_SCOPE = drawer 单例语义）。多消费方并存
   * 时必须各持独立 token——workflow-next 步骤对话 pane 与 drawer 可能同时挂载（overlay 盖在
   * 面板之上，drawer 不卸载），共用 token 会互相停掉对方的订阅。
   */
  streamScope?: string
}

/**
 * subscribeStream 的 drawer scope token（U8 已落地）。
 * subagent store 的 streamUnsub 是单例 Map<scope, unsub>，按此 token keyed（非 panelId）。
 * drawer 单实例同一时刻只订阅一个 subagent：切换 selectedSubagentId 时先 stop 清旧，
 * 再 subscribeStream 起新（同 token 覆盖，store 内部先 stop 再 set）。
 */
const STREAM_SCOPE = 'drawer:subagent'

export function useSubagentTabData(deps: SubagentTabDataDeps) {
  const chatStore = useChatStore()
  const subagentStore = useSubagentStore()

  // 订阅 scope token：缺省 drawer 单例；多消费方（wf-viz agent tab）传独立 token
  const streamScope = deps.streamScope ?? STREAM_SCOPE

  const loadError = ref<string | null>(null)

  /**
   * 按虚拟 id 类型分派加载（subagent 三段式；非虚拟 id 不加载）。
   * - subagent 三段式：fetchAndInject 拉历史（返回值 = 拉取的 history；空历史不写分区，u1 契约）
   *   + 恒订阅 stream（E-4 / R3 消解：不再依赖 isRunning 陈旧缓存判定订阅时机——entry 帧
   *   消费走 routeInbound 兜底链不依赖 drawer，订阅打开即挂，非 running 时空转零成本；B2 后
   *   同一订阅承担 delta/chunk/clear 三路分派 + 触发点①接入拉取，见 loadSubagentVirtualPartition
   *   内 B2 注释）
   *   空历史 × 分区空 × task 非空 → task 用户气泡种入（drawer-blank-fix 设计 §7.2）
   */
  async function loadSubagentData(vid: string): Promise<void> {
    loadError.value = null
    try {
      if (isSubagentVirtualId(vid)) {
        await loadSubagentVirtualPartition(vid)
      }
    } catch (e) {
      loadError.value = toErrorMessage(e)
    }
  }

  /** subagent 三段式主体：拉历史 + 空历史 task 种入 + 恒订阅。 */
  async function loadSubagentVirtualPartition(vid: string): Promise<void> {
    const mainSessionId = extractMainSessionId(vid)
    const subId = extractSubagentId(vid)
    const history = await subagentStore.fetchAndInject(mainSessionId, subId, (id, msgs) => chatStore.seedSubagentHistory(id, msgs))
    const record = deps.currentRecord.value
    // task 种入判定（drawer-blank-fix 设计 §7.2）：空历史 × 分区空 × task 非空 →
    // 种入 record.task 用户气泡（来自侧边栏已在子代理，零额外 RPC 秒开初始态）。
    // history.length === 0 即「空历史」前提（fetchAndInject 返回值消费点）。
    if (
      record &&
      history.length === 0 &&
      chatStore.getMessages(vid).length === 0 &&
      record.task.length > 0
    ) {
      chatStore.setMessages(vid, [
        {
          id: `task-u-${record.subagentId}`,
          role: 'user',
          content: record.task,
          status: 'complete',
          timestamp: record.startedAt ?? Date.now(),
        },
      ])
    }
    // 恒订阅（U8 scope token；E-4 R3 消解点：订阅时机与子代理状态机解耦）。
    // [B2 subagent-stream-chunk §4.3] 第 7 参 chunk 通道回调束：增量 chunk / 定稿水位 /
    // 接入拉取（触发点①在订阅建立后执行，时序上已处于 fetchAndInject entry 基线恢复之后）
    // 三入口接 chat store ops 面；失步拉取的执行器（subagentStreamPull）在 chat store 装配点注入。
    subagentStore.subscribeStream(
      streamScope,
      mainSessionId,
      subId,
      vid,
      (id, lines) => chatStore.applySubagentStreamDelta(id, lines),
      (id) => chatStore.finalizeSubagentStream(id),
      {
        applyChunk: (id, recId, msgSeq, deltaSeq, delta) =>
          chatStore.applySubagentStreamChunk(id, recId, msgSeq, deltaSeq, delta),
        seal: (id, recId, msgSeq) => chatStore.sealSubagentStream(id, recId, msgSeq),
        requestState: (id, recId) => chatStore.requestSubagentStreamState(id, recId),
        // DC-8：session.subagentStreamDegraded 广播经本订阅 handler 分派到此——与拉取响应
        // degraded 字段写同一 per-(virtualId, subagentId) 位（core 状态机单点）；另由
        // applyDegradedFrame 触发 requestState 与下方历史重拉，主动对齐落盘内容。
        markDegraded: (id, recId) => chatStore.markSubagentStreamDegraded(id, recId),
        reloadHistory: (_vid, recId) => {
          void subagentStore
            .fetchAndInject(mainSessionId, recId, (vid, msgs) => chatStore.seedSubagentHistory(vid, msgs))
            .catch((e) => { loadError.value = toErrorMessage(e) })
        },
      },
    )
  }

  /** 停止当前 scope 的 stream 订阅（切换 subagent / 组件卸载时调） */
  function stopSubagentStream(): void {
    subagentStore.stopStream(streamScope)
  }

  return { loadError, loadSubagentData, stopSubagentStream }
}
