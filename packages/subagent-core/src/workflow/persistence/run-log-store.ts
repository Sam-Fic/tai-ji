/**
 * workflow run log 存储层（append-only JSONL 的读/修复/追加边界）。
 *
 * 设计 SSOT：docs/architecture/workflow-domain-redesign.md §3.1（存储）、§2.4 I2/I9。
 * 职责边界：本模块只管持久化的字节级契约（常规文件前置 / 信封与 seq 形态 / EOF 残余尾 /
 * 原子单行追加 / seq 游标）。事件语义校验（状态机、I5/I6/I7）归 domain/apply；本模块
 * 不调用 applyEvent / replayRun，也不接任何推送或通知。
 *
 * 持久化契约：
 * - 一行一事件，每行以 `\n` 结尾；信封只有 `{ seq, ts, type, ...载荷 }`，无格式版本 `v`。
 * - **残余尾规则**：未以 `\n` 终止的尾段一律视为 EOF 残余尾（SIGKILL 半行，或写完整
 *   JSON 但缺 `\n` 的撕裂形态——写侧单行恒带 `\n`，未终止即不完整）。只读路径
 *   （readRunLogEvents）忽略该残余尾且零写盘；持锁写路径（repairRunLogTail）把它截掉并
 *   报告丢弃字节数。完整前缀零损失。
 * - **零完整事件行（0 字节文件 / 整文件即残余尾，首帧 run.created 未落地）**：该 run 在
 *   磁盘上没有任何完整事件记录，按「run log 不存在」裁决——只读路径报 `missing`（不报
 *   `first_frame_missing`：首帧从未存在过，不是首帧形态非法）；持锁写路径删除该残缺文件
 *   （保留它只会让该 runId 永久卡死：createRun 拒覆盖已存在文件、冷事务恒报 corrupt）。
 * - **空行规则**：空串/纯空白行在解析时跳过（不产事件、不占 seq）。
 * - 中段损坏（已终止行 JSON 解析失败 / 信封形态非法）、seq 非严格 +1、首帧非
 *   `seq===1 && type==="run.created"` 一律硬拒（零写入，不修复）。错误分诊次序 =
 *   行解析（JSON → 信封形态）→ seq 严格 +1 → 首帧类型。
 * - 读取前置常规文件校验（open O_NONBLOCK + 同 fd fstat，见 shared/regular-file.ts）：
 *   FIFO/socket/目录/设备不可作为事件流（直接 readFileSync 会永久阻塞，ADR-0190 无看门狗）。
 * - 权限：文件 0o600 / 目录 0o700（内容可含用户凭据）。父目录由写路径 create-if-absent。
 * - 错误一律 RunLogStoreError（kind 闭集），文案含路径 / seq / 期望值 / 恢复动作。
 */

import {
  appendFileSync,
  closeSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
} from "node:fs";
import { dirname } from "node:path";

import { NotRegularFileError, openRegularFileSync } from "../../shared/regular-file.ts";
import { WORKFLOW_EVENT_TYPES, type WorkflowRunEvent } from "../domain/events.ts";
import {
  INTERRUPT_REASONS,
  STEP_KINDS,
  STEP_SETTLED_OUTCOMES,
  TERMINAL_RUN_STATUSES,
} from "../domain/types.ts";

/** 存储文件权限（不跟 umask 放宽）。 */
const STORAGE_FILE_MODE = 0o600;
/** 存储目录权限。 */
const STORAGE_DIR_MODE = 0o700;
/** 换行字节（EOF 残余尾判定的字节锚）。 */
const NEWLINE_BYTE = 0x0a;

/** 存储层错误分诊闭集。 */
export type RunLogStoreErrorKind =
  | "not_regular_file"
  | "missing"
  | "mid_corruption"
  | "seq_gap"
  | "first_frame_missing"
  | "invalid_envelope"
  | "not_serializable"
  | "io_unusable";

/** 存储层领域错误（kind 供调用方映射 WorkflowOpError / 读面错误臂；message 可操作）。 */
export class RunLogStoreError extends Error {
  readonly kind: RunLogStoreErrorKind;

  constructor(kind: RunLogStoreErrorKind, message: string) {
    super(message);
    this.name = "RunLogStoreError";
    this.kind = kind;
  }
}

// ── 错误文案 / fs 错误收窄 ────────────────────────────────────────────────────

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function errCodeOf(err: unknown): string | undefined {
  return err instanceof Error && "code" in err && typeof err.code === "string" ? err.code : undefined;
}

/** 读常规文件字节：非常规文件 / 缺失 / IO 故障映射为领域错误（零写入）。 */
function readRegularFileBytes(filePath: string, label: string): Buffer {
  let fd: number;
  try {
    fd = openRegularFileSync(filePath).fd;
  } catch (err) {
    if (err instanceof NotRegularFileError) {
      throw new RunLogStoreError(
        "not_regular_file",
        `${label} path is not a regular file (${err.fileType}): ${filePath}; nothing was read or modified ` +
          `(a FIFO/socket/device read would block forever); Recovery: move the special file away and restore the real file from a backup`,
      );
    }
    if (errCodeOf(err) === "ENOENT") {
      throw new RunLogStoreError(
        "missing",
        `${label} file missing: ${filePath}; nothing was read or written; Recovery: restore the file from a backup ` +
          `(a missing run log cannot be rebuilt, so a new run is the only other path)`,
      );
    }
    throw new RunLogStoreError(
      "io_unusable",
      `${label} cannot be opened (${describeError(err)}): ${filePath}; nothing was read or modified; ` +
        `Recovery: fix the permission bits on ${filePath} (or its mount) and retry`,
    );
  }
  try {
    return readFileSync(fd);
  } catch (err) {
    throw new RunLogStoreError(
      "io_unusable",
      `${label} cannot be read (${describeError(err)}): ${filePath}; nothing was read or modified; ` +
        `Recovery: fix the permission bits on ${filePath} (or its mount) and retry`,
    );
  } finally {
    closeSync(fd);
  }
}

// ── 信封 / 载荷形态校验（判别联合保形；语义归 domain/apply）────────────────────

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function hasOwn(record: UnknownRecord, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}
function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}
function isIntegerAtLeast(value: unknown, min: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min;
}
function isOptionalString(record: UnknownRecord, key: string): boolean {
  return record[key] === undefined || typeof record[key] === "string";
}
function isModelSelection(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (typeof value.provider !== "string" || typeof value.modelId !== "string") return false;
  return value.thinkingLevel === undefined || typeof value.thinkingLevel === "string";
}
function isExecutionOwner(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (!isFiniteNumber(value.pid)) return false;
  return value.pidStartTimeSec === undefined || isFiniteNumber(value.pidStartTimeSec);
}
function isRunSpec(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (typeof value.scriptSource !== "string" || typeof value.workspace !== "string") return false;
  if (!hasOwn(value, "args")) return false;
  return value.initialModel === undefined || isModelSelection(value.initialModel);
}
function isTokenCounters(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (!isFiniteNumber(value.input) || !isFiniteNumber(value.output)) return false;
  const cacheReadOk = value.cacheRead === undefined || isFiniteNumber(value.cacheRead);
  const cacheWriteOk = value.cacheWrite === undefined || isFiniteNumber(value.cacheWrite);
  return cacheReadOk && cacheWriteOk;
}
function isSpillRef(value: unknown): boolean {
  return isRecord(value) && typeof value.ref === "string" && typeof value.sha256 === "string";
}
function isStepOutcomeEnvelope(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (value.ok === true) return hasOwn(value, "value") && typeof value.rawText === "string";
  if (value.ok === false) {
    const error = value.error;
    return isRecord(error) && typeof error.code === "string" && typeof error.message === "string";
  }
  return false;
}

const EVENT_TYPE_SET: ReadonlySet<string> = new Set(WORKFLOW_EVENT_TYPES);
const STEP_KIND_SET: ReadonlySet<string> = new Set(STEP_KINDS);
const STEP_OUTCOME_SET: ReadonlySet<string> = new Set(STEP_SETTLED_OUTCOMES);
const TERMINAL_OUTCOME_SET: ReadonlySet<string> = new Set(TERMINAL_RUN_STATUSES);
const INTERRUPT_REASON_SET: ReadonlySet<string> = new Set(INTERRUPT_REASONS);

/** 载荷形状问题描述；undefined = 合法。只做信封层面的字段校验。 */
function payloadProblem(type: string, record: UnknownRecord): string | undefined {
  const check = PAYLOAD_CHECKS[type]
  if (check === undefined) return `unknown event type ${JSON.stringify(type)}`
  return check(record)
}

type PayloadCheck = (record: UnknownRecord) => string | undefined

const PAYLOAD_CHECKS: Readonly<Record<string, PayloadCheck>> = {
  "run.created": (record) => {
    if (typeof record.runId !== "string") return "run.created.runId must be a string"
    if (typeof record.mainSessionId !== "string") return "run.created.mainSessionId must be a string"
    if (!isExecutionOwner(record.owner)) return "run.created.owner must be { pid, pidStartTimeSec? }"
    if (!isRunSpec(record.spec)) return "run.created.spec must be { scriptSource, args, workspace, initialModel? }"
    return undefined
  },
  "step.started": (record) => {
    if (!isIntegerAtLeast(record.stepIndex, 0)) return "step.started.stepIndex must be a non-negative integer"
    if (typeof record.kind !== "string" || !STEP_KIND_SET.has(record.kind)) return "step.started.kind must be agent|effect"
    if (!isIntegerAtLeast(record.attempt, 1)) return "step.started.attempt must be a positive integer"
    if (typeof record.name !== "string") return "step.started.name must be a string"
    if (!isOptionalString(record, "phase")) return "step.started.phase must be a string when present"
    if (typeof record.inputHash !== "string") return "step.started.inputHash must be a string"
    if (!isModelSelection(record.model)) return "step.started.model must be { provider, modelId, thinkingLevel? }"
    if (
      record.causedBy !== undefined &&
      (!Array.isArray(record.causedBy) || !record.causedBy.every((id) => isIntegerAtLeast(id, 0)))
    ) {
      return "step.started.causedBy must be an array of non-negative integers when present"
    }
    if (
      record.dispatchChain !== undefined &&
      (!Array.isArray(record.dispatchChain) ||
        !record.dispatchChain.every(
          (frame) =>
            typeof frame === "object" &&
            frame !== null &&
            isIntegerAtLeast((frame as { line?: unknown }).line, 1) &&
            isIntegerAtLeast((frame as { column?: unknown }).column, 1),
        ))
    ) {
      return "step.started.dispatchChain must be an array of { line, column } positive integers when present"
    }
    return undefined
  },
  "step.bound": (record) => {
    if (!isIntegerAtLeast(record.stepIndex, 0)) return "step.bound.stepIndex must be a non-negative integer"
    if (!isIntegerAtLeast(record.attempt, 1)) return "step.bound.attempt must be a positive integer"
    if (typeof record.subagentId !== "string") return "step.bound.subagentId must be a string"
    return undefined
  },
  "step.settled": (record) => {
    if (!isIntegerAtLeast(record.stepIndex, 0)) return "step.settled.stepIndex must be a non-negative integer"
    if (!isIntegerAtLeast(record.attempt, 1)) return "step.settled.attempt must be a positive integer"
    if (typeof record.outcome !== "string" || !STEP_OUTCOME_SET.has(record.outcome)) {
      return "step.settled.outcome must be done|failed"
    }
    if (record.result !== undefined && !isStepOutcomeEnvelope(record.result)) {
      return "step.settled.result must be a StepOutcomeEnvelope"
    }
    if (record.spill !== undefined && !isSpillRef(record.spill)) return "step.settled.spill must be { ref, sha256 }"
    if (!isOptionalString(record, "subagentId")) return "step.settled.subagentId must be a string when present"
    if (record.usage !== undefined && !isTokenCounters(record.usage)) return "step.settled.usage must be TokenCounters"
    return undefined
  },
  "model.overridden": (record) => {
    if (!isModelSelection(record.model)) return "model.overridden.model must be { provider, modelId, thinkingLevel? }"
    return undefined
  },
  "run.interrupted": (record) => {
    if (typeof record.reason !== "string" || !INTERRUPT_REASON_SET.has(record.reason)) {
      return "run.interrupted.reason must be a known InterruptReason token"
    }
    return undefined
  },
  "run.resumed": (record) => {
    if (!isExecutionOwner(record.owner)) return "run.resumed.owner must be { pid, pidStartTimeSec? }"
    return undefined
  },
  "run.settled": (record) => {
    if (typeof record.outcome !== "string" || !TERMINAL_OUTCOME_SET.has(record.outcome)) {
      return "run.settled.outcome must be completed|failed|cancelled"
    }
    if (record.resultSpill !== undefined && !isSpillRef(record.resultSpill)) {
      return "run.settled.resultSpill must be { ref, sha256 }"
    }
    if (!isOptionalString(record, "error")) return "run.settled.error must be a string when present"
    return undefined
  },
}

/** 信封公共头 + 判别联合载荷校验；undefined = 合法。 */
function envelopeProblem(record: UnknownRecord): string | undefined {
  if (hasOwn(record, "v")) return "envelope must not carry a format version field v";
  if (!isIntegerAtLeast(record.seq, 1)) return "envelope.seq must be a positive integer";
  if (!isFiniteNumber(record.ts)) return "envelope.ts must be a finite number";
  const type = record.type;
  if (typeof type !== "string" || !EVENT_TYPE_SET.has(type)) {
    return `envelope.type must be one of ${WORKFLOW_EVENT_TYPES.join("|")}`;
  }
  return payloadProblem(type, record);
}

// ── 行解析与流校验 ───────────────────────────────────────────────────────────

function seqGapError(filePath: string, lineNumber: number, expected: number, actual: number): RunLogStoreError {
  return new RunLogStoreError(
    "seq_gap",
    `run log seq gap at line ${lineNumber}: expected seq ${expected}, got ${actual}: ${filePath}; the file was left untouched ` +
      `(appending further would make the stream permanently unreadable); Recovery: restore a run log backup without a gap ` +
      `(a gap means two writers interleaved or a line was removed)`,
  );
}

function firstFrameError(filePath: string, detail: string): RunLogStoreError {
  return new RunLogStoreError(
    "first_frame_missing",
    `run log first frame must be seq=1 type=run.created (${detail}): ${filePath}; the file was left untouched; ` +
      `Recovery: restore a run log backup that starts with run.created (a stream without its first frame cannot be folded into a run)`,
  );
}

function parseEventLine(line: string, lineNumber: number, filePath: string): WorkflowRunEvent {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch (err) {
    throw new RunLogStoreError(
      "mid_corruption",
      `run log line ${lineNumber} is not valid JSON (${describeError(err)}): ${filePath}; the file was left untouched ` +
        `(no repair, no truncation, no append); Recovery: restore the run log from a backup (mid-stream corruption cannot be rebuilt)`,
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new RunLogStoreError(
      "invalid_envelope",
      `run log line ${lineNumber} is not a JSON object event envelope: ${filePath}; the file was left untouched; ` +
        `Recovery: restore the run log from a backup`,
    );
  }
  const problem = envelopeProblem(parsed as UnknownRecord);
  if (problem !== undefined) {
    throw new RunLogStoreError(
      "invalid_envelope",
      `run log line ${lineNumber} is not a valid workflow event envelope (${problem}): ${filePath}; the file was left untouched; ` +
        `Recovery: restore the run log from a backup (a foreign line means another producer rewrote the file)`,
    );
  }
  return parsed as WorkflowRunEvent;
}

/**
 * 解析全部已终止行（每行以 `\n` 收尾的字节前缀）：JSON → 信封形态 → seq 严格 +1 →
 * 首帧 run.created。中段任何坏行硬拒；空行跳过；零有效事件 → first_frame_missing。
 */
function parseTerminatedLines(prefixText: string, filePath: string): WorkflowRunEvent[] {
  const events: WorkflowRunEvent[] = [];
  const lines = prefixText.split("\n");
  let prevSeq = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = (lines[i] ?? "").trim();
    if (line === "") continue;
    const lineNumber = i + 1;
    const event = parseEventLine(line, lineNumber, filePath);
    if (event.seq !== prevSeq + 1) {
      throw seqGapError(filePath, lineNumber, prevSeq + 1, event.seq);
    }
    if (prevSeq === 0 && event.type !== "run.created") {
      throw firstFrameError(filePath, `got type ${event.type}`);
    }
    prevSeq = event.seq;
    events.push(event);
  }
  if (events.length === 0) {
    throw firstFrameError(filePath, "no events");
  }
  return events;
}

// ── 读面（只读，零写盘）─────────────────────────────────────────────────────

/**
 * 严格读取事件流（**只读、零写盘**）。
 *
 * 以 `\n` 终止的行全部解析并校验（中段损坏 / seq 断档 / 首帧缺失硬拒）；未以 `\n`
 * 终止的 EOF 尾段视为残余尾，直接忽略（不解析、不截断、不改文件）。零终止行（0 字节
 * 文件 / 整文件即残余尾）报 `missing`（缺失语义 = 无任何完整事件落地）。
 *
 * @throws RunLogStoreError not_regular_file / missing / io_unusable / invalid_envelope /
 *   mid_corruption / seq_gap / first_frame_missing
 */
export function readRunLogEvents(filePath: string): readonly WorkflowRunEvent[] {
  return readRunLogEventsWithBytes(filePath).events;
}

/**
 * 与 readRunLogEvents 同语义，附带已消费的终止行字节前缀长度（供只读列表投影做磁盘
 * 水位比对）。未以 `\n` 结尾的 EOF 残余尾不计入 consumedBytes：残余尾补齐或截断重写
 * 后磁盘 size 必偏离旧 consumedBytes，下一次拉取必触发冷读收敛。
 */
export function readRunLogEventsWithBytes(filePath: string): {
  events: readonly WorkflowRunEvent[];
  consumedBytes: number;
} {
  const bytes = readRegularFileBytes(filePath, "workflow run log");
  const terminatedEnd = bytes.length > 0 && bytes[bytes.length - 1] === NEWLINE_BYTE;
  const prefixLength = terminatedEnd ? bytes.length : bytes.lastIndexOf(NEWLINE_BYTE) + 1;
  if (prefixLength === 0) {
    throw new RunLogStoreError(
      "missing",
      `run log holds no complete (newline-terminated) event line (file is ${bytes.length} bytes, all residual tail): ${filePath}; ` +
        `nothing was read or modified (a run whose first frame never landed has no record); Recovery: run tail repair under the run lock ` +
        `to drop the residual file and free the runId, or start a new run`,
    );
  }
  return {
    events: parseTerminatedLines(bytes.subarray(0, prefixLength).toString("utf8"), filePath),
    consumedBytes: prefixLength,
  };
}

// ── 持锁写路径：残余尾修复 ───────────────────────────────────────────────────

/**
 * 截掉 EOF 残余半行（**调用方须持 run 锁**；V1 锁在 B4 的 run-repository / 跨进程锁
 * `workflowRunLockPath` 上，本函数自身不取锁）。
 *
 * 语义：未以 `\n` 终止的尾段一律截掉（完整前缀零损失）；完整前缀先按严格读校验，
 * 中段损坏 / seq 断档 / 首帧缺失照旧硬拒（不修、不截）。无残余 → 返回 0。
 * 零完整事件行（0 字节文件 / 整文件即残余尾）时整个文件即残余尾：删除该残缺文件并报告
 * 其全部字节数（上层随即按 `missing` → not_found 处理，runId 可被新的 createRun 复用）。
 *
 * @returns { droppedBytes } 实际丢弃的字节数（整文件删除时 = 文件全部字节数）
 */
export function repairRunLogTail(filePath: string): { droppedBytes: number } {
  const bytes = readRegularFileBytes(filePath, "workflow run log");
  const prefixLength = bytes.lastIndexOf(NEWLINE_BYTE) + 1;
  if (prefixLength === 0) {
    try {
      unlinkSync(filePath);
    } catch (err) {
      throw new RunLogStoreError(
        "io_unusable",
        `run log holds no complete event line and its residual file cannot be removed (${describeError(err)}): ${filePath}; ` +
          `the residual file is still in place; Recovery: fix the permission bits on ${dirname(filePath)} and retry`,
      );
    }
    return { droppedBytes: bytes.length };
  }
  parseTerminatedLines(bytes.subarray(0, prefixLength).toString("utf8"), filePath);
  const droppedBytes = bytes.length - prefixLength;
  if (droppedBytes === 0) return { droppedBytes: 0 };
  let fd: number;
  try {
    fd = openSync(filePath, "r+");
  } catch (err) {
    throw new RunLogStoreError(
      "io_unusable",
      `run log is not writable for tail repair (${describeError(err)}): ${filePath}; nothing was truncated; ` +
        `Recovery: fix the permission bits on ${filePath} and retry`,
    );
  }
  try {
    ftruncateSync(fd, prefixLength);
  } catch (err) {
    throw new RunLogStoreError(
      "io_unusable",
      `run log tail truncate failed (${describeError(err)}): ${filePath}; the file may still carry the residual tail; ` +
        `Recovery: fix the permission bits / free space on ${filePath} and retry`,
    );
  } finally {
    closeSync(fd);
  }
  return { droppedBytes };
}

// ── 写面：单行原子追加 + seq 游标 ────────────────────────────────────────────

/** 序列化 + 追加失败时无写入（序列化先于任何 fs 动作）。 */
function serializeEventLine(envelope: unknown, filePath: string): string {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(envelope);
  } catch (err) {
    throw new RunLogStoreError(
      "not_serializable",
      `run log event is not JSON-serializable (${describeError(err)}): ${filePath}; nothing was appended and no seq was consumed; ` +
        `Recovery: make the payload JSON-safe (normalize BigInt / circular references before appending)`,
    );
  }
  if (typeof serialized !== "string") {
    throw new RunLogStoreError(
      "not_serializable",
      `run log event serialized to ${typeof serialized} instead of a JSON string: ${filePath}; nothing was appended and no seq was consumed; ` +
        `Recovery: pass a plain event object`,
    );
  }
  return `${serialized}\n`;
}

/**
 * 追加一行：父目录缺失时递归创建（0700），文件新建时 0600。单行 appendFileSync 的
 * 原子性保证并发写不产生交错行（写侧串行归调用方 / RunLogWriter 游标）。
 */
function appendEventLine(filePath: string, line: string): void {
  try {
    mkdirSync(dirname(filePath), { recursive: true, mode: STORAGE_DIR_MODE });
    appendFileSync(filePath, line, { encoding: "utf8", mode: STORAGE_FILE_MODE });
  } catch (err) {
    throw new RunLogStoreError(
      "io_unusable",
      `workflow run log is not writable (${describeError(err)}): ${filePath}; nothing was appended (existing bytes are untouched); ` +
        `Recovery: fix the permission bits on ${filePath} (or its parent directory), free space, then retry`,
    );
  }
}

/**
 * 追加一条完整事件（单行原子：`JSON.stringify(event) + "\n"`）。
 *
 * 父目录缺失由本函数递归创建（0700）；序列化失败零写入（不建目录、不落文件）。
 * 本函数不校验信封/seq 语义——调用方给完整 WorkflowRunEvent（运行期写者走 RunLogWriter）。
 */
export function appendRunLogEvent(filePath: string, event: WorkflowRunEvent): void {
  const line = serializeEventLine(event, filePath);
  appendEventLine(filePath, line);
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** 待写事件载荷：去掉 seq/ts 的事件判别联合（保形）。 */
export type PendingRunLogEvent = DistributiveOmit<WorkflowRunEvent, "seq" | "ts">;

/**
 * 事件写入器（单 run 单写者）：同步分配 seq（从 nextSeq 严格 +1）与 ts（Date.now——
 * 服务端时间事实），单行落盘。落盘失败（序列化失败或写盘失败）回退 seq（不消费）并
 * throw RunLogStoreError——磁盘上永不断档。
 */
export class RunLogWriter {
  private nextSeq: number;
  private readonly filePath: string;
  private closed = false;

  constructor(filePath: string, nextSeq: number) {
    if (!Number.isInteger(nextSeq) || nextSeq < 1) {
      throw new RangeError(
        `RunLogWriter nextSeq must be a positive integer (got ${nextSeq}): ${filePath}; ` +
          `Recovery: pass lastSeq + 1 from a strict read (1 for a fresh run log)`,
      );
    }
    this.filePath = filePath;
    this.nextSeq = nextSeq;
  }

  /** 下一事件将使用的 seq（失败已回退）。 */
  get pendingSeq(): number {
    return this.nextSeq;
  }

  /** 追加一条待写事件，返回完整信封（seq/ts 已分配且已落盘）。 */
  append(pending: PendingRunLogEvent): WorkflowRunEvent {
    if (this.closed) {
      throw new Error(`run log writer is closed: ${this.filePath}; no event was appended`);
    }
    const seq = this.nextSeq;
    this.nextSeq = seq + 1;
    const envelope = { ...pending, seq, ts: Date.now() } as WorkflowRunEvent;
    try {
      const line = serializeEventLine(envelope, this.filePath);
      appendEventLine(this.filePath, line);
    } catch (err) {
      this.nextSeq = seq;
      throw err;
    }
    return envelope;
  }

  /** 关闭写入器（幂等；关闭后 append 拒绝）。 */
  close(): void {
    this.closed = true;
  }
}
