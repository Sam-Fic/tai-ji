/**
 * harness 端口注册表（W5）：静态对象表（无子进程池、无惰性工厂）。
 *
 * 两个内置适配器：
 * - `pi`（`./pi.ts`）：JSONL 读 + `pi.setSessionName`，支持全部 11 个 action
 * - `zcode`（`./zcode.ts`）：sqlite 只读（`@zhushanwen/zcode-session-source`），内容 7 + family，
 *   不实现 rename，不支持 find / workflow / doctor
 *
 * 执行体注入：两个适配器的 `read` 执行体都指向 reader 的 `executeResolvedAction`
 * （同一执行链，差异只在内容源加载：pi `.jsonl` / zcode sqlite）。`tool-handler.ts` 反过来
 * import 本模块做能力门与端口分派——ESM 模块图存在 reader ↔ harness 环，但本表装配只把
 * `executeResolvedAction` 包在闭包里（调用时才解引用），模块初始化期零跨环读取，环安全。
 */
import type {
  HarnessKind,
  SessionCapabilities,
  SessionHarnessPort,
  SessionPortError,
  SessionReadAction,
  SessionReadContext,
  SessionReadQuery,
  SessionRef,
} from "@zhushanwen/session-core/port";
import { supportsAction, unsupportedCapabilityError } from "@zhushanwen/session-core/port";

import { executeResolvedAction } from "../reader/tool-handler.ts";
import { bindPiHarnessHandle, createPiHarnessPort, PI_HARNESS, PI_CAPABILITIES } from "./pi.ts";
import { createZcodeHarnessPort, ZCODE_CAPABILITIES, ZCODE_HARNESS, ZCODE_UNSUPPORTED_RECOVER } from "./zcode.ts";

const execute = (query: SessionReadQuery, ref: SessionRef, context: SessionReadContext) =>
  executeResolvedAction(query, ref, context);

/** 内置 harness 端口静态表。 */
export const HARNESS_PORTS: Readonly<Record<"pi" | "zcode", SessionHarnessPort>> = {
  pi: createPiHarnessPort({ execute }),
  zcode: createZcodeHarnessPort({ execute }),
};

/** 按 harness kind 取端口（未知 harness 返回 undefined——调用方显式报 unsupported_capability）。 */
export function getHarnessPort(kind: HarnessKind): SessionHarnessPort | undefined {
  if (kind === PI_HARNESS) return HARNESS_PORTS.pi;
  if (kind === ZCODE_HARNESS) return HARNESS_PORTS.zcode;
  return undefined;
}

/** 按 harness kind 取能力声明（未知 harness 返回 undefined）。 */
export function harnessCapabilities(kind: HarnessKind): SessionCapabilities | undefined {
  return getHarnessPort(kind)?.capabilities();
}

/**
 * 能力门：该 harness 是否支持此 action；不支持返回结构化 `unsupported_capability` 错误，
 * 支持返回 undefined（调用前判定，不抛异常）。
 */
export function unsupportedActionError(
  kind: HarnessKind,
  action: SessionReadAction,
): SessionPortError | undefined {
  const port = getHarnessPort(kind);
  if (port === undefined) {
    return {
      code: "unsupported_capability",
      harness: kind,
      action,
      message: `unknown harness "${kind}"`,
    };
  }
  if (supportsAction(port.capabilities(), action)) return undefined;
  // 恢复指引只对 zcode 成立（「改用 outline / detail 读该会话内容」）；pi 的不支持项
  // （宿主层 doctor 不会进门）不带误导性提示。
  return unsupportedCapabilityError(
    kind,
    action,
    kind === ZCODE_HARNESS ? ZCODE_UNSUPPORTED_RECOVER : undefined,
  );
}

export { bindPiHarnessHandle, PI_CAPABILITIES, PI_HARNESS, ZCODE_CAPABILITIES, ZCODE_HARNESS };
