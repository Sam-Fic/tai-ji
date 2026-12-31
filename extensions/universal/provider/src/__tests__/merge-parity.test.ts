/**
 * W6 pi-provider 合包字面量 parity 回归（case-p-provider-literals-01）：
 * - customType `quota-watch:finished` / `quota-watch:hint`、`[taiji-retry:` 锚文本逐字不变
 * - AGGREGATION_PROVIDER_ID / instances-bridge env 门键逐字不变
 * - 命令 /quota-wait、__taiji_refresh_models__ 与工具 quota_wait_arm 字面量保留
 * - 四个 ext-config skill 可达且 name 不变
 * - package.json：name / pi.skills / 两段 startupConfig 文件名不变（network-proxy / retry-rules）
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { REFRESH_MODELS_COMMAND } from "@zhushanwen/extension-protocol";
import { AGGREGATION_PROVIDER_ID } from "@zhushanwen/extension-protocol/aggregation";
import { describe, expect, it } from "vitest";

import { QUOTA_WATCH_FINISHED_CUSTOM_TYPE } from "../quota-watch/deliver.ts";
import { QUOTA_WATCH_HINT_CUSTOM_TYPE, QUOTA_WATCH_TOOL_NAME } from "../quota-watch/hint.ts";

const PKG_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

describe("W6 pi-provider 合包字面量 parity", () => {
	it("customType / 工具名 / 命令名 / provider 命名空间逐字不变", () => {
		expect(QUOTA_WATCH_FINISHED_CUSTOM_TYPE).toBe("quota-watch:finished");
		expect(QUOTA_WATCH_HINT_CUSTOM_TYPE).toBe("quota-watch:hint");
		expect(QUOTA_WATCH_TOOL_NAME).toBe("quota_wait_arm");
		expect(AGGREGATION_PROVIDER_ID).toBe("aggregation");
		expect(REFRESH_MODELS_COMMAND).toBe("__taiji_refresh_models__");
	});

	it("[taiji-retry: 锚文本与 quota-wait 命令字面量保留", () => {
		const retryRules = readFileSync(resolve(PKG_DIR, "src/retry-rules/rules.ts"), "utf8");
		expect(retryRules).toContain("[taiji-retry:");
		const command = readFileSync(resolve(PKG_DIR, "src/quota-watch/command.ts"), "utf8");
		expect(command).toContain("pi.registerCommand('quota-wait'");
	});

	it("instances-bridge env 门键（TAIJI_AGENT_DATA_DIR）逐字不变", () => {
		const bridge = readFileSync(resolve(PKG_DIR, "src/live-sync/instances-bridge.ts"), "utf8");
		expect(bridge).toContain("TAIJI_AGENT_DATA_DIR");
	});

	it("四个 ext-config skill 可达且 name 不变", () => {
		const skills = [
			["provider-aggregation-ext-config", "skills/provider-aggregation-ext-config/SKILL.md"],
			["provider-live-sync-ext-config", "skills/provider-live-sync-ext-config/SKILL.md"],
			["network-proxy-ext-config", "skills/network-proxy-ext-config/SKILL.md"],
			["retry-rules-ext-config", "skills/retry-rules-ext-config/SKILL.md"],
		] as const;
		for (const [name, rel] of skills) {
			const file = resolve(PKG_DIR, rel);
			expect(existsSync(file)).toBe(true);
			expect(readFileSync(file, "utf8")).toContain(`name: ${name}`);
		}
	});

	it("package.json：name / skills / 两段 startupConfig 文件名不变", () => {
		const pkg = JSON.parse(readFileSync(resolve(PKG_DIR, "package.json"), "utf8")) as {
			name: string;
			pi: { skills: string[] };
			taiji: { startupConfig: Array<{ path: string }> };
		};
		expect(pkg.name).toBe("@zhushanwen/pi-provider");
		expect(pkg.pi.skills).toEqual(["./skills"]);
		expect(pkg.taiji.startupConfig.map((entry) => entry.path)).toEqual([
			"config/network-proxy-ext-config.json",
			"config/retry-rules-ext-config.json",
		]);
	});

	it("quota-watch 子目录对 aggregation 反向零依赖（只引纯评估 router，不引 index/config-store/quota-cache-reader）", () => {
		const files = ["arm.ts", "command.ts", "route-target.ts", "hint.ts", "deliver.ts", "watch-store.ts"];
		for (const file of files) {
			const src = readFileSync(join(PKG_DIR, "src/quota-watch", file), "utf8");
			expect(src).not.toMatch(/from ["']\.\.\/aggregation\/(index|config-store|quota-cache-reader)\.ts["']/);
		}
	});
});
