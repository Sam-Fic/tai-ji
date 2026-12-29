import path from "node:path";
import { fileURLToPath } from "node:url";

import { taijiTestConfig } from "../../../test-guard/factory.ts"

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export default taijiTestConfig({
	test: {
		// 单 worker 摊销模块装载 CPU：20 个测试文件共用同一份重装载图（含 typebox 真包），
		// maxWorkers=3 时每个 worker 各自重复装载使进程树 CPU 波动到 7-9s（逼近 test-growth
		// 棘轮阈值）；单 worker 实测 ~6.6s 且墙钟不变（同 apps/electron/main 范式）。
		maxWorkers: 1,
		// 两子包既有测试统一收集（enhance / structured-output 的 src/__tests__ + tests/）
		include: ["src/**/__tests__/**/*.test.ts", "tests/**/*.test.ts"],
		root: __dirname,
	},
	resolve: {
		alias: {
			// typebox 用真实包（与 subagent-workflow 一致）：契约层 assert.ts 用真实 Value 校验，
			// 若 Type 构造走丢约束的 mock（minLength/required 等），校验跑在降级 schema 上出假绿，
			// 真机才 fail-fast。alias 真包让「构造」与「校验」同源。
			"typebox/value": path.resolve(__dirname, "../../../node_modules/typebox/build/value/index.mjs"),
			"typebox": path.resolve(__dirname, "../../../node_modules/typebox/build/index.mjs"),
		},
	},
});
