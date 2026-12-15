# 内置 Workflow2 模板

2 个开箱即用的 workflow2 物种模板（workflow-redesign 换代后现存全集）。每个脚本自包含单文件——零本地 require（workflow2 闭包红线，`.githooks/check-workflow-scripts.mjs` 把关），review-fix-loop 的纯函数层经构建器 `@@UTILS@@` 拼缝内联进主脚本（`review-fix-loop-utils.cjs` 为 vitest/parity 源，非运行时依赖）。经 `workflow_run` 工具传脚本绝对路径执行，无需额外定义子 workflow。其中 `batch.js` 是 `subagent_batch` 批量 tool 的固定执行体（纯收集、无归约节点）。

## 文件清单

| 模板 | 模式 | 必需参数 | 适用场景 |
|------|------|----------|----------|
| `review-fix-loop.js` | 多批串行（批内并行 review → aggregate → fix → 重审） | `targetType` + `target` + `batch1..batchN` | 代码/文档审查并修复直到 clean；前置检查先行（fallowScan 等） |
| `batch.js` | N 个独立任务并行派发 + 全量收集（**无归约节点**） | `tasks` 成员对象数组（可选 `maxConcurrency`） | `subagent_batch` 批量 tool 的执行体；结果原样全量带回，归约由主 agent 自行完成 |

> ⚠️ **review-fix-loop 是唯一带写操作的内置模板**（fix 阶段修改文件，`autoCommit=true` 才 commit）。batch 为只读派发。

## review-fix-loop — 多批审查-修复循环

```
workflow_run scriptPath=<本模板绝对路径> args targetType=git-diff target=main batch1=/path/reviewer-a.md
workflow_run scriptPath=<本模板绝对路径> args targetType=file target=/path/to/doc.md batch1=/path/doc-reviewer.md
```

- `targetType` 枚举：`git-diff`（target=base ref）/ `file`（target=路径）/ `dir`（target=目录）/ `text`（target=自由描述）
- `batch1..batchN`：批串行，批内并行 review → aggregate → fix → 重审直到 clean；批次用于表达前置依赖（如 `fallowScan=true` 静态分析先行，后续审查才有意义）
- 批内某 agent 已无任何等级问题（must-fix 与 suggestion 全 0）则后续轮跳过；`recheckAfterFix=true`（默认 false）启用强回归模式——fix 后重派全批
- agent 项仅支持 .md 文件绝对路径（`~/` 前缀可展开；内置角色取 `<available_subagents>` 注入的 `<location>` 路径，裸名会被拒）；`fallowScan=true` 独立参数前置插入静态分析批次（不占 batchN）
- `maxFixAttempts`（默认 2）：needs-redesign 阈值；`convergeNewIssues`（默认 1）+ `convergeRounds`（默认 2）：新发现率收敛阈值——收敛不等于问题全清，需同时无活跃条目才终止
- ⚠️ **fix 阶段会修改文件；`autoCommit` 默认 false（不 commit）**，需要提交时显式 `autoCommit=true`

模式与守门细节（问题清单守门 / suggestion 台账 / 身份三级对齐 / 文件总线）见脚本头注释（脚本自注释即权威，避免与实现双源漂移）。

## batch — 批量派发（纯收集，`subagent_batch` 工具的执行体）

```
workflow_run scriptPath=<本模板绝对路径> args tasks=[{"task":"统计 src 下 ts 文件数"},{"task":"统计 src 下 md 文件数"}] maxConcurrency=4
```

`tasks` 每个元素 = 一个成员对象：`task` 必填（完整自包含、可直接派发的任务描述），可选 `agent`（成员级执行者 .md 绝对路径）/ `model` / `thinkingLevel`（成员级覆盖）；`maxConcurrency`（1..20，缺省 = 成员数）封顶并发。任一成员失败不阻断其余成员：部分失败收尾 `partially_succeeded`（失败明细随终局），只重派失败成员即可，勿全批重跑。

- **无归约节点**：结果原样全量返回，需要一份结论请主 agent 自行归约
- 经 `subagent_batch` 工具调用时，工具层会自动把运行级 `agent` 填进未指定的成员，`model`/`thinkingLevel` 留空给 `$MODEL`/`$THINKING_LEVEL` 继承

## 编排 API

模板内部使用的编排函数（`agent()` / `parallel()`）由沙箱 worker 注入（恒信封 `{ok, value, error}` 返回 + `$ARGS`/`$CTX` 注入），完整 API 参考见 workflow-script-format SKILL.md——该文档位于 pi 侧 subagent-workflow extension 内，**不是本包资产**，本包内无对应路径。

## 相关文档

- workflow-script-format SKILL.md（位于 pi 侧 subagent-workflow extension）— workflow script 完整 API（agent 签名、$ARGS/$CTX、骨架解析约束）
- `docs/extensions/subagents/architecture.md`（位于主仓，非本包内路径）— subagent 体系包拓扑与 workflow2 域现状
- 旧内置四件 chain / parallel / map-reduce / scatter-gather 与 `_shared/` 收集内核已随旧引擎退役删除（git 历史可追溯）
