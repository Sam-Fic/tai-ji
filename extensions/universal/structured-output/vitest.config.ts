import path from "node:path";

import { taijiTestConfig } from "../../../test-guard/factory.ts"

export default taijiTestConfig({
  test: {
    // tests/** 既有契约族 + src/__tests__/**（tool-declaration-slimming U-B1：
    // cross-package-contract 落 src/__tests__/，任务书 testCommand 字面路径）
    include: ["tests/**/*.test.ts", "src/__tests__/**/*.test.ts"],
  },
  resolve: {
    alias: {
      // @earendil-works/pi-coding-agent 现从根 node_modules 解析（真实 SDK devDep），无需类型桩 alias
      // typebox 用真实包（与 subagent-workflow 一致）：契约层 assert.ts 用真实 Value 校验，
      // 若 Type 构造走丢约束的 mock（minLength/required 等），校验跑在降级 schema 上出假绿，
      // 真机才 fail-fast。alias 真包让「构造」与「校验」同源。
      "typebox/value": path.resolve(__dirname, "../../../node_modules/typebox/build/value/index.mjs"),
      "typebox": path.resolve(__dirname, "../../../node_modules/typebox/build/index.mjs"),
    },
  },
});
