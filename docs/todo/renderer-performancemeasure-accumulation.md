# renderer 多轮会话增删循环 PerformanceMeasure 无界累积

状态：已取证已处置（2026-12-14）——来源定位为 **vue-i18n dev 构建产物的性能打点（dev-only，非产品缺陷）**；同时定位了 T19 探针「首末差」判据被一次性预热支配的判据缺陷并已改造（稳态相邻差中位数判据）。prod 形态复跑与 dev 形态复跑均 LEAK_BOUNDED，T19 case 恢复可判。

## 归因结论

**PerformanceMeasure 创建者 = vue-i18n 10.0.8（@intlify/core-base 10.0.8）dev bundler build 的 performance.measure 打点**：

- 打点三类（name 边追溯 + CDP `performance.getEntriesByType('measure')` 双证）：`intlify message resolve` / `intlify message compilation` / `intlify message evaluation`，每轮翻译三连发，计数严格相等。
- 打点位置：`@intlify/core-base/dist/core-base.mjs`（dev bundler build，4 处调用）；`measure()` 在浏览器支持 4 个 Performance API 时启用（无 dev/prod 运行时开关，prod build 直接剥代码）。
- 无界机制：`measure()` 每次只 `clearMarks(startTag/endTag)` 不清 measure 条目 → Performance buffer 只进不出。
- dev 管道为何带打点：vite optimizeDeps（esbuild）解析 `@intlify/core-base` → `core-base.mjs`（`.vite/deps/vue-i18n.js` 实证含该文件与 2 处 `perf.measure`）。
- prod 为何没有：`vite build` 产物（`apps/electron/renderer/dist/assets/vendor-*.js`）grep `intlify message` / `perf.measure` / `clearMeasures` 全 0；prod 快照 PerformanceMeasure **0 实例**（同负载 dev 拍 6911→18551 持续线性）。

## 判据缺陷（探针已改造）

原「首末拍 heapUsed 差」被三类非泄漏来源支配（均一次性/非单调）：

1. **一次性预热**：V8 懒编译产物（InstructionStream/Code/FeedbackVector/TrustedByteArray，上溯 componentUpdateFn/renderFnWithContext 等 Vue 运行时函数）+ Vue reactivity Link/Dep 首渲染批量订阅（prod 未 minify 前名 `ot`/`st`/`En`/`ze`，首循环 ~30600 对，之后每循环 <150 对复用）。
2. **heap slack 锯齿**：collectGarbage 后 usedJSHeapSize 仍含未归还页 slack，实测单拍波动 4.7~14.6MiB。
3. **dev-only measure buffer**（见上）。

基线对照（53d7bed41^，两 wave 之前，同负载同探针）：循环 1 +35.5MiB / 循环 2 −17.4MiB，ot/st 增量 +30674/+30670 与本次交付（+30644/+30643）同量级同形态——**非本次重构回归**；本次改动面结构（SessionFoldState/evictedVirtualVids/KeyedShallowMap/createKeyedShallowMap/trace derivation/gantt memo/prefix-reusing flatten/DiffView WeakMap）在增长聚类中零出现。

## 探针改造（scripts/perf-probes/heap-snapshot-diff-probe.mjs）

- 判据：稳态相邻拍差**中位数** ≤ 容差（排除首个预热差；中位数拒绝 slack 单拍暴涨）。默认 `--snapshots` 3→5。容差语义不变（max(首拍×10%, 8MiB)）。
- 诊断白名单：PerformanceMeasure 聚类标注 `[dev-only: vue-i18n dev build intlify measure buffer（prod 产物零打点）]`（只标注不参与判定）。
- GUI 点击修复：完整指针序列（pointerdown→…→click）替代 `HTMLElement.click()`（应用切换门需要 pointerdown/up）；行定位改 `data-session-id` 优先（rename-session 会把 aria-label 改写为首条回复文本）；panel 校验与行当下 aria-label 动态比对。
- 新增 `--dump-dir <dir>`：原始快照落盘（snap-<n>.heapsnapshot），取证/离线归因用。

## 复跑证据（改造后探针）

- prod 形态（TAIJI_E2E=1 + electron 二进制 loadFile `apps/electron/renderer/dist`）：5 拍相邻差 18.8→2.7→0.3→1.4 MiB，稳态中位数 1.4MiB → **LEAK_BOUNDED**。
- dev 形态（vite dev）：5 拍相邻差 16.3→1.3→2.2→0.0 MiB，稳态中位数 1.3MiB → **LEAK_BOUNDED**（PerformanceMeasure 白名单标注生效）。
- 6 循环长跑（prod，改造前探针）：heapUsed 15.7→35.8→28.7→38.7→39.1→41.1→41.4，循环 3 起每循环增量 <2MiB 且递减，平台化收敛。

## 稳态残余（非缺陷，登记观测口径）

稳态段（排除预热）快照 selfSize 每循环净增 ~1.2MiB，构成 = (string)（抽样 30/30 为 WeakMap entry 描述串与快照 id 数字串——快照口径伪影为主）+ Object/Map/Array 小幅增长；基线同负载同形态，远低于 8MiB 容差。如未来需追查：稳态段 strings diff + WeakMap entry 描述串聚类为入口。

## 排障备忘（本次踩坑）

- 手动起 electron 二进制需 `env -u ELECTRON_RUN_AS_NODE`（宿主是 Electron 桌面时该变量使二进制退化为 node 模式，`--remote-debugging-port` 报 bad option）。
- `cp -R` 复制运行中实例的数据目录会带上 `electron/Singleton*`（symlink 指向活实例 PID）→ 新实例单实例锁静默退出（exit 0 无日志）；复制后必须删 `electron/Singleton*`。
- 手动实例无 `TAIJI_AGENT_PORT_OFFSET` 会共用默认 runtime 端口段，多实例并行须显式 offset；杀主进程后 tsx runtime 子进程可能残留占端口（按 runtime-instance.json 的 pid 清理）。
- runtime-failed 后 renderer 停在 connecting-screen 等 ADR-0190 手动重试，Page.reload 不触发重连——需要整个实例重启。
