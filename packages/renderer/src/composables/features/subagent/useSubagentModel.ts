/**
 * useSubagentModel —— subagent / workflow run 执行模型切换编排（subagent-model-switch
 * §7.1 入口层前端半边；R2 features 层，跨 api + 回执态的唯一合法层，ADR-0028「api 调用
 * 只在 features 层」落点）。
 *
 * 回执消费范式照 useModel.ts 现役范式（U6 弃乐观写）：**应答到达才写显示态，禁用请求值
 * 乐观写**——已生效型的生效模型可能 ≠ 请求目标（pi 模型族静默替换成同族模型，§6.4）；
 * 已记账型不携带档位值。RPC 失败默认不写任何状态（标签维持切换前显示——分支③由本范式
 * 构造性成立），例外分域：chat 域走 catch 通道，按「记账已写」型错误码亮灯
 * （SUBAGENT_SET_MODEL_ACCOUNTED_ERROR_CODES，D3 缺陷七：宿主先写覆盖记账再回错误，
 * 错误即意图受理凭证；词表外码如 credential_missing 在该域宿主不写，badge 不亮）；run 级
 * 聚合不设分型门——宿主 run 级意图恒写（聚合返回后统一写，不分成败码），switched 成员与
 * 聚合应答失败名单（reply.failures）成员均按成员键补写 overrideIntent 亮 badge
 * （switched 成员重派同样吃 run 级覆盖——badge 不等载荷重推，dmg-r3-4 同屏一致）。
 *
 * 显示态（回执态）的归属与生命周期：renderer 会话期内存（模块级 reactive Map，跨组件
 * 实例共享——SubagentTab / WorkflowVizOverlayHost 各自调本 composable 读同一份）；**不写
 * Subagent.model 等详情载荷字段**（那是 runtime 详情载荷组装的域，前端写它会
 * 被下一帧 runtime 推送冲掉）。重载后回执态随组件生命周期丢失，标签由详情载荷字段
 * 承接（分支④「最近生效值」——仅活进程在场 / 覆盖状态），见 resolveSubagentModelDisplay。
 */
import { computed, reactive } from 'vue'
import type { ComputedRef } from 'vue'
import { useI18n } from 'vue-i18n'
import { toErrorMessage } from '@taiji/core'
import { subagent as subagentApi } from '@/api'
import { useToast } from '@/composables/useToast'
import type { Subagent } from '@taiji/shared'
import type {
  ProviderId,
  SubagentChatSetModelReply,
  SubagentSetModelAggregateReply,
  SubagentSetModelMemberFailure,
  SubagentSetModelReply,
  SubagentStatus,
  WorkflowAgentCall,
} from '@taiji/shared'
import { SUBAGENT_SET_MODEL_ACCOUNTED_ERROR_CODES } from '@taiji/shared'

/**
 * 单目标的模型显示态（renderer 会话期回执态）。
 * effectiveModel 与 overrideIntent 同场并存（F1-31 裁决候选 A）：已生效型回执同时写
 * 生效值与意图 ref——回执本身即用户意图的受理凭证，「用户覆盖中」badge 的事实依据 =
 * 意图已受理，不等待 record.modelOverride 载荷重推（D3 缺陷四轮内空窗修复）；已记账型
 * 只写 overrideIntent（无回读源，标签承接不变）。读取端按 resolveSubagentModelDisplay
 * 的优先级合成（生效值优先、意图承覆盖标注）。
 */
export interface SubagentModelDisplayState { // oe-exempt:20261006:framework:wire 展示契约形状（u-foundation 定形，单实现常态）
  /** 已生效型回执的生效模型（canonical ref 串 'provider/id'——引擎回读值）。 */
  effectiveModel?: string
  /** 已记账型回执的覆盖意图值（本次切换目标——分支②「已记账型标签显示覆盖值」）。 */
  overrideIntent?: string
  /** 已生效型回执的生效 thinking 档位（§6.4：热切联动重设后的实际档位，防面板档位与生效值脱节）；回执缺省不写。 */
  thinkingLevel?: string
}

/** 模型标签显示态（四分支合成输出）。 */
export interface SubagentModelDisplay {
  /** 标签文本（undefined = 无可显示值——消费方按现状隐藏槽位）。 */
  label: string | undefined
  /** 「用户覆盖中」标注在场（覆盖意图已表达——§7 实现期同步义务的前端标注）。 */
  overridden: boolean
}

/** 显示态键：chat 域 = subagentId；workflow 域 = `${runId}:${memberRunId}`（成员标识 = 聚合应答与成员态数组的同维成员 runId，§7.1）。 */
type DisplayKey = string

/** workflow 成员显示键（runId + 聚合成员标识；模块私有——runtime/shared 侧仅注释对齐锚，无代码消费方）。 */
function subagentMemberDisplayKey(runId: string, memberRunId: string): DisplayKey {
  return `${runId}:${memberRunId}`
}

/**
 * 回执态注册表（模块级单例——renderer 会话期，跨组件实例共享；测试经
 * resetSubagentModelDisplayForTests 隔离）。
 *
 * @data-owner #60 —— #60 subagent 模型切换回执显示态（登记表主表正向条目，2026-10-07
 * dev-merge branch-review dmg-r1-7 按 #57 先例由 W24-EX-B 豁免转正）：切换回执的显示态
 * （生效值 / 覆盖意图），生命周期 = 页面会话期，重载后由详情载荷字段承接（标签读取
 * 规则分支④）；session 删除无清理口、页面刷新收敛（显式取舍，登记表 #58 例外列）。
 */
const displayStates = reactive(new Map<DisplayKey, SubagentModelDisplayState>())

/** 测试隔离：清空回执态注册表（生产禁用——会话期态，生产生命周期 = 页面刷新）。 */
function resetSubagentModelDisplayForTests(): void {
  displayStates.clear()
}

/**
 * 模型切换在途单飞集合（按虚拟 id 分区；跨 Composer 实例重挂/切二级 tab 保持，A 在途不锁 B）。
 * @data-owner #60 —— 并入 #60 subagent 模型切换回执显示态条目（同一 useSubagentModel 模块级
 * 会话期内存；切换在途互斥 = 回执态写入前的单飞锁，回执落定 finally 清除）。
 */
const subagentModelSwitchInFlight = reactive(new Set<string>())

/** 当前身份是否模型切换在途 */
export function isSubagentModelSwitching(identity: string): boolean {
  return subagentModelSwitchInFlight.has(identity)
}

/** 标记身份进入模型切换在途 */
export function beginSubagentModelSwitch(identity: string): void {
  subagentModelSwitchInFlight.add(identity)
}

/** 清除身份模型切换在途（回执落定/失败 finally） */
export function endSubagentModelSwitch(identity: string): void {
  subagentModelSwitchInFlight.delete(identity)
}

/** 测试隔离：清空切换在途集合。 */
function resetSubagentModelSwitchInFlightForTests(): void {
  subagentModelSwitchInFlight.clear()
}

/** 测试后门命名空间（生产代码禁止消费，对齐 __testing 先例；MF-1-10 裸导出收编）。 */
export const __testing = { resetSubagentModelDisplayForTests, resetSubagentModelSwitchInFlightForTests }

/** canonical ref 串（'provider/id'）。 */
function toModelRef(provider: string, modelId: string): string {
  return `${provider}/${modelId}`
}

/** chat 域两型回执 → 显示态写入（subagentId 键）：effective 写生效值 + 意图凭证 + 生效档位，
 *  recorded 只写覆盖意图（本次目标——「已记录，下次执行生效」的标签承接）。 */
function applyChatModelReply(key: string, reply: SubagentChatSetModelReply, intentRef: string): void {
  if (reply.kind !== 'effective') {
    displayStates.set(key, { overrideIntent: intentRef })
    return
  }
  displayStates.set(key, {
    effectiveModel: toModelRef(reply.effectiveModel.provider, reply.effectiveModel.modelId),
    // 意图受理凭证（F1-31 裁决候选 A）：回执型同时携带意图 ref（本次切换目标——
    // 应答 wire 无意图字段，取请求目标 ref，回执即该意图的受理凭证）——badge 事实
    // 依据 = 意图已受理，消除 record.modelOverride 重推前的轮内空窗（D3 缺陷四）
    overrideIntent: intentRef,
    // §6.4：切换回执连生效档位一起同步（面板 thinking 档位随热切更新）；回执缺省
    // 该字段不写（UI 跟随事实，禁乐观回显——读取端回退启动盖章值）
    ...(reply.effectiveThinkingLevel !== undefined ? { thinkingLevel: reply.effectiveThinkingLevel } : {}),
  })
}

/** run 级聚合回执 → 按成员键分写（成员标识 = 聚合成员 runId）：switched 且有生效值成员
 *  写生效值 + 意图；not-active / not-applicable 成员只写意图（记账路径，重派生效）；
 *  switched 但无生效值（契约外形态）不写（禁虚构生效值）；失败名单成员不写生效值
 *  （分支③）但一律补写意图亮 badge，失败事实经 onMemberFailure 呈现（补写不吞错误）。 */
function applyAggregateModelReply(
  runId: string,
  reply: SubagentSetModelAggregateReply,
  intentRef: string,
  onMemberFailure: (failure: SubagentSetModelMemberFailure) => void,
): void {
  for (const member of reply.members) {
    const key = subagentMemberDisplayKey(runId, member.runId)
    if (member.state === 'switched' && member.effectiveModel !== undefined) {
      displayStates.set(key, {
        effectiveModel: toModelRef(member.effectiveModel.provider, member.effectiveModel.modelId),
        // 意图受理凭证（chat 域 effective 分支 F1-31 同款；dmg-r3-4）：宿主 run 级意图
        // 恒写（model-switch workflow-run 分支聚合返回后不分成败码 setModelOverride +
        // persistRunOverride），switched 成员后续重派同样吃 run 级覆盖——badge 事实依据
        // = 意图已受理，补写意图 ref 不等 model-override 帧落 journal 后的下次载荷重推
        // （消除与同批失败成员 badge 同屏不一致的窗口内空窗）
        overrideIntent: intentRef,
        // 成员生效档位为 optional（wire 契约：仅回读成功成员携带）：缺省不写，
        // 同上「UI 跟随事实」——档位未知时不虚构，读取端回退盖章值
        ...(member.effectiveThinkingLevel !== undefined ? { thinkingLevel: member.effectiveThinkingLevel } : {}),
      })
    } else if (member.state === 'not-active' || member.state === 'not-applicable') {
      displayStates.set(key, { overrideIntent: intentRef })
    }
  }
  for (const failure of reply.failures) {
    // 失败名单成员：生效值未知（分支③，不写 effectiveModel），但 overrideIntent 一律
    // 补写亮 badge——宿主 run 级意图恒写（model-switch workflow-run 分支：聚合返回后
    // 统一 setModelOverride + persistRunOverride，不分成败码），失败成员（含
    // credential_missing / 透传码）后续重派一律吃 run 级覆盖（workflow-dispatch 派发
    // 侧覆写 opts.model）；chat 域 catch 通道的「记账已写」词表门控不适用于本分面。
    displayStates.set(subagentMemberDisplayKey(runId, failure.runId), { overrideIntent: intentRef })
    onMemberFailure(failure)
  }
}

/** 四分支合成输入（详情载荷面 + 回执态面）。 */
export interface SubagentModelDisplayInput { // oe-exempt:20261006:framework:wire 展示输入契约形状（u-foundation 定形，单实现常态）
  /** 回执态（renderer 会话期；未切换过 / 重载后 = undefined）。 */
  display?: SubagentModelDisplayState
  /** 盖章值（record.model / call.model，现状兜底）。 */
  stampedModel?: string
  /** 覆盖状态（详情载荷 modelOverride.model；无覆盖 undefined）。 */
  modelOverride?: string
  /** 最近生效值（详情载荷 recentEffectiveModel——pi session model_change 尾条目）。 */
  recentEffectiveModel?: { provider: string; modelId: string }
  /** 详情载荷主体的引擎原生执行状态（B5 泛词消歧 A9：原 recordStatus——record 词退役 +
   *  双族 union 语义显名；chat 域 = SubagentStatus，workflow 域 = WorkflowAgentCall.status，
   *  调用点判别）。分支④活进程门控（§6.4/§9 消费域三条件之一）：仅 'running' 时分支④可达。 */
  rawAgentStatus?: SubagentStatus | WorkflowAgentCall['status']
}

/**
 * 标签读取规则四分支（subagent-model-switch §9 文件地图 transport 行；纯函数可单测）：
 * ① 生效值在场（回执态）→ 显示实际生效值（热切回读值；同族替换时生效值 ≠ 覆盖意图，
 *    如实显示生效值）；
 * ② 已记账型路径（回执 recorded，或重载后仅覆盖状态载荷在场）→ 显示覆盖意图值 +
 *    「用户覆盖中」标注——§6.4：无回读源的已记账型路径标签 = 覆盖意图值（= 下次 spawn
 *    解析裁决值）；已记账回执在场时优先于载荷「最近生效值」——后者是同会话早前热切的
 *    历史生效值，不是本次切换后的生效事实，其消费域仅限④分叉态重载（回执态整体缺席）；
 * ③ 生效值回读失败 → 不落本函数输入（错误应答不写显示态），标签维持切换前显示——由
 *    「禁乐观写 + 失败不写」构造性成立，无显式分支；
 * ④ 分叉态重载（面板重载 + 同族替换已发生 + **活进程在场**，回执态已丢）→ 按详情载荷
 *    「最近生效值」显示，不回退覆盖意图值——门控依据（§6.4/§9 消费域三条件）：分支④
 *    语义是「重载后显示轮内生效值」，只对正在运行的成员有意义；已结束成员的重载显示
 *    走覆盖意图（②'，与「用户覆盖中」badge 同源）或盖章值。pi 成员的 recentEffectiveModel
 *    恒有值（spawn 首条即写 model_change），无门控时②'恒不可达、recorded 型切换重载后
 *    标签与实际生效值背离。
 *
 * 优先级链：回执生效值 > 回执覆盖意图（已记账回执优先于载荷最近生效值）> 载荷最近生效值
 * （仅回执态整体缺席且活进程在场——分叉态重载）> 载荷覆盖状态 > 盖章值（现状兜底）。
 * overridden = 覆盖意图在场（覆盖状态载荷字段或已记账回执）——覆盖生效处显式标注
 * 「用户覆盖中」（§7 实现期文档同步义务的前端部分）。
 */
export function resolveSubagentModelDisplay(input: SubagentModelDisplayInput): SubagentModelDisplay {
  const overrideIntent = input.display?.overrideIntent ?? input.modelOverride
  // ① 回执生效值在场（覆盖标注按覆盖意图在场性——生效值 ≠ 覆盖意图时仍如实显示生效值）
  if (input.display?.effectiveModel !== undefined) {
    return { label: input.display.effectiveModel, overridden: overrideIntent !== undefined }
  }
  // ② 已记账型回执在场（本次切换无活进程）：显示本次覆盖意图值（§6.4 口径），不显示
  //    载荷「最近生效值」（同会话早前热切的历史值——记账型切换后它已不代表生效事实）
  if (input.display?.overrideIntent !== undefined) {
    return { label: input.display.overrideIntent, overridden: true }
  }
  // ④ 分叉态重载（回执态整体缺席 + 活进程在场——rawAgentStatus === 'running'）：
  //    详情载荷最近生效值承接（不回退覆盖意图值）。门控语义：「重载后显示轮内生效值」
  //    只对正在运行的成员有意义（§6.4/§9 消费域三条件）；已结束成员不吃
  //    recentEffectiveModel（pi 成员该值恒有值——spawn 首条即写 model_change），落到
  //    ②' 覆盖意图或盖章值
  if (input.rawAgentStatus === 'running' && input.recentEffectiveModel !== undefined) {
    return {
      label: toModelRef(input.recentEffectiveModel.provider, input.recentEffectiveModel.modelId),
      overridden: overrideIntent !== undefined,
    }
  }
  // ②' 重载后仅覆盖状态载荷在场：覆盖意图值 + 标注
  if (overrideIntent !== undefined) {
    return { label: overrideIntent, overridden: true }
  }
  // 兜底：盖章值（从未切换——现状语义不变）
  return { label: input.stampedModel, overridden: false }
}

/**
 * thinking 槽取值（§6.4 展示口径的档位半边，纯函数可单测）：热切回执的生效档位
 * （展示态 thinkingLevel——pi setModel 联动重设后的实际档位）优先，回退启动盖章值
 * （record.thinkingLevel）。回执缺省档位字段时展示态不写（UI 跟随事实，禁乐观回显），
 * 此处自然回退盖章值——面板档位不与实际生效值脱节（§6.4 不采用理由）。
 */
export function resolveSubagentThinkingLevel(
  display: SubagentModelDisplayState | undefined,
  stampedLevel: string | undefined,
): string | undefined {
  return display?.thinkingLevel ?? stampedLevel
}

/** setSubagentModel 的目标参数（wire 契约：subagentId 与 runId 二选一；provider 品牌类型随 wire 契约）。 */
export interface SubagentSetModelTarget { // oe-exempt:20261006:framework:wire 切换目标契约形状（u-foundation 定形，单实现常态）
  subagentId?: string
  runId?: string
  provider: ProviderId
  modelId: string
  thinkingLevel?: string
}

/**
 * useSubagentModel：提交走 subagent.setModel 新消息 + 回执写显示态（禁乐观写）+
 * 失败 toast（§5.2 错误文案经 toErrorMessage 直出——runtime 已按分型给可操作文案）。
 */
export function useSubagentModel() {
  const { t } = useI18n()
  const { error: toastError } = useToast()

  /** chat 域目标的显示态读取（响应式——Map 项变化触发重算）。 */
  function displayOf(subagentId: string): SubagentModelDisplayState | undefined {
    return displayStates.get(subagentId)
  }

  /** workflow run 成员目标的显示态读取（响应式；成员标识 = 聚合成员 runId）。 */
  function memberDisplayOf(runId: string, memberRunId: string): SubagentModelDisplayState | undefined {
    return displayStates.get(subagentMemberDisplayKey(runId, memberRunId))
  }

  /**
   * 提交切换：请求 → runtime → 宿主编排 → 应答三形态分流写显示态：
   * - chat 两型：effective → 写 effectiveModel（回读生效值）+ overrideIntent（意图受理
   *   凭证——F1-31 裁决候选 A）；recorded → 写 overrideIntent
   *   （本次目标——「已记录，下次执行生效」的标签承接）；
   * - run 级聚合：按成员键写——switched 成员写生效值 + overrideIntent（意图受理凭证，
   *   dmg-r3-4：宿主 run 级意图恒写，switched 成员后续重派同样吃 run 级覆盖，badge
   *   不等载荷重推）；not-active / not-applicable 成员写 overrideIntent（记账路径，
   *   重派生效）；失败名单成员不写生效值（分支③），但一律补写 overrideIntent 亮 badge
   *   （宿主 run 级意图恒写——聚合返回后统一写、不分成败码，失败成员重派吃覆盖），
   *   toast 分项呈现照常（成员标识 + 失败分型）。
   *
   * @returns 应答（成功）；失败返回 undefined（toast 已报，显示态未动）。
   */
  async function setSubagentModel(target: SubagentSetModelTarget): Promise<SubagentSetModelReply | undefined> {
    try {
      const reply = await subagentApi.setModel(target)
      applyReplyToDisplay(target, reply)
      return reply
    } catch (e) {
      // 「记账已写」型错误（D3 缺陷七）：处置表行 3/7（快照型 / 回读失败型）的错误
      // 应答在宿主侧先写了覆盖记账再回错误——错误本身即意图受理凭证，badge 与
      // 已记账型同通道亮灯（overrideIntent），不等轮边界载荷重推（缺陷四同机制）。
      // 词表外错误（credential_missing 未写 / 校验型未写 / 通道型未知）一律不写。
      const code = (e as { code?: unknown }).code
      if (
        target.subagentId !== undefined &&
        typeof code === 'string' &&
        (SUBAGENT_SET_MODEL_ACCOUNTED_ERROR_CODES as readonly string[]).includes(code)
      ) {
        displayStates.set(target.subagentId, { overrideIntent: toModelRef(target.provider, target.modelId) })
      }
      toastError(t('panel.sideDrawer.modelSwitchFailed', { msg: toErrorMessage(e) }))
      return undefined
    }
  }

  /** 应答 → 显示态写入（setSubagentModel 的状态半边；导出供测试直驱回执消费断言）。
   *  分域状态写入单源在模块级 applyChatModelReply / applyAggregateModelReply，此处只做
   *  域分流与失败 toast 接线（toast 依赖本 composable 闭包的 i18n）。 */
  function applyReplyToDisplay(target: SubagentSetModelTarget, reply: SubagentSetModelReply): void {
    const intentRef = toModelRef(target.provider, target.modelId)
    if ('kind' in reply) {
      // chat 域两型（subagentId 目标）
      const key = target.subagentId
      if (key === undefined) return
      applyChatModelReply(key, reply, intentRef)
      return
    }
    // run 级聚合（runId 目标）：按成员键分写（成员标识 = 聚合成员 runId）
    const runId = target.runId
    if (runId === undefined) return
    applyAggregateModelReply(runId, reply, intentRef, (failure) => {
      // toast 分项呈现照常（错误应答的失败事实必须可见——显示态补写不吞错误）
      toastError(t('panel.sideDrawer.modelSwitchMemberFailed', { member: failure.runId, reason: failure.reason }))
    })
  }

  return { setSubagentModel, displayOf, memberDisplayOf, applyReplyToDisplay }
}

// ── [subagent-detail-model-info 2026-10-15] 详情页模型信息展示合成 ──────────────

/**
 * 派发期模型来源展示三元组（SubagentTab header 消费）：触发器 title（切换指引 +
 * 当前实际盖章 ref 全值——标签可能被截断）、来源标注文案、来源完整语义 title。
 * 来源字段 = record.modelSource（spawn 时点标注，与 modelOverride/热切正交；
 * undefined = 存量 record 无字段，三元组全 undefined，消费方不展示）。
 */
export function useSubagentModelSourceBadge(
  record: ComputedRef<Subagent | null>,
  displayOf: (subagentId: string) => SubagentModelDisplayState | undefined,
  t: (key: string, params?: Record<string, unknown>) => string,
): {
  modelDisplay: ComputedRef<SubagentModelDisplay>
  modelTriggerTitle: ComputedRef<string>
  modelSourceBadge: ComputedRef<string | undefined>
  modelSourceTitle: ComputedRef<string | undefined>
} {
  // 标签四分支合成（§7.1 读取规则）一并下沉——组件只保留 readers 消费
  const modelDisplay = computed<SubagentModelDisplay>(() => {
    const recordValue = record.value
    if (recordValue === null) return { label: undefined as string | undefined, overridden: false }
    return resolveSubagentModelDisplay({
      display: displayOf(recordValue.subagentId),
      stampedModel: recordValue.model,
      modelOverride: recordValue.modelOverride?.model,
      recentEffectiveModel: recordValue.recentEffectiveModel,
      rawAgentStatus: recordValue.status,
    })
  })
  const modelTriggerTitle = computed<string>(() => {
    const base = t('panel.sideDrawer.subagentModelSwitchTitle')
    const actual = record.value?.model
    return actual !== undefined ? `${base}\n${t('panel.sideDrawer.subagentModelActual', { model: actual })}` : base
  })
  const modelSourceBadge = computed<string | undefined>(() => {
    const source = record.value?.modelSource
    return source !== undefined ? t(`panel.sideDrawer.subagentModelSource.${source}`) : undefined
  })
  const modelSourceTitle = computed<string | undefined>(() => {
    const source = record.value?.modelSource
    return source !== undefined ? t(`panel.sideDrawer.subagentModelSourceTitle.${source}`) : undefined
  })
  return { modelDisplay, modelTriggerTitle, modelSourceBadge, modelSourceTitle }
}
