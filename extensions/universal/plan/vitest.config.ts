import { taijiTestConfig } from "../../../test-guard/factory.ts"
import path from "node:path";
import { fileURLToPath } from "node:url";

const dir = path.dirname(fileURLToPath(import.meta.url));

export default taijiTestConfig({
  test: {
    include: ["src/__tests__/**/*.test.ts"],
  },
  resolve: {
    // 数组形态按序匹配：`typebox/value` 必须排在 `typebox` 之前，否则前缀 alias 会
    // 先把 subpath 截成错误路径（契约层 assert.ts 依赖真实 Value 做校验）。
    alias: [
      // @earendil-works/pi-coding-agent 现从根 node_modules 解析（真实 SDK devDep），无需类型桩 alias
      // typebox 用真实包（与 subagent-workflow 一致）：契约层 assert.ts 用真实 Value 校验，
      // 若 Type 构造走丢约束的 mock（minLength/required 等），校验跑在降级 schema 上出假绿，
      // 真机才 fail-fast。alias 真包让「构造」与「校验」同源。
      { find: "@earendil-works/pi-tui", replacement: path.resolve(dir, "mocks/pi-tui.ts") },
      { find: "@earendil-works/pi-ai", replacement: path.resolve(dir, "mocks/pi-ai.ts") },
      { find: "typebox/value", replacement: path.resolve(dir, "../../../node_modules/typebox/build/value/index.mjs") },
      { find: "typebox", replacement: path.resolve(dir, "../../../node_modules/typebox/build/index.mjs") },
    ],
  },
});
