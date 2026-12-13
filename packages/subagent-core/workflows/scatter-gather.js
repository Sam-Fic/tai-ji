// scatter-gather.js — 分发-收集（通用 subagent 编排）
//
// workflow2 物种（workflow-redesign F2 同族）：自包含单文件——零本地 require
// （agentRef 解析内联）、恒信封 agent()（{ok, value, error}，失败不 reject）、
// 7 字段 AgentStepOpts（name 为成员身份键，旧 description 退役）。
//
// 模式（三段）：
//   段 1 scatter: agent() 把大任务拆成 2-4 个可并行的子任务
//   段 2 process: Promise.all 并行处理每个子任务
//   段 3 gather:  agent() 合并所有子任务结果
//
// 适用于"任务太大需要先拆分再并行处理"的场景。
//
// 用法：
//   workflow run scatter-gather --args task="重构认证模块，涉及 session/jwt/oauth 三块"（pi 宿主语法）
//   zsw workflow --workflow scatter-gather --task "<大任务描述>" --workdir <绝对路径>（zsw 宿主直参语法；`zsw` 为 CLI 简写，实际执行以 SessionStart 注入段的 node "<绝对路径>/bin/zsw.js" 形态为准；per-workflow 参数用 zsw 专属 flag，语义见 @pi-meta parameters）
//
// ⚠️ lintScript 约束（本脚本已遵守）：含 agent() 入口（并行经 Promise.all），禁止 bare IIFE，禁止 result 变量名

/* @pi-meta
name: scatter-gather
description: 通用编排：scatter 拆分 → parallel 处理 → gather 合并 三段
phases: [scatter, process, gather]
parameters:
  type: object
  properties:
    task: { type: string }
    agents: { type: string }
  required: [task]
usage: |
  ## 使用说明
  - scatter 拆解大任务 → process 并行处理 → gather 聚合结果
  - agents：逗号分隔的 agent .md 绝对路径，按顺序对应 scatter/process/gather 三段
  - 示例（pi 宿主语法）：workflow run scatter-gather --args task="<大任务描述>" agents="/path/splitter.md,/path/processor.md"
  - 示例（zsw 宿主直参语法；`zsw` 为 CLI 简写，实际以注入段 node "<绝对路径>/bin/zsw.js" 形态为准）：zsw workflow --workflow scatter-gather --task "<大任务描述>" --workdir <绝对路径>（per-workflow 参数用 zsw 专属 flag，语义见 @pi-meta parameters）
*/

// ── agentRef 解析（内联自 _shared/agent-refs.cjs）──────────────────
function parseAgentRefs(raw) {
  if (raw === undefined || raw === null || typeof raw !== "string") return [];
  return raw.split(",").map((s) => s.trim()).filter(Boolean);
}
function agentRefAt(refs, index) {
  return refs.length > index ? refs[index] : undefined;
}

/** workflow2 恒信封：成功取 value，失败 undefined（单步失败不炸脚本）。 */
const envValue = (env) => (env && typeof env === "object" && env.ok === true ? env.value : undefined);

// ── 入参（$ARGS）──────────────────────────────────────────────────
const task = $ARGS.task;
if (!task) {
  throw new Error("scatter-gather 缺少必需参数 task。用法：workflow run scatter-gather --args task=\"<大任务描述>\"");
}

// S4：agents 参数 = 逗号分隔的 agentRef 路径数组，按顺序对应 scatter/process/gather
const agentRefs = parseAgentRefs($ARGS.agents);
const stepAgent = (i) => { const ref = agentRefAt(agentRefs, i); return ref ? { agent: ref } : {}; };

log("scatter-gather 开始，task=" + task + (agentRefs.length ? "，agents=" + agentRefs.join(",") : ""));

let currentPhase = "init";
let outcome;

try {
  // ── 段 1：scatter（拆分任务）─────────────────────────────────────
  phase("scatter");
  currentPhase = "scatter";
  const split = envValue(await agent({
    prompt:
      "把以下任务拆成 2-4 个可独立并行处理的子任务。每个子任务应有明确边界，不互相依赖：\n\n" +
      task,
    schema: {
      type: "object",
      additionalProperties: false,
      properties: {
        subtasks: {
          type: "array",
          items: {
            type: "object",
            properties: {
              name: { type: "string", description: "子任务名称" },
              description: { type: "string", description: "子任务详细描述" },
            },
            required: ["name", "description"],
          },
          description: "2-4 个可并行的子任务",
        },
      },
      required: ["subtasks"],
    },
    name: "scatter-split",
    ...stepAgent(0),
  }));

  const subtasks = Array.isArray(split?.subtasks) ? split.subtasks : [];
  if (subtasks.length === 0) {
    throw new Error("scatter 返回的 subtasks 为空");
  }
  if (subtasks.some((s) => !s || typeof s.name !== "string")) {
    throw new Error("scatter 返回的 subtasks 每项需含 name 字符串字段");
  }
  log("scatter 出 " + subtasks.length + " 个子任务");

  // ── 段 2：process（并行处理每个子任务）──────────────────────────
  phase("process");
  currentPhase = "process";
  // Promise.all + 恒信封：任一成员失败（ok:false）不阻断其余成员。
  // name 含下标消歧（同名子任务重复时身份键唯一——同 run 同名在途互斥）。
  const processedEnvs = await Promise.all(
    subtasks.map((s, i) =>
      agent({
        prompt:
          "处理以下子任务，输出处理结果：\n\n子任务：" + s.name + "\n描述：" + s.description,
        schema: {
          type: "object",
          additionalProperties: false,
          properties: {
            subtask: { type: "string", description: "子任务名称" },
            result: { type: "string", description: "处理结果" },
          },
          required: ["subtask", "result"],
        },
        name: "scatter-process-" + i + "-" + s.name,
        ...stepAgent(1),
      })
    ),
  );

  const processed = [];
  let failedCount = 0;
  for (let i = 0; i < processedEnvs.length; i++) {
    const r = envValue(processedEnvs[i]);
    if (!r || typeof r !== "object") {
      processed.push({
        subtask: subtasks[i].name,
        status: "failed",
        error: "agent 返回 failed 状态",
      });
      failedCount++;
    } else {
      processed.push({
        subtask: subtasks[i].name,
        status: "ok",
        result: (typeof r.result === "string" ? r.result : "(无结果)"),
      });
    }
  }
  if (failedCount === subtasks.length) {
    throw new Error("全部子任务处理失败（" + failedCount + "/" + subtasks.length + "）");
  }
  log("process 完成：ok=" + (subtasks.length - failedCount) + " failed=" + failedCount);

  // ── 段 3：gather（agent 合并所有子任务结果）─────────────────────
  phase("gather");
  currentPhase = "gather";

  const gatheredResult = envValue(await agent({
    prompt:
      "以下是各子任务的处理结果，请合并成一个完整、一致的最终结果：\n\n" +
      JSON.stringify(processed, null, 2),
    schema: {
      type: "object",
      additionalProperties: false,
      properties: {
        mergedResult: { type: "string", description: "合并后的最终结果" },
        completeness: { type: "string", description: "完整性评估" },
      },
      required: ["mergedResult", "completeness"],
    },
    name: "scatter-gather-merge",
    ...stepAgent(2),
  }));

  outcome = {
    status: failedCount > 0 ? "partial" : "ok",
    phases_run: ["scatter", "process", "gather"],
    subtasks_total: subtasks.length,
    subtasks_processed: subtasks.length - failedCount,
    gathered: {
      mergedResult: (gatheredResult?.mergedResult ?? "(合并无结果)"),
      completeness: (gatheredResult?.completeness ?? "(合并无结果)"),
    },
    message: "scatter-gather 完成：split " + subtasks.length + " → process（失败 " + failedCount + "）→ merge",
  };
} catch (err) {
  outcome = {
    status: "error",
    phase: currentPhase,
    error: err && err.message ? err.message : String(err),
    message: "scatter-gather 在 " + currentPhase + " 段失败",
  };
}

return outcome;
