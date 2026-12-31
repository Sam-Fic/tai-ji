import path from "node:path";
import { fileURLToPath } from "node:url";

import { taijiTestConfig } from "../../../test-guard/factory.ts";

const dir = path.dirname(fileURLToPath(import.meta.url));

export default taijiTestConfig({
	test: {
		include: ["src/**/*.test.ts"],
		root: dir,
	},
	resolve: {
		// 数组形态按序匹配：`typebox/value` 必须排在 `typebox` 之前，否则前缀 alias 会
		// 先把 subpath 截成错误路径（契约层 assert.ts 依赖真实 Value 做校验）。
		alias: [
			{ find: "typebox/value", replacement: path.resolve(dir, "../../../node_modules/typebox/build/value/index.mjs") },
			{ find: "typebox", replacement: path.resolve(dir, "../../../node_modules/typebox/build/index.mjs") },
		],
	},
});
