# 测试耗时优化实操手册（runtime 改造提炼）

> 定位：[TEST-STRATEGY.md「测试耗时优化方法（现行）」](../TEST-STRATEGY.md) 的实操层。那节回答「用什么方法、为什么有效、哪些方向勿重开」；本文记录 `packages/runtime` 已完成改造中每项手段的**具体做法、机制落点、坑与验证口径**，供其他包复用时对照（差异见 §8）。测试质量判据（测什么、断言强度、垃圾模式）与耗时诊断方法论（耗时去向表 / 固定成本表 / 优化手段判据）见外部 test-quality skill（场景 E = `references/duration-optimization.md`）；本文只管「本仓机制怎么落地」。

## 1. 测量口径（改造前后必须同口径）

1. **性能判定 = 进程树 CPU**（`/usr/bin/time -l` 的 user+sys），负载无关——别的会话跑门禁时墙钟可膨胀数倍而 CPU 不动。墙钟唯一角色 = 挂死兜底。
2. **Vitest `Duration` 分解**（transform / setup / import / tests / environment）回答「工作量花在哪」：import 项是每文件重复支付的模块图求值成本，优化主目标。
3. **JUnit testcase 时间**回答「长尾在哪」：

```bash
grep -o '<testcase classname="[^"]*" name="[^"]*" time="[0-9.]*"' test-results/vitest-junit.xml \
  | sed -E 's/.*classname="([^"]*)" name="([^"]*)" time="([0-9.]+)".*/\3s \1 > \2/' | sort -rn | head -15
```

4. 同负载 A/B：同一机器窗口交替跑改前改后，多轮取中位数；±3s 级端到端单轮无鉴别力。慢文件先单文件复跑，区分负载型超时与真实回归。
5. 全仓入口 `scripts/run-unit-tests.mjs` 已内置 CPU 预算判定（`CPU_BUDGET_SECONDS`）；`scripts/test-growth-gate.mjs` 的 `cpuSeconds` 同口径（rusage user+sys）。

## 2. 分层收集：真测默认不跑（@real-impl 机制）

**收益锚点**：runtime 默认档从「门控全开 323 文件 / 9860+ 用例」降到 **104 文件 / 3450 用例**；全量真测保留在 `pnpm test:real`（219 文件 / 9860 passed + 3 skipped），PR CI 按 diff 选真测，main push 全量兜底。

机制链（细节 SSOT = [TEST-STRATEGY「真实现测试」节](../TEST-STRATEGY.md)）：

1. 真测文件（真 fs / 真端口 / 真子进程 / 真 watcher）首行 `/** @real-impl src/..., src/... */` 注解被测实现。
2. `node scripts/gen-real-tests-map.mjs` 生成 `docs/testing/real-tests-map.json`；`node scripts/check-real-tests-map.mjs` 六条校验——**防线设计意图是防「默认不跑」退化成「永远不跑」**：注解路径必须在 import 图内、无静态测试 import 的隔离层实现文件须反向登记白名单、含门控字符串但无注解的新真测正向发现即红、map 缺失/过期双向 fail-fast。
3. 包 vitest.config 读 map 把真测文件从默认档 exclude（runtime 见 `packages/runtime/vitest.config.ts` 的 `REAL_TEST_FILES`）。
4. 选跑 = `node scripts/select-real-tests.mjs --base main`（changed ∩ 实现 + 反向 import 闭包；ports/interfaces/vitest.config/test-guard 变更兜底全选）；CI 在 PR 上跑同款命令写 `TAIJI_REAL_TESTS_FILES`。
5. **混合文件必须拆**：默认档 mock 用例与真测同文件时拆出 `*.real.test.ts` 各自注解（先例：`session-records.real.test.ts`、`handler-settings.real.test.ts`）。

## 3. 单池共享 worker + 每文件复位（isolate:false 落地形态）

**收益锚点**：每文件装载成本 0.31–0.39 CPU 秒 → 0.02–0.05 秒；runtime 默认档 CPU 69.4 → 约 15.9 秒（−77%，runner 口径含 fs-guard/junit 开销）。

做法（`packages/runtime/vitest.config.ts` + `packages/runtime/test/setup/worker-state-reset.ts`）：

1. 默认档 project 设 `isolate:false`——模块图在同一 test worker 内只求值一次。
2. `setupFiles` 挂每文件复位切面：`afterAll` 里 `vi.useRealTimers()` / `vi.unstubAllEnvs()` / `vi.unstubAllGlobals()`，恢复 fake timers 造成的 pending timer；setup 经 `guardProjectSetup` 注入（fs-guard / env-purity 防线保持前置）。
3. **不要在 setup 模块顶层做 `vi.resetModules()`**：vitest 4.1.9 实测会让部分文件卡死；模块级单例串染靠 `afterAll` 复位兜底（[TROUBLESHOOTING #47](../TROUBLESHOOTING.md)）。
4. **已知缺口**：文件模块顶层抛错时其 `afterAll` 不执行，可能连带同 worker 后续文件——遇到成片莫名红，先定位首个红文件是否顶层抛错（排障规则见该条目）。
5. `vi.mock` 命中文件（mock 工厂依赖隔离的模块图）不适合共享执行环境；runtime 的处理是真测/mock 重文件留在隔离形态或拆分，共享面只收非 mock 文件。
6. **验证纪律**：落地后 ≥3 个 shuffle 种子与改前逐用例 parity；门控全开档全绿 + junit 用例数守恒。

**适用边界**：DOM 驻留环境（renderer/happy-dom mount 测试）不适用——失败不收敛已裁决关闭，勿重开（判据见 TEST-STRATEGY「性能优化方向判据」）。node 纯逻辑包可直接套。

## 4. 等待事件驱动化 + fake timers

**收益锚点**：47 处 / 26 文件盲等清零；事件驱动首批单用例 ~300ms → 26–48ms；control-server 样例 2.91s → 0.96s。

改造流程（清单驱动，不做无归因优化）：

1. 静态扫描圈出全部盲等形态（`setTimeout` 等待、sleep 轮询、缺 options 的 `vi.waitFor`、大 interval），逐文件登记改造清单。
2. 信号优先级：**await 产品句柄**（帧到达 / 回执 id 帧 / socket close / 子进程 exit / mock 调用 / Promise 落定）> **fake timers 推进**（debounce/定时窗口用 `vi.useFakeTimers()` + `advanceTimersByTimeAsync`，不真等）> **显式最小轮询**（确无确定性信号时 `{ interval: 1 }`）。
3. 「测试只能睡」通常是产品接口缺一个可等待的句柄——**改产品接口而不是加 sleep**，行为不变的最小 seam 先例：`syncTraceEntries` 返回链尾 `Promise<void>`、`flushOutbox` 可 await、`RuntimeServer.listeningPort`、watcher 注入 `watchOptions` / `watchImpl`。
4. 防回潮靠机器：`.githooks/check-test-blind-wait.mjs` 严格规则（runtime 测试禁 `setTimeout` 盲等、非 0 sleep、`vi.waitFor` 缺 options 或 interval > 2），豁免逐条登记在脚本 `BLIND_WAIT_EXEMPT` 表。

## 5. 减重复装配

- **spawn 族**（runtime 门控全开用例时间的 32%，其中固定 spawn 成本约 5–7s、其余是人为制造的流式等待窗口）：同文件多用例 `beforeAll` 共享一次进程（先例：equivalence 契约测试共享 faux pi）；删「spawn 了但断言不消费」的调用；tsx fork 预打包成普通 node fork；faux 限速（TPS）拖时间的窗口改成「所需 chunk 产出后释放信号」的确定性门闩。
- **fs 收口**：生产代码重复的 tmp+rename / mkdir 守卫 / JSON 损坏回退收进统一入口工具——生产实现收敛后，真 fs 测试面按模块族合并成少量 `*.real.test.ts`（写删目标必须 `mkdtempSync(join(tmpdir(), ...))` 自建自删）。
- **harness 工厂化**：同一装配逻辑只留一份（工厂 + 共享 waitUntil/事件泵），测试文件只声明差异。

## 6. 文件布局与防劣化

- 测试文件就近被测模块（`src/<module>/__tests__/`），bundle 拆并守恒纪律与机械坑清单见 [TEST-STRATEGY「测试文件组织与合并原则」](../TEST-STRATEGY.md)。
- **growth gate 硬卡点**：`node scripts/test-growth-gate.mjs --base main` 对触达包比较默认档文件数与进程树 CPU（快照 `scripts/test-growth-snapshot.json`，双向棘轮）。增长必须当场正面修复（压缩耗时 / 合并文件 / 消除装载开销）；禁调阈值、禁 accept、禁改快照——唯一可调只有用户本人发起。
- **junit 守恒**：拆并前后 `node scripts/check-test-junit-parity.mjs --baseline <改前> --current <改后> --allow-relocation --allow-describe-prefix`，用例名多重集相等 + 零失败。
- 慢用例门禁：默认组单用例 >2s 红（`scripts/check-slow-tests.mjs`，真测豁免集合与 e2e-map 门控登记对齐）。

## 7. vitest 升级与供应商补丁

- 全仓 vitest 版本统一升级（devDependencies 同步 + `pnpm-lock.yaml`）；`patches/vitest.patch` / `patches/@vitest__utils.patch` 是 vendor 补丁，**dist chunk 路径随版本漂移**——pnpm 10 对 patch 应用失败只打 `WARN` 不报错，升级后必须核实 `node_modules` 内补丁标记实际存在，再重生成 patch 的路径/行号。
- 升级检查单：两档（默认档 + 门控全开或 `test:real`）A/B 实测（文件数 / 用例数 / real / user / sys）→ 用例数守恒 → typecheck → `check-vitest-guard` → 决定保留或回退，数据落报告。


## 8. 推广到其他包的差异

1. 先做 §1 的成本实测（五项成本分布因包而异：前端包无 spawn 族、CLI 包无真测层）——量级否决优先，静态省额 <0.1s 不立项。
2. `isolate:false` 单池复位对 node 纯逻辑包直接套；DOM mount 包已被既有裁决关闭，勿重开；零特征共享池有占比门槛（~10% 占比时接线净亏，重新接线判据见 `docs/testing/zero-mock-pool.json` `_meta`）。
3. 共享面改动（vitest 版本、`test-guard/factory.ts`、runner 脚本）全仓一处生效，属独立裁决项。
4. 红线不变：不 mock 被测对象（装配代价可换内存实现，被测对象必须留真测）；禁盲等；禁压阈值换绿灯；增长门无逃生口。
