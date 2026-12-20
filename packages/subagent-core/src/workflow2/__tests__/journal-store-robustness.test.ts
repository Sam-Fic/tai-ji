// journal-store-robustness.test.ts — 存储读前置（特殊文件不挂死）/ 权限位 / spill 完整性判据。
//
// 真文件系统 + 真子进程协作测试（FIFO 用例必须子进程：阻塞在 readFileSync 的挂死无法被
// vitest 超时中断，会把整个 worker 挂住）→ 集成池
// （TAIJI_TEST_INTEGRATION=1 真跑；登记表 test-guard/integration-fs-pool.json）。

import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { writeAtomicFileSync } from "../../shared/atomic-write.ts";
import { JournalCorruptedError } from "../domain/types.ts";
import {
	maybeSpill,
	readJournalEvents,
	readSpillResult,
	spillDigestPath,
	workflowRunJournalPath,
} from "../storage/journal-store.ts";
import { Workflow2Error } from "../engine/errors.ts";
import { JournalWriter } from "../storage/journal-store.ts";
import { INTEGRATION_TESTS_ENABLED, INTEGRATION_TESTS_SKIP_REASON } from "../../../../../test-guard/integration-gate.ts";

const INTEGRATION_DESCRIBE_SUFFIX = INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : "";

const ROOT_SID = "0f0e0d0c-0b0a-0908-0706-050403020100";
const RUN_ID = "wf2-1700000000000-000000000000";
const IS_ROOT = typeof process.getuid === "function" && process.getuid() === 0;

let dir: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "wf2-store-robust-"));
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

function firstFrameLine(): string {
	return JSON.stringify({
		v: 1, seq: 1, ts: 1700000000000, type: "run.created",
		runId: RUN_ID, mainSessionId: ROOT_SID, workflowName: "demo",
		displayScriptPath: "/tmp/demo.js", scriptSource: 'log("x");', args: {},
	});
}

/**
 * 子进程探针：在隔离子进程里执行 `body`（已 import 目标模块）。
 *
 * 存在的唯一理由 = FIFO 用例。`readFileSync` 在无写端 FIFO 上是不可中断的同步阻塞，
 * 放在 vitest worker 里会把整个 worker 挂住（超时机制也救不了），必须隔离到子进程。
 * 子进程带最小的 TS 后缀解析钩子：journal-store 的传递依赖链里有 extensionless 的
 * `./define` 形态 import，原生 strip-types 解析不了（与全仓探针同一手法）。
 */
function runInChild(body: string, arg: string): { status: number | null; stdout: string; stderr: string } {
	const childPath = join(dir, "read-child.mts");
	const hook = [
		"import { existsSync } from 'node:fs';",
		"import { fileURLToPath, pathToFileURL } from 'node:url';",
		"export async function resolve(s, c, n) {",
		"  if ((s.startsWith('./') || s.startsWith('../')) && c.parentURL !== undefined) {",
		"    if (!/\\.[a-z]+$/.test(s)) { const t = fileURLToPath(new URL(s, c.parentURL)) + '.ts'; if (existsSync(t)) return n(pathToFileURL(t).href, c); }",
		"    else if (s.endsWith('.js')) { const b = fileURLToPath(new URL(s, c.parentURL)); const t = b.slice(0, -3) + '.ts'; if (existsSync(t) && !existsSync(b)) return n(pathToFileURL(t).href, c); }",
		"  }",
		"  return n(s, c);",
		"}",
	].join("\n");
	writeFileSync(
		childPath,
		[
			`import { register } from "node:module";`,
			`register("data:text/javascript," + encodeURIComponent(${JSON.stringify(hook)}));`,
			`const mod = await import(${JSON.stringify(import.meta.resolve("../storage/journal-store.ts"))});`,
			body,
			"",
		].join("\n"),
		"utf8",
	);
	const child = spawnSync(process.execPath, [childPath, arg], { encoding: "utf8", timeout: 20_000 });
	return { status: child.status, stdout: child.stdout ?? "", stderr: child.stderr ?? "" };
}

/** 读路径探针体：返回码 0 = 抛出（预期），2 = 未抛（说明挂死被绕过了）。 */
function readProbeBody(fnName: "readJournalEvents" | "readSpillResult" | "readJournalText"): string {
	return [
		`try { mod.${fnName}(process.argv[2]); console.log("RETURNED"); process.exit(2); }`,
		`catch (err) { console.log("THREW " + String(err.code) + " " + String(err.message)); process.exit(0); }`,
	].join("\n");
}

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(`读前置：特殊文件不挂死（FIFO/directory）${INTEGRATION_DESCRIBE_SUFFIX}`, () => {
	it("journal 路径被替换成 FIFO → 三段式错误，不永久阻塞", () => {
		const path = workflowRunJournalPath(ROOT_SID, RUN_ID, dir);
		mkdirSync(join(path, ".."), { recursive: true });
		execFileSync("mkfifo", [path]);
		const child = runInChild(readProbeBody("readJournalEvents"), path);
		expect(child.status).toBe(0);
		expect(child.stdout).toContain("THREW stream_corrupted");
		expect(child.stdout).toContain("not a regular file (FIFO)");
		expect(child.stdout).toContain("Recovery:");
	});

	it("只读入口 readJournalText 同一前置：journal 路径被替换成 FIFO → 三段式错误，不永久阻塞", () => {
		const path = workflowRunJournalPath(ROOT_SID, RUN_ID, dir);
		mkdirSync(join(path, ".."), { recursive: true });
		execFileSync("mkfifo", [path]);
		const child = runInChild(readProbeBody("readJournalText"), path);
		expect(child.status).toBe(0);
		expect(child.stdout).toContain("THREW stream_corrupted");
		expect(child.stdout).toContain("not a regular file (FIFO)");
		expect(child.stdout).toContain("Recovery:");
	});

	it("journal 路径是目录（占位）→ 三段式错误（EISDIR 不逃出领域层）", () => {
		const path = workflowRunJournalPath(ROOT_SID, RUN_ID, dir);
		mkdirSync(path, { recursive: true });
		expect(() => readJournalEvents(path)).toThrow(/not a regular file \(directory\)/);
		expect(() => readJournalEvents(path)).toThrow(/Recovery:/);
	});

	it.skipIf(IS_ROOT)("权限不足（EACCES）→ data_dir_unhealthy 领域错误（含恢复动作）", () => {
		const path = workflowRunJournalPath(ROOT_SID, RUN_ID, dir);
		mkdirSync(join(path, ".."), { recursive: true });
		writeFileSync(path, `${firstFrameLine()}\n`, "utf8");
		chmodSync(path, 0o000);
		let thrown: unknown;
		try {
			readJournalEvents(path);
		} catch (err) {
			thrown = err;
		} finally {
			chmodSync(path, 0o600);
		}
		expect(thrown).toBeInstanceOf(Workflow2Error);
		expect((thrown as Workflow2Error).code).toBe("data_dir_unhealthy");
		expect((thrown as Error).message).toContain("Recovery:");
	});
});

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(`权限位：文件 0o600 / 目录 0o700${INTEGRATION_DESCRIBE_SUFFIX}`, () => {
	it("journal 文件 0o600、runs 目录 0o700（不跟 umask 放宽）", async () => {
		const path = workflowRunJournalPath(ROOT_SID, RUN_ID, dir);
		const writer = new JournalWriter(path, 1);
		await writer.append({ type: "run.logged", level: "log", message: "m" } as never);
		expect(statSync(path).mode & 0o777).toBe(0o600);
		expect(statSync(dirname(path)).mode & 0o777).toBe(0o700);
	});

	it("spill 文件与其完整性判据 0o600、artifacts 目录 0o700", () => {
		const artifactsDir = join(dir, "artifacts");
		const spill = maybeSpill("Z".repeat(140_000), artifactsDir, RUN_ID, 1, (p, c) => writeAtomicFileSync(p, c, { encoding: "utf8" }));
		expect(spill).toBeDefined();
		const spillPath = join(artifactsDir, spill?.spillRef as string);
		expect(statSync(spillPath).mode & 0o777).toBe(0o600);
		expect(statSync(spillDigestPath(spillPath)).mode & 0o777).toBe(0o600);
		expect(statSync(artifactsDir).mode & 0o777).toBe(0o700);
	});
});

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(`spill 完整性：写入记录摘要、回放校验${INTEGRATION_DESCRIBE_SUFFIX}`, () => {
	const bigValue = { payload: "A".repeat(140_000), token: "sk-live-AAAAAAAAAAAAAAAAAAAAAAAAAAAA" };

	it("写入即记录摘要，读取通过校验并还原原值", () => {
		const artifactsDir = join(dir, "artifacts");
		const spill = maybeSpill(bigValue, artifactsDir, RUN_ID, 1, (p, c) => writeAtomicFileSync(p, c, { encoding: "utf8" }));
		expect(spill).toBeDefined();
		const ref = spill?.spillRef as string;
		expect(readFileSync(join(artifactsDir, spillDigestPath(ref)), "utf8").trim()).toBe(spill?.sha256);
		expect(readSpillResult(ref, artifactsDir).value).toEqual(bigValue);
	});

	it("spill 内容被改写（摘要未同步）→ 完整性失配硬拒（禁止静默采用）", () => {
		const artifactsDir = join(dir, "artifacts");
		const spill = maybeSpill(bigValue, artifactsDir, RUN_ID, 1, (p, c) => writeAtomicFileSync(p, c, { encoding: "utf8" }));
		const ref = spill?.spillRef as string;
		writeFileSync(join(artifactsDir, ref), `${JSON.stringify({ payload: "TAMPERED" })}\n`, "utf8");
		expect(() => readSpillResult(ref, artifactsDir)).toThrow(/integrity mismatch/);
		expect(() => readSpillResult(ref, artifactsDir)).toThrow(/Recovery:/);
	});

	it("摘要判据缺失（无 journal 摘要的历史形态回落旁文件）→ 显式拒绝（不可校验的依据不采用）", () => {
		const artifactsDir = join(dir, "artifacts");
		const spill = maybeSpill(bigValue, artifactsDir, RUN_ID, 1, (p, c) => writeAtomicFileSync(p, c, { encoding: "utf8" }));
		const ref = spill?.spillRef as string;
		rmSync(join(artifactsDir, spillDigestPath(ref)));
		expect(() => readSpillResult(ref, artifactsDir)).toThrow(/integrity record missing/);
	});

	it("journal 内摘要是权威判据：旁文件缺失仍可校验；失配硬拒不采信旁文件", () => {
		const artifactsDir = join(dir, "artifacts");
		const spill = maybeSpill(bigValue, artifactsDir, RUN_ID, 1, (p, c) => writeAtomicFileSync(p, c, { encoding: "utf8" }));
		const ref = spill?.spillRef as string;
		// 旁文件 .sha256 缺失（诊断降级可选）：journal 摘要随事件同源持久，单独可校验
		rmSync(join(artifactsDir, spillDigestPath(ref)));
		expect(readSpillResult(ref, artifactsDir, spill?.sha256).value).toEqual(bigValue);
		// journal 摘要与内容不符 → 硬拒（旁文件存在且匹配也不采信——权威在 journal）
		writeFileSync(join(artifactsDir, spillDigestPath(ref)), `${spill?.sha256}\n`, "utf8");
		expect(() => readSpillResult(ref, artifactsDir, "f".repeat(64))).toThrow(/integrity mismatch/);
	});

	it("spill 路径被替换成 FIFO → 三段式错误，不永久阻塞", () => {
		const artifactsDir = join(dir, "artifacts");
		const spill = maybeSpill(bigValue, artifactsDir, RUN_ID, 1, (p, c) => writeAtomicFileSync(p, c, { encoding: "utf8" }));
		const spillPath = join(artifactsDir, spill?.spillRef as string);
		rmSync(spillPath);
		execFileSync("mkfifo", [spillPath]);
		const child = runInChild(readProbeBody("readSpillResult"), spillPath);
		expect(child.status).toBe(0);
		expect(child.stdout).toContain("not a regular file (FIFO)");
	});

	it("回显面 preview 脱敏、磁盘 spill 保留原文（取证源）", () => {
		const artifactsDir = join(dir, "artifacts");
		const spill = maybeSpill(
			{ token: "sk-live-BBBBBBBBBBBBBBBBBBBBBBBBBBBB", payload: "P".repeat(140_000) },
			artifactsDir,
			RUN_ID,
			1,
			(p, c) => writeAtomicFileSync(p, c, { encoding: "utf8" }),
		);
		expect(spill?.preview).not.toContain("sk-live-BBBB");
		expect(readFileSync(join(dir, "artifacts", spill?.spillRef as string), "utf8")).toContain("sk-live-BBBB");
	});
});

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(`缺失文件的三段式回执${INTEGRATION_DESCRIBE_SUFFIX}`, () => {
	it("journal 缺失 → 现象 + 未做什么 + Recovery", () => {
		const path = workflowRunJournalPath(ROOT_SID, RUN_ID, dir);
		let thrown: unknown;
		try {
			readJournalEvents(path);
		} catch (err) {
			thrown = err;
		}
		expect(thrown).toBeInstanceOf(JournalCorruptedError);
		expect((thrown as Error).message).toContain("journal file missing");
		expect((thrown as Error).message).toContain("Recovery:");
		expect(existsSync(path)).toBe(false);
	});
});

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(`JournalWriter 故障不消费 seq（BL-MF1 回归锚）${INTEGRATION_DESCRIBE_SUFFIX}`, () => {
	it.skipIf(IS_ROOT)("写盘失败（EACCES）→ data_dir_unhealthy；seq 回退，恢复后续用同一 seq（无断档）", async () => {
		const path = workflowRunJournalPath(ROOT_SID, RUN_ID, dir);
		const writer = new JournalWriter(path, 1);
		await writer.append({ type: "run.created", runId: RUN_ID, mainSessionId: ROOT_SID, workflowName: "demo", displayScriptPath: "/tmp/demo.js", scriptSource: 'log("x");', args: {} } as never);
		chmodSync(path, 0o444);
		let thrown: unknown;
		try {
			await writer.append({ type: "run.logged", level: "log", message: "blocked" } as never);
		} catch (err) {
			thrown = err;
		} finally {
			chmodSync(path, 0o600);
		}
		expect(thrown).toBeInstanceOf(Workflow2Error);
		expect((thrown as Workflow2Error).code).toBe("data_dir_unhealthy");
		// 磁盘上仍只有 seq 1（失败尝试零落盘）；恢复后下一事件续用 seq 2，无断档
		expect(readJournalEvents(path).map((e) => e.seq)).toEqual([1]);
		const envelope = await writer.append({ type: "run.logged", level: "log", message: "after" } as never);
		expect(envelope.seq).toBe(2);
		expect(readJournalEvents(path).map((e) => e.seq)).toEqual([1, 2]);
		await writer.flush();
		writer.close();
	});

	it("序列化失败（BigInt 载荷）→ event_not_serializable；零落盘；后续事件续用同一 seq（无断档）", async () => {
		const path = workflowRunJournalPath(ROOT_SID, RUN_ID, dir);
		const writer = new JournalWriter(path, 1);
		let thrown: unknown;
		try {
			await writer.append({ type: "run.logged", level: "log", message: { big: 1n } } as never);
		} catch (err) {
			thrown = err;
		}
		expect(thrown).toBeInstanceOf(Workflow2Error);
		expect((thrown as Workflow2Error).code).toBe("event_not_serializable");
		// 序列化失败不建目录不落文件：下一事件从 seq 1 起（首事件 run.created），磁盘无断档
		expect(existsSync(path)).toBe(false);
		await writer.append({ type: "run.created", runId: RUN_ID, mainSessionId: ROOT_SID, workflowName: "demo", displayScriptPath: "/tmp/demo.js", scriptSource: 'log("x");', args: {} } as never);
		expect(readJournalEvents(path).map((e) => e.seq)).toEqual([1]);
		await writer.flush();
		writer.close();
	});
});
