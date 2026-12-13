/**
 * workflow2 三工具的 TUI 渲染契约（card-07-A10）。
 *
 * base 的 workflow_run / workflow_control 都注册了 renderCall（标题行）+ renderResult；
 * 重写期一度全丢且无取舍登记。本用例锁回平台契约项：三工具各有一行可读标题，
 * 结果统一走 renderTextResult（与 subagent 工具族同款），参数残缺时降级不抛错
 * （renderCall 会在参数流式拼接中调用）。
 */

import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";

import { registerSubagentBatchTool, registerWorkflowControlTool, registerWorkflowRunTool } from "../tools.ts";

type RenderCall = (args: Record<string, unknown>, theme: Theme) => { render(width: number): string[] };
type RenderResult = (result: { content?: Array<{ type: string; text?: string }> }) => { render(width: number): string[] };

type ToolRegistration = { name: string; renderCall?: RenderCall; renderResult?: RenderResult };

function captureTools(): Map<string, ToolRegistration> {
	const tools = new Map<string, ToolRegistration>();
	const pi = {
		registerTool: (tool: ToolRegistration) => {
			tools.set(tool.name, tool);
		},
	} as unknown as ExtensionAPI;
	registerWorkflowRunTool(pi);
	registerSubagentBatchTool(pi);
	registerWorkflowControlTool(pi);
	return tools;
}

/** 无 ANSI 的 theme 桩：fg 原样返回文本，bold 原样返回（断言只关心可见文本）。 */
const plainTheme = {
	fg: (_token: string, text: string) => text,
	bold: (text: string) => text,
} as unknown as Theme;

function rendered(component: { render(width: number): string[] }): string {
	return component.render(120).join("\n");
}

describe("workflow2 三工具 TUI 渲染", () => {
	it("workflow_run 标题行显示 basename 短名与 slug", () => {
		const tool = captureTools().get("workflow_run");
		expect(tool?.renderCall).toBeDefined();
		const line = rendered(tool!.renderCall!({ name: "/abs/path/review-fix-loop.js", slug: "nightly" }, plainTheme));
		expect(line).toContain("workflow_run ");
		expect(line).toContain("review-fix-loop");
		expect(line).not.toContain("/abs/path");
		expect(line).toContain("nightly");
	});

	it("subagent_batch 标题行显示任务数与 slug", () => {
		const tool = captureTools().get("subagent_batch");
		expect(tool?.renderCall).toBeDefined();
		const line = rendered(tool!.renderCall!({ tasks: [{ task: "a" }, { task: "b" }], slug: "scan" }, plainTheme));
		expect(line).toContain("subagent_batch ");
		expect(line).toContain("2 tasks");
		expect(line).toContain("scan");
	});

	it("workflow_control 标题行显示 action 与 runId 短前缀", () => {
		const tool = captureTools().get("workflow_control");
		expect(tool?.renderCall).toBeDefined();
		const line = rendered(
			tool!.renderCall!({ action: "abort", runId: "wf2-1797174961944-bb57f5fb0c5c" }, plainTheme),
		);
		expect(line).toContain("workflow_control ");
		expect(line).toContain("abort");
		expect(line).toContain("wf2-1797");
		expect(line).not.toContain("bb57f5fb0c5c");
	});

	it("三工具 renderResult 统一渲染文本内容", () => {
		const tools = captureTools();
		for (const name of ["workflow_run", "subagent_batch", "workflow_control"]) {
			const renderResult = tools.get(name)?.renderResult;
			expect(renderResult, `${name} renderResult`).toBeDefined();
			const out = rendered(renderResult!({ content: [{ type: "text", text: `result-of-${name}` }] }));
			expect(out).toContain(`result-of-${name}`);
		}
	});

	it("参数残缺（流式拼接中）不抛错，降级为空标题", () => {
		const tools = captureTools();
		for (const name of ["workflow_run", "subagent_batch", "workflow_control"]) {
			const renderCall = tools.get(name)?.renderCall;
			expect(() => renderCall!({}, plainTheme)).not.toThrow();
		}
	});
});
