/**
 * bte 真机探针共享基座（subagent-bash-bg trunk 切片 T1/T2/T3）。
 *
 * 驱动真实宿主 = 本机 pi 二进制（PATH 解析）以 --mode rpc 加载 bte 扩展真实源码
 * （extensions/universal/base-tool-enhance/index.ts，经 jiti 转译）。探针不 mock
 * 扩展、不 mock pi——pi 进程、扩展闭包、后台任务 spawn 链全真。
 *
 * 隔离面（每条 case 自建自清，幂等可重跑）：
 *   - PI_CODING_AGENT_DIR → 探针自建 agentDir（models.json / auth.json 从真实
 *     ~/.pi/agent 复制——凭据可用且 config/ 写入不触碰真实用户配置；bte 配置文件
 *     路径契约 = <agentDir>/config/base-tool-enhance-ext-config.json，llm-shared
 *     getConfigPath 单点，不是 dataDir——dispatch 文中「dataDir 的 config/」按
 *     config.ts:40 机制修正为 agentDir）
 *   - TAIJI_AGENT_DATA_DIR → 探针自建 dataDir（registry 落
 *     <dataDir>/ext-sessions/<sessionId>/background-tasks/registry.json）
 *   - --session-dir → 探针自建 sessions 目录
 *   - spawn cwd → 探针自建 workDir（命令真实执行处）
 *
 * subagent 形态 = spawn env 注入 TAIJI_AGENT_SUBAGENT=1（与引擎 spawn 链同值，
 * ext-guards isSubagentProcess 判据等价命中——fact-check A1）；主进程形态不注入。
 *
 * 模型依赖：PROBE_MODEL 环境变量覆盖；缺省探测本机 pi 可用模型
 * （`pi --list-models` 真实输出，偏好 mimo 系，取不到列表首行）。prompt 经真实
 * 模型驱动工具调用，带有限次重试护栏（模型不依 prompt 产生目标工具调用时换更强
 * 指令重发，上限 3 次尝试）。
 */

import { spawn, execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	copyFileSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/** 仓库根（probe/lib → 上四级）。 */
export const REPO_ROOT = resolve(import.meta.dirname, "../../../../..");

/** 受测扩展入口（真实源码，pi 经 jiti 加载；-ne 下显式 -e 唯一扩展）。 */
export const BTE_EXTENSION_PATH = join(REPO_ROOT, "extensions/universal/base-tool-enhance/index.ts");

/** 真实 agentDir（模型凭据来源；探测与复制只读，绝不写回）。 */
function realAgentDir() {
	return process.env.PI_CODING_AGENT_DIR || join(process.env.HOME, ".pi", "agent");
}

/**
 * 探测本机 pi 可用模型：PROBE_MODEL 优先；缺省解析 `pi --list-models` 真实输出
 * （表列 provider/model），偏好序列命中取之，否则取列表首行。
 */
export function resolveProbeModel() {
	if (process.env.PROBE_MODEL) return process.env.PROBE_MODEL;
	let out;
	try {
		out = execFileSync("pi", ["--list-models"], { encoding: "utf8", timeout: 60_000 });
	} catch (err) {
		throw new Error(`probe: pi --list-models failed (${err.message}); set PROBE_MODEL=<provider/model>`);
	}
	const rows = out
		.split("\n")
		.map((l) => l.trim())
		.filter((l) => l && !l.startsWith("provider")); // 首行表头
	if (rows.length === 0) {
		throw new Error("probe: pi --list-models returned no rows; set PROBE_MODEL=<provider/model>");
	}
	const ids = rows.map((l) => l.split(/\s+/).slice(0, 2).join("/"));
	// 偏好首选举经真机验证的 boolean 传参模型（2026-12-02 探针实测）：mimo 系把
	// boolean 序列化成字符串 "true"（schema 外形态，工具路由 background===true 不命中——
	// 主进程与 subagent 同行为，非进程形态差异），不作为本探针默认；序列中的 mimo
	// 备选保留（PROBE_MODEL 可显式指定）
	const preferred = [
		"zai-coding-cn/glm-5.3-flash",
		"deepseek/deepseek-flash",
		"stepfun/step-3.5-flash",
		"xiaomi-token-plan-cn/mimo-v2.6-flash",
	];
	for (const p of preferred) {
		if (ids.includes(p)) return p;
	}
	return ids[0];
}

/**
 * 自建隔离 agentDir：复制真实 models.json / auth.json（凭据可用），建 config/ 目录
 * 供 bte 配置写入。返回 { agentDir }。
 */
export function createIsolatedAgentDir(workDir) {
	const agentDir = join(workDir, "agent");
	mkdirSync(join(agentDir, "config"), { recursive: true });
	for (const name of ["models.json", "auth.json"]) {
		const src = join(realAgentDir(), name);
		if (existsSync(src)) copyFileSync(src, join(agentDir, name));
	}
	return agentDir;
}

/** 写 bte 配置文件（<agentDir>/config/base-tool-enhance-ext-config.json）。 */
export function writeBteConfig(agentDir, config) {
	const path = join(agentDir, "config", "base-tool-enhance-ext-config.json");
	writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`, "utf8");
	return path;
}

/** 探针工作根：一个 mkdtemp 目录收纳 sessions / dataDir / agentDir / 命令 cwd。 */
export function makeProbeRoot(tag) {
	const root = mkdtempSync(join(tmpdir(), `bte-probe-${tag}-`));
	mkdirSync(join(root, "cwd"), { recursive: true });
	mkdirSync(join(root, "sessions"), { recursive: true });
	return {
		root,
		cwd: join(root, "cwd"),
		sessions: join(root, "sessions"),
		dataDir: join(root, "data"),
		agentDir: null, // createIsolatedAgentDir 后填充
	};
}

/** 尽力清理探针目录（PROBE_KEEP=1 时保留现场供排障）。 */
export function cleanupProbeRoot(root) {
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

/**
 * 驱动一轮真实 pi RPC 会话。
 *
 * @param opts.root makeProbeRoot 返回值
 * @param opts.model provider/model
 * @param opts.subagent true = 注入 TAIJI_AGENT_SUBAGENT=1（subagent 形态）
 * @param opts.onEvent 可选事件观察钩子
 * 返回 { sendPrompt, events, close, stderrTail }
 *   - sendPrompt(msg, timeoutMs) → 等 agent_settled（限次护栏由调用方编排重试）
 *   - events: 全部 AgentSessionEvent（rpc JSONL）
 *   - close(): 终止 pi（进程组 SIGKILL，含前台 bash 子进程）
 */
export function spawnPiSession({ root, model, subagent = false, onEvent }) {
	const env = {
		...process.env,
		PI_CODING_AGENT_DIR: root.agentDir,
		PI_CODING_AGENT_SESSION_DIR: root.sessions,
		TAIJI_AGENT_DATA_DIR: root.dataDir,
	};
	if (subagent) env.TAIJI_AGENT_SUBAGENT = "1";
	else delete env.TAIJI_AGENT_SUBAGENT;

	const child = spawn(
		"pi",
		[
			"-ne", // 必带：跳过 settings 清单扩展发现（防 npm 版双载，AGENTS [HISTORICAL] 事故纪律）
			"--mode", "rpc",
			"--session-dir", root.sessions,
			"--model", model,
			"--approve",
			"--offline",
			"--no-context-files",
			"--extension", BTE_EXTENSION_PATH,
		],
		{ cwd: root.cwd, env, stdio: ["pipe", "pipe", "pipe"], detached: true },
	);

	const events = [];
	let stderr = "";
	let buffer = "";
	const waiters = [];
	const settledCount = () => events.filter((e) => e.type === "agent_settled").length;

	child.stdout.on("data", (chunk) => {
		buffer += chunk.toString("utf8");
		for (;;) {
			const nl = buffer.indexOf("\n");
			if (nl < 0) break;
			const line = buffer.slice(0, nl).trim();
			buffer = buffer.slice(nl + 1);
			if (!line.startsWith("{")) continue; // 非 JSON 行（启动横幅）忽略
			try {
				const event = JSON.parse(line);
				events.push(event);
				onEvent?.(event);
				if (event.type === "agent_settled") {
					// 快照后清空原数组（不能直接清 —— pending 与 waiters 同引用会一起被清空）
					const pending = [...waiters];
					waiters.length = 0;
					for (const w of pending) w();
				}
			} catch {
				/* 截断行防御 */
			}
		}
	});
	child.stderr.on("data", (chunk) => {
		stderr += chunk.toString("utf8");
		if (stderr.length > 64_000) stderr = stderr.slice(-32_000);
	});

	const close = () => {
		try {
			if (child.exitCode === null && !child.killed) {
				try {
					process.kill(-child.pid, "SIGKILL"); // 进程组整组（含前台 bash 子进程）
				} catch {
					child.kill("SIGKILL");
				}
			}
		} catch {
			/* 已退出 */
		}
	};

	const sendPrompt = (message, timeoutMs = 240_000) =>
		new Promise((resolveSend, rejectSend) => {
			const target = settledCount() + 1;
			const timer = setTimeout(() => {
				const idx = waiters.indexOf(wrapped);
				if (idx >= 0) waiters.splice(idx, 1);
				rejectSend(
					new Error(
						`probe timeout ${timeoutMs}ms waiting for prompt ${target} to settle ` +
							`(events so far: ${events.map((e) => e.type).join(",")})`,
					),
				);
			}, timeoutMs);
			const wrapped = () => {
				clearTimeout(timer);
				resolveSend();
			};
			waiters.push(wrapped);
			child.stdin.write(`${JSON.stringify({ type: "prompt", id: `p${target}`, message })}\n`);
		});

	return { child, events, sendPrompt, close, stderrTail: () => stderr.slice(-4000) };
}

// ──────────────────────── 事件侧读取 ────────────────────────

/** tool_execution_start 集合（模型是否按 prompt 产生了目标工具调用——重试护栏判据）。 */
export function toolStarts(events, toolName) {
	return events.filter((e) => e.type === "tool_execution_start" && e.toolName === toolName);
}

/** tool_execution_end 的 result 文本拼接（bash/bash_kill/bash_output 同构）。 */
export function toolResultTexts(events, toolName) {
	return events
		.filter((e) => e.type === "tool_execution_end" && e.toolName === toolName)
		.map((e) => {
			const result = e.result ?? {};
			const content = Array.isArray(result.content) ? result.content : [];
			return content
				.filter((b) => b.type === "text")
				.map((b) => b.text ?? "")
				.join("\n");
		});
}

/** 从后台启动回执文本提取 task_id（startBackgroundAndReply 文案 `task_id: <id>`）。 */
export function extractTaskId(text) {
	const m = /task_id:\s*(\S+)/.exec(text ?? "");
	return m ? m[1] : undefined;
}

// ──────────────────────── registry 侧读取 ────────────────────────

/** registry.json 全路径集合（sessionId 事前未知，按 ext-sessions 一级目录枚举）。 */
export function findRegistryPaths(dataDir) {
	const base = join(dataDir, "ext-sessions");
	if (!existsSync(base)) return [];
	const out = [];
	for (const sid of readdirSync(base)) {
		const p = join(base, sid, "background-tasks", "registry.json");
		if (existsSync(p)) out.push(p);
	}
	return out;
}

/** 读 registry 条目全集（跨 sessionId 合并；解析失败返回空——判定由调用方轮询兜住）。 */
export function readAllEntries(dataDir) {
	const entries = [];
	for (const p of findRegistryPaths(dataDir)) {
		try {
			const parsed = JSON.parse(readFileSync(p, "utf8"));
			if (Array.isArray(parsed?.entries)) entries.push(...parsed.entries);
		} catch {
			/* 原子写窗口内短暂不可读——轮询兜住 */
		}
	}
	return entries;
}

/** 条件轮询（最小间隔 250ms，真实 fs/进程事实的确定性等待——非盲等：谓词驱动）。 */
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

/** 终态谓词（BackgroundTaskState：running/killing 活跃；exited/orphaned 终态）。 */
export function isTerminalState(state) {
	return state === "exited" || state === "orphaned";
}

/** 失败路径兜底：registry 内 running 条目的 pid 直接补杀（防 sleep 残留）。 */
export function killRunningTaskPids(dataDir) {
	for (const e of readAllEntries(dataDir)) {
		if (e.state === "running" || e.state === "killing") {
			try {
				process.kill(-e.pid, "SIGKILL");
			} catch {
				try {
					process.kill(e.pid, "SIGKILL");
				} catch {
					/* 已死 */
				}
			}
		}
	}
}

/**
 * 解除通道（裸 pi CLI 形态）：按 registry 条目 pid 杀后台命令进程组。bash_kill 工具
 * 是 exposure:"deferred"（模型不可直接调用，taiji 桌面经 codemode 宿主可达）——裸
 * pi RPC 无宿主工具，结构性不可达，故探针以同语义进程组信号驱动 exit 边沿收尾
 * （被验事实等价：running 条目 → 终态转移）。detached spawn 自成进程组，负 pid
 * 组杀优先，回退单 pid。
 */
export function killTaskEntry(entry) {
	try {
		process.kill(-entry.pid, "SIGKILL");
	} catch {
		try {
			process.kill(entry.pid, "SIGKILL");
		} catch {
			/* 已死 */
		}
	}
}

/** 会话收尾：补杀 running 后台任务（终态断言已过的场景是空集 no-op）+ 终止 pi。 */
export function closeProbeSession(pi, dataDir) {
	try {
		killRunningTaskPids(dataDir);
	} finally {
		pi?.close();
	}
}

/** 统一断言报告：失败抛错（exit 1），全过打印 PASS 行（exit 0 由调用方收尾）。 */
export function assertCheck(ok, label, detail = "") {
	if (!ok) {
		throw new Error(`CHECK FAIL: ${label}${detail ? ` — ${detail}` : ""}`);
	}
	console.log(`[check] PASS ${label}${detail ? ` — ${detail}` : ""}`);
}
