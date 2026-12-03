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
    // 先把 subpath 截成 mock 路径（契约层 assert.ts 依赖真实 Value 做校验）。
    alias: [
      // @earendil-works/pi-coding-agent 现从根 node_modules 解析（真实 SDK devDep），无需类型桩 alias
      // 测试环境用本地 mock，真实类型由 Pi 运行时提供（与 pending-notifications 等包约定一致）
      { find: "@earendil-works/pi-tui", replacement: path.resolve(dir, "mocks/pi-tui.ts") },
      { find: "@earendil-works/pi-ai", replacement: path.resolve(dir, "mocks/pi-ai.ts") },
      { find: "typebox/value", replacement: path.resolve(dir, "../../../node_modules/typebox/build/value/index.mjs") },
      { find: "typebox", replacement: path.resolve(dir, "mocks/typebox.ts") },
    ],
  },
});
