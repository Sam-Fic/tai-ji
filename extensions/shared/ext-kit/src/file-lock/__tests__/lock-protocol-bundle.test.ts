// src/__tests__/lock-protocol-bundle.test.ts
//
// file-lock 集成池合并产物（integration-merge batch-small-b）：跨进程 mkdir 锁磁盘协议
// 的两层测试面合一——withFileLockSync API 层（file-lock.ts）+ lock-core 零依赖锁原语层
// （lock-core.ts）。mock 并集为零 vi.mock（真实文件系统，不 mock fs）。顶层正文按来源
// 文件 describe 纯前缀分节，it 层名零改动；两段的 describe 级 beforeEach/afterEach 逐字
// 未动（每 describe 自建自删 mkdtemp 夹具），原两文件无文件级钩子。
//
// 来源：
//   - src/__tests__/file-lock.test.ts（6 用例，skip 0；含门控 1 用例）
//   - src/__tests__/lock-core.test.ts（20 用例，skip 0；含门控 1 用例）
//
// withFileLockSync 单测（真实文件系统，不 mock fs）：
//   - sync 版临界区互斥的进程内面：fn 结果透传（unlock 后可立即再锁）/ fn 抛错也
//     释放（finally 语义）/ 锁冲突直接 ELOCKED fail-fast（错误文案含恢复指引）
//   - 锁目录被外部删除的容忍路径：无保活定时器（边界声明见 lock-core.ts 头注释），
//     fn 执行期间锁目录被外部删除无定时器发现，release 时 rmdir 命中 ENOENT 静默
//     成功（照抄 proper-lockfile removeLock 容忍），不外抛、不影响 fn 结果
//   - 真实跨进程互斥（门控用例）：两个 node 子进程并发 RMW 同一 JSON 文件，计数
//     零丢失（「两写方并发不丢条目」的 D5a/D1e 核心验收形态）
//
// lock-core 零依赖锁原语单测（真实文件系统，不 mock fs）：
//   - mkdir 上锁 + 属主记录 owner.json 写入（BG3-01）/ 删记录 + rmdir 释放
//   - ELOCKED 错误码（async/sync 同构）；活属主/属主记录缺失或损坏的残留锁获取直接
//     ELOCKED（保守不夺）；死亡属主记录（SIGKILL 残留 / pid 复用）自动清理后获取成功
//   - realpath:false 语义：不存在的目标可锁；symlink 目标锁在 symlink 路径（不解析）
//   - graceful exit 兜底（门控用例）：子进程持锁正常退出后锁目录被
//     process.on('exit') 清理——需真实子进程退出，经 TAIJI_TEST_INTEGRATION 门控
//     （本地默认跳过；SSOT = test-guard/integration-gate.ts）
//
// 协议参照：proper-lockfile@4.1.2 实装（pi 内嵌同款），互斥面兼容是 S3 互斥探针的前提。
//
// 轨道与预算：本文件整体登记在包 vitest.config.ts 的 integration 串行尾组（真实
// fs IO，满并行下资源竞争放大单条耗时；登记 SSOT = 该 config 的 INTEGRATION_TESTS
// 数组，include/exclude 双引用同源）。进程内用例走 vitest 默认预算；两个门控 describe
// 的用例各自挂用例级预算、不改变断言强度：跨进程互斥 90s（覆盖子进程 spawnSync
// timeout 60s，内含 worker 自旋重试预算 30s，RMW 终值精确断言）；graceful exit 20s
// （覆盖 strip-types 子进程 spawnSync timeout 30s→20s 预算对齐原文件级放宽）。

import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { INTEGRATION_TESTS_ENABLED, INTEGRATION_TESTS_SKIP_REASON } from "../../../../../../test-guard/integration-gate.ts";

import { withFileLockSync } from "../file-lock.ts";
import { acquireLock, acquireLockSync } from "../lock-core.ts";

const PKG_DIR = path.dirname(path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url)))));

/** 手工构造一把残留锁目录（模拟持锁方崩溃遗留）。 */
function seedResidualLock(target: string): string {
	const lockPath = `${target}.lock`;
	fs.mkdirSync(lockPath, { recursive: true });
	return lockPath;
}

/** 属主记录文件路径（BG3-01 磁盘协议）。 */
function ownerFileOf(lockPath: string): string {
	return path.join(lockPath, "owner.json");
}

/** 读当前进程 start time（epoch 秒；活属主记录 fixture 用——锁原语同源 ps 口径）。 */
function currentProcessStartSec(): number {
	const ps = spawnSync("ps", ["-o", "lstart=", "-p", String(process.pid)], { encoding: "utf8" });
	const ms = Date.parse(ps.stdout.trim());
	expect(Number.isNaN(ms)).toBe(false);
	return Math.floor(ms / 1_000);
}

// ======== 来源：file-lock.test.ts ========

describe("withFileLockSync", () => {
	let tmpDir: string;
	let target: string;

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "file-lock-sync-test-"));
		target = path.join(tmpDir, "target.json");
	});
	afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));

	it("返回 fn 结果且锁已释放（可立即再锁）", () => {
		expect(withFileLockSync(target, () => 42)).toBe(42);
		expect(withFileLockSync(target, () => "again")).toBe("again");
	});

	it("fn 抛错也释放锁", () => {
		expect(() =>
			withFileLockSync(target, () => {
				throw new Error("boom");
			}),
		).toThrow("boom");
		expect(withFileLockSync(target, () => "ok")).toBe("ok");
	});

	it("锁冲突直接 ELOCKED fail-fast：错误带 code 且文案含恢复指引（手动删除锁目录）", () => {
		// 先占锁（外层 sync 锁），再在 fn 内嵌套取锁 → 必 ELOCKED → 直接抛错
		try {
			withFileLockSync(target, () => withFileLockSync(target, () => "never"));
			expect.unreachable("must throw");
		} catch (err) {
			expect((err as { code?: string }).code).toBe("ELOCKED");
			expect((err as Error).message).toContain("锁已被其他进程持有");
		}
		// 外层锁未被嵌套失败破坏，仍可正常使用
		expect(withFileLockSync(target, () => "after")).toBe("after");
	});
});

// 锁目录被外部删除的容忍路径：proper-lockfile onCompromised 的自实现替代形态对照
// （proper-lockfile 靠保活定时器 stat 发现锁被删 → ERELEASED → debug 留痕；本实现
// 无保活定时器，删除不可发现、release 容忍 ENOENT）。
describe("withFileLockSync 锁目录被外部删除（原 compromise 场景的自实现语义）", () => {
	let tmpDir: string;
	let target: string;

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "file-lock-extrem-"));
		target = path.join(tmpDir, "target.json");
	});
	afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));

	it("fn 执行期间锁被外部删除 → fn 正常返回 + release 静默成功 + 可立即再锁", () => {
		const result = withFileLockSync(
			target,
			() => {
				// 模拟外部清理（手动删除锁目录的恢复动作）：无保活定时器，删除本身
				// 不触发任何回调
				fs.rmSync(`${target}.lock`, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
				return "fn-done";
			},
		);

		// fn 结果原样返回（无 compromised 拦截——无保活故无 compromise 检测）
		expect(result).toBe("fn-done");
		// release 对已消失的锁目录静默成功（ENOENT 容忍）——由下一断言间接证明：
		// 若 release 抛错，sync 版 finally 不吞错会直接外抛；直接再锁验证锁已释放
		expect(withFileLockSync(target, () => "again")).toBe("again");
	});

	it("fn 抛错且锁目录已被外部删除 → 错误照常外抛 + release 不叠加失败", () => {
		expect(() =>
			withFileLockSync(target, () => {
				fs.rmSync(`${target}.lock`, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
				throw new Error("boom");
			}),
		).toThrow("boom");
		// finally 的 release 对 ENOENT 静默——不遮蔽原始 boom 错误（上方断言已过）
	});
});

// 真实跨进程互斥（真子进程，无确定性完成信号可等的「代码 + OS 组合行为」）——经
// TAIJI_TEST_INTEGRATION 门控：本地默认跳过，CI / 按改动范围触发时真跑（门控 SSOT
// = test-guard/integration-gate.ts；本文件登记在包 vitest.config.ts 的 integration
// 串行尾组，见该配置头注释）。
describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
	`真实跨进程互斥（D5a/D1e 验收形态）${INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : ""}`,
	() => {
		it(
			"两个子进程并发 RMW 同一 JSON 各 5 次，终值 10 零丢失",
			async () => {
				const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "file-lock-xproc-"));
				const target = path.join(tmpDir, "shared.json");
				fs.writeFileSync(target, JSON.stringify({ n: 0 }), "utf-8");
				try {
					// 子进程脚本先经 esbuild 预编译为纯 JS bundle（含真实 src/file-lock.ts
					// 源码，消除 --experimental-strip-types 的逐子进程编译窗），再以无
					// flag 的 node 直接运行。RMW 各 5 次：跨进程互斥的本质 = 锁内读改写
					// 零丢失，迭代数放大的是时长、不是互斥语义。
					// 锁获取形态：withFileLockSync 本身无重试（ELOCKED 直接抛）+ worker
					// 外层 ELOCKED 固定 20ms 间隔重试自旋、30s 预算——满载下临界区持有
					// 窗口可能被 OS 抢占拉长，直抛语义下并发子进程会偶发拿锁失败；自旋
					// 重试保证合理时间内必能拿到锁，互斥语义（lock-core 层）不受等待
					// 形态影响。
					const workerSource = `
import * as fs from "node:fs";
import { withFileLockSync } from ${JSON.stringify(path.join(PKG_DIR, "src", "file-lock", "file-lock.ts"))};
const target = process.argv[2];
const deadline = Date.now() + 30_000;
for (let i = 0; i < 5; i++) {
	for (;;) {
		try {
			withFileLockSync(target, () => {
				const cur = JSON.parse(fs.readFileSync(target, "utf-8"));
				cur.n += 1;
				fs.writeFileSync(target, JSON.stringify(cur), "utf-8");
			});
			break;
		} catch (err) {
			if (!err || err.code !== "ELOCKED" || Date.now() >= deadline) throw err;
			await new Promise((r) => setTimeout(r, 20));
		}
	}
}
`;
					const workerSrc = path.join(tmpDir, "worker.src.ts");
					const workerJs = path.join(tmpDir, "worker.mjs");
					fs.writeFileSync(workerSrc, workerSource, "utf-8");
					await build({
						entryPoints: [workerSrc],
						bundle: true,
						platform: "node",
						format: "esm",
						target: "node22",
						outfile: workerJs,
						logLevel: "silent",
					});
					const procs = [1, 2].map(() =>
						spawnSync(process.execPath, [workerJs, target], { encoding: "utf-8", timeout: 60_000 }),
					);
					for (const p of procs) {
						// 失败消息带出 worker stderr/stdout，保证非零退出时调试信息不丢
						expect(p.status, `worker stderr: ${p.stderr} stdout: ${p.stdout}`).toBe(0);
					}
					expect((JSON.parse(fs.readFileSync(target, "utf-8")) as { n: number }).n).toBe(10);
				} finally {
					fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
				}
			},
			// 用例级预算覆盖子进程 spawnSync timeout（60s，内含自旋重试预算 30s）：
			// 预算放宽不改变断言强度（终值精确 10）
			90_000,
		);
	},
);

// ======== 来源：lock-core.test.ts ========

describe("acquireLock / release（async）", () => {
	let tmpDir: string;
	let target: string;

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lock-core-test-"));
		target = path.join(tmpDir, "target.json");
	});
	afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));

	it("acquire 创建 <目标>.lock 目录，release 删除", async () => {
		const release = await acquireLock(target);
		const lockPath = `${target}.lock`;
		expect(fs.existsSync(lockPath)).toBe(true);
		expect(fs.statSync(lockPath).isDirectory()).toBe(true);
		await release();
		expect(fs.existsSync(lockPath)).toBe(false);
	});

	it("release 幂等（二调 no-op 不抛错）", async () => {
		const release = await acquireLock(target);
		await release();
		await expect(release()).resolves.toBeUndefined();
	});

	it("重复 acquire 同一目标 → ELOCKED（code + file 字段）", async () => {
		const release = await acquireLock(target);
		try {
			const err = await acquireLock(target).catch((e: unknown) => e);
			expect((err as { code?: string }).code).toBe("ELOCKED");
			expect((err as { file?: string }).file).toBe(target);
			expect((err as Error).message).toContain("Lock file is already being held");
		} finally {
			await release();
		}
	});

	it("崩溃残留锁：预置裸锁目录 → 获取直接 ELOCKED，不夺取残留锁（属主记录缺失 = 不可判现场，保守不动）", async () => {
		seedResidualLock(target);
		await expect(acquireLock(target)).rejects.toMatchObject({ code: "ELOCKED" });
		// 残留锁未被实现擅自删除——属主记录缺失（proper-lockfile 形态 / 旧版残留）无法
		// 判定属主死活，保守不夺；BG3-01 的自动恢复只针对带死亡属主记录的残留（见下）
		expect(fs.existsSync(`${target}.lock`)).toBe(true);
	});

	it("realpath:false：不存在的目标可锁；symlink 目标锁在 symlink 路径（不解析）", async () => {
		// 目标文件不存在也可锁（realpath:true 时 ENOENT）
		const release = await acquireLock(target);
		expect(fs.existsSync(`${target}.lock`)).toBe(true);
		await release();

		// symlink 目标：锁必须落在 `${symlink}.lock`，不得解析到真实路径
		const realTarget = path.join(tmpDir, "real.json");
		fs.writeFileSync(realTarget, "{}", "utf-8");
		const linkPath = path.join(tmpDir, "link.json");
		fs.symlinkSync(realTarget, linkPath);
		const releaseLink = await acquireLock(linkPath);
		try {
			expect(fs.existsSync(`${linkPath}.lock`)).toBe(true);
			expect(fs.existsSync(`${realTarget}.lock`)).toBe(false);
		} finally {
			await releaseLink();
		}
	});

	it("路径规范化：path.resolve 归一化（.. 消除后同锁）", async () => {
		const release = await acquireLock(path.join(tmpDir, "sub", "..", "target.json"));
		try {
			// sub/.. 归一化为 tmpDir 本身 → 锁在 `${tmpDir}/target.json.lock`
			expect(fs.existsSync(`${path.join(tmpDir, "target.json")}.lock`)).toBe(true);
			expect(fs.existsSync(`${path.join(tmpDir, "sub")}`)).toBe(false);
		} finally {
			await release();
		}
	});
});

describe("acquireLockSync", () => {
	let tmpDir: string;
	let target: string;

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lock-core-sync-test-"));
		target = path.join(tmpDir, "target.json");
	});
	afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));

	it("acquire/release 同构 async 版（目录创建与删除）", () => {
		const release = acquireLockSync(target);
		expect(fs.statSync(`${target}.lock`).isDirectory()).toBe(true);
		release();
		expect(fs.existsSync(`${target}.lock`)).toBe(false);
	});

	it("重复 acquireSync → ELOCKED", () => {
		const release = acquireLockSync(target);
		try {
			try {
				acquireLockSync(target);
				expect.unreachable("must throw");
			} catch (err) {
				expect((err as Error).message).toContain("Lock file is already being held");
				expect((err as { code?: string }).code).toBe("ELOCKED");
			}
		} finally {
			release();
		}
	});

	it("崩溃残留锁：预置锁目录 → 获取直接 ELOCKED", () => {
		seedResidualLock(target);
		try {
			acquireLockSync(target);
			expect.unreachable("must throw");
		} catch (err) {
			expect((err as { code?: string }).code).toBe("ELOCKED");
		}
	});
});

// BG3-01（prune-attacks card03 probe2）：持锁进程被 SIGKILL 后锁目录 + 属主记录残留，
// 修复前该 sessionId 的全部 registry 写永久 ELOCKED（extension 写侧与 runtime reaper
// 双双失败，恢复 = 手动删锁目录——产品用户不可达）。修复后：下一次 acquire 读属主
// 记录，属主死亡（ESRCH / start time 不匹配 = pid 复用）即清理残留锁后有界重试一次。
describe("dead-owner residual lock auto-recovery（BG3-01）", () => {
	let tmpDir: string;
	let target: string;

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lock-core-dead-owner-"));
		target = path.join(tmpDir, "target.json");
	});
	afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));

	it("SIGKILL 残留（属主记录指向已死进程）→ 自动清理残留并获取成功（async 版）", async () => {
		// 真实短命进程：spawn → 记 pid 写属主记录 → SIGKILL → 等 exit（node 自动 reap，
		// kill(pid,0) 转 ESRCH）——SIGKILL 持锁进程的磁盘残留现场
		const victim = spawn("sleep", ["30"], { stdio: "ignore" });
		const lockPath = `${target}.lock`;
		fs.mkdirSync(lockPath, { recursive: true });
		fs.writeFileSync(ownerFileOf(lockPath), `${JSON.stringify({ pid: victim.pid })}\n`, "utf-8");
		process.kill(victim.pid!, "SIGKILL");
		await new Promise<void>((r) => victim.once("exit", () => r()));

		const release = await acquireLock(target);
		// 获取成功 = 残留锁已清理、新属主记录已写入
		expect(fs.existsSync(lockPath)).toBe(true);
		expect(JSON.parse(fs.readFileSync(ownerFileOf(lockPath), "utf-8"))).toMatchObject({ pid: process.pid });
		await release();
		expect(fs.existsSync(lockPath)).toBe(false);
	});

	it("SIGKILL 残留 → 同步版同构自动恢复", async () => {
		const victim = spawn("sleep", ["30"], { stdio: "ignore" });
		const lockPath = `${target}.lock`;
		fs.mkdirSync(lockPath, { recursive: true });
		fs.writeFileSync(ownerFileOf(lockPath), `${JSON.stringify({ pid: victim.pid })}\n`, "utf-8");
		process.kill(victim.pid!, "SIGKILL");
		await new Promise<void>((r) => victim.once("exit", () => r()));

		const release = acquireLockSync(target);
		expect(fs.existsSync(lockPath)).toBe(true);
		release();
		expect(fs.existsSync(lockPath)).toBe(false);
	});

	it("pid 复用记录（属主活但 start time 不匹配）→ 同样判死自动恢复", () => {
		const lockPath = `${target}.lock`;
		fs.mkdirSync(lockPath, { recursive: true });
		// 属主 pid = 当前测试进程（活着），记录值 = 恒不匹配的 start time（原属主已死
		// 被 pid 复用的磁盘现场）→ 判死 → 清理 + 重试
		fs.writeFileSync(
			ownerFileOf(lockPath),
			`${JSON.stringify({ pid: process.pid, pidStartTimeSec: 1 })}\n`,
			"utf-8",
		);
		const release = acquireLockSync(target);
		release();
		expect(fs.existsSync(lockPath)).toBe(false);
	});

	it("活属主记录（pid 活 + start time 匹配）→ 保守 ELOCKED 不动", () => {
		const lockPath = `${target}.lock`;
		fs.mkdirSync(lockPath, { recursive: true });
		fs.writeFileSync(
			ownerFileOf(lockPath),
			`${JSON.stringify({ pid: process.pid, pidStartTimeSec: currentProcessStartSec() })}\n`,
			"utf-8",
		);
		try {
			acquireLockSync(target);
			expect.unreachable("must throw");
		} catch (err) {
			expect((err as { code?: string }).code).toBe("ELOCKED");
		}
		// 活锁现场未被夺/未被动
		expect(fs.existsSync(lockPath)).toBe(true);
		expect(JSON.parse(fs.readFileSync(ownerFileOf(lockPath), "utf-8"))).toMatchObject({ pid: process.pid });
	});

	it("属主记录损坏 → 保守 ELOCKED（不夺不可判现场）", () => {
		const lockPath = `${target}.lock`;
		fs.mkdirSync(lockPath, { recursive: true });
		fs.writeFileSync(ownerFileOf(lockPath), "{corrupt", "utf-8");
		expect(() => acquireLockSync(target)).toThrow(/Lock file is already being held/);
		expect(fs.existsSync(lockPath)).toBe(true);
	});

	it("接管 CAS 原地进行：锁目录（inode）全程不动，回收名残留随 release 清掉（D4-1）", async () => {
		const lockPath = `${target}.lock`;
		// 死属主残留：pid 复用形态（活 pid + 不匹配 start time → ps 慢路径）
		fs.mkdirSync(lockPath, { recursive: true });
		fs.writeFileSync(ownerFileOf(lockPath), `${JSON.stringify({ pid: process.pid, pidStartTimeSec: 1 })}\n`, "utf-8");
		const inodeBefore = fs.statSync(lockPath).ino;

		const release = acquireLockSync(target);
		try {
			// 关键不变量（D4-1）：规范锁路径的目录 inode 与接管前一致——没有「删/搬走目录再
			// mkdir」的空窗（空窗会让并发恢复者把新锁当残留搬走 → 双持）
			expect(fs.statSync(lockPath).ino).toBe(inodeBefore);
			// 接管者的属主记录已就位；被接管的旧记录以回收名留在目录内（释放侧清）
			expect(JSON.parse(fs.readFileSync(ownerFileOf(lockPath), "utf-8"))).toMatchObject({ pid: process.pid });
			const reclaimed = fs.readdirSync(lockPath).filter((f) => f.startsWith("owner.json.reclaimed-"));
			expect(reclaimed).toHaveLength(1);
		} finally {
			release();
		}
		// 释放 = 整目录递归删（回收名残留一并清掉，不留需要人工清理的残渣）
		expect(fs.existsSync(lockPath)).toBe(false);
	});

	it("并发接管同一残留锁：恰一个胜者，其余保守 ELOCKED（D4-1 双持面闭合）", async () => {
		const lockPath = `${target}.lock`;
		fs.mkdirSync(lockPath, { recursive: true });
		fs.writeFileSync(ownerFileOf(lockPath), `${JSON.stringify({ pid: process.pid, pidStartTimeSec: 1 })}\n`, "utf-8");

		// 同进程并发用「先抢 CAS 再模拟第二个接管者」表达：第一个 acquire 成功后，第二个
		// acquire 读到的是活属主（本进程 + 真实 start time）→ 保守 ELOCKED。若接管实现退回
		// 「删目录再 mkdir」，第二个 acquire 会把第一个的新锁当残留删掉并再拿一把（双持）。
		const release = acquireLockSync(target);
		try {
			expect(() => acquireLockSync(target)).toThrow(/Lock file is already being held/);
			const owner = JSON.parse(fs.readFileSync(ownerFileOf(lockPath), "utf-8")) as { pid: number };
			expect(owner.pid).toBe(process.pid);
		} finally {
			release();
		}
		expect(fs.existsSync(lockPath)).toBe(false);
	});

	it("回收名残留（上次接管后进程被杀）不阻任何路径：再次 acquire 与 release 均正常", () => {
		const lockPath = `${target}.lock`;
		fs.mkdirSync(lockPath, { recursive: true });
		// 现场 = 接管到一半被杀：活者的属主记录 + 遗留回收名文件
		fs.writeFileSync(ownerFileOf(lockPath), `${JSON.stringify({ pid: process.pid, pidStartTimeSec: 1 })}\n`, "utf-8");
		fs.writeFileSync(path.join(lockPath, "owner.json.reclaimed-1-deadbeef"), `${JSON.stringify({ pid: 1 })}\n`, "utf-8");

		const release = acquireLockSync(target);
		release();
		expect(fs.existsSync(lockPath)).toBe(false);
	});

	it("release 同步清掉锁目录与属主记录（先删记录再 rmdir）", async () => {
		const release = await acquireLock(target);
		const lockPath = `${target}.lock`;
		expect(fs.existsSync(ownerFileOf(lockPath))).toBe(true);
		await release();
		expect(fs.existsSync(lockPath)).toBe(false);
	});

	it("同进程嵌套取锁：属主是自己（活）→ 保守 ELOCKED（互斥不因属主记录放松）", () => {
		const release = acquireLockSync(target);
		try {
			// 外层持锁的属主记录 = 本进程（活 + start time 匹配）→ 嵌套取锁仍 ELOCKED
			expect(() => acquireLockSync(target)).toThrow(/Lock file is already being held/);
		} finally {
			release();
		}
	});
});

// graceful exit 兜底需真实子进程退出（'exit' hook 只在真进程终止时触发，无进程内
// 等价信号）——经 TAIJI_TEST_INTEGRATION 门控：本地默认跳过，CI / 按改动范围触发时
// 真跑（门控 SSOT = test-guard/integration-gate.ts；本文件登记在包 vitest.config.ts
// 的 integration 串行尾组，见该配置头注释）。
describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
	`graceful exit 兜底（process.on('exit') 配对 rmdir）${INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : ""}`,
	() => {
		it(
			"子进程持锁正常退出后，锁目录被 exit hook 清理",
			() => {
				const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lock-core-exit-"));
				const target = path.join(tmpDir, "target.json");
				try {
					// 子进程 acquire 后自然退出（graceful exit）——'exit' hook 必须清掉锁目录。
					// 子进程内先断言锁已创建（证明「锁曾存在」），失败以非零退出码表达（不用
					// console——extensions 日志规范禁 console；诊断信息由父进程断言消息带出）。
					// strip-types 直接跑 TS 源码（Node >= 22.6）：门控用例只在 CI / 按改动
					// 范围触发时跑，编译窗不占默认单测层。
					const worker = `
import * as fs from "node:fs";
import { acquireLock } from "${PKG_DIR}/src/file-lock/lock-core.ts";
const target = process.argv[2];
await acquireLock(target);
if (!fs.existsSync(target + ".lock")) {
	process.exit(1);
}
`;
					const workerFile = path.join(tmpDir, "worker.ts");
					fs.writeFileSync(workerFile, worker, "utf-8");
					const proc = spawnSync(process.execPath, ["--experimental-strip-types", workerFile, target], {
						encoding: "utf-8",
						timeout: 30_000,
					});
					// 失败消息带出 worker stderr/stdout，保证非零退出时调试信息不丢
					expect(proc.status, `worker stderr: ${proc.stderr} stdout: ${proc.stdout}`).toBe(0);
					// graceful exit 后锁目录不残留（等价 proper-lockfile signal-exit 清理语义）
					expect(fs.existsSync(`${target}.lock`)).toBe(false);
				} finally {
					fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
				}
			},
			// 预算与原文件级放宽同值（20s），随门控下沉到用例级——非抬升
			20_000,
		);
	},
);
