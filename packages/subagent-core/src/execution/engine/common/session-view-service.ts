// src/execution/engine/common/session-view-service.ts
//
// 非 pi 引擎 record 的 GUI 历史详情读取链单一实现（dual-track-convergence D1：
// journal 读取链收敛）。收敛三段：①三级降级链编排（引擎原生 reader → journal 重放
// → outcome-only）②SessionView → HistoryMessage[] 派生视图（原 runtime 手写版）③引擎
// 分发（reader registry 查表，取代引擎 id 硬编码分支——接入第三引擎 runtime 零改动）。
//
// 收益口径（设计 D1 / r2 审查钉正）：守护对称（生产路径从零测试手写副本切到
// conformance C5 守护的 updateFromEvent reducer）+ engine-generic 正确性
// （message_end 携带 error 的记录语义就位）；对现役 zcode 是内容 parity——同一
// journal 输入，新旧链派生视图输出等价（zcode 现役 journal 形态 = coarse 两事件
// [message_end(usage), turn_end] 与失败态 [error(, message_end, turn_end)]，两者
// 的新旧派生视图逐字段一致，见 __tests__ 的 parity 用例）。
//
// ②级重放的 reducer 唯一性：turns 累积走 execution-record.updateFromEvent（C5
// conformance 守护实现，journal 重放与 live 通路共用同一 reducer）——本模块不持有
// 第二套事件 reducer。与原 runtime 手写 reducer 的两个已知派生视图差异均为现役不可达
// 形态（zcode journal 不产出），属「记录语义就位」的新增行为而非 parity 破坏：
// - message_end 带 error 且其后无 turn_end 清除 → 记录进末条 assistant 的
//   status='error' + error 字段（原手写版不记——设计 §2.2 #1 漂移维度，收敛方向
//   以守护实现为准）；
// - 交错多 error 事件（独立 error 事件 × N 且与 turn_end 交错）→ 收敛为单条物化
//   消息（现役 zcode 每任务至多 emit 一个 error 事件，形态不可达）。
//
// pi 分支维持现状（A1 守护）：pi 历史走 runtime 自有 JSONL 直读链
// （session-service.getSubagentHistory），不经本模块；engineId='pi' 的防御分支
// 返回空数组，与被收敛前的 runtime 实现一致。
//
// [W11/H1] 零静态引擎依赖（设计 §3.8 DoD#3）：①级 native reader 全部经
// registerNativeSessionReader 注入——core 不再静态 import engines/zcode 的
// reader/constants/db-path（zcode sqlite 直读迁引擎进程，宿主经协议 read 消费；
// dbPath 白名单/池锚定判定随 reader 迁 @zhushanwen/zcode-subagent-cli，A plan
// 证据面由 zcode 包 e2e 接替，原 svs-zcode-dbpath 守护测试随迁删除）。

import { randomUUID } from "node:crypto";
import { isAbsolute, relative, resolve } from "node:path";

// 相对 import 用 .js 形态（本文件是双端复用模块，被 taiji runtime import——对齐
// 先例：runtime tsconfig 无 allowImportingTsExtensions，.ts 形态在 runtime tsc 下报
// TS5097；.js 后缀经 bundler/ESM 解析器 substitution 到 .ts）。
// aggregateUsage 单源 SDK（原 ./session-view-projection.js 逐字等价双活副本已删）。
// 包名 import 在 runtime 编译图可解析（先例：dialog-queue.ts 同式 import SDK barrel）。
import { aggregateUsage } from "@zhushanwen/subagent-engine-sdk";
import { getLogger } from "../../../core/logger.js";
import { createSubagentSession, updateFromEvent } from "../../persistence/execution-record.js";
import type { Turn } from "../../assembly/types.js";
import { resolveEnginesRoot } from "../paths.js";
import type { SessionView } from "../types.js";
import { replayJournal } from "./event-journal.js";
import type {
  EngineHandleView,
  EngineToolCallSource,
  HistoryMessage,
  HistoryToolCallView,
  SubagentRecordSnapshot,
} from "./session-view-types.js";
import { parseEngineHandle } from "./session-view-types.js";
import { GLOBAL_SLOT_KEYS } from "../../../shared/global-slots.ts";

const logger = getLogger("subagents");

/**
 * 缺省引擎 id（与 registry.ts 的 DEFAULT_ENGINE_ID 同值本地锚定——对齐
 * inproc reader（已删） 的 PI_ENGINE_ID 先例：import registry 会连带 port.ts →
 * stream-sink.ts 的 .ts 后缀值 import 链进 runtime tsc 编译图，破坏双端复用闭包
 * 约束；锚定漂移由本包 registry.test / 读取链测试双重守护）。
 */
const DEFAULT_ENGINE_ID = "pi";

/**
 * ③级 outcome-only 占位 assistant 文案（subagent-nonpi-visibility-followups 设计
 * §3.3 D6 三端锚点）。core 生产代码不 import shared（双端复用约束，见上方 import
 * 注释），故本地同值常量 + 锚定注释：权威值 = packages/shared 的
 * SUBAGENT_OUTCOME_PLACEHOLDER（'(no outcome recorded)'）；同值漂移由 runtime
 * test/subagent-extractor-engine.test.ts 契约钉子用例的行为断言守护（③级派生视图占位
 * content === shared 常量）——core 改文案即该用例翻红。
 */
const OUTCOME_PLACEHOLDER_TEXT = "(no outcome recorded)";

// ============================================================
// 引擎 id 提取（record 路由段）
// ============================================================

/** 引擎路由裁决的输入范围（record 快照与 SubagentSession 均结构满足）。 */
export interface EngineRouteSource {
  /** record.engine（'pi' | 'zcode' | ...；缺席 = pi 缺省）。 */
  engine?: unknown;
  /** record.engineHandle（会话锚载体：pi 与原生引擎都写，判据见 hasNativeEngineAnchor）。 */
  engineHandle?: unknown;
}

/** record 引擎身份缺失（有原生锚、无 engine 字段）的机器可判别错误码。 */
export const RECORD_ENGINE_IDENTITY_MISSING_CODE = "record_engine_identity_missing";

/**
 * 引擎路由段损坏错误：record 带原生引擎锚却没有可用的 engine 字段（写侧身份域丢失）。
 *
 * 抛出而非回落 pi：原生引擎 record 的历史/续聊面在引擎自有会话库，按 pi 链读取
 * 会把损坏 record 静默投给另一引擎的读取路径（跨引擎误读，A3/S3 形态）。结构化字段
 * （code / recordId / recovery）供宿主与 GUI 按 code 分流并给出可操作指引。
 */
export class RecordEngineIdentityError extends Error {
  readonly code = RECORD_ENGINE_IDENTITY_MISSING_CODE;
  /** 受损 record 的 id（错误定位）。 */
  readonly recordId: string;
  /** 恢复指引：指向具体下一步（非安慰性文案）。 */
  readonly recovery: string;

  constructor(recordId: string) {
    const recovery =
      "Do not read this record through the default engine ('pi'). Restore the engine id recorded " +
      "at spawn (the session-db anchor in engineHandle.sessionRef identifies the native session) " +
      "from the record's session entry / manifest projection, then rebuild the record projection.";
    super(
      `${RECORD_ENGINE_IDENTITY_MISSING_CODE}: record "${recordId}" carries a native engine anchor ` +
        `(engineHandle.sessionRef.dbPath) but no engine id — the record is corrupted, refusing to route ` +
        `it to the default engine 'pi'. Recovery: ${recovery}`,
    );
    this.name = "RecordEngineIdentityError";
    this.recordId = recordId;
    this.recovery = recovery;
  }
}

/**
 * 原生引擎（会话库型）锚判据：engineHandle.sessionRef 带非空 string `dbPath`。
 *
 * 为什么不是「sessionRef 非空」：pi 与原生引擎的 run 都会回填 engineHandle.sessionRef
 * ——pi 的 ref 是 {recordId, sessionId?, sessionFile?}（进程内会话锚），zcode 的 ref 是
 * {sessionId, dbPath}（隔离会话库锚，dbPath 是原生引擎独有的键）。判据取 dbPath 才与
 * transcriptAnchorOf 的 zcode 分支同源（assembly/cold-lookup.ts），否则每条 pi record
 * 都会被误判成「原生锚 + 缺 engine」的损坏形态。
 */
export function hasNativeEngineAnchor(engineHandle: unknown): boolean {
  if (typeof engineHandle !== "object" || engineHandle === null || Array.isArray(engineHandle)) {
    return false;
  }
  const sessionRef = Reflect.get(engineHandle, "sessionRef");
  if (typeof sessionRef !== "object" || sessionRef === null || Array.isArray(sessionRef)) {
    return false;
  }
  const dbPath = Reflect.get(sessionRef, "dbPath");
  return typeof dbPath === "string" && dbPath.length > 0;
}

/**
 * record → 引擎路由 id（唯一裁决点：历史读取链 / 回合派发 / 资格 gate 共用）。
 *
 * 语义：
 *   - engine 为非空 string → 原样透传（非 trim——空白 id 由 reader registry miss
 *     落③级/registry 未注册抛错，与旧行为等价）；
 *   - engine 缺席（非 string / 空串）且无原生引擎锚 → 缺省 pi（存量 pi record 零迁移）；
 *   - engine 缺席但带原生引擎锚 → 抛 {@link RecordEngineIdentityError}：锚在而身份域丢失
 *     = record 损坏，不允许静默换目标（禁投 pi 读链）。
 */
export function resolveEngineRouteId(source: EngineRouteSource, recordId?: string): string {
  const engine = source.engine;
  if (typeof engine === "string" && engine.length > 0) return engine;
  if (hasNativeEngineAnchor(source.engineHandle)) {
    throw new RecordEngineIdentityError(recordId !== undefined && recordId !== "" ? recordId : "(unknown)");
  }
  return DEFAULT_ENGINE_ID;
}

/**
 * record 快照的引擎路由段（{@link resolveEngineRouteId} 的 record 形态入口）。
 *
 * @throws RecordEngineIdentityError record 带原生引擎锚却无 engine 字段（身份域损坏）
 */
export function extractEngineId(record: SubagentRecordSnapshot): string {
  return resolveEngineRouteId(record, record.subagentId);
}

// ============================================================
// reader registry（③引擎分发：查表取代引擎 id 硬编码）
// ============================================================

/**
 * 引擎原生 reader（①级）：handle + dataDir → SessionView。
 * 返回 undefined = 本级不可达/失败（编排层降②级）；reader 内部自行留 debug 日志。
 * 双端复用约束（设计 §3.3.7）：实现必须无状态纯函数、不 import 引擎运行时件。
 *
 * [W11/H1] 本模块零静态引擎依赖：①级 reader 全部经注入点注册——生产调用方 =
 * runtime 协议客户端（W8 subagent-engine-history 把「协议 read」注册为引擎原生
 * reader，引擎 id 动态、zcode sqlite 直读在引擎进程内完成）；注册表初始为空，
 * 未注册引擎直接落②级 journal。
 */
export type NativeSessionReader = (
  handle: EngineHandleView,
  dataDir: string,
) => Promise<SessionView | undefined>;

/** 进程级注册表槽位（globalThis[Symbol.for] 防 jiti 双路径加载分裂，对齐 registry.ts 惯例）。 */
const NATIVE_READER_SLOT_KEY = Symbol.for(GLOBAL_SLOT_KEYS.nativeSessionReaders);

function getReaderSlot(): Map<string, NativeSessionReader> {
  let slot = Reflect.get(globalThis, NATIVE_READER_SLOT_KEY) as
    | Map<string, NativeSessionReader>
    | undefined;
  if (!slot) {
    slot = new Map();
    Reflect.set(globalThis, NATIVE_READER_SLOT_KEY, slot);
  }
  return slot;
}

/**
 * 登记引擎原生 reader（W11/H1 后的唯①级接入点）。重复注册同 id = 覆盖
 * （幂等，对齐 registerEngine 惯例）。生产调用方 = 宿主协议客户端接线
 * （runtime subagent-engine-history 的 ensureProtocolReaderFor）。
 */
export function registerNativeSessionReader(engineId: string, reader: NativeSessionReader): void {
  getReaderSlot().set(engineId, reader);
}

/** 查表（未注册引擎返回 undefined → 编排层落③级，行为范围与旧「无 native reader 分支」一致）。 */
function lookupNativeSessionReader(engineId: string): NativeSessionReader | undefined {
  return getReaderSlot().get(engineId);
}

/** 清空注册表（测试隔离专用，生产禁用——对齐 clearEngines 惯例）。 */
export function resetNativeSessionReaders(): void {
  getReaderSlot().clear();
}

// ============================================================
// ②级：宿主 event journal 重放（C5 守护 reducer）
// ============================================================

/**
 * ②级：eventsPath 白名单 + 重放。返回 undefined = 本级不可达 / 重放无内容（降③级）。
 */
function readJournalTier(
  record: SubagentRecordSnapshot,
  handle: EngineHandleView,
  dataDir: string,
): HistoryMessage[] | undefined {
  const eventsPath = handle.eventsPath;
  if (eventsPath === undefined) {
    logger.debug("[session-view-service] tier2 skipped: no eventsPath in handle");
    return undefined;
  }
  if (!isStrictlyUnder(resolveEnginesRoot(dataDir), eventsPath)) {
    logger.warn(
      `[session-view-service] eventsPath escapes engines root, reject tier2: ${eventsPath}`,
    );
    return undefined;
  }
  const messages = replayEventsToHistory(replayJournal(eventsPath), record);
  if (messages === undefined) {
    logger.debug(
      `[session-view-service] tier2 journal replay produced no content, degrade to outcome-only ` +
        `(path=${eventsPath})`,
    );
  }
  return messages;
}

/** ①②级共用的中间 turn 形状（映射到 HistoryMessage 前的聚合单元）。 */
interface HistoryTurnView {
  text: string;
  thinking: string;
  toolCalls: EngineToolCallSource[];
  usage?: { input: number; output: number };
}

/**
 * journal 事件流 → HistoryMessage[]（②级重放的派生视图半段）。
 *
 * turns 累积 = updateFromEvent（C5 守护 reducer，唯一实现）。本函数只做映射决策：
 * - 有内容 turn（text/thinking/toolCalls 任一非空）→ 逐 turn 映射（per-turn
 *   usageDelta → Message.usage，与旧手写 reducer 的 message_end 挂点一致）；
 * - 无内容但事件流含独立 error 事件（或 reducer 记录的 lastError 存活）→ 物化单条
 *   assistant（旧手写 reducer 的 applyErrorEvent「错误文本落空 turn」语义的映射；
 *   现役 zcode 失败 journal 即此形态）；
 * - 全空 → undefined（降③级——zcode 成功 journal 的 coarse 两事件重放无内容，
 *   与旧链 sawAssistantContent=false 同落点）。
 */
function replayEventsToHistory(
  events: ReturnType<typeof replayJournal>,
  record: SubagentRecordSnapshot,
): HistoryMessage[] | undefined {
  if (events.length === 0) return undefined;
  // createSubagentSession 参数取 journal-replay.ts eventsToSessionView 的同款中性占位——
  // record 身份字段不参与映射（映射输入是外部 record 快照），只需 turns 累积容器
  const replayRecord = createSubagentSession("journal-replay", {
    agent: "journal-replay",
    model: "",
    mode: "background",
    taskPrompt: "",
    slug: "",
    startedAt: 0,
  });
  for (const ev of events) updateFromEvent(replayRecord, ev);

  const contentTurns = replayRecord.turns.filter(hasTurnContent);
  if (contentTurns.length > 0) {
    const messages = turnsToMessages(
      contentTurns.map(turnToHistoryTurnView),
      record,
    );
    // message_end.error 的记录语义（engine-generic，现役 zcode 不可达）：存活至重放
    // 末尾的 lastError 落到末条 assistant 的 status/error 字段——守护实现的记录
    // 随派生视图就位（设计 D1「未来 parser 演进或新引擎接入产出该形态时正确生效」）。
    if (replayRecord.lastError !== undefined) {
      applyAccountedError(messages, replayRecord.lastError);
    }
    return messages;
  }

  const materializedError = firstStandaloneErrorMessage(events) ?? replayRecord.lastError;
  if (materializedError !== undefined) {
    // 物化单条 assistant：text = 首个 error 事件文本；usage = 全 turn 聚合
    // （[error, message_end(usage), turn_end] 形态下 usage 落在无内容 turn 上，
    // 聚合后随物化消息带出——与旧链「同 turn text+usage」逐字段一致）。
    const usage = aggregateUsage(replayRecord.turns);
    return turnsToMessages(
      [
        {
          text: materializedError,
          thinking: "",
          toolCalls: [],
          ...(usage !== undefined ? { usage: { input: usage.input, output: usage.output } } : {}),
        },
      ],
      record,
    );
  }
  return undefined;
}

function hasTurnContent(turn: { text: string; thinking: string; toolCalls: unknown[] }): boolean {
  return turn.text !== "" || turn.thinking !== "" || turn.toolCalls.length > 0;
}

/** Turn（reducer 内部态）→ 映射中间形状（usageDelta → usage，剥内部字段）。 */
function turnToHistoryTurnView(turn: Turn): HistoryTurnView {
  return {
    text: turn.text,
    thinking: turn.thinking,
    toolCalls: turn.toolCalls,
    ...(turn.usageDelta !== undefined
      ? { usage: { input: turn.usageDelta.input, output: turn.usageDelta.output } }
      : {}),
  };
}

/** 事件流中首个独立 error 事件的 message（物化分支的数据源；非 reducer，纯过滤）。 */
function firstStandaloneErrorMessage(events: ReturnType<typeof replayJournal>): string | undefined {
  for (const ev of events) {
    if (ev.type === "error" && typeof ev.message === "string" && ev.message.length > 0) {
      return ev.message;
    }
  }
  return undefined;
}

/** 存活 lastError → 末条 assistant 记录（status='error' + error 字段同源）。 */
function applyAccountedError(messages: HistoryMessage[], lastError: string): void {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg !== undefined && msg.role === "assistant") {
      msg.status = "error";
      msg.error = lastError;
      return;
    }
  }
}

// ============================================================
// 派生视图（HistoryTurnView[] / SessionView → HistoryMessage[]）
// ============================================================

/** ①级 SessionView → HistoryMessage[]（usage 聚合挂最后一个 turn 供 GUI 展示）。 */
function sessionViewToMessages(
  view: SessionView,
  record: SubagentRecordSnapshot,
): HistoryMessage[] {
  const turns: HistoryTurnView[] = view.turns.map((t) => ({
    text: t.text,
    thinking: t.thinking,
    toolCalls: t.toolCalls,
  }));
  if (view.usage !== undefined && turns.length > 0) {
    const last = turns[turns.length - 1];
    if (last !== undefined) {
      last.usage = { input: view.usage.input, output: view.usage.output };
    }
  }
  return turnsToMessages(turns, record);
}

/** HistoryTurnView[] → HistoryMessage[]（①②级共用派生视图；user task 前置一条）。 */
function turnsToMessages(
  turns: HistoryTurnView[],
  record: SubagentRecordSnapshot,
): HistoryMessage[] {
  const base = record.startedAt ?? Date.now();
  const messages: HistoryMessage[] = [];
  if (record.task.length > 0) {
    messages.push({
      id: randomUUID(),
      role: "user",
      content: record.task,
      status: "complete",
      timestamp: base,
    });
  }
  for (const [i, turn] of turns.entries()) {
    messages.push({
      id: randomUUID(),
      role: "assistant",
      content: turn.text,
      status: "complete",
      ...(turn.thinking.length > 0
        ? { thinking: [{ id: randomUUID(), content: turn.thinking, collapsed: true }] }
        : {}),
      ...(turn.toolCalls.length > 0
        ? { toolCalls: turn.toolCalls.map((tc) => toHistoryToolCall(tc, base + i + 1)) }
        : {}),
      ...(turn.usage !== undefined
        ? { usage: { inputTokens: turn.usage.input, outputTokens: turn.usage.output } }
        : {}),
      timestamp: base + i + 1,
    });
  }
  return messages;
}

/** 引擎 toolCall → GUI 工具调用视图（id/时间戳为展示占位）。 */
function toHistoryToolCall(tc: EngineToolCallSource, ts: number): HistoryToolCallView {
  const output = extractTextFromContent(tc.result?.content);
  const details = tc.result?.details;
  return {
    id: randomUUID(),
    toolName: tc.toolName,
    input: tc.args ?? {},
    ...(output !== undefined ? { output } : {}),
    ...(typeof details === "object" && details !== null && !Array.isArray(details)
      ? { details: details as Record<string, unknown> }
      : {}),
    status: tc.isError === true ? "error" : "completed",
    startTime: ts,
    endTime: ts,
  };
}

/** tool result content（unknown[]）→ 拼接文本（string 元素 + {type:'text',text} 块）。 */
function extractTextFromContent(content: unknown[] | undefined): string | undefined {
  if (content === undefined) return undefined;
  let text = "";
  for (const block of content) {
    if (typeof block === "string") {
      text += block;
    } else if (typeof block === "object" && block !== null) {
      const b = block as { type?: unknown; text?: unknown };
      if (b.type === "text" && typeof b.text === "string") text += b.text;
    }
  }
  return text.length > 0 ? text : undefined;
}

// ============================================================
// ③级：outcome-only（摘要卡数据源）
// ============================================================

/**
 * ③级：outcome-only 派生视图（record 现有字段就够）。①②级都不可达时兜底，
 * 永不返回空数组（详情页至少有 task/结果）。
 */
function outcomeOnlyMessages(record: SubagentRecordSnapshot): HistoryMessage[] {
  const base = record.startedAt ?? Date.now();
  const messages: HistoryMessage[] = [];
  if (record.task.length > 0) {
    messages.push({
      id: randomUUID(),
      role: "user",
      content: record.task,
      status: "complete",
      timestamp: base,
    });
  }
  const isErrorOutcome = record.result === undefined && record.error !== undefined;
  messages.push({
    id: randomUUID(),
    role: "assistant",
    // result 优先（正常回合结束文本）；error 次之（失败终态）；双缺占位（运行中被杀等）
    content: record.result ?? record.error ?? OUTCOME_PLACEHOLDER_TEXT,
    status: isErrorOutcome ? "error" : "complete",
    timestamp: record.endedAt ?? base,
    ...(isErrorOutcome && record.error !== undefined ? { error: record.error } : {}),
  });
  return messages;
}

// ============================================================
// 主入口（三级降级编排）
// ============================================================

/**
 * 非 pi record 的历史详情读取（三级降级主入口，D1 收敛后的唯一生产实现）。
 *
 * 降级顺序 ①→②→③ 逐级尝试，每级失败留 debug/warn 日志不抛崩溃（GUI 详情页
 * 永不白屏报错，设计 A8）。engineId='pi' 返回 []（pi 的①级 = 调用方现有 JSONL
 * 直读链，A1 守护）。未注册 reader 的引擎（W11 后 = 宿主未接线协议 reader 的
 * 进程）跳过①级直落②级 journal——record 字段就够，详情页至少有摘要卡。
 *
 * 唯一抛出面 = extractEngineId 的引擎身份检查：record 带原生引擎锚却无 engine
 * 字段（身份域损坏）时显式抛 RecordEngineIdentityError，不降级也不投 pi 读链——
 * 静默换读取目标会跨引擎误读历史。
 *
 * @param record  record 快照（engine/engineHandle 为不可信源，内部检查消费）
 * @param dataDir taiji 数据根（journal/dbPath 白名单经 paths.ts 布局 SSOT 推导）
 * @throws RecordEngineIdentityError record 引擎身份域损坏（有原生锚、无 engine 字段）
 */
export async function readSubagentHistoryMessages(
  record: SubagentRecordSnapshot,
  dataDir: string,
): Promise<HistoryMessage[]> {
  const engineId = extractEngineId(record);
  if (engineId === DEFAULT_ENGINE_ID) return [];
  const handle = parseEngineHandle(record.engineHandle);
  if (handle === undefined) {
    logger.debug(
      `[session-view-service] engine '${engineId}' record has no engineHandle, ` +
        `degrade to outcome-only (subagentId=${record.subagentId})`,
    );
    return outcomeOnlyMessages(record);
  }
  // [W11/H1] ①级 reader 全经注入：未注册（W11 后注册表初始为空——宿主未接线协议
  // reader 的进程）不可跳过②级——journal 是宿主自有数据，与引擎 reader 无关，
  // 未注册 reader 的引擎仍走②→③（与「reader 失败降②级」同构）。
  const reader = lookupNativeSessionReader(engineId);
  if (reader !== undefined) {
    const native = await reader(handle, dataDir);
    if (native !== undefined) {
      // ①级判空降级（设计 D3）：读成功但 turns 无实质内容（text/thinking/toolCalls
      // 全空，与②级 replayEventsToHistory 的 contentTurns 判定同语义）= 本级不可用，
      // 降②级——「仅 task」空壳派生视图（窗口 B）不再从①级放行。
      if (native.turns.some(hasTurnContent)) return sessionViewToMessages(native, record);
      logger.debug(
        `[session-view-service] tier1 native view has no substantive content ` +
          `(turns=${native.turns.length}), degrade to journal tier ` +
          `(subagentId=${record.subagentId})`,
      );
    }
  } else {
    logger.debug(
      `[session-view-service] engine '${engineId}' has no native reader tier, ` +
        `fall through to journal tier (subagentId=${record.subagentId})`,
    );
  }
  const journaled = readJournalTier(record, handle, dataDir);
  if (journaled !== undefined) return journaled;
  return outcomeOnlyMessages(record);
}

/** 路径白名单判定（语义复刻 runtime path-utils.isStrictlyUnder：严格子路径，不含自身）。 */
function isStrictlyUnder(parent: string, child: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}
