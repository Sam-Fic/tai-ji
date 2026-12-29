import { readdirSync, rmdirSync } from "node:fs";
import { dirname } from "node:path";

import type {
  PlanDocMeta,
} from "@zhushanwen/extension-protocol";
import {
  PLAN_LIFECYCLE_STATES as PLAN_WIRE_STATES,
  PLAN_STATE_CUSTOM_TYPE,
  readLifecycleState,
  readPlanDocMetas,
  readResumeHint,
  truncateSelfReview,
  type PlanLifecycleState,
} from "@zhushanwen/extension-protocol";
import { transition, type PlanEvent, type PlanStorageState, type PlanTerminalState, type PlanTransitionResult } from "./machine.js";
import type { CustomEntry, ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { toErrorMessage } from "@zhushanwen/pi-ext-kit/guards";
import { getLogger } from "@zhushanwen/pi-ext-kit/logger";
import { filterActivePath } from "@zhushanwen/extension-protocol/session-path";
import type { GoalBridge } from "../bridge.js";

const logger = getLogger("goal/plan");

/**
 * 降级态等待原因（D2 resumeHint，取代旧 reviewStateSource 语义）：'resubmit' =
 * 会话重启（E3）后 agent 尚未重新提交审批。写入点 = index.ts E3 steer 重挂处；
 * 清除 = clearRoundFields 单函数出口（D4 收敛，三处轮次边界调用：resetPlanState /
 * activatePlanMode / submit-review 重挂起点）——不变量：resumeHint 只描述当前降级
 * 等待的原因，不跨轮残留（缺清除 = 跨 plan run 残留，C-U2 同型缺陷）。字面量与
 * shared PlanStateView.resumeHint 严格一致。
 */
export type PlanResumeHint = "resubmit";

/** 终态两值（领域机）：completed = 批准并派发执行；exited = 主动退出。共享全部终态规则。 */
export type { PlanTerminalState };

export interface PlanState {
  isActive: boolean;
  planFilePath: string;
  requirement: string;
  templateName: string;
  /**
   * --template 直传标记（D7 select-template 防御的判定信号；templateName/templateProvidedPath
   * 双字段合并后的独立判定字段——templateName 值域不变，直传事实不再以路径字段持久化）：
   * true = 直传进入；缺失 = 模板流程（进入与选中共用缺失态，防御只拦直传格）。
   * 重启经 entry 恢复，reset 时随退出失效。
   *
   * 双向版本错配登记（dev-link 窗口可达，生产被 Q-4 原子发版覆盖）：
   * ① 新扩展读旧 entry（双字段形态）：读侧把 templateProvidedPath 存在映射回本字段
   *   （readTemplateProvided），直传防御行为等价；
   * ② 旧扩展读新 entry（单字段形态）：旧读侧对缺失按模板流程降级，直传防御静默少拦
   *   （不误拦）——恢复动作 = dev-link 重新对齐版本后重试；生产出现该错配 = 原子发版
   *   被破坏的反证，重审本合并（候选替代 = 恢复 templateProvidedPath 双字段形态）。
   */
  templateProvided?: boolean;
  /** 挂载技能名清单（--skills 解析产物；模板流程为空数组——挂载声明，reset 时随退出失效） */
  skills: string[];
  /** 产物文档清单（register-doc 登记；reset 时保留——产物 tab 与 isActive 解耦，跨重开留存） */
  docs: PlanDocMeta[];
  /**
   * 生命周期状态（领域机五值 + idle 哨兵，8→5 收窄）：每次转移落盘，写唯一通道 =
   * applyPlanEvent（transition 纯函数，机器实体 plan/machine.ts）；登记例外 =
   * resetPlanState 的终态直写。`idle` 为「无实例」哨兵（不落盘）；旧 entry 的
   * revising/dispatching 在 applyPlanStateEntry 领域边界收窄（wire 层 readLifecycleState
   * 保留 8 值透传，MF-1 修后口径）。
   */
  state: PlanStorageState;
  /**
   * 上次 submit-review 的 selfReview（D9①④）：单字段双角色——E3 重挂回传源 + 防照抄
   * 比较基线（同值同写点无分歧路径）。写入点 = submit-review 转移落盘（写侧 4KB 截断）；
   * 清除 = clearRoundFields（D4 单函数出口）。
   */
  selfReview?: string;
  /** 降级态等待原因（见 PlanResumeHint）；清除 = clearRoundFields（D4 单函数出口） */
  resumeHint?: PlanResumeHint;
  /**
   * 上次 submit-review 时的 docs 快照指纹（planDocsFingerprint 产物）。缺失 = 无既往
   * 提交（首次提交 / reset 后 / 旧版 entry 重挂），重提交无变化检测不警告；reset 随
   * 退出失效（新 plan 轮次重新计数），重开 session 经 entry 恢复（E3 重挂同款受益）。
   */
  lastSubmitReviewDocsFingerprint?: string;
}

export const DEFAULT_PLAN_STATE: PlanState = {
  isActive: false,
  planFilePath: "",
  requirement: "",
  templateName: "",
  skills: [],
  docs: [],
  state: "idle",
};

/**
 * 计划态工具白名单（进入计划模式三处共用——slash 命令 / plan(enter) tool / session_start
 * 恢复；bash 在白名单内，文件写约束来自注入的计划模式提示词，见 pi-ext-021）。
 * 放在 state.ts（叶模块）而非 tool.ts：enter.ts 与本常量互需会造成 enter↔tool 循环依赖。
 *
 * ask_user（D10/F9）：提示词 Phase B 本就指示「Use ask_user tool if available」，白名单
 * 曾把它排除（结构性禁言）。feature-tier 依赖降级：ask-user 是可禁扩展，pi setActiveTools
 * 对不存在的工具名静默跳过——pi 实装锚点（1.0.0 复核）：dist/core/agent-session.js
 * setActiveToolsByName docstring "Only tools in the registry can be enabled. Unknown
 * and hidden tool names are ignored."——被禁时不报错不生效，提示词 "if available"
 * 条件语义即降级（回退对话流提问）。
 */
export const PLAN_MODE_TOOLS = ["read", "bash", "grep", "find", "ls", "plan", "ask_user"];

/**
 * plan 包注入消息的 customType（pi.sendMessage custom message 注入的 8 处调用
 * 统一使用）。命名对齐本包 entry customType 'plan-state' 的连字符风格
 * （设计 §2.1 双命名范式决策：各包跟随所在包 entry 惯例，跨包不统一）。
 * 放 state.ts（叶模块）理由同 PLAN_MODE_TOOLS。
 */
export const PLAN_CONTEXT_CUSTOM_TYPE = "plan-context";

/** Per-session state cache. Keyed by sessionId. */
export type PlanSessionMap = Map<string, PlanState>;

/**
 * taiji GUI 宿主谓词（isTaijiGuiHost）单点在 @zhushanwen/pi-ext-kit/guards（dmg-r1-7
 * 自本模块与 canvas host.ts 双实现收敛，本处 re-export 供 tool.ts / index.ts 原通道
 * import）：env 信号（TAIJI_AGENT_EXT_LOG === "1"，taiji runtime 恒注入）+
 * ctx.mode === "rpc"。D9 宿主分流的 plan 侧语义不变——非 GUI 宿主无 marker 路由
 * （pi TUI 原生渲染 \x00 控制符 title + JSON options 成乱码对话），submit-review /
 * complete / E3 恢复按本谓词三处分流（select / form / 恢复按钮 vs 文本软门）；
 * env 双语义耦合登记 SSOT（名义语义 = 扩展日志开关，拆专用宿主信号的退役条件）
 * 随谓词收敛迁至 ext-guards 分节注释，不再在本模块维护。
 */
export { isTaijiGuiHost } from "@zhushanwen/pi-ext-kit/guards";

/**
 * 挂起 select 的解散来源直传原语（D-B1-2，取代旧世代计数推断）：判别所需信息
 * 「是不是经 exitPlanMode 入口解散」产生于入口调用点，随挂起闭包直达等待处，
 * 消费侧不再按世代计数推断。
 *
 * 纪律：① dissolvedBy 由 markDissolved **一次赋值**（exitPlanMode 入口打 'self'；
 * 'external' 留给不经入口的外部解散显式打标，现无打标点——等待处按「非 'self'
 * 即外部」分派）；② 闭包身份天然携带轮次记忆——每个挂起 select 持有独立来源变量，
 * 跨轮迟到解散按各自闭包判别，无跨轮残留面；③ 禁入 PlanState/entry（进程内存态，
 * 随 controllers 注册表同生命周期）。
 */
export interface PendingSelect {
  controller: AbortController;
  /** 解散来源：undefined = 尚未解散（或外部级联未打标——turn abort 级联只 abort 不打标） */
  readonly dissolvedBy: "self" | "external" | undefined;
  /** 一次赋值：解散来源置位（重复调用以末次为准，正常路径仅入口打标一次） */
  markDissolved(source: "self" | "external"): void;
}

/**
 * 挂起 select 的 per-session 注册表（E10；值 = PendingSelect 含解散来源槽位，
 * 不新建注册表）。生命周期固定：每次发挂起 select 前 fresh 一个（见 freshPendingSelect），
 * select settled 即弃；session_start / session_shutdown / exitPlanMode 联动处清理。
 */
export type PlanAbortControllers = Map<string, PendingSelect>;

/**
 * 发挂起 select 前新建 PendingSelect 并登记。禁复用已 abort 的 controller——
 * pi 实装对已 abort 的 signal 在 createDialogPromise 首行短路立即 resolve undefined，
 * 复用会让退出后再入 plan 的 submit-review 瞬时静默取消。
 * pi 实装锚点：dist/modes/rpc/rpc-mode.js createDialogPromise 首行
 * `opts?.signal?.aborted` 即 `return Promise.resolve(defaultValue)`，select 的
 * defaultValue = undefined（E10 生命周期设计依据）。
 */
export function freshPendingSelect(
  controllers: PlanAbortControllers,
  sessionId: string,
): PendingSelect {
  // dissolvedBy 走闭包变量（getter 透出）：markDissolved 即便被解构调用也指向同一存储
  let dissolvedBy: "self" | "external" | undefined;
  const pending: PendingSelect = {
    controller: new AbortController(),
    get dissolvedBy() {
      return dissolvedBy;
    },
    markDissolved(source) {
      dissolvedBy = source;
    },
  };
  controllers.set(sessionId, pending);
  return pending;
}

/**
 * 单 ctx 对象（D-B4-3，批次 4 注册表签名收敛）：既有 per-session Map 注册表从散参签名
 * （sessions + controllers 两表逐层直传）收敛为本载体——states（per-session 生命周期态
 * 缓存）+ controllers（挂起 select 注册表，值 = PendingSelect 含解散来源槽位）两表收敛，
 * 「解散挂起 select」做成其方法（dissolveAll——exitPlanMode 入口打 'self' 标；'external'
 * 留给不经入口的外部解散显式打标）。widget.ts 无 per-session 存量（直调 ctx.ui.*），
 * 不在收敛范围——GUI 侧呈现态是 renderer 派生视图。
 */
export interface PlanCtx {
  /** per-session 生命周期态缓存（收敛前的 sessions 表） */
  states: PlanSessionMap;
  /** 挂起 select 注册表（E10，值 = PendingSelect 含解散来源槽位） */
  controllers: PlanAbortControllers;
  /**
   * per-session 工具集快照（进入收拢前记录，退出还原——快照式恢复语义见
   * snapshotActiveTools / restoreActiveTools 两函数）。禁入 PlanState/entry：
   * pi 激活集是进程内存态，跨重启无意义（重启后由 session_start 补收拢前重建）。
   */
  toolSnapshots: Map<string, string[]>;
  /**
   * 解散全部挂起 select：markDissolved 一次打标 + controller.abort（E10 因果链：打标
   * 先行保证等待收尾读到来源）+ 注册表清空（不留已 dissolved 的条目）。单活跃 session
   * 不变量下（pi 进程同时只有一个活跃 session；session_start/shutdown 联动清理）与
   * 「按 sessionId 解散单条」等价，全表遍历 + clear 是方法语义的自然形态。
   */
  dissolveAll(source: "self" | "external"): void;
  /**
   * no-ask 激活谓词（W3 收口：同包直读 GoalSession 状态，不再经 extension-protocol
   * 的 isNoAskActive slot 跨包间接层）。缺省 () => false = fail-open（非托管态）。
   */
  isNoAskActive: () => boolean;
  /** 包内 goal 桥（execute 档 complete 直调 goal createGoal）；缺省 null = 无桥（仅直测形态） */
  goalBridge: GoalBridge | null;
}

export interface PlanCtxDeps {
  isNoAskActive?: () => boolean;
  goalBridge?: GoalBridge;
}

/** 组合根入口（index.ts）：创建空注册表并装配解散方法 */
export function createPlanCtx(deps?: PlanCtxDeps): PlanCtx {
  const planCtx: PlanCtx = {
    states: new Map(),
    controllers: new Map(),
    toolSnapshots: new Map(),
    isNoAskActive: deps?.isNoAskActive ?? (() => false),
    goalBridge: deps?.goalBridge ?? null,
    dissolveAll(source) {
      for (const pending of planCtx.controllers.values()) {
        pending.markDissolved(source);
        pending.controller.abort();
      }
      planCtx.controllers.clear();
    },
  };
  return planCtx;
}

/**
 * 收拢前记录进入前工具集快照（快照式恢复的记录侧，D4 修订 dmg-r1-2）。
 *
 * 为什么快照式取代「按 exposure 档位过滤重建默认集」：过滤重建依赖档位分类与
 * 「注册即激活」假设——tool_search 实装（pi tool-search/index.js）以
 * exposure:"model-only" + defaultActive:false 注册（model-only 档但注册不激活），
 * 过滤器会把它点名进恢复集，而 setActiveTools 点名即声明给模型（pi
 * agent-session _applyToolLoadout 只滤 hidden）——未 opt-in tool_search 的独立 pi
 * 一次 plan 进出即把它常驻激活，击穿 D4 削减目标。快照式直接还原进入前事实，
 * 宿主内外一致、不依赖任何档位分类。
 *
 * 覆盖式写入：activatePlanMode 的 isActive 幂等检查保证进入时上一轮必已经过退出
 * 消费，正常路径无旧值可覆盖；异常残留（退出路径异常格未消费）由新值覆盖兜底。
 */
export function snapshotActiveTools(pi: ExtensionAPI, planCtx: PlanCtx, sessionId: string): void {
  planCtx.toolSnapshots.set(sessionId, pi.getActiveTools());
}

/**
 * 退出还原进入前工具集（快照式恢复的消费侧）。消费式：读后清槽——重复退出不再
 * 用已消费的旧快照覆盖用户此后激活的工具。
 *
 * 快照缺失（本进程无进入记录：从未进入的幂等退出等）时跳过、不动当前集——
 * 没有事实依据时不按推测重建（此时工具集未被本扩展收拢过，保持现状即正确）。
 */
export function restoreActiveTools(pi: ExtensionAPI, planCtx: PlanCtx, sessionId: string): void {
  const snapshot = planCtx.toolSnapshots.get(sessionId);
  if (snapshot === undefined) return;
  planCtx.toolSnapshots.delete(sessionId);
  pi.setActiveTools(snapshot);
}

/**
 * 生命周期写唯一通道（D1）：六 action 的状态写全走本函数——转移成功才改 state.state，
 * 副作用（persist / 注入 / 工具集）由调用方内联在转移成功后执行；`ok:false` 不落盘、
 * 不执行副作用（终态上 ok:false 不落盘 = 收尾点的兜底保险）。登记例外 = resetPlanState
 * 的终态直写（收尾落点，见其函数注释）。
 */
export function applyPlanEvent(state: PlanState, event: PlanEvent): PlanTransitionResult {
  const result = transition(state.state, event);
  if (result.ok) state.state = result.next;
  return result;
}

/**
 * requirement 长度封顶（64KB）：session.planState 帧在 runtime 出站检查（outbound-frame-registry）
 * 按「requirement 有界」归入不登记 LARGE_FIELD_REGISTRY 的标量/小列表类——超 32MB 的未登记帧
 * 会被整帧丢弃（前端 plan 面板缺失）。本封顶把该隐含前提变为代码保障（进入写侧 + entry 重建
 * 读侧双点）。截断只影响 state/entry/帧；进入提示词仍携带全文直达模型（message content 通路
 * 有既有注册表登记兜底）。
 */
// eslint-disable-next-line no-magic-numbers -- 64KB = 64 * 1024 字节换算常数
export const MAX_PLAN_REQUIREMENT_LENGTH = 64 * 1024;

/** requirement 封顶：超长截断 + 省略标记（含被省略字符数），短文本原样返回 */
export function capPlanRequirement(requirement: string): string {
  if (requirement.length <= MAX_PLAN_REQUIREMENT_LENGTH) return requirement;
  const omitted = requirement.length - MAX_PLAN_REQUIREMENT_LENGTH;
  return `${requirement.slice(0, MAX_PLAN_REQUIREMENT_LENGTH)}\n[requirement truncated: ${omitted} characters omitted]`;
}

/**
 * docs 快照指纹：fileName:version 按登记序拼接。register-doc 任何形态（新增 /
 * 同名原位 version+1）都会改变指纹 ⇒「与上次 submit-review 快照相同 ⇔ 期间无任何
 * register-doc」。空 docs 的指纹是空串，但 submit-review 的 no-docs 检查先行拦截，
 * 空串指纹不会入库。
 */
export function planDocsFingerprint(docs: PlanDocMeta[]): string {
  return docs.map((d) => `${d.fileName}:${d.version}`).join("|");
}

/**
 * Get plan state for a session. Returns cached state if available,
 * otherwise reconstructs from sessionManager and caches it.
 */
export function getPlanState(
  sessions: PlanSessionMap,
  sessionId: string,
  ctx: ExtensionContext,
): PlanState {
  const cached = sessions.get(sessionId);
  if (cached) return cached;

  const reconstructed = reconstructPlanState(ctx);
  sessions.set(sessionId, reconstructed);
  return reconstructed;
}

export function persistPlanState(pi: ExtensionAPI, state: PlanState): void {
  // customType 判别键 = canonical 常量 PLAN_STATE_CUSTOM_TYPE（extension-protocol 导出，
  // 值冻结——改即历史会话全部失联，冻结锚测试见 legacy-entries.test.ts）；runtime 派生视图链
  // （plan-state-extractor / session-records）消费同一常量。
  // optional 字段（templateProvided / selfReview / resumeHint / lastSubmitReviewDocsFingerprint）
  // 为 undefined 时 JSON 序列化自然消失，旧 entry 消费方对该字段惰性（D4 向后兼容）。
  // D2 取代式演进：reviewState / reviewStateSource 停写——新写只落 state / resumeHint /
  // selfReview；读侧对旧 entry 的映射见 applyPlanStateEntry（D2 读方①）。
  pi.appendEntry(PLAN_STATE_CUSTOM_TYPE, {
    isActive: state.isActive,
    planFilePath: state.planFilePath,
    requirement: state.requirement,
    templateName: state.templateName,
    templateProvided: state.templateProvided,
    skills: state.skills,
    docs: state.docs,
    state: state.state,
    selfReview: state.selfReview,
    resumeHint: state.resumeHint,
    lastSubmitReviewDocsFingerprint: state.lastSubmitReviewDocsFingerprint,
  });
}

/**
 * per-round 字段清理单函数（D4 clearRoundFields）：selfReview / resumeHint /
 * lastSubmitReviewDocsFingerprint 三个「只描述当前 plan 轮次」的字段随轮次边界
 * （退出 reset / 新轮进入 / submit-review 重挂起点）统一在此清除——三处清除点
 * 此前各自内联 delete，字段集的「同生命周期」约束靠三处注释互指维持；收敛后
 * 不变量单点表达：新增 per-round 字段只改本函数（grep `delete state.resumeHint`
 * 旧触点 = 本函数单出口）。
 *
 * executeSubmitReview 调用点随后置位 selfReview / 指纹（重挂起点写新值）——
 * delete→set 与原「仅 delete resumeHint」的属性终态一致，行为等价。
 */
export function clearRoundFields(state: PlanState): void {
  // selfReview：E3 回传源 + 防照抄比较基线只在本轮内有效，跨轮残留会误触新鲜度门
  delete state.selfReview;
  // resumeHint 只描述当前降级等待的原因，不跨轮残留（缺清除 = 跨 plan run 残留，
  // C-U2 同型缺陷：渲染上一轮「会话已重启」降级文案）
  delete state.resumeHint;
  // 指纹快照随轮次失效：新 plan 轮次从「无既往提交」重新计数，首次 submit-review
  // 不触发无变化警告（docs 虽保留供回看，但不作为检测基线）
  delete state.lastSubmitReviewDocsFingerprint;
}

/**
 * Reset plan state to its inactive resting form, persist, and clean up session cache.
 *
 * 终态矩阵（D5/E10/D3 连带段）：isActive=false + state=terminal（默认 'exited'，complete
 * 终局传 'completed'）+ selfReview/resumeHint/指纹清空 + skills 清空（挂载声明失效）+
 * docs 保留——产物 tab 由 docs.length 驱动、与 isActive 解耦，执行期（approve 后）与
 * 退出后（abort 后）都可回看产物文档；reset entry 持久，重开 session 后冷启动首次拉取仍恢复
 * docs 显示，至下次 /plan 同 slug 覆写。
 *
 * 终态直写例外登记（applyPlanEvent 之外唯一 state.state 写点）：因果序 = 正常路径调用点
 * 先行经 applyPlanEvent 完成转移（exitPlanMode 的 'exit' / executeComplete 的
 * 'exec_chosen'），本函数随后幂等重写同值（落 isActive=false 清洗 entry，state 值不变）；
 * 坏数据清洗路径（isActive=true 的终态/idle 残留，exitPlanMode ok:false 例外）无先行转移
 * 可依赖，终态落点由本直写承载。非第二转移通道——不经本函数产生任何 FSM 边，19 边表
 * 语义不受影响。
 */
/** 空 slug 目录清理（状态审查 P3-10）：enter 即 mkdir，未产任何文档即退出会留空目录残盘。
 * 仅删「真正为空」的 slug 目录——目录里有任何残留文件（含未登记杂文件）一律保留（保守，
 * 不做递归删除）；目录不存在 / 非空 / 不可读均降级跳过（warn 留痕），清理失败不影响退出主流程。
 */
function removeEmptyPlanDir(planFilePath: string): void {
  if (!planFilePath) return;
  try {
    const dir = dirname(planFilePath);
    if (readdirSync(dir).length === 0) rmdirSync(dir);
  } catch (error) {
    logger.warn("plan: empty plan dir cleanup skipped", { error: toErrorMessage(error) });
  }
}

export function resetPlanState(
  pi: ExtensionAPI,
  sessions: PlanSessionMap,
  sessionId: string,
  ctx: ExtensionContext,
  terminal: PlanTerminalState = "exited",
): PlanState {
  const state = getPlanState(sessions, sessionId, ctx);
  state.isActive = false;
  // 空目录清理必须在 planFilePath 清空之前（路径是唯一的目录推导来源）
  removeEmptyPlanDir(state.planFilePath);
  state.planFilePath = "";
  state.requirement = "";
  state.templateName = "";
  delete state.templateProvided;
  state.skills = [];
  // 终态参数（D3 连带段）：默认 'exited'，complete 终局传 'completed'——防 reset 覆写
  // completed（终态两值仅留诊断/审计区分，共享全部终态规则）
  state.state = terminal;
  // per-round 字段随退出失效（D4 单函数出口，字段语义见 clearRoundFields）
  clearRoundFields(state);
  persistPlanState(pi, state);
  sessions.delete(sessionId);
  return state;
}

function isPlanStateEntry(entry: SessionEntry): entry is CustomEntry<LegacyPlanEntryData> & { customType: typeof PLAN_STATE_CUSTOM_TYPE } {
  // 判别式收窄（type === "custom"）后可直接访问 customType/data，无需 cast。
  // 「字段存在即合法」：新字段全部 optional，旧四字段 entry 同样合法（D4 向后兼容）。
  return (
    entry.type === "custom" &&
    entry.customType === PLAN_STATE_CUSTOM_TYPE &&
    typeof entry.data === "object" &&
    entry.data !== null
  );
}

/**
 * 旧 schema entry data（D2 读方①映射源）：reviewState/reviewStateSource 是已停写的历史字段
 * （取代式演进——新写只落 state/resumeHint/selfReview），只在重建读侧映射消费；
 * templateProvidedPath 是双字段合并前已停写的直传路径字段（读侧映射 readTemplateProvided）。
 */
type LegacyPlanEntryData = Partial<PlanState> & {
  reviewState?: unknown;
  reviewStateSource?: unknown;
  templateProvidedPath?: unknown;
};

/** skills 白名单式读取：数组 + 逐项 string 检查，垃圾项丢弃（垃圾数据不进内存态） */
function readSkills(data: Partial<PlanState>): string[] {
  if (!Array.isArray(data.skills)) return [];
  return data.skills.filter((s): s is string => typeof s === "string");
}


/**
 * 生命周期状态与 resumeHint 读取（D2 读方①）：readLifecycleState / readResumeHint 直引
 * extension-protocol legacy-entries（D-B4-1 映射单源下沉——runtime 读方②同引一份，原本地
 * 拷贝删除；映射契约断言范围 = protocol 包内 legacy-entries.test.ts）。
 */

/**
 * selfReview 白名单式读取 + 有界防御：非 string（含缺失）归无值；读侧同样 4KB 截断
 * （对齐 readRequirement 读侧防御先例——保证派生/回传恒有界，封顶前旧 entry 超长文本
 * 在重建时同样封顶）。
 */
function readSelfReview(data: LegacyPlanEntryData): string | undefined {
  return typeof data.selfReview === "string" ? truncateSelfReview(data.selfReview) : undefined;
}

/** requirement 白名单式读取 + 长度封顶：非 string（含缺失）归空串；封顶前旧版 entry 的
 * 超长文本在重建时同样封顶（读侧防御，保证派生 plan 帧恒有界） */
function readRequirement(data: Partial<PlanState>): string {
  return typeof data.requirement === "string" ? capPlanRequirement(data.requirement) : "";
}

/** 快照指纹白名单式读取：非 string（含缺失）按无既往提交处理（D4 字段级降级） */
function readDocsFingerprint(data: Partial<PlanState>): string | undefined {
  return typeof data.lastSubmitReviewDocsFingerprint === "string"
    ? data.lastSubmitReviewDocsFingerprint
    : undefined;
}

/**
 * 直传标记读取（新旧 entry 双形态）：新字段直读（严格 === true，垃圾值按无值）；
 * 旧 entry 的 templateProvidedPath（合并前已停写路径字段，保留边界「entry 级旧字段映射」）
 * 存在即直传——直传防御行为等价，双向版本错配登记见 PlanState.templateProvided 注释。
 */
function readTemplateProvided(data: LegacyPlanEntryData): boolean | undefined {
  if (data.templateProvided === true) return true;
  return typeof data.templateProvidedPath === "string" ? true : undefined;
}

/**
 * 单条 plan-state entry 数据的逐字段应用（调用方已过 isPlanStateEntry 门，data 为
 * 非空对象；`?? {}` 仅为 data?: T 的类型 shim）。
 */
function applyPlanStateEntry(state: PlanState, data: LegacyPlanEntryData | undefined): void {
  // 逐字段 ?? 白名单式读取：旧版 entry 残留的 phase 字段被自然忽略（D6 兼容读）；
  // 新字段缺失（旧 entry）归一为空清单/无值（D4 字段级降级）
  const entryData = data ?? {};
  state.isActive = entryData.isActive ?? false;
  state.planFilePath = entryData.planFilePath ?? "";
  state.requirement = readRequirement(entryData);
  state.templateName = entryData.templateName ?? "";
  state.templateProvided = readTemplateProvided(entryData);
  state.skills = readSkills(entryData);
  state.docs = readPlanDocMetas(entryData.docs);
  // 生命周期状态：wire 层原样读（8 值含旧值），领域边界单点收窄（MF-1 修后口径：
  // 收窄禁在跨层共享 wire reader 内做）——revising→planning（修订归规划期）、
  // dispatching→approved（批准事实保留，表单挂起期等同已批准未执行）。
  const wireState = readLifecycleState(entryData, state.isActive);
  state.state = wireState === "revising" ? "planning" : wireState === "dispatching" ? "approved" : wireState;
  state.selfReview = readSelfReview(entryData);
  state.resumeHint = readResumeHint(entryData);
  state.lastSubmitReviewDocsFingerprint = readDocsFingerprint(entryData);
}

// 活跃路径裁剪（leafId 沿 parentId 回溯，撤回后被撤子树的 plan-state entry 不进
// 重建输入）收敛于 @zhushanwen/extension-protocol/session-path 单一实现（四包同构副本收编，防御
// 语义与回退口径见该包 filterActivePath 注释；runtime 侧 plan-state 提取器保持
// 独立——extension 不能 import runtime 包）。


/**
 * 最后一条 plan-state entry 的原始 wire 生命周期值（一次性现扫；E3 恢复分支判定源）。
 *
 * MF-1 修后口径：领域收窄只发生在 applyPlanStateEntry 的领域边界，wire 原值（含
 * revising/dispatching 旧值）不进 PlanState——恢复分支需要旧值时用本函数按需现读，
 * 不在内存态挂影子字段。活跃路径过滤与重建同源（被撤子树 entry 不参与）；无 entry /
 * 值缺失返回 null。
 */
export function lastRawPlanState(ctx: ExtensionContext): PlanLifecycleState | null {
  try {
    const entries = filterActivePath(ctx.sessionManager) as ReadonlyArray<SessionEntry>;
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i];
      if (!isPlanStateEntry(entry)) continue;
      const raw = (entry.data as { state?: unknown } | undefined)?.state;
      return typeof raw === "string" && (PLAN_WIRE_STATES as readonly string[]).includes(raw)
        ? (raw as PlanLifecycleState)
        : null;
    }
  } catch (error) {
    logger.warn("plan: raw lifecycle state scan skipped", { error: toErrorMessage(error) });
  }
  return null;
}

export function reconstructPlanState(ctx: ExtensionContext): PlanState {
  const state = { ...DEFAULT_PLAN_STATE };
  const entries = filterActivePath(ctx.sessionManager);

  for (let i = entries.length - 1; i >= 0; i--) {
    // entries[i] 是复杂表达式（TS 不收窄），检查移到 const 变量上
    const entry = entries[i];
    if (!isPlanStateEntry(entry)) continue;
    applyPlanStateEntry(state, entry.data);
    break;
  }

  return state;
}
