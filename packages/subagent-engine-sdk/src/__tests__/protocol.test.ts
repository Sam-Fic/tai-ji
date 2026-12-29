// src/__tests__/protocol.test.ts
//
// 协议范围 v1 契约断言（W1 验收：impl-plan §2.1 规格逐项 + A6 协议层部分）。
// A6 完整真机验收（能力协商/旋钮）归 W2+ 真机场景；本文件锁定协议层可自动
// 判定的子集：版本协商区间、错误码表、方法/通道全集、超时二分、量级常量、帧判别。

import { describe, expect, it } from "vitest";

import {
  ENGINE_PROTOCOL_VERSION,
  STDERR_TAIL_CHARS,
  SUPPORTED_PROTOCOL_RANGE,
  isProtocolVersionCompatible,
} from "../protocol/engine-protocol.ts";
import {
  ErrorResponseFrame,
  isNotificationFrame,
  isRequestFrame,
  isResponseFrame,
  isReverseRequestFrame,
  type NotificationFrame,
  type RequestFrame,
  type ReverseRequestFrame,
  type SuccessResponseFrame,
} from "../protocol/frames.ts";
import {
  PROTOCOL_METHODS,
  type ProtocolMethod,
  type ProtocolParamsMap,
  type ProtocolResultMap,
  type RunContextParams,
  type EngineRunParams,
} from "../protocol/methods.ts";
import type { AssertMutuallyAssignable } from "../protocol/contract-types.ts";
import {
  REVERSE_CHANNELS,
  REVERSE_CHANNEL_TIMEOUT_CLASS,
  type HostChildStateChangedParams,
  type ReverseChannel,
} from "../protocol/reverse-channels.ts";
import {
  ENGINE_ERROR_CODE_PREFIX,
  ENGINE_PROTOCOL_ERROR_CODES,
  SET_MODEL_ERROR_CODES,
  SET_MODEL_NOT_ACTIVE_CODE,
  engineProtocolMismatchError,
  engineSetModelUnsupportedError,
  isEngineErrorPassthroughCode,
  isEngineProtocolErrorCode,
} from "../protocol/error-codes.ts";

describe("版本协商（A6① 协议层判据）", () => {
  it("ENGINE_PROTOCOL_VERSION = 1（impl-plan §2.1 写死）", () => {
    expect(ENGINE_PROTOCOL_VERSION).toBe(1);
  });

  it("core 支持区间 = [1, 2) 半开区间", () => {
    expect(SUPPORTED_PROTOCOL_RANGE).toEqual({ min: 1, max: 2 });
  });

  it("v1 兼容；v0（过旧）与 v2（过新）越界", () => {
    expect(isProtocolVersionCompatible(1)).toBe(true);
    expect(isProtocolVersionCompatible(0)).toBe(false);
    expect(isProtocolVersionCompatible(2)).toBe(false);
    expect(isProtocolVersionCompatible(99)).toBe(false);
  });

  it("非整数版本不兼容（防脏输入）", () => {
    expect(isProtocolVersionCompatible(1.5)).toBe(false);
    expect(isProtocolVersionCompatible(Number.NaN)).toBe(false);
  });

  it("engine_protocol_mismatch 错误含双方版本 + 升级指引（A6① 恢复指引契约）", () => {
    const err = engineProtocolMismatchError(99);
    expect(err.code).toBe("engine_protocol_mismatch");
    expect(err.message).toContain("99");
    expect(err.message).toContain("[1, 2)");
    // 恢复指引必须可操作：指向升级动作（全局规则：错误 → 恢复动作闭环）
    expect(err.recovery).toMatch(/upgrade/i);
    // data 携带结构化版本对（GUI/日志分流用）
    expect(err.data).toEqual({
      engineProtocolVersion: 99,
      supportedMin: 1,
      supportedMaxExclusive: 2,
    });
    // toStructured 派生即协议 error 帧载荷形态
    expect(err.toStructured()).toMatchObject({
      code: "engine_protocol_mismatch",
      recovery: err.recovery,
    });
  });
});

describe("量级常量（impl-plan §2.1 逐项写死）", () => {
  //（原五个时间窗常量断言已随时间机制删除——常量本体已从 engine-protocol.ts 移除。）

  it("stderr 崩溃现场尾部 400 字符", () => {
    expect(STDERR_TAIL_CHARS).toBe(400);
  });
});

describe("11 正向方法全集", () => {
  it("恰好 11 个方法，无多无少（v1 方法集；[H1] interact 已随 chat-run 统一退役；[subagent-model-switch] setModel 与 [subagent-message-steer] steer 经各自 capabilities 位 additive 进集）", () => {
    expect(PROTOCOL_METHODS).toHaveLength(11);
    expect([...PROTOCOL_METHODS]).toEqual([
      "initialize",
      "probe",
      "run",
      "cancel",
      "read",
      "listModels",
      "validateModel",
      "dispose",
      "ping",
      "setModel",
      "steer",
    ]);
  });

  it("方法名联合与常量数组同源（编译期互证 + 运行时抽查）", () => {
    const sample: ProtocolMethod = "run";
    expect(PROTOCOL_METHODS).toContain(sample);
    // 类型范围锁死：params/result 映射表键集 = 方法全集（缺方法 = 编译失败）
    type _ParamsKeys = AssertMutuallyAssignable<keyof ProtocolParamsMap, ProtocolMethod>;
    type _ResultKeys = AssertMutuallyAssignable<keyof ProtocolResultMap, ProtocolMethod>;
    // U5 词表锁：ProtocolMethod ⟷ PROTOCOL_METHODS 双向互等——`satisfies readonly
    // ProtocolMethod[]` 只保常量 ⊆ union，union 加成员不动常量的反向缺口由本断言补上
    type _MethodConstKeys = AssertMutuallyAssignable<
      ProtocolMethod,
      (typeof PROTOCOL_METHODS)[number]
    >;
    const keyChecks: [_ParamsKeys, _ResultKeys, _MethodConstKeys] = [true, true, true];
    expect(keyChecks).toEqual([true, true, true]);
  });
});

describe("5 反向通道全集与超时二分（R9-2；[池抽象降级] 原 host/poolResolved 已随 poolKey 协议范围退役删除；[permission 退役] host/permission 已删；[handleReady 退役] host/handleReady 已删——pi 派发即知 sessionFile / zcode 锚走 run 应答 handle）", () => {
  it("恰好 7 个通道（+ Host Bridge 孙 bootstrap 两通道）", () => {
    expect(REVERSE_CHANNELS).toHaveLength(7);
    expect([...REVERSE_CHANNELS]).toEqual([
      "host/log",
      "host/askUser",
      "host/streamDelta",
      "host/childSpawned",
      "host/childStateChanged",
      "host/openHostBridge",
      "host/bridgeReady",
    ]);
  });

  it("ReverseChannel ⟷ REVERSE_CHANNELS 双向互等（U5 词表锁：补 satisfies 单向覆盖的反向缺口）", () => {
    type _ChannelConstKeys = AssertMutuallyAssignable<
      ReverseChannel,
      (typeof REVERSE_CHANNELS)[number]
    >;
    const lock: [_ChannelConstKeys] = [true];
    expect(lock).toEqual([true]);
  });

  it("二分：数据范围 4 通道 10s 超时；人机交互 1 通道不设统一超时", () => {
    const dataPlane = REVERSE_CHANNELS.filter(
      (ch) => REVERSE_CHANNEL_TIMEOUT_CLASS[ch] === "data-plane",
    );
    const interaction = REVERSE_CHANNELS.filter(
      (ch) => REVERSE_CHANNEL_TIMEOUT_CLASS[ch] === "interaction",
    );
    expect(dataPlane).toEqual([
      "host/log",
      "host/streamDelta",
      "host/childSpawned",
      "host/childStateChanged",
      "host/openHostBridge",
      "host/bridgeReady",
    ]);
    expect(interaction).toEqual(["host/askUser"]);
  });

  it("childStateChanged 载荷 killed 必含（类型层 required；运行时构造验证形状）", () => {
    const payload: HostChildStateChangedParams = {
      pid: 4242,
      subagentId: "rec-1",
      state: "exited",
      killed: true,
      exitCode: 0,
    };
    expect(Object.hasOwn(payload, "killed")).toBe(true);
  });
});

describe("错误码表（impl-plan §2.1 逐项 + subagent-model-switch §7.3 setModel 三型 + 无活进程码）", () => {
  it("13 个核心错误码齐全（9 基座 + setModel 三型——成员单源 = SET_MODEL_ERROR_CODES，主词表 spread；+ engine_run_not_active 无活进程码）", () => {
    expect([...ENGINE_PROTOCOL_ERROR_CODES]).toEqual([
      "engine_not_found",
      "engine_protocol_mismatch",
      "engine_capability_unsupported",
      "engine_capability_mismatch",
      "engine_model_unknown",
      "engine_model_mismatch",
      "engine_handshake_timeout",
      "engine_crashed",
      "engine_probe_failed",
      "engine_model_not_in_snapshot",
      "engine_credential_missing",
      "engine_state_readback_failed",
      "engine_run_not_active",
    ]);
  });

  it("setModel 域词表：失败分型三型与无活进程码互斥（失败名单值域不含 not-active——成员三态之一，非失败）", () => {
    expect(SET_MODEL_ERROR_CODES).toEqual([
      "engine_model_not_in_snapshot",
      "engine_credential_missing",
      "engine_state_readback_failed",
    ]);
    expect(SET_MODEL_NOT_ACTIVE_CODE).toBe("engine_run_not_active");
    expect((SET_MODEL_ERROR_CODES as readonly string[]).includes(SET_MODEL_NOT_ACTIVE_CODE)).toBe(false);
  });

  it("收窄 guard：命中词表 true；其余 engine_* 前缀走透传判定", () => {
    expect(isEngineProtocolErrorCode("engine_crashed")).toBe(true);
    expect(isEngineProtocolErrorCode("engine_run_not_active")).toBe(true);
    expect(isEngineProtocolErrorCode("engine_custom_boom")).toBe(false);
    expect(isEngineProtocolErrorCode("boom")).toBe(false);
    expect(isEngineErrorPassthroughCode("engine_custom_boom")).toBe(true);
    expect(isEngineErrorPassthroughCode("engine_crashed")).toBe(false);
    expect(isEngineErrorPassthroughCode("no_prefix")).toBe(false);
    expect(ENGINE_ERROR_CODE_PREFIX).toBe("engine_");
  });

  it("setModel 能力位负向具名错误：code = engine_capability_unsupported + declared 缺省兜底（引擎侧自拒契约——明确错误而非崩）", () => {
    const err = engineSetModelUnsupportedError("zcode", "unsupported");
    expect(err.code).toBe("engine_capability_unsupported");
    expect(err.message).toContain("setModel");
    expect(err.toStructured().data).toMatchObject({ engineId: "zcode", capability: "setModel", declared: "unsupported" });
    const undeclared = engineSetModelUnsupportedError("legacy", undefined);
    expect(undeclared.toStructured().data).toMatchObject({ declared: "unsupported" });
  });
});

describe("帧判别检查（四帧型互斥判别，W2 行解析器消费）", () => {
  const req: RequestFrame = { id: 1, method: "run", params: {} };
  const okRes: SuccessResponseFrame = { id: 1, result: { handle: {}, outcome: {} } };
  const errRes: ErrorResponseFrame = {
    id: 1,
    error: { code: "engine_crashed", message: "m", recovery: "r" },
  };
  const note: NotificationFrame = {
    method: "event",
    params: { runId: "r1", seq: 1, event: { type: "text_delta", delta: "x" } },
  };
  const rev: ReverseRequestFrame = { id: "rev-1", method: "host/askUser", params: {} };

  it("①请求：数字 id + method + params，无 result/error", () => {
    expect(isRequestFrame(req)).toBe(true);
    expect(isRequestFrame(okRes)).toBe(false);
    expect(isRequestFrame(errRes)).toBe(false);
    expect(isRequestFrame(note)).toBe(false);
    // 反向请求形态（string id）不是正向请求
    expect(isRequestFrame(rev)).toBe(false);
  });

  it("②应答：result/error 互斥二选一（双有/双无都拒）", () => {
    expect(isResponseFrame(okRes)).toBe(true);
    expect(isResponseFrame(errRes)).toBe(true);
    expect(isResponseFrame({ id: 1 })).toBe(false);
    expect(isResponseFrame({ id: 1, result: {}, error: {} })).toBe(false);
    expect(isResponseFrame(note)).toBe(false);
  });

  it("③通知：无 id + method=event + runId/seq/event 形状", () => {
    expect(isNotificationFrame(note)).toBe(true);
    expect(isNotificationFrame({ method: "event", params: { runId: "r", seq: 1 } })).toBe(false);
    expect(isNotificationFrame(req)).toBe(false);
  });

  it("④反向请求：字符串 id + host/* 前缀", () => {
    expect(isReverseRequestFrame(rev)).toBe(true);
    expect(isReverseRequestFrame({ id: "x", method: "run", params: {} })).toBe(false);
    expect(isReverseRequestFrame(req)).toBe(false);
  });
});

describe("run.params.ctx 增量字段（F6 mainSessionId：engine_open 归属键权威源）", () => {
  const v1Ctx: RunContextParams = { cwd: "/tmp" };

  it("带 mainSessionId 的 run ctx 可构造（EngineRunParams 形态承载）", () => {
    const run: EngineRunParams = {
      runId: "run-1",
      task: { prompt: "do" },
      ctx: { ...v1Ctx, mainSessionId: "root-sess-9" },
    };
    expect(run.ctx.mainSessionId).toBe("root-sess-9");
  });

  it("v1 形态（无 mainSessionId）零破坏——additive 可选，旧宿主/引擎语义不变", () => {
    const run: EngineRunParams = { runId: "run-1", task: { prompt: "do" }, ctx: v1Ctx };
    expect(run.ctx.mainSessionId).toBeUndefined();
  });
});

describe("run.params.ctx 增量字段（Option C sessionDir：宿主权威 subagent session 目录）", () => {
  const v1Ctx: RunContextParams = { cwd: "/tmp" };

  it("带 sessionDir 的 run ctx 可构造（引擎据此组装 --session-dir，不自推导）", () => {
    const run: EngineRunParams = {
      runId: "run-1",
      task: { prompt: "do" },
      ctx: { ...v1Ctx, sessionDir: "/agent/subagents/--Users-x-proj--/sessions" },
    };
    expect(run.ctx.sessionDir).toBe("/agent/subagents/--Users-x-proj--/sessions");
  });

  it("v1 形态（无 sessionDir）零破坏——additive 可选，旧引擎走 [LEGACY] fallback", () => {
    const run: EngineRunParams = { runId: "run-1", task: { prompt: "do" }, ctx: v1Ctx };
    expect(run.ctx.sessionDir).toBeUndefined();
  });
});

describe("schema 载体统一（D1：schema 跨进程只经 wire task.schema 单字段）", () => {
  /** keyof 判定形态 true/false（编译期可锁），供下方退役断言复用。 */
  type HasKey<T, K extends PropertyKey> = K extends keyof T ? true : false;

  it("RunContextParams 不含 schemaEnv 键（编译期锁——重新引入该字段即编译红）", () => {
    const retired: AssertMutuallyAssignable<HasKey<RunContextParams, "schemaEnv">, false> = true;
    expect(retired).toBe(true);
  });

  it("schema 本体经 task.schema 承载、ctx 不出现 schemaEnv 键（运行时帧形态）", () => {
    const run: EngineRunParams = {
      runId: "run-1",
      task: { prompt: "do", schema: { type: "object" } },
      ctx: { cwd: "/tmp" },
    };
    expect(run.task.schema).toEqual({ type: "object" });
    expect("schemaEnv" in run.ctx).toBe(false);
  });
});
