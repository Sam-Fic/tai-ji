/**
 * MF-9 协议宪法（pi 侧）：runtime-to-pi 反向方法闭集 ⊆ pi 注册面。
 *
 * 注册面两半：① bridge/index.ts 直接 registerMethod（行为级：mock pi 驱动
 * session_start 收集）；② 各扩展 deferred providers（源码级对拍——registerDeferredMethod
 * 是 mount 期副作用，跨包 mount 过重，按调用点字面量对拍；方法名从 provider 消失即红）。
 * 背景（阶段 8 检查 MF-9）：15 个未注册方法全绿漏网，「在表里 ≠ 有实现」必须机器拦截。
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  HOST_BRIDGE_CLIENT_SLOT_KEY,
  HOST_BRIDGE_CLIENT_SLOT_VERSION,
  HOST_BRIDGE_METHOD_POLICIES,
  setHostBridgeChannel,
} from "@zhushanwen/extension-protocol/host-bridge";
import { describe, expect, it } from "vitest";

import { registerHostBridge } from "../bridge/index.ts";

const PKG_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const EXTENSIONS_DIR = resolve(PKG_DIR, "../..");

/** runtime-to-pi 反向闭集（pi 侧注册消费；runtime MethodRouter 拒绝注册）。 */
const RUNTIME_TO_PI_METHODS = (
  Object.entries(HOST_BRIDGE_METHOD_POLICIES) as Array<[string, { direction: string }]>
)
  .filter(([, policy]) => policy.direction === "runtime-to-pi")
  .map(([method]) => method);

/** deferred provider 源码对拍表：方法名 → 注册调用点所在源文件（字面量含 owner+method）。 */
const DEFERRED_PROVIDER_CALLSITES: Readonly<Record<string, string>> = {
  "system_prompt.get_current": "", // bridge/index.ts 直接注册（行为级覆盖）
  "session.navigate_tree": "", // 同上
  "session.inject_custom_message": "", // 同上（registerCrossSessionSend）
  "workflow.control": "universal/subagent-workflow/src/index.ts",
  "background.reconcile": "universal/base-tools/src/enhance/index.ts",
  "context.compact": "universal/smart-context/src/index.ts",
  "models.refresh": "universal/provider/src/live-sync/index.ts",
  "plan.abort": "universal/goal/src/plan/index.ts",
  "subagent.model_set": "universal/subagent-workflow/src/workflow/commands.ts",
};

/** mock pi 驱动 session_start，收集 bridge/index.ts 直接注册的方法名。 */
function collectDirectRegistrations(): string[] {
  const registered: string[] = [];
  setHostBridgeChannel({
    version: HOST_BRIDGE_CLIENT_SLOT_VERSION,
    channel: {
      state: "ready",
      features: () => [],
      call: async () => null,
      on: () => () => {},
      registerMethod: (_owner: string, method: string) => {
        registered.push(method);
        return () => {};
      },
    },
  });
  const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
  const pi = {
    registerCommand: () => {},
    on: (event: string, handler: (event: unknown, ctx: unknown) => void) => {
      handlers.set(event, handler);
    },
    sendMessage: () => {},
  };
  try {
    registerHostBridge(pi as never);
    handlers.get("session_start")?.({}, { sessionManager: { getSessionId: () => "s-contract" } });
  } finally {
    delete (globalThis as Record<string | symbol, unknown>)[Symbol.for(HOST_BRIDGE_CLIENT_SLOT_KEY)];
  }
  return registered;
}

describe("MF9 runtime-to-pi registration surface (pi side)", () => {
  it("reverse closed set is covered by direct registrations plus deferred providers", () => {
    const direct = collectDirectRegistrations();
    expect(direct).toContain("system_prompt.get_current");
    expect(direct).toContain("session.navigate_tree");
    expect(direct).toContain("session.inject_custom_message");
    const covered = new Set(direct);
    for (const [method, callsite] of Object.entries(DEFERRED_PROVIDER_CALLSITES)) {
      if (callsite === "") continue;
      const src = readFileSync(resolve(EXTENSIONS_DIR, callsite), "utf8");
      expect(src.includes(`"${method}"`) || src.includes(`'${method}'`), `${callsite} must register ${method}`).toBe(true);
      covered.add(method);
    }
    const missing = RUNTIME_TO_PI_METHODS.filter((m) => !covered.has(m));
    expect(missing, `runtime-to-pi methods without a pi-side registration: ${missing.join(", ")}`).toEqual([]);
  });

  it("every runtime-to-pi method maps to a known pi-side registration half", () => {
    for (const method of RUNTIME_TO_PI_METHODS) {
      expect(Object.prototype.hasOwnProperty.call(DEFERRED_PROVIDER_CALLSITES, method), method).toBe(true);
    }
  });
});
