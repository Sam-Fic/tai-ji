// src/execution/persistence/sessions-index.ts
//
// [perf L-1] sessions-index.json —— identity 探测结果的磁盘种子。
//
// 背景：SubagentStore 冷启动首扫需逐个探测 sessions/*.jsonl 的 identity（头部 64KB →
// 尾部 64KB → 全文 fallback）。session 数量大时该探测是冷扫描的主要成本。本模块把
// 「本目录的探测结论」（per-file identity 或负标记）持久化到 sessionsDir 的父目录
// （subagent 树根段 `<root>/<mainSessionId>/subagents/`，与 sessions/ 同级），下次
// 进程/实例首扫直接用索引条目构造缓存条目（零内容读取）。
//
// 语义：
//   - 读侧（loadIndex）永不抛：文件缺失/JSON 损坏/结构不符/版本低 → 空索引（= 今天的
//     全量行为，下回合 dirty 重写自愈）；版本高于自身 → 空索引 + higherVersion 标志
//     （整体忽略不消费，SubagentStore 据此抑制本回合及后续落盘，防 v1/v2 last-writer-wins
//     覆盖振荡）。
//   - 写侧（saveIndex）：tmp(pid+seq)+fsync+rename+目录 fsync 原子写（逐环复刻
//     ManifestStore.writeManifest 的生产模式）。失败本身向上抛；fire-and-forget 的
//     .catch 兜底在 SubagentStore 侧。
//   - 损坏/降级走 logger.warn（含文件路径与原因）：索引是纯性能缓存，回退空索引 +
//     本回合全量重扫是自愈路径，但「缓存被弃用」与「本来就没有缓存」必须可区分——
//     损坏静默回退会把性能回退与外部改写掩盖成正常首跑。
//
// 无状态纯函数模块：不依赖 SubagentStore 任何内部状态。

import * as fs from "node:fs";
import * as path from "node:path";

import { getLogger } from "../../core/logger.ts";
import { writeAtomicFile } from "../../shared/atomic-write.ts";
import { errorCodeOf } from "../../shared/fs-error.ts";

import type { SubagentOrigin } from "../domain/subagent-types.ts";

const logger = getLogger("subagents");

// ============================================================
// 常量（测试锚点 SSOT：SubagentStore 与测试从同一来源引用，禁止内联字面量）
// ============================================================

/** 索引文件名（落 sessionsDir 兄弟位置——写索引不改 sessionsDir 目录 mtime，不击穿 L0 快路径）。 */
export const INDEX_FILENAME = "sessions-index.json";

/** 索引格式版本。schema 变更必须递增：低版本文件整体丢弃（空索引，下回合 dirty 重写自愈）；高版本整体忽略（higherVersion，不重写）。v6：rootSessionId/parentRecordId 键改 mainSessionId/parentSubagentId（旧 v5 索引作废重探）。 */
export const INDEX_VERSION = 6;

/** 两次成功落盘的最小墙钟间隔（节流：overlay 打开期间的高频扫描不放大磁盘写）。 */
export const INDEX_WRITE_MIN_INTERVAL_MS = 60_000;

// ============================================================
// 类型（DM1 磁盘顶层 + DM2 条目）
// ============================================================

/**
 * 正索引条目：「该文件有 identity」的身份字段 + stat 戳。
 *
 * 不含 sessionFile（加载侧由 sessionsDir + basename 重构，绝对路径因 agentDir 迁移
 * 整体失效）；不含 forkDepth（派生源 SubagentView 无此字段，buildRecord
 * 构造 light 时不读——存了也无消费方；未来需要时升 INDEX_VERSION）。
 */
export interface SessionsIndexEntry {
  /** tagged union 判别（负条目为 true）。显式声明 false 供 TS narrowing（与 subagent-store.ts FileCacheEntry 同款）。 */
  negative?: false;
  /** jsonl stat 戳（mtime+size）——不匹配 = 内容变化，调用方回退重探测。 */
  mtimeMs: number;
  size: number;
  id: string;
  agent: string;
  task: string;
  slug: string;
  startedAt: number;
  /** undefined 表示缺失（旧文件/顶层）。JSON 序列化时被丢弃，往返保持 undefined。 */
  mainSessionId: string | undefined;
  parentSubagentId: string | undefined;
  depth: number;
  /**
   * [R4/D6-① 连带] undefined = 探测拿不到 model（尾部探测无 model_change 途经）或
   * 子代理本身未指定模型（缺席语义）——旧「空串合法」哨兵随 R4 禁空串纪律退役，
   * 存量索引条目的 "" 会被读侧归一（buildRecord 消费链）。
   */
  model: string | undefined;
  thinkingLevel: string | undefined;
  /**
   * 来源身份（H2 S3 修复：light→索引→重建往返补全）。undefined = "tool" 语义。
   * v4：identity entry 写点（appendSubagentIdentityEntry）缺 origin/parentRunId 期
   * 产的旧条目 origin 不可信（探测侧未做 fold 补齐），升版作废旧索引一次性重探
   * （probeAndCache 补齐后新条目 origin 维度在位）——此前「可选字段不升版本」的
   * 宽容裁决只适用于读侧容忍的缺省域，不适用于本域（D7 域边界检查消费 origin，
   * 误缺即安全漏洞，见 subagent-store.probeAndCache [S3b origin 补齐]）。
   */
  origin?: SubagentOrigin;
  /** origin="workflow" 时所属 workflow run id（undefined = 缺失/tool 来源）。 */
  parentRunId?: string;
  /**
   * [subagent-domain-redesign G1 / conformance MF-1] 所属组 id（undefined = 不成组）。
   * v5 升版理由与 origin v4 同构：v4 条目产自「探测侧不投影 groupId」的旧写侧，成员
   * 子代理的组身份在索引命中路径恒缺席——重启后 list {group} 查空、冷 resume 成员退化为
   * 成员级通知（组身份不可变 G1 跨重启失守）。升版作废旧索引一次性重探（探测侧
   * probeAndCache 现从 fold 补齐 groupId，新条目维度在位）。
   */
  groupId?: string;
  /**
   * 事件文件（`<recordsDir>/<id>.events`）戳——缓存键第四维（v2 引入）。回合落定写在
   * jsonl 末次写入之后，只比 jsonl 会把过期终态判成新鲜。undefined = 无事件文件。
   */
  eventsMtimeMs?: number;
  eventsSize?: number;
  /**
   * 终态落定（v2 引入）：索引自承终态域，快路径零内容读取即可回答「为什么停/何时停」，
   * 不必再读 `.state` sidecar。缺席（无落定事件）= 在途中断语义。
   */
  receipt?: { stopReason: string; endedAt: number };
  /**
   * 落定统计域（v3 引入）：[② 读侧换源] 后 light 的 turns/totalTokens 来自折叠落定
   * （subagent-settled / subagent-turn-ended 事件）——索引自承后快路径零内容读取即可回答
   * 「停时多少量」，不必读事件文件。与 receipt 同生同灭（有落定才有统计）；缺席 =
   * 无落定（在途中断）或 v2 存量索引（消费侧 undefined 容忍，下回合戳变化重探补齐）。
   * round 不入索引（既有缺口，见 subagent-store.buildEntryFromIndex 消费侧登记）。
   */
  turns?: number;
  totalTokens?: number;
}

/**
 * 负索引条目：「该文件确认无 identity」（junk/异构文件）。与内存负缓存
 * NegativeFileEntry 语义对齐——把「没有」这一事实持久化，跨实例零重探测。
 */
export interface SessionsIndexNegativeEntry {
  negative: true;
  mtimeMs: number;
  size: number;
}

/** 磁盘 JSON 格式版本（唯一写点 = 索引重建；读侧按 it 拒旧格式）。 */
export const SESSIONS_INDEX_VERSION = 6;


/** 索引内 per-file 纳秒 mtime 水印（十进制字符串落盘，避免 BigInt 进 JSON.stringify）。 */
export interface IndexNanosecondStamp {
  jsonl: string;
  events?: string;
}

export interface SessionsIndexFile {
  version: typeof SESSIONS_INDEX_VERSION;
  pid: number;
  entries: Record<string, SessionsIndexEntry | SessionsIndexNegativeEntry>;
  /** 缺省 = 旧版落盘索引：读侧按索引缓存不可用处理并触发重扫，不抛错不污染缓存。 */
  mtimeNs?: Record<string, IndexNanosecondStamp>;
}

/** saveIndex 输入（内存形态）。 */
export interface SessionsIndexData {
  entries: Map<string, SessionsIndexEntry | SessionsIndexNegativeEntry>;
  mtimeNs?: Record<string, IndexNanosecondStamp>;
}

/** loadIndex 输出。恒返回该形态对象（不抛、不返回 null）。 */
export interface LoadedSessionsIndex {
  entries: Map<string, SessionsIndexEntry | SessionsIndexNegativeEntry>;
  /** true = 磁盘版本高于自身：条目整体不消费，且本进程及后续不得写盘（防 v1/v2 互相覆盖振荡）。 */
  higherVersion: boolean;

  mtimeNs?: Record<string, IndexNanosecondStamp>;
}

// ============================================================
// 条目级校验（ES3：单条目损坏仅丢弃该条目，不放大为整体失效）
// ============================================================

// 以下字段组谓词按原 isPositiveIndexEntry 的检查顺序切分（stamp/identity → 会话描述
// → 可选 string → depth/model/thinkingLevel），组内与组间短路求值顺序不变。

/** 戳 + 身份字段组（mtimeMs/size/id/agent）。[Batch B-4] mode 字段随 ExecutionMode 删除退出（存量索引条目的 mode 键读侧自然忽略）。 */
function hasStampAndIdentityFields(v: Record<string, unknown>): boolean {
  return (
    typeof v.mtimeMs === "number" &&
    typeof v.size === "number" &&
    typeof v.id === "string" &&
    typeof v.agent === "string"
  );
}

/** 会话描述字段组（task/slug/startedAt）。 */
function hasSessionDescFields(v: Record<string, unknown>): boolean {
  return typeof v.task === "string" && typeof v.slug === "string" && typeof v.startedAt === "number";
}

/** 可选 string 字段组（mainSessionId/parentSubagentId/parentRunId/groupId：undefined 表示缺失，合法）。 */
function hasOptionalStringFields(v: Record<string, unknown>): boolean {
  return (
    (v.mainSessionId === undefined || typeof v.mainSessionId === "string") &&
    (v.parentSubagentId === undefined || typeof v.parentSubagentId === "string") &&
    (v.parentRunId === undefined || typeof v.parentRunId === "string") &&
    (v.groupId === undefined || typeof v.groupId === "string")
  );
}

/** 来源域字段组（origin 检查宽容：undefined 缺省合法，字面量白名单对齐 readEntryOriginFields）。 */
function hasOriginFields(v: Record<string, unknown>): boolean {
  return (
    v.origin === undefined || v.origin === "workflow" || v.origin === "tool"
  );
}

/** 深度/模型/思考档字段组（model undefined 合法——尾部探测拿不到 / 用户未指定，[R4/D6-①]）。 */
function hasModelFields(v: Record<string, unknown>): boolean {
  return (
    typeof v.depth === "number" &&
    (v.model === undefined || typeof v.model === "string") && // 缺席合法（旧 "" 由消费链归一）
    (v.thinkingLevel === undefined || typeof v.thinkingLevel === "string")
  );
}

/** 事件戳 + 终态落定 + 落定统计域字段组（v2/v3；undefined 合法 = 无事件文件/无落定/存量 v2 索引）。 */
function hasReceiptFields(v: Record<string, unknown>): boolean {
  if (v.eventsMtimeMs !== undefined && typeof v.eventsMtimeMs !== "number") return false;
  if (v.eventsSize !== undefined && typeof v.eventsSize !== "number") return false;
  if (v.receipt === undefined) {
    // v3 落定统计域与 receipt 同生同灭：receipt 缺席时统计字段也必须缺席
    //（有值 = 形态损坏，丢弃条目走重探自愈）。
    return v.turns === undefined && v.totalTokens === undefined;
  }
  if (typeof v.receipt !== "object" || v.receipt === null) return false;
  const r = v.receipt as Record<string, unknown>;
  if (typeof r.stopReason !== "string" || typeof r.endedAt !== "number") return false;
  return (
    (v.turns === undefined || typeof v.turns === "number") &&
    (v.totalTokens === undefined || typeof v.totalTokens === "number")
  );
}

/** 正条目类型谓词：镜像 isIdentityData（session-reconstructor.ts:244-253）的字段检查 + 索引特有戳/形态字段。 */
function isPositiveIndexEntry(raw: unknown): raw is SessionsIndexEntry {
  if (typeof raw !== "object" || raw === null) return false;
  const v = raw as Record<string, unknown>;
  return (
    hasStampAndIdentityFields(v) &&
    hasSessionDescFields(v) &&
    hasOptionalStringFields(v) &&
    hasOriginFields(v) &&
    hasModelFields(v) &&
    hasReceiptFields(v)
  );
}

/** 负条目类型谓词（tagged union 形态检查）。 */
function isNegativeIndexEntry(raw: unknown): raw is SessionsIndexNegativeEntry {
  if (typeof raw !== "object" || raw === null) return false;
  const v = raw as Record<string, unknown>;
  return v.negative === true && typeof v.mtimeMs === "number" && typeof v.size === "number";
}

/**
 * 校验单条索引条目。返回 undefined = 条目损坏，调用方仅丢弃该条目
 * （该文件本回合回退探测，其余条目正常保留/命中）。
 */
export function validateIndexEntry(
  raw: unknown,
): SessionsIndexEntry | SessionsIndexNegativeEntry | undefined {
  if (!isPositiveIndexEntry(raw) && !isNegativeIndexEntry(raw)) return undefined;
  return raw;
}

// ============================================================
// 读侧（IF1：永不抛）
// ============================================================

/** 磁盘顶层已通过形态校验后的窄化视图（version 数值 + entries 对象）。
 *  type alias（非 interface）——赋给Record<string, unknown> 依赖隐式索引签名。 */
type ValidIndexTop = {
  version: number;
  entries: Record<string, unknown>;
};

/** 读索引文件文本。读失败 → null：ENOENT = 正常首跑保持静默；其余读失败（EACCES 等
 * 长期权限异常）warn——索引缺失会被当作「无缓存」全量重扫，权限类异常不会自己消失，
 * 需要可诊断信号区分「首跑无缓存」与「缓存读不到」。 */
function readIndexFile(indexPath: string, indexDir: string): string | null {
  try {
    return fs.readFileSync(indexPath, "utf-8");
  } catch (err) {
    const code = errorCodeOf(err);
    if (code !== "ENOENT") {
      logger.warn("[subagents] sessions-index read failed, fallback to empty index and rescan", {
        detail: { path: indexPath, dir: indexDir, code },
      });
    }
    return null;
  }
}

/** JSON.parse 索引内容。损坏（截断/外部编辑）→ null：索引是纯性能缓存，回退空索引后
 * 本回合全量重扫并重写；warn 是「缓存损坏已被弃用」的唯一可见信号（与「文件不存在」的
 * 静默首跑区分）。 */
function parseIndexJson(raw: string, indexPath: string): unknown {
  try {
    return JSON.parse(raw);
  } catch (err) {
    logger.warn(
      "[subagents] sessions-index corrupted JSON — falling back to an empty index " +
        "(rebuilt after this scan)",
      {
        detail: { path: indexPath, error: err instanceof Error ? err.message : String(err) },
      },
    );
    return null;
  }
}

/** DM1 头部字段形态检查（version 数值 + entries 非空 object 非数组）。 */
function isIndexTopHeader(v: Record<string, unknown>): v is ValidIndexTop {
  return (
    typeof v.version === "number" &&
    typeof v.entries === "object" &&
    v.entries !== null &&
    !Array.isArray(v.entries)
  );
}

/** 顶层结构校验（DM1）。不符 → null（两条 warn 文案与判定条件一一对应）。
 * 缓存形态坏 = 整份索引弃用并本回合重扫，warn 留痕（否则与「无缓存首跑」不可区分）。 */
function readTopLevel(parsed: unknown, indexPath: string): ValidIndexTop | null {
  if (typeof parsed !== "object" || parsed === null) {
    logger.warn(
      "[subagents] sessions-index invalid top-level shape — falling back to an empty index " +
        "(rebuilt after this scan)",
      { detail: { path: indexPath } },
    );
    return null;
  }
  const top = parsed as Record<string, unknown>;
  if (!isIndexTopHeader(top)) {
    logger.warn(
      "[subagents] sessions-index invalid header fields — falling back to an empty index " +
        "(rebuilt after this scan)",
      { detail: { path: indexPath } },
    );
    return null;
  }
  return top;
}

/** 逐条校验收集：坏条目仅丢弃该条目，其余保留（ES3 条目级降级）。 */
function collectValidEntries(
  entriesObj: Record<string, unknown>,
): Map<string, SessionsIndexEntry | SessionsIndexNegativeEntry> {
  const entries = new Map<string, SessionsIndexEntry | SessionsIndexNegativeEntry>();
  for (const [key, value] of Object.entries(entriesObj)) {
    const entry = validateIndexEntry(value);
    if (entry !== undefined) entries.set(key, entry);
  }
  return entries;
}


const NANOSECONDS_DIGITS_RE = /^\d+$/;

function parseIndexMtimeNs(raw: unknown): Record<string, IndexNanosecondStamp> | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const out: Record<string, IndexNanosecondStamp> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value !== "object" || value === null) continue;
    const v = value as Record<string, unknown>;
    if (typeof v.jsonl !== "string" || !NANOSECONDS_DIGITS_RE.test(v.jsonl)) continue;
    if (v.events !== undefined && (typeof v.events !== "string" || !NANOSECONDS_DIGITS_RE.test(v.events))) continue;
    out[key] = {
      jsonl: v.jsonl,
      ...(typeof v.events === "string" ? { events: v.events } : {}),
    };
  }
  return out;
}

export function loadIndex(indexDir: string): LoadedSessionsIndex {
  const empty: LoadedSessionsIndex = { entries: new Map(), higherVersion: false };
  const indexPath = path.join(indexDir, INDEX_FILENAME);

  const raw = readIndexFile(indexPath, indexDir);
  if (raw === null) return empty;

  const parsed = parseIndexJson(raw, indexPath);
  if (parsed === null) return empty;

  const top = readTopLevel(parsed, indexPath);
  if (top === null) return empty;

  if (top.version > INDEX_VERSION) {
    // 高版本：整体忽略（entries 即使合法也不消费）；调用方据 higherVersion 抑制写盘
    return { entries: new Map(), higherVersion: true };
  }
  if (top.version < INDEX_VERSION) {
    // 低版本：整体丢弃 → 空索引；本回合全扫 dirty 后重写自愈
    logger.debug("[subagents] sessions-index stale version, discarded", {
      detail: { path: indexPath, version: top.version, expected: INDEX_VERSION },
    });
    return empty;
  }

  const mtimeNs = parseIndexMtimeNs((top as Record<string, unknown>).mtimeNs);
  return {
    entries: collectValidEntries(top.entries),
    higherVersion: false,
    ...(mtimeNs !== undefined ? { mtimeNs } : {}),
  };
}

// ============================================================
// 写侧（IF2：原子写；失败向上抛——fire-and-forget 的 .catch 兜底在调用方）
// ============================================================

/**
 * 原子写索引（shared/atomic-write 统一原语，U6b 迁移：tmp → fsync → rename →
 * fsync 目录）。原逐行实现（逐环复刻 ManifestStore.writeManifest 的生产模式）
 * 与 writeAtomicFile 逐环等值；tmp 带 pid+单调序号双后缀防撞的语义由原语的
 * atomicTmpPathFor 接管（pid 防两进程共用同一 tmp，seq+rand 防同进程并发
 * saveIndex 共用同一 tmp）。rename 原子性保证读侧看到旧版或完整新版，绝无半成品。
 * ensureDir:false——旧实现无 mkdir（目录由 sessionsDir 布局保证），缺目录维持
 * fail-fast 上抛（调用方 .catch 兜底），不静默重建。
 *
 * 失败向上抛——SubagentStore 的 flushIndexAfterScan 以 fire-and-forget .catch 消费
 *（写失败不影响任何扫描结果，恢复 dirty 待下回合过窗重试）。
 */
export async function saveIndex(indexDir: string, data: SessionsIndexData): Promise<void> {
  const filePath = path.join(indexDir, INDEX_FILENAME);
  const fileEntries = Object.fromEntries(data.entries);
  const mtimeNs: Record<string, IndexNanosecondStamp> = { ...(data.mtimeNs ?? {}) };
  // 调用方未显式提供 mtimeNs（直接调 saveIndex 的兼容路径）时尽力按 sessions 目录实文件补齐，
  // 保证落盘索引始终携带纳秒水印；文件不可 stat 的条目留空，读回时按 stale 重扫。
  for (const key of Object.keys(fileEntries)) {
    if (mtimeNs[key] !== undefined) continue;
    try {
      const st = fs.statSync(path.join(indexDir, "sessions", path.basename(key)), { bigint: true });
      mtimeNs[key] = { jsonl: st.mtimeNs.toString() };
    } catch (e) {
      // 文件不存在或无 stat 权限：不写水印，下次 loadIndex 按缺水印重扫（best-effort 补齐）
      logger.warn("[subagents] sessions-index mtime stat failed", {
        detail: { entry: path.basename(key), error: e instanceof Error ? e.message : String(e) },
      });
    }
  }
  const file: SessionsIndexFile = {
    version: INDEX_VERSION,
    pid: process.pid,
    entries: fileEntries,
    ...(Object.keys(mtimeNs).length > 0 ? { mtimeNs } : {}),
  };
  await writeAtomicFile(filePath, JSON.stringify(file), { ensureDir: false });
}
