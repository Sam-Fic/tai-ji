// event-tail-fifo.test.ts — readEventTail 常规文件前置：FIFO 不挂死。
//
// 真文件系统 + 真子进程协作测试（FIFO 用例必须子进程：readFileSync 在无写端 FIFO 上
// 的挂死无法被 vitest 超时中断，会把整个 worker 挂住）→ 集成池
// （TAIJI_TEST_INTEGRATION=1 真跑；登记表 test-guard/integration-fs-pool.json）。
//
// 被测前置 = shared/regular-file.ts 的 openRegularFileSync（O_NONBLOCK open + 同 fd
// fstat，与 journal-store 存储读面同一原语）。事故形态：已记偏移（offset>0）后
// journal 被替换成同名 FIFO → 旧行为走入 truncated 全量重读臂 → readFileSync 永久
// 阻塞；ADR-0190 无看门狗，修复后按「不可作为事件流」缺省家族降级（空流 + 偏移归零）。

import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { INTEGRATION_TESTS_ENABLED, INTEGRATION_TESTS_SKIP_REASON } from "../../../../../test-guard/integration-gate.ts";

const INTEGRATION_DESCRIBE_SUFFIX = INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : "";

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(`readEventTail 常规文件前置：FIFO 不挂死${INTEGRATION_DESCRIBE_SUFFIX}`, () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "event-tail-fifo-"));
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
	});

	/** 子进程探针（同 journal-store-robustness 手法）：隔离子进程里续读，返回码 0 =
	 *  正常返回（stdout 携带 chunk JSON），null = 20s 超时被杀（挂死回归信号）。
	 *  event-tail 传递依赖链全部带显式 .ts 后缀，无需 strip-types resolve hook。 */
	function probeTailInChild(fifoPath: string, offset: number): { status: number | null; stdout: string } {
		const childPath = join(dir, "tail-child.mts");
		const body = [
			`const mod = await import(${JSON.stringify(import.meta.resolve("../persistence/event-tail.ts"))});`,
			"try {",
			"  const chunk = mod.readEventTail(process.argv[2], process.argv[3], (line) => { try { return JSON.parse(line); } catch { return undefined; } });",
			'  console.log("CHUNK " + JSON.stringify(chunk));',
			"  process.exit(0);",
			"} catch (err) {",
			'  console.log("THREW " + String(err));',
			"  process.exit(3);",
			"}",
			"",
		].join("\n");
		writeFileSync(childPath, body, "utf8");
		const child = spawnSync(process.execPath, [childPath, fifoPath, String(offset)], { encoding: "utf8", timeout: 20_000 });
		return { status: child.status, stdout: child.stdout ?? "" };
	}

	it("已记偏移后 journal 被替换成 FIFO → 空流缺省（偏移归零），不永久阻塞", () => {
		const filePath = join(dir, "run.jsonl");
		writeFileSync(filePath, `${JSON.stringify({ type: "x" })}\n${JSON.stringify({ type: "y" })}\n`, "utf8");
		// 复现事故形态：游标已推进（offset > 0），journal 随后被替换成同名 FIFO——
		// 旧行为在此走入 truncated 全量重读臂 → readFileSync 无写端 FIFO 永久阻塞。
		rmSync(filePath);
		execFileSync("mkfifo", [filePath]);
		const child = probeTailInChild(filePath, 4096);
		expect(child.status).toBe(0);
		expect(child.stdout).toContain("CHUNK");
		expect(JSON.parse(child.stdout.slice("CHUNK ".length))).toEqual({
			events: [],
			nextOffset: 0,
			skippedLines: 0,
			truncated: false,
		});
	});
});
