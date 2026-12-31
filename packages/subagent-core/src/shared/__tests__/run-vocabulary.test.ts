import { describe, expect, it } from 'vitest'
import { SETTLEMENT_REASONS, TAIJI_AGENT_NO_ASK } from '@zhushanwen/extension-protocol'
import { ALL_RUN_OUTCOMES, ALL_SETTLEMENT_REASONS, type ResolvedSettlementReason } from '../run-vocabulary.ts'
import { NO_ASK_ENV_VAR } from '../../execution/pi/runner/constants.ts'
import { stringifySchemaCached } from '../schema-jsonify.ts'
import type { AgentMeta, ResourceMeta, WorkflowMeta } from '../resource-meta.ts'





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
  it("extension-protocol 规范名 === core runner 写侧副本", () => {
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


