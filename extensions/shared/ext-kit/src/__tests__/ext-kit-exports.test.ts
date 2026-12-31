/**
 * @zhushanwen/pi-ext-kit 子路径导出面锁（trellis-case:case-b-extkit-exports-01）。
 *
 * 契约：原 4 个共享库（ext-guards / extension-logger / file-lock / llm-shared）合并后，
 * 每个旧导出符号都必须在对应子路径下逐名在场，且 package.json exports 指向的文件真实存在。
 */
import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import * as guards from "../guards/index.ts";
import * as logger from "../logger/index.ts";
import * as fileLock from "../file-lock/index.ts";
import * as fileLockCore from "../file-lock/lock-core.ts";
import * as llm from "../llm/index.ts";
import * as uiLocale from "../llm/ui-locale.ts";
import * as uiDictionary from "../llm/ui-dictionary.ts";
import * as config from "../config/index.ts";
import * as nodeExecutor from "../node-executor.ts";

const PKG_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

const EXPECTED_SUBPATHS = [
	"./guards",
	"./logger",
	"./file-lock",
	"./file-lock/core",
	"./llm",
	"./llm/ui-locale",
	"./llm/ui-dictionary",
	"./config",
	"./node-executor",
] as const;

const EXPECTED_SYMBOLS: Record<string, readonly string[]> = {
	"./guards": [
		"oncePerProcess",
		"_resetOncePerProcessForTest",
		"toErrorMessage",
		"isRecord",
		"isEnoentError",
		"isErrnoWithCode",
		"SUBAGENT_MARKER_ENV",
		"isSubagentProcess",
		"TAIJI_GUI_HOST_ENV",
		"isTaijiHost",
		"isTaijiGuiHost",
		"STALE_CTX_MARKER",
		"guardStaleCtx",
	],
	"./logger": ["setPiHandle", "createLogger", "getLogger", "resetExtLogCleanupForTest"],
	"./file-lock": ["withFileLockSync"],
	"./file-lock/core": ["acquireLock", "acquireLockSync"],
	"./llm": [
		"resolveModel",
		"parseModelRef",
		"getCurrentModelId",
		"normalizeModelSelector",
		"normalizeThinkingLevel",
		"callLLM",
		"joinTextBlocks",
		"extractText",
	],
	"./llm/ui-locale": ["readUiLocale", "DEFAULT_UI_LOCALE"],
	"./llm/ui-dictionary": ["createUiDictionary"],
	"./config": [
		"getConfigPath",
		"loadConfig",
		"saveConfig",
		"clearConfigCache",
		"migrateLegacyConfig",
		"readExtensionFeatures",
		"isFeatureEnabled",
		"ExtensionFeaturesFileError",
	],
	"./node-executor": [
		"NODE_EXEC_ENV",
		"NodeExecutorError",
		"resolveEngineNodeLaunch",
		"hostKindOf",
	],
};

const EXPORTED_KEYS: Record<string, readonly string[]> = {
	"./guards": Object.keys(guards),
	"./logger": Object.keys(logger),
	"./file-lock": Object.keys(fileLock),
	"./file-lock/core": Object.keys(fileLockCore),
	"./llm": Object.keys(llm),
	"./llm/ui-locale": Object.keys(uiLocale),
	"./llm/ui-dictionary": Object.keys(uiDictionary),
	"./config": Object.keys(config),
	"./node-executor": Object.keys(nodeExecutor),
};

type ExportsMap = Record<string, { types?: string; import?: string } | string>;

function readManifestExports(): ExportsMap {
	const parsed: unknown = JSON.parse(readFileSync(join(PKG_ROOT, "package.json"), "utf-8"));
	if (typeof parsed !== "object" || parsed === null || !("exports" in parsed)) {
		throw new Error("package.json 缺 exports 字段");
	}
	const exportsField = (parsed as { exports?: unknown }).exports;
	if (typeof exportsField !== "object" || exportsField === null) {
		throw new Error("package.json exports 非对象");
	}
	return exportsField as ExportsMap;
}

describe("pi-ext-kit 子路径导出面", () => {
	it("package.json exports 暴露 9 个子路径且目标文件真实存在", () => {
		const exportsField = readManifestExports();
		expect(Object.keys(exportsField).sort()).toEqual([...EXPECTED_SUBPATHS].sort());
		for (const subpath of EXPECTED_SUBPATHS) {
			const entry = exportsField[subpath];
			expect(entry, `exports 缺 ${subpath}`).toBeDefined();
			const targets = typeof entry === "string" ? [entry] : [entry.types, entry.import].filter(Boolean);
			expect(targets.length, `${subpath} 有导出目标`).toBeGreaterThan(0);
			for (const target of targets as string[]) {
				expect(existsSync(join(PKG_ROOT, target)), `${subpath} 目标不存在: ${target}`).toBe(true);
			}
		}
	});

	for (const subpath of EXPECTED_SUBPATHS) {
		it(`${subpath} 导出符号逐名在场`, () => {
			const keys = EXPORTED_KEYS[subpath];
			expect(keys, `${subpath} 模块可导入`).toBeDefined();
			for (const symbol of EXPECTED_SYMBOLS[subpath]) {
				expect(keys, `${subpath} 缺导出 ${symbol}`).toContain(symbol);
			}
		});
	}
});
