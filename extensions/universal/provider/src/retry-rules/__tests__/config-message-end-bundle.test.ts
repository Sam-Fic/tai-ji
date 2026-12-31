/**
 * config-message-end-bundle.test.ts —— retry-rules 集成池合并产物（integration-merge
 * batch-small-b，附带夹具卫生修复）。
 *
 * 共同被测业务模块：retry-rules 扩展配置加载（config.ts 复制体校验 + loadConfig 热重载）
 * + message_end 钩子消费配置（index.ts rewriteMessageForRetry + pi.on 装配 + 降级告警）。
 * mock 相容：config 段的 @zhushanwen/pi-ext-kit/logger mock（getLogger / createLogger /
 * setPiHandle）保持文件级——message-end 段经 index.ts 的 getLogger("retry-rules") 拿到的
 * 是同一 loggerMock，vi.spyOn(logger, "warn") 计数语义不变（每用例新建 spy，spy 生命周期
 * 外的调用不进计数）。顶层正文按来源文件 describe 纯前缀分节，it 层名零改动；两段原
 * beforeEach/afterEach（mkdtemp 夹具 + PI_CODING_AGENT_DIR stub + clearConfigCache）合并
 * 为单一文件级钩子。
 *
 * 卫生修复（合并顺手项）：原 index-message-end.test.ts:21 模块级 mkdtempSync 全文件零
 * rmSync（每轮泄漏一个 tmpdir），原 config.test.ts afterEach 同样无 rmSync（每用例泄漏
 * 一个 tmpdir）——本载体改为 beforeEach 每用例新建夹具目录 + afterEach rmSync 两清，
 * 零 tmpdir 泄漏。
 *
 * 来源：
 *   - src/__tests__/config.test.ts（12 用例，skip 0）
 *   - src/__tests__/index-message-end.test.ts（9 用例，skip 0）
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getLogger } from "@zhushanwen/pi-ext-kit/logger";
import { clearConfigCache } from "@zhushanwen/pi-ext-kit/config";

import { RETRY_RULES_DOMAIN, RETRY_RULE_KINDS_BY_CLASS } from "@taiji/shared";

import {
	DEFAULT_RETRY_RULES_EXT_CONFIG,
	HTTP_STATUS_CLASS_MAX,
	HTTP_STATUS_CLASS_MIN,
	ID_MAX_LEN,
	isDangerousRetryPattern,
	isRetryRulesExtConfig,
	JSON_PATH_MAX_LEN,
	KINDS_BY_CLASS,
	loadRetryRulesConfig,
	MATCH_COUNT_MAX,
	MATCH_VALUE_MAX_LEN,
	NAME_MAX_LEN,
	normalizeRetryRulesConfig,
	PATTERN_MAX_LEN,
	RULES_MAX,
	validateRetryRuleFields,
	WAIT_HINT_MAX_LEN,
} from "../config.ts";
import { TEXT_MAX_LEN } from "../rules.ts";

import retryRulesExtension, { rewriteMessageForRetry } from "../index.ts";

const { loggerMock } = vi.hoisted(() => ({
	loggerMock: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("@zhushanwen/pi-ext-kit/logger", () => ({
	getLogger: () => loggerMock,
	createLogger: () => loggerMock,
	setPiHandle: vi.fn(),
}));

let agentDir: string;

beforeEach(() => {
	agentDir = mkdtempSync(join(tmpdir(), "retry-rules-bundle-"));
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	clearConfigCache();
});

afterEach(() => {
	vi.unstubAllEnvs();
	clearConfigCache();
	rmSync(agentDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

// ======== 来源：config.test.ts ========

function writeConfigFile(content: unknown): void {
	mkdirSync(join(agentDir, "config"), { recursive: true });
	writeFileSync(join(agentDir, "config", "retry-rules-ext-config.json"), JSON.stringify(content, null, 2), "utf-8");
}

const VALID_RULE = {
	id: "zhipu-1302",
	name: "智谱 1302",
	verdict: "retryable",
	match: [{ kind: "jsonPath", path: "error.code", operator: "equals", value: "1302" }],
	class: "provider",
	source: "custom",
};

describe("validateRetryRuleFields（镜像 shared 域）", () => {
	it("合法规则通过", () => {
		expect(validateRetryRuleFields(VALID_RULE)).toEqual({ ok: true });
	});

	it("非对象 / verdict 词表外 / 危险正则 / jsonPath 缺值分别拒绝", () => {
		expect(validateRetryRuleFields(null).ok).toBe(false);
		const badVerdict = validateRetryRuleFields({ ...VALID_RULE, verdict: "non-retryable" });
		expect(badVerdict.ok).toBe(false);
		if (!badVerdict.ok) expect(badVerdict.errors.join(";")).toContain("non_retryable");
		const dangerous = validateRetryRuleFields({ ...VALID_RULE, match: [{ kind: "pattern", pattern: "(.+)*x" }] });
		expect(dangerous.ok).toBe(false);
		if (!dangerous.ok) expect(dangerous.errors.join(";")).toContain("嵌套量词");
		const noValue = validateRetryRuleFields({ ...VALID_RULE, match: [{ kind: "jsonPath", path: "error.code", operator: "equals" }] });
		expect(noValue.ok).toBe(false);
	});

	it("source 域校验（复制体扩展面：bundle 侧 source 必填）", () => {
		const { source: _s, ...noSource } = VALID_RULE;
		expect(validateRetryRuleFields(noSource).ok).toBe(false);
	});

	it("isDangerousRetryPattern 与 shared 同判定", () => {
		expect(isDangerousRetryPattern("(.+)*")).toBe(true);
		expect(isDangerousRetryPattern("(?:a|b+)+")).toBe(true);
		expect(isDangerousRetryPattern('"code"\\s*:\\s*"?(?:1308|1310)"?')).toBe(false);
	});

	it("kind 字段校验（镜像 shared collectKindErrors：per-class 闭合值域 + engine 前缀开放面）", () => {
		expect(validateRetryRuleFields({ ...VALID_RULE, kind: "rate_limited" }).ok).toBe(true);
		expect(validateRetryRuleFields({ ...VALID_RULE, class: "engine", kind: "engine_aborted" }).ok).toBe(true);
		const wrongKind = validateRetryRuleFields({ ...VALID_RULE, kind: "turn_budget_exhausted" });
		expect(wrongKind.ok).toBe(false);
		if (!wrongKind.ok) expect(wrongKind.errors.join(";")).toContain("rate_limited / protocol_unsupported");
		const badEngine = validateRetryRuleFields({ ...VALID_RULE, class: "engine", kind: "aborted" });
		expect(badEngine.ok).toBe(false);
		if (!badEngine.ok) expect(badEngine.errors.join(";")).toContain("engine_");
		expect(validateRetryRuleFields({ ...VALID_RULE, kind: undefined }).ok).toBe(true);
	});

	it("kind 词表值级对账 = shared RETRY_RULE_KINDS_BY_CLASS（SSOT 镜像防线）", () => {
		expect(KINDS_BY_CLASS).toEqual(RETRY_RULE_KINDS_BY_CLASS);
	});

	it("域常量值级对账 = shared RETRY_RULES_DOMAIN（SSOT 镜像防线：shared 侧调值本测试即红，强制同步复制体）", () => {
		expect({
			patternMaxLen: PATTERN_MAX_LEN,
			idMaxLen: ID_MAX_LEN,
			nameMaxLen: NAME_MAX_LEN,
			jsonPathMaxLen: JSON_PATH_MAX_LEN,
			matchValueMaxLen: MATCH_VALUE_MAX_LEN,
			waitHintMaxLen: WAIT_HINT_MAX_LEN,
			matchCountMax: MATCH_COUNT_MAX,
			customRulesMax: RULES_MAX,
			textMaxLen: TEXT_MAX_LEN,
			httpStatusClassMin: HTTP_STATUS_CLASS_MIN,
			httpStatusClassMax: HTTP_STATUS_CLASS_MAX,
		}).toEqual(RETRY_RULES_DOMAIN);
	});
});

describe("loadRetryRulesConfig（热重载读取）", () => {
	it("文件缺失回落默认空集（安全态：判定不生效 = pi 原生词表兜底）", () => {
		expect(loadRetryRulesConfig()).toEqual(DEFAULT_RETRY_RULES_EXT_CONFIG);
	});

	it("合法文件读出生效规则", () => {
		writeConfigFile({ version: 1, customRules: [VALID_RULE], effectiveRules: [VALID_RULE] });
		expect(loadRetryRulesConfig().effectiveRules).toHaveLength(1);
	});

	it("非法条目文件回落默认空集 + onWarning 收到错误清单（不静默修正）", () => {
		writeConfigFile({ version: 1, customRules: [], effectiveRules: [{ ...VALID_RULE, verdict: "bogus" }] });
		const warnings: string[] = [];
		const config = loadRetryRulesConfig((msg) => warnings.push(msg));
		expect(config).toEqual(DEFAULT_RETRY_RULES_EXT_CONFIG);
		expect(warnings.join(";")).toContain("裁决");
	});
});

describe("normalize / guard（复制体）", () => {
	it("isRetryRulesExtConfig：默认与合法形态通过；段缺失拒绝", () => {
		expect(isRetryRulesExtConfig(DEFAULT_RETRY_RULES_EXT_CONFIG)).toBe(true);
		expect(isRetryRulesExtConfig({ version: 1, customRules: [VALID_RULE], effectiveRules: [] })).toBe(true);
		expect(isRetryRulesExtConfig({ version: 1, customRules: [] })).toBe(false);
	});

	it("normalizeRetryRulesConfig：非法输入 throw 且消息含逐项错误", () => {
		expect(() => normalizeRetryRulesConfig({ version: 1, customRules: "x", effectiveRules: [] })).toThrow();
	});
});

// ======== 来源：index-message-end.test.ts ========

/** 写 ext-config（effectiveRules 单条 pattern 规则）。 */
function writeConfig(effectiveRules: unknown[]): void {
	mkdirSync(join(agentDir, "config"), { recursive: true });
	writeFileSync(
		join(agentDir, "config", "retry-rules-ext-config.json"),
		JSON.stringify({ version: 1, customRules: [], effectiveRules }, null, 2),
		"utf-8",
	);
}

const RPM_RULE = {
	id: "rpm",
	name: "RPM 限流",
	verdict: "retryable",
	match: [{ kind: "pattern", pattern: "rpm limit exceeded" }],
	class: "provider",
	source: "builtin",
};

const ERROR_MESSAGE = {
	role: "assistant",
	stopReason: "error",
	errorMessage: "membership rpm limit exceeded: 101/100 resets 2026-10-23T12:00:00.000Z",
};

describe("rewriteMessageForRetry（message_end 钩子判定壳）", () => {
	it("stopReason=error 且规则命中 → 返回改写消息（追加标记、原文保留、role 不变）", () => {
		writeConfig([RPM_RULE]);
		const result = rewriteMessageForRetry(ERROR_MESSAGE);
		expect(result).toBeDefined();
		expect(result?.message.role).toBe("assistant");
		expect(result?.message.stopReason).toBe("error");
		expect(result?.message.errorMessage?.startsWith(ERROR_MESSAGE.errorMessage)).toBe(true);
		expect(result?.message.errorMessage).toContain("[taiji-retry:");
	});

	it("无规则命中 → undefined（不改写，pi 原生词表兜底）", () => {
		writeConfig([]);
		expect(rewriteMessageForRetry(ERROR_MESSAGE)).toBeUndefined();
	});

	it("非 assistant / 非 error 停因 / 无 errorMessage → undefined（探针 §5 覆盖边界）", () => {
		writeConfig([RPM_RULE]);
		expect(rewriteMessageForRetry({ role: "user", errorMessage: "rpm limit exceeded" })).toBeUndefined();
		expect(rewriteMessageForRetry({ role: "assistant", stopReason: "stop", errorMessage: "rpm limit exceeded" })).toBeUndefined();
		expect(rewriteMessageForRetry({ role: "assistant", stopReason: "error" })).toBeUndefined();
		expect(rewriteMessageForRetry({ role: "assistant", stopReason: "error", errorMessage: "" })).toBeUndefined();
	});

	it("配置热重载：文件变更后下一轮判定即生效（mtime+size 读时刷新，无进程重启）", () => {
		writeConfig([]);
		expect(rewriteMessageForRetry(ERROR_MESSAGE)).toBeUndefined();
		// 用户保存自定义规则 → runtime RMW 落盘 → 下一轮判定直读生效
		writeConfig([
			{
				id: "custom-a",
				name: "用户规则",
				verdict: "retryable",
				match: [{ kind: "pattern", pattern: "custom-provider-code-42" }],
				class: "provider",
				source: "custom",
			},
		]);
		const result = rewriteMessageForRetry({ role: "assistant", stopReason: "error", errorMessage: "boom: custom-provider-code-42" });
		expect(result?.message.errorMessage).toContain("[taiji-retry:");
	});

	it("停用回落前提（结构性断言）：配置 schema 无 enabled 独立开关——停用走 pi 原生 retry 配置（agent-session.js:787 停用门在 errorMessage 词表判定之前）", () => {
		writeConfig([RPM_RULE]);
		// 判定层在配置任意外形下均只认 verdict 字段：不存在任何「扩展侧停用开关」输入位；
		// pi 侧停用（enabled=false / maxRetries=0）时本扩展的改写结果不会进入重试循环——
		// 该上游门控行为的运行时断言归真机剧本（L3），本处锁扩展侧结构前提：
		// 命中 RPM_RULE → 改写发生（标记前缀 + 原文保留的具体形态）
		const rewritten = rewriteMessageForRetry(ERROR_MESSAGE);
		expect(rewritten?.message.errorMessage).toContain("[taiji-retry:");
		expect(rewritten?.message.errorMessage?.startsWith(ERROR_MESSAGE.errorMessage)).toBe(true);
	});
});

// ── entry 装配形态（C-ext-05 契约测试，形态对齐 delivery-port pi-host.test.ts mock pi 先例）──

type RegisteredEvent = { event: string; handler: (raw: unknown) => unknown };

/** fake pi：记录 on 注册（pi-host.test.ts makePi 同款形态）。 */
function makePi() {
	const registered: RegisteredEvent[] = [];
	const pi = {
		on: (event: string, handler: (raw: unknown) => unknown) => {
			registered.push({ event, handler });
			return () => {};
		},
	};
	return { pi, registered };
}

describe("retryRulesExtension entry 装配（pi.on 接线）", () => {
	it('注册事件名 = "message_end"；handler 收 event.message，命中改写原样透传（MessageEndEventResult.message）', () => {
		writeConfig([RPM_RULE]);
		const { pi, registered } = makePi();
		retryRulesExtension(pi as never);

		expect(registered.map((r) => r.event)).toEqual(["message_end"]);

		const event = { message: { ...ERROR_MESSAGE } };
		const result = registered[0].handler(event) as { message: { errorMessage: string } } | undefined;
		expect(result).toBeDefined();
		expect(result?.message.errorMessage).toContain("[taiji-retry:");
		// 透传不改事件入参对象（改写返回新消息，spread 守恒）
		expect(event.message.errorMessage).toBe(ERROR_MESSAGE.errorMessage);
	});

	it("不命中规则 → handler 返回 undefined（钩子无操作）", () => {
		writeConfig([]);
		const { pi, registered } = makePi();
		retryRulesExtension(pi as never);
		expect(registered[0].handler({ message: { ...ERROR_MESSAGE } })).toBeUndefined();
	});
});

// ── 配置降级告警（onWarning → extension logger，去重 = mtime+size 缓存）──

describe("非法配置降级告警（loadRetryRulesConfig onWarning 接线）", () => {
	it("坏 JSON → 回落空规则集不改写且告警一次；同文件重复判定去重；修正保存后恢复且不再告警", () => {
		mkdirSync(join(agentDir, "config"), { recursive: true });
		writeFileSync(join(agentDir, "config", "retry-rules-ext-config.json"), "{ not json", "utf-8");
		const logger = getLogger("retry-rules");
		const warnSpy = vi.spyOn(logger, "warn");

		// 首次判定：回落空规则集（无改写）+ 告警留痕（含配置文件路径与回落说明）
		expect(rewriteMessageForRetry(ERROR_MESSAGE)).toBeUndefined();
		expect(warnSpy).toHaveBeenCalledTimes(1);
		const warning = String(warnSpy.mock.calls[0]?.[0]);
		expect(warning).toContain("retry-rules-ext-config.json");
		expect(warning).toContain("已回落空规则集");

		// 去重：同一损坏文件版本的后续判定命中 mtime+size 缓存，不再重复告警
		rewriteMessageForRetry(ERROR_MESSAGE);
		rewriteMessageForRetry(ERROR_MESSAGE);
		expect(warnSpy).toHaveBeenCalledTimes(1);
		warnSpy.mockRestore();

		// 修正保存（mtime/size 变化）→ 重读重校生效，合法配置不告警
		writeConfig([RPM_RULE]);
		const warnSpyAfterFix = vi.spyOn(logger, "warn");
		expect(rewriteMessageForRetry(ERROR_MESSAGE)).toBeDefined();
		expect(warnSpyAfterFix).not.toHaveBeenCalled();
	});

	it("合法配置判定 → 零告警（降级通道不误报）", () => {
		writeConfig([RPM_RULE]);
		const logger = getLogger("retry-rules");
		const warnSpy = vi.spyOn(logger, "warn");
		const rewritten = rewriteMessageForRetry(ERROR_MESSAGE);
		expect(rewritten?.message.errorMessage).toContain("[taiji-retry:");
		expect(warnSpy.mock.calls).toEqual([]);
	});
});
