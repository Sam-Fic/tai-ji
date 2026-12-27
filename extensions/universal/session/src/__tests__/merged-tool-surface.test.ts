/**
 * W5 pi-session 合包工具面回归（case-s-session-tool-surface-01）：
 * - 根工厂（子开关全开，agent-tool 模式）：11 工具 name→exposure = 4 direct + 7 deferred；
 *   命令 /session-pick + /auto-rename；事件订阅 turn_end / message_end / session_start / agent_settled
 * - manage 关 → 9 个宿主编排工具不注册，session_read 仍在（本地纯读恒开）
 * - rename 关 → /auto-rename 命令与 rename_session 工具不注册，自动标题 handler 仍在
 * - autoTitle 关 → turn_end / message_end 自动标题 handler 不注册，手动面仍在
 * - 旧 3 包目录不再存在（合并为单包 @zhushanwen/pi-session）
 */
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";

import { createLoggerModuleMock } from "../manager/__tests__/helpers/logger-mock.ts";

const featureState = vi.hoisted(() => ({ manage: true, rename: true, autoTitle: true }));
const renameMode = vi.hoisted(() => ({ mode: "agent-tool" as "agent-tool" | "first-stop" | "first-prompt" }));

vi.mock("@zhushanwen/pi-ext-kit/logger", () => createLoggerModuleMock());

vi.mock("@zhushanwen/pi-ext-kit/config", async (importActual) => {
	const actual = await importActual<typeof import("@zhushanwen/pi-ext-kit/config")>();
	return {
		...actual,
		isFeatureEnabled: (pkg: string, id: string, defaultEnabled: boolean) => {
			if (pkg !== "@zhushanwen/pi-session") return defaultEnabled;
			const v = (featureState as Record<string, boolean>)[id];
			return typeof v === "boolean" ? v : defaultEnabled;
		},
	};
});

vi.mock("../rename/pure.ts", async (importActual) => {
	const actual = await importActual<typeof import("../rename/pure.ts")>();
	return {
		...actual,
		loadRenameConfig: () => ({ ...actual.DEFAULT_RENAME_CONFIG, mode: renameMode.mode }),
	};
});

import piSessionExtension, { PI_SESSION_PACKAGE_NAME } from "../../index.ts";

interface CapturedTool {
	name: string;
	exposure?: string;
}

function makePi() {
	const tools = new Map<string, CapturedTool>();
	const commands = new Set<string>();
	const events = new Set<string>();
	const pi = {
		registerTool: (tool: CapturedTool) => {
			tools.set(tool.name, tool);
		},
		registerCommand: (name: string) => {
			commands.add(name);
		},
		on: (event: string) => {
			events.add(event);
		},
		appendEntry: () => {},
		sendMessage: () => {},
		getCommands: () => [],
		getAllTools: () => [],
		getActiveTools: () => [],
		setActiveTools: () => {},
	} as unknown as ExtensionAPI;
	return { pi, tools, commands, events };
}

function exposureMap(tools: Map<string, CapturedTool>): Record<string, string> {
	return Object.fromEntries([...tools].map(([name, t]) => [name, t.exposure ?? "direct"]));
}

const ALL_ON: Record<string, string> = {
	// direct 4（缺 exposure 字段 = direct 缺省）
	create_managed_session: "direct",
	set_session_model: "direct",
	send_to_session: "direct",
	read_session_history: "direct",
	// deferred 7
	session_read: "deferred",
	rename_session: "deferred",
	list_sessions: "deferred",
	get_session_status: "deferred",
	abort_session: "deferred",
	delete_session: "deferred",
	archive_session: "deferred",
};

describe("W5 pi-session 合并包工具面", () => {
	it("子开关全开：11 工具 exposure 分片 = 4 direct + 7 deferred", () => {
		featureState.manage = true;
		featureState.rename = true;
		featureState.autoTitle = true;
		const { pi, tools, commands, events } = makePi();
		piSessionExtension(pi);

		const exposure = exposureMap(tools);
		expect(exposure).toEqual(ALL_ON);
		const directCount = Object.values(exposure).filter((e) => e === "direct").length;
		const deferredCount = Object.values(exposure).filter((e) => e === "deferred").length;
		expect(directCount).toBe(4);
		expect(deferredCount).toBe(7);

		// /session-pick 属 TUI 面，在 session_start（mode=tui）时惰性注册（见 reader/index.ts）
		expect(commands.has("auto-rename")).toBe(true);
		expect(events.has("turn_end")).toBe(true);
		expect(events.has("message_end")).toBe(true);
		expect(events.has("session_start")).toBe(true);
		expect(events.has("agent_settled")).toBe(true);
	});

	it("manage 关：9 个宿主编排工具不注册，session_read 仍在", () => {
		featureState.manage = false;
		featureState.rename = true;
		featureState.autoTitle = true;
		const { pi, tools } = makePi();
		piSessionExtension(pi);

		expect(exposureMap(tools)).toEqual({
			session_read: "deferred",
			rename_session: "deferred",
		});
	});

	it("rename 关：/auto-rename 与 rename_session 不注册，自动标题 handler 仍在", () => {
		featureState.manage = false;
		featureState.rename = false;
		featureState.autoTitle = true;
		const { pi, tools, commands, events } = makePi();
		piSessionExtension(pi);

		expect(exposureMap(tools)).toEqual({ session_read: "deferred" });
		expect(commands.has("auto-rename")).toBe(false);
		expect(events.has("turn_end")).toBe(true);
		expect(events.has("message_end")).toBe(true);
	});

	it("autoTitle 关：turn_end / message_end 自动标题 handler 不注册，手动面仍在", () => {
		featureState.manage = false;
		featureState.rename = true;
		featureState.autoTitle = false;
		const { pi, tools, commands, events } = makePi();
		piSessionExtension(pi);

		expect(commands.has("auto-rename")).toBe(true);
		expect(tools.has("rename_session")).toBe(true);
		expect(events.has("turn_end")).toBe(false);
		expect(events.has("message_end")).toBe(false);
	});

	it("三子开关全关：仍注册 session_read（本地纯读恒开）与 session_start（TUI /session-pick 入口）", () => {
		featureState.manage = false;
		featureState.rename = false;
		featureState.autoTitle = false;
		const { pi, tools, commands, events } = makePi();
		piSessionExtension(pi);

		expect(exposureMap(tools)).toEqual({ session_read: "deferred" });
		expect(commands.has("auto-rename")).toBe(false);
		expect(events.has("session_start")).toBe(true);
	});

	it("包名与旧包目录：@zhushanwen/pi-session；旧 3 包目录已删除", () => {
		expect(PI_SESSION_PACKAGE_NAME).toBe("@zhushanwen/pi-session");
		const universalDir = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
		expect(existsSync(resolve(universalDir, "session-reader"))).toBe(false);
		expect(existsSync(resolve(universalDir, "session-manager"))).toBe(false);
		expect(existsSync(resolve(universalDir, "rename-session"))).toBe(false);
	});
});
