/**
 * CT 系列：classifier.ts 单元测试（createClassifier + classifyRisk 主流程）。
 *
 * C1a 收敛后 classifier 的 LLM 调用走 llm-shared callLLM（依赖注入 deps.callLLM，
 * mock 返回 CallLLMResult 判别联合）。stopReason 归一化在 callLLM 层完成，
 * classifier 消费 ok:false + stopReason 透传字段保留日志区分。
 *
 * 重点验证：
 *  - C1-C4 主流程 happy path（allow/deny/ask + code fence）
 *  - C5-C7 fail-closed（resolveModel null / callLLM ok:false / 解析失败）
 *  - C8 timeout 兜底（callLLM 永挂 + 外层 race）
 *  - C9 abort signal
 *  - C10 timeout 秒→毫秒传递（callLLM opts.timeoutMs）
 *  - TC5（G3 语义承接）：callLLM ok:false + stopReason='error'/'aborted' → fallback，
 *    日志保留 abort/error 区分（onLog 含 aborted 或 stopReason）
 *
 * json-parser.test.ts / prompt.test.ts / model-resolver.test.ts 已并入本文件
 * （test-growth cpuSeconds 棘轮，2026-12-19）：同属 classifier 模块，各自独立成文件
 * 要各付一次整图装载。用例原样保留，按来源分节。
 */
import { readFileSync } from "node:fs";

import type { Api, Model } from "@earendil-works/pi-ai";
import type { CallLLMResult } from "@zhushanwen/pi-ext-kit/llm";
import { describe, expect, it, vi } from "vitest";

import type { ClassifierConfig, ToolInvocationContext } from "../../types.js";
import type { ClassifierDeps } from "../classifier.js";
import { createClassifier } from "../classifier.js";
import { PARSE_FALLBACK_RESULT, parseClassifierResponse } from "../json-parser.js";
import { listAvailableModels } from "../model-resolver.js";
import { buildClassifierUserPrompt, CLASSIFIER_SYSTEM_PROMPT } from "../prompt.js";

// ──────────────────────── fixtures ────────────────────────

/** 测试用 Model<Api>（resolveModel 注入点直接返回 Model<Api>） */
const FIXED_MODEL_OBJ: Model<Api> = {
	id: "test-model",
	name: "Test Model",
	api: "openai-completions" as Api,
	provider: "test-co",
	baseUrl: "http://localhost",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128000,
	maxTokens: 16384,
};

const CONFIG: ClassifierConfig = {
	enabled: true,
	model: "auto",
	timeout: 90,
	autoApproveLowRisk: true,
	autoDenyHighRisk: true,
};

const CTX: ToolInvocationContext = {
	toolName: "bash",
	command: "ls",
	cwd: "/tmp",
};

// ──────────────────────── mock helpers ────────────────────────

/** 构造「立即返回给定 CallLLMResult」的 mock callLLM */
function okResult(content: string): CallLLMResult {
	return { ok: true, content };
}

function failResult(error: string, stopReason?: "error" | "aborted"): CallLLMResult {
	return { ok: false, error, ...(stopReason !== undefined ? { stopReason } : {}) };
}

/** 构造「永不 resolve」的 mock callLLM（用于 timeout/abort 测试） */
function neverCallLLM(): ClassifierDeps["callLLM"] {
	return () => new Promise<CallLLMResult>(() => {});
}

function makeDeps(over: Partial<ClassifierDeps> = {}): ClassifierDeps {
	return {
		resolveModel: async () => FIXED_MODEL_OBJ,
		callLLM: async () => okResult('{"outcome":"allow","risk_level":"low","reasoning":"ok","confidence":0.9}'),
		...over,
	};
}

/** 捕获 callLLM 调用参数（model / opts）的 spy。 */
function capturingCallLLM(result: CallLLMResult): {
	spy: ClassifierDeps["callLLM"];
	getLastOpts: () => Parameters<ClassifierDeps["callLLM"]>[0] | undefined;
} {
	let lastOpts: Parameters<ClassifierDeps["callLLM"]>[0] | undefined;
	const spy: ClassifierDeps["callLLM"] = (opts) => {
		lastOpts = opts;
		return Promise.resolve(result);
	};
	return { spy, getLastOpts: () => lastOpts };
}

// ──────────────────────── C1-C4: happy path ────────────────────────

describe("CT1: happy path — callLLM ok:true 正常文本", () => {
	it("allow JSON → ClassifierResult.allow", async () => {
		const classifier = createClassifier(makeDeps({
			callLLM: async () => okResult('{"outcome":"allow","risk_level":"low","reasoning":"safe","confidence":0.9}'),
		}));
		const r = await classifier.classifyRisk(CTX, CONFIG);
		expect(r.outcome).toBe("allow");
		expect(r.risk_level).toBe("low");
		expect(r.confidence).toBeCloseTo(0.9);
	});

	it("deny JSON → ClassifierResult.deny", async () => {
		const classifier = createClassifier(makeDeps({
			callLLM: async () => okResult('{"outcome":"deny","risk_level":"high","reasoning":"rm -rf /","confidence":0.95}'),
		}));
		const r = await classifier.classifyRisk(CTX, CONFIG);
		expect(r.outcome).toBe("deny");
		expect(r.risk_level).toBe("high");
	});

	it("ask JSON → ClassifierResult.ask", async () => {
		const classifier = createClassifier(makeDeps({
			callLLM: async () => okResult('{"outcome":"ask","risk_level":"medium","reasoning":"uncertain","confidence":0.5}'),
		}));
		const r = await classifier.classifyRisk(CTX, CONFIG);
		expect(r.outcome).toBe("ask");
	});

	it("LLM 输出带 code fence → 正则提取仍成功", async () => {
		const classifier = createClassifier(makeDeps({
			callLLM: async () => okResult('```json\n{"outcome":"allow","risk_level":"low","reasoning":"x","confidence":0.8}\n```'),
		}));
		const r = await classifier.classifyRisk(CTX, CONFIG);
		expect(r.outcome).toBe("allow");
	});
});

// ──────────────────────── C5-C7: fail-closed ────────────────────────

describe("CT2: fail-closed 路径", () => {
	it("C5: resolveModel 返回 null → fallback ask（不调 callLLM）", async () => {
		const callLLM = vi.fn(async () => okResult("x"));
		const classifier = createClassifier(makeDeps({
			resolveModel: async () => null,
			callLLM,
		}));
		const r = await classifier.classifyRisk(CTX, CONFIG);
		expect(r.outcome).toBe("ask");
		expect(r.confidence).toBe(0);
		expect(callLLM).not.toHaveBeenCalled();
	});

	it("C6: callLLM 返回 ok:false（LLM 调用失败）→ fallback ask", async () => {
		const classifier = createClassifier(makeDeps({
			callLLM: async () => failResult("network down"),
		}));
		const r = await classifier.classifyRisk(CTX, CONFIG);
		expect(r.outcome).toBe("ask");
		expect(r.confidence).toBe(0);
	});

	it("C7: LLM 输出无法解析 → parser fallback ask", async () => {
		const classifier = createClassifier(makeDeps({
			callLLM: async () => okResult("totally not json"),
		}));
		const r = await classifier.classifyRisk(CTX, CONFIG);
		expect(r.outcome).toBe("ask");
		expect(r.reasoning).toContain("parse failed");
	});
});

// ──────────────────────── C8-C10: timeout / abort ────────────────────────

describe("CT3: timeout 与 abort 兜底", () => {
	it("C8: callLLM 永挂 + 短 timeout → fallback ask（不卡死）", async () => {
		// fake timers 模拟 1s 超时流逝（M3 同款正解），避免真实等待；timeout 单位是秒，
		// classifyRisk 内 * MILLIS_PER_SECOND 转 ms 后挂 setTimeout → 推进 1000ms 触发
		vi.useFakeTimers();
		try {
			const shortTimeoutConfig: ClassifierConfig = { ...CONFIG, timeout: 1 };
			const classifier = createClassifier(makeDeps({
				callLLM: neverCallLLM(),
			}));
			const classifyPromise = classifier.classifyRisk(CTX, shortTimeoutConfig);
			await vi.advanceTimersByTimeAsync(1000);
			const r = await classifyPromise;
			expect(r.outcome).toBe("ask");
		} finally {
			vi.useRealTimers();
		}
	});

	it("C9: abort signal 已 abort → 立刻 fallback ask", async () => {
		const ac = new AbortController();
		ac.abort();
		const classifier = createClassifier(makeDeps({
			callLLM: neverCallLLM(),
		}));
		const r = await classifier.classifyRisk(CTX, CONFIG, ac.signal);
		expect(r.outcome).toBe("ask");
	});

	it("C10: timeout=0 → 不设外层超时，callLLM 正常返回", async () => {
		const noTimeoutConfig: ClassifierConfig = { ...CONFIG, timeout: 0 };
		const classifier = createClassifier(makeDeps());
		const r = await classifier.classifyRisk(CTX, noTimeoutConfig);
		expect(r.outcome).toBe("allow");
	});
});

// ──────────────────────── TC5: stopReason 透传（G3 语义承接） ────────────────────────

describe("CT4 / TC5: callLLM ok:false + stopReason 透传 → fallback + 日志区分", () => {
	it("stopReason='error' → fallback ask + onLog 含 error 与 stopReason", async () => {
		const onLog = vi.fn();
		const classifier = createClassifier(makeDeps({
			callLLM: async () => failResult("API error: 429", "error"),
			onLog,
		}));
		const r = await classifier.classifyRisk(CTX, CONFIG);
		// 关键：ok:false（无论 stopReason）→ 不能当成功 allow
		expect(r.outcome).toBe("ask");
		expect(r.confidence).toBe(0);
		// 日志保留 stopReason 区分（G3 语义不丢）
		expect(onLog).toHaveBeenCalledWith(expect.stringContaining("stopReason=error"));
	});

	it("stopReason='aborted' → fallback ask + onLog 含 aborted（TC5 abort 路径）", async () => {
		const onLog = vi.fn();
		const classifier = createClassifier(makeDeps({
			callLLM: async () => failResult("aborted", "aborted"),
			onLog,
		}));
		const r = await classifier.classifyRisk(CTX, CONFIG);
		expect(r.outcome).toBe("ask");
		expect(r.confidence).toBe(0);
		// abort 与 error 分开记（aborted 专用日志）
		expect(onLog).toHaveBeenCalledWith(expect.stringContaining("aborted"));
	});

	it("ok:false 无 stopReason（catch 路径）→ fallback + 日志含 failed", async () => {
		const onLog = vi.fn();
		const classifier = createClassifier(makeDeps({
			callLLM: async () => failResult("network timeout"),
			onLog,
		}));
		const r = await classifier.classifyRisk(CTX, CONFIG);
		expect(r.outcome).toBe("ask");
		expect(onLog).toHaveBeenCalledWith(expect.stringContaining("LLM call failed"));
	});

	it("ok:true（stopReason 正常或未设）→ 正常解析，不受 stopReason 兜底影响", async () => {
		const classifier = createClassifier(makeDeps());
		const r = await classifier.classifyRisk(CTX, CONFIG);
		expect(r.outcome).toBe("allow");
	});
});

// ──────────────────────── CT5: callLLM opts 构造 ────────────────────────

describe("CT5: callLLM opts 构造（model/messages/timeoutMs/signal）", () => {
	it("callLLM 收到解析出的 model + systemPrompt + messages（单轮 user）", async () => {
		const { spy, getLastOpts } = capturingCallLLM(okResult('{"outcome":"allow","risk_level":"low","reasoning":"x","confidence":0.9}'));
		const classifier = createClassifier(makeDeps({ callLLM: spy }));
		const r = await classifier.classifyRisk(CTX, CONFIG);
		expect(r.outcome).toBe("allow");
		const opts = getLastOpts();
		expect(opts).toBeDefined();
		expect(opts?.model).toBe(FIXED_MODEL_OBJ);
		expect(opts?.systemPrompt.length).toBeGreaterThan(0);
		expect(opts?.messages).toHaveLength(1);
		expect(opts?.messages[0]?.role).toBe("user");
		expect(opts?.messages[0]?.content).toEqual([{ type: "text", text: expect.stringContaining("ls") }]);
	});

	it("timeout 秒→毫秒传递：CONFIG.timeout=90 → opts.timeoutMs=90000", async () => {
		const { spy, getLastOpts } = capturingCallLLM(okResult('{"outcome":"allow","risk_level":"low","reasoning":"x","confidence":0.9}'));
		const classifier = createClassifier(makeDeps({ callLLM: spy }));
		await classifier.classifyRisk(CTX, CONFIG);
		const opts = getLastOpts();
		expect(opts?.timeoutMs).toBe(90_000);
	});

	it("signal 透传：classifyRisk 的 signal 进 callLLM opts.signal（abort 双保险）", async () => {
		const { spy, getLastOpts } = capturingCallLLM(okResult('{"outcome":"allow","risk_level":"low","reasoning":"x","confidence":0.9}'));
		const classifier = createClassifier(makeDeps({ callLLM: spy }));
		const ac = new AbortController();
		await classifier.classifyRisk(CTX, CONFIG, ac.signal);
		const opts = getLastOpts();
		expect(opts?.signal).toBe(ac.signal);
	});

	it("配置 thinkingLevel 不被模型支持 → warn 留痕 + reasoning 不传（不静默降级）", async () => {
		// FIXED_MODEL_OBJ reasoning:false → supportedLevels = ["off"]，配置 "high" 判定落空；
		// changeset pi-permission-thinking-level-datadriven 承诺 warn 留痕（同族 rename-session 对齐）
		const onLog = vi.fn();
		const { spy, getLastOpts } = capturingCallLLM(okResult('{"outcome":"allow","risk_level":"low","reasoning":"x","confidence":0.9}'));
		const classifier = createClassifier(makeDeps({ callLLM: spy, onLog }));
		const r = await classifier.classifyRisk(CTX, { ...CONFIG, thinkingLevel: "high" });
		expect(r.outcome).toBe("allow");
		expect(onLog).toHaveBeenCalledWith(
			expect.stringContaining('configured thinkingLevel "high" is not supported by test-co/test-model; calling without a thinking level'),
		);
		expect(getLastOpts()?.reasoning).toBeUndefined();
	});

	it("配置 thinkingLevel 被模型支持 → 命中透传，无 warn", async () => {
		const onLog = vi.fn();
		const { spy, getLastOpts } = capturingCallLLM(okResult('{"outcome":"allow","risk_level":"low","reasoning":"x","confidence":0.9}'));
		const classifier = createClassifier(makeDeps({ callLLM: spy, onLog }));
		await classifier.classifyRisk(CTX, { ...CONFIG, thinkingLevel: "off" });
		expect(onLog).not.toHaveBeenCalledWith(expect.stringContaining("not supported"));
		expect(getLastOpts()?.reasoning).toBe("off");
	});
});

// ══════ 来源: json-parser.test.ts ══════

describe("JT1: 正常 JSON（裸 JSON）", () => {
	it("裸 JSON 对象 → 解析成功", () => {
		const r = parseClassifierResponse('{"outcome":"allow","risk_level":"low","reasoning":"safe","confidence":0.9}');
		expect(r).toEqual({ outcome: "allow", risk_level: "low", reasoning: "safe", confidence: 0.9 });
	});

	it("JSON 含大写枚举 → 小写归一", () => {
		const r = parseClassifierResponse('{"outcome":"DENY","risk_level":"HIGH","reasoning":"x","confidence":0.8}');
		expect(r.outcome).toBe("deny");
		expect(r.risk_level).toBe("high");
	});
});

describe("JT2: 第一层 — 正则提取（前后有 prose / code fence）", () => {
	it("markdown code fence 包裹的 JSON → 提取成功", () => {
		const text = 'Here is the result:\n```json\n{"outcome":"ask","risk_level":"medium","reasoning":"maybe","confidence":0.5}\n```\n';
		const r = parseClassifierResponse(text);
		expect(r.outcome).toBe("ask");
		expect(r.risk_level).toBe("medium");
		expect(r.confidence).toBeCloseTo(0.5);
	});

	it("JSON 后有尾部 prose → 贪婪匹配到最后的 }", () => {
		const text = '{"outcome":"allow","risk_level":"low","reasoning":"ok","confidence":1.0} That looks safe.';
		const r = parseClassifierResponse(text);
		expect(r.outcome).toBe("allow");
	});

	it("无 { } → fallback", () => {
		expect(parseClassifierResponse("no json here at all")).toEqual(PARSE_FALLBACK_RESULT);
	});
});

describe("JT3: 第二层 — JSON.parse 失败", () => {
	it("提取到非法 JSON（缺引号）→ fallback", () => {
		expect(parseClassifierResponse('{outcome:"allow"}')).toEqual(PARSE_FALLBACK_RESULT);
	});

	it("G5 多 JSON 对象（贪婪吞掉中间）→ fallback", () => {
		// 两个独立对象：贪婪正则匹配成 '{...}{...}'，JSON.parse 失败
		const text = '{"outcome":"allow","risk_level":"low","reasoning":"a","confidence":0.1} {"outcome":"deny","risk_level":"high","reasoning":"b","confidence":0.9}';
		expect(parseClassifierResponse(text)).toEqual(PARSE_FALLBACK_RESULT);
	});
});

describe("JT4: 第三层 — 字段验证失败 → fallback", () => {
	it("outcome 非法值 → fallback", () => {
		const r = parseClassifierResponse('{"outcome":"maybe","risk_level":"low","reasoning":"x","confidence":0.5}');
		expect(r).toEqual(PARSE_FALLBACK_RESULT);
	});

	it("risk_level 非法值 → fallback", () => {
		const r = parseClassifierResponse('{"outcome":"allow","risk_level":"critical","reasoning":"x","confidence":0.5}');
		expect(r).toEqual(PARSE_FALLBACK_RESULT);
	});

	it("confidence 非数字 → fallback", () => {
		const r = parseClassifierResponse('{"outcome":"allow","risk_level":"low","reasoning":"x","confidence":"high"}');
		expect(r).toEqual(PARSE_FALLBACK_RESULT);
	});
});

describe("JT5: confidence 归一化", () => {
	it("confidence 字符串数字 → 接受", () => {
		const r = parseClassifierResponse('{"outcome":"allow","risk_level":"low","reasoning":"x","confidence":"0.7"}');
		expect(r.confidence).toBeCloseTo(0.7);
	});

	it("confidence > 1 → clamp 到 1", () => {
		const r = parseClassifierResponse('{"outcome":"allow","risk_level":"low","reasoning":"x","confidence":1.5}');
		expect(r.confidence).toBe(1);
	});

	it("confidence < 0 → clamp 到 0", () => {
		const r = parseClassifierResponse('{"outcome":"allow","risk_level":"low","reasoning":"x","confidence":-0.3}');
		expect(r.confidence).toBe(0);
	});
});

describe("JT6: 兼容字段 + 边界", () => {
	it("reason 别名（reasoning 缺省时）→ 接受", () => {
		const r = parseClassifierResponse('{"outcome":"allow","risk_level":"low","reason":"alt","confidence":0.5}');
		expect(r.reasoning).toBe("alt");
	});

	it("score 别名 confidence → 接受", () => {
		const r = parseClassifierResponse('{"outcome":"allow","risk_level":"low","reasoning":"x","score":0.4}');
		expect(r.confidence).toBeCloseTo(0.4);
	});

	it("空字符串输入 → fallback", () => {
		expect(parseClassifierResponse("")).toEqual(PARSE_FALLBACK_RESULT);
	});

	it("reasoning 缺省 → 用 fallback reasoning", () => {
		const r = parseClassifierResponse('{"outcome":"allow","risk_level":"low","confidence":0.5}');
		expect(r.reasoning).toBe(PARSE_FALLBACK_RESULT.reasoning);
	});

	it("返回的对象是深拷贝（修改不影响 PARSE_FALLBACK_RESULT）", () => {
		const r = parseClassifierResponse("garbage");
		r.reasoning = "mutated";
		expect(PARSE_FALLBACK_RESULT.reasoning).not.toBe("mutated");
	});
});

// ══════ 来源: prompt.test.ts ══════

function ctx(over: Partial<ToolInvocationContext> = {}): ToolInvocationContext {
	return {
		toolName: "bash",
		command: "ls",
		cwd: "/tmp",
		...over,
	};
}

describe("PT1: CLASSIFIER_SYSTEM_PROMPT", () => {
	it("包含 JSON 字段约束（outcome/risk_level/reasoning/confidence）", () => {
		expect(CLASSIFIER_SYSTEM_PROMPT).toContain("outcome");
		expect(CLASSIFIER_SYSTEM_PROMPT).toContain("risk_level");
		expect(CLASSIFIER_SYSTEM_PROMPT).toContain("reasoning");
		expect(CLASSIFIER_SYSTEM_PROMPT).toContain("confidence");
	});

	it("包含三态动作说明（allow/deny/ask）", () => {
		expect(CLASSIFIER_SYSTEM_PROMPT).toContain("allow");
		expect(CLASSIFIER_SYSTEM_PROMPT).toContain("deny");
		expect(CLASSIFIER_SYSTEM_PROMPT).toContain("ask");
	});
});

describe("PT2: buildClassifierUserPrompt 字段拼接", () => {
	it("默认拼接 tool/command/path/cwd", () => {
		const p = buildClassifierUserPrompt(ctx({ toolName: "bash", command: "ls -la", cwd: "/home" }));
		expect(p).toContain("tool: bash");
		expect(p).toContain("command: ls -la");
		expect(p).toContain("cwd: /home");
	});

	it("command 缺省时显示 (none)", () => {
		const p = buildClassifierUserPrompt(ctx({ toolName: "read", command: undefined }));
		expect(p).toContain("command: (none)");
	});

	it("path 缺省时显示 (none)", () => {
		const p = buildClassifierUserPrompt(ctx({ toolName: "read", path: undefined }));
		expect(p).toContain("path: (none)");
	});

	it("agentName 存在时附 agent 行；缺省则无", () => {
		const withAgent = buildClassifierUserPrompt(ctx({ agentName: "coder" }));
		expect(withAgent).toContain("agent: coder");
		const noAgent = buildClassifierUserPrompt(ctx({ agentName: undefined }));
		expect(noAgent).not.toContain("agent:");
	});
});

// ══════ 来源: model-resolver.test.ts ══════

// ──────────────────────── fixtures ────────────────────────

function makeModel(provider: string, id: string, over: Partial<Model<Api>> = {}): Model<Api> {
	return {
		id,
		name: id,
		api: "openai-completions" as Api,
		provider,
		baseUrl: "",
		reasoning: false,
		...over,
	} as Model<Api>;
}

/** 构造 mock ctx：getAll 返回给定模型，hasConfiguredAuth 按 provider 白名单判定。 */
function makeMockCtx(
	models: Model<Api>[],
	authProviders: string[],
): { modelRegistry: { getAll(): Model<Api>[]; hasConfiguredAuth(m: Model<Api>): boolean } } {
	return {
		modelRegistry: {
			getAll: vi.fn(() => models),
			hasConfiguredAuth: vi.fn((m: Model<Api>) => authProviders.includes(m.provider)),
		},
	};
}

/** 两条同 provider 模型：cost 逆序（旧排序会倒过来），验证字典序不受 cost 影响 */
const TWO_COST_MODELS = [
	makeModel("co", "expensive", { cost: { input: 1.0, output: 0, cacheRead: 0, cacheWrite: 0 } }),
	makeModel("co", "cheap", { cost: { input: 0.1, output: 0, cacheRead: 0, cacheWrite: 0 } }),
];

// ──────────────────────── MRT1: modelRegistry 数据源（TC8） ────────────────────────

describe("MRT1: listAvailableModels 走 modelRegistry（TC8）", () => {
	it("OAuth provider 模型可见：hasConfiguredAuth 通过 → 进 Map（不再读 models.json）", () => {
		// 用户只经 pi auth login 配了官方 provider（模型来自 registry 内置 catalog）
		const ctx = makeMockCtx(
			[makeModel("anthropic", "claude-sonnet-4"), makeModel("anthropic", "claude-haiku")],
			["anthropic"],
		);
		const map = listAvailableModels(ctx);
		const models = map.get("anthropic") ?? [];
		expect(models.map((m) => m.id)).toEqual(["claude-haiku", "claude-sonnet-4"]);
		// hasConfiguredAuth 被调用（过滤依赖它）
		expect(ctx.modelRegistry.hasConfiguredAuth).toHaveBeenCalled();
	});

	it("hasConfiguredAuth 负向：无 auth 的 provider 被剔除（不进 Map）", () => {
		const ctx = makeMockCtx(
			[makeModel("auth-co", "m1"), makeModel("noauth-co", "m2")],
			["auth-co"], // 只有 auth-co 配了 auth
		);
		const map = listAvailableModels(ctx);
		expect(map.has("auth-co")).toBe(true);
		expect(map.has("noauth-co")).toBe(false); // 无 auth 剔除
	});

	it("registry 空 → 空 Map（不 throw，调用方降级「无可选模型」）", () => {
		const ctx = makeMockCtx([], []);
		const map = listAvailableModels(ctx);
		expect(map.size).toBe(0);
	});

	it("entry 不含 apiKey/hasApiKey 字段（E1 死字段已删）", () => {
		const ctx = makeMockCtx([makeModel("co", "m1")], ["co"]);
		const map = listAvailableModels(ctx);
		const entry = map.get("co")?.[0];
		expect(entry).toBeDefined();
		expect("apiKey" in (entry as object)).toBe(false);
		expect("hasApiKey" in (entry as object)).toBe(false);
		// 基础字段齐全
		expect(entry?.provider).toBe("co");
		expect(entry?.id).toBe("m1");
		expect(entry?.api).toBe("openai-completions");
	});
});

// ──────────────────────── MRT2: 排序（TC9） ────────────────────────

describe("MRT2: 排序 provider+id 字典序（TC9，不再按 cost.input）", () => {
	it("provider 内 model 按 id 字典序（cost 逆序也不影响）", () => {
		const ctx = makeMockCtx(TWO_COST_MODELS, ["co"]);
		const map = listAvailableModels(ctx);
		const models = map.get("co") ?? [];
		// 旧实现按 cost.input 升序 → expensive(1.0) 在 cheap(0.1) 后；
		// 新实现按 id 字典序 → cheap < expensive（字母序），与 cost 无关
		expect(models.map((m) => m.id)).toEqual(["cheap", "expensive"]);
	});

	it("provider 间按字母序（Map 插入序）", () => {
		const ctx = makeMockCtx(
			[makeModel("zebra-co", "m1"), makeModel("alpha-co", "m2")],
			["zebra-co", "alpha-co"],
		);
		const map = listAvailableModels(ctx);
		expect([...map.keys()]).toEqual(["alpha-co", "zebra-co"]);
	});

	it("全量排序：多 provider 多 model 整体 provider+id 字典序", () => {
		const ctx = makeMockCtx(
			[
				makeModel("zebra-co", "b-model"),
				makeModel("alpha-co", "z-model"),
				makeModel("alpha-co", "a-model"),
			],
			["zebra-co", "alpha-co"],
		);
		const map = listAvailableModels(ctx);
		expect([...map.keys()]).toEqual(["alpha-co", "zebra-co"]);
		expect(map.get("alpha-co")?.map((m) => m.id)).toEqual(["a-model", "z-model"]);
		expect(map.get("zebra-co")?.map((m) => m.id)).toEqual(["b-model"]);
	});
});

// ──────────────────────── MRT3: E1 零残留（TC7） ────────────────────────

describe("MRT3: E1 apiKey 死字段零残留（TC7）", () => {
	it("model-resolver.ts 源码无 apiKey / hasApiKey 字段定义与填充", () => {
		const source = readFileSync(new URL("../model-resolver.ts", import.meta.url), "utf-8");
		// 匹配字段定义/填充形式（注释里的历史描述不算残留）
		expect(source).not.toMatch(/apiKey\??\s*:/);
		expect(source).not.toMatch(/hasApiKey\s*:/);
		expect(source).not.toMatch(/loadModelsJson\s*\(/);
		expect(source).not.toMatch(/flattenModels\s*\(/);
	});
});
