// src/execution/assembly/conversation-continuation.ts
//
// [H1 U2] ConversationContinuation——chat 域统一进 run 域的唯一新增组件（设计
// docs/architecture/subagent-chat-run-unification.md §3.4，伪码即实现契约）。
//
// 一个 record 一个实例（modeless：全 record）：对话容器 = record，续聊回合 = 「新 run + resume 锚点」
//（pi --session 续写原 session 文件）。本类承载三面：
//   - onMessage：D4 状态迁移表的 message 行（终态分流 / 在途回合打断入队 / 回合之间直派）；
//   - dispatchRound：每回合派发（stale-child 兜底 → 载荷组装检查 → 泛化派发主干）；
//   - onRunSettled：run 应答回调（resolve 时点 = agent_settled，D7）——终态检查整体
//     early-return → settle 段交棒 → 成功/失败回合末分流（D7）。（v13.1 D1：内存队列
//     与 drain 已删——在途期间到达的实时消息由 onMessage 显式拒绝。）
//
// 红线（单写者不变量，两级声明）的实现归属：
//   - cancel/正常路径 = 构造性保证：本类单飞——abort 收敛（进程退出 = run 应答收敛）
//     是 drain 派发下一回合的前置事件，编排上不存在并发派发（dispatchRoundGuarded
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
// 回合结束 outcome 入参（权威定义在 finalize-record.ts，本文件 re-export 供 host 契约引用；
// finalize-record 不反向依赖本模块，无循环）。
import { type RoundSettlementOutcome } from "../persistence/finalize-record.ts";
export type { RoundSettlementOutcome };
import { engineConversationMessageUnsupportedError } from "../engine/common/capability-gate.ts";
import { resolveEngineRouteId } from "../engine/common/session-view-service.ts";
import { type BgNotifyRecord, notifyGateAllowsDelivery } from "../notify/notifier.ts";
// [subagent-message-steer] 忙时受理的持久承诺队列（store 端口宿主注入；本模块只消费）。
import {
  ChatDeliveryQueue,
  type ChatMessageDeliveryForm,
} from "../service/chat-delivery-queue.ts";
// [U4 / §3.2.3] 准入判据单点消费：锚可解析性判据（判据一）定义在 cold-lookup.ts。
// [U6 / §3.2.6] transcriptAnchorOf = 锚派生单点（zcode 经 engineHandle.sessionRef），
// resumeAnchor 构造与锚缺失/失效分流共用。
import { isAnchorResolvable, transcriptAnchorOf } from "./cold-lookup.ts";
// [U5 / §3.2.5] worktree 续聊重建 outcome（三失败形态判别联合）。
import type { WorktreeRebuildOutcome } from "../worktree/worktree-manager.ts";
import type { RecordExecutionState } from "../domain/record-model.ts";
// settle 站点事实载荷单点（收尾边沿六字段条件收集——onRunSettled 分流与两 settle
// 分支共用；usage 经 roundUsageSnapshot 适配回合落定词形）。
import { settlementFactsOf, type SettlementFacts } from "../domain/record-model.ts";

const logger = getLogger("subagents");

/** [subagent-message-steer] verdict 锚派生：pi 锚的 sessionFile（非 pi / 无锚 = undefined
 *  ——zcode 无 steer 通道、无锚不尝试 steer，均非本 helper 的合法输入面）。 */
function piAnchorSessionFile(record: RecordExecutionState): string | undefined {
  const anchor = transcriptAnchorOf(record);
  return anchor !== undefined && anchor.engine === "pi" ? anchor.sessionFile : undefined;
}

/**
 * [§1.4 (c)] 回合结束链 fire-and-forget 的统一断头保护：链上任何异常（stale pi 抛错、
 * 簿记/通知失败等，成因不限）降级为 error 留痕，不得升格为未处理 promise 拒绝——
 * pi rpc 模式没有安装未处理拒绝处理器（1.0.0 复核：dist 下仅 codemode-worker 子进程
 * 注册，rpc/interactive 主进程均无），Node 默认 exit 1，
 * 后果 = 当回合 record 丢失、manifest 派生视图未执行（登记 §1.4 死亡通道）。
 */
function voidRoundFinalChain(promise: Promise<void>, what: string): void {
  promise.catch((err: unknown) => {
    bestEffort(err, `${what} (round-final chain)`, "error");
  });
}

/** [U4 / §3.2.3] reopen 降级首回合的历史摘要 prompt（模板单点，单测锁定 §3.2.3 摘要
 *  来源契约：binding 快照域 task/agent/round/totalTokens/turns + 上一回合 result）。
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
 * 上提为模块函数——chat Continuation 续回合与 workflow 成员续写回合共用，防两处漂移）：
 *   - zcode：sessionRef = {sessionId, dbPath}（transcriptAnchorOf 派生单源）——
 *     引擎侧消费 = session/resume 读历史 + session/create 新 session 注入（P-1
 *     选型，原地 resume 续写被 -32031 卡死不可用），新 sessionRef 经
 *     onHandleReady 回传；
 *   - pi（缺省）：recordId + sessionFile 续写原文件。
 * [池抽象降级 2026-09-13] 原 poolKey 字段已随 ResumeAnchor 协议范围退役删除——
 * 两引擎恒 'shared'，锚点补全 handle 无需池定位。
 */
export function resumeAnchorOf(record: RecordExecutionState): ResumeAnchor {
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
 * 泛化派发主干的回合回调面（service.kickOffChatRound 泛化参数，D6）。
 * run resolve（= agent_settled）/ run reject（prepare 期失败）/ acquire 被打断
 * （无 run 产生）三分，全部回流 Continuation 单点收尾。
 */
export interface ContinuationRoundHandlers {
  /** run 应答（resolve = agent_settled，D7 定案）。 */
  onSettled(outcome: AgentOutcome): void;
  /** run reject（prepare 期失败——进程创建前；转失败回合末分流）。 */
  onRejected(err: unknown): void;
  /** acquire 排队窗被打断/取消（无 run 产生）：不终态化、不通知。 */
  onAbandoned(): void;
}

/** dispatchRound ④ 经泛化派发主干发起 run 的入参（每回合语义载荷）。 */
export interface ContinuationDispatchInput {
  /** 本回合聚合消息正文（多条排队消息聚合为一回合输入，§3.1 打断路径）。 */
  task: string;
  /** resume 锚点（续聊回合恒带；首回合 undefined）。 */
  resume?: ResumeAnchor;
  /** 回合级 abort 通道（record controller 级联 + 打断通道，见 dispatchRound）。 */
  signal: AbortSignal;
  handlers: ContinuationRoundHandlers;
  /**
   * [modeless 波1] 首回合全量派发声明（executeViaEngine 的 opts）：保 schema/
   * maxTurns/skillPath 等首回合声明不因走 Continuation 编排而丢失。仅首回合派发携带
   * （startFirstRound 注入，dispatchRoundAsync 消费）；续回合按 record 最小重建。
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
  dispatchChatRound(record: RecordExecutionState, input: ContinuationDispatchInput): void;
  /** 回合结束记录（doFinalizeRoundToIdle wrapper，D7 outcome 入参）。 */
  finalizeRoundOutcome(record: RecordExecutionState, outcome: RoundSettlementOutcomeAlias): Promise<void>;
  /** 成功完成通知（toNotifyRecord 检查映射 + notify——正文权威 = record.result）。
   *  [collect 退役] 原 collectCoordinator.route（async 直通/sync 批缓冲双路）收敛为
   *  单一 async 直通路径。 */
  notifyComplete(record: RecordExecutionState): void;
  /** 失败通知直投（独立构造载荷——不经 toNotifyRecord 检查映射，正文不读 record.result）。 */
  notifyRecord(record: BgNotifyRecord): void;
  /** 红线②派发前兜底：镜像在途子进程活着 → kill 等退出（引擎存活期状态错配）。 */
  killStaleChild(recordId: string): Promise<void>;
  /** [modeless 波1] message 资格的引擎能力轴判据（conversation 位；unsupported /
   *  未注册 = false）——与 record 形态无关（万物可续，无升级概念）。 */
  engineSupportsConversation(record: RecordExecutionState): boolean;
  /** D4 revive 格的宿主侧：revive 后的 record register + 迁移上报（entry 落盘）。 */
  reviveClosedRecord(record: RecordExecutionState): void;
  /** [U4 / §3.2.3] reopen 降级原语接线（store.markReopened）：锚失效降级路径的同 id
   *  带历史重开——round 归零 + epoch+1 + stopReason=reopened + 新锚 binding 落盘。
   *  [W1/R1 方案 A] 宿主闭包经 transcriptAnchorOf 单点分派两引擎锚（pi = sessionFile /
   *  zcode = engineHandle.sessionRef）——两引擎对 true/false 语义同构。
   *  false = CAS 拒绝（record 非 idle——竞态收尾）或 binding 持久化失败，调用方按
   *  降级失败响亮上抛（D1a：原 zcode 静默降级分支已随闭包接线删除）。 */
  reopenRecord(record: RecordExecutionState): boolean;
  /** 回合开始簿记（store.markRoundStarted：status=running + result/stopReason 清除 +
   *  迁移上报 entry 落盘——[U2b 修复回合/D2] 收敛原 dispatchRoundAsync 三行现场写；
   *  [U6/D4] stopReason 清点随回合开始清点族扩字段）。 */
  markRoundStarted(record: RecordExecutionState): void;
  /**
   * [U5 / §3.2.5 worktree 续聊重建] 绑定丢失的自动重建（worktree-manager reconstruct）：
   * 三失败形态在 outcome 判别联合内表达（形态③ IO 错 = throw 响亮）。
   */
  rebuildWorktree(record: RecordExecutionState): Promise<WorktreeRebuildOutcome>;
  /**
   * [U5 / §3.2.5 形态②] apply 冲突的用户可见提示通道（appendEntry 落主 session，
   * 含 patch 备份路径）。
   */
  notifyWorktreeConflict(recordId: string, patchFile: string): void;
  /**
   * [subagent-message-steer] busy 目标的引擎插播预检（capabilities.steer 位 + 成员
   * 在场；路由解析失败 = false——fail-closed 回落排队形态）。
   */
  chatSteerAvailable(record: RecordExecutionState): boolean;
  /**
   * [subagent-message-steer] 引擎插播投递（fire-and-forget：受理回执不等协议应答——
   * 写入级事实经 onOutcome 回流，true = 命令帧已写入子进程 stdin，false = 落空
   * 「承诺留守」）。异常在宿主侧吞错降级（best-effort，verdict/重放兑底）。
   */
  issueChatSteer(
    record: RecordExecutionState,
    text: string,
    onOutcome: (issued: boolean) => void,
  ): void;
}

/** host 契约内的 outcome 形态（RoundSettlementOutcome，见顶部 import）。 */
type RoundSettlementOutcomeAlias = RoundSettlementOutcome;

/**
 * ConversationContinuation（每 record 一个实例；§3.4 全规格）。
 */
export class ConversationContinuation {
  /** 在途回合标识（单飞检查；undefined = 无在途回合。派发异步窗内为占位值）。
   *  形态 `${record.id}#r${roundSeq}`——回合身份分量是**派发序号**而非 roundNo：
   *  round 只随回合结束记录 +1（markRoundIdle 写点③），「被取消回合迟到应答丢弃（无
   *  簿记）→ 续聊新回合」的 roundNo 会与被取消回合相同（撞号致回合身份校验失效），
   *  序号单调递增无此面。 */
  private activeRunId: string | undefined;
  /** 派发序号（回合身份单调分量；每次 dispatchRoundAsync 正式定稿时递增）。 */
  private roundSeq = 0;
  /** 在途回合打断通道（D2：abort 回合 signal，非 record 级 cancel——cancelBackground 会
   *  终态化销毁 record，不可用于打断）。 */
  private activeController: AbortController | undefined;
  // [v13.1 D1 → subagent-message-steer 改裁决] 内存续聊队列已删除（设计裁决：排队 =
  // 投递承诺 queued 集合（持久））。原「本通道没有持久承诺集承接」的缺口已补齐：
  // 宿主经 SubagentServiceInit.createChatDeliveryStore 注入承诺存储端口（磁盘实现 =
  // 壳侧 createDiskDeliveryStore，键 = record.id），本类经 ChatDeliveryQueue 承接
  // busy 目标的消息承诺（先承诺后受理 + steer 送达 + 落定边沿 verdict + 启动重放
  // 补投）。pi 引擎对该通道的 steer 已随 spawn 链路接通翻 native（steerActiveChild）。
  // 宿主未注入端口（npm 裸消费方）→ queue undefined → busy 行为回落 v13.1 D1
  // 忙时拒绝（显式错误文案，不静默丢）。

  /** [U4 / §3.2.3] reopen 降级摘要（reviveOrThrow 翻边前检测锚失效时构造，派发检查
   *  消费后即清——单飞检查下无并发消费）。非空 = 本回合按 reopen 降级派发。 */
  private pendingReopenSummary: string | undefined;

  constructor(
    private readonly record: RecordExecutionState,
    private readonly host: ContinuationHost,
    /** [subagent-message-steer] 忙时受理的持久承诺队列（宿主注入；缺席 = busy
     *  回落 v13.1 D1 忙时拒绝——不静默丢）。生命周期与本实例同（跨重启冷查重建
     *  随之重建，steered 偏移表丢弃属安全方向：verdict 无法裁决 = 承诺留守）。 */
    private readonly queue?: ChatDeliveryQueue,
  ) {}

  /** 当前绑定的 record（service 侧缓存刷新判定用——跨重启冷查重建新对象）。 */
  get boundRecord(): RecordExecutionState {
    return this.record;
  }

  get hasActiveRound(): boolean {
    return this.activeRunId !== undefined;
  }

  // ── 首回合派发（start，§3.5 终态数据流入口）──────────

  /**
   * 首回合派发：不经 D4 分流与锚点检查（新 record 无 sessionFile——run 应答回填），
   * 无 resume（新 session）。检查 throw 直达调用方（executeViaEngine 同步段）。
   * [modeless 波1] firstRoundSpec（executeViaEngine 的 opts 全量声明）随派发链
   * 透传至 host.dispatchChatRound——保 schema/maxTurns 等首回合声明。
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
   *   - running（有在途回合）→ **受理入队 + steer 送达**（[subagent-message-steer]
   *     R10 改裁决：先承诺（persist）后受理，回执不拒——pi steer 已随 spawn 链路
   *     接通（native），插播失败/不支持/无锚承诺留守，下一回合边界或启动重放补投；
   *     队列端口缺席（npm 裸消费方）回落 v13.1 D1 忙时拒绝）；
   *   - running（回合之间 idle）→ 先兑付持久承诺（补投先于新消息，FIFO）再直接
   *     派发新回合（多文本聚合为一回合输入）。
   *
   * @returns 受理回执的送达形态（dispatched / steer / queued——MessageResponse.delivery）。
   * @throws Error 升级 gate 拒绝 / reopen CAS 竞态 / 承诺 persist 失败 / 队列缺席忙时
   *          （同步拒绝，文案即指引）。
   */
  onMessage(text: string, clientUuid?: string): {
    delivery: ChatMessageDeliveryForm;
    deduped: boolean;
  } {
    const record = this.record;
    // [u-arch merge] reactivateRecord 挂点随 dev 线意图机制清除移除——寻回语义由
    // reviveOrThrow 构造性承接（万物可续：close 收尾写入 journal 记录 record 的续聊照常可达）。
    if (record.status !== "running") {
      this.reviveOrThrow();
    }
    if (this.activeRunId !== undefined) {
      // [subagent-message-steer] 在途执行 → **受理入队 + steer 送达**（不 abort、
      // 不静默丢弃）。先承诺后受理：persist 落盘成功才产生受理；幂等键 = clientUuid
      // （工具层透传 toolCallId）。steer 需双预检：引擎位 native（成员探测）+ 语义锚
      // 在场（pi sessionFile——verdict 裁据的锚点偏移量基座；首回合在途无锚 = 排队
      // 形态，保守不 steer）。写入失败/引擎落空由 fire-and-forget 链降级留守。
      if (this.queue === undefined) {
        throw new Error(
          `subagent ${record.id} is busy with an in-flight execution — the message was not queued ` +
            `and nothing was lost. Recovery: wait for the current execution to settle, ` +
            `then send action:'message' again (or use action:'close' + a new subagent if the round is stuck).`,
        );
      }
      const { id, deduped } = this.queue.enqueue(text, clientUuid);
      if (deduped) {
        // 同 clientUuid 历史承诺命中：原承诺的生命周期（已 steer / 留守待补投）独立
        // 运作，本调用不再重复插播（二次 steer = 模型上下文双份注入）。回执 queued +
        // deduped 标记（原承诺若已 steer，形态由其自身 verdict 兑现，与本调用无关）。
        return { delivery: "queued", deduped: true };
      }
      const anchor = transcriptAnchorOf(record);
      const steerBaseline =
        anchor !== undefined && anchor.engine === "pi"
          ? this.queue.steerOffsetBaseline(anchor.sessionFile)
          : undefined;
      if (steerBaseline !== undefined && this.host.chatSteerAvailable(record)) {
        // 偏移量基座 = steer 写入点的 transcript 字节数：消费事实只可能追加在其后
        //（基座 undefined = 锚文件不在 → 保守排队，不进本分支）。
        const steerOffset: number = steerBaseline;
        this.host.issueChatSteer(record, text, (issued) => {
          if (issued) {
            this.queue?.markSteered(id, steerOffset);
          } else {
            // 写入落空（无活跃子进程 / stdin 死 / 协议错误）：承诺留守 queued 形态
            //（下一回合边界 / 启动重放补投），留痕在宿主 issueChatSteer 侧。
            this.queue?.demoteSteered(id);
          }
        });
        return { delivery: "steer", deduped };
      }
      // 引擎不支持 steer（zcode）/ 无锚（首回合在途，verdict 无裁据基座）→ 排队形态。
      return { delivery: "queued", deduped };
    }
    // 回合之间 idle：先兑付持久承诺（补投先于新消息，受理序 FIFO），再派发新回合
    //（多文本聚合为一回合输入——与 §3.1 聚合语义同形）。
    const pending = this.queue?.pendingEntries() ?? [];
    this.dispatchRoundGuarded([...pending.map((e) => e.text), text], false);
    // 派发调用已同步接管文本所有权（dispatchRoundGuarded 同步段捕获 msgs）→ 逐条
    // 兑现承诺（ack；ack 抛错留守 at-least-once——崩溃窗口内的承诺由重放补投）。
    for (const entry of pending) this.queue?.markDelivered(entry.id);
    return { delivery: "dispatched", deduped: false };
  }

  /**
   * [subagent-message-steer] 重放补投通道（消费方 = SubagentService.replayQueuedChat-
   * Deliveries，宿主启动重放边沿）：把持久承诺队列中的未送达消息补投为新回合。
   * 收窄闸：archived（closedReason 在册）跳过——close 回执 pending:N 已申报，重放
   * 对归档 target 不复活（与主会话投递域同律）；workflow origin 不进 message 通道；
   * 有在途回合不竞争写权（steer 已在 onMessage 承担）；引擎 conversation 轴
   * unsupported 不投。返回是否实际派发（供重放方留痕/计数）。
   */
  drainQueuedForReplay(): boolean {
    const record = this.record;
    if (record.closedReason !== undefined) return false;
    if (record.origin === "workflow") return false;
    if (this.activeRunId !== undefined) return false;
    if (!this.host.engineSupportsConversation(record)) return false;
    const pending = this.queue?.pendingEntries() ?? [];
    if (pending.length === 0) return false;
    if (record.status !== "running") {
      this.reviveOrThrow(); // idle → revive 翻边（与 onMessage 同一准入原语）
    }
    this.dispatchRoundGuarded(pending.map((e) => e.text), false);
    for (const entry of pending) this.queue?.markDelivered(entry.id);
    logger.warn(
      `[subagents] replay: redelivered ${pending.length} queued chat message(s) to subagent ${record.id} as a new round`,
    );
    return true;
  }

  // ── [U5] 立即打断面（cancel / 编排性关闭的 Continuation 侧触发）────────────

  /**
   * abort 在途回合 + **废弃回合身份**（[v13.1 D1] 队列已删除，本方法只管回合级打断；
   * 消费方 = cancelBackground / disposeAllRecords 的立即打断路径）。record 的
   * settle/归档由调用方编排（store 意图原语），本方法只做回合级打断。
   *
   * [S1 P1 修复] 回合身份废弃是 cancel 语义的必要组成：取消回合的 run 应答要等引擎
   * 停回合收敛（pi SIGTERM → trap-flush → 退出实测可达 15s）才返回——本方法返回时
   * 旧回合 run 仍在途，activeRunId 若保留，(a) 用户 message revive 会误走 D2 打断
   * 分支入队、被死回合拖住整段收敛窗；(b) 旧回合迟到应答回调时回合身份校验仍匹配放行
   * （见 dispatchRoundAsync handlers），失败簿记串进 revive 后的新对话（round 多跳
   * +1、双通知、stopReason=failed 覆盖新回合正文）。废弃后旧回合的一切后续回调按迟到
   * 丢弃，message 直接派发新回合。D2 打断（onMessage 的在途回合打断）不入此列——那是
   * 回合仍活跃的续聊打断，activeRunId 保留至该回合自然收敛。
   */
  abortActiveRound(): void {
    this.activeController?.abort();
    this.clearActiveRound();
  }

  // ── run 应答回调（resolve = agent_settled，D7）────────────────────

  /**
   * 回合末分流唯一入口（设计 §3.4 onRunSettled）。
   *
   * 【终态检查 = 整体 early-return，先于一切分支】record 已终态化（close/cancel
   * 抢先）→ 直接返回：不 roundIdle（否则 close 终态化被 doFinalizeRoundToIdle 的
   * 「覆盖 closed 回滚为 running」机制回滚）、不通知、不 drain——S7 精确语义。
   * notifyGate 门与此正交并存（门判 closedReason 编排侧、检查判 status 终态侧，
   * 两闸判据不同源不互替）。
   *
   * 【迟到检查（S1 P1 修复）】status 检查对「cancel settle → message revive 翻回
   * running」形态失守（status 又是 running 了）；回合身份校验在回调入口层（见
   * dispatchRoundAsync isStaleRoundArrival）先行拦截迟到应答——本方法到达的应答
   * 已保证属于当前在途回合。
   */
  onRunSettled(outcome: AgentOutcome): void {
    this.clearActiveRound();
    // [subagent-message-steer] 落定边沿 steer 消费裁决（终态检查之前——已终态化
    // record 的已消费承诺也要兑现，close 回执 pending:N 才不虚报）：已消费 → 兑现，
    // 未消费/无法裁决 → 降级留守（下一回合边界 / 启动重放补投）。
    this.queue?.settleVerdict(piAnchorSessionFile(this.record));
    if (this.record.status !== "running") {
      return;
    }
    if (outcome.error !== undefined) {
      // [subagent-observability §3.3.3] 收尾边沿事实随分流下传（settlementFactsOf 六字段
      // → 回合落定 rec.lastRound）——判定分类、「正常收尾」派生判据、接管三态、usage 快照
      // 与观察性事实不因 chat 域载体丢失。
      voidRoundFinalChain(
        this.settleRoundFailed(outcome.error, settlementFactsOf(outcome)),
        "settleRoundFailed (onRunSettled)",
      );
      return;
    }
    voidRoundFinalChain(this.settleRoundSuccess(outcome), "settleRoundSuccess (onRunSettled)");
  }

  /** run reject（prepare 期失败——进程创建前）：合成失败回合末分流。 */
  onRoundRejected(err: unknown): void {
    this.clearActiveRound();
    // [subagent-message-steer] 落定边沿 steer 消费裁决（prepare 期失败同样可能已
    // 发生 steer 等待窗——裁决同 onRunSettled 口径）。
    this.queue?.settleVerdict(piAnchorSessionFile(this.record));
    if (this.record.status !== "running") return;
    voidRoundFinalChain(this.settleRoundFailed(toErrorMessage(err)), "settleRoundFailed (onRoundRejected)");
  }

  /** acquire 被打断/排队窗取消（无 run 产生）：不终态化、不通知（无后续派发）。 */
  onRoundAbandoned(): void {
    this.clearActiveRound();
  }

  // ── 派发（§3.4 dispatchRound）────────────────────────────────────

  /**
   * 同步检查段 + 占位（构造性单飞）：检查 throw 直达调用方（tool 错误范围——
   * async 函数内的 throw 会变 rejected promise，`void` 调用丢传导，故检查必须
   * 在同步段完成）；activeRunId 同步占位，dispatchRoundAsync 的 await 窗内
   * 重入被拒（单写者构造性保证的实现侧）。
   *
   * [U4 / §3.2.3 锚判据] 续回合锚检查从「无锚即拒」切换为锚可解析性分流：
   *   - pendingReopenSummary 非空（reviveOrThrow 翻边前已 markReopened 的 idle-message
   *     降级）：按 reopen 降级回合派发（resume:undefined + 摘要前缀），消费后即清；
   *   - 锚字段缺失（从未开跑，entry-born）：无历史可摘要——直接按全新 session 派发
   *     （resume:undefined），无世代推进（round/epoch 均为初始值）；
   *   - pi 锚字段在但不可解析（续回合 drain 窗口内 transcript 被删，极窄现实面）：同按
   *     全新 session 派发 + 摘要注入——**不**推进世代（markReopened CAS 仅收 idle，
   *     U2 原语契约领地外不可放宽；round 连续保持通知去重键单调，磁盘一致性由 run
   *     应答回填 writeBindingForRecord 保证）——世代推进仅 idle-message 触发的完整
   *     reopen 承担（偏差登记：续回合降级无 epoch/round 重置）；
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
    if (summaryPrefix !== undefined) freshSession = true; // reopen 降级回合 = fresh session
    if (!firstRound) {
      // [U6] 锚判据引擎中立化：transcriptAnchorOf 单点（pi = sessionFile / zcode =
      // engineHandle.sessionRef {sessionId,dbPath}）——zcode record 的 sessionFile
      // 恒 undefined，旧「sessionFile 缺失 = 从未开跑」判据会把有锚 zcode record
      // 误派 fresh session（丢 resume 通道）。
      const anchor = transcriptAnchorOf(record);
      if (summaryPrefix === undefined && anchor === undefined) {
        // [U4] 锚字段缺失（从未开跑）：全新 session 直派；无历史回合可摘要（binding
        // 只在首回合 run 后存在），不注入 reopen 摘要。
        freshSession = true;
      } else if (summaryPrefix === undefined && anchor?.engine === "pi" && !isAnchorResolvable(record)) {
        // [U4] 续回合窗口内 pi transcript 文件被回收：全新 session 直派 + 摘要注入。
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
      // 兜底窗内 close/cancel 抢先收尾 → 本回合作废（终态检查同构语义）。
      this.clearActiveRound();
      return;
    }
    // ①' [U5 / §3.2.5 worktree 续聊重建] 绑定丢失（跨重启 / 归档后 worktreeHandle
    //    恒 undefined）→ 自动重建（四失败形态处置与「原同步 throw 拒绝语义退役」的
    //    裁决依据见 rebuildWorktreeBinding 方法头；[metrics-gate cyclo 偿还 / 行为保持]
    //    判据与三失败形态处置逐字节等价提取）。返回 rejected = 形态③转失败回合末分流
    //    后本回合作废；返回 dispatch = 携带降级后的 freshSession/summaryPrefix 与形态②
    //    的用户可见提示前缀。
    const rebuild = await this.rebuildWorktreeBinding(firstRound, freshSession, summaryPrefix);
    if (rebuild.kind === "rejected") return;
    freshSession = rebuild.freshSession;
    summaryPrefix = rebuild.summaryPrefix;
    const worktreeNotice = rebuild.worktreeNotice;

    // [回合轴在途门 / §4 补强] :472 的重建 await 是终态门（:460）之后唯一的挂起点：
    // 窗口内 cancel/close 抢先收尾时 record 已离 running，而回合开始原语的判据不能是
    // status（首回合出生即 running、reopen 后仍是 idle 也要允许回合开始——store 侧无法
    // 单靠 status 判「已有在途回合」），继续走 markRoundStarted 会把已收尾的 record
    // 静默翻回 running：内存态与磁盘已落的 stopReason / `.state` 落定分叉。
    // 此处同步复查（本行到 markRoundStarted 之间无 await，同 tick 内不可被抢占，
    // 由结构本身保证）；处置与 :460 的终态门逐字同形。
    if (record.status !== "running") {
      this.clearActiveRound();
      return;
    }

    // ② 载荷组装：回合级 signal（record controller 级联 + 打断通道）。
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
    // 回合开始簿记收敛（[U2b 修复回合/D2] store.markRoundStarted：status=running 重申 +
    // 清上一回合 result——§5.4 isStreaming 公式要求 result undefined 才
    // 显示 streaming，不清则续轮流仍显示 waiting、spinner 无法恢复；迁移上报 entry
    // 落盘让 GUI 派生缓存失效、从 waiting 切回 spinner。U1 原语簿记为原三行现场写
    // 的超集，多出 notifyChange 刷新）。record 不在 store 内存的形态 = false 旁路
    // debug 留痕（生产链路 Continuation 绑定的 record 恒在册）。
    this.host.markRoundStarted(record);
    const concludeRound = (): void => {
      recordSignal.removeEventListener("abort", onRecordAbort);
    };
    // [S1 P1 修复②] 回合身份检查：run 应答回调（onSettled/onRejected/onAbandoned）
    // 到达时若 activeRunId 已不是本回合（cancel 废弃回合身份 / revive 后新回合已占位），
    // 即为迟到应答——整体丢弃（不簿记、不通知、不 drain、不误清新回合在途标记，
    // concludeRound 的 listener 清理仍先行——旧回合资源不留挂）。典型时序：cancel 的
    // 旧回合 run 要等 pi 停回合收敛（实测可达 15s）才返回，此间用户 message 已 revive
    // 并派发新回合，旧回合应答迟到到达时 status 检查已失守（revive 翻回 running）——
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
        // 多条聚合为一回合输入（§3.1：cancel 宽限窗内多条消息按序聚合）。
        // [U4] reopen 降级回合：摘要前缀在前 + 用户消息在后（buildReopenSummaryPrompt
        // 契约——「接续旧工作」框架先行，指令随后）。
        // [U5] worktree 重建形态②：干净基线提示前缀（patch 备份路径——子 agent 与
        // 用户双通道可见）。
        // 多条聚合为一回合输入（§3.1：cancel 宽限窗内多条消息按序聚合）。
        // [U4] reopen 降级回合：摘要前缀在前 + 用户消息在后（buildReopenSummaryPrompt
        // 契约——「接续旧工作」框架先行，指令随后）。
        // [U5] worktree 重建形态②：干净基线提示前缀（patch 备份路径——子 agent 与
        // 用户双通道可见）。
        task: this.composeRoundTask(worktreeNotice, summaryPrefix, msgs),
        // [U4 / §3.2.3] resume 锚点分流：freshSession（首回合 / 锚字段缺失 / reopen
        // 降级）→ undefined（引擎开新 session，新锚由 run 应答回填）；正常续回合 →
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
      // 主干同步段 throw（stream 创建 / 端口解析等）：转失败回合末分流（与 run reject
      // 同语义——record 回合结束落 idle 可续聊 [two-state-convergence U4/D3]，宿主经失败通知感知）。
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
  private reopenSummaryFor(record: RecordExecutionState): string {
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
   *    rebuilt      → handle 回填 record（后续回合/归档回收复用）；
   *    conflict     → 干净基线 handle 回填 + 原地续聊 + 用户可见提示（patch 备份路径
   *                   进本回合 prompt 前缀 + appendEntry——不降级 reopen）；
   *    degrade-reopen → 形态①（patch 丢失/分支不存在）→ 摘要注入全新 session 直派
   *                   （同 [U4] 续回合 transcript 丢失分支同构——不推进世代，
   *                   markReopened CAS 仅收 idle，偏差同族登记）；
   *    throw        → 形态③ IO 错响亮（转失败回合末分流——onRoundRejected，工具错误范围/
   *                   失败通知可见，不静默回落；返回 { kind: "rejected" }，调用方
   *                   本回合作废）。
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
        // 形态③：重建 IO 错（GitRunError/DirtyWorktreeError）——转失败回合末分流
        //（失败通知 + 恢复指引；record 回合结束落 idle 可续聊 [two-state-convergence U4/D3]）。
        this.clearActiveRound();
        this.onRoundRejected(err);
        return { kind: "rejected" };
      }
      if (rebuild.kind === "degrade-reopen") {
        return { kind: "dispatch", freshSession: true, summaryPrefix: this.reopenSummaryFor(record), worktreeNotice: undefined };
      }
      type MutableRecord = { -readonly [K in keyof RecordExecutionState]: RecordExecutionState[K] };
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
   * 回合 prompt 装配：[U4] reopen 降级摘要前缀在前 + 用户消息在后（「接续旧工作」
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
   * pi-workflow-run-resource-model] 起 workflow 成员续写回合共用同一构造，防两处漂移）。
   */
  private resumeAnchor(): ResumeAnchor {
    return resumeAnchorOf(this.record);
  }

  // ── 回合末分流（D7）────────────────────────────────────────────────

  /** 成功分支：回合结束记录（success）→ notifyGate 三元组门 → route（次序：route 晚于簿记）
   *  （v13.1 D1：closeAfterRound 归档消费已删——close 改忙时拒绝，无收尾回合归档）。 */
  private async settleRoundSuccess(outcome: AgentOutcome): Promise<void> {
    const record = this.record;
    await this.host.finalizeRoundOutcome(record, {
      kind: "success",
      content: outcome.content,
      // [§3.3.3/§3.3.1 P6] 收尾边沿事实（停因原值/重试计数/接管三态/usage 快照/
      // 观察性事实）随回合落定落盘——「正常收尾」派生判据的事实输入；被接管回合的
      // markRoundIdle handled 分支（stopReason 不写 + 结清 no_result + 通知接管
      // 分支）由此可达。
      ...settlementFactsOf(outcome),
    });
    // 成功通知：「门 → 直发」双闸（[v13.1 D1] closeAfterRound 挂起机制已删——
    // 归档只发生在 close 的立即路径（idle / 无在途执行 / force），本通知与归档无
    // 时序耦合；正文权威 = record.result = 本回合 content）。
    if (notifyGateAllowsDelivery(record)) {
      this.host.notifyComplete(record);
    }
  }

  /**
   * 失败/中断分支：lastError + 回合结束记录（failed——round 同样 +1，result = 前值 ??
   * 失败摘要）+ 失败通知（独立构造载荷——不经 route(record)：其正文恒读
   * record.result = 前值，直接复用会以旧正文冒充失败通知；正文 = 失败摘要 + 恢复
   * 指引，可达性迁移自 [T2-③/LC-1]）+ record 回合结束落 idle 可续聊（MF-6；
   * [two-state-convergence U4/D3] 翻边后 idle 即 resumable）。
   * 发前过 notifyGate 三元组门（[U5]：①归档静默——编排性关闭自动收起后迟到应答 /
   * ②放弃回合标记命中——cancel 中断回合防双发；检查是入口一次性判定，覆盖不了簿记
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
      return;
    }
    // [subagent-observability §3.3.7①] 失败回合应答 = 回合应答五分支通道：载荷带
    // status:"running" + lastRound 事实字段（failure/engineStopReason 已随回合结束记录
    // 落盘）→ buildRoundReplyContent 分支③按失败分类点拼 + 恢复指引构造正文。
    // 原载荷 status:"closed" 使五分支判定在本路径结构性不可达（旧式 error 文案）；
    // 仍走直投通道不经 route(record)——其正文读 record.result = 前值，直复用会以
    // 旧正文冒充失败通知。dedup key = id:epoch:round（与成功回合应答天然分离）。
    // error 字段 = 失败摘要原文（与回合结束记录 record-store-rounds 的 reason 落盘纪律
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
      // 摘要快照先于 markReopened（后者 round 归零——摘要须反映重开前的历史回合数）。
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
    // notifyGate 门误拦本回合通知：parent-new/parent-fork/cancelled 在拦截集）。
    // [U6/D4 回合开始清点族扩字段] stopReason 同步清（与 markRoundStartedImpl 同族——
    // isOccupied 终态判据 `running && stopReason === undefined` 要求在途期停因为空，
    // 旧展示位「上一回合为什么停」在回合运行期间保留的行为随清点族退役）。
    // reopen 归宿：markReopened 写的 stopReason='reopened' 展示位随之退役——重开
    // 信息由 reopen 摘要注入 prompt 体感承载（buildReopenSummaryPrompt），不再依赖
    // 展示位字段。settle 时由 markSettled/markRoundIdle 覆写新停因。
    record.closedReason = undefined;
    record.endedAt = undefined;
    record.stopReason = undefined;
    // revive 宿主侧：register（跨重启重建后不在内存的形态）+ 迁移上报（entry 落盘，
    // live/reload 视图同步）。
    this.host.reviveClosedRecord(record);
    // [U5] 寻回挂点在 onMessage 入口（独立于 revive 格——回合之间 running 的 archived
    // record 同样可达续聊，见 onMessage 头注）。
  }
}
