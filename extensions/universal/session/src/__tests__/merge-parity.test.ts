/**
 * W5 pi-session 合包字面量 parity 回归（case-s-session-literals-01）：
 * - SESSION_MANAGER_MARKER / SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE /
 *   MANAGED_SESSION_NOTIFY_CUSTOM_TYPE / customType rename-session 逐字不变
 * - 命令 /auto-rename、/session-pick 字面量保留
 * - delete_session 的 no-ask 软拦截文案（NO_ASK_INTERCEPT_TEXT）不变
 * - 两个 skill（session-manager-ext-config / rename-session-ext-config）可达且 name 不变
 * - package.json：name / pi.skills / startupConfig（rename 配置文件名不变）
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
	NO_ASK_INTERCEPT_TEXT,
	SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE,
	SESSION_MANAGER_MARKER,
} from "@zhushanwen/extension-protocol";
import { describe, expect, it } from "vitest";

import { MANAGED_SESSION_NOTIFY_CUSTOM_TYPE } from "../manager/notify-content.ts";

const PKG_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

describe("W5 pi-session 合包字面量 parity", () => {
	it("marker / customType / no-ask 文案逐字不变", () => {
		expect(SESSION_MANAGER_MARKER).toBe("\x00TAIJI_SESSION_MANAGER");
		expect(SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE).toBe("session-manager:cross-session-send");
		expect(MANAGED_SESSION_NOTIFY_CUSTOM_TYPE).toBe("managed-session-notify");
		expect(NO_ASK_INTERCEPT_TEXT).toBe("用户进入了全托管模式，由agent自主决策，不要提问");
	});

	it("命令与 customType 字面量保留：/auto-rename、/session-pick、rename-session、rename-session:log", () => {
		const renameCommands = readFileSync(resolve(PKG_DIR, "src/rename/commands.ts"), "utf8");
		expect(renameCommands).toContain('"auto-rename"');
		const landing = readFileSync(resolve(PKG_DIR, "src/rename/landing.ts"), "utf8");
		expect(landing).toContain('pi.appendEntry("rename-session"');
		const renameIndex = readFileSync(resolve(PKG_DIR, "src/rename/index.ts"), "utf8");
		expect(renameIndex).toContain('getLogger("rename-session")');
		const readerIndex = readFileSync(resolve(PKG_DIR, "src/reader/index.ts"), "utf8");
		expect(readerIndex).toContain("registerCommand('session-pick'");
		expect(readerIndex).toContain("name: 'session_read'");
	});

	it("九工具名与 delete_session 人身约束文案保留", () => {
		const manager = readFileSync(resolve(PKG_DIR, "src/manager/index.ts"), "utf8");
		for (const name of [
			"create_managed_session",
			"set_session_model",
			"send_to_session",
			"read_session_history",
			"list_sessions",
			"get_session_status",
			"abort_session",
			"delete_session",
			"archive_session",
		]) {
			expect(manager).toContain(`name: "${name}"`);
		}
		expect(manager).toContain("USER-INITIATED ONLY");
		expect(manager).toContain("isNoAskActive()");
	});

	it("两个 skill 可达且 name 不变", () => {
		const managerSkill = resolve(PKG_DIR, "skills/session-manager-ext-config/SKILL.md");
		const renameSkill = resolve(PKG_DIR, "skills/rename-session-ext-config/SKILL.md");
		expect(existsSync(managerSkill)).toBe(true);
		expect(existsSync(renameSkill)).toBe(true);
		expect(readFileSync(managerSkill, "utf8")).toContain("name: session-manager-ext-config");
		expect(readFileSync(renameSkill, "utf8")).toContain("name: rename-session-ext-config");
	});

	it("package.json：name / skills / startupConfig 文件名不变", () => {
		const pkg = JSON.parse(readFileSync(resolve(PKG_DIR, "package.json"), "utf8")) as {
			name: string;
			pi: { skills: string[] };
			taiji: { startupConfig: Array<{ path: string }> };
		};
		expect(pkg.name).toBe("@zhushanwen/pi-session");
		expect(pkg.pi.skills).toEqual(["./skills"]);
		expect(pkg.taiji.startupConfig[0]?.path).toBe("config/rename-session-ext-config.json");
	});
});
