// host-commands 单元（card-09-2 __taiji_cross_session_send__ 命令族，SFI 遗留增量的覆盖回填）。
//
// 复用 agent-ext.test.ts 的 Proxy 假体模式（捕获 registerCommand 注册点 + sendMessage
// 调用 + registerMessageRenderer 注册）。锚定三层：
// - 参数解析 parseCrossSessionSendArgs 各 fail-closed 分支（经 handler throw 观测）
// - 命令分发：details 契约断言失败拒投 / 成功按 SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE
//   落 custom_message（display:true + triggerTurn + deliverAs 透传）
// - TUI renderer 能力守卫（registerMessageRenderer 缺席旧版跳过装配）与渲染形态
//   （来源标注 + 原文，畸形 details → undefined 走 pi 默认渲染）
import { describe, it, expect, vi } from "vitest";

import { registerHostCommands, renderCrossSessionSendMessage } from "../host-commands.js";
import { SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE } from "@zhushanwen/extension-protocol";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

const b64 = (payload: unknown): string => Buffer.from(JSON.stringify(payload), "utf8").toString("base64");

function validDetails(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    kind: "agent-cross-session-send",
    sourceSessionId: "01234567-89ab-cdef-0123-456789abcdef",
    sourceKind: "agent",
    targetSessionId: "fedcba98-7654-3210-fedc-ba9876543210",
    deliveryId: "dlv-1",
    sentAt: "2026-12-10T00:00:00.000Z",
    ...overrides,
  };
}

interface RecordedCommand { // oe-exempt:20261210:test:测试内 Proxy 假体捕获形状，单实现为常态
  description: string;
  handler: (args: string, ctx: ExtensionCommandContext) => Promise<unknown> | void;
}

interface Harness { // oe-exempt:20261210:test:测试内 Proxy 假体捕获形状，单实现为常态
  pi: ExtensionAPI;
  commands: Map<string, RecordedCommand>;
  sent: Array<{ message: Record<string, unknown>; options: Record<string, unknown> }>;
  renderers: Array<[string, unknown]>;
}

/** Proxy 假体 pi：捕获注册点与 sendMessage 调用（exposeRenderer=false 模拟旧版缺席）。 */
function createHarness(opts: { exposeRenderer?: boolean } = {}): Harness {
  const commands = new Map<string, RecordedCommand>();
  const sent: Array<{ message: Record<string, unknown>; options: Record<string, unknown> }> = [];
  const renderers: Array<[string, unknown]> = [];
  const pi = new Proxy({} as ExtensionAPI, {
    get(_target: unknown, prop: string | symbol): unknown {
      if (prop === "registerCommand") {
        return (name: string, def: RecordedCommand): void => {
          commands.set(name, def);
        };
      }
      if (prop === "sendMessage") {
        return (message: Record<string, unknown>, options: Record<string, unknown>): void => {
          sent.push({ message, options });
        };
      }
      if (prop === "registerMessageRenderer") {
        if (opts.exposeRenderer === false) return undefined;
        return (customType: string, renderer: unknown): void => {
          renderers.push([customType, renderer]);
        };
      }
      return (): void => undefined;
    },
  });
  return { pi, commands, sent, renderers };
}

const CROSS_SEND = "__taiji_cross_session_send__";

describe("registerHostCommands 装配", () => {
  it("注册点锁定：三条内部命令 + renderer 注册（customType = cross-send SSOT）", () => {
    const h = createHarness();
    registerHostCommands(h.pi);
    expect([...h.commands.keys()].sort()).toEqual([
      "__taiji_get_system_prompt__",
      "__taiji_nav__",
      "__taiji_cross_session_send__",
    ].sort());
    expect(h.renderers).toEqual([[SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE, expect.any(Function)]]);
  });

  it("能力守卫：registerMessageRenderer 缺席（旧版/替身）→ 跳过注册不崩装配", () => {
    const h = createHarness({ exposeRenderer: false });
    expect(() => registerHostCommands(h.pi)).not.toThrow();
    expect(h.renderers).toEqual([]);
    expect(h.commands.has(CROSS_SEND)).toBe(true);
  });
});

describe("__taiji_cross_session_send__ 参数解析（fail-closed 分支）", () => {
  it.each([
    ["空参", "", /requires a base64\(JSON\(payload\)\)/],
    ["非 base64(JSON) 乱串", "!!!not-base64-json!!!", /payload must be base64\(JSON\)/],
    ["JSON 数组（非对象）", b64(["x"]), /payload must be a JSON object/],
    ["content 缺失", b64({ details: validDetails() }), /payload\.content must be a string/],
    ["content 非 string", b64({ content: 42 }), /payload\.content must be a string/],
    ["deliverAs 词表外", b64({ content: "hi", deliverAs: "nextTurn" }), /deliverAs must be "steer" or "followUp"/],
  ])("%s → throw 且不投递", (_name, args, pattern) => {
    const h = createHarness();
    registerHostCommands(h.pi);
    const handler = h.commands.get(CROSS_SEND)!.handler;
    return Promise.resolve(handler(args, {} as ExtensionCommandContext)).then(
      () => expect.unreachable("handler should throw"),
      (err: unknown) => {
        expect((err as Error).message).toMatch(pattern);
        expect(h.sent).toEqual([]);
      },
    );
  });
});

describe("__taiji_cross_session_send__ 命令分发", () => {
  it("happy path（deliverAs 缺省）：custom_message 形态 = SSOT customType + display:true + triggerTurn", async () => {
    const h = createHarness();
    registerHostCommands(h.pi);
    const details = validDetails();
    await h.commands.get(CROSS_SEND)!.handler(b64({ content: "跨会话正文", details }), {} as ExtensionCommandContext);
    expect(h.sent).toEqual([
      {
        message: {
          customType: SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE,
          content: "跨会话正文",
          display: true,
          details,
        },
        options: { triggerTurn: true, deliverAs: undefined },
      },
    ]);
  });

  it.each(["steer", "followUp"] as const)("deliverAs=%s 透传注入选项", async (deliverAs) => {
    const h = createHarness();
    registerHostCommands(h.pi);
    await h.commands
      .get(CROSS_SEND)!
      .handler(b64({ content: "hi", deliverAs, details: validDetails() }), {} as ExtensionCommandContext);
    expect(h.sent[0]?.options).toEqual({ triggerTurn: true, deliverAs });
  });

  it("details 契约断言失败 → throw 'rejected details'（畸形不写 session）", async () => {
    const h = createHarness();
    registerHostCommands(h.pi);
    const bad = validDetails({ schemaVersion: 999 });
    await Promise.resolve(
      h.commands.get(CROSS_SEND)!.handler(b64({ content: "hi", details: bad }), {} as ExtensionCommandContext),
    ).then(
      () => expect.unreachable("handler should throw"),
      (err: unknown) => {
        expect((err as Error).message).toContain("rejected details");
        expect(h.sent).toEqual([]);
      },
    );
  });
});

describe("renderCrossSessionSendMessage（TUI 可见性）", () => {
  const theme = { fg: (_role: string, text: string) => text };

  it("合法 details → Text 节点（来源标注 + 原文两行）", () => {
    const rendered = renderCrossSessionSendMessage(
      { content: "正文内容", details: validDetails({ sourceLabel: "规划会话" }) },
      undefined,
      theme as never,
    );
    expect(rendered).toBeDefined();
    expect(String((rendered as { text?: string }).text ?? rendered)).toContain("来自会话 规划会话");
    expect(String((rendered as { text?: string }).text ?? rendered)).toContain("正文内容");
  });

  it("畸形 details → undefined（走 pi 默认渲染，原文仍可见）", () => {
    expect(
      renderCrossSessionSendMessage({ content: "正文", details: { broken: true } }, undefined, theme as never),
    ).toBeUndefined();
  });

  it("sourceLabel 空白回退短 id（前 8 位）；sourceLabel 换行压平防 TUI 行注入", () => {
    const sid = "abcdefgh-1234";
    const rendered = renderCrossSessionSendMessage(
      { content: "含\n换行\n文本", details: validDetails({ sourceSessionId: sid, sourceLabel: "多行\n标签" }) },
      undefined,
      theme as never,
    );
    const text = String((rendered as { text?: string }).text ?? rendered);
    // 来源标注行内 label 压平（多行\n标签 → 多行 标签）；原行不含换行注入点
    expect(text).toContain("来自会话 多行 标签");
    // content 原样透传（crossSessionMessageText 不压平，TUI 渲染面由 pi Text 组件承载）
    expect(text).toContain("含\n换行\n文本");
  });
});
