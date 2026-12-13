// file-lock.test.ts — 跨进程目录锁契约（一步原子建立 / 并发互斥 / 属主死亡接管 / 残锁清扫）。
//
// 真文件系统 + 真子进程协作测试（mkdtemp 自建自清；spawn 两进程以上）→ 集成池
// （TAIJI_TEST_INTEGRATION=1 真跑；登记表 test-guard/integration-fs-pool.json）。
// 子进程经 node 原生 type stripping（Node ≥23.6 默认开启）直载 file-lock.ts 源码。
//
// 被验证的不变式：锁目录存在 ⇔ 目录内属主记录已就位。测试里的「残锁」fixture 都是
// 旧协议（mkdir + 后写 owner）或外部手工留下的形态；新协议自己只会留下暂存目录残留。

import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { INTEGRATION_TESTS_ENABLED, INTEGRATION_TESTS_SKIP_REASON } from "../../../../../test-guard/integration-gate.ts";

const INTEGRATION_DESCRIBE_SUFFIX = INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : "";

import { acquireLock, acquireLockSync } from "../../shared/file-lock.ts";

/**
 * 确定性死亡事实用的 pid：高于 macOS pid_max（99998）→ kill(pid,0) 恒 ESRCH。
 * 不用「spawn 一个进程再杀掉」的形态——那要赌 pid 不被复用，而这个数不可能存在。
 */
const DEAD_PID = 999_999;

let dir: string;
let lockFixture: string;

/** 条件轮询（测试基建等待语义，非产品时间窗）：谓词成立即返回。 */
async function waitUntil(predicate: () => boolean, timeoutMs: number): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error("waitUntil timeout");
		await new Promise((r) => setTimeout(r, 20));
	}
}

function readOwner(lockDir: string): { pid: number; pidStartTimeSec?: number; token?: string } {
	return JSON.parse(readFileSync(join(lockDir, "owner.json"), "utf8")) as {
		pid: number;
		pidStartTimeSec?: number;
		token?: string;
	};
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "wf2-filelock-"));
	// 子进程 fixture：直载真实 file-lock.ts（零副本第二实现）。
	// mode: hold / try / race（race 额外收 barrier、signal、stop 三个路径参数）。
	lockFixture = join(dir, "lock-fixture.mts");
	writeFileSync(
		lockFixture,
		[
			`import { existsSync, writeFileSync } from "node:fs";`,
			`import { acquireLockSync } from "${import.meta.resolve("../../shared/file-lock.ts")}";`,
			"const lockPath = process.argv[2];",
			"const mode = process.argv[3];",
			"if (mode === 'hold') {",
			"  acquireLockSync(lockPath);",
			"  console.log('HELD');",
			"  setInterval(() => {}, 60_000);",
			"} else if (mode === 'race') {",
			"  const barrier = process.argv[4];",
			"  const signal = process.argv[5];",
			"  const stop = process.argv[6];",
			"  while (!existsSync(barrier)) { /* spin：所有竞争者同一瞬间起跑 */ }",
			"  try {",
			"    const release = acquireLockSync(lockPath);",
			"    writeFileSync(signal, 'HELD');",
			"    while (!existsSync(stop)) { /* spin：等到所有竞争者的结论都落盘 */ }",
			"    release();",
			"    process.exit(0);",
			"  } catch (err) {",
			"    if (err && err.code === 'ELOCKED') { writeFileSync(signal, 'DENIED'); process.exit(10); }",
			"    writeFileSync(signal, 'ERROR ' + (err && err.message));",
			"    process.exit(1);",
			"  }",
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

	it("锁目录含属主记录 owner.json（pid + token），且不残留暂存目录", async () => {
		const lockPath = join(dir, "with-owner.jsonl");
		const lockDir = `${lockPath}.lock`;
		const release = await acquireLock(lockPath);
		try {
			const owner = readOwner(lockDir);
			expect(owner.pid).toBe(process.pid);
			expect(typeof owner.token).toBe("string");
			// 不变式的可观测形态：锁目录存在的那一刻 owner.json 已在里面（暂存目录已 rename 过来）
			expect(readdirSync(lockDir)).toEqual(["owner.json"]);
			expect(readdirSync(dir).filter((name) => name.includes(".stage-"))).toEqual([]);
		} finally {
			await release();
		}
	});

	it("释放守卫：属主记录已换成他人 → 不删锁目录（盲删会把新持有者踢出临界区）", async () => {
		const lockPath = join(dir, "guard.jsonl");
		const lockDir = `${lockPath}.lock`;
		const release = await acquireLock(lockPath);
		writeFileSync(join(lockDir, "owner.json"), `${JSON.stringify({ pid: process.pid, token: "someone-else" })}\n`, "utf8");
		await release();
		expect(existsSync(lockDir)).toBe(true);
		expect(readOwner(lockDir).token).toBe("someone-else");
	});

	it("锁路径是普通文件（别的锁实现）→ 保守 ELOCKED 且原样不动", () => {
		const lockPath = join(dir, "foreign.jsonl");
		writeFileSync(`${lockPath}.lock`, "foreign-lock\n", "utf8");
		expect(() => acquireLockSync(lockPath)).toThrow(/already being held/);
		expect(readFileSync(`${lockPath}.lock`, "utf8")).toBe("foreign-lock\n");
	});

	it("无属主但目录含未知内容 → 保守 ELOCKED（不猜、不删）", () => {
		const lockPath = join(dir, "unknown-content.jsonl");
		const lockDir = `${lockPath}.lock`;
		mkdirSync(lockDir, { recursive: true });
		writeFileSync(join(lockDir, "somebody-else.txt"), "keep-me", "utf8");
		expect(() => acquireLockSync(lockPath)).toThrow(/already being held/);
		expect(readFileSync(join(lockDir, "somebody-else.txt"), "utf8")).toBe("keep-me");
	});
});

describe("残锁接管（确定性事实，零时间窗）", () => {
	it("旧协议 mkdir 窗口残锁：锁目录存在但无 owner.json（空目录）→ 发布 rename 原子替换并补写属主记录", async () => {
		const lockPath = join(dir, "ownerless.jsonl");
		const lockDir = `${lockPath}.lock`;
		mkdirSync(lockDir, { recursive: true });
		expect(readdirSync(lockDir)).toEqual([]); // 旧协议崩溃窗口的精确磁盘状态（新协议不再产生）

		const release = await acquireLock(lockPath);
		const owner = readOwner(lockDir);
		expect(owner.pid).toBe(process.pid);
		await release();
		expect(existsSync(lockDir)).toBe(false);
	});

	it("旧协议接管中途崩溃：无 owner.json 但残留已死属主的 reclaimed 记录 → 清理后接管", async () => {
		const lockPath = join(dir, "reclaim-residue.jsonl");
		const lockDir = `${lockPath}.lock`;
		mkdirSync(lockDir, { recursive: true });
		writeFileSync(join(lockDir, `owner.json.reclaimed-${DEAD_PID}-x-deadbeef`), "{}\n", "utf8");

		const release = await acquireLock(lockPath);
		expect(readdirSync(lockDir)).toEqual(["owner.json"]);
		await release();
	});

	it("接管不留旁侧目录（<lock>.stage-* / <lock>.released-* / .orphan-* 零残留）", async () => {
		const lockPath = join(dir, "ownerless-clean.jsonl");
		mkdirSync(`${lockPath}.lock`, { recursive: true });

		const release = await acquireLock(lockPath);
		const leftovers = readdirSync(dir).filter(
			(name) => name.includes(".stage-") || name.includes(".released-") || name.includes(".orphan-"),
		);
		expect(leftovers).toEqual([]);
		await release();
		expect(readdirSync(dir).filter((name) => name.includes(".released-"))).toEqual([]);
	});

	it("属主已死的旁侧目录残留（暂存 / 释放）→ 不阻塞获取，且按名字里的死亡事实扫除", async () => {
		const lockPath = join(dir, "dead-stage.jsonl");
		const staleStage = `${lockPath}.lock.stage-${DEAD_PID}-x-abcdef`;
		const staleReleased = `${lockPath}.lock.released-${DEAD_PID}-x-abcdef`;
		mkdirSync(staleStage, { recursive: true });
		mkdirSync(staleReleased, { recursive: true });
		writeFileSync(join(staleStage, "owner.json"), `${JSON.stringify({ pid: DEAD_PID })}\n`, "utf8");
		writeFileSync(join(staleReleased, "owner.json"), `${JSON.stringify({ pid: DEAD_PID })}\n`, "utf8");

		const release = await acquireLock(lockPath);
		expect(existsSync(staleStage)).toBe(false);
		expect(existsSync(staleReleased)).toBe(false);
		expect(readOwner(`${lockPath}.lock`).pid).toBe(process.pid);
		await release();
	});

	it("活属主的暂存目录残留 → 忽略（可能正在发布途中），不删", async () => {
		const lockPath = join(dir, "live-stage.jsonl");
		const liveStage = `${lockPath}.lock.stage-${process.pid}-x-live01`;
		mkdirSync(liveStage, { recursive: true });

		const release = await acquireLock(lockPath);
		expect(existsSync(liveStage)).toBe(true);
		await release();
	});

	it("活属主的锁不被无属主分支抢走（同进程二次获取仍 ELOCKED）", async () => {
		const lockPath = join(dir, "live-owner.jsonl");
		const release = await acquireLock(lockPath);
		try {
			expect(() => acquireLockSync(lockPath)).toThrow(/already being held/);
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

		it("多个真进程同一瞬间争抢同一把锁 → 恰一个持有（互斥真实成立）", { timeout: 60_000 }, async () => {
			const lockPath = join(dir, "race.jsonl");
			const contenders = 4;
			const barrier = join(dir, "barrier");
			const stop = join(dir, "stop");
			const signals = Array.from({ length: contenders }, (_, i) => join(dir, `signal-${i}`));
			const children = signals.map((signal) => {
				const child = spawn("node", [lockFixture, lockPath, "race", barrier, signal, stop], { stdio: "pipe" });
				// 退出 promise 必须在 spawn 后立即挂上：败者可能先于断言退出，后挂会永远等不到 exit
				const exited = new Promise<void>((resolve) => child.on("exit", () => resolve()));
				return { child, exited };
			});
			try {
				writeFileSync(barrier, "go");
				await waitUntil(() => signals.every((signal) => existsSync(signal)), 30_000);
				const states = signals.map((signal) => readFileSync(signal, "utf8"));
				expect(states.filter((state) => state === "HELD")).toHaveLength(1);
				expect(states.filter((state) => state === "DENIED")).toHaveLength(contenders - 1);
				writeFileSync(stop, "go");
				await Promise.all(children.map((entry) => entry.exited));
			} finally {
				for (const entry of children) {
					if (entry.child.exitCode === null && entry.child.signalCode === null) entry.child.kill("SIGKILL");
				}
			}
			// 赢家释放后锁目录不残留
			expect(existsSync(`${lockPath}.lock`)).toBe(false);
		});
	},
);

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
	`属主死亡接管（kill -9，零时间窗）${INTEGRATION_DESCRIBE_SUFFIX}`,
	() => {
		it("属主被 SIGKILL 后残留锁由下一次 acquire 按属主死亡事实接管", { timeout: 60_000 }, async () => {
			const lockPath = join(dir, "orphan.jsonl");
			const lockDir = `${lockPath}.lock`;
			expect(existsSync(lockDir)).toBe(false);

			// 条件轮询等待子进程持锁（禁盲 sleep）
			const holder: ChildProcessWithoutNullStreams = spawn("node", [lockFixture, lockPath, "hold"], { stdio: "pipe" });
			const child = holder;
			try {
				await waitUntil(() => existsSync(lockDir), 30_000);
				await waitUntil(() => child.stdout.read() !== null, 30_000);

				// SIGKILL：无 exit 钩子、无释放——残留锁 + 死属主记录
				child.kill("SIGKILL");
				// signal 退出的子进程 exitCode 恒 null、signalCode = 'SIGKILL'（spawn-probe 实测）；
				// 退出判定以 exit 事件 / signalCode 双锚，不以 exitCode 非空为准。
				await waitUntil(() => child.signalCode !== null || child.exitCode !== null, 30_000);
				expect(child.signalCode === "SIGKILL" || child.exitCode !== null).toBe(true);
				expect(existsSync(lockDir)).toBe(true); // 残留锁在盘

				// 接管：属主 pid 已死（确定性事实）→ 接管成功
				const release = await acquireLock(lockPath);
				expect(readOwner(lockDir).pid).toBe(process.pid);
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
			const owner = readOwner(lockDir);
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
			expect(readFileSync(join(lockDir, "owner.json"), "utf8")).toBe("not-json{{");
		});
	},
);
