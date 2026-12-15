// src/execution/persistence/finalize-record.ts
//
// 时序收尾逻辑（从 subagent-service.ts 提取，降低主文件行数 < 1000 上限）。
//
// [U2a / §3.1 意图 API 迁移] 终态持久化原语（entry/archive + manifest + .alive 删）
// 归属 store.markFinalized / markCancelled——本文件降级为**副作用编排层**
// （collectPatch / completeLegacyClosed / worktree cleanup / pending 注销① / onFinalized 钩子，
// §3.1 副作用归属边界）。文件布局知识（写哪个文件、什么顺序）不再散落此处：D8 v7 写序
//（binding 快照 → archive/manifest → .alive 删；磁盘落定由 record-settled 帧承载）由
// store 内部单点保证。
//
// [Critical #1 / PR #85 精神保持] manifest 写失败响亮上报不阻断（logger.error +
// subagent:manifest-write-failed entry，§3.4 manifest 面）不得跳过 worktree
// cleanup——磁盘满/权限错时 worktree 泄漏比索引缺失严重；收编/孤儿恢复终态化承接
// 磁盘终态判定（§3.4）。
//
// B9 兜底：completeLegacyClosed/终态原语抛错→后续 cleanup 仍执行。

import * as fs from "node:fs";
import * as path from "node:path";

import { getLogger } from "../../core/logger.ts";

import { bestEffort, bestEffortPiCall } from "../assembly/best-effort.ts";
// [subagent-observability u3] 回合结束事实字段类型（FailureCause 权威 = SDK 协议词表家址；
// ROUND_TERMINAL_STOP_REASONS = 回合结束停因写入值域锚）。
import { ROUND_TERMINAL_STOP_REASONS } from "../domain/record-types.ts";
import type { FailureCause } from "@zhushanwen/subagent-engine-sdk";
import type { AgentUsageTotal } from "@zhushanwen/subagent-engine-sdk";
import { completeLegacyClosed } from "./execution-record.ts";
import type { ModelConfigService } from "../assembly/model-config-service.ts";
import type { SubagentRecordStore } from "./record-store.ts";
import { readIdentityHeader, readIdentityTail } from "./session-reconstructor.ts";
import type { SubagentClosedReason } from "../domain/record-types.ts";
import type { SubagentSessionResult, SubagentSession } from "../domain/record-model.ts";
import type { WorktreeManager } from "../worktree/worktree-manager.ts";
import { collectWorktreePatch } from "../worktree/worktree-patch-collection.ts";

const logger = getLogger("subagents");

/** doFinalizeRecord 的依赖（从 SubagentService 注入，避免 this 绑定 + 解耦可测试）。 */
export interface FinalizeDeps {
  worktreeManager: WorktreeManager;
  store: SubagentRecordStore;
  modelService: ModelConfigService;
  /** Pi ExtensionAPI（终态写失败的响亮 entry 上报）。null 在 dispose 后。 */
  pi: { appendEntry?: (type: string, data: unknown) => void } | null;
  /** pending-notifications 终态注销（绑定 pi.events.emit，由调用方闭包提供）。 */
  emitUnregister(id: string, status: string): void;
  /**
   * [F-5 修复] record 终态化的宿主侧收尾钩子（subagentId；best-effort，抛错由调用方
   * 在闭包内自行兜底）。[永久会话模型] 现行调用点（recordLifecycle.finalizeRecord →
   * doFinalizeRecord 的全部生产入口）：workflow-origin D7 例外族（settleOneShotRound
   * 成功/失败/abort 终态化 + finalizeFailed / finalizeAborted 的 workflow 分支）——
   * 旧「监督器放弃（finalizeClosed）」支已随回合活性监督器整机清退删除。旧
   * finalizeEngineOutcome 兜底（引擎死亡不可接管
   * 形态的终态化）已删——引擎死亡现走 Continuation 失败分支收尾（settleRoundFailed，
   * idle 可恢复不终态化），不经本钩子。旧「全部 closed 终态必经路径」口径已失效：tool-origin 回合结束走
   * settle/settleRound 不终态化（万物可续 G1），close = 收尾落定（consumePendingArchive）、
   * dispose = settle + 自动收尾，均不经本钩子。收尾面现 = Continuation 实例清理
   *（onRecordFinalizedCleanup 汇聚点；[H1 U6] 旧 chat 回合路由注销侧已随 interact 面退役）。
   * finalizeRoundToIdle 不经本钩子（回 idle 非终态，续聊仍需容器）。
   */
  onFinalized?: (subagentId: string) => void;
  /**
   * [T1/PS-9] subagent sessionDir（getSubagentSessionDir(agentDir, rootCwd)，调用方注入）。
   *
   * record.sessionFile 缺失（RC-1 握手失败 + LC-4 反查也未命中的残余形态）时用于磁盘
   * 反查：按 identity（record.id）扫目录找真实 session 文件，作为终态原语
   * （store.markFinalized/markCancelled 的 binding 快照/manifest/.alive 面）的锚点依据——
   * 消除「sessionFile 缺失 → 终态原因丢失 + alive marker 残留」。undefined = 调用方
   * 无法提供（反查跳过，行为退回修复前）。
   */
  sessionDir?: string;
  // [review 修复] 已删除 redeliverPending 回调（MF-1 消费确认制补投）：pendingMessages
  // 三段消费链随 deliverToRunning 一并移除（无生产调用方，死机制）。
}

/**
 * [T1/PS-9] 按 record 身份在 sessionDir 反查 session 文件（record.sessionFile 缺失时用）。
 *
 * 匹配依据：session JSONL 的 identity custom entry 携带 record id（子进程 session_start
 * hook 写入），探测函数与 SubagentRecordStore 列表扫描同源（readIdentityHeader 头部 64KB →
 * readIdentityTail 尾部 64KB；续聊场景 identity 靠尾）。readIdentityAnywhere 需全文读，
 * 本反查是收尾路径的 best-effort，不做。
 *
 * @returns 匹配到的 session 文件绝对路径；目录不可读 / 无匹配返回 undefined（不抛）。
 */
function findSessionFileByRecordIdentity(
  sessionDir: string,
  subagentId: string,
): string | undefined {
  let names: string[];
  try {
    names = fs.readdirSync(sessionDir);
  } catch {
    return undefined; // 目录缺失/不可读 → 反查跳过，行为退回无反查
  }
  for (const name of names) {
    if (!name.endsWith(".jsonl")) continue;
    const full = path.join(sessionDir, name);
    const recon = readIdentityHeader(full) ?? readIdentityTail(full);
    if (recon?.id === subagentId) return full;
  }
  return undefined;
}

/**
 * [T1/PS-9] Step 序言：sessionFile 缺失时按 record 身份在 sessionDir 反查回填。
 *
 * 放在一切步骤前，让终态原语（archive 派生视图 / binding 快照 / manifest / .alive release）
 * 统一受益。RC-1（握手失败）+ LC-4（收尾反查未命中）的残余形态下，磁盘上 session
 * 文件仍可能真实存在（identity 携带 record.id）——反查命中则终态原语有了锚点，
 * 终态原因不再丢失、alive marker 不再残留；未命中则保持旧行为（best-effort 跳过）。
 */
function resolveMissingSessionFile(deps: FinalizeDeps, record: SubagentSession): void {
  if (record.sessionFile || !deps.sessionDir) return;
  const resolved = findSessionFileByRecordIdentity(deps.sessionDir, record.id);
  if (resolved) {
    record.sessionFile = resolved;
    logger.warn(
      `[subagent] finalizeRecord: sessionFile was missing, resolved via sessionDir identity lookup: ${resolved}`,
    );
  }
}

/**
 * Step 0: collectPatch（best-effort，仅 worktree 绑定时执行）。
 * [MF#3] patchFile 写到 worktree 之外（sessionsDir/<branch>.patch），避免被 cleanup 删除；
 * 路径回填 record.patchFile，供调用方（tool result / /subagents list）应用。
 * 正文与归档路径（record-lifecycle.archiveWorktreeResources）共用单源原语
 * collectWorktreePatch（登记 §3.1.6）；本壳只补 deps 取值形态与标签。
 */
async function collectPatchIfWorktree(deps: FinalizeDeps, record: SubagentSession): Promise<void> {
  await collectWorktreePatch({
    record,
    getWorktreeManager: () => deps.worktreeManager,
    label: "collectPatch (finalizeRecord Step0)",
  });
}

/**
 * Step 3b: worktree cleanup（best-effort 幂等，仅 worktree 绑定时执行）。
 * [Critical] 绝不能因终态原语失败（含 manifest 写失败）而跳过（否则 worktree 泄漏）。
 */
async function cleanupWorktreeIfBound(deps: FinalizeDeps, record: SubagentSession): Promise<void> {
  if (!record.worktreeHandle) return;
  try {
    await deps.worktreeManager.cleanup(record.worktreeHandle);
  } catch (err) {
    bestEffort(err, "worktree cleanup (finalizeRecord Step3)");
  }
}

/**
 * 时序收尾（D-017，[U2a] 终态持久化归属 store 意图原语后的编排形态）。
 *
 * 步骤：序言 sessionFile 反查 → Step 0 collectPatch → Step 1 completeLegacyClosed →
 * Step 2 终态原语（store.markFinalized / markCancelled：binding 快照 + entry/
 * archive + manifest + .alive 删，D8 v7 写序）→ Step 3b worktree cleanup →
 * pending 注销① → onFinalized 钩子。
 *
 * [Critical #1] 终态原语意外抛错不得跳过 worktree cleanup——副作用清理照常
 * （幂等）；磁盘终态由事件流折叠判定，§3.4 响亮 entry 上报由本编排层接线
 * （store 层已 logger.error）。
 */
export async function doFinalizeRecord(
  deps: FinalizeDeps,
  record: SubagentSession,
  result: SubagentSessionResult,
  status: "closed",
  closedReason?: SubagentClosedReason,
): Promise<void> {
  // [T1/PS-9] sessionFile 缺失时 sessionDir 反查（序言，先于一切步骤）。
  resolveMissingSessionFile(deps, record);

  // ── Step 0: collectPatch（best-effort）──
  await collectPatchIfWorktree(deps, record);

  // ── Step 1: completeLegacyClosed（B9: 抛错→后续仍执行）──
  try {
    completeLegacyClosed(record, result, closedReason);
  } catch (err) {
    bestEffort(err, "completeLegacyClosed (finalizeRecord B9)", "error");
  }

  // ── Step 2: 终态持久化原语归属（B1 迁移点）──
  // cancelled 走 markCancelled，其余 markFinalized。两原语内部写序 = binding 快照 →
  // archive/manifest → .alive 删（release 出口①，D8 v7；磁盘落定由 record-settled
  // 帧承载）。生产路径恒 manifestDir 接线（subagent-service 构造点）；缺省异步分支
  // 仅纯内存测试形态。
  let persisted = false;
  try {
    persisted =
      closedReason === "cancelled"
        ? deps.store.markCancelled(record)
        : deps.store.markFinalized(record, closedReason);
  } catch (err) {
    bestEffort(err, "store terminal primitive (finalizeRecord B9)", "error");
  }
  if (!persisted) {
    // [§3.4 / U1 偏差 6 接线] 终态原语意外抛错（B9 吞错路径）响亮 entry 上报——GUI
    // 通知侧路径；日志 error 级路径已由 store 层完成。record 留 running 形态（未
    // archive），下次 boot 孤儿恢复终态化承接。
    const reasonDesc = closedReason ?? record.closedReason ?? "gc";
    logger.error(
      `[subagent] terminal state primitive failed unexpectedly (record=${record.id}, reason=${reasonDesc}); ` +
        `record stays running on disk — boot orphan recovery will finalize it`,
    );
    // [§1.4 (b)] best-effort：stale pi 抛错留痕不冒泡（PS-30，登记 §1.4）——终态写
    // 已失败的响亮上报本身不得成为新的崩溃源。
    bestEffortPiCall(deps.pi, `state-write-failed entry (${record.id})`, (active) => {
      active.appendEntry?.("subagent:state-write-failed", {
        id: record.id,
        status,
        closedReason: reasonDesc,
      });
    });
  }

  // ── Step 3b: worktree cleanup（best-effort，不可被终态写失败跳过）──
  await cleanupWorktreeIfBound(deps, record);

  // pending-notifications：终态注销（只记 registry 状态，通知由 BgNotifier 发）
  // [W4 发射点枚举归属①] 注销合法发射点枚举（设计 D2）第 ① 处：subagent record
  // 终态化（finalizeRecord 路径）。其余合法发射点：② = store
  // .settleRound 簿记⑧（U5 收尾后编排层无直发；setPendingUnregister →
  // emitPendingUnregister 唯一发射）；③ workflow run 终局写入（dispatch 链
  // terminal，[D6(a)] 终局判定走终局记录注册表）；
  // ⑤ 注册对账 sweep 补发（registry-reconcile/reconcile-sweep.ts）。进程退出本身
  // 永远不是注销理由（subagent-service disposeAllRecords 的 emit 属①——其同批
  // completeLegacyClosed+archive 终态化）。
  deps.emitUnregister(record.id, record.settlementOutcome ?? "unknown");

  // [F-5 修复] 宿主侧终态收尾钩子（chat 回合路由注销的单一汇聚点，见 FinalizeDeps
  // .onFinalized 注释）。fire-and-forget：钩子失败不阻断收尾（闭包内自查）。
  try {
    deps.onFinalized?.(record.id);
  } catch (err) {
    bestEffort(err, "onFinalized hook (finalizeRecord)");
  }
}

/**
 * [H1 U2 / D7] 回合结束处置的 outcome 入参（判别联合）。
 *
 * 命名与协议 AgentOutcome 同名不同物（设计 D7 v6：kind 判别联合消歧）——
 * kind 判别回合结束分流：成功回合正文来源 = Continuation 成功分支的 content（协议
 * AgentOutcome.content 映射产物）；失败回合 reason = 失败原因原文。
 *
 * [subagent-observability u3 §3.3.3 回合落定事实化] 回合结束事实字段（全可选，additive）：
 *   - engineStopReason — 引擎停因原值（值域 = ROUND_TERMINAL_STOP_REASONS 三态）。
 *     产出方 = u1 判定链接线（收尾边沿三汇合）；缺省 = 迁移期回落旧推断值
 *     completed/failed（双写，§3.4——退役条件 = 迁移完删旧值）。
 *   - failure — 失败分类（FailureCause，收尾边沿一次产出；本层只透传不改写）。
 *   - promptDisposition — pi 接管三态（handled = 本条 prompt 未启动任何 run——
 *     被接管回合：engineStopReason 无值 + result 空正文 + 不写 FailureCause，§3.3.1 P6）。
 *   - usage / retryAttempts — 回合落定 usage 快照（最终尝试值）与重试计数（P5 统计）。
 *   - observations — 观察性事实（引擎侧摘要——§3.3.10 分源表述：观察降级落
 *     此处，不改写 failure；交付谓词缺项在 worker 脚本侧执行不经本字段——落
 *     脚本结果 / run 终局帧 partialMembers / workflow_control missingDeliverables 三面）。
 *   - stderrTeePath — 失败回合的引擎诊断 tee 路径（AgentOutcome.stderrTeePath 透传，
 *     随回合落定事实落盘 → list evidence 装配；仅诊断引用，读侧不假设文件永存）。
 * fact 字段缺席 = 旧引擎形态——停因展示词回落回合成败判据派生（failed 回合 = failed /
 * 其余 = completed），回合结束记录与结清照常（结清按回合结束事实产 completed/failed/no_result）。
 */
export type SubagentRoundSettlementOutcome =
  | {
      kind: "success";
      content: string;
      engineStopReason?: (typeof ROUND_TERMINAL_STOP_REASONS)[number];
      promptDisposition?: "started" | "queued" | "handled";
      usage?: AgentUsageTotal;
      retryAttempts?: number;
      observations?: string[];
      stderrTeePath?: string;
    }
  | {
      kind: "failed";
      reason: string;
      engineStopReason?: (typeof ROUND_TERMINAL_STOP_REASONS)[number];
      failure?: FailureCause;
      promptDisposition?: "started" | "queued" | "handled";
      usage?: AgentUsageTotal;
      retryAttempts?: number;
      observations?: string[];
      stderrTeePath?: string;
    };

/**
 * 对话模式回合完成收尾：record 进 idle 态（非终态化，等待续聊）。
 *
   * [U2a/B5] 回合结束记录全集（①-⑫）归属 store.settleRound——本方法瘦身为编排薄壳。
 * 簿记语义（细节与 result 写入规则见 record-store.settleRound 方法头）：
 *   - 不调 completeLegacyClosed（record 不冻结，保留 turns[] 等运行时状态供续聊累积）
 *   - 不调 store.archive（record 留内存，getMutable 可查、list 可见）
 *   - 不 cleanup worktree（保留对话模式工作目录）
 *   - **[B5/D3a] `.alive` 不再删除**——写权声明跨回合延续（release = 终态原语
 *     settleOut 单出口；回合结束 record 保持 idle 可续聊态、随时续聊 spawn 写同一
 *     sessionFile，删则回合后跨进程防御空窗）
 *   - [A3] 终态簿记已冻结（endedAt 已设）的调用由 store 内硬断言 fail-fast
 *     （复活终态的调用即 bug——S7 防御），throw 先于 store 簿记⑧的注销发射
 *
 * @throws Error record 终态簿记已冻结（completeLegacyClosed 已跑）仍被调用（store.settleRound
 *   内硬断言——冻结权威判据 = endedAt 已设，写点枚举与两构造性调用点论证见其方法头）。
 */
export async function settleRoundToIdle(
  deps: FinalizeDeps,
  record: SubagentSession,
  outcome: SubagentRoundSettlementOutcome,
): Promise<void> {
  // 簿记①-⑫归属（含 A3 硬断言与⑨ reportSessionTransition entry 上报；⑩ stopReason
  // 展示位 / ⑪ 回合结束磁盘写点为 A-lite 增补 / ⑫ 回合结束 manifest 派生视图（B2 修复，
  // session-reader manifest 直读主路径数据源），见 record-store.settleRound 方法头）。
  // 返回 false = record 不在 store 内存（debug 留痕，无副作用）——两构造性调用点
  //（Continuation 回合末分流 / settleOneShotRound SP-5）的 record 均在内存，false 即
  // 调用方 bug，留痕足够。
  deps.store.settleRound(record.id, outcome);

  // [W4 发射点②] pending 注销（进程已死，从活跃后代差集移除）已随 U5 收尾进
  // settleRound 簿记⑧——SubagentService 构造点经 setPendingUnregister 注入
  // notifyHost.emitPendingUnregister，本编排层不再双轨重复发射。
}
