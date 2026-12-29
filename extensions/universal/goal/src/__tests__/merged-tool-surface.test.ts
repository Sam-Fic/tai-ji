/**
 * W3 合包工具面回归（case-g-goal-tool-surface-01）：
 * - 根工厂（子开关全开）注册工具名→exposure 恰为 5 个 direct 工具
 * - 子开关关闭对应子扩展不注册其工具/命令（goal 本体恒开）
 * - 旧 plan / todo / scheduler 包名不再作为独立扩展（M 条目 + 磁盘目录）
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { NO_ASK_SLOT_KEY } from "@zhushanwen/extension-protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const featureState = { plan: true, todo: true, scheduler: true };

vi.mock("@zhushanwen/pi-ext-kit/config", () => ({
	isFeatureEnabled: (pkg: string, id: string, defaultEnabled: boolean) => {
		if (pkg !== "@zhushanwen/pi-goal") return defaultEnabled;
		const v = (featureState as Record<string, boolean>)[id];
		return typeof v === "boolean" ? v : defaultEnabled;
	},
}));

import piGoalExtension from "../../index.ts";

const PKG_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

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
		registerMessageRenderer: () => {},
		appendEntry: () => {},
		sendMessage: () => {},
		getCommands: () => [],
		getAllTools: () => [],
		getActiveTools: () => [],
		setActiveTools: () => {},
	} as unknown as ExtensionAPI;
	return { pi, tools, commands, events };
}

function toolExposureMap(tools: Map<string, CapturedTool>): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [name, tool] of tools) out[name] = tool.exposure ?? "direct";
	return out;
}

beforeEach(() => {
	featureState.plan = true;
	featureState.todo = true;
	featureState.scheduler = true;
});

afterEach(() => {
	Reflect.deleteProperty(globalThis, NO_ASK_SLOT_KEY);
});

describe("W3 pi-goal 合并包工具面", () => {
	it("子开关全开：注册工具名→exposure 恰为 5 个 direct 工具（goal_control / plan / todo / schedule / schedule_control）", () => {
		const { pi, tools, commands } = makePi();
		piGoalExtension(pi);

		expect(toolExposureMap(tools)).toEqual({
			goal_control: "direct",
			plan: "direct",
			todo: "direct",
			schedule: "direct",
			schedule_control: "direct",
		});
		// 斜杠命令逐字不变
		expect([...commands].sort()).toEqual(["goal", "no-ask", "plan", "schedule", "todos"]);
	});

	it("plan 子开关关闭：plan 工具与 /plan 命令不注册，goal 本体照常注册", () => {
		featureState.plan = false;
		const { pi, tools, commands } = makePi();
		piGoalExtension(pi);

		expect(tools.has("plan")).toBe(false);
		expect(commands.has("plan")).toBe(false);
		expect(tools.has("goal_control")).toBe(true);
		expect(commands.has("goal")).toBe(true);
	});

	it("todo 子开关关闭：todo 工具与 /todos 命令不注册，goal 本体照常注册", () => {
		featureState.todo = false;
		const { pi, tools, commands } = makePi();
		piGoalExtension(pi);

		expect(tools.has("todo")).toBe(false);
		expect(commands.has("todos")).toBe(false);
		expect(tools.has("goal_control")).toBe(true);
	});

	it("scheduler 子开关关闭：schedule / schedule_control 工具与 /schedule 命令不注册，goal 本体照常注册", () => {
		featureState.scheduler = false;
		const { pi, tools, commands } = makePi();
		piGoalExtension(pi);

		expect(tools.has("schedule")).toBe(false);
		expect(tools.has("schedule_control")).toBe(false);
		expect(commands.has("schedule")).toBe(false);
		expect(tools.has("goal_control")).toBe(true);
	});

	it("旧 plan / todo / scheduler 包名不再作为独立扩展（M 条目已删 + 磁盘目录已并）", () => {
		const mandatory = JSON.parse(
			readFileSync(resolve(PKG_DIR, "../../../packages/shared/src/mandatory-extensions.json"), "utf8"),
		) as Array<{ name: string; features?: Array<{ id: string; default: boolean }> }>;
		const names = mandatory.map((e) => e.name);
		expect(names).toContain("@zhushanwen/pi-goal");
		expect(names).not.toContain("@zhushanwen/pi-plan");
		expect(names).not.toContain("@zhushanwen/pi-todo");
		expect(names).not.toContain("@zhushanwen/pi-scheduler");
		const goal = mandatory.find((e) => e.name === "@zhushanwen/pi-goal");
		expect(goal?.features?.map((f) => f.id)).toEqual(["plan", "todo", "scheduler"]);
		expect(goal?.features?.every((f) => f.default === true)).toBe(true);

		expect(existsSync(resolve(PKG_DIR, "../plan"))).toBe(false);
		expect(existsSync(resolve(PKG_DIR, "../todo"))).toBe(false);
		expect(existsSync(resolve(PKG_DIR, "../scheduler"))).toBe(false);
	});
});
