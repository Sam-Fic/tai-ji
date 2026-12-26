import { taijiTestConfig } from '../../test-guard/factory.ts'
import vue from '@vitejs/plugin-vue'

export default taijiTestConfig({
  test: {
    environment: 'happy-dom',
    // fsModuleCache（vitest 4.1.12 experimental，机制/口径/失效语义见
    // docs/testing/test-duration-optimization.md §10）。为什么接：threads mw2 形态下 A/B
    // 交替实测进程树 CPU user+sys 关 44.38 s（44.16–44.95，3 轮）→ 开（热缓存）37.01 s
    // （36.69–37.33，2 轮），−16.6%，transform 段 ~4.0 s → ~0.78 s。冷缓存轮付全价：单
    // config 包编辑本文件即整体缓存失效，首轮回到 ~44 s；CI 冷缓存无收益。正确性：全
    // 7 轮 junit parity 零差异（732 用例守恒零失败）。回退 = 删下一行（缓存目录
    // node_modules/.experimental-vitest-cache 可直接删，无其他状态）。
    experimental: { fsModuleCache: true },
  },
  plugins: [vue()],
})
