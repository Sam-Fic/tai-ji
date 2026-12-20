// src/execution/persistence/run-state-evidence.ts
//
// run 终局证据判定核 + 子代理事件文件保留期维护（workflow-run-store-convergence
// 设计 U3+U4：自 orchestration/file-run-store.ts 拆解迁移）。
//
// run 域证据源 = workflow2 run log（`<stateDir>/<runId>.jsonl`）；旧 `.record.jsonl`
// 读面已随 Batch 3b 退役（一次性 purge + 读面收缩，非 wf2 runId 按 missing 处理）。
// 保留期维护只剩子代理事件文件域（`<sa-id>.events`，manifest 永不随裁）。
//
// [session-store-layout-inversion D2/D3] 本模块全程 dir 参数化（stateDir 一律由
// 调用方传入），不持有任何布局字面量——换根因此落在目录枚举方：孤儿对账/TTL 的
// 触发面枚举 = session 存储树一级 sid 目录的 `<root>/<rootSid>/workflow/runs/`
// （壳 session-lifecycle 的 stateDirs 集合 + core listWorkflowRunsDirs 的枚举）。
//
// 依赖方向：子代理事件文件族的枚举与 fold 资格判定消费同域 subagent-events；
// run 事件词表与载荷契约经 shared 层单源消费（run-vocabulary）。
// reason 派生单点内聚本文件（settledOutcomeToReason）。

import { existsSync, statSync } from "node:fs";
import { readdir, unlink } from "node:fs/promises";
import { join } from "node:path";

import { getLogger } from "../../core/logger.ts";
import type {
  SubagentEvent,
} from "./subagent-events.ts";
import {
  createSubagentEventStream,
  foldSubagentEvents,
  SUBAGENT_EVENTS_SUFFIX,
} from "./subagent-events.ts";
import type { WorkflowSettlementOutcome } from "../../shared/run-vocabulary.ts";
// wf2 run 终局证据读 workflow run log（`<stateDir>/<runId>.jsonl`）。
import { isWorkflowRunId } from "../../workflow2/domain/ids.ts";
import type { WorkflowRunEvent as Workflow2RunEvent } from "../../workflow2/domain/types.ts";
import { readRunLogEvents, workflowRunLogPathIn } from "../../workflow2/storage/run-log-store.ts";

const logger = getLogger("run-state-evidence");

/** Node fs 错误 code 判定（ENOENT = 路径不存在，并发删除场景；对齐 pi isEnoentError）。 */
function isEnoentError(err: unknown): boolean {
  return typeof err === "object" && err !== null && "code" in err &&
    (err as { code?: unknown }).code === "ENOENT";
}

// ── 磁盘保留原语（W1 D5：fold 终态 + 保留窗口）──────────────
//
// retention 语义单源（候选枚举 / fold 终态资格 / 保留窗口 / 任何失败不抛），日志与
// 错误字符串化经 deps 注入（宿主各自的 logger tag / error 工具保持自治，行为差异
// 仅 log tag 文案）。

/** 维护轮的宿主注入依赖（日志与错误字符串化——tag 前缀由注入方决定）。 */
export interface PruneStateDeps { // oe-exempt:20260929:framework:workflow/子代理协议契约类型——ports 类型契约先行、单实现常态（dev-0.10.5 已验收代码 merge 带入）
  /** warn 通道（readdir / unlink 失败留证；清理是旁路维护，失败不抛） */
  warn: (msg: string) => void;
  /** debug 通道（成功裁剪与候选枚举记录） */
  debug: (msg: string) => void;
  /** error → 可读字符串（core 侧 err.message 兜底 String，宿主可用自有 error 工具） */
  toMsg: (err: unknown) => string;
}

// ── 统一保留通道（W1 D5：fold 终态 + 保留窗口，废除 cap）──────────
//
// 保留规则：① 资格判据 = fold 推算为终态（子代理事件流内 subagent-settled 驱动
// fold 到 terminal）∧ 终态时间超窗；manifest 不参与判定、永不随裁（孤儿判定依赖）；
// ② 判据②（无终态 ∧ 注册超窗 ∧ mtime 超阈值）默认不启用（阈值未实测校准前只走
// 判据①），其镜像代价经维护轮候选数日志监控；③ 清理对象 = `<sa-id>.events`
// 事件文件（manifest 不触碰——其清理归删主会话级联随族删）；④ 任何失败不抛
//（辅助清理降级不拖垮主链）：readdir 失败静默放弃本轮该域，单文件 unlink 失败 warn
// 留证后继续。
//
// run 域（`wf-*.jsonl` 旧 state 快照 + `.record.jsonl` 旧 run 记录）已随 legacy
// 一次性 purge 退役删除，不在保留维护轮范围（workflow2 run log 回收归 runtime
// `workflow-retention.ts` 终局留存清扫与删会话整树级联）。

/** 保留窗口缺省值 = 2_592_000_000ms（30 天；W1 D5：窗口内全保留）。 */
const DEFAULT_STATE_TTL_MS = 2_592_000_000;

/**
 * 保留窗口 env 通道（测试期调低用）：
 * - 未设/空 → 缺省 {@link DEFAULT_STATE_TTL_MS}（默认开）；
 * - 有限正数 → 窗口 = env 值（测试期调低通道）；
 * - 非法值（非有限数/≤0）→ undefined = 不按窗裁（显式 opt-out，「意图不明不动
 *   磁盘」哲学；窗口是唯一资格判据，opt-out 即整轮不裁，仅保留候选数监控）。
 */
export const STATE_TTL_MS_ENV = "TAIJI_SUBAGENT_STATE_TTL_MS";

/** 解析保留窗口；env 未设/空 → 缺省，显式非法/≤0 → undefined（不按窗裁）。 */
function resolveStateTtlMs(): number | undefined {
  const raw = process.env[STATE_TTL_MS_ENV];
  if (raw === undefined || raw === "") return DEFAULT_STATE_TTL_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
  return parsed;
}

/** 子代理域保留清理结果。 */
export interface PruneTerminalRecordEventFilesResult { // oe-exempt:20260929:framework:workflow/子代理协议契约类型——ports 类型契约先行、单实现常态（dev-0.10.5 已验收代码 merge 带入）
  /** 扫描到的 *.events 事件文件数。 */
  scanned: number;
  /** fold 推算为终态（subagent-settled 在流内且未被回边清除）的子代理数。 */
  eligible: number;
  /** 本次裁剪的事件文件数。 */
  pruned: number;
  /** 判据②反向锚点候选数（无终态 ∧ 注册超窗）。 */
  nonTerminalBeyondWindow: number;
}

/**
 * 子代理域保留清理（W1 D5：fold 终态 + 窗口）。运行中/非终态永不清（settled 被
 * reopened/turn-started 清除 = 回边续跑，保护语义与 fold 派生视图单源）；
 * manifest（<sa-id>.json）不触碰——其清理归删主会话级联（随子代理文件族删，
 * runtime session-content-cascade，2026-10-12 裁决）。
 */
async function pruneTerminalSubagentEventFiles(
  recordsDir: string,
  retentionMs: number | undefined,
  deps: PruneStateDeps,
): Promise<PruneTerminalRecordEventFilesResult> {
  const result: PruneTerminalRecordEventFilesResult = {
    scanned: 0,
    eligible: 0,
    pruned: 0,
    nonTerminalBeyondWindow: 0,
  };
  let names: string[];
  try {
    names = await readdir(recordsDir);
  } catch (err) {
    if (!isEnoentError(err)) {
      deps.warn(`state retention: readdir ${recordsDir} failed: ${deps.toMsg(err)}`);
    }
    return result;
  }
  const eventNames = names.filter((n) => n.endsWith(SUBAGENT_EVENTS_SUFFIX));
  result.scanned = eventNames.length;

  const runLog = createSubagentEventStream(() => recordsDir);
  const now = Date.now();
  const windowForCandidates = retentionMs ?? DEFAULT_STATE_TTL_MS;
  for (const name of eventNames) {
    const id = name.slice(0, -SUBAGENT_EVENTS_SUFFIX.length);
    let events: readonly SubagentEvent[];
    try {
      events = await runLog.scan(id);
    } catch (err) {
      // 非法文件名（assertValidSubagentId）/ 读失败 = 不可判定 → 跳过（宁保留不误裁）
      deps.debug(`state retention: record events scan failed, skipped ${name}: ${deps.toMsg(err)}`);
      continue;
    }
    const fold = foldSubagentEvents(events);
    if (fold.settled !== undefined) {
      result.eligible += 1;
      if (retentionMs !== undefined && now - fold.settled.ts > retentionMs) {
        try {
          await unlink(join(recordsDir, name));
          result.pruned += 1;
          deps.debug(`state retention: pruned terminal record events for ${id}`);
        } catch (err) {
          if (!isEnoentError(err)) {
            deps.warn(`state retention: failed to delete ${join(recordsDir, name)}: ${deps.toMsg(err)}`);
          }
        }
      }
    } else if (now - (fold.identity?.ts ?? mtimeMsOf(join(recordsDir, name))) > windowForCandidates) {
      result.nonTerminalBeyondWindow += 1;
    }
  }
  return result;
}

/** stat mtime（失败返回 NaN——与「永不超窗」比较恒 false，保守不计候选）。 */
function mtimeMsOf(full: string): number {
  try {
    return statSync(full).mtimeMs;
  } catch {
    return Number.NaN;
  }
}

// ── 统一保留维护轮（W1 D5 执行者——子代理事件文件域幂等扫描）──

/** 维护轮输入（子代理事件文件目录锚点；undefined = 本轮跳过）。 */
export interface RetentionMaintenanceInput { // oe-exempt:20260929:framework:workflow/子代理协议契约类型——ports 类型契约先行、单实现常态（dev-0.10.5 已验收代码 merge 带入）
  /** 子代理事件文件目录（子代理——仅清 *.events，manifest 不触碰）；undefined = 跳过。 */
  recordsDir?: string;
}

/** 维护轮可调项。 */
export interface RetentionMaintenanceOptions { // oe-exempt:20260929:framework:workflow/子代理协议契约类型——ports 类型契约先行、单实现常态（dev-0.10.5 已验收代码 merge 带入）
  /** 保留窗口（ms）；undefined = 经 {@link resolveStateTtlMs}（缺省 30 天 + env 调低通道）。 */
  retentionMs?: number;
}

/** 维护轮执行结果。 */
export interface RetentionMaintenanceResult { // oe-exempt:20260929:framework:workflow/子代理协议契约类型——ports 类型契约先行、单实现常态（dev-0.10.5 已验收代码 merge 带入）
  record: PruneTerminalRecordEventFilesResult;
}

/** 维护轮缺省日志依赖（core logger facade——宿主未注入 deps 时兜底）。 */
function defaultRetentionDeps(): PruneStateDeps {
  return {
    warn: (msg) => logger.warn(msg),
    debug: (msg) => logger.debug(msg),
    toMsg: (err) => (err instanceof Error ? err.message : String(err)),
  };
}

/**
 * 统一保留维护轮（W1 D5 的执行者）：一个幂等整轮扫描，完成子代理事件文件 prune
 * + 候选数日志。幂等：重复触发重入无害（已清文件 ENOENT 静默，判据以盘上事实为准）。
 *
 * 任何失败不抛（辅助维护降级）：整轮失败 warn 留证。
 * 候选数日志 = 判据②反向锚点（D5）：「无终态 ∧ 注册超窗」计数持续为 0 = 判据②
 * 关闭期无代价；持续增长 = 启用判据②校准的反向触发信号。
 */
export async function runRetentionMaintenanceSweep(
  input: RetentionMaintenanceInput,
  options: RetentionMaintenanceOptions = {},
  deps: PruneStateDeps = defaultRetentionDeps(),
): Promise<RetentionMaintenanceResult> {
  const retentionMs = options.retentionMs ?? resolveStateTtlMs();
  let record: PruneTerminalRecordEventFilesResult = {
    scanned: 0,
    eligible: 0,
    pruned: 0,
    nonTerminalBeyondWindow: 0,
  };
  if (input.recordsDir !== undefined) {
    try {
      record = await pruneTerminalSubagentEventFiles(input.recordsDir, retentionMs, deps);
    } catch (err) {
      deps.warn(`state retention: record-domain maintenance round failed: ${deps.toMsg(err)}`);
    }
  }
  deps.debug(
    `state retention: maintenance round done (retentionMs=${retentionMs ?? "opt-out"}): ` +
      `record{scanned=${record.scanned}, terminal=${record.eligible}, pruned=${record.pruned}, candidates=${record.nonTerminalBeyondWindow}}`,
  );
  if (record.nonTerminalBeyondWindow > 0) {
    deps.warn(
      `state retention: ${record.nonTerminalBeyondWindow} non-terminal record events file(s) registered beyond the retention window ` +
        `— criterion-② candidates; sustained growth is the signal to calibrate and enable criterion ② (design D5)`,
    );
  }
  return { record };
}

// ── run 终局证据判定核（枚举改接与对账 sweep 的共用判定逻辑）──────────

/**
 * run 终局证据三态（判定核 {@link findRunSettlementEvidence} 的返回形状；
 * terminal 携带 reason——经 settledOutcomeToReason 联合派生）。
 */
export type RunSettlementEvidence =
  | { kind: "running" }
  | { kind: "terminal"; reason: string }
  | { kind: "missing" };

/**
 * outcome → reason 的判别单点（唯一消费方 = 本文件的 sweep 判据）。
 * partially_succeeded 直返（折叠成 failed 即丢「部分成功」终局原因）。
 */
function settledOutcomeToReason(outcome: WorkflowSettlementOutcome): string {
  switch (outcome) {
    case "done":
      return "completed";
    case "cancelled":
      return "aborted";
    case "partially_succeeded":
      return "partially_succeeded";
    case "failed":
      return "failed";
    default:
      // 词表外防御：穷尽 switch 无兜底时词表外值漏出 undefined 会击穿 reason: string
      // 契约——保守折叠 "failed"（可诊断，不产假成功）。
      return "failed";
  }
}

/**
 * wf2 run 终局证据判定（保守侧）：读 `<stateDir>/<runId>.jsonl`（workflow run log）的
 * `run.settled` 事件。存在 → terminal（outcome 经 settledOutcomeToReason 派生）；
 * 无事件 / 文件缺失 / 读失败（损坏/IO）→ 一律 running（保守活跃）。
 *
 * 为什么缺失不能回落 missing：sweep 把 missing 视同终态补注销 pending；wf2 run 的
 * 运行日志缺失可能是读面时机窗口（跨进程写者/路径装配差异）而非 run 真不存在——
 * 误注销活跃 run 是不可逆事故方向。
 */
function findWorkflow2RunSettlementEvidence(stateDir: string, runId: string): RunSettlementEvidence {
  const runLogPath = workflowRunLogPathIn(stateDir, runId);
  if (!existsSync(runLogPath)) return { kind: "running" };
  let events: readonly Workflow2RunEvent[];
  try {
    events = readRunLogEvents(runLogPath);
  } catch (err) {
    logger.warn(
      `[run-state-evidence] findRunSettlementEvidence workflow run log read failed, treating as running (stay registered): ${runLogPath}: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
    return { kind: "running" };
  }
  let settled: Extract<Workflow2RunEvent, { type: "run.settled" }> | undefined;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]!;
    if (event.type === "run.settled") {
      settled = event;
      break;
    }
  }
  if (settled === undefined) return { kind: "running" };
  return { kind: "terminal", reason: settledOutcomeToReason(settled.outcome) };
}

/**
 * 按 runId 同步查 run 的终局证据（三态判定核；枚举改接与对账 sweep 共用）。
 *
 * - wf2 runId → `findWorkflow2RunSettlementEvidence`（保守矩阵：无事件/缺失/读错一律
 *   running，绝不误判 missing 注销 pending）；
 * - 非 wf2 runId（旧 `.record.jsonl` 形态）→ missing（旧格式已退役，读面收缩后视同
 *   不存在——sweep 按终态补注销旧 pending 注册）。
 */
export function findRunSettlementEvidence(stateDir: string, runId: string): RunSettlementEvidence {
  if (!isWorkflowRunId(runId)) return { kind: "missing" };
  return findWorkflow2RunSettlementEvidence(stateDir, runId);
}
