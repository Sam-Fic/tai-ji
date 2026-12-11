// src/orchestration/run-events.ts
//
// Workflow run 事件词表与 journal 接口类型层（设计 workflow-architecture-redesign §3.3 D5）。
//
// 为什么需要它：纯快照投影只有终态一帧，「怎么死的」无从回答——重试轨迹
// （第一波 21 秒全灭、重试波写完报告）完全不可见，重试能掩盖事故。本模块定义
// run 级事件的词表（判别联合）与 journal 接口形态，为事件 journal（append/scan
// 实装、快照投影、注册表投影）提供类型地基。
//
// 范围边界：词表/类型层 + 状态机（合法转移表数据 + transition 纯函数）+
// journal 实装（createRunEventJournal：JSONL 落 <dir>/<runId>.record.jsonl
// ——[D1] record 单源事件流，runId 即 generateRunId 的 wf- 前缀产物；
// 与 run 既有 store 同目录与否由调用方传 dir 决定）。
// 清理规则（cap + TTL，仅已终局 run）归 Q2 注册表单元，此处不写。
//
// 词表边界（D5）：事件族裁剪自 zcode dwf_event、按 taiji 域命名。taiji workflow
// 脚本 API 面只有 agent/parallel/pipeline/phase/log（worker-script-builder 注入的
// 完整集合），无脚本内子进程调用通道，故不设脚本子进程事件（zcode world-run 族
// 无对应物）。[U4 pi-workflow-run-resource-model] 曾 additive 扩容 member-pool（成员
// 复用池登记/清空，决策 9）——[D6 绑定消解] 随独立池实体取消而删除（绑定改承载于
// agent-started 载荷字段）。[W2 D2] 死形态清退：ask-executing 事件（无生产写入
// 方）删除。[D4 事件词对齐 pi]（workflow-run-resume-revision）：ask-* 自造前缀改为
// agent-started/agent-retrying/agent-settled（pi 原生 agent_start…agent_settled 同构），
// 并新增 phase-started/phase-settled（D3 phase 状态机转移事件）与
// run-interrupted/run-resumed（D2 interrupted 暂停态的转移事件）+ model-override（模型覆盖记录，不进状态机）+ worker-log（诊断）——词表 11 个。
//
// 层归属：Engine。状态机核心（词表 + 转移表 + transition）零 IO / 零时钟依赖，
// 可独立编译测试；journal 实装是本模块唯一 IO 边（node:fs + core logger facade）。

// ── 终局证据读序（权威声明）──────────────────────────────────
//
// 「这个 run 终局了吗、怎么死的」的判法在 [D1] record 单源收敛后只有一条：
// record 事件流 fold（本文件词表 + 转移表），fold 终帧 terminal 即终局，无第二
// 判据可分叉。manifest（<runId>.json）降格为 run-settled 终局事件的派生缓存/
// 索引（转移表 manifest-write 输出动作同批写出，可随时从 record 重建，损坏即
// 重建，不构成第二份事实）——仅两个用途：retention / 对账清理的加速判定
// （findRunSettlementEvidence 通道）与终局诊断的独立可寻址落点。
//
// record 流的磁盘清理归裁决点 7 对账清理（无主 run 五件全删）——pi 壳域 run 域
// 保留期不裁 record 流（prune 候选锚定 state 快照族，run-state-evidence [D1 后
// 射程] 段），故「record 流被保留期裁剪、manifest 成终局事实最后落点」的形态在
// 现行写入面无正常产生通道；findRunSettlementEvidence 的 manifest 兜底分支保留
// 为残局防御（外部删除 / 清理部分失败），非设计内读序。
//
// interrupted 不是终局（[D2] interrupted 入 lifecycle 为暂停态）：run-interrupted
// 转移事件只表达「执行中断、无活体」，fold 停在 interrupted 的 run 可经
// run-resumed 复活（resume 编排，U2）；prune / 对账清理对 interrupted 态天然
// 不获资格（fold 不达 terminal——宁保留不误裁）。

// 引擎协议码运行时 guard（SDK 权威词表，RunErrorCode engine 家族收窄用——自造匹配
// 逻辑会与 SDK 词表演进漂移）。
import {
  isEngineErrorPassthroughCode,
  isEngineProtocolErrorCode,
} from "@zhushanwen/subagent-engine-sdk";

// [M6] 状态机表与判定迁移 @zhushanwen/state-machine 基建承载（设计
// state-machine-infrastructure §6 D6-M6 / §7.2 V3）：表行 guard/outputs/
// terminalOutcome 声明直译；编排（appendTransition）与 fold 留域内（run 是
// 事务外壳边界外域，见 D2）。错误类型保形经 errorFactory 构造既有
// IllegalTransitionError 实例（terminal-actions 4 处 instanceof 分类分支与
// worker-message-pump 让位吸收路径仍命中，D4）。
import { defineStateMachine, type MachineEvent } from "@zhushanwen/state-machine";

// [D1 Class A] run 域词汇下沉 shared；本文件 re-export 保持 orchestration 消费面与 barrel 不变
import type { RunEventType } from "../shared/run-vocabulary.ts";
import type { RunErrorCode, RunOutcome } from "../shared/run-vocabulary.ts";
export { ALL_RUN_OUTCOMES, RUN_EVENTS_SUFFIX, RUN_EVENT_TYPES } from "../shared/run-vocabulary.ts";
export type { RunErrorCode, RunEventType, RunOutcome } from "../shared/run-vocabulary.ts";
import { MAX_ERROR_LOGS } from "./worker-message-pump-constants.ts";
// [§3.1.3 基座单源] append/scan 实现在 shared/jsonl-event-stream.ts（与 record 事件
// journal 共用同一实现体，差异经策略注入——本文件只提供 run 域策略）。
import type { AgentFailureKind, AgentUsage, DoneReason, WorkerLogEntry } from "./models/types.ts";
import type { WorkflowRun } from "./models/workflow-run.ts";
// [D1 组 2 下沉] 事件载荷契约族权威在 shared/run-event-contracts.ts；状态机区与 fold
// 消费的下述符号经本行直接指向权威（下方 re-export 块供 orchestration 消费面、barrel
// 与外部包深导入零改动）。
import type {
  FailedMemberReport,
  PartialMemberReport,
  WorkflowRunEvent,
  WorkflowRunEventInput,
} from "../shared/run-event-contracts.ts";

// ── 终态双维度（D5-1 → [D2] 四态重构）────────────────────────







// ── DoneReason → RunOutcome 映射表定稿（与下方 RunErrorCode 映射同族的姊妹单点）──

/**
 * DoneReason 五因 → RunOutcome 的单点映射（[W2 D5] 映射表定稿 + [D2] time_limited
 * 升格改写，dispatch 链语境）。
 *
 * 全表（五值逐行）：
 *
 * | DoneReason      | outcome      | errorCode 承载        | 语义依据 |
 * |-----------------|--------------|----------------------|---------|
 * | completed       | done         | —                    | 成功（[D2] completed→done 同词贯穿） |
 * | failed          | failed       | 因提取（extractFailedRunErrorCode） | 执行失败 |
 * | aborted         | cancelled    | —                    | 用户主动取消（cancel-requested 控制事件合成路径的终局 outcome 同值——转移表 cancelled 行与本映射构造性一致） |
 * | budget_limited  | failed       | 'budget_limited'     | 预算耗尽 = 任务没跑完，failed 是用户视角的诚实归因（维持 failed && errorCode 分级） |
 * | time_limited    | time_limited | —                    | [D2] 活体墙钟预算超时升格为独立 outcome（新写入方无码；错误处理分级改双路判定——outcome=time_limited 直判） |
 * | partially_succeeded | partially_succeeded | —            | [subagent-observability §3.3.8] 部分成功独立档（成员交付结算派生，聚合规则归 u4；失败成员因经 failedMembers[].cause 承载） |
 *
 * 被动收编语境注记：[D2] 后收编不再落 run-settled(outcome=interrupted)——中断 =
 * run-interrupted 转移事件（非终局帧），由收编写入方（D15 入口 interruptRun）直
 * 写，不经本函数派生。
 *
 * 消费方：core terminal-actions 的 dispatchFinalRunSettle（同构判别，aborted
 * 分支走 cancel-requested 合成不改用本函数——两条路径的 outcome 语义一致）。
 * 壳侧通知载荷的 outcome 字段不经本函数：帧直取（settlement.outcome，与
 * run-settled 帧同源）+ DoneReason 经 runSettledOutcomeToDoneReason 反向派生；
 * 漂移信号 = 通知 outcome ≡ record run-settled 帧 outcome。
 */
export function doneReasonToRunOutcome(reason: DoneReason): RunOutcome {
  switch (reason) {
    case "completed":
      return "done";
    case "aborted":
      return "cancelled";
    case "failed":
    case "budget_limited":
      return "failed";
    case "time_limited":
      return "time_limited";
    // [subagent-observability §3.3.8] 部分成功 = 独立 outcome（不折进 failed——
    // 「一半成功」与全败不可分辨即故障 B 反方向失真）。
    case "partially_succeeded":
      return "partially_succeeded";
  }
}

// ── DoneReason → RunErrorCode 映射（词表语义的同位归属：映射的每个分支都引用
// 上方词表收录依据；唯一消费方 = terminal-actions 的 dispatchFinalRunSettle，
// 与本文件上方 doneReasonToRunOutcome 同族——同一个 DoneReason 判别）──

/**
 * DoneReason → RunErrorCode 的单点映射。
 *
 * - completed/aborted：成功与取消（cancel-requested 控制事件合成路径）不带码
 *   （RunSettledEvent.errorCode 字段语义「失败时才有」）；
 * - budget_limited：run 级终局码恒等映射（同名字面量，上方注释载收录依据）；
 * - time_limited：[D2] 无码（超时终局已升格为 outcome 直判，RunErrorCode 的
 *   time_limited 成员保留为历史帧解析，新写入方不产出）；
 * - failed：按因提取；
 * - partially_succeeded：无码（[subagent-observability §3.3.8] 部分成功非 failed
 *   终局；失败成员的因经终局帧 failedMembers[].cause 点拼承载，u4 接线）。
 */
export function finalRunErrorCodeOf(run: WorkflowRun, doneReason: DoneReason): RunErrorCode | undefined {
  switch (doneReason) {
    case "completed":
    case "aborted":
    case "time_limited":
    case "partially_succeeded":
      return undefined;
    case "budget_limited":
      return "budget_limited";
    case "failed":
      return extractFailedRunErrorCode(run);
  }
}

/**
 * failed 族的因提取：扫描最后一个失败 call 的 result（终局因的时序近似——多 agent
 * run 下脚本可能吞掉早先失败后自身错误终局，与 stderrTeePath 诊断引用「最后一帧」
 * 的取值纪律同一取舍；单 agent 失败即主流终局场景精确）。
 *
 * 优先级：① 引擎协议码——AgentResult.error 文本的 `<code>: <detail>` 前缀格式是
 * SDK 跨面契约（EngineSdkError message 恒为该形态，AgentOutcome.error 与协议
 * error 帧共用），前缀命中 SDK 固定词表（engine_crashed 等）或 engine_ 透传面
 * 才落码（guard 收窄防普通错误文案误判）；② failureKind（ask 级分诊标签）；
 * ③ "unknown"（保守可诊断成员，诊断全文仍在 reason/trace 面）。
 */
function extractFailedRunErrorCode(run: WorkflowRun): RunErrorCode {
  let lastError: string | undefined;
  let lastFailureKind: AgentFailureKind | undefined;
  for (const call of run.state.calls.values()) {
    const result = call.result;
    if (result !== undefined && result.error !== undefined) {
      lastError = result.error;
      lastFailureKind = result.failureKind;
    }
  }
  if (lastError !== undefined) {
    const sep = lastError.indexOf(": ");
    if (sep > 0) {
      const code = lastError.slice(0, sep);
      if (isEngineProtocolErrorCode(code)) return code;
      if (isEngineErrorPassthroughCode(code)) return code as `engine_${string}`;
    }
  }
  return lastFailureKind ?? "unknown";
}

// ── 事件词表与载荷契约（D1 组 2 下沉：权威在 shared/run-event-contracts.ts）──

// [D1 反向依赖收编决策一] run 事件载荷契约族（EventEnvelope 信封 + 11 个事件成员
// 接口 + AgentIdentity + WorkflowModelOverride + 判别联合 + journal 接口形态）权威迁
// shared；本文件 re-export 保持 orchestration 消费面、barrel 与外部包深导入零改动。
// 状态机区与 fold（下方）经顶部 import 直接消费 shared 权威。
export type {
  EventEnvelope,
  RunCreatedEvent,
  AgentStartedEvent,
  AgentRetryingEvent,
  AgentSettledEvent,
  PhaseStartedEvent,
  PhaseSettledEvent,
  RunInterruptedEvent,
  RunResumedEvent,
  RunSettledEvent,
  FailedMemberReport,
  PartialMemberReport,
  ModelOverrideEvent,
  WorkerLogEvent,
  WorkflowModelOverride,
  WorkflowRunEvent,
  WorkflowRunEventInput,
  RunEventJournal,
} from "../shared/run-event-contracts.ts";

// ── 状态词表（D5-1 → [D2] 四态 + interrupted 暂停态）──────────

/**
 * lifecycle 全集（[D2] 四态 + interrupted 暂停态——workflow-run-resume-revision）。
 *
 * 语义链：created（创建校验通过、run-created 未落 record）→ running（脚本已开跑
 * ——原 dispatched 并入：两态对取消/终局/停滞/恢复行为完全相同且无消费方，转移
 * 表实证两态的 cancel-requested 行逐字等价）→ settling（全部 call 落定 / 重试预算
 * 耗尽，终局判定中）→ terminal（吸收态，outcome 四值）。interrupted 为暂停态
 * （running/settling → interrupted：崩溃收编或 terminate 被动失联；interrupted →
 * running：resume 复活）——不是终局，「执行中断、无活体」的可续语义，无特殊
 * 转移行、无 guard（原为续跑设计的 terminal→dispatched 特殊转移行与 guard 收窄
 * 整体取消）。与 outcome 维正交：只有 terminal 行产生 outcome，其余 lifecycle 的
 * outcome 恒缺省（由 transition 构造性保证）。
 */
export const ALL_RUN_LIFECYCLES = [
  "created",
  "running",
  "settling",
  "interrupted",
  "terminal",
] as const;

export type RunLifecycle = (typeof ALL_RUN_LIFECYCLES)[number];

/**
 * run 状态机状态（两维正交的扁平形态）。
 *
 * 为什么扁平而非嵌套判别联合（`{ lifecycle: "terminal"; outcome } | 其余`）：
 * 「outcome 仅 terminal 出现」是机器不变量，transition 是 RunLifecycleState 的唯一构造
 * 点（表行声明 terminalOutcome 或从 run-settled 事件取），消费侧读 outcome 前
 * 只需一处 `lifecycle === "terminal"` 判定；嵌套形态把同一不变量复制进类型系统，
 * 全部消费点多一层 narrow，收益不抵摩擦。
 */
export interface RunLifecycleState { // oe-exempt:20260929:framework:workflow/record 协议契约类型——ports 类型契约先行、单实现常态（dev-0.10.5 已验收代码 merge 带入）
  lifecycle: RunLifecycle;
  /** 终局形态——仅 lifecycle === "terminal" 时有值（transition 构造性保证）。 */
  outcome?: RunOutcome;
}

/** 状态机初始态（run 创建点与 journal fold 起点共用）。 */
export const INITIAL_RUN_LIFECYCLE_STATE: RunLifecycleState = { lifecycle: "created" };

// ── 控制事件词表（驱动转移、不属 journal 词表——D5 第 2 层注记）─

/**
 * 控制事件类型全集（[W2 D2] 死形态清退后 1 个）。
 *
 * 为什么独立于 RUN_EVENT_TYPES：控制事件源于用户/宿主/投影判定，不是编排层
 * 事件流的一帧——驱动转移但不直接落 journal。类型层经 TransitionTrigger 并集
 * 区分两个词表；journal.append 的参数类型（WorkflowRunEventInput）构造性排除控制
 * 事件，控制终局路径需要写入记录时由调用侧合成 run-settled（见输出动作注释）。
 * watchdog-fired 已随 settled-watchdog 本体删除（pi-workflow-run-resource-model
 * 决策 6-D9）；host-died / abandon-elapsed 随 [W2 D2] 死形态清退删除（均无生产
 * 投递点：事件流停止的待恢复判读归注册表投影相，被动终局化走 adoptInterruptedRun
 * → settleRunAccounting 原语，不经状态机控制触发）。
 */
export const CONTROL_TRIGGER_TYPES = [
  "cancel-requested",
] as const;

export type ControlTriggerType = (typeof CONTROL_TRIGGER_TYPES)[number];

/**
 * 控制事件判别联合。载荷只带自由文本 reason（诊断用），不带 ts——ts 信封由
 * 调用侧在合成写入记录事件 / 终局通知时补（transition 纯函数契约，见函数注释）。
 */
export type ControlTrigger = { type: "cancel-requested"; reason?: string };

/** 转移触发全集 = journal 词表事件（input 形态——seq 是存储信封，不参与裁决）+ 控制事件。 */
export type TransitionTrigger = WorkflowRunEventInput | ControlTrigger;

// ── 输出动作词表（转移的声明性输出，P1b 接线消费）──────────────

/**
 * 输出动作标签全集（3 个）。
 *
 * 状态机核心不执行动作——transition 只裁决「哪些动作应该发生」，执行归调用侧
 * （P1b 接线：workflow-dispatch / settle 编排点）。标签语义：
 * - journal-append：事件落 journal。触发事件属 journal 词表时 = 事件本身；
 *   控制事件触发的终局转移 = 调用侧合成的 run-settled 事件（cancel →
 *   outcome:cancelled；ts 信封由调用侧补）
 * - manifest-write：终局投影——manifest/.state 写 outcome/errorCode（D5-4）
 * - notify：终局通知触发（D7；pending:unregister 随通知闭环）
 *
 * kill-run-topology 已随 D9-2 定点杀链删除（pi-workflow-run-resource-model
 * 决策 6-D1：cancel 收敛窗满 / armed 超时兜底改走「合成终态 + finalizeRun 收尾
 * dispose」，镜像过滤杀链整体被 dispose 替代）。
 */
export const TRANSITION_OUTPUT_TYPES = [
  "journal-append",
  "manifest-write",
  "notify",
] as const;

export type TransitionOutput = (typeof TRANSITION_OUTPUT_TYPES)[number];

// ── 合法转移表 + 唯一入口 transition（基建承载）──────────
//
// 表 = @zhushanwen/state-machine 机器声明（见下方 RUN_MACHINE）：行式表
// （guard 行内函数值；from 数组消重复行），判定（查表 / guard 求值 /
// 多命中不变量 / 合法事件清单派生）归基建内核。域内保留：
// - 对外 transition 三参签名与返回形态（本模块消费方 = terminal-actions 的
//   appendTransition 编排 + 域内 fold——两者零改动，run 是事务外壳边界外域见 D2）；
// - IllegalTransitionError 错误类型（errorFactory 保形构造，D4）。

/**
 * running × agent-settled 二支的裁决输入。
 *
 * enterSettling = 本次 settle 后无在途 ask 且无排定重试（预算耗尽或全部
 * settled），直接进入终局判定。缺省 / false = 留在 running——journal fold
 * 重放无此上下文，保守取 running 支：重放至多把 settling 延后到 run-settled
 * 帧（fold 下 settling 是不可重现的活体内瞬态），终局正确性不受影响。
 */
export interface TransitionContext { // oe-exempt:20260929:framework:workflow/record 协议契约类型——ports 类型契约先行、单实现常态（dev-0.10.5 已验收代码 merge 带入）
  enterSettling?: boolean;
}

/** 转移结果：次态 + 应发生的输出动作（声明性标签，执行归调用侧）。 */
export interface TransitionResult { // oe-exempt:20260929:framework:workflow/record 协议契约类型——ports 类型契约先行、单实现常态（dev-0.10.5 已验收代码 merge 带入）
  state: RunLifecycleState;
  outputs: readonly TransitionOutput[];
}

/** 表外转移（编程错误）——fail-fast 抛出，message 含恢复动作指引。 */
export class IllegalTransitionError extends Error {
  readonly from: string;
  readonly on: string;
  constructor(from: string, on: string, detail: string) {
    super(`非法 run 状态转移：lifecycle=${from} 不接受事件 ${on}。${detail}`);
    this.name = "IllegalTransitionError";
    this.from = from;
    this.on = on;
  }
}

/**
 * 转移事件词表（机器 events）= journal 事件去掉诊断/记录两类 + 控制事件。
 *
 * worker-log / model-override 不进机器词表（M6 fold 侧登记①）：诊断/记录面与
 * 生命周期正交，fold 显式枚举跳过（foldRunEventCheckpoint）；对 transition 投递
 * 则恒表外 fail-fast（appendTransition 首行的结构防线——非转移事件进不了转移
 * 裁决链，合法直写走 journal.append 的记录/诊断写点）。
 */
type RunTransitionEvent = Exclude<RunEventType, "worker-log" | "model-override"> | ControlTriggerType;

/**
 * run 生命周期机器声明（行式表 12 行、展开 15 边——from 数组消重复）。
 *
 * - guard 二支（running × agent-settled）行内函数值：互补 guard
 *   `ctx?.enterSettling !== true` / `=== true` 恒单命中（「其余情况落到此行」的
 *   兜底语义由互补 guard 表达，不设无 guard 垫底行——D3 匹配语义）；undefined
 *   ctx 落 more-work-expected 支，域内 fold 调 transition 不传 ctx 的保守取支
 *   由此保形。
 * - terminalOutcome：cancel-requested 行固定值 'cancelled'；run-settled 行
 *   `{ fromEvent: "outcome" }` 从事件载荷取（RunSettledEvent.outcome）。
 * - errorPolicy 'throw' + errorFactory 构造既有 IllegalTransitionError 实例
 *   （错误类型保形，D4：terminal-actions 4 处 instanceof 分类分支与
 *   worker-message-pump 让位吸收路径仍命中；消息含合法事件清单的结构不变，
 *   detail 文本由基建统一组装）。
 * - terminal 是吸收态：states 显式 `terminal: true` 声明、无出边——任意事件
 *   表外 fail-fast。
 */
export const RUN_MACHINE = defineStateMachine<RunLifecycle, RunTransitionEvent, TransitionContext>({
  name: "run-lifecycle",
  states: {
    created: {},
    running: {},
    settling: {},
    interrupted: {},
    terminal: { terminal: true },
  },
  initial: "created",
  events: {
    "run-created": {},
    "phase-started": {},
    "phase-settled": {},
    "agent-started": {},
    "agent-retrying": {},
    "agent-settled": {},
    "run-interrupted": {},
    "run-resumed": {},
    "run-settled": {},
    "cancel-requested": {},
  },
  transitions: [
    // ── created：创建写入记录前 ──
    { from: "created", on: "run-created", to: "running", outputs: ["journal-append"] },

    // ── running：call 执行段（多波自环 + agent-settled 二支 + phase 子状态机自环）──
    { from: "running", on: "phase-started", to: "running", outputs: ["journal-append"] },
    { from: "running", on: "phase-settled", to: "running", outputs: ["journal-append"] },
    { from: "running", on: "agent-started", to: "running", outputs: ["journal-append"] },
    { from: "running", on: "agent-retrying", to: "running", outputs: ["journal-append"] },
    // agent-settled 二支：more-work-expected（重试预算未尽/在途 ask 仍在 → 留 running；
    // undefined ctx 也落此支——fold 保守取支）
    { from: "running", on: "agent-settled", to: "running", guard: (ctx) => ctx?.enterSettling !== true, outputs: ["journal-append"] },
    // adjudicate-now（预算耗尽/全部 settled → 终局判定）——与上行互补恒单命中
    { from: "running", on: "agent-settled", to: "settling", guard: (ctx) => ctx?.enterSettling === true, outputs: ["journal-append"] },
    { from: ["running", "settling"], on: "run-interrupted", to: "interrupted", outputs: ["journal-append"] },
    { from: ["running", "settling"], on: "run-settled", to: "terminal", terminalOutcome: { fromEvent: "outcome" }, outputs: ["journal-append", "manifest-write", "notify"] },
    { from: ["running", "settling"], on: "cancel-requested", to: "terminal", terminalOutcome: "cancelled", outputs: ["journal-append", "manifest-write", "notify"] },

    // ── settling：终局判定中（等 run-settled / cancel；崩溃窗内可被中断）──
    { from: "settling", on: "phase-settled", to: "settling", outputs: ["journal-append"] },

    // ── interrupted：暂停态（[D2] 非终局——run-resumed 复活是唯一出边）──
    { from: "interrupted", on: "run-resumed", to: "running", outputs: ["journal-append"] },

    // ── terminal：吸收态，无表行（任意事件 fail-fast，D5 表末行）──
  ],
  errorPolicy: "throw",
  errorFactory: (info) => new IllegalTransitionError(info.from, info.on, info.detail),
});

/**
 * 状态机唯一入口（纯函数）：(当前态, 触发) → (次态, 输出动作)。
 *
 * 纯函数契约：无 IO、无 Date.now / Math.random——ts 信封由调用侧补（构造事件时
 * 打点，控制事件合成 run-settled 写入记录时打点）。P1b 接线形态：
 * 1. 活体路径：编排点在每个事件/control 触发处调 transition，按 outputs 执行
 *    动作（journal-append → append 或合成 run-settled 后 append；terminal 后
 *    单写者停止向该 run append——terminal × 任意事件 fail-fast 即该纪律的守卫）；
 * 2. fold 重放：scan(runId) 逐事件 transition（不传 ctx），终帧落 terminal 或
 *    停在 running（= 投影侧 interrupted 判读的输入）；
 * 3. 状态查询走投影（事件流 fold），禁止直写状态字段（D5-4）。
 *
 * M6 后判定委托 RUN_MACHINE.transition（基建内核承载查表/guard 求值/多命中
 * 不变量/合法事件清单派生）；表外转移仍抛 {@link IllegalTransitionError}
 * （errorFactory 保形构造既有类实例——含当前态 / 事件 / 该态合法事件清单，
 * 错误信息可操作）。签名与返回形态对消费方（appendTransition 编排 + 域内
 * fold）保形零改动。
 */
export function transition(
  state: RunLifecycleState,
  trigger: TransitionTrigger,
  ctx?: TransitionContext,
): TransitionResult {
  // TransitionTrigger 判别联合成员是 interface 形态（无隐式索引签名），
  // MachineEvent 的 `{ type } & Record<string, unknown>` 交叉目标只认 type alias
  // 对象——运行时形态恒带 type 字段（判别键），结构兼容，经此断言进入机器
  const result = RUN_MACHINE.transition(
    state.lifecycle,
    trigger as MachineEvent<RunTransitionEvent>,
    ctx,
  );
  // errorPolicy:'throw' 机器恒返回 ok 分支（表外已在内核 throw）；run 实体不
  // 消亡、表无 to:null 行——null 次态是机器声明破坏，fail-fast 指向修表
  if (result.state === null) {
    throw new Error(
      "转移表不变量破坏：run 机器声明了 to:null 消亡行——run 实体不消亡，修 RUN_MACHINE 声明。",
    );
  }
  const nextState: RunLifecycleState = { lifecycle: result.state };
  if (result.terminalOutcome !== undefined) {
    // 仅终局行声明 terminalOutcome（cancel-requested 固定值 / run-settled 从
    // 事件载荷取）——非 terminal 行 outcome 恒缺省的二维正交不变量由此保持
    nextState.outcome = result.terminalOutcome as RunOutcome;
  }
  return {
    state: nextState,
    // 值域构造性保证：全部表行 outputs 字面量都在 TRANSITION_OUTPUT_TYPES 词表内
    outputs: result.planned.outputs as readonly TransitionOutput[],
  };
}

// ── journal fold 循环（投影侧共享单源）──────────────────────

/**
 * 单个 agent call（步骤）的 fold 投影行：骨架行 + 终局。
 *
 * [W2 D7] 自 runtime events-projection.ts 上收（原 RunAskStepFold）——run 域
 * fold 单源后，runtime 投影消费 core fold 的骨架输出，不再自建第二套 fold。
 * [D4] 随事件词 agent-* 更名（ask → agent）。
 */
export interface RunAskStepFold { // oe-exempt:20260929:framework:workflow/record 协议契约类型——ports 类型契约先行、单实现常态（dev-0.10.5 已验收代码 merge 带入）
  taskIndex: number;
  agentName: string;
  /** 剧本 phase 归属（agent-started 携带；未标注剧本缺省 undefined——不造键）。 */
  phase?: string;
  /** 首个 started ts（步骤起点）。 */
  startedAt: number;
  /** 最近一次该 call 事件 ts（进度边沿）。 */
  lastProgressAt: number;
  /** 终局（agent-settled；未终态 undefined）。call 级 outcome 实际值域 = done/failed/cancelled。 */
  settled?: { outcome: RunOutcome; durationMs?: number; errorCode?: RunErrorCode; ts: number };
  /**
   * [可视化 U1，设计 §3.3-D12] 失败尝试累计（agent-retrying 帧驱动——该 call 至今
   * 的失败尝试次数，帧载荷 attempt 单调递增即累计值；无重试 undefined）。runtime
   * 投影透出供 retrying 派生态与 trace attempt 列（shared WorkflowAgentCall.attempts）。
   */
  attempts?: number;
  /**
   * [可视化 U1，设计 §3.3-D12] 最近一次重试（agent-retrying 帧值——单值快照，只够
   * 最近一次；多回合 attempt 起止只有事件流各帧可重构，workflow-visualization 设计
   * §3.1-2）。runtime 投影透出供 retrying 派生态展示（shared WorkflowAgentCall.lastRetry）。
   */
  lastRetry?: { attempt: number; backoffMs: number; reason: string };
  /**
   * [可视化 U1，设计 §3.3-D12] token 分项（agent-settled 帧 result.usage 透传——
   * AgentUsage 分项；result 缺省/usage 缺省 undefined）。runtime 投影消费填充
   * shared WorkflowAgentCall 的 inputTokens/outputTokens/turns 三字段（不设嵌套
   * usage 字段——同一信息禁止双轨，u2 冻结裁决）。
   */
  usage?: AgentUsage;
  /**
   * [D6 绑定透传] 本 call 绑定的子代理 record id（agent-started 帧
   * memberRecordId 载荷的骨架落点——成员复用续写帧携带，首派缺省）。runtime
   * 投影透传到 shared WorkflowAgentCall.memberRecordId，workflow-step-merge
   * 供复用行反查被复用 record 填 sessionId（record.stepIndex 与续写 call.id
   * 错位——同名续写不新建 record，stepIndex 恒首派步位，stepIndex 关联对
   * 复用行永远 miss）。绑定语义与 member-reuse-pool 一致：首个携带值建绑、
   * 后到不换绑；首派帧 undefined 不造键。
   */
  memberRecordId?: string;
  /**
   * [运行时事实字段] 调用点坐标（agent-started 帧 callSite 载荷的骨架落点——最内层脚本帧，
   * 1-based 行列）。runtime 投影透传到 shared WorkflowAgentCall.callSite：实例 ↔ 静态
   * 调用点身份挂接键 + 诊断直指脚本行。首派帧缺省不造键。
   */
  callSite?: { line: number; column: number };
  /**
   * [运行时事实字段] 派发链（agent-started 帧 dispatchChain 载荷——脚本内全部帧，内 → 外；
   * helper / 链式 .ask / 内核派发的多级匹配用）。与 callSite 同生同灭；缺省不造键。
   */
  dispatchChain?: Array<{ line: number; column: number }>;
  /**
   * [运行时事实字段] agent 模板绝对路径（agent-started 帧 agentRef 载荷 = AgentCallOpts.agent，
   * agent 模板唯一事实源——不从 input 全文解析）。runtime 投影透传到 shared
   * WorkflowAgentCall.agentRef；纯 prompt 调用无此键，缺省不造键。
   */
  agentRef?: string;
}

/** 单个 phase 的状态机投影行（[D3] pending → running → settled 的 fold 半边）。 */
export interface RunPhaseFold { // oe-exempt:20260929:framework:workflow/record 协议契约类型——ports 类型契约先行、单实现常态（dev-0.10.5 已验收代码 merge 带入）
  /** phase 名。 */
  phase: string;
  /** 转移进入时刻（phase-started 帧 ts；自愈重建 = 首 agent-started ts）。 */
  startedAt: number;
  /** 收束时刻（phase-settled 帧 ts，或 [D3 对称自愈] 按 agent-settled 帧行推导的值；未收束 undefined）。 */
  settledAt?: number;
  /**
   * settledAt 供源标记（[D3 对称自愈] 推导规则的半边）："frame" = phase-settled
   * 转移帧（显式转移记录，后到 agent 事件不翻回 running——新一回合只有再次
   * phase-started 才重置）；"derived" = agent-settled 帧行推导（phase-settled 帧
   * 缺失窗口，含 resume 重放的同名 phase-started 重置后重推导——该 phase 后续
   * 出现未落定 call 行 / 重试帧时翻回 running，推导态不是吸收态）；
   * undefined = 未收束。消费方只读 settledAt 即可（format.ts phase group 的
   * running/settled 判定），本标记服务 fold 自身的翻回裁决。
   */
  settledBy?: "frame" | "derived";
}

/**
 * [D3 对称自愈] phase 终局的 agent-settled 推导（设计 D3：phase-settled 帧缺失时
 * fold 按 agent-settled 帧行推导 phase 终局——行存在即权威，无需转移帧确认）。
 *
 * 判据：该 phase 名下在场 call 行 ≥1 且全部落定 → settledAt = 各 call 落定 ts 的
 * 最大值（推导值）；出现未落定 call 行（或 treatAsRunning 显式标记——重试帧在
 * 途，call 行仍携上一次尝试的旧 settled）且现值为推导值 → 翻回 running。帧值
 * （settledBy "frame"）不参与翻回（显式转移记录以帧为准）。
 *
 * 两个窗口由此封闭：
 * - postMessage 异步丢失 phase-settled 帧（设计明示的固有竞态）：最后一个
 *   agent-settled 到达即推导收束；
 * - resume 重放（设计 D3「持久修复通道 = resume 后脚本确定性重放重新执行
 *   phase() 补落事件」）：重放落新 phase-started 重置 settledAt 后，该 phase 的
 *   call 行已在前段流全部落定（缓存回话零新帧）——phase-started 触发本推导即
 *   恢复收束投影，消灭「崩溃前已完成的 phase 在 resume 后永不收束」。
 *
 * 取舍（同名义真重入与重放在 phase-started 帧不可区分）：真重入先按已落定旧
 * call 行瞬态推导为收束，首个新 agent-started / 重试帧到达即翻回 running——
 * 活体显示的瞬态收束是该取舍的已知代价，终态随最后一个新 call 落定收敛。
 */
function derivePhaseSettlement(
  asks: Map<number, RunAskStepFold>,
  phases: Map<string, RunPhaseFold>,
  phase: string,
  treatAsRunning?: boolean,
): Map<string, RunPhaseFold> {
  const row = phases.get(phase);
  if (row === undefined || row.settledBy === "frame") return phases; // 帧值不参与推导/翻回
  let present = 0;
  let allSettled = !treatAsRunning;
  let lastSettledTs = 0;
  if (allSettled) {
    for (const ask of asks.values()) {
      if (ask.phase !== phase) continue;
      present += 1;
      if (ask.settled === undefined) {
        allSettled = false;
        break;
      }
      if (ask.settled.ts > lastSettledTs) lastSettledTs = ask.settled.ts;
    }
  }
  if (present > 0 && allSettled) {
    const nextPhases = new Map(phases);
    nextPhases.set(phase, { ...row, settledAt: lastSettledTs, settledBy: "derived" });
    return nextPhases;
  }
  if (row.settledBy === "derived" && row.settledAt !== undefined) {
    // 翻回 running：推导态不是吸收态（真重入派发新 call / 重试在途）
    const nextPhases = new Map(phases);
    nextPhases.set(phase, { phase: row.phase, startedAt: row.startedAt });
    return nextPhases;
  }
  return phases;
}

/**
 * 单个 run record 流的投影骨架（fold 产物的投影半边：run 首帧 + call 步骤行 +
 * phase 状态机 + 中断/复活 + run 终局）。
 *
 * [W2 D7] 自 runtime events-projection.ts 上收（原 RunJournalFold）：runtime
 * 投影（projectV2Workflow）读本骨架合成 WorkflowRunRecord，与状态机半边
 * （state/lastSeq）同源于一次 fold 循环。
 */
export interface RunJournalFold { // oe-exempt:20260929:framework:workflow/record 协议契约类型——ports 类型契约先行、单实现常态（dev-0.10.5 已验收代码 merge 带入）
  /**
   * run-created 帧（record 流首帧；undefined = 首帧未达）。argsSummary = 写侧恒写
   * 的调用参数行内小摘要（RunCreatedEvent.argsSummary 透传——overlay header args
   * 摘要消费位，设计 §3.3-D12；args 全文不进 fold，查看经事件流 RPC 截断形态）。
   * 旧格式行载荷缺失时 undefined（写侧契约恒写，读取面对缺失放行）。
   */
  created: { runId: string; workflowName: string; argsSummary?: string; ts: number } | undefined;
  /** call 投影（taskIndex → 步骤行）。 */
  asks: Map<number, RunAskStepFold>;
  /** phase 状态机投影（[D3]，phase 名 → 状态行；phase-started 缺失时按 agent-started 载荷自愈重建）。 */
  phases: Map<string, RunPhaseFold>;
  /** 最近一次中断（run-interrupted 帧；未中断 undefined——[D2] 暂停态投影）。 */
  interrupted?: { errorCode?: RunErrorCode; reason?: string; ts: number };
  /** 最近一次复活（run-resumed 帧；未复活 undefined——[D2] resume 锚点投影，D10 预算算式的切段边界之一）。 */
  resumed?: { reason?: string; host?: string; ts: number };
  /** run-settled 终局（未终态 undefined；terminal 吸收性保证先到帧为准；failedMembers/
   *  partialMembers 随帧透传——§3.3.8 成员交付结算明细，runtime 派生视图消费）。 */
  runSettled: {
    outcome: RunOutcome;
    errorCode?: RunErrorCode;
    reason?: string;
    ts: number;
    failedMembers?: FailedMemberReport[];
    partialMembers?: PartialMemberReport[];
  } | undefined;
}

/**
 * fold 检查点：状态机终帧 + seq 水位 + 投影骨架（RunJournalFold）。
 *
 * lastSeq = 已接受事件的最高 seq（增量续读 / tail 截断重建后全量重读的去重依据
 * ——W2 通知去重键与 fold 幂等共用的行身份载体，D6「重复行的去重归域 fold」的
 * run 域落点）。全量 fold 与增量 fold（以既有 checkpoint 传入）共用本入口；旧
 * 格式行（无 seq，W1 前）不推进水位（见 foldRunEventFrames 注释）。
 *
 * 骨架半边的消费方 = runtime journal 投影（[W2 D7] fold 单源：runtime 的
 * SessionEventProjection 以本 checkpoint 为 per-run tailer 状态，投影读
 * created/asks/phases/runSettled 合成 WorkflowRunRecord——「只要终帧状态」的
 * core 内消费面（run-state-evidence 清理资格 / 注册表投影 / pump 活体 fold）经
 * foldRunEventFrames 只取 state，骨架半边零成本闲置。
 */
export interface RunEventFoldCheckpoint extends RunJournalFold { // oe-exempt:20260929:framework:workflow/record 协议契约类型——ports 类型契约先行、单实现常态（dev-0.10.5 已验收代码 merge 带入）
  state: RunLifecycleState;
  lastSeq: number;
}

/** fold 起点（全量 fold 缺省初值；增量 fold 以既有 checkpoint 传入）。 */
export const INITIAL_RUN_EVENT_FOLD: RunEventFoldCheckpoint = {
  state: INITIAL_RUN_LIFECYCLE_STATE,
  lastSeq: 0,
  created: undefined,
  asks: new Map(),
  phases: new Map(),
  runSettled: undefined,
};

/**
 * call 骨架行与 phase 状态机的投影推进（纯函数 copy-on-write：命中行克隆改写、
 * 写时整表克隆——initial checkpoint 的 Map 不被变异，重放幂等与「以既有
 * checkpoint 为初值」的调用形态都不产生别名副作用）。非 agent/phase 事件原表透传。
 *
 * call 推进语义（runtime 自建 fold 时代的原语义，[W2 D7] 原样上收 + [D4] 改名）：
 * - agent-started：缺行建骨架行（phase 随帧落投影，无 phase 帧不造键）；有行
 *   只推进进度边沿（重派发不改 agentName/phase）；
 * - agent-retrying：仅推进进度边沿（缺行 no-op——重试帧不造行）；
 * - agent-settled：缺行建占位行（agentName '(unknown)'——agent-started 缺席的残
 *   形态：状态机不校验 taskIndex 归属，跨 call 错位的合法转移载荷仍可写入记录；兜底
 *   成行保投影不丢终局）；有行推进边沿 + 落终局（后到覆盖）。
 *
 * phase 状态机推进语义（[D3]）：
 * - phase-started：登记 phase 行（startedAt；已 settled 的同名 phase 后到 started
 *   = 新一回合同名义转移——覆盖 settledAt 回到 running 投影；[D3 对称自愈] 随后跑
 *   推导（derivePhaseSettlement）：resume 重放形态下该 phase 的 call 行已全部
 *   落定 → 立即恢复收束投影——「崩溃前已完成的 phase 在 resume 后永不收束」
 *   由此封闭，同名义真重入的瞬态收束见推导函数注释的取舍说明）；
 * - phase-settled：落 settledAt（settledBy "frame"——帧值不参与推导翻回；缺
 *   started 行 = 转移事件缺失窗口的迟到收束帧，按 agent-started 自愈面兜底成行）；
 * - agent-started 携带 phase 且 phase 行缺席（postMessage 异步丢失窗口——[D3]
 *   fold 自愈规则）：按 call 归属快照驱动 pending → running（自愈重建 phase 行，
 *   startedAt 取本帧 ts；转移事件缺失不判损坏、不进 D12 拒绝范围——该窗口是
 *   异步通道固有竞态而非写入器 bug）。phase 行已存在时不改写（startedAt 以
 *   phase-started 帧为准）。
 * - agent 事件的 [D3 对称自愈] 推导（derivePhaseSettlement，设计 D3「对称侧」：
 *   phase-settled 帧缺失时按 agent-settled 帧行推导 phase 终局——行存在即权威）：
 *   agent-settled 后该 phase 名下 call 行全部落定 → 推导收束；agent-started /
 *   agent-retrying 出现未落定（或在途重试）的 call 行 → 推导值翻回 running。
 */
/** [applyAskFoldEvent 拆分] agent-started 帧折叠（[D3] fold 自愈 + 对称自愈见各内联注释）。 */
/** [D6 绑定透传] 续写帧绑定/事实字段「首个携带值建绑，后到不覆盖」的公共展开。
 * 绑定不换绑（与 member-reuse-pool fold 同语义）：重派发是确定性重放，同 callId 的
 * 坐标必然相同，无需换绑语义。 */
/** [D6 绑定透传] 续写帧绑定/事实字段「首个携带值建绑，后到不覆盖」。
 * 绑定不换绑（与 member-reuse-pool fold 同语义）：重派发是确定性重放，同 callId 的
 * 坐标必然相同，无需换绑语义。 */
function firstCarryBindOf(
  existing: RunAskStepFold,
  event: Extract<WorkflowRunEvent, { type: "agent-started" }>,
): Pick<RunAskStepFold, "memberRecordId" | "callSite" | "dispatchChain" | "agentRef"> {
  const out: Pick<RunAskStepFold, "memberRecordId" | "callSite" | "dispatchChain" | "agentRef"> = {};
  if (existing.memberRecordId === undefined && event.memberRecordId !== undefined) out.memberRecordId = event.memberRecordId;
  if (existing.callSite === undefined && event.callSite !== undefined) out.callSite = event.callSite;
  if (existing.dispatchChain === undefined && event.dispatchChain !== undefined) out.dispatchChain = event.dispatchChain;
  if (existing.agentRef === undefined && event.agentRef !== undefined) out.agentRef = event.agentRef;
  return out;
}

/** agent-started 帧的续写分支：已有 ask 行 → 进度推进 + 绑定/事实字段首携建绑。 */
function mergeAgentStartedExisting(
  existing: RunAskStepFold,
  event: Extract<WorkflowRunEvent, { type: "agent-started" }>,
): RunAskStepFold {
  return {
    ...existing,
    lastProgressAt: Math.max(existing.lastProgressAt, event.ts),
    ...firstCarryBindOf(existing, event),
  };
}

/** agent-started 帧的建行分支：首派 → 新 ask 行（缺省字段不造键）。 */
function createAgentStartedFold(event: Extract<WorkflowRunEvent, { type: "agent-started" }>): RunAskStepFold {
  return {
    taskIndex: event.taskIndex,
    agentName: event.agentName,
    // 剧本归属随帧落投影（W1 D6 / [D3] call 归属快照）；无 phase 帧不造键
    ...(event.phase !== undefined ? { phase: event.phase } : {}),
    // [D6 绑定透传] 续写帧携带、首派缺省——缺省不造键
    ...(event.memberRecordId !== undefined ? { memberRecordId: event.memberRecordId } : {}),
    // [运行时事实字段] 调用点坐标 / agent 模板路径随帧落投影；帧缺省不造键
    ...(event.callSite !== undefined ? { callSite: event.callSite } : {}),
    ...(event.dispatchChain !== undefined ? { dispatchChain: event.dispatchChain } : {}),
    ...(event.agentRef !== undefined ? { agentRef: event.agentRef } : {}),
    startedAt: event.ts,
    lastProgressAt: event.ts,
  };
}

/** [D3] fold 自愈：phase 行缺席时建行（写时克隆，输入 phases Map 不被变异）。 */
function healMissingPhaseRow(
  phases: Map<string, RunPhaseFold>,
  phase: string | undefined,
  ts: number,
): Map<string, RunPhaseFold> {
  if (phase === undefined || phases.has(phase)) return phases;
  const next = new Map(phases);
  next.set(phase, { phase, startedAt: ts });
  return next;
}

function foldAgentStartedEvent(
  asks: Map<number, RunAskStepFold>,
  phases: Map<string, RunPhaseFold>,
  event: Extract<WorkflowRunEvent, { type: "agent-started" }>,
): { asks: Map<number, RunAskStepFold>; phases: Map<string, RunPhaseFold> } {
  const existing = asks.get(event.taskIndex);
  const nextAsks = new Map(asks);
  nextAsks.set(
    event.taskIndex,
    existing !== undefined ? mergeAgentStartedExisting(existing, event) : createAgentStartedFold(event),
  );
  let nextPhases = healMissingPhaseRow(phases, event.phase, event.ts);
  // [D3 对称自愈] 新 call 行在场（重派/重入）→ 推导值翻回 running
  if (event.phase !== undefined) {
    nextPhases = derivePhaseSettlement(nextAsks, nextPhases, event.phase);
  }
  return { asks: nextAsks, phases: nextPhases };
}

/** [applyAskFoldEvent 拆分] agent-retrying 帧折叠（重试在途 → phase 推导值翻回 running）。 */
function foldAgentRetryingEvent(
  asks: Map<number, RunAskStepFold>,
  phases: Map<string, RunPhaseFold>,
  event: Extract<WorkflowRunEvent, { type: "agent-retrying" }>,
): { asks: Map<number, RunAskStepFold>; phases: Map<string, RunPhaseFold> } {
  const existing = asks.get(event.taskIndex);
  if (existing === undefined) return { asks, phases };
  const nextAsks = new Map(asks);
  nextAsks.set(event.taskIndex, {
    ...existing,
    lastProgressAt: Math.max(existing.lastProgressAt, event.ts),
    // [可视化 U1，设计 §3.3-D12] 重试骨架：失败尝试累计（帧载荷 attempt 1 起单调
    // 递增即累计失败次数）+ 最近一次重试单值快照（多回合起止只有事件流各帧可重构）
    attempts: event.attempt,
    lastRetry: { attempt: event.attempt, backoffMs: event.backoffMs, reason: event.reason },
  });
  // [D3 对称自愈] 重试在途（call 行仍携上一次尝试的旧 settled）→ 该 phase
  // 推导值翻回 running（treatAsRunning——判据不依赖 call 行 settled 缺席）
  const nextPhases = existing.phase !== undefined
    ? derivePhaseSettlement(nextAsks, phases, existing.phase, true)
    : phases;
  return { asks: nextAsks, phases: nextPhases };
}

/** [applyAskFoldEvent 拆分] agent-settled 帧折叠（骨架行落定 + phase 终局推导）。 */
function foldAgentSettledEvent(
  asks: Map<number, RunAskStepFold>,
  phases: Map<string, RunPhaseFold>,
  event: Extract<WorkflowRunEvent, { type: "agent-settled" }>,
): { asks: Map<number, RunAskStepFold>; phases: Map<string, RunPhaseFold> } {
  const existing = asks.get(event.taskIndex);
  const settled = { outcome: event.outcome, durationMs: event.durationMs, errorCode: event.errorCode, ts: event.ts };
  // [可视化 U1，设计 §3.3-D12] token 分项（result.usage 透传——AgentUsage 分项；
  // result/usage 缺省 undefined，runtime 投影消费填充 shared 三字段）
  const usage = event.result?.usage;
  const nextAsks = new Map(asks);
  nextAsks.set(
    event.taskIndex,
    existing !== undefined
      ? {
        ...existing,
        lastProgressAt: Math.max(existing.lastProgressAt, event.ts),
        settled,
        ...(usage !== undefined ? { usage } : {}),
      }
      : {
        taskIndex: event.taskIndex,
        // agent-settled 先于 started 的残形态：骨架行缺 agentName，用占位名
        // 成行（状态位仍可投影）
        agentName: "(unknown)",
        startedAt: event.ts,
        lastProgressAt: event.ts,
        settled,
        ...(usage !== undefined ? { usage } : {}),
      },
  );
  // [D3 对称自愈] 该 phase 名下 call 行全部落定 → 推导 phase 终局（行存在
  // 即权威，无需 phase-settled 转移帧确认——postMessage 异步丢失窗口封闭）
  const phase = existing?.phase;
  const nextPhases = phase !== undefined
    ? derivePhaseSettlement(nextAsks, phases, phase)
    : phases;
  return { asks: nextAsks, phases: nextPhases };
}

/** [applyAskFoldEvent 拆分] phase-started 帧折叠（登记 phase 行 + resume 重放收束恢复）。 */
function foldPhaseStartedEvent(
  asks: Map<number, RunAskStepFold>,
  phases: Map<string, RunPhaseFold>,
  event: Extract<WorkflowRunEvent, { type: "phase-started" }>,
): { asks: Map<number, RunAskStepFold>; phases: Map<string, RunPhaseFold> } {
  let nextPhases = new Map(phases);
  nextPhases.set(event.phase, { phase: event.phase, startedAt: event.ts });
  // [D3 对称自愈] resume 重放形态：新 phase-started 重置后，该 phase 的 call
  // 行已在前段流全部落定（缓存回话零新帧）→ 立即恢复收束投影
  nextPhases = derivePhaseSettlement(asks, nextPhases, event.phase);
  return { asks, phases: nextPhases };
}

/** [applyAskFoldEvent 拆分] phase-settled 帧折叠（帧值收束，settledBy "frame" 不参与推导翻回）。 */
function foldPhaseSettledEvent(
  phases: Map<string, RunPhaseFold>,
  event: Extract<WorkflowRunEvent, { type: "phase-settled" }>,
): Map<string, RunPhaseFold> {
  const existing = phases.get(event.phase);
  const nextPhases = new Map(phases);
  nextPhases.set(
    event.phase,
    existing !== undefined
      ? { ...existing, settledAt: event.ts, settledBy: "frame" }
      // 转移事件缺失窗口的迟到收束帧：兜底成行（startedAt 不可考——取收束 ts）
      : { phase: event.phase, startedAt: event.ts, settledAt: event.ts, settledBy: "frame" },
  );
  return nextPhases;
}

function applyAskFoldEvent(
  asks: Map<number, RunAskStepFold>,
  phases: Map<string, RunPhaseFold>,
  event: WorkflowRunEvent,
): { asks: Map<number, RunAskStepFold>; phases: Map<string, RunPhaseFold> } {
  switch (event.type) {
    case "agent-started":
      return foldAgentStartedEvent(asks, phases, event);
    case "agent-retrying":
      return foldAgentRetryingEvent(asks, phases, event);
    case "agent-settled":
      return foldAgentSettledEvent(asks, phases, event);
    case "phase-started":
      return foldPhaseStartedEvent(asks, phases, event);
    case "phase-settled":
      return { asks, phases: foldPhaseSettledEvent(phases, event) };
    default:
      return { asks, phases };
  }
}

/**
 * fold 检查点入口（事件流 + 既有检查点 → 新检查点）：全量 fold 与增量 fold
 * （tail 续读 / 截断重建后全量重读，以既有 checkpoint 传入）共用本函数——
 * tail 消费方（壳 stall watchdog / runtime 投影）的增量接续面。
 *
 * 产出 = 状态半边（state/lastSeq）+ 投影骨架半边（created/asks/phases/
 * interrupted/resumed/runSettled，[W2 D7] fold 单源：runtime journal 投影消费
 * 骨架，不再自建第二套 fold）。骨架写入点在状态机转移裁决之后——坏帧行整体
 * 不写，骨架与状态同停在最近一致态。纯函数：初值 checkpoint（含 asks/phases
 * Map）不被变异（applyAskFoldEvent 写时克隆）。
 *
 * seq 守卫（幂等语义，与 record 侧 foldRecordEvents 同构）：
 * - seq ≤ 既有水位的事件行按重放跳过——tail 截断/重建后的幂等全量重读（D6
 *   原语）靠它构造性去重，重读不产生重复应用；
 * - seq 跳号（gap）宽容放行——单写者 append-only 下 gap 仅在外部编辑时出现；
 * - [W1 存量兼容读，D7] W1 前的行无 seq 字段：不跳过、不推进水位（重放去重
 *   只对携带 seq 的新格式行生效；旧文件混新 append 时「带 seq 的行」仍严格
 *   递增，去重键语义不受污染）。
 *
 * 坏帧（历史帧与当前转移表不兼容）经 onBrokenFrame 出声后保守停在最近一致态，
 * 不炸投影——与 scan 侧坏行容忍同一精神。warn 文案与 logger 归消费方注入。
 */
export function foldRunEventCheckpoint(
  events: readonly WorkflowRunEvent[],
  onBrokenFrame: (err: unknown, lastType: string) => void,
  initial?: RunEventFoldCheckpoint,
): RunEventFoldCheckpoint {
  let checkpoint = initial ?? INITIAL_RUN_EVENT_FOLD;
  for (const event of events) {
    // 存量行的 seq 运行时缺失（类型必填是写入契约；读取面对缺失放行，见
    // isWorkflowRunEventLine 注释）——typeof 收窄后统一处理两格式。
    const seq = event.seq;
    if (typeof seq === "number" && seq <= checkpoint.lastSeq) {
      continue;
    }
    // 诊断事件（worker-log）不进状态机：诊断面与状态面正交，且终态是吸收态——若让
    // 它走 transition，run 终局后迟到的诊断日志会把 fold 判成坏帧。水位仍推进，避免
    // tail 消费方每回合重读同一批诊断行。
    // 记录事件（model-override）同款跳过（subagent-model-switch §6.6①）：宿主覆盖
    // 记录与生命周期正交——转移表无行，走 transition 会误判坏帧停摆（P8 核实结论）。
    // 覆盖值的折叠消费在派生视图半边（壳侧 foldRecordStreamToRun → meta.modelOverride
    // 与 resume 的 latestModelOverride 提取），不在状态机半边。
    if (event.type === "worker-log" || event.type === "model-override") {
      checkpoint = { ...checkpoint, lastSeq: typeof seq === "number" ? seq : checkpoint.lastSeq };
      continue;
    }
    try {
      const { state } = transition(checkpoint.state, event);
      const { asks, phases } = applyAskFoldEvent(checkpoint.asks, checkpoint.phases, event);
      checkpoint = advanceSkeletonFields(
        checkpoint,
        event,
        state,
        typeof seq === "number" ? seq : checkpoint.lastSeq,
        asks,
        phases,
      );
    } catch (err) {
      onBrokenFrame(err, event.type);
      break;
    }
  }
  return checkpoint;
}

/** 骨架半边推进（[W2 D7]）：created/interrupted/resumed/runSettled 各自只在对应帧写、其余帧保持既有值（骨架与状态同停在最近一致态）；argsSummary 为写侧恒写载荷的透传（[可视化 U1，设计 §3.3-D12]；旧格式行缺失即 undefined，读取面放行）。 */
function advanceSkeletonFields(
  checkpoint: RunEventFoldCheckpoint,
  event: WorkflowRunEvent,
  state: RunEventFoldCheckpoint["state"],
  lastSeq: number,
  asks: RunEventFoldCheckpoint["asks"],
  phases: RunEventFoldCheckpoint["phases"],
): RunEventFoldCheckpoint {
  return {
    state,
    lastSeq,
    created:
      event.type === "run-created"
        ? { runId: event.runId, workflowName: event.workflowName, argsSummary: event.argsSummary, ts: event.ts }
        : checkpoint.created,
    asks,
    phases,
    interrupted:
      event.type === "run-interrupted"
        ? { errorCode: event.errorCode, reason: event.reason, ts: event.ts }
        : checkpoint.interrupted,
    resumed:
      event.type === "run-resumed"
        ? { reason: event.reason, host: event.host, ts: event.ts }
        : checkpoint.resumed,
    runSettled:
      event.type === "run-settled"
        ? {
          outcome: event.outcome,
          errorCode: event.errorCode,
          reason: event.reason,
          ts: event.ts,
          ...(event.failedMembers !== undefined ? { failedMembers: event.failedMembers } : {}),
          ...(event.partialMembers !== undefined ? { partialMembers: event.partialMembers } : {}),
        }
        : checkpoint.runSettled,
  };
}

/**
 * journal fold 循环（事件流 → 终帧状态，投影侧共享单源）：逐事件 transition
 * （不传 ctx——fold 契约），坏帧保守停在最近一致态。内部委托
 * foldRunEventCheckpoint（seq 守卫单点），只投影 state——「只要终帧状态」的
 * 消费面（run-state-evidence 清理资格 / 注册表投影 / pump 活体 fold）。
 *
 * 增量接续（需要水位的 tail 消费方）走 foldRunEventCheckpoint。
 */
export function foldRunEventFrames(
  events: readonly WorkflowRunEvent[],
  onBrokenFrame: (err: unknown, lastType: string) => void,
): RunLifecycleState {
  return foldRunEventCheckpoint(events, onBrokenFrame).state;
}

/**
 * worker-log 帧 → errorLogs 重建（[§2.1 errorLogs 持久化] ADR-0093）。
 *
 * 语义与活体写入单点同构（worker-message-pump 的 appendErrorLogs）：按事件序追加 +
 * 尾部上限裁剪（`MAX_ERROR_LOGS`）。重启后折叠 record 流即可恢复诊断日志——此前
 * errorLogs 无任何持久面，重启即空。
 */
export function errorLogsFromEvents(events: readonly WorkflowRunEvent[]): WorkerLogEntry[] {
  const logs: WorkerLogEntry[] = [];
  for (const event of events) {
    if (event.type === "worker-log") logs.push(event.entry);
  }
  return logs.length > MAX_ERROR_LOGS ? logs.slice(-MAX_ERROR_LOGS) : logs;
}

// [D1 反向依赖收编决策三] 折叠原语 latestModelOverride 本体在
// execution/persistence/run-event-journal.ts（与 scanRunEvents 同文件的同域读侧
// 折叠原语）；本处保留 re-export——orchestration 消费面（resume-run）、barrel 与
// 外部包深导入零改动，全仓仍只有一份实现。
export { latestModelOverride } from "../execution/persistence/run-event-journal.ts";

// ── journal 实装（createRunEventJournal——本模块唯一 IO 边）────

// ── [D1 Class B2] journal 落盘实现已迁 execution/persistence/run-event-journal.ts ──
// 本模块保留 re-export（orchestration 消费面与 barrel 不变）；实现反向 import 本模块
// 的类型（类型边擦除，不构成值依赖环）。
export {
  createRunEventJournal,
  parseLegacyArgsSummary,
  parseRecordStreamLine,
} from "../execution/persistence/run-event-journal.ts";
export type {
  LegacyArgsSummaryIssue,
  LegacyArgsSummaryResult,
  RunEventLineIssue,
  RunEventLineIssueKind,
  RunEventLineResult,
} from "../execution/persistence/run-event-journal.ts";
