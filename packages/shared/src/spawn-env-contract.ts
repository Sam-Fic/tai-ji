/**
 * 出站 env 契约 SSOT（runtime 及 main 孵化子进程时「给什么 / 不给什么」）。
 *
 * 与入站白名单的关系（双向边界契约，详见 docs/architecture/env-propagation-boundary.md §3.2/§3.5-D2）：
 * - 入站白名单 SSOT ENV_WHITELIST_PREFIXES（constants.ts:72，pre-commit
 *   check_env_whitelist_sync.py 检查其唯一性）回答「外部环境哪些东西准许进来」——管准入；
 * - 本文件的出站契约回答「我（runtime/main）身上的东西哪些允许跟随 spawn 出去」——管出站。
 *   两问不同维度、正交共存；出站侧不改变入站白名单任何内容。
 *
 * 治理原则（设计文档 §3.1 第一原则）：一个变量能否出站，取决于它在 pi 子树内有没有
 * 消费证据；没有任何消费证据的产品变量，默认不许出站（deny-by-default 起步 + forward
 * 须附消费锚点）。扩展 deny 或 forward 清单前必读该文档 §3.5 决策 D1/D3 的证据要求。
 */

/**
 * 出站剥除清单：无论下游如何组装，这些键绝不允许出现在 runtime/main 主动孵化的
 * 子进程 env 中。成员只增不减、增删须过评审（危害证据入档，见附录 A 探针记录）。
 *
 * 当前 4 项：首版 2 个实证害项（设计文档 D3）对应受害案例 §1.2；第 3 项 raw mirror
 * 随 M3 增补（引擎自身合法读取、task pi 零消费，方向说明见下方成员注释）；第 4 项
 * runtime 实例标识随 connection-datasync-ssot §6.1 增补（生命周期标志族）。
 */
export const SPAWN_ENV_OUTBOUND_DENY_LIST: readonly string[] = [
  /**
   * 进程自身生命周期标志（「我是怎么被拉起来的」），生产消费者全部位于 runtime 进程
   * 自身（isPackaged() 判定六处），pi 子树零消费。泄漏危害有探针 P1 实锤：
   * `TAIJI_AGENT_PACKAGED=1 bash scripts/validate-runtime-bundle.sh` → exit 1，
   * `[6/6] [runtime] fatal: subagent control server init failed: Bundled pi binary not found`
   * ——隔离 runtime 继承污染标志后 boot 即按打包态 findPackagedPi 解析不存在的捆绑
   * 二进制，直接挡死产品内的 git commit（设计文档 §1.2 受害链全文）。
   */
  'TAIJI_AGENT_PACKAGED',
  /**
   * WS 鉴权令牌（main 注入给 runtime 的凭证）。pi 子树零消费；凭证暴露 P2 活体取证：
   * 打包版会话 bash 内 `printenv | grep TAIJI_RUNTIME_TOKEN` 直见 hex 令牌——任意
   * git hook / npm script 等后代进程均可读取 WS 凭证（安全级危害）。
   */
  'TAIJI_RUNTIME_TOKEN',
  /**
   * [M3 relay-spawn-transport D4/D6] 引擎 raw mirror 通道标志：runtime 交给引擎进程
   * 的「fd 3 是 raw stdout 镜像通道」L0 注入键，合法消费者只有引擎进程自身（引擎
   * tap child.stdout 写 fd 3 供 GUI 实时流）。task pi（顶层/嵌套）零消费——泄漏会把
   * 镜像语义误推给任务侧并暴露 runtime 引擎托管拓扑，出站一律剥除。引擎自身收取
   * 不受影响（runtime 在 buildEngineChildEnv 之后 L0 显式注入，剥除发生在注入之前）；
   * 刻意不进 ENGINE_ENV_DENY_LIST（引擎自己要读，deny 即自断）。
   */
  'TAIJI_ENGINE_RAW_MIRROR',
  /**
   * [connection-datasync-ssot §6.1] runtime 实例标识：supervisor 每次 spawn 与 token
   * 同点签发的生命周期标志（main 写入 runtime env），合法消费者只有 runtime 进程自身
   * （auth 成功应答回传），pi 子树零消费——泄漏会让后代进程持有已死实例的陈旧标识，
   * 与 TAIJI_AGENT_PACKAGED 同属「进程生命周期标志不出站」族。
   */
  'TAIJI_RUNTIME_ID',
]

// ─────────────────────────────────────────────────────────────────────────────
// 出站子进程 env 构建器（docs/architecture/env-propagation-boundary.md §5-U2 的唯一实现点）。
// U3 主链路接线起，实现从 runtime infra/spawn-env.ts 归位本契约文件：main 进程 B2
// 边界（safe-env 薄封装）需要同款过滤/extras 组合能力但不吃 deny 兜底（见
// composeChildEnvBase JSDoc 的边界分层说明），跨包复用的唯一合理归属地是契约 SSOT 同文件。
// runtime 的 infra/spawn-env.ts 是本实现的门面 re-export（保持既有 import 路径）。
//
// 三步语义：
// 1. prefixes 过滤父 env 为基座（缺省 = shared 入站白名单 SSOT）——R2：Node spawn 的
//    env 是整体替换语义，必须以过滤后的父 env 为基座、禁止从空对象起拼，否则
//    PATH/HOME 静默丢失（故障形态远距离爆炸：hooks 里 `git: command not found`）；
// 2. merge extras——undefined 值 = 显式删除语义，对齐 main 侧 safe-env.ts 既有约定
//    （dev 清理 shell 残留标志的既有行为）；
// 3. apply SPAWN_ENV_OUTBOUND_DENY_LIST 剔除——deny-by-default 兜底，与调用方怎么
//    组装无关地保证生命周期标志 / 凭证不出产品边界。
//
// 红线 R1/R3：纯函数，绝不读写 process.env 本体——一切输入经参数注入（runtime 自身
// 有六处 isPackaged() 消费点读本进程 env，污染本体即全局事故；CJS bundle 约束下也无
// 任何 import.meta/静态路径依赖）。不 mutate 入参对象，返回全新对象（「spread 副本上
// 删」范式的函数化，参照 runtime 既有 buildChildEnv 先例）。
//
// prefix 匹配语义与各进程既有 buildSafeEnv 一致：仅 key.startsWith(prefix)。
// [S4] 该判定已覆盖 key === prefix 的精确匹配场景（s.startsWith(s) === true）。
import { ENV_WHITELIST_PREFIXES, PRESET_FALLBACK_ENV_KEYS } from './constants'

/** buildOutboundChildEnv / composeChildEnvBase 入参。 */
export interface BuildOutboundChildEnvOptions {
  /** 父进程 env 快照（调用方显式注入；约定可传 process.env 引用但本函数绝不改写它） */
  parentEnv: Record<string, string | undefined>
  /** 强制注入/覆盖的键；值为 undefined 时执行删除语义 */
  extras?: Record<string, string | undefined>
  /** 基座前缀白名单（main 进程 B2 边界传 [...SSOT, 'ELECTRON_'] 扩展）；缺省用 shared SSOT */
  prefixes?: readonly string[]
}

/**
 * 基座组装层（三步语义的前两步）：prefixes 过滤父 env → merge extras（undefined=删除）。
 * 【不含 deny 兜底】——供「deny 键本身是下游合法输入」的产品内部边界专用：唯一使用方是
 * main→runtime 边界（apps/electron/main/supervisor/safe-env.ts），其 extras 注入的
 * TAIJI_AGENT_PACKAGED / TAIJI_RUNTIME_TOKEN 正是 runtime 进程自身的合法输入（isPackaged()
 * 六处判定消费 + WS 鉴权），直调完整构建器会在打包态把它们剥掉导致应用瘫痪。
 * 出站对外孵化路径一律走 buildOutboundChildEnv（含 deny 步骤 3），不得直接消费本函数。
 */
export function composeChildEnvBase(opts: BuildOutboundChildEnvOptions): Record<string, string> {
  const prefixes = opts.prefixes ?? ENV_WHITELIST_PREFIXES
  // 大小写不敏感匹配：Windows 进程 env 键形如 SystemRoot / ComSpec / ProgramFiles，
  // 而白名单登记的是大写形——大小写敏感的 startsWith 会把这些 Windows ambient 键
  // 静默剥掉，导致新收编的 spawn 调用点（git schannel / cmd wrapper 等）在 Windows
  // 上失败。env 键在 Windows 语义本就不区分大小写，故统一 lower-case 比较。
  const loweredPrefixes = prefixes.map(p => p.toLowerCase())

  // 步骤 1：白名单过滤父 env 为基座（undefined 值天然不放行）
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(opts.parentEnv)) {
    if (value === undefined) continue
    const loweredKey = key.toLowerCase()
    if (loweredPrefixes.some(prefix => loweredKey.startsWith(prefix))) out[key] = value
  }

  // 步骤 2：merge extras——undefined = 显式删除（safe-env.ts 同款语义）
  if (opts.extras !== undefined) {
    for (const [key, value] of Object.entries(opts.extras)) {
      if (value !== undefined) out[key] = value
      else delete out[key]
    }
  }

  return out
}

/**
 * 在已构建的 env 副本上执行 deny 清单兜底剥除（原地删键）。模块私有分层：唯一调用方
 * 是本文件 buildOutboundChildEnv；对外不暴露——外部接线点必须走含兜底的完整终态接口，
 * 禁止单独消费 deny 步骤造成半成品 env 出站。
 */
function applyOutboundDenyList(env: Record<string, string>): void {
  for (const denied of SPAWN_ENV_OUTBOUND_DENY_LIST) {
    delete env[denied]
  }
}

/** 构建可直接作为 spawn/execFile/fork options.env 使用出站环境（含 deny 兜底终态）。 */
export function buildOutboundChildEnv(opts: BuildOutboundChildEnvOptions): Record<string, string> {
  const out = composeChildEnvBase(opts)
  applyOutboundDenyList(out)
  return out
}

/** forward 参考清单的单条目形态：只作文档性登记，不参与任何运行时过滤。 */
export interface SpawnEnvForwardEntry {
  /** 变量名（多变量族以基名 + 通配说明登记） */
  name: string
  /** 进入 pi 子树的途径（哪个边界注入，或依赖入站白名单继承） */
  injectionPath: string
  /** pi 子树内消费锚点（forward 依据；行号为本分支 grep 复核值，源码漂移后须回查） */
  piConsumerAnchors: readonly string[]
  /**
   * pi 子树之外的跨界消费锚点（可选）。凡条目经 spawn 链进入非 pi 子树的 taiji
   * 自有进程（如 builtin 插件宿主），其消费点登记在此——与 piConsumerAnchors 分开
   * 持，避免把「插件宿主读同一键」误记成 pi 子树消费证据。
   */
  nonPiConsumerAnchors?: readonly string[]
}

/**
 * forward 参考清单（B 组四项 + U0 核实增补一项）：合法跨界功能契约变量的证据档案。
 *
 * 【参考文档性质导出】本清单不参与过滤——runtime→pi 的实际放行仍由入站白名单前缀
 * 匹配决定（白名单含裸前缀，凡消费锚点成立的变量天然在列）；本清单的价值是把
 * 「为什么这个变量允许跨界」的证据集中在一处，供未来审计与 deny 扩容评审引用。
 *
 * U0-② 结论（维持原判，LOG_LEVEL 族不入本清单）：TAIJI_LOG_LEVEL / TAIJI_LOG_MAX_BYTES /
 * TAIJI_LOG_KEEP_DAYS 在 extensions/ 全目录生产代码零命中（extension-logger 仅读
 * TAIJI_AGENT_DEBUG），消费者仅 runtime 进程自身（infra/logger.ts:53/:55/:119）——
 * 属 runtime 自身行为开关，无跨界消费证据。
 */
export const SPAWN_ENV_FORWARD_REFERENCE: readonly SpawnEnvForwardEntry[] = [
  {
    name: 'PI_CODING_AGENT_DIR',
    // 非 TAIJI_ 前缀，白名单 PI_ 整域准入后 ambient 值可随链流转，但目录权威值恒由
    // 各派发链终态强制写入覆盖（见 injectionPath），不依赖白名单继承
    injectionPath: '主会话链 = B3 显式追加（pi-rpc buildPiOutboundEnv env.PI_CODING_AGENT_DIR = piAgentDir，'
      + 'rpc-client.ts start() 接线）；引擎链 = core 发现管线 EngineClient identityEnv L0 注入'
      + '（engine-inspect-package.ts piHostedAgentDirIdentityEnv，2026-10-23 裁决：taiji 派发的'
      + 'pi 参数一切由 taiji 控制，配置目录对齐 <dataDir>/agent）；builtin 插件宿主链 = '
      + 'plugin-host.ts pluginHostPiAgentDirEnv（fork 与 Worker 两宿主，值经 shared '
      + 'getPiAgentDir() 现算，extras/spread 后置覆盖 ambient 值）',
    piConsumerAnchors: [
      'extensions/taiji/host-bridge/src/system-prompt/index.ts:77（process.env.PI_CODING_AGENT_DIR 直读，上推两级同源推导 dataDir）',
      '全 extensions 面经 pi 导出的 getAgentDir() 间接消费（如 llm-shared/src/config.ts:8 注释点名禁止自实现路径推导，须尊重 PI_CODING_AGENT_DIR）',
      'pi-subagent-cli engine-query.ts resolvePiAgentDir（引擎查询范围数据目录）',
    ],
    nonPiConsumerAnchors: [
      // 2026-11-01 dmg-r1-12：scheduler-manager 任务库面板原经相对路径直引 shared
      // paths.ts 的 env 缺省形态取 agentDir（resources/plugins 不在 shared 准入检查
      // 扫描根，消费侧边界无机器拦截）——改为只读本登记键，值由宿主强制写入。
      'resources/plugins/scheduler-manager/index.ts（resolveAgentDir 读 process.env.PI_CODING_AGENT_DIR，拼 scheduler 任务库分片路径）',
    ],
  },
  {
    name: 'TAIJI_AGENT_DEBUG',
    injectionPath: 'B3 白名单放行（裸 TAIJI_ 前缀）',
    piConsumerAnchors: [
      'extensions/shared/ext-kit/src/logger/index.ts:342（fileLog gate：process.env.TAIJI_AGENT_DEBUG !== "1" 即 no-op）',
      'extensions/universal/subagent-workflow/src/execution/subagent-service.ts:392（debug 分支启用）',
    ],
  },
  {
    name: 'TAIJI_GLOBAL_AGENTS_DIR',
    injectionPath: 'B3 白名单放行（裸 TAIJI_ 前缀）',
    piConsumerAnchors: [
      'extensions/taiji/host-bridge/src/system-prompt/index.ts:91（resolveGlobalAgentsDir 全局 agents 目录 override）',
    ],
  },
  {
    name: 'TAIJI_ZCODE_CLI',
    injectionPath: 'B3 白名单放行（裸 TAIJI_ 前缀）',
    // [W11] 锚点回写（W12 拖尾子项①）：core 内建 engines/zcode 已删，生产消费点
    // 迁引擎包（registration.ts 的缺省 deps 组装）+ core D8 薄壳 createZcodeEngine
    // 的 deps.cliPath 等价通道（原 inproc 回退分支的 env 读取已删）。
    piConsumerAnchors: [
      'packages/zcode-subagent-cli/src/registration.ts:40（zcode CLI 路径 override，引擎孵化外部 CLI）',
      'packages/subagent-core/src/execution/engine/d8-compat.ts createZcodeEngine deps.cliPath（D8 薄壳等价通道）',
    ],
  },
  {
    // git ssh remote（git@github.com:…）的 ssh-agent 认证通道：OpenSSH 经
    // SSH_AUTH_SOCK 连接 agent。不在白名单前缀内，故由 npm-git-installer /
    // shell-runner / git-executor 的 extras 显式 forward（值检查：父 env 未设置
    // 时不注入）；消费锚点 = git 的 ssh 子进程（libssh2/OpenSSH 标准行为）。
    name: 'SSH_AUTH_SOCK',
    injectionPath:
      'extras 显式转发（infra/installers/npm-git-installer.ts pickProxyExtras，'
      + 'shell-runner.ts / git-executor.ts 同源复用）',
    piConsumerAnchors: [
      'git clone git@… / git fetch / git push 的 ssh 子进程（OpenSSH agent 协议标准消费）',
    ],
  },
  {
    // F1b（设计 `mode-system-composer-density` §7.5 E4 的 trace 披露面）：
    // 模式定义不可得、本次回落 builtin:full 启动的事实（原悬空 id + 回落目标），随 spawn
    // 出站 env 传到 pi 子进程，由 @zhushanwen/pi-host-bridge（trace 子开关）写入
    // `taiji:system-prompt` entry 的 presetFallback 字段。非回落路径写空串显式清除
    // （防白名单继承的父 env 陈旧值造成假披露）。
    name: `${PRESET_FALLBACK_ENV_KEYS.FROM} / ${PRESET_FALLBACK_ENV_KEYS.TO}`,
    injectionPath:
      'extras 显式注入（runtime launch-params.ts buildPresetFallbackEnv → RpcClientOptions.env → '
      + 'ProcessManager.createSession → rpc-client start → buildPiOutboundEnv → buildOutboundChildEnv）；'
      + '名 SSOT = shared constants.ts PRESET_FALLBACK_ENV_KEYS（extension 侧按字面量镜像）',
    piConsumerAnchors: [
      'extensions/taiji/host-bridge/src/trace/index.ts:readPresetFallbackFromEnv 读 process.env'
      + '（经 TraceEnv.getPresetFallback DI 进 trace.ts，回落时写入 entry.presetFallback）',
    ],
  },
  {
    // provider-instances 设计：实例凭据可以是 `$ENV_VAR` 模板（provider-instances.json 各实例
    // 的 apiKey 值；实例不携带请求头，引用名只来自 apiKey），由 pi 进程解析凭据时从自己的进程
    // 环境展开。用户凭据变量名不在
    // 白名单前缀内（如 ANTHROPIC_API_KEY），不放行则 runtime 侧判「已配置」而 pi 鉴权失败
    // （设置页显示已配置、会话不可用）。变量名随用户配置变化，无法静态登记——按引用名动态
    // 放行，最小暴露面：只放行被引用且 runtime 进程里确有值的变量；deny 清单键仍被
    // buildOutboundChildEnv 终态剥除。
    name: '<dataDir>/provider-instances.json 实例凭据 $ENV 模板引用的变量（按引用名动态放行）',
    injectionPath:
      'runtime spawn 装配链（infra/pi/rpc-client start）从实例清单读通道取引用名'
      + '（pi-provider-store getProviderInstanceCredentialEnvNames → ProviderInstancesStore.listSync，'
      + '启用实例 apiKey 引用），经 @zhushanwen/pi-rpc buildPiOutboundEnv 的 instanceEnvNames '
      + '入参按名转发（pi-rpc 不读实例清单），值取 parentEnv、未设置不注入 '
      + '→ buildOutboundChildEnv extras 合入后 deny 兜底）；模板语法与 runtime 凭据 resolver 同源'
      + '（pi-rpc config-value-template）',
    piConsumerAnchors: [
      '@earendil-works/pi-coding-agent dist/core/provider-composer.js composeApiKeyAuth.resolve → '
      + 'dist/core/resolve-config-value.js resolveConfigValueOrThrow（扩展注册 apiKey 的模板展开读 pi 进程 env）',
      'extensions/universal/provider-live-sync/src/instances-bridge.ts（实例 apiKey 原样透传注册，'
      + '$ENV 由 pi 原生解析，桥不展开）',
    ],
  },
]
