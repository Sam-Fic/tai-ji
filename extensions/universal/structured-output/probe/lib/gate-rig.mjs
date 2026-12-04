/**
 * B8/B9 交付门禁探针共享装配基座（subagent-bash-bg delivery-gate，轻量形态）。
 *
 * 进程内装配真实双扩展（零 mock 扩展、零 mock pi 进程——pi 二进制不参与；工具
 * 定义 / 槽 / 单例任务表 / spawn 链全真，jiti 装载真实 TS 源码，参照 bte B2/B3
 * 探针的进程内驱动形态）：
 *   ① bte default(pi-mock) 真实装配 → 进程级槽挂上活跃后台任务查询（G3 数据源）；
 *   ② structured-output default(pi-mock) 真实装配（PI_WORKFLOW_SCHEMA 注入权威
 *      schema）→ 注册 workflow 变体 structured_output 工具定义；
 *   ③ 真实 spawnBackgroundTask 起短 sleep → 单例表活跃条目经槽可达。
 *
 * 隔离面：TAIJI_AGENT_DATA_DIR → 探针自建 mkdtemp 目录（registry 落其下），自清理，
 * 幂等可重跑。判定读对外可观察事实：工具返回的错误标记/文案内容 + registry.json
 * 终态 + 槽查询计数。
 *
 * 用法：node extensions/universal/structured-output/probe/delivery-gate-<case>.e2e.mjs
 * 环境变量：PROBE_KEEP=1 保留现场目录。
 */

import { createJiti } from "jiti";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

/** 探针工作根：mkdtemp 目录收纳 dataDir（registry 树）与后台命令 cwd。 */
export function makeGateProbeRoot(tag) {
	const root = mkdtempSync(`so-probe-${tag}-`);
	mkdirSync(join(root, "cwd"), { recursive: true });
	return {
		root,
		cwd: join(root, "cwd"),
		dataDir: join(root, "data"),
	};
}

export function cleanupGateProbeRoot(root) {
	if (process.env.PROBE_KEEP === "1") {
		console.log(`[probe] PROBE_KEEP=1 — kept at ${root}`);
		return;
	}
	try {
		rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	} catch (err) {
		console.log(`[probe] cleanup failed (best-effort): ${err.message}`);
	}
}

/** 统一断言报告：失败抛错（exit 1），全过逐条打印。 */
export function assertCheck(ok, label, detail = "") {
	if (!ok) {
		throw new Error(`CHECK FAIL: ${label}${detail ? ` — ${detail}` : ""}`);
	}
	console.log(`[check] PASS ${label}${detail ? ` — ${detail}` : ""}`);
}

/** 条件轮询（最小间隔 250ms，谓词驱动——非盲等）。 */
export async function pollUntil(predicate, timeoutMs, label) {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = await predicate();
		if (value) return value;
		if (Date.now() > deadline) {
			throw new Error(`probe poll timeout ${timeoutMs}ms: ${label}`);
		}
		await new Promise((r) => setTimeout(r, 250));
	}
}

function createMockPi(label, options = {}) {
	const registeredTools = [];
	return {
		label,
		registeredTools,
		registerTool: (def) => registeredTools.push(def),
		registerCommand: () => {},
		on: () => () => {},
		appendEntry: () => {
			if (options.notifyUnavailable) throw new Error("probe: session journal unwritable (forced)");
		},
		events: { emit: () => {}, on: () => () => {} },
		sendMessage: () => {
			// notifyUnavailable = 通知通道失效形态（投递永远无回执 → 结果面保持未处置）。
			// N1 后「通知送达」本身就是收取事实，因此「已退出未读」形态只能在不送达时构造。
			if (options.notifyUnavailable) throw new Error("probe: notify channel unavailable (forced)");
		},
	};
}

/**
 * 进程内装配真实双扩展。全部 import 走同一 jiti 实例（同模块缓存 ⇒ bte 装配闭包、
 * spawnBackgroundTask 直调、structured-output 工具定义共享同一 task-store 单例表
 * 与同一进程级槽——与生产同进程语义一致）。
 */
export async function assembleGateRig({ schemaJson, notifyUnavailable = false }) {
	const mockPiOptions = { notifyUnavailable };
	// jiti 入口锚在本文件（structured-output/probe/lib/），相对路径可同时达
	// 本包 src 与兄弟扩展 bte src。
	const jiti = createJiti(import.meta.url);
	// 锚点 = probe/lib/：本包 src 走 ../../，兄弟扩展 bte 走 ../../../
	const bteDefault = (await jiti.import("../../../base-tool-enhance/src/index.ts")).default;
	const soDefault = (await jiti.import("../../src/index.ts")).default;
	const soIndex = await jiti.import("../../src/index.ts");
	const { spawnBackgroundTask } = await jiti.import(
		"../../../base-tool-enhance/src/background/spawn-background.ts",
	);
	const { createBashKillToolDefinition } = await jiti.import(
		"../../../base-tool-enhance/src/bash-kill-tool.ts",
	);
	const { createBashOutputToolDefinition } = await jiti.import(
		"../../../base-tool-enhance/src/bash-output-tool.ts",
	);
	const { clearTaskStoreForTest, registerSpawnedTask, finalizeTask } = await jiti.import(
		"../../../base-tool-enhance/src/background/task-store.ts",
	);
	const { getActiveBackgroundTaskQuery } = await jiti.import("@zhushanwen/extension-protocol");

	// ① bte 真实装配（挂槽在本进程即刻生效）
	const btePi = createMockPi("bte", mockPiOptions);
	bteDefault(btePi);

	// ② structured-output 真实装配（PI_WORKFLOW_SCHEMA 注入权威 schema → workflow 变体）
	const prevSchema = process.env.PI_WORKFLOW_SCHEMA;
	process.env.PI_WORKFLOW_SCHEMA = schemaJson;
	const soPi = createMockPi("structured-output", mockPiOptions);
	try {
		soDefault(soPi);
	} finally {
		if (prevSchema === undefined) delete process.env.PI_WORKFLOW_SCHEMA;
		else process.env.PI_WORKFLOW_SCHEMA = prevSchema;
	}
	const tool = soPi.registeredTools.find((d) => d.name === "structured_output");
	if (!tool) {
		throw new Error(
			`rig: structured_output tool not registered (tools: ${soPi.registeredTools.map((d) => d.name).join(", ")})`,
		);
	}

	// ① 验证槽已挂上（bte 装配即挂，缺席 = 装配链断裂）
	if (getActiveBackgroundTaskQuery() === undefined) {
		throw new Error("rig: bte assembly did not mount the active background task query slot");
	}

	return {
		soIndex,
		tool,
		bashKill: createBashKillToolDefinition(),
		// D1-1：收取动作的真实入口（详情读取写 resultSettledAt 事实）
		bashOutput: createBashOutputToolDefinition(),
		slotQuery: getActiveBackgroundTaskQuery,
		spawnTask: (opts) =>
			spawnBackgroundTask({
				maxConcurrent: 8,
				...opts,
			}),
		clearTaskStore: clearTaskStoreForTest,
		// 直驱单例表（隔离机制探针用：绕过 spawn/exit 边沿，构造无通知送达的终态条目）
		registerSpawnedTask,
		finalizeTask,
	};
}

/** 工具结果文本聚合。 */
export function resultText(result) {
	return (result.content ?? [])
		.filter((b) => b.type === "text")
		.map((b) => b.text ?? "")
		.join("\n");
}

/** registry.json 全量条目（判定权威源；原子写窗口不可读由轮询兜住）。 */
export function readRegistryEntries(dataDir) {
	const sessionsRoot = join(dataDir, "ext-sessions");
	if (!existsSync(sessionsRoot)) return [];
	const entries = [];
	for (const sessionId of readdirSync(sessionsRoot)) {
		const path = join(sessionsRoot, sessionId, "background-tasks", "registry.json");
		try {
			const parsed = JSON.parse(readFileSync(path, "utf8"));
			if (Array.isArray(parsed?.entries)) entries.push(...parsed.entries);
		} catch {
			/* 原子写窗口内短暂不可读——轮询兜住 */
		}
	}
	return entries;
}

/** 终态谓词（BackgroundTaskState：running/killing 活跃；exited/orphaned 终态）。 */
export function isTerminalState(state) {
	return state === "exited" || state === "orphaned";
}

/** 收尾补杀：按 registry pid 进程组 SIGKILL（留终态写侧由 exit 边沿完成）。 */
export function killEntryByPid(pid) {
	try {
		process.kill(-pid, "SIGKILL");
	} catch {
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			/* 已死 */
		}
	}
}
