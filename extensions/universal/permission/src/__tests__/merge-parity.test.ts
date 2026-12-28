/**
 * W7 pi-permission 合包字面量 parity 回归（case-b-perm-literals-01）：
 * - UI_FORM_MARKER / PERMISSION_APPROVAL_TITLE / pi-permission:log 逐字不变
 * - 命令 /permission 与工具名 ask_user 字面量保留
 * - permission-ext-config skill 可达且 name 不变；ask-user 文档并入 docs/
 * - package.json：name / skills / startupConfig 文件名（permission-ext-config.json）不变
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { PERMISSION_APPROVAL_TITLE, UI_FORM_MARKER } from "@zhushanwen/extension-protocol";
import { describe, expect, it } from "vitest";

const PKG_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

describe("W7 pi-permission 合包字面量 parity", () => {
	it("marker / 审批标题逐字不变", () => {
		expect(UI_FORM_MARKER).toBe("\x00TAIJI_UI_FORM");
		expect(PERMISSION_APPROVAL_TITLE).toBe("[pi-permission] Approval required");
	});

	it("命令 /permission、工具名 ask_user、logger 名 pi-permission 保留", () => {
		const index = readFileSync(resolve(PKG_DIR, "src/index.ts"), "utf8");
		expect(index).toContain('pi.registerCommand("permission"');
		expect(index).toContain('getLogger("pi-permission")');
		const askUser = readFileSync(resolve(PKG_DIR, "src/ask-user/index.ts"), "utf8");
		expect(askUser).toContain('name: "ask_user"');
	});

	it("permission-ext-config skill 可达且 name 不变；ask-user 文档并入 docs/", () => {
		const skill = resolve(PKG_DIR, "skills/permission-ext-config/SKILL.md");
		expect(existsSync(skill)).toBe(true);
		expect(readFileSync(skill, "utf8")).toContain("name: permission-ext-config");
		expect(existsSync(resolve(PKG_DIR, "docs/ask-user-architecture.md"))).toBe(true);
	});

	it("package.json：name / skills / startupConfig 文件名不变", () => {
		const pkg = JSON.parse(readFileSync(resolve(PKG_DIR, "package.json"), "utf8")) as {
			name: string;
			pi: { skills: string[] };
			taiji: { startupConfig: Array<{ path: string }> };
		};
		expect(pkg.name).toBe("@zhushanwen/pi-permission");
		expect(pkg.pi.skills).toEqual(["./skills"]);
		expect(pkg.taiji.startupConfig.map((entry) => entry.path)).toEqual(["config/permission-ext-config.json"]);
	});
});
