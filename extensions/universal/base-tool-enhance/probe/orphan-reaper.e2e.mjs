/**
 * B11（orphan-reap 枝）：强杀/崩溃形态孤儿的 runtime reaper 收殓（轻量进程内驱动）。
 *
 * 场景（acceptance.md B11）：构造受控 registry 现场——探针自建 tmp session 存储树
 * `<dataDir>/ext-sessions/<sid>/background-tasks/registry.json`，条目 ownerPiPid =
 * 一个真实启动后即 SIGKILL 的进程（真死属主），任务 pid = 探针自 spawn 的活进程
 * （sleep 长命令，探针自己管生命周期）；经 tsx 只读驱动 runtime reaper 扫描函数
 * （reapAllSessionsBackgroundTasks，触发面 B——不改 packages/runtime 任何文件，
 * 相对 import 加载 TS 源码），断言：
 *   ① 触发面 B 扫描命中自建树（scannedDirs=1）且分支②孤儿补杀成立（killedOrphans=1）；
 *   ② 孤儿任务进程死（pid/进程组消失）；
 *   ③ registry 条目转 orphaned 终态（reason 缺省——成因不在 exited 枚举内）；
 *   ④ 二次扫描幂等 no-op（orphaned 终态跳过，不再补杀）；
 *   ⑤ 探针自清理 tmp 树。
 *
 * 属主判定契约：reaper 按 ownerPiPid 属主三分支（①活跳过/②补杀含 pid 复用防御/
 * ③终态收尾）——本探针走分支②主路径（pidStartTime 登记协议 ps 原语实测值，精确
 * 匹配防复用校验通过）。
 *
 * 驱动形态：runtime 相对导入使用 `.js` 说明符指向 `.ts` 源文件，须 tsx 加载——探针
 * 以 `node <本文件>` 为入口（acceptance.md B11 契约），plain node 下自动经仓库根
 * node_modules/.bin/tsx 重执行自身（一次，env 守卫防递归）。
 *
 * 用法：node extensions/universal/base-tool-enhance/probe/orphan-reaper.e2e.mjs
 * 环境变量：PROBE_KEEP=1 保留现场目录。
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const HERE = import.meta.dirname;
const REPO_ROOT = resolve(HERE, "../../../..");

// ── plain node → tsx 重执行壳（runtime 源的 .js→.ts 导入映射需要 tsx loader）──
if (process.env.B11_TSX_WRAPPER !== "1") {
	const tsxBin = join(REPO_ROOT, "node_modules", ".bin", "tsx");
	const result = spawnSync(tsxBin, [import.meta.filename], {
		stdio: "inherit",
		env: { ...process.env, B11_TSX_WRAPPER: "1" },
	});
	process.exit(result.status ?? (result.error ? 1 : 1));
}

// ── 以下主体在 tsx 加载态运行 ──

const reaperUrl = new URL("../../../../packages/runtime/src/services/session/background-task-reaper.ts", import.meta.url);
const { reapAllSessionsBackgroundTasks } = await import(reaperUrl.pathname);
// 协议原语（与 reaper 默认 deps 同源单一实现）：ps start time + registry 字节契约
const proto = await import("@zhushanwen/extension-protocol/background-task");

import { assertCheck, cleanupProbeRoot, makeProbeRoot, pollUntil } from "./lib/pi-rpc.mjs";

/** 合法 sessionId 形态（runtime isPiSessionId 滤网：`^[A-Za-z0-9]([A-Za-z0-9._-]*[A-Za-z0-9])?$`）。 */
const SESSION_ID = "b11f0e4d-2c8a-4b7e-9d61-5f3a8c2e7b90";

/** pid 存活判定（负 pid = 进程组整体；ESRCH = 死）。 */
function isGroupAlive(pid) {
	try {
		process.kill(-pid, 0);
		return true;
	} catch {
		return false;
	}
}

let exitCode = 0;
const root = makeProbeRoot("b11");
/** 探针自 spawn 的孤儿任务进程（收尾兜底补杀）。 */
let orphanTask = null;
try {
	const { spawn } = await import("node:child_process");
	const { writeFileSync } = await import("node:fs");
	const dataDir = root.dataDir;
	const agentDir = join(dataDir, "agent"); // runtime 契约入参：getPiAgentDir() = <dataDir>/agent，reaper 剥一层取 dataDir

	// ① 真死属主：真实进程启动后即 SIGKILL（属主死亡 = reaper 孤儿身份判定的事实源）
	const owner = spawn("sleep", ["300"], { detached: true, stdio: "ignore" });
	const ownerPiPid = owner.pid;
	assertCheck(Number.isInteger(ownerPiPid) && ownerPiPid > 0, "owner process spawned", `pid=${ownerPiPid}`);
	await pollUntil(() => {
		try {
			process.kill(ownerPiPid, 0);
			return true;
		} catch {
			return false;
		}
	}, 5_000, "owner process alive before SIGKILL");
	process.kill(ownerPiPid, "SIGKILL");
	await pollUntil(() => {
		try {
			process.kill(ownerPiPid, 0);
			return false;
		} catch {
			return true;
		}
	}, 5_000, "owner process dead after SIGKILL");
	console.log(`[b11] dead owner constructed: pid=${ownerPiPid} (real process, SIGKILLed)`);

	// ② 孤儿任务进程：探针自 spawn 的活进程（detached 自成进程组，与 bte 任务同形态）
	orphanTask = spawn("sleep", ["120"], { detached: true, stdio: "ignore" });
	const taskPid = orphanTask.pid;
	await pollUntil(() => {
		try {
			process.kill(taskPid, 0);
			return true;
		} catch {
			return false;
		}
	}, 5_000, "orphan task process alive");
	const pidStartTime = proto.getProcessStartTimeSec(taskPid);
	assertCheck(typeof pidStartTime === "number", "task pid start time read via protocol ps primitive", String(pidStartTime));
	assertCheck(isGroupAlive(taskPid), "orphan task process group alive before reap", `pgid=${taskPid}`);

	// ③ 受控 registry 现场（协议字节契约：serializeRegistryFile + 原子写；条目 schema
	// 与 bte 写侧逐字段一致——running 活跃态 + ownerPiPid 真死属主 + pidStartTime 精确登记）
	const taskId = `bt-b11-${Date.now().toString(36)}`;
	const bgDir = join(dataDir, "ext-sessions", SESSION_ID, "background-tasks");
	mkdirSync(bgDir, { recursive: true });
	const registryPath = join(bgDir, "registry.json");
	const entry = {
		taskId,
		pid: taskPid,
		command: "sleep 120",
		outputFile: join(bgDir, `${taskId}.log`),
		startedAt: Date.now(),
		state: "running",
		ownerPiPid,
		sessionId: SESSION_ID,
		pidStartTime,
	};
	proto.atomicWriteRegistry(registryPath, proto.serializeRegistryFile([entry]));
	console.log(`[b11] registry crafted: ${registryPath} (entry taskId=${taskId} pid=${taskPid} ownerPiPid=${ownerPiPid} state=running)`);

	// ④ 只读驱动 runtime reaper（触发面 B：全量扫描 ext-sessions 一级 sid 目录）
	const result = await reapAllSessionsBackgroundTasks(agentDir);
	console.log(`[b11] reaper trigger-face-B result: ${JSON.stringify(result)}`);
	assertCheck(result.scannedDirs === 1, "scan hit the crafted session tree", `scannedDirs=${result.scannedDirs}`);
	assertCheck(result.ownerAliveSkipped === 0, "no owner-alive skip (owner truly dead)", `ownerAliveSkipped=${result.ownerAliveSkipped}`);
	assertCheck(result.killedOrphans === 1, "orphan kill branch fired (killedOrphans=1)", `killedOrphans=${result.killedOrphans}`);

	// ⑤ 孤儿任务进程死（补杀 = 整进程组）
	await pollUntil(() => !isGroupAlive(taskPid), 10_000, `orphan task process group death for pid=${taskPid}`);
	assertCheck(!isGroupAlive(taskPid), "orphan task process group is dead", `pgid=${taskPid}`);
	console.log(`[b11] orphan task killed by reaper: pgid=${taskPid}`);

	// ⑥ registry 条目转 orphaned 终态（reason 缺省——成因不在 exited 枚举内）
	const terminalEntry = await pollUntil(() => {
		const parsed = JSON.parse(readFileSync(registryPath, "utf8"));
		return parsed.entries.find((e) => e.taskId === taskId && (e.state === "orphaned" || e.state === "exited"));
	}, 5_000, `registry orphaned terminal entry for ${taskId}`);
	assertCheck(terminalEntry.state === "orphaned", "registry entry orphaned", terminalEntry.state);
	assertCheck(terminalEntry.reason === undefined, "orphaned entry keeps reason absent", JSON.stringify(terminalEntry.reason));
	console.log(`[b11] registry terminal: state=${terminalEntry.state} endedAt=${terminalEntry.endedAt}`);

	// ⑦ 二次扫描幂等 no-op（orphaned 终态跳过——收殓幂等性的构造性来源）
	const second = await reapAllSessionsBackgroundTasks(agentDir);
	console.log(`[b11] second scan result: ${JSON.stringify(second)}`);
	assertCheck(second.killedOrphans === 0 && second.finalizedOrphans === 0 && second.ownerAliveSkipped === 0, "second scan is a no-op", JSON.stringify(second));
	const after = JSON.parse(readFileSync(registryPath, "utf8")).entries.find((e) => e.taskId === taskId);
	assertCheck(after.state === "orphaned", "entry stays orphaned after second scan", after.state);

	console.log("PROBE PASS B11 orphan-reaper");
} catch (err) {
	exitCode = 1;
	console.error(`PROBE FAIL B11 orphan-reaper: ${err.message}`);
} finally {
	// 失败路径兜底：探针自 spawn 的任务进程按组补杀（成功路径此组已被 reaper 杀掉，no-op）
	if (orphanTask?.pid) {
		try {
			process.kill(-orphanTask.pid, "SIGKILL");
		} catch {
			try {
				process.kill(orphanTask.pid, "SIGKILL");
			} catch {
				/* 已死 */
			}
		}
	}
	if (exitCode === 0) {
		cleanupProbeRoot(root.root);
		if (process.env.PROBE_KEEP !== "1") {
			assertCheck(!existsSync(root.root), "probe tmp tree cleaned up", root.root);
		}
	} else {
		cleanupProbeRoot(root.root);
	}
}
process.exit(exitCode);
