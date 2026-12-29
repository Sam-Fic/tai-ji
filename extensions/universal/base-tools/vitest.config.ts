import path from "node:path";
import { fileURLToPath } from "node:url";

import { taijiTestConfig } from "../../../test-guard/factory.ts"

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export default taijiTestConfig({
	test: {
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
