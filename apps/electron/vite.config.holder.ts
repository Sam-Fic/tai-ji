import { defineConfig } from 'vite'
import { resolve } from 'node:path'
import { builtinModules } from 'node:module'

const nodeExternals = [
  'electron',
  ...builtinModules.flatMap(m => [m, `node:${m}`]),
]

export default defineConfig({
  build: {
    outDir: 'dist/pi-holder',
    emptyOutDir: true,
    lib: {
      entry: resolve(__dirname, 'main/holder/index.ts'),
      formats: ['cjs'],
      fileName: () => 'index.cjs',
    },
    rollupOptions: { external: nodeExternals },
    minify: false,
  },
})
