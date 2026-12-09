// src/execution/assembly/conversation-continuation.ts
//
// [H1 U2] ConversationContinuation——chat 域统一进 run 域的唯一新增组件（设计
// docs/architecture/subagent-chat-run-unification.md §3.4，伪码即实现契约）。
//
// 一个 record 一个实例（modeless：全 record）：对话容器 = record，续聊轮 = 「新 run + resume 锚点」
//（pi --session 续写原 session 文件）。本类承载三面：
//   - onMessage：D4 状态迁移表的 message 行（终态分流 / 在途轮打断入队 / 轮间直派）；
//   - dispatchRound：每轮派发（stale-child 兜底 → 载荷组装检查 → 泛化派发主干）；
//   - onRunSettled：run 应答回调（resolve 时点 = agent_settled，D7）——终态检查整体
//     early-return → settle 段交棒 → 成功/失败轮末分流（D7）→ drain 队列。
//
// 红线（单写者不变量，两级声明）的实现归属：
//   - cancel/正常路径 = 构造性保证：本类单飞——abort 收敛（进程退出 = run 应答收敛）
//     是 drain 派发下一轮的前置事件，编排上不存在并发派发（dispatchRoundGuarded
//     同步段占位 activeRunId，异步窗内重入被拒）。
//   - 崩溃路径 = 引擎退出链收割（engine-client teardownProcess，红线①）+ 派发前
//     stale-child 兜底（host.killStaleChild，红线②）+ 宿主重启单窗口（经验性，登记）。
//
// 编排能力经 ContinuationHost 注入（service 闭包）——本模块可独立编译与单测；
// 通知门（notifyGateAllowsDelivery）双闸消费：成功分支 route 前 + 失败分支独立
// 载荷发出前（B#19 投递门照迁移），与 onRunSettled 的 status 终态侧正交双闸。

import type {
  AgentOutcome,
  ResumeAnchor,
} from "@zhushanwen/subagent-engine-sdk";

import { toErrorMessage } from "../../core/error-message.ts";
import { getLogger } from "../../core/logger.ts";

import { bestEffort } from "./best-effort.ts";
import { tryEnterRunning } from "../persistence/execution-record.ts";
// 轮终 outcome 入参（权威定义在 finalize-record.ts，本文件 re-export 供 host 契约引用；
// finalize-record 不反向依赖本模块，无循环）。
import { type RoundSettlementOutcome } from "../persistence/finalize-record.ts";
export type { RoundSettlementOutcome };
import { engineConversationMessageUnsupportedError } from "../engine/common/capability-gate.ts";
import { resolveEngineRouteId } from "../engine/common/session-view-service.ts";
import { type BgNotifyRecord, notifyGateAllowsDelivery } from "../notify/notifier.ts";
// [U4 / §3.2.3] 准入判据单点消费：锚可解析性判据（判据一）定义在 cold-lookup.ts。
// [U6 / §3.2.6] transcriptAnchorOf = 锚派生单点（zcode 经 engineHandle.sessionRef），
// resumeAnchor 构造与锚缺失/失效分流共用。
import { isAnchorResolvable, transcriptAnchorOf } from "./cold-lookup.ts";
// [U5 / §3.2.5] worktree 续聊重建 outcome（三失败形态判别联合）。
import type { WorktreeRebuildOutcome } from "../worktree/worktree-manager.ts";
import type { ExecutionRecord } from "../domain/record-model.ts";
// settle 站点事实载荷单点（收尾边沿六字段条件收集——onRunSettled 分流与两 settle
// 分支共用；usage 经 roundUsageSnapshot 适配轮收条词形）。
import { settlementFactsOf, type SettlementFacts } from "../domain/record-model.ts";

const logger = getLogger("subagents");

/**
 * [§1.4 (c)] 轮终链 fire-and-forget 的统一断头保护：链上任何异常（stale pi 抛错、
 * 簿记/通知失败等，成因不限）降级为 error 留痕，不得升格为未处理 promise 拒绝——
 * pi rpc 模式没有安装未处理拒绝处理器（1.0.0 复核：dist 下仅 codemode-worker 子进程
 * 注册，rpc/interactive 主进程均无），Node 默认 exit 1，
 * 后果 = 当轮 record 丢失、manifest 派生视图未执行（登记 §1.4 死亡通道）。
 */
function voidRoundFinalChain(promise: Promise<void>, what: string): void {
  promise.catch((err: unknown) => {
    bestEffort(err, `${what} (round-final chain)`, "error");
  });
}

/** [U4 / §3.2.3] reopen 降级首轮的历史摘要 prompt（模板单点，单测锁定 §3.2.3 摘要
 *  来源契约：binding 快照域 task/agent/round/totalTokens/turns + 上一轮 result）。
 *  用户消息附在摘要之后（指令首见即达的弱模型友好形态，与 wrapForkFromPrompt 同思路
 *  ——此处摘要在前：续聊指令的语义依赖「你正在接续旧工作」的框架先行）。
 *  fail-soft：result/用量缺省时该行显式标注 not retained（不虚构数据）。 */
export function buildReopenSummaryPrompt(input: {
  readonly id: string;
  readonly task: string;
  readonly agent: string;
  readonly round: number;
  readonly totalTokens?: number;
  readonly turns?: number;
  readonly lastResult?: string;
}): string {
  const usage =
    input.totalTokens !== undefined || input.turns !== undefined
      ? `- Usage so far: ${input.totalTokens ?? "unknown"} tokens / ${input.turns ?? "unknown"} turns\n`
      : "";
  return (
    `[Session reopened] The previous transcript of subagent "${input.id}" is no longer available ` +
    "(retention expired or file collected). This is a fresh transcript on the SAME subagent id — " +
    "the user is continuing the same conversation. Prior context summary:\n" +
    `- Task: ${input.task}\n` +
    `- Agent: ${input.agent}\n` +
    `- Completed rounds: ${input.round}\n` +
    usage +
    `- Last delivered result: ${input.lastResult !== undefined && input.lastResult !== "" ? input.lastResult : "(not retained)"}\n` +
    "Resume the work from this summary; if details are missing, state what is lost and proceed with best judgment.\n\n"
  );
}

/**
 * resume 锚点构造（引擎分派单点，[U6 / §3.2.6 要点 3]；[U4 pi-workflow-run-resource-model]
 * 上提为模块函数——chat Continuation 续轮与 workflow 成员续写轮共用，防两处漂移）：
 *   - zcode：sessionRef = {sessionId, dbPath}（transcriptAnchorOf 派生单源）——
 *     引擎侧消费 = session/resume 读历史 + session/create 新 session 注入（P-1
 *     选型，原地 resume 续写被 -32031 卡死不可用），新 sessionRef 经
 *     onHandleReady 回传；
 *   - pi（缺省）：recordId + sessionFile 续写原文件。
 * [池抽象降级 2026-09-13] 原 poolKey 字段已随 ResumeAnchor 协议范围退役删除——
 * 两引擎恒 'shared'，锚点补全 handle 无需池定位。
 */
export function resumeAnchorOf(record: ExecutionRecord): ResumeAnchor {
  const anchor = transcriptAnchorOf(record);
  if (anchor !== undefined && anchor.engine === "zcode") {
    return {
      sessionRef: { sessionId: anchor.sessionId, dbPath: anchor.dbPath },
    };
  }
  return {
    sessionRef: {
      recordId: record.id,
      ...(record.sessionFile !== undefined ? { sessionFile: record.sessionFile } : {}),
    },
  };
}

/**
 * 泛化派发主干的轮次回调面（service.kickOffChatRound 泛化参数，D6）。
 * run resolve（= agent_settled）/ run reject（prepare 期失败）/ acquire 被打断
 * （无 run 产生）三分，全部回流 Continuation 单点收尾。
 */
export interface ContinuationRoundHandlers {
  /** run 应答（resolve = agent_settled，D7 定案）。 */
  onSettled(outcome: AgentOutcome): void;
  /** run reject（prepare 期失败——进程创建前；转失败轮末分流）。 */
  onRejected(err: unknown): void;
  /** acquire 排队窗被打断/取消（无 run 产生）：不终态化、不通知，直接 drain。 */
  onAbandoned(): void;
}

/** dispatchRound ④ 经泛化派发主干发起 run 的入参（每轮语义载荷）。 */
export interface ContinuationDispatchInput {
  /** 本轮聚合消息正文（多条排队消息聚合为一轮输入，§3.1 打断路径）。 */
  task: string;
  /** resume 锚点（续聊轮恒带；首轮 undefined）。 */
  resume?: ResumeAnchor;
  /** 轮级 abort 通道（record controller 级联 + 打断通道，见 dispatchRound）。 */
  signal: AbortSignal;
  handlers: ContinuationRoundHandlers;
  /**
   * [modeless 波1] 首轮全量派发声明（executeViaEngine 的 opts）：保 schema/
   * maxTurns/skillPath 等首轮声明不因走 Continuation 编排而丢失。仅首轮派发携带
   * （startFirstRound 注入，dispatchRoundAsync 消费）；续轮按 record 最小重建。
   * identity 无需透传——kickOffChatRound 的 ctxModel 从 record.model（resolved
   * 留痕词形）重建等价（splitEngineModelRef/joinEngineModelRef 往返自洽）。
   */
  firstRoundSpec?: { opts: import("./types.ts").ExecuteOptions };
}

/**
 * Continuation 对宿主编排能力的窄依赖（service 闭包注入；单测全 mock）。
 */
export interface ContinuationHost {
  /** 泛化派发主干（D6：kickOffChatRound 共享部分——pool acquire / stream / chat 键
   *  组装），应答经 handlers 回流。 */
  dispatchChatRound(record: ExecutionRecord, input: ContinuationDispatchInput): void;
  /** 轮终簿记（doFinalizeRoundToIdle wrapper，D7 outcome 入参）。 */
  finalizeRoundOutcome(record: ExecutionRecord, outcome: RoundSettlementOutcomeAlias): Promise<void>;
  /** 成功完成通知（toNotifyRecord 检查映射 + notify——正文权威 = record.result）。
   *  [collect 退役] 原 collectCoordinator.route（async 直通/sync 批缓冲双路）收敛为
   *  单一 async 直通路径。 */
  notifyComplete(record: ExecutionRecord): void;
  /** 失败通知直投（独立构造载荷——不经 toNotifyRecord 检查映射，正文不读 record.result）。 */
  notifyRecord(record: BgNotifyRecord): void;
  /** 红线②派发前兜底：镜像在途子进程活着 → kill 等退出（引擎存活期状态错配）。 */
  killStaleChild(recordId: string): Promise<void>;
  /** [modeless 波1] message 资格的引擎能力轴判据（conversation 位；unsupported /
   *  未注册 = false）——与 record 形态无关（万物可续，无升级概念）。 */
  engineSupportsConversation(record: ExecutionRecord): boolean;
  /** D4 revive 格的宿主侧：revive 后的 record register + 迁移上报（entry 落盘）。 */
  reviveClosedRecord(record: ExecutionRecord): void;
  /** [U4 / §3.2.3] reopen 降级原语接线（store.markReopened）：锚失效降级路径的同 id
   *  带历史重开——round 归零 + epoch+1 + stopReason=reopened + 新锚 binding 落盘。
   *  [W1/R1 方案 A] 宿主闭包经 transcriptAnchorOf 单点分派两引擎锚（pi = sessionFile /
   *  zcode = engineHandle.sessionRef）——两引擎对 true/false 语义同构。
   *  false = CAS 拒绝（record 非 idle——竞态收尾）或 binding 持久化失败，调用方按
   *  降级失败响亮上抛（D1a：原 zcode 静默降级分支已随闭包接线删除）。 */
  reopenRecord(record: ExecutionRecord): boolean;
  /** 轮始簿记（store.markRoundStarted：status=running + result/stopReason 清除 +
   *  迁移上报 entry 落盘——[U2b 修复轮/D2] 收敛原 dispatchRoundAsync 三行现场写；
   *  [U6/D4] stopReason 清点随轮始清点族扩字段）。 */
  markRoundStarted(record: ExecutionRecord): void;
  /**
   * [U5 / §3.2.5 顺序约束] closeAfterRound 挂起标志的归档消费点（chat 域）：收尾轮
   * 通知送达（route/notify 已过 gate 并写账）之后调用——归档即 gate ①静默，提前
   * 调用会吞掉收尾轮通知。
   */
  archiveAfterClosingRound(record: ExecutionRecord): Promise<void>;
  /**
   * [U5 / §3.2.5 worktree 续聊重建] 绑定丢失的自动重建（worktree-manager reconstruct）：
   * 三失败形态在 outcome 判别联合内表达（形态③ IO 错 = throw 响亮）。
   */
  rebuildWorktree(record: ExecutionRecord): Promise<WorktreeRebuildOutcome>;
  /**
   * [U5 / §3.2.5 形态②] apply 冲突的用户可见提示通道（appendEntry 落主 session，
   * 含 patch 备份路径）。
   */
  notifyWorktreeConflict(recordId: string, patchFile: string): void;
}

/** host 契约内的 outcome 形态（RoundSettlementOutcome，见顶部 import）。 */
type RoundSettlementOutcomeAlias = RoundSettlementOutcome;

/**
 * ConversationContinuation（每 record 一个实例；§3.4 全规格）。
 */
export class ConversationContinuation {
  /** 在途轮标识（单飞检查；undefined = 无在途轮。派发异步窗内为占位值）。
   *  形态 `${record.id}#r${roundSeq}`——轮身份分量是**派发序号**而非 roundNo：
   *  round 只随轮终簿记 +1（markRoundIdle 写点③），「被取消轮迟到应答丢弃（无
   *  簿记）→ 续聊新轮」的 roundNo 会与被取消轮相同（撞号致轮身份校验失效），
   *  序号单调递增无此面。 */
  private activeRunId: string | undefined;
  /** 派发序号（轮身份单调分量；每次 dispatchRoundAsync 正式定稿时递增）。 */
  private roundSeq = 0;
  /** 在途轮打断通道（D2：abort 轮 signal，非 record 级 cancel——cancelBackground 会
   *  终态化销毁 record，不可用于打断）。 */
  private activeController: AbortController | undefined;
  /**
   * 在途轮打断窗内到达的实时消息（abort 收敛后 drain 聚合为一轮输入）。
   *
   * [v13.1 D3 边界声明 —— 两个通道的分工，不得混为一谈]
   * - **实时通道**（本字段）：`subagent_message` 打到正在跑的会话 = 打断语义（U5 D2：
   *   abort 在途轮 signal，record 不终态化），消息在本进程内暂存到该轮 settle 后聚合重派。
   *   它**不承担送达保证**（进程崩溃即丢失）——这一侧行为维持 pi 现状，本轮不改。
   * - **补投通道**：送达保证归投递承诺集（`delivery-records/` 的 queued 记录 + 重放以
   *   会话记录裁决）。补投从不走本字段：重放经宿主派发链（deliverCustomOne/deliverOne）
   *   直接出站，入队不 abort。
   *
   * 设计 D3 的「删除 ContinuationQueue（排队 = 投递承诺 queued 集合）」要求把实时通道也
   * 接到承诺集上，而该承诺集在**父 agent 进程内的投递内核**里尚不存在（session-delivery
   * 只有 runtime 侧实例）；同时 pi 引擎对 subagent 通道的 steer 能力声明为 unsupported
   * （capability-gate.ts）——删本字段而无承诺集承接 = 断连/缩短窗口内用户消息静默丢失
   * （违反 G1）。故删除动作随波 3 D1（close 忙拒 → 不再需要排队语义）与投递承诺集接线
   * 同批执行；本字段在此之前只作为「abort 与 settle 之间的载体」存在。
   */
  private readonly queue: string[] = [];
  /** [U4 / §3.2.3] reopen 降级摘要（reviveOrThrow 翻边前检测锚失效时构造，派发检查
   *  消费后即清——单飞检查下无并发消费）。非空 = 本轮按 reopen 降级派发。 */
  private pendingReopenSummary: string | undefined;

  constructor(
    private readonly record: ExecutionRecord,
    private readonly host: ContinuationHost,
  ) {}

  /** 当前绑定的 record（service 侧缓存刷新判定用——跨重启冷查重建新对象）。 */
  get boundRecord(): ExecutionRecord {
    return this.record;
  }

  get hasActiveRound(): boolean {
    return this.activeRunId !== undefined;
  }

  /** 待发队列长度（诊断/测试）。 */
  get pendingCount(): number {
    return this.queue.length;
  }

  // ── 首轮派发（start，§3.5 终态数据流入口）──────────

  /**
   * 首轮派发：不经 D4 分流与锚点检查（新 record 无 sessionFile——run 应答回填），
   * 无 resume（新 session）。检查 throw 直达调用方（executeViaEngine 同步段）。
   * [modeless 波1] firstRoundSpec（executeViaEngine 的 opts 全量声明）随派发链
   * 透传至 host.dispatchChatRound——保 schema/maxTurns 等首轮声明。
   */
  startFirstRound(opts: import("./types.ts").ExecuteOptions): void {
    this.dispatchRoundGuarded([opts.task], true, { opts });
  }

  // ── D4 状态迁移表：message 行 ────────────────────────────────────

  /**
   * message 入口（chatActions.deliverChatMessage 改写后的编排落点）。
   *
   * [U4 / §3.2.2 事件表] 两态分流：
   *   - idle → reviveOrThrow（万物可续：升级 gate + tryEnterRunning 翻边；锚失效
   *     在派发检查走 reopen 降级；archived → 隐含寻回）；
   *   - running（有在途轮）→ D2 打断：abort 在途轮 signal（record 不终态化）+
   *     入队，abort 收敛后 drain；
   *   - running（轮间 idle）→ 直接派发新轮。
   *
   * @throws Error 升级 gate 拒绝 / reopen CAS 竞态（同步拒绝，文案即指引）。
   */
  onMessage(text: string): void {
    const record = this.record;
    // [u-arch merge] reactivateRecord 挂点随 dev 线意图机制清除移除——寻回语义由
    // reviveOrThrow 构造性承接（万物可续：close 收尾写入 journal 记录 record 的续聊照常可达）。
    if (record.status !== "running") {
      this.reviveOrThrow();
    }
    if (this.activeRunId !== undefined) {
      // D2 打断语义：消息即时生效，永不「忙」拒绝。占位窗（activeController 未建）
      // 到达的消息仅入队——派发完成后轮终 drain 承接。
      // [U5] 在途轮存在 = 用户继续对话——close 优雅收尾挂起作废（closeAfterRound
      // 是「这轮结束后收起」的意愿，新 message 表达了相反意愿）。
      record.closeAfterRound = undefined;
      this.activeController?.abort();
      this.queue.push(text);
      return;
    }
    this.dispatchRoundGuarded([text], false);
  }

  // ── [U5] 立即打断面（cancel / 编排性关闭的 Continuation 侧触发）────────────

  /**
   * abort 在途轮 + 清空队列 + **废弃轮身份**（[U5] 消费方变化：原 close 行专用——
   * close 改优雅收尾后现消费方 = cancelBackground / disposeAllRecords 的立即打断
   * 路径）。record 的 settle/归档由调用方编排（store 意图原语），本方法只做轮级打断。
   *
   * [S1 P1 修复] 轮身份废弃是 cancel 语义的必要组成：取消轮的 run 应答要等引擎
   * 停轮收敛（pi SIGTERM → trap-flush → 退出实测可达 15s）才返回——本方法返回时
   * 旧轮 run 仍在途，activeRunId 若保留，(a) 用户 message revive 会误走 D2 打断
   * 分支入队、被死轮拖住整段收敛窗；(b) 旧轮迟到应答回调时轮身份校验仍匹配放行
   * （见 dispatchRoundAsync handlers），失败簿记串进 revive 后的新对话（round 多跳
   * +1、双通知、stopReason=failed 覆盖新轮正文）。废弃后旧轮的一切后续回调按迟到
   * 丢弃，message 直接派发新轮。D2 打断（onMessage 的在途轮打断）不入此列——那是
   * 轮仍活跃的续聊打断，activeRunId 保留至该轮自然收敛。
   */
  abortAndClearQueue(): void {
    this.activeController?.abort();
    this.queue.length = 0;
    this.clearActiveRound();
  }

  /**
   * 仅清空队列（不打断在途轮）——[U5] close 优雅收尾的排队消息处置：close 意愿
   * 优先于排队消息（「这件事告一段落」——close 前打断入队的消息随收起作废，在途轮
   * 照常跑完）。与 {@link abortAndClearQueue} 的差异 = 不 abort activeController。
   */
  clearQueue(): void {
    this.queue.length = 0;
  }

  // ── run 应答回调（resolve = agent_settled，D7）────────────────────

  /**
   * 轮末分流唯一入口（设计 §3.4 onRunSettled）。
   *
   * 【终态检查 = 整体 early-return，先于一切分支】record 已终态化（close/cancel
   * 抢先）→ 直接返回：不 roundIdle（否则 close 终态化被 doFinalizeRoundToIdle 的
   * 「覆盖 closed 回滚为 running」机制回滚）、不通知、不 drain——S7 精确语义。
   * notifyGate 门与此正交并存（门判 closedReason 编排侧、检查判 status 终态侧，
   * 两闸判据不同源不互替）。
   *
   * 【迟到检查（S1 P1 修复）】status 检查对「cancel settle → message revive 翻回
   * running」形态失守（status 又是 running 了）；轮身份校验在回调入口层（见
   * dispatchRoundAsync isStaleRoundArrival）先行拦截迟到应答——本方法到达的应答
   * 已保证属于当前在途轮。
   */
  onRunSettled(outcome: AgentOutcome): void {
    this.clearActiveRound();
    if (this.record.status !== "running") {
      this.queue.length = 0;
      return;
    }
    if (outcome.error !== undefined) {
      // [subagent-observability §3.3.3] 收尾边沿事实随分流下传（settlementFactsOf 六字段
      // → 轮收条 rec.lastRound）——判定分类、「正常收尾」派生判据、接管三态、usage 快照
      // 与观察性事实不因 chat 域载体丢失。
      voidRoundFinalChain(
        this.settleRoundFailed(outcome.error, settlementFactsOf(outcome)),
        "settleRoundFailed (onRunSettled)",
      );
      return;
    }
    voidRoundFinalChain(this.settleRoundSuccess(outcome), "settleRoundSuccess (onRunSettled)");
  }

  /** run reject（prepare 期失败——进程创建前）：合成失败轮末分流。 */
  onRoundRejected(err: unknown): void {
    this.clearActiveRound();
    if (this.record.status !== "running") return;
    voidRoundFinalChain(this.settleRoundFailed(toErrorMessage(err)), "settleRoundFailed (onRoundRejected)");
  }

  /** acquire 被打断/排队窗取消（无 run 产生）：不终态化、不通知，直接 drain。 */
  onRoundAbandoned(): void {
    this.clearActiveRound();
    if (this.record.status !== "running") return;
    this.drain();
  }

  // ── 派发（§3.4 dispatchRound）────────────────────────────────────

  /**
   * 同步检查段 + 占位（构造性单飞）：检查 throw 直达调用方（tool 错误范围——
   * async 函数内的 throw 会变 rejected promise，`void` 调用丢传导，故检查必须
   * 在同步段完成）；activeRunId 同步占位，dispatchRoundAsync 的 await 窗内
   * 重入被拒（单写者构造性保证的实现侧）。
   *
   * [U4 / §3.2.3 锚判据] 续轮锚检查从「无锚即拒」切换为锚可解析性分流：
   *   - pendingReopenSummary 非空（reviveOrThrow 翻边前已 markReopened 的 idle-message
   *     降级）：按 reopen 降级轮派发（resume:undefined + 摘要前缀），消费后即清；
   *   - 锚字段缺失（从未开跑，entry-born）：无历史可摘要——直接按全新 session 派发
   *     （resume:undefined），无世代推进（round/epoch 均为初始值）；
   *   - pi 锚字段在但不可解析（续轮 drain 窗口内 transcript 被删，极窄现实面）：同按
   *     全新 session 派发 + 摘要注入——**不**推进世代（markReopened CAS 仅收 idle，
   *     U2 原语契约领地外不可放宽；round 连续保持通知去重键单调，磁盘一致性由 run
   *     应答回填 writeBindingForRecord 保证）——世代推进仅 idle-message 触发的完整
   *     reopen 承担（偏差登记：续轮降级无 epoch/round 重置）；
   *   - zcode 锚不进预检查分流（库派生视图滞后系统性误判——U3 退役，理由见
   *     reviveOrThrow 注）：带锚正常派发，锚活性由引擎真实 resume 结果承担；
   *   - 锚可解析：原样 resume 续写（透明续聊）。
   *  [U5 / §3.2.5] worktree 绑定丢失检查改为自动重建（异步——移入 dispatchRoundAsync，
   *  三失败形态处置见其方法头；原同步 throw 拒绝语义退役）。
   */
  private dispatchRoundGuarded(
    msgs: string[],
    firstRound: boolean,
    firstRoundSpec?: { opts: import("./types.ts").ExecuteOptions },
  ): void {
    const record = this.record;
    if (record.status !== "running") return;
    if (this.activeRunId !== undefined) return; // 双保险（正常路径 onMessage 已分流）
    let freshSession = false;
    let summaryPrefix = this.pendingReopenSummary;
    this.pendingReopenSummary = undefined;
    if (summaryPrefix !== undefined) freshSession = true; // reopen 降级轮 = fresh session
    if (!firstRound) {
      // [U6] 锚判据引擎中立化：transcriptAnchorOf 单点（pi = sessionFile / zcode =
      // engineHandle.sessionRef {sessionId,dbPath}）——zcode record 的 sessionFile
      // 恒 undefined，旧「sessionFile 缺失 = 从未开跑」判据会把有锚 zcode record
      // 误派 fresh session（丢 resume 通道）。
      const anchor = transcriptAnchorOf(record);
      if (summaryPrefix === undefined && anchor === undefined) {
        // [U4] 锚字段缺失（从未开跑）：全新 session 直派；无历史轮可摘要（binding
        // 只在首轮 run 后存在），不注入 reopen 摘要。
        freshSession = true;
      } else if (summaryPrefix === undefined && anchor?.engine === "pi" && !isAnchorResolvable(record)) {
        // [U4] 续轮窗口内 pi transcript 文件被回收：全新 session 直派 + 摘要注入。
        // 完整 reopen 降级（markReopened 世代推进）只在 idle-message 路径
        //（reviveOrThrow）发生；本分支不推进世代（markReopened CAS 仅收 idle，
        // U2 原语契约领地外不可放宽；round 连续保持通知去重键单调，磁盘一致性由
        // run 应答回填 writeBindingForRecord 保证）——偏差登记见实现单元报告。
        //
        // [U3] zcode 锚不进本降级：库派生预检查对 zcode 系统性误判（app-server 入库
        // 滞后于 create 应答，分钟级窗 + 部分行永不入库——详见 reviveOrThrow 注），
        // 误触发会丢 resume 通道。zcode 锚活性由引擎真实 resume 结果承担（失败时
        // 引擎注入锚失效声明段），此处带锚正常派发。
        freshSession = true;
        summaryPrefix = this.reopenSummaryFor(record);
      }
    }
    if (!record.controller) {
      // background record 创建时一定有 controller；防御性检查（MF-4 行动语言）。
      throw new Error(
        `subagent ${record.id} is not ready for a new message (internal state error). ` +
        `Recovery: use action:'close' to clean up, then action:'start' a new subagent.`,
      );
    }
    // 占位（正式 roundId 在派发段定稿）：单飞窗从本同步段开始。
    this.activeRunId = `${record.id}#dispatching`;
    // [§1.4 (c) 同族] 派发链同样断头保护：主干同步段 try/catch 之外的 await 段
    //（worktree 重建 / markRoundStarted 前）抛错时不得升格为未处理拒绝。
    voidRoundFinalChain(
      this.dispatchRoundAsync(msgs, firstRound, freshSession, summaryPrefix, firstRoundSpec),
      "dispatchRoundAsync",
    );
  }

  private async dispatchRoundAsync(
    msgs: string[],
    firstRound: boolean,
    freshSession: boolean,
    summaryPrefix: string | undefined,
    firstRoundSpec?: { opts: import("./types.ts").ExecuteOptions },
  ): Promise<void> {
    const record = this.record;
    // ① stale-child 兜底（红线第二级②）：镜像在途子进程活着 → kill 等退出。
    //    引擎已死场景的孤儿由引擎退出链收割兜底（红线第二级①，engine-client）。
    try {
      await this.host.killStaleChild(record.id);
    } catch (err) {
      // 兜底失败不阻断派发（与 terminateChatSession 的 best-effort 同语义）；失败
      // 信号已在 host 侧留痕。残余双写窗由 S4 实测与红线③登记承接。
      void err;
    }
    if (record.status !== "running") {
      // 兜底窗内 close/cancel 抢先收尾 → 本轮作废（终态检查同构语义）。
      this.clearActiveRound();
      this.queue.length = 0;
      return;
    }
    // ①' [U5 / §3.2.5 worktree 续聊重建] 绑定丢失（跨重启 / 归档后 worktreeHandle
    //    恒 undefined）→ 自动重建（四失败形态处置与「原同步 throw 拒绝语义退役」的
    //    裁决依据见 rebuildWorktreeBinding 方法头；[metrics-gate cyclo 偿还 / 行为保持]
    //    判据与三失败形态处置逐字节等价提取）。返回 rejected = 形态③转失败轮末分流
    //    后本轮作废；返回 dispatch = 携带降级后的 freshSession/summaryPrefix 与形态②
    //    的用户可见提示前缀。
    const rebuild = await this.rebuildWorktreeBinding(firstRound, freshSession, summaryPrefix);
    if (rebuild.kind === "rejected") return;
    freshSession = rebuild.freshSession;
    summaryPrefix = rebuild.summaryPrefix;
    const worktreeNotice = rebuild.worktreeNotice;

    // [轮次轴在途门 / §4 补强] :472 的重建 await 是终态门（:460）之后唯一的挂起点：
    // 窗口内 cancel/close 抢先收尾时 record 已离 running，而轮始原语的判据不能是
    // status（首轮出生即 running、reopen 后仍是 idle 也要允许轮始——store 侧无法
    // 单靠 status 判「已有在途轮」），继续走 markRoundStarted 会把已收尾的 record
    // 静默翻回 running：内存态与磁盘已落的 stopReason / `.state` 收条分叉。
    // 此处同步复查（本行到 markRoundStarted 之间无 await，同 tick 内不可被抢占，
    // 由结构本身保证）；处置与 :460 的终态门逐字同形。
    if (record.status !== "running") {
      this.clearActiveRound();
      this.queue.length = 0;
      return;
    }

    // ② 载荷组装：轮级 signal（record controller 级联 + 打断通道）。
    //    model 身份重建 / resume 锚点 / chat 键组装 / sessionRootId 注入 / pool
    //    acquire / priority 在泛化派发主干（host.dispatchChatRound——归自
    //    resumeColdRound/kickOffChatRound 现有实现，D6）。
    const controller = new AbortController();
    const onRecordAbort = (): void => controller.abort();
    const recordSignal = record.controller!.signal;
    if (recordSignal.aborted) controller.abort();
    else recordSignal.addEventListener("abort", onRecordAbort, { once: true });

    this.roundSeq += 1;
    const roundRunId = `${record.id}#r${this.roundSeq}`;
    this.activeRunId = roundRunId;
    this.activeController = controller;
    // 轮始簿记收敛（[U2b 修复轮/D2] store.markRoundStarted：status=running 重申 +
    // 清上一轮 result——§5.4 isStreaming 公式要求 result undefined 才
    // 显示 streaming，不清则续轮流仍显示 waiting、spinner 无法恢复；迁移上报 entry
    // 落盘让 GUI 派生缓存失效、从 waiting 切回 spinner。U1 原语簿记为原三行现场写
    // 的超集，多出 notifyChange 刷新）。record 不在 store 内存的形态 = false 旁路
    // debug 留痕（生产链路 Continuation 绑定的 record 恒在册）。
    this.host.markRoundStarted(record);
    const concludeRound = (): void => {
      recordSignal.removeEventListener("abort", onRecordAbort);
    };
    // [S1 P1 修复②] 轮身份检查：run 应答回调（onSettled/onRejected/onAbandoned）
    // 到达时若 activeRunId 已不是本轮（cancel 废弃轮身份 / revive 后新轮已占位），
    // 即为迟到应答——整体丢弃（不簿记、不通知、不 drain、不误清新轮在途标记，
    // concludeRound 的 listener 清理仍先行——旧轮资源不留挂）。典型时序：cancel 的
    // 旧轮 run 要等 pi 停轮收敛（实测可达 15s）才返回，此间用户 message 已 revive
    // 并派发新轮，旧轮应答迟到到达时 status 检查已失守（revive 翻回 running）——
    // 本检查是唯一拦断面。判据 = 全等（activeRunId 形态 `${record.id}#r${seq}`，
    // seq 派发序号单调递增，同 record 内无前缀歧义、无簿记回退撞号）。
    const isStaleRoundArrival = (entry: string): boolean => {
      if (this.activeRunId === roundRunId) return false;
      logger.warn(
        `[subagent] stale round outcome dropped for ${record.id}: ${entry} carried runId ` +
          `${roundRunId} but activeRunId is ${this.activeRunId ?? "(none)"} — ` +
          `cancelled round's late run answer ignored (no round bookkeeping / notify / drain)`,
      );
      return true;
    };
    try {
      this.host.dispatchChatRound(record, {
        // 多条聚合为一轮输入（§3.1：cancel 宽限窗内多条消息按序聚合）。
        // [U4] reopen 降级轮：摘要前缀在前 + 用户消息在后（buildReopenSummaryPrompt
        // 契约——「接续旧工作」框架先行，指令随后）。
        // [U5] worktree 重建形态②：干净基线提示前缀（patch 备份路径——子 agent 与
        // 用户双通道可见）。
        // 多条聚合为一轮输入（§3.1：cancel 宽限窗内多条消息按序聚合）。
        // [U4] reopen 降级轮：摘要前缀在前 + 用户消息在后（buildReopenSummaryPrompt
        // 契约——「接续旧工作」框架先行，指令随后）。
        // [U5] worktree 重建形态②：干净基线提示前缀（patch 备份路径——子 agent 与
        // 用户双通道可见）。
        task: this.composeRoundTask(worktreeNotice, summaryPrefix, msgs),
        // [U4 / §3.2.3] resume 锚点分流：freshSession（首轮 / 锚字段缺失 / reopen
        // 降级）→ undefined（引擎开新 session，新锚由 run 应答回填）；正常续轮 →
        // resumeAnchor()（sessionFile 续写原文件）。
        resume: firstRound || freshSession ? undefined : this.resumeAnchor(),
        signal: controller.signal,
        ...(firstRoundSpec !== undefined ? { firstRoundSpec } : {}),
        handlers: {
          onSettled: (outcome) => {
            concludeRound();
            if (isStaleRoundArrival("onSettled")) return;
            this.onRunSettled(outcome);
          },
          onRejected: (err) => {
            concludeRound();
            if (isStaleRoundArrival("onRejected")) return;
            this.onRoundRejected(err);
          },
          onAbandoned: () => {
            concludeRound();
            if (isStaleRoundArrival("onAbandoned")) return;
            this.onRoundAbandoned();
          },
        },
      });
    } catch (err) {
      // 主干同步段 throw（stream 创建 / 端口解析等）：转失败轮末分流（与 run reject
      // 同语义——record 轮终落 idle 可续聊 [two-state-convergence U4/D3]，宿主经失败通知感知）。
      concludeRound();
      this.onRoundRejected(err);
    }
  }

  /**
   * [U4 / §3.2.3] reopen 降级摘要前缀（binding 快照域派生视图，buildReopenSummaryPrompt
   *  模板单点）。[metrics-gate cyclo 偿还 / 行为保持] dispatchRoundGuarded /
   *  dispatchRoundAsync 两处重复的内联构造归一为单点（两处载荷与字段检查逐字节等价
   *  ——提取自原内联 buildReopenSummaryPrompt 调用，零判据变化）。
   */
  private reopenSummaryFor(record: ExecutionRecord): string {
    return buildReopenSummaryPrompt({
      id: record.id,
      task: record.task,
      agent: record.agent,
      round: record.round ?? 0,
      ...(record.totalTokens !== undefined ? { totalTokens: record.totalTokens } : {}),
      ...(record.turnCount !== undefined ? { turns: record.turnCount } : {}),
      ...(record.result !== undefined ? { lastResult: record.result } : {}),
    });
  }

  /**
   * [U5 / §3.2.5 worktree 续聊重建] dispatchRoundAsync ①' 段原样提取（[metrics-gate
   *  cyclo 偿还 / 行为保持]：入检查 / 三失败形态处置 / 字段回填逐字节等价）。绑定
   *  丢失（跨重启 / 归档后 worktreeHandle 恒 undefined）→ 自动重建。原同步 throw
   *  拒绝语义退役（拒绝会阻断万物可续；放行 = spawn cwd 静默回落主 repo——重建是
   *  两害的唯一正确解）。四失败形态：
   *    rebuilt      → handle 回填 record（后续轮/归档回收复用）；
   *    conflict     → 干净基线 handle 回填 + 原地续聊 + 用户可见提示（patch 备份路径
   *                   进本轮 prompt 前缀 + appendEntry——不降级 reopen）；
   *    degrade-reopen → 形态①（patch 丢失/分支不存在）→ 摘要注入全新 session 直派
   *                   （同 [U4] 续轮 transcript 丢失分支同构——不推进世代，
   *                   markReopened CAS 仅收 idle，偏差同族登记）；
   *    throw        → 形态③ IO 错响亮（转失败轮末分流——onRoundRejected，工具错误范围/
   *                   失败通知可见，不静默回落；返回 { kind: "rejected" }，调用方
   *                   本轮作废）。
   */
  private async rebuildWorktreeBinding(
    firstRound: boolean,
    freshSession: boolean,
    summaryPrefix: string | undefined,
  ): Promise<
    | { kind: "rejected" }
    | { kind: "dispatch"; freshSession: boolean; summaryPrefix: string | undefined; worktreeNotice: string | undefined }
  > {
    const record = this.record;
    if (!firstRound && record.hadWorktree === true && !record.worktreeHandle) {
      let rebuild: WorktreeRebuildOutcome;
      try {
        rebuild = await this.host.rebuildWorktree(record);
      } catch (err) {
        // 形态③：重建 IO 错（GitRunError/DirtyWorktreeError）——转失败轮末分流
        //（失败通知 + 恢复指引；record 轮终落 idle 可续聊 [two-state-convergence U4/D3]）。
        this.clearActiveRound();
        this.onRoundRejected(err);
        return { kind: "rejected" };
      }
      if (rebuild.kind === "degrade-reopen") {
        return { kind: "dispatch", freshSession: true, summaryPrefix: this.reopenSummaryFor(record), worktreeNotice: undefined };
      }
      type MutableRecord = { -readonly [K in keyof ExecutionRecord]: ExecutionRecord[K] };
      (record as MutableRecord).worktreeHandle = rebuild.handle;
      if (rebuild.kind === "conflict") {
        const worktreeNotice =
          `[Worktree rebuilt on a clean baseline] The worktree from before archiving was ` +
          `rebuilt, but its uncommitted changes could not be re-applied automatically ` +
          `(the branch moved on while archived). A patch backup is preserved at: ${rebuild.patchFile} ` +
          `— apply it manually with \`git apply ${rebuild.patchFile}\` if still needed.\n\n`;
        this.host.notifyWorktreeConflict(record.id, rebuild.patchFile);
        return { kind: "dispatch", freshSession, summaryPrefix, worktreeNotice };
      }
      return { kind: "dispatch", freshSession, summaryPrefix, worktreeNotice: undefined };
    }
    return { kind: "dispatch", freshSession, summaryPrefix, worktreeNotice: undefined };
  }

  /**
   * 轮次 prompt 装配：[U4] reopen 降级摘要前缀在前 + 用户消息在后（「接续旧工作」
   *  框架先行，指令随后）；[U5] worktree 重建形态②的干净基线提示前缀最前（patch
   *  备份路径——子 agent 与用户双通道可见）。[metrics-gate cyclo 偿还 / 行为保持]
   *  原三元链改两级早判，三分支拼接结果逐字节等价：
   *    worktreeNotice ≠ undefined → worktreeNotice + (summaryPrefix ?? "") + msgs；
   *    summaryPrefix ≠ undefined → summaryPrefix + msgs；
   *    双缺省 → msgs。
   */
  private composeRoundTask(
    worktreeNotice: string | undefined,
    summaryPrefix: string | undefined,
    msgs: string[],
  ): string {
    const prefix = worktreeNotice !== undefined ? worktreeNotice + (summaryPrefix ?? "") : summaryPrefix;
    return prefix !== undefined ? prefix + msgs.join("\n\n") : msgs.join("\n\n");
  }

  /**
   * resume 锚点（引擎分派，构造单点 = 模块级 {@link resumeAnchorOf}——[U4
   * pi-workflow-run-resource-model] 起 workflow 成员续写轮共用同一构造，防两处漂移）。
   */
  private resumeAnchor(): ResumeAnchor {
    return resumeAnchorOf(this.record);
  }

  // ── 轮末分流（D7）────────────────────────────────────────────────

  /** 成功分支：轮终簿记（success）→ notifyGate 三元组门 → route（次序：route 晚于簿记）
   *  → closeAfterRound 归档消费（[U5] 顺序约束：通知送达后才归档）。 */
  private async settleRoundSuccess(outcome: AgentOutcome): Promise<void> {
    const record = this.record;
    await this.host.finalizeRoundOutcome(record, {
      kind: "success",
      content: outcome.content,
      // [§3.3.3/§3.3.1 P6] 收尾边沿事实（停因原值/重试计数/接管三态/usage 快照/
      // 观察性事实）随轮收条落盘——「正常收尾」派生判据的事实输入；被接管轮的
      // markRoundIdle handled 分支（stopReason 不写 + 结清 no_result + 通知接管
      // 分支）由此可达。
      ...settlementFactsOf(outcome),
    });
    // 成功通知：「门 → 直发」双闸（[U5] gate 三元组：①归档静默/②放弃轮标记阻断/
    // ③收尾轮豁免 = 构造性——closeAfterRound 归档挂在本通知之后，settle 时点
    // intent 尚未翻转；正文权威 = record.result = 本轮 content）。
    if (notifyGateAllowsDelivery(record)) {
      this.host.notifyComplete(record);
      // [U5 / §3.2.5 close 顺序约束] 收尾轮通知送达后归档（closeAfterRound 挂起消费，
      // chat 域挂点）。归档后 drain：record 已 archived（intent 翻转，占用位 idle
      // 化由后续流程承接）——drain 的 status 检查决定排队消息去留。
      if (record.closeAfterRound === true) {
        await this.host.archiveAfterClosingRound(record);
      }
    }
    this.drain();
  }

  /**
   * 失败/中断分支：lastError + 轮终簿记（failed——round 同样 +1，result = 前值 ??
   * 失败摘要）+ 失败通知（独立构造载荷——不经 route(record)：其正文恒读
   * record.result = 前值，直接复用会以旧正文冒充失败通知；正文 = 失败摘要 + 恢复
   * 指引，可达性迁移自 [T2-③/LC-1]）+ record 轮终落 idle 可续聊（MF-6；
   * [two-state-convergence U4/D3] 翻边后 idle 即 resumable）。
   * 发前过 notifyGate 三元组门（[U5]：①归档静默——编排性关闭自动收起后迟到应答 /
   * ②放弃轮标记命中——cancel 中断轮防双发；检查是入口一次性判定，覆盖不了簿记
   * await 链内的中途归档窗）。
   */
  private async settleRoundFailed(
    reason: string,
    facts?: SettlementFacts,
  ): Promise<void> {
    const record = this.record;
    await this.host.finalizeRoundOutcome(record, {
      kind: "failed",
      reason,
      ...(facts ?? {}),
    });
    if (!notifyGateAllowsDelivery(record)) {
      this.drain();
      return;
    }
    // [subagent-observability §3.3.7①] 失败轮应答 = 轮应答五分支通道：载荷带
    // status:"running" + lastRound 事实字段（failure/engineStopReason 已随轮终簿记
    // 落盘）→ buildRoundReplyContent 分支③按失败分类点拼 + 恢复指引构造正文。
    // 原载荷 status:"closed" 使五分支判定在本路径结构性不可达（旧式 error 文案）；
    // 仍走直投通道不经 route(record)——其正文读 record.result = 前值，直复用会以
    // 旧正文冒充失败通知。dedup key = id:epoch:round（与成功轮应答天然分离）。
    // error 字段 = 失败摘要原文（与轮终簿记 record-store-rounds 的 reason 落盘纪律
    // 一致，不嵌恢复指引——五分支正文尾部是恢复指引的唯一承载点，error 再嵌即成
    // 双段指引且措辞分叉）。
    const notify: BgNotifyRecord = {
      id: record.id,
      status: "running",
      agent: record.agent,
      ...(record.model !== undefined ? { model: record.model } : {}),
      error: `round did not complete: ${reason}`,
      ...(record.lastRound?.failure !== undefined ? { lastRoundFailure: record.lastRound.failure } : {}),
      ...(record.lastRound?.engineStopReason !== undefined
        ? { lastRoundStopReason: record.lastRound.engineStopReason }
        : {}),
      startedAt: record.startedAt,
      endedAt: Date.now(),
      round: record.round,
      ...(record.sessionFile !== undefined ? { sessionFile: record.sessionFile } : {}),
    };
    this.host.notifyRecord(notify);
    // [U5 / §3.2.5 close 顺序约束] 失败收尾轮通知送达后归档（closeAfterRound 挂起
    // 消费——优雅 close 后轮失败，失败通知必须先送达，归档静默只作用于其后的回注）。
    if (record.closeAfterRound === true) {
      await this.host.archiveAfterClosingRound(record);
    }
    this.drain();
  }

  /**
   * 队列 drain：abort 收敛（单写者前置满足）后按序派发；多条聚合为一轮输入。
   *
   * [A2] 内部续派路径的检查 throw 必须就地转错误范围：本方法运行在 settle 后续派
   *（settleRoundSuccess/settleRoundFailed 尾部，async 函数体内的同步调用）与
   * onRoundAbandoned 的 fire-and-forget 链上，dispatchRoundGuarded 的同步检查 throw
   *（锚点缺失 / worktree 绑定丢失 / controller 缺失）若逃逸即成 unhandled rejection
   *（Node ≥15 默认崩宿主）且队列消息静默丢失。可达触发例：首轮在途时 message 打断
   * 入队 → 首轮崩溃（合成 outcome 无 sessionFile）→ 失败 settle → drain 以
   * firstRound=false 走锚点检查 → throw。转换语义：失败通知（独立载荷过 notifyGate
   * 门，与 settleRoundFailed 失败单发同构——record 轮终落 idle 可续聊，载荷
   * closed+failed 仅是文案载体）+ 队列丢弃留痕（warn）。onMessage 同步入口的检查
   * throw 保留（设计 §3.1 失败路径表的工具错误范围，不经本方法）。
   */
  private drain(): void {
    // 终态簿记冻结（close/cancel 抢先收尾窗——endedAt 已设）不复活，排队消息作废
    // （旧检查「非 running 即清队列」的终态拦截语义保持）。
    if (this.record.status !== "running" && this.record.endedAt !== undefined) {
      this.queue.length = 0;
      return;
    }
    if (this.queue.length === 0) return;
    const next = this.queue.splice(0);
    try {
      // [two-state-convergence U4/D3a 实施期补点] 轮终翻边 idle：排队消息续派前经
      // revive 过站翻回 running（与 onMessage 同一准入——升级 gate + tryEnterRunning +
      // revive 迁移上报），不再静默丢弃。桥接期轮终保持 running 时本分支不可达；
      // 翻边后 settle 尾部 drain 必经（dispatchRoundGuarded 的 running 检查由此满足）。
      // revive 同步拒绝（升级 gate / CAS 竞态——当前形态不可达，防御保留）走下方
      // 既有丢弃通知侧（[A2] 错误就地转面语义不变）。
      if (this.record.status !== "running") {
        this.reviveOrThrow();
      }
      this.dispatchRoundGuarded(next, false);
    } catch (err) {
      const reason = toErrorMessage(err);
      logger.warn(
        `[subagent] queued message dispatch rejected for ${this.record.id}: ${reason} — ` +
        `${next.length} queued message(s) dropped`,
      );
      if (notifyGateAllowsDelivery(this.record)) {
        // dedup 身份必须独立于同轮失败通知（settleRoundFailed 缺省 key = `id:round`）：
        // 主可达场景「首轮崩溃 → 失败 settle（通知1 发出）→ drain 检查 throw → 丢弃
        // 通知（通知2）」中两通知同轮同 key，沿用缺省 key 会被 ledger/内核按 key 永久
        // 去重吞掉（notifier dedupe 永久 + ledger 幂等）——「队列消息被丢」的显式反馈
        // 永不可达。故经 dedupKey 传 `id:round:drain-drop`：
        //   - 带 round：不同轮的 drain 丢弃是不同事件（各轮 queue 的消息不同，每次都
        //     应显式反馈），不带 round 会让本 bug 在「第二轮及以后」以同构路径复现；
        //   - 同轮重放同 key 合理：同轮 drain 丢弃是同一事件的反馈（queue 已 splice
        //     清空，单飞检查下同轮不会二次丢弃），at-least-once 幂等语义成立。
        const dropDedupKey = this.record.round != null
          ? `${this.record.id}:${this.record.round}:drain-drop`
          : `${this.record.id}:drain-drop`;
        this.host.notifyRecord({
          id: this.record.id,
          // status:"closed" + outcome:"failed" 载荷 = 失败文案形态（settleRoundFailed
          // 同构）——载荷只是通知文案载体，record 实态轮终已落 idle 可续聊。
          status: "closed",
          closedReason: "gc",
          outcome: "failed",
          agent: this.record.agent,
          ...(this.record.model !== undefined ? { model: this.record.model } : {}),
          error: `queued message could not be dispatched: ${reason}`,
          startedAt: this.record.startedAt,
          endedAt: Date.now(),
          round: this.record.round,
          ...(this.record.sessionFile !== undefined ? { sessionFile: this.record.sessionFile } : {}),
          dedupKey: dropDedupKey,
        });
      }
    }
  }

  private clearActiveRound(): void {
    this.activeRunId = undefined;
    this.activeController = undefined;
  }

  // ── D4 revive 格（idle → running 翻边）──────────────

  /**
   * 状态翻边分流（onMessage 入口的 record.status !== "running" 分支）。
   *
   * [U4 / §3.2.3 万物可续] 两态状态机下任何 idle record 都可续聊——「deliberately
   * closed」硬拒分支消亡（用户 close 后 message = 隐含寻回：intent 翻回 active 的
   * 挂点归 U5 意愿动作，见下方留桩），closedReason/stopReason 只是展示位。准入 =
   * 物理三件套（锚可解析 + 异进程探针 + 归属）：探针/归属已在 getRecordForAction
   * 冷查链执行（内存 idle record 恒本进程持有）；pi 锚可解析性在派发检查
   *（dispatchRoundGuarded）分流——锚失效走 markReopened 降级而非拒绝（zcode 锚
   * 不进预检查，见下方注）。
   * [modeless 波1] 升级概念消亡（chatMode 置位格删除）；message 资格 = 引擎
   * conversation 能力轴（与 record 无关）。
   */
  private reviveOrThrow(): void {
    const record = this.record;
    // [U4 / §3.2.3 锚失效降级 → U3 pi 专属收窄] 检测点在翻边**前**（markReopened CAS
    // 仅收 idle——U2 原语契约「reopen 只由 idle record 的 message 触发」）：锚在但
    // 不可解析（pi：transcript 文件被回收）→ 同 id 带历史重开——round 归零 + epoch+1
    // + stopReason=reopened + 新锚 binding（store.markReopened），摘要暂存
    // pendingReopen 由派发检查消费（resume:undefined + prompt 注入）。锚缺失（从未
    // 开跑）不在此分支（无世代可推进，派发检查按全新 session 直派）。
    //
    // zcode 锚不进本降级：库派生预检查（isAnchorResolvable）对 zcode 系统性误判——
    // app-server 对 session 元数据行的入库滞后于 session/create 应答（分钟级窗 +
    // 部分行永不入库），滞后窗内预检查恒 false，会把完全有效的锚误降级 reopen（丢
    // resume 通道 + 每条消息推进世代）。锚的活性改由引擎真实 resume 结果承担（失败
    // 时引擎注入锚失效声明段，见 zcode-engine buildResumeHistoryPrefix）；pi 锚 =
    // session 文件即时落盘，预检查可靠，保持 reopen。
    const anchor = transcriptAnchorOf(record);
    if (anchor !== undefined && anchor.engine === "pi" && !isAnchorResolvable(record)) {
      // 摘要快照先于 markReopened（后者 round 归零——摘要须反映重开前的历史轮数）。
      const summary = buildReopenSummaryPrompt({
        id: record.id,
        task: record.task,
        agent: record.agent,
        round: record.round ?? 0,
        ...(record.totalTokens !== undefined ? { totalTokens: record.totalTokens } : {}),
        ...(record.turnCount !== undefined ? { turns: record.turnCount } : {}),
        ...(record.result !== undefined ? { lastResult: record.result } : {}),
      });
      if (this.host.reopenRecord(record)) {
        this.pendingReopenSummary = summary;
      } else {
        // [W1/R1 D1a] pi 与 zcode 同构两分支（原 zcode 无世代推进静默降级分支随
        // 宿主闭包 transcriptAnchorOf 单点分派接线删除——分支的存在前提「闭包对
        // zcode 恒 false」已消失）。false = CAS 拒绝（竞态翻位）或 binding 持久化
        // 失败（epoch 硬要求，markReopened 已回滚内存侧）——两者 record 都保持
        // idle 可重试，响亮上抛（Recovery 指引同款：重试 message 即可，写失败详情
        // 见 markReopened warn）。
        throw new Error(
          `subagent ${record.id} could not be reopened for a fresh transcript (its state changed ` +
          `while the message was being processed, or persisting the reopened generation failed). ` +
          `Recovery: retry the message (action:'message').`,
        );
      }
    }
    // [modeless 波1·升级路径删除] chatMode 置位格消亡——「模式」不是 record 状态。
    // 引擎能力轴的 message 资格检查保留（与 record 无关：pi native / zcode cold
    // 均可续；unsupported 引擎硬拒 + fork/重派指引，防续聊行为悬空）。
    if (!this.host.engineSupportsConversation(record)) {
      throw engineConversationMessageUnsupportedError(resolveEngineRouteId(record, record.id));
    }
    if (!tryEnterRunning(record)) {
      // 判据刚确认 idle——竞态窗口（close/cancel 抢先翻位）的防御分支。
      throw new Error(
        `subagent ${record.id} was closed while the message was being processed — it cannot be messaged. ` +
        `Recovery: retry the message (action:'message'); idle subagents accept messages at any time.`,
      );
    }
    // 旧终态遗留位清除（对齐 resurrectClosed 桥接语义——closedReason 残留会让
    // notifyGate 门误拦本轮通知：parent-new/parent-fork/cancelled 在拦截集）。
    // [U6/D4 轮始清点族扩字段] stopReason 同步清（与 markRoundStartedImpl 同族——
    // isOccupied 终态判据 `running && stopReason === undefined` 要求在途期停因为空，
    // 旧展示位「上一轮为什么停」在轮运行期间保留的行为随清点族退役）。
    // reopen 归宿：markReopened 写的 stopReason='reopened' 展示位随之退役——重开
    // 信息由 reopen 摘要注入 prompt 体感承载（buildReopenSummaryPrompt），不再依赖
    // 展示位字段。settle 时由 markSettled/markRoundIdle 覆写新停因。
    record.closedReason = undefined;
    record.endedAt = undefined;
    record.stopReason = undefined;
    // revive 宿主侧：register（跨重启重建后不在内存的形态）+ 迁移上报（entry 落盘，
    // live/reload 视图同步）。
    this.host.reviveClosedRecord(record);
    // [U5] 寻回挂点在 onMessage 入口（独立于 revive 格——轮间 running 的 archived
    // record 同样可达续聊，见 onMessage 头注）。
  }
}
