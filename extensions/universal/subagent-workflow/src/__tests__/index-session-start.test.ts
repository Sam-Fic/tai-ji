// src/__tests__/index-session-start.test.ts
//
// C2 critical: session 装配的 UI handler 注入链路测试。
//
// 测试目标：验证 session_start 装配（createOrReuseServices）是否正确注入
// uiRequestHandler，特别是 **SR-3**：
//   无论 new 还是 existing SubagentService，session_start 都必须注入 handler
//   （[D4-④] 注入通道 = initSession.uiRequestHandler 参数，原 setUiRequestHandler
//   方法已随 D4 Service 收窄删除）——/resume /fork 复用 existingService 时旧
//   handler 可能失效。
//
// [u-5b / A-V3] 改写（2026-09-03）：
//   - 装配链内行为（SR-3 接线 / 通知账本恢复）→ bootstrap seam 直测
//     setupSessionLifecycle：双 Service 经单例访问器槽（setSubagentService/
//     setModelConfigService，globalThis 槽）注入 fake——默认装配走 existing 分支
//     复用 fake，initSession 参数可观察。零整类 mock SubagentService/pi-ai/typebox
//     （pi-coding-agent 运行时值由包根 mocks/ alias 提供）。
//   - 组合根消费点行为（W2TC16 shutdown 编排）→ 保留挂载 index.ts，mock 面收窄
//     至 3：jsonl-run-store（store 可控）+ lifecycle（terminate spy）+
//     interface/commands（runs getter / lazyDeps 捕获）。
//   - 旧 [D15] 裁决注释（「不抽共享 mocks 文件」）随本轮撤销清理：运行时桩已收敛
//     共享桩 module（src/__tests__/mocks/runtime-stubs.ts，u-5a），形态分工由
//     A-V3（seam 注入 / 访问器 mock）取代「内联 vi.mock 承担运行时隔离」。
//
// [组 5a 瘦身 2026-09-27] beforeEach 不再 resetModules + 动态 import index.ts
//（每用例全图重求值，9 条 seam 用例免付）——模块图静态加载一次，oncePerProcess
// 检查 Map 经 ext-guards 测试重置导出在 beforeEach 清空（与 resetModules 重建等价）；
// W3TC7/W3TC8 淘汰接线两条删除（core lifecycle-recover-crashed 已锁淘汰语义；
// W3TC8 由组 5b 在 workflow-events 合并文件补薄接线断言）。
//
// 旧用例「new 路径（existingService=null）」的形态适配（deviation 已登记）：initSession
// 参数接线仅在 existing 分支可观察（fake service 经访问器槽注入；new 分支构造真实
// SubagentService 副作用不可桩化），而 new/existing 两分支共用同一行接线代码（D8
// init 无条件语义），new 分支的构造语义由 session-lifecycle-merged.test.ts 组 1 用例『默认
// createServices（访问器槽为 null）→ new 分支：双 Service 构造 + 双 set 各恰一次
// + init 无条件执行（D8）』断言锁定。

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { _resetOncePerProcessForTest } from "@zhushanwen/pi-ext-guards";

// ── mock modules（在 import 前声明；路径相对 src/__tests__/） ──

import { setupSessionLifecycle } from "../session-lifecycle.ts";
import subagentsExtension from "../index.ts";
import { GLOBAL_SLOT_KEYS, setModelConfigService, setSubagentService } from "@zhushanwen/subagent-core";

// ── helpers ──────────────────────────────────────────────────────────────────

/** 重置双 Service 单例槽（setter 不接受 null，测试清理用 Symbol 直写；
 *  key 与生产 getServiceSlot / getModelServiceSlot 的 Symbol.for 一致）。 */
function resetLifecycleSlots(): void {
  for (const key of [GLOBAL_SLOT_KEYS.service, GLOBAL_SLOT_KEYS.modelService]) {
    const slot = Reflect.get(globalThis, Symbol.for(key)) as { current: unknown } | undefined;
    if (slot) slot.current = null;
  }
}

/** 最小 fake pi。spies（可选）：U2 通知账本用例注入 appendEntry / sendMessage 观察桩。 */
function createFakePi(spies?: {
  appendEntry?: (customType: string, data: unknown) => void;
  sendMessage?: (message: unknown, options?: unknown) => void;
}): ExtensionAPI {
  const noop = (): void => {
    /* fake */
  };
  return {
    appendEntry: spies?.appendEntry ?? noop,
    events: { emit: vi.fn() },
    on: noop,
    sendMessage: spies?.sendMessage ?? noop,
  } as unknown as ExtensionAPI;
}

/** 最小 fake ExtensionContext。mode 由参数控制（决定 handler 注入行为）。
 *  entries（可选）：U2 通知账本用例注入 sessionManager.getEntries 返回值
 *  （模拟重启前落盘的 ledger/ack entry）。 */
function createFakeCtx(
  mode: "tui" | "rpc" | "json" | "print",
  entries?: unknown[],
): ExtensionContext & { ui: { setWidget: ReturnType<typeof vi.fn> } | undefined } {
  const ui = mode === "rpc" ? { setWidget: vi.fn() } : undefined;
  return {
    cwd: "/home/user/project",
    mode,
    modelRegistry: {
      getAvailable: () => [],
      find: () => undefined,
      hasConfiguredAuth: () => false,
    },
    model: undefined,
    isIdle: () => true,
    sessionManager: {
      getSessionId: () => "session-inject-1",
      getSessionFile: () => "/home/user/.pi/agent/sessions/session-inject-1.jsonl",
      getEntries: () => entries ?? [],
    },
    ui,
  } as unknown as ExtensionContext & { ui: { setWidget: ReturnType<typeof vi.fn> } | undefined };
}

/**
 * seam 直测：注入 fake 双 Service（访问器槽，默认装配 existing 分支复用 fake）+
 * fake wtm/store，跑一次完整 session 装配。返回接线观测点（initSession/initModel/
 * recoverManifestTmpFiles spies）。
 */
async function runSessionAssembly(mode: "tui" | "rpc" | "json" | "print", entries?: unknown[]): Promise<{
  mockInitSession: ReturnType<typeof vi.fn>;
  mockInitModel: ReturnType<typeof vi.fn>;
  mockRecoverManifestTmpFiles: ReturnType<typeof vi.fn>;
}> {
  const mockInitSession = vi.fn();
  const mockInitModel = vi.fn();
  const mockRecoverManifestTmpFiles = vi.fn(async () => ({ deleted: 0, recovered: 0 }));
  setSubagentService({
    initSession: mockInitSession,
    recoverManifestTmpFiles: mockRecoverManifestTmpFiles,
    getStreamSink: () => null,
    dispose: vi.fn(),
  } as never);
  setModelConfigService({
    initModel: mockInitModel,
    // session_start 的 lastEngine 基线读取经本方法（构造性同源）：absent → lastEngine
    // 归一 'pi'，与旧实现 readGlobalConfig 读不到文件时的行为一致
    reloadGlobalConfig: vi.fn(() => ({ status: "absent", config: { version: 1, maxConcurrent: 6 } })),
  } as never);
  await setupSessionLifecycle(createFakePi(), createFakeCtx(mode, entries), {
    worktreeManager: { scan: vi.fn(async () => {}) },
  });
  return { mockInitSession, mockInitModel, mockRecoverManifestTmpFiles };
}

beforeEach(() => {
  vi.clearAllMocks();
  resetLifecycleSlots();
  _resetOncePerProcessForTest();
});

afterEach(() => {
  resetLifecycleSlots();
});

// ── tests ──

afterEach(() => {
  resetLifecycleSlots();
});

// ── tests ──

describe("session_start UI handler 注入链路（SR-3）", () => {
  it("装配链（tui mode）：initSession 收到 uiRequestHandler=函数 + session 锚点 + mode/dialogQueue 注入（槽注入 existing 形态）", async () => {
    // 旧用例为「new 路径（existingService=null）」——initSession 参数接线仅在
    // existing 分支可观察（见文件头 deviation 说明）；new/existing 共用同一行
    // 接线代码（D8 init 无条件），此处经槽注入走 existing 分支锁定同一契约。
    const { mockInitSession } = await runSessionAssembly("tui");

    // SR-3 核心：initSession 必须收到 handler（[D4-④] 唯一注入入口）
    expect(mockInitSession).toHaveBeenCalledTimes(1);
    // 非 headless mode → 注入的是函数（UiRequestHandler），非 null/undefined
    const initArg = mockInitSession.mock.calls[0]?.[0] as { uiRequestHandler?: unknown; sessionId?: unknown };
    expect(typeof initArg?.uiRequestHandler).toBe("function");
    // session 锚点同步注入（SR-3：/resume /fork 复用时更新 sessionId）
    expect(initArg?.sessionId).toBe("session-inject-1");
    // [#24][D4-④] 单一注入入口（原独立用例并入）：mode 仍需 session 级注入
    //（uiObservability.setMode 依赖它）；dialogQueue 仍注入（SR-4 清理路径接通）
    expect(initArg?.mode).toBe("tui");
    expect(initArg).toHaveProperty("dialogQueue");
  });

  it("existing 路径（槽注入复用）：initSession 仍收到 handler + initModel 无条件执行（SR-3 关键）", async () => {
    // 模拟 /resume /fork：单例访问器槽返回已存在的 service（fake），
    // session_start 复用之——initModel/initSession 均无条件执行（D8）。
    const { mockInitSession, mockInitModel, mockRecoverManifestTmpFiles } = await runSessionAssembly("tui");

    // SR-3 关键断言：existing 路径下 initSession 仍收到 handler
    //（旧 handler 可能已失效，session_start 必须重新注入覆盖）
    expect(mockInitSession).toHaveBeenCalledTimes(1);
    const initArg = mockInitSession.mock.calls[0]?.[0] as { uiRequestHandler?: unknown };
    expect(typeof initArg?.uiRequestHandler).toBe("function");

    // D8 init 无条件语义：existing 复用时 initModel 仍执行（不因 reused 跳过）
    expect(mockInitModel).toHaveBeenCalledTimes(1);

    // ADR-035 existing 路径守护：/resume /fork 复用 service 时 session_start
    // 也必须调 recoverManifestTmpFiles。守护 case 走 new 路径抓不到 existing 误删，
    // 此处对称断言（与 handler 注入在本 case 的独立断言同模式）。
    expect(mockRecoverManifestTmpFiles).toHaveBeenCalledTimes(1);
  });

  it("headless mode（json）：createUiRequestHandlerForMode 返回 undefined → initSession 收到 null（显式清空）", async () => {
    const { mockInitSession } = await runSessionAssembly("json");

    // SR-3 语义保留：headless 不注入 handler，且显式传 null（清空旧 session 残留，
    // 非 undefined——undefined 是「不动」语义，会保留上一个 session 的 handler）
    expect(mockInitSession).toHaveBeenCalledTimes(1);
    const initArg = mockInitSession.mock.calls[0]?.[0] as { uiRequestHandler?: unknown };
    expect(initArg?.uiRequestHandler).toBeNull();
  });
});

// ============================================================
// [U2 账本恢复钩子随波 2 退役] session_start 通知账本装配 + 重启恢复（设计 D4）
// 的锁面用例已随 bindLedgerHostAndRecover 退役删除——session_start 差集重放的
// 行为锁由 pi-delivery-port 套件「session_start 差集重放」段承接，装配点接线由
// base-tool-enhance 的 delivery-port-assembly.test.ts 锁定（port 恒装配，
// unified-delivery §3.7 装配单一归属）。
// ============================================================
