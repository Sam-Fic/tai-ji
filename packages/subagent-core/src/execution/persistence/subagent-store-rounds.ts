// src/execution/persistence/subagent-store-rounds.ts
//
// [H4 三轴拆分 / 回合簿记轴] SubagentStore 回合过程原语的实现体：
//   - appendEvent（事件追加，turns/eventLog/totalTokens 归约）；
//   - startRound（回合开始重置——字段①②⑤ + [U6/D4] stopReason 清点）；
//   - settleRound（回合末收尾簿记全集①-⑫——[two-state-convergence U4/D3] 回合结束翻边
//     写 idle + A-lite 回合结束磁盘写点 binding 快照（回合结束停因由 record-execution-idle 事件
//     帧承载）+ pending 结清发射点②
//     + [B2] 回合结束 manifest 派生视图——session-reader manifest 直读主路径的数据源）。
//     [subagent-observability u3 §3.3.3] 回合落定事实化：停因存引擎原值（事实优先，
//     迁移期回落旧推断值）+ 失败分类/接管三态/usage 事实快照 + 空正文语义；
//     [§3.3.6] pending 结清枚举新写入方（按回合结束事实产 completed/failed/no_result，
//     旧恒发字面量 "running" 退役）。
//   - adoptEngineDeath 已退役删除（[subagent-observability §3.3.3] 判定链事实化后
//     引擎死亡走正常回合结束——退出码非 0 → error 停因，纳管语义被正常回合结束吸收，
//     W4 死亡纳管态 running+stopReason='failed' 不再是可写形态）。
//
// 变化原因 = 「一回合会话的过程簿记」（回合开始重置 / 回合结束收尾 / 事件归约）——
// 回合语义演进（SP-5 升级链、回合落定事实化、U7 统计口径的回合结束快照）集中在此。
// binding settle 快照本体在终态原语轴（subagent-store-terminal.ts），本文件消费。
//
// [D7 写侧约束] 同终态轴：两个 manifest 物化面（回合结束派生视图
// writeDerivedManifest / bound 物化 materializeBoundManifest）均经 ctx 或写侧构造
// 参数注入，本文件零 R1 字面、零写函数 import（manifest-store 写函数调用字面只留
// subagent-store.ts——写侧检查 R1 的豁免清单）。依赖方向单向：rounds → {terminal, rebuild}，
// 不回 import store。

import { getLogger } from "../../core/logger.ts";

// [u2 reducer 单源 deep import] appendErrorFact = 回合失败事实写入记录单点（errors 只追加
// + lastError 派生刷新）——u3 把失败回合 settlement 收编进本通道（原直写 rec.lastError
// 绕过数组的写点删除，双写漂移防线）。
import { appendErrorFact } from "@zhushanwen/subagent-engine-sdk/journal-replay";
import type { FailureCause } from "@zhushanwen/subagent-engine-sdk";

import { updateFromEvent } from "./subagent-execution.ts";
import { zcodeAnchorBasePath } from "./state-marker.ts";
import { persistSettleSnapshot } from "./subagent-store-terminal.ts";
import { summarizeResultForJournal } from "./subagent-entry-write.ts";
import { zcodeRefOf } from "./subagent-store-rebuild.ts";
// [W1 / U2a] 事件文件写侧接线层（fold 缓存 + 写点幂等判定 + 物化编排）的依赖范围：
// u0 契约层原语（词表/fold/seq 单源）+ terminal 轴载荷构造 + manifest 物化写侧。
import * as fs from "node:fs";

import { SUBAGENT_RECORD_CUSTOM_TYPE } from "./subagent-entry.ts";
// [event-push-channel W-P1] journal 落盘事件出口：落盘提交点把新事件推给壳层
// reporter（select marker 通道带回执推送 runtime 派生视图）。
import { notifyJournalAppended } from "./journal-notify.ts";
import {
  abandonedRoundMarkToDiskMark,
  INITIAL_RECORD_EVENT_FOLD_STATE,
  applySubagentEvent,
  createSubagentEventStream,
  foldSubagentEvents,
  parseSubagentEventFileLine,
  subagentEventsPath,
} from "./subagent-events.ts";
import type {
  SubagentEventStream,
  SubagentEvent,
  SubagentEventInput,
  SubagentEventFoldState,
} from "./subagent-events.ts";
import {
  buildBoundEventPayload,
  buildCreatedEventPayload,
  buildSettledEventPayload,
  isBoundSignatureUnchanged,
  settledEntrySourceOf,
  toRegisteredEntryData,
  toSettledEntryData,
} from "./subagent-entry-write.ts";
import type { SubagentStopReason } from "../domain/subagent-types.ts";
import type { SettlementReason } from "../../shared/run-vocabulary.ts";
import { permanentSessionStatusMachine } from "../domain/subagent-status-machine.ts";
import type { SubagentState, SubagentRoundFacts } from "../domain/subagent-model.ts";
import type { AgentEvent } from "../assembly/types.ts";
import type { SubagentRoundSettlementOutcome } from "./subagent-finalize.ts";

const logger = getLogger("subagents");

/**
 * 回合原语实现的 store 通道（D7 写侧注入，同 TerminalCtx 口径——注入名避开
 * R1 七名）。records 传共享 Map 引用（与容器同一 Map，零拷贝——写入直达成
 * store 内存态，与原 this.records 访问同对象）。
 */
export interface RoundsCtx {
  /** 内存 record 表（SubagentStore.records 的共享引用）。 */
  records: Map<string, SubagentState>;
  /**
   * [B2 / 簿记⑫] 回合结束 manifest 派生视图写（subagent-store.ts 构造点绑定
   * writeManifestPersisted(derivedManifestRecord(recordToSubagent(rec)))）——回合结束留内存
   * idle 的 record 不经任何终态/回收写点，缺本写则 records/ 目录长期缺席该 record，
   * session-reader 的 manifest 直读主路径（zcode 定点直读 / pi isRecordManifest 扫描）
   * 永不命中。写的是派生视图（缓存性质，与 settleSession 的 manifest 落盘字节同源），
   * 重复写幂等无害。D7 写侧约束：本文件不 import manifest 写函数，落盘经本注入位。
   */
  writeDerivedManifest: (record: SubagentState) => void;
  /** pending-notifications 回合结束注销（发射点②；未注入时容器侧 no-op）。 */
  emitPendingUnregister: (id: string, status: string) => void;
  /**
   * [复活登记] 回合开始 pending:register 补发（reviveEpoch 申报；未注入时容器侧 no-op）。
   * 与 emitPendingUnregister 同点成对——回合开始在册、回合结束注销，复活续跑期间差集恒计入
   * 该 record（goal 防线判据）。首世登记已被 createRegisteredRecord 发射，listener 侧
   * 对「id 仍活跃」的复活申报去重（同世重复广播），故首回合不产生第二条 entry。
   */
  emitPendingReviveRegister: (record: SubagentState) => void;
  reportSessionTransition: (record: SubagentState) => void;
  /**
   * [W1 / D3 表行 3/4] record 事件追加注入位（startRound 的
   * record-execution-started 帧 / settleRound 的 record-execution-idle 帧——record 回合
   * 粒度事件进 journal 是 D5 增量裁决：`.state` sidecar 已退场，回合结束终局只由
   * 事件帧承载，不进则事实源缺回合终局一档）。幂等/落盘收在被调侧（容器
   * appendJournal 单点）。
   */
  appendJournalEvent: (record: SubagentState, input: SubagentEventInput) => void;
  notifyChange: () => void;
}

/**
 * 意图原语：事件追加（过程记录）。turns/eventLog/totalTokens 经 subagent-execution
 * 事件归约累积（字段⑧），随后 entry 变迁上报（best-effort——过程面可丢，重建由
 * 子 session 文件承接）。调用方按事件粒度决定调用频率（高频 delta 逐事件上报会
 * 放大 entry 写侧，编排粒度属调用方职责）。
 *
 * @returns false = id 不在内存（未注册/已回收）——事件丢弃并 debug 留痕。
 */
export function appendEventImpl(id: string, event: AgentEvent, ctx: RoundsCtx): boolean {
  const rec = ctx.records.get(id);
  if (rec === undefined) {
    logger.debug("[subagents] appendEvent: record not in memory (not registered)", {
      detail: { id, eventType: event.type },
    });
    return false;
  }
  updateFromEvent(rec, event);
  ctx.reportSessionTransition(rec);
  ctx.notifyChange();
  return true;
}

/**
 * 意图原语：回合开始重置（字段①②⑤ + [U6/D4 回合开始清点族扩字段] stopReason）。
 * status=running + result 清除 + stopReason 清除——§5.4 isStreaming 公式要求 result
 * undefined 才显示 streaming，不清则续轮流仍显示 waiting；[U6] isOccupied 终态判据
 * （`running && stopReason === undefined`）要求在途期 stopReason 必为空——回合结束写入
 * 的上回合停因（settleRoundImpl 簿记⑩）不清则第 2+ 回合在途 record 被确定性误排除
 * （A2 第二回合 spinner+badge+1 必挂）。代价裁决（two-state-convergence §3.1）：在途期
 * 上回合停因不可见（与「stopReason=上回合停因」语义的显式冲突裁决）。revive 格同步清
 * （conversation-continuation reviveOrThrow）与本清点同族。统一写点：Continuation
 * 派发主干 dispatchRoundAsync（chat-rounds ContinuationHost 接线——含首回合 / 续回合 /
 * 冷启动 resume 续回合，resume 编排已迁 Continuation）。
 *
 * [回合轴 CAS] 终态冻结门：endedAt 已设（真终态簿记已落——写点只有 markFinalized /
 * markCancelled / completeLegacyClosed 真终态族；settleRound 刻意不写本位，回合结束
 * 留内存 idle 可续聊）时回合开始 = 复活终态，fail-fast 抛错（对齐 settleRound A3
 * 断言）。全部合法解冻序列都在回合开始**前**清 endedAt——markResurrected →
 * resurrectClosed（idle→running 翻边并清终态位）、reviveOrThrow（tryEnterRunning
 * 后手动清 endedAt）——「先回合开始后解冻」的序列不存在，本门不拦 revive 链。
 *
 * [回合轴 CAS·无 running 在途门的判定依据] 与 settleRound 在途门（`status!==
 * running` 拒绝）的对偶差异：回合结束合法前提唯一（running），status 可作判据；回合开始
 * 合法前提横跨 running（首回合出生 / 续回合 tryEnterRunning 翻边后 / revive 清位后
 * ——三种来源与「在途双回合开始」的内存形态完全同形：running + stopReason/result/
 * endedAt 全 undefined）∪ idle（回合结束后直接回合开始 / reopen 后——markReopened 保持
 * idle 翻边归回合开始），且 onAbandoned→drain（acquire 被打断、无 run 产生、不终态化）
 * 的合法连续回合开始连事件流 fold 也同形（同 round 双 started 帧无 idle 帧）。原语层
 * 加「running 拒绝门」只能拒绝全部合法回合开始（误伤首回合/续回合/revive 主链）或写成
 * 永不触发的检查。双回合开始的生产防护在 Continuation 编排层构造性成立
 * （dispatchRoundGuarded 的 activeRunId 单飞窗 + 终态门 + 复查到回合开始之间无 await
 * 的同步段），本原语不设不可判定的门。
 *
 * @returns false = id 不在内存（debug 留痕，无副作用）。
 * @throws Error record 终态簿记已冻结（endedAt 已设——复活终态的调用即 bug，
 *         fail-fast，对齐 settleRound A3 断言；生产链经 voidRoundFinalChain
 *         承接为 error 留痕，不升格未处理拒绝）。
 */
export function startRoundImpl(id: string, ctx: RoundsCtx): boolean {
  const rec = ctx.records.get(id);
  if (rec === undefined) {
    logger.debug("[subagents] startRound: record not in memory", { detail: { id } });
    return false;
  }
  // [回合轴 CAS] 终态冻结门（判定依据见方法头）：endedAt 已设 = 真终态簿记已落，
  // 此刻回合开始即复活终态 = 调用方 bug。合法 revive 链经 resurrectClosed /
  // reviveOrThrow 在回合开始前清本位，不会触达本门。
  // [state-machine-infrastructure M2 机器管辖外登记] 本门是 throw 语义、endedAt
  // 不是 SubagentExecutionStatus 的函数（两态词表表达不了）——留原语层、先于机器判定执行
  //（false 与 throw 是两种拒绝形态，不折算混同，D6-M2 边界声明）。
  if (rec.endedAt !== undefined) {
    throw new Error(
      `startRound(${id}): terminal bookkeeping already frozen ` +
        `(status: ${rec.executionPhase}${rec.closedReason !== undefined ? `/${rec.closedReason}` : ""}, endedAt: ${rec.endedAt}) — ` +
        `round-start would resurrect a finalized record. ` +
        `Recovery: caller must gate on record.status before dispatching a round; revived records must clear endedAt via markResurrected/reviveOrThrow first.`,
    );
  }
  // [state-machine-infrastructure M2 迁移] 翻边判定走机器（round-started 双态可达，
  // 机器两行承载：idle 源 = 翻边执行 / running 源 = 幂等重申自环——被机器表外拒绝
  // 即行为漂移，续回合/首回合主链的回合开始簿记会静默失败）。两态词表内本判定结构性恒
  // ok，拒绝分支是 result 判别联合的类型收窄位，行为零变化。
  if (!permanentSessionStatusMachine.transition(rec.executionPhase, "round-started").ok) return false;
  rec.executionPhase = "running";
  rec.result = undefined;
  // [U6/D4 回合开始清点族扩字段] 上回合停因随回合开始清点——isOccupied 的 stopReason 子句
  // 依赖本清点（W4 死亡纳管态已随 adoptEngineDeath 写点退役删除——[subagent-
  // observability §3.3.3]，在途期 stopReason 恒 undefined）。rec.lastRound 事实快照
  // 不清（「上一回合怎么收尾」跨回合可见——lastRound 语义即最近一回合落定）。
  // [modeless 波1] 上回合失败 error 随回合开始清点（失败回合 settleRound 写入的镜像清除）。
  rec.stopReason = undefined;
  rec.error = undefined;
  // [W1 / D3 表行 3] record-execution-started 帧（resumeRound / reopen 后续回合——首回合经
  // created→bound 隐含，续回合显式写入；round = 将要跑的回合计数）。
  ctx.appendJournalEvent(rec, {
    type: "record-execution-started",
    ts: Date.now(),
    round: rec.roundIndex ?? 0,
    epoch: rec.reopenGeneration ?? 0,
  });
  // [subagent-observability §3.3.4] 回合开始 manifest 派生视图刷新——running 快照与在途
  // 回合一一对应（此前回合开始不写 manifest，续回合在途崩溃的快照停在上回合 idle，失联清点的
  // manifest 快照通道会漏判续回合在途形态）。写的是派生视图（缓存性质，幂等无害，
  // 同⑫口径）。回合结束写点（settleRound）刷 idle 与本写点成对。
  ctx.writeDerivedManifest(rec);
  // [复活登记] 回合开始补发（reviveEpoch 申报）——续回合 / revive 回合 / reopen 后首回合都在
  // 此进入「回合在飞」态，与簿记⑧的回合结束注销成对。listener 侧对「id 仍活跃」的复活
  // 申报去重（同世重复广播），首回合不产生第二条 entry。
  ctx.emitPendingReviveRegister(rec);
  ctx.reportSessionTransition(rec);
  ctx.notifyChange();
  return true;
}

/**
 * 意图原语：回合末收尾——**写 idle**（[two-state-convergence U4/D3] A-lite 桥接退役：
 * 「回合已收尾」回归 §3.2.2 事件表 `running --settle--> idle` 的单字段编码，对齐
 * settleSession（回合落定由 record-execution-idle 事件帧承载，`.state` 落定已退场）
 * /重建单规则。message 资资格核验已核验（设计 D3 + [modeless
 * 波1] SP-5 记录级升级门 canUpgradeToConversation 消亡）：资格 = 引擎能力轴
 * engineSupportsConversation（不查 status）；message 准入走 tryEnterRunning CAS
 * （idle→running）；onMessage 按 `status!=='running'` 分流进 revive 格——idle 形态
 * 本就是 revive 直通路径的设计输入）。簿记全集（①-⑫）：
 *   ① status 写 idle；② result 按 outcome 写入（成功=content / 失败=前值??
 *      失败摘要 + lastError）；③ round+1；④ closedReason 清除（[S10]）；⑤ resumable
 *      字段已退役（[U5/D4] idle 即 resumable——字段从 record/entry 契约整体删除，
 *      无簿记动作）；⑥ idleSince 已退役（30 天空闲回收判据锚，ADR-0081，无簿记动作）；
 *      ⑦ **`.alive` 保留**
 *      （D3a 跨回合延续——写权声明至 release 单出口[终态原语 settleOut]，回合结束
 *      record 随时续聊 spawn 写同一 sessionFile，删则回合后跨进程防御
 *      空窗）；⑧ pending 结清发射点②（进程已死，从活跃后代差集移除——经
 *      setPendingUnregister 注入，未注入时跳过；[§3.3.6] 结清枚举新写入方按回合结束
 *      事实产 completed/failed/no_result）；⑨ reportSessionTransition（entry
 *      携带新 round 与本回合 result）；
 *      ⑩ [subagent-observability §3.3.3 停因事实化] 回合结束停因（事实优先——引擎原值
 *      经派生展示词进旧展示位 completed/failed，迁移期双写；被接管回合不写）+ 回合落定
 *      事实快照 rec.lastRound（failure/promptDisposition/usage 等内存读侧权威源）；
 *      ⑪ [A-lite / U7] 回合结束磁盘写点（锚分派对齐 settleSession：
 *      pi 路径 sessionFile binding 快照 / zcode 路径锚键 binding 快照——`.state`
 *      落定已退场，回合结束停因由 record-execution-idle 事件帧承载；正常回合结束后宿主崩溃
 *      revive 水合 turns/tokens 不归零）；⑫ [B2] 回合结束 manifest 派生视图
 *      （ctx.writeDerivedManifest——session-reader manifest 直读主路径的数据源，
 *      idle 派生视图 = legacy "running" + executionStatus "idle"；缓存性质重复写
 *      幂等无害）。
 * worktree/通知等副作用编排留调用方。
 *
 * @param outcome 回合结束结果（kind 判别：success=content / 失败=reason）
 * @returns false = id 不在内存（debug 留痕，无副作用）或**在途门拒绝**（状态已非
 *          running——warn 留痕，零副作用；见下方 CAS 段）。
 * @throws Error record 终态簿记已冻结（endedAt 已设——复活终态的调用即 bug，
 *         fail-fast，对齐 settleRoundToIdle A3 断言）。
 */
/**
 * ② result 写入规则（settleRoundImpl 拆出，D7）：成功回合 = content 原样
 * （[subagent-observability §3.3.3 空正文语义] 空串 = 无文本输出（纯工具调用
 * 收尾），非异常不告警——旧 "(no output this round)" 占位制造随本语义废除）；
 * 失败回合 = 前值保真 ?? 失败摘要 + 失败事实写入记录（[u3 收编 u2 移交] 经 SDK
 * appendErrorFact 单点通道——errors 只追加 + lastError 派生刷新，不再直写
 * rec.lastError 绕过数组）。返回 nextResult（调用方写入 rec.result 并供 journal
 * 摘要锚消费）。
 */
function settleRoundResult(rec: SubagentState, outcome: SubagentRoundSettlementOutcome): string | undefined {
  if (outcome.kind === "failed") {
    appendErrorFact(rec, outcome.reason);
    // [modeless 波1] 失败回合同步写 rec.error（供派生视图/通知消费 outcome——
    // toNotifyRecord 的 deriveSettlementOutcome(closedReason, error) 判 failed；旧 one-shot
    // 路径经 finalizeFailed → completeLegacyClosed 写 error 的等价承接）。
    rec.error = outcome.reason;
    return rec.result ?? `round did not complete: ${outcome.reason}`;
  }
  // [modeless 波1 → u3 空正文语义] 成功回合正文原样透传（含空串——空 = 无文本输出，
  // 非异常；通知侧「本回合完成，无文本输出」文案分支归 §3.3.7 通知契约批次）。
  return outcome.content;
}

/**
 * ⑪ 回合结束磁盘写点（settleRoundImpl 拆出，[A-lite / U7 统计口径]）：锚分派对齐
 * settleSession 写法——pi 路径 sessionFile 快照 / zcode 路径 transcriptRef 派生锚键 /
 * 无锚 warn 留痕。正常回合结束后宿主崩溃 → markResurrected 的 revive 水合需 binding
 * 快照在场（turns/tokens 不归零，U7 目标在最常见形态成立）。`.state` 落定已退场：
 * 回合落定由 record-execution-idle 事件帧承载，终态权威 = 事件流折叠
 * （stateMarkerFromFold），本写点只写 binding 快照。U4 翻边后回合收尾形态内存侧与
 * 磁盘侧同词（重建单规则「一律 idle」不再有桥接例外）。
 * best-effort 语义同 settleSession（失败 warn 留痕不抛——内存态已收尾，磁盘侧滞后由
 * 下次收尾/接管补写）。
 */
function persistRoundSettleDiskFace(rec: SubagentState, id: string): void {
  const zcodeAnchor = rec.sessionFile === undefined ? zcodeRefOf(rec) : undefined;
  if (rec.sessionFile !== undefined) {
    // `.state` 回合落定已退场（③）：回合结束停因由 record-execution-idle 事件承载，读侧从折叠取。
    persistSettleSnapshot(rec.sessionFile, rec);
  } else if (zcodeAnchor !== undefined) {
    // zcode 路径（无 pi 文件锚是常态形态非异常，不 warn——对齐 settleSession）：
    // 快照/落定承载 = transcriptRef 派生锚键；`.state` 无文件锚不写。
    persistSettleSnapshot(zcodeAnchorBasePath(zcodeAnchor), rec, zcodeAnchor);
  } else {
    logger.warn("[subagents] settleRound: no sessionFile anchor, binding snapshot skipped", {
      detail: { id },
    });
  }
}

/** 失败分类读取（判别联合收窄——failure 只在 failed 成员上，in 守卫窄化）。 */
function failureOf(outcome: SubagentRoundSettlementOutcome): FailureCause | undefined {
  return "failure" in outcome ? outcome.failure : undefined;
}

/**
 * [subagent-observability §3.3.3 停因事实化] 回合结束停因写入值（内存展示位 rec.stopReason
 * 与 record-execution-idle 帧 stopReason 同源）：
 *   - 被接管回合（promptDisposition=handled）→ undefined（引擎未执行无停因，且
 *     「正常收尾」派生判据要求引擎停因 stop——本形态构造性不满足）；
 *   - 引擎停因事实在场 → 写引擎原值（stop/error/aborted——停因只存事实，
 *     ROUND_TERMINAL_STOP_REASONS 为回合结束写入值域）；
 *   - 事实缺席（旧引擎无停因上报）→ 回落旧推断值（failed 回合=failed / 其余=
 *     completed，LEGACY_INFERRED_STOP_REASONS）——迁移期回落，退役条件 =
 *     §3.4 迁移完删旧值（同批删 LEGACY_INFERRED_STOP_REASONS 成员与回落分支）。
 */
function roundStopReasonOf(outcome: SubagentRoundSettlementOutcome): SubagentStopReason | undefined {
  if (outcome.promptDisposition === "handled") return undefined;
  if (outcome.engineStopReason !== undefined) return outcome.engineStopReason;
  return outcome.kind === "failed" ? "failed" : "completed";
}

/**
 * [subagent-observability §3.3.6 结清解析] pending 结清 reason（与回合结束展示位同源的
 * 事实优先级，防「展示词落 failed、结清落 completed」的分裂）：
 *   handled → no_result；failure.class=user → cancelled（用户中止非失败，§3.3.1
 *   三源判别取消支）；其余 failure 在场 → failed；引擎停因 error/aborted（无失败
 *   分类的异常中止）→ failed；回落按 kind（failed 回合=failed / 成功=completed）。
 */
function roundSettlementReasonOf(outcome: SubagentRoundSettlementOutcome): SettlementReason {
  if (outcome.promptDisposition === "handled") return "no_result";
  const failure = failureOf(outcome);
  if (failure?.class === "user") return "cancelled";
  if (failure !== undefined) return "failed";
  if (outcome.engineStopReason === "error" || outcome.engineStopReason === "aborted") return "failed";
  return outcome.kind === "failed" ? "failed" : "completed";
}

/** 回合落定事实快照组装（SubagentState.lastRound 载体——只收事实字段，缺省不落键）。
 *  turns = 落定时点的累计回合数（调用方传 rec.turnCount 定格——live 计数器在下一回合
 *  会推进，落定值只能随落定快照）；settledAt = 落定时点（settleRoundImpl 一次取值，
 *  与 record-execution-idle 帧 ts 同值单源）。 */
function roundFactsOf(
  outcome: SubagentRoundSettlementOutcome,
  turns: number,
  settledAt: number,
): SubagentRoundFacts | undefined {
  const failure = failureOf(outcome);
  const facts: SubagentRoundFacts = {
    ...(outcome.engineStopReason !== undefined ? { engineStopReason: outcome.engineStopReason } : {}),
    ...(failure !== undefined ? { failure } : {}),
    ...(outcome.promptDisposition !== undefined ? { promptDisposition: outcome.promptDisposition } : {}),
    turns,
    settledAt,
    ...(outcome.usage !== undefined ? { usage: outcome.usage } : {}),
    ...(outcome.retryAttempts !== undefined ? { retryAttempts: outcome.retryAttempts } : {}),
    ...(outcome.observations !== undefined ? { observations: outcome.observations } : {}),
    ...(outcome.stderrTeePath !== undefined ? { stderrTeePath: outcome.stderrTeePath } : {}),
  };
  return Object.keys(facts).length > 0 ? facts : undefined;
}

/**
 * [W1 / D3 表行 4] record-execution-idle 帧载荷组装（settleRoundImpl 拆出）：回合落定
 * ——停因（引擎原值优先 + 迁移期回落，与内存展示位同源见 roundStopReasonOf；事实
 * 字段 engineStopReason/failure/promptDisposition/usage/retryAttempts/observations
 * 并行产出，§3.4）+ 回合统计快照 + result 摘要锚 + 失败原因原文；`.state` sidecar 已
 * 退场，本事件帧是回合落定的唯一承载。
 * 摘要锚与 record-settled 同款截断（summarizeResultForJournal 单源）——承接 v1 回合结束
 * result 显示信号（U8b），本回合 rec.result 已在②定稿。error 原文锚（W1 终态同步
 * F2-2 裁决）：失败回合承载 outcome.reason——v1 rec.error 显示信号的 journal 承接；
 * 成功回合缺席。「回合开始清残留死因」的派生视图侧语义由供源分流保证（round-started 后
 * lastEvent 非 round-idle，本值不透传）。
 */
function buildRoundIdleEvent(
  rec: SubagentState,
  stopReason: SubagentStopReason | undefined,
  nextResult: string | undefined,
  outcome: SubagentRoundSettlementOutcome,
  settledAt: number,
): Extract<SubagentEventInput, { type: "record-execution-idle" }> {
  return {
    type: "record-execution-idle",
    // 落定时点（settleRoundImpl 一次取值，与内存 lastRound.settledAt 同值单源——
    // 同一落定事实不产两份时间）。
    ts: settledAt,
    // 回合结束时点的累计回合数（[② 读侧换源] ——revive 水合 round 的折叠源，原 binding
    // round 快照的承载接替；③ increment 已在上方法簿记③完成）。
    round: rec.roundIndex ?? 0,
    // [u3 §3.3.3] 停因展示位（引擎原值优先 / 迁移期回落，被接管回合无停因不落键——
    // 同 roundStopReasonOf）+ 事实字段并行产出。
    ...(stopReason !== undefined ? { stopReason } : {}),
    ...(outcome.engineStopReason !== undefined ? { engineStopReason: outcome.engineStopReason } : {}),
    ...(failureOf(outcome) !== undefined ? { failure: failureOf(outcome) } : {}),
    ...(outcome.promptDisposition !== undefined ? { promptDisposition: outcome.promptDisposition } : {}),
    ...(outcome.usage !== undefined ? { usage: outcome.usage } : {}),
    ...(outcome.retryAttempts !== undefined ? { retryAttempts: outcome.retryAttempts } : {}),
    ...(outcome.observations !== undefined ? { observations: outcome.observations } : {}),
    // [§3.3.6 evidence 取证指针] 失败回合的引擎诊断 tee 路径随落定帧落盘（仅诊断引用
    // ——文件受引擎侧轮转清理管辖，读侧不假设其永存）。
    ...(outcome.stderrTeePath !== undefined ? { stderrTeePath: outcome.stderrTeePath } : {}),
    turns: rec.turnCount,
    totalTokens: rec.totalTokens,
    resultSummary: summarizeResultForJournal(nextResult),
    error: outcome.kind === "failed" ? outcome.reason : undefined,
    // 事件流自承载绑定侧独有字段（.record-binding 退场的前置）：回合被弃置的标记。
    // [B5 泛词消歧 A7] 内存 mark（reopenGeneration）→ 事件帧磁盘形状（冻结键 epoch）。
    ...(rec.lastAbandonedRound !== undefined
      ? { lastAbandonedRound: abandonedRoundMarkToDiskMark(rec.lastAbandonedRound) }
      : {}),
  };
}

export function settleRoundImpl(id: string, outcome: SubagentRoundSettlementOutcome, ctx: RoundsCtx): boolean {
  const rec = ctx.records.get(id);
  if (rec === undefined) {
    logger.debug("[subagents] settleRound: record not in memory", { detail: { id } });
    return false;
  }
  if (rec.endedAt !== undefined) {
    // [state-machine-infrastructure M2 机器管辖外登记] 终态冻结门是 throw 语义、
    // endedAt 不是 SubagentExecutionStatus 的函数——留原语层、先于机器判定执行（同
    // startRoundImpl 门，D6-M2 边界声明）。
    throw new Error(
      `settleRound(${id}): terminal bookkeeping already frozen ` +
        `(status: ${rec.executionPhase}${rec.closedReason !== undefined ? `/${rec.closedReason}` : ""}, endedAt: ${rec.endedAt}) — ` +
        `round-idle finalization would resurrect a finalized record. ` +
        `Recovery: caller must gate on record.status === "running" before settling a round.`,
    );
  }
  // [回合轴 CAS] 在途门：只在「在途（running）」时允许回合结束。此前唯一保护是上面的
  // endedAt 终态冻结检查——cancel（settleSession 有意不写 endedAt）或迟到应答把 record
  // 收成 idle 后再回合结束，会静默多推一回合：round 二次递增 + binding 快照被覆写 +
  // 多写一条 record-execution-idle 事件行（事件流事实源被污染）。三类生产调用链
  // （settleOneShotRound / finalizeFailed / chat 域 onRunSettled）均在 running 门下，
  // 本段为原语级兜底（chat 域的门与回合结束之间隔着 settleRoundXxx 的 await 边界）。
  // [state-machine-infrastructure M2 迁移] 在途门判定走机器（round-idle：仅 running
  // 源合法）。拒绝语义对齐 markReopened / settleSession：warn 留痕 + 返回 false，不抛
  // 错——调用链是 `void settleRoundXxx(...)` 的断头 promise 形式，抛错会升级为无人接
  // 的 promise 拒绝（而不是被上层的 status 门接住）。
  if (!permanentSessionStatusMachine.transition(rec.executionPhase, "round-idle").ok) {
    logger.warn("[subagents] settleRound: CAS rejected (record not running)", {
      detail: { id, status: rec.executionPhase, stopReason: rec.stopReason },
    });
    return false;
  }
  rec.result = settleRoundResult(rec, outcome);
  // ①③④：回合结束翻边 idle（[two-state-convergence U4/D3] 收尾权威词）+ 回合推进 +
  // 清残留死因；⑥ idleSince 已退役（30 天空闲回收判据锚，ADR-0081）。resumable 字段已
  // 退役（[U5/D4]，见方法头⑤）。
  rec.executionPhase = "idle";
  rec.closedReason = undefined;
  rec.roundIndex = (rec.roundIndex ?? 0) + 1;
  // ⑩ [subagent-observability §3.3.3 停因事实化] 回合结束停因：停因只存事实——引擎原值
  // 直接写入（见 roundStopReasonOf；被接管回合无停因不写；旧引擎无事实回落派生展示词，
  // 迁移期回落）。status 已翻 idle（U4 翻边）；中断族走 settleSession interrupted 族不经
  // 本原语，值域无冲突。endedAt 内存位不写（终态冻结信号，写了会击穿方法头 A3 断言
  // ——同 record 跨回合结束第二次即抛错；对齐 settleSession「非终态不写 endedAt」先例），
  // 落定时间戳进 lastRound.settledAt（与磁盘帧 ts 同值单源——不进 endedAt 终态语义）。
  // 回合落定事实快照随⑩同点写入（内存读侧权威源，下回合开始
  // 不清——「上一回合怎么收尾」跨回合可见）。
  rec.stopReason = roundStopReasonOf(outcome);
  const settledAt = Date.now();
  rec.lastRound = roundFactsOf(outcome, rec.turnCount, settledAt);
  persistRoundSettleDiskFace(rec, id);
  // ⑦ `.alive` 保留——无删除动作（D3a 跨回合延续，见方法头）。
  // ⑧ pending 结清发射点②（已接线 SubagentService 装配点；未注入时跳过——纯内存
  // 测试形态 no-op）。[subagent-observability §3.3.6 结清枚举新写入方] 按回合结束事实产
  // SettlementReason 字面量（事实优先级见 roundSettlementReasonOf）：failed = 回合失败
  // 结清（含预算/超时回合失败）/ cancelled = 用户中止 / completed = 回合正常收尾兑现 /
  // no_result = 被接管（引擎未执行无果——细因经回合落定 promptDisposition 披露）。旧恒
  // 发字面量 "running"（词表外，mapReasonToStatus 历史直落 completed 的 fail-open 形态）
  // 随本写入方退役——映射侧显式映射兜底由 u1 落地（pending-entries REASON_STATUS_MAP
  // running → completed）。
  ctx.emitPendingUnregister(id, roundSettlementReasonOf(outcome));
  // ⑨ entry 上报（best-effort 过程面）→ [W1 / D2 停写写点] reportSessionTransition
  // 不再落 v1 快照 entry，只做引擎域回填感知（record-bound 帧）。
  ctx.reportSessionTransition(rec);
  ctx.appendJournalEvent(rec, buildRoundIdleEvent(rec, rec.stopReason, rec.result, outcome, settledAt));
  // ⑫ [B2] 回合结束 manifest 派生视图（session-reader manifest 直读主路径的数据源）：
  // 回合结束 record 留内存 idle（U4 翻边），不经任何终态/回收写点——缺本写则 records/
  // 目录长期缺席该 record，外部直读只能落 entry 慢兜底。写的是派生视图（缓存性质，
  // 与 settleSession 的 manifest 落盘字节同源），跨回合重复写幂等无害。
  ctx.writeDerivedManifest(rec);
  ctx.notifyChange();
  return true;
}

// [subagent-observability §3.3.3] adoptEngineDeathImpl 已随判定事实化退役删除
// （原实现：引擎死亡收养 error/result/stopReason='failed' 三写——W4 死亡纳管态
// running+stopReason='failed' 的唯一写点）。退役语义：判定链修复（u1 §3.3.1）后引擎
// 死亡走正常回合结束（退出码非 0 → error 停因），纳管语义被吸收，failed 不再是回合结束
// 存储值（LEGACY_INFERRED_STOP_REASONS 迁移位仅供历史帧解析）。生产调用点已随
// adopt 派发链先行退役（现仅测试直调可达）——本删除与两测试锚
// （subagent-store-intent-api.test.ts adoptEngineDeath describe / run-orchestration-
// write-lease.test.ts 用例 2/5 退役语义锚）同批清理（设计「删旧值撞类型错/测试红时
// 有既定归宿」）。


// ============================================================
// [W1 / U2a] SubagentEventsWriteFace——record 事件文件写侧接线层
// ============================================================
//
// 为什么在本文件：事件写入的调用点主体 = RoundsCtx/TerminalCtx 注入位（回合粒度
// 帧 / reopened / settled 均经轴文件 ctx 写入）——face 是这些注入位的共享写侧
// 基础设施，与回合簿记同文件聚合（容器经薄转发消费，见 subagent-store.ts 各写点）。
//
// 同步性设计（写点是同步方法，pi 工具 handler 同步链直调）：
// - foldOf **同步**返回——缓存 miss 时 readFileSync 全量 fold 装载（u0 scan 的
//   async 形态面向 U3 tail 消费；写点判定链需要同步值，此处用导出的
//   parseSubagentEventFileLine + foldSubagentEvents 组合同义装载，行解析与
//   fold 语义单源复用，不重复实现）；
// - append 走 u0 原语（createSubagentEventStream——seq 分配权与头行契约单点），
//   fire-and-forget 但落盘同步完成（appendFileSync 在调用回合内执行）；缓存增量
//   推进同步预推进 + then 校验（见 appendEvent）。
// - 写失败（fs 错）响亮 error 日志——事件文件是唯一事实源，静默丢失不可接受；
//   主流程不中断（同步写点无重抛通道，缓存回滚 = 状态如实滞后，下次全量装载自愈）。

const faceLogger = getLogger("subagents");

export class SubagentEventsWriteFace {
  private readonly journal: SubagentEventStream;
  /** id → fold 当前态（写点幂等判定与 append 增量推进的单点状态；dispose/revive
   *  由容器调 resetFoldCache 重置——事件文件可能已被外部/清理通道改变）。 */
  private readonly foldCache = new Map<string, SubagentEventFoldState>();

  constructor(
    /** recordsDir 晚绑定取值（与 manifest 同目录——mainSessionId 树内分区，宿主
     *  进程 initSession 后才定位；fold/append 时点现取）。 */
    private readonly getRecordsDir: () => string,
    /** 主 session 条目上报通道（v2 两条款经 pi appendEntry 落主 session——D1）。 */
    private readonly appendEntry: (customType: string, data: unknown) => void,
    /** bound manifest 物化写侧（D2 决策 9）——subagent-store.ts 构造点绑定
     *  materializeBoundRecordManifest(recordsDir, derivedManifestRecord(recordToSubagent(rec)))。
     *  经构造参数注入的理由同 RoundsCtx 的 writeDerivedManifest：manifest 写函数调用
     *  字面只留 subagent-store.ts（R1 豁免清单），本文件不 import 写函数。 */
    private readonly materializeBoundManifest: (record: SubagentState) => void,
  ) {
    this.journal = createSubagentEventStream(this.getRecordsDir);
  }

  // ── fold 读侧 ─────────────────────────────────────────────

  /** 同步 fold（缓存 miss → 文件全量装载；文件缺 ENOENT = 空 journal 态）。 */
  foldOf(id: string): SubagentEventFoldState {
    const hit = this.foldCache.get(id);
    if (hit !== undefined) return hit;
    let content: string;
    try {
      content = fs.readFileSync(subagentEventsPath(this.getRecordsDir(), id), "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        faceLogger.warn("[subagents] record event journal read failed (treated as empty)", { detail: { id, error: err instanceof Error ? err.message : String(err) } });
      }
      this.foldCache.set(id, INITIAL_RECORD_EVENT_FOLD_STATE);
      return INITIAL_RECORD_EVENT_FOLD_STATE;
    }
    const events: SubagentEvent[] = [];
    for (const line of content.split("\n")) {
      const event = parseSubagentEventFileLine(line);
      if (event !== undefined) events.push(event); // 空行/头行/坏行跳过（u0 行解析器内消化）
    }
    const state = foldSubagentEvents(events);
    this.foldCache.set(id, state);
    return state;
  }

  /** dispose / revive 后的缓存复位（事件文件可能已被改变，按需重装载）。 */
  resetFoldCache(): void {
    this.foldCache.clear();
  }

  // ── 写点（幂等判定在 face，容器零判定逻辑）────────────────

  /**
   * register 写点（D3 表行 1）：record-created 帧（唯一事实写）+ v2 注册条目
   * （身份与锚点）。幂等：事件文件已有创建帧（revive / 重启后重注册）时跳过
   * 两面——事件文件是「已注册」的判定权威。
   * [U5] 首帧 = 身份写入，不经 appendEvent（其 .catch 只 log 不 rethrow = 过程面
   * 「可丢」语义）——直写 journal，失败原样抛出：首帧落盘失败 = record 身份未立，
   * 上层（register → createRegisteredRecord → 派发链）必须响亮失败（零内存登记、
   * 零引擎 spawn），不可静默降级为「内存有 / 磁盘无」。落盘成功后才推进派生面
   * （推送 / foldCache / v2 entry——失败路径零推进，缓存不得持有幽灵事件）。
   */
  async syncCreation(record: SubagentState): Promise<void> {
    if (this.foldOf(record.id).identity !== undefined) return;
    const full = await this.journal.append(record.id, buildCreatedEventPayload(record));
    // [event-push-channel W-P1] 落盘提交点推送（与 appendEvent 的 then 段同语义）。
    notifyJournalAppended("record", record.id, [full]);
    this.foldCache.set(record.id, applySubagentEvent(this.foldOf(record.id), full));
    this.appendEntry(SUBAGENT_RECORD_CUSTOM_TYPE, toRegisteredEntryData(record));
  }

  /**
   * reportSessionTransition 写点（D2 停写写点的接替面 / D3 表行 2）：引擎域
   * （sessionFile/engine/engineHandle）相对已写入 bound 帧变化时落 record-bound
   * 帧（spawn 回填）+ bound manifest 物化一次（D2 决策 9：zcode 运行窗口锚定；
   * 锚定就绪检查与写失败降级在 materializeBoundRecordManifest）。引擎域未变
   * （高频 turns 归约后的过渡调用）时零写入。
   */
  syncBoundEvent(record: SubagentState): void {
    const { sessionFile, engine, engineHandle } = record;
    // 全缺 = spawn 未回填（无锚可写入）：零写入（transition 的过程面消费到此为止）。
    if (sessionFile === undefined && engineHandle === undefined && engine === undefined) return;
    if (isBoundSignatureUnchanged(this.foldOf(record.id).bound, sessionFile, engine, engineHandle)) {
      return; // 引擎域签名未变：零追加（事件流不随过程调用放大）
    }
    this.appendEvent(record.id, buildBoundEventPayload(record));
    // bound manifest 物化（与回合结束记录⑫同款派生视图——manifest 是物化派生视图不是
    // 条目；检查（pi 子文件存在性 / zcode 零探查）与写失败降级在被调函数内）。
    // 经构造参数注入调用（本文件不 import manifest 写函数，见构造函数注释）。
    this.materializeBoundManifest(record);
  }

  /**
   * 终局写点（D3 表行 5；settleSession 与 archive 真终局共用注入位）：record-settled
   * 帧 + v2 终态条目（终态条目是 result 全文的唯一落点——事件行只存摘要锚）。
   * 幂等：fold 已 settled 即跳过两面（archive 真终局在 settleSession 之后的重复
   * 终局写点不再追加）。
   */
  settleViaJournal(record: SubagentState, endedAt: number): void {
    if (this.foldOf(record.id).settled !== undefined) return;
    this.appendEvent(record.id, buildSettledEventPayload(record, endedAt));
    this.appendEntry(SUBAGENT_RECORD_CUSTOM_TYPE, toSettledEntryData(settledEntrySourceOf(record), endedAt));
  }

  /** 通用事件追加注入位（round-started / round-idle / reopened / 收编 settled——
   *  轴文件 ctx 注入与容器收编入口共用；幂等判定由调用方先行）。 */
  appendJournal(id: string, input: SubagentEventInput): void {
    this.appendEvent(id, input);
  }

  /**
   * append 单点（同步预推进 + 落盘校验双层）：
   * - **同步预推进**：seq 预测 = 缓存水位 + 1，立即应用进缓存。必须同步：写点是
   *   同步方法，同一调用链中下一个写点的幂等判定（foldOf）在本调用返回前执行——
   *   缓存等微任务推进会读到滞后态（实测：回合轴 startRound →
   *   reportSessionTransition 链中 bound 帧被重复写入）。
   * - **then 校验**：断层（full.seq > 水位+1）= 外部写入，作废缓存重装载；恰落后
   *   一格 = 按落盘真值补齐；≤ 水位 = 缓存已含或已领先（同步段连续 append 正常态）。
   * - fs 错误响亮 error（唯一事实源写失败不可静默），缓存回滚（预推进撤销——
   *   落盘未发生，缓存不得持有幽灵事件）。
   */
  private appendEvent(id: string, input: SubagentEventInput): Promise<void> {
    const cur = this.foldOf(id);
    const predicted = { ...input, seq: cur.lastSeq + 1 } as SubagentEvent;
    this.foldCache.set(id, applySubagentEvent(cur, predicted));
    return this.journal
      .append(id, input)
      .then((full) => {
        // [event-push-channel W-P1] 落盘提交点推送：推送语义与事实源同点（推的就是
        // 刚落盘的行）。fire-and-forget（出口回调内部自行合并缓冲），失败不反噬落盘
        // 主链——完整性由消费方 seq 缺口补读收敛。
        notifyJournalAppended("record", id, [full]);
        const now = this.foldCache.get(id);
        if (now === undefined || full.seq <= now.lastSeq) return; // 并发清理 / 缓存已含或已领先（连续 append 正常态）
        if (full.seq > now.lastSeq + 1) {
          this.foldCache.delete(id); // 断层：外部写入——作废缓存，下次如实重装载
          return;
        }
        this.foldCache.set(id, applySubagentEvent(now, full)); // 恰落后一格：按落盘真值补齐
      })
      .catch((err: unknown) => {
        this.foldCache.delete(id);
        faceLogger.error(
          `[subagents] record event journal append failed (id=${id}, type=${String(input.type)}) — fact source write lost: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
  }
}
