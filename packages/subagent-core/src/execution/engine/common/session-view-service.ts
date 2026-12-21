// src/execution/engine/common/session-view-service.ts
//
// 非 pi 引擎 record 的 GUI 历史详情读取链单一实现（dual-track-convergence D1：
// 读取链收敛）。收敛三段：①两级降级链编排（引擎原生 reader → outcome-only）
// ②SessionView → HistoryMessage[] 派生视图（原 runtime 手写版）③引擎分发（reader
// registry 查表，取代引擎 id 硬编码分支——接入第三引擎 runtime 零改动）。
//
// [引擎运行日志退役] 原②级运行日志重放分支已删（唯一权威源原则：引擎会话内容是
// 权威，宿主侧 event 运行日志属冗余双写）；适配器层降级链终端收敛为 outcome-only。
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

// 相对 import 用 .js 形态（本文件是双端复用模块，被 taiji runtime import——对齐
// 先例：runtime tsconfig 无 allowImportingTsExtensions，.ts 形态在 runtime tsc 下报
// TS5097；.js 后缀经 bundler/ESM 解析器 substitution 到 .ts）。
import { getLogger } from "../../../core/logger.js";
import type { SessionView } from "../types.js";
import type {
  EngineHandleView,
  EngineToolCallSource,
  HistoryMessage,
  HistoryToolCallView,
  SubagentSnapshot,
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

/** 引擎路由裁决的输入范围（record 快照与 SubagentState 均结构满足）。 */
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
 * （code / subagentId / recovery）供宿主与 GUI 按 code 分流并给出可操作指引。
 */
export class RecordEngineIdentityError extends Error {
  readonly code = RECORD_ENGINE_IDENTITY_MISSING_CODE;
  /** 受损 record 的 id（错误定位）。 */
  readonly subagentId: string;
  /** 恢复指引：指向具体下一步（非安慰性文案）。 */
  readonly recovery: string;

  constructor(subagentId: string) {
    const recovery =
      "Do not read this record through the default engine ('pi'). Restore the engine id recorded " +
      "at spawn (the session-db anchor in engineHandle.sessionRef identifies the native session) " +
      "from the record's session entry / manifest projection, then rebuild the record projection.";
    super(
      `${RECORD_ENGINE_IDENTITY_MISSING_CODE}: record "${subagentId}" carries a native engine anchor ` +
        `(engineHandle.sessionRef.dbPath) but no engine id — the record is corrupted, refusing to route ` +
        `it to the default engine 'pi'. Recovery: ${recovery}`,
    );
    this.name = "RecordEngineIdentityError";
    this.subagentId = subagentId;
    this.recovery = recovery;
  }
}

/**
 * 原生引擎（会话库型）锚判据：engineHandle.sessionRef 带非空 string `dbPath`。
 *
 * 为什么不是「sessionRef 非空」：pi 与原生引擎的 run 都会回填 engineHandle.sessionRef
 * ——pi 的 ref 是 {subagentId, sessionId?, sessionFile?}（进程内会话锚），zcode 的 ref 是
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
export function resolveEngineRouteId(source: EngineRouteSource, subagentId?: string): string {
  const engine = source.engine;
  if (typeof engine === "string" && engine.length > 0) return engine;
  if (hasNativeEngineAnchor(source.engineHandle)) {
    throw new RecordEngineIdentityError(subagentId !== undefined && subagentId !== "" ? subagentId : "(unknown)");
  }
  return DEFAULT_ENGINE_ID;
}

/**
 * record 快照的引擎路由段（{@link resolveEngineRouteId} 的 record 形态入口）。
 *
 * @throws RecordEngineIdentityError record 带原生引擎锚却无 engine 字段（身份域损坏）
 */
export function extractEngineId(record: SubagentSnapshot): string {
  return resolveEngineRouteId(record, record.subagentId);
}

// ============================================================
// reader registry（③引擎分发：查表取代引擎 id 硬编码）
// ============================================================

/**
 * 引擎原生 reader（①级）：handle + dataDir → SessionView。
 * 返回 undefined = 本级不可达/失败（编排层落 outcome-only）；reader 内部自行留 debug 日志。
 * 双端复用约束（设计 §3.3.7）：实现必须无状态纯函数、不 import 引擎运行时件。
 *
 * [W11/H1] 本模块零静态引擎依赖：①级 reader 全部经注入点注册——生产调用方 =
 * runtime 协议客户端（W8 subagent-engine-history 把「协议 read」注册为引擎原生
 * reader，引擎 id 动态、zcode sqlite 直读在引擎进程内完成）；注册表初始为空，
 * 未注册引擎直接落 outcome-only。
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
// 派生视图（HistoryTurnView[] / SessionView → HistoryMessage[]）
// ============================================================

/** ①级派生视图的中间 turn 形状（映射到 HistoryMessage 前的聚合单元）。 */
interface HistoryTurnView {
  text: string;
  thinking: string;
  toolCalls: EngineToolCallSource[];
  usage?: { input: number; output: number };
}

function hasTurnContent(turn: { text: string; thinking: string; toolCalls: unknown[] }): boolean {
  return turn.text !== "" || turn.thinking !== "" || turn.toolCalls.length > 0;
}

// ============================================================
// 派生视图（SessionView → HistoryMessage[]）
// ============================================================

/** ①级 SessionView → HistoryMessage[]（usage 聚合挂最后一个 turn 供 GUI 展示）。 */
function sessionViewToMessages(
  view: SessionView,
  record: SubagentSnapshot,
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

/** HistoryTurnView[] → HistoryMessage[]（①级派生视图；user task 前置一条）。 */
function turnsToMessages(
  turns: HistoryTurnView[],
  record: SubagentSnapshot,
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
// 降级终端：outcome-only（摘要卡数据源）
// ============================================================

/**
 * outcome-only 派生视图（record 现有字段就够）。①级不可达时兜底，
 * 永不返回空数组（详情页至少有 task/结果）。
 */
function outcomeOnlyMessages(record: SubagentSnapshot): HistoryMessage[] {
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
// 主入口（两级降级编排：①级原生 reader → outcome-only）
// ============================================================

/**
 * 非 pi record 的历史详情读取（两级降级主入口，D1 收敛后的唯一生产实现）。
 *
 * 降级顺序 ①→outcome-only 逐级尝试，每级失败留 debug/warn 日志不抛崩溃（GUI 详情页
 * 永不白屏报错，设计 A8）。engineId='pi' 返回 []（pi 的①级 = 调用方现有 JSONL
 * 直读链，A1 守护）。未注册 reader 的引擎（宿主未接线协议 reader 的进程）跳过
 * ①级直接落 outcome-only——record 字段就够，详情页至少有摘要卡。
 *
 * 唯一抛出面 = extractEngineId 的引擎身份检查：record 带原生引擎锚却无 engine
 * 字段（身份域损坏）时显式抛 RecordEngineIdentityError，不降级也不投 pi 读链——
 * 静默换读取目标会跨引擎误读历史。
 *
 * @param record  record 快照（engine/engineHandle 为不可信源，内部检查消费）
 * @param dataDir taiji 数据根（引擎 dbPath 白名单经 paths.ts 布局 SSOT 推导）
 * @throws RecordEngineIdentityError record 引擎身份域损坏（有原生锚、无 engine 字段）
 */
export async function readSubagentHistoryMessages(
  record: SubagentSnapshot,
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
  // [W11/H1] ①级 reader 全经注入：未注册（注册表初始为空——宿主未接线协议
  // reader 的进程）直接落 outcome-only。
  const reader = lookupNativeSessionReader(engineId);
  if (reader !== undefined) {
    const native = await reader(handle, dataDir);
    if (native !== undefined) {
      // ①级判空降级（设计 D3）：读成功但 turns 无实质内容（text/thinking/toolCalls
      // 全空）= 本级不可用——「仅 task」空壳派生视图（窗口 B）不从①级放行。
      if (native.turns.some(hasTurnContent)) return sessionViewToMessages(native, record);
      logger.debug(
        `[session-view-service] tier1 native view has no substantive content ` +
          `(turns=${native.turns.length}), degrade to outcome-only ` +
          `(subagentId=${record.subagentId})`,
      );
    }
  } else {
    logger.debug(
      `[session-view-service] engine '${engineId}' has no native reader tier, ` +
        `fall through to outcome-only (subagentId=${record.subagentId})`,
    );
  }
  return outcomeOnlyMessages(record);
}
