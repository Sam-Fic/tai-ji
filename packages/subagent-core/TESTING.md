# workflow 域测试方法论

> 本文记录 workflow 域（`packages/subagent-core/src/workflow` 核心域 + shell 包 `extensions/universal/subagent-workflow/src/workflow` 宿主装配域）的代码与测试布局、分层判据与运行命令，指导测试编写与归属判断。
> 全局测试策略见仓库根 [TEST-STRATEGY.md](../../docs/TEST-STRATEGY.md)（分层判据 / 集成门控写法 / 三视角要求）。

## 代码布局（`packages/subagent-core/src/workflow/`）

| 子目录 | 职责与关键导出 |
|--------|----------------|
| `domain/` | 契约类型（`types.ts` 重导出 `@taiji/shared/workflow-next`）、8 类领域事件（`events.ts` `WORKFLOW_EVENT_TYPES`：`run.created` / `step.started` / `step.bound` / `step.settled` / `model.overridden` / `run.interrupted` / `run.resumed` / `run.settled`）、状态机 `machine.ts`（`WORKFLOW_RUN_MACHINE` / `transitionRunStatus`）、纯事件应用与回放 `apply.ts`（`applyEvent` / `replayRun` / `RunInvariantError`）、派生 `derive.ts`、动作派生 `ops.ts`（`deriveOps`）、可续跑判定 `resumability.ts`（`inspectResumability`）、模型解析 `model-resolve.ts`、输入哈希 `input-hash.ts`、回放释放序 `replay-order.ts`、runId `ids.ts`（`wf-<uuid v4>`，`generateWorkflowRunId` / `isWorkflowRunId`） |
| `application/` | `workflow-service.ts`（`WorkflowService`）、`run-view.ts`（`deriveRunView` 投影视图）、`errors.ts`（`WorkflowOpError` + 10 码闭集 `WORKFLOW_OP_ERROR_CODES`）、`effect-registry.ts`（`effect()` 宿主执行器注册与 `EffectHandlerError`） |
| `engine/` | `engine.ts`（`WorkflowEngine`）、`run-actor.ts` / `run-driver.ts`（单 run 驱动与回放）、`ownership.ts`（`OwnerProbes` 三态判活）、`run-lock.ts`（`withRunLogLock` 跨进程锁）、`settlement-delivery.ts`（终局投递）、`ports.ts`（`WorkflowPorts` 宿主边界端口） |
| `persistence/` | `paths.ts`（run log `<dataDir>/ext-sessions/<mainSessionId>/workflow/runs/<runId>.jsonl`；spill 复用会话 `artifacts/` 目录公式）、`run-log-store.ts`（`RunLogWriter` 单写者 + seq 链 + `readRunLogEvents` 严格读 + `RunLogStoreError`）、`run-repository.ts`（`mutateRun` 唯一写事务）、`spill.ts`（大结果外置读写） |
| `sandbox/` | `static-check.ts`（`checkScriptStatic` AST 静态门禁，acorn 经函数内动态 import 懒加载）、`facade-names.ts`（`WORKFLOW_FACADE_NAMES` 名单唯一权威模块）、`worker-script-builder.ts`（`buildWorkerScript` 生成 worker 脚本源码，注入只读冻结 `fs`/`os`/`path` facade 与隔离盾）、`worker-host.ts`（`WorkflowWorkerHost` 真 `node:worker_threads` 宿主句柄）、`worker-protocol.ts`（主线程 ↔ worker 协议帧） |

测试目录统一在 `src/workflow/__tests__/`，公共测试基建在 `__tests__/helpers/`（`engine-harness.ts` `FakeWorkflowPorts` 与事件驱动 `waitFor`、`sequence-harness.ts` 序列矩阵基建、`fake-subagent-driver.ts`），脚本 fixture 在 `__tests__/fixtures/sequences/*.js`。包内 vitest 分 `shared`（零特征共享池）/ `isolated`（隔离池）/ `live`（引擎 conformance 手动门）三个 project；`src/workflow/` 测试经零 mock 特征判定的入 `shared`，其余入 `isolated`，命令行按路径过滤无需指定 project。

## 测试分层

归属判据 = TEST-STRATEGY「新写测试判据」：纯逻辑 / fake 端口用例留默认组；真文件系统写盘（`mkdtemp` run log / 锁 / spill）用例进集成池（`test-guard/integration-fs-pool.json`，`TAIJI_TEST_INTEGRATION=1` 真跑，门控关闭时由 `test-guard/factory.ts` 统一 exclude）。

| 层 | 载体（均在 `src/workflow/__tests__/` 下，除另注明外） | 验证范围 | 真实性 |
|----|------|---------|--------|
| **领域与应用纯函数（默认组）** | `apply.test.ts` · `derive.test.ts` · `machine.test.ts` · `replay-order.test.ts` · `input-hash.test.ts` · `ops.test.ts` · `effect-registry.test.ts` · `step-model-resolution.test.ts` | 事件折叠与回放不变量、状态机合法转移与表外拒绝（`IllegalTransitionError` / `RunInvariantError`）、ops 派生、run id / inputHash 确定性、续跑资格与模型解析（`inspectResumability` / `resolveStepModel` / `parseAgentOpts`）与 effect 注册表 | 零 IO——事件、spec 与输入在测试内构造 |
| **沙箱静态检查（默认组）** | `static-check.test.ts` | `checkScriptStatic` 规则正反例（结构化 `ruleId` / `line` / `message`）；仓内内置 workflow 脚本资产逐份过静态门禁 | 仅读仓内脚本源码文本，零写盘 |
| **Worker 沙箱（默认组，真线程）** | `worker-host.test.ts` · `worker-script-builder.test.ts`（fixture：`fixtures/sequences/*.js`） | `WorkflowWorkerHost` 生命周期与协议；`buildWorkerScript` 产物在真实 worker 线程执行：`$ARGS`/`$CTX` 深冻结、只读 `fs`/`os`/`path` facade 白名单与写成员拒绝、`require`/`process` 隔离、返回不可克隆与长 message 原样回传 | 真 Worker 线程，零 LLM |
| **持久化 / 锁 / spill / owner 判活（集成池）** | `run-log-store.test.ts` · `run-repository.test.ts` · `spill.test.ts` · `run-lock.test.ts` · `ownership.test.ts` | run log 写入/严格读/损坏读拒绝与 `mutateRun` 写事务、spill 阈值与外置读写、文件锁互斥与异常释放（`lock_held` 不夺锁）、owner 三态活性判定（`ownership.test.ts` 因调用 file-lock `readPidStartTimeSec` 探针被登记入集成池） | `mkdtempSync` 自建自删真目录 + 文件锁 / 探针；`describe.skipIf(!INTEGRATION_TESTS_ENABLED)` |
| **引擎 / Service 集成与序列矩阵（集成池）** | `workflow-engine.test.ts` · `workflow-service.test.ts` · `sequences-control.test.ts` · `sequences-resume.test.ts` · `sequences-spill-effects.test.ts` | start/stop/discard/resume/setModel 全链、崩溃收编与 owner 活性交互、回放一致与 `replay_mismatch`、spill 链与 effect 执行、结算竞速与终局投递 | 真 Worker + 真 mkdtemp run log/spill；fake 只在 `WorkflowPorts` 与 owner 探针 |
| **壳层装配（`extensions/universal/subagent-workflow`）** | `src/workflow/__tests__/`：默认组 `ports.test.ts` · `assembly-slot.test.ts` · `commands.test.ts` · `tools.test.ts` · `tray.test.ts` · `event-publisher.test.ts`，集成池 `lifecycle.test.ts` · `effect-registry.test.ts`；另有集成池 `src/interface/command/__tests__/subagent-model.test.ts` 与 `src/interface/tool/__tests__/subagent-tool-set-model.test.ts`（后者默认组）等 | `createWorkflowNextPorts` 端口映射与模型档位四象限、进程槽 `workflowNextAssembly` 幂等与 reload 保活、session_start 探活 / shutdown / tree 中断 / 终局补投与 `lastEngine` 基线播种清理、`/workflows` 与 `/subagent-model`（subagentId 分支委托 `runSubagentModelRpc`；仅 runId 分支回引导文案指向 `workflow_control` setModel）、`workflow_run` / `workflow_control` 工具契约、托盘按 `ops` 投影、事件推送 marker 通道 | 只驱动生产 handler / 端口，fake 在 pi `ExtensionAPI` 与 `WorkflowService` 接口边界 |

分层动机不变：沙箱脚本的可执行性与隔离边界由真 Worker 线程执行断言（`worker-script-builder.test.ts`、序列矩阵与 `workflow-engine.test.ts`），纯源码字符串断言只用于 `worker-script-builder` 生成源码契约与 `static-check` 规则本身，不替代运行时执行验证。

## 写测试时的检查清单

1. **归属与隔离**：纯函数 / fake 端口逻辑写默认组；凡 `mkdtempSync` 落盘测试，目标目录必须 `mkdtempSync(join(tmpdir(), ...))` 自建自删、`afterEach` 清理，禁止读写真实 `getDataDir()`。整文件集成用例用 `describe.skipIf(!INTEGRATION_TESTS_ENABLED)(..., ...)` 门控，并运行 `node scripts/gen-integration-fs-pool.mjs` 登记、以 `node scripts/check-integration-fs-pool.mjs` 校验。
2. **run log fixture 不变量**：事件信封 = `{ seq, ts }`（无 `v` 字段），`seq` 从 1 起严格 +1；首事件恒为 `run.created`（`runId` 须过 `isWorkflowRunId` 即 `wf-<小写 uuid v4>`，携带 `mainSessionId` / `owner` / `spec`（`{ scriptSource, args, workspace, initialModel? }`））。`step.started` 的 `attempt=1` 新建步要求 `stepIndex === 当前步数` 且携带 `inputHash` 与必填 `model`；`attempt>1` 必须是 frontier 且 `inputHash` 与上一 attempt 相同；`step.settled` 必须匹配当前 `(stepIndex, attempt)` 且该步在 running。非法序列由 `applyEvent` / `replayRun` 抛 `RunInvariantError`（状态机表外转移抛 `IllegalTransitionError`），持久化层损坏/seq 断裂抛 `RunLogStoreError`。
3. **fake 只放宿主端口边界**：引擎与 Service 测试只 fake `WorkflowPorts`（`dispatchAgent` / `resolveModel` / `deliverSettlement` 等）与 `OwnerProbes`，不 mock `run-log-store` 写入或 `applyEvent`——那两层正是被测面。测试内等待一律用 `engine-harness.ts` 的事件驱动 `waitFor`，禁 `sleep` 与固定轮询间隔。
4. **断言面**：领域层断言回放/折叠视图（`replayRun` / `deriveRunView`）与 run log 落盘事实；沙箱断言真实 worker 回传帧（`return` / `error` / `log`）与协议错误码（如 `sandbox_require_forbidden` / `script_threw`）；壳层断言对外可观察回执、命令回执文案与工具 envelope，不读模块私有状态。

## 运行命令

```bash
cd packages/subagent-core
npx vitest run src/workflow                                      # 默认组（集成池文件由 test-guard 自动 exclude）
TAIJI_TEST_INTEGRATION=1 npx vitest run src/workflow             # 含集成池（真 Worker + 真 run log / 锁 / spill）

# 壳层装配测试
cd extensions/universal/subagent-workflow
npx vitest run src/workflow/__tests__                            # 壳层默认组（装配槽 / 端口 / 命令 / 工具 / 托盘 / 推送）
TAIJI_TEST_INTEGRATION=1 npx vitest run src/workflow/__tests__ src/interface/command/__tests__/subagent-model.test.ts  # 含集成池（lifecycle / effect-registry / subagent-model）

# 全仓单测（根目录唯一合法全仓入口）
pnpm test
```
