import { describe, expect, it } from 'vitest'
import { SETTLEMENT_REASONS, TAIJI_AGENT_NO_ASK } from '@zhushanwen/extension-protocol'
import { ALL_RUN_OUTCOMES, ALL_SETTLEMENT_REASONS, type ResolvedSettlementReason } from '../run-vocabulary.ts'
import { NO_ASK_ENV_VAR } from '@zhushanwen/pi-subagent-cli'
import { stringifySchemaCached } from '../schema-jsonify.ts'
import type { AgentMeta, ResourceMeta, WorkflowMeta } from '../resource-meta.ts'
import { splitZcodeModelRef } from '../zcode-model-ref.ts'
// src/shared/__tests__/run-vocabulary.test.ts
//
// [subagent-observability u-foundation] run-vocabulary 词表枚举完整性测试锚
// （设计 §3.4「FailureCause.kind 词表与 SettlementReason 结清枚举同款枚举完整性
// 测试锚」——run-vocabulary 同位）。
//
// 锁定范围：
//   ① SettlementReason 结清枚举封闭五值（completed/failed/cancelled/lost/no_result，
//      §3.3.6）+ 解析缺省 unknown 的 fail-visible 类型面（词表外 reason 不落五值）
//      + 与 extension-protocol SETTLEMENT_REASONS 的跨包对拍（词表漂移防线）；
//   ② WorkflowSettlementOutcome 四值（含 partially_succeeded 成员交付结算派生档，§3.3.8）+ 双包
//      对账的 core 侧成员集合（runtime workflow-outcome-vocab-parity 断言的 core
//      输入面）。
//
// [cleanup-legacy] DoneReason 三词表对拍段与 RunDoneReason 镜像锚随 DoneReason
// 权威词表退役（agent-call-types）删除；time_limited 成员（run 级超时终局）随
// 墙钟判死机制全仓退役（ADR-0190）从 WorkflowSettlementOutcome / RunErrorCode / RunDoneReason
// 三处一并收窄——历史事件解析按 ADR-0141 旧格式一刀切口径处置（legacy_format_
// unsupported），不再为已无写入方的成员保留解析词表。
//
// 纯常量/纯函数断言，零 fs / 零 timer——不触碰真实数据目录。




describe("SettlementReason 结清枚举（§3.3.6 封闭五值）", () => {
  it("恰为五值：completed/failed/cancelled/lost/no_result（词表封闭——新增成员同 commit 登记常量与本断言）", () => {
    expect([...ALL_SETTLEMENT_REASONS]).toEqual([
      "completed",
      "failed",
      "cancelled",
      "lost",
      "no_result",
    ]);
    expect(new Set(ALL_SETTLEMENT_REASONS).size).toBe(ALL_SETTLEMENT_REASONS.length);
  });

  it("解析缺省 unknown 在 ResolvedSettlementReason 值域（fail-visible——词表外 reason 不落五值，不产假成功）", () => {
    const parsed: ResolvedSettlementReason = "unknown";
    expect(parsed).toBe("unknown");
    // unknown 不是结清事实——不在封闭五值内（解析缺省与结清词表分层）。
    expect(ALL_SETTLEMENT_REASONS).not.toContain("unknown");
  });

  it("lost 与 no_result 边界语义互异（lost = 有宿主重启事实；no_result = 无事实可依/被接管）", () => {
    expect(ALL_SETTLEMENT_REASONS).toContain("lost");
    expect(ALL_SETTLEMENT_REASONS).toContain("no_result");
    expect("lost").not.toBe("no_result");
  });

  it("双包词表对拍：core ALL_SETTLEMENT_REASONS 与 extension-protocol SETTLEMENT_REASONS 逐成员一致（词表漂移跨包防线）", () => {
    // core 是结清产值权威写侧、protocol 是落盘 reason 的解析权威通道——两侧各自
    // 持同值字面量（依赖方向 core → protocol，protocol 不反向引 core），漂移只能
    // 靠本对拍抓：任一侧增删/改名成员即红，强迫同批登记。
    expect([...ALL_SETTLEMENT_REASONS]).toEqual([...SETTLEMENT_REASONS]);
    expect(new Set(ALL_SETTLEMENT_REASONS).size).toBe(new Set(SETTLEMENT_REASONS).size);
  });
});

describe("WorkflowSettlementOutcome 枚举完整性（§3.3.8 成员交付派生档）", () => {
  it("四值：done/failed/cancelled + partially_succeeded（成员交付结算派生的独立档）", () => {
    expect([...ALL_RUN_OUTCOMES]).toEqual([
      "done",
      "failed",
      "cancelled",
      "partially_succeeded",
    ]);
  });

  it("interrupted 不在 outcome 词表（[D2] 移出入 lifecycle 暂停态——回归锚保持）", () => {
    expect(ALL_RUN_OUTCOMES).not.toContain("interrupted");
  });

  it("time_limited 不在 outcome 词表（[cleanup-legacy] 墙钟判死退役，无写入方成员删除）", () => {
    expect(ALL_RUN_OUTCOMES).not.toContain("time_limited");
  });
});

// ===== 并入自 no-ask-env-key.test.ts（机械合并：test-growth 文件数棘轮）=====
describe("merged:no-ask-env-key.test.ts", () => {
// no-ask 孙进程快照 env 键的跨包对拍（漂移防线）。
//
// 键名两端：
//   - 规范名（读侧）：@zhushanwen/extension-protocol no-ask.ts 的 TAIJI_AGENT_NO_ASK
//     （isNoAskActive 按它读孙进程快照）；
//   - 写侧本地副本：@zhushanwen/pi-subagent-cli constants.ts 的 NO_ASK_ENV_VAR
//     （buildChildEnv 按它写 "1"；该包依赖面不含 extension-protocol，无法直引）。
//
// 两侧各自是「本地单源」——等值没有任何编译期约束，靠本测试钉住。任一侧改名
// 而另一侧未同步时本测试红，防止快照键静默漂移（写侧写了读侧不认识的名 = 全托管
// 在孙进程内静默失效，fail-open 方向的错误无报警面）。

describe("no-ask 快照 env 键跨包对拍", () => {
  it("extension-protocol 规范名 === pi-subagent-cli 写侧副本", () => {
    expect(NO_ASK_ENV_VAR).toBe(TAIJI_AGENT_NO_ASK);
    // 值本身也是契约（子进程 env 键名走 execve 继承，与源码标识符无关）
    expect(TAIJI_AGENT_NO_ASK).toBe("TAIJI_AGENT_NO_ASK");
  });
});
})

// ===== 并入自 schema-jsonify.test.ts（机械合并：test-growth 文件数棘轮）=====
describe("merged:schema-jsonify.test.ts", () => {
/**
 * stringifySchemaCached — schema JSON 序列化单测。
 *
 * 断言范围（收敛后：直调 JSON.stringify + fail-loud 护栏）：
 * - 输出与直接 JSON.stringify 逐字节一致
 * - schema 含 toJSON: () => undefined 时抛含恢复指引的错误（不静默产垃圾串）
 */


describe("stringifySchemaCached — schema JSON 序列化", () => {
  it("输出与直接 JSON.stringify 逐字节一致", () => {
    const schema = { type: "object", properties: { n: { type: "number" } } };
    expect(stringifySchemaCached(schema)).toBe(JSON.stringify(schema));
  });

  // [review 修复] TS lib 盲区回归：schema 含 toJSON: () => undefined 钩子时
  // JSON.stringify 运行时返回 undefined，违反声明的 string 返回类型——现 fail-loud
  // 抛含恢复指引的错误，不静默返回 undefined / 垃圾串。
  it("[review 修复] schema 含 toJSON: () => undefined → 抛含恢复指引的错误", () => {
    const bad = { type: "object", toJSON: () => undefined };
    expect(() => stringifySchemaCached(bad)).toThrowError(
      /stringifySchemaCached: JSON\.stringify returned undefined.*Recovery:/s,
    );
    // 正常 schema 不受影响（toJSON 返回合法值时按其返回值序列化）
    const good = { type: "object", toJSON: () => ({ type: "string" }) };
    expect(stringifySchemaCached(good)).toBe('{"type":"string"}');
  });
});
})

// ===== 并入自 resource-meta.test.ts（机械合并：test-growth 文件数棘轮）=====
describe("merged:resource-meta.test.ts", () => {
/**
 * resource-meta 类型族测试（v5 §11.1）
 *
 * 编译期 + 运行期判别 ResourceMeta 联合。
 */


describe("ResourceMeta 类型族", () => {
  it("WorkflowMeta 判别 kind='workflow'", () => {
    const wf: WorkflowMeta = {
      kind: "workflow",
      name: "chain",
      description: "test",
      phases: ["a"],
    };
    expect(wf.kind).toBe("workflow");
  });

  it("AgentMeta 判别 kind='agent'", () => {
    const ag: AgentMeta = {
      kind: "agent",
      name: "reviewer",
      description: "review",
    };
    expect(ag.kind).toBe("agent");
  });

  it("联合类型 kind 判别 narrowing", () => {
    function isWorkflow(m: ResourceMeta): m is WorkflowMeta {
      return m.kind === "workflow";
    }
    const wf: ResourceMeta = { kind: "workflow", name: "x", description: "", phases: [] };
    const ag: ResourceMeta = { kind: "agent", name: "y", description: "" };
    expect(isWorkflow(wf)).toBe(true);
    expect(isWorkflow(ag)).toBe(false);
  });

  it("可选字段缺省为 undefined", () => {
    const wf: WorkflowMeta = {
      kind: "workflow",
      name: "x",
      description: "",
      phases: [],
    };
    expect(wf.parameters).toBeUndefined();
    expect(wf.usage).toBeUndefined();
    expect(wf.when).toBeUndefined();
  });
});
})

// ===== 并入自 zcode-model-ref.test.ts（机械合并：test-growth 文件数棘轮）=====
describe("merged:zcode-model-ref.test.ts", () => {
// src/shared/__tests__/zcode-model-ref.test.ts
//
// [⑦ 模型引用三元组化] splitZcodeModelRef 收敛到 parseModelSelector 单源后的语义锚定：
// 切分语法（`/` 取第一个、id 可含 `/`、合法 thinking 档位后缀剥离、非白名单冒号不误剥）
// 只在 shared/model-ref.ts 裁决，本文件锁定 zcode 命名域返回形状（providerId/modelId）
// 与单源语义一致——防未来回退为本地 split 双实现漂移。



describe("splitZcodeModelRef（parseModelSelector 单源语义）", () => {
  it("规范全名 provider/model → {providerId, modelId}", () => {
    expect(splitZcodeModelRef("zai-coding-cn/glm-5.3")).toEqual({
      providerId: "zai-coding-cn",
      modelId: "glm-5.3",
    });
  });

  it("id 含斜杠：`/` 取第一个（id 保留余段），与 parseModelSelector 同源", () => {
    expect(splitZcodeModelRef("prov/org/model")).toEqual({
      providerId: "prov",
      modelId: "org/model",
    });
  });

  it("合法 thinking 档位后缀随单源剥离（档位不进 modelId）", () => {
    expect(splitZcodeModelRef("prov/model:xhigh")).toEqual({
      providerId: "prov",
      modelId: "model",
    });
  });

  it("非白名单冒号不误剥（model:foo 仍属 id）", () => {
    expect(splitZcodeModelRef("prov/model:foo")).toEqual({
      providerId: "prov",
      modelId: "model:foo",
    });
  });

  it("无斜杠形态：providerId 空串、整串进 modelId", () => {
    expect(splitZcodeModelRef("bare-model")).toEqual({
      providerId: "",
      modelId: "bare-model",
    });
  });
});
})
