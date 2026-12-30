#!/usr/bin/env node
/**
 * check-test-extremes.mjs —— 单测层极端形态静态检查（判据权威 = docs/TEST-STRATEGY.md
 * 「新写测试判据」节；2026-10 单测层整治后立的提交时防线）。
 *
 * 拦四类可静态判定的信号（staged 测试文件，全量命中判红）：
 *   X1 真子进程调用但未挂集成门控 —— 文件调用 node:child_process 的
 *      spawn/execFile/spawnSync/execFileSync/fork，且文件内无
 *      skipIf(...INTEGRATION_TESTS_ENABLED...) 实际门控包裹调用（仅 import 门控符号
 *      不免检——P1-6 绕过 C 收紧；门控符号载体 = test-guard/integration-gate.ts 或
 *      包内 local 副本）。判据第③档：真进程面必须挂 TAIJI_TEST_INTEGRATION 门控
 *      （或登记 EXEMPT 说明合法例外）。文件头 @real-impl 块注释注解与集成
 *      门控同等地位（P6 真测：默认档不收集、pnpm test:real / real-tests-map 调度，
 *      注解合法性由 scripts/check-real-tests-map.mjs 校验）——scanHits 直接免检。
 *   X2 显式 timeout ≥5000ms —— `(test)?Timeout[:=]` 数值 ≥5000（含下划线数字 30_000）。
 *      预算膨胀是负载症状的止痛药；需要的不是预算，是确定性化或挂门控。
 *   X3 vi.waitFor 显式 timeout ≥1000ms —— 等待窗口无完成信号保证，1000ms 以上即第③档形态。
 *   X4 performance.now() / process.hrtime 断言素材 —— 性能水位断言（类型 g）归门控组/bench。
 *
 * helper 双向扫描（2026-12 增量；防「把极端形态挪进 helper 绕开本检查」的逃逸）：
 *   ① staged 测试文件 → 解析其一阶本地 import（相对路径 + 仓库常见 alias），对解析到的
 *      测试语境 helper（__tests__|test|test-guard|fixtures|mocks|helpers|probes 等语境，
 *      生产源码不扫——X1-X4 判据只约束测试层）做同一套信号扫描。
 *   ② staged 非测试文件（helper）→ 反向找出一阶引用它的仓内测试文件（git grep
 *      --untracked 按 basename 检索候选——未跟踪的新测试文件也纳入，防「helper 先
 *      提交、测试文件写好未 add」的两提交顺序绕过（P1-6 A）——候选再用 import 解析
 *      精确过滤），对「引用测试文件本体 + 其一阶 helper」做同一套信号扫描。
 *   ③ 双向扫描的判红口径 = 只对「相对 HEAD 新增的命中」判红（git diff HEAD -U0 引入的
 *      行才红；存量形态维持原豁免语义不重报，避免启用双向扫描后对既有 helper 批量重报）。
 *      文件不在任何 git 仓库 / 不在 HEAD（新文件）/ git 失败 → 全部行按新增处理（保守判红）。
 *      已知边界（概率防线，设计 §5.1）：只扫一阶引用；staged 新测试文件挂到存量 spawn
 *      helper 时 helper 形态非新增，不判红——多层任一命中即拦，不做绝对证明承诺。
 *   import 解析说明：相对路径 + alias 尽力解析（alias 表从各包 vite/vitest.config.ts 的
 *      resolve.alias 尽力提取，静态解析不了的条目——变量值 / 复杂表达式——跳过）；
 *      解析不了的 import（外部包、无法静态定位的 alias）一律忽略，不阻断。
 *
 * 三种运行形态：
 *   无参        = hook 模式：扫 git staged 的测试文件 + staged helper 的反向引用链
 *   文件路径参数 = 独立模式：只扫给定文件（自测用；测试文件与 helper 同样走双向逻辑）
 *   --all      = 全仓模式：扫 git ls-files 的全部测试文件（EXEMPT 表盘点用，不做双向）
 *
 * 豁免：EXEMPT 表按仓库相对路径登记，逐条附理由；命中豁免的文件跳过全部信号
 * （既有条目均为测试文件路径，语义不变；helper 也可按路径登记新条目）。双向扫描的
 * 产物同时受「触发测试文件」与「产物自身」两处 EXEMPT 登记约束。
 * 不设独立 SKIP_* 开关（R1 后惯例，总开关 SKIP_ALL_CHECKS 兜底）。
 */
import { readFileSync, existsSync, statSync, realpathSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { resolve, dirname, relative, join, basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { TEST_FILE_RE } from '../scripts/test-file-patterns.mjs'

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
  'extensions/universal/base-tools/src/enhance/__tests__/notify.test.ts': null,
  'extensions/universal/base-tools/src/enhance/__tests__/pending-reconcile.test.ts': null,
  'packages/extension-protocol/src/background-task-process.test.ts': null,
  'packages/pi-subagent-cli/src/__tests__/spawn-runner.test.ts': null,
  'packages/pi-subagent-cli/src/__tests__/ui-request-queue.test.ts': null,
  'packages/runtime/test/cli-error-envelope.integration.test.ts': null,
  'packages/runtime/src/services/__tests__/services-misc.part19.real.test.ts': null,
  'packages/subagent-core/src/execution/__tests__/execute-nesting.test.ts': null,
  'packages/subagent-core/src/execution/engine/__tests__/conformance/contract-suite.test.ts': null,
  'packages/subagent-core/src/execution/engine/__tests__/conformance/static-spawn-guard.test.ts': null,
  'packages/subagent-engine-sdk/src/__tests__/cli-entry.test.ts': null,
  'packages/ui/src/features/chat/__tests__/markdown.test.ts': null,

  // zcode-engine.test.ts 拆分产物（abort/dispose 分片）：vi.waitFor 预算随迁自原文件的
  // 存量登记（等的是真 fake app-server 子进程的 create/send 流水，非新增形态）。
  'packages/zcode-subagent-cli/src/__tests__/zcode-engine.abort-dispose.test.ts': null,
}
for (const k of Object.keys(STOCK)) STOCK[k] = '存量：二波清单外文件（2026-10-22 盘点登记），信号待后续波次处置（确定性化/挂门控/豁免细分）'

const EXEMPT = {
  ...STOCK,
  // chat-log static-scan-base helper（filelog 完备性机检的增量扫描底座）：diffFromBase =
  // execFileSync('git', ['diff', '--name-only']) 只读基线判定（tree-plant root 记录优先），
  // 毫秒级确定性返回、无进程等待窗口、无网络——非「真进程面」用例形态（C05-F1 mkfifo
  // 同款豁免取向）。测试文件按分支原形态 import 门控符号；helper 路径在此登记豁免。
  'packages/core/probes/chat-log/static-scan-base.mjs': 'X1 豁免（只读 git diff 基线扫描，确定性非真进程面）',
  // resume-retry 用户取消用例（0.13.9 CI 归因改造：固定 80ms 盲等在慢 CI 上早于
  // create/send 落账 → create×0 假失败）：取消前等 fake app-server 子进程把 create/send
  // 写进流水文件——运行日志是子进程异步写，无 flush 注入点，条件轮询是唯一确定性通道；
  // 5s 预算随迁 abort-dispose 同族（等的是子进程流水非时钟）。
  'packages/zcode-subagent-cli/src/__tests__/zcode-engine.resume-retry.test.ts': 'X3 豁免（waitFor 5s）：等 fake app-server 子进程 create/send 流水落账（运行日志异步写无 flush 注入点，条件轮询是唯一确定性通道），预算随迁 abort-dispose 同族存量登记',
  // C05-F1（prune-attacks card05）：FIFO 置换 registry.json 是被测物本身（攻击形态复现），
  // 非「真进程面」用例——mkfifo 由 spawnSync 一次调出（毫秒级确定性返回，无进程等待窗口），
  // 断言目标是 readRegistry 立即抛错不挂起（修复前的缺陷形态正是挂起）；挂集成门控会让
  // 该防线本地不跑、mutation 自检失效，故登记。
  'packages/extension-protocol/src/integration-fs-bundle.test.ts': 'X1 豁免：mkfifo 置换攻击形态是被测物本身（C05-F1），spawnSync 毫秒级确定性返回无等待窗口',
  // --budgets 对账模式（E2E-PIPE-35 同族）：execFileSync(node, [check-slow-tests.mjs, ...]) 的
  // 断言目标 = 检查器 CLI 自身的退出码三态与 --json 输出契约——被测物就是这次子进程调用的
  // 结果，node 冷启动毫秒级、fixture 全在 tmpdir，零外部依赖零等待窗口；挂集成门控会让
  // workflow 消费方的契约回归脱离默认档防线。
  'scripts/__tests__/check-slow-tests.test.mjs': 'X1 豁免：execFileSync 调 check-slow-tests.mjs 自身，CLI 退出码与 --json 契约是被测物（E2E-PIPE-35 同族），毫秒级确定性零等待',
  // 一行安装脚本单测：spawnSync 调 install.sh / install.ps1 的离线工具模式（清单解析、
  // 镜像选择、sha256 校验、GitCode 最新版解析），被测物就是脚本自己的函数——夹具全在仓库内，
  // 零网络零安装，子进程确定性返回；挂集成门控会让安装脚本的回归脱离默认档防线。
  'scripts/__tests__/install-scripts.test.mjs': 'X1 豁免：spawnSync 调 install.sh / install.ps1 离线工具模式，解析、镜像选择与 sha256 校验函数是被测物，确定性零网络零安装',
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
  // spawn-event-adapter.test.ts 已并入 spawn-runner.test.ts（round-G spawn 链四合一）——
  // 原 X2 误报键（30000 是 UI 请求 payload 业务字段）随内容迁移，由 spawn-runner 的 STOCK
  // 存量条目继续覆盖，无独立豁免义务。
  // —— STOCK 三波处置（2026-12-03）误报细目：断言的「生产超时选项值」与 mock 实例方法命中 ——
  // trash 5s 是断言的生产 execFileSync timeout 选项（锁 D4-3 量级契约），非测试预算；
  // child_process/fs/os 全 vi.mock，零真进程零真 fs（junit 实测 max 0.04s）
  'packages/runtime/src/infra/system/__tests__/system.test.ts': 'X2 误报：5000 是断言的 trash CLI 生产 execFileSync timeout 选项值（D4-3 量级契约），非测试预算；文件内 child_process/fs 全 vi.mock',
  // spawn 命中是 node-pty vi.mock 的实例方法调用（svc.spawn，pty 全 mock）；execFileSync
  // vi.fn 兜底锁零子进程；real fs 仅 tmp 小文件确定性落盘（毫秒级）
  'packages/runtime/src/services/session/__tests__/session-lifecycle.part12.real.test.ts': 'X1 误报：spawn 命中是 node-pty vi.mock 实例方法调用（svc.spawn），execFileSync 已 vi.fn 兜底，零真子进程；real fs 仅 tmp 小文件',
  // Config API 的业务 fixture 值（configStore.set('timeout', 5000) 断言配置读写透传），非测试预算
  'packages/runtime/src/services/plugin-service/__tests__/plugin.part14.real.test.ts': 'X2 误报：5000 是 Config API 业务 fixture 值（configStore.set 断言读写透传），非测试预算；RPC client / worker port 全 mock',
  // 10_000 是断言的 openUrlInSystemBrowser 生产 execFile timeout 选项值（出站契约锁），非测试预算
  'packages/runtime/src/services/session/__tests__/session-lifecycle.part9.real.test.ts': 'X2 误报：10_000 是断言的 openUrlInSystemBrowser 生产 execFile timeout 选项值（出站契约锁），非测试预算；execFile 全 mock',
  // —— ④ performance.now 非断言性消费：确定性时钟 mock（X4 假阳性：performance.now 被 vi.spyOn 全控，非真实计时断言） ——
  'packages/ui/src/primitives/__tests__/sheet.test.ts': 'Sheet 拖拽手势测试的时钟全控 mock——happy-dom 的 PointerEvent 构造函数自身消费 performance.now() 做 timeStamp，须 spyOn mock 后事件构造与 handler 共享同一时钟源，速度 = dy/durationMs 断言才确定性成立；是确定性化手段，非性能水位断言',
  // 静态检查规则单测的夹具字符串（被测输入文本不是可执行代码，亦无 timing 断言）
  'packages/subagent-core/src/workflow/__tests__/static-check.test.ts': 'X4 误报：performance.now() 是静态检查规则 clock_access 的夹具源码字符串（被测输入文本，不执行、无计时断言）',
  // transport-local.test.ts 已删（382c73f6f 用例合并入 engine-client.test.ts，该文件挂
  // 集成门控后 scanFile 直接跳过）——原豁免键随之移除，无承接豁免义务。
  // model-switch-history 的 FIFO 占位用例（G2-1 防御回归）：spawnSync('mkfifo') 只为构造
  // 非常规文件占位本身（被测物 = findModelChangeBaselineBefore 对 FIFO 的降级路径），非
  // 集成进程依赖——同步建一个 FIFO 即返回，确定性无外部服务；挂集成门控会让默认档失去
  // 该防御回归（FIFO 挂起回归正是要在默认档常态验证的）。
  'packages/runtime/src/services/session/__tests__/session-history.part7.real.test.ts': 'X1 豁免：spawnSync(mkfifo) 构造非常规文件占位本身是被测物（FIFO 降级防御回归），同步系统调用、确定性零外部依赖；挂集成门控会让默认档失去该防御回归',
  // 同上形态：remote-hosts 存档路径被换成 FIFO（含符号链接指向 FIFO）时 RemoteHostStore
  // 构造不得阻塞（main.ts 模块顶层构造，阻塞即应用启动卡死），被测物 = 读前 lstat 降级路径。
  'apps/electron/main/test/remote-link-host-store.test.ts': 'X1 豁免：spawnSync(mkfifo) 构造非常规文件占位本身是被测物（存档路径为 FIFO 时启动不得阻塞的降级回归），同步系统调用、确定性零外部依赖；挂集成门控会让默认档失去该防御回归',
  // 同上形态：attachment-store 的 sidecar FIFO 占位用例（RV2-1 删除路径补口回归）：
  // segments.json 被换成 FIFO 时 removeAttachment 不挂死、按 unverifiable 保守拒删，
  // 被测物 = 读侧 readRegularFileSync 守卫对 FIFO 的降级路径（裸 readFileSync 会永久阻塞，
  // 目录占位无法区分新旧实现，只有 FIFO 能复现挂起缺陷形态）；同步建一个 FIFO 即返回，
  // 确定性零外部依赖；挂集成门控会让默认档失去该防御回归。
  'packages/runtime/src/services/session/__tests__/attachment-store.test.ts': 'X1 豁免：spawnSync(mkfifo) 构造 sidecar 占位本身是被测物（删除路径 FIFO 挂死防线回归），同步系统调用、确定性零外部依赖；挂集成门控会让默认档失去该防御回归',
  // —— ④ performance.now 非断言性消费：轮询时钟（fake Date 用例下 Date.now 冻结的替代），非性能断言 ——
  // —— 检查器黑盒自测（spawn 检查脚本本体，亚秒级） ——
  'scripts/__tests__/check-test-extremes.test.mjs': '本检查器黑盒自测（spawn 检查器本体，单处 <300ms）',
  'scripts/__tests__/check-test-blind-wait.test.mjs': '盲等检查器黑盒自测（每处 spawn <300ms，裁决保留）',
  'scripts/__tests__/check-mock-cycle.test.mjs': 'mock 求值环检查器黑盒自测（spawn 检查器本体，亚秒级）',
  'scripts/__tests__/check-chat-entrance-registry.test.mjs': 'chat-enter 登记门禁黑盒自测（spawn 检查器本体 + --root fixture，单处 <300ms）',
  // mock 求值环检查器本体（helper 名含 mock 词被 helper 语境命中）：execFileSync 仅 git 只读调用
  // （ls-files/grep 取扫描范围），确定性无进程等待窗口（static-scan-base 同款豁免取向）
  'scripts/check-mock-cycle.mjs': 'X1 豁免：检查器本体的 git 只读调用（ls-files/grep 反查），确定性无等待窗口',
  // pi-fixture 本体 = 真 pi 进程 fixture（消费方 equivalence 测试族挂 TAIJI_TEST_INTEGRATION/
  // FAUX 门控）；execFileSync(ps) 为账本收割的 ppid 事实查询（一次性同步查询，非进程等待面）
  'packages/runtime/src/__tests__/equivalence/pi-fixture.ts': 'X1 豁免：fixture 本体合法真进程面（消费方挂集成门控），execFileSync(ps) 为账本收割 ppid 事实查询',

  'scripts/__tests__/check-prompt-outposts.test.mjs': '出站调用点检查黑盒自测（fixture 由被测脚本常量生成，spawn 亚秒级）',
  'scripts/__tests__/check-domain-type-path.test.mjs': '检查器黑盒自测（spawn 检查脚本本体，亚秒级）',
  'scripts/__tests__/check-host-strip-env-keys-sync.test.mjs': '宿主剥离键三方对账检查器黑盒自测（spawn 检查脚本本体，fixture 全在 tmpdir 自建自删，亚秒级确定性零外部依赖）',
  'scripts/__tests__/check-log-level-ssot.test.mjs': '日志级别词表 SSOT 对拍检查器黑盒自测（spawn 检查脚本本体 + --root tmpdir fixture 自建自删，亚秒级确定性零外部依赖）',
  // —— X4 量级特征断言（非敏感性性能水位）：V1 批加载冷读计时看守 ——
  'packages/runtime/src/services/session/__tests__/session-history.part6.real.test.ts': '量级特征断言（X4 误报类）：拦批加载抑制失效的秒级回潮（设计锚点 11-12s 形态 vs 实测 3ms），阈值取毫秒级上界×两个数量级余量——机制坏了才红、负载波动不红；系启动设计 V1 验收的 CI 看守用例，挂门控会失去看守意义',
  // —— 重写 u-foundation 新增检查器黑盒自测（同款 spawn 本体形态，2026-10-31） ——
  'scripts/__tests__/check-testid-parity.test.mjs': 'testid 对账检查器黑盒自测（spawn 检查脚本本体，亚秒级）',
  'scripts/__tests__/check-test-typecheck-coverage.test.mjs': 'typecheck 覆盖对账检查器黑盒自测（spawn 检查脚本本体，亚秒级）',
  'scripts/__tests__/check-shared-module-admission.test.mjs': 'shared 模块准入检查器黑盒自测（spawn 检查脚本本体，亚秒级）',
  'scripts/__tests__/run-affected-e2e-ci.test.mjs': 'on-diff e2e CI 消费器黑盒自测（spawn 被测脚本本体，亚秒级）',
  // —— 重写 u-m0 新增 S2 diff 工具黑盒自测（同款 spawn 被测脚本形态，2026-10-31） ——
  // —— e2e 手动门资产（TAIJI_E2E_UPDATER 门控，拆分自 updater.test.ts，E2E-UPDATER-01 登记） ——
  'apps/electron/main/test/updater.e2e.test.ts': 'e2e 手动门资产（X1+X2）：真子进程（dmg 挂载/真实 bash/updater 二进制）与 60s 预算（真实下载端到端含中断注入）是被测物语义本身，TAIJI_E2E_UPDATER 门控（非 INTEGRATION 族，同文件双档拆分自 updater.test.ts）；执行走 e2e-map E2E-UPDATER-01 的 on-diff/手动命令',
  'scripts/__tests__/check-domain-slices.test.mjs': '域切分守卫黑盒自测（spawn 检查脚本本体，亚秒级，沿检查器自测先例）',
  'scripts/__tests__/check-test-results.test.mjs': 'junit 聚合检查黑盒自测（spawn 检查脚本本体，亚秒级）',
  'scripts/__tests__/check-test-junit-parity.test.mjs': 'junit 守恒工具黑盒自测（spawn 工具本体，亚秒级）',
  // —— workspace 双布局定位（2026-11 普通仓库布局回退）：git 仅作 fixture 构建工具 ——
  'scripts/__tests__/merge-state.test.mjs': 'X1 豁免：git 仅作 fixture 构建工具（tmp 内 git init/worktree add 搭真实 .git 结构供 git-common-dir 回退解析，被测物 = findWorkspaceRoot/mainWorktreePath 纯函数逻辑，非进程语义）；确定性、整套 16 用例实测 1.4s；tmp 自建自删，手工伪造 .git 结构不可靠（git 内部结构有版本约束）且测的是假结构',
  'scripts/__tests__/check-global-slot-keys.test.mjs': '检查器黑盒自测（spawn 检查脚本本体，亚秒级）',
  'scripts/__tests__/check-workflow-scripts.test.mjs': '检查器黑盒自测（spawn 检查脚本本体，亚秒级；脚本内经 tsx/esm api 加载 TS 源是被测链路本身，tmp fixture 自建自删）',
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
  'packages/runtime/src/infra/subagent-control/__tests__/subagent-control.part2.real.test.ts': 'TAIJI_SKIP_REAL_ENGINE_E2E 既有专用门（CI-only 定位，E2E-CTRL 域登记）',
  'packages/runtime/src/__tests__/equivalence/session-manager-full-e2e.test.ts': 'real-pi 串行尾组 + REAL_PI_READY 凭证门（文件在 REAL_PI_TESTS 池，同步检查另有守卫）',
}

// L6 后缀统一：测试文件判定正则单源自 scripts/test-file-patterns.mjs（与 vitest 默认
// include 全集对齐；本文件旧正则 /\.test\.(ts|mjs)$|\.spec\.ts$/ 漏 .test.tsx / .spec.mjs 等后缀）。
// e2e 层（Playwright 真实 app 层）不归单测层防线管：其超时预算/真实交互属 e2e 语义，
// 触发与登记纪律走 docs/testing/e2e-map.json，不按单测判据拦。
const E2E_PATH_RE = /(^|\/)e2e\//

// helper 语境判定：双向扫描只作用于「测试语境里的非测试文件」（__tests__ / test / test-guard /
// fixtures / mocks / helpers / probes 等目录段，或文件名含 helper/fixture/mock/fake/stub/probe/
// shim 词根）。生产源码即便被测试一阶 import 也不扫——X1-X4 判据只约束测试层，扫生产源码
// 会把 spawn/timeout/performance.now 的合法生产用法批量误报。语境之外是已知漏检面（概率防线）。
const HELPER_EXT_RE = /\.(mts|cts|[cm]?[jt]sx?|vue)$/
const HELPER_PATH_RE = /(^|\/)(__tests__|tests?|test-guard|fixtures|mocks|helpers|probes|fakes|stubs)\//
const HELPER_NAME_RE = /(^|[^A-Za-z0-9])(helper|fixture|mock|fake|stub|probe|shim)s?([^A-Za-z0-9]|$)/i

function isHelperArtifact(rel) {
  return !TEST_FILE_RE.test(rel) && HELPER_EXT_RE.test(rel) && (HELPER_PATH_RE.test(rel) || HELPER_NAME_RE.test(basename(rel)))
}

const CHILD_PROC_IMPORT_RE = /from\s+['"]node:child_process['"]/
const CHILD_PROC_CALL_RE = /\b(spawnSync|execFileSync|spawn|execFile|fork)\s*\(/
const UNAMBIGUOUS_CALL_RE = /\b(spawnSync|execFileSync)\s*\(/
// 门控免检判定（P1-6 绕过 C 收紧）：仅 import 门控符号不再整文件免检——须文件内
// 存在 skipIf( 实参引用 INTEGRATION_TESTS_ENABLED 的实际门控包裹调用（压平文本上
// 匹配，括号平衡近似容一层嵌套，同 WAITFOR_TIMEOUT_RE 风格）。区间级精确归属（只免
// 门控 describe/test 块内的信号）不做：regex 解析不了块平衡，同文件门控区间外的
// 信号仍随整文件放行——与一阶引用边界同级的概率防线。
const GATED_WRAP_RE = /skipIf\s*\((?:[^()]|\([^()]*\))*?INTEGRATION_TESTS_ENABLED/
// P6 真测 sanctioned：只认文件头部首个块注释内的 @real-impl 注解（原始 text 检测——
// flattenWithMap 不剥注释，但注解判定按「文件头」语义限定在首个块注释，正文注释里
// 的 @real-impl 不构成免检）。与 GATED_WRAP_RE 同等地位，命中即整文件免检。
const REAL_IMPL_HEADER_RE = /^\s*\/\*\*([\s\S]*?)\*\//
const TIMEOUT_RE = /\b(?:test)?[Tt]imeout\s*[:=]\s*(\d[\d_]*)/g
const WAITFOR_TIMEOUT_RE = /waitFor\((?:[^()]|\([^()]*\))*?timeout\s*:\s*(\d[\d_]*)/g
const PERF_RE = /\bperformance\.now\s*\(|\bprocess\.hrtime\b/

const num = (s) => Number.parseInt(String(s).replace(/_/g, ''), 10)

// —— git 增量口径（双向扫描判红用）：文件相对 HEAD 新增的行号集合 ——

const toplevelCache = new Map()
// macOS tmpdir 是符号链接（/var/... → /private/var/...）：git toplevel 返回 realpath，
// 而调用方路径未必——所有与 git toplevel 相关的路径比较/相对化前先 canonical 化。
function realpathOrSelf(abs) {
  try {
    return realpathSync(abs)
  } catch {
    return abs
  }
}

// git commit 运行 hook 时注入 GIT_DIR（worktree gitdir）；git 对「GIT_DIR 已设、
// GIT_WORK_TREE 未设」的裁决是 cwd 即 worktree 顶层——本文件按调用方 cwd 解析仓库的
// git 子进程（rev-parse/show/diff/grep 的 cwd = 被扫文件目录或仓库根）在该环境下拿到
// 的「顶层」是调用目录本身，相对 HEAD 基线解析错位（git show 128 → headNewLines
// 返回 null → 存量形态按保守全红上报，双向扫描的增量语义失效）。git 子进程统一剥离
// 仓库定位三变量，保留 GIT_INDEX_FILE（--cached 须读到本次提交的真实索引）；各调用
// cwd 均在仓内，discovery 经 .git 文件解析回同一仓库。
function repoDiscoveryEnv() {
  const env = { ...process.env }
  delete env.GIT_DIR
  delete env.GIT_WORK_TREE
  delete env.GIT_COMMON_DIR
  return env
}

function gitToplevel(dir) {
  if (toplevelCache.has(dir)) return toplevelCache.get(dir)
  let top = null
  try {
    top = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: dir,
      encoding: 'utf8',
      env: repoDiscoveryEnv(),
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim() || null
  } catch {
    top = null
  }
  toplevelCache.set(dir, top)
  return top
}

const newLinesCache = new Map()
/**
 * @returns {Set<number>|null} 相对 HEAD 新增的行号集合；null = 无法建立基线（不在 git 仓库 /
 *   文件不在 HEAD / git 失败），全部行按新增处理（保守判红）
 */
function headNewLines(abs) {
  if (newLinesCache.has(abs)) return newLinesCache.get(abs)
  const result = computeHeadNewLines(abs)
  newLinesCache.set(abs, result)
  return result
}

function computeHeadNewLines(abs) {
  const real = realpathOrSelf(abs)
  const dir = dirname(real)
  const top = gitToplevel(dir)
  if (!top) return null
  const relToTop = relative(top, real)
  try {
    // git 统一以仓库根为 cwd：diff 的 pathspec 相对 cwd 解析（相对文件目录会解析错位），
    // HEAD: 路径恒为仓库根相对
    execFileSync('git', ['show', `HEAD:${relToTop}`], { cwd: top, encoding: 'utf8', env: repoDiscoveryEnv(), stdio: ['ignore', 'pipe', 'ignore'] })
  } catch {
    return null
  }
  let diff
  try {
    diff = execFileSync('git', ['diff', 'HEAD', '-U0', '--', relToTop], {
      cwd: top,
      encoding: 'utf8',
      env: repoDiscoveryEnv(),
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
  } catch {
    return null
  }
  const added = new Set()
  for (const m of diff.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
    const start = Number(m[1])
    const count = m[2] === undefined ? 1 : Number(m[2])
    for (let i = start; i < start + count; i += 1) added.add(i)
  }
  return added
}

// —— import 解析（一阶本地 import；尽力而为，解析不了的一律忽略） ——

/** 提取静态 import / export-from / 动态 import / require 的 specifier */
function parseImportSpecifiers(text) {
  const specs = new Set()
  const patterns = [
    /\bfrom\s*['"]([^'"]+)['"]/g,
    /\bimport\s*['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ]
  for (const re of patterns) {
    for (const m of text.matchAll(re)) specs.add(m[1])
  }
  return [...specs]
}

const RESOLVE_SUFFIXES = [
  '', '.ts', '.tsx', '.mts', '.cts', '.mjs', '.js', '.cjs', '.jsx',
  '/index.ts', '/index.tsx', '/index.mts', '/index.cts', '/index.mjs', '/index.js', '/index.cjs', '/index.jsx',
]

function expandSpecifierCandidates(base) {
  // TS 惯例：specifier 写 .js/.mjs/.cjs 实指 .ts 源（allowJs 仓内互见）；无后缀按后缀表探测
  const stem = base.replace(/\.(js|mjs|cjs|jsx)$/, '')
  return [...new Set([base, stem].flatMap((p) => RESOLVE_SUFFIXES.map((ext) => p + ext)))]
}

/** 「同仓文件」口径 = 位于 importer 所属 git 仓库（仓内即本仓库；自测 fixture 在临时仓库同判） */
function isInRepoFile(abs, repoTop) {
  if (!abs.startsWith(`${repoTop}/`)) return false
  if (abs.includes('node_modules')) return false
  try {
    return statSync(abs).isFile()
  } catch {
    return false
  }
}

// alias 表：从各包 vite/vitest.config.ts 的 resolve.alias 尽力提取。静态解析不了的条目
// （值引用变量如 piStub、复杂表达式）跳过；整表构建失败（git 不可用等）退化为空表，
// 相对路径解析不受影响。首次调用后缓存。
let aliasTableCache = null
function getAliasTable() {
  if (aliasTableCache) return aliasTableCache
  const table = []
  try {
    const out = execFileSync('git', ['ls-files'], { cwd: PROJECT_ROOT, encoding: 'utf8', env: repoDiscoveryEnv(), maxBuffer: 64 * 1024 * 1024 })
    const configs = out
      .split('\n')
      .filter((f) => /(^|\/)(vite|vitest)\.config\.(ts|mts|mjs|js)$/.test(f))
    for (const cfg of configs) {
      const abs = join(PROJECT_ROOT, cfg)
      let text
      try {
        text = readFileSync(abs, 'utf8')
      } catch {
        continue
      }
      try {
        parseAliasEntries(text, dirname(abs), table)
      } catch {
        // 单个 config 解析失败不影响整体（尽力而为）
      }
    }
  } catch {
    // git 不可用 → 空 alias 表
  }
  aliasTableCache = table
  return table
}

/** 截取 `alias:` 后平衡的 {} / [] 块文本 */
function extractAliasBlock(text) {
  const m = /(^|[^\w$])alias\s*:\s*([{\[])/.exec(text)
  if (!m) return null
  const open = m[2]
  const close = open === '{' ? '}' : ']'
  let depth = 0
  for (let i = m.index + m[0].length - 1; i < text.length; i += 1) {
    if (text[i] === open) depth += 1
    else if (text[i] === close) {
      depth -= 1
      if (depth === 0) return text.slice(m.index + m[0].length - 1, i + 1)
    }
  }
  return null
}

/** 模板插值 `${...resolve(__dirname|dir, 'rel')}...` 中的路径段解析为绝对路径 */
function resolveReplacement(raw, configDir) {
  let v = raw.replace(/\$\{[^}]*?['"]([^'"]+)['"][^}]*?\}/g, (_, p) => resolve(configDir, p))
  if (v.includes('${')) return null // 含未解析变量（piStub 等），放弃该条
  return v
}

function parseAliasEntries(text, configDir, table) {
  const block = extractAliasBlock(text)
  if (!block) return
  // 对象形态：'@': resolve(__dirname, 'src') / "typebox": path.resolve(dir, "mocks/x.ts")
  const resolveEntry =
    /['"]([^'"]+)['"]\s*:\s*(?:path\.)?resolve\(\s*(?:__dirname|[A-Za-z_$][\w$]*)\s*,\s*['"]([^'"]+)['"]\s*\)/g
  for (const m of block.matchAll(resolveEntry)) {
    table.push({ find: m[1], target: resolve(configDir, m[2]) })
  }
  // 对象形态（纯字符串值）：'@taiji/shared': '../shared/src'
  const plainEntry = /['"]([^'"]+)['"]\s*:\s*['"]([^'"]+)['"]/g
  for (const m of block.matchAll(plainEntry)) {
    const [, name, value] = m
    if (table.some((e) => e.find === name)) continue
    if (value.startsWith('.')) table.push({ find: name, target: resolve(configDir, value) })
  }
  // 数组形态：{ find: 'str' | /re/, replacement: '...' | `...$1` }
  const arrayEntry =
    /\{\s*find\s*:\s*(\/((?:[^/\\\n]|\\.)+)\/[a-z]*|['"]([^'"]+)['"])\s*,\s*replacement\s*:\s*([`'"])([\s\S]*?)\4/g
  for (const m of block.matchAll(arrayEntry)) {
    const regexLiteral = m[1]
    const regexBody = m[2]
    const stringFind = m[3]
    const target = resolveReplacement(m[5], configDir)
    if (target === null) continue
    if (regexBody !== undefined) {
      try {
        // 保留原 flags 但去掉 g/y（有状态匹配会让 .test 跨条目漂移）
        const flags = (regexLiteral.match(/\/([a-z]*)$/) ?? [])[1]?.replace(/[gy]/g, '') ?? ''
        table.push({ find: new RegExp(regexBody, flags), target })
      } catch {
        // 非法正则跳过
      }
    } else if (stringFind !== undefined) {
      table.push({ find: stringFind, target })
    }
  }
}

/** @returns {string|null} 解析到的仓内绝对路径；解析不了返回 null（ importer 不在任何 git 仓库时一律不解析） */
function resolveSpecifier(spec, importerAbsRaw) {
  // 与 git toplevel（realpath 口径）做前缀比较，importer 先 canonical 化（macOS tmpdir 符号链接）
  const importerAbs = realpathOrSelf(importerAbsRaw)
  const repoTop = gitToplevel(dirname(importerAbs))
  if (!repoTop) return null
  let base = null
  if (spec.startsWith('.')) {
    base = resolve(dirname(importerAbs), spec)
  } else if (spec.startsWith('/')) {
    // 仓库根相对形态（vite root 语义），尽力还原
    base = join(repoTop, spec)
  } else {
    for (const entry of getAliasTable()) {
      let candidate = null
      if (typeof entry.find === 'string') {
        if (spec === entry.find || spec.startsWith(`${entry.find}/`)) {
          candidate = entry.target + spec.slice(entry.find.length)
        }
      } else if (entry.find.test(spec)) {
        candidate = spec.replace(entry.find, entry.target)
      }
      if (candidate !== null && isInRepoFile(candidate, repoTop)) return candidate
      // 别名展开后还需后缀探测（如 '@taiji/shared/paths' → src/paths.ts）
      if (candidate !== null) {
        const hit = expandSpecifierCandidates(candidate).find((p) => isInRepoFile(p, repoTop))
        if (hit) return hit
      }
    }
    return null // 外部包 / 无法解析的 alias → 忽略
  }
  return expandSpecifierCandidates(base).find((p) => isInRepoFile(p, repoTop)) ?? null
}

/** @returns {{abs: string, spec: string}[]} 一阶本地 import 解析到的仓内文件 */
function resolveFirstOrderImports(fileAbs) {
  let text
  try {
    text = readFileSync(fileAbs, 'utf8')
  } catch {
    return []
  }
  const seen = new Set([fileAbs])
  const out = []
  for (const spec of parseImportSpecifiers(text)) {
    const resolved = resolveSpecifier(spec, fileAbs)
    if (!resolved || seen.has(resolved)) continue
    seen.add(resolved)
    out.push({ abs: resolved, spec })
  }
  return out
}

/** 方向①：测试文件一阶 import 里的测试语境 helper（非测试文件本体不重复扫） */
function resolveFirstOrderHelpers(testAbs) {
  return resolveFirstOrderImports(testAbs)
    .map((r) => ({ abs: r.abs, rel: relative(PROJECT_ROOT, r.abs) }))
    .filter((r) => !E2E_PATH_RE.test(r.rel) && !TEST_FILE_RE.test(r.rel) && isHelperArtifact(r.rel))
}

// —— 反向引用（方向②）：找出仓内一阶引用本 helper 的测试文件 ——

const MAX_REVERSE_CANDIDATES = 200 // basename 检索候选上限（控制 pre-commit 工作量；解析后精确过滤）

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * @returns {{abs: string, rel: string}[]} 一阶 import 引用 helperAbs 的仓内测试文件。
 * 仓库口径 = helperAbs 所属 git 仓库（仓内即本仓库；自测 fixture 可在临时仓库）。最佳努力：
 * 先 git grep --untracked basename（+ 反向 alias 名）取候选（未跟踪新测试文件也纳入，
 * P1-6 绕过 A），再用 import 解析精确过滤；候选截断上限内。
 */
function findReferencingTests(helperAbs) {
  const real = realpathOrSelf(helperAbs)
  const top = gitToplevel(dirname(real))
  if (!top) return []
  const base = basename(real).replace(/\.[cm]?[jt]sx?$/, '')
  const patterns = [`['\\"][^'\\"]*${escapeRegExp(base)}(\\.(ts|tsx|mts|cts|js|jsx|mjs|cjs))?['\\"]`]
  for (const entry of getAliasTable()) {
    // 解析目标恰为本 helper 的 string alias 也作为检索词（正则 alias 无法反查，忽略）
    if (typeof entry.find === 'string' && resolve(entry.target) === resolve(real)) {
      patterns.push(`['\\"]${escapeRegExp(entry.find)}['\\"]`)
    }
  }
  let grepOut = ''
  try {
    // --untracked：未跟踪的新测试文件也纳入反向检索（P1-6 绕过 A——helper 先提交、
    // 引用它的测试文件写好未 add 时，tracked-only 检索断掉反向链）；ignore 文件仍排除
    const args = ['grep', '--untracked', '-I', '-l', '-E']
    for (const p of patterns.slice(0, 12)) args.push('-e', p)
    grepOut = execFileSync('git', args, { cwd: top, encoding: 'utf8', env: repoDiscoveryEnv(), maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] })
  } catch (e) {
    if (e.status === 1) return [] // git grep 无匹配
    return [] // git 失败 → 反向链不可用（尽力而为）
  }
  const candidates = grepOut
    .split('\n')
    .filter((f) => TEST_FILE_RE.test(f) && !E2E_PATH_RE.test(f) && !f.includes('node_modules'))
    .slice(0, MAX_REVERSE_CANDIDATES)
  const refs = []
  for (const cand of candidates) {
    const abs = join(top, cand)
    if (!existsSync(abs)) continue
    const imports = resolveFirstOrderImports(abs).map((r) => r.abs)
    if (!imports.includes(real)) continue
    const rel = abs.startsWith(`${PROJECT_ROOT}/`) ? relative(PROJECT_ROOT, abs) : abs
    refs.push({ abs, rel })
  }
  return refs
}

// —— 信号扫描：返回带行号的结构化命中（既有 staged 测试文件路径仍按全量命中判红，
// 消费其 message 字符串；双向扫描消费 lines 做相对 HEAD 的增量过滤） ——

/** 压平空白并记录压平文本 → 原文偏移映射（供命中行号定位） */
function flattenWithMap(text) {
  let flat = ''
  const map = []
  let i = 0
  while (i < text.length) {
    if (/\s/.test(text[i])) {
      while (i < text.length && /\s/.test(text[i])) i += 1
      flat += ' '
      map.push(i - 1)
    } else {
      flat += text[i]
      map.push(i)
      i += 1
    }
  }
  return { flat, map }
}

/**
 * @returns {{signal: string, lines: number[], message: string}[]} 命中信号；空 = 通过
 * （挂了集成门控的文件 = 已受 sanction：真进程调用与门控组预算（含大 timeout）属
 * 集成组语义，其代价由 CI 慢用例门禁 + e2e-map E2E-INTEG 登记看护，不在本检查拦）
 */
function scanHits(rel) {
  const abs = resolve(PROJECT_ROOT, rel)
  if (!existsSync(abs)) return []
  const text = readFileSync(abs, 'utf8')
  const headerMatch = REAL_IMPL_HEADER_RE.exec(text)
  if (headerMatch !== null && /@real-impl\b/.test(headerMatch[1])) return []
  const { flat, map } = flattenWithMap(text)
  // 门控免检 = 存在 skipIf(...INTEGRATION_TESTS_ENABLED...) 实际门控包裹调用（仅
  // import 门控符号不满足——P1-6 绕过 C 收紧）
  if (GATED_WRAP_RE.test(flat)) return []
  const lineStarts = [0]
  for (let i = 0; i < text.length; i += 1) if (text[i] === '\n') lineStarts.push(i + 1)
  const lineOf = (flatIdx) => {
    const orig = map[Math.min(flatIdx, map.length - 1)]
    let lo = 0
    let hi = lineStarts.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (lineStarts[mid] <= orig) lo = mid
      else hi = mid - 1
    }
    return lo + 1
  }
  const hits = []

  const calls = [...flat.matchAll(new RegExp(CHILD_PROC_CALL_RE.source, 'g'))]
  const imports = [...flat.matchAll(new RegExp(CHILD_PROC_IMPORT_RE.source, 'g'))]
  if (calls.length > 0 && (imports.length > 0 || UNAMBIGUOUS_CALL_RE.test(flat))) {
    hits.push({
      signal: 'X1',
      lines: [...calls, ...imports].map((m) => lineOf(m.index)),
      message:
        'X1 真子进程调用（node:child_process）但未挂集成门控——按 docs/TEST-STRATEGY.md「新写测试判据」挂 TAIJI_TEST_INTEGRATION 门控（import INTEGRATION_TESTS_ENABLED + describe.skipIf），或确属合法例外时在 .githooks/check-test-extremes.mjs 的 EXEMPT 表登记理由',
    })
  }

  const x2 = [...flat.matchAll(TIMEOUT_RE)].filter((m) => m[1] !== undefined && num(m[1]) >= 5000)
  if (x2.length > 0) {
    hits.push({
      signal: 'X2',
      lines: x2.map((m) => lineOf(m.index)),
      message: `X2 显式 timeout ≥5000ms（${x2[0][1]}）——预算膨胀不是解法：确定性化、缩数据量或挂门控（判据见 docs/TEST-STRATEGY.md「新写测试判据」）`,
    })
  }
  const x3 = [...flat.matchAll(WAITFOR_TIMEOUT_RE)].filter((m) => m[1] !== undefined && num(m[1]) >= 1000)
  if (x3.length > 0) {
    hits.push({
      signal: 'X3',
      lines: x3.map((m) => lineOf(m.index)),
      message: `X3 waitFor 显式 timeout ≥1000ms（${x3[0][1]}）——等待窗口无完成信号保证，改确定性 flush / 注入完成信号（「异步等待写法」节）`,
    })
  }
  const x4 = [...flat.matchAll(new RegExp(PERF_RE.source, 'g'))]
  if (x4.length > 0) {
    hits.push({
      signal: 'X4',
      lines: x4.map((m) => lineOf(m.index)),
      message: 'X4 performance.now()/process.hrtime 断言素材——性能水位断言（类型 g）移集成门控组或 bench，不进默认单测层',
    })
  }
  return hits
}

/** 既有口径（staged 测试文件本体）：命中即红，返回 message 字符串 */
function scanFile(rel) {
  return scanHits(rel).map((h) => h.message)
}

/** 双向扫描口径：只对产物相对 HEAD 新增的命中判红；产物或触发测试文件被豁免则整链跳过 */
function scanIncremental(triggerRel, artifact, report) {
  if (EXEMPT[artifact.rel] !== undefined || EXEMPT[triggerRel] !== undefined) return
  const hits = scanHits(artifact.rel)
  if (hits.length === 0) return
  const newLines = headNewLines(artifact.abs)
  for (const hit of hits) {
    if (newLines !== null && !hit.lines.some((l) => newLines.has(l))) continue // 存量形态不重报
    report(
      `${artifact.rel}|${hit.signal}`,
      `  ${artifact.rel}\n      ${hit.message}\n      （helper 双向扫描：经 ${triggerRel} 的一阶引用关联，仅相对 HEAD 新增的形态判红）`,
    )
  }
}

function collectTargets(args) {
  if (args.includes('--all')) {
    const out = execFileSync('git', ['ls-files'], { cwd: PROJECT_ROOT, encoding: 'utf8', env: repoDiscoveryEnv() })
    return out.split('\n').filter((f) => TEST_FILE_RE.test(f) && !E2E_PATH_RE.test(f))
  }
  if (args.length > 0) return args
  // hook 模式取全部 staged 文件（测试文件直扫 + helper 反向引用链），分区在 main 做
  const out = execFileSync(
    'git',
    ['diff', '--cached', '--name-only', '--diff-filter=ACMR'],
    { cwd: PROJECT_ROOT, encoding: 'utf8', env: repoDiscoveryEnv() },
  )
  return out.split('\n').filter((f) => f.length > 0 && !f.includes('node_modules'))
}

/** 路径归一化 + 分桶：EXEMPT 计 skipped，e2e 跳过，其余分测试 / helper 两桶。 */
function partitionTargets(targets, testTargets, helperTargets) {
  let skipped = 0
  for (const raw of targets) {
    // 路径归一化：仓库内路径转仓库相对（EXEMPT 表与输出的口径），仓库外（自测
    // fixture 等）保持绝对路径。
    const abs = resolve(PROJECT_ROOT, raw)
    const rel = abs.startsWith(`${PROJECT_ROOT}/`) ? relative(PROJECT_ROOT, abs) : abs
    if (EXEMPT[rel] !== undefined) {
      skipped += 1
      continue
    }
    if (E2E_PATH_RE.test(rel)) continue
    if (TEST_FILE_RE.test(rel)) testTargets.push({ abs, rel })
    else if (isHelperArtifact(rel)) helperTargets.push({ abs, rel })
  }
  return skipped
}

function main() {
  const targets = collectTargets(process.argv.slice(2))
  const problems = []
  const reported = new Set()
  const report = (key, text) => {
    if (!reported.has(key)) {
      reported.add(key)
      problems.push(text)
    }
  }
  const testTargets = []
  const helperTargets = []
  const skipped = partitionTargets(targets, testTargets, helperTargets)

  // ① staged/指定测试文件：既有全量命中判红（格式与豁免语义不变）+ 一阶 helper 增量扫描
  for (const t of testTargets) {
    for (const hit of scanFile(t.rel)) problems.push(`  ${t.rel}\n      ${hit}`)
    for (const h of resolveFirstOrderHelpers(t.abs)) scanIncremental(t.rel, h, report)
  }
  // ② staged/指定 helper：反向找一阶引用它的测试文件，对「测试文件本体 + 其一阶 helper」
  //    按同一增量口径扫描（含 staged helper 自身的新增形态）
  for (const h of helperTargets) {
    for (const rt of findReferencingTests(h.abs)) {
      scanIncremental(h.rel, rt, report)
      for (const hh of resolveFirstOrderHelpers(rt.abs)) scanIncremental(h.rel, hh, report)
    }
  }

  if (problems.length > 0) {
    console.error('[check-test-extremes] 检出单测层极端形态（判据 = docs/TEST-STRATEGY.md「新写测试判据」）:')
    console.error(problems.join('\n'))
    console.error('  [恢复动作] 确定性同步化 / 缩数据量 / 挂 TAIJI_TEST_INTEGRATION 门控 / 删冗余；')
    console.error('            锁或进程语义本身是被测物等合法例外，在 .githooks/check-test-extremes.mjs 的 EXEMPT 表登记理由。')
    process.exit(1)
  }
  console.log(
    `[check-test-extremes] OK（扫描 ${testTargets.length} 个测试文件` +
      `${helperTargets.length > 0 ? ` + ${helperTargets.length} 个 helper 反向引用链` : ''}` +
      `${skipped > 0 ? `，${skipped} 个豁免` : ''}，零极端形态）`,
  )
}

main()
