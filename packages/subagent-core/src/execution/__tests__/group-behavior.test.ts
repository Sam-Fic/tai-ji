// src/execution/__tests__/group-behavior.test.ts
//
// [subagent-domain-redesign §6.1/§6.2 M2] 行为面规格：G3 fail-fast（workflow 成员带组
// throw，零 record 副作用）/ groupId 值域校验单点 / 成员静默漏斗扩（组员不发成员级
// 通知）/ pending 登记路由单漏斗（组员改走 group:<id> 组级）。全 mock（注入 deps 假体）。

import { describe, expect, it, vi } from "vitest";

const { loggerMock } = vi.hoisted(() => ({
  loggerMock: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../../core/logger.ts", () => ({ getLogger: () => loggerMock }));

import { createNotifyHost, type PiLike } from "../notify/notify-host.ts";
import { assertValidGroupId, startHandler } from "../assembly/subagent-actions-core.ts";
import { SubagentAccess } from "../service/subagent-access.ts";
import { createSubagentState } from "../persistence/subagent-execution.ts";
import type { SubagentState } from "../domain/subagent-model.ts";
import { GROUP_MAX_MEMBERS } from "../../shared/run-vocabulary.ts";
import { PENDING_REGISTER_ENTRY_TYPE, PENDING_REVIVE_EPOCH_KEY } from "@zhushanwen/extension-protocol";

// ── assertValidGroupId 值域 ────────────────────────────────────────────────

describe("assertValidGroupId（startHandler 入口单点）", () => {
  it("合法形态放行（trim 归一）", () => {
    expect(assertValidGroupId("review-round-1")).toBe("review-round-1");
    expect(assertValidGroupId("  r1  ")).toBe("r1");
    expect(assertValidGroupId("A_b.c-d9")).toBe("A_b.c-d9");
  });

  it("空白 / 缺席 throw（带 Correct 正例）", () => {
    expect(() => assertValidGroupId(undefined)).toThrow(/non-empty/);
    expect(() => assertValidGroupId("   ")).toThrow(/non-empty/);
    expect(() => assertValidGroupId("")).toThrow(/non-empty/);
  });

  it("超长 throw（GROUP_ID_MAX_LENGTH = 35）", () => {
    expect(() => assertValidGroupId("a".repeat(36))).toThrow(/≤35 chars/);
    expect(assertValidGroupId("a".repeat(35))).toBe("a".repeat(35));
  });

  it("文件名外字符 throw（路径注入面——空格/斜杠/冒号/中文）", () => {
    expect(() => assertValidGroupId("a b")).toThrow(/\[A-Za-z0-9._-\]/);
    expect(() => assertValidGroupId("a/b")).toThrow(/\[A-Za-z0-9._-\]/);
    expect(() => assertValidGroupId("../etc")).toThrow(/\[A-Za-z0-9._-\]/);
    expect(() => assertValidGroupId("组")).toThrow(/\[A-Za-z0-9._-\]/);
  });
});

// ── G3 fail-fast（createRegisteredRecord 双收即 throw）────────────────────

/** SubagentAccess 最小 deps 假体（仅 createRegisteredRecord 路径触达面；非空类型位给
 *  dummy 值——本路径不触达）。 */
function makeRecordAccess(register: ReturnType<typeof vi.fn>): SubagentAccess {
  return new SubagentAccess({
    assertReady: () => {},
    getStore: () => ({ register }) as never,
    getManifestStore: () => ({}) as never,
    getModelService: () => ({}) as never,
    getMainSessionId: () => null,
    getSessionId: () => null,
    getMainSessionFile: () => undefined,
    getExecNesting: () => ({ current: () => undefined, baseline: () => null }) as never,
  });
}

function identity() {
  return {
    agent: "worker",
    agentConfig: undefined,
    resolved: { model: undefined, thinkingLevel: undefined },
  };
}

describe("G3：组只对 tool 来源开放", () => {
  it("originFields × groupId 双收 → throw，零 record 副作用（零 register 调用）", async () => {
    const register = vi.fn();
    const access = makeRecordAccess(register);
    await expect(
      access.createRegisteredRecord(identity(), { taskPrompt: "t", slug: "s" }, "background", { origin: "workflow", parentRunId: "wf-1" }, "g1"),
    ).rejects.toThrow(/G3 invariant violation/);
    expect(register).not.toHaveBeenCalled();
  });

  it("originFields 无 groupId → 放行（workflow 域既有路径零迁移）", async () => {
    const register = vi.fn().mockResolvedValue(undefined);
    const access = makeRecordAccess(register);
    const record = await access.createRegisteredRecord(
      identity(),
      { taskPrompt: "t", slug: "s" },
      "background",
      { origin: "workflow", parentRunId: "wf-1", stepIndex: 0 },
    );
    expect(register).toHaveBeenCalledTimes(1);
    expect(record.origin).toBe("workflow");
    expect(record.groupId).toBeUndefined();
  });

  it("groupId 无 originFields → 放行（tool 组成员路径）", async () => {
    const register = vi.fn().mockResolvedValue(undefined);
    const access = makeRecordAccess(register);
    const record = await access.createRegisteredRecord(identity(), { taskPrompt: "t", slug: "s" }, "background", undefined, "g1");
    expect(register).toHaveBeenCalledTimes(1);
    expect(record.groupId).toBe("g1");
    expect(record.origin).toBeUndefined();
  });

  it("成员上限常量 = 20（§6.1 派发前校验的量级锚——锁值防漂移）", () => {
    expect(GROUP_MAX_MEMBERS).toBe(20);
  });
});

// ── 成员静默漏斗 + pending 登记路由 ────────────────────────────────────────

function makePi() {
  const emitted: Array<{ channel: string; data: Record<string, unknown> }> = [];
  const sent: Array<{ message: { customType: string; content: string; display: boolean; details?: unknown }; options?: unknown }> = [];
  const pi: PiLike = {
    appendEntry: () => {},
    events: { emit: (channel: string, data: unknown) => emitted.push({ channel, data: data as Record<string, unknown> }) },
    sendMessage: (message, options) => {
      sent.push({ message, options });
    },
  };
  return { pi, emitted, sent };
}

function makeRecord(over: Partial<SubagentState>): SubagentState {
  // executionPhase/status 不走 identity 参数面（出生构造恒 running）——测试用 MutableRecord
  // 映射覆写（与 store 写点同款形态），避免 identity 参数面静默吞键。
  const { executionPhase, ...rest } = over;
  const record = createSubagentState("sa-x", {
    agent: "worker",
    mode: "background",
    taskPrompt: "t",
    slug: "s",
    startedAt: 1000,
    ...rest,
  });
  if (executionPhase !== undefined) {
    (record as { -readonly [K in keyof SubagentState]: SubagentState[K] }).executionPhase = executionPhase;
  }
  return record;
}

describe("成员静默漏斗（toNotifyRecord 单漏斗扩）", () => {
  it("组员 → undefined（不发成员级通知；组交付是唯一出口）", () => {
    const { pi } = makePi();
    const host = createNotifyHost({ getPi: () => pi, getIsIdle: () => () => true });
    const member = makeRecord({ executionPhase: "idle", groupId: "g1", roundIndex: 1 });
    expect(host.toNotifyRecord(member)).toBeUndefined();
  });

  it("无组成员 idle → 照常放行（旧路径零迁移）", () => {
    const { pi } = makePi();
    const host = createNotifyHost({ getPi: () => pi, getIsIdle: () => () => true });
    const plain = makeRecord({ executionPhase: "idle", roundIndex: 1 });
    expect(host.toNotifyRecord(plain)).toBeDefined();
  });

  it("本派发者组员（baseline 注入形态）→ 仍 undefined（漏斗静默与 G4 单源同集合）", () => {
    const { pi } = makePi();
    const host = createNotifyHost({
      getPi: () => pi,
      getIsIdle: () => () => true,
      getBaselineSubagentId: () => "sa-root",
    });
    const member = makeRecord({ executionPhase: "idle", groupId: "g1", parentSubagentId: "sa-root", roundIndex: 1 });
    expect(host.toNotifyRecord(member)).toBeUndefined();
  });

  it("[组交付覆盖位] 跨派发者组员 → 放行（它的组交付不存在——tracker G4 不跟踪，静默即丢通知）", () => {
    const { pi } = makePi();
    const host = createNotifyHost({
      getPi: () => pi,
      getIsIdle: () => () => true,
      getBaselineSubagentId: () => "sa-root",
    });
    const foreign = makeRecord({ executionPhase: "idle", groupId: "g1", parentSubagentId: "sa-other", roundIndex: 1 });
    const notify = host.toNotifyRecord(foreign);
    expect(notify).toBeDefined();
    expect(notify?.status).toBe("running");
  });

  it("[组交付覆盖位] 跨派发者组员 legacy closed → 放行（终态通知同样不被组抑制）", () => {
    const { pi } = makePi();
    const host = createNotifyHost({
      getPi: () => pi,
      getIsIdle: () => () => true,
      getBaselineSubagentId: () => "sa-root",
    });
    const foreign = makeRecord({ executionPhase: "idle", groupId: "g1", parentSubagentId: "sa-other" });
    // closedReason 不在 identity 参数面（出生构造不携带）——MutableRecord 覆写与
    // executionPhase 同款形态，构造 isLegacyClosedSettled 命中形态。
    (foreign as { -readonly [K in keyof typeof foreign]: typeof foreign[K] }).closedReason = "user-close";
    const notify = host.toNotifyRecord(foreign);
    expect(notify).toBeDefined();
    expect(notify?.status).toBe("closed");
  });
});

describe("pending 登记路由单漏斗（组员改走组级）", () => {
  it("emitPendingRegisterForRecord：组员 → group:<groupId> 登记（revive 申报形，可重激活）", () => {
    const { pi, emitted } = makePi();
    const host = createNotifyHost({ getPi: () => pi, getIsIdle: () => () => true });
    host.emitPendingRegisterForRecord(makeRecord({ groupId: "g1" }));
    expect(emitted).toHaveLength(1);
    expect(emitted[0].channel).toBe(PENDING_REGISTER_ENTRY_TYPE);
    expect(emitted[0].data).toMatchObject({ id: "group:g1", type: "subagent", name: "g1" });
    expect(emitted[0].data[PENDING_REVIVE_EPOCH_KEY]).toBe(true);
  });

  it("emitPendingRegisterForRecord：无组 → 既有成员登记（id + agent 名）", () => {
    const { pi, emitted } = makePi();
    const host = createNotifyHost({ getPi: () => pi, getIsIdle: () => () => true });
    host.emitPendingRegisterForRecord(makeRecord({}));
    expect(emitted).toHaveLength(1);
    expect(emitted[0].data).toMatchObject({ id: "sa-x", type: "subagent" });
    expect(emitted[0].data[PENDING_REVIVE_EPOCH_KEY]).toBeUndefined();
  });

  it("emitPendingReviveRegister：组员续聊 → 组级复活登记（交付后重激活面）", () => {
    const { pi, emitted } = makePi();
    const host = createNotifyHost({ getPi: () => pi, getIsIdle: () => () => true });
    host.emitPendingReviveRegister(makeRecord({ groupId: "g1" }));
    expect(emitted).toHaveLength(1);
    expect(emitted[0].data).toMatchObject({ id: "group:g1", type: "subagent", name: "g1" });
    expect(emitted[0].data[PENDING_REVIVE_EPOCH_KEY]).toBe(true);
  });
});

// ── startHandler 20 上限（service 假体注入——stats 读数超限 throw）─────────

describe("startHandler 组上限（派发前 throw，零副作用）", () => {
  it("size ≥ GROUP_MAX_MEMBERS → throw，恢复动作只指换新组名（close 不释放名额）", async () => {
    const service = {
      groupStats: () => ({ size: GROUP_MAX_MEMBERS, running: 0 }),
      execute: vi.fn(),
    } as unknown as Parameters<typeof startHandler>[0];
    const promise = startHandler(service, { task: "t", slug: "s", group: "full" }, undefined);
    // [conformance MF-3] memberCount 只增不减（tracker 表对 archived 边沿是 upsert），
    // close finished members 不释放名额——文案只剩换组名一条可行动作。
    await expect(promise).rejects.toThrow(/limit is 20/);
    await expect(promise).rejects.toThrow(/use a fresh group name/);
    await expect(promise).rejects.not.toThrow(/close finished/);
    expect((service.execute as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
  });

  it("未达上限 → execute 正常透传 groupId（回执带组段）", async () => {
    const handle = {
      mode: "background",
      subagentId: "sa-new",
      sessionFile: undefined,
      details: { slug: "s", model: undefined },
    };
    const execute = vi.fn().mockResolvedValue(handle);
    const service = {
      groupStats: () => ({ size: 1, running: 1 }),
      execute,
    } as unknown as Parameters<typeof startHandler>[0];
    const result = await startHandler(service, { task: "t", slug: "s", group: "g1" }, undefined);
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({ groupId: "g1" }));
    expect(result.group).toMatchObject({
      groupId: "g1",
      size: 1,
      running: 1,
      collectId: "group:g1",
    });
    expect(result.group?.rule).toMatch(/every member/);
  });

  it("无组路径回执无组段（键省略，JSON 零迁移）", async () => {
    const handle = { mode: "background", subagentId: "sa-new", sessionFile: undefined, details: { slug: "s", model: undefined } };
    const execute = vi.fn().mockResolvedValue(handle);
    const service = { execute } as unknown as Parameters<typeof startHandler>[0];
    const result = await startHandler(service, { task: "t", slug: "s" }, undefined);
    expect(result.group).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain('"group"');
  });
});
