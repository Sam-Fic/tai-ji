/**
 * pi harness 适配器（W5）：JSONL 读 + `pi.setSessionName` 改名。
 *
 * 能力声明（单源 = actions + rename，经 `defineSessionCapabilities` 派生）：
 * - harness 能力面 10 个 `session_read` action（find / workflow 仅 pi 支持，故 pi 是唯一支持全集的
 *   harness；`doctor` 属宿主层 action，不进能力面）
 * - `rename: true`（写会话标题走 pi 宿主 API `setSessionName`——只作用于当前会话，
 *   调用方传入的 ref 即当前会话引用）
 *
 * `resolve` 是真实实现：读 JSONL 首行 header（session-core `readFirstJsonlLineSync` 原语）
 * 核验 session id，不依赖 reader 的发现层；`read` / `rename` 的执行体经 deps 注入
 * （registry 静态表装配 reader 执行器 + 绑定 pi 句柄），适配器本身零 pi SDK 依赖，可单测。
 */
import { existsSync } from "node:fs";

import { readFirstJsonlLineSync } from "@zhushanwen/session-core";
import {
  defineSessionCapabilities,
  portErr,
  portOk,
  SESSION_HARNESS_ACTIONS,
  supportsAction,
  unsupportedCapabilityError,
  type ResolvedSession,
  type SessionCapabilities,
  type SessionHarnessPort,
  type SessionPortResult,
  type SessionReadContext,
  type SessionReadPayload,
  type SessionReadQuery,
  type SessionRef,
  type SessionRenameValue,
} from "@zhushanwen/session-core/port";

import type { HarnessActionExecutor } from "./types.ts";

export const PI_HARNESS = "pi";

/**
 * pi 能力声明：harness 能力面 10 个 action（11 action 去掉宿主层 `doctor`——doctor 无会话
 * 引用，由 session_read 在能力门之前直接分派，不进任何 harness 的 capabilities）+ 可改名。
 */
export const PI_CAPABILITIES: SessionCapabilities = defineSessionCapabilities({
  actions: SESSION_HARNESS_ACTIONS,
  rename: true,
});

/** pi 宿主句柄（工厂期绑定）：改名只需 `setSessionName`（pi ExtensionAPI 同名方法）。 */
export type PiHarnessHandle = {
  setSessionName(title: string): void;
};

/** 进程级绑定槽（C-ext-06：Symbol.for + globalThis，防 jiti 多路径加载把绑定分裂成多份）。 */
const PI_HANDLE_SLOT_KEY = "@zhushanwen/pi-session.harness-pi-handle";
const PI_HANDLE_SLOT_VERSION = 1;

type PiHandleSlot = {
  version: number;
  current: PiHarnessHandle | undefined;
};

function slot(): PiHandleSlot {
  const key = Symbol.for(PI_HANDLE_SLOT_KEY);
  const holder = globalThis as Record<string | symbol, unknown>;
  const existing = holder[key];
  if (typeof existing === "object" && existing !== null) {
    const rec = existing as PiHandleSlot;
    if (rec.version === PI_HANDLE_SLOT_VERSION) return rec;
  }
  const created: PiHandleSlot = { version: PI_HANDLE_SLOT_VERSION, current: undefined };
  holder[key] = created;
  return created;
}

/** 绑定当前 pi 宿主句柄（reader 工厂 `setPiHandle` 同点调用；传 undefined 解绑）。 */
export function bindPiHarnessHandle(handle: PiHarnessHandle | undefined): void {
  slot().current = handle;
}

export type PiHarnessDeps = {
  /** 已解析会话的 action 执行器（reader 提供） */
  execute: HarnessActionExecutor;
  /** pi 句柄取用（缺省读模块级绑定；测试可注入替身） */
  handle?: () => PiHarnessHandle | undefined;
};

/** 从首行 JSON 提取 session header id（非 session 行 / 无 id / 坏 JSON → undefined）。 */
function headerSessionIdOf(line: string | undefined): string | undefined {
  if (line === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  if (!("type" in parsed) || parsed.type !== "session") return undefined;
  if (!("id" in parsed) || typeof parsed.id !== "string" || parsed.id === "") return undefined;
  return parsed.id;
}

export function createPiHarnessPort(deps: PiHarnessDeps): SessionHarnessPort {
  const handleOf = (): PiHarnessHandle | undefined =>
    deps.handle !== undefined ? deps.handle() : slot().current;

  return {
    harness: PI_HARNESS,
    capabilities: () => PI_CAPABILITIES,

    async resolve(
      ref: SessionRef,
      _context?: SessionReadContext,
    ): Promise<SessionPortResult<ResolvedSession>> {
      if (ref.harness !== PI_HARNESS) {
        return portErr({
          code: "invalid_input",
          harness: ref.harness,
          message: `pi harness port cannot resolve a "${ref.harness}" session ref`,
        });
      }
      if (ref.file === undefined || ref.file === "") {
        return portErr({
          code: "invalid_input",
          harness: PI_HARNESS,
          message: "pi session ref carries no file (a located .jsonl path is required)",
          recover: "先经 session_read 定位会话（find / 片段解析）再以解析出的 .jsonl 路径构造 ref",
        });
      }
      if (!existsSync(ref.file)) {
        return portErr({
          code: "not_found",
          harness: PI_HARNESS,
          message: `pi session file not found: ${ref.file}`,
          recover: "用 find 重新定位会话（文件可能已被清理或尚未落盘）",
        });
      }
      let line: string | undefined;
      try {
        line = readFirstJsonlLineSync(ref.file);
      } catch (e) {
        return portErr({
          code: "read_failed",
          harness: PI_HARNESS,
          message: `pi session header unreadable: ${ref.file} (${e instanceof Error ? e.message : String(e)})`,
        });
      }
      const headerId = headerSessionIdOf(line);
      if (headerId === undefined) {
        return portErr({
          code: "read_failed",
          harness: PI_HARNESS,
          message: `pi session file has no valid session header: ${ref.file}`,
          recover: "检查文件是否为 pi session .jsonl，或用 find 重新定位会话",
        });
      }
      const resolvedRef: SessionRef = { ...ref, sessionId: headerId };
      return portOk({ ref: resolvedRef, sessionId: headerId, file: ref.file });
    },

    async read(
      query: SessionReadQuery,
      ref: SessionRef,
      context?: SessionReadContext,
    ): Promise<SessionPortResult<SessionReadPayload>> {
      if (!supportsAction(PI_CAPABILITIES, query.action)) {
        return portErr(unsupportedCapabilityError(PI_HARNESS, query.action));
      }
      if (ref.harness !== PI_HARNESS) {
        return portErr({
          code: "invalid_input",
          harness: ref.harness,
          action: query.action,
          message: `pi harness port cannot read a "${ref.harness}" session ref`,
        });
      }
      return deps.execute(query, ref, context ?? {});
    },

    async rename(ref: SessionRef, title: string): Promise<SessionPortResult<SessionRenameValue>> {
      if (ref.harness !== PI_HARNESS) {
        return portErr({
          code: "invalid_input",
          harness: ref.harness,
          message: `pi harness port cannot rename a "${ref.harness}" session ref`,
        });
      }
      const handle = handleOf();
      if (handle === undefined) {
        return portErr({
          code: "rename_failed",
          harness: PI_HARNESS,
          message: "pi session name setter unavailable (no pi host bound to this extension process)",
          recover: "在 pi 扩展进程内调用，或改用 rename_session 工具（受 rename 子开关控制）",
        });
      }
      const trimmed = title.trim();
      if (trimmed === "") {
        return portErr({
          code: "invalid_input",
          harness: PI_HARNESS,
          message: "session title is empty after trim",
          recover: "传入非空标题文本",
        });
      }
      handle.setSessionName(trimmed);
      return portOk({ sessionId: ref.sessionId, title: trimmed });
    },
  };
}
