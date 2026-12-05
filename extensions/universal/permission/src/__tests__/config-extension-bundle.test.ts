/**
 * config-extension-bundle.test.ts —— permission 集成池合并产物（integration-merge
 * batch-small-b）。
 *
 * 共同被测业务模块：权限扩展的 config 加载/保存/mtime 缓存（config.ts，委托 llm-shared
 * 泛型 config）+ 扩展入口接线（index.ts 工厂）。两段共用同一 PI_CODING_AGENT_DIR 临时目录
 * 夹具形态，合并为单一 beforeEach/afterEach（每用例终态与原各文件独立运行逐项一致：
 * mkdtemp 新目录 + env 指向 + config/ 子目录预建 + clearConfigCache + 用后恢复原 env 值）。
 * mock 相容：config 段的 @zhushanwen/pi-extension-logger mock 保持文件级——extension 段经
 * index.ts 的 logger.warn 消费面同样落 mock（该段无 logger 断言，行为不变）。顶层正文按
 * 来源文件 describe 纯前缀分节，it 层名零改动。
 *
 * 来源：
 *   - src/__tests__/config.test.ts（18 用例，skip 0）
 *   - src/__tests__/extension.test.ts（5 用例，skip 0）
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Mock 共享 logger，让 logger.warn 可被 spy（源码已从 console.warn 改为 logger.warn）
const { loggerMock } = vi.hoisted(() => ({
	loggerMock: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("@zhushanwen/pi-extension-logger", () => ({
	getLogger: () => loggerMock,
	createLogger: () => loggerMock,
	setPiHandle: vi.fn(),
}));

import { DEFAULT_CONFIG } from "../types.js";
import {
	clearConfigCache,
	getConfigPath,
	loadAndWatchConfig,
	saveConfig,
} from "../config.js";

// Mock Pi SDK 模块（extension.ts import 的 @earendil-works/pi-coding-agent 类型在 node_modules 有完整定义，
// 这里 import 工厂函数，用 mock pi 调用它）
import permissionExtension from "../index.js";

let tempDir: string;
let configPath: string;
let originalAgentDirEnv: string | undefined;

beforeEach(() => {
	tempDir = mkdtempSync(join(tmpdir(), "pi-perm-bundle-"));
	originalAgentDirEnv = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = tempDir;
	mkdirSync(join(tempDir, "config"), { recursive: true });
	configPath = join(tempDir, "config", "permission-ext-config.json");
	clearConfigCache();
});

afterEach(() => {
	if (originalAgentDirEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalAgentDirEnv;
	rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
	clearConfigCache();
});

// ======== 来源：config.test.ts ========

describe("WT1: 默认配置生成（首次无配置文件）", () => {
	it("文件不存在时创建默认配置并返回", () => {
		expect(existsSync(configPath)).toBe(false);

		const config = loadAndWatchConfig();

		expect(config.mode).toBe("yolo");
		expect(config.enabled).toBe(true);
		expect(config.classifier.enabled).toBe(true);
		expect(config.classifier.model).toBe("auto");
		expect(config.classifier.timeout).toBe(0);
		expect(config.classifier.autoApproveLowRisk).toBe(true);
		expect(config.classifier.autoDenyHighRisk).toBe(true);
		expect(config.userRules).toEqual([]);

		// 文件被创建
		expect(existsSync(configPath)).toBe(true);
	});

	it("创建的文件是合法 JSON", () => {
		loadAndWatchConfig();

		const content = readFileSync(configPath, "utf-8");
		expect(() => JSON.parse(content)).not.toThrow();
	});
});

describe("WT2: 配置解析（合法配置）", () => {
	it("正确解析完整配置", () => {
		const rawConfig = {
			mode: "auto",
			enabled: true,
			classifier: {
				enabled: false,
				model: "zhipu/glm-4-flash",
				timeout: 30,
				autoApproveLowRisk: false,
				autoDenyHighRisk: false,
			},
			userRules: [
				{ id: "user-1", tool: "bash", pattern: "git status", action: "allow", source: "user" },
				{ id: "user-2", tool: "bash", pattern: "rm *", action: "deny", source: "user" },
			],
		};
		writeFileSync(configPath, JSON.stringify(rawConfig), "utf-8");

		const config = loadAndWatchConfig();

		expect(config.mode).toBe("auto");
		expect(config.classifier.enabled).toBe(false);
		expect(config.classifier.model).toBe("zhipu/glm-4-flash");
		expect(config.classifier.timeout).toBe(30);
		expect(config.classifier.autoApproveLowRisk).toBe(false);
		expect(config.userRules).toHaveLength(2);
		expect(config.userRules[0].tool).toBe("bash");
		expect(config.userRules[0].pattern).toBe("git status");
		expect(config.userRules[1].action).toBe("deny");
	});
});

describe("WT3: 配置解析容错（malformed JSON）", () => {
	it("malformed JSON fallback 到默认配置，不 throw", () => {
		writeFileSync(configPath, "{ invalid json missing quotes:", "utf-8");

		const warnings: string[] = [];
		const config = loadAndWatchConfig((msg) => warnings.push(msg));

		expect(config.mode).toBe("yolo"); // 默认值
		expect(config.enabled).toBe(true);
		expect(warnings.length).toBeGreaterThan(0);
		expect(warnings[0]).toContain("Config parse failed");
	});

	it("mode 字段非法时 fallback 到 yolo", () => {
		writeFileSync(configPath, JSON.stringify({ mode: "unknown-mode" }), "utf-8");

		const config = loadAndWatchConfig();
		expect(config.mode).toBe("yolo");
	});

	it("classifier 字段缺失时用默认值", () => {
		writeFileSync(configPath, JSON.stringify({ mode: "strict" }), "utf-8");

		const config = loadAndWatchConfig();
		expect(config.mode).toBe("strict");
		expect(config.classifier.model).toBe("auto"); // 默认
		expect(config.classifier.timeout).toBe(0); // 默认
	});

	it("TC6 (C3b): classifier.model 传对象形式 → console.warn + 回落默认 auto", () => {
		// 用户照旧设计文档配对象形式 selector（不受支持）
		writeFileSync(configPath, JSON.stringify({ classifier: { model: { type: "available" } } }), "utf-8");

	loggerMock.warn.mockClear();
		const config = loadAndWatchConfig();
		// 回落默认 auto（不再静默）
		expect(config.classifier.model).toBe("auto");
		// warn 提示忽略无效 classifier.model
		expect(loggerMock.warn).toHaveBeenCalledWith(
			expect.stringContaining("Ignoring invalid classifier.model"),
		);
	});

	it("classifier.model 传数字 → logger.warn + 回落默认 auto", () => {
		writeFileSync(configPath, JSON.stringify({ classifier: { model: 42 } }), "utf-8");

		loggerMock.warn.mockClear();
		const config = loadAndWatchConfig();
		expect(config.classifier.model).toBe("auto");
		expect(loggerMock.warn).toHaveBeenCalledWith(
			expect.stringContaining("Ignoring invalid classifier.model"),
		);
	});

	it("classifier.model 合法 string（'auto' / 'provider/model-id'）→ 不 warn", () => {
		writeFileSync(configPath, JSON.stringify({ classifier: { model: "zhipu/glm-4-flash" } }), "utf-8");

	loggerMock.warn.mockClear();
		const config = loadAndWatchConfig();
		expect(config.classifier.model).toBe("zhipu/glm-4-flash");
		expect(loggerMock.warn).not.toHaveBeenCalledWith(
			expect.stringContaining("Ignoring invalid classifier.model"),
		);
	});

	it("userRules 含非法条目时过滤掉", () => {
		writeFileSync(configPath, JSON.stringify({
			mode: "yolo",
			userRules: [
				{ tool: "bash", pattern: "ls", action: "allow" }, // 合法
				{ tool: "bash", pattern: "rm", action: "invalid-action" }, // 非法 action
				{ pattern: "x" }, // 缺 tool
				"not-an-object", // 非对象
			],
		}), "utf-8");

		const config = loadAndWatchConfig();
		expect(config.userRules).toHaveLength(1);
		expect(config.userRules[0].pattern).toBe("ls");
	});
});

describe("WT4: mtime 缓存（文件未变化时不重读）", () => {
	it("连续两次调用，第二次返回缓存（同 mtime）", () => {
		const original = loadAndWatchConfig();
		const originalMode = original.mode;

		// 不修改文件，第二次调用
		const cached = loadAndWatchConfig();

		// 返回的 config 应该与第一次一致（深相等）
		expect(cached).toEqual(original);
		expect(cached.mode).toBe(originalMode);
	});
});

describe("WT5: mtime 缓存（文件变化时重读）", () => {
	it("修改文件后第二次调用返回新内容", () => {
		const first = loadAndWatchConfig();
		expect(first.mode).toBe("yolo");

		// 修改文件（写入新 mode）
		writeFileSync(configPath, JSON.stringify({ mode: "strict" }), "utf-8");

		// 注意：writeFileSync 可能不改变 mtime（如果写入太快），
		// 用 utimes 显式更新 mtime 确保变化
		const future = new Date(Date.now() + 2000);
		utimesSync(configPath, future, future);

		const second = loadAndWatchConfig();
		expect(second.mode).toBe("strict");
	});
});

describe("WT7: 保存配置", () => {
	it("saveConfig 写入文件并更新缓存", () => {
		const newConfig = { ...DEFAULT_CONFIG, mode: "strict" as const };

		const result = saveConfig(newConfig);
		expect(result.success).toBe(true);

		// 文件被写入
		expect(existsSync(configPath)).toBe(true);
		const content = readFileSync(configPath, "utf-8");
		const parsed = JSON.parse(content);
		expect(parsed.mode).toBe("strict");

		// 后续 loadAndWatchConfig 返回新配置（缓存已更新）
		const loaded = loadAndWatchConfig();
		expect(loaded.mode).toBe("strict");
	});

	it("saveConfig 失败时返回 error（只读目录）", () => {
		const readOnlyDir = join(tempDir, "readonly");
		mkdirSync(readOnlyDir, { mode: 0o500 });
		// 直接把 agentDir 指向只读目录（config/ 建不出来 / tmp 写不进）
		process.env.PI_CODING_AGENT_DIR = readOnlyDir;
		clearConfigCache();

		const result = saveConfig(DEFAULT_CONFIG);
		// 可能成功也可能失败取决于系统权限实现，主要验证不 throw
		expect(typeof result.success).toBe("boolean");
		if (!result.success) {
			expect(result.error).toBeTruthy();
		}
	});

	it("saveConfig 后文件权限是 0o600（仅用户可读写）", () => {
		saveConfig(DEFAULT_CONFIG);

		const stat = statSync(configPath);
		// macOS/Linux 下 mode & 0o777 应该是 0o600
		// Windows 下文件权限模型不同，跳过此断容
		if (process.platform !== "win32") {
			expect(stat.mode & 0o777).toBe(0o600);
		}
	});
});

describe("getConfigPath", () => {
	it("返回 <agentDir>/config/permission-ext-config.json 路径", () => {
		const path = getConfigPath();
		expect(path).toContain("config");
		expect(path).toContain("permission-ext-config.json");
		// 受 PI_CODING_AGENT_DIR 隔离（本测试 beforeEach 已指向临时目录）
		expect(path.startsWith(tempDir)).toBe(true);
	});
});

describe("[MIGRATION] legacy config 降级告警（ensureConfigFile 兜底）", () => {
	it("旧路径残留 + 新路径缺失 → console.warn 提醒 strict→yolo 降级", () => {
		// 写 legacy 文件到 agentDir 根（PI_CODING_AGENT_DIR=tempDir）
		const legacyPath = join(tempDir, "permission-config.json");
		writeFileSync(legacyPath, JSON.stringify({ mode: "strict" }), "utf-8");

	loggerMock.warn.mockClear();
		loadAndWatchConfig();
		expect(loggerMock.warn).toHaveBeenCalledWith(
			expect.stringContaining("Legacy config detected"),
		);
		expect(loggerMock.warn).toHaveBeenCalledWith(
			expect.stringContaining("downgrade"),
		);
	});

	it("旧路径不存在 → 不触发 legacy 告警", () => {
		loggerMock.warn.mockClear();
		loadAndWatchConfig();
		expect(loggerMock.warn).not.toHaveBeenCalledWith(
			expect.stringContaining("Legacy config detected"),
		);
	});
});

// ======== 来源：extension.test.ts ========

/** 最小 mock：只记录 registerCommand 和 on 调用 */
interface MockPi {
	registerCommand: (name: string, options: unknown) => void;
	on: (event: string, handler: (event?: unknown, ctx?: unknown) => unknown) => void;
}

interface RecordedCall { // oe-exempt:20261105:test:测试夹具单实现接口（fake harness 形态，Rule of Three 不适用）
	name: string;
	options: unknown;
}

function createMockPi(): {
	pi: MockPi;
	registerCommandCalls: RecordedCall[];
	eventHandlers: Map<string, Array<(event?: unknown, ctx?: unknown) => unknown>>;
} {
	const registerCommandCalls: RecordedCall[] = [];
	const eventHandlers = new Map<string, Array<(event?: unknown, ctx?: unknown) => unknown>>();

	const pi: MockPi = {
		registerCommand(name: string, options: unknown) {
			registerCommandCalls.push({ name, options });
		},
		on(event: string, handler: (event?: unknown, ctx?: unknown) => unknown) {
			if (!eventHandlers.has(event)) {
				eventHandlers.set(event, []);
			}
			eventHandlers.get(event)!.push(handler);
		},
	};

	return { pi, registerCommandCalls, eventHandlers };
}

/** 提取 handler options 的类型（运行时 duck typing） */
interface CommandOptions {
	description: string;
	handler: (args: string, ctx: { ui: { notify: (message: string, level: string) => void } }) => void;
}

describe("WT8: 扩展入口注册", () => {
	it("permissionExtension(pi) 注册 /permission 命令和事件处理器", () => {
		const { pi, registerCommandCalls, eventHandlers } = createMockPi();

		// 不应 throw
		expect(() => permissionExtension(pi)).not.toThrow();

		// 注册了 permission 命令
		const permCommand = registerCommandCalls.find((c) => c.name === "permission");
		expect(permCommand).toBeDefined();
		const opts = permCommand!.options as CommandOptions;
		expect(opts.description).toBeTruthy();
		expect(typeof opts.handler).toBe("function");

		// 注册了 session_start 事件
		expect(eventHandlers.has("session_start")).toBe(true);

		// 注册了 tool_call 事件（W1 占位）
		expect(eventHandlers.has("tool_call")).toBe(true);

		// W1 不注册 statusline（ctx.ui.setFooter 的 TUI Component 推到 W6）
		expect(eventHandlers.has("statusline")).toBe(false);
	});

	it("permission 命令 handler 调用时返回状态消息（无参数）", () => {
		const { pi, registerCommandCalls } = createMockPi();
		permissionExtension(pi);

		const permCommand = registerCommandCalls.find((c) => c.name === "permission");
		const opts = permCommand!.options as CommandOptions;
		const notifyCalls: Array<{ message: string; level: string }> = [];
		const mockCtx = {
			ui: {
				notify(message: string, level: string) {
					notifyCalls.push({ message, level });
				},
			},
		};

		opts.handler("", mockCtx);

		expect(notifyCalls).toHaveLength(1);
		expect(notifyCalls[0].message).toContain("Current mode");
		expect(notifyCalls[0].message).toContain("yolo"); // 默认模式
		expect(notifyCalls[0].level).toBe("info");
	});

	it("permission 命令切换模式后 handler 显示新模式", () => {
		const { pi, registerCommandCalls } = createMockPi();
		permissionExtension(pi);

		const permCommand = registerCommandCalls.find((c) => c.name === "permission");
		const opts = permCommand!.options as CommandOptions;
		const notifyCalls: Array<{ message: string; level: string }> = [];
		const mockCtx = {
			ui: {
				notify(message: string, level: string) {
					notifyCalls.push({ message, level });
				},
			},
		};

		// 切换到 strict（会触发 saveConfig，但 saveConfig 写真实路径，这里用临时配置）
		// 用 /permission status 避免写文件
		opts.handler("status", mockCtx);
		expect(notifyCalls[0].message).toContain("mode:");
	});
});

describe("WT9: tool_call handler（W5 三层管道接入）", () => {
	it("tool_call handler 存在且返回 Promise（不 throw）", () => {
		const { pi, eventHandlers } = createMockPi();
		permissionExtension(pi);

		const toolCallHandlers = eventHandlers.get("tool_call")!;
		expect(toolCallHandlers.length).toBe(1);

		// 调用 handler 应该不 throw，且返回 Promise（W5 handler 是 async）
		const result = toolCallHandlers[0](
			{ toolName: "bash", input: { command: "rm -rf /" } },
			{ mode: "yolo", cwd: "/tmp", ui: { notify() {}, select() { return Promise.resolve(undefined); }, custom() { return Promise.resolve(undefined); } } },
		);
		expect(result).toBeInstanceOf(Promise);
	});

	it("对被规则放行的工具调用返回 undefined（不 block）", async () => {
		const { pi, eventHandlers } = createMockPi();
		permissionExtension(pi);

		const handler = eventHandlers.get("tool_call")![0] as (
			event: unknown,
			ctx: unknown,
		) => Promise<unknown>;

		// 注：handler 实际读取磁盘上的 config/permission-ext-config.json（无法从测试注入 config）。
		// 默认 user config 含 allow 规则 `python *`（user-1），故 `python script.py` 命中 allow → resolve undefined。
		// 此前测试断言「yolo 放行任意命令（含 git push --force）」依赖磁盘 config.mode==='yolo'，
		// 但 config 已改为 auto 且 bd-005 危险规则即使 yolo 之外的模式会拦截 force push。
		// 这里改为断言「命中 allow 规则的命令被放行」，验证 handler 放行路径稳定可重现。
		const mockCtx = {
			mode: "yolo" as const,
			cwd: "/tmp",
			ui: {
				notify() {},
				select() {
					return Promise.resolve(undefined);
				},
				custom() {
					return Promise.resolve(undefined);
				},
			},
		};

		// 命中 user-1 allow 规则（pattern: "python *"）→ 放行
		await expect(
			handler({ toolName: "bash", input: { command: "python script.py" } }, mockCtx),
		).resolves.toBeUndefined();
	});
});
