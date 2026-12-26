// tray-lifecycle-wiring.test.ts —— subagent 托盘件生命周期接线（组合根防线）。
//
// [装配断线教训] 本接线两度随组合根搬家丢失（workflow-events.ts 删除、workflow2 域
// 删除各一次），症状 = composer 托盘 subagent icon 永不出现且单测全绿——既有
// tray-widget.test.ts 只覆盖 pusher 行为本身（attach/detach/推送合并），不覆盖
// 「生产组合根必须注册本挂点」这条断言，断线时零报警。
//
// 两层防线：
//   ① 行为层——挂点注册 session_start/shutdown handler 并驱动 pusher attach/detach
//     （wiring 注入 fake pusher 观察）；重复 session_start（reload）幂等重入。
//   ② 组合根静态断言——src/index.ts 必须调用 attachSubagentTrayLifecycle 且注册序
//     在 setupWorkflowNextLifecycle 之后（handler 按注册序串行执行，subagent Service
//     在 lifecycle handler 内装配先行，attach 初始推送才读得到记录——注册序是正确性
//     条件不是风格偏好）。组合根再搬家时本组断言红。

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

import { attachSubagentTrayLifecycle, type SubagentTrayWiring } from "../tray-widget.ts";

type Handler = (event: unknown, ctx: unknown) => Promise<void>;

function makeFakePi() {
  const handlers = new Map<string, Handler[]>();
  const pi = {
    on: vi.fn((name: string, handler: Handler) => {
      handlers.set(name, [...(handlers.get(name) ?? []), handler]);
    }),
  };
  return {
    pi: pi as unknown as import("@earendil-works/pi-coding-agent").ExtensionAPI,
    handlers,
    fire(name: string, event: unknown, ctx: unknown): Promise<void> {
      const list = handlers.get(name) ?? [];
      if (list.length === 0) throw new Error(`no handler registered for ${name}`);
      return Promise.all(list.map((h) => h(event, ctx))).then(() => undefined);
    },
  };
}

function fakePusher() {
  return { attach: vi.fn(), detach: vi.fn() } as unknown as SubagentTrayWiring["trayWidgetPusher"] & {
    attach: ReturnType<typeof vi.fn>;
    detach: ReturnType<typeof vi.fn>;
  };
}

describe("attachSubagentTrayLifecycle 行为层", () => {
  it("注册 session_start 与 session_shutdown handler；start → attach(ctx)，shutdown → detach", async () => {
    const { pi, fire } = makeFakePi();
    const pusher = fakePusher();
    attachSubagentTrayLifecycle(pi, { trayWidgetPusher: pusher });

    const ctx = { sessionManager: { getSessionId: () => "sid" } };
    await fire("session_start", { reason: "new" }, ctx);
    expect(pusher.attach).toHaveBeenCalledTimes(1);
    expect(pusher.attach).toHaveBeenCalledWith(ctx);

    await fire("session_shutdown", {}, ctx);
    expect(pusher.detach).toHaveBeenCalledTimes(1);
  });

  it("reload 重入（第二次 session_start）→ attach 幂等重驱（handler 不累积注册）", async () => {
    const { pi, handlers, fire } = makeFakePi();
    const pusher = fakePusher();
    attachSubagentTrayLifecycle(pi, { trayWidgetPusher: pusher });

    const ctx = {};
    await fire("session_start", { reason: "new" }, ctx);
    await fire("session_start", { reason: "reload" }, ctx);
    // handler 注册一次（重复注册会随 reload 无界累积——jiti 重载场景的既有纪律）
    expect(handlers.get("session_start")).toHaveLength(1);
    expect(pusher.attach).toHaveBeenCalledTimes(2);
  });

  it("缺省 wiring → 生产形态真实创建 pusher（非注入路径不 throw，handler 可触发）", async () => {
    const { pi, fire } = makeFakePi();
    // 不传 wiring：pusher 真实创建（其 attach 内 getSubagentService 为 null 时推清屏帧，
    // 属防御分支；本用例只验证缺省路径可装配不炸）。
    attachSubagentTrayLifecycle(pi);
    const ctx = { ui: undefined };
    await expect(fire("session_start", { reason: "new" }, ctx)).resolves.toBeUndefined();
  });
});

describe("组合根静态断言（防装配断线三度回归）", () => {
  const source = readFileSync(
    fileURLToPath(new URL("../../../index.ts", import.meta.url)),
    "utf8",
  );

  it("src/index.ts 必须调用 attachSubagentTrayLifecycle(pi)", () => {
    expect(source).toContain("attachSubagentTrayLifecycle(pi)");
  });

  it("注册序：调用点必须在 setupWorkflowNextLifecycle 之后（service 装配先行）", () => {
    const wire = source.indexOf("attachSubagentTrayLifecycle(pi)");
    const lifecycle = source.indexOf("setupWorkflowNextLifecycle(pi");
    expect(wire).toBeGreaterThan(-1);
    expect(lifecycle).toBeGreaterThan(-1);
    expect(wire).toBeGreaterThan(lifecycle);
  });
});
