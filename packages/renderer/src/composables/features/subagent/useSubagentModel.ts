/**
 * useSubagentModel —— chat 域子代理执行模型切换编排（subagent-model-switch §7.1
 * 入口层前端半边；R2 features 层）。workflow run 级模型切换走 workflow-next store
 * 的 setModel（session.workflowAction），不经本 composable。
 *
 * 回执消费范式照 useModel.ts：应答到达才写显示态，禁用请求值乐观写——已生效型的
 * 生效模型可能 ≠ 请求目标；已记账型不携带档位值。RPC 失败默认不写任何状态，例外：
 * 按「记账已写」型错误码（SUBAGENT_SET_MODEL_ACCOUNTED_ERROR_CODES）亮 overrideIntent
 * （宿主先写覆盖记账再回错误，错误即意图受理凭证）。
 *
 * 显示态存 renderer 会话期模块级 reactive Map（不写 Subagent.model 载荷字段），重载后
 * 由详情载荷字段承接，见 resolveSubagentModelDisplay。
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
  SubagentSetModelReply,
  SubagentStatus,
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

/** 显示态键 = subagentId。 */
type DisplayKey = string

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
  /** 详情载荷主体的子代理执行状态（SubagentStatus）。分支④活进程门控：仅 'running' 时分支④可达。 */
  rawAgentStatus?: SubagentStatus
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

/** setSubagentModel 的目标参数（wire 契约：chat 域 subagentId；provider 品牌类型随 wire 契约）。 */
export interface SubagentSetModelTarget { // oe-exempt:20261006:framework:wire 切换目标契约形状（u-foundation 定形，单实现常态）
  subagentId: string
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

  /**
   * 提交切换：请求 → runtime → 宿主编排 → chat 两型应答写显示态：
   * effective → 写 effectiveModel（回读生效值）+ overrideIntent（意图受理凭证）；
   * recorded → 写 overrideIntent（本次目标——「已记录，下次执行生效」的标签承接）。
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
        typeof code === 'string' &&
        (SUBAGENT_SET_MODEL_ACCOUNTED_ERROR_CODES as readonly string[]).includes(code)
      ) {
        displayStates.set(target.subagentId, { overrideIntent: toModelRef(target.provider, target.modelId) })
      }
      toastError(t('panel.sideDrawer.modelSwitchFailed', { msg: toErrorMessage(e) }))
      return undefined
    }
  }

  /** 应答 → 显示态写入（chat 两型，状态写入单源 = 模块级 applyChatModelReply）。 */
  function applyReplyToDisplay(target: SubagentSetModelTarget, reply: SubagentSetModelReply): void {
    applyChatModelReply(target.subagentId, reply, toModelRef(target.provider, target.modelId))
  }

  return { setSubagentModel, displayOf, applyReplyToDisplay }
}

// ── [subagent-detail-model-info 2026-10-15] 详情页模型信息展示合成 ──────────────

/**
 * 派发期模型来源展示三元组（SubagentTab header 消费）：触发器 title（切换指引 +
 * 当前实际盖章 ref 全值——标签可能被截断）、来源标注文案、来源完整语义 title。
 * 来源字段 = record.modelSource（spawn 时点标注，与 modelOverride/热切正交；
 * undefined = 存量子代理无字段，三元组全 undefined，消费方不展示）。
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
