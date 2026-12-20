// run-model-params.test.ts — workflow_run / workflow_control(resume) 的 run 级档位
// 展开薄壳（E13 run 级入口）。行为契约（槽消费 / 显式 thinkingLevel 优先 / 失败信封）
// 在 extension-protocol expandTierParam 的契约测试单源，本文件只锁 tool 层接线面：
// 导出名在场（execute 调用点经过它）+ 两类形态的合成产物（run 级 model 不带 `:level`
// 后缀——下游 engine splitProviderModel 朴素切斜杠，后缀会脏进 modelId）+ execute
// catch 前置溯源行（C-P1 两入口的仓内变异锚：摘 tools.ts 的 throwWithTierTrail
// 调用或其合成行后本文件红）。
//
// 真实引擎接线（展开值入引擎 / 首帧存储 / resume model.overridden）由 B1 真机探针
// 覆盖，不在单测层（真进程禁回流的测试分层判据）。

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";

import { expandTierRef, registerModelTierResolver } from "@zhushanwen/extension-protocol/model-tiers";
import { _resetWorkflow2AssemblyForTest, processSlot } from "../assembly-slot.ts";
import { expandRunModelParams, registerWorkflowControlTool, registerWorkflowRunTool } from "../tools.ts";

const TABLE = [
	{ id: "fast", model: "mockllm/mock-fast", thinkingLevel: "medium" },
	{ id: "deep", model: "mockllm/mock-deep", thinkingLevel: "high" },
];

const okRead = () => ({
	status: "ok" as const,
	source: "global" as const,
	table: { version: 1 as const, tiers: TABLE },
});

afterEach(() => {
	registerModelTierResolver(undefined);
});

describe("expandRunModelParams（workflow 工具 run 级档位展开）", () => {
	it("档位名命中 → model = provider/modelId（无 :level 后缀，splitProviderModel 消费形）+ 返回溯源行", () => {
		registerModelTierResolver((raw) => expandTierRef(okRead(), raw));
		const params: { model?: string; thinkingLevel?: string } = { model: "fast" };
		const outcome = expandRunModelParams(params);
		expect(params.model).toBe("mockllm/mock-fast");
		expect(params.model?.includes(":")).toBe(false);
		expect(params.thinkingLevel).toBe("medium");
		// C-P1：返回 expanded 态（execute catch 对下游失败前置——run 级入口与壳路径同构）
		expect(outcome).toEqual({ kind: "expanded", trail: 'tier "fast" → "mockllm/mock-fast"' });
	});

	it("具体模型串透传（含 / 直接返回，零改动；none 态）", () => {
		registerModelTierResolver((raw) => expandTierRef(okRead(), raw));
		const params: { model?: string; thinkingLevel?: string } = { model: "mockllm/mock-deep:low" };
		expect(expandRunModelParams(params)).toEqual({ kind: "none" });
		expect(params.model).toBe("mockllm/mock-deep:low");
	});

	it("未定义档位名 → miss 透传（params 零改动，语境原料供 catch 前置档位语境行）", () => {
		// 档位门不终审（错误链不截断裁决）：原串交引擎 assertModelAvailable port 终审。
		registerModelTierResolver((raw) => expandTierRef(okRead(), raw));
		const params: { model?: string; thinkingLevel?: string } = { model: "nope" };
		expect(expandRunModelParams(params)).toEqual({
			kind: "miss",
			miss: { raw: "nope", availableTierIds: ["deep", "fast"] },
		});
		expect(params.model).toBe("nope");
	});

	it("槽未注册 → throw no_tiers 前缀（显式不当空表）", () => {
		registerModelTierResolver(undefined);
		expect(() => expandRunModelParams({ model: "fast" })).toThrow(/^no_tiers: /);
	});
});

// ── execute catch 前置溯源行（C-P1 两入口的仓内变异锚）────────────────────
// tools.ts workflow_run / workflow_control(resume) 的 catch 经 throwWithTierTrail
// 把「tier "<id>" → "<configured model>"」前置到下游失败错误首行；摘该调用或其
// 内部合成行后本 describe 用例红。引擎边界经装配槽注入 fake（与 commands 域同一
// harness 形态），真实引擎接线仍归 B1 真机探针。

const WF_SID = "06b0d1a2-3c4d-4e5f-8a9b-1c2d3e4f5a6b";
/** 形态合法的 resume 入参（^wf2-[0-9]{13}-[0-9a-f]{12}$，isWorkflowRunId 白名单）。 */
const RESUME_RUN_ID = "wf2-1766100000000-abcdef012345";

type ExecuteFn = (id: string, params: unknown, signal: unknown, onUpdate: unknown, ctx: unknown) => Promise<unknown>;
type ToolRegistration = { name: string; execute?: ExecuteFn };

function captureTools(): Map<string, ToolRegistration> {
	const tools = new Map<string, ToolRegistration>();
	const pi = {
		registerTool: (tool: { name: string; execute?: ExecuteFn }) => {
			tools.set(tool.name, tool);
		},
	} as unknown as ExtensionAPI;
	registerWorkflowRunTool(pi);
	registerWorkflowControlTool(pi);
	return tools;
}

async function caughtMessage(run: () => Promise<unknown>): Promise<string> {
	try {
		await run();
	} catch (err) {
		return err instanceof Error ? err.message : String(err);
	}
	throw new Error("expected execute to throw");
}

describe("execute catch 前置溯源行（C-P1：下游失败钉回档位名）", () => {
	afterEach(() => {
		registerModelTierResolver(undefined);
		_resetWorkflow2AssemblyForTest();
	});

	it("workflow_run：startRun 下游失败 → 错误首行 = tier 溯源行，次行 = 下游原因", async () => {
		processSlot().assembly = {
			engine: {
				startRun: async () => {
					throw new Error("engine rejected: startRun");
				},
			} as never,
			rootSessionId: WF_SID,
		};
		registerModelTierResolver((raw) => expandTierRef(okRead(), raw));
		const execute = captureTools().get("workflow_run")!.execute!;
		const message = await caughtMessage(() => execute("t1", { name: "/abs/wf.js", model: "fast" }, undefined, undefined, undefined));
		expect(message.startsWith('tier "fast" → "mockllm/mock-fast"')).toBe(true);
		expect(message.split("\n")[1]).toBe("engine rejected: startRun");
	});

	it("workflow_control resume：resumeRun 下游失败 → 错误首行 = tier 溯源行（与 run 入口同构）", async () => {
		processSlot().assembly = {
			engine: {
				resumeRun: async () => {
					throw new Error("engine rejected: resumeRun");
				},
			} as never,
			rootSessionId: WF_SID,
		};
		registerModelTierResolver((raw) => expandTierRef(okRead(), raw));
		const execute = captureTools().get("workflow_control")!.execute!;
		const message = await caughtMessage(() => execute("t2", { action: "resume", runId: RESUME_RUN_ID, model: "fast" }, undefined, undefined, undefined));
		expect(message.startsWith('tier "fast" → "mockllm/mock-fast"')).toBe(true);
		expect(message.split("\n")[1]).toBe("engine rejected: resumeRun");
	});
});
