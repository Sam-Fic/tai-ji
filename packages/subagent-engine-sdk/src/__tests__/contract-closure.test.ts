// src/__tests__/contract-closure.test.ts
//
// 类型闭包样板（W1 落 SDK 侧；core 侧断言挂靠归 W2，impl-plan §2.1「类型闭包处置」）。
//
// AssertMutuallyAssignable 助手自 SDK 导出（W2 在 core 里写
//   `type _A = AssertMutuallyAssignable<CoreX, SdkX>`，
// 挂 `pnpm --filter @zhushanwen/subagent-core typecheck` 断言族）。
// 本文件落四件事：
//   1. 类型层自恰断言：SDK 契约类型对自身的双向可赋值恒 true（样板可编译性验证）；
//   2. 结构子集方向断言：run.params.task（AgentCallOpts 子集）不得引入 core 全量
//      AgentCallOpts 未定义的字段——样板演示 core→SDK 方向的断言形态；
//   3. 运行时形状冒烟：关键契约类型字面量构造齐备（必填缺失/多余字段编译期爆红；
//      [U2 修正] 原注释自称「防止字段被误标可选后测试静默放行」——失准：必填→可选
//      漂移不会在构造处爆红，可选项漂移的真正防线 = core 侧双向可赋值断言，见下
//      describe 头注）；
//   4. noop-safe 标记检查：遍历 AGENT_EVENT_TYPE_NAMES 断言每个成员带
//      `// noop-safe:` 一行标记（只查存在不查内容，缺标记 → console.warn）。
//
// 本文件不 import core（不变量：SDK 不得 import core；core 类型接入归 W2）。

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { AGENT_EVENT_TYPE_NAMES } from "../protocol/contract-types.ts";
import type {
  AgentCallOpts,
  AgentEvent,
  AgentEventTypeName,
  AgentOutcome,
  AssertMutuallyAssignable,
  EngineCapabilities,
  EngineHandleData,
  ProbeReport,
  SessionView,
} from "../protocol/contract-types.ts";
import type { UiRequest, UiRequestHandler, UiResponse } from "../ui-types.ts";
import type { RunContextParams, EngineRunParams } from "../protocol/methods.ts";

// ── 1. 自恰样板（每个契约类型一行；SDK 类型 ↔ 自身恒可赋值）──
type _SelfAgentEvent = AssertMutuallyAssignable<AgentEvent, AgentEvent>;
type _SelfEngineHandleData = AssertMutuallyAssignable<EngineHandleData, EngineHandleData>;
type _SelfSessionView = AssertMutuallyAssignable<SessionView, SessionView>;
type _SelfEngineCapabilities = AssertMutuallyAssignable<EngineCapabilities, EngineCapabilities>;
type _SelfProbeReport = AssertMutuallyAssignable<ProbeReport, ProbeReport>;
type _SelfAgentOutcome = AssertMutuallyAssignable<AgentOutcome, AgentOutcome>;
type _SelfUiRequest = AssertMutuallyAssignable<UiRequest, UiRequest>;
type _SelfUiResponse = AssertMutuallyAssignable<UiResponse, UiResponse>;
type _SelfUiHandler = AssertMutuallyAssignable<UiRequestHandler, UiRequestHandler>;
// AgentCallOpts 的引擎侧子集 ↔ run.params.task（协议消费方向一致）
type _SelfAgentCallOpts = AssertMutuallyAssignable<AgentCallOpts, EngineRunParams["task"]>;

// ── 3. 协议演进宪法机器锁（C3/C4/C2；权威源 docs/architecture/subagent-engine-protocolization.md
//    §3.3「协议演进宪法」）。断言必须带 const 锚点消费——裸 type alias 结果为 never 时
//    tsc 不报错，`const probe: _X = true` 形态让漂移在 typecheck 期即红。

// C3 事件词表 SSOT 双向锁：union 任一侧漂移（词表删成员 / union 加成员）即 never → 红。
type _AgentEventTypeNamesClosure = AssertMutuallyAssignable<
  AgentEvent["type"],
  AgentEventTypeName
>;

// C4 task/ctx 双写禁令锁：keyof 交集与 never 双向可赋值恒 true（禁令绝对条款：
// 同一语义不得在 task 与 ctx 各挂一份，取值源必须唯一）。边界：禁令钉 wire 类型
// （本断言两端 = contract-types.ts AgentCallOpts × methods.ts RunContextParams）；
// port-contract.ts 的 EngineRunContext 进程内合回形态是宿主侧独立契约，不在此列。
// 机器锁覆盖同名交集；异名同义双写由判据 4 成文 + CR 人判兜底。
type _NoTaskCtxDualWrite = AssertMutuallyAssignable<
  keyof AgentCallOpts & keyof RunContextParams,
  never
>;

// C2-① 存量能力位逐一必填的类型范围：任一**存量键**被误标可选即
// REQUIRED_CAPABILITY_KEYS 派生形态不再可赋值给 Required 形态 → 红。
// [subagent-model-switch] 锁域从「整个 EngineCapabilities」收窄到 REQUIRED_CAPABILITY_KEYS
// 11 键——首个可选新轴 setModel 进接口后，全接口 Required 形态必然含可选键（C2-②
// 约定「新增轴走可选键」），锁意图（存量键必填）由词表派生承接；新增轴的缺省最弱档
// 语义由 C2-② 用例守。
type _CapabilityKeysAllRequired = AssertMutuallyAssignable<
  Pick<EngineCapabilities, (typeof REQUIRED_CAPABILITY_KEYS)[number]>,
  Required<Pick<EngineCapabilities, (typeof REQUIRED_CAPABILITY_KEYS)[number]>>
>;

// C2-① 存量 11 键名词表（逐一必填的运行时派生视图；新增轴走可选键，不进本词表）。
const REQUIRED_CAPABILITY_KEYS = [
  "schemaEnforcement",
  "steer",
  "conversation",
  "personaInjection",
  "eventGranularity",
  "sandbox",
  "sessionRead",
  "resume",
  "interrupt",
  "permissionMode",
  "maxTurns",
] as const satisfies readonly (keyof EngineCapabilities)[];

// ── 2. 方向性样板（演示 W2 core→SDK 断言形态；用结构等价镜像替代 core 类型）──
// W2 落地时把下面的 Mirror* 换成 core 实型即可：
//   type _A1 = AssertMutuallyAssignable<CoreAgentEvent, AgentEvent>;
//   type _A2 = AssertMutuallyAssignable<CoreEngineHandleData, EngineHandleData>; ……
// 方向性演示：子集镜像 → 全量声明不可反向收窄（AgentCallOpts 子集 ⊆ core 全量的
// 断言方向 = core 全量可赋值给「宽松形态」，子集断言只在必填字段上做——此处以
// UiResponse 演示联合形态的互斥可赋值性）。
type MirrorUiResponse = UiResponse;
type _MirrorClosure = AssertMutuallyAssignable<MirrorUiResponse, UiResponse>;

const selfAssertions: Array<true> = [];
void selfAssertions;

describe("类型闭包样板", () => {
  it("AssertMutuallyAssignable 自恰断言为 true（编译期锁 + 运行时确认样板可执行）", () => {
    // 类型层：所有 _Self* 与 _MirrorClosure 已在编译期被锁为 true（否则 never 不可赋值）
    const probe: _SelfAgentEvent = true;
    expect(probe).toBe(true);
  });

  it("run.params.task 与 AgentCallOpts 同一类型范围（协议 task 载荷 = 引擎侧子集）", () => {
    const same: _SelfAgentCallOpts = true;
    expect(same).toBe(true);
  });

  it("C3 事件词表 ↔ AgentEvent union 双向锁为 true（词表删成员 / union 加成员均编译红）", () => {
    const c3: _AgentEventTypeNamesClosure = true;
    expect(c3).toBe(true);
  });

  it("C4 task/ctx 双写禁令锁为 true（keyof 交集 = never；任一侧加同名键编译红）", () => {
    const c4: _NoTaskCtxDualWrite = true;
    expect(c4).toBe(true);
  });
});

// [U2 修正] 原标题自称「字段可选项漂移时在构造处爆红」——失准：必填→可选的漂移
// 不会在此爆红（带全字段的字面量对可选/必填两种声明都能编译），仅反向
// optional→required（构造处缺字段）才红。可选项漂移的真正防线 = core 侧
// AssertMutuallyAssignable 双向断言（可选性参与可赋值性判定，见 contract-types.ts
// 断言助手注释）。本组测试的实际职责 = 构造侧冒烟：必填缺失 / 多余字段在字面量
// 构造处编译爆红 + 关键必填值的运行时确认。
describe("契约类型运行时形状冒烟（必填缺失/多余字段在构造处爆红；可选项漂移防线 = core 侧双向断言）", () => {
  it("EngineCapabilities 11 个能力位必填（gate 四类判据的类型范围）", () => {
    const caps: EngineCapabilities = {
      schemaEnforcement: "emulated",
      steer: "unsupported",
      conversation: "unsupported",
      personaInjection: "prompt",
      eventGranularity: "coarse",
      sandbox: "emulated",
      sessionRead: "full",
      resume: "cold",
      interrupt: "kill-only",
      permissionMode: "fixed",
      maxTurns: false,
    };
    expect([...Object.keys(caps)].sort()).toEqual([...REQUIRED_CAPABILITY_KEYS].sort());
    const allRequired: _CapabilityKeysAllRequired = true;
    expect(allRequired).toBe(true);
  });

  it("C2-② 可选新增轴缺省构造编译通过（新增轴一律可选键，缺省语义 = 该轴最弱档）", () => {
    // 模拟新增第 12 能力位：可选键 + 双侧 reducer/解析器对缺省的 no-op 语义。
    // 消费新轴的 core 代码必须处理缺省（不得 `!` 断言）——D11 C2 约定。
    type CapsWithFutureAxis = EngineCapabilities & { futureAxis?: "native" | "off" };
    const withoutFutureAxis: CapsWithFutureAxis = {
      schemaEnforcement: "emulated",
      steer: "unsupported",
      conversation: "unsupported",
      personaInjection: "prompt",
      eventGranularity: "coarse",
      sandbox: "emulated",
      sessionRead: "full",
      resume: "cold",
      interrupt: "kill-only",
      permissionMode: "fixed",
      maxTurns: false,
    };
    const asBase: EngineCapabilities = withoutFutureAxis;
    expect("futureAxis" in asBase).toBe(false);
  });

  it("EngineHandleData v 恒字面量 1（JSON v1 契约）", () => {
    const handle: EngineHandleData = {
      v: 1,
      engineId: "zcode",
      sessionRef: { sessionId: "s1", dbPath: "/tmp/db.sqlite" },
      adapterVersion: "1.0.0",
    };
    expect(handle.v).toBe(1);
    expect(handle.sessionRef).toEqual({ sessionId: "s1", dbPath: "/tmp/db.sqlite" });
  });

  it("AgentEvent 事件按词表全集可构造（构造侧与 AGENT_EVENT_TYPE_NAMES 同源，漏构造/多余键编译期爆红）", () => {
    const events: Record<AgentEventTypeName, AgentEvent> = {
      tool_start: { type: "tool_start", toolName: "bash", args: { cmd: "ls" } },
      tool_end: { type: "tool_end", toolName: "bash", result: { content: [] }, isError: false },
      text_delta: { type: "text_delta", delta: "hello" },
      thinking_delta: { type: "thinking_delta", delta: "hmm" },
      turn_end: { type: "turn_end", summary: "done" },
      message_end: { type: "message_end", usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } },
      compaction: { type: "compaction" },
      activity: { type: "activity" },
      error: { type: "error", message: "boom" },
      armed: { type: "armed", schemaEnvVar: "PI_WORKFLOW_SCHEMA", extensionPkg: "@zhushanwen/pi-structured-output" },
      auto_retry: { type: "auto_retry", phase: "start", attempt: 1 },
    };
    // 运行时同源确认：键集 = 词表全集（不手写事件集合），逐成员 type 即词表成员
    expect(Object.keys(events).sort()).toEqual([...AGENT_EVENT_TYPE_NAMES].sort());
    for (const name of AGENT_EVENT_TYPE_NAMES) {
      expect(events[name].type).toBe(name);
    }
  });

  it("AgentOutcome.exitCode 接受 null（被信号杀死的杀链判据）", () => {
    const outcome: AgentOutcome = { content: "", engineId: "zcode", exitCode: null };
    expect(outcome.exitCode).toBeNull();
  });

  it("UiRequest/UiResponse 构造形态与 dialog-queue 契约一致（结构等价冒烟）", () => {
    const req: UiRequest = {
      method: "select",
      id: "u1",
      title: "ask_user",
      options: ["a", "b"],
      channel: "ask_user",
      channelPayload: { questions: [], allowCancel: true },
    };
    const responses: UiResponse[] = [
      { value: "a" },
      { confirmed: true },
      { cancelled: true },
      { ack: true },
    ];
    expect(req.method).toBe("select");
    expect(responses).toHaveLength(4);
  });
});

// ── 4. noop-safe 标记检查（U2 事件词表锁）──
describe("事件词表 noop-safe 标记检查", () => {
  it("AGENT_EVENT_TYPE_NAMES 每个成员带 // noop-safe: 一行标记（缺标记 → warn；只查存在不查内容）", () => {
    const source = readFileSync(
      fileURLToPath(new URL("../protocol/contract-types.ts", import.meta.url)),
      "utf8",
    );
    const start = source.indexOf("export const AGENT_EVENT_TYPE_NAMES");
    const end = source.indexOf("] as const", start);
    // 搭接点硬红：词表声明形态变了检查会空转，提取失败必须爆（防检查假绿）
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const block = source.slice(start, end);
    for (const name of AGENT_EVENT_TYPE_NAMES) {
      const memberLine = block.split("\n").find((line) => line.includes(`"${name}"`));
      if (!memberLine?.includes("noop-safe:")) {
        // no-op 安全性属运行时消费语义，不可静态判定——检查只查标记存在不查内容
        //（ADR-0071 宽容语义四行①的人工纪律最小机器化：缺标记告警可见，不阻断）
        console.warn(
          `[noop-safe 检查] 事件词表成员 "${name}" 缺 // noop-safe: 标记——补一行旧宿主 reducer 安全性论证`,
        );
      }
    }
  });
});
