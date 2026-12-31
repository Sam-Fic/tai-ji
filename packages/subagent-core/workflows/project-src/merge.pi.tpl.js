/* @pi-meta
name: merge
description: taiji 九阶段合并发布 workflow（15 step 串行，含 rescue 兜底与机器分类路由，终态 released/failed/needs-squash-approval/needs-human），承载 merge skill 的合并发布全流程
when: pi 主 agent 执行 merge skill（含 pr-cr-fix-merge 第二段）的合并发布流程
notFor: 纯分支合并不发布、npm 预发布（prerelease skill 线）、非 taiji 仓库
phases: ['环境预检', '发起前检查', '初始化与 PR 发现', 'commit 整理判定', '本地验证', 'Dev-Link 清理', 'PR CI 与合并', 'Post-merge CI', '版本校验', 'e2e 圈定', '版本 bump 与发布', 'npm 发布检测', 'Release Notes 撰写', '交付物复核', 'GitCode 镜像同步', '清理 worktree']
parameters:
  type: object
  required: [worktree]
  properties:
    worktree:
      type: string
      description: feature worktree 绝对路径（必传，如 <workspace>/feat-xxx；不得为 main——阶段 7 会删除该 worktree）
    prNumber:
      type: integer
      description: PR 号（可选，缺省由 init.sh 输出取；skipSteps 含 init 时必传）
    squashMode:
      type: string
      enum: [auto, skip]
      description: commit 整理档位：auto（agent 判定，需整理停回出计划）/ skip（显式跳过），默认 auto
    maxRescueRounds:
      type: integer
      description: 单阶段 rescue 兜底修复轮次上限（0-5，0 = 不派 rescue agent），默认 2
    skipSteps:
      type: string
      description: 跳过的 step id，逗号分隔（人工接管逃生舱；合法值 preflight/init/squash-check/premerge/prune-devlink/pr-merge/post-merge-ci/version-check/e2e-select/bump-release/npm-detect/notes/verify/gitcode-sync/cleanup；任意被跳过的 step 都会触发阶段 7 清理门禁 needs-human——恢复默认不传 skipSteps 全链幂等重发，squashMode="skip" 不占 skipSteps）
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
  - 发起：workflow_run 工具，本仓研发流程脚本经 skill 以绝对路径调用（name 传 <目标 worktree 根>/scripts/workflows/merge.js 绝对路径），如 {"name":"<目标 worktree 根>/scripts/workflows/merge.js","args":{"worktree":"<workspace>/feat-xxx","squashMode":"auto","maxRescueRounds":2}}（参数只在 args 内，不平铺顶层）
  - worktree 必传且不得为 main；gh 已认证；main worktree 存在（<workspace>/main）
  - 终态 return：status=released（含 prUrl/tag/releaseUrl/stages/npmHandoff/rescues/nextAction）
    或 failed / needs-squash-approval / needs-human（含 failedStep/error/recovery）
  - 范围语义：0.5 需整理时停回出计划（主 agent 人工段整理后传 squashMode="skip" 重新发起，勿用 skipSteps）；
    4N 检测到 extensions 改动时主链继续、移交主 agent 人工段；3.7 真机 e2e 默认只圈不跑
  - 恢复：failed 处置后默认【不带 skipSteps】全链幂等重发（init/premerge/pr-merge 幂等且 premerge 有同 HEAD 门收据、bump-release 远端目标 tag 幂等预检、notes 定稿幂等预检、gitcode 断点续传）；被 skipSteps 跳过的环节会触发阶段 7 清理门禁 needs-human（保留现场交人工清理）
*/
// 构建产物注记：本文件由 packages/subagent-core/scripts/build-workflows.mjs 生成
//（源 = packages/subagent-core/workflows/project-src/ 下同名 pi 壳 + 观测层 + shared），
// 落点 = 本仓 scripts/workflows/merge.js（taiji 仓私有研发脚本，不进 npm 包与 <available_workflows>），勿手工维护。

// ── $ARGS（平铺字符串）→ args 对象 ──
// 本层只做承载形态转换（字符串 → 对象/数字/数组）；白名单校验与类型 fail-fast 全部由
// 公共体参数段接管（单一权威，两平台同一套报错）。_runId 是 pi 引擎注入的内部字段，
// 不属于业务参数，不进 args。未知键同理交给公共体白名单报错。

// $CTX 兼容 shim（ask 翻译 model 位依赖，旧沙箱无注入）
const strArg = (v) => (typeof v === "string" ? v.trim() : "");
const splitList = (v) =>
  Array.isArray(v)
    ? v.map((s) => String(s).trim()).filter(Boolean)
    : String(v ?? "").split(",").map((s) => s.trim()).filter(Boolean);
const numArg = (v) => (typeof v === "number" ? v : /^\d+$/.test(strArg(v)) ? Number(strArg(v)) : v);
// args 绑定（2026-12-01 修复）：引擎 2026-11-30 起已删除 args 宿主别名（$ARGS 是唯一参数
// 契约，见 subagent-core worker-script-builder），本壳自行从 $ARGS 建立绑定——模板段与
// 公共体均经 `args.xxx` 消费参数；别名已删，顶层 const args 不再有重声明冲突。
const args = {}; // 不透传 $ARGS 本体：引擎在其上附带 _runId 内部字段，透传撞公共体参数白名单；下方转换块只拷已知键
{
  const raw = $ARGS || {};
  if (raw.worktree !== undefined) args.worktree = strArg(raw.worktree);
  if (raw.prNumber !== undefined) args.prNumber = numArg(raw.prNumber);
  if (raw.squashMode !== undefined) args.squashMode = strArg(raw.squashMode);
  if (raw.maxRescueRounds !== undefined) args.maxRescueRounds = numArg(raw.maxRescueRounds);
  if (raw.skipSteps !== undefined && String(strArg(raw.skipSteps)) !== "") args.skipSteps = splitList(raw.skipSteps);
  if (raw.taskId !== undefined) args.taskId = strArg(raw.taskId);
  if (raw.executionId !== undefined) args.executionId = strArg(raw.executionId);
  if (raw.sampleType !== undefined) args.sampleType = strArg(raw.sampleType);
}

// ── 结构化返回 schema（公共体 ask<T> 的 T → 手写 JSON Schema；引擎 ajv 校验）──
const SCHEMA_BY_KEY = {
  RescueReport: {
    type: "object",
    required: ["action", "summary", "filesChanged", "residualRisk"],
    properties: {
      action: { type: "string", enum: ["fixed", "retry", "escalate"], description: "fixed = 已修复（流程将重跑原脚本验证）；retry = 未改动建议直接重跑；escalate = 不可自动修复" },
      summary: { type: "string", description: "修复/判定摘要" },
      filesChanged: { type: "array", items: { type: "string" }, description: "改动文件清单（供对账核对越权改动）" },
      residualRisk: { type: "string", description: "残留风险说明，无则空串" },
    },
  },
  SquashVerdict: {
    type: "object",
    required: ["action", "reason", "plan"],
    properties: {
      action: { type: "string", enum: ["no-need", "needs-squash", "uncertain"], description: "no-need = 粒度已合理放行；needs-squash = 确需整理（plan 必填）；uncertain = 拿不准按保留放行" },
      reason: { type: "string", description: "一句判定理由" },
      plan: { type: "string", description: "needs-squash 时必填：重组计划表（每行一笔：保留 / 折入 <目标> / 重写 message + 一句理由）；其余动作填空串" },
    },
  },
  NotesDraft: {
    type: "object",
    required: ["filePath", "summary"],
    properties: {
      filePath: { type: "string", description: "双语 notes 写入的文件绝对路径（必须等于任务书指定路径）" },
      summary: { type: "string", description: "一句内容摘要" },
    },
  },
};;

// ── schema 常量（构建期原生翻译的取表锚）──
// 公共体 ask<T> 的 T 由构建器在构建期解析为本表条目（SCHEMA_BY_KEY["T"] 内联进派发点）；
// 引擎零注册零兼容面（引擎注册面已随原生切轨删除）。基元类型不取表 = 无 schema
// 散文派发。
// 注：派发失败/结构化无效不抛，翻译层回 { __invalidAsk } 标记对象；公共体自有校验
//（isRecord / invalidAskNote / 字段检查）会拒绝标记对象走既有重试分支。

@@PI_SHIM@@

@@STITCH@@
