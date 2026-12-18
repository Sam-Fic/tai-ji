/**
 * useSubagentHeaderMeta —— drawer SubagentTab 的标题栏元信息与 tab 文案派生视图。
 *
 * 抽自 SubagentTab.vue（组件 script 行数红线 + 展示派生可单测）：两类虚拟 id 各自取数——
 * - 三段式 `subagent:<mainSid>:<subId>`：chat 域 record（subagentStore per-session 分区）
 * - 两段式 `agentcall:<acsId>`：workflow run 成员 call（workflowStore per-session 分区）
 *
 * 显示口径（两条域统一）：`agent` 是**短名**（`@taiji/shared` 的 displayAgentName——
 * record.agent / call.agent 是 agent ref 原始值，可能是 `.md` 绝对路径），`agentRef` 是
 * 完整原文，供 tab/标题栏的 hover 浮层（HoverCopy）展示与复制。窄列（tab 条、抽屉头）
 * 放不下绝对路径，短名是显示值、原文是数据事实，两者不合并。
 */
import { computed, type ComputedRef } from 'vue'
import { displayAgentName, type SubagentRecord, type WorkflowAgentCall } from '@taiji/shared'
import { extractMainSessionId, extractSubagentId, isSubagentVirtualId } from '@/stores/subagent'
import { extractAgentCallSessionId, isAgentCallVirtualId } from '@/stores/workflow'
import { resolveSubagentThinkingLevel } from './useSubagentModel'
import type { SubagentModelDisplayState } from './useSubagentModel'

/** 标题栏元信息形状（chat record 与 agentcall 快照两视图共用的派生视图）。 */
export interface SubagentHeaderMeta { // oe-exempt:20261127:framework:展示派生视图形状（composable 单实现返回契约）
  /** 显示用短名（basename 去扩展名） */
  agent: string
  /** 完整 agent 引用原文（悬停/复制用） */
  agentRef: string
  slug?: string
  meta?: string
  engine?: string
  stopReason?: string
}

export interface SubagentHeaderMetaDeps { // oe-exempt:20261127:framework:composable DI 契约（调用方 = SubagentTab 单消费，取数口注入以保展示派生可单测）
  /** 当前激活的 tab（虚拟 id；null = 无激活 tab）。取值为 getter：本 composable 可能先于
   *  tab 编排创建（tabLabel 又是编排的入参，形成构造序依赖）。 */
  activeTab: () => string | null
  /** 焦点会话 id（agentcall 域 run 反查的分区键） */
  focusedSessionId: () => string | null
  /** subagent store 分区读取 */
  recordsOf: (sessionId: string) => SubagentRecord[]
  /** workflow store 分区读取 */
  workflowRecordsOf: (sessionId: string) => readonly { agentCalls: WorkflowAgentCall[] }[]
  /** 模型显示态读取（thinking 槽取值来源） */
  displayOf: (recordId: string) => SubagentModelDisplayState | undefined
}

export function useSubagentHeaderMeta(deps: SubagentHeaderMetaDeps): {
  findAgentCall: (acsId: string) => WorkflowAgentCall | undefined
  subagentRecordMeta: (vid: string) => SubagentHeaderMeta | null
  agentCallHeaderMeta: (vid: string) => SubagentHeaderMeta | null
  subagentMeta: ComputedRef<SubagentHeaderMeta | null>
  tabLabel: (vid: string) => string
  tabFullLabel: (vid: string) => string | undefined
  tabAgentRef: (vid: string) => string | undefined
} {
  /** agentcall 入口的 call 反查（acsId = call.sessionId） */
  function findAgentCall(acsId: string): WorkflowAgentCall | undefined {
    const mainSessionId = deps.focusedSessionId()
    if (!mainSessionId) return undefined
    for (const wf of deps.workflowRecordsOf(mainSessionId)) {
      const call = wf.agentCalls.find((c) => c.sessionId === acsId)
      if (call) return call
    }
    return undefined
  }

  /** 三段式虚拟 id（chat 域 record）的标题栏元信息。 */
  function subagentRecordMeta(vid: string): SubagentHeaderMeta | null {
    const record = deps
      .recordsOf(extractMainSessionId(vid))
      .find((r) => r.subagentId === extractSubagentId(vid))
    if (!record) return null
    // 模型槽位移交 modelDisplay（标签读取规则四分支），meta 只余 thinking 档位：
    // §6.4 展示口径——热切回执生效档位（展示态）优先，回退启动盖章值（record.thinkingLevel）。
    const thinkingLevel = resolveSubagentThinkingLevel(deps.displayOf(record.subagentId), record.thinkingLevel)
    return {
      agent: displayAgentName(record.agent),
      agentRef: record.agent,
      slug: record.slug || undefined,
      meta: thinkingLevel ? `thinking ${thinkingLevel}` : undefined,
      engine: record.engine || undefined,
      // 停因词（U8b §3.2.8）：有值即派生——idle 与 A-lite 轮终 running-resumable 均携带
      // 合法停因；「为什么停」一句话解释，不参与资格判定
      stopReason: record.stopReason,
    }
  }

  /** 两段式虚拟 id（agentcall 快照）的标题栏元信息。 */
  function agentCallHeaderMeta(vid: string): SubagentHeaderMeta | null {
    const call = findAgentCall(extractAgentCallSessionId(vid))
    if (!call) return null
    return {
      agent: displayAgentName(call.agent),
      agentRef: call.agent,
      // model 'default' 不显示（占位值不展示，语义沿用退役的侧栏工作流详情视图）；
      // 成员 record 在场时模型标签由 ModelSelectPopover 承载（switchRecord 非空），
      // 本 meta 槽仅在 record 缺失降级态显示 call.model
      meta: call.model && call.model !== 'default' ? call.model : undefined,
    }
  }

  /** 某虚拟 id 的标题栏元信息（chat 域 record 与 agentcall 快照两视图的统一入口）。 */
  function metaOf(vid: string): SubagentHeaderMeta | null {
    if (isSubagentVirtualId(vid)) return subagentRecordMeta(vid)
    if (isAgentCallVirtualId(vid)) return agentCallHeaderMeta(vid)
    return null
  }

  /** 标题栏元信息（响应式：records 变化时重算）。 */
  const subagentMeta = computed<SubagentHeaderMeta | null>(() => {
    const vid = deps.activeTab()
    return vid ? metaOf(vid) : null
  })

  /** tab 条文案（短名 = slug，缺 slug 回落 agent 短名；record 缺失降级 'subagent'）。 */
  function tabLabel(vid: string): string {
    const meta = metaOf(vid)
    if (!meta) return 'subagent'
    return meta.slug ?? meta.agent
  }

  /** tab 条 title 文本（`agent · slug`，无 slug 退 agent 短名；缺 record 时 undefined 回落 label）。 */
  function tabFullLabel(vid: string): string | undefined {
    const meta = metaOf(vid)
    if (!meta) return undefined
    return meta.slug ? `${meta.agent} · ${meta.slug}` : meta.agent
  }

  /** tab 条悬停/复制的完整 agent 引用原文（agentRef；缺 record 时 undefined）。 */
  function tabAgentRef(vid: string): string | undefined {
    return metaOf(vid)?.agentRef
  }

  return { findAgentCall, subagentRecordMeta, agentCallHeaderMeta, subagentMeta, tabLabel, tabFullLabel, tabAgentRef }
}
