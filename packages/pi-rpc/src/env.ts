// src/env.ts
//
// pi 出站 env 组装（公共层）：buildPiOutboundEnv = extras 过滤 + 托管日志开关
// 恒注入 + 底层白名单构建器（DI）+ pi agent 目录隔离 + 实例凭据 `$ENV` 引用名放行。
//
// 来源（行为逐字等价提取，非重写）：runtime rpc-client.ts buildPiOutboundEnv
// （B3 出站契约收尾，docs/architecture/env-propagation-boundary.md §5-U3）。
//
// 底层 buildChildEnv 经依赖注入而非硬依赖：白名单过滤 + deny 兜底的构建器现状
// 是两份同形实现（@taiji/shared spawn-env-contract 供 runtime/main；subagent-core
// execution/pi/process/env.ts 供 runner 子进程链——本包 npm 独立发布不可依赖
// private 的 @taiji/shared，自包含约束见本仓 F9），本包不复刻第三份。runtime 接线
// 传 shared 版（C-proc-09 唯一构建点的过滤/deny 语义不变）；subagent-core 版的
// 缺省前缀镜像 shared 入站白名单、本地 deny ⊇ shared deny，由该包 env.test.ts
// 机器对账测试锁定。
//
// runner 子进程链不消费本函数（task pi 的子进程 env 走 subagent-core
// buildOutboundChildEnv + schema 就地派生注入的 PI_WORKFLOW_SCHEMA + deny 终态后的
// 身份 env 写回，无 pi agent 目录隔离需求——PI_CODING_AGENT_DIR 全局一份，无隔离池）。
//
// 实例凭据的 `$ENV` 引用名放行（provider-instances 设计）：实例 apiKey 可以是 `$ENV_VAR`
// 模板，由 pi 进程在解析凭据时从自己的进程环境展开（实例不携带请求头，引用名只来自 apiKey）。
// 白名单基座只放行前缀
// 成员与少数具名变量，用户凭据变量（如 ANTHROPIC_API_KEY）到不了 pi 子进程——runtime
// 侧凭据 resolver 用 runtime 进程的全量环境判「已配置」，pi 侧却鉴权失败（设置页显示
// 已配置、会话不可用）。故在唯一出站 choke point 按引用名放行：引用名由调用方注入
// （instanceEnvNames——runtime spawn 装配链从实例清单读通道现取），值从 parentEnv 取、
// 未设置不注入。本包不读实例清单、不持有其路径：清单的读写归 runtime 与 pi 侧实例桥，
// 本包只做「按名放行」。deny 清单键仍由底层构建器在 extras 合入之后剥除——引用了
// deny 键的实例也拿不到它。

/** 底层出站构建器形状（shared buildOutboundChildEnv / subagent-core 同形，DI 注入）。 */
export type BuildChildEnvFn = (opts: {
  parentEnv: NodeJS.ProcessEnv
  extras?: Record<string, string | undefined>
}) => Record<string, string | undefined>

export interface PiOutboundEnvOptions {
  parentEnv: NodeJS.ProcessEnv
  /** 调用方注入的 extras（undefined 值键跳过不写，见 buildPiOutboundEnv 注释）。 */
  extras?: Record<string, string | undefined>
  /** 底层白名单过滤 + deny 兜底构建器（shared / subagent-core 版由调用方注入）。 */
  buildChildEnv: BuildChildEnvFn
  /** taiji 托管 pi agent 目录（<dataDir>/agent/，pi-paths SSOT 推导后传入）。 */
  piAgentDir: string
  /**
   * 实例凭据 `$ENV` 模板引用的环境变量名（调用方从实例清单读侧取得后注入；缺省 = 无引用）。
   * 只收变量名：值由本函数从 parentEnv 取，引用名在 parentEnv 里未设置的键不注入。
   */
  instanceEnvNames?: Iterable<string>
}

/**
 * pi 子进程出站 env 组装（runtime 主链路 spawn 专用）。
 *
 * 顺序语义：白名单过滤父 env 为基座 → extras 整体覆盖（undefined 键跳过——
 * 「undefined=删除」语义属 main 侧 safe-env，跳过防上游误传 undefined 时吞掉
 * 白名单基座继承键，如 PATH 被删 → hooks 里 command not found）→
 * TAIJI_AGENT_EXT_LOG 恒注入 '1'（托管环境 extension-logger 落盘 INFO 级日志，
 * 不开放 extras 覆盖）→ PI_CODING_AGENT_DIR 指向托管 agent 目录（数据隔离，
 * 开发/打包统一 <dataDir>/agent/，不用系统 pi 的 ~/.pi/agent/）。
 */
export function buildPiOutboundEnv(opts: PiOutboundEnvOptions): NodeJS.ProcessEnv {
  const outboundExtras: Record<string, string> = {}
  for (const [key, value] of Object.entries(opts.extras ?? {})) {
    // 旧实现对 undefined extras 键跳过不写。保留跳过行为（R2 远距离爆炸防线）。
    if (value !== undefined) outboundExtras[key] = value
  }
  // 实例凭据 `$ENV` 引用名放行：名单由调用方注入；引用名在 parentEnv 里未设置的键不注入
  // （pi 侧同样展开失败，与 runtime 侧判据同向）。
  for (const name of opts.instanceEnvNames ?? []) {
    const value = opts.parentEnv[name]
    if (value !== undefined) outboundExtras[name] = value
  }
  // D4/G4 观测补齐：taiji 托管环境恒注入 extension 日志开关——extension-logger 见此
  // 变量即落盘 INFO 级日志（TAIJI_AGENT_DEBUG=1 的 DEBUG 全量语义不变，两变量并存
  // 取更详细；均未注入的裸 pi 独立用户保持 no-op，零磁盘影响）。托管语义恒为
  // '1'，不开放 extras 覆盖。
  // [双语义耦合登记，2026-09-20 R1] 本 env 兼任宿主分流信号第二语义：共享谓词
  // isTaijiHost/isTaijiGuiHost（单点 @zhushanwen/pi-ext-kit/guards，dmg-r1-7 自 plan /
  // canvas 双实现收敛；消费方 plan 三处宿主分流 + canvas 六工具前置门）读
  // `=== "1"` 判定 taiji 宿主——日志开关若改可配置（值非恒 '1'），全部分流同帧
  // 静默失效，届时必须拆专用宿主信号 env 纳入恒注入（登记 SSOT 在 ext-guards
  // 谓词分节注释）。
  outboundExtras.TAIJI_AGENT_EXT_LOG = "1"
  const env = opts.buildChildEnv({ parentEnv: opts.parentEnv, extras: outboundExtras })
  env.PI_CODING_AGENT_DIR = opts.piAgentDir
  return env as NodeJS.ProcessEnv
}
