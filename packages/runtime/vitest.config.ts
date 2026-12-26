import { readFileSync } from 'node:fs'
import { defaultExclude } from 'vitest/config'
import { taijiTestConfig, guardProjectSetup } from '../../test-guard/factory.ts'
import { INTEGRATION_TESTS_ENABLED } from '../../test-guard/integration-gate.ts'

/**
 * vitest 分池维护契约（调度两池：main+integration 同池满并行 / real-pi+integration-serial
 * 串行尾组；收集语义四个 project：main / real-pi / integration / integration-serial）。
 *
 * 调度契约（vitest 4.1.9，权威源 node_modules/vitest/dist/chunks/cli-api.24X8XwN1.js groupSpecs()）：
 * - `fileParallelism: false` 在配置解析层强制 `maxWorkers = 1`（任何显式 maxWorkers 被覆盖）；
 *   `maxWorkers === 1` + 默认 isolate/groupOrder 的文件进入 sequential 尾组（groups.push
 *   (sequential) 恒排所有分组之后）。real-pi 与 integration-serial 均此形态：两者文件在
 *   并行池完整结束后串行开跑。
 * - `sequence.groupOrder` 是分桶键：同号 project 并入同一并行组（须同 maxWorkers，不同则
 *   groupSpecs 直接 throw），组号从低到高严格串行执行（`for...of` + `await`，零时间重叠）。
 *   main 与 integration 均 = order 0 且均不设显式 maxWorkers → 两者文件并入同一个默认
 *   满并行 worker 池混跑（10 逻辑核 → 9 worker）；real-pi（注册位，当前空）与
 *   integration-serial = sequential 尾组，在该池完整结束后串行执行。`--project=<name>`
 *   单跑时只收集该 project 的文件，并行组单跑同样满并行。
 * - integration 与 main 同池的实证依据（f3c417f5a，2026-10-28 探针，10 逻辑核）：安静窗口
 *   三轮全量 22.5-22.9s（尾组隔离形态 24.9-26.1s），零失败；6 进程人为加压（load 1 分钟
 *   均值峰 14.5，瞬时过 15）A/B 对照下 integration 15 文件时间和仅 +5%（21.2→22.3s）、
 *   无超时、零失败，skill-paths 真 spawn 用例（登记的 load>15 超时敏感项）1.17s 恒绿——
 *   integration 组的等待窗是 faux TPS 本地计算（毫秒级、零网络），与串行尾组的真实长等待
 *   （integration-serial 的饱和饿死实证见其建池理由段）性质不同，同池竞争不产生无上界等待。
 * - `poolOptions.forks.singleFork`（vitest 2/3 形态）在 vitest 4 已移除，勿再使用。
 * 入口命令不变（`npx vitest run` / scripts/pr-pre-merge.sh 不改）；分组只影响调度，不影响
 * 跑哪些用例；组内用例各自的 skip 门控（REAL_PI_READY / TAIJI_TEST_INTEGRATION）照常生效。
 *
 * 分工与建池理由：
 * - **main**：除串行尾组（real-pi / integration-serial）与 integration 门控组登记文件外的
 *   全部测试，默认满并行。
 * - **real-pi**：真实 pi + 真实 LLM turn 的 equivalence 用例注册位（REAL_PI_TESTS，当前
 *   空：现役真实 LLM 层用例随 session-manager-full-e2e 走 INTEGRATION_SERIAL_TESTS，
 *   其余 equivalence 文件是纯 mock / fixture 重放形态）。该池的存在理由不变 = 真实 LLM
 *   轮次的长等待窗口在 CPU 饱和下被饿死，必须串行隔离；新增真实 LLM 层文件登记
 *   REAL_PI_TESTS（漏加会落回 main 满并行组，复发饿死超时），组内用例另经 REAL_PI_READY
 *   门控，无凭证环境自动 skip。
 * - **integration**：真测文件组（`@real-impl` 注解驱动的默认排除；登记表 SSOT =
 *   docs/testing/real-tests-map.json，生成器 scripts/gen-real-tests-map.mjs）——默认档
 *   （无 TAIJI_* env）不收集任何真测文件（真进程 / 真 IO / 真挂钟窗口形态，spawn 真 pi
 *   进程 + 真 extension jiti 冷编译、真实 chokidar fs.watch、跨进程 spawn 等）。
 *   选择模式（REAL_TEST_FILES 子集，见下方 selection 段）：TAIJI_REAL_TESTS_FILES 显式
 *   清单 > TAIJI_REAL_TESTS_ALL=1 或 INTEGRATION_TESTS_ENABLED（TAIJI_TEST_INTEGRATION=1
 *   /true）全开 > 默认空。建 project 的理由 = 默认档整文件不收集、不付装载成本；
 *   调度上与 main 同池混跑（依据见上方调度契约段）。这些用例
 *   测的是「代码 + OS 组合行为」，没有确定性完成信号可等，负载下拉长无稳定上界，不满足
 *   单测层「只测逻辑、高负载下也极快」的定位（判据与整治清单见 docs/TEST-STRATEGY.md
 *   「新写测试判据」节）；与串行尾组的分界 = 是否需要真实 LLM 凭证（本池不依赖凭证，
 *   故可进 CI）。
 * - **integration-serial**：真进程全链 E2E 慢用例独占串行槽（fileParallelism: false），
 *   include 仅 session-manager-full-e2e（真 pi 双 spawn + 真 extension jiti 冷编译 +
 *   真 LLM 轮次）。建池理由 = 该文件在满并行池下真 LLM 轮次被饿死：单跑 11.8s 稳绿，
 *   与 ~300 文件满并行同池时顶满 120s 链内预算闸（REAL_CHAIN_BUDGET_MS）概率 ~50%
 *   （终验两轮分别 1 红 / 2 红；历史实测单跑 15.8s 满并行 301s，19 倍差距，事件流证明
 *   LLM 轮次在推进、非死锁）。等待窗依赖真实模型响应、无本地确定性完成信号，按 real-pi
 *   同款串行调度隔离即恢复单跑等效时序。门控与 integration 同族（TAIJI_TEST_INTEGRATION
 *   + 文件内 describe.skipIf），include 恒收集、不按门控条件化；门控关闭时该文件不被任何
 *   project 收集（fs-pool 工厂排除见 test-guard/factory.ts，本表成员在
 *   integration-fs-pool.json 在册）。
 *
 * integration 文件同池混跑的安全前提（新增成员必须满足，违反须先隔离改造）：
 * - 临时目录一律 mkdtempSync 唯一（fixture 的 sessionDir/agentDir、测试侧 dataRoot/workDir），
 *   禁固定路径共享；
 * - env 注入（TAIJI_FAUX_TPS 等）只写本 worker 线程（threads 池每文件独立 worker：vitest
 *   给 Worker 的 env 选项传普通对象，Node worker_threads 语义 = 每线程创建时独立拷贝，
 *   线程内改写不回传主进程/不漏其他 worker；SHARE_ENV 全仓未用）。spawn 子进程 env 经
 *   {...process.env} 快照透传同隔离。禁依赖跨文件 env 残留；
 * - pi 子进程 IPC 全走 stdin/stdout 管道（--mode rpc），无 TCP 端口 / 文件锁 / 共享 fs.watch
 *   路径。
 * - 等待窗必须是本地确定性计算（faux TPS / 固定超时窗），禁真实网络 / 慢盘长等待——同池
 *   满并行下真实长等待会复发串行尾组（integration-serial / real-pi）的饱和饿死形态
 *   （该类用例按 INTEGRATION_SERIAL_TESTS 登记，勿进本组）。
 * 同池机器占用上限：9 worker 线程 + integration 文件各自的 pi 子进程（每文件常态至多
 * 1-2 个 pi 在场，任意时刻 integration 文件至多占 9 worker 中的一部分）≈ 峰值 ~12 进程，
 * 10 逻辑核可承载（加压实证见调度契约段）。
 *
 * 维护契约：
 * - 零特征共享池（docs/testing/zero-mock-pool.json 的 runtime 段，62/104 零特征）**不接线**（2026-12-26
 *   实证）：D10 已让 main 全体 isolate:false 复用 worker / transform 缓存，独立 shared project 只能再省
 *   src 模块重复求值（62 文件子集 A/B −0.72 CPU-s，import −15~19%），而 project 边界固定开销（第 5 个
 *   vite server + shared→main 边界 3 次 worker 换新各付一次引导）≈ +2.1 CPU-s；清 TAIJI_* 直拉 vitest
 *   交替 5 对全负（before 7.81–9.47 vs after 9.28–10.76 CPU-s，中位 +0.78s / +9.2%，全部 104 文件 /
 *   3450 用例绿、junit parity 零差异、动态出场 0）。接线形态本身成立（shared isolate:false 无复位 +
 *   main 同 groupOrder 0 同池，worker 按 project 绑定互不串用），重新接线判据 = 零特征文件数增长到固定
 *   开销可摊（≈175 文件量级）或 vitest project 固定开销下降；登记与判据见 check-zero-mock-pool.mjs。
 * - 新增「真实 pi + 真实 LLM turn」的 equivalence 测试 → 文件路径同步加入 REAL_PI_TESTS
 *   （漏加会落回 main 满并行组，复发饿死超时）；纯 mock / fixture 重放用例不加。
 * - 新增「真进程 / 真 IO / 真实挂钟窗口」的集成用例 → 两种形态二选一：① 整文件都是真测
 *   → 在测试文件/实现上加 `@real-impl` 注解后运行 node scripts/gen-real-tests-map.mjs
 *   重新生成 docs/testing/real-tests-map.json（该表喂 main 的 exclude 与 integration 的
 *   include；漏生成 = 默认档仍会收集该文件）；② 文件内只有部分用例需门控 → 文件留在
 *   main 组，用 `describe.skipIf(!INTEGRATION_TESTS_ENABLED)` 包裹（用例级门控）。选型
 *   判据 = 文件内是否还有快用例值得留在默认组。
 * - 手写表 INTEGRATION_TESTS / INTEGRATION_UNGATED_CARRIERS 为过渡兼容保留（map 为
 *   收集语义 SSOT，手写表成员已全在 REAL_TEST_FILES 内）；INTEGRATION_UNGATED_CARRIERS
 *   现仅满足 scripts/check-integration-carriers.mjs 的成员-载体自洽校验，不再驱动
 *   integration project 的 include。
 * - 新增「满并行池下饿死的慢用例」（判据：单跑稳绿、满并行超时或穿链内预算；等待窗依赖
 *   真实挂钟 / 真实 LLM 响应）→ 文件路径加入 INTEGRATION_SERIAL_TESTS，并同步 main 与
 *   integration 两处 exclude（任一处漏加 = 同文件双收集双执行）。等待窗是毫秒级本地计算
 *   的 faux 用例不进本表（integration 同池已实证安全）。
 * - integration-serial 的 include 按选中真测是否含 serial 成员条件化（默认档不含 →
 *   空 include，不收集 serial 文件）；real-pi 恒收集注册位（include 不按门控条件化）：
 *   串行槽文件的真实执行由组内用例自带门控裁决（REAL_PI_READY / describe.skipIf 包裹）。
 * - main 与 integration 保持同 groupOrder（0）且同 maxWorkers 策略（都不设显式值）——
 *   任一侧单独引入显式 maxWorkers 会触发 groupSpecs 的「same groupOrder 须同
 *   maxWorkers」throw。
 * - faux LLM 层用例（spawnPiFixture 传 fauxResponses：真 pi 进程 + 真 extension 加载 + 假 LLM，
 *   门控 FAUX_PI_READY）**不进串行尾组**——串行槽的存在理由是真实长等待窗口在 CPU 饱和
 *   下饿死，faux 轮次是毫秒级本地计算、零网络，该模式结构性不存在。faux 层被整治清单判为
 *   「移出单测层」时进 integration 池（文件级集成组），门控改用 TAIJI_TEST_INTEGRATION；
 *   文件同时含真实 LLM 层 / 饿死形态等待窗时整文件走 INTEGRATION_SERIAL_TESTS
 *   （session-manager-full-e2e 现状）。
 * - 防线（globalSetup env 固定 + fs-guard 切面）经 test-guard/factory 顶层注入；
 *   projects 内 setupFiles **不**继承 root 级（vitest projects 语义，实测 setup 0ms 不执行），
 *   故各 project 经 guardProjectSetup 显式挂 FS_GUARD_PATH + ENV_PURITY_PATH（globalSetup
 *   无此问题，root 级对所有 project 生效）。新 project 漏挂由 scripts/check-vitest-guard.mjs
 *   第 5 条拦截。
 */
const REAL_PI_TESTS = [
  // 注册位（当前空）：现役「真实 pi + 真实 LLM turn」用例随 session-manager-full-e2e
  // 走 INTEGRATION_SERIAL_TESTS，其余 equivalence 文件是纯 mock / fixture 重放形态。
  // 新增真实 LLM 层文件必须登记于此（检查 session-manager-e2e-fixture-unit.test.ts
  // 双向 diff；漏加会落回 main 满并行组复发饿死超时，建池理由见文件头 real-pi 段）。
] as const

/**
 * 集成测试门控组（TAIJI_TEST_INTEGRATION）登记表：真进程 / 真 IO 用例，本地默认跳过。
 *
 * 维护契约见文件头。本表成员在 e2e-map.json 登记 R2 规则（id = E2E-INTEG-两位序号，
 * trigger: on-diff、layer: L2、serial: true、run 命令带 TAIJI_TEST_INTEGRATION=1）；
 * 新增 / 删除成员须同 commit 更新 e2e-map.json 与 docs/TEST-STRATEGY.md「集成测试门控约定」。
 */
const INTEGRATION_TESTS = [
  'src/__tests__/equivalence/usage-queue-commands-invalidation.test.ts',
  'src/__tests__/equivalence/attach-lifecycle.test.ts',
  'src/__tests__/equivalence/broadcast-getstate.test.ts',
  'src/__tests__/equivalence/chaos.test.ts',
  'src/__tests__/equivalence/send-queue-e2e.test.ts',
  'src/__tests__/equivalence/delivery-compaction-window-e2e.test.ts',
  'src/__tests__/equivalence/completion-backflow-e2e.test.ts',
  'src/__tests__/equivalence/thinking-level-effective-e2e.test.ts',
  'src/infra/pi/__tests__/pi-store.part5.real.test.ts',
  'src/services/__tests__/skill-registry-watcher-real.real.test.ts',
  // 2026-10-27 测试范围收缩（round6 wave2）：真进程 / 真 socket / 真 PTY 的整文件门控族。
  // 本批文件内每条用例都包了 describe.skipIf，故不进 INTEGRATION_UNGATED_CARRIERS。
  'test/server-subagent.test.ts',
  'test/cli-error-envelope.integration.test.ts',
  'src/services/terminal/__tests__/terminal-service.real.test.ts',
  // 2026-12-03 真端口/真 socket 用例迁集成门控批次：data-flow 全链路文件整文件迁入
  //（真 RuntimeServer 端口 + 真 WS auth 握手 + 真实 IO 等待窗，负载下拉长无稳定上界）；
  // 文件内全部 describe 已包 describe.skipIf，故不进 INTEGRATION_UNGATED_CARRIERS。
  'test/data-flow-integration.test.ts',
  // 2026-12-04 fs-pool 首轮 env=1 全包运行并发踩踏批次：单独跑全绿、全包并行红，
  // 属套件内并发干扰（非测试/产品缺陷），按文件级集成组登记进本表走 integration 通道。
  // 同时是 test-guard/integration-fs-pool.json 在册成员（工厂级门控排除：门控关闭
  // 时各 project exclude 注入、不收集），按 docs/TEST-STRATEGY.md「真文件系统测试池」节
  // 豁免 e2e-map 逐条登记，不受本表头 e2e-map 登记义务约束。
  'src/services/__tests__/provider-instances-store.real.test.ts',
  // file.listDir 真实 IO（remote-host-parity F4）：真 FsExecutor + 真磁盘（隐藏目录/chmod 000
  // 解除/2001 真文件截断/symlink 不 follow），整文件 describe.skipIf 门控（不入 UNGATED_CARRIERS）。
  'src/services/__tests__/file-listdir-real-io.test.ts',
  // file.readBinary 真实 IO（remote-host-parity F18/F19）：真 FsExecutor + 真磁盘（归属根
  // realpath 归一 /tmp 劈叉、存储树域实际路径、IfChanged 真实字节），同款整文件门控。
  'src/services/__tests__/file-readbinary-real-io.test.ts',
] as const

/**
 * integration 组内「门控关闭时仍有可执行用例」的成员（本表 ⊆ INTEGRATION_TESTS）。
 *
 * 门控关闭时 integration project 只收集本表成员：其余成员整文件被
 * `describe.skipIf(!INTEGRATION_TESTS_ENABLED)` 跳过，收集它们只付装载成本
 * （实测安静窗口 9 个空转文件 = 0.7s 墙钟，高负载窗口 ~2.4s），产出 0 条断言。
 * 本表成员混有未包门控的用例（如 mock RPC 层快用例），不收集会静默丢断言。
 *
 * 维护契约：文件级集成组新增成员时，若该文件含未包门控的用例，必须同时登记本表；
 * 漏登记 = 该文件的非门控用例在门控关闭时静默消失（无报错、无 skip 记录）。
 * 判据 = 文件内是否每条用例都被 skipIf 门控包裹。
 */
const INTEGRATION_UNGATED_CARRIERS = [
  'src/__tests__/equivalence/usage-queue-commands-invalidation.test.ts',
  // 2026-12-04 fs-pool 首轮批次（与 INTEGRATION_TESTS 尾部成员同批）：文件内含
  // 未包门控的裸 it 用例，按 check-integration-carriers 的载体登记义务登记本表。
  // 注意：文件同为 fs-pool 在册成员，门控关闭时工厂级 exclude（integration-fs-pool
  // 全表注入各 project）优先于本表 include → 实际不收集（「单测只留 mock 型」裁决的
  // 既定行为），本登记只满足成员表-载体表自洽，不改变门控关闭档收集面。
  'src/services/__tests__/provider-instances-store.real.test.ts',
] as const

/**
 * 串行尾组登记表：满并行池下会饿死的真进程慢用例（判据见文件头维护契约），独占串行
 * 执行恢复单跑等效时序。
 *
 * 维护契约：新增成员须同步 main 与 integration 两处 exclude（防同文件双收集双执行）；
 * 等待窗是毫秒级本地计算的 faux 用例不进本表。门控关闭时本表成员不被任何 project 收集
 * （fs-pool 工厂排除：成员均在 test-guard/integration-fs-pool.json 在册）。
 */
const INTEGRATION_SERIAL_TESTS = [
  // 真 pi 双 spawn + 真 extension jiti 冷编译 + 真 LLM 轮次全链（faux 层 7 条
  // U9-S1/S2/W1/W2/W3/D1/D2 + 真实凭证层 3 条 U9-S3/S4/S5，门控 TAIJI_TEST_INTEGRATION
  // / REAL_PI_READY）：满并行同池下真 LLM 轮次被饿死（单跑 11.8s 稳绿 → 满并行 301s，
  // 终验穿 120s 链内预算闸概率约 50%），故独占串行槽，证据链见文件头 integration-serial 段。
  'src/__tests__/equivalence/session-manager-full-e2e.test.ts',
] as const

/**
 * 真测文件登记表（SSOT = docs/testing/real-tests-map.json，`@real-impl` 注解生成）：
 * 每条 testFile 归一为 runtime 相对路径，排序去重。读取/解析失败 fail-fast（带恢复
 * 动作）——登记表缺失时静默降级会把真测混回默认单测层。
 */
const REAL_TESTS_MAP_URL = new URL('../../docs/testing/real-tests-map.json', import.meta.url)
const RUNTIME_PACKAGE_PREFIX = 'packages/runtime/'
const REGEN_HINT = '运行 node scripts/gen-real-tests-map.mjs 重新生成 docs/testing/real-tests-map.json'

function toRuntimeRelative(file: string): string {
  return file.startsWith(RUNTIME_PACKAGE_PREFIX) ? file.slice(RUNTIME_PACKAGE_PREFIX.length) : file
}

const REAL_TEST_FILES: string[] = (() => {
  let doc: unknown
  try {
    doc = JSON.parse(readFileSync(REAL_TESTS_MAP_URL, 'utf8'))
  } catch (err) {
    throw new Error(
      `docs/testing/real-tests-map.json 读取或解析失败（${(err as Error).message}）。恢复动作：${REGEN_HINT}`,
    )
  }
  const files = (doc as { files?: unknown } | null)?.files
  if (!Array.isArray(files)) {
    throw new Error(
      `docs/testing/real-tests-map.json 的 files 字段缺失或不是数组。恢复动作：${REGEN_HINT}`,
    )
  }
  const out = new Set<string>()
  for (const entry of files) {
    const testFile = (entry as { testFile?: unknown } | null)?.testFile
    if (typeof testFile !== 'string') {
      throw new Error(
        `docs/testing/real-tests-map.json 含缺 testFile 的条目。恢复动作：${REGEN_HINT}`,
      )
    }
    out.add(toRuntimeRelative(testFile))
  }
  return [...out].sort()
})()

/**
 * 真测选择模式：TAIJI_REAL_TESTS_FILES 显式清单（换行/逗号分隔，仅保留登记表内成员）
 * 优先；否则 TAIJI_REAL_TESTS_ALL=1 或 INTEGRATION_TESTS_ENABLED（TAIJI_TEST_INTEGRATION
 * =1/true）全选；否则默认空（默认档不收集真测）。
 */
const selectedRealTests: string[] = (() => {
  const explicit = process.env.TAIJI_REAL_TESTS_FILES
  if (explicit !== undefined) {
    const known = new Set(REAL_TEST_FILES)
    const picked = explicit
      .split(/[\n,]/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0)
      .map(toRuntimeRelative)
      .filter((s) => known.has(s))
    return [...new Set(picked)].sort()
  }
  if (process.env.TAIJI_REAL_TESTS_ALL === '1' || INTEGRATION_TESTS_ENABLED) {
    return [...REAL_TEST_FILES]
  }
  return []
})()

const selectedSerialTests = selectedRealTests.filter((f) =>
  (INTEGRATION_SERIAL_TESTS as readonly string[]).includes(f),
)

/** integration project 的 include：选中的真测（排除串行槽成员——串行槽独占尾组）。 */
const integrationInclude = selectedRealTests.filter(
  (f) => !(INTEGRATION_SERIAL_TESTS as readonly string[]).includes(f),
)

export default taijiTestConfig({
  test: {
    // A1（G7 套件瘦身）真切换：pool 键在 config 根级（projects 继承，四个 project 全部
    // threads worker）。A/B 实测见下方注释。
    pool: 'threads',
    // cw 验收标记行 reporter：e2e-mock 型验收（如 trace-runtime A31）要求 stdout 含
    // `<验收id> PASS|FAIL` 标记行；--reporter=json 时自静默（vitest 型验收 stdout 须纯 JSON）。
    // root 级 reporters 对 projects 分池（main/real-pi/integration/integration-serial
    // 四组）的所有测试输出生效。
    reporters: ['default', './test/cw-acceptance-markers-reporter.ts', 'junit'],
    outputFile: { junit: './test-results/vitest-junit.xml' },
    // A1（G7 套件瘦身）：默认 forks → threads（真切换 = 上方 pool 键；此前 c72484cf5 只
    // 改了注释漏了实装键——goal-attack-finish 拦下项 1 补正）。每文件 fork 的进程创建+独立
    // V8 isolate 引导是本包 junit→CPU 比率 3.6×（全仓最高）的主因；threads 每文件仍是独立
    // worker（isolate 默认 true，模块注册表不跨文件共享），仅省进程创建与 fork 引导开销。
    // A/B 实测（2026-12-19，solo 各一遍全量）：forks 73.4 CPU-s / threads 两遍 57.9、
    // 54.8 CPU-s（-21~-25%），两遍全绿、junit 套件集与用例数三方守恒（115 suites /
    // 2825 cases / skipped 3 与 forks 及改前基线逐一相等），跨文件 env 隔离由
    // Worker env 逐线程拷贝语义保持（见上方安全前提）。回退条件：任一遍红、两遍结果
    // 不一致或 CPU 负增益（R10）。
    // 持久化 transform 缓存（vitest 4.1.12 experimental.fsModuleCache；根级声明，四 project 继承，
    // 不动池结构；机制与口径见 packages/renderer/vitest.config.ts 同项注释）。为什么接：threads
    // 四 project 形态下 A/B 交替 3+3 轮进程树 CPU user+sys before 11.59 s（11.45–11.66）→ after
    // 8.38 s（8.31–8.48），−27.7%，transform 段 3.9–4.1 s → 0.5 s；首轮冷缓存 11.87 s（≈ 持平
    // before），CI 冷缓存无收益。正确性：全绿 ×3 + junit parity 零差异。回退 = 删这一行。
    // 逐包登记见 docs/testing/test-duration-optimization.md「fsModuleCache」节。
    experimental: { fsModuleCache: true },
    projects: [
      {
        // 主组：除串行尾组（real-pi / integration-serial）与 integration 门控组登记文件外
        // 的全部测试，默认满并行。与 integration 同 groupOrder（0）且同 maxWorkers 策略
        // （都不设显式值）→ 两者文件在同一 worker 池混跑（见文件头调度契约）。
        // isolate:false + worker-state-reset setupFile（D10）：单 test worker 内复用模块图与
        // worker 进程，靠 setup 文件的 afterAll 每文件复位状态（fake timers / env /
        // globals / module registry）；integration 与串行尾组保持默认 isolate:true。
        test: guardProjectSetup({
          name: 'main',
          isolate: false,
          setupFiles: ['./test/setup/worker-state-reset.ts'],
          include: ['test/**/*.test.ts', 'src/**/*.test.ts', 'scripts/**/*.test.ts'],
          exclude: [
            ...new Set([
              ...defaultExclude,
              ...REAL_PI_TESTS,
              ...INTEGRATION_TESTS,
              // 过渡兼容保留：手写载体表成员已 ⊆ REAL_TEST_FILES，此处引用只为保留常量
              // 供 scripts/check-integration-carriers.mjs 校验（不再驱动 integration include）。
              ...INTEGRATION_UNGATED_CARRIERS,
              ...INTEGRATION_SERIAL_TESTS,
              ...REAL_TEST_FILES,
            ]),
          ],
        }),
      },
      {
        // 真实 pi 组（注册位，当前空）：文件间串行（maxWorkers 解析为 1），恒在所有并行组
        // （main+integration 同池）完整结束后才开跑（见文件头调度契约）
        test: guardProjectSetup({
          name: 'real-pi',
          include: [...REAL_PI_TESTS],
          fileParallelism: false,
        }),
      },
      {
        // 真测文件组：groupOrder: 0 且不设显式 maxWorkers = 与 main 组同池满并行混跑
        // （同池实证依据与安全前提见文件头）；include = 选中的真测（默认空 → 不收集）。
        // exclude 排除串行槽登记文件（串行槽成员独占 integration-serial 尾组）。
        test: guardProjectSetup({
          name: 'integration',
          include: integrationInclude,
          exclude: [...INTEGRATION_SERIAL_TESTS],
          sequence: { groupOrder: 0 },
        }),
      },
      {
        // 串行尾组：满并行池下会饿死的真进程慢用例独占串行（fileParallelism: false →
        // maxWorkers 解析为 1，恒在并行池完整结束后开跑，建池理由见文件头
        // integration-serial 段）；仅当选中真测含 serial 成员时收集（默认档空 include）。
        test: guardProjectSetup({
          name: 'integration-serial',
          include: selectedSerialTests.length > 0 ? [...INTEGRATION_SERIAL_TESTS] : [],
          fileParallelism: false,
        }),
      },
    ],
  },
})
