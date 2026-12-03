// src/env.ts
//
// pi 出站 env 组装（公共层）：buildPiOutboundEnv = extras 过滤 + 托管日志开关
// 恒注入 + 底层白名单构建器（DI）+ pi agent 目录隔离 + 实例凭据 `$ENV` 引用名放行。
//
// 来源（行为逐字等价提取，非重写）：runtime rpc-client.ts buildPiOutboundEnv
// （B3 出站契约收尾，docs/architecture/env-propagation-boundary.md §5-U3）。
//
// 底层 buildChildEnv 经依赖注入而非硬依赖：白名单过滤 + deny 兜底的 SSOT 现状
// 是两份（@taiji/shared spawn-env-contract 供 runtime；subagent-engine-sdk
// env.ts 供引擎 CLI——独立 npm 发布需自包含），本包不复刻第三份。runtime 接线
// 传 shared 版（C-proc-09 唯一构建点的过滤/deny 语义不变）。
//
// pi-subagent-cli 侧不消费本函数（其子进程 env 走 SDK buildOutboundChildEnv + 引擎
// 自 wire task.schema 就地派生注入的 PI_WORKFLOW_SCHEMA + deny 终态后的身份 env 写回，
// 无 pi agent 目录隔离需求——PI_CODING_AGENT_DIR 全局一份，无隔离池；现行登记
// constraints.json C-ext-15）。
//
// 实例凭据的 `$ENV` 引用名放行（provider-instances 设计）：实例 apiKey / headers 可以是
// `$ENV_VAR` 模板，由 pi 进程在解析凭据时从自己的进程环境展开。白名单基座只放行前缀
// 成员与少数具名变量，用户凭据变量（如 ANTHROPIC_API_KEY）到不了 pi 子进程——runtime
// 侧凭据 resolver 用 runtime 进程的全量环境判「已配置」，pi 侧却鉴权失败（设置页显示
// 已配置、会话不可用）。故在唯一出站 choke point 按引用名放行：读托管数据目录的
// provider-instances.json，取其实例凭据引用的变量名，值从 parentEnv 取、未设置不注入。
// deny 清单键仍由底层构建器在 extras 合入之后剥除——引用了 deny 键的实例也拿不到它。

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { instanceCredentialEnvNames } from "./config-value-template.ts";

/** 底层出站构建器形状（shared buildOutboundChildEnv / SDK 同形，DI 注入）。 */
export type BuildChildEnvFn = (opts: {
  parentEnv: NodeJS.ProcessEnv
  extras?: Record<string, string | undefined>
}) => Record<string, string | undefined>

export interface PiOutboundEnvOptions {
  parentEnv: NodeJS.ProcessEnv
  /** 调用方注入的 extras（undefined 值键跳过不写，见 buildPiOutboundEnv 注释）。 */
  extras?: Record<string, string | undefined>
  /** 底层白名单过滤 + deny 兜底构建器（shared / SDK 版由调用方注入）。 */
  buildChildEnv: BuildChildEnvFn
  /** taiji 托管 pi agent 目录（<dataDir>/agent/，pi-paths SSOT 推导后传入）。 */
  piAgentDir: string
}

/** taiji 数据目录 env 名（runtime spawn pi 时经 extras 注入；缺失 = 非 taiji 托管环境）。 */
const TAIJI_AGENT_DATA_DIR_ENV = "TAIJI_AGENT_DATA_DIR"

/**
 * provider-instances.json 文件名。路径公式的权威源是 @zhushanwen/extension-protocol
 * provider-store-paths.getProviderInstancesPath（runtime 写侧 ProviderInstancesStore 与 pi 侧
 * 实例桥同源消费）；本包零生产依赖不能 import 它，这里字面镜像文件名、基目录取 extras 的
 * TAIJI_AGENT_DATA_DIR。等值由 runtime 侧用例锁定（infra/pi/__tests__/
 * pi-outbound-env-instance-credentials.test.ts 用公式模块算路径落盘，经本构建器读回）。
 */
const PROVIDER_INSTANCES_FILENAME = "provider-instances.json"

/**
 * 托管数据目录的实例凭据引用的环境变量名。
 *
 * 文件缺失 / 不可读 / 非法 JSON = 空集（无引用可放行；损坏的可见信号归 runtime
 * instancesCorrupted 与 pi 侧实例桥的 error 日志，这里不重复记）。只读变量名——不读
 * 任何环境值，不记日志（文件含明文凭据）。
 */
export function readInstanceCredentialEnvNames(dataDir: string): Set<string> {
  let raw: string
  try {
    raw = readFileSync(join(dataDir, PROVIDER_INSTANCES_FILENAME), "utf8")
  } catch {
    return new Set()
  }
  let parsed: unknown
  try {
    parsed = raw.trim() === "" ? {} : JSON.parse(raw)
  } catch {
    return new Set()
  }
  return instanceCredentialEnvNames(parsed)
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
  // 实例凭据 `$ENV` 引用名放行：只在托管环境（extras 带 TAIJI_AGENT_DATA_DIR）读实例清单；
  // 引用名在 parentEnv 里未设置的键不注入（pi 侧同样展开失败，与 runtime 侧判据同向）。
  const dataDir = opts.extras?.[TAIJI_AGENT_DATA_DIR_ENV]
  if (dataDir !== undefined && dataDir !== "") {
    for (const name of readInstanceCredentialEnvNames(dataDir)) {
      const value = opts.parentEnv[name]
      if (value !== undefined) outboundExtras[name] = value
    }
  }
  // D4/G4 观测补齐：taiji 托管环境恒注入 extension 日志开关——extension-logger 见此
  // 变量即落盘 INFO 级日志（TAIJI_AGENT_DEBUG=1 的 DEBUG 全量语义不变，两变量并存
  // 取更详细；均未注入的裸 pi 独立用户保持 no-op，零磁盘影响）。托管语义恒为
  // '1'，不开放 extras 覆盖。
  // [双语义耦合登记，2026-09-20 R1] 本 env 兼任宿主分流信号第二语义：共享谓词
  // isTaijiHost/isTaijiGuiHost（单点 @zhushanwen/pi-ext-guards，dmg-r1-7 自 plan /
  // canvas 双实现收敛；消费方 plan 三处宿主分流 + canvas 六工具前置门）读
  // `=== "1"` 判定 taiji 宿主——日志开关若改可配置（值非恒 '1'），全部分流同帧
  // 静默失效，届时必须拆专用宿主信号 env 纳入恒注入（登记 SSOT 在 ext-guards
  // 谓词分节注释）。
  outboundExtras.TAIJI_AGENT_EXT_LOG = "1"
  const env = opts.buildChildEnv({ parentEnv: opts.parentEnv, extras: outboundExtras })
  env.PI_CODING_AGENT_DIR = opts.piAgentDir
  return env as NodeJS.ProcessEnv
}
