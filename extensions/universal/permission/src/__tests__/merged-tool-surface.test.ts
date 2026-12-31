/**
 * W7 pi-permission 合并包工具面 / 子开关 gating 回归（case-b-perm-tool-surface-01）：
 * - 根工厂全开：{ ask_user: direct } + /permission 命令 + tool_call hook（审批管线）
 * - askUser 关 → 无 ask_user 工具，审批管线（/permission 命令 + tool_call hook）不变
 * - 旧 ask-user 包目录不再存在（合并为单包 @zhushanwen/pi-permission）
 */
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const featureState = vi.hoisted(() => ({ askUser: true }));

vi.mock("@zhushanwen/pi-ext-kit/config", async (importActual) => {
	const actual = await importActual<typeof import("@zhushanwen/pi-ext-kit/config")>();
	return {
		...actual,
		isFeatureEnabled: (pkg: string, id: string, defaultEnabled: boolean) => {
			if (pkg !== "@zhushanwen/pi-permission") return defaultEnabled;
			const value = (featureState as Record<string, boolean>)[id];
			return typeof value === "boolean" ? value : defaultEnabled;
		},
	};
});

import piPermissionExtension, { PI_PERMISSION_PACKAGE_NAME } from "../../index.ts";

interface CapturedTool {
	name: string;
	exposure?: string;
}

const PKG_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function makePi() {
	const tools = new Map<string, CapturedTool>();
	const commands = new Set<string>();
	const events = new Map<string, number>();
	const pi = {
		registerTool: (tool: CapturedTool) => {
			tools.set(tool.name, tool);
		},
		registerCommand: (name: string) => {
			commands.add(name);
		},
		on: (event: string) => {
			events.set(event, (events.get(event) ?? 0) + 1);
			return () => {};
		},
		appendEntry: () => {},
		sendMessage: () => {},
		getSettings: () => ({}),
		getCommands: () => [],
		getAllTools: () => [],
		getActiveTools: () => [],
		setActiveTools: () => {},
	} as unknown as ExtensionAPI;
	return { pi, tools, commands, events };
}

function exposureMap(tools: Map<string, CapturedTool>): Record<string, string> {
	return Object.fromEntries([...tools].map(([name, tool]) => [name, tool.exposure ?? "direct"]));
}

describe("W7 pi-permission 合并包工具面与子开关 gating", () => {
	beforeEach(() => {
		featureState.askUser = true;
		vi.stubEnv("PI_CODING_AGENT_DIR", join(tmpdir(), "taiji-pi-permission-surface-test-agent"));
	});
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it("全开：ask_user direct + /permission 命令 + tool_call hook", () => {
		const { pi, tools, commands, events } = makePi();
		piPermissionExtension(pi);

		expect(PI_PERMISSION_PACKAGE_NAME).toBe("@zhushanwen/pi-permission");
		expect(exposureMap(tools)).toEqual({ ask_user: "direct" });
		expect(commands.has("permission")).toBe(true);
		expect(events.get("tool_call") ?? 0).toBe(1);
		expect(events.get("session_start") ?? 0).toBe(2);
		expect(events.has("session_tree")).toBe(true);
	});

	it("askUser 关：无 ask_user 工具，审批管线（/permission + tool_call）不变", () => {
		featureState.askUser = false;
		const { pi, tools, commands, events } = makePi();
		piPermissionExtension(pi);

		expect(exposureMap(tools)).toEqual({});
		expect(commands.has("permission")).toBe(true);
		expect(events.get("tool_call") ?? 0).toBe(1);
		expect(events.get("session_start") ?? 0).toBe(1);
		expect(events.has("session_tree")).toBe(true);
	});

	it("旧 ask-user 包目录不再存在", () => {
		expect(existsSync(resolve(PKG_DIR, "..", "ask-user"))).toBe(false);
	});
});
