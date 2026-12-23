import { taijiTestConfig } from "../../../test-guard/factory.ts"

export default taijiTestConfig({
  test: {
    include: ["src/__tests__/**/*.test.ts"],
    // marker 契约断言已并入 packages/extension-protocol；默认档零收集是合法终态，exit 0
    passWithNoTests: true,
  },
});
