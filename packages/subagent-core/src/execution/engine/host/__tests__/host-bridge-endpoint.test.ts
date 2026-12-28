import { afterEach, describe, expect, it } from "vitest";
import { routeReverseRequest } from "../../client/reverse-router.ts";
import { setHostBridgeEndpoint } from "../host-bridge-endpoint.ts";

type Sent = { id: string; result: unknown };

function deps(sent: Sent[]) {
  return {
    engineId: "pi",
    runRoutes: new Map(),
    mirror: {} as never,
    sendResponse: (id: string, result: unknown) => {
      sent.push({ id, result });
      return true;
    },
    isDisposed: () => false,
  };
}

describe("host bridge child bootstrap reverse channels", () => {
  afterEach(() => setHostBridgeEndpoint(undefined));

  it("answers unsupported when no endpoint is registered", () => {
    setHostBridgeEndpoint(undefined);
    const sent: Sent[] = [];
    routeReverseRequest(deps(sent), {
      id: "rev-1",
      method: "host/openHostBridge",
      params: { subagentId: "sa-1", runId: "run-1" },
    });
    expect(sent).toEqual([{ id: "rev-1", result: { unsupported: true } }]);
  });

  it("returns the issued child grant and waits for readiness through the endpoint", async () => {
    const calls: string[] = [];
    setHostBridgeEndpoint({
      openChildBridge: async (params) => {
        calls.push(`open:${params.subagentId}:${params.runId}`);
        return {
          address: "/tmp/hb.sock",
          runtimeEpoch: "epoch",
          processInstanceId: "child-1",
          ticket: "t",
          rootSessionId: "main-1",
          subagentId: params.subagentId,
          runId: params.runId,
          depth: 1,
        };
      },
      awaitChildReady: async (params) => {
        calls.push(`ready:${params.processInstanceId}`);
        return { ready: true };
      },
    });
    const sent: Sent[] = [];
    routeReverseRequest(deps(sent), {
      id: "rev-2",
      method: "host/openHostBridge",
      params: { subagentId: "sa-2", runId: "run-2" },
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(calls).toEqual(["open:sa-2:run-2"]);
    expect(sent[0]?.result).toMatchObject({ processInstanceId: "child-1", depth: 1 });

    routeReverseRequest(deps(sent), {
      id: "rev-3",
      method: "host/bridgeReady",
      params: { processInstanceId: "child-1" },
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(calls).toEqual(["open:sa-2:run-2", "ready:child-1"]);
    expect(sent[1]).toEqual({ id: "rev-3", result: { ready: true } });
  });

  it("rejects malformed params without calling the endpoint", async () => {
    let called = false;
    setHostBridgeEndpoint({
      openChildBridge: async () => {
        called = true;
        throw new Error("unreachable");
      },
      awaitChildReady: async () => {
        called = true;
        throw new Error("unreachable");
      },
    });
    const sent: Sent[] = [];
    routeReverseRequest(deps(sent), { id: "rev-4", method: "host/openHostBridge", params: {} });
    routeReverseRequest(deps(sent), { id: "rev-5", method: "host/bridgeReady", params: {} });
    await Promise.resolve();
    expect(called).toBe(false);
    expect(sent).toHaveLength(2);
  });

  it("settles a failing readiness wait as an explicit error frame", async () => {
    setHostBridgeEndpoint({
      openChildBridge: async () => {
        throw new Error("unused");
      },
      awaitChildReady: async () => {
        throw new Error("child disconnected before ready");
      },
    });
    const sent: Sent[] = [];
    routeReverseRequest(deps(sent), {
      id: "rev-6",
      method: "host/bridgeReady",
      params: { processInstanceId: "child-9" },
    });
    await Promise.resolve();
    await Promise.resolve();
    // MF-3b：失败以显式判别联合回包（{ok:false, reason}）——伪 result {error} 会被
    // 引擎侧整体 resolve 击穿 required 门禁。
    expect(sent[0]?.result).toEqual({ ok: false, reason: "child disconnected before ready" });
  });
});
