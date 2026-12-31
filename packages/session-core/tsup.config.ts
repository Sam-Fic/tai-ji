import { defineConfig } from 'tsup'

// 两个 entry：根（canonical 会话模型，消费方 = session-reader / runtime 导入薄包装 /
// zcode source 包）与 `./port`（跨 harness 端口契约，W5）。零运行时依赖，不需要
// external（session-delivery 先例同款）。
export default defineConfig({
  entry: ['src/index.ts', 'src/port.ts'],
  format: ['esm'],
  dts: true,
  clean: true,
  sourcemap: false,
  external: [],
})
