# 内置 Workflow

本目录随包分发的通用内置 workflow 脚本为 `review-fix-loop.js` 与 `wait-until.js` 两个（另有 `review-fix-loop-utils.cjs` / `review-fix-loop-utils.d.cts` 构建与声明配套文件）。每个 `.js` 都是单文件自包含脚本（零本地 `require`、零 `import`/`export`），由 workflow 引擎在沙箱内执行。每个文件的 `@pi-meta` 注释块声明 `parameters` JSON Schema，发起时引擎先用 AJV 按该 schema 校验 `args`，再跑沙箱静态检查。

`<available_workflows>` 注入段每轮列出可发现的 workflow（内置 + 项目 `.pi/workflows/` + 用户 `~/.pi/agent/workflows/`，同名 last-writer-wins），条目的 `<location>` 即脚本绝对路径。本目录作为包内置约定目录会被自动扫入该清单。

## 内置脚本与必填参数

| 脚本 | 用途 | 必填参数（meta `parameters.required`） | 其他参数约束 |
|------|------|--------------------------------------|--------------|
| `review-fix-loop.js` | 多批串行审查-修复循环（批内并行 review → aggregate → 分组并行 fix → 重审，唯一带改码/commit 副作用的内置脚本） | `targetType`、`target` | `anyOf`：`batch1` 或 `agents` 至少传一个（`patternProperties` 另允许 `batch2..batchN`；`additionalProperties: false` 拒绝未声明键）。`targetType` ∈ `git-diff` / `file` / `dir` / `text`；`autoCommit` 默认 `false`（改文件但不 commit，需提交显式传 `autoCommit: true`） |
| `wait-until.js` | 通用条件等待（`git-ancestor` / `dir-absent` / `dir-present` / `file-absent` / `file-present` / `file-contains` 六种原语按间隔轮询，零 subagent） | `targetLabel`、`checks` | `checks` 为 `anyOf`：JSON 数组字符串或检查对象数组。参数非法直接 `throw`（不产生报告）；全部满足返回完成报告，正常轮询超时返回带终态的停回报告 |

## taiji 仓私有研发流程脚本（不在本目录，不随包分发）

`merge` / `pr-lifecycle` / `dev-merge-gates` 是 taiji 仓库自有的研发流程脚本，**不放进本包 `workflows/` 目录**（避免被当作通用内置脚本扫入所有项目的 `<available_workflows>` 并打进 npm tarball）：

- 单源：本目录 `project-src/<name>.shared.ts` + `<name>.pi.tpl.js`（pi 壳）+ `<name>.zcode.tpl.ts`（zcode 壳），构建器 = `packages/subagent-core/scripts/build-project-workflows.mjs`。
- pi 产物落点：taiji 仓内 `scripts/workflows/<name>.js`（不入 npm 包、不进 `<available_workflows>`；由门禁 `.githooks/check-workflow-scripts.mjs` 同样做 meta / 静态检查 / AsyncFunction 构造校验）。
- 发起方式：由对应 skill（`merge` / `pr-cr-fix` / `dev-merge`）经 `workflow_run` 以绝对路径发起，`name` 传 `<目标 worktree 根>/scripts/workflows/<name>.js`（`workflow_run` 按 `name` 绝对路径直接读源码发起，不要求在发现列表中）。

| 脚本（`scripts/workflows/`） | 用途 | 参数约束 |
|------------------------------|------|----------|
| `merge.js` | merge skill 九阶段合并发布单流程（6 个粗 step 串行，终态 `released` / `failed` / `needs-squash-approval` / `needs-human`） | `worktree` 必填（feature worktree 绝对路径，不得为 `main`）；`prNumber` / `squashMode` / `maxRescueRounds` / `skipSteps` 等可选 |
| `pr-lifecycle.js` | PR 生命周期（静态门禁 / PR 元数据 / 提交 / 约束 / gate-suite / cr-fix / simplify / final-gates） | `base` 强制非空 ref 名；`worktree`（可选，绝对路径）、`reviewers` / `simplifyMode` / `skipSteps` 等可选 |
| `dev-merge-gates.js` | dev-merge 前置两步：quality-gates 门禁 + 分支审查循环（含聚合、分组修复与熔断） | `base` 强制非空 ref 名；`worktree`（可选，绝对路径）、`maxRounds`（1-50，默认 10）等可选 |

参数失败语义：

- 缺 `required` 字段、字段类型不符 `parameters` schema（或违反 `anyOf` / `additionalProperties`）→ 引擎在创建 run 前以 `WorkflowOpError("invalid_params")` 拒绝，`workflow_run` 工具 throw，零运行日志落盘。
- 通过 meta schema 但不符合脚本内业务校验（如 `wait-until` 的未知参数、`pollSeconds < 5`、`checks` 原语不合法）→ 脚本 `throw new Error(...)`，run 以失败收尾，不返回伪装成正常结果的报告。

## 发起方式（`workflow_run` / `workflow_control`）

`workflow_run` 工具参数（TypeBox schema 定义于 `workflow` 域工具注册处）：

| 字段 | 类型 | 说明 |
|------|------|------|
| `name` | `string`（必填） | 单个 `.js` 脚本绝对路径（支持 `~/` 展开）。通用内置脚本取 `<available_workflows>` 对应条目的 `<location>`；仓内私有脚本传 `<目标 worktree 根>/scripts/workflows/<name>.js`；脚本源码在发起时冻结，后续 `resume` 重放该冻结源码 |
| `args` | `Record<string, unknown>`（可选，默认 `{}`） | 传给脚本的业务参数对象（脚本内 `$ARGS`），按 `@pi-meta parameters` schema 校验。**业务参数只放 `args` 内，禁止平铺到工具顶层** |
| `model` | `string`（可选） | run 级初始模型覆盖（`provider/modelId` 或已配置档位 id） |
| `thinkingLevel` | `string`（可选） | 推理档位：`off` / `minimal` / `low` / `medium` / `high` / `xhigh` / `max` |

调用形态示例（前两条 `<location>` 占位符按 `<available_workflows>` 注入替换；第三条为仓内私有脚本绝对路径形态）：

```json
{"name": "<review-fix-loop.js 的 location 绝对路径>", "args": {"targetType": "git-diff", "target": "main", "batch1": "<reviewer.md 的 location 绝对路径>", "autoCommit": false}}
```

```json
{"name": "<目标 worktree 根>/scripts/workflows/merge.js", "args": {"worktree": "<feature worktree 绝对路径>"}}
```

```json
{"name": "<wait-until.js 的 location 绝对路径>", "args": {"targetLabel": "分支已并入目标分支", "checks": [{"type": "git-ancestor", "branch": "feat-x", "target": "dev-x"}], "pollSeconds": 60, "maxRounds": 30}}
```

```json
{"name": "<review-fix-loop.js 的 location 绝对路径>", "args": {"targetType": "git-diff", "target": "main", "batch1": "<reviewer.md 的 location 绝对路径>", "autoCommit": false}}
```

执行与控制规则：

- `workflow_run` **后台运行**，立即返回 run view JSON（含 `runId`、`status`、`steps`、`ops` 等）；终态完成通知（`wf-done`，collect id = `runId`）经 `collect_results` 送达。**不要轮询完成状态**。
- 前置拒绝（脚本缺失 / meta 非法 / `args` 不合 schema / 初始模型不可用 / 静态检查命中）→ 工具 throw（`isError`，文本为 `{code,message,detail?}` JSON），不创建 run。
- 运行控制用 `workflow_control` 工具：`action` 取 `status` / `list` / `stop` / `discard` / `resume` / `setModel`；除 `list` 外 `runId` 必填；`setModel` 另需传 `model`（目标模型 `provider/modelId` 或档位 id）。
- `review-fix-loop` 批次细节：`batch1..batchN` 串行推进（表达前置依赖，如静态分析批次先行）；批内 `skipCleanAgents`（默认 `true`）跳过已无 must-fix 的 agent，`recheckAfterFix`（默认 `false`）控制 fix 后是否重派 clean agent；`zeroSuggestions` 默认 `false`（must-fix 清零即停止 reviewer 循环，残余 suggestion 转 deferred 并随 `result.residualSuggestions` 返回；传 `true` 恢复 suggestion 也清零才终止，`maxRounds` 硬上限不受其影响）；`fallowScan: true`（仅 `targetType=git-diff`）前置插入静态分析批次（不占 `batchN`）；`fixAgent` 指定 fix 执行者 agent `.md` 绝对路径；`autoCommit` 默认 `false`。

## 并行派发（不经 workflow 脚本）

N 条独立任务一次并行派发、结果合并交付，走 `subagent_start` 的 `group` 组追加机制：多次 start 传同一个 `group` 值即追加到同一组，全部成员落定后自动交付。workflow 脚本适合「阶段间有数据流或循环收敛」的编排；无数据流的平行任务优先用组机制。

## 沙箱 API（脚本内可见的 10 个注入名）

沙箱 facade 唯一权威清单 = `src/workflow/sandbox/static-check.ts` 的 `WORKFLOW_FACADE_NAMES`（共 10 个），静态检查会拦截顶层同名声明（`facade_shadow`）：

| facade | 说明 |
|--------|------|
| `$ARGS` | 启动时 `args` 深冻结后的参数对象（重放同值） |
| `$CTX` | 冻结上下文 `{ runId, createdAt, workspace }`（`createdAt` 为冻结时间源） |
| `agent(opts)` | 派发一个子代理步骤；恒 resolve 信封 `StepOutcomeEnvelope`（`{ ok: true, value, ... }` 或 `{ ok: false, error }`），调用方须判 `ok` |
| `effect(name, input)` | 宿主副作用检查点（写/执行唯一通道），resolve 信封 `{ ok, value }` / `{ ok: false, error }`。内置 effect：`fs.writeFile`、`fs.writeFileAtomic`、`fs.appendFile`、`fs.mkdir`、`fs.rename`、`git.exec`、`proc.exec`、`env.get`、`time.sleep`、`time.now` |
| `phase(name)` | 标记当前阶段名（进观测/运行视图） |
| `log(...)` | 写日志（多参数安全序列化） |
| `signal` | 当前 run 的 `AbortSignal`（中止信号） |
| `fs` | 只读文件系统 facade（`readFileSync` / `existsSync` / `readdirSync` / `statSync` 等读方法；写类方法被静态检查拦截，须改用 `effect`） |
| `os` | 系统信息只读 facade（如 `homedir` / `tmpdir` / `platform` 等宿主注入方法） |
| `path` | 路径工具 facade |

静态检查（`checkScriptStatic`）另强制：禁 `Date.now` / `new Date` / `Date()` / `performance.now`、禁 `Math.random` / `crypto` 随机、禁 `import` / `export` / 动态 `import()`、禁 `process`、禁 `require` / `createRequire` / `module.require`。脚本内并行派发多个子代理用原生 `Promise.all(...)` 包裹多次 `agent(opts)`。

## 相关文档

- `workflow-script-format` skill（位于 `extensions/universal/subagent-workflow/skills/workflow-script-format/`，pi 侧扩展资产，非本包路径）— workflow 脚本编写细则。
