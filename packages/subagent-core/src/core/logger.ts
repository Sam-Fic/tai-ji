// src/core/logger.ts
//
// core log facade（替代 @zhushanwen/pi-extension-logger 的 core 内统一入口）。
// 设计权威源：docs/architecture/subagent-core-package-extraction.md §3.3 D2「解析时机契约」。
//
// 为什么是 facade 代理而不是绑死实现：切面内 30 处既有惯例是模块顶层
// `const logger = getLogger(...)`（模块加载期创建并缓存实例，彼时宿主必然尚未
// configureCore）。若 getLogger 在创建时就绑定当时配置态，先加载的模块会永远落
// 缺省 console——典型时序陷阱。facade 在每次方法调用时经 host-services 配置态
// 动态解析当前宿主实现：configureCore 前落缺省 console，配置后已缓存的顶层
// logger 透明切换到宿主实现，无模块加载顺序依赖（该时序契约由 logger.test.ts
// 顶层缓存用例直接守护）。

import type { LogLevel } from "@zhushanwen/subagent-engine-sdk";
import { getHostServices } from "./host-services.ts";
import { GLOBAL_SLOT_KEYS } from "../shared/global-slots.ts";

/** 日志级别（唯一声明源 = @zhushanwen/subagent-engine-sdk 的 LogLevel，本处 re-export；
 *  四值；info = 托管观测档（低频生命周期/人机交互事件），宿主壳桥 extension-logger 文件
 *  日志（TAIJI_AGENT_EXT_LOG=1 落盘），不走 appendEntry（那是 warn/error 的审计通道）。
 *  extensions 侧副本由 scripts/check-log-level-ssot.mjs 对拍）。 */
export type { LogLevel };

/** core logger 接口。与 pi-extension-logger 的 ExtensionLogger 结构兼容——
 *  u0-log 批次替换是纯 import 源替换，调用范围（方法名/参数序）逐文件等价。 */
export interface CoreLogger {
  debug(msg: string, data?: unknown): void;
  /** 托管观测档信息（低频、排障必读的生命周期事件；生产 EXT_LOG=1 恒注入即落盘）。 */
  info(msg: string, data?: unknown): void;
  warn(msg: string, data?: unknown): void;
  error(msg: string, data?: unknown): void;
}

// 与 pi-extension-logger 的 getLogger singleton 惯例对齐（同 component 同引用）。
// facade 自身无状态（解析发生在方法内），缓存只为引用稳定，不影响透明切换。
// 槽挂 globalThis[Symbol.for]：主入口与子入口 dist bundle 各持模块副本时缓存仍同一份。
type LoggerCacheSlot = { cache: Map<string, CoreLogger> };
const LOGGER_CACHE_SLOT_KEY = Symbol.for(GLOBAL_SLOT_KEYS.loggerFacadeCache);

function getLoggerCacheSlot(): LoggerCacheSlot {
  let slot = Reflect.get(globalThis, LOGGER_CACHE_SLOT_KEY) as LoggerCacheSlot | undefined;
  if (!slot) {
    slot = { cache: new Map<string, CoreLogger>() };
    Reflect.set(globalThis, LOGGER_CACHE_SLOT_KEY, slot);
  }
  return slot;
}

export function getLogger(component: string): CoreLogger {
  const cache = getLoggerCacheSlot().cache;
  const existing = cache.get(component);
  if (existing) return existing;
  const facade: CoreLogger = {
    debug(msg, data) {
      getHostServices().log("debug", component, msg, data);
    },
    info(msg, data) {
      getHostServices().log("info", component, msg, data);
    },
    warn(msg, data) {
      getHostServices().log("warn", component, msg, data);
    },
    error(msg, data) {
      getHostServices().log("error", component, msg, data);
    },
  };
  cache.set(component, facade);
  return facade;
}
