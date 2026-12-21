// src/execution/persistence/subagent-events.ts
//
// W1 [D3]：subagent record 事件文件词表与 fold 单源。
//
// 为什么需要它：subagent 状态此前写六个介质（子 session jsonl / .state /
// .binding / .alive / 主 session 全量快照 entry / manifest+index），无事件
// 流——「事实源介质数 = 1」的 W1 目标要求 subagent 域有一个与 run 侧
// `<runId>.events.jsonl` 同构的事件文件作为唯一事实源（设计 w1-run-record-
// run-log-authority §3.3 D3 候选二裁决：独立事件文件、子 session 只做渲染源）。
//
// 本模块承载（契约层，写点接线归 U2a / 读侧消费归 U3）：
// 1. 六类事件词表（判别键 type）——与设计 D3 映射表逐项对应，每类事件的 doc
//    注释标注「对应现状写点」；原第 7 类 subagent-bound 已退役（[bound 事件退役
//    2026-12-20] 锚字段并入 created / turn-ended / settled，旧文件经第四代兼容读折算）；
// 2. 行级单调 seq 信封——W2 通知去重键（终态事件身份）的载体（设计目标 4）；
// 3. 事件文件首行头行形态 `{"type":"subagent-events","id":...}`——无 .jsonl 后缀
//    代价的补偿（文件自描述；检查点④：session-reader 首行读命中非 session header
//    即忽略，零成本）；旧头行 `{"type":"record-events"}`（[Batch D] 改名前落盘）
//    读侧兼容识别，写侧只写新头行；
// 4. 事件文件读写原语（createSubagentEventStream：append 单调分配 seq + scan 坏行
//    宽容跳过）；
// 5. fold 纯函数族（applySubagentEvent 单步 + foldSubagentEvents 全量/
//    增量共用——增量 = 以既有 state 为 initial 重入，seq 单调检查保证幂等）。
//
// 落点裁决（D3）：`<recordsDir>/<sa-id>.events`（与 manifest 同目录同主名，寻址 =
// 注册条目 id 直接定址，无需扫描）。无 .jsonl 后缀的结构性收益：session-reader
// 的 .jsonl 扫描与 runtime legacy 目录扫描全部结构性忽略该文件族（「被忽略或被
// 误读」两类风险一次排空）。清理归删主会话级联（runtime session-content-cascade，
// 2026-10-12 裁决；统一保留维护回合不再是其回收通道）。
//
// tail 增量读取（offset 续读 / 完整行边界 / 坏行宽容）不在本模块——event-tail.ts
// 是域无关的 tail 原语层，本模块只提供 parseSubagentEventFileLine 行解析器与
// isSubagentEventHeaderLine 头行判定两注入件。

import { join } from "node:path";

import { getLogger } from "../../core/logger.ts";
// [§3.1.3 基座单源] append/scan 实现在 shared/jsonl-event-stream.ts（与 run log
// 共用同一实现体，差异经策略注入——本文件只提供子代理域策略）。
import { JsonlEventStream } from "../../shared/jsonl-event-stream.ts";
// [subagent-observability u3] 回合落定事实字段类型（FailureCause/AgentUsageTotal 权威
// = SDK 协议词表家址——type-only 引用零运行时依赖）。
import type { AgentUsageTotal, FailureCause } from "@zhushanwen/subagent-engine-sdk";
import type { SubagentReopenGeneration, TurnOutcome, SubagentStatus, SubagentOrigin, SubagentStopReason, TranscriptRef } from "../domain/subagent-types.ts";
import type { SubagentModelSource } from "../domain/subagent-model.ts";
import type { SubagentAbandonedTurnMark } from "../domain/subagent-types.ts";

// ── 放弃回合标记的磁盘形状（B5 泛词消歧 A7 单源）──────────────────

/**
 * 放弃回合标记的磁盘形状（.events 事件内 lastAbandonedTurn 键的值 + .binding
 * 载荷同款）：[Batch B/C 改名] 键名 `reopenGeneration`/`turn`；存量旧形状
 *（冻结键 `epoch`/`round`，B0-06 绑定 sidecar 身份锚时代）按「旧 epoch 键读侧忽略」
 * 裁决处理——本形状只认新键，旧形状（新键缺席）读点归无标记（不报错）。
 * 内存源 {@link SubagentAbandonedTurnMark} 与本形状的写读映射单源 =
 * {@link abandonedTurnMarkToDiskMark} / {@link abandonedTurnMarkFromDiskMark}——
 * 事件与 binding 载荷两个磁盘介质共用，禁散写。
 */
export interface SubagentAbandonedTurnDiskMark {
  reopenGeneration: number;
  turn: number;
}

/** 内存 mark → 磁盘形状（写点映射；null/undefined 透传保留「无标记」三态）。 */
export function abandonedTurnMarkToDiskMark(
  mark: SubagentAbandonedTurnMark | null | undefined,
): SubagentAbandonedTurnDiskMark | null | undefined {
  if (mark === undefined) return undefined;
  if (mark === null) return null;
  return { reopenGeneration: mark.reopenGeneration, turn: mark.turn };
}

/** 磁盘形状 → 内存 mark（读点映射；null/undefined 透传；旧形状缺新键归无标记）。 */
export function abandonedTurnMarkFromDiskMark(
  mark: SubagentAbandonedTurnDiskMark | null | undefined,
): SubagentAbandonedTurnMark | null | undefined {
  if (mark === undefined) return undefined;
  if (mark === null) return null;
  return { reopenGeneration: mark.reopenGeneration, turn: mark.turn };
}

const eventLogger = getLogger("record-events");

// ── 文件形态（D3 落点）────────────────────────────────────────

/** subagent 事件文件后缀（无 .jsonl——结构性规避三类 .jsonl 扫描器，见模块头注释）。 */
export const SUBAGENT_EVENTS_SUFFIX = ".events";

/**
 * subagent 事件文件路径：`<recordsDir>/<sa-id>.events`。
 *
 * recordsDir = getSubagentRecordsDir(mainSessionId)（与 manifest 同目录，mainSessionId
 * 树内分区）；与 manifest 同主名的对偶关系（<sa-id>.json / <sa-id>.events）是 D3 的显式裁决。
 */
export function subagentEventsPath(recordsDir: string, id: string): string {
  assertValidSubagentId(id);
  return join(recordsDir, `${id}${SUBAGENT_EVENTS_SUFFIX}`);
}

/**
 * record id 白名单：`[\w-]`（字母数字下划线短横线）+ 长度 ≤128。
 *
 * 与 worktree-manager 的本地 SAFE_ID_RE 同式（本模块不 import 它——那会拖入
 * worktree 层依赖边；两处同式漂移由本注释锚定）。subagent id 生产源 =
 * subagent-access.ts 的 `sa-${crypto.randomUUID()}`，字符集 ⊆ 白名单；首字符
 * 白名单排除 "."、".." 与隐藏文件形态，防路径穿越。
 */
const SUBAGENT_ID_PATTERN = /^[\w-]{1,128}$/;

function assertValidSubagentId(id: string): void {
  if (!SUBAGENT_ID_PATTERN.test(id)) {
    throw new Error(
      `非法 subagent id ${JSON.stringify(id)}：事件文件名只接受 [A-Za-z0-9_-] 字符集、长度 ≤128 的 id（防路径穿越）。id 应来自 subagent-access.ts 的 sa-<uuid>；收到非法值时检查调用方的 id 传递链。`,
    );
  }
}

// ── 首行头行形态（D3「无后缀的代价补偿」）─────────────────────

/**
 * 头行 type 判别值（现行写侧值；与事件词表的 type 命名空间不相交——头行不是事件）。
 * 旧头行值 `record-events`（[Batch D] 改名前落盘的存量文件）由
 * {@link LEGACY_SUBAGENT_EVENTS_HEADER_TYPE} 承载，读侧双识别、写侧只写新值。
 */
export const SUBAGENT_EVENTS_HEADER_TYPE = "subagent-events";

/** 旧头行 type 判别值（[Batch D] 改名前存量文件的兼容读；写侧不再产出）。 */
const LEGACY_SUBAGENT_EVENTS_HEADER_TYPE = "record-events";

/**
 * 事件文件首行头行：`{"type":"subagent-events","id":"..."}`。
 *
 * 作用是纯自描述（文件无 .jsonl 后缀，首行声明「这是 subagent 事件文件」）——
 * 不承载状态、不参与 fold；读者侧命中即静默跳过（检查点④：session-reader 首行
 * 读命中非 session header 即忽略）。写侧契约 = 文件创建时写恰一行（append 首写
 * 时落，见 FileSubagentEventStream）。旧头行 `record-events` 读侧兼容识别
 *（isSubagentEventHeader 双识别，磁盘旧文件零改写）。
 */
export interface SubagentEventHeader { // oe-exempt:20260929:framework:workflow/子代理协议契约类型——ports 类型契约先行、单实现常态（dev-0.10.5 已验收代码 merge 带入）
  type: typeof SUBAGENT_EVENTS_HEADER_TYPE;
  /** record id（= 文件主名 sa-id）。 */
  id: string;
}

/** 头行序列化形态（append 首写时落盘的 JSON 单行）。 */
export function toSubagentEventHeader(id: string): SubagentEventHeader {
  return { type: SUBAGENT_EVENTS_HEADER_TYPE, id };
}

/** 值级头行判定（JSON.parse 产物 → 头行形状校验，新旧头行 type 双识别；fold/scan 命中即跳过）。 */
export function isSubagentEventHeader(value: unknown): value is SubagentEventHeader {
  if (typeof value !== "object" || value === null) return false;
  const rec = value as { type?: unknown; id?: unknown };
  const isHeaderType = rec.type === SUBAGENT_EVENTS_HEADER_TYPE || rec.type === LEGACY_SUBAGENT_EVENTS_HEADER_TYPE;
  return isHeaderType && typeof rec.id === "string" && rec.id.length > 0;
}

/**
 * 行级头行判定（readEventTail 的 isHeader 注入用——值级判定 isSubagentEventHeader
 * 的行级包装：parse 失败/空行/非头行均 false）。头行命中后 readEventTail 静默跳过
 * 不计坏行，record `.events` 文件每次冷读不再产出「skipped 1 bad lines」误报。
 */
export function isSubagentEventHeaderLine(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed.length === 0) return false;
  try {
    return isSubagentEventHeader(JSON.parse(trimmed));
  } catch {
    return false;
  }
}

// ── 事件词表（D3 映射表，恰好 6 类）────────────────────────────

/** 事件类型全集（判别键）。恰好 6 个——created / turn-started / turn-ended /
 *  settled / reopened / model-override。
 *  [bound 事件退役 2026-12-20] 原第 2 类 `subagent-bound` 退役（第 7 类是
 *  subagent-model-override）：锚字段（sessionFile / engine / engineHandle）并入
 *  created（创建即知）与 turn-ended / settled（晚知）的锚字段；存量 `.events` 里
 *  的旧 bound 行经 {@link RETIRED_SUBAGENT_EVENT_TYPES} 读侧折算（词表不含退役名、
 *  写侧永不产出——SubagentEventInput 类型层构造性保证）。
 *  [Batch D 改名] 词根 record-* → subagent-*；旧名（三代）经 LEGACY 映射读侧归一。
 *  词表成员的增删须先改设计 D3 映射表再动此词表。 */
export const SUBAGENT_EVENT_TYPES = [
  "subagent-created",
  "subagent-turn-started",
  "subagent-turn-ended",
  "subagent-settled",
  "subagent-reopened",
  "subagent-model-override",
] as const;

export type SubagentEventType = (typeof SUBAGENT_EVENT_TYPES)[number];

/**
 * 第四代兼容读：已退役的事件名（[bound 事件退役 2026-12-20]）。
 *
 * 为什么单列而不在 SUBAGENT_EVENT_TYPES：写侧词表 7 → 6（绑定事件类型从事件流
 * 移除）；存量 `.events` 文件里的旧 bound 行（三代旧名经 LEGACY 映射归一后即
 * `subagent-bound`）读侧仍须可解析——解析产物是 {@link SubagentRetiredBoundEvent}
 * （只出现在读侧的折算载体），fold 把字段折算进 anchor 槽位 + reopenGeneration。
 */
export const RETIRED_SUBAGENT_EVENT_TYPES = [
  "subagent-bound",
] as const;

export type RetiredSubagentEventType = (typeof RETIRED_SUBAGENT_EVENT_TYPES)[number];

/**
 * 旧名兼容映射表（改名兼容读，写侧只写现行名），三代旧名逐键列举（不通配）：
 *   [unified-delivery-semantics v13.1 波 7] `record-round-*` → `record-execution-*`；
 *   [Batch B 改名 2026-12] `record-execution-*` → `record-turn-*`（回合统一 turn，
 *   execution 不再作为回合词）；
 *   [Batch D 改名 2026-12] `record-*` 本体 → `subagent-*`（事件词根统一 subagent）。
 * 映射表扁平化到现行名（旧名 → 现行名直达），模块私有——读侧唯一入口是下方同名归一
 * 函数（存量磁盘 events 文件的归一点在**行解析层**（parseSubagentEventLine）：旧名事件
 * 读入时归一为新名词表（磁盘旧事件零改写，fold/比较面只见新词）。写侧只写新名
 *（subagent-store-turns 两事件 + record-restart-sweep 合成事件）。新名只能追加、不得再改
 *（第四次改名须先补版本字段，对齐 B 档「格式演进」裁决）。
 * [bound 事件退役 2026-12-20] `record-bound` 的归一目标仍是退役名 `subagent-bound`
 *（映射形状不变，历史冻结锚）；退役名经第四代兼容读折算进新承载（见
 * normalizeRetiredBoundEvent）。
 */
const LEGACY_SUBAGENT_EVENT_TYPE_ALIAS_MAP = {
  "record-round-started": "subagent-turn-started",
  "record-round-idle": "subagent-turn-ended",
  "record-execution-started": "subagent-turn-started",
  "record-execution-idle": "subagent-turn-ended",
  "record-created": "subagent-created",
  "record-bound": "subagent-bound",
  "record-turn-started": "subagent-turn-started",
  "record-turn-ended": "subagent-turn-ended",
  "record-settled": "subagent-settled",
  "record-reopened": "subagent-reopened",
  "record-model-override": "subagent-model-override",
} as const satisfies Record<string, SubagentEventType | RetiredSubagentEventType>;

/**
 * 旧事件名词归一（波 7 改名兼容读侧唯一入口）：旧名 → 新名（或退役名），词表外
 * 返回 undefined。函数形态（非裸映射表导出）——消费方只经由本入口查询，映射表私有
 * 使「归一词表」不会被子包逐字复制（改名第三次演进时改表不改消费方）。
 */
export function LEGACY_SUBAGENT_EVENT_TYPE_ALIASES(
  eventType: string,
): SubagentEventType | RetiredSubagentEventType | undefined {
  return LEGACY_SUBAGENT_EVENT_TYPE_ALIAS_MAP[eventType as keyof typeof LEGACY_SUBAGENT_EVENT_TYPE_ALIAS_MAP];
}

/**
 * 事件公共信封：行级单调序号 + 墙钟时间戳。
 *
 * seq（1 起严格递增，同一文件内全序）：同一事件的唯一行身份——W2 通知去重键
 * （终态事件身份）的载体 + tail 截断重建后全量重读的 fold 去重依据（seq ≤ 已见
 * 水位的行按重放跳过，见 foldSubagentEvents）。ts 对齐 run 侧 EventEnvelope
 * 的派生视图需求（fold 派生统计/新鲜度判据消费墙钟）。
 */
export interface SubagentEventEnvelope {
  seq: number;
  ts: number;
}

/**
 * 引擎锚（子代理会话定位三件：sessionFile / engine / engineHandle）。
 *
 * 承载面 = subagent-created（创建期已知的锚：pi 常规派发发起即知）与
 * subagent-turn-ended / subagent-settled（晚知锚：fork 运行中发现 / zcode 回合末
 * 回填 / 取消前提升）的载荷字段，以及第四代兼容读折算的退役 bound 事件；fold 把
 * 这些字段归并进 {@link SubagentEventFoldState.anchor} 单槽位（后写覆盖，缺席保旧）。
 * 三字段均可缺席（= 该维尚未知）：sessionFile 缺席与空串同义（未知）。
 */
export interface SubagentEventAnchor {
  sessionFile?: string;
  engine?: string;
  engineHandle?: { sessionRef: Record<string, string> };
}

/**
 * `subagent-created`——子代理创建写入（事件文件首条事件）。
 *
 * 对应现状写点（D3 表行 1）：register（subagent-store 写点①）+ v2 注册条目（同点
 * 双写：事件文件是事实，主 session 注册条目是锚）。
 */
export interface SubagentCreatedEvent extends SubagentEventEnvelope { // oe-exempt:20260929:framework:workflow/子代理协议契约类型——ports 类型契约先行、单实现常态（dev-0.10.5 已验收代码 merge 带入）
  type: "subagent-created";
  /** record id（= 文件主名 sa-id）。 */
  id: string;
  agent: string;
  task: string;
  slug: string;
  origin: SubagentOrigin;
  /** origin="workflow" 时所属 run id（tool 来源缺省）。 */
  parentRunId?: string;
  /** origin="workflow" 时在 run 内的步骤索引（tool 来源缺省）。 */
  stepIndex?: number;
  /**
   * [subagent-domain-redesign M1] 所属组 id（additive；旧事件缺席 = 不成组）。写侧只在
   * identity 提供时落键（buildCreatedEventPayload 条件写）；fold 读入 identity 域
   * （SubagentEventFoldState.identity.groupId）后经重建链进 manifest / 读模型。G1：事件只
   * 写一次（created 即创建期），reopen / 续聊不改——G2 单值字段至多一组由声明形态
   * 结构性承载（机器检查 scripts/check-subagent-group-contract.mjs）。
   */
  groupId?: string;
  /** 根 session id（session 隔离过滤用）。 */
  mainSessionId: string;
  /** 直接父子代理 id（层级树构建用；顶层缺省）。 */
  parentSubagentId?: string;
  /** subagent 递归深度（顶层 = 0）。 */
  depth: number;
  startedAt: number;
  /**
   * [bound 事件退役 2026-12-20] 引擎锚（创建期已知形态）：sessionFile 发起即知
   *（pi 常规派发）；engine 恒写（resolveEngineRouteId 归一，缺省 pi）；engineHandle
   * 创建期通常未确立（缺席）。fork 派发 / zcode 的晚知锚由 turn-ended / settled 承载。
   */
  sessionFile?: string;
  engine?: string;
  engineHandle?: { sessionRef: Record<string, string> };
  /** 创建时写权世代（恒 0；旧 bound 事件读侧折算同槽位）。 */
  reopenGeneration?: SubagentReopenGeneration;
  /**
   * 模型留痕（与 .binding 的 model 同源；undefined = 用户未指定模型，
   * 引擎自身缺省解析）。写入点 = 记录创建，故与 created 事件同生。
   */
  model?: string;
  /** 派发期模型来源（SubagentState.modelSource 同域；缺席 = 未标注/存量）。 */
  modelSource?: SubagentModelSource;
  /** 思考档位留痕（同上；undefined = 未指定）。 */
  thinkingLevel?: string;
  /**
   * 创建时启用 worktree 隔离（与 .binding 的 worktree 同源；重建侧
   * hadWorktree 的恢复源）。undefined/false = 未启用。
   */
  worktree?: boolean;
}

/**
 * `subagent-bound`——**已退役**（[bound 事件退役 2026-12-20]）：不再属于事件词表
 *（SUBAGENT_EVENT_TYPES 6 类）、写侧永不产出；仅作为第四代兼容读的折算载体
 *（parseSubagentEventLine 对存量 `.events` 旧 bound 行的解析产物）。fold 把
 * sessionFile / engine / engineHandle 折算进锚槽位、reopenGeneration 折算进世代槽位
 *（等价于旧版 bound 事件的折叠效果）。候选字段形态归一在
 * normalizeRetiredBoundEvent 内完成（缺省/坏值不炸读）。
 */
export interface SubagentRetiredBoundEvent extends SubagentEventEnvelope {
  type: "subagent-bound";
  /** 子 session 文件绝对路径（旧行缺失/坏值归一为 "" = 未知）。 */
  sessionFile: string;
  /** 实际执行引擎 id（旧行缺失归一为缺省 pi）。 */
  engine: string;
  /** 引擎自描述定位符（旧行缺失/坏值归一为 { sessionRef: {} }）。 */
  engineHandle: { sessionRef: Record<string, string> };
  /** 绑定生效的世代（旧行缺失归一为 0；旧键 `epoch` 按 C-5 裁决读侧忽略）。 */
  reopenGeneration: SubagentReopenGeneration;
}

/**
 * `subagent-turn-started`——执行（agent run）回合开始。
 *
 * [Batch B 改名] 旧名 `record-execution-started`（波 7 前身 `record-round-started`）
 * 解析层归一兼容，存量旧名事件读入即映射到本类型——磁盘零改写。
 *
 * 对应现状写点（D3 表行 3）：resumeTurn / reopen 后续回合（首回合经 created
 * 隐含，续回合显式写入——子代理回合粒度事件进事件文件 是 D5 增量裁决：不进则
 * .state 仍是事实源，事实源介质数降不到 1）。
 */
export interface SubagentTurnStartedEvent extends SubagentEventEnvelope { // oe-exempt:20260929:framework:workflow/子代理协议契约类型——ports 类型契约先行、单实现常态（dev-0.10.5 已验收代码 merge 带入）
  type: "subagent-turn-started";
  /** 回合序号（递增，写侧计数链）。 */
  turn: number;
  reopenGeneration: SubagentReopenGeneration;
}

/**
 * `subagent-turn-ended`——执行（agent run）回合落定（为什么停 + 回合统计快照）。
 *
 * [Batch B 改名] 旧名 `record-execution-idle`（波 7 前身 `record-round-idle`）解析层
 * 归一兼容，存量旧名事件读入即映射到本类型——磁盘零改写。
 *
 * 对应现状写点（D3 表行 4）：settleTurn（.state 写点）。.state 降级为本事件
 * 的落盘落盘派生视图（D2 sidecar 裁决表 .state 行）。
 *
 * [subagent-observability §3.3.3] 事件停因事实链：`engineStopReason`/`failure`/
 * `promptDisposition` 承载引擎原值 + 失败分类 + 接管三态；`stopReason` 与内存
 * rec.stopReason 同源（写点 = turnStopReasonOf——引擎原值优先，旧引擎无事实时
 * 回落 kind 派生展示词，被接管回合不写）。消费方先读事实字段、缺省回落本值；历史事件
 * 解析按解析词表纪律放行（旧事件只有 stopReason，事实字段缺席）。
 */
export interface SubagentTurnEndedEvent extends SubagentEventEnvelope { // oe-exempt:20260929:framework:workflow/子代理协议契约类型——ports 类型契约先行、单实现常态（dev-0.10.5 已验收代码 merge 带入）
  type: "subagent-turn-ended";
  /** 回合结束时点的累计回合数（[② 读侧换源] ——回合计数进回合落定事件：resume 水合的折叠源，
   *  原 `.binding` round 快照的承载接替；首回合结束（无 turn-started 事件）也在此
   *  落盘回合计数）。 */
  turn: number;
  /**
   * 回合结束停因（与 rec.stopReason 同源——引擎原值 stop/error/aborted 优先，旧引擎
   * 无事实回落派生展示词；详见本事件头注）。
   * undefined = 无停因可言的回合结束（被接管回合——引擎未执行，§3.3.1 P6 第三形态）。
   */
  stopReason?: SubagentStopReason;
  /**
   * [u3 事实字段] 引擎停因原值（值域 = TURN_TERMINAL_STOP_REASONS 三态 stop/error/
   * aborted；产出方 = u1 判定链接线）。undefined = 引擎停因不可得（迁移期回落事件 /
   * 被接管回合——引擎未执行无停因）。
   */
  engineStopReason?: SubagentStopReason;
  /**
   * [u3 事实字段] 失败分类（收尾边沿一次产出，写入后不可替换——§3.3.2 三硬规则；
   * 结构 = SDK FailureCause 判别联合）。undefined = 无失败发生（成功回合 / 被接管回合）。
   */
  failure?: FailureCause;
  /**
   * [u3 事实字段] pi 接管三态（started/queued/handled；handled = 本条 prompt 未启动
   * 任何 run——被接管的事实字段，§3.3.1 P6）。undefined = 无 disposition 事实。
   */
  promptDisposition?: "started" | "queued" | "handled";
  /**
   * [u3 事实字段] 观察性事实（引擎侧摘要，如「SO 未调用」——§3.3.10 分源表述：
   * 观察降级落此处，不改写 failure）。undefined = 无观察项。注意承载分源：交付
   * 谓词缺项在 worker 脚本侧执行，不经本字段——落脚本结果 observations / run
   * 终局事件 partialMembers / workflow_control 成员行 missingDeliverables 三面。
   */
  observations?: string[];
  /**
   * [u3 事实字段] 回合落定 usage 快照（最终尝试值——失败尝试 usage 经运行日志
   * auto_retry 事件可查，§3.3.1 P5 统计）。undefined = 引擎未上报结构化 usage。
   */
  usage?: AgentUsageTotal;
  /** [u3 事实字段] 重试尝试计数（auto_retry_start 事件数；无重试 = 缺省不落键）。 */
  retryAttempts?: number;
  /**
   * [B4 退役读容忍位] 失联清点附注（swept 标记 + evidence）：生产写点不存在
   * （历史清点链已退役），派生视图消费已删（SubagentListItem/lastTurn 不再上浮，
   * B4 同批）；本键仅为存量旧事件解析容忍（B0 #19——旧事件带键不报错不丢弃）。
   * undefined = 正常回合结束事件。
   */
  swept?: { at: number; evidence: string };
  /**
   * 回合被弃置的标记（与 .binding 的 lastAbandonedTurn 同源；undefined = 无此
   * 记录，null = 显式清空）。回合结束是它的天然写点。
   * [Batch B/C 改名] 磁盘形状 = {@link SubagentAbandonedTurnDiskMark}（键
   * `reopenGeneration`/`turn`；旧形状 `epoch`/`round` 读侧忽略，见其注释）；
   * 内存源（SubagentAbandonedTurnMark）经 {@link abandonedTurnMarkToDiskMark} 写点映射。
   */
  lastAbandonedTurn?: SubagentAbandonedTurnDiskMark | null;
  /** 回合结束时点的累计回合数快照（统计终值以 subagent-settled 为准，本值是过程快照）。 */
  turns: number;
  /** 回合结束时点的累计 token 快照（同上）。 */
  totalTokens: number;
  /**
   * 回合结束 result 摘要锚（subagent-settled.resultSummary 同款截断摘要；可选——旧
   * 事件行与空结果回合缺席）。承接 v1 回合结束 result 显示信号（U8b：回合结束迁移
   * 恰翻 result，是「回合结束等待续聊」的展示侧）——W1 停写 v1 entry 后回合结束粒度的
   * result 断供由本锚补齐（终局全文仍只在 v2 终态条目一次性写，D1）。
   * [u3 空正文语义] 空串 = 无文本输出（纯工具调用收尾），非异常不告警。
   */
  resultSummary?: string;
  /**
   * 回合结束失败原因原文（可选——成功回合与旧 事件行缺席）。失败回合 outcome.reason
   * 的回合粒度结构化承载（派生视图 error 供源；v1 rec.error 显示信号的 事件文件承接，
   * W1 终态同步 F2-2 裁决）。resultSummary 的失败摘要句是兼容形态，本字段是权威。
   */
  error?: string;
  /**
   * [§3.3.6 evidence 取证指针] 失败回合的引擎子进程 stderr tee 文件绝对路径（可选——
   * 成功回合引擎不上报；仅诊断引用，文件受引擎侧轮转与过期清理管辖，读侧不假设
   * 其永存）。additive 可选字段，旧事件缺席零迁移。
   */
  stderrTeePath?: string;
  /**
   * [bound 事件退役 2026-12-20] 晚知引擎锚（回合落定时点已知形态）：fork 运行中
   * 发现 / zcode 回合末回填的 sessionFile / engine / engineHandle 并入本事件
   * （created 创建期未带时的晚知锚落点；旧 bound 事件已退役）。
   */
  sessionFile?: string;
  engine?: string;
  engineHandle?: { sessionRef: Record<string, string> };
}

/**
 * `subagent-settled`——子代理终局。
 *
 * 对应现状写点（D3 表行 5）：archive / settleSession / legacy 终态（v2 终态条目同点
 * 双写）。收编（D4）幂等追加的终态事件也是本类型（stopReason=interrupted 族）。
 */
export interface SubagentSettledEvent extends SubagentEventEnvelope { // oe-exempt:20260929:framework:workflow/子代理协议契约类型——ports 类型契约先行、单实现常态（dev-0.10.5 已验收代码 merge 带入）
  type: "subagent-settled";
  stopReason: SubagentStopReason;
  /** 终局展示形态（completed/failed/cancelled；终态条目 turnOutcome 同源）。 */
  turnOutcome?: TurnOutcome;
  /** failed 终局的错误文本。 */
  error?: string;
  endedAt: number;
  /** 统计终值（turns/token 的终局定稿——此后不再变化）。 */
  turns: number;
  totalTokens: number;
  /**
   * result 摘要锚（截断摘要——全文只在主 session v2 终态条目一次性写，事件行
   * 保持小；D3 载荷要点「result 摘要锚」的字面落点）。
   */
  resultSummary?: string;
  /**
   * [bound 事件退役 2026-12-20] 晚知引擎锚（终局收尾时点已知形态）：取消 / 中断
   * 等不经回合落定（turn-ended）直接 settleSession 的路径在此携带锚（fork 运行中
   * 发现 / 取消前锚提升），保证终态事件仍可单独给出会话锚。
   */
  sessionFile?: string;
  engine?: string;
  engineHandle?: { sessionRef: Record<string, string> };
}

/**
 * `subagent-reopened`——终态后重开（可续实体回边）。
 *
 * 对应现状写点（D3 表行 6）：markReopened。世代递增 + turn 归零（与
 * .binding 的 reopenGeneration 持久化同源——notifyId `id:epoch:round` 防撞维度，
 * 数字段格式不变）。
 */
export interface SubagentReopenedEvent extends SubagentEventEnvelope { // oe-exempt:20260929:framework:workflow/子代理协议契约类型——ports 类型契约先行、单实现常态（dev-0.10.5 已验收代码 merge 带入）
  type: "subagent-reopened";
  /** 递增后的新世代。 */
  reopenGeneration: SubagentReopenGeneration;
  /** 归零后的回合计数（恒 0——字段显式承载 D3「turn 归零」载荷）。 */
  turn: number;
  /**
   * 谱系引用（与 .binding 的 transcriptRef 同源——markReopened 是它的写点；
   * undefined = 未落）。
   */
  transcriptRef?: TranscriptRef;
}

/**
 * `subagent-model-override`——chat 域用户覆盖记录写入（模型切换意图事件）。
 *
 * [subagent-model-switch §6.2] 用户覆盖的持久化载体 = 执行记录（事件流）新增字段：
 * 载荷即 {@link ModelOverride} 的意图形状——`ref` 恒为用户目标 ref（非引擎回读
 * 生效值，§6.4 生效值不进记录）；`thinkingLevel` 仅用户显式选择档位时携带。
 * 不变量约束由形状构造性承载：事件后写覆盖 fold 槽位 → 至多一个生效覆盖（不变量 2）；
 * 切换操作不触碰 subagent-created 事件（`model` 盖章值不改写——不变量 5）。
 * 折叠消费：fold.modelOverride → resume 水合（hydrateResumeBaseline 缺省回填）+
 * 扫描派生视图（scanFile light 补写）——重启后解析第 0 层从记录链恢复覆盖。
 */
export interface SubagentModelOverrideEvent extends SubagentEventEnvelope { // oe-exempt:20260929:framework:workflow/子代理协议契约类型——ports 类型契约先行、单实现常态（dev-0.10.5 已验收代码 merge 带入）
  type: "subagent-model-override";
  /** 用户目标模型 ref（结构单源 = SDK ModelRef 的结构等价形状；provider/modelId）。 */
  ref: { provider: string; modelId: string };
  /** 用户显式选择的 thinking 档位（缺省 = 未选择，下一回合按解析链候选链裁决）。 */
  thinkingLevel?: string;
  /** 覆盖下达时刻（epoch ms）——审计与「最近一次切换」判据。 */
  setAt: number;
}

/** 现行事件判别联合（词表 6 类；判别键 = type）。 */
export type ActiveSubagentEvent =
  | SubagentCreatedEvent
  | SubagentTurnStartedEvent
  | SubagentTurnEndedEvent
  | SubagentSettledEvent
  | SubagentReopenedEvent
  | SubagentModelOverrideEvent;

/**
 * 子代理事件判别联合（读侧形态）= 现行 6 类 + 第四代兼容读折算的退役 bound
 * 事件。退役载体只会来自旧 `.events` 行的解析层——写侧入参类型
 *（SubagentEventInput）不含它，写侧构造不出 bound 事件。
 */
export type SubagentEvent = ActiveSubagentEvent | SubagentRetiredBoundEvent;

/**
 * 写侧入参形态：现行事件去掉 seq（seq 由事件文件单写者分配——单调性的构造性
 * 保证，调用方无法传错）。DistributiveOmit 使联合逐成员 Omit（保持判别键窄化
 * 能力）；不含退役 bound 载体（写侧不再写 bound）。
 */
export type SubagentEventInput = DistributiveOmit<ActiveSubagentEvent, "seq">;

type DistributiveOmit<T, K extends keyof never> = T extends unknown ? Omit<T, K> : never;

// ── 行解析（宽容：坏行返回 null，跳过 + 计数归调用方）──────────

const SUBAGENT_EVENT_TYPE_SET: ReadonlySet<string> = new Set(SUBAGENT_EVENT_TYPES);
const RETIRED_SUBAGENT_EVENT_TYPE_SET: ReadonlySet<string> = new Set(RETIRED_SUBAGENT_EVENT_TYPES);

/**
 * 值级事件行判定：JSON 对象 + type 落词表内（含旧名——归一后返回）+ seq 正整数 +
 * ts 有限数值（信封全词表必填）。载荷字段不在此校验——解码归消费方（与 run 侧
 * isWorkflowRunEventLine 的最宽共同判定逻辑同哲学：词表外 type / 信封坏值 = 坏行，
 * 载荷形状损坏由 fold/消费方各自的检查承接）。
 *
 * [v13.1 波 7 + Batch B/D 改名兼容] 旧名 `record-round-*` / `record-execution-*` /
 * `record-*` 本体（三代，逐键见 LEGACY_SUBAGENT_EVENT_TYPE_ALIAS_MAP）在本层归一为新名
 * 词表——磁盘旧事件零改写，下游（fold / 比较面）只见新词；归一产物是新对象
 * （不突变入参）。载荷键旧名（`round`/`outcome`/`lastAbandonedRound`）同层归一为新键
 * （Batch B「旧名读侧兼容」）；`epoch` 旧键按裁决读侧忽略（不映射，见 C-5 裁决登记）。
 * [第四代兼容读 · bound 事件退役 2026-12-20] 旧 bound 行（`subagent-bound` 本体及
 * 三代旧名 `record-bound` 归一后的同一名）解析为 {@link SubagentRetiredBoundEvent}
 * （字段形态归一），fold 折算进锚槽位 + 世代槽位——旧文件零改写。
 */
export function parseSubagentEventLine(value: unknown): SubagentEvent | null {
  if (typeof value !== "object" || value === null) return null;
  const rec = value as { type?: unknown; seq?: unknown; ts?: unknown };
  if (typeof rec.type !== "string") return null;
  const legacyType = LEGACY_SUBAGENT_EVENT_TYPE_ALIASES(rec.type);
  const isKnownType = SUBAGENT_EVENT_TYPE_SET.has(rec.type) || RETIRED_SUBAGENT_EVENT_TYPE_SET.has(rec.type);
  if (legacyType === undefined && !isKnownType) return null;
  if (typeof rec.seq !== "number" || !Number.isSafeInteger(rec.seq) || rec.seq < 1) return null;
  if (typeof rec.ts !== "number" || !Number.isFinite(rec.ts)) return null;
  const resolvedType = legacyType ?? rec.type;
  const normalized = resolvedType === rec.type
    ? ({ ...(value as object) } as SubagentEvent)
    : ({ ...(value as object), type: resolvedType } as SubagentEvent);
  const keyNormalized = normalizeLegacyCreatedEvent(normalizeLegacyPayloadKeys(normalized));
  return RETIRED_SUBAGENT_EVENT_TYPE_SET.has(keyNormalized.type)
    ? normalizeRetiredBoundEvent(keyNormalized)
    : keyNormalized;
}

/** engineHandle 值域护栏（未知 JSON 不裸收；sessionRef 值全 string；旧键 eventsPath/
 *  poolKey 读侧忽略——归一产物只留 sessionRef）。 */
function isEngineHandleLike(v: unknown): v is { sessionRef: Record<string, string> } {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const rec = v as { sessionRef?: unknown };
  if (typeof rec.sessionRef !== "object" || rec.sessionRef === null || Array.isArray(rec.sessionRef)) return false;
  for (const entry of Object.values(rec.sessionRef as Record<string, unknown>)) {
    if (typeof entry !== "string") return false;
  }
  return true;
}

/**
 * [第四代兼容读] 退役 bound 事件归一：旧行字段折算为读侧载体（缺省/坏值归一，
 * 不因旧载荷形状差异炸读）：sessionFile 非 string → ""；engine 非空串 → 缺省 "pi"；
 * engineHandle 形状不合法 → { sessionRef: {} }；reopenGeneration 非数值 → 0
 *（旧键 `epoch` 仍按 C-5 裁决忽略）。
 */
function normalizeRetiredBoundEvent(event: SubagentEvent): SubagentRetiredBoundEvent {
  const raw = event as unknown as Record<string, unknown>;
  return {
    type: "subagent-bound",
    seq: event.seq,
    ts: event.ts,
    sessionFile: typeof raw.sessionFile === "string" ? raw.sessionFile : "",
    engine: typeof raw.engine === "string" && raw.engine.length > 0 ? raw.engine : "pi",
    engineHandle: isEngineHandleLike(raw.engineHandle) ? raw.engineHandle : { sessionRef: {} },
    reopenGeneration:
      typeof raw.reopenGeneration === "number" && Number.isFinite(raw.reopenGeneration)
        ? raw.reopenGeneration
        : 0,
  };
}

/**
 * [Batch B/C 兼容读] 旧事件流事件载荷键归一：`round` → `turn`（回合序号）、
 * `outcome` → `turnOutcome`（settled 终局形态）、`lastAbandonedRound` →
 * `lastAbandonedTurn`（弃置回合标记——值形状由下游 abandonedTurnMarkFromDiskMark
 * 读点兜底）。写侧只写新键；旧键（含旧标记形状 `epoch`/`round` 内键）随透传对象
 * 原样保留、由消费方忽略（多余 JSON 键无害）。
 */
function normalizeLegacyPayloadKeys(event: SubagentEvent): SubagentEvent {
  const raw = event as unknown as Record<string, unknown>;
  const legacyRound = raw.round;
  const legacyOutcome = raw.outcome;
  const legacyAbandoned = raw.lastAbandonedRound;
  if (legacyRound === undefined && legacyOutcome === undefined && legacyAbandoned === undefined) {
    return event;
  }
  const { round: _r, turnOutcome: _to, lastAbandonedRound: _a, turn: _t, lastAbandonedTurn: _at, ...rest } = raw;
  void _r;
  void _to;
  void _a;
  void _t;
  void _at;
  return {
    ...rest,
    ...(raw.turn !== undefined ? { turn: raw.turn } : legacyRound !== undefined ? { turn: legacyRound } : {}),
    ...(raw.turnOutcome !== undefined ? { turnOutcome: raw.turnOutcome } : legacyOutcome !== undefined ? { turnOutcome: legacyOutcome } : {}),
    ...(raw.lastAbandonedTurn !== undefined
      ? { lastAbandonedTurn: raw.lastAbandonedTurn }
      : legacyAbandoned !== undefined ? { lastAbandonedTurn: legacyAbandoned } : {}),
  } as unknown as SubagentEvent;
}

/**
 * [Batch A 兼容读] 旧事件流事件键名兼容：subagent-created 事件的 mainSessionId /
 * parentSubagentId 在旧落盘文件中写作 rootSessionId / parentRecordId。写侧只写新键，
 * 读侧在行解析层归一（磁盘旧事件零改写，fold / 消费方只见新键）。
 */
function normalizeLegacyCreatedEvent(event: SubagentEvent): SubagentEvent {
  if (event.type !== "subagent-created") return event;
  const raw = event as unknown as Record<string, unknown>;
  const legacyMain = raw.rootSessionId;
  const legacyParent = raw.parentRecordId;
  if (legacyMain === undefined && legacyParent === undefined) return event;
  const { rootSessionId: _root, parentRecordId: _parent, ...rest } = raw;
  void _root;
  void _parent;
  const mainSessionId = typeof raw.mainSessionId === "string"
    ? raw.mainSessionId
    : typeof legacyMain === "string" ? legacyMain : "";
  const parentSubagentId = typeof raw.parentSubagentId === "string"
    ? raw.parentSubagentId
    : typeof legacyParent === "string" ? legacyParent : undefined;
  return {
    ...rest,
    mainSessionId,
    ...(parentSubagentId !== undefined ? { parentSubagentId } : {}),
  } as unknown as SubagentEvent;
}

/**
 * 文件行解析器（event-tail / scan 共用）：空行静默跳过、头行静默跳过（合法
 * 存在，非坏行）、坏行（JSON 解析失败 / 词表外 / 信封坏值）返回 undefined 交
 * 调用方计数。readEventTail 侧配合 isSubagentEventHeaderLine 注入，头行不计入
 * skippedLines（真坏行语义）；不经 isHeader 的调用方（scan / report 校验）头行
 * 照旧在此返回 undefined 跳过。
 */
export function parseSubagentEventFileLine(line: string): SubagentEvent | undefined {
  const trimmed = line.trim();
  if (trimmed.length === 0) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  if (isSubagentEventHeader(parsed)) return undefined;
  return parseSubagentEventLine(parsed) ?? undefined;
}

// ── fold 纯函数族（全量 / 增量共用单源）────────────────────────

/**
 * fold 派生视图（事件流 → 子代理当前态）。
 *
 * 消费方：U2a 收编判据（有注册无终态）、U3 运行派生视图、U5 清理资格（fold 终态）。
 * settled 不是吸收位——reopened / round-started 清除 settled（可续实体回边），
 * 「当前是否终态」= settled !== undefined。
 */
export interface SubagentEventFoldState { // oe-exempt:20260929:framework:workflow/子代理协议契约类型——ports 类型契约先行、单实现常态（dev-0.10.5 已验收代码 merge 带入）
  /** 身份域（首条 subagent-created 写入；undefined = 文件缺创建事件——残文件/全坏行形态）。 */
  identity: SubagentCreatedEvent | undefined;
  /**
   * 引擎锚（created / turn-ended / settled 的锚字段归并；退役 bound 事件第四代
   * 兼容读折算同槽位；zcode 运行窗口锚定的数据源）。undefined = 尚无所知锚
   *（旧 bound 事件读入后同旧 fold 语义给出锚对象）。
   */
  anchor: SubagentEventAnchor | undefined;
  /** 当前回合计数（turn-started 携带 / reopened 归零；undefined = 无回合事件）。 */
  turn: number | undefined;
  /** 当前世代（created / bound 折算 / turn-started / reopened 携带；undefined = 恒 0 语义；旧事件 `epoch` 键读侧忽略 → 同义归 0）。 */
  reopenGeneration: SubagentReopenGeneration | undefined;
  /** 最近一次回合落定（stopReason + 回合统计快照）。 */
  turnReceipt: SubagentTurnEndedEvent | undefined;
  /** 当前终态（subagent-settled 写入、reopened/round-started 清除；undefined = 未终态）。 */
  settled: SubagentSettledEvent | undefined;
  /** 最近一次重开事件（subagent-reopened 写入；transcriptRef / epoch·round 归零的折叠载体）。 */
  reopened: SubagentReopenedEvent | undefined;
  /**
   * [unified-delivery-semantics D2] status 缓存投影：事件流 → SubagentStatus 的
   * **唯一派生点**（本字段由 applySubagentEvent 随事件应用同步更新，增量 fold 以
   * 既有 state 为初值时天然续接）。
   *
   * 语义：最后一条「状态承载事件」决定值——subagent-created / subagent-turn-started =
   * running；subagent-turn-ended / subagent-settled / subagent-reopened = idle；记录事件
   *（subagent-model-override 与第四代兼容读折算的退役 bound）不改状态；空流 = 出生 running
   *（createSubagentState 的 status:"running" 字面量同源）。
   *
   * 一致性契约（run-log-aligned）：内存 record.status 与本字段只在「事件已写入记录的
   * 写点」保证相等。tryEnterRunning / resumeClosed 是尚未落事件的占用声明——
   * 该窗口内内存 running 与派生 idle 的差异是合法 claim window，不是漂移；
   * 核对调用点（subagent-status-projection.checkSubagentStatusProjection）必须避开该窗口。
   * 磁盘重建（markReconstructedStatus 的「崩溃即空闲」）不读本字段：那是恢复
   * 规则（进程生死二态），不是事件流推导。
   */
  status: SubagentStatus;
  /**
   * 当前用户覆盖记录（subagent-model-override 写入；undefined = 从未被覆盖）。
   * [subagent-model-switch] 后写覆盖语义（新事件整替旧值）——构造性满足「至多一个
   * 用户覆盖值」（不变量 2）；跨重启经 resume 水合 / 扫描派生视图恢复（解析第 0 层）。
   */
  modelOverride: SubagentModelOverrideEvent | undefined;
  /** fold 水位：已接受事件的最高 seq（增量续读/截断重读的去重依据）。 */
  lastSeq: number;
  /** 已接受的最后一条事件（空文件/全坏行 = undefined）。 */
  lastEvent: SubagentEvent | undefined;
}

/** fold 初始态（全量 fold 起点；增量 fold 以既有 state 传入）。 */
export const INITIAL_RECORD_EVENT_FOLD_STATE: SubagentEventFoldState = {
  identity: undefined,
  anchor: undefined,
  turn: undefined,
  reopenGeneration: undefined,
  turnReceipt: undefined,
  settled: undefined,
  reopened: undefined,
  modelOverride: undefined,
  // 出生语义 = running（createSubagentState 同源）；空事件流（残文件/全坏行）保持该值。
  status: "running",
  lastSeq: 0,
  lastEvent: undefined,
};

/** 事件载荷中的锚字段抽取（created / turn-ended / settled 共用；全缺返回 undefined）。 */
function anchorOfEvent(event: {
  sessionFile?: unknown;
  engine?: unknown;
  engineHandle?: unknown;
}): SubagentEventAnchor | undefined {
  const anchor: SubagentEventAnchor = {
    ...(typeof event.sessionFile === "string" ? { sessionFile: event.sessionFile } : {}),
    ...(typeof event.engine === "string" ? { engine: event.engine } : {}),
    ...(isEngineHandleLike(event.engineHandle) ? { engineHandle: event.engineHandle } : {}),
  };
  return anchor.sessionFile === undefined && anchor.engine === undefined && anchor.engineHandle === undefined
    ? undefined
    : anchor;
}

/** 锚槽位归并（后写覆盖、缺席保旧）。 */
function mergeAnchor(
  prev: SubagentEventAnchor | undefined,
  next: SubagentEventAnchor | undefined,
): SubagentEventAnchor | undefined {
  if (next === undefined) return prev;
  if (prev === undefined) return next;
  return {
    ...prev,
    ...(next.sessionFile !== undefined ? { sessionFile: next.sessionFile } : {}),
    ...(next.engine !== undefined ? { engine: next.engine } : {}),
    ...(next.engineHandle !== undefined ? { engineHandle: next.engineHandle } : {}),
  };
}

/**
 * 单步应用（纯函数，不可变更新）。
 *
 * seq 检查不在此层——apply 假定调用方已去重（foldSubagentEvents 统一把关；
 * U1/U3 直接复用 fold 入口而非手写 apply 循环，检查单点）。
 */
export function applySubagentEvent(
  state: SubagentEventFoldState,
  event: SubagentEvent,
): SubagentEventFoldState {
  switch (event.type) {
    case "subagent-created": {
      const anchor = mergeAnchor(state.anchor, anchorOfEvent(event));
      return {
        ...state,
        identity: event,
        anchor,
        ...(event.reopenGeneration !== undefined ? { reopenGeneration: event.reopenGeneration } : {}),
        status: "running",
        lastSeq: event.seq,
        lastEvent: event,
      };
    }
    case "subagent-bound":
      // [第四代兼容读] 退役绑定事件折算：锚字段 + 世代折算到对应槽位（旧文件折叠
      // 结果与旧版 bound 事件等价）。写侧不再产出本事件。
      return {
        ...state,
        anchor: mergeAnchor(state.anchor, {
          sessionFile: event.sessionFile,
          engine: event.engine,
          engineHandle: event.engineHandle,
        }),
        reopenGeneration: event.reopenGeneration,
        lastSeq: event.seq,
        lastEvent: event,
      };
    case "subagent-turn-started":
      // 回合开始 = 离开终态（可续实体从终态回边续跑的时序锚）
      return {
        ...state,
        turn: event.turn,
        reopenGeneration: event.reopenGeneration,
        settled: undefined,
        status: "running",
        lastSeq: event.seq,
        lastEvent: event,
      };
    case "subagent-turn-ended":
      // 回合结束 = 回合计数推进（事件载荷自带累计回合数——[② 读侧换源] resume 水合的折叠源）；
      // 晚知锚字段（fork 运行中发现 / zcode 回合末回填）同点归并进锚槽位。
      return {
        ...state,
        turnReceipt: event,
        turn: event.turn,
        anchor: mergeAnchor(state.anchor, anchorOfEvent(event)),
        status: "idle",
        lastSeq: event.seq,
        lastEvent: event,
      };
    case "subagent-settled":
      // 终局收尾同点归并晚知锚（取消 / 中断不经 turn-ended 直接 settle 的路径）。
      return {
        ...state,
        settled: event,
        anchor: mergeAnchor(state.anchor, anchorOfEvent(event)),
        status: "idle",
        lastSeq: event.seq,
        lastEvent: event,
      };
    case "subagent-reopened":
      return {
        ...state,
        reopened: event,
        reopenGeneration: event.reopenGeneration,
        turn: event.turn,
        settled: undefined,
        status: "idle",
        lastSeq: event.seq,
        lastEvent: event,
      };
    case "subagent-model-override":
      // [subagent-model-switch] 后写覆盖（新事件整替旧值——覆盖替换幂等，不叠加）；
      // 不清除 settled / 不动回合（记录事件与生命周期正交——终态子代理的续聊重开
      // 前下达的切换意图同样要随链恢复）。
      return { ...state, modelOverride: event, lastSeq: event.seq, lastEvent: event };
  }
}

/**
 * fold 入口（全量 / 增量共用）：事件序列 → 当前态。
 *
 * 幂等语义（验收①「词表 fold 幂等（含 seq 重放）」的承载）：
 * - 全量重放同一序列产出逐字段相等 state（纯函数自然成立）；
 * - seq ≤ 既有水位的事件行按重放跳过（onSkipped 出声）——tail 截断/重建后的
 *   幂等全量重读（D6 原语）靠它构造性去重，重读不产生重复应用；
 * - seq 跳号（gap）宽容放行——单写者 append-only 下 gap 仅在外部编辑时出现，
 *   宽容跳过语义不炸派生视图（与 run 侧 reduce 的坏事件行为同一精神）。
 */
export function foldSubagentEvents(
  events: readonly SubagentEvent[],
  initial: SubagentEventFoldState = INITIAL_RECORD_EVENT_FOLD_STATE,
  onSkipped?: (event: SubagentEvent, why: "seq-regression") => void,
): SubagentEventFoldState {
  let state = initial;
  for (const event of events) {
    if (event.seq <= state.lastSeq) {
      onSkipped?.(event, "seq-regression");
      continue;
    }
    state = applySubagentEvent(state, event);
  }
  return state;
}

// ── 事件文件读写原语（append 单调分配 seq / scan 宽容解析）──────

/**
 * 子代理事件文件读写接口形态。
 *
 * 单写者约束（对齐 run 侧 RunEventLog 纪律）：append 的唯一合法调用方 =
 * SubagentStore 状态迁移点（U2a 接线）——子代理域事件经 store 写入，引擎与读侧
 * 不直接写。seq 分配权在 事件文件实装内（文件末水位 + 1），构造性单调。
 */
export interface SubagentEventStream { // oe-exempt:20260929:framework:workflow/子代理协议契约类型——ports 类型契约先行、单实现常态（dev-0.10.5 已验收代码 merge 带入）
  /**
   * 追加一条事件（JSONL 单行；文件不存在时先落头行）。id 显式传参——文件定位
   * 不依赖事件形态。返回落盘的完整事件（含分配的 seq），调用方据此同步构造
   * v2 终态条目 / 落盘派生视图（同一事件的单点载荷源）。
   */
  append(id: string, event: SubagentEventInput): Promise<SubagentEvent>;
  /**
   * 顺序扫描全部事件（写入序；头行与坏行跳过——坏行计数 warn 留证）。
   * 文件不存在 = 空事件流（子代理未写入 / 已过保留期清理）。
   */
  scan(id: string): Promise<readonly SubagentEvent[]>;
}

/**
 * 创建文件形态的子代理事件文件（唯一创建入口）。
 *
 * 实装体 = shared 泛型基座（JsonlEventStream，与 run log 单源）；本函数只提供
 * 子代理域策略：路径（含 id 白名单校验）、首行头行、行校验器（seq 必填）、warn 标签。
 *
 * @param getRecordsDir records 目录晚绑定取值（目录随 mainSessionId 树分区、宿主
 *        进程 initSession 后才定位——getter 惰性求值，append/scan 时点现取；测试传
 *        `() => <mkdtemp 临时目录>`）。
 */
export function createSubagentEventStream(getRecordsDir: () => string): SubagentEventStream {
  return new JsonlEventStream<SubagentEventInput, SubagentEvent>({
    pathFor: (id) => subagentEventsPath(getRecordsDir(), id),
    headerFor: (id) => toSubagentEventHeader(id),
    isHeader: isSubagentEventHeader,
    parseLine: (value) => parseSubagentEventLine(value) ?? undefined,
    withSeq: (event, seq) => ({ ...event, seq }) as SubagentEvent,
    scanWarn: (filePath, skipped) => `subagent-events scan：跳过 ${skipped} 个坏行（文件=${filePath}）`,
    warn: (message, detail) => eventLogger.warn(message, detail),
  });
}
