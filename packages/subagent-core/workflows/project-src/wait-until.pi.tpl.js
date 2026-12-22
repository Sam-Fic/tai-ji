/* @pi-meta
name: wait-until
description: 通用条件等待 workflow（git-ancestor/dir-absent/dir-present/file-absent/file-present/file-contains 六种确定性检查原语按间隔轮询），全部满足返回结构化报告，超时带终态停回，零 subagent 纯机器判定
when: 需要等待另一个会话/进程/后台任务完成机器可判定的落盘动作（合并落盘 / 清理 / 文件出现）后再继续
notFor: 需要语义判断的等待（模型判定场景请派 subagent），观测参数 taskId/executionId 未接入（零 agent 无阶段归属）
phases: ['确认起点状态', '按间隔轮询，等待条件全部满足', '终态复核并汇总结果']
parameters:
  type: object
  required: [targetLabel, checks]
  properties:
    targetLabel:
      type: string
      description: 等待目标的一句中文描述（进结论文案与进度表标题；必填）
    checks:
      anyOf:
        - type: string
        - type: array
          items:
            type: object
      description: 检查条件的 JSON 数组（字符串或对象数组均可）。每项 = type 原语名 + 必填参数：git-ancestor 需 branch 与 target（可选 gitDir，分支头已并入目标 ref 或分支已随收尾删除均算满足）；dir-absent / dir-present / file-absent / file-present 需 path；file-contains 需 path 与 text（text 为单行固定子串）
    pollSeconds:
      type: integer
      description: 轮询间隔秒数（≥5），默认 900 = 15 分钟
    maxRounds:
      type: integer
      description: 轮询轮数上限（≥1），默认 96（与默认间隔合 = 24 小时）
    cwd:
      type: string
      description: 检查命令的工作目录（可选；建议绝对路径。缺省 = 发起进程当前目录）
usage: |
  ## 使用说明
  - 发起：workflow_run 工具（name 取 <available_workflows> 对应项的 location 绝对路径，参数放 args 对象）：
    {"name":"<location>","args":{"targetLabel":"dev-0.12.4 两线合并落盘","checks":"[{\"type\":\"dir-present\",\"path\":\"feat-x\"}]","pollSeconds":900,"maxRounds":96,"cwd":"<workspace 根绝对路径>"}}
  - 终态 return：全部条件满足 = 完成报告（conclusion/findings/verified/notCovered，可进入后续流程）；
    超时 = 带各条件终态的停回报告（被等待方可能卡在人工裁决环节）
  - 命令词表：全部判定经 bash 包装（git / test / grep / sleep），argv 传参无注入面
*/
// 构建产物注记：本文件由 packages/subagent-core/scripts/build-project-workflows.mjs 生成
//（源 = workflows/project-src/ 下同名 pi 壳 + 观测层 + shared），勿手工维护。

// ── $ARGS（平铺字符串）→ args 对象（zcode 形态）──
// 只做承载形态转换；白名单校验与类型 fail-fast 全部由公共体参数段接管（单一权威，
// 两平台同一套报错）。_runId 是 pi 引擎注入的内部字段，不属于业务参数，不进 args。

// $CTX 双引擎兼容 shim（同 dev-merge-gates 壳；ask 翻译 model 位依赖，旧沙箱无注入）
const strArg = (v) => (typeof v === "string" ? v.trim() : "");
const numArg = (v) =>
  typeof v === "number" && Number.isFinite(v)
    ? v
    : typeof v === "string" && /^\d+$/.test(v.trim())
      ? Number(v.trim())
      : v;
// args 绑定（2026-12-01 修复）：引擎 2026-11-30 起已删除 args 宿主别名（$ARGS 是唯一参数
// 契约，见 subagent-core worker-script-builder），本壳自行从 $ARGS 建立绑定——模板段与
// 公共体均经 `args.xxx` 消费参数；别名已删，顶层 const args 不再有重声明冲突。
const args = {}; // 不透传 $ARGS 本体：引擎在其上附带 _runId 内部字段，透传撞公共体参数白名单；下方转换块只拷已知键
{
  const raw = $ARGS || {};
  if (raw.targetLabel !== undefined) args.targetLabel = strArg(raw.targetLabel);
  if (raw.checks !== undefined) args.checks = raw.checks; // 数组或 JSON 字符串原样传，公共体统一窄化
  if (raw.pollSeconds !== undefined) args.pollSeconds = numArg(raw.pollSeconds);
  if (raw.maxRounds !== undefined) args.maxRounds = numArg(raw.maxRounds);
  if (raw.cwd !== undefined) args.cwd = strArg(raw.cwd);
}

@@PI_SHIM@@

@@STITCH@@
