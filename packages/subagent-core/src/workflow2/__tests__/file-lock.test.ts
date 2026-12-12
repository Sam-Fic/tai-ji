// file-lock.test.ts — 跨进程目录锁契约（并发互斥 / 属主死亡接管）。
//
// 真文件系统 + 真子进程协作测试（mkdtemp 自建自清；spawnSync 两进程）→ 集成池
// （TAIJI_TEST_INTEGRATION=1 真跑；登记表 test-guard/integration-fs-pool.json）。
// 子进程经 node 原生 type stripping（Node ≥23.6 默认开启）直载 file-lock.ts 源码。

import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { INTEGRATION_TESTS_ENABLED, INTEGRATION_TESTS_SKIP_REASON } from "../../../../../test-guard/integration-gate.ts";

const INTEGRATION_DESCRIBE_SUFFIX = INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : "";

import { acquireLock, acquireLockSync } from "../../shared/file-lock.ts";

let dir: string;
let lockFixture: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "wf2-filelock-"));
	// 子进程 fixture：直载真实 file-lock.ts（零副本第二实现）；hold = 持锁驻留，try = 单次试探。
	lockFixture = join(dir, "lock-fixture.mts");
	writeFileSync(
		lockFixture,
		[
			`import { acquireLockSync } from "${import.meta.resolve("../../shared/file-lock.ts")}";`,
			"const lockPath = process.argv[2];",
			"const mode = process.argv[3];",
			"if (mode === 'hold') {",
			"  acquireLockSync(lockPath);",
			"  console.log('HELD');",
			"  setInterval(() => {}, 60_000);",
			"} else {",
			"  try { acquireLockSync(lockPath); process.exit(0); }",
			"  catch (err) { process.exit(err && err.code === 'ELOCKED' ? 10 : 1); }",
			"}",
			"",
		].join("\n"),
		"utf8",
	);
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

describe("acquireLockSync / acquireLock：互斥与释放", () => {
	it("同进程二次获取同锁 → ELOCKED；释放后可重取（幂等 release）", async () => {
		const lockPath = join(dir, "job.jsonl");
		const release = await acquireLock(lockPath);
		expect(() => acquireLockSync(lockPath)).toThrow(/already being held/);
		try {
			acquireLockSync(lockPath);
			expect.unreachable("second acquire must throw");
		} catch (err) {
			expect((err as NodeJS.ErrnoException).code).toBe("ELOCKED");
		}
		await release();
		// 幂等：重复 release 不抛
		await release();
		// 锁目录已清（稳态 0 锁文件）
		expect(existsSync(`${lockPath}.lock`)).toBe(false);

		const release2 = await acquireLock(lockPath);
		await release2();
		expect(existsSync(`${lockPath}.lock`)).toBe(false);
	});

	it("锁目录含属主记录 owner.json（pid 必填）", async () => {
		const lockPath = join(dir, "with-owner.jsonl");
		const release = await acquireLock(lockPath);
		try {
			const owner = JSON.parse(readFileSync(join(`${lockPath}.lock`, "owner.json"), "utf8")) as { pid: number };
			expect(owner.pid).toBe(process.pid);
		} finally {
			await release();
		}
	});
});

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
  `跨进程互斥（spawnSync 两进程）${INTEGRATION_DESCRIBE_SUFFIX}`,
  () => {
	it("进程 A 持锁时进程 B 获取 → ELOCKED（exit 10）", async () => {
		const lockPath = join(dir, "cross.jsonl");
		const holder = spawnSync("node", [lockFixture, lockPath, "try"], { encoding: "utf8", timeout: 30_000 });
		expect(holder.status).toBe(0); // 无竞争时子进程可获取

		const release = await acquireLock(lockPath);
		try {
			const contender = spawnSync("node", [lockFixture, lockPath, "try"], { encoding: "utf8", timeout: 30_000 });
			expect(contender.status).toBe(10);
		} finally {
			await release();
		}
		const afterRelease = spawnSync("node", [lockFixture, lockPath, "try"], { encoding: "utf8", timeout: 30_000 });
		expect(afterRelease.status).toBe(0);
	});
});

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
  `属主死亡接管（kill -9，零时间窗）${INTEGRATION_DESCRIBE_SUFFIX}`,
  () => {
	it("属主被 SIGKILL 后残留锁由下一次 acquire 按属主死亡事实原地接管", { timeout: 60_000 }, async () => {
		const lockPath = join(dir, "orphan.jsonl");
		const lockDir = `${lockPath}.lock`;
		expect(existsSync(lockDir)).toBe(false);

		// 条件轮询等待子进程持锁（禁盲 sleep）
		const holder: ChildProcessWithoutNullStreams = spawn("node", [lockFixture, lockPath, "hold"], { stdio: "pipe" });
		const child = holder;
		try {
			const deadline = Date.now() + 30_000;
			while (!existsSync(lockDir) && Date.now() < deadline) {
				await new Promise((r) => setTimeout(r, 20));
			}
			expect(existsSync(lockDir)).toBe(true);
			const heldDeadline = Date.now() + 30_000;
			while (child.stdout && !child.stdout.read() && Date.now() < heldDeadline) {
				await new Promise((r) => setTimeout(r, 20));
			}

			// SIGKILL：无 exit 钩子、无释放——残留锁 + 死属主记录
			child.kill("SIGKILL");
			// signal 退出的子进程 exitCode 恒 null、signalCode = 'SIGKILL'（spawn-probe 实测）；
			// 退出判定以 exit 事件 / signalCode 双锚，不以 exitCode 非空为准。
			const exitDeadline = Date.now() + 30_000;
			let exitSignal: string | null = null;
			let exitCode: number | null = null;
			while (exitSignal === null && exitCode === null && Date.now() < exitDeadline) {
				await new Promise((r) => setTimeout(r, 20));
				exitSignal = child.signalCode;
				exitCode = child.exitCode;
			}
			expect(exitSignal === "SIGKILL" || (exitCode !== null && exitCode < 0)).toBe(true);
			expect(existsSync(lockDir)).toBe(true); // 残留锁在盘

			// 接管：属主 pid 已死（确定性事实）→ 原地接管成功
			const release = await acquireLock(lockPath);
			const owner = JSON.parse(readFileSync(join(lockDir, "owner.json"), "utf8")) as { pid: number };
			expect(owner.pid).toBe(process.pid);
			await release();
			expect(existsSync(lockDir)).toBe(false);
		} finally {
			if (child.exitCode === null) child.kill("SIGKILL");
		}
	});

	it("属主活着但 start time 不匹配（pid 复用形态）→ 判死接管", async () => {
		const lockPath = join(dir, "reused-pid.jsonl");
		const lockDir = `${lockPath}.lock`;
		mkdirSync(lockDir, { recursive: true });
		// 伪造属主记录：pid = 本进程（活着），start time = 不匹配的历史值
		writeFileSync(join(lockDir, "owner.json"), `${JSON.stringify({ pid: process.pid, pidStartTimeSec: 1 })}\n`, "utf8");
		const release = await acquireLock(lockPath);
		const owner = JSON.parse(readFileSync(join(lockDir, "owner.json"), "utf8")) as { pid: number; pidStartTimeSec?: number };
		expect(owner.pid).toBe(process.pid);
		expect(owner.pidStartTimeSec).not.toBe(1);
		await release();
	});

	it("属主记录损坏 → 保守 ELOCKED 不动残留锁", async () => {
		const lockPath = join(dir, "corrupt-owner.jsonl");
		const lockDir = `${lockPath}.lock`;
		mkdirSync(lockDir, { recursive: true });
		writeFileSync(join(lockDir, "owner.json"), "not-json{{", "utf8");
		expect(() => acquireLockSync(lockPath)).toThrow(/already being held/);
		expect(existsSync(lockDir)).toBe(true); // 残留未被动
	});
});
