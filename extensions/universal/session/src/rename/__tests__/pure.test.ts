// pure.test.ts —— rename-session 集成池合并产物（integration-merge batch-small-a）。
// 共同被测业务模块：pure.js 配置/纯函数链（loadRenameConfig / saveRenameConfig 经 llm-shared，
// commands.js 的 executeAutoRenameCommand 内部消费同一 loadRenameConfig/saveRenameConfig 面）。
// mock 相容：全簇零 vi.mock；两源同款 env 纪律（PI_CODING_AGENT_DIR 直写 + describe 级存原恢复）。
// 顶层正文按来源文件 describe 纯前缀分节，it 层名零改动。
//
// 未并入（按 batch-small-a §3.3 不合并清单）：e2e/harness.test.mjs 与 e2e/scenarios.test.mjs
// 维持独立——前者是主配置 include 白名单显式成员（e2e 断言与场景分离边界），后者是
// TAIJI_PI_LIVE 硬门的显式跑入口 vitest 包装，任何常规载体不得吸收。
//
// 来源：
//   - src/__tests__/pure.test.ts（64 用例，skip 0，载体）
//   - src/__tests__/commands.test.ts（9 用例，skip 0）【并入】

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clearConfigCache, getConfigPath } from "@zhushanwen/pi-ext-kit/config";

import { executeAutoRenameCommand } from "../commands.js";
import {
	DEFAULT_RENAME_CONFIG,
	RENAME_INSTRUCTION_MAX_LENGTH,
	cleanTitle,
	countSuccessfulAssistantReplies,
	countUserMessages,
	loadRenameConfig,
	normalizeRenameConfig,
	saveRenameConfig,
	setAutoRenameSwitch,
} from "../pure.js";

// ────────────────────────────────────────────────────
// countSuccessfulAssistantReplies（触发判定用的成功-turn 计数）
// ────────────────────────────────────────────────────

describe("countSuccessfulAssistantReplies", () => {
	it("TC-S1: 混合 stopReason（stop×1/toolUse/error/length/user/compaction）→ 只数 stop 的 assistant，返回 1", () => {
		const entries = [
			{ type: "message", message: { role: "user" } },
			{ type: "message", message: { role: "assistant", stopReason: "toolUse" } },
			{ type: "message", message: { role: "assistant", stopReason: "error" } },
			{ type: "message", message: { role: "assistant", stopReason: "length" } },
			{ type: "message", message: { role: "assistant", stopReason: "stop" } },
			{ type: "compaction" },
		];
		expect(countSuccessfulAssistantReplies(entries)).toBe(1);
	});

	it("TC-S2: 工具型首轮（多 toolUse + 最终 1 stop）→ 1（轮末最终 iteration 才触发）", () => {
		const entries = [
			{ type: "message", message: { role: "user" } },
			{ type: "message", message: { role: "assistant", stopReason: "toolUse" } },
			{ type: "message", message: { role: "assistant", stopReason: "toolUse" } },
			{ type: "message", message: { role: "assistant", stopReason: "stop" } },
		];
		expect(countSuccessfulAssistantReplies(entries)).toBe(1);
	});

	it("TC-S3: 仅 error 轮 → 0（error 轮不命名，延迟到下一成功轮）", () => {
		const entries = [
			{ type: "message", message: { role: "user" } },
			{ type: "message", message: { role: "assistant", stopReason: "error" } },
		];
		expect(countSuccessfulAssistantReplies(entries)).toBe(0);
	});

	it("TC-S4: 2 个 stop（已有成功轮后的新 session round）→ 2（不再触发）", () => {
		const entries = [
			{ type: "message", message: { role: "user" } },
			{ type: "message", message: { role: "assistant", stopReason: "stop" } },
			{ type: "message", message: { role: "user" } },
			{ type: "message", message: { role: "assistant", stopReason: "stop" } },
		];
		expect(countSuccessfulAssistantReplies(entries)).toBe(2);
	});

	it("TC-S5: assistant 无 stopReason 字段 → 不计（只认显式 stop，宽松数据不误触发）", () => {
		const entries = [
			{ type: "message", message: { role: "user" } },
			{ type: "message", message: { role: "assistant" } },
		];
		expect(countSuccessfulAssistantReplies(entries)).toBe(0);
	});
});

// ────────────────────────────────────────────────────
// countUserMessages（first-prompt 模式首条判定——message_end(user) handler 内
// entries 计数 === 0 ⇔ 本条即 session 首条 user，探针 P1 实测该时点 entries 不含本条）
// ────────────────────────────────────────────────────

describe("countUserMessages", () => {
	it("TC-D2-1: 空 entries（session 刚创建，本条 user 尚未 append）→ 0（first-prompt 触发态）", () => {
		expect(countUserMessages([])).toBe(0);
	});

	it("TC-D2-2: 含非 user entry（session_info / compaction / assistant）但无 user → 0（探针 P1 实测形态）", () => {
		const entries = [
			{ type: "session_info", data: {} },
			{ type: "message", message: { role: "assistant", stopReason: "stop" } },
			{ type: "compaction" },
		];
		expect(countUserMessages(entries)).toBe(0);
	});

	it("TC-D2-3: 首条 user 已 append（本条之后到达的 message_end 视角）→ 1（不再触发）", () => {
		const entries = [
			{ type: "message", message: { role: "user", content: "首条" } },
			{ type: "message", message: { role: "assistant", stopReason: "stop" } },
		];
		expect(countUserMessages(entries)).toBe(1);
	});

	it("TC-D2-4: 多 user 混排（steering/多轮）→ 只数 user，计数 ≥2 不触发", () => {
		const entries = [
			{ type: "message", message: { role: "user", content: "第一条" } },
			{ type: "message", message: { role: "user", content: "第二条" } },
			{ type: "message", message: { role: "assistant", stopReason: "stop" } },
			{ type: "message", message: { role: "user", content: "第三条" } },
		];
		expect(countUserMessages(entries)).toBe(3);
	});

	it("TC-D2-5: message entry 缺 message 字段 / role 缺失 → 不计（宽松数据不误触发）", () => {
		const entries = [{ type: "message" }, { type: "message", message: {} }];
		expect(countUserMessages(entries)).toBe(0);
	});
});

// ────────────────────────────────────────────────────
// cleanTitle（收敛自旧 extractTitle，输入改为 string：callLLM 已 extractText+trim）
// ────────────────────────────────────────────────────

describe("cleanTitle", () => {
	it("trim 首尾空白 → '修复登录 bug'", () => {
		expect(cleanTitle("  修复登录 bug  \n", 50)).toBe("修复登录 bug");
	});

	it("去引号 + markdown 强调 → '重构 API 层'", () => {
		expect(cleanTitle('"**重构 API 层**"', 50)).toBe("重构 API 层");
	});

	it("去中文引号 → '标题'", () => {
		expect(cleanTitle("“标题”", 50)).toBe("标题");
	});

	it("超长文本截断到 maxLength 码点", () => {
		const long = "这是一个非常非常非常非常非常非常非常非常非常非常非常非常非常非常非常非常非常长的标题".repeat(3);
		const result = cleanTitle(long, 50);
		expect(Array.from(result).length).toBe(50);
	});

	it("空串 → ''", () => {
		expect(cleanTitle("", 50)).toBe("");
	});

	it("纯空白 → ''", () => {
		expect(cleanTitle("   \n\t  ", 50)).toBe("");
	});

	it("仅引号/markdown → ''（去完为空）", () => {
		expect(cleanTitle('""**``', 50)).toBe("");
	});

	it("maxLength 小于标题长度 → 截断", () => {
		expect(Array.from(cleanTitle("abcdefghij", 5)).length).toBe(5);
	});

	it("标题长度等于 maxLength → 原样", () => {
		expect(cleanTitle("abcde", 5)).toBe("abcde");
	});

	// ── B1: 内部空白归一化（多行标题不破坏 UI 渲染） ──

	it("B1: 多行标题（含 \n）→ 换行压成单空格", () => {
		expect(cleanTitle("重构API层\n更新文档", 50)).toBe("重构API层 更新文档");
	});

	it("B1: 混合空白（\r\n\t 多个）→ 全部压成单空格", () => {
		expect(cleanTitle("重构\tAPI\r\n层  更新", 50)).toBe("重构 API 层 更新");
	});

	it("B1: 首尾空白仍被 trim（归一化不影响首尾裁剪）", () => {
		expect(cleanTitle("  \n修复登录 bug\n  ", 50)).toBe("修复登录 bug");
	});

	// ── 尾部标点清理（slug 风格配套：标题不带句尾标点，LLM 漏遵从时兜底） ──

	it("尾部中文句号清除 → '修复登录超时'", () => {
		expect(cleanTitle("修复登录超时。", 50)).toBe("修复登录超时");
	});

	it("尾部英文逗号清除 → 'refactor-loader'", () => {
		expect(cleanTitle("refactor-loader,", 50)).toBe("refactor-loader");
	});

	it("尾部感叹号清除（中间全角冒号保留）→ '重构：配置'", () => {
		expect(cleanTitle("重构：配置！", 50)).toBe("重构：配置");
	});

	it("中间标点保留（version 号的点不在首尾）→ 'v1.2.3'", () => {
		expect(cleanTitle("v1.2.3", 50)).toBe("v1.2.3");
	});

	it("尾部标点+引号连排一次清干净 → '修复登录超时'", () => {
		expect(cleanTitle('修复登录超时。”"', 50)).toBe("修复登录超时");
	});

	it("全尾部标点标题 → ''（清完为空）", () => {
		expect(cleanTitle("。。。", 50)).toBe("");
	});

	it("尾部标点后随空白 → 标点清除后 trim 仍干净 → '重构配置'", () => {
		expect(cleanTitle("重构配置。 ", 50)).toBe("重构配置");
	});
});

// ────────────────────────────────────────────────────
// DEFAULT_RENAME_CONFIG
// ────────────────────────────────────────────────────

describe("DEFAULT_RENAME_CONFIG", () => {
	it("默认值：enabled=false / model=空 ref / mode=first-stop / maxTitleLength=50 / thinkingLevel=off / style=slug / customInstruction=空串", () => {
		expect(DEFAULT_RENAME_CONFIG.enabled).toBe(false);
		expect(DEFAULT_RENAME_CONFIG.model).toEqual({ type: "ref", ref: "" });
		expect(DEFAULT_RENAME_CONFIG.mode).toBe("first-stop");
		expect(DEFAULT_RENAME_CONFIG.maxTitleLength).toBe(50);
		expect(DEFAULT_RENAME_CONFIG.thinkingLevel).toBe("off");
		// 三处默认值真相（本常量 / runtime rename-session-config.ts 镜像 / package.json
		// startupConfig.content）同批收敛的字面值锁定：改任一侧须双侧同步（runtime 测试侧
		// 以建文件基底断言锁定同值，单侧改动必红）
		expect(DEFAULT_RENAME_CONFIG.style).toBe("slug");
		expect(DEFAULT_RENAME_CONFIG.customInstruction).toBe("");
	});

	it("RENAME_INSTRUCTION_MAX_LENGTH = 2000（与 @taiji/shared 协议字面值同值的手写镜像锁定，改任一侧双侧同步）", () => {
		expect(RENAME_INSTRUCTION_MAX_LENGTH).toBe(2000);
	});
});

// ────────────────────────────────────────────────────
// normalizeRenameConfig
// ────────────────────────────────────────────────────

describe("normalizeRenameConfig", () => {
	it("非对象（string/null/array）→ 全默认", () => {
		expect(normalizeRenameConfig("x")).toEqual(DEFAULT_RENAME_CONFIG);
		expect(normalizeRenameConfig(null)).toEqual(DEFAULT_RENAME_CONFIG);
		expect(normalizeRenameConfig([])).toEqual(DEFAULT_RENAME_CONFIG);
	});

	it("空对象 → 全默认", () => {
		expect(normalizeRenameConfig({})).toEqual(DEFAULT_RENAME_CONFIG);
	});

	it("合法完整配置 → 原样返回", () => {
		const cfg = {
			enabled: true,
			model: { type: "ref", ref: "deepseek/chat" },
			mode: "first-prompt",
			maxTitleLength: 30,
			thinkingLevel: "high",
			style: "emoji",
			customInstruction: "自定义指令",
		};
		expect(normalizeRenameConfig(cfg)).toEqual(cfg);
	});

	// ── mode 三值枚举（normalize 逐字段校验回默认） ──

	it("mode 三个合法值（first-prompt/first-stop/agent-tool）→ 原样保留", () => {
		for (const mode of ["first-prompt", "first-stop", "agent-tool"] as const) {
			expect(normalizeRenameConfig({ mode }).mode).toBe(mode);
		}
	});

	it("TC-D1-1: 旧 config 无 mode 字段 → first-stop（零迁移，现状行为）", () => {
		const r = normalizeRenameConfig({ enabled: true, maxTitleLength: 30 });
		expect(r.mode).toBe("first-stop");
	});

	it("TC-D1-2: mode 非法值（未知字符串 / 非字符串 / null）→ first-stop，其余字段不受影响（粒度容错）", () => {
		expect(normalizeRenameConfig({ mode: "always" }).mode).toBe("first-stop");
		expect(normalizeRenameConfig({ mode: 42 }).mode).toBe("first-stop");
		expect(normalizeRenameConfig({ mode: null }).mode).toBe("first-stop");
		const r = normalizeRenameConfig({ mode: "always", enabled: true, maxTitleLength: 20 });
		expect(r).toEqual({
			enabled: true,
			model: { type: "ref", ref: "" },
			mode: "first-stop",
			maxTitleLength: 20,
			thinkingLevel: "off",
			style: "slug",
			customInstruction: "",
		});
	});

	it("enabled 非 boolean → 回默认 false，但合法 ref 仍保留", () => {
		const r = normalizeRenameConfig({ enabled: "yes", model: { type: "ref", ref: "a/b" } });
		expect(r.enabled).toBe(false);
		expect(r.model).toEqual({ type: "ref", ref: "a/b" });
	});

	it("maxTitleLength 非正整数 → 回默认 50", () => {
		expect(normalizeRenameConfig({ maxTitleLength: 0 }).maxTitleLength).toBe(50);
		expect(normalizeRenameConfig({ maxTitleLength: -5 }).maxTitleLength).toBe(50);
		expect(normalizeRenameConfig({ maxTitleLength: 1.5 }).maxTitleLength).toBe(50);
		expect(normalizeRenameConfig({ maxTitleLength: "x" }).maxTitleLength).toBe(50);
	});

	it("model 非法（未知 type / 非 object / 非 ref 形式）→ 回默认空 ref", () => {
		expect(normalizeRenameConfig({ model: { type: "unknown" } }).model).toEqual({ type: "ref", ref: "" });
		expect(normalizeRenameConfig({ model: "scoped" }).model).toEqual({ type: "ref", ref: "" });
		expect(normalizeRenameConfig({ model: { type: "available" } }).model).toEqual({ type: "ref", ref: "" });
		expect(normalizeRenameConfig({ model: { type: "scoped" } }).model).toEqual({ type: "ref", ref: "" });
		expect(normalizeRenameConfig({ model: { type: "fallback", refs: ["a/b"] } }).model).toEqual({ type: "ref", ref: "" });
	});

	it("model ref 缺 ref 字段 / ref 非 string → 回默认空 ref", () => {
		expect(normalizeRenameConfig({ model: { type: "ref" } }).model).toEqual({ type: "ref", ref: "" });
		expect(normalizeRenameConfig({ model: { type: "ref", ref: 123 } }).model).toEqual({ type: "ref", ref: "" });
	});

	it("thinkingLevel 合法值（minimal/max/off）→ 保留", () => {
		expect(normalizeRenameConfig({ thinkingLevel: "minimal" }).thinkingLevel).toBe("minimal");
		expect(normalizeRenameConfig({ thinkingLevel: "max" }).thinkingLevel).toBe("max");
		expect(normalizeRenameConfig({ thinkingLevel: "off" }).thinkingLevel).toBe("off");
	});

	it("thinkingLevel：非空字符串原样采信（含词表外值），非字符串/缺失 → 默认 off", () => {
		// 词表不在本层（合法性归写入侧 UI 与 pi）：显式写了未知档位不再被静默换成缺省档
		expect(normalizeRenameConfig({ thinkingLevel: "ultra" }).thinkingLevel).toBe("ultra");
		expect(normalizeRenameConfig({ thinkingLevel: "xhigh" }).thinkingLevel).toBe("xhigh");
		expect(normalizeRenameConfig({ thinkingLevel: 5 }).thinkingLevel).toBe("off");
		expect(normalizeRenameConfig({ thinkingLevel: null }).thinkingLevel).toBe("off");
		// 缺失字段 → 默认 off（旧配置文件兼容：无 thinkingLevel 字段的存量配置自动回填）
		expect(normalizeRenameConfig({ enabled: true }).thinkingLevel).toBe("off");
	});

	it("model 只支持 ref 精确指定；合法 ref 原样返回", () => {
		expect(normalizeRenameConfig({ model: { type: "ref", ref: "a/b" } }).model).toEqual({
			type: "ref",
			ref: "a/b",
		});
	});

	it("粒度容错：enabled 坏但 model/maxTitleLength 合法时各自独立处理", () => {
		const r = normalizeRenameConfig({
			enabled: "bad",
			model: { type: "ref", ref: "a/b" },
			maxTitleLength: 20,
		});
		expect(r).toEqual({
			enabled: false,
			model: { type: "ref", ref: "a/b" },
			mode: "first-stop",
			maxTitleLength: 20,
			thinkingLevel: "off",
			style: "slug",
			customInstruction: "",
		});
	});

	// ── style + customInstruction（rename-prompt-config 设计）──

	it("style 五个合法值（slug/sentence/emoji/topic/custom）→ 原样保留", () => {
		for (const style of ["slug", "sentence", "emoji", "topic", "custom"] as const) {
			expect(normalizeRenameConfig({ style }).style).toBe(style);
		}
	});

	it("style 缺失/非法 → 默认 slug（零迁移，现状行为）", () => {
		expect(normalizeRenameConfig({}).style).toBe("slug");
		expect(normalizeRenameConfig({ style: "fancy" }).style).toBe("slug");
		expect(normalizeRenameConfig({ style: 42 }).style).toBe("slug");
		expect(normalizeRenameConfig({ style: null }).style).toBe("slug");
	});

	it("customInstruction 非 string → 空串；合法值原样保留", () => {
		expect(normalizeRenameConfig({ customInstruction: 42 }).customInstruction).toBe("");
		expect(normalizeRenameConfig({ customInstruction: null }).customInstruction).toBe("");
		expect(normalizeRenameConfig({ customInstruction: "生成标题" }).customInstruction).toBe("生成标题");
	});

	it("customInstruction 超长防御截断（码点数，不劈开代理对）", () => {
		const long = "a".repeat(RENAME_INSTRUCTION_MAX_LENGTH + 10);
		expect(Array.from(normalizeRenameConfig({ customInstruction: long }).customInstruction)).toHaveLength(
			RENAME_INSTRUCTION_MAX_LENGTH,
		);
		// emoji 星面字符（占 2 UTF-16 码元）按码点截断后仍可无损重组（无未配对代理残留）
		const emojiPad = "😀".repeat(RENAME_INSTRUCTION_MAX_LENGTH + 1);
		const truncated = normalizeRenameConfig({ customInstruction: emojiPad }).customInstruction;
		expect(Array.from(truncated)).toHaveLength(RENAME_INSTRUCTION_MAX_LENGTH);
		expect(Array.from(truncated).join("")).toBe(truncated);
	});
});

// ────────────────────────────────────────────────────
// env 覆盖层删除负面（PI_RENAME_* 四键已删，预置变量不得有任何幽灵效果）
// ────────────────────────────────────────────────────

describe("env 覆盖层删除负面（PI_RENAME_* 无效果）", () => {
	let tmpAgentDir: string;
	let origEnv: string | undefined;

	beforeEach(() => {
		tmpAgentDir = fs.mkdtempSync(path.join(os.tmpdir(), "rename-envneg-"));
		origEnv = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = tmpAgentDir;
		clearConfigCache();

		// 预置全部四个已删除的 env 键（壳内残留场景）
		vi.stubEnv("PI_RENAME_ENABLED", "true");
		vi.stubEnv("PI_RENAME_MODEL", "bad/nonexistent");
		vi.stubEnv("PI_RENAME_MAX_TITLE_LENGTH", "1");
		vi.stubEnv("PI_RENAME_THINKING_LEVEL", "high");
	});

	afterEach(() => {
		if (origEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = origEnv;
		vi.unstubAllEnvs();
		clearConfigCache();
		fs.rmSync(tmpAgentDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
	});

	it("TC-D6-1: 预置 PI_RENAME_* 四键 → 行为与无该变量完全一致（返回默认，无覆盖）", () => {
		expect(loadRenameConfig()).toEqual(DEFAULT_RENAME_CONFIG);
	});

	it("TC-D6-2: 预置 PI_RENAME_ENABLED=false 不能压制 flag 文件（env 优先级层已不存在）", () => {
		fs.writeFileSync(path.join(tmpAgentDir, "auto-rename-enabled"), "");
		const cfg = loadRenameConfig();
		expect(cfg.enabled).toBe(true); // flag 存在即开，env 不再有更高优先级
		expect(cfg.model).toEqual({ type: "ref", ref: "" }); // PI_RENAME_MODEL=bad/x 未生效
		expect(cfg.maxTitleLength).toBe(50); // PI_RENAME_MAX_TITLE_LENGTH=1 未生效
		expect(cfg.thinkingLevel).toBe("off"); // PI_RENAME_THINKING_LEVEL=high 未生效
	});

	it("TC-D6-3: 预置 PI_RENAME_* 不覆盖配置文件值", () => {
		const cfgOnFile = {
			...DEFAULT_RENAME_CONFIG,
			enabled: false,
			model: { type: "ref", ref: "a/b" } as const,
		};
		saveRenameConfig(cfgOnFile);
		clearConfigCache();
		expect(loadRenameConfig()).toEqual(cfgOnFile); // 配置文件值原样读回
	});
});

// ────────────────────────────────────────────────────
// loadRenameConfig / saveRenameConfig（需 PI_CODING_AGENT_DIR 隔离到临时目录）
// ────────────────────────────────────────────────────

describe("loadRenameConfig / saveRenameConfig", () => {
	let tmpAgentDir: string;
	let origEnv: string | undefined;

	beforeEach(() => {
		tmpAgentDir = fs.mkdtempSync(path.join(os.tmpdir(), "rename-cfg-"));
		origEnv = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = tmpAgentDir;
		clearConfigCache();
	});

	afterEach(() => {
		if (origEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = origEnv;
		clearConfigCache();
		fs.rmSync(tmpAgentDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
	});

	it("配置路径 = <agentDir>/config/rename-session-ext-config.json（走 getAgentDir，实例隔离）", () => {
		expect(getConfigPath("rename-session")).toBe(
			path.join(tmpAgentDir, "config", "rename-session-ext-config.json"),
		);
	});

	it("文件不存在 → 返回默认配置（不抛错）", () => {
		expect(loadRenameConfig()).toEqual(DEFAULT_RENAME_CONFIG);
	});

	it("saveRenameConfig 后 loadRenameConfig 读回（跨缓存清空）", () => {
		const cfg = {
			enabled: true,
			model: { type: "ref", ref: "deepseek/chat" },
			mode: "first-prompt" as const,
			maxTitleLength: 30,
			thinkingLevel: "off",
			style: "custom" as const,
			customInstruction: "自定义指令文本",
		};
		const saveResult = saveRenameConfig(cfg);
		expect(saveResult.success).toBe(true);
		clearConfigCache();
		expect(loadRenameConfig()).toEqual(cfg);
	});

	it("saveRenameConfig 实际落盘到隔离目录（不写 ~/.pi/agent）", () => {
		saveRenameConfig({
			enabled: true,
			model: { type: "ref", ref: "" },
			mode: "agent-tool",
			maxTitleLength: 50,
			thinkingLevel: "off",
			style: "slug",
			customInstruction: "",
		});
		const filePath = path.join(tmpAgentDir, "config", "rename-session-ext-config.json");
		expect(fs.existsSync(filePath)).toBe(true);
		const raw = JSON.parse(fs.readFileSync(filePath, "utf-8"));
		expect(raw.enabled).toBe(true);
	});

	it("坏 JSON 文件 → 返回默认（onWarning 不阻断）", () => {
		fs.mkdirSync(path.join(tmpAgentDir, "config"), { recursive: true });
		fs.writeFileSync(path.join(tmpAgentDir, "config", "rename-session-ext-config.json"), "{ bad json");
		expect(loadRenameConfig()).toEqual(DEFAULT_RENAME_CONFIG);
	});

	it("on → off 切换 enabled 字段落盘", () => {
		saveRenameConfig({ ...DEFAULT_RENAME_CONFIG, enabled: true });
		clearConfigCache();
		expect(loadRenameConfig().enabled).toBe(true);
		saveRenameConfig({ ...DEFAULT_RENAME_CONFIG, enabled: false });
		clearConfigCache();
		expect(loadRenameConfig().enabled).toBe(false);
	});

	// ── taiji runtime 开关契约（flag live 覆盖源，见 pure.ts [COMPAT] 注释）──

	it("TC5: flag 文件存在 → enabled 强制 true（不写 config、不删 flag，live 检查）", () => {
		const flagPath = path.join(tmpAgentDir, "auto-rename-enabled");
		fs.writeFileSync(flagPath, "");

		const cfg = loadRenameConfig();

		expect(cfg.enabled).toBe(true);
		// 不做一次性迁移：不写新配置、不删 flag（旧 runtime 只认 flag，删了它 UI 就显示 OFF）
		expect(fs.existsSync(path.join(tmpAgentDir, "config", "rename-session-ext-config.json"))).toBe(false);
		expect(fs.existsSync(flagPath)).toBe(true);
	});

	it("TC6: flag 存在 + config enabled=false → flag 覆盖（runtime 开关优先于 config）", () => {
		saveRenameConfig({ ...DEFAULT_RENAME_CONFIG, enabled: false });
		fs.writeFileSync(path.join(tmpAgentDir, "auto-rename-enabled"), "");
		clearConfigCache();

		expect(loadRenameConfig().enabled).toBe(true);
	});

	it("TC6b: flag 不存在 + config enabled=true → true（pi CLI 用户 config 机制生效）", () => {
		saveRenameConfig({ ...DEFAULT_RENAME_CONFIG, enabled: true });
		clearConfigCache();

		expect(loadRenameConfig().enabled).toBe(true);
	});

	it("TC6c: flag 删除后（taiji SystemPage 关闭路径）→ 回落 config，且默认 false", () => {
		// 预置 flag（模拟 rt 默认开启）+ 无 config
		const flagPath = path.join(tmpAgentDir, "auto-rename-enabled");
		fs.writeFileSync(flagPath, "");
		expect(loadRenameConfig().enabled).toBe(true);

		// 旧 runtime toggle OFF = 删除 flag，不动 config → 扩展应读到 false
		fs.rmSync(flagPath);
		clearConfigCache();
		expect(loadRenameConfig().enabled).toBe(false);
	});

	it("TC7: 无 flag + 无 config → enabled 默认 false，不创建任何文件", () => {
		const cfg = loadRenameConfig();
		expect(cfg.enabled).toBe(false);
		expect(fs.existsSync(path.join(tmpAgentDir, "config", "rename-session-ext-config.json"))).toBe(false);
		expect(fs.existsSync(path.join(tmpAgentDir, "auto-rename-enabled"))).toBe(false);
	});

	it("setAutoRenameSwitch(true/false)：创建/删除 flag 文件（/auto-rename 命令的同步机制）", () => {
		const flagPath = path.join(tmpAgentDir, "auto-rename-enabled");
		setAutoRenameSwitch(true);
		expect(fs.existsSync(flagPath)).toBe(true);
		expect(loadRenameConfig().enabled).toBe(true);

		setAutoRenameSwitch(false);
		expect(fs.existsSync(flagPath)).toBe(false);
		clearConfigCache();
		expect(loadRenameConfig().enabled).toBe(false);

		// 幂等：对不存在的 flag 再关一次不抛错
		setAutoRenameSwitch(false);
	});
});

// ────────────────────────────────────────────────────
// 来源：commands.test.ts
// ────────────────────────────────────────────────────

/**
 * executeAutoRenameCommand 读写 `<agentDir>/config/rename-session-ext-config.json`（经 llm-shared loadConfig/saveConfig，
 * 路径走 getAgentDir）。用 PI_CODING_AGENT_DIR 隔离到临时目录，避免读写真实 ~/.pi/agent。
 * 每次写入后 clearConfigCache 确保读盘（不命中 mtime 缓存），验证真实落盘行为。
 */
describe("executeAutoRenameCommand", () => {
	let tmpAgentDir: string;
	let origEnv: string | undefined;

	beforeEach(() => {
		tmpAgentDir = fs.mkdtempSync(path.join(os.tmpdir(), "rename-cmd-"));
		origEnv = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = tmpAgentDir;
		clearConfigCache();
	});

	afterEach(() => {
		if (origEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = origEnv;
		clearConfigCache();
		fs.rmSync(tmpAgentDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
	});

	function configPath(): string {
		return path.join(tmpAgentDir, "config", "rename-session-ext-config.json");
	}

	it("无参数 → 显示当前状态（默认关闭）+ 用法", () => {
		const msg = executeAutoRenameCommand("");
		expect(msg).toContain("自动重命名会话");
		expect(msg).toContain("已关闭");
		expect(msg).toContain("用法");
	});

	it("status → 同无参数", () => {
		expect(executeAutoRenameCommand("status")).toContain("已关闭");
	});

	it("on → 创建 flag 文件（不写 config，避免残留 enabled=true）", () => {
		const msg = executeAutoRenameCommand("on");
		expect(msg).toContain("已开启");
		// 开启走 flag 契约（live 覆盖源），不落 config
		expect(fs.existsSync(path.join(tmpAgentDir, "auto-rename-enabled"))).toBe(true);
		expect(fs.existsSync(configPath())).toBe(false);
	});

	it("on 后 status 显示已开启（缓存一致，无需 clearConfigCache）", () => {
		executeAutoRenameCommand("on");
		expect(executeAutoRenameCommand("status")).toContain("已开启");
	});

	it("off → 写 config.enabled=false 落盘 + 删除 flag（双写同步）", () => {
		executeAutoRenameCommand("on");
		const msg = executeAutoRenameCommand("off");
		expect(msg).toContain("已关闭");
		clearConfigCache();
		const raw = JSON.parse(fs.readFileSync(configPath(), "utf-8"));
		expect(raw.enabled).toBe(false);
		expect(fs.existsSync(path.join(tmpAgentDir, "auto-rename-enabled"))).toBe(false);
	});

	it("enable/disable 作为 on/off 别名", () => {
		executeAutoRenameCommand("enable");
		clearConfigCache();
		expect(executeAutoRenameCommand("status")).toContain("已开启");
		executeAutoRenameCommand("disable");
		clearConfigCache();
		expect(executeAutoRenameCommand("status")).toContain("已关闭");
	});

	it("大小写不敏感（ON / Off）", () => {
		executeAutoRenameCommand("ON");
		clearConfigCache();
		expect(executeAutoRenameCommand("status")).toContain("已开启");
		executeAutoRenameCommand("Off");
		clearConfigCache();
		expect(executeAutoRenameCommand("status")).toContain("已关闭");
	});

	it("未知参数 → 提示用法", () => {
		const msg = executeAutoRenameCommand("foo");
		expect(msg).toContain("未知参数");
		expect(msg).toContain("用法");
	});

	it("on 不动 config（手写 enabled/model/maxTitleLength 均保留）", () => {
		// 预置含自定义 model + maxTitleLength 的配置
		fs.mkdirSync(path.dirname(configPath()), { recursive: true });
		fs.writeFileSync(
			configPath(),
			JSON.stringify({ enabled: false, model: { type: "ref", ref: "a/b" }, maxTitleLength: 30 }),
		);
		clearConfigCache();

		executeAutoRenameCommand("on");
		clearConfigCache();

		// on 只建 flag，config 原封不动（enabled 仍 false，但 loadRenameConfig 被 flag 覆盖为 true）
		const raw = JSON.parse(fs.readFileSync(configPath(), "utf-8"));
		expect(raw.enabled).toBe(false);
		expect(raw.model).toEqual({ type: "ref", ref: "a/b" });
		expect(raw.maxTitleLength).toBe(30);
		expect(executeAutoRenameCommand("status")).toContain("已开启");
	});
});
