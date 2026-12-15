/**
 * model_select 挂点行为（card-07-A1）。
 *
 * api.md 声明：主 agent 切模型时刷新 ModelConfigService 主模型缓存，供未显式传
 * model 的后续派发继承。该挂点曾随旧 workflow 域退役变成零 importer 死代码——
 * 本用例锁行为面（事件 → setCtxModel），注册面（组合根恰好注册一次）由
 * src/__tests__/reg-subagent-model-single.test.ts 锁定。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";

import { GLOBAL_SLOT_KEYS, setModelConfigService } from "@zhushanwen/subagent-core";

import { setupModelEvents } from "../model-events.ts";

type ModelSelectHandler = (event: { model: unknown }) => void;

function captureModelSelect(): { pi: ExtensionAPI; handlers: ModelSelectHandler[] } {
	const handlers: ModelSelectHandler[] = [];
	const pi = {
		on: (event: string, handler: ModelSelectHandler) => {
			if (event === "model_select") handlers.push(handler);
		},
	} as unknown as ExtensionAPI;
	return { pi, handlers };
}

afterEach(() => {
	const slot = Reflect.get(globalThis, Symbol.for(GLOBAL_SLOT_KEYS.modelService)) as { current: unknown } | undefined;
	if (slot) slot.current = null;
});

describe("model_select 挂点", () => {
	it("切模型事件刷新 ModelConfigService 主模型缓存", () => {
		const setCtxModel = vi.fn();
		setModelConfigService({ setCtxModel } as never);

		const { pi, handlers } = captureModelSelect();
		setupModelEvents(pi);
		expect(handlers).toHaveLength(1);

		const model = { provider: "p", id: "m" };
		handlers[0]({ model });
		expect(setCtxModel).toHaveBeenCalledTimes(1);
		expect(setCtxModel).toHaveBeenCalledWith(model);
	});

	it("service 未装配时降级为日志（不抛错，事件不阻断主流程）", () => {
		const { pi, handlers } = captureModelSelect();
		setupModelEvents(pi);
		expect(() => handlers[0]({ model: { provider: "p", id: "m" } })).not.toThrow();
	});
});
