/**
 * run-model-thinking —— run 级模型 / 思考双入口的显示态派生与切换编排（overlay v2 实例页
 * 第二行，spec-v2 §4.7/§4.8，G7/G8）。
 *
 * 职责分层（本模块 = 纯派生 + 编排，DOM 在 RunModelControls.vue）：
 * - 显示态四分支单点沿用 useSubagentModel.resolveSubagentModelDisplay（回执生效值 > 回执
 *   覆盖意图 > 载荷最近生效值（仅 running）> 载荷覆盖状态 > 盖章值），权威成员 = 首个非
 *   pending 的 agentCall（run 级覆盖分发全成员，聚合面不取单一值）；标签按清单行归一
 *   canonicalizeModelRef（引擎目录拼写 → pi 行原生 id，触发器文本与弹层选中态同源）；
 * - 思考档位集合 = 当前模型 supportedLevels 归一（core/domain/composer/thinking-levels
 *   单源，经 renderer thinking-levels shim 消费；缺失/空默认五档、恒含 off、7 档全序），
 *   on/off 体系 high 显示「开」走 getDisplayLabel；当前值反查 currentThinkingLevelKey。
 *
 * 切换语义（spec §4.7/§4.8 裁决）：
 * - click 选择，hover 不切换（run 级是跨全部成员的聚合 RPC，hover 掠过会连发）；
 * - per-run 单飞锁 = core workspace 转移（beginModelSwitch/endModelSwitch/
 *   beginThinkingSwitch/endThinkingSwitch）——不落组件本地 ref（切 run 锁不串，
 *   状态权威在 core workspace）；
 * - 回执到达才写显示态（回执消费在 useSubagentModel 模块级注册表；本模块对显示态零
 *   写入——失败保持旧值由「禁乐观写」构造性成立，请求值从不进显示链）；
 * - 模型弹层与思考弹层互斥（打开一个即关另一个）；切 run 显式关闭两弹层（切 tab /
 *   关浮层 = 本组件卸载，弹层随壳消亡）；
 * - 模型/思考切换均携 thinkingLevel 调 setSubagentModel（wire 已有字段，shared protocol
 *   'subagent.setModel'）：切模型的档位同步在前端按 thinkingLevelForModelSwitch 裁决后
 *   随载荷下发（同体系保留当前档、同体系不可用/跨体系/无档位事实回落最高可用档——
 *   G8/F11；仅传 model 时宿主 override 解析链会取新模型最高档而非保留当前档，实测
 *   medium 被顶成 high，故必须随载荷传）；展示链回执后按新模型 supportedLevels 重派选项。
 * - 单飞锁与 RPC 的 runId 在切换动作入口捕获（input.runId() 是 getter，切 run tab 时
 *   组件实例复用、getter 跟随新 props——await 期间切 run 若重读 getter，旧 run 的
 *   finally 会解开新 run 的锁且旧 run 永久锁死）。
 */
import { computed, ref, watch } from 'vue'
import { getSettingsStore } from '@taiji/core'
import {
  beginModelSwitch,
  beginThinkingSwitch,
  endModelSwitch,
  endThinkingSwitch,
  getWorkspaceState,
} from '@taiji/core/domain/overlay'
import type { ThinkingLevel, ThinkingLevelOption } from '@taiji/core/domain/composer/thinking-levels'
import {
  splitCompositeModelId,
  type ModelInfo,
  type ProviderId,
  type ProviderInfo,
  type WorkflowAgentCall,
  type WorkflowRunRecord,
} from '@taiji/shared'
import {
  resolveSubagentModelDisplay,
  resolveSubagentThinkingLevel,
  useSubagentModel,
  type SubagentModelDisplayState,
} from '@/composables/features/subagent/useSubagentModel'
import { supportedLevelsOf } from '@/composables/features/new-task/supported-levels'
import { canonicalizeModelRef, useModelPickerData } from '@/components/panel/model-picker-data'
import {
  availableThinkingLevelOptions,
  currentThinkingLevelKey,
  highestAvailableLevel,
  isSameThinkingScheme,
  resolveThinkingValue,
} from '@/components/panel/thinking-levels'
import { useWorkflowStore } from '@/stores/workflow'

// ── 纯派生函数（无 Vue 响应式、无 store 订阅——mock 型单测与探针的直驱面）────────

/**
 * 权威成员选取（显示态单点，spec §4.7）：首个非 pending 的 agentCall；全 pending（run
 * 刚创建、成员尚未 spawn）取首个成员；无成员 = undefined（触发器 label 未就绪态）。
 */
export function authoritativeCallOf(run: WorkflowRunRecord): WorkflowAgentCall | undefined {
  return run.agentCalls.find((c) => c.status !== 'pending') ?? run.agentCalls[0]
}

/**
 * 成员回执显示态键的成员标识半边（useSubagentModel.memberDisplayOf 同源推导，优先序
 * memberSubagentId > sessionId > call 序号串——与旧 Host 内联推导逐字对齐）。
 */
export function memberRunIdOf(call: WorkflowAgentCall): string {
  return call.memberSubagentId ?? call.sessionId ?? String(call.id)
}

/** run 级模型显示态（触发器标签 + 覆盖 badge）。 */
export interface RunModelDisplay { // oe-exempt:20261217:framework:触发器视图模型契约（组件+单测双消费，单实现为设计终态）
  /** 触发器标签（canonicalizeModelRef 归一后的 pi 行原生 ref；undefined = 模型信息未就绪） */
  label: string | undefined
  /** 「用户覆盖中」badge（覆盖意图已受理——回执/载荷覆盖状态在场） */
  overridden: boolean
}

/**
 * run 级模型显示态派生（纯函数）：权威成员四分支合成 + 清单行归一。
 * @param run run 记录（null = 记录未就绪——label 未就绪态）
 * @param memberDisplayOf 成员回执态读取（useSubagentModel.memberDisplayOf 直传）
 * @param models 模型清单（canonicalizeModelRef 归一输入）
 */
export function runModelDisplayOf(
  run: WorkflowRunRecord | null,
  memberDisplayOf: (runId: string, memberRunId: string) => SubagentModelDisplayState | undefined,
  models: readonly ModelInfo[],
): RunModelDisplay {
  if (run === null) return { label: undefined, overridden: false }
  const authoritative = authoritativeCallOf(run)
  if (authoritative === undefined) return { label: undefined, overridden: false }
  const display = resolveSubagentModelDisplay({
    display: memberDisplayOf(run.runId, memberRunIdOf(authoritative)),
    stampedModel: authoritative.model,
    modelOverride: authoritative.modelOverride?.model,
    recentEffectiveModel: authoritative.recentEffectiveModel,
    rawAgentStatus: authoritative.status,
  })
  // 盖章值是引擎原生 ref 的模型段拼写（runtime 增强只反翻 provider 段），触发器文本与
  // 弹层选中态同源，统一按清单行归一到 pi 行原生 id（canonicalize 对已是 pi 拼写的
  // 分支恒等返回）
  const label =
    display.label !== undefined ? canonicalizeModelRef(display.label, models) : undefined
  return { label, overridden: display.overridden }
}

/** run 级思考显示态（触发器档位 + 弹层选项）。 */
export interface RunThinkingState { // oe-exempt:20261217:framework:思考档位视图模型契约（组件+单测双消费，单实现为设计终态）
  /**
   * 当前档位 value（回执生效档位 ?? 覆盖意图档位；undefined = 无任何回执/载荷事实——
   * UI 跟随事实，触发器显示 placeholder，不虚构档位）。
   */
  value: string | undefined
  /** value 反查的 UI 档位 key（value 缺省 = undefined；反查失败回落最高可用档） */
  key: ThinkingLevel | undefined
  /** 可用档位选项（supportedLevels 归一：缺失/空默认五档、恒含 off、7 档全序） */
  options: ThinkingLevelOption[]
}

/**
 * run 级思考显示态派生（纯函数）：当前档位 value = 回执生效档位优先、覆盖意图档位兜底
 * （resolveSubagentThinkingLevel 同语义）；key 反查走 currentThinkingLevelKey（on/off
 * 体系 high 的「开」显示在展示层 getDisplayLabel，不在 key 层）；选项集 = 可用集归一。
 */
export function runThinkingStateOf(
  call: WorkflowAgentCall | undefined,
  memberDisplay: SubagentModelDisplayState | undefined,
  levelMap: Record<string, string | null> | undefined,
  supportedLevels: string[] | undefined,
): RunThinkingState {
  const value = resolveSubagentThinkingLevel(memberDisplay, call?.modelOverride?.thinkingLevel)
  return {
    value,
    key: value === undefined ? undefined : currentThinkingLevelKey(value, levelMap, supportedLevels),
    options: availableThinkingLevelOptions(supportedLevels),
  }
}

/**
 * 模型 ref → 该模型的 thinkingLevelMap（key→runtime value 映射，档位名→发送值）。
 * 与 composer-shell 的 getThinkingLevelMap 同型（provider/models 能力表直查）；无 '/'
 * 的裸 id（引擎缺省形态）= undefined（all-levels 语义，档位名即发送值）。
 */
export function thinkingLevelMapOf(
  modelRef: string | undefined,
  providers: readonly ProviderInfo[],
): Record<string, string | null> | undefined {
  if (modelRef === undefined || !modelRef.includes('/')) return undefined
  const [providerId, modelName] = modelRef.split('/')
  const provider = providers.find((p) => p.id === providerId)
  return provider?.models.find((m) => m.id === modelName)?.thinkingLevelMap
}

/**
 * 切模型档位同步裁决（G8/F11，验收 B10 断言真源）：返回切换后应携带的 UI 档位 key。
 *
 * 语义：同体系（isSameThinkingScheme——归一后等集）且当前档在目标模型可用档内 → 保留
 * 当前档；同体系但当前档不可用 / 跨体系 / 当前档无事实（undefined）→ 目标模型最高可用档
 * （highestAvailableLevel）。宿主 override 解析链对仅 model 的 userOverride 取的是新模型
 * 最高档而非保留当前档（实测 high 顶掉 medium），故档位同步必须在前端裁决并随
 * setSubagentModel 载荷传 thinkingLevel。
 *
 * @param prevSupported 当前模型 supportedLevels（undefined = 归一默认五档）
 * @param prevLevelKey 当前档 UI key（undefined = 无任何档位事实——回落最高可用档）
 * @param nextSupported 目标模型 supportedLevels（undefined = 归一默认五档）
 */
export function thinkingLevelForModelSwitch(
  prevSupported: string[] | undefined,
  prevLevelKey: ThinkingLevel | undefined,
  nextSupported: string[] | undefined,
): ThinkingLevel {
  const keepable =
    prevLevelKey !== undefined &&
    isSameThinkingScheme(prevSupported, nextSupported) &&
    availableThinkingLevelOptions(nextSupported).some((opt) => opt.level === prevLevelKey)
  return keepable ? prevLevelKey : highestAvailableLevel(nextSupported)
}

// ── composable（RunModelControls 唯一消费面）────────────────────────────────

/** useRunModelThinking 输入（getter 形——props 响应式跟随，切 run 零重挂也可达）。 */
export interface RunModelThinkingInput { // oe-exempt:20261217:framework:双触发器输入契约（组件+单测双消费，单实现为设计终态）
  runId: () => string
  sessionId: () => string
}

/**
 * run 级模型/思考双入口编排（显示态派生 + 弹层开合 + 单飞锁切换）。
 *
 * 显示态来源链：workflowStore.recordsOf(sessionId) 按 runId 选中 run → 权威成员四分支
 * （runModelDisplayOf / runThinkingStateOf）→ 触发器与弹层消费；模型池/defaultModel 等
 * 弹层候选数据走 useModelPickerData（与 composer 选择器同源同过滤）。
 */
export function useRunModelThinking(input: RunModelThinkingInput) {
  const { setSubagentModel, memberDisplayOf } = useSubagentModel()
  const settingsStore = getSettingsStore()
  const { hasAnyModel, pickerGroups, defaultModel } = useModelPickerData()

  /** 当前 run 记录（recordsOf 响应式分区读；runId 不在分区 = null——未就绪态）。 */
  const run = computed<WorkflowRunRecord | null>(() => {
    const records = useWorkflowStore().recordsOf(input.sessionId()).value
    return records.find((w) => w.runId === input.runId()) ?? null
  })

  /** 权威成员（首个非 pending；无 run / 无成员 = undefined）。 */
  const call = computed<WorkflowAgentCall | undefined>(() =>
    run.value === null ? undefined : authoritativeCallOf(run.value),
  )

  /** 成员回执态（(runId, memberRunId) 键域直读 useSubagentModel 注册表）。 */
  const memberDisplay = computed<SubagentModelDisplayState | undefined>(() =>
    call.value === undefined || run.value === null
      ? undefined
      : memberDisplayOf(run.value.runId, memberRunIdOf(call.value)),
  )

  /** 模型显示态（label = 清单行归一 ref；undefined = 未就绪）。 */
  const modelDisplay = computed(() =>
    runModelDisplayOf(run.value, memberDisplayOf, settingsStore.models.value),
  )

  /** 当前模型 ref（归一后 'provider/modelId'；思考档位解析与「同当前模型」判定的锚）。 */
  const currentModelRef = computed(() => modelDisplay.value.label)

  /** 当前模型档位映射（key→runtime value；undefined = all-levels）。 */
  const levelMap = computed(() => thinkingLevelMapOf(currentModelRef.value, settingsStore.providers.value))

  /** 当前模型可用档位集（runtime pi 同源下发；undefined = 未接通 → 归一默认五档）。 */
  const supportedLevels = computed(() =>
    currentModelRef.value === undefined
      ? undefined
      : supportedLevelsOf(currentModelRef.value, settingsStore.providers.value),
  )

  /** 思考显示态（当前档位 + 选项集）。 */
  const thinking = computed(() =>
    runThinkingStateOf(call.value, memberDisplay.value, levelMap.value, supportedLevels.value),
  )

  // ── per-run 单飞锁（core workspace 转移——状态权威，本模块只读投影 + 调转移）──────

  const workspace = getWorkspaceState()
  /** 模型切换在途（spec §4.7 态 3：spinner + disabled + 禁开合）。 */
  const modelSwitching = computed(() => workspace.modelSwitchingByRun[input.runId()] === true)
  /** 思考切换在途（与模型锁分立——两通道可各自在途）。 */
  const thinkingSwitching = computed(() => workspace.thinkingSwitchingByRun[input.runId()] === true)

  /** 终局 run（WorkflowRunStatus 仅 running/interrupted/done 三值；done = 终局禁用，
   *  interrupted 非终局可切——spec §4.7）。 */
  const terminal = computed(() => run.value?.status === 'done')

  // ── 弹层开合（互斥 + 就绪门禁）────────────────────────────────────────────

  const modelOpenBase = ref(false)
  const thinkingOpenBase = ref(false)

  /**
   * 模型弹层开合：拒开条件 = 切换在途（单飞锁禁开合）/ run 未就绪（不打开空弹层）；
   * 打开即关思考弹层（互斥——同一时刻只开一个，spec §4.7）。
   */
  const modelOpen = computed({
    get: () => modelOpenBase.value,
    set: (v: boolean) => {
      if (v && (modelSwitching.value || run.value === null)) return
      if (v) thinkingOpenBase.value = false
      modelOpenBase.value = v
    },
  })

  /**
   * 思考弹层开合：拒开条件 = 切换在途 / run 未就绪 / 当前模型未就绪（无模型锚点无从
   * 谈档位——不打开空弹层）；打开即关模型弹层（互斥）。
   */
  const thinkingOpen = computed({
    get: () => thinkingOpenBase.value,
    set: (v: boolean) => {
      if (v && (thinkingSwitching.value || run.value === null || currentModelRef.value === undefined)) return
      if (v) modelOpenBase.value = false
      thinkingOpenBase.value = v
    },
  })

  // 切 run 显式关闭两弹层（spec §4.7：切 run / 切 tab / 关浮层全部显式关闭；切 tab /
  // 关浮层 = 本组件随壳卸载，弹层 DOM 随之消亡，无需额外清理）
  watch(
    () => input.runId(),
    () => {
      modelOpenBase.value = false
      thinkingOpenBase.value = false
    },
  )

  // ── 选择动作（click 选择；回执写显示在 useSubagentModel，本模块零显示态写入）────

  /**
   * 模型选择（ModelPickerPanel update:model-value 直通）：同当前模型 → 仅关弹层；
   * 否则关弹层 + 置单飞锁 + setSubagentModel 携 thinkingLevel（thinkingLevelForModelSwitch
   * 前端裁决档位同步——同体系保留当前档/回落最高可用档，随载荷下发，G8/F11）。失败 =
   * setSubagentModel 返回 undefined + toast（composable 内），显示态未动 → 标签保持旧值。
   */
  async function selectModel(payload: { id: string; providerId?: ProviderId }): Promise<void> {
    modelOpenBase.value = false
    const provider = payload.providerId
    // 组缺 providerId 的自建分组形态（本面板分组恒带）——反查失败静默忽略，不伪造
    // provider（会穿品牌类型拼出畸形复合 id）
    if (provider === undefined) return
    if (currentModelRef.value === `${provider}/${payload.id}`) return
    if (modelSwitching.value) return
    // getter 反映当前 props（组件实例复用切 run 时跟随新 run）——锁与 RPC 全程用入口
    // 捕获值，await 期间 props 变化不串 run（旧实现 finally 重读 getter 解错锁）
    const runId = input.runId()
    const targetRef = `${provider}/${payload.id}`
    const nextLevelMap = thinkingLevelMapOf(targetRef, settingsStore.providers.value)
    const nextKey = thinkingLevelForModelSwitch(
      supportedLevels.value,
      thinking.value.key,
      supportedLevelsOf(targetRef, settingsStore.providers.value),
    )
    beginModelSwitch(runId)
    try {
      await setSubagentModel({
        runId,
        provider,
        modelId: payload.id,
        thinkingLevel: resolveThinkingValue(nextKey, nextLevelMap),
      })
    } finally {
      endModelSwitch(runId)
    }
  }

  /**
   * 思考档位选择：同当前档 → 仅关弹层；否则关弹层 + 置思考单飞锁 + setSubagentModel
   * 携 thinkingLevel（resolveThinkingValue 映射后的 runtime value，如 max→xhigh）+
   * 当前模型 ref（run 级聚合 RPC 目标模型 = 当前显示模型）。生效语义 = 仅对下一轮
   * 派发生效（UI 脚注注明；不向在跑成员转发——spec §4.8 D5 M1-1）。
   */
  async function selectThinking(opt: ThinkingLevelOption): Promise<void> {
    thinkingOpenBase.value = false
    const modelRef = currentModelRef.value
    if (modelRef === undefined) return
    const { providerId, modelId } = splitCompositeModelId(modelRef)
    if (providerId === undefined) return
    if (opt.level === thinking.value.key) return
    if (thinkingSwitching.value) return
    // 同 selectModel：锁与 RPC 全程用入口捕获值，await 期间切 run 不串锁
    const runId = input.runId()
    beginThinkingSwitch(runId)
    try {
      await setSubagentModel({
        runId,
        // 拆段来源是 buildModelRef 拼的复合串（provider 段本为品牌化 ProviderId），
        // 反查回填按边界提升口径 `as ProviderId`（shared/provider.ts 头注同款）
        provider: providerId as ProviderId,
        modelId,
        thinkingLevel: resolveThinkingValue(opt.level, levelMap.value),
      })
    } finally {
      endThinkingSwitch(runId)
    }
  }

  return {
    run,
    call,
    modelDisplay,
    currentModelRef,
    thinking,
    levelMap,
    supportedLevels,
    modelSwitching,
    thinkingSwitching,
    terminal,
    modelOpen,
    thinkingOpen,
    hasAnyModel,
    pickerGroups,
    defaultModel,
    selectModel,
    selectThinking,
  }
}
