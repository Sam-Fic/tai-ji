// session-view-service.test.ts —— D1 读取链收敛的守护测试。
//
// 三视角：①构建者——两级降级编排（①native reader → outcome-only）逐级降级、
// registry 分发查表；②使用者——①级命中 / 空 turns 判空降级 / outcome-only 派生
// 视图（①级不可达时的摘要卡）；③引擎路由裁决（engine 缺省 / 原生锚 / 身份域损坏）。
//
// 引擎 journal 退役后②级重放用例与 event-journal 写侧用例已删（reducer 语义由
// SDK journal-replay.test.ts 与 reducer-parity.test.ts 延续覆盖）。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  RECORD_ENGINE_IDENTITY_MISSING_CODE,
  RecordEngineIdentityError,
  extractEngineId,
  hasNativeEngineAnchor,
  readSubagentHistoryMessages,
  registerNativeSessionReader,
  resetNativeSessionReaders,
  resolveEngineRouteId,
} from "../../common/session-view-service.ts";
import { parseEngineHandle } from "../../common/session-view-types.ts";
import type { SubagentSnapshot } from "../../common/session-view-types.ts";
import type { SessionView } from "../../types.ts";

let dataDir: string;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "session-view-test-"));
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  // reader registry 是进程级状态——重置回内置集，防 fake 注入跨用例泄漏
  resetNativeSessionReaders();
});

/** 最小子代理快照（默认 zcode + 池内相对 dbPath）。 */
function makeRecord(overrides: Partial<SubagentSnapshot> = {}): SubagentSnapshot {
  return {
    subagentId: "sub-1",
    task: "do the thing",
    startedAt: 1_000,
    engine: "zcode",
    engineHandle: {
      sessionRef: { sessionId: "sess-1", dbPath: ".zcode/cli/db/db.sqlite" },
    },
    ...overrides,
  };
}

// ============================================================
// 单一 handle guard（双检查收敛点）
// ============================================================

describe("parseEngineHandle（唯一 guard）", () => {
  it("合法形状：sessionRef 透传（旧 eventsPath 键结构化忽略）", () => {
    expect(
      parseEngineHandle({
        sessionRef: { sessionId: "s", dbPath: "db.sqlite" },
        eventsPath: "/tmp/j.jsonl",
      }),
    ).toEqual({
      sessionRef: { sessionId: "s", dbPath: "db.sqlite" },
    });
    expect(
      parseEngineHandle({ sessionRef: { sessionId: "s" } }),
    ).toEqual({ sessionRef: { sessionId: "s" } });
  });

  it("坏形状整体拒绝：非对象 / sessionRef 非法（poolKey 检查已随 [Batch C-8] 删除——旧 handle 的 poolKey 键读侧忽略）", () => {
    expect(parseEngineHandle(undefined)).toBeUndefined();
    expect(parseEngineHandle("x")).toBeUndefined();
    expect(parseEngineHandle({ sessionRef: [] })).toBeUndefined();
    // poolKey 不再参与校验：无 sessionRef 的旧 poolKey-only handle 恒拒绝（sessionRef
    // 是唯一必需域），带 sessionRef 的 handle 无论是否携带 poolKey 键均合法
    expect(parseEngineHandle({ poolKey: "shared" })).toBeUndefined();
    expect(parseEngineHandle({ sessionRef: { sessionId: "s" }, poolKey: "" })).toEqual({
      sessionRef: { sessionId: "s" },
    });
  });

  it("sessionRef 含非 string 值 → 整体拒绝（收敛选 extractor 严格版）", () => {
    expect(
      parseEngineHandle({ sessionRef: { sessionId: "s", n: 1 } }),
    ).toBeUndefined();
  });

  it("eventsPath 空串（旧记录形态）同样忽略", () => {
    expect(
      parseEngineHandle({ sessionRef: {}, eventsPath: "" }),
    ).toEqual({ sessionRef: {} });
  });
});

describe("extractEngineId / resolveEngineRouteId（引擎路由裁决单点）", () => {
  it("engine 缺席（非 string / 空串）且无原生引擎锚 → 缺省 pi（存量子代理零迁移）；非空透传", () => {
    expect(extractEngineId(makeRecord({ engine: undefined, engineHandle: undefined }))).toBe("pi");
    expect(extractEngineId(makeRecord({ engine: 1, engineHandle: undefined }))).toBe("pi");
    expect(extractEngineId(makeRecord({ engine: "", engineHandle: undefined }))).toBe("pi");
    expect(extractEngineId(makeRecord({ engine: "zcode" }))).toBe("zcode");
  });

  it("engineHandle 在场但 sessionRef 为空（无原生锚）→ 仍走 pi 缺省", () => {
    expect(
      extractEngineId(makeRecord({ engine: undefined, engineHandle: { sessionRef: {} } })),
    ).toBe("pi");
  });

  it("引擎身份域损坏：有原生引擎锚却无 engine 字段 → 抛结构化错误（含子代理 id / 错误码 / 恢复指引）", () => {
    for (const engine of [undefined, "", 1]) {
      let err: unknown;
      try {
        extractEngineId(makeRecord({ engine }));
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(RecordEngineIdentityError);
      const e = err as RecordEngineIdentityError;
      expect(e.code).toBe(RECORD_ENGINE_IDENTITY_MISSING_CODE);
      expect(e.subagentId).toBe("sub-1");
      expect(e.message).toContain('record "sub-1"');
      expect(e.message).toContain("refusing to route it to the default engine 'pi'");
      expect(e.message).toContain(e.recovery);
      expect(e.recovery).toMatch(/Restore the engine id recorded at spawn/);
    }
  });

  it("resolveEngineRouteId 无子代理 id 入参 → 错误信息用 (unknown) 占位", () => {
    expect(() =>
      resolveEngineRouteId({
        engine: undefined,
        engineHandle: { sessionRef: { sessionId: "s", dbPath: "/db/z.sqlite" } },
      }),
    ).toThrow(/record "\(unknown\)"/);
  });

  it("hasNativeEngineAnchor 判据：只有会话库锚（sessionRef.dbPath）算原生锚", () => {
    expect(hasNativeEngineAnchor(undefined)).toBe(false);
    expect(hasNativeEngineAnchor("x")).toBe(false);
    expect(hasNativeEngineAnchor([])).toBe(false);
    expect(hasNativeEngineAnchor({})).toBe(false);
    expect(hasNativeEngineAnchor({ sessionRef: [] })).toBe(false);
    expect(hasNativeEngineAnchor({ sessionRef: {} })).toBe(false);
    // pi 的引擎句柄：{subagentId, sessionId?, sessionFile?} 无 dbPath → 不是原生锚
    expect(
      hasNativeEngineAnchor({
        sessionRef: { subagentId: "sub-1", sessionId: "s", sessionFile: "/f.jsonl" },
      }),
    ).toBe(false);
    expect(hasNativeEngineAnchor({ sessionRef: { sessionId: "s" } })).toBe(false);
    // 原生引擎（zcode）会话库锚：sessionId + dbPath
    expect(hasNativeEngineAnchor({ sessionRef: { sessionId: "s", dbPath: "/db/z.sqlite" } })).toBe(true);
    expect(hasNativeEngineAnchor({ sessionRef: { dbPath: "" } })).toBe(false);
  });

  it("缺省引擎 id 与 registry 的 DEFAULT_ENGINE_ID 同值（本地锚定防漂移守护）", async () => {
    const { DEFAULT_ENGINE_ID } = await import("../../registry.ts");
    expect(extractEngineId(makeRecord({ engine: undefined, engineHandle: undefined }))).toBe(
      DEFAULT_ENGINE_ID,
    );
  });
});

// ============================================================
// 三级降级编排
// ============================================================

describe("降级链编排", () => {
  it("pi 引擎返回 []（A1 守护：pi 历史走调用方 JSONL 直读链）", async () => {
    expect(
      await readSubagentHistoryMessages(
        makeRecord({ engine: undefined, engineHandle: undefined }),
        dataDir,
      ),
    ).toEqual([]);
    expect(await readSubagentHistoryMessages(makeRecord({ engine: "pi" }), dataDir)).toEqual([]);
  });

  it("引擎身份域损坏的子代理显式失败（不降级、不投 pi 读链）", async () => {
    await expect(
      readSubagentHistoryMessages(makeRecord({ engine: undefined }), dataDir),
    ).rejects.toBeInstanceOf(RecordEngineIdentityError);
  });

  it("①级命中：registry 查表分发到 native reader，SessionView 派生视图（usage 挂末 turn）", async () => {
    const view: SessionView = {
      engineId: "zcode",
      sessionId: "sess-1",
      turns: [
        { text: "answer", thinking: "hmm", toolCalls: [], closed: true },
        { text: "more", thinking: "", toolCalls: [], closed: true },
      ],
      usage: { input: 7, output: 3, cacheRead: 0, cacheWrite: 0, cost: 0, total: 10 },
      source: "native",
    };
    registerNativeSessionReader("zcode", async () => view);
    const messages = await readSubagentHistoryMessages(makeRecord(), dataDir);
    expect(messages).toHaveLength(3);
    expect(messages[0]).toMatchObject({ role: "user", content: "do the thing", timestamp: 1_000 });
    expect(messages[1]).toMatchObject({
      role: "assistant",
      content: "answer",
      thinking: [{ content: "hmm", collapsed: true }],
      timestamp: 1_001,
    });
    // SessionView.usage 是聚合（无 per-turn 拆分）——挂最后一个 turn 供 GUI 展示
    expect(messages[2]).toMatchObject({
      role: "assistant",
      content: "more",
      usage: { inputTokens: 7, outputTokens: 3 },
      timestamp: 1_002,
    });
  });

  it("[W11/H1] ①级 reader 不可达（协议 read 失败降级形态）→ outcome-only", async () => {
    // W11 后①级 reader 全经注入（生产 = runtime 协议 read，失败在其内部 catch 后
    // 返回 undefined）：注入一个恒 undefined 的 reader 复现「协议失败降级」语义
    // （NativeSessionReader 契约 = 不抛，失败以 undefined 表达）。
    registerNativeSessionReader("zcode", async () => undefined);
    const record = makeRecord({ result: "part one. part two.", endedAt: 2_000 });
    const messages = await readSubagentHistoryMessages(record, dataDir);
    expect(messages).toHaveLength(2);
    expect(messages[1]).toMatchObject({
      role: "assistant",
      content: "part one. part two.",
      status: "complete",
      timestamp: 2_000,
    });
  });

  it("无注册 reader（无①级）→ outcome-only，永不返回空数组", async () => {
    const messages = await readSubagentHistoryMessages(
      makeRecord({ result: "final answer", endedAt: 2_000 }),
      dataDir,
    );
    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatchObject({ role: "user", content: "do the thing" });
    expect(messages[1]).toMatchObject({
      role: "assistant",
      content: "final answer",
      status: "complete",
      timestamp: 2_000,
    });
  });

  it("③级 error 终态：result 缺 error 在 → status=error + error 字段；双缺占位", async () => {
    const failed = await readSubagentHistoryMessages(
      makeRecord({ error: "engine_run_failed: boom", endedAt: 2_000 }),
      dataDir,
    );
    expect(failed[1]).toMatchObject({
      content: "engine_run_failed: boom",
      status: "error",
      error: "engine_run_failed: boom",
      timestamp: 2_000,
    });
    const noOutcome = await readSubagentHistoryMessages(makeRecord(), dataDir);
    expect(noOutcome[1]).toMatchObject({ content: "(no outcome recorded)", status: "complete" });
  });

  it("handle 缺失 → ③级（空值防御，不依赖写侧完成时序）", async () => {
    const messages = await readSubagentHistoryMessages(
      makeRecord({ engineHandle: undefined, result: "r" }),
      dataDir,
    );
    expect(messages).toHaveLength(2);
    expect(messages[1]).toMatchObject({ content: "r" });
  });

  // ============================================================
  // ①级判空降级矩阵（设计 D3：turns 无实质内容 = 本级不可用 → outcome-only）
  // ============================================================

  it("①级 defined 空 turns（{turns:[], source:'native'}）→ 降 outcome-only（不返回 [task] 空壳）", async () => {
    registerNativeSessionReader("zcode", async () => ({
      engineId: "zcode",
      sessionId: "sess-1",
      turns: [],
      source: "native",
    }));
    const record = makeRecord({ result: "outcome answer" });
    const messages = await readSubagentHistoryMessages(record, dataDir);
    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatchObject({ role: "user", content: "do the thing" });
    expect(messages[1]).toMatchObject({ role: "assistant", content: "outcome answer" });
  });

  it("①级非空数组但全空 turn（截断/被杀残留形态）→ 同样降级：落 outcome-only", async () => {
    registerNativeSessionReader("zcode", async () => ({
      engineId: "zcode",
      sessionId: "sess-1",
      // closeTurn 对 step-finish 无条件 push + applyPartToTurn 空 acc 创建——形态代码级可达
      turns: [{ text: "", thinking: "", toolCalls: [], closed: true }],
      source: "native",
    }));
    const messages = await readSubagentHistoryMessages(
      makeRecord({ result: "outcome text" }),
      dataDir,
    );
    // 不是「仅 task」空壳：①级空 turn 被判不可用 → outcome-only 派生视图
    expect(messages).toHaveLength(2);
    expect(messages[1]).toMatchObject({ role: "assistant", content: "outcome text" });
  });

  it("①级混合 turn（含空 turn 但任一有实质内容）→ 不降级，真实内容原样映射", async () => {
    registerNativeSessionReader("zcode", async () => ({
      engineId: "zcode",
      sessionId: "sess-1",
      turns: [
        { text: "", thinking: "", toolCalls: [], closed: true },
        { text: "real answer", thinking: "", toolCalls: [], closed: true },
      ],
      source: "native",
    }));
    const messages = await readSubagentHistoryMessages(makeRecord(), dataDir);
    // task + 两个 turn（空 turn 也随①级放行原样映射）
    expect(messages).toHaveLength(3);
    expect(messages[2]).toMatchObject({ role: "assistant", content: "real answer" });
  });

  it("①级空（defined 空 turns）→ 落 outcome-only 占位", async () => {
    registerNativeSessionReader("zcode", async () => ({
      engineId: "zcode",
      sessionId: "sess-1",
      turns: [],
      source: "native",
    }));
    const messages = await readSubagentHistoryMessages(
      makeRecord({ result: undefined, error: undefined }),
      dataDir,
    );
    expect(messages).toHaveLength(2);
    expect(messages[1]).toMatchObject({
      role: "assistant",
      content: "(no outcome recorded)",
      status: "complete",
    });
  });
});

// ============================================================
// registry 分发（取代引擎 id 硬编码）
// ============================================================

describe("reader registry 分发", () => {
  it("未注册引擎（未来）→ ③级保底（详情页至少有摘要卡）", async () => {
    const messages = await readSubagentHistoryMessages(
      makeRecord({ engine: "kimi", result: "r" }),
      dataDir,
    );
    expect(messages).toHaveLength(2);
    expect(messages[1]).toMatchObject({ content: "r" });
  });

  it("新引擎注册 reader 后自动获得①级（接入第三引擎 runtime 零改动）", async () => {
    registerNativeSessionReader("kimi", async () => ({
      engineId: "kimi",
      turns: [{ text: "kimi says", thinking: "", toolCalls: [], closed: true }],
      source: "native",
    }));
    const messages = await readSubagentHistoryMessages(
      makeRecord({ engine: "kimi" }),
      dataDir,
    );
    expect(messages[1]).toMatchObject({ role: "assistant", content: "kimi says" });
  });

  it("同 id 覆盖注册（幂等，测试注入 fake 的机制部分）", async () => {
    const view: SessionView = {
      engineId: "zcode",
      turns: [{ text: "overridden", thinking: "", toolCalls: [], closed: true }],
      source: "native",
    };
    registerNativeSessionReader("zcode", async () => view);
    const messages = await readSubagentHistoryMessages(makeRecord(), dataDir);
    expect(messages[1]).toMatchObject({ content: "overridden" });
  });
});
