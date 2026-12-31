// loader-env-root.test.ts —— resolveWasmPaths 的 env 资源根 override 分支
// （TAIJI_EXTENSIONS_ROOT，Pi-Bolt AOT 烘焙路径 → 运行时资源根）。
//
// 只测路径解析分支（existsSync 判定 + 临时假 wasm 文件），不装载 wasm——真装载链
// （WT1-WT27）在 analyzer.test.ts。mkdtemp 夹具 → fs 池门控文件
// （test-guard/integration-fs-pool.json）。每条用例后恢复 process.env。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { EXTENSIONS_ROOT_ENV } from "@zhushanwen/pi-ext-kit/guards";

import { resolveWasmPaths } from "../loader.js";

describe("resolveWasmPaths：env 资源根 override（TAIJI_EXTENSIONS_ROOT）", () => {
	let tmpDir: string;
	let saved: string | undefined;

	beforeEach(() => {
		saved = process.env[EXTENSIONS_ROOT_ENV];
		tmpDir = mkdtempSync(join(tmpdir(), "permission-env-root-"));
	});

	afterEach(() => {
		if (saved === undefined) delete process.env[EXTENSIONS_ROOT_ENV];
		else process.env[EXTENSIONS_ROOT_ENV] = saved;
		rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
	});

	it("env 命中 + 两 wasm 都在场 → 返回 env 包目录（优先于 bundle/require 逻辑）", () => {
		const pkgDir = join(tmpDir, "pi-permission");
		mkdirSync(pkgDir, { recursive: true });
		writeFileSync(join(pkgDir, "tree-sitter-bash.wasm"), "");
		writeFileSync(join(pkgDir, "web-tree-sitter.wasm"), "");
		process.env[EXTENSIONS_ROOT_ENV] = tmpDir;

		const paths = resolveWasmPaths();
		expect(paths.bashWasmPath).toBe(join(pkgDir, "tree-sitter-bash.wasm"));
		expect(paths.runtimeWasmDir).toBe(pkgDir);
	});

	it("env 命中但 wasm 不对称（只 bash.wasm 在）→ 回退现逻辑（不指向 env 根）", () => {
		const pkgDir = join(tmpDir, "pi-permission");
		mkdirSync(pkgDir, { recursive: true });
		writeFileSync(join(pkgDir, "tree-sitter-bash.wasm"), "");
		process.env[EXTENSIONS_ROOT_ENV] = tmpDir;

		const paths = resolveWasmPaths();
		expect(paths.bashWasmPath).not.toContain(tmpDir);
		expect(paths.runtimeWasmDir).not.toContain(tmpDir);
	});

	it("env 缺失 → 现逻辑不受影响（dev 形态经 node_modules 解析）", () => {
		delete process.env[EXTENSIONS_ROOT_ENV];
		const paths = resolveWasmPaths();
		expect(paths.bashWasmPath).toContain("tree-sitter-bash.wasm");
		expect(paths.runtimeWasmDir).toContain("web-tree-sitter");
	});
});
