/**
 * W6 pi-provider 合并包工具面 / 子开关 gating 回归（case-p-provider-tool-surface-01）：
 * - 根工厂全开：{ quota_wait_arm: direct } + /quota-wait + __taiji_refresh_models__ 命令；
 *   虚拟模型注册 1 条（provider='aggregation'）；事件订阅 session_start / agent_settled /
 *   input / turn_start / turn_end / message_end
 * - routes 关 → 无虚拟模型注册、无 quota 工具/命令，live-sync / network-proxy / retry-rules 仍注册
 * - quotaWatch 关 → 路由照常（虚拟模型注册 + quota 工具/命令缺席），守望对账钩子不挂
 * - networkProxy 关 → turn 钩子不挂（fetch 分发器不装）
 * - retryRules 关 → message_end 改写不挂
 * - 旧 4 包目录不再存在（合并为单包 @zhushanwen/pi-provider）
 */
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const featureState = vi.hoisted(() => ({ routes: true, quotaWatch: true, networkProxy: true, retryRules: true }));
const routesFileState = vi.hoisted(() => ({ present: true }));

vi.mock("@zhushanwen/pi-ext-kit/config", async (importActual) => {
	const actual = await importActual<typeof import("@zhushanwen/pi-ext-kit/config")>();
	return {
		...actual,
		isFeatureEnabled: (pkg: string, id: string, defaultEnabled: boolean) => {
			if (pkg !== "@zhushanwen/pi-provider") return defaultEnabled;
			const value = (featureState as Record<string, boolean>)[id];
			return typeof value === "boolean" ? value : defaultEnabled;
		},
	};
});

vi.mock("../aggregation/config-store.ts", async (importActual) => {
	const actual = await importActual<typeof import("../aggregation/config-store.ts")>();
	const route = {
		id: "r1",
		name: "Route One",
		modelId: "r1",
		enabled: true,
		mode: "simple" as const,
		members: [{ id: "m1", providerId: "prov", modelId: "model-1", type: "none" as const }],
		specials: [],
	};
	class FakeRoutesConfigReader extends actual.RoutesConfigReader {
		override readIfChanged() {
			return routesFileState.present
				? { changed: true as const, read: { status: "ok" as const, file: { version: 1 as const, routes: [route] } } }
				: { changed: false as const, read: { status: "skipped" as const } };
		}
		override readLatest() {
			return routesFileState.present
				? { status: "ok" as const, file: { version: 1 as const, routes: [route] } }
				: { status: "absent" as const };
		}
	}
	return { ...actual, RoutesConfigReader: FakeRoutesConfigReader };
});

import piProviderExtension, { PI_PROVIDER_PACKAGE_NAME } from "../../index.ts";

interface CapturedTool {
	name: string;
	exposure?: string;
}

const PKG_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function makePi() {
	const tools = new Map<string, CapturedTool>();
	const commands = new Set<string>();
	const events = new Map<string, number>();
	const virtualModels: Array<{ provider: string; id: string }> = [];
	const providers: string[] = [];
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
		registerVirtualModel: (definition: { provider: string; id: string }) => {
			virtualModels.push({ provider: definition.provider, id: definition.id });
		},
		registerProvider: (name: string) => {
			providers.push(name);
		},
		getCommands: () => [],
		getAllTools: () => [],
		getActiveTools: () => [],
		setActiveTools: () => {},
	} as unknown as ExtensionAPI;
	return { pi, tools, commands, events, virtualModels, providers };
}

function exposureMap(tools: Map<string, CapturedTool>): Record<string, string> {
	return Object.fromEntries([...tools].map(([name, tool]) => [name, tool.exposure ?? "direct"]));
}

describe("W6 pi-provider 合并包工具面与子开关 gating", () => {
	beforeEach(() => {
		featureState.routes = true;
		featureState.quotaWatch = true;
		featureState.networkProxy = true;
		featureState.retryRules = true;
		routesFileState.present = true;
		vi.stubEnv("PI_CODING_AGENT_DIR", join(tmpdir(), "taiji-pi-provider-surface-test-agent"));
		vi.stubEnv("TAIJI_AGENT_DATA_DIR", join(tmpdir(), "taiji-pi-provider-surface-test-data"));
	});
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it("全开：quota_wait_arm direct + /quota-wait + __taiji_refresh_models__ + 虚拟模型注册", () => {
		const { pi, tools, commands, events, virtualModels } = makePi();
		piProviderExtension(pi);

		expect(PI_PROVIDER_PACKAGE_NAME).toBe("@zhushanwen/pi-provider");
		expect(exposureMap(tools)).toEqual({ quota_wait_arm: "direct" });
		expect(commands.has("quota-wait")).toBe(true);
		expect(commands.has("__taiji_refresh_models__")).toBe(true);
		expect(virtualModels).toEqual([{ provider: "aggregation", id: "r1" }]);
		for (const event of ["session_start", "agent_settled", "input", "turn_start", "turn_end", "message_end"]) {
			expect(events.get(event) ?? 0).toBeGreaterThan(0);
		}
	});

	it("routes 关：无虚拟模型 / 无 quota 工具与命令，live-sync / network-proxy / retry-rules 仍在", () => {
		featureState.routes = false;
		const { pi, tools, commands, events, virtualModels } = makePi();
		piProviderExtension(pi);

		expect(exposureMap(tools)).toEqual({});
		expect(commands.has("quota-wait")).toBe(false);
		expect(commands.has("__taiji_refresh_models__")).toBe(true);
		expect(virtualModels).toEqual([]);
		expect(events.has("session_start")).toBe(true);
		expect(events.has("turn_start")).toBe(true);
		expect(events.has("turn_end")).toBe(true);
		expect(events.has("message_end")).toBe(true);
		expect(events.has("agent_settled")).toBe(false);
		expect(events.has("input")).toBe(false);
	});

	it("quotaWatch 关：路由照常但不注册 quota 工具/命令/守望对账钩子", () => {
		featureState.quotaWatch = false;
		const { pi, tools, commands, events, virtualModels } = makePi();
		piProviderExtension(pi);

		expect(exposureMap(tools)).toEqual({});
		expect(commands.has("quota-wait")).toBe(false);
		expect(commands.has("__taiji_refresh_models__")).toBe(true);
		expect(virtualModels).toEqual([{ provider: "aggregation", id: "r1" }]);
		expect(events.has("agent_settled")).toBe(false);
		expect(events.has("input")).toBe(false);
	});

	it("networkProxy 关：turn 钩子不挂，其余子域仍在", () => {
		featureState.networkProxy = false;
		const { pi, tools, events } = makePi();
		piProviderExtension(pi);

		expect(events.has("turn_start")).toBe(false);
		expect(events.has("turn_end")).toBe(false);
		expect(events.has("message_end")).toBe(true);
		expect(exposureMap(tools)).toEqual({ quota_wait_arm: "direct" });
	});

	it("retryRules 关：message_end 改写不挂，其余子域仍在", () => {
		featureState.retryRules = false;
		const { pi, tools, events } = makePi();
		piProviderExtension(pi);

		expect(events.has("message_end")).toBe(false);
		expect(events.has("turn_start")).toBe(true);
		expect(events.has("turn_end")).toBe(true);
		expect(exposureMap(tools)).toEqual({ quota_wait_arm: "direct" });
	});

	it("旧 4 包目录不再存在", () => {
		for (const old of ["provider-aggregation", "provider-live-sync", "network-proxy", "retry-rules"]) {
			expect(existsSync(resolve(PKG_DIR, "..", old))).toBe(false);
		}
	});
});
