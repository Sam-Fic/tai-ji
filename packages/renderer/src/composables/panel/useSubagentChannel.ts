/**
 * useSubagentChannel —— drawer subagent 通道显示派生（drawer-restyle G9/F20 单源）。
 *
 * 模型切换入口与身份/耗时/诊断派生自 SubagentTab 头部迁入 composer 通道：
 * - 展示面（Composer 右簇）：身份（agent · engine）+ 耗时（记录落定事实，无计时器）+
 *   模型触发器（ModelSelectPopover 真组件，切换回执写状态禁乐观写）；
 * - 只读面（SubagentTab 只读行）：身份 + 引擎 + 诊断（停因词 / 轮收条失败分类 / 被接管）；
 * - 停发门判据：isSubagentStopped（只读行 + lane 发送拒绝同源）。
 *
 * 两类虚拟 id（与 useSubagentHeaderMeta 同源）：三段式 chat 域 record / 两段式 agentcall
 * 成员 record（经 call.memberRecordId 圈定；缺失 = 无切换入口，meta 槽纯显示）。
 */
import { computed, type ComputedRef, type Ref } from 'vue'
import { useI18n } from 'vue-i18n'
import type { FailureCause, ProviderId, SubagentRecord } from '@taiji/shared'
import { formatDuration } from '@taiji/ui'
import { usePanelStore } from '@/stores/panel'
import {
  useSubagentStore,
  isSubagentVirtualId,
  extractMainSessionId,
  extractSubagentId,
} from '@/stores/subagent'
import {
  useWorkflowStore,
  isAgentCallVirtualId,
  extractAgentCallSessionId,
} from '@/stores/workflow'
import { useSubagentHeaderMeta } from '@/composables/features/subagent/useSubagentHeaderMeta'
import {
  useSubagentModel,
  useSubagentModelSourceBadge,
  isSubagentModelSwitching,
  beginSubagentModelSwitch,
  endSubagentModelSwitch,
} from '@/composables/features/subagent/useSubagentModel'
import { failureCauseLabel, failureCauseToneClass } from '@/lib/subagent-bucket'
import { isSubagentStopped } from '@/composables/panel/subagent-composer-lane'
import { DEFAULT_ENGINE_ID } from '@/constants/engine-icons'

/** 秒 → 毫秒（elapsedSeconds 转 formatDuration 入参） */
const MS_PER_SECOND = 1000

export interface SubagentChannelDiagnostic { // oe-exempt:20261217:framework:通道展示派生形状（composable 单实现返回契约）
  text: string
  title: string
  toneClass: string
}

export interface SubagentChannelState { // oe-exempt:20261217:framework:composer 通道展示契约（Composer 单消费，派生单源）
  /** 展示用短名（displayAgentName 口径） */
  agent: ComputedRef<string>
  /** 引擎名（缺省 pi） */
  engine: ComputedRef<string>
  /** 记录耗时（落定事实 elapsedSeconds 或 startedAt/endedAt；无则 undefined） */
  elapsed: ComputedRef<string | undefined>
  /** 可否切换模型（switchRecord 在场 = chat 域 record 或 agentcall 成员 record） */
  hasModelSwitch: ComputedRef<boolean>
  /** 模型显示态（四分支合成，与头部旧逻辑同源） */
  modelLabel: ComputedRef<string | undefined>
  modelOverridden: ComputedRef<boolean>
  modelTitle: ComputedRef<string>
  modelSourceBadge: ComputedRef<string | undefined>
  modelSourceTitle: ComputedRef<string | undefined>
  /** 当前身份的切换在途（ModelSelectPopover switching 门；按 sessionId 分区，跨子代理不泄漏） */
  switching: ComputedRef<boolean>
  /** 当前通道身份（sessionId 原值；消费方按身份切换重置实例级瞬态展示态） */
  identity: ComputedRef<string | null>
  onModelSelect: (payload: { modelId: string; provider: ProviderId }) => Promise<void>
  /** agentcall 无切换入口时的纯显示模型文本（call.model 降级槽） */
  modelMetaText: ComputedRef<string | undefined>
  /** 已停止（只读行 + 发送拒绝） */
  stopped: ComputedRef<boolean>
  stopReason: ComputedRef<string | undefined>
  failure: ComputedRef<SubagentChannelDiagnostic | undefined>
  handled: ComputedRef<boolean>
}

export function useSubagentChannel(
  sessionId: Ref<string | null> | ComputedRef<string | null>,
): SubagentChannelState {
  const { t } = useI18n()
  const panelStore = usePanelStore()
  const subagentStore = useSubagentStore()
  const workflowStore = useWorkflowStore()

  const { setSubagentModel, displayOf } = useSubagentModel()

  const activeTab = computed(() => sessionId.value ?? null)
  const { findAgentCall, subagentMeta } = useSubagentHeaderMeta({
    activeTab: () => activeTab.value,
    focusedSessionId: () => panelStore.focusedSessionId ?? null,
    recordsOf: (sid) => subagentStore.getRecordsBySession(sid),
    workflowRecordsOf: (sid) => workflowStore.getRecordsBySession(sid),
    displayOf,
  })

  /** chat 域 record（三段式虚拟 id） */
  const chatMeta = computed<SubagentRecord | null>(() => {
    const vid = activeTab.value
    if (!vid || !isSubagentVirtualId(vid)) return null
    return (
      subagentStore
        .getRecordsBySession(extractMainSessionId(vid))
        .find((r) => r.subagentId === extractSubagentId(vid)) ?? null
    )
  })

  /** agentcall 两段式的 workflow 成员 record（成员级模型切换目标） */
  const agentcallRecord = computed<SubagentRecord | null>(() => {
    const vid = activeTab.value
    if (!vid || !isAgentCallVirtualId(vid)) return null
    const call = findAgentCall(extractAgentCallSessionId(vid))
    const recordId = call?.memberRecordId
    if (recordId === undefined) return null
    return (
      subagentStore
        .getRecordsBySession(panelStore.focusedSessionId ?? '')
        .find((r) => r.subagentId === recordId) ?? null
    )
  })

  const switchRecord = computed<SubagentRecord | null>(() => chatMeta.value ?? agentcallRecord.value)

  /** 切换在途集合按子代理身份分区（模块级单例：跨 Composer 重挂/切 tab 保持；A 在途不得锁 B） */
  const switching = computed<boolean>(() => {
    const vid = activeTab.value
    return vid !== null && isSubagentModelSwitching(vid)
  })

  const { modelDisplay, modelTriggerTitle, modelSourceBadge, modelSourceTitle } =
    useSubagentModelSourceBadge(computed(() => switchRecord.value), displayOf, t)

  async function onModelSelect(payload: { modelId: string; provider: ProviderId }): Promise<void> {
    const record = switchRecord.value
    const vid = activeTab.value
    if (record === null || vid === null || isSubagentModelSwitching(vid)) return
    beginSubagentModelSwitch(vid)
    try {
      await setSubagentModel({
        recordId: record.subagentId,
        provider: payload.provider,
        modelId: payload.modelId,
      })
    } finally {
      endSubagentModelSwitch(vid)
    }
  }

  const agent = computed(() => subagentMeta.value?.agent ?? 'subagent')
  const engine = computed(() => subagentMeta.value?.engine || DEFAULT_ENGINE_ID)
  const elapsed = computed<string | undefined>(() => {
    const record = switchRecord.value
    if (!record) return undefined
    if (typeof record.elapsedSeconds === 'number' && Number.isFinite(record.elapsedSeconds)) {
      return formatDuration(record.elapsedSeconds * MS_PER_SECOND)
    }
    if (typeof record.startedAt === 'number' && typeof record.endedAt === 'number') {
      return formatDuration(Math.max(0, record.endedAt - record.startedAt))
    }
    return undefined
  })

  const failure = computed<SubagentChannelDiagnostic | undefined>(() => {
    const cause: FailureCause | undefined = switchRecord.value?.lastRound?.failure
    if (!cause) return undefined
    return {
      text: failureCauseLabel(cause),
      title: t('panel.sideDrawer.subagentLastRoundFailure', { cause: failureCauseLabel(cause) }),
      toneClass: failureCauseToneClass(cause),
    }
  })

  return {
    agent,
    engine,
    elapsed,
    hasModelSwitch: computed(() => switchRecord.value !== null),
    modelLabel: computed(() => modelDisplay.value.label),
    modelOverridden: computed(() => modelDisplay.value.overridden),
    modelTitle: modelTriggerTitle,
    modelSourceBadge,
    modelSourceTitle,
    switching,
    identity: computed(() => activeTab.value),
    onModelSelect,
    modelMetaText: computed(() => (switchRecord.value === null ? subagentMeta.value?.meta : undefined)),
    stopped: computed(() => isSubagentStopped(switchRecord.value)),
    stopReason: computed(() => subagentMeta.value?.stopReason),
    failure,
    handled: computed(() => switchRecord.value?.lastRound?.promptDisposition === 'handled'),
  }
}
