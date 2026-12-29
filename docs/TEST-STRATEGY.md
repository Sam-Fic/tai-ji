# 测试策略（TEST-STRATEGY）

> 测试体系 SSOT。AGENTS.md「测试规范」章节是规则载体，本文件补充分层策略 + 回归基线 + mock 策略 + 运行手册。两者互补不冲突。
>
> **执行入口**：单测 / E2E 两档；入口与墙钟预算的 SSOT = AGENTS.md「测试」节。本文件描述的分层判据、集成门控与登记表是两档内部的实现细节。
>
> **回归排序按功能分级**：P0 每版全量、P1 每版核心用例、P2 抽样/变更触发、P3 变更触发——分级表见 [docs/FEATURE-PRIORITIES.md](docs/FEATURE-PRIORITIES.md)（P0-P3 SSOT）。
>
> **各功能具体测试步骤**（MOCK/非MOCK/Playwright 调用链 + 每步期望输入输出）见 [docs/testing/](docs/testing/) 测试手册（2026-09 并册为 4 册）：
> - [00-overview.md](docs/testing/00-overview.md) — 总览（双轨制 + Playwright harness + 公共前置 + E2E 常见坑，入口篇必读）+ 手册索引 + 真实进程层手工手册（RT-01~08）+ 真实进程层自动化 spec（真 Electron + runtime + pi + LLM，零 mock）
> - [01-chat-panel-composer.md](docs/testing/01-chat-panel-composer.md) — 对话主链：新建任务（Landing + 选目录 + 首发提交）/ Composer（输入框 + slash 命令浮层 + 三态）/ 对话流（流式消息 + 工具调用 + 变更集）
> - [02-panels-sidebar.md](docs/testing/02-panels-sidebar.md) — 面板与侧栏：文件树（懒加载 + 过滤 + git 角标，11 E2E 用例已落地）/ 抽屉 DrawerPanel（原 SideDrawer，已迁 ui 包；文件预览 / diff / git tab）/ 搜索浮层（⌘K 四类搜索 + recents + 跳转，7 E2E 用例已落地）/ GUI 组件渲染 / Subagent-Workflow 面板 / 后台命令侧边栏
> - [03-runtime-extensions.md](docs/testing/03-runtime-extensions.md) — runtime 服务与 extension：系统提示词配置 / extension 层运行时测试体系（worker harness L1 → real LLM L3，价值层级 + 决策树）/ 插件系统非 mock E2E / 自动升级验证

## 1. 测试框架 [HISTORICAL]

- **vitest，禁止 `node:test`**：runtime/renderer 子项目用 vitest。所有测试从 `vitest` 导入 describe/it/expect/vi/beforeEach，禁止从 `node:test` 导入。vitest 不识别 node:test 格式，会导致 "No test suite found"
- **不要用 `tsx --test`**：它能跑但不支持 vi mock（`vi.fn()`/`vi.useFakeTimers()`）和 vitest.config.ts。项目 CI/dev 流程都用 vitest
- **测试超时**：单测默认 5s。涉及 setTimeout/timer 的测试用 `vi.useFakeTimers()` + `vi.advanceTimersByTime()`，禁止真实等待
- **subagent task prompt 必须写明测试框架**：「测试框架使用 vitest（从 vitest 导入 describe/it/expect/vi），运行命令 npx vitest run，禁止 node:test 和 tsx --test」

## 2. 测试分层

| 层 | 环境 | 目的 | 运行命令 |
|----|------|------|---------|
| 单元测试 | renderer（happy-dom）/ core（node）/ runtime | 纯逻辑、纯函数、单模块、状态机 | 见下 |
| 集成测试 | renderer（mount 组件树，`@vue/test-utils`）/ ui（happy-dom，features/chat 等组件 mount 测试） | 组件协作、store 联动、WS 事件流 | 见下 |
| E2E（mock 层）| Playwright `_electron` + VITE_MOCK | 全链路用户旅程（renderer 渲染 + 交互逻辑），OS 原生 dialog 标 `[需手工]` | `npx playwright test` |
| **dev 冒烟**（门禁）| chromium + vite dev server | 模块加载健康（拦 node:path externalize / CSS 变量引用错 / Tailwind 类名错 / Vue template compile 错，mock 层盲区）| `node scripts/dev-smoke.mjs`（或 `pnpm dev:smoke`）|

> **[HISTORICAL] E2E 从手动升级为 Playwright**：原「E2E 手动，无 playwright/cypress」（2026-06-28 sidebar-project-file-tree W0 引入 Playwright 覆盖）。mock 层验证渲染/交互，但**验证不了模块加载期副作用**——`node:path` 类错误在 vite build 期被 externalize 成惰性代理，mock 模式不触发 getter，E2E 全绿却 dev 崩溃（2026-06-30 事故）。**必须配套 dev 冒烟门禁**。详见 `.taiji-harness/2026-06-30-e2e-retrospect/`。`[from: 2026-06-28-sidebar-project-file-tree §2/W8]`
>
> **dev 冒烟门禁（已实现，S1-W1 交付）**：`scripts/dev-smoke.mjs` 自管理完整生命周期（VITE_MOCK=true spawn vite → 双环回（127.0.0.1/[::1]）轮询 ready 并取可达地址 → chromium launch（ready 后启动、缺浏览器早失败 exit 3）→ newPage + goto 同一地址 → 双通道抓错误 → 断言挂载点 → cleanup（15s 有界）），不依赖外部已启动的 dev server。双通道错误捕获：(A) vite 子进程输出正则匹配编译期错误（Module not found / Pre-transform error / Failed to resolve import 等）；(B) `page.on('console')` error + `page.on('pageerror')` 未捕获异常。**exit code 语义**：`0`=ok（零 error + 挂载点全存在）/ `1`=有 error（console/pageerror/编译 pattern 非空 或 挂载点缺失 或 goto 失败）/ `2`=dev server 提前退出（spawn 的进程死亡；ready 轮询无超时上限）/ `3`=chromium launch 失败 或 newPage 失败。完整用法与错误注入指南见 `scripts/dev-smoke.mjs` 文件头注释。`[from: v6-ui-refactor-test-infra S1-W1 dev-smoke-gate]`

### 运行命令（cwd 敏感）

> ⚠️ `@` alias 只在 `renderer/vitest.config.ts` 配置，**必须从 renderer 目录运行**。bash 工具 cwd 不跨调用持久，每条命令固定以 `cd packages/renderer &&` 开头。

```bash
# renderer 全量
cd packages/renderer && npx vitest run

# renderer 单文件
cd packages/renderer && npx vitest run src/__tests__/panel/composer-slash-trigger.test.ts

# runtime（有独立 vitest.config.ts）
cd packages/runtime && npx vitest run

# core（chat/composer/session 等 domain 纯逻辑单测，独立 vitest，node 环境）
cd packages/core && npx vitest run

# ui（features/chat 等跨端组件 mount 测试，独立 vitest，happy-dom）
cd packages/ui && npx vitest run

# typecheck（vue-tsc 在 apps/electron/node_modules）
pnpm --filter @taiji/frontend run typecheck
cd packages/runtime && npx tsc --noEmit

# pi-goal（scheduler 子扩展）真实环境端到端实测（spawn 真实 pi + faux LLM 演员，快照任务库轨，设计契约见脚本头部）
node scripts/verify-scheduler-e2e.cjs
```

已知坑两条：

- apps/electron main 测试唯一正确入口 = `pnpm --filter @taiji/electron run test:main`（script = `cd main && vitest run`，CI 同款）——`cd apps/electron && pnpm exec vitest run main/test/...` 与 `cd apps/electron/main && pnpm exec vitest run ...` 都会因 config 解析上浮到 `apps/electron/vitest.config.ts`（include 只有 scripts/__tests__）报 no tests found；带文件参数经 `pnpm run test:main <路径>` 透传（路径相对 `apps/electron/main/`，如 `test/updater-script-integration.test.ts`）。
- renderer 测试 setupFiles（vitest-settings-transport-setup.ts / vitest-i18n-setup.ts）静态 import `@taiji/core`，真实 ws-client 随之进入模块缓存——测试文件以相对路径 mock core 内部模块（如 `vi.mock('...core/src/transport/ws-client')`）时须先 `vi.resetModules()` 清缓存一次再装载被测模块图（beforeAll 内一次即可），否则 mock 不生效、表现为真连 ws://localhost:3310。

### 测试数据隔离防线（test-guard，仓库级强制）

> 规则 SSOT = AGENTS.md「测试」节「测试禁止触碰真实数据目录」。双层防线原为 runtime 包私有（2026-09-02 会话丢失事故后固化在 runtime vitest），2026-09-16 升级为仓库级强制——从非包 cwd 误跑 workspace 全仓 vitest 时 runtime 配置不加载、防线整段失效，测试删光 prod 数据目录（2026-09-16 同族事故）。

- **双层防线**：① global-setup 将 `TAIJI_AGENT_DATA_DIR` 固定 tmp + 对「注入真实 `~/.taiji` / 非白名单目录」的注入值**自动脱钩**（2026-09-17 前为 fail-fast 拒跑；脱钩 = 删 env 后落 tmp，安全等价且免去人人 `env -u` 的摩擦，判定与 `isInjectedEnvAllowed` 共用）；② fs-guard（setupFiles 切面）拦截全部破坏性 fs 操作（写/删/移动），白名单 = `os.tmpdir()` + `$TAIJI_AGENT_DATA_DIR`（≠ 真实目录）+ `~/.taiji-dev`（homedir 动态推导），其余目录一律抛错
- **唯一防线入口 = `taijiTestConfig` 工厂**（`test-guard/factory.ts`）：全仓所有 vitest.config.ts 一律经工厂包装，无条件注入 globalSetup + fs-guard（绝对路径注入，不受各包 root 差异影响；防线排最前，用户 setupFiles/globalSetup 追加保留，其余字段只增不改）；根级兜底 vitest.config.ts 同样经工厂包装——从仓库根 cwd 跑 vitest 防线同样生效
- **漏挂机器检查**：`scripts/check-vitest-guard.mjs` 静态扫描全部含测试的包根 + test-guard/ + 仓库根兜底 config，校验 config 经工厂包装（特征 = 引用 `test-guard/factory`），漏挂/缺失 exit 1（pre-commit 按路径触发 + CI invariants）；防线元测试收敛在 `test-guard/fs-guard.test.ts`
- **写删目标约束**：新测试的写删目标必须 `mkdtempSync(join(tmpdir(), ...))` 自建自删，禁止删除 `getSessionsDir()` 等共享推导路径；禁止绕过 guard（restore 原始 fs / 子进程删真实目录）
- **运行边界 [HISTORICAL]**（2026-09-16 事故）：禁止从包目录外触发 vitest 扫描式跑测——根目录是唯一合法全仓入口（防线齐备）；单包测试固定 `cd <包目录> && npx vitest run`（见上「运行命令（cwd 敏感）」）。根目录入口指 test-guard 防线覆盖位置，不是可执行全量跑法——根级兜底 config 无各包 environment，DOM 测试从根跑全挂（document is not defined）；全量回归 = 改动范围 + 依赖闭包，逐个子包目录跑 `vitest run`

### 测试执行体系总览

一个测试文件从写入到进入回归，经过四层机制，每层有唯一权威源与机器检查（新增 / 修改测试文件时的登记义务汇总见「新写测试判据」节的登记义务导航）：

| 层 | 职责 | 权威源 | 机器检查 |
|----|------|--------|---------|
| 归属层 | 全部测试文件按被测模块的唯一变更原因登记进唯一 owner 域；改动 diff → 该跑哪些域由域注册表派生 | [docs/testing/domain-slices/](testing/domain-slices/)（38 域）；挂载渲染重型文件另登记 [docs/testing/domain-map.json](testing/domain-map.json)（默认档排除 + 域触发选中） | `scripts/check-domain-slices.mjs`（健康度 + 未覆盖红灯）+ `select-affected-domain --staged`（新增文件漏登记 pre-commit 无条件红灯）+ `scripts/check-domain-map.mjs` |
| 入口层 | 四档执行入口（见下表）：日常按域分流、全量三段、重型带门控、单域秒级触发 | 根 package.json scripts + `scripts/run-daily-tests.mjs` / `run-domain-tests.mjs` | `scripts/check-test-results.mjs`（junit 聚合退出码判定） |
| 调度层 | 包内分池：零特征 shared（isolate:false 共享模块图）/ isolated（每文件新进程）/ integration 门控组 / real-pi 串行尾组；分池调度契约以各包 config 文件头为权威（范例 = `packages/runtime/vitest.config.ts`） | 各包 vitest.config.ts + [docs/testing/zero-mock-pool.json](testing/zero-mock-pool.json) | `scripts/check-vitest-guard.mjs`（防线必挂）/ `scripts/check-zero-mock-pool.mjs`（G1-G7）/ `scripts/check-integration-carriers.mjs`（门控载体） |
| 判定层 | 用例级质量门禁：慢用例 / 极端形态 / flake 卫生 | junit（每次运行自动落盘 `test-results/vitest-junit.xml`）+ `.githooks/` 各 EXEMPT 表 | `scripts/check-slow-tests.mjs`（CI，默认组用例 >2s 红灯）/ `.githooks/check-test-extremes.mjs`（pre-commit 静态信号）/ `check_test_flake_hygiene.py` |

上述 `check-domain-map` / `check-domain-slices` / `check-zero-mock-pool` / `check-integration-carriers` / `check-real-tests-map` / `validate-e2e-map` 六项静态检查除按 staged 路径接入 pre-commit 外，也在 CI invariants 每次全量运行（`check-integration-fs-pool` 同为 invariants 全量步），避免未命中本地触发路径（merge / cherry-pick / 文件搬迁 / docs-only 变更跳过 diff job）时漏掉登记漂移。

### 测试执行四档（日常档 / 全量档 / 重型档 / 域触发档）

> 四档是**执行入口**档位（什么改动跑哪一档）；「新写测试判据」节的三档判据是**用例形态**档位（新用例落哪一层），两者正交。回归排序按功能分级（P0-P3），见 [docs/FEATURE-PRIORITIES.md](FEATURE-PRIORITIES.md)。

| 档 | 入口 | 内容 | 何时跑 |
|----|------|------|--------|
| 日常档（默认） | `pnpm test`（= `node scripts/run-daily-tests.mjs`） | 按域分流：diff → 受影响域（选择器与 `select-affected-domain` 同源纯函数，含契约闭包与 sharedBy）→ foundation/host 基础池 core 快集（92 文件；runtime / electron-main / renderer / mobile-renderer 四重包的池文件默认排除、命中对应池时升级全量，分级依据见脚本 `POOL_SLOW_PREFIXES` 注释）∪ 命中功能域全量；无变更 / 无命中仅基础池 core；广播载体（`_meta.json` broadcastCarriers）命中输出建议全量提示；junit 聚合判定退出码 | 日常开发每次验证（迭代中 / 提交前）；diff base 口径（--base > 分支 upstream > dev-X.Y.Z 远端副本 > github/main）与参数见 `node scripts/run-daily-tests.mjs --help` |
| 全量档 | `pnpm test:all`（三段式：`test:small` 10 小包 concurrency=3 → `test:mid` 5 中包（ui / mobile-renderer / core / zcode-subagent-cli / electron）concurrency=2 → `test:heavy` 3 大包（subagent-core / runtime / renderer）串行；段内包级并发与分段依据 = 10 核机包级并发实测，见「测试耗时优化方法」节） | 全量单测层：逻辑层 + mock 冒烟，runtime 真测文件由 `docs/testing/real-tests-map.json` 从默认档不收集，真进程 / 真 IO 用例默认跳过（门控关闭），挂载渲染重型文件默认排除（域触发档承接） | 发布前 / 日常档广播载体命中后的全量回归 / 需要全量兜底的场景；CI 各 test job 按包分 job 同口径直跑（`TAIJI_SKIP_REAL_PI=1`，不经根入口） |
| 重型档 | `pnpm test:integration`（runtime 全量真测另见 `pnpm test:real`） | 与全量档同一三段调度与包内测试集合，带 `TAIJI_TEST_INTEGRATION=1`：runtime 真测文件由 `docs/testing/real-tests-map.json` 登记（`@real-impl` 注解驱动；默认不收集，选择模式 `TAIJI_REAL_TESTS_FILES` / `TAIJI_REAL_TESTS_ALL=1` 控制）真跑 + 各包 `describe.skipIf` 门控用例真跑 | 改动触及集成门控资产时：`node scripts/select-real-tests.mjs --base <ref>` / `node scripts/select-affected-e2e.mjs --base <ref>` 命中即跑对应子集（单文件触发形态 = e2e-map 各规则的 run 命令），全量口径 = 本入口或 `pnpm test:real` |
| 域触发档 | `pnpm test:domain <域>`（= `node scripts/run-domain-tests.mjs <domain>`；`--domains` 列域） | 挂载渲染重型用例按功能域触发：设 `TAIJI_TEST_DOMAIN` 取消默认档排除 + 显式文件清单精确选中，单域秒级；fs-pool 集成门控文件随 `TAIJI_TEST_INTEGRATION` 开关处理（默认关闭时从执行清单剔除并逐包显式打印跳过清单，防显式路径被 `fsPoolExclude` 滤光报 No test files found 假红，设 `=1` 真跑） | 改动命中某功能域的挂载渲染文件时跑该域；全量渲染回归 = 逐域跑或临时清空排除（不回流默认档） |

**与早期耗时目标的口径映射**：早期「第二类」对应现在的全量档；早期「第一类」对应重型档与独立 E2E 资产的合集，不等于单独某条命令。「重型档墙钟 − 全量档墙钟」只能用于归因门控用例新增的工作量，不能当作第一类总耗时。比较目标与优化收益时必须先固定档位、测试范围和负载窗口。

**域触发档的登记与排除契约**（权威源 = [docs/testing/domain-map.json](testing/domain-map.json)，域清单以该文件实际条目为准）：同时满足 `meta.criterion` 的挂载型与重型条件的测试文件按功能域登记进 `domains` 表，每文件唯一归属；默认档排除与域触发选中都从该表派生——renderer / ui 的 vitest.config.ts 经 `test-guard/domain-exclusions.ts` 加载排除清单，域触发经 `scripts/run-domain-tests.mjs` 取清单，禁止任何一侧手抄文件副本。登记义务：新增挂载渲染重型文件须同 commit 登记进对应域（漏登记 = 文件落回默认档拖慢全量档）；逻辑层文件禁止登记（域清单只收挂载渲染）。健康度机器校验 = `scripts/check-domain-map.mjs`（结构 / 存在性 / 唯一归属 / 挂载特征 / 消费方接线五项；pre-commit 以权威源、消费方 config、两个脚本或 `test-guard/` 任一 staged 触发）。

**功能域切片登记契约**（权威源 = [docs/testing/domain-slices/](testing/domain-slices/) 目录，38 域 = 35 功能域 + foundation / host / uncategorized 三池；引擎四件 = `scripts/select-affected-domain.mjs` 按变更选域、`scripts/check-domain-slices.mjs` 健康度检查、`scripts/run-domain-tests.mjs` 多域运行、`scripts/run-daily-tests.mjs` 日常档编排〔`pnpm test`：diff → 选域 → 基础池 core ∪ 命中域〕）：全部测试文件按被测模块的唯一变更原因登记进唯一 owner 域（owner 唯一保证并行登记不冲突；跨域触发的测试用 `sharedBy` 注记联跑域，键 = owner 域登记的文件路径、值 = 联跑域列表，超集方向不漏跑；域间联动义务用 `contracts` 登记）。与 domain-map 的分工：domain-map 只管挂载渲染重型文件（默认档排除 + 域触发选中），domain-slices 覆盖全量测试文件（改动了什么 → 该跑哪些域）。登记义务：新增测试文件须同 commit 登记进所属域 JSON（`coverageEnforced=true` 后检查对未覆盖文件红灯）；归属按消费方证据（被测模块 / describe 实测内容），禁文件名启发式（`new-task-bundle.test.ts` 目录名陷阱实例：实测全为 GitMessageHandler，归 git 域）。健康度机器校验 = `scripts/check-domain-slices.mjs`（结构 / 存在性 / 唯一归属 / W2-B 交叉核对 / 未覆盖强制；pre-commit 2f-4 段以注册表或三脚本任一 staged 触发）。

**零特征共享池**（subagent-core / core / zcode-subagent-cli / shared / subagent-engine-sdk 五包接线，runtime / renderer 登记未接线——renderer 已切 vmThreads，零特征池对其不再是选项；权威源 = [docs/testing/zero-mock-pool.json](testing/zero-mock-pool.json)，e2e-map 登记 = E2E-PIPE-28）：已接线五包的默认档测试按「零特征文件 → shared project（isolate:false，模块图与 worker 进程跨文件复用）；其余 → isolated project（每文件新进程，groupOrder 1 与 shared 组严格串行，vitest 4 分池调度契约见 `packages/runtime/vitest.config.ts` 文件头）」执行，入口命令不变（`pnpm test`）。准入判据四层：①静态零特征——七特征正则（vi.mock / vi.doMock / vi.resetModules / vi.useFakeTimers / vi.stubGlobal / process.env 直写 / globalThis 直写）全不命中；②非门控——集成门控（import integration-gate）与真机 live 门控（ENGINE_CONFORMANCE_LIVE）文件一律隔离，门控档执行语义只在隔离态验证过；③默认档 main 收集范围对齐——runtime 剔除 REAL_PI_TESTS / INTEGRATION_TESTS 成员，renderer 剔除 domain-map 默认档排除成员，防止同一文件被两个 project 双跑；④动态验证通过——零特征 ≠ 零污染（「正常 API 调用改写模块级单例」静态原理性漏判，core settings-store 实例），共享池实跑红过的文件出局进隔离池并登记 dynamicExclusions 附原因。维护契约：池扩容 = `node scripts/check-zero-mock-pool.mjs --update` 重写登记表 → 已接线包各两轮全量动态验证（TAIJI_SKIP_REAL_PI=1 pnpm test 全绿 + junit 用例名与变更前基线守恒）→ 同 commit 提交；**已接线五包盘上新增零特征文件未登记 = G7 红灯**（新测试自动入轨：漏登记会静默掉回隔离池拿不到提速；`--update` 提示与动态验证契约随报错给出），runtime / renderer 两个未接线包保持警告（登记表只是候选清单、无实际损失）；给池内文件引入 mock / 门控特征由机器检查 G3/G4 红灯拦截（健康度机器校验 = `scripts/check-zero-mock-pool.mjs`，G1-G7：结构 / 存在性 / 特征复扫 / 门控复扫 / 动态出场表 / 已接线包 config 消费方接线 / 未登记漂移（已接线红 / 未接线警告））。**接线边界（同负载窗口交替 A/B 实证）**：包内零特征占比 ≥~50% 才有净收益（subagent-core 59% → 2.13x；core 1.55x）；占比 ~10% 时新增 project 的固定开销（第二个 vite server + 组串行化）反噬净慢 0.6~2.9s——runtime（62/104，2026-12-26 交替 A/B 实测负增益 +9.2%：D10 已让 main 全体 isolate:false 复用 worker/transform，独立 shared project 只再省 src 模块重求值 −0.72s，而第 5 个 vite server + project 边界 worker 换新固定开销 ≈ +2.1s；临界零特征文件数 ≈175）、renderer（18/160，已切 vmThreads 不再是选项）据此停在「已登记未接线」（登记表 `wired` 标记受 G6 检查约束，重新接线判据与 A/B 数据见登记表 `_meta` 与 `scripts/check-zero-mock-pool.mjs` POOL_PKGS 注释）；ui / mobile-renderer / electron-main 不登记（零特征文件过少，无提速对象）。

**重型档的门控与载体登记维护契约**（SSOT = `packages/runtime/vitest.config.ts` 文件头维护契约 + [下方「集成测试门控约定」](#集成测试门控约定taiji_test_integration)）：真进程 / 真 IO 用例两种门控形态（用例级 `describe.skipIf` / 文件级 INTEGRATION_TESTS 登记）的选型、载体表登记义务见该节。漏登记（成员文件内存在未包裹用例却不在 INTEGRATION_UNGATED_CARRIERS）= 门控关闭时该文件不被收集、用例静默消失——机器检查 `scripts/check-integration-carriers.mjs`（pre-commit 以 runtime vitest.config.ts / `test-guard/` / runtime 测试文件任一 staged 触发；复用 `SKIP_CODE_RULES_CHECK` 开关）。

### 集成测试门控约定（TAIJI_TEST_INTEGRATION）

> 门控唯一入口 = `test-guard/integration-gate.ts`（env 名不许在别处重复定义）。定位：把依赖真实进程 / 真实 IO / 真实挂钟窗口的用例（spawn 真子进程、真磁盘吞吐、真实 fs.watch 事件、跨进程互斥）移出默认单测组——这类用例没有确定性完成信号可等，负载下拉长无稳定上界，不满足单测层「只测逻辑、高负载下也极快」的定位（判据见下方「新写测试判据」节）。

**方向，与既有四种门控的分工**：REAL_PI_READY / TAIJI_SKIP_REAL_PI / TAIJI_SKIP_REAL_ENGINE_E2E / ENGINE_CONFORMANCE_LIVE 按「凭证 / binary 是否在位」判定可用性，方向是「本地跑、CI 跳过」；本门控方向相反——**本地默认跳过、CI 或按改动范围启用**，只按「是否显式要求跑集成组」判定。两轴正交：集成组用例可同时受 REAL_PI_READY 约束（无凭证环境仍 skip）。

**env 语义**：`TAIJI_TEST_INTEGRATION` 取值 `1` / `true` 生效，其余（含未设置）为关闭。关闭 = 门控用例本地跳过；开启 = CI 或按改动范围触发时真跑。

**E2E 档专属 env（TAIJI_E2E_UPDATER）**：`apps/electron/main/test/updater.e2e.test.ts`（独立 live 池，全量门禁可以 `--project '!live'` 排除）的全部 mac 真链段（端到端 5 例 / 状态机中断注入 7 例 / 磁盘满 P10 1 例，共 13 例）不归集成门控——门控 = `TAIJI_E2E_UPDATER`（`1` / `true` 生效，env 读取与 skip 理由都在该测试文件内），CI 不设此 env（test-main job 只带 `TAIJI_TEST_INTEGRATION`，故这些段 CI 不跑），按 e2e-map `E2E-UPDATER-01` 触发或手动跑（run 命令 = 带 env 跑整个文件，见该条目）。同被测模块的 linux mv 段（无 hdiutil 依赖、CI ubuntu 可跑）在 `updater.test.ts`，仍归 `TAIJI_TEST_INTEGRATION`（e2e-map `E2E-INTEG-53`）；该文件的 mock / 语法检查 / CLI 可用性段无门控照常跑。

**helper 与 import 写法**（skip 理由注入 describe 名，显式可见、不静默消失）：

```ts
// 相对深度按文件位置上跳：packages/runtime/src/__tests__/equivalence/ → 5 层；
// packages/runtime/test/ → 3 层。其余包按同一公式上跳到仓库根的 test-guard/。
import { INTEGRATION_TESTS_ENABLED, INTEGRATION_TESTS_SKIP_REASON } from '../../../../../test-guard/integration-gate.ts'

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
  `<describe 名>${INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : ''}`,
  () => { /* 真进程 / 真 IO 用例 */ },
)
```

**两种形态与选型**：

| 形态 | 写法 | 何时用 |
|------|------|--------|
| 用例级门控 | 文件留在默认组（main project），只把需门控的 describe 用 `describe.skipIf(!INTEGRATION_TESTS_ENABLED)` 包裹 | 文件内既有快用例又有真进程 / 真 IO 用例——快用例继续占默认组 |
| 文件级集成组 | 整文件迁出默认组：路径登记进所在包 `vitest.config.ts` 的 integration project（`include`），并加进 main project 的 `exclude`（漏加 = 同一文件双执行）；该 project `fileParallelism: false`（串行尾组）且经 `guardProjectSetup` 挂双防线 | 整文件都是门控用例，没有快用例值得留在默认组 |

文件级集成组的维护契约写在各包 config 文件头（现行范例 = `packages/runtime/vitest.config.ts`：调度两池 = main+integration 同池满并行 / real-pi 与 integration-serial 串行尾组，收集语义四个 project（main / real-pi / integration / integration-serial）——integration 同池的实证背书与安全前提、integration-serial 建池理由见该文件头调度契约段；无同池实证的新建组仍按上表默认串行尾组形态）。新建 integration project 漏挂双防线由 `scripts/check-vitest-guard.mjs` 第 5 条拦截。

**收集条件化**（门控关闭时不付空转装载成本）：integration project 的 `include` 按门控组装——门控开启 = 全部登记文件；门控关闭 = 只收集 `INTEGRATION_UNGATED_CARRIERS` 表内文件。判据 = 该文件是否含未包 `describe.skipIf` 的用例（门控关闭时仍会真实执行）：含则登记进载体表（多一个「库内非门控用例载体」登记位），整文件都是门控用例则不进表——收集它是纯空转（只付 import/transform，产出 0 条断言）。漏登记载体表 = 该文件的非门控用例在门控关闭时静默不收集；机器检查 = `scripts/check-integration-carriers.mjs`（静态解析两表 + 成员文件逐用例 skipIf 覆盖扫描，pre-commit 触发条件见「测试执行四档」节）。real-pi / integration-serial 池不适用条件化：成员文件的真实执行由组内用例自带门控裁决（`REAL_PI_READY` / 文件内 `describe.skipIf`），include 恒收集；按门控跳过整个池会静默丢 skip 记录与 faux 层断言。

**引擎包特例**：`packages/pi-subagent-cli` 与 `packages/zcode-subagent-cli` 受引擎包边界检查（`scripts/check-engine-package-boundary.mjs`）约束——src 内相对说明符不得逃出包根，测试文件**不** import 仓库根的 `test-guard/integration-gate.ts`，改 import 包内副本（`packages/pi-subagent-cli/src/__tests__/integration-gate.local.ts` 与 `packages/zcode-subagent-cli/src/__tests__/integration-gate.local.ts`，同语义读同名 env、注释指回本节；改语义时与 SSOT 同步）。env 名的语义权威仍在 `test-guard/integration-gate.ts`，包内副本只是边界约束下同步维护的副本。

**e2e-map 登记要求**：两种形态的资产都要在 [docs/testing/e2e-map.json](testing/e2e-map.json) 登记 R2 规则——`trigger: on-diff`、`layer: L2`、`serial: true`、`run` 命令形如 `TAIJI_TEST_INTEGRATION=1 pnpm --filter @taiji/runtime exec vitest run <文件>`；`scope` 取该测试 import 的被测源文件（宁全勿缺）；`id` 取 `E2E-INTEG-两位序号`（域段只允许一段——`scripts/validate-e2e-map.mjs` 的 id 正则 `E2E-<域>-<两位序号>` 不接受 `INTEG-RT` 式两段域，包归属落 `owner` 字段；域段已登记在 `_meta.fields.id`，序号按包顺序分配）。现行 E2E-INTEG 规则（总数以 e2e-map 实际条目为准）= runtime 文件级集成组（E2E-INTEG-01..11、54..57、87——11 为 control-server 于 2026-10-27 由用例级转文件级、87 为 2026-12-03 data-flow 全链整文件迁入）+ 各包用例级门控资产（E2E-INTEG-12..53、58..94：runtime 杂项与真端口真 socket 节 / subagent-core 真 spawn 真构建面 / pi 与 zcode 引擎 CLI / zcode-session-source 慢速组 / renderer 重扫护栏 / extension-protocol 类型门禁 / subagent-workflow 真进程冒烟 / base-tool-enhance / file-lock / apps/electron 日志轮转与升级脚本）。另有真文件系统测试池（mkdtemp 判据 421 件，登记表 test-guard/integration-fs-pool.json，工厂级门控排除——不走 e2e-map 逐条登记，见 AGENTS.md「测试」节）（E2E-INTEG 域外另有升级脚本 mac 真链 E2E 档 E2E-UPDATER-01，门控 = TAIJI_E2E_UPDATER，见上方「E2E 档专属 env」）。防漏登记门禁 = `scripts/select-affected-e2e.mjs --check`，结构校验与 run 命令 env 口径机器门（vitest 目标命中池登记必须带 `TAIJI_TEST_INTEGRATION=1`）= `scripts/validate-e2e-map.mjs`。

**CI 接线**：覆盖「有门控文件的包」的既有 test job 在测试步骤设 `TAIJI_TEST_INTEGRATION: '1'`（现行 = ci.yml 的 `test-runtime` / `test-renderer` / `test-main` / `test-extensions` 四个 job）；不为此新建 job。`scripts/check-bun-driver.mjs` 的 bun 趟（invariants job，zcode-session-source 的 bun 运行时驱动路径）spawn env 同设 `TAIJI_TEST_INTEGRATION: '1'`——慢速组用例默认跳过会使 bun 趟对 sqlite 恢复阶梯零覆盖。subagent-core 的门控组与 zcode-session-source 的 node 层不在 CI 常驻 job 内，按改动范围本地触发（run 命令见 e2e-map 对应规则 E2E-INTEG-27..34 / 41-42）。某包新增集成组时，同 commit 给覆盖它的 test job 补同一 env。

### 登记类战役收口协议（池登记 / 载体登记 / e2e-map 同步战役）

批量登记类战役（fs-pool 池登记扩容与合并、集成门控载体登记、e2e-map 批量同步、零特征池扩容等——特征 = 多包测试文件的同批登记或迁移，登记表与 run 命令成批变化）收口时按四步走，缺一步 = 登记「写了」但执行通道未证明：

1. **冻结登记统一套用**：并行工作流的登记 diff 由单一收口会话串行套用（共享登记文件冻结清单：`test-guard/integration-fs-pool.json` / `scripts/test-growth-snapshot.json` / `docs/testing/e2e-map.json` / `docs/testing/zero-mock-pool.json` / 集成门控载体登记表——并行 agent 只动本包文件，登记变更以精确 diff 写进报告）。
2. **登记重算与快照校准，次序固定**：先 `node scripts/gen-integration-fs-pool.mjs` 重算池登记，后 `node scripts/test-growth-gate.mjs --calibrate` 校准增长快照——次序颠倒会把新合并载体错收进默认档快照键。
3. **被改 run 命令逐条 dry-run**：本战役改过 run 命令的 e2e-map 规则逐条实跑一遍。`scripts/validate-e2e-map.mjs` 的 env 口径机器门只对账「vitest 目标命中池登记必须带 TAIJI_TEST_INTEGRATION=1」的静态口径，拦不住命令本体失效——dist 前置缺失、目标文件被改名、目录 token 展开后空收集，只有真跑才暴露。逐条实跑失败的处置 = 修命令或修目标引用，禁把失败规则改 `ci.runnable=false` 消音。
4. **分逻辑 commit**：登记套用 / 测试文件迁移 / 登记表与快照同步分开成笔，防单笔混装后无法回溯归属与门禁拦截时的暂存污染。

常规 pr-cr-fix / dev-merge 流程不含本协议（e2e-map 在流程内只做 select-affected-e2e 披露，不执行命令）；CI 的 e2e-on-diff job 是 on-diff 规则命令的持续执行形态，但只覆盖当次 diff 命中的规则——战役批量改动的规则必须在收口点主动全量 dry-run，不等 CI 逐条撞。

### 真实现测试（@real-impl 注解与按 diff 选择）

真测（依赖真实 IO / 真进程 / 真端口 / 真挂钟，旧称集成门控组）在 runtime 以文件级注解接入：测试文件首行 `/** @real-impl src/..., src/... */` 声明被测实现（runtime 相对路径）；`node scripts/gen-real-tests-map.mjs` 汇总生成 `docs/testing/real-tests-map.json`（SSOT），`node scripts/check-real-tests-map.mjs` 校验（路径存在 / import 图内 / 隔离层反向覆盖 / 正向发现漏注解 / map 缺失 fail-fast / map 过期双向；动态 spawn 与隔离层无覆盖走脚本白名单）。正向发现漏注解三来源 = 含集成门控字符串 / 在 integration-fs-pool 列表内 / 命中静态真实 IO 信号（fs 写系 API、child_process spawn/execFile、net/http listen；vi.mock 形态与只读导入除外）——命中且无注解且不在池即红，报错附「import 闭包 ∩ 隔离层实现」候选 impl 可直接粘成注解（误报走 `STATIC_IO_WHITELIST` 逐条豁免）。`packages/runtime/vitest.config.ts` 据 map 将真测文件从默认档 main exclude，`pnpm test` 默认不收集真测文件。

- **按 diff 选跑**：`node scripts/select-real-tests.mjs --base <ref>` 输出应跑真测清单（changed ∩ 实现 + 反向 import 闭包；ports/interfaces/vitest.config/test-guard/shared 变更兜底全选）。PR CI 由 `Select real tests (PR diff)` 步按 base 计算，写入 `TAIJI_TEST_INTEGRATION=1` + `TAIJI_REAL_TESTS_FILES` 选跑；`main` push 由 `test-runtime-real-fallback` job 全量兜底。
- **全量真测**：`pnpm test:real`（runtime：`TAIJI_TEST_INTEGRATION=1 TAIJI_REAL_TESTS_ALL=1 TAIJI_SKIP_REAL_PI=1 node packages/runtime/scripts/vitest-run.mjs`）。
- **混合文件拆分**：默认档 mock 用例与 gated 真测同文件时，必须拆出 `*.real.test.ts` 并各自注解；真测文件默认不收集，不再依赖文件内 `describe.skipIf` 跳过（同文件内小段用例级门控保留用于过渡）。
- **变更义务**：新增真测 / 修改真实现后必须重生成 map 并过 check；pre-commit 已接入（staged 命中 runtime 测试 / config / 真测脚本 / map 时运行 check；改动 runtime 生产源码打印选择器提示）。

### 新写测试判据（单测层只测逻辑、高负载下也极快）

> 原则（2026-10 用户裁决）：单元测试只测逻辑正确性，不保证性能；单测应尽量简单、耗时应极短；哪怕高负载下一个 case 也应极快。任何新用例落单测层前先过三档判据；过不了的按四通道处置。本节是判据的长期权威落点；写法级反例与整治史 git 可追溯，不再另设清单文档。

**三档判据**：

| 档 | 形态 | 判定 |
|----|------|------|
| ① | 同步逻辑（函数进、返回值出） | 合格——单测常态 |
| ② | 异步但有确定性完成信号（promise / 回调 / 事件） | 合格——await 该信号等价于同步语义 |
| ③ | 跨进程 / OS / 渲染调度的事实（进程存亡、磁盘吞吐、watcher 触发次数、模块图装载成本） | 不合格——没有「完成」信号可等，只能设窗口观测，窗口在任何负载下都可能被拉长。改写法变回纯逻辑，或移出单测层 |

**极端形态类型码**（自查速查；下述机器防线兜其中可静态判定者）：`a` 真实批量 fs 操作 · `b` 真子进程 spawn · `c` 显式长等待 ≥1000ms · `d` 大数据量（≥1000 条 / ≥100KB fixture）· `e` 测试内跑编译器 / 外部命令 · `f` 显式 timeout ≥5000ms · `g` 性能断言（时延 / 吞吐水位）· `h` 重组件 mount（首条秒级以上）· `i` 真实时间窗口 / 触发次数断言。

**四条处置通道**：

| 通道 | 手法 | 适用 |
|------|------|------|
| 确定性同步化 | 时间参数注入 0 + mock 探测；fake timers 驱动确定性触发；计数断言改状态量断言；进程 / fs 换注入桩 | `i` 类与可桩化的 `b`/`c` 类——保留逻辑覆盖、负载无关 |
| 缩数据量 | fixture 减半；上限参数化注入（如 5000→50 后用 49-51 覆盖同边界族）；重组件首载移文件级 beforeAll 预热共享 | `d`/`h` 类 |
| 移 CI-only / 拆分层 | 真进程 / 真 IO 用例挂 [集成测试门控](#集成测试门控约定taiji_test_integration)（用例级 skipIf 或文件级集成组）；性能水位断言移门控组 | 第③档全部 |
| 删冗余 | 与既有机器检查 / pre-commit 同源重复的用例删除（先核实承载方并留证据） | `e` 类整包 lint / tsc 冒烟等 |

**反模式**：抬 timeout / 抬阈值换绿灯是掩盖问题不是解法——预算膨胀是负载症状的止痛药，发现即修根因（确定性化或挂门控）；`vi.waitFor` 真实轮询、自制 sleep 轮询是调度时序未确定的症状，改确定性 flush（微任务清空是事件循环构造性保证，参照「异步等待写法」节）。

**机器防线**（新增测试的极端形态在提交与 CI 两级被拦，判断不留给人）：
- pre-commit `.githooks/check-test-extremes.mjs`：staged 测试文件命中「真子进程调用但未挂门控 / 显式 timeout ≥5s / waitFor 显式 timeout ≥1s / performance.now 断言」任一信号即红；合法例外（锁语义需真实 pid 判定、检查器黑盒自测等）登记在该脚本的 EXEMPT 表，逐条附理由。
- 慢用例门禁 `scripts/check-slow-tests.mjs`（提交与 CI 两级）：CI 侧各 test job 在测试步骤后解析 junit（`test-results/vitest-junit.xml` 每次运行自动落盘），默认组任一用例 >2s 即红——e2e-map `E2E-INTEG-*` 规则登记的门控资产文件豁免（其耗时属集成组语义）；pre-commit 侧 `--if-fresh`（2f-6）只查本次 staged 测试文件所属包、且 junit 新鲜（mtime ≥ staged 文件，即改完真跑过）的包，junit 缺失或陈旧的包黄字跳过不拦。本地对账入口：`node scripts/check-slow-tests.mjs`（扫当前已落盘的全部 junit）。
- 挂载文件域登记提示 `scripts/check-domain-map.mjs` 检查项 7（warn 级）：staged 新增 .test.ts 含挂载特征且未登记 domain-map 时提示自查——静态特征区分不了重型（须登记走域触发档）与轻量（合法留默认档，存量数百个），故只提示不拦。重型实测判据以 `domain-map.json meta.criterion` 为准（单用例 ≥300ms 或文件级 tests 段 ≥1s）；慢用例门禁的 >2s 是更靠后的结果红灯，不是重型迁入的唯一阈值。
- 跨 realm 判型 `.githooks/check-realm-type-checks.mjs`（pre-commit，无独立 SKIP 开关）：`packages/renderer/src` 与 `packages/ui/src` 的源码与测试对 `ArrayBuffer` / TypedArray 族 / `File` / `Blob` / `ImageData` / `MessagePort` / `ReadableStream` 等跨 realm 敏感类型写 `instanceof` 即红——vmThreads 池每文件新 realm，宿主侧产物（happy-dom FileReader 等）对 VM 内建类 `instanceof` 恒 false；改法 = `Object.prototype.toString` 判型。realm 三规则（判型 / Window 只读访问器用 `vi.stubGlobal` / `structuredClone` 载荷物化）见 [实操手册「vm 池（vmThreads）与 realm 规则」节](testing/test-duration-optimization.md)，新写 renderer / ui 测试前必读。

**派发纪律**：向 subagent 派发涉及写测试的任务时，提示词必须附带本节三档判据与门控写法要点（或直接指路本节），防新用例把极端形态带回单测层——项目 AGENTS.md 测试节已登记此要求。

**登记义务导航（新增 / 修改测试文件时逐行对照，漏登即检查红灯或回归漏跑）**：

| 登记处 | 什么文件必须登 | 漏登后果 | 机器检查 |
|--------|--------------|---------|---------|
| `docs/testing/domain-slices/` 域 JSON | **全部**测试文件（唯一 owner 域，按被测模块消费方证据归属，禁文件名启发式） | 日常档按域分流漏跑该文件；未覆盖文件检查红灯 | `select-affected-domain --staged`（pre-commit 无条件拦新增文件漏登记）+ `scripts/check-domain-slices.mjs` |
| `docs/testing/domain-map.json` | 挂载渲染重型文件（挂载业务组件树，且满足 `meta.criterion`：单用例 ≥300ms 或文件级 tests 段 ≥1s） | 文件落默认档拖慢全量档 | `scripts/check-domain-map.mjs`（登记质量 + 新增挂载文件提示）；`scripts/check-slow-tests.mjs`（CI >2s 最终红灯）。轻量挂载文件合法留默认档，静态特征区分不了轻重，勿反向硬卡 |
| `docs/testing/e2e-map.json` | 门控 / live / E2E 档资产（集成门控文件、真机验收用例、updater E2E 段等） | 触发式回归（select-affected-e2e）漏跑该资产 | `select-affected-e2e --check` + `scripts/validate-e2e-map.mjs` |
| 所在包 `vitest.config.ts` 门控表 | 文件级集成组成员（INTEGRATION_TESTS）与门控关闭仍需收集的载体（INTEGRATION_UNGATED_CARRIERS）；real-pi 组成员（REAL_PI_TESTS） | 门控关闭时非门控用例静默不收集；或同一文件双执行 | `scripts/check-integration-carriers.mjs` + `scripts/check-vitest-guard.mjs` |
| `docs/testing/zero-mock-pool.json` | 可选提速：已接线包的零特征新文件（`--update` 入池） | 已接线五包：新测试掉回隔离池丢提速（G7 红，提示 `--update` + 两轮动态验证）；runtime / renderer 未接线包仅 warn | `scripts/check-zero-mock-pool.mjs` G7 |
| `.githooks/` 各 EXEMPT 表 | 极端形态合法例外（锁语义需真实 pid、检查器黑盒自测等少数） | `check-test-extremes.mjs` pre-commit 红灯 | `.githooks/check-test-extremes.mjs` |
| `.githooks/check-realm-type-checks.mjs` 的 `ALLOWLIST` | renderer / ui 源码与测试中确需对跨 realm 敏感类型 `instanceof` 的位置（逐条附理由） | pre-commit 红灯（vmThreads 池下该判定恒 false） | `.githooks/check-realm-type-checks.mjs` |

修改既有测试文件同样过此表：把 mock / 门控特征引入零特征池内文件 = G3/G4 红灯，须先移出池；把挂载文件改重 = CI 慢用例门禁红灯，须登记 domain-map；文件改名 / 移动须同步全部登记处与 e2e-map 资产路径（全表磁盘校验拦悬空引用）。

## 3. 三视角模型 + 渲染 gate DoD [HISTORICAL — 2026-06-27「新建任务」事故]

> **事故**：「新建任务」77 单测 + 24 集成全绿、tsc EXIT 0、verdict pass，用户手动打开却发现 Landing 态根本没有 composer 输入区——阻塞级 bug。根因：测试只做了构建者（白盒）视角，缺使用者/观察者两个视角。

| 视角 | 内涵 | 防护 |
|------|------|------|
| 构建者（白盒） | 状态机/API 契约/内部状态断言 | 已有 |
| **使用者（黑盒）** | 用户能否完成目标（DOM 可见断言） | **[MANDATORY] 补齐** |
| **观察者（形态）** | 渲染长什么样（首屏冒烟） | **[MANDATORY] 补齐** |

**四条 MANDATORY 规则**（SSOT = 本文 §3 三视角纪律 + 项目 AGENTS.md 测试节）：

1. 每条集成/E2E 用例至少一个用户可见断言（`wrapper.find().exists()`/`.text()`/`.html()`）。纯内部断言（`state.value`、`toHaveBeenCalled`）不计 DoD
2. 集成/E2E 必须mount test-strategy 指定的组件树入口（如 `Panel`），禁止悄悄换更小被测对象。入口无法 mount 时显式说明并降级入口
3. E2E 用户旅程步骤不可降级，每步必须有 DOM 断言。无法自动化的步标 `[需手工]` + 占位断言，**不得删除步骤**
4. **渲染 gate DoD**：mount 功能顶层容器，断言 spec 结构章节列出的每个「结构元素」对应 DOM 节点存在。**spec 结构条目 = 渲染断言清单**

**首屏冒烟模板**（每功能必含 1 条）——观察者视角的操作化定义：mount 功能顶层容器，断言该页面 spec 结构章节列出的「关键交互元素」对应 `[data-testid]` 节点存在于 DOM：

```typescript
// 通用模板：把 <KEY_TESTIDS> 换成该页面的关键交互元素 testid 清单
it('首屏渲染：<页面> DOM 含关键交互元素', () => {
  const wrapper = mount(<顶层容器>, { props: { /* 必要 props */ } })
  for (const testid of <KEY_TESTIDS>) {
    expect(wrapper.find(`[data-testid="${testid}"]`).exists()).toBe(true)
  }
})
```

**核心页面首屏冒烟 testid 清单**（新功能按所属页面补齐对应 testid 断言）：

| 页面/区域 | 顶层容器 | 关键交互 testid（至少断言这些存在）|
|-----------|---------|----------------------------------|
| Landing 态（无 session）| `Panel`（`sessionId:null`）| `composer-box` / `chip-directory` |
| 激活 session 后 | `Panel`（激活态）| `composer-box` / `turn-*` |
| 侧边栏 | `Sidebar` / `SessionItem` | `session-agent-badge`（agent-spawned AI 标记）/ `session-view-parent-item`（查看父 session 菜单项） |
| 文件树 | `FileTree` | 无生产 testid 实现（`file-tree` / `tree-node` 均零命中，随 renderer 重写重建） |
| 搜索浮层 | `SearchModal` | `search-input`（`SearchModal.vue` 实有；容器级 `search-modal` 无实现，随 renderer 重写重建） |
| Composer slash 浮层 | `Composer` | `composer-box` |
| Settings · 用量 | `UsagePage` | `usage-ledger` / `usage-metric-toggle` / `usage-range-toggle` / `usage-empty-state` / `usage-error-state` |

> 注：`composer-input` 是 CSS class（`ComposerInput.vue`）非 testid，composer 断言用 `composer-box`；`message-list` testid 不存在（对话流容器锚点用 `turn-*`）。
>
> spec 结构条目 = 渲染断言清单（规则#4）。每功能集成/E2E 必含 1 条首屏冒烟，覆盖该页面的关键 testid，防止「测试全绿但功能不可用」。
>
> 三视角缺一不可。任一缺失即重蹈「测试全绿但功能不可用」。

## 视觉回归测试（v6 重构期三层互补方案）

> v6 UI 重构的核心质量保障。三层覆盖不同失效模式，互补非替代。S2（visual-regression-baseline slice）交付。`[from: v6-ui-refactor-test-infra S2-W1/W2/W3]`

### A 层：token 落地断言（契约级，CI 内）

- **双轨互补**：(1) **vitest 契约层** `packages/renderer/src/__tests__/v6-visual/tokens.test.ts`（happy-dom 注入等价 CSS，断言 class→`var()` 消费）；(2) **chromium 真实层** `scripts/token-consume-check.mjs`（spawn vite 加载真实 JIT CSS，端到端验证 computed style）
- vitest 轻量快（CI 内跑），chromium 保真（本地/定期跑）。tailwind.config 改映射时 vitest 契约层不跟随（注入等价 CSS），chromium 层跟随——两者覆盖不同失效模式
- **方法论 [from S2-W1]**：涉及 CSS 断言时**先探测 happy-dom 实际能力再选层**。happy-dom 的 CSS 能力比业界传言强（能解析注入 `<style>` 的 class→`var()` 消费），不盲信「happy-dom 不支持」——探测驱动决策（探测用例推翻预设）避免浪费可行路径

### B 层：minimax-m3 VLM 语义对齐（半自动，非 CI gate）

- **机制**：`scripts/visual-capture.mjs` 截目标页面 PNG → 主 agent 用 `subagent` 工具派发 `minimax-token-plan-router/minimax-m3` VLM，对照 `docs/DESIGN.md` 文字描述逐区域检查 → 返回结构化 JSON（regions/verdict/meta）
- **派发模板 SSOT**：[docs/testing/visual/vlm-prompt-template.md](docs/testing/visual/vlm-prompt-template.md) ——minimax-m3 VLM 视觉验证标准化派发模板（三段式 task：背景/目标/验收标准 + 内嵌 JSON schema + 自检检查点。VLM 一次返回合规 JSON 无需人工修正）
- **定位**：半自动形态，重构期 agent/人触发的验收工具链。失败不阻塞，降级人工肉眼对照。**非 CI gate**（成本 + 非确定性）。建的是机制+模板+首例，非可执行断言

### C 层：Playwright 像素 diff（CI 内，形态级）

- **机制**：`playwright.config.ts` 的 `visual-chromium` project（testMatch `visual/**`）+ `e2e/visual/` spec + `e2e/visual-baselines/` baseline 快照（**git tracked**，CI/他人 clone 后无 baseline 则 diff 无意义）
- **字体固定（2026-10-12）**：visual 层渲染字体 = bundled webfont（`e2e/visual/fixtures/visual-server.ts` 注入 @fontsource-variable/noto-sans-sc 可变字重单源 + `--font-sans` 变量覆盖 + route 本地供给，截图前 `fontsReady` 统一等待）——本机与 runner 渲染同源，本地重录即权威；字体族/包版本变更须全量重录基线一次。实现锚点 = e2e/visual/fixtures/visual-server.ts
- **槽位机制不改变像素输入（2026-11-04，font-system 实测）**：字体终值变量改为「用户槽位 + 构建期栈」两层形态后（`--font-sans: var(--font-ui, …), …`），visual fixture 以 `html:root`（选择器特异性 0,1,1）直写完整 `--font-sans` 栈，高于 `:root` 声明（0,1,0）故**构造性胜出**——像素输入与改动前完全一致，实测 `npx playwright test --project=visual-chromium` 零漂移、无需重录。后续若改动 fixture 覆盖方式（不再直写完整栈而依赖 `var()` 回落），则必须重录。
- **双 project 隔离**：electron 行为 mock 层（testIgnore `visual/**`）/ visual-chromium 像素对比层（testMatch `visual/**`）互斥，`npx playwright test e2e/visual` 自动只跑像素对比层
- **阈值**：`maxDiffPixelRatio: 0.01`（容忍字体抗锯齿/caret 闪烁 flaky，抓真回归）+ `caret:'hide'`
- **方法论 [from S2-W3]**：(1) `snapshotDir`/`snapshotPathTemplate` 是 TestProject **直接属性**（与 name/testMatch 同级），不是 `use` 属性——放 project.use 里静默不生效；(2) `toHaveScreenshot(name)` 的 name 必须带 `.png` 扩展名；(3) baseline 必须 git tracked

> **三层选用**：CI 内跑 A（vitest 契约）+ C（像素 diff）；B（VLM）重构期手动触发做语义对齐验收。A 抓 token 未落地（颜色/间距错乱），B 抓语义不符（如选中态二分规则 D8），C 抓可见像素级回归。基线条目见下方回归基线表。

## 4. 回归基线用例（破坏即事故）

| 基线 | 描述 | 来源事故 | 守护测试 |
|------|------|---------|---------|
| **slash 命令契约** | 输入 `/` → 浮层弹出 → 选中 → chip 插入；session.commands 时序竞争修复 | `2026-06-28-lite-slash-command-fix`（broadcast 早于订阅丢失） | `packages/renderer/src/__tests__/wave3/happy-dom-10-composables-panel-pure-bundle-usesidebar-bootstrap.test.ts`（U1-U3，2026-10 自 useSidebar-get-commands.test.ts 并入）+ `landing-precreate-session.test.ts`（U4/U5）+ `composer-slash-trigger.test.ts`（U1-U10） |
| **Session 隔离** | 三层隔离（store 分区/useChat 路由/PaneSessionView 过滤）+ 无 sessionId 消息丢弃 + sendError 带 sessionId | AGENTS.md 关键规则 #7 | 各 domain/store 单测 |
| **渲染 gate** | mount 顶层容器断言结构元素 DOM 存在（防「测试全绿功能不可用」） | 2026-06-27 事故 | 每功能首屏冒烟用例 |
| **错误状态重置** | 错误路径必须收敛生成状态（否则 UI 卡死）：现行单一入口 = finalizeSession + clearPendingSend / markSessionError（`streamingMessage` 实体已消亡；UI 活跃态 SSOT = isActive = pendingSend ∨ isGenerating，derive-status.ts W1） | AGENTS.md 关键规则 #3 | useChat 错误路径测试 |
| **emit 单 payload** | emit 不传多参数 | AGENTS.md 关键规则 #1 | - |
| **runtime broadcast 时序** | session 级 broadcast 早于 renderer 订阅会丢消息；切换/创建 session 后需立即消费的状态必须主动拉取（`session.getCommands` RPC） | `2026-06-28-lite-slash-command-fix` | U1-U3 + U4/U5（见上） |
| **搜索查询乱序检查** | useSearch.query 内 loadSeq 自增序列号，await 后 `seq !== loadSeq` 丢弃旧响应；快速连续查询时旧响应晚到不得覆盖新结果（数据错乱=事故） | NFR S-8 `[from: 2026-06-30-search-modal §execution T1.12]` | `packages/core/src/domain/new-task-search/__tests__/port.test.ts`（TC-2 loadSeq 乱序检查，原 T1.12）+ `packages/core/src/domain/new-task-search/__tests__/file-match.test.ts`（TC-9c~9k file 匹配分级，原 T3.10）|
| **搜索 slash 命令注入链路** | SearchModal 点击 slash 命令 → commandStore.pendingSlash 一次性通道 → Composer watch 消费 → insertSlashChip 注入 chip。watch 非 immediate（防残留误注入）+ sessionId 过滤（split 不串台）+ 先注入后清除（防读到 null）。commandKind 区分 slash/app（pi 命令名无 / 前缀，不可靠 title 猜测） | `2026-07-01-search-slash-injection`（injectSlash 回调断链 + commandKind 误判） `[from: 2026-07-01-search-slash-injection §plan]` | `src/__tests__/panel/composer-bar-density-wiring.test.ts`（U12-U16,U18，仍在 renderer）+ `packages/core/src/domain/new-task-search/__tests__/port.test.ts`（TC-8 commandKind 分发 / pendingSlash 注入，原 U7-U11）+ `packages/core/src/domain/new-task-search/__tests__/port.test.ts`（TC-5 pendingSlash 一次性通道，原 U1-U4）|
| **切模型后思考等级自动重置** | A 模型(high-max, level=xhigh) 切到 B 模型(on-off: off/high)，xhigh 不在 on-off 可用档 → 自动重置为 high。landing 态(localThinkingLevel=undefined) 切模型 → immediate watch 设最高可用档。on-off 模式 popover 显示「关」「开」而非「关」「高」。破坏=用户看到错误的思考等级/不可用档位被选中 | NFR S-9/S-10/S-11；`[from: 2026-07-02-thinking-level-and-model-select §execution]` | `packages/renderer/src/__tests__/wave3/node-49-composer-density-use-fork-branch-notify.test.ts`（thinking-levels 节，19 用例：resolveAvailableLevels key-based）（原 src/__tests__/composables/use-thinking-level-sync.test.ts 已随 sync 逻辑迁 core（`packages/core/src/domain/composer/thinking-level-sync.ts`）删除，等价基线待 core 侧重建）|
| **store 必须走 @/api 门面（mock 数据流不断裂）** | 所有 renderer store 访问外部域必须 `import { xxx } from '@/api'`（门面），禁止直接 `import from '@/api/domains/xxx'`。绕门面→ mock 模式下走 real domain transport，而 mock-ws 只处理 ping→pong 不回业务 reply → Promise 永挂 → records 恒空。破坏=E2E mock 层数据全空，UI 测试假绿（空态本就期望空）。对比：useSidebar 走门面所以 mock 生效 | `2026-07-03-recent-workspaces`（workspaceStore 绕门面致 mockApi.workspace 死代码）`[from: 2026-07-03-recent-workspaces §execution]` | `e2e/workspace.spec.ts` T4.1（records 非 0 断言）+ `workspace-store.test.ts` vi.mock('@/api') |
| **real E2E fixture（real runtime + pi spawn，create session 无 LLM 依赖）** | real 模式 E2E 不设 TAIJI_MOCK（启动 runtime）+ real renderer bundle（VITE_MOCK=false build）。create session（session-lifecycle.create）的 record 是 create 同步收尾，**不调用 LLM**（LLM 调用在 sendPrompt）。real E2E 需预设 pi provider 配置（$dataDir/pi/agent/models.json + settings.json），dialog 走 WS 直连触发等效业务动作。mock/real E2E 分批 build（VITE_MOCK 构建期 define，bundle 输出冲突） | `2026-07-03-recent-workspaces`（T4.6 跨进程持久化 real E2E）`[from: 2026-07-03-recent-workspaces §execution T4.6]` | `e2e/workspace-real.spec.ts` + `e2e/fixtures/launch-app-real.ts` |
| **v6 token 落地断言（A 层）** | design-tokens 原子值在组件层正确消费（class→`var()`），双轨验证：vitest 契约（注入等价 CSS 断言消费）+ chromium 真实（加载 JIT CSS 验 computed style）。破坏=token 未落地致颜色/间距/圆角错乱 | `v6-ui-refactor-test-infra S2-W1`（happy-dom `var()` 能力探测推翻预设）`[from: S2-W1]` | `packages/renderer/src/__tests__/v6-visual/tokens.test.ts` + `scripts/token-consume-check.mjs` |
| **v6 像素 diff baseline（C 层）** | `e2e/visual-baselines/` baseline 快照对照（**git tracked**），visual-chromium project + `maxDiffPixelRatio:0.01` + `caret:'hide'`。破坏=可见像素级回归（布局错位/元素消失） | `v6-ui-refactor-test-infra S2-W3`（snapshotDir 是 project 直接属性非 use）`[from: S2-W3]` | `e2e/visual/*.spec.ts` + `e2e/visual-baselines/` |
| **v6 选中态二分 D8（B 层 VLM）** | sidebar 选中项 bg-surface + 蓝字（D8 二分规则：列表项型），minimax-m3 VLM 对照 v6-master-spec 语义验证。破坏=选中态视觉不符 spec（选中项无背景/颜色错） | `v6-ui-refactor-test-infra S2-W2`（VLM 三段式 task 派发+schema 内嵌）`[from: S2-W2]` | `docs/testing/visual/vlm-prompt-template.md` + `.taiji-harness/visual/` |
| **插件系统非 mock 端到端** | 隔离 runtime（tsx 源码形态）+ 真实插件文件 + 真实 WS：sandbox 激活 / toggle 往返 / built-in 插件发现 / onBeforeSendMessage hook 真实执行。破坏=插件真实加载路径回归（mock 层不可见的 F1-F4 类 bug） | `2026-08 插件系统 F1-F4`（测试金字塔底部全 mock、真实加载路径零覆盖） | `scripts/verify-plugin-e2e.sh`（挂 `validate-runtime-bundle.sh` 第 7 步，pre-commit 于 runtime src 变更触发）+ `packages/runtime/src/services/plugin-service/__tests__/plugin.part13.real.test.ts` TC-1-09/10/11（built-in 扫描两形态）；手册 [docs/testing/03-runtime-extensions.md](docs/testing/03-runtime-extensions.md) §3（插件系统非 mock E2E） |
| **流式 block 双轴尾部追踪 + 折叠头截短** | thinking 折叠预览/tool 折叠头在 streaming/running 中渲染尾部行窗口且 scrollLeft 钉右（`scrollLeft >= scrollWidth - clientWidth - 1`）、完成态回落静态摘要；折叠头路径 `…/末两段` 截短但展开态/copy 全量；preview 行高恒定（virtua 高度断言依赖）。破坏=流式预览死在开头/折叠头丢命令可见性/虚拟列表行高抖动 | `cw-2026-08-25-chat-visual-font-optimize`（实测发现：pi bash 部分输出无流式增量广播，tool 接入点按预案降级静态 argPath，thinking 链路钉尾 3/3）`[from: chat-visual-font-optimize (cw-2026-08-25) §D4]` | `packages/ui/src/features/chat/composables/__tests__/useTailScroll.test.ts`（9 用例：钉右/translateY/降级/未挂载）+ `packages/ui/src/features/chat/__tests__/block-suite.test.ts`（双态 DOM 断言）+ `markdown-extras.test.ts`（shortenForHeader/tailLines 规则） |
| **等价性测试双轨** | live ≡ reload / broadcast ≡ get_state / 混沌注入收敛等不变量断言。CI 与 PR/merge 门禁只跑凭证无关子集（mock RPC / fixture 重放，`TAIJI_SKIP_REAL_PI=1` 双侧显式声明），真实 LLM turn 用例在开发阶段按改动范围跑（详见下方「等价性测试双轨」小节） | `2026-08-19 data-source-governance P1-P4` goal-audit 问题 1（CI 无 pi 凭证，push 后 test-runtime 预期红） | `packages/runtime/src/__tests__/equivalence/` 13 文件（skip 机制 SSOT = `real-pi-gate.ts` `REAL_PI_READY`，按需 import） |
| **pi 语义检查探针族** | 静态直读 pi dist 断言私有语义契约（pattern 引擎匹配规则 / reasoning 两级门控 / RPC 响应侧 / steer drain 窗 / settled 复位序 / entry→context 映射），pi 升级语义漂移即红；配套 `check-pi-semantics.mjs` 版本门禁（四包一致 + verifiedWith 比对）与 `diff-probe-thinking.mjs` 档位对账。破坏=pi bump 后语义假设批量过期无人知（登记≠防御：8-20 登记观察项 8-27 照样出事的实证） | `2026-08-27 事故对`（subagent 派发 429/gc + 思考等级自动变关）`[from: pi-boundary-reliability U7]` | `packages/runtime/src/infra/pi/__tests__/pi-semantics-*.test.ts`（6 文件，凭证无关 CI 可跑）+ `scripts/check-pi-semantics.mjs`（pre-commit + CI）+ `scripts/diff-probe-thinking.mjs` |
| **run/record 介质归位写侧** | 运行日志 唯一事实源 + 主 session 每实体注册/终态两条 v2 小条目：v1 全量快照写点（已删，回潮即红）、eventLog/displayItems 死字节载荷、事件文件（`.events`）白名单外直写、两族 entry 白名单外直写，任一出现即检查红；旧读者（runtime 两 extractor / 壳 loadAll / core rebuild / session-reader 锚链 / event-interpreter）对 v2 条目行为 = 版本门跳过或正确解析，零幻影零崩溃 | W1 介质归位（[ADR-0094](adr/decisions.md)；写侧检查断言随写点收敛更新） | `scripts/check-record-write-surface.mjs`（R1-R7，L1 pre-commit + CI invariants）+ `scripts/__tests__/check-record-write-surface.test.mjs`（检查规则回归）+ 版本门/条目契约测试族（`record-entry-collect.test.ts`、`subagent-store-rebuild-v-gate.test.ts`、`workflow-record-entry.test.ts`、session-reader 锚链测试、runtime `events-projection*.test.ts`） |
| **subagent 轮回执事实化与债权结清** | 轮成败判定锚定引擎收尾边沿事实（停因 stop/error/aborted + FailureCause 五维），轮回执只存事实不存推断（负面断言：无 `completed` 存储值 / 无 `schema_deterministic` 替换死因 / 无 `finished a round` 文案）；债权结清 SettlementReason 封闭五值 fail-visible（词表外解析缺省 unknown，fail-open 谎报成功废除）；run 终局吸收成员交付（partially_succeeded + failedMembers[].cause + partialMembers）；失联清点合并进 run 级 startup-sweep（manifest 快照判定 + pid 探活，无时间窗）；轮应答五分支文案与攒批窗删除后边沿即投（批形态保留边界：recover 重放 / collectRelease 直通 / compaction 唤醒）；三词表枚举完整性静态防线（词表漂移即红） | subagent-observability（[ADR-0158](adr/decisions.md)～[ADR-0163](adr/decisions.md)，2026-10-24 交付） | 词表锚 `packages/subagent-engine-sdk/src/__tests__/failure-cause-vocabulary.test.ts` + `packages/subagent-core/src/execution/domain/__tests__/subagent-types.test.ts` + `packages/subagent-core/src/shared/__tests__/run-vocabulary.test.ts`；判定链与回执 `packages/pi-subagent-cli` 判定断言族 + `record-store-round-idle-settle.test.ts` + `reducer-parity.test.ts`（error → turn_end 后 lastError 仍可读）；清点 `startup-sweep.test.ts`（record 半边 3 用例）+ `logger-quiet-suite.test.ts` 的 sweep-binding 来源节（lost 结清）；通知 `notifier-round-facts.test.ts`（五分支 + finished a round 回归锚）+ delivery-port 行为锁（边沿即投 / 批形态保留）；renderer 判据 `subagent-bucket.test.ts`（红点四形态）+ `state-tone-lock.test.ts` + wire 契约探针（LAST_ROUND_WIRE_CONTRACT） |
| **subagent/workflow 执行域行为基线** | 执行状态权威收归 runtime 后的行为锚：启动即可见（工具 accepted 后三入口同一 revision 可查，无「扩展 running、runtime 空列表」）、主 session JSONL 无新增执行生命周期条目（条目类型基线清单白名单 diff）、修订号门（拉取回执不覆盖新推送）、通知至少一次且结果工件独立可查 | subagent-workflow-capability-architecture（2026-10-31 登记计划基线；守护测试随交付波次 M1-M5 落地时建立，验收节点 A1-A16 见 impl-plan） | 计划锚：S2 白名单 diff 工具（M0 基线清单单源）+ verify-taiji `p0-subagent-workflow-dispatch.mjs`（工具入口派发、record/run 终态）与 `p0-session-persistence.mjs`（会话与执行状态恢复）——两剧本为仓库外技能资产（`~/.agents/skill-data/verify-taiji/`，L2 dev-flow 触发形态，不进 CI、不登记 e2e-map） |
| **sync-collect 探针（已退役，R3 归档）** | sync 批机制已随 collect 退役整体删除（2026-09-16）——探针的被测写点（flushBatch 时序、appendBatchFinalizedEntry、finalizeOrphanRecord merge、E1 判定）已不存在，v2/v3 不再可跑，e2e-map 登记已摘除。`scripts/probes/subagent-sync-collect/` 目录（18 文件，含 RESULTS.md 与 v1/v2/v3）已删除（2026-09-16 随 collect 退役清理，git 可追溯）；此处记录退役原因（禁止只删不记）。 | `collect 退役`（u8 文档同步）`[from: subagents-batch-tool-fanout P2.4]` | 探针目录已删除（git 可追溯） |

| **frontend-incremental T1 / T10 历史增量探针（已退役，R3 归档）** | T1 ADR 增量引用扫描与 T10 分支增量不变式扫描（含增量定时器/会话写面 diff）原以固定历史 commit 为基点扫描全仓新增行，却被登记为改动 `store.ts` 或探针自身时触发的 on-diff 规则——在含主干后续提交或 merge 兄弟分支的分支上必把他人代码误计为本分支新增而误红；文件已删除（git 可追溯）。通用防线由 `.githooks/check_pi_direct_write.py`（会话直写）、`E2E-INFLIGHTTIME-01`（时钟伪造禁令）与 `message-bus.test.ts`（DeltaBatchCoalescer per-client ack 单测）承接；`E2E-FINCR-01` 保留无缓存 truncate 与删除清单两项通用静态守卫。 |

### 等价性测试双轨（真实 LLM turn 基线：开发阶段按改动范围跑）[from: 2026-08-19 data-source-governance]

等价性测试族（`packages/runtime/src/__tests__/equivalence/`，G3 长期回归基线）按「是否发起真实 LLM 调用」分两组：

- **凭证无关子集（CI 覆盖）**：mock RPC 层 describe（`scalar-state-invalidation` / `usage-queue-commands-invalidation` 各自的「mock RPC 层」describe、`w10-usage-switchmodel-race` / `w12-owner-snapshot-publish` / `w18-record-entry-chaos` / `session-manager-e2e-fixture-unit`（探针基建纯单元：config 注册断言 + 行协议）整文件）——不 spawn pi、不发 LLM 请求，无条件执行；`thinking-level-effective-e2e` 整文件（faux-pi 子进程 = 真 spawn pi、LLM 层 faux 队列，TAIJI_TEST_INTEGRATION 门控）——pi 边界回执保险丝：reasoning:false 模型 set high → 断言回执=get_state=off，正常模型回执=请求值——「config ≡ pi effective」端到端检查。
- **完整基线（开发机跑）**：真实 pi 子进程 + 真实 LLM turn 用例（`live-reload` / `broadcast-getstate` / `chaos` / `pi-protocol-contract` / `session-manager-full-e2e`（agent-managed session 真 pi 全链路，integration-serial 串行槽独占）整文件，及 `scalar-state-invalidation` / `usage-queue-commands-invalidation` 的「真实 pi 子进程」describe）——依赖本机 pi 凭证（模型用 pi 配置中可用的快速模型，不指定具体型号）。**凭证属用户基础设施，不由 CI secrets 虚构注入**。

**何时跑（2026-09-15 e2e 执行准则修订，SSOT = AGENTS.md「测试」节）**：改动涉及 pi 协议链路（`event-adapter` / `message-converter` / `pi-protocol`）、entry reducer（core `apply-entry`）、replicated-states 失效收敛、或 equivalence 目录本身时，在**开发阶段**于开发机跑受影响子集（空载串行；清单由 tech-design 设计文档的 e2e 影响面评估圈定、dev-flow 验收计划表承接）。**PR / merge 门禁不跑 real-pi**：pr-cr-fix 阶段 3a（pr-pre-merge.sh `test:runtime` 步骤）显式设 `TAIJI_SKIP_REAL_PI=1` 只跑 单测层，与 CI 完全同口径——「real-pi 不由 CI/PR/merge 承接、只在开发阶段按改动范围执行」是显式分工策略而非环境巧合（2026-09-15 前：3a 不设 skip 全量承接，因全仓并发扫下真实 LLM 轮次越过事件预算的 send-queue-e2e 超时事故而修订）。real-pi 失败先读 junit failure 详情归因（seen types 区分「LLM 在推进但慢」与「真死锁」），禁止不归因直接重试；自动化回归长期方向 = e2e 逐步单测化。

> **faux 层豁免说明**：红线「PR / merge / CI 门禁一律不跑真实 LLM e2e」（SSOT = AGENTS.md「测试」节）不含 faux 层（L2.5，真 pi 进程 + faux LLM 演员）——faux 层凭证无关、零 token、可确定性复跑，断言口径与单测同级，CI 常规池已在跑（test-runtime job `TAIJI_SKIP_REAL_PI=1` 跑的等价性 单测层即凭证无关子集）。红线拦的是烧 token、依赖用户凭证、时长不可控的真实 LLM 轮次，faux 层不属此列。

**skip 机制（SSOT = `real-pi-gate.ts`，独立于 `pi-fixture.ts` 按需 import）**：模块顶层 `REAL_PI_READY`（binary `which pi` + 凭证三源探测：env `XIAOMI_TOKEN_PLAN_CN_API_KEY` / `<agentDir>/auth.json` stored 条目 / `models.json` providers apiKey，探测链对齐 pi AuthStorage 静态 source）。真实 LLM 用例一律 import real-pi-gate 并 `describe.skipIf(!REAL_PI_READY)` 包裹；skip 理由注入 describe 名 + 模块加载时 console.warn（双通道显式可见，不静默消失）。探测读本机真实 `~/.pi/agent` 凭证文件，故独立成模块：只有显式 import 它的加载链（REAL 层用例与 spawnPiFixture real 分支）才触发读取，faux 层（全部现役等价性用例）运行零真实凭证接触。

- CI（ci.yml test-runtime job）显式设 `TAIJI_SKIP_REAL_PI=1`：把「CI 只跑凭证无关子集」从隐式事实（CI 恰好无 `~/.pi`）变为显式声明，skip 理由直接指向本节。
- 本机模拟无凭证验证 skip 语义：`TAIJI_SKIP_REAL_PI=1 pnpm test:equivalence`（真实 LLM 用例 skip 且理由可见、mock 子集照跑）；去掉 env 即恢复全量。

## 5. mock 策略

- **唯一合法入口：`packages/core/src/transport/mock/` 层**（模拟 runtime WS 协议返回，经 `api/index.ts` 门面按 `VITE_MOCK` 切换接入——true 时直接 import `@taiji/core/transport/mock`，不走 transport）。验证：`docs/STANDARDS.md §8.1`
- **禁止**：组件内联硬编码 mock（`const MOCK=[...]`）、panel/composables/lib 静态 fixture、组件直接 import `@taiji/core/transport/mock`
- **测试 mock**：`vi.mock` api domain；复用 core mock 层的 events/fixtures（如 `run-send-stream.ts` 模拟流式 ServerMessage 序列、`mock-ws.ts` 模拟 WS 生命周期）
- **例外**：UI 固定枚举常量（如 thinking-levels 6 级）、`__tests__/` 测试 mock 不算违规
- **外部系统对接验证脚本**：独立 `verify-<system>.cjs`（放项目根或临时位置），先验证字段名/格式再编码,完成后移除

### vi.mock 注意事项

- **factory 不能引用外部变量**（hoisted）：用 `vi.hoisted()` 或在 factory 内 inline + `import { session as sessionMock } from '@/api'`
- **mock 整个 api 模块时记得 mock 所有被测路径用到的方法**（漏 mock 会 undefined 崩溃）
- **happy-dom 对 contenteditable/Selection/Range 支持有限**：测 contenteditable 组件用 textContent + querySelector + dispatch input event，不要依赖真实光标操作
- **DOMPurify 与 happy-dom 不兼容（nodeName 在元素子类而非 Node.prototype）**：DOMPurify 在 happy-dom 下全标签误拒（净化整体失真，且失真环境下既有断言可能假阴性通过）——markdown 渲染管线测试族（`markdown-sanitize.test.ts` 等触及 renderMarkdown/DOMPurify 的文件）已钉 `// @vitest-environment jsdom`（2026-09-19 markdown-html-sanitize-render U1 探针实证）；新增触及 DOMPurify 的测试文件照此办理

### mock 保真度登记（类型锚定 + override 生效侧，2026-09-17 G4）

门面三元（renderer `api/index.ts` 的 `isMock ? mockApi.x : realX`）两侧同构的保证方式：mock 域对象显式标注 real 域导出类型（`XDomain = typeof real 域模块`，定义与断言基建在 `packages/core/src/transport/mock/index.ts` 头部「[G4 类型锚定]」注释块），配 `AssertExact<DomainParamsExact<XDomain, typeof xImpl>>` 逐方法比较 `Parameters` 元组全等——real 域加参/删参/改参型时 mock 侧少参/多参/错型直接 tsc 编译失败（注解的可赋值性抓不到「少可选参」，元组 identity 断言补齐这一层）。

- **已类型锚定（13 域）**：session / chat / config / model / plugin / composer / workspace / quota / project / preset / btw / usage / update（btw-question M2-a 残留接线点②，M4-b 收尾同步；usage 随 [C3] settings transport 并入新增；update 随 unified-update-domain 新增——锚定与断言在独立 mock 文件 `packages/core/src/transport/mock/update.ts`（UpdateDomain + AssertExact<DomainParamsExact<...>> 同款双防线），`packages/core/src/transport/mock/index.ts` 只做门面 re-export，其头注清单同为 13 域口径）。锚定顺带修复并补齐的漂移：session.create 补 presetId/projectId/modelOverride/thinkingOverride、session.fork 补 modelOverride/thinkingOverride、session.handoff 补 options、session 补缺失成员 getSubagentEngineConfig / setSubagentDefaultEngine；config 补 retry 配置三成员（getRetryConfig / setRetryConfig / onRetryConfig）、scanSkills/scanAgents 补返回类型、discoverModels req 补 mode 字段、onAuth 系列 payload 改引 real 域类型别名；chat.compact 补 customInstructions 形参；plugin 补 approvePermissions/revokePermissions；composer.getMentionCandidates 对齐 real 已废弃语义（恒 `[]`）、getFileCandidates 补 sessionId 形参、补 getFileCandidatesByCwd stub。
- **override 生效侧（mock 可断言的最小派生视图，不追求全仿真）**：session.create/fork 的 presetId → `SessionSummary.launchPresetId`、projectId → `projectId`、modelOverride → `modelId`、thinkingOverride → `thinkingLevel`，落返回值与 `session.list()` 快照；fork 另落血缘键 `parentSession`（恒源 sessionId，FR-20 fallback 键形态）+ `forkEntryId`，projectId 继承父归属（与 real fork 同语义）。行为契约测试：`packages/core/src/transport/mock/__tests__/run-send-stream.test.ts`（create/fork override 生效侧用例）。
- **mock 不支持项（显式登记，非静默丢弃）**：session.handoff 的 options（modelOverride/thinkingOverride）——无 runtime HandoffService / handoff turn 可跑，stub resolve；chat.compact 的 customInstructions——无 pi 会话可挂指令；config retry 配置——get 恒 `configured:false`、不持久化、不广播；session.getSubagentEngineConfig 恒空清单（无 engines.json 基建）。
- **未锚定域及理由**：settings（[C3] 字段读写已补齐为内存态 fixture 全域——worktree / 自动重命名 / 智能上下文 21 个 get/set 回显 mock；因转发 extension.onExtensions 的宽类型偏差暂不能锚定，W08 收敛时一并锚定）／extension（onExtensions 宽类型为登记过的有意偏差，W08 收敛时一并锚定）／search（real 侧无单源 domain，编排归 useSearchModalDeps）／git、file（独立 mock 文件，待后续同法锚定）。

## 异步等待写法（防 CPU 并发时序偶发）

「sleep 固定毫秒后断言异步效果」（盲等）在 CPU 忙时事件循环延迟吃掉预留余量，断言在条件成立前执行——表现为「单跑绿、并发挂」的偶发假红。等待一律按下列优先级写；pre-commit 对 staged 测试文件机器拦截盲等形态（`.githooks/check-test-blind-wait.mjs`，无独立 SKIP 开关；豁免登记表 = 同文件 `BLIND_WAIT_EXEMPT`，逐条附理由，条件轮询 helper 的循环间隔属合法豁免形态）：

1. **有确定性信号 → 直接 await 信号**（首选）：事件回调、chokidar `ready`、对端回包、mock 调用、目标文件出现。信号到达即证明前置动作已完成，等待时长自适应。
2. **等条件成立 → `vi.waitFor(() => expect(条件)...)`**：条件成立即返回（默认 1000ms 超时），断言本身就是轮询条件，强度不稀释。负向断言（验证「未发生」）不能直接用——轮询第 1 次就通过会稀释观察窗，走第 3 条。
3. **负向断言（无完成信号）→ 分片采样**：多次 `sleep(<50ms)` 每片断言一次（如 8×10ms），总观察窗量级与原固定等待一致，每片让出事件循环，消除单点盲等形态。
4. **被测方内部 timer → `vi.useFakeTimers()` + `advanceTimersByTimeAsync`**：确定性推进不依赖真实时钟；`afterEach` 必须恢复。同步 `advanceTimersByTime` 仅在被测回调纯同步（无 promise 链）时可用——同步推进不 flush 微任务队列。

禁止：`sleep(N≥50)` 后直接断言；为修 flaky 加大 sleep 时长（掩盖非修复）；catch 首断言失败再重试的伪重试。

## 6. pre-commit hook

提交前自动跑（活钩子由 `.githooks/install-hooks.sh` 生成派发——完整检查清单与触发条件的权威源 = 该安装脚本的分段注释，本节只列代表性分层；测试域各检查的登记义务对照见「新写测试判据」节的登记义务导航）：
1. **前端 ESLint 检查**（含 taste 规则：no-magic-spacing / no-silent-catch 等）
2. **vue-tsc 类型检查**
3. **代码规范检查**（80+ 静态检查：分层 / 边界 / i18n / 路径白名单等，按 staged 路径触发）
4. **测试域检查**（2f 系）：测试盲等形态（见「异步等待写法」节）、极端形态（check-test-extremes）、域映射健康度 + 新增挂载文件登记提示（check-domain-map）、域切片健康度 + 新增文件归域门禁（无条件）、零特征池健康度（G1-G7）、慢用例本地门禁（check-slow-tests --if-fresh，junit 新鲜即查）、flake 卫生

taste/no-silent-catch 处理：纯 console.warn 仍报（要求传播/重抛）。项目惯例用 `// eslint-disable-next-line taste/no-silent-catch -- <理由>`（参考 runtime `fetchAndBroadcastCommands`、useSidebar/useNewTaskFlow 的 getCommands catch）。**改 catch 前先 `grep -rn "no-silent-catch"` 看现有写法**。

## 7. 覆盖率与 coverage gate

> S3-W1 交付 renderer coverage thresholds + CI 收集。`[from: v6-ui-refactor-test-infra S3-W1 coverage-thresholds]`
> **2026-08-20 重校准 [from: PR #185]**：该 PR 大量重构扩大全量分母，旧基线失效（全量实测跌破旧阈值，CI 必红），按同一方法论用新实测重新设阈。

**coverage gate（renderer，CI 内）**：`packages/renderer/vitest.config.ts` 的 `test.coverage` 块配 v8 provider + thresholds（任一指标 < 阈值则 vitest exit 非0，阻塞 CI）：

| 指标 | threshold | 基线实测（2026-08-20） | 余量（最紧标★）|
|------|-----------|---------|--------------|
| Lines | 68 | 70.57 | 2.57% |
| Statements | 66 | 68.38 | 2.38% ★ |
| Branches | 56 | 58.95 | 2.95% |
| Functions | 60 | 63.37 | 3.37% |

（旧基线 2026-06 S3-W1：thresholds 72/70/59/67，基线实测 Lines74.05/Stmts~74/Branch60.87/Funcs68.42——PR #185 重构扩大分母后作废）

- **方法论 [from S3-W1]**：**先测量后设阈**——thresholds 取基线 -2~3%（非卡死基线值），留 flake 缓冲同时保整体不退化底线。卡死基线 CI 偶发红，-2~3% 是平衡点。未来若 Statements/Lines 余量持续收窄（当前最紧），补测试提升覆盖率或评估调整 thresholds（保持基线-2~3% 原则并记录原因）
- **测量域 = 全量档**：阈值基线按全量档实测校准，`--coverage` 运行不套挂载渲染重型排除（vitest.config 按 `--coverage` CLI 标记整体退出 domain-map 排除表，排除清单仍单源 domain-map，不另抄清单）；日常档（`pnpm test`）与域触发档不跑插桩、不受影响。挂载排除文件若从 coverage 测量域缺席，实测会系统性低于全量基线、阈值必红——测量域与校准基线必须同域
- **CI 收集**：`.github/workflows/coverage.yml`（nightly + workflow_dispatch）跑 `--coverage` 并 upload `coverage-report` artifact（`if:always()` 失败也上传便于排查 gate 红，path `packages/renderer/coverage/`）。[HISTORICAL] 原设计把 `--coverage` 挂在 ci.yml renderer test 步骤，但 pnpm@10 `--` 透传使该 flag 自落地起从未生效（gate 实际从未执行过，阈值形同虚设）；2026-09-14 修复 flag 透传时迁至独立 nightly workflow——PR CI 不跑插桩（~2x 会把 renderer 推到 ~5min 关键路径），阈值防侵蚀由每日快照兜底
- **产物**：`packages/renderer/coverage/`（index.html + lcov.info + lcov-report/），已被 `.gitignore` 覆盖
- 通用原则：增量核心逻辑应 100%；全文件覆盖率含大量 pre-existing 代码偏低，**以增量覆盖率为准**（PR 期增量口径 SSOT = `.agents/skills/pr-cr-fix/SKILL.md` 阶段 1.6 coverage-gate：包级 ≥80% + 文件级门槛 ≥60%——单文件盲区不被包百分比稀释）
- 运行：`cd packages/renderer && npx vitest run --coverage`

## E2E CI（mock 层进 CI）

> S3-W2 交付 visual 层 job；2026-09-15 补行为 mock 层 P0 smoke job（e2e-behavior，L1 层接线）。`[from: v6-ui-refactor-test-infra S2-W2 e2e-ci]`

**ci.yml e2e-visual job**：CI 内跑 mock 层 visual-chromium project（`npx playwright test e2e/visual`），复用 lint job 成熟模式（checkout → pnpm/action-setup → setup-node → pnpm install，`fetch-depth:1`/node24/cache pnpm/`ELECTRON_SKIP_BINARY_DOWNLOAD:1` 全一致）。runner = `ubuntu-latest`（避开稀缺的 macos-latest arm64 排队池）+ `fonts-noto-cjk` 候补中文字体；跨环境字体漂移由 bundled webfont（`e2e/visual/fixtures/visual-server.ts`）与无平台后缀的 `snapshotPathTemplate` 保证，基线重录通道 `visual-baseline-recapture.yml` 同跑 `ubuntu-latest`。

**ci.yml e2e-behavior job**（2026-09-15）：CI 内跑 mock 层 electron-smoke project（`xvfb-run -a npx playwright test --project=electron-smoke`，10 条 `@p0-smoke` 用例，零 token / 零凭证 / 不 spawn pi；本地实测 30s、含 globalSetup 自动 build 38s）。runner = `ubuntu-latest` + `xvfb` + Chromium/Electron 运行依赖（`npx playwright install-deps chromium`），Linux 下 Electron 以 `--no-sandbox` 启动（`e2e/fixtures/launch-app.ts`，无用户命名空间沙箱的 CI runner 所需）。与 e2e-visual 的关键差异：① install **不设** `ELECTRON_SKIP_BINARY_DOWNLOAD`（`_electron.launch` 需要 node_modules/electron 真实二进制）；② **不设** `E2E_VISUAL_ONLY`（globalSetup 检出产物缺失时自动跑 build:e2e，VITE_E2E/VITE_MOCK env 由 globalSetup 内部注入）；③ 无需 `npx playwright install chromium`（Electron 自带 Chromium）。圈定 SSOT = `playwright.config.ts` electron-smoke project 的 grep 标签（`@p0-smoke`，子集关系非互斥子集）；用例名单见下方「e2e 资产归宿纪律」。

- **build gate 联动**：两个 E2E job（e2e-visual + e2e-behavior）都加入 reusable workflow（`build.yml`）的 needs 数组，任一质量 gate job 失败则 build 不触发（阻塞 release）
- **artifact 隔离**：upload-artifact name 用 `test-results-visual` / `test-results-behavior`（与 test job 的 `test-results` 区分，GitHub Actions artifact name 必须唯一）
- **方法论 [from S3-W2]**：(1) **CI job 复用成熟模式优于创新**（一致性>品味，reviewer 一眼读懂 job 结构降低配置错误率）；(2) testMatch 隔离是双 project 共存关键（路径参数 + project testMatch 双重过滤自动只跑像素对比层）；(3) CI 改动本地能验证 YAML 语法合法 + 配置字段正确 + 本地跑通复验，CI 环境特有行为（chromium 下载时长/字体渲染差异/并发额度/globalSetup build 超时）记录为 followup 待 push 后观察，不阻塞 wave 闭环

## e2e 资产归宿纪律（三态 R1/R2/R3，2026-09-15）

> 配套 e2e 测试四层定位框架：L1 CI 固定环节（每 PR，零 token）→ L2 开发阶段按改动范围（dev-flow，真实 LLM）→ L2.5 真 pi 进程 + faux LLM 凭证无关全链路（调研中）→ L3 触发式真实 LLM 回归（发布前 / pi bump）。三态纪律回答「每条 e2e 资产归哪一层、退役去哪」，与上文「E2E CI」章节（L1 落地形态）、§4「等价性测试双轨」（real-pi 分工）衔接；执行准则 SSOT 仍 = AGENTS.md「测试」节。

**每条 e2e 资产（spec / 用例 / 探针脚本）必居下列三态之一，禁止第四态「既不在任何固定环节跑、也不归档登记」**（挂空资产 = 悄悄烂掉，盘点时才发现）：

| 态 | 定义 | 归宿 | 登记义务 |
|----|------|------|---------|
| **R1 升级为 CI 固定环节 固定环节** | mock/fixture 化后零 token 零凭证可复跑，每 PR 跑 | CI job（如 e2e-behavior / e2e-visual / test-runtime 单测层） | 用例打 `@p0-smoke` 标签（行为 mock 层）或进 vitest 套件；名单随本章节登记 |
| **R2 保留为按改动范围触发的 e2e 子集** | 依赖真实进程 / 真实 LLM / 特定环境，CI 跑不了或不该跑 | dev-flow 验收计划（L2）/ 触发式回归（L3）/ L2.5 调研线 | **触发条件必填**（见下），登记进 `docs/testing/e2e-map.json`（机器登记 SSOT；结构校验 = `scripts/validate-e2e-map.mjs`，防漏门禁 = `scripts/select-affected-e2e.mjs --check`；本章节表格保留宿主叙述） |
| **R3 归档为文档** | 退役（守护对象已消亡 / 断言范围被更强资产覆盖 / 环境前提永久不可复现） | docs/testing/ 手册对应章节，注明退役原因 | spec 文件删除 + 手册记录「退役原因 + git 可追溯」；禁止只删不记 |

**仓库外 verify-taiji 剧本的归宿登记（2026-10-31）**：tech-design（subagent-workflow-capability-architecture §4 e2eImpact）登记的受影响测试资产中，verify-taiji `p0-subagent-workflow-dispatch.mjs` / `p0-session-persistence.mjs` 两剧本属仓库外技能资产（`~/.agents/skill-data/verify-taiji/`，u-verify-assets territory）——按 R2/L2 形态归宿（dev-flow 验收计划触发，真机 + 真实 LLM），不进 CI、不登记 e2e-map.json（机器登记 SSOT 只覆盖仓内资产）；真机验收轨（S1-S16）随执行域波次重验。

**仓库外 verify-taiji 剧本的归宿登记（2026-11-01，async-compaction）**：tech-design（async-compaction §4.3 e2eImpact）的验收剧本 `async-compaction-background.mjs` 属仓库外技能资产（workspace 级 `.agents/skills/verify-taiji/scenarios/`，worktree 内 `.agents` 为 symlink 出仓）——按 R2 形态归宿（dev-flow 验收触发：`extensions/universal/smart-context/**` 改动或 pi bump 后重跑），mock-http 通道零真实凭证依赖；单剧本承载 V1-V6（42 断言），V7 由扩展单测承载（tool.test 双分支，随 CI vitest 跑），V8 为 verify-taiji inspect 实跑检查（live 分界行已实时化，ADR-0182 闭环登记）；不进 CI、不登记 e2e-map.json（机器登记 SSOT 只覆盖仓内资产，同 2026-10-31 款纪律）；覆盖明细与 notProvable 清单见 verify-taiji `capabilities/P0-P1-COVERAGE.md` §十。

**触发条件必填原则**：R2 资产必须写明「什么改动触发重跑」——可判定的条件（改动路径 glob / 事件如 pi bump / release，条件可判定、路径可 grep）。tech-design 设计文档的「e2e 影响面评估」据此圈定子集，dev-flow 验收计划表承接。写法参考：`docs/testing/e2e-map.json` 的 E2E-BATCH-01（现行 R2：scope = 路径 glob 集合 + trigger = on-diff）；trigger 的事件形态参考 E2E-BATCH-02（R3 人工验收，trigger = on-pi-bump 表达重验时机信号）。

> **术语桥接（与逐用例处置标签的编号区分）**：本节三态 R1/R2/R3 是**资产生命周期归宿**；R2（按改动范围触发）资产进一步标注执行层——L2 真实 LLM（dev-flow）/ L2.5 faux 层（真 pi + 假 LLM，凭证无关）/ L3 触发式（发布前、pi bump）。并行调研使用的 R1-R5 是**逐用例处置标签**（R1 升级单测 / R2 翻 faux 层 / R3 保留真实 LLM / R4 触发式 / R5 归档），编号撞名但语义不同，阅读时按上下文区分。逐用例的处置判定与触发条件机器登记已落地（2026-09-16）：**SSOT = `docs/testing/e2e-map.json`**（全部 e2e 资产的触发范围/层级/运行命令/触发器登记），消费与检查脚本 = `scripts/select-affected-e2e.mjs`（--base 按 diff 选受影响 rules / --release 选发布与 pi-bump 面 / --layer 过滤 / --check 防漏登记门禁）与 `scripts/validate-e2e-map.mjs`（结构 + asset 磁盘存在校验）；文档此处只定纪律，下方表格为 2026-09-15 行为 mock 层初判登记（逐例权威以 e2e-map.json 为准）。

### 行为 mock 层 mock spec 归宿标注（2026-09-15 初判）

9 个 mock spec / 47 用例（2026-09-15 腐烂清理后：44 可跑绿 / 1 fixme 待修；同批 8 条腐烂中 7 条已退役删除——R3，1 条 SM-E2E-6 查证为真回归 fixme 保留，处置见各行登记。47 与逐例明细为 2026-09-15 时点登记；2026-11-02 tray-panel-interact M2 后 workflow-sidebar-sync.spec.ts 随入口链迁移删除、其 3 条断言迁真实进程层 tray-entry-real.spec.ts——见下方真实进程层小节，磁盘现存 44 个 test 声明，grep 粗核口径）。smoke 子集成员（10 条 `@p0-smoke`，目标 P0 面：布局 / 对话流渲染布局 / session 切换与隔离 / 首条消息流 / composer slash / 侧栏文件树 / 失败路径入口 / 升级残留清理）标 R1；其余 R2 初判如下（触发条件 = 改动这些路径时在 dev-flow 验收阶段跑对应 spec）：

> **容量状态（2026-09-20）**：smoke 现 10 条 = 规则 2「目标 5-10 条」的上限。后续新 P0 面成员进 smoke 前，须先按规则 2 评估挤掉低价值现存成员（降级回 R2），防止每 PR 关键路径继续膨胀。

| spec | 归宿 | 触发条件（R2 必填）/ 说明 |
|------|------|--------------------------|
| `v6-shell-baseline.spec.ts` | R1（3 条：TC-SHELL-LAYOUT / TC-SESSION-SWITCH / TC-MSGSTREAM-TURN）+ R2（TC-SIDEBAR-COLLAPSE） | R2 触发：改 `AppShell` / 侧栏折叠 chrome（AppNavControls / PanelHeader 折叠按钮）时跑 |
| `state-tearing.spec.ts` | R1（2 条：ST-1 / ST-5）+ R2（harness smoke / ST-2 / ST-3 / ST-6） | R2 触发：改 `useChat` / `derive-status`（isActive 状态机）/ steer 队列 / mock `run-send-stream.ts` 时跑 |
| `markdown-table-layout.spec.ts` | R1（1 条：对话流 markdown 表格列宽地板，@p0-smoke） | 布局断言（列宽 / 行数）jsdom 无 layout 引擎测不了，故落 L1 行为 mock 层；数据源 = mock 哨兵词 'md-table'（`run-send-stream.ts` TABLE_REPLY 复刻宽表）。改 `MarkdownRenderer.vue` / `UpdateButton.vue` 表格 CSS（4em 地板 / GitHub 四条滚动声明）或 mock `run-send-stream.ts` 时本用例即检查范围；列间配比（code 列占比）与 fixed+colgroup 升级为声明过的范围外项，不属本用例断言 |
| `composer.spec.ts` | R2（harness smoke / CF-1 / CF-4 / CF-5） | 触发：改 `Composer.vue` / `useCommandPopoverTrigger` / CommandPopover 时跑。CF-2 / CF-3 / CF-6 已退役 R3（2026-09-15 清理）：composer 符号体系已改为 **# session / $ file**（`ComposerInput.vue` onFileTrigger→session-trigger / onDollarFileTrigger→file-trigger），敲 `#auth` 期望文件候选的断言永挂；git 可追溯 |
| `search-modal.spec.ts` | R1（1 条：SM-E2E-7）+ R2（harness smoke / SM-E2E-1~5 / SM-E2E-8~10）+ **R2 fixme 待修**（SM-E2E-6） | R2 触发：改 SearchModal / `useSearch` / `commandStore`（pendingSlash 一次性通道）时跑。SM-E2E-6（2026-09-15 查证定性：**真回归**，fixme 保留）：confirm 文件项后浮层未关闭（`search-modal-root` 仍可见）——UI 意图明确是关闭（AC-6.7），根因 = `useSearchModalDeps.ts:62` fileRead 直连 core real file 域绕过 `@/api` 门面 isMock 切换，mock 层下 `file.read` RPC 挂 65s backstop；修复方向 = fileRead 改走 `@/api` 门面 |
| `file-tree.spec.ts` | R1（1 条：E2E-1）+ R2（其余 9 条） | R2 触发：改 `FileView` / `FileTreeRow` / `useFileTree` / fileTreeStore / mock `file.tree` 时跑。E2E-3b 已退役 R3（2026-09-15 清理）：diff 视图已从 raw diff 文本（`diff --git` 头）改为结构化 hunk 渲染（`@@ … @@`），断言过期；git 可追溯 |
| `failure-paths.spec.ts` | R1（1 条：A12）+ **R3 初判**（A13：pi 崩溃→重建） | A13 退役理由初判：TAIJI_MOCK=1 不起 runtime，崩溃重建链路在 mock 层不可达，现断言范围（title + 基础 UI 可见）与 harness smoke 重复、无守护价值；真实崩溃重建由 L2.5（真 pi 进程线）承接。**待 L2.5 调研线终判后再动文件** |
| `workspace.spec.ts` | R2（3 条） | 触发：改 `workspaceStore` / DirSelectPopover / mockApi.workspace 门面时跑（含 §4「store 必须走 @/api 门面」基线） |
| `gui-components.spec.ts` | R2（2 条） | 触发：改 `ToolCallDetailPanel.vue` 的 `__gui__` 渲染链（`extractGui` → `GuiComponentRenderer` 分支）时跑。形态现状：chat-flow-process-aggregate D4 后 `Block.vue` 已退役删除，card 经聚合块摘要行→单步行→右抽屉 toolCall tab 面板富渲染（2026-11-28 用户裁决，420px 浮层 `AggregateToolDetailDrawer` 已随之退役删除）；`ToolRow.vue` 已无活跃消费方（休眠：生产链零 import，`tool-block-header` testid 生产渲染链不可达，仅组件级测试 mount 直挂可达）。路径 A ×2 已退役 R3（2026-09-15 清理）：SideDrawer（容器已迁 ui 包更名 DrawerPanel）内 `gui-stats-line` / `gui-list-tree` testid 不存在（widgetGui 渲染链路改版）；git 可追溯 |

**真实进程层 real spec（`*-real.spec.ts`，E2E-REAL-01 的 6 个 spec）**：需真实 runtime（不设 TAIJI_MOCK）+ real renderer bundle，LLM 边界全部经 `launchRealApp({ faux: ... })` 由 faux LLM 演员驱动（faux 响应脚本或空响应脚本 `responses: []`），零外部 token、确定性触发。其中 `ask-user-real` / `tasks-drawer-real` / `workflow-thinkinglevel-real` 均不发起真实 provider 请求（`workflow-thinkinglevel-real` 断言 run log `step.started.model`、pi session JSONL 的 `model_change`/`thinking_level_change` 与 faux 子代理 `PROBE-OK` 产出）；这 6 个 spec 归宿均为 R2（按 e2e-map.json E2E-REAL-01 范围触发、空载串行，不进 CI 门禁）。真 LLM 用例由 `TAIJI_PI_LIVE` 等凭证门控的其它 spec（如 `btw-turn-isolation`）承载。

### 真实进程层 spec 归宿标注（R2 态）

| spec | 归宿 | 触发条件（R2 必填）/ 说明 |
|------|------|--------------------------|
| `tray-entry-real.spec.ts` | R2（3 条：RE1 入口链 / RE2 D11 收起联动 / RE3 挂载回归） | R2 触发：改托盘 widget 区（`TrayWidgetButton` / `TrayWidgetPanel` / `ComposerTray` 外壳）/ 容器导航执行器（`container-navigation` + `useExtensionHostBridge` sink）/ 两个 tray widget 推树（`extensions/universal/subagent-workflow/src/interface/gui/tray-widget.ts` + `workflow-tray-widget.ts`）时跑。2026-11-02 tray-panel-interact M2：原 mock 层 `workflow-sidebar-sync.spec.ts` 与 `workflow-viz-overlay.spec.ts` 的入口链断言迁入本 spec（托盘件迁移后入口链在 mock 层结构性不可达，证据与迁移登记见 e2e-map.json E2E-MOCK-01 / E2E-REAL-01 note）；空载串行 |

### 2026-09-15 盘点发现并已修复的存量问题 [HISTORICAL]

本次行为 mock 层全量实跑（52 用例）暴露 4 个存量问题，随本批修复（正是「无固定环节的 e2e 悄悄烂掉」的实证——接入 CI 前无一被发现）：

1. **mock 产物被 real bundle 覆盖**：行为 mock 层与 真实进程层共用 `apps/electron/renderer/dist` 输出（VITE_MOCK 构建期 define），跑过 真实进程层/普通 build 后 mock 层全量挂（页面停在「连接中…」），globalSetup 只查产物存在不查构建形态。修复 = 重建 mock 产物；根治方向（产物形态标记/分离输出目录）登记为待办，跑 真实进程层后需 `VITE_E2E=true VITE_MOCK=true pnpm run build:e2e` 重建（见 docs/testing/00-overview.md §5）。**2026-09-16 反向变体实证**（system-notice-rendering-upgrade 阶段 5）：dist 为 stale **mock** 形态时 real spec 的 UI 断言必挂且信号高度误导——renderer 走 mock transport 渲染 mock 种子数据（sidebar/workspace popover 出现假 session/工作区、mock 相对时间戳恒等于当下），而 spec 自带的 WS 直连断言照常全过，症状酷似「环境数据串扰/连错实例」。归因切入点 = 失败现场 DOM 里的条目与 `core/src/transport/mock/` 种子数据逐字比对。修复同款 = 按所需形态重建产物（`VITE_E2E=true pnpm run build:e2e` 不带 VITE_MOCK）后空载串行复跑
2. **`build:e2e` script 断链**：root 别名指向 apps/electron 不存在的 script（pnpm --filter 无匹配时静默 exit 0），本地因产物恒存在从未暴露、CI fresh checkout 上 globalSetup 必报「产物仍缺失」。已补 `apps/electron/package.json` 的 `build:e2e`（build:main + build:preload + build:vite 组合；VITE_E2E/VITE_MOCK env 注入职责留在 globalSetup，script 不硬编码跨平台 env）
3. **title 断言过期**：App.vue 运行时把 title 设为 i18n `app.title`（zh=太极），全部 `toHaveTitle(/TaiJi/)` 在 zh locale 必挂——mock 层 6 处已改 `/太极|TaiJi/` 双兼容（真实进程层 6 处同病，随 真实进程层调研线处置）
4. **「会话」segmented tab 定位脆弱**：SegmentedTab icon-only 模式下 tab 的 accessible name 被 count 徽标文本（如「6」）抢占（内容优先于 title 属性），`getByRole('button', { name: /^会话/ })` 只在冷启动 sessionCount=0 的极短窗口命中——中途点击（如 ST-5 的 switchBackToS3）必挂。修复 = activateSession 改「直接等 session 文本」（v6-shell-baseline 模式，composer / state-tearing / search-modal / gui-components）+ tab 切换改 `button[title="会话"]` 属性选择器（file-tree 模式）
5. **「已处理」等待断言窗口不足**：gui-components / ST-6 的 `getByText(/已处理/)` 用 5s timeout 且无 `.first()`——mock 流式在负载下偶超 5s、turn-rail 摘要同名文本造成多匹配。修复 = 对齐 v6-shell-baseline 模式（`.first()` + 20s）

### 新资产进入/流转规则

1. 新写 e2e 用例时先答「归哪态」：mock 化可行 → R1 候选（打 `@p0-smoke` 需同时满足 P0 面覆盖：新建任务首条消息流 / session 切换隔离 / composer slash / 侧栏核心交互 / 错误态收尾）；CI 跑不了 → R2 且**当场写触发条件**（写在 spec 文件头注释或本表），不写触发条件的 R2 资产 PR review 应拦。
2. R1 smoke 名单是**容量有界的门禁**（目标 5-10 条，单条 Electron 启动 ~5-8s）：新进一条 P0 面用例时应评估是否挤掉（降级回 R2）低价值成员，防止 smoke 膨胀拖慢每 PR 关键路径。
3. R2 → R1 升级是「e2e 逐步单测化」长期方向的落地通道（AGENTS.md e2e 执行准则）：能用 mock/fixture 重放等价覆盖的，随改动记录在案；升级时在本表移动行并在 CI 命令可复跑处登记。
4. R3 归档必须同步 docs/testing/ 手册（退役原因 + 替代防线），spec 删除走 git 可追溯；本表同步删行。
5. **盘点节律**：每次大版本收尾（merge skill 阶段）或 e2e 四层框架接线落地时，对照 `e2e/` 目录实际 spec 清单复核本表，防止新资产漏登记滑入第四态。

### 羊毛 provider 真机验收轨（S1–S12，R2）

羊毛 provider（[ADR-0166](adr/decisions.md)：三家族 = taiji 插件 `plugin-wool-<family>` 承载管理动作 + pi provider 扩展 `pi-wool-<family>` 承载对话链）的真实验收轨：依赖三家真实凭据链路（Qoder 钥匙串提取 / Trae storage.json 容器解密 / WorkBuddy OAuth 授权）与本机登录态、真实上游对话（烧账号额度），不可凭证无关化——按 e2e 资产三态全部归 **R2（按改动范围触发）**，不进 CI、不进 PR/merge 门禁（与「等价性测试双轨」的 real-pi 分工同口径）。

- **触发条件**：改动独立仓 tai-ji-plugin 的插件包/扩展包（家族侧改动在该仓跑测试；涉及宿主契约时回主仓跑本组）、`packages/runtime/src/services/provider-write-proxy.ts`、`packages/runtime/src/services/wool-extension-installer.ts`、`packages/shared/src/plugin-namespace.ts`、插件来源接入的宿主范围（`packages/runtime/src/services/plugin-service/` 能力放行与安装编排、`packages/renderer/src/components/settings/provider/PluginProviderFlow.vue` / `PluginProviderSource.ts`）时，在 dev-flow 验收阶段跑受影响家族的对应场景子集
- **执行纪律**：空载串行（真实 LLM 轮次延迟受 CPU 并发影响，项目 e2e 执行准则 SSOT = AGENTS.md「测试」节）；临时数据目录 dev 实例（`--data-dir` 隔离）；凭据探针产物不入库
- **场景清单**（逐条步骤与通过标准见 wool-provider 设计文档 §4 场景表；本节只登记归宿，判定方式按「脚本可判定 / agent 判定 / 既有套件承接」描述——不使用 L1-L3 执行层标签，避免与上方四层框架撞名）：S1 Qoder 全链路接入 / S2 WorkBuddy OAuth 接入 / S3 Trae 接入（真实凭据对话，agent 判定）；S4 模型清单更新 / S5 扩展热更新 / S8 生命周期与邻居不变量 / S12 选择器整合双态（脚本可判定，其中 S5 的 npm 发布链与 S2 的 OAuth 全链路依赖发布资产/用户交互，分段执行）；S6 令牌过期恢复 / S7 签到默认关 / S10 降级隔离 / S11 未装 IDE 家族（确定性断言 + 交互判定混合）；S9 既有零回归 = 既有单测全量套件承接（非真实凭据轨——model.list 聚合与扩展装载的回归由 ADR-0164 登记的 P0 关联义务覆盖）
- **登记形态说明**：本组无固定 spec 文件资产（场景为真机编排 + 断言脚本按次执行，不落 e2e/ 目录），按新资产流转规则 1 的「本表」分支登记——触发条件落本节即为登记，不属 `docs/testing/e2e-map.json` 收录对象（其结构校验要求每条 rule 的 assets 非空且指向磁盘存在的 spec，见 `scripts/validate-e2e-map.mjs`）；场景定义权威 = wool-provider 设计文档 §4，执行记录 = dev-flow runlog

## 8. Extension Upgrade 回归基线 [from: extension-upgrade]

> 记录在案来源：extension-upgrade topic（2026-07-09 closeout）

### 关键时序约束

- **autoUpgradeOnStartup 必须在 `ensurePublicSession()` 之前执行**（`packages/runtime/src/index.ts`）：确保公共 session 及后续所有 session 加载到已升级的扩展版本。失败不阻塞启动（整体 try-catch + 每扩展独立 try-catch）。

### 错误码语义（不可混用）

| 场景 | code | 说明 |
|------|------|------|
| built-in 扩展调 upgrade | `not_user_installed` | 操作不被允许（非 user-installed） |
| 包不存在（不在 packages[]） | `not_installed` | settings.json 未注册 |
| npm install 后非有效 pi extension | `not_extension` | 安装成功但包结构无效，会触发 uninstallNpm 回滚 |
| npm install 网络失败 | `network` | extract/integrity 归类为 network |

### 回归基线用例

- `upgradeExtension` built-in → 拒绝（code=not_user_installed）
- `upgradeExtension` 不存在 → 拒绝（code=not_installed）
- `upgradeExtension` installNpm 后无效 → 回滚 + not_extension
- `uninstallExtension` → 必须调用 removeAutoUpgrade（与 removeDisabled 对称）
- `checkAndAutoUpgrade` → version='' 时 semver.valid=null 检查，不调 semver.lt


## session-active-state-completion [from: session-active-state-completion]

E1-E4 三视角集成测试基线（`session-active-state.test.ts`）：
- 构建者：store.addPendingSend/setCompacting → isActive/isCompacting → deriveStatus 断言
- 使用者：mount SessionItem/Panel 断言 DOM（composer/landing testid）
- 观察者：状态点脉冲类 `status-dot--pulse`（`animate-pulse-accent` 已随 keyframes 退役，现行判据 = `packages/ui/src/primitives/__tests__/primitives-variant.test.ts` 的 `status-dot--pulse`）

## pi-boundary-reliability [from: pi-boundary-reliability]

pi 边界可靠性设计的测试范围落地（2026-08-27 事故对 → 四支柱）：
- 回归基线新增「pi 语义检查探针族」（§4 表末行）：`packages/runtime/src/infra/pi/__tests__/pi-semantics-*.test.ts` 仿 `pi-paths-config-dir-contract.test.ts` 范式——静态直读 pi dist 做行为契约断言，dist 不可达 skip 不 fail，凭证无关 CI 可跑；机器登记源 = `docs/pi-semantics.json`（PS-xx，probe/observe 分型）
- G5 faux-pi 对账用例 `thinking-level-effective-e2e.test.ts` 归 integration 门控组（vitest.config.ts INTEGRATION_TESTS 已登记；漏加会在门关档被 fs-pool 排除、门开档不收集）——回执保真的端到端保险丝，验证时改 pi 协议链路 / replicated_states 失效收敛时必跑
- 防橡皮图章分层：verifiedWith 是提醒机制，探针族（与取值无关地红）才是机器防线；P-S3 演练口径——篡改 verifiedWith 或反转探针断言 → check-pi-semantics / 探针测试必红，报错自带恢复动作

## 修复后验证纪律 [from: structured-output-redesign R3-R6 审计]

> 记录在案来源：structured-output 重设计实施后的四轮对抗式审计（R3-R6，commits `f69766b44`→`9438940c0`→`1dfd93b1a`→`3f934637c`）。R4 与 R5 各发现一次「上轮修复自身引入回归」且均非单测可抓——回归只在资源侧暴露，结果侧（error 文案）完全正确。语义总览见原设计文档 structured-output-redesign.md §6.3/§7 补记（已删除，git 历史可追溯）。

修复 ≠ 局部补丁。任何声称「修复完成」的变更必须同时交出两件验证产物，缺一即验收不完整：

**规则 1：修复必须附交互矩阵（修复点 × 既有 retry / rebuild / budget / 计数机制）**。修复改变的是行为的某个分支，但被改分支的**输出**（error 文本、事件、退出码）往往是其他机制（重试分诊、预算消耗、门禁计数、状态重建）的**输入**——修复前必须列出这些消费者并逐个回答「新输出会被它如何处置」。不做这一步，修复点本身就是新回归的引入点（案例 B：三态归因产出的新 error 文本恰好落入 retryable 分支）。

**规则 2：修复后必须重跑修复前的对照场景并比较资源侧（时长 / 子进程数 / attempt 次数 / token），只看结果侧（error 文案对不对）不够**。修复往往让「错误更可见/更正确」，结果侧验证会假绿——错误确实可见了，但可见的错误可能触发新的放大循环。资源侧对照是唯一暴露手段：同场景修复前后各跑一次，对比墙钟时长、spawn 的子进程数、重试 attempt 数、token 消耗。

**两个案例锚（均实测复现，非推理）**：

| 案例 | 回归形态 | 为什么结果侧看不到 | 资源侧暴露形态 |
|---|---|---|---|
| **AP 并集恒定（R4 发现）** | R3 修复（echo keys 并入签名）便 required 渐进修复场景「缺失列表∪keys」恒定——模型每轮修好 1 个字段的真实进展被判为同签名无进展，3 次 terminal 误杀 | 门禁行为完全符合自身契约（同签名 3 次 → 终止），error 文案正确 | 探针：6 required 字段每轮修 1 个，三轮签名恒 `fields(6)`——签名序列断言（进展必须产生新签名）才暴露 |
| **F-1 retry 放大 3×（R5 发现）** | R3 失败表面化修复让 gate 终止的 run 从「静默 completed+{}」变为「failed+error」——新 error 恰好落入 `executeAgentCall` 的 retryable 分支，不可满足 schema 重试 3 轮（每轮含 ~25s gate teardown 窗口） | error 文案完全正确（归因清晰、可读、可恢复）；run 最终也确实失败 | 实测 attempts=3、4 个子进程 运行日志、235s vs 修复前同场景 67s（3× 放大）——时长/子进程数对照片刻暴露 |

**落地形态**：修复 PR/commit 的验证记录应含 ①交互矩阵（哪怕三行：修复点 × 消费机制 × 处置结论）②修复前后同场景资源侧对照表。单测锁不住这两面（R4/R5 的回归均在单测全绿下存活）——交互矩阵是设计期检查，资源侧对照是实跑检查。

## 测试自身引入的 flake 防规范 [from: subagent-sync-collect 满载 flake 模式族排查]

> 记录在案来源：subagent-sync-collect 一轮「满载 flake」模式族排查。共同根因：**等待机制自身触碰被等待方持有的共享资源，或用固定 sleep 硬等真实外部事件**——开发机低载下全绿，CPU 满载/高并行下成批 flake。三条规范防复发，适用所有涉及真实子进程/文件系统/跨进程协作的测试与代码。

**规范 1（F2 观察者效应）：等待机制禁止触碰被等待方的共享资源**。测试/代码中等待另一个进程或异步操作就绪时，等待机制自身不得获取/写入被等待方持有的共享资源（锁、文件等）。典型反例：用「试探性获取同一把锁」去等子进程持锁——探测本身制造竞争，满载下持锁窗口被 CPU 抢占拉长 20-250 倍，等待目标反而被探测拖死。就绪信号必须走只读/独立通道：stdout 行握手、进程内事件、挂牌文件（只读自己创建的文件）、消息式 RPC。
`[HISTORICAL]` 案例锚：D1a 跨进程锁观察者效应（`packages/runtime/src/infra/pi/__tests__/pi-store.part4.real.test.ts` 探测自制造竞争）→ commit `44464689a` 改 stdout 握手 + pi-faithful 重试。

**规范 2（F4 固定 sleep 硬等）：等待真实外部事件必须轮询 + deadline**。等待真实外部事件（子进程退出/reap、文件落盘、WS 消息、watcher 建立基线）禁止「固定 sleep N 后单次断言」——必须轮询 + deadline（25-50ms 间隔，deadline 按最慢合理路径给足 5-10s），达到期望状态即通过。负向断言（断言某事不发生）放在对应正向条件确认之后再断言。**与 §1「timer 测试用 fake timers、禁止真实等待」的分界**：纯内存 mock 的微任务排空走 fake timers，不受本规范约束；本规范只管真实外部事件（fake 不了，只能轮询等）。E2E mock 层同族规则（禁 `page.waitForTimeout` 固定值）见 [docs/testing/00-overview.md §6.1](docs/testing/00-overview.md)。
`[HISTORICAL]` 生产侧同族案例：manifest fire-and-forget 写盘时序屏障 → commit `6dc9d20e9`（写盘完成设为 pre-ledger barrier，时序依赖显式化）。

**规范 3：teardown 删除 recursive 目录必须带 maxRetries**。`rmSync(dir, { recursive: true })` 与在途异步写竞争 → 间歇 ENOTEMPTY；删除必须带 `maxRetries`（如 `maxRetries: 5, retryDelay: 20`），等待机制与探测一并只读化（规范 1）。pre-commit 护栏 `check_test_flake_hygiene.py` 落地中。
`[HISTORICAL]` 案例锚：teardown ENOTEMPTY flake → commit `d9ad39cb8`（`packages/subagent-core/src/execution/__tests__/subagent-store-persistence-suite.test.ts:252` rmSync 加 maxRetries）。

`[HISTORICAL]` 案例锚（pgrep 全机扫描跨包互踩）：base-tool-enhance 包原 kill-tree.test.ts 曾用 `pgrep -f "sleep 30"` 全机扫描验证子进程无残留——扫描范围覆盖全机进程，与并行运行的其他测试/无关进程互踩；载体文件已随 ext-simplify-13（进程原语下沉 extension-protocol）删除，现行承接方是 extension-protocol 包的 background-task-process.test.ts（限定 pid 的探针）。规则不变：验证「自己 spawn 的进程已死」应限定 pid/进程组（`pgrep -P <pid>`）或读自有句柄，禁止全机模式扫描做断言。

### vitest 全绿假红与供应商补丁（2026-10-03）

**现象**：全仓全量跑（现入口 `pnpm test:all`）间歇「全绿 + exit 1」——每个包 Test Files / Tests 全 passed，退出码非 0，归属文件每轮漂移（排查时易误判某用例坏了）。**根因**：两族**相互独立**的上游 vitest 缺陷，均**与用户代码无关**——① 拆卸竞态（vitest#11153）：池 worker 拆卸机器（birpc `$rejectPendingCalls` / pool-runner rpc `$close`）抛出的迟到 rejection 经 `VITEST_TEST_PATH` 归属到测试文件、落入 `state.errors` 致 `exitCode = 1`；② 堆栈格式化器（2026-10-20 登记，独立于 #11153）：绿跑下 `parseErrorStacktrace` → convert-source-map 解析某文件 sourceMappingURL 抛 `SyntaxError("is not valid JSON")`，成 run 级 unhandled error 假红（junit / JSON reporter 均 success、断言层零失败）。

**处置**：供应商补丁 `patches/vitest.patch`（登记 `pnpm-workspace.yaml` 的 `patchedDependencies`；pnpm 10 忽略 package.json 的 `pnpm` 字段）。防卫门双条件：**全绿** 且 **每条错误逐条命中 vitest 内部假红签名**（两族根因各自的签名集：拆卸竞态族 = `EnvironmentTeardownError` / `[vitest-worker]:` 前缀 / `[vitest-pool-runner]: Pending methods while closing rpc`；堆栈格式化器族 = `SyntaxError` 且消息含 `is not valid JSON` 且堆栈锚 `convert-source-map`——堆栈锚限定错误全链在 vitest sourcemap 工具链内，测试自身的 `JSON.parse` 失败堆栈含测试文件路径、不命中）；worker 崩溃族（`Worker exited unexpectedly` / `emitted error`）、`EPIPE`、`Unhandled Error` 类型**刻意不吞**（吞了会掩盖丢文件的假绿）。命中打 suppressed 行、未命中打 `ARCHIVE THIS LINE as race evidence` 行——两条日志通道自证。**退役条件**：按根因分判——① 拆卸竞态族以 vitest#11153 上游修复为准；② 堆栈格式化器族以 vitest 堆栈格式化器对 sourceMappingURL 解析的上游修复为准。某族上游修复落地才可从补丁删该族签名段，两族全部删净后移除补丁 + 20 轮全仓探针复验零假红（只修其一就整补丁退役，另一族假红将复发）。补丁用裸键登记，升级打不上即 install 报错（响亮失败优于静默跳过）。完整登记见 [docs/todo/vitest-teardown-race-vendor-patch.md](todo/vitest-teardown-race-vendor-patch.md)。

**负载型超时（同批实测，误判陷阱）**：全仓 46 包并发下，长窗等待型用例（如 subagent-core `remote-engine.test.ts` 用 15s 超时度量收敛窗）可能因 CPU 饱和超时——2026-10-03 第 08 轮即此形态（单独复跑同文件 31/31 通过 / 7.7s）。归因法：**先单独复跑可疑文件**，再判是否回归；此时补丁 `suppressed=0`（真失败没被吞）也是「这不是假红」的正向信号。

**测试卫生同批修复**：`AsyncErrorFallback.test.ts` 的 `void retry.loader()` 泄漏 unhandled rejection（稳定制造 exit 1、淹没补丁验证）→ 改显式 `.catch()`。规则："故意不 await 的 promise" 必须显式接住 rejection——`void` 不阻止 unhandledRejection。

## 测试耗时优化方法（现行）

> 适用于全量档、重型档与日常档的继续提速。先固定执行档、测试范围和机器负载，再判断瓶颈；不得用缩小收集范围、删除用例或改变计时口径制造提速数字。当前实测基线见下节。**各项手段的具体做法、机制落点与坑（runtime 已完成改造提炼）见 [docs/testing/test-duration-optimization.md](testing/test-duration-optimization.md)（实操手册），本节是方法论与判据层。**

### 测量口径：三个数字各回答一个问题

1. **入口墙钟**回答「用户等多久」：按四档分别计时，是最终收益指标。不同档位的测试集合不同，不能混用。
2. **Vitest `Duration` 分解**回答「工作量花在哪」：分别看 transform / setup / import / tests / environment。文件合并且标的是每文件重复支付的装载成本，不是断言数量。
3. **JUnit testcase 时间**回答「哪些用例或文件是长尾」：用于排序、慢用例门禁与用例守恒对照。JUnit 求和受 worker 并行影响，既不等于入口墙钟，也不等于纯断言 CPU 时间。

调度或装载优化必须做同负载 A/B：同一代码范围、同一机器窗口交替跑修改前后，至少看多轮中位数；±3s 级变化不能凭单轮端到端墙钟定论。先单独复跑可疑慢文件，区分负载型超时与真实回归。

### 优化顺序：先消除语义成本，再减少重复装载

1. **先分层**。真实进程、真实 IO、真实挂钟窗口按「集成测试门控约定」移出默认组；挂载渲染重型文件登记 domain-map，走域触发档。分层首先恢复各档职责，同时避免默认档支付不属于它的成本。
2. **再确定性化**。等待 promise / 回调 / 事件等确定性完成信号；时间逻辑注入时间参数或用 fake timers 驱动。禁止用提高 timeout、扩大等待窗口换绿灯。
3. **再减少每文件装载**。对共同被测模块、mock 形态兼容的文件按「测试文件组织与合并原则」合并，减少重复的 transform / setup / import / environment。合并前后必须 JUnit 用例守恒且零失败。
4. **只对合格文件共享执行环境**。共享池准入同时满足静态零特征、非门控、main 收集范围对齐、动态验证通过；池成员变化后跑两轮全绿并做 JUnit 守恒。零特征占比不足的包不接新 shared project。
5. **最后调整包级调度**。现行全量档保持 small concurrency=3 / mid concurrency=2 / heavy 串行；任何调整都要同负载 A/B，不把提高并行度当默认手段。另设真实 IO 串行池只适用于「真实外部长等待在 CPU 饱和下被饿死」，本地毫秒级 fake 子进程不满足该前提。

### 已验证不应优先投入的方向

- 机械合并断言或用例：每例固定开销只有约 0.05–0.15ms，不是主要成本。
- 把 `beforeEach` 机械提升为 `beforeAll`：这些钩子通常承担真实隔离职责，不能为省时改变测试语义。
- 裸 `isolate:false` 跨文件共享模块图（全池或按功能域）：已证伪关闭——外置包原生 ESM 缓存跨文件存活，失败集随文件组合非确定涌现，域相关性不等于可共享。复用执行环境的两个许可形态：DOM 包 vmThreads（renderer 已接线；每文件新 realm，隔离语义成立；realm 规则与内存代价见实操手册「vm 池（vmThreads）与 realm 规则」节）、node 包零特征共享池（静态零特征登记 + 动态验证仍是唯一稳定准入粒度）。
- 在零特征占比约 10% 的包新增 shared project：第二个 vite server 与组串行化的固定开销超过复用收益。
- `NODE_COMPILE_CACHE`：既有实验未形成可采纳收益，不再投入。`fsModuleCache`：逐包 A/B、CPU 收益 ≥5% 条件采纳（2026-12-25 用户裁决推翻旧否决；CI 冷缓存不计收益，口径与各包登记见实操手册「fsModuleCache」节）。`deps.optimizer` 已在 renderer 以 ssr 形态接线（数据见该包 vitest.config.ts 注释），与 vm 池共存无 CPU 交互，不构成取舍。
- 静态测算收益低于 0.1s 的包：不单独立项，优先处理长尾文件与重包。

`[HISTORICAL]` 案例锚（扫描根锚错层）：zcode capabilities 零消费方检查的 `srcRoot` 上跳 5 级落到 **workspace 父目录**，实际扫所有兄弟 worktree 全部 .ts（3.1s 且耗时随兄弟 worktree 文件量漂移）；修正为本包 src 后 4ms。对照：renderer i18n 两个检查在 `__tests__/i18n` 子目录（深 2 层），5 级跳恰好落仓库根（正确）。规则：目录内 walk 扫描的根推导层数必须按「测试文件实际深度」核对，禁止从别包抄跳层数；改完用负向探针（植入消费点确认变红）验证检查仍有效。

## 测试文件组织与合并原则（2026-10 全仓整合定稿）

> 全仓测试文件整合（10 包、约 600 源文件折入合并产物）收尾后定稿的可复用原则。适用场景：再次做测试文件合并、测试提速、或新增「同被测对象多文件」时的组织判据。现行耗时参考值（10 核 mac、安静窗 load<8、`TAIJI_SKIP_REAL_PI=1`，不是跨机器固定 SLA）：全量档 `test:all` 59.5s、重型档 `test:integration` 74.6s、日常档基础池 14.2s——耗时优化史 git 可追溯；度量必须按档分开看（同一手段对不同档收益差一个量级：文件合并对重型档收益远大于全量档，因集成用例的模块装载占比更高），且 ±3s 级调度优化在端到端单轮计时无鉴别力（窗口负载波动 ±14s），验证用包内 Duration 或多轮中位数。

**先测量再动刀，量级否决优先**。优化前先对目标做量级测算：用例合并的固定开销实测 0.05-0.15ms/例（全仓上限 0.4s 墙钟）、beforeEach→beforeAll 改造逐判全为语义隔离零收益——「体感大头」经常不是大头。能被量级否决的方案不进入实施。

**合并资格判据**（不满足即否决，否决须登记理由）：
- 共同绑定必须是被测业务模块；vue/pinia/shared/类型门面是公共底座，不算绑定（「mock 姊妹文件的被测对象」= 自噬，必挂）。
- 文件级 `vi.mock` 结构性不相容形态：同 spec 双工厂互斥（提升后互相覆盖）、工厂导出集截断、单侧 mock 与成员的真实依赖互斥——修 2 轮不过即回退，不硬合。
- 文件名前缀 ≠ 被测对象：合并前读码核对每成员的真实被测对象，「页面 vs 其依赖模块」型弱粘连不并。
- 文件级 mock 与「测真模块」的用例（缺省直连/负面验证类）结构性互斥——剔单侧保留独立文件。

**守恒红线**：用例一条不丢是硬底线。合并后逐包跑同范围测试，以修改前保存的 JUnit 为基线做用例名多重集对照（总数相等 + 零失败）；改名只允许「旧完整测试名外增加一层基名 describe 前缀」。每簇合并后单文件自检（全绿 + 用例数 == 基线期望之和）不过不进下一簇；修 2 轮不过回退该簇。

```bash
# 默认：包路径 + classname + 完整测试名逐项一致
node scripts/check-test-junit-parity.mjs --baseline <修改前结果目录> --current <修改后结果目录>

# 文件合并/迁移：显式允许文件位置变化与新增外层 describe；其余改名仍红灯
node scripts/check-test-junit-parity.mjs --baseline <修改前结果目录> --current <修改后结果目录> \
  --allow-relocation --allow-describe-prefix
```

工具按多重集处理重复用例名；新增外层 describe 只在能无歧义一对一配对时放行。基线目录可保存多个包的 `test-results/*.xml`，必须与 current 跑同一测试范围。零失败由测试命令与 `check-test-results.mjs` 判定，守恒工具不替代结果检查。

**合并产物的机械坑**（vitest 4.1.9 实测，合并脚本/人工都必须执行）：
- describe 内声明的 vi.mock 不提升且直接失效——vi.mock 块必须在产物文件顶。
- vi.mock 的相对 spec 随产物目录重写归一，否则悬空静默失效（默认口径单文件自检绿、集成门控真跑才炸）。
- mock 工厂（vi.hoisted/工厂体）引用的变量必须与工厂同作用域；来源节的 describe 内局部变量要提升到模块顶层。
- 跨目录合并的 import 相对说明符按产物目录归一并去重；`__dirname` 类运行时路径不随 import 归一改写，跨目录移动必查。
- 顶层 fake timers（含 Date）与全局 stub 的 hook 必须下沉进各自 describe。
- 有「模块加载期注入状态」语义的文件级 hook（如 运行日志 目录注入）下沉时保持原时序，不得让其余节吃到注入。
- 卫星段的 import 一律从原文件逐字取（`git show` 只读取回），禁止按模块路径猜导出符号名。

**执行形态**：分域多 agent 并行（并发 ≤2，文件集互斥），主会话统一验证与分批提交；「做完再测」——合并阶段只跑单文件自检，全量验证统一在主会话做。测试文件增删/移动必须同步全部登记处：`docs/testing/e2e-map.json`（validate 全表校验资产存在性 + 新增文件防漏登记）、`.githooks/` 各登记表（STOCK / BLIND_WAIT_EXEMPT，注意活钩子与 `.githooks/` 两处副本）、文档内路径引用。e2e-map 的全表磁盘校验会拦截并行期的任何提交——分批提交统一推迟到全部落地后修完登记再执行。

**性能优化方向判据**（已裁决的边界，勿重开）：模块桶 shim 只在桶每文件求值成本 > ~70ms 时值得做（reka 286ms ✓ / lucide 63.6ms ✗）；裸 isolate:false（threads 池共享模块图）已证伪关闭（外置包原生 ESM 缓存跨文件存活，红集非确定）——DOM 驻留包的复用形态 = vmThreads（renderer 已接线，realm 规则见实操手册「vm 池」节），node 包 = 零特征共享池；**域级共享池已否定**——同域文件的相关性不等于可共享（isolate:false 失败配对随文件组合涌现，两轮失败集交集仅 31%），共享池唯一稳定准入粒度是静态零特征判据；**零特征池接线有占比门槛**——包内零特征占比 ~10% 时接线净慢 0.6~2.9s（project 固定开销 > 复用收益），重新接线判据见 zero-mock-pool 登记 `_meta`；**integration 门控组并入 main 同池混跑需双窗实证**（安静三轮 + 人为饱和加压 A/B，范例与安全前提 = `packages/runtime/vitest.config.ts` 文件头），无实证的新门控组默认串行尾组；fsModuleCache 逐包 A/B CPU 收益 ≥5% 条件采纳（2026-12-25 用户裁决推翻 2026-10-28 否决；CI 冷缓存不计收益，口径与各包登记见实操手册「fsModuleCache」节）；慢池拆分门槛见「测试耗时优化方法」节；静态省额 <0.1s 的包不立项（纯函数包装载本就快）。

## 附录：taiji 领域测试点清单

> 用途：写测试与审测试时的领域级检查清单——diff 触及下列领域对象时，对应测试点须有覆盖。本清单承载「该测什么」的领域语义，与另两处承接面互补：review-business-logic 的边界条件检查（代码级：边界输入处理逻辑是否正确）、coverage-gate 行覆盖（机器级：边缘分支是否被测试触达）。

| # | 领域测试点 | 要测什么 |
|---|-----------|---------|
| 1 | session 双状态 | 活跃（pi 进程实时通信）vs 非活跃（JSONL 文件解析）两条路径都要覆盖 |
| 2 | Extension vs Plugin | 两者是独立概念——pi Extension（子进程内，ExtensionAPI）和 Plugin（Worker Thread，agentAPI）的测试不应混淆；Pi Bridge 的转发逻辑需独立测试 |
| 3 | ports 接口 | services 定义、infra 实现的 ports 接口（IPiEngine/IConfigStore/IModelSource 等）应有 mock 实现的 vitest（验证 service 行为不依赖 infra） |
| 4 | PiXxx 类型翻译 | infra 层的 pi 事件→内部事件翻译（PiTranslatedEvent）、pi 历史→Message[] 翻译需独立测试 |

> 原第 5 项（TaskNode / TaskTree 树形引擎节点状态转换、嵌套、fork/clone/navigate）随树形引擎退役消亡（docs/CONTEXT.md 词条登记），现行 subagent 测试范围见 docs/extensions/subagents/architecture.md §5。
