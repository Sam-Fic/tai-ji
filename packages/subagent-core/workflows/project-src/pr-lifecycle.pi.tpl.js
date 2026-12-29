/* @pi-meta
name: pr-lifecycle
description: taiji PR 全链生命周期 workflow（3 个粗 step：prepare → local-verify（全部本地门禁、pre-CI 确定性与修复/评审/简化 agent 归一）→ pr-submit（代码冻结后一次 push 触发唯一一轮 PR CI）），承载 pr-cr-fix skill
when: zcode 之外的 pi 主 agent 执行 pr-cr-fix skill 的完整 PR 生命周期
notFor: 只跑 review+fix 循环不进门禁不开 PR 的场景（用内置 review-fix-loop）与非 taiji 仓库
phases: ['发起前检查', '本地门禁与修复简化', '一次推送开 PR']
parameters:
  type: object
  properties:
    base:
      type: string
      description: 审查/门禁基线 ref 名（必填，如目标 dev 分支或 main；git diff base...HEAD 口径，传 ref 名不传 hash）
    worktree:
      type: string
      description: feat worktree 绝对路径（可选；会话目录已是该 worktree 时可省）
    maxRounds:
      type: integer
      description: cr-fix review→fix 循环轮次上限（1-50），默认 10
    reviewers:
      type: string
      description: review 维度白名单，逗号分隔（对 .agents/skills/dev-merge/agents/review-*.md 按路径子串匹配裁剪；资产所有权归 dev-merge，本流程仅经此显式逃生舱引用）；缺省不传 = cr-fix 代码审查维度不派（默认，与分支无关）；显式传入 = 按白名单派发审查
    simplifyMode:
      type: string
      enum: [apply, report]
      description: code-simplify 档位：apply（A 档高置信项自动改码并独立 commit）/ report（只产报告不改码），默认 apply
    skipSteps:
      type: string
      description: 跳过的粗 step id，逗号分隔（人工接管逃生舱；合法值 prepare/local-verify/pr-submit，终态逐项披露；不建议跳过 local-verify；需人工保留 push 断点时传 "pr-submit"）
    skipCrFix:
      type: boolean
      description: 仅跳过 local-verify 内的 cr-fix 子阶段（cr-fix 误报/申述经人工裁决后的重发接管逃生舱；不拆粗 step 粒度）
    taskId:
      type: string
      description: 阶段观测任务 id（可选；与 executionId 同时给出才启用观测，缺省零行为差异）
    executionId:
      type: string
      description: 阶段观测执行 id（可选；与 taskId 同时给出才启用；事件落 ~/.agents/skill-data/workflow-observability/<task-id>/<execution-id>.jsonl）
    sampleType:
      type: string
      enum: [production, selftest]
      description: 观测事件采样标记（默认 production；自动化验证用 selftest）
usage: |
  ## 使用说明
  - 必须在 taiji 仓库根（git rev-parse --show-toplevel）发起；gh 认证 + fallow 全局安装为 preflight 前置
  - 发起：workflow_run 工具，本仓研发流程脚本经 skill 以绝对路径调用（name 传 <目标 worktree 根>/scripts/workflows/pr-lifecycle.js 绝对路径），参数放 args 对象，如
    {"name":"<目标 worktree 根>/scripts/workflows/pr-lifecycle.js","args":{"base":"main","maxRounds":10,"simplifyMode":"apply"}}（不平铺顶层）
  - 发起前披露义务：simplifyMode 默认 apply——code-simplify 的「先报告、确认后改」的人工确认环节被显式覆盖，
    A 档（行为不变）高置信简化会在 pr-submit 一次 push 前自动改码并独立 commit；用户不接受时传 simplifyMode=report
  - 终态 return：status=awaiting-push（成功：本地定稿 HEAD 已在 workflow 内 pr-submit 一次 push 到远端并开/更新 PR，
    含 prUrl/headSha/remoteSynced=true/pushNeeded=false/gates/subStages/sweptFiles/skippedSteps/nextAction——主 agent 3b 无需再 push，
    直接披露后进合并阶段等 PR CI）或 failed（含 failedStep/failedSubStep/error/failure/subStages/prUrl?/recovery）
*/
// 构建产物注记：本文件由 packages/subagent-core/scripts/build-project-workflows.mjs 生成
//（源 = packages/subagent-core/workflows/project-src/ 下同名 pi 壳 + 观测层 + shared），
// 落点 = 本仓 scripts/workflows/pr-lifecycle.js（taiji 仓私有研发脚本，不进 npm 包与 <available_workflows>），勿手工维护。

// ── $ARGS（平铺字符串）→ args 对象（zcode 形态）──
// 本层只做承载形态转换（字符串 → 对象/数字/数组）；白名单校验与类型 fail-fast 全部由
// 公共体参数段接管（单一权威，两平台同一套报错）。_runId 是 pi 引擎注入的内部字段，
// 不属于业务参数，不进 args。未知键同理交给公共体白名单报错。

// $CTX 双引擎兼容 shim（同 dev-merge-gates 壳；ask 翻译 model 位依赖，旧沙箱无注入）
const strArg = (v) => (typeof v === "string" ? v.trim() : "");
const splitList = (v) =>
  Array.isArray(v)
    ? v.map((s) => String(s).trim()).filter(Boolean)
    : String(v ?? "").split(",").map((s) => s.trim()).filter(Boolean);
// args 绑定（2026-12-01 修复）：引擎 2026-11-30 起已删除 args 宿主别名（$ARGS 是唯一参数
// 契约，见 subagent-core worker-script-builder），本壳自行从 $ARGS 建立绑定——模板段与
// 公共体均经 `args.xxx` 消费参数；别名已删，顶层 const args 不再有重声明冲突。
const args = {}; // 不透传 $ARGS 本体：引擎在其上附带 _runId 内部字段，透传撞公共体参数白名单；下方转换块只拷已知键
{
  const raw = $ARGS || {};
  if (raw.base !== undefined) args.base = strArg(raw.base);
  if (raw.maxRounds !== undefined) {
    const n = typeof raw.maxRounds === "number" ? raw.maxRounds : /^\d+(\.\d+)?$/.test(strArg(raw.maxRounds)) ? Number(strArg(raw.maxRounds)) : raw.maxRounds;
    args.maxRounds = n;
  }
  if (raw.worktree !== undefined) args.worktree = strArg(raw.worktree);
  if (raw.reviewers !== undefined && String(strArg(raw.reviewers)) !== "") args.reviewers = splitList(raw.reviewers);
  if (raw.simplifyMode !== undefined) args.simplifyMode = strArg(raw.simplifyMode);
  if (raw.skipSteps !== undefined && String(strArg(raw.skipSteps)) !== "") args.skipSteps = splitList(raw.skipSteps);
  if (raw.skipCrFix !== undefined) args.skipCrFix = raw.skipCrFix === true || strArg(raw.skipCrFix) === "true";
  if (raw.taskId !== undefined) args.taskId = strArg(raw.taskId);
  if (raw.executionId !== undefined) args.executionId = strArg(raw.executionId);
  if (raw.sampleType !== undefined) args.sampleType = strArg(raw.sampleType);
}

// ── 结构化返回 schema（公共体 ask<T> 的 T → 手写 JSON Schema；引擎 ajv 校验）──
const SCHEMA_BY_KEY = {
  ReviewerVerdict: {
  type: "object",
  required: ["reportFile", "mustFix", "suggestion", "reconciliation"],
  properties: {
    reportFile: { type: "string", description: "报告文件路径（绝对路径，<runDir>/round-<n>/review-<dimension>.md）" },
    mustFix: { type: "number", description: "critical+major 数（与报告一致）" },
    suggestion: { type: "number", description: "minor 数" },
    problems: {
      type: "array",
      description: "逐条问题清单（分析落盘用，不参与计数与控制流）：条数合计须等于 mustFix+suggestion；缺失按空数组处理不 fail（向后兼容）",
      items: {
        type: "object",
        required: ["ref", "level", "title"],
        properties: {
          ref: { type: "string", description: "报告内问题节锚点（review-<维度>#<序>，行序即序号）" },
          level: { type: "string", enum: ["critical", "major", "minor"], description: "与报告分级一致" },
          title: { type: "string", description: "一句话问题标题" },
        },
      },
    },
    reconciliation: {
      type: "array",
      description: "R1 恒返回空数组 []；R2+ 对上一轮问题清单逐条申报",
      items: {
        type: "object",
        required: ["prevId", "status"],
        properties: {
          prevId: { type: "string", description: "上轮问题 id（R2+ 对账）" },
          status: {
            type: "string",
            enum: ["fixed", "not-fixed", "regressed", "escalate"],
            description: "fixed = 亲自核实已修复；not-fixed = 仍存在；regressed = 复发或修复引入新问题（计入修复失败）；escalate = deferred 条目上下文被本轮 fix 改变，申报复活（仅对 prompt 注入的 deferred 清单条目有效——deferral 的唯一复活入口，聚合重报不复活 deferred）",
          },
          evidence: { type: "string", description: "读了什么、确认了什么（file + 改动事实）；修复方声称 fixed 不算证据" },
        },
      },
    },
  },
},
  Aggregation: {
  type: "object",
  required: ["reportFile", "issues", "groups"],
  properties: {
    reportFile: { type: "string", description: "聚合报告路径（绝对路径）" },
    issues: {
      type: "array",
      description: "本轮合并裁决后的全部问题清单（延续复用 id，新问题不填 id）",
      items: {
        type: "object",
        required: ["title", "severity", "files", "evidence", "guidance", "adjudication"],
        properties: {
          id: { type: "string", minLength: 1, description: "延续上轮的问题必填（复用原 id，非空）；新问题按 MF-<轮>-<序号> 格式分配" },
          title: { type: "string", description: "一行问题标题（跨轮身份锚点）" },
          severity: { type: "string", enum: ["critical", "major", "minor"] },
          files: { type: "array", items: { type: "string" }, description: "涉及文件路径" },
          evidence: { type: "string", description: "证据（文件/行/测试结果）" },
          guidance: { type: "string", description: "一句修复方向" },
          adjudication: { type: "string", enum: ["evidence", "unverified", "downgraded"], description: "evidence = 有代码证据进修复队列；unverified/downgraded 只进报告供人复核" },
          note: { type: "string", description: "unverified/downgraded 时必填裁决原因" },
          sourceRefs: {
            type: "array",
            description: "来源引用清单（分析落盘用）：[] = 本轮新发现；非空 = 上轮延续或多 reviewer 合并；缺失按空数组处理不 fail（向后兼容）",
            items: {
              type: "object",
              required: ["round", "ref"],
              properties: {
                round: { type: "number", description: "来源轮次（原问题首见轮或本轮）" },
                ref: { type: "string", description: "原问题 id 或来源 reviewer 报告锚点（如 review-<维度>#<序>）" },
              },
            },
          },
        },
      },
    },
    groups: {
      type: "array",
      description: "修复分组：每组可独立派 agent 修复；活跃问题为空时返回空数组",
      items: {
        type: "object",
        required: ["id", "issueIds", "files", "note"],
        properties: {
          id: { type: "string", description: "组标识（G1、G2…，报告与日志引用）" },
          issueIds: { type: "array", items: { type: "string" }, description: "组内问题 id（必须是本轮活跃 issue id）" },
          files: { type: "array", items: { type: "string" }, description: "组涉及的文件（组间必须不相交，workflow 会确定性校验并合并相交组）" },
          note: { type: "string", description: "一句话分组依据（同文件/同模块/同根因）" },
        },
      },
    },
  },
},
  CommitRepairReport: {
  type: "object",
  required: ["repairedFiles", "note"],
  properties: {
    repairedFiles: {
      type: "array",
      items: { type: "string" },
      description: "补修涉及的全部文件，不只报错点名文件——供对账核对越权改动（与修复前后 git status 增量交叉验证，不一致以实际为准并披露）",
    },
    note: {
      type: "string",
      description: "一句补修说明",
    },
  },
},
  FixOutcome: {
  type: "object",
  required: ["fixes", "disputed", "deferred", "commitMessage"],
  properties: {
    fixes: {
      type: "array",
      description: "已修复条目",
      items: {
        type: "object",
        required: ["issueId", "description", "selfCheck", "affectedFiles"],
        properties: {
          issueId: { type: "string", description: "问题 id（与任务文档中一致，原样引用）" },
          description: { type: "string", description: "一句修复描述" },
          selfCheck: { type: "string", description: "证明修复完整的自检：一条 grep 命令 + 预期结果" },
          affectedFiles: { type: "array", items: { type: "string" }, description: "改动文件 + 核对过的关联文件" },
        },
      },
    },
    disputed: {
      type: "array",
      description: "申述（claim）：fixer 怀疑误报，evidence 须含 file:line 反证；人类在 run 结束后裁决",
      items: {
        type: "object",
        required: ["issueId", "evidence"],
        properties: {
          issueId: { type: "string" },
          evidence: { type: "string" },
        },
      },
    },
    deferred: {
      type: "array",
      description: "仅 minor 可延迟（reason 必须具体）；critical/major 禁止",
      items: {
        type: "object",
        required: ["issueId", "reason"],
        properties: {
          issueId: { type: "string" },
          reason: { type: "string" },
        },
      },
    },
    commitMessage: { type: "string", description: "未 commit 恒返回空串——工作流统一 commit" },
  },
},
  PrStageResult: {
  type: "object",
  required: ["title", "body"],
  properties: {
    title: { type: "string", description: "PR title，conventional commit 风格，英文" },
    body: { type: "string", description: "PR body 全文 markdown，英文" },
    changeset: {
      type: "object",
      description: "changeset 任务段被包含时必填",
      required: ["action"],
      properties: {
        action: { type: "string", enum: ["draft", "no-release"], description: "draft = 已写入 changeset 文件；no-release = 全部为非发布改动" },
        files: { type: "array", items: { type: "string" }, description: "已写入的 .changeset/*.md 路径（action=draft 时必填）" },
        skipReasons: { type: "array", items: { type: "string" }, description: "逐包跳过原因（action=no-release 时必填，格式「包名: 原因 + 证据」）" },
      },
    },
  },
},
  SimplifyResult: {
  type: "object",
  required: ["applied", "proposals"],
  properties: {
    applied: { type: "number", description: "已应用（A 档落地并 commit）的简化项数；report 模式恒 0" },
    proposals: { type: "number", description: "仅进报告未落地的提案数" },
  },
},
};;

// ── schema 常量（构建期原生翻译的取表锚）──
// 公共体 ask<T> 的 T 由构建器在构建期解析为本表条目（SCHEMA_BY_KEY["T"] 内联进派发点）；
// 引擎零注册零兼容面（引擎注册面已随原生切轨删除）。基元类型与无泛型 ask
// 不取表 = 无 schema 散文派发。
// 注：派发失败/结构化无效不抛，翻译层回 { __invalidAsk } 标记对象；公共体自有校验
//（normalizeReviewResult 等字段检查）会拒绝标记对象走既有重试分支。

@@PI_SHIM@@

@@STITCH@@
