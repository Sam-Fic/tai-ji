// review-fix-loop 默认终止判据（zeroSuggestions=false：must-fix 清零即停止 reviewer
// 循环）的产物级离线单测。
//
// 测试方法：用 new AsyncFunction 加载构建产物 workflows/review-fix-loop.js 全文，
// 注入 mock 沙箱全局（$ARGS/$CTX/agent/effect/phase/log/signal/fs/os/path）后离线驱动
// 执行——纯 mock：agent/effect/fs 全部内存对象，零真进程 / 零网络 / 零 LLM / 零盲等，
// 毫秒级跑完。断言对象 = 调用方可感知结果（workflow 返回值 + agent 派发记录）。
//
// 路径纪律：全部用 /virtual/... 虚拟路径（不触碰真实文件系统，fs mock 只读 facade，
// 写入走内存 Map），不依赖 os.tmpdir / mkdtemp。
//
// 场景：
//   ① 默认模式（不传 zeroSuggestions）：R1 must-fix+1 suggestion+1 → fix 后 R2
//      must-fix=0 suggestion=1 → must-fix 清零即停（无 round-3 reviewer），残余
//      suggestion 随 result.residualSuggestions 带出、remaining/mustFixRemaining 干净；
//   ② zeroSuggestions: true：同①前两轮，R2 后 suggestion 仍 >0 → 继续修复并派发
//      round-3 reviewer（旧行为保留），全清后 clean 收工、residualSuggestions 空；
//   ③ maxRounds 硬上限（不受 zeroSuggestions 影响）：每轮 must-fix=1 跑满 2 轮 →
//      terminated="max-rounds"、mustFixRemaining>0；
//   ④ maxRounds:1 + 默认模式：首轮 must-fix=0 且 suggestion>0 → 走默认 must-fix 清零
//      正常 clean 停（不误报 max-rounds），且 fix 阶段未到达。
import { readFileSync } from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import vm from "node:vm";

import { describe, expect, it } from "vitest";

import { WORKFLOW_FACADE_NAMES } from "../workflow/sandbox/facade-names";
import {
  collectResidualSuggestions,
  countUnclosedMustFix,
  hasUnclosedMustFix,
  type LedgerEntryLike,
} from "../../workflows/src/review-fix-loop.shared";

const WORKFLOW_SOURCE = readFileSync(
  nodePath.join(__dirname, "..", "..", "workflows", "review-fix-loop.js"),
  "utf8",
);

// 与既有产物级测试同款：AsyncFunction 全局在 TS lib 里无构造器类型，经原型链取用
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
  ...args: string[]
) => (...args: unknown[]) => Promise<unknown>;

// ── 沙箱 mock 基建 ──────────────────────────────────────────────────

type EffectEnvelope = { ok: true; value?: unknown } | { ok: false; error: { code: string; message: string } };

/** 一次 agent 派发的可观测记录（name = 角色身份键，prompt 供轮次断言）。 */
interface AgentCallRecord { // oe-exempt:20261230:test:harness 派发记录的观测形状（name/prompt），仅测试消费
  name: string;
  prompt: string;
}

interface HarnessOptions { // oe-exempt:20261230:test:harness 场景配置（args + 按角色分派的 mock 返回值），仅测试消费
  args: Record<string, unknown>;
  /** reviewer 每次派发的结构化返回（按派发序消费；越界 = 行为与场景预期不符即测试红）。 */
  reviewerValues: unknown[];
  /** aggregator 每轮的结构化返回（按轮序消费）。 */
  aggregateValues: unknown[];
  /** fixer 每轮的结构化返回（按轮序消费；未被消费 = fix 阶段未到达）。 */
  fixerValues: unknown[];
}

interface Harness { // oe-exempt:20261230:test:离线沙箱句柄（run + 派发记录查询），仅测试消费
  run(): Promise<Record<string, unknown>>;
  agentCalls: AgentCallRecord[];
  reviewers(): AgentCallRecord[];
  aggregates(): AgentCallRecord[];
  fixers(): AgentCallRecord[];
  effectCalls: { name: string; input: Record<string, unknown> }[];
}

const okEnvelope = (value: unknown): EffectEnvelope => ({ ok: true, value });

/** 构建离线沙箱并驱动产物脚本。agent 按 name 分派（aggregate / fix-<组id> / reviewer）。 */
function buildHarness(options: HarnessOptions): Harness {
  const logs: string[] = [];
  const agentCalls: AgentCallRecord[] = [];
  const effectCalls: { name: string; input: Record<string, unknown> }[] = [];
  const writtenFiles = new Map<string, string>();
  let revIdx = 0;
  let aggIdx = 0;
  let fixIdx = 0;

  const agentMock = async (call: { name?: string; prompt?: unknown }): Promise<EffectEnvelope> => {
    const name = typeof call.name === "string" ? call.name : "";
    const prompt = typeof call.prompt === "string" ? call.prompt : "";
    agentCalls.push({ name, prompt });
    let value: unknown;
    if (name === "aggregate") {
      value = options.aggregateValues[aggIdx++];
      if (value === undefined) throw new Error("harness: aggregate value exhausted（轮次行为与场景预期不符）");
    } else if (name.startsWith("fix-")) {
      value = options.fixerValues[fixIdx++];
      if (value === undefined) throw new Error("harness: fixer value exhausted（fix 轮次行为与场景预期不符）");
    } else {
      value = options.reviewerValues[revIdx++];
      if (value === undefined) throw new Error("harness: reviewer value exhausted（多派发的 reviewer 轮未被场景预期覆盖）");
    }
    return okEnvelope(value);
  };

  // git.exec 的确定性响应：rev-parse 返回稳定 hash/路径，diff 返回空集（fix 后无文件变更，
  // modifiedFiles=[] 不影响终止判据）。
  const FAKE_HEAD = "0123456789abcdef0123456789abcdef01234567";
  const gitExecValue = (argv: unknown): Record<string, unknown> => {
    const args = Array.isArray(argv) ? argv.map((a) => String(a)) : [];
    if (args[0] === "rev-parse" && args[1] === "--show-toplevel") {
      return { exitCode: 0, stdout: "/virtual/repo\n", stderr: "" };
    }
    if (args[0] === "rev-parse" && args[1] === "--abbrev-ref") {
      return { exitCode: 0, stdout: "fix-test\n", stderr: "" };
    }
    if (args[0] === "rev-parse") {
      return { exitCode: 0, stdout: FAKE_HEAD + "\n", stderr: "" };
    }
    return { exitCode: 0, stdout: "", stderr: "" };
  };

  const effectMock = async (name: string, input: unknown): Promise<EffectEnvelope> => {
    const record = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
    effectCalls.push({ name, input: record });
    if (name === "env.get") return okEnvelope({ value: "" });
    if (name === "fs.writeFile" || name === "fs.writeFileAtomic") {
      writtenFiles.set(String(record.path), String(record.content ?? ""));
      return okEnvelope(undefined);
    }
    if (name === "fs.mkdir" || name === "fs.rename") return okEnvelope(undefined);
    if (name === "git.exec") return okEnvelope(gitExecValue(record.args));
    return okEnvelope(undefined);
  };

  // 只读 fs facade：STATE_FILE / run.json 均不存在（readFileSync 恒 ENOENT——loadState
  // 走 freshState、rotateRunJson 走无归档）；statSync 恒成功（validateAgentPaths 放行）。
  const fsFacade = {
    readFileSync: (_p: string, _enc?: string): string => {
      throw new Error("ENOENT: /virtual file not present (mock fs)");
    },
    existsSync: (): boolean => false,
    readdirSync: (): string[] => [],
    statSync: (): Record<string, unknown> => ({}),
  };

  const osFacade = {
    homedir: (): string => "/virtual/home",
    tmpdir: (): string => "/virtual/tmp",
    platform: (): string => "darwin",
  };

  const values: Record<(typeof WORKFLOW_FACADE_NAMES)[number], unknown> = {
    $ARGS: options.args,
    $CTX: { runId: "wf-test", createdAt: 1700000000000, workspace: "/virtual/repo" },
    agent: agentMock,
    effect: effectMock,
    phase: (_n: string) => undefined,
    log: (...parts: unknown[]) => {
      logs.push(parts.map((p) => String(p)).join(" "));
    },
    signal: new AbortController().signal,
    fs: fsFacade,
    os: osFacade,
    path: nodePath,
  };

  const execute = async (): Promise<Record<string, unknown>> => {
    // AsyncFunction 构造即静态语法校验；顶层 return result 即 workflow 返回值
    const fn = new AsyncFunction(...WORKFLOW_FACADE_NAMES, WORKFLOW_SOURCE);
    return (await fn(...WORKFLOW_FACADE_NAMES.map((n) => values[n]))) as Record<string, unknown>;
  };
  return {
    run: execute,
    agentCalls,
    reviewers: () => agentCalls.filter((c) => c.name !== "aggregate" && !c.name.startsWith("fix-")),
    aggregates: () => agentCalls.filter((c) => c.name === "aggregate"),
    fixers: () => agentCalls.filter((c) => c.name.startsWith("fix-")),
    effectCalls,
  };
}

// ── 结构化返回工厂（对齐产物 schema 必填与 normalize 解析要求） ──────────

const V_REVIEWER_MD = "/virtual/repo/.agents/review-code.md";

interface ReconItem { // oe-exempt:20261230:test:reviewer reconciliation 申报的测试输入形状，仅测试消费
  prev_id: string;
  status: "fixed" | "not-fixed" | "regressed";
  evidence?: string;
}

function reviewerValue(mustFix: number, suggestion: number, recon: ReconItem[] = []): Record<string, unknown> {
  return {
    report_file: "/virtual/repo/.review/report-r.md",
    must_fix: mustFix,
    suggestion,
    reconciliation: recon,
  };
}

interface LedgerItem { // oe-exempt:20261230:test:聚合台账条目的测试输入形状（schema 必填子集），仅测试消费
  id: string;
  severity: "critical" | "major" | "minor";
  title: string;
  files: string[];
  evidence: string;
  guidance: string;
  adjudication: "evidence";
}

function mfEntry(id: string, severity: "critical" | "major" = "critical", title = "critical defect"): LedgerItem {
  return { id, severity, title, files: ["/virtual/repo/a.ts"], evidence: "a.ts:1 hard evidence", guidance: "fix it at a.ts:1", adjudication: "evidence" };
}

function sugEntry(id: string, title = "minor polish"): LedgerItem {
  return { id, severity: "minor", title, files: ["/virtual/repo/b.ts"], evidence: "b.ts:2 minor evidence", guidance: "polish b.ts:2", adjudication: "evidence" };
}

function aggregateValue(params: {
  mustFix: number;
  suggestion: number;
  mustFixIds: LedgerItem[];
  suggestionIds: LedgerItem[];
}): Record<string, unknown> {
  return {
    report_file: "/virtual/repo/.review/aggregated.md",
    must_fix: params.mustFix,
    suggestion: params.suggestion,
    must_fix_ids: params.mustFixIds,
    suggestion_ids: params.suggestionIds,
    groups: [
      { id: "G1", issueIds: [...params.mustFixIds, ...params.suggestionIds].map((e) => e.id), files: [], note: "single group" },
    ],
  };
}

function fixerValue(handledIds: string[]): Record<string, unknown> {
  return {
    fixed_count: handledIds.length,
    fixes: handledIds.map((issue_id) => ({
      issue_id,
      description: "fixed " + issue_id,
      self_check: "grep -n '" + issue_id + "' /virtual/repo/a.ts; expect no hit",
      affected_files: ["/virtual/repo/a.ts"],
    })),
    deferred: [],
    disputed: [],
  };
}

/** 断言 result 的终态契约字段形状（双平台同名同构的返回值）。 */
function expectResidualShape(entry: unknown): void {
  expect(entry).toEqual(
    expect.objectContaining({ id: expect.any(String), severity: "minor", files: expect.any(Array), title: expect.any(String) }),
  );
}

// ── 场景①：默认模式 must-fix 清零即停 ─────────────────────────────

describe("review-fix-loop 默认终止判据（zeroSuggestions=false）：must-fix 清零即停", () => {
  it("场景①：R2 must-fix=0 而 suggestion=1 → 无 round-3 reviewer，clean 终态 + residualSuggestions 带出", async () => {
    const harness = buildHarness({
      args: { targetType: "file", target: "/virtual/repo/doc.md", batch1: V_REVIEWER_MD },
      reviewerValues: [
        // R1：must-fix + suggestion 各 1
        reviewerValue(1, 1, []),
        // R2：must-fix 清零（MF-1 fix-attempted 未再现 → 清单关闭），suggestion 残余
        reviewerValue(0, 1, [
          { prev_id: "MF-1", status: "fixed", evidence: "a.ts:1 the defect line is gone" },
          { prev_id: "S-1", status: "not-fixed" },
        ]),
      ],
      aggregateValues: [
        aggregateValue({ mustFix: 1, suggestion: 1, mustFixIds: [mfEntry("MF-1")], suggestionIds: [sugEntry("S-1")] }),
        aggregateValue({ mustFix: 0, suggestion: 1, mustFixIds: [], suggestionIds: [sugEntry("S-1")] }),
      ],
      fixerValues: [
        // R1 fixer 把 must-fix 与 minor 都申报 fixes（ES3：active suggestion 必须入账）
        fixerValue(["MF-1", "S-1"]),
      ],
    });

    const result = await harness.run();

    // reviewer 只派 2 次（R1/R2），没有任何 round-3 的 reviewer 调用（与场景②对照）
    expect(harness.reviewers()).toHaveLength(2);
    expect(harness.reviewers()[1]!.prompt).toContain("Round 2/");
    expect(harness.aggregates()).toHaveLength(2);
    expect(harness.fixers()).toHaveLength(1);

    expect(result.terminated).toBe("clean");
    expect(result.mustFixRemaining).toBe(0);
    // 残余 suggestion 完整带出（不静默吞掉），且不在 remaining 中
    const residual = result.residualSuggestions;
    expect(Array.isArray(residual)).toBe(true);
    expect(residual).toHaveLength(1);
    expectResidualShape((residual as unknown[])[0]);
    expect((residual as { id: string }[])[0]).toMatchObject({ id: "S-1", severity: "minor", title: "minor polish", files: [] });
    // pi 条目模型不落 files（buildIssueEntry 无该键，files 只在聚合条目层）——residual 以
    // state.issues 为准（任务口径），files 兜底空数组；zcode 侧同名字段有真实 files
    expect(result.remaining).toEqual([]);
    // message 不把 clean 伪装成无残余
    expect(String(result.message)).toContain("Residual suggestions: 1");
    // 残余 suggestion 已移交 deferred（knownRemaining 口径一致）
    // 残余 suggestion 已移交 deferred（knownRemaining 口径一致）：取最后一次 state.json
    // 落盘快照（首次是 round 1 后，S-1 尚 open）
    const stateWrite = [...harness.effectCalls].reverse().find((c) => c.name === "fs.writeFileAtomic");
    expect(stateWrite).toBeDefined();
    const stateJson = JSON.parse(String(stateWrite!.input.content)) as { issues: Record<string, { status: string; severity: string }> };
    expect(stateJson.issues["S-1"]!.status).toBe("deferred");
    expect(stateJson.issues["MF-1"]!.status).toBe("fixed");
  });

  it("场景②：zeroSuggestions=true 保留旧行为——第 3 轮 reviewer 确实派发，全清后 clean 且 residualSuggestions 空", async () => {
    const harness = buildHarness({
      args: { targetType: "file", target: "/virtual/repo/doc.md", batch1: V_REVIEWER_MD, zeroSuggestions: true },
      reviewerValues: [
        reviewerValue(1, 1, []),
        reviewerValue(0, 1, [
          { prev_id: "MF-1", status: "fixed", evidence: "a.ts:1 the defect line is gone" },
          { prev_id: "S-1", status: "not-fixed" },
        ]),
        // R3：suggestion 也清零（S-1 修复未再现）
        reviewerValue(0, 0, [
          { prev_id: "S-1", status: "fixed", evidence: "b.ts:2 polished, verified" },
        ]),
      ],
      aggregateValues: [
        aggregateValue({ mustFix: 1, suggestion: 1, mustFixIds: [mfEntry("MF-1")], suggestionIds: [sugEntry("S-1")] }),
        aggregateValue({ mustFix: 0, suggestion: 1, mustFixIds: [], suggestionIds: [sugEntry("S-1")] }),
      ],
      fixerValues: [
        fixerValue(["MF-1", "S-1"]),
        // R2 fixer 再处理残余 suggestion（S-1 round2 被 reconcile 判 regressed 后重修）
        fixerValue(["S-1"]),
      ],
    });

    const result = await harness.run();

    // 与场景①对比：确实发起了第 3 轮 reviewer（旧循环行为保留）
    expect(harness.reviewers()).toHaveLength(3);
    expect(harness.reviewers()[2]!.prompt).toContain("Round 3/");
    expect(result.terminated).toBe("clean");
    expect(result.mustFixRemaining).toBe(0);
    expect(result.residualSuggestions).toEqual([]);
    expect(result.remaining).toEqual([]);
    expect(String(result.message)).not.toContain("Residual suggestions");
  });

  it("场景③：maxRounds=2 硬上限不受 zeroSuggestions 影响——每轮 must-fix=1 跑满即 max-rounds 且 mustFixRemaining>0", async () => {
    const harness = buildHarness({
      args: { targetType: "file", target: "/virtual/repo/doc.md", batch1: V_REVIEWER_MD, maxRounds: 2, stuckThreshold: 5 },
      reviewerValues: [
        reviewerValue(1, 0, []),
        // R2：must-fix 仍未修好（not-fixed 对账）
        reviewerValue(1, 0, [{ prev_id: "MF-1", status: "not-fixed" }]),
      ],
      aggregateValues: [
        aggregateValue({ mustFix: 1, suggestion: 0, mustFixIds: [mfEntry("MF-1")], suggestionIds: [] }),
        // 延续条目同 id 同 title（真实聚合器延续形态；title 漂移会触发编号撞车防护分新键）
        aggregateValue({ mustFix: 1, suggestion: 0, mustFixIds: [mfEntry("MF-1")], suggestionIds: [] }),
      ],
      fixerValues: [fixerValue(["MF-1"]), fixerValue(["MF-1"])],
    });

    const result = await harness.run();

    expect(harness.reviewers()).toHaveLength(2);
    expect(result.terminated).toBe("max-rounds");
    expect(result.mustFixRemaining).toBe(1);
    const remaining = result.remaining as { id: string; severity: string }[];
    expect(remaining).toHaveLength(1);
    expect(remaining[0]).toMatchObject({ id: "MF-1" });
    // must-fix（critical）不进 residualSuggestions（口径 = minor）
    expect(result.residualSuggestions).toEqual([]);
  });

  it("场景④：maxRounds=1 且首轮 must-fix=0、suggestion>0 → 默认判据 clean 停（不误报 max-rounds），fix 阶段未到达", async () => {
    const harness = buildHarness({
      args: { targetType: "file", target: "/virtual/repo/doc.md", batch1: V_REVIEWER_MD, maxRounds: 1 },
      reviewerValues: [reviewerValue(0, 1, [])],
      aggregateValues: [
        aggregateValue({ mustFix: 0, suggestion: 1, mustFixIds: [], suggestionIds: [sugEntry("S-1")] }),
      ],
      fixerValues: [],
    });

    const result = await harness.run();

    expect(harness.reviewers()).toHaveLength(1);
    expect(harness.aggregates()).toHaveLength(1);
    // 终止分支在 fix 之前：fixer 从未被派发
    expect(harness.fixers()).toHaveLength(0);
    expect(result.terminated).toBe("clean");
    expect(result.mustFixRemaining).toBe(0);
    expect(result.remaining).toEqual([]);
    const residual = result.residualSuggestions as { id: string }[];
    expect(residual).toHaveLength(1);
    expect(residual[0]).toMatchObject({ id: "S-1", severity: "minor" });
  });
});

// ── 终态纯函数直测（extractFn 从构建产物截取，shared 谓词真引用） ─────

describe("review-fix-loop 终态字段纯函数（buildResidualSuggestions / buildMustFixRemaining）", () => {
  // 与 review-fix-loop-script.test.ts 同款机制：按函数名从产物源码截取函数段求值
  function extractFn(name: string): string {
    const marker = "function " + name + "(";
    const declStart = WORKFLOW_SOURCE.indexOf(marker);
    if (declStart < 0) throw new Error("extraction guard failed: " + marker + " not found");
    const open = WORKFLOW_SOURCE.indexOf("{", declStart + marker.length - 1);
    let depth = 0;
    for (let i = open; i < WORKFLOW_SOURCE.length; i++) {
      if (WORKFLOW_SOURCE[i] === "{") depth++;
      else if (WORKFLOW_SOURCE[i] === "}") {
        depth--;
        if (depth === 0) return WORKFLOW_SOURCE.slice(declStart, i + 1);
      }
    }
    throw new Error("extraction guard failed: unbalanced braces for " + name);
  }

  function loadTerminalFns(): {
    buildResidualSuggestions: (issues: unknown) => unknown[];
    buildMustFixRemaining: (issues: unknown) => number;
  } {
    const src = [
      extractFn("buildResidualSuggestions"),
      extractFn("buildMustFixRemaining"),
      "({ buildResidualSuggestions, buildMustFixRemaining })",
    ].join("\n");
    // 与 review-fix-loop-script.test.ts 同款 vm 求值：注入 shared 单源谓词（与产物拼接段同一实现），
    // 其余 intrinsics（Object/JSON 等）由新 context 自带
    const sandbox: vm.Context = { collectResidualSuggestions, countUnclosedMustFix };
    return vm.runInNewContext(src, sandbox) as {
      buildResidualSuggestions: (issues: unknown) => unknown[];
      buildMustFixRemaining: (issues: unknown) => number;
    };
  }

  it("buildResidualSuggestions：字典键作 id；fixed/disputed 排除、deferred 纳入；缺 title/files 兜底空值；null 条目过滤", () => {
    const { buildResidualSuggestions } = loadTerminalFns();
    const out = buildResidualSuggestions({
      "S-1": { severity: "minor", status: "deferred", deferredReason: "handed over" },
      "S-2": { severity: "minor", status: "fixed" },
      "S-3": { severity: "minor", status: "disputed" },
      "S-4": { severity: "minor", status: "open", title: "kept residual", files: ["b.ts", 42, " "] },
      "MF-1": { severity: "critical", status: "open", title: "must-fix stays out" },
      "J-1": null,
    }) as Array<{ id: string; severity: string; files: string[]; title: string }>;

    expect(out).toHaveLength(2);
    expect(out[0]).toEqual({ id: "S-1", severity: "minor", files: [], title: "" });
    expect(out[1]).toEqual({ id: "S-4", severity: "minor", files: ["b.ts"], title: "kept residual" });
  });

  it("buildResidualSuggestions：undefined 清单 → 空数组", () => {
    const { buildResidualSuggestions } = loadTerminalFns();
    expect(buildResidualSuggestions(undefined)).toEqual([]);
    expect(buildResidualSuggestions({})).toEqual([]);
  });

  it("buildMustFixRemaining：非 minor 且非 fixed/deferred/disputed 才计数；minor 恒不计；空态 0", () => {
    const { buildMustFixRemaining } = loadTerminalFns();
    expect(
      buildMustFixRemaining({
        "MF-1": { severity: "critical", status: "open" },
        "MF-2": { severity: "major", status: "fix-attempted" },
        "MF-3": { severity: "critical", status: "disputed" },
        "S-1": { severity: "minor", status: "open" },
      }),
    ).toBe(2);
    expect(buildMustFixRemaining({ "S-1": { severity: "minor", status: "open" } })).toBe(0);
    expect(buildMustFixRemaining(undefined)).toBe(0);
    expect(buildMustFixRemaining({})).toBe(0);
    expect(buildMustFixRemaining({ "X-1": null })).toBe(0);
  });
});

// ── shared 单源谓词直测（两侧模板共用，防谓词漂移） ─────────────────

describe("shared 终态谓词（hasUnclosedMustFix / countUnclosedMustFix / collectResidualSuggestions）", () => {
  it("hasUnclosedMustFix：非 minor 未关闭在场即 true；全关闭 / 全 minor / 空清单为 false", () => {
    expect(hasUnclosedMustFix([{ severity: "critical", status: "open" }])).toBe(true);
    expect(hasUnclosedMustFix([{ severity: "major", status: "fix-attempted" }])).toBe(true);
    expect(hasUnclosedMustFix([{ severity: "critical", status: "fixed" }, { severity: "major", status: "deferred" }])).toBe(false);
    expect(hasUnclosedMustFix([{ severity: "minor", status: "open" }])).toBe(false);
    expect(hasUnclosedMustFix([])).toBe(false);
    expect(hasUnclosedMustFix([null, undefined])).toBe(false);
  });

  it("collectResidualSuggestions：files 非字符串元素剔除；id 非字符串兜底空串", () => {
    const entries: LedgerEntryLike[] = [
      { id: "S-9", severity: "minor", status: "regressed", title: "t", files: "not-an-array" },
      { severity: "minor", status: "deferred", files: ["x.ts"] },
    ];
    const out = collectResidualSuggestions(entries);
    expect(out).toEqual([
      { id: "S-9", severity: "minor", files: [], title: "t" },
      { id: "", severity: "minor", files: ["x.ts"], title: "" },
    ]);
  });
});
