// network-proxy-bundle.test.ts —— network-proxy 集成池合并产物（integration-merge batch-small-a）。
// 共同被测业务模块：src 主图（index.ts → fetch-wrapper → dispatcher → config.ts / stats.ts，
// 三源共享同一张含 undici 的模块图；index 段的 0.5s 级首载税为载体天然承担者）。
// mock 相容：node:fs 包装 mock（stats 段原样，appendFileSync 记录 + 其余透传，index/config
// 段的 mkdtemp/writeFile 走透传不受拦截）；logger mock 工厂取三源并集
// { getLogger, createLogger, setPiHandle }（原 index 段只 mock 消费面两项——并集后 createLogger
// 由 stats/config 段的模块图消费，仍无推测性导出）。顶层正文按来源文件 describe 纯前缀分节，
// it 层名零改动；三源的 env stub / fetch 换装 / 计数清零合并为单一 beforeEach（每用例终态
// 与原各文件独立运行逐项一致），helper 重命名仅 writeConfigFile → writeConfigFilePretty（config 段）。
//
// 来源：
//   - src/__tests__/index.test.ts（8 用例，skip 0）
//   - src/__tests__/stats.test.ts（7 用例，skip 0）
//   - src/__tests__/config.test.ts（18 用例，skip 0）

import * as fs from "node:fs";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clearConfigCache } from "@zhushanwen/pi-ext-kit/config";

import {
	DEFAULT_NETWORK_PROXY_CONFIG,
	loadNetworkProxyConfig,
	networkProxyFingerprint,
	normalizeNetworkProxyConfig,
	validateNetworkProxyConfig,
	type NetworkProxyConfig,
} from "../config.ts";
import {
	flushStats,
	recordDispatch,
	resetCounters,
	snapshotCounters,
	statsFilePath,
} from "../stats.ts";

const { appendCalls } = vi.hoisted(() => ({
	appendCalls: [] as Array<{ path: string; data: string }>,
}));

// node:fs 的 ESM namespace 不可配置，vi.spyOn 对具名导出失效（vitest 限制，llm-shared 同款）——
// 用 vi.mock 包装 appendFileSync（默认透传原始实现并记录调用），其余 fs 操作原样透传。
// 注意：本文件级 mock 覆盖 fs-guard 全局 mock（fs-guard 头注已登记的既有形态）——本文件
// 写入目标全部为 mkdtemp tmp，自守白名单纪律。
vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal() as typeof import("node:fs");
	return {
		...actual,
		appendFileSync: vi.fn((path: string, data: string) => {
			appendCalls.push({ path, data });
			return actual.appendFileSync(path, data);
		}),
	};
});

// mock 共享 logger（loadConfig 的 onWarning 由 config 段显式断言；fail-open/加载错误由
// index 段断言 error 留痕）。
const { loggerMock } = vi.hoisted(() => ({
	loggerMock: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("@zhushanwen/pi-ext-kit/logger", () => ({
	getLogger: () => loggerMock,
	createLogger: () => loggerMock,
	setPiHandle: vi.fn(),
}));

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

let agentDir: string;
let savedFetch: FetchLike;
let fakeFetch: FetchLike;
let fakeCalls: number;

// 三源合并后的统一前导（原各文件 beforeEach 项的并集，每用例终态逐项一致）：
// agentDir mkdtemp + PI_CODING_AGENT_DIR 注入（index/stats/config）+ fetch 换装（index）+
// error/warn 清零（index/stats）+ stats 计数清零（stats）+ config 读缓存清空（config）。
beforeEach(() => {
	agentDir = mkdtempSync(join(tmpdir(), "network-proxy-bundle-"));
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	savedFetch = globalThis.fetch;
	fakeCalls = 0;
	fakeFetch = async () => {
		fakeCalls += 1;
		return new Response("fake-original");
	};
	globalThis.fetch = fakeFetch;
	loggerMock.error.mockClear();
	loggerMock.warn.mockClear();
	resetCounters();
	appendCalls.length = 0;
	clearConfigCache();
});

afterEach(() => {
	globalThis.fetch = savedFetch;
	vi.unstubAllEnvs();
	vi.resetModules();
});

// ────────────────────────────────────────────────────
// 来源：index.test.ts（extension 入口行为，真实组件 + tmp agentDir）
// ────────────────────────────────────────────────────

/** fake pi ExtensionAPI：收集 on 注册的 handler，emit 触发。 */
function createFakePi() {
	const handlers = new Map<string, Array<() => void>>();
	const pi = {
		on: (event: string, handler: () => void) => {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		},
	} as unknown as import("@earendil-works/pi-coding-agent").ExtensionAPI;
	return {
		pi,
		emit: (event: "turn_start" | "turn_end") => {
			for (const h of handlers.get(event) ?? []) h();
		},
	};
}

const ENABLED_CONFIG = {
	enabled: true,
	proxy: { protocol: "http", host: "127.0.0.1", port: 7890, username: "", password: "" },
	noProxy: ["localhost"],
	rules: ["api.anthropic.com"],
};

function writeConfigFile(content: string): void {
	mkdirSync(join(agentDir, "config"), { recursive: true });
	writeFileSync(join(agentDir, "config", "network-proxy-ext-config.json"), content);
}

/**
 * 标准前导：写配置文件 → 加载 extension（afterEach 的 resetModules 后每次 import
 * 都是新模块图实例）→ 装配 fake pi 并执行工厂。config = 配置文件内容（默认 enabled）。
 * 工厂在 helper 内执行：非法配置用例的「不抛」契约由 await 拒绝等价保证（抛即用例红）。
 */
async function loadExtension(content = JSON.stringify(ENABLED_CONFIG)): Promise<{ emit: (event: "turn_start" | "turn_end") => void }> {
	writeConfigFile(content);
	const { default: networkProxyExtension } = await import("../index.ts");
	const { pi, emit } = createFakePi();
	networkProxyExtension(pi);
	return { emit };
}

describe("networkProxyExtension 工厂加载序列", () => {
	it("enabled 且校验过：包装 globalThis.fetch（未命中规则时委托 fake 原 fetch）", async () => {
		await loadExtension();
		expect(globalThis.fetch).not.toBe(fakeFetch);
		const response = await globalThis.fetch("https://open.bigmodel.cn/api");
		expect(await response.text()).toBe("fake-original");
		expect(fakeCalls).toBe(1);
		expect(loggerMock.error).not.toHaveBeenCalled();
	});

	it("enabled=false：不包装（globalThis.fetch 保持原实现），零 error", async () => {
		await loadExtension(JSON.stringify({ ...ENABLED_CONFIG, enabled: false }));
		expect(globalThis.fetch).toBe(fakeFetch);
		expect(loggerMock.error).not.toHaveBeenCalled();
	});

	it("非法配置（坏 JSON）：不抛、不包装（全部直连），error 含恢复动作（配置文件路径）", async () => {
		// 不抛契约由 loadExtension 的 await 保证（工厂抛错即本用例红）
		await loadExtension("{ not valid json");
		expect(globalThis.fetch).toBe(fakeFetch);
		const messages = loggerMock.error.mock.calls.map((c) => String(c[0]));
		expect(messages.some((m) => m.includes("network-proxy-ext-config.json"))).toBe(true);
	});

	it("非法字段（端口越界）：loadConfig 回落 defaults（enabled=false → 不包装）+ error 可归因", async () => {
		await loadExtension(JSON.stringify({ ...ENABLED_CONFIG, proxy: { ...ENABLED_CONFIG.proxy, port: 99999 } }));
		expect(globalThis.fetch).toBe(fakeFetch);
		expect(loggerMock.error.mock.calls.length).toBeGreaterThan(0);
	});
});

describe("turn 粒度热生效", () => {
	it("turn_start 重读配置：指纹变化换新包装，未变零动作", async () => {
		const { emit } = await loadExtension();
		const first = globalThis.fetch;

		// 未变配置：同包装函数（不重建）
		emit("turn_start");
		expect(globalThis.fetch).toBe(first);

		// 改写配置（size 变化 → mtime+size 缓存失效）：指纹变化换新包装
		writeConfigFile(JSON.stringify({ ...ENABLED_CONFIG, rules: ["api.openai.com"] }));
		emit("turn_start");
		expect(globalThis.fetch).not.toBe(first);
	});

	it("pi 重装 globalThis.fetch（configureHttpDispatcher）后 turn_start 重新包装覆盖者", async () => {
		const { emit } = await loadExtension();

		let piReinstalledCalls = 0;
		const piReinstalled: FetchLike = async () => {
			piReinstalledCalls += 1;
			return new Response("pi-native");
		};
		globalThis.fetch = piReinstalled;
		emit("turn_start");

		expect(globalThis.fetch).not.toBe(piReinstalled);
		const response = await globalThis.fetch("https://open.bigmodel.cn/api");
		expect(await response.text()).toBe("pi-native");
		expect(piReinstalledCalls).toBe(1);
	});

	it("turn_end flush 计数增量到 stats JSONL（recordDispatch → turn_end → 落盘行）", async () => {
		const { emit } = await loadExtension();
		// resetModules 后 index.ts 与此处 import 的 stats.ts 是同一模块图刷新的同一实例
		const { recordDispatch: dynamicRecordDispatch, statsFilePath: dynamicStatsFilePath } = await import("../stats.ts");

		dynamicRecordDispatch("api.anthropic.com", true);
		dynamicRecordDispatch("open.bigmodel.cn", false);
		emit("turn_end");

		const lines = readFileSync(dynamicStatsFilePath(), "utf-8").split("\n").filter((l) => l !== "");
		expect(lines).toHaveLength(2);
		const hosts = lines.map((l) => (JSON.parse(l) as { host: string }).host).sort();
		expect(hosts).toEqual(["api.anthropic.com", "open.bigmodel.cn"]);
	});

	it("enabled true→false：turn_start 后恢复原 fetch（禁用生效）", async () => {
		const { emit } = await loadExtension();
		expect(globalThis.fetch).not.toBe(fakeFetch);

		writeConfigFile(JSON.stringify({ ...ENABLED_CONFIG, enabled: false }));
		emit("turn_start");
		expect(globalThis.fetch).toBe(fakeFetch);
	});
});

// ────────────────────────────────────────────────────
// 来源：stats.test.ts（stats 增量行格式 + 单行 write 原子性）
// ────────────────────────────────────────────────────

describe("stats 增量行格式", () => {
	it("flush 后每行完整 JSON：字段 {ts, host, proxied, direct}，ts 为 flush 时刻 epoch ms（runtime 读侧 number 契约）", () => {
		const before = Date.now();
		recordDispatch("api.anthropic.com", true);
		recordDispatch("open.bigmodel.cn", false);
		flushStats();

		const lines = readFileSync(statsFilePath(), "utf-8").split("\n").filter((l) => l !== "");
		expect(lines).toHaveLength(2);
		const rows = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
		expect(rows).toContainEqual({
			ts: expect.any(Number),
			host: "api.anthropic.com",
			proxied: 1,
			direct: 0,
		});
		expect(rows).toContainEqual({
			ts: expect.any(Number),
			host: "open.bigmodel.cn",
			proxied: 0,
			direct: 1,
		});
		for (const row of rows) {
			// epoch ms 合理区间（≥ before 且 ≤ now + 1s 时钟偏移容差）——与 runtime
			// parseStatsLine typeof ts === 'number' 契约互证
			expect(row.ts as number).toBeGreaterThanOrEqual(before);
			expect(row.ts as number).toBeLessThanOrEqual(Date.now() + 1000);
		}
	});

	it("flush 清空已写增量，下次 flush 只写新增量（追加式增量行语义）", () => {
		recordDispatch("a.test", true);
		flushStats();
		expect(readFileSync(statsFilePath(), "utf-8").trim().split("\n")).toHaveLength(1);

		recordDispatch("b.test", false);
		flushStats();
		const lines = readFileSync(statsFilePath(), "utf-8").trim().split("\n");
		expect(lines).toHaveLength(2);
		expect(JSON.parse(lines[1]).host).toBe("b.test");
	});

	it("同主机名聚合：多次同向计数累加为一行", () => {
		recordDispatch("api.anthropic.com", true);
		recordDispatch("api.anthropic.com", true);
		recordDispatch("api.anthropic.com", false);
		flushStats();
		const rows = readFileSync(statsFilePath(), "utf-8")
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l));
		expect(rows).toEqual([
			{ ts: expect.any(Number), host: "api.anthropic.com", proxied: 2, direct: 1 },
		]);
	});

	it("空增量 flush 零 IO（不建目录不写文件）", () => {
		flushStats();
		expect(appendCalls).toHaveLength(0);
	});

	it("snapshotCounters / resetCounters（内存视图）", () => {
		recordDispatch("a.test", true);
		expect(snapshotCounters().get("a.test")).toEqual({ proxied: 1, direct: 0 });
		resetCounters();
		expect(snapshotCounters().size).toBe(0);
	});
});

describe("单行 write 原子性", () => {
	it("每行恰好一次 appendFileSync 调用，payload 为单行完整 JSON + \\n（禁止分片 write）", () => {
		recordDispatch("api.anthropic.com", true);
		recordDispatch("open.bigmodel.cn", false);
		flushStats();

		expect(appendCalls).toHaveLength(2);
		for (const call of appendCalls) {
			expect(call.path).toBe(statsFilePath());
			expect(call.data.endsWith("\n")).toBe(true);
			expect(call.data.split("\n")).toHaveLength(2); // 单行内容 + 尾换行
			const row = JSON.parse(call.data);
			expect(Object.keys(row).sort()).toEqual(["direct", "host", "proxied", "ts"]);
		}
	});
});

describe("写失败不阻断（log + 增量保留重试）", () => {
	it("appendFileSync 抛错 → warn 留痕 + 增量保留；恢复后重试成功且不丢行", () => {
		recordDispatch("a.test", true);
		recordDispatch("b.test", false);

		vi.mocked(fs.appendFileSync).mockImplementationOnce(() => {
			throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
		});
		expect(() => flushStats()).not.toThrow();
		expect(loggerMock.warn).toHaveBeenCalledTimes(1);
		// 失败行的增量保留在内存
		expect(snapshotCounters().size).toBe(2);

		// 恢复：重试把保留的增量完整落盘
		flushStats();
		const hosts = readFileSync(statsFilePath(), "utf-8")
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l).host);
		expect(hosts).toEqual(["a.test", "b.test"]);
		expect(snapshotCounters().size).toBe(0);
	});
});

// ────────────────────────────────────────────────────
// 来源：config.test.ts（配置校验语义镜像 + 指纹 + 热重载读取）
// ────────────────────────────────────────────────────

function writeConfigFilePretty(content: unknown): void {
	mkdirSync(join(agentDir, "config"), { recursive: true });
	writeFileSync(
		join(agentDir, "config", "network-proxy-ext-config.json"),
		JSON.stringify(content, null, 2),
		"utf-8",
	);
}

function validConfig(overrides?: Partial<NetworkProxyConfig>): NetworkProxyConfig {
	return {
		enabled: true,
		proxy: { protocol: "http", host: "127.0.0.1", port: 7890, username: "", password: "" },
		noProxy: ["localhost"],
		rules: ["api.anthropic.com"],
		ipv4Only: [],
		...overrides,
	};
}

describe("validateNetworkProxyConfig（语义镜像）", () => {
	it("合法配置 ok", () => {
		expect(validateNetworkProxyConfig(validConfig())).toEqual({ ok: true });
		expect(validateNetworkProxyConfig(DEFAULT_NETWORK_PROXY_CONFIG)).toEqual({ ok: true });
	});

	it("协议白名单：非法协议报错且文案与 shared 一致", () => {
		const result = validateNetworkProxyConfig(validConfig({
			proxy: { protocol: "socks4" as never, host: "127.0.0.1", port: 7890, username: "", password: "" },
		}));
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0]).toContain("http / https / socks5");
		}
	});

	it("端口越界（70000 / 0 / 非整数）逐项报错，不短路", () => {
		for (const port of [70000, 0, 1.5]) {
			const result = validateNetworkProxyConfig(validConfig({
				proxy: { protocol: "http", host: "127.0.0.1", port, username: "", password: "" },
			}));
			expect(result.ok).toBe(false);
			if (!result.ok) {
				expect(result.errors.some((e) => e.includes("1-65535"))).toBe(true);
			}
		}
	});

	it("凭据单边报错（成对约束）", () => {
		const onlyUser = validateNetworkProxyConfig(validConfig({
			proxy: { protocol: "http", host: "h", port: 1, username: "u", password: "" },
		}));
		const onlyPass = validateNetworkProxyConfig(validConfig({
			proxy: { protocol: "http", host: "h", port: 1, username: "", password: "p" },
		}));
		expect(onlyUser.ok).toBe(false);
		expect(onlyPass.ok).toBe(false);
		// 成对非空合法
		expect(validateNetworkProxyConfig(validConfig({
			proxy: { protocol: "http", host: "h", port: 1, username: "u", password: "p" },
		})).ok).toBe(true);
	});

	it("enabled 非布尔报错", () => {
		const result = validateNetworkProxyConfig(validConfig({ enabled: "yes" as never }));
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0]).toContain("开或关");
		}
	});

	it("noProxy/rules 条目空串与非列表报错", () => {
		const emptyEntry = validateNetworkProxyConfig(validConfig({ rules: ["  "] }));
		expect(emptyEntry.ok).toBe(false);
		const notArray = validateNetworkProxyConfig(validConfig({ noProxy: "localhost" as never }));
		expect(notArray.ok).toBe(false);
	});

	it("noProxy/rules 条目空白字符拒绝（首尾与内部同等拒绝——归一化不 trim，带空白恒不匹配故校验显式拒绝，文案与 shared 一致）", () => {
		const leading = validateNetworkProxyConfig(validConfig({ rules: [" api.anthropic.com"] }));
		expect(leading.ok).toBe(false);
		if (!leading.ok) {
			expect(leading.errors[0]).toContain("第 1 条含空白字符");
		}
		const trailingTab = validateNetworkProxyConfig(validConfig({ noProxy: ["localhost\t"] }));
		expect(trailingTab.ok).toBe(false);
		if (!trailingTab.ok) {
			expect(trailingTab.errors[0]).toContain("含空白字符，请删除空白后保存");
		}
		// 内部空白（如「api. anthropic.com」）同样拒绝：对真实主机名恒不匹配，静默不生效
		const inner = validateNetworkProxyConfig(validConfig({ rules: ["api. anthropic.com"] }));
		expect(inner.ok).toBe(false);
		if (!inner.ok) {
			expect(inner.errors[0]).toContain("含空白字符，请删除空白后保存");
		}
		// 纯空白条目仍走「为空」分支，不误报为「含空白」
		const blankOnly = validateNetworkProxyConfig(validConfig({ rules: [" "] }));
		expect(blankOnly.ok).toBe(false);
		if (!blankOnly.ok) {
			expect(blankOnly.errors[0]).toContain("第 1 条为空");
		}
	});

	it("对象性守卫：null / 数组 / 标量返回错误信封而非抛异常", () => {
		for (const bad of [null, [validConfig()], "config", 42]) {
			const result = validateNetworkProxyConfig(bad);
			expect(result.ok).toBe(false);
		}
	});
});

describe("normalizeNetworkProxyConfig（读取路径校验闸）", () => {
	it("合法 raw 原样返回", () => {
		const config = validConfig();
		expect(normalizeNetworkProxyConfig(config)).toEqual(config);
	});

	it("非法 raw throw 且消息含逐项错误（loadConfig 捕获后回落 defaults + onWarning）", () => {
		expect(() =>
			normalizeNetworkProxyConfig(validConfig({
				proxy: { protocol: "http", host: "127.0.0.1", port: 70000, username: "", password: "" },
			})),
		).toThrow(/1-65535/);
	});
});

describe("networkProxyFingerprint（指纹比对）", () => {
	it("同配置同指纹", () => {
		expect(networkProxyFingerprint(validConfig())).toBe(networkProxyFingerprint(validConfig()));
	});

	it("enabled 翻转 / proxy 变更 / noProxy 变更 / rules 变更各自产生不同指纹", () => {
		const base = networkProxyFingerprint(validConfig());
		expect(networkProxyFingerprint(validConfig({ enabled: false }))).not.toBe(base);
		expect(networkProxyFingerprint(validConfig({
			proxy: { protocol: "http", host: "10.0.0.1", port: 7890, username: "", password: "" },
		}))).not.toBe(base);
		expect(networkProxyFingerprint(validConfig({ noProxy: ["localhost", "internal.test"] }))).not.toBe(base);
		expect(networkProxyFingerprint(validConfig({ rules: ["api.openai.com"] }))).not.toBe(base);
	});

	it("重复条目不影响指纹（去重语义——匹配幂等，重建判据不受条目重复干扰）", () => {
		expect(networkProxyFingerprint(validConfig({ rules: ["a.test", "a.test"] }))).toBe(
			networkProxyFingerprint(validConfig({ rules: ["a.test"] })),
		);
	});
});

describe("loadNetworkProxyConfig（llm-shared 读时刷新热重载）", () => {
	it("文件缺失回落 defaults", () => {
		expect(loadNetworkProxyConfig()).toEqual(DEFAULT_NETWORK_PROXY_CONFIG);
	});

	it("合法文件返回配置；改文件后同进程重读即时生效（热重载）", () => {
		writeConfigFilePretty(validConfig());
		expect(loadNetworkProxyConfig()?.enabled).toBe(true);

		writeConfigFilePretty(validConfig({ enabled: false }));
		expect(loadNetworkProxyConfig()?.enabled).toBe(false);
	});

	it("非法文件（字段非法）回落 defaults 并经 onWarning 报错（验收场景 10 的读取侧形态）", () => {
		const warnings: string[] = [];
		writeConfigFilePretty(validConfig({
			proxy: { protocol: "http", host: "127.0.0.1", port: 70000, username: "", password: "" },
		}));
		const config = loadNetworkProxyConfig((msg) => warnings.push(msg));
		expect(config).toEqual(DEFAULT_NETWORK_PROXY_CONFIG);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("1-65535");
	});

	it("手编文件带空白字符条目（内部空白形态）回落 defaults 并经 onWarning 报错（不再静默不生效）", () => {
		const warnings: string[] = [];
		writeConfigFilePretty(validConfig({ noProxy: ["api. anthropic.com"] }));
		const config = loadNetworkProxyConfig((msg) => warnings.push(msg));
		expect(config).toEqual(DEFAULT_NETWORK_PROXY_CONFIG);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("含空白字符，请删除空白后保存");
	});

	it("坏 JSON 回落 defaults 并经 onWarning 报错", () => {
		const warnings: string[] = [];
		mkdirSync(join(agentDir, "config"), { recursive: true });
		writeFileSync(join(agentDir, "config", "network-proxy-ext-config.json"), "{not json", "utf-8");
		const config = loadNetworkProxyConfig((msg) => warnings.push(msg));
		expect(config).toEqual(DEFAULT_NETWORK_PROXY_CONFIG);
		expect(warnings).toHaveLength(1);
	});
});
