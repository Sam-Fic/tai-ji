/**
 * W7 pi-base-tools 合并包工具面 / 子开关 gating 回归（case-b-basetools-tool-surface-01）：
 * - 根工厂全开（日常模式）：bash（override，无 exposure 字段 = direct）、bash_output /
 *   bash_kill（deferred）、structured_output（direct，daily 变体）；__taiji_bg_reconcile__ 命令
 * - bashEnhance 关 → 仅 structured_output 注册（bash override 与后台工具缺席）
 * - structuredOutputDaily 关（无 PI_WORKFLOW_SCHEMA）→ 仅 bash 增强面注册
 * - PI_WORKFLOW_SCHEMA 在场（workflow 门禁变体）→ 即使 structuredOutputDaily 关也注册
 *   structured_output（单参数 workflow 变体 + executionMode sequential）与 turn_end 门禁 hook
 * - 旧 2 包目录不再存在（合并为单包 @zhushanwen/pi-base-tools）
 */
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const featureState = vi.hoisted(() => ({ bashEnhance: true, structuredOutputDaily: true }));
const officialFactory = vi.hoisted(() => ({ createBashToolDefinition: vi.fn() }));

vi.mock("@zhushanwen/pi-ext-kit/config", async (importActual) => {
	const actual = await importActual<typeof import("@zhushanwen/pi-ext-kit/config")>();
	return {
		...actual,
		isFeatureEnabled: (pkg: string, id: string, defaultEnabled: boolean) => {
			if (pkg !== "@zhushanwen/pi-base-tools") return defaultEnabled;
			const value = (featureState as Record<string, boolean>)[id];
			return typeof value === "boolean" ? value : defaultEnabled;
		},
	};
});

vi.mock("@earendil-works/pi-coding-agent", () => ({
	createBashToolDefinition: officialFactory.createBashToolDefinition,
	getAgentDir: () => join(tmpdir(), "taiji-pi-base-tools-surface-test-agent"),
}));

vi.mock("@zhushanwen/pi-notify/delivery-port", () => ({
	getDeliveryPort: () => undefined,
	onDeliveryPortReady: () => () => {},
	dispatchResumeReconcile: () => [],
}));

vi.mock("@zhushanwen/subagent-core", () => ({
	getSubagentService: () => null,
}));

import piBaseToolsExtension, { PI_BASE_TOOLS_PACKAGE_NAME } from "../../index.ts";

interface CapturedTool {
	name: string;
	exposure?: string;
	executionMode?: string;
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
		events: { emit: () => {}, on: () => {} },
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

describe("W7 pi-base-tools 合并包工具面与子开关 gating", () => {
	beforeEach(() => {
		featureState.bashEnhance = true;
		featureState.structuredOutputDaily = true;
		officialFactory.createBashToolDefinition.mockReset();
		officialFactory.createBashToolDefinition.mockReturnValue({
			name: "bash",
			label: "bash",
			description: "official bash",
			parameters: {},
			execute: vi.fn(),
		});
		vi.stubEnv("PI_CODING_AGENT_DIR", join(tmpdir(), "taiji-pi-base-tools-surface-test-agent"));
		delete process.env.PI_WORKFLOW_SCHEMA;
	});
	afterEach(() => {
		delete process.env.PI_WORKFLOW_SCHEMA;
		vi.unstubAllEnvs();
	});

	it("全开（日常模式）：bash override + bash_output/bash_kill deferred + structured_output direct", () => {
		const { pi, tools, commands } = makePi();
		piBaseToolsExtension(pi);

		expect(PI_BASE_TOOLS_PACKAGE_NAME).toBe("@zhushanwen/pi-base-tools");
		expect(exposureMap(tools)).toEqual({
			bash: "direct",
			bash_output: "deferred",
			bash_kill: "deferred",
			structured_output: "direct",
		});
		expect(commands.has("__taiji_bg_reconcile__")).toBe(true);
	});

	it("bashEnhance 关：仅 structured_output（daily）注册，bash override / 后台工具 / 命令缺席", () => {
		featureState.bashEnhance = false;
		const { pi, tools, commands, events } = makePi();
		piBaseToolsExtension(pi);

		expect(exposureMap(tools)).toEqual({ structured_output: "direct" });
		expect(commands.has("__taiji_bg_reconcile__")).toBe(false);
		expect(events.has("tool_call")).toBe(false);
	});

	it("structuredOutputDaily 关（无 PI_WORKFLOW_SCHEMA）：仅 bash 增强面注册", () => {
		featureState.structuredOutputDaily = false;
		const { pi, tools, commands } = makePi();
		piBaseToolsExtension(pi);

		expect(exposureMap(tools)).toEqual({
			bash: "direct",
			bash_output: "deferred",
			bash_kill: "deferred",
		});
		expect(commands.has("__taiji_bg_reconcile__")).toBe(true);
	});

	it("workflow 门禁变体（PI_WORKFLOW_SCHEMA 在场）恒开：structuredOutputDaily 关仍注册 workflow 变体 + 门禁 hook", () => {
		featureState.structuredOutputDaily = false;
		process.env.PI_WORKFLOW_SCHEMA = JSON.stringify({
			type: "object",
			properties: { name: { type: "string" } },
			required: ["name"],
		});
		const { pi, tools, events } = makePi();
		piBaseToolsExtension(pi);

		const tool = tools.get("structured_output");
		expect(tool).toBeDefined();
		expect(tool?.executionMode).toBe("sequential");
		expect(events.has("turn_end")).toBe(true);
		expect(events.has("tool_execution_end")).toBe(true);
	});

	it("旧 2 包目录不再存在", () => {
		for (const old of ["base-tool-enhance", "structured-output"]) {
			expect(existsSync(resolve(PKG_DIR, "..", old))).toBe(false);
		}
	});
});
