# causedBy worker 侧 ALS 并发分支夹 macrotask 串写假因果边（已随写侧退役消除）

状态：已解决（写侧退役关闭）——worker 侧因果 store（ALS `__causal*` 状态）与 `causedByCallIds` 发射已整体移除，假因果边机制不复存在；新 run 的 `step.started` 不再写 `causedBy`。

当前现状：

- 新 run：call 帧不带 `causedByCallIds`；DAG 边唯一事实源 = scriptSource 静态蓝图（`WorkflowRunView.dag`，`parseStaticDag` 产物）+ 运行实例经 `dispatchChain` 帧坐标精确挂接（挂接 owner = subagent-core `workflow/application/instance-attribution.ts`，随 `WorkflowRunView.instanceAttribution` view-ready 下发，renderer 只消费；解析器同在 `packages/subagent-core/src/workflow/dag/`）。
- 旧日志兼容：存量 run 日志中的 `causedBy` 仍由 `domain/apply.ts`（normalize 折叠）、`persistence/run-log-store.ts`（校验）、`application/run-view.ts`（视图透传）只读解析与校验，不做破坏性契约变更。
- 帧捕获保留：worker prelude 只保留 dispatchChain 栈帧捕获（`sandbox/causal-context.ts` `buildDispatchFramePrelude` + `dag/dispatch-frames.ts` 字符串单源注入）。

原缺陷（结案摘要）：worker 沙箱因果 store 是单槽（`{ cause: callId }`），并行分支共享同一可变引用；某分支夹 macrotask 边界（如 `fs.promises`）时兄弟分支的 settle 可落在其间，后续帧的 `causedByCallIds` 误指兄弟调用 → run 记录出现假因果边。在「帧契约不变」约束下曾判定结构性无解（根因证据见 git 历史），候选修法（host 侧 happens-before 推导 / async_hooks 分支身份）随「DAG 不再消费 causedBy、写侧直接退役」一并作废。
