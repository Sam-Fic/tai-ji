/**
 * workflow 结果溢出（spill）持久化面：大 StepOutcomeEnvelope 的无损外置。
 *
 * 设计 SSOT：docs/architecture/workflow-domain-redesign.md §3.1(存储) / §6.4(回放) / D10。
 * - 阈值：UTF-8 序列化字节 **严格大于** 131072 才落盘；≤ 阈值返回 undefined（结果内联）。
 * - 文件：`<artifactsDir>/wf-<runId>-<part>.json`（runId 自带 `wf-` 前缀 → 实际文件名
 *   `wf-wf-<uuid>-<part>.json` 是设计字面）；part 严格正整数、续号不覆盖上一代文件。
 * - 内容：完整 StepOutcomeEnvelope（无 preview、无旁文件、无截断）。
 * - 指针：`{ ref: basename, sha256: 实际写入字节的 hex sha256 }`——ref 是相对 artifacts
 *   目录的 basename（会话树整体搬迁后仍可解析），摘要内联在事件里（无 .sha256 旁文件）。
 * - 读面严格校验：常规文件前置 + sha256 与实际字节比对 + JSON 解析 + 信封形状（ok 判别）。
 * - 权限：文件 0o600 / artifacts 目录 0o700。全部错误 throw RunLogStoreError。
 *
 * 不依赖旧存储实现；不接 redact（spill 落的是回放依据原文，回显面脱敏归展示层）。
 */

import { createHash } from "node:crypto";
import { chmodSync, closeSync, mkdirSync, readFileSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";

import { writeAtomicFileSync } from "../../shared/atomic-write.ts";
import { NotRegularFileError, openRegularFileSync } from "../../shared/regular-file.ts";
import { isWorkflowRunId } from "../domain/ids.ts";
import type { SpillRef, StepOutcomeEnvelope } from "../domain/types.ts";
import { RunLogStoreError } from "./run-log-store.ts";

/** 溢出阈值（128 KiB；UTF-8 序列化字节严格大于才落盘）。 */
export const SPILL_THRESHOLD_BYTES = 131_072;

const STORAGE_FILE_MODE = 0o600;
const STORAGE_DIR_MODE = 0o700;
const SPILL_FILE_PREFIX = "wf-";
const SPILL_FILE_SUFFIX = ".json";
const POSITIVE_INT_DIGITS = /^[1-9][0-9]*$/;

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function errCodeOf(err: unknown): string | undefined {
  return err instanceof Error && "code" in err && typeof err.code === "string" ? err.code : undefined;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function assertPositivePart(part: number): void {
  if (!Number.isInteger(part) || part < 1) {
    throw new RangeError(
      `spill part must be a positive integer (got ${part}); Recovery: derive it from maxSpillPart(runId, existingRefs) + 1`,
    );
  }
}

function assertRunId(runId: string): void {
  if (!isWorkflowRunId(runId)) {
    throw new Error(
      `invalid workflow runId for spill file (path traversal blocked): ${JSON.stringify(runId)}; ` +
        `expected wf-<uuid v4>; Recovery: obtain the runId from a run.created event`,
    );
  }
}

/** spill 文件名（唯一命名点：`wf-<runId>-<part>.json`；runId 自带 wf- 前缀 → wf-wf-...）。 */
export function spillFileName(runId: string, part: number): string {
  assertRunId(runId);
  assertPositivePart(part);
  return `${SPILL_FILE_PREFIX}${runId}-${part}${SPILL_FILE_SUFFIX}`;
}

/** spill ref → part 序号（非本 run 命名形态 / 非正整数 part → undefined，不猜）。 */
export function parseSpillPart(ref: string, runId: string): number | undefined {
  const name = basename(ref);
  const prefix = `${SPILL_FILE_PREFIX}${runId}-`;
  if (!name.startsWith(prefix) || !name.endsWith(SPILL_FILE_SUFFIX)) return undefined;
  const digits = name.slice(prefix.length, name.length - SPILL_FILE_SUFFIX.length);
  if (!POSITIVE_INT_DIGITS.test(digits)) return undefined;
  const part = Number(digits);
  return Number.isSafeInteger(part) ? part : undefined;
}

/**
 * run 内已落盘的最高 spill part（续跑续写锚）。
 * 单一事实源 = 权威 run log 里既有的 spill ref（步骤落定 + 终局结果两处）：
 * 续跑从 max + 1 续写，绝不从 1 重开（否则覆盖上一代文件、历史步骤回放被静默换值）。
 */
export function maxSpillPart(runId: string, refs: Iterable<SpillRef | string>): number {
  let max = 0;
  for (const entry of refs) {
    const ref = typeof entry === "string" ? entry : entry.ref;
    const part = parseSpillPart(ref, runId);
    if (part !== undefined && part > max) max = part;
  }
  return max;
}

function serializeEnvelope(envelope: StepOutcomeEnvelope): string {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(envelope);
  } catch (err) {
    throw new RunLogStoreError(
      "not_serializable",
      `spill outcome envelope is not JSON-serializable (${describeError(err)}); nothing was written; ` +
        `Recovery: make step results JSON-safe before spilling`,
    );
  }
  if (typeof serialized !== "string") {
    throw new RunLogStoreError(
      "not_serializable",
      `spill outcome envelope serialized to ${typeof serialized} instead of a JSON string; nothing was written; ` +
        `Recovery: pass a plain StepOutcomeEnvelope`,
    );
  }
  return serialized;
}

/**
 * 超阈值则把完整 StepOutcomeEnvelope 原子写到 artifacts 目录并返回 SpillRef；≤ 阈值
 * 返回 undefined（零副作用：不建目录、不落文件）。
 *
 * sha256 覆盖实际写入字节（无额外换行）；读侧 readSpillEnvelope 以同一口径比对。
 */
export function spillOutcomeEnvelope(
  envelope: StepOutcomeEnvelope,
  opts: { artifactsDir: string; runId: string; part: number },
): SpillRef | undefined {
  const fileName = spillFileName(opts.runId, opts.part);
  const content = Buffer.from(serializeEnvelope(envelope), "utf8");
  if (content.byteLength <= SPILL_THRESHOLD_BYTES) return undefined;
  const target = join(opts.artifactsDir, fileName);
  try {
    mkdirSync(opts.artifactsDir, { recursive: true, mode: STORAGE_DIR_MODE });
    // 原子写原语的 tmp 按 umask 落地；rename 后立即收紧到 0o600（内容可含用户凭据，
    // 稳态不跟 umask 放宽——窗口 = rename 到 chmod 之间）。
    writeAtomicFileSync(target, content, { ensureDir: false });
    chmodSync(target, STORAGE_FILE_MODE);
  } catch (err) {
    throw new RunLogStoreError(
      "io_unusable",
      `workflow spill file is not writable (${describeError(err)}): ${target}; nothing usable was spilled; ` +
        `Recovery: fix the permission bits on ${opts.artifactsDir}, free space, then retry`,
    );
  }
  return { ref: fileName, sha256: sha256Hex(content) };
}

/**
 * spill ref 解析：只接受相对基名（拒绝绝对路径、`..` 段、任何路径分隔符逃逸）→ 绝对路径。
 *
 * @throws RunLogStoreError invalid_envelope（非法 ref）
 */
export function resolveSpillRef(ref: string, artifactsDir: string): string {
  const reject = (reason: string): never => {
    throw new RunLogStoreError(
      "invalid_envelope",
      `spill ref rejected (${reason}): ${JSON.stringify(ref)}; nothing was read; ` +
        `Recovery: spill refs must be plain basenames relative to the artifacts directory`,
    );
  };
  if (typeof ref !== "string" || ref.length === 0) reject("empty ref");
  if (isAbsolute(ref)) reject("absolute path");
  if (ref.includes("/") || ref.includes("\\") || ref.includes("\0")) reject("path separator");
  if (ref === "." || ref === "..") reject("dot segment");
  if (basename(ref) !== ref) reject("not a basename");
  return join(artifactsDir, ref);
}

function readRegularFileBytes(filePath: string): Buffer {
  let fd: number;
  try {
    fd = openRegularFileSync(filePath).fd;
  } catch (err) {
    if (err instanceof NotRegularFileError) {
      throw new RunLogStoreError(
        "not_regular_file",
        `workflow spill path is not a regular file (${err.fileType}): ${filePath}; nothing was read ` +
          `(a FIFO/socket/device read would block forever); Recovery: restore the spill file from the backup taken with its run log`,
      );
    }
    if (errCodeOf(err) === "ENOENT") {
      throw new RunLogStoreError(
        "missing",
        `workflow spill file missing: ${filePath}; nothing was read; ` +
          `Recovery: restore the spill file from the backup taken with its run log, or start a new run`,
      );
    }
    throw new RunLogStoreError(
      "io_unusable",
      `workflow spill file cannot be opened (${describeError(err)}): ${filePath}; nothing was read; ` +
        `Recovery: fix the permission bits on ${filePath} (or its mount) and retry`,
    );
  }
  try {
    return readFileSync(fd);
  } catch (err) {
    throw new RunLogStoreError(
      "io_unusable",
      `workflow spill file cannot be read (${describeError(err)}): ${filePath}; nothing was read; ` +
        `Recovery: fix the permission bits on ${filePath} (or its mount) and retry`,
    );
  } finally {
    closeSync(fd);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isOutcomeEnvelope(value: unknown): value is StepOutcomeEnvelope {
  if (!isRecord(value)) return false;
  if (value.ok === true) {
    return Object.prototype.hasOwnProperty.call(value, "value") && typeof value.rawText === "string";
  }
  if (value.ok === false) {
    const error = value.error;
    return isRecord(error) && typeof error.code === "string" && typeof error.message === "string";
  }
  return false;
}

/**
 * 读取 spill 并校验完整性（回放依据唯一入口）：常规文件前置 → sha256 与实际字节比对
 * → JSON 解析 → StepOutcomeEnvelope 形状（ok 判别）。任何不符硬拒（不可校验的
 * 回放依据绝不静默采用）。
 */
export function readSpillEnvelope(spill: SpillRef, artifactsDir: string): StepOutcomeEnvelope {
  const filePath = resolveSpillRef(spill.ref, artifactsDir);
  const bytes = readRegularFileBytes(filePath);
  const actual = sha256Hex(bytes);
  if (actual !== spill.sha256) {
    throw new RunLogStoreError(
      "mid_corruption",
      `spill sha256 mismatch for ${filePath}: event recorded ${spill.sha256}, actual ${actual}; nothing was replayed ` +
        `(a rewritten replay basis would silently change what the replayed script computes); ` +
        `Recovery: restore the spill file from the backup taken together with its run log, or start a new run`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch (err) {
    throw new RunLogStoreError(
      "mid_corruption",
      `spill content is not valid JSON (${describeError(err)}): ${filePath}; nothing was replayed; ` +
        `Recovery: restore the spill file from the backup taken with its run log, or start a new run`,
    );
  }
  if (!isOutcomeEnvelope(parsed)) {
    throw new RunLogStoreError(
      "invalid_envelope",
      `spill content is not a StepOutcomeEnvelope (expected { ok: true, value, rawText } or { ok: false, error: { code, message } }): ${filePath}; ` +
        `nothing was replayed; Recovery: restore the spill file from the backup taken with its run log, or start a new run`,
    );
  }
  return parsed;
}
