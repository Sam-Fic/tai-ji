/**
 * W7 pi-base-tools 合包字面量 parity 回归（case-b-basetools-literals-01）：
 * - customType `structured-output:hook` / `structured-output:retry-reminder` /
 *   `unified-hooks:tool-error` / `background-bash` 逐字不变
 * - 命令 __taiji_bg_reconcile__、工具名 bash / bash_output / bash_kill / structured_output 保留
 * - wrapper 脚本 bin/taiji-fg-wrap 可达且可执行位保留；resolveFgWrapScriptPath 双形态可解析
 * - skill base-tool-enhance-ext-config 可达且 name 不变
 * - package.json：name / skills / files 含 bin/
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { resolveFgWrapScriptPath } from "../enhance/bash-tool.ts";
import { BACKGROUND_BASH_CUSTOM_TYPE } from "../enhance/background/notify.ts";
import { HOOK_ENTRY_TYPE, RETRY_REMINDER_CUSTOM_TYPE } from "../structured-output/workflow-hook.ts";
import { TOOL_NAME } from "../structured-output/tool-definition.ts";

const PKG_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

describe("W7 pi-base-tools 合包字面量 parity", () => {
	it("customType / 工具名逐字不变", () => {
		expect(HOOK_ENTRY_TYPE).toBe("structured-output:hook");
		expect(RETRY_REMINDER_CUSTOM_TYPE).toBe("structured-output:retry-reminder");
		expect(BACKGROUND_BASH_CUSTOM_TYPE).toBe("background-bash");
		expect(TOOL_NAME).toBe("structured_output");
		const audit = readFileSync(resolve(PKG_DIR, "src/enhance/tool-error-audit.ts"), "utf8");
		expect(audit).toContain('"unified-hooks:tool-error"');
	});

	it("命令 __taiji_bg_reconcile__ 与工具名 bash / bash_output / bash_kill 保留", () => {
		const index = readFileSync(resolve(PKG_DIR, "src/enhance/index.ts"), "utf8");
		expect(index).toContain('"__taiji_bg_reconcile__"');
		const bashTool = readFileSync(resolve(PKG_DIR, "src/enhance/bash-tool.ts"), "utf8");
		expect(bashTool).toContain('name: initial.name');
		expect(bashTool).toContain("[TAIJI-FG-BG]");
		expect(readFileSync(resolve(PKG_DIR, "src/enhance/bash-output-tool.ts"), "utf8")).toContain('name: "bash_output"');
		expect(readFileSync(resolve(PKG_DIR, "src/enhance/bash-kill-tool.ts"), "utf8")).toContain('name: "bash_kill"');
	});

	it("wrapper bin/taiji-fg-wrap 可达、可执行位保留、源码形态解析可达", () => {
		const wrapper = resolve(PKG_DIR, "bin/taiji-fg-wrap");
		expect(existsSync(wrapper)).toBe(true);
		expect(statSync(wrapper).mode & 0o111).not.toBe(0);
		expect(resolveFgWrapScriptPath()).toBe(wrapper);
	});

	it("base-tool-enhance-ext-config skill 可达且 name 不变", () => {
		const skill = resolve(PKG_DIR, "skills/base-tool-enhance-ext-config/SKILL.md");
		expect(existsSync(skill)).toBe(true);
		expect(readFileSync(skill, "utf8")).toContain("name: base-tool-enhance-ext-config");
	});

	it("package.json：name / skills / files 含 bin/", () => {
		const pkg = JSON.parse(readFileSync(resolve(PKG_DIR, "package.json"), "utf8")) as {
			name: string;
			pi: { skills: string[] };
			files: string[];
		};
		expect(pkg.name).toBe("@zhushanwen/pi-base-tools");
		expect(pkg.pi.skills).toEqual(["./skills"]);
		expect(pkg.files).toContain("bin/");
	});
});
