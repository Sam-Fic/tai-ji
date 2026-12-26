import { taijiTestConfig } from '../../test-guard/factory.ts'
import { loadDomainExclusions } from '../../test-guard/domain-exclusions.ts'
import { configDefaults } from 'vitest/config'
import vue from '@vitejs/plugin-vue'
import { resolve } from 'path'

// coverage 运行（--coverage CLI 标记，config 主进程加载时 argv 可见）测量全量档：
// 阈值 68/66/56/60 的校准基线是全量实测（见下方 coverage 块注释），挂载重型文件若被
// 排除，测量域就与阈值基线脱钩（默认档收缩后实测跌破阈值的实例：lines 48.86% < 68%）。
// 因此 coverage 运行不套挂载排除——文件清单仍走 domain-map 单一权威源（同一份排除表
// 整体退出生效，不另抄清单）；日常档（pnpm test）与域触发档（TAIJI_TEST_DOMAIN）不受影响。
const isCoverageRun = process.argv.includes('--coverage')

export default taijiTestConfig({
  test: {
    environment: 'happy-dom',
    // vmThreads：每文件新 happy-dom Window + 新 VM 上下文 + 新模块求值，worker 线程按文件复用
    // （vitest 对 vm 池强制 isolate=false）。CPU −48%（plain 口径交错配对均值 140.4 → 73.2 s；
    // runner 口径 threads mw2 → vmThreads mw2 113 → 62 s）。代价：峰值 RSS ×6–9（6.9–10.6 GB，
    // 按文件滞留 ≈40–70 MB/文件/worker，与 worker 数无关）——worker isolate 默认堆上限 4288 MB
    // 在 ≈81 文件/worker（mw2）下 OOM，唯一杠杆是进程级 NODE_OPTIONS（package.json test 脚本前缀，
    // worker 继承；`poolOptions.vmThreads.execArgv` 被 Node 拒绝、`memoryLimit` 按 heapUsed 判定
    // 不触发回收——两者都不要写进这里）。realm 分裂（每文件新 realm）的测试写法规则见实操手册
    // docs/testing/test-duration-optimization.md「vm 池 realm 规则」。
    // coverage 运行（--coverage 标记 → isCoverageRun）回退 threads 池：覆盖插桩把每文件内存
    // 推过 worker isolate 默认 4288 MB 堆上限（--maxWorkers=3 下实测 Worker exited unexpectedly，
    // quality-gates coverage-gate 红）；coverage 是降载场景不追求极限速度，回退它是唯一不改
    // 堆上限的修法（vmThreads 内存杠杆只有进程级 NODE_OPTIONS，见上）。
    pool: isCoverageRun ? 'threads' : 'vmThreads',
    // 默认档排除挂载渲染重型测试（round6 Wave2 范围收缩）：清单来自
    // docs/testing/domain-map.json 单一权威源（本模块只派生，不持清单），
    // 域触发档（TAIJI_TEST_DOMAIN 由 scripts/run-domain-tests.mjs 设置）不排除，
    // 由 run 脚本按域传显式文件清单；coverage 运行同样不排除（测全量档，见
    // isCoverageRun 注释）。必须与 configDefaults.exclude 合并，
    // 禁止整体替换（否则放开 node_modules/dist 默认排除）。
    exclude: isCoverageRun
      ? [...configDefaults.exclude]
      : [...configDefaults.exclude, ...loadDomainExclusions(__dirname, 'packages/renderer/')],
    // 第一项 = vm 池垫片（文件头写明为什么）：happy-dom Window 的 12 个只读访问器在 VM 下不可被
    // 测试赋值覆盖（forks 下 populateGlobal 的 overrideObject 语义），自有层 + BrowserWindow.prototype
    // 层都补 setter；非 vm 池自判 no-op。必须排在其他用户 setup 之前。
    setupFiles: [
      './src/__tests__/vitest-vm-window-overrides-setup.ts',
      './src/__tests__/vitest-i18n-setup.ts',
      './src/__tests__/vitest-settings-transport-setup.ts',
    ],
    // locale 图预注入（见 vitest-locale-global-setup.ts 文件头）：每 vitest 进程
    // import 一次 zh-CN locale 并 provide，i18n setup 每 file 只付 inject 成本。
    // factory 的防线 globalSetup 排最前，本项追后在后，均在 worker 派生前执行。
    globalSetup: ['./src/__tests__/vitest-locale-global-setup.ts'],
    // 单用例超时预算 = vitest 默认 5s。历史上曾放宽到 15s 兜 mount 族重负载（3-14s 实测），
    // 2026-10 单测层整治后全包 junit 最慢单条 <1s（模块图预热共享 / mountSection 直挂），
    // 放宽随根因修复退役——新用例再触 5s 上限时按 docs/TEST-STRATEGY.md「新写测试判据」
    // 处置（确定性化或挂集成门控），不抬预算。
    // W1 i18n-frontend-p2：注入 VITE_MOCK=true，让 useSearch 等 mock-mode 分支在测试环境默认走 mock fixture。
    // （mock fixture 是 i18n-frontend-p2 U1 等用例的预期数据源；真实进程层无 seed 数据会让 recents/suggested 全空导致断言失败。）
    env: {
      VITE_MOCK: 'true',
    },
    // 依赖预打包（2026-12-03 接线，用户裁决「有利于耗时且无日常开发副作用即可」）：
    // A/B 实测（load 67-88，vitest 4.1.9）——wall 84.8s → 49-54s（-40%，两跑零失败），
    // CPU 持平（预打包消的是模块解析等待不是算力）；renderer 是全量轮关键路径
    // （186.5s 总墙钟中独占 126.5s），本项是全仓墙钟的最大单点杠杆。
    // web 形态 wall 更低但首跑出现 1 例未定性失败，故取稳定的 ssr 形态。
    // 数据与口径 = 会话实验（对照组 152 文件 3534 用例三形态全绿）。
    deps: {
      optimizer: {
        ssr: {
          enabled: true,
        },
      },
    },
    // 持久化 transform 缓存（vitest 4.1.12 experimental.fsModuleCache）：主进程 Vite transform
    // （TS/SFC 编译）结果按「源码内容 + config 文件内容 + 环境/别名/插件名」sha1 落盘
    // node_modules/.experimental-vitest-cache，跨运行复用，lockfile 变更自动清空。为什么接：
    // vmThreads 池下 A/B 交替 3+3 轮（同窗口、进程树 CPU user+sys）before 64.7 s（62.8–68.4）
    // → after 56.7 s（55.8–57.6），−12.3%，transform 段 7.0–7.9 s → 1.4–1.8 s；首轮冷缓存
    // 66.7 s（写盘，≈ 持平 before），CI 冷缓存无收益。正确性：全绿 ×4 + 文件乱序 seed 一轮 +
    // junit parity 零差异。回退 = 删这一行。口径与逐包登记见 docs/testing/test-duration-optimization.md「fsModuleCache」节。
    experimental: { fsModuleCache: true },
    // coverage gate（方法论见 docs/TEST-STRATEGY.md §7「覆盖率与 coverage gate」）。
    // 测量域 = 全量档（--coverage 运行不套挂载排除，见 isCoverageRun 注释）。
    // 2026-08-20 重校准：PR #185 大量重构扩大全量分母，旧基线（2026-06 S3-W1：Stmts72.34/Branch61.79/
    // Funcs69.15/Lines74.84 → 阈值 72/70/59/67）失效，实测跌破必红。当前工作区全量实测
    // Lines70.57/Stmts68.38/Branch58.95/Funcs63.37，按基线-2~3% 设阈留 flake 缓冲。
    // 未来收紧需补测试提升覆盖率或记录原因后再调（保持基线-2~3% 原则）。
    coverage: {
      provider: 'v8',
      thresholds: {
        lines: 68,
        statements: 66,
        branches: 56,
        functions: 60,
      },
      reporter: ['text', 'html', 'lcov'],
      include: ['src/**'],
      exclude: [
        'src/__tests__/**',
        'src/**/*.d.ts',
        'src/main.ts',
      ],
    },
  },
  plugins: [vue()],
  resolve: {
    alias: [
      // 裸 '@taiji/ui' → 瘦入口 shim（仅测试侧，先例 = 下方 reka-ui shim）：barrel ~200+ 模块
      // 闭包，60+ 文件只为个别小符号 import 裸入口——vitest 单 vite server 串行服务模块请求，
      // barrel 是全量轮墙钟最大单点请求源。符号面与维护契约见 shim 文件头；新增裸入口
      // import 而 shim 未导出时 import 期即报错（fail-fast）。子路径（'@taiji/ui/features/...'
      // 等）不走本规则，由下一条目录前缀改写承接（与原行为一致）。
      { find: /^@taiji\/ui$/, replacement: resolve(__dirname, 'src/__tests__/helpers/ui-slim.ts') },
      // exports 别名子路径（无同名文件的包导出）：前缀改写假设子路径=文件路径，会落到不存在
      // 的路径（mobile-v3 P0 枝 3 实测：diff-view 实体在 diff/view.ts）——精确别名承接，须与
      // ui package.json exports 同步维护（新增别名子路径时同步加规则）。
      { find: /^@taiji\/ui\/features\/chat\/diff-view$/, replacement: resolve(__dirname, '../ui/src/features/chat/diff/view.ts') },
      { find: '@taiji/ui', replacement: resolve(__dirname, '../ui/src') },
      { find: '@', replacement: resolve(__dirname, 'src') },
      { find: '@taiji/shared', replacement: resolve(__dirname, '../shared/src') },
      { find: '@taiji/core', replacement: resolve(__dirname, '../core/src') },
      // reka-ui 桶装载削减（仅测试侧）：'reka-ui' → 瘦入口 shim（12 个在用组件子树的
      // 逐文件 re-export，见 shim 文件头）。dist/index.js 桶每测试文件装载 ~280ms
      // （265 文件合计 ~75s CPU，装载成本第一热点，数据见 .tmp/round4-a-import-durations.md）；
      // shim 后仅装载在用子树。新增 reka-ui 组件 import 须同步补 shim（缺导出 import 期
      // 即报错，fail-fast）。生产构建（vite.config.ts）与 typecheck 不经此 alias。
      { find: 'reka-ui', replacement: resolve(__dirname, 'src/__tests__/helpers/reka-ui-slim.ts') },
    ],
  },
})
