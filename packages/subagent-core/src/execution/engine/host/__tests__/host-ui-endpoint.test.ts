// src/execution/engine/host/__tests__/host-ui-endpoint.test.ts
//
// [W6 R3 MF-A 三态 absence] 壳侧应答端登记的构造期写点透传链：
//   1. SubagentService 构造期 init.uiRequestHandler 三态（null/undefined/值）→ 槽缺失态
//      （null = headless / undefined = unregistered / 值 = 注入），与 initSession 同语义；
//   2. reverse-router host/askUser 缺失分支消费该缺失态：headless 走 debug 不 warn，
//      unregistered 走 warn-once 带恢复指引（构造期直构 headless 不再误报 GUI 接线缺口）。

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { UiRequestHandler } from "@zhushanwen/subagent-engine-sdk";

import { getLogger } from "../../../../core/logger.ts";
import { ModelConfigService } from "../../../assembly/model-config-service.ts";
import { SubagentService } from "../../../subagent-service.ts";
import {
  _resetHostUiRequestEndpointForTest,
  getHostUiRequestEndpoint,
  getHostUiRequestEndpointAbsence,
} from "../host-ui-endpoint.ts";
import { routeReverseRequest, type ReverseRouterDeps } from "../../client/reverse-router.ts";
import type { SpawnedChildrenMirror } from "../../client/mirror.ts";
import { makePi } from "../../../__tests__/helpers/pi-mock.ts";

function makeService(uiRequestHandler?: UiRequestHandler | null): SubagentService {
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "host-ui-endpoint-"));
  tmpDirs.push(agentDir);
  const modelService = new ModelConfigService({ agentDir, cwd: agentDir });
  return new SubagentService({
    cwd: agentDir,
    modelService,
    ...(uiRequestHandler === undefined ? {} : { uiRequestHandler }),
  });
}

const tmpDirs: string[] = [];

function reverseDeps(engineId: string): {
  deps: ReverseRouterDeps;
  replies: Array<{ id: string; result: unknown }>;
} {
  const replies: Array<{ id: string; result: unknown }> = [];
  const deps: ReverseRouterDeps = {
    engineId,
    runRoutes: new Map(),
    mirror: {} as unknown as SpawnedChildrenMirror,
    sendResponse: (id, result) => {
      replies.push({ id, result });
      return true;
    },
    isDisposed: () => false,
  };
  return { deps, replies };
}

const askUserFrame = (id: string) => ({
  id,
  method: "host/askUser",
  params: { request: { method: "input", id: "q1" } },
});

beforeEach(() => {
  _resetHostUiRequestEndpointForTest();
});

afterEach(() => {
  _resetHostUiRequestEndpointForTest();
  vi.restoreAllMocks();
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
});

describe("构造期壳侧应答端登记三态（SubagentService init.uiRequestHandler）", () => {
  it("init.uiRequestHandler: null → handler 缺席 + 缺失态 headless（构造期直构 headless）", () => {
    makeService(null);
    expect(getHostUiRequestEndpoint()).toBeUndefined();
    expect(getHostUiRequestEndpointAbsence()).toBe("headless");
  });

  it("init.uiRequestHandler 缺席（undefined）→ 缺失态 unregistered（宿主未接线）", () => {
    makeService();
    expect(getHostUiRequestEndpoint()).toBeUndefined();
    expect(getHostUiRequestEndpointAbsence()).toBe("unregistered");
  });

  it("init.uiRequestHandler 为函数 → 登记 handler（缺失态不参与判定）", () => {
    const handler: UiRequestHandler = async () => ({ cancelled: true });
    makeService(handler);
    expect(getHostUiRequestEndpoint()).toBe(handler);
  });

  it("initSession.uiRequestHandler: undefined 不动（保留构造期 headless 缺失态）", () => {
    const service = makeService(null);
    service.initSession({
      pi: makePi(),
      sessionId: "sess-headless",
    });
    expect(getHostUiRequestEndpoint()).toBeUndefined();
    expect(getHostUiRequestEndpointAbsence()).toBe("headless");
  });
});

describe("reverse-router host/askUser 缺失分支消费构造期缺失态", () => {
  it("构造期 null（headless）→ 回 {unsupported:true} + debug 留痕，不打 warn", () => {
    makeService(null);
    const logger = getLogger("subagents");
    const debugSpy = vi.spyOn(logger, "debug").mockImplementation(() => {});
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const { deps, replies } = reverseDeps("engine-headless");
    routeReverseRequest(deps, askUserFrame("f-headless"));
    expect(replies).toEqual([{ id: "f-headless", result: { unsupported: true } }]);
    expect(warnSpy).not.toHaveBeenCalled();
    const debugText = debugSpy.mock.calls.map((args) => args.map(String).join(" ")).join("\n");
    expect(debugText).toContain("headless host has no ui handler");
  });

  it("构造期未接线（unregistered）→ 回 {unsupported:true} + warn 带恢复指引", () => {
    makeService();
    const logger = getLogger("subagents");
    const debugSpy = vi.spyOn(logger, "debug").mockImplementation(() => {});
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const { deps, replies } = reverseDeps("engine-unregistered");
    routeReverseRequest(deps, askUserFrame("f-unregistered"));
    expect(replies).toEqual([{ id: "f-unregistered", result: { unsupported: true } }]);
    expect(debugSpy).not.toHaveBeenCalled();
    const warnText = warnSpy.mock.calls.map((args) => args.map(String).join(" ")).join("\n");
    expect(warnText).toContain("no host handler bound");
    expect(warnText).toContain("setHostUiRequestEndpoint");
  });
});
