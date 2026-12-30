/**
 * harness 端口注册表能力矩阵测试（W5 case-session-harness-matrix-01）：
 * - 静态对象表含 pi / zcode 两个适配器；未知 harness 返回 undefined
 * - 能力声明单源 = actions + rename（pi：12 action + rename；zcode：内容 8 + family，无 rename）
 * - supportsAction 组合矩阵：pi 全支持；zcode 支持内容 7 + family，拒绝 find / workflow / doctor
 * - unsupportedActionError：不支持组合产出结构化 unsupported_capability（含恢复指引），支持组合 undefined
 */
import {
  SESSION_CONTENT_ACTIONS,
  SESSION_HARNESS_ACTIONS,
  SESSION_READ_ACTIONS,
  supportsAction,
} from "@zhushanwen/session-core/port";
import { describe, expect, it } from "vitest";

import {
  getHarnessPort,
  HARNESS_PORTS,
  harnessCapabilities,
  PI_CAPABILITIES,
  PI_HARNESS,
  unsupportedActionError,
  ZCODE_CAPABILITIES,
  ZCODE_HARNESS,
} from "../registry.ts";

describe("harness 注册表（静态对象表）", () => {
  it("含 pi 与 zcode 两个内置端口，harness 字段与表键一致", () => {
    expect(Object.keys(HARNESS_PORTS).sort()).toEqual(["pi", "zcode"]);
    expect(HARNESS_PORTS.pi.harness).toBe("pi");
    expect(HARNESS_PORTS.zcode.harness).toBe("zcode");
    expect(getHarnessPort("pi")).toBe(HARNESS_PORTS.pi);
    expect(getHarnessPort("zcode")).toBe(HARNESS_PORTS.zcode);
    expect(getHarnessPort("unknown-harness")).toBeUndefined();
    expect(harnessCapabilities("unknown-harness")).toBeUndefined();
  });
});

describe("能力声明（单源 = actions + rename）", () => {
  it("pi：harness 能力面 11 action（不含宿主层 doctor）+ 可改名 + readFamily/readContent 派生 true", () => {
    const caps = HARNESS_PORTS.pi.capabilities();
    expect(caps).toBe(PI_CAPABILITIES);
    expect(caps.actions).toEqual([...SESSION_HARNESS_ACTIONS]);
    expect(caps.actions).not.toContain("doctor");
    expect(caps.rename).toBe(true);
    expect(caps.readFamily).toBe(true);
    expect(caps.readContent).toBe(true);
  });

  it("zcode：内容 8 + family、不可改名（rename 方法缺省）", () => {
    const port = HARNESS_PORTS.zcode;
    const caps = port.capabilities();
    expect(caps).toBe(ZCODE_CAPABILITIES);
    expect(caps.actions).toEqual(["family", ...SESSION_CONTENT_ACTIONS]);
    expect(caps.rename).toBe(false);
    expect(caps.readFamily).toBe(true);
    expect(caps.readContent).toBe(true);
    expect(port.rename).toBeUndefined();
  });

  it("pi 端口实现 rename（zcode 只读不实现）", () => {
    expect(typeof HARNESS_PORTS.pi.rename).toBe("function");
  });
});

describe("能力门矩阵（supportsAction / unsupportedActionError）", () => {
  it("pi 支持 harness 能力面 11 action（能力门放行）；宿主层 doctor 不属能力面（工具层直接分派，不进能力门）", () => {
    for (const action of SESSION_HARNESS_ACTIONS) {
      expect(supportsAction(PI_CAPABILITIES, action)).toBe(true);
      expect(unsupportedActionError(PI_HARNESS, action)).toBeUndefined();
    }
    expect(supportsAction(PI_CAPABILITIES, "doctor")).toBe(false);
    expect(unsupportedActionError(PI_HARNESS, "doctor")).toMatchObject({
      code: "unsupported_capability",
      harness: "pi",
      action: "doctor",
    });
    // 12 action 全集 = harness 能力面 11 + 宿主层 doctor
    expect([...SESSION_HARNESS_ACTIONS, "doctor"].sort()).toEqual([...SESSION_READ_ACTIONS].sort());
  });

  it("zcode 支持内容 8 + family，能力门放行", () => {
    for (const action of ["family", ...SESSION_CONTENT_ACTIONS] as const) {
      expect(supportsAction(ZCODE_CAPABILITIES, action)).toBe(true);
      expect(unsupportedActionError(ZCODE_HARNESS, action)).toBeUndefined();
    }
  });

  it("zcode 拒绝 find / workflow / doctor：结构化 unsupported_capability（不抛异常）", () => {
    for (const action of ["find", "workflow", "doctor"] as const) {
      expect(supportsAction(ZCODE_CAPABILITIES, action)).toBe(false);
      const error = unsupportedActionError(ZCODE_HARNESS, action);
      expect(error).toMatchObject({
        code: "unsupported_capability",
        harness: "zcode",
        action,
      });
      expect(error?.message).toContain(`action "${action}" is not supported on the "zcode" harness`);
      expect(error?.recover).toContain("仅 pi 会话支持");
    }
  });

  it("未知 harness：unsupported_capability 点名未知 harness", () => {
    const error = unsupportedActionError("mystery", "outline");
    expect(error).toEqual({
      code: "unsupported_capability",
      harness: "mystery",
      action: "outline",
      message: 'unknown harness "mystery"',
    });
  });
});
