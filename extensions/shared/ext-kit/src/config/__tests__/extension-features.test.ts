// trellis-case:case-b-extension-features-reader-01（W0 扩展侧读取 helper）
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	return { ...actual, readFileSync: vi.fn() };
});

import * as fs from "node:fs";

import {
	ExtensionFeaturesFileError,
	_resetExtensionFeaturesCacheForTest,
	isFeatureEnabled,
	readExtensionFeatures,
} from "../extension-features.ts";

const readFileSyncMock = vi.mocked(fs.readFileSync);

beforeEach(() => {
	_resetExtensionFeaturesCacheForTest();
	readFileSyncMock.mockReset();
});

afterEach(() => {
	vi.unstubAllEnvs();
	_resetExtensionFeaturesCacheForTest();
});

describe("readExtensionFeatures / isFeatureEnabled（extension-features.json 读侧）", () => {
	it("TAIJI_AGENT_DATA_DIR 缺失（独立 pi）→ null，子开关按 default", () => {
		vi.stubEnv("TAIJI_AGENT_DATA_DIR", "");
		expect(readExtensionFeatures()).toBeNull();
		expect(isFeatureEnabled("@zhushanwen/pi-goal", "plan", true)).toBe(true);
		expect(isFeatureEnabled("@zhushanwen/pi-goal", "plan", false)).toBe(false);
		expect(readFileSyncMock).not.toHaveBeenCalled();
	});

	it("文件缺失（ENOENT）→ null，子开关按 default", () => {
		vi.stubEnv("TAIJI_AGENT_DATA_DIR", "/fake/data");
		const err = Object.assign(new Error("no such file"), { code: "ENOENT" });
		readFileSyncMock.mockImplementation(() => {
			throw err;
		});
		expect(readExtensionFeatures()).toBeNull();
		expect(isFeatureEnabled("@zhushanwen/pi-goal", "plan", true)).toBe(true);
	});

	it("合法快照：包/feature 命中取快照值，缺键回退 default", () => {
		vi.stubEnv("TAIJI_AGENT_DATA_DIR", "/fake/data");
		readFileSyncMock.mockReturnValue(
			JSON.stringify({ "@zhushanwen/pi-goal": { plan: false, todo: true } }),
		);
		expect(readExtensionFeatures()).toEqual({ "@zhushanwen/pi-goal": { plan: false, todo: true } });
		expect(isFeatureEnabled("@zhushanwen/pi-goal", "plan", true)).toBe(false);
		expect(isFeatureEnabled("@zhushanwen/pi-goal", "todo", false)).toBe(true);
		expect(isFeatureEnabled("@zhushanwen/pi-goal", "scheduler", true)).toBe(true);
		expect(isFeatureEnabled("@zhushanwen/pi-other", "plan", true)).toBe(true);
		const path = readFileSyncMock.mock.calls[0]?.[0];
		expect(String(path)).toBe("/fake/data/extension-features.json");
	});

	it("进程级缓存：多次调用只读一次盘", () => {
		vi.stubEnv("TAIJI_AGENT_DATA_DIR", "/fake/data");
		readFileSyncMock.mockReturnValue(JSON.stringify({ pkg: { f: false } }));
		readExtensionFeatures();
		readExtensionFeatures();
		isFeatureEnabled("pkg", "f", true);
		expect(readFileSyncMock).toHaveBeenCalledTimes(1);
	});

	it("JSON 非法 → 抛 ExtensionFeaturesFileError（fail-visible）", () => {
		vi.stubEnv("TAIJI_AGENT_DATA_DIR", "/fake/data");
		readFileSyncMock.mockReturnValue("{ not json");
		expect(() => readExtensionFeatures()).toThrow(ExtensionFeaturesFileError);
	});

	it("形状不符（非布尔值 / 顶层非对象）→ 抛 ExtensionFeaturesFileError", () => {
		vi.stubEnv("TAIJI_AGENT_DATA_DIR", "/fake/data");
		readFileSyncMock.mockReturnValue(JSON.stringify({ pkg: { f: "yes" } }));
		expect(() => readExtensionFeatures()).toThrow(ExtensionFeaturesFileError);
		_resetExtensionFeaturesCacheForTest();
		readFileSyncMock.mockReturnValue(JSON.stringify([]));
		expect(() => readExtensionFeatures()).toThrow(ExtensionFeaturesFileError);
	});

	it("非 ENOENT 读盘错误 → 抛 ExtensionFeaturesFileError", () => {
		vi.stubEnv("TAIJI_AGENT_DATA_DIR", "/fake/data");
		const err = Object.assign(new Error("permission denied"), { code: "EACCES" });
		readFileSyncMock.mockImplementation(() => {
			throw err;
		});
		expect(() => readExtensionFeatures()).toThrow(ExtensionFeaturesFileError);
	});
});
