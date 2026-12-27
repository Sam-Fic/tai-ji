# 测试耗时优化实操手册（runtime 改造提炼）

> 定位：[TEST-STRATEGY.md「测试耗时优化方法（现行）」](../TEST-STRATEGY.md) 的实操层。那节回答「用什么方法、为什么有效、哪些方向勿重开」；本文记录 `packages/runtime` 改造与 `packages/renderer` 池切换中每项手段的**具体做法、机制落点、坑与验证口径**，供其他包复用时对照（差异见 §8，选池决策表见 §9）。测试质量判据（测什么、断言强度、垃圾模式）与耗时诊断方法论（耗时去向表 / 固定成本表 / 优化手段判据）见外部 test-quality skill（场景 E = `references/duration-optimization.md`）；本文只管「本仓机制怎么落地」。

## 1. 测量口径（改造前后必须同口径）

1. **性能判定 = 进程树 CPU**（`/usr/bin/time -l` 的 user+sys），负载无关——别的会话跑门禁时墙钟可膨胀数倍而 CPU 不动。墙钟唯一角色 = 挂死兜底。
2. **Vitest `Duration` 分解**（transform / setup / import / tests / environment）回答「工作量花在哪」：import 项是每文件重复支付的模块图求值成本，优化主目标。
3. **JUnit testcase 时间**回答「长尾在哪」：

```bash
grep -o '<testcase classname="[^"]*" name="[^"]*" time="[0-9.]*"' test-results/vitest-junit.xml \
  | sed -E 's/.*classname="([^"]*)" name="([^"]*)" time="([0-9.]+)".*/\3s \1 > \2/' | sort -rn | head -15
```

4. A/B 用交替配对设计（E0/E1/E0/E1 交错），多对取配对差均值；CPU 口径负载一阶无关，**不等待负载/静默窗**，每轮只记录起始 load1 作备注（漂移负载成为配对因子）。±3s 级端到端单轮无鉴别力。慢文件先单文件复跑，区分负载型超时与真实回归。
5. 全仓入口 `scripts/run-unit-tests.mjs` 已内置 CPU 预算判定（`CPU_BUDGET_SECONDS`）；`scripts/test-growth-gate.mjs` 的 `cpuSeconds` 同口径（rusage user+sys）。

## 2. 分层收集：真测默认不跑（@real-impl 机制）

**收益锚点**：runtime 默认档从「门控全开 323 文件 / 9860+ 用例」降到 **104 文件 / 3450 用例**；全量真测保留在 `pnpm test:real`（219 文件 / 9860 passed + 3 skipped），PR CI 按 diff 选真测，main push 全量兜底。

机制链（细节 SSOT = [TEST-STRATEGY「真实现测试」节](../TEST-STRATEGY.md)）：

1. 真测文件（真 fs / 真端口 / 真子进程 / 真 watcher）首行 `/** @real-impl src/..., src/... */` 注解被测实现。
2. `node scripts/gen-real-tests-map.mjs` 生成 `docs/testing/real-tests-map.json`；`node scripts/check-real-tests-map.mjs` 六条校验——**防线设计意图是防「默认不跑」退化成「永远不跑」**：注解路径必须在 import 图内、无静态测试 import 的隔离层实现文件须反向登记白名单、正向发现漏注解即红（剥注释代码含门控字符串 / 在 fs-pool 列表内 / 命中静态真实 IO 信号——fs 写系 API、child_process spawn/execFile、net/http listen；vi.mock 形态与只读导入除外；报错附「import 闭包 ∩ 隔离层实现」候选 impl 可直接粘成注解，误报走 `STATIC_IO_WHITELIST` 逐条豁免）、map 缺失/过期双向 fail-fast。
3. 包 vitest.config 读 map 把真测文件从默认档 exclude（runtime 见 `packages/runtime/vitest.config.ts` 的 `REAL_TEST_FILES`）。
4. 选跑 = `node scripts/select-real-tests.mjs --base main`（changed ∩ 实现 + 反向 import 闭包；ports/interfaces/vitest.config/test-guard 变更兜底全选）；CI 在 PR 上跑同款命令写 `TAIJI_REAL_TESTS_FILES`。
5. **混合文件必须拆**：默认档 mock 用例与真测同文件时拆出 `*.real.test.ts` 各自注解（先例：`session-records.real.test.ts`、`handler-settings.real.test.ts`）。
6. **新测试自动入轨（提交时拦截）**：已接线五包的零特征新文件漏登记由 `check-zero-mock-pool` G7 红拦截（提示 `--update` + 两轮全量动态验证契约）；runtime 新真测漏注解由上面的静态真实 IO 信号正向发现拦截；CI invariants 全量兜底（merge / cherry-pick / 文件搬迁等无 staged 触发面的形态）。

## 3. 单池共享 worker + 每文件复位（isolate:false 落地形态）

**收益锚点**：每文件装载成本 0.31–0.39 CPU 秒 → 0.02–0.05 秒；runtime 默认档 CPU 69.4 → 约 15.9 秒（−77%，runner 口径含 fs-guard/junit 开销）。

做法（`packages/runtime/vitest.config.ts` + `packages/runtime/test/setup/worker-state-reset.ts`）：

1. 默认档 project 设 `isolate:false`——模块图在同一 test worker 内只求值一次。
2. `setupFiles` 挂每文件复位切面：`afterAll` 里 `vi.useRealTimers()` / `vi.unstubAllEnvs()` / `vi.unstubAllGlobals()`，恢复 fake timers 造成的 pending timer；setup 经 `guardProjectSetup` 注入（fs-guard / env-purity 防线保持前置）。
3. **不要在 setup 模块顶层做 `vi.resetModules()`**：vitest 4.1.9 实测会让部分文件卡死；模块级单例串染靠 `afterAll` 复位兜底（[TROUBLESHOOTING #47](../TROUBLESHOOTING.md)）。
4. **已知缺口**：文件模块顶层抛错时其 `afterAll` 不执行，可能连带同 worker 后续文件——遇到成片莫名红，先定位首个红文件是否顶层抛错（排障规则见该条目）。
5. `vi.mock` 命中文件（mock 工厂依赖隔离的模块图）不适合共享执行环境；runtime 的处理是真测/mock 重文件留在隔离形态或拆分，共享面只收非 mock 文件。
6. **验证纪律**：落地后 ≥3 个 shuffle 种子与改前逐用例 parity；门控全开档全绿 + junit 用例数守恒。

**适用边界**：本形态只适用 node 纯逻辑包的零特征文件（§9 决策表）。裸 `isolate:false` 在 DOM 驻留包（happy-dom mount）已证伪——外置包原生 ESM 缓存跨文件存活，每轮 1–21 文件非确定红、与文件顺序相关，修不完；DOM 包的复用形态 = vmThreads（§9）。判据见 TEST-STRATEGY「性能优化方向判据」，勿重开。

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
2. 按包类型选池（决策表见 §9）：node 纯逻辑包选零特征共享池（`isolate:false`，有占比门槛：~10% 占比时接线净亏，重新接线判据见 `docs/testing/zero-mock-pool.json` `_meta`）；DOM mount 包选 vmThreads（裸 `isolate:false` 已证伪，勿重开）。
3. 共享面改动（vitest 版本、`test-guard/factory.ts`、runner 脚本）全仓一处生效，属独立裁决项。
4. 红线不变：不 mock 被测对象（装配代价可换内存实现，被测对象必须留真测）；禁盲等；禁压阈值换绿灯；增长门无逃生口。

## 9. vm 池（vmThreads）与 realm 规则

**收益锚点**（`packages/renderer` 默认档，162 文件 / 3934 用例，交错配对均值）：CPU 140.4 → 73.2 s（−47.9%）；runner 口径（threads mw2 → vmThreads mw2）113 → 62 s（−45%）。来源分段：env 段 −91%、setup 段 −45%、import 段 −40%、transform 段不变。接线 = `packages/renderer/vitest.config.ts`（`pool: 'vmThreads'` + setupFiles 首项垫片）+ `packages/renderer/package.json` test 脚本的 `NODE_OPTIONS=--max-old-space-size=6144` 前缀。

**语义**：每个测试文件得到全新 happy-dom `Window`（直接作全局对象，不是 forks / threads 池的 `GlobalWindow + populateGlobal`）+ 全新 VM 上下文（内建类 `Object` / `Array` / `ArrayBuffer` 等按文件各有一份）+ 全新模块求值；worker 线程按文件复用（vitest 对 vm 池强制 `isolate=false`，`canReuse()` 恒真，runner 跨环境复用）。**唯一跨文件存活的东西 = `process.env`**（vitest 把宿主 `process` 原样挂进上下文，`context.process = process`）。

**内存画像**（vm 池的属性，与 DOM 库轻重无关）：峰值 RSS 6.9–10.6 GB（forks 1.1–1.3 GB），滞留 ≈40–70 MB/文件/worker、按处理过的文件数累积、与 worker 数无关。三条事实决定解法形态：① `poolOptions.vmThreads.memoryLimit` **不是护栏**——按 `heapUsed` 判定，RSS 10 GB 时仍 <1 GB，从不触发回收；② `poolOptions.vmThreads.execArgv: ['--max-old-space-size=…']` 被 Node 拒绝（`ERR_WORKER_INVALID_EXEC_ARGV`，vitest 静默剥除）；③ 唯一杠杆 = 进程级 `NODE_OPTIONS=--max-old-space-size≥6000`（worker 继承）。worker isolate 默认上限 4288 MB 在 ≈81 文件/worker（mw2）下 OOM；压到 3072 MB 能跑完但 CPU 收益缩成 −24%（频繁 GC 吃掉一半）。两个无效项都不要写进 config。

**realm 三规则**（每文件一个新 realm，宿主侧产物落宿主 realm；试点红集 3 文件 / 15 用例全部出自这三条，修后 162 / 3934 全绿；机器防线 = `.githooks/check-realm-type-checks.mjs`，pre-commit 扫 renderer / ui 两包源码与测试）：

1. **跨 realm 敏感判型禁 `instanceof`**。敏感类型 = 操作数常由宿主侧构造的类型族：`ArrayBuffer` / `SharedArrayBuffer` / `DataView` / TypedArray 族 / `File` / `Blob` / `FormData` / `ImageData` / `MessagePort` / `ReadableStream` 等。例：happy-dom `FileReader` 在宿主 realm 构造 `ArrayBuffer`，VM 内 `buf instanceof ArrayBuffer` 恒 false（先例 = `packages/renderer/src/composables/panel/useImageAttachment.ts` 的 `isArrayBuffer()`）。改法：`Object.prototype.toString.call(x) === '[object ArrayBuffer]'`（toStringTag 不依赖构造所属 realm）。
2. **happy-dom `Window` 的 12 个只读访问器**（`top` / `history` / `navigator` / `screen` / `sessionStorage` / `localStorage` / `opener` / `scrollX` / `pageXOffset` / `scrollY` / `pageYOffset` / `CSS`）**在 vm 下不可直接赋值覆盖**（只有 getter；forks 下 `populateGlobal` 装的 setter 让 `globalThis.CSS = {...}` 生效，vm 下静默失效）。垫片 `packages/renderer/src/__tests__/vitest-vm-window-overrides-setup.ts` 统一补了自有层与 `BrowserWindow.prototype` 层的 setter，让存量测试的直接赋值继续生效。新测试的全局覆写一律 `vi.stubGlobal('CSS', …)` + `afterEach` `vi.unstubAllGlobals()`，不靠直接赋值（它的生效依赖垫片存在），更不得用 `Object.defineProperty` / 改原型访问器绕过垫片。
3. **`structuredClone` 载荷必须 realm-plain**。vitest 给 VM 注入的 `structuredClone` 是宿主函数，产物落宿主 realm（`v8.deserialize` 同样，JSON 往返才落 VM realm）；Vue 3.5 的数组插装把宿主 realm 数组的方法当作「用户覆写」走 `toReactive(result)` 回退，`rows.value.map(...)` 产物变 reactive Proxy，再被 `structuredClone` 即抛 `DataCloneError`。跨 realm 传参用 `Array.from(x)` / 展开物化（`x.map(t => ({ ...t }))`），不要对 reactive 载荷克隆（先 `toRaw` 也行）。

**按包类型选池**：

| 包形态 | 选池 | 理由 |
|--------|------|------|
| DOM 驻留（happy-dom mount，renderer / ui） | vmThreads + 垫片 setupFile + `NODE_OPTIONS` 堆上限 | 每文件新 Window 隔离语义成立；forks 每文件付整份 env / setup / import |
| node 纯逻辑（core / shared / subagent-core / zcode-subagent-cli / subagent-engine-sdk） | 零特征共享池（`isolate:false`，登记表 `docs/testing/zero-mock-pool.json`） | 单 realm、无 DOM，模块图复用无 realm 代价；占比门槛与准入见 §3 / §8 |
| 真进程 spawn（runtime 真 pi / 真 bash） | 门控档（`@real-impl` / 集成门控），默认档零 spawn | spawn 成本与等待窗口不是装载成本，池选择无关 |

**已知边界**：

- fs-guard 的 `TAIJI_AGENT_DATA_DIR` 固定槽挂 `globalThis`，vm 下每文件全新 → 漂移检测永不命中；`process.env` 却跨文件共享（isolate:false 的同类泄漏在 vm 下防御失效）。默认档 0 个测试文件触碰该 env，属潜在而非现行；判定方式与测试方法见 [TROUBLESHOOTING #48](../TROUBLESHOOTING.md)。`env-purity` setup 每文件在新上下文重跑，仍生效。
- `packages/core/src/testing/settings-transport-stub.ts` 默认桩仍 `structuredClone(tiers)`（Proxy 载荷路径在默认档未命中，未改）；新写跨 realm 测试若把 reactive 载荷喂给该桩，先按规则 3 物化。
- realm 扫描根限定 renderer/ui 两包 src（`check-realm-type-checks.mjs`）：`packages/core`/`packages/shared` 在 renderer 测试中是 externalized 依赖，跑在宿主 realm（realm 一致，`instanceof` 可靠）；危险类只存在于被 alias 内联进 VM 上下文求值的源码。若未来把 core/shared 源码改为 vitest 内联求值（alias 指向源码或非 externalized），须同批把扫描根扩到对应包并对 `packages/core/src/transport/ws-client.ts` 的 `data instanceof ArrayBuffer` 做同款修。
- 垫片只补访问器 setter，不改 happy-dom 内部读路径（`this.navigator` 等原值不变）；非 vm 池自判 no-op（`process.env.VITEST_VM_POOL`），换回 forks / threads 不需要动它。

**验证纪律**：切换池或改垫片后 ≥3 个 `--sequence.shuffle.files` 种子与改前逐用例 parity（`scripts/check-test-junit-parity.mjs --allow-relocation`）；红集逐字稳定且单文件复跑同红 = realm 语义问题，红集随顺序漂移 = 跨文件泄漏（vm 下不应出现，出现先查 `process.env`）。

**回退**：删 `pool: 'vmThreads'` 与 test 脚本的 `NODE_OPTIONS` 前缀，垫片 setupFile 保留无害。

## 10. fsModuleCache

**是什么**：`test.experimental.fsModuleCache: true`（vitest 4.1.12 实验项）把 transform 产物按源文件 hash 落盘到 `node_modules/.experimental-vitest-cache`（gitignored），下一轮跳过 transform。首跑付全价并写缓存；源文件改动按 hash 失效。

**采纳口径**（2026-12-25 用户裁决）：**逐包 A/B，CPU 收益 ≥5% 才接**。测量规则：

1. 在该包现行池形态下测（renderer = vmThreads；isolate:true 口径的数据不外推——池与缓存可能交互）。
2. 交替配对（关 / 开 / 关 / 开），CPU 口径（§1.4），热缓存轮 = 预跑一轮后的第二轮起；两轮全绿 + junit 用例守恒。
3. **CI 冷缓存不计入收益**：CI 每轮无缓存持久化，首跑付全价还多付写缓存，CI 收益 ≈ 0；fsModuleCache 只优化本地重复跑。收益 <5% 或只在家用热缓存成立的包不接。

**extensions 不接的原因**：CI 每轮冷缓存重付 → CI 收益 ≈ 0，本地收益要按包各维护一份缓存；不为 extensions 单独立项（`extensions:test` 已合并为单次 multi-project 调用，transform 开销已随调用合并大幅摊薄）。

**各包登记**（未填 = 该包未做 A/B，不接；填了「接」的包 config 必须带 `experimental.fsModuleCache: true`）：

| 包 | 池形态 | CPU 关 → 开（热缓存） | Δ | 裁决 |
|----|--------|----------------------|---|------|
| renderer | vmThreads mw2 | 64.70 → 56.74 | −12.3% | 接 |
| subagent-core | threads 3 project | 11.09 → 9.59 | −13.5% | 接 |
| core | threads 2 project | 12.64 → 10.64 | −15.9% | 接 |
| runtime | threads 4 project | 11.59 → 8.38 | −27.7% | 接 |
| pi-subagent-cli | threads | 2.37 → 2.04 | −13.9% | 接 |
| apps/electron（`test:main` 入口） | threads 4 project | 8.80 → 7.80 | −11.4% | 接 |
| dom-core | threads jsdom | 8.82/10.88 → 8.00/10.23（两配对） | −9.3%/−6.0% | 接 |
| zcode-session-source | threads 2 project | 1.68 → 1.43 | −14.9% | 接 |
| session-core | threads | 1.20 → 0.96 | −20.0% | 接 |
| state-machine | threads | 1.21/1.46 → 1.16/1.42（两配对） | −4.1%/−2.7% | 不接 |
| quota-fetchers | threads | 2.03/2.15 → 1.80/2.01（两配对） | −11.3%/−6.5% | 接 |
| pi-rpc | threads | 1.70 → 1.68 | −1.2% | 不接 |
| extension-protocol | threads | 7.58 → 5.24 | −30.9% | 接 |
| session-delivery | threads | 1.19 → 1.04 | −12.6% | 接 |

缓存失效语义（实测）：缓存键含 vitest config 文件内容——单 config 包（renderer / pi-subagent-cli）编辑 config 即整体失效重付冷价；projects 型包（subagent-core / core / runtime / electron）根 config 编辑不失效。另：`apps/electron/vitest.config.ts`（cwd 兜底挂载点，非 `pnpm test` 入口）未测未接；mobile-renderer 等其余包未做 A/B，触达时按本节口径补测。

**回退**：删 `experimental.fsModuleCache`（缓存目录可直接删，无其他状态）。

## 11. 未偿还债登记

> 只登记已知存量测试缺陷，不修；修掉后从本节删除。数据来源 = renderer isolate:false 实验（2026-12-25，报告 14 §2/§6）。

### 11.1 用例顺序脆弱文件（5 个）

复现：`npx vitest run --sequence.shuffle --sequence.seed=20261225`（含用例乱序）→ 5 文件 / 18 用例红；同 seed 的 isolate:true 对照同红，与池形态无关。共性是断言依赖前序用例建立的状态（共享模块级 mock 调用计数 / 挂载残留 / pinia active 实例），用例前未复位。

| 文件 | 现象（shuffle 下失败消息） | 根因指向 |
|------|--------------------------|---------|
| `packages/renderer/src/__tests__/stores/chat-shell-bundle.test.ts` | 2 用例红：subagent streaming 收尾的 session 级 / 子代理级清除挂点断言 `expected [ { …(6) } ] to have a length of 2 but got 1` 与 `to have a length of +0 but got 1` | 用例间共享 chunk 分区状态未在用例前清空 |
| `packages/renderer/src/__tests__/stores/chat-store-bundle.test.ts` | 4 用例红：btw 重开线回放断言 `expected "vi.fn()" to be called 1 times, but got 44 times` / `2 times, but got 45 times` / `2 times, but got 88 times` | mock 调用计数跨用例累计，未在 beforeEach 清计数 |
| `packages/renderer/src/__tests__/wave3/happy-dom-08-find-surface-shortcut-markdown-renderer-use-git-status.test.ts` | 10 用例红：`focusTick 自增 = FindBar 聚焦意图已送达: expected 3 to be 1`；useGitStatus 节 `getActivePinia() was called but there was no active Pinia` | 模块级 findTick 计数累计 + 前一用例的 pinia active 实例残留 |
| `packages/renderer/src/__tests__/wave3/happy-dom-21-composer-landing-skill-reload-stream-view-items.test.ts` | 1 用例红：Composer landing 态 skill reload TC5 `expected [] to have a length of 1 but got +0` | 用例顺序依赖（断言依赖前序用例建立的状态，具体状态项未定性） |
| `packages/renderer/src/__tests__/wave3/happy-dom-26-drawer-injection-entries-modelselectpopover-tooldetailrenderer.test.ts` | 1 用例红：ToolDetailRenderer input.offset 分段读 `Cannot call attributes on an empty DOMWrapper.` | 用例顺序依赖（依赖前序用例挂载残留的 DOM 节点，具体状态项未定性） |

### 11.2 自调 `enableAutoUnmount(afterEach)` 的文件（10 个）

风险：`@vue/test-utils` 的 `enableAutoUnmount` 写模块级单例开关（全模块仅可注册一次）。当前 renderer 走 vmThreads 池，每文件新 VM 上下文 + 新模块求值，VTU 模块每文件新鲜，该调用成立；一旦切到共享 worker / 共享模块图（isolate:false 变体，或 VTU 内联进 runner 后由统一复位接管卸载），卸载契约（全局 wrapper 跟踪表 + 注册权）可能被前一文件覆盖或已注册，第二个调用者直接抛 `enableAutoUnmount cannot be called more than once`（实测：规格复位 r1 的 17 红中 1 文件、裸 isolate:false 的 25 红中 2 文件即此因）。

这些文件内部分用例另有自成的 afterEach / 用例内卸载（手动 `unmount()`、`mountedWrappers` 队列或文件级 afterEach 复位），与 `enableAutoUnmount` 的全局跟踪表并存：池形态或清理钩子顺序变化时，两套卸载可能相互影响——全局表会卸载他处残留 wrapper（body 已清时卸载崩，同族事故见 `session-item-message-count.test.ts` 合并注释），或与用例级卸载双重卸载。

| 文件 | 既有用例级卸载 / 清理 |
|------|---------------------|
| `packages/renderer/src/__tests__/components/settings/settings-nav-derivation.test.ts` | 文件顶层 `enableAutoUnmount(afterEach)`，无手动 unmount |
| `packages/renderer/src/__tests__/composables/use-plan-sync.test.ts` | 文件顶层 `enableAutoUnmount` + `mountedWrappers` 队列 afterEach 手动 unmount |
| `packages/renderer/src/__tests__/panel/composer-band-alignment.test.ts` | 文件顶层 `enableAutoUnmount` + 用例内 `wrapper.unmount()` |
| `packages/renderer/src/__tests__/settings/model-tiers-settings.test.ts` | 文件顶层 `enableAutoUnmount`，无手动 unmount |
| `packages/renderer/src/__tests__/settings/settings-error-esc.test.ts` | 文件顶层 `enableAutoUnmount` + 文件级 afterEach 重置 `_resetKeyOrchestratorForTest` / `resetModalSurfaceRegistry` |
| `packages/renderer/src/__tests__/settings/settings-modal-smoke.test.ts` | 文件顶层 `enableAutoUnmount`，无手动 unmount |
| `packages/renderer/src/__tests__/wave3/happy-dom-06-extension-ui-bundle-logic-bundle.test.ts` | describe 包裹层内 `enableAutoUnmount` + afterEach `restoreAllMocks` |
| `packages/renderer/src/components/panel/__tests__/model-tier-row.test.ts` | 文件顶层 `enableAutoUnmount` + 用例内 `wrapper.unmount()` |
| `packages/renderer/src/components/ui/__tests__/AsyncErrorFallback.test.ts` | describe 包裹层内 `enableAutoUnmount` + afterEach `useRealTimers` |
| `packages/renderer/src/composables/features/settings/__tests__/use-route-page-orchestration.test.ts` | 文件顶层 `enableAutoUnmount`，无手动 unmount |
