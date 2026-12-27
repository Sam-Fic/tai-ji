import { defaultExclude } from "vitest/config";

import { guardProjectSetup, taijiTestConfig } from "../../../test-guard/factory.ts";

/**
 * vitest 分池维护契约（两池：unit 默认组 / integration 串行尾组），范式同
 * extensions/shared/file-lock 原配置（三池契约的完整版见 packages/runtime/vitest.config.ts 文件头）。
 *
 * 两池分工：
 * - **unit**：除登记文件外的全部测试，保持默认满并行。
 * - **integration**：真 fs / 真子进程用例（file-lock 跨进程 mkdir 锁磁盘协议本体）。
 *
 * 维护契约：
 * - 新增「真进程 / 真 IO」测试文件 → 路径加入 INTEGRATION_TESTS（该数组同时喂
 *   integration project 的 include 与 unit project 的 exclude，漏加 = 文件落回 unit 满并行组）。
 * - 登记文件内只有部分用例需门控 → 用 describe.skipIf(!INTEGRATION_TESTS_ENABLED) 包裹该用例组。
 * - 本表成员须在 docs/testing/e2e-map.json 登记 R2 规则；新增 / 删除成员须同 commit 更新
 *   e2e-map.json 与 docs/TEST-STRATEGY.md「集成测试门控约定」。
 */
const INTEGRATION_TESTS = [
	"src/file-lock/__tests__/lock-protocol-bundle.test.ts",
] as const;

export default taijiTestConfig({
	test: {
		// 全部测试面已入 fs 池门控（下）：默认档零收集是合法终态，exit 0
		passWithNoTests: true,
		projects: [
			{
				test: guardProjectSetup({
					name: "unit",
					include: ["src/**/__tests__/**/*.test.ts"],
					exclude: [...defaultExclude, ...INTEGRATION_TESTS],
				}),
			},
			{
				test: guardProjectSetup({
					name: "integration",
					include: [...INTEGRATION_TESTS],
					fileParallelism: false,
				}),
			},
		],
	},
	build: {
		target: "es2022",
	},
	esbuild: {
		target: "es2022",
	},
});
