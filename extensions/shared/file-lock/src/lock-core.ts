// src/lock-core.ts
//
// 零依赖跨进程 mkdir 锁原语（D1-A 自实现，docs/architecture/file-lock-unification-and-reaper-sink.md §3.2）。
//
// 为什么自实现：包名入口原先包 proper-lockfile，但 runtime 经 tsup bundle 复用它时，
// 第三方对模块对象的内部操作（probe 精度缓存的 fs symbol）在 jiti 类加载器下失效——
// 本次事故根因。本文件只用 node:fs / node:path 内置调用实现同一磁盘协议，天然免疫
// 模块系统包装；runtime 经 `@zhushanwen/pi-file-lock/core` 子入口复用同一实现。
//
// 磁盘协议（与 proper-lockfile@4.1.2 的互斥面兼容——pi 内嵌版互斥同一把锁）：
//   - 锁文件 = path.resolve(目标) + '.lock' 目录（mkdir 原子上锁）。realpath:false 分支：
//     仅字符串绝对化（path.resolve），不解析 symlink
//   - 锁目录内写属主记录 owner.json {"pid", "pidStartTimeSec"}（BG3-01）：mkdir 成功后
//     立即写入；释放（release / exit hook）先删属主记录再 rmdir。互斥面不变——互斥
//     仍锚定锁目录存在性本身；属主记录是残留锁自动恢复的判据载体（见下），
//     proper-lockfile 形态的锁目录（无本记录）保守不动
//   - mkdir EEXIST → 读属主记录：属主进程死亡（kill(pid,0) ESRCH 或 start time 不匹配
//     = pid 复用）→ 清理残留锁目录后有界重试一次；仍失败抛 ELOCKED（BG3-01：判定锚定
//     确定性事实——属主已死——而非时间窗，ADR-0190 锁语义白名单内的事实驱动恢复）。
//     属主记录缺失/损坏/属主活著 → 保守 ELOCKED 不动（不判断死、不夺活跃锁）
//   - 释放 = 删属主记录 + rmdir，均容忍 ENOENT（照抄 removeLock）
//   - graceful exit 兜底：process.on('exit') 配对删属主记录 + rmdirSync，避免优雅退出
//     后锁残留。覆盖范围边界：'exit' 只覆盖正常退出与 process.exit；信号默认终止
//     （SIGINT/SIGTERM 无 handler）与 SIGKILL 崩溃场景 'exit' 不触发——残留锁由下一次
//     acquire 按属主死亡事实自动恢复（BG3-01），无需人工删锁
//
// 与 proper-lockfile 的行为边界（设计显式决策，非遗漏）：
//   - 不做周期 utimes 保活（proper-lockfile 的 updateLock 定时器）：无 stale 判死，
//     保活无消费方
//   - 无 compromise 检测；release 对锁目录已被外部删除的场景静默成功（ENOENT 容忍）
//   - 长期持锁不会被自动打断——跨进程契约 = 临界区毫秒级完成 + 正常退出配对释放
//
// 零依赖约束（D1-A）：本文件不得 import 任何项目内包或第三方包——extension-logger
// 携带 pi SDK peerDep 链，经 runtime re-export 会穿越 pi 边界。属主判活两个原语
// （kill(pid,0) 判活 / ps lstart 读启动秒）因此与 @zhushanwen/extension-protocol
// background-task-process 的 isPidAlive / getProcessStartTimeSec 逐字同构镜像（
// 跨包一致性与 runtime reaper 同域——镜像注释即登记；镜像漂移属缺陷）。

import { mkdirSync, rmdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { mkdir, rmdir, unlink } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";

/** async release 函数：释放锁目录（幂等；锁目录已消失时静默成功）。 */
export type LockRelease = () => Promise<void>;

// ──────────────────────── 协议原语（照抄 lockfile.js 对应函数） ────────────────────────

/** realpath:false 分支：仅字符串绝对化，不解析 symlink（照抄 resolveCanonicalPath）。 */
function resolveTarget(filePath: string): string {
	return resolve(filePath);
}

/** 照抄 getLockFile：`options.lockfilePath || \`${file}.lock\``（不自定义 lockfilePath）。 */
function lockPathOf(target: string): string {
	return `${target}.lock`;
}

/** ELOCKED 错误（message/fields 照抄 proper-lockfile）。 */
function elocked(target: string): Error {
	return Object.assign(new Error("Lock file is already being held"), { code: "ELOCKED", file: target });
}

// ──────────────────── 属主记录（BG3-01 残留锁自动恢复判据载体）────────────────────

/** 锁目录内属主记录文件名（记录 {"pid","pidStartTimeSec"}，写在锁目录内随目录同生共死）。 */
const OWNER_FILE_NAME = "owner.json";

/** 属主记录最小结构（pid 必填；start time 读不到时省略——判活降级为仅 kill(pid,0)）。 */
interface LockOwnerInfo {
	pid: number;
	pidStartTimeSec?: number;
}

/**
 * pid 判活镜像（零依赖约束下的 extension-protocol isPidAlive 同构：ESRCH = 已死，
 * EPERM = 存在但属其他用户仍视为活）。
 */
function isPidAliveMirror(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return errCode(err) === "EPERM";
	}
}

/**
 * 读进程 start time（epoch 秒）镜像（extension-protocol getProcessStartTimeSec 同构：
 * ps -o lstart= 跨 macOS/Linux；undefined = 进程不存在 / ps 不可用 / 输出不可解析，
 * 调用方按保守方向处理）。
 */
function readPidStartTimeSecMirror(pid: number): number | undefined {
	let result;
	try {
		result = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8" });
	} catch {
		return undefined;
	}
	if (result.error || result.status !== 0 || !result.stdout) return undefined;
	const ms = Date.parse(result.stdout.trim());
	return Number.isNaN(ms) ? undefined : Math.floor(ms / 1_000);
}

/**
 * 属主进程死亡判定（确定性事实，非时间窗）：kill(pid,0) ESRCH → 死；活着但 start
 * time 与记录值不匹配 → 原 pid 已死且被复用（同样判死）。start time 缺失/读不到时
 * 只按判活结果（保守：不确定死就不清理）。
 */
function ownerIsDead(owner: LockOwnerInfo): boolean {
	if (!isPidAliveMirror(owner.pid)) return true;
	if (owner.pidStartTimeSec === undefined) return false;
	const actual = readPidStartTimeSecMirror(owner.pid);
	return actual !== undefined && actual !== owner.pidStartTimeSec;
}

/** 读锁目录内属主记录；缺失/损坏/字段非法 → undefined（调用方保守不动）。 */
function readOwnerInfo(lockfilePath: string): LockOwnerInfo | undefined {
	let raw: string;
	try {
		raw = readFileSync(join(lockfilePath, OWNER_FILE_NAME), "utf8").trim();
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

/**
 * 写属主记录（acquire 成功后立即调）：本进程 pid + 当前 start time。写失败不阻断
 * 持锁（互斥本体已成立）；代价 = 本进程崩溃残留时读侧属主信息缺失保守不动（恢复
 * 退回人工删锁），失败留 stderr 痕（零依赖约束无 logger）。
 */
function writeOwnerInfo(lockfilePath: string): void {
	const pidStartTimeSec = readPidStartTimeSecMirror(process.pid);
	const owner: LockOwnerInfo = { pid: process.pid, ...(pidStartTimeSec !== undefined ? { pidStartTimeSec } : {}) };
	try {
		writeFileSync(join(lockfilePath, OWNER_FILE_NAME), `${JSON.stringify(owner)}\n`, "utf8");
	} catch (err) {
		process.stderr.write(
			`[file-lock] owner record write failed for ${lockfilePath}: ${errCode(err) ?? err}\n`,
		);
	}
}

/**
 * 残留锁清理判定（BG3-01）：属主记录可读且属主已死 → 递归删锁目录（含属主记录）
 * 返回 true；属主记录缺失（proper-lockfile 形态 / 旧版残留）/ 属主活著 / 删失败 →
 * false（保守不动）。返回 true 后调用方有界重试 acquire 一次。
 */
function cleanupDeadOwnerLock(lockfilePath: string): boolean {
	const owner = readOwnerInfo(lockfilePath);
	if (owner === undefined || !ownerIsDead(owner)) return false;
	try {
		rmSync(lockfilePath, { recursive: true, force: true });
	} catch (err) {
		process.stderr.write(
			`[file-lock] dead-owner lock cleanup failed for ${lockfilePath}: ${errCode(err) ?? err}\n`,
		);
		return false;
	}
	return true;
}

/** Node fs 错误 code 收窄（in 收窄，禁 as 断言——taste/no-unsafe-cast）。 */
function errCode(err: unknown): string | undefined {
	return err instanceof Error && "code" in err && typeof err.code === "string" ? err.code : undefined;
}

/** 锁前确保父目录存在（mkdir lockfile 需要；recursive 对已存在目录静默成功）。 */
async function ensureParentDir(target: string): Promise<void> {
	await mkdir(dirname(target), { recursive: true });
}

// ──────────────────────── graceful exit 兜底（照抄 signal-exit 清理语义） ────────────────────────

/** 当前进程持有的活跃锁（lockfilePath 集合）。release 时同步出表。 */
const activeLocks = new Set<string>();

let exitHookInstalled = false;

/**
 * 进程退出点配对清理（模块级注册一次）：exit handler 内只能同步操作，用 rmdirSync。
 * 单把锁清理失败不阻断其余锁清理——进程已终止，无恢复动作；零依赖约束下无 logger，
 * 失败经内置 stderr 留痕（锁残留由人工删除恢复，见头注释覆盖范围边界）。
 */
function installExitHook(): void {
	if (exitHookInstalled) return;
	exitHookInstalled = true;
	process.on("exit", () => {
		for (const lockfilePath of activeLocks) {
			// 先删属主记录再 rmdir（目录非空 rmdir 会 ENOTEMPTY）；均容 ENOENT
			try {
				unlinkSync(join(lockfilePath, OWNER_FILE_NAME));
			} catch {
				/* ENOENT 容忍（已不存在） */
			}
			try {
				rmdirSync(lockfilePath);
			} catch (err) {
				// 进程已终止，无恢复动作；留痕不阻断其余锁清理（残留锁由下一次 acquire
				// 按属主死亡事实自动恢复，BG3-01）
				process.stderr.write(
					`[file-lock] exit-hook cleanup failed for ${lockfilePath}: ${errCode(err) ?? err}\n`,
				);
			}
		}
		activeLocks.clear();
	});
}

/** 单次释放（删属主记录 + rmdir，均容忍 ENOENT——照抄 removeLock 容忍面）。 */
async function removeLockAsync(lockfilePath: string): Promise<void> {
	try {
		await unlink(join(lockfilePath, OWNER_FILE_NAME));
	} catch (err) {
		if (errCode(err) !== "ENOENT") throw err;
	}
	try {
		await rmdir(lockfilePath);
	} catch (err) {
		if (errCode(err) !== "ENOENT") throw err;
	}
}

/** removeLockAsync 的同步版。 */
function removeLockSync(lockfilePath: string): void {
	try {
		unlinkSync(join(lockfilePath, OWNER_FILE_NAME));
	} catch (err) {
		if (errCode(err) !== "ENOENT") throw err;
	}
	try {
		rmdirSync(lockfilePath);
	} catch (err) {
		if (errCode(err) !== "ENOENT") throw err;
	}
}

/** release 闭包：幂等（二调 no-op）；释放即出活跃锁表。 */
function makeRelease(lockfilePath: string): LockRelease {
	let released = false;
	return async () => {
		if (released) return;
		released = true;
		activeLocks.delete(lockfilePath);
		await removeLockAsync(lockfilePath);
	};
}

// ──────────────────────── 对外 API ────────────────────────

/**
 * 单次获取跨进程锁：成功返回 release（幂等）；锁被活著的属主持有时抛 code:"ELOCKED"
 * 错误（ELOCKED 不做自动重试循环——冲突即失败，重试编排属消费方）。崩溃残留（属主
 * 记录可读且属主已死）由本原语清理后有界重试一次（BG3-01，判定锚定属主死亡事实）。
 */
export async function acquireLock(filePath: string): Promise<LockRelease> {
	const target = resolveTarget(filePath);
	const lockfilePath = lockPathOf(target);
	await ensureParentDir(target);
	installExitHook();
	let acquired = false;
	try {
		await mkdir(lockfilePath);
		acquired = true;
	} catch (err) {
		if (errCode(err) !== "EEXIST") throw err;
		// BG3-01：属主已死（SIGKILL 崩溃残留）→ 清理残留锁后有界重试一次；重试仍冲突
		// 归 ELOCKED。属主活著/记录缺失 → 保守不动（不判活锁死、不夺 proper-lockfile 形态）
		if (cleanupDeadOwnerLock(lockfilePath)) {
			try {
				await mkdir(lockfilePath);
				acquired = true;
			} catch (retryErr) {
				if (errCode(retryErr) !== "EEXIST") throw retryErr;
			}
		}
	}
	if (!acquired) throw elocked(target);
	writeOwnerInfo(lockfilePath);
	activeLocks.add(lockfilePath);
	return makeRelease(lockfilePath);
}

/**
 * acquireLock 的同步版（sync 调用链专用；语义同 async 版，无事件循环依赖）。
 */
export function acquireLockSync(filePath: string): () => void {
	const target = resolveTarget(filePath);
	const lockfilePath = lockPathOf(target);
	mkdirSync(dirname(target), { recursive: true });
	installExitHook();
	let acquired = false;
	try {
		mkdirSync(lockfilePath);
		acquired = true;
	} catch (err) {
		if (errCode(err) !== "EEXIST") throw err;
		// BG3-01：属主已死（SIGKILL 崩溃残留）→ 清理残留锁后有界重试一次；重试仍冲突
		// 归 ELOCKED。属主活著/记录缺失 → 保守不动（不判活锁死、不夺 proper-lockfile 形态）
		if (cleanupDeadOwnerLock(lockfilePath)) {
			try {
				mkdirSync(lockfilePath);
				acquired = true;
			} catch (retryErr) {
				if (errCode(retryErr) !== "EEXIST") throw retryErr;
			}
		}
	}
	if (!acquired) throw elocked(target);
	writeOwnerInfo(lockfilePath);
	activeLocks.add(lockfilePath);
	let released = false;
	return () => {
		if (released) return;
		released = true;
		activeLocks.delete(lockfilePath);
		removeLockSync(lockfilePath);
	};
}
