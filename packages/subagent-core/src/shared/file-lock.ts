/**
 * 引擎中立跨进程目录锁（workflow-redesign trunk，E8）。
 *
 * 算法移植自 extensions/shared/file-lock/src/lock-core.ts（零依赖 mkdir + owner.json
 * 属主死亡 rename CAS 接管；移植 = 逐段同构镜像，镜像漂移属缺陷）。
 *
 * 为什么下沉到本包而非 import @zhushanwen/pi-file-lock：
 * scripts/check-subagent-core-closure.mjs:62 将该包列入 BANNED_EXACT（依赖闭包红线）。
 * 本文件只用 node:fs / node:path / node:child_process / node:crypto 内置调用，
 * 天然免疫模块系统包装，且规避 proper-lockfile 的「stale 钳位 2s 时间夺锁」违规
 * （ADR-0190：属主死亡经确定性事实接管，无时间窗）。
 *
 * 磁盘协议：
 *   - 锁 = path.resolve(目标) + '.lock' 目录（mkdir 原子上锁，稳态 0 锁文件）
 *   - 属主记录 owner.json {"pid","pidStartTimeSec"}：mkdir 成功前先读 start time，
 *     mkdir 成功后立即写盘；属主记录是残留锁自动恢复的判据载体
 *   - mkdir EEXIST → 读属主记录：属主进程死亡（kill(pid,0) ESRCH 或 start time 不
 *     匹配 = pid 复用）→ 原地接管：owner.json rename 到唯一回收名作为接管 CAS
 *     （同一源文件 rename 只成功一次 → 并发恢复恰一胜者）；胜者校验回收记录后写
 *     自己的属主记录完成获取。记录缺失/损坏/属主活着 → 保守 ELOCKED 不动
 *   - 接管 CAS 落在目录内属主记录上，不 rename/不删除锁目录本身（防双持窗口）
 *   - 释放 = 递归删锁目录（含回收名残留），容忍 ENOENT
 *   - graceful exit 兜底：process.on('exit') 配对删目录；SIGKILL 残留由下一次
 *     acquire 按属主死亡事实自动恢复
 */

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { dirname, join, resolve } from "node:path";

/** async release 函数：释放锁目录（幂等；锁目录已消失时静默成功）。 */
export type LockRelease = () => Promise<void>;

// ──────────────────── 协议原语 ────────────────────

/** realpath:false 分支：仅字符串绝对化，不解析 symlink。 */
function resolveTarget(filePath: string): string {
	return resolve(filePath);
}

/** 锁目录路径：`<file>.lock`。 */
function lockPathOf(target: string): string {
	return `${target}.lock`;
}

/** ELOCKED 错误（code 供调用方按冲突分诊；无自动重试——重试编排属消费方）。 */
function elocked(target: string): Error {
	return Object.assign(new Error("Lock file is already being held"), { code: "ELOCKED", file: target });
}

// ── 属主记录（残留锁自动恢复判据载体）────────────────────

/** 锁目录内属主记录文件名。 */
const OWNER_FILE_NAME = "owner.json";
/** 随回收名随机段字节数（6 字节 = 48 bit）。 */
const RECLAIM_RANDOM_BYTES = 6;
/** 毫秒 → 秒换算除数。 */
const MS_PER_SECOND = 1_000;

/** 属主记录最小结构（pid 必填；start time 读不到时省略——判活降级为仅 kill(pid,0)）。 */
type LockOwnerInfo = {
	pid: number;
	pidStartTimeSec?: number;
}

/** pid 判活（ESRCH = 已死，EPERM = 存在但属其他用户仍视为活）。 */
function isPidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return errCode(err) === "EPERM";
	}
}

/** 读进程 start time（epoch 秒；undefined = 进程不存在 / ps 不可用 / 输出不可解析）。 */
function readPidStartTimeSec(pid: number): number | undefined {
	let result;
	try {
		result = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8" });
	} catch {
		return undefined;
	}
	if (result.error || result.status !== 0 || !result.stdout) return undefined;
	const ms = Date.parse(result.stdout.trim());
	return Number.isNaN(ms) ? undefined : Math.floor(ms / MS_PER_SECOND);
}

/**
 * 属主进程死亡判定（确定性事实，非时间窗）：kill(pid,0) ESRCH → 死；活着但 start
 * time 与记录值不匹配 → 原 pid 已死且被复用（同样判死）。start time 缺失时只按
 * 判活结果（保守：不确定死就不清理）。
 */
function ownerIsDead(owner: LockOwnerInfo): boolean {
	if (!isPidAlive(owner.pid)) return true;
	if (owner.pidStartTimeSec === undefined) return false;
	const actual = readPidStartTimeSec(owner.pid);
	return actual !== undefined && actual !== owner.pidStartTimeSec;
}

/** 读单个属主记录文件（接管回收名复用同一解析/校验面）。 */
function readOwnerInfoAt(ownerFilePath: string): LockOwnerInfo | undefined {
	let raw: string;
	try {
		raw = readFileSync(ownerFilePath, "utf8").trim();
	} catch {
		return undefined;
	}
	try {
		const parsed: unknown = JSON.parse(raw);
		if (typeof parsed !== "object" || parsed === null) return undefined;
		const { pid, pidStartTimeSec } = parsed as Record<string, unknown>;
		if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return undefined;
		return {
			pid,
			...(typeof pidStartTimeSec === "number" && Number.isFinite(pidStartTimeSec)
				? { pidStartTimeSec: Math.floor(pidStartTimeSec) }
				: {}),
		};
	} catch {
		return undefined;
	}
}

/** 读锁目录内属主记录；缺失/损坏/字段非法 → undefined（调用方保守不动）。 */
function readOwnerInfo(lockfilePath: string): LockOwnerInfo | undefined {
	return readOwnerInfoAt(join(lockfilePath, OWNER_FILE_NAME));
}

/** 写属主记录（mkdir 成功后立即调）。写失败不阻断持锁；代价 = 残留时保守不动。 */
function writeOwnerInfo(lockfilePath: string, pidStartTimeSec: number | undefined): void {
	const owner: LockOwnerInfo = { pid: process.pid, ...(pidStartTimeSec !== undefined ? { pidStartTimeSec } : {}) };
	try {
		writeFileSync(join(lockfilePath, OWNER_FILE_NAME), `${JSON.stringify(owner)}\n`, "utf8");
	} catch (err) {
		process.stderr.write(`[file-lock] owner record write failed for ${lockfilePath}: ${errCode(err) ?? String(err)}\n`);
	}
}

/** 接管回收名（owner.json 被 rename 到此名 = 本进程赢得接管 CAS）。 */
function reclaimPathOf(lockfilePath: string): string {
	return join(lockfilePath, `${OWNER_FILE_NAME}.reclaimed-${process.pid}-${randomBytes(RECLAIM_RANDOM_BYTES).toString("hex")}`);
}

/** 两条属主记录的同一性（pid + start time）。 */
function isSameOwner(a: LockOwnerInfo, b: LockOwnerInfo): boolean {
	return a.pid === b.pid && a.pidStartTimeSec === b.pidStartTimeSec;
}

/**
 * 残留锁接管判定：属主记录可读且属主已死 → rename owner.json 到唯一回收名（CAS，
 * 单胜者，不搬锁目录）；回收记录二次校验失败 → 还原后落败（宁不夺勿双持）。
 */
function cleanupDeadOwnerLock(lockfilePath: string): boolean {
	const owner = readOwnerInfo(lockfilePath);
	if (owner === undefined || !ownerIsDead(owner)) return false;
	const ownerFile = join(lockfilePath, OWNER_FILE_NAME);
	const reclaimFile = reclaimPathOf(lockfilePath);
	try {
		renameSync(ownerFile, reclaimFile);
	} catch (err) {
		// ENOENT = 另一恢复者已赢得 CAS 或属主已优雅释放 → 落败
		if (errCode(err) !== "ENOENT") {
			process.stderr.write(`[file-lock] dead-owner lock takeover failed for ${lockfilePath}: ${errCode(err) ?? String(err)}\n`);
		}
		return false;
	}
	const reclaimedOwner = readOwnerInfoAt(reclaimFile);
	if (reclaimedOwner === undefined || !isSameOwner(reclaimedOwner, owner)) {
		try {
			renameSync(reclaimFile, ownerFile);
		} catch (err) {
			process.stderr.write(`[file-lock] takeover rollback failed for ${lockfilePath}: ${errCode(err) ?? String(err)}\n`);
		}
		return false;
	}
	return true;
}

/** Node fs 错误 code 收窄（in 收窄，禁 as 断言）。 */
function errCode(err: unknown): string | undefined {
	return err instanceof Error && "code" in err && typeof err.code === "string" ? err.code : undefined;
}

// ── graceful exit 兜底 ────────────────────────────

/** 当前进程持有的活跃锁集合。release 时同步出表。 */
const activeLocks = new Set<string>();

let exitHookInstalled = false;

/** 进程退出点配对清理（模块级注册一次；单把失败不阻断其余——残留由属主死亡事实恢复）。 */
function installExitHook(): void {
	if (exitHookInstalled) return;
	exitHookInstalled = true;
	process.on("exit", () => {
		for (const lockfilePath of activeLocks) {
			try {
				rmSync(lockfilePath, { recursive: true, force: true });
			} catch (err) {
				process.stderr.write(`[file-lock] exit-hook cleanup failed for ${lockfilePath}: ${errCode(err) ?? String(err)}\n`);
			}
		}
		activeLocks.clear();
	});
}

/** 单次释放（递归删锁目录，容忍 ENOENT）。 */
function removeLockSync(lockfilePath: string): void {
	try {
		rmSync(lockfilePath, { recursive: true, force: true });
	} catch (err) {
		if (errCode(err) !== "ENOENT") throw err;
	}
}

/**
 * 单次获取跨进程锁（同步版；语义同 async 版，无事件循环依赖）。
 *
 * 成功返回 release（幂等）；锁被活着的属主持有时抛 code:"ELOCKED"（单次冲突即败，
 * 无时间夺锁）。崩溃残留（属主记录可读且属主已死）原地接管。
 */
export function acquireLockSync(filePath: string): () => void {
	const target = resolveTarget(filePath);
	const lockfilePath = lockPathOf(target);
	mkdirSync(dirname(target), { recursive: true });
	installExitHook();
	const pidStartTimeSec = readPidStartTimeSec(process.pid);
	let acquired = false;
	try {
		mkdirSync(lockfilePath);
		acquired = true;
	} catch (err) {
		if (errCode(err) !== "EEXIST") throw err;
		acquired = cleanupDeadOwnerLock(lockfilePath);
	}
	if (!acquired) throw elocked(target);
	writeOwnerInfo(lockfilePath, pidStartTimeSec);
	activeLocks.add(lockfilePath);
	let released = false;
	return () => {
		if (released) return;
		released = true;
		activeLocks.delete(lockfilePath);
		removeLockSync(lockfilePath);
	};
}

/**
 * 单次获取跨进程锁（async 版）：成功返回 release（幂等）；ELOCKED 冲突即抛。
 * start time 在 mkdir 前读（缩小「锁已建立但无属主记录」窗口）。
 */
export async function acquireLock(filePath: string): Promise<LockRelease> {
	const target = resolveTarget(filePath);
	const lockfilePath = lockPathOf(target);
	mkdirSync(dirname(target), { recursive: true });
	installExitHook();
	const pidStartTimeSec = readPidStartTimeSec(process.pid);
	let acquired = false;
	try {
		mkdirSync(lockfilePath);
		acquired = true;
	} catch (err) {
		if (errCode(err) !== "EEXIST") throw err;
		acquired = cleanupDeadOwnerLock(lockfilePath);
	}
	if (!acquired) throw elocked(target);
	writeOwnerInfo(lockfilePath, pidStartTimeSec);
	activeLocks.add(lockfilePath);
	let released = false;
	return async () => {
		if (released) return;
		released = true;
		activeLocks.delete(lockfilePath);
		removeLockSync(lockfilePath);
	};
}
