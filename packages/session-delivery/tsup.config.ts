import { defineConfig } from 'tsup'

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['esm'],
  dts: true,
  clean: true,
  sourcemap: false,
  // 唯一运行时依赖 = @zhushanwen/session-core（ESM-only dist）：external 留住它，
  // 由 package.json dependencies 声明（npm 消费方按依赖解析）。
  external: ['@zhushanwen/session-core'],
})
