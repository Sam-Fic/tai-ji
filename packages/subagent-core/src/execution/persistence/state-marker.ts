// src/execution/persistence/state-marker.ts
//
// subagent 绑定 sidecar（`.binding`）单一入口 + 落定词汇类型。
//
// [Batch D 改名] sidecar 扩展名 `.record-binding` → `.binding`：写侧只写新名；
// 读侧（readBinding）新名缺失时回落读旧名 `.record-binding`（一代旧文件兼容读，
// 不迁移不改写旧文件）；删除级联名单（runtime session-content-cascade 的
// SUBAGENT_SESSION_SIDECAR_EXTS）新旧两名并收（旧名遗留文件随会话删除仍要清）。
//
// [身份换源第二步] 读侧现状：身份域与统计域的读源 = 事件流折叠（subagent-store.scanFile
// 的 identityFromFoldByFile / receiptStatisticsFromFold / hydrateResumeBaseline）——
// 本文件的 readBinding 只剩写侧 merge-or-create 消费（subagent-store-terminal 的
// persistSettleSnapshot / updateBinding）；binding 写点（spawn 回填 / settle 快照
// / reopen）仍在，写点退场是后续批次。`.state`/`.finalized`/`.cancelled` 落定 sidecar
// 全族已退场（③）——落定由 `record-settled` / `record-turn-ended` 事件承载，
// BindingMarker 只剩内存落定词汇（折叠派生视图 stateMarkerFromFold 的产物形态）。
//
// 清理：`.binding` 随子代理会话文件族归删主会话级联删除（runtime
// session-content-cascade 的 sidecar 名单新旧两名并收——旧名 `.record-binding`
// 遗留文件同样随会话删除回收；外部删除主文件场景接受残留，
// 2026-10-12 裁决——无孤儿 TTL 清理通道）。


import * as fs from "node:fs";

import { getLogger } from "../../core/logger.ts";

import type { SubagentReopenGeneration, SubagentOrigin, TranscriptRef } from "../domain/subagent-types.ts";
import type { SubagentAbandonedTurnDiskMark } from "./subagent-events.ts";

const logger = getLogger("subagents");

/** subagent 绑定 sidecar 扩展名（UF-1：宿主侧 id→file 映射载体；GC 清理名单与此同源语义）。 */
export const BINDING_SIDECAR_EXT = ".binding";

/** 旧 sidecar 扩展名（[Batch D] 改名前落盘；读侧回落识别，写侧不再产出）。 */
const LEGACY_BINDING_SIDECAR_EXT = ".record-binding";

// ============================================================
// 类型
// ============================================================

/**
 * 落定 status 值域：现役 idle（回合结束/settle 收尾——「上一回合落定」而非死亡证明）+
 * 旧终态二态 finalized/cancelled（③ 起写侧不再产出；buildRecord 旧值上行映射分支
 * 的词表位保留——随 U5 读侧兼容收尾一并退役）。
 */
export type SettlementVocabulary = "idle" | "finalized" | "cancelled";

/**
 * 内存落定词汇（折叠派生视图 {@link ../subagent-store-rebuild.stateMarkerFromFold} 的产物
 * 形态——`.state` sidecar 已退场，落定由 `record-settled` / `record-turn-ended`
 * 事件承载，本类型不再是磁盘格式；现役产物只含 status:"idle" 形态）。
 */
export interface BindingMarker {
  status: SettlementVocabulary;
  /** 收尾 stopReason（值域 SubagentStopReason，重建单规则消费）。 */
  reason?: string;
  /** 落定时间（settled.endedAt / 回合落定事件 ts）。 */
  endedAt?: number;
}


// ============================================================
// 子代理绑定 sidecar（UF-1：宿主侧 id→file 映射的写读）
// ============================================================

/**
 * 绑定 sidecar 载荷（v1）。字段集 = subagent-store 磁盘重建 light 子代理所需的
 * 全部身份域（IdentityHeaderRecon 派生视图源）+ 对话形态域（turn）。
 * undefined 字段经 JSON.stringify 自然缺省（读侧检查归一）。
 * [modeless 波1] chatMode 字段停写删除（legacy binding 残留键读侧自然忽略——
 * 万物可续语义与旧「缺省归 chat」天然一致，零迁移）。
 */
export interface RecordBinding {
  /** schema 版本。消费方按 v 判别解析，不认识的版本跳过而非猜测。 */
  v: 1;
  subagentId: string;
  /** 根 Pi session id（session 隔离过滤与归属校验用；initSession 前的异常窗口 undefined）。 */
  mainSessionId?: string;
  /** 直接父子代理 id（跨层归属校验用；顶层 undefined）。 */
  parentSubagentId?: string;
  /** 递归深度（顶层 0）。 */
  depth: number;
  agent: string;
  task: string;
  slug: string;
  startedAt: number;
  /** 已完成对话回合数（绑定写时点快照；回填点早于回合结束 +1，恢复值可滞后一拍）。 */
  turn?: number;
  /**
   * 模型留痕（R4/D6-① 可选化）：undefined = 用户未指定模型（引擎自身缺省解析）。
   * 读侧检查（normalizeOptionalBindingFields）对存量 binding 的空串残留归一 undefined
   * ——禁空串哨兵纪律覆盖持久化读写两侧。
   */
  model: string | undefined;
  thinkingLevel?: string;
  /** 创建时启用 worktree 隔离（重建侧 hadWorktree 恢复源）。 */
  worktree: boolean;
  /**
   * 来源身份（H2 S3 修复：引擎子文件身份侧 origin 透传）。undefined（存量 binding）
   * = "tool" 语义，消费方零迁移——engine-CLI 化后子 session 文件无 identity entry，
   * 本 sidecar 是磁盘重建侧 origin 过滤（subagents list / TUI overlay）的唯一承载，
   * 漏本字段则收尾/重启后 workflow 子代理逃过派生视图过滤（Gate B S3 FAIL 根因）。
   */
  origin?: SubagentOrigin;
  /**
   * origin="workflow" 时所属 workflow run id；tool 来源恒缺省。W2/W3 run 视图按
   * collectRecordsByParentRunId 从本字段回查本 run 的子代理集。
   */
  parentRunId?: string;
  /**
   * [W0 / D1] origin="workflow" 时在 run 内的步骤索引（与 origin/parentRunId 同族
   * 身份域）。undefined（存量 binding / tool 来源）= 不派生（读侧检查归一）；
   * identityFromBinding 重建路径据此恢复，漏本字段则重启后子代理无 stepIndex
   * （run 视图关联键静默缺失——同族字段漏派生事故先例 H2 S3）。
   */
  stepIndex?: number;
  /**
   * 终态 usage 快照（[H2 A3]，终态写点 Step3a 随 .state 同步更新 binding）：
   * totalTokens/turns/endedAt 三字段的子代理终值。light 列表侧据此恢复 usage
   * （子文件无 identity entry，全量重建侧不可用；round 补派生同款先例）。
   * undefined（存量 binding / 非终态写点）= 不派生（读侧检查归一）。
   */
  totalTokens?: number;
  /** 终态 turn 计数快照（见 totalTokens 注）。 */
  turns?: number;
  /** 终态结束时间快照 ms（精确值，优于 light 路径的 jsonl mtime 近似）。 */
  endedAt?: number;
  /**
   * [永久会话模型 §3.2.3 / u-foundation 类型范围] 世代计数（reopen 防撞）：常态
   * undefined（与 0 同义），reopen 时 +1。**随 binding 持久化是硬要求**——防撞
   * 依赖跨重启单调，丢世代会被二次 reopen 击穿（notifyId `id:epoch:round`
   * 防撞维度，数字段格式不变）。undefined（存量 binding）= 世代 0。
   * [Batch C-5 改名] 旧冻结键 `epoch` 读侧忽略（不映射——存量 binding 归世代 0）。
   */
  reopenGeneration?: SubagentReopenGeneration;
  /**
   * [§3.2.6 / u-foundation 类型范围] 对话记录指针（引擎中立判别联合，pi=sessionFile /
   * zcode=sessionId+dbPath）——binding 是锚的持久化承载面之一（内存子代理同名
   * 字段 + 主 session entry engineHandle.sessionRef 为另两面）。undefined（存量
   * binding / spawn 窗口期）= 锚未回填，读侧不参与重建（U6 续聊链接线消费）。
   */
  transcriptRef?: TranscriptRef;
  /**
   * [§3.2.7 / u-foundation 类型范围] 放弃回合标记（通知 gate ②判据，单槽，随 binding
   * 持久化）：abort 时置在途回合 {reopenGeneration, turn}；reopen（世代 +1）后残留
   * 自然失效。null 与 undefined 同义（无标记）。
   * [Batch B/C 改名] 键名 `lastAbandonedTurn`（旧键 `lastAbandonedRound` 归一兼容读）；
   * 磁盘形状键 `reopenGeneration`/`turn`（旧形状 `epoch`/`round` 读侧忽略，见
   * SubagentAbandonedTurnDiskMark）；内存源经 abandonedTurnMarkToDiskMark 写点映射
   * （单源在 subagent-events.ts）。
   */
  lastAbandonedTurn?: SubagentAbandonedTurnDiskMark | null;
}

/**
 * [U7 / U6-D2 交接] zcode 锚的 sidecar 键基底：`<dbPath>.<sessionId>`。
 *
 * binding/`.alive` 载体族的键 = 「锚基底 + 扩展名」（pi 形态锚基底 = 子 session 文件
 * 路径，天然唯一）；zcode 无文件锚（binding sidecar 键 = pi 文件锚的结构性理由，U6-D2），
 * 等价基底从 transcriptRef 派生——dbPath 是会话库单例路径（zcodeSessionDbPath 单一
 * 来源）、sessionId 是库内会话键，二元组唯一且稳定。sidecar 落 dbPath 同目录
 * （session-db/，与库条目同生命周期域；引擎 TTL sweep 只清库内条目，孤儿 sidecar
 * 残留与 pi 侧孤儿 binding 同族，GC 名单扩展归 GC 领地批次）。
 */
export function zcodeAnchorBasePath(ref: { sessionId: string; dbPath: string }): string {
  return `${ref.dbPath}.${ref.sessionId}`;
}

/**
 * 写子代理绑定 sidecar（原子写：独占创建 tmp → rename 覆盖目标）。
 *
 * 大多数调用点（spawn 回填点 / settle 快照）是 best-effort 记录侧：I/O 失败只 warn
 * 不抛——绑定缺失只影响跨重启恢复能力，不得影响当前进程的派发推进。失败经返回值
 * 上报调用方自行分派处置（markReopened 是硬要求例外——epoch 随 binding 持久化，
 * 写失败必须拒绝重开，见 subagent-store-terminal.markReopenedImpl）。
 *
 * @param sessionFile 锚基底路径：pi = 子 session.jsonl 绝对路径（绑定目标 =
 *        `<sessionFile>.binding`）；zcode = {@link zcodeAnchorBasePath} 派生基底
 *        （U7 settle 快照收编——扩展名拼接同构，读写两侧共用本函数）。
 * @returns true = 已落盘；false = 写失败（错误已 warn 留痕，处置归调用方）。
 */
export function writeBinding(sessionFile: string, binding: RecordBinding): boolean {
  const target = `${sessionFile}${BINDING_SIDECAR_EXT}`;
  // tmp 名带 pid：多进程共享 sessionsDir 时互不覆盖；wx 独占创建防同进程残留碰撞。
  const tmp = `${target}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(binding), { encoding: "utf-8", flag: "wx" });
    fs.renameSync(tmp, target);
    return true;
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch (_e) {
      void _e; // tmp 清理失败不追加处理（同为目标目录 IO 故障域）
    }
    logger.warn("[subagents] record binding write failed (best-effort bookkeeping; failure reported to caller)", {
      detail: {
        sessionFile,
        error: err instanceof Error ? err.message : String(err),
      },
    });
    return false;
  }
}

/**
 * [u-foundation] binding 载荷的 transcriptRef 运行时检查（未知 JSON 不裸收；
 * engine 判别 + 引擎专有字段 string 校验，与 subagent-store isEngineHandleShape
 * 同款形态）。
 */
function isTranscriptRefShape(v: unknown): v is TranscriptRef {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const r = v as Record<string, unknown>;
  if (r.engine === "pi") return typeof r.sessionFile === "string";
  if (r.engine === "zcode") return typeof r.sessionId === "string" && typeof r.dbPath === "string";
  return false;
}

/**
 * [u-foundation] binding 载荷的 lastAbandonedTurn 运行时检查（单槽标记：
 * {reopenGeneration: number, turn: number}；null 视为合法「无标记」形态——与 undefined
 * 同义，见 RecordBinding.lastAbandonedTurn 注释）。
 */
function isAbandonedTurnMarkShape(v: unknown): v is SubagentAbandonedTurnDiskMark {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const r = v as Record<string, unknown>;
  return typeof r.reopenGeneration === "number" && typeof r.turn === "number";
}

/**
 * 读 subagent 绑定 sidecar。
 *
 * 读序：优先读新名 `.binding`；新名缺失（ENOENT）时回落读旧名 `.record-binding`
 *（[Batch D] 改名前存量文件兼容读，一代——不迁移不改写旧文件）。新名在场但读取
 * 失败（非 ENOENT）/解析失败时不回落旧名（损坏即无绑定，不静默换源）。
 *
 * 返回 undefined：文件缺失（新旓名都不在）/ JSON 损坏 / 版本不识别 / 关键身份域缺失或类型非法
 * （subagentId/agent/task/startedAt 是重建 light 子代理的最低要求，残缺载荷
 * 拒绝重建——与 rebuildEntryRecord 的损坏 entry 跳过语义同向，不把损坏残留误判成
 * 可恢复身份）。可选域（mainSessionId/parentSubagentId/turn/thinkingLevel）类型非法
 * 时归一 undefined，不影响整体判读。
 *
 * @param sessionFile 锚基底路径（pi = 子 session.jsonl；zcode = zcodeAnchorBasePath
 *        派生基底，见 writeBinding 注释——读写同构）。
 */
export function readBinding(sessionFile: string): RecordBinding | undefined {
  let raw: string;
  try {
    raw = fs.readFileSync(`${sessionFile}${BINDING_SIDECAR_EXT}`, "utf-8");
  } catch (err) {
    const newErrCode = (err as NodeJS.ErrnoException | undefined)?.code;
    // [回落收窄] 仅 ENOENT（新名缺失，兼容窗常态）回落旧名；非 ENOENT（权限/目录
    // 形态等）直接 warn + undefined，不换源（损坏即无绑定——静默换源会让损坏的
    // 新名被旧名陈旧数据顶替，身份错配比无绑定更难排查）。
    if (newErrCode !== undefined && newErrCode !== "ENOENT") {
      logger.warn("[subagents] binding sidecar read failed (non-ENOENT; no legacy fallback)", {
        detail: { sessionFile, code: newErrCode },
      });
      return undefined;
    }
    try {
      raw = fs.readFileSync(`${sessionFile}${LEGACY_BINDING_SIDECAR_EXT}`, "utf-8");
    } catch {
      // 旧名也缺 = 真「无绑定」（正常——未回填 sessionFile 的子代理无绑定）。
      return undefined;
    }
  }
  let parsed: Partial<RecordBinding>;
  try {
    parsed = normalizeLegacyBindingKeys(JSON.parse(raw) as Record<string, unknown>) as Partial<RecordBinding>;
  } catch {
    return undefined;
  }
  const identity = projectValidatedIdentityFields(parsed);
  if (identity === undefined) {
    return undefined;
  }
  const optional = normalizeOptionalBindingFields(parsed);
  return {
    v: 1,
    ...identity,
    mainSessionId: optional.mainSessionId,
    parentSubagentId: optional.parentSubagentId,
    depth: optional.depth,
    slug: optional.slug,
    turn: optional.turn,
    model: optional.model,
    thinkingLevel: optional.thinkingLevel,
    worktree: parsed.worktree === true,
    origin: optional.origin,
    parentRunId: optional.parentRunId,
    stepIndex: optional.stepIndex,
    totalTokens: optional.totalTokens,
    turns: optional.turns,
    endedAt: optional.endedAt,
    reopenGeneration: optional.reopenGeneration,
    transcriptRef: optional.transcriptRef,
    lastAbandonedTurn: optional.lastAbandonedTurn,
  };
}

/**
 * [Batch A + Batch B/C 兼容读] 旧 `.record-binding` 载荷键名归一：recordId /
 * rootSessionId / parentRecordId → subagentId / mainSessionId / parentSubagentId；
 * round → turn、lastAbandonedRound → lastAbandonedTurn（Batch B「旧名读侧兼容」）。
 * 旧 `epoch` 键按 Batch C-5 裁决**读侧忽略**（不映射，存量 binding 归世代 0）。
 * 写侧只写新键，磁盘旧 binding 零改写。
 */
/** 旧键 → 新键映射表（Batch B 读侧兼容词表唯一登记处；写侧只写新键）。 */
const LEGACY_BINDING_KEY_ALIASES: ReadonlyArray<readonly [newKey: string, legacyKey: string]> = [
  ["subagentId", "recordId"],
  ["mainSessionId", "rootSessionId"],
  ["parentSubagentId", "parentRecordId"],
  ["turn", "round"],
  ["lastAbandonedTurn", "lastAbandonedRound"],
];

function normalizeLegacyBindingKeys(raw: Record<string, unknown>): Record<string, unknown> {
  const { recordId, rootSessionId, parentRecordId, round, epoch: _epoch, lastAbandonedRound, ...rest } = raw;
  void _epoch;
  const legacyValues: Record<string, unknown> = {
    recordId,
    rootSessionId,
    parentRecordId,
    round,
    lastAbandonedRound,
  };
  const hasLegacy = Object.values(legacyValues).some((v) => v !== undefined);
  if (!hasLegacy) return rest;
  const adopted: Record<string, unknown> = {};
  for (const [newKey, legacyKey] of LEGACY_BINDING_KEY_ALIASES) {
    const legacyValue = legacyValues[legacyKey];
    if (rest[newKey] === undefined && legacyValue !== undefined) adopted[newKey] = legacyValue;
  }
  return { ...rest, ...adopted };
}

/**
 * 身份必填域检查 + 映射（subagentId/agent/task/startedAt 是重建 light 子代理的最低
 * 要求，残缺载荷拒绝重建）。检查表达式自 readBinding 原样搬移：短路
 * 求值顺序与判读结果逐字节等价（C-data-20 解析权威）；校验通过后在本函数内完成
 * 必填域收窄映射（抽成纯布尔检查会丢失调用方的 TS 属性收窄）。
 * [Batch B-4] mode 必填域随 ExecutionMode 字段删除退出（存量 binding 的 mode 键
 * 读侧自然忽略）。
 */
function projectValidatedIdentityFields(
  parsed: Partial<RecordBinding>,
): Pick<RecordBinding, "subagentId" | "agent" | "task" | "startedAt"> | undefined {
  if (
    parsed.v !== 1 ||
    typeof parsed.subagentId !== "string" ||
    parsed.subagentId === "" ||
    typeof parsed.agent !== "string" ||
    typeof parsed.task !== "string" ||
    typeof parsed.startedAt !== "number"
  ) {
    return undefined;
  }
  return {
    subagentId: parsed.subagentId,
    agent: parsed.agent,
    task: parsed.task,
    startedAt: parsed.startedAt,
  };
}

/**
 * 可选域类型检查归一（非法/缺省 → 各自缺省值，不影响整体判读）。检查表达式自
 * readBinding 原样搬移，逐字段等价。[metrics-gate cyclo 偿还] 逐字段三元检查
 * （原单函数 cyclomatic 18）归一为下方同类检查 helper（表驱动降）——每字段仍是一元
 * 表达式，判读结果与求值顺序逐字节等价（行为保持：纯提取，无判据变化）。
 */
function normalizeOptionalBindingFields(
  parsed: Partial<RecordBinding>,
): Pick<
  RecordBinding,
  | "mainSessionId"
  | "parentSubagentId"
  | "depth"
  | "slug"
  | "turn"
  | "model"
  | "thinkingLevel"
  | "origin"
  | "parentRunId"
  | "stepIndex"
  | "totalTokens"
  | "turns"
  | "endedAt"
  | "reopenGeneration"
  | "transcriptRef"
  | "lastAbandonedTurn"
> {
  return {
    mainSessionId: strOrUndefined(parsed.mainSessionId),
    parentSubagentId: strOrUndefined(parsed.parentSubagentId),
    depth: numOr(parsed.depth, 0),
    slug: strOr(parsed.slug, ""),
    turn: numOrUndefined(parsed.turn),
    // [R4/D6-③] model 空串归一缺席：undefined/缺省/""（存量 binding 空串残留）→
    // undefined = 用户未指定——空串若回流进子代理，「压掉 defaultModelSelection」
    // 经 taskSpec 空串带键路径静默回归（禁空串哨兵，持久化读写两侧纪律）。
    model: modelOrUndefined(parsed.model),
    thinkingLevel: strOrUndefined(parsed.thinkingLevel),
    // 来源身份两字段（H2 S3）：字面量检查归一（非法/缺省 → undefined = "tool" 语义），
    // 对齐 subagent-store.readEntryOriginFields 主 entry 重建侧的同名检查。
    origin: originOrUndefined(parsed.origin),
    parentRunId: strOrUndefined(parsed.parentRunId),
    // [W0 / D1] 步骤索引：number 检查（非法/缺省 → undefined = 不派生，存量 binding
    // 零迁移）；normalize 白名单含本键是 updateBinding read-modify-write
    // round-trip 不丢字段的结构性保证（读出保留 → spread 合并 → 重写带回）。
    stepIndex: numOrUndefined(parsed.stepIndex),
    // 终态 usage 快照三字段（H2 A3）：number 检查（非法/缺省 → undefined = 不派生）。
    totalTokens: numOrUndefined(parsed.totalTokens),
    turns: numOrUndefined(parsed.turns),
    endedAt: numOrUndefined(parsed.endedAt),
    // [u-foundation] 永久会话模型三字段：number / shape 检查（非法/缺省 → undefined
    // = 不派生，存量 binding 零迁移；lastAbandonedTurn 的 null 是合法「无标记」）。
    reopenGeneration: numOrUndefined(parsed.reopenGeneration),
    transcriptRef: transcriptRefOrUndefined(parsed.transcriptRef),
    lastAbandonedTurn: abandonedTurnOrUndefined(parsed.lastAbandonedTurn),
  };
}

// ── 同类检查归一 helper 族（[metrics-gate cyclo 偿还] 表驱动降）─────────────────
// 行为保持依据：每 helper 即原 normalizeOptionalBindingFields 对应字段的一元三元
// 检查原样提取（判据 / 缺省值 / 求值结果逐字节等价）；参数静态类型沿用 RecordBinding
// 字段声明（载荷实为 JSON.parse 产物，运行时任意——typeof/shape 检查照常拦截）。

/** string 检查（非法/缺省 → undefined）。 */
function strOrUndefined(v: string | undefined): string | undefined {
  return typeof v === "string" ? v : undefined;
}

/**
 * model 空串归一缺席（R4/D6-③，禁空串哨兵）：string 检查 + trim 判空——undefined/
 * 缺省/"" 一律归 undefined（= 用户未指定模型）。slug 仍走 strOr（"" 是其合法缺省域），
 * model 的缺省域自 R4 起收敛为 undefined。
 */
function modelOrUndefined(v: string | undefined): string | undefined {
  return typeof v === "string" && v.trim() !== "" ? v : undefined;
}

/** number 检查（非法/缺省 → undefined）。 */
function numOrUndefined(v: number | undefined): number | undefined {
  return typeof v === "number" ? v : undefined;
}

/** number 检查 + 显式缺省值（depth 0 / slug "" 等非 undefined 缺省域）。 */
function numOr(v: number | undefined, fallback: number): number {
  return typeof v === "number" ? v : fallback;
}

/** string 检查 + 显式缺省值（slug "" 等非 undefined 缺省域；model 已改归一缺席，R4/D6-③）。 */
function strOr(v: string | undefined, fallback: string): string {
  return typeof v === "string" ? v : fallback;
}

/** 来源身份字面量检查（非法/缺省 → undefined = "tool" 语义，H2 S3）。 */
function originOrUndefined(v: SubagentOrigin | undefined): SubagentOrigin | undefined {
  return v === "workflow" || v === "tool" ? v : undefined;
}

/** transcriptRef shape 检查（非法/缺省 → undefined = 不派生，u-foundation）。 */
function transcriptRefOrUndefined(v: TranscriptRef | undefined): TranscriptRef | undefined {
  return isTranscriptRefShape(v) ? v : undefined;
}

/** 放弃回合标记检查（null 是合法「无标记」；非法/缺省 → undefined，§3.2.7 单槽）。 */
function abandonedTurnOrUndefined(
  v: SubagentAbandonedTurnDiskMark | null | undefined,
): SubagentAbandonedTurnDiskMark | null | undefined {
  if (v === null) return null;
  return isAbandonedTurnMarkShape(v) ? v : undefined;
}

/**
 * merge 更新 subagent 绑定 sidecar（[H2 A3] 终态写点专用）：读现有 binding → 合并
 * patch → 原子重写。现有 binding 缺失/损坏时**跳过不造新**（updateBinding 不
 * 承担身份创建职责——binding 缺失 = 回填点也未跑过的异常窗口，用部分字段造 binding
 * 会产出残缺身份；writeBinding 才是创建入口）。读侧经 readBinding 新旧名回落，
 * 重写恒落新名（旧名文件经 merge 后以新名重建，旧文件残留由删除级联名单收）。
 * best-effort 语义同写侧。
 */
export function updateBinding(sessionFile: string, patch: Partial<RecordBinding>): void {
  const existing = readBinding(sessionFile);
  if (existing === undefined) return;
  writeBinding(sessionFile, { ...existing, ...patch });
}
