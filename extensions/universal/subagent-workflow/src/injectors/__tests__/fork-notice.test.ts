// fork-notice.test.ts —— [subagent-domain-redesign §6.6 U1] fork 会话一次性提示。
//
// 被测：src/injectors/fork-notice.ts（纯判定 runForkNoticeTurn + 生产接线
// setupForkNoticeInjector）。mock 形态：sessionManager 三读（getHeader / getEntries /
// getSessionId）全 mock，零真进程零真 IO（TEST-STRATEGY 单测判据）。
// registry 契约：systemNoticeOf 查表断言登记行形态（门禁脚本全仓扫描另跑）。

import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { SUBAGENT_FORK_NOTICE_CUSTOM_TYPE, systemNoticeOf } from "@zhushanwen/extension-protocol";

import { createMockPi, type CapturedHandlers } from "./helpers/injector-test-mocks.ts";
import {
  FORK_NOTICE_CONTENT,
  hasForkNoticeMarker,
  isForkHeader,
  runForkNoticeTurn,
  setupForkNoticeInjector,
} from "../fork-notice.ts";

// logger mock（error spy —— 失败响亮断言的消费点）
const loggerSpies = vi.hoisted(() => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() }));
vi.mock("@zhushanwen/pi-extension-logger", () => ({
  getLogger: () => loggerSpies,
}));

// ── mock 造件 ──────────────────────────────────────────────────

const SID = "fork-session-id";
const PARENT = "main-session-id";

function header(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { type: "session", id: SID, timestamp: "t", cwd: "/ws", ...overrides };
}

function forkMarkerEntry(sessionId: string): SessionEntry {
  return {
    type: "custom_message",
    id: `entry-${sessionId}`,
    parentId: null,
    timestamp: "t",
    customType: SUBAGENT_FORK_NOTICE_CUSTOM_TYPE,
    content: "[fork] …",
    display: false,
    details: { sessionId },
  } as unknown as SessionEntry;
}

function noiseEntry(): SessionEntry {
  return {
    type: "custom_message",
    id: "entry-noise",
    parentId: null,
    timestamp: "t",
    customType: "subagent-bg-notify",
    content: "done",
    display: true,
    details: { sessionId: SID },
  } as unknown as SessionEntry;
}

/** mock ctx：sessionManager 三读全部可注入（injector 生产路径经此读取）。 */
function makeCtx(overrides: {
  header?: Record<string, unknown> | (() => never);
  entries?: SessionEntry[];
  sessionId?: string;
}): ExtensionContext {
  return {
    cwd: "/ws",
    mode: "tui",
    sessionManager: {
      getSessionId: () => overrides.sessionId ?? SID,
      getHeader: () => {
        if (typeof overrides.header === "function") return overrides.header();
        return overrides.header ?? null;
      },
      getEntries: () => overrides.entries ?? [],
    },
  } as unknown as ExtensionContext;
}

function captureHandler(): CapturedHandlers {
  const handlers: CapturedHandlers = {};
  const pi = createMockPi(handlers);
  setupForkNoticeInjector(pi as ExtensionAPI);
  return handlers;
}

beforeEach(() => {
  vi.clearAllMocks();
});

// ── 纯判定：fork 判据 ──────────────────────────────────────────

describe("isForkHeader（fork 判据 = parentSession / forkEntryId 存在性）", () => {
  it("header 带 parentSession → fork", () => {
    expect(isForkHeader(header({ parentSession: PARENT }) as never)).toBe(true);
  });

  it("header 只带 forkEntryId（parentSession 缺席）→ fork（FR-20 fallback 形态也认）", () => {
    expect(isForkHeader(header({ forkEntryId: "e-1" }) as never)).toBe(true);
  });

  it("header 为 null / 无 fork 字段 → 非 fork", () => {
    expect(isForkHeader(null)).toBe(false);
    expect(isForkHeader(header() as never)).toBe(false);
    expect(isForkHeader(header({ parentSession: "", forkEntryId: "" }) as never)).toBe(false);
  });
});

// ── 纯判定：注入矩阵（任务测试清单 1-4） ────────────────────────

describe("runForkNoticeTurn（注入矩阵）", () => {
  it("fork + 无标记 → 注入一条 display:false 消息，content 含四要素", () => {
    const result = runForkNoticeTurn({ header: header({ parentSession: PARENT }) as never, entries: [noiseEntry()], sessionId: SID });
    expect(result.outcome).toBe("injected");
    if (result.outcome !== "injected") return;
    expect(result.message.customType).toBe(SUBAGENT_FORK_NOTICE_CUSTOM_TYPE);
    expect(result.message.display).toBe(false);
    expect(result.message.details).toEqual({ sessionId: SID });
    // 四要素缺一不可：你是 fork / 任务在主会话 / 收不到结果 / 不用关心（别等别找）
    expect(result.message.content).toBe(FORK_NOTICE_CONTENT);
    expect(FORK_NOTICE_CONTENT).toContain("You are a forked session");
    expect(FORK_NOTICE_CONTENT).toContain("run in the main session");
    expect(FORK_NOTICE_CONTENT).toContain("will never receive their completions or results");
    expect(FORK_NOTICE_CONTENT).toContain("do not wait for");
    // 不诱导必败读取：不提 record 目录 / subagent_manage / session_read
    expect(FORK_NOTICE_CONTENT).not.toMatch(/records?\b|subagent_manage|session_read/);
    // 禁 systemPrompt（整段替换语义，C-pi-09）：返回值形态上无该字段
    expect("systemPrompt" in result.message).toBe(false);
  });

  it("已有本 sessionId 标记 entry → 不重复注入（already-injected）", () => {
    const result = runForkNoticeTurn({
      header: header({ parentSession: PARENT }) as never,
      entries: [forkMarkerEntry(SID)],
      sessionId: SID,
    });
    expect(result).toEqual({ outcome: "already-injected" });
  });

  it("继承自源 session 的标记（details.sessionId ≠ 当前）→ 仍注入（fork 链作用域过滤）", () => {
    const result = runForkNoticeTurn({
      header: header({ parentSession: PARENT }) as never,
      entries: [forkMarkerEntry(PARENT), noiseEntry()],
      sessionId: SID,
    });
    expect(result.outcome).toBe("injected");
  });

  it("非 fork（无 parentSession / forkEntryId）→ 零注入（not-fork）", () => {
    const notFork = runForkNoticeTurn({ header: header() as never, entries: [], sessionId: SID });
    expect(notFork).toEqual({ outcome: "not-fork" });
    const nullHeader = runForkNoticeTurn({ header: null, entries: [], sessionId: SID });
    expect(nullHeader).toEqual({ outcome: "not-fork" });
  });

  it("hasForkNoticeMarker：畸形 details（null / 非 object / sessionId 非 string）不误判已注入", () => {
    const malformed = [
      { details: null },
      { details: "string" },
      { details: {} },
      { details: { sessionId: 42 } },
    ].map((d) => ({
      type: "custom_message",
      id: "x",
      parentId: null,
      timestamp: "t",
      customType: SUBAGENT_FORK_NOTICE_CUSTOM_TYPE,
      content: "x",
      display: false,
      ...d,
    })) as unknown as SessionEntry[];
    expect(hasForkNoticeMarker(malformed, SID)).toBe(false);
  });
});

// ── 生产接线：handler 返回形态 + 失败响亮（任务测试清单 5） ──────

describe("setupForkNoticeInjector（before_agent_start 接线）", () => {
  it("fork 首 run → handler 返回 { message }（customType / display:false / details.sessionId）", () => {
    const handlers = captureHandler();
    expect(handlers.beforeAgentStart).toBeTypeOf("function");
    const result = handlers.beforeAgentStart?.(
      { systemPrompt: "base" },
      makeCtx({ header: header({ parentSession: PARENT }) }),
    );
    expect(result).toEqual({
      message: {
        customType: SUBAGENT_FORK_NOTICE_CUSTOM_TYPE,
        content: FORK_NOTICE_CONTENT,
        display: false,
        details: { sessionId: SID },
      },
    });
  });

  it("已注入 / 非 fork → handler 返回 undefined", () => {
    const handlers = captureHandler();
    const forkHeader = header({ parentSession: PARENT }) as never;
    expect(
      handlers.beforeAgentStart?.({ systemPrompt: "base" }, makeCtx({ header: forkHeader, entries: [forkMarkerEntry(SID)] })),
    ).toBeUndefined();
    expect(handlers.beforeAgentStart?.({ systemPrompt: "base" }, makeCtx({ header: header() as never }))).toBeUndefined();
  });

  it("[攻击轮 A6] 非 fork 会话零 entries 读（getEntries 不被调用——先判 header 后扫 entries）", () => {
    const handlers = captureHandler();
    const getEntries = vi.fn(() => [] as SessionEntry[]);
    const ctx = {
      cwd: "/ws",
      mode: "tui",
      sessionManager: {
        getSessionId: () => SID,
        getHeader: () => header(), // 非 fork
        getEntries,
      },
    } as unknown as ExtensionContext;
    expect(handlers.beforeAgentStart?.({ systemPrompt: "base" }, ctx)).toBeUndefined();
    expect(getEntries).not.toHaveBeenCalled();
  });

  it("header 读取抛错 → 不注入且错误可见（logger.error 留痕，不静默不阻塞 run）", () => {
    const handlers = captureHandler();
    const throwing = (): never => {
      throw new Error("header read boom");
    };
    const result = handlers.beforeAgentStart?.({ systemPrompt: "base" }, makeCtx({ header: throwing }));
    expect(result).toBeUndefined();
    expect(loggerSpies.error).toHaveBeenCalledTimes(1);
    expect(String(loggerSpies.error.mock.calls[0]?.[0])).toContain("header read boom");
  });

  it("entries 读取抛错 → 同款失败响亮（log error + 本回合不注入）", () => {
    const handlers = captureHandler();
    const ctx = {
      cwd: "/ws",
      mode: "tui",
      sessionManager: {
        getSessionId: () => SID,
        getHeader: () => header({ parentSession: PARENT }),
        getEntries: () => {
          throw new Error("entries scan boom");
        },
      },
    } as unknown as ExtensionContext;
    expect(handlers.beforeAgentStart?.({ systemPrompt: "base" }, ctx)).toBeUndefined();
    expect(loggerSpies.error).toHaveBeenCalledTimes(1);
    expect(String(loggerSpies.error.mock.calls[0]?.[0])).toContain("entries scan boom");
  });
});

// ── registry 契约（任务测试清单 6 的单测侧：登记行形态查表断言） ──

describe("registry 契约（subagent-fork-notice 登记行）", () => {
  it("systemNoticeOf 命中：audience agent / channel beforeAgentStart / display false / dedupe entry-marker", () => {
    const entry = systemNoticeOf(SUBAGENT_FORK_NOTICE_CUSTOM_TYPE);
    expect(entry).toBeDefined();
    expect(entry?.audience).toBe("agent");
    expect(entry?.channel).toBe("beforeAgentStart");
    expect(entry?.display).toBe(false);
    expect(entry?.body).toBe("payload");
    expect(entry?.dedupe).toBe("entry-marker");
    expect(entry?.owner).toBe("@zhushanwen/pi-subagent-workflow");
  });
});
