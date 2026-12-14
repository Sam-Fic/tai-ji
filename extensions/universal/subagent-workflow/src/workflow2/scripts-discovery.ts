/**
 * workflow 脚本发现（workflow-redesign trunk，UC-01 最小面）。
 *
 * 扇描内置（packages/subagent-core/workflows/）+ 项目（.pi/workflows/）+ 用户（~/.pi/agent/workflows/）目录，
 * 逐文件经 parseResourceMeta 提取 @pi-meta；损坏脚本以具名 invalids 显式回传，
 * 不阻塞其余脚本注入（api.md UC-01 / before_agent_start 降级行为）。
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { parseResourceMeta, type WorkflowMeta } from "@zhushanwen/subagent-core";

export type DiscoveredWorkflowScript = {
	path: string;
	/** null = @pi-meta 缺失或损坏（invalids 通道）。 */
	meta: WorkflowMeta | null;
	source: "builtin" | "project" | "user";
};

/** 向上探测 workspace 根的最大层数（package.json/git 标记；覆盖常规嵌套深度）。 */
const WORKSPACE_ROOT_PROBE_DEPTH = 6;

/** 项目级脚本目录（workspaceRoot/.pi/workflows；从 cwd 向上找 package.json/git 根，缺省 cwd）。 */
function projectWorkflowsDir(): string {
	let dir = process.cwd();
	for (let i = 0; i < WORKSPACE_ROOT_PROBE_DEPTH; i++) {
		if (existsSync(join(dir, "package.json")) || existsSync(join(dir, ".git"))) {
			return join(dir, ".pi", "workflows");
		}
		const parent = dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return join(process.cwd(), ".pi", "workflows");
}

/** 用户级脚本目录（pi 布局 ~/.pi/agent/workflows；PI_CODING_AGENT_DIR 注入时跟随）。 */
function userWorkflowsDir(): string {
	const agentDir = process.env.PI_CODING_AGENT_DIR;
	if (agentDir !== undefined && agentDir !== "") return join(agentDir, "workflows");
	return join(homedir(), ".pi", "agent", "workflows");
}

/** 文件头注释块的 @pi-meta 提取（parseResourceMeta 单点；kind=workflow）。 */
function metaOf(path: string): WorkflowMeta | null {
	try {
		const meta = parseResourceMeta(readFileSync(path, "utf8"), "workflow");
		return meta?.kind === "workflow" ? meta : null;
	} catch {
		return null;
	}
}

/**
 * 扫描全部源（内置 batch + 项目 + 用户），同名去重保序（builtin → project → user）。
 */
export function discoverWorkflowScripts(builtinBatchPath: string): DiscoveredWorkflowScript[] {
	const scripts = new Map<string, DiscoveredWorkflowScript>();
	if (existsSync(builtinBatchPath)) {
		scripts.set("batch", { path: builtinBatchPath, meta: metaOf(builtinBatchPath), source: "builtin" });
	}
	for (const [source, dir] of [
		["project", projectWorkflowsDir()],
		["user", userWorkflowsDir()],
	] as const) {
		if (!existsSync(dir)) continue;
		let entries: string[];
		try {
			entries = readdirSync(dir);
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (!entry.endsWith(".js") || entry.startsWith(".")) continue;
			const path = join(dir, entry);
			const name = entry.replace(/\.js$/, "");
			if (scripts.has(name)) continue;
			scripts.set(name, { path, meta: metaOf(path), source });
		}
	}
	return [...scripts.values()];
}
