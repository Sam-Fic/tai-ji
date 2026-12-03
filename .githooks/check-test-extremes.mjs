#!/usr/bin/env node
/**
 * check-test-extremes.mjs —— 单测层极端形态静态检查（判据权威 = docs/TEST-STRATEGY.md
 * 「新写测试判据」节；2026-10 单测层整治后立的提交时防线）。
 *
 * 拦四类可静态判定的信号（staged 测试文件）：
 *   X1 真子进程调用但未挂集成门控 —— 文件调用 node:child_process 的
 *      spawn/execFile/spawnSync/execFileSync/fork，且未 import
 *      INTEGRATION_TESTS_ENABLED（test-guard/integration-gate.ts 或包内 local 副本）。
 *      判据第③档：真进程面必须挂 TAIJI_TEST_INTEGRATION 门控（或登记 EXEMPT 说明合法例外）。
 *   X2 显式 timeout ≥5000ms —— `(test)?Timeout[:=]` 数值 ≥5000（含下划线数字 30_000）。
 *      预算膨胀是负载症状的止痛药；需要的不是预算，是确定性化或挂门控。
 *   X3 vi.waitFor 显式 timeout ≥1000ms —— 等待窗口无完成信号保证，1000ms 以上即第③档形态。
 *   X4 performance.now() / process.hrtime 断言素材 —— 性能水位断言（类型 g）归门控组/bench。
 *
 * 三种运行形态：
 *   无参        = hook 模式：扫 git staged 的测试文件（*.test.ts / *.test.mjs / *.spec.ts）
 *   文件路径参数 = 独立模式：只扫给定文件（自测用）
 *   --all      = 全仓模式：扫 git ls-files 的全部测试文件（EXEMPT 表盘点用）
 *
 * 豁免：EXEMPT 表按仓库相对路径登记，逐条附理由；命中豁免的文件跳过全部信号。
 * 不设独立 SKIP_* 开关（R1 后惯例，总开关 SKIP_ALL_CHECKS 兜底）。
 */
import { readFileSync, existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { resolve, dirname, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/**
 * 豁免登记表（仓库相对路径 → 理由）。合法例外只有四类先例：
 * ① 锁 / 进程语义本身是被测物且量小（真 pid 判定）；
 * ② 检查器/门禁脚本的黑盒自测（spawn 检查器本体，单处 <300ms）；
 * ③ 既有专用门（真实凭证 / 真 LLM 手动门），门控方向与集成门控不同；
 * ④ performance.now 非断言性消费（轮询时钟 / 确定性时钟 mock），非类型 g 性能水位断言。
 */
/**
 * 存量登记（2026-10-22 全仓盘点）：二波整治清单外的既有文件命中信号，待后续波次
 * 逐个处置（确定性化 / 挂门控 / 豁免细分）。登记在本表的文件暂不受本检查拦截——
 * 改动这些文件时新引入的极端形态由 CI 慢用例门禁（scripts/check-slow-tests.mjs）
 * 结果侧兜底。从本表移除条目 = 该文件已处置。
 */
const STOCK = {
  'apps/electron/main/test/download-asset.test.ts': null,
  'extensions/universal/base-tool-enhance/src/__tests__/notify.test.ts': null,
  'extensions/universal/base-tool-enhance/src/__tests__/pending-reconcile.test.ts': null,
  'packages/extension-protocol/src/background-task-process.test.ts': null,
  'packages/pi-subagent-cli/src/__tests__/spawn-runner.test.ts': null,
  'packages/pi-subagent-cli/src/__tests__/ui-request-queue.test.ts': null,
  'packages/runtime/test/cli-error-envelope.integration.test.ts': null,
  'packages/runtime/test/network-proxy-stats.test.ts': null,
  'packages/subagent-core/src/execution/__tests__/execute-nesting.test.ts': null,
  'packages/subagent-core/src/execution/engine/__tests__/conformance/contract-suite.test.ts': null,
  'packages/subagent-core/src/execution/engine/__tests__/conformance/static-spawn-guard.test.ts': null,
  'packages/subagent-core/src/orchestration/__tests__/rebuild-sample-fixture.test.ts': null,
  'packages/subagent-engine-sdk/src/__tests__/cli-entry.test.ts': null,
  'packages/ui/src/features/chat/__tests__/markdown.test.ts': null,
  
  // zcode-engine.test.ts 拆分产物（abort/dispose 分片）：vi.waitFor 预算随迁自原文件的
  // 存量登记（等的是真 fake app-server 子进程的 create/send 流水，非新增形态）。
  'packages/zcode-subagent-cli/src/__tests__/zcode-engine.abort-dispose.test.ts': null,
}
for (const k of Object.keys(STOCK)) STOCK[k] = '存量：二波清单外文件（2026-10-22 盘点登记），信号待后续波次处置（确定性化/挂门控/豁免细分）'

const EXEMPT = {
  ...STOCK,
  // C05-F1（prune-attacks card05）：FIFO 置换 registry.json 是被测物本身（攻击形态复现），
  // 非「真进程面」用例——mkfifo 由 spawnSync 一次调出（毫秒级确定性返回，无进程等待窗口），
  // 断言目标是 readRegistry 立即抛错不挂起（修复前的缺陷形态正是挂起）；挂集成门控会让
  // 该防线本地不跑、mutation 自检失效，故登记。
  'packages/extension-protocol/src/background-task-registry-file.test.ts': 'X1 豁免：mkfifo 置换攻击形态是被测物本身（C05-F1），spawnSync 毫秒级确定性返回无等待窗口',
  // C04-F1 断言腿（prune-attacks card04）：spawn 的是本地 fixture wrapper（pidfile 契约端到端载体），
  // dead 形态立即退出、alive 形态由 afterEach 组杀收尾——毫秒级确定性完成信号，无真实等待窗口；
  // 挂集成门控会让 C04-F1 防线本地不可跑且 mutation 自检失效，故登记。
  'extensions/universal/base-tool-enhance/src/__tests__/fgbg-out-of-band-marker.test.ts': 'X1 豁免：fixture wrapper（pidfile 契约载体）毫秒级确定性退出，无等待窗口（C04-F1 断言腿需本地可跑）',
  // —— X2（+X3）coverage 全量档负载 accommodation：确定性重型用例，默认预算校准从未覆盖它们 ——
  // tts-page 两例（全控件交互回路 ~15 次 select/toggle + 词典行编辑）零等待全确定，耗时全在
  // 真实组件机制（reka-ui 弹层 + 整页表单重渲染）：无负载实测 3.3s/2.5s，coverage 档
  // （isCoverageRun 不套 domain 排除）5 worker 负载下实测 6.6-9.2s，超 5s 默认预算。本文件在
  // domain 排除名单（默认档不跑），5s 预算的「<1s/例」校准结论从未覆盖它。缩数据量破「全控件」
  // 回路意图；挂集成门控误标（无真进程/真 IO）；故显式 15s + 本登记。
  'packages/renderer/src/components/settings/tts/__tests__/tts-page.test.ts': 'X2 豁免（15s×2）：全控件交互回路确定性重型用例（零等待），coverage 全量档 5 worker 负载实测 6.6-9.2s 超 5s 默认预算；默认预算校准从未覆盖本文件（domain 排除名单）；缩数据量破回路意图、挂门控误标，故显式预算 + 登记（无负载实测 3.3s/2.5s）',
  // workflow-viz-overlay 两处：canvas 直达打开等 defineAsyncComponent 导入落定（waitFor 10s）
  // + 时长 tick 活跃集合断言（用例 15s）。存量问题：dev-0.13.2 未改动线上同档复现（同文件
  // canvas 用例 waitFor 1s 不够 + tick 计数撞外来显示 tick）。tick 断言已改基线 delta（免疫
  // 渲染树里其他组件的显示 tick——进程级 setInterval spy 的在途混入，非本组件泄漏）；
  // 等待/预算放宽是负载 accommodation，两用例本身零时间等待。
  'packages/renderer/src/components/panel/workflow-viz/overlay/__tests__/workflow-viz-overlay-bundle.test.ts': 'X2+X3 豁免（15s/waitFor 10s）：canvas 异步组件导入落定 + tick 活跃集合基线 delta 断言，coverage 全量档负载下超默认预算（存量，dev-0.13.2 未改动线同档复现）；tick 断言已确定性化（基线 delta 免疫外来显示 tick），余下为负载 accommodation，用例零时间等待',
  // payload 字段 timeout:30000 是 extension_ui_request 的业务数据（fixture），非测试超时预算
  'packages/pi-subagent-cli/src/__tests__/spawn-event-adapter.test.ts': 'X2 误报：30000 是 UI 请求 payload 的业务 timeout 字段（fixture 数据），非测试超时预算',
  // —— STOCK 三波处置（2026-12-03）误报细目：断言的「生产超时选项值」与 mock 实例方法命中 ——
  // trash 5s 是断言的生产 execFileSync timeout 选项（锁 D4-3 量级契约），非测试预算；
  // child_process/fs/os 全 vi.mock，零真进程零真 fs（junit 实测 max 0.04s）
  'packages/runtime/src/infra/system/trash.test.ts': 'X2 误报：5000 是断言的 trash CLI 生产 execFileSync timeout 选项值（D4-3 量级契约），非测试预算；文件内 child_process/fs 全 vi.mock',
  // spawn 命中是 node-pty vi.mock 的实例方法调用（svc.spawn，pty 全 mock）；execFileSync
  // vi.fn 兜底锁零子进程；real fs 仅 tmp 小文件确定性落盘（毫秒级）
  'packages/runtime/src/services/session/__tests__/session-cascade-bundle.test.ts': 'X1 误报：spawn 命中是 node-pty vi.mock 实例方法调用（svc.spawn），execFileSync 已 vi.fn 兜底，零真子进程；real fs 仅 tmp 小文件',
  // Config API 的业务 fixture 值（configStore.set('timeout', 5000) 断言配置读写透传），非测试预算
  'packages/runtime/src/services/plugin-service/__tests__/plugin-rpc-server.test.ts': 'X2 误报：5000 是 Config API 业务 fixture 值（configStore.set 断言读写透传），非测试预算；RPC client / worker port 全 mock',
  // 10_000 是断言的 openUrlInSystemBrowser 生产 execFile timeout 选项值（出站契约锁），非测试预算
  'packages/runtime/test/test-extra1.test.ts': 'X2 误报：10_000 是断言的 openUrlInSystemBrowser 生产 execFile timeout 选项值（出站契约锁），非测试预算；execFile 全 mock',
  // —— ④ performance.now 非断言性消费：确定性时钟 mock（X4 假阳性：performance.now 被 vi.spyOn 全控，非真实计时断言） ——
  'packages/ui/src/primitives/__tests__/sheet.test.ts': 'Sheet 拖拽手势测试的时钟全控 mock——happy-dom 的 PointerEvent 构造函数自身消费 performance.now() 做 timeStamp，须 spyOn mock 后事件构造与 handler 共享同一时钟源，速度 = dy/durationMs 断言才确定性成立；是确定性化手段，非性能水位断言',
  // transport-local.test.ts 已删（382c73f6f 用例合并入 engine-client.test.ts，该文件挂
  // 集成门控后 scanFile 直接跳过）——原豁免键随之移除，无承接豁免义务。
  // model-switch-history 的 FIFO 占位用例（G2-1 防御回归）：spawnSync('mkfifo') 只为构造
  // 非常规文件占位本身（被测物 = findModelChangeBaselineBefore 对 FIFO 的降级路径），非
  // 集成进程依赖——同步建一个 FIFO 即返回，确定性无外部服务；挂集成门控会让默认档失去
  // 该防御回归（FIFO 挂起回归正是要在默认档常态验证的）。
  'packages/runtime/src/__tests__/model-switch-history.test.ts': 'X1 豁免：spawnSync(mkfifo) 构造非常规文件占位本身是被测物（FIFO 降级防御回归），同步系统调用、确定性零外部依赖；挂集成门控会让默认档失去该防御回归',
  // 同上形态：remote-hosts 存档路径被换成 FIFO（含符号链接指向 FIFO）时 RemoteHostStore
  // 构造不得阻塞（main.ts 模块顶层构造，阻塞即应用启动卡死），被测物 = 读前 lstat 降级路径。
  'apps/electron/main/test/remote-link-host-store.test.ts': 'X1 豁免：spawnSync(mkfifo) 构造非常规文件占位本身是被测物（存档路径为 FIFO 时启动不得阻塞的降级回归），同步系统调用、确定性零外部依赖；挂集成门控会让默认档失去该防御回归',
  // —— ④ performance.now 非断言性消费：轮询时钟（fake Date 用例下 Date.now 冻结的替代），非性能断言 ——
  // —— 检查器黑盒自测（spawn 检查脚本本体，亚秒级） ——
  'scripts/__tests__/check-test-extremes.test.mjs': '本检查器黑盒自测（spawn 检查器本体，单处 <300ms）',
  'scripts/__tests__/check-test-blind-wait.test.mjs': '盲等检查器黑盒自测（每处 spawn <300ms，裁决保留）',
  'scripts/__tests__/check-prompt-outposts.test.mjs': '出站调用点检查黑盒自测（fixture 由被测脚本常量生成，spawn 亚秒级）',
  'scripts/__tests__/check-domain-type-path.test.mjs': '检查器黑盒自测（spawn 检查脚本本体，亚秒级）',
  // —— X4 量级特征断言（非敏感性性能水位）：V1 批加载冷读计时看守 ——
  'packages/runtime/src/services/session/__tests__/events-projection-batch.test.ts': '量级特征断言（X4 误报类）：拦批加载抑制失效的秒级回潮（设计锚点 11-12s 形态 vs 实测 3ms），阈值取毫秒级上界×两个数量级余量——机制坏了才红、负载波动不红；系启动设计 V1 验收的 CI 看守用例，挂门控会失去看守意义',
  // —— 重写 u-foundation 新增检查器黑盒自测（同款 spawn 本体形态，2026-10-31） ——
  'scripts/__tests__/check-testid-parity.test.mjs': 'testid 对账检查器黑盒自测（spawn 检查脚本本体，亚秒级）',
  'scripts/__tests__/check-test-typecheck-coverage.test.mjs': 'typecheck 覆盖对账检查器黑盒自测（spawn 检查脚本本体，亚秒级）',
  'scripts/__tests__/check-shared-module-admission.test.mjs': 'shared 模块准入检查器黑盒自测（spawn 检查脚本本体，亚秒级）',
  'scripts/__tests__/run-affected-e2e-ci.test.mjs': 'on-diff e2e CI 消费器黑盒自测（spawn 被测脚本本体，亚秒级）',
  // —— 重写 u-m0 新增 S2 diff 工具黑盒自测（同款 spawn 被测脚本形态，2026-10-31） ——
  'packages/shared/src/execution/__tests__/s2-diff-tool.test.ts': 'S2 diff 工具黑盒自测（被测物即 CLI 脚本 scripts/s2-session-entry-diff.mjs；spawn 单 node 进程、确定性、亚秒级，进程语义即被测对象）',
  // —— e2e 手动门资产（TAIJI_E2E_UPDATER 门控，拆分自 updater.test.ts，E2E-UPDATER-01 登记） ——
  'apps/electron/main/test/updater.e2e.test.ts': 'e2e 手动门资产（X1+X2）：真子进程（dmg 挂载/真实 bash/updater 二进制）与 60s 预算（真实下载端到端含中断注入）是被测物语义本身，TAIJI_E2E_UPDATER 门控（非 INTEGRATION 族，同文件双档拆分自 updater.test.ts）；执行走 e2e-map E2E-UPDATER-01 的 on-diff/手动命令',
  'scripts/__tests__/check-domain-slices.test.mjs': '域切分守卫黑盒自测（spawn 检查脚本本体，亚秒级，沿检查器自测先例）',
  'scripts/__tests__/check-test-results.test.mjs': 'junit 聚合检查黑盒自测（spawn 检查脚本本体，亚秒级）',
  'scripts/__tests__/check-test-junit-parity.test.mjs': 'junit 守恒工具黑盒自测（spawn 工具本体，亚秒级）',
  // —— workspace 双布局定位（2026-11 普通仓库布局回退）：git 仅作 fixture 构建工具 ——
  'scripts/__tests__/merge-state.test.mjs': 'X1 豁免：git 仅作 fixture 构建工具（tmp 内 git init/worktree add 搭真实 .git 结构供 git-common-dir 回退解析，被测物 = findWorkspaceRoot/mainWorktreePath 纯函数逻辑，非进程语义）；确定性、整套 16 用例实测 1.4s；tmp 自建自删，手工伪造 .git 结构不可靠（git 内部结构有版本约束）且测的是假结构',
  'scripts/__tests__/check-global-slot-keys.test.mjs': '检查器黑盒自测（spawn 检查脚本本体，亚秒级）',
  'scripts/__tests__/check-guide-contract-projection.test.mjs': '检查器黑盒自测（spawn 检查脚本本体，亚秒级）',
  'scripts/__tests__/check-infra-services-import.test.mjs': '检查器黑盒自测（spawn 检查脚本本体，亚秒级）',
  'scripts/__tests__/check-pi-subtree-shared-imports.test.mjs': '检查器黑盒自测（spawn 检查脚本本体，亚秒级）',
  'scripts/__tests__/check-subagent-core-value-cycles.test.mjs': '检查器黑盒自测（spawn 检查脚本本体，亚秒级）',
  'scripts/__tests__/render-sampling-decisions.test.mjs': '采样决策脚本黑盒自测（spawn 脚本本体，亚秒级）',
  'scripts/__tests__/vue-rules-split-justified.test.mjs': '规则拆分检查黑盒自测（spawn 检查脚本本体，亚秒级）',
  'scripts/__tests__/builtin-ext-bundle.test.mjs': '打包校验脚本黑盒（spawnSync node 量小，2026-10 二波已缩量共享 fixture）',
  'scripts/__tests__/changeset-versionable.test.mjs': 'pre-commit 脚本经 git index 读状态，git 是被测物（二波已缩 init 次数）',
  'scripts/__tests__/changeset-check.test.mjs': '门禁脚本黑盒（每处真 node 进程 <600ms，二波已删死建仓）',
  'scripts/__tests__/cross-branch-overlap.test.mjs': 'overlap 判定黑盒，git 双分支是被测物（二波已缩 commit 数）',
  'scripts/__tests__/quality-gates.test.mjs': '锁语义需真实 pid 判定（裁决保留，2 处 spawn 均 <300ms）',
  // —— 二波形态：亚秒级真进程冒烟留默认组（实测 <300ms/条） ——
  'packages/zcode-subagent-cli/src/__tests__/appserver-launcher.test.ts': '二波裁决形态：5 条主链真 spawn 留默认组（实测单条 <300ms），env 矩阵已进程内化',
  'packages/zcode-subagent-cli/src/__tests__/session-channel.test.ts': '二波裁决形态：8 条真进程冒烟留默认组（实测单条 <300ms），其余 33 处已桩化',
  // —— 锁 / 进程语义本身是被测物 ——
  'apps/electron/main/test/update-self-healer.test.ts': 'argv 级进程识别是被测物：1 条真 bash 阳性 + 其余注入 ps 输出（二波裁决形态）',

  'apps/electron/main/logs/__tests__/main-logger.test.ts': 'performance.now 作轮询 deadline 时钟（fake Date 下 Date.now 冻结会死循环），非时延断言',
  'apps/electron/main/logs/__tests__/stderr-sink-rotation.test.ts': 'performance.now 作轮询 deadline 时钟（同上），非时延断言',
  // —— 既有专用门（方向 = 手动/凭证门，非集成门控） ——
  'packages/zcode-subagent-cli/src/__tests__/zcode-engine.live.test.ts': 'ENGINE_CONFORMANCE_LIVE 手动真机门（默认 skip，env 显式开启才 spawn）',
  'packages/runtime/src/__tests__/infra/subagent-control/real-engine-integration.test.ts': 'TAIJI_SKIP_REAL_ENGINE_E2E 既有专用门（CI-only 定位，E2E-CTRL 域登记）',
  'packages/runtime/src/__tests__/equivalence/session-manager-full-e2e.test.ts': 'real-pi 串行尾组 + REAL_PI_READY 凭证门（文件在 REAL_PI_TESTS 池，同步检查另有守卫）',
}

const TEST_FILE_RE = /\.test\.(ts|mjs)$|\.spec\.ts$/
// e2e 层（Playwright 真实 app 层）不归单测层防线管：其超时预算/真实交互属 e2e 语义，
// 触发与登记纪律走 docs/testing/e2e-map.json，不按单测判据拦。只扫测试文件本体
// （*.test.* / *.spec.*）——__tests__/ 下的 helper/fixture/探针不扫：门控语义由
// 消费它们的测试文件承载（pi-fixture.ts / fake-engine.ts / probes/*.mjs 属此类）。
const E2E_PATH_RE = /(^|\/)e2e\//

const CHILD_PROC_IMPORT_RE = /from\s+['"]node:child_process['"]/
const CHILD_PROC_CALL_RE = /\b(spawnSync|execFileSync|spawn|execFile|fork)\s*\(/
const UNAMBIGUOUS_CALL_RE = /\b(spawnSync|execFileSync)\s*\(/
const GATE_IMPORT_RE =
  /import\s*\{[^{}]*\bINTEGRATION_TESTS_ENABLED\b[^{}]*\}\s*from\s+['"][^'"]*integration-gate(\.local)?(\.ts)?['"]/
const TIMEOUT_RE = /\b(?:test)?[Tt]imeout\s*[:=]\s*(\d[\d_]*)/g
const WAITFOR_TIMEOUT_RE = /waitFor\((?:[^()]|\([^()]*\))*?timeout\s*:\s*(\d[\d_]*)/g
const PERF_RE = /\bperformance\.now\s*\(|\bprocess\.hrtime\b/

const num = (s) => Number.parseInt(String(s).replace(/_/g, ''), 10)

function collectTargets(args) {
  if (args.includes('--all')) {
    const out = execFileSync('git', ['ls-files'], { cwd: PROJECT_ROOT, encoding: 'utf8' })
    return out.split('\n').filter((f) => TEST_FILE_RE.test(f) && !E2E_PATH_RE.test(f))
  }
  if (args.length > 0) return args
  const out = execFileSync(
    'git',
    ['diff', '--cached', '--name-only', '--diff-filter=ACMR'],
    { cwd: PROJECT_ROOT, encoding: 'utf8' },
  )
  return out
    .split('\n')
    .filter((f) => TEST_FILE_RE.test(f) && !E2E_PATH_RE.test(f) && !f.includes('node_modules'))
}

/** @returns {string[]} 命中的信号描述（空 = 通过） */
function scanFile(rel) {
  const abs = resolve(PROJECT_ROOT, rel)
  if (!existsSync(abs)) return []
  const text = readFileSync(abs, 'utf8')
  const flattened = text.replace(/\s+/g, ' ')
  // 挂了集成门控的文件 = 已受 sanction：真进程调用与门控组预算（含大 timeout）属
  // 集成组语义，其代价由 CI 慢用例门禁 + e2e-map E2E-INTEG 登记看护，不在本检查拦。
  if (GATE_IMPORT_RE.test(flattened)) return []
  const hits = []

  const callsChildProc = CHILD_PROC_CALL_RE.test(flattened)
  const importsChildProc = CHILD_PROC_IMPORT_RE.test(flattened)
  if (callsChildProc && (importsChildProc || UNAMBIGUOUS_CALL_RE.test(flattened))) {
    hits.push(
      'X1 真子进程调用（node:child_process）但未挂集成门控——按 docs/TEST-STRATEGY.md「新写测试判据」挂 TAIJI_TEST_INTEGRATION 门控（import INTEGRATION_TESTS_ENABLED + describe.skipIf），或确属合法例外时在 .githooks/check-test-extremes.mjs 的 EXEMPT 表登记理由',
    )
  }

  let m
  TIMEOUT_RE.lastIndex = 0
  while ((m = TIMEOUT_RE.exec(flattened)) !== null) {
    if (m[1] !== undefined && num(m[1]) >= 5000) {
      hits.push(`X2 显式 timeout ≥5000ms（${m[1]}）——预算膨胀不是解法：确定性化、缩数据量或挂门控（判据见 docs/TEST-STRATEGY.md「新写测试判据」）`)
      break
    }
  }
  WAITFOR_TIMEOUT_RE.lastIndex = 0
  while ((m = WAITFOR_TIMEOUT_RE.exec(flattened)) !== null) {
    if (m[1] !== undefined && num(m[1]) >= 1000) {
      hits.push(`X3 waitFor 显式 timeout ≥1000ms（${m[1]}）——等待窗口无完成信号保证，改确定性 flush / 注入完成信号（「异步等待写法」节）`)
      break
    }
  }
  if (PERF_RE.test(flattened)) {
    hits.push('X4 performance.now()/process.hrtime 断言素材——性能水位断言（类型 g）移集成门控组或 bench，不进默认单测层')
  }
  return hits
}

function main() {
  const targets = collectTargets(process.argv.slice(2))
  const problems = []
  for (const raw of targets) {
    // 路径归一化：仓库内路径转仓库相对（EXEMPT 表与输出的口径），仓库外（自测
    // fixture 等）保持绝对路径。
    const abs = resolve(PROJECT_ROOT, raw)
    const rel = abs.startsWith(`${PROJECT_ROOT}/`) ? relative(PROJECT_ROOT, abs) : abs
    if (EXEMPT[rel] !== undefined) continue
    if (!TEST_FILE_RE.test(rel) || E2E_PATH_RE.test(rel)) continue
    for (const hit of scanFile(rel)) problems.push(`  ${rel}\n      ${hit}`)
  }
  if (problems.length > 0) {
    console.error('[check-test-extremes] 检出单测层极端形态（判据 = docs/TEST-STRATEGY.md「新写测试判据」）:')
    console.error(problems.join('\n'))
    console.error('  [恢复动作] 确定性同步化 / 缩数据量 / 挂 TAIJI_TEST_INTEGRATION 门控 / 删冗余；')
    console.error('            锁或进程语义本身是被测物等合法例外，在 .githooks/check-test-extremes.mjs 的 EXEMPT 表登记理由。')
    process.exit(1)
  }
  const skipped = targets.filter((f) => EXEMPT[f] !== undefined).length
  console.log(`[check-test-extremes] OK（扫描 ${targets.length} 个测试文件${skipped > 0 ? `，${skipped} 个豁免` : ''}，零极端形态）`)
}

main()
