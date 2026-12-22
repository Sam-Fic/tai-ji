# workflow 域重做 · 分批实施计划

> 配套设计： [`workflow-domain-redesign.md`](workflow-domain-redesign.md)（终态设计 SSOT，下称「设计文档」）。
> 本文件定义**实施分批与派发方式**：批次串行、批内分组并行、每组一个 subagent；每批开始前先派一个只读审阅 subagent 校验拆分覆盖度，允许在该阶段调整分批分组。

## 1. 执行规则

1. **批次串行**：上一批验收通过并提交后，才开始下一批。
2. **批前审阅（每批必做，串行前置）**：派一个独立 subagent（只读）读设计文档 + 本计划 + 上一批结果，回答：
   - 本批各组的写面是否覆盖完本批对应的设计条目（给「设计 §/条目 → 组」对照矩阵）？
   - 本批与下一批的边界是否重叠或遗漏（本批不做、下一批也没做的项）？
   - 组间写面是否互斥（并行安全）、组间接口是否一致？
   - 需要调整分组（拆/并/挪）时直接给出调整后的分组表；有阻断缺口先改本计划再开跑。
3. **批内并行**：每组派一个 subagent，写面严格限定在该组列出的路径；**不得触碰其他组的文件**；组内不提交，批次结束由主会话统一验证并提交。
4. **批次验收**：typecheck / lint / 该批定向单测 / 该批新增门禁；写清「本批新增/残留问题」。不通过不进下一批。
5. **旧代码不动**：切流前不修改旧 `workflow2/**`、旧 runtime workflow 投影、旧 renderer 接线（唯一例外：B5 给 extension/runtime 装配入口加开关分支那一行）。旧实现默认保持生效。
6. **测试数据**：只用 `mkdtemp` / test-guard；不写真实数据目录。E2E 只在 B7 跑一次（遵守每会话 ≤3 次纪律）。

## 2. 批次总览

| 批 | 主题 | 组（并行） | 主要产物 | 依赖 |
|---|---|---|---|---|
| B1 | 契约骨架与静态检查 | G1-1 core 契约与打包；G1-2 沙箱静态检查 | `workflow/domain/{types,events}`、`application/errors`、`index.ts`、package export/tsup、`shared/workflow-next.ts`；`sandbox/static-check.ts` | 无 |
| B2 | 纯函数领域规则 | G2-1 machine + apply + ids；G2-2 ops + resumability；G2-3 model-resolve + inputHash + replay-order | 状态机、事件应用、ops、可续判定、模型解析、回放顺序（纯函数 + 表驱动单测） | B1 |
| B3 | 持久化基础与测试基建 | G3-1 run-log 存储 + spill；G3-2 ownership + 锁适配；G3-3 sandbox worker/facade + fake driver 测试基建 | 持久化读写与完整性、owner 三态、worker 沙箱壳、测试驱动桩 | B1 |
| B4 | 写事务与引擎核心 | G4-1 mutateRun + RunActor + engine + ports；G4-2 effect 宿主注册表 + 内置脚本迁移；G4-3 序列矩阵集成测试 | `persistence/run-repository`、`engine/*`、`application/workflow-service`；effect 注册表与迁移后的内置脚本；全序列测试 | B2, B3 |
| B5 | 宿主装配与外围 | G5-1 extension assembly/ports/lifecycle；G5-2 extension tools/commands/tray + 开关分支；G5-3 runtime 投影与薄转发；G5-4 renderer 新 store/overlay | 新工具/命令面（flag 下）、runtime 读面与控制、renderer ops 驱动视图 | B4 |
| B6 | 切流与删旧 | G6-1 core/extension 旧实现删除 + 默认切 next；G6-2 runtime/renderer/shared 旧接线删除；G6-3 文档/约束/登记同步 | 仅保留新实现；全仓引用清理；登记补齐 | B5 |
| B7 | 终局验证 | G7-1 全量验证与验收报告 | 全量单测、门禁脚本、按范围一次 E2E、验收结论 | B6 |

## 3. 各批分组与写面

### B1 契约骨架与静态检查

| 组 | 职责 | 写面（新建） | 验收 |
|---|---|---|---|
| G1-1 core 契约与打包 | ① domain 类型（`WorkflowRun`/`WorkflowRunSpec`/`ModelSelection`/`ExecutionOwner`/`Step`/`StepOutcomeEnvelope`/`SpillRef`/`TokenCounters`/`RunStatus`/`StepKind`/`StepStatus`/`InterruptReason`）；② 7 类事件信封与载荷类型（无 `v`）；③ `WorkflowOpError` + 10 码闭集 + `detail.reason` 词表 + 内部 `IllegalTransitionError`；④ `workflow/index.ts` barrel（**只导出 types/events/errors**，不导出 static-check，保证与 G1-2 并行安全）；⑤ `./workflow` export（顶层 + publishConfig 两处）+ tsup entry `workflow/index`；⑥ shared `workflow-next.ts`（`WorkflowRunView` 含 `resumable`/`ops`/`ownerAlive` 派生形状、命令/事件 DTO、错误码词表单源）+ `./workflow-next` 子路径 + `scripts/shared-module-registry.json` 登记 | `packages/subagent-core/src/workflow/{index.ts,domain/types.ts,domain/events.ts,application/errors.ts}`、`packages/subagent-core/package.json`、`packages/subagent-core/tsup.config.ts`、`packages/shared/src/workflow-next.ts`、`packages/shared/package.json`、`scripts/shared-module-registry.json` | core + shared typecheck；`node scripts/check-shared-module-admission.mjs`；`node scripts/check-publish-surface.mjs`；`pnpm --filter @zhushanwen/subagent-core build && node scripts/check-core-dist-gate.mjs`；`grep -rn "workflow2" packages/subagent-core/src/workflow` 空；新子路径可 import |
| G1-2 沙箱静态检查 | 规则：禁时钟（`Date.now`/`new Date`/`performance.now`）、禁随机（`Math.random`/`crypto.random*`）、禁动态 import、禁 process 通道、写/执行类 API 必须经 `effect()`（读类允许）、禁本地 require；结构化违规项（`ruleId`/`line`/`message` 可操作）+ 导出 ruleId 词表与 facade 允许名单（`$ARGS/$CTX/agent/effect/phase/log/signal`）供 B3/B4 对账；基于 acorn AST，不 import workflow2 | `packages/subagent-core/src/workflow/sandbox/static-check.ts`、`packages/subagent-core/src/workflow/__tests__/static-check.test.ts` | 规则正反例单测绿（含结构化违规与行号）；无 domain / 旧模块 import；不依赖 IO |

### B2 纯函数领域规则

> 批次级写面（主会话收口，各组不得触碰）：`workflow/index.ts` barrel（统一追加具名导出；不导出内部错误 / static-check）。三组互不 import，只共享 B1 只读契约与下述冻结签名。
> 内部错误约定：状态机表外转移 → `IllegalTransitionError`（`@zhushanwen/state-machine` 单源）；日志/重放不变量（I2/I5/I6/I7）→ domain 内部 `RunInvariantError`（声明在 `domain/apply.ts`）；应用边界 B4 统一映射为 `WorkflowOpError`。

| 组 | 职责（含冻结签名要点） | 写面（新建） | 验收 |
|---|---|---|---|
| G2-1 状态机与应用 | `machine`: `defineStateMachine`（states=init\|running\|interrupted\|completed\|failed\|cancelled，三终态 terminal:true；events 从 `WORKFLOW_EVENT_TYPES` 派生；`run.settled` 按 outcome 分派：running 三条 → 三终态，interrupted 仅 cancelled 一条）；`apply`: 纯不可变 `applyEvent(prev, ev)` / `replayRun(events)` + `RunInvariantError{invariant}`（首帧先于状态机判 `seq===1 && run.created`；seq 严格 +1；I5 attempt/inputHash；I6 匹配与 running；`run.interrupted` 把 running 步→interrupted；`run.settled` 把 running\|interrupted 步→cancelled 且补 `settledAt=ev.ts`；step.started attempt>1 清空旧 attempt 的 settledAt/result/spill/usage/subagentId）；`ids`: `generateWorkflowRunId()`=`wf-<uuid v4>`、`isWorkflowRunId(runId)` | `workflow/domain/{machine,apply,ids}.ts`、`workflow/__tests__/{machine,apply,ids}.test.ts` | 表驱动单测（转移表、表外拒绝、I1–I7、§10 纯函数级序列）；typecheck/lint 绿 |
| G2-2 操作与可续判定 | `resumability`: `ResumabilityFacts{status, ownerLiveness?, settledReplayable, frontierReleased, modelAvailable}`（无 frontier 时后两者传 true）→ `inspectResumability(facts)` 严格 1→4 步返回 `ResumabilityResult`；`ops`: `DeriveOpsInput{status, ownerLiveness?, ownerIsSelf, resumability}` → `deriveOps(input): RunOps`（终态全 `already_terminal`；interrupted：`stop=not_interrupted`、`discard/setModel=allowed`、`resume` 按 resumability；running+alive：`ownerIsSelf ? stop/discard/setModel allowed : run_already_running(owner_alive)`、`resume=run_already_running(owner_alive)`；running+dead：四 op allowed（resume 按 resumability）；running+unknown 或缺 owner：全 `run_already_running(owner_unknown)`） | `workflow/domain/{ops,resumability}.ts`、`workflow/__tests__/{ops,resumability}.test.ts` | 状态×ops 矩阵、可续判定表、拒绝码/原因单测绿 |
| G2-3 模型/回放/派生规则 | `model-resolve`: `resolveStepModel({override?, declared?, initialModel?, hostDefault})` 四层优先级整条取用不合并字段（`declared` 必须是完整 `ModelSelection`）；`input-hash`: `agentInputHash({prompt,name,agent?,schema?})` / `effectInputHash({name,input})`，复用既有 `canonicalJsonHash`（精确取键，禁丢整个 opts 对象）；`replay-order`: `replaySettleOrder(events)`（首次 step.settled 的 stepIndex 序）+ 纯 reducer `ReplayReleaseState`/`releaseReplayPrefix`（无 class）；`derive`: `deriveWorkflowName(scriptSource, runId)`（复用 `parseResourceMeta`，失败回落 runId）、`deriveTerminal`、`createdAtOf(events)`（首事件 ts）、`deriveElapsed(run, createdAt)`、`deriveStepDurationMs`、`deriveStepTotalTokens`、`deriveStepCost(usage, pricing?)`（`ModelPricing` 每 1M token 单价，无 usage/pricing 返 undefined）、`sumSettledUsage(events)`（Σ 全部 step.settled.usage 含历史 attempt）、`addTokenCounters` | `workflow/domain/{model-resolve,input-hash,replay-order,derive}.ts`、`workflow/__tests__/{model-resolve,input-hash,replay-order,derive}.test.ts` | 优先级矩阵、哈希稳定性、顺序闸、派生公式单测绿；无 IO |

### B3 持久化基础与测试基建

> 批次级写面（主会话收口，各组不得触碰）：`workflow/index.ts` barrel（具名追加）；`scripts/check-subagent-core-closure.mjs`（worker 入口清单数组化，加新 builder 路径）；`.githooks/check_spawn_env_boundary.py`（新 worker-host 的 `new Worker` EXEMPT）；`test-guard/integration-fs-pool.json`（重跑 `gen-integration-fs-pool.mjs`）；`shared/file-lock.ts`（已导出 `readPidStartTimeSec`）；读通道裁决（R1 方案 A：worker 注入只读冻结 `fs`/`os`/`path` facade，`WORKFLOW_FACADE_NAMES` 已扩为 10 名）。
> worker 形态：inline 源码字符串 + `new Worker(source, { eval: true, workerData: { args, ctx } })`（不新增 tsup entry / exports / 独立 worker 文件）；`$ARGS` / `$CTX` 在 worker 侧深度冻结；日志/错误/返回值不截断不做有损改写（不可克隆 → `value_not_clonable` 错误帧）；不提供 `branch` 形参。
> 测试纪律：真文件系统测试（mkdtemp/FIFO/锁）放 `TAIJI_TEST_INTEGRATION=1` 门控下（`gen-integration-fs-pool.mjs` 登记）；worker/fake driver 测试无 mkdtemp 留默认单测；禁定时器等待（事件驱动）。

| 组 | 职责（冻结签名要点） | 写面（新建） | 验收 |
|---|---|---|---|
| G3-1 run-log 存储 + spill + paths | `paths`: `workflowRunsDir` / `workflowRunLogPath`（runId 过 `isWorkflowRunId`）/ `workflowRunLockPath` / `workflowRunSpillDir`（= `sessionArtifactsDir` re-export，不复制公式）；`run-log-store`: 只读严格读 `readRunLogEvents`（常规文件前置、中段损坏/断档/首帧缺失硬拒、零写盘、EOF 不完整尾忽略），持锁写路径专用 `repairRunLogTail`，`appendRunLogEvent`（单行原子/序列化失败零写入），`RunLogWriter`（seq 游标，落盘失败回退）——不调用 applyEvent/不做 seq 策略/不接推送；`spill`: `SPILL_THRESHOLD_BYTES=131072`（UTF-8 字节严格大于）、`wf-<runId>-<part>.json`、完整 `StepOutcomeEnvelope`、相对 ref + 内联 sha256、无旁文件/preview、`maxSpillPart` 续号、`readSpillEnvelope` 严格校验（拒绝对路径/`..`） | `workflow/persistence/{paths,run-log-store,spill}.ts`；`workflow/__tests__/{run-log-store,spill}.test.ts` | `TAIJI_TEST_INTEGRATION=1` 定向 vitest：半行只读不写盘/持锁截尾、中段损坏、seq 断档、首帧缺失、摘要不符、FIFO/目录非常规文件、perm 0600/0700、part 续号不覆盖；无硬截断；默认档 typecheck/lint 绿 |
| G3-2 ownership + 锁封装 | `ownership`: 纯核心 `classifyOwnerLiveness(owner, probes)` + `isOwnerAlive(owner)`（真实 probes，复用 `shared/file-lock#isPidAlive/readPidStartTimeSec`）+ `toOwnerAlive(liveness)` + `currentExecutionOwner()`；判定：pid 非法→unknown；kill 判死→dead；alive 但 start time 缺失/读不到→unknown；相等→alive；不等→dead；`run-lock`: `withRunLogLock(runLogPath, fn)`（`acquireLockSync`，ELOCKED→`WorkflowOpError("lock_held")`，同步执行 finally 释放，不等待/不重试/不超时；不接管/不改 file-lock 判死协议） | `workflow/engine/{ownership,run-lock}.ts`；`workflow/__tests__/{ownership,run-lock}.test.ts` | ownership 三态矩阵（fake probes）默认单测；run-lock 锁占用立即 `lock_held` + 释放后可再取（集成门控）；typecheck/lint 绿 |
| G3-3 worker 沙箱壳 + fake driver | `worker-protocol`: `WorkerScriptContext{runId,createdAt,workspace}`、`WorkerOutbound`（call[agent/effect]/phase/log/return/error）/ `WorkerInbound`（call-result/abort）；`worker-script-builder`: `buildWorkerScript(payload)` 形参表由 `WORKFLOW_FACADE_NAMES` 单源生成、注入只读冻结 `fs/os/path`、`globalThis.require` 抛禁区、无截断/无有损改写；`worker-host`: `WorkflowWorkerHost`（start 幂等 / postCallResult / abort 使在途 call 结算 aborted / dispose 幂等无判死时限 / onExit 上报线程退出事实）；`helpers/fake-subagent-driver`: 事件驱动 `dispatch/settle/fail/waitForPending/reset`（零定时器/零 sleep） | `workflow/sandbox/{worker-protocol,worker-script-builder,worker-host}.ts`；`workflow/__tests__/helpers/fake-subagent-driver.ts`；`workflow/__tests__/{worker-host,worker-script-builder,fake-subagent-driver}.test.ts` | 默认定向 vitest：facade 形参=常量、`$CTX` 嵌套冻结、在途 call 取消、dispose 幂等、线程异常退出上报、fake driver 无定时器；typecheck/lint 绿 |

### B4 写事务与引擎核心

> 批次级写面（主会话收口，各组不得触碰）：`workflow/index.ts` barrel（G4-1/G4-2 导出统一追加后重跑 extension/core typecheck 与 dist 门）；`test-guard/integration-fs-pool.json`（重生成）；测试极端形态豁免如需。
> 关键裁决：① `engine/run-lock.ts` 追加 `withRunLogLockAsync`（保留同步版；冷事务 resume 需持锁 await 事实查询）；② run 结果 spill 也走完整 `StepOutcomeEnvelope` 外套（`{ok:true,value,rawText}`），读侧 `readSpillEnvelope` 后取 `.value`，不改 B3 文件；③ effect 注册表机制放 core `application/effect-registry.ts`（host 中立），extension `src/workflow/effect-registry.ts` 只做内置 handler + `createEffectPort`；④ `recoverOwner` 不由 mutateRun 自动前置：stop/discard/setModel 在原 op 前 stage，resume 仅在 `inspectResumability` 全通过后 stage `run.interrupted{owner_process_exited}` 再 `run.resumed`；⑤ `step.outcome` 信封 `value===undefined` 规范为 `null`；不可序列化结果 → 失败信封/run failed；spill 写失败 → run failed（error 含 `spill_write_failed`），不得降级内联。
> 与设计 §3 的对应：G4-1 冻结签名（RunRepository/mutateRun/RunActor/WorkflowPorts/WorkflowEngine/WorkflowService）与错误映射表（IllegalTransitionError→already_terminal / not_interrupted / run_already_running / corrupt_run_log；RunInvariantError→corrupt_run_log；RunLogStoreError missing→not_found；resume 第 2 步 spill 不可恢复→replay_unavailable；lock_held 原样透传）以实现为准并与本段一致。
> G4-2 拆为两组并行（G4-2a 注册表机制/内置端口、G4-2b 内置脚本迁移），写面互斥；G4-3 序列测试在 G4-1 落地后接续（均属同一批）。

| 组 | 职责 | 写面（新建/修改） | 验收 |
|---|---|---|---|
| G4-1 写事务 + 引擎 | `persistence/run-repository.ts`（createRun/mutateRun/mutateActor/registerActor/hasLiveWriter；每 run 串行队列；actor 路径不取跨进程锁；冷事务 = withRunLogLockAsync + repairRunLogTail + readRunLogEvents + replayRun + stage 试应用 + commit 落盘；`ownerIsSelf`/`ownerLiveness` 事实）；`engine/ports.ts`（WorkflowPorts：resolveModel/dispatchAgent/hasEffect/runEffect/registerPending/unregisterPending/deliverSettlement/areFrontierStepsReleased/workspace/log）；`engine/run-actor.ts`（running 内存实体 + RunLogWriter + worker + closed/结算闸门）；`engine/engine.ts`（start/status/list/stop/discard/resume/setModel + interruptRunningRuns/redeliverSettlement/hasLiveWriter；start 预检零写入；step call→stepIndex/attempt/inputHash/model；replay 顺序闸与 replay_mismatch；spill 续号与阈值；worker return/error/exit 结算；abort 后迟到帧忽略；pending 注册/注销 reason；delivery 首投）；`application/workflow-service.ts` + `application/run-view.ts`（视图派生：resumable/ops/ownerAlive/usageTotal/elapsed/terminal/workflowName；错误映射）；修改 `engine/run-lock.ts`（追加 `withRunLogLockAsync`） | 新建 `workflow/persistence/run-repository.ts`、`workflow/engine/{run-actor,engine,ports}.ts`、`workflow/application/{workflow-service,run-view}.ts`；改 `workflow/engine/run-lock.ts`；测试 `workflow/__tests__/{run-repository,workflow-engine,workflow-service}.test.ts` | core typecheck；定向 vitest（默认+集成）；start 预检零写入/锁拒绝/死主收编/stop→setModel→resume→attempt+1/错误映射全覆盖；closure/cycles 绿 |
| G4-2a effect 注册表机制 + 内置端口 | core `application/effect-registry.ts`（createEffectRegistry/EffectHandlerError/EffectContext/`effectEnvelopeOfResult`：正常返回 JSON 值→ok 信封，undefined→null，不可序列化→`value_not_serializable`，throw→handler code 或 `effect_failed`；禁通用 shell/网络，git 只收 argv 数组）；extension `src/workflow/effect-registry.ts`（createBuiltinEffectRegistry + createEffectPort；内置 effect：`fs.writeFile{path,content}`、`fs.mkdir{path,recursive?}`、`fs.rename{from,to}`、`git.exec{args[]}→{exitCode,stdout,stderr}`（无 shell、无 timeout）、`env.get{name}`）；extension `package.json` files 加 `"src/workflow/"` | 新建 `workflow/application/effect-registry.ts`、`extensions/universal/subagent-workflow/src/workflow/effect-registry.ts`、测试 `workflow/__tests__/effect-registry.test.ts`、`extensions/universal/subagent-workflow/src/workflow/__tests__/effect-registry.test.ts`；改 `extensions/universal/subagent-workflow/package.json` | core typecheck + 注册表契约测；extension 类型/单测（barrel 由主会话批末补，届时复跑）；check-extension-dependencies / check-extension-files |
| G4-2b 内置脚本迁移 | 迁移 `review-fix-loop` pi 脚本：读类走只读 facade `fs/os/path`；写/执行/命令/git 走 `effect("fs.writeFile"/"fs.mkdir"/"fs.rename"/"git.exec"/"env.get")` 并 async/await（`saveState`/`writeAnalysisJson`/`gitQuery`/`commit` 等调用点全量 await）；`Date.now()/new Date()` → `$CTX.createdAt` + 确定性 ISO 纯函数（`phaseTimings` 确定性占位或移除）；`process.cwd()` → `$CTX.workspace`；`process.env` → `env.get`；unsupported 模型通道清理（`aggregatorModel` 字符串经 engine 规范化）；`review-fix-loop-utils.cjs` 副作用默认值改注入保持可 require；同步既有测试（writeAnalysisJson 计数/startedAt/model 断言等）；跑构建器重生成 `review-fix-loop.js`（禁手改产物） | 改 `packages/subagent-core/workflows/{src/review-fix-loop.pi.tpl.js,review-fix-loop-utils.cjs,review-fix-loop-utils.d.cts}`、生成 `review-fix-loop.js`；改 `packages/subagent-core/src/__tests__/review-fix-loop-{utils,script,build,shared}.test.ts`、`builtin-workflows-structure.test.ts`（如需） | `checkScriptStatic(迁移后 review-fix-loop.js) === []` 固化为测试；`build:workflows` 后 `build-review-fix-loop.mjs --check`；`check-workflow-scripts.mjs`；`check-rfl-parity.mjs`；core typecheck + 相关 vitest |
| G4-3 序列矩阵集成测试（G4-1 完成后） | 按设计 §10 全序 + 扩展面（并发乱序重放、spill 边界续号、effect 成功/失败/未知/idempotencyKey/已落定不重跑、pending 注册注销、delivery 首投与 redeliver、live writer、abort 迟到帧、publishEvent 序列）真 worker + fake WorkflowPorts + mkdtemp run log（集成门控）；注入缝仅 ports/dataDir/ownerProbes/createWorker/publishEvent | 新建 `workflow/__tests__/sequences*.test.ts`、`__tests__/helpers/sequence-harness.ts`、`__tests__/fixtures/sequences/*.js` | 集成档定向 vitest 全绿；默认档纯 fake 子集可跑 |

### B5 宿主装配与外围

> 批次级写面（主会话收口，各组不得触碰）：`packages/subagent-core/src/shared/global-slots.ts`（已加 `workflowNextAssembly` 键）；`packages/shared/src/protocol.ts` + `packages/core/src/transport/api/domains/session.ts` + `packages/core/src/transport/mock/index.ts`（共享协议面：新 RPC `session.workflowNextList` / `session.workflowNextEvents` + `session.workflowAction` 动词扩展 stop/discard/setModel——归 G5-3 定义、G5-4 消费）；wave0 组合根注册点锁测试适配（flag 分支后）。
> 冻结裁决：① `/subagent-model` 命令在 flag=next 下必须继续存在（G5-2 新 commands.ts 同批注册：subagentId 分支直用既有单实现 `interface/command/subagent-model.ts#runSubagentModelRpc`，runId 分支给引导文案指向 workflow_control setModel）；② 运行期推送走真实现（G5-3 写面含 ingestion 挂点：`log-report-router.ts` ingestion 分支 + `message-bus.ts` TOPIC_TABLE 注册 `workflowNext` delta topic，帧 `{sessionId, runId, seq, event}`；丢帧 seq 缺口 → 拉全量重放补齐）；③ `areFrontierStepsReleased` 查询失败按未释放 fail-closed 返回 false（与 workflow2 先例相反，按 B4 端口注释）；④ 投影/查询必须用 `isWorkflowRunId` 过滤 runs 目录（wf2- 旧格式共存期合法，不入新投影）；⑤ 会话删除 hasLiveWriter 拦截：G5-1 lifecycle 暴露薄查询，runtime delete 链接线归 B6；⑥ engine start 预检无条件校验宿主缺省模型——resolveModel 端口在 ctxModel 缺席时必须 throw `model_unavailable`（可操作文案），不得返回 undefined。

| 组 | 职责 | 写面（新建/唯一旧行） | 验收 |
|---|---|---|---|
| G5-1 extension assembly + ports + lifecycle | 进程槽装配（`GLOBAL_SLOT_KEYS.workflowNextAssembly`；幂等经槽；reload 保活复用槽）；九端口兑现（resolveModel：ctxModel 兜底/目录+凭据校验/档位四象限，禁读旧 modelOverrides 内存表；dispatchAgent：executeWorkflowAgent 适配 envelope/subagentId/usage 原始计数；pending register/unregister 直传四 reason；deliverSettlement：wf-done:<runId> + collectKey + rejected 单次重提平移 workflow2 先例；areFrontierStepsReleased：findRunningWorkflowMembers，失败 false；workspace/log）；publishEvent 接推送 marker 通道（domain=workflow-next）；lifecycle（session_start 目录探活 fail-visible + 补投对账 redeliverSettlement；shutdown/tree → interruptRunningRuns；hasLiveWriter 薄查询） | `extensions/universal/subagent-workflow/src/workflow/{index,assembly,assembly-slot,ports,lifecycle,model-params}.ts` + 单测 | extensions:typecheck + 包内定向 vitest；端口注入 + 生命周期边沿测试（reload 保活/收编 fail-visible） |
| G5-2 工具/命令/托盘 + 开关分支 | `workflow_run`（name=脚本绝对路径→readFile 传 scriptSource）+ `workflow_control`（status/stop/discard/resume/setModel）+ `/workflows`（stop/discard/resume/model 动词）+ `/subagent-model`（subagentId 单分支直用 runSubagentModelRpc；runId 分支引导文案）+ 托盘按 `ops`（viewId 仍 workflow）+ `src/index.ts` 开关分支（`TAIJI_WORKFLOW_ENGINE==="next"` → mountWorkflowNextDomain，否则 mountWorkflow2Domain；env 经 ENV 白名单 TAIJI_ 前缀自动流转）+ `src/i18n.ts` 新文案键 | `extensions/.../src/workflow/{tools,commands,tray}.ts`、`src/index.ts`（仅分支行）、`src/i18n.ts`；批次级：wave0 测试适配 | flag=next 同输入同 code/事件；flag 关旧行为不变（旧全量单测绿）；本地 pi 实测一条链路（启动→stop→setModel→resume→discard） |
| G5-3 runtime 投影与薄转发 | 只读投影（复用 domain applyEvent/replayRun + isWorkflowRunId 过滤；per-session Map 分区）；拉取 RPC handler（session.workflowNextList / session.workflowNextEvents）；control 薄转发（session.workflowAction flag 下扩 stop/discard/setModel → client.prompt("/workflows <verb> <runId>")，错误经 ctx.ui.notify 显式上报）；帧发布（TOPIC_TABLE workflowNext delta topic + log-report-router ingestion 分支）；`src/index.ts` 装配分支 | `packages/runtime/src/services/workflow-next/{run-projection,run-queries,control}.ts`、`log-report-router.ts`（ingestion 分支）、`services/message-bus/message-bus.ts`（TOPIC_TABLE 一行）、`src/index.ts`（仅装配分支）；批次级：protocol.ts + core api session.ts + mock（G5-3 定义） | 投影单测：live ≡ 冷读重放；seq 缺口补读；wf2 日志拒入；flag 切换不串；typecheck + 定向 vitest |
| G5-4 renderer 新 store/overlay | store（ADR-0049 范式 useSessionScopedState/updateFor；零派生；事件帧只失效→拉 RPC 重取；cleanup 挂 triggerSessionCleanups）+ 新 overlay 目录（壳/列表/详情/操作条；按钮集 = view.ops.*.allowed，data-testid=wf-next-op-<op>；interrupted 给 resume/discard/setModel 三钮；terminal 无操作钮；setModel 用 @taiji/ui 选择器）+ `host-thin-commands.ts`（新 thin command id：taiji.workflowDiscard / taiji.workflowSetModel，供 G5-2 托盘引用——跨组冻结契约）+ i18n locales 双侧 | `packages/renderer/src/stores/workflow-next.ts`、新 overlay 目录 + 组件测试、`host-thin-commands.ts`、`i18n/locales/{zh-CN,en-US}/` | 按钮集由 ops 决定的 DOM 断言；无状态自推导；check_i18n_locale_sync 绿；typecheck/定向 vitest |

### B6 切流与删旧

| 组 | 职责 | 写面 | 验收 |
|---|---|---|---|
| G6-1 core/extension 切流 | 开关默认切 next；删 `packages/subagent-core/src/workflow2/**` 与 `extensions/universal/subagent-workflow/src/workflow2/**`；exports/tsup 清理；旧测试清理 | `packages/subagent-core/**`、`extensions/universal/subagent-workflow/**` | 目录删除完成；grep 无 `workflow2` 残留；core/extension typecheck + 单测绿 |
| G6-2 runtime/renderer/shared 清理 | 删 runId 模型覆盖/负缓存/成员转发/`/subagent-model` runId 分支/`subagent_set_model(runId)`；删旧 runtime 投影与旧 renderer 接线/旧 shared workflow 类型；import 迁移到新 DTO | `packages/subagent-core/src/execution/**`、`extensions/universal/subagent-workflow/src/interface/**`、`packages/runtime/**`、`packages/renderer/**`、`packages/shared/**` | grep 无 runId 模型覆盖/负缓存/成员转发残留；typecheck + 定向单测绿 |
| G6-3 文档/约束/登记 | constraints.json、data-source-registry、e2e-map、AGENTS.md 文档索引/相关条目、TROUBLESHOOTING、测试登记 | 对应 docs/scripts 登记文件 | `node scripts/validate-constraints.mjs`、e2e-map 校验、doc-symbol-drift 绿 |

### B7 终局验证

| 组 | 职责 | 写面 | 验收 |
|---|---|---|---|
| G7-1 全量验证 | 全量单测（`scripts/run-unit-tests.mjs`）、相关 `check_*` 门禁、`bash scripts/validate-runtime-bundle.sh`（若构建触达）、按改动范围一次 E2E/真机验收 | 只读验证；发现缺陷按批次归属修复或新开修复 | 全绿并输出验收报告；无跳过项 |

## 4. 派发模板（每组）

- 给出：设计文档路径、本计划路径、本组职责与写面清单、禁止项（不动其他组文件/不提交/旧代码不动）、验收命令、回报格式（改动文件、测试结果、残留风险）。
- 实现类组用 coder 角色；批前审阅用只读 review 角色。
- 组完成后主会话汇总 diff、跑批次验收、提交；再进入下一批的批前审阅。
