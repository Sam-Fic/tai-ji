// 全仓测试 env 纯净度防线（宿主链路泄漏类净化——factory 单点注入）。
//
// 背景（2026-10-02 质量门禁双假红）：质量门禁经子代理会话编排时，测试运行在真实
// taiji/pi 子代理 shell 内，宿主注入的 PI_SUBAGENT_* 身份贯穿 env（键名单源 = SDK
// identity-env 的 SUBAGENT_IDENTITY_ENV，跨进程 spawn 时写入）被测试进程原样继承，
// 与「测试进程是根进程」的默认语义基线冲突，两处假红同根：
//   1. subagent-core：SubagentService.initSession 读 PI_SUBAGENT_SELF_SUBAGENT_ID 建
//      嵌套基线 → coldLookup 跨层归属检查误拒根层 record（成员复用 revive 假红）；
//   2. subagent-workflow：session_start 兜底维护轮读 PI_SUBAGENT_ROOT_CWD 推
//      recordsDir 编码段 → 锚进宿主真实 cwd 段（测试 seed 在 fake ctx cwd 段）→
//      裁剪轮扫空目录（retention 断言假红）。
// 主会话（根进程）shell 跑测恒绿、子代理 shell 跑测恒红——「间歇性」假象的来源是
// 运行者进程身份，不是时序竞态。
//
// 语义基线：测试进程 = 根进程（身份 env 未设）。用例内显式 stubEnv/set 模拟子进程
// 身份不受影响（本净化先于用户 setupFiles 与全部用例运行；vi.stubEnv 在净化后捕获
// 的原始值 = undefined，unstub 还原后仍是「未设」语义）。与各包既有 vitest.setup.ts
// 的同族净化幂等叠加（前缀 delete 重复执行无副作用）。
//
// 本文件不 import 源码模块（与 global-setup 同纪律）：前缀字面量与 SDK
// SUBAGENT_IDENTITY_ENV 对应，SDK 侧加新键时本前缀天然覆盖。
// TAIJI_PI_HOLDER_SOCKET：TaiJi 宿主 runtime 给 holder 模式 pi 用的 socket 路径，
// 泄漏进测试进程会让 holderMode() 误判 holder 分支（runtime rpc-client 族 bundle
// 无 sessionId 构造触发 holder tee 路径 fail-visible 抱错，宿主 shell 跑测才红）；
// holder 分支语义由 holder-channel.test.ts 用例内显式 stubEnv 专项承载，不受净化影响。

/** 宿主链路泄漏前缀（成员 = 子代理身份贯穿族）。 */
const HOST_IDENTITY_ENV_PREFIXES = ['PI_SUBAGENT_'] as const

/** 宿主链路泄漏的单键（不属 PI_SUBAGENT_ 前缀族，故单独列键）：
 * - TAIJI_AGENT_SUBAGENT：统一嵌套标记（SDK nesting-guard 的 NESTED_SPAWN_ENV，引擎
 *   spawn 链恒注入 "1"）。它是 isSubagentProcess（ext-guards）的判据锚，泄漏时生产
 *   代码的「subagent 进程降级」路径（如 smart-context R6 不注册工具不提醒）会把测试
 *   进程误判为引擎子代理，装配断言整面假红。
 * - TAIJI_PI_HOLDER_SOCKET：宿主 runtime 的 holder socket 地址（main → runtime 注入
 *   链）。测试进程继承后 holderMode() 翻成 'holder'，测 direct 模式 spawn 契约的用例
 *   （无 sessionId 构造 → holderSessionLogPath fail-visible 拒 spawn；有 sessionId
 *   构造 → 走 holder 分支绕开 mock spawn 捕获）全文件假红。需要 holder 行为的用例在
 *   用例内 stubEnv 自己的 socket 路径（净化先于用例运行，stub 不受影响），
 *   holder-channel.test.ts 即此形态。
 *
 * 两键泄漏都只在 taiji 宿主 / 子代理 shell 内跑测才红，主会话 shell 恒绿——与身份族
 * 同属「运行者进程身份决定红绿」的非确定性。
 * - TAIJI_AGENT_PI_EXECUTABLE：runtime 注入引擎 launch env 的锚定 pi 可执行文件（SDK
 *   L0 键，pi-invocation 分支 0 最高优先）。打包态 TaiJi 会话的子代理 shell 继承后，
 *   pi-subagent-cli 的 getPiInvocation 把 fake pi / node 入口形态全部改判为锚定 binary，
 *   run-spawn / spawn-runner / protocol-bin-e2e 真 spawn 用例整面假红（18 例，2026-12-15
 *   fix-workflow-resume 分支 coverage-gate 实证）；锚定行为由 pi-invocation.test.ts 分支 0
 *   用例内显式 set 承载，不受净化影响。
 *
 * 键集单一登记 = test-guard/host-strip-env-keys.json（gate 侧 scripts/quality-gates.mjs
 * 的 HOST_ONLY_ENV_KEYS 同表消费）；对账检查 = node scripts/check-host-strip-env-keys-sync.mjs
 * （登记表 ↔ 本字面量 ↔ gate 表三方字面量 grep 对账，漂移必红）。本文件保持不 import
 * 源码模块纪律，对账走字面量 grep 而非 import；新增宿主注入单键 = 登记表与本表同批补，
 * 漏改任一处必红。
 */
const HOST_IDENTITY_ENV_KEYS = ['TAIJI_AGENT_SUBAGENT', 'TAIJI_PI_HOLDER_SOCKET', 'TAIJI_AGENT_PI_EXECUTABLE'] as const

for (const prefix of HOST_IDENTITY_ENV_PREFIXES) {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith(prefix)) delete process.env[key]
  }
}
for (const key of HOST_IDENTITY_ENV_KEYS) {
  delete process.env[key]
}
