# workflow 域终态设计（拆除重做目标）

> **状态**：已落地
> **定位**：workflow 域（run 模型、状态机、持久化、操作面、恢复与归属）的唯一设计权威。Subagent 域自身建模见 [`subagent-permanent-session-model.md`](subagent-permanent-session-model.md) 与 [Subagent 子系统](../extensions/subagents/architecture.md)。

## 1. 核心决策

一次 workflow run = **一个冻结脚本的一次执行**。

| # | 决策 |
|---|------|
| D1 | **唯一持久事实 = append-only run log**（单 run 一份 JSONL，8 类事件，`seq` 从 1 严格 +1）。不设快照文件，不做双写 |
| D2 | **运行期 = 内存状态实体** `WorkflowRun`，操作直接改字段，变更前先追加事件；**只有从磁盘 resume / 冷读时**才按事件流重放一次重建实体（不把「折叠 / reduce」作为领域概念） |
| D3 | **单一状态字段 `status` 五值**：`running / interrupted / completed / failed / cancelled`。不拆 lifecycle + outcome；删 `partially_succeeded` 启发式 |
| D4 | **只 `running` 有 owner**（`{ pid, pidStartTimeSec }`）；interrupted / 终态无 owner。所有变更走唯一写事务 `mutateRun` |
| D5 | **`stop` 可续 / `discard` 作废**：手动停止 = `stop` → interrupted（可 resume）；`discard` → terminal cancelled（唯一不可续作废） |
| D6 | **`resume` 只接 `runId`**：不接 args/model/thinkingLevel；换模型走独立 `setModel`；改脚本 / 改 args = 新 run |
| D7 | **run 级模型单链**：引擎在写 `step.started` 时按优先级解析并固化生效模型（`step.started.model` 必填）；宿主派发链不再读任何 run 级覆盖；runId 不进模型覆盖内存表 / 负缓存 / 成员转发 |
| D8 | **`attempt` 真实递增**：frontier（status=interrupted）重派写新 `step.started`（同 `stepIndex`，`attempt+1`，`inputHash` 必须相同）；围栏键 = `(stepIndex, attempt)` |
| D9 | **Step 两种 kind**：`agent`（`agent()` 子代理调用）与 `effect(name, input)`（宿主 effect 注册表执行的脚本侧结构化步骤）。外部副作用只能经 `effect()`，与 agent 共用 Step 检查点 |
| D10 | **不设硬截断**：事件字段不截断、不设条数/字符上限、不写截断占位；脚本 `log()` 不入权威流（走既有日志设施或仅内存实时推送，不设 obs 独立文件）；大结果用 `spill` 无损外置 |
| D11 | **token 只存最细粒度原始计数**：每步落定时存 `TokenCounters{input,output,cacheRead?,cacheWrite?}`；totalTokens / cost / run 级合计均派生 |
| D12 | **无历史兼容、无时间判死**：旧 run 不读不迁；run 数据随会话树归档/删除；不引入超时 / 等待判死 / 轮询 / 自动恢复（ADR-0190） |
| D13 | **身份与事件面精简**：`runId` / `mainSessionId` 挂聚合根（不在 `spec`）；事件信封无格式版本 `v`；`phase` 只作 step 字符串标签（无 `phase.entered` 事件 / `PhaseOccurrence` 实体）；不静态识别任意代码行当 step |

## 2. 领域建模

领域层零 IO：类型 + 纯函数。身份字段挂聚合根，`spec` 只放不可变输入。

### 2.1 WorkflowRun（聚合根）

| 字段 | 类型 | 来源 / 语义 |
|---|---|---|
| `runId` | `string` | 运行身份（不透明 id，不从中拆时间） |
| `mainSessionId` | `string` | 归属主会话（存储分区键；随会话树归档/删除） |
| `spec` | `WorkflowRunSpec` | 首帧冻结的不可变输入 |
| `status` | `RunStatus` | `running \| interrupted \| completed \| failed \| cancelled` |
| `owner` | `ExecutionOwner?` | 当前执行归属（仅 running 有）；interrupted / 终态清空 |
| `modelOverride` | `ModelSelection?` | run 级模型覆盖（后写整替） |
| `interruptedReason` | `InterruptReason?` | 最近一次 `run.interrupted` 的稳定 token（见 §3.2）；只写不删（resume / 终态保留最后值） |
| `steps` | `Step[]`（按 stepIndex 升序） | 脚本每次 `agent()` / `effect()` 调用一行（扁平，无 attempts 嵌套） |
| `result` / `resultSpill` | `unknown?` / `SpillRef?` | 脚本终局返回值或超过 128 KiB（> 131072 字节，UTF-8 序列化结果）的溢出指针（互斥） |
| `error` | `string?` | failed / cancelled 的原因（纯展示文本；机器判据用 `detail.reason` / 事件字段） |
| `seq` / `lastEventTs` | `number` | 已应用的最高 seq（严格 +1 校验锚）与末事件时间 |

派生字段（见 §8，不落盘）：`workflowName`（解析 `spec.scriptSource` 的 `@pi-meta`，解析失败回落 `runId`）、`terminal`、`resumable`、`ops`、`ownerAlive`、`usageTotal`、`elapsed`（`run.created.ts → lastEventTs`；终态时 `lastEventTs` 即 `run.settled` 的 `ts`）、步级 `durationMs` / `totalTokens` / `cost`。

### 2.2 值对象与实体

| 类型 | 字段 |
|---|---|
| `WorkflowRunSpec` | `scriptSource`（首帧冻结源码，resume 只认它）、`args`、`workspace`、`initialModel?: ModelSelection` |
| `ModelSelection` | `provider`、`modelId`、`thinkingLevel?`（不拆/拼字符串，不嵌套） |
| `ExecutionOwner` | `pid`、`pidStartTimeSec`（防 pid 复用；复用 `shared/file-lock` 的 owner 事实） |
| `Step` | `stepIndex`、`kind: "agent" \| "effect"`、`attempt`、`name`、`phase?`、`inputHash`、`status: running \| interrupted \| done \| failed \| cancelled`、`startedAt`、`settledAt?`、`model: ModelSelection`（必填，见 I8）、`subagentId?`（仅 agent）、`result?: StepOutcomeEnvelope`、`spill?: SpillRef`、`usage?: TokenCounters` |
| `StepOutcomeEnvelope` | `{ ok: true, value, rawText }` 或 `{ ok: false, error: { code, message } }`（失败信息只此一处，Step 不再另设 `error` 字段） |
| `SpillRef` | `ref`（相对 artifacts 目录的指针）、`sha256`（内联在事件里，无旁文件） |
| `TokenCounters` | `input`、`output`、`cacheRead?`、`cacheWrite?`（provider 上报的原始计数） |

**`inputHash` 定义**（回放判据，不含模型与已删字段）：
- `kind: "agent"`：`sha256(canonicalJson({ prompt, name, agent, schema }))`
- `kind: "effect"`：`sha256(canonicalJson({ name, input }))`
- 不含 `model` / `thinkingLevel`（换模型不重算已落定步骤）；不含已删的 `reuse`。

### 2.3 Step 的两种 kind（与 zcode / dsh 对照）

| | zcode | dsh | 本设计 |
|---|---|---|---|
| step 类型数 | 5 类节点：`ask / world-read / world-run / report / artifact` | 1 类：`agent()`（另有 `parallel/pipeline` 组合子与 `phase/log` 进度） | 2 类：`agent` / `effect` |
| agent() | 只建 actor（不是节点） | 是 step | `kind: "agent"` |
| 非 agent 步骤 | 显式 facade 调用（`files.*`/`git.*`→world-read、`world.run`→world-run、`report`、`artifact.*`） | 无（脚本无 fs/网络/定时器/Node API） | `effect(name, input)` 显式脚本步骤 |

- `effect(name, input)`：脚本侧结构化步骤——写盘、git、命令等外部副作用（以及作者想展示的纯计算）。`name` 必须在宿主 effect 注册表中（未知 effect 在 `step.started` 前拒绝）；`input` 只传纯 JSON；宿主 handler 收到稳定 `idempotencyKey = runId:stepIndex`（同键可返回已有结果或安全重复执行）。与 `agent()` 共用 Step 检查点：已落定只回放不重跑；frontier 以 `attempt+1` 重派。
- **不静态识别任意代码行当 step**：JS 动态代码无法可靠判断语义且噪声大；zcode 的「脚本」lane 也只记显式 facade 调用。
- `phase("…")` 只是字符串标签（无 `phase.entered` 事件、无 `PhaseOccurrence` 实体）；`log()` 不入权威 run log（走既有会话/扩展日志带 runId 标签，或仅内存实时推送；不设 obs 独立文件/读面/DTO/留存）。

### 2.4 聚合不变量

- I1 `runId` / `mainSessionId` / `spec` 首帧后不可变。
- I2 首事件必须是 `run.created`；`seq` 从 1 严格 +1（断档/中段损坏 = `corrupt_run_log`）；EOF 残余半行仅持锁丢弃（完整前缀零损失；不计为硬截断）。
- I3 只有 `running` 有 owner；interrupted / 终态无 owner。
- I4 终态吸收：`completed / failed / cancelled` 无任何出边。
- I5 新 step 的 `stepIndex === 当前步数`；只有 frontier（status=interrupted）才可 `attempt+1`，且 `inputHash` 必须与上一 attempt 相同。
- I6 `step.settled` 必须匹配当前 `(stepIndex, attempt)` 且该步 `status=running`；`outcome` 仅 `done | failed`（步的 `cancelled` 只由 `run.settled` 产生，见 I7）。
- I7 终局时所有未终态步骤（running / interrupted）收敛为 `cancelled`。
- I8 模型只在 `step.started` 固化：`最新 model.overridden > step 显式 model/thinkingLevel > spec.initialModel > 宿主缺省（resolveModel 端口给出确定值）`；`step.started.model` 必填；override 不进 `inputHash`、不回改历史。
- I9 不设硬截断：无条数/字符上限、无截断占位。

## 3. 持久化与事件

### 3.1 存储

- run log 路径：`<dataDir>/ext-sessions/<mainSessionId>/workflow/runs/<runId>.jsonl`；spill 产物在同会话 `artifacts/` 下，命名 `wf-<runId>-<part>.json`（`part` 严格递增；resume 从既有 spill 推导续号，防覆盖上一代文件）。权限 0600 / 0700。
- 一行一事件；信封只有 `{ seq, ts, type, ... }`（无格式版本 `v`）；写入是追加，单行原子。
- 读取前置常规文件校验（防 FIFO 阻塞）；EOF 残余半行只在持锁写路径丢弃；中段损坏 / 首帧缺失硬拒。
- 运行期内存实体直接改写；冷路径（resume / 任何非 owner 变更 / 冷读查询）读盘后按事件流重放重建实体。
- 读侧（runtime / renderer）由提交后推送的事件增量更新自身状态；丢帧按 `seq` 缺口从 run log 补读；runtime 投影复用 domain 的同一套事件应用函数（不自建第二套 fold/projector）。
- 不设 obs 独立流/文件/读面/DTO/留存。
- 随会话树归档/删除（归档不搬移该域、run 仍可按状态操作；删除前须确认无 live writer，见 §6.2）；不设独立 delete op 与按龄留存扫描。

### 3.2 8 类领域事件

| type | 载荷字段 | 状态变化 |
|---|---|---|
| `run.created` | `runId, mainSessionId, owner, spec{scriptSource, args, workspace, initialModel?}` | 初始化实体：`status=running`；owner；steps 空 |
| `step.started` | `stepIndex, kind(agent\|effect), attempt, name, phase?, inputHash, model`（必填） | attempt=1 新建 step（stepIndex===步数）；attempt>1 必须是 frontier 且 inputHash 相同；`status=running` |
| `step.bound` | `stepIndex, attempt, subagentId` | 成员子代理派发/复用取得 id 后、`engine.run` 前写入；匹配 `(stepIndex, attempt)` 且步 running 时写入 `subagentId`（供跨进程 `foldMemberBindings` 重建未落定步绑定），迟到/非当前 attempt 幂等忽略 |
| `step.settled` | `stepIndex, attempt, outcome(done\|failed), result?, spill?, subagentId?, usage?(raw)` | 匹配 `(stepIndex, attempt)` 且该步 running；写入结果 / 原始 token 计数；失败信息在 `result.error` |
| `model.overridden` | `model: ModelSelection` | 整替 `modelOverride`（running / interrupted 均可）；只影响之后写入的 `step.started` |
| `run.interrupted` | `reason: InterruptReason`（`user_stop \| shutdown \| tree \| owner_process_exited`） | `status=interrupted`；清 owner；所有 running 步骤 → `status=interrupted`（frontier） |
| `run.resumed` | `owner: ExecutionOwner` | `status=running`；更新 owner；已落定步骤回放，frontier 以 `attempt+1` 重派 |
| `run.settled` | `outcome(completed\|failed\|cancelled), result?, resultSpill?, error?` | `status=outcome`（终态）；清 owner；未终态步骤 → `cancelled`；guard：interrupted 只允许 `cancelled` |

## 4. 状态机

```
init --run.created--> running
running --step.started / step.bound / step.settled / model.overridden--> running （自环）
running --run.interrupted--> interrupted                                    （stop / shutdown / tree / 崩溃收编）
running --run.settled[completed|failed]--> completed | failed
running --run.settled[cancelled]--> cancelled                               （discard while running）
interrupted --model.overridden--> interrupted                               （自环）
interrupted --run.resumed--> running
interrupted --run.settled[cancelled]--> cancelled                           （discard）
completed / failed / cancelled --任意事件--> 表外拒绝（already_terminal）
```

- 终态 = `completed / failed / cancelled`（吸收态）。`outcome` 不是独立字段，只是 `run.settled` 载荷里的选择器，应用事件即写入 `status`。
- `interrupted` 非终态：保留全部可续事实；只允许 `model.overridden` / `run.resumed` / `run.settled[cancelled]`。
- 单一状态字段 `status`；可续性由 `inspectResumability` 判定（§6.3）。

### 4.1 状态 × 操作

`ops` 只覆盖变更操作 `{ stop, discard, resume, setModel }`（各带 `allowed` + 拒绝 `code/reason`）；`status` 是只读查询，不属于 `ops`。

| 状态 | 含义 | 可续 | 合法变更操作（`ops` 派生） |
|---|---|---|---|
| `running`（owner 活） | 一个活 owner 正在执行 | 否 | `stop` · `discard` · `setModel`（非 owner 一律 `run_already_running`） |
| `running`（owner 已死，未收编） | 崩溃残留；变更 op 事务内先写 `run.interrupted{owner_process_exited}` 收编 | 收编后可续 | `stop`（收编即完成，无第二次写）· `discard` · `resume`（收编 → `run.resumed`）· `setModel`（收编 → `model.overridden`） |
| `running`（owner 活性 unknown） | 无法证明 owner 已死（fail-closed） | 否 | 全部拒绝（`run_already_running`，`detail.reason=owner_unknown`） |
| `interrupted` | 已停、未结算，可续或作废 | 是（`inspectResumability` 通过时） | `resume` · `discard` · `setModel`（`stop` 拒绝：`not_interrupted`） |
| `completed` | 脚本正常 return（终态） | 否 | 无（`already_terminal`） |
| `failed` | 脚本 throw / worker 无结算退出 / replay mismatch（终态） | 否 | 无（`already_terminal`） |
| `cancelled` | 用户 discard（终态） | 否 | 无（`already_terminal`） |

## 5. 操作

所有入口（工具 / 斜杠命令 / 托盘 / overlay / runtime RPC）收敛到同一 `WorkflowService`，入口只做参数解析与薄壳转发；准入与校验在 application / domain。

| 操作 | 入口 | 前置校验（零写入，失败码见 §7） | 落盘事件 | 效果 |
|---|---|---|---|---|
| `start` | `workflow_run` | 脚本 / 元信息 / args / 静态检查（含非确定性 API 禁用）/ 初始模型可用；失败零写入无 runId | `run.created` | 建 owner + worker；登记 running pending |
| `status / list` | `workflow_control status`、`/workflows`、runtime RPC | 只读，不捕获 owner（可标 `ownerAlive: true \| false \| "unknown"`） | — | 返回快照 + `resumable` + `ops` |
| `stop` | `workflow_control stop`、`/workflows stop`、按钮 | `status=running`（含 owner 已死待收编）；`interrupted` → `not_interrupted`；终态 → `already_terminal`；running 且 owner 活但非本进程 → `run_already_running` | `run.interrupted{reason:"user_stop"}`（死主收编写 `owner_process_exited`，等价完成无第二次写） | 广播中止、关 worker/actor、清 owner、**注销 running pending**；**无终局通知**；可 resume |
| `discard` | `workflow_control discard`、`/workflows discard`、按钮 | `status ∈ {running, interrupted}`；终态 → `already_terminal`；running：owner 为本进程，或 owner 已死先收编；owner 活且非本进程 → `run_already_running` | `run.settled{outcome:"cancelled", error?}` | 广播中止、结算终态、注销 pending、发 1 条终局通知 |
| `resume` | `workflow_control resume`、`/workflows resume`、按钮 | **只接 runId**；`inspectResumability` 全通过（含 dead-owner running：事务内先收编） | 若死主：先 `run.interrupted{owner_process_exited}`；再 `run.resumed{owner}` | 新 owner + worker；回放已落定步骤，frontier `attempt+1` 重派 |
| `setModel` | `workflow_control setModel`、`/workflows model`、overlay 控件 | `status ∈ {running, interrupted}`；终态 → `already_terminal`；running 归属同 discard；统一 `resolveModel` 做档位展开 + canonical + 目录/凭据校验（否则 `model_unavailable`） | `model.overridden{model}`（死主收编时先 `run.interrupted`） | 只影响之后写入的 `step.started`；不转发旧 Subagent、不改历史 |
| `interrupt`（内部） | 关会话 / `session_tree` 边沿 | 仅本进程 running | `run.interrupted{reason:"shutdown"\|"tree"}` | 同 stop 的落盘（含注销 running pending） |
| `settle`（内部） | 脚本 return / throw、worker exit | 一次性结算闸门（同步置位） | `run.settled{...}` | 终态 + 注销 pending + delivery 首投 |
| `recoverOwner`（内部） | 任意变更 op 的事务前置（无独立命令） | 磁盘 `status=running` 且 owner 判定 dead（unknown 不接管）且本进程无该 actor | `run.interrupted{reason:"owner_process_exited"}` | 惰性收编，随后继续执行原 op 校验 |
| `deliver`（内部） | 结算首投 + 生命周期边沿幂等补投 | 终态；delivery 幂等键 `wf-done:<runId>` | —（投递位不在 run log） | 已送达吞掉；未送达补投 |

**明确不做**：pause（被 stop 取代）· amend / supersede / 跨 run 缓存继承 · 改 args / 改脚本（新 run）· 用户 delete op 与按龄留存扫描（随会话树归档/删除）· redeliver 显式命令 · sweep 批量任务（收编并入 `mutateRun` 前置；不做独立 recover/sweep op）· hole / escalate · run 级并发/配额调参 · quota 自动恢复 · 历史兼容 · 时间判死 / 自动 resume / 自动重试。

## 6. 写路径、归属与恢复

### 6.1 唯一写事务 mutateRun

- 本进程持有该 run 的 running actor → 走 actor 串行队列（不取跨进程锁）。
- 否则：进程内排队 → 取跨进程锁（拿不到立即返回 `lock_held`，不等待不重试，不设 stale 夺取）→ 锁内读盘按事件流重放重建实体 → 归属判定 → 若 running 且 owner 判定 dead 先收编（`run.interrupted`）→ 执行校验（在克隆上试应用）→ 追加事件 → 解锁。
- 校验永远先于写入：失败零写入、不消耗 seq。
- `status=running` 只能 owner 写；非 owner 见到的活 owner → `run_already_running`（不直写）；owner 活性 `unknown` 一律拒绝（fail-closed，`detail.reason=owner_unknown`）。

### 6.2 owner 与崩溃收编

- `owner = { pid, pidStartTimeSec }` 只用于两件事：① 防止两个进程同时写同一 run（同 seq 双写）；② 进程崩溃后让下一进程判定「owner 已死 → 惰性收编为 interrupted」。
- 单一 `isOwnerAlive(owner)` 三态：`alive | dead | unknown`（unknown fail-closed 不猜测，复用 `shared/file-lock`）。派生展示 `ownerAlive: true | false | "unknown"`。
- 崩溃后磁盘仍 running：查询只读，不改盘（`ownerAlive=false` 或 `"unknown"`）；owner=dead 时任一变更 op 在事务内先收编再执行（`stop` 收编即完成）。
- pi reload 保留 running actor（不产生生命周期事件）；同进程不误收编。
- 关会话 / `session_tree`：本进程所有 running → interrupted。
- pending 债权 = running 投影：进入 interrupted / 终态即注销，resume 重新登记。
- 会话删除：删除前须确认无 live writer（本进程 actor 或活 owner），有则拒绝并提示；归档不搬移该域，归档会话的 run 仍可按状态操作。

### 6.3 可续判定 inspectResumability（单一函数）

按固定顺序判定，返回 `{ resumable: true }` 或 `{ resumable: false, code, reason }`：

1. **状态与归属**：
   - `status = interrupted` → 继续；
   - `status = running` 且 owner 判定 `dead` → 可续（事务内先收编为 interrupted）；
   - `status = running` 且 owner 判定 `alive` 或 `unknown` → `run_already_running`（`detail.reason = owner_alive | owner_unknown`）；
   - 终态 → `already_terminal`。
2. 已落定步骤的完整信封与 spill 摘要可恢复，否则 `replay_unavailable`。
3. frontier 步骤对应的前一代子代理 / effect 已释放（查询失败按「未释放」fail-closed），否则 `run_already_running`（`detail.reason = frontier_active`），零写入。
4. 按 I8 优先级算出 frontier 将使用的生效模型（覆盖 > step 声明 > initialModel > 宿主缺省），校验其在当前目录/凭据下可用，否则 `model_unavailable`（可先 setModel）。

结果随视图下发，UI / 工具 / 引擎共用，不自行推导。

### 6.4 模型解析与回放

- 模型优先级：`最新 model.overridden > step 声明的 model/thinkingLevel > spec.initialModel > 宿主缺省（resolveModel 端口给出确定值）`。解析只发生在引擎（纯函数 `resolveStepModel`），写进该 attempt 的 `step.started.model`（必填）；宿主派发链不再读任何 run 级覆盖。
- 回放：冻结 `scriptSource + args + workspace`；`inputHash` 漂移硬失败（终态 failed，`run.settled.error` 含 `replay_mismatch`；未终态步收敛 cancelled）；已落定步骤按首次落定顺序回放完整 `StepOutcomeEnvelope`（spill 也存完整信封，相对指针 + 内联 sha256）；frontier 以 `attempt+1` 重派并写新的 `step.started`。
- 副作用与确定性：外部写/执行副作用必须经 `effect(name, input)`（宿主 effect 注册表执行，与 `agent()` 共用 step 检查点；只禁写/执行类 API 绕过 effect，读类允许）；禁用时钟 / 随机 / 动态 import / 静态 import·export / process·require 通道 / 顶层 facade 同名声明（需要时间与 id 时用首帧冻结的 `$CTX.createdAt/runId`），静态检查在 start 前置与 pre-commit（内置产物）拦截；`idempotencyKey = runId:stepIndex`。
- 语义：settled 步骤 exactly-once 回放 + frontier at-least-once 执行。

### 6.5 时间纪律

不存在超时、等待判死、轮询兜底、自动 resume、自动重试（ADR-0190）。生命周期只由命令、worker exit、进程死亡事实、子代理 settled、文件锁与落盘事件推进；失败显式上报（带 code/reason），首败即停。

## 7. 错误码

`WorkflowOpError { code, message, detail? }`（`detail.reason` 承载细分原因，不为此扩码；表外转移在 application 边界统一映射，不泄漏裸 `IllegalTransitionError`）。

闭集 10 码：`invalid_params` · `invalid_script` · `not_found` · `already_terminal` · `run_already_running` · `not_interrupted` · `replay_unavailable` · `model_unavailable` · `corrupt_run_log` · `lock_held`

`detail.reason` 常用取值（按需扩展，不扩 code）：

| reason | 适用 code | 场景 |
|---|---|---|
| `owner_alive` / `owner_unknown` | `run_already_running` | running 的 owner 活着 / 活性未知（fail-closed） |
| `frontier_active` | `run_already_running` | resume 时 frontier 前一代子代理 / effect 未释放 |
| `replay_mismatch` | —（`run.settled.error`） | 回放时 `inputHash` 与历史不一致 → 终态 failed |
| `args_invalid` / `meta_invalid` / `static_check_failed` / `model_unavailable` | `invalid_script` / `invalid_params` | start 前置校验细分 |
| `already_settled` / `wrong_status` | `not_interrupted` / `already_terminal` | 操作前置细分 |

## 8. 字段派生审计（存什么 / 派什么）

原则：只存最基础原始事实（输入、状态、时间戳、原始计数、结果）；能算的一律派生。

### 8.1 存储字段

| 字段 | 来源 |
|---|---|
| `runId` / `mainSessionId` | `run.created` |
| `spec.{scriptSource, args, workspace, initialModel?}` | `run.created` 冻结 |
| `status` | 状态机随事件更新 |
| `owner.{pid, pidStartTimeSec}` | `run.created` / `run.resumed`（interrupted / 终态清空） |
| `modelOverride.{provider, modelId, thinkingLevel?}` | `model.overridden` |
| `interruptedReason` | `run.interrupted`（稳定 token，只写不删） |
| `steps[]` 基础字段 | `step.started` / `step.bound` / `step.settled`：`stepIndex, kind, attempt, name, phase?, inputHash, status, startedAt, settledAt?, model(必填), subagentId?, result?, spill?, usage?(raw)` |
| `result? / resultSpill? / error?` | `run.settled` |
| `seq / lastEventTs` | 事件信封簿记（严格 +1 校验锚） |

对外视图 `WorkflowRunView`（`deriveRunView` 输出）额外包含路径字段 `artifactsDir`（会话 spill 目录绝对路径）与 `runLogPath`（run log 文件绝对路径）；`spec` 对外只暴露 `Omit<WorkflowRunSpec, "scriptSource">`（`args` / `workspace` / `initialModel?`），不对外下发脚本源码正文（内部实体 `run.spec.scriptSource` 与首帧冻结存储不变，仍用于 `workflowName` 解析与 resume 冻结重放）。

### 8.2 派生字段（不落盘）

| 字段 | 派生公式 |
|---|---|
| `usageTotal`（run 级） | Σ 所有 `step.settled.usage`（含历史 attempt）；派生源 = run log 事件流重放累计 / 运行期内存累加，不是从扁平 `steps[]` 逐字段求和 |
| `step.totalTokens` | `input + output + (cacheRead?) + (cacheWrite?)` |
| `cost` | 模型定价 × 原始计数 |
| `step.durationMs` | `settledAt − startedAt` |
| `workflowName` | 解析 `spec.scriptSource` 的 `@pi-meta`；解析失败回落 `runId` |
| `terminal` | `status ∈ {completed, failed, cancelled}` |
| `resumable` | `inspectResumability`（§6.3） |
| `ops` | `{ stop, discard, resume, setModel }`：状态机 + 事实（owner / replay / frontier），带 `allowed` + 拒绝 `code/reason`；不含只读 `status` |
| `ownerAlive` | `isOwnerAlive({pid, pidStartTimeSec})` → `true \| false \| "unknown"` |
| `elapsed` | `run.created.ts → lastEventTs`（终态时即 `run.settled` 的 `ts`） |

### 8.3 不存在的字段（明确删除）

`lifecycle` + `outcome` 双字段（→ 单一 `status`）· `partially_succeeded` · `event.v` · `phase.entered` / `PhaseOccurrence` / `phaseOccurrenceIndex` · `run.logged`（200 硬帽 + 截断占位）/ `logs` / `logsTruncated` · `settlement` 副本 / `failedSteps` · `interruptCause`（→ `interruptedReason`）· `run.resumed.{replayCount, host, model}` · `step.settled.{durationMs, toolCallCount, sessionFile, error}` · `Step.error` · `StepOutcomeEnvelope.{subagentId, usage, durationMs}` · `UsageSummary.{totalTokens, cost}` 存储 · `run.usageTotal` 存储 · `attempt` 恒 1 · `reuse` / `callSiteId` / `slug` / `displayScriptPath` / `declaredPhases` / `executionId` · `host` 字符串（→ `owner`）· `memberSubagentId`（→ `subagentId`）· run 级模型覆盖内存表 / 负缓存 / 成员转发 / `subagent_set_model(runId)` / `/subagent-model` 的 runId 分支。**除 §8.1 列出的字段外，现状实现的其它字段一律不迁。**

## 9. 取舍与被否决备选

| 来源 | 借 | 不借（理由） |
|---|---|---|
| zcode | 冻结脚本 + resume 不接可变参数；回放已落定步骤；按首次落定顺序释放；单一可续判定；owner dispose 与 orphan 收编；显式「脚本步骤」概念 | amend / supersede / 血缘 / 缓存导入（引入在途抢占与缓存失效整套机制，非当前最小需求）；SQLite 四表 / run 行与事件双权威；`stopped(interrupted)` 作为终态（终止态与可续性应构造性分离）；stopReason 全词表；静态四图 / TS 类型编译器；hole / escalate；quota 自动恢复；provider 无限重试；setMaxConcurrency |
| dsh | 操作面刻意小并把不支持项写明；live handle 的单一 owner / cancel / dispose 语义；展示事实与执行事实分离 | 无落盘无 resume（长时不定期 work 必须可续）；独立 Job 与 run 双生命周期；dispose 作为公开用户操作 |
| 其他否决 | — | 把「折叠 / reduce」作为领域概念（运行期直接持有实体状态，重放仅是恢复路径）；把 outcome 与 status 双存；把 `durationMs` / `totalTokens` / `cost` / `usageTotal` 落字段；任意硬截断（200 条硬帽、截断占位）；模型覆盖内存表 + 负缓存 + 成员转发；run 级并发/配额调参；用户 delete op 与按龄留存 |

## 10. 操作顺序关键序列

| 序列 | 结果 |
|---|---|
| start 预检失败（脚本/meta/args/静态检查/模型） | `invalid_script` / `invalid_params` / `model_unavailable`；零写入、无 runId、无 run log |
| start → stop → setModel(B) → resume | 合法；frontier 以 `attempt+1` 重派，`step.started.model = B`；已落定步骤回放不回改 |
| start → stop → stop | 第二次 `not_interrupted`（interrupted 不允许 stop，ops 不暴露） |
| start → stop → discard | 合法；`run.settled{cancelled}`；frontier（interrupted）收敛为 cancelled |
| start → discard（running） | 合法；`run.settled{cancelled}` |
| start → stop → resume | 合法 |
| start → stop → resume → resume | 第二次 `run_already_running`（`detail.reason=owner_alive`） |
| running 中 resume | `run_already_running` |
| 跨进程对 running（owner 活）发 discard / setModel / stop | `run_already_running`（`detail.reason=owner_alive`），零写入 |
| stop 后 setModel / interrupted 上 setModel | 合法（写入覆盖等待 resume）；模型不可用 → `model_unavailable` 零写入 |
| terminal → stop / discard / resume / setModel | `already_terminal` |
| 崩溃后（磁盘 running + owner dead）→ status | 只读显示 `ownerAlive=false`；不改盘 |
| 崩溃后 → resume | 事务内先写 `run.interrupted{owner_process_exited}` 再 `run.resumed{owner}`；成功则 running |
| 崩溃后 → stop | 事务内写 `run.interrupted{owner_process_exited}`（等价完成，无第二次写；后续 stop 得 `not_interrupted`） |
| 崩溃后 → discard | 事务内先 `run.interrupted{owner_process_exited}` 再 `run.settled{cancelled}` |
| 崩溃后 → setModel | 事务内先 `run.interrupted{owner_process_exited}` 再 `model.overridden` |
| 崩溃后 owner 活性 unknown → 任何变更 op | `run_already_running`（`detail.reason=owner_unknown`），零写入 |
| resume 时 frontier 前一代未释放 / 回放依据缺失 / 模型不可用 | 分别 `run_already_running`(detail.reason=frontier_active) / `replay_unavailable` / `model_unavailable`，零写入，状态不变 |
| 脚本 return（running）→ terminal completed | 终局；未终态步骤收敛 cancelled |
| 脚本 throw / worker 无结算退出 | `run.settled{outcome:"failed", error}`；未终态步骤收敛 cancelled（不可 resume；修正后新 run） |
| 回放 `inputHash` 不一致（replay mismatch） | `run.settled{outcome:"failed", error 含 replay_mismatch}`；未终态步骤收敛 cancelled（不可 resume） |
| 删除会话（存在 live writer） | 拒绝并提示（先停 run） |

## 11. 落地范围

| 层 | 落点 |
|---|---|
| 领域（纯函数） | `packages/subagent-core/src/workflow/domain/{types,events,machine,apply,ops,model-resolve,input-hash,resumability,replay-order,derive,ids}.ts` |
| 应用 + 引擎 | `packages/subagent-core/src/workflow/{application,engine,persistence,sandbox}/**`（`WorkflowService`、`mutateRun` / `RunRepository`、`RunActor`、`WorkflowEngine`、run log 存储与 spill、`effect()` 沙箱 facade 与宿主 effect 注册表）；barrel `workflow/index.ts` + tsup 子入口 `./workflow` |
| 宿主适配（pi extension） | `extensions/universal/subagent-workflow/src/workflow/{assembly,assembly-slot,ports,tools,commands,tray,lifecycle,model-params,effect-registry,event-publisher}.ts` |
| 派发侧 | `packages/subagent-core/src/execution/service/workflow-dispatch.ts` 只消费引擎算好的生效模型；run 级模型覆盖内存表 / 重建 / 负缓存 / run 级成员转发 / `subagent_set_model(runId)` / `/subagent-model` runId 分支已删 |
| shared | `packages/shared/src/workflow-next.ts`：`WorkflowRunView`（含派生 `resumable` / `ops`）、命令 / 事件 DTO（`./workflow-next` 子路径） |
| runtime | 只读投影：`services/workflow-next/{run-projection,run-queries,event-ingestion,control}.ts` 复用 domain 同一套事件应用函数产出 `WorkflowRunView`（不自建第二套 fold/projector）；控制面 = `session.workflowAction` 薄转发到该会话 extension 的 `WorkflowService`（非 owner 事务内拒绝，不新增 owner 路由协议） |
| renderer | `stores/workflow-next.ts` + `components/panel/workflow-next/**`（按 `ops` 渲染按钮；interrupted 同时给 resume / discard / setModel；不改写状态） |

