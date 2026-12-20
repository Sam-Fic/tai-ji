/**
 * 真单文件 journal 存储层（workflow-redesign trunk，api.md「原子性、锁、旧格式」节）。
 *
 * - 单写者串行追加：每 run 一个进程内串行队列，按序分配 seq，appendFileSync 单行 +
 *   '\n' 原子落盘（并发步骤落定不产生交错行）。
 * - EOF 撕裂尾自愈 vs 中段损坏硬拒：打开读取时最后一行不以 \n 结尾且 JSON.parse 失败
 *  （SIGKILL 半行写入）→ 截断到最后一个 \n（完整前缀零损失）；非末尾行解析失败 /
 *   首事件 run.created 缺失 / 相邻有效行 seq !== prevSeq + 1 → stream_corrupted 硬拒
 *   零写入（不修改文件、不损原态）。
 * - 路径单源：runs 目录经 getSessionWorkflowRunsDir（@taiji/shared/session-store-paths，
 *   sid 过 isPiSessionId 同域校验防穿越）。
 * - 读前常规文件前置：所有读取（journal / spill 依据）先 open + fstat 确认是普通文件再读。
 *   runs 目录出现同名 FIFO/socket/设备文件时，直接 readFileSync 会永久阻塞（无写端），
 *   而 ADR-0190 禁一切看门狗——一个 FIFO 即让 status/托盘/对账/留存清扫整条读链挂死。
 *   open 用 O_NONBLOCK 是为了让 FIFO 的 open 本身也不阻塞（stat 后再读的 TOCTOU 窗口
 *   里同样安全）。
 * - 存储故障一律三段式领域错误（现象 / 未做什么 / 恢复动作）：裸 fs 错误逃出领域层时
 *   调用方只能看到 EACCES/EISDIR 而不知道该做什么。
 * - 权限：文件 0o600 / 目录 0o700（内容可含用户凭据；同仓 secrets 落盘点同为 0o600）。
 * - 回显面脱敏归 redact.ts；本文件**不**在写入路径脱敏（回放保真优先，见 redact.ts 头注）。
 */

import { appendFileSync, closeSync, chmodSync, existsSync, mkdirSync, openSync, readFileSync, statSync, ftruncateSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, dirname, isAbsolute, join } from "node:path";
import { getSessionWorkflowRunsDir } from "@taiji/shared/session-store-paths";
import { resolveSessionStoreBase } from "../../execution/assembly/store-base.ts";
import { notifyJournalAppended } from "../../execution/persistence/journal-notify.ts";
import { acquireLockSync } from "../../shared/file-lock.ts";
import { NotRegularFileError, openRegularFileSync } from "../../shared/regular-file.ts";
import { previewEvent, reduce } from "../domain/reduce.ts";
import { JournalCorruptedError, type WorkflowRunEvent } from "../domain/types.ts";
import { Workflow2Error } from "../engine/errors.ts";
import { redactSecrets } from "./redact.ts";

/** 事件信封版本（写侧唯一来源）。 */
const ENVELOPE_VERSION = 1 as const;

/** 单条步骤/终局结果溢出阈值（128 KiB；api.md RESULT_SPILL_THRESHOLD_BYTES）。 */
export const RESULT_SPILL_THRESHOLD_BYTES = 131_072;

/** 存储文件权限（内容可含用户凭据；文件 0o600 / 目录 0o700，不跟 umask 放宽）。 */
const STORAGE_FILE_MODE = 0o600;
const STORAGE_DIR_MODE = 0o700;

/** spill 完整性判据文件名后缀（`<spill 文件>.sha256`，内容 = 64 位 hex + `\n`）。 */
export const SPILL_DIGEST_SUFFIX = ".sha256";

/** 倒数第二行偏移（撕裂尾判定）。 */
const PENULTIMATE_LINE_OFFSET = 2;
/** spill 预览最大字符数。 */
const SPILL_PREVIEW_MAX_CHARS = 200;
/** sha256 摘要回显截断长度。 */
const SHA256_DISPLAY_CHARS = 16;

// ── 路径推导（唯一入口；禁止在消费方手拼路径）────────────────────────────────

/** runs 目录内的 run journal 路径（`<runsDir>/<runId>.jsonl`；路径拼装单点）。 */
export function workflowRunJournalPathIn(runsDir: string, runId: string): string {
  return join(runsDir, `${runId}.jsonl`);
}

/** run journal 文件绝对路径（`<dataDir>/ext-sessions/<rootSid>/workflow/runs/<runId>.jsonl`）。 */
export function workflowRunJournalPath(mainSessionId: string, runId: string, dataDir?: string): string {
  return workflowRunJournalPathIn(getSessionWorkflowRunsDir(mainSessionId, resolveSessionStoreBase(dataDir)), runId);
}

/** journal 文件名派生 runId（fileKey = basename 去掉 `.jsonl` 后缀）。 */
function runIdOfJournalPath(journalPath: string): string {
  const name = basename(journalPath);
  const suffix = ".jsonl";
  return name.endsWith(suffix) ? name.slice(0, -suffix.length) : name;
}

/** run journal 跨进程锁目录路径（瞬态；仅 resume 毫秒级临界区存在）。 */
export function workflowRunLockPath(journalPath: string): string {
  return `${journalPath}.lock`;
}

// ── 事件构造（seq 由 writer 分配；调用方只提供载荷）─────────────────────────

/** 待写事件载荷（联合分布式 Omit：保留判别联合形态）。 */
export type PendingEvent = DistributiveOmit<WorkflowRunEvent, "seq" | "ts" | "v">;

type DistributiveOmit<T, K extends keyof never> = T extends unknown ? Omit<T, K> : never;

/**
 * 事件写入器：单 run 单写者（进程内串行队列 + 递增 seq）。
 *
 * 串行实现：append 返回 Promise 按调用序链接到内部链尾；写盘本身是同步
 * appendFileSync（单行 + '\n'），await 仅保证调用方观察到的完成顺序 = 落盘顺序。
 */
export class JournalWriter {
  /** 已分配的最高 seq（下一事件 = seq + 1）。 */
  private nextSeq: number;
  private readonly filePath: string;
  private chain: Promise<void> = Promise.resolve();
  private closed = false;

  // 显式字段赋值而非 TS 参数属性：strip-only 运行时（裸 Node 加载轻量探针）不支持
  // 参数属性变换，构造形态保持与本文件其余字段声明同风格。
  constructor(filePath: string, nextSeq: number) {
    this.filePath = filePath;
    this.nextSeq = nextSeq;
  }

  /** 当前下一 seq（分配在链式闭包内：排队中事件尚未消费 seq；失败已回退）。 */
  get pendingSeq(): number {
    return this.nextSeq;
  }

  /**
	 * 追加一条事件（内部完成 seq/ts 分配、单行序列化、串行落盘）。
	 * resolve 值 = 已落盘的完整信封（内存视图增量折叠与磁盘同源，禁止第二套 ts/seq）。
	 *
	 * seq 分配与序列化都在链式闭包内：序列化失败（非 JSON 序列化载荷）或写盘失败都不
	 * 消费 seq、不落盘——下一事件续用同一 seq，磁盘上永不断档（断档 = 永久
	 * stream_corrupted）。闭包外任何同步工作都会把「已分配未落盘」的 seq 泄漏进后续
	 * 事件，并在载荷含 BigInt 等可结构化克隆但不可 JSON 序列化的值时同步 throw。
	 */
  append(event: PendingEvent): Promise<WorkflowRunEvent> {
    if (this.closed) {
      return Promise.reject(new Error(`journal writer closed: ${this.filePath}`));
    }
    const run = this.chain.then((): WorkflowRunEvent => {
      const seq = this.nextSeq++;
      const ts = Date.now();
      const envelope = { v: ENVELOPE_VERSION, seq, ts, ...event } as WorkflowRunEvent;
      let line: string;
      try {
        line = `${JSON.stringify(envelope)}\n`;
      } catch (err) {
        this.nextSeq = seq; // 未落盘即未消费：seq 回退，无断档。
        throw new Workflow2Error(
          "event_not_serializable",
          storageFaultMessage(
            `journal event payload is not JSON-serializable (${err instanceof Error ? err.message : String(err)})`,
            "nothing was appended and the seq was returned to the writer",
            "make the script return JSON-safe values (normalize BigInt / circular references before returning)",
          ),
        );
      }
      try {
        mkdirSync(dirname(this.filePath), { recursive: true, mode: STORAGE_DIR_MODE });
        appendFileSync(this.filePath, line, { encoding: "utf8", mode: STORAGE_FILE_MODE });
      } catch (err) {
        this.nextSeq = seq; // 未落盘即未消费：seq 回退，无断档。
        // 写面同样收敛成领域错误：调用方需要「现象/未做什么/恢复动作」，
        // 而不是一条裸 EACCES（tray/命令层无法从 fs 错误推导下一步）。
        throw storageFault(err, "workflow journal", this.filePath, "write");
      }
      // [event-push-channel W-P1] run 域落盘提交点推送：fileKey = runId（journal 文件名
      // `<runId>.jsonl` 派生），payload = 完整信封（seq/ts 已分配）。推送在落盘成功后、
      // append 链内发起；监听者异常由 notifyJournalAppended 内吞，不反噬落盘主链
      //（丢事件由消费方 seq 缺口补读收敛）。
      notifyJournalAppended("run", runIdOfJournalPath(this.filePath), [envelope]);
      return envelope;
    });
    // 链条吸收失败（后续事件仍按序尝试；调用方经自身 run 得知失败）。
    this.chain = run.then(() => undefined, () => undefined);
    return run;
  }

  /** 等待全部在途写入完成（shutdown 收尾 / 测试断言前用）。 */
  async flush(): Promise<void> {
    await this.chain;
  }

  /** 关闭写入器（幂等；关闭后 append 拒绝）。 */
  close(): void {
    this.closed = true;
  }
}

// ── 非活跃 run 的安全追加写门（宿主直写记录事件：model.overridden 等）──────────

/** 进程内 per-journal 追加队列（前一个失败不阻塞后一个；队列清空即出表）。 */
const appendChains = new Map<string, Promise<void>>();

function serializeJournalAppend<T>(journalPath: string, op: () => Promise<T>): Promise<T> {
  const prev = appendChains.get(journalPath) ?? Promise.resolve();
  const run = prev.then(op, op);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  appendChains.set(journalPath, tail);
  void tail.then(() => {
    if (appendChains.get(journalPath) === tail) appendChains.delete(journalPath);
  });
  return run;
}

/**
 * 非活跃 wf2 run journal 的安全事件追加（宿主侧 model.overridden 等记录事件直写入口）。
 *
 * 并发安全：① 同进程并发调用经 appendChains 按 journalPath 串行排队；② 跨进程经
 * acquireLockSync 独占 `<journalPath>.lock` 目录锁（ELOCKED 单次失败，不等待不重试，
 * 映射为 Workflow2Error lock_held）；③ 锁内严格重读 journal 后才用 events.length + 1
 * 分配 seq——锁外读到的 seq 一律作废（两个并发写者读同一事件数会落出同 seq 双行 →
 * journal 永久 stream_corrupted）。写前不创建缺首事件的 journal：文件缺失/损坏由严格读
 * 抛出（零写入）。
 *
 * lifecycle 收口（锁内折叠强制执行）：running = 活宿主 worker 正在推进该 run，其
 * 权威写者是引擎 runtime.writer（内存 seq 游标自主递增），外部调用走本入口即第二
 * 写者（宿主写 seq=N+1 后引擎下一事件必落同 seq → 读侧 stream_corrupted，status/
 * resume/abort 终局判定全链永久失效）——抛 run_already_running；terminal 抛
 * already_terminal（终局不可逆）。拒绝语义与文案对齐 engine.setModel 磁盘分支
 * （engine.ts editJournal 既有形态）。
 *
 * 持有者路由契约（调用方义务，dmg-r2-1）：本入口的锁 + 锁内重读只约束磁盘写者，
 * 拦不住同进程引擎的内存 seq 游标——interruptRun 落 run.interrupted 后 runtime
 * 仍驻留引擎内存表（running / interrupted 皆持有 writer），对驻留 run 走本入口
 * 就是第二写者（磁盘上看似 interrupted，引擎 stale 游标下一事件必落同 seq）。调用
 * 方（persistRunOverrideForSwitch）必须先经 setModelOnResidentWorkflowRun 把进程
 * 内驻留 run 改道引擎写者，仅非驻留 run 才落到这里；上面的 lifecycle 拒绝保留作
 * ①③ 竞态与跨进程形态的兜底。本入口承接的合法态 = 非驻留 interrupted（进程重启 /
 * 跨进程残留，预置续跑模型的既有转移边）。
 *
 * 跨进程残留窗口（dmg-r3-2 声明）：另一进程引擎驻留的 interrupted run，其内存
 * seq 游标不跨进程可见——本入口的 lifecycle 折叠只见磁盘上的 interrupted 事件会
 * 放行追加，写入即构成跨进程第二写者（驻留引擎 stale 游标下一事件同 seq）。当前
 * 收窄 = 调用方义务（持有者路由，单进程形态）+ terminal 拒绝；长期收口方向 =
 * 驻留登记跨进程可见（global-slots 进程槽同族演进）。本注释即为该窗口的显式
 * 登记而非已修复事实。
 */
export async function appendWorkflowJournalEvent(
  journalPath: string,
  event: PendingEvent,
): Promise<WorkflowRunEvent> {
  return serializeJournalAppend(journalPath, async () => {
    let release: (() => void) | undefined;
    try {
      release = acquireLockSync(journalPath);
    } catch (err) {
      if (errCodeOf(err) === "ELOCKED") {
        throw new Workflow2Error(
          "lock_held",
          `journal for ${runIdOfJournalPath(journalPath)} is locked by another process (${workflowRunLockPath(journalPath)}); retry after the holder finishes`,
        );
      }
      throw err;
    }
    try {
      // 锁内严格重读：events 经 seq 严格 +1 校验，末条 seq 即 max seq（空数组不可达——
      // 严格读对空流硬拒）。下一 seq = max seq + 1。
      const events = readJournalEvents(journalPath);
      // lifecycle 收口（稳态单写者归属）：折叠与 seq 分配同在锁内同时点做，判定依据
      // 的磁盘事实不会先于写动作过期。running/terminal 一律拒绝（头注）。
      const view = reduce(events);
      const runId = runIdOfJournalPath(journalPath);
      if (view.lifecycle === "running") {
        throw new Workflow2Error(
          "run_already_running",
          `run ${runId} is running (a live host worker is advancing it); its journal rejects external appends. Recovery: re-issue the write in the process that owns the run, or wait until the run is interrupted/settled`,
        );
      }
      if (view.lifecycle === "terminal") {
        throw new Workflow2Error(
          "already_terminal",
          `run ${runId} already terminal; journal appends rejected`,
        );
      }
      // 转移校验先行（与引擎 editJournal / appendAndSync 写入口同守门，dmg-r2-3）：
      // 非法事件在 writer.append 之前 fail-fast——零写入零 seq 消耗。当前唯一调用方
      // 只写 model.overridden（非驻留 interrupted 的追加合法边），本校验是通用签名
      // 下未来新调用方写其他事件类型的表外转移防线。
      previewEvent(view, event);
      const lastSeq = events[events.length - 1]?.seq ?? 0;
      const writer = new JournalWriter(journalPath, lastSeq + 1);
      const envelope = await writer.append(event);
      await writer.flush();
      return envelope;
    } finally {
      release();
    }
  });
}

// ── 读取与自愈（读侧唯一入口；resume / status / 对账共用）────────────────────

/**
 * 严格读取事件流：EOF 无换行撕裂尾截断自愈（原地截断文件，完整前缀零损失）；
 * 中段损坏 / seq 断档 / 首事件缺失 → JournalCorruptedError（零写入）。
 *
 * @returns 全部有效事件（按 seq 升序）
 */
export function readJournalEvents(filePath: string): WorkflowRunEvent[] {
  const raw = readRegularFileText(filePath, "journal");
  const lines = raw.split("\n");
  healTornTail(filePath, raw, lines);
  return parseJournalLines(lines, filePath);
}

/**
 * journal 原文只读入口：与 readJournalEvents 同一读前置（常规文件确认），但零 heal
 * 写副作用（不截断撕裂尾、不补尾换行——heal 写只归持锁者）且零解析（原文按 utf8
 * 返回，逐行语义归调用方）。
 *
 * 消费面 = 锁外只读投影（runtime 事件流拉取 RPC 等展示读）：它们没有 writer 的持锁
 * 身份，读到的撕裂尾原样上呈，绝不在锁外改文件。非常规文件（FIFO/socket/设备/目录）
 * 与缺失文件抛 JournalCorruptedError（stream_corrupted）——该路径不可作为 journal
 * 使用，调用方归各自的结构化错误臂。
 */
export function readJournalText(filePath: string): string {
  return readRegularFileText(filePath, "journal");
}

/**
 * EOF 无换行撕裂尾自愈：尾部空白 / 半行写入（SIGKILL）→ 原地截到最后一个完整 \n；
 * 完整 JSON 但缺 \n → normalizeMissingFinalNewline 重排（保持追加恒从行首开始的
 * 写侧不变量）。完整前缀零损失。
 */
function healTornTail(filePath: string, raw: string, lines: string[]): void {
  // 末段：split 后最后一段是末行之后的内容。文件以 \n 结尾时末段 = ""。
  const lastSegment = lines[lines.length - 1];
  const tornTail = lastSegment !== "";
  if (!tornTail) return;
  const candidate = lastSegment.trim();
  let heal = false;
  if (candidate === "") {
    // 尾部空白（无换行结尾的空行）：截掉即可。
    heal = true;
  } else {
    try {
      JSON.parse(candidate);
    } catch {
      // 半行写入（SIGKILL）：截断到最后一个完整 \n。
      heal = true;
    }
  }
  if (heal) {
    truncateToLastNewline(filePath, raw);
    lines[lines.length - 1] = "";
  } else {
    normalizeMissingFinalNewline(filePath, raw);
  }
}

/** 逐行解析 + 流校验（seq 严格 +1、首事件 run.created、信封形态；中段损坏零写入硬拒）。 */
function parseJournalLines(lines: readonly string[], filePath: string): WorkflowRunEvent[] {
  const events: WorkflowRunEvent[] = [];
  let prevSeq = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line === "") continue;
    const event = parseJournalLine(line, i, lines.length, lines[lines.length - 1] === "", filePath);
    if (event.seq !== prevSeq + 1) {
      throw new JournalCorruptedError(
        storageFaultMessage(
          `seq gap at line ${i + 1}: expected ${prevSeq + 1}, got ${event.seq}`,
          "nothing was appended and the file was left untouched",
          "restore a backup that has no gap; a seq gap means two writers interleaved or a line was removed, and appending further would make the stream permanently unreadable",
        ),
      );
    }
    if (events.length === 0 && event.type !== "run.created") {
      throw new JournalCorruptedError(
        storageFaultMessage(
          `first frame must be run.created, got ${event.type}`,
          "nothing was appended and the file was left untouched",
          "restore the journal from a backup; a stream without its first frame cannot be folded into a run",
        ),
      );
    }
    prevSeq = event.seq;
    events.push(event);
  }
  if (events.length === 0) {
    throw new JournalCorruptedError(
      storageFaultMessage(
        `no valid events (missing first frame run.created): ${filePath}`,
        "nothing was appended and the file was left untouched",
        "restore the journal from a backup, or drop the file and accept that the run cannot be resumed",
      ),
    );
  }
  return events;
}

/** 单行解析：JSON.parse 失败按撕裂尾（最后一行）与中段损坏分诊；信封形态校验。 */
function parseJournalLine(line: string, lineIdx: number, lineCount: number, lastLineEmpty: boolean, filePath: string): WorkflowRunEvent {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch (err) {
    throw corruptedLineError(lineIdx, lineCount, lastLineEmpty, filePath, err);
  }
  const event = asWorkflowEvent(parsed);
  if (event === undefined) {
    throw new JournalCorruptedError(
      storageFaultMessage(
        `line ${lineIdx + 1} is not a v1 workflow event envelope`,
        "nothing was appended and the file was left untouched",
        "restore the journal from a backup; a foreign line means the file was rewritten by another producer",
      ),
    );
  }
  return event;
}

/** JSON.parse 失败分诊：最后一行（含倒数第二行 + 末段空的形态）与中段损坏文案不同。 */
function corruptedLineError(lineIdx: number, lineCount: number, lastLineEmpty: boolean, filePath: string, err: unknown): JournalCorruptedError {
  const isLast = lineIdx === lineCount - 1 || (lineIdx === lineCount - PENULTIMATE_LINE_OFFSET && lastLineEmpty);
  if (isLast) {
    // 不可达（撕裂尾已在上方自愈）；防御性归一为硬拒。
    return new JournalCorruptedError(
      storageFaultMessage(`torn tail parse failed: ${String(err)}`, "nothing was appended and the file was left untouched", `inspect the last bytes of ${filePath} (a half-written line from a killed writer); a complete event prefix can be recovered by truncating at the last newline`),
    );
  }
  return new JournalCorruptedError(
    storageFaultMessage(
      `line ${lineIdx + 1} is not valid JSON (mid-stream corruption)`,
      "the file was left byte-identical (no repair, no truncation, no append)",
      `repair ${filePath} by hand or restore it from a backup; auto-repair is impossible because the missing events cannot be rebuilt`,
    ),
  );
}

// ── 读取前置与错误归一（存储读面唯一入口）─────────────────────────────────

/** 存储文件角色（只用于错误文案：同一套前置检查被 journal 与 spill 共用）。 */
type StorageFileRole = "journal" | "spill result";

const ROLE_LABELS: Record<StorageFileRole, string> = {
  journal: "workflow journal",
  "spill result": "workflow spill result",
};

/** 存储故障三段式文案（现象 / 未做什么 / 恢复动作）。 */
function storageFaultMessage(what: string, notDone: string, recovery: string): string {
  return `${what}; ${notDone}; Recovery: ${recovery}`;
}

/** fs 错误 code 收窄（in 收窄，禁 as 断言）。 */
function errCodeOf(err: unknown): string | undefined {
  return err instanceof Error && "code" in err && typeof err.code === "string" ? err.code : undefined;
}

/**
 * 裸 fs 错误 → 领域错误（三段式）。
 *
 * 分诊只看「存储能不能用」而不看具体 errno 词表：
 * - 写面任何失败、读面的 EACCES/EPERM/ENOSPC/EROFS/EIO → 存储根不可用（`data_dir_unhealthy`），
 *   调用方应 fail-fast 报可操作回执；
 * - 读面其余失败（EISDIR / 竞态 ENOENT / 未知）→ 该文件不可作为事件流使用（`stream_corrupted`）。
 *
 * 不分局的原因：调用方能做的恢复动作相同（改权限 / 修挂载 / 换备份），细分 code 只增加词表。
 */
function storageFault(err: unknown, role: string, filePath: string, operation: "read" | "write"): Error {
  const code = errCodeOf(err) ?? "unknown";
  const detail = err instanceof Error ? err.message : String(err);
  const storageUnusable =
		operation === "write" || code === "EACCES" || code === "EPERM" || code === "ENOSPC" || code === "EROFS" || code === "EIO";
  if (storageUnusable) {
    return new Workflow2Error(
      "data_dir_unhealthy",
      storageFaultMessage(
        `${role} is not ${operation === "write" ? "writable" : "readable"} (${detail}): ${filePath}`,
        operation === "write"
          ? "the event was not appended and nothing was deleted (the journal is byte-identical to before this attempt)"
          : "nothing was read and nothing was modified",
        `fix the permission bits on ${filePath} (or its parent directory, e.g. chmod u+rwx), free space, then retry; if the storage tree is mounted read-only, remount it read-write`,
      ),
    );
  }
  return new JournalCorruptedError(
    storageFaultMessage(
      `${role} is unreadable (${detail}): ${filePath}`,
      "nothing was read and nothing was modified",
      "restore the file from a backup; a damaged journal cannot be rebuilt, so a new run is the only other path",
    ),
  );
}

/**
 * 读普通文件文本：常规文件前置（openRegularFileSync——O_NONBLOCK open + 同 fd fstat）
 * + 读，再按存储层语义归一错误。
 *
 * 前置机制本体在 shared/regular-file.ts（TOCTOU 窗口与挂死面分析见该文件头注）；本
 * 函数只做角色化错误归一：
 * - 非常规文件（FIFO/socket/目录/设备）→ JournalCorruptedError（该文件不可作为事件
 *   流使用——零读取零改动；直接 readFileSync 会永久阻塞，ADR-0190 无看门狗）；
 * - ENOENT → JournalCorruptedError（文件缺失）；
 * - EACCES/EPERM/ENOSPC/EROFS/EIO → data_dir_unhealthy；其余读失败 → stream_corrupted
 *   （storageFault 分诊）。
 */
function readRegularFileText(filePath: string, role: StorageFileRole): string {
  const label = ROLE_LABELS[role];
  let fd: number;
  try {
    fd = openRegularFileSync(filePath).fd;
  } catch (err) {
    if (err instanceof NotRegularFileError) {
      throw new JournalCorruptedError(
        storageFaultMessage(
          `${label} path is not a regular file (${err.fileType}): ${filePath}`,
          "nothing was read and nothing was modified (reading a FIFO/socket/device would block forever)",
          `move the special file away and restore the real file from a backup; the ${role} cannot be served from a special file`,
        ),
      );
    }
    const code = errCodeOf(err);
    if (code === "ENOENT") {
      throw new JournalCorruptedError(
        storageFaultMessage(
          `${label} file missing: ${filePath}`,
          "nothing was read and nothing was written",
          "restore the file from a backup; a missing journal cannot be rebuilt, so a new run is the only other path",
        ),
      );
    }
    throw storageFault(err, label, filePath, "read");
  }
  try {
    return readFileSync(fd, "utf8");
  } catch (err) {
    throw storageFault(err, label, filePath, "read");
  } finally {
    closeSync(fd);
  }
}

/** 撕裂尾截断自愈：截到最后一个 \n（原地写，完整前缀零损失）。 */
function truncateToLastNewline(filePath: string, raw: string): void {
  const lastNewline = raw.lastIndexOf("\n");
  const keepBytes = Buffer.byteLength(raw.slice(0, lastNewline + 1), "utf8");
  const fd = openSync(filePath, "r+");
  try {
    ftruncateSync(fd, keepBytes);
  } finally {
    closeSync(fd);
  }
}

/** 完整 JSON 但缺 \n 的尾行：原地补 \n（写侧「追加恒从行首开始」不变量的恢复）。 */
function normalizeMissingFinalNewline(filePath: string, raw: string): void {
  const rawBytes = Buffer.byteLength(raw, "utf8");
  const size = statSync(filePath).size;
  if (size !== rawBytes) {
    // 多字节字符边界（raw 按字符串读回与字节长度不一致的场景）：退回撕裂截断。
    truncateToLastNewline(filePath, raw);
    return;
  }
  const fd = openSync(filePath, "r+");
  try {
    ftruncateSync(fd, size);
    appendFileSync(filePath, "\n", { encoding: "utf8" });
  } finally {
    closeSync(fd);
  }
}

/** 信封形态守卫（v/seq/ts/type 基本面；载荷形态交 reduce 校验）。 */
function asWorkflowEvent(parsed: unknown): WorkflowRunEvent | undefined {
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const record = parsed as Record<string, unknown>;
  if (record.v !== ENVELOPE_VERSION) return undefined;
  if (typeof record.seq !== "number" || !Number.isInteger(record.seq) || record.seq < 1) return undefined;
  if (typeof record.ts !== "number") return undefined;
  if (typeof record.type !== "string") return undefined;
  return normalizeLegacyJournalEvent(record) as WorkflowRunEvent;
}

/**
 * [Batch A 兼容读] 旧 workflow2 journal 事件键名归一：
 * - run.created 的 mainSessionId 旧键 = rootSessionId；
 * - step.* 事件顶层与 result 信封的 memberSubagentId 旧键 = memberRecordId。
 * 写侧只写新键；读侧在行解析层归一（磁盘旧 journal 零改写）。
 */
function normalizeLegacyJournalEvent(record: Record<string, unknown>): Record<string, unknown> {
  let out = record;
  if (
    out.type === "run.created" &&
    out.mainSessionId === undefined &&
    typeof out.rootSessionId === "string"
  ) {
    const { rootSessionId, ...rest } = out;
    out = { ...rest, mainSessionId: rootSessionId };
  }
  if (out.memberSubagentId === undefined && typeof out.memberRecordId === "string") {
    const { memberRecordId, ...rest } = out;
    out = { ...rest, memberSubagentId: memberRecordId };
  }
  const result = out.result;
  if (typeof result === "object" && result !== null && !Array.isArray(result)) {
    const r = result as Record<string, unknown>;
    if (r.memberSubagentId === undefined && typeof r.memberRecordId === "string") {
      const { memberRecordId, ...rest } = r;
      out = { ...out, result: { ...rest, memberSubagentId: memberRecordId } };
    }
  }
  return out;
}

// ── 溢出（spill）─────────────────────────────────────────────────────────────

/** 单 run 溢出文件名前缀（清扫按此前缀连带回收，含 resume 遗留的旧 part）。 */
export function spillFileNamePrefix(runId: string): string {
  return `wf-${runId}-`;
}

/** 溢出文件名（`wf-<runId>-<part>.json`；part 由调用方按 run 内计数传入）。 */
export function spillFilePath(artifactsDir: string, runId: string, part: number): string {
  return join(artifactsDir, `${spillFileNamePrefix(runId)}${part}.json`);
}

/**
 * 结果溢出判定与落盘：>128 KiB 原子写 artifacts/（tmp+rename），事件流只留
 * spillRef 相对指针与 ≤200 字预览；≤ 阈值返回 undefined（内联）。
 *
 * spillRef 存 **basename**（相对指针）：journal 随会话树整体搬迁后指针仍可解析
 * （resolveSpillRef 按 artifacts 目录展开），写绝对路径则搬迁即永久失效。摘要 sha256
 * 由调用方随同一事件落 journal（回放校验权威判据）；旁文件 .sha256 降级为诊断。
 */
export function maybeSpill(
  value: unknown,
  artifactsDir: string,
  runId: string,
  part: number,
  writeAtomic: (path: string, content: string) => void,
): { spillRef: string; preview: string; sha256: string } | undefined {
  let serialized: string;
  try {
    serialized = JSON.stringify(value) ?? "";
  } catch {
    // 不可序列化（循环引用等）：内联降级为错误标记由调用方处理。
    return undefined;
  }
  const bytes = Buffer.byteLength(serialized, "utf8");
  if (bytes <= RESULT_SPILL_THRESHOLD_BYTES) return undefined;
  const target = spillFilePath(artifactsDir, runId, part);
  const content = `${serialized}\n`;
  const sha256 = sha256Of(content);
  mkdirSync(artifactsDir, { recursive: true, mode: STORAGE_DIR_MODE });
  writeAtomic(target, content);
  // 原子写原语的 tmp 文件按调用方 umask 落地（0o644），rename 后立即收紧到 0o600：
  // 内容可含用户凭据，稳态不跟着 umask 放宽（窗口 = rename 到 chmod 之间）。
  tightenFileMode(target);
  writeAtomic(`${target}${SPILL_DIGEST_SUFFIX}`, `${sha256}\n`);
  tightenFileMode(`${target}${SPILL_DIGEST_SUFFIX}`);
  // preview 是回显面（journal/status 可见）：盘上原文保留作取证源，预览过脱敏。
  return { spillRef: basename(target), preview: redactSecrets(serialized.slice(0, SPILL_PREVIEW_MAX_CHARS)), sha256 };
}

// ── 溢出内容读取（回放依据唯一入口）─────────────────────────────────────

/** 溢出文件完整性判据路径（`<spill 文件>.sha256`）。 */
export function spillDigestPath(spillRef: string): string {
  return `${spillRef}${SPILL_DIGEST_SUFFIX}`;
}

function sha256Of(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

/** 权限收紧（尽力语义：失败不阻断写入，但不能静默——stderr 留一行痕迹）。 */
function tightenFileMode(filePath: string): void {
  try {
    chmodSync(filePath, STORAGE_FILE_MODE);
  } catch (err) {
    process.stderr.write(`[journal-store] chmod 0o600 failed for ${filePath}: ${errCodeOf(err) ?? String(err)}\n`);
  }
}

/**
 * spillRef 解析：绝对指针直接用；相对指针按 artifacts 目录展开。
 *
 * 两种形态都要认（历史 journal 写的是绝对路径；改存相对指针的会话树可整体搬迁），
 * 解析归本函数单点，调用方不自己 join。
 */
export function resolveSpillRef(spillRef: string, artifactsDir?: string): string {
  if (isAbsolute(spillRef)) return spillRef;
  if (artifactsDir === undefined) {
    throw new JournalCorruptedError(
      storageFaultMessage(
        `relative spillRef cannot be resolved without the artifacts directory: ${spillRef}`,
        "nothing was read",
        "pass the run's artifacts directory (<dataDir>/ext-sessions/<rootSid>/artifacts) to resolve relative refs",
      ),
    );
  }
  return join(artifactsDir, spillRef);
}

/** 溢出内容读取结果（value = 当初写盘的值；sha256 供调用方回写/比对）。 */
export type SpillReadResult = { value: unknown; sha256: string };

/**
 * 读取溢出结果并校验完整性（回放依据唯一入口）。
 *
 * 为什么必须校验：spill 文件是 resume 回放已落定步骤的**结果依据**。它落在会话 artifacts
 * 目录里，用户/备份/迁移/其他进程都可合法改写；不校验即等于允许事后篡改历史步骤结果，
 * 脚本据此算出的终局切换到“静默错误”（实测陷阱：同 run 两个 epoch 拿到不同值、零告警）。
 *
 * 判据两级：journal 内摘要（expectedSha256，随事件同事件落盘——与 spill 文件同源持久，
 * 是权威判据）优先；调用方未携带（历史 journal 无摘要字段）时回落旁文件 .sha256
 * （历史行为，保留兼容已存在的旧 run）。旁文件在新写入下仅作诊断（权威在 journal）。
 *
 * 前置检查同 journal：非普通文件直接报错（FIFO open 会永久阻塞）。
 */
export function readSpillResult(spillRef: string, artifactsDir?: string, expectedSha256?: string): SpillReadResult {
  const filePath = resolveSpillRef(spillRef, artifactsDir);
  const raw = readRegularFileText(filePath, "spill result");
  const actual = sha256Of(raw);
  if (expectedSha256 !== undefined) {
    if (expectedSha256 !== actual) {
      throw new JournalCorruptedError(
        storageFaultMessage(
          `spill integrity mismatch for ${filePath}: journal recorded ${expectedSha256.slice(0, SHA256_DISPLAY_CHARS)}…, actual ${actual.slice(0, SHA256_DISPLAY_CHARS)}…`,
          "nothing was replayed — a rewritten replay basis would silently change what the replayed script computes",
          `restore the spill file from a backup taken together with its journal, or abort this run and start a new one`,
        ),
      );
    }
  } else {
    const digestPath = spillDigestPath(filePath);
    if (!existsSync(digestPath)) {
      throw new JournalCorruptedError(
        storageFaultMessage(
          `spill integrity record missing: ${digestPath}`,
          "nothing was replayed and the spill file was left untouched (an unverifiable replay basis is never adopted silently)",
          "restore the .sha256 file from the same backup as the spill file, or abort this run and start a new one",
        ),
      );
    }
    const recorded = readRegularFileText(digestPath, "spill result").trim();
    if (recorded !== actual) {
      throw new JournalCorruptedError(
        storageFaultMessage(
          `spill integrity mismatch for ${filePath}: recorded ${recorded.slice(0, SHA256_DISPLAY_CHARS)}…, actual ${actual.slice(0, SHA256_DISPLAY_CHARS)}…`,
          "nothing was replayed — a rewritten replay basis would silently change what the replayed script computes",
          `restore the spill file and its .sha256 from a backup taken together, or abort this run and start a new one`,
        ),
      );
    }
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (err) {
    throw new JournalCorruptedError(
      storageFaultMessage(
        `spill content is not valid JSON (${String(err)}): ${filePath}`,
        "nothing was replayed and the file was left untouched",
        "restore the spill file from a backup, or abort this run and start a new one",
      ),
    );
  }
  return { value, sha256: actual };
}
