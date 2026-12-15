# subagent workflow 域测试方法论

> 本文记录 subagent workflow 域（`packages/subagent-core/src/workflow2` 引擎域 + shell 包 `extensions/universal/subagent-workflow/src/workflow2` 装配域）的测试分层与各层载体，指导后续测试编写与归属判断。
> 全局测试策略见仓库根 [TEST-STRATEGY.md](../../docs/TEST-STRATEGY.md)（分层判据 / 集成门控写法 / 三视角要求）。

## 测试分层

workflow2 域按「被测面离真实 IO 的距离」分层；归属判据 = TEST-STRATEGY「新写测试判据」（mock 型留默认组，真文件系统 / 真线程 / 真子进程用例进集成池 `test-guard/integration-fs-pool.json`，`TAIJI_TEST_INTEGRATION=1` 真跑）。

| 层 | 载体 | 验证范围 | 真实性 |
|----|------|---------|--------|
| **纯函数（默认组）** | `src/workflow2/__tests__/reduce.test.ts` · `machine.test.ts` · `replay-order.test.ts` · `redact.test.ts` · `skeleton-branch.test.ts` · `callsite-bind.test.ts` | 共享折叠不变量（I4 终局收敛 / I5 步骤归属 / I8 seq 严格与日志硬帽）、状态机转移表、回放顺序闸、回显脱敏、branch 声明提取、调用点确定性绑定 | 零 IO——事件与脚本在测试内构造 |
| **Worker 沙箱真线程（默认组）** | `src/workflow2/__tests__/sandbox.test.ts` | `buildWorkerScript` 产物 eval 进真实 `node:worker_threads`：require 白名单拒止、return 值 JSON 归一（BigInt 回归锚） | 真 Worker 线程，零文件零网络零 LLM |
| **真 Worker + 真 journal（集成池）** | `src/workflow2/__tests__/engine-resume.test.ts` · `journal-events.test.ts` · `journal-store.test.ts` · `journal-store-robustness.test.ts` · `file-lock.test.ts` | 断点续跑全链（真 Worker + 真单文件 journal）、onJournalEvent 提交端口、存储层自愈 / 硬拒 / spill / legacy 守卫、跨进程目录锁 | worker 线程 / journal 落盘 / 状态机全真；fake 只在宿主派发边界（`dispatchStep`） |
| **壳层装配（默认组）** | `extensions/universal/subagent-workflow/src/workflow2/__tests__/`（`engine-assembly-dispatch` · `engine-assembly-reload` · `lifecycle-session-start` · `commands-*` · `tool-render` · `untrusted-text`） | AgentResult → StepDispatchResult 映射、同进程引擎单实例 reload 语义、session_start 的 runs 目录健康判定、`/workflows` 命令补全序、工具渲染 | 只驱动生产 handler，Service 装配按用例注入 fake |

[HISTORICAL] 分层动机——「生成代码必须被真实执行」：2026-07-30 内置 workflow 100% 崩溃的两个根因（`_safePost` 定义在 async IIFE 内却被外层 `.then` 引用 → `ReferenceError`；`parallel()` 把 Promise 数组项当 opts 传给 `agent()` → `DataCloneError`）都是生成代码的运行时行为错误，字符串包含断言测不出。现行 workflow2 的对应防线 = `sandbox.test.ts`（真线程执行 `buildWorkerScript` 产物）与 `engine-resume.test.ts`（真 Worker 跑真实脚本到终局）。写新的沙箱 / 宿主端口行为时，断言必须落在真实线程执行结果上，不能只断言源码子串。

## 写测试时的检查清单

1. **归属**：纯函数逻辑（reduce / 状态机 / 解析）写默认组 mock 型；起 Worker 线程、落 journal、spawn 子进程的用例按集成门控写法进集成池（`mkdtempSync` 自建自删 + `TAIJI_AGENT_DATA_DIR` 指向临时目录）。
2. **journal fixture**：事件流 seq 从 1 起严格 +1，首帧恒为 `run.created`（`v: 1` 信封 + 完整 `WorkflowRunSpec`）；`stepIndex` 从 0 起单调，`phaseOccurrenceIndex` 必须引用已存在的阶段实例——违反即 `JournalCorruptedError`（I5 / I8）。
3. **宿主派发 fake**：引擎测试的 fake 只放在 `dispatchStep` 端口（宿主派发边界），不要 mock journal 写入或状态机——那两层正是被测面。
4. **断言面**：引擎侧断言折叠产物（`reduce(events)` 的 `WorkflowRun` 视图）与 journal 落盘事实；壳层断言对外可观察行为（回执 / 命令补全 / 引擎健康标志），不读模块私有状态。

## 运行命令

```bash
cd packages/subagent-core
npx vitest run src/workflow2/__tests__                                   # 纯函数 + 沙箱（默认组）
TAIJI_TEST_INTEGRATION=1 npx vitest run src/workflow2/__tests__          # 含集成池（真 Worker + 真 journal）
cd extensions/universal/subagent-workflow
npx vitest run src/workflow2/__tests__                                    # 壳层装配

# 全仓单测（根目录唯一合法全仓入口）
pnpm test
```
