/**
 * 真单文件 journal 存储层（workflow-redesign trunk，api.md「原子性、锁、旧格式」节）。
 *
 * - 单写者串行追加：每 run 一个进程内串行队列，按序分配 seq，appendFileSync 单行 +
 *   '\n' 原子落盘（并发步骤落定不产生交错行）。
 * - EOF 撕裂尾自愈 vs 中段损坏硬拒：打开读取时最后一行不以 \n 结尾且 JSON.parse 失败
 *  （SIGKILL 半行写入）→ 截断到最后一个 \n（完整前缀零损失）；非末尾行解析失败 /
 *   首帧 run.created 缺失 / 相邻有效行 seq !== prevSeq + 1 → stream_corrupted 硬拒
 *   零写入（不修改文件、不损原态）。
 * - 路径单源：runs 目录经 getSessionWorkflowRunsDir（@taiji/shared/session-store-paths，
 *   sid 过 isPiSessionId 同域校验防穿越）。
 */

import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, ftruncateSync } from "node:fs";
import { dirname, join } from "node:path";
import { getSessionWorkflowRunsDir } from "@taiji/shared/session-store-paths";
import { resolveSessionStoreBase } from "../../execution/assembly/store-base.ts";
import { JournalCorruptedError, type WorkflowRunEvent } from "../domain/types.ts";

/** 事件信封版本（写侧唯一来源）。 */
const ENVELOPE_VERSION = 1 as const;

/** 单条步骤/终局结果溢出阈值（128 KiB；api.md RESULT_SPILL_THRESHOLD_BYTES）。 */
export const RESULT_SPILL_THRESHOLD_BYTES = 131_072;

// ── 路径推导（唯一入口；禁止在消费方手拼路径）────────────────────────────────

/** run journal 文件绝对路径（`<dataDir>/ext-sessions/<rootSid>/workflow/runs/<runId>.jsonl`）。 */
export function workflowRunJournalPath(rootSessionId: string, runId: string, dataDir?: string): string {
	return join(getSessionWorkflowRunsDir(rootSessionId, resolveSessionStoreBase(dataDir)), `${runId}.jsonl`);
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

	/** 当前下一 seq（resume 前置校验 / pending 构造读）。 */
	get pendingSeq(): number {
		return this.nextSeq;
	}

	/**
	 * 追加一条事件（内部完成 seq/ts 分配、单行序列化、串行落盘）。
	 * resolve 值 = 已落盘的完整信封（内存视图增量折叠与磁盘同源，禁止第二套 ts/seq）。
	 */
	append(event: PendingEvent): Promise<WorkflowRunEvent> {
		if (this.closed) {
			return Promise.reject(new Error(`journal writer closed: ${this.filePath}`));
		}
		const seq = this.nextSeq++;
		const ts = Date.now();
		const envelope = { v: ENVELOPE_VERSION, seq, ts, ...event } as WorkflowRunEvent;
		const line = `${JSON.stringify(envelope)}\n`;
		const run = this.chain.then(() => {
			mkdirSync(dirname(this.filePath), { recursive: true });
			appendFileSync(this.filePath, line, { encoding: "utf8" });
		});
		// 链条吸收失败（后续事件仍按序尝试；调用方经自身 run 得知失败）。
		this.chain = run.catch(() => undefined);
		return run.then(() => envelope);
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

// ── 读取与自愈（读侧唯一入口；resume / status / 对账共用）────────────────────

/**
 * 严格读取事件流：EOF 无换行撕裂尾截断自愈（原地截断文件，完整前缀零损失）；
 * 中段损坏 / seq 断档 / 首帧缺失 → JournalCorruptedError（零写入）。
 *
 * @returns 全部有效事件（按 seq 升序）
 */
export function readJournalEvents(filePath: string): WorkflowRunEvent[] {
	if (!existsSync(filePath)) {
		throw new JournalCorruptedError(`journal file missing: ${filePath}`);
	}
	const raw = readFileSync(filePath, "utf8");
	const lines = raw.split("\n");
	// 末段：split 后最后一段是末行之后的内容。文件以 \n 结尾时末段 = ""。
	const lastSegment = lines[lines.length - 1];
	const tornTail = lastSegment !== "";
	if (tornTail) {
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
			// 完整 JSON 但缺 \n：语义完整，接受该行（下次写入续接时先补 \n）。
			// 为保持「追加恒从行首开始」的写侧不变量，此处同样截断重排——见下方
			// normalizeMissingFinalNewline。
			normalizeMissingFinalNewline(filePath, raw);
		}
	}

	const events: WorkflowRunEvent[] = [];
	let prevSeq = 0;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i].trim();
		if (line === "") continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch (err) {
			const isLast = i === lines.length - 1 || (i === lines.length - 2 && lines[lines.length - 1] === "");
			if (isLast) {
				// 不可达（撕裂尾已在上方自愈）；防御性归一为硬拒。
				throw new JournalCorruptedError(`torn tail parse failed: ${String(err)}`);
			}
			throw new JournalCorruptedError(`line ${i + 1} is not valid JSON (mid-stream corruption; file left untouched)`);
		}
		const event = asWorkflowEvent(parsed);
		if (event === undefined) {
			throw new JournalCorruptedError(`line ${i + 1} is not a v1 workflow event envelope`);
		}
		if (event.seq !== prevSeq + 1) {
			throw new JournalCorruptedError(
				`seq gap at line ${i + 1}: expected ${prevSeq + 1}, got ${event.seq}`,
			);
		}
		if (events.length === 0 && event.type !== "run.created") {
			throw new JournalCorruptedError(`first frame must be run.created, got ${event.type}`);
		}
		prevSeq = event.seq;
		events.push(event);
	}
	if (events.length === 0) {
		throw new JournalCorruptedError("no valid events (missing first frame run.created)");
	}
	return events;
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
	return parsed as WorkflowRunEvent;
}

// ── 溢出（spill）─────────────────────────────────────────────────────────────

/** 溢出文件名（`wf-<runId>-<part>.json`；part 由调用方按 run 内计数传入）。 */
export function spillFilePath(artifactsDir: string, runId: string, part: number): string {
	return join(artifactsDir, `wf-${runId}-${part}.json`);
}

/**
 * 结果溢出判定与落盘：>128 KiB 原子写 artifacts/（tmp+rename），事件流只留
 * spillRef 相对指针与 ≤200 字预览；≤ 阈值返回 undefined（内联）。
 */
export function maybeSpill(
	value: unknown,
	artifactsDir: string,
	runId: string,
	part: number,
	writeAtomic: (path: string, content: string) => void,
): { spillRef: string; preview: string } | undefined {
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
	mkdirSync(artifactsDir, { recursive: true });
	writeAtomic(target, `${serialized}\n`);
	return { spillRef: target, preview: serialized.slice(0, 200) };
}
