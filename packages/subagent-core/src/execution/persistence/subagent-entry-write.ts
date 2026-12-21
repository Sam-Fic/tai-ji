/**
 * v2 条目构造族 + v2 定界扫描 + 收编组装（纯函数族，自 subagent-store-terminal 拆出）。
 *
 * 变化原因 = 「v2 条目与事件载荷的构造规则」（契约演化集中于此）——终局写点
 * （settleSession/archive/收编）的载荷构造单源。字段集契约单源 = subagent-entry.ts
 * （u0）；事件词表与 fold 单源 = subagent-events.ts（u0）。
 */
import { SUBAGENT_RECORD_CUSTOM_TYPE, SUBAGENT_RECORD_ENTRY_VERSION, classifySubagentEntryData } from "./subagent-entry.ts";
import type {
  SubagentRegisteredEntryData,
  SubagentSettledEntryData,
} from "./subagent-entry.ts";
import type { SubagentStopReason } from "../domain/subagent-types.ts";
import type { SubagentState, SubagentModelSource } from "../domain/subagent-model.ts";
import type { SubagentManifest } from "./manifest-store.ts";
import type { SubagentEventFoldState, SubagentEventInput } from "./subagent-events.ts";
import type { SubagentView } from "../assembly/types.ts";
import { resolveEngineRouteId } from "../engine/common/session-view-service.ts";

// ============================================================
// [W1 / U2a] v2 条目构造族 + v2 定界扫描 + 收编组装（纯函数族）
// ============================================================
//
// 变化原因 = 「v2 条目与事件载荷的构造规则」（契约演化集中于此）——终局写点
// （settleSession/archive/收编）的载荷构造单源。字段集契约单源 = subagent-entry.ts
// （u0）；事件词表与 fold 单源 = subagent-events.ts（u0）。

/** v2 注册条目 data（register 写点；undefined 身份域归一：origin → "tool"、mainSessionId → ""）。 */
export function toRegisteredEntryData(
  record: { id: string; agent: string; task: string; slug: string; origin?: string; parentRunId?: string; stepIndex?: number; modelSource?: SubagentModelSource; mainSessionId?: string; parentSubagentId?: string; depth: number; startedAt: number },
): SubagentRegisteredEntryData {
  return {
    v: SUBAGENT_RECORD_ENTRY_VERSION,
    kind: "registered",
    id: record.id,
    agent: record.agent,
    task: record.task,
    slug: record.slug,
    origin: record.origin === "workflow" ? "workflow" : "tool",
    ...(record.parentRunId !== undefined ? { parentRunId: record.parentRunId } : {}),
    ...(record.stepIndex !== undefined ? { stepIndex: record.stepIndex } : {}),
    ...(record.modelSource !== undefined ? { modelSource: record.modelSource } : {}),
    mainSessionId: record.mainSessionId ?? "",
    ...(record.parentSubagentId !== undefined ? { parentSubagentId: record.parentSubagentId } : {}),
    depth: record.depth,
    startedAt: record.startedAt,
  };
}

/** v2 终态条目构造载荷（终局写点共用输入范围——SubagentState 的统计/终局域字段子集）。 */
export interface SettledEntrySource { // oe-exempt:20261001:framework:v2 终态条目构造载荷契约——自 subagent-store-terminal 原样搬迁（拆文件非新抽象），读侧消费 = subagent-store-turns
  id: string;
  status: string;
  stopReason?: SubagentStopReason;
  turnOutcome?: SubagentView["turnOutcome"];
  error?: string;
  turnCount: number;
  totalTokens: number;
  model: string | undefined;
  /** 派发期模型来源（record.modelSource 同域；缺席 = 存量/未知）。 */
  modelSource?: SubagentModelSource;
  thinkingLevel: string | undefined;
  engine?: string;
  engineHandle?: SubagentView["engineHandle"];
  sessionFile?: string;
  result?: string;
}

/**
 * SubagentState → SettledEntrySource 映射（终局写点共用：容器终局写点与
 * face 缺省分支同款消费——条目范围独立于事件流工作时载荷构造单源）。
 */
export function settledEntrySourceOf(record: SubagentState): SettledEntrySource {
  return {
    id: record.id,
    status: record.status,
    stopReason: record.stopReason,
    turnOutcome: record.settlementOutcome,
    error: record.error !== undefined && record.error.length > 0 ? record.error : undefined,
    turnCount: record.turnCount,
    totalTokens: record.totalTokens,
    model: record.model,
    modelSource: record.modelSource,
    thinkingLevel: record.thinkingLevel,
    engine: record.engine,
    engineHandle: record.engineHandle,
    sessionFile: record.sessionFile,
    result: record.result,
  };
}

/** v2 终态条目 data（终局写点共用：archive 真终局 / settleSession / 收编幂等补写）。 */
export function toSettledEntryData(source: SettledEntrySource, endedAt: number): SubagentSettledEntryData {
  return {
    v: SUBAGENT_RECORD_ENTRY_VERSION,
    kind: "settled",
    id: source.id,
    status: "idle",
    stopReason: source.stopReason ?? "interrupted-by-restart",
    ...(source.turnOutcome !== undefined ? { turnOutcome: source.turnOutcome } : {}),
    ...(source.error !== undefined ? { error: source.error } : {}),
    endedAt,
    turns: source.turnCount,
    totalTokens: source.totalTokens,
    model: source.model,
    ...(source.modelSource !== undefined ? { modelSource: source.modelSource } : {}),
    thinkingLevel: source.thinkingLevel,
    ...(source.engine !== undefined ? { engine: source.engine } : {}),
    ...(source.engineHandle !== undefined ? { engineHandle: source.engineHandle } : {}),
    ...(source.sessionFile !== undefined ? { sessionFile: source.sessionFile } : {}),
    ...(source.result !== undefined ? { result: source.result } : {}),
  };
}

/** subagent-settled 事件的 result 摘要锚长度（截断摘要——全文只在 v2 终态条目一次性写）。 */
const SETTLED_RESULT_SUMMARY_MAX_CHARS = 200;

export function summarizeResultForRunLog(result: string | undefined): string | undefined {
  if (result === undefined) return undefined;
  // 空串保真（[subagent-observability §3.3.3 空正文语义]）：空串 = 无文本输出
  // （纯工具调用收尾），事件上键在场值空串——读侧可区分「空串」与「缺席」；旧事件
  // 键缺席仍 = 未记录（不伪造空串）。
  return result.length <= SETTLED_RESULT_SUMMARY_MAX_CHARS
    ? result
    : `${result.slice(0, SETTLED_RESULT_SUMMARY_MAX_CHARS)}…`;
}

/** v2 条目定界状态（registered 定界 + settled 幂等证据）。 */
export interface V2EntryState { // oe-exempt:20261001:framework:v2 条目定界扫描产物契约——自 subagent-store-terminal 原样搬迁（拆文件非新抽象），消费方 = subagent-store / subagent-store-turns
  registered: boolean;
  settled: boolean;
  /** 末条 settled 条目的停因（D4 双面证据第二条的判别输入——interrupted 族条目
   * 不构成「非 interrupted 终态」跳过证据，收编须放行修复运行日志）。 */
  settledStopReason: SubagentStopReason | undefined;
  mainSessionId: string | undefined;
}

/**
 * 主 session 内容 → 每 id 的 v2 条目定界状态（收编双面证据第二条，D4）。
 * 判定单源 = classifySubagentEntryData（登记 §3.3 后 v2-only，旧形态已删）。
 * 快过滤与 collectV2EntryPairs 同款（customType 子串）。
 */
export function collectV2EntryState(content: string): Map<string, V2EntryState> {
  const out = new Map<string, V2EntryState>();
  for (const line of content.split("\n")) {
    if (!line.includes(SUBAGENT_RECORD_CUSTOM_TYPE)) continue; // 快过滤（绝大多数行不是本类型）
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue; // 截断/异构行跳过（主文件末行可能正被写入）
    }
    if (typeof parsed !== "object" || parsed === null) continue;
    const obj = parsed as Record<string, unknown>;
    if (obj.type !== "custom" || obj.customType !== SUBAGENT_RECORD_CUSTOM_TYPE) continue;
    const verdict = classifySubagentEntryData(obj.data);
    if (verdict.ok) {
      const entry = verdict.entry;
      const prev =
        out.get(entry.id) ?? { registered: false, settled: false, settledStopReason: undefined, mainSessionId: undefined };
      if (entry.kind === "registered") {
        prev.registered = true;
        prev.mainSessionId = entry.mainSessionId;
      } else {
        prev.settled = true;
        prev.settledStopReason = entry.stopReason;
      }
      out.set(entry.id, prev);
    }
  }
  return out;
}

/**
 * interrupted 族停因（SubagentStopReason 的中断子族——重启收编语义；与 runtime
 * workflow-step-merge 的状态映射常量同词表，消费形态不同不共享实体）。
 */
const INTERRUPTED_FAMILY_STOP_REASONS: readonly string[] = [
  "interrupted",
  "interrupted-by-restart",
  "interrupted-by-parent",
];

/**
 * D4 双面证据第二条的判别（「终态条目已存在且非 interrupted」）：settled 条目
 * 在场且停因非 interrupted 族才构成跳过证据——interrupted 族条目是「条目范围先行
 * 写、运行日志事件缺失」的不对称窗口残留（appendEvent fire-and-forget 失败 /
 * 局部损坏），不构成跳过证据，收编须放行以追加 settled 事件修复运行日志；停因
 * 缺失（契约外残缺形态）保守计为真终态（宁保留不重复）。
 */
export function isNonInterruptedSettledEvidence(st: V2EntryState | undefined): boolean {
  if (st?.settled !== true) return false;
  if (st.settledStopReason === undefined) return true;
  return !INTERRUPTED_FAMILY_STOP_REASONS.includes(st.settledStopReason);
}

/** 收编产物的 v2 终态条目（fold + 收编停因组装——model/thinkingLevel 收编形态 undefined 诚实缺省：运行日志无此数据源）。 */
export function buildAdoptedSettledEntry(
  fold: SubagentEventFoldState,
  id: string,
  stopReason: SubagentStopReason,
  now: number,
): SubagentSettledEntryData {
  const anchor = fold.anchor;
  return {
    v: SUBAGENT_RECORD_ENTRY_VERSION,
    kind: "settled",
    id,
    status: "idle",
    stopReason,
    endedAt: now,
    turns: fold.turnReceipt?.turns ?? 0,
    totalTokens: fold.turnReceipt?.totalTokens ?? 0,
    model: undefined,
    thinkingLevel: undefined,
    ...(anchor?.engine !== undefined ? { engine: anchor.engine } : {}),
    ...(anchor?.engineHandle !== undefined ? { engineHandle: anchor.engineHandle } : {}),
    ...(anchor?.sessionFile !== undefined && anchor.sessionFile !== "" ? { sessionFile: anchor.sessionFile } : {}),
  };
}

/**
 * entry-only 孤儿纠偏产物（登记 §3.3）：主 session 有 v2 注册条目、无子 session 文件、
 * 无事件文件（spawn 窗口期死亡）时的终态条目。事件流缺席 → 统计诚实 0，停因缺省
 * interrupted-by-restart；身份域无载荷可补（注册条目已在场）。
 */
export function buildEntryOnlyOrphanSettledEntry(
  id: string,
  stopReason: SubagentStopReason,
  now: number,
): SubagentSettledEntryData {
  return {
    v: SUBAGENT_RECORD_ENTRY_VERSION,
    kind: "settled",
    id,
    status: "idle",
    stopReason,
    endedAt: now,
    turns: 0,
    totalTokens: 0,
    model: undefined,
    thinkingLevel: undefined,
  };
}

/** 收编产物的 subagent-settled 事件（统计终值取 fold 回合结束快照、缺事件诚实 0——判定半边在容器）。 */
export function buildAdoptedSettledEvent(
  fold: SubagentEventFoldState,
  id: string,
  stopReason: SubagentStopReason,
  now: number,
): SubagentEventInput {
  return {
    type: "subagent-settled",
    ts: now,
    stopReason,
    endedAt: now,
    turns: fold.turnReceipt?.turns ?? 0,
    totalTokens: fold.turnReceipt?.totalTokens ?? 0,
  };
}

/** 锚域字段落位（sessionFile 已知才落键——缺席 = 未知；engine / engineHandle 已知才落键）。 */
function adoptedAnchorFields(anchor: SubagentEventFoldState["anchor"]): Partial<SubagentManifest> {
  if (anchor === undefined) return {};
  return {
    ...(anchor.sessionFile !== undefined && anchor.sessionFile !== "" ? { sessionFile: anchor.sessionFile } : {}),
    ...(anchor.engine !== undefined ? { engine: anchor.engine } : {}),
    ...(anchor.engineHandle !== undefined ? { engineHandle: anchor.engineHandle } : {}),
  };
}

/** [H2 W1 / D3 缺陷五 + M1] 来源身份与组身份随收编派生视图下行（identity created 事件承载，缺席不落键）。 */
function adoptedIdentityFields(identity: NonNullable<SubagentEventFoldState["identity"]>): Partial<SubagentManifest> {
  return {
    ...(identity.origin === "workflow" ? { origin: "workflow" as const } : {}),
    ...(identity.parentRunId !== undefined ? { parentRunId: identity.parentRunId } : {}),
    ...(identity.stepIndex !== undefined ? { stepIndex: identity.stepIndex } : {}),
    ...(identity.groupId !== undefined ? { groupId: identity.groupId } : {}),
  };
}

/** 模型覆盖记录随收编派生视图下行（fold 承载覆盖；thinkingLevel 缺席不落子键）。 */
function adoptedModelOverride(fold: SubagentEventFoldState): Partial<SubagentManifest> {
  if (fold.modelOverride === undefined) return {};
  return {
    modelOverride: {
      ref: fold.modelOverride.ref,
      ...(fold.modelOverride.thinkingLevel !== undefined
        ? { thinkingLevel: fold.modelOverride.thinkingLevel }
        : {}),
      setAt: fold.modelOverride.setAt,
    },
  };
}

/** 收编产物的 manifest 派生视图（derivedManifestRecord 同族形态——身份域取 created 事件、锚域取 fold.anchor、终局域取收编停因）。 */
export function buildAdoptedManifestProjection(
  fold: SubagentEventFoldState,
  id: string,
  stopReason: SubagentStopReason,
  now: number,
): SubagentManifest | undefined {
  const identity = fold.identity;
  if (identity === undefined) return undefined; // 坏链检查在容器侧先行（skippedNoIdentity）
  return {
    id,
    mainSessionId: identity.mainSessionId || "",
    agent: identity.agent,
    status: "running", // legacy 三态词形：无 closedReason → running（executionStatus 承载两态权威词）
    executionStatus: "idle",
    // [W4 收敛] 收编停因上派生视图：sweep 判据第三级（findAdoptedStopReasonSync）经它把
    // 收编子代理判 terminal，注销条目 reason 落 interrupted 族（mapReasonToStatus
    // → aborted），不再误走 missing 分支的 expired。
    stopReason,
    createdAt: identity.startedAt,
    completedAt: now,
    ...adoptedAnchorFields(fold.anchor),
    task: identity.task,
    slug: identity.slug,
    ...adoptedIdentityFields(identity),
    ...adoptedModelOverride(fold),
  };
}

// ── [W1 / D3] 事件载荷构造与锚字段（subagent-created/turn-ended/settled——容器写
// ── 点的载荷构造半边；幂等判定与 append 编排留在容器）──────────────

/**
 * 事件载荷的引擎锚字段（[bound 事件退役 2026-12-20] 锚信息并进其他事件）：
 * `created`（创建期已知的锚——pi 常规派发 sessionFile 发起即知）与 `turn-ended` /
 * `settled`（晚知锚——fork 运行中发现 / zcode 回合末回填 / 取消前锚提升）共用
 * 本单源，避免锚字段写读两侧漂移。sessionFile 仅已知时落键（缺席 = 未知）；
 * engine 恒落归一值（缺省 pi）。
 */
export function anchorFieldsOf(record: SubagentState): {
  sessionFile?: string;
  engine: string;
  engineHandle?: SubagentState["engineHandle"];
} {
  return {
    ...(record.sessionFile !== undefined ? { sessionFile: record.sessionFile } : {}),
    // 写侧同源裁决：损坏子代理（有锚无 engine）不得被写成 engine='pi'——那是把
    // 读数损坏固化成合法词形；正常 pi 子代理仍按缺省写 pi。
    engine: resolveEngineRouteId(record, record.id),
    ...(record.engineHandle !== undefined ? { engineHandle: record.engineHandle } : {}),
  };
}

/**
 * 引擎锚签名（reportSessionTransition 写点派生视图物化的去重键）。归一形态：
 * engine 缺省 pi、engineHandle 缺省空 sessionRef 桶（避免「子代理缺省 undefined vs
 * 归一值」伪差异把每次过程 transition 都误判为锚变化）。**世代不参与签名**——世代
 * 递增由 subagent-reopened 事件单点承载。
 * [Batch C-8] engineHandle.poolKey 字段删除（恒 'shared'；旧事件的 poolKey 键读侧
 * 忽略——签名只比新形状归一值）。
 */
export function anchorSignatureOf(record: SubagentState): string {
  const normEngine = record.engine ?? "pi";
  const normHandle = record.engineHandle ?? { sessionRef: {} };
  return JSON.stringify([record.sessionFile ?? "", normEngine, normHandle]);
}

/** subagent-created 事件载荷（register 写点——D3 表行 1 身份域全量）。 */
export function buildCreatedEventPayload(
  record: SubagentState,
): SubagentEventInput {
  return {
    type: "subagent-created",
    ts: record.startedAt,
    id: record.id,
    agent: record.agent,
    task: record.task,
    slug: record.slug,
    origin: record.origin === "workflow" ? "workflow" : "tool",
    ...(record.parentRunId !== undefined ? { parentRunId: record.parentRunId } : {}),
    ...(record.stepIndex !== undefined ? { stepIndex: record.stepIndex } : {}),
    // [M1] 组身份只在提供时落键（旧事件缺席 = 不成组，additive 兼容）
    ...(record.groupId !== undefined ? { groupId: record.groupId } : {}),
    mainSessionId: record.mainSessionId ?? "",
    ...(record.parentSubagentId !== undefined ? { parentSubagentId: record.parentSubagentId } : {}),
    depth: record.depth,
    startedAt: record.startedAt,
    // [bound 事件退役 2026-12-20] 引擎锚并入创建事件（创建期已知的 sessionFile /
    // engine / engineHandle——pi 常规派发发起即知）；fork / zcode 等晚知锚缺席，
    // 由 turn-ended / settled 携带。
    ...anchorFieldsOf(record),
    reopenGeneration: record.reopenGeneration ?? 0,
    // 事件流自承载绑定侧的独有字段（.binding 退场的前置）：模型/档位/worktree
    // 在创建期已知，写入本事件；缺省不落键（undefined = 未指定语义）。
    ...(record.model !== undefined ? { model: record.model } : {}),
    ...(record.modelSource !== undefined ? { modelSource: record.modelSource } : {}),
    ...(record.thinkingLevel !== undefined ? { thinkingLevel: record.thinkingLevel } : {}),
    ...(record.hadWorktree === true ? { worktree: true } : {}),
  };
}

/** subagent-settled 事件载荷（终局写点——stopReason 缺省 interrupted 保守兜底）。 */
export function buildSettledEventPayload(
  record: SubagentState,
  endedAt: number,
): SubagentEventInput {
  return {
    type: "subagent-settled",
    ts: endedAt,
    stopReason: record.stopReason ?? "interrupted",
    ...(record.settlementOutcome !== undefined ? { turnOutcome: record.settlementOutcome } : {}),
    ...(record.error !== undefined && record.error.length > 0 ? { error: record.error } : {}),
    endedAt,
    turns: record.turnCount,
    totalTokens: record.totalTokens,
    // [bound 事件退役 2026-12-20] 晚知锚随终局事件落盘（取消 / 中断不经
    // turn-ended 直接 settleSession 的路径由此保留会话锚）。
    ...anchorFieldsOf(record),
    ...(summarizeResultForRunLog(record.result) !== undefined
      ? { resultSummary: summarizeResultForRunLog(record.result) }
      : {}),
  };
}
