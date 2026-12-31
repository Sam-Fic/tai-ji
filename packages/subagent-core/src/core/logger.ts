

import { getHostServices } from "./host-services.ts";
import { GLOBAL_SLOT_KEYS } from "../shared/global-slots.ts";


export type LogLevel = "debug" | "info" | "warn" | "error";


export interface CoreLogger {
  debug(msg: string, data?: unknown): void;
  
  info(msg: string, data?: unknown): void;
  warn(msg: string, data?: unknown): void;
  error(msg: string, data?: unknown): void;
}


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
