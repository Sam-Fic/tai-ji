/* @pi-meta
name: dev-merge-gates
description: dev-merge 的前置两步 workflow（质量门禁与 changeset 前置 + 分支增量多维审查修复循环），由 dev-merge skill 第 1.6/1.7 步发起，终态产出合并裁决结论
when: pi 主 agent 执行 dev-merge skill 第 1.6/1.7 步时发起（本仓研发流程脚本，经 skill 以绝对路径调用：
  workflow_run 的 name 传 <目标 worktree 根>/scripts/workflows/dev-merge-gates.js 绝对路径、参数放 args 对象；
  发起前 cwd 必须已在待合并 feat worktree 根）
notFor: merge/cleanup 机械步骤（走 dev-merge.sh）与传播检查（dev-merge SKILL 第 1.8 步编排）
phases: ['质量门与 changeset 前置（gates，恒跑）', 'branch-review 审查修复循环（每轮重审活跃维度）', '聚合裁决（跨维度合并与修复分组）', '修复执行（分组修复 + 组级提交）']
parameters:
  type: object
  properties:
    base:
      type: string
      description: 分支增量基线 ref 名。缺省取 git merge-base github/main HEAD（fallback main，与 quality-gates.mjs --side dev-merge 的自解析口径一致）
    maxRounds:
      type: integer
      description: branch-review review→fix 循环轮次上限（1-50），默认 10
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
  - 发起前 cwd 必须已在待合并 feat worktree 根；发起前工作区必须全干净（tracked + untracked）
  - 发起：workflow_run 工具，本仓研发流程脚本经 skill 以绝对路径调用（name 传 <目标 worktree 根>/scripts/workflows/dev-merge-gates.js 绝对路径），如 {"name":"<目标 worktree 根>/scripts/workflows/dev-merge-gates.js","args":{"base":"<目标集成分支>"}}（参数只在 args 内，不平铺顶层）
  - 终态 return：status=done（gates 与 branch-review 全绿，进 dev-merge 第 1.8 步传播检查）
    或 failed（failedStep/terminated/remaining/disputed/deferredCommits/recovery——按
    dev-merge SKILL 审查失败分级处置，打回级不进第 2 步合并）
*/
// 构建产物注记：本文件由 packages/subagent-core/scripts/build-project-workflows.mjs 生成
//（源 = packages/subagent-core/workflows/project-src/ 下同名 pi 壳 + 观测层 + shared），
// 落点 = 本仓 scripts/workflows/dev-merge-gates.js（taiji 仓私有研发脚本，不进 npm 包与 <available_workflows>），勿手工维护。

// ── $ARGS（平铺字符串）→ args 对象（zcode 形态）──
// 本层只做承载形态转换；白名单校验与类型 fail-fast 全部由公共体参数段接管（单一权威，
// 两平台同一套报错）。_runId 是 pi 引擎注入的内部字段，不属于业务参数，不进 args。
// args 绑定（2026-12-01 修复）：引擎 2026-11-30 起已删除 args 宿主别名（$ARGS 是唯一参数
// 契约，见 subagent-core worker-script-builder），本壳自行从 $ARGS 建立绑定——模板段与
// 公共体均经 `args.xxx` 消费参数；别名已删，顶层 const args 不再有重声明冲突。
const args = {}; // 不透传 $ARGS 本体：引擎在其上附带 _runId 内部字段，透传撞公共体参数白名单；下方转换块只拷已知键
const strArg = (v) => (typeof v === "string" ? v.trim() : "");

// ── branch 双引擎兼容 shim（var 形态）──
// shared 中的 branch(label, fn) 包裹原文保留。两代引擎注入面分叉：
// - 新 workflow2 沙箱以形参直通注入 branch（worker-script-builder WORKER_SANDBOX_HOST_NAMES）
// - 旧沙箱（含 TaiJi 捆绑 pi-subagent-workflow 旧版）无注入，缺声明即运行期 ReferenceError
//   （2026-12-16 实证：dev-merge-gates 真机跑报 branch is not defined）
// var 重声明宿主形参合法（新引擎注入值原样保留），typeof 探测旧引擎安全落 shim——两代同构直通。
// 禁改回 const/let 形态：新引擎同作用域重声明保留名即 SyntaxError（B15 实证）。
{
  const raw = $ARGS || {};
  if (raw.base !== undefined) args.base = strArg(raw.base);
  if (raw.maxRounds !== undefined) {
    args.maxRounds = typeof raw.maxRounds === "number"
      ? raw.maxRounds
      : /^\d+(\.\d+)?$/.test(strArg(raw.maxRounds)) ? Number(strArg(raw.maxRounds)) : raw.maxRounds;
  }
  if (raw.worktree !== undefined) args.worktree = strArg(raw.worktree);
  if (raw.taskId !== undefined) args.taskId = strArg(raw.taskId);
  if (raw.executionId !== undefined) args.executionId = strArg(raw.executionId);
  if (raw.sampleType !== undefined) args.sampleType = strArg(raw.sampleType);
}

// ── 结构化返回 schema（公共体 ask<T> 的 T → 手写 JSON Schema；引擎 ajv 校验）──
// 与公共体接口逐一对应（引擎从类型合成 schema 的 pi 侧手写等价物；改接口须同步）。
const SCHEMA_BY_KEY = {
  ReviewerVerdict: {
    type: "object",
    required: ["reportFile", "mustFix", "suggestion", "issues"],
    properties: {
      reportFile: { type: "string", description: "报告文件路径（workspace 相对）" },
      mustFix: { type: "number", description: "critical+major 数（必须与 issues 一致——只数 issues 数组即本轮新发现，对账未清条目经 reconciliation 申报、不重复计数）" },
      suggestion: { type: "number", description: "minor 数（必须与 issues 一致，口径同 mustFix）" },
      issues: {
        type: "array",
        description: "本轮（新）发现清单；无发现返回空数组；上轮清单条目不得写进 issues（只能经 reconciliation 申报）",
        items: {
          type: "object",
          required: ["title", "severity", "files", "evidence", "guidance"],
          properties: {
            title: { type: "string", description: "一行问题标题（跨轮身份锚点）" },
            severity: { type: "string", enum: ["critical", "major", "minor"] },
            files: { type: "array", items: { type: "string" }, description: "涉及文件路径（≥1，证据锚点）" },
            evidence: { type: "string", description: "证据（file:line + 你亲自读到的事实）" },
            guidance: { type: "string", description: "一句修复方向" },
          },
        },
      },
      reconciliation: {
        type: "array",
        description: "仅 R2+ 必填：上轮问题清单逐条申报，缺条 = review-failure",
        items: {
          type: "object",
          required: ["prevId", "status"],
          properties: {
            prevId: { type: "string", description: "上轮问题清单条目 id（全局编号 dmg-r<轮>-<序号>）" },
            status: {
              type: "string",
              enum: ["fixed", "not-fixed", "regressed", "escalate", "dispute-upheld", "dispute-overturned"],
              description: "fixed = 亲自核实已修复；not-fixed = 仍存在；regressed = 复发或修复引入新问题；escalate = deferred 条目相关上下文被本轮修复改变，申报复活；dispute-upheld / dispute-overturned = fixer 申述核实裁决（维持 finding 或撤销 finding）",
            },
            evidence: { type: "string", description: "读了什么、确认了什么；修复方声称 fixed 不算证据；dispute 两态同样须附亲自核实的依据" },
          },
        },
      },
    },
  },
  Aggregation: {
    type: "object",
    required: ["reportFile", "issues", "groups"],
    properties: {
      reportFile: { type: "string", description: "聚合报告路径（workspace 相对，<runDir>/round-<n>/aggregated.md）" },
      issues: {
        type: "array",
        description: "本轮合并裁决后的全部问题清单（延续复用 id，新问题不填 id）",
        items: {
          type: "object",
          required: ["title", "severity", "files", "evidence", "guidance", "adjudication"],
          properties: {
            id: { type: "string", description: "延续上轮的条目必填（复用原 id）；新条目不填（workflow 统一分配 dmg-r<轮>-<序号>）" },
            title: { type: "string", description: "一行问题标题（跨轮身份锚点）" },
            severity: { type: "string", enum: ["critical", "major", "minor"] },
            files: { type: "array", items: { type: "string" }, description: "涉及文件路径" },
            evidence: { type: "string", description: "证据（文件/行/你亲自读到的事实）" },
            guidance: { type: "string", description: "一句修复方向" },
            adjudication: { type: "string", enum: ["evidence", "unverified", "downgraded"], description: "evidence = 有真实代码证据进修复队列；unverified/downgraded 只进聚合报告与披露清单供人复核" },
            note: { type: "string", description: "unverified/downgraded 时必填裁决原因" },
            sourceDims: { type: "array", items: { type: "string" }, description: "来源维度清单（跨维度合并条目列全部来源维度，首个为主维度）" },
          },
        },
      },
      groups: {
        type: "array",
        description: "修复分组：每组可独立派 agent 修复（组内相关、组间文件不相交）；无 evidence 条目时返回空数组",
        items: {
          type: "object",
          required: ["id", "issueIds", "files", "note"],
          properties: {
            id: { type: "string", description: "组标识（G1、G2…，报告与日志引用）" },
            issueIds: { type: "array", items: { type: "string" }, description: "组内问题 id（必须是本轮 open 条目 id）" },
            files: { type: "array", items: { type: "string" }, description: "组涉及的文件（组间必须不相交，workflow 会确定性校验并合并相交组）" },
            note: { type: "string", description: "一句话分组依据（同文件/同模块/同根因）" },
          },
        },
      },
    },
  },
  FixReport: {
    type: "object",
    required: ["fixes", "disputed", "deferred", "commitMessage"],
    properties: {
      fixes: {
        type: "array",
        description: "已修复条目（id 引用问题清单，affectedFiles 供工作流统一 commit；申报只置 fix-claimed，下轮对账核实后才 fixed）",
        items: {
          type: "object",
          required: ["id", "description", "affectedFiles"],
          properties: {
            id: { type: "string", description: "问题 id（与任务文档中一致，原样引用）" },
            description: { type: "string", description: "一句修复描述" },
            affectedFiles: { type: "array", items: { type: "string" }, description: "改动文件 + 核对过的关联文件" },
          },
        },
      },
      disputed: {
        type: "array",
        description: "申述（误报反证，evidence 须含 file:line 且有实质内容）；下轮 reviewer 对账亲自核实（维持→回 open 修复，反证成立→撤销关闭 no-fix；至多两轮，穷尽才升人工）",
        items: {
          type: "object",
          required: ["id", "evidence"],
          properties: {
            id: { type: "string" },
            evidence: { type: "string" },
          },
        },
      },
      deferred: {
        type: "array",
        description: "仅 minor 可延迟（reason 须写明改动量与涉及文件——仅当改动量非常大时才允许）；critical/major 延迟 = fix-failure",
        items: {
          type: "object",
          required: ["id", "reason"],
          properties: {
            id: { type: "string" },
            reason: { type: "string" },
          },
        },
      },
      commitMessage: { type: "string", description: "工作流统一 commit 的 message" },
    },
  },
  CommitReport: {
    type: "object",
    required: ["groups"],
    properties: {
      groups: {
        type: "array",
        description: "逐组提交执行结果；committed=false 时 errorKind 必填 env|content|blocked 之一且 errorDetail 必填报错原文（≤4000 字符）",
        items: {
          type: "object",
          required: ["group", "committed", "errorKind", "errorDetail"],
          properties: {
            group: { type: "string", description: "组标识（与提交计划一致）" },
            committed: { type: "boolean", description: "该组是否提交成功" },
            errorKind: { type: "string", enum: ["none", "env", "content", "blocked"], description: "committed=true → none；否则必填 env（环境恢复可解）/ content（恢复需改仓库内文件）/ blocked（不可修复）之一" },
            errorDetail: { type: "string", description: "报错原文（content 类补修与 blocked 类呈报都依赖原文，摘要语义不够）" },
          },
        },
      },
      envActions: { type: "array", items: { type: "string" }, description: "执行过的环境恢复动作（无则空数组），逐条「做了什么、为什么」——随披露清单带出" },
    },
  },
  CommitRepairReport: {
    type: "object",
    required: ["repairedFiles", "note"],
    properties: {
      repairedFiles: { type: "array", items: { type: "string" }, description: "补修涉及的全部文件（workflow 与修复前后 git status 增量交叉验证，不一致以实际为准并披露）" },
      note: { type: "string", description: "一句补修说明" },
    },
  },
  ChangesetVerdict: {
    type: "object",
    required: ["action"],
    properties: {
      action: { type: "string", enum: ["draft", "no-release"], description: "draft = 已写入并 commit changeset 文件；no-release = 全部为非发布改动" },
      files: { type: "array", items: { type: "string" }, description: "已写入并 commit 的 .changeset/*.md 路径（action=draft 时必填）" },
      // 条目必须 = {pkg, reason} 对象（与 shared 校验器及 prompt 第 3 条对齐——曾误写
      // items: string，agent 按 schema 返回字符串数组被校验器判非法，run 白跑一轮）
      skipReasons: {
        type: "array",
        items: {
          type: "object",
          properties: { pkg: { type: "string" }, reason: { type: "string" } },
          required: ["pkg", "reason"],
        },
        description: "逐包跳过理由（action=no-release 时必填；条目 = {pkg, reason}，pkg 与缺失清单包名完全一致——引擎按它对账）",
      },
    },
  },
  // 无效声明修复路径（漏修点补齐）：action 枚举与 prompt 第 3 条返回契约一致
  ChangesetRepairReport: {
    type: "object",
    required: ["action", "files"],
    properties: {
      action: { type: "string", enum: ["drop", "fixed"], description: "drop = 已删除不可发布的 private/ignore 包声明；fixed = 无效包确属可发布，按 Gate-1a.5 补登记修复" },
      files: { type: "array", items: { type: "string" }, description: "本轮实际改动的 .changeset/*.md 路径（删除或新增均计；空数组 = 无动作，判非法）" },
    },
  },
};

// ── schema 常量（构建期原生翻译的取表锚）──
// 公共体 ask<T> 的 T 由构建器在构建期解析为本表条目（SCHEMA_BY_KEY["T"] 内联进派发点）；
// 引擎零注册零兼容面（引擎注册面已随原生切轨删除）。ask<string> 等基元类型
// 不取表 = 无 schema 散文派发（环境恢复 agent 等回复即散文的调用落在此路）。
// 注：派发失败/结构化无效不抛，翻译层回 { __invalidAsk } 标记对象；公共体自有校验
//（isRecord / 字段检查）会拒绝标记对象走既有重试分支。

@@PI_SHIM@@

@@STITCH@@
