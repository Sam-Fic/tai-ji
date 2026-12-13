// parallel.js — 并行多视角分析（通用 subagent 编排）
//
// workflow2 物种（workflow-redesign F2 同族）：自包含单文件——零本地 require
// （agentRef 解析内联）、恒信封 agent()（{ok, value, error}，失败不 reject）、
// 7 字段 AgentStepOpts（name 为成员身份键，旧 description 退役）。
//
// 模式：N 个 agent 从不同角度并行分析同一目标 → 汇总聚合。
// 适用于需要多维度评估（安全/性能/可维护性等）的场景。
//
// 用法：
//   workflow run parallel --args target="src/auth/login.ts"（pi 宿主语法）
//   workflow run parallel --args target="..." --args 'perspectives=["security","readability"]'（pi 宿主语法）
//   zsw workflow --workflow parallel --task "<分析目标>" --workdir <绝对路径>（zsw 宿主直参语法；`zsw` 为 CLI 简写，实际执行以 SessionStart 注入段的 node "<绝对路径>/bin/zsw.js" 形态为准；per-workflow 参数用 zsw 专属 flag，语义见 @pi-meta parameters）
//
// ⚠️ lintScript 约束（本脚本已遵守）：含 agent() 入口（并行经 Promise.all），禁止 bare IIFE，禁止 result 变量名

/* @pi-meta
name: parallel
description: 通用编排：多视角并行分析同一目标，再聚合汇总
phases: [parallel-analyze, aggregate]
parameters:
  type: object
  properties:
    target: { type: string }
    perspectives: { type: array, items: { type: string } }
    agents: { type: string }
  required: [target]
usage: |
  ## 使用说明
  - 多视角并行分析后聚合；perspectives 缺省用 3 个默认视角
  - agents：逗号分隔的 agent .md 绝对路径；1 个应用于所有视角，N 个一一对应视角数
  - 示例（pi 宿主语法）：workflow run parallel --args target="<分析目标>" agents="/path/analyst.md"
  - 示例（zsw 宿主直参语法；`zsw` 为 CLI 简写，实际以注入段 node "<绝对路径>/bin/zsw.js" 形态为准）：zsw workflow --workflow parallel --task "<分析目标>" --workdir <绝对路径>（per-workflow 参数用 zsw 专属 flag，语义见 @pi-meta parameters）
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
const target = $ARGS.target;
if (!target) {
  throw new Error("parallel 缺少必需参数 target。用法：workflow run parallel --args target=\"<分析目标>\"");
}
const perspectives = Array.isArray($ARGS.perspectives) && $ARGS.perspectives.length > 0
  ? $ARGS.perspectives
  : ["security", "performance", "maintainability"];
if (perspectives.some((p) => typeof p !== "string")) {
  throw new Error("parallel 参数 perspectives 必须是字符串数组，实际含非字符串元素");
}

// S4：agents 参数 = 逗号分隔的 agentRef 路径数组；1 个 = 所有视角，N 个 = 一一对应
const agentRefs = parseAgentRefs($ARGS.agents);
const agentFor = (i) => {
  if (agentRefs.length === 1) return { agent: agentRefs[0] };
  const ref = agentRefAt(agentRefs, i);
  return ref ? { agent: ref } : {};
};

log("parallel 开始，target=" + target + " perspectives=" + JSON.stringify(perspectives) + (agentRefs.length ? " agents=" + agentRefs.join(",") : ""));

let currentPhase = "init";
let outcome;

try {
  // ── 段 1：parallel-analyze（多视角并行分析）──────────────────────
  phase("parallel-analyze");
  currentPhase = "parallel-analyze";

  // Promise.all + 恒信封：任一成员失败（ok:false）不阻断其余成员、不阻断 run 收尾。
  // name 含下标消歧（同名视角重复时身份键唯一——同 run 同名在途互斥）。
  const perPerspectiveEnvs = await Promise.all(
    perspectives.map((p, i) =>
      agent({
        prompt:
          "从「" + p + "」角度分析以下目标，给出评分和发现的问题：\n\n" + target,
        schema: {
          type: "object",
          additionalProperties: false,
          properties: {
            perspective: { type: "string", description: "视角名称" },
            score: { type: "number", description: "0-10 评分" },
            findings: {
              type: "array",
              items: { type: "string" },
              description: "发现的问题",
            },
          },
          required: ["perspective", "score", "findings"],
        },
        name: "parallel-" + i + "-" + p,
        ...agentFor(i),
      })
    ),
  );

  // 收集结果，标记成功/失败（信封 value 显式字段检查——不 spread 透传）
  const perPerspective = [];
  let failedCount = 0;
  for (let i = 0; i < perPerspectiveEnvs.length; i++) {
    const env = perPerspectiveEnvs[i];
    const r = envValue(env);
    if (!r || typeof r !== "object") {
      const why = env && typeof env === "object" && env.error
        ? (typeof env.error === "string" ? env.error : String(env.error.message ?? env.error))
        : "agent 返回 failed 状态";
      perPerspective.push({
        perspective: perspectives[i],
        status: "failed",
        error: why,
      });
      failedCount++;
    } else {
      perPerspective.push({
        perspective: perspectives[i],
        status: "ok",
        score: typeof r.score === "number" ? r.score : undefined,
        findings: Array.isArray(r.findings) ? r.findings : [],
      });
    }
  }
  if (failedCount === perspectives.length) {
    throw new Error("全部视角分析失败（" + failedCount + "/" + perspectives.length + "）");
  }
  log("parallel-analyze 完成：ok=" + (perspectives.length - failedCount) + " failed=" + failedCount);

  // ── 段 2：aggregate（汇总多视角结果）────────────────────────────
  phase("aggregate");
  currentPhase = "aggregate";

  // 纯代码合并：拼接各视角发现的问题（不调用 LLM）
  const aggregateResult = perPerspective
    .map((p) => "[" + (p.perspective || "?") + "] " + (p.findings ? p.findings.join("; ") : "(no findings)"))
    .join("\n");

  outcome = {
    status: failedCount > 0 ? "partial" : "ok",
    phases_run: ["parallel-analyze", "aggregate"],
    perspectives_analyzed: perspectives.length,
    per_perspective: perPerspective,
    aggregate: aggregateResult,
    message: "parallel 完成：" + perspectives.length + " 视角（失败 " + failedCount + "）→ 聚合",
  };
} catch (err) {
  outcome = {
    status: "error",
    phase: currentPhase,
    error: err && err.message ? err.message : String(err),
    message: "parallel 在 " + currentPhase + " 段失败",
  };
}

return outcome;
