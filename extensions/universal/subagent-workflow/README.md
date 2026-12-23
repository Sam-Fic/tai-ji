# @zhushanwen/pi-subagent-workflow

Pi 的 subagent + workflow 合并包：任务委派 + 多 agent 编排（单文件 workflow 脚本 + 组并行聚合），单包统一执行链 + 分层配额（ADR-030）。

## 工具范围（7 tools）

| 工具 | action 集合 | 关键参数 |
|------|------------|---------|
| `subagent_start` | —（单动作） | `task` + `slug`（≤35 字符）必填；可选 `agent`（.md 绝对路径，缺省 general-purpose）、`model`、`thinkingLevel`、`skillPath`、`appendSystemPrompt`、`schema`、`maxTurns`、`graceTurns`、`fork`、`worktree`、`cwd`、`engine`、`group`（组标签，≤35 字符，并行聚合见下节） |
| `subagent_manage` | `list` / `cancel` / `close`（3 个） | `cancel` / `close`：`subagentId` 必填；`list`：可选 `listParam`（`groupId` 组过滤 / `includeFinished` / `includeWorkflow` / `limit`） |
| `subagent_message` | `message` / `fork-from`（2 个） | `message`：`subagentId` + `text` 必填；`fork-from`：`sourceSubagentId` 必填 |
| `workflow_run` | —（单动作） | `name`（`.js` 脚本路径，支持 `~/` 展开，传绝对路径）+ 可选 `args` / `model` / `thinkingLevel`，见「Workflow 生命周期」节 |
| `workflow_control` | `status` / `list` / `stop` / `discard` / `resume` / `setModel`（6 个） | `runId` 除 `list` 外均必填；`setModel` 另需 `model`（可选 `thinkingLevel`），见「Workflow 生命周期」节 |
| `subagent_set_model` | —（单动作） | `subagentId` **必填**（chat 子代理记录 id；缺失抛错——workflow run 改模型用 `workflow_control setModel`）；`model` 必填（`provider/modelId` 全等校验，或无 `/` 裸 id 先按档位 id 解析、未命中再全等匹配）；`thinkingLevel` 可选（缺省/不可用 = 该模型最高可用档）。活进程：模型立即热切、档位记录到下一回合；无活进程：两者均记录 |
| `message_manage` | `revoke` / `edit`（2 个） | `target`（受管会话，来自 list_sessions）+ `action` 必填；`entryId` / `deliveryId` / 内容定位按 action 提供 |

### 并行派发 + 组聚合（`group`）

`subagent_start` 的 `group` 参数（≤35 字符，`[A-Za-z0-9._-]`）把多次派发追加到同一组：首次使用即建组，全部成员落定时组结果合并为一份产物文件并送达单条组通知（文件路径 + 每成员索引行）；再追加成员或续聊成员产生下一次交付：

```json
{ "task": "读 packages/runtime/src/services，产出模块清单与职责摘要", "agent": "<absolute-path>/explorer.md", "group": "inventory-scan" }
{ "task": "读 docs/testing，产出测试资产清单", "agent": "<absolute-path>/explorer.md", "group": "inventory-scan" }
```

- 成员各自 `subagent_start` 派发、天然并行；`task` 仍须自包含（成员看不到主对话）
- 组成员完成后零成员级通知——只有组交付一条；组通知也可经 `collect_results {"ids":["group:<组名>"]}` 批量收取
- 任一成员失败或被取消组仍交付（该成员以 error 节呈现）；成员清单可用 `subagent_manage {"action":"list","listParam":{"groupId":"<组名>"}}` 查看
- 不传 `group` = 无组派发（完成通知逐条送达）

## 工具激活

七个工具分两档：`subagent_start` / `subagent_message` / `subagent_set_model` / `workflow_run` 为 direct 常驻——注册不声明 `exposure` 字段（pi SDK 缺省 `direct`），工具声明随会话常驻、对模型默认可见，独立 pi 开箱即用；`subagent_manage` / `workflow_control` / `message_manage` 为 deferred——不占常驻工具声明，由 pi 内置 `tool_search` 工具检索命中后按需激活，独立 pi 使用需在 `<agentDir>/settings.json`（默认 `~/.pi/agent/settings.json`）加 `"defaultTools": ["+tool_search"]`（`+` 前缀是增量修饰，保留 read/bash/edit/write 默认集），未开启 `tool_search` 时这些工具对模型不可见。

## 内置 Agents

按「读/写 × 视角」正交切分，10 个角色零重叠（C1 起随 `@zhushanwen/subagent-core` 的 `agents/` 资产分发，`<available_subagents>` 的 `<location>` 指向 core 包 `agents/` 内各 agent `.md` 的绝对路径）：

| Agent | 角色 | 读/写 |
|-------|------|-------|
| `explorer` | 代码库侦查：找入口 / 追调用链 / 摸结构 | 只读 |
| `planner` | 复杂任务拆解为有序实施计划（合并需求澄清） | 只读产文档 |
| `coder` | 代码实现、修改、测试（唯一改代码的角色） | 可改 |
| `reviewer` | 代码审查与需求验收（含 git diff） | 只读 |
| `doc-reviewer` | 文档审查（四遍方法论，事实锚点核实；spec / 设计文档） | 只读 |
| `debugger` | 运行时故障诊断，钉根因 | 只读* |
| `analyst` | 深度项目分析，产出给人读的报告 | 只读 |
| `researcher` | 外部资料调研（依赖 tavily skill） | 只读 |
| `orchestrator` | **纯协调器**：拆解 + 委派，不直接执行 | 只协调 |
| `general-purpose` | 兜底，无角色假设 | 按需 |

\* debugger 可加临时诊断日志，但必须诊断后恢复，不改业务代码（修复归 coder）。

日常调用链路：
```
陌生代码改动：  explorer → (planner) → coder → reviewer
修 bug：       debugger 定位 → coder 修复+补测试 → reviewer 验收
新功能开发：    planner → [coder 并行多包] → reviewer 验收
深度调研：      analyst (项目) / researcher (网页)
```

## Orchestrator 协调器模式

orchestrator 是纯协调器角色：拆解任务 → 委派 subagent → 汇总结果，自身不做执行类工作，只做本层协调——orchestrator 不派发子 orchestrator（被派发的子 agent 进程不装配派发工具，嵌套结构性不可用）。

**工具约束（C1/D-5）**：内置模板不携带 `tools:` frontmatter 白名单，subagent 不以 `--tools` 白名单启动——工具约束回归宿主默认工具范围，orchestrator 靠角色职责（职责边界段）约束自身只做协调。想要白名单的用户在 `<workspace>/.agents/agents/` 放同名 `.md` 覆写（发现优先级 project 级最高，稳定遮蔽内置），或临时用 pi CLI 的 `--tools` 白名单验证：

```bash
pi --tools todo,goal_control,workflow_run,subagent_start,ask_user
```

> **依赖**：需先安装本包及相关扩展
> ```bash
> pi install npm:@zhushanwen/pi-subagent-workflow
> pi install npm:@zhushanwen/pi-todo
> pi install npm:@zhushanwen/pi-goal
> ```
> `--tools` 白名单按 tool 注册名匹配。注意 goal 扩展注册的 tool 名是 `goal_control`（非 `goal`）。

### Fork 链深度护栏

fork 链（`fork:true` 会话分支）有内置深度护栏 `MAX_FORK_DEPTH = 10`（`session-context-resolver.ts`，仅作用于 fork 链）：超限抛 `ForkDepthExceededError`。subagent 无嵌套深度概念——被派发的子 agent 进程不装配派发工具，嵌套结构性不可用。

## Workflow 生命周期

`status` 是单一状态字段，共五态：`running` / `interrupted`（暂停态，可续跑）/ `completed` / `failed` / `cancelled`（后三者为终态，终态吸收无出边）。

`workflow_run` 与 `workflow_control` 仅在主会话 pi 进程注册。被派发的子 agent 进程在组合根 `src/index.ts` 经 `isDispatchedChildProcess()` 早返回，只装配 identity 写入支撑（`session_start`），不注册这两个工具，也不挂载 `<available_workflows>` 的 `before_agent_start` 注入器。

- **`workflow_run`（启动 run，常驻工具）**：参数 `name`（`.js` 脚本路径，支持 `~/` 展开，应传绝对路径——通常取 `<available_workflows>` 条目的 `<location>`；启动时读入脚本源码并冻结）+ 可选 `args`（传给 `$ARGS`，按脚本 `@pi-meta` parameters schema 校验，缺省 `{}`）、`model`（run 级初始模型覆盖，`provider/modelId` 或已配置的档位 id）、`thinkingLevel`。后台运行并立即返回 `WorkflowRunView` JSON（含 `runId` / `status` / `steps` / `ops` 等），终局时投递单条完成通知（幂等键 `wf-done:<runId>`，`collect_results` 的收取 id = `runId`）。前置校验失败（脚本不可读 / meta 或参数非法 / 初始模型不可用 / 静态检查命中）不创建 run。
- **`workflow_control`（控制面，deferred 工具）**：`action` 共 6 个；runId 形态为 `wf-<uuid v4>`，非 `list` 动作均要求合法 `runId`（否则 `invalid_params`）。
  - `status`：`{"action":"status","runId":"<id>"}` 返回该 run 的 `WorkflowRunView`。
  - `list`：`{"action":"list"}` 返回 `{ runs: [...] }`（本会话全部 run 视图，无需 `runId`）。
  - `stop`：`{"action":"stop","runId":"<id>"}` 中断 running run → 落 `run.interrupted` 转 `interrupted`（reason `user_stop`；owner 进程已死时按 `owner_process_exited` 收编），注销 pending 并释放窗口引擎、保留同进程成员复用缓存供续写（跨进程续跑由 run log fold 重建绑定），**不发终局完成通知**；已 `interrupted` 或终态 run 拒绝（`not_interrupted` / 终态拒绝）。可随后 `resume`。
  - `discard`：`{"action":"discard","runId":"<id>"}` 将非终态 run 结算为 `cancelled` **终态**（写 `run.settled(outcome:"cancelled")`，注销 pending 并释放复用缓存与窗口引擎，投递 `cancelled` 终局通知）；不可 resume，只能重新 `workflow_run`。终态 run 拒绝。
  - `resume`：`{"action":"resume","runId":"<id>"}` 对 `interrupted` run 按冻结的脚本源码断点续跑：已落定步骤按 run log 回放，断点 frontier 重派前经 `areFrontierStepsReleased` 核实前代成员已释放；本动作不接收 `model` 参数，切模型用 `setModel`。TUI `/workflows resume <id>` 同能力。
  - `setModel`：`{"action":"setModel","runId":"<id>","model":"<provider/modelId 或档位 id>","thinkingLevel":"<可选档位>"}` 覆盖后续步骤使用的模型（落 `model.overridden`，`running` / `interrupted` 状态不变）。
- **沙箱子进程环境（`world.run` / `git.exec`）**：由宿主 `src/workflow/effect-registry.ts` 的 `buildWorkflowChildEnv` 统一提供——基座剥除 `ELECTRON_RUN_AS_NODE`、`TAIJI_AGENT_ENGINE_NODE` 等宿主引擎内部变量，PATH 首位解析真 node 所在 bin 目录（先按原 PATH 顺序找，找不到再回退 nvm 最新版本 / volta / homebrew 或 Windows ProgramFiles 下 nodejs 等固定候选；全找不到则保留原 PATH 非空段，不伪造替身）。调用方显式传入的 `env` 键最后叠加。脚本无需自行探测 node 或改写 PATH；`world.run` 的 `cwd` 相对路径以 run workspace 为基解析。
- **session 非 reload 关闭时**，所有 running run 转 `interrupted`（reason `shutdown`）并注销 pending——回原 session 可 `resume` 续跑；reload 保活在途 run 由新 session_start 接管。
- **持久化 = 单文件事件流**（`<dataDir>/ext-sessions/<mainSessionId>/workflow/runs/<runId>.jsonl`，append-only 单一事实源，终局通知 details 携带 `runLogPath`）：8 类事件（`run.created` / `step.started` / `step.bound` / `step.settled` / `model.overridden` / `run.interrupted` / `run.resumed` / `run.settled`）经 `applyEvent` / `replayRun` 折叠重建实体，信封无版本字段 `v`、`seq` 从 1 严格 +1。
- **步骤结果信封与失败语义**：单步以 `step.settled`（`done` / `failed`）落定，脚本侧 `agent()` / `effect()` 收到 `StepOutcomeEnvelope`（`{ok:true,value,rawText}` 或 `{ok:false,error}`）自行处理；脚本正常 return → `completed`（大结果超阈值 spill 到 artifacts 目录并在通知附绝对路径），脚本抛出 / worker 退出 / 结果不可序列化或 spill 写失败 → `failed`（附错误原因）。无 worker 崩溃自动重建/重试（ADR-0190：不做自动恢复，失败显式上报）。

## 性能：sessions-index.json 持久化索引

冷启动首扫的 identity 探测结论持久化为 `<enc>/sessions-index.json`（`<enc>` = agentDir 下 `subagents/` 内按 cwd 编码的目录段，索引落 sessions 目录同级；stat 戳自校验、tmp(pid+seq)+rename 原子写、60s 节流、损坏/版本不符静默回退全量探测），真实目录（1744 jsonl / 671MB）实测冷扫描中位数 972.8ms → 80.6ms（12.1x，预算 ≤300ms）。可复现验收脚本：`bench/cold-scan.bench.ts`（冷扫描计时 + 输出等价断言）、`bench/concurrent-scan.bench.ts`（3 实例并发 + 随机变异四判定）。

## 安装

```bash
pi install npm:@zhushanwen/pi-subagent-workflow
```

## License

MIT
