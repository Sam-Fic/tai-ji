// src/__tests__/extensions-root.test.ts
//
// EXTENSIONS_ROOT_ENV / getExtensionsRootEnv / extensionPackageDirFromEnv 单测：
// env 缺失 / 空白 / 命中 / 包目录缺失四态 + trim 语义 + 根值不做存在性检查的分工。
// 纯逻辑 + existsSync 只读既有目录（锚 = 本包 src/guards/__tests__，恒存在），零 mkdtemp
// ——mock 型用例，默认单测层收集。每条用例后恢复 process.env（beforeEach 存、
// afterEach 还原，含 delete 分支）。

import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, afterEach, describe, expect, it } from "vitest";

import {
	EXTENSIONS_ROOT_ENV,
	extensionPackageDirFromEnv,
	getExtensionsRootEnv,
} from "../index.ts";

/** 本测试文件目录（src/guards/__tests__，恒存在）与 guards 目录（存在性锚点）。 */
const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const SRC_DIR = dirname(THIS_DIR);

describe("extensions root env（TAIJI_EXTENSIONS_ROOT）", () => {
	let saved: string | undefined;

	beforeEach(() => {
		saved = process.env[EXTENSIONS_ROOT_ENV];
	});

	afterEach(() => {
		if (saved === undefined) delete process.env[EXTENSIONS_ROOT_ENV];
		else process.env[EXTENSIONS_ROOT_ENV] = saved;
	});

	it("env 常量字面量钉值（消费方按名字面注入，改名即断链）", () => {
		expect(EXTENSIONS_ROOT_ENV).toBe("TAIJI_EXTENSIONS_ROOT");
	});

	it("env 缺失 → getExtensionsRootEnv / extensionPackageDirFromEnv 均 undefined", () => {
		delete process.env[EXTENSIONS_ROOT_ENV];
		expect(getExtensionsRootEnv()).toBeUndefined();
		expect(extensionPackageDirFromEnv("pi-permission")).toBeUndefined();
	});

	it("env 空串 / 纯空白 → trim 后视为缺失（undefined）", () => {
		for (const value of ["", "   ", "\t \n"]) {
			process.env[EXTENSIONS_ROOT_ENV] = value;
			expect(getExtensionsRootEnv()).toBeUndefined();
			expect(extensionPackageDirFromEnv("pi-plan")).toBeUndefined();
		}
	});

	it("env 命中 → 返回 trim 后根值；包目录存在 → join(root, packageName)", () => {
		// 存在性锚 = 同包真实目录（src/guards/__tests__），不建临时目录
		process.env[EXTENSIONS_ROOT_ENV] = `  ${SRC_DIR}  `;
		expect(getExtensionsRootEnv()).toBe(SRC_DIR);
		expect(extensionPackageDirFromEnv("__tests__")).toBe(join(SRC_DIR, "__tests__"));
	});

	it("根值不做存在性检查（getExtensionsRootEnv 只读值），包目录不存在 → extensionPackageDirFromEnv undefined", () => {
		const missingRoot = join(tmpdir(), "ext-guards-no-such-root");
		process.env[EXTENSIONS_ROOT_ENV] = missingRoot;
		expect(getExtensionsRootEnv()).toBe(missingRoot);
		expect(extensionPackageDirFromEnv("pi-plan")).toBeUndefined();
	});
});
