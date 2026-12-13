// fan-out.js — N 个已知独立任务并行派发 + 全量收集（通用 subagent 编排）
//
// workflow2 物种（workflow-redesign F2/F6 同族）：自包含单文件——零本地 require
// （收集内核由 _shared/batch-collect.cjs 内联至本文件）、恒信封 agent()（恒 resolve
// {ok, value, error}，失败不 reject）、7 字段 AgentStepOpts（name 为成员身份键）。
//
// 模式：tasks 成员对象数组逐条派 agent()（Promise.all——信封恒 resolve，任一成员
// 失败不阻断其余成员、不阻断 run 收尾）→ 全量收集 → 可选 aggregate（末尾追加一个
// agent() 把全部结果归约成一份结论）。aggregate 缺省 false = 纯收集。
//
// 与 batch 的分工：batch 是 `subagent_batch` 批量 tool 的专用执行体（固定窗口并发池、
// 无归约节点）；本模板是通用编排面，归约段按需开启。收集语义（校验/结算/截断/收尾）
// 与 batch 同源（内核内联自 batch-collect.cjs，vitest 直载同一实现），差异只在本文件
// 的 aggregate 段。
//
// 成员级配置：成员对象的 agent（执行者 .md 绝对路径）/ model / thinkingLevel 是成员级
// 覆盖，未指定字段不进 agent() 调用——留给 run 级 model/thinkingLevel 继承（引擎侧：
// opts 显式值优先，缺省回落 run 级 spec）。name 由本模板按 "fan-out-" + i 构造——它是
// 成员复用身份键（同 run 内同名在途互斥），不承载显示语义；改值会破坏 resume 回放与
// 成员唯一性。
//
// 结果归因权威：results[].taskIndex 由本模板按派发序（$ARGS.tasks 下标）赋值，
// results[].task 文本同样以 $ARGS.tasks 为权威源——成员输出 schema 不含 taskIndex
// 字段，成员无从错报；「只重派失败任务」的归因不因成员输出错位而错杀。
//
// 用法：
//   workflow run fan-out --args 'tasks=[{"task":"任务一","agent":"/path/a.md"},{"task":"任务二"}]'（pi 宿主语法）
//   zsw workflow --workflow fan-out --workdir <绝对路径>（zsw 宿主直参语法；per-workflow
//   参数用 zsw 专属 flag，语义见 @pi-meta parameters；tasks 必填且为成员对象数组）
//
// ⚠️ lintScript 约束（本脚本已遵守）：含 agent() 入口，禁止 bare IIFE，禁止 result 变量名

/* @pi-meta
name: fan-out
description: 通用编排：N 个已知独立任务并行派发并全量收集，可选把全部结果归约成一份结论
when: N 个相互独立的任务需要一次派发并行执行并收齐全部结果
notFor: 任务间有依赖顺序，或多视角分析同一目标
# phase 名带引号：声明提取只认带引号字符串（unquoted 形态会误报 "called but not in
# meta.phases" warning）
phases: ["fan-out", "aggregate"]
# thinkingLevel enum 与运行级白名单 THINKING_ORDER 同源（subagent-core src/shared/model-ref.ts；
# 模板为 eval 环境无法 import TS，此处字面量须手动同步）
parameters:
  type: object
  additionalProperties: false
  properties:
    tasks:
      type: array
      minItems: 1
      maxItems: 20
      items:
        type: object
        additionalProperties: false
        required: [task]
        properties:
          task: { type: string, minLength: 1 }
          agent: { type: string, pattern: "^/" }
          model: { type: string }
          thinkingLevel: { type: string, enum: ["off", "minimal", "low", "medium", "high", "xhigh", "max"] }
          deliverables:
            type: array
            minItems: 1
            items:
              type: object
              additionalProperties: false
              required: [kind]
              properties:
                kind: { type: string, enum: ["file", "structured_output"] }
                path: { type: string, minLength: 1 }
                minBytes: { type: integer, minimum: 1 }
    aggregate: { type: boolean, default: false }
  required: [tasks]
usage: |
  ## 使用说明
  - tasks 每个元素 = 一个成员对象：task 必填（完整自包含、可直接派发的任务描述），可选 agent（成员级执行者 .md 绝对路径，pattern ^/）/ model / thinkingLevel（成员级覆盖）；全部任务并行执行，结果一次性收齐
  - 成员未指定的 agent/model/thinkingLevel 留空继承 run 级默认；经 subagent_batch 工具调用时工具层会自动把运行级 agent 填进未指定的成员（该工具走 batch 模板，无 aggregate）
  - 任一成员失败不阻断其余成员：部分失败收尾 status=partial（失败条目带 taskIndex/error），只重派失败 taskIndex 对应的成员即可，勿全批重跑
  - 成员可选 deliverables（产物契约，机器可验证谓词）：[{kind:"file", path, minBytes}] 要求产物文件真实落盘（size ≥ minBytes，缺省 1 = 存在且非空）/ [{kind:"structured_output"}] 要求成员结构化产出有效。成员交付结算前校验：全不满足 → 该成员 failed（agent.no_deliverable）；部分满足 → 不算失败，缺项记 outcome.partialMembers（[{taskIndex, missing[]}]）与该成员条目 observations；不传 deliverables = 不做交付校验（行为与无此字段时一致）
  - aggregate=true 时末尾追加一个聚合 agent，把全部结果归约成一份结论（缺省 false 纯收集）
  - 每个成员输出 summary（数百字内，通知内联展示）+ 可选 fullReportPath（完整产物落盘路径）；结果总量超预算时按序截断并置 truncated 标记（taskIndex/status/路径/observations 恒完整）
  - 示例（pi 宿主语法）：workflow run fan-out --args 'tasks=[{"task":"统计 src 下 ts 文件数","agent":"/path/counting-agent.md"},{"task":"统计 src 下 md 文件数"}]'
  - 示例（zsw 宿主直参语法；`zsw` 为 CLI 简写，实际以注入段 node "<绝对路径>/bin/zsw.js" 形态为准）：zsw workflow --workflow fan-out --workdir <绝对路径>（per-workflow 参数用 zsw 专属 flag，语义见 @pi-meta parameters；tasks 必填且为成员对象数组）
*/

// ── 入参（$ARGS）──────────────────────────────────────────────────
// workflow2 新沙箱：$ARGS 是经 @pi-meta parameters 校验后的纯业务只读入参（引擎侧
// ajv 第一道）；下方校验为脚本入口纵深（直跑宿主无 handler 前置校验时兜底）。

const fs = require("node:fs");

/** workflow2 恒信封：agent() 恒 resolve {ok, value, error}，失败不 reject——成功取 value，失败 undefined。 */
const envValue = (env) => (env && typeof env === "object" && env.ok === true ? env.value : undefined);

/** 入口纵深：tasks 对象-only 契约（旧字符串形态/顶层 agents 残留 → 专属迁移文案）。 */
function assertTasksShape(args, tasks) {
  if (!Array.isArray(tasks) || tasks.length === 0) {
    throw new Error('fan-out: tasks is required (non-empty array). Correct: {"tasks":[{"task":"..."}]}');
  }
  if (tasks.some((t) => typeof t === "string")) {
    throw new Error(
      "fan-out: legacy args shape detected — string tasks predate the member-object parameter format. " +
        'Recovery: re-dispatch a NEW run with member-object tasks (Correct: {"tasks":[{"task":"...","agent":"/abs/a.md"}]})',
    );
  }
  if (typeof args.agents === "string" && args.agents !== "") {
    throw new Error(
      'fan-out: legacy args shape detected — top-level "agents" key present (predates the member-object parameter format). ' +
        "Recovery: re-dispatch a NEW run with member-object tasks (member-level agent lives on each task).",
    );
  }
  for (const t of tasks) {
    if (!t || typeof t !== "object" || typeof t.task !== "string" || t.task.trim() === "") {
      throw new Error('fan-out: each task must be objects with a non-blank "task" string');
    }
  }
  // deliverables 纵深校验（ajv enum 第一道之后的入口第二道）：空数组 / kind=file 缺 path /
  // structured_output 带 path / 词表外 kind → 入口 throw 带修正形态。
  for (const t of tasks) {
    const ds = t.deliverables;
    if (ds === undefined) continue;
    if (!Array.isArray(ds) || ds.length === 0) {
      throw new Error('fan-out: deliverables must be a non-empty array when present (Correct: [{"kind":"file","path":"/abs/out.md","minBytes":1}])');
    }
    for (const d of ds) {
      if (!d || typeof d !== "object") throw new Error("fan-out: deliverables elements must be objects");
      if (d.kind === "file") {
        if (typeof d.path !== "string" || d.path === "") {
          throw new Error('fan-out: deliverable kind=file requires a non-empty "path"');
        }
      } else if (d.kind === "structured_output") {
        if (d.path !== undefined) {
          throw new Error('fan-out: deliverable kind=structured_output takes no "path" (structured output is the member\'s schema return)');
        }
      } else {
        throw new Error('fan-out: deliverable kind must be "file" or "structured_output", got: ' + JSON.stringify(d.kind));
      }
    }
  }
}

// ── 收集内核（内联自 _shared/batch-collect.cjs；vitest 直载同一实现）─────────

/** 通知体积预算（results 序列化前保序截断；与内核同值）。 */
const RESULTS_BUDGET_CHARS = 8000;

/** file 谓词：产物文件真实落盘（size ≥ minBytes，缺省 1）。 */
function fileDeliverableMiss(d) {
  const minBytes = typeof d.minBytes === "number" && Number.isFinite(d.minBytes) && d.minBytes > 0
    ? d.minBytes
    : 1;
  try {
    const st = fs.statSync(d.path);
    if (!st.isFile()) return "not a regular file";
    if (st.size < minBytes) return "size " + st.size + " < minBytes " + minBytes;
    return undefined;
  } catch (err) {
    return "not readable (" + (err && err.code ? err.code : "stat failed") + ")";
  }
}

/** structured_output 谓词：成员结果对象的结构化产出事实（required summary 非空）。 */
function structuredOutputMiss(r) {
  if (r && typeof r.summary === "string" && r.summary !== "") return undefined;
  return "no valid structured output (missing/empty summary)";
}

/** 单成员交付校验（成员交付结算前）：返回未满足 deliverable 描述清单。 */
function missingDeliverables(member, r) {
  const missing = [];
  for (const d of member.deliverables) {
    if (d.kind === "file") {
      const why = fileDeliverableMiss(d);
      if (why !== undefined) missing.push("file:" + d.path + " (" + why + ")");
    } else if (d.kind === "structured_output") {
      const why = structuredOutputMiss(r);
      if (why !== undefined) missing.push("structured_output (" + why + ")");
    } else {
      missing.push(String(d.kind) + " (unknown deliverable kind)");
    }
  }
  return missing;
}

/** 成员级覆盖展开：非空字符串才进 agent() 调用，未指定字段不写 key（留给 run 级继承）。 */
function memberOverride(member, key) {
  const v = member[key];
  return typeof v === "string" && v !== "" ? { [key]: v } : {};
}

/** 失败成员条目（UC-12 cause 优先级：上游失败事实优先，不冒充 agent.no_deliverable）。 */
function settleFailedMember(task, i, upstreamError, deliverables) {
  const entry = { task, taskIndex: i, status: "failed", error: upstreamError };
  if (deliverables !== undefined) {
    entry.observations = [
      "deliverables not satisfied: member failed upstream (" + upstreamError + ") — " +
        "agent.no_deliverable not assigned (upstream fact takes precedence)",
    ];
  }
  return entry;
}

/** 成功成员（无 deliverables 声明）：summary/fullReportPath 按类型采信。 */
function settleOkMember(task, i, r) {
  return {
    task,
    taskIndex: i,
    status: "ok",
    summary: typeof r.summary === "string" ? r.summary : undefined,
    fullReportPath: typeof r.fullReportPath === "string" ? r.fullReportPath : undefined,
  };
}

/** 声明 deliverables 的成功成员：全满足 / 部分满足 / 全不满足 三分支结算。 */
function settleDeliverablesMember(task, i, r, member) {
  const missing = missingDeliverables(member, r);
  const all = member.deliverables.length;
  if (missing.length === all) {
    return {
      entry: {
        task,
        taskIndex: i,
        status: "failed",
        error: "agent.no_deliverable: all " + all + " deliverable(s) missing (" + missing.join("; ") + ")",
        observations: missing.map((m) => "deliverable missing: " + m),
      },
      failed: true,
      missing,
    };
  }
  return {
    entry: {
      ...settleOkMember(task, i, r),
      ...(missing.length > 0 ? { observations: missing.map((m) => "deliverable missing: " + m) } : {}),
    },
    failed: false,
    missing,
  };
}

/** 单条映射：taskIndex/status/fullReportPath/error/observations（归因与恢复侧）恒完整。 */
function projectEntry(r, keepTask, keepSummary) {
  const entry = { task: r.task, taskIndex: r.taskIndex, status: r.status };
  if (keepSummary && typeof r.summary === "string") entry.summary = r.summary;
  if (typeof r.fullReportPath === "string") entry.fullReportPath = r.fullReportPath;
  if (r.error !== undefined) entry.error = r.error;
  if (r.observations !== undefined) entry.observations = r.observations;
  if (!keepTask) delete entry.task;
  return entry;
}

// 保序降级阶梯：预算耗尽时先丢 summary（体积大头），仍超再让出 task 文本
const FIT_LADDER = [[true, true], [true, false], [false, false]];

function fitResultsInBudget(items) {
  if (JSON.stringify(items).length <= RESULTS_BUDGET_CHARS) {
    return { results: items, truncated: false };
  }
  const fitted = [];
  let used = 2; // "[]" 边界
  for (const r of items) {
    let entry;
    for (const [keepTask, keepSummary] of FIT_LADDER) {
      entry = projectEntry(r, keepTask, keepSummary);
      if (used + JSON.stringify(entry).length + 1 <= RESULTS_BUDGET_CHARS) break;
    }
    used += JSON.stringify(entry).length + 1;
    fitted.push(entry);
  }
  return { results: fitted, truncated: true };
}

/** 组装 run 终局 outcome（模板 return 值）。 */
function buildOutcome(opts) {
  const results = opts.results;
  const partialMembers = opts.partialMembers;
  const failedCount = opts.failedCount;
  const label = opts.label;
  const aggregateOut = opts.aggregateOut;
  const taskCount = typeof opts.taskCount === "number" ? opts.taskCount : results.length;

  const aggregateFailed = aggregateOut !== undefined &&
    typeof aggregateOut !== "string" &&
    typeof aggregateOut.error === "string";

  const fitted = fitResultsInBudget(results);

  const outcome = {
    status: failedCount > 0 || aggregateFailed ? "partial" : "ok",
    results: fitted.results,
  };
  if (aggregateOut !== undefined) {
    outcome.aggregate = aggregateOut;
  }
  if (fitted.truncated) {
    outcome.truncated = true;
  }
  if (partialMembers.length > 0) {
    outcome.partialMembers = partialMembers;
  }
  outcome.message = label + " 完成：" + taskCount + " 任务（失败 " + failedCount + "）" +
    (failedCount > 0 ? "；只重派失败 taskIndex 对应的成员，勿全批重跑" : "") +
    (partialMembers.length > 0 ? "；部分交付 " + partialMembers.length + " 成员（缺项见 partialMembers）" : "") +
    (aggregateOut !== undefined ? " → 已归约" : "");

  return outcome;
}

// ── 段 1：fan-out（并行派发 + 全量收集）────────────────────────────
const tasks = Array.isArray($ARGS.tasks) ? $ARGS.tasks : [];
assertTasksShape($ARGS, tasks);

phase("fan-out");

log("fan-out 开始，tasks=" + tasks.length);
const calls = tasks.map((member, i) => ({
  prompt: member.task,
  schema: {
    type: "object",
    properties: {
      summary: { type: "string", description: "结果摘要（数百字内），通知内联展示" },
      fullReportPath: { type: "string", description: "可选：完整产物的落盘路径（报告类任务建议写入文件）" },
    },
    required: ["summary"],
  },
  name: "fan-out-" + i,
  ...memberOverride(member, "agent"),
  ...memberOverride(member, "model"),
  ...memberOverride(member, "thinkingLevel"),
}));

// Promise.all + 恒信封：任一成员失败（ok:false）不阻断其余成员（信封不 reject）。
const envelopes = await Promise.all(calls.map((c) => agent(c)));

// 结算（与派发序下标一一对应；交付校验语义见上方内核段注释）。
const results = [];
const partialMembers = [];
let failedCount = 0;
for (let i = 0; i < envelopes.length; i++) {
  const member = tasks[i];
  const deliverables = member.deliverables;
  const r = envValue(envelopes[i]);
  if (r === undefined || typeof r !== "object") {
    const env = envelopes[i];
    const upstreamError = env && typeof env === "object" && env.error
      ? (typeof env.error === "string" ? env.error : String(env.error.message ?? env.error))
      : "agent 返回 failed 状态";
    results.push(settleFailedMember(member.task, i, upstreamError, deliverables));
    failedCount++;
  } else if (deliverables !== undefined) {
    const settled = settleDeliverablesMember(member.task, i, r, member);
    results.push(settled.entry);
    if (settled.failed) {
      failedCount++;
    } else if (settled.missing.length > 0) {
      partialMembers.push({ taskIndex: i, missing: settled.missing });
    }
  } else {
    results.push(settleOkMember(member.task, i, r));
  }
}
if (failedCount === tasks.length) {
  throw new Error("fan-out: all tasks failed (" + failedCount + "/" + tasks.length + ")");
}
log("fan-out 收集完成：ok=" + (tasks.length - failedCount) + " failed=" + failedCount);

// ── 段 2：aggregate（可选归约 + 收尾定稿）────────────────────────
phase("aggregate");

let aggregateOut;
if ($ARGS.aggregate === true) {
  // 聚合成员不指定 agent（缺省执行者，review-fix-loop aggregator 同惯例——
  // 「归约者归谁」无歧义解，聚合是通用归并工作）
  try {
    const aggEnv = await agent({
      prompt:
        "以下是 " + tasks.length + " 个并行任务的全部结果（JSON，task=任务描述，summary=该任务结果摘要，" +
        "fullReportPath=完整报告路径）。请综合全部结果归约成一份结论：关键发现、共识与分歧、后续建议。conclusion 数百字内。\n\n" +
        JSON.stringify(results),
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          conclusion: { type: "string", description: "全部任务结果的归约结论（数百字内）" },
        },
        required: ["conclusion"],
      },
      name: "fan-out-aggregate",
    });
    const agg = envValue(aggEnv);
    aggregateOut = agg && typeof agg.conclusion === "string" ? agg.conclusion : undefined;
    if (aggregateOut === undefined) {
      aggregateOut = { error: "aggregate agent 返回缺 conclusion 字段" };
    }
  } catch (err) {
    // 归约成员失败不炸 run（对齐成员失败语义）：已收集的 results 照常收尾
    const msg = err && err.message ? err.message : String(err);
    aggregateOut = { error: msg };
    log("fan-out aggregate 失败：" + msg);
  }
}

return buildOutcome({
  results,
  partialMembers,
  failedCount,
  label: "fan-out",
  taskCount: tasks.length,
  aggregateOut,
});
