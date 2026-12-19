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
 *   + 客户端 outcome-only 兜底派生视图（U4 A8，判定先行）
 *   + 空历史时 task 用户气泡种入（drawer-blank u2：outcome 先行、seed 复用分区空检查随后，
 *   判定顺序即优先级）
 * - agentcall 两段式：快照只读，仅拉历史（D4：不接实时流式；现余 drawer workflow tab
 *   入口）+ 登记虚拟 key 到主 session 清理映射（[MUST_FIX 1]，防 deleteSession 泄漏）
 * - 三段式管线的消费方除 drawer 外还有 workflow-viz agent tab（经独立 streamScope
 *   接入，组件卸载自停）——同一套拉历史 + 订阅 + 兜底编排，零新链
 */
import { ref, type ComputedRef } from 'vue'
import { useChatStore } from '@/stores/chat'
import { usePanelStore } from '@/stores/panel'
import {
  useSubagentStore,
  isSubagentVirtualId,
  extractSubagentId,
  extractMainSessionId,
} from '@/stores/subagent'
import {
  useWorkflowStore,
  isAgentCallVirtualId,
  extractAgentCallSessionId,
} from '@/stores/workflow'
import { getAgentCallHistory } from '@taiji/core/transport/api/domains/session'
import type { Message, SubagentRecord } from '@taiji/shared'
import { DEFAULT_ENGINE_ID } from '@/constants/engine-icons'
import { toErrorMessage } from '@taiji/core'

export interface SubagentTabDataDeps {
  /** 当前选中 subagent 的 record（组件 computed；三段式虚拟 id 才有，agentcall 两段式为 null） */
  currentRecord: ComputedRef<SubagentRecord | null>
  /** 兜底派生视图的「无结果」文案（i18n key 由组件注入，composable 不绑 useI18n） */
  noOutcomeText: () => string
  /**
   * [可视化] agentcall 快照的归属主 session 显式覆盖（可选；缺省回落焦点 pane 的
   * focusedSessionId——SubagentTab 现状行为不变）。workflow-viz overlay 的 agent tab
   * 必传：overlay 绑定发起 session（D11⑤ 不随焦点切换），焦点漂移窗口内的信号重新拉取
   * 若走焦点 session 会打错分区且清理映射登记错位。
   */
  agentcallMainSid?: () => string | undefined
  /**
   * 流式订阅 scope token（可选；缺省 STREAM_SCOPE = drawer 单例语义）。多消费方并存
   * 时必须各持独立 token——workflow-viz agent tab 与 drawer 可能同时挂载（overlay 盖在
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

/** record 实际执行引擎（缺省映射 pi，与 runtime extractRecordEngine 同语义，D5） */
function recordEngine(record: SubagentRecord): string {
  return record.engine || DEFAULT_ENGINE_ID
}

/**
 * 客户端 outcome-only 兜底派生视图（读链空结果时，U4 A8）：形状对齐 runtime
 * subagent-engine-history 的 ③级 outcomeOnlyMessages（user task + result/error 摘要）。
 */
function outcomeFallbackMessages(record: SubagentRecord, noOutcomeText: string): Message[] {
  const base = record.startedAt ?? Date.now()
  const isErrorOutcome = record.result === undefined && record.error !== undefined
  const messages: Message[] = []
  if (record.task.length > 0) {
    messages.push({ id: `outcome-u-${record.subagentId}`, role: 'user', content: record.task, status: 'complete', timestamp: base })
  }
  messages.push({
    id: `outcome-a-${record.subagentId}`,
    role: 'assistant',
    content: record.result ?? record.error ?? noOutcomeText,
    status: isErrorOutcome ? 'error' : 'complete',
    timestamp: record.endedAt ?? base,
  })
  return messages
}

export function useSubagentTabData(deps: SubagentTabDataDeps) {
  const chatStore = useChatStore()
  const panelStore = usePanelStore()
  const subagentStore = useSubagentStore()
  const workflowStore = useWorkflowStore()

  // 订阅 scope token：缺省 drawer 单例；多消费方（wf-viz agent tab）传独立 token
  const streamScope = deps.streamScope ?? STREAM_SCOPE

  const loadError = ref<string | null>(null)

  /**
   * 按虚拟 id 类型分派加载（subagent 三段式 / agentcall 两段式，主体在对应 loader 内）。
   * - subagent 三段式：fetchAndInject 拉历史（返回值 = 拉取的 history；空历史不写分区，u1 契约）
   *   + 恒订阅 stream（E-4 / R3 消解：不再依赖 isRunning 陈旧缓存判定订阅时机——entry 帧
   *   消费走 routeInbound 兜底链不依赖 drawer，订阅打开即挂，非 running 时空转零成本；B2 后
   *   同一订阅承担 delta/chunk/clear 三路分派 + 触发点①接入拉取，见 loadSubagentVirtualPartition
   *   内 B2 注释）
   *   空历史时兜底判定顺序即优先级（drawer-blank-fix 设计 §7.2）：①outcome 派生视图（非 pi）先行
   *   ②task 用户气泡种入随后——两判定共用分区空检查，①命中或 E-4 已派生时②自然跳过
   * - agentcall 两段式：快照只读，仅拉历史（D4：不接实时流式）
   */
  async function loadSubagentData(vid: string): Promise<void> {
    loadError.value = null
    try {
      if (isSubagentVirtualId(vid)) {
        await loadSubagentVirtualPartition(vid)
      } else if (isAgentCallVirtualId(vid)) {
        await loadAgentCallSnapshot(vid)
      }
    } catch (e) {
      loadError.value = toErrorMessage(e)
    }
  }

  /** subagent 三段式主体：拉历史 + 空历史两段兜底 + 恒订阅。 */
  async function loadSubagentVirtualPartition(vid: string): Promise<void> {
    const mainSessionId = extractMainSessionId(vid)
    const subId = extractSubagentId(vid)
    const history = await subagentStore.fetchAndInject(mainSessionId, subId, (id, msgs) => chatStore.seedSubagentHistory(id, msgs))
    // 空历史兜底判定顺序即优先级（drawer-blank-fix 设计 §7.2，顺序写死禁止颠倒）：
    // ① outcome 先行 → ② task 种入随后；①命中后分区非空 → ②自然跳过（靠分区空检查）。
    // ① U4 A8 兜底：非 pi record 读链异常返回空（③级保底失效等异常形态）→ 客户端
    // outcome 派生视图顶上，详情页不白屏。pi 空结果行为不变（正常空 session 也可能是空）。
    const record = deps.currentRecord.value
    if (
      record &&
      recordEngine(record) !== DEFAULT_ENGINE_ID &&
      chatStore.getMessages(vid).length === 0 &&
      (record.result !== undefined || record.error !== undefined)
    ) {
      chatStore.setMessages(vid, outcomeFallbackMessages(record, deps.noOutcomeText()))
    }
    // ② task 种入判定随后（drawer-blank-fix 设计 §7.2）：空历史 × 分区空 × task 非空 →
    // 种入 record.task 用户气泡（来自侧边栏已在 record，零额外 RPC 秒开初始态）。①命中或
    // E-4 已派生（u1 空历史不擦）时分区非空 → 自然跳过，不加额外排除条件。
    // history.length === 0 即「空历史」前提（fetchAndInject 返回值消费点）；非 pi 无 outcome
    // 的 seed 可达场景 = runtime 磁盘扫描滞后窗口（设计 §5.1 变体）。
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
    // 恒订阅（U8 scope token；E-4 R3 消解点：订阅时机与 record 状态机解耦）。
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
        // degraded 字段写同一 per-(virtualId, recordId) 位（core 状态机单点）。
        markDegraded: (id, recId) => chatStore.markSubagentStreamDegraded(id, recId),
      },
    )
  }

  /** agentcall 两段式主体：快照只读拉历史 + 主 session 清理映射登记。 */
  async function loadAgentCallSnapshot(vid: string): Promise<void> {
    // D4：agentcall 快照只读。mainSid 优先取显式覆盖（overlay agent tab 绑定发起
    // session，D11⑤），缺省回落焦点 pane（虚拟 id 两段式不含 mainSid）。
    const mainSessionId = deps.agentcallMainSid?.() ?? panelStore.focusedSessionId
    if (!mainSessionId) return
    const acsId = extractAgentCallSessionId(vid)
    const history = await getAgentCallHistory(mainSessionId, acsId)
    chatStore.setMessages(vid, history)
    // [MUST_FIX 1] 登记 agentcall 虚拟 key 到主 session 清理映射：agentcall 两段式无 mainSid
    // 前缀，LRU isVirtualKeyOf 覆盖不到，deleteSession 须经此映射清 agentcall 虚拟分区（防泄漏）。
    // 原 overlay 时代由 workflow.selectAgentCall 内部登记；overlay 移除后 SubagentTab 显式接管。
    workflowStore.registerAgentCall(mainSessionId, vid)
  }

  /** 停止当前 scope 的 stream 订阅（切换 subagent / 组件卸载时调） */
  function stopSubagentStream(): void {
    subagentStore.stopStream(streamScope)
  }

  return { loadError, loadSubagentData, stopSubagentStream, recordEngine }
}
