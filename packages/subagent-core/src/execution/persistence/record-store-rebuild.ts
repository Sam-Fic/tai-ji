// src/execution/persistence/record-store-rebuild.ts
//
// [H4 三轴拆分 / 重建与派生视图轴] SubagentRecordStore 的无状态重建与派生视图纯函数族：
//   - buildRecord 重建单规则（§3.2.4：identity 基底 + `.state` sidecar 矩阵 → 一律 idle
//     + stopReason 单源）与 light/full 两分支装配（buildFileCacheEntry）；
//   - entry 重建族（collectV2EntryPairs + v2PairToRecord ——登记 §3.3 后只剩当前版本
//     通道：旧形态与未知版本结构性跳过，零幻影）；
//   - 身份派生视图 identityFromFold（子文件无 identity entry 时的身份基底，id 入口见
//     record-store.scanFile 的事件目录反查——事件流是唯一身份权威，binding 兜底路径
//     已随读侧换源退场，无存量数据不留兼容读）；
//   - manifest 读派生视图（manifestToSubagent / mapManifestStatus）与写派生视图（terminal /
//     batch / derived / legacyManifestStatusFields——session-reader 兼容契约的单点）；
//   - 内存源派生视图 recordToSubagent、缓存戳类型与戳校验工具（Stamp / FileCacheEntry 族）。
//
// 变化原因 = 「磁盘/entry/manifest → SubagentRecordView 的读侧重建与派生视图规则」：重建语义
// 演进（单规则调整、派生视图字段增删、桥接词汇日落）集中在此文件，与写侧原语
// （record-store-terminal / -rounds）和容器编排（record-store.ts）解耦。
//
// 约束（D7 写侧收敛）：本文件是纯读/纯派生视图——不触碰 `.state` / `.alive` / manifest
// 写侧（七名写函数零 import 零调用，check-record-write-surface R1 不适用）；
// 有状态扫描（fileCache/dirStamp 编排）留在 record-store.ts，本文件只收无状态部分。

import * as fs from "node:fs";

import { getLogger } from "../../core/logger.ts";

import { getCurrentActivity, getDisplayItems, getEventLog, isLegacyClosedSettled, markReconstructedStatus } from "./execution-record.ts";
import type { BindingMarker } from "./state-marker.ts";
import { SUBAGENT_RECORD_CUSTOM_TYPE, classifySubagentRecordEntryData } from "./record-entry.ts";
import type {
  SubagentRecordRegisteredEntryData,
  SubagentRecordSettledEntryData,
} from "./record-entry.ts";
import { abandonedRoundMarkFromDiskMark } from "./record-events.ts";
import type { RecordBoundEvent, RecordEventFoldState, RecordModelOverrideEvent } from "./record-events.ts";
import type { SubagentManifest } from "./manifest-store.ts";
// [U7 / §3.2.6 引擎中立锚] transcriptAnchorOf（cold-lookup 导出接口）：record →
// transcript 锚的派生单点（显式 transcriptRef 优先 / zcode engineHandle.sessionRef
// 单源 / pi sessionFile 载体）——settleSession/markResurrected 的锚分派消费它，与
// isAnchorResolvable / Continuation resumeAnchor 同源防三处判据漂移。cold-lookup 对
// record-store 族是 type-only import 的部分照旧，此处运行时引用同源。
import { transcriptAnchorOf } from "../assembly/cold-lookup.ts";
import {
  type IdentityHeaderRecon,
  type ReconstructedRecord,
  readIdentityAnywhere,
  readIdentityHeader,
  readIdentityTail,
  IDENTITY_HEAD_BYTES,
} from "./session-reconstructor.ts";
import type { SubagentClosedReason, ExecutionMode, SubagentExecutionStatus, SubagentOrigin, ZcodeTranscriptRef } from "../domain/record-types.ts";
import type { SubagentSession, SubagentRoundFacts } from "../domain/record-model.ts";
import type { SubagentRecordView, SubagentLastRoundView } from "../assembly/types.ts";
import { CLOSED_REASONS as CLOSED_REASON_LIST, ROUND_TERMINAL_STOP_REASONS } from "../domain/record-types.ts";
import { isZcodeTranscriptRef, isValidStopReason } from "../domain/record-model.ts";

const logger = getLogger("subagents");

/**
 * [R4/D6-③ 空串归一] 水合读侧的 model 空串 → 缺席归一（禁空串哨兵纪律覆盖持久化
 * 读写两侧）：写侧（R4 起）record.model 缺席恒为 undefined，但存量磁盘数据与新链
 * 的防御机制侧可能残留 ""（旧写侧「仅满足非可选类型」的 `?? ""` 产物）——空串若复活进
 * record，taskSpecWithModel 对 `""` 仍带键，引擎侧「压掉 defaultModelSelection」
 * 会经空串路径静默回归。四处水合点（entry 派生视图 / manifest 派生视图 / 孤儿合并 / binding
 * 检查）统一归一。
 */
function modelOrUndefined(v: string | undefined): string | undefined {
  return v !== undefined && v.trim() !== "" ? v : undefined;
}

// ============================================================
// 缓存/戳类型（FileCache 族——容器 scanFile/reconstructAll 与本文件派生视图共享）
// ============================================================

/** 缓存校验戳（mtime+size 双因子——append-only jsonl 必变 size；sidecar 覆盖写必变 mtime）。 */
export interface Stamp {
  mtimeMs: number;
  size: number;
}

/** sidecar 状态矩阵输入（buildLightRecord / getFullRecord 共享）。
 *  [U4a / D3b (a)] alive 维度已随 externalInstance 派生视图移除——非终态统一兜底 running，
 *  探活读侧由 (a′)(a″) 的 findForeignLiveInstance 现查探针承担（不在重建缓存）。 */
export interface SidecarMatrix {
  /** 终态 sidecar（.state 优先，兼容旧 .finalized/.cancelled 归一）。undefined = 未终态化。 */
  state: BindingMarker | undefined;
  /** jsonl mtime（light 分支 2 的 endedAt 近似——finalize 后文件不再变化）。 */
  jsonlMtimeMs: number;
  /** 全量重建可得的精确结束时间（最后 entry ts）；light 传 undefined 回落 mtime。 */
  fullEndedAt?: number;
}

/**
 * per-file 缓存条目（[perf] 两级设计）。
 *
 *   light：头部 identity + sidecar 状态矩阵（列表扫描产出，详情字段缺省）
 *   full ：懒加载的完整重建（getFullRecord 按需补 turns/eventLog/result）。
 *          full === light 是哨兵（「已尝试但无详情可补」，如无 assistant message
 *          的文件），避免重复全文重读；stat 戳变化时随 light 一起重置重试。
 *
 * 校验：jsonl + 终态 sidecar + record 绑定（[UF-1]）的 stat 戳对比（终态戳为该组文件 .state/.finalized/.cancelled 的合并戳，见 state-marker.statStateStamp；[U4a / D3b (a)] alive 戳已随 externalInstance 派生视图移除——light 态不依赖 .alive，探活读侧走现查探针）。任何写操作至少改变一个戳 →
 * 只重建该文件，其余 N-1 个复用缓存（statSync 毫秒级，取代旧的整体失效重扫）。
 */
export interface FileCacheEntry {
  /** tagged union 判别（负缓存条目为 true）。显式声明 false 供 TS narrowing。 */
  negative?: false;
  light: SubagentRecordView;
  full: SubagentRecordView | undefined;
  jsonl: Stamp;
  /** [UF-1] record 绑定 sidecar 戳（null = 无绑定文件）。 */
  binding: Stamp | null;
  /**
   * 事件文件（`<recordsDir>/<id>.events`）戳（null = 无事件文件/无 id）。
   * 缓存键的第四维：回合落定写在 jsonl 末次写入**之后**，只比 jsonl 会漏掉落定变化
   * ——索引/缓存命中会端出过期的终态。
   */
  events: Stamp | null;
  /** 最近一次重建时读到的终态 sidecar 内容（校验命中路径复用，不重读文件）。 */
  stateMarker: BindingMarker | undefined;
}

/** 负缓存条目：确认无 identity 的文件（损坏/异构）。缓存「没有」这一事实，
 *  避免每回合扫描都全文 fallback 重读（全文读是 fallback 的成本主体）。 */
export interface NegativeFileEntry {
  negative: true;
  jsonl: Stamp;
  /** [UF-1] 绑定戳纳入负缓存：绑定文件后到（run 应答回填点落盘）改变戳，
   *  打破负缓存触发重探测——「先扫描后绑定落盘」时序的恢复能力锚点。 */
  binding: Stamp | null;
}

/** fileCache 值类型：正常条目或负缓存条目。 */
export type FileCacheValue = FileCacheEntry | NegativeFileEntry;

/** scanFile 单文件本回合 stat 戳集合（jsonl + record 绑定写侧戳；[U4a / D3b (a)] alive
 *  戳退役——light 态不依赖 .alive，省去每文件一次 statSync）。binding 戳在统计/身份
 *  读侧换源事件流后只剩缓存键职责（绑定写点仍在——写点退场是后续批次），写侧每次
 *  覆盖写都会变 mtime，仍能正确击穿缓存。 */
export interface FileStamps {
  jsonl: Stamp;
  binding: Stamp | null;
}

// ============================================================
// 排序与 manifest 状态映射
// ============================================================

/** status → 排序优先级（值小排前）：running < idle。
 *  [U2 两态] 永久会话模型：running（在途）排前，idle（已收尾/等续聊）随后；
 *  旧 closed 终态排序位随终态概念删除折入 idle（closedReason 遗留位区分死因）。 */
const STATUS_PRIORITY: Record<SubagentExecutionStatus, number> = {
  running: 0,
  idle: 1,
};

/** 排序比较器：status priority（running<failed<cancelled<done）+ startedAt desc。 */
export function compareRecords(a: SubagentRecordView, b: SubagentRecordView): number {
  const pdiff = STATUS_PRIORITY[a.status] - STATUS_PRIORITY[b.status];
  if (pdiff !== 0) return pdiff;
  return b.startedAt - a.startedAt; // 新→旧
}

/**
 * [v13.1 波 7 收编登记] manifest status → SubagentExecutionStatus 读侧单点（兼容读，非派生）：
 *
 * 权威源链：活态/事件流域的 status 唯一派生点 = record-status-projection
 * （deriveSubagentStatusFromEvents，波 5）；本函数是 **受限遗留双写的兼容读面**——输入是
 * manifest 快照（session-reader 直读主路径数据源，停写需其先切，副本剃刀 #5），
 * 不是事件流也不是 v2 条目，故不并入投影函数族；退役条件 = session-reader 切换
 * 后 manifest.status 停写（design.md「受限遗留」条款）。与投影的一致性由写侧保证
 * （manifest executionStatus 与 fold.status 同点物化）。
 *
 * manifest 写 running/closed/cancelled 三态（SubagentManifest.status union——
 * session-reader 兼容契约，保留），但磁盘文件可能陈旧（含历史 "completed"/"failed"/
 * "error" 值、被外部篡改）。越界值返回 null——manifestToSubagent 据此返回 null，
 * collectRecords 跳过损坏 record 并 console.warn，不因单个坏文件崩溃。
 *
 * [U2 两态迁移] 旧终态三值（closed/completed/failed/cancelled）统一映射 idle；
 * closedReason 兼容位由 manifestToSubagent 映射（桥接不变量：idle ∧ closedReason
 * 有值 ⟺ 旧终态形态）。
 *
 * 提取为纯函数：同时解决 PR#85 反射问题（三元 + `as SubagentExecutionStatus` cast）。
 * [HISTORICAL] SP-1 重构：旧 "completed" → closed，旧 "failed" → closed（L1 统一终态）。
 */
function mapManifestStatus(s: string): SubagentExecutionStatus | null {
  if (s === "closed") return "idle";
  if (s === "completed") return "idle"; // 向后兼容旧 manifest 数据
  if (s === "failed") return "idle";     // 向后兼容旧 manifest 数据
  if (s === "running") return "running";
  if (s === "cancelled") return "idle"; // v4 B-1: manifest cancelled 折入终态（closedReason 信息丢失，manifest 仅诊断辅助）
  return null; // 越界=数据损坏（含历史 "error" 值），返回 null 让调用方跳过
}

/**
 * [U8 / §3.2.8 双写回读] manifest → SubagentExecutionStatus 的读侧单点：executionStatus
 * （两态权威词）在场且合法时**优先**——旧三态 status 只是 session-reader 下行派生视图，
 * settle 产物（legacy running + executionStatus idle）按权威词读回 idle，闭环
 * 「写侧下行映射不污染读侧占用判定」。executionStatus 缺失/越界（旧 manifest /
 * 外部写入垃圾）回落 mapManifestStatus（legacy status 越界仍返回 null 跳过——
 * 双字段全坏 = 数据损坏，维持既有 skip 语义）。
 */
function manifestStatusToExecution(m: SubagentManifest): SubagentExecutionStatus | null {
  if (m.executionStatus === "idle" || m.executionStatus === "running") return m.executionStatus;
  return mapManifestStatus(m.status);
}

/**
 * [subagent-observability §3.3.4 失联清点] manifest 快照在途判定（清点候选枚举的
 * 唯一通道——禁止全量事件流重放 fold 判定在途态，P0-25 红线）：快照两态权威词
 * executionStatus 优先、越界/缺席回落 legacy status 映射（与 manifestStatusToExecution
 * 同一套读侧判据——本函数是其谓词形态，同文件同源防漂移）。
 * true = 快照停在回合在途形态（回合开始写点随 u3 落 manifest 派生视图——running 快照与
 * 在途回合一一对应；回合结束写点刷 idle）。候选仍须经落定未写确认（settleRound 的
 * 事件先落、manifest 后刷的崩溃半更新窗），确认通道在 sweep 编排侧。
 */
export function manifestSnapshotInFlight(m: SubagentManifest): boolean {
  return manifestStatusToExecution(m) === "running";
}

// ============================================================
// entry 重建族（主 session「每 id 末条 subagent-record entry」→ SubagentRecordView）
// ============================================================

/** unknown → subagent-record entry 的运行时检查（taste/no-unsafe-cast：断言前收窄）。 */
function asSubagentRecordEntry(o: unknown): { id: string; data: Record<string, unknown> } | null {
  if (typeof o !== "object" || o === null) return null;
  const obj = o as Record<string, unknown>;
  if (obj.type !== "custom" || obj.customType !== SUBAGENT_RECORD_CUSTOM_TYPE) return null;
  if (typeof obj.data !== "object" || obj.data === null) return null;
  const data = obj.data as Record<string, unknown>;
  return typeof data.id === "string" ? { id: data.id, data } : null;
}

/**
 * [登记 §3.3] 主 session 全文 → 每 id 的 v2 条目对（registered / settled，后写覆盖）。
 *
 * v 门内联（classifySubagentRecordEntryData 单源）：非当前版本 / 未知 kind 的行跳过
 * 而非猜测——v1 全量快照形态已随兼容层删除，旧形态不进任何解析路径（零幻影）。
 * 快过滤与 collectV2EntryState 同款（customType 子串）。
 */
export interface V2EntryPair {
  registered?: SubagentRecordRegisteredEntryData;
  settled?: SubagentRecordSettledEntryData;
}

export function collectV2EntryPairs(content: string): Map<string, V2EntryPair> {
  const byId = new Map<string, V2EntryPair>();
  for (const line of content.split("\n")) {
    if (!line.includes(SUBAGENT_RECORD_CUSTOM_TYPE)) continue; // 快过滤：绝大多数行不是本类型
    let entry: { id: string; data: Record<string, unknown> } | null = null;
    try {
      entry = asSubagentRecordEntry(JSON.parse(line));
    } catch (err) {
      // 截断/异构行跳过（主文件末行可能正被写入）——行级 best-effort，debug 留痕
      logger.debug("[subagents] v2 entry scan: skip unparsable line", {
        reason: err instanceof Error ? err.message : String(err),
      });
    }
    if (entry === null) continue;
    const verdict = classifySubagentRecordEntryData(entry.data);
    if (!verdict.ok) {
      logger.debug("[subagents] v2 entry scan: skip non-current subagent-record entry", {
        id: entry.id,
        reason: verdict.reason,
      });
      continue;
    }
    const pair = byId.get(entry.id) ?? {};
    if (verdict.entry.kind === "registered") pair.registered = verdict.entry;
    else pair.settled = verdict.entry;
    byId.set(entry.id, pair);
  }
  return byId;
}

/**
 * 引擎域回落（v2PairToRecord 拆出）：settled 条目字段优先，缺终态条目时回落
 * journal bound 事件（条目契约不承载 engine/engineHandle/sessionFile——引擎定位
 * 的权威源在运行态 journal）。sessionFile 的 bound 回落拒绝空串（bound 事件
 * sessionFile 必填但写侧可能落 ""，与 modelOrUndefined 同款归一纪律）。
 */
function v2EngineDomain(
  settled: SubagentRecordSettledEntryData | undefined,
  bound: RecordBoundEvent | undefined,
): Pick<SubagentRecordView, "engine" | "engineHandle" | "sessionFile"> {
  const engine = settled?.engine ?? bound?.engine;
  const engineHandle = settled?.engineHandle ?? bound?.engineHandle;
  const sessionFile = settled?.sessionFile
    ?? (bound !== undefined && bound.sessionFile !== "" ? bound.sessionFile : undefined);
  return {
    sessionFile,
    ...(engine !== undefined ? { engine } : {}),
    ...(engineHandle !== undefined ? { engineHandle } : {}),
  };
}

/**
 * 终端统计域（v2PairToRecord 拆出）：settled 条目的终局统计与结果字段。缺省纪律：
 * 无终态条目（running 态）turns/totalTokens 归 0，endedAt/result/error 缺席为
 * undefined，model 经空串归一（见 modelOrUndefined 注释）。
 */
function v2SettledOutcome(
  settled: SubagentRecordSettledEntryData | undefined,
): Pick<SubagentRecordView, "endedAt" | "turns" | "totalTokens" | "model" | "thinkingLevel" | "result" | "error"> {
  return {
    endedAt: settled?.endedAt,
    turns: settled?.turns ?? 0,
    totalTokens: settled?.totalTokens ?? 0,
    model: modelOrUndefined(settled?.model),
    thinkingLevel: settled?.thinkingLevel,
    result: settled?.result,
    error: settled?.error,
  };
}

/**
 * [登记 §3.3] v2 条目对 → SubagentRecordView（entry 面重建）。
 *
 * 身份域取注册条目（缺注册条目的终态行不成实体——身份无所出，返回 null）；终局域取
 * 终态条目；运行态记录（无终态条目）的引擎域回落 journal 的 bound 事件（条目契约
 * 不承载 engine/sessionFile，回落组装见 v2EngineDomain）。
 *
 * 缺省纪律：v2 条目契约不承载的字段（patchFile / worktree / round / closedReason /
 * batchFinalized / 详情域）一律缺席——与 runtime 派生视图 projectV2Subagent 同口径，
 * 这些字段的权威源在 manifest 与子 session 文件。
 */
export function v2PairToRecord(
  id: string,
  pair: V2EntryPair,
  bound?: RecordBoundEvent,
): SubagentRecordView | null {
  const registered = pair.registered;
  if (registered === undefined) return null;
  // 损坏身份域（agent / task / startedAt 缺失或类型漂移）→ 拒绝重建（零幻影）：
  // 分类只认 v/kind（形态合法 ≠ 载荷可用），字段级检查与旧 v1 重建路径同款——
  // 消费方（scanLastRecordEntries / 纠偏判定）据此跳过并 warn 留痕。
  if (
    typeof registered.agent !== "string" ||
    typeof registered.task !== "string" ||
    typeof registered.startedAt !== "number"
  ) {
    return null;
  }
  const settled = pair.settled;
  return {
    id,
    agent: registered.agent,
    task: registered.task,
    slug: registered.slug,
    // [v13.1 波 7 收编登记] status = v2 条目定界派生（「有终态条目 → idle，无 →
    // running」）：输入域 = v2 条目（无事件流的重建面——entry-only / zcode），事件流
    // 在场时由 fold.status 投影定态（record-status-projection 唯一派生点），两域边界
    // 语义等价性由 record-status-projection.test.ts 的跨域对拍测试机检（同数据上
    // 「settled 在场」⟺「fold settled 在场」→ 同值 idle/running）。本函数是条目域
    // 的投影表达，非第二套独立推导。
    status: settled !== undefined ? "idle" : "running",
    ...(settled?.stopReason !== undefined ? { stopReason: settled.stopReason } : {}),
    ...(settled?.outcome !== undefined ? { outcome: settled.outcome } : {}),
    mode: "background",
    startedAt: registered.startedAt,
    rootSessionId: registered.rootSessionId,
    parentRecordId: registered.parentRecordId,
    depth: registered.depth,
    origin: registered.origin,
    parentRunId: registered.parentRunId,
    stepIndex: registered.stepIndex,
    ...v2SettledOutcome(settled),
    eventLog: [],
    displayItems: [],
    ...v2EngineDomain(settled, bound),
  };
}



/**
 * [U7 / §3.2.6] record 的 zcode 锚（cold-lookup transcriptAnchorOf 派生单点的 zcode
 * 筛选形态——显式 transcriptRef 优先 / engineHandle.sessionRef 单源）。pi record 恒
 * undefined（sessionFile 载体在，锚分派的 pi 路径优先）。
 */
export function zcodeRefOf(record: SubagentSession): ZcodeTranscriptRef | undefined {
  const anchor = transcriptAnchorOf(record);
  return anchor !== undefined && isZcodeTranscriptRef(anchor) ? anchor : undefined;
}

/** 未知 JSON 的 plain-object 判定（isEngineHandleShape / isValidModelOverrideShape
 *  读侧形状检查的公共口径——数组与 null 不算对象）。 */
function isPlainObjectShape(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** engineHandle entry 值的运行时 guard（未知 JSON 不裸收；形状与 runtime 读侧
 *  subagent-engine-history 的 extractRecordEngineHandle 检查语义对齐：poolKey
 *  必有非空 string + sessionRef 值全 string 才收，eventsPath 可选 string）。 */
export function isEngineHandleShape(
  v: unknown,
): v is { sessionRef: Record<string, string>; eventsPath?: string; poolKey: string } {
  if (!isPlainObjectShape(v)) return false;
  if (typeof v.poolKey !== "string" || v.poolKey.length === 0) return false;
  if (!isPlainObjectShape(v.sessionRef)) {
    return false;
  }
  for (const value of Object.values(v.sessionRef)) {
    if (typeof value !== "string") return false;
  }
  if (v.eventsPath !== undefined && typeof v.eventsPath !== "string") return false;
  return true;
}


// ============================================================
// 戳工具与 sidecar 读取
// ============================================================

/** stat 戳（不存在 → null）。 */
export function statStamp(p: string): Stamp | null {
  try {
    const s = fs.statSync(p);
    return { mtimeMs: s.mtimeMs, size: s.size };
  } catch {
    return null;
  }
}

export function sameStamp(a: Stamp, b: Stamp): boolean {
  return a.mtimeMs === b.mtimeMs && a.size === b.size;
}

/** SubagentClosedReason 合法值集合（binding 快照 closedReason 校验用：外部损坏/手写垃圾内容 → 视为缺失）。
 * SSOT = types.ts CLOSED_REASONS 可写终态原因清单，此处仅建 Set 索引（避免第二份字面量清单漂移）。 */
const CLOSED_REASONS: ReadonlySet<string> = new Set(CLOSED_REASON_LIST);

/** 值是否为合法的 SubagentClosedReason 字面量（disconnected 只作历史数据读侧兜底，不接受写入）。 */
export function isValidClosedReason(value: string | undefined): value is SubagentClosedReason {
  return value !== undefined && CLOSED_REASONS.has(value);
}

/** 覆盖记录 ref 字段的形状检查（provider/modelId 全 string 才收）。 */
function isValidModelOverrideRefShape(v: unknown): v is { provider: string; modelId: string } {
  return isPlainObjectShape(v) && typeof v.provider === "string" && typeof v.modelId === "string";
}

/**
 * manifest 覆盖记录字段的读侧形状检查（isEngineHandleShape 同款口径——未知 JSON 不裸收，
 * 外部写入垃圾归一 undefined）。
 */
function isValidModelOverrideShape(
  v: unknown,
): v is { ref: { provider: string; modelId: string }; thinkingLevel?: string; setAt: number } {
  if (!isPlainObjectShape(v)) return false;
  if (typeof v.setAt !== "number") return false;
  if (v.thinkingLevel !== undefined && typeof v.thinkingLevel !== "string") return false;
  return isValidModelOverrideRefShape(v.ref);
}

/**
 * ModelOverride 规范拷贝单点（record/fold/manifest 各载体间的字段级复制——thinkingLevel
 * 缺省不落键，消费方 `'thinkingLevel' in obj` 判定与序列化键集恒定）。此前 fold→light 补
 * 派生视图 / 终态 manifest / derived manifest / 水合四处手写同构 spread，收拢防第三处副本漂移。
 */
function copyModelOverride(o: {
  ref: { provider: string; modelId: string };
  thinkingLevel?: string;
  setAt: number;
}): { ref: { provider: string; modelId: string }; thinkingLevel?: string; setAt: number } {
  return {
    ref: o.ref,
    ...(o.thinkingLevel !== undefined ? { thinkingLevel: o.thinkingLevel } : {}),
    setAt: o.setAt,
  };
}

export function sameNullableStamp(a: Stamp | null, b: Stamp | null): boolean {
  if (a === null || b === null) return a === b;
  return sameStamp(a, b);
}

/** 缓存条目与本回合 stat 戳全同（jsonl + 终态 sidecar + record 绑定，null 语义对齐）→ 零读取复用。 */
export function isFreshCache(cached: FileCacheValue, stamps: FileStamps, events: Stamp | null): boolean {
  if (!sameStamp(cached.jsonl, stamps.jsonl) || !sameNullableStamp(cached.binding, stamps.binding)) {
    return false;
  }
  // 负缓存无 id → 无事件文件可对账（只比 jsonl）。
  return cached.negative === true ? true : sameNullableStamp(cached.events, events);
}

/**
 * identity 三级定位——头部 64KB（首回合会话，~34%）→ 尾部 64KB（续聊场景最后一回合
 * session_start 追加，~65%）→ 全文 fallback（~0.2%）。均不解析 message entries。
 * size ≤ 头部读取上限时 head 读到的即全文，tail/anywhere 只会重复读同一份内容——
 * 直接判负（head miss = 全文无 identity），省去同内容两连读。
 */
export function detectIdentity(file: string, size: number): IdentityHeaderRecon | undefined {
  return size <= IDENTITY_HEAD_BYTES
    ? readIdentityHeader(file)
    : readIdentityHeader(file) ?? readIdentityTail(file) ?? readIdentityAnywhere(file);
}

/**
 * 折叠状态 → 终态落定（`.state` sidecar 退场的桥，① 读侧换源的落点）。
 *
 * 产出形态 = { status: "idle", reason, endedAt }（`BindingMarker` 的现役 idle 形态）：
 *   - `record-settled` 在场 → 终局落定（endedAt 用事件自带时间）；
 *   - 否则 `record-execution-idle` **且它是最后一条事件** → 回合落定（endedAt 用该事件
 *     时间；记录停在回合结束未终局）；
 *   - 其余 → undefined（无落定 = 在途中断，与 sidecar 缺席同语义）。
 *
 * 「回合落定须是最后一条事件」不是细节而是必需：续回合记录（round-idle 之后又
 * round-started）若仍按上一条 round-idle 映射，会把上一回合的停因当成当前停因写进
 * 运行中的记录——与 journal 派生视图侧「回合开始清残留死因」同一条语义（`lastEvent` 判定）。
 *
 * 纯函数：不做旧格式上行映射（那是 sidecar 存量兼容范围，随 sidecar 一起退场）。
 */
export function stateMarkerFromFold(fold: RecordEventFoldState | undefined): BindingMarker | undefined {
  if (fold === undefined) return undefined;
  if (fold.settled !== undefined) {
    return { status: "idle", reason: fold.settled.stopReason, endedAt: fold.settled.endedAt };
  }
  if (fold.roundIdle !== undefined && fold.lastEvent === fold.roundIdle) {
    return { status: "idle", reason: fold.roundIdle.stopReason, endedAt: fold.roundIdle.ts };
  }
  return undefined;
}

// ============================================================
// [② 读侧换源] fold 统计域派生视图（binding 统计快照的读侧接替面）
// ============================================================

/** fold 统计域派生视图（undefined = 该维无事件可派生，调用方保持缺省）。 */
export type FoldStatistics = {
  /** 当前回合计数（round-started / reopened 携带）。 */
  round: number | undefined;
  /** 回合统计快照（settled 终值或回合结束过程快照）。 */
  turns: number | undefined;
  totalTokens: number | undefined;
  /** 落定时间（settled.endedAt / 回合落定 ts）。 */
  endedAt: number | undefined;
};

const EMPTY_FOLD_STATISTICS: FoldStatistics = {
  round: undefined,
  turns: undefined,
  totalTokens: undefined,
  endedAt: undefined,
};

const emptyStatsWithRound = (round: number | undefined): FoldStatistics =>
  round === undefined ? { ...EMPTY_FOLD_STATISTICS } : { ...EMPTY_FOLD_STATISTICS, round };

/**
 * [② 读侧换源] 落定形统计（light 重建派生视图用）：`record-settled` 在场取终值
 * （turns/totalTokens/endedAt 均为终局定稿）；未终局且回合落定是**最后一条事件**
 * 时取回合结束快照（endedAt 用该事件 ts）；其余（在途 / 回合中续跑）不派生。
 *
 * 「回合落定须是最后一条事件」与 {@link stateMarkerFromFold} 同一条 lastEvent
 * 语义：续回合记录若按上一条 round-idle 映射，会把上一回合的统计当成当前态写进
 * 运行中的记录。
 */
export function receiptStatisticsFromFold(fold: RecordEventFoldState | undefined): FoldStatistics {
  if (fold === undefined) return EMPTY_FOLD_STATISTICS;
  const settled = fold.settled;
  const idleReceipt =
    settled !== undefined
      ? settled
      : fold.roundIdle !== undefined && fold.lastEvent === fold.roundIdle
        ? fold.roundIdle
        : undefined;
  if (idleReceipt === undefined) {
    return emptyStatsWithRound(fold.round);
  }
  return {
    round: fold.round,
    turns: idleReceipt.turns,
    totalTokens: idleReceipt.totalTokens,
    endedAt: settled !== undefined ? settled.endedAt : idleReceipt.ts,
  };
}

/**
 * [U7 / §3.2.7 统计口径单基准 + subagent-model-switch §6.2] fold → light 补派生视图
 * （store 扫描探测路径装配后调用）：统计域换源折叠（round/totalTokens/turns/endedAt
 * 在场即派生）+ 覆盖记录补派生视图（fold 有覆盖帧时 light 补带 modelOverride，冷复活
 * 水合与内存表重建据此恢复）。索引命中路径不派生——覆盖帧追加必改 events 戳（缓存键
 * 第四维）→ 索引条目过期 → 落回探测分支，构造性无丢失窗口。
 */
export function projectFoldToLight(
  light: SubagentRecordView,
  fold: RecordEventFoldState | undefined,
): void {
  const stats = receiptStatisticsFromFold(fold);
  if (stats.round !== undefined) light.round = stats.round;
  if (stats.totalTokens !== undefined) light.totalTokens = stats.totalTokens;
  if (stats.turns !== undefined) light.turns = stats.turns;
  if (stats.endedAt !== undefined) light.endedAt = stats.endedAt;
  if (fold?.modelOverride !== undefined) {
    light.modelOverride = copyModelOverride(fold.modelOverride);
  }
  // [subagent-observability §3.3.3/§3.3.6] 回合落定事实快照派生视图（fold 的回合落定
  // 帧 → lastRound）——重启后 fold 重建路径的内存读侧恢复源（与内存写点 rec.lastRound
  // 同形）。result/turns 事实在落定帧上（resultSummary 摘要锚 + turns 快照），随
  // lastRound 事实字段一并派生（list 消费方零二次查询）。
  const lastRound = lastRoundFromFold(fold);
  if (lastRound !== undefined) light.lastRound = lastRound;
}

/**
 * [subagent-observability §3.3.6] 回合落定帧 → lastRound 读模型（fold 重建路径与
 * fold 直查通道共用的纯派生单点）。result 取落定帧 resultSummary 摘要锚（空串 =
 * 无文本输出——§3.3.3 空正文语义）；turns 取帧累计回合数快照；事实字段（engineStopReason/failure/promptDisposition/usage/retryAttempts/observations/stderrTeePath）直读透传。
 * undefined = fold 缺席或无回合落定（从未收尾 / 存量旧帧）。
 */
export function lastRoundFromFold(
  fold: RecordEventFoldState | undefined,
): SubagentLastRoundView | undefined {
  const receipt = fold?.roundIdle;
  if (receipt === undefined) return undefined;
  return {
    ...(receipt.engineStopReason !== undefined ? { engineStopReason: receipt.engineStopReason } : {}),
    ...(receipt.failure !== undefined ? { failure: receipt.failure } : {}),
    ...(receipt.promptDisposition !== undefined ? { promptDisposition: receipt.promptDisposition } : {}),
    ...(receipt.resultSummary !== undefined ? { result: receipt.resultSummary } : {}),
    ...(receipt.turns !== undefined ? { turns: receipt.turns } : {}),
    ...(receipt.usage !== undefined ? { usage: receipt.usage } : {}),
    ...(receipt.retryAttempts !== undefined ? { retryAttempts: receipt.retryAttempts } : {}),
    ...(receipt.observations !== undefined ? { observations: receipt.observations } : {}),
    // 回合落定时点（帧 ts = settle 写点事实——与内存写点 lastRound.settledAt 同值单源）。
    settledAt: receipt.ts,
    ...(receipt.stderrTeePath !== undefined ? { stderrTeePath: receipt.stderrTeePath } : {}), // [§3.3.6] 诊断引用透传（仅引用不假设永存）。
    // [B4 已删除字段] swept 派生视图透传随退役删除（同 assembly/types.ts 登记）。
  };
}

/**
 * [② 读侧换源] 基线形统计（revive 水合用）：settled ?? 最近回合结束快照——**无**
 * last-event 检查。对齐 binding settle 快照的原语义（settle 写点落终值，回合中崩溃
 * 时上一回合快照仍是有效基线）：max 合并语义下取最近快照比取空更接近真值。
 */
export function baselineStatisticsFromFold(fold: RecordEventFoldState | undefined): FoldStatistics {
  if (fold === undefined) return { ...EMPTY_FOLD_STATISTICS };
  const snapshot = fold.settled ?? fold.roundIdle;
  if (snapshot === undefined) {
    return emptyStatsWithRound(fold.round);
  }
  return {
    round: fold.round,
    turns: snapshot.turns,
    totalTokens: snapshot.totalTokens,
    endedAt: fold.settled !== undefined ? fold.settled.endedAt : snapshot.ts,
  };
}

// ============================================================
// [W1 / U2b] 身份派生视图（fold 路径——唯一身份权威）
// ============================================================
//
// [身份换源第二步] 旧「三级优先级（fold > binding > manifest）参考实现」随 binding
// 兜底路径一并退场：事件流已是身份权威，项目未上线无存量数据、不留兼容读——生产扫描
// 路径的身份基底 = identity entry → {@link identityFromFold}（record-store.scanFile），
// binding 读侧零生产读路径（state-marker.ts 只剩读写原语与写侧 merge）。

/** unknown → string | undefined（JSON 值安全读取；entryStr 同形，身份解析节局部）。 */
function optStr(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

/** unknown → number | undefined（JSON 值安全读取；entryNum 同形）。 */
function optNum(v: unknown): number | undefined {
  return typeof v === "number" ? v : undefined;
}

/** fold 身份域检查派生视图（record-created 必需标量校验 + optional 域安全读取归一）。 */
interface FoldIdentityFields {
  id: string;
  agent: string;
  task: string;
  slug: string;
  mode: ExecutionMode;
  startedAt: number;
  rootSessionId: string | undefined;
  parentRecordId: string | undefined;
  depth: number;
  origin: SubagentOrigin | undefined;
  parentRunId: string | undefined;
  stepIndex: number | undefined;
  /** [M1] 组身份（record-created 帧读入；缺席 = 不成组）。 */
  groupId: string | undefined;
}

/**
 * fold 身份域归一（record-store 补齐 origin 消费单源——[S3b origin 补齐] 见
 * record-store.probeAndCache）：record-created 必需标量校验 + optional 域安全读取。
 * identity entry 写点（subagent-workflow session-lifecycle appendSubagentIdentityEntry）
 * 载荷缺 origin/parentRunId 期，fold（record-created 帧，宿主 register 恒写 origin）
 * 是这两域唯一可靠的重建源——归一判据单源，禁止调用方裸读 fold.identity 裸收 JSON 值。
 */
export function identityFromFoldSource(fold: RecordEventFoldState | undefined): FoldIdentityFields | undefined {
  const identity = fold?.identity;
  if (identity === undefined) return undefined; // 残文件/全坏行形态（record-events 注释）
  if (
    typeof identity.id !== "string" ||
    typeof identity.agent !== "string" ||
    typeof identity.task !== "string" ||
    typeof identity.slug !== "string" ||
    typeof identity.startedAt !== "number" ||
    typeof identity.depth !== "number" ||
    identity.mode !== "background"
  ) {
    logger.debug("[subagents] identity resolve: corrupt record-created identity, treating as absent", {
      id: identity.id,
    });
    return undefined;
  }
  return {
    id: identity.id,
    agent: identity.agent,
    task: identity.task,
    slug: identity.slug,
    mode: identity.mode,
    startedAt: identity.startedAt,
    // optional 身份域经安全读取（JSON 值不裸收）
    rootSessionId: optStr(identity.rootSessionId),
    parentRecordId: optStr(identity.parentRecordId),
    depth: identity.depth,
    origin: identity.origin === "workflow" || identity.origin === "tool" ? identity.origin : undefined,
    parentRunId: optStr(identity.parentRunId),
    stepIndex: optNum(identity.stepIndex),
    groupId: optStr(identity.groupId),
  };
}

/**
 * [身份换源] fold 身份域 → light 身份基底（IdentityHeaderRecon 同形派生视图）。
 *
 * 子文件没有 identity entry 时，身份域改由事件流折叠取得（事件流是唯一事实源）：
 * 身份域 + model/thinkingLevel/worktree 全部取 fold 的 record-created 载荷（这些
 * 字段读侧的唯一来源；worktree 缺席 = 未启用，不回落 false），sessionFile 取调用方
 * 传入的子文件路径（引擎绑定域属 record-bound 帧，列表扫描的 base 必须携带本文件
 * 路径），forkDepth 头部途经信息事件载荷不承载恒 undefined。
 *
 * 形状检查复用 identityFromFoldSource（单源，不复制第二份判据）：身份域损坏 →
 * undefined，调用方按无身份处理（落负缓存）。
 */
export function identityFromFold(
  fold: RecordEventFoldState | undefined,
  file: string,
): IdentityHeaderRecon | undefined {
  const created = fold?.identity;
  if (created === undefined) return undefined; // 残文件/全坏行形态（无身份可派生）
  const resolved = identityFromFoldSource(fold);
  if (resolved === undefined) return undefined; // 身份域损坏（检查单源，降级下一级）
  return {
    id: resolved.id,
    agent: resolved.agent,
    mode: resolved.mode,
    task: resolved.task,
    slug: resolved.slug,
    startedAt: resolved.startedAt,
    rootSessionId: resolved.rootSessionId,
    parentRecordId: resolved.parentRecordId,
    depth: resolved.depth,
    forkDepth: undefined,
    ...(created.worktree !== undefined ? { worktree: created.worktree } : {}),
    origin: resolved.origin,
    parentRunId: resolved.parentRunId,
    stepIndex: resolved.stepIndex,
    ...(resolved.groupId !== undefined ? { groupId: resolved.groupId } : {}),
    model: modelOrUndefined(created.model),
    thinkingLevel: created.thinkingLevel,
    sessionFile: file,
  };
}

// ============================================================
// 身份基底 → light/full 缓存条目 → 重建单规则
// ============================================================

/** identity 基底 + 落定矩阵 → 缓存条目（索引命中与探测重建两分支的公共装配点）。
 *  统计域（round/turns/totalTokens/endedAt）不入本装配点——两分支各自的统计源不同
 *  （探测 = fold 统计派生视图，索引 = 索引自承落定），调用方装配后自行补映射到 light。 */
export function buildFileCacheEntry(
  base: IdentityHeaderRecon,
  file: string,
  stamps: FileStamps,
  state: BindingMarker | undefined,
  events: Stamp | null,
): FileCacheEntry {
  return {
    light: buildRecord(base, {
      state,
      jsonlMtimeMs: stamps.jsonl.mtimeMs,
    }),
    full: undefined,
    jsonl: stamps.jsonl,
    binding: stamps.binding,
    events,
    stateMarker: state,
  };
}

/**
 * [crash 回归加固] 全量重建基底判别谓词：turns 键存在且是 Turn[]。
 * 纯 `"turns" in base` 判键会把泄漏进身份基底的索引统计字段（number 型 turns，
 * 见 record-store.ts identityBaseFromIndexEntry 头注）误判成全量基底——
 * getDisplayItems 迭代 number 抛 TypeError。必须封装为类型谓词而非内联进 if
 * 条件（`"turns" in base && Array.isArray(base.turns)` 内联会在 else 分支产生
 * TS2339 摩擦逼人加 cast）。
 */
function isFullReconBase(base: IdentityHeaderRecon | ReconstructedRecord): base is ReconstructedRecord {
  return "turns" in base && Array.isArray(base.turns);
}

/** identity 基底（头部 light 或全量 recon）+ `.state` 收尾矩阵 → SubagentRecordView（§3.2.4 重建单规则）。
 *  [R4/D6-③] base 直查路径同批归一（存量索引 "" 条目）：索引命中分支经
 *  identityBaseFromIndexEntry 显式装配 IdentityHeaderRecon 直入本函数，R4 升级前
 *  旧写侧落盘的 `model:""` 条目（loadIndex 检查接受 "" 合法 string）经此水合——与
 *  entry/manifest/孤儿合并三水合点同批 modelOrUndefined。 */
export function buildRecord(
  base: IdentityHeaderRecon | ReconstructedRecord,
  m: SidecarMatrix,
): SubagentRecordView {
  let rec: SubagentRecordView;
  if (isFullReconBase(base)) {
    // 全量：turnCount/totalTokens/model/eventLog/displayItems/result/error 齐全。
    rec = {
      id: base.id,
      agent: base.agent,
      slug: base.slug,
      status: "running", // 占位，下方矩阵覆盖
      mode: base.mode,
      startedAt: base.startedAt,
      rootSessionId: base.rootSessionId,
      parentRecordId: base.parentRecordId,
      depth: base.depth,
      // [H2 S3] 来源域落位（identity 面已检查归一）：缺省 undefined = "tool" 语义。
      // [W0 / D1] stepIndex 同族落位（[W0 / D1] run 视图关联键）。
      origin: base.origin,
      parentRunId: base.parentRunId,
      stepIndex: base.stepIndex,
      // [M1] 组身份（fold 重建通道；identity entry 不承载，缺席 = 不成组）。
      groupId: base.groupId,
      endedAt: undefined,
      turns: base.turnCount,
      totalTokens: base.totalTokens,
      model: modelOrUndefined(base.model),
      thinkingLevel: base.thinkingLevel,
      task: base.task,
      currentActivity: undefined,
      eventLog: base.eventLog,
      displayItems: getDisplayItems(base),
      result: base.result,
      error: base.error,
      // [subagent-observability §3.3.5] lastError 随全量重建透传（session jsonl 的
      // 错误事实扫描产物——错误事实只追加语义，跨回合可见）。
      lastError: base.lastError,
      sessionFile: base.sessionFile,
      worktree: base.worktree,
    };
  } else {
    // [crash 回归加固·防御] turns 键存在却非数组 = 索引统计域字段（number 型
    // turns）再次泄漏进身份基底的信号。正常轻量基底无 turns 键（不 warn 防刷屏）；
    // 主修（identityBaseFromIndexEntry 显式装配）到位后本 warn 理论不可达——它是
    // 防御 + 可观测，不是正常路径。按轻量基底降级处理不抛。
    if ("turns" in base) {
      logger.warn(
        "[subagents] 身份基底混入索引统计字段：turns 键存在但非 Turn[]，已按轻量基底降级。" +
          "恢复动作：检查 record-store.ts 的 identityBaseFromIndexEntry 是否被改回 { ...hit } 对象展开写法" +
          "（索引统计域字段 turns/totalTokens 漏进身份基底是冷启动扫描崩溃的根因）",
        { detail: { id: base.id, sessionFile: base.sessionFile, turns: base.turns } },
      );
    }
    // light：详情字段缺省（turns=0/eventLog=[]/result=undefined），getFullRecord 懒补。
    rec = {
      id: base.id,
      agent: base.agent,
      slug: base.slug,
      status: "running", // 占位，下方矩阵覆盖
      mode: base.mode,
      startedAt: base.startedAt,
      rootSessionId: base.rootSessionId,
      parentRecordId: base.parentRecordId,
      depth: base.depth,
      // [H2 S3] 来源域落位（同全量分支）+ [W0 / D1] stepIndex 同族落位。
      origin: base.origin,
      parentRunId: base.parentRunId,
      stepIndex: base.stepIndex,
      // [M1] 组身份（fold 重建通道；同全量分支）。
      groupId: base.groupId,
      endedAt: undefined,
      turns: 0,
      totalTokens: 0,
      model: modelOrUndefined(base.model),
      thinkingLevel: base.thinkingLevel,
      task: base.task,
      currentActivity: undefined,
      eventLog: [],
      displayItems: [],
      result: undefined,
      error: undefined,
      lastError: undefined,
      sessionFile: base.sessionFile,
      worktree: base.worktree,
    };
  }

  // ── [U3 / §3.2.4] 重建单规则：重建一律得 idle，stopReason 取自事件流落定
  //（fold 折出的终局/回合结束帧；无落定则 interrupted-by-restart）。崩溃恢复不再区分
  //「终态不可逆 / 纳管可保留 / 直断 gc」——不存在不可逆终态；崩溃后 running 只在
  // 回合在途时有意义，必然空闲。
  // [v13.1 波 7 收编登记] 本行是 SM-2「崩溃即空闲」恢复规则（进程生死二态），
  // **有意覆盖**事件流投影（fold.status 在崩溃后的 record-execution-started 尾帧上
  // 恒 running——进程已死则事实为 idle）：恢复规则不是第二套派生，是投影结果上的
  // 生存态修正；登记处 = record-events.ts RecordEventFoldState.status 注释（波 5）。
  markReconstructedStatus(rec, "idle");
  if (m.state !== undefined) {
    // 落定（settleSession 写侧经 stateMarkerFromFold 折出，恒 status=idle）：stopReason =
    // 收尾 reason（值域 SubagentStopReason；非法/缺失 → interrupted-by-restart——「死因不可考
    // = 被打断」同族兜底）。closedReason 不写（settle 产出的 idle 无旧终态遗留位，
    // live ≡ reload 与内存 settleSession 形态构造性一致）；endedAt 不派生（内存 settle
    // 非终态不写 endedAt——落定时间留给 binding 快照侧，U7 统计口径消费）。
    // 旧 sidecar 落定的上行映射（cancelled/finalized → interrupted/disconnected）已随
    // `.state` 读侧退场删除：m.state 唯一来源 = stateMarkerFromFold，不产旧格式 status。
    const reason = m.state.reason?.trim();
    rec.stopReason = isValidStopReason(reason) ? reason : "interrupted-by-restart";
  } else {
    // 无 sidecar：在途中断（崩溃）或尚未收尾（§3.2.4「文件不存在」行）——
    // interrupted-by-restart 展示值（G2：为什么停；U6 起参与 isOccupied 判定）。
    // closedReason 不写（无终态遗留位 → legacy 派生视图 running「活跃会话」）、endedAt
    // 不写（非终态）。
    rec.stopReason = "interrupted-by-restart";
  }
  return rec;
}

// ============================================================
// manifest 派生视图族（读侧 manifestToSubagent + 写侧 terminal/batch/derived）
// ============================================================

/** 终态 manifest 派生视图（markFinalized/markCancelled 共用；对齐 writeManifestBestEffort
 *  现状派生视图——status 统一 closed，closedReason 随派生视图携带）。
 *  [U4c / G2 词汇双写] executionStatus（SubagentExecutionStatus 两态）随终态写侧双写——
 *  旧 status 三态是 session-reader 直读的派生视图字段（永久保留），新字段是内部权威
 *  词汇的写侧过渡锚（D5 词汇全景①③并存）。[U2 两态] 内部权威词汇无 closed——
 *  终态化后的 executionStatus = idle（closedReason 遗留位区分死因）。
 *  [U8 / B-restart] engine/engineHandle 域随终态派生视图下行（zcode 终态 record 的
 *  manifest 兜底锚，与 derived/batch 派生视图同域）。 */
export function terminalManifestRecord(record: SubagentSession): SubagentManifest {
  return {
    id: record.id,
    rootSessionId: record.rootSessionId ?? "",
    parentRecordId: record.parentRecordId,
    agentName: record.agent,
    status: "closed",
    executionStatus: "idle",
    closedReason: record.closedReason,
    createdAt: record.startedAt,
    completedAt: record.endedAt ?? Date.now(),
    sessionFile: record.sessionFile,
    task: record.taskPrompt,
    slug: record.slug,
    model: record.model,
    engine: record.engine,
    engineHandle: record.engineHandle,
    // [H2 W1 / D3 缺陷五] 来源身份与覆盖记录随终态派生视图下行（与 derived 派生视图同域）。
    ...(record.origin === "workflow" ? { origin: "workflow" as const } : {}),
    ...(record.parentRunId !== undefined ? { parentRunId: record.parentRunId } : {}),
    ...(record.stepIndex !== undefined ? { stepIndex: record.stepIndex } : {}),
    // [M1] 组身份随终态派生视图下行（派生索引可丢可重建；缺席不落键）。
    ...(record.groupId !== undefined ? { groupId: record.groupId } : {}),
    ...(record.modelOverride !== undefined
      ? { modelOverride: copyModelOverride(record.modelOverride) }
      : {}),
  };
}

/**
 * [U2 两态桥接 + U8 / §3.2.8] 旧 status 三态（session-reader 兼容契约）的派生单点。
 * 判定序（先命中先出）：
 *   1. idle ∧ closedReason 有值（桥接不变量「旧 closed 终态」读形态——现役生产者仅
 *      workflow D7 例外族（旧监督器放弃支已随 924ace33f 清退））→
 *      cancelled（reason='cancelled'）/ closed 二分；
 *   2. 其余（running / 回合之间 idle（settleSession 无 closedReason）/ close 收尾
 *      record）→ running
 *      （session-reader 视角的活跃成员，§3.2.8 行为变化声明：可续聊 record =
 *      活跃会话——settle/回合结束后 stopReason=interrupted/completed/failed 的 record
 *      也映射 running，
 *      「为什么停」经 executionStatus + 下游 stopReason 通道表达，不翻旧终态：
 *      settle 的 record 仍可 message 续聊，映射 closed 会让旧版把它当已完成分区成员，
 *      message 复活后再翻回 running = 状态反复横跳，比恒 running 更漂移）。
 *      [u-arch] 原收起位 → closed 第一分支随收起概念删除退役
 *      （close 收尾 record 映射 running——对外两态下旧 reader 的 closed 分区
 *      语义不再被本仓维护为 close 专属，§3.4 方案 A 裁决）。
 * derivedManifestRecord 唯一消费（[collect 退役] batchManifestRecord 派生视图随批写侧删除）。
 */
function legacyManifestStatusFields(
  rec: SubagentRecordView,
): Pick<SubagentManifest, "status"> {
  // [W2/V3 D5 桥接判据收敛] 旧「closed 终态」读判定 ⟺ isLegacyClosedSettled（唯一权威谓词）。
  const legacySettled = isLegacyClosedSettled(rec);
  return {
    status: legacySettled
      ? (rec.closedReason === "cancelled" ? "cancelled" : "closed")
      : "running",
  };
}

/**
 * [U4c / G1+G2] 状态 manifest 派生视图（rebuildIndexes / 反查 miss 惰性通道 /
 * settleSession 收尾点 / markArchived 归档点共用）。
 * 数据源 = SubagentRecordView 派生视图（identity entry/binding + `.state` sidecar 矩阵，
 * D1「.state 权威 + entry 尽力」）——词汇双写同终态写侧。
 * [U2 两态桥接] 旧 status 三态派生收尾 legacyManifestStatusFields 单点：
 * settleSession 的回合之间 idle（无 closedReason）与 settleOut 的收尾 record
 * 如实映射 legacy "running"（session-reader 视角的活跃成员，§3.2.8 下行映射）。
 * [U8 / B-restart] engine/engineHandle 域下行（zcode record 重启可见性兜底——
 * manifest 源派生视图据此恢复引擎身份与锚）。
 */
export function derivedManifestRecord(rec: SubagentRecordView): SubagentManifest {
  return {
    id: rec.id,
    rootSessionId: rec.rootSessionId ?? "",
    parentRecordId: rec.parentRecordId,
    agentName: rec.agent,
    ...legacyManifestStatusFields(rec),
    executionStatus: rec.status,
    closedReason: rec.closedReason,
    createdAt: rec.startedAt,
    completedAt: rec.endedAt,
    sessionFile: rec.sessionFile,
    task: rec.task,
    slug: rec.slug,
    model: rec.model,
    engine: rec.engine,
    engineHandle: rec.engineHandle,
    // [H2 W1 / D3 缺陷五] 来源身份与覆盖记录随派生视图下行（manifest 源反查 parentRunId
    // 是 run 级全切成员清单的可见性键；zcode 成员的 manifest 兜底载体缺它即漏成员）。
    ...(rec.origin === "workflow" ? { origin: "workflow" as const } : {}),
    ...(rec.parentRunId !== undefined ? { parentRunId: rec.parentRunId } : {}),
    ...(rec.stepIndex !== undefined ? { stepIndex: rec.stepIndex } : {}),
    // [M1] 组身份随派生视图下行（同 origin 族：缺席不落键，派生索引可丢可重建）。
    ...(rec.groupId !== undefined ? { groupId: rec.groupId } : {}),
    ...(rec.modelOverride !== undefined
      ? { modelOverride: copyModelOverride(rec.modelOverride) }
      : {}),
  };
}

/** FR-8: SubagentManifest → SubagentRecordView（manifest 源派生视图）。
 *  task/slug 从 manifest 真实值映射（配合 writeManifest 补字段），缺失兜底空串；
 *  model 经空串归一缺席（R4/D6-③——undefined = 用户未指定，禁空串哨兵）。
 *  status 越界（mapManifestStatus 返回 null）时返回 null，由 collectRecords 跳过。
 *  [M2 Gate B] closedReason 映射（枚举检查，同 mapManifestStatus 的越界容错口径）：
 *  旧 manifest 无此字段 / 损坏值 → undefined。缺失曾让 manifest 源快照在
 *  endedMessageGuard 丢失三分流依据（user-close/cancelled 误入 reconnectable 分支）。
 *  [U8 / §3.2.8 双写回读] executionStatus（两态权威词）在场且合法时优先——旧三态
 *  status 只是 session-reader 下行派生视图，settle 产物（legacy running + idle）按
 *  权威词读回 idle；旧 manifest（无 executionStatus）回落 mapManifestStatus。
 *  [U8] engine 域回读（manifest 持久化锚的读侧半边）：zcode manifest 孤儿恢复引擎身份（engineHandle 经 isEngineHandleShape
 *  检查，未知 JSON 不裸收）。 */
export function manifestToSubagent(m: SubagentManifest): SubagentRecordView | null {
  const status = manifestStatusToExecution(m);
  if (status === null) return null;
  return {
    id: m.id,
    agent: m.agentName,
    task: m.task ?? "",
    slug: m.slug ?? "",
    status,
    closedReason: isValidClosedReason(m.closedReason) ? m.closedReason : undefined,
    mode: "background" as const,
    startedAt: m.createdAt,
    rootSessionId: m.rootSessionId || undefined,
    parentRecordId: undefined,
    depth: 0,
    endedAt: m.completedAt,
    turns: 0,
    totalTokens: 0,
    // [R4/D6-③] 空串归一缺席（manifest 旧数据的 "" 兜底产物不再复活）。
    model: modelOrUndefined(m.model),
    thinkingLevel: undefined,
    eventLog: [],
    displayItems: [],
    result: undefined,
    error: undefined, // closed 统一终态，不再按 status 区分 error 字段
    sessionFile: m.sessionFile,
    engine: m.engine,
    engineHandle: isEngineHandleShape(m.engineHandle) ? m.engineHandle : undefined,
    // [H2 W1 / D3 缺陷五] 来源身份回读（旧 manifest 无字段 → undefined = tool 语义，
    // 与 entry/内存源派生视图同形——manifest 源反查 collectRecordsByParentRunId 不再漏成员）。
    ...(m.origin === "workflow" ? { origin: "workflow" as const } : {}),
    ...(typeof m.parentRunId === "string" && m.parentRunId !== "" ? { parentRunId: m.parentRunId } : {}),
    ...(typeof m.stepIndex === "number" ? { stepIndex: m.stepIndex } : {}),
    // [M1] 组身份回读（旧 manifest 无字段 → undefined = 不成组，与 entry/内存源同形）。
    ...(typeof m.groupId === "string" && m.groupId !== "" ? { groupId: m.groupId } : {}),
    ...(isValidModelOverrideShape(m.modelOverride) ? { modelOverride: m.modelOverride } : {}),
  };
}

// ============================================================
// 内存源派生视图与孤儿 merge
// ============================================================

/** SubagentSession → SubagentRecordView（内存源派生视图）。 */
export function recordToSubagent(r: SubagentSession): SubagentRecordView {
  return {
    id: r.id,
    agent: r.agent,
    status: r.executionPhase,
    closedReason: r.closedReason,
    // [U2 additive] 展示维度随本派生视图进读侧与 bound/settle manifest 物化；持久化路径
    // 已换源 = v2 条目构造器直取字段 + 事件流 fold 重建（v1 全量快照 entry 已停写，
    // 不再经本派生视图）；undefined 自然缺省，旧 entry 零迁移。
    stopReason: r.stopReason,
    mode: r.mode,
    slug: r.slug,
    startedAt: r.startedAt,
    rootSessionId: r.rootSessionId,
    parentRecordId: r.parentRecordId,
    depth: r.depth,
    endedAt: r.endedAt,
    turns: r.turnCount,
    totalTokens: r.totalTokens,
    model: r.model,
    thinkingLevel: r.thinkingLevel,
    task: r.taskPrompt,
    currentActivity: getCurrentActivity(r),
    eventLog: getEventLog(r),
    displayItems: getDisplayItems(r),
    result: r.result,
    error: r.error,
    sessionFile: r.sessionFile,
    round: r.roundIndex,
    // [modeless 波1] chatMode 派生视图随字段消亡删除（renderer isDone 判据改走
    // idle+result 形态，GUI 链波 4 处理）：
    // 完成态 one-shot 永远显示 waiting。单测 schema 断言曾因内存对象保留 undefined
    // 键名而未拦截（真实 JSONL 丢 undefined 值），故 schema 测试改为序列化后断言。
    // [review round2] worktree 隔离标志：内存源有 handle 或跨重启重建带 hadWorktree 均为 true。
    worktree: r.worktreeHandle !== undefined || r.hadWorktree === true,
    engine: r.engine,
    // U2：engineHandle 经 entry 持久化（register/archive 双写点均经本派生视图），无则 undefined 自然省略
    engineHandle: r.engineHandle,
    // [B4 已删除字段] batchFinalized 派生视图持久化透传随退役删除（无写点、存量标注
    // 不再随 register/archive entry 复写上浮）；旧 entry 残留键读侧自然忽略零迁移。
    // [modeless 波3] collectMode 派生视图随字段消亡删除。
    // [H2 W1] 来源身份两字段的持久化通路 = v2 注册条目（toRegisteredEntryData 直取）
    // + binding 身份域单源（identityBindingPayload）+ 事件流 fold 重建；漏载荷则
    // entry 无 origin，重启后重建链拿不到来源、D1 派生视图过滤全失效（同型先例：H1 U5
    // 缺字段事故）。
    // [W0 / D1] stepIndex 同族随派生视图持久化——漏派生则 entry 恒无 stepIndex（run 视图
    // 关联键静默缺失）。undefined 经 JSON.stringify 自然缺省，存量 record 序列化字节
    // 不变（零迁移）。
    origin: r.origin,
    parentRunId: r.parentRunId,
    stepIndex: r.stepIndex,
    // [M1] 组身份随内存源派生视图（持久化权威 = record-created 帧，本派生视图透传；
    // undefined 自然缺省——存量 record 序列化字节不变，零迁移）。
    groupId: r.groupId,
    // [subagent-model-switch §6.2] 用户覆盖记录随内存源派生视图（读模型可见部分——冷复活
    // 水合的候选数据源 + 覆盖状态查询通道）。持久化权威 = record-model-override 事件
    // 帧（写点 = store.markModelOverride），本派生视图只透传内存值；undefined 自然缺省。
    modelOverride: r.modelOverride,
    // [subagent-observability §3.3.3/§3.3.6] 回合落定事实快照（settleRound 写点产出，
    // 直读透传——「上一回合怎么收尾」的内存读侧权威源）+ §3.3.5 派生 lastError（最后
    // 一个非空回合失败——u2 只追加语义后跨回合可见）。undefined 自然缺省（本进程内尚无
    // 回合结束 / 旧数据）。
    lastRound: r.lastRound,
    lastError: r.lastError,
  };
}

// ============================================================
// revive 统计基线水合（读侧半边——事件流折叠 → 内存 record 基线）
// ============================================================

/**
 * [U7 / §3.2.7] revive 统计基线水合：事件流折叠（唯一事实源，[② 读侧换源] 后取代
 * binding 快照读侧）→ 内存 record 基线。max 合并防御调用方传入已带统计的形态
 * （水合只增不减——防归零覆盖的语义本体）；epoch 同款 max（跨重启单调防撞）；
 * lastAbandonedRound / transcriptRef / lastRound / lastError 仅缺省回填（非空不
 * 覆盖，调用方冷查水合值优先）。
 *
 * fold 来源 = TerminalCtx.foldOf 注入位（调用时读事件流——事件流未接线的纯内存
 * 形态返回 undefined，本函数整体 no-op）。
 */
/**
 * [subagent-model-switch §6.2/P7] 用户覆盖记录水合（缺省回填，非空不覆盖——与
 * transcriptRef 同构）：事件流 record-model-override 帧的折叠产物是跨重启后解析
 * 第 0 层的恢复源（主 agent 重启 → 冷复活 → record.modelOverride 在场 → 续聊回合
 * 解析命中覆盖）。折叠缺席（从未覆盖）时保持 undefined 零影响。
 */
function hydrateModelOverride(
  record: SubagentSession,
  override: RecordModelOverrideEvent | undefined,
): void {
  if (record.modelOverride !== undefined || override === undefined) return;
  type MutableOverrideRecord = { -readonly [K in keyof SubagentSession]: SubagentSession[K] };
  (record as MutableOverrideRecord).modelOverride = copyModelOverride(override);
}

/**
 * [subagent-observability §3.3.6/§3.3.5] 回合落定事实与 lastError 水合（缺省回填，
 * 非空不覆盖——与 transcriptRef 同构）：
 *   - lastRound ← 最近回合落定帧（fold.roundIdle）的事实字段。组装独立于
 *     {@link lastRoundFromFold}：读模型字段集不同——record 内的 SubagentRoundFacts 只收
 *     「派生不出来的事实」（result 正文经读侧 summarize 从聚合字段派生，不重复
 *     存储；turns 收进快照——聚合字段 turnCount 是 live 计数器，落定值随落定定格）。
 *   - lastError ← 最新带失败原文的落定帧（新旧以 lastEvent 判定，另一帧作回落）
 *     ——「最后一个非空回合失败」在 fold 单槽落定上的等价形。
 *
 * 数据源 = 既有事件帧，零数据格式变更。已知边界：跨「失败回合 → 成功回合」后更早
 * 回合的失败原文 fold 不保留（单槽落定），此形态 lastError 以最近落定为准——完整
 * 等价需事件流逐帧扫描或 fold 扩展失败事实槽。
 */
/** 帧上停因值的引擎三态收窄（历史/异常宽词表值不入 SubagentRoundFacts——值域检查归一，
 *  isValidClosedReason 同款先例）。 */
function isRoundTerminalStopReason(v: string | undefined): v is (typeof ROUND_TERMINAL_STOP_REASONS)[number] {
  return v !== undefined && (ROUND_TERMINAL_STOP_REASONS as readonly string[]).includes(v);
}

function hydrateRoundFactsAndError(record: SubagentSession, fold: RecordEventFoldState): void {
  const idle = fold.roundIdle;
  if (record.lastRound === undefined && idle !== undefined) {
    const facts = roundFactsFromIdle(idle);
    if (Object.keys(facts).length > 0) record.lastRound = facts;
  }
  hydrateLastError(record, fold, idle);
}

/** fold.roundIdle 落定帧 → record 内 SubagentRoundFacts（只收「派生不出来的事实」字段集，见 hydrateRoundFactsAndError 头注）。 */
function roundFactsFromIdle(
  idle: NonNullable<RecordEventFoldState["roundIdle"]>,
): SubagentRoundFacts {
  return {
    ...(isRoundTerminalStopReason(idle.engineStopReason) ? { engineStopReason: idle.engineStopReason } : {}),
    ...(idle.failure !== undefined ? { failure: idle.failure } : {}),
    ...(idle.promptDisposition !== undefined ? { promptDisposition: idle.promptDisposition } : {}),
    // [F1-46] 落定回合结束回合数随水合恢复（live 值下一回合会推进，回落会漂移上一回合落定）。
    ...(idle.turns !== undefined ? { turns: idle.turns } : {}),
    ...(idle.stderrTeePath !== undefined ? { stderrTeePath: idle.stderrTeePath } : {}),
    ...(idle.usage !== undefined ? { usage: idle.usage } : {}),
    ...(idle.retryAttempts !== undefined ? { retryAttempts: idle.retryAttempts } : {}),
    ...(idle.observations !== undefined ? { observations: idle.observations } : {}),
    // 回合落定时点（帧 ts = settle 写点事实，与内存写点同值单源——组交付 durationMs 消费）。
    settledAt: idle.ts,
  };
}

/** lastError 水合（缺省回填，非空不覆盖）：最近帧带失败原文优先；最近帧无失败时回落另一落定槽（失败事实只追加不清空的内存语义——成功落定不抹掉更早的失败原文）。 */
function hydrateLastError(
  record: SubagentSession,
  fold: RecordEventFoldState,
  idle: RecordEventFoldState["roundIdle"],
): void {
  if (record.lastError !== undefined) return;
  const newestIsSettled = fold.lastEvent?.type === "record-settled";
  const newest = newestIsSettled ? fold.settled?.error : idle?.error;
  const older = newestIsSettled ? idle?.error : fold.settled?.error;
  const errorFact = newest ?? older;
  if (errorFact !== undefined) record.lastError = errorFact;
}

export function hydrateReviveBaseline(record: SubagentSession, fold: RecordEventFoldState | undefined): void {
  if (fold === undefined) return;
  const stats = baselineStatisticsFromFold(fold);
  if (stats.turns !== undefined) record.turnCount = Math.max(record.turnCount, stats.turns);
  if (stats.totalTokens !== undefined) record.totalTokens = Math.max(record.totalTokens, stats.totalTokens);
  if (stats.round !== undefined) record.roundIndex = Math.max(record.roundIndex ?? 0, stats.round);
  if (fold.epoch !== undefined) record.reopenGeneration = Math.max(record.reopenGeneration ?? 0, fold.epoch);
  const abandoned = fold.roundIdle?.lastAbandonedRound;
  if (record.lastAbandonedRound == null && abandoned != null) {
    // [B5 泛词消歧 A7] fold 磁盘形状（冻结键 epoch）→ 内存 mark（reopenGeneration）。
    record.lastAbandonedRound = abandonedRoundMarkFromDiskMark(abandoned);
  }
  const reopenedRef = fold.reopened?.transcriptRef;
  if (record.transcriptRef === undefined && reopenedRef !== undefined) {
    record.transcriptRef = reopenedRef;
  }
  hydrateModelOverride(record, fold.modelOverride);
  // [subagent-observability §3.3.6/§3.3.5] 回合落定事实与 lastError 随冷复活恢复
  // （fold 是唯一事实源——重启后 record.lastRound/lastError 不再停在新进程缺省）。
  hydrateRoundFactsAndError(record, fold);
}
