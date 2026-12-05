// src/execution/registry-reconcile/reconcile-sweep.ts
//
// 注册对账 sweep——Plane E pending entry 死亡窗口对账 + ①段直落失败的窄竞态
// 窗兜底（reload-closeout D5 正名：触发点/对账逻辑零改动，职责声明按真实章程）。
//
// 设计锚点：D2「注册对账 sweep」（R2 增补、R3 固定判据与写法）+ reload-closeout
// D4/D5（兜底归位：finalizeRun 直落承担注销主路径后，sweep 从「静默丢唯一兜底」
// 降回死亡窗口兜底）。
//
// 兜底的两类窗口：
// 1. 进程死亡（kill-9）：finalizeRun 未跑、无直落，注销 entry 永久缺位；
// 2. 直落失败窄竞态：finalizeRun 的 appendEntry 撞 reload 转换窗 assertActive
//    抛错（OR-4 围栏留痕后放行），差集残留到本 sweep 收尾。
//
// 补发机制：对「本 session 的 register entry × 对应 record 状态 ∈ 终态集 ∪ record
// 已离场/不存在」的差集补发 unregister。**已离场**（archive 从内存移除、磁盘有
// finalized sidecar → 读侧重建 closed）与**不存在**（畸形条目对不上任何 record）
// 同视同终态——「查不到即补注销」判据兜底链才补全。与 finalizeRun 直落互斥幂等：
// 直落后 id 不再 active，本 sweep 差集为空；直落失败时差集仍在，本 sweep 收尾。
//
// 写法固定（照 base-tool-enhance/src/background/pending-reconcile.ts 终态写法
// 先例）：**appendEntry 即唯一权威路径，不经 emit**——appendEntry 同步入账且不
// 依赖 listener 存活，差集消费方（goal 检查 / pending_notifications 工具）全部从
// 持久化 entries 现算，appendEntry 对其直接生效。历史上并存过「尽力 emit 同步
// listener 内存视图」的第二写路径，随 listener 侧内存 registry 机制删除（对 entries
// 现算 isPendingActive 后，emit 到达时该 id 必已注销 = 恒 no-op 死路径）一并删除
// （与 finalizeRun emit 发射点删除同款论证）。
//
// 触发时机：session reattach / session_start（由 subagent-service 在 initSession 链内
// 调用）。与 session_start 的 registry rebuild 先后时序不作保证，
// 残余窗口由下次 session_start 收尾（设计明示容忍）。
//
// 判据保守性（[F2] 按类型分流收尾）：
//  - type=subagent → record 差集对账（lookupRecordState）；
//  - type=workflow 及缺失/未知的畸形条目（normalizePendingType 归 workflow 的偏好）
//    → workflow run 判据（lookupWorkflowRunState，生产装配经共享判定核
//    findRunSettlementEvidence——journal run-settled 帧 ∨ manifest 终局条目）：
//    终局证据 ∪ 证据缺席（视同不存在）→ 补注销；非终态/坏链/IO 故障由判定核
//    保守侧按活跃处理跳过（宁挂着不处理不失明——误注销活跃 workflow run 是事故
//    方向）。deps 未注入该判据时维持保守跳过（向后兼容）。
//  - type=bash → 无 record/store 可查（bash 注册随进程退出注销，进程死亡窗口的
//    丢失无补发通道）→ 保守跳过，显式偏差登记（impl-plan §5 #5）：挂着不处理的方向代价 =
//    每孤儿 bash 注册 1 条静态虚报，无空转驱动源（goal 检查读侧过滤已使子 session
//    不受污染，本 session 虚报 defer 由熔断限损）。
//  - type=session → **显式 skip**（notify-once D7③）：managed session 完成通知债权的
//    register（id = notifyId `sm-` 前缀），收尾通道 = watch 应答 unregister + extension
//    session_start 重启收尾路径，**不入 workflow run-state 判据**——notifyId 对
//    FileRunStore 查无 state 文件 → 「不存在 → 补注销」判据会把活跃 claim 误销
//    （G2 查询范围破坏），故在分流前拦下，不调任何判据。

import * as fs from "node:fs";

import {
  mapReasonToStatus,
  PENDING_REGISTER_ENTRY_TYPE,
  PENDING_UNREGISTER_ENTRY_TYPE,
} from "@zhushanwen/extension-protocol";

import { getLogger } from "../../core/logger.ts";

const logger = getLogger("subagents");

/** sweep 的 record 状态判据（subagent-service 供 store 读侧：内存 getMutable ∪
 *  磁盘 findLightById 两级）。 */
export type SupervisedRecordState =
  /** 活跃（真在跑 / [two-state-convergence U4] 轮终翻边 idle——sweep 只对账
   *  pending-notifications registry，轮终 record 的注销已随 markRoundIdle 簿记⑧
   *  发射、不在册，保守归 active 不动）——不动。 */
  | "active"
  /** 终态（closed / 失联结清），携 settlementReason——pending 注销 reason 的
   *  直通载体，字段名按结清事实词正名（不借 ClosedReason 词表语义名：lost 等
   *  结清值不在该词表）。直通值域横跨 SettlementReason（词表内直通）∪ 历史
   *  ClosedReason ∪ run 侧 DoneReason 派生 ∪ adopted StopReason（三族词表外
   *  直通）——类型保持 string 宽容是设计内合法产出，词表判读统一交下游
   *  extension-protocol resolveSettlementReason 解析表（词表外落 unknown，
   *  fail-visible），不在此层收窄封闭。 */
  | { terminal: true; settlementReason: string | undefined }
  /** 已离场/不存在（视同终态，补注销）。 */
  | "missing";

/** sweep 依赖注入（全部单测可替身）。 */
export interface ReconcileSweepDeps {
  /** 主 session 文件（差集输入源）。undefined = 无法读取，本轮空跑。 */
  sessionFile: string | undefined;
  /** record 状态判据（见 SupervisedRecordState）。 */
  lookupRecordState: (id: string) => SupervisedRecordState;
  /**
   * [F2] workflow run 状态判据（type=workflow 及畸形条目的收尾依据）。生产装配查
   * 共享判定核（execution/registry-reconcile/sweep-binding.ts →
   * persistence/run-state-evidence 的 findRunSettlementEvidence）。
   * 缺省（未注入）= workflow/畸形条目无收尾通道，保守跳过（skippedNonSubagent）。
   */
  lookupWorkflowRunState?: (runId: string) => SupervisedRecordState;
  /** 权威写（pi.appendEntry）。缺失（dispose 后）= 本轮只判不写。 */
  appendEntry?: (customType: string, data: unknown) => void;
}

/** sweep 结果（日志 + 测试断言范围）。 */
export interface ReconcileSweepResult {
  /** 补发 unregister 的注册 id。 */
  reconciled: string[];
  /** 差集内但判据为活跃（record/run running）而保守跳过的注册 id。 */
  skippedActive: string[];
  /** 差集内无收尾通道而保守跳过的注册 id（bash；或 deps 未注入 workflow 判据时
   *  的 workflow/未知类型——显式偏差面，见文件头注 bash 段）。 */
  skippedNonSubagent: string[];
  /** type=session 显式 skip 的注册 id（notify-once D7③：收尾归 extension watch 应答
   *  与重启收尾路径，不入 workflow run-state 判据——防误销活跃 claim，见文件头注）。 */
  skippedSession: string[];
}

/**
 * 执行一次对账 sweep。同步（fs 读 + appendEntry 均同步，session_start 链内毫秒级）。
 * 幂等：重复执行时已补发的 id 有 unregister entry 抵消，差集不再出现。
 */
export function runReconcileSweep(deps: ReconcileSweepDeps): ReconcileSweepResult {
  const result: ReconcileSweepResult = {
    reconciled: [],
    skippedActive: [],
    skippedNonSubagent: [],
    skippedSession: [],
  };
  if (!deps.sessionFile) return result;

  const activeRegisters = collectActiveRegisterEntries(deps.sessionFile);
  for (const entry of activeRegisters) {
    sweepSingleRegister(deps, entry, result);
  }
  if (result.reconciled.length > 0) {
    // WARN 收尾日志 = ①②④发射点残差/直落失败的观测通道（reload-closeout D4 覆盖
    // 判定：频次即残差兑现频率，日收尾条数持续 > 个位数 → 按 D4 同款直落扩展）。
    logger.warn(
      `[subagents] reconcile sweep reconciled ${result.reconciled.length} unregister(s) for terminal/missing records: ${result.reconciled.join(",")}`,
    );
  }
  return result;
}

/**
 * 差集单条对账（保守性分流 [F2]）：按注册类型选收尾判据——subagent 走 record 差集；
 * workflow/畸形（normalizePendingType 归 workflow 偏好）走 workflow run 判据；bash 无
 * record/store 可查，保守跳过（显式偏差，头注 bash 段）。
 */
function sweepSingleRegister(
  deps: ReconcileSweepDeps,
  entry: ActiveRegisterEntry,
  result: ReconcileSweepResult,
): void {
  const id = entry.id;
  if (entry.type === "bash") {
    result.skippedNonSubagent.push(id);
    return;
  }
  if (entry.type === "session") {
    // notify-once D7③：session 债权 register 不归 sweep 收尾——必须在 workflow run-state
    // 判据之前拦下（notifyId 查 FileRunStore 必 missing → 「查不到即补注销」会误销
    // 活跃 claim）。收尾通道 = watch 应答 unregister + extension 重启收尾路径。
    result.skippedSession.push(id);
    return;
  }
  const state = entry.type === "subagent"
    ? deps.lookupRecordState(id)
    : deps.lookupWorkflowRunState?.(id);
  if (state === undefined) {
    // deps 未注入 workflow 判据：无收尾通道，保守跳过（向后兼容——判据注入点
    // 缺席 ≠ 条目可注销）。
    result.skippedNonSubagent.push(id);
    return;
  }
  if (state === "active") {
    result.skippedActive.push(id);
    return;
  }
  appendUnregisterEntry(deps, id, state, result);
}

/** 补发单条 unregister：appendEntry 权威落盘（唯一写路径，不经 emit——论证见文件头注）。 */
function appendUnregisterEntry(
  deps: ReconcileSweepDeps,
  id: string,
  state: Exclude<SupervisedRecordState, "active">,
  result: ReconcileSweepResult,
): void {
  const reason =
    state === "missing" ? "expired" : settlementReasonToPendingReason(state.settlementReason);
  // 权威路径：直接 appendEntry 落盘。status 经 protocol mapReasonToStatus 单点映射
  // （与 pending-notifications listener / finalizeRun 直落 / bte 对账同一函数）——
  // 原 `status: reason` 裸写是词表漂移源：非 identity 映射 case（budget_limited→
  // failed）会落词表外值，未知值由 protocol default=completed 兜底。
  try {
    deps.appendEntry?.(PENDING_UNREGISTER_ENTRY_TYPE, {
      id,
      reason,
      status: mapReasonToStatus(reason),
    });
  } catch (err) {
    // 落盘失败：差集残留交下次 sweep（session_start）重试。
    logger.warn(
      `[subagents] reconcile sweep appendEntry failed for ${id} (retry on next sweep): ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return;
  }
  result.reconciled.push(id);
}

/** settlementReason → pending reason（直通载体；未知值交 pending-notifications 解析通道——
 *  mapReasonToStatus 历史六值通道对词表外值落 unknown（fail-visible，§3.3.11④ 后缺省
 *  方向已反转，原 default=completed 的注释补偿假设退役）、新权威通道
 *  resolveSettlementReason 按 §3.3.6 解析表解析。reason 不参与计数。）
 *  [subagent-observability §3.3.11④] settlementReason 缺失（无事实可依）缺省 no_result
 *  不产 completed——现行判据链下该缺省不可达（isLegacyClosedSettled 守卫要求
 *  closedReason 非空），缺省方向钉住 fail-open 废除宣言（守卫演化防线）。 */
function settlementReasonToPendingReason(settlementReason: string | undefined): string {
  return settlementReason ?? "no_result";
}

// ── 差集读取（独立轻量实现，不复用 session-pending 的 per-file 增量游标——sweep
//    是低频全量操作，与后代判定的游标记账解耦，避免交错消费 offset）──

interface ActiveRegisterEntry {
  id: string;
  type: string | undefined;
}

/** entry.data 的最小形状（对齐 pending-notifications RegisterEntryData）。 */
interface RegisterDataLike {
  id?: unknown;
  type?: unknown;
}

function isRegisterDataLike(v: unknown): v is RegisterDataLike {
  return typeof v === "object" && v !== null;
}

/**
 * 读主 session 文件的 pending:register − pending:unregister 差集（register 顺序
 * 保留）。文件不可读（首条 assistant 前未 flush / 被删）返回空集——sweep 空跑，
 * 下次触发点重试。坏行跳过（append 中途崩溃的截断行）。
 *
 * 候选集判据 = **recency**（register 放入 / unregister 摘除的盘上先后重放），与
 * protocol 差集本体（世代上界判据，见 pending-entries.ts）**不是同一规则**：对
 * 「注销后同 id 再来一条未申报 register」等形态，本文件判候选、protocol 判注销。
 * 宽方向安全性（sweep ⊇ 真活跃）：本文件只产「可能活跃」候选集，最终是否真活跃由
 * lookupRecordState / findRunSettlementEvidence 判据裁决（判据不会把活跃 record 补
 * 注销，见头注保守性），候选面多出的条目只多查/多补一条幂等注销——宽方向的代价
 * 有界。窄方向（漏真活跃）按 recency 语义推演不可能：候选只被 unregister 摘除，
 * 而真活跃实体必有在册 register 且其后的注销若存在则 protocol 差集同样为空。
 * 登记为显式偏差（impl-plan §5 同族先例），不在此重复实现 protocol 的世代判据——
 * 本文件是低频全量扫描，若需逐字对齐应改为消费 protocol 差集（结构性收敛另行裁决）。
 */
export function collectActiveRegisterEntries(sessionFile: string): ActiveRegisterEntry[] {
  let content: string;
  try {
    content = fs.readFileSync(sessionFile, "utf-8");
  } catch {
    return [];
  }
  const registers = new Map<string, string | undefined>();
  for (const line of content.split("\n")) {
    // 快速路径（对齐 session-pending S-4 按值匹配）：只解析含 pending 值的行。
    // 带引号字面量 = JSON 序列化形态（防止 reason 等值字符串撞车），由协议常量拼装。
    if (
      !line.includes(`"${PENDING_REGISTER_ENTRY_TYPE}"`) &&
      !line.includes(`"${PENDING_UNREGISTER_ENTRY_TYPE}"`)
    ) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue; // 坏行跳过
    }
    if (typeof parsed !== "object" || parsed === null) continue;
    const entry = parsed as { customType?: unknown; data?: unknown };
    if (!isRegisterDataLike(entry.data)) continue;
    const id = entry.data.id;
    if (typeof id !== "string") continue;
    if (entry.customType === PENDING_REGISTER_ENTRY_TYPE) {
      registers.set(id, typeof entry.data.type === "string" ? entry.data.type : undefined);
    } else if (entry.customType === PENDING_UNREGISTER_ENTRY_TYPE) {
      // recency 判据：unregister 摘除候选（世代判据归 protocol 差集，本文件不重复）
      registers.delete(id);
    }
  }
  return [...registers.entries()].map(([id, type]) => ({ id, type }));
}
