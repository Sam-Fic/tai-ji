/**
 * zcode harness 只读适配器（W5）：基于 `@zhushanwen/zcode-session-source` 读 sqlite 会话库。
 *
 * 能力声明（单源 = actions + rename）：
 * - 内容类 8 个 action + family（跨 harness 端口承接面）——zcode 会话可读内容与家族关系
 * - **不实现 rename**（`rename` 缺省 undefined，`capabilities().rename === false`）：
 *   zcode 会话库是只读消费源，标题写入无权威通道
 * - 不支持 `find` / `workflow` / `doctor`：落到 zcode harness 的组合由能力门显式拒绝
 *   （结构化 `unsupported_capability`，调用前 `supportsAction` 判定）
 *
 * `resolve` 是真实实现：路径白名单闸（`assertZcodeDbPathAllowed`——dbPath 来自 session
 * 数据属不可信输入，开库前必过）→ 开库（四级恢复阶梯）→ `getSessionRow` 核验会话存在。
 * `read` 执行体经 deps 注入（registry 静态表装配 reader 执行器）。
 */
import {
  openZcodeSessionDb,
  type ZcodeReadonlyDb,
} from "@zhushanwen/zcode-session-source";
import {
  defineSessionCapabilities,
  portErr,
  portOk,
  SESSION_PORT_ACTIONS,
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
} from "@zhushanwen/session-core/port";

import { assertZcodeDbPathAllowed } from "../reader/discovery/whitelist.ts";
import type { HarnessActionExecutor } from "./types.ts";

export const ZCODE_HARNESS = "zcode";

/** zcode 能力声明：内容 8 + family；只读不可改名。 */
export const ZCODE_CAPABILITIES: SessionCapabilities = defineSessionCapabilities({
  actions: SESSION_PORT_ACTIONS,
  rename: false,
});

/** 能力门拒绝时的恢复指引（面向 agent：该 harness 不支持的 action 怎么绕）。 */
export const ZCODE_UNSUPPORTED_RECOVER =
  "该 action 仅 pi 会话支持；改用 outline / detail / search 读该 zcode 会话内容";

export type ZcodeHarnessDeps = {
  /** 已解析会话的 action 执行器（reader 提供） */
  execute: HarnessActionExecutor;
};

export function createZcodeHarnessPort(deps: ZcodeHarnessDeps): SessionHarnessPort {
  return {
    harness: ZCODE_HARNESS,
    capabilities: () => ZCODE_CAPABILITIES,

    async resolve(
      ref: SessionRef,
      context?: SessionReadContext,
    ): Promise<SessionPortResult<ResolvedSession>> {
      if (ref.harness !== ZCODE_HARNESS) {
        return portErr({
          code: "invalid_input",
          harness: ref.harness,
          message: `zcode harness port cannot resolve a "${ref.harness}" session ref`,
        });
      }
      if (ref.file === undefined || ref.file === "") {
        return portErr({
          code: "invalid_input",
          harness: ZCODE_HARNESS,
          message: "zcode session ref carries no db path (ref.file = session sqlite db)",
          recover: "先经 session_read 定位 zcode 会话（sa-id 路由）再以解析出的库路径构造 ref",
        });
      }
      const agentDir = context?.agentDir;
      if (agentDir === undefined || agentDir === "") {
        return portErr({
          code: "invalid_input",
          harness: ZCODE_HARNESS,
          message: "zcode harness resolve requires context.agentDir (db path allowlist derivation)",
        });
      }
      try {
        assertZcodeDbPathAllowed(ref.file, agentDir);
      } catch (e) {
        return portErr({
          code: "invalid_input",
          harness: ZCODE_HARNESS,
          message: e instanceof Error ? e.message : String(e),
          recover: "核对 dbPath 是否在白名单（隔离库 / 宿主库）内，或改用 session_read 的 sa-id 路由",
        });
      }
      let handle: { db: ZcodeReadonlyDb; dispose: () => void };
      try {
        handle = await openZcodeSessionDb(ref.file);
      } catch (e) {
        return portErr({
          code: "read_failed",
          harness: ZCODE_HARNESS,
          message: e instanceof Error ? e.message : String(e),
        });
      }
      try {
        const row = handle.db.getSessionRow(ref.sessionId);
        if (row === undefined) {
          return portErr({
            code: "not_found",
            harness: ZCODE_HARNESS,
            message: `zcode session "${ref.sessionId}" not found in ${ref.file}`,
            recover: "核对 session id，或用 session_read 的 family / 通知里的 sa-id 重新定位",
          });
        }
        return portOk({ ref, sessionId: ref.sessionId, file: ref.file });
      } finally {
        handle.dispose();
      }
    },

    async read(
      query: SessionReadQuery,
      ref: SessionRef,
      context?: SessionReadContext,
    ): Promise<SessionPortResult<SessionReadPayload>> {
      if (!supportsAction(ZCODE_CAPABILITIES, query.action)) {
        return portErr(unsupportedCapabilityError(ZCODE_HARNESS, query.action, ZCODE_UNSUPPORTED_RECOVER));
      }
      if (ref.harness !== ZCODE_HARNESS) {
        return portErr({
          code: "invalid_input",
          harness: ref.harness,
          action: query.action,
          message: `zcode harness port cannot read a "${ref.harness}" session ref`,
        });
      }
      return deps.execute(query, ref, context ?? {});
    },

    // 只读适配器：不实现 rename（capabilities().rename === false）
  };
}
