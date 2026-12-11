import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { resolve } from 'path'

// mobile-renderer 独立构建入口（W1 scaffolding）。桌面 renderer 的构建
// 编排（NEW_ARCH flag / E2E define / electron outDir）不适用——移动壳独立
// dev/build，产物出本包 dist/。
import { readFileSync } from 'node:fs'

// 应用版本构建期注入（spec §9.4.1-4 关于段来源；与桌面 renderer 同款——单一版本源 =
// apps/electron/package.json，版本与 Electron 发布线一致）
const appVersion = JSON.parse(readFileSync(new URL('../../apps/electron/package.json', import.meta.url), 'utf8')).version

export default defineConfig({
  define: {
    __APP_VERSION__: JSON.stringify(appVersion),
  },
  base: './',
  plugins: [vue()],
  server: {
    // 与桌面 renderer 的 1420 错开：两台壳无共享 dev server，且 multi-worktree
    // 同时 dev 时 strictPort 冲突会静默失败（AGENTS.md 已知坑）。
    port: 1421,
    strictPort: true,
  },
  build: {
    target: 'esnext',
    outDir: resolve(__dirname, 'dist'),
    emptyOutDir: true,
  },
})
