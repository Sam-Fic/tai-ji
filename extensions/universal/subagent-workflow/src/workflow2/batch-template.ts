/**
 * workflow2 内置 batch.js 模板路径（subagent_batch 固定执行体）。
 *
 * batch.js 是构建期自包含单文件（零本地 require），实体在
 * packages/subagent-core/workflows/batch.js；打包态随 bundle-extensions 整目录
 * staged 到扩展包同级 `workflows/`。本文件是双形态解析单点（先 npm 解析后 staged
 * 兄弟目录），scriptSource 首帧冻结后磁盘文件可被改写/删除——执行只认首帧快照（I3）。
 */

import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** staged 形态候选：扩展 bundle 同级 workflows/（bundle-extensions 整目录复制）。 */
function stagedSiblingPath(): string {
	// 本文件编译后与 index.js 同目录（src/workflow2/ 平铺进 bundle）；两级上跳 = 扩展包根。
	return join(dirname(fileURLToPath(import.meta.url)), "..", "..", "workflows", "batch.js");
}

/** 源码形态候选：npm 解析 subagent-core 包的 workflows/batch.js（repo dev）。 */
function npmResolvedPath(): string | undefined {
	try {
		return createRequire(import.meta.url).resolve("@zhushanwen/subagent-core/workflows/batch.js");
	} catch {
		return undefined;
	}
}

/** 内置批量模板绝对路径（双形态候选按序首个存在者；都不存在给可操作错误）。 */
export function builtinBatchTemplatePath(): string {
	const candidates = [npmResolvedPath(), stagedSiblingPath()].filter((p): p is string => typeof p === "string");
	for (const candidate of candidates) {
		if (existsSync(candidate)) return candidate;
	}
	throw new Error(
		`builtin batch.js template not found (tried: ${candidates.join(", ")}). ` +
			"Recovery: rebuild the extension bundle (scripts/bundle-extensions.mjs) or reinstall @zhushanwen/subagent-core.",
	);
}
